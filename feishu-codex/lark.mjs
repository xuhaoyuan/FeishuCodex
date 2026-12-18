import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const EVENT = 'im.message.receive_v1';
const CARD = 'card.action.trigger';
const validChat = id => typeof id === 'string' && /^oc_[\w-]+$/.test(id);
const validMessage = id => typeof id === 'string' && /^om_[\w-]+$/.test(id);
const validEvent = id => typeof id === 'string' &&
  /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(id);

const validReaction = id => typeof id === 'string' && /^[\w-]{1,512}$/.test(id);
const validPanelAction = name => typeof name === 'string' && /^[a-z][a-z0-9-]{0,23}(?::[0-9]{1,5})?$/.test(name);
const failed = (code, definite = false) => Object.assign(Error(code), {definite});
// Only a documented request rejection makes a plain DM fallback safe. A
// timeout, malformed success, transport error or policy denial never does.
const recoverable = new Set([230001,230011,230019,230025,230099,230111,99992402]);
function rejected(msg) {
  const code = msg?.error?.code ?? msg?.code;
  return !msg?.data?.message_id && msg?.ok !== true && (!msg?.identity || msg.identity === 'bot') &&
    (typeof code === 'string' || Number.isSafeInteger(code)) && recoverable.has(Number(code));
}

function decodeButton(header, event, owner, cards) {
  const { operator, context, action, host, delivery_type: delivery } = event;
  const { open_message_id: messageId, open_chat_id: chatId } = context;
  if (operator?.open_id !== owner || action?.tag !== 'button' ||
      !validChat(chatId) || !validMessage(messageId) || cards.get(messageId)?.chatId !== chatId ||
      !validEvent(header.event_id) || (host && host !== 'im_message') ||
      (delivery && delivery !== 'im_message') || context.url || context.preview_token ||
      [event, context].some(x => x.is_forward || x.is_forwarded || x.forward_message_id ||
        (x.chat_type && x.chat_type !== 'p2p'))) return;
  const value = action.value;
  if (!value || value.fc !== cards.get(messageId).fc || Object.keys(value).length !== 3 ||
      typeof value.nonce !== 'string' || !/^[a-f0-9]{32}$/.test(value.nonce)) return;
  const at = header.create_time;
  if (!(typeof at === 'string' || Number.isSafeInteger(at)) || !/^\d{13}(?:\d{3})?$/.test(at)) return;
  // Truncate microseconds before converting to avoid rounding into a different millisecond.
  const createTime = Number(String(at).slice(0,13));
  const common = {senderId:owner, chatId, messageId, eventId:header.event_id, createTime, nonce:value.nonce};
  if (value.fc === 'panel-v1' && value.action === 'query') {
    const form=action.form_value, query=form?.query;
    if (action.name!=='search_submit' || typeof query!=='string' || Object.keys(form).length!==1 ||
        !query.trim() || Array.from(query).length>64 || /[\x00-\x1f\x7f-\x9f]/.test(query)) return;
    return {...common,kind:'panel',action:'query',query:query.trim()};
  }
  if (action.form_value!=null || action.input_value!=null) return;
  if (value.fc === 'approval-v1' && ['approve','deny'].includes(value.decision))
    return {...common, kind:'approval', decision:value.decision};
  if (value.fc === 'panel-v1' && validPanelAction(value.action))
    return {...common, kind:'panel', action:value.action};
}

