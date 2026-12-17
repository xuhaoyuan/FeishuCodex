#!/usr/bin/env node
import { strict as assert } from 'node:assert';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Antigravity } from './antigravity.mjs';

const bin = fileURLToPath(import.meta.url);
if (process.argv[2] === 'acp') {
  // A local, deterministic ACP peer. No real agy binary, sessions, login or network.
  assert.deepEqual(process.argv.slice(2),['acp','--sandbox','--disable-telemetry']);
  assert.equal(process.env.LARK_APP_SECRET,undefined);
  assert.equal(process.env.GEMINI_API_KEY,undefined);
  const cwd=process.cwd();
  const load=cwd.includes('load-only'), unsupported=cwd.includes('no-list');
  const forkTest=cwd.includes('acp-fixture-fork-');
  const copy=join(cwd,'branch');
  const send=x=>console.log(JSON.stringify({jsonrpc:'2.0',...x}));
  let sessionId, promptId, scenario, approvals=0, mode='default';
  const offersAuto=cwd.includes('offer-auto');
  const modeConfig=()=>[{id:'mode',type:'select',options:[{value:'default'},{value:'auto'}],currentValue:mode}];
  const modeInfo=()=>{
    if(!offersAuto)return {modes:{currentModeId:mode}};
    mode=cwd.includes('already')?'auto':'default';
    return {modes:{currentModeId:mode,availableModes:[{id:'default'},{id:'auto'}]},
      ...(!cwd.includes('modes-only')?{configOptions:modeConfig()}:{})};
  };
  const update=(u,sid=sessionId)=>send({method:'session/update',params:{sessionId:sid,update:u}});
  const chunk=(text,type='agent_message_chunk',sid=sessionId)=>update({sessionUpdate:type,content:{type:'text',text}},sid);
  const done=(stopReason='end_turn')=>send({id:promptId,result:{stopReason}});
  const options=['allow_always','reject_always','reject_once','allow_once']
    .map((kind,i)=>({kind,optionId:'option-'+i,name:'option'}));
  const ask=(toolCall,extra={})=>send({id:'permission-'+(++approvals),method:'session/request_permission',
    params:{sessionId,toolCall:{toolCallId:'tool',...toolCall},options,...extra}});
  const command={toolCallId:'tool',kind:'execute',title:'not authoritative',rawInput:{command:'echo demo'}};
  const edit={kind:'edit',content:[{type:'diff',path:join(cwd,'a.txt'),oldText:'before',newText:'after'}]};
  const sessions=[
    {sessionId:'wrong',cwd:'/other/project',title:'wrong'},
    {sessionId:'multiple',cwd,additionalDirectories:['/another/project']},
    {sessionId:'old',cwd,title:'A\nB',updatedAt:'2026-01-01T00:00:00Z'},
  ];
  if(forkTest&&existsSync(copy)&&!cwd.includes('invisible')){
    sessions.push({sessionId:'copy',cwd:cwd.includes('wrong-list')?'/other/project':cwd,
      additionalDirectories:cwd.includes('multi-list')?['/extra']:[]});
  }
  for await(const line of createInterface({input:process.stdin})){
    const {id,method,params:p,result,error,jsonrpc}=JSON.parse(line);
    assert.equal(jsonrpc,'2.0');
    if((forkTest||offersAuto)&&method)appendFileSync(join(cwd,'trace'),method+(p.sessionId?' '+p.sessionId:'')+'\n');
    const ok=(value={})=>send({id,result:value});
    if(method==='initialize'){
      assert.equal(p.protocolVersion,1);
      assert.equal(p.clientInfo.name,'AgentLink');
      assert.deepEqual(p.clientCapabilities,{});
      if(cwd.includes('stall-init'))continue;
      if(cwd.includes('auth-error')){send({id,error:{code:-32000,message:'secret'}});continue;}
      ok({protocolVersion:cwd.includes('invalid-version')?2:1,agentCapabilities:{
        sessionCapabilities:{close:{},...(!cwd.includes('no-fork')?{fork:{}}:{}),...(!unsupported?{list:{}}:{}),
          ...(!cwd.includes('no-resume')?{load:{},...(!load?{resume:{}}:{})}:{})}
      }});
    }else if (method==='session/list'){
      assert.equal(p.cwd,cwd);
      ok(!p.cursor||cwd.includes('stuck-cursor')?{sessions,nextCursor:'next'}:{sessions:[{sessionId:'recent',cwd,title:'B',updatedAt:'2026-02-01T00:00:00Z'}]});
    }else if(method==='session/fork'){
      assert(forkTest);
      assert.deepEqual(p,{sessionId:'recent',cwd,mcpServers:[]});
      if(cwd.includes('rpc-failure')){send({id,error:{code:-32600,message:'private detail'}});continue;}
      if(cwd.includes('same-id')){ok({sessionId:'recent'});continue;}
      if(cwd.includes('old-id')){ok({sessionId:'old'});continue;}
      if(cwd.includes('bad-id')){ok({sessionId:''});continue;}
      if(cwd.includes('wrong-reply')){ok({sessionId:'copy',cwd:'/other/project'});continue;}
      if(cwd.includes('multi-reply')){ok({sessionId:'copy',additionalDirectories:['/extra']});continue;}
      writeFileSync(copy,'created',{flag:'wx'});
      chunk('private source','agent_message_chunk','recent');
      ok({sessionId:'copy',modes:{currentModeId:'auto'}});
    }else if(method==='session/new'){
      assert.deepEqual(p,{cwd,mcpServers:[]});
      sessionId='new';
      mode='auto';
      ok(cwd.includes('no-mode')?{sessionId}:{sessionId,...modeInfo()});
    }else if(method==='session/resume'||method==='session/load'){
      assert.equal(method,load?'session/load':'session/resume');
      assert.equal(p.cwd,cwd);assert.deepEqual(p.mcpServers,[]);
      sessionId=p.sessionId;
      assert.equal(sessionId,forkTest?'copy':'recent');
      if(cwd.includes('cannot-resume')){send({id,error:{code:-32002,message:'private detail'}});continue;}
      if(cwd.includes('wrong-resume')){ok({cwd:'/other/project'});continue;}
      if(cwd.includes('source-resume')){ok({sessionId:'recent'});continue;}
      if(load){
        chunk('prior answer');
        ask(command);
      }
      ok(modeInfo());
    }else if(method==='session/set_config_option'){
      assert.ok(offersAuto);
      assert.deepEqual(p,{sessionId,configId:'mode',value:'auto'});
      mode='auto';
      if(cwd.includes('switch-error')){send({id,error:{code:-32602,message:'private'}});continue;}
      if(cwd.includes('no-ack')){ok();continue;}
      if(cwd.includes('conflict'))update({sessionUpdate:'current_mode_update',currentModeId:'plan'});
      ok({configOptions:modeConfig()});
    }else if(method==='session/set_mode'){
      if(cwd.includes('modes-only')&&p.modeId==='auto'){
        mode=p.modeId;
        update({sessionUpdate:'current_mode_update',currentModeId:mode});
        ok();continue;
      }
      assert.deepEqual(p,{sessionId,modeId:'default'});
      if(cwd.includes('restore-failed')){ok({currentModeId:'auto'});continue;}
      mode=p.modeId;
      ok({});
    }else if(method==='session/prompt'){
      assert.equal(mode,cwd.includes('expect-auto')?'auto':'default');assert.equal(p.sessionId,sessionId);
      assert.equal(p.prompt[0].type,'text');
      scenario=p.prompt[0].text;promptId=id;
      if(scenario==='wechat_edit'){
        // The real WeChat worker supplies a separate, per-turn feedback block.
        assert.equal(p.prompt.length,2);
        assert.equal(p.prompt[1].type,'text');
        assert.match(p.prompt[1].text,/微信私聊/);
        for(const name of ['Typing','Progress','Note']) assert.ok(p.prompt[1].text.includes(':'+name+']]'));
        assert.doesNotMatch(p.prompt[1].text,/飞书私聊|private_fake_token|private_context/);
        scenario='edit';
      }else assert.equal(p.prompt.length,1);
      if(scenario==='disconnect')process.exit(9);
      if(scenario==='invalid'){console.log('sensitive malformed data');continue;}
      if(scenario==='rpc_error'){send({id,error:{code:-32001,message:'secret'}});continue;}
      if(scenario==='missing'){send({id,error:{code:-32002,message:'secret'}});continue;}
      if(scenario==='silent'){done();continue;}
      if(scenario==='failed'){chunk('private fragment');done('refusal');continue;}
      if(scenario==='mode'){update({sessionUpdate:'current_mode_update',currentModeId:'auto'});continue;}
      if(scenario==='changed'){update({sessionUpdate:'current_mode_update',currentModeId:'plan'});continue;}
      if(scenario==='changed_config'){
        update({sessionUpdate:'config_option_update',configOptions:[{id:'mode',currentValue:'default'}]});
        continue;
      }
      if(scenario==='config'){
        update({sessionUpdate:'config_option_update',configOptions:[{id:'mode',currentValue:'auto'}]});
        continue;
      }
      if(scenario==='cancel'){update({sessionUpdate:'tool_call',...command});continue;}
      if(scenario==='unavailable'){send({id:'unexpected',method:'terminal/create',params:{sessionId}});continue;}
      if(['yes','no','handler_error','abort_approval','pending_exit'].includes(scenario)){
        update({sessionUpdate:'tool_call',...command});ask({});
        if(scenario==='pending_exit')setTimeout(()=>process.exit(11),25);
        continue;
      }
      if(scenario==='edit'){ask(edit);continue;}
      if(scenario==='revised'){
        ask(command);
        update({sessionUpdate:'tool_call_update',toolCallId:'tool',rawInput:{command:'echo updated'}});
        continue;
      }
      if(scenario==='symlink'){
        ask({...edit,content:[{type:'diff',path:join(cwd,'out','new.txt'),newText:'no'}]});
        continue;
      }
      if(scenario==='unsafe'){
        ask(command,{sessionId:'other'});
        ask({kind:'execute',title:'allow me'});
        ask({kind:'edit',title:'edit'});
        ask({kind:'other',rawInput:{command:'echo demo'}});
        ask({...command,rawInput:{command:'pwd',cwd:'/'}});
        ask({...edit,content:[{type:'diff',path:'../x',newText:'no'}]});
        ask(command,{options:options.filter(o=>o.kind!=='allow_once')});
        ask(command,{options:options.slice(0,2)});
        continue;
      }
      chunk('old','agent_message_chunk','other');
      chunk('thinking','agent_thought_chunk');
      update({sessionUpdate:'agent_message_chunk',
        content:{type:'text',annotations:{audience:['assistant']},text:'private'}});
      update({sessionUpdate:'tool_call',...command,rawOutput:'private'});
      update({sessionUpdate:'agent_message_chunk',content:{type:'resource',text:'private'}});
      chunk('hello');chunk(' world');done();
    }else if(method==='session/cancel'){
      assert.equal(id,undefined);assert.equal(p.sessionId,sessionId);
      done('cancelled');
    }else if(id==='unexpected'){
      assert.equal(error.code,-32601);chunk('denied');done();
    }else if(id?.startsWith('permission-')){
      if(load&&id==='permission-1'){assert.equal(result.outcome.optionId,'option-2');continue;}
      if(scenario==='abort_approval'){assert.equal(result.outcome.outcome,'cancelled');continue;}
      if(scenario==='unsafe'&&id==='permission-8'){
        assert.deepEqual(result.outcome,{outcome:'cancelled'});chunk('denied');done();continue;
      }
      const approved=['yes','edit'].includes(scenario);
      assert.deepEqual(result.outcome,{outcome:'selected',optionId:approved?'option-3':'option-2'});
      if(scenario!=='unsafe'){chunk(approved?'approved':'denied');done();}
    }else throw Error('unexpected request');
  }
} else {
  const {test,after}=await import('node:test');
  process.env.LARK_APP_SECRET='dummy';
  process.env.GEMINI_API_KEY='dummy';
  const temp=[];
  const dir=(name='session')=>{
    const d=realpathSync(mkdtempSync(join(tmpdir(),'acp-fixture-'+name+'-')));
    temp.push(d);return d;
  };
  const cwd=dir(), a=new Antigravity({bin});
  after(async()=>{await a.close();for (const d of temp)rmSync(d,{recursive:true,force:true});});
  const run=(text,opts={})=>a.run({cwd,text,...opts});
  const trace=here=>readFileSync(join(here,'trace'),'utf8').trim().split('\n');
  test('explicit fork validates the source, then reopens only the persisted branch in a fresh peer without a prompt',async()=>{
    for(const [name,method] of [['fork-resume','session/resume'],['fork-load-only','session/load']]){
      const here=dir(name);
      assert.equal(await a.fork(here,'recent'),'copy');
      assert.deepEqual(trace(here),[
        'initialize','session/list','session/list','session/fork recent',
        'initialize','session/list',method+' copy',
      ]);
    }
  });
  test('a fork requires a matching single-root CLI source, fork, list and resume capabilities',async()=>{
    for(const [name,id] of [
      ['no-fork','recent'],['no-list','recent'],['no-resume','recent'],['stuck-cursor','old'],
      ['invalid',''],['missing','absent'],['wrong','wrong'],['multi','multiple'],
    ]){
      const here=dir('fork-'+name);
      await assert.rejects(a.fork(here,id),/^Error: Antigravity /);
      assert(trace(here).every(m=>['initialize','session/list'].includes(m)));
    }
  });
  test('a failed, reused, hidden, cross-project or non-resumable fork never prompts or retries',async()=>{
    for(const name of ['rpc-failure','same-id','old-id','bad-id','wrong-reply','multi-reply',
      'invisible','wrong-list','multi-list','cannot-resume','wrong-resume','source-resume']){
      const here=dir('fork-'+name);
      await assert.rejects(a.fork(here,'recent'),e=>e.message.startsWith('Antigravity ')&&
        !/private|recent|copy/.test(e.message)&&!e.message.includes(here));
      const commands=trace(here).filter(m=>!['initialize','session/list'].includes(m));
      const recovery=name.endsWith('resume')?['session/resume copy']:[];
      assert.deepEqual(commands,['session/fork recent',...recovery],name);
    }
  });
  test('lists same-root sessions only, follows cursor and sorts by UTC seconds',async()=>{
    const rows=await a.list(cwd);
    assert.deepEqual(rows.map(s=>s.id),['recent','old']);
    assert.equal(rows[0].updatedAt,Date.parse('2026-02-01T00:00:00Z')/1000);
    assert.equal(rows[1].title,'A B');
  });
  test('new defaults to ask, resume preferred, load replay ignored including requests',async()=>{
    assert.deepEqual(await run('hello'),{threadId:'new',text:'hello world'});
    assert.deepEqual(await run('hello',{cwd:dir('no-mode')}),{threadId:'new',text:'hello world'});
    for(const here of [cwd,dir('load-only')]){
      let prompts=0;
      assert.deepEqual(await run('hello',{cwd:here,threadId:'recent',onApproval:()=>{prompts++;return true}}),
        {threadId:'recent',text:'hello world'});
      assert.equal(prompts,0);
    }
  });
  test('WeChat selects advertised Auto on new, resume and load, without approving outstanding requests',async()=>{
    const wx=new Antigravity({bin,channel:'wechat'});
    for(const name of ['new','resume','load-only','already','modes-only']){
      const here=dir('offer-auto-expect-auto-'+name),reviews=[],requests=[];
      const result=await wx.run({cwd:here,text:'no',threadId:['resume','load-only'].includes(name)?'recent':undefined,
        autoReview:true,onReview:s=>reviews.push(s),onApproval:detail=>{requests.push(detail);return false}});
      assert.deepEqual(reviews,['active']);
      assert.equal(result.text,'denied');
      assert.deepEqual(requests,[{kind:'command',cwd:here,command:'echo demo'}]);
      assert.equal(trace(here).filter(x=>x.startsWith('session/set_')).length,name==='already'?0:1);
      assert.equal(trace(here).filter(x=>x.startsWith('session/prompt')).length,1);
    }
  });
  test('unsupported or unconfirmed Auto uses Default, and a failed restore never submits a prompt',async()=>{
    const wx=new Antigravity({bin,channel:'wechat'});
    for(const name of ['no-mode','unadvertised','offer-auto-switch-error','offer-auto-no-ack','offer-auto-conflict']){
      const here=dir(name),reviews=[];
      const answer=await wx.run({cwd:here,text:'hello',autoReview:true,onReview:s=>reviews.push(s)});
      assert.equal(answer.text,'hello world');
      assert.deepEqual(reviews,['manual']);
      if(name.startsWith('offer-auto'))assert.deepEqual(trace(here).slice(-2),['session/set_mode new','session/prompt new']);
    }
    const here=dir('offer-auto-no-ack-restore-failed');
    await assert.rejects(wx.run({cwd:here,text:'hello',autoReview:true}),/无法确认默认权限模式/);
    assert.ok(!trace(here).some(x=>x.startsWith('session/prompt')));
  });
  test('Auto stays scoped to the WeChat preference and a mid-turn mode change cancels it',async()=>{
    for(const channel of ['wechat','feishu']){
      const worker=new Antigravity({bin,channel}),reviews=[];
      const here=dir('offer-auto-already');
      await worker.run({cwd:here,text:'hello',autoReview:channel==='feishu',onReview:s=>reviews.push(s)});
      assert.deepEqual(reviews,[]);
      assert.deepEqual(trace(here).slice(-2),['session/set_mode new','session/prompt new']);
    }
    const wx=new Antigravity({bin,channel:'wechat'});
    for(const text of ['changed','changed_config'])
      await assert.rejects(wx.run({cwd:dir('offer-auto-expect-auto'),text,autoReview:true}),/权限模式变化/);
  });
  test('missing, cross-root, multi-root and unverified sessions fail closed',async()=>{
    for(const threadId of ['wrong','multiple','stale',''])await assert.rejects(run('hello',{threadId}),/^Error: Antigravity /);
    await assert.rejects(run('hello',{cwd:dir('no-list'),threadId:'recent'}),/不支持/);
  });
  test('forwards only the complete command or diff and accepts literal true once',async()=>{
    const offered=[];
    const onApproval=x=>{offered.push(x);return true};
    assert.equal((await run('yes',{onApproval})).text,'approved');
    assert.equal((await run('edit',{onApproval})).text,'approved');
    assert.deepEqual(offered[0],{kind:'command',cwd,command:'echo demo'});
    assert.equal(offered[1].kind,'edit');
    assert.match(offered[1].command,/a\.txt.*before.*after/s);
    assert.equal((await run('no',{onApproval:()=> 'yes'})).text,'denied');
    assert.equal((await run('handler_error',{onApproval:()=>{throw Error('private')}})).text,'denied');
  });
  test('rejects cloud/unknown capabilities, missing details, out-of-scope sessions and persistent options',async()=>{
    let prompts=0;
    assert.equal((await run('unsafe',{onApproval:()=>{prompts++;return true}})).text,'denied');
    assert.equal(prompts,0);
    assert.equal((await run('unavailable')).text,'denied');
  });
  test('refuses edits through existing and dangling symbolic links before asking for approval',async()=>{
    let prompts=0;
    const onApproval=()=>{prompts++;return true};
    const external=dir('external');
    for (const target of [external,join(external,'absent')]) {
      const local=dir('links');
      symlinkSync(target,join(local,'out'));
      assert.equal((await run('symlink',{cwd:local,onApproval})).text,'denied');
    }
    assert.equal(prompts,0);
  });
  test('an approval cannot apply to a changed tool or a redirected file path',async()=>{
    let first;
    const revised=await run('revised',{onApproval:async detail=>{
      first=detail.command;
      await new Promise(r=>setTimeout(r,50));
      return true;
    }});
    assert.equal(first,'echo demo');
    assert.equal(revised.text,'denied');
    const local=dir('redirect');
    let offered=0;
    const result=await run('symlink',{cwd:local,onApproval:()=>{
      offered++;
      symlinkSync(dir('new-target'),join(local,'out'));
      return true;
    }});
    assert.equal(offered,1);assert.equal(result.text,'denied');
  });
  test('all service failures are sanitized and partial output is never returned',async()=>{
    for(const text of ['disconnect','rpc_error','invalid','failed','missing','silent','mode','config'])
      await assert.rejects(run(text),e=>e.message.startsWith('Antigravity ')&&!/secret|sensitive|private/.test(e.message));
    await assert.rejects(a.list(dir('invalid-version')),/ACP v1/);
    await assert.rejects(a.list(dir('auth-error')),/登录/);
    await assert.rejects(run('pending_exit',{onApproval:()=>new Promise(()=>{})}),/断开/);
  });
  test('initialization timeout rejects the request and closes the peer',async t=>{
    const original=setTimeout;
    t.mock.method(globalThis,'setTimeout',(fn,ms,...args)=>original(fn,ms===45000?20:ms,...args));
    await assert.rejects(run('hello',{cwd:dir('stall-init')}),/超时/);
  });
  test('abort before startup, during initialize, during prompt and pending approval',async()=>{
    const aborted={name:'AbortError'};
    await assert.rejects(run('cancel',{signal:AbortSignal.abort()}),aborted);
    const stop=new AbortController();
    const pending=run('cancel',{cwd:dir('stall-init'),signal:stop.signal});
    setTimeout(()=>stop.abort(),80);
    await assert.rejects(pending,aborted);
    const first=new AbortController();
    await assert.rejects(run('cancel',{signal:first.signal,onProgress:()=>first.abort()}),aborted);
    const second=new AbortController();
    await assert.rejects(run('abort_approval',{signal:second.signal,onApproval:()=>{second.abort();return true}}),aborted);
  });
  test('close stops a running request and exits promptly',async()=>{
    const local=new Antigravity({bin});
    await assert.rejects(local.run({cwd,text:'cancel',onProgress:()=>local.close()}),/中断/);
    await local.close();
  });
}
