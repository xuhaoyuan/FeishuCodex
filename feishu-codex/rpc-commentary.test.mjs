import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Codex} from './codex.mjs';

// A local stdio fixture. No bridge, credentials, real account or model.
async function server(){
  if(process.argv.includes('--print-startup-config'))return;
  const {createInterface}=await import('node:readline');
  const cwd=process.cwd(),threadId='thread',turnId='turn';
  const send=x=>console.log(JSON.stringify(x));
  const emit=(method,extra={},overrides={})=>send({method,params:{threadId,turnId,...extra,...overrides}});
  const note=(id,text='internal',more={})=>({type:'agentMessage',phase:'commentary',id,text,...more});
  const complete=(item,route)=>emit('item/completed',{item},route);
  const final=note('final','answer',{phase:'final_answer'});
  const finish=(items=[final],status='completed')=>emit('turn/completed',{turn:{id:turnId,status,items}});
  for await(const line of createInterface({input:process.stdin})){
    const {id,method,params:p}=JSON.parse(line);
    const reply=result=>send({id,result});
    if(method==='initialize'||method==='thread/section/move')reply({});
    if(method==='threadSection/list')reply({data:[{id:'wx',name:'WechatCodex'},{id:'fs',name:'FeishuCodex'}]});
    if(method==='thread/start')reply({thread:{id:threadId,cwd},cwd,approvalPolicy:'on-request',
      approvalsReviewer:'user',runtimeWorkspaceRoots:[cwd],sandbox:{type:'workspaceWrite',writableRoots:[],networkAccess:false}});
    if(method==='turn/start'){
      const mode=p.input[0].text;
      if(mode==='messages'||mode==='terminal'){
        complete(note('1','错路由'),{threadId:'other'});
        complete(note('1','错轮次'),{turnId:'other'});
        complete(note('1','  先查日志。  '));
      }
      reply({turn:{id:turnId,status:mode==='terminal'?'completed':'inProgress'}});
      switch(mode){
        case 'messages':
          complete(note('1','重复'));
          complete(note('2','已找到线索。',{moderation:{moderated:false,display:{mode:'show'}}}));
          complete(note('3','继续复查。',{moderation:{moderated:false}}));
          complete(final);
          complete(note('4','晚到'));
          finish([note('1'),note('5'),final]);
          complete(note('6'));
          break;
        case 'filters':
          for(const id of ['',null,{},123,'  ','x'.repeat(513)])complete(note(id));
          for(const type of ['reasoning','userMessage','commandExecution','webSearch','log'])complete(note(type,'private',{type}));
          for(const phase of ['partial_answer','reasoning','unknown'])complete(note(phase,'partial',{phase}));
          for(const route of [{threadId:'wrong'},{turnId:'stale'},{turnId:undefined}])complete(note('foreign'),route);
          emit('item/started',{item:note('before')});
          emit('item/agentMessage/delta',{itemId:'before',delta:'unfiltered'});
          for(const [i,moderation] of [
            {moderated:true},{moderated:true,display:{mode:'show'}},
            ...['hide','block','unknown'].map(mode=>({moderated:false,display:{mode}})),
            {display:{mode:'show'}},{moderated:false,display:{}},
          ].entries()){
            complete(note('m'+i,'hidden',{moderation}));
            complete(note('m'+i,'duplicate'));
          }
          complete(note('async','private',{delivery:'async'}));
          complete(note('questions','private',{questions:[{question:'private'}]}));
          complete(note('bad','  '));
          complete(note('bad2',{}));
          complete(note('before','ok',{moderation:null}));
          finish([note('snapshot'),note('legacy','legacy answer',{phase:null})]);
          break;
        case 'approval':
          send({id:'request',method:'item/commandExecution/requestApproval',
            params:{threadId,turnId,cwd,command:'fixture'}});
          complete(note('during'));
          emit('item/started',{item:{type:'webSearch',id:'marker'}});
          break;
        case 'timing':
          emit('turn/completed',{turn:{id:'other'}});
          emit('turn/completed',{turn:{id:turnId}},{threadId:'other'});
          complete(note('first','live'));
          finish();
          finish();
          break;
        case 'interrupt':
          break;
        case 'terminal':
          complete(note('late'));
          finish();
          break;
        case 'no-answer':
          complete(note('progress','check'));
          finish([note('snapshot')]);
          break;
        case 'observer':
          complete(note('a','throws'));
          complete(note('b','rejects'));
          complete(note('c','hangs'));
          finish();
          break;
      }
    }
    if(method==='turn/interrupt'){
      complete(note('late','late progress'));
      reply({});
    }
    if(id==='request'){
      complete(note('during'));
      complete(note('after','恢复。'));
      finish();
    }
  }
}

