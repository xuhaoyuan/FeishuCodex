import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {wechatAssistant} from './feedback.mjs';
import {Codex} from './codex.mjs';

// This stdio process is the only CLI used in these tests.
async function peer(mode) {
  if(process.argv.includes('--print-startup-config'))return;
  const {createInterface}=await import('node:readline');
  const {appendFileSync}=await import('node:fs');
  const cwd=process.cwd(),threadId=mode==='fork'?'branch':'thread',turnId='current';
  const send=value=>console.log(JSON.stringify(value));
  const emit=(method,fields)=>send({method,params:{threadId,turnId,...fields}});
  const note=(id,extra={})=>({id,type:'agentMessage',phase:'commentary',text:id,...extra});
  const complete=(id,extra,route)=>emit('item/completed',{item:note(id,extra),...route});
  const finish=()=>emit('turn/completed',{turn:{id:turnId,status:'completed',items:[
    note('history'), note('answer',{phase:'final_answer',text:'done'})]}});
  let pendingRead,wxTyping;
  for await(const line of createInterface({input:process.stdin})){
    const {method,params:p,id,result}=JSON.parse(line);
    const reply=result=>send({id,result});
    if(method)appendFileSync('requests',JSON.stringify({method,p})+'\n');
    if(method==='initialize'||method==='thread/section/move')reply({});
    if(method==='threadSection/list')reply({data:[{id:'fs',name:'FeishuCodex'},{id:'wx',name:'WechatCodex'}]});
    if(method==='config/read'){
      if(mode==='timeout')pendingRead=id;
      else if(mode==='unsupported')send({id,error:{code:-32601,message:'private config error'}});
      else if(mode==='missing')reply({});
      else reply({config:{developer_instructions:mode==='empty'?null:mode==='invalid'?true:' original\n',
        unrelated:'private fixture'},origins:{}});
    }
    if(method==='thread/list')reply({data:[{id:'thread',cwd,status:{type:'idle'}}]});
    if(method==='thread/turns/list')reply({data:[{id:'previous',status:'completed',itemsView:'notLoaded'}]});
    if(['thread/start','thread/resume','thread/fork'].includes(method)){
      if(mode==='wx')wxTyping=p.developerInstructions.match(/\[\[AL:[a-f0-9]+:Typing\]\]/)[0];
      if(mode==='fork' && method==='thread/resume'){
        send({id,error:{code:-32600,message:'already has an active writer'}});
        continue;
      }
      if(pendingRead)send({id:pendingRead,result:{config:{developer_instructions:'late'}}});
      complete('before turn');
      reply({thread:{id:threadId,cwd,status:{type:'idle'},forkedFromId:mode==='fork'?'thread':undefined},cwd,
        approvalPolicy:'on-request',approvalsReviewer:'user',
        runtimeWorkspaceRoots:[cwd],sandbox:{type:'workspaceWrite',writableRoots:[],networkAccess:false}});
    }
    if(method==='turn/start'){
      complete('old turn',{}, {turnId:'old'});
      complete('old thread',{}, {threadId:'other'});
      complete('live',{}, {completedAtMs:Date.now()});
      reply({turn:{id:turnId,status:mode==='terminal'?'completed':'inProgress'}});
      complete('live',{text:'duplicate'});
      if(mode==='wx'){
        const progress=wxTyping.replace(':Typing',':Progress');
        complete('old-wx',{text:wxTyping},{turnId:'old'});
        complete('user',{text:wxTyping,type:'userMessage'});
        complete('command',{text:wxTyping,type:'commandExecution'});
        complete('hidden',{hidden:true,text:wxTyping});
        complete('old-note',{text:wxTyping},{completedAtMs:Date.now()-60000});
        complete('masked',{text:wxTyping,moderation:{moderated:true}});
        complete('live-wx',{text:progress});
        complete('note',{text:wxTyping.replace(':Typing',':Note')+' 已完成检查。'});
        emit('item/started',{item:note('answer',{phase:'final_answer',text:''})});
        complete('late-wx',{text:wxTyping});
      }
      if(mode==='approval'){
        send({id:'req',method:'item/commandExecution/requestApproval',params:{threadId,turnId,cwd,command:'fixture'}});
        complete('during');
        emit('item/started',{item:note('paused')});
        emit('item/agentMessage/delta',{itemId:'pending',delta:'not a note'});
        emit('item/started',{item:{id:'barrier',type:'webSearch'}});
        continue;
      }
      if(mode==='abort')continue;
      if(mode==='filter'){
        for(const [i,fields] of [{hidden:true},{moderation:{moderated:true}},{questions:[]},
          {delivery:'async'},{moderation:{moderated:false,display:{mode:'hide'}}}].entries()){
          complete('bad'+i,fields);
          complete('bad'+i);
          emit('item/started',{item:note('masked'+i,fields)});
          complete('masked'+i);
        }
        emit('item/agentMessage/delta',{itemId:'secret',hidden:true,delta:'hidden'});
        complete('secret');
        complete('wrong phase',{phase:'unknown'});
        complete('tool',{type:'commandExecution'});
        complete('user',{type:'userMessage'});
        complete('stale',{}, {completedAtMs:Date.now()-60000});
        complete('stale');
        complete('future',{}, {completedAtMs:Date.now()+60000});
        complete('invalid',{}, {completedAtMs:'bad'});
        complete('public',{text:'  ok  '});
        emit('item/started',{item:note('answer',{phase:'final_answer',text:''})});
        complete('during answer');
      }
      if(mode==='moderation')emit('turn/moderationMetadata',{metadata:{blocked:true}});
      complete('another');
      finish();
      complete('late');
    }
    if(id==='req'){
      if(result?.decision!=='decline')throw Error('unexpected permission');
      for(const key of ['during','paused','pending','resumed'])complete(key);
      finish();
    }
    if(method==='turn/interrupt'){complete('interrupted');reply({});}
  }
}

