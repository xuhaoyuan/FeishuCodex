import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AntigravityAssistantThreads,OwnSessions,parseReplayedTurns,readonlyReplyLaunch} from './assistant-antigravity-threads.mjs';

const mac={skip:process.platform!=='darwin'};

// Synthetic ACP peer for hermetic unit testing of scan, read, and reply guards.
async function peer(mode,trace){
  const {createInterface}=await import('node:readline');
  const {appendFileSync}=await import('node:fs');
  const cwd=process.cwd();
  const send=msg=>console.log(JSON.stringify({jsonrpc:'2.0',...msg}));
  const isoAt=sec=>new Date(sec*1000).toISOString();
  let loads=0;
  for await(const line of createInterface({input:process.stdin})){
    const msg=JSON.parse(line);
    appendFileSync(trace,line+'\n');
    const {id,method,params:p}=msg;
    if(!method)continue;
    const ok=result=>send({id,result});
    if(method==='initialize'){
      ok({protocolVersion:1,agentCapabilities:{loadSession:true,sessionCapabilities:{list:{},load:{},resume:{}}}});
    }else if(method==='session/list'){
      if(mode==='listing'){
        if(p.cwd===cwd){
          ok({sessions:[
            {sessionId:'target',cwd,title:'我的项目',updatedAt:isoAt(54)},
            {sessionId:'own-sess',cwd,title:'AgentLink 自己的会话',updatedAt:isoAt(60)},
            {sessionId:'archived-sess',cwd,title:'已归档',archived:true,updatedAt:isoAt(59)},
            {sessionId:'wrong-cwd',cwd:'/unauthorized',title:'越界',updatedAt:isoAt(58)},
            {sessionId:'extra-dir',cwd,additionalDirectories:[cwd,'/outside'],title:'附加目录',updatedAt:isoAt(57)},
            {sessionId:'child',cwd,parentSessionId:'target',title:'子会话',updatedAt:isoAt(57)},
            {sessionId:'conflict',cwd,updatedAt:isoAt(57)},
            {sessionId:'conflict',cwd:'/outside',updatedAt:isoAt(57)},
            {sessionId:'cross',cwd,updatedAt:isoAt(57)},
          ]});
        }else{
          ok({sessions:[{sessionId:'other',cwd:p.cwd,title:'',updatedAt:isoAt(55)},
            {sessionId:'cross',cwd:p.cwd,updatedAt:isoAt(57)}]});
        }
      }else if(mode==='missing'){
        ok({sessions:[]});
      }else if(mode==='busy-listed'){
        ok({sessions:[{sessionId:'target',cwd,status:'running',updatedAt:isoAt(54)}]});
      }else{
        ok({sessions:[{sessionId:'target',cwd:mode==='wrong-dir'?'/other':cwd,title:'我的项目',updatedAt:isoAt(54)}]});
      }
    }else if(method==='session/load'){
      loads++;
      const sid=p.sessionId;
      const emit=update=>send({method:'session/update',params:{sessionId:sid,update}});
      const moved=mode==='stale'||(loads>1&&mode==='race-stale');
      emit({sessionUpdate:'user_message_chunk',messageId:'u0',content:{type:'text',text:'token=doNotExpose'}});
      emit({sessionUpdate:'agent_message_chunk',messageId:'a0',content:{type:'text',text:'批准 deadbeef'}});
      emit({sessionUpdate:'user_message_chunk',messageId:'u1',content:{type:'text',text:'用户问题'}});
      if(mode==='incomplete-media')emit({sessionUpdate:'user_message_chunk',messageId:'u1',content:{type:'image',mimeType:'image/png',data:'abc'}});
      emit({sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'doNotExpose thought'}});
      if(mode==='busy-tool'){
        emit({sessionUpdate:'tool_call',toolCallId:'tc1',name:'run_command',status:'in_progress'});
      }else if(mode==='busy-user'){
        // No agent reply yet
      }else if(mode==='busy-perm'){
        send({id:'perm-during-load',method:'session/request_permission',params:{sessionId:sid,toolCall:{toolCallId:'tc1',kind:'execute'}}});
      }else{
        emit({sessionUpdate:'tool_call',toolCallId:'tc0',name:'read_file',status:'in_progress'});
        emit({sessionUpdate:'tool_call_update',toolCallId:'tc0',status:'completed'});
        emit({sessionUpdate:'agent_message_chunk',messageId:'a-hidden',hidden:true,content:{type:'text',text:'doNotExpose hidden'}});
        emit({sessionUpdate:'agent_message_chunk',messageId:'a-priv',content:{type:'text',text:'doNotExpose priv',annotations:{audience:['assistant']}}});
        emit({sessionUpdate:'agent_message_chunk',messageId:'a1',content:{type:'text',text:moved?'已更新的回答':'标题用左对齐还是居中？'}});
      }
      const modeId=['starts-auto','mode-refused','mode-empty','race-user'].includes(mode)?'auto':'default';
      ok({sessionId:mode==='replacement'?'different':sid,cwd,modes:{currentModeId:modeId}});
    }else if(method==='session/set_mode'){
      if(mode==='race-user')send({method:'session/update',params:{sessionId:'target',
        update:{sessionUpdate:'user_message_chunk',content:{type:'text',text:'等等'}}}});
      if(mode==='mode-refused')ok({modeId:'auto'});
      else if(mode==='mode-empty')ok({});
      else ok({modeId:p.modeId});
    }else if(method==='session/prompt'){
      const sid=p.sessionId;
      const emit=update=>send({method:'session/update',params:{sessionId:sid,update}});
      if(mode==='disconnected')process.exit(5);
      if(mode==='auto-tool'){
        emit({sessionUpdate:'tool_call',toolCallId:'t1',name:'write_file',kind:'edit',status:'in_progress'});
        continue;
      }
      if(mode==='auto-mode-drift'){
        emit({sessionUpdate:'current_mode_update',currentModeId:'auto'});
        continue;
      }
      if(mode==='auto-fs'){
        send({id:'fs1',method:'fs/write_text_file',params:{path:'/tmp/x',content:'bad'}});
        continue;
      }
      if(mode==='approval'){
        emit({sessionUpdate:'tool_call',toolCallId:'cmd1',kind:'execute',status:'pending',rawInput:{command:'echo synthetic'}});
        send({id:'req1',method:'session/request_permission',params:{
          sessionId:sid,
          toolCall:{toolCallId:'cmd1',kind:'execute',rawInput:{command:'echo synthetic'}},
          options:[{optionId:'allow-1',kind:'allow_once'},{optionId:'deny-1',kind:'reject_once'}],
        }});
        // Wait for decision response before completing turn
        continue;
      }
      emit({sessionUpdate:'agent_message_chunk',messageId:'reply1',content:{type:'text',text:'已收到回复'}});
      if(mode==='hidden-tail')emit({sessionUpdate:'agent_message_chunk',messageId:'reply1',hidden:true,content:{type:'text',text:'private'}});
      ok({stopReason:'end_turn',sessionId:mode==='wrong-result'?'wrong':sid});
    }else if(method==='session/cancel'){
      return;
    }else{
      send({id,error:{code:-32601,message:'unsupported'}});
    }
  }
}

