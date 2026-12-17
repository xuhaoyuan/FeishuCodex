import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {Bridge,storeState} from './bridge.mjs';

const owner='ou_owner',chatId='oc_local',delay=12;
async function until(test){
  const deadline=performance.now()+2500;
  while(!test()){
    assert.ok(performance.now()<deadline,'expected bridge event was not received');
    await wait(3);
  }
}

// Exercise real routing, task lifetime, panel updates and answer delivery.
// The synthetic agent can deliberately retain callbacks past a turn boundary.
function fixture(t,engine='codex'){
  const cwd=realpathSync(mkdtempSync(join(tmpdir(),'agentlink-assistant-')));
  const store=storeState(join(cwd,'state.json'));
  const runs=[],reactions=[],cards=[],edits=[],sends=[],previews=[],logs=[];
  const receipt=messageId=>({chatId,messageId});
  let sequence=0;
  const transport={
    panels:true,
    async react(id,emoji){reactions.push({id,emoji});return 'reaction'},
    async unreact(){},
    async card(card){return receipt('om_card_'+cards.push(card))},
    async updateCard(id,card,options){edits.push({id,card,options})},
    async send(text){return receipt('om_send_'+sends.push(text))},
    async reply(id,text){return receipt('om_reply_'+sends.push(text))},
    async post(text){return receipt('om_post_'+sends.push(text))},
    async openStream(id,text){previews.push(text);return receipt('om_preview')},
    async updateStream(id,text){previews.push(text)},
  };
  const agent={
    async run(input){
      const p=Promise.withResolvers();
      input.signal.addEventListener('abort',()=>p.reject(input.signal.reason),{once:true});
      runs.push({...input,finish:text=>p.resolve({text,threadId:'local_thread'})});
      return p.promise;
    },
    async close(){},
  };
  const create=()=>new Bridge({owner,projects:[{cwd,name:'Demo'}],channel:'feishu',engine,store,agent,transport,
    inboxBase:cwd,progressDelay:delay,progressOptions:{interval:5,streamDelay:5,streamInterval:5},
    log:event=>logs.push(event)});
  let bridge=create();
  async function close(){await bridge.close();await bridge.job}
  t.after(async()=>{
    try{
      await close();
      assert(!logs.includes('route_error'));
      assert.doesNotMatch(JSON.stringify([store.read(),logs,sends,cards,edits,previews]),/\[\[AL:|private-failure/);
    }finally{rmSync(cwd,{recursive:true,force:true})}
  });
  const msg=content=>bridge.receive({senderId:owner,chatId,chatType:'p2p',senderType:'user',
    rawContentType:'text',content,createTime:Date.now(),messageId:'om_input_'+ ++sequence});
  async function start(text='帮我整理一下'){
    const n=runs.length;
    await msg(text);
    assert.equal(runs.length,n+1);
    return runs[n];
  }
  async function finish(text='已整理'){runs.at(-1).finish(text);await bridge.job}
  return {get bridge(){return bridge},async restart(){await close();bridge=create()},
    transport,msg,start,finish,runs,reactions,cards,edits,sends,previews,logs};
}

function cue(run,action){
  const feedback=run.feishuFeedback;
  assert.ok(feedback,'missing optional Feishu feedback instructions');
  const match=/\[\[AL:([0-9a-f]{8}):Get\]\]/.exec(feedback.instructions);
  assert.ok(match,'missing turn-specific cue');
  return '[[AL:'+match[1]+':'+action+']]';
}
function choose(run,action){run.feishuFeedback.commentary(cue(run,action))}
function step(run,phase='start',id='tool'){run.onStage({id,phase,name:'运行命令'})}

test('slow conversation and a long tool with no assistant choice are both silent',async t=>{
  const h=fixture(t);
  const chat=await h.start('为什么天空是蓝色？');
  chat.feishuFeedback.commentary('我来解释一下。');
  await wait(delay*4);
  await h.finish('与光的散射有关。');
  const task=await h.start('帮我运行测试并构建项目');
  step(task);
  await wait(delay*4);
  await h.finish('测试通过。');
  assert.deepEqual(h.reactions,[]);
  assert.deepEqual(h.cards,[]);
  assert.deepEqual(h.sends,['与光的散射有关。','测试通过。']);
});

test('the same request can receive different reactions or none, at most once per original message',async t=>{
  const h=fixture(t);
  for(const emoji of ['Get','OnIt','OK']){
    const run=await h.start();
    choose(run,emoji);
    choose(run,emoji);
    choose(run,'Get');
    await h.finish();
  }
  await h.start();
  await h.finish();
  assert.deepEqual(h.reactions,['Get','OnIt','OK'].map((emoji,i)=>({id:'om_input_'+(i+1),emoji})));
  assert.equal(h.cards.length,0);
  assert.deepEqual(h.sends,Array(4).fill('已整理'));
});

test('progress requires both a live request and sustained work, independent of acknowledgement',async t=>{
  const h=fixture(t),run=await h.start();
  choose(run,'Progress');
  await wait(delay*4);
  assert.equal(h.cards.length,0);
  step(run);step(run,'end');
  await wait(delay*4);
  assert.equal(h.cards.length,0);
  step(run,'start','slow');
  await until(()=>h.cards.length===1);
  assert.match(h.cards[0].header.title.content,/运行命令/);
  choose(run,'Progress');
  await h.finish();
  await until(()=>h.edits.at(-1)?.options?.keep===false);
  assert.ok(h.edits.every(edit=>edit.id==='om_card_1'));
  assert.match(h.edits.at(-1).card.header.title.content,/已完成/);
  assert.equal(h.cards.length,1);
  assert.deepEqual(h.reactions,[]);
  assert.deepEqual(h.sends,['已整理']);
});

test('a failed progress card does not emit a generic fallback message or suppress the answer',async t=>{
  const h=fixture(t);
  h.transport.card=async card=>{h.cards.push(card);throw Error('private-failure')};
  const run=await h.start();
  choose(run,'Get');
  choose(run,'Progress');
  step(run);
  await until(()=>h.cards.length>0);
  await wait(delay*4);
  await h.finish();
  assert.equal(h.cards.length,1);
  assert.deepEqual(h.reactions,[{id:'om_input_1',emoji:'Get'}]);
  assert.deepEqual(h.sends,['已整理']);
});

test('user text, a stale cue, a late callback and an unknown action cannot trigger feedback',async t=>{
  const h=fixture(t);
  const old=await h.start();
  const stale=cue(old,'Get');
  await h.finish();
  const run=await h.start('请解释 '+stale);
  assert.notEqual(cue(run,'Get'),stale);
  choose(old,'Get');
  choose(old,'Progress');
  step(old);
  run.feishuFeedback.commentary(stale);
  run.feishuFeedback.commentary(cue(old,'Progress'));
  choose(run,'approve');
  choose(run,'FIRE');
  step(run);
  await wait(delay*4);
  await h.finish();
  assert.deepEqual(h.cards,[]);
  assert.deepEqual(h.reactions,[]);
  assert.deepEqual(h.sends,['已整理','已整理']);
});

test('pending approval stays separate from model signals and cannot be granted by one',async t=>{
  const h=fixture(t),run=await h.start();
  const decision=run.onApproval({kind:'command',cwd:run.cwd,command:'echo example'});
  await until(()=>h.bridge.pending?.delivered);
  choose(run,'Get');
  choose(run,'Progress');
  choose(run,'approve');
  step(run);
  await wait(delay*4);
  assert.equal(h.bridge.activity,'approval');
  assert.equal(h.cards.length,1);
  assert.match(h.cards[0].header.title.content,/审批/);
  const button=h.cards[0].elements.find(x=>x.actions).actions[1].value;
  h.bridge.receive({senderId:owner,chatId,kind:'approval',messageId:'om_card_1',createTime:Date.now(),
    eventId:'event_test',nonce:button.nonce,decision:'deny'});
  assert.equal(await decision,false);
  step(run,'start','post-approval');
  await wait(delay*4);
  await h.finish('已拒绝');
  assert.deepEqual(h.reactions,[]);
  assert.equal(h.cards.length,1);
  assert.deepEqual(h.sends,['已拒绝']);
});

test('stopping before a slow operation starts prevents any delayed reaction or progress card',async t=>{
  const h=fixture(t),run=await h.start();
  choose(run,'Progress');
  step(run);
  await h.msg('/停止');
  await h.bridge.job;
  assert(run.signal.aborted);
  choose(run,'Get');
  step(run,'start','late');
  await wait(delay*4);
  assert.deepEqual(h.cards,[]);
  assert.deepEqual(h.reactions,[]);
});

test('feedback opt-out survives restart and auto restores discretion without disabling explicit status',async t=>{
  const h=fixture(t,'antigravity');
  await h.msg('/进度 关闭');
  await h.restart();
  const quiet=await h.start();
  assert.equal(quiet.feishuFeedback,undefined);
  await wait(delay*4);
  assert.equal(h.cards.length,0);
  await h.msg('/状态');
  assert.equal(h.cards.length,1);
  await h.finish();
  await h.msg('/进度 自动');
  await h.restart();
  const resumed=await h.start();
  // ACP delivers the optional leading line in public text chunks.
  const marker=cue(resumed,'Get');
  assert.equal(resumed.feishuFeedback.chunk(marker.slice(0,9)),'');
  assert.equal(resumed.feishuFeedback.chunk(marker.slice(9)+'\n'),'');
  assert.equal(resumed.feishuFeedback.chunk('已整理'),'已整理');
  await h.finish();
  assert.deepEqual(h.reactions,[{id:'om_input_5',emoji:'Get'}]);
  assert.equal(h.cards.length,1);
});

test('a queued follow-up has its own choices even though both turns share a cancellation signal',async t=>{
  const h=fixture(t),first=await h.start();
  await h.msg('另外再检查一遍');
  first.finish('第一项完成');
  await until(()=>h.runs.length===2);
  const second=h.runs[1];
  assert.equal(first.signal,second.signal);
  choose(first,'Get');
  step(first);
  choose(first,'Progress');
  choose(second,'OK');
  await wait(delay*4);
  await h.finish('第二项完成');
  assert.deepEqual(h.reactions,[{id:'om_input_2',emoji:'OK'}]);
  assert.deepEqual(h.cards,[]);
  assert.deepEqual(h.sends,['第一项完成','第二项完成']);
});

test('an internal cue in final answer text is not a decision and cannot leak into a preview or /结果',async t=>{
  const h=fixture(t),run=await h.start();
  const text='这是给用户展示的完整回答，包含足够多的文字以运行正常的流式答复逻辑。';
  const final=cue(run,'Get')+'\n'+text;
  run.onAnswerDelta(final);
  await wait(delay*4);
  await h.finish(final);
  await h.msg('/结果');
  assert.deepEqual(h.reactions,[]);
  assert.equal(h.cards.length,0);
  assert.equal(h.sends.at(-1),text);
  assert.equal(h.runs.length,1);
});
