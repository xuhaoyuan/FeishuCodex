import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const EVENT = 'im.message.receive_v1';
const CARD = 'card.action.trigger';
const validChat = id => typeof id === 'string' && /^oc_[\w-]+$/.test(id);
const validMessage = id => typeof id === 'string' && /^om_[\w-]+$/.test(id);
const validEvent = id => typeof id === 'string' &&
  /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(id);

function decodeApproval(header, event, owner, cards) {
  const { operator, context, action, host, delivery_type: delivery } = event;
  const { open_message_id: messageId, open_chat_id: chatId } = context;
  if (operator?.open_id !== owner || action?.tag !== 'button' ||
      !validChat(chatId) || !validMessage(messageId) || cards.get(messageId) !== chatId ||
      !validEvent(header.event_id) || (host && host !== 'im_message') ||
      (delivery && delivery !== 'im_message') || context.url || context.preview_token ||
      [event, context].some(x => x.is_forward || x.is_forwarded || x.forward_message_id ||
        (x.chat_type && x.chat_type !== 'p2p'))) return;
  const value = action.value;
  if (value?.fc !== 'approval-v1' || Object.keys(value).length !== 3 ||
      typeof value.nonce !== 'string' || !/^[a-f0-9]{32}$/.test(value.nonce) ||
      !['approve','deny'].includes(value.decision)) return;
  const at = header.create_time;
  if (!(typeof at === 'string' || Number.isSafeInteger(at)) || !/^\d{13}(?:\d{3})?$/.test(at)) return;
  // Truncate microseconds before converting to avoid rounding into a different millisecond.
  const createTime = Number(String(at).slice(0,13));
  return { kind: 'approval', senderId: owner, chatId, messageId, eventId: header.event_id,
    createTime, nonce: value.nonce, decision: value.decision };
}

function serializeCard(card) {
  if (!card || typeof card !== 'object' || Array.isArray(card)) throw Error('lark_invalid_card');
  try {
    const json = JSON.stringify(card);
    if (json?.startsWith('{') && json !== '{}') return json;
  } catch {}
  throw Error('lark_invalid_card');
}

// v1.0.0 raw NDJSON retains the app id. Compact mode discards it.
function decode(line, appId, owner, cards) {
  try {
    const { schema, header, event } = JSON.parse(line);
    if (schema !== '2.0' || header?.app_id !== appId) return;
    if (header.event_type === CARD) return decodeApproval(header, event, owner, cards);
    if (header.event_type !== EVENT) return;
    const { sender, message: m } = event;
    if (sender?.sender_type !== 'user' || sender.sender_id?.open_id !== owner ||
        m?.chat_type !== 'p2p' || m.message_type !== 'text' ||
        !validChat(m.chat_id) || !validMessage(m.message_id) ||
        !/^\d{13}$/.test(String(m.create_time)) || typeof m.content !== 'string') return;
    const { text } = JSON.parse(m.content);
    if (typeof text !== 'string' || !text.trim()) return;
    return { senderId: owner, senderType: 'user', chatType: 'p2p', chatId: m.chat_id,
      messageId: m.message_id, createTime: Number(m.create_time), rawContentType: 'text', content: text };
  } catch { return; }
}

function environment() {
  // Do not allow app, endpoint or identity overrides from the caller's environment.
  const keys = ['HOME', 'USER', 'LOGNAME', 'PATH', 'LANG', 'LC_ALL', 'TMPDIR'];
  return Object.fromEntries(keys.filter(k => process.env[k]).map(k => [k, process.env[k]]));
}

// The npm executable is a Node wrapper around a Go subprocess. Stop both.
function stop(child, sig = 'SIGTERM') {
  if (child.pid) { try { process.kill(-child.pid, sig); } catch {} }
}