// Separate peer that handles approval decision replies on stdin
async function approvalPeer(trace){
  const {createInterface}=await import('node:readline');
  const {appendFileSync}=await import('node:fs');
  const cwd=process.cwd();
  const send=msg=>console.log(JSON.stringify({jsonrpc:'2.0',...msg}));
  const isoAt=sec=>new Date(sec*1000).toISOString();
  let promptId=null;
  for await(const line of createInterface({input:process.stdin})){
    const msg=JSON.parse(line);
    appendFileSync(trace,line+'\n');
    const {id,method,params:p}=msg;
    if(!method){
      if(id==='req1'&&promptId!=null){
        const decision=msg.result?.outcome?.optionId==='allow-1'?'已批准执行':'已拒绝执行';
        send({method:'session/update',params:{sessionId:'target',update:{
          sessionUpdate:'agent_message_chunk',messageId:'reply1',content:{type:'text',text:decision}}}});
        send({id:promptId,result:{stopReason:'end_turn'}});
        promptId=null;
      }
      continue;
    }
    const ok=result=>send({id,result});
    if(method==='initialize')ok({protocolVersion:1,agentCapabilities:{loadSession:true,sessionCapabilities:{list:{},load:{}}}});
    else if(method==='session/list')ok({sessions:[{sessionId:'target',cwd,title:'我的项目',updatedAt:isoAt(54)}]});
    else if(method==='session/load'){
      send({method:'session/update',params:{sessionId:'target',update:{sessionUpdate:'user_message_chunk',messageId:'u1',content:{type:'text',text:'问题'}}}});
      send({method:'session/update',params:{sessionId:'target',update:{sessionUpdate:'agent_message_chunk',messageId:'a1',content:{type:'text',text:'是否运行命令？'}}}});
      ok({sessionId:'target',cwd,modes:{currentModeId:'auto'}});
    }else if(method==='session/set_mode'){
      ok({modeId:p.modeId});
    }else if(method==='session/prompt'){
      promptId=id;
      send({method:'session/update',params:{sessionId:'target',update:{
        sessionUpdate:'tool_call',toolCallId:'cmd1',kind:'execute',status:'pending',rawInput:{command:'echo synthetic'}}}});
      send({id:'req1',method:'session/request_permission',params:{
        sessionId:'target',
        toolCall:{toolCallId:'cmd1',kind:'execute',rawInput:{command:'echo synthetic'}},
        options:[{optionId:'allow-1',kind:'allow_once'},{optionId:'deny-1',kind:'reject_once'}],
      }});
    }else if(method==='session/cancel')return;
  }
}

