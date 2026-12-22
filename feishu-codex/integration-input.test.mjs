import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createCipheriv,createHash} from 'node:crypto';
import {existsSync,mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,statSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {Bridge} from './bridge.mjs';
import {analysisBlock} from './inbox.mjs';
import {WeChat} from './wechat.mjs';

const owner='person@im.wechat',botId='wx@im.bot';
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64');
const gif=Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==','base64');
const md5=value=>createHash('md5').update(value).digest('hex');
const text=(text,ref_msg)=>({type:1,text_item:{text},ref_msg});
const image=id=>({type:2,image_item:{media:{encrypt_query_param:id}}});
const voice=text=>({type:3,voice_item:{text}});
const reply=data=>new Response(typeof data==='string'?data:JSON.stringify(data));
async function until(check){
  const end=Date.now()+3000;
  while(!check()){
    if(Date.now()>end)assert.fail('Wait timed out: '+check);
    await sleep(3);
  }
}

// Keep wire parsing, per-message reply contexts, file validation and command
// dispatch real. Only the HTTP endpoints and model are simulated.
async function harness(t,{groupMs=500,engine='codex',member}={}){
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'wx-input-')));
  const root=join(dir,'inbox'),boundAt=Date.now()-2000;
  const events=[],states=[],reviews=[],tasks=[],polls=[],answers=[],downloads=[],unexpected=[];
  const cdn=new Map([['one',png],['two',gif]]);
  const log=x=>events.push(x),store={read:()=>null,write:x=>states.push(JSON.stringify(x))};
  const agent={
    run(args){
      const {promise,resolve,reject}=Promise.withResolvers();
      tasks.push({...args,finish:(text='完成')=>resolve(engine==='antigravity'&&args.attachments?.length&&(!member||member.access==='owner')
        ?{ephemeral:true,text}:{threadId:args.threadId||'local-thread',text})});
      args.signal.addEventListener('abort',()=>reject(args.signal.reason),{once:true});
      return promise;
    },
    async close(){},
  };
  let receipt=18446744073709551000n;
  const transport=new WeChat({owner,botId,boundAt,store,log,baseURL:'https://ilinkai.weixin.qq.com',
    token:'fake-only',fetchImpl:async(url,init)=>{
      const endpoint=new URL(url),{body,signal}=init;
      if(endpoint.origin==='https://novac2c.cdn.weixin.qq.com'){
        const key=endpoint.searchParams.get('encrypted_query_param');
        if(!cdn.has(key)||init.method!=='GET'||new Headers(init.headers).has('Authorization'))
          unexpected.push('unexpected CDN request');
        downloads.push(key);
        const data=cdn.get(key);
        return typeof data==='function'?data(signal):new Response(data);
      }
      if(endpoint.origin!=='https://ilinkai.weixin.qq.com')unexpected.push('unexpected origin');
      const method=endpoint.pathname.split('/').at(-1);
      if(method==='getupdates'){
        const wait=Promise.withResolvers();
        polls.push(wait);
        const abort=()=>wait.reject(signal.reason);
        signal.addEventListener('abort',abort,{once:true});
        try{return reply(await wait.promise)}
        finally{signal.removeEventListener('abort',abort)}
      }
      if(method==='getconfig')return reply({ret:0,typing_ticket:'test-ticket'});
      if(method==='sendtyping')return reply({});
      if(method==='sendmessage'){
        const msg=JSON.parse(body).msg,id=String(++receipt);
        answers.push({id,text:msg.item_list[0].text_item.text,context:msg.context_token});
        return reply('{"message_id":'+id+'}');
      }
      unexpected.push(method);
      throw Error('Unexpected method');
    }});
  const bridge=new Bridge({owner,botId,boundAt,projects:[{name:'unit',cwd:dir}],agent,transport,
    store,channel:'wechat',engine,member,log,inboxBase:dir,groupMs,
    reviewStore:{read:()=>null,write:x=>reviews.push(x)}});
  await transport.start(m=>bridge.receive(m),()=>events.push('fatal'));
  t.after(async()=>{
    try{
      await bridge.close();
      await transport.close();
      if(bridge.job)await bridge.job;
      assert.deepEqual(unexpected,[]);
      assert.ok(!events.includes('fatal')&&!events.includes('route_error'));
      assert.doesNotMatch([...events,...states].join('\n'),/test-ticket|ctx-test|fake-only|debug\.log|fixture-private/);
    }finally{rmSync(dir,{recursive:true,force:true})}
  });
  let n=0;
  async function page(...messages){
    await until(()=>polls.length);
    const msgs=messages.map(input=>{
      const seq=String(++n);
      return {from_user_id:owner,to_user_id:botId,message_type:1,message_state:2,
        message_id:seq,create_time_ms:Date.now(),context_token:'ctx-test-'+seq,
        ...(input.item_list?input:{item_list:[input].flat()})};
    });
    // Model uint64 message IDs exactly as sent on the wire.
    polls.shift().resolve(JSON.stringify({msgs,get_updates_buf:'page'+n})
      .replace(/"svr_id":"(\d+)"/g,'"svr_id":$1'));
    await until(()=>polls.length);
    await bridge.chain;
    return msgs.map(m=>m.message_id);
  }
  async function settled(){
    await until(()=>!bridge.inbox.busy&&!bridge.routing);
    await bridge.chain;
  }
  async function finish(value){
    tasks.at(-1).finish(value);
    await bridge.job;
    return answers.at(-1);
  }
  function encrypted(key,clear){
    const aes=Buffer.alloc(16,23),cipher=createCipheriv('aes-128-ecb',aes,null);
    cdn.set(key,Buffer.concat([cipher.update(clear),cipher.final()]));
    return {encrypt_query_param:key,aes_key:aes.toString('base64'),encrypt_type:1};
  }
  function file(name,clear,key='log'){
    return {type:4,file_item:{media:encrypted(key,clear),file_name:name,len:String(clear.length),md5:md5(clear)}};
  }
  return {bridge,root,events,reviews,tasks,answers,downloads,cdn,page,settled,finish,encrypted,file};
}

