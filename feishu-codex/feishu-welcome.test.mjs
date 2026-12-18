import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {welcomeFeishu,notifyFeishuSwitch} from './main.mjs';

function setup(t) {
  const base=mkdtempSync(join(tmpdir(),'agentlink-welcome-'));
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  const sent=[], events=[];
  return {base,cfg:{},sent,events,log:e=>events.push(e),
    transport:{send:async text=>sent.push(text)},
    bridge:{welcomeText:()=>'/帮助',engineSwitchedText:()=>'已切换至 Antigravity，连接已就绪。'}};
}
test('existing and malformed Feishu bindings do not trigger welcome',async t=>{
  const opt=setup(t);
  for(const id of [undefined,null,'../invalid',true]) {
    opt.cfg.welcomeID=id;
    await welcomeFeishu(opt);
  }
  assert.deepEqual(opt.sent,[]);
});
test('Feishu welcome is claimed once per new binding, even on concurrent reconnect',async t=>{
  const opt=setup(t);
  opt.cfg.welcomeID=randomUUID();
  await Promise.all([welcomeFeishu(opt),welcomeFeishu(opt)]);
  opt.cfg.welcomeID=opt.cfg.welcomeID.toUpperCase();
  await welcomeFeishu(opt);
  assert.deepEqual(opt.sent,['/帮助']);
  opt.cfg.welcomeID=randomUUID();
  await welcomeFeishu(opt);
  assert.deepEqual(opt.events,['welcome_submitted','welcome_submitted']);
});
test('ambiguous Feishu welcome is not retried or fatal',async t=>{
  const opt=setup(t);
  opt.cfg.welcomeID=randomUUID();
  opt.transport.send=async()=>{throw Error('private');};
  await welcomeFeishu(opt);
  await welcomeFeishu(opt);
  assert.deepEqual(opt.events,['welcome_unavailable']);
});
test('Feishu engine switch confirmation is claimed once per switch and supports switching back',async t=>{
  const opt=setup(t);
  for(const id of [undefined,null,'../invalid',123]) {
    opt.cfg.engineNoticeID=id;
    await notifyFeishuSwitch(opt);
  }
  assert.deepEqual(opt.sent,[]);
  const first=randomUUID();
  opt.cfg.engineNoticeID=first;
  await Promise.all([notifyFeishuSwitch(opt),notifyFeishuSwitch(opt)]);
  opt.cfg.engineNoticeID=first.toUpperCase();
  await notifyFeishuSwitch(opt);
  assert.deepEqual(opt.sent,['已切换至 Antigravity，连接已就绪。']);
  // Switching back to Codex generates a new UUID and sends once more.
  opt.bridge.engineSwitchedText=()=>'已切换至 Codex，连接已就绪。';
  opt.cfg.engineNoticeID=randomUUID();
  await notifyFeishuSwitch(opt);
  assert.deepEqual(opt.sent,['已切换至 Antigravity，连接已就绪。','已切换至 Codex，连接已就绪。']);
  assert.deepEqual(opt.events,['engine_switched_notified','engine_switched_notified']);
});
test('failed Feishu switch notification is not retried or fatal',async t=>{
  const opt=setup(t);
  opt.cfg.engineNoticeID=randomUUID();
  opt.transport.send=async()=>{throw Error('private');};
  await notifyFeishuSwitch(opt);
  await notifyFeishuSwitch(opt);
  assert.deepEqual(opt.events,['engine_switch_notice_unavailable']);
});
