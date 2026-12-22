import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { WeChat } from './wechat.mjs';

const config={
  botId:'example-bot@im.bot', owner:'example-owner@im.wechat',
  token:'synthetic-bearer',baseURL:'https://ilinkai2.weixin.qq.com/',boundAt:Date.now()-10000,
};
const textItem=text=>({type:1,text_item:{text}});
const input=(id=100,overrides={})=>({
  from_user_id:config.owner,to_user_id:config.botId,message_type:1,message_state:2,
  message_id:id,create_time_ms:Date.now(),context_token:'context-'+id,
  item_list:[textItem('private example')],...overrides,
});
const quoted=(id,text,ref_msg,overrides={})=>input(id,{item_list:[{...textItem(text),ref_msg}],...overrides});
const page=(...msgs)=>({ret:0,msgs,get_updates_buf:'next-page'});
const json=(data,status=200)=>new Response(typeof data==='string'?data:JSON.stringify(data),{status});
const hang=signal=>new Promise((resolve,reject)=>{
  signal.throwIfAborted();
  signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
});
async function until(condition) {
  for(let i=0;i<300;i++){
    if(condition())return;
    await sleep(10);
  }
  assert.fail('timed out waiting for mock');
}
function memory(){
  let state=null;
  return {read:()=>structuredClone(state),write:value=>{state=structuredClone(value)}};
}
// Every instance has a local transport. Empty queues simulate a pending poll.
function fixture(t,pages,{store=memory(),credentials={},replies=[]}={}) {
  const log=[],events=[],fatal=[],requests=[],sends=[];
  const fetchImpl=async(url,opts)=>{
    const body=JSON.parse(opts.body);
    const send=url.endsWith('/sendmessage');
    (send?sends:requests).push({url,...opts,body});
    const next=(send?replies:pages).shift();
    if(next===undefined)return hang(opts.signal);
    if(next instanceof Error)throw next;
    return next instanceof Response?next:json(next);
  };
  const params={...config,...credentials,store,fetchImpl,log:code=>log.push(code)};
  const client=new WeChat(params);
  t.after(()=>client.close());
  const start=handler=>client.start(m=>{
    events.push(m);
    return handler?.(m);
  },code=>fatal.push({code,last:log.at(-1)}));
  return {client,params,start,events,requests,sends,log,fatal,store};
}

test('validates the exact HTTPS origin and the bound identity before network access',async t=>{
  const f=fixture(t,[]);
  const host='ilinkai.weixin.qq.com';
  for(const baseURL of ['http://'+host,'https://evil.'+host,'https://'+host+'.invalid',
    'https://'+host+'@other.invalid','https://'+host+':444','https://'+host+'/api',
    'https://'+host+'?redirect=1','https://'+host+'#test','https://ilinkai-test.weixin.qq.com']){
    assert.throws(()=>new WeChat({...f.params,baseURL}),/wechat_error/);
  }
  for(const bad of [{owner:'room@chatroom'},{botId:config.owner},{boundAt:0},{token:'bad\nheader'}])
    assert.throws(()=>new WeChat({...f.params,...bad}),/wechat_error/);
  await assert.rejects(f.client.send('no context'),/wechat_error/);
  await f.start();
  await until(()=>f.requests.length===1);
  assert.deepEqual(f.log,[]);
  assert.equal(f.sends.length,0);
  await assert.rejects(f.start(),/wechat_error/);
  await f.client.close();
  assert.equal(f.requests[0].signal.aborted,true);
  assert.deepEqual(f.fatal,[]);
});

