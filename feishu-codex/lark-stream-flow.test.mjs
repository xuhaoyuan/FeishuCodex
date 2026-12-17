import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {Bridge,storeState} from './bridge.mjs';

const owner='ou_owner',chatId='oc_local';
const draft='已经检查当前工作区里的文件和测试记录，先把这次检查的主要发现整理出来。';
const answer=draft+'第二轮核对已结束，以下是本次的完整答复。';
async function until(predicate){
  const end=performance.now()+3000;
  while(!predicate()){
    if(performance.now()>end)assert.fail('stream did not settle');
    await wait(2);
  }
}

// Use real routing, result caching and stream scheduling, with a controllable
// fake answer source. No subprocess, CLI profile or network is involved.
function fixture(t,{fail={},engine='codex'}={}){
  const cwd=realpathSync(mkdtempSync(join(tmpdir(),'agentlink-stream-')));
  const store=storeState(join(cwd,'state.json'));
  const calls=[],sends=[],runs=[],cards=[],edits=[],logs=[];
  const receipt=messageId=>({messageId,chatId});
  let seq=0,bridge;
  async function send(method,text,parent){
    sends.push({method,text,parent});
    return receipt('om_sent_'+sends.length);
  }
  async function stream(stage,parent,text){
    const result=stage==='open'?receipt('om_stream_'+seq):parent;
    calls.push({stage,parent,text,result});
    if(fail[stage])throw fail[stage];
    return result;
  }
  const transport={
    panels:true,
    openStream:(id,text)=>stream('open',id,text),
    updateStream:(s,text,{done}={})=>stream(done?'finish':'update',s,text),
    reply:(id,text)=>send('reply',text,id),send:text=>send('send',text),post:json=>send('post',json),
    async card(card){return receipt('om_card_'+cards.push(card))},
    async updateCard(id,card){edits.push({id,card})},
  };
  const agent={
    async run(input){
      const p=Promise.withResolvers();
      input.signal.addEventListener('abort',()=>p.reject(input.signal.reason),{once:true});
      runs.push({...input,finish:text=>p.resolve({text,threadId:'thread_local'})});
      return p.promise;
    },async close(){},
  };
  const create=()=>new Bridge({owner,projects:[{cwd,name:'Demo'}],channel:'feishu',engine,store,agent,transport,
    inboxBase:cwd,progressOptions:{streamDelay:5,streamInterval:10},log:event=>logs.push(event)});
  bridge=create();
  async function close(){await bridge.close();await bridge.job}
  t.after(async()=>{
    try{
      await close();
      assert(!logs.includes('route_error'));
      assert.doesNotMatch(JSON.stringify([logs,store.read()]),/主要发现|private-fixture|完整答复/);
    }finally{rmSync(cwd,{recursive:true,force:true})}
  });
  const msg=(content,extra={})=>bridge.receive({senderId:owner,chatId,chatType:'p2p',senderType:'user',
    rawContentType:'text',content,createTime:Date.now(),messageId:'om_input_'+ ++seq,...extra});
  async function start(){
    const n=runs.length;
    await msg('请检查项目');
    assert.equal(runs.length,n+1);
    return runs[n];
  }
  async function preview(){
    const run=await start(),count=calls.length;
    run.onAnswerDelta(draft);
    await until(()=>calls.length>count);
    return run;
  }
  async function finish(text){runs.at(-1).finish(text);await bridge.job}
  return {get bridge(){return bridge},async restart(){await close();bridge=create()},
    store,msg,start,preview,finish,calls,sends,runs,cards,edits,logs};
}

test('short or immediately completed replies use the original message, never a transient stream',async t=>{
  const h=fixture(t);
  const first=await h.start();
  first.onAnswerDelta('已完成');
  await wait(25);
  await h.finish('已完成');
  const second=await h.start();
  second.onAnswerDelta(draft);
  await h.finish(answer);
  assert.deepEqual(h.calls,[]);
  assert.deepEqual(h.sends,[{method:'reply',text:'已完成',parent:'om_input_1'},
    {method:'reply',text:answer,parent:'om_input_2'}]);
});

