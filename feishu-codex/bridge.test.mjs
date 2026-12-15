import {test} from 'node:test';
import assert from 'node:assert/strict';
import {tmpdir} from 'node:os';
import {mkdtempSync,writeFileSync,realpathSync,symlinkSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {Bridge,storeState} from './bridge.mjs';
function fixture(t,options={}) {
 const cwd=realpathSync(mkdtempSync(join(tmpdir(),'bridge-test-')));
 t.after(()=>rmSync(cwd,{recursive:true,force:true}));
 const messages=[],calls=[],files=[],cards=[],updates=[];
 const codex={async list(cwd){return [{id:'123-456',title:'已有对话',cwd}]},async run(x){calls.push(x);return {text:'ok',threadId:x.threadId||'test-session'}},async close(){}};
 const cfg={owner:'ou_me',projects:[{name:'默认',cwd},{name:'测试',cwd:realpathSync(process.cwd())}],codex,
  lark:{send:async s=>messages.push(s),file:async p=>files.push(p),
    card:async card=>({messageId:'om_card_'+cards.push(card),chatId:'oc_me'}),
    updateCard:async (id,card)=>{updates.push({id,card})}},store:storeState(join(cwd,'state.json')),...options};
 const bridge=new Bridge(cfg);
 let seq=0;
 const msg=(content,values={})=>bridge.receive({senderId:'ou_me',senderType:'user',chatType:'p2p',rawContentType:'text',content,createTime:Date.now(),chatId:'oc_me',messageId:'om_'+ ++seq,...values});
 return {bridge,cwd,msg,messages,calls,cfg,files,cards,updates};
}
test('owner, p2p, user, freshness and message ID are all mandatory',async t=>{
 const {msg,messages,calls}=fixture(t);
 for(const o of [{senderId:'ou_other'},{chatType:'group'},{senderType:'app'},{rawContentType:'image'},{createTime:Date.now()-200000},{messageId:''}])await msg('hi',o);
 assert.equal(messages.length,0);assert.equal(calls.length,0);
 await msg('/状态',{messageId:'om_abc'});await msg('/状态',{messageId:'om_abc'});assert.equal(messages.length,1);
});
test('project isolation, same-thread follow up, new conversation and restart',async t=>{
 const {msg,bridge,cfg,calls}=fixture(t);
 await msg('/会话');await msg('/继续 1');await msg('继续昨天的任务');await bridge.job;
 assert.equal(calls[0].threadId,'123-456');
 const restored=new Bridge(cfg);assert.equal(restored.id,'123-456');
 await msg('/切换 测试');await msg('/继续 1');assert.equal(bridge.id,undefined);
 await msg('/切换 1');assert.equal(bridge.id,'123-456');await msg('/新建');assert.equal(bridge.id,undefined);
});
test('restricted command requires exact single-use approval in the same chat',async t=>{
 const {msg,bridge,cfg,messages}=fixture(t);
 let granted=null;
 cfg.codex.run=async x=>{granted=await x.onApproval({kind:'command',cwd:x.cwd,command:'pwd'});return {text:'ok',threadId:'id'}};
 await msg('执行任务');
 const code=bridge.pending.code;
 await msg('批准 '+code,{chatId:'oc_other'});await msg('批准 abcdefXX');assert.equal(granted,null);
 await msg('批准 '+code);await bridge.job;assert.equal(granted,true);
 await msg('批准 '+code);assert.match(messages.at(-1),/过期/);
});
test('sensitive commands, controls and expired challenges fail closed',async t=>{
 const {bridge,messages}=fixture(t,{timeout:30});
 for(const x of ['a'.repeat(1900),'echo password=private','echo \u202e hi'])assert.equal(await bridge.ask('oc_me',x),false);
 assert.equal(await bridge.ask('oc_me','pwd'),false);assert.equal(bridge.pending,null);
 assert(!messages.join('').includes('password=private'));
});
test('cannot send files via path traversal or symlink, ordinary file needs approval',async t=>{
 const {msg,bridge,files,cwd}=fixture(t);
 writeFileSync(join(cwd,'demo.pdf'),'data');symlinkSync(join(cwd,'demo.pdf'),join(cwd,'link.pdf'));
 for(const arg of ['../demo.pdf','/tmp/demo.pdf','link.pdf','state.json'])await msg('/文件 '+arg);
 assert.equal(files.length,0);assert(!bridge.pending);
 await msg('/文件 demo.pdf');assert.equal(files.length,0);
 await msg('批准 '+bridge.pending.code);await bridge.job;assert.deepEqual(files,[join(cwd,'demo.pdf')]);
});
test('stop clears pending approvals',async t=>{
 const {msg,cfg,bridge}=fixture(t);
 cfg.codex.run=async x=>{await x.onApproval({kind:'command',cwd:x.cwd,command:'test'});x.signal.throwIfAborted()};
 await msg('测试');assert(bridge.pending);await msg('/停止');await bridge.job;assert(!bridge.running&&!bridge.pending);
});

import {monitor} from './main.mjs';
import {readFileSync,statSync,existsSync} from 'node:fs';

function monitored(t){
  const f=fixture(t);
  const pid=321;
  let now=Date.now();
  const mon=monitor(f.cwd,{now:()=>now,pid});
  f.bridge.log=mon.log;
  f.bridge.changed=mon.update;
  const healthPath=join(f.cwd,'health.json');
  const request=join(f.cwd,'stop-request.json');
  const health=()=>JSON.parse(readFileSync(healthPath,'utf8'));
  const tick=ms=>now=Math.max(Date.now(),now+ms);
  const stop=(at=now,extra={})=>{
    writeFileSync(request,JSON.stringify({pid,at,...extra}));
    const r=mon.consumeStop();
    assert(!existsSync(request));
    return r;
  };
  mon.log('starting');
  mon.bind(f.bridge);
  return {...f,pid,mon,healthPath,health,tick,stop};
}

test('project selection follows cwd after reorder and not the stale index',async t=>{
  const {cfg,msg}=fixture(t);
  await msg('/切换 2');
  const inserted={name:'新增',cwd:'/local/test'};
  const updated=new Bridge({...cfg,projects:[cfg.projects[0],inserted,cfg.projects[1]]});
  assert.equal(updated.s.idx,2);
  assert.equal(updated.project.name,'测试');
  assert(!updated.s.projectReset);
});
test('removal of active project requires a fresh request after the fallback notice',async t=>{
  const {cfg,msg,messages,calls}=fixture(t);
  await msg('/切换 2');
  const updated={...cfg,projects:cfg.projects.slice(0,1)};
  new Bridge(updated);
  const b=new Bridge(updated);
  assert.equal(b.project.name,'默认');
  await b.route('请处理项目文件','oc_me');
  assert.match(messages.at(-1),/已从清单移除/);
  assert.equal(calls.length,0);
  await b.route('重新发送','oc_me'); await b.job;
  assert.equal(calls[0].cwd,updated.projects[0].cwd);
  assert.equal(cfg.store.read().projectReset,undefined);
});
test('only parsed navigation commands can continue after removing the active project',async t=>{
  for(const text of ['切换 项目','项目 清理','use workspace','status report','/切换 1','/projects','状态']){
    const {cfg,msg,messages,calls}=fixture(t);
    await msg('/切换 2');
    const b=new Bridge({...cfg,projects:cfg.projects.slice(0,1)});
    await b.route(text,'oc_me');
    if(b.job)await b.job;
    assert.equal(calls.length,0,text);
    assert.equal(messages.at(-1).includes('本条请求未执行'),!text.startsWith('/')&&text!=='状态',text);
  }
});
test('health contains status only and changes on heartbeat and completed turns',async t=>{
  const {pid,mon,health,healthPath,cwd,tick,msg,bridge}=monitored(t);
  const initial=health();
  assert.equal(initial.connection,'connecting');
  assert.equal(initial.pid,pid);
  assert.equal(statSync(healthPath).mode&0o777,0o600);
  mon.log('ready');
  tick(15000);mon.update();
  assert(health().updatedAt>initial.updatedAt);
  assert.equal(health().connection,'online');
  await msg('/切换 2');
  assert.equal(health().project,'测试');
  await msg('privatemessage');await bridge.job;
  const result=health();
  assert.deepEqual(Object.keys(result).sort(),['updatedAt','pid','connection','activity','project','lastEvent','lastError','lastMessageAt','lastResultAt'].sort());
  assert(result.lastMessageAt>0&&result.lastResultAt>=result.lastMessageAt);
  assert.equal(result.activity,'idle');
  mon.log('privatemessage');
  assert.equal(health().lastEvent,'status');
  mon.log('stopping');assert.equal(health().connection,'offline');
  const log=readFileSync(join(cwd,'service.log'),'utf8');
  assert.doesNotMatch(log+JSON.stringify(result),/privatemessage|ou_me|om_|test-session/);
});
test('writer conflict keeps project binding, no replay and visible error until new chat',async t=>{
  const {cfg,msg,messages,health,bridge}=monitored(t);
  let calls=0;
  await msg('/会话');await msg('/继续 1');
  cfg.codex.run=async()=>{calls++;throw Object.assign(Error('所选会话被占用，请发 /新建。'),{code:'writer_busy'})};
  await msg('查看项目');await bridge.job;
  assert.equal(calls,1);assert.equal(bridge.id,'123-456');
  assert.equal(health().lastError,'writer_busy');
  assert.match(messages.at(-1),/新建/);
  await msg('/新建'); assert.equal(health().lastError,'');assert(!bridge.id);
});
test('menu cancellation enforces PID, freshness and monotonic one-use requests',async t=>{
  const {cfg,msg,bridge,health,tick,stop}=monitored(t);
  let accepted;
  cfg.codex.run=async x=>{
    accepted=await x.onApproval({kind:'command',cwd:x.cwd,command:'privatecommand'});
    x.signal.throwIfAborted();
  };
  await msg('等待审批');
  assert.equal(health().activity,'approval');
  assert(!JSON.stringify(health()).includes(bridge.pending.code));
  const now=tick(40000);
  assert(!stop(now-30001));assert(!stop(now+2000));assert(!stop(now,{pid:999}));
  assert(!stop(now,{cmd:'not accepted'}));
  assert(bridge.pending);
  assert(stop(now));assert.equal(health().activity,'stopping');
  await bridge.job;assert.equal(accepted,false);assert.equal(health().activity,'idle');
  await msg('第二次审批');assert(!stop(now));assert(bridge.pending);
  assert(stop(tick(5)));await bridge.job;
});
test('file approval may be denied from menu but an in-progress upload stays busy',async t=>{
  const {cfg,msg,bridge,health,tick,stop,cwd,files}=monitored(t);
  writeFileSync(join(cwd,'demo.pdf'),'demo');
  await msg('/文件 demo.pdf');const old=bridge.pending.code;
  assert(stop(tick(100)));await bridge.job;assert.equal(health().activity,'idle');
  await msg('批准 '+old);assert.equal(files.length,0);
  const block=Promise.withResolvers();
  cfg.lark.file=()=>block.promise;
  await msg('/文件 demo.pdf');await msg('批准 '+bridge.pending.code);
  assert.equal(health().activity,'uploading');
  assert(!stop(tick(100)));await msg('/切换 2');assert.equal(bridge.project.name,'默认');
  block.resolve();await bridge.job;
  assert.equal(health().activity,'idle');
});

test('fast job sends only its result and ignores internal progress events',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {cfg,msg,bridge,messages}=fixture(t);
  const task=Promise.withResolvers();
  cfg.codex.run=async x=>{await x.onProgress('tool progress');return task.promise};
  await msg('普通任务');
  t.mock.timers.tick(4999);
  assert.deepEqual(messages,[]);
  task.resolve({text:'完成',threadId:'one'});
  await bridge.job;
  t.mock.timers.tick(10000);
  assert.deepEqual(messages,['完成']);
});

