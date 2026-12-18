import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {setTimeout as wait} from 'node:timers/promises';
import {tmpdir} from 'node:os';
import {mkdtempSync,writeFileSync,realpathSync,symlinkSync,rmSync,linkSync,chmodSync} from 'node:fs';
import {join} from 'node:path';
import {Bridge,storeState} from './bridge.mjs';
import {bindAgent,monitor} from './main.mjs';
function fixture(t,options={}) {
 const cwd=realpathSync(mkdtempSync(join(tmpdir(),'bridge-test-')));
 t.after(()=>rmSync(cwd,{recursive:true,force:true}));
 const messages=[],calls=[],files=[],cards=[],updates=[];
 const agent={async list(cwd){return [{id:'123-456',title:'已有对话',cwd}]},async run(x){calls.push(x);return {text:'ok',threadId:x.threadId||'test-session'}},async close(){}};
 const cfg={owner:'ou_me',projects:[{name:'默认',cwd},{name:'测试',cwd:realpathSync(process.cwd())}],engine:'codex',agent,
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
 cfg.agent.run=async x=>{granted=await x.onApproval({kind:'command',cwd:x.cwd,command:'pwd'});return {text:'ok',threadId:'id'}};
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
 cfg.agent.run=async x=>{await x.onApproval({kind:'command',cwd:x.cwd,command:'test'});x.signal.throwIfAborted()};
 await msg('测试');assert(bridge.pending);await msg('/停止');await bridge.job;assert(!bridge.running&&!bridge.pending);
});

import {readFileSync,statSync,existsSync} from 'node:fs';

function monitored(t,f=fixture(t),pid=321){
  let now=Date.now();
  const mon=monitor(f.cwd,{now:()=>now,pid});
  f.bridge.log=mon.log;
  f.bridge.changed=mon.update;
  const healthPath=join(f.cwd,'health.json');
  const request=join(f.cwd,'stop-request.json');
  const projectPath=join(f.cwd,'project-request.json');
  const health=()=>JSON.parse(readFileSync(healthPath,'utf8'));
  const tick=ms=>now=Math.max(Date.now(),now+ms);
  const stop=(at=now,extra={})=>{
    writeFileSync(request,JSON.stringify({pid,at,...extra}));
    const r=mon.consumeStop();
    assert(!existsSync(request));
    return r;
  };
  const select=(index,at=now,extra={})=>{
    storeState(projectPath).write({pid,at,index,...extra});
    const result=mon.consumeProject();
    assert(!existsSync(projectPath));
    return result;
  };
  mon.log('starting');
  mon.bind(f.bridge);
  return {...f,pid,mon,healthPath,health,tick,stop,projectPath,select};
}

test('local selection is silent, persistent, clears the session menu and preserves per-project threads',async t=>{
  const {mon,health,cfg,bridge,tick,msg,messages,calls,select,cwd}=monitored(t);
  mon.log('ready');
  assert.equal(health().projectIndex,0);
  assert.equal(health().projectRequestAt,0);
  assert.equal(health().projectRequestOK,false);
  await msg('/会话');await msg('/继续 1');await msg('/会话');
  const count=messages.length;
  const at=tick(100);
  assert(select(1,at));
  assert.equal(health().projectIndex,1);
  assert.equal(health().project,'测试');
  assert.equal(health().projectRequestAt,at);
  assert.equal(health().projectRequestOK,true);
  assert.equal(health().lastEvent,'project_changed');
  assert.match(readFileSync(join(cwd,'service.log'),'utf8'),/project_changed/);
  assert.equal(bridge.menu,null);
  assert.equal(bridge.id,undefined);
  assert.equal(new Bridge(cfg).project.cwd,cfg.projects[1].cwd);
  assert(!mon.consumeProject());
  assert(select(0,tick(100)));
  assert.equal(bridge.id,'123-456');
  assert.equal(messages.length,count);
  assert.equal(calls.length,0);
  await msg('/切换 2');assert.equal(health().projectIndex,1);
});

test('project requests are local to a channel and PID, fresh, single-use and independent of stop requests',t=>{
  const f=monitored(t), w=monitored(t,wechatFixture(t),432);
  f.mon.log('ready');w.mon.log('wechat_connected');
  const at=w.tick(40000);
  storeState(w.projectPath).write({pid:w.pid,at,index:1});
  assert(!f.mon.consumeProject());
  assert(!w.mon.consumeStop());
  assert(w.mon.consumeProject());
  assert.equal(w.health().projectIndex,1);
  assert.equal(f.health().projectIndex,0);
  assert(!w.select(0,at));
  assert(!w.select(0,at-1));
  assert(!w.select(0,at+1));
  assert.equal(w.health().projectRequestOK,true);
  const now=f.tick(40000);
  assert(!f.select(1,now,{pid:w.pid}));
  assert(!f.select(1,now,{extra:true}));
  assert(!f.select(1,now-30001));
  assert(!f.select(1,now+1));
  assert(!f.select(1,String(now)));
  assert.equal(f.health().projectRequestAt,0);
  assert(!f.stop(now));
  assert(f.select(1,now));
  assert.equal(w.health().projectRequestAt,at);
  assert.equal(w.messages.length+f.messages.length,0);
});