test('preserves uint64 IDs and literal message content, and routes each async reply to its own context',async t=>{
  const text='{"message_id":18446744073709551615} "中文"';
  const now=Date.now();
  const source=JSON.stringify(page(input('id-one',{create_time_ms:now,item_list:[textItem(text)]}),
    input('id-two',{create_time_ms:String(now)}))).replace('"id-one"','18446744073709551615')
    .replace('"id-two"','18446744073709551614');
  const f=fixture(t,[source],{replies:['{"ret":0,"message_id":9223372036854775807}',{ret:0}]});
  const receipts=[];
  await f.start(async m=>{
    if(m.text===text)await sleep(25);
    receipts.push(await f.client.send(m.text));
  });
  await until(()=>receipts.length===2);
  assert.deepEqual(f.events[0],{senderId:config.owner,chatId:config.owner,
    messageId:'18446744073709551615',createTime:now,text});
  assert.equal(f.events[1].messageId,'18446744073709551614');
  assert.equal(f.events[1].createTime,now);
  assert.equal(receipts[0].messageId,'9223372036854775807');
  assert.deepEqual(f.log,['wechat_connected']);
  assert.equal(f.requests[0].body.get_updates_buf,'');
  assert.equal(f.requests[1].body.get_updates_buf,'next-page');
  for(const r of [...f.requests,...f.sends]){
    assert.equal(r.method,'POST');assert.equal(r.redirect,'error');
    assert.equal(r.url,config.baseURL+'ilink/bot/'+(r.body.msg?'sendmessage':'getupdates'));
    assert.equal(r.headers['iLink-App-Id'],'bot');
    assert.equal(r.headers['iLink-App-ClientVersion'],'132106');
    assert.equal(r.headers.AuthorizationType,'ilink_bot_token');
    assert.equal(r.headers.Authorization,'Bearer '+config.token);
    assert.match(Buffer.from(r.headers['X-WECHAT-UIN'],'base64').toString(),/^\d{1,10}$/);
    assert.deepEqual(r.body.base_info,{channel_version:'2.4.10',bot_agent:'AgentLink/1.13.0'});
  }
  assert.deepEqual(f.sends.map(r=>r.body.msg.context_token),['context-id-two','context-id-one']);
  const msg=f.sends[1].body.msg;
  assert.deepEqual(msg,{from_user_id:'',to_user_id:config.owner,message_type:2,message_state:2,
    client_id:msg.client_id,context_token:'context-id-one',item_list:[textItem(text)]});
  assert.notEqual(msg.client_id,f.sends[0].body.msg.client_id);
  assert.doesNotMatch(JSON.stringify(f.store.read()),/private|18446744|synthetic|context-|@im\./);
  assert.doesNotMatch(JSON.stringify(f.client),/synthetic|context-|@im\./);
  await f.client.close();
  await assert.rejects(f.client.send('closed'),/wechat_error/);
});

test('rejects invalid DMs and mixed items, routing voice and quoted messages only as input',async t=>{
  const now=Date.now();
  const bad=[
    {from_user_id:'other@im.wechat'},{to_user_id:'other@im.bot'},{to_user_id:''},
    {group_id:'room'},{chatroom_id:'room'},{is_group:true},{message_type:2},{message_state:1},
    {delete_time_ms:now},{create_time_ms:now-181000},{create_time_ms:config.boundAt-1},
    {create_time_ms:now+31000},{create_time_ms:'1234'},{context_token:''},{context_token:' '},
    {message_id:null},{message_id:0},{message_id:'18446744073709551616'},
    {item_list:[textItem(' ')]},
    {item_list:[{...textItem('run'),is_completed:false}]},
    {item_list:[textItem('run'),textItem('more')]},{item_list:[{...textItem('run'),file_item:{}}]},
  ];
  const voice={type:3,voice_item:{text:'run'}},ref={title:'forward'};
  const f=fixture(t,[page(...bad.map((x,i)=>input(i+1,x))),page(
    input(501,{item_list:[voice]}),quoted(502,'run',ref),
    input(undefined,{message_id:undefined,item_list:[{...textItem('ok'),msg_id:'515'}]}))]);
  await f.start();
  await until(()=>f.requests.length===3);
  assert.deepEqual(f.events.map(m=>[m.messageId,m.kind,m.text,m.media,m.ref,m.replyToId]),[
    ['501','input','',[voice],undefined,undefined],
    ['502','input','run',[],ref,undefined],
    ['515',undefined,'ok',undefined,undefined,undefined],
  ]);
  assert.equal(f.store.read().seen.length,3);
  assert.equal(f.sends.length,0);
});

