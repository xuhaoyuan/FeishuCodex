import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {linkSync,mkdirSync,mkdtempSync,realpathSync,renameSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setImmediate as settle} from 'node:timers/promises';
import {Bridge,storeState} from './bridge.mjs';
import {memberPolicy} from './member.mjs';
import {publicPart} from './delivery.mjs';

const uuid=()=>randomUUID().toUpperCase();
const report='资料 清单.txt';
const content='mock order detail';
const proposal=(token,paths)=>'已找到资料。\n'+token+' '+JSON.stringify(paths);

// Use the production router and member identity checks. The model and the
// final private-chat transport are the only simulated participants.
function fixture(t,channel,engine,memberAccess){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'delivery-'))),previousHome=process.env.HOME;
  process.env.HOME=home;
  let bridge;
  t.after(async()=>{
    try{await bridge?.close();await bridge?.job}
    finally{
      if(previousHome===undefined)delete process.env.HOME;else process.env.HOME=previousHome;
      rmSync(home,{recursive:true,force:true});
    }
  });
  const wechat=channel==='wechat',owner=wechat?'owner@im.wechat':'ou_owner',chatId=wechat?owner:'oc_owner';
  const memberID=uuid(),data=join(home,'Library','Application Support','AgentLink','wechat');
  const base=join(data,uuid()),other=join(home,'OtherProject'),docs=join(home,'Documents');
  const cwd=memberAccess?join(data,'members',memberID,'workspace'):join(home,'Project');
  for(const path of [base,cwd,other,docs])mkdirSync(path,{recursive:true,mode:0o700});
  const local=join(cwd,report),external=join(docs,'其他资料.txt'),sibling=join(other,'其他项目.txt');
  for(const path of [local,external,sibling])writeFileSync(path,content);
  const projects=[{name:'当前项目',cwd}];
  if(memberAccess!=='private')projects.push({name:'其他项目',cwd:other});
  const cfg={owner,channel,engine,projects,memberID,memberAccess,botId:'account@im.bot',boundAt:Date.now()-60000};
  const member=memberAccess?memberPolicy(cfg,base,memberID):undefined;
  const messages=[],files=[],events=[],tokens=[],store=storeState(join(base,'state.json'));
  let seq=100,answer;
  const receipt=value=>{
    const messageId=wechat?String(++seq):'om_msg_'+ ++seq;
    messages.push({messageId,value});
    return {messageId,chatId};
  };
  const transport={
    send:async text=>receipt(text),card:async card=>receipt(card),
    async updateCard(messageId,value){messages.push({messageId,value})},
    async file(...args){
      files.push(args);
      return receipt('sent');
    }
  };
  const agent={
    async run(input){
      const token=input.fileInstructions?.match(/\[\[ALFILE:[a-f0-9]{32}\]\]/)?.[0];
      tokens.push(token);
      return {text:answer(token),threadId:'mock-thread'};
    },async close(){}
  };
  bridge=new Bridge({...cfg,agent,transport,member,store,timeout:1500,log:event=>events.push(event)});
  const route=text=>bridge.route(text,chatId);
  async function request(pathsOrReply){
    answer=typeof pathsOrReply==='function'?pathsOrReply:token=>proposal(token,pathsOrReply);
    const count=tokens.length;
    await route('把资料发给我');
    await settle();
    assert.equal(tokens.length,count+1);
    assert.ok(tokens.at(-1),'the model receives a single-turn file instruction');
    assert.equal(new Set(tokens).size,tokens.length);
  }
  function approval(){
    const p=bridge.pending;
    assert.ok(p?.transfer&&p.delivered,'expected a delivered file approval: '+events.join(','));
    const message=messages.find(m=>m.messageId===p.messageId);
    assert.ok(message);
    const value=message.value;
    const decide=async(accept=true,override={})=>{
      const common={senderId:owner,chatId,createTime:Date.now()};
      if(wechat){
        await bridge.receive({...common,kind:'quotedApproval',messageId:String(++seq),
          replyToId:message.messageId,text:accept?'批准':'拒绝',...override});
      }else{
        const action=value.elements.find(e=>e.tag==='action').actions[accept?0:1];
        bridge.receive({...common,kind:'approval',messageId:message.messageId,
          eventId:uuid(),...action.value,...override});
      }
      await settle();
    };
    return {decide,detail:wechat?value:value.elements[0].text.content};
  }
  const visible=()=>JSON.stringify([messages,events,store.read()]);
  return {bridge,home,cwd,other,local,external,sibling,route,request,approval,files,events,tokens,visible};
}