test('two live workers poll only their own project requests and reject each other’s PID',async t=>{
  const a=fixture(t),b=wechatFixture(t);
  const projects=[{name:'first',cwd:a.cwd},{name:'second',cwd:b.cwd}];
  const workers=[];
  function launch(channel,{cwd,cfg}){
    const setup={owner:cfg.owner,botId:cfg.botId,boundAt:cfg.boundAt,projects,
      engine:'codex',bin:'/unused',codex:'/unused'};
    // Exercise the shared production poller, with no external messaging service or agent.
    const entry=`
      import {serve} from ${JSON.stringify(new URL('./main.mjs',import.meta.url).href)};
      const [channel,setup]=process.argv.slice(1);
      await serve({channel,base:process.cwd(),readConfig:()=>JSON.parse(setup),
        createTransport:(_,log)=>({start(){if(channel==='wechat')log('wechat_connected')},close(){}})});
    `;
    const child=spawn(process.execPath,['--input-type=module','-e',entry,channel,JSON.stringify(setup)],{
      cwd,stdio:'ignore',env:{HOME:cwd,FEISHU_CODEX_PARENT:String(process.pid),AGENTLINK_LOCK_DIR:join(a.cwd,'locks')},
    });
    workers.push(child);
    const path=join(cwd,'project-request.json');
    return {pid:child.pid,health:storeState(join(cwd,'health.json')).read,path,
      select:pid=>storeState(path).write({pid,index:1,at:Date.now()})};
  }
  async function until(condition){
    for(let i=0;i<200;i++){
      if(condition())return;
      assert(workers.every(w=>w.exitCode===null),'worker exited before acknowledging selection');
      await wait(20);
    }
    assert.fail('worker did not process project request');
  }
  try{
    const f=launch('feishu',a),w=launch('wechat',b);
    await until(()=>[f,w].every(x=>x.health()?.connection==='online'));
    f.select(w.pid);w.select(w.pid);
    await until(()=>!existsSync(f.path)&&w.health().projectRequestOK);
    assert.equal(f.health().projectRequestAt,0);
    assert.equal(f.health().projectIndex,0);
    assert.equal(w.health().projectIndex,1);
    f.select(f.pid);await until(()=>f.health().projectRequestOK);
    assert.equal(f.health().projectIndex,1);
    for(const x of [f,w])assert.equal(x.health().pid,x.pid);
  }finally{
    await Promise.all(workers.filter(w=>w.exitCode===null&&w.signalCode===null).map(w=>{
      const exited=once(w,'exit');w.kill('SIGTERM');return exited;
    }));
  }
});

test('invalid files, unsafe paths and failed persistence cannot change the selected project',t=>{
  const {cfg,mon,pid,health,cwd,projectPath,select,tick,bridge}=monitored(t);
  mon.log('ready');
  const target=join(cwd,'other.json');
  storeState(target).write({pid,at:tick(100),index:1});
  symlinkSync(target,projectPath);
  assert(!mon.consumeProject());rmSync(projectPath,{force:true});
  linkSync(target,projectPath);assert(!mon.consumeProject());
  assert(existsSync(target));
  storeState(projectPath).write({pid,at:tick(100),index:1});chmodSync(projectPath,0o666);
  assert(!mon.consumeProject());
  writeFileSync(projectPath,' '.repeat(513)+JSON.stringify({pid,at:tick(100),index:1}));
  assert(!mon.consumeProject());
  writeFileSync(projectPath,'{');assert(!mon.consumeProject());
  assert.equal(health().projectRequestAt,0);
  const alias=join(cwd,'alias');
  symlinkSync(cwd,alias);
  cfg.projects.push(...[alias,target,join(cwd,'missing'),'relative'].map(cwd=>({name:'invalid',cwd})));
  for(const index of [-1,1.2,'1',null,2,3,4,5,6]){
    const at=tick(100);
    assert(!select(index,at));
    assert.equal(health().projectRequestAt,at);
    assert.equal(health().projectRequestOK,false);
  }
  cfg.store.write=()=>{throw Error('disk full')};
  assert(!select(1,tick(100)));
  assert.equal(bridge.project.cwd,cwd);
  assert.equal(cfg.store.read().current,cwd);
  assert.equal(health().projectIndex,0);
  assert.equal(health().lastEvent,'ready');
});