function fixture(t,mode,channel='feishu') {
  const cwd=realpathSync(mkdtempSync(join(tmpdir(),'codex-feedback-'))),bin=join(cwd,'peer.mjs');
  writeFileSync(bin,'#!'+process.execPath+'\nawait ('+peer.toString()+')('+JSON.stringify(mode)+');\n',{mode:0o700});
  const adapter=new Codex({bin,channel});
  t.after(async()=>{await adapter.close();rmSync(cwd,{recursive:true,force:true})});
  const hints=[],notes=[];
  const feishuFeedback={instructions:'feedback policy',commentary(text){hints.push(text)}};
  const run=(options={})=>adapter.run({cwd,threadId:['resume','fork'].includes(mode)?'thread':undefined,
    text:'original user input',signal:AbortSignal.timeout(6000),feishuFeedback,
    onCommentary:text=>notes.push(text),...options});
  const requests=()=>readFileSync(join(cwd,'requests'),'utf8').trim().split('\n').map(JSON.parse);
  return {cwd,run,hints,notes,requests};
}

test('Feishu merges project instructions for start, resume and verified fork without changing the prompt',async t=>{
  for(const mode of ['start','empty','resume','fork']){
    const f=fixture(t,mode);
    const result=await f.run();
    assert.equal(result.text,'done');
    assert.equal(result.threadId,mode==='fork'?'branch':'thread');
    const calls=f.requests();
    assert.deepEqual(calls.filter(x=>x.method==='config/read').map(x=>x.p),[{cwd:f.cwd,includeLayers:false}]);
    const opened=calls.filter(x=>['thread/start','thread/resume','thread/fork'].includes(x.method));
    assert.deepEqual(opened.map(x=>x.method),mode==='fork'?['thread/resume','thread/fork']:
      [mode==='resume'?'thread/resume':'thread/start']);
    for(const {p} of opened){
      assert.equal(p.developerInstructions,(mode==='empty'?'':' original\n\n\n')+'feedback policy');
      assert.equal(p.approvalsReviewer,'user');
      assert.equal(p.approvalPolicy,'on-request');
      assert.equal(p.sandbox,'workspace-write');
      assert.equal(p.config['sandbox_workspace_write.network_access'],false);
    }
    assert.doesNotMatch(JSON.stringify(calls),/private fixture/);
    assert.deepEqual(calls.filter(x=>x.method==='turn/start').map(x=>x.p.input),[[{type:'text',text:'original user input'}]]);
    assert.deepEqual(f.hints,['live','another']);
    assert.deepEqual(f.notes,[]);
  }
});

test('unsupported, malformed and timed-out configuration reads disable hints while the ordinary turn proceeds once',async t=>{
  for(const mode of ['unsupported','missing','invalid','timeout']){
    const f=fixture(t,mode);
    assert.equal((await f.run()).text,'done');
    assert.deepEqual(f.hints,[]);
    const calls=f.requests();
    assert.equal(calls.filter(x=>x.method==='turn/start').length,1);
    assert(!calls.some(x=>x.p && Object.hasOwn(x.p,'developerInstructions')));
  }
});

