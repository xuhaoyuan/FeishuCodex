import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {WeChat} from './wechat.mjs';
import {readSetup} from './wechat-main.mjs';

const fixture={
  owner:'fixture@im.wechat',botId:'fixture@im.bot',token:'fake-secret-token',
  baseURL:'https://ilinkai.weixin.qq.com',boundAt:Date.now()-20000,
};
const text='测试连接成功，发送 /帮助 查看功能。';
const switchText='已切换至 Antigravity，连接已就绪。';
const page=(...msgs)=>({ret:0,msgs,get_updates_buf:'cursor'});
const message=(id,overrides={})=>({
  from_user_id:fixture.owner,to_user_id:fixture.botId,message_type:1,message_state:2,
  create_time_ms:Date.now(),context_token:'private-context-'+id,message_id:id,
  item_list:[{type:1,text_item:{text:'private-input'}}],...overrides,
});
function memory(){
  let data;
  return {read:()=>structuredClone(data),write:x=>{data=structuredClone(x)}};
}
async function until(f,attempts=400){
  for(let i=0;i<attempts;i++){if(f())return;await sleep(5)}
  assert.fail('timed out waiting for simulated iLink');
}
const hang=signal=>new Promise((resolve,reject)=>{
  signal.throwIfAborted();
  signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
});
async function connect(t,pages,{store=memory(),cfg={},replies=[],since=fixture.boundAt,
                                 provide=()=>text,provideSwitch=()=>switchText,handler}={}){
  const sent=[],received=[],logs=[],fatal=[],polls=[];
  const config=await readSetup([JSON.stringify({...fixture,...cfg,projects:[{name:'Fixture',cwd:'/tmp/fixture'}]})]);
  const client=new WeChat({...config,store,log:code=>logs.push(code),fetchImpl:async(url,opts)=>{
    const body=JSON.parse(opts.body);
    if(url.endsWith('/getupdates')){
      polls.push(body.get_updates_buf);
      if(!pages.length)return hang(opts.signal);
      return new Response(JSON.stringify(pages.shift()));
    }
    assert.ok(url.endsWith('/sendmessage'));
    sent.push({msg:body.msg,pending:store.read()?.welcomePending,switchPending:store.read()?.switchPending});
    const reply=replies.shift() ?? {ret:0};
    if(reply==='stall')return hang(opts.signal);
    if(reply instanceof Error)throw reply;
    return reply instanceof Response ? reply : new Response(JSON.stringify(reply));
  }});
  t.after(()=>client.close());
  await client.start(m=>{received.push(m);return handler?.(client,m)},reason=>fatal.push(reason),{since,text:provide,switchText:provideSwitch});
  return {client,store,sent,received,logs,fatal,polls};
}

test('a new binding welcomes the owner while the first poll is still pending, without reporting online',async t=>{
  const a=await connect(t,[],{cfg:{welcome:true}});
  await until(()=>a.polls.length);
  assert.deepEqual(a.logs,['welcome_submitted']);
  assert.equal(a.store.read().welcomePending,undefined);
  assert.equal(a.store.read().get_updates_buf,'');
  assert.equal(a.sent.length,1);
  const [{msg,pending}]=a.sent;
  assert.equal(pending,undefined);
  assert.equal(msg.to_user_id,fixture.owner);
  assert.equal(msg.context_token,undefined);
  assert.deepEqual(msg.item_list,[{type:1,text_item:{text}}]);
  await assert.rejects(a.client.send('no token'),/wechat_error/);
  await assert.rejects(a.client.feedback('no token'),/wechat_error/);
  assert.equal(a.sent.length,1);
  await a.client.close();
  // Restart before the first long poll has returned, even with the original boot flag.
  const b=await connect(t,[page(message(1))],{store:a.store,cfg:{welcome:true}});
  await until(()=>b.received.length);
  assert.deepEqual(b.logs,['wechat_connected']);
  assert.equal(b.sent.length,0);
  await b.client.close();
  const c=await connect(t,[page(message(2))],{store:a.store,cfg:{welcome:true}});
  await until(()=>c.received.length);
  assert.equal(c.sent.length,0);
  assert.deepEqual(c.polls.slice(0,1),['cursor']);
});