test('slow job sends one delayed status, then delivers the answer in order',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {cfg,msg,bridge,messages}=fixture(t);
  const task=Promise.withResolvers(),sent=Promise.withResolvers();
  cfg.codex.run=()=>task.promise;
  cfg.lark.send=async text=>{
    if(text==='正在处理…')await sent.promise;
    messages.push(text);
  };
  await msg('慢任务');
  t.mock.timers.tick(5000);
  t.mock.timers.tick(30000);
  task.resolve({text:'完成',threadId:'one'});
  await Promise.resolve();
  assert.deepEqual(messages,[]);
  sent.resolve();
  await bridge.job;
  assert.deepEqual(messages,['正在处理…','完成']);
});

test('early approval permanently cancels the timer and keeps the complete command',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {cfg,msg,bridge,messages,cwd}=fixture(t,{progressDelay:25});
  const approved=Promise.withResolvers();
  let approval;
  bridge.ask=(chatId,detail)=>{approval={chatId,detail};return approved.promise};
  cfg.codex.run=async x=>{
    const yes=await x.onApproval({kind:'command',cwd:x.cwd,command:'echo example'});
    return {text:yes?'完成':'拒绝',threadId:'one'};
  };
  await msg('需要审批');
  t.mock.timers.tick(30000);
  assert.equal(approval.chatId,'oc_me');
  assert(approval.detail.includes(cwd)&&approval.detail.includes('echo example'));
  approved.resolve(true);
  await bridge.job;
  assert.deepEqual(messages,['完成']);
});

