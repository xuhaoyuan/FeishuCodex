import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,readFileSync,realpathSync,renameSync,rmSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {Bridge,safeText,storeState} from './bridge.mjs';
import {bindAssistant,workspaceLocks} from './main.mjs';
import {PersonalAssistant} from './assistant.mjs';

function fixture(t){
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'assistant-test-')));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const projects=['设计','移动端'].map(name=>{
    const cwd=join(dir,name);
    mkdirSync(cwd);
    return {name,cwd};
  });
  const since=Date.now()-60000,at=Math.floor((Date.now()-5000)/1000);
  const stage={id:'target',title:'样式调整',lastTurnId:'last',status:'idle',updatedAt:at,completedAt:at,
    cwd:projects[1].cwd,turns:[{id:'last',user:'请按极简风格整理排版',assistant:'标题用简洁版还是装饰版？'}]};
  const replies=[],decisions=[],reads=[],logs=[],calls=[];
  const model={async close(){},async decide(q){
    decisions.push(q);
    if(q.data.proposed)return {ordinary:true};
    if(q.data.candidates)return {action:'local'};
    if(q.data.sessions)return {text:'排版已完成。'};
    return {action:'reply',text:'建议选简洁版，符合极简风格。'};
  }};
  const threads={
    async scan({projects}){assert.ok(projects.includes(stage.cwd));return {rows:[structuredClone(stage)]}},
    async read(request){reads.push(request);return structuredClone(stage)},
    async reply(options){
      replies.push(options);
      return {threadId:stage.id,turnId:'new-turn',text:'已经记下。'};
    }
  };
  const lockRoot=join(dir,'locks'),acquire=workspaceLocks(lockRoot);
  let seq=0;
  const create=(channel='feishu',options={},policy={})=>{
    const sent=[],cards=[],wechat=channel==='wechat',owner=wechat?'test@im.wechat':'ou_me';
    const store=storeState(join(dir,channel+'-assistant.json'));
    const assistant=new PersonalAssistant({scope:channel,since,projects,threads,model,acquire,safeText,...policy,
      sharedDir:join(lockRoot,'assistant'),store,log:e=>logs.push(e)});
    const transport={async send(msg){sent.push(msg);return {messageId:'811'}},
      async card(card){cards.push(card);return {chatId:'oc_me',messageId:'om_card'}},async updateCard(){}};
    const agent={async close(){},async run(q){
      calls.push(q);
      const lookup=['看看移动端的进展','请告诉移动端不要发布'].includes(q.text);
      const cue=q.assistantInstructions?.match(/\[\[ALASSIST:[a-f0-9]{32}\]\]/)?.[0];
      return {text:lookup?cue:'独立回复',threadId:'original'};
    }};
    const bridge=new Bridge({channel,owner,botId:'test@im.bot',boundAt:since-1000,modeAt:since,engine:'codex',projects,
      store:storeState(join(dir,channel+'-normal.json')),inboxBase:dir,assistant,agent,transport,acquire,log:e=>logs.push(e),...options});
    t.after(()=>bridge.close());
    const receive=(content,extra={})=>bridge.receive({senderId:owner,chatId:wechat?owner:'oc_me',senderType:'user',chatType:'p2p',
      createTime:Date.now(),messageId:'om_'+ ++seq,rawContentType:'text',text:content,content,...extra});
    const send=async text=>{await receive(text);await bridge.job};
    return {assistant,bridge,sent,cards,send,receive,store};
  };
  return {dir,projects,since,stage,replies,decisions,reads,logs,calls,model,threads,create,acquire,lockRoot};
}

test('two primary listeners and restarts claim one ordinary question in the original thread',async t=>{
  const {create,stage,replies,dir}=fixture(t);
  const a=create(),b=create('wechat');
  await Promise.all([a.bridge.checkAssistant(),b.bridge.checkAssistant()]);
  assert.equal(a.sent.length+b.sent.length,1);
  assert.equal(replies.length,1);
  assert.equal(replies[0].threadId,stage.id);
  assert.equal(replies[0].cwd,stage.cwd);
  assert.equal(replies[0].lastTurnId,'last');
  assert.equal(replies[0].automatic,true);
  assert.equal(replies[0].onApproval,undefined);
  assert.match(replies[0].text,/私人助理.*\n.*不授予.*\n建议选简洁版/);
  assert.equal(a.bridge.id,undefined);
  await a.bridge.close();
  await create().bridge.checkAssistant();
  await b.bridge.checkAssistant();
  assert.equal(replies.length,1);
  assert.doesNotMatch(readFileSync(join(dir,'feishu-assistant.json'),'utf8'),/极简风格|建议选|装饰版/);
});

