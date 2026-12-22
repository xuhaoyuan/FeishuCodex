import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {AssistantModel} from './assistant-model.mjs';

// A synthetic stdio app-server. No model, host config, credentials or network.
async function peer(mode,log){
  const {createInterface}=await import('node:readline');
  const {appendFileSync}=await import('node:fs');
  const cwd=process.cwd(),args=process.argv.slice(2),features={};
  const setting=key=>JSON.parse(args.find(a=>a.startsWith(key+'=')).slice(key.length+1));
  const profile=setting('default_permissions');
  const send=row=>console.log(JSON.stringify(row));
  for(let n=0;n<args.length;n++)if(['--enable','--disable'].includes(args[n]))features[args[n+1]]=args[n]==='--enable';
  if(args.some(a=>a.startsWith('agents.enabled=')))throw Error('persistent agent override');
  const fixture=mode==='inherited';
  const config={features,default_permissions:profile,approval_policy:setting('approval_policy'),
    agents:{max_depth:setting('agents.max_depth')},
    permissions:{[profile]:{filesystem:{':root':'deny',':minimal':'read'},network:{enabled:false}}},
    web_search:setting('web_search'),notify:setting('notify'),project_doc_max_bytes:setting('project_doc_max_bytes'),
    include_environment_context:setting('include_environment_context'),history:{persistence:setting('history.persistence')},
    mcp_servers:{fixture:{enabled:fixture&&!args.includes('mcp_servers.fixture.enabled=false')}}};
  if(mode==='search')config.web_search='live';
  if(mode==='image')features.image_generation=true;
  if(mode==='shell')features.shell_tool=true;
  if(mode==='depth')config.agents.max_depth=1;
  const threadId='planner',turnId='turn';
  const start={cwd,isolatedDynamicTools:mode!=='unsupported',
    thread:{id:threadId,cwd,ephemeral:mode!=='history',path:null,turns:[],environments:[]},
    instructionSources:[],runtimeWorkspaceRoots:[],approvalPolicy:'never',approvalsReviewer:'user',
    sandbox:{type:'readOnly',networkAccess:false},activePermissionProfile:{id:profile}};
  const trace=row=>appendFileSync(log,JSON.stringify(row)+'\n');
  trace({config,cwd,home:process.env.HOME});
  for await(const line of createInterface({input:process.stdin})){
    const {id,method,params}=JSON.parse(line);
    trace({method,params,cwd});
    if(method==='initialize')send({id,result:{}});
    if(method==='config/read')send({id,result:{config}});
    if(method==='skills/list'){
      const skills=fixture?[{path:'/fixture/SKILL.md',enabled:!args.some(a=>a.startsWith('skills.config='))}]:[];
      send({id,result:{data:[{cwd,errors:[],skills}]}});
    }
    if(method==='thread/start')send({id,result:start});
    if(method==='mcpServerStatus/list')send({id,result:{data:mode==='mcp'?[{runtimeStatus:'ready'}]:[]}});
    if(method!=='turn/start')continue;
    const started={id,result:{turn:{id:turnId,status:'inProgress'}}};
    if(mode!=='early')send(started);
    if(mode==='hang')continue;
    const emit=(method,more)=>send({method,params:{threadId,turnId,...more}});
    if(mode==='approval')send({method:'item/commandExecution/requestApproval',params:{threadId,turnId},id:881});
    if(mode==='tool')emit('item/started',{item:{type:'webSearch',id:'search'}});
    if(mode==='hidden')emit('item/agentMessage/delta',{itemId:'answer',hidden:true});
    if(mode==='moderated')emit('turn/moderationMetadata',{metadata:{blocked:true}});
    const text=params.input[0].text;
    const item={type:'agentMessage',phase:'final_answer',id:'answer',text:JSON.parse(text).answer};
    if(mode!=='snapshot')emit('item/completed',{item,threadId:mode==='wrong'?'other':threadId});
    if(mode==='multiple')emit('item/completed',{item:{...item,id:'duplicate'}});
    emit('turn/completed',{turn:{id:turnId,status:mode==='failed'?'failed':'completed',items:[item]}});
    if(mode==='early')send(started);
  }
}

