import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {welcomeFeishu} from './main.mjs';

function setup(t) {
  const base=mkdtempSync(join(tmpdir(),'agentlink-welcome-'));
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  const sent=[], events=[];
  return {base,cfg:{},sent,events,log:e=>events.push(e),
    transport:{send:async text=>sent.push(text)},bridge:{welcomeText:()=>'/帮助'}};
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
