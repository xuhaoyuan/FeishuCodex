import test from 'node:test';
import assert from 'node:assert/strict';
import { formatPost, splitReply } from './lark-format.mjs';

const rows=text=>JSON.parse(formatPost(text)).zh_cn.content;
const literal=text=>({tag:'text',text});
const bold=text=>({...literal(text),style:['bold']});

test('plain replies, approval codes and unsuitable payloads use the plain-text path',()=>{
  for (const s of [null,{},'', '  ', '你好 👋', '第一段\n\n第二段','批准 9abc1234','foo__bar__baz',
    '# nul\0', '**bad**\u202e', '# \ud800', '# '+ '文'.repeat(9000), '**x** '.repeat(800)])
    assert.equal(formatPost(s),null);
});

test('post paragraphs keep ordinary punctuation, whitespace, lists and native style nodes',()=>{
  const body=rows('## 核对结果\r\n\r\n- 处理 **两个** 文件。\n  * __下一项__\n1. 第一步\n2. 第二步');
  assert.deepEqual(body,[
    [bold('核对结果')],[literal(' ')],
    [literal('• 处理 '),bold('两个'),literal(' 文件。')],
    [literal('  • '),bold('下一项')],
    [literal('1. 第一步')],[literal('2. 第二步')],
  ]);
  assert.equal(rows('### 启动 🐱')[0][0].text,'启动 🐱');
});

test('native code blocks preserve literal content and omit unknown language names',()=>{
  const source='  # literal\n\n  **bold** `x` [link](https://example.com) <at user_id="all">';
  const body=rows('```ts\n'+source+'\n```\n~~~unknown\nx\n~~~');
  assert.deepEqual(body,[
    [{tag:'code_block',text:source,language:'TYPESCRIPT'}],
    [{tag:'code_block',text:'x'}],
  ]);
  assert.deepEqual(rows('````py\n```\n````')[0],[{tag:'code_block',text:'```',language:'PYTHON'}]);
  const open='```js\n**not markdown**';
  assert.deepEqual(rows('# 标题\n'+open)[1],[literal(open)]);
});

test('only inert inline code and self-contained tables use standalone md',()=>{
  const table='| 名称 | 状态 |\n| :--- | ---: |\n| 测试 | 通过 |';
  const sample='请运行 `npm test`。';
  assert.deepEqual(rows(sample+'\n'+table+'\n完成'),[
    [{tag:'md',text:sample}],[{tag:'md',text:table}],[literal('完成')],
  ]);
  const external=table.replace('通过','![a](https://example.org/p.png)');
  assert.deepEqual(rows(external),[[{tag:'code_block',text:external}]]);
});

test('only explicit public HTTP(S) links produce anchor nodes',()=>{
  const url='https://example.com/docs?q=a&b=c#details';
  assert.deepEqual(rows('访问 [指南]('+url+') 和 [主页](http://example.org/)')[0],[
    literal('访问 '),{tag:'a',text:'指南',href:url},literal(' 和 '),
    {tag:'a',text:'主页',href:'http://example.org/'},
  ]);
  for (const target of ['file:///tmp/data','./file','/tmp/x','javascript:run','data:text/plain,x','//example.com',
    'https://foo:pass@example.com','http://localhost/','http://127.0.0.1/','http://[::1]/','https://x.local',
    'https://a.b\\evil','https://www.example.org/ has spaces']){
    const line='[打开]('+target+')';
    assert.deepEqual(rows(line),[[literal(line)]],target);
  }
});

test('images, mentions, embedded payloads and inline code cannot activate rich extensions',()=>{
  for (const line of [
    '![截图](/tmp/screenshot.png)','![远程图](https://example.com/image.png)',
    '<at user_id="all">所有人</at>', '@所有人','<at id=all></at> `foo`',
    '`[x](https://example.com)`', '`x` www.example.com', '`x` <img src=x>',
    '{"tag":"at","user_id":"all"}', '`x` ![photo](local-file)', '`x` https://example.com/',
  ]) {
    const nodes=rows('# 结果\n'+line)[1];
    assert(nodes.every(n=>n.tag==='text'));
    assert.equal(nodes.map(n=>n.text).join(''),line);
  }
});

function checkSplit(text,n) {
  const parts=splitReply(text,n);
  assert.equal(parts.join(''),text);
  for (const part of parts) {
    assert(part.length>0&&Array.from(part).length<=n);
    assert.doesNotMatch(part,/[\ud800-\udfff]/u);
  }
  return parts;
}

test('splitReply prefers paragraphs, then line boundaries, preserving all whitespace and Unicode',()=>{
  assert.deepEqual(splitReply(''),[]);
  assert.deepEqual(checkSplit('甲\n\n乙\n丙丁戊',6),['甲\n\n','乙\n丙丁戊']);
  assert.deepEqual(checkSplit('甲🙂\r\nabcde',6),['甲🙂\r\n','abcde']);
  assert.deepEqual(checkSplit('🐱🧶💡甲',2),['🐱🧶','💡甲']);
  assert.deepEqual(splitReply('🙂'.repeat(3201)),['🙂'.repeat(3200),'🙂']);
  for (const max of [0,-1,1.5,Infinity]) assert.throws(()=>splitReply('a',max),RangeError);
});

test('splitReply keeps a fitting fence together and splits overlong code without loss',()=>{
  const code='```js\nx\n\ny\n```';
  const size=Array.from(code).length;
  const parts=checkSplit('intro\n'+code+'\nlong long long long',size);
  assert(parts.includes(code));
  assert(parts.every(p=>p.trim()));
  const other='~~~\n🐱\n~~~';
  assert(checkSplit('intro\n'+other+'\nmore',12).some(p=>p.includes(other)));
  const long='a\n````sh\n```\n'+ '多行🙂\n'.repeat(50)+'````\n\nend';
  for (const n of [1,3,7,16,84]) checkSplit(long,n);
});
