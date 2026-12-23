import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,mkdirSync,realpathSync,rmSync,renameSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Assignments,personalMember,assistantPolicy} from './assistant-assignments.mjs';
import {PersonalAssistant} from './assistant.mjs';
import {Bridge,safeText,storeState} from './bridge.mjs';
import {workspaceLocks} from './main.mjs';
import {memberPolicy} from './member.mjs';

const uuid=()=>randomUUID().toUpperCase();
const ref=text=>{
  const match=/〔([0-9a-f]{8})〕/.exec(text);
  assert.ok(match,'expected a live reference in '+text);
  return match[1];
};
const ctx={signal:new AbortController().signal};
const controls=text=>assert.match(text,/分工已更新/);

// Two separate workers and state files share only the same temporary Mac root.
// Real CLI, login credentials, WeChat API and the user's storage are never used.
function fixture(t,{restricted=false,policy}={}){
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'assignment-test-')));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const make=path=>{mkdirSync(path,{recursive:true,mode:0o700});return path};
  const data=make(join(dir,'AgentLink')),home=make(join(data,'wechat'));
  const acquire=workspaceLocks(make(join(data,'locks')));
  const since=Date.now()-120000,at=Math.floor((Date.now()-5000)/1000);
  const now={value:Date.now()};
  const projects=['SampleKit','AgentLink'].map(name=>({name,cwd:make(join(dir,'Projects',name))}));
  const memberID=uuid(),memberDir=make(join(home,'members',memberID));
  const privateDir={name:'专属工作区',cwd:make(join(memberDir,'workspace'))};
  const shared={enabled:true,expired:false,engine:'codex',assistantMode:true,assistantModeAt:since};
  const primary={...shared,key:uuid(),projects};
  const second={...shared,key:uuid(),memberID,memberName:'小白',memberAccess:'owner',memberAccessAt:since-200,
    personalPrimaryKey:primary.key,personalCodex:true,projects:[privateDir,...projects.slice(0,restricted?1:2)]};
  const write=p=>storeState(join(p.memberID?memberDir:home,'settings.json')).write(p);
  policy?.({primary,second,since});
  write(primary);write(second);
  const scans=[],reads=[],decisions=[],replies=[];
  const row=(i,project=projects[0])=>({id:'thread-'+i,title:'样本标题'+i,lastTurnId:'last-'+i,
    updatedAt:at,completedAt:at,status:'idle',cwd:project.cwd,
    turns:[{id:'last-'+i,user:'请整理样本文档',assistant:'独立待办正文'+i+'，需要我确认吗？'}]});
  const rows=[row(1)];
  function open(p){
    const role=p.memberID?'second':'primary',base=make(join(home,p.key));
    const cfg={...structuredClone(p),assistantProfileKey:p.key,assistantName:p.memberName,
      boundAt:since-1000,owner:role+'@im.wechat',botId:role+'@im.bot'};
    const member=p.memberID?memberPolicy(cfg,base,p.memberID):undefined;
    const assignments=new Assignments({cfg,base,storeState,acquire,now:()=>now.value});
    const threads={
      async close(){},
      async scan({projects}){
        scans.push({role,projects});
        return {rows:rows.filter(r=>projects.includes(r.cwd))
          .map(({id,title,cwd,status,updatedAt})=>({id,title,cwd,status,updatedAt}))};
      },
      async read({cwd,threadId}){
        reads.push({role,cwd,threadId});
        return structuredClone(rows.find(r=>r.id===threadId&&r.cwd===cwd));
      },
      async reply(query){
        replies.push({role,...query});
        return {threadId:query.threadId,turnId:'outbound',text:'已收到'};
      }
    };
    const model={async close(){},async decide({data}){
      decisions.push({role,data});
      return data.candidates?{action:'local'}:{action:'ask'};
    }};
    const assistant=new PersonalAssistant({projects:member?cfg.projects.slice(1):cfg.projects,engine:'codex',threads,model,assignments,
      acquire,safeText,since:cfg.assistantModeAt,...assistantPolicy(cfg),scope:['wechat',cfg.owner,cfg.botId,cfg.boundAt],
      store:storeState(join(base,'assistant-state.json')),sharedDir:join(data,'assistant-claims')});
    const request=(s,options={})=>assistant.request(s,{...ctx,...options});
    const next=()=>assistant.next(ctx.signal);
    const follow=async()=>{const r=await next();return r&&assistant.follow(r,ctx)};
    const owns=(r=rows[0])=>assignments.view(assistant.roots)?.owns(r)??false;
    const sent=[];
    const bridge=new Bridge({owner:cfg.owner,botId:cfg.botId,engine:'codex',channel:'wechat',
      projects:cfg.projects,member,assistant,acquire,modeAt:since,boundAt:cfg.boundAt,inboxBase:base,
      store:storeState(join(base,'state.json')),transport:{async send(msg){
        sent.push(msg);
        return {messageId:String(sent.length)};
      }},
      agent:{async close(){},async run(){throw Error('unexpected normal route')}}});
    t.after(()=>bridge.close());
    const receive=(text,patch={})=>bridge.receive({senderId:cfg.owner,chatId:cfg.owner,senderType:'user',chatType:'p2p',
      createTime:Date.now(),messageId:uuid(),rawContentType:'text',text,content:text,...patch});
    const send=async (text,patch)=>{
      await receive(text,patch);
      await bridge.job;
      return sent.at(-1);
    };
    return {request,assistant,assignments,cfg,base,member,model,threads,next,follow,owns,sent,bridge,receive,send};
  }
  return {a:open(primary),b:open(second),now,projects,privateDir,primary,second,open,write,
    decisions,scans,reads,replies,rows,row,acquire};
}

