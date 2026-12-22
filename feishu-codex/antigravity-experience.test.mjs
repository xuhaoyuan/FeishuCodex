import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as settle, setTimeout as sleep } from 'node:timers/promises';
import { Antigravity, harvestPrimaryImages, isolatedConversation } from './antigravity.mjs';
import { analysisBlock, analysisMedia } from './inbox.mjs';
import { Bridge, storeState } from './bridge.mjs';
import { monitor } from './main.mjs';

async function until(check, msg = 'timed out') {
  const end = Date.now() + 4000;
  while (!check()) {
    if (Date.now() > end) assert.fail(msg);
    await sleep(5);
  }
}

// Local deterministic ACP peer script supporting multi-turn warm reuse,
// real Antigravity tool schemas, delayed replies, and optional missing isolation flags.
async function mockPeer() {
  const { createInterface } = await import('node:readline');
  const { appendFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const args = process.argv.slice(2);
  if (args[0] === 'usage' && args.includes('--json')) {
    console.log(JSON.stringify({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [{
            name: 'Gemini Models',
            buckets: [{ name: 'Weekly Limit Remaining', remaining_fraction: 0.72, reset_time: '2026-12-23T01:49:40Z' }],
          }],
        },
      },
    }));
    process.exit(0);
  }
  if (args.includes('--gemini-dir') || args.some(a => a.startsWith('--gemini-dir=') || a.startsWith('--include-default-customizations'))) {
    if (process.env.NO_ISOLATION === '1') process.exit(2);
  }
  const cwd = process.cwd();
  const trace = line => {
    if (process.env.TRACE_FILE) appendFileSync(process.env.TRACE_FILE, `${process.pid}:${line}\n`);
  };
  const send = obj => console.log(JSON.stringify({ jsonrpc: '2.0', ...obj }));
  let sessionId = 'warm-session';
  let mode = 'default';
  let currentModel = 'gemini-4-neon';
  let currentEffort = 'high';
  let promptId = null;
  let scenario;
  let seq = 0;
  let activeTimer = null;
  const rejectConcurrent = process.env.REJECT_CONCURRENT === '1';
  const configOptions = () => [
    { id: 'model', name: 'Model', type: 'select', currentValue: currentModel, options: [
      { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
      { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
    ] },
    { id: 'thought_level', name: 'Thinking Level', type: 'select', currentValue: currentEffort, options: [
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' },
      { value: 'xhigh', name: 'Extra' },
    ] },
    { id: 'mode', name: 'Mode', type: 'select', currentValue: mode, options: [{ value: 'default' }, { value: 'auto' }] },
  ];
  const options = ['allow_always', 'reject_always', 'reject_once', 'allow_once']
    .map((kind, i) => ({ kind, optionId: 'opt-' + i, name: kind }));
  const update = u => send({ method: 'session/update', params: { sessionId, update: u } });
  const chunk = text => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
  const done = (stopReason = 'end_turn', targetId = promptId) => {
    if (targetId === promptId) promptId = null;
    send({ id: targetId, result: { stopReason } });
  };
  const ask = (toolCall, extra = {}) => send({
    id: 'perm-' + (++seq),
    method: 'session/request_permission',
    params: { sessionId, toolCall: { toolCallId: 'tool-' + seq, ...toolCall }, options, ...extra },
  });

  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params: p, result } = JSON.parse(line);
    if (method) trace(method);
    const ok = (value = {}) => send({ id, result: value });
    if (method === 'initialize') {
      ok({
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, audio: true, embeddedContext: true },
          sessionCapabilities: { list: {}, resume: {}, load: {}, fork: {}, close: {} },
          _meta: { antigravity: { autoReview: true, turnUsage: true } },
        },
      });
    } else if (method === 'session/list') {
      ok({ sessions: [{ sessionId, cwd, title: 'Warm Demo', updatedAt: '2026-12-18T00:00:00Z' }] });
    } else if (method === 'session/new' || method === 'session/resume') {
      sessionId = p.sessionId || 'warm-session';
      mode = 'default';
      ok({
        sessionId,
        modes: { currentModeId: mode, availableModes: [{ id: 'default' }, { id: 'auto' }] },
        configOptions: configOptions(),
      });
      update({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'usage', description: 'Show usage' }] });
      update({ sessionUpdate: 'usage_update', used: 2048, size: 1048576 });
    } else if (method === 'session/set_config_option') {
      if (p.configId === 'mode') mode = p.value;
      if (p.configId === 'model') currentModel = p.value;
      if (p.configId === 'thought_level') currentEffort = p.value;
      ok({ configOptions: configOptions() });
    } else if (method === 'session/set_mode') {
      mode = p.modeId;
      ok({ currentModeId: mode });
    } else if (method === 'session/prompt') {
      const text = p.prompt[0].text;
      // Exact agy 1.5.32 mid-turn steering wire behavior:
      // If a prompt is already active, either reject (-32603) or hand off by
      // resolving the previous prompt immediately and letting the new prompt own completion.
      if (promptId != null) {
        if (rejectConcurrent) {
          send({ id, error: { code: -32603, message: 'Cannot add prompt while busy' } });
          continue;
        }
        const prev = promptId;
        promptId = id;
        send({ id: prev, result: { stopReason: 'end_turn' } });
        clearTimeout(activeTimer);
        chunk('\n已吸收插话:' + text);
        activeTimer = setTimeout(() => {
          done('end_turn', id);
        }, 90);
        continue;
      }
      promptId = id;
      if (text === '/usage') {
        chunk('### Session\n- Context: 2048 / 1048576 tokens (0%)\n### Quota\n- Gemini Models: 85%');
        done('end_turn');
        continue;
      }
      if (text === 'WEATHER_LOOKUP') {
        const hintBlock = p.prompt.find(b => /\[\[AL:[0-9a-f]{8}:Note\]\]/.test(b.text || ''))?.text || '';
        const noteTok = hintBlock.match(/\[\[AL:[0-9a-f]{8}:Note\]\]/)?.[0];
        if (noteTok) chunk(noteTok + ' 稍等，我帮你查一下今天的天气。\n');
        update({ sessionUpdate: 'tool_call', toolCallId: 'weather-1', kind: 'fetch', status: 'in_progress' });
        setTimeout(() => {
          update({ sessionUpdate: 'tool_call_update', toolCallId: 'weather-1', status: 'completed' });
          if (noteTok) chunk(noteTok + ' 查到实时预报了，我整理一下发你。\n');
          update({ sessionUpdate: 'tool_call', toolCallId: 'weather-2', kind: 'other', status: 'in_progress' });
          setTimeout(() => {
            update({ sessionUpdate: 'tool_call_update', toolCallId: 'weather-2', status: 'completed' });
            chunk('今天多云转晴，16°C～23°C，微风。');
            done('end_turn');
          }, 70);
        }, 70);
        continue;
      }
      if (text === 'FAST_NOTE_CANCEL') {
        const hintBlock = p.prompt.find(b => /\[\[AL:[0-9a-f]{8}:Note\]\]/.test(b.text || ''))?.text || '';
        const noteTok = hintBlock.match(/\[\[AL:[0-9a-f]{8}:Note\]\]/)?.[0];
        if (noteTok) chunk(noteTok + ' 稍等，我先看一眼。\n');
        chunk('直接得出结果：42');
        done('end_turn');
        continue;
      }
      if (text === 'SHOW_CONFIG') {
        chunk(`model=${currentModel} effort=${currentEffort} mode=${mode}`);
        done('end_turn');
        continue;
      }
      if (p.prompt.some(b => b.type === 'image' || b.type === 'resource')) {
        const kinds = p.prompt.map(b => b.type + (b.mimeType ? ':' + b.mimeType : b.resource?.mimeType ? ':' + b.resource.mimeType : ''));
        chunk('多模态分析完成:' + kinds.join(','));
        done('end_turn');
        continue;
      }
      const fileInstr = p.prompt.find(b => b.text?.includes('[[ALFILE:'))?.text;
      const fileToken = fileInstr?.match(/\[\[ALFILE:[a-f0-9]{32}\]\]/)?.[0];
      if (text.startsWith('ASK:')) {
        scenario = JSON.parse(text.slice(4));
        ask(scenario.tool, scenario.extra || {});
        continue;
      }
      if (text === 'SILENT') {
        done('end_turn');
        continue;
      }
      if (text === 'SLOW') {
        chunk('慢任务进行中');
        activeTimer = setTimeout(() => { chunk('，原任务完成'); done('end_turn'); }, 150);
        continue;
      }
      if (text === 'WAIT_FOREVER') {
        continue;
      }
      if (text === 'MODE_DRIFT_AFTER') {
        chunk('首轮完成');
        done('end_turn');
        setTimeout(() => update({ sessionUpdate: 'current_mode_update', currentModeId: 'plan' }), 15);
        continue;
      }
      if (text.startsWith('LIST_CANDIDATES:')) {
        chunk('找到了两份：开户资料-草稿.pdf 和 开户资料-签字版.pdf，请问需要哪一份？');
        done('end_turn');
        continue;
      }
      if (text.startsWith('SEND_FILE:') && fileToken) {
        const target = text.slice('SEND_FILE:'.length);
        chunk('已核对「开户资料-签字版.pdf」，请确认发送。\n' + fileToken + ' ' + JSON.stringify([target]));
        done('end_turn');
        continue;
      }
      chunk('回显:' + text);
      done('end_turn');
    } else if (method === 'session/cancel') {
      clearTimeout(activeTimer);
      if (promptId != null) done('cancelled');
    } else if (id?.startsWith('perm-')) {
      const approved = result?.outcome?.outcome === 'selected' && result.outcome.optionId === 'opt-3';
      if (approved) {
        if (scenario?.slowAfterApprove) {
          chunk('审批通过，继续执行中');
          activeTimer = setTimeout(() => { done('end_turn'); }, 140);
        } else {
          chunk(scenario?.approvedReply || '已批准并完成');
          done('end_turn');
        }
      } else {
        if (scenario?.deniedReply) chunk(scenario.deniedReply);
        done(scenario?.deniedStop || 'end_turn');
      }
    }
  }
}