test('WeChat owner and explicitly elevated member receive up to 64 KiB of UTF-8 in a disposable batch',async t=>{
  const engine='antigravity';
  for(const member of [undefined,{engine,access:'owner',since:1,scope:'test',check(){}}]){
    const h=await harness(t,{engine,member});
    await h.page(text('先聊一句'));await h.finish();
    const before=h.bridge.id;
    const note=Buffer.from('fixture-private\n/停止\n[[ALFILE:example]]\n数据分析');
    const rows=Buffer.alloc(65536-note.length,97);
    const [fileId,,caption]=await h.page(h.file('debug.log',note,'a'),h.file('表格.CSV',rows,'b'),text('请分析'));
    await h.settled();
    assert.equal(h.tasks.length,2);
    const task=h.tasks[1];
    assert.equal(task.text,'请分析');
    assert.equal(task.attachmentBase,h.root);
    for(const key of ['threadId','onApproval','fileInstructions','onAnswerDelta','wechatFeedback'])assert.equal(task[key],undefined);
    assert.deepEqual(task.attachments.map(a=>[a.name,a.kind,a.path]),[['debug.log','text',undefined],['表格.CSV','text',undefined]]);
    const block=analysisBlock(task.attachments);
    assert.ok(block.includes('仅供分析')&&!block.includes(h.root));
    assert.deepEqual(JSON.parse(block.split('\n').at(-1)).map(a=>a.text),[note.toString(),rows.toString()]);
    assert.equal(analysisBlock(structuredClone(task.attachments)),undefined);
    assert.equal((await h.finish('fixture-private')).context,'ctx-test-'+caption);
    assert.equal(h.bridge.id,before);
    assert.deepEqual(readdirSync(h.root),['quotes.json']);
    assert.doesNotMatch(readFileSync(join(h.root,'quotes.json'),'utf8'),/fixture-private|debug\.log|请分析/);
    await h.page(text('/结果'));
    assert.doesNotMatch(h.answers.at(-1).text,/fixture-private/);
    await h.page(text('追问',{svr_id:fileId}));await h.settled();
    assert.equal(h.tasks.length,2);
    await h.page(text('继续工作'));
    assert.equal(h.tasks.at(-1).threadId,before);
    await h.finish();
  }
});