// Run the real bridge (including delivery, session persistence and locking).
// Only the local Codex call is replaced. Probe the lock while the turn is live.
function captureLocal(worker,acquire){
  const runs=[];
  worker.bridge.agent.run=async({cwd,text,threadId,assistantInstructions})=>{
    if(['帮我汇总其他会话的进度','回复 SampleKit 会话，选简洁版'].includes(text)){
      const marker=assistantInstructions?.match(/\[\[ALASSIST:[0-9a-f]{32}\]\]/)?.[0];
      assert.ok(marker);
      return {threadId:threadId??uuid(),text:marker};
    }
    const release=acquire(cwd);
    release?.();
    runs.push({cwd,text,threadId,locked:!release});
    return {threadId:threadId??uuid(),text:'本地回复 '+text};
  };
  return runs;
}

for(const text of ['你好','你好啊','帮我创建一个示例用户的工作区']){
  test('both WeChat assistants start a local turn without consulting other sessions: '+text,async t=>{
    const {a,b,primary,second,open,rows,scans,reads,decisions,replies,acquire}=fixture(t);
    rows.length=0;
    const messageId=uuid();
    for(const [worker,other,profile] of [[a,b,primary],[b,a,second]]){
      const {bridge,cfg,assignments,send,sent}=worker;
      assert.equal(bridge.assistant,worker.assistant);
      const runs=captureLocal(worker,acquire);
      const view=t.mock.method(assignments,'view');
      const journal=t.mock.method(assignments.store,'read');
      const cwd=cfg.projects[0].cwd;
      // A rejected envelope must not consume the legitimate message ID.
      await send(text,{messageId,senderId:other.cfg.owner});
      await send(text,{messageId,chatId:other.cfg.owner});
      await send(text,{messageId,createTime:cfg.assistantModeAt-1});
      assert.deepEqual(sent,[]);
      await send(text,{messageId});
      await send(text,{messageId});
      assert.deepEqual(runs,[{text,cwd,threadId:undefined,locked:true}]);
      assert.deepEqual(sent,['本地回复 '+text]);
      assert.ok(bridge.id);
      const release=acquire(cwd);
      assert.ok(release);
      release();
      assert.equal(view.mock.callCount(),0,'unexpected profile lookup for '+cfg.owner);
      assert.equal(journal.mock.callCount(),0,'unexpected assignment read for '+cfg.owner);
      await bridge.close();
      const restored=open(profile);
      assert.equal(restored.bridge.id,bridge.id);
      await restored.send(text,{messageId});
      assert.deepEqual(restored.sent,[]);
    }
    assert.notEqual(a.bridge.id,b.bridge.id);
    assert.deepEqual([scans,reads,decisions,replies],[[],[],[],[]]);
  });
}

test('a busy registered workspace blocks a local turn even in assistant mode',async t=>{
  const {a,b,projects,acquire}=fixture(t);
  const cwd=projects[0].cwd,runs=captureLocal(b,acquire);
  await b.send('/切换 SampleKit');
  assert.equal(b.bridge.project.cwd,a.bridge.project.cwd);
  const release=acquire(cwd);
  try{await b.send('你好')}finally{release()}
  assert.deepEqual(runs,[]);
  await b.send('你好啊');
  assert.deepEqual(runs,[{text:'你好啊',cwd,threadId:undefined,locked:true}]);
});

for(const stage of ['assignments','scan','decision','read']){
  test('WeChat '+stage+' failure leaves chat usable and never executes a cross-session request locally',async t=>{
    const {a,b,acquire,replies}=fixture(t);
    const runs=captureLocal(a,acquire);
    const id=ref(await a.send('/助理 会话'));
    const summary='帮我汇总其他会话的进度',reply='回复 SampleKit 会话，选简洁版';
    const delegate='/委派 '+id+' 给 小白',forward='/回复 '+id+' 保留原来的标题';
    const [target,method,requests]={
      assignments:[a.assignments.store,'read',['/分工','SampleKit交给小白负责',delegate,forward]],
      scan:[a.threads,'scan',['/助理 会话',summary,reply]],
      decision:[a.model,'decide',[summary,reply]],
      read:[a.threads,'read',[delegate,forward]]
    }[stage];
    const fail=()=>{throw Error('simulated_failure')};
    const failure=t.mock.method(target,method,stage==='assignments'?fail:async()=>fail());
    for(const request of requests){
      const before=failure.mock.callCount(),count=a.sent.length;
      await a.send(request);
      assert.ok(failure.mock.callCount()>before,request);
      assert.equal(a.sent.length,count+1,request);
      assert.doesNotMatch(a.sent.at(-1),/simulated_failure/);
      assert.deepEqual(runs,[],request);
      assert.deepEqual(replies,[],request);
      assert.equal(b.owns(),false);
    }
    const before=failure.mock.callCount(),text='帮我创建一个示例用户的工作区';
    assert.equal(await a.send(text),'本地回复 '+text);
    assert.equal(failure.mock.callCount(),before);
    assert.equal(runs.length,1);
    assert.equal(runs[0].text,text);
    assert.equal(runs[0].cwd,a.cfg.projects[0].cwd);
    assert.ok(runs[0].locked);
  });
}

