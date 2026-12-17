import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,realpathSync,writeFileSync,linkSync,symlinkSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {Bridge} from './bridge.mjs';
import {WeChat} from './wechat.mjs';
import {taskProgress} from './progress.mjs';
import {createDecipheriv} from 'node:crypto';

async function until(pred){
  const end=Date.now()+2500;
  while(!pred()){
    if(Date.now()>end)assert.fail('wait timed out: '+pred.toString());
    await sleep(5);
  }
}
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aSEAAAAASUVORK5CYII=','base64');
const response=x=>new Response(JSON.stringify(x));
async function setup(t){
  const cwd=realpathSync(mkdtempSync(join(tmpdir(),'agentlink-outgoing-')));
  const config={botId:'test@im.bot',owner:'me@im.wechat',boundAt:Date.now()-3000};
  const pending=[],events=[],messages=[],api=[],uploads=[],tasks=[];
  const store={read:()=>null,write:()=>{}};
  const log=e=>events.push(e);
  const transport=new WeChat({...config,token:'offline',baseURL:'https://ilinkai.weixin.qq.com',store,log,
    fetchImpl:async(url,opts)=>{
      if(url.endsWith('/getupdates')){
        const page=Promise.withResolvers();
        pending.push(page);
        const abort=()=>page.reject(opts.signal.reason);
        opts.signal.addEventListener('abort',abort,{once:true});
        try{return response(await page.promise)}finally{opts.signal.removeEventListener('abort',abort)}
      }
      if(url.startsWith('https://novac2c.cdn.weixin.qq.com/')){
        uploads.push(opts);
        return new Response('',{headers:{'x-encrypted-param':'ok'}});
      }
      const p=JSON.parse(opts.body);
      if(url.endsWith('/getuploadurl')){api.push(p);return response({upload_param:'offline'})}
      if(url.endsWith('/sendtyping'))return response({});
      if(url.endsWith('/getconfig'))return response({ret:0,typing_ticket:'fake_ticket'});
      if(url.endsWith('/sendmessage')){
        messages.push(p.msg);return response({message_id:String(1000+messages.length)});
      }
      throw Error('unexpected request');
    }});
  const agent={async run(a){
    const d=Promise.withResolvers();
    tasks.push({...a,finish:()=>d.resolve({threadId:'one',text:'答复'})});
    a.signal.addEventListener('abort',()=>setTimeout(()=>d.reject(a.signal.reason),40),{once:true});
    return d.promise;
  },async close(){}};
  const bridge=new Bridge({...config,projects:[{name:'mock',cwd}],store,agent,transport,log,
      engine:'codex',channel:'wechat',inboxBase:cwd,progressOptions:{delay:18,interval:50}});
  await transport.start(m=>bridge.receive(m),()=>events.push('fatal'));
  t.after(async()=>{
    await bridge.close();
    await bridge.job;
    await transport.close();
    rmSync(cwd,{recursive:true,force:true});
    assert.ok(!events.some(e=>['fatal','route_error'].includes(e)));
  });
  let n=0;
  async function send(text,quote){
    await until(()=>pending.length);
    const message_id=String(++n);
    const ref_msg=quote?{svr_id:quote}:undefined;
    pending.shift().resolve({get_updates_buf:'b'+n,msgs:[{from_user_id:config.owner,to_user_id:config.botId,
        message_type:1,message_id,create_time_ms:Date.now(),context_token:'context'+n,
        item_list:[{type:1,text_item:{text},ref_msg}]}]});
    await until(()=>pending.length);
    await bridge.chain;
  }
  return {cwd,bridge,events,messages,api,uploads,tasks,send};
}