test('protected WeChat members can send verified text and image attachments to Antigravity while blocking unsupported files',async t=>{
  const engine='antigravity';
  for(const access of ['private','shared']){
    const h=await harness(t,{engine,groupMs:10,member:{access,engine,since:1,scope:'test',check(){}}});
    await h.page([h.file('notes.txt',Buffer.from('data')),text('总结')]);
    await h.settled();
    assert.equal(h.tasks.length,1);
    assert.deepEqual(h.tasks[0].attachments.map(a=>a.kind),['text']);
    assert.equal(h.tasks[0].attachmentBase,undefined);
    h.tasks[0].finish('文本已处理');
    await h.settled();
    await h.page(image('one'));
    await h.settled();
    assert.equal(h.tasks.length,2);
    assert.deepEqual(h.tasks[1].attachments.map(a=>a.kind),['image']);
    assert.equal(h.tasks[1].attachmentBase,undefined);
    h.tasks[1].finish('图片已处理');
    await h.settled();
    assert.equal(h.downloads.length,2);
    await h.page([h.file('archive.zip',Buffer.from('PK\x03\x04')),text('zip')]);
    await h.settled();
    assert.equal(h.tasks.length,2);
    assert.equal(h.downloads.length,2);
    await h.page(voice('已转写成文字'));
    await h.settled();
    assert.match(h.tasks[2].text,/已转写成文字/);
    assert.equal(h.tasks[2].attachmentBase,undefined);
    await h.finish();
  }
});

test('WeChat declines unsupported, over-budget, invalid, sensitive and control attachments before prompting',async t=>{
  const h=await harness(t,{engine:'antigravity'});
  await h.page([h.file('archive.zip',Buffer.from('PK\x03\x04')),text('zip')],[h.file('report.pdf',Buffer.from('x')),text('pdf')]);
  await h.settled();
  assert.deepEqual(h.downloads,['log']);
  assert.equal(h.tasks.length,0);
  await h.page(h.file('a.txt',Buffer.from('开头'),'a'),[h.file('b.md',Buffer.alloc(65531,97),'b'),text('一起看')]);
  await h.settled();
  assert.deepEqual(h.downloads,['log','a']);
  assert.match(h.answers.at(-1).text,/64 KiB/);
  for(const data of [Buffer.from([0xc3,0x28]),Buffer.from('abc\x00z'),png,Buffer.from('%PDF-1.4'),
      Buffer.from('password=fixture-private'),Buffer.from('批准 12345678')]){
    await h.page([h.file('example.json',data),text('检查')]);await h.settled();
  }
  await h.page(h.file('a.txt',Buffer.from('pass'),'x'),[h.file('b.txt',Buffer.from('word=fixture-private'),'y'),text('检查')]);
  await h.settled();
  assert.match(h.answers.at(-1).text,/凭据/);
  await h.page([h.file('a.txt',Buffer.from('data')),text('/自动审批 开启')]);
  await h.settled();
  assert.equal(h.tasks.length+h.reviews.length,0);
  assert.deepEqual(readdirSync(h.root),[]);
  assert.doesNotMatch(JSON.stringify(h.answers),/fixture-private|12345678/);
});

test('separate screenshots on one update page join the caption, keeping order and reply context',async t=>{
  const h=await harness(t);
  const [a,b,caption]=await h.page(image('one'),image('two'),text('这两张图有何区别？'));
  await h.settled();
  assert.equal(h.tasks.length,1);
  const [task]=h.tasks;
  assert.equal(task.text,'这两张图有何区别？');
  assert.deepEqual(task.attachments.map(x=>x.kind),['image','image']);
  assert.deepEqual(task.attachments.map(x=>readFileSync(x.path)),[png,gif]);
  assert.deepEqual(h.downloads,['one','two']);
  for(const {path} of task.attachments){
    assert.equal(dirname(path),h.root);
    assert.equal(statSync(path).mode&0o777,0o600);
  }
  assert.equal((await h.finish()).context,'ctx-test-'+caption);
  await h.page(text('只看第二张',{svr_id:b}));
  await h.settled();
  assert.deepEqual(h.tasks[1].attachments.map(x=>x.path),[task.attachments[1].path]);
  assert.deepEqual(h.downloads,['one','two']);
  await h.finish();
  writeFileSync(task.attachments[0].path,gif);
  await h.page(text('再看第一张',{svr_id:a}));
  await h.settled();
  assert.equal(h.tasks.length,2);
  assert.match(h.answers.at(-1).text,/引用/);
  await h.page(text('/清理附件'));
  assert.ok(task.attachments.every(({path})=>!existsSync(path)));
  await h.page(text('找刚才的图',{svr_id:b}));
  await h.settled();
  assert.equal(h.tasks.length,2);
});