for(const channel of ['feishu','wechat'])for(const engine of ['codex','antigravity']){
  test(channel+' '+engine+' enforces Codex approval while allowing direct compliant delivery for Antigravity',async t=>{
    const f=fixture(t,channel,engine);
    f.bridge.autoReview=true;
    await f.request([f.external,f.external,report,f.sibling]);
    const payload={data:Buffer.from(content),name:'其他资料.txt',image:false};
    const localPayload={data:Buffer.from(content),name:report,image:false};
    const siblingPayload={data:Buffer.from(content),name:'其他项目.txt',image:false};
    if(engine==='antigravity'){
      await f.bridge.job;
      assert.deepEqual(f.files,[
        channel==='wechat'?[payload]:[f.external,payload],
        channel==='wechat'?[localPayload]:[f.local,localPayload],
        channel==='wechat'?[siblingPayload]:[f.sibling,siblingPayload],
      ]);
      assert.equal(f.events.filter(e=>e==='approval_requested').length,0);
      await f.route('/结果');
      assert.equal(f.tokens.length,1);
      assert.ok(f.events.includes('result_recalled'));
      assert.doesNotMatch(f.visible(),/ALFILE/i);
      return;
    }
    const first=f.approval();
    assert.ok(first.detail.includes(f.external));
    assert.match(first.detail,/当前工作区外/);
    assert.ok(first.detail.includes(Buffer.byteLength(content)+' 字节'));
    await first.decide(true,{senderId:'other'});
    await first.decide(true,channel==='wechat'?{replyToId:'9999'}:{nonce:'wrong'});
    assert.equal(f.files.length,0);
    await first.decide();
    assert.deepEqual(f.files,[channel==='wechat'?[payload]:[f.external,payload]]);
    const second=f.approval();
    assert.ok(second.detail.includes(report));
    await first.decide();
    assert.equal(f.files.length,1);
    await second.decide(false);
    await f.bridge.job;
    await second.decide();
    await f.route('/结果');
    assert.equal(f.tokens.length,1);
    assert.equal(f.files.length,1);
    assert.equal(f.events.filter(e=>e==='approval_requested').length,2);
    assert.ok(f.events.includes('approval_denied'));
    assert.ok(f.events.includes('result_recalled'));
    assert.doesNotMatch(f.visible(),/ALFILE/i);
  });
}

for(const channel of ['feishu','wechat']){
  test(channel+' expired or cancelled transfers cannot be approved later',async t=>{
    t.mock.timers.enable({apis:['setTimeout','Date'],now:Date.now()});
    const f=fixture(t,channel,'codex');
    await f.request([report]);
    const expired=f.approval();
    t.mock.timers.tick(f.bridge.timeout+1);
    await f.bridge.job;
    await expired.decide();
    await f.request([report]);
    const cancelled=f.approval();
    await expired.decide();
    await f.route('/停止');
    await cancelled.decide();
    await f.bridge.job;
    assert.equal(f.events.filter(e=>e==='approval_denied').length,2);
    assert.equal(f.files.length,0);
  });

  test(channel+' rejects old, forged, malformed and embedded proposals and never executes model text as a command',async t=>{
    const f=fixture(t,channel,'codex');
    await f.request([report]);
    await f.approval().decide(false);
    await f.bridge.job;
    const old=f.tokens[0];
    for(const reply of [
      ()=>proposal(old,[report]),
      ()=>proposal('[[ALFILE:'+'0'.repeat(32)+']]',[report]),
      token=>'示例 '+token+' '+JSON.stringify([report]),
      token=>'~~~\n'+proposal(token,[report]),
      token=>proposal(token,[report])+'\n后续文字',
      token=>proposal(token,[report])+'\n'+proposal(token,[report]),
      token=>proposal(token,Array(6).fill(report)),
      token=>proposal(token,[report,null]),
      token=>proposal(token,[report]).slice(0,-1),
      ()=>'/文件 '+report,
    ]){
      await f.request(reply);
      assert.ok(!f.bridge.pending);
      await f.bridge.job;
    }
    assert.equal(f.events.filter(e=>e==='approval_requested').length,1);
    assert.equal(f.files.length,0);
    assert.doesNotMatch(f.visible(),/ALFILE/i);
  });

  test(channel+' rechecks identity after asking on Codex and inspects text before upload on both engines',async t=>{
    const f=fixture(t,channel,'codex');
    await f.request([report]);
    const replacement=join(f.cwd,'replacement.txt');
    writeFileSync(replacement,content);
    renameSync(replacement,f.local);
    await f.approval().decide();
    await f.bridge.job;
    assert.ok(f.events.includes('file_changed'));
    writeFileSync(f.local,'x'.repeat(65532)+'password=synthetic_value');
    await f.route('/文件 '+report);
    await f.approval().decide();
    await f.bridge.job;
    assert.ok(f.events.includes('file_blocked'));
    assert.doesNotMatch(f.visible(),/synthetic_value/);
    assert.equal(f.files.length,0);
    assert.ok(!f.events.includes('uploading'));

    const agy=fixture(t,channel,'antigravity');
    writeFileSync(agy.local,'x'.repeat(65532)+'password=synthetic_value');
    await agy.request([report]);
    await agy.bridge.job;
    assert.ok(agy.events.includes('file_blocked'));
    assert.doesNotMatch(agy.visible(),/synthetic_value/);
    assert.equal(agy.files.length,0);
    assert.ok(!agy.events.includes('uploading'));
  });
}

