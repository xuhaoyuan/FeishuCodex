import { readFileSync, appendFileSync, statSync, lstatSync, renameSync, existsSync,
  realpathSync, unlinkSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Codex } from './codex.mjs';
import { Bridge, storeState } from './bridge.mjs';
import { Lark } from './lark.mjs';

const ERRORS = new Set([
  'lark_identity_mismatch', 'lark_ws_locked', 'lark_ws_timeout', 'lark_ws_spawn_error',
  'lark_ws_io_error', 'lark_ws_disconnected', 'lark_ws_closed', 'lark_receive_error',
  'lark_disconnect_error', 'promise_error', 'unexpected_error', 'startup_error',
  'writer_busy', 'turn_error', 'route_error', 'send_error', 'file_error',
  'card_failed','card_update_failed',
]);
const EVENTS = new Set([
  ...ERRORS, 'starting', 'ready', 'stopping', 'restart_requested', 'lark_ws_connected',
  'approval_requested', 'approval_granted', 'approval_denied', 'stop_requested',
  'owner_message', 'reply_sent', 'project_changed', 'project_reset', 'thread_selected',
  'thread_new', 'turn_start', 'turn_completed', 'turn_cancelled', 'result_delivered',
  'uploading', 'file_sent', 'stop_blocked',
  'card_sent','card_updated','test_requested','test_approved','test_declined',
]);

// The UI receives a fixed projection, never message bodies, thread IDs or command arguments.
export function monitor(base, { now = Date.now, pid = process.pid } = {}) {
  const started = now();
  const health = storeState(resolve(base, 'health.json'));
  const logPath = resolve(base, 'service.log');
  const request = resolve(base, 'stop-request.json');
  let bridge, lastStop = 0;
  let connection = 'connecting', lastEvent = 'starting', lastError = '';
  let lastMessageAt = 0, lastResultAt = 0;
  function update() {
    const name = bridge?.project?.name || '';
    const project = /(?:\b(?:ou|om|oc|cli)_[\w-]+|\bsk-[\w-]{20,}|[\x00-\x1f]|(?:token|secret|password|key)\s*[:=])/i.test(name)
      ? '当前项目' : name;
    health.write({
      updatedAt: now(), pid, connection, activity: connection === 'offline' ? 'idle' : bridge?.activity || 'idle',
      project, lastEvent, lastError, lastMessageAt, lastResultAt,
    });
  }
  function log(value) {
    const code = EVENTS.has(value) ? value : 'status';
    lastEvent = code;
    const at = now();
    if (code === 'ready' || code === 'lark_ws_connected') connection = 'online';
    if (code === 'stopping' || code === 'restart_requested') connection = 'offline';
    if (code === 'owner_message') lastMessageAt = at;
    if (code === 'result_delivered' || code === 'file_sent') lastResultAt = at;
    if (ERRORS.has(code)) lastError = code;
    if (['ready', 'result_delivered', 'thread_new', 'thread_selected', 'project_changed','card_sent'].includes(code))
      lastError = '';
    if (existsSync(logPath) && statSync(logPath).size > 524288) renameSync(logPath, logPath + '.1');
    appendFileSync(logPath, new Date(at).toISOString() + ' ' + code + '\n', { mode: 0o600 });
    update();
  }
  function consumeStop() {
    if (!existsSync(request)) return false;
    // Claim one atomic request before opening it. A newer request stays at the original path.
    const claim = request + '.' + randomBytes(8).toString('hex');
    let data;
    try {
      if (!lstatSync(request).isFile()) return false;
      renameSync(request, claim);
      const st = lstatSync(claim);
      if (!st.isFile() || st.nlink !== 1 || st.size > 512 || st.uid !== process.getuid()) return false;
      data = JSON.parse(readFileSync(claim, 'utf8'));
    } catch { return false; }
    finally { try { unlinkSync(claim); } catch {} }
    const at = data?.at;
    if (data?.pid !== pid || !Number.isSafeInteger(at)) return false;
    const age = now() - at;
    if (Object.keys(data).length !== 2 ||
        at < started || at <= lastStop || age < 0 || age > 30000) return false;
    lastStop = at;
    if (!bridge || at < bridge.activeSince || bridge.closed) return false;
    const result = bridge.cancel();
    if (result === 'uploading') log('stop_blocked');
    return result === 'turn' || result === 'approval';
  }
  return {
    update, log, consumeStop,
    bind(instance) { bridge = instance; if (instance.s.projectReset) log('project_reset'); else update(); },
  };
}

async function main() {
  process.umask(0o077);
  const base = process.env.FEISHU_CODEX_HOME || fileURLToPath(new URL('.', import.meta.url));
  const parent = process.env.FEISHU_CODEX_PARENT;
  const orphaned = () => parent !== undefined && String(process.ppid) !== parent;
  const { log, bind, update, consumeStop } = monitor(base);
  let exiting = false, heartbeat, poll, lark, bridge;
  async function end(code) {
    if (exiting) return;
    exiting = true;
    clearInterval(heartbeat);
    clearInterval(poll);
    setTimeout(() => process.exit(code), 5000).unref();
    try { log(code ? 'restart_requested' : 'stopping'); } catch {}
    await Promise.allSettled([lark?.close(), bridge?.close()]);
    process.exit(code);
  }
  const fail = key => { try { log(key); } catch {} void end(1); };
  process.on('uncaughtException', () => fail('unexpected_error'));
  process.on('unhandledRejection', () => fail('promise_error'));
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => void end(0));
  try {
    if (orphaned()) return end(0);
    log('starting');
    const cfg = JSON.parse(readFileSync(resolve(base, 'settings.json'), 'utf8'));
    lark = new Lark({ bin: cfg.lark, appId: cfg.appId, owner: cfg.owner, log });
    const codex = new Codex({ bin: cfg.codex });
    bridge = new Bridge({ owner: cfg.owner, projects: cfg.projects,
      store: storeState(resolve(base, 'state.json')), lark, codex, log, changed: update });
    bind(bridge);
    heartbeat = setInterval(update, 15000);
    poll = setInterval(() => {
      if (orphaned()) void end(0);
      else consumeStop();
    }, 400);
    await lark.start(m => bridge.receive(m), () => void end(1));
    if (!exiting) log('ready');
  } catch (error) {
    if (!exiting) fail(ERRORS.has(error.message) ? error.message : 'startup_error');
  }
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
