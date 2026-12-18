import {strict as assert} from 'node:assert';
import {test} from 'node:test';
import {linkSync,mkdirSync,mkdtempSync,realpathSync,renameSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setImmediate as tick} from 'node:timers/promises';
import {execute,Rpc} from './codex.mjs';

// Only synthetic packets, no CLI, credentials or model calls.
const command='item/commandExecution/requestApproval',edit='item/fileChange/requestApproval';
const permission='item/permissions/requestApproval';
const threadId='thread',turnId='turn',itemId='action';
const denied={permissions:{},scope:'turn'},declined={decision:'decline'};
const answer={id:'answer',type:'agentMessage',phase:'final_answer',text:'done'};
const read=path=>({network:null,fileSystem:{read:[path],write:null}});
const entry=path=>({access:'read',path:{type:'path',path}});
function fixture(t){
  const previous=process.env.HOME;
  const home=realpathSync(mkdtempSync(join(tmpdir(),'agentlink-personal-')));
  process.env.HOME=home;
  t.after(()=>{
    if(previous==null)delete process.env.HOME;
    else process.env.HOME=previous;
    rmSync(home,{recursive:true,force:true});
  });
  const cwd=join(home,'Work'),dir=join(home,'Documents'),path=join(dir,'brief.txt');
  mkdirSync(cwd);mkdirSync(dir);writeFileSync(path,'before');
  return {cwd,home,dir,path};
}
function turn({cwd='/unused',decision=()=>true,member,initial,channel='feishu'}={}){
  const offers=[],issues=[],responses=[];
  const rpc={
    call:async method=>{
      assert.equal(method,'turn/start');
      return {turn:{id:turnId,status:'inProgress',...initial}};
    },
    send:packet=>responses.push(packet),
  };
  const result=execute(rpc,{cwd,member,threadId,wechat:channel==='wechat',input:[],
    onApproval:r=>{offers.push(r);return decision(r)},
    onPermissionIssue:code=>issues.push(code),signal:new AbortController().signal});
  function event(method,params={},id){
    rpc.handle({method,params:{threadId,turnId,...params},id});
  }
  let count=0;
  async function ask(method,fields={}){
    const id=++count;
    event(method,{cwd,itemId,...fields},id);
    await tick();
    return responses.find(r=>r.id===id)?.result;
  }
  function finish(status='completed',error,items=[answer]){
    event('turn/completed',{turn:{id:turnId,status,error,items}});
    return result;
  }
  function patch(path,changes=[{path,kind:{type:'update'},diff:'-before\n+after'}],extra={}){
    event('item/started',{item:{type:'fileChange',id:itemId,status:'inProgress',changes,...extra}});
  }
  return {result,event,offers,issues,responses,finish,ask,patch};
}
function rejectedRpc(error){
  return new Promise((resolve,reject)=>{
    const mock={pending:new Map([[1,{resolve,reject,method:'thread/start'}]])};
    Rpc.prototype.receive.call(mock,{id:1,error});
  });
}

for(const [name,expected,errors] of [
  ['account or workspace entitlement','codex_not_enabled',[
    {message:'To use Codex with your ChatGPT plan, upgrade to Plus'},
    {message:'Codex is not available on your current plan'},
    {message:'Codex is not enabled for your workspace.'},
    {message:'Your access to Codex has been disabled.',codexErrorInfo:'unauthorized'},
    {message:'该账号未开通 Codex'}, {data:{error:{code:'codex_not_enabled'}}}]],
  ['login','codex_auth_required',[
    {message:'Please log in again.'},{codexErrorInfo:'unauthorized'},
    {codexErrorInfo:{responseTooManyFailedAttempts:{httpStatusCode:401}}}]],
  ['quota','codex_limit',[
    {codexErrorInfo:'usageLimitExceeded'},{codexErrorInfo:'projectSpendLimitExceeded'},
    {message:'You have hit your usage limit.'},{data:{code:'insufficient_quota'}},
    {codexErrorInfo:{httpConnectionFailed:{httpStatusCode:429}}}]],
  ['forbidden without entitlement proof','codex_access_denied',[
    {message:'unexpected status 403 Forbidden'},{data:{httpStatusCode:403}}]],
]) test('safe Codex diagnosis for '+name+' in RPC and failed turns',async()=>{
  for(const item of errors){
    const error={code:-32600,...item,message:(item.message||'')+' PRIVATE-URL-AND-TOKEN'};
    const check=e=>e.code===expected && e.message.startsWith('Codex ') && !e.message.includes('PRIVATE');
    await assert.rejects(rejectedRpc(error),check);
    for(const channel of ['feishu','wechat'])await assert.rejects(turn({channel}).finish('failed',error),check);
  }
});