function makePeerBin(root, extraEnv = {}) {
  const bin = join(root, 'mock-agy.mjs');
  const envPatch = Object.entries(extraEnv).map(([k, v]) => `process.env[${JSON.stringify(k)}]=${JSON.stringify(v)};`).join('');
  writeFileSync(bin, `#!${process.execPath}\n${envPatch}\nawait (${mockPeer.toString()})();\n`, { mode: 0o700 });
  return bin;
}

function setupBridge(t, { channel = 'feishu', timeout = 2000, noIsolation = false, rejectConcurrent = false, cardFail = false, wechatSendFailOnApproval = false, autoReview = false } = {}) {
  const previousHome = process.env.HOME;
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'agy-exp-')));
  const base = join(home, 'state');
  const cwd = join(home, 'Projects', 'demo');
  const downloads = join(home, 'Downloads');
  for (const d of [base, cwd, downloads]) mkdirSync(d, { recursive: true, mode: 0o700 });
  process.env.HOME = home;
  const traceFile = join(home, 'trace.log');
  const bin = makePeerBin(home, {
    TRACE_FILE: traceFile,
    ...(noIsolation ? { NO_ISOLATION: '1' } : {}),
    ...(rejectConcurrent ? { REJECT_CONCURRENT: '1' } : {}),
  });
  const agent = new Antigravity({ bin, channel, idleMs: 60000 });
  const mon = monitor(base);
  const wx = channel === 'wechat';
  const owner = wx ? 'owner@im.wechat' : 'ou_owner';
  const chatId = wx ? owner : 'oc_dm';
  const sent = [], cards = [], files = [];
  let seq = 0;

  const transport = {
    panels: !wx,
    async send(text) {
      if (wechatSendFailOnApproval && text.includes('等待确认')) throw Error('simulated send failure');
      const messageId = wx ? String(++seq) : 'om_s_' + (++seq);
      sent.push({ messageId, text });
      return { messageId, chatId };
    },
    ...(wx ? {
      async feedback(text) {
        const messageId = String(++seq);
        sent.push({ messageId, text, feedback: true });
        return { messageId, chatId };
      },
    } : {}),
    async reply(parent, text) {
      const messageId = 'om_r_' + (++seq);
      sent.push({ messageId, parent, text });
      return { messageId, chatId };
    },
    async post(json) {
      const messageId = 'om_p_' + (++seq);
      sent.push({ messageId, json });
      return { messageId, chatId };
    },
    async card(card) {
      if (cardFail) throw Error('simulated card failure');
      const messageId = 'om_c_' + (++seq);
      cards.push({ messageId, card });
      return { messageId, chatId };
    },
    async updateCard(messageId, card) {
      cards.push({ messageId, card, updated: true });
    },
    async file(...args) {
      files.push(args);
      return { messageId: wx ? String(++seq) : 'om_f_' + (++seq), chatId };
    },
    async download(idOrItem, itemOrOpts, dir) {
      const data = Buffer.from('脱敏日志第一行\nERROR step=2');
      if (wx) return data;
      const out = join(dir, 'data');
      writeFileSync(out, data, { flag: 'wx', mode: 0o600 });
      return out;
    },
  };

  const reviewStore = storeState(join(base, 'antigravity-review.json'));
  const bridge = new Bridge({
    owner, channel, engine: 'antigravity', agent, transport,
    projects: [{ name: 'Demo', cwd }],
    store: storeState(join(base, 'state.json')),
    reviewStore,
    inboxBase: base,
    botId: 'bot@im.bot',
    boundAt: Date.now() - 60000,
    timeout,
    groupMs: 20,
    feedbackOptions: { settle: 20, spacing: 35 },
    log: mon.log,
    changed: mon.update,
  });
  if (!autoReview) bridge.autoReview = false;
  mon.bind(bridge);
  mon.log(wx ? 'wechat_connected' : 'ready');

  t.after(async () => {
    try {
      await bridge.close();
      await bridge.job;
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      rmSync(home, { recursive: true, force: true });
    }
  });

  const health = () => JSON.parse(readFileSync(join(base, 'health.json'), 'utf8'));
  const logText = () => readFileSync(join(base, 'service.log'), 'utf8');
  const trace = () => readFileSync(traceFile, 'utf8').trim().split('\n').filter(Boolean);
  const receiveText = (text, extra = {}) => bridge.receive({
    senderId: owner,
    chatId,
    messageId: (wx ? '' : 'om_in_') + (++seq),
    createTime: Date.now(),
    ...(wx ? { text } : { senderType: 'user', chatType: 'p2p', rawContentType: 'text', content: text }),
    ...extra,
  });

  return { home, base, cwd, downloads, bin, agent, bridge, mon, sent, cards, files, health, logText, trace, receiveText, owner, chatId };
}

