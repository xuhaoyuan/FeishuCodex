import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {lstatSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Bridge,storeState} from './bridge.mjs';
import {bindAgent,monitor,workspaceLocks} from './main.mjs';
import {readSetup} from './wechat-main.mjs';

function fixture(t,project='demo'){
  const base=realpathSync(mkdtempSync(join(tmpdir(),'agentlink-test-')));
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  const locks=join(base,'locks'),cwd=join(base,project);
  mkdirSync(cwd);
  const config={
    owner:'local_user@im.wechat',botId:'local_bot@im.bot',token:'private_fake_token',
    baseURL:'https://ilinkai.weixin.qq.com',boundAt:Date.now()-10000,engine:'antigravity',
    bin:fileURLToPath(new URL('./antigravity.test.mjs',import.meta.url)),
    projects:[{name:'Demo',cwd}],
  };
  return {base,config,locks,cwd};
}

test('bound WeChat engine uses only the explicit binary, invalid stdin is never echoed',async t=>{
  const {config}=fixture(t);
  const line=Buffer.from(JSON.stringify(config)+'\n');
  assert.deepEqual(await readSetup([line.subarray(0,5),line.subarray(5)]),config);
  for(const payload of ['{private_fake_token',Buffer.alloc(1024*1024+1),line+line,'{}'])
    await assert.rejects(readSetup([payload]),{message:'wechat_error'});
  const {engine,agent}=await bindAgent(config,'wechat');
  assert.equal(engine,config.engine);assert.equal(agent.bin,config.bin);await agent.close();
  const legacy={codex:'/bin/codex',bindings:{wechat:'codex'}};
  await assert.rejects(bindAgent(legacy,'wechat'),/invalid_binding/);
  await assert.rejects(bindAgent({...legacy,engine:'codex'},'wechat'),/invalid_agent_path/);
});

test('WeChat reaches online only after connected, reports retry and expired states',t=>{
  const {base}=fixture(t);
  const mon=monitor(base),health=()=>storeState(join(base,'health.json')).read();
  for(const [event,connection] of [['starting','connecting'],['wechat_connected','online'],
    ['wechat_retry','connecting'],['wechat_connected','online'],['wechat_error','offline'],
    ['wechat_connected','online'],['wechat_expired','offline']]){
    mon.log(event);
    assert.equal(health().connection,connection);
    assert.equal(health().lastEvent,event);
    assert.equal(health().lastError,connection==='offline'?event:'');
  }
});

test('each WeChat worker exposes its own welcome events without marking a healthy connection as failed',t=>{
  const bases=[fixture(t).base,fixture(t).base];
  const workers=bases.map(base=>monitor(base));
  workers.forEach(m=>m.log('wechat_connected'));
  for(const code of ['welcome_deferred','welcome_resubmitted','welcome_unavailable']){
    workers[0].log(code);
    const h=bases.map(base=>storeState(join(base,'health.json')).read());
    assert.equal(h[0].lastEvent,code);
    assert.equal(h[0].lastError,'');
    assert.equal(h[0].connection,'online');
    assert.equal(h[1].lastEvent,'wechat_connected');
  }
});

test('workspace mutex recognizes aliases, allows unrelated paths and recovers after process exit',t=>{
  const {base,locks,cwd}=fixture(t);
  const alias=join(base,'alias');symlinkSync(cwd,alias);
  const claim=workspaceLocks(locks),other=workspaceLocks(locks);
  const release=claim(cwd);
  assert.equal(other(alias),null);
  const filenames=readdirSync(locks);
  assert.equal(filenames.length,1);assert.match(filenames[0],/^[0-9a-f]{64}$/);
  const separate=other(base);assert.equal(typeof separate,'function');separate();
  release();
  // The child exits without running its release callback.
  const child=spawnSync(process.execPath,['--input-type=module','-e',
    'import {workspaceLocks} from '+JSON.stringify(new URL('./main.mjs',import.meta.url).href)+';'+
    'if(!workspaceLocks(process.argv[1])(process.argv[2]))process.exitCode=1',locks,alias],
    {timeout:5000});
  assert.equal(child.status,0,String(child.stderr));
  assert.deepEqual(readdirSync(locks),filenames);
  const recovered=claim(cwd);assert.equal(typeof recovered,'function');
  release(); // stale cleanup cannot unlock a successor
  assert.equal(other(alias),null);
  recovered();assert.deepEqual(readdirSync(locks),[]);
});

test('a busy project rejects the other channel immediately and never replays its request',async t=>{
  const {config,base,locks}=fixture(t);
  const calls=[],messages=[];
  const gate=Promise.withResolvers();
  const make=(channel,owner)=>new Bridge({
    channel,owner,projects:config.projects,botId:config.botId,boundAt:config.boundAt,
    store:storeState(join(base,channel+'.json')),engine:'codex',
    acquire:workspaceLocks(locks),transport:{send:async text=>messages.push(text)},
    agent:{run:async x=>{calls.push(x.text);await gate.promise;return {text:'ok',threadId:'one'}},close:async()=>{}},
  });
  const feishu=make('feishu','ou_test'),wechat=make('wechat',config.owner);
  const early={senderId:config.owner,chatId:config.owner,text:'ignored',messageId:'100',createTime:Date.now()};
  await feishu.route('first','oc_first');await wechat.receive(early);
  assert.equal(wechat.activity,'idle');assert.match(messages.at(-1),/未执行/);
  gate.resolve();await feishu.job;await wechat.receive(early);assert.deepEqual(calls,['first']);
  await wechat.receive({...early,messageId:'101',text:'resend'});await wechat.job;
  assert.deepEqual(calls,['first','resend']);assert.deepEqual(readdirSync(locks),[]);
  await feishu.close();await wechat.close();
});