test('cumulative answer updates use the same card, and /结果 alone repeats the full answer',async t=>{
  const h=fixture(t);
  const run=await h.preview();
  run.onAnswerDelta(answer);
  await until(()=>h.calls.length===2);
  await h.finish(answer);
  assert.deepEqual(h.calls.map(x=>x.stage),['open','update','finish']);
  const [open,update,done]=h.calls;
  assert.equal(open.parent,'om_input_1');
  assert.equal(update.parent,open.result);
  assert.equal(done.parent,open.result);
  assert(update.text.startsWith(open.text)&&update.text.length>open.text.length);
  assert(answer.startsWith(update.text));
  assert.equal(done.text,answer);
  assert.deepEqual(h.sends,[]);
  assert(h.logs.includes('result_delivered'));
  await h.msg('/结果');
  assert.deepEqual(h.sends.map(x=>x.text),[answer]);
  assert.equal(h.runs.length,1);
  assert.equal(h.calls.length,3);
});

test('long stream sends only the remaining segments even when the closing PATCH failed',async t=>{
  const long=answer+'🍊'.repeat(3200)+'余'.repeat(3300)+'结束';
  for(const finish of [undefined,Object.assign(Error('private-fixture'),{contentDelivered:true})]){
    const h=fixture(t,{fail:{finish}});
    const run=await h.preview();
    run.onAnswerDelta(long);
    await h.finish(long);
    assert.equal(h.logs.includes('stream_close_failed'),!!finish);
    assert.equal(h.logs.includes('stream_finished'),!finish);
    const first=h.calls.at(-1);
    assert.equal(first.stage,'finish');
    assert.equal(Array.from(first.text).length,3200);
    assert.deepEqual(h.sends.map(x=>x.method),['send','send']);
    assert.equal(first.text+h.sends.map(x=>x.text).join(''),long);
    assert.equal(h.runs.length,1);
    assert(h.logs.includes('result_delivered'));
  }
});

test('the streaming preference survives restarts independently of progress cards',async t=>{
  const h=fixture(t,{engine:'antigravity'});
  await h.msg('/流式 关闭');
  await h.restart();
  assert.equal(h.store.read().larkStream,false);
  assert.equal((await h.start()).onAnswerDelta,undefined);
  await h.finish(answer);
  assert.equal(h.sends.at(-1).method,'reply');
  assert.deepEqual(h.calls,[]);
  await h.msg('/进度 关闭');
  await h.msg('/流式 开启');
  await h.restart();
  assert.equal(h.store.read().larkStream,true);
  assert.equal(h.store.read().larkProgress,false);
  await h.preview();
  await h.finish(answer);
  assert.deepEqual(h.calls.map(x=>x.stage),['open','finish']);
  assert.equal(h.runs.length,2);
});

test('stopping an active stream clears its preview, drops late deltas and does not cache an answer',async t=>{
  const h=fixture(t);
  const run=await h.preview();
  await h.msg('/停止');
  await h.bridge.job;
  assert(run.signal.aborted);
  run.onAnswerDelta(answer);
  await wait(25);
  assert.deepEqual(h.calls.map(x=>x.stage),['open','finish']);
  assert.match(h.calls.at(-1).text,/停止/);
  await h.msg('/结果');
  assert.match(h.sends.at(-1).text,/没有可取回/);
  assert.equal(h.runs.length,1);
  assert(!h.logs.includes('result_delivered'));
});

test('only a definite stream rejection allows fallback, uncertain delivery waits for /结果',async t=>{
  for(const stage of ['open','finish']){
    for(const definite of [true,false]){
      const h=fixture(t,{fail:{[stage]:Object.assign(Error('private-fixture'),{definite})}});
      await h.preview();
      await h.finish(answer);
      assert.deepEqual(h.calls.map(x=>x.stage),stage==='open'?['open']:['open','finish']);
      assert.equal(h.logs.includes('result_delivered'),definite);
      assert.deepEqual(h.sends.map(x=>x.method),definite?['reply']:[]);
      if(!definite){
        assert(h.logs.includes('stream_uncertain'));
        await h.msg('/结果');
      }
      assert.deepEqual(h.sends.map(x=>x.text),[answer]);
      assert.equal(h.runs.length,1);
    }
  }
});

test('an interrupted preview only receives an explicit final write to the original card',async t=>{
  const h=fixture(t,{fail:{update:Error('private-fixture')}});
  const run=await h.preview();
  run.onAnswerDelta(answer);
  await until(()=>h.logs.includes('stream_unavailable'));
  run.onAnswerDelta(answer+'后续内容');
  await h.finish(answer);
  assert.deepEqual(h.calls.map(x=>x.stage),['open','update','finish']);
  assert.equal(h.calls.at(-1).parent,h.calls[0].result);
  assert.equal(h.calls.at(-1).text,answer);
  assert.deepEqual(h.sends,[]);
});