test('progress failure never suppresses approval, completion or a later error',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {cfg,msg,bridge,messages}=fixture(t,{progressDelay:20});
  const triggered=Promise.withResolvers();
  cfg.lark.send=async text=>{
    messages.push(text);
    if(text==='正在处理…')throw Error('status unavailable');
  };
  bridge.ask=async()=>{messages.push('approval');return true};
  cfg.codex.run=async x=>{
    await triggered.promise;
    const yes=await x.onApproval({kind:'command',cwd:x.cwd,command:'pwd'});
    return {text:yes?'完成':'拒绝',threadId:'one'};
  };
  await msg('等待审批');
  t.mock.timers.tick(20);triggered.resolve();await bridge.job;
  assert.deepEqual(messages,['正在处理…','approval','完成']);
  cfg.codex.run=async()=>{throw Error('Codex failed')};
  await msg('模拟错误');await bridge.job;
  t.mock.timers.tick(10000);
  assert.deepEqual(messages.slice(3),['Codex failed']);
});

test('stop prevents a later progress message even while the child is winding down',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {cfg,msg,bridge,messages}=fixture(t,{progressDelay:25});
  const task=Promise.withResolvers();
  cfg.codex.run=async x=>{await task.promise;x.signal.throwIfAborted()};
  await msg('中止');
  bridge.cancel();
  t.mock.timers.tick(1000);
  assert.deepEqual(messages,[]);
  task.resolve();await bridge.job;
  t.mock.timers.tick(1000);
  assert.equal(messages.length,1);
  assert(!messages.includes('正在处理…'));
});

