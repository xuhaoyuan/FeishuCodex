// Antigravity CLI ACP adapter for Personal Assistant.
// Covers local Antigravity CLI sessions only (not Antigravity Desktop / Editor chats).
// Never preempts, forks, creates fallback sessions, mutates user settings.json,
// enables Auto, or retries after an uncertain prompt submission.
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync,lstatSync,mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {realpath,stat} from 'node:fs/promises';
import {homedir,tmpdir} from 'node:os';
import {dirname,isAbsolute,join} from 'node:path';
import {createInterface} from 'node:readline';
import {autoReviewReason,deferred,describeAcpPermission,isPrivateAcpChunk,isRestrictedAcpPart} from './antigravity.mjs';
import {safeText} from './bridge.mjs';

const messages={
  unavailable:'无法安全访问这个 Antigravity CLI 会话，未发送。',
  busy:'原会话正在处理或被占用，未发送。',
  stale:'原会话已有更新，请查看最新消息后再决定。',
  uncertain:'已尝试提交，结果尚未确认。请查看原会话，避免重复发送。',
  aborted:'已取消，未发送。',
};
class ThreadError extends Error {
  constructor(code){ super(messages[code]); this.code=code; }
}

const idOK=id=>typeof id==='string'&&/^[a-zA-Z0-9_-]{1,128}$/.test(id);
const protectedPath=/(?:^|\/)(?:AgentLink|FeishuCodex)\/wechat\/members(?:\/|$)/i;
const allowedPath=cwd=>typeof cwd==='string'&&isAbsolute(cwd)&&cwd!=='/'&&!protectedPath.test(cwd);
const localPath=/(?:file:\/\/|\/Users\/|\/(?:private\/)?(?:tmp|var\/folders)\/|~\/\.)[^\s，。；]+/i;
const supported=cap=>cap===true||(cap&&typeof cap==='object'&&!Array.isArray(cap));
const cancelled={outcome:{outcome:'cancelled'}};
const selected=optionId=>({outcome:{outcome:'selected',optionId}});
const environment=()=>Object.fromEntries(
  ['HOME','USER','LOGNAME','PATH','TMPDIR','LANG','LC_ALL','SHELL']
    .filter(k=>process.env[k]).map(k=>[k,process.env[k]]));

function timestamp(value){
  if(Number.isSafeInteger(value)&&value>0)return value;
  if(typeof value==='string'&&value.trim()){
    const ms=Date.parse(value);
    if(Number.isFinite(ms)&&ms>0)return Math.floor(ms/1000);
  }
  return null;
}

