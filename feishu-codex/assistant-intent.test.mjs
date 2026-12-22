import {test} from 'node:test';
import assert from 'node:assert/strict';
import {parseAssignment,assistantIntent} from './assistant-intent.mjs';

const peers=[{id:'main',name:'主微信'},{id:'alt',name:'小白'}];
const projects=['SampleKit','AgentLink','X','Y','服务器运维','游戏服务器','Demo App']
  .map((name,i)=>({name,id:'p'+i}));
const offers=[{ref:'abcd0123',title:'普通标题'}];
const parse=(input,opts={})=>parseAssignment(input,{peers,projects,offers,self:'main',...opts});
const assigned=(owner,...projects)=>({action:'assign',owner,projects});
const delegated=(owner='alt')=>({action:'thread',ref:'abcd0123',owner});

test('show responsibility for either binding, with no write intent',()=>{
  for(const text of ['/助理 分工','/分工'])assert.deepEqual(parse(text),{action:'show'});
  for(const text of ['/分工 小白','小白现在负责哪些项目','小白负责什么项目？','小白管哪几个项目？','小白目前管理几个项目'])
    assert.deepEqual(parse(text),{action:'show',owner:'alt'});
  assert.deepEqual(parse('你目前负责哪些项目?',{self:'alt'}),{action:'show',owner:'alt'});
  assert.deepEqual(parse('你现在管哪些项目？'),{action:'show',owner:'main'});
});

test('assign whole project names and unambiguous lists',()=>{
  for(const text of ['以后 SampleKit 交给小白负责','把 SampleKit 这个项目分给小白','把samplekit分配给小白。','/分配 SampleKit 给 小白','/助理 分配 SampleKit 给 小白'])
    assert.deepEqual(parse(text),assigned('alt','p0'));
  assert.deepEqual(parse('把 X 和 Y 分给主微信'),assigned('main','p2','p3'));
  assert.deepEqual(parse('/分配 Demo App、X、X 给 小白'),assigned('alt','p6','p2'));
  assert.deepEqual(parse('今后把AgentLink交给你跟进',{self:'alt'}),assigned('alt','p1'));
});

test('clear colloquial requests may include a polite prefix, a role or a final particle',()=>{
  for(const text of ['把 SampleKit 分给小白吧','请你把 SampleKit 分给小白','以后 SampleKit 交给小白负责吧',
    'SampleKit 由小白负责','SampleKit归小白管','把 SampleKit 交给小白来跟进'])
    assert.deepEqual(parse(text),assigned('alt','p0'),text);
  assert.deepEqual(parse('把 X 和 Y 都交给小白'),assigned('alt','p2','p3'));
  assert.deepEqual(parse('把服务器相关的项目都交给小白'),assigned('alt','p4','p5'));
  assert.deepEqual(parse('把路由项目交给小白',{projects:[{name:'路由',id:'rt'}]}),assigned('alt','rt'));
  assert.deepEqual(parse('把这个会话转给小白'),delegated());
  assert.deepEqual(parse('这个会话临时转给小白吧'),{...delegated(),duration:'hour'});
});

test('one assistant keeps direct requests to itself local and never invents a peer',()=>{
  const single={peers:[peers[0]]};
  assert.equal(parse('SampleKit交给你负责',single),null);
  assert.deepEqual(parse('你现在管哪些项目',single),{action:'show',owner:'main'});
  assert.equal(parse('SampleKit交给小白',single).action,'error');
  assert.deepEqual(parse('/分配 SampleKit 给 主微信',single),assigned('main','p0'));
});

test('do not infer an owner or project by stripping a part of an existing name',()=>{
  for(const name of ['小白吧','小白负责','小白负责吧']){
    const opts={peers:[...peers,{id:'second',name}]};
    assert.equal(parse('把 X 分给'+name,opts).action,'error');
    assert.deepEqual(parse('/分配 X 给 '+name,opts),assigned('second','p2'));
  }
  assert.equal(parse('X都交给小白',{projects:[...projects,{id:'other',name:'X都'}]}).action,'error');
  assert.equal(parse('X由小白来负责',{peers:[...peers,{id:'other',name:'小白来'}]}).action,'error');
  assert.equal(parse('X由小白负责',{peers:[...peers,{id:'other',name:'小白'}]}).action,'error');
});

test('only an explicit category request expands project names',()=>{
  assert.deepEqual(parse('服务器相关项目都归你管理'),assigned('main','p4','p5'));
  assert.equal(parse('前端相关项目都归你管理').action,'error');
  assert.equal(parse('/分配 服务器 给 小白').action,'error');
  assert.equal(parse('/分配 服务器相关项目 给 小白').action,'error');
});