test('restart recovers an unsent welcome but never repeats an interrupted submission',async t=>{
  const store=memory();
  const a=await connect(t,[],{cfg:{welcome:true},store:{read:store.read,write:data=>{
    if(!data.welcomePending)throw Error('could not persist consumption');
    store.write(data);
  }}});
  await until(()=>a.polls.length);
  assert.deepEqual(a.sent,[]);
  assert.equal(store.read().welcomePending,'initial');
  assert.deepEqual(a.logs,['welcome_unavailable']);
  await a.client.close();

  const b=await connect(t,[],{store,replies:['stall']});
  await until(()=>b.sent.length);
  assert.equal(b.sent[0].pending,undefined);
  await b.client.close();
  const c=await connect(t,[page(message(1))],{store,cfg:{welcome:true},handler:client=>client.send('answer')});
  await until(()=>c.sent.length);
  assert.deepEqual(c.sent.map(({msg})=>[msg.context_token,msg.item_list[0].text_item.text]),
    [['private-context-1','answer']]);
});

test('after explicit refusal, a first-page retry uses only the first eligible owner DM and never blocks normal replies',async t=>{
  const now=Date.now();
  const a=await connect(t,[page(
    message(1,{from_user_id:'other@im.wechat'}),message(2,{group_id:'x'}),
    message(3,{to_user_id:'other@im.bot'}),message(4,{create_time_ms:now-5000}),
    message(5),message(5),message(6))],{
      cfg:{welcome:true},since:now,replies:[{ret:-2},'stall'],
      handler:(client,m)=>m.createTime>=now ? client.send('reply') : undefined,
    });
  await until(()=>a.sent.length===4);
  assert.deepEqual(a.sent.map(({msg})=>[msg.context_token,msg.item_list[0].text_item.text]),[
    [undefined,text],['private-context-5',text],['private-context-5','reply'],['private-context-6','reply']]);
  assert.ok(a.sent.every(({pending,msg})=>!pending && msg.to_user_id===fixture.owner));
  assert.doesNotMatch(JSON.stringify(a.store.read()),/private-|@im\.|fake-secret|测试连接/);
  await a.client.close();
  assert.deepEqual(a.fatal,[]);
});

test('an explicit business refusal defers once until an eligible private message, even across restarts',async t=>{
  const store=memory();
  const a=await connect(t,[{ret:0,msgs:[]}],{cfg:{welcome:true},store,replies:[{ret:-2}]});
  await until(()=>store.read()?.welcomePending==='reply');
  assert.equal(a.sent.length,1);
  await a.client.close();
  const since=Date.now();
  const b=await connect(t,[page(message(1,{create_time_ms:since-5000}),message(2,{context_token:''})),
    page(message(3),message(4)),page(message(5))],{store,since,replies:[{ret:-2}]});
  await until(()=>b.logs.includes('welcome_unavailable') && b.received.length===4);
  assert.equal(b.sent.length,1);
  assert.equal(b.sent[0].msg.context_token,'private-context-3');
  assert.equal(b.sent[0].pending,undefined);
  assert.deepEqual(b.fatal,[]);
  await b.client.close();
  const c=await connect(t,[page(message(6))],{store});
  await until(()=>c.received.length);
  assert.equal(c.sent.length,0);
});

test('an ambiguous result, server ID or expired response never generates a second welcome',async t=>{
  for(const result of [new Response('unparseable'),{ret:-2,message_id:'501'},
      {errcode:1,message_id:'18446744073709551616'},new Response('{"message_id":"556"}',{status:500}),
      {ret:0,errcode:9,message_id:105},{ret:-14},{errcode:'-14'},new Response('',{status:401})]){
    const a=await connect(t,[page(message(7))],{cfg:{welcome:true},replies:[result]});
    await until(()=>a.received.length);
    assert.equal(a.sent.length,1);
    assert.deepEqual(a.logs,['welcome_unavailable','wechat_connected']);
    assert.deepEqual(a.fatal,[]);
    assert.equal(a.store.read().welcomePending,undefined);
    await a.client.close();
  }
});

