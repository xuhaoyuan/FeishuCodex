#!/usr/bin/env node
import { strict as assert } from 'node:assert';
import { fileURLToPath } from 'node:url';
import { appendFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
const panelValue = {fc:'panel-v1',nonce:'cd'.repeat(16),action:'page:2'};
const panel = {schema:'2.0',body:{elements:[{tag:'div',extra:{tag:'button',value:panelValue}}]}};
const rich = {title:'说明',content:[
  [{tag:'text',text:'看 ',style:['bold']},{tag:'a',text:'文档',href:'https://example.org/docs'}],
  [{tag:'a',href:'https://example.org'}],[{tag:'code_block',language:'JS',text:'1+1'}],
]};
const post = JSON.stringify({zh_cn:{...rich,content:[...rich.content,[{tag:'md',text:'**示例**'}]]}});
const image = {type:'image',key:'img_v3_photo-1'};
const resource = {type:'file',key:'file_v3_doc-2',fileName:'文档.pdf'};
const bin = fileURLToPath(import.meta.url);
const args = process.argv.slice(2);
const send = obj => process.stdout.write(JSON.stringify(obj) + '\n');
const cardId = '7355439197428236291';
const cardkit = '/open-apis/cardkit/v1/cards';
function mockStreamCall(fallback) {
  appendFileSync(join(process.env.HOME,'stream-calls'),JSON.stringify(args)+'\n');
  const action=args[1]==='PUT' && args[2]===cardkit+'/'+cardId ? 'replace' : args[1];
  const mock=JSON.parse(readFileSync(join(process.env.HOME,'stream-results'),'utf8'))[action];
  if(mock==='silent-error'){process.exitCode=1;return}
  if(mock==='delayed')return setTimeout(()=>send(fallback),120);
  if(mock?.error) {
    console.error(JSON.stringify(mock));
    process.exitCode=1;
  } else send(mock ?? fallback);
}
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
    for (const v of [{chat_type:'group'},{message_type:'post',content:'not JSON'},{chat_id:'invalid'},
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
    const panelClick=(value,override={},ctx={})=>send({...click,event:{...e,...override,
      context:{...context,open_message_id:'om_panel',...ctx},action:{...action,value}}});
    for(const p of [{fc:'approval-v1'},{nonce:'F'.repeat(32)},{nonce:123},{extra:1},{action:9},
        {action:'../private'},{action:'page:000000'},{action:'page:-1'},{action:'1st'},{action:'X'},
        {action:'a'.repeat(25)},{action:'pick:1:2'},{action:'help\n'}])panelClick({...panelValue,...p});
    panelClick(approval);
    panelClick(panelValue,{operator:{open_id:'ou_other'}});
    for(const ctx of [{open_message_id:'om_card'},{open_chat_id:'oc_else'},{is_forward:true},{chat_type:'group'}])
      panelClick(panelValue,{},ctx);
    panelClick(panelValue);
    const query=(form_value,name='search_submit',value={...panelValue,action:'query'})=>send({...click,
      event:{...e,context:{...context,open_message_id:'om_panel'},action:{...action,name,form_value,value}}});
    query({query:'  示例 项目 '});
    for(const invalid of [null,{}, {query:42},{query:' '},{query:'x'.repeat(65)},{query:'x\n/新建'},
      {query:'x',extra:'x'}])query(invalid);
    query({query:'x'},'wrong');
    query({query:'x'},'search_submit',panelValue);
    query({query:'x'},'search_submit',approval);
    if(existsSync(join(process.env.HOME,'rich-events'))){
      const incoming=(id,type,body,extra={})=>send({...row,event:{sender,message:{...message,
        message_id:'om_'+id,message_type:type,content:JSON.stringify(body),...extra}}});
      incoming('post','post',rich,{parent_id:'om_parent'});
      incoming('local','post',{zh_cn:rich});
      incoming('reply','text',{text:'继续'},{parent_id:'om_previous'});
      incoming('parent','text',{text:'invalid'},{parent_id:'../path'});
      incoming('group','image',{image_key:image.key},{chat_type:'group'});
      incoming('photo','image',{image_key:image.key});
      incoming('doc','file',{file_key:resource.key,file_name:resource.fileName});
      incoming('badkey','image',{image_key:'img_../out'});
      incoming('badname','file',{file_key:resource.key,file_name:'../out'});
      incoming('video','media',{file_key:'file_video'});
      incoming('link','post',{content:[[{tag:'a',text:'ok',href:'file:///private'}]]});
      for(const tag of ['at','img','media','unknown'])incoming(tag,'post',{content:[
        [{tag:'text',text:'/停止'},{tag,image_key:image.key}]]});
    }
  }, 50);
  setTimeout(() => console.error('[SDK Info] disconnected from wss://localhost/?token=sensitive'), 130);
  setTimeout(() => {}, 2000);
} else if (args[0] === 'im' && args[1]==='+messages-resources-download') {
  const picture=args[3]==='om_photo';
  const m=picture?image:resource;
  assert.deepEqual(args,['im','+messages-resources-download','--message-id',picture?'om_photo':'om_doc',
    '--file-key',m.key,'--type',m.type,'--output','./data','--as','bot']);
  assert.deepEqual(readdirSync('.'),[]);
  const mode=process.cwd().split('/').at(-1);
  if (mode==='link') symlinkSync('../rich-events','./data');
  else if (mode==='hang') setTimeout(()=>{},60000);
  else if (mode!=='empty') writeFileSync('./data','synthetic '+m.type,{mode:0o600,flag:'wx'});
  send({ok:true,identity:mode==='wrong'?'user':'bot',data:{output:'./data'}});
} else if (args[0] === 'im') {
  const replying=args[1]==='+messages-reply';
  const target=replying?['+messages-reply','--message-id','om_one']:['+messages-send','--user-id',owner];
  assert.deepEqual(args.slice(0,7), ['im',...target,'--as','bot','--idempotency-key']);
  assert.match(args[7], /^[a-f0-9-]{36}$/);
  if(replying && args[9]!=='interactive')appendFileSync(join(process.env.HOME,'replies'),args[7]+'\n');
  let result = {ok:true, identity:'bot', data:{message_id:'om_ok',chat_id:'oc_dm'}};
  if(args[9]==='post') {
    assert.deepEqual(args.slice(8),['--msg-type','post','--content',post]);
  } else if(args[8]==='--msg-type'){
    assert.equal(args.length,12);
    assert.deepEqual(args.slice(8,11), ['--msg-type','interactive','--content']);
    const obj=JSON.parse(args[11]);
    if(obj.type==='card') {
      assert.equal(replying,true);
      assert.deepEqual(obj,{type:'card',data:{card_id:cardId}});
      result.data.message_id='om_stream';
      mockStreamCall(result);
      result=null;
    } else if(obj.test==='wrong')result.identity='user';
    else if(obj.test==='fail')result.ok=false;
    else if(obj.test==='missing')delete result.data.message_id;
    else if(obj.test==='timeout'){setTimeout(()=>{},60000);}
    else if(obj.body?.elements?.[0]?.extra){
      assert.deepEqual(obj,panel);
      result.data.message_id='om_panel';
    } else {
      assert.deepEqual(obj,card);
      result.data.message_id='om_card';
    }
  } else if (args[8] === '--file') {
    assert.equal(args.length,10);
    assert.equal(args[9], './file_example.pdf');
    if(process.cwd()!==process.env.HOME) {
      assert.match(process.cwd(),/\/agentlink-file-[a-z0-9]+$/i);
      assert.equal(readFileSync(args[9],'utf8'),'original');
      writeFileSync(join(process.env.HOME,'snapshot-staging'),process.cwd());
    }
  } else {
    assert.equal(args.length,10);
    assert.equal(args[8], '--text');
    if (args[9] === 'bad') result.ok=false;
    if (args[9] === 'wrong') result.identity='user';
    if (args[9] === 'missing') delete result.data.message_id;
    if (args[9] === 'nonzero') process.exitCode=1;
    if (args[9] === 'misdirected') result.data.chat_id='oc_another';
    if (args[9] === 'timeout') setTimeout(()=>{},60000);
    const code={invalid:230001,recalled:230011,network:500,policy:230028}[args[9]];
    if (code) {
      console.error(JSON.stringify({ok:false,identity:'bot',error:{code,message:'do not expose'}}));
      process.exit(1);
    }
  }
  if (result) send(result);
} else if(args[0]==='api' && args[2].startsWith(cardkit)) {
  assert.equal(args.length,7);
  assert.deepEqual(args.slice(3,6),['--as','bot','--data']);
  assert.equal(process.env.LARK_APP_SECRET,undefined);
  mockStreamCall({code:0,data:args[1]==='POST'?{card_id:cardId}:{}});
} else if (args[0]==='api' && args[1]==='POST') {
  assert.deepEqual(args.slice(0,6),['api','POST','/open-apis/im/v1/messages/om_one/reactions','--as','bot','--data']);
  const reaction=JSON.parse(args[6]);
  if(reaction.reaction_type.emoji_type==='Denied')send({code:230027,msg:'private error'});
  else{
    assert.deepEqual(reaction,{reaction_type:{emoji_type:'OnIt'}});
    send({code:0,data:{reaction_id:'reaction-123_X'}});
  }
} else if (args[0]==='api' && args[1]==='DELETE') {
  assert.deepEqual(args,['api','DELETE','/open-apis/im/v1/messages/om_one/reactions/reaction-123_X','--as','bot']);
  send({code:0,data:{}});
} else if(args[0]==='api'){
  assert.equal(args.length,7);
  const isPanel=args[2].endsWith('/om_panel');
  assert.deepEqual(args.slice(0,6),['api','PATCH','/open-apis/im/v1/messages/'+(isPanel?'om_panel':'om_card'),'--as','bot','--data']);
  const payload=JSON.parse(args[6]);
  assert.deepEqual(Object.keys(payload),['content']);
  const content=JSON.parse(payload.content);
  if(content.test==='bad')send({code:230001,msg:'must-not-leak'});
  else if(content.test==='wrong')send({code:0,identity:'user'});
  else if(content.test==='missing')send({});
  else if(content.test==='nonzero'){send({code:0});process.exitCode=1;}
  else if(content.test==='timeout')setTimeout(()=>{},60000);
  else {assert.deepEqual(content,isPanel?panel:card);send({code:0,msg:'success',data:{}});}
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
  async function capture(l,extended=false){
    const marker=join(dir,'rich-events');
    if(extended)writeFileSync(marker,'synthetic');
    const seen=[], stop=Promise.withResolvers();
    try{
      await l.start(m=>seen.push(m),stop.resolve);
      await stop.promise;
      return seen;
    } finally {if(extended)rmSync(marker,{force:true})}
  }
  async function streamFixture(t) {
    const l=new Lark({owner,appId,bin});
    t.after(()=>l.close());
    await capture(l,true);
    const file=join(dir,'stream-calls');
    const reset=(responses={})=>{
      writeFileSync(join(dir,'stream-results'),JSON.stringify(responses));
      writeFileSync(file,'');
    };
    reset();
    return {l,reset,calls:()=>readFileSync(file,'utf8').split('\n').filter(Boolean).map(x=>JSON.parse(x))};
  }
  test('stream replies bind one plain-text CardKit entity to an original owner DM and close in order', async t=>{
    const {l,calls}=await streamFixture(t);
    const initial='# 说明\n\n```js\nconsole.log("<at id=all></at>")\n```\n![img](https://example.org/pic) @./file';
    const next=initial+'\n继续😀';
    const final='😀'.repeat(3200);
    const stream=await l.openStream('om_one',initial);
    assert.deepEqual(stream,{messageId:'om_stream',chatId:'oc_dm'});
    assert.ok(Object.isFrozen(stream));
    await assert.rejects(l.updateCard(stream.messageId,panel),/unknown_card/);
    await assert.rejects(l.updateStream({...stream},next),/invalid_stream/);
    await assert.rejects(new Lark({owner,appId,bin}).updateStream(stream,next),/invalid_stream/);
    const pending=l.updateStream(stream,next);
    await assert.rejects(l.updateStream(stream,'race'),/invalid_stream/);
    await pending;
    await l.updateStream(stream,next);
    await l.updateStream(stream,final,{done:true});
    await assert.rejects(l.updateStream(stream,'late'),/invalid_stream/);
    const rows=calls();
    assert.deepEqual(rows.map(x=>x.slice(0,3)),[
      ['api','POST',cardkit],['im','+messages-reply','--message-id'],
      ['api','PUT',cardkit+'/'+cardId+'/elements/answer/content'],
      ['api','PUT',cardkit+'/'+cardId+'/elements/answer/content'],
      ['api','PATCH',cardkit+'/'+cardId+'/settings'],
    ]);
    const create=JSON.parse(rows[0][6]);
    assert.equal(create.type,'card_json');
    assert.deepEqual(JSON.parse(create.data),{schema:'2.0',
      config:{streaming_mode:true,update_multi:true,enable_forward:false},
      body:{elements:[{tag:'div',text:{tag:'plain_text',element_id:'answer',content:initial}}]}});
    const updates=rows.slice(2).map(x=>JSON.parse(x[6]));
    assert.deepEqual(updates.map(x=>x.sequence),[1,2,3]);
    const keys=[rows[1][7],...updates.map(x=>x.uuid)];
    assert.ok(keys.every(k=>/^[a-f0-9-]{36}$/.test(k)));
    assert.equal(new Set(keys).size,4);
    assert.deepEqual(updates.slice(0,2).map(x=>x.content),[next,final]);
    assert.deepEqual(JSON.parse(updates[2].settings),{config:{streaming_mode:false,enable_forward:false}});
  });
  test('stream creation never replies to arbitrary or parent IDs and distinguishes failed delivery from unknown delivery',async t=>{
    const {l,calls,reset}=await streamFixture(t);
    for(const id of ['om_parent','om_group','om_other','om_one/..',undefined])
      await assert.rejects(l.openStream(id,'text'),/unknown_message/);
    for(const text of ['',null,'\ud800','\0','😀'.repeat(3201)])
      await assert.rejects(l.openStream('om_one',text),/invalid_text/);
    assert.deepEqual(calls(),[]);
    for(const POST of [{error:{code:99991672,message:'private'}},{code:0,data:{card_id:'../another'}},
        {code:0,data:{card_id:Number(cardId)}}]) {
      reset({POST});
      await assert.rejects(l.openStream('om_one','text'),{message:'lark_stream_create_failed',definite:true});
      assert.deepEqual(calls().map(x=>x[1]),['POST']);
    }
    for(const [result,definite] of [[{error:{code:230011}},true],[{error:{code:230099}},true],
        [{error:{code:500}},false],[{error:{code:230028}},false],
        [{ok:true,identity:'bot',data:{message_id:'om_stream',chat_id:'oc_else'}},false],[{},false]]) {
      reset({'+messages-reply':result});
      await assert.rejects(l.openStream('om_one','text'),{message:'lark_send_failed',definite});
      assert.deepEqual(calls().map(x=>x[1]),['POST','+messages-reply']);
    }
  });
  test('abort before or during CardKit creation suppresses IM, later abort preserves its receipt',async t=>{
    const {l,calls,reset}=await streamFixture(t);
    await assert.rejects(l.openStream('om_one','draft',{signal:AbortSignal.abort()}),{name:'AbortError'});
    assert.deepEqual(calls(),[]);
    const creating=new AbortController();
    const pending=l.openStream('om_one','draft',{signal:creating.signal});
    creating.abort();
    await assert.rejects(pending,{name:'AbortError'});
    assert.deepEqual(calls().map(x=>x[1]),['POST']);
    reset({'+messages-reply':'delayed'});
    const sending=new AbortController();
    const receipt=l.openStream('om_one','draft',{signal:sending.signal});
    const deadline=performance.now()+3000;
    while(calls().length<2 && performance.now()<deadline)await new Promise(resolve=>setTimeout(resolve,5));
    sending.abort();
    const stream=await receipt;
    await l.updateStream(stream,'stopped',{done:true});
    assert.deepEqual(calls().map(x=>x[1]),['POST','+messages-reply','PUT','PATCH']);
  });
  test('older streams finalize in place before the deadline even when CLI errors have no JSON',async t=>{
    const {l,calls,reset}=await streamFixture(t);
    let now=Date.now();
    t.mock.method(Date,'now',()=>now);
    const stream=await l.openStream('om_one','first');
    now+=9*60*1000-1;
    await l.updateStream(stream,'preview');
    reset({PUT:'silent-error',PATCH:'silent-error'});
    now+=1;
    await l.updateStream(stream,'final',{done:true});
    const [replacement]=calls();
    assert.equal(calls().length,1);
    assert.deepEqual(replacement.slice(0,3),['api','PUT',cardkit+'/'+cardId]);
    const body=JSON.parse(replacement[6]),whole=JSON.parse(body.card.data);
    assert.equal(body.sequence,2);
    assert.equal(whole.config.streaming_mode,false);
    assert.equal(whole.body.elements[0].text.content,'final');
    await assert.rejects(l.updateStream(stream,'again',{done:true}),/invalid_stream/);
    const another=await l.openStream('om_one','first');
    reset({replace:'silent-error'});
    now+=11*60*1000;
    await assert.rejects(l.updateStream(another,'last',{done:true}),{message:'lark_stream_failed',definite:false});
    assert.deepEqual(calls().map(x=>x[2]),[cardkit+'/'+cardId]);
  });
  test('stream expiry can only replace the same entity, uncertain writes never trigger a resend',async t=>{
    const {l,calls,reset}=await streamFixture(t);
    const stream=await l.openStream('om_one','first');
    reset({PUT:{error:{code:200850,message:'private'}}});
    await assert.rejects(l.updateStream(stream,'more'),{message:'lark_stream_expired',definite:true});
    await assert.rejects(l.updateStream(stream,'again'),/invalid_stream/);
    assert.equal(calls().length,1);
    reset();
    await l.updateStream(stream,'complete',{done:true});
    const [replacement]=calls();
    assert.equal(calls().length,1);
    assert.deepEqual(replacement.slice(0,3),['api','PUT',cardkit+'/'+cardId]);
    const body=JSON.parse(replacement[6]), whole=JSON.parse(body.card.data);
    assert.equal(body.sequence,2);
    assert.equal(whole.config.streaming_mode,false);
    assert.equal(whole.body.elements[0].text.content,'complete');
    const expired=await l.openStream('om_one','first');
    reset({PUT:{code:300309}});
    await l.updateStream(expired,'last',{done:true});
    assert.deepEqual(calls().map(x=>x[2]),[cardkit+'/'+cardId+'/elements/answer/content',cardkit+'/'+cardId]);
    const uncertain=await l.openStream('om_one','first');
    reset({PUT:{error:{code:500,message:'private'}}});
    await assert.rejects(l.updateStream(uncertain,'last',{done:true}),{message:'lark_stream_failed',definite:false});
    await assert.rejects(l.updateStream(uncertain,'last',{done:true}),/invalid_stream/);
    assert.deepEqual(calls().map(x=>x[1]),['PUT']);
    const visible=await l.openStream('om_one','first');
    reset({PATCH:{code:200810,msg:'private'}});
    await assert.rejects(l.updateStream(visible,'last',{done:true}),
      {message:'lark_stream_close_failed',definite:false,contentDelivered:true});
    assert.deepEqual(calls().map(x=>x[1]),['PUT','PATCH']);
  });
  test('stream requests recheck CLI identity and a timed out final update cannot be replayed',async t=>{
    const {l,calls,reset}=await streamFixture(t);
    reset({POST:{code:0,identity:'user',data:{card_id:cardId}}});
    await assert.rejects(l.openStream('om_one','first'),{message:'lark_identity_mismatch',definite:false});
    assert.deepEqual(calls().map(x=>x[1]),['POST']);
    reset();
    const stream=await l.openStream('om_one','first');
    reset();
    configure([{...app,appId:'cli_other'}]);
    try {
      await assert.rejects(l.openStream('om_one','another'),/identity_mismatch/);
      await assert.rejects(l.updateStream(stream,'next'),/identity_mismatch/);
      assert.deepEqual(calls(),[]);
    } finally {configure([app])}
    t.mock.timers.enable({apis:['setTimeout']});
    try {
      const pending=assert.rejects(l.updateStream(stream,'last',{done:true}),
        {message:'lark_send_failed',definite:false});
      t.mock.timers.tick(10000);
      await pending;
      await assert.rejects(l.updateStream(stream,'last',{done:true}),/invalid_stream/);
    } finally {t.mock.timers.reset()}
  });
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
  test('panel clicks and approvals are disjoint, pagination retains only the original panel',async t=>{
    const l=new Lark({owner,appId,bin});
    t.after(()=>l.close());
    assert.equal(l.panels,true);
    const x=await l.card(card);
    const {messageId}=await l.card(panel);
    assert.equal(messageId,'om_panel');
    await l.updateCard(messageId,panel,{keep:true});
    await l.updateCard(messageId,panel,{keep:true});
    const seen=await capture(l);
    assert.deepEqual(seen.filter(x=>x.kind==='panel'),[{
      senderId:owner,chatId:'oc_dm',messageId,eventId,kind:'panel',action:'page:2',
      nonce:panelValue.nonce,createTime:1799909090909,
    },{
      senderId:owner,chatId:'oc_dm',messageId,eventId,kind:'panel',action:'query',query:'示例 项目',
      nonce:panelValue.nonce,createTime:1799909090909,
    }]);
    assert.deepEqual(seen.filter(x=>x.kind==='approval').map(x=>x.decision),['approve','deny']);
    await assert.rejects(l.updateCard(x.messageId,panel,{keep:true}),/invalid_card/);
    await l.updateCard(messageId,panel);
    await assert.rejects(l.updateCard(messageId,panel,{keep:true}),/unknown_card/);
  });
  test('preserve rich text and verified parent IDs, never flatten mixed content into a command',async t=>{
    const l=new Lark({owner,appId,bin});
    t.after(()=>l.close());
    const rows=await capture(l,true);
    const text='说明\n看 文档 (https://example.org/docs)\nhttps://example.org\n1+1';
    assert.deepEqual(rows.slice(0,4).map(m=>[m.rawContentType,m.content,m.parentId]),[
      ['text','想看看项目',undefined],['post',text,'om_parent'],['post',text,undefined],['text','继续','om_previous']]);
    assert.deepEqual(rows.filter(m=>m.kind==='attachment').map(m=>[m.messageId,m.media]),
      [['om_photo',image],['om_doc',resource]]);
    assert.deepEqual(rows.filter(m=>m.kind==='unsupported').map(m=>m.messageId),
      ['om_badkey','om_badname','om_video','om_link','om_at','om_img','om_media','om_unknown']);
    assert.ok(rows.filter(m=>m.kind).every(m=>m.content===''));
    assert.equal(rows.length,14);
    assert.doesNotMatch(JSON.stringify(rows),/停止|private|sensitive|must-not-leak/);
  });
  test('post and reply use explicit JSON or text, bound DM targets and independent idempotency keys',async t=>{
    const l=new Lark({owner,appId,bin});
    t.after(()=>l.close());
    await capture(l,true);
    const sent={messageId:'om_ok',chatId:'oc_dm'};
    assert.deepEqual(await l.post(post),sent);
    for(const input of ['not-json','{}',null,'@./data',JSON.stringify({zh_cn:{content:[[{tag:'img',image_key:'img_bad'}]]}}),
      JSON.stringify({zh_cn:{content:[[{tag:'a',href:'file:///private'}]]}}),
      JSON.stringify({zh_cn:{content:[[{tag:'md',text:'![x](https://example.org)'}]]}})]){
      await assert.rejects(l.post(input),{message:'lark_invalid_post',definite:true});
    }
    for (const id of ['om_other','om_group','om_parent','om_one/unsafe'])
      await assert.rejects(l.reply(id,'x'),/unknown_message/);
    assert.deepEqual(await l.reply('om_one','plain'),sent);
    assert.deepEqual(await l.reply('om_one','formatted',post),sent);
    for (const text of ['recalled','invalid','network','policy','missing','wrong','nonzero','misdirected']){
      await assert.rejects(l.reply('om_one',text),{
        message:'lark_send_failed',definite:['recalled','invalid'].includes(text)});
    }
    const keys=readFileSync(join(dir,'replies'),'utf8').trim().split('\n');
    assert.equal(keys.length,10);
    assert.equal(new Set(keys).size,keys.length);
    t.mock.timers.enable({apis:['setTimeout']});
    try {
      const pending=assert.rejects(l.reply('om_one','timeout'),{message:'lark_send_failed',definite:false});
      t.mock.timers.tick(30000);
      await pending;
    } finally {t.mock.timers.reset()}
  });
  test('reactions are best effort and only removable from the original message',async t=>{
    const l=new Lark({owner,appId,bin});
    t.after(()=>l.close());
    await capture(l);
    assert.equal(await l.react('om_unknown','OnIt'),null);
    assert.equal(await l.react('om_one','Denied'),null);
    assert.equal(await l.react('om_one','OnIt'), 'reaction-123_X');
    assert.equal(await l.unreact('om_other','reaction-123_X'),false);
    assert.equal(await l.unreact('om_one','reaction-123_X/..'),false);
    assert.equal(await l.unreact('om_one','reaction-123_X'),true);
    assert.equal(await l.unreact('om_one','reaction-123_X'),false);
    assert.equal((await l.send('ordinary')).messageId,'om_ok');
  });
  test('resource reads require the exact owner event, key and an empty private directory',async t=>{
    const l=new Lark({owner,appId,bin});
    t.after(()=>l.close());
    const rows=await capture(l,true);
    const folder=name=>{
      const p=join(realpathSync(dir),name);
      mkdirSync(p,{mode:0o700});
      return p;
    };
    const destination=folder('photo');
    rows.find(m=>m.messageId==='om_photo').media.key='img_other';
    for(const [id,m] of [['om_group',image],['om_parent',image],['om_doc',image],['om_photo',resource],
        ['om_photo',{...image,key:'img_other'}],['om_doc',{...resource,fileName:'other.pdf'}]]){
      await assert.rejects(l.download(id,m,destination),/invalid_resource/);
    }
    assert.deepEqual(readdirSync(destination),[]);
    const photoPath=await l.download('om_photo',image,destination);
    assert.equal(photoPath,join(destination,'data'));
    assert.equal(readFileSync(photoPath,'utf8'),'synthetic image');
    await assert.rejects(l.download('om_photo',image,destination),/download_failed/);
    const filePath=await l.download('om_doc',resource,folder('doc'));
    assert.equal(readFileSync(filePath,'utf8'),'synthetic file');
    for(const name of ['wrong','link','empty'])
      await assert.rejects(l.download('om_photo',image,folder(name)),/download_failed/);
    const ctl=new AbortController();
    const hanging=l.download('om_photo',image,folder('hang'),ctl.signal);
    ctl.abort();
    await assert.rejects(hanging,{name:'AbortError'});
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
    const snapshot={name:'file_example.pdf',data:Buffer.from('original')};
    writeFileSync(pdf,'replacement');
    assert.deepEqual(await l.file(pdf,snapshot),success);
    assert.equal(existsSync(readFileSync(join(dir,'snapshot-staging'),'utf8')),false);
    await assert.rejects(l.file(pdf,{...snapshot,name:'other.pdf'}),/lark_invalid_file/);
    assert.equal(readFileSync(pdf,'utf8'),'replacement');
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
      await assert.rejects(l.post(post),/identity_mismatch/);
      await l.close();
    }
    configure([app]);
  });
}