test('quoted decisions preserve exact uint64 references, the original text and each reply’s own delivery ID',async t=>{
  const now=Date.now(), max='18446744073709551615',store=memory();
  const first=quoted(301,'  批准\n',{svr_id:'large',title:'private preview'},{create_time_ms:now});
  const second=quoted(302,'拒绝',{message_item:{...textItem('private body'),msg_id:'large'}});
  const third=quoted(303,'批准',{svr_id:678,message_item:{msg_id:'678'}});
  const source=JSON.stringify(page(first,first,second,third)).replaceAll('"large"',max);
  const f=fixture(t,[source,page(second)],{store});
  await f.start();
  await until(()=>f.requests.length===3);
  assert.deepEqual(f.events[0],{senderId:config.owner,chatId:config.owner,messageId:'301',createTime:now,
    text:'  批准\n',kind:'quotedApproval',replyToId:max});
  assert.deepEqual(f.events.map(m=>[m.messageId,m.kind,m.replyToId]),[
    ['301','quotedApproval',max],['302','quotedApproval',max],['303','quotedApproval','678'],
  ]);
  assert.equal(store.read().seen.length,3);
  assert.doesNotMatch(JSON.stringify(f.events),/private|context-/);
  assert.doesNotMatch(JSON.stringify(store.read()),/private|18446744|批准|拒绝|context-/);
  await f.client.close();
  const restarted=fixture(t,[source],{store});
  await restarted.start();
  await until(()=>restarted.requests.length===2);
  assert.deepEqual(restarted.events,[]);
});

test('missing, conflicting or forged quote IDs remain unresolvable decisions, never ordinary tasks',async t=>{
  const refs=[
    {},{title:'批准 12345678',client_id:'42',message_id:'42',msg_id:'42'},
    {message_item:{...textItem('42'),message_id:'42'}},
    {svr_id:'42',message_item:{msg_id:43}}, {svr_id:'42',message_item:{msg_id:null}},
    {svr_id:'42',message_item:{msg_id:'invalid'}}, {svr_id:'bad',message_item:{msg_id:'42'}},
    {svr_id:null,message_item:{msg_id:'42'}},{svr_id:'42',message_item:{type:3,voice_item:{text:'批准'}}},
    {svr_id:'42',message_item:{ref_msg:{svr_id:'42'}}},{svr_id:'42',message_item:[]},
    ...[0,-1,1.5,false,'','00',' 42','1e3','18446744073709551616'].flatMap(id=>[
      {svr_id:id},{message_item:{msg_id:id}},
    ]),
  ];
  const f=fixture(t,[page(...refs.map((ref,i)=>quoted(400+i,i%2?'批准':'拒绝',ref)))]);
  await f.start();
  await until(()=>f.requests.length===2);
  assert.equal(f.events.length,refs.length);
  for(const [i,m] of f.events.entries()){
    assert.equal(m.kind,'quotedApproval');
    assert.equal(m.replyToId,'');
    assert.equal(m.messageId,String(400+i));
  }
});

