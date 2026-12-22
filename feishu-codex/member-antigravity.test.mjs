import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {copyFileSync,existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,renameSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {isolatedConversation,Antigravity} from './antigravity.mjs';
import {broker,harvestGeneratedImages,protectedLaunch} from './member-antigravity.mjs';
import {MemberAgent,memberPolicy} from './member.mjs';
import {bindAgent} from './main.mjs';

const mac={skip:process.platform!=='darwin'};
const uuid=()=>randomUUID().toUpperCase();
function fixture(t,mode='shared'){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'al-guard-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const id=uuid(),home=join(root,'data','wechat'),base=join(home,uuid());
  const cwd=join(home,'members',id,'workspace'),shared=join(root,'Project'),other=join(root,'Sibling');
  for(const dir of [cwd,shared,base,other])mkdirSync(dir,{recursive:true,mode:0o700});
  const cfg={engine:'antigravity',memberID:id,memberAccess:mode,memberAccessAt:Date.now()-4000,
    boundAt:Date.now()-5000,owner:'test@im.wechat',botId:'test@im.bot',bin:join(root,'no-such-cli'),
    projects:[{cwd,name:'专属工作区'},...mode==='private'?[]:[{cwd:shared,name:'项目'}]]};
  const policy=memberPolicy(cfg,base,id);
  return {root,base,cwd,shared,other,cfg,id,policy,signal:new AbortController().signal,text:'Check the workspace'};
}
test('both member grants bind a protected adapter, only an explicit owner gets normal Antigravity',async t=>{
  for(const mode of ['private','shared','owner']){
    const {cfg,base,id,cwd}=fixture(t,mode);
    const {agent,member}=await bindAgent(cfg,'wechat',base,id);
    assert.ok(agent instanceof (mode==='owner'?Antigravity:MemberAgent));
    assert.equal(member.engine,'antigravity');
    if(mode!=='owner'){
      assert.equal(agent.fork,undefined);
      await assert.rejects(agent.run({cwd,text:'test',attachments:[{}]}),/经过验证.*附件/);
      await assert.rejects(agent.run({cwd,text:'test'}),/成员工作区保护/);
      assert.deepEqual(await agent.list(cwd),[]);
    }
    await agent.close();
    const {memberID,memberAccess,memberAccessAt,...primary}=cfg;
    await assert.rejects(bindAgent({...primary,memberEngineAt:Date.now()},'wechat',base));
    await assert.rejects(bindAgent({...cfg,memberEngineAt:1},'wechat',base,id));
    await assert.rejects(bindAgent({...cfg,memberEngineAt:'123'},'wechat',base,id));
  }
});

test('an engine switch preserves its own history, never another engine, project, account or grant',async t=>{
  const {cfg,base,id,cwd,shared}=fixture(t);
  const open=async overrides=>(await bindAgent({...cfg,...overrides},'wechat',base,id)).agent;
  const rows=[{id:uuid(),cwd,title:'only for A',turns:[]}];
  const codex=await open({engine:'codex'}),agy=await open({});
  const a=join(base,'member-antigravity-history.json'),c=join(base,'member-history.json');
  assert.notEqual(agy.historyScope,codex.historyScope);
  assert.equal(codex.historyScope,codex.policy.scope);
  writeFileSync(c,JSON.stringify({scope:codex.policy.scope,rows}));
  copyFileSync(c,a);
  assert.deepEqual(await (await open({})).list(cwd),[]);
  assert.equal((await (await open({engine:'codex'})).list(cwd))[0].id,rows[0].id);
  writeFileSync(a,JSON.stringify({scope:agy.historyScope,rows}));
  const switched=await open({memberEngineAt:Date.now()});
  assert.equal((await switched.list(cwd))[0].id,rows[0].id);
  assert.deepEqual(await switched.list(shared),[]);
  await assert.rejects(switched.run({cwd:shared,threadId:rows[0].id,text:'wrong folder'}),/已失效/);
  for(const overrides of [{memberAccessAt:Date.now()},{owner:'other@im.wechat'}]){
    writeFileSync(a,JSON.stringify({scope:agy.historyScope,rows}));
    assert.deepEqual(await (await open(overrides)).list(cwd),[]);
  }
});

test('the isolated ACP parent can write scratch only, cannot read other folders or run a shell tool',mac,t=>{
  const {root,other,cwd}=fixture(t);
  const scratch=join(root,'empty space'),fake=join(root,'Library/Keychains');
  mkdirSync(scratch,{mode:0o700});mkdirSync(fake,{recursive:true});
  // Preload only fake fixtures, never read the user's actual login keychain.
  writeFileSync(join(fake,'login.keychain-db'),'DUMMY\n');
  writeFileSync(join(other,'sibling'),'DUMMY\n');writeFileSync(join(cwd,'seed'),'DUMMY\n');
  symlinkSync(join(other,'sibling'),join(scratch,'alias'));
  const launch=protectedLaunch('/bin/dash',scratch);
  const {file,args,options}=launch;
  assert.equal(file,'/usr/bin/sandbox-exec');
  assert.deepEqual(args.slice(args.indexOf('acp')),['acp','--sandbox','--disable-telemetry',
    '--include-default-customizations=false','--gemini-dir='+join(scratch,'gemini')]);
  assert.equal(options.cwd,join(scratch,'empty'));
  assert.equal(options.env.TMPDIR,scratch);
  assert.deepEqual(Object.keys(options.env).sort(),['HOME','LANG','LOGNAME','PATH','TMPDIR','USER']);
  const filePath=join(scratch,'gemini','antigravity-cli','settings.json');
  const rules=JSON.parse(readFileSync(filePath)).permissions.deny;
  for(const tool of ['read_file','write_file','command','mcp','read_url','execute_url'])assert.ok(rules.includes(tool+'(*)'));
  const prefix=args.slice(0,args.indexOf('acp')).map(v=>v.startsWith('HOME=')?'HOME='+root:v);
  function run(script){
    return spawnSync(file,[...prefix,'-c',script],{encoding:'utf8',cwd:options.cwd,env:{HOME:root,CWD:cwd,TMPDIR:scratch}});
  }
  assert.equal(run('echo ok > sample && read x < sample && echo "$x"').stdout,'ok\n');
  for(const cmd of ['read x < "$HOME/Sibling/sibling"','read x < "$CWD/seed"','read x < "$TMPDIR/alias"',
    'read x < "$HOME/Library/Keychains/login.keychain-db"','echo bad > "$HOME/Sibling/new"',
    'echo bad > "$TMPDIR/gemini/antigravity-cli/settings.json"','/bin/ls','. /nonexistent']){
    const r=run(cmd);
    assert.notEqual(r.status,0,cmd);
    assert.doesNotMatch(r.stdout,/DUMMY/);
  }
  assert.ok(!existsSync(join(other,'new')));
  assert.deepEqual(JSON.parse(readFileSync(filePath)).permissions.deny,rules);
});

const token=s=>s.match(/\bWORKSPACE_[a-f0-9]{20}\b/)[0];
test('the Antigravity broker restricts commands to the selected directory, including when other projects are granted',mac,async t=>{
  const f=fixture(t);
  writeFileSync(join(f.other,'private.txt'),'DUMMY');
  writeFileSync(join(f.cwd,'private.txt'),'DUMMY');
  symlinkSync(join(f.other,'private.txt'),join(f.shared,'out'));
  for(const command of ['cat ../Sibling/private.txt','cat out','echo bad > out','rm ../Sibling/private.txt',
    'cat "'+join(f.cwd,'private.txt')+'"','/usr/bin/curl --version','/usr/bin/security help','/bin/ps']){
    let count=0;
    const answer=await broker({...f,cwd:f.shared,ask:async s=>{
      if(!count++)return token(s)+'\n'+command;
      assert.doesNotMatch(s,/DUMMY/);assert.match(s,/"success":false/);
      return 'denied';
    }});
    assert.equal(count,2);
    assert.equal(answer,'denied');
  }
  assert.equal(readFileSync(join(f.other,'private.txt'),'utf8'),'DUMMY');
  const stages=[];let count=0;
  assert.equal(await broker({...f,cwd:f.shared,onTool:e=>stages.push(e),ask:async s=>{
    if(!count++)return token(s)+'\r\nprintf ok > inside && cat inside';
    assert.match(s,/"success":true,"text":"ok"/);
    return 'done';
  }}),'done');
  assert.equal(readFileSync(join(f.shared,'inside'),'utf8'),'ok');
  assert.deepEqual(stages.map(e=>e.phase),['start','end']);
  assert.equal(stages[0].id,stages[1].id);
});
test('malformed, aborted or stale Antigravity command requests cannot write files',async t=>{
  const f=fixture(t);
  for(const reply of [s=>'preface '+token(s)+'\ntouch bad',s=>token(s)+'\ntouch bad\n'+token(s),s=>token(s)]){
    await assert.rejects(broker({...f,ask:async s=>reply(s)}),/操作格式/);
  }
  const ctl=new AbortController();
  await assert.rejects(broker({...f,signal:ctl.signal,ask:async s=>{ctl.abort();return token(s)+'\ntouch bad'}}),/aborted/i);
  assert.equal(await broker({...f,ask:async()=>'WORKSPACE_aaaaaaaaaaaaaaaaaaaa\ntouch bad'}),'WORKSPACE_aaaaaaaaaaaaaaaaaaaa\ntouch bad');
  await assert.rejects(broker({...f,ask:async s=>{
    renameSync(f.cwd,f.cwd+'.old');mkdirSync(f.cwd);return token(s)+'\ntouch bad';
  }}),/工作区保护/);
  assert.ok(!existsSync(join(f.cwd,'bad'))&&!existsSync(join(f.cwd+'.old','bad')));
});

async function peer(mode){
  const {createInterface}=await import('node:readline');
  function send(msg){console.log(JSON.stringify({jsonrpc:'2.0',...msg}))}
  for await(const line of createInterface({input:process.stdin})){
    const {id,method,params}=JSON.parse(line);
    if(method==='initialize')send({id,result:{protocolVersion:1}});
    else if(method==='session/new')send({id,result:{sessionId:'isolated',modes:{currentModeId:'default'}}});
    else if(method==='session/set_mode')send({id,result:{}});
    else if(method==='session/prompt'){
      if(mode==='permission')send({id:'other',method:'session/request_permission',params:{sessionId:'isolated'}});
      if(mode==='filesystem')send({id:'other',method:'fs/read_text_file',params:{}});
      const update=update=>send({method:'session/update',params:{sessionId:'isolated',update}});
      if(mode==='tool')update({sessionUpdate:'tool_call',toolCallId:'test'});
      if(mode==='changed')update({sessionUpdate:'current_mode_update',currentModeId:'auto'});
      update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'only text'}});
      send({id,result:{stopReason:'end_turn'}});
    }else if(method==='session/cancel')return;
    else process.exit(8);
  }
}
test('the isolated ACP peer accepts text, blocks tools, permission requests, client file access and mode changes',async t=>{
  const {cwd}=fixture(t);
  for(const mode of ['ok','permission','filesystem','tool','changed']){
    const child=spawn(process.execPath,['--input-type=module','-e','await ('+peer.toString()+')('+JSON.stringify(mode)+')'],
      {cwd,stdio:['pipe','pipe','ignore']});
    const run=isolatedConversation(child,cwd,AbortSignal.timeout(6000),ask=>ask('hello'));
    if(mode==='ok')assert.equal(await run,'only text');
    else await assert.rejects(run,/禁止调用原生工具|权限模式变化/,mode);
  }
});

