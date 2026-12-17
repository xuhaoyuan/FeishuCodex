import assert from 'node:assert/strict';
import {mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {Antigravity} from './antigravity.mjs';
import {wechatAssistant} from './feedback.mjs';
import {assistantFeedback} from './lark-assistant.mjs';

// Local stdio peer. No sign-in, model, real tools, or Feishu calls.
async function peer() {
  const {createInterface}=await import('node:readline');
  const assert=(await import('node:assert/strict')).default;
  const cwd=process.cwd(), sessionId='local';
  const send=data=>console.log(JSON.stringify({jsonrpc:'2.0',...data}));
  const update=(update,target=sessionId)=>send({method:'session/update',params:{sessionId:target,update}});
  const chunk=(text,extra={},target)=>update({sessionUpdate:'agent_message_chunk',content:{type:'text',text},...extra},target);
  const tool=(toolCallId,kind,status,sessionUpdate='tool_call',target)=>update({
    sessionUpdate,toolCallId,kind,status,title:'private-title',rawInput:{command:'private-command'},
  },target);
  const change=(id,status)=>tool(id,undefined,status,'tool_call_update');
  let promptId, scenario, progress;
  const done=(stopReason='end_turn')=>send({id:promptId,result:{stopReason}});
  for await (const line of createInterface({input:process.stdin})) {
    const {method,id,params:p,result}=JSON.parse(line);
    const reply=value=>send({id,result:value});
    if(method==='initialize')reply({protocolVersion:1,agentCapabilities:{loadSession:true,sessionCapabilities:{list:{}}}});
    else if(method==='session/list')reply({sessions:[{sessionId,cwd}]});
    else if(method==='session/load'||method==='session/new'){
      chunk('history');
      tool('history-tool','edit','in_progress');
      reply({sessionId,modes:{currentModeId:'default'}});
    }else if(method==='session/prompt'){
      promptId=id;scenario=p.prompt[0].text;
      assert.deepEqual(p.prompt[0],{type:'text',text:scenario});
      const hints=!['wechat','disabled'].includes(scenario);
      assert.equal(p.prompt.length,hints?2:1);
      if(scenario.startsWith('wx-')){
        const instructions=p.prompt[1].text;
        assert.match(instructions,/微信私聊/);
        assert.doesNotMatch(instructions,/飞书私聊|:Get\]\]/);
        const typing=instructions.match(/\[\[AL:[a-f0-9]+:Typing\]\]/)[0];
        const step=typing.replace(':Typing',':Progress');
        const note=typing.replace(':Typing',':Note')+' 本次测试会多花点时间。';
        chunk(typing+'\n',{},'other-session');
        chunk(typing+'\n',{sessionUpdate:'agent_thought_chunk'});
        if(scenario==='wx-mixed'){
          chunk(typing.slice(0,8));chunk(typing.slice(8)+'\n'+note+'\n'+step);
          tool('private-id','execute','in_progress');
          change('private-id','completed');
          tool('ignored','read','pending');
          tool('secret','think','in_progress');
        }
        if(scenario==='wx-hidden'){
          chunk(typing+'\n',{hidden:true});
          chunk(note+'\n',{phase:'commentary'});
          chunk(step+'\n',{content:{type:'text',text:step+'\n',annotations:{audience:['assistant']}}});
        }
        chunk('微信');chunk('答复');done();
        chunk(typing+'\n');
        continue;
      }
      if(hints){
        const control=p.prompt[1];
        assert.deepEqual(Object.keys(control).sort(),['text','type']);
        assert.equal(control.type,'text');
        const get=control.text.match(/\[\[AL:[a-f0-9]+:Get\]\]/)[0];
        progress=get.replace(':Get',':Progress');
        chunk(get+'\n',{},'elsewhere');
        chunk(get+'\n',{sessionUpdate:'agent_thought_chunk'});
        chunk(get+'\n',{content:{type:'text',text:get+'\n',annotations:{audience:['assistant']}}});
        tool('foreign','read','in_progress','tool_call','elsewhere');
        if(scenario==='mixed'){
          chunk(get.slice(0,6));chunk(get.slice(6)+'\n'+progress);
          tool('private-id','execute');
          change('private-id','in_progress');
          tool('private-other','fetch','pending');
          change('private-other','in_progress');
          change('private-id','failed');
          change('private-id','in_progress');
          change('private-other','completed');
          tool('hidden','think','in_progress');
          update({sessionUpdate:'tool_call',toolCallId:'hidden-step',kind:'read',status:'in_progress',hidden:true});
          change('hidden-step','in_progress');
          tool('untrusted','__proto__','in_progress');
          tool('left-open','read','in_progress');
        }
        if(scenario==='approval'){
          tool('p','execute','pending');
          send({id:'ask',method:'session/request_permission',params:{sessionId,toolCall:{toolCallId:'p'},
            options:[{kind:'allow_once',optionId:'yes'},{kind:'reject_once',optionId:'no'}]}});
          chunk(progress+'\n');
          tool('still-paused','edit','in_progress');
          continue;
        }
        if(scenario==='private'){
          chunk(progress+'\n',{hidden:true});
          chunk(get+'\n',{phase:'commentary'});
        }
        if(scenario==='failure'||scenario==='cancel'){
          tool('unclosed','edit','in_progress');
          if(scenario==='failure')done('refusal');
          continue;
        }
        if(scenario==='flush'){
          chunk('[');
          done();
          continue;
        }
      }else tool('raw','execute','in_progress');
      chunk('直接');chunk('回答');done();
      chunk('too late');
      tool('late','delete','in_progress');
    }else if(id==='ask'){
      assert.equal(result.outcome.optionId,'no');
      change('p','failed');
      chunk('拒绝');done();
    }else if(method==='session/cancel')done('cancelled');
    else assert.fail('unexpected ACP request');
  }
}