function safeLink(href) {
  if (typeof href !== 'string' || !/^https?:\/\//i.test(href) || /[\s\\\x00-\x1f\x7f]/.test(href)) return false;
  try {
    const url = new URL(href);
    return !url.username && !url.password;
  } catch { return false; }
}

// A user post normally contains title + content. The send API wraps that
// structure in a locale. Never discard an unknown part of a mixed message.
function postText(post, outgoing = false) {
  if (!post || typeof post !== 'object' || Array.isArray(post)) return;
  const {title = '', content} = post;
  if (typeof title !== 'string' || !Array.isArray(content) || !content.length) return;
  if (outgoing && Object.keys(post).some(key=>key !== 'title' && key !== 'content')) return;
  const lines = title ? [title] : [];
  for (const row of content) {
    if (!Array.isArray(row)) return;
    let line = '';
    for (const part of row) {
      if (!part || (part.text != null && typeof part.text !== 'string')) return;
      const {tag,text,href} = part;
      if (outgoing && (Object.keys(part).some(key=>!['tag','text','href','language','style'].includes(key)) ||
          (part.style != null && (!Array.isArray(part.style) || !part.style.every(x=>['bold','italic','underline','lineThrough'].includes(x)))) ||
          (part.language != null && (tag !== 'code_block' || typeof part.language !== 'string')) ||
          (href != null && tag !== 'a'))) return;
      if (tag === 'a' && safeLink(href)) {
        line += text && text !== href ? text + ' (' + href + ')' : href;
      } else if (typeof text === 'string' && (tag === 'text' || tag === 'code_block' ||
          (tag === 'md' && outgoing && !/[<>\[\]@&\\]|:\/\/|www\./i.test(text)))) {
        line += text;
      } else return;
    }
    lines.push(line);
  }
  const text = lines.join('\n');
  if (text.trim() && !text.includes('\0')) return text;
}

function serializePost(json) {
  try {
    if (typeof json === 'string' && Buffer.byteLength(json) <= 100000) {
      const post = JSON.parse(json);
      if (Object.keys(post).length === 1 && postText(post.zh_cn,true)) return JSON.stringify(post);
    }
  } catch {}
  throw failed('lark_invalid_post',true);
}

function contentFields(type, raw) {
  if (type === 'text') {
    const {text} = JSON.parse(raw);
    if (typeof text === 'string' && text.trim() && !text.includes('\0')) return {content:text};
    return;
  }
  if (type === 'post') {
    const body = JSON.parse(raw);
    const post = Object.keys(body).length === 1 ? (body.zh_cn ?? body.en_us ?? body) : body;
    const text = postText(post);
    if (text) return {content:text};
  }
  if (type === 'image' || type === 'file') {
    const {file_name:fileName, file_key:fileKey, image_key:imageKey} = JSON.parse(raw);
    const image = type === 'image', key = image ? imageKey : fileKey;
    if (typeof key === 'string' && (image ? /^img_[\w-]{1,512}$/ : /^file_[\w-]{1,512}$/).test(key) &&
        (image ? fileKey == null : imageKey == null) &&
        (fileName == null || (typeof fileName === 'string' && fileName.length <= 255 &&
          !/[/\\\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(fileName)))) {
      return {kind:'attachment',content:'',media:{type,key,...(fileName ? {fileName} : {})}};
    }
  }
  return {kind:'unsupported', content:''};
}

function serializeCard(card) {
  if (!card || typeof card !== 'object' || Array.isArray(card)) throw Error('lark_invalid_card');
  try {
    const json = JSON.stringify(card);
    if (json?.startsWith('{') && json !== '{}') return json;
  } catch {}
  throw Error('lark_invalid_card');
}

const CARDKIT = '/open-apis/cardkit/v1/cards';
const cardRejections = new Set([10002,200220,200740,200750,200810,200850,200860,300302,
  300307,300309,300310,300311,300313,300317]);
function streamError(msg) {
  if (msg?.identity && msg.identity !== 'bot') return failed('lark_identity_mismatch');
  const code = msg?.error?.code ?? msg?.code;
  const definite = msg?.ok !== true && (typeof code === 'string' || Number.isSafeInteger(code)) &&
    cardRejections.has(Number(code));
  const expired = definite && [200850,300309].includes(Number(code));
  return failed(expired ? 'lark_stream_expired' : 'lark_stream_failed',definite);
}
function checkStreamText(text) {
  // Keep the encoded card below CardKit's 30 KB limit even with JSON escaping.
  if (typeof text !== 'string' || text.length > 6400 || !text.trim() || [...text].length > 3200 ||
      /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ud800-\udfff]/u.test(text)) throw failed('lark_invalid_text',true);
}
function streamCard(content,streaming) {
  // The nested plain_text element owns the ID. Untrusted content never becomes
  // a Markdown directive, a mention, an image, a button or a CLI file argument.
  return {type:'card_json',data:JSON.stringify({
    schema:'2.0',config:{streaming_mode:streaming,update_multi:true,enable_forward:false},
    body:{elements:[{tag:'div',text:{tag:'plain_text',element_id:'answer',content}}]},
  })};
}

// v1.0.0 raw NDJSON retains the app id. Compact mode discards it.
function decode(line, appId, owner, cards) {
  try {
    const { schema, header, event } = JSON.parse(line);
    if (schema !== '2.0' || header?.app_id !== appId) return;
    if (header.event_type === CARD) return decodeButton(header, event, owner, cards);
    if (header.event_type !== EVENT) return;
    const { sender, message: m } = event;
    if (sender?.sender_type !== 'user' || sender.sender_id?.open_id !== owner ||
        m?.chat_type !== 'p2p' || typeof m.message_type !== 'string' || !/^[a-z_]{1,48}$/.test(m.message_type) ||
        !validChat(m.chat_id) || !validMessage(m.message_id) ||
        (m.parent_id != null && m.parent_id !== '' && !validMessage(m.parent_id)) ||
        !(typeof m.create_time === 'string' || Number.isSafeInteger(m.create_time)) ||
        !/^\d{13}$/.test(String(m.create_time)) || typeof m.content !== 'string') return;
    const fields = contentFields(m.message_type,m.content);
    if (!fields) return;
    return { senderId: owner, senderType: 'user', chatType: 'p2p', chatId: m.chat_id,
      messageId: m.message_id, createTime: Number(m.create_time), rawContentType: m.message_type,
      ...(m.parent_id ? {parentId:m.parent_id} : {}), ...fields };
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
  #streams = new WeakMap();
  #received = new Map();
  #reactions = new Map();
  #downloads = new Set();
  panels = true;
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
        // Never turn an arbitrary ID (including a parent or forwarded ID)
        // supplied by a message into authority to reply, react or download.
        if (msg.senderType === 'user' && !this.#received.has(msg.messageId)) {
          this.#received.set(msg.messageId,{chatId:msg.chatId,media:msg.media && {...msg.media}});
          if (this.#received.size > 2048) this.#received.delete(this.#received.keys().next().value);
        }
        Promise.resolve().then(() => onMessage(msg)).catch(() => this.log('lark_receive_error'));
      });
    });
  }
  async #request(args, cwd, timeoutMs, signal) {
    signal?.throwIfAborted();
    const child = this.#launch(args, cwd);
    return new Promise((resolveSend, reject) => {
      let output = '', diagnostic = '', stopped = false;
      const fail = () => {
        if (stopped) return;
        stopped = true;
        clearTimeout(timeout);
        signal?.removeEventListener('abort',fail);
        stop(child, 'SIGKILL');
        reject(failed('lark_send_failed'));
      };
      const timeout = setTimeout(fail, timeoutMs);
      signal?.addEventListener('abort',fail,{once:true});
      child.once('error', fail);
      child.stderr.on('error', fail);
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', data => {
        if (diagnostic.length <= 65536) diagnostic += data;
      });
      child.stdout.on('error', fail);
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', data => {
        if (stopped) return;
        output += data;
        if (output.length > 65536) fail();
      });
      child.once('close', code => {
        clearTimeout(timeout);
        signal?.removeEventListener('abort',fail);
        if (stopped) return;
        stopped = true;
        let msg;
        try { msg = JSON.parse(output || (code !== 0 ? diagnostic : '')); } catch {}
        if (!this.#closed && code === 0 && msg && typeof msg === 'object' && !msg.error)
          return resolveSend(msg);
        if (!this.#closed && code != null && args[2]?.startsWith(CARDKIT)) return reject(streamError(msg));
        reject(failed('lark_send_failed', !this.#closed && code != null && rejected(msg)));
      });
    });
  }
  async #send(kind, value, {cwd, type, replyTo} = {}) {
    const flags = type ? ['--msg-type', type] : [];
    const target = replyTo ? ['+messages-reply','--message-id',replyTo] : ['+messages-send','--user-id',this.owner];
    const msg = await this.#request(['im', ...target, '--as', 'bot',
      '--idempotency-key', randomUUID(), ...flags, kind, value], cwd, kind === '--file' ? 180000 : 30000);
    if (msg.ok !== true || msg.identity !== 'bot' || !validMessage(msg.data?.message_id) ||
        !validChat(msg.data?.chat_id) || (replyTo && msg.data.chat_id !== this.#received.get(replyTo)?.chatId))
      throw failed('lark_send_failed',rejected(msg));
    return {messageId:msg.data.message_id, chatId:msg.data.chat_id};
  }
  async card(cardObject) {
    const json = serializeCard(cardObject);
    const sent = await this.#send('--content', json, {type:'interactive'});
    const fc = json.includes('"fc":"panel-v1"') ? 'panel-v1' : 'approval-v1';
    this.#cards.set(sent.messageId, {chatId:sent.chatId,fc});
    if (this.#cards.size > 64) this.#cards.delete(this.#cards.keys().next().value);
    return sent;
  }
  async updateCard(messageId, cardObject, {keep = false} = {}) {
    if (!validMessage(messageId) || !this.#cards.has(messageId)) throw Error('lark_unknown_card');
    if (keep && this.#cards.get(messageId).fc !== 'panel-v1') throw Error('lark_invalid_card');
    const body = JSON.stringify({ content: serializeCard(cardObject) });
    const msg = await this.#request(['api', 'PATCH', '/open-apis/im/v1/messages/' + messageId,
      '--as', 'bot', '--data', body], undefined, 30000);
    // Unlike an IM shortcut, lark-cli v1 api returns the raw Open Platform response.
    if (msg.code !== 0 || msg.ok === false || (msg.identity && msg.identity !== 'bot'))
      throw Error('lark_update_failed');
    if (keep !== true) this.#cards.delete(messageId);
  }
  async #cardkit(method,path,body) {
    const msg = await this.#request(['api',method,CARDKIT+path,'--as','bot','--data',JSON.stringify(body)],undefined,10000);
    if (msg.code !== 0 || msg.ok === false || (msg.identity && msg.identity !== 'bot')) throw streamError(msg);
    return msg.data;
  }
  async openStream(messageId,text,{signal}={}) {
    if (!validMessage(messageId) || !this.#received.has(messageId)) throw failed('lark_unknown_message');
    checkStreamText(text);
    signal?.throwIfAborted();
    const started = Date.now();
    let cardId;
    try {
      const created = await this.#cardkit('POST','',streamCard(text,true));
      cardId = created?.card_id;
    } catch (error) {
      // Creating an entity cannot deliver an IM. A missing scope or timeout
      // here is safe to fall back from, unlike a timeout while sending it.
      if (['lark_closed','lark_identity_mismatch'].includes(error.message)) throw error;
      throw failed('lark_stream_create_failed',true);
    }
    if (typeof cardId !== 'string' || !/^[1-9]\d{0,19}$/.test(cardId)) throw failed('lark_stream_create_failed',true);
    if (!this.#received.has(messageId)) throw failed('lark_unknown_message');
    const reference = JSON.stringify({type:'card',data:{card_id:cardId}});
    // Only the unpublished entity can be abandoned. Once IM delivery starts,
    // keep the receipt so cancellation can close the original card in place.
    signal?.throwIfAborted();
    const sent = await this.#send('--content',reference,{type:'interactive',replyTo:messageId});
    this.#streams.set(sent,{path:'/'+cardId,sequence:0,text,started});
    return Object.freeze(sent);
  }
  async updateStream(stream,text,{done=false}={}) {
    const state = this.#streams.get(stream);
    if (!state || state.busy || (state.interrupted && !done) || typeof done !== 'boolean')
      throw failed('lark_invalid_stream');
    checkStreamText(text);
    state.busy = true;
    const write = (method,path,fields) => this.#cardkit(method,state.path+path,
      {...fields,sequence:++state.sequence,uuid:randomUUID()});
    // Full replacement still works after streaming expires. Leave a minute
    // before the ten-minute deadline as v1 CLI may omit the API error code.
    const finish = () => write('PUT','',{card:streamCard(text,false)});
    try {
      if (state.interrupted || (done && Date.now()-state.started >= 9*60*1000)) return await finish();
      if (text !== state.text) {
        try {
          await write('PUT','/elements/answer/content',{content:text});
          state.text = text;
        } catch (error) {
          state.interrupted = true;
          if (done && error.message === 'lark_stream_expired') return await finish();
          throw error;
        }
      }
      if (done) {
        try {
          await write('PATCH','/settings',{settings:JSON.stringify({config:{streaming_mode:false,enable_forward:false}})});
        } catch {
          throw Object.assign(failed('lark_stream_close_failed'),{contentDelivered:true});
        }
      }
    } finally {
      state.busy = false;
      if (done) this.#streams.delete(stream);
    }
  }
  async post(jsonString) {
    return this.#send('--content',serializePost(jsonString),{type:'post'});
  }
  async reply(messageId,text,postJson = null) {
    if (!validMessage(messageId) || !this.#received.has(messageId)) throw failed('lark_unknown_message');
    if (postJson != null) return this.#send('--content',serializePost(postJson),{type:'post',replyTo:messageId});
    if (typeof text !== 'string' || !text.trim() || text.includes('\0')) throw failed('lark_invalid_text');
    return this.#send('--text',text,{replyTo:messageId});
  }
  async react(messageId,emoji) {
    if (!this.#received.has(messageId) || typeof emoji !== 'string' || !/^[A-Za-z0-9_]{1,64}$/.test(emoji)) return null;
    try {
      const data = JSON.stringify({reaction_type:{emoji_type:emoji}});
      const msg = await this.#request(['api','POST','/open-apis/im/v1/messages/'+messageId+'/reactions',
        '--as','bot','--data',data],undefined,6000);
      const id = msg.data?.reaction_id;
      if (msg.code !== 0 || msg.ok === false || (msg.identity && msg.identity !== 'bot') || !validReaction(id)) return null;
      this.#reactions.set(id,messageId);
      if (this.#reactions.size > 256) this.#reactions.delete(this.#reactions.keys().next().value);
      return id;
    } catch { return null; }
  }
  async unreact(messageId,reactionId) {
    if (!validMessage(messageId) || !validReaction(reactionId) || this.#reactions.get(reactionId) !== messageId) return false;
    try {
      const msg = await this.#request(['api','DELETE','/open-apis/im/v1/messages/'+messageId+'/reactions/'+reactionId,
        '--as','bot'],undefined,6000);
      if (msg.code !== 0 || msg.ok === false || (msg.identity && msg.identity !== 'bot')) return false;
      this.#reactions.delete(reactionId);
      return true;
    } catch { return false; }
  }
  async download(messageId,media,cwd,signal) {
    const stored = this.#received.get(messageId)?.media;
    if (!stored || stored.key !== media?.key || stored.type !== media?.type || stored.fileName !== media?.fileName ||
        typeof cwd !== 'string' || !isAbsolute(cwd) || this.#downloads.has(cwd)) throw Error('lark_invalid_resource');
    this.#downloads.add(cwd);
    try {
      const dir = lstatSync(cwd);
      if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o077) ||
          realpathSync(cwd) !== cwd || readdirSync(cwd).length) throw Error();
      const msg = await this.#request(['im','+messages-resources-download','--message-id',messageId,
        '--file-key',stored.key,'--type',stored.type,'--output','./data','--as','bot'],cwd,60000,signal);
      const after = lstatSync(cwd), path = join(cwd,'data'), file = lstatSync(path);
      if (msg.ok !== true || msg.identity !== 'bot' || signal?.aborted ||
          dir.ino !== after.ino || dir.dev !== after.dev || realpathSync(path) !== path ||
          !file.isFile() || file.uid !== process.getuid() || file.nlink !== 1 || !file.size ||
          file.size > 30*1024*1024 || readdirSync(cwd).length !== 1) throw Error();
      return path;
    } catch {
      signal?.throwIfAborted();
      throw Error('lark_download_failed');
    } finally { this.#downloads.delete(cwd); }
  }
  async send(text) {
    if (typeof text !== 'string' || !text.trim() || text.includes('\0')) throw Error('lark_invalid_text');
    return this.#send('--text', text);
  }
  async file(path,snapshot) {
    if(snapshot){
      if(!Buffer.isBuffer(snapshot.data)||basename(path)!==snapshot.name||!snapshot.name||
         snapshot.name.startsWith('.')||snapshot.name.includes('/'))throw Error('lark_invalid_file');
      const stage=mkdtempSync(join(tmpdir(),'agentlink-file-'));
      try{
        writeFileSync(join(stage,snapshot.name),snapshot.data,{flag:'wx',mode:0o600});
        return await this.#send('--file','./'+snapshot.name,{cwd:stage});
      }finally{rmSync(stage,{recursive:true,force:true})}
    }
    // CLI v1 only accepts paths relative to its cwd. Bridge validates the project boundary.
    const full = resolve(path);
    if (!lstatSync(full).isFile()) throw Error('lark_invalid_file');
    return this.#send('--file', './' + basename(full), {cwd:dirname(full)});
  }
  async close() {
    this.#closed = true;
    this.#cards.clear();
    this.#streams = new WeakMap();
    this.#received.clear();
    this.#reactions.clear();
    await Promise.all([...this.#children].map(child => new Promise(done => {
      const kill = setTimeout(() => stop(child, 'SIGKILL'), 2000);
      child.once('close', () => { clearTimeout(kill); done(); });
      stop(child);
    })));
  }
}