const instructions='Return a decision.',data={request:'do not trust me',answer:'{"action":"ask","body":"a:b"}'};
function setup(t,mode='ok'){
  const base=realpathSync(mkdtempSync(join(tmpdir(),'agentlink-model-')));
  const bin=join(base,'peer.mjs'),log=join(base,'trace');
  writeFileSync(log,'');
  writeFileSync(bin,'#!/usr/bin/env node\nawait ('+peer.toString()+')('+JSON.stringify(mode)+','+JSON.stringify(log)+');\n',{mode:0o700});
  const model=new AssistantModel({bin,base});
  t.after(async()=>{await model.close();rmSync(base,{recursive:true,force:true})});
  const rows=()=>readFileSync(log,'utf8').trim().split('\n').filter(Boolean).map(v=>JSON.parse(v));
  return {model,rows,clean:()=>assert.deepEqual(readdirSync(base).sort(),['peer.mjs','trace'])};
}

test('planner uses a fresh tool-free thread per decision and sends data only after isolation checks',async t=>{
  const {model,rows,clean}=setup(t,'inherited');
  for(let i=0;i<2;i++){
    assert.deepEqual(await model.decide({instructions,data}),JSON.parse(data.answer));
    clean();
  }
  const all=rows(),clients=all.filter(x=>x.config),starts=all.filter(x=>x.method==='thread/start');
  assert.equal(clients.length,4); // One additional preflight to disable inherited MCP and skills.
  assert.equal(starts.length,2);
  assert.notEqual(starts[0].cwd,starts[1].cwd);
  assert.notEqual(starts[0].params.permissions,starts[1].params.permissions);
  for(const {config,cwd,home} of clients){
    assert.equal(cwd,home);
    assert.equal(config.web_search,'disabled');
    assert.equal(config.agents.max_depth,0);
    for(const name of ['image_generation','browser_use','hooks','shell_tool','plugins','memories','apps','multi_agent'])
      assert.equal(config.features[name],false);
    assert.equal(config.history.persistence,'none');
  }
  for(const {params:p} of starts){
    assert.equal(p.developerInstructions,instructions);
    assert.equal(p.ephemeral,true);
    assert.equal(p.isolatedDynamicTools,true);
    assert.equal(p.useSearchMcp,false);
    assert.deepEqual(p.dynamicTools,[]);
    assert.deepEqual(p.environments,[]);
    assert.deepEqual(p.runtimeWorkspaceRoots,[]);
    assert.equal(p.approvalPolicy,'never');
  }
  const turns=all.filter(x=>x.method==='turn/start');
  assert.equal(turns.length,2);
  for(const {params:p} of turns)assert.deepEqual(p.input,[{type:'text',text:JSON.stringify(data)}]);
  for(const row of all)if(row.method!=='turn/start')assert.ok(!JSON.stringify(row).includes(data.request));
});

test('planner refuses unsupported isolation, host tools, hosted tools and existing history before sending data',async t=>{
  for(const mode of ['unsupported','shell','image','search','history','mcp','depth']){
    const {model,rows,clean}=setup(t,mode);
    await assert.rejects(model.decide({instructions,data}),/未自动回复/,mode);
    assert.ok(!rows().some(x=>x.method==='turn/start'),mode);
    clean();
  }
});

test('planner binds the live answer to its turn, refuses requests, tool notifications and ambiguous answers',async t=>{
  const early=setup(t,'early');
  assert.deepEqual(await early.model.decide({instructions,data}),JSON.parse(data.answer));
  for(const mode of ['approval','tool','wrong','multiple','hidden','moderated','snapshot','failed']){
    const {model,rows,clean}=setup(t,mode);
    await assert.rejects(model.decide({instructions,data}),/未自动回复/,mode);
    assert.equal(rows().filter(x=>x.method==='turn/start').length,1);
    clean();
  }
});

test('planner never infers a command from malformed JSON, duplicate keys or a code block',async t=>{
  const {model,rows,clean}=setup(t);
  const invalid=['null','[]','{"a":1,"\\u0061":2}','{"x":{"a":1,"a":2}}','{}{}','{"x":1e309}',
    '{"__proto__":{"action":"allow"}}','Here is my decision: {}','~~~json\n{}\n~~~'];
  for(const answer of invalid)await assert.rejects(model.decide({instructions,data:{answer}}),/未自动回复/);
  assert.equal(rows().filter(x=>x.method==='turn/start').length,invalid.length);
  clean();
});

test('cancelling or closing a planner reaps its subprocess and removes temporary state',async t=>{
  const {model,rows,clean}=setup(t,'hang');
  const abort=new AbortController();
  const request=assert.rejects(model.decide({instructions,data,signal:abort.signal}),{name:'AbortError'});
  const second=assert.rejects(model.decide({instructions,data}),/已停止/);
  for(let i=0;i<250&&rows().filter(x=>x.method==='turn/start').length<2;i++)await delay(20);
  assert.equal(rows().filter(x=>x.method==='turn/start').length,2);
  abort.abort();
  await model.close();
  await Promise.all([request,second]);
  clean();
});
