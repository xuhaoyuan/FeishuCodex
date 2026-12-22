import assert from 'node:assert/strict';
import {mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {Codex} from './codex.mjs';
import {Antigravity} from './antigravity.mjs';

// The only executable used by either adapter is this synthetic stdio peer.
async function peer(){
  if(process.argv.includes('--print-startup-config'))return;
  const {createInterface}=await import('node:readline');
  const acp=process.argv.includes('acp'),cwd=process.cwd();
  const threadId='thread',turnId='turn',sessionId='session';
  const send=p=>console.log(JSON.stringify(acp?{jsonrpc:'2.0',...p}:p));
  const emit=(method,fields)=>send({method,params:{threadId,turnId,...fields}});
  const final=(text='',id='answer',extra={})=>({type:'agentMessage',id,phase:'final_answer',text,...extra});
  const start=item=>emit('item/started',{item});
  const complete=item=>emit('item/completed',{item});
  const delta=(delta,extra={})=>emit('item/agentMessage/delta',{itemId:'answer',delta,...extra});
  const finish=(items=[],status='completed')=>emit('turn/completed',{turn:{id:turnId,status,items}});
  const update=(update,target=sessionId)=>send({method:'session/update',params:{sessionId:target,update}});
  const chunk=(text,content={},extra={},target)=>update({sessionUpdate:'agent_message_chunk',
    content:{type:'text',text,...content},...extra},target);
  let submitted=false;
  for await(const line of createInterface({input:process.stdin})){
    const {id,method,params:p,result}=JSON.parse(line);
    const reply=result=>send({id,result});
    if(method==='initialize')reply(acp?{protocolVersion:1,agentCapabilities:{}}:{});
    if(method==='session/new'){
      chunk('old history');
      reply({sessionId,modes:{currentModeId:'default'}});
    }
    if(method==='session/prompt'){
      if(submitted)throw Error();
      submitted=true;
      const mode=p.prompt[0].text;
      chunk('foreign',{},{},'other');
      chunk('thought',{},{sessionUpdate:'agent_thought_chunk'});
      chunk('tool',{},{sessionUpdate:'tool_call',toolCallId:'tool'});
      chunk('not a text block',{type:'image'});
      chunk('not public',{annotations:{audience:['assistant']}});
      if(mode==='whitespace'){
        chunk(' ');
        reply({stopReason:'end_turn'});
        continue;
      }
      chunk('first');
      if(mode==='interrupt')continue;
      if(mode==='private'){
        for(const flags of [{phase:'commentary'},{hidden:true},{delivery:'async'},{questions:[]},
          {moderation:{moderated:true}},{moderation:{moderated:false,display:{mode:'hide'}}},{toolCallId:'tool'}]){
          chunk('private envelope',{},flags);
          chunk('private content',flags);
        }
        chunk('malformed audience',{annotations:{audience:'user'}});
      }
      chunk(' ',{annotations:{audience:['user']}});
      chunk('second');
      reply({stopReason:mode==='refused'?'refusal':'end_turn'});
      chunk('too late');
    }
    if(method==='thread/start')reply({thread:{id:threadId,cwd},cwd,approvalPolicy:'on-request',
      approvalsReviewer:'user',runtimeWorkspaceRoots:[cwd],sandbox:{type:'workspaceWrite',writableRoots:[],networkAccess:false}});
    if(method==='threadSection/list')reply({data:[{id:'one',name:'FeishuCodex'},{id:'two',name:'WechatCodex'}]});
    if(method==='thread/section/move')reply({});
    if(method==='turn/interrupt'){delta('late');reply({});}
    if(method==='turn/start'){
      if(submitted)throw Error();
      submitted=true;
      const mode=p.input[0].text;
      if(mode==='live'||mode==='terminal'){
        start(final());
        delta('first');
      }
      reply({turn:{id:turnId,status:mode==='terminal'?'completed':'inProgress'}});
      if(mode==='live'||mode==='terminal'){
        delta('foreign',{threadId:'old'});
        delta('foreign',{turnId:'old'});
        delta('foreign',{itemId:'other'});
        emit('item/reasoning/textDelta',{itemId:'answer',delta:'thought'});
        emit('turn/moderationMetadata',{turnId:'old',metadata:{blocked:true}});
        delta(' ');
        delta('second');
        complete(final('first second'));
        delta('after completion');
        finish([final('first second')]);
        delta('too late');
      }else if(mode==='filters'){
        for(const [i,extra] of [
          {type:'commandExecution'},{type:'reasoning'},{phase:'commentary'},{phase:'partial_answer'},
          {phase:'unknown'},{phase:null},{phase:undefined},{delivery:'async'},{questions:[]},{hidden:true},
          {moderation:{moderated:true}},{moderation:{moderated:false,display:{mode:'hide'}}},
          {moderation:{moderated:false,display:{mode:'block'}}},{moderation:{moderated:false,display:{mode:'unknown'}}},
          {moderation:{display:{mode:'show'}}},
        ].entries()){
          const itemId='i'+i;
          start(final('',itemId,extra));
          delta('private',{itemId});
        }
        delta('no start');
        finish([final('legacy','legacy',{phase:null})]);
      }else if(mode==='whitespace'){
        start(final());
        delta(' ');
        complete(final(' '));
        finish();
      }else if(mode==='late-phase'){
        start(final('','answer',{phase:null}));
        delta('unclassified');
        complete(final('whole'));
        complete(final('whole'));
        finish([final('whole')]);
      }else if(mode==='private'){
        for(const [i,flags] of [{hidden:true},{questions:[]},{delivery:'async'},{moderation:{moderated:true}},
          {moderation:{moderated:false,display:{mode:'block'}}},{moderation:{display:{mode:'show'}}}].entries()){
          complete(final('private completion','blocked'+i,flags));
          complete(final('repeated completion','blocked'+i));
          start(final('','early'+i,flags));
          complete(final('redacted start','early'+i));
          delta('private delta',{itemId:'delta'+i,...flags});
          complete(final('redacted delta','delta'+i));
        }
        complete(final('private note','note',{hidden:true,phase:'commentary'}));
        complete(final('legacy','answer',{phase:undefined}));
        finish([final('private snapshot','old',{phase:null,hidden:true}),final('legacy','answer',{phase:null})]);
      }else if(mode==='late-hide'){
        start(final());
        delta('preview');
        complete(final('preview'));
        finish([final('private','answer',{hidden:true}),final('fallback','legacy',{phase:null})]);
      }else if(mode==='snapshot'){
        finish([final('whole')]);
      }else if(mode==='approval'){
        send({id:'permission',method:'item/commandExecution/requestApproval',params:{
          threadId,turnId,cwd,command:'synthetic command'}});
        start(final('','pending'));
        delta('permission details',{itemId:'pending'});
      }else{
        start(final('','answer',{moderation:{moderated:false,display:{mode:'show'}}}));
        delta('preview');
        if(mode==='interrupt')continue;
        if(mode==='failure'){finish([],'failed'); continue;}
        if(mode==='metadata')emit('turn/moderationMetadata',{metadata:{unknown:true}});
        const blocked=final('hidden','answer',{moderation:{moderated:true,display:{mode:'hide'}}});
        if(mode==='hidden'){complete(blocked);finish();continue;}
        complete(final(mode==='replace'?'replacement':'preview'));
        finish(mode==='hidden-snapshot'?[blocked]:[]);
      }
    }
    if(id==='permission'){
      if(result.decision!=='decline')throw Error();
      start(final());
      delta('resumed');
      complete(final('resumed'));
      finish();
    }
  }
}

function fixture(t,Adapter,channel='feishu'){
  const cwd=realpathSync(mkdtempSync(join(tmpdir(),'agentlink-stream-'))),bin=join(cwd,'peer.mjs');
  writeFileSync(bin,'#!'+process.execPath+'\nawait ('+peer.toString()+')();\n',{mode:0o700});
  const agent=new Adapter({bin,channel});
  t.after(async()=>{await agent.close();rmSync(cwd,{recursive:true,force:true})});
  const values=[];
  const run=(text,options={})=>agent.run({cwd,text,signal:AbortSignal.timeout(5000),
    onAnswerDelta:value=>values.push(value),...options});
  return {values,run};
}

for(const Adapter of [Codex,Antigravity]) {
  test(Adapter.name+' excludes private text from returned results even without live previews',async t=>{
    for(const channel of ['feishu','wechat']){
      const {values,run}=fixture(t,Adapter,channel),notes=[];
      const result=await run('private',{onAnswerDelta:undefined,onCommentary:text=>notes.push(text)});
      assert.equal(result.text,Adapter===Codex?'legacy':'first second');
      assert.deepEqual(values,[]);
      assert.deepEqual(notes,[]);
    }
  });
  test(Adapter.name+' does not clear an unseen whitespace-only preview',async t=>{
    const {values,run}=fixture(t,Adapter);
    await assert.rejects(run('whitespace'),/可展示/);
    assert.deepEqual(values,[]);
  });
  test(Adapter.name+' streams ordered public text only, with no stale or foreign events',async t=>{
    const {values,run}=fixture(t,Adapter);
    const result=await run('live');
    assert.equal(result.text,'first second');
    assert.deepEqual(values,['first','first ','first second']);
  });
  test(Adapter.name+' keeps previews opt-in and exclusive to Feishu',async t=>{
    for(const channel of ['wechat',null]){
      const {values,run}=fixture(t,Adapter,channel);
      assert.equal((await run('live')).text,'first second');
      assert.deepEqual(values,[]);
    }
    const {values,run}=fixture(t,Adapter);
    assert.equal((await run('live',{onAnswerDelta:undefined})).text,'first second');
    assert.deepEqual(values,[]);
  });
  test(Adapter.name+' ignores errors and never waits for a preview observer',async t=>{
    const {values,run}=fixture(t,Adapter);
    const result=await run('live',{onAnswerDelta:value=>{
      values.push(value);
      if(values.length===1)throw Error('observer failed');
      if(values.length===2)return Promise.reject(Error('observer unavailable'));
      return new Promise(()=>{});
    }});
    assert.equal(result.text,'first second');
    assert.deepEqual(values,['first','first ','first second']);
  });
  test(Adapter.name+' publishes before completion and retracts on interrupt',async t=>{
    const {values,run}=fixture(t,Adapter),controller=new AbortController();
    await assert.rejects(run('interrupt',{signal:AbortSignal.any([controller.signal,AbortSignal.timeout(3000)]),
      onAnswerDelta:text=>{values.push(text);if(text)controller.abort()}}),{name:'AbortError'});
    assert.deepEqual(values,[Adapter===Codex?'preview':'first','']);
  });
}

test('Codex ignores unverified phases, hidden items, terminal acknowledgements and snapshots',async t=>{
  const {values,run}=fixture(t,Codex);
  assert.equal((await run('filters')).text,'legacy');
  assert.equal((await run('terminal')).text,'first second');
  assert.equal((await run('snapshot')).text,'whole');
  assert.deepEqual(values,[]);
  assert.equal((await run('late-phase')).text,'whole');
  assert.deepEqual(values,['whole']);
});
test('Codex drops redacted IDs across duplicate events and retracts a newly hidden snapshot',async t=>{
  const {values,run}=fixture(t,Codex);
  assert.equal((await run('private')).text,'legacy');
  assert.deepEqual(values,[]);
  assert.equal((await run('late-hide')).text,'fallback');
  assert.deepEqual(values,['preview','']);
});
test('Codex retracts on later moderation, status failure or replacement, never changing the result',async t=>{
  for(const mode of ['hidden','hidden-snapshot','failure','replace','metadata']){
    const {values,run}=fixture(t,Codex);
    if(mode==='replace'||mode==='metadata')assert.equal((await run(mode)).text,mode==='replace'?'replacement':'preview');
    else await assert.rejects(run(mode),/未返回可展示的答复|执行失败/);
    assert.deepEqual(values,['preview','']);
  }
});
test('Codex does not turn approval prompts into preview content',async t=>{
  const {values,run}=fixture(t,Codex);
  let called=0;
  const result=await run('approval',{onApproval:async()=>{
    called++;
    await new Promise(resolve=>setTimeout(resolve,40));
    return false;
  }});
  assert.equal(called,1);
  assert.equal(result.text,'resumed');
  assert.deepEqual(values,['resumed']);
});
test('ACP retracts unfinished or explicitly non-public output',async t=>{
  const {values,run}=fixture(t,Antigravity);
  await assert.rejects(run('refused'),/未完成/);
  assert.deepEqual(values,['first','first ','first second','']);
  values.length=0;
  assert.equal((await run('private')).text,'first second');
  assert.deepEqual(values,['first','']);
});
