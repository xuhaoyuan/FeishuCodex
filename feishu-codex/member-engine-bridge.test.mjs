import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdirSync,mkdtempSync,realpathSync,rmSync,renameSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {Bridge,storeState} from './bridge.mjs';
import {memberPolicy} from './member.mjs';
import {monitor,workspaceLocks} from './main.mjs';

const key=()=>randomUUID().toUpperCase();
const quote=(id,text='embedded copy')=>({kind:'input',ref:{svr_id:id,message_item:{text_item:{text}}}});

// Persist actual bridge state between launches. Only the agent and network
// are simulated, including a deliberately overbroad conversation listing.
function fixture(t){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'agentlink-members-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const shared={name:'共享项目',cwd:join(root,'project')};
  mkdirSync(shared.cwd);
  const acquire=workspaceLocks(join(root,'locks')),now=Date.now(),catalog=[];
  let serial=100;
  return name=>{
    const memberID=key(),home=join(root,'data','wechat'),base=join(home,key());
    const own={name,cwd:join(home,'members',memberID,'workspace')};
    for(const path of [base,own.cwd])mkdirSync(path,{recursive:true,mode:0o700});
    const store=storeState(join(base,'state.json'));
    return (engine,memberAccess='shared',options={})=>{
      const config={engine,memberID,memberAccess,memberAccessAt:now-60000,boundAt:now-90000,
        owner:name+'@im.wechat',botId:name+'@im.bot',projects:memberAccess==='private'?[own]:[own,shared],...options};
      const member=memberPolicy(config,base,memberID);
      const mon=monitor(base),answers=[],calls=[],agent={
        async run(request){
          calls.push(request);
          const threadId=request.threadId??key();
          if(!request.threadId)catalog.push({id:threadId,cwd:request.cwd,title:request.text});
          return {threadId,text:'answer-'+request.text};
        },
        async list(){return [...catalog,{cwd:shared.cwd,id:'unrelated',title:'foreign session'}]},
        async close(){},
      };
      const reviewStore=storeState(join(base,engine+'-review.json'));
      const bridge=new Bridge({...config,member,agent,channel:'wechat',store,acquire,reviewStore,
        inboxBase:base,groupMs:1,timeout:1000,changed:mon.update,log:mon.log,
        transport:{async send(text){answers.push(text);return {messageId:String(++serial)}}}});
      mon.bind(bridge);
      t.after(()=>bridge.close());
      async function send(text,extra={},finish=true){
        const start=answers.length;
        await bridge.receive({senderId:config.owner,chatId:config.owner,messageId:String(++serial),createTime:Date.now(),text,...extra});
        for(let i=0;bridge.inbox.busy&&i<1000;i++)await wait(1);
        assert.ok(!bridge.inbox.busy);
        if(finish)await bridge.job;
        return answers.slice(start).join('\n');
      }
      return {bridge,agent,calls,send,store,reviewStore,own,shared,health:()=>storeState(join(base,'health.json')).read()};
    };
  };
}