test('never infer entitlement for tool output, sandbox, network, model or generic errors',async()=>{
  for(const error of [{message:'Permission denied: report.txt'}, {codexErrorInfo:'modelNotFound'},
      {message:'Codex model not supported for this plan'}, {message:'failed to connect'},
      {message:'To use Codex, upgrade your CLI.'},{message:"You don't have access to Codex models."},
      {message:'unknown',logs:'Codex is not enabled for your account'},{codexErrorInfo:'sandboxError'}]){
    await assert.rejects(turn().finish('failed',error),e=>!e.code&&e.message==='Codex 任务执行失败');
  }
  for(const code of ['000001234567890','secret',1234567890,null,{}])
    await assert.rejects(rejectedRpc({code,message:'PRIVATE'}),{message:'Codex thread/start 失败'});
  const f=turn();
  f.event('item/completed',{item:{type:'commandExecution',id:itemId,aggregatedOutput:'Codex access disabled'}});
  assert.equal((await f.finish()).text,'done');
});

test('recover a terminal error before ack only for this turn, never override success/abort or blame retries',async()=>{
  const error={codexErrorInfo:'usageLimitExceeded'};
  const f=turn();
  f.event('error',{willRetry:false,error});
  await assert.rejects(f.finish('failed'),{code:'codex_limit'});
  const empty=turn();
  empty.event('error',{willRetry:false,error});
  await assert.rejects(empty.finish('completed',null,[]),{code:'codex_limit'});
  await assert.rejects(turn({initial:{status:'failed',error}}).result,{code:'codex_limit'});
  for(const extra of [{threadId:'other'},{turnId:'stale'},{willRetry:true},{willRetry:'false'}]){
    const g=turn();
    g.event('error',{willRetry:false,error,...extra});
    await assert.rejects(g.finish('failed'),e=>!e.code && e.message==='Codex 任务执行失败');
  }
  const success=turn();
  success.event('error',{willRetry:false,error});
  assert.equal((await success.finish()).text,'done');
  await assert.rejects(turn().finish('interrupted',error),/中断/);
});

test('no early permission requests reach chat after a terminal acknowledgement',async t=>{
  const {cwd,path}=fixture(t);
  const f=turn({cwd,initial:{status:'failed',error:{codexErrorInfo:'unauthorized'}}});
  const reply=f.ask(permission,{permissions:read(path)});
  await assert.rejects(f.result,{code:'codex_auth_required'});
  assert.deepEqual(await reply,denied);
  assert.deepEqual(f.offers,[]);
});

for(const channel of ['feishu','wechat'])test(channel+' grants exactly the approved read set only until the end of this turn',async t=>{
  const {cwd,dir,path}=fixture(t);
  const f=turn({cwd,channel});
  for(const [i,fileSystem] of [{read:[path],write:null},{read:null,write:null,entries:[entry(dir)]},
      {read:[path,dir],write:null,entries:[entry(dir),entry(path)]}].entries()){
    const result=await f.ask(permission,{permissions:{fileSystem,network:null}});
    assert.deepEqual(result,{permissions:{fileSystem},scope:'turn'});
    const detail=f.offers[i];
    assert.equal(detail.kind,'read');
    assert.equal(detail.external,true);
    assert.equal(detail.scope,'turn');
    assert.match(detail.command,/本轮可多次读取/);
    if(i!==1)assert.ok(detail.command.includes(path));
    if(i!==0)assert.ok(detail.command.includes('目录及全部子项 '+dir));
  }
  assert.equal(f.issues.length,0);
  assert.equal((await f.finish()).text,'done');
});

test('a command in another approved directory is still one decision for one command',async t=>{
  const {cwd,dir,path}=fixture(t);
  const f=turn({cwd});
  const params={cwd:dir,command:'pwd',additionalPermissions:read(path),
    availableDecisions:['accept','decline','acceptForSession']};
  assert.deepEqual(await f.ask(command,params),{decision:'accept'});
  assert.equal(f.offers[0].kind,'command');
  assert.ok(f.offers[0].external && f.offers[0].command.includes(path));
  assert.deepEqual(await f.ask(command,{...params,availableDecisions:['acceptForSession']}),declined);
  assert.deepEqual(await f.ask(command,{...params,additionalPermissions:{network:{enabled:true}}}),declined);
  assert.deepEqual(await f.ask(command,{...params,permissions:read(path)}),declined);
  assert.deepEqual(await f.ask(command,{...params,grantRoot:dir}),declined);
  assert.equal(f.offers.length,1);
  await f.finish();
});

test('read and edit permissions cannot be approved by protected member agents even with a willing callback',async t=>{
  const {cwd,path,dir}=fixture(t);
  const f=turn({cwd,member:{profile:'protected'},channel:'wechat'});
  f.patch(path);
  assert.deepEqual(await f.ask(permission,{permissions:read(path)}),denied);
  assert.deepEqual(await f.ask(command,{cwd:dir,command:'pwd',additionalPermissions:read(path)}),declined);
  assert.deepEqual(await f.ask(edit),declined);
  assert.deepEqual(f.offers,[]);
  await f.finish();
});

