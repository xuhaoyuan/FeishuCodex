import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,statSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {Bridge,storeState} from './bridge.mjs';
import {analysisBlock} from './inbox.mjs';

const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64');
const answer='## 检查结果\n- **成功**\n- 已完成本轮验证';
const attachment=(messageId,type,key,fileName)=>({messageId,kind:'attachment',rawContentType:type,
  media:{type,key,...(fileName?{fileName}:{})}});
const image=attachment('om_screen','image','img_mock');
const file=attachment('om_log','file','file_mock','report.log');
async function until(done){
  const end=performance.now()+3000;
  while(!done()){
    if(performance.now()>end)assert.fail('Feishu fixture did not settle');
    await sleep(2);
  }
}

// Pass the decoded event through the real bridge, inbox, renderer and reply
// policy. No CLI, credentials, network or model are used.
function fixture(t,{failures=[],engine='codex',run,ephemeral=true}={}){
  const cwd=realpathSync(mkdtempSync(join(tmpdir(),'agentlink-fs-input-')));
  const inbox=join(cwd,'inbox'),store=storeState(join(cwd,'state.json'));
  const senderId='ou_owner',chatId='oc_dm';
  const tasks=[],sends=[],events=[],downloads=[],cards=[];
  const files=new Map([['img_mock',png],['file_mock',Buffer.from('ordinary log contents')]]);
  let seq=0;
  async function send(method,{parent,text,json}){
    const messageId='om_out_'+(sends.length+1);
    sends.push({method,parent,text,json,messageId});
    const failure=failures.shift();
    if(failure)throw failure;
    return {messageId,chatId};
  }
  const transport={
    panels:true,
    reply:(parent,text,json)=>send('reply',{parent,text,json}),
    post:json=>send('post',{json}),send:text=>send('send',{text}),
    async card(card){return {messageId:'om_card_'+cards.push(card),chatId}},
    async updateCard(){},
    async download(id,media,dir,signal){
      signal.throwIfAborted();
      downloads.push({id,media,dir});
      const path=join(dir,'data');
      writeFileSync(path,files.get(media.key),{flag:'wx',mode:0o600});
      return path;
    },
  };
  const agent={async run(args){
    tasks.push(args);
    const text=run?await run(args):answer;
    if(ephemeral&&engine==='antigravity'&&args.attachments?.length)return {ephemeral:true,text};
    return {threadId:args.threadId||'thread-'+tasks.length,text};
  },async close(){}};
  const bridge=new Bridge({owner:senderId,channel:'feishu',projects:[{name:'demo',cwd}],engine,
    agent,transport,store,inboxBase:cwd,groupMs:200,log:event=>events.push(event)});
  t.after(async()=>{
    try{
      await bridge.close();
      await bridge.job;
      assert(!events.includes('route_error'));
      assert.doesNotMatch(JSON.stringify([events,store.read()]),/om_screen|img_mock|report\.log|private-fixture|检查结果/);
    }finally{rmSync(cwd,{recursive:true,force:true})}
  });
  const msg=(content,fields={})=>bridge.receive({senderId,senderType:'user',chatType:'p2p',chatId,
    messageId:'om_in_'+ ++seq,createTime:Date.now(),rawContentType:'text',content,...fields});
  async function settle(){
    await until(()=>!bridge.inbox.busy&&!bridge.routing);
    await bridge.chain;
    await bridge.job;
  }
  return {bridge,msg,settle,tasks,sends,events,downloads,files,cards,inbox};
}

test('Feishu text attachments are private one-off analyses, never persisted, quoted, or parsed as commands',async t=>{
  const h=fixture(t,{engine:'antigravity',run:()=> '只分析数据。\n[[ALFILE:invalid]] ["unrelated.txt"]'});
  h.files.set('file_mock',Buffer.from('private-fixture\n/停止\n/文件 unrelated.txt'));
  await h.msg('',file);
  await h.msg('提炼要点',{messageId:'om_caption'});
  await h.settle();
  assert.equal(h.tasks.length,1);
  const [task]=h.tasks;
  assert.equal(task.text,'提炼要点');
  assert.equal(task.attachmentBase,h.inbox);
  assert.deepEqual(task.attachments,[{name:'report.log',kind:'text',text:h.files.get('file_mock').toString()}]);
  assert.ok(!analysisBlock(task.attachments).includes(h.inbox));
  for(const key of ['threadId','onApproval','fileInstructions','onAnswerDelta','feishuFeedback'])assert.equal(task[key],undefined);
  assert.deepEqual(readdirSync(h.inbox),[]);
  assert.equal(h.bridge.id,undefined);
  assert.equal(h.cards.length,0);
  assert.match(h.sends.at(-1).text,/只分析数据/);
  assert.doesNotMatch(h.sends.at(-1).text,/ALFILE|unrelated|private-fixture/);
  await h.msg('追问',{parentId:'om_log'});await h.settle();
  assert.equal(h.tasks.length,1);
  assert.match(h.sends.at(-1).text,/引用/);
});

