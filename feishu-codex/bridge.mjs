import {AsyncResource} from 'node:async_hooks';
import {createHash,randomBytes} from 'node:crypto';
import {existsSync,realpathSync,readFileSync,statSync,writeFileSync,renameSync} from 'node:fs';
import {openSync,closeSync,constants,fstatSync,readSync} from 'node:fs';
import {Inbox,fileTypes,inspectFile} from './inbox.mjs';
import {taskProgress} from './progress.mjs';
import {taskFeedback} from './feedback.mjs';
import {basename,extname,isAbsolute,resolve,sep} from 'node:path';
import {idString as wechatMessageId} from './wechat.mjs';

const engineNames={codex:'Codex',antigravity:'Antigravity'};
const channelNames={feishu:'飞书',wechat:'微信'};
const reviewEvents={active:'review_active',manual:'review_manual',approved:'review_approved',
  denied:'review_denied',timedOut:'review_timed_out',aborted:'review_aborted'};
const help=({engine,channel,routeName})=>[
  routeName+' · 仅限本人私聊',
  '直接发文字即可提问或交代任务。默认在独立工作区运行。',
  '执行中可以直接补充要求或提出新问题。'+(engine==='codex'?'我会按顺序接收，赶不上本轮的消息会接着处理。':'本轮结束后会接着处理。'),
  '普通消息不会批准操作。发 /停止 可中断任务并清空待处理消息。',
  '/项目 [关键词]　查看项目',
  '/切换 名称或编号　选择目录',
  engine==='antigravity'?'/会话 [关键词]　查看 Antigravity CLI 会话，不含桌面版和 IDE 的聊天':'/会话 [关键词]　查看当前项目最近的对话',
  '/分区 [关键词]　只看当前渠道和项目的分组对话',
  '/继续 编号　接续选中的对话',
  ...(engine==='antigravity'?['/分支　复制当前 CLI 对话，下一条消息在新分支继续']:[]),
  '/新建　下一条消息开启新对话',
  '/状态　查看工作区、会话和进度',
  '/结果　取回最近一次答复，30 分钟内有效',
  ...(channel==='wechat'?[
    ...(engine==='codex'?['/自动审批　查看设置，可加「开启」或「关闭」。仅对当前微信绑定生效，切换项目或重启后保留。']:[]),
    '发截图、语音、日志或文件即可提问。多图可连续发送，再补一句问题。引用旧消息可以接着问。',
    '/文件 相对路径　取回项目内的日志、图片、报告或构建包，单个最多 30 MB',
    '/清理附件　清除当前微信绑定的本地附件和引用缓存',
    ...(engine==='codex'?['/反馈 开启 或 /反馈 关闭　接收 Codex 根据当前任务写的进展说明',
      '/进度 开启 或 /进度 关闭　控制微信原生任务进度']:[]),
    '/测试审批　试用文字审批，不会执行命令或发送文件',
    '核对操作后，直接复制审批消息末尾的「批准 口令」或「拒绝 口令」整行发送。也可引用原消息回复「批准」或「拒绝」。5 分钟内有效。',
  ]:[
    '/文件 相对路径　取回项目内的构建包、图片或报告',
    '/测试审批　试用审批卡片，不会执行命令或发送文件',
    '收到审批卡片时，请核对内容再点「批准一次」或「拒绝」。5 分钟后自动拒绝。',
  ]),
  engine==='codex'?'按需审批。沙箱内可直接运行命令和改删工作区文件，越界需申请。':'项目内普通编辑可能直接执行。',
  '不要发送密码、验证码或密钥。'
].join('\n');
const suspect=/(?:-----BEGIN [\w ]*PRIVATE KEY-----|\b(?:sk-[\w-]{20,}|gh[pousr]_[\w]{20,}|AKIA[A-Z0-9]{16}|AIza[\w-]{32,}|ya29\.[\w.-]{16,}|eyJ[\w-]{18,}\.[\w-]{8,}\.)|(?:secret|password|passphrase|passwd|(?:auth|session)?[_-]?token|session[_-]?id|set-cookie|api[-_]?key|(?:access|refresh|id|bot|context)[-_]?token|authorization|cookie|appsecret|client_secret|private_key)\s*["']?\s*[:=]\s*\S|bearer\s+\S{8,}|https?:\/\/[^\s/]+:[^\s/]+@|\.lark-cli|\.codex\/auth\.json|\.gemini\/(?:[^\s/]+\/)?(?:oauth|credentials|auth\.json|tokens?\.json)|\bsecurity\s+(?:find|dump)-|\bvault\s+read\b)/i;
const hidden=/[\x00-\x08\x0b-\x1f\x7f-\x9f\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/;
const safeText=s=>suspect.test(s)?'内容可能包含凭据，已暂停转发。请在 Mac 上查看。':s;
const visibleReply=s=>safeText(String(s)).replace(/<oai-mem-citation>[\s\S]*?<\/oai-mem-citation>/g,'').trim();
const resultLifetime=30*60*1000;
function feedbackText(raw){
  if(typeof raw!=='string'||raw.length>4096||suspect.test(raw))return;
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
  const title=p.demo?'模拟审批':p.transfer?'文件发送审批':p.kind==='edit'?'文件修改审批':'命令审批';
  const [status,template]=({
    pending:['等待确认','blue'],approved:['已批准一次','green'],denied:['已拒绝','red'],
    expired:['已超时，自动拒绝','grey'],cancelled:['已取消','grey']
  })[state];
  const button=(decision,type,label)=>({tag:'button',text:plain(label),type,
    value:{fc:'approval-v1',nonce:p.nonce,decision}});
  const elements=[{tag:'div',text:plain(detail)}];
  if(state==='pending'){
    elements.push({tag:'action',actions:[button('approve','primary','批准一次'),button('deny','danger','拒绝')]});
    const note='仅本人可操作 · 5 分钟后自动拒绝'+(p.demo?'':'\n按钮不可用时可回复「批准 '+p.code+'」或「拒绝 '+p.code+'」');
    elements.push({tag:'note',elements:[plain(note)]});
  }else if(p.demo){
    elements.push({tag:'note',elements:[plain('模拟测试已结束，未执行任何操作。')]});
  }
  return {config:{wide_screen_mode:true,enable_forward:false,update_multi:true},
    header:{template,title:plain(title+' · '+status)},elements};
}
const commandMap={help:'帮助',status:'状态',new:'新建',stop:'停止',projects:'项目',use:'切换',sessions:'会话',resume:'继续',approve:'批准',deny:'拒绝',file:'文件'};
const resolveCommand=(word)=>Object.hasOwn(commandMap,word)?commandMap[word]:word;
export function storeState(path) {
  return {
    read:()=>existsSync(path)?JSON.parse(readFileSync(path,'utf8')):null,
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

export class Bridge {
  #lastResult;
  #expiry;
  #clearResult(){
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
    botId,boundAt,acquire,reviewStore,inboxBase,groupMs,progressOptions,feedbackOptions,log=()=>{},changed=()=>{},timeout=300000,progressDelay=5000}) {
    const wechat=channel==='wechat';
    const identityOK=wechat?(
      /^[\w.+-]{1,256}@im\.wechat$/.test(owner)&&/^[\w.+-]{1,256}@im\.bot$/.test(botId)&&
      Number.isSafeInteger(boundAt)&&boundAt>0
    ):channel==='feishu'&&/^ou_[\w-]+$/.test(owner);
    if(!identityOK||!projects.length||typeof engine!=='string'||!Object.hasOwn(engineNames,engine)||
       !agent||!transport)throw Error('bad setup');
    Object.assign(this,{owner,projects,store,engine,agent,channel,transport,boundAt,acquire,log,changed,timeout,progressDelay});
    const previousState=store.read();
    const scope=wechat?tag(JSON.stringify([owner,botId,boundAt])):undefined;
    this.autoReview=false;
    if(wechat&&engine==='codex'&&reviewStore){
      this.reviewStore=reviewStore;
      try{
        const pref=reviewStore.read();
        this.autoReview=pref?.scope===scope&&pref.enabled===true;
      }catch{log('review_unreadable')}
    }
    this.s=previousState && previousState.scope===scope ? previousState : {idx:0,threads:{},seen:[],scope};
    this.threads=threadsFor(this.s,channel,engine);
    const previous=this.s.current;
    const index=projects.findIndex(p=>p.cwd===previous);
    this.s.idx=index<0?0:index;
    this.s.current=projects[this.s.idx].cwd;
    if(engine==='antigravity' && this.id)this.remember(this.id);
    if(previous && index<0)this.s.projectReset=true;
    this.save();
    if(wechat){
      this.progressOptions=progressOptions;
      this.feedbackOptions=feedbackOptions;
      this.inbox=new Inbox({base:inboxBase,transport,suspect,groupMs,log,
        scope:()=>JSON.stringify([scope,this.engine,this.project.cwd,this.id])});
    }
    this.chain=Promise.resolve();
    this.routing=0;
  }
  get project(){return this.projects[this.s.idx]}
  get id(){return this.threads[this.project.cwd]}
  get engineName(){return engineNames[this.engine]}
  get reviewLabel(){
    if(this.channel!=='wechat')return '按需审批';
    if(!this.autoReview)return '按需人工审批';
    return this.manualFallback?'本轮转人工审批':'自动审批已开启，必要时请你确认';
  }
  get sectionName(){return (this.channel==='wechat'?'Wechat':'Feishu')+this.engineName}
  remember(id){
    const cwd=this.project.cwd;
    const previous=this.threads[cwd];
    const oldGroups=this.s.agentLinkGroups;
    this.threads[cwd]=id;
    if(this.engine==='antigravity'){
      // ACP has no sidebar section API. Store only the IDs of CLI sessions
      // previously linked to this binding. Always resolve titles via ACP.
      const group=oldGroups?.[this.sectionName]??{};
      const list=[id,...(group[cwd]??[]).filter(x=>x!==id)].slice(0,100);
      this.s.agentLinkGroups={...oldGroups,[this.sectionName]:{...group,[cwd]:list}};
    }
    try{this.save();}
    catch(error){
      if(previous==null)delete this.threads[cwd];else this.threads[cwd]=previous;
      this.s.agentLinkGroups=oldGroups;
      throw error;
    }
  }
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
      if(realpathSync(cwd)!==cwd||!statSync(cwd).isDirectory())return false;
      this.store.write(next);
    }catch{return false}
    if(this.project.cwd!==cwd)this.#clearResult();
    this.s=next;
    this.menu=null;
    return true;
  }
  async say(s,archive=false,runId){
    const text=visibleReply(s);
    if(!text)throw Error('empty reply');
    const chars=Array.from(text);
    for(let i=0;i<chars.length;i+=2500){
      const part=chars.slice(i,i+2500).join('');
      const receipt=await this.transport.send(part,runId);
      if(archive&&receipt?.messageId)this.inbox?.remember([{id:receipt.messageId,text:part}]);
    }
    this.log('reply_sent');
  }
  receive(m){
    if(m?.kind==='approval')return this.receiveDecision(m);
    if(!m||m.senderId!==this.owner||!Number.isSafeInteger(m.createTime)||
       Date.now()-m.createTime>180000||m.createTime>Date.now()+30000)return;
    const wechat=this.channel==='wechat';
    if(wechat){
      if(m.chatId!==this.owner||m.createTime<this.boundAt||typeof m.text!=='string'||
         (m.kind!=null&&!['text','quotedApproval','input'].includes(m.kind))||
         typeof m.messageId!=='string'||!/^[^\s\x00-\x1f]{1,512}$/.test(m.messageId))return;
    }else if(m.chatType!=='p2p'||m.senderType!=='user'||m.rawContentType!=='text'||
       !/^oc_[\w-]+$/.test(m.chatId)||!/^om_[\w-]+$/.test(m.messageId)||typeof m.content!=='string')return;
    const text=(wechat?m.text:m.content).trim(), key=tag(m.messageId);
    if((!text&&!(wechat&&m.kind==='input'&&m.media?.length))||this.s.seen.includes(key)||this.closed)return;
    this.s.seen.push(key);this.s.seen=this.s.seen.slice(-1000);this.save();
    // Even a malformed or stale quote must never fall through to a prompt or command.
    const quote=wechat&&m.kind==='quotedApproval' ? {id:wechatMessageId(m.replyToId)} : undefined;
    return this.route(text,m.chatId,m.createTime,quote,wechat?m:null);
  }
  route(text,chatId,createdAt=Date.now(),quote,message){
    this.log('owner_message');
    return this.#enqueue(()=>{
      if(this.closed)return;
      const control=/^\/|^(批准|拒绝|approve|deny)(?:\s|$)|^(帮助|状态|停止|项目|会话)$/i.test(text);
      if(message&&(message.kind==='input'||(this.inbox.busy&&!control&&!quote))){
        if(this.engine!=='codex'&&message.media?.some(x=>!x.voice_item?.text))
          return this.say('图片和文件输入需要在微信连接设置中选择 Codex。');
        // Downloads run outside the control queue. Approval and stop must stay responsive.
        return this.inbox.push(message,(prepared,signal)=>this.#enqueue(()=>{
          if(!this.closed&&!signal.aborted)
            return this.#dispatch(prepared.text,chatId,createdAt,undefined,prepared);
        }),msg=>this.say(msg));
      }
      if(message&&this.inbox.busy&&/^\/(?:切换|use|新建|new|继续|resume|分支|文件|file|测试审批|自动审批|清理附件)(?:\s|$)/i.test(text))
        return this.say('正在接收附件，请稍后再操作。发 /停止 可取消接收。');
      const records=message&&!control?[{id:message.messageId,text}]:[];
      return this.#dispatch(text,chatId,createdAt,quote,{records});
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
  async #dispatch(text,chatId,createdAt,quote,input={}) {
    if(this.closed)return;
    if(this.channel==='wechat'&&Date.now()-createdAt>180000){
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
    const arg=words?.[2]?.trim()||'';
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
    if(cmd==='帮助'||cmd==='start')return this.say(help(this));
    if(cmd==='自动审批'&&this.reviewStore){
      if(!arg)return this.say('微信 Codex · '+this.reviewLabel+'。\n发 /自动审批 开启 或 /自动审批 关闭 可保存设置。');
      if(!['开启','关闭'].includes(arg))return this.say('请发 /自动审批 开启 或 /自动审批 关闭。');
      if(this.activity!=='idle')return this.say('当前任务的审批方式未变。请在任务结束后切换。');
      const enabled=arg==='开启';
      try{this.reviewStore.write({scope:this.s.scope,enabled})}
      catch{return this.say('未能保存设置，审批方式未变。')}
      this.autoReview=enabled;
      this.log(enabled?'review_enabled':'review_disabled');
      return this.say('当前微信绑定的 Codex 自动审批已'+arg+'，重启后保留。'+
        (enabled?'需要人工确认的命令仍会发给你。':'需要审批的命令会发给你确认。'));
    }
    if(cmd==='反馈'&&this.inbox&&this.engine==='codex'){
      if(arg&&!['开启','关闭'].includes(arg))return this.say('请发 /反馈 开启 或 /反馈 关闭。');
      if(arg){
        const next={...this.s,taskFeedback:arg==='开启'};
        this.store.write(next);this.s=next;
        this.feedback?.enable(next.taskFeedback);
      }
      return this.say('微信文字反馈已'+(this.s.taskFeedback===false?'关闭':'开启')+
        '。只转发 Codex 针对当前任务写的进展说明。用 /进度 可单独控制原生进度。');
    }
    if(cmd==='进度'&&this.inbox&&this.engine==='codex'){
      if(arg&&!['开启','关闭'].includes(arg))return this.say('请发 /进度 开启 或 /进度 关闭。');
      if(arg){
        const next={...this.s,toolProgress:arg==='开启'};
        this.store.write(next);this.s=next;
        if(!next.toolProgress)void this.tools?.close();
      }
      return this.say('微信原生任务进度已'+(this.s.toolProgress===false?'关闭':'开启')+'。只显示耗时步骤，具体样式由微信决定。');
    }
    if(cmd==='清理附件'&&this.inbox){
      if(this.activity!=='idle'||this.inbox.busy)return this.say('请等当前任务结束后再清理。');
      this.inbox.clear();
      return this.say('已清除当前微信绑定的临时附件和引用缓存。项目文件和 Codex 会话未改动。');
    }
    if(cmd==='状态')return this.say(this.routeName+(this.engine==='codex'?' · '+this.reviewLabel:'')+'\n'+(this.engine==='antigravity'?'本机分组 ':'渠道分区 ')+this.sectionName+'\nMac 已连接 · '+this.project.name+'\n会话 '+(this.id?this.id.slice(-8):'新对话')+'\n'+
      (this.inbox?.busy?'正在接收附件\n':'')+
      ({approval:'等待审批',running:'任务执行中',retrying:'Codex 正在重连，请勿重复发送任务。可发 /停止 中断。',stopping:'正在中断',uploading:'文件上传中',idle:'空闲'})[this.activity]+
      (this.follow?.count?'\n本轮已收到 '+this.follow.count+' 条补充，待交给助手 '+this.follow.queue.length+' 条。':'')+
      (this.activity==='idle'&&this.#lastResult?.chatId===chatId&&this.#lastResult.until>Date.now()?'\n发 /结果 取回上一条答复。':'\n发 /帮助 查看用法。'));
    if(cmd==='停止'){
      return this.say(({receiving:'已取消附件接收。',idle:'当前没有运行中的任务。',uploading:'文件已经开始上传，无法撤回。',approval:'已取消本次审批。',turn:'已发出中断请求，待处理消息已清空。'})[this.cancel()]);
    }
    if(this.activity!=='idle'){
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
        return;
      }
      return this.say('还有任务在进行，这条消息没有执行。可以发 /状态 或 /停止。');
    }
    if(cmd==='结果')return this.#recall(chatId);
    if(cmd==='测试审批'){
      this.activeSince=Date.now();
      this.job=this.ask(chatId,this.channel==='wechat'?'这次测试不会执行命令或发送文件。':
        '这是一次按钮测试。点击任一选项只会更新卡片状态，不会执行命令或发送文件。','demo');
      return;
    }
    if(cmd==='项目'){
      const list=this.projects.map((p,i)=>[p.name,i]).filter(([n])=>n.toLowerCase().includes(arg.toLowerCase()));
      return this.say(list.length?['当前项目 · '+this.project.name,...list.map(([name,i])=>(i+1)+'  '+name),'发 /切换 编号 或 /切换 项目名'].join('\n'):'没有匹配的项目。');
    }
    if(cmd==='切换'){
      const idx=/^\d+$/.test(arg)?Number(arg)-1:this.projects.findIndex(p=>p.name.toLowerCase()===arg.toLowerCase());
      if(!this.#setProject(idx))return this.say('未找到项目，请先发 /项目。');
      this.log('project_changed');
      return this.say('已切换到 '+this.project.name+'\n'+(this.id?'继续该项目上次对话。':'下一条消息会开启新对话。')+'发 /会话 可选择历史记录。');
    }
    if(cmd==='分支'){
      if(this.engine!=='antigravity')return this.say('Codex 检测到空闲会话被占用时会尝试自动分支。发 /新建 可从空白对话开始。');
      if(arg || !this.id)return this.say('请先用 /会话 和 /继续 选择对话，再单独发送 /分支。');
      const source=this.id, cwd=this.project.cwd;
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
    if(cmd==='新建'){this.#clearResult();delete this.threads[this.project.cwd];this.menu=null;this.save();this.log('thread_new');return this.say('下一条消息会开启新的 '+this.engineName+' 对话。')}
    if(cmd==='会话'||cmd==='分区'){
      this.menu=null;
      const sectionOnly=cmd==='分区';
      const local=sectionOnly && this.engine==='antigravity';
      const known=local?new Set([this.id,...(this.s.agentLinkGroups?.[this.sectionName]?.[this.project.cwd]??[])]):null;
      const rows=(await this.agent.list(this.project.cwd,{sectionOnly})).filter(x=>x.cwd===this.project.cwd &&
        (!local || known.has(x.id)) && x.title.toLowerCase().includes(arg.toLowerCase())).slice(0,20);
      if(this.closed)return;
      this.menu={rows,cwd:this.project.cwd,until:Date.now()+600000};
      const source=sectionOnly?this.sectionName:this.engine==='antigravity'?'Antigravity CLI':this.engineName;
      return this.say(rows.length?[this.project.name+' · '+source+' 最近会话',...rows.map((x,i)=>(i+1)+'  '+short(x.title)+(x.id===this.id?'（当前）':'')),'10 分钟内发 /继续 编号'].join('\n'):'没有匹配的 '+source+' 对话。可以直接发消息开启新对话。');
    }
    if(cmd==='继续'){
      const row=/^[1-9]\d?$/.test(arg)&&this.menu?.rows[Number(arg)-1];
      if(!row||this.menu.cwd!==this.project.cwd||Date.now()>this.menu.until)return this.say('请先发 /会话，再选择列表中的编号。');
      this.remember(row.id);this.#clearResult();this.menu=null;this.log('thread_selected');
      return this.say('已选中「'+short(row.title)+'」。下一条消息会接着聊，请避免在电脑上同时运行这段对话。');
    }
    if(cmd==='文件')return this.file(arg,chatId);
    if(cmd)return this.say('不认识这条指令。发 /帮助 查看用法。');
    if(text.length>16000||suspect.test(text))return this.say('消息过长或可能包含凭据，未交给 '+this.engineName+'。请删去敏感信息或分段发送。');
    if(realpathSync(this.project.cwd)!==this.project.cwd)throw Error('directory changed');
    const release=this.acquire?.(this.project.cwd);
    if(this.acquire&&!release){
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
  async #work(text,chatId,ctl,input){
    const f=this.follow={chatId,cwd:this.project.cwd,signal:ctl.signal,queue:[],count:0};
    let invoke=fn=>fn();
    try{
      while(!this.closed&&!f.signal.aborted){
        f.records=[...input.records||[]];
        const completed=await invoke(()=>this.run(text,chatId,ctl,f,input.attachments));
        f.steer=null;
        if(f.sending)await f.sending;
        if(completed)this.inbox?.remember(f.records);
        if(this.closed||f.signal.aborted||!f.queue.length)break;
        if(!completed||this.project.cwd!==f.cwd){
          this.follow=null;
          await this.say('上一个任务没有正常完成，剩余 '+f.queue.length+' 条补充未执行。请核对后重发。')
            .catch(()=>this.log('send_error'));
          break;
        }
        // A finished turn can no longer be steered. Resume only from the
        // confirmed thread, in arrival order, using the latest reply context.
        const next=f.queue.shift();
        text=next.text;
        input=next.input;
        invoke=next.run;
        while(f.queue.length && !input.attachments?.length && !f.queue[0].input.attachments?.length &&
              text.length+1+f.queue[0].text.length<=16000){
          const more=f.queue.shift();
          text+='\n'+more.text;
          input.records.push(...more.input.records);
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
  async ask(chatId,detail,kind='command'){
    const transfer=kind==='transfer',demo=kind==='demo';
    if(this.pending||this.closed||this.running?.signal.aborted||!['command','edit','transfer','demo'].includes(kind)||
       typeof detail!=='string'||!detail.trim()||detail.length>1800||suspect.test(detail)||hidden.test(detail)){
      await this.say('操作内容不适合完整展示，已拒绝。请在电脑上核对。');return false;
    }
    let finish;
    const ready=new Promise(r=>{finish=r});
    const started=Date.now();
    const pending=this.pending={code:randomBytes(4).toString('hex'),nonce:randomBytes(16).toString('hex'),
      chatId,started,kind,transfer,demo,until:started+this.timeout,finish:(yes,reason)=>{
      if(this.pending!==pending)return;
      const granted=yes===true && pending.delivered===true && !this.closed && Date.now()<pending.until;
      if(transfer && granted)this.uploading=true;
      this.pending=null;clearTimeout(timer);
      pending.state=granted?'approved':(reason||'denied');
      this.log(demo?(granted?'test_approved':'test_declined'):(granted?'approval_granted':'approval_denied'));
      finish(granted);
    }};
    const timer=setTimeout(()=>pending.finish(false,'expired'),this.timeout);
    this.log(demo?'test_requested':'approval_requested');
    if(this.channel==='wechat'){
      const label=demo?'模拟审批':transfer?'文件发送审批':kind==='edit'?'文件修改审批':'命令审批';
      try{
        const receipt=await this.transport.send(label+' · 等待确认\n'+detail+
          '\n\n5 分钟后自动拒绝。核对操作后，可引用本条回复「批准」或「拒绝」，也可直接复制以下任一整行发送。\n批准 '+pending.code+'\n拒绝 '+pending.code);
        pending.messageId=wechatMessageId(receipt?.messageId);
        pending.delivered=true;
        if(!pending.messageId)this.log('wechat_approval_no_receipt');
      }catch{
        pending.finish(false);
        if(!this.closed)this.log('send_error');
        return false;
      }
      const granted=await ready;
      if(!this.closed&&(demo||pending.state==='expired')){
        const status={approved:'已批准一次',denied:'已拒绝',expired:'已超时，自动拒绝',cancelled:'已取消'}[pending.state];
        await this.say(label+' · '+status+(demo?'，未执行任何操作。':'。')).catch(()=>this.log('send_error'));
      }
      return granted;
    }
    try{
      const receipt=await this.transport.card(approvalCard(pending,detail));
      if(receipt?.chatId!==chatId||!/^om_[\w-]+$/.test(receipt?.messageId))throw Error('invalid card receipt');
      pending.messageId=receipt.messageId;
      pending.delivered=true;
      this.log('card_sent');
    }catch{
      pending.finish(false);
      if(!this.closed){
        this.log('card_failed');
        await this.say('审批卡片未能送达，本次请求已取消。').catch(()=>this.log('send_error'));
      }
      return false;
    }
    const granted=await ready;
    if(!this.closed){
      // The decision is final before the cosmetic update. A failed PATCH cannot grant or retry anything.
      this.transport.updateCard(pending.messageId,approvalCard(pending,detail,pending.state))
        .then(()=>this.log('card_updated')).catch(()=>{
          if(this.closed)return;
          this.log('card_update_failed');
          const status={approved:'已批准一次',denied:'已拒绝',expired:'已超时并拒绝',cancelled:'已取消'}[pending.state];
          return this.say((demo?'模拟审批':'本次审批')+'已结束，'+status+'。原卡片已失效。').catch(()=>this.log('send_error'));
        });
    }
    return granted;
  }
  async file(arg,chatId){
    const root=this.project.cwd;
    const path=resolve(root,arg);
    const wx=this.channel==='wechat',extension=extname(path).toLowerCase();
    const allowed=wx?fileTypes.has(extension):['.apk','.ipa','.aab','.pdf','.png','.jpg','.jpeg','.webp','.mp4','.docx','.xlsx','.pptx'].includes(extension);
    if(!arg||isAbsolute(arg)||arg.split('/').some(x=>x.startsWith('.'))||!path.startsWith(root+sep)||
       !allowed||hidden.test(arg)||suspect.test(arg)||/[\r\n\t]/.test(arg)||
       !existsSync(path)||realpathSync(path)!==path)return this.say(wx?
        '请指定项目内现有的日志、文档、图片或构建包，例如 /文件 build/app.apk。':
        '请指定当前项目里现有的普通文件，例如 /文件 build/app.apk。仅支持构建包、图片、视频、PDF 和 Office 文档。');
    const st=statSync(path);
    if(!st.isFile()||st.nlink!==1||st.size>30*1024*1024||!st.size)return this.say('请选取不超过 30 MB 的非空普通文件。');
    this.activeSince=Date.now();
    const label=wx?'请核对文件内容。将这个文件发送到你的微信私聊\n项目 '+this.project.name:'将这个文件上传至你的飞书私聊';
    this.job=this.ask(chatId,label+'\n'+arg+'\n'+st.size+' 字节','transfer').then(async yes=>{
      if(!yes)return;
      try{
        if(this.closed)return;
        const after=statSync(path);
        if(realpathSync(path)!==path||after.ino!==st.ino||after.size!==st.size||after.ctimeMs!==st.ctimeMs)return this.say('文件已变化，取消发送。');
        let upload=path;
        if(wx){
          // Only transfer the bounded, inspected bytes of the approved inode.
          const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
          try{
            const matches=()=>{
              const f=fstatSync(fd);
              return f.isFile()&&f.nlink===1&&f.dev===st.dev&&f.ino===st.ino&&f.size===st.size&&
                f.ctimeMs===st.ctimeMs&&f.mtimeMs===st.mtimeMs&&realpathSync(path)===path;
            };
            if(!matches())throw Error('file changed');
            const data=Buffer.alloc(st.size);
            let used=0;
            while(used<data.length){
              const size=readSync(fd,data,used,data.length-used,used);
              if(!size)throw Error('short file');
              used+=size;
            }
            if(!matches())throw Error('file changed');
            const name=basename(path);
            try{upload={data,name,image:inspectFile(name,data,suspect)}}
            catch{return this.say('文件内容可能包含凭据、口令或与格式不符，已取消发送。')}
          }finally{closeSync(fd)}
        }
        this.log('uploading');
        const receipt=await this.transport.file(upload);
        this.log('file_sent');
        if(wx&&receipt?.messageId)this.inbox.remember([{id:receipt.messageId,text:'已发送的项目文件 '+arg+'。文件内容可能已变化。'}]);
      }
      finally{this.uploading=false;this.changed()}
    }).catch(()=>{this.log('file_error');return this.say('文件发送失败。')}).catch(()=>this.log('send_error'));
  }
  async run(text,chatId,ctl,follow,attachments){
    const cwd=this.project.cwd;
    const wechat=this.channel==='wechat';
    let progress,stopTyping,finished=false,branched=false;
    const tools=this.tools=wechat&&this.engine==='codex'&&this.s.toolProgress!==false&&this.transport.progress
      ?taskProgress(this.transport,this.log,this.progressOptions):undefined;
    const feedback=this.feedback=wechat&&this.engine==='codex'&&this.transport.feedback
      ?taskFeedback({...this.feedbackOptions,enabled:this.s.taskFeedback!==false,log:this.log,
        filter:feedbackText,send:(value,signal)=>this.transport.feedback(value,signal)}):undefined;
    const reviewNotes=new Set();
    const onReview=status=>{
      if(!this.autoReview||this.closed||finished||ctl.signal.aborted||!Object.hasOwn(reviewEvents,status))return;
      this.manualFallback=status==='manual';
      this.log(reviewEvents[status]);
      if(status==='denied')reviewNotes.add('有操作未通过自动审核。请核对本轮说明，若仍需要该操作，请说明具体授权范围。');
      if(status==='timedOut'||status==='aborted')reviewNotes.add('有操作的自动审核未完成。如仍需要该操作，请确认是否继续。');
    };
    const withReviewNotes=msg=>[msg,...reviewNotes].join('\n\n');
    const timer=setTimeout(()=>{
      if(finished||this.closed||this.pending||ctl.signal.aborted||(wechat&&!this.retrying))return;
      progress=this.say(this.retrying?'Codex 正在重连，发 /状态 查看进度。':'正在处理…').catch(()=>this.log('send_error'));
    },this.progressDelay);
    const startTyping=()=>{
      if(wechat&&!finished&&!this.closed&&!this.pending&&!ctl.signal.aborted)
        stopTyping=this.transport.startTyping?.();
    };
    const stopProgress=()=>{
      clearTimeout(timer);
      if(finished||ctl.signal.aborted)feedback?.close();
      if(ctl.signal.aborted)void tools?.close();
      stopTyping?.();
      stopTyping=undefined;
    };
    const recovered=()=>{
      if(this.running===ctl&&this.retrying){this.retrying=false;this.changed()}
    };
    ctl.signal.addEventListener('abort',stopProgress,{once:true});
    const onApproval=async request=>{
      recovered();
      const {kind,command,cwd:dir}=request??{};
      const edit=kind==='edit'&&this.engine==='antigravity';
      if(finished||this.closed||ctl.signal.aborted||(!edit&&kind!=='command')||
         typeof command!=='string'||!command.trim()||typeof dir!=='string'||!isAbsolute(dir)||/[\n\t]/.test(dir))return false;
      tools?.finish('unknown');
      feedback?.pause();
      stopProgress();
      if(progress)await progress;
      if(finished||this.closed||ctl.signal.aborted)return false;
      const action=edit?'修改文件':'执行命令';
      const warning=this.engine==='codex'?'，可能超出项目沙箱':'';
      const reason=this.autoReview&&typeof request.reason==='string'?request.reason.trim():'';
      const purpose=reason&&reason.length<=240&&!/[\r\n]/.test(reason)&&!suspect.test(reason)&&!hidden.test(reason)
        ?'\n申请说明 '+reason:'';
      const detail=this.engineName+' 请求'+action+warning+'。\n目录 '+dir+
          (edit?'\n修改内容\n':'\n命令\n')+command;
      try{
        return await this.ask(chatId,detail.length+purpose.length<=1800?detail+purpose:detail,kind);
      }finally{feedback?.resume();startTyping()}
    };
    try{
      if(ctl.signal.aborted)return;
      this.log('turn_start');
      startTyping();
      const result=await this.agent.run({cwd,threadId:this.id,text,signal:ctl.signal,
        onCommentary:feedback?value=>{
          if(finished||this.closed||this.pending||ctl.signal.aborted||this.running!==ctl)return;
          recovered();
          feedback.update(value);
        }:undefined,
        onAnswerReady:feedback?()=>feedback.close():undefined,
        autoReview:this.autoReview,onReview,attachments,onTool:tools?event=>{
          if(!finished&&!this.closed&&!this.pending&&!ctl.signal.aborted)tools.onTool(event);
        }:undefined,
        onSteerReady:send=>{
          if(finished||this.closed||ctl.signal.aborted||this.follow!==follow)return;
          follow.steer=send;
          this.#pump(follow);
        },
        onApproval,onProgress:recovered,onRetry:()=>{
          if(this.engine!=='codex'||this.running!==ctl||finished||ctl.signal.aborted||this.retrying)return;
          this.retrying=true;
          this.log('codex_retry');
        },onFork:newId=>{
          ctl.signal.throwIfAborted();
          this.remember(newId);
          this.log('thread_forked');
          branched=true;
        }});
      finished=true;
      recovered();
      stopProgress();
      if(ctl.signal.aborted)return;
      this.remember(result.threadId);this.log('turn_completed');
      if(result.sectionFailed)this.log('section_failed');
      if(tools)await tools.close();
      if(progress)await progress;
      if(ctl.signal.aborted||this.closed)return;
      const reply=withReviewNotes(visibleReply(result.text)||'本轮没有可展示的文字答复。');
      this.#cacheResult(chatId,reply);
      // A failed send cannot invalidate a completed action. Only /结果 may resend it.
      try{await this.say(reply,true,tools?.runId);this.log('result_delivered')}
      catch{this.log('send_error')}
      return true;
    }catch(e){
      finished=true;
      stopProgress();
      if(progress)await progress;
      if(tools)await tools.close();
      this.log(ctl.signal.aborted?'turn_cancelled':e.code==='writer_busy'?'writer_busy':'turn_error');
      const msg=ctl.signal.aborted?'任务已中断。':e.name==='TimeoutError'?'任务已超时。':/^(Codex |Antigravity |当前账号或项目|所选会话|会话正忙)/.test(e.message)?e.message:'本次处理未完成。请发 /状态 检查或 /新建 后重试。';
      await this.say((branched?'已切到新分支，原记录保留。\n':'')+
        (ctl.signal.aborted?msg:withReviewNotes(msg))).catch(()=>this.log('send_error'));
    }finally {
      stopProgress();
      feedback?.close();
      this.feedback=undefined;
      if(tools)await tools.close();
      this.tools=undefined;
      ctl.signal.removeEventListener('abort',stopProgress);
      follow.steer=null;
      this.pending?.finish(false);this.retrying=false;this.manualFallback=false;
    }
  }
  async close(){this.closed=true;this.inbox?.close();this.#clearResult();this.pending?.finish(false);this.running?.abort();await this.agent.close()}
}
