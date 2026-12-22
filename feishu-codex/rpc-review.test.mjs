import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Codex} from './codex.mjs';

// Spawn an offline stdio peer, not the real CLI. Keep the packets for checking
// both the effective turn permissions and the absence of implicit approvals.
async function fakeServer(opts) {
  if (process.argv.includes('--print-startup-config')) return;
  const {createInterface} = await import('node:readline');
  const {appendFileSync} = await import('node:fs');
  const cwd = process.cwd(), turnId = 'current', original = 'original';
  const threadId = opts.path === 'fork' ? 'forked' : original;
  const send = packet => console.log(JSON.stringify(packet));
  const finish = () => send({method:'turn/completed', params:{threadId, turn:{
    id:turnId, status:'completed', items:[
      {type:'agentMessage', phase:'final_answer', id:'answer', text:'result'}
    ]
  }}});
  const review = (status, fields={}) => send({method:'item/autoApprovalReview/completed',
    params:{threadId, turnId, reviewId:'review-'+status, targetItemId:'tool',
      review:{status, rationale:'private explanation'}, action:{type:'command',command:'private action',cwd},
      ...fields}});
  const pending = new Set();
  const request = (id, fields={}, method='item/commandExecution/requestApproval') => {
    pending.add(id);
    send({id, method, params:{threadId, turnId, kind:'humanCommand', cwd,
      command:'echo fixture', reason:'test', ...fields}});
  };
  for await (const line of createInterface({input:process.stdin})) {
    appendFileSync('packets',line+'\n');
    const {id,method,params} = JSON.parse(line);
    const reply = result => send({id,result});
    if (pending.delete(id)) {
      if (!pending.size) finish();
      continue;
    }
    switch (method) {
      case 'initialize': reply({}); break;
      case 'initialized': break;
      case 'thread/list':
        reply({data:[{id:original,cwd,status:{type:'idle'}}]}); break;
      case 'thread/turns/list':
        reply({data:[{id:'head',status:'completed',itemsView:'notLoaded'}]}); break;
      case 'thread/start':
      case 'thread/resume':
      case 'thread/fork':
        if (method==='thread/resume' && opts.path==='fork') {
          send({id,error:{code:-32600,message:'thread already has an active writer'}});
          break;
        }
        reply({cwd,thread:{id:threadId,cwd,status:{type:'idle'},
            forkedFromId:method==='thread/fork'?original:null},
          approvalPolicy:'on-request',approvalsReviewer:params.approvalsReviewer,
          runtimeWorkspaceRoots:[cwd],sandbox:{type:'workspaceWrite',networkAccess:false,writableRoots:[]}, ...opts.server});
        break;
      case 'turn/start':
        if (opts.notices) review('approved');
        reply({turn:{id:turnId,status:'inProgress'}});
        if (opts.notices) {
          review('denied');
          review('timedOut');
          review('aborted');
          review('unknown');
          review('denied',{threadId:'other'});
          review('approved',{turnId:'old'});
        }
        if (opts.invalidRequests) {
          request('other-thread',{threadId:'other'});
          request('old-turn',{turnId:'old'});
          request('stdin',{kind:'writeStdin'});
          request('network',{networkApprovalContext:{host:'example.invalid'}});
          request('invalid-cwd',{cwd:'relative'});
          request('edit',{},'item/fileChange/requestApproval');
        }
        if (opts.ask) request('human');
        if (!pending.size) finish();
        break;
      case 'threadSection/list':
        reply({data:[{id:'wx',name:'WechatCodex'},{id:'fs',name:'FeishuCodex'}]}); break;
      case 'thread/section/move': reply({}); break;
      default: if (id != null) send({id,error:{code:-32601,message:'unexpected request'}});
    }
  }
}

function fixture(t, opts={}) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(),'agentlink-review-')));
  const bin = join(cwd,'server.mjs');
  writeFileSync(bin, '#!'+process.execPath+'\nawait ('+fakeServer.toString()+')('+JSON.stringify(opts)+');\n',
    {mode:0o700});
  const agent = new Codex({bin,channel:opts.channel ?? 'wechat'});
  t.after(async () => { await agent.close(); rmSync(cwd,{recursive:true,force:true}); });
  const approvals = [], reviews = [], forks = [];
  const run = agent.run({
    cwd, threadId:opts.path ? 'original' : undefined, text:'fixture',
    autoReview:opts.autoReview ?? true, signal:AbortSignal.timeout(10000),
    onFork:id=>forks.push(id), onReview:(...args)=>reviews.push(args),
    onApproval:req=>{approvals.push(req);return opts.allow===true;}
  });
  const packets = () => readFileSync(join(cwd,'packets'),'utf8').trim().split('\n').map(JSON.parse);
  return {run,approvals,reviews,forks,packets,cwd};
}

