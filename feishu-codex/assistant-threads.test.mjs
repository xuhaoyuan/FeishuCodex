import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AssistantThreads} from './assistant-threads.mjs';

// Temporary local stdio peer only. It intentionally violates some requested
// filters to check that the client does not rely on server-side filtering.
async function peer(mode,trace){
  if(process.argv.includes('--print-startup-config'))return;
  const {createInterface}=await import('node:readline');
  const {appendFileSync}=await import('node:fs');
  const cwd=process.cwd(),args=process.argv.slice(2);
  const setting=key=>JSON.parse(args.find(arg=>arg.startsWith(key+'=')).slice(key.length+1));
  const send=packet=>console.log(JSON.stringify(packet));
  const thread={id:'target',name:'我的项目',cwd,updatedAt:54,source:'vscode',originator:'desktop',
    preview:'doNotExpose preview',ephemeral:false,status:{type:'notLoaded'}};
  const finish=()=>send({method:'turn/completed',params:{threadId:'target',turn:{id:'new',status:'completed',items:[
    {id:'answer',type:'agentMessage',text:'完成',phase:'final_answer'}]}}});
  let resumed=false;
  for await(const line of createInterface({input:process.stdin})){
    const {method,params:p,id}=JSON.parse(line);
    appendFileSync(trace,line+'\n');
    const ok=result=>send({id,result});
    if(method==='initialize')ok({});
    else if(method==='initialized')continue;
    else if(method==='config/read'){
      const features={},profile=setting('default_permissions');
      for(let i=0;i<args.length;i++)if(['--enable','--disable'].includes(args[i]))features[args[i+1]]=args[i]==='--enable';
      if(mode==='shell')features.shell_tool=true;
      const agents={max_depth:setting('agents.max_depth')};
      if(mode==='agents')agents.max_depth=1;
      ok({config:{default_permissions:profile,approval_policy:setting('approval_policy'),features,agents,
        permissions:{[profile]:{filesystem:{':root':'deny',':minimal':'read'},network:{enabled:false}}},
        web_search:setting('web_search'),include_environment_context:false,history:{persistence:'none'},
        project_doc_max_bytes:0,notify:[]}});
    }else if(method==='skills/list')ok({data:[{cwd,errors:[],skills:[]}]});
    else if(method==='mcpServerStatus/list')ok({data:mode==='mcp'?[{runtimeStatus:'active'}]:[]});
    else if(method==='thread/list'){
      if(mode==='listing'){
        const exclusions=[{cwd:'/unauthorized'},{parentThreadId:'parent'},{attachedToThreadId:'host'},
          {ephemeral:true},{archived:true},{section:{name:'WechatCodex'}},{section:{name:'FeishuCodex'}},
          {originator:'feishu_local_codex'},{agentRole:'explorer'},{source:{subAgent:{}}},
          {canAcceptDirectInput:false},{environments:[{environmentId:'remote'}]}];
        ok({data:[thread,...exclusions.map((extra,n)=>({...thread,id:'bad-'+n,...extra})),
          {...thread,id:'other',name:null,cwd:cwd+'/other',status:{type:'active'},updatedAt:55}],nextCursor:'next'});
      }else{
        const result={...thread};
        if(mode==='active'||(resumed&&mode==='race-active'))result.status={type:'active'};
        if(mode==='wrong')result.id='different';
        if(mode==='wrong-dir'||(resumed&&mode==='race-dir'))result.cwd='/other';
        if(mode==='bridge')result.originator='feishu_local_codex';
        ok({data:[result]});
      }
    }else if(method==='thread/queue/list'){
      const pending=mode==='queued'||(resumed&&mode==='race-queued');
      ok({data:pending?[{id:'pending',input:'doNotExpose input'}]:[]});
    }else if(method==='thread/turns/list'){
      const moved=mode==='stale'||(resumed&&mode==='race-head');
      const head={id:moved?'later':'head',status:mode==='running'?'inProgress':mode==='failed'?'failed':'completed',
        itemsView:p.itemsView,completedAt:52,items:[]};
      if(p.itemsView==='notLoaded'){ok({data:[head]});continue;}
      const agent={type:'agentMessage',text:'doNotExpose',phase:'final_answer'};
      head.items=[
        {id:'visible_user',type:'userMessage',content:[{type:'text',text:'用户'}, {type:'image',url:'doNotExpose'}]},
        {id:'hidden_user',type:'userMessage',hidden:true,content:[{type:'text',text:'doNotExpose'}]},
        {type:'reasoning',text:'doNotExpose'}, {type:'commandExecution',output:'doNotExpose'},
        {...agent,id:'moderated',moderation:{moderated:true}},
        {...agent,id:'hidden',hidden:true},{...agent,id:'hidden'},
        {...agent,id:'comment',phase:'commentary'},{...agent,id:'delivered',delivery:{}},
        {...agent,id:'questions',questions:[]},
        {...agent,id:'final',text:'回答<oai-mem-citation>doNotExpose</oai-mem-citation>'},
      ];
      ok({data:[head,{...head,id:'older',items:[
        {type:'userMessage',content:[{type:'text',text:'token=doNotExpose'}]},
        {...agent,id:'bad',text:'批准 deadbeef'}]}]});
    }else if(method==='thread/resume'){
      resumed=true;
      if(mode==='writer'){
        send({id,error:{code:-32600,message:'thread target already has an active writer'}});continue;
      }
      const info={thread:{...thread,status:{type:'idle'}},cwd,approvalPolicy:'on-request',approvalsReviewer:'user',
        sandbox:{type:'workspaceWrite',writableRoots:[],networkAccess:false},runtimeWorkspaceRoots:[cwd]};
      if(p.sandbox==='read-only'){
        info.sandbox.type=mode==='write'?'workspaceWrite':'readOnly';
        info.activePermissionProfile=mode==='profile'?{id:'other'}:null;
        info.instructionSources=mode==='instructions'?['/outside']:[];
        info.runtimeWorkspaceRoots=[];
      }
      if(mode==='auto')info.approvalsReviewer='auto_review';
      if(mode==='permission')info.approvalPolicy='never';
      if(mode==='net')info.sandbox.networkAccess=true;
      if(mode==='sandbox')info.sandbox.writableRoots=['/outside'];
      if(mode==='roots')info.runtimeWorkspaceRoots.push('/outside');
      if(mode==='replacement')info.thread.id='different';
      ok(info);
    }else if(method==='turn/start'){
      if(mode==='disconnected')process.exit(5);
      ok({turn:{id:'new',status:'inProgress'}});
      if(mode==='approval'){
        for(const [id,threadId,turnId] of [['foreign','other','new'],['old','target','old'],['request','target','new']])
          send({id,method:'item/commandExecution/requestApproval',params:{threadId,turnId,cwd,command:'echo synthetic'}});
      }else finish();
    }else if(!method&&id==='request')finish();
    else if(method)send({id,error:{code:-32601,message:'doNotExpose diagnostic'}});
  }
}

