import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {mkdirSync,mkdtempSync,realpathSync,rmSync,renameSync,symlinkSync,writeFileSync,
  readFileSync,readdirSync,existsSync,statSync,copyFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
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
  const features={};
  for(let i=0;i<args.length;i++)if(['--enable','--disable'].includes(args[i]))features[args[i+1]]=args[i]==='--enable';
  const setting=name=>JSON.parse(args.find(a=>a.startsWith(name+'=')).split('=')[1]);
  const config={features,default_permissions:profile,approval_policy:'never',
    permissions:{[profile]:{filesystem:{':root':'deny',':minimal':'read'},network:{enabled:false}}},
    web_search:setting('web_search'),notify:[],project_doc_max_bytes:0,
    include_environment_context:setting('include_environment_context'),history:{persistence:setting('history.persistence')},
    mcp_servers:{fixture:{enabled:!args.includes('mcp_servers.fixture.enabled=false')}}};
  if(mode==='browser')features.browser_use=true;
  if(mode==='shell')features.shell_tool=true;
  if(mode==='image')features.image_generation=false;
  if(mode==='search')config.web_search='cached';
  if(mode==='proxy')features.network_proxy=true;
  if(mode==='permissions')features.request_permissions_tool=true;
  if(mode==='credentials')config.permissions[profile].credentials={};
  if(mode==='escape')config.permissions[profile].filesystem['/private']='read';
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
    else if(method==='skills/list'){
      const path='/Users/synthetic/.codex/skills/private/SKILL.md';
      const disabled=args.some(a=>a==='skills.config=[{path='+JSON.stringify(path)+',enabled=false}]');
      send({id,result:{data:[{cwd,errors:mode==='skillsPartial'?[{}]:[],
        skills:[{path,enabled:!disabled||mode==='skill'}]}]}});
    }
    else if(method==='thread/start')send({id,result:{cwd,thread:{id:threadId,cwd,ephemeral:true,
      path:null,environments:mode==='env'?[{}]:[],turns:mode==='history'?[{}]:[],
      parentThreadId:mode==='parent'?'other':null},instructionSources:[],runtimeWorkspaceRoots:mode==='roots'?[cwd]:[],
      approvalPolicy:'never',approvalsReviewer:'user',sandbox:{type:'readOnly',networkAccess:mode==='sessionNetwork'},
      activePermissionProfile:{id:mode==='profile'?'unexpected':profile}}});
    else if(method==='mcpServerStatus/list')send({id,result:{nextCursor:mode==='partial'?'more':null,
      data:[{runtimeStatus:mode==='active'?'ready':'disabled',tools:mode==='tool'?{tool:{}}:{},
        resources:mode==='resource'?[{}]:[],resourceTemplates:[]}]}});
    else if(method==='turn/start'){
      send({id,result:{turn:{id:turnId,status:'inProgress'}}});
      if(mode==='hosted'){
        const image={type:'imageGeneration',id:'artwork',status:'completed',result:'iVBORw0KGgo=',
          savedPath:'/Users/example/.codex/generated_images/secret.png'};
        for(const item of [{type:'webSearch',id:'news'},image]){
          for(const action of ['started','completed'])send({method:'item/'+action,params:{threadId,turnId,item}});
        }
        send({method:'turn/completed',params:{threadId,turn:{id:turnId,status:'completed',
          items:[image,{type:'agentMessage',phase:'final_answer',id:'answer',text:'查询完成。\n'+image.savedPath}]}}});
        continue;
      }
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
    assert.equal(p.useSearchMcp,false);assert.deepEqual(p.selectedCapabilityRoots,[]);
    assert.match(p.developerInstructions,/web_search/);
    assert.match(p.developerInstructions,/image_generation/);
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
  for(const mode of ['hooks','network','mcp','env','profile','active','partial','tool','resource',
    'shell','browser','image','search','proxy','permissions','credentials','escape','parent','history','sessionNetwork','roots',
    'skillsPartial','skill']){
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

test('member rechecks kind, suffix, bytes and scope, passing only verified inline images and audio',async t=>{
  const f=setup(t),trace=fake(f,'ok');
  const {agent}=await bindAgent(f.cfg,'wechat',f.base,f.cfg.memberID);
  mkdirSync(join(f.base,'inbox'));
  function item(ext,kind,data,name){
    const key=randomUUID()+ext,path=join(f.base,'inbox',key);
    writeFileSync(path,data);
    return {key,path,kind,name,digest:createHash('sha256').update(data).digest('hex')};
  }
  const image=item('.png','image',Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAIklEQVR4nO3BAQ0AAADCoPdPbQ8HFAAAAAAAAAAAAAAA8G4wQAABiwCo9wAAAABJRU5ErkJggg==','base64'),'图片 1.PNG');
  const audio=item('.wav','audio',Buffer.from('UklGRiYAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQIAAAAAAA==','base64'),'语音.wav');
  const txt=item('.txt','file','中文 123','示例 一.txt');
  const send=attachments=>agent.run({cwd:f.cwd,text:JSON.stringify({path:txt.path}),attachments});
  for(const bad of [{...image,name:'x.gif'},{...image,kind:'file'},{...audio,kind:'image'},
      {...txt,kind:'skill'},{...txt,kind:'mention'},{...image,channel:'feishu'},
      item('.png','image','not an image','bad.png'),item('.zip','file','archive','bad.zip'),
      item('.txt','file',Buffer.from([0x80]),'bad.txt'),item('.txt','file','password=test','bad.txt')])
    await assert.rejects(send([bad]));
  await send([txt,image,audio]);
  const turns=trace().filter(r=>r.method==='turn/start');
  assert.equal(turns.length,1);
  const input=turns[0].p.input;
  assert.deepEqual(input.map(x=>x.type),['text','image','audio']);
  assert.match(input[1].url,/^data:image\/png;base64,/);
  assert.match(input[2].url,/^data:audio\/wav;base64,/);
  assert.ok(!JSON.stringify(input).includes(f.base));
  assert.deepEqual(readdirSync(f.cwd),[]);
  assert.doesNotMatch(readFileSync(join(f.base,'member-history.json'),'utf8'),/data:|iVBOR|UklGR/);
});

test('hosted tools report progress and return only the scoped image, never a Codex cache path',async t=>{
  const f=setup(t,'shared'),trace=fake(f,'hosted');
  const {agent}=await bindAgent(f.cfg,'wechat',f.base,f.cfg.memberID);
  const events=[];
  const answer=await agent.run({cwd:f.work.cwd,text:'查询新闻后画一张示意图',
    wechatFeedback:{toolStarted:event=>events.push(event)}});
  assert.equal(answer.text,'查询完成。');
  assert.equal(answer.generatedFiles.length,1);
  assert.match(answer.generatedFiles[0],/^image-[\da-f-]{36}\.png$/);
  assert.deepEqual(readdirSync(f.work.cwd),answer.generatedFiles);
  assert.deepEqual(readdirSync(f.cwd),[]);
  assert.equal(trace().find(r=>r.method==='turn/start').p.cwd,join(f.base,'isolated'));
  assert.doesNotMatch(readFileSync(join(f.base,'member-history.json'),'utf8'),/generated_images|secret\.png|iVBOR/);
  assert.deepEqual(events.filter(e=>e.phase==='start').map(e=>e.name),['查询资料','生成图片']);
});

function makePdf(n=1){
  const objects=['<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids ['+Array.from({length:n},(_,i)=>i+3+' 0 R').join(' ')+'] /Count '+n+' >>',
    ...Array(n).fill('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 450] /Contents '+(n+3)+' 0 R /Resources << /Font << /F1 '+(n+4)+' 0 R >> >> >>')];
  const stream='1 0 0 rg 40 50 200 220 re f BT /F1 20 Tf 10 300 Td (hello) Tj ET';
  objects.push('<< /Length '+stream.length+' >>\nstream\n'+stream+'\nendstream','<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  let body='%PDF-1.4\n',xref='xref\n0 '+(objects.length+1)+'\n0000000000 65535 f \n';
  for(const [i,obj] of objects.entries()){
    xref+=String(body.length).padStart(10,'0')+' 00000 n \n';
    body+=(i+1)+' 0 obj\n'+obj+'\nendobj\n';
  }
  return Buffer.from(body+xref+'trailer\n<< /Size '+(objects.length+1)+' /Root 1 0 R >>\nstartxref\n'+body.length+'\n%%EOF\n');
}

test('protected PDF pages use a bundled offline renderer, fail closed and stay out of history',
  {skip:process.platform!=='darwin'},async t=>{
  const f=setup(t),trace=fake(f,'ok');
  const dir=join(f.root,'Contents','Resources','Bridge'),helpers=join(f.root,'Contents','Helpers');
  mkdirSync(dir,{recursive:true});
  mkdirSync(helpers);
  mkdirSync(join(f.base,'inbox'));
  copyFileSync(new URL('./member.mjs',import.meta.url),join(dir,'member.mjs'));
  for(const source of ['codex.mjs','member-command.mjs','inbox.mjs'])
    symlinkSync(fileURLToPath(new URL(source,import.meta.url)),join(dir,source));
  const {MemberAgent,memberPolicy}=await import(join(dir,'member.mjs'));
  let saved;
  const agent=new MemberAgent({base:f.base,bin:f.cfg.bin,policy:memberPolicy(f.cfg,f.base,f.cfg.memberID),
    history:{read:()=>saved,write:value=>{saved=value}},safeText:x=>x});
  t.after(()=>agent.close());
  function sendPDF(data){
    const key=randomUUID()+'.pdf',path=join(f.base,'inbox',key);
    writeFileSync(path,data);
    return agent.run({cwd:f.cwd,text:JSON.stringify({path}),attachments:[{key,path,kind:'file',
      digest:createHash('sha256').update(data).digest('hex')}]});
  }
  await assert.rejects(sendPDF(makePdf()),/无法安全读取 PDF/);
  execFileSync('/usr/bin/swiftc',['-swift-version','5','-module-cache-path',join(f.root,'cache'),
    fileURLToPath(new URL('../mac/MemberPDF.swift',import.meta.url)),'-o',join(helpers,'member-pdf')]);
  await assert.rejects(sendPDF(Buffer.from('%PDF-1.4\nnot a document')),/无法安全读取 PDF/);
  await assert.rejects(sendPDF(makePdf(13)),/无法安全读取 PDF/);
  await sendPDF(makePdf(2));
  const requests=trace().filter(r=>r.method==='turn/start');
  assert.equal(requests.length,1);
  const input=requests[0].p.input;
  assert.equal(input.length,4);
  assert.match(input[1].text,/以下 2 张图片/);
  for(const {type,url} of input.slice(2)){
    assert.equal(type,'image');
    assert.match(url,/^data:image\/jpeg;base64,\/9j\//);
  }
  assert.doesNotMatch(JSON.stringify(saved),/data:image|%PDF-|\/inbox\//);
  assert.deepEqual(readdirSync(f.cwd),[]);
});

test('resuming a pre-upgrade Codex member thread injects a one-shot capability upgrade anchor and stamps cap version',async t=>{
  const f=setup(t),{cfg,base,cwd}=f;
  const trace=fake(f,'ok');
  const open=async()=> (await bindAgent(cfg,'wechat',base,cfg.memberID)).agent;
  const a=await open();
  const threadId=key();
  // Seed a legacy pre-1.16.0 history row (no cap field) whose prior reply claimed offline.
  writeFileSync(join(base,'member-history.json'),JSON.stringify({
    scope:a.historyScope,
    rows:[{cwd,id:threadId,updatedAt:Math.floor(Date.now()/1000)-60,title:'旧离线对话',
      turns:[{user:'今天股票走势',assistant:'抱歉，我目前无法联网获取实时行情数据。'}]}],
  }));
  const resumed=await open();
  await resumed.run({cwd,threadId,text:'分析一下今日股市为什么普跌'});
  const firstInput=trace().filter(r=>r.method==='turn/start').at(-1).p.input[0].text;
  assert.match(firstInput,/【环境能力已升级】/);
  assert.match(firstInput,/web_search/);
  assert.match(firstInput,/今天股票走势/);
  const saved=JSON.parse(readFileSync(join(base,'member-history.json'),'utf8'));
  assert.equal(saved.rows[0].cap,2);
  // Subsequent turn in the same thread must not repeat the one-shot upgrade banner.
  await resumed.run({cwd,threadId,text:'再看下明天关注点'});
  const secondInput=trace().filter(r=>r.method==='turn/start').at(-1).p.input[0].text;
  assert.doesNotMatch(secondInput,/【环境能力已升级】/);
  assert.match(secondInput,/以本轮最新系统说明为准/);
});