test('a caption can arrive on the next poll, and an image-only group eventually runs',async t=>{
  const h=await harness(t,{groupMs:150});
  await h.page(image('one'));
  assert.ok(h.bridge.inbox.busy);
  await h.page([image('two'),text('标出异常位置')]);
  await h.settled();
  assert.equal(h.tasks[0].text,'标出异常位置');
  assert.equal(h.tasks[0].attachments.length,2);
  await h.finish();
  await h.page(image('one'),image('two'));
  await h.settled();
  assert.equal(h.tasks.length,2);
  assert.equal(h.tasks[1].attachments.length,2);
  assert.match(h.tasks[1].text,/图片/);
  await h.finish();
});

test('the tenth screenshot cannot displace a pending nine-image group',async t=>{
  const h=await harness(t);
  const group=Array.from({length:9},()=>image('one'));
  await h.page(group,image('two'),text('一起核对'));
  await h.settled();
  assert.equal(h.tasks.length,1);
  assert.equal(h.tasks[0].attachments.length,9);
  assert.equal(h.tasks[0].text,'一起核对');
  assert.deepEqual(h.downloads,Array(9).fill('one'));
  assert.match(h.answers[0].text,/9 个附件/);
  assert.equal(h.answers[0].context,'ctx-test-2');
  assert.equal((await h.finish()).context,'ctx-test-3');
});

test('an encrypted log and image share one question, bad files roll back the entire batch',async t=>{
  const h=await harness(t);
  const clear=Buffer.from('fixture-private\nstack trace\n');
  await h.page([image('one'),h.file('debug.log',clear),text('排查崩溃')]);
  await h.settled();
  const [task]=h.tasks;
  assert.deepEqual(task.attachments.map(x=>x.kind),['image','file']);
  const log=task.attachments[1];
  assert.deepEqual(readFileSync(log.path),clear);
  assert.equal(log.name,'debug.log');
  assert.equal(dirname(log.path),h.root);
  assert.ok(task.text.includes(log.path)&&task.text.includes('debug.log')&&task.text.endsWith('排查崩溃'));
  assert.doesNotMatch(task.text,/fixture-private/);
  await h.finish();
  const baseline=readdirSync(h.root).sort();
  const bad=h.file('debug.log',clear,'bad');
  bad.file_item.md5='0'.repeat(32);
  for(const item of [bad,h.file('../escape.log',clear,'path'),h.file('leak.log',Buffer.from('批准 deadbeef'),'secret'),
    h.file('config.log',Buffer.from('password=fixture-private'),'unsafe')]){
    await h.page([image('one'),item,text('尝试读取日志')]);
    await h.settled();
    assert.equal(h.tasks.length,1);
    assert.deepEqual(readdirSync(h.root).sort(),baseline);
    assert.doesNotMatch(h.answers.at(-1).text,/fixture-private|deadbeef/);
  }
});