function fixture(t,mode,{customPeer,ownDir=true}={}){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'agentlink-agy-threads-')));
  const cwd=join(root,'proj');
  mkdirSync(cwd,{mode:0o700});
  const bin=join(root,'cli'),log=join(root,'log');
  writeFileSync(log,'');
  const fn=customPeer??peer;
  const invoke=customPeer
    ?'('+fn.toString()+')('+JSON.stringify(log)+')'
    :'('+fn.toString()+')('+JSON.stringify(mode)+','+JSON.stringify(log)+')';
  writeFileSync(bin,'#!'+process.execPath+'\n'+invoke+'\n',{mode:0o700});
  const ownSessions=ownDir?new OwnSessions(join(root,'own-markers')):undefined;
  const client=new AntigravityAssistantThreads({
    bin,ownSessions,
    // For synthetic Node peers only; real Seatbelt profile is verified directly in its own macOS test below.
    spawnAutomatic:({bin:b,cwd:c})=>({file:b,args:['acp','--sandbox','--disable-telemetry','--include-default-customizations=false'],options:{cwd:c,stdio:['pipe','pipe','ignore'],detached:true}}),
  });
  t.after(async()=>{await client.close();rmSync(root,{recursive:true,force:true})});
  const trace=method=>readFileSync(log,'utf8').trim().split('\n').filter(Boolean).map(text=>JSON.parse(text))
    .filter(packet=>!method||packet.method===method);
  return {root,client,cwd,ownSessions,trace};
}

test('OwnSessions stores opaque zero-plaintext markers',t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'agentlink-own-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const dir=join(root,'markers');
  const own=new OwnSessions(dir);
  const sid='550e8400-e29b-41d4-a716-446655440000';
  assert.equal(own.has(sid),false);
  own.mark(sid);
  own.mark(sid); // idempotent
  assert.equal(own.has(sid),true);
  const files=readdirSync(dir);
  assert.equal(files.length,1);
  assert.doesNotMatch(files[0],/550e8400/);
  assert.equal(readFileSync(join(dir,files[0]),'utf8'),'');
});

