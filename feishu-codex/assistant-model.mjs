import {lstatSync,mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {isAbsolute,join} from 'node:path';
import {clearPromptCheck,isPublic} from './codex.mjs';
import {isolatedSession} from './member.mjs';

const invalid=()=>{throw Error('私人助理未获得有效的判断，本次未自动回复。')};
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);

// Never extract JSON from prose or pick the last of conflicting decisions.
// JSON.parse silently drops duplicate names, including escaped equivalents.
export function parseDecision(text){
  if(typeof text!=='string'||Buffer.byteLength(text)>65536)invalid();
  let keys=0;
  function inspect(value,depth){
    if(depth>32||(typeof value==='number'&&!Number.isFinite(value)))invalid();
    if(Array.isArray(value))for(const v of value)inspect(v,depth+1);
    else if(object(value))for(const [name,v] of Object.entries(value)){
      if(['__proto__','constructor','prototype'].includes(name))invalid();
      keys++;
      inspect(v,depth+1);
    }
  }
  const result=JSON.parse(text);
  if(!object(result))invalid();
  inspect(result,0);
  const separators=text.replace(/"(?:[^"\\]|\\.)*"/g,'').split(':').length-1;
  if(keys!==separators)invalid();
  return result;
}
const decision=parseDecision;

// The planner has no command handler, file/image resolver, approval path,
// steering or retry. Only a live, public final answer from this turn counts.
async function infer(rpc,{id:threadId,profile},cwd,text){
  let observed,answer;
  const completed=new Promise((resolve,reject)=>{
    rpc.onFailure=reject;
    rpc.handle=({id,method,params:p={}})=>{
      try{
        if(id!=null||method==='error')invalid();
        if(!['turn/completed','turn/moderationMetadata','item/agentMessage/delta','item/started','item/completed'].includes(method))return;
        const turnId=method==='turn/completed'?p.turn?.id:p.turnId;
        if(p.threadId!==threadId||typeof turnId!=='string'||!turnId||
           (p.turnId!=null&&p.turnId!==turnId)||(observed&&observed!==turnId))invalid();
        observed=turnId;
        if(method==='turn/moderationMetadata'){
          if(p.metadata!=null&&!clearPromptCheck(p.metadata))invalid();
          return;
        }
        if(method==='item/agentMessage/delta'){
          if(!isPublic(p))invalid();
          return;
        }
        const done=method==='turn/completed';
        const items=done?p.turn.items:[p.item];
        if(!Array.isArray(items))invalid();
        for(const item of items){
          if(['userMessage','reasoning'].includes(item?.type))continue;
          if(item?.type!=='agentMessage'||!isPublic(item)||!item.id||typeof item.id!=='string')invalid();
          if(item.phase==='commentary')continue;
          if(item.phase!=null&&item.phase!=='final_answer')invalid();
          if(method==='item/started')continue;
          if(done){
            if(answer?.id!==item.id||answer.text!==item.text)invalid();
          }else{
            if(answer)invalid();
            answer=item;
          }
        }
        if(done){
          if(p.turn.status!=='completed'||p.turn.error!=null||!answer)invalid();
          resolve();
        }
      }catch(error){rpc.fail(error)}
    };
  });
  const [{turn}]=await Promise.all([rpc.call('turn/start',{
    threadId,cwd,approvalPolicy:'never',approvalsReviewer:'user',permissions:profile,
    environments:[],runtimeWorkspaceRoots:[],input:[{type:'text',text}]
  }),completed]);
  // Notifications can arrive before the response to turn/start.
  if(turn?.id!==observed||turn.status!=='inProgress'||rpc.failure)invalid();
  return decision(answer.text);
}

export class AssistantModel {
  #active=new Map();
  constructor({bin,base}){
    this.bin=bin;
    this.base=base;
  }
  async decide({instructions,data,signal}){
    const stop=new AbortController();
    const abort=AbortSignal.any([stop.signal,AbortSignal.timeout(90000),...(signal?[signal]:[])]);
    let rpc,dir,original,finished,result;
    const close=()=>{void rpc?.close()};
    this.#active.set(stop,new Promise(resolve=>{finished=resolve}));
    abort.addEventListener('abort',close,{once:true});
    try{
      abort.throwIfAborted();
      if(typeof instructions!=='string'||!instructions.trim()||!isAbsolute(this.base)||!isAbsolute(this.bin))invalid();
      const text=JSON.stringify(data);
      if(!text||Buffer.byteLength(text)>512*1024)invalid();
      dir=mkdtempSync(join(realpathSync(this.base),'.assistant-'));
      original=lstatSync(dir,{bigint:true});
      const session=await isolatedSession({bin:this.bin,dir,signal:abort,instructions,reasoningOnly:true,
        track:client=>{
          rpc=client;
          rpc.handle=packet=>{if(packet.id!=null)rpc.fail(Error('unexpected request'))};
        }});
      abort.throwIfAborted();
      result=await infer(rpc,session,dir,text);
    }catch{
      if(signal?.aborted)throw signal.reason;
      if(abort.aborted)throw Error('私人助理判断已停止或超时，本次未自动回复。');
      invalid();
    }finally{
      abort.removeEventListener('abort',close);
      try{
        await rpc?.close();
        if(original){
          const current=lstatSync(dir,{bigint:true});
          if(current.dev===original.dev&&current.ino===original.ino&&current.isDirectory())
            rmSync(dir,{recursive:true,force:true});
        }
      }finally{
        this.#active.delete(stop);
        finished();
      }
    }
    // A shutdown or channel switch can race the final child process exit.
    abort.throwIfAborted();
    return result;
  }
  async close(){
    const pending=[...this.#active.values()];
    for(const stop of this.#active.keys())stop.abort();
    await Promise.allSettled(pending);
  }
}
