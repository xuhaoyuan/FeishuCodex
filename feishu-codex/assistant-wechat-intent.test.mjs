import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PersonalAssistant} from './assistant.mjs';
import {assistantIntent} from './assistant-intent.mjs';

const projects=['SampleKit','移动端'].map(name=>({name}));
const classify=(input,previous=false)=>assistantIntent(input,{assignments:true,projects,previous});

test('ordinary work stays local even after listing other sessions',()=>{
  for(const input of ['你好','你好啊','帮我创建一个示例用户的工作区','看看 SampleKit 的 git 状态',
    '帮我把 SampleKit 的安装包发给我','帮我继续写 SampleKit 的代码','分析这段代码，看看是线程卡住了吗',
    '帮我看看为什么登录会话过期','帮我写一段对话','帮我改这个文件','刚才的代码请改成 Swift',
    '请给第一个按钮加图标','帮我从其他项目复制文件','把这份材料交给客户','告诉我天气怎么样',
    '帮我总结当前工作区的代码','把 SampleKit交给小白负责？','引用「SampleKit交给小白负责」']){
    assert.equal(classify(input,true),'local',input);
  }
});

test('recognize natural assignment syntax before relying on a session model',()=>{
  for(const input of ['你负责哪些项目？','小白目前管哪几个项目','今天小白休息，你临时接管他的项目',
    '以后 SampleKit 交给小白负责','把移动端和SampleKit分给主微信','SampleKit由小白负责','移动端归小白管',
    '请你把服务器相关项目都交给小白','把会话 abcdef01 交给小白','这个会话临时交给主微信']){
    assert.equal(classify(input),'assignment',input);
  }
});

test('session browsing, progress and transfers retain natural language routing',()=>{
  for(const input of ['帮我汇总其他会话的进度','汇总最近几个项目的进度','看看移动端的进展',
    '你看另外一个会话有什么卡点','读一下其他会话','请打开另一个会话','其他项目在做什么',
    '还有哪些项目在等我决定','告诉样式调整会话，标题用左对齐','回复排版会话，选简洁版',
    '帮我转告排版，先等等','请告诉移动端不要发布','把这个任务交给另一个会话',
    '按你的意见回复第一个会话','Summarize my recent projects','Reply to the other thread']){
    assert.equal(classify(input),'sessions',input);
  }
  for(const input of ['第二个呢','展开第一个','上一个怎么样了','让它继续','还有呢？']){
    assert.equal(classify(input,true),'sessions',input);
    assert.equal(classify(input,false),'local',input);
  }
});

function fixture(t,{scope=['wechat','owner'],engine='codex',assignments}={}){
  const cwd=realpathSync(mkdtempSync(join(tmpdir(),'wechat-intent-')));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  const row={id:'sample',cwd,title:'排版',updatedAt:10,status:'idle',lastTurnId:'latest',
    turns:[{id:'latest',user:'排版',assistant:'如何对齐？'}]};
  const calls=[];
  const threads={
    async scan(){calls.push('scan');return {rows:[row]}},
    async read(){calls.push('read');return row},
    async reply(){calls.push('reply');return {threadId:row.id,turnId:'sent'}}
  };
  const model={async decide({data}){
    calls.push(data);
    if(data.candidates)return {action:'summary',targets:[data.candidates[0].ref]};
    return {text:'仍在排版。'};
  }};
  const assistant=new PersonalAssistant({scope,engine,assignments,since:1,projects:[{name:'移动端',cwd}],
    store:{read(){},write(){}},acquire:()=>()=>{},safeText:x=>x,sharedDir:join(cwd,'claims'),threads,model});
  const request=(input,ctx)=>assistant.request(input,{signal:new AbortController().signal,...ctx});
  return {assistant,calls,threads,model,request};
}

test('use only live list context and references, and keep local commands model-free',async t=>{
  const {request,calls,assistant}=fixture(t);
  assert.equal(await request('第一个呢'),null);
  for(const cmd of ['/助理','/待办','/回复','/忽略'])assert.ok(await request(cmd));
  assert.deepEqual(calls,[]);
  const ref=(await request('/助理 会话')).match(/〔(\w+)〕/)[1];
  assert.deepEqual(calls,['scan']);
  assert.equal(await request('帮我改这个文件'),null);
  assert.match(await request('第一个呢'),/仍在排版/);
  assert.deepEqual(calls[2].previous,[ref]);
  assert.match(await request(ref+' 呢'),/仍在排版/);
  assistant.offers.get(ref).until=Date.now()-1;
  calls.length=0;
  assert.equal(await request('第一个呢'),null);
  assert.deepEqual(calls,[]);
});

test('bare yes checks for a pending decision handed off from the other phone, never scans',async t=>{
  const assignments={sync(a){a.state.pending=[{ref:'a0b1c2d3'}]}};
  const {request,calls}=fixture(t,{assignments});
  assert.match(await request('可以'),/指定会话/);
  assert.equal(await request('你好啊'),null);
  assert.deepEqual(calls,[]);
});

test('only a known project addressed to a solo assistant can stay local after a delegation check',async t=>{
  const assignments={sync:()=>({peers:[{}],projects}),request:async()=>null};
  const {request,calls}=fixture(t,{assignments});
  assert.equal(await request('移动端交给你负责'),null);
  assert.match(await request('这个会话交给你'),/分工/);
  assert.match(await request('未知项目交给你'),/分工/);
  assert.deepEqual(calls,[]);
});

test('empty scans and invalid or local model decisions cannot execute a relay locally',async t=>{
  const {request,calls,threads,model}=fixture(t);
  const relay='回复排版会话，先别发布';
  model.decide=async()=>({action:'local'});
  assert.match(await request(relay),/指定|编号/);
  model.decide=async()=>({action:'reply',text:'错误',targets:[]});
  await assert.rejects(request(relay),{code:'assistant-model-failed'});
  threads.scan=async()=>({rows:[]});
  assert.match(await request(relay),/没有可跟进/);
  assert.deepEqual(calls,['scan','scan']);
});

test('a consequential natural relay requires confirmation, with no automatic write on rejection',async t=>{
  const {request,calls,model}=fixture(t);
  model.decide=async({data})=>({action:'reply',targets:[data.candidates[0].ref],text:'先别发布'});
  const result=await request('告诉移动端，先别发布',{confirm:async text=>{
    assert.match(text,/移动端.*排版/);
    assert.match(text,/先别发布/);
    return false;
  }});
  assert.match(result,/已取消/);
  assert.deepEqual(calls,['scan','read']);
});

test('Feishu and Antigravity route local questions directly and only analyze cross-session requests',async t=>{
  for(const [scope,engine] of [['feishu','codex'],['feishu','antigravity'],[['wechat','antigravity'],'antigravity']]){
    const {request,calls,model}=fixture(t,{scope,engine});
    model.decide=async()=>{calls.push('model');return {action:'local'}};
    assert.equal(await request('你好'),null);
    assert.equal(await request('帮我检查当前目录'),null);
    assert.deepEqual(calls,[]);
    assert.match(await request('请告诉移动端会话，先别发布'),/确定目标/);
    assert.deepEqual(calls,['scan','model']);
  }
});