for(const kind of ['assignment','delegate']){
  test('a failed confirmed '+kind+' is never replayed or retried as a local turn',async t=>{
    const {a,b,projects,row,acquire}=fixture(t);
    const runs=captureLocal(a,acquire);
    const batch=kind==='assignment';
    const request=batch?'把 SampleKit 和 AgentLink 分给小白':'/回复 '+ref(await a.send('/助理 会话'))+' 保留原来的标题';
    const original={messageId:uuid()};
    await a.receive(request,original);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(a.bridge.pending?.kind,kind);
    const approval={kind:'quotedApproval',replyToId:a.bridge.pending.messageId,messageId:uuid()};
    const failure=batch?t.mock.method(a.assignments.store,'write',()=>{throw Error('write_failed')}):
      t.mock.method(a.threads,'reply',async()=>{throw Error('missing_receipt')});
    const count=a.sent.length;
    await a.send('批准',approval);
    assert.equal(a.sent.length,count+1);
    await a.send('批准',approval);
    await a.send(request,original);
    assert.equal(a.sent.length,count+1);
    assert.equal(failure.mock.callCount(),1);
    assert.deepEqual(runs,[]);
    assert.ok(!b.owns()&&!b.owns(row(2,projects[1])));
  });
}

test('a revoked second assistant cannot turn a cross-session request into a local task',async t=>{
  const {b,second,write,acquire,scans,reads,decisions,replies}=fixture(t);
  const runs=captureLocal(b,acquire);
  write({...second,personalCodex:false});
  for(const text of ['帮我汇总其他会话的进度','回复 SampleKit 会话，选简洁版','SampleKit交给主微信负责']){
    await b.send(text);
    assert.deepEqual(runs,[],text);
  }
  assert.equal(await b.send('你好'),'本地回复 你好');
  assert.equal(runs.length,1);
  assert.deepEqual([scans,reads,decisions,replies],[[],[],[],[]]);
});

test('recovery marker revokes routing even if the old member settings could not be replaced',async t=>{
  const {a,b,second}=fixture(t);
  controls(await a.request('SampleKit交给小白负责'));
  storeState(join(a.assignments.home,'wechat.member.paused.'+second.memberID)).write(true);
  assert.equal(a.owns(),true);
  assert.equal(b.owns(),false);
  assert.match(await b.request('/分工'),/未启用/);
  assert.equal(await b.request('今天天气怎么样'),null);
});

test('a peer requires explicit opt-in, owner access, matching binding and Codex',t=>{
  const {b}=fixture(t);
  const binding={member:b.member,engine:'codex'};
  assert.equal(personalMember(b.cfg,binding,b.base),true);
  for(const changed of [{personalCodex:false},{memberAccess:'shared'},{personalPrimaryKey:b.cfg.assistantProfileKey},
    {assistantName:''},{assistantProfileKey:uuid()},{personalPrimaryKey:undefined}]){
    assert.ok(!personalMember({...b.cfg,...changed},binding,b.base));
  }
  assert.ok(!personalMember(b.cfg,{...binding,engine:'antigravity'},b.base));
  assert.ok(!personalMember(b.cfg,{...binding,member:{access:'private'}},b.base));
});

test('a new project belongs to the primary and both listeners share one text-free scan',async t=>{
  const {a,b,scans,reads,decisions}=fixture(t);
  assert.equal(a.owns(),true);
  assert.equal(b.owns(),false);
  assert.equal(await b.next(),undefined);
  assert.match(await a.follow(),/独立待办正文1/);
  assert.equal(scans.length,1);
  assert.deepEqual([...new Set(reads.map(x=>x.role))],['primary']);
  assert.deepEqual(decisions.map(d=>d.role),['primary']);
  for(const store of [a.assignments.index,a.assignments.store]){
    const saved=JSON.stringify(store.read());
    assert.doesNotMatch(saved,/样本标题|独立待办正文|请整理样本文档/);
  }
});

test('WeChat bridge accepts assignment commands and only the new owner handles the turn',async t=>{
  const {a,b,decisions}=fixture(t);
  assert.match(await a.send('/助理 分工'),/小白/);
  controls(await a.send('/分配 SampleKit 给 小白'));
  a.sent.length=0;
  await a.bridge.checkAssistant();
  await b.bridge.checkAssistant();
  assert.deepEqual(a.sent,[]);
  assert.equal(b.sent.length,1);
  assert.match(b.sent[0],/独立待办正文1/);
  assert.deepEqual(decisions.map(d=>d.role),['second']);
  assert.match(await b.send('/待办'),/独立待办正文1/);
});

test('only the requesting WeChat can confirm its batch by quoting the active receipt',async t=>{
  const {a,b,row,projects}=fixture(t);
  const other=row(2,projects[1]);
  const quote=replyToId=>({kind:'quotedApproval',replyToId});
  const begin=async()=>{
    await a.receive('把 SampleKit 和 AgentLink 分给小白');
    await new Promise(resolve=>setImmediate(resolve));
    assert.match(a.sent.at(-1),/项目分工确认.*等待确认/);
    assert.equal(a.bridge.pending?.kind,'assignment');
    assert.ok(a.owns()&&a.owns(other));
    return a.bridge.pending.messageId;
  };
  const first=await begin();
  await a.receive('拒绝',quote(first));
  await a.bridge.job;
  assert.match(a.sent.at(-1),/取消/);
  const second=await begin();
  assert.notEqual(first,second);
  await a.receive('批准',quote(first));
  await b.receive('批准',quote(second));
  await a.receive('批准',{...quote(second),senderId:b.cfg.owner});
  assert.equal(a.bridge.pending.messageId,second);
  assert.ok(a.owns()&&a.owns(other));
  await a.receive('批准',quote(second));
  await a.bridge.job;
  controls(a.sent.at(-1));
  assert.ok(b.owns()&&b.owns(other));
});

