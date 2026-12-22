import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {isolatedConversation} from './antigravity.mjs';
import {AntigravityAssistantModel} from './assistant-antigravity-model.mjs';

async function peer(mode){
  const {createInterface}=await import('node:readline');
  const send=msg=>console.log(JSON.stringify({jsonrpc:'2.0',...msg}));
  for await(const line of createInterface({input:process.stdin})){
    const {id,method,params}=JSON.parse(line);
    if(method==='initialize')send({id,result:{protocolVersion:1}});
    else if(method==='session/new')send({id,result:{sessionId:'planner',modes:{currentModeId:'default'}}});
    else if(method==='session/set_mode')send({id,result:{}});
    else if(method==='session/prompt'){
      if(mode==='hang')continue;
      if(mode==='permission')send({id:'p1',method:'session/request_permission',params:{sessionId:'planner'}});
      if(mode==='filesystem')send({id:'f1',method:'fs/read_text_file',params:{}});
      const u=update=>send({method:'session/update',params:{sessionId:'planner',update}});
      if(mode==='tool')u({sessionUpdate:'tool_call',toolCallId:'t1',name:'read_file',kind:'read',status:'in_progress'});
      if(mode==='search')u({sessionUpdate:'tool_call',toolCallId:'s1',name:'search_web',kind:'search',status:'in_progress'});
      if(mode==='mode')u({sessionUpdate:'current_mode_update',currentModeId:'auto'});
      const text=params.prompt[0].text;
      const jsonIdx=text.lastIndexOf('\n');
      const payload=JSON.parse(text.slice(jsonIdx+1));
      u({sessionUpdate:'agent_message_chunk',content:{type:'text',text:payload.answer}});
      send({id,result:{stopReason:'end_turn'}});
    }else if(method==='session/cancel')return;
    else process.exit(9);
  }
}

function setup(t,mode='ok'){
  const base=realpathSync(mkdtempSync(join(tmpdir(),'agentlink-agy-model-')));
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  const calls=[];
  const runner=async({bin,base:b,signal},action,isolatedOptions)=>{
    calls.push({bin,base:b,isolatedOptions});
    const child=spawn(process.execPath,['--input-type=module','-e','await ('+peer.toString()+')('+JSON.stringify(mode)+')'],
      {cwd:base,stdio:['pipe','pipe','ignore']});
    return isolatedConversation(child,base,signal,ask=>action(ask),isolatedOptions);
  };
  const model=new AntigravityAssistantModel({bin:'/fake/agy',base,runner});
  t.after(()=>model.close());
  return {model,calls,base};
}

const instructions='Return a decision.',data={request:'untrusted',answer:'{"action":"ask","body":"a:b"}'};

test('Antigravity planner uses isolated tool-less runner and parses strict JSON without Codex',async t=>{
  const {model,calls,base}=setup(t,'ok');
  const decision=await model.decide({instructions,data});
  assert.deepEqual(decision,{action:'ask',body:'a:b'});
  assert.equal(calls.length,1);
  assert.equal(calls[0].bin,'/fake/agy');
  assert.equal(calls[0].base,base);
  assert.deepEqual(calls[0].isolatedOptions,{cloudTools:false});
});

test('Antigravity planner blocks tools, web search, permissions, client fs RPC and mode changes',async t=>{
  for(const mode of ['tool','search','permission','filesystem','mode']){
    const {model}=setup(t,mode);
    await assert.rejects(model.decide({instructions,data}),/未自动回复/,mode);
  }
});

test('Antigravity planner rejects malformed JSON, duplicate keys, prototype keys and markdown fences',async t=>{
  const {model}=setup(t,'ok');
  const invalid=['null','[]','{"a":1,"\\u0061":2}','{"x":{"a":1,"a":2}}','{}{}','{"x":1e309}',
    '{"__proto__":{"action":"allow"}}','Here is my decision: {}','```json\n{"action":"ask"}\n```'];
  for(const answer of invalid){
    await assert.rejects(model.decide({instructions,data:{answer}}),/未自动回复/,answer);
  }
});

test('Antigravity planner rejects invalid setup and oversized payloads before launching ACP',async t=>{
  const {base}=setup(t,'ok');
  let invoked=false;
  const runner=async()=>{invoked=true;return '{"action":"none"}'};
  for(const model of [
    new AntigravityAssistantModel({bin:'relative/agy',base,runner}),
    new AntigravityAssistantModel({bin:'/fake/agy',base:'relative/base',runner}),
  ]){
    await assert.rejects(model.decide({instructions,data}),/未自动回复/);
  }
  const ok=new AntigravityAssistantModel({bin:'/fake/agy',base,runner});
  await assert.rejects(ok.decide({instructions:'   ',data}),/未自动回复/);
  await assert.rejects(ok.decide({instructions,data:{big:'x'.repeat(600*1024)}}),/未自动回复/);
  assert.equal(invoked,false);
});

test('cancelling or closing Antigravity planner aborts active decisions cleanly',async t=>{
  const {model,calls}=setup(t,'hang');
  const abort=new AbortController();
  const first=assert.rejects(model.decide({instructions,data,signal:abort.signal}),{name:'AbortError'});
  const second=assert.rejects(model.decide({instructions,data}),/已停止/);
  for(let i=0;i<100&&calls.length<2;i++)await delay(10);
  assert.equal(calls.length,2);
  abort.abort();
  await model.close();
  await Promise.all([first,second]);
});
