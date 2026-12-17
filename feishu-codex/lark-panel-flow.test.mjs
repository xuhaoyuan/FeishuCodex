import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdirSync,mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Bridge,storeState} from './bridge.mjs';

const owner='ou_owner', chatId='oc_private';
const buttons=({card})=>card.elements.flatMap(e=>e.tag==='form'
  ?e.elements.filter(c=>c.action_type==='form_submit'):e.extra?[e.extra]:e.actions??[]);
const actions=receipt=>buttons(receipt).map(b=>b.value.action);
const picks=receipt=>actions(receipt).filter(a=>a.startsWith('pick:'));
const body=receipt=>JSON.stringify(receipt.card);

function fixture(t,{engine='codex'}={}){
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'lark-panel-test-')));
  const projects=Array.from({length:7},(_,i)=>{
    const cwd=join(dir,'p'+(i+1));mkdirSync(cwd);
    return {name:'工作组'+(i+1),cwd};
  });
  const cards=[],updates=[],messages=[],logs=[],runs=[];
  let serial=0;
  const receipt=()=>({messageId:'om_out_'+ ++serial,chatId});
  const transport={
    panels:true,
    async card(card){
      const out=receipt();
      cards.push({...out,card});
      return out;
    },
    async updateCard(messageId,card){updates.push({messageId,chatId,card})},
    async send(text){messages.push(text);return receipt()},
    async reply(id,text){messages.push(text);return receipt()},
    async post(json){messages.push(JSON.stringify(json));return receipt()},
  };
  const agent={
    async list(cwd,{sectionOnly}){
      const rows=Array.from({length:7},(_,i)=>({cwd,title:'设计记录'+(i+1),id:'private-thread-'+(i+1)}));
      return sectionOnly?[rows[1]]:[...rows,{cwd,id:'other',title:'无关对话'},
        {cwd:join(dir,'outside'),id:'outside',title:'设计记录越界'}];
    },
    async run(input){runs.push(input);return {text:'模拟结果',threadId:input.threadId||'new-id'}},
    async close(){},
  };
  const cfg={owner,projects,transport,agent,engine,store:storeState(join(dir,'state.json')),
    log:event=>logs.push(event)};
  const bridge=new Bridge(cfg);
  t.after(async()=>{
    await bridge.close();
    rmSync(dir,{recursive:true,force:true});
    assert.ok(!logs.includes('route_error'),'a panel handler threw');
  });
  const msg=(content,changes={})=>bridge.receive({senderId:owner,senderType:'user',chatType:'p2p',chatId,
    rawContentType:'text',messageId:'om_in_'+ ++serial,createTime:Date.now(),content,...changes});
  const event=(receipt,action,changes={})=>{
    const b=buttons(receipt).find(x=>x.value.action===action);
    assert.ok(b,'missing '+action+' among '+actions(receipt));
    return {kind:'panel',messageId:receipt.messageId,chatId,senderId:owner,
      eventId:randomUUID(),createTime:Date.now(),nonce:b.value.nonce,action,...changes};
  };
  const click=(receipt,action,changes)=>bridge.receive(event(receipt,action,changes));
  return {msg,event,click,cards,updates,messages,runs,logs,bridge,transport,agent,projects};
}

test('help and menu navigate to status, section and sessions on the original card',async t=>{
  const {msg,cards,updates,click,runs}=fixture(t);
  for(const command of ['/帮助','/菜单']){
    const count=cards.length;
    await msg(command);
    assert.equal(cards.length,count+1);
    const menu=cards.at(-1);
    assert.ok(actions(menu).includes('projects'));
    assert.ok(actions(menu).includes('sessions'));
    await click(menu,'status');
    const status=updates.at(-1);
    assert.match(body(status),/工作组1/);
    assert.match(body(status),/Codex/);
    await click(status,'section');
    assert.match(body(updates.at(-1)),/设计记录2/);
    assert.doesNotMatch(body(updates.at(-1)),/设计记录1/);
    assert.equal(updates.at(-1).messageId,menu.messageId);
    assert.equal(cards.length,count+1);
  }
  await msg('/状态');
  await click(cards.at(-1),'sessions');
  assert.match(body(updates.at(-1)),/设计记录1/);
  await msg('/分区');
  assert.deepEqual(picks(cards.at(-1)),['pick:1']);
  assert.match(body(cards.at(-1)),/设计记录2/);
  assert.equal(runs.length,0);
});