test('reassignment while triage runs discards the old decision without consuming the turn',async t=>{
  const {a,b,replies}=fixture(t);
  a.model.decide=async()=>{
    controls(await b.request('SampleKit交给小白负责'));
    return {action:'ask'};
  };
  assert.equal(await a.follow(),undefined);
  assert.doesNotMatch(await a.request('/待办'),/独立待办正文/);
  assert.match(await b.follow(),/独立待办正文1/);
  assert.equal(await b.next(),undefined);
  assert.equal(replies.length,0);
});

test('an old offer cannot send a reply after ownership changes during confirmation',async t=>{
  const {a,b,replies}=fixture(t);
  const id=ref(await a.request('/助理 会话'));
  const submit=()=>a.request('/回复 '+id+' 保留原来的标题',{confirm:async()=>{
    controls(await b.request('SampleKit交给小白负责'));
    return true;
  }});
  await submit();
  assert.equal(b.owns(),true);
  await submit();
  assert.equal(replies.length,0);
});

test('pending locator transfers across restart, invalidating old references and preserving thread identity',async t=>{
  const {a,b,second,open,replies,rows}=fixture(t);
  const old=ref(await a.follow());
  controls(await a.request('以后 SampleKit 交给小白负责'));
  assert.doesNotMatch(await a.request('/待办'),/独立待办正文/);
  await a.request('/回复 '+old+' 旧号码不能提交');
  assert.equal(replies.length,0);
  const incoming=await b.request('/待办');
  assert.match(incoming,/独立待办正文1/);
  const current=ref(incoming);
  assert.notEqual(current,old);
  await b.bridge.close();
  const restored=open(second);
  assert.equal(restored.owns(),true);
  assert.equal(ref(await restored.request('/待办')),current);
  await restored.request('/回复 '+old+' 错误的编号');
  assert.equal(replies.length,0);
  await restored.request('/回复 '+current+' 保留原来的标题');
  assert.equal(replies.length,1);
  assert.equal(replies[0].role,'second');
  assert.equal(replies[0].threadId,rows[0].id);
  assert.equal(replies[0].lastTurnId,rows[0].lastTurnId);
  assert.doesNotMatch(await restored.request('/待办'),/独立待办正文/);
  await restored.request('/回复 '+current+' 重复回复');
  assert.equal(replies.length,1);
});

test('handoff sends just one notification and ignores questions superseded in Codex',async t=>{
  const {a,b,rows,row}=fixture(t);
  rows.push(row(2));
  await a.follow();
  await a.follow();
  controls(await a.request('SampleKit交给小白负责'));
  rows[0].lastTurnId=rows[0].turns[0].id='newer';
  rows[0].turns[0].assistant='新一轮内容';
  assert.equal(await b.follow(),undefined);
  const incoming=await b.follow();
  assert.match(incoming,/交接待办.*样本标题2/);
  assert.match(incoming,/独立待办正文2/);
  assert.doesNotMatch(await b.request('/待办'),/独立待办正文1|新一轮内容/);
  assert.equal((await b.next())?.handoff,undefined);
});

test('a second transfer cannot resurrect a dismissed pending item from local state',async t=>{
  const {a,b}=fixture(t);
  await a.follow();
  controls(await a.request('SampleKit交给小白负责'));
  await b.request('/分工');
  controls(await a.request('SampleKit交给主微信负责'));
  const old=ref(await a.request('/待办'));
  assert.match(await a.request('/忽略 '+old),/已忽略/);
  controls(await a.request('SampleKit交给小白负责'));
  assert.doesNotMatch(await b.request('/待办'),/独立待办正文/);
});

test('a per-thread exception leaves its sibling unchanged and can be released by the new owner',async t=>{
  const {a,b,row,rows}=fixture(t);
  rows.push(row(2));
  const id=ref(await a.request('/助理 会话'));
  controls(await a.request('/委派 '+id+' 给 小白'));
  assert.equal(b.owns(rows[0]),true);
  assert.equal(a.owns(rows[1]),true);
  const mainList=await a.request('/助理 会话');
  assert.doesNotMatch(mainList,/样本标题1/);
  assert.match(mainList,/样本标题2/);
  const altList=await b.request('/助理 会话');
  assert.match(altList,/样本标题1/);
  assert.doesNotMatch(altList,/样本标题2/);
  controls(await b.request('/收回 '+ref(altList)));
  assert.equal(a.owns(rows[0]),true);
  assert.equal(b.owns(rows[0]),false);
});

test('temporary ownership expires without destroying the permanent rule',async t=>{
  const {a,b,now,rows,row}=fixture(t);
  controls(await a.request('SampleKit交给小白负责'));
  await b.request('/助理 会话');
  controls(await b.request('这个会话临时交给主微信'));
  assert.equal(a.owns(),true);
  assert.equal(b.owns(row(2)),true);
  now.value+=3599999;
  assert.equal(a.owns(),true);
  now.value+=1;
  assert.equal(b.owns(rows[0]),true);
  controls(await a.request('今天小白休息，你临时接管他的项目'));
  assert.equal(a.owns(),true);
  const date=new Date(now.value);
  now.value=date.setHours(24,0,0,0);
  assert.equal(b.owns(),true);
});

