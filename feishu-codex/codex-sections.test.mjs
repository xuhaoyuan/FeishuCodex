#!/usr/bin/env node
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { Codex } from './codex.mjs';

const bin=fileURLToPath(import.meta.url);
const original='source', branch='branch', fresh='fresh', head='last-completed';
const names={wechat:'WechatCodex',feishu:'FeishuCodex'};
const prompt='one synthetic prompt';
const answer='reply from this turn';
const writer='thread '+original+' already has an active writer';
const record=(cwd,packet)=>appendFileSync(join(cwd,'trace'),JSON.stringify(packet)+'\n');

// The only executable supplied to Codex is this file. The short-lived fixture
// has its own empty project and records RPCs even on failure or disconnection.
if (process.argv[2]==='app-server') {
  const cwd=process.cwd();
  assert.match(basename(cwd),/^codex-sections-[\w-]+$/);
  const opts=JSON.parse(readFileSync(join(cwd,'scenario'),'utf8'));
  const empty=opts.missingServers??[];
  if(process.argv.includes('--print-startup-config')){
    const missing=empty.find(k=>process.argv.includes('mcp_servers.'+k+'.enabled=false'));
    if(missing)console.log(JSON.stringify({error:{code:-32600,data:{reason:'configLoad',
      detail:'invalid transport\nin `mcp_servers.'+missing+'`\n'}}}));
    process.exit(missing?1:0);
  }
  for(const name of ['act','node_repl']){
    const setting=empty.includes(name)?'={enabled=false,command="/usr/bin/false"}':'.enabled=false';
    assert(process.argv.includes('mcp_servers.'+name+setting));
  }
  const send=packet=>console.log(JSON.stringify(packet));
  const section={id:'matching',name:names[opts.channel]};
  const other={id:'different',name:opts.channel==='wechat'?names.feishu:names.wechat};
  let resumed=false, forked=false;
  const finish=(threadId,status='completed')=>send({method:'turn/completed',params:{
    threadId,turn:{id:'current',status,items:opts.emptySnapshot?[]:[
      {id:'answer',type:'agentMessage',phase:'final_answer',text:answer},
    ]},
  }});
  for await (const line of createInterface({input:process.stdin})) {
    const {id,method,params:p,result}=JSON.parse(line);
    record(cwd,{method:method || 'decision',id,params:p,result});
    const ok=result=>send({id,result});
    const fail=(message='sensitive diagnostic',code=-32600)=>send({id,error:{code,message}});
    if (method==='initialize') ok({});
    else if (method==='initialized') continue;
    else if (method==='thread/list') {
      if (opts.listing) {
        // Ignore the server-side filter deliberately. The client must also
        // check the returned directory and section ID before displaying rows.
        ok({data:[
          {id:'mine',cwd,section,updatedAt:1},
          {id:'other',cwd,section:other,updatedAt:2},
          {id:'unassigned',cwd,updatedAt:3},
          {id:'latest',cwd,section,updatedAt:4},
          {id:'outside',cwd:'/different',section,updatedAt:5},
        ]});
        continue;
      }
      const status=(forked && opts.afterFork) || (resumed && opts.afterResume) || opts.source || 'notLoaded';
      ok({data:status==='absent'?[]:[{
        id:original,cwd:status==='elsewhere'?'/different':cwd,
        status:status==='unknown'?undefined:{type:status},updatedAt:1,
      }]});
    } else if (method==='thread/turns/list') {
      const status=(forked && opts.newStatus) || opts.latest || 'completed';
      const id=forked && opts.moved?'newer':opts.missingId?'':head;
      if (status==='error') fail();
      else ok({data:status==='absent'?[]:[{id,status,itemsView:opts.itemsView || 'notLoaded',items:[]}]});
    } else if (['thread/start','thread/resume','thread/fork'].includes(method)) {
      if (method==='thread/resume') {
        resumed=true;
        if (opts.resume==='unrelated') {fail('unrelated invalid request');continue;}
        if (opts.resume==='wrong-code') {fail(writer,-32001);continue;}
        if (opts.resume!=='ok') {fail(writer);continue;}
      }
      const creatingFork=method==='thread/fork';
      const issue=creatingFork?opts.forkError:opts.openError;
      if (creatingFork) forked=true;
      if (issue==='refused') {fail(writer);continue;}
      const thread={
        id:method==='thread/start'?fresh:creatingFork && issue!=='same-id'?branch:original,
        cwd:issue==='thread-path'?'/different':cwd,status:{type:issue==='active'?'active':'idle'},
      };
      if (creatingFork && issue!=='missing-origin') thread.forkedFromId=issue==='origin'?'different':original;
      if (issue==='missing-state') delete thread.status;
      if (issue==='not-loaded') thread.status.type='notLoaded';
      ok({thread,cwd:issue==='path'?'/different':cwd,
        runtimeWorkspaceRoots:issue==='missing-runtime'?undefined:issue==='extra-runtime'?[cwd,'/different']:
          issue==='wrong-runtime'?['/different']:issue==='empty-runtime'?[]:[cwd],
        approvalsReviewer:issue==='missing-reviewer'?undefined:issue==='reviewer'?'auto_review':'user',
        approvalPolicy:issue==='missing-policy'?undefined:issue==='policy'?'never':
          issue==='legacy-policy'?'untrusted':'on-request',
        sandbox:{
          type:issue==='sandbox'?'dangerFullAccess':'workspaceWrite',
          networkAccess:issue==='missing-network'?undefined:issue==='network',
          writableRoots:issue==='missing-roots'?undefined:issue==='roots'?['/different']:[],
        },
      });
    } else if (method==='turn/start') {
      const {threadId}=p;
      if (opts.turn==='refused') {fail(writer);continue;}
      if (opts.turn==='disconnect') process.exit(9);
      const notify=events=>{
        for(const {method,...extra} of events??[])
          send({method,params:{threadId,turnId:'current',...extra}});
      };
      notify(opts.early);
      ok({turn:{id:'current',status:'inProgress'}});
      if(opts.live){
        await new Promise(resolve=>setTimeout(resolve,15));
        notify(opts.live);
      }
      if (opts.turn==='approval') {
        send({method:'turn/completed',params:{threadId:original,turn:{
          id:'current',status:'completed',items:[{id:'old',type:'agentMessage',text:'old answer'}],
        }}});
        for(const target of [original,branch]) send({method:'item/commandExecution/requestApproval',
          id:'ask-'+target,params:{threadId:target,turnId:'current',cwd,command:'echo '+target}});
      } else finish(threadId,opts.turn==='failed'?'failed':'completed');
      notify(opts.late);
    } else if (method==='turn/interrupt') {
      ok({});
      finish(p.threadId,'interrupted');
    } else if (!method && id==='ask-'+original) continue;
    else if (!method && id==='ask-'+branch) finish(branch);
    else if (method==='threadSection/list') {
      if (opts.group==='list-error') fail();
      else if (opts.group==='existing') ok({data:[other,section],nextCursor:null});
      else if (opts.group==='paged') ok(p.cursor
        ? {data:[section],nextCursor:null}:{data:[other],nextCursor:'page-2'});
      else ok({data:[other],nextCursor:null});
    } else if (method==='threadSection/create') {
      if (opts.group==='create-error') fail();
      else ok({section:opts.group==='mismatch'?other:section});
    } else if (method==='thread/section/move') {
      if (opts.group==='move-error') fail();
      else ok({});
    } else fail('unsupported fixture request',-32601);
  }
} else {
  const {test}=await import('node:test');

  async function run(options={}) {
    const opts={channel:'wechat',...options};
    const cwd=realpathSync(mkdtempSync(join(tmpdir(),'codex-sections-')));
    const agent=new Codex({bin,channel:opts.channel});
    const control=new AbortController();
    const threadId=opts.fresh ? undefined : original;
    try {
      writeFileSync(join(cwd,'scenario'),JSON.stringify(opts));
      let result, failure;
      const onFork=id=>{
        record(cwd,{method:'bind',id});
        if (opts.bind==='cancel') control.abort();
        if (opts.bind==='throw') throw Error('storage unavailable');
      };
      const onApproval=detail=>{
        record(cwd,{method:'offer',params:detail});
        return true;
      };
      const onRetry=(...params)=>{
        record(cwd,{method:'retry',params});
        if(opts.observer==='cancel')control.abort();
        if(opts.observer==='throw')throw Error('observer failed');
      };
      const onProgress=(...params)=>{
        record(cwd,{method:'progress',params});
        if(opts.observer==='throw')return Promise.reject(Error('observer failed'));
      };
      try {
        if (opts.listing) result=await agent.list(cwd,{sectionOnly:opts.sectionOnly});
        else result=await agent.run({cwd,threadId,text:prompt,signal:control.signal,onApproval,
          onRetry:opts.observer==='none'?undefined:onRetry,onProgress,
          onFork:opts.bind==='none'?undefined:onFork});
      } catch(e) {failure=e;}
      await agent.close();
      const trace=readFileSync(join(cwd,'trace'),'utf8').trim().split('\n').map(row=>JSON.parse(row));
      const get=method=>trace.filter(row=>row.method===method);
      const methods=trace.map(row=>row.method);
      const count=(method,n)=>assert.equal(get(method).length,n,JSON.stringify({opts,methods,method}));
      const groups=methods.filter(m=>m.startsWith('threadSection/') || m==='thread/section/move');
      // Verify requests in the parent, so an expected rejection cannot hide a
      // protocol assertion that happened to kill the fake server.
      count('initialize',1);
      count('thread/start',opts.fresh?1:0);
      for (const name of ['thread/resume','thread/fork','turn/start','bind','thread/section/move'])
        assert.ok(get(name).length<=1,'repeated '+name+' '+JSON.stringify(opts));
      for (const {method,params:p} of trace) {
        if (method!=='turn/start') assert.ok(!JSON.stringify(p??{}).includes(prompt));
        if(method==='thread/list'){
          assert.equal(p.cwd,cwd);assert.equal(p.currentAccountOnly,true);
          assert.equal(p.archived,false);
          if(opts.listing) assert.equal(p.sectionId,opts.sectionOnly?'matching':undefined);
          else assert.deepEqual(p.includedThreadIds,[original]);
        }
        if(method==='thread/turns/list') assert.deepEqual(p,{
          threadId:original,limit:1,sortDirection:'desc',itemsView:'notLoaded',
        });
        if(['thread/start','thread/resume','thread/fork','turn/start'].includes(method)){
          assert.equal(p.cwd,cwd);
          assert.deepEqual(p.runtimeWorkspaceRoots,[cwd]);
          assert.equal(get('initialize')[0].params.capabilities.experimentalApi,true);
          assert.equal(p.approvalPolicy,'on-request');assert.equal(p.approvalsReviewer,'user');
          if(method==='turn/start'){
            assert.deepEqual(p.sandboxPolicy,{type:'workspaceWrite',networkAccess:false,writableRoots:[]});
            assert.deepEqual(p.input,[{type:'text',text:prompt}]);
            assert.equal(p.threadId,opts.fresh?fresh:get('thread/fork').length?branch:original);
          }else{
            assert.equal(p.sandbox,'workspace-write');
            assert.equal(p.config['sandbox_workspace_write.network_access'],false);
            assert.deepEqual(p.config['sandbox_workspace_write.writable_roots'],[]);
            if(method!=='thread/start') {
              assert.equal(p.threadId,original);assert.equal(p.excludeTurns,true);
            }
            if(method==='thread/fork') assert.equal(p.lastTurnId,head);
          }
        }
        if(method==='threadSection/list') assert.equal(p.limit,100);
        if(method==='threadSection/create') assert.deepEqual(p,{name:names[opts.channel]});
        if(method==='thread/section/move') assert.deepEqual(p,{
          threadId:opts.fresh?fresh:branch,sectionId:'matching',
        });
      }
      if(failure) assert.doesNotMatch(failure.message,/sensitive diagnostic|already has an active writer/);
      return {result,failure,get,methods,count,groups};
    } finally {
      await agent.close();
      rmSync(cwd,{recursive:true,force:true});
    }
  }

  function success(r,id) {
    assert.ifError(r.failure);
    assert.equal(r.result.threadId,id);assert.equal(r.result.text,answer);
    assert.equal(r.result.forked===true,id===branch);
    r.count('turn/start',1);
  }
  function stopped(r,forks=0) {
    assert.ok(r.failure);assert.equal(r.result,undefined);
    r.count('thread/fork',forks);r.count('bind',0);r.count('turn/start',0);
    assert.deepEqual(r.groups,[]);
  }

  test('section-only listings stay in this channel and project without creating or moving anything',async()=>{
    for (const channel of ['wechat','feishu']) {
      const ours=await run({channel,listing:true,sectionOnly:true,group:'existing'});
      assert.ifError(ours.failure);
      assert.deepEqual(ours.result.map(t=>t.id),['latest','mine']);
      assert.deepEqual(ours.groups,['threadSection/list']);
      const missing=await run({channel,listing:true,sectionOnly:true});
      assert.ifError(missing.failure);
      assert.deepEqual(missing.result,[]);missing.count('thread/list',0);
      assert.deepEqual(missing.groups,['threadSection/list']);
    }
    const all=await run({listing:true,group:'existing'});
    assert.ifError(all.failure);
    assert.deepEqual(all.result.map(t=>t.id),['latest','unassigned','other','mine']);
    assert.deepEqual(all.groups,[]);
  });
  test('a later section page is also searched when listing this channel',async()=>{
    const r=await run({listing:true,sectionOnly:true,group:'paged'});
    assert.ifError(r.failure);
    assert.deepEqual(r.groups,['threadSection/list','threadSection/list']);
    assert.equal(r.get('threadSection/list')[1].params.cursor,'page-2');
    assert.deepEqual(r.result.map(t=>t.id),['latest','mine']);
  });

  test('bootstrap leaves both optional tools disabled with clean, mixed and existing configuration',async()=>{
    for(const missingServers of [[],['act'],['node_repl'],['act','node_repl']]){
      const r=await run({missingServers,resume:'ok'});
      success(r,original);
    }
  });
  test('new conversations create the exact channel section or reuse it on a later page',async()=>{
    for(const channel of ['wechat','feishu']) {
      for(const group of ['new','paged']) {
        const r=await run({fresh:true,channel,group});
        success(r,fresh);r.count('thread/resume',0);r.count('thread/fork',0);r.count('bind',0);
        assert.deepEqual(r.groups,['threadSection/list',
          group==='paged'?'threadSection/list':'threadSection/create','thread/section/move']);
        if(group==='paged')assert.equal(r.get('threadSection/list')[1].params.cursor,'page-2');
      }
    }
  });
  test('a successful resume leaves the existing section and conversation untouched',async()=>{
    for(const channel of ['wechat','feishu']){
      const r=await run({channel,resume:'ok'});
      success(r,original);r.count('thread/resume',1);r.count('thread/fork',0);
      r.count('thread/turns/list',0);r.count('bind',0);assert.deepEqual(r.groups,[]);
    }
  });
  test('start, resume and fork stop before submission on any unverified approval or sandbox setting',async()=>{
    for(const issue of ['reviewer','missing-reviewer','policy','legacy-policy','missing-policy',
        'sandbox','network','missing-network','roots','missing-roots',
        'missing-runtime','extra-runtime','wrong-runtime','empty-runtime']){
      stopped(await run({fresh:true,channel:'feishu',openError:issue}));
      stopped(await run({resume:'ok',openError:issue}));
      stopped(await run({forkError:issue}),1);
    }
  });
  test('a confirmed writer on a completed idle or unloaded thread forks once before submission',async()=>{
    for (const [source,channel] of [['notLoaded','wechat'],['idle','feishu']]) {
      const r=await run({source,channel});
      success(r,branch);r.count('thread/resume',1);r.count('thread/fork',1);r.count('bind',1);
      assert.equal(r.get('bind')[0].id,branch);
      const order=['thread/list','thread/resume','thread/turns/list','thread/fork','bind','turn/start'];
      const positions=order.map(m=>r.methods.indexOf(m));
      assert.ok(positions.every((n,i)=>n>=0 && (!i || positions[i-1]<n)));
      assert.deepEqual(r.groups,['threadSection/list','threadSection/create','thread/section/move']);
    }
  });
  test('only the new thread can deliver output or ask for a one-time approval',async()=>{
    const r=await run({turn:'approval',bind:'none',group:'paged'});
    success(r,branch);r.count('offer',1);
    assert.equal(r.get('offer')[0].params.command,'echo branch');
    const decisions=Object.fromEntries(r.get('decision').map(p=>[p.id,p.result.decision]));
    assert.deepEqual(decisions,{'ask-source':'decline','ask-branch':'accept'});
  });
  const retry={method:'error',willRetry:true,error:{message:'sensitive diagnostic'}};
  const delta={method:'item/agentMessage/delta',itemId:'answer',delta:'unmoderated output'};
  const tool={method:'item/started',item:{type:'commandExecution',command:'private'}};
  const statuses=r=>r.methods.filter(m=>m==='retry'||m==='progress');
  test('a retry before acknowledgement reports once without details or another submission',async()=>{
    for(const observer of ['normal','throw']) {
      const r=await run({observer,early:[retry,retry,delta],live:[retry,delta],late:[retry]});
      success(r,branch);
      assert.deepEqual(statuses(r),['retry','progress']);
      assert.deepEqual(r.get('retry')[0].params,[]);
      assert.deepEqual(r.get('progress')[0].params,['正在生成回复']);
    }
  });
  test('ignore other threads, other turns, non-retries and notifications after completion',async()=>{
    const invalid=[{...retry,threadId:original},{...retry,turnId:head},{...retry,turnId:null},
      {...retry,willRetry:'true'},{...retry,willRetry:false},{method:'error'}];
    const r=await run({early:invalid,live:[...invalid,delta],late:[retry,delta]});
    success(r,branch);
    assert.deepEqual(statuses(r),[]);
  });
  test('live retries recover on matching output or a new tool even within the progress throttle',async()=>{
    const wrong=[{...delta,threadId:original},{...delta,turnId:head},{...delta,delta:' '}];
    const r=await run({early:[tool],live:[retry,...wrong,tool,tool,retry,delta]});
    success(r,branch);
    assert.deepEqual(statuses(r),['progress','retry','progress']);
    assert.deepEqual(r.get('progress').map(p=>p.params),[['正在执行本地命令'],['正在执行本地命令']]);
    for(const output of [[],[{method:'item/completed',item:{type:'agentMessage',id:'answer',text:answer}}]]){
      const completed=await run({resume:'ok',live:[retry,...output]});
      success(completed,original);
      assert.deepEqual(statuses(completed),['retry','progress']);
      assert.deepEqual(completed.get('progress')[0].params,['正在生成回复']);
    }
    success(await run({fresh:true,observer:'none',live:[retry,delta]}),fresh);
  });
  test('a retry notification cannot mask failure or override cancellation',async()=>{
    for(const [observer,emptySnapshot] of [['normal',true],['normal',false],['cancel',false]]){
      const r=await run({observer,emptySnapshot,early:[retry],live:[retry],turn:'failed'});
      assert.equal(r.result,undefined);
      assert.ok(r.failure);
      if(observer==='cancel')assert.equal(r.failure.name,'AbortError');
      else assert.match(r.failure.message,/执行失败/);
      r.count('turn/start',1);
      r.count('turn/interrupt',observer==='cancel'?1:0);
      // A failed snapshot may still contain output. Only its generic activity
      // can be observed, never its contents or a successful result.
      if(observer==='cancel'||emptySnapshot)assert.deepEqual(statuses(r),['retry']);
      else {
        assert.deepEqual(statuses(r),['retry','progress']);
        assert.deepEqual(r.get('progress')[0].params,['正在生成回复']);
      }
    }
  });
  test('active, missing, unverified and cross-project threads or unrelated resume errors never fork',async()=>{
    for(const source of ['active','absent','elsewhere','systemError','unknown']){
      const r=await run({source});
      stopped(r);r.count('thread/turns/list',0);
      if(['active','absent','elsewhere'].includes(source))r.count('thread/resume',0);
    }
    for(const resume of ['unrelated','wrong-code']){
      const r=await run({resume});
      stopped(r);r.count('thread/resume',1);r.count('thread/turns/list',0);
      assert.notEqual(r.failure.code,'writer_busy');
    }
  });
  test('incomplete or unverifiable latest turns never produce a branch',async()=>{
    for (const latest of ['absent','inProgress','failed','interrupted','unknown','error']){
      const r=await run({latest});
      stopped(r);assert.equal(r.failure.code,'writer_busy');
    }
    stopped(await run({missingId:true}));
    stopped(await run({itemsView:'full'}));
    stopped(await run({afterResume:'active'}));
  });
  test('changed source or unexpected fork origin, status or workspace prevents binding and execution',async()=>{
    for(const forkError of ['refused','same-id','origin','missing-origin','active','missing-state',
        'not-loaded','thread-path','path']){
      stopped(await run({forkError}),1);
    }
    stopped(await run({moved:true}),1);
    stopped(await run({newStatus:'inProgress'}),1);
    stopped(await run({afterFork:'active'}),1);
  });
  test('failed local persistence and cancellation during onFork stop before turn/start',async()=>{
    for(const bind of ['throw','cancel']){
      const r=await run({bind});
      assert.ok(r.failure);r.count('thread/fork',1);r.count('bind',1);r.count('turn/start',0);
      assert.equal(r.get('bind')[0].id,branch);assert.deepEqual(r.groups,[]);
    }
  });
  test('submission errors, failed turns and dropped connections never retry or fall back to a new chat',async()=>{
    for(const opts of [{resume:'ok',turn:'refused'},{fresh:true,turn:'refused'},
        {turn:'refused'},{turn:'failed'},{turn:'disconnect'}]){
      const r=await run(opts);
      assert.ok(r.failure);assert.equal(r.result,undefined);r.count('turn/start',1);
      const forks=opts.fresh || opts.resume==='ok'?0:1;
      r.count('thread/fork',forks);r.count('bind',forks);
    }
  });
  test('section errors cannot erase the completed answer or cause a second submission',async()=>{
    for (const group of ['list-error','create-error','move-error','mismatch']){
      const isNew=group!=='move-error';
      const r=await run({group,fresh:isNew});
      success(r,isNew?fresh:branch);
      assert.equal(r.result.sectionFailed,true);
      r.count('thread/section/move',group==='move-error'?1:0);
    }
  });
}