function fixture(t,channel='wechat'){
  const cwd=mkdtempSync(join(tmpdir(),'wx-commentary-')),bin=join(cwd,'mock.mjs');
  writeFileSync(bin,'#!'+process.execPath+'\nawait ('+server.toString()+')();\n',{mode:0o700});
  const agent=new Codex({bin,channel});
  t.after(async()=>{await agent.close();rmSync(cwd,{recursive:true,force:true})});
  const notes=[];
  return {notes,run:(text,options={})=>agent.run({cwd,text,signal:AbortSignal.timeout(5000),
    onCommentary:(...args)=>notes.push(args),...options})};
}

test('WeChat public commentary events are scoped, single-use and separate from the final answer',async t=>{
  const {notes,run}=fixture(t);
  assert.equal((await run('messages')).text,'answer');
  assert.deepEqual(notes,[['先查日志。'],['已找到线索。'],['继续复查。']]);
});

test('only completed public commentary passes, including after deltas, with legacy replies preserved',async t=>{
  const {notes,run}=fixture(t);
  assert.equal((await run('filters')).text,'legacy answer');
  assert.deepEqual(notes,[['ok']]);
});

test('approval suppresses commentary and its replay while fresh progress can resume',async t=>{
  const {notes,run}=fixture(t);
  let requested=0;
  const gate=Promise.withResolvers();
  const reply=await run('approval',{onApproval:async()=>{requested++;await gate.promise;return false},
    onTool:event=>{if(event.phase==='start')gate.resolve()}});
  assert.equal(requested,1);
  assert.equal(reply.text,'answer');
  assert.deepEqual(notes,[['恢复。']]);
});

test('no commentary after interruption or terminal start acknowledgement',async t=>{
  const {notes,run}=fixture(t);
  const ctl=new AbortController();
  await assert.rejects(run('interrupt',{signal:AbortSignal.any([ctl.signal,AbortSignal.timeout(5000)]),
    onSteerReady(fn){if(fn)ctl.abort(new Error('cancelled'))}}),/cancelled/);
  assert.equal((await run('terminal')).text,'answer');
  assert.deepEqual(notes,[]);
});

test('a missing final answer fails even after valid commentary',async t=>{
  const {notes,run}=fixture(t);
  await assert.rejects(run('no-answer'),/未返回可展示的答复/);
  assert.deepEqual(notes,[['check']]);
});

test('absent, failing or stalled commentary observers do not block a final answer',async t=>{
  const {run}=fixture(t);
  const calls=[];
  const result=await run('observer',{onCommentary(text){
    calls.push(text);
    if(text==='throws')throw Error('test');
    if(text==='rejects')return Promise.reject(Error('test'));
    return new Promise(()=>{});
  }});
  assert.deepEqual(calls,['throws','rejects','hangs']);
  assert.equal(result.text,'answer');
  assert.equal((await run('messages',{onCommentary:undefined})).text,'answer');
});

test('Feishu cannot receive commentary even with a listener',async t=>{
  const {notes,run}=fixture(t,'feishu');
  assert.equal((await run('messages',{onAnswerReady:()=>notes.push('ready')})).text,'answer');
  assert.deepEqual(notes,[]);
});

test('WeChat signals the current terminal turn once before draining, without payload',async t=>{
  const {notes,run}=fixture(t);
  const result=await run('timing',{onAnswerReady(...args){notes.push(['ready',...args]);throw Error('observer')},
    onSteerReady(fn){if(!fn)notes.push(['draining'])}});
  assert.deepEqual(notes,[['live'],['ready'],['draining']]);
  assert.equal(result.text,'answer');
});