test('welcome network and service failures defer exactly once, including errcode without ret',async t=>{
  for(const result of [new Error('private-timeout'),new Response('{"ret":-2}',{status:500}),
      new Response('',{status:503}),{errcode:9},{ret:0,errcode:'-2'},{ret:'-5'},{errcode:10,message_id:0}]){
    const a=await connect(t,[page(message(1),message(1),message(2)),page(message(3))],{
      cfg:{welcome:true},replies:[result],handler:client=>client.send('ordinary')});
    await until(()=>a.logs.includes('welcome_resubmitted') && a.sent.length===5);
    assert.deepEqual(a.logs,['welcome_deferred','wechat_connected','welcome_resubmitted']);
    const sent=a.sent.map(x=>x.msg);
    assert.deepEqual(sent.map(m=>m.item_list[0].text_item.text),[text,text,'ordinary','ordinary','ordinary']);
    assert.deepEqual(sent.map(m=>m.context_token),[undefined,'private-context-1','private-context-1',
      'private-context-2','private-context-3']);
    assert.equal(sent[0].client_id,sent[1].client_id);
    assert.equal(new Set(sent.map(m=>m.client_id)).size,4);
    assert.equal(a.store.read().welcomePending,undefined);
    assert.doesNotMatch(JSON.stringify([a.logs,a.store.read()]),/private-|@im\.|fake-secret|测试连接/);
    await a.client.close();
  }
});

test('3 s tokenless send timeout defers across restart and never retries a failed second attempt',async t=>{
  const a=await connect(t,[],{cfg:{welcome:true},replies:['stall']});
  await until(()=>a.logs.includes('welcome_deferred'),1200);
  assert.equal(a.store.read().welcomePending,'reply');
  assert.equal(a.sent.length,1);
  await a.client.close();
  const b=await connect(t,[page(message(11),message(12))],{store:a.store,
    replies:[new Error('lost again')],handler:client=>client.send('answer')});
  await until(()=>b.logs.includes('welcome_unavailable') && b.sent.length===3);
  assert.equal(a.sent[0].msg.client_id,b.sent[0].msg.client_id);
  assert.equal(b.sent[0].msg.context_token,'private-context-11');
  assert.equal(b.sent[0].pending,undefined);
  assert.equal(b.store.read().welcomePending,undefined);
  await b.client.close();
  const c=await connect(t,[page(message(13))],{store:b.store,cfg:{welcome:true}});
  await until(()=>c.received.length===1);
  assert.equal(c.sent.length,0);
});

test('two simultaneous WeChat bindings keep welcome retries and context tokens independent',async t=>{
  const profiles=['one','two'].map(label=>({owner:label+'@im.wechat',botId:label+'@im.bot',welcome:true}));
  const rows=profiles.map(({owner,botId},i)=>message(1,{from_user_id:owner,to_user_id:botId,context_token:'private-'+i}));
  const pair=await Promise.all(profiles.map((cfg,i)=>connect(t,[page(rows[1-i],rows[i],rows[i])],
    {cfg,replies:[i?new Error('private-network'):{errcode:4}],handler:client=>client.send('ordinary')})));
  await until(()=>pair.every(a=>a.logs.includes('welcome_resubmitted')));
  for(const [i,a] of pair.entries()){
    assert.equal(a.received.length,1);
    assert.deepEqual(a.sent.map(x=>x.msg.context_token),[undefined,'private-'+i,'private-'+i]);
    assert.ok(a.sent.every(x=>x.msg.to_user_id===profiles[i].owner));
    assert.equal(a.sent[0].msg.client_id,a.sent[1].msg.client_id);
    assert.notEqual(a.sent[0].msg.client_id,pair[1-i].sent[0].msg.client_id);
    assert.doesNotMatch(JSON.stringify([a.logs,a.store.read()]),/private-|@im\.|fake-secret|测试连接/);
  }
});

