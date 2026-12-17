import {randomBytes} from 'node:crypto';
import {panelCard} from './lark-cards.mjs';
import {formatPost,splitReply} from './lark-format.mjs';

const lifetime=10*60*1000;
const perPage=5;
const button=(action,label,style={})=>({action,label,...style});
// Feishu's floating menu sends the exact label as a normal private message.
// Never bind an approval, stop or workspace mutation directly to that text.
export const shortcutsByLabel=new Map([
  ['最近会话','/会话'],['搜索会话','/搜索'],['选择项目','/项目'],['任务状态','/状态'],['更多操作','/菜单']
]);
const statuses={running:'正在处理',retrying:'正在重连',approval:'等待审批',stopping:'正在停止',uploading:'正在上传文件',idle:'空闲'};
const time=new Intl.DateTimeFormat('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
function recent(seconds){
  return Number.isFinite(seconds)&&seconds>0&&seconds<1e11?time.format(seconds*1000):'';
}

export function browse({projects,rows,page,source,current,name,clip,search=false,total}){
  const first=page*perPage, pages=Math.ceil(rows.length/perPage);
  const actions=[];
  if(page>0)actions.push(button('page:'+(page-1),'上一页'));
  if(page+1<pages)actions.push(button('page:'+(page+1),'下一页'));
  actions.push(projects?button('sessions','最近会话'):search?button('sessions','最近会话'):button('search','搜索会话'));
  actions.push(button('status','返回状态'));
  return {
    search,title:projects?'切换工作区':source+(search?' · 搜索结果':' · 最近会话'),
    subtitle:clip(name)+'  ·  '+(total>rows.length?'前 '+rows.length+' 项，共 '+total:rows.length)+' 项  ·  第 '+(page+1)+' / '+pages+' 页',
    rows:rows.slice(first,first+perPage).map((row,n)=>{
      const number=projects?row.number:first+n+1;
      const active=projects?number===current:row.id===current;
      return {title:number+'. '+clip(row.title),detail:[active?'当前':'',recent(row.updatedAt)].filter(Boolean).join('  ·  '),
        ...(active?{}:{action:'pick:'+number,label:projects?'切换':'继续'})};
    }),actions,
    note:'10 分钟内可点选，或发 '+(projects?'/切换 编号':'/继续 编号')+'。输入关键词可缩小列表。'
  };
}
export function searchView(project,source,subtitle){
  return {title:'搜索会话',search:true,subtitle:[project,source,subtitle].filter(Boolean).join('  ·  '),
    note:'仅查当前工作区，多个词需同时匹配。也可发 /搜索 关键词。',
    actions:[button('sessions','最近会话'),button('section','本分区'),button('status','返回状态')]};
}
export function dashboard({engine,project,section,session,activity,review,queued,canRecall,receiving}){
  const busy=activity!=='idle'||receiving;
  const rows=[{title:'工作区',detail:project,...(!busy&&button('projects','切换'))},
    {title:'会话',detail:session+'  ·  '+section,...(!busy&&button('sessions','选择'))}];
  if(queued)rows.push({title:'待处理的补充',detail:queued+' 条'});
  const actions=busy?[button('status','刷新'),...(['running','approval','retrying'].includes(activity)?[button('stop','停止任务',{danger:true})]:[])]:
    [button('section','本分区'),button('new','新建会话'),...(canRecall?[button('result','上次结果')]:[]),button('help','帮助')];
  return {title:engine+'  ·  '+(receiving?'正在接收附件':statuses[activity]),
    tone:busy?'blue':'green',subtitle:['Mac 已连接',review].filter(Boolean).join('  ·  '),rows,actions,
    note:busy?'可直接补充要求。审批请在对应的审批卡片上操作。':'直接发消息继续对话，或点选下方操作。'};
}
export function shortcuts(engine){
  return {title:'AgentLink  ·  '+engine,subtitle:'直接发消息提问，任务中也可以补充要求。',rows:[
    {title:'会话',detail:'/会话 关键词   ·   /分区   ·   /新建',action:'sessions',label:'最近会话'},
    {title:'工作区',detail:'/项目 关键词   ·   /切换 编号',action:'projects',label:'选择项目'},
    {title:'任务',detail:'/状态   ·   /停止   ·   /结果',action:'status',label:'查看状态'},
    {title:'附件与审批',detail:'/文件 相对路径   ·   /测试审批'}],
    actions:[button('search','搜索会话'),button('new','新建会话'),button('section','本分区'),button('commands','完整说明')],
    note:'仅限本人私聊。请勿发送密码、密钥或验证码。'};
}

// All actions are short, local selectors. No command, file path or thread ID
// from an event is passed through to a model, shell or approval handler.
export class LarkPanels {
  #live=new Map();
  constructor(transport,log){this.transport=transport;this.log=log}
  clear(){this.#live.clear()}
  forget(id){this.#live.delete(id)}
  async show(chatId,view,context={},id){
    const controls=[...(view.rows||[]),...(view.actions||[])].map(x=>x.action).filter(Boolean);
    if(view.search===true)controls.push('query');
    const nonce=controls.length?randomBytes(16).toString('hex'):'';
    const started=Date.now();
    try{
      const card=panelCard({...view,nonce});
      if(id)await this.transport.updateCard(id,card,{keep:!!nonce});
      else{
        const receipt=await this.transport.card(card);
        if(receipt?.chatId!==chatId||!/^om_[\w-]+$/.test(receipt.messageId))throw Error();
        id=receipt.messageId;
      }
      const now=Date.now();
      for(const [key,row] of this.#live)if(row.until<=now)this.forget(key);
      this.forget(id);
      if(nonce){
        this.#live.set(id,{chatId,nonce,controls:new Set(controls),started,until:context.until??started+lifetime,context});
        while(this.#live.size>32)this.forget(this.#live.keys().next().value);
      }
      return id;
    }catch{this.log(id?'panel_update_failed':'panel_failed')}
  }
  take(m){
    const row=this.#live.get(m.messageId),now=Date.now();
    if(!row||row.chatId!==m.chatId||m.nonce!==row.nonce||!row.controls.has(m.action)||
       typeof m.eventId!=='string'||!m.eventId||!Number.isSafeInteger(m.createTime)||
       m.createTime<Math.max(now-180000,row.started-30000)||m.createTime>now+30000||m.createTime>row.until)return;
    this.forget(m.messageId);
    return now>=row.until?{expired:true}:row.context;
  }
}

// A timeout may mean Feishu has already delivered the reply. Only retry a
// definitively rejected request. The cached /结果 remains available either way.
export async function deliver(transport,text,replyTo,record){
  for(const part of splitReply(text)){
    if(!part.trim())continue;
    const json=formatPost(part);
    let receipt;
    if(replyTo){
      try{receipt=await transport.reply(replyTo,part,json)}
      catch(error){if(!error.definite)throw error}
      replyTo=undefined;
    }
    if(!receipt&&json){
      try{receipt=await transport.post(json)}
      catch(error){if(!error.definite)throw error}
    }
    if(!receipt)receipt=await transport.send(part);
    if(receipt?.messageId)record(receipt.messageId,part);
  }
}

const steps=new Set(['构建','测试','检查文件','运行命令','修改文件','查询资料','查看图片','整理上下文']);
const elapsed=ms=>ms<60000?Math.max(1,Math.floor(ms/1000))+' 秒':Math.floor(ms/60000)+' 分 '+Math.floor(ms%60000/1000)+' 秒';

// No timer runs just because a message arrived. The assistant has to ask
// for a card, then real tools must spend enough time working. Count parallel
// tools only once and exclude idle time, retries and permission prompts.
export function trackTurn({panels,chatId,messageId,engine,project,delay=12000,token,enabled=true,interval=8000}){
  const transport=panels.transport,start=Date.now();
  let done=false,id,dirty=false,sending=false,timer,step,next=0,mode='running';
  let requested=false,attempted=false,paused=false,activeSince,worked=0,threshold;
  let reacted=false,temporary;
  const active=new Map();
  const running=()=>enabled&&!paused&&!done&&mode==='running';
  function advance(){
    clearTimeout(threshold);
    const now=Date.now();
    if(activeSince!=null)worked+=Math.max(0,now-activeSince);
    activeSince=running()&&active.size?now:undefined;
    if(activeSince==null||!requested||attempted)return;
    threshold=setTimeout(()=>{
      if(!running()||!active.size||attempted)return;
      attempted=true;
      void draw();
    },Math.max(0,delay-worked));
    threshold.unref?.();
  }
  async function removeTemporary(rid){
    try{await transport.unreact(messageId,rid)}catch{}
  }
  async function acknowledge(emoji){
    try{
      const rid=await transport.react(messageId,emoji);
      // Get and OK are acknowledgements. Only the in-progress icon expires.
      if(rid&&emoji==='OnIt'){
        if(done)await removeTemporary(rid);
        else temporary=rid;
      }
    }catch{}
  }
  function view(){
    const status=done?mode:statuses[mode];
    const stage=mode==='running'&&step?'正在'+step:status;
    const subtitle=project+'  ·  '+elapsed(Date.now()-start);
    return {title:engine+'  ·  '+stage,subtitle,tone:done?(mode==='已完成'?'green':'grey'):'blue',
      actions:done?[]:[button('stop','停止任务',{danger:true})],
      note:done?'本轮已结束。':mode==='approval'?'请在审批卡片上确认。':'可直接发送补充要求，或发 /状态 查看。'};
  }
  async function draw(){
    if(sending||(!id&&done))return;
    sending=true;dirty=false;next=Date.now()+interval;
    try{
      id=await panels.show(chatId,view(),{token,until:start+6*3600000},id);
      if(!id){
        dirty=false;clearTimeout(timer);
      }
    }finally{
      sending=false;
      if(id&&dirty)schedule();
    }
  }
  function schedule(){
    dirty=true;
    if(!id||sending)return;
    clearTimeout(timer);
    timer=setTimeout(draw,done?0:Math.max(0,next-Date.now()));
    timer.unref?.();
  }
  return {
    request(action){
      if(!running())return;
      if(action==='Progress'){
        if(!requested){requested=true;advance()}
      }else if(!reacted&&messageId&&transport.react&&['Get','OnIt','OK'].includes(action)){
        reacted=true;
        void acknowledge(action);
      }
    },
    stage(event){
      if(done||paused||!enabled||!event?.id||!steps.has(event.name))return;
      if(event.phase==='start')active.set(event.id,event.name);
      else if(event.phase==='end')active.delete(event.id);
      else return;
      advance();
      const name=[...active.values()].at(-1);
      if(name!==step){step=name;schedule()}
    },
    set(value){
      if(done||mode===value)return;
      mode=value;advance();schedule();
    },
    pause(){
      paused=true;
      clearTimeout(threshold);clearTimeout(timer);
    },
    end(status){
      if(done)return;
      done=true;mode=status;
      clearTimeout(threshold);clearTimeout(timer);
      if(temporary)void removeTemporary(temporary);
      if(id)panels.forget(id);
      schedule();
    }
  };
}
