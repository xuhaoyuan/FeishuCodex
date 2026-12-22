#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { strict as assert } from 'node:assert';
import { Codex } from './codex.mjs';

const cwd = process.cwd();
const bin = fileURLToPath(import.meta.url);
const fake = process.argv[2] === 'app-server';
if (fake) {
  // This file doubles as the deterministic stdio fixture. No network, model or shell commands.
  assert.equal(process.env.LARK_APP_SECRET, undefined);
  assert.equal(process.env.FEISHU_TOKEN, undefined);
  const send = obj => console.log(JSON.stringify(obj));
  const ids = { threadId:'local', turnId:'current' };
  const notify = (method, params) => send({ method, params: { ...ids, ...params } });
  const item = (id, type, text, phase) => notify('item/completed', { item:{id, type, text, phase} });
  const command = 'item/commandExecution/requestApproval';
  const request = (id, method, params) => send({ id, method, params: { ...ids, cwd, command:'echo ok', ...params } });
  const done = (status='completed') => notify('turn/completed', { turn:{id:ids.turnId,status,items:[]} });
  const first = {id:'local', cwd, updatedAt:1, preview:'First\nchat'};
  const all = [first, {id:'other',cwd:'/wrong',updatedAt:3},
    {id:'later',cwd,name:'newer',updatedAt:2}, {id:'unsafe',cwd,updatedAt:4}];
  let scenario = '', count = 0;
  for await (const line of createInterface({ input:process.stdin })) {
    const {id,method,params:p,result,error} = JSON.parse(line);
    const ok = result => send({ id, result });
    if (method==='initialize') ok({});
    else if (method==='initialized') continue;
    else if (method==='thread/list') {
      assert.equal(p.currentAccountOnly, true);
      assert.equal(p.cwd, cwd);
      const selected = p.includedThreadIds?.[0];
      ok({data: ['busy','other_error'].includes(selected)?[{id:selected,cwd}]:all});
    } else if (method==='thread/start' || method==='thread/resume') {
      assert.equal(p.sandbox,'workspace-write');
      assert.equal(p.approvalPolicy,'on-request');
      assert.equal(p.approvalsReviewer,'user');
      assert.equal(p.config['sandbox_workspace_write.network_access'],false);
      assert.deepEqual(p.config['sandbox_workspace_write.writable_roots'],[]);
      const target = p.threadId || 'local';
      if (target==='busy'||target==='other_error') {
        send({id,error:{code:-32600, message:target==='busy'
          ?'thread abc-private already has an active writer':'another invalid request'}});
        continue;
      }
      ok({ thread:{id:target,cwd}, cwd, approvalPolicy:p.approvalPolicy, approvalsReviewer:p.approvalsReviewer,
        runtimeWorkspaceRoots:[cwd],sandbox:{type:'workspaceWrite', networkAccess:target==='unsafe',writableRoots:[]} });
    } else if (method==='turn/start') {
      assert.equal(p.threadId, 'local');
      assert.equal(p.approvalsReviewer,'user');
      assert.equal(p.approvalPolicy,'on-request');
      assert.deepEqual(p.sandboxPolicy,{type:'workspaceWrite',writableRoots:[],networkAccess:false});
      scenario = p.input[0].text;
      item('secret','reasoning','private');
      item('before','agentMessage','preamble','commentary');
      notify('item/started',{item:{type:'commandExecution',command:'private'}});
      if (scenario==='early') { item('early','agentMessage','early'); done(); }
      ok({turn:{id:ids.turnId,status:'inProgress'}});
      if (scenario==='early') continue;
      if (scenario==='failed') { done('failed'); continue; }
      if (scenario==='disconnect') process.exit(1);
      if (scenario==='cancel') continue;
      if (scenario==='twice') {
        request(120,command,{proposedExecpolicyAmendment:['echo']});
        continue;
      }
      if (scenario==='unknown') {
        request(111, 'unknown/future', {});
        request(112, 'item/permissions/requestApproval',{});
        request(113, 'item/fileChange/requestApproval',{});
        request(114, command, {kind:'writeStdin'});
        request(115, command, {turnId:'other'});
        request(116, command, {threadId:'other'});
        request(117, command, {networkApprovalContext:{host:'local'}});
        request(118, command, {command:''});
        continue;
      }
      request(110,command,{});
    } else if (method==='turn/interrupt') {
      assert.equal(p.turnId,ids.turnId);
      ok({}); done('interrupted');
    } else if (id===120) {
      assert.deepEqual(result,{decision:'accept'});
      request(121,command,{proposedExecpolicyAmendment:['echo']});
    } else if (id===110 || id===121) {
      assert.deepEqual(result,{decision:scenario==='yes'?'accept':'decline'});
      notify('item/completed',{turnId:'other',item:{type:'agentMessage',text:'wrong'}});
      item('final','agentMessage','safe answer','final_answer');
      done();
    } else if (scenario==='unknown') {
      if (id===111) assert.equal(error.code,-32601);
      else if (id===112) assert.deepEqual(result.permissions,{});
      else assert.equal(result.decision,'decline');
      if (++count===8) { item('message','agentMessage','denied'); done(); }
    } else throw new Error('Unexpected RPC');
  }
} else {
  const { test } = await import('node:test');
  process.env.LARK_APP_SECRET='dummy';
  process.env.FEISHU_TOKEN='dummy';
  const c = new Codex({bin});
  test('only matching directories are returned and sorted', async () => {
    const list = await c.list(cwd);
    assert.deepEqual(list.map(t=>t.id),['unsafe','later','local']);
    assert.equal(list.at(-1).title,'First chat');
  });
  test('one exact approval and safe output', async () => {
    const events=[], approvals=[];
    const r=await c.run({cwd,text:'yes',onProgress:s=>events.push(s),
      onApproval:async p=>{approvals.push(p);return true;}});
    assert.deepEqual(approvals,[{kind:'command', command:'echo ok', cwd, reason:''}]);
    assert.deepEqual(events,['正在执行本地命令']);
    assert.deepEqual(r,{threadId:'local',text:'safe answer'});
  });
  test('resume, fail closed for errors, unclear answers or absent handler', async () => {
    for (const onApproval of [undefined,()=>false,()=>{throw Error('offline')},()=> 'yes']) {
      const r=await c.run({cwd,threadId:'local',text:'no',onApproval});
      assert.equal(r.text,'safe answer');
    }
  });
  test('accepting one command never approves the same command a second time',async()=>{
    let requests=0;
    const r=await c.run({cwd,text:'twice',onApproval:()=>++requests===1});
    assert.equal(requests,2);
    assert.equal(r.text,'safe answer');
  });
  test('no approval offered for unknown, incomplete or mismatched requests', async () => {
    let prompts=0;
    const r=await c.run({cwd,text:'unknown',onApproval:()=>{prompts++;return true;}});
    assert.equal(prompts,0); assert.equal(r.text,'denied');
  });
  test('event arrival before turn acknowledgement', async () => {
    assert.equal((await c.run({cwd,text:'early'})).text,'early');
  });
  test('reject cross-project resume, unexpected sandbox and failed turns', async () => {
    await assert.rejects(c.run({cwd,threadId:'other',text:'no'}), /没有此会话/);
    await assert.rejects(c.run({cwd,threadId:'unsafe',text:'no'}), err=>err.code==='codex_policy_mismatch' && /工作区写入沙箱.*任务未发送/.test(err.message));
    await assert.rejects(c.run({cwd,text:'failed'}), /失败/);
    await assert.rejects(c.run({cwd,text:'disconnect'}), /断开/);
  });
  test('abort before and during turn', async () => {
    await assert.rejects(c.run({cwd,text:'cancel',signal:AbortSignal.abort()}),{name:'AbortError'});
    const control=new AbortController();
    await assert.rejects(c.run({cwd,text:'cancel',signal:control.signal,onProgress:()=>control.abort()}),{name:'AbortError'});
  });
  test('only a confirmed active writer is classified as a conflict and no new session is started',async () => {
    await assert.rejects(c.run({cwd,threadId:'busy',text:'hello'}), e =>
      e.code==='writer_busy' && e.message.includes('/新建') && !e.message.includes('abc-private'));
    await assert.rejects(c.run({cwd,threadId:'other_error',text:'hello'}), e =>
      e.code!=='writer_busy' && e.message.includes('-32600'));
  });
  test('close aborts a pending run',async () => {
    await assert.rejects(c.run({cwd,text:'cancel',onProgress:()=>c.close()}), /已关闭/);
    await c.close();
  });
}