test('old profiles, non-boolean flags, rescans and different owners cannot inherit pending welcomes',async t=>{
  for(const welcome of [undefined,false,'true',1]){
    const a=await connect(t,[page(message(8))],{cfg:{welcome}});
    await until(()=>a.received.length);
    assert.equal(a.sent.length,0);
  }
  for(const change of [{boundAt:fixture.boundAt+1},{botId:'other@im.bot'},{owner:'other@im.wechat'}]){
    const a=await connect(t,[],{cfg:{welcome:true},replies:[{ret:-2}]});
    await until(()=>a.polls.length);
    assert.equal(a.store.read().welcomePending,'reply');
    await a.client.close();
    const b=await connect(t,[page(message(10,{from_user_id:change.owner ?? fixture.owner,to_user_id:change.botId ?? fixture.botId}))],
      {cfg:change,store:a.store});
    await until(()=>b.received.length);
    assert.equal(b.sent.length,0);
  }
});

test('failure to save the optional retry marker can still recover on the first committed DM',async t=>{
  const store=memory(),commit=store.write;
  store.write=data=>{
    if(data.welcomePending==='reply')throw Error('private failure');
    commit(data);
  };
  const a=await connect(t,[page(),page(message(11),message(12))],{store,cfg:{welcome:true},
    replies:[{errcode:9}],handler:client=>client.send('ordinary')});
  await until(()=>a.logs.includes('welcome_resubmitted'));
  assert.deepEqual(a.sent.map(x=>x.msg.item_list[0].text_item.text),[text,text,'ordinary','ordinary']);
  assert.equal(a.sent[1].msg.context_token,'private-context-11');
  assert.equal(store.read().seen.length,2);
  assert.equal(store.read().welcomePending,undefined);
  assert.deepEqual(a.fatal,[]);
});

test('an optional marker write or welcome rendering failure cannot discard the first real message',async t=>{
  for(const failure of ['write','text']){
    const store=memory(),commit=store.write;
    if(failure==='write')store.write=data=>{
      if(data.welcomePending)throw Error('private failure');
      commit(data);
    };
    const a=await connect(t,[page(message(11))],{store,cfg:{welcome:true},
      provide:()=>{throw Error('never log this')},handler:client=>client.send('answer')});
    await until(()=>a.sent.length);
    assert.deepEqual(a.sent.map(x=>x.msg.item_list[0].text_item.text),['answer']);
    assert.deepEqual(a.fatal,[]);
    assert.ok(a.logs.includes('welcome_unavailable'));
    assert.doesNotMatch(JSON.stringify(a.logs),/private|never log/);
  }
});

// Run the production worker with a fake home, no model and no network.
async function simulatedWorker(){
  let polls=0;
  globalThis.fetch=async(url,opts)=>{
    const {msg}=JSON.parse(opts.body);
    if(url.endsWith('/getupdates'))return new Response(JSON.stringify(++polls===1?{ret:0,msgs:[]}:{ret:-14}));
    if(!url.endsWith('/sendmessage'))throw Error('unexpected request');
    process.stdout.write(JSON.stringify(msg)+'\n');
    return new Response('{"ret":0}');
  };
  const {pathToFileURL}=await import('node:url');
  await import(pathToFileURL(process.argv[1]));
}

