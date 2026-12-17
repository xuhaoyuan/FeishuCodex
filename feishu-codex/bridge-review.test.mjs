import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,statSync,realpathSync,writeFileSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Bridge,storeState} from './bridge.mjs';
import {monitor} from './main.mjs';
import {setTimeout as sleep} from 'node:timers/promises';

function fixture(t){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'agentlink-review-')));
  const prefPath=join(root,'codex-review.json'),reviewStore=storeState(prefPath);
  const owner='local@im.wechat',botId='app@im.bot',boundAt=Date.now()-5000;
  let n=0;
  t.after(()=>rmSync(root,{force:true,recursive:true}));
  const create=(options={})=>{
    const sent=[],calls=[],mon=monitor(root);
    const bridge=new Bridge({channel:'wechat',engine:'codex',owner,botId,boundAt,reviewStore,
      projects:[{name:'A',cwd:root},{name:'B',cwd:realpathSync('.')}],store:storeState(join(root,'state.json')),
      transport:{async send(text){sent.push(text);return {messageId:'888'}}},
      agent:{run:async r=>{calls.push(r);return {threadId:'test',text:'目标已完成'}},async close(){}},
      log:mon.log,changed:mon.update,...options});
    mon.bind(bridge);
    const send=(text,attrs={})=>bridge.receive({senderId:owner,chatId:owner,createTime:Date.now(),
        messageId:String(++n),text,...attrs});
    const health=()=>JSON.parse(readFileSync(join(root,'health.json'),'utf8'));
    const events=()=>readFileSync(join(root,'service.log'),'utf8');
    return {bridge,sent,calls,send,health,events};
  };
  return {root,create,prefPath,reviewStore,boundAt};
}

test('the active owner can persist a scoped preference, verify it and turn it off',async t=>{
  const h=fixture(t);
  const first=h.create();
  assert.equal(first.health().codexAutoReview,false);
  await first.send('/自动审批 开启',{senderId:'other@im.wechat'});
  await first.send('/自动审批 开启',{chatId:'elsewhere'});
  await first.send('/自动审批 开启',{kind:'quotedApproval',replyToId:'777'});
  await first.send('/自动审批 开启',{createTime:Date.now()-200000});
  await first.send('/自动审批 好');
  assert.equal(h.reviewStore.read(),null);
  await first.send('/自动审批 开启');
  assert.equal(first.health().codexAutoReview,true);
  assert.equal(statSync(h.prefPath).mode&0o777,0o600);
  assert.deepEqual(h.reviewStore.read(),{scope:first.bridge.s.scope,enabled:true});
  await first.send('/切换 2');
  await first.send('/新建');
  await first.bridge.close();
  const second=h.create();
  assert.equal(second.health().codexAutoReview,true);
  await second.send('/状态');
  assert.match(second.sent.at(-1),/自动审批已开启/);
  await second.send('运行测试');
  await second.bridge.job;
  assert.equal(second.calls[0].autoReview,true);
  assert.equal(second.calls[0].cwd,realpathSync('.'));
  await second.send('/自动审批 关闭');
  assert.equal(h.reviewStore.read().enabled,false);
  await second.bridge.close();
  const third=h.create();
  await third.send('查看');
  await third.bridge.job;
  assert.equal(third.calls[0].autoReview,false);
  assert.equal(third.health().codexAutoReview,false);
  await third.bridge.close();
});

test('different binding, engine and channel never inherit the preference',async t=>{
  const h=fixture(t);
  const first=h.create();
  await first.send('/自动审批 开启');
  await first.bridge.close();
  for(const other of [{boundAt:h.boundAt+1},{owner:'different@im.wechat'},{botId:'other@im.bot'},
      {engine:'antigravity'},{channel:'feishu',owner:'ou_me'}]){
    const x=h.create(other);
    assert.equal(x.bridge.autoReview,false);
    if(other.engine||other.channel)assert.equal(x.health().codexAutoReview,undefined);
    await x.bridge.close();
  }
});