function clean(value,limit){
  if(typeof value!=='string'||value.length>65536||safeText(value)!==value)return '';
  const text=value.replace(/\r\n/g,'\n').replace(/<oai-mem-citation>[\s\S]*?<\/oai-mem-citation>/gi,'').trim();
  if(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]|<\/?(?:analysis|think|tool_call|oai-mem-citation)\b|(?:批准|拒绝|approve|deny)\s+[0-9a-f]{8}\b|\[\[AL:|ALFILE:/i.test(text))return '';
  return text.replace(new RegExp(localPath,'gi'),'[本机路径]').slice(0,limit);
}

function sameProject(item,cwd){
  return item?.cwd===cwd&&item.archived!==true&&item.ephemeral!==true&&item.isSubagent!==true&&
    item.parentSessionId==null&&item.parentThreadId==null&&item.agentRole==null&&
    (item.additionalDirectories==null||
    (Array.isArray(item.additionalDirectories)&&item.additionalDirectories.every(d=>d===cwd)));
}

function active(item){
  const status=item?.status?.type??item?.status??item?.state;
  return item?.busy===true||item?.isBusy===true||item?.isRunning===true||
    (typeof status==='string'&&/^(active|running|busy|in[_-]?progress|pending|queued|awaiting[_-]?permission)$/i.test(status));
}

const messageId=u=>typeof u?.messageId==='string'&&u.messageId?u.messageId:null;
const masked=u=>isPrivateAcpChunk(u)||(u.content&&isPrivateAcpChunk(u.content));

function modeValues(info){
  const options=Array.isArray(info?.configOptions)?info.configOptions.filter(x=>x?.id==='mode'):[];
  return [info?.modes?.currentModeId,info?.currentModeId,info?.modeId,...options.map(x=>x.currentValue)].filter(x=>x!=null);
}

// Opaque, zero-plaintext markers for AgentLink's own Antigravity CLI sessions.
// Shared across Feishu and WeChat primary accounts so neither treats the
// other's AgentLink conversation as an external CLI session.
export class OwnSessions {
  constructor(dir){
    mkdirSync(dir,{recursive:true,mode:0o700});
    const st=lstatSync(dir);
    if(!st.isDirectory()||st.uid!==process.getuid()||(st.mode&0o077))throw Error('invalid_assistant_directory');
    this.dir=dir;
  }
  #key(id){
    return createHash('sha256').update(JSON.stringify(['agy-own',id])).digest('hex');
  }
  mark(id){
    if(!idOK(id))return;
    try{writeFileSync(join(this.dir,this.#key(id)),'',{flag:'wx',mode:0o600});}
    catch(e){if(e.code!=='EEXIST')throw e;}
  }
  has(id){
    return idOK(id)&&!!lstatSync(join(this.dir,this.#key(id)),{throwIfNoEntry:false});
  }
}

// Reconstruct public turns and idle/busy state from ACP session/load replay.
export function parseReplayedTurns(updates,updatedAt,sawPermission=false){
  const turns=[];
  // A later, public-looking chunk cannot unhide the same message. Scan only
  // explicit message IDs, never mix metadata for unrelated anonymous chunks.
  const hidden=new Set();
  for(const u of updates){
    if(messageId(u)&&['user_message_chunk','agent_message_chunk'].includes(u.sessionUpdate)&&masked(u))
      hidden.add(u.messageId);
  }
  let cur=null;
  const startTurn=userMessageId=>{
    const t={userParts:[],assistantParts:[],tools:new Map(),hasAgentActivity:false,
      lastEvent:null,userMessageId:userMessageId??null,lastMessageId:null,incomplete:false};
    turns.push(t);
    return t;
  };
  for(const u of updates){
    if(!u||typeof u!=='object')continue;
    const kind=u.sessionUpdate;
    if(kind==='user_message_chunk'){
      const msgId=messageId(u);
      if(!cur||cur.hasAgentActivity||(msgId&&cur.userMessageId&&msgId!==cur.userMessageId))cur=startTurn(msgId);
      else if(msgId&&!cur.userMessageId)cur.userMessageId=msgId;
      if(hidden.has(msgId)||isRestrictedAcpPart(u)||(u.content&&isRestrictedAcpPart(u.content))){
        cur.incomplete=true;
      }else if(u.content?.type==='text'&&typeof u.content.text==='string'){
        cur.userParts.push(u.content.text);
      }else{
        cur.incomplete=true;
      }
      cur.lastEvent='user';
    }else if(kind==='agent_thought_chunk'){
      if(!cur)cur=startTurn(null);
      cur.hasAgentActivity=true;
      cur.lastEvent='thought';
    }else if(kind==='tool_call'||kind==='tool_call_update'){
      if(!cur)cur=startTurn(null);
      cur.hasAgentActivity=true;
      cur.lastEvent='tool';
      if(typeof u.toolCallId==='string'&&u.toolCallId){
        const nextStatus=typeof u.status==='string'?u.status:
          (kind==='tool_call'?'in_progress':cur.tools.get(u.toolCallId)??'in_progress');
        cur.tools.set(u.toolCallId,nextStatus);
      }else cur.tools.set(null,'unknown');
    }else if(kind==='agent_message_chunk'){
      if(!cur)cur=startTurn(null);
      cur.hasAgentActivity=true;
      if(hidden.has(messageId(u))||masked(u)){
        cur.incomplete=true;
        cur.lastEvent='hidden';
        continue;
      }
      if(u.content?.type==='text'&&typeof u.content.text==='string'){
        cur.assistantParts.push(u.content.text);
        if(typeof u.messageId==='string'&&u.messageId)cur.lastMessageId=u.messageId;
        cur.lastEvent='agent';
      }else{
        cur.incomplete=true;
        cur.lastEvent='media';
      }
    }
  }
  if(!turns.length)return {status:sawPermission?'busy':'unknown',lastTurnId:null,turns:[]};
  const last=turns.at(-1);
  const unfinishedTools=turns.some(t=>[...t.tools.values()].some(st=>!['completed','failed','cancelled'].includes(st)));
  const lastUserRaw=last.userParts.join('');
  const lastAssistantRaw=last.assistantParts.join('');
  const busy=sawPermission||unfinishedTools||last.lastEvent!=='agent'||!lastAssistantRaw.trim();
  const ready=!busy&&!!lastUserRaw.trim()&&!!lastAssistantRaw.trim();
  const status=busy?'busy':ready?'idle':'unknown';
  const startIndex=Math.max(0,turns.length-3);
  const mapped=turns.slice(startIndex).map((t,offset)=>{
    const index=startIndex+offset+1;
    const userRaw=t.userParts.join('');
    const assistantRaw=t.assistantParts.join('');
    const id=createHash('sha256').update(JSON.stringify([index,t.userMessageId,t.lastMessageId,userRaw,assistantRaw,t.incomplete])).digest('hex').slice(0,32);
    const incomplete=t.incomplete||localPath.test(userRaw)||localPath.test(assistantRaw);
    return {id,user:clean(userRaw,1800),assistant:clean(assistantRaw,2400),completedAt:updatedAt,
      ...(incomplete?{incomplete:true}:{})};
  });
  return {status,lastTurnId:mapped.at(-1)?.id??null,turns:mapped};
}

function escapeSeatbeltString(p){
  return p.replace(/\\/g,'\\\\').replace(/"/g,'\\"');
}

// Kernel-enforced read-only Seatbelt profile for automatic replies to an
// existing Antigravity CLI session:
// - Denies all reads and writes in the target workspace (WS).
// - Denies writes to settings.json / config.json.
// - Permits process-exec ONLY for agy and /usr/bin/security (no shells, no MCP).
// - Restricts storage writes to SCRATCH and Antigravity CLI state. Never
//   give the CLI a writable mount of the entire ~/.gemini directory.
// - Preserves the CLI's model transport (loopback LS, HTTPS and DNS).
export function readonlyReplyLaunch({bin,cwd,scratch,geminiDir,home=homedir()}){
  if(process.platform!=='darwin'||!existsSync('/usr/bin/sandbox-exec'))throw new ThreadError('unavailable');
  const agy=realpathSync.native(bin);
  const realCwd=realpathSync.native(cwd);
  const realScratch=realpathSync.native(scratch);
  const gemini=geminiDir??join(home,'.gemini');
  const cli=join(gemini,'antigravity-cli');
  for(const p of [gemini,cli]){
    const st=lstatSync(p,{throwIfNoEntry:false});
    if(!isAbsolute(p)||p==='/'||(st&&(!st.isDirectory()||realpathSync.native(p)!==p)))
      throw new ThreadError('unavailable');
  }
  if(!isAbsolute(bin)||!lstatSync(agy).isFile()||realCwd!==cwd||!lstatSync(cwd).isDirectory()||
     realScratch!==scratch||!lstatSync(scratch).isDirectory()||
     [agy,cwd,scratch,home,gemini].some(p=>!p||/[\0\r\n]/.test(p)))
    throw new ThreadError('unavailable');

  const ancestors=new Set(['/','/Users','/private','/private/tmp']);
  for(const p of [cwd,cli,home,dirname(agy),scratch]){
    let cur=p;
    while(cur&&cur!=='/'){ancestors.add(cur);cur=dirname(cur);}
  }
  const metaLiterals=[...ancestors].map(p=>`(literal "${escapeSeatbeltString(p)}")`).join(' ');
  const cliSettings=join(cli,'settings.json');
  const appSettings=join(gemini,'settings.json');
  const configFile=join(gemini,'config','config.json');

  const profile=`(version 1)
(deny default (with no-log))
(allow file-read-data (literal "/"))
(allow file-read-metadata ${metaLiterals})
(allow file-read* file-map-executable (subpath "/System/Library") (subpath "/usr/lib") (subpath "/usr/share"))
(allow file-read* (literal "/etc") (literal "/var") (literal "/private/etc/resolv.conf")
  (literal "/private/var/run/resolv.conf") (literal "/private/var/run/mDNSResponder")
  (literal "/private/etc/hosts") (literal "/private/etc/localtime")
  (literal "/private/etc/protocols") (subpath "/Library/Preferences/SystemConfiguration"))
(allow file-read* (literal "/dev/urandom") (literal "/dev/random"))
(allow file-read* file-write-data (literal "/dev/null"))
(allow process-fork)
(allow file-read* file-map-executable process-exec (literal (param "AGY")) (literal "/usr/bin/security"))
(with-filter (process-path "/usr/bin/security")
  (allow file-read* (literal (string-append (param "HOME") "/Library/Keychains/login.keychain-db"))))
(allow file-read* (literal (param "APP_SETTINGS")) (literal (param "CONFIG")))
(allow file-read* file-write* (subpath (param "SCRATCH")) (subpath (param "CLI")))
(deny file-link file-clone (with no-log))
(deny file-write* (subpath (param "WS")) (literal (param "CLI_SETTINGS")) (literal (param "APP_SETTINGS")) (literal (param "CONFIG")) (with no-log))
(deny file-read-data (subpath (param "WS")) (with no-log))
(allow sysctl-read mach-lookup system-socket)
(allow network-bind network-inbound (local ip "localhost:*"))
(allow network-outbound (remote ip "localhost:*") (remote tcp "*:443") (literal "/private/var/run/mDNSResponder"))`;

  const params={
    AGY:agy,HOME:home,SCRATCH:scratch,CLI:cli,
    WS:cwd,CLI_SETTINGS:cliSettings,APP_SETTINGS:appSettings,CONFIG:configFile,
  };
  const args=Object.entries(params).flatMap(([k,v])=>['-D',k+'='+v]);
  args.push('-p',profile,agy,'acp','--sandbox','--disable-telemetry','--include-default-customizations=false');
  if(geminiDir)args.push('--gemini-dir='+geminiDir);
  const env={PATH:'/usr/bin:/bin',HOME:home,TMPDIR:scratch,LANG:'en_US.UTF-8',
    USER:process.env.USER,LOGNAME:process.env.LOGNAME};
  return {file:'/usr/bin/sandbox-exec',args,options:{cwd,env,stdio:['pipe','pipe','ignore'],detached:true}};
}

class AcpPeer {
  pending=new Map();
  sequence=0;
  calls=new Map();
  capabilities={};
  session={};
  constructor(child,cwd,{readOnly=false}={}){
    this.child=child;
    this.cwd=cwd;
    this.readOnly=readOnly;
    this.exited=new Promise(resolve=>child.once('close',resolve));
    const disconnected=()=>this.fail(new ThreadError('unavailable'));
    child.once('exit',()=>{
      const timer=setTimeout(disconnected,250);
      this.exited.then(()=>clearTimeout(timer));
    });
    for(const s of [child,child.stdin,child.stdout])s.on('error',disconnected);
    const lines=createInterface({input:child.stdout,crlfDelay:Infinity});
    lines.on('close',disconnected);
    lines.on('error',disconnected);
    lines.on('line',line=>{
      if(this.failure||!line.trim())return;
      try{this.receive(JSON.parse(line));}
      catch{this.fail(new ThreadError('unavailable'));}
    });
  }
  send(packet){
    if(!this.failure&&this.child.stdin.writable)
      this.child.stdin.write(JSON.stringify({jsonrpc:'2.0',...packet})+'\n');
  }
  fail(reason){
    if(this.failure)return;
    this.failure=reason;
    if(this.permission){
      clearTimeout(this.permission.timer);
      this.permission=null;
    }
    if(this.turn){
      const t=this.turn;
      this.turn=null;
      t.done.reject(reason);
    }
    for(const q of this.pending.values())q.reject(reason);
    this.pending.clear();
  }
  cancel(reason=new ThreadError('aborted')){
    if(this.turn){
      if(this.permission)this.permission.finish(cancelled);
      this.send({method:'session/cancel',params:{sessionId:this.turn.sessionId}});
    }
    this.fail(reason);
  }
  async request(method,params,ms=45000){
    if(this.failure)throw this.failure;
    const id=++this.sequence;
    const timer=setTimeout(()=>this.cancel(new ThreadError('unavailable')),ms);
    try{
      return await new Promise((resolve,reject)=>{
        this.pending.set(id,{resolve,reject,method});
        this.send({id,method,params});
      });
    }finally{clearTimeout(timer);this.pending.delete(id);}
  }
  receive({jsonrpc,id,method,params:p,result,error:rpcError}){
    if(jsonrpc!=='2.0')return this.fail(new ThreadError('unavailable'));
    if(method){
      // A CLI conversation may receive more events after the replay response
      // (including while set_mode is in flight). Do not steer that conversation.
      if(this.preparedSession&&p?.sessionId===this.preparedSession){
        const kind=p.update?.sessionUpdate;
        if(id!=null||['user_message_chunk','agent_thought_chunk','agent_message_chunk','tool_call','tool_call_update'].includes(kind))
          return this.fail(new ThreadError('busy'));
        if(!this.setting&&['current_mode_update','config_option_update'].includes(kind)&&
           modeValues(p.update).some(v=>v!=='default'))return this.fail(new ThreadError('unavailable'));
      }
      if(id!=null){
        // During replay (loading), any incoming permission prompt means the
        // target session is actively busy; decline safely and record busy.
        if(this.loading&&p?.sessionId===this.loading.sessionId){
          this.loading.sawPermission=true;
          this.send(method==='session/request_permission'?{id,result:cancelled}:{id,error:{code:-32601,message:'Unsupported client method'}});
          return;
        }
        // Automatic read-only replies forbid ALL permission prompts and client RPCs.
        if(this.readOnly){
          this.send(method==='session/request_permission'?{id,result:cancelled}:{id,error:{code:-32601,message:'Unsupported client method'}});
          return this.cancel(new ThreadError('unavailable'));
        }
        if(method==='session/request_permission')this.approve(id,p);
        else this.send({id,error:{code:-32601,message:'Unsupported client method'}});
        return;
      }
      if(method==='session/update'&&p?.sessionId){
        if(this.loading&&p.sessionId===this.loading.sessionId){
          this.loading.updates.push(p.update);
          return;
        }
        if(this.setting&&p.sessionId===this.setting.sessionId&&
           ['current_mode_update','config_option_update'].includes(p.update?.sessionUpdate)){
          this.setting.values.push(...modeValues(p.update));
          return;
        }
        if(this.turn&&p.sessionId===this.turn.sessionId){
          this.onTurnUpdate(p.update);
          return;
        }
      }
      return;
    }
    const entry=this.pending.get(id);
    if(!entry)return;
    this.pending.delete(id);
    if(entry.method==='session/prompt'){
      const turn=this.turn;
      if(!turn||id!==turn.promptId)return;
      this.permission?.finish(cancelled);
      this.turn=null;
      if(rpcError)turn.done.reject(new ThreadError('unavailable'));
      else if(!result||typeof result!=='object')turn.done.reject(new ThreadError('unavailable'));
      else turn.done.resolve(result);
      return;
    }
    if(rpcError)entry.reject(new ThreadError('unavailable'));
    else if(!result||typeof result!=='object')entry.reject(new ThreadError('unavailable'));
    else{
      if(entry.method==='session/load')this.preparedSession=this.loading.sessionId;
      entry.resolve(result);
    }
  }
  onTurnUpdate(u){
    if(!u||typeof u!=='object')return;
    // Never allow permission mode drift away from default.
    if((u.sessionUpdate==='current_mode_update'&&u.currentModeId!=='default')||
       (u.sessionUpdate==='config_option_update'&&
        u.configOptions?.some(x=>x?.id==='mode'&&x.currentValue!=='default'))){
      return this.cancel(new ThreadError('unavailable'));
    }
    if(['tool_call','tool_call_update'].includes(u.sessionUpdate)){
      if(this.readOnly)return this.cancel(new ThreadError('unavailable'));
      if(typeof u.toolCallId==='string'&&u.toolCallId){
        const prev=this.calls.get(u.toolCallId);
        this.calls.set(u.toolCallId,{...prev,...u});
      }
      return;
    }
    if(u.sessionUpdate==='agent_message_chunk'){
      const key=messageId(u);
      if(this.permission||masked(u)){
        if(key)this.turn.hidden.add(key);
        return;
      }
      if(u.content?.type!=='text'||typeof u.content.text!=='string')return;
      this.turn.parts.push({key,text:u.content.text});
      if(key)this.turn.messageId=key;
    }
  }
  approve(id,p){
    const options=Array.isArray(p?.options)?p.options:[];
    const validOpt=o=>typeof o?.optionId==='string'&&o.optionId.trim()&&o.optionId.length<=512&&!/[\x00-\x1f\x7f]/.test(o.optionId);
    const unambiguous=options.every(validOpt)&&new Set(options.map(o=>o.optionId)).size===options.length;
    const once=kind=>{
      const matches=options.filter(o=>o?.kind===kind);
      return unambiguous&&matches.length===1?matches[0].optionId:undefined;
    };
    const allow=once('allow_once'),reject=once('reject_once');
    const no=reject?selected(reject):cancelled;
    const turn=this.turn;
    const decline=code=>{
      if(turn&&p?.sessionId===turn.sessionId&&code)try{turn.onPermissionIssue?.(code);}catch{}
      this.send({id,result:no});
    };
    if(typeof turn?.onApproval!=='function'||p?.sessionId!==turn.sessionId||this.permission||!allow||
       typeof p.toolCall?.toolCallId!=='string'||!p.toolCall.toolCallId)return decline('agy_permission_unsupported');
    const toolId=p.toolCall.toolCallId;
    const previous=this.calls.get(toolId);
    if(['completed','failed','cancelled'].includes(previous?.status)||
       (previous?.kind&&p.toolCall.kind&&previous.kind!==p.toolCall.kind))return decline('agy_permission_changed');
    const tool={...previous,...p.toolCall};
    let proposal;
    try{proposal=describeAcpPermission(tool,this.cwd);}
    catch(e){return decline(e.code==='agy_permission_scope'||e.syscall?'agy_permission_scope':'agy_permission_unsupported');}
    if(!proposal)return decline('agy_permission_unsupported');
    const {detail,stamp}=proposal;
    const reviewHint=autoReviewReason(p);
    this.calls.set(toolId,tool);
    const finish=(result,issue)=>{
      if(this.permission?.finish!==finish)return;
      clearTimeout(this.permission.timer);
      this.permission=null;
      if(issue)try{turn.onPermissionIssue?.(issue);}catch{}
      this.send({id,result});
    };
    this.permission={finish,timer:setTimeout(()=>finish(no,'agy_permission_timeout'),310000)};
    const outcome={};
    const offered=reviewHint?{...detail,reason:reviewHint}:{...detail};
    Promise.resolve().then(()=>this.turn===turn&&turn.onApproval(offered,outcome))
      .then(yes=>{
        if(yes!==true||this.turn!==turn||this.permission?.finish!==finish){
          if(this.turn===turn&&this.permission?.finish===finish&&typeof outcome.reason==='string'){
            const mapped={expired:'agy_permission_timeout',undelivered:'agy_approval_undelivered',
              unsupported:'agy_permission_unsupported',denied:'agy_permission_denied'}[outcome.reason];
            return finish(no,outcome.reason==='cancelled'?undefined:(mapped??'agy_permission_denied'));
          }
          return finish(no,'agy_permission_denied');
        }
        let current;
        try{current=describeAcpPermission(this.calls.get(toolId),this.cwd);}catch{}
        if(['completed','failed','cancelled'].includes(this.calls.get(toolId)?.status)||
           !current||current.stamp!==stamp||JSON.stringify(current.detail)!==JSON.stringify(detail))
          return finish(no,'agy_permission_changed');
        finish(selected(allow));
      }).catch(()=>finish(no,'agy_permission_denied'));
  }
  async init(){
    const hello=await this.request('initialize',{protocolVersion:1,clientCapabilities:{},
      clientInfo:{name:'AgentLink',version:'1.0.0'}});
    if(hello.protocolVersion!==1)throw new ThreadError('unavailable');
    this.capabilities=hello.agentCapabilities||{};
    this.session=this.capabilities.sessionCapabilities||{};
  }
  async listFor(cwd,ownSessions,maxRows=100){
    if(!supported(this.session.list))throw new ThreadError('unavailable');
    const found=new Map(),seen=new Set(),excluded=new Set();
    let cursor;
    for(let i=0;i<20;i++){
      const page=await this.request('session/list',{cwd,cursor});
      if(!Array.isArray(page.sessions))throw new ThreadError('unavailable');
      for(const item of page.sessions){
        if(!idOK(item?.sessionId)||excluded.has(item.sessionId))continue;
        const updatedAt=timestamp(item.updatedAt);
        const prior=found.get(item.sessionId);
        if(!sameProject(item,cwd)||ownSessions?.has(item.sessionId)||!updatedAt||
           (prior&&prior.updatedAt!==updatedAt)){
          excluded.add(item.sessionId);
          found.delete(item.sessionId);
          continue;
        }
        const title=clean(item.title,80).replace(/\s+/g,' ')||'未命名会话';
        const status=active(item)||prior?.status==='busy'?'busy':'unknown';
        found.set(item.sessionId,{id:item.sessionId,cwd,title,updatedAt,status});
      }
      cursor=page.nextCursor;
      if(typeof cursor!=='string'||!cursor||seen.has(cursor)||found.size>=maxRows)break;
      seen.add(cursor);
    }
    return [...found.values()];
  }
  async loadReplay(cwd,sessionId,updatedAt){
    if(!supported(this.session.load)&&this.capabilities.loadSession!==true)throw new ThreadError('unavailable');
    const state=this.loading={sessionId,updates:[],sawPermission:false};
    try{
      const info=await this.request('session/load',{sessionId,cwd,mcpServers:[]});
      if((info.sessionId!=null&&info.sessionId!==sessionId)||!sameProject({cwd,...info},cwd))
        throw new ThreadError('unavailable');
      if(this.failure)throw this.failure;
      const parsed=parseReplayedTurns(state.updates,updatedAt,state.sawPermission||active(info));
      return {info,...parsed};
    }finally{this.loading=null;}
  }
  async ensureDefaultMode(sessionId,info){
    const current=modeValues(info);
    if(current.length&&current.every(v=>v==='default'))return;
    const setting=this.setting={sessionId,values:[]};
    try{
      const result=await this.request('session/set_mode',{sessionId,modeId:'default'});
      if(result.sessionId!=null&&result.sessionId!==sessionId)throw new ThreadError('unavailable');
      const values=[...setting.values,...modeValues(result)];
      if(!values.length||values.some(v=>v!=='default'))throw new ThreadError('unavailable');
    }finally{this.setting=null;}
  }
  async sendPrompt({sessionId,text,onApproval,onPermissionIssue,timeoutMs}){
    const done=deferred();
    done.promise.catch(()=>{});
    this.preparedSession=null;
    const turn=this.turn={sessionId,parts:[],hidden:new Set(),messageId:null,onApproval,onPermissionIssue,promptId:null,done};
    if(this.failure){this.turn=null;throw this.failure;}
    const promptId=++this.sequence;
    turn.promptId=promptId;
    const timer=setTimeout(()=>this.cancel(new ThreadError('unavailable')),timeoutMs);
    this.pending.set(promptId,{method:'session/prompt',resolve:()=>{},reject:()=>{}});
    this.send({id:promptId,method:'session/prompt',params:{sessionId,prompt:[{type:'text',text}]}});
    try{
      const answer=await done.promise;
      if(answer.stopReason!=='end_turn'||(answer.sessionId!=null&&answer.sessionId!==sessionId))
        throw new ThreadError('unavailable');
      const publicText=turn.parts.filter(part=>!turn.hidden.has(part.key)).map(part=>part.text).join('');
      const turnId=createHash('sha256').update(JSON.stringify([sessionId,turn.messageId??'',publicText])).digest('hex').slice(0,32);
      return {threadId:sessionId,turnId,text:clean(publicText,6000)||'请在 Mac 上查看这条回复。'};
    }finally{
      clearTimeout(timer);
      this.pending.delete(promptId);
      if(this.turn===turn)this.turn=null;
      this.calls.clear();
    }
  }
  async close(){
    if(this.closing)return this.exited;
    this.closing=true;
    this.cancel();
    this.child.stdin.end();
    const killGroup=sig=>{
      if(this.child.pid>0){
        try{process.kill(-this.child.pid,sig);}catch{try{this.child.kill(sig);}catch{}}
      }
    };
    const term=setTimeout(()=>killGroup('SIGTERM'),1000);
    const kill=setTimeout(()=>{
      killGroup('SIGKILL');
      this.child.stdin.destroy();
      this.child.stdout.destroy();
    },3000);
    try{await this.exited;}
    finally{clearTimeout(term);clearTimeout(kill);}
  }
}

function checkTarget(info,lastTurnId){
  if(info.status==='busy')throw new ThreadError('busy');
  if(info.lastTurnId!==lastTurnId)throw new ThreadError('stale');
  if(info.status!=='idle')throw new ThreadError('unavailable');
}

export class AntigravityAssistantThreads {
  #active=new Map();
  #ownSessions;
  #geminiDir;
  #spawnAutomatic;
  constructor({bin,ownSessions,geminiDir,spawnAutomatic}){
    this.bin=bin;
    this.#ownSessions=ownSessions;
    this.#geminiDir=geminiDir;
    this.#spawnAutomatic=spawnAutomatic;
  }
  async close(){
    const pending=[...this.#active.values()];
    for(const c of this.#active.keys())c.abort();
    await Promise.allSettled(pending);
  }
  #spawnPeer(cwd,automatic){
    if(automatic){
      const scratch=mkdtempSync(join(realpathSync(tmpdir()),'agentlink-agy-reply-'));
      const original=lstatSync(scratch,{bigint:true});
      const cleanup=()=>{
        try{
          const current=lstatSync(scratch,{bigint:true});
          if(current.isDirectory()&&current.dev===original.dev&&current.ino===original.ino)
            rmSync(scratch,{recursive:true,force:true});
        }catch{}
      };
      try{
        const launch=this.#spawnAutomatic
          ?this.#spawnAutomatic({bin:this.bin,cwd,scratch,geminiDir:this.#geminiDir})
          :readonlyReplyLaunch({bin:this.bin,cwd,scratch,geminiDir:this.#geminiDir});
        const child=spawn(launch.file,launch.args,launch.options);
        return {peer:new AcpPeer(child,cwd,{readOnly:true}),cleanup};
      }catch(e){
        cleanup();
        throw e;
      }
    }
    const args=['acp','--sandbox','--disable-telemetry'];
    if(this.#geminiDir)args.push('--gemini-dir='+this.#geminiDir);
    const child=spawn(this.bin,args,{cwd,env:environment(),stdio:['pipe','pipe','ignore'],detached:true});
    return {peer:new AcpPeer(child,cwd,{readOnly:false}),cleanup:()=>{}};
  }
  async #using(cwd,signal,fn,{writing=false,automatic=false}={}){
    const stop=new AbortController();
    const timeout=AbortSignal.timeout(automatic?120000:writing?4*3600000:60000);
    const cancel=AbortSignal.any([stop.signal,timeout,...(signal?[signal]:[])]);
    let finish,peer,cleanup=()=>{},submitted=false;
    this.#active.set(stop,new Promise(resolve=>{finish=resolve}));
    const onAbort=()=>{peer?.cancel(new ThreadError('aborted'));};
    cancel.addEventListener('abort',onAbort,{once:true});
    try{
      cancel.throwIfAborted();
      if(!isAbsolute(this.bin)||!allowedPath(cwd)||await realpath(cwd)!==cwd)throw new ThreadError('unavailable');
      ({peer,cleanup}=this.#spawnPeer(cwd,!writing||automatic));
      await peer.init();
      cancel.throwIfAborted();
      const mark=()=>{submitted=true;};
      return await fn(peer,cancel,mark);
    }catch(error){
      if(submitted)throw new ThreadError('uncertain');
      if(stop.signal.aborted||signal?.aborted)throw new ThreadError('aborted');
      if(error instanceof ThreadError)throw error;
      throw new ThreadError('unavailable');
    }finally{
      cancel.removeEventListener('abort',onAbort);
      try{await peer?.close();}finally{
        cleanup();
        this.#active.delete(stop);
        finish();
      }
    }
  }
  async scan({projects,signal,limit=100,cursor}){
    if(signal?.aborted)throw new ThreadError('aborted');
    const paths=projects.map(p=>typeof p==='string'?p:p?.cwd).filter(allowedPath);
    const roots=[...new Set((await Promise.all(paths.map(async cwd=>{
      try{if(await realpath(cwd)===cwd&&(await stat(cwd)).isDirectory())return cwd;}catch{}
    }))).filter(Boolean))];
    if(!roots.length)return {rows:[],nextCursor:null};
    const pageSize=Number.isSafeInteger(limit)?Math.min(100,Math.max(1,limit)):100;
    const offset=typeof cursor==='string'&&/^offset:(\d+)$/.test(cursor)?Number(cursor.slice(7)):0;
    if(cursor!=null&&!/^offset:\d+$/.test(cursor))return {rows:[],nextCursor:null};
    return this.#using(roots[0],signal,async peer=>{
      const all=new Map(),ambiguous=new Set();
      for(const root of roots){
        const items=await peer.listFor(root,this.#ownSessions,Math.max(pageSize+offset+1,100));
        for(const item of items){
          if(ambiguous.has(item.id))continue;
          if(all.has(item.id)){
            all.delete(item.id);
            ambiguous.add(item.id);
          }else all.set(item.id,item);
        }
      }
      const sorted=[...all.values()].sort((a,b)=>b.updatedAt-a.updatedAt);
      const slice=sorted.slice(offset,offset+pageSize);
      const nextCursor=offset+slice.length<sorted.length?'offset:'+(offset+slice.length):null;
      return {rows:slice,nextCursor};
    });
  }
  async list({cwd,signal,limit=20}){
    return (await this.scan({projects:[cwd],signal,limit})).rows;
  }
  async read({cwd,threadId,signal}){
    if(!idOK(threadId)||this.#ownSessions?.has(threadId))throw new ThreadError('unavailable');
    return this.#using(cwd,signal,async peer=>{
      const listed=await peer.listFor(cwd,this.#ownSessions,500);
      const match=listed.find(x=>x.id===threadId);
      if(!match)throw new ThreadError('unavailable');
      if(match.status==='busy')return {...match,lastTurnId:null,turns:[]};
      const replayed=await peer.loadReplay(cwd,threadId,match.updatedAt);
      if(this.#ownSessions?.has(threadId))throw new ThreadError('unavailable');
      return {
        id:match.id,cwd:match.cwd,title:match.title,updatedAt:match.updatedAt,
        lastTurnId:replayed.lastTurnId,completedAt:match.updatedAt,
        status:replayed.status,turns:replayed.turns,
      };
    });
  }
  async reply({cwd,threadId,lastTurnId,text,signal,automatic=false,onApproval,onPermissionIssue}){
    if(!idOK(threadId)||!idOK(lastTurnId)||this.#ownSessions?.has(threadId))throw new ThreadError('unavailable');
    return this.#using(cwd,signal,async(peer,cancel,submitted)=>{
      const root=await stat(cwd,{bigint:true});
      const listed=await peer.listFor(cwd,this.#ownSessions,500);
      const match=listed.find(x=>x.id===threadId);
      if(!match)throw new ThreadError('unavailable');
      if(match.status==='busy')throw new ThreadError('busy');
      // Recheck the original session on the process used for the prompt.
      // ACP does not provide an exclusive cross-process writer lock.
      const replayed=await peer.loadReplay(cwd,threadId,match.updatedAt);
      checkTarget(replayed,lastTurnId);
      cancel.throwIfAborted();
      // Never use Auto mode for assistant replies (neither automatic nor explicit).
      await peer.ensureDefaultMode(threadId,replayed.info);
      const current=await stat(cwd,{bigint:true});
      if(await realpath(cwd)!==cwd||current.dev!==root.dev||current.ino!==root.ino)throw new ThreadError('unavailable');
      cancel.throwIfAborted();
      if(peer.failure)throw peer.failure;
      if(this.#ownSessions?.has(threadId))throw new ThreadError('unavailable');
      submitted();
      return await peer.sendPrompt({
        sessionId:threadId,text,
        onApproval:automatic?undefined:onApproval,
        onPermissionIssue:automatic?undefined:onPermissionIssue,
        timeoutMs:automatic?115000:4*3600000,
      });
    },{writing:true,automatic});
  }
}