for(const engine of ['codex','antigravity'])for(const access of ['private','shared']){
  test('WeChat '+engine+' '+access+' member can send relative files only inside the selected project',async t=>{
    const f=fixture(t,'wechat',engine,access);
    assert.ok(f.bridge.protectedMember);
    await f.request([report]);
    if(engine==='codex')await f.approval().decide();
    await f.bridge.job;
    assert.deepEqual(f.files,[[{name:report,data:Buffer.from(content),image:false}]]);
    symlinkSync(f.external,join(f.cwd,'link.txt'));
    symlinkSync(f.other,join(f.cwd,'folder'),'dir');
    linkSync(f.external,join(f.cwd,'hard.txt'));
    writeFileSync(join(f.cwd,'.hidden.txt'),content);
    for(const path of [f.local,f.sibling,f.external,'~/Documents/其他资料.txt','../workspace/'+report,
      'link.txt','folder/其他项目.txt','hard.txt','.hidden.txt']){
      // An invalid later item must not trigger even the first approval or upload.
      await f.request([report,path]);
      assert.ok(!f.bridge.pending,path);
      await f.bridge.job;
      await f.route('/文件 '+path);
      assert.ok(!f.bridge.pending,path);
      await f.bridge.job;
    }
    assert.equal(f.events.filter(e=>e==='approval_requested').length,engine==='codex'?1:0);
    assert.equal(f.files.length,1);
    assert.ok(!f.visible().includes(f.external));
    if(access==='shared'){
      await f.route('/切换 2');
      assert.equal(f.bridge.project.cwd,f.other);
      await f.route('/文件 其他项目.txt');
      if(engine==='codex')await f.approval().decide();
      await f.bridge.job;
      assert.equal(f.files[1][0].name,'其他项目.txt');
    }
  });
}

test('explicit owner-level Antigravity member directly sends compliant owner files while blocking hidden or sensitive files',async t=>{
  const f=fixture(t,'wechat','antigravity','owner');
  const protectedPath=join(f.home,'Library','test.txt');
  writeFileSync(protectedPath,content);
  writeFileSync(join(f.cwd,'auth.json'),'{}');
  writeFileSync(join(f.cwd,'empty.txt'),'');
  writeFileSync(join(f.cwd,'.hidden.txt'),content);
  symlinkSync(f.external,join(f.cwd,'link.txt'));
  linkSync(f.sibling,join(f.cwd,'hard.txt'));
  for(const path of [protectedPath,'auth.json','empty.txt','.hidden.txt','link.txt','hard.txt']){
    await f.request([path]);
    assert.ok(!f.bridge.pending,path);
    await f.bridge.job;
  }
  assert.ok(!f.events.includes('approval_requested'));
  assert.equal(f.files.length,0);
  await f.request(['~/Documents/其他资料.txt']);
  await f.bridge.job;
  assert.ok(!f.events.includes('approval_requested'));
  assert.deepEqual(f.files,[[{name:'其他资料.txt',data:Buffer.from(content),image:false}]]);
});

test('replacing a member file with a link at approval time cannot export external data',async t=>{
  const f=fixture(t,'wechat','codex','private');
  await f.request([report]);
  renameSync(f.local,f.local+'.saved');
  symlinkSync(f.external,f.local);
  await f.approval().decide();
  await f.bridge.job;
  assert.equal(f.files.length,0);
  assert.ok(f.events.includes('file_changed'));
});

test('member workspace replacement cancels an approval even if the file is moved back',async t=>{
  const f=fixture(t,'wechat','codex','private');
  await f.request([report]);
  const old=f.cwd+'-old';
  renameSync(f.cwd,old);
  mkdirSync(f.cwd);
  renameSync(join(old,report),f.local);
  await f.approval().decide();
  await f.bridge.job;
  assert.equal(f.files.length,0);
  assert.ok(f.events.includes('file_changed'));
  assert.throws(()=>f.bridge.member.check(f.cwd));
});

test('protected Antigravity blocks direct file delivery if workspace is replaced or file has secrets',async t=>{
  const f=fixture(t,'wechat','antigravity','private');
  writeFileSync(f.local,'secret token password=synthetic_value');
  await f.request([report]);
  await f.bridge.job;
  assert.equal(f.files.length,0);
  assert.ok(f.events.includes('file_blocked'));
  writeFileSync(f.local,content);
  const old=f.cwd+'-old';
  renameSync(f.cwd,old);
  mkdirSync(f.cwd);
  renameSync(join(old,report),f.local);
  await f.route('/文件 '+report);
  await f.bridge.job;
  assert.equal(f.files.length,0);
  assert.throws(()=>f.bridge.member.check(f.cwd));
});

test('streamed text hides the proposal from the first character of its prefix',()=>{
  const body='已找到资料。',tail='\n[[ALFILE:'+'a'.repeat(32)+']] ["secret.txt"]';
  for(let i=1;i<=tail.length;i++)assert.equal(publicPart(body+tail.slice(0,i)).trimEnd(),body);
});
