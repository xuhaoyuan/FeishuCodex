import { spawn } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { createInterface } from 'node:readline';

const review = { approvalPolicy: 'untrusted', approvalsReviewer: 'user' };
const sources = ['cli', 'vscode', 'exec', 'appServer'];
const events = {
  commandExecution: '正在执行本地命令',
  fileChange: '正在处理项目文件',
  webSearch: '正在查询公开资料',
  contextCompaction: '正在整理会话上下文',
};
const commandRequest = 'item/commandExecution/requestApproval';
const writerBusy = () => Object.assign(new Error(
  '所选会话被占用，已保留原会话，本次任务未执行。请等会话释放后重发，或发 /新建。'
), {code: 'writer_busy'});

function cleanEnv() {
  const keys = ['HOME', 'USER', 'LOGNAME', 'PATH', 'TMPDIR', 'LANG', 'LC_ALL', 'SHELL'];
  return Object.fromEntries(keys.filter(k => process.env[k]).map(k => [k, process.env[k]]));
}

function deny(method) {
  switch (method) {
    case commandRequest:
    case 'item/fileChange/requestApproval': return { result: { decision: 'decline' } };
    case 'item/permissions/requestApproval': return { result: { permissions: {}, scope: 'turn' } };
    case 'mcpServer/elicitation/request': return { result: { action: 'decline' } };
    case 'item/tool/requestUserInput': return { result: { answers: {} } };
    default: return { error: { code: -32601, message: 'Unsupported request' } };
  }
}

// One stdio server per operation. No public listener, shared sessions or shell interpolation.
class Rpc {
  pending = new Map();
  seq = 0;
  stopping = false;
  constructor(bin, cwd) {
    this.child = spawn(bin, [
      'app-server', '--listen', 'stdio://',
      '--disable', 'apps', '--disable', 'plugins', '--disable', 'computer_use', '--disable', 'browser_use',
      '-c', 'mcp_servers.act.enabled=false', '-c', 'mcp_servers.node_repl.enabled=false',
    ], { cwd, env: cleanEnv(), stdio: ['pipe', 'pipe', 'ignore'] });

    this.exited = new Promise(resolve => this.child.once('close', resolve));
    const disconnected = () => this.fail(new Error('Codex 本地服务连接已断开'));
    this.child.on('error', disconnected);
    this.child.stdin.on('error', disconnected);
    this.child.stdout.on('error', disconnected);
    const input = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    input.on('error', disconnected);
    input.on('close', disconnected);
    input.on('line', line => {
      if (this.stopping) return;
      try { this.receive(JSON.parse(line)); }
      catch { this.fail(new Error('无法解析 Codex 响应')); }
    });
  }
  fail(error) {
    if (this.failure) return;
    this.failure = error;
    for (const req of this.pending.values()) req.reject(error);
    this.pending.clear();
    this.onFailure?.(error);
  }
  send(data) {
    if (!this.failure && !this.stopping) this.child.stdin.write(JSON.stringify(data) + '\n');
  }
  receive(packet) {
    const { id, method, result, error } = packet;
    if (method) {
      if (this.handle) this.handle(packet);
      else if (id != null) this.send({ id, ...deny(method) });
      return;
    }
    const req = this.pending.get(id);
    if (!req) return;
    this.pending.delete(id);
    // Keep the selected thread. Never retry a turn or expose server messages to chat.
    if (req.method === 'thread/resume' && error?.code === -32600 &&
        /\balready has an active writer\b/i.test(error.message)) req.reject(writerBusy());
    else if (error) req.reject(new Error('Codex ' + req.method + ' 失败（' + Number(error.code) + '）'));
    else req.resolve(result);
  }
  async call(method, params, timeout = 45000) {
    if (this.failure) throw this.failure;
    const id = ++this.seq;
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Codex ' + method + ' 超时')), timeout);
        this.pending.set(id, { method, resolve, reject });
        this.send({ id, method, params });
      });
    } finally {
      this.pending.delete(id);
      clearTimeout(timer);
    }
  }
  async init() {
    await this.call('initialize', { clientInfo: { name: 'feishu_local_codex', version: '1.0.0' } });
    this.send({ method: 'initialized', params: {} });
  }
  async close() {
    if (this.stopping) return this.exited;
    this.stopping = true;
    this.fail(new Error('Codex 会话已关闭'));
    this.child.stdin.end();
    const terminate = setTimeout(() => this.child.kill('SIGTERM'), 1500);
    const kill = setTimeout(() => this.child.kill('SIGKILL'), 3500);
    try { await this.exited; }
    finally { clearTimeout(terminate); clearTimeout(kill); }
  }
}

