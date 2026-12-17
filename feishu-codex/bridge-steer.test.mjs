import test from 'node:test';
import {AsyncLocalStorage} from 'node:async_hooks';
import assert from 'node:assert/strict';
import {realpathSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {setTimeout as sleep} from 'node:timers/promises';
import {Bridge} from './bridge.mjs';

const replyContext = new AsyncLocalStorage();
const dirs = ['.', './vendor/'].map(path => realpathSync(fileURLToPath(new URL(path, import.meta.url))));
async function until(check, message) {
  const end = Date.now() + 3000;
  while (!check()) {
    if (Date.now() >= end) assert.fail(message);
    await sleep(5);
  }
}

// Tests control both the instant a turn becomes steerable and when its answer arrives.
// No Codex process, credentials, persistent state or network transports are involved.
function harness(t, channel, steer = async () => 'accepted') {
  assert.ok(['wechat','feishu'].includes(channel));
  const wx = channel === 'wechat';
  const owner = wx ? 'test@im.wechat' : 'ou_owner';
  const chatId = wx ? owner : 'oc_dm';
  const projects = (wx ? dirs : [...dirs].reverse()).map((cwd, i) => ({name:'P'+i,cwd}));
  const turns = [], steered = [], replies = [], events = [];
  let nextId = 0, state;
  const agent = {
    run(args) {
      const {signal, onSteerReady} = args;
      return new Promise((resolve,reject) => {
        const finish = (error) => {
          onSteerReady?.(null);
          if (error) reject(error);
          else resolve({threadId:channel+'-thread', text:'done'});
        };
        turns.push({
          ...args,
          context: replyContext.getStore(),
          ready: () => onSteerReady(async text => {
            steered.push(text);
            return steer(text);
          }),
          finish,
        });
        signal.addEventListener('abort', () => finish(signal.reason), {once:true});
      });
    },
    async close() {},
  };
  const transport = {
    async send(text) { replies.push(text); return {messageId:'555'}; },
    async card() { return {chatId, messageId:'om_card'}; },
    async updateCard() {},
  };
  const bridge = new Bridge({
    channel, owner, projects, botId:'test@im.bot', boundAt:1,
    store:{read:()=>state, write:s=>{state=structuredClone(s)}},
    engine:'codex', agent, transport, log:e=>events.push(e),
  });
  t.after(async () => {
    await bridge.close();
    assert.ok(!events.includes('route_error'), 'unexpected routing error');
  });
  function send(text, override={}) {
    const messageId = (wx ? '' : 'om_') + (++nextId);
    const fields = wx ? {text} : {content:text,chatType:'p2p',senderType:'user',rawContentType:'text'};
    return bridge.receive({senderId:owner, chatId, messageId, createTime:Date.now(), ...fields, ...override});
  }
  async function start() {
    await send('先做初步分析');
    await until(()=>turns.length===1, 'missing initial turn');
    return turns[0];
  }
  async function done() {
    await until(()=>bridge.activity==='idle','did not finish');
    await bridge.job;
    assert.equal(bridge.activity, 'idle');
  }
  return {bridge, turns, steered, replies, events, send, start, done, state:()=>state};
}

const messages = h => h.steered.join('\n').split(/\n+/).filter(Boolean);

for (const channel of ['wechat','feishu']) {
  test(channel+' routes startup and live messages in order without replay or persistence', async t => {
    const h = harness(t, channel), turn = await h.start();
    const messageId = channel === 'wechat' ? '1001' : 'om_dup';
    await h.send('改用表格', {messageId});
    await h.send('改用表格', {messageId});
    await h.send('只看今天');
    assert.equal(h.turns.length,1);
    assert.deepEqual(h.steered,[]);
    turn.ready();
    await until(()=>messages(h).includes('只看今天'), 'startup messages lost');
    await Promise.all([h.send('按时间排序'), h.send('另外列出问题')]);
    await until(()=>messages(h).includes('另外列出问题'), 'live messages lost');
    turn.finish();
    await h.done();
    assert.deepEqual(messages(h), ['改用表格','只看今天','按时间排序','另外列出问题']);
    assert.equal(h.turns.length,1);
    assert.doesNotMatch(JSON.stringify(h.state()), /改用表格|只看今天|按时间排序|另外列出问题/);
  });

  test(channel+' keeps commands, approval attempts, secrets and other chats out of the model', async t => {
    const h = harness(t, channel), turn = await h.start();
    turn.ready();
    await h.send('/状态');
    assert.ok(h.replies.length);
    for (const text of ['/切换 2','/新建','/继续 1','/测试审批','/文件 test.pdf','/unknown',
      '批准','批准 deadbeef','拒绝 invalid','/approve deadbeef','api_key=offline_test','a'.repeat(16001)]) {
      await h.send(text);
    }
    await h.send('other chat',{chatId:'oc_elsewhere'});
    await h.send('other owner',{senderId:'ou_elsewhere'});
    await h.send('expired',{createTime:Date.now()-181000});
    if (channel==='wechat') await h.send('批准',{kind:'quotedApproval',replyToId:'123'});
    assert.equal(h.bridge.project.cwd,turn.cwd);
    assert.equal(h.bridge.selectProject(1),false);
    await h.send('只保留第一项');
    await until(()=>messages(h).includes('只保留第一项'), 'valid message blocked');
    turn.finish();
    await h.done();
    assert.deepEqual(messages(h),['只保留第一项']);
    assert.equal(h.turns.length,1);
  });

  test(channel+' accepts only explicit matching approval decisions', async t => {
    const h = harness(t, channel), turn = await h.start();
    turn.ready();
    const decision = turn.onApproval({kind:'command',command:'echo example',cwd:turn.cwd});
    await until(()=>h.bridge.pending?.delivered, 'missing pending approval');
    const request = h.bridge.pending;
    const wrong = request.code==='00000000'?'11111111':'00000000';
    await h.send('批准 '+wrong);
    await h.send('批准');
    await h.send('补充一句');
    if (channel==='wechat') await h.send('批准',{kind:'quotedApproval',replyToId:'111'});
    assert.equal(h.bridge.pending,request);
    assert.ok(!h.events.includes('approval_granted'));
    await h.send('拒绝 '+request.code);
    assert.equal(await decision,false);
    await h.send('/停止');
    await h.done();
    assert.ok(messages(h).every(text=>text==='补充一句'));
    assert.equal(h.turns.length,1);
  });
}

test('defer resumes after successful turn in same thread and directory, once', async t => {
  const h = harness(t, 'wechat', async ()=>'defer'), turn = await h.start();
  turn.ready();
  await h.send('另做一张图');
  await until(()=>h.steered.length===1, 'missing steer attempt');
  assert.equal(h.turns.length,1);
  turn.finish();
  await until(()=>h.turns.length===2, 'deferred turn not started');
  const follow = h.turns[1];
  assert.equal(follow.text,'另做一张图');
  assert.equal(follow.threadId,'wechat-thread');
  assert.equal(follow.cwd,turn.cwd);
  follow.ready();
  follow.finish();
  await h.done();
  assert.equal(h.turns.length,2);
  assert.equal(h.steered.length,1);
});

test('uncertain steer receipt is never submitted again', async t => {
  const h = harness(t, 'wechat', async ()=>'unknown'), turn = await h.start();
  turn.ready();
  await h.send('只执行一次');
  await until(()=>h.steered.length===1, 'missing steer attempt');
  turn.finish();
  await h.done();
  assert.equal(h.turns.length,1);
  assert.deepEqual(h.steered,['只执行一次']);
});

test('/停止 cancels deferred messages and prevents leakage to a subsequent job', async t => {
  const h = harness(t, 'wechat', async ()=>'defer'), turn = await h.start();
  turn.ready();
  await h.send('取消这个补充');
  await until(()=>h.steered.length===1, 'missing steer attempt');
  await h.send('/停止');
  await h.done();
  assert.ok(turn.signal.aborted);
  assert.equal(h.turns.length,1);
  await h.send('新问题');
  await until(()=>h.turns.length===2, 'new job not started');
  const next = h.turns[1];
  assert.equal(next.text,'新问题');
  next.ready();
  next.finish();
  await h.done();
  assert.equal(h.turns.length,2);
  assert.deepEqual(h.steered,['取消这个补充']);
});

test('two active channels deliver follow-ups only to their own conversation', async t => {
  const wx=harness(t,'wechat'), fs=harness(t,'feishu');
  const [a,b] = await Promise.all([wx.start(),fs.start()]);
  assert.notEqual(a.cwd,b.cwd);
  a.ready();
  b.ready();
  await Promise.all([wx.send('微信补充'),fs.send('飞书补充')]);
  await until(()=>wx.steered.length && fs.steered.length, 'missing concurrent steer');
  a.finish();
  b.finish();
  await Promise.all([wx.done(),fs.done()]);
  assert.deepEqual(wx.steered,['微信补充']);
  assert.deepEqual(fs.steered,['飞书补充']);
  assert.equal(wx.bridge.id,'wechat-thread');
  assert.equal(fs.bridge.id,'feishu-thread');
});

test('deferred input is not executed against a failed turn or another thread', async t => {
  const h = harness(t, 'wechat', async ()=>'defer'), turn = await h.start();
  turn.ready();
  await h.send('在完成后继续处理');
  await until(()=>h.steered.length===1, 'missing steer attempt');
  turn.finish(new Error('simulated connection failure'));
  await h.done();
  assert.equal(h.turns.length,1);
  assert.equal(h.bridge.id,undefined);
});

test('a pending steer cannot block stop or resurrect queued work on a late reply', async t => {
  let complete;
  const waitForReceipt = new Promise(resolve=>{complete=resolve});
  const h = harness(t, 'wechat', ()=>waitForReceipt), turn = await h.start();
  turn.ready();
  const first = h.send('回包未到');
  await until(()=>h.steered.length===1, 'missing steer attempt');
  const other = h.send('紧接的补充');
  const stop = h.send('/停止');
  try {
    await until(()=>turn.signal.aborted,'waiting on steer prevented stop');
  } finally {
    complete('defer');
  }
  await Promise.all([first,other,stop]);
  await h.done();
  assert.deepEqual(h.steered,['回包未到']);
  assert.equal(h.turns.length,1);
});

test('deferred WeChat follow-ups keep the latest reply context when batched', async t => {
  const h = harness(t, 'wechat', async ()=>'defer');
  const turn = await replyContext.run('initial', h.start);
  assert.equal(turn.context,'initial');
  turn.ready();
  await replyContext.run('second',()=>h.send('先看表格'));
  await until(()=>h.steered.length===1, 'missing steer attempt');
  await replyContext.run('third',()=>h.send('再看图片'));
  turn.finish();
  await until(()=>h.turns.length===2, 'missing follow-up');
  const follow = h.turns[1];
  assert.deepEqual(follow.text.split(/\n+/),['先看表格','再看图片']);
  assert.equal(follow.context,'third');
  follow.finish();
  await h.done();
  assert.equal(h.turns.length,2);
});

test('in-flight accepted input is not replayed if the turn finishes before its receipt', async t => {
  let complete;
  const receipt = new Promise(resolve=>{complete=resolve});
  const h = harness(t, 'feishu', ()=>receipt);
  const turn = await h.start();
  turn.ready();
  const sent = h.send('只做一次');
  await until(()=>h.steered.length===1, 'missing steer attempt');
  turn.finish();
  try {
    await until(()=>h.events.includes('turn_completed'), 'turn did not finish');
  } finally {
    complete('accepted');
  }
  await sent;
  await h.done();
  assert.deepEqual(h.steered,['只做一次']);
  assert.equal(h.turns.length,1);
});

test('a full queue explicitly refuses the excess and stop drops the remaining inputs', async t=>{
  const h=harness(t,'wechat'), first=await h.start();
  for(let i=0;i<33;i++)await h.send('message '+i);
  assert.equal(h.events.filter(e=>e==='followup_received').length,32);
  assert.ok(h.replies.some(r=>r.includes('已满')));
  await h.send('/停止');
  await h.done();
  assert.equal(first.signal.aborted,true);
  assert.equal(h.turns.length,1);
  assert.deepEqual(h.steered,[]);
});
test('incomplete credential pair is not combined into model input', async t=>{
  const h=harness(t,'feishu'), first=await h.start();
  await h.send('api_key=');
  await h.send('fictional_secret_test');
  first.ready();
  await until(()=>h.steered.length===1,'expected the first fragment');
  first.finish();
  await h.done();
  assert.equal(h.steered.length,1);
  assert.equal(h.turns.length,1);
  assert.ok(!h.steered[0].includes('fictional_secret_test'));
});
test('a late follow-up received during final delivery runs on the saved thread', async t=>{
  const h=harness(t,'wechat'), first=await h.start();
  let release;
  const waiting=new Promise(resolve=>{release=resolve});
  const send=h.bridge.transport.send;
  h.bridge.transport.send=async text=>{
    if(text==='done'&&h.turns.length===1) await waiting;
    return send(text);
  };
  first.ready();
  first.finish();
  await until(()=>h.events.includes('turn_completed'),'missing completion');
  await h.send('补充一条');
  release();
  await until(()=>h.turns.length===2,'late input was lost');
  assert.equal(h.turns[1].threadId,'wechat-thread');
  assert.equal(h.turns[1].text,'补充一条');
  h.turns[1].finish();
  await h.done();
});