function checkPermissions(f, methods, reviewer, effective=reviewer) {
  const packets = f.packets();
  const opens = packets.filter(p=>['thread/start','thread/resume','thread/fork'].includes(p.method));
  assert.deepEqual(opens.map(p=>p.method),methods);
  for (const {params:p} of opens) {
    assert.equal(p.cwd,f.cwd);
    assert.equal(p.approvalPolicy,'on-request');
    assert.equal(p.approvalsReviewer,reviewer);
    assert.equal(p.sandbox,'workspace-write');
    assert.deepEqual(p.runtimeWorkspaceRoots,[f.cwd]);
    assert.deepEqual(p.config,{'sandbox_workspace_write.network_access':false,
      'sandbox_workspace_write.writable_roots':[]});
  }
  const turns = packets.filter(p=>p.method==='turn/start');
  assert.equal(turns.length,1);
  const turn = turns[0].params;
  assert.equal(turn.cwd,f.cwd);
  assert.deepEqual(turn.runtimeWorkspaceRoots,[f.cwd]);
  assert.equal(turn.approvalPolicy,'on-request');
  assert.equal(turn.approvalsReviewer,effective);
  assert.deepEqual(turn.sandboxPolicy,{type:'workspaceWrite',writableRoots:[],networkAccess:false});
  assert.equal(packets.some(p=>['thread/approveGuardianDeniedAction','turn/steer','thread/shellCommand']
    .includes(p.method)),false);
}

for (const [path,methods] of [
  [undefined,['thread/start']], ['resume',['thread/resume']], ['fork',['thread/resume','thread/fork']]
]) {
  test('WeChat requests native auto-review for '+(path || 'start')+' and the resulting turn',async t=>{
    const f=fixture(t,{path});
    const result=await f.run;
    checkPermissions(f,methods,'auto_review');
    assert.deepEqual(f.reviews,[['active']]);
    assert.deepEqual(f.forks,path==='fork'?['forked']:[]);
    assert.equal(result.threadId,path==='fork'?'forked':'original');
    assert.equal(f.packets().find(p=>p.method==='turn/start').params.threadId,result.threadId);
    if (path==='fork') assert.equal(f.packets().find(p=>p.method==='thread/fork').params.lastTurnId,'head');
  });
}

test('auto-review outcomes are status only, including early events and the legacy reviewer alias',async t=>{
  const f=fixture(t,{notices:true,allow:true,server:{approvalsReviewer:'guardian_subagent'}});
  assert.deepEqual(await f.run,{threadId:'original',text:'result'});
  checkPermissions(f,['thread/start'],'auto_review');
  assert.deepEqual(f.reviews,[['active'],['approved'],['denied'],['timedOut'],['aborted']]);
  assert.deepEqual(f.approvals,[]);
  assert.ok(f.packets().every(p=>p.method));
});

for (const allow of [false,true]) {
  test('a genuine command request in auto mode follows the human decision '+allow,async t=>{
    const f=fixture(t,{ask:true,allow});
    await f.run;
    checkPermissions(f,['thread/start'],'auto_review');
    assert.deepEqual(f.approvals,[{kind:'command',cwd:f.cwd,command:'echo fixture',reason:'test'}]);
    assert.deepEqual(f.packets().filter(p=>!p.method),
      [{id:'human',result:{decision:allow?'accept':'decline'}}]);
  });
}

test('server-enforced manual reviewer remains manual throughout the turn',async t=>{
  const f=fixture(t,{server:{approvalsReviewer:'user'},notices:true,ask:true});
  await f.run;
  checkPermissions(f,['thread/start'],'auto_review','user');
  assert.deepEqual(f.reviews,[['manual']]);
  assert.equal(f.approvals.length,1);
  assert.deepEqual(f.packets().filter(p=>!p.method),[{id:'human',result:{decision:'decline'}}]);
});

for (const options of [{channel:'feishu'},{channel:'wechat',autoReview:false}]) {
  test(options.channel+' manual mode ignores auto-review notifications',async t=>{
    const f=fixture(t,{...options,notices:true,ask:true});
    await f.run;
    checkPermissions(f,['thread/start'],'user');
    assert.deepEqual(f.reviews,[]);
    assert.equal(f.approvals.length,1);
    assert.deepEqual(f.packets().filter(p=>!p.method),[{id:'human',result:{decision:'decline'}}]);
  });
}

test('foreign or unsupported approvals cannot reach the human callback, even when it would accept',async t=>{
  const f=fixture(t,{invalidRequests:true,allow:true});
  await f.run;
  checkPermissions(f,['thread/start'],'auto_review');
  assert.deepEqual(f.approvals,[]);
  const replies=f.packets().filter(p=>!p.method);
  assert.deepEqual(replies.map(p=>p.id).sort(),['edit','invalid-cwd','network','old-turn','other-thread','stdin']);
  for (const reply of replies) assert.deepEqual(reply.result,{decision:'decline'});
});

for (const [name, server, channel] of [
  ['unrecognized reviewer',{approvalsReviewer:'unrecognized'}],
  ['automatic reviewer forced on Feishu',{approvalsReviewer:'auto_review'},'feishu'],
  ['disabled approvals',{approvalPolicy:'never'}],
  ['full access',{sandbox:{type:'dangerFullAccess',networkAccess:false,writableRoots:[]}}],
  ['network access',{sandbox:{type:'workspaceWrite',networkAccess:true,writableRoots:[]}}],
  ['additional root',{sandbox:{type:'workspaceWrite',networkAccess:false,writableRoots:['/']}}]
]) {
  test('refuses '+name+' before submitting user input',async t=>{
    const f=fixture(t,{server,channel});
    await assert.rejects(f.run,e=>e.code==='codex_policy_mismatch' && /任务未发送/.test(e.message));
    assert.deepEqual(f.packets().map(p=>p.method),['initialize','initialized','thread/start']);
    assert.deepEqual(f.approvals,[]);
    assert.deepEqual(f.reviews,[]);
  });
}