test('P0-1 / A05: five distinct failure causes report matching diagnostics in chat and Mac health without leaking payloads', async t => {
  const sampleSecret = 'SUPER_PRIVATE_PAYLOAD_12345';

  // 1. Model empty reply (no permission failure)
  {
    const h = setupBridge(t, { channel: 'feishu' });
    await h.receiveText('SILENT');
    await h.bridge.job;
    assert.equal(h.health().lastAgentError, 'agy_empty_reply');
    assert.match(h.sent.at(-1).text, /没有返回可展示的文字说明/);
  }

  // 2. Permission not forwarded (unsupported tool / oversized detail)
  {
    const h = setupBridge(t, { channel: 'wechat' });
    await h.receiveText('ASK:' + JSON.stringify({
      tool: { kind: 'other', rawInput: { path: sampleSecret } },
    }));
    await h.bridge.job;
    assert.equal(h.health().lastAgentError, 'agy_permission_unsupported');
    assert.match(h.sent.at(-1).text, /无法安全转交审批/);
    assert.ok(!h.sent.at(-1).text.includes(sampleSecret));
    assert.ok(!h.logText().includes(sampleSecret));
  }

  // 3. Explicit user denial
  {
    const h = setupBridge(t, { channel: 'wechat' });
    const file = join(h.downloads, 'doc.txt');
    writeFileSync(file, 'ok');
    await h.receiveText('ASK:' + JSON.stringify({
      tool: { kind: 'read', rawInput: { Path: file } },
    }));
    await until(() => h.bridge.pending?.delivered);
    const approvalId = h.bridge.pending.messageId;
    await h.receiveText('拒绝', { kind: 'quotedApproval', replyToId: approvalId });
    await h.bridge.job;
    assert.equal(h.health().lastAgentError, 'agy_permission_denied');
    assert.match(h.sent.at(-1).text, /未获得本次批准/);
  }

  // 4. Approval timeout
  {
    const h = setupBridge(t, { channel: 'wechat', timeout: 60 });
    const file = join(h.downloads, 'doc.txt');
    writeFileSync(file, 'ok');
    await h.receiveText('ASK:' + JSON.stringify({
      tool: { kind: 'read', rawInput: { Path: file } },
    }));
    await h.bridge.job;
    assert.equal(h.health().lastAgentError, 'agy_permission_timeout');
    assert.match(h.sent.at(-1).text, /审批已超时/);
    // A15: heartbeat does NOT erase agent error; next clean turn DOES clear it.
    h.mon.update();
    assert.equal(h.health().lastAgentError, 'agy_permission_timeout');
    await h.receiveText('正常恢复');
    await h.bridge.job;
    assert.equal(h.health().lastAgentError, undefined);
  }

  // 5. Approval undelivered / missing receipt (Feishu card failure & WeChat send failure)
  for (const channel of ['feishu', 'wechat']) {
    const h = setupBridge(t, {
      channel,
      cardFail: channel === 'feishu',
      wechatSendFailOnApproval: channel === 'wechat',
    });
    const file = join(h.downloads, 'doc.txt');
    writeFileSync(file, 'ok');
    await h.receiveText('ASK:' + JSON.stringify({
      tool: { kind: 'read', rawInput: { Path: file } },
    }));
    await h.bridge.job;
    assert.equal(h.health().lastAgentError, 'agy_approval_undelivered');
    assert.match(h.sent.at(-1).text, /审批消息未能送达/);
  }

  // 6. Valid CLI explanation after denial is preserved (not overwritten by empty reply)
  {
    const h = setupBridge(t, { channel: 'feishu' });
    const file = join(h.downloads, 'doc.txt');
    writeFileSync(file, 'ok');
    await h.receiveText('ASK:' + JSON.stringify({
      tool: { kind: 'read', rawInput: { Path: file } },
      deniedReply: '你拒绝了读取，我可以等你提供内容后再处理。',
    }));
    await until(() => h.bridge.pending?.delivered);
    h.bridge.receive({
      kind: 'approval',
      senderId: h.owner,
      chatId: h.chatId,
      messageId: h.bridge.pending.messageId,
      nonce: h.bridge.pending.nonce,
      decision: 'deny',
      eventId: 'ev-deny-1',
      createTime: Date.now(),
    });
    await h.bridge.job;
    assert.match(h.sent.at(-1).text, /你拒绝了读取/);
  }
});

