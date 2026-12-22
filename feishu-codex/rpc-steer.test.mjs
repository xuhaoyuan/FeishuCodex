import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Codex } from './codex.mjs';

// Exercise the actual, unexported stdio transport and its process lifetime.
// The fixture only exchanges synthetic packets over stdin/stdout.
async function fakeServer() {
  if (process.argv.includes('--print-startup-config')) return;
  const { createInterface } = await import('node:readline');
  const { appendFileSync } = await import('node:fs');
  const cwd = process.cwd(), threadId = 'thread-test', turnId = 'turn-test';
  const write = packet => console.log(JSON.stringify(packet));
  const finish = () => write({ method: 'turn/completed', params: {
    threadId, turn: { id: turnId, status: 'completed',
      items: [{ type: 'agentMessage', phase: 'final_answer', id: 'final', text: 'done' }] }
  } });
  let mode;
  for await (const line of createInterface({ input: process.stdin })) {
    appendFileSync('packets', line + '\n');
    const { id, method, params } = JSON.parse(line);
    const reply = result => write({ id, result });
    const refuse = (code, message) => write({ id, error: { code, message } });
    if (id === 'approval') { finish(); continue; }
    switch (method) {
      case 'initialize': reply({}); break;
      case 'thread/start':
        reply({ cwd, thread: { id: threadId, cwd }, approvalPolicy: 'on-request',
          approvalsReviewer: 'user', runtimeWorkspaceRoots: [cwd], sandbox: { type: 'workspaceWrite', networkAccess: false, writableRoots: [] } });
        break;
      case 'turn/start':
        mode = params.input[0].text;
        if (mode === 'early') finish();
        reply({ turn: { id: turnId, status: 'inProgress' } });
        break;
      case 'turn/interrupt': reply({}); break;
      case 'turn/steer':
        if (mode === 'disconnect') process.exit(0);
        if (mode === 'abort') break;
        if (mode === 'timeout') { finish(); break; }
        if (mode === 'race') {
          finish();
          setTimeout(() => reply({ turnId }), 40);
          break;
        }
        if (mode === 'unsupported') refuse(-32601, 'Method not found');
        else if (mode === 'completed') refuse(-32600, 'no active turn to steer');
        else if (mode === 'mismatch') refuse(-32600, 'expected active turn id t1, got t2');
        else if (mode === 'wrong-id') reply({ turnId: 'other' });
        else if (mode === 'malformed') reply(null);
        else if (mode === 'ambiguous') refuse(-32603, 'internal error');
        else reply({ turnId });
        if (mode === 'approval') {
          write({ id: 'approval', method: 'item/commandExecution/requestApproval',
            params: { threadId, turnId, cwd, command: 'example' } });
        } else if (mode !== 'twice' || params.input[0].text === 'second') finish();
        break;
    }
  }
}

function fixture(t, mode, onReady) {
  const cwd = mkdtempSync(join(tmpdir(), 'agentlink-rpc-'));
  const bin = join(cwd, 'fixture.mjs');
  writeFileSync(bin, '#!' + process.execPath + '\nawait (' + fakeServer.toString() + ')();\n', {mode: 0o700});
  const agent = new Codex({ bin });
  const controller = new AbortController();
  t.after(async () => { await agent.close(); rmSync(cwd, {recursive: true, force: true}); });
  const events = [];
  const run = agent.run({
    cwd, text: mode, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]),
    onSteerReady(fn) {
      events.push(fn);
      if (fn) onReady?.(fn, controller);
    },
    onApproval: () => false,
  });
  const packets = () => readFileSync(join(cwd, 'packets'), 'utf8').trim().split('\n').map(s => JSON.parse(s));
  return { run, events, packets };
}

test('steers in order and disables the callback when the turn completes', async t => {
  let submitted;
  const f = fixture(t, 'twice', fn => {
    submitted = (async () => [await fn('first'), await fn('second')])();
  });
  assert.deepEqual(await f.run, {threadId: 'thread-test', text: 'done'});
  assert.deepEqual(await submitted, ['accepted', 'accepted']);
  assert.equal(f.events.length, 2);
  assert.equal(f.events[1], null);
  assert.equal(await f.events[0]('stale'), 'defer');
  assert.deepEqual(f.packets().filter(p => p.method === 'turn/steer').map(p => p.params),
    ['first', 'second'].map(text => ({
      threadId: 'thread-test', expectedTurnId: 'turn-test', input: [{type: 'text', text, text_elements: []}]
    })));
});

test('a completed turn arriving before turn/start reply is never offered', async t => {
  const f = fixture(t, 'early');
  await f.run;
  assert.deepEqual(f.events, [null]);
});

for (const [mode, expected] of Object.entries({
  unsupported: 'defer', completed: 'defer', mismatch: 'defer', race: 'accepted',
  'wrong-id': 'unknown', malformed: 'unknown', ambiguous: 'unknown', approval: 'accepted',
  disconnect: 'unknown', abort: 'unknown', timeout: 'unknown',
})) {
  test('turn/steer ' + mode + ' -> ' + expected + ', no retries', async t => {
    let submitted;
    const f = fixture(t, mode, (fn, controller) => {
      submitted = fn('more');
      if (mode === 'abort') controller.abort();
    });
    if (mode === 'disconnect' || mode === 'abort') await assert.rejects(f.run);
    else assert.equal((await f.run).text, 'done');
    assert.equal(await submitted, expected);
    assert.equal(f.events.at(-1), null);
    const requests = f.packets();
    assert.equal(requests.filter(p => p.method === 'turn/start').length, 1);
    assert.equal(requests.filter(p => p.method === 'turn/steer').length, 1);
    if (mode === 'abort') assert.deepEqual(requests.find(p => p.method === 'turn/interrupt')?.params,
      {threadId: 'thread-test', turnId: 'turn-test'});
    if (mode === 'approval') assert.deepEqual(requests.find(p => p.id === 'approval')?.result, { decision: 'decline' });
  });
}