test('other channels and opted-out Feishu neither request config nor receive Feishu hints',async t=>{
  for(const channel of ['wechat',null,'feishu']){
    const f=fixture(t,'start',channel);
    assert.equal((await f.run(channel==='feishu'?{feishuFeedback:undefined}:{})).text,'done');
    assert.deepEqual(f.hints,[]);
    assert.deepEqual(f.notes,channel==='wechat'?['live','another']:[]);
    assert(!f.requests().some(x=>x.method==='config/read'||x.p && Object.hasOwn(x.p,'developerInstructions')));
  }
});

test('Feishu accepts only completed, fresh public commentary before the final answer',async t=>{
  for(const [mode,expected] of [['filter',['live','ok']],['terminal',[]],['moderation',['live']]]){
    const f=fixture(t,mode);
    assert.equal((await f.run()).text,'done');
    assert.deepEqual(f.hints,expected);
    assert.deepEqual(f.notes,[]);
  }
});

test('approval suppresses Feishu hints including delayed starts, deltas and repeated completions',async t=>{
  const f=fixture(t,'approval'),barrier=Promise.withResolvers();
  const result=await f.run({onApproval:async()=>{await barrier.promise;return false},
    onStage:event=>{if(event.phase==='start')barrier.resolve()}});
  assert.equal(result.text,'done');
  assert.deepEqual(f.hints,['live','resumed']);
});

test('interruption blocks late hints and a failed observer never blocks the answer',async t=>{
  const f=fixture(t,'abort'),ctl=new AbortController();
  await assert.rejects(f.run({signal:AbortSignal.any([ctl.signal,AbortSignal.timeout(5000)]),
    onSteerReady(fn){if(fn)ctl.abort()}}),{name:'AbortError'});
  assert.deepEqual(f.hints,['live']);
  const g=fixture(t,'start');
  const result=await g.run({feishuFeedback:{instructions:'hints',commentary(text){
    if(text==='live')throw Error('observer failed');
    return new Promise(()=>{});
  }}});
  assert.equal(result.text,'done');
});

test('WeChat Codex merges local policy and acts only on fresh same-turn, public commentary',async t=>{
  for(const mode of ['wx','unsupported']){
    const f=fixture(t,mode,'wechat'),actions=[];
    const wechatFeedback=wechatAssistant({engine:'codex',typing:true,progress:true,notes:true,
      request:(name,text)=>actions.push([name,text])});
    assert.equal((await f.run({wechatFeedback})).text,'done');
    assert.deepEqual([...f.hints,...f.notes],[]);
    const calls=f.requests();
    assert.equal(calls.filter(x=>x.method==='config/read').length,1);
    const start=calls.find(x=>x.method==='thread/start').p;
    assert.equal(start.developerInstructions,mode==='wx'?' original\n\n\n'+wechatFeedback.instructions:undefined);
    assert.equal(start.approvalsReviewer,'user');
    assert.equal(start.sandbox,'workspace-write');
    assert.deepEqual(calls.filter(x=>x.method==='turn/start').map(x=>x.p.input),[[{type:'text',text:'original user input'}]]);
    assert.deepEqual(actions,mode==='wx'?[['Progress',''],['Note','已完成检查。']]:[]);
  }
});

test('file proposals retain original project instructions even when feedback is disabled',async t=>{
  const {fileIntent}=await import('./delivery.mjs');
  for(const channel of ['feishu','wechat']){
    for(const mode of ['start','resume','fork','missing']){
      const f=fixture(t,mode,channel),fileInstructions=fileIntent(false).instructions;
      const result=await f.run({feishuFeedback:undefined,wechatFeedback:undefined,fileInstructions});
      assert.equal(result.text,'done');
      const requests=f.requests();
      const opens=requests.filter(x=>['thread/start','thread/resume','thread/fork'].includes(x.method));
      assert.ok(opens.length>0);
      for (const {p} of opens){
        assert.equal(p.developerInstructions,mode==='missing'?undefined:' original\n\n\n'+fileInstructions);
        assert.equal(p.approvalPolicy,'on-request');
        assert.equal(p.sandbox,'workspace-write');
      }
      assert.deepEqual(f.hints,[]);
      assert.deepEqual(requests.filter(x=>x.method==='turn/start').map(x=>x.p.input[0].text),['original user input']);
    }
  }
});
