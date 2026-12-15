import {createHash,randomBytes} from 'node:crypto';
import {existsSync,realpathSync,readFileSync,statSync,writeFileSync,renameSync} from 'node:fs';
import {basename,extname,isAbsolute,resolve,sep} from 'node:path';

const HELP=[
  'Mac Codex · 仅限本人私聊',
  '直接发文字即可提问或交代任务。默认在独立工作区运行。',
  '/项目 [关键词]　查看项目',
  '/切换 名称或编号　选择目录',
  '/会话 [关键词]　查看当前项目最近的对话',
  '/继续 编号　接续选中的对话',
  '/新建　下一条消息开启新对话',
  '/状态　查看工作区、会话和进度',
  '/停止　中断当前任务',
  '/文件 相对路径　取回项目内的构建包、图片或报告',
  '/测试审批　试用审批卡片，不会执行命令或发送文件',
  '收到审批卡片时，请核对内容再点「批准一次」或「拒绝」。5 分钟后自动拒绝。',
  '项目内普通编辑可能直接执行。不要发送密码、验证码或密钥。'
].join('\n');
const suspect=/(?:-----BEGIN [\w ]*PRIVATE KEY-----|\b(?:sk-[\w-]{20,}|gh[pousr]_[\w]{20,}|AKIA[A-Z0-9]{16}|eyJ[\w-]{18,}\.[\w-]{8,}\.)|(?:secret|password|passphrase|api[-_]?key|access[-_]?token|authorization|cookie|appsecret|client_secret|private_key)\s*["']?\s*[:=]\s*\S|bearer\s+\S{8,}|https?:\/\/[^\s/]+:[^\s/]+@|\.lark-cli|\.codex\/auth\.json|\bsecurity\s+(?:find|dump)-|\bvault\s+read\b)/i;
const hidden=/[\x00-\x08\x0b-\x1f\x7f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/;
const safeText=s=>suspect.test(s)?'内容可能包含凭据，已暂停转发。请在 Mac 上查看。':s;
const short=s=>safeText(s.replace(/\s+/g,' ')).slice(0,48);
const tag=s=>createHash('sha256').update(s).digest('hex').slice(0,32);
const plain=content=>({tag:'plain_text',content});
function approvalCard(p,detail,state='pending'){
  const title=p.demo?'模拟审批':p.transfer?'文件发送审批':'命令审批';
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
export class Bridge {
  constructor({owner,projects,store,codex,lark,log=()=>{},changed=()=>{},timeout=300000,progressDelay=5000}) {
    if(!/^ou_[\w-]+$/.test(owner)||!projects.length)throw Error('bad setup');
    Object.assign(this,{owner,projects,store,codex,lark,log,changed,timeout,progressDelay});
    this.s=store.read()||{idx:0,threads:{},seen:[]};
    const previous=this.s.current;
    const index=projects.findIndex(p=>p.cwd===previous);
    this.s.idx=index<0?0:index;
    this.s.current=projects[this.s.idx].cwd;
    if(previous && index<0)this.s.projectReset=true;
    this.save();
    this.chain=Promise.resolve();
  }
  get project(){return this.projects[this.s.idx]}
  get id(){return this.s.threads[this.project.cwd]}
  get activity(){
    if(this.uploading)return 'uploading';
    if(this.closed||this.running?.signal.aborted)return 'stopping';
    if(this.pending)return 'approval';
    return this.running?'running':'idle';
  }
  cancel(){
    if(this.uploading)return 'uploading';
    if(!this.pending&&!this.running)return 'idle';
    const kind=this.running?'turn':'approval';
    this.pending?.finish(false,'cancelled');
    this.running?.abort();
    this.log('stop_requested');
    return kind;
  }
  save(){this.store.write(this.s)}
  async say(s){
    const text=safeText(String(s)).replace(/<oai-mem-citation>[\s\S]*?<\/oai-mem-citation>/g,'').trim();
    const chars=Array.from(text);
    for(let i=0;i<chars.length;i+=2500) await this.lark.send(chars.slice(i,i+2500).join(''));
    this.log('reply_sent');
  }
  receive(m){
    if(m?.kind==='approval')return this.receiveDecision(m);
    if(!m||m.chatType!=='p2p'||m.senderType!=='user'||m.senderId!==this.owner||m.rawContentType!=='text'||
       !/^oc_[\w-]+$/.test(m.chatId)||!/^om_[\w-]+$/.test(m.messageId)||typeof m.content!=='string'||
       !Number.isFinite(m.createTime)||Date.now()-m.createTime>180000||m.createTime>Date.now()+30000)return;
    const text=m.content.trim(), key=tag(m.messageId);
    if(!text||this.s.seen.includes(key)||this.closed)return;
    this.s.seen.push(key);this.s.seen=this.s.seen.slice(-1000);this.save();this.log('owner_message');
    this.chain=this.chain.then(()=>this.route(text,m.chatId)).catch(()=>{this.log('route_error');return this.say('这一步没有完成，请发 /状态 查看。').catch(()=>this.log('send_error'))});
    return this.chain;
  }
  receiveDecision(m){
    const p=this.pending,now=Date.now();
    // Only a callback from the original card, in the bound owner's own chat, can approve.
    if(this.closed||!p||!p.messageId||m.senderId!==this.owner||m.chatId!==p.chatId||
       m.messageId!==p.messageId||m.nonce!==p.nonce||!['approve','deny'].includes(m.decision)||
       !Number.isSafeInteger(m.createTime)||m.createTime<p.started-30000||m.createTime>now+30000||
       now>=p.until||m.createTime>p.until||typeof m.eventId!=='string'||!m.eventId)return false;
    p.finish(m.decision==='approve');
    return true;
  }
  async route(text,chatId) {
    if(this.closed)return;
    const words=text.match(/^\/([^\s]+)(?:\s+([\s\S]+))?$/);
    const cmd=words?resolveCommand(words[1].toLowerCase()):['帮助','状态','停止','项目','会话'].includes(text)?text:'';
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
      if(!p||p.demo||!p.messageId||p.chatId!==chatId||p.code!==match[2].toLowerCase()||Date.now()>=p.until)return this.say('审批口令不匹配或已过期。');
      const yes=/^(批准|approve)$/i.test(match[1]);
      p.finish(yes);
      return;
    }
    if(/^(批准|拒绝|approve|deny)(?:\s|$)/i.test(text))return this.say('请附上本次审批口令。');
    if(cmd==='帮助'||cmd==='start')return this.say(HELP);
    if(cmd==='状态')return this.say('Mac 已连接 · '+this.project.name+'\n会话 '+(this.id?this.id.slice(-8):'新对话')+'\n'+
      ({approval:'等待审批',running:'任务执行中',stopping:'正在中断',uploading:'文件上传中',idle:'空闲'})[this.activity]+'\n发 /帮助 查看用法。');
    if(cmd==='停止'){
      return this.say(({idle:'当前没有运行中的任务。',uploading:'文件已经开始上传，无法撤回。',approval:'已取消本次审批。',turn:'已发出中断请求。'})[this.cancel()]);
    }
    if(this.activity!=='idle')return this.say('还有任务在进行，这条消息没有执行。可以发 /状态 或 /停止。');
    if(cmd==='测试审批'){
      this.activeSince=Date.now();
      this.job=this.ask(chatId,'这是一次按钮测试。点击任一选项只会更新卡片状态，不会执行命令或发送文件。',false,true);
      return;
    }
    if(cmd==='项目'){
      const list=this.projects.map((p,i)=>[p.name,i]).filter(([n])=>n.toLowerCase().includes(arg.toLowerCase()));
      return this.say(list.length?['当前项目 · '+this.project.name,...list.map(([name,i])=>(i+1)+'  '+name),'发 /切换 编号 或 /切换 项目名'].join('\n'):'没有匹配的项目。');
    }
    if(cmd==='切换'){
      const idx=/^\d+$/.test(arg)?Number(arg)-1:this.projects.findIndex(p=>p.name.toLowerCase()===arg.toLowerCase());
      const dir=this.projects[idx];
      if(!dir||realpathSync(dir.cwd)!==dir.cwd)return this.say('未找到项目，请先发 /项目。');
      this.s.idx=idx;this.s.current=dir.cwd;this.menu=null;this.save();this.log('project_changed');
      return this.say('已切换到 '+dir.name+'\n'+(this.id?'继续该项目上次对话。':'下一条消息会开启新对话。')+'发 /会话 可选择历史记录。');
    }
    if(cmd==='新建'){delete this.s.threads[this.project.cwd];this.menu=null;this.save();this.log('thread_new');return this.say('下一条消息会开启新对话。')}
    if(cmd==='会话'){
      this.menu=null;
      const rows=(await this.codex.list(this.project.cwd)).filter(x=>x.cwd===this.project.cwd&&x.title.toLowerCase().includes(arg.toLowerCase())).slice(0,20);
      this.menu={rows,cwd:this.project.cwd,until:Date.now()+600000};
      return this.say(rows.length?[this.project.name+' · 最近会话',...rows.map((x,i)=>(i+1)+'  '+short(x.title)+(x.id===this.id?'（当前）':'')),'10 分钟内发 /继续 编号'].join('\n'):'没有匹配的对话。可以直接发消息开启新对话。');
    }
    if(cmd==='继续'){
      const row=/^[1-9]\d?$/.test(arg)&&this.menu?.rows[Number(arg)-1];
      if(!row||this.menu.cwd!==this.project.cwd||Date.now()>this.menu.until)return this.say('请先发 /会话，再选择列表中的编号。');
      this.s.threads[this.project.cwd]=row.id;this.save();this.menu=null;this.log('thread_selected');
      return this.say('已选中「'+short(row.title)+'」。下一条消息会接着聊，请避免在电脑上同时运行这段对话。');
    }
    if(cmd==='文件')return this.file(arg,chatId);
    if(cmd)return this.say('不认识这条指令。发 /帮助 查看用法。');
    if(text.length>16000||suspect.test(text))return this.say('消息过长或可能包含凭据，未交给 Codex。请删去敏感信息或分段发送。');
    if(realpathSync(this.project.cwd)!==this.project.cwd)throw Error('directory changed');
    const ctl=this.running=new AbortController();
    this.activeSince=Date.now();
    this.changed();
    this.job=this.run(text,chatId,ctl);
  }
  async ask(chatId,detail,transfer=false,demo=false){
    if(this.pending||this.closed||this.running?.signal.aborted||detail.length>1800||suspect.test(detail)||hidden.test(detail)){
      await this.say('操作内容不适合完整展示，已拒绝。请在电脑上核对。');return false;
    }
    let finish;
    const ready=new Promise(r=>{finish=r});
    const started=Date.now();
    const pending=this.pending={code:randomBytes(4).toString('hex'),nonce:randomBytes(16).toString('hex'),
      chatId,started,transfer,demo,until:started+this.timeout,finish:(yes,reason)=>{
      if(this.pending!==pending)return;
      const granted=yes===true && !!pending.messageId && !this.closed && Date.now()<pending.until;
      if(transfer && granted)this.uploading=true;
      this.pending=null;clearTimeout(timer);
      pending.state=granted?'approved':(reason||'denied');
      this.log(demo?(granted?'test_approved':'test_declined'):(granted?'approval_granted':'approval_denied'));
      finish(granted);
    }};
    const timer=setTimeout(()=>pending.finish(false,'expired'),this.timeout);
    this.log(demo?'test_requested':'approval_requested');
    try{
      const receipt=await this.lark.card(approvalCard(pending,detail));
      if(receipt?.chatId!==chatId||!/^om_[\w-]+$/.test(receipt?.messageId))throw Error('invalid card receipt');
      pending.messageId=receipt.messageId;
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
      this.lark.updateCard(pending.messageId,approvalCard(pending,detail,pending.state))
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
    if(!arg||isAbsolute(arg)||arg.split('/').some(x=>x.startsWith('.'))||!path.startsWith(root+sep)||
       !['.apk','.ipa','.aab','.pdf','.png','.jpg','.jpeg','.webp','.mp4','.docx','.xlsx','.pptx'].includes(extname(path).toLowerCase())||
       !existsSync(path)||realpathSync(path)!==path)return this.say('请指定当前项目里现有的普通文件，例如 /文件 build/app.apk。仅支持构建包、图片、视频、PDF 和 Office 文档。');
    const st=statSync(path);
    if(!st.isFile()||st.nlink!==1||st.size>30*1024*1024||!st.size)return this.say('请选取不超过 30 MB 的非空普通文件。');
    this.activeSince=Date.now();
    this.job=this.ask(chatId,'将这个文件上传至你的飞书私聊\n'+arg+'\n'+st.size+' 字节',true).then(async yes=>{
      if(!yes)return;
      try{
        if(this.closed)return;
        const after=statSync(path);
        if(realpathSync(path)!==path||after.ino!==st.ino||after.size!==st.size||after.ctimeMs!==st.ctimeMs)return this.say('文件已变化，取消发送。');
        this.log('uploading');
        await this.lark.file(path);this.log('file_sent');
      }
      finally{this.uploading=false;this.changed()}
    }).catch(()=>{this.log('file_error');return this.say('文件发送失败。')}).catch(()=>this.log('send_error'));
  }
  async run(text,chatId,ctl){
    const cwd=this.project.cwd;
    let progress,finished=false;
    const timer=setTimeout(()=>{
      if(finished||this.closed||this.pending||ctl.signal.aborted)return;
      progress=this.say('正在处理…').catch(()=>this.log('send_error'));
    },this.progressDelay);
    const stopProgress=()=>clearTimeout(timer);
    ctl.signal.addEventListener('abort',stopProgress,{once:true});
    const onApproval=async ({kind,command,cwd:dir})=>{
      stopProgress();
      if(progress)await progress;
      if(finished||this.closed||ctl.signal.aborted||kind!=='command')return false;
      return this.ask(chatId,'Codex 请求执行命令，可能超出项目沙箱。\n目录 '+dir+'\n命令\n'+command);
    };
    try{
      if(ctl.signal.aborted)return;
      this.log('turn_start');
      const result=await this.codex.run({cwd,threadId:this.id,text,signal:ctl.signal,
        onApproval,onProgress:()=>{}});
      finished=true;
      stopProgress();
      if(ctl.signal.aborted)return;
      this.s.threads[cwd]=result.threadId;this.save();this.log('turn_completed');
      if(progress)await progress;
      if(ctl.signal.aborted||this.closed)return;
      await this.say(result.text);this.log('result_delivered');
    }catch(e){
      finished=true;
      stopProgress();
      if(progress)await progress;
      this.log(ctl.signal.aborted?'turn_cancelled':e.code==='writer_busy'?'writer_busy':'turn_error');
      const msg=ctl.signal.aborted?'任务已中断。':e.name==='TimeoutError'?'任务已超时。':/^(Codex |当前账号或项目|所选会话|会话正忙)/.test(e.message)?e.message:'本次处理未完成。请发 /状态 检查或 /新建 后重试。';
      await this.say(msg).catch(()=>this.log('send_error'));
    }finally {
      stopProgress();
      ctl.signal.removeEventListener('abort',stopProgress);
      this.pending?.finish(false);this.running=null;this.changed();
    }
  }
  async close(){this.closed=true;this.pending?.finish(false);this.running?.abort();await this.codex.close()}
}