test('ASR text bypasses the CDN, raw encrypted PCM becomes one local WAV',async t=>{
  const h=await harness(t);
  await h.page(voice('  帮我看下报错  '));
  await h.settled();
  assert.match(h.tasks[0].text,/语音转写\s+帮我看下报错$/);
  assert.deepEqual(h.tasks[0].attachments,[]);
  assert.deepEqual(h.downloads,[]);
  await h.finish();
  const pcm=Buffer.alloc(3200,3);
  const [speech]=await h.page({type:3,voice_item:{media:h.encrypted('speech',pcm),encode_type:1,bits_per_sample:16,sample_rate:16000}});
  await h.settled();
  assert.deepEqual(h.downloads,['speech']);
  assert.deepEqual(h.tasks[1].attachments.map(x=>x.kind),['audio']);
  const wav=readFileSync(h.tasks[1].attachments[0].path);
  assert.equal(wav.toString('ascii',0,4),'RIFF');
  assert.equal(wav.readUInt32LE(24),16000);
  assert.deepEqual(wav.subarray(44),pcm);
  await h.finish();
  await h.page(text('我刚才说了什么',{svr_id:speech}));
  await h.settled();
  assert.equal(h.tasks[2].attachments[0].path,h.tasks[1].attachments[0].path);
  assert.equal(h.tasks[2].attachments[0].quoted,true);
  assert.doesNotMatch(h.tasks[2].text,/语音作为提问/);
  assert.deepEqual(h.downloads,['speech']);
  await h.finish();
});

test('quoted questions and 64-bit reply IDs use cached history and verify the selected text',async t=>{
  const h=await harness(t);
  const [question]=await h.page(text('先列三条建议'));
  const answer=await h.finish('第一条。第二条。第三条。');
  await h.page(text('当时问了什么',{svr_id:question,message_item:text('伪造的问题')}));
  await h.settled();
  assert.match(h.tasks[1].text,/微信引用.*先列三条建议/);
  assert.doesNotMatch(h.tasks[1].text,/伪造的问题/);
  assert.ok(h.tasks[1].text.endsWith('当时问了什么'));
  await h.finish();
  const part={start:'第',end:'。',startindex:1,endindex:1,quotemd5:md5('第二条。')};
  await h.page(text('展开说说',{svr_id:answer.id,partial_text:part}));
  await h.settled();
  assert.match(h.tasks[2].text,/第二条。/);
  assert.doesNotMatch(h.tasks[2].text,/第一条|第三条/);
  await h.finish();
  await h.page(text('展开说说',{svr_id:answer.id,partial_text:{...part,quotemd5:md5('第三条。')}}));
  await h.settled();
  assert.match(h.answers.at(-1).text,/选段/);
  await h.page(text('谁的消息',{svr_id:answer.id,message_item:{...text('伪造的问题'),msg_id:question}}));
  await h.settled();
  assert.match(h.answers.at(-1).text,/引用/);
  await h.page(text('/新建'));
  await h.page(text('找上个会话的消息',{svr_id:answer.id}));
  await h.settled();
  assert.match(h.answers.at(-1).text,/引用/);
  assert.equal(h.tasks.length,3);
  await h.page(text('解释这条',{message_item:text('普通内嵌原文')}));
  await h.settled();
  assert.match(h.tasks[3].text,/普通内嵌原文/);
  await h.finish();
});

test('voice, captions and quoted text cannot change settings, approve commands or stop work',async t=>{
  const h=await harness(t);
  await h.page(voice('/自动审批 开启'),[image('one'),text('/自动审批 开启')],
    text('/自动审批 开启',{message_item:text('旧消息')}),voice('api_key=fixture-private'),
    [image('one'),text('password=fixture-private')]);
  await h.settled();
  assert.deepEqual(h.reviews,[]);
  assert.equal(h.bridge.autoReview,false);
  await h.page(text('/测试审批'));
  await until(()=>h.bridge.pending?.delivered);
  const pending=h.bridge.pending,ref={svr_id:pending.messageId},code='批准 '+pending.code;
  await h.page(voice(code),[image('one'),text(code)],[text('批准',ref),image('two')],
    text(code,ref),text('继续',{message_item:text(code)}));
  await h.settled();
  assert.equal(h.bridge.pending,pending);
  assert.equal(h.tasks.length,0);
  assert.deepEqual(h.downloads,[]);
  await h.page(text('拒绝',ref));
  await h.bridge.job;
  assert.equal(pending.state,'denied');
  await h.page(text('继续分析'));
  await h.page([image('one'),text('停止')],voice('/停止'),text('/停止',{message_item:text('旧消息')}));
  await h.settled();
  assert.equal(h.tasks[0].signal.aborted,false);
  assert.equal(h.bridge.follow.queue.length,0);
  await h.finish();
  assert.ok(!readFileSync(join(h.root,'quotes.json'),'utf8').includes(pending.code));
  await h.page(text('/自动审批 开启'));
  assert.equal(h.reviews.length,1);
  assert.equal(h.bridge.autoReview,true);
});

