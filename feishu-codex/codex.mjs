import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { isAbsolute, normalize } from 'node:path';
import { createInterface } from 'node:readline';

// The server evaluates eligible requests. Never synthesize an approval locally.
const manual = Object.freeze({approvalPolicy:'on-request',approvalsReviewer:'user'});
const automatic = Object.freeze({approvalPolicy:'on-request',approvalsReviewer:'auto_review'});
const sources = ['cli', 'vscode', 'exec', 'appServer'];
const events = {
  commandExecution: '正在执行本地命令',
  fileChange: '正在处理项目文件',
  webSearch: '正在查询公开资料',
  contextCompaction: '正在整理会话上下文',
};
const commandRequest = 'item/commandExecution/requestApproval';
// Distinguish a definite rejection from a missing or malformed acknowledgement.
const steerDeclined = Symbol('steerDeclined');
function declinedSteer(error) {
  return error?.code === -32601 ||
    ([-32600, -32602].includes(error?.code) &&
      /\b(?:no active turn|expected active turn id|cannot steer a (?:review|compact) turn)\b/i.test(error.message));
}
const writerBusy = () => Object.assign(new Error(
  '所选会话仍被占用，暂时无法安全分支。本次未执行，请稍后重发或发 /新建。'
), {code: 'writer_busy'});

function cleanEnv() {
  const keys = ['HOME', 'USER', 'LOGNAME', 'PATH', 'TMPDIR', 'LANG', 'LC_ALL', 'SHELL'];
  return Object.fromEntries(keys.filter(k => process.env[k]).map(k => [k, process.env[k]]));
}

const disabledFeatures=['--disable', 'apps', '--disable', 'plugins', '--disable', 'computer_use', '--disable', 'browser_use'];
const disabledServers=['act','node_repl'];