function harness(t,channel='feishu') {
  const cwd=realpathSync(mkdtempSync(join(tmpdir(),'agentlink-agy-hints-'))), bin=join(cwd,'acp.mjs');
  writeFileSync(bin,'#!'+process.execPath+'\nawait ('+peer.toString()+')();\n',{mode:0o700});
  const adapter=new Antigravity({bin,channel});
  t.after(async()=>{await adapter.close();rmSync(cwd,{recursive:true,force:true})});
  const hints=[],previews=[],events=[];
  const run=(text,opts={})=>adapter.run({cwd,text,signal:AbortSignal.timeout(6000),
    feishuFeedback:assistantFeedback('antigravity',name=>hints.push(name)),
    onAnswerDelta:value=>previews.push(value),onStage:event=>events.push(event),...opts});
  return {hints,previews,events,run};
}

test('ACP consumes split Feishu controls before a tool, preserving both the prompt and visible text',async t=>{
  const {hints,previews,events,run}=harness(t);
  assert.deepEqual(await run('mixed',{threadId:'local'}),{threadId:'local',text:'直接回答'});
  assert.deepEqual(hints,['Get','Progress']);
  assert.deepEqual(previews,['直接','直接回答']);
  assert.deepEqual(events.map(e=>[e.name,e.phase]),[
    ['运行命令','start'],['查询资料','start'],['运行命令','end'],['查询资料','end'],
    ['检查文件','start'],['检查文件','end'],
  ]);
  for(const [a,b] of [[0,2],[1,3],[4,5]]){
    assert.match(events[a].id,/^[a-f0-9-]{36}$/);
    assert.deepEqual(events[b],{id:events[a].id,name:events[a].name,phase:'end'});
  }
  assert.equal(new Set(events.map(e=>e.id)).size,3);
  assert.doesNotMatch(JSON.stringify(events),/private|rawInput|title/);
});

test('ACP approval and hidden input cannot request presentation or count as execution',async t=>{
  const {hints,previews,events,run}=harness(t);
  const observed=Promise.withResolvers();
  let updates=0;
  let count=0;
  assert.equal((await run('approval',{onProgress:()=>{if(++updates===2)observed.resolve()},onApproval:async detail=>{
    assert.equal(detail.kind,'command');
    count++;
    await observed.promise;
    return false;
  }})).text,'拒绝');
  assert.equal(count,1);
  assert.equal((await run('private')).text,'直接回答');
  assert.deepEqual(hints,[]);
  assert.deepEqual(events,[]);
  assert.deepEqual(previews,[]);
});

test('ACP closes opaque tool stages on failures and interruption even when observers throw',async t=>{
  for(const text of ['failure','cancel']){
    const {run,events}=harness(t);
    const controller=new AbortController();
    await assert.rejects(run(text,{signal:AbortSignal.any([controller.signal,AbortSignal.timeout(5000)]),
      onStage:event=>{
        events.push(event);
        if(text==='cancel'&&event.phase==='start')controller.abort();
        throw Error('private callback');
      }}),text==='failure'?/未完成/:{name:'AbortError'});
    assert.deepEqual(events.map(e=>e.phase),['start','end']);
    assert.equal(events[0].id,events[1].id);
  }
});

test('ACP flushes a pending ordinary answer on success, without requiring streaming',async t=>{
  const {run,hints}=harness(t);
  assert.equal((await run('flush',{onAnswerDelta:undefined})).text,'[');
  assert.deepEqual(hints,[]);
});

test('WeChat never receives Feishu controls, and disabling feedback keeps ACP prompts unchanged',async t=>{
  const wx=harness(t,'wechat'),other=harness(t);
  assert.equal((await wx.run('wechat')).text,'直接回答');
  assert.equal((await other.run('disabled',{feishuFeedback:undefined,onStage:undefined})).text,'直接回答');
  assert.deepEqual([...wx.hints,...wx.events,...wx.previews,...other.events,...other.hints],[]);
});

test('WeChat ACP accepts only public leading controls and opaque tool stages in the live prompt',async t=>{
  for(const scenario of ['wx-mixed','wx-hidden','wx-quiet']){
    const h=harness(t,'wechat'),actions=[],tools=[];
    const wechatFeedback=wechatAssistant({engine:'antigravity',typing:true,notes:true,progress:true,
      request:(action,text)=>actions.push([action,text])});
    assert.deepEqual(await h.run(scenario,{threadId:'local',wechatFeedback,onTool:event=>tools.push(event)}),
      {text:'微信答复',threadId:'local'});
    assert.deepEqual([...h.events,...h.hints,...h.previews],[]);
    if(scenario==='wx-mixed'){
      assert.deepEqual(actions,[['Typing',''],['Note','本次测试会多花点时间。'],['Progress','']]);
      assert.equal(tools.length,2);
      assert.match(tools[0].id,/^[a-f0-9-]{36}$/);
      assert.deepEqual(tools[0],{id:tools[0].id,name:'运行命令',phase:'start'});
      assert.deepEqual(tools[1],{...tools[0],phase:'end',status:'completed'});
    }else assert.deepEqual([...actions,...tools],[]);
  }
});
