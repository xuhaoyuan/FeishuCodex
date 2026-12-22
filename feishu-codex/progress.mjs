import {randomUUID} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';

const names=new Set(['构建','测试','检查文件','运行命令','修改文件','查询资料','搜索网络','生成图片','查看图片','整理上下文']);
export const isToolStage=name=>names.has(name);
const statuses=new Set(['completed','failed','blocked','unknown']);

// At most one visible step at a time. No general command, path or tool output
// crosses this boundary. The inputs and the iLink IDs are deliberately distinct.
export function taskProgress(transport,log,{delay=12000,interval=8000}={}){
  const runId=randomUUID(),controller=new AbortController();
  let pending,closed=false,failed=false,next=0,count=0,queue=Promise.resolve();
  function write(item){
    queue=queue.then(async()=>{
      if(!failed&&!controller.signal.aborted)
        await transport.progress({...item,create_time_ms:Date.now()},runId,controller.signal);
    }).catch(()=>{failed=true;if(!controller.signal.aborted)log('progress_unavailable')});
  }
  function finish(status){
    const step=pending;
    if(!step)return;
    clearTimeout(step.timer);
    pending=undefined;
    if(step.sent){
      write({type:12,is_completed:true,tool_call_result_item:{
        ...step.info,status:statuses.has(status)?status:'unknown'}});
    }
  }
  function onTool({id,name,phase,status}){
    if(closed||failed||typeof id!=='string'||!id)return;
    if(phase==='end'){
      if(pending?.id===id)finish(status);
      return;
    }
    if(phase!=='start'||!isToolStage(name)||pending||Date.now()<next||count>=6)return;
    const step=pending={id,info:{tool_name:name,tool_call_id:randomUUID()}};
    step.timer=setTimeout(()=>{
      if(pending!==step||closed||failed)return;
      next=Date.now()+interval;
      count++;
      step.sent=true;
      write({type:11,is_completed:false,tool_call_start_item:step.info});
    },delay);
    step.timer.unref?.();
  }
  // Keep plain replies free of a run ID when no native event was sent.
  function discardPending(){if(pending&&!pending.sent)finish('unknown')}
  return {get runId(){return count?runId:undefined},onTool,finish,discardPending,async close(){
    if(closed)return;
    closed=true;
    finish('unknown');
    // Keep the final answer independent of the optional UI.
    await Promise.race([queue,wait(600,undefined,{ref:false})]);
    controller.abort();
  }};
}
