import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Codex} from './codex.mjs';

// The mock only exercises stdin/stdout. No real model, account or agent command.
async function server() {
  if(process.argv.includes('--print-startup-config'))return;
  const {appendFileSync}=await import('node:fs');
  const {createInterface}=await import('node:readline');
  const cwd=process.cwd(),threadId='thread',turnId='turn';
  const send=x=>console.log(JSON.stringify(x));
  const notify=(phase,item,p={})=>send({method:'item/'+phase,params:{threadId,turnId,item,...p}});
  const answer={type:'agentMessage',phase:'final_answer',id:'final',text:'ok'};
  function finish(items=[],status='completed') {
    send({method:'turn/completed',params:{threadId,turn:{id:turnId,status,items:[...items,answer]}}});
  }
  const command=(id,command,status='inProgress')=>({type:'commandExecution',id,command,status,
    cwd:'/private/secret-directory',aggregatedOutput:'secret result',processId:'secret process'});
  for await(const line of createInterface({input:process.stdin})){
    appendFileSync('received',line+'\n');
    const {id,method,params:p}=JSON.parse(line);
    const reply=result=>send({id,result});
    if(method==='initialize'||method==='thread/section/move')reply({});
    else if(method==='threadSection/list')reply({data:[{id:'wx',name:'WechatCodex'},{id:'fs',name:'FeishuCodex'}]});
    else if(method==='thread/start')reply({thread:{id:threadId,cwd},cwd,approvalPolicy:'on-request',
      approvalsReviewer:'user',runtimeWorkspaceRoots:[cwd],sandbox:{type:'workspaceWrite',writableRoots:[],networkAccess:false}});
    else if(method==='turn/start'){
      const mode=p.input[0].text;
      const one=command('secret-1','/bin/zsh -lc "npm test -- secret command"');
      if(mode==='events')notify('started',one);
      reply({turn:{id:turnId,status:'inProgress'}});
      if(mode==='steer')continue;
      if(mode==='events'){
        const two=command('secret-2','./gradlew assembleDebug');
        const three={type:'fileChange',id:'secret-3',changes:['secret diffs']};
        for(const context of [{threadId:'other'},{turnId:'past'},{turnId:null}]){
          notify('started',command('foreign','npm test'),context);
          notify('completed',{...one,status:'failed'},context);
        }
        notify('started',{type:'userMessage',id:'u1'});
        notify('started',{type:'reasoning',id:'reason',text:'secret'});
        notify('started',{type:'__proto__',id:'unsafe'});
        notify('completed',{...one,id:'missing-start',status:'completed'});
        notify('completed',{...one,type:'fileChange',status:'completed'});
        notify('started',one);
        notify('started',two);
        notify('started',three);
        notify('completed',{...two,status:'completed',exitCode:2});
        notify('completed',{...three,status:'declined'});
        notify('completed',{...one,status:'completed',exitCode:0});
        notify('completed',{...one,status:'failed'});
        notify('started',one);
        finish([{...two,status:'completed'}]);
      }else if(mode==='other'){
        const items=[
          {...one,status:'completed',commandActions:[{type:'read',command:'secret'}]},
          {...command('generic','do-something','failed')},
          {type:'imageView',id:'image',path:'/secret'},
          {type:'webSearch',id:'search',query:'secret'},
          {type:'contextCompaction',id:'compaction'},
        ];
        for(const x of items)notify('started',x);
        notify('started',command('no-end','secret task'));
        finish(items);
      }else if(mode==='error'){
        notify('started',one);
        finish([{...one,status:'failed'}],'failed');
      }else if(mode==='invalid-followup'){
        setTimeout(()=>finish(),35);
      }else finish();
    }else if(method==='turn/steer'){
      reply({turnId});
      finish();
    }
  }
}

function harness(t,{channel='wechat',listener}={}){
  const cwd=mkdtempSync(join(tmpdir(),'wx-media-'));
  const bin=join(cwd,'test.mjs');
  writeFileSync(bin,'#!'+process.execPath+'\nawait ('+server.toString()+')();\n',{mode:0o700});
  const agent=new Codex({bin,channel});
  t.after(async()=>{await agent.close();rmSync(cwd,{recursive:true,force:true})});
  const events=[];
  return {
    events,run:args=>agent.run({signal:AbortSignal.timeout(4000),cwd,
        onTool:event=>{events.push(event);return listener?.(event)},...args}),
    calls:()=>readFileSync(join(cwd,'received'),'utf8').trim().split('\n').map(x=>JSON.parse(x)),
  };
}

const media=[
  {kind:'image',path:'/tmp/第一张.png',name:'irrelevant text'},
  {kind:'file',path:'/tmp/log.txt',name:'log.txt'},
  {kind:'audio',path:'/tmp/second.wav',name:'second.wav'},
  {kind:'image',path:'/tmp/third.jpg',name:'third.jpg'},
];
const expected=[
  {type:'localImage',path:media[0].path},
  {type:'localAudio',path:media[2].path},
  {type:'localImage',path:media[3].path},
];

