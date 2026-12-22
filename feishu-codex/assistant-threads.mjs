// A private stdio connection owns at most one reply. Never join an active
// writer, enqueue, steer, create a fallback thread, or reuse an approval.
import {lstatSync,mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {realpath,stat} from 'node:fs/promises';
import {isAbsolute,join} from 'node:path';
import {Codex,execute,isPublic,listParams,manual,userInput,validateThread} from './codex.mjs';
import {isolatedProcess,verifyNoMCP} from './member.mjs';
import {safeText} from './bridge.mjs';

const messages={
  unavailable:'无法安全访问这个 Codex 会话，未发送。',
  busy:'原会话正在处理、排队或被其他窗口占用，未发送。',
  stale:'原会话已有更新，请查看最新消息后再决定。',
  uncertain:'已尝试提交，结果尚未确认。请查看原会话，避免重复发送。',
  aborted:'已取消，未发送。',
};
class ThreadError extends Error {
  constructor(code){ super(messages[code]); this.code=code; }
}
const idOK=id=>typeof id==='string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
const timestamp=value=>Number.isSafeInteger(value)&&value>0?value:null;
const protectedPath=/(?:^|\/)(?:AgentLink|FeishuCodex)\/wechat\/members(?:\/|$)/i;
const allowedPath=cwd=>typeof cwd==='string'&&isAbsolute(cwd)&&!protectedPath.test(cwd);
const sourceKinds=new Set(listParams('').sourceKinds);
const localPath=/(?:file:\/\/|\/Users\/|\/(?:private\/)?(?:tmp|var\/folders)\/|~\/\.)[^\s，。；]+/i;
const local=(environments,cwd)=>environments==null||
  (Array.isArray(environments)&&environments.length===1&&environments[0]?.environmentId==='local'&&
    environments[0].cwd===cwd&&Array.isArray(environments[0].runtimeWorkspaceRoots)&&
    environments[0].runtimeWorkspaceRoots.every(root=>root===cwd));

function ordinary(t,roots){
  return idOK(t?.id)&&roots.has(t.cwd)&&sourceKinds.has(t.source)&&t.ephemeral===false&&
    !t.archived&&t.parentThreadId==null&&t.attachedToThreadId==null&&
    t.agentRole==null&&t.agentNickname==null&&t.canAcceptDirectInput!==false&&
    t.originator!=='feishu_local_codex'&&!['WechatCodex','FeishuCodex'].includes(t.section?.name)&&
    local(t.environments,t.cwd);
}

// Never turn the original first prompt (preview), hidden text or raw tool
// payload into a title, a decision prompt, or a chat notification.
function clean(value,limit){
  if(typeof value!=='string'||value.length>65536||safeText(value)!==value)return '';
  const text=value.replace(/\r\n/g,'\n').replace(/<oai-mem-citation>[\s\S]*?<\/oai-mem-citation>/gi,'').trim();
  if(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]|<\/?(?:analysis|think|tool_call|oai-mem-citation)\b|(?:批准|拒绝|approve|deny)\s+[0-9a-f]{8}\b|\[\[AL:|ALFILE:/i.test(text))return '';
  return text.replace(new RegExp(localPath,'gi'),'[本机路径]').slice(0,limit);
}
function row(t){
  const status=t.status?.type==='active'?'busy':t.status?.type==='idle'?'idle':'unknown';
  return {id:t.id,cwd:t.cwd,title:clean(t.name,80).replace(/\s+/g,' ')||'未命名会话',
    updatedAt:timestamp(t.updatedAt),section:clean(t.section?.name,80),originator:clean(t.originator,80),status};
}
function summary(turn){
  const user=[],assistant=[];
  let incomplete=false;
  if(turn.status==='completed'&&isPublic(turn)&&Array.isArray(turn.items)){
    const hidden=new Set(turn.items.filter(item=>item&&!isPublic(item)).map(item=>item.id));
    for(const item of turn.items){
      if(!item||hidden.has(item.id)||!isPublic(item)){
        if(['userMessage','agentMessage'].includes(item?.type))incomplete=true;
        continue;
      }
      if(item.type==='userMessage'&&Array.isArray(item.content)){
        for(const part of item.content){
          if(part?.type==='text'&&isPublic(part)&&typeof part.text==='string')user.push(part.text);
          else incomplete=true;
        }
      }else if(item.type==='agentMessage'&&(item.phase==null||item.phase==='final_answer')&&typeof item.text==='string'){
        assistant.push(item.text);
      }
    }
  }
  const input=user.join('\n'),output=assistant.join('\n');
  if(localPath.test(input)||localPath.test(output))incomplete=true;
  return {id:turn.id,user:clean(input,1800),assistant:clean(output,2400),completedAt:timestamp(turn.completedAt),
    ...(incomplete?{incomplete:true}:{})};
}
async function inspect(rpc,cwd,threadId,readText){
  if(!idOK(threadId))throw new ThreadError('unavailable');
  const {data}=await rpc.call('thread/list',{...listParams(cwd),includedThreadIds:[threadId]});
  if(data.length!==1||data[0]?.id!==threadId||!ordinary(data[0],new Set([cwd])))throw new ThreadError('unavailable');
  const thread=data[0];
  const queue=await rpc.call('thread/queue/list',{threadId,limit:1});
  if(!Array.isArray(queue.data))throw new ThreadError('unavailable');
  const page=await rpc.call('thread/turns/list',{threadId,sortDirection:'desc',
    ...(readText?{limit:3,itemsView:'summary',deferImages:true}:{limit:1,itemsView:'notLoaded'})});
  if(!Array.isArray(page.data)||!page.data.every(turn=>idOK(turn?.id)))throw new ThreadError('unavailable');
  const head=page.data[0];
  const busy=thread.status?.type==='active'||head?.status==='inProgress'||queue.data.length||queue.nextCursor;
  const ready=['idle','notLoaded'].includes(thread.status?.type)&&head?.status==='completed';
  return {...row(thread),lastTurnId:head?.id??null,completedAt:timestamp(head?.completedAt),
    status:busy?'busy':ready?'idle':'unknown',turns:readText?page.data.slice(0,3).reverse().map(summary):[]};
}
function checkTarget(info,lastTurnId){
  if(info.status==='busy')throw new ThreadError('busy');
  if(info.lastTurnId!==lastTurnId)throw new ThreadError('stale');
  if(info.status!=='idle')throw new ThreadError('unavailable');
}

// The isolated app-server can resume the same thread, but must have no
// inherited tools, writable roots, external MCP or user-approval capability.
async function readOnlyServer(bin,cwd,signal,fn){
  signal.throwIfAborted();
  const home=mkdtempSync(join(realpathSync(tmpdir()),'agentlink-reply-'));
  const original=lstatSync(home,{bigint:true});
  let peer;
  const abort=()=>{if(!peer?.handle)void peer?.close()};
  signal.addEventListener('abort',abort,{once:true});
  try{
    const {rpc}=await isolatedProcess({bin,dir:cwd,home,signal,reasoningOnly:true,track:value=>{peer=value}});
    signal.throwIfAborted();
    return await fn(rpc);
  }finally{
    signal.removeEventListener('abort',abort);
    await peer?.close();
    const current=lstatSync(home,{bigint:true});
    if(current.isDirectory()&&current.dev===original.dev&&current.ino===original.ino)
      rmSync(home,{recursive:true,force:true});
  }
}

export class AssistantThreads {
  #client;
  #active=new Map();
  constructor({bin}){ this.#client=new Codex({bin}); }
  async close(){
    const pending=[...this.#active.values()];
    for(const controller of this.#active.keys())controller.abort();
    await Promise.allSettled([this.#client.close(),...pending]);
  }

  async #using(cwd,signal,fn,writing=false,automatic=false){
    const stop=new AbortController();
    const timeout=AbortSignal.timeout(automatic?120000:writing?4*3600000:60000);
    const cancel=AbortSignal.any([stop.signal,timeout,...(signal?[signal]:[])]);
    let finish;
    this.#active.set(stop,new Promise(resolve=>{finish=resolve}));
    let submitted=false;
    try{
      if(!allowedPath(cwd)||await realpath(cwd)!==cwd)throw new ThreadError('unavailable');
      const mark=()=>{submitted=true;};
      if(automatic)return await readOnlyServer(this.#client.bin,cwd,cancel,rpc=>fn(rpc,cancel,mark));
      return await this.#client.withServer(cwd,cancel,async(rpc,dir)=>{
        if(dir!==cwd)throw new ThreadError('unavailable');
        return fn(rpc,cancel,mark);
      },{experimentalApi:true});
    }catch(error){
      if(submitted)throw new ThreadError('uncertain');
      if(stop.signal.aborted||signal?.aborted)throw new ThreadError('aborted');
      if(error instanceof ThreadError)throw error;
      throw new ThreadError(error?.code==='writer_busy'?'busy':'unavailable');
    }finally{this.#active.delete(stop);finish()}
  }

  async scan({projects,signal,limit=100,cursor}){
    if(signal?.aborted)throw new ThreadError('aborted');
    const paths=projects.map(p=>typeof p==='string'?p:p?.cwd).filter(allowedPath);
    const roots=new Set((await Promise.all(paths.map(async cwd=>{
      try{ if(await realpath(cwd)===cwd&&(await stat(cwd)).isDirectory())return cwd; }catch{}
    }))).filter(Boolean));
    if(!roots.size)return {rows:[],nextCursor:null};
    const pageSize=Number.isSafeInteger(limit)?Math.min(100,Math.max(1,limit)):100;
    return this.#using(roots.values().next().value,signal,async rpc=>{
      const params={...listParams([...roots]),useStateDbOnly:true,limit:pageSize,cursor};
      const {data,nextCursor}=await rpc.call('thread/list',params);
      const rows=data.slice(0,pageSize).filter(t=>ordinary(t,roots)).map(row).sort((a,b)=>b.updatedAt-a.updatedAt);
      return {rows,nextCursor:typeof nextCursor==='string'&&nextCursor&&nextCursor!==cursor?nextCursor:null};
    });
  }
  async list({cwd,signal,limit=20}){
    return (await this.scan({projects:[cwd],signal,limit})).rows;
  }
  read({cwd,threadId,signal}){
    return this.#using(cwd,signal,rpc=>inspect(rpc,cwd,threadId,true));
  }
  reply({cwd,threadId,lastTurnId,text,signal,automatic=false,onApproval,onPermissionIssue,onTool,onRetry}){
    return this.#using(cwd,signal,async(rpc,cancel,submitted)=>{
      if(!idOK(lastTurnId))throw new ThreadError('unavailable');
      const root=await stat(cwd,{bigint:true});
      const input=userInput(text,[],true);
      checkTarget(await inspect(rpc,cwd,threadId,false),lastTurnId);
      cancel.throwIfAborted();
      // A temporary profile id would be persisted in the real thread and
      // break desktop resume once this process exits. Use the built-in policy.
      const control=automatic?{sandbox:'read-only',runtimeWorkspaceRoots:[],useSearchMcp:false}:{
        sandbox:'workspace-write',runtimeWorkspaceRoots:[cwd],
        config:{'sandbox_workspace_write.network_access':false,'sandbox_workspace_write.writable_roots':[]}};
      const resumed=await rpc.call('thread/resume',{threadId,cwd,...manual,excludeTurns:true,...control});
      const roots=resumed.runtimeWorkspaceRoots;
      if(resumed.thread.status?.type==='active')throw new ThreadError('busy');
      if(resumed.thread.status?.type!=='idle'||!ordinary(resumed.thread,new Set([cwd]))||
          !Array.isArray(roots))throw new ThreadError('unavailable');
      if(automatic){
        if(resumed.thread.id!==threadId||resumed.cwd!==cwd||roots.length||
           resumed.approvalPolicy!==manual.approvalPolicy||resumed.approvalsReviewer!==manual.approvalsReviewer||
           resumed.sandbox?.type!=='readOnly'||resumed.sandbox.networkAccess!==false||
           resumed.activePermissionProfile!=null||
           !Array.isArray(resumed.instructionSources)||resumed.instructionSources.length)throw new ThreadError('unavailable');
        await verifyNoMCP(rpc,threadId);
      }else{
        validateThread(resumed,cwd,threadId,false,manual);
        if(roots.length!==1||roots[0]!==cwd)throw new ThreadError('unavailable');
      }
      // A different writer may have completed another turn between the
      // decision and resume. Re-read only after acquiring the original writer.
      checkTarget(await inspect(rpc,cwd,threadId,false),lastTurnId);
      const current=await stat(cwd,{bigint:true});
      if(await realpath(cwd)!==cwd||current.dev!==root.dev||current.ino!==root.ino)throw new ThreadError('unavailable');
      cancel.throwIfAborted();
      submitted();
      const result=await execute(rpc,{threadId,cwd,input,review:manual,returnTurnId:true,wechat:true,
        onApproval:automatic?undefined:onApproval,readOnlyReply:automatic,onPermissionIssue,onTool,onRetry,signal:cancel});
      return {threadId,turnId:result.turnId,text:clean(result.text,6000)||'请在 Mac 上查看这条回复。'};
    },true,automatic);
  }
}
