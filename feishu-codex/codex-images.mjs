import {createHash, randomUUID} from 'node:crypto';
import {closeSync, fstatSync, linkSync, lstatSync, openSync, realpathSync, unlinkSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {imageExtension} from './inbox.mjs';

const maxBytes=30*1024*1024, maxImages=5;
const id=value=>typeof value==='string' && value.length<=512 && !!value.trim();
const invalid=()=>{throw Error('codex_image_unavailable')};

function identity(path){
  const st=lstatSync(path,{bigint:true});
  if(!st.isDirectory()||realpathSync(path)!==path)invalid();
  return [st.dev,st.ino].join(':');
}

// Stage privately in the selected directory. A link publishes the fully
// written inode without ever replacing an existing file, even a symlink.
function save(cwd,root,verify,bytes,ext){
  const name='image-'+randomUUID()+ext;
  const target=join(cwd,name),temp=join(cwd,'.'+randomUUID()+'.tmp');
  verify();
  const fd=openSync(temp,'wx',0o600);
  let staged=true,published=false;
  try{
    const check=(path,count)=>{
      verify();
      const st=lstatSync(path,{bigint:true}),current=fstatSync(fd,{bigint:true});
      if(!st.isFile()||st.nlink!==count||st.dev!==current.dev||st.ino!==current.ino||
         st.size!==BigInt(bytes.length))invalid();
    };
    verify();
    writeFileSync(fd,bytes);
    check(temp,1n);
    linkSync(temp,target);
    published=true;
    check(target,2n);
    unlinkSync(temp);
    staged=false;
    check(target,1n);
    published=false;
    return name;
  }finally{
    function clean(path){
      if(identity(cwd)!==root)return;
      const st=lstatSync(path,{bigint:true}),current=fstatSync(fd,{bigint:true});
      if(st.dev===current.dev&&st.ino===current.ino)unlinkSync(path);
    }
    if(staged)try{clean(temp)}catch{}
    if(published)try{clean(target)}catch{}
    closeSync(fd);
  }
}

function decode(raw){
  if(typeof raw!=='string'||!raw||raw.length>maxBytes*4/3+64)invalid();
  const prefix=/^data:image\/(png|jpeg|gif|webp);base64,/i.exec(raw);
  const b64=prefix?raw.slice(prefix[0].length):raw;
  if(!b64||b64.length>maxBytes*4/3||b64.length%4!==0)invalid();
  const data=Buffer.from(b64,'base64');
  if(data.toString('base64')!==b64)invalid();
  const ext=imageExtension(data);
  if(!ext||prefix&&ext!=='.'+prefix[1].toLowerCase().replace('jpeg','jpg'))invalid();
  return {data,ext};
}

// Neither a rendered Markdown link nor a savedPath is authority to open
// anything. Only native image items in this turn may supply image bytes.
export function turnImages(workspace,isPublic){
  const cwd=workspace?.cwd,items=new Map(),paths=new Set();
  let root,seen=false,blocked=false,missing=false;
  try{root=identity(cwd)}catch{}
  function verify(){
    if(!root||identity(cwd)!==root||workspace.check()===false)invalid();
  }
  function observe(item,complete){
    seen=true;
    if(typeof item.savedPath==='string'&&item.savedPath.startsWith('/')&&item.savedPath.length<=4096&&paths.size<32)
      paths.add(item.savedPath);
    if(!id(item.id)){missing=true;return}
    if(!items.has(item.id)&&items.size>=maxImages){missing=true;return}
    const prev=items.get(item.id);
    if(prev===null)return;
    if(!isPublic(item)||item.failure!=null||complete&&item.status!=='completed'){
      items.set(item.id,null);
      missing=true;
      return;
    }
    if(!complete)return;
    // item/completed and turn/completed commonly include the same image.
    const {result,fileId,generationId}=item;
    if(typeof result==='string'&&result.length>maxBytes*4/3+64 ||
        prev&&((prev.result&&result&&prev.result!==result)||(prev.fileId&&fileId&&prev.fileId!==fileId)||
          (prev.generationId&&generationId&&prev.generationId!==generationId))){
      items.set(item.id,null);
      missing=true;
    }else items.set(item.id,{result:prev?.result||result,fileId:prev?.fileId||fileId,generationId:prev?.generationId||generationId});
  }
  function internal(text){
    if(text.includes('%'))try{text=decodeURIComponent(text)}catch{}
    if(/(?:generated_images|data:image\/[a-z0-9.+-]+;base64,|\/(?:private\/)?(?:tmp|var\/folders)\/)/i.test(text))return true;
    if(!seen)return false;
    for(const path of paths)if(text.includes(path))return true;
    return /(?:file:\/\/|sandbox:|\.codex|\/\.[^/]+\/)/i.test(text)||
      (!/^\[\[ALFILE:/i.test(text)&&/(?:\/Users\/|~\/)/.test(text));
  }
  async function fillMissing(rpc,threadId,turnId){
    const pending=[...items].filter(([,item])=>item&&!item.result&&(item.result===''||id(item.fileId)));
    if(!pending.length)return;
    // The experimental thread/images/read RPC is not implemented by the
    // 0.179 app-server. Read at most one full turn, and only fill known IDs.
    const {data}=await rpc.call('thread/turns/list',{threadId,sortDirection:'desc',limit:1,itemsView:'full'},10000);
    const turn=data?.[0];
    if(!Array.isArray(data)||data.length!==1||turn?.id!==turnId||turn.status!=='completed'||
       turn.itemsView!=='full'||!Array.isArray(turn.items))return;
    for(const [itemId] of pending){
      const found=turn.items.filter(item=>item?.id===itemId);
      if(found.length===1&&found[0].type==='imageGeneration')observe(found[0],true);
    }
  }
  async function finish(rpc,threadId,turnId,signal,text){
    const generatedFiles=[];
    if(!seen){
      // A model may print a generated path without actually invoking the tool.
      // Keep that path out of both user-visible prose and delivery proposals.
      if(/generated_images|data:image\/[a-z0-9.+-]+;base64,/i.test(text)){
        text=text.split(/\r?\n/).filter(line=>!internal(line)).join('\n').trim()||'本轮没有可核对的生成图片。';
      }
      return {threadId,text};
    }
    const images=new Map();
    signal.throwIfAborted();
    if(!blocked)try{await fillMissing(rpc,threadId,turnId)}catch{missing=true}
    if(!blocked)for(const item of items.values()){
      if(!item)continue;
      try{
        const image=decode(item.result);
        images.set(createHash('sha256').update(image.data).digest('hex'),image);
      }catch{missing=true}
    }
    signal.throwIfAborted();
    for(const {data,ext} of images.values()){
      try{generatedFiles.push(save(cwd,root,verify,data,ext))}
      catch{missing=true}
    }
    const clean=text.split(/\r?\n/).filter(line=>!internal(line)).join('\n').trim();
    if(!generatedFiles.length)return {threadId,text:['未能安全取得本轮生成的图片，请重试。',clean].filter(Boolean).join('\n'),generatedFiles};
    const note=missing?'部分图片未能保存。':'';
    return {threadId,text:[note,clean||'图片已生成，保存在当前工作区。'].filter(Boolean).join('\n'),generatedFiles};
  }
  return {observe,internal,finish,block:()=>{blocked=true}};
}
