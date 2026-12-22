import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

// iLink wire version and the identity of this host application are independent.
const baseInfo = {channel_version:'2.4.10', bot_agent:'AgentLink/1.13.0'};
const typingInterval = 5000;
const ageLimit = 180000;
const contextLifetime = 4 * 3600000;
const digest = data => createHash('sha256').update(data).digest('hex');
const opaque = value => typeof value==='string' && /^[\x21-\x7e]{1,16384}$/.test(value);
const cursor = value => typeof value==='string' && value.length<=262144 && !/\s/.test(value);
class Failure extends Error {}
class Refused extends Error {}
class RejectedSend extends Refused {}
// Only an initial, tokenless introduction may retry a transport failure.
// No other automatic or user-initiated message inherits this behavior.
class DeferredWelcome extends Refused {}
const failedCode=value=>Number.isSafeInteger(value) ? value!==0 :
  typeof value==='string' && /^-?[1-9]\d*$/.test(value);
const noReceipt=value=>value==null || value==='' || value===0 || value==='0';
const error = () => new Failure('wechat_error');
const expired = () => new Failure('wechat_expired');

function parseResponse(raw) {
  if (raw.length>4*1024*1024) throw error();
  // Node 20 JSON.parse has no access to the original numeric token. Protect
  // uint64 values before parsing, skipping all strings including escaped text.
  return JSON.parse(raw.replace(/"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g,
    token=>/^\d{16,}$/.test(token) ? '"'+token+'"' : token));
}
export function idString(value) {
  if (typeof value==='number' && Number.isSafeInteger(value)) value=String(value);
  if (typeof value==='string' && /^[1-9]\d{0,19}$/.test(value) && BigInt(value)<2n**64n) return value;
}
const mixedItem = (item,field='text_item') => Object.keys(item).some(k=>k.endsWith('_item') && k!==field && item[k]!=null);
function quotedId(ref) {
  // Only the two server ID fields can identify a quote. Its title, body,
  // client ID and the reply's own message ID carry no approval authority.
  if (!ref || typeof ref!=='object' || Array.isArray(ref)) return '';
  const item=ref.message_item;
  if (item!=null && (typeof item!=='object' || Array.isArray(item) || mixedItem(item) ||
      (item.type!=null && item.type!==1 && item.type!==0) || item.ref_msg!=null)) return '';
  const direct=idString(ref.svr_id), nested=idString(item?.msg_id);
  // Older clients can send only a type 0 placeholder with message_item.msg_id.
  if (item?.type===0 && (item.text_item!=null || item.is_completed===false)) return '';
  if (Object.hasOwn(ref,'svr_id')) {
    if (item && Object.hasOwn(item,'msg_id') && direct!==nested) return '';
    return direct ?? '';
  }
  return nested ?? '';
}
function inbound(m, {owner,botId,boundAt}, now) {
  if (!m || m.from_user_id!==owner || m.to_user_id!==botId || m.message_type!==1 ||
      (m.message_state!=null && ![0,2].includes(m.message_state)) || m.delete_time_ms ||
      m.group_id || m.chatroom_id || m.room_id || m.is_group || m.group_chat_id ||
      !opaque(m.context_token) || !Array.isArray(m.item_list) || !m.item_list.length ||
      m.item_list.length>10 || m.ref_msg!=null) return;
  const createTime=typeof m.create_time_ms==='string' && /^\d{13}$/.test(m.create_time_ms)
    ? Number(m.create_time_ms) : m.create_time_ms;
  if (!Number.isSafeInteger(createTime) || createTime<boundAt || now-createTime>ageLimit ||
      createTime>now+30000) return;
  const messageId=idString(m.message_id ?? m.item_list[0]?.msg_id);
  if (!messageId) return;
  const items=m.item_list, fields=['','text_item','image_item','voice_item','file_item'];
  const words=[],media=[];
  let ref;
  for (const item of items) {
    const field=fields[item?.type],body=item?.[field];
    if (!Number.isInteger(item?.type)||!field||!body||typeof body!=='object'||Array.isArray(body)||
        item.is_completed===false||mixedItem(item,field)||body.ref_msg!=null) return;
    if (item.ref_msg!=null) {
      if (ref || typeof item.ref_msg!=='object'||Array.isArray(item.ref_msg)) return;
      ref=item.ref_msg;
    }
    if (item.type===1) {
      if (typeof body.text!=='string'||!body.text.trim()||words.length) return;
      words.push(body.text);
    } else media.push({type:item.type,[field]:body});
  }
  const text=words.join(''),message={senderId:owner,chatId:owner,messageId,createTime,text};
  if (!media.length) {
    if (!ref) return message;
    if (['批准','拒绝'].includes(text.trim()))
      return {...message,kind:'quotedApproval',replyToId:quotedId(ref)};
  }
  // Only a single, unadorned text item can be a control message. Media, ASR
  // text and ordinary quoted replies always take the conversation path.
  return {...message,kind:'input',media,ref};
}