test('session search pages five at a time and commits the exact displayed thread only once',async t=>{
  const {msg,cards,click,event,updates,bridge,logs,runs}=fixture(t);
  await msg('/会话 设计');
  const first=cards[0];
  assert.deepEqual(picks(first),['pick:1','pick:2','pick:3','pick:4','pick:5']);
  assert.doesNotMatch(body(first),/设计记录6|private-thread|无关对话|越界/);
  await click(first,'page:1');
  const second=updates.at(-1);
  assert.deepEqual(picks(second),['pick:6','pick:7']);
  assert.match(body(second),/设计记录6/);
  assert.ok(actions(second).includes('page:0'));
  assert.equal(cards.length,1);
  assert.equal(second.messageId,first.messageId);
  assert.notEqual(buttons(first)[0].value.nonce,buttons(second)[0].value.nonce);
  await click(first,'pick:1');
  assert.equal(bridge.id,undefined);
  const pick=event(second,'pick:6');
  await Promise.all([bridge.receive(pick),bridge.receive(pick)]);
  await click(second,'pick:6');
  assert.equal(bridge.id,'private-thread-6');
  assert.equal(logs.filter(x=>x==='thread_selected').length,1);
  assert.equal(runs.length,0);
});

test('project filtering keeps global numbers and pages update the same message',async t=>{
  const {msg,click,cards,updates,bridge,projects,runs}=fixture(t);
  await msg('/项目');
  const first=cards[0];
  assert.deepEqual(picks(first),['pick:2','pick:3','pick:4','pick:5']);
  await click(first,'page:1');
  assert.deepEqual(picks(updates.at(-1)),['pick:6','pick:7']);
  assert.equal(updates.at(-1).messageId,first.messageId);
  await click(updates.at(-1),'page:0');
  assert.deepEqual(picks(updates.at(-1)),picks(first));
  await msg('/项目 工作组6');
  const filtered=cards.at(-1);
  assert.deepEqual(picks(filtered),['pick:6']);
  assert.ok(!body(filtered).includes(projects[5].cwd));
  await click(filtered,'pick:6');
  assert.equal(bridge.project.cwd,projects[5].cwd);
  assert.equal(runs.length,0);
});

test('foreign, forged, stale and off-page actions cannot consume the legitimate button',async t=>{
  const {msg,cards,click,bridge,runs}=fixture(t);
  await msg('/会话');
  const card=cards[0];
  for(const changed of [{senderId:'ou_other'},{chatId:'oc_other'},{messageId:'om_other'},
    {nonce:'0'.repeat(32)},{action:'pick:6'},{action:'stop'},{action:'pick:/tmp/project'},
    {createTime:Date.now()-181000},{createTime:Date.now()+60000},{eventId:''}]){
    await click(card,'pick:1',changed);
    assert.equal(bridge.id,undefined);
  }
  await click(card,'pick:1');
  assert.equal(bridge.id,'private-thread-1');
  assert.equal(runs.length,0);
});

test('session controls expire even if a callback is newly created',async t=>{
  const {msg,cards,click,bridge}=fixture(t);
  const now=Date.now();
  t.mock.method(Date,'now',()=>now);
  await msg('/会话');
  Date.now.mock.mockImplementation(()=>now+601000);
  await click(cards[0],'pick:1');
  assert.equal(bridge.id,undefined);
  await msg('/会话');
  await click(cards.at(-1),'pick:2');
  assert.equal(bridge.id,'private-thread-2');
});

