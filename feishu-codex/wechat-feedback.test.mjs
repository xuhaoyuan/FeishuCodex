import {test} from 'node:test';
import assert from 'node:assert/strict';
import {realpathSync} from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';
import {Bridge} from './bridge.mjs';
import {WeChat} from './wechat.mjs';

const id='18446744073709551614';
const owner='person@im.wechat',botId='wx@im.bot',cwd=realpathSync('.');
const config={ret:0,typing_ticket:'private-test-ticket'};
const reply=data=>new Response(typeof data==='string'?data:JSON.stringify(data));
const deferred=()=>{
  let resolve,reject;
  const promise=new Promise((yes,no)=>{resolve=yes;reject=no});
  return {promise,resolve,reject};
};
async function until(check,timeout=1200) {
  const end=Date.now()+timeout;
  while (!check()) {
    if (Date.now()>end) assert.fail('Wait timed out: '+String(check));
    await sleep(4);
  }
}

// Synthetic HTTP responses exercise the real wire parser, AsyncLocalStorage and router.
// No credentials, network, live services or filesystem writes are used.
async function harness(t,{engine='codex',configure=()=>config,typing=()=>'',receipt='{"message_id":'+id+'}',progressDelay=5,
  feedbackOptions={settle:10,spacing:30},respond,progressOptions}={}) {
  const boundAt=Date.now()-2000;
  const events=[],states=[],calls=[],answers=[],tasks=[],polls=[];
  const log=x=>events.push(x);
  const store={read:()=>null,write:x=>states.push(JSON.stringify(x))};
  const agent={
    run(args){
      const d=deferred();
      tasks.push({...args,finish:(text='完成')=>d.resolve({threadId:'local',text}),fail:d.reject});
      args.signal.addEventListener('abort',()=>d.reject(args.signal.reason),{once:true});
      return d.promise;
    },
    async close(){},
  };
  const transport=new WeChat({owner,botId,boundAt,store,log,baseURL:'https://ilinkai.weixin.qq.com',
    token:'fake-only',fetchImpl:async(url,{body,signal})=>{
      const method=url.split('/').at(-1);
      if(method==='getupdates'){
        const wait=deferred();
        polls.push(wait);
        const abort=()=>wait.reject(signal.reason);
        signal.addEventListener('abort',abort,{once:true});
        try{return reply(await wait.promise)}
        finally{signal.removeEventListener('abort',abort)}
      }
      const payload=JSON.parse(body);
      calls.push({method,...payload});
      if(method==='getconfig')return reply(await configure(payload));
      if(method==='sendtyping')return reply(await typing(payload));
      if(method==='sendmessage'){
        const item=payload.msg.item_list[0];
        if(item.type===1)answers.push(item.text_item.text);
        if(respond)return respond(payload.msg,signal);
        return reply(receipt);
      }
      throw Error('unexpected method');
    }});
  const bridge=new Bridge({owner,botId,boundAt,projects:[{name:'unit',cwd}],agent,transport,
    store,channel:'wechat',engine,log,progressDelay,feedbackOptions,progressOptions});
  await transport.start(m=>bridge.receive(m),()=>events.push('fatal'));
  t.after(async()=>{
    await bridge.close();
    await transport.close();
    if(bridge.job)await bridge.job;
    assert.ok(!events.includes('fatal'));
    assert.ok(!events.includes('route_error'));
    assert.doesNotMatch([...events,...states].join('\n'),/private-test-ticket|ctx-test|fake-only|示例命令|\[\[AL:/);
    assert.doesNotMatch(answers.join('\n'),/\[\[AL:/);
  });
  let n=0;
  async function send(text,ref,extra={}) {
    await until(()=>polls.length);
    const sequence=String(++n);
    const raw={from_user_id:owner,to_user_id:botId,message_type:1,message_state:2,
      message_id:sequence,create_time_ms:Date.now(),context_token:'ctx-test-'+sequence,
      item_list:[{type:1,text_item:{text},ref_msg:ref}],...extra};
    // Model a raw uint64, not a number rounded by JS before the parser sees it.
    polls.shift().resolve(JSON.stringify({msgs:[raw],get_updates_buf:'page'+sequence})
      .replace('"svr_id":"'+id+'"','"svr_id":'+id));
    await until(()=>polls.length);
    await bridge.chain;
  }
  const statuses=()=>calls.filter(x=>x.method==='sendtyping').map(x=>x.status);
  return {bridge,transport,events,states,calls,answers,tasks,send,statuses};
}

function cue(task,action){
  const prefix=task.wechatFeedback.instructions.match(/\[\[AL:[a-f0-9]{8}:/)?.[0];
  assert.ok(prefix);
  return prefix+action+']]';
}
function choose(task,action,text=''){
  task.wechatFeedback.commentary(cue(task,action)+(text?' '+text:''));
}
function note(task,text){choose(task,'Note',text)}
test('WeChat refreshes native typing at five seconds without generating canned updates',async t=>{
  const h=await harness(t);
  await h.send('请执行');
  choose(h.tasks[0],'Typing');
  await until(()=>h.statuses().length===1);
  const [cfg,start]=h.calls;
  assert.equal(cfg.method,'getconfig');
  assert.equal(cfg.ilink_user_id,owner);
  assert.equal(cfg.context_token,'ctx-test-1');
  assert.equal(start.ilink_user_id,owner);
  assert.equal(start.typing_ticket,config.typing_ticket);
  assert.equal(start.context_token,undefined);
  assert.equal(start.base_info.bot_agent,'AgentLink/1.12.0');
  const before=Date.now();
  await until(()=>h.statuses().length===2,6500);
  assert.ok(Date.now()-before>=4500);
  assert.equal(h.calls.filter(x=>x.method==='getconfig').length,1);
  assert.deepEqual(h.answers,[]);
  h.tasks[0].finish();
  await h.bridge.job;
  await until(()=>h.statuses().length===3);
  assert.deepEqual(h.statuses(),[1,1,2]);
  assert.deepEqual(h.answers,['完成']);
});

test('command approval pauses typing, resolves only the exact server ID and resumes',async t=>{
  const h=await harness(t);
  await h.send('任务');
  choose(h.tasks[0],'Typing');
  await until(()=>h.statuses().length===1);
  const approval=h.tasks[0].onApproval({command:'示例命令',kind:'command',cwd});
  await until(()=>h.bridge.pending?.delivered&&h.statuses().length===2);
  assert.deepEqual(h.statuses(),[1,2]);
  const p=h.bridge.pending;
  assert.equal(p.messageId,id);
  await h.send('批准');
  assert.match(h.answers.at(-1),/没有附带引用信息/);
  assert.ok(!h.answers.at(-1).includes(p.code));
  await h.send('批准',{svr_id:'18446744073709551613'});
  assert.match(h.answers.at(-1),/不是当前审批/);
  await h.send('批准',{title:h.answers[0],message_item:{type:1,text_item:{text:h.answers[0]}}});
  await h.send('批准',{svr_id:id,message_item:{type:1,msg_id:'123'}});
  await h.send('批准',{svr_id:id,message_item:{type:0,image_item:{}}});
  await h.send('批准',{svr_id:id},{from_user_id:'stranger@im.wechat'});
  await h.send('批准',{svr_id:id},{group_id:'group'});
  await h.send('批准',{svr_id:id},{create_time_ms:Date.now()-200000});
  assert.equal(h.bridge.pending,p);
  assert.equal(h.events.filter(x=>x==='wechat_quote_invalid').length,3);
  assert.ok(h.events.includes('wechat_quote_missing'));
  assert.ok(h.events.includes('wechat_quote_mismatch'));
  assert.deepEqual(h.statuses(),[1,2]);
  await h.send('批准',{svr_id:id});
  assert.equal(await approval,true);
  await until(()=>h.statuses().length===3);
  assert.deepEqual(h.statuses(),[1,2,1]);
  await h.send('批准',{svr_id:id});
  assert.match(h.answers.at(-1),/已结束/);
  assert.equal(h.events.filter(x=>x==='approval_granted').length,1);
  assert.equal(h.events.filter(x=>x==='wechat_quote_matched').length,1);
  assert.ok(![...h.states,...h.events].join(' ').includes(p.code));
  h.tasks[0].finish();
  await h.bridge.job;
  await until(()=>h.statuses().length===4);
  assert.deepEqual(h.statuses(),[1,2,1,2]);
  assert.equal(h.tasks.length,1);
});

test('a quoted placeholder requires the exact server ID, a nested text ID also works',async t=>{
  const h=await harness(t);
  await h.send('/测试审批');
  await until(()=>h.bridge.pending?.delivered);
  await h.send('批准',{message_item:{type:0,msg_id:'123'}});
  await h.send('批准',{message_item:{type:0,msg_id:id,is_completed:false}});
  await h.send('批准',{message_item:{type:0,msg_id:id,text_item:{text:'fake'}}});
  assert.ok(h.bridge.pending);
  await h.send('拒绝',{svr_id:id,message_item:{type:0}});
  assert.equal(await h.bridge.job,false);
  assert.ok(h.events.includes('test_declined'));
  await h.send('/测试审批');
  await until(()=>h.bridge.pending?.delivered);
  await h.send('批准',{message_item:{type:1,msg_id:id}});
  assert.equal(await h.bridge.job,true);
  assert.ok(h.events.includes('test_approved'));
  assert.deepEqual(h.tasks,[]);
  assert.deepEqual(h.statuses(),[]);
});

test('old clients may provide only message_item.msg_id under a type zero placeholder',async t=>{
  const h=await harness(t);
  await h.send('/测试审批');
  await until(()=>h.bridge.pending?.delivered);
  await h.send('批准',{message_item:{type:0,is_completed:true,msg_id:id,
    create_time_ms:Date.now(),button_item_list:[],at_bot_username_list:[]}});
  assert.equal(await h.bridge.job,true);
  assert.ok(h.events.includes('wechat_quote_matched'));
  assert.deepEqual(h.tasks,[]);
});

test('receipt without message_id requires the one-time code, never a bare word',async t=>{
  const h=await harness(t,{receipt:{ret:0}});
  await h.send('/测试审批');
  await until(()=>h.bridge.pending?.delivered);
  const p=h.bridge.pending;
  await h.send('批准',{svr_id:id});
  assert.match(h.answers.at(-1),/没有返回/);
  assert.ok(h.events.includes('wechat_approval_no_receipt'));
  assert.ok(h.events.includes('wechat_quote_no_receipt'));
  await h.send('拒绝');
  assert.equal(h.bridge.pending,p);
  await h.send('批准 '+p.code);
  assert.equal(await h.bridge.job,true);
  await h.send('批准 '+p.code);
  assert.equal(h.events.filter(x=>x==='test_approved').length,1);
  assert.equal(h.tasks.length,0);
});

for(const [kind,opts] of [
  ['missing ticket',{configure:()=>({ret:0})}],
  ['rejected ticket',{configure:()=>({...config,ret:-14})}],
  ['typing not supported',{typing:()=>({ret:1})}],
  ['offline typing',{typing:()=>{throw Error('no typing')}}],
]){
  test(kind+' does not block the answer or trigger a progress message',async t=>{
    const h=await harness(t,opts);
    await h.send('任务');
    choose(h.tasks[0],'Typing');
    await until(()=>h.events.includes('wechat_typing_unavailable'));
    await sleep(20);
    assert.deepEqual(h.answers,[]);
    h.tasks[0].finish();
    await h.bridge.job;
    assert.deepEqual(h.answers,['完成']);
    assert.equal(h.bridge.activity,'idle');
  });
}

test('a late getconfig response cannot start typing after /停止',async t=>{
  const wait=deferred();
  const h=await harness(t,{configure:()=>wait.promise});
  await h.send('任务');
  choose(h.tasks[0],'Typing');
  await until(()=>h.calls.length>0);
  await h.send('/停止');
  await h.bridge.job;
  wait.resolve(config);
  await sleep(10);
  assert.deepEqual(h.statuses(),[]);
  assert.ok(h.answers.some(x=>x.includes('中断')));
});

test('a slow typing response never delays real output or races a newer turn',async t=>{
  const wait=deferred();
  const h=await harness(t,{typing:()=>wait.promise});
  await h.send('交代任务');
  choose(h.tasks[0],'Typing');
  await until(()=>h.statuses().length===1);
  h.tasks[0].finish();
  await until(()=>h.answers.length===1);
  await h.bridge.job;
  await h.send('下一条');
  choose(h.tasks[1],'Typing');
  assert.deepEqual(h.statuses(),[1]);
  wait.resolve({});
  await until(()=>h.statuses().length===3);
  assert.deepEqual(h.statuses(),[1,2,1]);
  h.tasks[1].fail(Error('failed'));
  await h.bridge.job;
  await until(()=>h.statuses().length===4);
  assert.deepEqual(h.statuses(),[1,2,1,2]);
});

test('shutdown cancels native typing once, even during an active task',async t=>{
  const h=await harness(t);
  await h.send('任务');
  choose(h.tasks[0],'Typing');
  await until(()=>h.statuses().length===1);
  await Promise.all([h.transport.close(),h.bridge.close()]);
  assert.deepEqual(h.statuses(),[1,2]);
});

test('Feishu remains quiet without panels and never requests native WeChat typing',async t=>{
  const messages=[],turn=deferred();
  const b=new Bridge({owner:'ou_me',channel:'feishu',projects:[{name:'unit',cwd}],engine:'codex',
    transport:{startTyping(){assert.fail('unexpected WeChat typing')},async send(s){messages.push(s)}},
    store:{read:()=>null,write:()=>{}},agent:{run:()=>turn.promise,async close(){}},progressDelay:5});
  t.after(()=>b.close());
  await b.route('hello','oc_dm');
  await sleep(25);
  assert.deepEqual(messages,[]);
  turn.resolve({text:'完成',threadId:'demo'});
  await b.job;
  assert.deepEqual(messages,['完成']);
});

test('a retry still explains the delay without sending the ordinary progress bubble',async t=>{
  const h=await harness(t,{progressDelay:100});
  await h.send('任务');
  h.tasks[0].onRetry();
  await until(()=>h.answers.length>0);
  assert.match(h.answers[0],/正在重连/);
  h.tasks[0].onProgress();
  h.tasks[0].finish();
  await h.bridge.job;
  assert.equal(h.answers.length,2);
  assert.equal(h.answers[1],'完成');
});

test('stopping during a pending approval does not restart the typing loop',async t=>{
  const h=await harness(t);
  await h.send('任务');
  choose(h.tasks[0],'Typing');
  await until(()=>h.statuses().length===1);
  const approval=h.tasks[0].onApproval({command:'示例命令',kind:'command',cwd});
  await until(()=>h.bridge.pending?.delivered&&h.statuses().length===2);
  await h.send('/停止');
  assert.equal(await approval,false);
  await h.bridge.job;
  await h.send('批准',{svr_id:id});
  assert.match(h.answers.at(-1),/已结束/);
  assert.deepEqual(h.statuses(),[1,2]);
  assert.equal(h.events.includes('approval_granted'),false);
});

test('public feedback uses ordinary text even after native progress receives an empty response',async t=>{
  const h=await harness(t,{progressOptions:{delay:5},respond:msg=>
    reply(msg.item_list[0].type===1?{message_id:'501'}:'')});
  await h.send('再试一下进度功能');
  const task=h.tasks[0];
  choose(task,'Progress');
  task.onTool({id:'tool',name:'测试',phase:'start'});
  await until(()=>h.events.includes('progress_unavailable'));
  const first='我会先跑一组测试，再核对微信的回执。';
  note(task,first);
  await until(()=>h.events.includes('feedback_sent'));
  assert.deepEqual(h.answers,[first]);
  assert.equal(h.bridge.activity,'running');
  assert.equal(h.events.includes('result_delivered'),false);
  task.onTool({id:'tool',name:'测试',phase:'end',status:'completed'});
  note(task,first);
  const finding='测试都跑完了，进度接口这次没有返回内容。';
  note(task,finding);
  await until(()=>h.answers.length===2);
  task.finish();
  await h.bridge.job;
  assert.deepEqual(h.answers,[first,finding,'完成']);
  const packets=h.calls.filter(x=>x.method==='sendmessage').map(x=>x.msg);
  assert.deepEqual(packets.map(x=>x.item_list[0].type),[11,1,1,1]);
  assert.ok(packets.every(x=>x.to_user_id===owner&&x.context_token==='ctx-test-1'));
  assert.ok(packets[0].run_id&&packets[0].run_id===packets[3].run_id);
  assert.equal(packets[1].run_id,undefined);
  assert.equal(packets[2].run_id,undefined);
  assert.equal(h.events.filter(x=>x==='result_delivered').length,1);
  await h.send('/结果');
  assert.equal(h.answers.at(-1),'完成');
  assert.doesNotMatch(h.states.join(''),/先跑一组测试|进度接口/);
});

test('task-specific notes use the original reply scope, not a later status request',async t=>{
  const h=await harness(t);
  await h.send('检查构建');
  await h.send('/状态');
  note(h.tasks[0],'我先对比两份构建日志。');
  await until(()=>h.events.includes('feedback_sent'));
  const packets=h.calls.filter(x=>x.method==='sendmessage');
  assert.deepEqual(packets.map(x=>x.msg.context_token),['ctx-test-2','ctx-test-1']);
  h.tasks[0].finish();await h.bridge.job;
});

test('ordinary questions get only the answer and no stale note after turn completion',async t=>{
  const h=await harness(t,{feedbackOptions:{settle:60,spacing:10}});
  await h.send('现在几点');
  const task=h.tasks[0];
  note(task,'我先核对时区。');
  task.onAnswerReady();
  await sleep(75);
  note(task,'迟到的说明');
  task.finish();await h.bridge.job;
  await sleep(75);
  assert.deepEqual(h.answers,['完成']);
});

test('sensitive text, approval tokens and canned phrases never become chat updates',async t=>{
  const h=await harness(t);
  await h.send('核对日志');
  const task=h.tasks[0];
  for(const text of ['正在处理…','收到，正在执行','token=private-test-ticket',
    'auth_token=xyz','请回复批准 01234567','命令审批 · 等待确认','\u202e隐藏',
    '路径 /Users/test/account/data','<analysis>private</analysis>','甲'.repeat(801)]){
    note(task,text);
    await sleep(14);
  }
  assert.deepEqual(h.answers,[]);
  note(task,'这份日志有两条告警，我在对照发生时间。');
  await until(()=>h.events.includes('feedback_sent'));
  task.finish();await h.bridge.job;
  assert.deepEqual(h.answers,['这份日志有两条告警，我在对照发生时间。','完成']);
});

test('feedback setting is independent of native progress, including during a turn',async t=>{
  const h=await harness(t,{feedbackOptions:{settle:35,spacing:15}});
  await h.send('/进度 关闭');
  await h.send('整理截图');
  const task=h.tasks[0];
  assert.equal(task.onTool,undefined);
  note(task,'我会对比两张截图。');
  await h.send('/反馈 关闭');
  assert.equal(JSON.parse(h.states.at(-1)).taskFeedback,false);
  note(task,'不应发送的反馈');
  await sleep(60);
  assert.equal(h.answers.length,2);
  await h.send('/反馈 开启');
  note(task,'第二张截图多了一个按钮。');
  await until(()=>h.events.includes('feedback_sent'));
  assert.equal(h.answers.at(-1),'第二张截图多了一个按钮。');
  const state=JSON.parse(h.states.at(-1));
  assert.equal(state.taskFeedback,true);assert.equal(state.toolProgress,false);
  task.finish();await h.bridge.job;
});

test('approval pauses feedback and clears stale notes, then resumes with a fresh note',async t=>{
  const h=await harness(t,{feedbackOptions:{settle:35,spacing:15}});
  await h.send('查一下');
  const task=h.tasks[0];
  note(task,'我正在检查。');
  const pending=task.onApproval({command:'示例命令',kind:'command',cwd});
  await until(()=>h.bridge.pending?.delivered);
  note(task,'等待中');
  await sleep(50);
  assert.equal(h.answers.length,1);
  await h.send('拒绝',{svr_id:id});
  assert.equal(await pending,false);
  note(task,'这项操作没有获批，我会先核对现有记录。');
  await until(()=>h.events.includes('feedback_sent'));
  assert.match(h.answers.at(-1),/核对现有记录/);
  assert.ok(h.answers.every(a=>!['等待中','我正在检查。'].includes(a)));
  task.finish();await h.bridge.job;
});

test('stopping drops a queued note even during teardown',async t=>{
  const h=await harness(t,{feedbackOptions:{settle:80,spacing:10}});
  await h.send('分析');
  note(h.tasks[0],'待发送的说明');
  await h.send('/停止');
  await h.bridge.job;
  note(h.tasks[0],'不再发送');
  await sleep(100);
  assert.ok(!h.answers.some(a=>a.includes('待发送')||a.includes('不再发送')));
});

test('lost feedback receipt neither retries nor cancels the answer',async t=>{
  const h=await harness(t,{respond:msg=>reply(msg.item_list[0].text_item.text==='完成'?{ret:0}:'')});
  await h.send('查进展');
  const task=h.tasks[0];
  note(task,'我先核对回执。');
  await until(()=>h.events.includes('feedback_unavailable'));
  note(task,'我先核对回执。');
  await sleep(45);
  task.finish();await h.bridge.job;
  assert.deepEqual(h.answers,['我先核对回执。','完成']);
  assert.ok(h.events.includes('result_delivered'));
  assert.equal(h.events.includes('send_error'),false);
});

test('an in-flight note can be aborted without delaying the final answer',async t=>{
  let aborted=false;
  const h=await harness(t,{respond:(msg,signal)=>{
    if(msg.item_list[0].text_item.text==='完成')return reply({ret:0});
    return new Promise((resolve,reject)=>signal.addEventListener('abort',()=>{
      aborted=true;reject(signal.reason);
    },{once:true}));
  }});
  await h.send('检查');
  const task=h.tasks[0];
  note(task,'我正在对比这两次回执。');
  await until(()=>h.answers.length===1);
  task.finish();
  await until(()=>h.events.includes('result_delivered'),750);
  await h.bridge.job;
  assert.ok(aborted);
  assert.equal(h.answers.at(-1),'完成');
  assert.ok(!h.events.includes('feedback_unavailable'));
});

for(const engine of ['codex','antigravity']){
  test(engine+' stays quiet on a slow answer or a long tool unless the assistant explicitly opts in',async t=>{
    const h=await harness(t,{engine,progressOptions:{delay:5}});
    await h.send('帮我核对一组数据');
    const task=h.tasks[0];
    assert.equal(task.feishuFeedback,undefined);
    assert.match(task.wechatFeedback.instructions,/默认直接回答/);
    assert.doesNotMatch(task.wechatFeedback.instructions,/:(?:Get|OK|OnIt)\]\]/);
    task.wechatFeedback.commentary('我看一下。');
    task.onTool({id:'tool',name:'测试',phase:'start'});
    await sleep(30);
    task.onTool({id:'tool',name:'测试',phase:'end',status:'completed'});
    assert.deepEqual(h.calls,[]);
    task.finish();await h.bridge.job;
    assert.deepEqual(h.answers,['完成']);
    assert.equal(h.calls[0].msg.run_id,undefined);
  });

  test(engine+' can choose all three actions independently in the original message context',async t=>{
    const h=await harness(t,{engine,progressOptions:{delay:12}});
    await h.send('构建项目');
    const task=h.tasks[0],hints=task.wechatFeedback;
    await h.send('/状态');
    const lines=[cue(task,'Typing'),cue(task,'Progress'),cue(task,'Note')+' 编译已开始，之后会核对产物。'];
    if(engine==='antigravity'){
      const all=lines.join('\r\n')+'\r\n';
      for(const c of all)assert.equal(hints.chunk(c),'');
      assert.equal(hints.chunk('答复'),'答复');
    }else{
      hints.commentary(lines.join('\n'));
      hints.commentary(lines.join('\n'));
    }
    await until(()=>h.statuses().length&&h.events.includes('feedback_sent'));
    assert.equal(h.calls.find(c=>c.method==='getconfig').context_token,'ctx-test-1');
    assert.equal(h.answers[1],'编译已开始，之后会核对产物。');
    assert.equal(h.answers.length,2);
    task.onTool({id:'short',name:'测试',phase:'start'});
    task.onTool({id:'short',name:'测试',phase:'end'});
    await sleep(30);
    assert.equal(h.calls.filter(c=>c.msg?.item_list[0].type===11).length,0);
    task.onTool({id:'slow',name:'构建',phase:'start'});
    await until(()=>h.calls.some(c=>c.msg?.item_list[0].type===11));
    task.onTool({id:'slow',name:'构建',phase:'end',status:'completed'});
    task.finish();await h.bridge.job;
    await until(()=>h.statuses().length===2);
    assert.deepEqual(h.statuses(),[1,2]);
    const msgs=h.calls.filter(c=>c.msg).map(c=>c.msg);
    assert.deepEqual(msgs.map(m=>m.item_list[0].type),[1,1,11,12,1]);
    assert.deepEqual(msgs.map(m=>m.context_token),['ctx-test-2',...Array(4).fill('ctx-test-1')]);
    assert.equal(msgs[3].item_list[0].tool_call_result_item.status,'completed');
  });

  test(engine+' respects both opt-outs, old 开启 and new 自动 without creating an assistant task for commands',async t=>{
    const h=await harness(t,{engine});
    for(const command of ['/反馈','/进度','/反馈 关闭','/进度 关闭'])await h.send(command);
    assert.equal(h.tasks.length,0);
    assert.match(h.answers[0],/按需选择/);
    await h.send('第一轮');
    const quiet=h.tasks[0];
    assert.equal(quiet.wechatFeedback,undefined);
    assert.equal(quiet.onTool,undefined);
    quiet.finish();await h.bridge.job;
    await h.send('/反馈 自动');
    await h.send('第二轮');
    const notes=h.tasks[1];
    assert.match(notes.wechatFeedback.instructions,/:Note\]\]/);
    assert.doesNotMatch(notes.wechatFeedback.instructions,/:Typing\]\]|:Progress\]\]/);
    notes.finish();await h.bridge.job;
    await h.send('/反馈 关闭');
    await h.send('/进度 开启');
    await h.send('第三轮');
    const native=h.tasks[2];
    assert.doesNotMatch(native.wechatFeedback.instructions,/:Note\]\]/);
    assert.match(native.wechatFeedback.instructions,/:Typing\]\]/);
    assert.match(native.wechatFeedback.instructions,/:Progress\]\]/);
    native.finish();await h.bridge.job;
    await h.send('/进度 自动');
    await h.send('/反馈 开启');
    const state=JSON.parse(h.states.at(-1));
    assert.equal(state.taskFeedback,true);
    assert.equal(state.toolProgress,true);
    assert.equal(h.tasks.length,3);
  });
}

