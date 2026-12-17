import { isIP } from 'node:net';

// Keep the same fence rules for splitting and formatting. raw retains CRLF,
// whitespace and the original delimiters for an exact plain-text fallback.
function* blocks(text) {
  const lines=text.split('\n');
  for (let i=0;i<lines.length;i++) {
    const start=lines[i], open=/^ {0,3}(`{3,}|~{3,})(.*)$/.exec(start.replace(/\r$/,''));
    if (!open) { yield {raw:start}; continue; }
    const begin=i, mark=open[1];
    while (++i<lines.length) {
      const close=/^ {0,3}(`{3,}|~{3,})[ \t]*\r?$/.exec(lines[i]);
      if (close?.[1].startsWith(mark)) break;
    }
    yield {raw:lines.slice(begin,i+1).join('\n'), fence:true, lang:open[2].trim(),
      code:i<lines.length?lines.slice(begin+1,i).join('\n'):null};
  }
}

export function splitReply(text, max=3200) {
  if (!Number.isSafeInteger(max)||max<1) throw RangeError('invalid reply length');
  if (!text) return [];
  const chars=Array.from(text);
  if (chars.length<=max) return [text];
  // Prefer a paragraph boundary, then a line, then the code point limit.
  // Only expose internal line breaks if the fenced block cannot fit by itself.
  const cuts=new Uint8Array(chars.length+1);
  let pos=0;
  for (const {raw,fence} of blocks(text)) {
    const size=Array.from(raw).length;
    if (fence && size>max)
      for (let i=pos;i<pos+size;i++) if (chars[i]==='\n') cuts[i+1]=1;
    pos+=size;
    if (fence) cuts[pos]=1;
    if (pos<chars.length) cuts[++pos]=raw.trim()?1:2;
  }
  const parts=[];
  for (let start=0;start<chars.length;) {
    let end=Math.min(start+max,chars.length);
    if (end<chars.length) {
      let line=0, first=start;
      while (first<end&&/\s/.test(chars[first])) first++;
      for (let i=end;i>first;i--) {
        if (cuts[i]===2) {line=i;break;}
        if (cuts[i]===1&&!line) line=i;
      }
      end=line||end;
      if (end>start+1&&chars[end-1]==='\r'&&chars[end]==='\n') end--;
    }
    parts.push(chars.slice(start,end).join(''));
    start=end;
  }
  return parts;
}

const languages=new Set('PYTHON C CPP GO JAVA KOTLIN SWIFT PHP RUBY RUST JAVASCRIPT TYPESCRIPT BASH SHELL SQL JSON XML YAML HTML THRIFT'.split(' '));
const aliases=new Map([['JS','JAVASCRIPT'],['TS','TYPESCRIPT'],['PY','PYTHON'],['SH','SHELL'],['C++','CPP'],['YML','YAML']]);
const textNode=(text,bold=false)=>bold?{tag:'text',text,style:['bold']}:{tag:'text',text};
// Feishu's md extension expands mentions, images and automatic links.
// Use it only for self-contained, inert inline code and simple tables.
const inert=s=>!/[<>\[\]@&\\]|:\/\/|www\./i.test(s);
function webLink(raw) {
  if (!/^https?:\/\/[^/?#@]+(?:[/?#]|$)/i.test(raw)||/[\\\s<>"']/u.test(raw)) return false;
  try {
    const url=new URL(raw), host=url.hostname.replace(/\.$/,'');
    return !url.username&&!url.password&&host.includes('.')&&!isIP(host)&&
      !/\.(?:local|localhost|internal|lan)$/i.test(host);
  } catch {return false;}
}
function inline(line, bold) {
  const nodes=[];
  let pos=0;
  // Never pass a Markdown image or an active mention to a Markdown renderer.
  if (/!\[|<at\b/i.test(line)) return [textNode(line,bold)];
  const tokens=/`[^`\n]+`|\[([^\[\]\n]{1,256})\]\(([^()\s]{1,2048})\)|\*\*([^*\n]+)\*\*|(?<!\w)__([^_\n]+)__(?!\w)/g;
  for (const m of line.matchAll(tokens)) {
    if (m.index>pos) nodes.push(textNode(line.slice(pos,m.index),bold));
    const node=m[1]&&webLink(m[2])
      ? {...textNode(m[1],bold),tag:'a',href:m[2]}
      : textNode(m[3]||m[4]||m[0],!!(bold||m[3]||m[4]));
    nodes.push(node);
    pos=m.index+m[0].length;
  }
  if (pos<line.length||!nodes.length) nodes.push(textNode(line.slice(pos)||' ',bold));
  return nodes;
}
const cells=line=>line.trim().replace(/^\||\|$/g,'').split('|');
function tableSize(rows,i) {
  if (!rows[i].raw.includes('|')||!rows[i+1]||rows[i+1].fence) return 0;
  const div=cells(rows[i+1].raw);
  if (div.length<2||cells(rows[i].raw).length!==div.length||!div.every(x=>/^:?-{3,}:?$/.test(x.trim()))) return 0;
  let end=i+2;
  while (end<rows.length&&!rows[end].fence&&cells(rows[end].raw).length===div.length) end++;
  return end-i;
}

// Return a serialized IM post for --msg-type post --content, never --markdown.
// Do not resolve file names, load images, fetch URLs or generate 'at' tags.
export function formatPost(text) {
  if (typeof text!=='string'||!text.trim()||Buffer.byteLength(text)>24000||
      /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(text)) return null;
  const rows=[...blocks(text.replace(/\r\n?/g,'\n'))],content=[];
  let rich=/!\[|\]\(|<at\b|@(?:所有人|all\b)/i.test(text);
  for (let i=0;i<rows.length;i++) {
    const {raw,fence,code,lang}=rows[i];
    if (fence) {
      if (!code?.trim()) {content.push([textNode(raw)]);continue;}
      const hint=lang.toUpperCase(),language=aliases.get(hint)||hint;
      const node={tag:'code_block',text:code};
      if (languages.has(language)) node.language=language;
      content.push([node]);
      rich=true;
      continue;
    }
    const size=tableSize(rows,i);
    if (size) {
      const table=rows.slice(i,i+size).map(r=>r.raw).join('\n');
      content.push([{tag:inert(table)?'md':'code_block',text:table}]);
      i+=size-1;
      rich=true;
      continue;
    }
    if (inert(raw)&&/`[^`]+`/.test(raw)) {
      content.push([{tag:'md',text:raw}]);
      rich=true;
      continue;
    }
    const title=/^ {0,3}#{1,6}[ \t]+(\S.*)$/.exec(raw);
    const bullet=/^([ \t]*)[-+*][ \t]+(?=\S)/.exec(raw);
    const line=title?.[1]??(bullet?bullet[1]+'• '+raw.slice(bullet[0].length):raw);
    const nodes=inline(line,!!title);
    if (title||bullet||/^\s*\d+[.)]\s+\S/.test(raw)||nodes.some(n=>n.style||n.tag==='a')) rich=true;
    content.push(nodes);
  }
  if (!rich) return null;
  const post=JSON.stringify({zh_cn:{content}});
  // Leave space for the outer request and its JSON string escaping.
  return Buffer.byteLength(JSON.stringify(post))<=24000?post:null;
}