test('no transient consent is reused after a missing, nonliteral, throwing or stale decision',async t=>{
  const {cwd,path}=fixture(t);
  for(const decision of [()=>false,()=>undefined,()=>1,()=>{throw Error('private')}]) {
    const f=turn({cwd,decision});
    assert.deepEqual(await f.ask(permission,{permissions:read(path)}),denied);
    assert.equal(f.offers.length,1);
    await f.finish();
  }
  const f=turn({cwd,decision:()=>{f.finish();return true}});
  assert.deepEqual(await f.ask(permission,{permissions:read(path)}),denied);
  assert.equal(f.offers.length,1);
  await f.result;
});

test('mixed writes, network, glob, special, conflicting lists and out-of-scope paths fail before approval',async t=>{
  const {home,cwd,path,dir}=fixture(t);
  const hard=join(dir,'a.txt'),soft=join(dir,'alias');
  writeFileSync(hard,'a');
  linkSync(hard,join(dir,'b.txt'));
  symlinkSync(path,soft);
  const privateDir=join(home,'Library');
  mkdirSync(privateDir);
  const f=turn({cwd});
  for(const p of ['/',home,join(home,'..'),privateDir,soft,hard,dir+'/../Documents',dir+'/missing',null]){
    assert.deepEqual(await f.ask(permission,{permissions:read(p)}),denied);
  }
  for(const fileSystem of [
    {read:[path],write:[dir]},{read:[path],entries:[entry(dir)]},{read:[path],other:true},
    {entries:[{access:'write',path:{type:'path',path}}]},
    {entries:[{access:'read',path:{type:'special',value:'root'}}]},
    {entries:[{access:'read',path:{type:'glob_pattern',pattern:dir+'/*'}}]},
    {read:[dir,dir]},{read:[]},{read:[path],entries:[entry(path),entry(path)]},
  ]) assert.deepEqual(await f.ask(permission,{permissions:{fileSystem}}),denied);
  for(const fields of [{environmentId:'other-host'},{itemId:''},{turnId:'foreign'},{threadId:'foreign'},
      {scope:'session'},{grantRoot:dir},{networkApprovalContext:{}},{additionalPermissions:read(dir)},
      {permissions:{...read(path),network:{enabled:true}}},{permissions:{...read(path),unknown:[]}}]){
    assert.deepEqual(await f.ask(permission,{permissions:read(path),...fields}),denied);
  }
  assert.deepEqual(f.offers,[]);
  assert.deepEqual(f.issues,['codex_permission_unsupported']);
  assert.equal((await f.finish()).text,'done');
});

test('failed or silent turns explain blocked permissions and keep credentials out of the error',async t=>{
  const {cwd}=fixture(t);
  for(const status of ['failed','completed']){
    const f=turn({cwd});
    await f.ask(permission,{permissions:read('/unknown/PRIVATE'),reason:'TOKEN'});
    await assert.rejects(f.finish(status,null,[]),e=>e.code==='codex_permission_unsupported'&&!/PRIVATE|TOKEN/.test(e.message));
  }
});

test('redirecting an approved file or directory invalidates that decision',async t=>{
  const {cwd,path,dir}=fixture(t);
  const f=turn({cwd,decision:()=>{renameSync(path,path+'.backup');writeFileSync(path,'replacement');return true}});
  assert.deepEqual(await f.ask(permission,{permissions:read(path)}),denied);
  assert.equal(f.offers.length,1);
  await f.finish();
  const g=turn({cwd,decision:()=>{renameSync(dir,dir+'.backup');mkdirSync(dir);return true}});
  assert.deepEqual(await g.ask(command,{cwd:dir,command:'pwd'}),declined);
  assert.equal(g.offers.length,1);
  await g.finish();
});

test('only a complete live file diff can be approved once without granting a session root',async t=>{
  const {cwd,path,dir}=fixture(t);
  const f=turn({cwd});
  assert.deepEqual(await f.ask(edit),declined);
  f.patch(path);
  assert.deepEqual(await f.ask(edit,{grantRoot:dir}),declined);
  assert.deepEqual(await f.ask(edit),{decision:'accept'});
  assert.deepEqual(await f.ask(edit),declined);
  assert.equal(f.offers.length,1);
  assert.ok(f.offers[0].external && f.offers[0].kind==='edit' && f.offers[0].command.includes(path));
  assert.match(f.offers[0].command,/-before\n\+after/);
  await f.finish();
  for(const extra of [{status:'completed'},{hidden:true},{changes:[{path,kind:{type:'update'},diff:''}]},
      {changes:[{path,kind:{type:'update'},diff:'x'.repeat(4096)}]},
      {changes:[{path,kind:{type:'update',move_path:dir},diff:'move'}]}]){
    const g=turn({cwd});
    g.patch(path,undefined,extra);
    assert.deepEqual(await g.ask(edit),declined);
    assert.equal(g.offers.length,0);
    await g.finish();
  }
  const stale=turn({cwd,decision:()=>{stale.patch(path);return true}});
  stale.patch(path);
  assert.deepEqual(await stale.ask(edit),declined);
  assert.equal(stale.offers.length,1);
  await stale.finish();
});