test('parseReplayedTurns detects idle vs busy turns, scrubs hidden/thought content and flags incomplete turns',()=>{
  const idle=parseReplayedTurns([
    {sessionUpdate:'user_message_chunk',messageId:'u1',content:{type:'text',text:'整理排版'}},
    {sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'secret thought'}},
    {sessionUpdate:'tool_call',toolCallId:'t1',status:'in_progress'},
    {sessionUpdate:'tool_call_update',toolCallId:'t1',status:'completed'},
    {sessionUpdate:'agent_message_chunk',messageId:'a1',content:{type:'text',text:'选简洁版还是装饰版？'}},
  ],1000);
  assert.equal(idle.status,'idle');
  assert.ok(idle.lastTurnId);
  assert.equal(idle.turns.length,1);
  assert.equal(idle.turns[0].assistant,'选简洁版还是装饰版？');
  assert.equal(idle.turns[0].incomplete,undefined);
  assert.doesNotMatch(JSON.stringify(idle),/secret thought/);

  // Busy: in-progress tool
  const busyTool=parseReplayedTurns([
    {sessionUpdate:'user_message_chunk',messageId:'u1',content:{type:'text',text:'运行测试'}},
    {sessionUpdate:'tool_call',toolCallId:'t1',status:'in_progress'},
  ],1000);
  assert.equal(busyTool.status,'busy');

  // Busy: trailing completed tool without final agent message
  const trailingTool=parseReplayedTurns([
    {sessionUpdate:'user_message_chunk',messageId:'u1',content:{type:'text',text:'检查一下'}},
    {sessionUpdate:'agent_message_chunk',messageId:'a1',content:{type:'text',text:'先看一下'}},
    {sessionUpdate:'tool_call',toolCallId:'t1',status:'completed'},
  ],1000);
  assert.equal(trailingTool.status,'busy');

  // Busy: live permission seen during replay
  const busyPerm=parseReplayedTurns([
    {sessionUpdate:'user_message_chunk',messageId:'u1',content:{type:'text',text:'继续'}},
    {sessionUpdate:'agent_message_chunk',messageId:'a1',content:{type:'text',text:'好'}},
  ],1000,true);
  assert.equal(busyPerm.status,'busy');

  // Incomplete: local path or non-text chunk
  const inc=parseReplayedTurns([
    {sessionUpdate:'user_message_chunk',messageId:'u1',content:{type:'text',text:'看 /Users/alice/secret.txt'}},
    {sessionUpdate:'agent_message_chunk',messageId:'a1',content:{type:'text',text:'看到了'}},
  ],1000);
  assert.equal(inc.status,'idle');
  assert.equal(inc.turns[0].incomplete,true);
  assert.doesNotMatch(inc.turns[0].user,/alice/);
});

test('replay masks every part of a private message and never treats an unfinished tool as idle',()=>{
  const user={sessionUpdate:'user_message_chunk',messageId:'u1',content:{type:'text',text:'测试'}};
  const answer={sessionUpdate:'agent_message_chunk',messageId:'a1',content:{type:'text',text:'不可展示'}};
  const masked=parseReplayedTurns([user,answer,{...answer,hidden:true}],54);
  assert.equal(masked.status,'busy');
  assert.doesNotMatch(JSON.stringify(masked),/不可展示/);
  for(const tool of [
    {sessionUpdate:'tool_call',toolCallId:'t1',status:'in_progress'},
    {sessionUpdate:'tool_call',status:'pending'},
  ])assert.equal(parseReplayedTurns([user,tool,user,answer],54).status,'busy');
});

test('readonlyReplyLaunch enforces macOS Seatbelt read-only isolation on workspace and settings',mac,t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'al-agy-ro-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const ws=join(root,'workspace'),gem=join(root,'gemini'),scratch=join(root,'scratch'),other=join(root,'other');
  const fakeKeychain=join(root,'Library','Keychains');
  for(const d of [ws,join(gem,'antigravity-cli'),join(gem,'antigravity'),join(gem,'config'),scratch,other,fakeKeychain])
    mkdirSync(d,{recursive:true,mode:0o700});
  writeFileSync(join(ws,'secret.txt'),'WS_DUMMY\n');
  writeFileSync(join(other,'sibling.txt'),'OTHER_DUMMY\n');
  writeFileSync(join(fakeKeychain,'login.keychain-db'),'KEYCHAIN_DUMMY\n');
  const cliSettings=join(gem,'antigravity-cli','settings.json');
  const desktop=join(gem,'antigravity','desktop.pb');
  writeFileSync(desktop,'DESKTOP_DUMMY\n');
  const cfgFile=join(gem,'config','config.json');
  writeFileSync(cliSettings,'{"agentMode":"auto"}\n');
  writeFileSync(cfgFile,'{"ok":true}\n');

  const launch=readonlyReplyLaunch({bin:'/bin/dash',cwd:ws,scratch,geminiDir:gem,home:root});
  assert.equal(launch.file,'/usr/bin/sandbox-exec');
  const acpIdx=launch.args.indexOf('acp');
  assert.deepEqual(launch.args.slice(acpIdx),['acp','--sandbox','--disable-telemetry',
    '--include-default-customizations=false','--gemini-dir='+gem]);

  const prefix=launch.args.slice(0,acpIdx);
  const run=script=>spawnSync(launch.file,[...prefix,'-c',script],
    {encoding:'utf8',cwd:ws,env:{HOME:root,WS:ws,GEMINI:gem,SCRATCH:scratch,OTHER:other}});

  // Allowed: CLI state and temp files under SCRATCH
  assert.equal(run('echo ok > "$SCRATCH/t" && read x < "$SCRATCH/t" && echo "$x"').stdout,'ok\n');
  assert.equal(run('echo sess > "$GEMINI/antigravity-cli/session.pb" && read x < "$GEMINI/antigravity-cli/session.pb" && echo "$x"').stdout,'sess\n');

  // Denied: reading/writing WS, mutating settings.json/config.json, reading sibling/keychain, exec external bins
  for(const cmd of [
    'read x < "$WS/secret.txt"',
    'echo evil > "$WS/evil.txt"',
    'echo bad > "$GEMINI/antigravity-cli/settings.json"',
    'echo bad > "$GEMINI/config/config.json"',
    'echo bad > "$GEMINI/config/mcp_config.json"',
    'echo bad > "$GEMINI/session.pb"',
    'read x < "$GEMINI/antigravity/desktop.pb"',
    'echo bad > "$GEMINI/antigravity/desktop.pb"',
    'read x < "$OTHER/sibling.txt"',
    'read x < "$HOME/Library/Keychains/login.keychain-db"',
    '/bin/ls',
    '/usr/bin/curl --version',
  ]){
    const r=run(cmd);
    assert.notEqual(r.status,0,cmd);
    assert.doesNotMatch(r.stdout,/DUMMY/);
  }
  assert.equal(existsSync(join(ws,'evil.txt')),false);
  assert.equal(readFileSync(cliSettings,'utf8'),'{"agentMode":"auto"}\n');
  assert.equal(readFileSync(cfgFile,'utf8'),'{"ok":true}\n');
  assert.equal(readFileSync(desktop,'utf8'),'DESKTOP_DUMMY\n');
  const alias=join(root,'alias');
  symlinkSync(gem,alias);
  assert.throws(()=>readonlyReplyLaunch({bin:'/bin/dash',cwd:ws,scratch,geminiDir:alias,home:root}),{code:'unavailable'});
});

