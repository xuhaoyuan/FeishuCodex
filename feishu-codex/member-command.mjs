import {spawn} from 'node:child_process';
import {lstatSync,realpathSync} from 'node:fs';
import {isAbsolute} from 'node:path';

// A fixed policy, never interpolated with a workspace path or a chat message.
// No import of system.sb (which would also grant Mach and filesystem access).
// dyld needs to open / itself as an openat root, not its descendants.
const tools=[
  '/bin/dash','/bin/cat','/bin/cp','/bin/date','/bin/echo','/bin/ln','/bin/ls',
  '/bin/mkdir','/bin/mv','/bin/pwd','/bin/rm','/bin/rmdir','/bin/sleep','/bin/test',
  ...'awk base64 basename cksum cut diff dirname du find grep head mktemp nl paste printf sed seq sort stat tail tee touch tr uniq wc'
    .split(' ').map(name=>'/usr/bin/'+name),
];
const profile=`(version 1)
(deny default (with no-log))
(deny file-map-executable process-info* iokit-get-properties nvram* network* mach-lookup signal (with no-log))
(allow file-read-data (literal "/"))
(allow file-read* file-map-executable (subpath "/usr/lib") (subpath "/System/Library"))
(allow file-read* process-exec file-map-executable
  ${tools.map(path=>'(literal "'+path+'")').join('\n  ')})
(allow file-read* file-write-data (literal "/dev/null"))
(allow file-read* (subpath (param "WORKSPACE")))
(allow file-write* (require-all (subpath (param "WORKSPACE")) (require-not (literal (param "WORKSPACE")))))
(deny file-link file-clone (with no-log))
(allow process-fork)`;

// Seatbelt protects paths, so an existing hard link could refer to an inode
// shared with an outside directory. Check inside the same restricted process,
// without following symlinks. The scan shares the command's timeout, never
// runs on the bridge event loop and does not disclose filenames to the user.
const preamble=`umask 077
ulimit -c 0 && ulimit -t 25 && ulimit -n 64 && ulimit -f 32768 || exit 125
printf S >&3 || exit 125
unsafe=$(/usr/bin/find -P . ! -type l ! -type d '(' ! -type f -o -links +1 ')' -print -quit) || exit 125
if [ -n "$unsafe" ]; then printf X >&3; exit 125; fi
printf R >&3 || exit 125
exec 3>&-
`;
const outputLimit=32768;
const failed=text=>({success:false,text});
const unavailable='无法启用受保护的命令环境，未执行。';
const cancelled='受保护的命令已中断。';

// Callers select the member's authorized directory. No fallback to an
// unsandboxed command, including when sandbox-exec is absent or disabled.
export async function memberCommand({cwd,command,signal}){
  if(signal?.aborted)return failed(cancelled);
  if(typeof command!=='string'||!command.trim()||command.includes('\0')||Buffer.byteLength(command)>16384)
    return failed('命令为空、过长或含无效字符。');
  try {
    if(process.platform!=='darwin'||!isAbsolute(cwd)||cwd==='/'||/[\x00-\x1f\x7f]/.test(cwd)||
       realpathSync.native(cwd)!==cwd||!lstatSync(cwd).isDirectory())return failed(unavailable);
    const child=spawn('/usr/bin/sandbox-exec',['-D','WORKSPACE='+cwd,'-p',profile,'/bin/dash','-s'],{
      cwd,detached:true,stdio:['pipe','pipe','pipe','pipe'],
      env:{PATH:'/bin:/usr/bin',HOME:cwd,PWD:cwd,TMPDIR:cwd,LANG:'en_US.UTF-8',SHELL:'/bin/dash'}
    });
    return await new Promise(resolve=>{
      let stage='',reason,bytes=0;
      const chunks=[];
      function killGroup(){
        if(child.pid>0){
          try{process.kill(-child.pid,'SIGKILL')}catch{try{child.kill('SIGKILL')}catch{}}
        }
      }
      function stop(message){
        if(reason)return;
        reason=message;
        killGroup();
      }
      const abort=()=>stop(cancelled);
      const timer=setTimeout(()=>stop(stage==='S'?'目录检查超时，请缩小工作区范围。':'受保护的命令已超时。'),30000);
      signal?.addEventListener('abort',abort,{once:true});
      if(signal?.aborted)abort();
      child.once('error',()=>stop(unavailable));
      // Kill descendants even if the script exited successfully after starting
      // a background job. Do not depend on the descendants closing their pipes.
      child.once('exit',killGroup);
      child.stdin.on('error',()=>{});
      child.stdio[3].on('error',()=>stop(unavailable));
      child.stdio[3].on('data',buf=>{stage+=buf.toString()});
      for(const pipe of [child.stdout,child.stderr]){
        pipe.on('error',()=>stop('无法读取命令输出。'));
        pipe.on('data',buf=>{
          if(reason)return;
          bytes+=buf.length;
          if(bytes>outputLimit)return stop('命令输出超过 32 KB，已中断。请缩小范围。');
          chunks.push(buf);
        });
      }
      child.once('close',code=>{
        clearTimeout(timer);
        signal?.removeEventListener('abort',abort);
        if(reason)return resolve(failed(reason));
        if(stage==='SX')return resolve(failed('工作区含硬链接或特殊文件，命令未执行。请在 Mac 上检查目录，或改用普通文件的副本。'));
        if(stage==='S')return resolve(failed('无法完整检查工作区，请在 Mac 上检查目录权限。命令未执行。'));
        // Suppress setup diagnostics, which may contain sensitive local paths.
        if(stage!=='SR')return resolve(failed(unavailable));
        const text=Buffer.concat(chunks).toString('utf8').replaceAll(cwd,'.')
          .replace(/[\x00-\x08\x0b-\x1f\x7f]/g,'').trim();
        resolve({success:code===0,text:text||(code===0?'命令已完成。':'受保护的命令执行失败。')});
      });
      child.stdin.end(preamble+command+'\n');
    });
  } catch {return failed(unavailable)}
}