test('replacing a session list invalidates its old buttons, even if a number is reused',async t=>{
  const {msg,click,cards,bridge,runs}=fixture(t);
  await msg('/会话');
  const old=cards.at(-1);
  await msg('/会话 记录7');
  const fresh=cards.at(-1);
  assert.deepEqual(picks(fresh),['pick:1']);
  await click(old,'pick:1');
  assert.equal(bridge.id,undefined);
  await click(fresh,'pick:1');
  assert.equal(bridge.id,'private-thread-7');
  assert.equal(runs.length,0);
});

test('a local project change invalidates old switch, resume and new buttons',async t=>{
  const {msg,click,cards,bridge,projects,updates}=fixture(t);
  await msg('/状态');
  const status=cards.at(-1);
  await click(status,'projects');
  const list=updates.at(-1);
  await msg('/会话');
  const sessions=cards.at(-1);
  await msg('/菜单');
  const menu=cards.at(-1);
  assert.ok(bridge.selectProject(1));
  await msg('/会话');await msg('/继续 3');
  assert.equal(bridge.id,'private-thread-3');
  await click(list,'pick:5');
  await click(sessions,'pick:1');
  await click(menu,'new');
  assert.equal(bridge.project.cwd,projects[1].cwd);
  assert.equal(bridge.id,'private-thread-3');
  await msg('/状态');
  await click(cards.at(-1),'new');
  assert.equal(bridge.id,undefined);
});

test('result action recalls an answer once without running the agent again or leaking a later answer',async t=>{
  const {bridge,msg,cards,event,click,logs,messages,runs}=fixture(t);
  await msg('第一轮');await bridge.job;
  await msg('/状态');
  const recall=event(cards.at(-1),'result');
  const before=messages.length;
  await bridge.receive(recall);await bridge.receive(recall);
  assert.equal(messages.length,before+1);
  assert.match(messages.at(-1),/模拟结果/);
  assert.equal(runs.length,1);
  await msg('/状态');
  const old=cards.at(-1);
  await msg('第二轮');await bridge.job;
  await click(old,'result');
  assert.equal(logs.filter(x=>x==='result_recalled').length,1);
  assert.equal(runs.length,2);
});

test('stop is tied to its original turn and busy status cannot switch projects',async t=>{
  const {bridge,agent,msg,cards,click,projects}=fixture(t);
  agent.run=async({signal})=>new Promise((resolve,reject)=>{
    signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
  });
  await msg('/项目');
  const list=cards.at(-1);
  await msg('等待');
  await msg('/状态');
  const old=cards.at(-1);
  assert.ok(actions(old).includes('stop'));
  assert.ok(!actions(old).includes('projects'));
  await click(list,'pick:3');
  assert.equal(bridge.project.cwd,projects[0].cwd);
  await msg('/停止');await bridge.job;
  await msg('再等一会');
  await click(old,'stop');
  assert.equal(bridge.activity,'running');
  await msg('/状态');
  await click(cards.at(-1),'stop');
  assert.ok(['stopping','idle'].includes(bridge.activity));
  await bridge.job;
  assert.equal(bridge.activity,'idle');
});

test('rejected card sends fall back to usable text without exposing transport errors',async t=>{
  const {msg,messages,bridge,runs,transport}=fixture(t);
  transport.card=async()=>{throw Error('fake-secret')};
  for(const [command,pattern] of [['/帮助',/\/会话/],['/状态',/工作组1/],
    ['/项目 工作组6',/工作组6/],['/会话 设计',/设计记录6/]]){
    const count=messages.length;
    await msg(command);
    assert.equal(messages.length,count+1);
    assert.match(messages.at(-1),pattern);
    assert.doesNotMatch(messages.at(-1),/fake-secret/);
  }
  await msg('/继续 6');
  assert.equal(bridge.id,'private-thread-6');
  assert.equal(runs.length,0);
});