async function cloudPeer(scenario){
  const {createInterface}=await import('node:readline');
  function send(msg){console.log(JSON.stringify({jsonrpc:'2.0',...msg}))}
  for await(const line of createInterface({input:process.stdin})){
    const {id,method}=JSON.parse(line);
    if(method==='initialize')send({id,result:{protocolVersion:1}});
    else if(method==='session/new')send({id,result:{sessionId:'iso',modes:{currentModeId:'default'}}});
    else if(method==='session/set_mode')send({id,result:{}});
    else if(method==='session/prompt'){
      const u=update=>send({method:'session/update',params:{sessionId:'iso',update}});
      if(scenario==='allowed'){
        u({sessionUpdate:'tool_call',toolCallId:'sw1',name:'search_web',kind:'search',status:'in_progress',args:{query:'stock'}});
        u({sessionUpdate:'tool_call_update',toolCallId:'sw1',status:'completed'});
        u({sessionUpdate:'tool_call',toolCallId:'ig1',name:'invoke_subagent',kind:'other',status:'in_progress',
          args:{TypeName:'image-generator',Role:'Artist',Prompt:'cat'}});
        u({sessionUpdate:'tool_call_update',toolCallId:'ig1',status:'completed'});
        u({sessionUpdate:'tool_call',toolCallId:'sm1',name:'send_message',kind:'other',status:'in_progress',
          args:{Recipient:'conv-1',Message:'retry'}});
        u({sessionUpdate:'tool_call_update',toolCallId:'sm1',status:'completed'});
      }else if(scenario==='search_only'){
        u({sessionUpdate:'tool_call',toolCallId:'sw1',name:'search_web',kind:'search',status:'in_progress',args:{query:'stock'}});
      }else if(scenario==='read_file'){
        u({sessionUpdate:'tool_call',toolCallId:'rf1',name:'read_file',kind:'read',status:'in_progress',args:{Path:'/etc/passwd'}});
      }else if(scenario==='run_command'){
        u({sessionUpdate:'tool_call',toolCallId:'rc1',name:'run_command',kind:'execute',status:'in_progress',args:{CommandLine:'ls'}});
      }else if(scenario==='browser_subagent'){
        u({sessionUpdate:'tool_call',toolCallId:'br1',name:'invoke_subagent',kind:'other',status:'in_progress',args:{TypeName:'browser',Role:'Web',Prompt:'open'}});
      }else if(scenario==='branch_image'){
        u({sessionUpdate:'tool_call',toolCallId:'bi1',name:'invoke_subagent',kind:'other',status:'in_progress',
          args:{TypeName:'image-generator',Workspace:'branch',Role:'Artist',Prompt:'cat'}});
      }else if(scenario==='uninvited_send_message'){
        u({sessionUpdate:'tool_call',toolCallId:'sm0',name:'send_message',kind:'other',status:'in_progress',args:{Recipient:'x',Message:'hi'}});
      }else if(scenario==='permission'){
        send({id:'p1',method:'session/request_permission',params:{sessionId:'iso'}});
      }
      u({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'cloud ok'}});
      send({id,result:{stopReason:'end_turn'}});
    }else if(method==='session/cancel')return;
    else process.exit(8);
  }
}

