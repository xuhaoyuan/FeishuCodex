import test from 'node:test';
import assert from 'node:assert/strict';
import { panelCard } from './lark-cards.mjs';

const nonce = 'ab'.repeat(16);
const buttons = card => card.elements.flatMap(e => e.extra ? [e.extra] : e.actions || []);
const plain = content => ({tag:'plain_text', content});

test('panel uses native text and same-row buttons, preserving the caller’s indices and counters', () => {
  const input = {
    title:'继续会话', subtitle:'第 2 / 3 页 · 12 条', page:1, nonce,
    rows:[
      {title:'整理报告', detail:'10 分钟前', action:'pick:3', label:'继续', primary:true,
        sessionId:'0191b088-c1ac-7a16-a898-3b3917557699', cwd:'/tmp/private-project'},
      {title:'工作区', action:'pick:4'}, {title:'当前项目', detail:'已选择'},
    ],
    actions:[
      {label:'上一页', action:'page:0'}, {label:'下一页', action:'page:2'},
      {label:'新建', action:'new', primary:true}, {label:'停止', action:'stop', danger:true},
    ],
    note:'仅本人可操作',
  };
  const before = structuredClone(input);
  const card = panelCard(input);
  assert.deepEqual(input, before);
  assert.deepEqual(card.config, {wide_screen_mode:true, enable_forward:false, update_multi:true});
  assert.deepEqual(card.header, {template:'blue', title:plain(input.title)});
  assert.deepEqual(card.elements.map(e => e.tag), ['note','div','div','div','action','action','note']);
  assert.deepEqual(card.elements[0].elements, [plain(input.subtitle)]);
  assert.deepEqual(card.elements[1].text, plain('整理报告\n10 分钟前'));
  assert.deepEqual(card.elements[1].extra.text, plain('继续'));
  assert.deepEqual(card.elements[2].extra.text, plain('选择'));
  assert.equal(card.elements[3].extra, undefined);
  assert.deepEqual(card.elements.at(-1).elements, [plain(input.note)]);
  assert.deepEqual(buttons(card).map(b => b.type), ['primary','default','default','default','primary','danger']);
  assert.deepEqual(buttons(card).map(b => b.value),
    ['pick:3','pick:4','page:0','page:2','new','stop'].map(action => ({fc:'panel-v1', nonce, action})));
  assert.doesNotMatch(JSON.stringify(card), /0191b088|private-project/);
});

test('task progress can stop and completion removes both row and footer callbacks', () => {
  const task = {title:'正在执行', subtitle:'读取项目文件\r\n正在检查', tone:'indigo',
    actions:[{label:'停止', action:'stop', danger:true}]};
  const card = panelCard({...task, nonce});
  assert.equal(card.header.template, 'indigo');
  assert.deepEqual(card.elements[0], {tag:'div', text:plain('读取项目文件\n正在检查')});
  assert.equal(buttons(card)[0].value.action, 'stop');
  for (const key of [undefined, null, '', 'x', '/tmp/project', 'F'.repeat(32)]) {
    const done = panelCard({...task, nonce:key, title:'已完成', tone:'green',
      rows:[{title:'运行结果', action:'recall'}]});
    assert.deepEqual(buttons(done), []);
    assert.equal(done.elements[1].text.content, '运行结果');
    assert.doesNotMatch(JSON.stringify(done), /"value"|"extra"|"actions"|停止/);
  }
});

test('unsafe or malformed button data never enters the callback payload', () => {
  for (const action of ['pick:/tmp/project', 'pick:0191b088-c1ac-7a16-a898-3b3917557699',
    'page:-1', 'page:100000', 'help:1:2', 'x'.repeat(25), 'Help', {}, ['help'], 1, null]) {
    const card = panelCard({nonce, rows:[{title:'项目', action}], actions:[{label:'进入', action}]});
    assert.deepEqual(buttons(card), []);
    assert.deepEqual(card.elements, [{tag:'div', text:plain('项目')}]);
  }
  const card = panelCard({nonce, actions:[{action:'status'}, {action:'open-page:99999', label:'打开'}]});
  assert.deepEqual(buttons(card).map(b => b.value.action), ['open-page:99999']);
});

test('untrusted names, labels, notes and links are plain text throughout', () => {
  const visible = '<at id=all>**A** [B](https://example.org)';
  const dirty = '\u202e' + visible + '\u2069\u0000';
  const card = panelCard({title:'A\nB', subtitle:dirty, nonce, tone:'invalid',
    rows:[{title:dirty, detail:dirty, action:'help', label:'**A**'}],
    actions:[{label:'<at>', action:'page:1'}], note:dirty});
  assert.deepEqual(card.header, {template:'blue', title:plain('A B')});
  assert.deepEqual(card.elements[0].elements, [plain(visible)]);
  assert.deepEqual(card.elements[1].text, plain(visible + '\n' + visible));
  assert.deepEqual(buttons(card).map(b => b.text), [plain('**A**'), plain('<at>')]);
  assert.deepEqual(card.elements.at(-1).elements, [plain(visible)]);
  assert.doesNotMatch(JSON.stringify(card), /lark_md|markdown|\u202e|\u2069/);
});

