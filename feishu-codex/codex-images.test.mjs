import {test} from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {lstatSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,renameSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {execute} from './codex.mjs';

// Synthetic app-server events only. No model, chat or network calls.
const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
const gif='R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
const threadId='this-thread',turnId='current-turn';
const image=(overrides={})=>({type:'imageGeneration',id:'im1',status:'completed',failure:null,result:png,...overrides});
const message=(text,phase='final_answer')=>({type:'agentMessage',phase,id:'assistant',text});
function fixture(t,{wechat=false,member=false,read,check}={}){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'agentlink-images-')));
  t.after(()=>rmSync(root,{force:true,recursive:true}));
  const cwd=join(root,'workspace'),host=join(root,'host');
  mkdirSync(cwd);mkdirSync(host);
  const cancel=new AbortController(),stages=[],updates=[],calls=[];
  const rpc={async call(method,params){
    if(method==='turn/start')return {turn:{id:turnId,status:'inProgress'}};
    calls.push([method,params]);
    return read?.();
  }};
  const result=execute(rpc,{threadId,cwd:member?host:cwd,signal:cancel.signal,wechat,input:[],
    member:member?{imageWorkspace:{cwd,check:check??(()=>true)}}:undefined,
    [wechat?'onTool':'onStage']:event=>stages.push(event),
    onAnswerReady:()=>updates.push('ready'),onCommentary:s=>updates.push(s),onAnswerDelta:s=>updates.push(s)});
  function notify(method,params){rpc.handle({method,params:{threadId,turnId,...params}})}
  const complete=(item,route)=>notify('item/completed',{item,...route});
  const start=item=>notify('item/started',{item});
  function finish(items=[],status='completed'){
    notify('turn/completed',{turn:{id:turnId,status,items}});
    return result;
  }
  return {calls,cwd,host,root,updates,stages,start,notify,complete,finish,cancel};
}

for(const channel of ['feishu','wechat','member'])test(channel+' delivers only validated native generation bytes in the actual workspace',async t=>{
  let checks=0;
  const f=fixture(t,{wechat:channel!=='feishu',member:channel==='member',check:()=>{checks++}});
  const privatePath=join(f.root,'Private directory','prior.png');
  mkdirSync(join(f.root,'Private directory'));
  writeFileSync(privatePath,'not an image');
  const item=image({savedPath:privatePath});
  const search={type:'webSearch',id:'find',query:'sensitive query'};
  f.start(search);f.complete(search);
  f.start({...item,status:'inProgress',result:''});
  f.complete(item);f.complete(image({id:'im2'}));
  f.complete(message('查看 '+privatePath,'commentary'));
  const reply=message('画好了。\n![图](file://'+encodeURI(privatePath)+')\n[[ALFILE:secret]] ["'+privatePath+'"]');
  f.start(reply);f.complete(reply);
  const result=await f.finish([item,reply]);
  assert.equal(result.threadId,threadId);
  assert.equal(result.text,'画好了。');
  assert.deepEqual(f.updates,['ready']);
  assert.deepEqual(f.stages.map(x=>[x.name,x.phase,x.status]),[
    ['查询资料','start','unknown'],['查询资料','end','completed'],
    ['生成图片','start','unknown'],['生成图片','end','completed']]);
  assert.doesNotMatch(JSON.stringify(f.stages),/sensitive|prior|im1|find/);
  assert.equal(result.generatedFiles.length,1);
  const name=result.generatedFiles[0],file=join(f.cwd,name);
  assert.match(name,/^image-[a-f0-9-]+\.png$/);
  assert.equal(readFileSync(file).toString('base64'),png);
  assert.equal(lstatSync(file).nlink,1);
  assert.equal(lstatSync(file).mode&0o777,0o600);
  assert.deepEqual(readdirSync(f.cwd),[name]);
  assert.deepEqual(readdirSync(f.host),[]);
  if(channel==='member')assert(checks>=2);
});

