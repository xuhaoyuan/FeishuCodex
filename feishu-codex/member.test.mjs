import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {mkdirSync,mkdtempSync,realpathSync,rmSync,renameSync,symlinkSync,writeFileSync,
  readFileSync,readdirSync,existsSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {bindAgent,workspaceLocks} from './main.mjs';
import {Bridge,storeState} from './bridge.mjs';
import {MemberAgent} from './member.mjs';
import {Codex} from './codex.mjs';

const key=()=>randomUUID().toUpperCase();
function setup(t,mode='private'){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'member-bridge-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const work={name:'工作项目',cwd:join(root,'shared')};
  mkdirSync(work.cwd);
  function account(name){
    const memberID=key(),base=join(root,'data','wechat',key());
    const cwd=join(root,'data','wechat','members',memberID,'workspace');
    for(const p of [base,cwd])mkdirSync(p,{recursive:true,mode:0o700});
    const personal={name:name+'的工作区',cwd};
    const cfg={memberID,memberAccess:mode,owner:name+'@im.wechat',botId:name+'@im.bot',
      boundAt:Date.now()-60000,memberAccessAt:Date.now()-30000,bin:join(root,'peer.mjs'),engine:'codex',
      projects:mode==='private'?[personal]:[personal,work]};
    return {cfg,base,cwd,personal};
  }
  return {root,work,account,...account('family')};
}

async function connect(t,{cfg,base,root},agent){
  const binding=await bindAgent(cfg,'wechat',base,cfg.memberID);
  const replies=[],store=storeState(join(base,'state.json'));
  const bridge=new Bridge({...cfg,...binding,agent:agent?{close:async()=>{},...agent}:binding.agent,channel:'wechat',
    inboxBase:base,groupMs:1,store,acquire:workspaceLocks(join(root,'locks')),
    reviewStore:storeState(join(base,'review.json')),
    transport:{send:async s=>{replies.push(s);return {messageId:String(500+replies.length)}}}});
  t.after(()=>bridge.close());
  async function send(text,extra={},wait=true){
    const n=replies.length;
    await bridge.receive({senderId:cfg.owner,chatId:cfg.owner,text,createTime:Date.now(),
      messageId:key(),...extra});
    if(wait)await bridge.job;
    return replies.slice(n).join('\n');
  }
  return {bridge,send,replies,store};
}

test('a partial, wrong, or overbroad WeChat member configuration never becomes a primary account',async t=>{
  const {cfg,base,work,personal,account,root}=setup(t);
  const other=account('second');
  const bind=(override={},id=cfg.memberID)=>bindAgent({...cfg,...override},'wechat',base,id);
  for(const changes of [{memberID:undefined},{memberAccess:undefined},{memberAccess:'admin'},
    {engine:'unknown'},{memberEngineAt:null},{memberEngineAt:1},{memberEngineAt:Date.now()+60000},{memberAccessAt:1},{projects:[other.personal]},
    {projects:[personal,work]},{projects:[work,personal],memberAccess:'owner'}])
    await assert.rejects(bind(changes));
  await assert.rejects(bind({},key()));
  await assert.rejects(bind({},null));
  for(const cwd of [root,join(root,'data'),base,other.cwd,other.base,personal.cwd]){
    await assert.rejects(bind({memberAccess:'shared',projects:[personal,{name:'not allowed',cwd}]}));
  }
  symlinkSync(work.cwd,join(root,'alias'));
  await assert.rejects(bind({memberAccess:'owner',projects:[personal,{name:'alias',cwd:join(root,'alias')}]}));
  assert.ok((await bind()).agent instanceof MemberAgent);
  assert.ok((await bind({memberAccess:'shared'})).agent instanceof MemberAgent);
  assert.ok((await bind({memberAccess:'owner'})).agent instanceof Codex);
  const {memberID,memberAccess,memberAccessAt,...primary}=cfg;
  assert.ok((await bindAgent(primary,'wechat',base)).agent instanceof Codex);
  await assert.rejects(bindAgent(primary,'wechat',base,memberID));
});

test('private members cannot switch, request external files, change permissions, or use a replaced directory',async t=>{
  const f=setup(t),{send,bridge}=await connect(t,f);
  assert.match(await send('/项目'),/family的工作区/);
  assert.doesNotMatch(await send('/项目'),/工作项目/);
  assert.match(await send('/切换 2'),/未找到/);
  assert.match(await send('/自动审批 开启'),/Mac/);
  assert.ok(!bridge.autoReview&&!existsSync(join(f.base,'review.json')));
  assert.match(await send('/状态'),/受保护/);
  const outside=join(f.work.cwd,'report.txt');
  writeFileSync(outside,'not for members');
  symlinkSync(outside,join(f.cwd,'shortcut.txt'));
  for(const file of [outside,'../report.txt','shortcut.txt']){
    assert.match(await send('/文件 '+file),/请指定项目内/);
    assert.equal(bridge.pending,undefined);
  }
  renameSync(f.cwd,f.cwd+'-old');mkdirSync(f.cwd);
  assert.throws(()=>bridge.member.check(f.cwd));
  assert.match(await send('test'),/没有完成/);
});

test('two members have distinct conversations and approvals, and cannot run concurrently in the same project',async t=>{
  const f=setup(t,'shared'),g={...f,...f.account('other')};
  let finish;
  const agent={list:async cwd=>['family','other','desktop'].map(id=>({id,title:id+' topic',cwd})),
    run:()=>new Promise(resolve=>{finish=resolve})};
  const a=await connect(t,f,agent);
  const b=await connect(t,g,{...agent,run:async()=>({threadId:'other',text:'ok'})});
  assert.equal(await a.send('/状态',{senderId:g.cfg.owner}), '');
  assert.equal(await a.send('/状态',{chatId:g.cfg.owner}), '');
  for(const pair of [a,b])assert.match(await pair.send('/切换 2',{messageId:'123'}),/工作项目/);
  await a.send('first',{},false);
  assert.match(await b.send('second'),/已有任务在运行/);
  finish({threadId:'family',text:'done'});await a.bridge.job;
  assert.match(await b.send('second'),/ok/);
  for(const cmd of ['/分区','/会话']){
    const ar=await a.send(cmd),br=await b.send(cmd);
    assert.match(ar,/family topic/);assert.doesNotMatch(ar,/other topic|desktop/);
    assert.match(br,/other topic/);assert.doesNotMatch(br,/family topic|desktop/);
  }
  await a.send('/新建');
  assert.match(await a.send('/会话'),/family topic/);
  assert.match(await a.send('/继续 1'),/family topic/);
  assert.equal(a.bridge.id,'family');assert.equal(b.bridge.id,'other');
  await a.send('/测试审批',{},false);
  const code=a.bridge.pending.code;
  await b.send('批准 '+code);
  assert.equal(a.bridge.pending.code,code);
  await a.send('拒绝 '+code,{},false);
  assert.ok(!a.bridge.pending);
});

test('renaming preserves selection, revoking and regranting isolate old replies, permissions and queued input',async t=>{
  const f=setup(t,'owner'),{cfg,personal}=f;
  let count=0;
  const agent={run:async()=>({threadId:'thread-'+(++count),text:'private reply'})};
  const a=await connect(t,f,agent);
  await a.send('/自动审批 开启');assert.equal(a.bridge.autoReview,true);
  await a.send('one',{messageId:'10'});
  await a.bridge.close();
  personal.name='家庭相册';
  const renamed=await connect(t,f,agent);
  assert.match(await renamed.send('/状态'),/家庭相册/);
  assert.equal(renamed.bridge.id,'thread-1');
  await renamed.send('/切换 2');
  await renamed.send('two');
  await renamed.bridge.close();
  cfg.memberAccess='private';cfg.memberAccessAt=Date.now()-10000;cfg.projects=[personal];
  const b=await connect(t,f,agent);
  assert.equal(b.bridge.id,undefined);assert.equal(b.bridge.project.cwd,personal.cwd);
  assert.doesNotMatch(await b.send('/结果'),/private reply/);
  assert.equal(await b.send('old',{createTime:cfg.memberAccessAt-1}),'');
  assert.equal(await b.send('replay',{messageId:'10'}),'');
  assert.equal(count,2);
  await b.bridge.close();
  cfg.memberAccess='owner';cfg.memberAccessAt=Date.now()-2000;cfg.projects=[personal,f.work];
  const c=await connect(t,f,agent);
  assert.equal(c.bridge.id,undefined);assert.equal(c.bridge.autoReview,false);
  assert.equal(await c.send('before grant',{createTime:cfg.memberAccessAt-500}),'');
  assert.equal(count,2);
});

// A synthetic stdio peer, without a model, external tools or network access.
// Exercise the protocol boundary independently of the OS sandbox tests.
async function peer(mode){
  const {createInterface}=await import('node:readline');
  const {appendFileSync}=await import('node:fs');
  const args=process.argv.slice(2),cwd=process.cwd();
  const profile=JSON.parse(args.find(a=>a.startsWith('default_permissions=')).split('=')[1]);
  const send=x=>console.log(JSON.stringify(x));
  const threadId='session',turnId='turn';
  const features={skip_host_skill_discovery:true};
  for(let i=0;i<args.length;i++)if(args[i]==='--disable')features[args[i+1]]=false;
  const config={features,default_permissions:profile,approval_policy:'never',
    permissions:{[profile]:{filesystem:{':root':'deny',':minimal':'read'},network:{enabled:false}}},
    web_search:'disabled',notify:[],project_doc_max_bytes:0,
    mcp_servers:{fixture:{enabled:!args.includes('mcp_servers.fixture.enabled=false')}}};
  if(mode==='hooks')config.features.hooks=true;
  if(mode==='network')config.permissions[profile].network.enabled=true;
  if(mode==='mcp')config.mcp_servers.fixture.enabled=true;
  let refusals=0;
  for await(const line of createInterface({input:process.stdin})){
    const {id,method,params:p,result,error}=JSON.parse(line);
    appendFileSync('trace',JSON.stringify({method,p})+'\n');
    if(!method){
      if((id==='cross' || id==='other')&&error?.code===-32601)refusals++;
      if(id==='approval'&&result?.decision==='decline')refusals++;
      if(id==='permission'&&Object.keys(result?.permissions??{none:1}).length===0)refusals++;
      if(id==='invalid'&&result?.success===false)refusals++;
      if(id==='invalid')send({method:'turn/completed',params:{threadId,turn:{id:turnId,status:'completed',
        items:[{type:'agentMessage',phase:'final_answer',id:'answer',text:'declined '+refusals}]}}});
      continue;
    }
    if(method==='initialized')continue;
    if(method==='initialize')send({id,result:{}});
    else if(method==='config/read')send({id,result:{config}});
    else if(method==='thread/start')send({id,result:{cwd,thread:{id:threadId,cwd,ephemeral:true,
      path:null,environments:mode==='env'?[{}]:[]},instructionSources:[],runtimeWorkspaceRoots:[],
      approvalPolicy:'never',approvalsReviewer:'user',sandbox:{type:'readOnly',networkAccess:false},
      activePermissionProfile:{id:mode==='profile'?'unexpected':profile}}});
    else if(method==='mcpServerStatus/list')send({id,result:{nextCursor:mode==='partial'?'more':null,
      data:[{runtimeStatus:mode==='active'?'ready':'disabled',tools:mode==='tool'?{tool:{}}:{},
        resources:mode==='resource'?[{}]:[],resourceTemplates:[]}]}});
    else if(method==='turn/start'){
      send({id,result:{turn:{id:turnId,status:'inProgress'}}});
      const params={threadId,turnId,tool:'workspace_command',callId:'one',arguments:{}};
      send({id:'cross',method:'item/tool/call',params:{...params,threadId:'foreign'}});
      send({id:'other',method:'item/tool/call',params:{...params,tool:'other'}});
      send({id:'approval',method:'item/commandExecution/requestApproval',params:{...params,cwd,command:'false'}});
      send({id:'permission',method:'item/permissions/requestApproval',params});
      send({id:'invalid',method:'item/tool/call',params});
    }else send({id,error:{code:-32601,message:'unexpected'}});
  }
}
function fake(f,mode){
  writeFileSync(f.cfg.bin,'#!/usr/bin/env node\nawait ('+peer.toString()+')('+JSON.stringify(mode)+');\n',{mode:0o700});
  const file=join(f.base,'isolated','trace');
  return ()=>readFileSync(file,'utf8').trim().split('\n').map(x=>JSON.parse(x));
}
test('protected Codex denies host approvals, disallows foreign tools and only restores local scoped history',async t=>{
  const f=setup(t),{cfg,base,cwd}=f;
  const trace=fake(f,'ok');
  const open=async()=> (await bindAgent(cfg,'wechat',base,cfg.memberID)).agent;
  const agent=await open();
  const result=await agent.run({cwd,text:'first prompt'});
  assert.equal(result.text,'declined 5');
  const restarted=await open();
  assert.equal((await restarted.list(cwd))[0].title,'first prompt');
  assert.equal(statSync(join(base,'member-history.json')).mode&0o777,0o600);
  await restarted.run({cwd,threadId:result.threadId,text:'next prompt'});
  const rows=trace();
  assert.equal(rows.filter(r=>r.method==='config/read').length,4);
  const requests=rows.filter(r=>r.method==='thread/start');
  assert.equal(requests.length,2);
  assert.notEqual(requests[0].p.permissions,requests[1].p.permissions);
  for(const {p} of requests){
    assert.equal(p.ephemeral,true);assert.deepEqual(p.environments,[]);
    assert.deepEqual(p.dynamicTools.map(t=>t.name),['workspace_command']);
    assert.equal(p.cwd,join(base,'isolated'));
  }
  const turn=rows.filter(r=>r.method==='turn/start').at(-1).p;
  assert.equal(turn.permissions,requests.at(-1).p.permissions);
  assert.deepEqual(turn.environments,[]);assert.deepEqual(turn.runtimeWorkspaceRoots,[]);
  assert.ok(!turn.sandboxPolicy);
  assert.match(turn.input[0].text,/first prompt/);assert.equal(turn.input[1].text,'next prompt');
  cfg.memberAccessAt+=1000;
  const revoked=await open();
  assert.deepEqual(await revoked.list(cwd),[]);
  await assert.rejects(revoked.run({cwd,threadId:result.threadId,text:'steal context'}),/已失效/);
});
test('protected sessions fail closed before any turn on inconsistent configuration or tool inventory',async t=>{
  for(const mode of ['hooks','network','mcp','env','profile','active','partial','tool','resource']){
    const f=setup(t),trace=fake(f,mode);
    const {agent}=await bindAgent(f.cfg,'wechat',f.base,f.cfg.memberID);
    await assert.rejects(agent.run({cwd:f.cwd,text:'never submit'}),/无法确认成员工作区保护/,mode);
    assert.ok(!trace().some(r=>r.method==='turn/start'),mode);
  }
});
test('only verified attachments are staged, with random relative names and cleanup on failure',async t=>{
  const f=setup(t),trace=fake(f,'ok');
  const {agent}=await bindAgent(f.cfg,'wechat',f.base,f.cfg.memberID);
  const name=randomUUID()+'.txt',path=join(f.base,'inbox',name);
  mkdirSync(join(f.base,'inbox'));writeFileSync(path,'fixture');
  const file={key:name,path,kind:'file',digest:createHash('sha256').update('fixture').digest('hex')};
  const text=JSON.stringify({path});
  await agent.run({cwd:f.cwd,text,attachments:[file]});
  const sent=trace().find(r=>r.method==='turn/start').p.input[0].text;
  assert.ok(!sent.includes(f.base));assert.match(sent,/attachment-[\da-f-]{36}\.txt/);
  await assert.rejects(agent.run({cwd:f.cwd,text,attachments:[file,{...file,digest:'mismatch'}]}));
  await assert.rejects(agent.run({cwd:f.cwd,text,attachments:[{...file,path:join(f.work.cwd,name)}]}));
  assert.equal(trace().filter(r=>r.method==='turn/start').length,1);
  assert.deepEqual(readdirSync(f.cwd),[]);
  assert.equal(readFileSync(path,'utf8'),'fixture');
});