test('mobile layout bounds rows, actions, text and encoded request size', () => {
  for (const pattern of ['文', '"', '\\', '👩‍💻', 'a' + '\u0301'.repeat(300)]) {
    const value = pattern.repeat(4000);
    const spec = {title:value, detail:value, label:value, action:'pick:99999'};
    const card = panelCard({nonce, search:true, title:value, subtitle:value, note:value,
      rows:Array(30).fill(spec), actions:Array(30).fill(spec)});
    const rows = card.elements.filter(e => e.tag === 'div');
    assert.equal(rows.length, 5);
    assert.ok(rows.every(e => e.text.content.length <= 64 + 1 + 160));
    assert.ok(card.header.title.content.length <= 36);
    assert.ok(card.elements[0].elements[0].content.length <= 240);
    assert.ok(card.elements.at(-1).elements[0].content.length <= 180);
    assert.deepEqual(card.elements.filter(e => e.tag === 'action').map(e => e.actions.length), [2,2]);
    assert.ok(buttons(card).every(b => b.text.content.length <= 8));
    assert.ok(Buffer.byteLength(JSON.stringify({content:JSON.stringify(card)})) < 12 * 1024);
  }
  const card = panelCard({title:'测'.repeat(33) + '👩‍💻更多'});
  assert.equal(card.header.title.content, '测'.repeat(33) + '…');
});

test('pasted names and descriptions cannot force hundreds of display lines', () => {
  const value = '示例\n\t\r\n'.repeat(100);
  const card = panelCard({title:value, subtitle:value, rows:[{title:value, detail:value}], note:value});
  assert.equal(card.header.title.content.includes('\n'), false);
  assert.equal(card.elements[0].elements[0].content.split('\n').length, 6);
  assert.equal(card.elements[1].text.content.split('\n').length, 4);
  assert.equal(card.elements[2].elements[0].content.split('\n').length, 3);
});

test('empty or unavailable content yields a useful noninteractive card', () => {
  assert.deepEqual(panelCard().elements, [{tag:'div', text:plain('暂无内容')}]);
  const card = panelCard({title:' ', rows:[null, {}, {title:'\n'}], actions:null, note:'暂无会话'});
  assert.deepEqual(card.header.title, plain('AgentLink'));
  assert.deepEqual(card.elements, [{tag:'div', text:plain('暂无会话')}]);
});

test('session search submits a named single-line field without mixing search content into the button', () => {
  const view = {nonce, search:true, title:'最近会话', subtitle:'第 1 / 2 页', query:'private-keyword',
    rows:[{title:'测试会话', action:'pick:1'}], actions:[{label:'下一页',action:'page:1'}]};
  const card = panelCard(view);
  assert.deepEqual(card.elements.map(e => e.tag), ['note','form','div','action']);
  const form = card.elements[1];
  assert.equal(form.name, 'session_search');
  assert.deepEqual(form.elements.map(e => e.tag), ['input','button']);
  const [input, submit] = form.elements;
  assert.equal(input.name, 'query');
  assert.equal(input.required, true);
  assert.equal(input.input_type, 'text');
  assert.equal(input.max_length, 64);
  assert.deepEqual(input.label, plain('搜索会话'));
  assert.match(input.placeholder.content, /关键词.*空格/);
  assert.match(input.fallback.text.content, /\/会话/);
  assert.equal(input.value, undefined);
  assert.equal(input.default_value, undefined);
  assert.equal(submit.action_type, 'form_submit');
  assert.equal(submit.name, 'search_submit');
  assert.deepEqual(submit.text, plain('搜索'));
  assert.deepEqual(submit.value, {fc:'panel-v1', nonce, action:'query'});
  assert.doesNotMatch(JSON.stringify(card), /private-keyword/);
  assert.deepEqual(card.elements.filter(e => e!==form), panelCard({...view, search:false}).elements);
});

test('search works without results and is omitted on read-only and ordinary panels', () => {
  assert.deepEqual(panelCard({search:true,nonce}).elements.map(e => e.tag), ['form']);
  for (const config of [{nonce}, {search:'true',nonce}, {search:true}, {search:true,nonce:'invalid'}]) {
    const card = panelCard({...config, title:'最近会话', subtitle:'暂无匹配'});
    assert.deepEqual(card.elements, [{tag:'div', text:plain('暂无匹配')}]);
  }
});
