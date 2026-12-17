import {test} from 'node:test';
import assert from 'node:assert/strict';
import {assistantFeedback,cleanFeedback} from './lark-assistant.mjs';

function channel(engine='antigravity'){
  const actions=[];
  const f=assistantFeedback(engine,name=>actions.push(name));
  const get=f.instructions.match(/\[\[AL:[0-9a-f]{8}:Get\]\]/)[0];
  const progress=get.replace(':Get',':Progress');
  return {...f,get,progress,actions};
}

test('accept only exact, current Codex commentary, with independent choices',()=>{
  const a=channel('codex'),b=channel('codex');
  for(const line of ['Get','正在办',a.get+' extra',b.progress,a.progress+'\nunknown',a.get.replace('Get','approve')])
    a.commentary(line);
  assert.deepEqual(a.actions,[]);
  a.commentary(a.get+'\n'+a.progress);
  a.commentary(a.get);
  assert.deepEqual(a.actions,['Get','Progress']);
});

test('ACP strips a split header before any answer, even one character at a time',()=>{
  const f=channel();
  const input='\n'+f.get+'\r\n'+f.progress+'\n开始整理。';
  const answer=[...input].map(c=>f.chunk(c)).join('')+f.flush();
  assert.equal(answer,'开始整理。');
  assert.deepEqual(f.actions,['Get','Progress']);
});

test('ACP ignores signals within answers, code samples, malformed, expired or incomplete instructions',()=>{
  for(const variant of ['stale','example','inline','code','partial','suffix','unknown']){
    const f=channel(),text=({stale:channel().get,example:'举例\n'+f.get,inline:'确认'+f.progress,code:'```\n'+f.get+'\n```',
      partial:f.get.slice(0,-2),suffix:f.get+'用户原文',unknown:f.get.replace('Get','Approve')})[variant];
    const publicText=cleanFeedback(f.chunk(text)+f.flush());
    assert.deepEqual(f.actions,[]);
    assert(!publicText.includes('[[AL:'));
  }
});
test('ACP tool boundaries flush a complete leading signal once and preserve ordinary text',()=>{
  const f=channel();
  assert.equal(f.chunk(f.progress),'');
  assert.equal(f.flush(),'');
  assert.equal(f.flush(),'');
  assert.deepEqual(f.actions,['Progress']);
  assert.equal(f.chunk('正在整理'),'正在整理');
  assert.equal(f.chunk(f.get),f.get);
  assert.deepEqual(f.actions,['Progress']);
  const example=channel();
  assert.equal(example.chunk('[链接](https://example.org)'),'[链接](https://example.org)');
  assert.equal(cleanFeedback('正文\n\n[普通内容]'),'正文\n\n[普通内容]');
});