for(const access of ['shared','owner'])test(access+' members keep thread IDs, approvals and quotes separate across engine switches',async t=>{
  const member=fixture(t),family=member('family'),other=member('other'),switchAt=Date.now()-15000;
  const a=family('codex',access);
  await a.send('/切换 2');
  await a.send('codex-only',{messageId:'7'});
  const original=a.bridge.id;
  if(access==='shared')assert.deepEqual(a.store.read().agentLinkGroups['微信成员会话'][a.shared.cwd],[original]);
  await a.bridge.close();

  const b=family('antigravity',access,{memberEngineAt:switchAt});
  assert.equal(b.bridge.id,undefined);
  assert.equal(b.bridge.project.cwd,a.shared.cwd);
  assert.equal(await b.send('pre-switch',{createTime:switchAt-1}),'');
  assert.equal(await b.send('replay',{messageId:'7'}),'');
  assert.match(await b.send('cross-agent',quote('7')),/没找到这条引用/);
  assert.doesNotMatch(await b.send('/结果'),/codex-only/);
  assert.equal(b.calls.length,0);
  if(access==='owner'){
    assert.equal(b.bridge.autoReview,true);
    const run=b.agent.run;
    b.agent.run=async request=>{
      request.onReview('manual');
      return {threadId:'agy',text:'done'};
    };
    await b.send('fallback');
    assert.match(await b.send('/状态'),/主账号权限.*Auto 不可用/);
    assert.equal(b.health().antigravityReview,'fallback');
    await b.send('/自动审批 关闭');
    await b.send('/新建');
    b.agent.run=run;
  }
  await b.send('agy-only',{messageId:'8'});
  const current=b.bridge.id;
  assert.notEqual(current,original);
  const c=other('antigravity',access);
  await c.send('/切换 2');
  await c.send('other-only');
  for(const cmd of ['/会话','/分区']){
    const rows=await b.send(cmd);
    assert.match(rows,/agy-only/);
    assert.doesNotMatch(rows,/other-only|codex-only|foreign session/);
    assert.doesNotMatch(await c.send(cmd),/agy-only|codex-only|foreign session/);
  }
  assert.match(await c.send('cross-member',quote('8')),/没找到这条引用/);
  await b.send('/新建');
  assert.match(await b.send('cross-session',quote('8')),/没找到这条引用/);
  await b.send('/会话');
  await b.send('/继续 1');
  assert.equal(b.bridge.id,current);
  await b.bridge.close();

  const back=family('codex',access,{memberEngineAt:switchAt+1000});
  assert.equal(back.bridge.id,original);
  assert.equal(back.bridge.autoReview,false);
  assert.match(await back.send('valid',quote('7')),/codex-only/);
  assert.doesNotMatch(back.calls.at(-1).text,/embedded copy/);
  assert.match(await back.send('cross-agent',quote('8')),/没找到这条引用/);
  if(access==='owner')await back.send('/自动审批 开启');
  await back.bridge.close();
  const again=family('antigravity',access,{memberEngineAt:switchAt+2000});
  assert.equal(again.bridge.id,current);
  assert.equal(again.bridge.autoReview,false);
  assert.match(await again.send('resumed',quote('8')),/agy-only/);
  assert.equal(again.calls.at(-1).threadId,current);
  await again.bridge.close();

  const revoked=family('antigravity','private',{memberAccessAt:switchAt+4000,memberEngineAt:switchAt+2000});
  assert.equal(revoked.bridge.id,undefined);
  assert.equal(revoked.bridge.project.cwd,revoked.own.cwd);
  assert.equal(await revoked.send('before revocation',{createTime:switchAt+3000}),'');
  assert.match(await revoked.send('old grant',quote('8')),/没找到这条引用/);
  assert.equal(revoked.calls.length,0);
  await revoked.bridge.close();
  const restored=family('codex',access,{memberAccessAt:switchAt+6000});
  assert.equal(restored.bridge.autoReview,false);
  await restored.send('/切换 2');
  assert.doesNotMatch(await restored.send('/会话'),/codex-only|agy-only/);
  assert.match(await restored.send('old grant',quote('7')),/没找到这条引用/);
});

test('protected Antigravity never advertises or accepts CLI branch, host approvals or Auto, while supporting verified inline media',async t=>{
  const h=fixture(t)('member')('antigravity','private');
  const {bridge,send,agent,calls}=h;
  const help=await send('/帮助');
  assert.match(help,/Antigravity/);
  assert.doesNotMatch(help,/Auto|\/分支/);
  assert.match(help,/截图|PDF/);
  assert.match(await send('/状态'),/Antigravity.*受保护/);
  assert.equal(h.health().antigravityReview,undefined);
  assert.equal(h.health().codexAutoReview,undefined);
  assert.match(await send('/自动审批 开启'),/Mac/);
  assert.equal(bridge.autoReview,false);
  assert.equal(h.reviewStore.read(),null);
  let forks=0,downloads=0;
  agent.fork=async()=>{forks++;return 'new'};
  const png=Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489','hex');
  bridge.transport.download=async()=>{downloads++;return png};
  // Valid image attachment is downloaded, validated, and passed to protected MemberAgent.
  await send('帮我看看这张图',{kind:'input',media:[{type:2,image_item:{}}]});
  assert.equal(downloads,1);
  assert.equal(calls.at(-1).attachments?.length,1);
  assert.equal(calls.at(-1).attachments[0].kind,'image');
  // Unsupported file extension (e.g. .zip) is rejected without downloading.
  assert.match(await send('',{kind:'input',media:[{type:4,file_item:{file_name:'archive.zip'}}]}),/Antigravity|UTF-8/);
  assert.equal(downloads,1);
  await send('',{kind:'input',media:[{type:3,voice_item:{text:'hello'}}]});
  assert.match(calls.at(-1).text,/微信语音转写\s+hello/);
  assert.match(await send('/分支'),/不支持/);
  assert.equal(forks,0);
  const approvals=[];
  agent.run=async request=>{
    for(const kind of ['command','edit'])
      approvals.push(await request.onApproval({kind,cwd:request.cwd,command:'not executed'}));
    return {threadId:request.threadId,text:'done'};
  };
  assert.equal(await send('test'),'done');
  assert.deepEqual(approvals,[false,false]);
});