test('a completed snapshot can supply an image with no assistant text, or a thread-scoped image reference',async t=>{
  const f=fixture(t,{read:()=>({data:[{id:turnId,status:'completed',itemsView:'full',items:[
    image({id:'im2',result:'data:image/gif;base64,'+gif}),
  ]}]})});
  const result=await f.finish([image(),image({id:'im2',fileId:'server-file',result:undefined})]);
  assert.deepEqual(f.calls,[['thread/turns/list',{threadId,sortDirection:'desc',limit:1,itemsView:'full'}]]);
  assert.match(result.text,/图片已生成/);
  assert.equal(result.generatedFiles.length,2);
  assert.match(result.generatedFiles[1],/\.gif$/);
  assert.equal(readFileSync(join(f.cwd,result.generatedFiles[1])).toString('base64'),gif);
});

test('an omitted payload is restored only for a unique public completed image from this exact turn',async t=>{
  for(const override of [{id:'other'},{itemsView:'summary'},{status:'inProgress'},{items:[image(),image()]},
    {items:[image({id:'stale'})]},{items:[image({status:'failed'})]},{items:[image({hidden:true})]},
    {items:[image({generationId:'different'})]},{items:[image({type:'userMessage'})]}]){
    const f=fixture(t,{read:()=>({data:[{id:turnId,status:'completed',itemsView:'full',items:[image()],...override}]})});
    f.complete(image({result:'',generationId:'fresh'}));
    assert.deepEqual((await f.finish()).generatedFiles,[]);
    assert.deepEqual(readdirSync(f.cwd),[]);
  }
});

test('a separate file proposal survives a native image on the same turn',async t=>{
  const f=fixture(t);
  const marker='[[ALFILE:fixture]] ["/Users/me/Documents/report.pdf"]';
  const result=await f.finish([image(),message('已整理。\n![图](/tmp/secret.png)\n'+marker)]);
  assert.equal(result.text,'已整理。\n'+marker);
  assert.equal(result.generatedFiles.length,1);
});

test('enforce five images per turn and 30 MiB per image before decoding',async t=>{
  const f=fixture(t);
  const variants=Array.from({length:6},(_,index)=>{
    const data=Buffer.from(gif,'base64');
    data[13]=index;
    return image({id:'gif'+index,result:data.toString('base64')});
  });
  const result=await f.finish(variants);
  assert.equal(result.generatedFiles.length,5);
  assert.equal(readdirSync(f.cwd).length,5);
  assert.match(result.text,/部分图片/);
  const large=fixture(t);
  const over=png.slice(0,16)+'A'.repeat(40*1024*1024+64);
  assert.deepEqual((await large.finish([image({result:over})])).generatedFiles,[]);
  assert.deepEqual(readdirSync(large.cwd),[]);
});

test('refuse mismatched media, tampering, foreign packets, private items and URLs without ever reading savedPath',async t=>{
  for(const overrides of [{status:'failed'},{failure:{}},{id:' '},{hidden:true},{moderation:{moderated:true}},
    {result:'data:image/jpeg;base64,'+png},{result:png+'!!'},{result:'YWJj'},{result:''},
    {result:undefined,fileId:'id'},{result:'https://invalid.test/image.png'}]){
    const f=fixture(t,{read:()=>({url:'file:///etc/hosts'})});
    const savedPath=join(f.host,'private.png');
    writeFileSync(savedPath,Buffer.from(png,'base64'));
    f.complete(image({id:'other'}),{threadId:'wrong'});
    f.complete(image({id:'stale'}),{turnId:'before'});
    f.complete(image({savedPath,...overrides}));
    const result=await f.finish([message('![private]('+savedPath+')')]);
    assert.deepEqual(result.generatedFiles,[]);
    assert.doesNotMatch(result.text,/private/);
    assert.deepEqual(readdirSync(f.cwd),[]);
  }
});