test('no delegation outside the common project list or into a private member project',async t=>{
  const {a,b,row,rows,projects,privateDir}=fixture(t,{restricted:true});
  rows.push(row(2,projects[1]),row(3,privateDir));
  assert.match(await a.request('/分配 AgentLink 给 小白'),/没有.*权限/);
  assert.equal(a.owns(rows[1]),true);
  assert.equal(b.owns(rows[1]),false);
  assert.equal(b.owns(rows[2]),false);
  assert.doesNotMatch(await b.request('/分工'),/AgentLink|专属工作区/);
  assert.doesNotMatch(await b.request('/助理 会话'),/样本标题2|样本标题3/);
  assert.doesNotMatch(await a.request('/助理 会话'),/样本标题3/);
});

test('bulk change is all-or-none and rechecks both grants and revision after confirmation',async t=>{
  const {a,b,projects,second,write,row}=fixture(t);
  const both='把 SampleKit 和 AgentLink 分给小白';
  const extra=row(2,projects[1]);
  let confirms=0;
  const confirm=async(text,kind)=>{
    confirms++;
    assert.equal(kind,'assignment');
    assert.match(text,/SampleKit.*AgentLink.*小白/);
    return false;
  };
  assert.match(await a.request(both,{confirm}),/取消/);
  assert.equal(confirms,1);
  assert.ok(a.owns()&&a.owns(extra));
  assert.match(await a.request(both,{confirm:async()=>{
    controls(await b.request('SampleKit交给小白负责'));
    return true;
  }}),/变化/);
  assert.ok(b.owns()&&a.owns(extra));
  controls(await a.request(both,{confirm:async()=>true}));
  assert.ok(b.owns()&&b.owns(extra));
  assert.match(await a.request('把 SampleKit 和 AgentLink 分给主微信',{confirm:async()=>{
    write({...second,projects:second.projects.slice(0,2)});
    return true;
  }}),/变化/);
  assert.ok(b.owns()&&a.owns(extra));
});

test('revocation invalidates pending replies even when the former worker was not restarted',async t=>{
  const {a,b,second,write,replies,reads}=fixture(t);
  controls(await a.request('SampleKit交给小白负责'));
  const old=ref(await b.follow());
  write({...second,memberAccess:'shared',personalCodex:false});
  reads.length=0;
  assert.equal(b.owns(),false);
  assert.equal(a.owns(),true);
  await b.request('/回复 '+old+' 不应提交');
  assert.equal(replies.length,0);
  assert.equal(reads.length,0);
  assert.match(await a.request('/待办'),/独立待办正文1/);
});

test('revocation while a summary is being prepared withholds both title and answer',async t=>{
  const {a,b,second,write}=fixture(t);
  controls(await a.request('SampleKit交给小白负责'));
  b.model.decide=async({data})=>{
    if(data.candidates)return {action:'summary',targets:[data.candidates[0].ref]};
    write({...second,memberAccess:'shared',personalCodex:false});
    return {text:'模型生成的待办正文'};
  };
  const answer=await b.request('帮我总结本次会话');
  assert.equal(b.owns(),false);
  assert.doesNotMatch(answer,/样本标题|模型生成的待办正文/);
});

test('root replacement and stale offers fail closed before the journal changes',async t=>{
  const {a,projects,rows}=fixture(t);
  const id=ref(await a.request('/助理 会话'));
  rows[0].updatedAt++;
  assert.match(await a.request('/委派 '+id+' 给 小白'),/变化/);
  assert.equal(a.owns(),true);
  const p=projects[0].cwd;
  renameSync(p,p+'.previous');
  mkdirSync(p);
  assert.equal(a.owns(),false);
  assert.doesNotMatch(await a.request('/分配 SampleKit 给 小白'),/分工已更新/);
});

for(const first of ['primary','second']){
  test('simultaneous WeChat polls share a scan and deliver one ordinary answer per assigned project, first '+first,async t=>{
    const {a,b,rows,row,projects,scans,replies,open,primary,second}=fixture(t);
    controls(await a.request('SampleKit交给小白负责'));
    rows.push(row(2,projects[1]));
    for(const worker of [a,b]){
      worker.model.decide=async({data})=>data.proposed?{ordinary:true}:{action:'reply',text:'保持简洁版。'};
    }
    const order=first==='primary'?[a,b]:[b,a];
    const check=()=>Promise.all(order.map(w=>w.bridge.checkAssistant()));
    await check();
    assert.equal(scans.length,1);
    assert.deepEqual(replies.map(x=>[x.role,x.threadId]).sort(),[['primary','thread-2'],['second','thread-1']]);
    assert.ok(replies.every(r=>r.automatic&&!r.onApproval));
    assert.equal(a.sent.length,1);
    assert.equal(b.sent.length,1);
    assert.match(a.sent[0],/已回复.*样本标题2/);
    assert.match(b.sent[0],/已回复.*样本标题1/);
    await check();
    await Promise.all(order.map(w=>w.bridge.close()));
    await Promise.all([primary,second].map(p=>open(p).bridge.checkAssistant()));
    assert.equal(replies.length,2);
  });
}

