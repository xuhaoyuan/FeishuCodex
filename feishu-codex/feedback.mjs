import {AsyncResource} from 'node:async_hooks';
import {createHash} from 'node:crypto';

// A separate channel for completed, public Codex updates. No text is
// synthesized from the prompt, a timer, command names or tool results.
export function taskFeedback({send,filter,log,enabled=true,settle=250,spacing=2500}){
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
    enable(value){enabled=value;if(!value)discard()},
    pause(){paused=true;discard()},
    resume(){paused=false},
    close(){closed=true;discard();recent.clear()}
  };
}
