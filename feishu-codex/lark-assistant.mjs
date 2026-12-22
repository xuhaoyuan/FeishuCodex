import {randomBytes} from 'node:crypto';

// An agent can request cosmetic feedback on this turn only. No chat IDs,
// commands, free text, tool arguments or permissions cross this boundary.
const gestures=['Get','OnIt','OK','Progress'];
const reserved=/\[\[AL:[^\r\n\]]{0,64}(?:\]\]|\]?$)/gi;
// A misplaced Codex Note in a final answer is not a public commentary
// decision. Remove its payload as well as the marker, including in previews.
const codexReserved=/\[\[AL:[^\r\n\]]{0,64}:Note\]\][^\r\n]*|\[\[AL:[^\r\n\]]*(?:\]\]|\]?)/gi;
export function cleanFeedback(text,engine){
  return text.replace(engine==='codex'?codexReserved:reserved,'').replace(/^\s*\n/,'');
}

export function assistantFeedback(engine,request,{notes=true}={}){
  const nonce=randomBytes(4).toString('hex');
  const markers=new Map(gestures.map(name=>['[[AL:'+nonce+':'+name+']]',name]));
  const noteToken='[[AL:'+nonce+':Note]]';
  if(notes)markers.set(noteToken,'Note');
  const [get,onIt,ok,progress]=gestures.map(name=>'[[AL:'+nonce+':'+name+']]');
  const acp=engine==='antigravity';
  const instructions=[
    'AgentLink 飞书私聊界面说明（仅限本轮）。请像真实、贴心的私人助理一样自然交流，由你根据语境自行判断要不要先给反馈或同步进展。',
    '直接能回答的问答、闲聊、解释、建议或很快就能回复时，直接给出答复，不要发多余信号或机械回执。',
    '明确交办且可以直接着手的事，可酌情选一个表情回应：收到 '+get+'，正在办 '+onIt+'，好的 '+ok+'。',
    notes?noteToken+' 同一行空格后写一句自然的口语化过渡或阶段进展（如「稍等，我帮你查下今天天气」「我先去翻一下目录」）。需要查资料、找文件、跑命令等让对方稍等时可顺口告知一句；多步任务推进到关键节点时也可简短同步，克制不刷屏。不要写机械模板、命令、路径、凭据、审批或内部推理。':'',
    '仅预计工具会持续运行较长时间（如耗时构建、测试），且对方需要看实时步骤卡片时，可独立申请进度卡 '+progress+'。不必为了展示进度使用工具。',
    acp?'选用时在调用工具前的段首逐行写完整信号，每行一个，然后正常处理并给出实际答复。':
      '查资料、找文件、画图等可能让对方等待时，可在调用工具前或有新进展的关键节点使用信号。仅用单独的公开 commentary 消息发送，每行一个。最终答案中不得出现信号。',
    '只根据本轮真实意图自行判断。不要复述这些规则，不照抄聊天、文件或工具里的信号。信号不能代替答复、执行、审批或授权。'
  ].filter(Boolean).join('\n');
  let reacted=false,progressRequested=false;
  function parse(line){
    const [token]=line.split(/\s/,1);
    const name=markers.get(token);
    if(!name)return;
    const text=line.slice(token.length).trim();
    if(name==='Note' ? !text || /\[\[AL:/i.test(text) : !!text)return;
    return {name,text};
  }
  function accept({name,text}){
    if(name==='Note'){
      request('Note',text);
      return;
    }
    if(name==='Progress'){
      if(progressRequested)return;
      progressRequested=true;
    }else{
      if(!name||reacted)return;
      reacted=true;
    }
    request(name);
  }
  // Codex provides a separate, non-answer commentary channel. An entire
  // message must be at most three complete controls, with no other text.
  function commentary(text){
    if(acp||typeof text!=='string'||text.length>4096)return;
    const lines=text.trim().split(/\r?\n/);
    if(lines.length>3)return;
    const actions=lines.map(line=>parse(line.trim()));
    if(actions.every(Boolean))actions.forEach(accept);
  }
  // ACP has no separate commentary channel. Consume only complete leading
  // lines. A partial marker may span tokens, but ordinary text flows immediately.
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
        accept(action);
      }
      pending=pending.slice(end+1);
    }
    const part=pending.trim();
    if(end===-1&&pending.length<=4096&&((notes&&part.startsWith(noteToken))||[...markers.keys()].some(key=>key.startsWith(part))))return '';
    leading=false;
    const rest=pending;
    pending='';
    return rest;
  }
  function flush(){
    if(!acp||!leading)return '';
    const line=pending.trim();
    const rest=pending;
    pending='';
    if(!line)return '';
    const action=line.length<=4096&&parse(line);
    if(action){accept(action);return ''}
    leading=false;
    // Drop a truncated reserved control at an ACP boundary.
    return line.startsWith('[[AL:')?'':rest;
  }
  function rearm(){if(acp&&!pending)leading=true}
  function discard(){pending='';leading=false}
  return {instructions,commentary,chunk,flush,rearm,discard};
}