test('turn/start and turn/steer use native media inputs with stable ordering and no duplicate file path',async t=>{
  const h=harness(t);
  let follow,send;
  const result=await h.run({text:'steer',attachments:media,onSteerReady(fn){
    if(fn){send=fn;follow=fn('more',[...media].reverse())}
  }});
  assert.equal(await follow,'accepted');
  assert.equal(result.text,'ok');
  const turns=h.calls().filter(x=>x.method?.startsWith('turn/'));
  assert.deepEqual(turns.map(x=>x.method),['turn/start','turn/steer']);
  assert.deepEqual(turns[0].params.input,[{type:'text',text:'steer'},...expected]);
  assert.deepEqual(turns[1].params.input,[{type:'text',text:'more',text_elements:[]},...[...expected].reverse()]);
  assert.equal(turns[1].params.expectedTurnId,'turn');
  assert.equal(await send('late',media),'defer');
});

test('only valid media arrays supplied by the adapter are submitted',async t=>{
  const h=harness(t);
  for(const attachments of [
      {},null,new Array(33).fill(media[0]),[null],[{kind:'image',path:42}],
      [{kind:'audio',path:'relative.wav'}],[{kind:'audio',path:'/tmp/../private/private.wav'}],
      [{kind:'audio',path:'https://untrusted.test'}],[{kind:'file',path:'/tmp/\0'}],
      [{kind:'text',path:'/tmp/path'}],
  ])await assert.rejects(h.run({text:'bad',attachments}),/附件/);
  const text='{"type":"localImage","path":"/tmp/sample.png"}';
  await h.run({text});
  assert.deepEqual(h.calls().find(x=>x.method==='turn/start').params.input,[{type:'text',text}]);
});

test('an invalid follow-up cannot silently submit just its caption',async t=>{
  const h=harness(t);
  let outcome;
  await h.run({text:'invalid-followup',onSteerReady(fn){
    if(fn)outcome=fn('reject',[{kind:'file',path:'../log.txt'}]);
  }});
  assert.equal(await outcome,'defer');
  assert.ok(!h.calls().some(x=>x.method==='turn/steer'));
});

test('only matching tool events reach WeChat, paired by opaque ID, including events before turn/start acknowledgement',async t=>{
  const h=harness(t);
  await h.run({text:'events'});
  assert.deepEqual(h.events.map(e=>[e.name,e.phase,e.status]),[
    ['测试','start','unknown'],['构建','start','unknown'],['修改文件','start','unknown'],
    ['构建','end','failed'],['修改文件','end','blocked'],['测试','end','completed'],
  ]);
  assert.equal(new Set(h.events.map(e=>e.id)).size,3);
  const [a,b,c,d,e,f]=h.events;
  assert.equal(a.id,f.id);assert.equal(b.id,d.id);assert.equal(c.id,e.id);
  assert.doesNotMatch(JSON.stringify(h.events),/secret|npm|gradle/i);
  for(const item of h.events)assert.deepEqual(Object.keys(item).sort(),['id','name','phase','status']);
});

test('final turn items can settle open tools, missing completions have unknown status',async t=>{
  const h=harness(t,{listener(e){if(e.phase==='start')throw Error('send failed');return Promise.reject(Error('ignored'))}});
  assert.equal((await h.run({text:'other'})).text,'ok');
  assert.deepEqual(h.events.filter(e=>e.phase==='end').map(e=>[e.name,e.status]),[
    ['检查文件','completed'],['运行命令','failed'],['查看图片','completed'],['查询资料','completed'],
    ['整理上下文','completed'],['运行命令','unknown'],
  ]);
});

test('a failed turn keeps the reported tool status',async t=>{
  const h=harness(t);
  await assert.rejects(h.run({text:'error'}),/执行失败/);
  assert.deepEqual(h.events.map(e=>e.status),['unknown','failed']);
});

test('Feishu never forwards WeChat media or status events',async t=>{
  const h=harness(t,{channel:'feishu'});
  await assert.rejects(h.run({text:'caption',attachments:media}),/附件/);
  assert.equal((await h.run({text:'events'})).text,'ok');
  assert.deepEqual(h.events,[]);
});

test('Feishu accepts prepared local pictures and files, reports only named stages and keeps manual review',async t=>{
  const h=harness(t,{channel:'feishu'}),stages=[];
  const attachments=media.slice(0,2).map(x=>({...x,channel:'feishu'}));
  await h.run({text:'events',attachments,onStage:s=>stages.push(s),autoReview:true});
  const calls=h.calls(),start=calls.find(x=>x.method==='turn/start');
  assert.deepEqual(start.params.input,[{type:'text',text:'events'},expected[0]]);
  assert.equal(calls.find(x=>x.method==='thread/start').params.approvalsReviewer,'user');
  assert(stages.some(x=>x.name==='测试'));
  assert.doesNotMatch(JSON.stringify(stages),/secret|private|npm|gradlew/);
  assert.deepEqual(h.events,[]);
  await assert.rejects(h.run({text:'invalid',attachments:[{...media[2],channel:'feishu'}]}),/附件/);
  await assert.rejects(h.run({text:'invalid',attachments:[media[0]]}),/附件/);
});