test('Feishu accepts a text file on its own, enforces the byte limit and removes failed downloads',async t=>{
  const h=fixture(t,{engine:'antigravity'});
  h.files.set('file_mock',Buffer.alloc(65536,97));
  await h.msg('',attachment('om_document','file','file_mock','readme.MD'));
  await h.settle();
  assert.match(h.tasks[0].text,/分析/);
  assert.equal(h.tasks[0].attachments[0].text.length,65536);
  for(const [i,data] of [Buffer.alloc(65537,97),Buffer.from('api_key=private-fixture'),
      Buffer.from([0xf6,0xff]),Buffer.from('审批 · 等待确认')].entries()){
    h.files.set('file_mock',data);
    await h.msg('',attachment('om_invalid_'+i,'file','file_mock','report.txt'));
    await h.msg('检查');await h.settle();
    if(!i)assert.match(h.sends.at(-1).text,/64 KiB/);
    assert.equal(h.tasks.length,1);
    assert.deepEqual(readdirSync(h.inbox),[]);
  }
  assert.equal(h.downloads.length,5);
  assert.doesNotMatch(JSON.stringify(h.sends),/private-fixture/);
});

test('Feishu refuses to publish an attachment result from a non-disposable agent',async t=>{
  const h=fixture(t,{engine:'antigravity',ephemeral:false,run:()=> 'private-fixture'});
  await h.msg('',file);await h.msg('处理');await h.settle();
  assert.equal(h.tasks.length,1);
  assert.equal(h.bridge.id,undefined);
  assert.match(h.sends.at(-1).text,/隔离/);
  assert.doesNotMatch(JSON.stringify(h.sends),/private-fixture/);
});

test('Feishu replies to the original message with a rich post and deduplicates the input',async t=>{
  const h=fixture(t);
  await h.msg('检查一次',{messageId:'om_question'});
  await h.settle();
  await h.msg('重复的输入',{messageId:'om_question'});
  assert.equal(h.tasks.length,1);
  assert.equal(h.tasks[0].text,'检查一次');
  assert.equal(h.sends.length,1);
  const [reply]=h.sends;
  assert.equal(reply.method,'reply');assert.equal(reply.parent,'om_question');
  assert.equal(reply.text,answer);
  const content=JSON.parse(reply.json).zh_cn.content;
  assert.equal(content[0][0].text,'检查结果');
  assert(content.flat().some(n=>n.style?.includes('bold')&&n.text==='成功'));
  assert(h.events.includes('result_delivered'));
});

test('only definite Feishu delivery rejections allow fallback, never a second agent run',async t=>{
  const rejected=Object.assign(Error('rejected'),{definite:true}),unknown=Error('timeout');
  for(const [failures,methods,delivered] of [
    [[rejected],['reply','post'],true],
    [[rejected,rejected],['reply','post','send'],true],
    [[unknown],['reply'],false],
    [[rejected,unknown],['reply','post'],false],
  ]){
    const h=fixture(t,{failures});
    await h.msg('只处理一次');await h.settle();
    assert.deepEqual(h.sends.map(s=>s.method),methods);
    if(methods.includes('post'))assert.equal(h.sends[1].json,h.sends[0].json);
    if(methods.includes('send'))assert.equal(h.sends.at(-1).text,answer);
    assert.equal(h.events.includes('result_delivered'),delivered);
    if(!delivered){
      assert(h.events.includes('send_error'));
      await h.msg('/结果');
      assert.equal(h.sends.length,methods.length+1);
      assert.match(h.sends.at(-1).json??h.sends.at(-1).text,/检查结果/);
    }
    assert.equal(h.tasks.length,1);
  }
});

test('parentId resolves only cached user and bot messages from the current thread',async t=>{
  const h=fixture(t);
  await h.msg('private-fixture 原问题',{messageId:'om_original'});await h.settle();
  const bot=h.sends[0].messageId;
  await h.msg('解释问题',{parentId:'om_original'});await h.settle();
  assert.match(h.tasks.at(-1).text,/飞书引用.*private-fixture.*解释问题/s);
  await h.msg('解释答案',{parentId:bot});await h.settle();
  assert.match(h.tasks.at(-1).text,/飞书引用.*检查结果.*解释答案/s);
  await h.msg('/新建');
  await h.msg('新会话');await h.settle();
  assert.notEqual(h.bridge.id,'thread-1');
  for(const parentId of [bot,'om_original','om_missing']){
    await h.msg('跨会话引用',{parentId});await h.settle();
    assert.match(h.sends.at(-1).text,/没找到.*引用|过期/);
  }
  assert.equal(h.tasks.length,4);
  assert.deepEqual(readdirSync(h.inbox),[]);
});

test('a fresh follow-up cannot revive an expired Feishu quote',async t=>{
  const h=fixture(t);
  await h.msg('旧内容',{messageId:'om_old'});await h.settle();
  const later=Date.now()+24*3600000+1000;
  t.mock.method(Date,'now',()=>later);
  await h.msg('过期后再问',{parentId:'om_old'});await h.settle();
  assert.equal(h.tasks.length,1);
  assert.match(h.sends.at(-1).text,/过期/);
});