for(const channel of ['feishu','wechat'])test(channel+' important choice goes to owner only, explicit decision survives restart and is sent once',async t=>{
  const {create,stage,replies,decisions}=fixture(t);
  stage.turns[0].assistant='是否发布到生产环境？';
  const a=create(channel);
  await a.bridge.checkAssistant();
  assert.equal(replies.length,0);
  assert.equal(decisions.length,1);
  assert.match(a.sent[0],/待你决定.*移动端/);
  const ref=a.sent[0].match(/回复 ([a-f0-9]{8})/)[1];
  await a.bridge.close();
  const b=create(channel);
  await b.send('/待办');
  assert.match(b.sent.at(-1),/是否发布/);
  await b.receive('/回复 '+ref+' 执行',{senderId:'ou_other'});
  await b.receive('/回复 '+ref+' 执行',{createTime:Date.now()-70000});
  await b.send('/回复 00000000 执行');
  assert.equal(replies.length,0);
  await b.send('/回复 '+ref+' 先不发布');
  await b.send('/回复 '+ref+' 再次发送');
  await b.send('/待办');
  assert.equal(replies.length,1);
  assert.equal(replies[0].automatic,false);
  assert.match(replies[0].text,/\n先不发布$/);
  assert.match(b.sent.at(-1),/目前没有/);
});

test('prior high-impact context, own previous replies and malformed judgments never auto-delegate',async t=>{
  for(const kind of ['prior','own','invalid','ambiguous']){
    const {stage,create,replies,model}=fixture(t);
    if(kind==='prior')stage.turns.unshift({id:'one',user:'生产环境数据迁移',assistant:'这个操作会清空数据。'});
    if(kind==='own')stage.turns[0].user='【AgentLink 私人助理】\n简洁版';
    if(kind==='invalid')model.decide=async()=>({action:'reply',text:'无关动作',execute:true});
    if(kind==='ambiguous')model.decide=async()=>({action:'reply',text:'可以'});
    const {bridge,sent}=create();
    await bridge.checkAssistant();
    assert.equal(replies.length,0);
    assert.match(sent[0],/待你决定/);
  }
});

test('history, busy targets, non-questions and newly substituted directories are ignored',async t=>{
  for(const kind of ['history','busy','none','symlink','replaced']){
    const {create,threads,stage,projects,since,replies,model}=fixture(t);
    const {bridge,sent}=create();
    if(kind==='history')stage.completedAt=Math.floor(since/1000);
    if(kind==='busy')stage.status='busy';
    if(kind==='none')model.decide=async()=>({action:'none'});
    if(['symlink','replaced'].includes(kind)){
      const target=stage.cwd;
      renameSync(target,target+'.old');
      if(kind==='symlink')symlinkSync(projects[0].cwd,target);else mkdirSync(target);
      threads.scan=async({projects})=>{assert.deepEqual(projects,[target.replace('移动端','设计')]);return {rows:[stage]}};
    }
    await bridge.checkAssistant();
    assert.deepEqual([sent,replies],[[],[]]);
  }
});

test('stale decisions cannot reply, even if timestamps did not change',async t=>{
  const {create,stage,replies}=fixture(t);
  const {bridge,sent,send}=create('wechat');
  stage.turns[0].assistant='需要先删除旧文件吗？';
  await bridge.checkAssistant();
  const ref=sent[0].match(/回复 (\w+)/)[1];
  stage.turns.push({id:'new',user:'等等',assistant:'好'});
  stage.lastTurnId='new';
  await send('/回复 '+ref+' 不要');
  assert.equal(replies.length,0);
  assert.match(sent.at(-1),/已更新/);
});