test('a competing journal write cannot silently consume a pending question before it is stored',async t=>{
  const {a,b,acquire}=fixture(t);
  const current=await a.next();
  const release=acquire(b.assignments.dir);
  assert.ok(release);
  try{await assert.rejects(a.assistant.follow(current,ctx),/routing_busy/)}
  finally{release()}
  assert.match(await a.follow(),/待你决定/);
  assert.match(await a.request('/待办'),/独立待办正文1/);
  assert.doesNotMatch(await b.request('/待办'),/独立待办正文1/);
});

test('normal chats overlap, retain separate contexts and do not consult another account',async t=>{
  const {a,b,scans,reads,decisions,replies}=fixture(t);
  let release;
  const barrier=new Promise(resolve=>{release=resolve});
  const live=new Set(),history=[];
  for(const w of [a,b]){
    w.bridge.agent.run=async({text,cwd,threadId})=>{
      const mine=w===a?'one':'two';
      history.push({mine,cwd,threadId});
      if(!threadId){
        live.add(mine);
        if(live.size===2)release();
        await barrier;
      }
      return {threadId:mine,text:mine+' '+text};
    };
  }
  const timeout=setTimeout(()=>release(),2000);
  try{
    await Promise.all([a.send('你好'),b.send('你好啊')]);
    assert.equal(live.size,2);
    await Promise.all([a.send('准备文档'),b.send('准备图片')]);
    assert.deepEqual(a.sent,['one 你好','one 准备文档']);
    assert.deepEqual(b.sent,['two 你好啊','two 准备图片']);
    for(const [mine,w] of [['one',a],['two',b]]){
      const calls=history.filter(q=>q.mine===mine);
      assert.deepEqual(calls.map(q=>q.threadId),[undefined,mine]);
      assert.ok(calls.every(q=>q.cwd===w.cfg.projects[0].cwd));
    }
    assert.deepEqual([scans,reads,decisions,replies],[[],[],[],[]]);
  }finally{clearTimeout(timeout)}
});

test('a second phone cannot confirm a tool on the first, and revocation invalidates its own in-flight grant',async t=>{
  const {a,b,rows,row,projects,write,second}=fixture(t);
  rows.push(row(2,projects[1]));
  controls(await a.request('SampleKit交给小白负责'));
  const outcomes={};
  for(const [w,who] of [[a,'primary'],[b,'second']]){
    const id=ref(await w.send('/助理 会话'));
    w.threads.reply=async q=>{
      outcomes[who]=await q.onApproval({kind:'command',cwd:q.cwd,command:'echo sample'});
      return {threadId:q.threadId,turnId:'answered',text:'模拟结果'+who};
    };
    await w.receive('/回复 '+id+' 继续');
    await new Promise(resolve=>setImmediate(resolve));
    const confirmation=w.bridge.pending;
    assert.equal(confirmation?.kind,'delegate');
    await w.receive('批准 '+confirmation.code);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(w.bridge.pending?.kind,'command');
  }
  const main=a.bridge.pending,other=b.bridge.pending;
  await a.receive('批准 '+other.code);
  await b.receive('批准 '+main.code);
  await a.receive('批准',{senderId:b.cfg.owner,kind:'quotedApproval',replyToId:main.messageId});
  await b.receive('批准',{senderId:a.cfg.owner,kind:'quotedApproval',replyToId:other.messageId});
  assert.deepEqual(outcomes,{});
  write({...second,memberAccess:'private',personalCodex:false});
  await Promise.all([a.send('批准 '+main.code),b.send('批准 '+other.code)]);
  assert.deepEqual(outcomes,{primary:true,second:false});
  assert.match(a.sent.at(-1),/模拟结果primary/);
  assert.doesNotMatch(b.sent.at(-1),/模拟结果/);
});

test('fresh WeChat bindings can read assignments while the other worker initializes',async t=>{
  const {a,b,acquire}=fixture(t);
  const release=acquire(a.assignments.dir);
  assert.ok(release);
  try{
    const results=await Promise.all([a.send('/分工'),b.send('/分工')]);
    assert.ok(results.every(text=>/Codex 分工/.test(text)));
  }finally{release()}
});

test('short local answers do not need profile reads when the shared inbox is empty',async t=>{
  const {a,b,acquire,scans,reads,decisions,replies}=fixture(t);
  for(const worker of [a,b]){
    const runs=captureLocal(worker,acquire);
    const view=t.mock.method(worker.assignments,'view',()=>{throw Error('transient profile error')});
    for(const text of ['好','可以','继续','好的','OK','继续当前任务']){
      assert.equal(await worker.send(text),'本地回复 '+text);
    }
    assert.equal(runs.length,6);
    assert.equal(view.mock.callCount(),0);
  }
  assert.deepEqual([scans,reads,decisions,replies],[[],[],[],[]]);
});

test('a handoff catches ambiguous approvals before a fresh private assistant has polled',async t=>{
  const {a,b,acquire,replies}=fixture(t);
  const runs=captureLocal(b,acquire);
  assert.match(await a.follow(),/待你决定/);
  controls(await a.request('SampleKit交给小白负责'));
  for(const text of ['可以','同意','好','继续','确认付款','可以转账','同意授权']){
    assert.match(await b.send(text),/指定会话/,text);
  }
  assert.deepEqual(runs,[]);
  assert.deepEqual(replies,[]);
  assert.equal(await b.send('你好'),'本地回复 你好');
});