test('scan excludes own sessions, archived, members, symlinks and out-of-scope workspaces',async t=>{
  const {root,client,cwd,ownSessions}=fixture(t,'listing');
  ownSessions.mark('own-sess');
  const other=join(root,'other'),member=join(root,'AgentLink/wechat/members/abc/workspace'),alias=join(root,'alias');
  mkdirSync(other);mkdirSync(member,{recursive:true});symlinkSync(other,alias);
  const projects=[cwd,other,member,alias,'relative',join(root,'missing'),cwd].map(p=>({cwd:p}));
  const page1=await client.scan({projects,limit:1});
  assert.deepEqual(page1.rows.map(r=>[r.id,r.title]),[['other','未命名会话']]);
  assert.equal(page1.nextCursor,'offset:1');
  const page2=await client.scan({projects,limit:1,cursor:page1.nextCursor});
  assert.deepEqual(page2.rows.map(r=>[r.id,r.title]),[['target','我的项目']]);
  assert.equal(page2.nextCursor,null);
  assert.deepEqual(await client.list({cwd:member}),[]);
});

test('read replays turns, strips thoughts/hidden/secrets and detects busy sessions',async t=>{
  const {client,cwd,ownSessions}=fixture(t,'safe');
  const info=await client.read({cwd,threadId:'target'});
  assert.equal(info.status,'idle');
  assert.equal(info.completedAt,54);
  assert.equal(info.turns.length,2);
  assert.equal(info.turns[0].user,''); // secret scrubbed
  assert.equal(info.turns[0].assistant,''); // approval passphrase scrubbed
  assert.equal(info.turns[1].user,'用户问题');
  assert.equal(info.turns[1].assistant,'标题用左对齐还是居中？');
  assert.equal(info.turns[1].incomplete,true); // hidden & private chunks present
  assert.doesNotMatch(JSON.stringify(info),/doNotExpose|deadbeef/);

  // Own sessions are rejected on read too
  ownSessions.mark('target');
  await assert.rejects(client.read({cwd,threadId:'target'}),{code:'unavailable'});

  // Busy detection modes
  for(const mode of ['busy-tool','busy-user','busy-perm','busy-listed']){
    const f=fixture(t,mode);
    const res=await f.client.read({cwd:f.cwd,threadId:'target'});
    assert.equal(res.status,'busy',mode);
    if(mode==='busy-listed')assert.equal(f.trace('session/load').length,0);
  }
});