// On a clean installation, overriding just .enabled creates a partial table
// with no transport. Probe bootstrap settings, never credentials or history.
// For a missing table supply a disabled, inert stdio command. Existing HTTP
// and stdio definitions keep their own transport and remain disabled.
async function serverArgs(bin,cwd,signal) {
  const absent=new Set();
  for(;;){
    const args=[...disabledFeatures,...disabledServers.flatMap(name=>[
      '-c',absent.has(name)
        ? 'mcp_servers.'+name+'={enabled=false,command="/usr/bin/false"}'
        : 'mcp_servers.'+name+'.enabled=false',
    ])];
    if(absent.size===disabledServers.length)return args;
    signal.throwIfAborted();
    const detail=await new Promise(resolve=>{
      const check=execFile(bin,['app-server','--print-startup-config',...args],{
        cwd,env:cleanEnv(),timeout:4000,maxBuffer:256*1024,signal,
      },(error,stdout)=>{
        if(!error)return resolve('');
        try{
          const info=JSON.parse(stdout)?.error;
          resolve(info?.code===-32600 && info.data?.reason==='configLoad' ? info.data.detail : '');
        }catch{resolve('');}
      });
      check.stdin?.on('error',()=>{});
      check.stdin?.end();
    });
    signal.throwIfAborted();
    const name=disabledServers.find(key=>!absent.has(key) &&
      typeof detail==='string' && detail.trim()==='invalid transport\nin `mcp_servers.'+key+'`');
    if(!name)return args;
    absent.add(name);
  }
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
  constructor(bin, cwd, overrides) {
    this.child = spawn(bin, ['app-server','--listen','stdio://',...overrides], { cwd, env: cleanEnv(), stdio: ['pipe', 'pipe', 'ignore'] });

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
    else if (req.method === 'turn/steer' && result === undefined && declinedSteer(error))
      req.resolve(steerDeclined);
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

const sections = {wechat:'WechatCodex',feishu:'FeishuCodex'};

// Only the trusted attachment preparer supplies paths. Never interpret a
// path, URL or JSON object embedded in the user's text as a media request.
function userInput(text, attachments, wechat, steering=false) {
  if (typeof text!=='string' || !text.trim()) throw new Error('请提供任务内容');
  if (!Array.isArray(attachments) || attachments.length>32 || (!wechat && attachments.length))
    throw new Error('Codex 附件列表无效，未提交任务。');
  const input=[steering ? {type:'text',text,text_elements:[]} : {type:'text',text}];
  for (const attachment of attachments) {
    const {kind,path}=attachment??{};
    if (!['image','audio','file'].includes(kind) || typeof path!=='string' ||
        !isAbsolute(path) || normalize(path)!==path || /[\x00-\x1f\x7f]/.test(path))
      throw new Error('Codex 附件无效，未提交任务。');
    // Other files are referenced in the bridge's text, not a media item.
    if (kind!=='file') input.push({type:kind==='image'?'localImage':'localAudio',path});
  }
  return input;
}

const stages={fileChange:'修改文件',webSearch:'查询资料',imageView:'查看图片',contextCompaction:'整理上下文'};
function stageName(item) {
  if (item.type!=='commandExecution') return Object.hasOwn(stages,item.type)?stages[item.type]:null;
  const actions=item.commandActions;
  if (Array.isArray(actions) && actions.length &&
      actions.every(a=>['read','listFiles','search'].includes(a?.type))) return '检查文件';
  const cmd=typeof item.command==='string'?item.command.slice(0,1024):'';
  if (/\b(?:pytest|jest|vitest|xctest|unittest|ctest|test(?:Debug|Release)?UnitTest|test)\b/i.test(cmd)) return '测试';
  if (/\b(?:xcodebuild|make|ninja|cmake|build|assemble\w*|bundle(?:Debug|Release)|archive)\b/i.test(cmd)) return '构建';
  if (/\b(?:cat|ls|head|tail|rg|grep|find|stat|sed|wc|du)\b/.test(cmd)) return '检查文件';
  return '运行命令';
}
function stageStatus(item) {
  if (item.status==='declined' || item.status==='blocked') return 'blocked';
  if (item.status==='failed' || (Number.isInteger(item.exitCode)&&item.exitCode!==0)) return 'failed';
  if (item.status==='completed' || item.exitCode===0 ||
      (item.status==null && ['webSearch','imageView','contextCompaction'].includes(item.type))) return 'completed';
  return 'unknown';
}

// Sections control sidebar placement only. Never move a desktop conversation
// selected through /继续 merely because it was read or resumed from this app.
async function findSection(rpc, name) {
  let cursor;
  const seen = new Set();
  for(let n=0;n<10;n++){
    const page=await rpc.call('threadSection/list',{limit:100,cursor},3500);
    if(!Array.isArray(page?.data))throw Error('section list unavailable');
    const section=page.data.find(row=>row?.name===name);
    if(section)return section;
    if(!page.nextCursor)return null;
    if(seen.has(page.nextCursor))break;
    cursor=page.nextCursor;seen.add(cursor);
  }
  throw Error('section list truncated');
}

async function groupCreatedThread(rpc, threadId, name) {
  let section=await findSection(rpc,name);
  if(!section) ({section}=await rpc.call('threadSection/create',{name},3500));
  if(section?.name!==name||typeof section.id!=='string'||!section.id)throw Error('section unavailable');
  await rpc.call('thread/section/move',{threadId,sectionId:section.id},3500);
}

async function checkedThread(rpc,cwd,threadId) {
  const { data } = await rpc.call('thread/list', { ...listParams(cwd), includedThreadIds: [threadId] });
  const match = data.find(t => t.id === threadId && t.cwd === cwd);
  if (!match) throw new Error('当前账号或项目中没有此会话');
  if (match.status?.type === 'active') throw writerBusy();
  return match;
}

async function completedHead(rpc,cwd,threadId) {
  // A stdio server may see a desktop-owned thread as notLoaded even when
  // someone else holds the writer. Inspect the last stored turn without items.
  const match=await checkedThread(rpc,cwd,threadId);
  if(!['idle','notLoaded'].includes(match.status?.type)) throw writerBusy();
  const page=await rpc.call('thread/turns/list',{
    threadId,sortDirection:'desc',limit:1,itemsView:'notLoaded',
  });
  const head=page?.data?.[0];
  if(head?.status!=='completed'||typeof head.id!=='string'||!head.id||
      (head.itemsView!=null && head.itemsView!=='notLoaded'))throw writerBusy();
  return head.id;
}

function validateThread(info,cwd,original,forked,requested) {
  const { thread, sandbox } = info;
  if (typeof thread?.id!=='string'|| !thread.id || thread.cwd !== cwd || info.cwd !== cwd ||
      (original && !forked && thread.id !== original) ||
      (forked && (thread.id===original || thread.forkedFromId!==original || thread.status?.type!=='idle')))
    throw new Error('Codex 会话或项目路径不匹配，已停止');
  if (thread.status?.type === 'active') throw writerBusy();
  // A server may restrict an automatic request to human review. Keep that
  // restriction for the turn. Never silently upgrade a manual session.
  const review=info.approvalsReviewer==='user'?manual:
    requested===automatic && ['auto_review','guardian_subagent'].includes(info.approvalsReviewer)?automatic:null;
  if (!review || info.approvalPolicy !== review.approvalPolicy ||
      sandbox?.type !== 'workspaceWrite' || sandbox.networkAccess !== false ||
      !Array.isArray(sandbox.writableRoots) || sandbox.writableRoots.some(root => root !== cwd))
    throw new Error('Codex 未启用预期的审批策略和项目沙箱，已停止');
  return {id:thread.id,forked,review};
}

async function openThread(rpc, cwd, threadId, allowFork, signal, review) {
  const params = {
    cwd, ...review, sandbox: 'workspace-write',
    config: { 'sandbox_workspace_write.network_access': false, 'sandbox_workspace_write.writable_roots': [] },
  };
  if(!threadId){
    const info=await rpc.call('thread/start',params);
    return validateThread(info,cwd,null,false,review);
  }
  const match=await checkedThread(rpc,cwd,threadId);
  let info;
  try {
    info=await rpc.call('thread/resume',{...params,threadId,excludeTurns:true});
  } catch (error) {
    // Only this exact resume refusal occurs before turn/start. Never retry a
    // prompt, fall back to a blank chat, or take ownership of the other writer.
    if (!allowFork || error.code!=='writer_busy' ||
        !['idle','notLoaded'].includes(match.status?.type)) throw error;
    let lastTurnId;
    try {
      lastTurnId=await completedHead(rpc,cwd,threadId);
      signal.throwIfAborted();
      info=await rpc.call('thread/fork',{...params,threadId,lastTurnId,excludeTurns:true});
    } catch {signal.throwIfAborted();throw writerBusy();}
    const opened=validateThread(info,cwd,threadId,true,review);
    // Refuse a moving source even if a fork was successfully created.
    if(await completedHead(rpc,cwd,threadId)!==lastTurnId)throw writerBusy();
    return opened;
  }
  return validateThread(info,cwd,threadId,false,review);
}

function execute(rpc, { threadId, cwd, input, wechat, onTool, onCommentary, onAnswerReady, review, onReview, onApproval, onProgress, onRetry, onSteerReady, signal }) {
  return new Promise((resolve, reject) => {
    let turnId, done = false, approving = false, lastProgress = 0;
    let retryReported = false, awaitingProgress = false;
    let commentaryOpen = wechat && typeof onCommentary === 'function';
    const seenCommentary = new Set();
    const early = [];
    const reviewCompleted='item/autoApprovalReview/completed';
    const answers = new Map();
    const pendingSteers = new Set();
    const tools = new Map();
    function steer(message, attachments=[]) {
      if (done || signal.aborted || !turnId) return Promise.resolve('defer');
      let followup;
      try { followup=userInput(message,attachments,wechat,true); }
      catch { return Promise.resolve('defer'); }
      const pending = rpc.call('turn/steer', {
        threadId, expectedTurnId: turnId,
        input: followup,
      }, 5000).then(
        result => result === steerDeclined ? 'defer' : result?.turnId === turnId ? 'accepted' : 'unknown',
        () => 'unknown'
      );
      pendingSteers.add(pending);
      pending.then(() => pendingSteers.delete(pending));
      return pending;
    }
    // Status observers must never block a turn or receive server diagnostics.
    function report(callback, ...args) {
      try { Promise.resolve(callback?.(...args)).catch(() => {}); } catch {}
    }
    // Match server IDs only within this validated turn. The channel gets a
    // fresh opaque ID and a fixed label, never a command, path or tool output.
    function toolStarted(item) {
      if (!wechat || !onTool || typeof item?.id!=='string' || !item.id || item.id.length>512 ||
          typeof item.type!=='string' || tools.has(item.id) || tools.size>=4096) return;
      const name=stageName(item);
      if (!name) return;
      const tool={id:randomUUID(),name,type:item.type};
      tools.set(item.id,tool);
      report(onTool,{id:tool.id,phase:'start',name,status:'unknown'});
    }
    function toolEnded(key,tool,status) {
      tools.set(key,null); // prevent duplicate notifications from restarting this tool
      report(onTool,{id:tool.id,phase:'end',name:tool.name,status});
    }
    function progress(status) {
      awaitingProgress = false;
      lastProgress = Date.now();
      report(onProgress, status);
    }
    function finish(error) {
      if (done) return;
      done = true;
      for (const [key,tool] of tools) if (tool) toolEnded(key,tool,'unknown');
      tools.clear();
      rpc.handle = rpc.onFailure = undefined;
      signal.removeEventListener('abort', abort);
      report(onSteerReady, null);
      if (error) return reject(error);
      const reply = [...answers.values()].join('\n\n').trim();
      if (!reply) return reject(new Error('Codex 本轮结束但未返回可展示的答复'));
      // turn/completed may arrive before the last turn/steer reply on stdio.
      // Keep reading responses until it settles, without accepting new input.
      Promise.all(pendingSteers).then(() => resolve({ threadId, text: reply }), reject);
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
    function completedCommentary(item) {
      if (!commentaryOpen || done || signal.aborted || typeof item.id !== 'string' ||
          !item.id.trim() || item.id.length > 512 || seenCommentary.size >= 1024 ||
          seenCommentary.has(item.id)) return;
      // A hidden or paused item cannot reappear via a duplicate completion.
      seenCommentary.add(item.id);
      const moderation = item.moderation;
      if (approving || item.delivery != null || item.questions != null ||
          typeof item.text !== 'string' || !item.text.trim() ||
          (moderation != null && (moderation.moderated !== false ||
            (moderation.display != null && moderation.display.mode !== 'show')))) return;
      if (awaitingProgress) progress('正在生成回复');
      report(onCommentary, item.text.trim());
    }
    function itemCompleted(item, live = false) {
      const tool=tools.get(item?.id);
      if (tool && item.type===tool.type) toolEnded(item.id,tool,stageStatus(item));
      if (item?.type !== 'agentMessage') return;
      // Only a live, completed public message is eligible. Never replay
      // turn/completed snapshots or use a progress note as the final answer.
      if (item.phase === 'commentary') {
        if (live) completedCommentary(item);
        return;
      }
      if (item.phase != null && item.phase !== 'final_answer') return;
      if (item.phase === 'final_answer') commentaryOpen = false;
      if (item.moderation?.moderated || ['hide', 'block'].includes(item.moderation?.display?.mode)) {
        answers.delete(item.id);
      } else if (typeof item.text === 'string') {
        answers.set(item.id, item.text);
        if (awaitingProgress && item.text.trim()) progress('正在生成回复');
      }
    }
    function handle(packet) {
      const { method, id, params: p = {} } = packet;
      if (done) return;
      if (p.threadId !== threadId) {
        if (id != null) rpc.send({ id, ...deny(method) });
        return;
      }
      if (!turnId) {
        if (id != null || method===reviewCompleted || (method === 'error' && p.willRetry === true) ||
            ['item/started', 'item/completed', 'item/agentMessage/delta', 'turn/completed'].includes(method))
          early.push(packet);
        return;
      }
      if (id != null) { void approve(packet); return; }
      if (method === 'turn/completed' && p.turn?.id === turnId) {
        // Drop queued progress before pending steers and sidebar updates drain.
        if (wechat) report(onAnswerReady);
        if (signal.aborted) return finish(signal.reason);
        for (const item of p.turn.items || []) itemCompleted(item);
        if (p.turn.status !== 'completed')
          return finish(new Error(p.turn.status === 'interrupted' ? 'Codex 任务已中断' : 'Codex 任务执行失败'));
        return finish();
      }
      if (p.turnId !== turnId || signal.aborted) return;
      if (method===reviewCompleted && review===automatic) {
        // Notifications are final outcomes, never permission to retry a command.
        const status=p.review?.status;
        if (['approved','denied','timedOut','aborted'].includes(status)) report(onReview,status);
        return;
      }
      if (method === 'error' && p.willRetry === true && !retryReported) {
        // The server owns the retry. Never submit another turn/start here.
        retryReported = awaitingProgress = true;
        report(onRetry);
      }
      if (awaitingProgress && method === 'item/agentMessage/delta' &&
          typeof p.delta === 'string' && p.delta.trim()) progress('正在生成回复');
      if (method === 'item/completed') itemCompleted(p.item, true);
      if (method === 'item/started') toolStarted(p.item);
      if (method === 'item/started' && Object.hasOwn(events, p.item?.type) &&
          (awaitingProgress || Date.now() - lastProgress >= 15000)) progress(events[p.item.type]);
    }
    rpc.onFailure = finish;
    rpc.handle = handle;
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) return finish(signal.reason);
    rpc.call('turn/start', {
      threadId, cwd, ...review,
      sandboxPolicy: { type: 'workspaceWrite', writableRoots: [], networkAccess: false },
      input,
    }).then(({ turn }) => {
      if (done) return;
      if (typeof turn?.id !== 'string' || !turn.id) return finish(new Error('Codex 未返回本轮标识'));
      turnId = turn.id;
      if (turn.status != null && turn.status !== 'inProgress') commentaryOpen = false;
      for (const packet of early) handle(packet);
      early.length = 0;
      if (!done && !signal.aborted && (turn.status == null || turn.status === 'inProgress'))
        report(onSteerReady, steer);
    }).catch(finish);
  });
}

export class Codex {
  #active = new Set();
  #starting = new Set();
  constructor({ bin, channel }) {
    this.section=Object.hasOwn(sections,channel)?sections[channel]:null;
    if (!isAbsolute(bin)) throw new Error('需要提供 Codex 可执行文件的绝对路径');
    this.bin = bin;
  }
  async #withServer(dir, signal, fn) {
    if (!isAbsolute(dir)) throw new Error('需要指定绝对项目路径');
    const cwd = await realpath(dir);
    signal.throwIfAborted();
    const controller=new AbortController();
    this.#starting.add(controller);
    let args;
    try { args=await serverArgs(this.bin,cwd,AbortSignal.any([signal,controller.signal])); }
    finally {this.#starting.delete(controller);}
    signal.throwIfAborted();
    const rpc = new Rpc(this.bin, cwd,args);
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
  async list(cwd,{sectionOnly=false}={}) {
    return this.#withServer(cwd, AbortSignal.timeout(60000), async (rpc, dir) => {
      const params=listParams(dir);
      if(sectionOnly){
        if(!this.section)return [];
        const section=await findSection(rpc,this.section);
        if(!section?.id)return [];
        params.sectionId=section.id;
      }
      const { data } = await rpc.call('thread/list',params);
      return data.filter(t => t.cwd === dir && t.id && (!sectionOnly || t.section?.id===params.sectionId))
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .map(t => ({ id: t.id, title: (t.name || t.preview || '未命名会话').replace(/\s+/g, ' ').slice(0, 80),
          updatedAt: t.updatedAt, cwd: dir }));
    });
  }
  async run({ cwd, threadId, text, attachments=[], onTool, onCommentary, onAnswerReady, autoReview, onReview, onApproval, onProgress, onRetry, onSteerReady, signal, onFork }) {
    const wechat=this.section===sections.wechat;
    const input=userInput(text,attachments,wechat);
    const limit = AbortSignal.timeout(4 * 3600000);
    const cancel = signal ? AbortSignal.any([signal, limit]) : limit;
    return this.#withServer(cwd, cancel, async (rpc, dir) => {
      const requested=wechat && autoReview===true ? automatic : manual;
      const {id,forked,review}=await openThread(rpc,dir,threadId,!!this.section,cancel,requested);
      cancel.throwIfAborted();
      if(requested===automatic)onReview?.(review===automatic?'active':'manual');
      if(forked) await onFork?.(id);
      cancel.throwIfAborted();
      const answer=await execute(rpc,{threadId:id,cwd:dir,input,wechat,onTool,onCommentary,onAnswerReady,review,onReview,onApproval,onProgress,onRetry,onSteerReady,signal:cancel});
      if(forked) answer.forked=true;
      // A fresh thread may not be persisted until after its first turn.
      if(this.section && (!threadId||forked) && !cancel.aborted){
        try {await groupCreatedThread(rpc,id,this.section);}
        catch {answer.sectionFailed=true;}
      }
      return answer;
    });
  }
  async close() {
    for(const c of this.#starting)c.abort(new Error('Codex 会话已关闭'));
    await Promise.all([...this.#active].map(rpc => rpc.close()));
  }
}