test('failed in-place updates invalidate old controls and preserve text selection',async t=>{
  const {msg,cards,click,messages,bridge,transport}=fixture(t);
  await msg('/会话 设计');
  transport.updateCard=async()=>{throw Error('fake-secret')};
  await click(cards[0],'page:1');
  assert.match(messages.at(-1),/设计记录6/);
  assert.doesNotMatch(messages.at(-1),/fake-secret/);
  await click(cards[0],'pick:1');
  assert.equal(bridge.id,undefined);
  await msg('/继续 6');
  assert.equal(bridge.id,'private-thread-6');
});

test('the five native menu labels open panels only as exact, standalone owner DMs',async t=>{
  const {msg,cards,runs,bridge,messages}=fixture(t);
  for(const [label,title,action] of [
    ['最近会话',/最近会话/,'search'],['搜索会话',/搜索会话/,'query'],['选择项目',/切换工作区/,'pick:2'],
    ['任务状态',/Codex/,'projects'],['更多操作',/AgentLink/,'search'],
  ]){
    const n=cards.length;
    await msg(label,{senderId:'ou_other'});
    await msg(label,{chatType:'group'});
    await msg(label,{rawContentType:'post'});
    await msg(label,{parentId:'om_quote'});
    assert.equal(cards.length,n);
    assert.match(messages.at(-1),/纯文字/);
    await msg(label);
    assert.equal(cards.length,n+1);
    assert.match(cards.at(-1).card.header.title.content,title);
    assert.ok(actions(cards.at(-1)).includes(action));
  }
  assert.equal(runs.length,0);
  await msg('搜索会话功能如何使用');await bridge.job;
  assert.deepEqual(runs.map(x=>x.text),['搜索会话功能如何使用']);
  assert.equal(cards.length,5);
});

test('menu search requires an issued form, matching owner, chat, message and nonce, and submits once',async t=>{
  const {msg,cards,event,click,updates,bridge,agent,runs}=fixture(t);
  const requests=t.mock.method(agent,'list');
  await msg('更多操作');
  const menu=cards[0];
  await click(menu,'search',{action:'query',query:'设计'});
  assert.equal(updates.length,0);
  await click(menu,'search');
  const form=updates.at(-1);
  assert.equal(form.messageId,menu.messageId);
  const query=event(form,'query',{query:'设计'});
  await msg('/搜索');
  const other=cards.at(-1);
  for(const changes of [{senderId:'ou_other'},{messageId:'om_unissued'},{chatId:'oc_other'},
    {messageId:other.messageId},{nonce:event(other,'query').nonce},
    {nonce:event(menu,'search').nonce},{createTime:Date.now()-181000},{eventId:''}]){
    await bridge.receive({...query,...changes});
  }
  assert.equal(requests.mock.callCount(),0);
  assert.equal(updates.length,1);
  await Promise.all([bridge.receive(query),bridge.receive(query)]);
  await click(form,'query',{query:'设计记录2'});
  assert.equal(requests.mock.callCount(),1);
  assert.deepEqual(requests.mock.calls[0].arguments,[bridge.project.cwd,{sectionOnly:false,search:true}]);
  const result=updates.at(-1);
  assert.equal(result.messageId,form.messageId);
  assert.equal(updates.length,2);
  assert.match(body(result),/设计记录1/);
  assert.equal(runs.length,0);
});

test('submitted command-looking values always remain literal search data',async t=>{
  const {msg,bridge,agent,click,cards,updates,runs,projects}=fixture(t);
  await msg('/会话');await msg('/继续 3');
  const terms=['/切换 2','/新建','/测试审批','/继续 1','/停止','任务状态'];
  agent.list=async cwd=>terms.map((term,i)=>({cwd,id:'literal-'+i,title:'字面查找'+i+' '+term}));
  await msg('/搜索');
  let form=cards.at(-1);
  for(const [i,query] of terms.entries()){
    await click(form,'query',{query});
    form=updates.at(-1);
    assert.match(body(form),new RegExp('字面查找'+i));
    assert.deepEqual(picks(form),['pick:1']);
    assert.equal(bridge.project.cwd,projects[0].cwd);
    assert.equal(bridge.id,'private-thread-3');
    assert.ok(!bridge.pending);
  }
  assert.equal(cards.at(-1).messageId,form.messageId);
  assert.equal(runs.length,0);
});

