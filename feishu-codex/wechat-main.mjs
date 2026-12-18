import {existsSync,lstatSync,mkdirSync,realpathSync} from 'node:fs';
import {isAbsolute,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {storeState} from './bridge.mjs';
import {serve} from './main.mjs';
import {WeChat} from './wechat.mjs';

// The parent writes a single, bounded JSON object and closes the pipe. Never
// put the bot token in arguments, environment, errors, logs or settings.json.
export async function readSetup(input){
  const chunks=[];
  let size=0;
  try{
    for await(const part of input){
      size+=Buffer.byteLength(part);
      if(size>1024*1024)throw Error();
      chunks.push(Buffer.from(part));
    }
    const cfg=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if(!Array.isArray(cfg.projects)||!cfg.projects.length||cfg.projects.some(p=>
      typeof p.name!=='string'||!p.name.trim()||/[\x00-\x1f]/.test(p.name)||
      !isAbsolute(p.cwd)||p.cwd==='/'||/[\x00-\x1f]/.test(p.cwd)))throw Error();
    return cfg;
  }catch{throw Error('wechat_error');}
  finally{for(const chunk of chunks)chunk.fill(0);}
}

async function main(){
  process.umask(0o077);
  const base=process.env.AGENTLINK_WECHAT_HOME;
  if(!base||!isAbsolute(base)||!process.env.FEISHU_CODEX_PARENT)throw Error('wechat_error');
  mkdirSync(base,{recursive:true,mode:0o700});
  const st=lstatSync(base);
  if(!st.isDirectory()||st.uid!==process.getuid()||(st.mode&0o022))throw Error('wechat_error');
  await serve({
    channel:'wechat',base,
    readConfig:()=>readSetup(process.stdin),
    createTransport:({owner,botId,baseURL,token,boundAt,welcome,engineNoticeID},log)=>new WeChat({
      owner,botId,baseURL,token,boundAt,welcome,engineNoticeID,log,store:storeState(resolve(base,'cursor.json')),
    }),
  });
}

if(process.argv[1]&&existsSync(process.argv[1])&&realpathSync(process.argv[1])===fileURLToPath(import.meta.url)){
  try{await main();}catch{process.exit(1);}
}
