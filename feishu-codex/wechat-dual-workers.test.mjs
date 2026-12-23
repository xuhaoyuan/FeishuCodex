import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {existsSync, mkdtempSync, mkdirSync, realpathSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {storeState} from './bridge.mjs';

// Keep the real stdin boot, ownership checks, assignment files, workers,
// message deduplication and delivery. Only the model and iLink are simulated.
async function simulate(){
  const {pathToFileURL}=await import('node:url');
  const {join}=await import('node:path');
  const {existsSync,writeFileSync}=await import('node:fs');
  const {setTimeout:delay}=await import('node:timers/promises');
  const entry=pathToFileURL(process.argv[1]);
  const {Codex}=await import(new URL('./codex.mjs',entry));
  const role=process.env.AGENTLINK_MEMBER_ID?'second':'primary';
  const peer=role==='primary'?'second':'primary';
  const owner=role+'@im.wechat',bot=role+'@im.bot';
  const semantic=process.env.TEST_MODE==='semantic',query='昨天讨论的方案推进到哪一步了';
  let polls=0,answered=false,board=false,finished=false,requested=false;
  const waitFor=async fn=>{
    for(let i=0;i<350&&!fn();i++)await delay(10);
    if(!fn())throw Error('worker timeout');
  };
  if(semantic){
    const {AssistantThreads}=await import(new URL('./assistant-threads.mjs',entry));
    const {AssistantModel}=await import(new URL('./assistant-model.mjs',entry));
    const all=['primary','second'].map(who=>({cwd:join(process.env.HOME,who),id:who+'-id',
      title:'方案-'+who,updatedAt:Math.floor(Date.now()/1000)-5,status:'idle'}));
    const mine=all.find(row=>row.id===role+'-id');
    AssistantThreads.prototype.scan=async({projects})=>{
      if(!requested||!projects.includes(mine.cwd)){
        writeFileSync(join(process.env.HOME,'unexpected-scan-'+role),'unexpected');
        throw Error('passive account inspected background data');
      }
      return {rows:all};
    };
    AssistantThreads.prototype.read=async({cwd,threadId})=>{
      if(cwd!==mine.cwd||threadId!==mine.id)throw Error('cross-account read');
      return {...mine,lastTurnId:'head',turns:[{id:'head',user:'方案进展',assistant:'计划-'+role}]};
    };
    AssistantModel.prototype.decide=async({data})=>{
      if(data.request!==query)throw Error('wrong query');
      if(data.candidates?.length===1&&data.candidates[0].label.includes(mine.title))
        return {action:'summary',targets:[data.candidates[0].ref]};
      if(data.sessions?.length===1&&data.sessions[0].final==='计划-'+role)return {text:'进展-'+role};
      throw Error('incorrect selection');
    };
  }
  Codex.prototype.run=async({cwd,text,threadId,assistantInstructions})=>{
    if(cwd!==process.env.EXPECTED_PROJECT)throw Error('wrong route');
    if(semantic&&text===query&&threadId===role+'-turn'){
      requested=true;
      writeFileSync(join(process.env.HOME,'query-'+role),'ready',{flag:'wx'});
      await waitFor(()=>existsSync(join(process.env.HOME,'query-'+peer)));
      const marker=assistantInstructions?.match(/\[\[ALASSIST:[0-9a-f]{32}\]\]/)?.[0];
      if(!marker)throw Error('missing on-demand action');
      return {threadId,text:marker};
    }
    if(text!=='你好')throw Error('unexpected local request');
    writeFileSync(join(process.env.HOME,'ready-'+role),'ready',{flag:'wx'});
    await waitFor(()=>existsSync(join(process.env.HOME,'ready-'+peer)));
    return {threadId:role+'-turn',text:'local-'+role};
  };
  const data=obj=>new Response(JSON.stringify(obj));
  globalThis.fetch=async(url,opts)=>{
    if(url.endsWith('/getupdates')){
      if(++polls===1){
        const row={from_user_id:owner,to_user_id:bot,message_type:1,message_state:2,message_id:1,
          context_token:'ctx-'+role,create_time_ms:Date.now(),item_list:[{type:1,text_item:{text:'你好'}}]};
        return data({ret:0,msgs:[{...row,from_user_id:peer+'@im.wechat'},row,row]});
      }
      if(polls===2){
        await waitFor(()=>answered);
        await delay(40);
        const text=semantic&&role==='primary'?'/分配 项目乙 给 副号':'/分工';
        return data({ret:0,msgs:[{from_user_id:owner,to_user_id:bot,message_id:2,create_time_ms:Date.now(),
          message_type:1,context_token:'board-'+role,item_list:[{type:1,text_item:{text}}]}]});
      }
      if(semantic&&polls===3){
        await waitFor(()=>board&&existsSync(join(process.env.HOME,'assigned')));
        // Cross the first background tick while both accounts are on-demand.
        await delay(3100);
        return data({ret:0,msgs:[{from_user_id:owner,to_user_id:bot,message_id:3,create_time_ms:Date.now(),
          message_type:1,context_token:'query-'+role,item_list:[{type:1,text_item:{text:query}}]}]});
      }
      if(semantic)await waitFor(()=>finished);
      await delay(250);
      return data({ret:-14});
    }
    if(!url.endsWith('/sendmessage'))return data({ret:0});
    const {msg}=JSON.parse(opts.body);
    const text=msg.item_list[0].text_item.text;
    if(text==='local-'+role)answered=true;
    if(msg.context_token==='board-'+role)board=true;
    if(role==='primary'&&text.includes('分工已更新'))writeFileSync(join(process.env.HOME,'assigned'),'ready');
    if(msg.context_token==='query-'+role)finished=true;
    process.stdout.write(JSON.stringify({to:msg.to_user_id,context:msg.context_token,text})+'\n');
    return data(msg.context_token?{ret:0}:{errcode:4001});
  };
  await import(entry);
}

test('two live WeChat workers route simultaneous greetings, welcome retries and assignment requests to their own phone',t=>pair(t,false));
test('two live on-demand workers resolve simultaneous AI-directed queries after idle without sharing conversations',t=>pair(t,true));

async function pair(t,semantic){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'agentlink-workers-')));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const make=path=>{mkdirSync(path,{recursive:true,mode:0o700});return path};
  const uuid=()=>randomUUID().toUpperCase();
  const root=make(join(home,'AgentLink')),wx=make(join(root,'wechat'));
  const memberID=uuid(),memberDir=make(join(wx,'members',memberID));
  const since=Date.now()-60000;
  const shared={enabled:true,expired:false,engine:'codex',assistantMode:true,assistantModeAt:since};
  if(semantic)Object.assign(shared,{assistantFollow:false,assistantAutoReply:false});
  const projects=[{name:'项目甲',cwd:make(join(home,'primary'))},{name:'项目乙',cwd:make(join(home,'second'))}];
  const a={...shared,key:uuid(),projects};
  const b={...shared,key:uuid(),projects:[{name:'本人',cwd:make(join(memberDir,'workspace'))},...projects],
    memberID,memberAccess:'owner',memberName:'副号',personalCodex:true,personalPrimaryKey:a.key};
  storeState(join(wx,'settings.json')).write(a);
  storeState(join(memberDir,'settings.json')).write(b);
  const run=async p=>{
    const role=p.memberID?'second':'primary';
    const base=make(join(wx,p.key));
    const cfg={...p,owner:role+'@im.wechat',botId:role+'@im.bot',token:'fake-token-'+role,
      assistantProfileKey:p.key,assistantName:p.memberName,boundAt:since-5000,welcome:true,
      baseURL:'https://ilinkai.weixin.qq.com',bin:join(home,'no-real-model')};
    const worker=spawn(process.execPath,['--input-type=module','-e','await ('+simulate.toString()+')()',
      fileURLToPath(new URL('./wechat-main.mjs',import.meta.url))],{cwd:home,timeout:semantic?16000:9000,env:{
        HOME:home,TEST_MODE:semantic?'semantic':'legacy',EXPECTED_PROJECT:p.projects[0].cwd,FEISHU_CODEX_PARENT:String(process.pid),
        AGENTLINK_WECHAT_HOME:base,AGENTLINK_LOCK_DIR:join(root,'locks'),AGENTLINK_MEMBER_ID:p.memberID}});
    let output='',error='';
    worker.stdout.on('data',chunk=>{output+=chunk});
    worker.stderr.on('data',chunk=>{error+=chunk});
    const done=new Promise((resolve,reject)=>{worker.on('error',reject);worker.on('close',resolve)});
    worker.stdin.end(JSON.stringify(cfg)+'\n');
    const code=await done;
    return {role,base,cfg,code,error,output};
  };
  for(const {role,base,cfg,code,error,output} of await Promise.all([run(a),run(b)])){
    const log=readFileSync(join(base,'service.log'),'utf8');
    assert.equal(code,23,error+log);
    const rows=output.trim().split('\n').map(line=>JSON.parse(line));
    assert.equal(rows.length,semantic?5:4,output+log);
    assert.ok(rows.every(r=>r.to===cfg.owner));
    assert.deepEqual(rows.map(r=>r.context),[undefined,'ctx-'+role,'ctx-'+role,'board-'+role,...(semantic?['query-'+role]:[])]);
    assert.match(rows[0].text,/微信已连接/);
    assert.equal(rows[0].text,rows[1].text);
    assert.equal(rows[2].text,'local-'+role);
    if(semantic&&role==='primary')assert.match(rows[3].text,/分工已更新/);
    else assert.ok(rows[3].text.includes('当前是'+(cfg.memberName??'主微信')));
    if(semantic){
      assert.ok(!existsSync(join(home,'unexpected-scan-'+role)));
      assert.ok(rows[4].text.includes('方案-'+role)&&rows[4].text.includes('进展-'+role),output+log);
      assert.ok(!rows[4].text.includes(role==='primary'?'second':'primary'));
      assert.doesNotMatch(output,/ALASSIST/);
    }
    assert.match(log,/welcome_deferred/);
    assert.match(log,/welcome_resubmitted/);
    assert.doesNotMatch(log,/fake-token|ctx-|@im\.|你好|assistant-check-failed|turn_error/);
    const state=storeState(join(base,'state.json')).read();
    assert.equal(state.channelThreads.wechat.codex[cfg.projects[0].cwd],role+'-turn');
  }
}