test('project selections do not overtake queued messages, session lookup or an in-flight turn',async t=>{
  const {cfg,msg,mon,pid,health,cwd,projectPath,select,tick,bridge}=monitored(t);
  mon.log('ready');
  const list=Promise.withResolvers(),run=Promise.withResolvers();
  cfg.agent.list=()=>list.promise;
  cfg.agent.run=()=>run.promise;
  const pending=msg('/会话');
  assert(!select(1,tick(100)));
  await Promise.resolve();
  assert.equal(bridge.activity,'idle');
  assert(!select(1,tick(100)));
  assert.equal(health().projectRequestOK,false);
  list.resolve([{cwd,id:'first',title:'local'}]);await pending;
  assert.equal(bridge.menu.cwd,cwd);
  await msg('work');
  const busy=tick(100);
  assert(!select(1,busy));assert.equal(health().projectRequestAt,busy);
  const during=tick(100);
  storeState(projectPath).write({pid,at:during,index:1});
  tick(100);
  run.resolve({threadId:'one',text:'done'});await bridge.job;
  assert.equal(health().activity,'idle');
  assert(!mon.consumeProject());
  assert.equal(health().projectRequestAt,during);
  assert.equal(health().projectRequestOK,false);
  assert(!select(1,during));
  assert.equal(bridge.project.cwd,cwd);
  assert(select(1,tick(100)));
  await msg('/测试审批');assert(!select(0,tick(100)));
  await msg('/停止');await bridge.job;
  assert.equal(health().projectIndex,1);
  await bridge.close();
  assert(!select(0,tick(100)));
});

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
  assert.equal(initial.engine,'codex');
  assert.equal(statSync(healthPath).mode&0o777,0o600);
  mon.log('ready');
  tick(15000);mon.update();
  assert(health().updatedAt>initial.updatedAt);
  assert.equal(health().connection,'online');
  await msg('/切换 2');
  assert.equal(health().project,'测试');
  await msg('privatemessage');await bridge.job;
  const result=health();
  assert.deepEqual(Object.keys(result).sort(),['updatedAt','pid','connection','activity','engine','project','projectIndex','projectRequestAt','projectRequestOK','lastEvent','lastError','lastMessageAt','lastResultAt'].sort());
  assert(result.lastMessageAt>0&&result.lastResultAt>=result.lastMessageAt);
  assert.equal(result.activity,'idle');
  for(const event of ['panel_sent','panel_updated','panel_failed','panel_update_failed']){
    mon.log(event);assert.equal(health().lastEvent,event);
    assert.equal(health().lastResultAt,result.lastResultAt);
    assert.equal(health().lastError,'');
  }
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
  cfg.agent.run=async()=>{calls++;throw Object.assign(Error('所选会话被占用，请发 /新建。'),{code:'writer_busy'})};
  await msg('查看项目');await bridge.job;
  assert.equal(calls,1);assert.equal(bridge.id,'123-456');
  assert.equal(health().lastError,'writer_busy');
  assert.match(messages.at(-1),/新建/);
  await msg('/新建'); assert.equal(health().lastError,'');assert(!bridge.id);
});
test('menu cancellation enforces PID, freshness and monotonic one-use requests',async t=>{
  const {cfg,msg,bridge,health,tick,stop}=monitored(t);
  let accepted;
  cfg.agent.run=async x=>{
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
  cfg.agent.run=async x=>{await x.onProgress('tool progress');return task.promise};
  await msg('普通任务');
  t.mock.timers.tick(4999);
  assert.deepEqual(messages,[]);
  task.resolve({text:'完成',threadId:'one'});
  await bridge.job;
  t.mock.timers.tick(10000);
  assert.deepEqual(messages,['完成']);
});

test('a slow Feishu answer without panels never gets a canned progress message',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {cfg,msg,bridge,messages}=fixture(t);
  const task=Promise.withResolvers();
  cfg.agent.run=()=>task.promise;
  await msg('慢任务');
  t.mock.timers.tick(35000);
  assert.deepEqual(messages,[]);
  task.resolve({text:'完成',threadId:'one'});
  await bridge.job;
  assert.deepEqual(messages,['完成']);
});