test('old, malformed, quoted or unsupported controls cannot act or turn into a public update',async t=>{
  const h=await harness(t,{progressOptions:{delay:4}});
  await h.send('第一轮');
  const old=h.tasks[0],stale=cue(old,'Typing');
  old.finish();await h.bridge.job;
  await h.send('解释一下 '+stale);
  const task=h.tasks[1],c=task.wechatFeedback.commentary;
  assert.notEqual(cue(task,'Typing'),stale);
  choose(old,'Typing');choose(old,'Progress');note(old,'旧进展');
  c(stale);c(cue(old,'Progress'));c(cue(old,'Note')+' 旧消息');
  c(cue(task,'Typing')+' 借用');c('引述 '+cue(task,'Typing'));
  c(cue(task,'Progress')+'\n第二行不是指令');
  c(cue(task,'Note')+' '+cue(task,'Typing'));
  c(cue(task,'approve'));c(cue(task,'Get'));
  task.onTool({id:'silent',phase:'start',name:'运行命令'});
  await sleep(40);
  task.finish(cue(task,'Typing')+'\n仅答复');await h.bridge.job;
  await h.send('/结果');
  assert.deepEqual(h.answers,['完成','仅答复','仅答复']);
  assert.ok(h.calls.every(c=>c.msg?.item_list[0].type===1));
});