export class WeChat {
  #identity;
  #token;
  #endpoint;
  #binding;
  #store;
  #fetch;
  #log;
  #stop=new AbortController();
  #closing=false;
  #scope=new AsyncLocalStorage();
  #reply;
  #loop;
  #onFatal;
  #status;
  #welcome;
  #switchKey;
  #switchSeen;
  #switchPending;
  #buf='';
  #seen=new Map();
  #typing;
  #typingQueue=Promise.resolve();

  constructor({botId,owner,token,baseURL,boundAt,welcome,engineNoticeID,store,log=()=>{},fetchImpl=globalThis.fetch}={}) {
    if (typeof baseURL!=='string' || !/^https:\/\/ilinkai\d{0,56}\.weixin\.qq\.com\/?$/.test(baseURL) ||
        typeof owner!=='string' || !/^[\w.-]{1,128}@im\.wechat$/.test(owner) ||
        typeof botId!=='string' || !/^[\w.-]{1,128}@im\.bot$/.test(botId) ||
        !opaque(token) || token.length>8192 ||
        !Number.isSafeInteger(boundAt) || boundAt<=0 || boundAt>Date.now()+30000 ||
        typeof store?.read!=='function' || typeof store.write!=='function' ||
        typeof fetchImpl!=='function' || typeof log!=='function') throw error();
    this.#identity={owner,botId,boundAt};
    if (welcome===true) this.#welcome='initial';
    if (typeof engineNoticeID==='string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(engineNoticeID))
      this.#switchKey=digest(engineNoticeID.toLowerCase());
    this.#binding=digest(JSON.stringify([owner,botId,boundAt]));
    this.#token=token;
    this.#endpoint=baseURL.replace(/\/$/,'')+'/ilink/bot/';
    this.#store=store;
    this.#fetch=fetchImpl;
    this.#log=log;
  }
  #emit(code) {
    if (code===this.#status) return;
    this.#status=code;
    this.#record(code);
  }
  #record(code) {
    try { this.#log(code); } catch {}
  }
  #halt() {
    clearTimeout(this.#typing?.timer);
    this.#typing=undefined;
    this.#token='';
    this.#reply=undefined;
    this.#scope.disable();
    this.#stop.abort();
  }
  #fatal(code) {
    if (this.#stop.signal.aborted) return;
    this.#halt();
    this.#emit(code);
    Promise.resolve().then(()=>this.#onFatal(code)).catch(()=>{});
  }
  async #request(endpoint,payload,ms,external,initialWelcome=false) {
    const signal=AbortSignal.any([this.#stop.signal,AbortSignal.timeout(ms),...(external?[external]:[])]);
    signal.throwIfAborted();
    const headers={
      'Content-Type':'application/json',
      AuthorizationType:'ilink_bot_token',
      Authorization:'Bearer '+this.#token,
      'X-WECHAT-UIN':Buffer.from(String(randomBytes(4).readUInt32BE())).toString('base64'),
      'iLink-App-Id':'bot', 'iLink-App-ClientVersion':String(0x02040a),
    };
    let response,raw;
    try {
      response=await this.#fetch(this.#endpoint+endpoint,{
        method:'POST',redirect:'error',signal,headers,body:JSON.stringify({...payload,base_info:baseInfo}),
      });
      signal.throwIfAborted();
      if (response.status===401 || response.status===403) throw expired();
      if (response.redirected || (response.status>=300 && response.status<400)) throw error();
      raw=await response.text();
      signal.throwIfAborted();
    } catch (e) {
      if (initialWelcome && !(e instanceof Failure)) throw new DeferredWelcome();
      throw e;
    }
    if (endpoint==='sendtyping' && response.ok && !raw.trim()) return {};
    let result;
    try { result=parseResponse(raw); }
    catch {
      if (response.ok) throw new Refused();
    }
    if ([-14,'-14'].includes(result?.ret) || [-14,'-14'].includes(result?.errcode)) throw expired();
    // A malformed 2xx or contradictory receipt is ambiguous. In particular,
    // never repeat a notice with a server message ID, even alongside an error.
    if (initialWelcome && noReceipt(result?.message_id) &&
        (!response.ok || failedCode(result?.ret) || failedCode(result?.errcode))) throw new DeferredWelcome();
    if (!response.ok) {
      if (response.status>=400 && response.status<500 && ![408,429].includes(response.status)) throw error();
      throw Error('wechat_retry');
    }
    if (!result || typeof result!=='object' || Array.isArray(result)) throw error();
    const {ret,errcode}=result;
    if (endpoint==='sendmessage' && !idString(result.message_id) && failedCode(ret))
      throw new RejectedSend();
    if ((ret!==undefined && ret!==0) || (errcode!==undefined && errcode!==0)) throw new Refused();
    if (endpoint==='getuploadurl' && (opaque(result.upload_param)||opaque(result.upload_full_url))) return result;
    if (ret!==0 && errcode!==0 && !(endpoint==='getupdates'
      ? Array.isArray(result.msgs) || cursor(result.get_updates_buf)
      : idString(result.message_id) || Object.keys(result).length===0)) throw error();
    return result;
  }
  async start(onMessage,onFatal,greeting) {
    if (this.#loop || this.#stop.signal.aborted || typeof onMessage!=='function' ||
        typeof onFatal!=='function') throw error();
    this.#onFatal=onFatal;
    // Startup is asynchronous. Only a successful getupdates response means online.
    this.#loop=this.#poll(onMessage,greeting).catch(e=>this.#fatal(
      e instanceof Failure && e.message==='wechat_expired' ? 'wechat_expired' : 'wechat_error'));
  }
  #snapshot(next) {
    return {binding:this.#binding,get_updates_buf:next,seen:[...this.#seen],
      ...(this.#welcome && this.#welcome!=='volatile' ? {welcomePending:this.#welcome} : {}),
      ...(this.#switchSeen ? {switchSeen:this.#switchSeen} : {}),
      ...(this.#switchPending ? {switchPending:this.#switchPending} : {})};
  }
  // Changes to optional startup notices alone must never break ordinary polling.
  async #saveNotice(kind) {
    try { await this.#store.write(this.#snapshot(this.#buf)); return true; }
    catch {
      if (kind==='welcome') {
        // Keep a memory-only fallback if the optional marker cannot be
        // persisted. Never let it prevent the normal cursor from advancing.
        // The first eligible DM must still be committed before any send.
        this.#welcome='volatile';
        this.#record('welcome_unavailable');
      } else {
        this.#switchPending=undefined;
        this.#record('engine_switch_notice_unavailable');
      }
      return false;
    }
  }
  async #poll(onMessage,greeting) {
    const signal=this.#stop.signal;
    const state=await this.#store.read();
    if (state?.binding===this.#binding) {
      if (!cursor(state.get_updates_buf) || !Array.isArray(state.seen) ||
          !state.seen.every(row=>Array.isArray(row) && /^[a-f0-9]{64}$/.test(row[0]) &&
            Number.isSafeInteger(row[1]))) throw error();
      this.#buf=state.get_updates_buf;
      this.#seen=new Map(state.seen);
      // A cursor for this exact binding is authoritative, including old cursors
      // and completed sends. Replaying the boot flag cannot rearm a greeting.
      this.#welcome=['initial','reply'].includes(state.welcomePending) ? state.welcomePending : undefined;
      this.#switchSeen=typeof state.switchSeen==='string' && /^[a-f0-9]{64}$/.test(state.switchSeen)
        ? state.switchSeen : undefined;
      const savedSwitch=['initial','reply'].includes(state.switchPending) ? state.switchPending : undefined;
      if (this.#switchKey && this.#switchKey!==this.#switchSeen) {
        this.#switchSeen=this.#switchKey;
        if (!this.#welcome) this.#switchPending='initial';
        await this.#saveNotice(this.#welcome ? 'welcome' : 'switch');
      } else {
        this.#switchPending=savedSwitch;
      }
    } else if (this.#welcome) {
      if (this.#switchKey) this.#switchSeen=this.#switchKey;
      // A restart before consumption can still pick up the one-shot boot request.
      await this.#saveNotice('welcome');
    } else if (this.#switchKey) {
      this.#switchSeen=this.#switchKey;
      this.#switchPending='initial';
      await this.#saveNotice('switch');
    }
    // The first long poll can stay idle until the owner writes. Consume the
    // greeting durably before sending. If that attempt fails, persist a
    // single context-bound retry before processing any incoming messages.
    if (this.#welcome==='initial' && typeof greeting?.text==='function' &&
        Number.isSafeInteger(greeting.since) && !signal.aborted && !this.#closing) {
      this.#welcome=undefined;
      if (await this.#saveNotice('welcome') && !signal.aborted && !this.#closing)
        await this.#greet(greeting.text);
    }
    let timeout=35000, failures=0, refusals=0;
    while (!signal.aborted && !this.#closing) {
      let page;
      const before=Date.now();
      try {
        // Leave time for the HTTP response after the server-side long poll ends.
        page=await this.#request('getupdates',{get_updates_buf:this.#buf},timeout+5000);
      } catch (e) {
        if (signal.aborted) return;
        if (e instanceof Failure) throw e;
        this.#emit('wechat_retry');
        if (e instanceof Refused && ++refusals>=6) throw error();
        // Keep an in-flight local task alive through temporary network outages.
        await sleep(Math.min(1000*2**failures,30000),undefined,{signal});
        failures=Math.min(failures+1,5);
        continue;
      }
      if (signal.aborted || this.#closing) return;
      if ((page.msgs!=null && !Array.isArray(page.msgs)) ||
          (page.get_updates_buf!=null && !cursor(page.get_updates_buf))) throw error();
      if (Number.isSafeInteger(page.longpolling_timeout_ms) && page.longpolling_timeout_ms>0)
        timeout=Math.max(5000,Math.min(page.longpolling_timeout_ms,120000));
      failures=refusals=0;
      this.#emit('wechat_connected');
      const delivered=await this.#accept(page,onMessage,greeting);
      // Guard against an idle server returning immediately in a tight loop.
      if (!delivered && Date.now()-before<250) await sleep(250,undefined,{signal});
    }
  }
  async #accept(page,onMessage,greeting) {
    const now=Date.now(), batch=[];
    if (this.#reply && now-this.#reply.at>contextLifetime) this.#reply=undefined;
    const next=page.get_updates_buf || this.#buf;
    let changed=next!==this.#buf;
    for (const [id,at] of this.#seen) {
      if (now-at>ageLimit) { this.#seen.delete(id); changed=true; }
    }
    for (const raw of page.msgs || []) {
      const message=inbound(raw,this.#identity,now);
      if (!message) continue;
      const key=digest(message.messageId);
      if (this.#seen.has(key)) continue;
      if (this.#seen.size>=4096) throw error();
      this.#seen.set(key,message.createTime);
      batch.push({message,token:raw.context_token});
    }
    const pending=(this.#welcome==='reply'||this.#welcome==='volatile') &&
      typeof greeting?.text==='function' && Number.isSafeInteger(greeting.since);
    const welcome=pending && batch.find(({message})=>message.createTime>=greeting.since);
    const switchPending=!pending && this.#switchPending &&
      typeof greeting?.switchText==='function' && Number.isSafeInteger(greeting.since);
    const switchFirst=switchPending && batch.find(({message})=>message.createTime>=greeting.since);
    const notifySwitch=switchPending && (switchFirst || this.#switchPending==='initial');
    // Consume before any network send. The notice and the first accepted
    // message share one atomic cursor write, with no text or token persisted.
    if (welcome) this.#welcome=undefined;
    if (notifySwitch) this.#switchPending=undefined;
    if (changed || batch.length) {
      await this.#store.write(this.#snapshot(next));
      this.#buf=next;
    } else if (notifySwitch && !await this.#saveNotice('switch')) return 0;
    if (welcome && !this.#closing && !this.#stop.signal.aborted) {
      // An automatic retry must never block the ordinary reply.
      void this.#greet(greeting.text,welcome.token);
    } else if (notifySwitch && !this.#closing && !this.#stop.signal.aborted) {
      const attempt=this.#greet(greeting.switchText,switchFirst?.token,'switch');
      if (!switchFirst) await attempt;
    }
    for (const {message,token} of batch) {
      if (this.#stop.signal.aborted || this.#closing) return;
      if (Date.now()-message.createTime>ageLimit) continue;
      const context={token,at:message.createTime};
      if (!this.#reply || context.at>=this.#reply.at) this.#reply=context;
      // Each async handler keeps the context of its own message, including long tasks.
      this.#scope.run(context,async()=>{
        try { await onMessage(message); }
        catch { if (!this.#stop.signal.aborted) this.#record('route_error'); }
      });
    }
    return batch.length;
  }
  startTyping() {
    const context=this.#scope.getStore() ?? this.#reply;
    if (this.#closing || this.#stop.signal.aborted || !context || Date.now()-context.at>contextLifetime) return;
    this.#typing?.stop();
    const current=this.#typing={};
    const ilink_user_id=this.#identity.owner;
    // Serialize starts, refreshes and stops across approvals and consecutive turns.
    // A stalled typing request must never delay a real message or an approval.
    const enqueue=fn=>{
      this.#typingQueue=this.#typingQueue.then(fn).catch(()=>{
        if (!this.#stop.signal.aborted) this.#record('wechat_typing_unavailable');
      });
    };
    const send=status=>this.#request('sendtyping',{
      ilink_user_id,typing_ticket:current.ticket,status,
    },3000);
    const refresh=async()=>{
      if (current!==this.#typing) return;
      if (!current.ticket) {
        const config=await this.#request('getconfig',{ilink_user_id,context_token:context.token},3000);
        if (current!==this.#typing) return;
        if (config.ret!==0 || !opaque(config.typing_ticket)) throw error();
        current.ticket=config.typing_ticket;
      }
      const started=Date.now();
      await send(1);
      if (current!==this.#typing) return;
      current.timer=setTimeout(()=>enqueue(refresh),Math.max(0,typingInterval-(Date.now()-started)));
      current.timer.unref?.();
    };
    current.stop=()=>{
      if (current!==this.#typing) return;
      this.#typing=undefined;
      clearTimeout(current.timer);
      if (current.ticket) enqueue(()=>send(2));
    };
    enqueue(refresh);
    return current.stop;
  }
  async download(item,{signal,maxBytes}) {
    const {downloadItem}=await import('./media.mjs');
    return downloadItem(item,{fetchImpl:this.#fetch,signal:AbortSignal.any([signal,this.#stop.signal]),maxBytes});
  }
  #context() {
    const context=this.#scope.getStore() ?? this.#reply;
    if (this.#closing || this.#stop.signal.aborted || !context || Date.now()-context.at>contextLifetime) throw error();
    return context;
  }
  async file({data,name,image}) {
    this.#context();
    const {uploadItem}=await import('./media.mjs');
    let item;
    try {
      item=await uploadItem({data,name,image,owner:this.#identity.owner,
        fetchImpl:this.#fetch,signal:this.#stop.signal,request:this.#request.bind(this)});
    } catch(e) {
      if (e.message==='wechat_expired') this.#fatal('wechat_expired');
      throw error();
    }
    return this.#deliver(item);
  }
  async progress(item,runId,signal){
    if(![11,12].includes(item?.type)||!runId) throw error();
    return this.#deliver(item,runId,true,signal);
  }
  async feedback(text,signal){
    if(typeof text!=='string'||!text.trim()||Array.from(text).length>800)throw error();
    // An independent text message, with no native tool identifiers or
    // approval semantics. A failure must not interrupt the actual answer.
    return this.#deliver({type:1,text_item:{text}},undefined,true,signal);
  }
  async send(text,runId) {
    if (typeof text!=='string' || !text.trim() || Array.from(text).length>4000) throw error();
    return this.#deliver({type:1,text_item:{text}},runId);
  }
  // Only the explicitly enabled owner assistant may initiate a follow-up.
  // It cannot select a recipient or alter another inbound message's context.
  background(fn){
    const at=Date.now();
    const token=this.#reply&&at-this.#reply.at<=contextLifetime?this.#reply.token:undefined;
    return this.#scope.run({at,token},fn);
  }
  async #greet(makeText,token,kind='welcome') {
    const ok=kind==='welcome' ? (token?'welcome_resubmitted':'welcome_submitted') : 'engine_switched_notified';
    const fail=kind==='welcome' ? 'welcome_unavailable' : 'engine_switch_notice_unavailable';
    try {
      const text=makeText();
      if (typeof text!=='string' || !text.trim() || Array.from(text).length>4000) throw error();
      // Local one-shot notices can be submitted without a token.
      // Their target is always the authenticated owner, never a page sender.
      await this.#submit({type:1,text_item:{text}},token,undefined,3000,undefined,kind==='welcome');
      this.#record(ok);
    } catch (e) {
      if (this.#stop.signal.aborted || this.#closing) return;
      if (!token && kind==='welcome' && e instanceof DeferredWelcome) {
        this.#welcome='reply';
        if (await this.#saveNotice(kind)) this.#record('welcome_deferred');
      } else if (!token && kind==='switch' && e instanceof RejectedSend) {
        this.#switchPending='reply';
        await this.#saveNotice('switch');
      } else this.#record(fail);
    }
  }
  #submit(item,token,runId,timeout,signal,welcome=false) {
    // Reuse the same opaque ID for this binding's two possible attempts.
    // A transport timeout can lose the acknowledgement of an accepted send.
    const clientID=welcome?digest('welcome:'+this.#binding).slice(0,32):randomUUID();
    const msg={
      from_user_id:'', to_user_id:this.#identity.owner, client_id:'agentlink-'+clientID,
      message_type:2,message_state:2,context_token:token,run_id:runId,
      item_list:[item],
    };
    return this.#request('sendmessage',{msg},timeout,signal,welcome&&!token);
  }
  async #deliver(item,runId,optional=false,signal) {
    const context=this.#context();
    try {
      // Never retry ordinary sends. A lost acknowledgement does not prove a failed delivery.
      const result=await this.#submit(item,context.token,runId,optional?3000:15000,signal);
      return {messageId:idString(result.message_id)};
    } catch (e) {
      if (optional) throw error();
      const code=e instanceof Failure && e.message==='wechat_expired'?'wechat_expired':'wechat_error';
      if (code==='wechat_expired') this.#fatal(code);
      else if (!this.#stop.signal.aborted) this.#record('send_error');
      throw new Failure(code);
    }
  }
  async close() {
    this.#closing=true;
    this.#typing?.stop();
    if (!this.#stop.signal.aborted) {
      // Bound shutdown even if the network is down.
      await Promise.race([this.#typingQueue,sleep(1000,undefined,{ref:false})]);
    }
    this.#halt();
    await this.#loop;
  }
}