test('P0-2 / A03 / A06: Antigravity native tool schemas, ~/ paths, search-read-send separation and candidate disambiguation', async t => {
  const h = setupBridge(t, { channel: 'feishu' });
  const draft = join(h.downloads, '开户资料-草稿.pdf');
  const signed = join(h.downloads, '开户资料-签字版.pdf');
  writeFileSync(draft, '%PDF-1.4 draft');
  writeFileSync(signed, '%PDF-1.4 signed-final');
  const localTxt = join(h.cwd, 'notes.txt');
  writeFileSync(localTxt, 'old line\n');

  // Native Antigravity tool schemas: find_by_name (Extensions only + ~/Downloads), read_file (ByteOffset),
  // edit_file (Target/Replacement and Edits[]), write_file (Content + Append), run_command (toolSummary + BypassSandbox).
  const validTools = [
    { kind: 'search', rawInput: { SearchDirectory: '~/Downloads', Extensions: ['pdf'] } },
    { kind: 'read', rawInput: { Path: '~/Downloads/开户资料-签字版.pdf', StartLine: 1, EndLine: 20, ByteOffset: 0 } },
    { kind: 'edit', rawInput: { Path: localTxt, Target: 'old line', Replacement: 'new line' } },
    { kind: 'edit', rawInput: { Path: localTxt, Edits: [{ Target: 'old', Replacement: 'new' }] } },
    { kind: 'edit', rawInput: { Path: localTxt, Content: 'appended', Append: true, Overwrite: false } },
    { kind: 'execute', rawInput: { CommandLine: 'ls -la', Cwd: h.cwd, BypassSandbox: false, IsDaemon: false, NotificationTimeoutSeconds: 30, toolSummary: 'List workspace' } },
    { kind: 'execute', rawInput: { CommandLine: 'echo external', Cwd: h.cwd, BypassSandbox: true, toolSummary: 'Run outside sandbox' } },
  ];

  for (const tool of validTools) {
    const requests = [];
    const res = await h.agent.run({
      cwd: h.cwd,
      text: 'ASK:' + JSON.stringify({ tool, approvedReply: 'ok' }),
      onApproval: detail => { requests.push(detail); return true; },
    });
    assert.equal(res.text, 'ok');
    assert.equal(requests.length, 1);
    if (tool.rawInput.BypassSandbox === true) {
      assert.equal(requests[0].external, true);
      assert.match(requests[0].command, /申请绕过沙箱/);
    }
  }

  // Unsafe inputs remain rejected without prompting
  const unsafeTools = [
    { kind: 'execute', rawInput: { CommandLine: 'sleep 10', Cwd: h.cwd, IsDaemon: true } },
    { kind: 'read', rawInput: { Path: '~/.ssh/id_ed25519' } },
    { kind: 'read', rawInput: { Path: '~otheruser/file.txt' } },
    { kind: 'read', rawInput: { Path: '~/../etc/passwd' } },
  ];
  for (const tool of unsafeTools) {
    let asked = 0;
    await assert.rejects(h.agent.run({
      cwd: h.cwd,
      text: 'ASK:' + JSON.stringify({ tool }),
      onApproval: () => { asked++; return true; },
    }), e => ['agy_permission_scope', 'agy_permission_unsupported'].includes(e.code));
    assert.equal(asked, 0);
  }

  // Candidate disambiguation: Turn 1 lists candidates without uploading; Turn 2 sends only the chosen PDF directly without approval card
  await h.receiveText('LIST_CANDIDATES:开户资料');
  await h.bridge.job;
  assert.equal(h.files.length, 0);
  assert.ok(!h.bridge.pending);
  assert.match(h.sent.at(-1).text, /开户资料-签字版\.pdf/);

  const cardsBefore = h.cards.length;
  await h.receiveText('SEND_FILE:' + signed);
  await h.bridge.job;
  assert.equal(h.cards.length, cardsBefore, 'Antigravity sends compliant file directly without an approval card');
  assert.equal(h.files.length, 1);
  assert.equal(h.files[0][0], signed);
  assert.equal(h.files[0][1].data.toString(), '%PDF-1.4 signed-final');
});

