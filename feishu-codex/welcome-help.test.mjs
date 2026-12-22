import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Bridge,safeText} from './bridge.mjs';

function setup(t,{engine,channel,access,panels=true,review=true}){
  const wx=channel==='wechat',owner=wx?'fixture@im.wechat':'ou_fixture',chatId=wx?owner:'oc_fixture';
  const messages=[],cards=[],logs=[];
  let i=0;
  const boundAt=Date.now()-5000,store={read(missing=null){return missing},write(){}};
  const transport={
    panels:!wx&&panels,
    async send(text){messages.push(text)},
    async card(card){cards.push(card);return {chatId,messageId:'om_card_'+ ++i}},
  };
  const agent={async run(){assert.fail('unexpected AI request')},async close(){}};
  const bridge=new Bridge({channel,owner,botId:'fixture@im.bot',boundAt,store,agent,engine,transport,
    reviewStore:review?store:undefined,projects:[{name:'fixture-private',cwd:'/fixture-project'}],
    member:access?{access,scope:'fixture-scope',since:boundAt,engine,check(){}}:undefined,
    log:event=>logs.push(event)});
  t.after(async()=>{await bridge.close();assert.ok(!logs.includes('route_error'))});
  const send=content=>bridge.receive({senderId:owner,messageId:'om_help_'+ ++i,createTime:Date.now(),chatId,
    ...(wx?{text:content}:{content,chatType:'p2p',senderType:'user',rawContentType:'text'})});
  const welcome=bridge.welcomeText();
  assert.equal(bridge.welcomeText(),welcome);
  const switched=bridge.engineSwitchedText();
  assert.equal(bridge.engineSwitchedText(),switched);
  assert.equal(messages.length+cards.length,0,'creating a welcome must not send it');
  assert.match(welcome,/已连接[\s\S]*试试发「.+」[\s\S]*\/状态[\s\S]*\/会话[\s\S]*\/帮助/);
  if(wx&&engine==='codex'){
    assert.match(welcome,/微信已连接/);
    assert.doesNotMatch(welcome,/Codex 已连接/);
  }
  assert.ok(welcome.length<250);
  assert.match(switched,new RegExp('已切换至 '+bridge.engineName+'，连接已就绪。'));
  assert.match(switched,/\/状态[\s\S]*\/帮助/);
  assert.doesNotMatch(switched,/fixture/);
  assert.doesNotMatch(switched,engine==='codex'?/Antigravity/:/Codex/);
  assert.equal(safeText(switched),switched);
  if(engine==='antigravity'&&!['private','shared'].includes(access)&&review)assert.match(switched,/Auto/);
  if(['private','shared'].includes(access))assert.match(switched,access==='private'?/专属工作区/:/共享工作区/);
  const check=text=>{
    assert.ok(text.startsWith(bridge.routeName));
    assert.doesNotMatch(text,/fixture/);
    assert.doesNotMatch(text,engine==='codex'?/Antigravity/:/Codex/);
    assert.equal(safeText(text),text);
    const commands=text.match(/\/[\u4e00-\u9fff]+/g);
    assert.equal(commands.length,new Set(commands).size,'no duplicate commands');
  };
  check(welcome);
  return {transport,send,cards,messages,welcome,check};
}

for(const engine of ['codex','antigravity']){
  const agy=engine==='antigravity';
  test('Feishu '+engine+' welcome and help preserve interactive controls and the full text fallback',async t=>{
    const {transport,send,cards,messages,welcome,check}=setup(t,{engine,channel:'feishu'});
    assert.match(welcome,agy?/PDF|纯文本/:/截图或文件/);
    await send('/帮助');
    assert.equal(cards.length,1);
    assert.equal(messages.length,0);
    const actions=cards[0].elements.flatMap(e=>e.extra?[e.extra]:e.actions??[]).map(b=>b.value.action);
    assert.deepEqual(actions.sort(),['projects','sessions','status','commands','new','section','search'].sort());
    const card=JSON.stringify(cards[0]);
    assert.equal(card.includes('/分支'),agy);
    assert.equal(card.includes('截图'),true);
    assert.match(card,/完整说明/);
    await send('/指令');
    assert.equal(messages.length,1);
    const help=messages[0];
    check(help);
    for(const command of ['菜单','搜索','测试审批','清理附件','流式','进度','测试流式'])assert.ok(help.includes('/'+command));
    assert.match(help,/批准一次/);
    assert.equal(help.includes('64 KiB'),agy);
    assert.match(help,/把报告发给我/);
    assert.equal(help.includes('/分支'),agy);
    assert.equal(help.includes('/自动审批'),agy);
    assert.equal(help.includes('/额度'),agy);
    assert.equal(help.includes('/模型'),agy);
    assert.doesNotMatch(help,agy?/微信|\/反馈/:/微信|\/自动审批|\/反馈/);
    transport.card=async()=>{throw Error('unavailable')};
    await send('/帮助');
    assert.deepEqual(messages,[help,help]);
  });

  test('Feishu '+engine+' without interactive panels only advertises usable commands',async t=>{
    const {send,messages,check}=setup(t,{engine,channel:'feishu',panels:false});
    await send('/帮助');
    check(messages[0]);
    assert.doesNotMatch(messages[0],/截图|\/(菜单|搜索|流式|测试流式|进度|指令|清理附件)/);
  });

  for(const access of [undefined,'private','shared','owner']){
    test('WeChat '+engine+' '+(access??'primary')+' tailors onboarding to available actions',async t=>{
      const {send,cards,messages,welcome,check}=setup(t,{engine,channel:'wechat',access});
      await send('/帮助');
      assert.equal(messages.length,1);
      assert.equal(cards.length,0);
      const help=messages[0],restricted=['private','shared'].includes(access);
      check(help);
      for(const text of [welcome,help]){
        assert.doesNotMatch(text,/飞书|卡片|\/(搜索|菜单|测试流式|流式)/);
        assert.match(text,agy?/PDF|纯文本/:/截图或文件/);
        if(access)assert.match(text,({private:/专属工作区/,shared:/共享工作区/,owner:/主账号权限/})[access]);
      }
      for(const command of ['状态','停止','结果','项目','会话','分区','继续','新建','文件','清理附件','测试审批','反馈','进度'])
        assert.ok(help.includes('/'+command));
      assert.equal(help.includes('/自动审批'),!restricted);
      assert.equal(help.includes('/分支'),agy&&!restricted);
      assert.equal(help.includes('/切换'),access!=='private');
      assert.equal(help.includes('Auto'),agy&&!restricted);
      assert.match(help,/文字审批[\s\S]*引用审批消息/);
      assert.equal(help.includes('64 KiB'),agy);
      assert.equal(help.includes('~/Downloads/'),!restricted);
      assert.match(help,/合规的文件和图片会直接发给你/);
      assert.doesNotMatch(help,/逐个确认/);
      if(restricted){
        assert.match(help,/不能联网或越过目录/);
        assert.match(help,/云端搜索和生成图片/);
        if(!agy)assert.match(help,/8 MiB、12 页/);
      }
    });
  }
}

test('without a review store the WeChat guide omits the review switch',async t=>{
  const {send,messages}=setup(t,{engine:'codex',channel:'wechat',review:false});
  await send('/帮助');
  assert.doesNotMatch(messages[0],/\/自动审批/);
});