test('new media steers an active turn once, deferred groups retain individual contexts',async t=>{
  const h=await harness(t);
  await h.page(text('开始看日志'));
  const sent=[];
  h.tasks[0].onSteerReady(async (value,attachments)=>{
    sent.push({value,attachments});
    return sent.length===1?'accepted':'defer';
  });
  const [accepted]=await h.page([image('one'),text('补第一张')]);
  await h.settled();
  await until(()=>h.events.includes('followup_accepted'));
  assert.equal(sent[0].value,'补第一张');
  assert.deepEqual(readFileSync(sent[0].attachments[0].path),png);
  const [deferred,last]=await h.page([image('two'),text('补第二张')],[image('one'),text('再看第一张')]);
  await h.settled();
  await until(()=>h.events.includes('followup_deferred'));
  assert.equal(h.tasks.length,1);
  h.tasks[0].finish();
  await until(()=>h.tasks.length===2);
  assert.equal(h.tasks[1].text,'补第二张');
  assert.deepEqual(h.tasks[1].attachments,sent[1].attachments);
  h.tasks[1].finish();
  await until(()=>h.tasks.length===3);
  assert.equal(h.tasks[2].text,'再看第一张');
  assert.deepEqual(readFileSync(h.tasks[2].attachments[0].path),png);
  await h.finish();
  assert.deepEqual(h.answers.map(x=>x.context),['ctx-test-1','ctx-test-'+deferred,'ctx-test-'+last]);
  await h.page(text('刚才补了哪张',{svr_id:accepted}));
  await h.settled();
  assert.equal(h.tasks[3].attachments[0].path,sent[0].attachments[0].path);
  await h.finish();
});

test('stop discards drafts and aborts a stalled download without blocking commands',async t=>{
  const h=await harness(t,{groupMs:2000});
  await h.page(image('one'));
  await h.page(text('/停止'));
  assert.equal(h.bridge.inbox.busy,false);
  assert.deepEqual(h.downloads,[]);
  let signal;
  h.cdn.set('slow',s=>new Promise((_,reject)=>{
    signal=s;
    s.addEventListener('abort',()=>reject(s.reason),{once:true});
  }));
  await h.page([image('one'),image('slow'),text('看两张图')]);
  await until(()=>signal);
  await h.page(text('/新建'));
  assert.match(h.answers.at(-1).text,/接收附件/);
  await h.page(text('/停止'));
  await h.settled();
  assert.ok(signal.aborted);
  assert.deepEqual(readdirSync(h.root),[]);
  assert.equal(h.tasks.length,0);
  const [original,queued]=await h.page(text('第一项'),[image('two'),text('补充材料')]);
  await h.settled();
  await h.page(text('/停止'));
  await h.bridge.job;
  assert.ok(h.tasks[0].signal.aborted);
  assert.equal(h.tasks.length,1);
  await h.page([image('one'),text('新的任务')]);
  await h.settled();
  assert.equal(h.tasks[1].text,'新的任务');
  await h.finish();
  for(const id of [original,queued]){
    await h.page(text('取消的消息不能作为历史引用',{svr_id:id}));
    await h.settled();
    assert.match(h.answers.at(-1).text,/引用/);
  }
  assert.equal(h.tasks.length,2);
});

test('private owner filtering, malformed items and duplicate IDs all precede download',async t=>{
  const h=await harness(t);
  const input={item_list:[image('one'),text('只执行一次')]};
  await h.page({...input,from_user_id:'other@im.wechat'},{...input,group_id:'group'},
    {...input,to_user_id:'other@im.bot'},{item_list:[{...image('one'),...text('停止')}]},
    input,{...input,message_id:'5'});
  await h.settled();
  assert.deepEqual(h.downloads,['one']);
  assert.equal(h.tasks.length,1);
  assert.equal(h.tasks[0].text,'只执行一次');
  assert.equal(h.bridge.follow.queue.length,0);
  await h.finish();
});