test('thread delegation and return use live offer references',()=>{
  for(const text of ['/委派 ABCD0123 给 小白','/助理 委派 〔abcd0123〕 给 小白','把会话 abcd0123 交给小白'])
    assert.deepEqual(parse(text),delegated());
  assert.deepEqual(parse('/收回 abcd0123'),delegated(null));
  assert.deepEqual(parse('这个会话临时交给小白'),{...delegated(),duration:'hour'});
  for(const options of [{offers:[]},{offers:[...offers,{ref:'12345678',title:'第二条'}]}])
    assert.equal(parse('这个会话临时交给小白',options).action,'error');
  assert.equal(parse('/委派 abcd0123 给 小白',{offers:[]}).action,'error');
  assert.equal(parse('/收回 00000000').action,'error');
  assert.equal(parse('/收回 这个会话').action,'error');
  assert.deepEqual(parse('把普通标题会话交给小白'),delegated());
  assert.equal(parse('把普通标题会话交给小白',{offers:[...offers,{ref:'12345678',title:'普通标题'}]}).action,'error');
});

test('temporary assignment never silently becomes permanent',()=>{
  assert.deepEqual(parse('今天把 X 临时交给小白'),{...assigned('alt','p2'),duration:'today'});
  assert.deepEqual(parse('把 X 临时 交给小白'),{...assigned('alt','p2'),duration:'hour'});
  assert.deepEqual(parse('今天小白休息，你临时接管他的项目'),{action:'cover',from:'alt',owner:'main',duration:'today'});
  assert.equal(parse('今天小白休息，你临时接管他的项目',{self:'alt'}).action,'error');
  assert.equal(parse('以后把 X 临时交给小白').action,'error');
});

test('duplicate or missing names cannot cause a partial handoff',()=>{
  assert.equal(parse('SampleKit交给小白',{peers:[...peers,{id:'other',name:'小白'}]}).action,'error');
  assert.equal(parse('/分配 X 给 小白',{projects:[...projects,{name:'x',id:'other'}]}).action,'error');
  assert.equal(parse('把 X 和 Y 分给主微信',{projects:[...projects,{name:'X 和 Y',id:'other'}]}).action,'error');
  for(const text of ['/分配 X 和 Z 给 小白','/分配 X 给 不存在','/分配','/委派','/收回'])
    assert.equal(parse(text).action,'error',text);
});

test('leave chat, normal commands and forwarded snippets alone',()=>{
  for(const text of ['/回复 12345678 把 SampleKit 分给主微信','/助理 会话','/助理','/停止','/忽略 abcd0123',
    '/待办','/助理 汇总最近项目','/项目','/切换 1','把这份材料交给同事','把结果交给客户后告诉我',
    '今天小白休息','引用「把 SampleKit 交给小白」','以后还有哪些项目需要我们负责？','小白负责数据采集吗？'])
    assert.equal(parse(text),null,text);
});

test('reject negation, questions, embedded commands and multi-action requests',()=>{
  for(const text of ['不要把X分给小白','你是否要把X交给小白','X交给小白吗','SampleKit交给小白？','请别把X分给小白',
    '如果X交给小白','今天小白休息，你临时接管他的项目？','“X交给小白”','X交给小白，然后发布','X交给小白并删除',
    '把X转给小白吧？','我建议X由小白负责','请你别把X分给小白','比如把 X 和 Y 都交给小白',
    '把 X 和 Y 都交给小白可以吗','有人说SampleKit由小白负责','以后SampleKit由小白负责还是主微信负责',
    'X交给小白\n/停止','/分配 X 给 小白；/停止','/助理\n分配 X 给 小白','/分配 X 给 小白\u202e',
    '/分配 X 给 小白?','/委派 abcd0123 给 小白，顺便提交','小白说过这个会话交给主微信'])
    assert.ok(!['assign','thread','cover'].includes(parse(text)?.action),text);
});

test('local progress requests and notification settings do not trigger cross-session triage',()=>{
  const classify=input=>assistantIntent(input,{projects,assignments:true,previous:true});
  for(const text of ['帮我汇总当前项目进度','继续这个任务','看下当前会话进展','总结本工作区最近的进度',
    '你帮我继续改这个文件','通知栏图标不见了','跟我说一下今天的天气','AgentLink 通知权限怎么设置','Summarize this chat']){
    assert.equal(classify(text),'local',text);
  }
  for(const text of ['对比当前会话和其他会话','把这个任务交给另一个会话','帮我汇总所有项目的进度',
    '回复其他会话，说明当前项目进展','通知 AgentLink 别发布','Compare this chat with other chats']){
    assert.equal(classify(text),'sessions',text);
  }
});