test('worker wires the authenticated startup flag to the private member welcome, exactly once',t=>{
  const base=realpathSync(mkdtempSync(join(tmpdir(),'agentlink-welcome-')));
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  const id=randomUUID().toUpperCase(),home=join(base,'wechat',randomUUID().toUpperCase());
  const cwd=join(base,'wechat','members',id,'workspace');
  mkdirSync(cwd,{mode:0o700,recursive:true});
  const config={...fixture,engine:'antigravity',bin:join(base,'unused'),memberID:id,
    memberAccess:'private',memberAccessAt:fixture.boundAt,projects:[{name:'private-project',cwd}]};
  const run=welcome=>{
    const result=spawnSync(process.execPath,['--input-type=module','-e',
      'await ('+simulatedWorker.toString()+')()',fileURLToPath(new URL('./wechat-main.mjs',import.meta.url))],{
      cwd:base,input:JSON.stringify({...config,welcome})+'\n',timeout:5000,encoding:'utf8',
      env:{HOME:base,FEISHU_CODEX_PARENT:String(process.pid),AGENTLINK_MEMBER_ID:id,
        AGENTLINK_WECHAT_HOME:home,AGENTLINK_LOCK_DIR:join(base,'locks')},
    });
    assert.equal(result.status,23,result.stderr||String(result.error));
    return result.stdout.trim();
  };
  const msg=JSON.parse(run(true));
  assert.equal(msg.to_user_id,fixture.owner);
  assert.equal(msg.context_token,undefined);
  const intro=msg.item_list[0].text_item.text;
  for(const fragment of ['Antigravity','已连接','专属工作区','/帮助'])assert.ok(intro.includes(fragment));
  assert.doesNotMatch(intro,/private-project|@im\.|fake-secret/);
  assert.equal(run(false),'');
  const log=readFileSync(join(home,'service.log'),'utf8');
  assert.equal(log.match(/welcome_submitted/g)?.length,1);
  assert.doesNotMatch(log,/private-project|@im\.|fake-secret|专属工作区/);
});

test('WeChat engine switch notice sends once per switch on an existing cursor and handles back-and-forth switches',async t=>{
  const store=memory();
  const initial=await connect(t,[page(message(1))],{store,cfg:{welcome:true}});
  await until(()=>initial.logs.includes('welcome_submitted'));
  assert.equal(initial.sent.length,1);
  await initial.client.close();
  // First switch: Codex -> Antigravity
  const switch1=randomUUID();
  const a=await connect(t,[page()],{store,cfg:{engineNoticeID:switch1}});
  await until(()=>a.logs.includes('engine_switched_notified'));
  assert.equal(a.sent.length,1);
  assert.equal(a.sent[0].switchPending,undefined);
  assert.equal(a.sent[0].msg.context_token,undefined);
  assert.equal(a.sent[0].msg.item_list[0].text_item.text,switchText);
  assert.doesNotMatch(JSON.stringify(store.read()),new RegExp(switch1+'|已切换|private-|@im\\.', 'i'));
  await a.client.close();
  // Restart with the same switch ID (different casing) must not resend.
  const b=await connect(t,[page(message(2))],{store,cfg:{engineNoticeID:switch1.toUpperCase()}});
  await until(()=>b.received.length);
  assert.equal(b.sent.length,0);
  await b.client.close();
  // Second switch back: Antigravity -> Codex (new UUID) sends again.
  const switch2=randomUUID();
  const c=await connect(t,[page()],{store,cfg:{engineNoticeID:switch2},provideSwitch:()=>'已切换至 Codex，连接已就绪。'});
  await until(()=>c.logs.includes('engine_switched_notified'));
  assert.equal(c.sent.length,1);
  assert.equal(c.sent[0].msg.item_list[0].text_item.text,'已切换至 Codex，连接已就绪。');
  await c.client.close();
});