test('protected member cloud whitelist permits only search_web and image-generator, keeping all local/host tools blocked',async t=>{
  const {cwd}=fixture(t);
  const runScenario=(scenario,opts)=>{
    const child=spawn(process.execPath,['--input-type=module','-e','await ('+cloudPeer.toString()+')('+JSON.stringify(scenario)+')'],
      {cwd,stdio:['pipe','pipe','ignore']});
    return isolatedConversation(child,cwd,AbortSignal.timeout(6000),ask=>ask('hello'),opts);
  };
  // Attachment analysis (cloudTools=false) must STILL block search_web.
  await assert.rejects(runScenario('search_only'),/禁止调用原生工具/);
  // Protected member (cloudTools=true) allows search_web + image-generator + follow-up send_message.
  const stages=[];
  assert.equal(await runScenario('allowed',{cloudTools:true,onTool:e=>stages.push(e)}),'cloud ok');
  assert.ok(stages.some(e=>e.name==='搜索网络'&&e.phase==='start'));
  assert.ok(stages.some(e=>e.name==='生成图片'&&e.phase==='start'));
  // Every host/local/unapproved tool or permission request remains blocked even with cloudTools=true.
  for(const blocked of ['read_file','run_command','browser_subagent','branch_image','uninvited_send_message','permission']){
    await assert.rejects(runScenario(blocked,{cloudTools:true}),/禁止调用原生工具/,blocked);
  }
});

