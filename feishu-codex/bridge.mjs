import {AsyncResource} from 'node:async_hooks';
import {setTimeout as delay} from 'node:timers/promises';
import {createHash,randomBytes} from 'node:crypto';
import {lstatSync,realpathSync,readFileSync,statSync,writeFileSync,renameSync} from 'node:fs';
import {fileIntent,publicPart,prepareDelivery,snapshotBytes,verifyDelivery} from './delivery.mjs';
import {Inbox} from './inbox.mjs';
import {assistantCue,hasAssistantCue,beforeAssistantCue,requestsLookup} from './assistant-cue.mjs';
import {taskProgress} from './progress.mjs';
import {taskFeedback,wechatAssistant} from './feedback.mjs';
import {assistantFeedback,cleanFeedback} from './lark-assistant.mjs';
import {answerStream,testStream} from './lark-stream.mjs';
import {welcomeText,engineSwitchedText,helpMenu,helpText} from './welcome-help.mjs';
import {searchSessions} from './session-search.mjs';
import {LarkPanels,browse,dashboard,deliver,trackTurn,shortcutsByLabel,searchView} from './lark-chat.mjs';
import {isAbsolute} from 'node:path';
import {idString as wechatMessageId} from './wechat.mjs';

export const agentErrors=new Set([
  'codex_not_enabled','codex_auth_required','codex_limit','codex_access_denied','codex_permission_unsupported','codex_policy_mismatch',
  'agy_permission_scope','agy_permission_unsupported','agy_permission_denied','agy_permission_timeout',
  'agy_approval_undelivered','agy_permission_changed','agy_empty_reply',
  'agy_auth_required','agy_attachment_unavailable','file_blocked','file_changed'
]);
// Never forward the raw RPC exception, local path or model response to chat or the event log.
export const assistantFailures=Object.freeze({
  'assistant-settings-failed':'暂时无法核对助理分工。请在 Mac 上检查两个微信的助理设置，再发 /分工 查看。',
  'assistant-scan-failed':'暂时读不到会话列表。可在 Mac 上检查智能体连接，再发 /助理 会话。',
  'assistant-model-failed':'私人助理未能完成会话分析。可发 /助理 会话 查看编号，普通聊天仍可直接发送。',
  'assistant-read-failed':'暂时读不到目标会话。请在 Mac 上核对原会话，或发 /助理 会话 查看最新编号。',
  'assistant-transfer-failed':'未能确认这次转达或交接的结果。请先核对原会话和 /待办，避免重复操作。',
  'assistant-check-failed':'私人助理未能完成核对。请查看原会话或发 /待办，避免重复操作。'
});
const assistantFailureCode=err=>typeof err?.code==='string'&&Object.hasOwn(assistantFailures,err.code)
  ?err.code:'assistant-check-failed';
const approvalLabels={delegate:'会话回复确认',assignment:'项目分工确认',command:'命令审批',edit:'文件修改审批',read:'文件读取审批',search:'文件搜索审批',demo:'模拟审批'};
const engineNames={codex:'Codex',antigravity:'Antigravity'};
const channelNames={feishu:'飞书',wechat:'微信'};
const reviewEvents={active:'review_active',manual:'review_manual',approved:'review_approved',
  denied:'review_denied',timedOut:'review_timed_out',aborted:'review_aborted'};