function listParams(cwd) {
  return { cwd, currentAccountOnly: true, archived: false, sourceKinds: sources,
    sortKey: 'updated_at', sortDirection: 'desc', limit: 100 };
}

async function openThread(rpc, cwd, threadId) {
  // Verify the original project before applying any overrides to a resumed thread.
  if (threadId) {
    const { data } = await rpc.call('thread/list', { ...listParams(cwd), includedThreadIds: [threadId] });
    const match = data.find(t => t.id === threadId && t.cwd === cwd);
    if (!match) throw new Error('当前账号或项目中没有此会话');
    if (match.status?.type === 'active') throw writerBusy();
  }
  const params = {
    cwd, ...review, sandbox: 'workspace-write',
    config: { 'sandbox_workspace_write.network_access': false, 'sandbox_workspace_write.writable_roots': [] },
  };
  const info = threadId
    ? await rpc.call('thread/resume', { ...params, threadId, excludeTurns: true })
    : await rpc.call('thread/start', params);
  const { thread, sandbox } = info;
  if (!thread?.id || (threadId && thread.id !== threadId) || thread.cwd !== cwd || info.cwd !== cwd)
    throw new Error('Codex 会话或项目路径不匹配，已停止');
  if (thread.status?.type === 'active') throw writerBusy();
  if (info.approvalPolicy !== review.approvalPolicy || info.approvalsReviewer !== review.approvalsReviewer ||
      sandbox?.type !== 'workspaceWrite' || sandbox.networkAccess === true ||
      sandbox.writableRoots?.some(root => root !== cwd))
    throw new Error('Codex 未启用预期的人工审批和项目沙箱，已停止');
  return thread.id;
}