test('early approval keeps the complete command without a progress bubble',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {cfg,msg,bridge,messages,cwd}=fixture(t,{progressDelay:25});
  const approved=Promise.withResolvers();
  let approval;
  bridge.ask=(chatId,detail)=>{approval={chatId,detail};return approved.promise};
  cfg.agent.run=async x=>{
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

test('silent turns preserve approval, completion and a later error',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {cfg,msg,bridge,messages}=fixture(t,{progressDelay:20});
  const triggered=Promise.withResolvers();
  bridge.ask=async()=>{messages.push('approval');return true};
  cfg.agent.run=async x=>{
    await triggered.promise;
    const yes=await x.onApproval({kind:'command',cwd:x.cwd,command:'pwd'});
    return {text:yes?'完成':'拒绝',threadId:'one'};
  };
  await msg('等待审批');
  t.mock.timers.tick(20);triggered.resolve();await bridge.job;
  assert.deepEqual(messages,['approval','完成']);
  cfg.agent.run=async()=>{throw Error('Codex failed')};
  await msg('模拟错误');await bridge.job;
  t.mock.timers.tick(10000);
  assert.deepEqual(messages.slice(2),['Codex failed']);
});

test('stop prevents a later progress message even while the child is winding down',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {cfg,msg,bridge,messages}=fixture(t,{progressDelay:25});
  const task=Promise.withResolvers();
  cfg.agent.run=async x=>{await task.promise;x.signal.throwIfAborted()};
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
  cfg.agent.run=async x=>{granted=await x.onApproval({kind:'command',cwd,command:'echo **example**'});return {text:'done',threadId:'id'}};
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

test('legacy settings and explicit bindings instantiate only the selected local agent',async()=>{
  const paths={codex:'/tools/codex',agy:'/tools/agy'};
  for(const [cfg,name,bin] of [
    [paths,'codex',paths.codex],
    [{bindings:{feishu:'codex'},codex:paths.codex},'codex',paths.codex],
    [{bindings:{feishu:'antigravity'},agy:paths.agy},'antigravity',paths.agy],
  ]){
    const {engine,agent}=await bindAgent(cfg,'feishu');
    assert.equal(engine,name);
    assert.equal(agent.bin,bin);
    assert.equal(agent.constructor.name,name==='codex'?'Codex':'Antigravity');
    await agent.close();
  }
  for(const bindings of [null,{},[],{feishu:null},{feishu:''},{feishu:'unknown'},{feishu:['codex']}]){
    await assert.rejects(bindAgent({...paths,bindings},'feishu'),/invalid_binding/);
  }
  await assert.rejects(bindAgent(paths,'unknown'),/unsupported_channel/);
  for(const agy of [undefined,'','agy','./agy','/tools/agy\n']){
    await assert.rejects(bindAgent({...paths,agy,bindings:{feishu:'antigravity'}},'feishu'),/invalid_agent_path/);
  }
});

test('switching engines preserves distinct project threads, shared dedup and no inherited menu',async t=>{
  const {cfg,cwd,bridge,msg,calls,messages}=fixture(t);
  await msg('/会话');await msg('/继续 1');
  await msg('执行一次',{messageId:'om_single'});await bridge.job;
  await msg('/会话');
  await bridge.close();
  assert.deepEqual(cfg.store.read().threads,{[cwd]:'123-456'});
  const agent={
    ...cfg.agent,
    async list(dir){return [{id:'agy-only',title:'已有 CLI 对话',cwd:dir}]},
    async run(x){calls.push(x);return {text:'好',threadId:x.threadId||'agy-new'}},
  };
  const next={...cfg,agent,engine:'antigravity'};
  const agy=new Bridge(next);
  await agy.receive({senderId:'ou_me',senderType:'user',chatType:'p2p',rawContentType:'text',
    content:'执行一次',createTime:Date.now(),chatId:'oc_me',messageId:'om_single'});
  assert.equal(calls.length,1);
  const route=text=>agy.route(text,'oc_me');
  await route('/继续 1');
  assert.match(messages.at(-1),/请先发/);
  assert.equal(agy.id,undefined);
  await route('新任务');await agy.job;
  assert.equal(calls.at(-1).threadId,undefined);
  await route('后续');await agy.job;
  assert.equal(calls.at(-1).threadId,'agy-new');
  await route('/会话');assert.match(messages.at(-1),/Antigravity CLI/);
  await route('/继续 1');assert.equal(agy.id,'agy-only');
  await route('/切换 2');assert.equal(agy.id,undefined);
  await route('另一个项目');await agy.job;
  assert.equal(calls.at(-1).cwd,cfg.projects[1].cwd);
  await route('/切换 1');assert.equal(agy.id,'agy-only');
  await agy.close();
  const restored=new Bridge(cfg);
  assert.equal(restored.id,'123-456');
  await restored.route('/新建','oc_me');await restored.close();
  const reopened=new Bridge(next);
  assert.equal(reopened.id,'agy-only');
  assert.deepEqual(cfg.store.read().threads,{});
  await reopened.route('/新建','oc_me');assert.equal(reopened.id,undefined);
  await reopened.route('/切换 2','oc_me');assert.equal(reopened.id,'agy-new');
  await reopened.close();
});

test('status identifies the active route without leaking setup or conversation data',async t=>{
  const {cwd,msg,messages,bridge,calls}=fixture(t,{engine:'antigravity'});
  const mon=monitor(cwd);
  const health=()=>JSON.parse(readFileSync(join(cwd,'health.json'),'utf8'));
  mon.log('starting');assert(!Object.hasOwn(health(),'engine'));
  mon.bind(bridge);mon.log('ready');assert.equal(health().engine,'antigravity');
  for(const text of ['/帮助','/状态']){
    await msg(text);
    assert.match(messages.at(-1),/AgentLink · 飞书 → Antigravity/);
    assert.doesNotMatch(messages.at(-1),/Codex/);
  }
  await msg('AIza'+'x'.repeat(35));
  assert.equal(calls.length,0);
  assert.match(messages.at(-1),/未交给 Antigravity/);
  assert.doesNotMatch(messages.join(''),/AIza/);
});

test('Antigravity edit and command cards show all details and resolve only once',async t=>{
  const {cfg,msg,bridge,cards,updates,cwd}=fixture(t,{engine:'antigravity'});
  const decisions=[];
  for(const [kind,command,decision] of [
    ['edit','page.txt\n-first\n+second','approve'],
    ['command','echo ignored','deny'],
  ]){
    cfg.agent.run=async x=>{
      decisions.push(await x.onApproval({kind,cwd,command}));
      return {text:'完成',threadId:'thread'};
    };
    await msg('审批');
    const card=cards.at(-1);
    assert.match(card.header.title.content,kind==='edit'?/文件修改审批/:/命令审批/);
    const detail=card.elements[0].text;
    assert.equal(detail.tag,'plain_text');
    assert(detail.content.startsWith('Antigravity ')&&detail.content.includes(cwd)&&detail.content.endsWith(command));
    const event=clickCard(card,{decision,messageId:'om_card_'+cards.length});
    assert(bridge.receive(event));assert(!bridge.receive(event));
    await bridge.job;
    assert.match(updates.at(-1).card.header.title.content,decision==='approve'?/已批准一次/:/已拒绝/);
  }
  assert.deepEqual(decisions,[true,false]);
});

test('unsupported, ambiguous or unsafe agent actions cannot produce approvals',async t=>{
  const {cfg,msg,bridge,cards,cwd,messages}=fixture(t,{engine:'antigravity'});
  const commands=[
    null,{}, {kind:'other',cwd,command:'pwd'}, {kind:'edit',cwd,command:''},
    {kind:'command',cwd:'relative',command:'pwd'}, {kind:'command',cwd:cwd+'\nspoof',command:'pwd'},
    {kind:'edit',cwd,command:'x'.repeat(1800)}, {kind:'edit',cwd,command:'foo\u2067bar'},
    {kind:'edit',cwd,command:'{"refresh_token":"private"}'}, {kind:'command',cwd,command:'cat .gemini/oauth_creds.json'},
  ];
  const decisions=[];
  cfg.agent.run=async x=>{
    for(const action of commands)decisions.push(await x.onApproval(action));
    return {text:'完成',threadId:'one'};
  };
  await msg('不符合要求的操作');await bridge.job;
  assert.deepEqual(decisions,commands.map(()=>false));
  assert.equal(cards.length,0);
  assert.doesNotMatch(messages.join(''),/private|spoof|\.gemini/);
});

test('failed Antigravity turn never replays or replaces an existing session',async t=>{
  const {cfg,msg,bridge,messages}=fixture(t,{engine:'antigravity'});
  let count=0;
  cfg.agent.run=async()=>{count++;throw Error('Antigravity 需要登录。')};
  await msg('/会话');await msg('/继续 1');const selected=bridge.id;
  await msg('需登录');await bridge.job;
  assert.equal(count,1);assert.equal(bridge.id,selected);
  assert.equal(messages.at(-1),'Antigravity 需要登录。');
});

function wechatFixture(t,options={}){
  const owner='tester@im.wechat',botId='assistant@im.bot',boundAt=Date.now()-60000;
  const f=fixture(t,{channel:'wechat',owner,botId,boundAt,...options});
  let seq=0;
  const envelope=(text,patch={})=>({senderId:owner,chatId:owner,createTime:Date.now(),messageId:String(++seq),text,...patch});
  return {...f,envelope,msg:(text,patch)=>f.bridge.receive(envelope(text,patch))};
}

test('WeChat accepts only owner DM after binding, requires a file approval and never sends cards',async t=>{
  const {cfg,msg,messages,files,cards,calls,bridge,cwd}=wechatFixture(t);
  for(const patch of [
    {senderId:'someone@im.wechat'}, {chatId:'someone@im.wechat'}, {createTime:cfg.boundAt-1},
    {createTime:Date.now()+40000},{messageId:''},{messageId:42},{text:null},{kind:'approval'},
  ])await msg('untrusted',patch);
  assert.equal(calls.length+messages.length,0);
  await msg('/状态',{messageId:'3001'});await msg('/状态',{messageId:'3001'});
  assert.equal(messages.length,1);assert.match(messages[0],/AgentLink · 微信 → Codex/);
  await msg('/帮助');
  assert.match(messages.at(-1),/文字审批/);assert.doesNotMatch(messages.at(-1),/飞书|卡片/);
  await msg('/文件 test.pdf');assert.match(messages.at(-1),/请指定项目内现有/);
  assert.equal(bridge.activity,'idle');
  writeFileSync(join(cwd,'test.pdf'),'fixture');
  await msg('/文件 test.pdf');
  assert.equal(bridge.activity,'approval');
  assert.match(messages.at(-1),/文件发送审批.*test\.pdf/s);
  assert.equal(files.length,0);
  await msg('拒绝 '+bridge.pending.code);
  await bridge.job;
  assert.equal(bridge.activity,'idle');
  assert.equal(files.length+cards.length+calls.length,0);
});

test('WeChat demo text decisions are private, time limited and consumed only once',async t=>{
  const {msg,bridge,messages,cards,calls,cfg,updates}=wechatFixture(t);
  for(const [word,expected] of [['批准',/已批准一次/],['拒绝',/已拒绝/]]){
    await msg('/测试审批');assert.equal(bridge.activity,'approval');
    const code=bridge.pending.code;
    assert(messages.at(-1).includes('批准 '+code)&&messages.at(-1).includes('拒绝 '+code));
    assert(!JSON.stringify(cfg.store.read()).includes('"'+code+'"'));
    const text=word+' '+code;
    await msg(text,{senderId:'somebody@im.wechat'});await msg(text,{chatId:'someone@im.wechat'});
    await msg(text,{createTime:Date.now()-40000});await msg('批准 0');
    assert.equal(bridge.pending.code,code);
    await msg(text);await bridge.job;
    assert.equal(bridge.activity,'idle');assert.match(messages.at(-1),expected);
    await msg(text);assert.match(messages.at(-1),/过期/);
  }
  assert.equal(calls.length+cards.length+updates.length,0);
  await msg('/测试审批');const replay='批准 '+bridge.pending.code;
  await msg('/停止');await bridge.job;await msg(replay);
  assert.match(messages.at(-1),/过期/);
});

test('WeChat quoted decisions bind only to the matching original receipt, once',async t=>{
  const {cfg,msg,messages,bridge,calls,cwd}=wechatFixture(t);
  const first='18446744073709551615',second='18446744073709551614';
  const ids=[first,second];
  cfg.lark.send=async text=>{
    messages.push(text);
    if(text.includes('等待确认'))return {messageId:ids.shift()};
  };
  const quote=(replyToId,patch={})=>({kind:'quotedApproval',replyToId,...patch});
  await msg('/测试审批');
  assert.match(messages.at(-1),/引用本条回复「批准」或「拒绝」/);
  const p=bridge.pending;
  await msg('批准');
  await msg('批准',quote(first,{chatId:'other@im.wechat'}));
  await msg('批准',quote(first,{senderId:'other@im.wechat'}));
  await msg('批准',quote(first,{createTime:p.started-40000}));
  await msg('批准',quote(first,{createTime:p.until+1}));
  await msg('批准',quote(second));
  await msg('批准',quote(''));
  await msg('批准 '+p.code,quote(first));
  await msg('/新建',quote(first));
  assert.equal(bridge.pending,p);
  await msg('批准',quote(first,{messageId:'approve-once'}));await bridge.job;
  assert.match(messages.at(-1),/已批准一次/);
  await msg('/测试审批');const next=bridge.pending;
  await msg('批准',quote(first));
  await msg('批准',quote(second,{messageId:'approve-once'}));
  assert.equal(bridge.pending,next);
  await msg('拒绝',quote(second));await bridge.job;
  assert.match(messages.at(-1),/已拒绝/);
  await msg('批准',quote(second));assert.match(messages.at(-1),/已过期/);
  assert.equal(calls.length,0);
  const state=readFileSync(join(cwd,'state.json'),'utf8');
  for(const key of [first,second,p.code,next.code])assert(!state.includes(key));
});

test('quoted decisions require a delivered, valid WeChat receipt or a direct one-time code',async t=>{
  const {msg,bridge,cfg,messages,cwd}=wechatFixture(t);
  const ack=Promise.withResolvers();
  cfg.lark.send=async s=>{messages.push(s);if(s.includes('等待确认'))return ack.promise};
  const accepted=[];
  cfg.agent.run=async x=>{
    accepted.push(await x.onApproval({kind:'command',command:'echo example',cwd}));
    return {threadId:'one',text:'done'};
  };
  await msg('demo');
  const p=bridge.pending;
  await msg('批准',{kind:'quotedApproval',replyToId:'100'});
  assert(!p.delivered);
  ack.resolve({});await wait(1);
  for(const v of [undefined,'',0,'100','18446744073709551616']){
    await msg('批准',{kind:'quotedApproval',replyToId:v});
    assert.match(messages.at(-1),/审批仍在等待.*直接复制末尾以「批准」开头的整行发送/);
    assert.equal(bridge.pending,p);
  }
  await msg('批准 '+p.code);await bridge.job;
  assert.deepEqual(accepted,[true]);
  assert.equal(messages.filter(x=>x==='done').length,1);
});

test('WeChat Antigravity approval never succeeds on timeout, stop or undelivered text',async t=>{
  const {msg,bridge,cfg,messages,cards,cwd}=wechatFixture(t,{engine:'antigravity',timeout:50});
  const answers=[];
  cfg.agent.run=async x=>{
    answers.push(await x.onApproval({kind:'edit',command:'file.txt\n- old\n+ new',cwd}));
    x.signal.throwIfAborted();
    return {threadId:'agy-1',text:'done'};
  };
  await msg('edit the file');
  assert.match(messages.at(-1),/文件修改审批.*Antigravity.*file\.txt\n- old\n\+ new/s);
  await msg('批准 '+bridge.pending.code);await bridge.job;
  await msg('wait');const pending='批准 '+bridge.pending.code;
  await bridge.job;await msg(pending);assert.match(messages.at(-1),/过期/);
  await msg('interrupt');await msg('/停止');await bridge.job;
  const block=Promise.withResolvers();
  const send=cfg.lark.send;cfg.lark.send=s=>s.includes('等待确认')?block.promise:send(s);
  await msg('delivery failure');await msg('批准 '+bridge.pending.code);
  assert(bridge.pending);
  block.reject(Error('not delivered'));await bridge.job;
  assert.deepEqual(answers,[true,false,false,false]);
  assert.equal(cards.length,0);
});

test('WeChat session selections survive restart but not engine changes or re-binding',async t=>{
  const {msg,bridge,cfg,cwd,envelope}=wechatFixture(t);
  await msg('/会话');await msg('/继续 1');await bridge.close();
  assert.equal(cfg.store.read().channelThreads.wechat.codex[cwd],'123-456');
  const agy=new Bridge({...cfg,engine:'antigravity'});
  assert.equal(agy.id,undefined);await agy.receive(envelope('hello'));await agy.job;await agy.close();
  const back=new Bridge(cfg);
  assert.equal(back.id,'123-456');await back.close();
  const state=JSON.stringify(cfg.store.read());
  assert.doesNotMatch(state,/@im|hello|批准/);
  const next=new Bridge({...cfg,boundAt:cfg.boundAt+10});
  assert.equal(next.id,undefined);assert.deepEqual(next.s.seen,[]);await next.close();
});

test('WeChat drops tasks that expired while waiting for a prior command',async t=>{
  const {bridge,cfg,calls,messages}=wechatFixture(t);
  await bridge.route('expired',cfg.owner,Date.now()-180001);
  assert.equal(calls.length+messages.length,0);
});

test('a verified Codex fork is bound before prompting, survives restart and uses one reply',async t=>{
  const {msg,cfg,bridge,messages,cwd}=monitored(t,wechatFixture(t));
  await msg('/会话');await msg('/继续 1');
  let requests=0;
  cfg.agent.run=async x=>{
    assert.equal(x.threadId,'123-456');requests++;
    await x.onFork('new-branch');
    assert.equal(new Bridge(cfg).id,'new-branch');
    return {threadId:'new-branch',text:'done',forked:true};
  };
  await msg('only once');await bridge.job;
  assert.equal(requests,1);
  assert.equal(messages.at(-1),'done');
  assert.match(readFileSync(join(cwd,'service.log'),'utf8'),/thread_forked.*turn_completed.*result_delivered/s);
  assert.equal(new Bridge(cfg).id,'new-branch');
  await msg('/状态');
  assert.match(messages.at(-1),/WechatCodex/);
});

test('a slow WeChat fork reports retries on demand without a canned progress bubble',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {cfg,msg,bridge,health,messages,select,cwd}=monitored(t,wechatFixture(t));
  const task=Promise.withResolvers();
  let active;
  cfg.agent.run=async x=>{active=x;await x.onFork('fork');return task.promise};
  await msg('greeting');
  t.mock.timers.tick(45000);
  active.onRetry();active.onRetry();
  assert.equal(health().activity,'retrying');
  assert.equal(health().lastEvent,'codex_retry');
  assert.equal(select(1),false);
  assert.deepEqual(messages,[]);
  await msg('/状态');assert.match(messages.at(-1),/Codex 正在重连/);
  await msg('/结果');assert.match(messages.at(-1),/还有任务/);
  active.onProgress('private diagnostic');
  assert.equal(health().activity,'running');
  task.resolve({threadId:'fork',text:'Hi there!'});await bridge.job;
  active.onRetry();
  assert.equal(health().activity,'idle');
  assert.equal(messages.at(-1),'Hi there!');
  assert.equal(messages.length,3);
  assert.doesNotMatch(messages.join(''),/占用|分支|private diagnostic/);
  assert.equal(readFileSync(join(cwd,'service.log'),'utf8').match(/codex_retry/g).length,1);
});

test('retrying turns can be stopped and never expose stale results',async t=>{
  const {cfg,msg,bridge,health,messages,stop,tick}=monitored(t,wechatFixture(t));
  await msg('first');await bridge.job;
  cfg.agent.run=async x=>{
    x.onRetry();
    await once(x.signal,'abort');x.signal.throwIfAborted();
  };
  await msg('another');
  assert.equal(health().activity,'retrying');
  assert.ok(stop(tick(100)));await bridge.job;
  assert.equal(health().activity,'idle');
  await msg('/结果');assert.match(messages.at(-1),/没有可取回/);
});

test('an unacknowledged final send is not a failed task and only explicit recall resends the answer',async t=>{
  const {cfg,msg,bridge,messages,cwd,health}=monitored(t,wechatFixture(t));
  let runs=0,attempts=0;
  cfg.agent.run=async()=>{runs++;return {threadId:'one',text:'original reply<oai-mem-citation>metadata</oai-mem-citation>'}};
  cfg.lark.send=async text=>{if(++attempts===1)throw Error('lost receipt');messages.push(text)};
  await msg('one');await bridge.job;
  assert.equal(attempts,1);assert.equal(health().lastError,'send_error');
  assert.doesNotMatch(readFileSync(join(cwd,'service.log'),'utf8'),/turn_error|result_delivered/);
  await msg('/结果',{senderId:'other@im.wechat'});assert.equal(attempts,1);
  await msg('/结果');
  assert.equal(health().lastEvent,'result_recalled');
  assert.equal(health().lastError,'');
  assert.deepEqual(messages,['original reply']);assert.equal(runs,1);
  for(const name of ['state.json','health.json','service.log'])
    assert.doesNotMatch(readFileSync(join(cwd,name),'utf8'),/original reply|metadata/);
  const restarted=new Bridge(cfg);
  await restarted.route('/结果',cfg.owner);
  assert.match(messages.at(-1),/没有可取回/);
});

test('recall expires and is cleared across chat, workspace and binding changes',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const make of [fixture,wechatFixture]){
    const {cfg,msg,messages,bridge}=make(t,{engine:'antigravity'});
    cfg.agent.run=async()=>({threadId:'one',text:'sensitive password=hidden'});
    await msg('one');await bridge.job;
    if(make===fixture){
      await msg('/结果',{chatId:'oc_other'});assert.match(messages.at(-1),/没有可取回/);
    }
    await msg('/结果');assert.match(messages.at(-1),/凭据/);
    assert.doesNotMatch(messages.join(''),/hidden/);
    t.mock.timers.tick(30*60*1000);
    await msg('/结果');assert.match(messages.at(-1),/没有可取回/);
    await msg('next');await bridge.job;
    assert.ok(bridge.selectProject(1));assert.ok(bridge.selectProject(0));
    await msg('/结果');assert.match(messages.at(-1),/没有可取回/);
    await msg('again');await bridge.job;await msg('/新建');
    await msg('/结果');assert.match(messages.at(-1),/没有可取回/);
  }
});