test('moderation, contradictory snapshots, failed turns and cancellation do not leave image files',async t=>{
  for(const mode of ['moderation','conflict','hidden','failed','interrupted','cancel']){
    const f=fixture(t,{read:()=>{f.cancel.abort();return {result:png}}});
    f.complete(mode==='cancel'?image({result:'',fileId:'id'}):image());
    if(mode==='moderation')f.notify('turn/moderationMetadata',{metadata:{blocked:true}});
    if(['failed','interrupted','cancel'].includes(mode))await assert.rejects(f.finish([],mode==='cancel'?'completed':mode));
    else assert.deepEqual((await f.finish([image(mode==='conflict'?{result:gif}:{hidden:mode==='hidden'})])).generatedFiles,[]);
    assert.deepEqual(readdirSync(f.cwd),[]);
  }
});

test('replaced, redirected or revoked member roots never receive the bytes',async t=>{
  for(const mode of ['replace','link','revoke','late']){
    let checks=0;
    const f=fixture(t,{member:true,check:()=>{if(mode==='revoke'||mode==='late'&&++checks===4)throw Error('private')}});
    f.complete(image());
    if(mode==='replace'||mode==='link'){
      renameSync(f.cwd,join(f.root,'was'));
      if(mode==='replace')mkdirSync(f.cwd);
      else symlinkSync(f.host,f.cwd);
    }
    const result=await f.finish();
    assert.deepEqual(result.generatedFiles,[]);
    assert.deepEqual(readdirSync(f.cwd),[]);
    assert.deepEqual(readdirSync(f.host),[]);
  }
});

test('final answer callbacks begin once before text previews, and never expose generated paths',async t=>{
  const f=fixture(t);
  f.start(message(''));
  f.notify('item/agentMessage/delta',{itemId:'assistant',delta:'正文'});
  f.complete(message('正文'));
  assert.equal((await f.finish()).text,'正文');
  assert.deepEqual(f.updates,['ready','正文']);
  const other=fixture(t);
  other.complete(message('![图](/Users/sample/.codex/generated_images/secret.png)'));
  const result=await other.finish();
  assert.deepEqual(other.calls,[]);
  assert.doesNotMatch(JSON.stringify([other.updates,result]),/secret|generated_images/);
  assert.deepEqual(readdirSync(other.cwd),[]);
});

// Match the envelope emitted before and after a real 0.179.0 generation,
// with identifiers, categories, prompt and image replaced by test fixtures.
test('a clear prompt check can accompany a completed generation, ambiguous or blocked checks stay closed',async t=>{
  const ok={results:[{category_flags:[]}],is_blocked:false};
  const envelope=outputs=>({prompt:{omnimod:{protection_type:'fixture',outputs}},
    generation:{},tool_call:{},tool_response:{},commentary:{}});
  const allowed=envelope([ok]);
  for(const check of [allowed,envelope([{...ok,is_blocked:true}]),envelope([ok,{...ok,is_blocked:true}]),
    envelope([{results:ok.results}]),envelope([]),{...allowed,generation:{blocked:true}},
    {...allowed,other:{}},{blocked:true},{},false]){
    const f=fixture(t,{wechat:true,member:true});
    f.notify('turn/moderationMetadata',{metadata:check});
    f.start(image({status:'in_progress',result:''}));
    f.complete(image({savedPath:'/private/tmp/private.png'}));
    f.notify('turn/moderationMetadata',{metadata:allowed});
    const result=await f.finish([message('已生成。')]);
    const count=check===allowed?1:0;
    assert.equal(result.generatedFiles.length,count);
    assert.equal(readdirSync(f.cwd).length,count);
    assert.doesNotMatch(result.text,/private.png/);
  }
});

test('image failure does not discard the final answer or independent document proposal',async t=>{
  const f=fixture(t);
  const marker='[[ALFILE:fixture]] ["report.pdf"]';
  const result=await f.finish([image({failure:{},status:'failed'}),message('文档已整理。\n'+marker)]);
  assert.deepEqual(result.generatedFiles,[]);
  assert.match(result.text,/未能安全取得.*\n文档已整理/);
  assert.ok(result.text.endsWith(marker));
});