// Real worker, simulated iLink and ACP. Intercept fetch *before* loading the
// entry point. No private account, keychain, network or model is needed.
async function simulatedWorker(quoted){
  const serverId="18446744073709551612";
  let step=0,approval;
  globalThis.fetch=async(url,options)=>{
    const body=JSON.parse(options.body);
    const response=payload=>({ok:true,status:200,text:async()=>JSON.stringify(payload)});
    const receive=text=>response({ret:0,get_updates_buf:'next',msgs:[{
      from_user_id:'local_user@im.wechat',to_user_id:'local_bot@im.bot',message_type:1,
      message_id:String(step),context_token:'private_context',create_time_ms:Date.now(),
      item_list:[{type:1,text_item:{text},...(quoted && step===3 ? {ref_msg:{svr_id:serverId}} : {})}],
    }]});
    if(url.endsWith('/getupdates')){
      if(step===0){step=1;return receive('wechat_edit');}
      if(step===2){step=3;return receive(quoted?'批准':approval);}
      if(step===4)return response({ret:-14});
      return response({ret:0,msgs:[]});
    }
    const text=body.msg.item_list[0].text_item.text;
    if(step===1&&text.includes('文件修改审批')&&text.includes('before')&&text.includes('after')){
      approval=text.match(/批准 [0-9a-f]{8}/)?.[0];step=2;
    }else if(step===3&&text==='approved')step=4;
    else throw Error('unexpected output');
    return response(quoted ? {ret:0,message_id:serverId} : {ret:0});
  };
  const {pathToFileURL}=await import('node:url');
  await import(pathToFileURL(process.argv[1]));
}

for(const [quoted,member] of [[true,false],[false,false],[true,true]])
test((member?'full-access member':'primary')+' worker handles '+(quoted?'quoted approval':'fallback code')+' and result, persists clean state, exits 23 on expiry',t=>{
  const {config,base,locks,cwd}=fixture(t,quoted?'offer-auto-expect-auto':'demo');
  const home=member?join(cwd,'wechat',randomUUID().toUpperCase()):join(base,'wx');
  if(member){
    config.memberID=randomUUID().toUpperCase();
    config.memberAccess='owner';
    config.memberAccessAt=config.boundAt;
    config.memberEngineAt=config.boundAt+1000;
    config.projects=[{name:'Member',cwd:join(cwd,'wechat','members',config.memberID,'workspace')}];
    mkdirSync(config.projects[0].cwd,{recursive:true,mode:0o700});
  }
  const program=fileURLToPath(new URL('./wechat-main.mjs',import.meta.url));
  const result=spawnSync(process.execPath,['--input-type=module','-e',
    'await ('+simulatedWorker.toString()+')('+quoted+')',program],{
    cwd:base,input:JSON.stringify(config)+'\n',timeout:8000,encoding:'utf8',
    env:{PATH:process.env.PATH,HOME:base,AGENTLINK_WECHAT_HOME:home,
      ...(member?{AGENTLINK_MEMBER_ID:config.memberID}:{}),
      AGENTLINK_LOCK_DIR:locks,FEISHU_CODEX_PARENT:String(process.pid)},
  });
  assert.equal(result.status,23,result.stderr||String(result.error));
  const data=name=>readFileSync(join(home,name),'utf8');
  const health=JSON.parse(data('health.json'));
  assert.equal(health.engine,'antigravity');
  assert.equal(health.antigravityReview,quoted?'active':'fallback');
  assert.equal(health.codexAutoReview,undefined);
  assert.match(data('service.log'),quoted?/review_active/:/review_manual/);
  assert.equal(health.connection,'offline');assert.equal(health.lastError,'wechat_expired');
  assert.match(data('service.log'),/wechat_connected.*approval_requested.*approval_granted.*result_delivered.*wechat_expired/s);
  assert.deepEqual(readdirSync(locks),[]);
  assert.equal(JSON.parse(data('state.json')).channelThreads.wechat.antigravity[config.projects[0].cwd],'new');
  if(member)assert.deepEqual(JSON.parse(data('state.json')).agentLinkGroups.WechatAntigravity[config.projects[0].cwd],['new']);
  assert.equal(JSON.parse(data('cursor.json')).get_updates_buf,'next');
  // Include the new inbox cache in the credential and approval-code check.
  const persisted=readdirSync(home,{recursive:true}).map(name=>{
    const stat=lstatSync(join(home,name));
    if(stat.isDirectory())return '';
    assert.ok(stat.isFile());
    return data(name);
  }).join('');
  assert.doesNotMatch(result.stdout+result.stderr+persisted,
    /private_context|private_fake_token|@im\.wechat|@im\.bot|批准 [0-9a-f]{8}|18446744073709551612|\[\[AL:/);
});