test('ignoring a pending question, including after restart, does not change its thread',async t=>{
  const {create,stage,replies}=fixture(t);
  stage.turns[0].assistant='是否购买服务？';
  const {bridge,sent,send}=create();
  await bridge.checkAssistant();
  const ref=sent[0].match(/回复 (\w+)/)[1];
  await send('/忽略 '+ref);
  await bridge.close();
  const b=create();
  await b.bridge.checkAssistant();
  await b.send('/待办');
  assert.equal(b.sent.length,1);
  assert.match(b.sent[0],/目前没有/);
  assert.equal(replies.length,0);
});

test('busy before submission can retry once with revalidation, uncertain never retries',async t=>{
  for(const code of ['busy','uncertain']){
    const {create,threads,replies}=fixture(t);
    const {bridge,assistant,sent}=create();
    const original=threads.reply;
    let attempts=0;
    threads.reply=async q=>{if(!attempts++)throw Object.assign(Error(),{code});return original(q)};
    await bridge.checkAssistant();
    if(code==='busy'){
      assert.equal(sent.length,0);
      assistant.state.pending[0].retryAt=Date.now()-1;
    }
    await bridge.checkAssistant();
    await bridge.checkAssistant();
    assert.equal(replies.length,code==='busy'?1:0);
    assert.equal(sent.length,1);
    assert.match(sent[0],code==='busy'?/已回复/:/未重发/);
  }
});

test('WeChat reports only the failing assistant stage, even if an RPC sends arbitrary details',async t=>{
  const {create,logs,calls,replies}=fixture(t);
  const {assistant,send,sent}=create('wechat');
  for(const [stage,expect] of [
    ['settings',/分工/],['scan',/会话列表/],['model',/会话分析/],
    ['read',/目标会话/],['transfer',/确认这次转达/],['unknown',/核对/]
  ]){
    const code='assistant-'+stage+'-failed';
    assistant.request=async()=>{throw Object.assign(Error('private rpc detail'),{code})};
    const start=logs.length;
    await send('/助理 会话');
    assert.ok(logs.slice(start).includes(stage==='unknown'?'assistant-check-failed':code));
    assert.match(sent.at(-1),expect);
    assert.doesNotMatch(sent.at(-1),/private rpc detail|assistant-\w+-failed/);
  }
  assert.equal(calls.length+replies.length,0);
});

test('a local workspace failure is reported separately and cannot be replayed as a delegation',async t=>{
  const {create,logs,calls,replies}=fixture(t);
  const {assistant,send,sent}=create('wechat',{acquire(){throw Error('private path')}});
  assistant.request=async()=>null;
  await send('你好');
  assert.equal(calls.length+replies.length,0);
  assert.ok(logs.includes('turn_error')&&!logs.includes('assistant-check-failed'));
  assert.match(sent.at(-1),/当前工作区/);
  assert.doesNotMatch(sent.at(-1),/私人助理|private path/);
});

test('assistant routes summaries and unrelated tasks without changing the selected thread',async t=>{
  const {create,model,calls,replies}=fixture(t);
  const {bridge,sent,send}=create();
  await send('你好');
  assert.equal(calls[0].text,'你好');
  const previous=bridge.id;
  const decide=model.decide;
  model.decide=async q=>q.data.candidates?{action:'summary',targets:[q.data.candidates[0].ref]}:decide(q);
  await send('看看移动端的进展');
  assert.match(sent.at(-1),/排版已完成/);
  assert.equal(bridge.id,previous);
  await send('/状态');
  assert.match(sent.at(-1),/私人助理/);
  assert.equal(replies.length,0);
});

test('delegate confirmation is bound to original owner and exact target, independent from CLI permissions',async t=>{
  const {create,model,replies,threads}=fixture(t);
  const {bridge,receive,cards}=create();
  model.decide=async q=>({action:'reply',targets:[q.data.candidates[0].ref],text:'请先不要发布'});
  const send=threads.reply;
  threads.reply=async q=>{
    assert.equal(q.automatic,false);
    assert.equal(await q.onApproval({kind:'command',cwd:q.cwd,command:'echo example'}),false);
    return send(q);
  };
  await receive('请告诉移动端不要发布');
  const waitCard=async n=>{
    for(let i=0;i<100&&cards.length<n;i++)await delay(2);
    assert.equal(cards.length,n);
    const p=bridge.pending;
    return {kind:'approval',senderId:'ou_me',chatId:'oc_me',messageId:p.messageId,nonce:p.nonce,eventId:'evt-'+n,decision:'approve',createTime:Date.now()};
  };
  const first=await waitCard(1);
  assert.match(cards[0].header.title.content,/会话回复确认/);
  assert.equal(bridge.receiveDecision({...first,senderId:'ou_other'}),false);
  assert.equal(bridge.receiveDecision(first),true);
  const second=await waitCard(2);
  assert.equal(bridge.receiveDecision(first),false);
  assert.match(cards[1].header.title.content,/命令审批/);
  assert.equal(bridge.receiveDecision({...second,decision:'deny'}),true);
  await bridge.job;
  assert.equal(replies.length,1);
});