test('quoted decisions require one fresh text item in an authenticated DM and exact decision words',async t=>{
  const now=Date.now(),ref_msg={svr_id:'42'},item={...textItem('批准'),ref_msg};
  const invalid=[
    {from_user_id:'wrong@im.wechat'},{to_user_id:'wrong@im.bot'},{group_id:'room'},{message_type:2},
    {message_state:1},{create_time_ms:now-181000},{create_time_ms:config.boundAt-1},
    {create_time_ms:now+31000},{context_token:''},{message_id:null},
    {item_list:[item,item]},{item_list:[{...item,is_completed:false}]},
    {item_list:[{...item,type:3,voice_item:{text:'批准'}}]},
    ...['image_item','video_item','file_item','voice_item','tool_call_start_item','tool_call_result_item']
      .map(key=>({item_list:[{...item,[key]:{}}]})),
    {item_list:[textItem('批准')],ref_msg},{item_list:[{type:1,text_item:{text:'批准',ref_msg}}]},
  ].map((patch,i)=>quoted(i+1,'批准',ref_msg,patch));
  const notDecisions=['approve','同意','/批准','批准 12345678','拒绝。','批准\n执行任务','/状态','普通消息'];
  const f=fixture(t,[page(...invalid,...notDecisions.map((text,i)=>quoted(100+i,text,ref_msg)),
    input(201,{item_list:[textItem('批准')]}),input(202,{item_list:[textItem('拒绝 12345678')]}))]);
  await f.start();
  await until(()=>f.requests.length===2);
  assert.deepEqual(f.events.map(m=>[m.messageId,m.kind,m.text]),[
    ...notDecisions.map((text,i)=>[String(100+i),'input',text]),
    ['201',undefined,'批准'],['202',undefined,'拒绝 12345678'],
  ]);
  for(const message of f.events.slice(0,notDecisions.length)){
    assert.deepEqual(message.ref,ref_msg);
    assert.equal(message.replyToId,undefined);
  }
  assert.equal(f.store.read().seen.length,2+notDecisions.length);
});

test('commits dedup before dispatch and restarts with no stored reply authority',async t=>{
  const store=memory(), m=input(777);
  const a=fixture(t,[page(m,m),page(m)],{store});
  let saved;
  await a.start(()=>{saved=store.read()});
  await until(()=>a.requests.length===3);
  assert.equal(a.events.length,1);
  assert.equal(saved.seen.length,1);
  await a.client.close();
  const b=fixture(t,[page(m)],{store});
  await b.start();
  await until(()=>b.requests.length===2);
  assert.equal(b.requests[0].body.get_updates_buf,'next-page');
  assert.deepEqual(b.events,[]);
  await assert.rejects(b.client.send('no cached authority'),/wechat_error/);
  await b.client.close();
  const c=fixture(t,[page(m)],{store,credentials:{boundAt:m.create_time_ms+1}});
  await c.start();
  await until(()=>c.requests.length===2);
  assert.equal(c.requests[0].body.get_updates_buf,'');
  assert.equal(c.events.length,0);
  assert.notEqual(store.read().binding,saved.binding);
});

test('retries transient errors and terminates an expired session without disclosing data',async t=>{
  const f=fixture(t,[new Error('sensitive'),page(input()),{ret:0,errcode:-14,errmsg:'sensitive'}]);
  await f.start();
  await until(()=>f.fatal.length);
  assert.deepEqual(f.log,['wechat_retry','wechat_connected','wechat_expired']);
  assert.deepEqual(f.fatal,[{code:'wechat_expired',last:'wechat_expired'}]);
  assert.equal(f.requests.length,3);
  await assert.rejects(f.client.send('expired'),/wechat_error/);
  assert.equal(f.sends.length,0);
});

test('refuses redirects, bad responses and failed cursor writes before any command runs',async t=>{
  for(const [response,code] of [[json({},302),'wechat_error'],[json({},401),'wechat_expired'],
    [json({errcode:-14},400),'wechat_expired'],[{errcode:'-14'},'wechat_expired'],
    [json({},403),'wechat_expired'],[{ret:-14},'wechat_expired'],[{ret:0,msgs:{}},'wechat_error'],
    [{},'wechat_error']]){
    const f=fixture(t,[response]);
    await f.start();
    await until(()=>f.fatal.length);
    assert.deepEqual(f.fatal,[{code,last:code}]);
    assert.equal(f.requests.length,1);
    assert.equal(f.events.length,0);
  }
  const failed=fixture(t,[page(input())],{store:{read:()=>null,write:()=>{throw Error('sensitive')}}});
  await failed.start();
  await until(()=>failed.fatal.length);
  assert.equal(failed.events.length,0);
  assert.deepEqual(failed.fatal,[{code:'wechat_error',last:'wechat_error'}]);
});