function fixture(t,mode){
  const cwd=realpathSync(mkdtempSync(join(tmpdir(),'agentlink-threads-')));
  const bin=join(cwd,'cli'),log=join(cwd,'log');
  writeFileSync(log,'');
  writeFileSync(bin,'#!'+process.execPath+'\n('+peer.toString()+')('+JSON.stringify(mode)+','+JSON.stringify(log)+')\n',{mode:0o700});
  const client=new AssistantThreads({bin});
  t.after(async()=>{await client.close();rmSync(cwd,{recursive:true,force:true})});
  const trace=method=>readFileSync(log,'utf8').trim().split('\n').filter(Boolean).map(text=>JSON.parse(text))
    .filter(packet=>!method||packet.method===method);
  return {client,cwd,trace,request:{cwd,threadId:'target',lastTurnId:'head',text:'继续'}};
}

test('one indexed scan across authorized projects, no private preview or automated/attached chats',async t=>{
  const {client,cwd,trace}=fixture(t,'listing');
  const other=join(cwd,'other'),member=join(cwd,'AgentLink/wechat/members/abc/workspace'),alias=join(cwd,'alias');
  mkdirSync(other);mkdirSync(member,{recursive:true});symlinkSync(other,alias);
  const projects=[cwd,other,member,alias,'relative',cwd+'/missing',cwd].map(cwd=>({cwd}));
  const result=await client.scan({projects,cursor:'first'});
  assert.deepEqual(result.rows.map(t=>[t.id,t.status,t.title]),[['other','busy','未命名会话'],['target','unknown','我的项目']]);
  assert.equal(result.nextCursor,'next');
  assert.doesNotMatch(JSON.stringify(result),/doNotExpose/);
  assert.equal(trace('thread/list').length,1);
  const p=trace('thread/list')[0].params;
  assert.deepEqual(p.cwd,[cwd,other]);
  assert.equal(p.cursor,'first');
  assert.equal(p.currentAccountOnly,true);
  assert.equal(p.archived,false);
  assert.equal(p.useStateDbOnly,true);
  assert.equal(p.limit,100);
  assert.equal(p.sortDirection,'desc');
  assert.equal(p.sortKey,'updated_at');
  assert.deepEqual((await client.list({cwd})).map(row=>row.id),['target']);
  assert.deepEqual(await client.list({cwd:member}),[]);
  assert.equal(trace('thread/list').length,2);
});