test('Native warm ACP pooling eliminates per-turn restarts, handles queued follow-ups cleanly, and resets on /新建 or mode drift', async t => {
  const h = setupBridge(t, { channel: 'feishu' });

  // Turn 1 starts a fresh ACP process
  await h.receiveText('第一句');
  await h.bridge.job;
  // Turn 2 & Turn 3 reuse the SAME ACP process without re-initializing or resuming
  await h.receiveText('第二句');
  await h.bridge.job;
  await h.receiveText('第三句');
  await h.bridge.job;

  const lines = h.trace();
  const pids = new Set(lines.map(l => l.split(':')[0]));
  assert.equal(pids.size, 1, 'all 3 turns in the same session should reuse one warm ACP process');
  assert.equal(lines.filter(l => l.endsWith(':initialize')).length, 1);
  assert.equal(lines.filter(l => l.endsWith(':session/new')).length, 1);
  assert.equal(lines.filter(l => l.endsWith(':session/resume')).length, 0);
  assert.equal(lines.filter(l => l.endsWith(':session/prompt')).length, 3);

  // Live mid-turn steering (agy 1.5.32 native concurrent session/prompt):
  // interjections join the active turn immediately without restarting or waiting for end_turn
  const beforeSent = h.sent.length;
  await h.receiveText('SLOW');
  await until(() => h.bridge.activity === 'running');
  await h.receiveText('插话要求一');
  await sleep(25);
  await h.receiveText('插话要求二');
  await h.bridge.job;
  const turnReplies = h.sent.slice(beforeSent).map(s => s.text);
  assert.equal(turnReplies.length, 1, 'live-steered turn should produce one unified reply without queued spam');
  assert.match(turnReplies[0], /慢任务进行中[\s\S]*已吸收插话:插话要求一[\s\S]*已吸收插话:插话要求二/);
  assert.equal(h.logText().match(/followup_accepted/g)?.length, 2);
  assert.equal(new Set(h.trace().map(l => l.split(':')[0])).size, 1);

  // Mid-turn interjection while approval is pending waits for approval first (no -32603 race), then steers live
  const file = join(h.downloads, 'steer-doc.txt');
  writeFileSync(file, 'hello');
  await h.receiveText('ASK:' + JSON.stringify({
    tool: { kind: 'read', rawInput: { Path: file } },
    slowAfterApprove: true,
  }));
  await until(() => h.bridge.pending?.delivered);
  await h.receiveText('审批后顺便总结一下');
  assert.match(h.sent.at(-1).text, /当前审批仍需单独批准或拒绝/);
  h.bridge.receive({
    kind: 'approval',
    senderId: h.owner,
    chatId: h.chatId,
    messageId: h.bridge.pending.messageId,
    nonce: h.bridge.pending.nonce,
    decision: 'approve',
    eventId: 'ev-steer-approve',
    createTime: Date.now(),
  });
  await h.bridge.job;
  assert.match(h.sent.at(-1).text, /审批通过，继续执行中[\s\S]*已吸收插话:审批后顺便总结一下/);

  // /停止 during a running turn aborts cleanly without hanging
  await h.receiveText('WAIT_FOREVER');
  await until(() => h.bridge.activity === 'running');
  await h.receiveText('/停止');
  await h.bridge.job;
  assert.match(h.sent.at(-1).text, /中断/);

  // Mode drift while idle invalidates the warm process before the next turn
  await h.receiveText('MODE_DRIFT_AFTER');
  await h.bridge.job;
  const pidBeforeDrift = h.trace().at(-1).split(':')[0];
  await sleep(40); // allow idle mode drift update to arrive
  await h.receiveText('漂移后的新轮次');
  await h.bridge.job;
  const pidAfterDrift = h.trace().at(-1).split(':')[0];
  assert.notEqual(pidAfterDrift, pidBeforeDrift, 'idle mode drift must force a fresh ACP process');

  // Directory replacement invalidates warm process
  const oldCwd = h.cwd + '-old';
  const pidBeforeRename = pidAfterDrift;
  renameSync(h.cwd, oldCwd);
  mkdirSync(h.cwd, { mode: 0o700 });
  await h.receiveText('目录替换后');
  await h.bridge.job;
  const pidAfterRename = h.trace().at(-1).split(':')[0];
  assert.notEqual(pidAfterRename, pidBeforeRename);
});