test('Antigravity manual fork changes only the current channel group, with no prompt',async t=>{
  for(const create of [fixture,wechatFixture]){
    const {cfg,cwd,bridge,msg,messages,calls}=create(t,{engine:'antigravity'});
    const group=create===fixture?'FeishuAntigravity':'WechatAntigravity';
    await msg('/状态');assert.ok(messages.at(-1).includes(group));
    const rows=[{id:'original',title:'chosen',cwd},{id:'external',title:'outside',cwd}];
    cfg.agent.list=async()=>rows;
    await msg('/分区');assert.doesNotMatch(messages.at(-1),/outside/);
    await msg('/会话');await msg('/继续 1');
    cfg.agent.fork=async()=>{throw Error('secret information')};
    await msg('/分支');assert.equal(bridge.id,'original');
    assert.doesNotMatch(messages.at(-1),/secret information/);
    cfg.agent.fork=async(dir,source)=>{
      assert.equal(dir,cwd);assert.equal(source,'original');
      rows.push({id:'branch',title:'copy',cwd});
      return 'branch';
    };
    await msg('/分支');
    assert.equal(new Bridge(cfg).id,'branch');
    await msg('/分区');
    assert.match(messages.at(-1),/chosen/);assert.match(messages.at(-1),/copy/);
    assert.doesNotMatch(messages.at(-1),/outside/);
    await msg('/继续 1');assert.equal(bridge.id,'original');
    assert.equal(calls.length,0);
  }
});