test('assistant can be constructed for Codex and Antigravity primary bindings without cross-engine dependency, never for members or absent grants',async t=>{
  const {projects,dir,acquire,lockRoot,since}=fixture(t);
  for(const binding of [
    {engine:'codex',member:{access:'owner'}},
    {engine:'codex',member:{access:'private'}},
    {engine:'antigravity',member:{access:'owner'}},
    {engine:'antigravity',member:{access:'shared'}},
    {engine:'antigravity',member:{access:'private'}},
    {engine:'codex'},
    {engine:'antigravity'},
  ]){
    const cfg={projects,bin:'/fake/cli',codex:'/fake/codex',agy:'/fake/agy',
      assistantMode:!!binding.member,assistantModeAt:since,boundAt:since-1000,owner:'test@im.wechat',botId:'test@im.bot'};
    assert.equal(await bindAssistant({cfg,channel:'wechat',base:dir,binding,acquire,lockRoot}),undefined);
  }
  // Antigravity primary works with zero Codex path/login and keeps separate state and claim stores.
  for(const channel of ['feishu','wechat']){
    const base=join(dir,'agy-'+channel);
    mkdirSync(base,{mode:0o700});
    const cfg=channel==='feishu'
      ?{projects,agy:'/fake/agy',owner:'ou_me',appId:'cli_a',boundAt:since-1000,assistantMode:true,assistantModeAt:since}
      :{projects,bin:'/fake/agy',owner:'test@im.wechat',botId:'test@im.bot',boundAt:since-1000,assistantMode:true,assistantModeAt:since};
    const instance=await bindAssistant({cfg,channel,base,binding:{engine:'antigravity'},acquire,lockRoot});
    assert.ok(instance);
    assert.equal(instance.engine,'antigravity');
    assert.match(instance.helpText,/Antigravity CLI 会话（不含桌面版与编辑器聊天）/);
    assert.ok(readFileSync(join(base,'assistant-antigravity-state.json'),'utf8'));
    await instance.close();
  }
});

test('Antigravity excludes older Feishu and inactive WeChat bindings before any scan, including owner-level members',async t=>{
  const {projects,dir,acquire,lockRoot,since}=fixture(t);
  const {OwnSessions}=await import('./assistant-antigravity-threads.mjs');
  const own=new OwnSessions(join(dir,'assistant-own-agy'));
  const cwd=projects[0].cwd;
  const primary=join(dir,'wechat','00000000-0000-0000-0000-000000000001');
  const member=join(dir,'wechat','00000000-0000-0000-0000-000000000002');
  const restricted=join(dir,'wechat','00000000-0000-0000-0000-000000000003');
  for(const base of [primary,member,restricted])mkdirSync(base,{recursive:true,mode:0o700});
  storeState(join(dir,'state.json')).write({
    channelThreads:{feishu:{antigravity:{[cwd]:'feishu-selected'},codex:{[cwd]:'codex'}}},
    agentLinkGroups:{FeishuAntigravity:{[cwd]:['feishu-old']}}});
  storeState(join(primary,'state.json')).write({channelThreads:{wechat:{antigravity:{[cwd]:'wechat-selected'}}}});
  storeState(join(member,'state.json')).write({agentLinkGroups:{WechatAntigravity:{[cwd]:['member-old']}}});
  storeState(join(restricted,'state.json')).write({
    channelThreads:{wechat:{antigravity:{[cwd]:'synthetic'}}},
    agentLinkGroups:{'微信成员会话 · Antigravity':{[cwd]:['synthetic']}}});
  const cfg={projects,agy:'/fake/agy',owner:'ou_me',appId:'cli_a',assistantMode:true,assistantModeAt:since};
  const start=()=>bindAssistant({cfg,channel:'feishu',base:dir,binding:{engine:'antigravity'},acquire,lockRoot});
  const instance=await start();
  for(const id of ['feishu-selected','feishu-old','wechat-selected','member-old'])assert.equal(own.has(id),true,id);
  for(const id of ['codex','synthetic','other'])assert.equal(own.has(id),false,id);
  await instance.close();
  renameSync(join(member,'state.json'),join(member,'old.json'));
  symlinkSync(join(member,'old.json'),join(member,'state.json'));
  await assert.rejects(start(),/invalid_assistant_index/);
});