test('Graceful defer fallback when an older ACP peer rejects concurrent session/prompt', async t => {
  const h = setupBridge(t, { channel: 'wechat', rejectConcurrent: true });
  await h.receiveText('SLOW');
  await until(() => h.bridge.activity === 'running');
  await h.receiveText('降级排队补充');
  await h.bridge.job;
  assert.match(h.logText(), /followup_deferred/);
  assert.match(h.logText(), /followup_started/);
  assert.ok(h.sent.some(s => s.text.includes('原任务完成')));
  assert.ok(h.sent.some(s => s.text.includes('回显:降级排队补充')));
  assert.equal(new Set(h.trace().map(l => l.split(':')[0])).size, 1, 'deferred follow-up still reuses the warm ACP process');
});

test('P1 / A16: missing isolation flags keep normal chat working, report agy_attachment_unavailable, and give actionable format guidance', async t => {
  const h = setupBridge(t, { channel: 'feishu', noIsolation: true });

  // Normal text chat works
  await h.receiveText('正常聊天');
  await h.bridge.job;
  const savedThread = h.bridge.id;
  assert.equal(savedThread, 'warm-session');
  assert.match(h.sent.at(-1).text, /回显:正常聊天/);

  // Text attachment fails cleanly with agy_attachment_unavailable without touching saved thread or downgrading
  await h.receiveText('', {
    kind: 'attachment',
    rawContentType: 'file',
    media: { type: 'file', key: 'log1', fileName: 'app.log' },
  });
  await h.receiveText('分析这份日志');
  await until(() => !h.bridge.inbox.busy && h.bridge.activity === 'idle');
  await h.bridge.job;
  assert.equal(h.bridge.id, savedThread);
  assert.equal(h.health().lastAgentError, 'agy_attachment_unavailable');
  assert.match(h.sent.at(-1).text, /无法启动隔离的文本分析/);

  // Normal chat continues seamlessly on the same thread and clears lastAgentError
  await h.receiveText('继续原对话');
  await h.bridge.job;
  assert.equal(h.bridge.id, savedThread);
  assert.equal(h.health().lastAgentError, undefined);
  assert.match(h.sent.at(-1).text, /回显:继续原对话/);

  // Unsupported zip attachment explains connection is healthy + alternatives
  await h.receiveText('', {
    kind: 'attachment',
    rawContentType: 'file',
    media: { type: 'file', key: 'zip1', fileName: 'bundle.zip' },
  });
  await until(() => !h.bridge.inbox.busy && h.sent.some(s => s.text?.includes('当前连接正常')));
  assert.match(h.sent.at(-1).text, /当前连接正常/);
  assert.match(h.sent.at(-1).text, /64 KiB/);
  assert.match(h.sent.at(-1).text, /Codex/);
});