test('approval hides the preview and the stream receipt cannot stand in for the approval card',async t=>{
  const h=fixture(t);
  const run=await h.preview();
  const requested=run.onApproval({kind:'command',cwd:run.cwd,command:'echo example'});
  await until(()=>h.bridge.pending?.delivered&&h.calls.length===2);
  assert.match(h.calls[1].text,/收起/);
  run.onAnswerDelta('private-fixture '+answer);
  const button=h.cards[0].elements.find(x=>x.actions).actions[0].value;
  const click=messageId=>h.bridge.receive({senderId:owner,chatId,kind:'approval',messageId,
    createTime:Date.now(),eventId:'event-'+messageId,nonce:button.nonce,decision:'approve'});
  assert.equal(click(h.calls[0].result.messageId),false);
  assert.equal(h.bridge.activity,'approval');
  click('om_card_1');
  assert.equal(await requested,true);
  await h.finish(answer);
  assert.deepEqual(h.edits.map(x=>x.id),['om_card_1']);
  assert.deepEqual(h.calls.map(x=>x.stage),['open','update','finish']);
  assert.equal(h.calls.at(-1).text,answer);
  assert.doesNotMatch(JSON.stringify(h.calls),/private-fixture|echo example|批准|拒绝/);
  assert.equal(h.runs.length,1);
});

test('a sensitive cumulative delta retracts an existing preview and never enters the result cache',async t=>{
  const h=fixture(t);
  const run=await h.preview();
  const sensitive=answer+' password=private-fixture';
  run.onAnswerDelta(sensitive);
  await until(()=>h.calls.length===2);
  await h.finish(sensitive);
  await h.msg('/结果');
  assert.match(h.calls[1].text,/收起/);
  assert.match(h.calls.at(-1).text,/凭据/);
  assert.doesNotMatch(JSON.stringify([h.calls,h.sends]),/private-fixture|password/);
});

test('/测试流式 updates exactly one synthetic card and never starts or selects a conversation',async t=>{
  const h=fixture(t);
  await h.msg('/测试流式');
  await h.bridge.job;
  assert.deepEqual(h.calls.map(x=>x.stage),['open','update','finish']);
  assert.equal(h.calls[0].parent,'om_input_1');
  assert.equal(h.calls[1].parent,h.calls[0].result);
  assert.equal(h.calls[2].parent,h.calls[0].result);
  assert.match(h.calls[2].text,/1\/3.*2\/3.*3\/3/s);
  assert.deepEqual(h.sends,[]);
  assert.equal(h.bridge.id,undefined);
  await h.msg('/结果');
  assert.match(h.sends.at(-1).text,/没有可取回/);
  assert.equal(h.runs.length,0);
});

test('a cancelled /测试流式 closes the synthetic card and leaves the previous answer intact',async t=>{
  const h=fixture(t);
  await h.start();
  await h.finish(answer);
  await h.msg('/测试流式');
  await until(()=>h.logs.includes('stream_started'));
  await h.msg('/停止');
  await h.bridge.job;
  assert.deepEqual(h.calls.map(x=>x.stage),['open','finish']);
  assert.match(h.calls.at(-1).text,/停止/);
  assert.equal(h.bridge.activity,'idle');
  await h.msg('/结果');
  assert.equal(h.sends.at(-1).text,answer);
  assert.equal(h.runs.length,1);
});

test('/测试流式 reports a rejected card but does not duplicate an unconfirmed send',async t=>{
  for(const definite of [true,false]){
    const h=fixture(t,{fail:{open:Object.assign(Error('private-fixture'),{definite})}});
    await h.msg('/测试流式');
    await h.bridge.job;
    assert.deepEqual(h.calls.map(x=>x.stage),['open']);
    assert.equal(h.sends.length,definite?1:0);
    if(definite)assert.match(h.sends[0].text,/权限/);
    assert.equal(h.runs.length,0);
    assert.equal(h.bridge.activity,'idle');
  }
});


test('finishing or hiding while creating the first card prevents a stale preview without suppressing the final IM',async t=>{
  for(const hide of [true,false]){
    const h=fixture(t);
    let started=false;
    h.bridge.transport.openStream=async(id,text,{signal})=>{
      started=true;
      await wait(2000,undefined,{signal}).catch(()=>signal.throwIfAborted());
      assert.fail('preview not aborted');
    };
    const run=await h.start();
    run.onAnswerDelta(draft);
    await until(()=>started);
    if(hide)run.onAnswerDelta('');
    await h.finish(answer);
    assert.deepEqual(h.sends.map(x=>x.text),[answer]);
    assert(!h.logs.includes('stream_uncertain'));
    assert(!h.logs.includes('stream_started'));
  }
});
