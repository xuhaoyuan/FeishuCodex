// Parse only the operator's direct, unquoted message. Never feed this function
// a model response, thread body or attachment. No permissions are granted here.
const error=text=>({action:'error',text});
const invalid=()=>error('未更改分工。请单独发送 /分配 项目名 给 助理名，或 /委派 会话编号 给 助理名。');
const peerError=()=>error('未能唯一确定助理。请发 /分工 核对当前可用的助理名称。');
const threadError=()=>error('未能唯一确定会话。请发 /助理 会话，再用 /委派 编号 给 助理名 或 /收回 编号。');
const projectError=()=>error('未能唯一确定项目。请发 /分工 核对项目名，再用 /分配 项目名 给 助理名。');
const clean=s=>s.trim().normalize('NFC').toLowerCase();
const unsafe=/[\x00-\x1f\x7f-\x9f\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff"'`“”‘’「」『』《》<>;；]/u;
const uncertain=/[?？]|(?:不要|不想|不用|不能|不是|不准|不必|不许|别再|先别|请别|暂不|是否|能否|如果|假如|要是|可否|要不要|可不可以|能不能|怎么|如何|建议|比如|例如|也许|可能|大概|或者|还是|然后|顺便|接着|并且|同时|说过|转述|引用|示例|举例)|[吗么呢]$/u;
const timing=word=>word==='今天'?'today':word==='临时'||word==='暂时'?'hour':undefined;
const timed=(intent,duration)=>duration?{...intent,duration}:intent;
const hex=/^[a-f0-9]{8}$/i;
const responsibility=/^(.{1,40}?)\s*(?:现在|目前)?(?:负责|管理|管)(?:哪些|哪几个|什么|几个)项目[？?。]?$/u;
const covering=/^今天\s*(.{1,40}?)\s*休息[，,]\s*你(?:临时)?接管[他她]的项目$/u;

// Share the grammar with parseAssignment. This only recognizes a possible
// transfer; the current board must still resolve both names and permissions.
function transferParts(body){
  const [,before,request]=/^(?:请你|请)?\s*(以后|今后|今天|临时|暂时)?\s*(?:把|将)?(.*)$/u.exec(body);
  const match=/^(.+?)(都)?(交给|分给|分配给|委派给|转给|归)(.+)$/u.exec(request)??
    /^(.+?)(都)?(由)([^由]+)$/u.exec(request);
  if(!match)return;
  const [,left,all,verb,right]=match;
  const during=left.trim().match(/(?:临时|暂时|今天)$/u)?.[0];
  const target=(during?left.trim().slice(0,-during.length):left).trim();
  const ending=right.trim().replace(/吧$/u,'').trim();
  const actor=ending.replace(/(?:负责|管理|跟进|接管|管)$/u,'').trim();
  if(verb==='由'&&actor===ending)return;
  const recipient=actor===ending?actor:actor.replace(/来$/u,'').trim();
  const scope=target.replace(/^会话\s*/u,'');
  const isThread=target.endsWith('会话')||hex.test(scope)||/^〔[0-9a-f]{8}〕$/iu.test(scope);
  return {before,left,all,right,during,target,ending,actor,recipient,scope,isThread};
}

function assignmentCandidate(text,projects){
  if(!text||text.length>480||unsafe.test(text))return false;
  if(responsibility.test(text))return true;
  const body=text.replace(/[。！!]$/u,'').trim();
  if(uncertain.test(body))return false;
  if(covering.test(body))return true;
  const transfer=transferParts(body);
  if(!transfer)return false;
  const {target,isThread}=transfer;
  return isThread||/(?:项目|工作区)$|[、，,和与]/u.test(target)||projects.some(p=>clean(p.name)===clean(target));
}

// With no peer, “SampleKit 交给你负责” is ordinary work. Never apply this
// exception to a thread, a missing project, or an ambiguous list of names.
export function selfProjectRequest(input,projects){
  const transfer=transferParts(input.trim().replace(/[。！!]$/u,'').trim());
  return transfer?.recipient==='你'&&!transfer.isThread&&!!projectIds(transfer.target,projects,true);
}

// Use local text and in-memory hints to decide whether
// to consult the assistant. A match is never permission to write to a thread.
export function assistantIntent(input,{assignments,projects=[],agentTurn=false,previous=false,knownRef=()=>false}={}){
  const text=input.trim();
  if(text.startsWith('/'))return 'command';
  if(assignments&&assignmentCandidate(text,projects))return 'assignment';
  // In a live agent turn only direct, verifiable assignment commands
  // preempt the conversation. No keyword can trigger a session scan.
  if(agentTurn)return 'local';
  for(const [ref] of text.matchAll(/\b[a-f0-9]{8}\b/gi))if(knownRef(ref.toLowerCase()))return 'sessions';

  // A project name alone, a programming term such as “登录会话”, or the
  // word “继续” in an ordinary task isn't an instruction to browse history.
  const normalized=clean(text);
  const project=projects.some(p=>p.name.length>1&&normalized.includes(clean(p.name)));
  const thread=/(?:会话|对话|聊天记录|\b(?:sessions?|threads?|chats?|conversations?)\b)/i
    .test(text.replace(/(?:登录|用户|认证|网络)会话|(?:会话|对话)(?:过期|失效|组件|页面|窗口|框|接口)/g,''));
  const group=/(?:其他|其它|别的|另[一外]|所有|各个?|全部|几个|多个|最近|哪些|每个|跨).{0,8}(?:项目|工作区|任务)|\b(?:other|recent|all|multiple)\s+(?:projects?|workspaces?|tasks?)\b/i.test(text);
  const progress=/(?:进展|进度|怎么样了|做了什么|到哪|做完|卡住|待决|等我|在忙|在做什么|\b(?:progress|pending|blocked)\b)/i.test(text);
  const inspect=/(?:汇总|总结|概括|梳理|报告|对比|比较|跟进|跟踪|待办|状态|情况|需要我|\b(?:status|summari[sz]e|compare|review)\b)/i.test(text);
  const reply=/(?:回复(?!我|框)|捎话|带话|答复|告诉(?!我)|通知(?!栏|设置|权限|中心|功能)|发给(?!我)|发到|传给(?!我)|说一声|回一下|催|\b(?:reply|relay|tell)\b)/i.test(text);
  // Explicitly local requests should stay in this conversation even when
  // an earlier selection is still fresh or the user asks about progress.
  const here=/(?:当前|这里的|本|这个|这份)(?:的)?(?:会话|对话|聊天|工作区|项目|任务|文件|代码|仓库)|\b(?:this|current)\s+(?:chat|project|task|workspace|thread)\b/i.test(text);
  const elsewhere=/(?:其他|其它|别的|另[一外]|所有|几个|多个|第.{1,4}个|全部|最近|哪些|每个|跨).{0,8}(?:会话|对话|聊天)|转达|转告|代答|代回|交给|转给|委派|转发|\b(?:all|other|multiple|relay)\b/i.test(text);
  if(here&&!group&&!elsewhere&&!reply&&!/待办|等我|需要我/.test(text))return 'local';
  if(thread&&(progress||inspect||reply||/看|查|读|打开|列|有哪些|继续|交给|转给|委派|发送|转发|让|问|其他|另[一外]|\b(?:list|check|continue|other)\b/i.test(text)))return 'sessions';
  if((group&&(progress||inspect||reply))||(project&&(progress||reply)))return 'sessions';
  if(/(?:转达|转告|代答|代回|汇总.{0,12}(?:进度|进展|待办)|(?:最近|哪些).{0,8}(?:进度|进展|待办)|(?:哪些|有什么).{0,8}(?:等我|需要我).{0,6}(?:决定|确认|回复))/.test(text))return 'sessions';
  if(/^(?:麻烦|请你?|帮我|替我|给我|先|\s)*(?:回复(?!我|这封|邮件|客户)|答复|回一下|回给|跟(?!我).{1,24}说|告诉(?!我)|通知(?!栏|设置|权限|中心|功能)|捎句话给)/.test(text))return 'sessions';
  if(previous){
    const target=/(?:第\s*[一二三四五六七八九十两\d]+[个条项]|上一个|另一个|那[个条边项]|这[个条项]|其余|剩下|刚才的|[他它]们?|\b(?:first|second|third|last|that one)\b)/i;
    if(target.test(text)&&(progress||reply||/让|继续|跟进|说一声|怎么了|做什么/.test(text)))return 'sessions';
    if(/^(?:那|再|看看|看下|看一下|继续|展开|说说|还有|\s)*(?:第\s*[一二三四五六七八九十两\d]+[个条项]?|上一个|另一个|[这那][个条项]|剩下的|[他它]们?|还有)(?:呢|的呢|怎么样|的详情|说了什么)?[？?。!！\s]*$/u.test(text))return 'sessions';
  }
  return 'local';
}

function offerRef(text,offers,natural){
  const ref=clean(text).replace(/^〔([a-f0-9]{8})〕$/,'$1');
  const entries=offers.filter(o=>typeof o.ref==='string'&&hex.test(o.ref));
  let found=entries.filter(o=>clean(o.ref)===ref);
  if(natural&&/^(?:这个|这条|当前)会话$/.test(ref))found=entries;
  else if(natural&&ref.endsWith('会话')){
    const title=ref.slice(0,-2).trim();
    found=entries.filter(o=>title&&typeof o.title==='string'&&clean(o.title)===title);
  }
  return found.length===1?clean(found[0].ref):null;
}

// Explicit commands match whole project names. Only the Chinese "…相关项目"
// phrasing opts in to a substring match, with no inferred project categories.
function projectIds(text,projects,natural){
  const subject=clean(text);
  const related=natural&&/^(.{2,50}?)相关的?(?:项目|工作区)$/u.exec(subject);
  if(related){
    const term=related[1].trim();
    if(term.length<2||/[、，,]|所有|全部/.test(term))return;
    const matches=projects.filter(p=>clean(p.name).includes(term));
    if(!matches.length||new Set(matches.map(p=>clean(p.name))).size!==matches.length)return;
    return matches.map(p=>p.id);
  }
  const exact=name=>{
    const shorter=natural?name.replace(/(?:这个)?(?:项目|工作区)$/u,'').trim():name;
    return projects.filter(p=>clean(p.name)===name||shorter&&clean(p.name)===shorter);
  };
  const whole=exact(subject);
  const names=subject.split(/[、，,和与]/u).map(clean);
  const parts=names.map(exact);
  const list=names.length>1&&names.every(Boolean)&&parts.every(p=>p.length===1);
  if(whole.length)return whole.length===1&&!list?[whole[0].id]:undefined;
  if(list)return [...new Set(parts.map(([p])=>p.id))];
}

export function parseAssignment(input,{peers=[],projects=[],self,offers=[]}={}){
  if(typeof input!=='string')return null;
  const raw=input.trim();
  const text=raw.replace(/^\/助理\s+(?=(?:分工|分配|委派|收回)(?:\s|$))/u,'/');
  const command=/^\/(分工|分配|委派|收回)(?:\s+([\s\S]*))?$/u.exec(text);
  if(text.startsWith('/')&&!command)return null;
  if(!text||raw.length>480||unsafe.test(raw))return command?invalid():null;
  const resolve=name=>{
    const normalized=clean(name);
    const targets=peers.filter(p=>clean(p.name)===normalized||(normalized==='你'&&p.id===self));
    return normalized&&targets.length===1?targets[0].id:null;
  };
  const show=name=>{
    if(!name)return {action:'show'};
    const owner=resolve(name);
    return owner==null?peerError():{action:'show',owner};
  };
  const thread=(text,owner,duration)=>{
    const ref=offerRef(text,offers,!command);
    return ref?timed({action:'thread',owner,ref},duration):threadError();
  };
  const assign=(ids,owner,duration)=>ids?timed({action:'assign',owner,projects:ids},duration):projectError();
  if(command?.[1]==='分工')return show(command[2]);
  const ask=responsibility.exec(text);
  if(ask&&!command)return resolve(ask[1])==null?null:show(ask[1]);

  const body=text.replace(/[。！!]$/u,'').trim();
  if(uncertain.test(body))return command?invalid():null;
  if(command){
    const [,verb,args='']=command;
    if(verb==='收回')return thread(args,null);
    const match=/^(.+?)\s+给\s+(.+)$/u.exec(args);
    if(!match)return invalid();
    const owner=resolve(match[2]);
    if(owner==null)return peerError();
    return verb==='委派'?thread(match[1],owner):assign(projectIds(match[1],projects,false),owner);
  }

  const cover=covering.exec(body);
  if(cover){
    const from=resolve(cover[1]),owner=resolve('你');
    return from==null||owner==null||from===owner?peerError():{action:'cover',from,owner,duration:'today'};
  }
  const parts=transferParts(body);
  if(!parts)return null;
  const {before,left,all,right,during,target,ending,actor,recipient,scope,isThread}=parts;
  const owner=resolve(recipient);
  const ids=projectIds(target,projects,true);
  if(!isThread&&!ids&&!(owner!=null&&(/(?:项目|工作区)$/.test(target)||/[、和与]/u.test(target)||
      projects.some(p=>clean(p.name)===clean(target)))))return null;
  // A conversational particle or a role suffix could itself be part of a nickname.
  // Keep explicit commands available for such names instead of guessing a recipient.
  if([right,ending,actor].some(s=>s.trim()!==recipient&&peers.some(p=>clean(p.name)===clean(s)))||
     (isThread&&ids)||(all&&(isThread||projectIds(left+all,projects,false)))||
     (during&&projectIds(left,projects,false)))return invalid();
  if(owner==null)return peerError();
  if(peers.length===1&&owner===self&&recipient==='你')return null;
  if(before&&during&&before!=='今天')return invalid();
  const duration=timing(before||during);
  return isThread?thread(scope,owner,duration):assign(ids,owner,duration);
}