test('overlapping independent project decisions retry only the short local record, once per notice',async t=>{
  const {a,b,rows,row,projects,acquire,decisions}=fixture(t);
  rows.push(row(2,projects[1]));
  controls(await a.request('SampleKit交给小白负责'));
  const pair=await Promise.all([a.next(),b.next()]);
  const release=acquire(a.assignments.dir);
  assert.ok(release);
  const starts=[a.assistant.follow(pair[0],ctx),b.assistant.follow(pair[1],ctx)];
  setImmediate(release);
  const notices=await Promise.all(starts);
  assert.match(notices[0],/独立待办正文2/);
  assert.match(notices[1],/独立待办正文1/);
  assert.equal(decisions.length,2);
  assert.equal(Object.keys(a.assignments.store.read().pending).length,2);
});

const passive={assistantFollow:false,assistantAutoReply:false};
const following=(assistantFollowAt,assistantAutoReply=false)=>({assistantFollow:true,assistantFollowAt,assistantAutoReply});

test('on-demand is the safe fallback for incomplete, expired or contradictory background grants',()=>{
  const since=Date.now()-30000;
  const legacy={assistantMode:true,assistantModeAt:since};
  const off={followSince:0,mayAutoReply:false};
  assert.deepEqual(assistantPolicy(legacy),{followSince:since,mayAutoReply:true});
  for(const patch of [{assistantMode:false},{assistantModeAt:undefined},{assistantModeAt:0},{assistantModeAt:Date.now()+60000},
    passive,{assistantAutoReply:true},{assistantFollow:true},{assistantFollowAt:since},{assistantFollow:null},
    following(since-1,true),following(Date.now()+90000,true),following(String(since),true),
    {...following(since,true),assistantFollow:false}]){
    assert.deepEqual(assistantPolicy({...legacy,...patch}),off);
  }
  for(const value of [undefined,false,true,1,'true']){
    const opts={...legacy,...following(since+1),assistantAutoReply:value};
    assert.deepEqual(assistantPolicy(opts),{followSince:since+1,mayAutoReply:value===true});
  }
});

test('an older secondary grant cannot reactivate after the primary account was reset',async t=>{
  const {a,b,primary,second,open,write,rows}=fixture(t);
  controls(await a.request('SampleKit交给小白负责'));
  const next={...primary,...passive,assistantModeAt:primary.assistantModeAt+10};
  write(next);
  const active=open(next);
  assert.ok(active.owns());
  assert.equal(b.owns(),false);
  assert.match(await b.request('/分工'),/未启用/);
  assert.doesNotMatch(await active.request('/分工'),/小白/);
  assert.equal(await b.next(),undefined);
  const fresh={...second,...passive,assistantModeAt:next.assistantModeAt+10};
  write(fresh);
  const explicit=open(fresh);
  assert.equal(explicit.owns(),false);
  controls(await active.request('SampleKit交给小白负责'));
  assert.equal(explicit.owns(rows[0]),true);
  assert.equal(b.owns(),false);
});

for(const active of ['primary','second']){
  test('only the opted-in WeChat scans its own project, with on-demand access retained on '+(active==='primary'?'second':'primary'),async t=>{
    const {a,b,rows,row,projects,scans,reads,decisions,replies}=fixture(t,{policy:({primary,second,since})=>{
      Object.assign(primary,active==='primary'?following(since):passive);
      Object.assign(second,active==='second'?following(since):passive);
    }});
    controls(await a.request('/分配 SampleKit 给 小白'));
    rows.push(row(2,projects[1]));
    const [on,off,selected,other]=active==='primary'?[a,b,rows[1],rows[0]]:[b,a,rows[0],rows[1]];
    const board=await off.request('/分工');
    assert.ok(board.includes((active==='primary'?'主微信':'小白')+'（1）主动跟进'));
    assert.ok(board.includes((active==='second'?'主微信':'小白')+'（1）按需查询'));
    await Promise.all([off.bridge.checkAssistant(),on.bridge.checkAssistant()]);
    assert.deepEqual(scans,[{role:active,projects:[selected.cwd]}]);
    assert.ok(reads.length>0&&reads.every(q=>q.role===active&&q.threadId===selected.id));
    assert.deepEqual(decisions.map(q=>q.role),[active]);
    assert.deepEqual(replies,[]);
    assert.deepEqual(off.sent,[]);
    assert.ok(on.sent.at(-1).includes(selected.title));
    const index=on.assignments.index.read();
    assert.deepEqual(index.rows.map(r=>r.id),[selected.id]);
    const listing=await off.send('/助理 会话');
    assert.ok(listing.includes(other.title)&&!listing.includes(selected.title));
    assert.equal(await off.next(),undefined);
  });
}

test('an active thread in an otherwise passive project does not expose a sibling turn',async t=>{
  const {a,b,rows,row,projects,scans,reads,decisions}=fixture(t,{policy:({primary,second,since})=>{
    Object.assign(primary,passive);
    Object.assign(second,following(since));
  }});
  rows.push(row(2),row(3,projects[1]));
  const id=ref(await a.request('/助理 会话'));
  controls(await a.request('/委派 '+id+' 给 小白'));
  scans.length=0;
  await Promise.all([a.bridge.checkAssistant(),b.bridge.checkAssistant()]);
  assert.deepEqual(scans,[{role:'second',projects:[projects[0].cwd]}]);
  assert.deepEqual(decisions.map(d=>d.role),['second']);
  assert.ok(reads.length>0&&reads.every(q=>q.threadId===rows[0].id));
  assert.deepEqual(b.assignments.index.read().rows.map(r=>r.id),[rows[0].id]);
  assert.equal(await b.next(),undefined);
  assert.equal(a.sent.length,0);
  assert.match(b.sent[0],/独立待办正文1/);
});