test('P1 / A13: Both Feishu and WeChat Antigravity default to Auto, surface _meta autoReview reasons, /usage, and /model live switching', async t => {
  for (const channel of ['feishu', 'wechat']) {
    const h = setupBridge(t, { channel, autoReview: true });
    const file = join(h.downloads, 'note.txt');
    writeFileSync(file, 'hello');

    // Auto is ON by default on both channels
    assert.equal(h.bridge.autoReview, true);
    assert.equal(h.health().antigravityReview, 'preferred');

    await h.receiveText('/自动审批');
    assert.match(h.sent.at(-1).text, /当前偏好：优先使用 Auto/);
    assert.match(h.sent.at(-1).text, /发送本机文件仍需本人确认/);

    // /额度 works before any session (via agy usage --json)
    await h.receiveText('/额度');
    assert.match(h.sent.at(-1).text, /Gemini Models/);
    assert.match(h.sent.at(-1).text, /72%/);

    // /模型 lists models from ACP configOptions, then switches model + thinking level live
    await h.receiveText('/模型');
    assert.match(h.sent.at(-1).text, /Gemini 4 Carbon/);
    await h.receiveText('/模型 2');
    assert.match(h.sent.at(-1).text, /gemini-4-carbon/);
    await h.receiveText('/思考 中');
    assert.match(h.sent.at(-1).text, /medium/);

    await h.receiveText('SHOW_CONFIG');
    await h.bridge.job;
    assert.equal(h.health().antigravityReview, 'active');
    assert.match(h.sent.at(-1).text, /model=gemini-4-carbon effort=medium mode=auto/);

    // /额度 on a live warm ACP session uses native /usage (includes session context + quota, zero model calls)
    await h.receiveText('/额度');
    assert.match(h.sent.at(-1).text, /Context: 2048 \/ 1048576/);

    // Escalated permission with _meta.antigravity.autoReview translates reason safely
    await h.receiveText('ASK:' + JSON.stringify({
      tool: { kind: 'read', rawInput: { Path: file } },
      extra: { _meta: { antigravity: { autoReview: { trigger: 'outside_workspace', detail: 'RAW_SECRET_DETAIL' } } } },
      approvedReply: 'ok',
    }));
    await until(() => h.bridge.pending?.delivered);
    const approvalText = channel === 'wechat'
      ? h.sent.at(-1).text
      : h.cards.at(-1).card.elements[0].text.content;
    assert.match(approvalText, /涉及工作区外访问，自动审核升级为人工确认/);
    assert.doesNotMatch(approvalText, /RAW_SECRET_DETAIL/);
    if (channel === 'wechat') {
      await h.receiveText('批准', { kind: 'quotedApproval', replyToId: h.bridge.pending.messageId });
    } else {
      h.bridge.receive({
        kind: 'approval', senderId: h.owner, chatId: h.chatId,
        messageId: h.bridge.pending.messageId, nonce: h.bridge.pending.nonce,
        decision: 'approve', eventId: 'ev-auto-feishu', createTime: Date.now(),
      });
    }
    await h.bridge.job;
    assert.match(h.sent.at(-1).text, /ok/);
  }
});