test('owner Antigravity ignores orphaned selections and rejects a changed directory before session listing or fork',async t=>{
  const family=fixture(t)('family'),a=family('antigravity','owner');
  await a.send('known');
  await a.bridge.close();
  const state=a.store.read();
  state.channelThreads.wechat.antigravity[a.own.cwd]='unrelated';
  a.store.write(state);
  const b=family('antigravity','owner');
  assert.equal(b.bridge.id,undefined);
  await b.send('/会话');
  await b.send('/继续 1');
  assert.equal(b.bridge.id,a.bridge.id);
  renameSync(a.own.cwd,a.own.cwd+'-old');
  mkdirSync(a.own.cwd);
  let attempts=0;
  b.agent.fork=b.agent.list=async()=>{attempts++};
  for(const cmd of ['/分支','/会话'])assert.match(await b.send(cmd),/没有完成/);
  assert.equal(attempts,0);
});

test('owner Antigravity only forks its selected conversation and ignores earlier approval receipts',async t=>{
  const family=fixture(t)('family');
  const codex=family('codex','owner');
  await codex.send('/测试审批',{},false);
  const old=codex.bridge.pending.messageId;
  await codex.send('拒绝',{kind:'quotedApproval',replyToId:old});
  await codex.bridge.close();

  const agy=family('antigravity','owner');
  await agy.send('source');
  const source=agy.bridge.id,branch=key();
  agy.agent.fork=async(cwd,id)=>{
    assert.equal(cwd,agy.own.cwd);
    assert.equal(id,source);
    return branch;
  };
  assert.match(await agy.send('/分支'),/已创建/);
  assert.equal(agy.bridge.id,branch);
  await agy.send('/测试审批',{},false);
  const pending=agy.bridge.pending;
  assert.match(await agy.send('批准',{kind:'quotedApproval',replyToId:old},false),/不是当前审批/);
  assert.equal(agy.bridge.pending,pending);
  await agy.send('拒绝',{kind:'quotedApproval',replyToId:pending.messageId});
  assert.equal(pending.state,'denied');
  await agy.bridge.close();
  assert.equal(family('antigravity','owner').bridge.id,branch);
});

test('the Mac sees in-flight input immediately and a closed worker cannot overwrite the new selection',async t=>{
  const family=fixture(t)('family');
  const old=family('codex','owner'),gate=Promise.withResolvers();
  old.bridge.transport.download=async()=>gate.promise;
  await old.bridge.receive({senderId:'family@im.wechat',chatId:'family@im.wechat',messageId:'1',
    text:'',kind:'input',media:[{type:2,image_item:{}}],createTime:Date.now()});
  assert.equal(old.health().activity,'running');
  assert.equal(old.bridge.selectProject(1),false);
  gate.resolve(Buffer.from('bad image'));
  for(let i=0;old.bridge.inbox.busy && i<1000;i++)await wait(1);
  assert.equal(old.health().activity,'idle');
  await old.send('first');
  const callbacks=old.calls.at(-1);
  await old.bridge.close();

  const current=family('antigravity','owner');
  await current.send('/切换 2');
  await current.send('next');
  const saved=current.store.read();
  callbacks.onFork('late');
  assert.equal(await callbacks.onApproval({kind:'command',cwd:old.own.cwd,command:'unused'}),false);
  assert.deepEqual(current.store.read(),saved);
});

test('protected Antigravity member auto-delivers freshly generated images in workspace while blocking non-images or traversal',async t=>{
  const h=fixture(t)('artist')('antigravity','private');
  const uploaded=[];
  h.bridge.transport.file=async payload=>{uploaded.push(payload);return {messageId:'img-1'}};
  const png=Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489','hex');
  writeFileSync(join(h.own.cwd,'art.png'),png);
  writeFileSync(join(h.own.cwd,'note.txt'),'plain text');
  h.agent.run=async request=>({threadId:'gen-1',text:'已为你生成图片 art.png。',
    generatedFiles:['art.png','note.txt','../escape.png']});
  const reply=await h.send('帮我画一张图');
  assert.match(reply,/已为你生成图片/);
  assert.equal(uploaded.length,1);
  assert.equal(uploaded[0].name,'art.png');
  assert.equal(uploaded[0].image,true);
  assert.deepEqual(uploaded[0].data,png);
});
