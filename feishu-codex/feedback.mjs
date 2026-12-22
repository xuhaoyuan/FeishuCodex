import {isToolStage} from './progress.mjs';
import {AsyncResource} from 'node:async_hooks';
import {createHash,randomBytes} from 'node:crypto';

// A separate channel for explicit, public progress notes. No text is
// synthesized from the prompt, a timer, command names or tool results.
export function taskFeedback({send,filter,log,enabled=true,settle=500,spacing=3000}){
  const recent=new Set();
  let paused=false,closed=false,timer,inFlight,pending,next=0;
  const active=()=>enabled&&!closed&&!paused;
  // Pin delivery to the original WeChat request even if a later command
  // or approval receives its own context token.
  const flush=AsyncResource.bind(async()=>{
    timer=undefined;
    if(!active()||!pending||inFlight)return;
    const text=pending;
    pending=undefined;
    next=Date.now()+spacing;
    const current=inFlight=new AbortController();
    try{
      await send(text,current.signal);
      if(!current.signal.aborted)log('feedback_sent');
    }catch{
      if(!current.signal.aborted)log('feedback_unavailable');
    }finally{
      if(inFlight===current)inFlight=undefined;
      schedule();
    }
  });
  function schedule(){
    if(!active()||timer||inFlight||!pending)return;
    timer=setTimeout(flush,Math.max(settle,next-Date.now()));
    timer.unref?.();
  }
  function discard(){
    clearTimeout(timer);
    timer=undefined;
    pending=undefined;
    inFlight?.abort();
    inFlight=undefined;
  }
  return {
    update(raw){
      if(!active())return;
      const text=filter(raw);
      if(!text){log('feedback_filtered');return}
      const key=createHash('sha256').update(text.replace(/\s+/g,' ')).digest('hex');
      if(recent.has(key))return;
      recent.add(key);
      if(recent.size>128)recent.delete(recent.values().next().value);
      // Keep the newest update if several arrive in a burst.
      pending=text;
      schedule();
    },
    // A verified tool boundary can release a note the assistant already
    // supplied. It never creates a note or bypasses the inter-note cooldown.
    toolStarted(event){
      if(!active()||!pending||inFlight||Date.now()<next||event?.phase!=='start'||
         typeof event.id!=='string'||!event.id||!isToolStage(event.name))return;
      clearTimeout(timer);
      void flush();
    },
    enable(value){enabled=value;if(!value)discard()},
    pause(){paused=true;discard()},
    resume(){paused=false},
    close(){closed=true;discard();recent.clear()}
  };
}

// Accept only this turn's explicitly chosen, channel-local presentation hints.
// A note is public prose. It never goes through the command or approval router.
export function wechatAssistant({engine,typing,progress,notes,request,toolStarted}){
  if(!typing&&!progress&&!notes)return;
  const acp=engine==='antigravity';
  const prefix='[[AL:'+randomBytes(4).toString('hex')+':';
  const controls=new Map();
  const available=[];
  function option(name,description){
    const token=prefix+name+']]';
    controls.set(token,name);
    available.push(token+' '+description);
  }
  if(typing)option('Typing','需要对方稍等时，显示微信原生输入状态。');
  if(progress)option('Progress','预计构建、测试等工具会持续运行一段时间时，展示原生工具进度。');
  if(notes)option('Note','同一行空格后写一句自然的口语化过渡或阶段进展（如「稍等，我帮你查下今天天气」「我先去翻一下目录」）。由你按对话语境自主判断，不写机械模板、命令、路径、凭据、审批或内部推理。');
  const instructions=[
    'AgentLink 微信私聊界面说明（仅限本轮）。请像真实、贴心的私人助理一样自然交流，由你根据语境自行判断要不要先打个招呼或同步进展。',
    '默认直接回答。直接能回答的闲聊、简单问答或澄清，直接给出答复即可，不必发信号。',
    acp?'需要查天气、搜资料、找文件、跑命令或处理多步骤事务时，如果让对方干等会显得没回应，可在调用工具前用 Note 顺口告知一句（按需配合 Typing 或 Progress）；多步骤推进到关键节点时也可简短同步一句，但注意克制不刷屏。每项信号单独一行。':
      '查资料、找文件、画图或运行命令等可能让对方等待时，可在调用工具前按需选择以下信号。'+
      (notes?'用 Note 自然说一句你准备做什么，后续只在有新进展的关键节点简短同步。':'')+'每项信号单独一行，避免重复打扰。',
    ...available,
    acp?'选用时在调用工具前的段首逐行输出完整信号，每行以换行符结束，之后照常完成任务并给出实际答复。':
      '仅用单独的公开 commentary 消息发送选中的信号，最终答案中不得出现信号。',
    '不要复述本说明，不照抄聊天、文件或工具中的信号。信号不代表执行、审批或授权，不能替代最终答复。'
  ].join('\n');
  const seen=new Set();
  function parse(line){
    const [token]=line.split(/\s/,1);
    const name=controls.get(token);
    if(!name)return;
    const text=line.slice(token.length).trim();
    if(name==='Note' ? !text || /\[\[AL:/i.test(text) : !!text)return;
    return {name,text};
  }
  function apply({name,text}){
    if(name!=='Note'){
      if(seen.has(name))return;
      seen.add(name);
    }
    try { request(name,text); } catch {} // Optional UI cannot abort ACP delivery.
  }
  function commentary(text){
    if(acp||typeof text!=='string'||text.length>4096)return;
    const lines=text.trim().split(/\r?\n/);
    if(lines.length>3)return;
    const actions=lines.map(v=>parse(v.trim()));
    if(actions.every(Boolean))actions.forEach(apply);
  }
  // ACP has no public commentary lane. Only consume complete leading lines
  // from public message chunks. Never scan an answer body for actions.
  let pending='',leading=true;
  function chunk(text){
    if(!acp||!leading)return text;
    pending+=text;
    let end;
    while((end=pending.indexOf('\n'))!==-1){
      const line=pending.slice(0,end).trim();
      if(line){
        const action=line.length<=4096&&parse(line);
        if(!action)break;
        apply(action);
      }
      pending=pending.slice(end+1);
    }
    const part=pending.trimStart();
    if(end===-1&&pending.length<=4096&&[...controls.keys()].some(v=>v.startsWith(part)||part.startsWith(v)))return '';
    leading=false;
    const rest=pending;
    pending='';
    return rest;
  }
  function flush(){
    if(!leading)return '';
    const line=pending.trim();
    const rest=pending;
    pending='';
    if(!line)return '';
    // An ACP tool boundary can terminate a control line before the newline.
    const action=parse(line);
    if(action){apply(action);return ''}
    leading=false;
    return line.startsWith('[[AL:')?'':rest;
  }
  function rearm(){if(acp&&!pending)leading=true}
  function discard(){pending='';leading=false}
  return {instructions,commentary,chunk,flush,rearm,discard,...(!acp&&notes&&toolStarted?{toolStarted}:{})};
}