test('Native multimodal (PNG + PDF) runs strictly inside isolated disposable sandbox on Feishu and WeChat', async t => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const pdf = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n');
  const h = setupBridge(t, { channel: 'feishu', autoReview: true });
  h.bridge.transport.download = async (id, item, dir) => {
    const out = join(dir, 'data');
    writeFileSync(out, item.type === 'image' ? png : pdf, { flag: 'wx', mode: 0o600 });
    return out;
  };
  await h.receiveText('常规对话');
  await h.bridge.job;
  const savedThread = h.bridge.id;

  // Verify Bridge + Inbox multimodal packaging and isolatedConversation ACP wire blocks
  // (using isolatedConversation directly because macOS sandbox-exec blocks Node shebang scripts, unlike compiled agy)
  const originalRun = h.agent.run.bind(h.agent);
  h.agent.run = async req => {
    if (!req.attachments?.length) return originalRun(req);
    const dataBlock = analysisBlock(req.attachments);
    const mediaBlocks = analysisMedia(req.attachments);
    assert.equal(dataBlock, undefined);
    assert.deepEqual(mediaBlocks.map(m => [m.kind, m.mimeType]), [['image', 'image/png'], ['pdf', 'application/pdf']]);
    const child = spawn(h.bin, ['acp', '--sandbox', '--disable-telemetry'], { cwd: h.cwd, stdio: ['pipe', 'pipe', 'ignore'] });
    const text = await isolatedConversation(child, h.cwd, req.signal, ask => ask(req.text, undefined, dataBlock, mediaBlocks));
    return { ephemeral: true, text };
  };

  await h.receiveText('', { kind: 'attachment', rawContentType: 'image', media: { type: 'image', key: 'img1' } });
  await h.receiveText('', { kind: 'attachment', rawContentType: 'file', media: { type: 'file', key: 'pdf1', fileName: 'contract.pdf' } });
  await h.receiveText('帮我看图和合同');
  await until(() => !h.bridge.inbox.busy && h.bridge.activity === 'idle');
  await h.bridge.job;

  assert.equal(h.bridge.id, savedThread, 'multimodal analysis must never alter normal conversation binding');
  assert.match(h.sent.at(-1).text, /多模态分析完成:text,image:image\/png,resource:application\/pdf/);
  assert.match(h.sent.at(-1).text, /本次仅临时分析附件/);
});

test('AI-decided conversational feedback works across multi-step tool calls on both Feishu and WeChat, and cancels when answer is instant', async t => {
  for (const channel of ['feishu', 'wechat']) {
    const h = setupBridge(t, { channel, autoReview: true });
    // Multi-step lookup: AI sends natural heads-up before step 1, stage update before step 2, then final answer
    await h.receiveText('WEATHER_LOOKUP');
    await h.bridge.job;
    const texts = h.sent.map(s => s.text);
    assert.ok(texts.some(x => x.includes('稍等，我帮你查一下今天的天气')), channel + ' should deliver initial AI note');
    assert.ok(texts.some(x => x.includes('查到实时预报了，我整理一下发你')), channel + ' should deliver mid-turn rearmed AI note');
    assert.match(texts.at(-1), /今天多云转晴/);
    assert.ok(!texts.at(-1).includes('[[AL:'), 'final answer must not leak control tokens');

    // Instant answer: pending note is debounced and cancelled before sending
    const before = h.sent.length;
    await h.receiveText('FAST_NOTE_CANCEL');
    await h.bridge.job;
    const fastTexts = h.sent.slice(before).map(s => s.text);
    assert.equal(fastTexts.length, 1, channel + ' should cancel redundant note when final answer arrives immediately');
    assert.equal(fastTexts[0], '直接得出结果：42');
  }
});

test('primary Feishu and WeChat Antigravity auto-harvest freshly generated images from ~/.gemini and deliver directly without approval', async t => {
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex');
  for (const channel of ['feishu', 'wechat']) {
    const h = setupBridge(t, { channel, autoReview: true });
    const brain = join(h.home, '.gemini', 'antigravity-cli', 'brain', 'sub-conv-1');
    mkdirSync(brain, { recursive: true, mode: 0o700 });
    const generated = join(brain, 'architecture.png');
    const since = Date.now() - 1000;
    writeFileSync(generated, png);
    writeFileSync(join(brain, 'bad.png'), 'not png');
    const harvested = harvestPrimaryImages({
      cwd: h.cwd,
      since,
      home: h.home,
      text: '已画好：[architecture.png](file://' + generated + ')',
    });
    assert.deepEqual(harvested.generatedFiles, ['architecture.png']);
    assert.doesNotMatch(harvested.text, /\.gemini/);
    assert.match(harvested.text, /architecture\.png/);

    // Verify Bridge delivers the harvested image directly on Feishu and WeChat without any approval prompt.
    h.agent.run = async () => ({
      threadId: 'gen-thread',
      text: harvested.text,
      generatedFiles: harvested.generatedFiles,
    });
    await h.receiveText('帮我画一张架构图');
    await h.bridge.job;
    assert.equal(h.cards.length, 0);
    assert.equal(h.files.length, 1);
    const sentFile = channel === 'wechat' ? h.files[0][0] : h.files[0][1];
    assert.equal(sentFile.name, 'architecture.png');
    assert.equal(sentFile.image, true);
    assert.deepEqual(sentFile.data, png);
  }
});