test('engine mismatch and owner-level members cannot activate a supplied assistant',async t=>{
  const {create,since}=fixture(t);
  const mismatch=create('feishu',{engine:'antigravity'});
  assert.equal(mismatch.bridge.assistant,undefined);
  const member=create('wechat',{member:{access:'owner',engine:'codex',scope:'member',since,check(){}}});
  assert.equal(member.bridge.assistant,undefined);
  await member.send('/助理');
  assert.match(member.sent.at(-1),/此微信未启用私人助理/);
});

test('owner-level member registers with the shared exclusion store even without enabling an assistant',async t=>{
  const {create,since,dir}=fixture(t);
  const {OwnSessions}=await import('./assistant-antigravity-threads.mjs');
  const ownSessions=new OwnSessions(join(dir,'assistant-own-agy'));
  const member={access:'owner',engine:'antigravity',scope:'member',since,check(){}};
  let registry;
  const agent={setSessionRegistry(value){registry=value},async close(){}};
  const {bridge}=create('wechat',{member,engine:'antigravity',agent,ownSessions,assistant:undefined});
  assert.equal(registry,ownSessions);
  bridge.remember('owner-level-member');
  assert.equal(ownSessions.has('owner-level-member'),true);
  registry=undefined;
  const protectedAccount=create('wechat',{member:{...member,scope:'protected',access:'private'},
    engine:'antigravity',agent,ownSessions,assistant:undefined});
  protectedAccount.bridge.remember('protected-local');
  assert.equal(registry,undefined);
  assert.equal(ownSessions.has('protected-local'),false);
});

test('Antigravity bridge assistant supports Feishu+WeChat dedup, own-session exclusion, CLI help text and blocks /自动审批',async t=>{
  const {dir,projects,since,stage,replies,model,threads,acquire,lockRoot}=fixture(t);
  const {OwnSessions}=await import('./assistant-antigravity-threads.mjs');
  const own=new OwnSessions(join(lockRoot,'own-agy'));
  const make=channel=>{
    const sent=[],wechat=channel==='wechat',owner=wechat?'test@im.wechat':'ou_me';
    const assistant=new PersonalAssistant({scope:[channel,'antigravity'],since,projects,threads,model,acquire,safeText,
      sharedDir:join(lockRoot,'assistant-agy'),store:storeState(join(dir,channel+'-agy-assistant.json')),engine:'antigravity'});
    const transport={async send(msg){sent.push(msg);return {messageId:'901'}},async card(){return {chatId:'oc_me',messageId:'om_c'}},async updateCard(){}};
    const agent={async close(){},async run(){return {text:'主对话回复',threadId:'agentlink-own-1'}}};
    const bridge=new Bridge({channel,owner,botId:'test@im.bot',boundAt:since-1000,modeAt:since,engine:'antigravity',projects,
      store:storeState(join(dir,channel+'-agy-normal.json')),inboxBase:dir,assistant,ownSessions:own,agent,transport,acquire});
    t.after(()=>bridge.close());
    const send=async text=>{
      await bridge.receive({senderId:owner,chatId:wechat?owner:'oc_me',senderType:'user',chatType:'p2p',
        createTime:Date.now(),messageId:'om_'+Math.random().toString(36).slice(2),rawContentType:'text',text,content:text});
      await bridge.job;
    };
    return {bridge,sent,send};
  };
  const feishu=make('feishu'),wechat=make('wechat');
  // Auto-review is disabled when assistant mode is active on Antigravity.
  assert.equal(feishu.bridge.autoReview,false);
  await feishu.send('/自动审批 开启');
  assert.match(feishu.sent.at(-1),/私人助理只代答普通问题/);
  await feishu.send('/帮助');
  assert.match(feishu.sent.at(-1),/Antigravity CLI/);
  await feishu.send('/助理');
  assert.match(feishu.sent.at(-1),/不含桌面版与编辑器聊天/);
  // Normal chat records own session marker so assistant never treats AgentLink's own session as external.
  await feishu.send('你好');
  assert.equal(own.has('agentlink-own-1'),true);
  // Feishu + WeChat Antigravity assistants deduplicate the same ordinary CLI question.
  const beforeF=feishu.sent.length,beforeW=wechat.sent.length;
  await Promise.all([feishu.bridge.checkAssistant(),wechat.bridge.checkAssistant()]);
  assert.equal((feishu.sent.length-beforeF)+(wechat.sent.length-beforeW),1);
  assert.equal(replies.length,1);
  assert.equal(replies[0].threadId,stage.id);
  assert.equal(replies[0].automatic,true);
});

