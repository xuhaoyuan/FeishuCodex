#!/usr/bin/env node
import assert from 'node:assert/strict';
import {mkdtempSync, realpathSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename, join} from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {Antigravity} from './antigravity.mjs';
import {Codex} from './codex.mjs';
import {searchRow, searchSessions} from './session-search.mjs';

const ids = rows => rows.map(row => row.id);
const bin = fileURLToPath(import.meta.url);
const mode = process.argv[2];
if (mode === 'acp' || mode === 'app-server') {
  // A deterministic stdio list provider. No login, model, thread reads or prompts.
  const acp = mode === 'acp', cwd = process.cwd(), scenario = basename(cwd).split('-')[0];
  let page = 0, section = false;
  for await (const line of createInterface({input:process.stdin})) {
    const {id, method, params} = JSON.parse(line);
    const ok = result => console.log(JSON.stringify({jsonrpc:'2.0', id, result}));
    if (method === 'initialize') {
      ok(acp ? {protocolVersion:1, agentCapabilities:{sessionCapabilities:{list:{}}}} : {});
      continue;
    }
    if (method === 'initialized') continue;
    if (method === 'threadSection/list') {
      assert.ok(!acp);
      section = true;
      ok({data:[{id:'channel',name:'FeishuCodex'}]});
      continue;
    }
    assert.equal(method, acp ? 'session/list' : 'thread/list');
    assert.equal(params.cwd, cwd);
    assert.equal(params.cursor, page ? String(page) : undefined);
    if (!acp) {
      assert.equal(params.currentAccountOnly, true);
      assert.equal(params.archived, false);
      assert.equal(params.limit, 100);
      assert.equal(params.sortDirection, 'desc');
      assert.deepEqual(params.sourceKinds, ['cli','vscode','exec','appServer']);
      assert.equal(params.sectionId, section ? 'channel' : undefined);
    }
    const row = (key, title, other={}) => ({
      cwd, section:{id:'channel'},
      ...(acp ? {sessionId:key, title, updatedAt:'2026-01-01T00:00:00Z'} : {id:key, name:title, updatedAt:1}),
      ...other,
    });
    let data, nextCursor = String(page + 1);
    if (scenario === 'bounds') {
      data = Array.from({length:acp ? 113 : 100}, (_, n) => row(page+'_'+n, '示例 '+page+' '+n));
    } else if (scenario === 'tiny' || scenario === 'cycle') {
      data = [row('page'+page, '页 '+page)];
      if (scenario === 'cycle') nextCursor = '1';
    } else if (!page) {
      data = [row('first', null, {preview:'Initial\n问答'}), row('wrong-dir','禁止',{cwd:cwd+'/other'}),
        row('wrong-group','禁止', {section:{id:'other'}, additionalDirectories:[cwd+'/other']})];
    } else {
      data = [row('first','重复'), row('archived','禁止',{archived:true}),
        row('second','文档', {preview:'产品 Demo'}), row('wrong-again','禁止',{cwd:cwd+'/other'}),
        row('wrong-again-group','禁止',{section:null,additionalDirectories:[cwd+'/other']})];
      nextCursor = null;
    }
    page++;
    ok(acp ? {sessions:data,nextCursor} : {data,nextCursor});
  }
} else {
  const {test} = await import('node:test');
  function workspace(t, scenario) {
    const dir = realpathSync(mkdtempSync(join(tmpdir(),scenario+'-search-')));
    t.after(()=>rmSync(dir,{recursive:true,force:true}));
    return dir;
  }

  test('all width- and case-folded keywords must match, title matches outrank previews, then recency',()=>{
    const rows = [
      {id:1, title:'文档', preview:'ＦＯＯ 移动端', updatedAt:100},
      {id:2, title:'FOO 工程', preview:'移动端', updatedAt:10},
      {id:3, title:'移动端 foo', updatedAt:1},
      {id:4, title:'ＦＯＯ 移动端', updatedAt:2},
      {id:5, title:'FOO 后端', updatedAt:500},
      {id:6, title:'foo 移动端', updatedAt:2},
    ];
    const before = structuredClone(rows);
    const matches = searchSessions(rows,'  移动端　FoＯ\tFOO  ');
    assert.deepEqual(ids(matches),[4,6,3,2,1]);
    assert.deepEqual(rows,before);
    assert.deepEqual(ids(searchSessions(rows,' \n　')),ids(rows));
    assert.ok(matches.every(x=>!('preview' in x)));
    assert.deepEqual(searchSessions(rows,'FOO 缺失'),[]);
  });

  test('only bounded titles and previews participate, with literal matching and no private preview in results',()=>{
    const row = searchRow('id-marker','/cwd-marker',2,'  ','[foo].* private-preview');
    assert.deepEqual(searchSessions([row],'marker'),[]);
    assert.deepEqual(searchSessions([row],'[foo].+'),[]);
    assert.ok(!JSON.stringify(row).includes('private-preview'));
    const [hit] = searchSessions([row],'[FOO].*');
    assert.equal(hit.title,'未命名会话');
    assert.ok(!('preview' in hit));
    const long = searchRow('x','/tmp',3,'a'.repeat(90)+'查找'+'b'.repeat(512)+'越界','c'.repeat(1024)+'越界');
    assert.deepEqual(ids(searchSessions([long],'查找')),['x']);
    assert.deepEqual(searchSessions([long],'越界'),[]);
  });

  for (const Adapter of [Codex,Antigravity]) {
    const agent = new Adapter({bin,channel:'feishu'});
    test(Adapter.name+' keeps ordinary listings and enforces project, section and archive filters on search',async t=>{
      const cwd = workspace(t,'metadata');
      const rows = await agent.list(cwd,{sectionOnly:true,search:true});
      assert.deepEqual(ids(rows),['first','second']);
      assert.deepEqual(ids(searchSessions(rows,'ＩＮＩＴＩＡＬ')),['first']);
      assert.deepEqual(ids(searchSessions(rows,'文档 DEMO')),['second']);
      assert.ok(!JSON.stringify(rows).includes('Initial'));
      const ordinary = await agent.list(cwd,{sectionOnly:true});
      assert.ok(ordinary.every(row=>!('preview' in row)));
      if (Adapter === Codex) {
        assert.deepEqual(ids(ordinary),['first']);
        assert.equal(ordinary[0].title,'Initial 问答');
      }
    });

    test(Adapter.name+' expands only explicit searches and caps pages and rows, including partial last pages',async t=>{
      const cwd = workspace(t,'bounds');
      assert.equal((await agent.list(cwd)).length,100);
      assert.equal((await agent.list(cwd,{search:'true'})).length,100);
      const rows = await agent.list(cwd,{search:true});
      assert.equal(rows.length,500);
      assert.ok(rows.some(row=>row.id==='4_0'));
      const tiny = await agent.list(workspace(t,'tiny'),{search:true});
      assert.equal(tiny.length,Adapter === Codex ? 5 : 20);
    });

    test(Adapter.name+' stops at repeated cursors',async t=>{
      const rows = await agent.list(workspace(t,'cycle'),{search:true});
      assert.deepEqual(ids(rows),['page0','page1']);
    });
  }
}