test('turn completion and approval block unrequested typing, progress, and notes',async t=>{
  const h=await harness(t,{progressOptions:{delay:4}});
  await h.send('核对');
  const task=h.tasks[0];
  const pending=task.onApproval({kind:'command',command:'示例命令',cwd});
  await until(()=>h.bridge.pending?.delivered);
  choose(task,'Typing');choose(task,'Progress');choose(task,'approve');note(task,'等待审批');
  task.onTool({id:'during',phase:'start',name:'检查文件'});
  await sleep(30);
  assert.ok(h.bridge.pending);
  await h.send('拒绝',{svr_id:id});
  assert.equal(await pending,false);
  task.onTool({id:'after',phase:'start',name:'检查文件'});
  task.onAnswerReady();note(task,'不得转发');
  await sleep(30);
  task.finish();await h.bridge.job;
  assert.equal(h.answers.length,2);
  assert.ok(h.calls.every(c=>c.msg?.item_list[0].type===1));
});

test('disabling native feedback immediately stops typing and discards a pending long-step timer',async t=>{
  const h=await harness(t,{progressOptions:{delay:100}});
  await h.send('测试');
  const task=h.tasks[0];
  choose(task,'Typing');choose(task,'Progress');
  await until(()=>h.statuses().length===1);
  task.onTool({id:'changing',phase:'start',name:'测试'});
  await h.send('/进度 关闭');
  await sleep(130);
  assert.deepEqual(h.statuses(),[1,2]);
  assert.ok(!h.calls.some(c=>c.msg?.item_list[0].type===11));
  task.finish();await h.bridge.job;
});

test('retry pauses optional feedback and terminal notification cancels unsent progress before teardown',async t=>{
  const h=await harness(t,{progressOptions:{delay:60},progressDelay:1000});
  await h.send('检查');
  const task=h.tasks[0];
  choose(task,'Typing');choose(task,'Progress');
  await until(()=>h.statuses().length===1);
  task.onTool({id:'retry',phase:'start',name:'构建'});
  task.onRetry();
  await sleep(80);
  assert.deepEqual(h.statuses(),[1,2]);
  task.onProgress();
  await until(()=>h.statuses().length===3);
  task.onTool({id:'complete',phase:'start',name:'测试'});
  task.onAnswerReady();
  await sleep(80);
  assert.deepEqual(h.statuses(),[1,2,1,2]);
  assert.ok(!h.calls.some(c=>c.method==='sendmessage'));
  task.finish();await h.bridge.job;
  assert.deepEqual(h.answers,['完成']);
});
