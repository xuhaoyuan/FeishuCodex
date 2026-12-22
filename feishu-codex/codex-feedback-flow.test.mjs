import {test} from 'node:test';
import assert from 'node:assert/strict';
import {realpathSync} from 'node:fs';
import {setImmediate as drain} from 'node:timers/promises';
import {Bridge} from './bridge.mjs';

// Use real bridge routing and a fake clock. Only the CLI and transports are
// stand-ins. No accounts, credentials, prompts or workspace data are needed.
async function fixture(t,role,commands=[]){
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.now()});
  const wx=role!=='feishu',owner=wx?'local@im.wechat':'ou_local',chatId=wx?owner:'oc_local';
  const messages=[],stages=[],reactions=[],previews=[],events=[];
  const sent=text=>({chatId,messageId:'om_sent_'+messages.push(text)});
  const transport={
    panels:!wx,async send(text){return sent(text)},async feedback(text){return sent(text)},
    async reply(_,text){return sent(text)},async post(text){return sent(text)},
    startTyping(){reactions.push('start');return ()=>reactions.push('stop')},
    async react(_,emoji){reactions.push(emoji)},
    async progress(item){if(item.type===11)stages.push(item.tool_call_start_item.tool_name)},
    async card(card){stages.push(card.header.title.content);return {chatId,messageId:'om_card'}},
    async updateCard(){},async updateStream(_,text){previews.push(text)},
    async openStream(_,text){previews.push(text);return {chatId,messageId:'om_stream'}},
  };
  const answer=Promise.withResolvers();
  let input;
  const bridge=new Bridge({channel:wx?'wechat':'feishu',owner,botId:'local@im.bot',boundAt:Date.now()-1,
    engine:'codex',projects:[{name:'test',cwd:realpathSync('.')}],transport,log:e=>events.push(e),
    member:role==='member'?{scope:'test',engine:'codex',access:'private',since:Date.now()-1,check(){}}:undefined,
    store:{read(){},write(){}},agent:{run(args){input=args;return answer.promise},async close(){}}});
  const command=text=>bridge.route(text,chatId);
  async function finish(text='完成'){
    answer.resolve({text,threadId:'local'});
    await bridge.job;
  }
  t.after(async()=>{
    await finish();
    await bridge.close();
    assert.ok(!events.includes('turn_error')&&!events.includes('route_error'));
    assert.doesNotMatch(JSON.stringify([events,messages,stages,previews]),/\[\[AL:|被过滤/);
  });
  for(const text of commands)await command(text);
  messages.length=0;
  await bridge.route('看一下',chatId,Date.now(),undefined,{messageId:'om_input'});
  const hints=wx?input.wechatFeedback:input.feishuFeedback;
  const prefix=hints?.instructions.match(/\[\[AL:[a-f0-9]{8}:/)?.[0];
  const cue=name=>prefix+name+']]';
  const choose=(name,text='')=>hints.commentary(cue(name)+' '+text);
  const note=text=>choose('Note',text);
  const tool=(name='查询资料',phase='start')=>(input.onTool??input.onStage??hints.toolStarted)({name,phase,id:'local-'+name});
  const tick=async ms=>{t.mock.timers.tick(ms);await drain()};
  return {messages,stages,reactions,previews,input,hints,cue,choose,note,tool,tick,command,finish};
}

for(const role of ['feishu','wechat','member']){
  test(role+' releases only an explicit Codex note at a safe tool start and keeps the cooldown',async t=>{
    const h=await fixture(t,role);
    h.tool('检查文件');await h.tick(20000);
    h.note('我先核对公开数据。');
    h.tool('未知工具');h.tool('检查文件','end');
    assert.deepEqual(h.messages,[]);
    h.tool();
    assert.deepEqual(h.messages,['我先核对公开数据。']); // before even one timer tick
    await h.tick(1);
    h.note('我先核对公开数据。');
    h.note('较早进展');
    h.note('数据核对完了，我来画图。');
    h.tool('生成图片');
    await h.tick(2998);
    assert.equal(h.messages.length,1);
    await h.tick(1);
    assert.deepEqual(h.messages,['我先核对公开数据。','数据核对完了，我来画图。']);
    assert.deepEqual([h.stages,h.reactions],[[],[]]);
    await h.finish();
    assert.equal(h.messages.at(-1),'完成');
  });
  test(role+' drops a buffered Codex note and delayed UI as soon as a quick answer begins',async t=>{
    const h=await fixture(t,role,role==='feishu'?['/流式 关闭']:[]);
    h.choose('Progress');
    h.note('这句会被过滤');
    await h.tick(200);
    h.input.onAnswerReady();
    h.choose(role==='feishu'?'Get':'Typing');
    h.tool();
    await h.tick(30000);
    const misplaced=h.cue('Note')+' 正文里的信号也应被过滤\n';
    await h.finish(misplaced+'答复');
    await h.command('/结果');
    assert.deepEqual([h.stages,h.reactions,h.messages],[[],[],['答复','答复']]);
  });
  test(role+' shows only the assistant-selected, long-running public Codex stage',async t=>{
    const h=await fixture(t,role);
    h.choose('Progress');
    h.tool('未知工具');
    await h.tick(20000);
    assert.deepEqual(h.stages,[]);
    h.tool(role==='member'?'查询资料':'生成图片');
    await h.tick(11999);
    assert.deepEqual(h.stages,[]);
    await h.tick(1);
    assert.equal(h.stages.length,1);
    assert.match(h.stages[0],role==='member'?/搜索网络/:/生成图片/);
  });
}
test('WeChat notes alone still flush at a Codex tool boundary without native events',async t=>{
  const h=await fixture(t,'member',['/进度 关闭']);
  assert.equal(h.input.onTool,undefined);
  for(const text of ['在 /tmp/被过滤/ 里构建。','读取 ~/.codex/generated_images/被过滤','审批 批准 1234abcd']){
    h.note(text);h.tool();
  }
  assert.deepEqual(h.messages,[]);
  h.note('我先检查这组文件。');h.tool('检查文件');
  assert.deepEqual(h.messages,['我先检查这组文件。']);
  await h.tick(20000);
  assert.deepEqual([h.stages,h.reactions],[[],[]]);
});
test('Feishu mute during a running Codex turn cancels notes, card creation and reactions',async t=>{
  const h=await fixture(t,'feishu');
  h.choose('Progress');h.note('这句会被过滤');
  await h.command('/进度 关闭');
  h.choose('Get');h.tool();
  await h.tick(20000);
  await h.finish();
  assert.deepEqual([h.stages,h.reactions],[[],[]]);
  assert.equal(h.messages.length,2);
  assert.match(h.messages[0],/已关闭/);
  assert.equal(h.messages[1],'完成');
});
test('Codex controls and private image locations are never streamed by Feishu',async t=>{
  const h=await fixture(t,'feishu');
  const text='这段答复足够长，可以启动飞书卡片预览。'.repeat(3);
  const control=h.cue('Note')+' 被过滤'.repeat(20);
  for(let i=1;i<=control.length;i++)h.input.onAnswerDelta(control.slice(0,i));
  await h.tick(1000);
  assert.deepEqual(h.previews,[]);
  h.input.onAnswerDelta(control+'\n'+text);
  await h.tick(1000);
  assert.equal(h.previews.length,1);
  assert.ok(text.startsWith(h.previews[0]));
  h.input.onAnswerDelta(text+' /private/var/folders/被过滤/图.png '+text);
  await h.tick(1000);
  await h.finish(text);
  assert.equal(h.previews.at(-1),text);
});