test('harvestGeneratedImages validates image bytes, rejects symlinks/fakes, preserves existing files and scrubs scratch paths',t=>{
  const f=fixture(t);
  const scratch=join(f.root,'agy-scratch'), brain=join(scratch,'gemini','antigravity-cli','brain','conv-1');
  mkdirSync(brain,{recursive:true,mode:0o700});
  const png=Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489','hex');
  const jpg=Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9','hex');
  const validPng=join(brain,'cat.png'), validJpg=join(brain,'star.jpeg');
  writeFileSync(validPng,png);
  writeFileSync(validJpg,jpg);
  writeFileSync(join(brain,'fake.png'),'not a png');
  writeFileSync(join(f.other,'secret.png'),png);
  symlinkSync(join(f.other,'secret.png'),join(brain,'link.png'));
  writeFileSync(join(f.cwd,'cat.png'),'existing user file');
  const raw='画好了：[cat.png](file://'+validPng+') 和 '+validJpg+'（临时目录 '+scratch+'/extra）';
  const result=harvestGeneratedImages({root:scratch,cwd:f.cwd,policy:f.policy,text:raw});
  assert.deepEqual(result.generatedFiles,['cat-2.png','star.jpg']);
  assert.equal(readFileSync(join(f.cwd,'cat.png'),'utf8'),'existing user file');
  assert.deepEqual(readFileSync(join(f.cwd,'cat-2.png')),png);
  assert.deepEqual(readFileSync(join(f.cwd,'star.jpg')),jpg);
  assert.ok(!existsSync(join(f.cwd,'fake.png'))&&!existsSync(join(f.cwd,'link.png')));
  assert.doesNotMatch(result.text,new RegExp(scratch.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')));
  assert.match(result.text,/cat-2\.png/);
  assert.match(result.text,/star\.jpg/);
});

test('broker injects a one-shot capability upgrade anchor when resuming pre-upgrade Antigravity member history',async t=>{
  const f=fixture(t);
  const prior=[{user:'今天股票走势',assistant:'抱歉，我目前无法联网获取实时行情数据。'}];
  let upgradedPrompt='', normalPrompt='';
  await broker({...f,prior,upgradedPrior:true,text:'分析一下今日股市为什么普跌',ask:async s=>{upgradedPrompt=s;return 'ok'}});
  assert.match(upgradedPrompt,/【环境能力已升级】/);
  assert.match(upgradedPrompt,/search_web/);
  assert.match(upgradedPrompt,/今天股票走势/);
  await broker({...f,prior,upgradedPrior:false,text:'继续聊',ask:async s=>{normalPrompt=s;return 'ok'}});
  assert.doesNotMatch(normalPrompt,/【环境能力已升级】/);
  assert.match(normalPrompt,/以本轮最新系统说明为准/);
});
