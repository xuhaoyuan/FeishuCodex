import {setTimeout as wait} from 'node:timers/promises';
import {splitReply} from './lark-format.mjs';

// Keep incomplete words, credentials and XML-like metadata out of previews.
// Provider adapters supply cumulative, user-visible answer text, never raw RPC.
function prefix(text){
  const visible=text.split('<',1)[0].trimStart();
  // Leave enough room for the final paragraph-aware split. Do not stream an
  // ASCII word, URL or credential fragment that may still grow in the next delta.
  const chars=Array.from(visible.slice(0,6400));
  const n=Math.min(2800,chars.length-12);
  if(n<8)return '';
  return chars.slice(0,n).join('').replace(/[\x21-\x7e]+$/u,'').trimEnd();
}

export function answerStream({transport,replyTo,chatId,suspect,log,signal,settle=240,interval=750}){
  if(!replyTo||typeof transport.openStream!=='function'||typeof transport.updateStream!=='function')return;
  const opening=new AbortController();
  const openSignal=AbortSignal.any([signal,opening.signal]);
  let receipt,attempt,latest='',sent='',timer,blocked=false,failed=false,uncertain=false;
  let next=0,closed=false,redact=false;
  const unavailable='预览已收起，等待完整答复。';
  function schedule(){
    if(timer||attempt||closed||failed||signal.aborted||(!redact&&(!latest||blocked)))return;
    timer=setTimeout(flush,redact?0:Math.max(0,receipt?next-Date.now():settle));
    timer.unref?.();
  }
  function flush(){
    timer=undefined;
    if(closed||failed||signal.aborted)return;
    const part=redact?unavailable:prefix(latest);
    latest='';redact=false;
    if(!part||part===sent||(!receipt&&blocked))return;
    next=Date.now()+interval;
    attempt=Promise.resolve().then(async()=>{
      if(closed||signal.aborted||(blocked&&part!==unavailable))return;
      if(!receipt){
        const opened=await transport.openStream(replyTo,part,{signal:openSignal});
        if(opened?.chatId!==chatId||!/^om_[\w-]+$/.test(opened.messageId))throw Error('invalid_stream');
        receipt=opened;
        log('stream_started');
      }else{
        await transport.updateStream(receipt,part);
        log('stream_updated');
      }
      sent=part;
    }).catch(error=>{
      // Only a cancellation acknowledged before the IM was sent is safe.
      if(openSignal.aborted&&error===openSignal.reason)return;
      failed=true;
      uncertain=!receipt&&error?.definite!==true;
      log(uncertain?'stream_uncertain':'stream_unavailable');
    }).finally(()=>{attempt=undefined;schedule()});
  }
  function hide(){
    if(blocked||closed)return;
    blocked=true;latest='';opening.abort();
    clearTimeout(timer);timer=undefined;
    if(receipt||attempt){redact=true;schedule()}
  }
  function update(value){
    if(closed||blocked||signal.aborted)return;
    if(typeof value!=='string'||!value||value.length>128000)return hide();
    // Recheck the complete prefix at flush time instead of ever sending an
    // individual token. Do not log untrusted text or pass it to the CLI here.
    if(suspect.test(value)||/[\x00-\x08\x0b\x0c\x0e-\x1f\u202a-\u202e\u2066-\u2069]/u.test(value)||
       /(?:批准|拒绝|approve|deny)\s+[0-9a-f]{8}\b|<\/?(?:analysis|think|tool_call)\b/i.test(value))return hide();
    if(!failed){latest=value;schedule()}
  }
  async function finish(text){
    if(closed)return;
    closed=true;clearTimeout(timer);latest='';opening.abort();
    await attempt;
    if(uncertain)throw Error('stream_uncertain');
    if(!receipt)return;
    const cancelled=!text||signal.aborted;
    const part=cancelled?'本轮已停止，预览已收起。':splitReply(text)[0];
    try{
      await transport.updateStream(receipt,part,{done:true});
      log('stream_finished');
    }
    catch(error){
      if(!error?.contentDelivered){
        if(error?.definite===true){log('stream_unavailable');return}
        log('stream_uncertain');throw Error('stream_uncertain');
      }
      log('stream_close_failed');
    }
    if(!cancelled)return {messageId:receipt.messageId,part,rest:text.slice(part.length)};
  }
  return {update,hide,finish};
}

// This diagnostic uses the real card path and fixed strings only. It never
// starts an agent, saves a result, touches a project or changes a conversation.
export async function testStream({transport,replyTo,chatId,signal,log,delay=950}){
  const one='流式回复测试 · 1/3\n已建立回复卡片。';
  const two=one+'\n2/3  正在原卡片中追加文字。';
  const end=two+'\n3/3  测试完成，未调用智能体。';
  let receipt;
  try{
    signal.throwIfAborted();
    receipt=await transport.openStream(replyTo,one,{signal});
    if(receipt?.chatId!==chatId||!/^om_[\w-]+$/.test(receipt.messageId)){receipt=null;throw Error()}
    log('stream_started');
    await wait(delay,undefined,{signal});
    await transport.updateStream(receipt,two);log('stream_updated');
    await wait(delay,undefined,{signal});
    await transport.updateStream(receipt,end,{done:true});log('stream_finished');
  }catch(error){
    if(receipt&&!error?.contentDelivered){
      await transport.updateStream(receipt,signal.aborted?'流式测试已停止。':'本轮测试没有完成。',{done:true}).catch(()=>{});
    }
    if(error?.contentDelivered){log('stream_close_failed');return}
    if(!signal.aborted)throw error;
  }
}