test('stop during background classification cancels the current task and performs no delegation',async t=>{
  const {model,create,replies}=fixture(t);
  let ready;
  const started=new Promise(r=>{ready=r});
  model.decide=({signal})=>new Promise((_,reject)=>{
    ready();signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
  });
  const {bridge,receive}=create();
  const job=bridge.checkAssistant();
  await started;
  await receive('/停止');
  await job;
  assert.equal(bridge.activity,'idle');
  assert.equal(replies.length,0);
});

test('no authority is inferred from partial context, classifier failure or a bare yes',async t=>{
  for(const reason of ['partial','failure']){
    const {model,stage,create,replies,calls}=fixture(t);
    if(reason==='partial')stage.turns[0].incomplete=true;
    else model.decide=async()=>{throw Error('bad_response')};
    const {bridge,sent,send}=create();
    await bridge.checkAssistant();
    await bridge.checkAssistant();
    assert.equal(sent.length,1);
    assert.match(sent[0],/待你决定/);
    await send('可以');
    assert.match(sent.at(-1),/指定会话/);
    assert.equal(calls.length+replies.length,0);
  }
});

test('a stopped judgment stays stopped on subsequent polling',async t=>{
  const {model,create,replies}=fixture(t);
  const {bridge}=create('wechat');
  let count=0;
  model.decide=async({signal})=>{
    count++;
    bridge.cancel();
    signal.throwIfAborted();
  };
  await bridge.checkAssistant();
  await bridge.checkAssistant();
  assert.equal(replies.length,0);
  assert.equal(count,1);
});

test('undelivered notification remains available only via the owning channel',async t=>{
  const {stage,create,replies}=fixture(t);
  stage.turns[0].assistant='是否现在部署？';
  const a=create('wechat');
  const b=create('feishu');
  const send=a.bridge.transport.send;
  a.bridge.transport.send=async()=>{throw Error('offline')};
  await a.bridge.checkAssistant();
  a.bridge.transport.send=send;
  await b.bridge.checkAssistant();
  await b.send('/待办');
  assert.match(b.sent.at(-1),/目前没有/);
  await a.send('/待办');
  assert.match(a.sent[0],/是否现在部署/);
  assert.equal(replies.length,0);
});

test('busy retry survives a workspace conflict and refuses a changed target',async t=>{
  const {stage,create,replies,threads,acquire}=fixture(t);
  const {bridge,assistant}=create();
  let attempts=0;
  threads.reply=async()=>{attempts++;throw Object.assign(Error(),{code:'busy'})};
  await bridge.checkAssistant();
  assistant.state.pending[0].retryAt=Date.now()-50;
  const unlock=acquire(stage.cwd);
  try{await bridge.checkAssistant()}finally{unlock()}
  assert.equal(assistant.state.pending.length,1);
  stage.lastTurnId='other';
  stage.turns[0].id='other';
  await bridge.checkAssistant();
  assert.equal(assistant.state.pending.length,0);
  assert.equal(attempts,1);
  assert.equal(replies.length,0);
});