test('WeChat Antigravity prefers Auto by default, reports the negotiated mode and keeps opt-out across restarts',async t=>{
  const h=fixture(t),reviewStore=storeState(join(h.root,'antigravity-review.json'));
  const create=options=>h.create({engine:'antigravity',reviewStore,...options});
  const first=create({agent:{async run(a){
    assert.equal(a.autoReview,true);
    a.onReview(a.text==='supported'?'active':'manual');
    return {threadId:'demo',text:'ok'};
  },async close(){}}});
  assert.equal(first.health().antigravityReview,'preferred');
  assert.equal(first.health().codexAutoReview,undefined);
  await first.send('/帮助');
  assert.match(first.sent.at(-1),/自动审批/);
  await first.send('/自动审批 关闭',{senderId:'other@im.wechat'});
  await first.send('/自动审批 关闭',{kind:'quotedApproval',replyToId:'777'});
  assert.equal(reviewStore.read(),null);
  await first.send('unsupported');
  await first.bridge.job;
  assert.equal(first.health().antigravityReview,'fallback');
  await first.send('/自动审批');
  assert.match(first.sent.at(-1),/Antigravity.*Auto 不可用/);
  await first.send('supported');
  await first.bridge.job;
  assert.equal(first.health().antigravityReview,'active');
  await first.send('/状态');
  assert.match(first.sent.at(-1),/最近一轮使用 Auto/);
  await first.send('/自动审批 关闭');
  assert.equal(first.health().antigravityReview,'manual');
  await first.bridge.close();
  const next=create();
  await next.send('/切换 2');
  await next.send('hello');
  await next.bridge.job;
  assert.equal(next.calls[0].autoReview,false);
  await next.send('/自动审批 开启');
  assert.equal(next.health().antigravityReview,'preferred');
  assert.equal(h.reviewStore.read(),null);
  await next.bridge.close();
  for(const [opts,expected] of [[{},true],[{boundAt:h.boundAt+1},false],[{engine:'codex'},false]]){
    const x=create(opts);
    assert.equal(x.bridge.autoReview,expected);
    await x.bridge.close();
  }
});

test('only a missing Antigravity preference selects Auto by default, invalid data falls back to manual',async t=>{
  const h=fixture(t),path=join(h.root,'antigravity-review.json'),reviewStore=storeState(path);
  for(const value of ['null','{','{}','{"enabled":true}',undefined]){
    if(value===undefined){
      rmSync(path);symlinkSync(join(h.root,'missing'),path);
    }else writeFileSync(path,value);
    const x=h.create({engine:'antigravity',reviewStore});
    assert.equal(x.health().antigravityReview,'manual');
    assert.match(x.events(),/review_unreadable/);
    await x.bridge.close();
  }
});

test('corrupt or unreadable review preference stays manual, failed save cannot enable it',async t=>{
  const h=fixture(t);
  const scope=h.create().bridge.s.scope;
  for(const value of [null,{enabled:true},{scope,enabled:'true'},{scope,enabled:1}]){
    h.reviewStore.write(value);
    const x=h.create();
    assert.equal(x.bridge.autoReview,false);
    await x.bridge.close();
  }
  const fail=()=>{throw Error('private test error')};
  const x=h.create({reviewStore:{read:fail,write:fail}});
  await x.send('/自动审批 开启');
  assert.match(x.sent.at(-1),/未能保存/);
  assert.equal(x.bridge.autoReview,false);
  assert.doesNotMatch(x.events(),/private test error/);
  await x.bridge.close();
});

test('a server command still awaits the owner even when automatic review is active',async t=>{
  const h=fixture(t);
  let answer;
  const x=h.create({agent:{async run(a){
    assert.equal(a.autoReview,true);
    a.onReview('active');
    answer=await a.onApproval({kind:'command',command:'echo offline',cwd:h.root,reason:'模拟人工确认'});
    return {threadId:'test',text:'结束'};
  },async close(){}}});
  await x.send('/自动审批 开启');
  await x.send('测试');
  await sleep(10);
  assert.equal(x.bridge.pending.delivered,true);
  assert.match(x.sent.at(-1),/模拟人工确认/);
  assert.doesNotMatch(x.events(),/模拟人工确认|echo offline/);
  assert.equal(answer,undefined);
  await x.send('/自动审批 关闭');
  assert.match(x.sent.at(-1),/审批方式未变/);
  await x.send('批准');
  assert.equal(answer,undefined);
  await x.send('拒绝',{kind:'quotedApproval',replyToId:'888'});
  await x.bridge.job;
  assert.equal(answer,false);
  assert.equal(x.bridge.autoReview,true);
  assert.match(x.events(),/approval_denied/);
  await x.send('/测试审批');
  await sleep(5);
  assert.equal(x.bridge.pending.demo,true);
  await x.send('拒绝 '+x.bridge.pending.code);
  assert.equal(await x.bridge.job,false);
  await x.bridge.close();
});

for(const status of ['approved','denied','timedOut','aborted']){
  test('native review '+status+' never causes bridge self-approval or command replay',async t=>{
    const h=fixture(t);
    let attempts=0;
    const x=h.create({agent:{async run(a){
      attempts++;
      a.onReview('active');a.onReview(status);a.onReview(status);
      a.onReview('arbitrary event with sensitive data');
      if(status==='aborted')throw Error('interrupted');
      return {threadId:'test',text:'任务说明'};
    },async close(){}}});
    await x.send('/自动审批 开启');
    await x.send('开始');
    await x.bridge.job;
    assert.equal(attempts,1);
    assert.ok(!x.bridge.pending);
    assert.equal(x.sent.length,2);
    if(status==='approved')assert.equal(x.sent.at(-1),'任务说明');
    else assert.equal(x.sent.at(-1).match(/自动审核/g)?.length,1);
    assert.doesNotMatch(x.events(),/approval_granted|sensitive data/);
    assert.ok(!x.events().includes(x.bridge.s.scope));
    await x.bridge.close();
  });
}