test('expired, superseded or cross-workspace search controls never start another lookup',async t=>{
  const {msg,cards,click,agent,bridge,updates}=fixture(t);
  const list=t.mock.method(agent,'list');
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  await msg('/搜索');
  now+=601000;
  await click(cards.at(-1),'query',{query:'设计'});
  await msg('/搜索');
  assert.ok(bridge.selectProject(1));
  assert.ok(bridge.selectProject(0));
  await click(cards.at(-1),'query',{query:'设计'});
  assert.equal(list.mock.callCount(),0);
  await msg('/搜索 设计');
  const superseded=cards.at(-1);
  await msg('/会话 记录7');
  await click(superseded,'query',{query:'设计'});
  assert.equal(list.mock.callCount(),2);
  assert.equal(updates.length,0);
  await click(cards.at(-1),'pick:1');
  assert.equal(bridge.id,'private-thread-7');
});

test('invalid and sensitive queries cannot reach the CLI or be echoed by the bridge',async t=>{
  const {msg,cards,click,agent,runs,bridge,logs,updates,messages}=fixture(t);
  const list=t.mock.method(agent,'list');
  const unsafe=['password=private-marker','批准 1234abcd','deny abcd1234','藏\u202e字','两\n行','两\t栏','字'.repeat(65)];
  for(const query of unsafe){
    await msg('/搜索 '+query);
    await msg('/会话 '+query);
    await msg('/分区 '+query);
    await msg('/搜索');
    await click(cards.at(-1),'query',{query});
  }
  for(const query of [null,42,['设计'],'   ']){
    await msg('/搜索');await click(cards.at(-1),'query',{query});
  }
  assert.equal(list.mock.callCount(),0);
  assert.equal(runs.length,0);
  assert.equal(updates.length,0);
  assert.doesNotMatch(JSON.stringify([messages,logs,cards,bridge.s]),/private-marker|1234abcd|abcd1234/);
  await msg('/搜索');
  await click(cards.at(-1),'query',{query:'字'.repeat(64)});
  assert.equal(list.mock.callCount(),1);
});

test('Codex section searches retain the section on empty results and subsequent form submissions',async t=>{
  const {agent,msg,cards,updates,click,bridge}=fixture(t);
  const list=t.mock.method(agent,'list');
  await msg('/分区 记录1');
  const empty=cards.at(-1);
  assert.match(body(empty),/没有匹配/);
  assert.ok(actions(empty).includes('query'));
  await click(empty,'query',{query:'设计'});
  const hit=updates.at(-1);
  assert.deepEqual(picks(hit),['pick:1']);
  assert.match(body(hit),/设计记录2/);
  assert.doesNotMatch(body(hit),/设计记录1/);
  await click(hit,'query',{query:'设计 记录2'});
  assert.equal(updates.at(-1).messageId,empty.messageId);
  assert.equal(list.mock.callCount(),3);
  for(const call of list.mock.calls){
    assert.deepEqual(call.arguments,[bridge.project.cwd,{sectionOnly:true,search:true}]);
  }
  await click(updates.at(-1),'pick:1');
  assert.equal(bridge.id,'private-thread-2');
});