test('app diagnostics distinguish channel, entitlement, permission and later task errors without private text',async t=>{
 const {mon,health,cfg,bridge,msg,cwd,messages}=monitored(t);
 mon.log('ready');
 const sample='private-raw-error';
 cfg.agent.run=async()=>{throw Object.assign(Error(sample),{code:'codex_not_enabled'})};
 await msg('test');await bridge.job;
 const at=health().lastAgentErrorAt;
 assert.ok(at>0);
 mon.log('reply_sent');mon.log('owner_message');mon.update();
 assert.equal(health().lastAgentError,'codex_not_enabled');
 assert.equal(health().lastAgentErrorAt,at);
 assert.equal(health().connection,'online');
 cfg.agent.run=async()=>{throw Error(sample)};
 await msg('second');await bridge.job;
 assert.equal(health().lastAgentError,undefined);
 assert.equal(health().lastError,'turn_error');
 cfg.agent.run=async input=>{
   input.onPermissionIssue('codex_permission_unsupported');
   input.onPermissionIssue(sample);
   return {threadId:'demo',text:'已结束'};
 };
 await msg('test approval');await bridge.job;
 assert.equal(health().lastAgentError,'codex_permission_unsupported');
 cfg.agent.run=async()=>({threadId:'demo',text:'ok'});
 await msg('healthy');await bridge.job;
 assert.equal(health().lastAgentError,undefined);
 assert.equal(health().lastAgentErrorAt,undefined);
 mon.log('file_changed');mon.log('reply_sent');
 assert.equal(health().lastAgentError,'file_changed');
 mon.log('file_sent');
 assert.equal(health().lastAgentError,undefined);
 assert.ok(!JSON.stringify([health(),messages,readFileSync(join(cwd,'service.log'),'utf8')]).includes(sample));
});
test('a turn-scoped Codex read is labelled on the approval and on the completed card',async t=>{
 const {bridge,msg,cards,updates,cfg}=fixture(t);
 cfg.agent.run=async x=>{
   assert.equal(await x.onApproval({kind:'read',scope:'turn',command:'文件 test.pdf',external:true,cwd:x.cwd}),true);
   return {threadId:'demo',text:'ok'};
 };
 await msg('test');
 const body=JSON.stringify(cards.at(-1));
 assert.match(body,/仅本轮允许/);
 assert.match(body,/工作区外/);
 assert.ok(!body.includes('批准一次'));
 await msg('批准 '+bridge.pending.code);await bridge.job;
 assert.match(JSON.stringify(updates.at(-1)),/已允许本轮读取/);
});