test('shared index respects each owner’s follow time and suppresses pre-opt-in decisions',async t=>{
  const {a,b,rows,row,projects,scans,reads,decisions}=fixture(t,{policy:({primary,second,since})=>{
    Object.assign(primary,following(since));
    Object.assign(second,following(Date.now()-30000));
  }});
  controls(await a.request('SampleKit交给小白负责'));
  rows.push(row(2,projects[1]));
  rows[0].updatedAt=rows[0].completedAt=rows[1].updatedAt=rows[1].completedAt=Math.floor((Date.now()-60000)/1000);
  await Promise.all([b.bridge.checkAssistant(),a.bridge.checkAssistant()]);
  assert.equal(scans.length,1);
  assert.deepEqual(decisions.map(d=>d.role),['primary']);
  assert.ok(reads.length>0&&reads.every(q=>q.threadId===rows[1].id));
  assert.deepEqual(b.assignments.index.read().rows.map(r=>r.id),[rows[1].id]);
  assert.match(await b.request('/助理 会话'),/样本标题1/);
});

test('a warm index and an already buffered question cannot override disabled follow-up',async t=>{
  const {a,b,rows,row,projects,write,second,scans,reads}=fixture(t);
  controls(await a.request('SampleKit交给小白负责'));
  rows.push(row(2,projects[1]),row(3));
  await b.next();
  assert.ok(b.assistant.buffer.length);
  write({...second,...passive});
  assert.equal(await b.next(),undefined);
  assert.ok((await a.follow()).includes('独立待办正文2'));
  assert.ok(reads.every(q=>q.role==='primary'&&q.threadId===rows[1].id));
  assert.deepEqual(scans.at(-1),{role:'primary',projects:[projects[1].cwd]});
  assert.deepEqual(a.assignments.index.read().rows.map(r=>r.id),[rows[1].id]);
  assert.match(await b.request('/助理 会话'),/样本标题3/);
});

test('two active WeChat assistants can follow simultaneously with separate auto-reply preferences',async t=>{
  const {a,b,rows,row,projects,replies,scans}=fixture(t,{policy:({primary,second,since})=>{
    Object.assign(primary,following(since,true));
    Object.assign(second,following(since,false));
  }});
  controls(await a.request('/分配 SampleKit 给 小白'));
  rows.push(row(2,projects[1]));
  for(const w of [a,b])w.model.decide=async({data})=>data.proposed?{ordinary:true}:{action:'reply',text:'保持简洁版。'};
  await Promise.all([a.bridge.checkAssistant(),b.bridge.checkAssistant()]);
  assert.equal(scans.length,1);
  assert.deepEqual(replies.map(r=>[r.role,r.threadId]),[['primary','thread-2']]);
  assert.match(a.sent.at(-1),/已回复.*样本标题2/);
  assert.match(b.sent.at(-1),/待你决定.*样本标题1/);
  assert.match(await b.request('/待办'),/独立待办正文1/);
  assert.doesNotMatch(await a.request('/待办'),/独立待办正文1/);
});

for(const kind of ['handoff','retry','legacy']){
  test('a new follow grant keeps an older '+kind+' in the inbox without proactively opening its thread',async t=>{
    const {a,b,rows,primary,second,open,write,reads,decisions,replies}=fixture(t);
    assert.match(await a.follow(),/待你决定/);
    if(kind==='retry')a.assignments.record(a.assistant,rows[0],Date.now()+60000);
    else controls(await a.request('/分配 SampleKit 给 小白'));
    if(kind==='legacy'){
      const data=b.assignments.store.read();
      delete Object.values(data.pending)[0].completedAt;
      b.assignments.store.write(data);
    }
    const p=kind==='retry'?primary:second;
    write({...p,...passive});
    const reenabled={...p,...following(Date.now()-500,true)};
    write(reenabled);
    const fresh=open(reenabled);
    reads.length=decisions.length=0;
    await fresh.bridge.checkAssistant();
    assert.deepEqual([reads,decisions,replies,fresh.sent],[[],[],[],[]]);
    assert.match(await fresh.request('/待办'),/独立待办正文1/);
  });
}

test('a change while the CLI is listing threads withholds their locators from the other worker',async t=>{
  const {a,b,primary,write,reads}=fixture(t);
  const initial=a.threads.scan;
  a.threads.scan=async args=>{
    const page=await initial(args);
    write({...primary,...passive});
    return page;
  };
  assert.equal(await a.next(),undefined);
  assert.equal(await b.next(),undefined);
  assert.equal(a.assignments.index.read(),null);
  assert.deepEqual(reads,[]);
});

test('a member personal root cannot be promoted into a shared assistant project by a stale project list',async t=>{
  const {primary,second,privateDir,write,open,scans}=fixture(t);
  const inconsistent={...primary,projects:[...primary.projects,privateDir]};
  write(inconsistent);
  const main=open(inconsistent);
  assert.doesNotMatch(await main.request('/分工'),/专属工作区/);
  assert.doesNotMatch(await main.request('/分配 专属工作区 给 小白'),/分工已更新/);
  await main.next();
  assert.ok(scans.every(s=>!s.projects.includes(privateDir.cwd)));
  write({...second,projects:second.projects.slice(1)});
  assert.doesNotMatch(await main.request('/分工'),/小白/);
});