function clickCard(card,options={}) {
  const {nonce,decision}=card.elements.find(e=>e.tag==='action').actions[options.decision==='deny'?1:0].value;
  return {kind:'approval',senderId:'ou_me',chatId:'oc_me',messageId:'om_card_1',eventId:'fake_id',createTime:Date.now(),nonce,decision,...options};
}
test('both demo buttons consume exactly once with no command, file or thread effects',async t=>{
  const {msg,bridge,cards,calls,updates,files,messages}=fixture(t);
  for (const decision of ['approve','deny']) {
    await msg('/测试审批');
    const card=cards.at(-1);
    assert.match(card.header.title.content,/模拟审批/);
    assert.equal(card.config.enable_forward,false);
    assert.deepEqual(card.elements[1].actions.map(a=>a.text.content),['批准一次','拒绝']);
    const event=clickCard(card,{decision,messageId:'om_card_'+cards.length});
    assert(bridge.receive(event)); assert.equal(bridge.receive(event),false);
    await bridge.job;
    assert.match(updates.at(-1).card.header.title.content,decision==='approve'?/已批准一次/:/已拒绝/);
    assert(!JSON.stringify(updates.at(-1)).includes(event.nonce));
    assert.equal(bridge.activity,'idle');
  }
  assert.equal(calls.length+files.length+messages.length,0);
  assert.equal(bridge.id,undefined);
});
test('card approval requires original sender, chat, message, nonce, time and action',async t=>{
  const {cfg,msg,bridge,cards,cwd}=fixture(t);
  let granted=null;
  cfg.codex.run=async x=>{granted=await x.onApproval({kind:'command',cwd,command:'echo **example**'});return {text:'done',threadId:'id'}};
  await msg('请执行');
  const c=cards[0],e=clickCard(c);
  assert.equal(c.elements[0].text.tag,'plain_text');
  assert(c.elements[0].text.content.includes(cwd)&&c.elements[0].text.content.includes('echo **example**'));
  for(const o of [{senderId:'ou_other'},{messageId:'om_copy'},{chatId:'oc_wrong'},{nonce:'bad'},{decision:'always'},{createTime:0},{createTime:Date.now()+90000}]) {
    assert.equal(bridge.receive({...e,...o}),false);
    assert.equal(granted,null);
  }
  assert(bridge.receive(e)); await bridge.job; assert.equal(granted,true);
});
test('cancelled and expired cards cannot authorize a later task',async t=>{
  const {bridge,msg,cards,updates}=fixture(t,{timeout:30});
  await msg('/测试审批');const e=clickCard(cards[0]);
  await bridge.job;assert.equal(bridge.receive(e),false);
  assert.match(updates.at(-1).card.header.title.content,/超时/);
  await msg('/测试审批');assert.equal(bridge.receive(e),false);
  bridge.cancel();await bridge.job;
  assert.equal(bridge.receive(clickCard(cards[1],{messageId:'om_card_2'})),false);
  assert.match(updates.at(-1).card.header.title.content,/取消/);
});
test('card send failure or DM mismatch denies by default and never triggers file upload',async t=>{
  const {cfg,msg,bridge,files,cwd}=fixture(t);
  writeFileSync(join(cwd,'test.pdf'),'ok');
  for(const card of [async()=>{throw Error('failed')},async()=>({chatId:'oc_other',messageId:'om_wrong'})]){
    cfg.lark.card=card; await msg('/文件 test.pdf'); await bridge.job;
    assert(!bridge.pending);assert.equal(files.length,0);
  }
});
test('a failed card update cannot replay an approval or convert rejection to acceptance',async t=>{
  const {bridge,cfg,msg,cards,messages,files,cwd}=fixture(t);
  writeFileSync(join(cwd,'test.pdf'),'ok');
  cfg.lark.updateCard=async()=>{throw Error('fail')};
  await msg('/文件 test.pdf');const e=clickCard(cards[0],{decision:'deny'});
  assert(bridge.receive(e));await bridge.job;
  assert.equal(bridge.receive({...e,decision:'approve'}),false);
  assert.equal(files.length,0);assert.match(messages.at(-1),/已拒绝/);
});