for(const [name,data,image] of [['log 说明.log',Buffer.from('测试日志'),false],['screen.png',png,true],
  ['test-release.apk',Buffer.from('PK\x03\x04demo'),false]]){
  test('approved outbound '+name+' uses the original reply context and uploads the selected bytes once',async t=>{
    const h=await setup(t);
    mkdirSync(join(h.cwd,'build'));
    writeFileSync(join(h.cwd,'build',name),data);
    await h.send('/文件 build/'+name);
    await until(()=>h.bridge.pending?.delivered);
    assert.match(h.messages[0].item_list[0].text_item.text,/文件发送审批/);
    assert.equal(h.uploads.length,0);
    await h.send('批准','1001');
    await h.bridge.job;
    assert.equal(h.api.length,1);
    assert.equal(h.api[0].media_type,image?1:3);
    assert.equal(h.api[0].to_user_id,'me@im.wechat');
    assert.equal(h.uploads.length,1);
    assert.equal(h.uploads[0].headers.Authorization,undefined);
    assert.equal(h.messages.length,2);
    const m=h.messages[1],item=m.item_list[0];
    assert.equal(item.type,image?2:4);
    assert.equal(m.context_token,'context1');
    assert.equal(m.to_user_id,'me@im.wechat');
    const part=image?item.image_item:item.file_item;
    if(!image)assert.equal(part.file_name,name);
    const key=Buffer.from(Buffer.from(part.media.aes_key,'base64').toString(),'hex');
    const decipher=createDecipheriv('aes-128-ecb',key,null);
    assert.deepEqual(Buffer.concat([decipher.update(h.uploads[0].body),decipher.final()]),data);
    assert.ok(h.events.includes('file_sent'));
    assert.deepEqual(h.tasks,[]);
  });
}
test('paths outside project, hidden files, symlinks and hardlinks never produce an approval',async t=>{
  const h=await setup(t);
  writeFileSync(join(h.cwd,'private.txt'),'x');
  writeFileSync(join(h.cwd,'.hidden.txt'),'x');
  linkSync(join(h.cwd,'private.txt'),join(h.cwd,'hard.txt'));
  symlinkSync(join(h.cwd,'private.txt'),join(h.cwd,'link.txt'));
  for(const bad of ['hard.txt','link.txt','.hidden.txt','../private.txt','/tmp/private.txt']){
    await h.send('/文件 '+bad);
    assert.ok(!h.bridge.pending);
  }
  assert.equal(h.api.length,0);
});
test('denial, file change and likely secrets prevent uploads before any ticket request',async t=>{
  const h=await setup(t);
  const file=join(h.cwd,'test.log');
  for(const text of ['deny','change','auth_token=private','{"sessionid": "test"}','批准 01234567']){
    writeFileSync(file,text);
    await h.send('/文件 test.log');
    await until(()=>h.bridge.pending?.delivered);
    if(text==='change')writeFileSync(file,'changed bytes');
    await h.send((text==='deny'?'拒绝 ':'批准 ')+h.bridge.pending.code);
    await h.bridge.job;
    assert.equal(h.api.length,0);
    assert.equal(h.bridge.activity,'idle');
  }
});
test('long steps send paired iLink events under the same run as the answer, fast steps remain silent',async t=>{
  const h=await setup(t);
  await h.send('build');
  const hints=h.tasks[0].wechatFeedback;
  hints.commentary(hints.instructions.match(/\[\[AL:[a-f0-9]+:Progress\]\]/)[0]);
  const task=h.tasks[0];
  task.onTool({phase:'start',id:'small',name:'测试'});
  task.onTool({phase:'end',id:'small',status:'completed'});
  task.onTool({phase:'start',id:'private id',name:'secret text'});
  task.onTool({phase:'start',id:'local only',name:'构建'});
  await until(()=>h.messages.length===1);
  task.onTool({phase:'end',id:'local only',status:'completed'});
  task.finish();
  await h.bridge.job;
  assert.deepEqual(h.messages.map(x=>x.item_list[0].type),[11,12,1]);
  const [a,b]=h.messages.map(x=>x.item_list[0]);
  assert.equal(a.is_completed,false);
  assert.equal(b.is_completed,true);
  assert.equal(a.tool_call_start_item.tool_name,'构建');
  assert.equal(a.tool_call_start_item.tool_call_id,b.tool_call_result_item.tool_call_id);
  assert.equal(b.tool_call_result_item.status,'completed');
  assert.ok(h.messages.every(x=>x.context_token==='context1'&&x.run_id&&x.run_id===h.messages[0].run_id));
  assert.doesNotMatch(JSON.stringify(h.messages),/local only|private id|secret text/);
  await h.send('/进度 关闭');
  await h.send('another');
  assert.equal(h.tasks[1].onTool,undefined);
  h.tasks[1].finish();
  await h.bridge.job;
});
test('an immediate stop cancels the pending progress timer before the agent exits',async t=>{
  const h=await setup(t);
  await h.send('build');
  const hints=h.tasks[0].wechatFeedback;
  hints.commentary(hints.instructions.match(/\[\[AL:[a-f0-9]+:Progress\]\]/)[0]);
  h.tasks[0].onTool({phase:'start',id:'x',name:'构建'});
  await h.send('/停止');
  await h.bridge.job;
  assert.ok(h.messages.every(x=>x.item_list[0].type===1));
});
test('a failed native progress request disables progress only for the current turn',async()=>{
  const events=[];
  const p=taskProgress({progress:async()=>{throw Error('offline')}},x=>events.push(x),{delay:1});
  p.onTool({phase:'start',id:'x',name:'测试'});
  await until(()=>events.length);
  p.onTool({phase:'end',id:'x',status:'completed'});
  await p.close();
  assert.deepEqual(events,['progress_unavailable']);
});