for(const channel of ['wechat','feishu']){
  test(channel+' foreground input takes priority over background analysis without consuming its question', {timeout:6000}, async t=>{
    const {model,create,replies,calls,logs}=fixture(t);
    const {bridge,sent,send}=create(channel);
    const original=model.decide;
    let analyzing;
    const ready=new Promise(resolve=>{analyzing=resolve});
    model.decide=({signal})=>new Promise((_,reject)=>{
      analyzing();
      signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
    });
    const background=bridge.checkAssistant();
    await ready;
    await send('你好');
    await background;
    assert.deepEqual(calls.map(x=>x.text),['你好']);
    assert.deepEqual(sent,['独立回复']);
    assert.equal(replies.length,0);
    assert.ok(!logs.includes('assistant-check-failed'));
    model.decide=original;
    await bridge.checkAssistant();
    await bridge.checkAssistant();
    assert.equal(replies.length,1);
    assert.equal(bridge.id,'original');
  });
}

test('a direct chat arriving during an irreversible background submission is retained even if notification fails', {timeout:6000},async t=>{
  const {threads,create,replies,calls}=fixture(t);
  const {bridge,receive,sent}=create('wechat');
  const old=threads.reply;
  let started,finish;
  const ready=new Promise(r=>{started=r}),wait=new Promise(r=>{finish=r});
  threads.reply=async q=>{started();await wait;return old(q)};
  const send=bridge.transport.send;
  bridge.transport.send=async text=>{
    if(text.includes('已回复'))throw Error('no receipt');
    return send(text);
  };
  const job=bridge.checkAssistant();
  await ready;
  await receive('你好');
  assert.equal(calls.length,0);
  finish();
  await job;
  assert.deepEqual(calls.map(q=>q.text),['你好']);
  assert.equal(replies.length,1);
  assert.deepEqual(sent,['独立回复']);
});

test('assistant chat waits out a short workspace lock and never runs concurrently',async t=>{
  const {create,acquire,projects,calls}=fixture(t);
  const {bridge,receive}=create('wechat');
  const unlock=acquire(projects[0].cwd);
  await receive('你好');
  await delay(25);
  assert.equal(calls.length,0);
  unlock();
  await bridge.job;
  assert.equal(calls.length,1);
});

const onDemand={followSince:0,mayAutoReply:false};
const getCue=q=>q.assistantInstructions?.match(/\[\[ALASSIST:[a-f0-9]{32}\]\]/)?.[0];

for(const channel of ['wechat','feishu'])for(const engine of ['codex','antigravity']){
  test(channel+' '+engine+' uses this turn’s semantic decision, never gates local chat on a keyword or poll',async t=>{
    const {create,threads,model,reads,replies,stage,acquire}=fixture(t);
    const messages=['通知妈妈早点回来这句话如何翻译？','分析其他会话的进度条组件','帮我创建一个小明的工作区'];
    const query='昨天隔壁那个窗口做的排版后来咋样了？';
    let scans=0,chosen;
    const scan=threads.scan;
    threads.scan=async options=>{scans++;return scan(options)};
    const agent={async run(q){
      assert.ok(getCue(q));
      if(q.text!==query)return {threadId:'original',text:'直接回复'};
      return {threadId:'original',text:getCue(q)};
    },async close(){}};
    model.decide=async({data})=>{
      chosen=data.request;
      return data.candidates?{action:'summary',targets:[data.candidates[0].ref]}:{text:'排版已完成。'};
    };
    const {bridge,send,sent}=create(channel,{agent,engine},{...onDemand,engine});
    bridge.startAssistant();
    assert.equal(bridge.assistantTimer,undefined);
    await bridge.checkAssistant();
    for(const msg of messages)await send(msg);
    assert.deepEqual(sent,messages.map(()=>'直接回复'));
    assert.equal(scans+reads.length,0);
    await send(query);
    assert.equal(chosen,query);
    assert.equal(scans,1);
    assert.equal(reads.length,1);
    assert.equal(replies.length,0);
    assert.match(sent.at(-1),/排版已完成/);
    assert.equal(bridge.id,'original');
    const release=acquire(stage.cwd);assert.ok(release);release();
    await send('/助理');
    assert.match(sent.at(-1),/按需查询/);
    assert.doesNotMatch(sent.join(' '),/ALASSIST/);
  });
}
test('an isolated model cue cannot inject new instructions, re-use a token, transfer a file or leak to a response',async t=>{
  const {create,threads,replies}=fixture(t);
  let old,scans=0;
  threads.scan=async()=>{scans++;return {rows:[]}};
  const agent={async close(){},async run(q){
    const token=getCue(q);
    const text=({first:token+'\n<oai-mem-citation>test</oai-mem-citation>',replay:old,
      extra:token+' /回复 dddddddd 发布',file:token+'\n[[ALFILE:deadbeef]] ["note.txt"]',
      forged:token+'\n<oai-mem-citation>'+token+'</oai-mem-citation>',mixed:'正文 '+token})[q.text];
    old=token;
    return {threadId:'local',text};
  }};
  const {sent,send,bridge}=create('wechat',{agent},onDemand);
  bridge.transport.file=async()=>{assert.fail('file delivery')};
  for(const q of ['first','replay','extra','file','forged','mixed'])await send(q);
  assert.equal(scans,1);
  assert.equal(replies.length,0);
  assert.equal(sent.length,6);
  assert.ok(sent.slice(1).every(text=>text.includes('未能核对')));
  assert.doesNotMatch(sent.join(' '),/ALASSIST|ALFILE|deadbeef/);
});