export class Lark {
  #children = new Set();
  #cards = new Map();
  #closed = false;
  #started = false;
  constructor({ bin, appId, owner, log = () => {} }) {
    if (!isAbsolute(bin) || !/^cli_[\w-]+$/.test(appId) || !/^ou_[\w-]+$/.test(owner))
      throw Error('lark_invalid_setup');
    Object.assign(this, { bin, appId, owner, log });
  }
  #verify() {
    if (this.#closed) throw Error('lark_closed');
    try {
      const { apps } = JSON.parse(readFileSync(join(homedir(), '.lark-cli/config.json'), 'utf8'));
      const app = apps?.[0];
      // Fail closed if the CLI could select a different app or user.
      if (Array.isArray(apps) && apps.length === 1 && app?.appId === this.appId &&
          app.brand === 'feishu' && Array.isArray(app.users) && app.users.length === 1 &&
          app.users[0]?.userOpenId === this.owner) return;
    } catch {}
    throw Error('lark_identity_mismatch');
  }
  #launch(args, cwd) {
    this.#verify();
    const child = spawn(this.bin, args, { cwd, env: environment(), detached: true,
      stdio: ['ignore', 'pipe', 'pipe'] });
    this.#children.add(child);
    const cleanup = () => stop(child);
    process.once('exit', cleanup);
    child.once('close', () => {
      process.off('exit', cleanup);
      this.#children.delete(child);
    });
    return child;
  }
  async start(onMessage, onDisconnect = () => {}) {
    if (this.#started) throw Error('lark_already_started');
    const child = this.#launch(['event', '+subscribe', '--event-types', EVENT + ',' + CARD, '--as', 'bot']);
    this.#started = true;
    await new Promise((resolveStart, reject) => {
      let ready = false, stopped = false;
      const timer = setTimeout(() => end('lark_ws_timeout'), 35000);
      const end = code => {
        if (stopped) return;
        stopped = true;
        clearTimeout(timer);
        if (this.#children.has(child)) stop(child);
        if (!ready) reject(Error(code));
        else if (!this.#closed) {
          this.log(code);
          Promise.resolve().then(() => onDisconnect()).catch(() => this.log('lark_disconnect_error'));
        }
      };
      child.once('error', () => end('lark_ws_spawn_error'));
      child.once('close', () => end('lark_ws_closed'));
      const err = createInterface({ input: child.stderr, crlfDelay: Infinity });
      const out = createInterface({ input: child.stdout, crlfDelay: Infinity });
      for (const stream of [out, err]) stream.on('error', () => end('lark_ws_io_error'));
      err.on('line', line => {
        if (stopped || this.#closed) return;
        if (line.includes('another event +subscribe instance')) return end('lark_ws_locked');
        if (!ready && line.includes('[SDK Info]') && /\bconnected to wss:\/\//i.test(line)) {
          try { this.#verify(); } catch { return end('lark_identity_mismatch'); }
          clearTimeout(timer);
          ready = true;
          this.log('lark_ws_connected');
          resolveStart();
        } else if (ready && /\[SDK (Info|Warn|Error)\].*\b(disconnected|reconnecting)\b/i.test(line)) {
          end('lark_ws_disconnected');
        }
      });
      out.on('line', line => {
        if (!ready || stopped || this.#closed) return;
        const msg = decode(line, this.appId, this.owner, this.#cards);
        if (!msg) return;
        try { this.#verify(); } catch { return end('lark_identity_mismatch'); }
        Promise.resolve().then(() => onMessage(msg)).catch(() => this.log('lark_receive_error'));
      });
    });
  }
  async #request(args, cwd, timeoutMs) {
    const child = this.#launch(args, cwd);
    return new Promise((resolveSend, reject) => {
      let output = '', failed = false;
      const fail = () => {
        failed = true;
        stop(child, 'SIGKILL');
        reject(Error('lark_send_failed'));
      };
      const timeout = setTimeout(fail, timeoutMs);
      child.once('error', fail);
      child.stderr.on('error', fail);
      child.stderr.resume();
      child.stdout.on('error', fail);
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', data => {
        if (failed) return;
        output += data;
        if (output.length > 65536) fail();
      });
      child.once('close', code => {
        clearTimeout(timeout);
        if (!failed && !this.#closed && code === 0) {
          try {
            const msg = JSON.parse(output);
            if (msg && typeof msg === 'object' && !msg.error) return resolveSend(msg);
          } catch {}
        }
        reject(Error('lark_send_failed'));
      });
    });
  }
  async #send(kind, value, cwd) {
    const flags = kind === '--content' ? ['--msg-type', 'interactive'] : [];
    const msg = await this.#request(['im', '+messages-send', '--user-id', this.owner, '--as', 'bot',
      '--idempotency-key', randomUUID(), ...flags, kind, value], cwd, kind === '--file' ? 180000 : 30000);
    if (msg.ok !== true || msg.identity !== 'bot' || !validMessage(msg.data?.message_id) ||
        !validChat(msg.data?.chat_id)) throw Error('lark_send_failed');
    return {messageId:msg.data.message_id, chatId:msg.data.chat_id};
  }
  async card(cardObject) {
    const sent = await this.#send('--content', serializeCard(cardObject));
    // Only callbacks for the original DM and message may reach the approval handler.
    this.#cards.set(sent.messageId, sent.chatId);
    if (this.#cards.size > 64) this.#cards.delete(this.#cards.keys().next().value);
    return sent;
  }
  async updateCard(messageId, cardObject) {
    if (!validMessage(messageId) || !this.#cards.has(messageId)) throw Error('lark_unknown_card');
    const body = JSON.stringify({ content: serializeCard(cardObject) });
    const msg = await this.#request(['api', 'PATCH', '/open-apis/im/v1/messages/' + messageId,
      '--as', 'bot', '--data', body], undefined, 30000);
    // Unlike an IM shortcut, lark-cli v1 api returns the raw Open Platform response.
    if (msg.code !== 0 || msg.ok === false || (msg.identity && msg.identity !== 'bot'))
      throw Error('lark_update_failed');
    this.#cards.delete(messageId);
  }
  async send(text) {
    if (typeof text !== 'string' || !text.trim() || text.includes('\0')) throw Error('lark_invalid_text');
    return this.#send('--text', text);
  }
  async file(path) {
    // CLI v1 only accepts paths relative to its cwd. Bridge validates the project boundary.
    const full = resolve(path);
    if (!lstatSync(full).isFile()) throw Error('lark_invalid_file');
    return this.#send('--file', './' + basename(full), dirname(full));
  }
  async close() {
    this.#closed = true;
    this.#cards.clear();
    await Promise.all([...this.#children].map(child => new Promise(done => {
      const kill = setTimeout(() => stop(child, 'SIGKILL'), 2000);
      child.once('close', () => { clearTimeout(kill); done(); });
      stop(child);
    })));
  }
}
