import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,statSync,writeFileSync,utimesSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as wait} from 'node:timers/promises';
import {Inbox,inspectFile} from './inbox.mjs';
import {taskProgress} from './progress.mjs';

function fixture(t){
  const base=mkdtempSync(join(realpathSync(tmpdir()),'wechat-cache-'));
  const current={scope:'binding-project-1',calls:0};
  const make=()=>new Inbox({base,scope:()=>current.scope,groupMs:5,
    transport:{download:async()=>{current.calls++;return Buffer.from('example')}},suspect:/example-password/,log:()=>{}});
  current.inbox=make();
  current.restart=()=>{current.inbox.close();current.inbox=make()};
  current.push=msg=>new Promise(resolve=>current.inbox.push({messageId:'133',text:'说明',...msg},
    x=>resolve(x),e=>resolve({error:e})));
  current.quote=()=>current.push({messageId:'134',text:'接着说',ref:{svr_id:'133'}});
  current.file=()=>current.push({media:[{type:4,file_item:{file_name:'client.log'}}]});
  t.after(()=>{current.inbox.close();rmSync(base,{recursive:true,force:true})});
  return current;
}
test('private files and quotes survive restart and stay scoped, clear unlinks both',async t=>{
  const f=fixture(t),a=await f.file();
  f.inbox.remember(a.records);
  const root=f.inbox.root,archive=join(root,'quotes.json'),file=a.attachments[0].path;
  for(const [p,mode] of [[root,0o700],[archive,0o600],[file,0o600]])assert.equal(statSync(p).mode&0o777,mode);
  f.restart();
  assert.equal((await f.quote()).attachments[0].path,file);
  f.scope='binding-project-2';
  assert.match((await f.quote()).error,/过期/);
  f.scope='binding-project-1';
  f.inbox.clear();
  assert.deepEqual(readdirSync(root),[]);
  assert.match((await f.quote()).error,/过期/);
});
test('altered content is not included in quotes, expired data is swept on startup',async t=>{
  const f=fixture(t),a=await f.file(),file=a.attachments[0].path;
  f.inbox.remember(a.records);
  writeFileSync(file,'changed');
  assert.match((await f.quote()).error,/过期/);
  const time=Date.now()-25*3600000;
  utimesSync(file,new Date(time),new Date(time));
  const p=join(f.inbox.root,'quotes.json'),rows=JSON.parse(readFileSync(p,'utf8'));
  rows[0][1].at=time;
  writeFileSync(p,JSON.stringify(rows));
  f.restart();
  assert.deepEqual(JSON.parse(readFileSync(p,'utf8')),[]);
  assert.deepEqual(readdirSync(f.inbox.root),['quotes.json']);
});
test('recent history stays bounded and approval codes and tokens are not archived',async t=>{
  const f=fixture(t);
  f.inbox.remember(Array.from({length:164},(_,i)=>({id:String(i+1),text:'message '+i})));
  for(const text of ['token=fixture','session_id=fixture','passwd=fixture','批准 11112222','/批准 11112222','审批 · 等待确认']){
    f.inbox.remember([{id:'288',text}]);
    assert.ok((await f.push({text,media:[{type:4,file_item:{file_name:'client.log'}}]})).error);
  }
  assert.equal(f.calls,0);
  assert.throws(()=>inspectFile('token=fixture.log',Buffer.from('abc'),/unused/));
  const data=JSON.parse(readFileSync(join(f.inbox.root,'quotes.json'),'utf8'));
  assert.equal(data.length,160);
  assert.equal(data[0][1].text,'message 4');
  assert.equal(data.at(-1)[1].text,'message 163');
});
test('closing a stalled progress request cancels transport and skips queued result',async()=>{
  const calls=[],events=[];
  const p=taskProgress({progress:(item,id,signal)=>new Promise((resolve,reject)=>{
    calls.push({item,signal});signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
  })},e=>events.push(e),{delay:1,interval:0});
  p.onTool({id:'local-id',name:'测试',phase:'start'});
  await wait(15);
  const keep=setTimeout(()=>{},2000);
  try{await p.close()}finally{clearTimeout(keep)}
  await wait(5);
  assert.equal(calls.length,1);
  assert.equal(calls[0].signal.aborted,true);
  assert.deepEqual(events,[]);
});