const suspect=/(?:-----BEGIN [\w ]*PRIVATE KEY-----|\b(?:sk-[\w-]{20,}|gh[pousr]_[\w]{20,}|AKIA[A-Z0-9]{16}|AIza[\w-]{32,}|ya29\.[\w.-]{16,}|eyJ[\w-]{18,}\.[\w-]{8,}\.)|(?:secret|password|passphrase|passwd|(?:auth|session)?[_-]?token|session[_-]?id|set-cookie|api[-_]?key|(?:access|refresh|id|bot|context)[-_]?token|authorization|cookie|appsecret|client_secret|private_key)\s*["']?\s*[:=]\s*\S|bearer\s+\S{8,}|https?:\/\/[^\s/]+:[^\s/]+@|\.lark-cli|\.codex\/auth\.json|\.gemini\/(?:[^\s/]+\/)?(?:oauth|credentials|auth\.json|tokens?\.json)|\bsecurity\s+(?:find|dump)-|\bvault\s+read\b)/i;
const hidden=/[\x00-\x08\x0b-\x1f\x7f-\x9f\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/;
export const safeText=s=>suspect.test(s)?'内容可能包含凭据，已暂停转发。请在 Mac 上查看。':s;
const visibleReply=s=>safeText(String(s)).replace(/<oai-mem-citation>[\s\S]*?<\/oai-mem-citation>/g,'').trim();
const resultLifetime=30*60*1000;
function feedbackText(raw){
  if(typeof raw!=='string'||raw.length>4096||/AL(?:FILE|ASSIST):/i.test(raw)||suspect.test(raw))return;
  const text=visibleReply(raw);
  if(!text||hidden.test(text)||Array.from(text).length>800||
     /(?:批准|拒绝|approve|deny)\s+[0-9a-f]{8}\b|审批\s*·\s*等待确认|<\/?(?:oai-mem-citation|tool_call|think|analysis)\b|(?:^|\n)\s*(?:\x60{3}|~~~)|\/Users\/[^\s/]+\//i.test(text)||
     /^(?:收到[，,。\s]*)?(?:正在处理|处理中|正在执行)[.。…!！\s]*$/.test(text))return;
  return text;
}
const short=s=>safeText(s.replace(/\s+/g,' ')).slice(0,48);
const tag=s=>createHash('sha256').update(s).digest('hex').slice(0,32);
const plain=content=>({tag:'plain_text',content});
function approvalCard(p,detail,state='pending'){
  const title=approvalLabels[p.kind];
  const [status,template]=({
    pending:['等待确认','blue'],approved:[p.turnOnly?'已允许本轮读取':'已批准一次','green'],denied:['已拒绝','red'],
    expired:['已超时，自动拒绝','grey'],cancelled:['已取消','grey']
  })[state];
  const button=(decision,type,label)=>({tag:'button',text:plain(label),type,
    value:{fc:'approval-v1',nonce:p.nonce,decision}});
  const elements=[{tag:'div',text:plain(detail)}];
  if(state==='pending'){
    elements.push({tag:'action',actions:[button('approve','primary',p.turnOnly?'仅本轮允许':'批准一次'),button('deny','danger','拒绝')]});
    const note='仅本人可操作 · 5 分钟后自动拒绝'+(p.demo?'':'\n按钮不可用时可回复「批准 '+p.code+'」或「拒绝 '+p.code+'」');
    elements.push({tag:'note',elements:[plain(note)]});
  }else if(p.demo){
    elements.push({tag:'note',elements:[plain('模拟测试已结束，未执行任何操作。')]});
  }
  return {config:{wide_screen_mode:true,enable_forward:false,update_multi:true},
    header:{template,title:plain(title+' · '+status)},elements};
}
const commandMap={help:'帮助',status:'状态',new:'新建',stop:'停止',projects:'项目',use:'切换',sessions:'会话',resume:'继续',approve:'批准',deny:'拒绝',file:'文件',usage:'额度',model:'模型',effort:'思考'};
const resolveCommand=(word)=>Object.hasOwn(commandMap,word)?commandMap[word]:word;
export function storeState(path) {
  return {
    read:(missing=null)=>{
      const entry=lstatSync(path,{throwIfNoEntry:false});
      if(!entry)return missing;
      if(!entry.isFile())throw Error('invalid_state_file');
      return JSON.parse(readFileSync(path,'utf8'));
    },
    write:x=>{const t=path+'.'+randomBytes(6).toString('hex');writeFileSync(t,JSON.stringify(x),{mode:0o600,flag:'wx'});renameSync(t,path)}
  };
}

// Keep the original Feishu/Codex map intact for upgrades and rollbacks.
// Message deduplication and project selection remain shared across agents.
function threadsFor(state,channel,engine){
  if(channel==='feishu'&&engine==='codex')return state.threads??={};
  const channels=state.channelThreads??={};
  const bindings=channels[channel]??={};
  return bindings[engine]??={};
}

// Index only native Antigravity session IDs. Protected member histories
// are synthetic and live in a separate store that is never opened here.
export function markLinkedAntigravity(state,own){
  if(!state||!own)return;
  for(const [channel,group] of [['wechat','WechatAntigravity'],['feishu','FeishuAntigravity']]){
    for(const [cwd,id] of Object.entries(state.channelThreads?.[channel]?.antigravity??{})){
      const local=state.agentLinkGroups?.[memberGroup('private','antigravity')]?.[cwd];
      if(channel!=='wechat'||!Array.isArray(local)||!local.includes(id))own.mark(id);
    }
    for(const ids of Object.values(state.agentLinkGroups?.[group]??{})){
      if(Array.isArray(ids))for(const id of ids)own.mark(id);
    }
  }
}

// Version 1.11.1 only supported Codex for protected members. Keep that key.
function memberGroup(access,engine){
  if(access==='owner')return 'Wechat'+engineNames[engine];
  return engine==='codex'?'微信成员会话':'微信成员会话 · '+engineNames[engine];
}

// Run before resolving the selected thread. The other engine may not start
// again until much later, so move both of its indexes on the same save.
function relocateMemberState(state,{access,relocation:{from,to}}){
  if(state.current===from)state.current=to;
  function move(map){
    if(!map||!Object.hasOwn(map,from))return;
    if(!Object.hasOwn(map,to))map[to]=map[from];
    delete map[from];
  }
  for(const engine of Object.keys(engineNames)){
    move(state.channelThreads?.wechat?.[engine]);
    move(state.agentLinkGroups?.[memberGroup(access,engine)]);
  }
}

export class Bridge {
  #generation=0;
  #backgroundCheck;
  #turn;
  #lastResult;
  #expiry;
  #clearResult(){
    this.#generation++;
    clearTimeout(this.#expiry);
    this.#lastResult=this.#expiry=undefined;
  }
  #cacheResult(chatId,reply){
    // One sanitized text answer per live binding, never state, logs, approvals or files.
    this.#clearResult();
    this.#lastResult={chatId,cwd:this.project.cwd,id:this.id,reply,until:Date.now()+resultLifetime};
    this.#expiry=setTimeout(()=>this.#clearResult(),resultLifetime);
    this.#expiry.unref?.();
  }
  async #recall(chatId){
    const last=this.#lastResult;
    if(!last || Date.now()>=last.until || last.chatId!==chatId ||
       last.cwd!==this.project.cwd || last.id!==this.id)
      return this.say('当前对话没有可取回的答复。只保留最近 30 分钟内的上一条答复，切换对话或重启服务后会清空。');
    try{await this.say(last.reply,true);this.log('result_recalled')}
    catch{this.log('send_error')}
  }
  constructor({owner,projects,store,engine,agent,channel='feishu',lark,transport=lark,
    botId,boundAt,acquire,reviewStore,member,assistant,ownSessions,modeAt,inboxBase,groupMs,progressOptions,feedbackOptions,log=()=>{},changed=()=>{},timeout=300000,progressDelay}) {
    const wechat=channel==='wechat';
    const identityOK=wechat?(
      /^[\w.+-]{1,256}@im\.wechat$/.test(owner)&&/^[\w.+-]{1,256}@im\.bot$/.test(botId)&&
      Number.isSafeInteger(boundAt)&&boundAt>0
    ):channel==='feishu'&&/^ou_[\w-]+$/.test(owner);
    if(!identityOK||!projects.length||typeof engine!=='string'||!Object.hasOwn(engineNames,engine)||
       (member&&(!wechat||member.engine!==engine))||
       !agent||!transport)throw Error('bad setup');
    Object.assign(this,{owner,projects,store,engine,agent,channel,transport,boundAt,acquire,log,changed,timeout,progressDelay:progressDelay??5000});
    this.member=member;
    if(assistant&&assistant.engine===engine&&(!member||
       (wechat&&engine==='codex'&&member.access==='owner'&&assistant.assignments?.secondary===true)))this.assistant=assistant;
    if(ownSessions&&engine==='antigravity'&&(!member||member.access==='owner')){
      this.ownSessions=ownSessions;
      agent.setSessionRegistry?.(ownSessions);
    }
    this.modeAt=Number.isSafeInteger(modeAt)?modeAt:0;
    if(member)this.boundAt=Math.max(boundAt,member.since);
    this.protectedMember=!!member && member.access!=='owner';
    const previousState=store.read();
    // Preserve the exclusion before a new scope discards old bindings.
    markLinkedAntigravity(previousState,ownSessions);
    const scope=wechat?member?.scope??tag(JSON.stringify([owner,botId,boundAt])):undefined;
    this.autoReview=false;
    // Local tool review is independent from other-thread delegation.
    if((wechat||engine==='antigravity')&&reviewStore&&!this.protectedMember){
      this.reviewStore=reviewStore;
      // Preserve the original Codex preference format. Even a copied preference
      // file cannot opt another binding, channel or engine into automatic review.
      this.reviewScope=engine==='codex'?scope:tag(JSON.stringify([wechat?scope:['feishu',owner],engine]));
      try{
        const missing=Symbol();
        const pref=reviewStore.read(missing);
        if(pref===missing)this.autoReview=engine==='antigravity';
        else if(pref?.scope===this.reviewScope&&typeof pref.enabled==='boolean')this.autoReview=pref.enabled;
        else log('review_unreadable');
      }catch{log('review_unreadable')}
    }
    // A member's runtime directory is unique to one binding. Keep its replay
    // filter across permission changes, never the old context or project.
    const seen=member&&Array.isArray(previousState?.seen)?previousState.seen.slice(-1000):[];
    this.s=previousState && previousState.scope===scope ? previousState : {idx:0,threads:{},seen,scope};
    if(member?.relocation&&this.s===previousState)relocateMemberState(this.s,member);
    this.threads=threadsFor(this.s,channel,engine);
    // A selected member thread is valid only if it was also linked to this
    // engine's group in this exact workspace. Don't import orphaned IDs.
    if(member)for(const [cwd,id] of Object.entries(this.threads)){
      if(!this.#linked(cwd).includes(id))delete this.threads[cwd];
    }
    const previous=this.s.current;
    const index=projects.findIndex(p=>p.cwd===previous);
    this.s.idx=index<0?0:index;
    this.s.current=projects[this.s.idx].cwd;
    if(!member&&engine==='antigravity'&&this.id)this.remember(this.id);
    if(previous && index<0)this.s.projectReset=true;
    this.save();
    if(wechat){
      this.progressOptions=progressOptions;
      this.feedbackOptions=feedbackOptions;
      this.inbox=new Inbox({base:inboxBase,transport,suspect,groupMs,log,requireLocalQuote:!!member,protectedCodex:this.protectedMember&&engine==='codex',
        onBusyChange:()=>{if(!this.closed)this.changed()},
        scope:()=>JSON.stringify([scope,this.engine,this.project.cwd,this.id])});
    }else if(transport.panels===true){
      this.panels=new LarkPanels(transport,log);
      this.larkProgressDelay=progressDelay;
      this.progressOptions=progressOptions;
      this.feedbackOptions=feedbackOptions;
      this.inbox=new Inbox({base:inboxBase,channel,transport,suspect,groupMs,log,
        scope:()=>JSON.stringify([owner,this.engine,this.project.cwd,this.id])});
    }
    this.chain=Promise.resolve();
    this.routing=0;
  }
  get project(){return this.projects[this.s.idx]}
  get id(){return this.threads[this.project.cwd]}
  get engineName(){return engineNames[this.engine]}
  get antigravityReview(){
    if(this.engine!=='antigravity'||this.protectedMember)return;
    return this.autoReview?(this.lastReview??'preferred'):'manual';
  }
  get reviewLabel(){
    const label=this.localReviewLabel;
    return this.assistant?'私人助理 · '+this.assistant.modeLabel+' · '+label:label;
  }
  get localReviewLabel(){
    if(this.protectedMember)return this.member.access==='private'?'仅专属工作区 · 受保护':'已开放全部工作区 · 受保护，仅限当前目录';
    if(this.engine==='antigravity'){
      const prefix=this.member?'主账号权限 · ':'';
      return prefix+({
        preferred:'优先使用 Auto，待下一轮确认',
        active:'最近一轮使用 Auto，必要时请你确认',
        manual:'Auto 已关闭，使用默认审批',
        fallback:'Auto 不可用，最近一轮使用默认审批',
      })[this.antigravityReview];
    }
    if(this.channel!=='wechat')return '按需审批';
    const prefix=this.member?'主账号权限 · ':'';
    if(!this.autoReview)return prefix+'按需人工审批';
    return prefix+(this.manualFallback?'本轮转人工审批':'自动审批已开启，必要时请你确认');
  }
  get sectionName(){return this.protectedMember?'微信成员会话 · '+this.engineName:(this.channel==='wechat'?'Wechat':'Feishu')+this.engineName}
  get #groupKey(){return this.member?memberGroup(this.member.access,this.engine):this.sectionName}
  #linked(cwd){
    const ids=this.s.agentLinkGroups?.[this.#groupKey]?.[cwd];
    return Array.isArray(ids)?ids.filter(id=>typeof id==='string'&&id):[];
  }
  remember(id){
    const cwd=this.project.cwd;
    this.member?.check(cwd);
    this.ownSessions?.mark(id);
    const previous=this.threads[cwd];
    const oldGroups=this.s.agentLinkGroups;
    this.threads[cwd]=id;
    if(this.engine==='antigravity'||this.member){
      // Restrict member listings to this binding. ACP has no sidebar section
      // API, so keep linked IDs here and ask the active agent for titles.
      const group=oldGroups?.[this.#groupKey]??{};
      const list=[id,...this.#linked(cwd).filter(x=>x!==id)].slice(0,100);
      this.s.agentLinkGroups={...oldGroups,[this.#groupKey]:{...group,[cwd]:list}};
    }
    try{this.save();}
    catch(error){
      if(previous==null)delete this.threads[cwd];else this.threads[cwd]=previous;
      this.s.agentLinkGroups=oldGroups;
      throw error;
    }
  }
  welcomeText(){return welcomeText(this)}
  engineSwitchedText(){return engineSwitchedText(this)}
  get routeName(){return 'AgentLink · '+channelNames[this.channel]+' → '+this.engineName}
  get activity(){
    if(this.uploading)return 'uploading';
    if(this.closed||this.running?.signal.aborted)return 'stopping';
    if(this.pending)return 'approval';
    if(this.running&&this.retrying)return 'retrying';
    return this.running?'running':'idle';
  }
  cancel(){
    if(this.uploading)return 'uploading';
    const receiving=this.inbox?.busy;
    this.inbox?.cancel();
    if(!this.pending&&!this.running)return receiving?'receiving':'idle';
    const kind=this.running?'turn':'approval';
    if(this.follow)this.follow.queue.length=0;
    this.pending?.finish(false,'cancelled');
    this.running?.abort();
    this.log('stop_requested');
    return kind;
  }
  save(){this.store.write(this.s)}
  // A chat command can still be waiting for e.g. a session list while the
  // agent itself is idle. A local selection must never overtake that command.
  get projectBusy(){return this.routing>0||this.activity!=='idle'||!!this.inbox?.busy}
  selectProject(index){
    return !this.projectBusy&&this.#setProject(index);
  }
  #setProject(index){
    if(!Number.isSafeInteger(index)||index<0||index>=this.projects.length)return false;
    const cwd=this.projects[index]?.cwd;
    if(typeof cwd!=='string'||!isAbsolute(cwd))return false;
    const next={...this.s,idx:index,current:cwd};
    delete next.projectReset;
    try{
      this.member?.check(cwd);
      if(realpathSync(cwd)!==cwd||!statSync(cwd).isDirectory())return false;
      this.store.write(next);
    }catch{return false}
    if(this.project.cwd!==cwd)this.#clearResult();
    this.s=next;
    this.menu=null;
    return true;
  }
  async say(s,archive=false,runId,replyTo){
    const text=visibleReply(s);
    if(!text)throw Error('empty reply');
    if(this.panels&&archive){
      await deliver(this.transport,text,replyTo,(id,part)=>this.inbox.remember([{id,text:part}]));
      this.log('reply_sent');
      return;
    }
    const chars=Array.from(text);
    for(let i=0;i<chars.length;i+=2500){
      if(this.closed)return;
      const part=chars.slice(i,i+2500).join('');
      const receipt=await this.transport.send(part,runId);
      if(this.closed)return;
      if(archive&&receipt?.messageId)this.inbox?.remember([{id:receipt.messageId,text:part}]);
    }
    this.log('reply_sent');
  }
  receive(m){
    if(m?.kind==='approval')return this.receiveDecision(m);
    if(m?.kind==='panel'){
      if(!this.panels||this.closed||m.senderId!==this.owner)return;
      return this.#enqueue(()=>this.#click(m));
    }
    if(!m||m.senderId!==this.owner||!Number.isSafeInteger(m.createTime)||
       Date.now()-m.createTime>180000||m.createTime>Date.now()+30000||m.createTime<this.modeAt)return;
    const wechat=this.channel==='wechat';
    if(wechat){
      if(m.chatId!==this.owner||m.createTime<this.boundAt||typeof m.text!=='string'||
         (m.kind!=null&&!['text','quotedApproval','input'].includes(m.kind))||
         typeof m.messageId!=='string'||!/^[^\s\x00-\x1f]{1,512}$/.test(m.messageId))return;
    }else{
      if(m.chatType!=='p2p'||m.senderType!=='user'||!/^oc_[\w-]+$/.test(m.chatId)||
          !/^om_[\w-]+$/.test(m.messageId)||typeof m.content!=='string')return;
      if(m.kind==='attachment'){
        if(!this.panels||!['image','file'].includes(m.rawContentType)||m.media?.type!==m.rawContentType)return;
      }else if(m.kind==='unsupported'){if(!this.panels)return}
      else if(m.kind!=null||!(m.rawContentType==='text'||this.panels&&m.rawContentType==='post'))return;
    }
    const text=(wechat?m.text:m.content).trim(), key=tag(m.messageId);
    if((!text&&!(wechat?m.kind==='input'&&m.media?.length:m.kind))||this.s.seen.includes(key)||this.closed)return;
    this.s.seen.push(key);this.s.seen=this.s.seen.slice(-1000);this.save();
    if(this.panels){
      if(m.kind==='unsupported')return this.#enqueue(()=>this.say('这条消息的格式暂不支持，未执行。请单独发送文字、截图或文件。'));
      const rich=m.rawContentType==='post'||m.parentId!=null||m.kind==='attachment';
      if(rich&&(shortcutsByLabel.has(text)||/^(?:\/|批准|拒绝|approve|deny)/i.test(text)||['帮助','状态','停止','项目','会话'].includes(text)))
        return this.#enqueue(()=>this.say('指令或审批请单独发送纯文字。引用和富文本不会触发操作。'));
      const cmd=rich?text:shortcutsByLabel.get(text)??text;
      return this.route(cmd,m.chatId,m.createTime,undefined,{messageId:m.messageId,text:cmd,
        kind:rich?'input':'text',media:m.media?[m.media]:[],ref:m.parentId!=null?{parentId:m.parentId}:undefined});
    }
    // Even a malformed or stale quote must never fall through to a prompt or command.
    const quote=wechat&&m.kind==='quotedApproval' ? {id:wechatMessageId(m.replyToId)} : undefined;
    return this.route(text,m.chatId,m.createTime,quote,wechat?m:null);
  }
  route(text,chatId,createdAt=Date.now(),quote,message){
    this.log('owner_message');
    this.ownerChatId=chatId;
    return this.#enqueue(()=>{
      if(this.closed)return;
      const control=/^\/|^(批准|拒绝|approve|deny)(?:\s|$)|^(帮助|状态|停止|项目|会话)$/i.test(text);
      if(message&&(message.kind==='input'||(this.inbox.busy&&!control&&!quote))){
        const inline=this.engine==='antigravity';
        if(this.engine!=='codex'&&message.media?.some(x=>
           !(inline&&[2,3,4,'image','file'].includes(x.type))&&
           !(x.type===3&&typeof x.voice_item?.text==='string'&&x.voice_item.text.trim())))
          return this.say('当前连接正常。Antigravity 支持隔离分析 UTF-8 文本（TXT、MD、CSV、JSON、LOG，合计最多 64 KiB）、图片（PNG、JPG、GIF、WebP）、PDF 及微信语音。其他格式请改用 Codex 或让我直接查找工作区文件。');
        // Downloads run outside the control queue. Approval and stop must stay responsive.
        return this.inbox.push(message,(prepared,signal)=>this.#enqueue(()=>{
          if(!this.closed&&!signal.aborted){
            if(this.engine!=='codex'&&prepared.attachments?.length&&(!inline||
               prepared.attachments.some(a=>!['text','image','pdf','audio'].includes(a.kind))))return this.say('引用包含附件，请改用 Codex 或单独粘贴文字。');
            return this.#dispatch(prepared.text,chatId,createdAt,undefined,{...prepared,indirect:true});
          }
        }),msg=>this.say(msg),{inline});
      }
      if(message&&this.inbox.busy&&/^\/(?:切换|use|新建|new|继续|resume|分支|文件|file|测试审批|自动审批|清理附件)(?:\s|$)/i.test(text))
        return this.say('正在接收附件，请稍后再操作。发 /停止 可取消接收。');
      const records=message&&!control?[{id:message.messageId,text}]:[];
      return this.#dispatch(text,chatId,createdAt,quote,{records,replyTo:this.panels?message?.messageId:undefined});
    });
  }
  #enqueue(fn){
    this.routing++;
    this.chain=this.chain.then(fn)
      .catch(()=>{this.log('route_error');return this.say('这一步没有完成，请发 /状态 查看。').catch(()=>this.log('send_error'))})
      .finally(()=>{this.routing--;if(!this.projectBusy)this.changed()});
    return this.chain;
  }
  receiveDecision(m){
    const p=this.pending,now=Date.now();
    // Only a callback from the original card, in the bound owner's own chat, can approve.
    if(this.channel!=='feishu'||this.closed||!p||!p.messageId||m.senderId!==this.owner||m.chatId!==p.chatId||
       m.messageId!==p.messageId||m.nonce!==p.nonce||!['approve','deny'].includes(m.decision)||
       !Number.isSafeInteger(m.createTime)||m.createTime<p.started-30000||m.createTime>now+30000||
       now>=p.until||m.createTime>p.until||typeof m.eventId!=='string'||!m.eventId)return false;
    p.finish(m.decision==='approve');
    return true;
  }
  async #panel(chatId,view,fallback,id,extra={}){
    const context={generation:this.#generation,token:this.#turn,pending:this.pending?.nonce,...extra};
    if(await this.panels.show(chatId,view,context,id))this.log(id?'panel_updated':'panel_sent');
    else if(!this.closed)return this.say(fallback);
  }
  #browse(chatId,list,page,id){
    const view=browse({...list,page,name:this.project.name,clip:short,
      current:list.projects?this.s.idx+1:this.id});
    return this.#panel(chatId,view,list.fallback,id,{list,until:list.until});
  }
  async #click(m){
    if(this.closed)return;
    const context=this.panels.take(m);
    if(!context)return;
    const {messageId,chatId,action}=m;
    const stale=()=>this.say('这张卡片已失效，未执行操作。发 /状态 查看当前任务。');
    if(context.expired)return stale();
    if(action==='stop'){
      if((!context.token||context.token!==this.#turn)&&
         (!context.pending||context.pending!==this.pending?.nonce))return stale();
      const result=this.cancel();
      if(!['turn','approval'].includes(result))return stale();
      if(context.generation!=null)return this.#panel(chatId,{title:'已请求停止',subtitle:'正在结束本轮任务。',tone:'grey'},
        '已发出中断请求。',messageId);
      return;
    }
    const input={panelId:messageId};
    if(action==='query'){
      if(context.generation!==this.#generation||this.activity!=='idle'||this.inbox.busy||
         (context.list&&context.list.menu!==this.menu))return stale();
      if(typeof m.query!=='string'||!m.query.trim())return;
      return this.#dispatch(context.list?.sectionOnly?'/分区':'/搜索',chatId,m.createTime,undefined,
        {...input,searchTerm:m.query.trim()});
    }
    const command=({search:'/搜索',status:'/状态',help:'/菜单',projects:'/项目',sessions:'/会话',section:'/分区',commands:'/指令',
                    new:'/新建',result:'/结果'})[action];
    if(action==='commands'||(action==='result'&&context.generation===this.#generation&&this.activity==='idle')){
      await this.#dispatch(command,chatId,m.createTime);
      return this.#dispatch('/状态',chatId,Date.now(),undefined,input);
    }
    if(command&&action!=='new'&&action!=='result')return this.#dispatch(command,chatId,m.createTime,undefined,input);
    if(context.generation!==this.#generation||this.activity!=='idle'||this.inbox.busy)return stale();
    if(command)return this.#dispatch(command,chatId,m.createTime,undefined,input);
    const list=context.list;
    if(!list||Date.now()>=list.until||(!list.projects&&list.menu!==this.menu))return stale();
    const [name,num]=action.split(':');
    if(name==='page')return this.#browse(chatId,list,Number(num),messageId);
    if(name==='pick')return this.#dispatch((list.projects?'/切换 ':'/继续 ')+num,chatId,m.createTime,undefined,input);
  }
  #confirmation(chatId,input,title,text){
    if(!input.panelId)return this.say(text);
    return this.#panel(chatId,{title,subtitle:safeText(text),tone:'green',
      actions:[{action:'status',label:'查看状态'},{action:'sessions',label:'最近会话'}]},text,input.panelId);
  }
  async #dispatch(text,chatId,createdAt,quote,input={}) {
    if(this.closed)return;
    if(this.inbox&&Date.now()-createdAt>180000){
      if(input.attachments)return this.say('附件处理时间过长，本批没有执行。请重新发送。');
      return;
    }
    const decision=this.channel==='wechat'&&['批准','拒绝'].includes(text);
    if(quote&&!decision)return;
    if(decision){
      const p=this.pending;
      if(!p||p.chatId!==chatId||createdAt<p.started-30000||createdAt>p.until||Date.now()>=p.until)
        return this.say('审批已结束或已过期，没有执行这条回复。');
      if(!p.delivered)return this.say('审批消息还在发送中，请收到后核对操作再回复。');
      if(!quote||!p.messageId||!quote.id||quote.id!==p.messageId){
        const [event,reason]=!quote?['missing','这条回复没有附带引用信息']:
          !p.messageId?['no_receipt','微信没有返回原审批消息的编号']:
          !quote.id?['invalid','无法核对这条引用的消息编号']:
          ['mismatch','引用的不是当前审批消息'];
        this.log('wechat_quote_'+event);
        return this.say(reason+'，审批仍在等待。请核对当前审批消息，直接复制末尾以「'+text+'」开头的整行发送，无需引用。');
      }
      this.log('wechat_quote_matched');
      p.finish(text==='批准');
      return;
    }
    const words=text.match(/^\/([^\s]+)(?:\s+([\s\S]+))?$/);
    const cmd=input.attachments?'':words?resolveCommand(words[1].toLowerCase()):['帮助','状态','停止','项目','会话'].includes(text)?text:'';
    // Text from a form is always a search term. It never enters command parsing.
    const arg=input.searchTerm??words?.[2]?.trim()??'';
    if(this.s.projectReset){
      const navigate=['状态','帮助','项目','切换'].includes(cmd);
      await this.say('上次选择的项目已从清单移除，已切回默认工作区「'+this.project.name+'」。'+
        (navigate?'':'本条请求未执行。请确认项目后重新发送，或发 /项目 选择工作区。'));
      delete this.s.projectReset;
      this.save();
      if(!navigate)return;
    }
    const match=/^\/?(批准|拒绝|approve|deny)\s+([0-9a-f]{8})$/i.exec(text);
    if(match){
      const p=this.pending;
      if(!p||!p.delivered||(p.demo&&this.channel==='feishu')||p.chatId!==chatId||p.code!==match[2].toLowerCase()||
         createdAt<p.started-30000||createdAt>p.until||Date.now()>=p.until)return this.say('审批口令不匹配或已过期。');
      const yes=/^(批准|approve)$/i.test(match[1]);
      p.finish(yes);
      return;
    }
    if(/^(批准|拒绝|approve|deny)(?:\s|$)/i.test(text))return this.say(this.channel==='wechat'
      ?'请核对原审批消息，复制末尾带口令的一整行直接发送。'
      :'请附上本次审批口令。');
    if(this.panels&&['菜单','menu','帮助','start'].includes(cmd))
      return this.#panel(chatId,helpMenu(this),helpText(this),input.panelId);
    if(cmd==='帮助'||cmd==='start'||(cmd==='指令'&&this.panels))return this.say(helpText(this));
    if(cmd==='自动审批'&&this.assistant&&!this.reviewStore)return this.say('私人助理只代答普通问题。需要授权的工具会单独请你确认。');
    if(cmd==='自动审批'&&this.protectedMember)return this.say(this.reviewLabel+'。权限只能由 Mac 上的管理者更改。');
    if(cmd==='自动审批'&&this.reviewStore){
      if(!arg)return this.say(channelNames[this.channel]+' '+this.engineName+' · '+this.reviewLabel+'。\n'+
        (this.engine==='antigravity'?'当前偏好：'+(this.autoReview?'优先使用 Auto':'默认审批')+'；工作区外访问、高风险命令和发送本机文件仍需本人确认。\n':'')+
        (this.antigravityReview==='fallback'?'请在 Mac 上检查 Antigravity CLI 版本、账号权限和终端沙箱。\n':'')+
        '发 /自动审批 开启 或 /自动审批 关闭 可保存设置。');
      if(!['开启','关闭'].includes(arg))return this.say('请发 /自动审批 开启 或 /自动审批 关闭。');
      if(this.activity!=='idle')return this.say('当前任务的审批方式未变。请在任务结束后切换。');
      const enabled=arg==='开启';
      try{this.reviewStore.write({scope:this.reviewScope,enabled})}
      catch{return this.say('未能保存设置，审批方式未变。')}
      this.autoReview=enabled;
      this.lastReview=undefined;
      this.log(enabled?'review_enabled':'review_disabled');
      if(this.engine==='antigravity')return this.say('当前'+channelNames[this.channel]+'绑定的 Antigravity 已保存设置，重启后保留。'+
        (enabled?'下轮优先使用 Auto，可直接修改文件、执行安全命令。需要确认的操作仍会发给你。':'已关闭 Auto，使用默认审批。'));
      return this.say('当前微信绑定的 Codex 自动审批已'+arg+'，重启后保留。'+
        (enabled?'需要人工确认的命令仍会发给你。':'需要审批的命令会发给你确认。'));
    }
    if(this.channel==='wechat'&&(cmd==='反馈'||cmd==='进度')){
      if(arg&&!['自动','开启','关闭'].includes(arg))return this.say('请发 /'+cmd+' 自动 或 /'+cmd+' 关闭。');
      const notes=cmd==='反馈',key=notes?'taskFeedback':'toolProgress';
      if(arg){
        const next={...this.s,[key]:arg!=='关闭'};
        this.store.write(next);this.s=next;
        if(notes)this.feedback?.enable(next.taskFeedback);
        else if(!next.toolProgress)this.stopNative?.();
      }
      const feature=notes?'文字进展':'输入状态和长任务进度';
      return this.say('微信'+feature+(this.s[key]===false?'已关闭。发 /'+cmd+' 自动 可恢复。':
        '由助手按需选择。发 /'+cmd+' 关闭 可静音。'));
    }
    if(cmd==='流式'&&this.panels){
      if(arg&&!['开启','关闭'].includes(arg))return this.say('请发 /流式 开启 或 /流式 关闭。');
      if(arg){
        const next={...this.s,larkStream:arg==='开启'};
        this.store.write(next);this.s=next;
      }
      return this.say('飞书流式回复已'+(this.s.larkStream===false?'关闭':'开启')+'。从下次任务生效。进度卡片可用 /进度 单独设置。');
    }
    if(cmd==='进度'&&this.panels){
      if(arg&&!['自动','开启','关闭'].includes(arg))return this.say('请发 /进度 自动 或 /进度 关闭。');
      if(arg){
        const next={...this.s,larkProgress:arg!=='关闭'};
        this.store.write(next);this.s=next;
        if(this.engine==='codex'&&!next.larkProgress)this.stopNative?.();
      }
      return this.say(this.s.larkProgress===false?'飞书表情和进度卡已关闭。发 /进度 自动 可恢复。':
        '飞书反馈已设为自动。助手按需用表情确认，耗时操作才可能显示进度卡。发 /进度 关闭 可静音。');
    }
    if(cmd==='清理附件'&&this.inbox){
      if(this.activity!=='idle'||this.inbox.busy)return this.say('请等当前任务结束后再清理。');
      this.inbox.clear();
      return this.say('已清除当前'+channelNames[this.channel]+'绑定的临时附件和引用缓存。项目文件和对话历史未改动。');
    }
    if(cmd==='状态'){
      const fallback=this.routeName+(this.engine==='codex'||this.engine==='antigravity'||this.channel==='wechat'?' · '+this.reviewLabel:'')+'\n'+(this.protectedMember||this.engine==='antigravity'?'本机分组 ':'渠道分区 ')+this.sectionName+'\nMac 已连接 · '+this.project.name+'\n会话 '+(this.id?this.id.slice(-8):'新对话')+'\n'+
      (this.engine==='antigravity'&&!this.protectedMember&&(this.s.agyModel||this.s.agyEffort)?'模型 '+(this.s.agyModel||'默认')+(this.s.agyEffort?' · 思考 '+this.s.agyEffort:'')+'\n':'')+
      (this.inbox?.busy?'正在接收附件\n':'')+
      ({approval:'等待审批',running:'任务执行中',retrying:'Codex 正在重连，请勿重复发送任务。可发 /停止 中断。',stopping:'正在中断',uploading:'文件上传中',idle:'空闲'})[this.activity]+
      (this.follow?.count?'\n本轮已收到 '+this.follow.count+' 条补充，待交给助手 '+this.follow.queue.length+' 条。':'')+
      (this.activity==='idle'&&this.#lastResult?.chatId===chatId&&this.#lastResult.until>Date.now()?'\n发 /结果 取回上一条答复。':'\n发 /帮助 查看用法。');
      if(!this.panels)return this.say(fallback);
      const known=this.menu?.rows.find(x=>x.id===this.id)??(this.selected?.id===this.id?this.selected:null);
      return this.#panel(chatId,dashboard({engine:this.engineName,project:short(this.project.name),section:this.sectionName,
        session:this.id?(known?.title?short(known.title):'已关联'):'新对话',activity:this.activity,review:this.engine==='codex'||this.engine==='antigravity'?this.reviewLabel:'',
        queued:this.follow?.queue.length,receiving:this.inbox.busy,
        canRecall:this.#lastResult?.chatId===chatId&&this.#lastResult.until>Date.now()}),fallback,input.panelId);
    }
    if(cmd==='停止'){
      return this.say(({receiving:'已取消附件接收。',idle:'当前没有运行中的任务。',uploading:'文件已经开始上传，无法撤回。',approval:'已取消本次审批。',turn:'已发出中断请求，待处理消息已清空。'})[this.cancel()]);
    }
    const assistantCommand=['助理','待办','回复','忽略'].includes(cmd)||
      (this.assistant?.assignments&&['分工','分配','委派','收回'].includes(cmd));
    if(assistantCommand&&!this.assistant)return this.say(this.member?'此微信未启用私人助理。仅本人的 Codex 微信可在 Mac 端单独开启。':'跨会话功能暂时不可用。普通聊天仍可使用，请在 Mac 核对账号的最近活动。');
    // A foreground request must not wait behind a model classifying a
    // background question. Never interrupt a committed reply or an approval.
    const check=this.#backgroundCheck;
    if(check && this.running===check.ctl && !check.ctl.signal.aborted){
      check.yielded=true;
      check.ctl.abort();
      await this.job;
      if(this.closed)return;
    }
    if(this.activity!=='idle'){
      if(this.assistant&&this.follow&&this.follow.chatId==null)this.follow.chatId=chatId;
      if(!cmd && !text.startsWith('/') && this.running && !this.running.signal.aborted &&
          !this.closed && this.follow?.chatId===chatId && this.follow.cwd===this.project.cwd){
        if(text.length>16000||suspect.test(text)||suspect.test([...this.follow.queue.map(x=>x.text),text].join('\n')))return this.say('消息过长或可能包含凭据，未交给 '+this.engineName+'。请删去敏感信息或分段发送。');
        const follow=this.follow;
        if(follow.queue.length>=32 || follow.queue.reduce((n,m)=>n+m.text.length,text.length)>64000)
          return this.say('待处理消息已满，这条没有接收，请稍后重发。');
        // Capture this particular message's private reply context for a later turn.
        follow.queue.push({text,input,run:AsyncResource.bind(fn=>fn())});
        follow.count++;
        this.log('followup_received');
        this.#pump(follow);
        if(this.pending&&!follow.approvalNotified){
          follow.approvalNotified=true;
          return this.say('补充已收到。当前审批仍需单独批准或拒绝。');
        }
        if(this.engine==='antigravity'&&!follow.steer&&!follow.queuedNotified){
          follow.queuedNotified=true;
          return this.say('补充已排队，将在本轮结束后按顺序处理，不会中断正在执行的步骤。如需立即中止，请发 /停止。');
        }
        return;
      }
      return this.say('还有任务在进行，这条消息没有执行。可以发 /状态 或 /停止。');
    }
    if(cmd==='结果')return this.#recall(chatId);
    if(cmd==='测试流式'&&this.panels){
      if(arg||!input.replyTo||this.inbox.busy)return this.say('请在空闲时单独发送 /测试流式。');
      const ctl=this.running=new AbortController();
      this.#turn={};this.activeSince=Date.now();this.changed();
      this.job=testStream({transport:this.transport,chatId,replyTo:input.replyTo,log:this.log,signal:ctl.signal})
        .catch(async error=>{
          if(ctl.signal.aborted)return;
          this.log(error?.definite?'stream_unavailable':'stream_uncertain');
          if(!this.closed&&!ctl.signal.aborted&&error?.definite)
            await this.say('流式卡片未能完成，请检查飞书卡片写入权限。').catch(()=>this.log('send_error'));
        }).finally(()=>{this.#turn=undefined;this.running=null;this.changed()});
      return;
    }
    if(cmd==='测试审批'){
      this.activeSince=Date.now();
      this.job=this.ask(chatId,this.channel==='wechat'?'这次测试不会执行命令或发送文件。':
        '这是一次按钮测试。点击任一选项只会更新卡片状态，不会执行命令或发送文件。','demo');
      return;
    }
    if(cmd==='项目'){
      const list=this.projects.map((p,i)=>[p.name,i]).filter(([n])=>n.toLowerCase().includes(arg.toLowerCase()));
      const fallback=list.length?['当前项目 · '+this.project.name,...list.map(([name,i])=>(i+1)+'  '+name),'发 /切换 编号 或 /切换 项目名'].join('\n'):'没有匹配的项目。';
      if(!this.panels||!list.length)return this.say(fallback);
      return this.#browse(chatId,{projects:true,rows:list.map(([title,i])=>({title,number:i+1})),fallback,until:Date.now()+600000},0,input.panelId);
    }
    if(cmd==='切换'){
      const idx=/^\d+$/.test(arg)?Number(arg)-1:this.projects.findIndex(p=>p.name.toLowerCase()===arg.toLowerCase());
      if(!this.#setProject(idx))return this.say('未找到项目，请先发 /项目。');
      this.log('project_changed');
      return this.#confirmation(chatId,input,'工作区已切换','已切换到 '+this.project.name+'\n'+(this.id?'继续该项目上次对话。':'下一条消息会开启新对话。')+'发 /会话 可选择历史记录。');
    }
    if(cmd==='分支'){
      if(this.protectedMember)return this.say('受保护的成员会话不支持分支。发 /新建 可开启独立对话。');
      if(this.engine!=='antigravity')return this.say('Codex 检测到空闲会话被占用时会尝试自动分支。发 /新建 可从空白对话开始。');
      if(arg || !this.id)return this.say('请先用 /会话 和 /继续 选择对话，再单独发送 /分支。');
      const source=this.id, cwd=this.project.cwd;
      this.member?.check(cwd);
      if(realpathSync(cwd)!==cwd)throw Error('directory changed');
      const release=this.acquire?.(cwd);
      if(this.acquire&&!release)return this.say('工作区正忙，未创建分支。请稍后再试。');
      let copied=false;
      try{
        const id=await this.agent.fork(cwd,source);
        if(this.closed)return;
        if(typeof id!=='string'||!id||id===source||this.id!==source||this.project.cwd!==cwd)throw Error();
        this.remember(id);this.#clearResult();this.menu=null;
        copied=true;
        this.log('manual_fork');
      }catch{if(this.closed)return;}
      finally{release?.();}
      return this.say(copied?'已创建 Antigravity CLI 分支。原对话保留，下一条消息会从新分支继续。':
        '未能确认可用的 CLI 分支，保留原对话。请检查 agy 版本与登录状态，或发 /新建。');
    }
    if(cmd==='新建'){this.#clearResult();delete this.threads[this.project.cwd];this.menu=null;this.save();this.log('thread_new');return this.#confirmation(chatId,input,'新会话','下一条消息会开启新的 '+this.engineName+' 对话。')}
    const searching=this.panels&&(cmd==='搜索'||cmd==='search');
    if(searching&&!arg){
      return this.#panel(chatId,searchView(short(this.project.name),this.engineName),
        '发 /搜索 关键词 可在当前项目里查找会话，多个关键词用空格分隔。',input.panelId);
    }
    if(cmd==='会话'||cmd==='分区'||searching){
      const search=!!(this.panels&&arg);
      if(search&&(arg.length>128||Array.from(arg).length>64||hidden.test(arg)||/[\r\n\t]/.test(arg)||suspect.test(arg)||
         /(?:批准|拒绝|approve|deny)\s+[0-9a-f]{8}\b/i.test(arg)))
        return this.say('请用 /搜索 加 1 至 64 字的关键词，避免包含凭据、审批口令或换行。');
      this.menu=null;
      const sectionOnly=cmd==='分区';
      const local=!!this.member || (sectionOnly && this.engine==='antigravity');
      this.member?.check(this.project.cwd);
      const known=local?new Set(this.#linked(this.project.cwd)):null;
      const candidates=(this.member&&!known.size ? [] :
        await this.agent.list(this.project.cwd,search?{sectionOnly,search:true}:{sectionOnly:sectionOnly&&!this.member}))
        .filter(x=>x.cwd===this.project.cwd&&(!local||known.has(x.id)));
      const matches=search?searchSessions(candidates,arg):candidates.filter(x=>x.title.toLowerCase().includes(arg.toLowerCase()));
      const rows=matches.slice(0,search?50:20);
      if(this.closed)return;
      this.member?.check(this.project.cwd);
      this.menu={rows,cwd:this.project.cwd,until:Date.now()+600000};
      const source=sectionOnly?this.sectionName:this.engine==='antigravity'&&!this.protectedMember?'Antigravity CLI':this.engineName;
      const fallback=rows.length?[this.project.name+' · '+source+' 最近会话',...rows.map((x,i)=>(i+1)+'  '+short(x.title)+(x.id===this.id?'（当前）':'')),'10 分钟内发 /继续 编号'].join('\n'):'没有匹配的 '+source+' 对话。可以直接发消息开启新对话。';
      if(!this.panels)return this.say(fallback);
      if(!rows.length&&search)return this.#panel(chatId,{...searchView(short(this.project.name),source,'没有匹配的会话，请换个关键词'),
        title:'没有匹配的会话'},'没有找到匹配的会话。请换个关键词重新搜索。',input.panelId,{list:{menu:this.menu,sectionOnly}});
      if(!rows.length)return this.#panel(chatId,{title:'没有匹配的会话',subtitle:short(this.project.name)+' · '+source,
        note:'可新建会话，或查看该项目下的近期记录。',actions:[{label:'新建会话',action:'new'},{label:'查看全部',action:'sessions'},
          {label:'返回状态',action:'status'}]},fallback,input.panelId);
      return this.#browse(chatId,{rows,source,search,sectionOnly,total:matches.length,fallback,menu:this.menu,until:this.menu.until},0,input.panelId);
    }
    if(cmd==='继续'){
      const row=/^[1-9]\d?$/.test(arg)&&this.menu?.rows[Number(arg)-1];
      if(!row||this.menu.cwd!==this.project.cwd||Date.now()>this.menu.until)return this.say('请先发 /会话，再选择列表中的编号。');
      this.remember(row.id);this.selected={id:row.id,title:short(row.title)};this.#clearResult();this.menu=null;this.log('thread_selected');
      return this.#confirmation(chatId,input,'已切换会话','已选中「'+short(row.title)+'」。下一条消息会接着聊'+(this.protectedMember?'。':'，请避免在电脑上同时运行这段对话。'));
    }
    if(cmd==='额度'){
      if(this.protectedMember)return this.say('受保护的成员账号不支持查询本机额度。');
      if(this.engine!=='antigravity'||typeof this.agent.usage!=='function')return this.say('当前智能体暂不支持 /额度，请在本机检查用量。');
      try{
        const text=await this.agent.usage(this.project.cwd,this.id);
        return this.say(text);
      }catch(e){
        return this.say(e?.message?.startsWith('Antigravity ')?e.message:'未能读取 Antigravity 额度，请检查本机 CLI 版本和登录状态。');
      }
    }
    if(cmd==='思考'||cmd==='模型'){
      if(this.protectedMember)return this.say('受保护的成员账号不支持切换模型或思考档位。');
      if(this.engine!=='antigravity')return this.say('当前智能体暂不支持 /模型 切换，请在本机设置。');
      const effortAlias={低:'low',中:'medium',高:'high',极高:'xhigh',extra:'xhigh',low:'low',medium:'medium',high:'high',xhigh:'xhigh'};
      if(cmd==='思考'){
        if(!arg)return this.say('当前思考档位：'+(this.s.agyEffort||'CLI 默认')+'。\n发 /思考 low、medium、high、xhigh（或 低/中/高/极高），发 /思考 默认 恢复默认。');
        if(arg==='默认'||arg==='default'){
          delete this.s.agyEffort;this.save();
          return this.say('已恢复 Antigravity 默认思考档位，从下一轮生效。');
        }
        const level=effortAlias[arg.toLowerCase()];
        if(!level)return this.say('不支持该思考档位。可选：low、medium、high、xhigh（或 低、中、高、极高）。');
        this.s.agyEffort=level;this.save();
        return this.say('已将思考档位设为 '+level+'，从下一轮生效。');
      }
      if(!arg){
        let catalog;
        try{ catalog=typeof this.agent.models==='function'?await this.agent.models(this.project.cwd,this.id):null; }
        catch{ catalog=null; }
        const list=catalog?.models??[];
        if(list.length)this.modelMenu={rows:list,until:Date.now()+600000};
        const currentModel=this.s.agyModel||catalog?.model||'CLI 默认';
        const currentEffort=this.s.agyEffort||catalog?.effort||'CLI 默认';
        const lines=[
          'Antigravity 模型设置',
          '当前模型：'+currentModel,
          '思考档位：'+currentEffort,
          ...(list.length?['可用模型：',...list.map((m,i)=>(i+1)+'  '+m.name+'（'+m.value+'）')]:[]),
          '发 /模型 编号 或 /模型 模型ID 切换；发 /模型 默认 恢复默认；发 /思考 high 调整思考档位。'
        ];
        return this.say(lines.join('\n'));
      }
      if(arg==='默认'||arg==='default'){
        delete this.s.agyModel;delete this.s.agyEffort;this.save();
        return this.say('已恢复 Antigravity 默认模型和思考档位，从下一轮生效。');
      }
      let chosen;
      if(/^[1-9]\d?$/.test(arg)&&this.modelMenu&&Date.now()<=this.modelMenu.until){
        chosen=this.modelMenu.rows[Number(arg)-1]?.value;
      }else if(/^[a-z0-9][a-z0-9._-]{1,63}$/i.test(arg)){
        chosen=arg;
      }
      if(!chosen)return this.say('未识别该模型。请先发 /模型 查看编号，再发 /模型 编号 或 /模型 默认。');
      this.s.agyModel=chosen;this.save();
      return this.say('已将 Antigravity 模型设为 '+chosen+'，从下一轮生效。');
    }
    if(cmd==='文件')return this.file(arg);
    if(cmd&&!assistantCommand)return this.say('不认识这条指令。发 /帮助 查看用法。');
    if(text.length>16000||suspect.test(text))return this.say('消息过长或可能包含凭据，未交给 '+this.engineName+'。请删去敏感信息或分段发送。');
    this.member?.check(this.project.cwd);
    if(realpathSync(this.project.cwd)!==this.project.cwd)throw Error('directory changed');
    const release=this.assistant?undefined:this.acquire?.(this.project.cwd);
    if(!this.assistant&&this.acquire&&!release){
      this.log('workspace_busy');
      return this.say('这个工作区已有任务在运行。本条消息未执行，请稍后重发。');
    }
    const ctl=this.running=new AbortController();
    this.#clearResult();
    this.activeSince=Date.now();
    try{
      this.changed();
      this.job=this.#work(text,chatId,ctl,input);
      if(release)this.job=this.job.finally(release);
    }catch(error){
      this.running=null;release?.();throw error;
    }
  }
  // Keep one writer and one workspace lock for this entire sequence. Never
  // await a model response on the incoming command/approval dispatch chain.
  #pump(f){
    if(f.sending||!f.steer||!f.queue.length||f.signal.aborted||this.closed||this.follow!==f)return;
    const send=f.steer;
    const item=f.queue[0];
    if(this.assistant&&(item.input.indirect||item.input.attachments||this.pending||
       !this.assistant.canSteer?.(item.text)||f.accepted.length>=16||
       f.accepted.reduce((n,s)=>n+s.length+1,item.text.length)>16000)){
      f.steer=null;
      return;
    }
    f.sending=Promise.resolve().then(()=>{
      if(f.signal.aborted||f.steer!==send||this.follow!==f||this.closed)return 'defer';
      return send(item.text,item.input.attachments);
    }).catch(()=>'unknown').then(outcome=>{
      if(f.signal.aborted||this.follow!==f||this.closed)return;
      if(outcome==='defer'){
        f.steer=null;
        this.log('followup_deferred');
        return;
      }
      f.queue.shift();
      if(outcome==='accepted'){
        f.records.push(...item.input.records||[]);
        if(this.assistant)f.accepted.push(item.text);
        this.log('followup_accepted');
      }
      else {
        this.log('followup_uncertain');
        // Unknown means Codex might already have acted. Never retry this input.
        void item.run(()=>this.say('有一条补充未收到确认，为避免重复执行，我没有重发。请核对本轮结果。'))
          .catch(()=>this.log('send_error'));
      }
    }).finally(()=>{
      f.sending=null;
      this.#pump(f);
    });
  }
  startAssistant(){
    if(!this.assistant?.followSince||this.closed||this.assistantTimer)return;
    const tick=async()=>{
      try{await this.checkAssistant()}
      catch(err){if(!this.closed)this.log(assistantFailureCode(err))}
      finally{
        if(!this.closed){
          this.assistantTimer=setTimeout(tick,this.assistant.buffer.length?5000:45000);
          this.assistantTimer.unref();
        }
      }
    };
    this.assistantTimer=setTimeout(tick,3000);
    this.assistantTimer.unref();
  }
  async checkAssistant(){
    if(!this.assistant?.followSince||this.closed||this.projectBusy||this.scan)return;
    const scan=this.scan=new AbortController();
    try{
      const row=await this.assistant.next(scan.signal);
      if(!row||this.closed||this.projectBusy)return;
      const start=()=>{
        const chatId=this.channel==='wechat'?this.owner:this.ownerChatId;
        const ctl=this.running=new AbortController();
        this.activeSince=Date.now();
        this.changed();
        this.job=this.#work('',chatId,ctl,{poll:row});
        return this.job;
      };
      await (this.transport.background?this.transport.background(start):start());
    }finally{this.scan=undefined}
  }
  async #assisted(text,chatId,ctl,follow,input){
    const signal=ctl.signal;
    const ctx={signal,agentTurn:true,confirm:(detail,kind)=>this.ask(chatId,detail,kind==='assignment'?'assignment':'delegate'),
      onApproval:(label,req,outcome)=>{
        if(signal.aborted||this.closed||this.running!==ctl)return false;
        const {kind,cwd,command,scope}=req??{};
        if(!['edit','command','read','search'].includes(kind)||typeof cwd!=='string'||!isAbsolute(cwd)||
           /[\n\t]/.test(cwd)||typeof command!=='string'||!command.trim()||
           (scope!=null&&(scope!=='turn'||kind!=='read')))return false;
        return this.ask(chatId,'目标会话 · '+label+'\n目录 '+cwd+
          (req.external?'\n涉及工作区外的访问':'')+'\n'+command,kind,scope==='turn',outcome);
      }};
    const direct=!input.poll&&!input.indirect&&!input.attachments&&!text.startsWith('/');
    const notify=async result=>{
      if(!input.poll)this.#cacheResult(chatId,result);
      try{await this.say(result);return true}
      catch{this.log('assistant-delivery-failed');return false}
    };
    const failed=async err=>{
      if(!signal.aborted&&!this.closed){
        const code=assistantFailureCode(err);
        this.log(code);
        if(!input.poll)await this.say(assistantFailures[code]).catch(()=>this.log('send_error'));
        if(['assistant-scan-failed','assistant-read-failed','assistant-model-failed','assistant-settings-failed'].includes(code))return true;
      }
      return false;
    };
    let result;
    try{
      // Only a direct plain-text message may address a different thread.
      // Attachments, forwarded content and quotes keep their existing route.
      if(input.poll){
        const check=this.#backgroundCheck={ctl,yielded:false};
        ctx.yielded=()=>check.yielded;
        ctx.beforeCommit=()=>{if(this.#backgroundCheck===check)this.#backgroundCheck=undefined};
        try{result=await this.assistant.follow(input.poll,ctx)}
        finally{ctx.beforeCommit()}
      }else result=input.attachments||input.indirect?null:await this.assistant.request(text,ctx);
      signal.throwIfAborted();
      if(result)return await notify(result);
    }catch(err){return failed(err)}
    // Only an explicit local decision can enter the ordinary turn. Never
    // replay a failed lookup, a background scan or an uncertain delegation.
    if(input.poll||result!==null)return true;
    try{
      // A second phone or a just-finished background reply can hold this
      // directory briefly. Give it time to finish, retaining one writer.
      const cwd=this.project.cwd;
      let release=this.acquire?.(cwd);
      if(this.acquire&&!release){
        // A second chat may be using the same directory for a normal
        // response. Queue briefly, while keeping /停止 and /状态 live.
        const initial=statSync(cwd,{bigint:true});
        const deadline=Date.now()+15000;
        for(let pause=50;Date.now()<deadline;pause=Math.min(500,pause*2)){
          const ms=Math.min(pause,deadline-Date.now());
          await delay(ms,undefined,{signal});
          if(this.closed||signal.aborted||this.project.cwd!==cwd)return false;
          this.member?.check(cwd);
          const st=lstatSync(cwd,{bigint:true});
          if(realpathSync(cwd)!==cwd||st.dev!==initial.dev||st.ino!==initial.ino)throw Error('directory changed');
          release=this.acquire(cwd);
          if(release)break;
        }
      }
      if(this.acquire&&!release){
        this.log('workspace_busy');
        await this.say('这个工作区已有任务在运行。本条消息未执行，请稍后重发。').catch(()=>this.log('send_error'));
        return false;
      }
      let answer;
      try{
        const cue=direct?assistantCue(this.assistant):undefined;
        answer=await this.run(text,chatId,ctl,follow,input.attachments,input.replyTo,cue);
      }finally{release?.()}
      if(answer!==requestsLookup)return answer;
      // Release the local writer before looking up an original session.
      // The destination may be in this very workspace. Never replay a turn.
      if(!direct||signal.aborted||this.closed)return false;
      try{
        // A steered turn can include only the owner's plain text. No
        // generated text is ever treated as a command or an approval.
        const request=follow.accepted.join('\n');
        if(suspect.test(request))return await notify('补充内容合并后可能含凭据，未查询其他会话。');
        const response=await this.assistant.request(request,{...ctx,sessionLookup:true,grouped:follow.accepted.length>1});
        signal.throwIfAborted();
        return await notify(response||'请再说明要查看哪个会话。');
      }catch(err){return failed(err)}
    }catch{
      if(!signal.aborted&&!this.closed){
        this.log('turn_error');
        await this.say('未能确认当前工作区的处理结果。请先发 /状态 核对，避免重复操作。').catch(()=>this.log('send_error'));
      }
      return false;
    }
  }
  async #work(text,chatId,ctl,input){
    const f=this.follow={chatId,cwd:this.project.cwd,signal:ctl.signal,queue:[],count:0};
    let invoke=fn=>fn();
    try{
      while(!this.closed&&!f.signal.aborted){
        f.records=[...input.records||[]];
        f.accepted=[text];
        const completed=await invoke(()=>this.assistant?this.#assisted(text,chatId,ctl,f,input):
          this.run(text,chatId,ctl,f,input.attachments,input.replyTo));
        f.steer=null;
        if(f.sending)await f.sending;
        if(completed&&!this.closed&&!f.signal.aborted)this.inbox?.remember(f.records);
        if(this.closed||f.signal.aborted||!f.queue.length)break;
        // A direct message queued during a background notification is a
        // new request. A failed notification cannot invalidate that request.
        if((!completed&&!input.poll)||this.project.cwd!==f.cwd){
          this.follow=null;
          await this.say('上一个任务没有正常完成，剩余 '+f.queue.length+' 条补充未执行。请核对后重发。')
            .catch(()=>this.log('send_error'));
          break;
        }
        // A finished turn can no longer be steered. Resume only from the
        // confirmed thread, in arrival order, using the latest reply context.
        const next=f.queue.shift();
        chatId=f.chatId;
        text=next.text;
        input=next.input;
        invoke=next.run;
        while(!this.assistant && f.queue.length && !input.attachments?.length && !f.queue[0].input.attachments?.length &&
              text.length+1+f.queue[0].text.length<=16000){
          const more=f.queue.shift();
          text+='\n'+more.text;
          input.records.push(...more.input.records);
          input.replyTo=more.input.replyTo;
          invoke=more.run;
        }
        if(suspect.test(text)){
          this.follow=null;
          await invoke(()=>this.say('合并后的补充内容可能包含凭据，剩余消息未执行。请删去敏感信息后重发。')).catch(()=>this.log('send_error'));
          break;
        }
        f.count=f.queue.length;
        f.approvalNotified=false;
        this.log('followup_started');
      }
    }finally{
      f.queue.length=0;
      this.follow=null;
      this.running=null;
      this.changed();
    }
  }
  async ask(chatId,detail,kind='command',turnOnly=false,outcome){
    const demo=kind==='demo';
    if(this.pending||this.closed||this.running?.signal.aborted||!Object.hasOwn(approvalLabels,kind)||
       typeof detail!=='string'||!detail.trim()||detail.length>1800||suspect.test(detail)||hidden.test(detail)){
      if(outcome)outcome.reason=this.closed||this.running?.signal.aborted?'cancelled':'unsupported';
      await this.say('操作内容不适合完整展示，已拒绝。请在电脑上核对。');return false;
    }
    let finish;
    const ready=new Promise(r=>{finish=r});
    const started=Date.now();
    const pending=this.pending={code:randomBytes(4).toString('hex'),nonce:randomBytes(16).toString('hex'),
      chatId,started,kind,demo,turnOnly,until:started+this.timeout,finish:(yes,reason)=>{
      if(this.pending!==pending)return;
      const granted=yes===true && pending.delivered===true && !this.closed && Date.now()<pending.until;
      this.pending=null;clearTimeout(timer);
      pending.state=granted?'approved':(reason||'denied');
      this.log(demo?(granted?'test_approved':'test_declined'):(granted?'approval_granted':'approval_denied'));
      finish(granted);
    }};
    const timer=setTimeout(()=>pending.finish(false,'expired'),this.timeout);
    this.log(demo?'test_requested':'approval_requested');
    if(this.channel==='wechat'){
      const label=approvalLabels[kind];
      try{
        const receipt=await this.transport.send(label+' · 等待确认\n'+detail+
          '\n\n5 分钟后自动拒绝。核对操作后，可引用本条回复「批准」或「拒绝」，也可直接复制以下任一整行发送。\n批准 '+pending.code+'\n拒绝 '+pending.code);
        pending.messageId=wechatMessageId(receipt?.messageId);
        pending.delivered=true;
        if(!pending.messageId)this.log('wechat_approval_no_receipt');
      }catch{
        if(outcome)outcome.reason='undelivered';
        pending.finish(false);
        if(!this.closed)this.log('send_error');
        return false;
      }
      const granted=await ready;
      if(outcome&&!granted)outcome.reason=pending.state;
      if(!this.closed&&(demo||pending.state==='expired')){
        const status={approved:turnOnly?'已允许本轮读取':'已批准一次',denied:'已拒绝',expired:'已超时，自动拒绝',cancelled:'已取消'}[pending.state];
        await this.say(label+' · '+status+(demo?'，未执行任何操作。':'。')).catch(()=>this.log('send_error'));
      }
      return granted;
    }
    try{
      const receipt=await this.transport.card(approvalCard(pending,detail));
      if(this.assistant&&chatId==null&&/^oc_[\w-]+$/.test(receipt?.chatId))pending.chatId=chatId=receipt.chatId;
      if(receipt?.chatId!==chatId||!/^om_[\w-]+$/.test(receipt?.messageId))throw Error('invalid card receipt');
      pending.messageId=receipt.messageId;
      pending.delivered=true;
      this.log('card_sent');
    }catch{
      if(outcome)outcome.reason='undelivered';
      pending.finish(false);
      if(!this.closed){
        this.log('card_failed');
        await this.say('审批卡片未能送达，本次请求已取消。').catch(()=>this.log('send_error'));
      }
      return false;
    }
    const granted=await ready;
    if(outcome&&!granted)outcome.reason=pending.state;
    if(!this.closed){
      // The decision is final before the cosmetic update. A failed PATCH cannot grant or retry anything.
      this.transport.updateCard(pending.messageId,approvalCard(pending,detail,pending.state))
        .then(()=>this.log('card_updated')).catch(()=>{
          if(this.closed)return;
          this.log('card_update_failed');
          const status={approved:turnOnly?'已允许本轮读取':'已批准一次',denied:'已拒绝',expired:'已超时并拒绝',cancelled:'已取消'}[pending.state];
          return this.say((demo?'模拟审批':'本次审批')+'已结束，'+status+'。原卡片已失效。').catch(()=>this.log('send_error'));
        });
    }
    return granted;
  }
  file(arg){
    this.job=this.#deliverFiles([arg]).catch(()=>this.log('send_error'));
  }
  async #deliverFiles(paths,generated=[],signal){
    const root=this.project.cwd,wx=this.channel==='wechat',codex=this.engine==='codex';
    const active=()=>!this.closed&&!signal?.aborted&&this.project.cwd===root;
    const images=new Set(generated),items=new Map();
    const all=new Set([...images,...paths]);
    if(all.size>5){
      this.log('file_blocked');
      return this.say('图片和文件每轮合计最多 5 个，这次没有发送。请缩小范围或分批取回。');
    }
    // Snapshot every file before the first upload. A bad later proposal must
    // never cause a partial delivery. No upload reopens the original by name.
    for(const arg of all){
      if(!active())return;
      const generatedImage=images.has(arg);
      try{
        this.member?.check(root);
        const item=prepareDelivery({arg,root,codex,restricted:generatedImage||this.protectedMember,
          personalWorkspace:!!this.member&&root===this.projects[0].cwd,wechat:wx,suspect});
        if(items.has(item.path))continue;
        const payload=snapshotBytes(item,suspect);
        this.member?.check(root);
        if(generatedImage&&!payload.image)throw Error('file_content');
        items.set(item.path,{item,payload,generatedImage});
      }catch(e){
        this.log(e.message==='file_changed'?'file_changed':'file_blocked');
        // Antigravity's harvest can include non-images. Keep skipping them.
        if(generatedImage&&!codex)continue;
        return this.say(e.message==='file_size'?'请选取不超过 30 MB 的非空普通文件。':
          e.message==='file_changed'?'文件已变化，取消发送。':
          e.message==='file_content'?'文件内容与格式不符，或可能含凭据、密钥或审批口令。本批未发送，请核对格式并脱敏后重试。':
          '请指定项目内现有的普通文件，例如 /文件 报告.pdf。'+
          (this.protectedMember?'只能使用当前工作区的相对路径。':'也可指定个人目录中的普通文件。')+
          '请核对文件名、格式和读取权限。隐藏文件、敏感路径和链接不能发送。');
      }
    }
    for(const {item,payload,generatedImage} of items.values()){
      if(!active())return;
      this.activeSince=Date.now();
      this.uploading=true;this.changed();
      try{
        if(!active())return;
        try{
          this.member?.check(root);
          verifyDelivery(item);
        }catch{
          this.log('file_changed');
          return this.say('文件已变化，取消发送。');
        }
        this.log('uploading');
        const receipt=await (wx?this.transport.file(payload):this.transport.file(item.path,payload));
        this.log('file_sent');
        if(wx&&receipt?.messageId)this.inbox.remember([{id:receipt.messageId,text:generatedImage?
          '已发送生成的图片 '+item.label+'。':'已发送的项目文件 '+item.label+'。文件内容可能已变化。'}]);
      }catch{
        this.log('file_error');
        return this.say(generatedImage?'图片已保存到当前工作区（'+item.label+'），但未能确认送达，可发 /文件 '+item.label+' 重试。':
          '未能确认文件送达。请先检查当前私聊，未自动重发。');
      }finally{this.uploading=false;this.changed()}
    }
  }
  async run(text,chatId,ctl,follow,attachments,replyTo,cue){
    const cwd=this.project.cwd;
    const wechat=this.channel==='wechat';
    let progress,stopTyping,finished=false,branched=false,outcome='未完成';
    const ticket=this.#turn={};
    const stream=this.panels&&this.s.larkStream!==false?answerStream({
      transport:this.transport,replyTo,chatId,suspect,log:this.log,signal:ctl.signal,
      settle:this.progressOptions?.streamDelay,interval:this.progressOptions?.streamInterval
    }):undefined;
    const tracking=this.panels?trackTurn({panels:this.panels,chatId,messageId:replyTo,engine:this.engineName,
      project:short(this.project.name),delay:this.larkProgressDelay,token:ticket,enabled:this.s.larkProgress!==false,
      interval:this.progressOptions?.interval}):undefined;
    const codex=this.engine==='codex';
    const privatePath=/(?:\/(?:private\/)?(?:tmp|var\/folders)\/|(?:^|[\s/`~])\.(?:codex|gemini|agentlink)\/|generated_images\/)/i;
    const filter=raw=>codex&&(privatePath.test(raw)||/\[\[AL(?:FILE)?:/i.test(raw))?undefined:feedbackText(raw);
    const stage=event=>codex&&event?.name==='查询资料'?{...event,name:'搜索网络'}:event;
    const native=wechat&&this.s.toolProgress!==false;
    const tools=native&&this.transport.progress?taskProgress(this.transport,this.log,this.progressOptions):undefined;
    const feedback=this.feedback=wechat&&this.transport.feedback
      ?taskFeedback({...this.feedbackOptions,enabled:this.s.taskFeedback!==false,log:this.log,
        filter,send:(value,signal)=>this.transport.feedback(value,signal)})
      :this.panels&&this.s.larkProgress!==false&&typeof this.transport.send==='function'
        ?taskFeedback({...this.feedbackOptions,enabled:true,log:this.log,
          filter,send:async value=>{await this.transport.send(value)}})
        :undefined;
    const feishuFeedback=tracking&&this.s.larkProgress!==false?assistantFeedback(this.engine,(action,value)=>{
      if(!active())return;
      if(action==='Note')feedback?.update(value);
      else tracking.request(action);
    },{notes:!!feedback}):undefined;
    const reviewNotes=new Set();
    this.lastReview=undefined;
    const onReview=status=>{
      if(!this.autoReview||this.closed||finished||ctl.signal.aborted||!Object.hasOwn(reviewEvents,status))return;
      if(this.engine==='antigravity')this.lastReview=status==='active'?'active':'fallback';
      else this.manualFallback=status==='manual';
      this.log(reviewEvents[status]);
      if(status==='denied')reviewNotes.add('有操作未通过自动审核。请核对本轮说明，若仍需要该操作，请说明具体授权范围。');
      if(status==='timedOut'||status==='aborted')reviewNotes.add('有操作的自动审核未完成。如仍需要该操作，请确认是否继续。');
    };
    const withReviewNotes=msg=>[msg,...reviewNotes].join('\n\n');
    const timer=wechat?setTimeout(()=>{
      if(finished||this.closed||this.pending||ctl.signal.aborted||!this.retrying||
        (codex&&this.s.taskFeedback===false&&this.s.toolProgress===false))return;
      progress=this.say('Codex 正在重连，发 /状态 查看进度。').catch(()=>this.log('send_error'));
    },this.progressDelay):undefined;
    let wantsTyping=false,wantsProgress=false,nativeMuted=false,answerReady=false;
    const active=()=>!finished&&!answerReady&&!this.closed&&!this.pending&&!ctl.signal.aborted&&
      this.running===ctl&&this.#turn===ticket;
    // Bind delayed AI actions to the original inbound message, not a later
    // /状态 or approval reply. No iLink calls are made just for starting a turn.
    const startTyping=AsyncResource.bind(()=>{
      if(!wantsTyping||nativeMuted||stopTyping||!active())return;
      try{stopTyping=this.transport.startTyping?.()}
      catch{this.log('wechat_typing_unavailable')}
    });
    const pauseTyping=()=>{
      try{stopTyping?.()}catch{this.log('wechat_typing_unavailable')}
      stopTyping=undefined;
    };
    if(native)this.stopNative=()=>{
      nativeMuted=true;
      pauseTyping();
      if(tools)void tools.close();
    };
    if(codex&&tracking)this.stopNative=()=>{
      feedback?.close();
      tracking.pause();
    };
    const wechatFeedback=wechat?wechatAssistant({
      engine:this.engine,typing:native&&this.transport.startTyping,progress:tools,
      notes:feedback&&this.s.taskFeedback!==false,
      // Text feedback remains independent of native typing / progress.
      toolStarted:event=>{if(active())feedback?.toolStarted(event)},
      request:(action,value)=>{
        if(!active())return;
        recovered();
        if(action==='Typing'){wantsTyping=true;startTyping()}
        if(action==='Progress')wantsProgress=true;
        if(action==='Note')feedback?.update(value);
      },
    }):undefined;
    const onTool=tools?AsyncResource.bind(event=>{
      wechatFeedback?.toolStarted?.(event);
      if(!nativeMuted&&wantsProgress&&(active()||event?.phase==='end'))tools.onTool(stage(event));
    }):undefined;
    const stopProgress=()=>{
      clearTimeout(timer);
      if(finished||ctl.signal.aborted){
        feedback?.close();
        tracking?.pause();
      }
      if(ctl.signal.aborted)void tools?.close();
      pauseTyping();
    };
    const recovered=()=>{
      if(this.running!==ctl||!this.retrying)return;
      this.retrying=false;
      tracking?.set('running');
      feedback?.resume();
      startTyping();
      this.changed();
    };
    ctl.signal.addEventListener('abort',stopProgress,{once:true});
    const onApproval=async (request,outcome)=>{
      // Protected agents must not obtain host command/edit access via chat.
      if(this.protectedMember)return false;
      recovered();
      const {kind,command,cwd:dir}=request??{};
      const edit=kind==='edit',turnOnly=request?.scope==='turn';
      const reject=reason=>{if(outcome&&typeof outcome==='object')outcome.reason=reason;return false};
      if(finished||this.closed||ctl.signal.aborted)return reject('cancelled');
      if(!['edit','command','read','search'].includes(kind)||
         (request?.scope!=null&&(!turnOnly||kind!=='read'))||
         typeof command!=='string'||!command.trim()||typeof dir!=='string'||!isAbsolute(dir)||/[\n\t]/.test(dir))return reject('unsupported');
      tools?.finish('unknown');
      stream?.hide();
      tracking?.set('approval');
      feedback?.pause();
      stopProgress();
      if(progress)await progress;
      if(finished||this.closed||ctl.signal.aborted)return reject('cancelled');
      const action={edit:'修改文件',read:'读取文件或目录',search:'搜索文件',command:'执行命令'}[kind];
      const warning=(request.external?'，涉及工作区外的访问':'')+
        (kind==='command'?'，命令可能影响工作区外的文件':'')+
        (turnOnly?'。仅本轮允许，可多次读取下列范围':'');
      const reason=this.autoReview&&typeof request.reason==='string'?request.reason.trim():'';
      const purpose=reason&&reason.length<=240&&!/[\r\n]/.test(reason)&&!suspect.test(reason)&&!hidden.test(reason)
        ?'\n申请说明 '+reason
        :(this.engine==='antigravity'&&this.autoReview&&this.lastReview==='active'?'\n当前为 Auto 模式，此操作仍需本人确认':'');
      const detail=this.engineName+' 请求'+action+warning+'。\n目录 '+dir+
          (edit?'\n修改内容\n':kind==='command'?'\n命令\n':'\n范围和参数\n')+command;
      const info=outcome&&typeof outcome==='object'?outcome:undefined;
      try{
        return await this.ask(chatId,detail.length+purpose.length<=1800?detail+purpose:detail,kind,turnOnly,info);
      }finally{tracking?.set('running');feedback?.resume();startTyping()}
    };
    try{
      if(ctl.signal.aborted)return;
      this.log('turn_start');
      this.member?.check(cwd);
      if(this.engine==='antigravity' && attachments?.length && !this.protectedMember){
        // This is a one-off document analysis. No existing session, workspace
        // broker, approval hooks, stream previews or delivery instructions.
        if(!this.inbox)throw Error('Antigravity 当前账号无法接收附件。');
        const answer=await this.agent.run({cwd,text,signal:ctl.signal,attachments,attachmentBase:this.inbox.root});
        finished=true;
        stopProgress();
        if(ctl.signal.aborted||this.closed)return;
        if(answer?.ephemeral!==true||typeof answer.text!=='string'||!answer.text.trim())
          throw Error('Antigravity 未能完成隔离分析，未切换原会话。');
        follow.records=[];
        this.#clearResult();
        this.log('turn_completed');
        const body=visibleReply(beforeAssistantCue(answer.text).split(/\[\[ALFILE:/i,1)[0]);
        const note='本次仅临时分析附件，没有调用电脑工具。后续消息回到原对话，追问附件请重新附上文件。';
        try{
          await this.say((body||'没有可展示的分析结果。')+'\n\n'+note);
          this.log('result_delivered');outcome='已完成';
        }catch{this.log('send_error');outcome='答复未确认送达'}
        return true;
      }
      const proposal=typeof this.transport.file==='function'?fileIntent(this.protectedMember,{
        codex:this.engine==='codex',
      }):null;
      const result=await this.agent.run({cwd,threadId:this.id,text,signal:ctl.signal,
        feishuFeedback,wechatFeedback,fileInstructions:proposal?.instructions,assistantInstructions:cue?.instructions,
        onPermissionIssue:code=>{
          if(!finished&&!this.closed&&!ctl.signal.aborted&&agentErrors.has(code))this.log(code);
        },
        onAnswerDelta:stream?value=>{
          if(!finished&&!this.closed&&!this.pending&&!ctl.signal.aborted&&this.running===ctl){
            const visible=typeof value==='string'?cleanFeedback(publicPart(beforeAssistantCue(value)),this.engine):value;
            if(codex&&typeof visible==='string'){
              if(privatePath.test(visible))return stream.hide();
              // A partial control may be the whole first snapshot. An
              // explicit empty delta still retracts a moderated preview.
              if(value&&!visible)return;
            }
            if(typeof visible==='string'&&visible.trim())feedback?.close();
            stream.update(visible);
          }
        }:undefined,
        onStage:feishuFeedback?event=>{
          if(finished||this.closed||ctl.signal.aborted||(this.pending&&event?.phase!=='end'))return;
          if(codex&&active())feedback?.toolStarted(event);
          tracking.stage(stage(event));
        }:undefined,
        onAnswerReady:wechat||(codex&&feishuFeedback)?()=>{
          answerReady=true;
          tracking?.pause();
          clearTimeout(timer);
          tools?.discardPending();
          feedback?.close();
          pauseTyping();
        }:undefined,
        autoReview:this.autoReview,onReview,attachments,onTool,
        ...(this.engine==='antigravity'&&!this.protectedMember?{model:this.s.agyModel,effort:this.s.agyEffort}:{}),
        onSteerReady:send=>{
          if((this.assistant&&!cue)||finished||this.closed||ctl.signal.aborted||this.follow!==follow)return;
          follow.steer=send;
          this.#pump(follow);
        },
        onApproval,onProgress:recovered,onRetry:()=>{
          if(this.engine!=='codex'||this.running!==ctl||finished||ctl.signal.aborted||this.retrying)return;
          this.retrying=true;
          tools?.finish('unknown');
          pauseTyping();
          feedback?.pause();
          stream?.hide();
          tracking?.set('retrying');
          this.log('codex_retry');
        },onFork:newId=>{
          ctl.signal.throwIfAborted();
          if(finished||this.closed||this.#turn!==ticket||this.protectedMember||this.engine!=='codex')return;
          this.remember(newId);
          this.log('thread_forked');
          branched=true;
        }});
      finished=true;
      recovered();
      stopProgress();
      if(ctl.signal.aborted)return;
      this.log('turn_completed');
      if(hasAssistantCue(result.text)){
        follow.steer=null;
        if(follow.sending)await follow.sending;
        // A mixed or stale proposal authorizes neither a session request
        // nor a file delivery. Control text never reaches history/stream.
        if(cue?.matches(String(result.text))&&!result.generatedFiles?.length&&!reviewNotes.size){
          outcome='正在查询会话';
          return requestsLookup;
        }
        await this.say('未能核对本轮会话请求，没有转达或发送文件。可发 /助理 会话 查看。');
        return false;
      }
      this.remember(result.threadId);
      if(result.sectionFailed)this.log('section_failed');
      if(tools)await tools.close();
      if(progress)await progress;
      if(ctl.signal.aborted||this.closed)return;
      const proposed=proposal?.extract(result.text)??{text:String(result.text)};
      if(proposed.invalid)this.log('file_blocked');
      const body=visibleReply(this.panels||wechat?cleanFeedback(proposed.text,this.engine):proposed.text);
      const generated=!proposed.localOnly&&Array.isArray(result.generatedFiles)?result.generatedFiles.filter(p=>typeof p==='string'&&p):[];
      if(this.engine==='antigravity'&&!proposed.invalid&&!proposed.paths&&!body)this.log('agy_empty_reply');
      const reply=withReviewNotes(proposed.invalid?'没有取得可核对的文件清单，未发送。请让我核对具体文件或使用 /文件 相对路径。':
        proposed.localOnly?(body||'已取消附件发送。'):(proposed.paths||generated.length)?(body||'已整理好，正在检查附件。'):body||'本轮没有可展示的文字答复。');
      this.#cacheResult(chatId,reply);
      // A failed send cannot invalidate a completed action. Only /结果 may resend it.
      try{
        const live=await stream?.finish(reply);
        if(ctl.signal.aborted||this.closed)return;
        if(live){
          this.inbox.remember([{id:live.messageId,text:live.part}]);
          if(live.rest.trim())await this.say(live.rest,true);
          else this.log('reply_sent');
        }else await this.say(reply,true,tools?.runId,replyTo);
        this.log('result_delivered');outcome='已完成';
      }
      catch{this.log('send_error');outcome='答复未确认送达，可发 /结果'}
      if(!proposed.invalid&&(generated.length||proposed.paths?.length)&&typeof this.transport.file==='function'&&!ctl.signal.aborted&&!this.closed){
        follow.steer=null;
        tracking?.pause();
        await this.#deliverFiles(proposed.paths??[],generated,ctl.signal).catch(()=>this.log('send_error'));
      }
      return true;
    }catch(e){
      finished=true;
      stopProgress();
      if(progress)await progress;
      if(tools)await tools.close();
      await stream?.finish().catch(()=>{});
      this.log(ctl.signal.aborted?'turn_cancelled':e.code==='writer_busy'?'writer_busy':agentErrors.has(e.code)?e.code:'turn_error');
      const msg=ctl.signal.aborted?'任务已中断。':e.name==='TimeoutError'?'任务已超时。':/^(Codex |Antigravity |当前账号或项目|所选会话|会话正忙)/.test(e.message)?e.message:'本次处理未完成。请发 /状态 检查或 /新建 后重试。';
      await this.say((branched?'已切到新分支，原记录保留。\n':'')+
        (ctl.signal.aborted?msg:withReviewNotes(msg))).catch(()=>this.log('send_error'));
    }finally {
      stopProgress();
      feedback?.close();
      this.feedback=undefined;
      if(tools)await tools.close();
      this.stopNative=undefined;
      ctl.signal.removeEventListener('abort',stopProgress);
      follow.steer=null;
      await stream?.finish().catch(()=>{});
      this.#turn=undefined;
      tracking?.end(ctl.signal.aborted?'已停止':outcome);
      this.pending?.finish(false);this.retrying=false;this.manualFallback=false;
    }
  }
  async close(){clearTimeout(this.assistantTimer);this.scan?.abort();this.closed=true;this.panels?.clear();this.inbox?.close();this.#clearResult();this.pending?.finish(false);this.running?.abort();await Promise.allSettled([this.agent.close(),this.assistant?.close()])}
}