test('WeChat engine switch refusal defers once to next eligible owner DM and never leaks across bindings',async t=>{
  const store=memory();
  const id=randomUUID();
  const a=await connect(t,[{ret:0,msgs:[]}],{store,cfg:{engineNoticeID:id},replies:[{ret:-2}]});
  await until(()=>store.read()?.switchPending==='reply');
  assert.equal(a.sent.length,1);
  await a.client.close();
  // Different owner/bot/boundAt cannot inherit pending switch notice.
  for(const change of [{boundAt:fixture.boundAt+1},{botId:'other@im.bot'},{owner:'other@im.wechat'}]){
    const other=await connect(t,[page(message(9,{from_user_id:change.owner ?? fixture.owner,to_user_id:change.botId ?? fixture.botId}))],
      {cfg:change,store:memory()});
    await other.client.close();
  }
  const isolated=await connect(t,[page(message(10,{from_user_id:'other@im.wechat'}))],{cfg:{owner:'other@im.wechat'},store});
  await until(()=>isolated.received.length);
  assert.equal(isolated.sent.length,0);
  await isolated.client.close();
  // Re-arm on fresh store and verify deferred reply works across restart even after engineNoticeID is retired.
  const store2=memory();
  const d=await connect(t,[{ret:0,msgs:[]}],{store:store2,cfg:{engineNoticeID:id},replies:[{ret:-2}]});
  await until(()=>store2.read()?.switchPending==='reply');
  await d.client.close();
  const since=Date.now();
  const e=await connect(t,[page(message(11)),page(message(12))],{store:store2,since,
    handler:(client,m)=>client.send('reply-'+m.messageId)});
  await until(()=>e.sent.length===3);
  assert.deepEqual(e.sent.map(({msg})=>[msg.context_token,msg.item_list[0].text_item.text]),[
    ['private-context-11',switchText],['private-context-11','reply-11'],['private-context-12','reply-12']]);
  assert.equal(store2.read().switchPending,undefined);
  await e.client.close();
});

test('worker sends engine switch confirmation when switching back and forth between Codex and Antigravity',t=>{
  const base=realpathSync(mkdtempSync(join(tmpdir(),'agentlink-switch-')));
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  const id=randomUUID().toUpperCase(),home=join(base,'wechat',randomUUID().toUpperCase());
  const cwd=join(base,'wechat','members',id,'workspace');
  mkdirSync(cwd,{mode:0o700,recursive:true});
  const baseCfg={...fixture,bin:join(base,'unused'),memberID:id,
    memberAccess:'private',memberAccessAt:fixture.boundAt,projects:[{name:'private-project',cwd}]};
  const run=(engine,extra={})=>{
    const result=spawnSync(process.execPath,['--input-type=module','-e',
      'await ('+simulatedWorker.toString()+')()',fileURLToPath(new URL('./wechat-main.mjs',import.meta.url))],{
      cwd:base,input:JSON.stringify({...baseCfg,engine,...extra})+'\n',timeout:5000,encoding:'utf8',
      env:{HOME:base,FEISHU_CODEX_PARENT:String(process.pid),AGENTLINK_MEMBER_ID:id,
        AGENTLINK_WECHAT_HOME:home,AGENTLINK_LOCK_DIR:join(base,'locks')},
    });
    assert.equal(result.status,23,result.stderr||String(result.error));
    return result.stdout.trim();
  };
  // Initial Codex bind sends welcome.
  assert.ok(JSON.parse(run('codex',{welcome:true})).item_list[0].text_item.text.includes('Codex'));
  // Switch to Antigravity sends switch notice once.
  const toAgyID=randomUUID();
  const toAgy=JSON.parse(run('antigravity',{engineNoticeID:toAgyID,memberEngineAt:fixture.boundAt+10}));
  const agyText=toAgy.item_list[0].text_item.text;
  assert.match(agyText,/已切换至 Antigravity/);
  assert.match(agyText,/专属工作区/);
  assert.doesNotMatch(agyText,/private-project|@im\.|fake-secret/);
  // Reconnect with same switch ID sends nothing.
  assert.equal(run('antigravity',{engineNoticeID:toAgyID,memberEngineAt:fixture.boundAt+10}),'');
  // Switch back to Codex sends switch notice once.
  const toCodexID=randomUUID();
  const toCodex=JSON.parse(run('codex',{engineNoticeID:toCodexID,memberEngineAt:fixture.boundAt+20}));
  assert.match(toCodex.item_list[0].text_item.text,/已切换至 Codex/);
  const log=readFileSync(join(home,'service.log'),'utf8');
  assert.equal(log.match(/engine_switched_notified/g)?.length,2);
  assert.doesNotMatch(log,/private-project|@im\.|fake-secret|已切换/);
});