test('Antigravity search keeps local group and workspace restrictions when ACP lists broader results',async t=>{
  const {agent,msg,cards,click,updates,bridge}=fixture(t,{engine:'antigravity'});
  await msg('/会话');await msg('/继续 3');await msg('/新建');
  agent.list=async cwd=>[
    {cwd,id:'private-thread-3',title:'项目内命中'},
    {cwd,id:'not-linked',title:'项目内其他分区'},
    {cwd:join(cwd,'other'),id:'private-thread-3',title:'项目外结果'},
  ];
  await msg('/分区 项目');
  const group=cards.at(-1);
  assert.match(body(group),/项目内命中/);
  assert.doesNotMatch(body(group),/项目内其他分区|项目外结果/);
  await click(group,'query',{query:'项目内'});
  assert.deepEqual(picks(updates.at(-1)),['pick:1']);
  await click(updates.at(-1),'pick:1');
  assert.equal(bridge.id,'private-thread-3');
  await msg('/搜索 项目');
  assert.match(body(cards.at(-1)),/项目内其他分区/);
  assert.doesNotMatch(body(cards.at(-1)),/项目外结果/);
});

test('search commands and form search rank title hits first and never serialize previews, even on fallback',async t=>{
  const {agent,msg,cards,updates,messages,click,bridge,transport,logs,runs}=fixture(t);
  agent.list=async cwd=>[
    {cwd,id:'preview-hit',title:'已归类的讨论',preview:'Atlas 版本 private-snippet',updatedAt:80},
    {cwd,id:'title-hit',title:'版本 ATLAS',preview:'private-snippet',updatedAt:1},
    {cwd,id:'partial',title:'Atlas 单词',updatedAt:90},
    {cwd:join(cwd,'other'),id:'foreign',title:'Atlas 版本 项目外结果',updatedAt:90},
  ];
  for(const cmd of ['/搜索','/会话']){
    await msg(cmd+' 版本　Ａtlas');
    const card=cards.at(-1);
    assert.deepEqual(picks(card),['pick:1','pick:2']);
    assert.deepEqual(bridge.menu.rows.map(x=>x.id),['title-hit','preview-hit']);
    assert.ok(bridge.menu.rows.every(x=>!('preview' in x)));
    await click(card,'query',{query:'atlas 版本'});
    assert.deepEqual(picks(updates.at(-1)),['pick:1','pick:2']);
    assert.equal(updates.at(-1).messageId,card.messageId);
  }
  transport.card=async()=>{throw Error('rejected')};
  await msg('/搜索 ATLAS 版本');
  assert.match(messages.at(-1),/已归类的讨论/);
  await msg('/继续 2');
  assert.equal(bridge.id,'preview-hit');
  assert.doesNotMatch(JSON.stringify([cards,updates,messages,logs]),/private-snippet|项目外结果|Atlas 单词|preview-hit/);
  assert.equal(runs.length,0);
});

test('large preview-only result sets use stable pages and cap selection at the visible 50',async t=>{
  const {msg,cards,agent,bridge,click,updates,messages}=fixture(t);
  const list=t.mock.method(agent,'list',async cwd=>Array.from({length:56},(_,n)=>({
    cwd,title:'条目'+(n+1),preview:'private-marker',id:'row-'+(n+1),updatedAt:100-n,
  })));
  await msg('/搜索');
  const form=cards.at(-1);
  await click(form,'query',{query:'private-marker'});
  for(let page=0;page<10;page++){
    const current=updates.at(-1);
    assert.equal(current.messageId,form.messageId);
    assert.deepEqual(picks(current),Array.from({length:5},(_,i)=>'pick:'+(page*5+i+1)));
    assert.doesNotMatch(body(current),/private-marker/);
    if(page<9)await click(current,'page:'+(page+1));
  }
  const last=updates.at(-1);
  assert.ok(!actions(last).includes('page:10'));
  assert.equal(list.mock.callCount(),1);
  assert.equal(cards.length,1);
  await click(last,'pick:50',{action:'pick:51'});
  await msg('/继续 51');
  assert.equal(bridge.id,undefined);
  await click(last,'pick:50');
  assert.equal(bridge.id,'row-50');
  assert.doesNotMatch(JSON.stringify([messages,updates,bridge.s]),/private-marker/);
});