test('never retries sends, rejects stale reply contexts, and shuts down on revoked send credentials',async t=>{
  const f=fixture(t,[page(input())],{replies:[{ret:1,errmsg:'sensitive'},new Error('sensitive'),{ret:-14}]});
  await f.start();
  await until(()=>f.events.length);
  await assert.rejects(f.client.send(' '),/wechat_error/);
  await assert.rejects(f.client.send('x'.repeat(4001)),/wechat_error/);
  const future=Date.now()+5*3600000;
  const clock=t.mock.method(Date,'now',()=>future);
  await assert.rejects(f.client.send('stale'),/wechat_error/);
  clock.mock.restore();
  assert.equal(f.sends.length,0);
  for(let i=0;i<2;i++)await assert.rejects(f.client.send('test'),e=>e.message==='wechat_error');
  assert.equal(f.sends.length,2);
  assert.deepEqual(f.log,['wechat_connected','send_error','send_error']);
  assert.deepEqual(f.fatal,[]);
  await assert.rejects(f.client.send('test'),e=>e.message==='wechat_expired');
  assert.deepEqual(f.fatal,[{code:'wechat_expired',last:'wechat_expired'}]);
  assert.equal(f.requests.at(-1).signal.aborted,true);
  assert.equal(f.sends.length,3);
});

test('a handler failure does not expose the exception or trigger a command replay',async t=>{
  const m=input();
  const f=fixture(t,[page(m),page(m,input(101))]);
  await f.start(event=>{
    if(event.messageId==='100')throw Error('private');
  });
  await until(()=>f.events.length===2);
  assert.deepEqual(f.events.map(x=>x.messageId),['100','101']);
  assert.deepEqual(f.log,['wechat_connected','route_error']);
  assert.equal(f.fatal.length,0);
});

test('close aborts outstanding requests and retry backoff without false failures',async t=>{
  const f=fixture(t,[page(input())]);
  await f.start();
  await until(()=>f.requests.length>1);
  const result=assert.rejects(f.client.send('pending'),/wechat_error/);
  await f.client.close();await result;
  assert.equal(f.sends[0].signal.aborted,true);
  assert.deepEqual(f.log,['wechat_connected']);
  const g=fixture(t,[new Error('sensitive')]);
  await g.start();
  await until(()=>g.log.length>0);
  await g.client.close();
  assert.deepEqual(g.log,['wechat_retry']);
  assert.equal(g.fatal.length,0);
});

test('accepts an empty successful send receipt without inventing a server message ID',async t=>{
  const f=fixture(t,[page(input())],{replies:[{},{ret:0,client_id:'123',msg_id:123,svr_id:'123'},
    {ret:0,message_id:'18446744073709551616'}]});
  await f.start();
  await until(()=>f.events.length===1);
  for(let i=0;i<3;i++)assert.equal((await f.client.send('reply')).messageId,undefined);
});

test('assistant background messages use only the bound primary owner and do not widen normal send context',async t=>{
  const f=fixture(t,[],{replies:[{ret:0,message_id:'301'}]});
  await f.start();
  await until(()=>f.requests.length===1);
  await f.client.background(()=>f.client.send('等待本人决定'));
  assert.equal(f.sends.length,1);
  assert.equal(f.sends[0].body.msg.to_user_id,config.owner);
  assert.equal(f.sends[0].body.msg.context_token,undefined);
  await assert.rejects(f.client.send('no inbound context'),/wechat_error/);
});
