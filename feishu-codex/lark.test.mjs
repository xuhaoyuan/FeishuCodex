#!/usr/bin/env node
import { strict as assert } from 'node:assert';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Lark } from './lark.mjs';

const owner = 'ou_owner';
const appId = 'cli_local';
const event = 'im.message.receive_v1';
const cardEvent = 'card.action.trigger';
const approval = {fc:'approval-v1',nonce:'ab'.repeat(16),decision:'approve'};
const eventId = '01ab'.repeat(8), secondId = 'd176d312-d561-4461-81db-dde316ec23ac';
const card = {schema:'2.0', body:{elements:[{tag:'button',value:approval}]}};
const bin = fileURLToPath(import.meta.url);
const args = process.argv.slice(2);
const send = obj => process.stdout.write(JSON.stringify(obj) + '\n');
if (args[0] === 'event') {
  assert.deepEqual(args, ['event','+subscribe','--event-types',event+','+cardEvent,'--as','bot']);
  assert.equal(process.env.LARK_APP_SECRET, undefined);
  const message = { chat_type:'p2p', chat_id:'oc_dm', message_type:'text',
    message_id:'om_one', content:JSON.stringify({ text:'想看看项目' }), create_time:'1799909090909' };
  const sender = { sender_type:'user', sender_id:{open_id:owner} };
  const header = { event_type:event, app_id:appId, token:'sensitive' };
  const row = { schema:'2.0', header, event:{ message, sender } };
  console.error('Connecting to Lark event WebSocket...');
  console.error('[SDK Info] connected to wss://localhost/?token=sensitive');
  setTimeout(() => {
    console.log('invalid');
    send({ ...row, header:{...header,app_id:'cli_wrong'} });
    send({ ...row, header:{...header,event_type:'other'} });
    send({ ...row, event:{message,sender:{...sender,sender_type:'bot'}} });
    send({ ...row, event:{message,sender:{...sender,sender_id:{open_id:'ou_other'}}} });
    for (const v of [{chat_type:'group'},{message_type:'post'},{chat_id:'invalid'},
      {message_id:'malformed'},{create_time:'abc'},{content:'raw'},{content:'{}'}])
      send({ ...row, event:{sender,message:{...message,...v}} });
    send(row);
    const h = {...header,event_type:cardEvent,event_id:eventId,create_time:'1799909090909999'};
    const context = {open_chat_id:'oc_dm',open_message_id:'om_card'};
    const action = {tag:'button',value:approval};
    const e = {operator:{open_id:owner},host:'im_message',context,action,token:'must-not-leak'};
    const click = {schema:'2.0',header:h,event:e};
    send({...click,schema:'1.0'});
    for(const x of [{app_id:'cli_other'},{event_type:'old'}, {event_id:'bad'}, {event_id:null},
      {create_time:['1799909090909']},{create_time:'1799909090'},{create_time:'abc'}])
      send({...click,header:{...h,...x}});
    for(const x of [{operator:{open_id:'ou_other'}},{operator:{}},{host:'im_top_notice'},
      {delivery_type:'url_preview'},{is_forward:true},{action:{...action,tag:'select_static'}}])
      send({...click,event:{...e,...x}});
    for(const x of [{open_chat_id:'oc_new'},{open_message_id:'om_forward'},{open_message_id:'bad'},
      {open_message_id:null},{open_chat_id:''},{chat_type:'group'},{is_forwarded:true}])
      send({...click,event:{...e,context:{...context,...x}}});
    for(const x of [{nonce:'A'.repeat(32)},{nonce:'aaa'},{decision:'accept'},{decision:'APPROVE'},
      {fc:'other'},{cmd:'unsafe'}])
      send({...click,event:{...e,action:{...action,value:{...approval,...x}}}});
    send(click);
    send({...click,header:{...h,event_id:secondId,create_time:1799909090909},
      event:{...e,action:{...action,value:{...approval,decision:'deny'}}}});
  }, 50);
  setTimeout(() => console.error('[SDK Info] disconnected from wss://localhost/?token=sensitive'), 130);
  setTimeout(() => {}, 2000);
} else if (args[0] === 'im') {
  assert.deepEqual(args.slice(0,7), ['im','+messages-send','--user-id',owner,'--as','bot','--idempotency-key']);
  assert.match(args[7], /^[a-f0-9-]{36}$/);
  const result = {ok:true, identity:'bot', data:{message_id:'om_ok',chat_id:'oc_dm'}};
  if(args[8]==='--msg-type'){
    assert.equal(args.length,12);
    assert.deepEqual(args.slice(8,11), ['--msg-type','interactive','--content']);
    const obj=JSON.parse(args[11]);
    if(obj.test==='wrong')result.identity='user';
    else if(obj.test==='fail')result.ok=false;
    else if(obj.test==='missing')delete result.data.message_id;
    else if(obj.test==='timeout'){setTimeout(()=>{},60000);}
    else {
      assert.deepEqual(obj,card);
      result.data.message_id='om_card';
    }
  } else if (args[8] === '--file') {
    assert.equal(args.length,10);
    assert.equal(args[9], './file_example.pdf');
    assert.equal(process.cwd(), process.env.HOME);
  } else {
    assert.equal(args.length,10);
    assert.equal(args[8], '--text');
    if (args[9] === 'bad') result.ok=false;
    if (args[9] === 'wrong') result.identity='user';
    if (args[9] === 'missing') delete result.data.message_id;
    if (args[9] === 'nonzero') process.exitCode=1;
  }
  send(result);
} else if(args[0]==='api'){
  assert.equal(args.length,7);
  assert.deepEqual(args.slice(0,6),['api','PATCH','/open-apis/im/v1/messages/om_card','--as','bot','--data']);
  const payload=JSON.parse(args[6]);
  assert.deepEqual(Object.keys(payload),['content']);
  const content=JSON.parse(payload.content);
  if(content.test==='bad')send({code:230001,msg:'must-not-leak'});
  else if(content.test==='wrong')send({code:0,identity:'user'});
  else if(content.test==='missing')send({});
  else if(content.test==='nonzero'){send({code:0});process.exitCode=1;}
  else if(content.test==='timeout')setTimeout(()=>{},60000);
  else {assert.deepEqual(content,card);send({code:0,msg:'success',data:{}});}
} else {
  const { test, after } = await import('node:test');
  const original=process.env.HOME;
  const dir=mkdtempSync(join(tmpdir(),'lark_fixture_'));
  const {realpathSync}=await import('node:fs');
  process.env.HOME=realpathSync(dir);
  process.env.LARK_APP_SECRET='test';
  const cfg = join(dir,'.lark-cli');
  mkdirSync(cfg);
  const app = {appId,brand:'feishu',users:[{userOpenId:owner}]};
  const configure = apps => writeFileSync(join(cfg,'config.json'), JSON.stringify({apps}));
  configure([app]);
  after(()=>{process.env.HOME=original;rmSync(dir,{recursive:true,force:true});});
  test('receives only genuine owner p2p text and never logs raw CLI output',{timeout:3000}, async () => {
    const logs=[], messages=[];
    const l=new Lark({owner, appId, bin,log:code=>logs.push(code)});
    const {promise,resolve} = Promise.withResolvers();
    try {
      await l.start(m=>messages.push(m),resolve);
      await promise;
      assert.deepEqual(logs,['lark_ws_connected','lark_ws_disconnected']);
      assert.deepEqual(messages,[{senderId:owner,senderType:'user',chatType:'p2p',chatId:'oc_dm',
        messageId:'om_one',createTime:1799909090909,rawContentType:'text',content:'想看看项目'}]);
    } finally { await l.close(); }
  });
  test('closing a live subscriber is deliberate and does not trigger reconnect',async () => {
    const l=new Lark({owner,appId,bin});
    let disconnected=false;
    await l.start(()=>{},()=>{disconnected=true;});
    await assert.rejects(l.start(()=>{}),/already_started/);
    await l.close();
    assert.equal(disconnected,false);
    await assert.rejects(l.send('x'),/closed/);
  });
  test('receives only original DM card button events from the owner and strips tokens', {timeout:4000}, async()=>{
    const events=[], logs=[];
    const l=new Lark({owner,appId,bin,log:s=>logs.push(s)});
    const stop=Promise.withResolvers();
    try{
      assert.deepEqual(await l.card(card),{messageId:'om_card',chatId:'oc_dm'});
      await l.start(m=>{if(m.kind==='approval')events.push(m)},stop.resolve);
      await stop.promise;
      const expected={kind:'approval',senderId:owner,chatId:'oc_dm',messageId:'om_card',eventId,
        createTime:1799909090909,nonce:approval.nonce,decision:'approve'};
      assert.deepEqual(events,[expected,{...expected,eventId:secondId,decision:'deny'}]);
      assert.deepEqual(logs,['lark_ws_connected','lark_ws_disconnected']);
    }finally{await l.close()}
  });
  test('card creation and PATCH require an original bot message and a verified API response',async()=>{
    const l=new Lark({owner,appId,bin});
    try{
      for(const x of [null,{},true,'{}',[]])await assert.rejects(l.card(x),/invalid_card/);
      for(const test of ['wrong','fail','missing'])await assert.rejects(l.card({test}),/send_failed/);
      await l.send('ordinary');
      for(const id of ['om_ok','om_other','om_bad?a=1','om_card/..','oc_dm'])
        await assert.rejects(l.updateCard(id,card),/unknown_card/);
      const {messageId}=await l.card(card);
      for(const test of ['bad','missing','wrong','nonzero'])
        await assert.rejects(l.updateCard(messageId,{test}),/^Error: lark_(update|send)_failed$/);
      await l.updateCard(messageId,card);
      await assert.rejects(l.updateCard(messageId,card),/unknown_card/);
    }finally{await l.close()}
  });
  test('timed-out card calls fail closed without automatic extra messages',async t=>{
    const l=new Lark({owner,appId,bin});
    try{
      await l.card(card);
      t.mock.timers.enable({apis:['setTimeout']});
      for(const task of [()=>l.card({test:'timeout'}),()=>l.updateCard('om_card',{test:'timeout'})]){
        const result=assert.rejects(task(),/lark_send_failed/);
        t.mock.timers.tick(30000);
        await result;
      }
    }finally{t.mock.timers.reset();await l.close()}
  });
  test('verifies the CLI result, identity, command exit and safe file arguments', async () => {
    const l=new Lark({owner,appId,bin});
    const success={messageId:'om_ok',chatId:'oc_dm'};
    assert.deepEqual(await l.send('示例消息'),success);
    const pdf=join(dir,'file_example.pdf');
    writeFileSync(pdf,'fixture');
    assert.deepEqual(await l.file(pdf),success);
    for (const bad of ['bad','wrong','missing','nonzero']) await assert.rejects(l.send(bad), /lark_send_failed/);
    await l.close();
  });
  test('blocks changed account before any new operation', async () => {
    for (const apps of [[],[app,app],[{...app,appId:'cli_other'}],[{...app,users:[{userOpenId:'ou_diff'}]}]]) {
      const l=new Lark({owner,appId,bin});
      configure(apps);
      await assert.rejects(l.start(()=>{}),/identity_mismatch/);
      await assert.rejects(l.send('x'),/identity_mismatch/);
      await assert.rejects(l.card(card),/identity_mismatch/);
      await l.close();
    }
    configure([app]);
  });
}
