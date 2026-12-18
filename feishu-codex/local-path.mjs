import {isAbsolute,normalize,sep} from 'node:path';

// Lexical owner boundary only. Callers must also check realpath, directory
// identity, file type and the exact approved object immediately before use.
export function isOwnerPath(path){
  if(typeof path!=='string'||!isAbsolute(path)||normalize(path)!==path||path.endsWith(sep)||
      /[\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/.test(path))return false;
  const home=process.env.HOME;
  const local=home&&home!=='/'&&isAbsolute(home)&&path.startsWith(home+sep);
  const volume=path.startsWith('/Volumes/');
  if(!local&&!volume)return false;
  const parts=path.slice(local?home.length+1:9).split(sep);
  if(!local&&parts.length<2)return false;
  return parts.every(ordinaryComponent);
}
export function ordinaryComponent(name){
  return typeof name==='string' && !!name && !name.startsWith('.') && !name.includes('/') &&
    !/^(?:Library|Applications|System|private|Keychains?|credentials?|secrets?|passwords?|tokens?|node_modules|Application Support|AgentLink\.app|FeishuCodex\.app|\.env)(?:\..*)?$/iu.test(name)&&
    !/\.(?:app|bundle|keychain(?:-db)?|p12|pfx|pem|key|kdbx|mobileprovision|provisionprofile|ssh|jks|keystore)$/iu.test(name);
}
