import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as wait} from 'node:timers/promises';
import {LarkPanels,trackTurn} from './lark-chat.mjs';

async function until(fn){
  for(let i=0;i<150&&!fn();i++)await wait(10);
  assert.ok(fn());
}
function fixture(opts={}){
  const cards=[],updates=[],receipts=[],events=[];
  const transport={
    async card(c){cards.push(c);return {chatId:'oc_local',messageId:'om_card'}},
    async updateCard(id,c,flags){updates.push({id,c,flags})},
    async react(id,icon){receipts.push([id,icon]);return 'rid'},
    async unreact(id,rid){receipts.push([id,rid])},
    async send(text){events.push(text)},
    ...opts.transport
  };
  const panels=new LarkPanels(transport,x=>events.push(x));
  const task=trackTurn({panels,chatId:'oc_local',messageId:'om_input',engine:'Codex',project:'测试',
    token:{},delay:5,interval:5,...opts});
  return {task,cards,updates,receipts,events,panels};
}
test('fast turns and a disabled progress preference remain silent',async()=>{
  const a=fixture(),b=fixture({enabled:false});
  a.task.request('Progress');
  a.task.stage({phase:'start',id:'test',name:'测试'});
  a.task.end('已完成');
  b.task.request('OnIt');b.task.request('Progress');b.task.stage({phase:'start',id:'test',name:'测试'});
  await wait(30);
  b.task.end('已完成');
  for(const f of [a,b])assert.equal(f.cards.length+f.updates.length+f.receipts.length,0);
});
test('one task card tracks only safe stages and drops actions and reaction on completion',async()=>{
  const {task,cards,updates,receipts,panels}=fixture();
  task.request('OnIt');task.request('Progress');
  task.stage({id:'1',phase:'start',name:'读取 /private/secret'});
  task.stage({id:'2',phase:'start',name:'检查文件'});
  await until(()=>cards.length===1);
  assert.match(cards[0].header.title.content,/检查文件/);
  const stop=cards[0].elements.find(x=>x.actions).actions[0].value;
  assert.equal(stop.action,'stop');
  task.set('approval');await until(()=>updates.length>0);
  assert.match(updates.at(-1).c.header.title.content,/等待审批/);
  task.set('running');task.end('已完成');
  await until(()=>updates.at(-1)?.flags.keep===false);
  assert.equal(cards.length,1);
  assert.ok(updates.every(x=>x.id==='om_card'));
  assert.match(updates.at(-1).c.header.title.content,/已完成/);
  assert.doesNotMatch(JSON.stringify(updates.at(-1).c),/停止任务|panel-v1/);
  assert.doesNotMatch(JSON.stringify({cards,updates}),/private|secret/);
  assert.deepEqual(receipts,[['om_input','OnIt'],['om_input','rid']]);
  assert.equal(panels.take({...stop,eventId:'event',messageId:'om_card',chatId:'oc_local',createTime:Date.now()}),undefined);
});
test('late reaction and delayed card are finalized, cancellation wins over intermediate progress',async()=>{
  let accept;
  const barrier=new Promise(resolve=>accept=resolve);
  const {task,updates,receipts}=fixture({transport:{
    async react(){await barrier;return 'late'},
    async card(){await barrier;return {chatId:'oc_local',messageId:'om_card'}}
  }});
  task.request('OnIt');task.request('Progress');
  task.stage({id:'1',phase:'start',name:'测试'});
  await wait(40);
  task.set('retrying');task.end('已停止');accept();
  await until(()=>updates.length===1&&receipts.length===1);
  assert.equal(updates[0].flags.keep,false);
  assert.match(updates[0].c.header.title.content,/已停止/);
  assert.deepEqual(receipts,[['om_input','late']]);
});
test('progress failure does not invoke a model or repeat a failed card',async()=>{
  const {task,events}=fixture({transport:{async card(){throw Error('private')},async react(){throw Error('private')}}});
  task.request('Get');task.request('Progress');
  task.stage({id:'1',phase:'start',name:'测试'});
  await until(()=>events.length===1);
  task.request('Progress');
  task.stage({id:'2',phase:'start',name:'测试'});
  await wait(25);
  task.end('已完成');
  assert.deepEqual(events,['panel_failed']);
});

test('saved acknowledgement is not removed or replaced by a temporary icon',async()=>{
  for (const name of ['Get','OK']){
    const {task,receipts}=fixture();
    task.request('unknown');task.request(name);task.request('OnIt');task.end('已完成');
    await wait(5);
    assert.deepEqual(receipts,[['om_input',name]]);
  }
});

test('count only active tool time, once for overlapping tools, never time spent waiting for approval',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000});
  const {task,cards}=fixture({delay:12000});
  const tick=n=>t.mock.timers.tick(n);
  task.request('Progress');
  tick(90000);
  task.stage({id:'a',phase:'start',name:'测试'});
  task.stage({id:'b',phase:'start',name:'构建'});
  tick(6000);
  task.stage({id:'a',phase:'end',name:'测试'});
  task.set('approval');
  tick(30000);
  task.set('running');
  tick(5000);
  task.stage({id:'b',phase:'end',name:'构建'});
  tick(30000);
  assert.equal(cards.length,0);
  task.stage({id:'c',phase:'start',name:'修改文件'});
  tick(1000);
  assert.equal(cards.length,1);
  task.end('已完成');
});