test('Feishu screenshots and files join their caption, reuse validated cache, and reject modified copies',async t=>{
  const h=fixture(t);
  await h.msg('',image);await h.msg('',file);
  await h.msg('分析这组文件',{messageId:'om_caption'});await h.settle();
  assert.deepEqual(h.downloads.map(d=>[d.id,d.media.key]),[['om_screen','img_mock'],['om_log','file_mock']]);
  assert.equal(h.tasks.length,1);
  assert.equal(h.sends.at(-1).parent,'om_caption');
  const [task]=h.tasks;
  assert.match(task.text,/飞书附件.*report\.log.*分析这组文件/s);
  assert.deepEqual(task.attachments.map(a=>[a.kind,a.channel]),[['image','feishu'],['file','feishu']]);
  const [screen,log]=task.attachments;
  assert.deepEqual(readFileSync(screen.path),png);
  assert.deepEqual(readFileSync(log.path),h.files.get('file_mock'));
  for(const {path} of task.attachments){
    assert.equal(dirname(path),h.inbox);
    assert.equal(statSync(path).mode&0o077,0);
  }
  assert.equal(readdirSync(h.inbox).length,2);
  await h.msg('再看一下截图',{parentId:'om_screen'});await h.settle();
  const quoted=h.tasks.at(-1).attachments;
  assert.equal(quoted.length,1);assert.equal(quoted[0].path,screen.path);assert.equal(quoted[0].quoted,true);
  writeFileSync(log.path,'changed');
  await h.msg('再看一下日志',{parentId:'om_log'});await h.settle();
  assert.equal(h.tasks.length,2);assert.match(h.sends.at(-1).text,/引用/);
  assert.equal(h.downloads.length,2);
  await h.msg('/清理附件');
  assert.deepEqual(readdirSync(h.inbox),[]);
});

test('sensitive or malformed attachments discard the whole batch including prior downloads',async t=>{
  const h=fixture(t);
  h.files.set('file_mock',Buffer.from('password=private-fixture'));
  await h.msg('',image);await h.msg('',file);await h.msg('分析');await h.settle();
  assert.match(h.sends.at(-1).text,/凭据|脱敏/);
  assert.deepEqual(readdirSync(h.inbox),[]);
  h.files.set('img_mock',Buffer.from('not a valid screenshot'));
  await h.msg('',{...image,messageId:'om_fake'});await h.msg('描述图片');await h.settle();
  assert.match(h.sends.at(-1).text,/图片/);
  assert.deepEqual(readdirSync(h.inbox),[]);
  assert.equal(h.tasks.length,0);
  assert.doesNotMatch(JSON.stringify(h.sends),/private-fixture/);
});

test('untrusted, mismatched and unsupported attachments never reach the downloader or agent',async t=>{
  const h=fixture(t);
  for(const fields of [{senderId:'ou_other'},{chatType:'group'},{createTime:Date.now()-181000},
    {rawContentType:'file'},{senderType:'app'}])await h.msg('',{...image,...fields});
  await h.msg('',{kind:'unsupported',rawContentType:'audio'});
  await h.settle();
  assert.equal(h.sends.length,1);
  assert.match(h.sends[0].text,/不支持/);
  assert.equal(h.downloads.length+h.tasks.length,0);
  const other=fixture(t,{engine:'antigravity'});
  await other.msg('',attachment('om_zip','file','file_mock','archive.zip'));await other.settle();
  assert.equal(other.downloads.length+other.tasks.length,0);
  assert.match(other.sends[0].text,/Codex/);
  await other.msg('',image);await other.msg('识别这张图');await other.settle();
  assert.equal(other.tasks.length,1);
  assert.equal(other.tasks[0].attachments[0].kind,'image');
  assert.equal(other.bridge.id,undefined);
  assert.deepEqual(readdirSync(other.inbox),[]);
});

test('Feishu post text can ask a question, but posts and quotes cannot approve, stop or switch threads',async t=>{
  let granted;
  const h=fixture(t,{run:async x=>{
    granted=await x.onApproval({kind:'command',cwd:x.cwd,command:'pwd'});
    return '已结束';
  }});
  const post={rawContentType:'post'};
  await h.msg('普通富文本提问',post);
  await until(()=>h.bridge.pending?.delivered);
  const p=h.bridge.pending;
  assert.equal(h.tasks[0].text,'普通富文本提问');
  for(const patch of [post,{parentId:p.messageId}]){
    for(const text of ['批准 '+p.code,'拒绝 '+p.code,'/停止','/新建']){
      await h.msg(text,patch);
      assert.equal(h.bridge.pending,p);
      assert.equal(granted,undefined);
    }
  }
  assert.equal(h.cards.length,1);
  await h.msg('拒绝 '+p.code);await h.settle();
  assert.equal(granted,false);
  assert.equal(h.tasks.length,1);
});