test('active follow without auto-reply notifies, even for an ordinary preference; no tool grant',async t=>{
  const {create,since,decisions,replies}=fixture(t);
  const {bridge,sent}=create('feishu',{}, {followSince:since,mayAutoReply:false});
  await bridge.checkAssistant();
  await bridge.checkAssistant();
  assert.equal(decisions.length,1);
  assert.equal(replies.length,0);
  assert.equal(sent.length,1);
  assert.match(sent[0],/待你决定/);
});
test('a newly enabled follow setting cannot inspect old decisions or send a stale automatic reply',async t=>{
  const {create,decisions,replies}=fixture(t);
  const {bridge,sent}=create('wechat',{}, {followSince:Date.now(),mayAutoReply:true});
  await bridge.checkAssistant();
  assert.equal(decisions.length+replies.length+sent.length,0);
});
test('local auto-review preference survives the upgrade and never authorizes a cross-session action',async t=>{
  const {create,model,replies}=fixture(t);
  let pref;
  const reviewStore={read:miss=>pref??miss,write:value=>{pref=value}};
  const old=create('wechat',{assistant:undefined,reviewStore});
  await old.send('/自动审批 开启');
  assert.equal(old.bridge.autoReview,true);
  await old.bridge.close();
  const {bridge,receive,sent}=create('wechat',{reviewStore},onDemand);
  assert.equal(bridge.autoReview,true);
  model.decide=async q=>({action:'reply',targets:[q.data.candidates[0].ref],text:'标题沿用左对齐'});
  await receive('请告诉移动端不要发布');
  for(let i=0;!bridge.pending&&i<60;i++)await delay(5);
  assert.match(sent.at(-1),/等待确认/);
  bridge.cancel();await bridge.job;
  assert.equal(replies.length,0);
});
test('plain follow-up steers an active local turn, while session changes remain separate',async t=>{
  const {create,replies}=fixture(t);
  let release,ready;
  const start=new Promise(resolve=>{ready=resolve}),finish=new Promise(resolve=>{release=resolve});
  const turns=[],steers=[];
  const agent={async close(){},async run(q){
    turns.push(q.text);
    q.onSteerReady(async text=>{steers.push(text);return 'accepted'});
    if(turns.length===1){ready();await finish}
    return {threadId:'local',text:'完成'};
  }};
  const {bridge,receive}=create('wechat',{agent},onDemand);
  await receive('整理表格');await start;
  await receive('再加一列日期');
  await receive('汇总其他会话进度');
  release();await bridge.job;
  assert.deepEqual(turns,['整理表格','汇总其他会话进度']);
  assert.deepEqual(steers,['再加一列日期']);
  assert.equal(replies.length,0);
});
test('a failed lookup cannot block the next independent chat, even if it arrived during a scan',async t=>{
  const {create,threads,calls,replies}=fixture(t);
  let reject,started;
  const scan=new Promise((_,fail)=>{reject=fail});
  const ready=new Promise(resolve=>{started=resolve});
  threads.scan=async()=>{started();return scan};
  const {bridge,receive,sent}=create('wechat',{},onDemand);
  await receive('看看移动端的进展');await ready;
  await receive('你好');
  reject(Error('offline'));await bridge.job;
  assert.match(sent[0],/会话列表/);
  assert.equal(sent.at(-1),'独立回复');
  assert.deepEqual(calls.map(q=>q.text),['看看移动端的进展','你好']);
  assert.equal(replies.length,0);
});