function execute(rpc, { threadId, cwd, text, onApproval, onProgress, signal }) {
  return new Promise((resolve, reject) => {
    let turnId, done = false, approving = false, lastProgress = 0;
    const early = [];
    const answers = new Map();
    function finish(error) {
      if (done) return;
      done = true;
      rpc.handle = rpc.onFailure = undefined;
      signal.removeEventListener('abort', abort);
      if (error) return reject(error);
      const reply = [...answers.values()].join('\n\n').trim();
      if (!reply) return reject(new Error('Codex 本轮结束但未返回可展示的答复'));
      resolve({ threadId, text: reply });
    }
    async function abort() {
      if (turnId) {
        try { await rpc.call('turn/interrupt', { threadId, turnId }, 3000); } catch {}
      }
      finish(signal.reason);
    }
    async function approve({ method, id, params: p }) {
      const no = () => rpc.send({ id, ...deny(method) });
      if (method !== commandRequest || !onApproval || approving || signal.aborted ||
          p.threadId !== threadId || p.turnId !== turnId || p.networkApprovalContext ||
          ![undefined, 'command', 'humanCommand'].includes(p.kind) ||
          typeof p.command !== 'string' || !p.command.trim() || !isAbsolute(p.cwd || '')) return no();
      approving = true;
      let yes;
      try {
        yes = await onApproval({ kind: 'command', command: p.command, cwd: p.cwd, reason: p.reason || '' });
      } catch { yes = false; }
      finally { approving = false; }
      if (done || signal.aborted || yes !== true) return no();
      rpc.send({ id, result: { decision: 'accept' } });
    }
    function itemCompleted(item) {
      // Never send tool output, commentary, reasoning or unmoderated deltas to Feishu.
      if (item?.type !== 'agentMessage' || (item.phase != null && item.phase !== 'final_answer')) return;
      if (item.moderation?.moderated || ['hide', 'block'].includes(item.moderation?.display?.mode)) {
        answers.delete(item.id);
      } else if (typeof item.text === 'string') answers.set(item.id, item.text);
    }
    function handle(packet) {
      const { method, id, params: p = {} } = packet;
      if (done) return;
      if (p.threadId !== threadId) {
        if (id != null) rpc.send({ id, ...deny(method) });
        return;
      }
      if (!turnId) {
        if (id != null || ['item/started', 'item/completed', 'turn/completed'].includes(method))
          early.push(packet);
        return;
      }
      if (id != null) { void approve(packet); return; }
      if (method === 'turn/completed' && p.turn?.id === turnId) {
        if (signal.aborted) return finish(signal.reason);
        if (p.turn.status !== 'completed')
          return finish(new Error(p.turn.status === 'interrupted' ? 'Codex 任务已中断' : 'Codex 任务执行失败'));
        for (const item of p.turn.items || []) itemCompleted(item);
        return finish();
      }
      if (p.turnId !== turnId || signal.aborted) return;
      if (method === 'item/completed') itemCompleted(p.item);
      if (method === 'item/started' && Object.hasOwn(events, p.item?.type) && Date.now() - lastProgress >= 15000) {
        lastProgress = Date.now();
        Promise.resolve().then(() => onProgress?.(events[p.item.type])).catch(() => {});
      }
    }
    rpc.onFailure = finish;
    rpc.handle = handle;
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) return finish(signal.reason);
    rpc.call('turn/start', {
      threadId, cwd, ...review,
      sandboxPolicy: { type: 'workspaceWrite', writableRoots: [], networkAccess: false },
      input: [{ type: 'text', text }],
    }).then(({ turn }) => {
      if (done) return;
      if (!turn?.id) return finish(new Error('Codex 未返回本轮标识'));
      turnId = turn.id;
      for (const packet of early) handle(packet);
      early.length = 0;
    }).catch(finish);
  });
}

export class Codex {
  #active = new Set();
  constructor({ bin }) {
    if (!isAbsolute(bin)) throw new Error('需要提供 Codex 可执行文件的绝对路径');
    this.bin = bin;
  }
  async #withServer(dir, signal, fn) {
    if (!isAbsolute(dir)) throw new Error('需要指定绝对项目路径');
    const cwd = await realpath(dir);
    signal.throwIfAborted();
    const rpc = new Rpc(this.bin, cwd);
    this.#active.add(rpc);
    const stop = () => { if (!rpc.handle) void rpc.close(); };
    signal.addEventListener('abort', stop, { once: true });
    try {
      await rpc.init();
      return await fn(rpc, cwd);
    } catch (error) {
      signal.throwIfAborted();
      throw error;
    } finally {
      signal.removeEventListener('abort', stop);
      await rpc.close();
      this.#active.delete(rpc);
    }
  }
  async list(cwd) {
    return this.#withServer(cwd, AbortSignal.timeout(60000), async (rpc, dir) => {
      const { data } = await rpc.call('thread/list', listParams(dir));
      return data.filter(t => t.cwd === dir && t.id)
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .map(t => ({ id: t.id, title: (t.name || t.preview || '未命名会话').replace(/\s+/g, ' ').slice(0, 80),
          updatedAt: t.updatedAt, cwd: dir }));
    });
  }
  async run({ cwd, threadId, text, onApproval, onProgress, signal }) {
    if (typeof text !== 'string' || !text.trim()) throw new Error('请提供任务内容');
    const limit = AbortSignal.timeout(4 * 3600000);
    const cancel = signal ? AbortSignal.any([signal, limit]) : limit;
    return this.#withServer(cwd, cancel, async (rpc, dir) => {
      const id = await openThread(rpc, dir, threadId);
      return execute(rpc, { threadId: id, cwd: dir, text, onApproval, onProgress, signal: cancel });
    });
  }
  async close() { await Promise.all([...this.#active].map(rpc => rpc.close())); }
}