test('read exposes only completed public user and final assistant text in chronological order',async t=>{
  const {client,request,trace}=fixture(t,'safe');
  const result=await client.read(request);
  assert.equal(result.lastTurnId,'head');
  assert.equal(result.status,'idle');
  assert.equal(result.completedAt,52);
  assert.deepEqual(result.turns,[
    {id:'older',user:'',assistant:'',completedAt:52},
    {id:'head',user:'用户',assistant:'回答',completedAt:52,incomplete:true}]);
  assert.doesNotMatch(JSON.stringify(result),/doNotExpose|deadbeef/);
  assert.deepEqual(trace('thread/turns/list')[0].params,
    {threadId:'target',sortDirection:'desc',limit:3,itemsView:'summary',deferImages:true});
  assert.equal(trace('thread/resume').length,0);
});

test('guarded resume never forks or starts a turn after an unsafe snapshot, race or approval change',async t=>{
  const cases={busy:['active','running','queued','writer','race-active','race-queued'],stale:['stale','race-head'],
    unavailable:['failed','wrong','wrong-dir','bridge','race-dir','replacement','auto','permission','net','sandbox','roots']};
  for(const [code,modes] of Object.entries(cases))for(const mode of modes){
    const {client,request,trace}=fixture(t,mode);
    await assert.rejects(client.reply(request),{code},mode);
    assert.equal(trace().some(p=>['turn/start','thread/start','thread/fork','turn/steer','thread/queue/add'].includes(p.method)),false,mode);
  }
});

test('one original thread, second head check after resume, exact approval request or decline',async t=>{
  for(const allow of [undefined,false,true]){
    const {client,request,trace}=fixture(t,'approval');
    const offered=[];
    const onApproval=allow===undefined?undefined:async approval=>{offered.push(approval);return allow};
    assert.deepEqual(await client.reply({...request,onApproval}),{threadId:'target',turnId:'new',text:'完成'});
    assert.deepEqual(offered,allow===undefined?[]:[{kind:'command',cwd:request.cwd,reason:'',command:'echo synthetic'}]);
    const decisions=trace().filter(p=>!p.method).map(p=>[p.id,p.result.decision]);
    assert.deepEqual(decisions,[['foreign','decline'],['old','decline'],['request',allow?'accept':'decline']]);
    assert.deepEqual(trace().filter(p=>p.method).map(p=>p.method),['initialize','initialized','thread/list','thread/queue/list',
      'thread/turns/list','thread/resume','thread/list','thread/queue/list','thread/turns/list','turn/start']);
    for(const method of ['thread/resume','turn/start']){
      const p=trace(method)[0].params;
      assert.equal(p.cwd,request.cwd);assert.equal(p.threadId,'target');
      assert.equal(p.approvalPolicy,'on-request');assert.equal(p.approvalsReviewer,'user');
    }
    assert.deepEqual(trace('turn/start')[0].params.sandboxPolicy,{type:'workspaceWrite',writableRoots:[],networkAccess:false});
  }
});

test('automatic replies keep only original context, disable tools and cannot dispatch or accept approvals',async t=>{
  const {client,request,trace}=fixture(t,'approval');
  let asked=false;
  const answer=await client.reply({...request,automatic:true,onApproval:()=>{asked=true;return true}});
  assert.deepEqual(answer,{threadId:'target',turnId:'new',text:'完成'});
  assert.equal(asked,false);
  assert.deepEqual(trace().filter(p=>!p.method).map(p=>p.result.decision),['decline','decline','decline']);
  assert.equal(trace('thread/start').length,0);
  assert.equal(trace('mcpServerStatus/list').length,1);
  const resume=trace('thread/resume')[0].params,start=trace('turn/start')[0].params;
  assert.equal(resume.sandbox,'read-only');
  assert.deepEqual(start.sandboxPolicy,{type:'readOnly',networkAccess:false});
  assert.equal(resume.useSearchMcp,false);
  assert.deepEqual(start.environments,[]);
  for(const params of [resume,start]){
    assert.equal(params.threadId,'target');
    assert.equal(params.approvalPolicy,'on-request');
    assert.equal(params.approvalsReviewer,'user');
    assert.deepEqual(params.runtimeWorkspaceRoots,[]);
    assert.equal(params.permissions,undefined);
  }
});

test('automatic reply fails closed on tool, network, profile, approval or workspace mismatch',async t=>{
  for(const mode of ['shell','agents','mcp','write','profile','instructions','net','roots','auto','replacement']){
    const {client,request,trace}=fixture(t,mode);
    await assert.rejects(client.reply({...request,automatic:true}),{code:'unavailable'},mode);
    assert.equal(trace('turn/start').length,0,mode);
  }
});

test('preflight cancellation is definite, transport failure after submission is uncertain and never retried',async t=>{
  const {client,request,trace}=fixture(t,'disconnected');
  await assert.rejects(client.reply({...request,signal:AbortSignal.abort()}),{code:'aborted'});
  assert.deepEqual(trace(),[]);
  await assert.rejects(client.reply(request),{code:'uncertain'});
  assert.equal(trace('turn/start').length,1);
});