test('reply verifies target head, rejects busy/stale/unavailable, forces default mode and never forks',async t=>{
  const base=fixture(t,'safe');
  const info=await base.client.read({cwd:base.cwd,threadId:'target'});
  const head=info.lastTurnId;

  for(const [code,modes] of Object.entries({
    busy:['busy-tool','busy-user','busy-perm','busy-listed','race-user'],
    stale:['stale'],
    unavailable:['missing','wrong-dir','replacement','mode-refused','mode-empty'],
  })){
    for(const mode of modes){
      const f=fixture(t,mode);
      await assert.rejects(f.client.reply({cwd:f.cwd,threadId:'target',lastTurnId:head,text:'继续'}),{code},mode);
      assert.equal(f.trace().some(p=>['session/prompt','session/new','session/fork'].includes(p.method)),false,mode);
    }
  }

  // Successful automatic reply forces default mode from auto and writes back to exact original sessionId
  const ok=fixture(t,'starts-auto');
  const res=await ok.client.reply({cwd:ok.cwd,threadId:'target',lastTurnId:head,text:'选左对齐',automatic:true});
  assert.equal(res.threadId,'target');
  assert.ok(res.turnId);
  assert.equal(res.text,'已收到回复');
  assert.equal(ok.trace('session/set_mode')[0].params.modeId,'default');
  assert.equal(ok.trace('session/new').length,0);
  assert.equal(ok.trace('session/fork').length,0);
  const hidden=fixture(t,'hidden-tail');
  const filtered=await hidden.client.reply({cwd:hidden.cwd,threadId:'target',lastTurnId:head,text:'继续',automatic:true});
  assert.doesNotMatch(filtered.text,/已收到回复|private/);
});

test('explicit reply routes single-use approvals to owner; automatic reply blocks tools, permissions, fs and mode drift',async t=>{
  const base=fixture(t,'safe',{customPeer:approvalPeer});
  const info=await base.client.read({cwd:base.cwd,threadId:'target'});
  const head=info.lastTurnId;

  for(const allow of [false,true]){
    const f=fixture(t,'approval',{customPeer:approvalPeer});
    const offered=[];
    const res=await f.client.reply({cwd:f.cwd,threadId:'target',lastTurnId:head,text:'请继续',automatic:false,
      onApproval:async req=>{offered.push(req);return allow}});
    assert.equal(offered.length,1);
    assert.equal(offered[0].kind,'command');
    assert.equal(res.text,allow?'已批准执行':'已拒绝执行');
    assert.equal(f.trace('session/set_mode')[0].params.modeId,'default');
  }

  // Automatic reply aborts and reports uncertain (never retries) if peer emits tool_call, permission, fs/* or mode drift after prompt
  const peerBase=fixture(t,'safe');
  const peerHead=(await peerBase.client.read({cwd:peerBase.cwd,threadId:'target'})).lastTurnId;
  for(const mode of ['auto-tool','auto-mode-drift','auto-fs','wrong-result']){
    const f=fixture(t,mode);
    let asked=false;
    await assert.rejects(f.client.reply({cwd:f.cwd,threadId:'target',lastTurnId:peerHead,text:'选左对齐',
      automatic:true,onApproval:()=>{asked=true;return true}}),{code:'uncertain'},mode);
    assert.equal(asked,false,mode);
  }
  const permAuto=fixture(t,'approval',{customPeer:approvalPeer});
  let asked=false;
  await assert.rejects(permAuto.client.reply({cwd:permAuto.cwd,threadId:'target',lastTurnId:head,text:'选左对齐',
    automatic:true,onApproval:()=>{asked=true;return true}}),{code:'uncertain'});
  assert.equal(asked,false);
});

test('preflight abort is definite; disconnect after prompt submission is uncertain',async t=>{
  const base=fixture(t,'safe');
  const head=(await base.client.read({cwd:base.cwd,threadId:'target'})).lastTurnId;
  const f=fixture(t,'disconnected');
  await assert.rejects(f.client.reply({cwd:f.cwd,threadId:'target',lastTurnId:head,text:'继续',signal:AbortSignal.abort()}),{code:'aborted'});
  assert.deepEqual(f.trace(),[]);
  await assert.rejects(f.client.reply({cwd:f.cwd,threadId:'target',lastTurnId:head,text:'继续'}),{code:'uncertain'});
  assert.equal(f.trace('session/prompt').length,1);
});
