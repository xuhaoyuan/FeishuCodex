import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync,linkSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {memberCommand} from './member-command.mjs';

function fixture(t){
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'agentlink-member-')));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const cwd=join(dir,'家庭 (test) "quoted"'),other=join(dir,'owner');
  mkdirSync(cwd,{mode:0o700});
  mkdirSync(other,{mode:0o700});
  writeFileSync(join(other,'dummy.txt'),'PRIVATE_FIXTURE');
  return {cwd,other,run:(command,signal)=>memberCommand({cwd,command,signal})};
}
const mac={skip:process.platform!=='darwin'};

test('protected commands reject unsafe roots and malformed inputs without running',async t=>{
  const {cwd,run}=fixture(t);
  const alias=join(cwd,'alias');
  symlinkSync(cwd,alias);
  for(const path of ['/', '.', alias, cwd+'/.', cwd+'/absent']){
    const r=await memberCommand({cwd:path,command:'echo bad'});
    assert.equal(r.success,false);
    assert.ok(!r.text.includes(cwd));
  }
  for(const cmd of ['','echo \0','a'.repeat(16385),null])assert.equal((await run(cmd)).success,false);
  assert.equal((await run('echo bad > marker',AbortSignal.abort())).success,false);
  if(process.platform!=='darwin')assert.equal((await run('echo bad > marker')).success,false);
  assert.equal(existsSync(join(cwd,'marker')),false);
});

test('macOS member shell runs local file commands, pipelines and UTF-8 with an isolated environment',mac,async t=>{
  const {cwd,run}=fixture(t);
  process.env.AGENTLINK_PRIVATE_FIXTURE='PRIVATE_FIXTURE';
  t.after(()=>delete process.env.AGENTLINK_PRIVATE_FIXTURE);
  const result=await run('mkdir notes && printf "hello\\n世界\\n" > notes/test && cat notes/test | tail -n 1 | tee notes/result');
  assert.deepEqual(result,{success:true,text:'世界'});
  assert.equal(readFileSync(join(cwd,'notes','result'),'utf8'),'世界\n');
  assert.deepEqual(await run('printf "%s %s" "$HOME" "$AGENTLINK_PRIVATE_FIXTURE"'),{success:true,text:'.'});
  assert.deepEqual(await run('echo bad >&2; exit 7'),{success:false,text:'bad'});
});

test('macOS member shell cannot list, read, write, link or follow symlinks into a sibling',mac,async t=>{
  const {cwd,other,run}=fixture(t);
  symlinkSync(other,join(cwd,'alias'));
  symlinkSync(join(other,'dummy.txt'),join(cwd,'link'));
  for(const cmd of ['ls ../owner','cat ../owner/dummy.txt','cat alias/dummy.txt','cat link',
    'printf bad > link','printf bad > alias/new','ln ../owner/dummy.txt copy','rm ../owner/dummy.txt',
    'cp ../owner/dummy.txt copied','mkdir ../new','cat "../owner/dummy.txt" | tee seen; cat seen; test -s seen']){
    const r=await run(cmd);
    assert.equal(r.success,false,cmd);
    assert.doesNotMatch(r.text,/PRIVATE_FIXTURE/);
  }
  assert.equal(readFileSync(join(other,'dummy.txt'),'utf8'),'PRIVATE_FIXTURE');
  assert.ok(!existsSync(join(other,'new'))&&!existsSync(join(cwd,'copy')));
});

test('macOS member shell blocks process control, network and credential tools without contacting a server',mac,async t=>{
  const {run}=fixture(t);
  for(const cmd of ['kill -0 '+process.pid, '/usr/bin/curl --version','/usr/bin/nc -h',
    '/usr/bin/security help','/bin/ps -p '+process.pid,'/usr/bin/osascript -e "return 1"']){
    const r=await run(cmd);
    assert.equal(r.success,false,cmd);
  }
});

test('existing hard links and named pipes stop a command before any user script runs',mac,async t=>{
  const {run,cwd,other}=fixture(t);
  const special=join(cwd,'nested','fixture-secret-name');
  mkdirSync(join(cwd,'nested'));
  writeFileSync(join(cwd,'file'),'safe');
  assert.equal((await run('ln file copy')).success,false);
  linkSync(join(other,'dummy.txt'),special);
  for(const kind of ['hardlink','fifo']){
    if(kind==='fifo'){
      rmSync(special);
      execFileSync('/usr/bin/mkfifo',[special]);
    }
    const result=await run('echo started > marker');
    assert.equal(result.success,false);
    assert.match(result.text,/硬链接或特殊文件/);
    assert.doesNotMatch(result.text,/fixture-secret-name|\/Users\//);
    assert.ok(!existsSync(join(cwd,'marker')));
  }
});

test('macOS member shell bounds output and cancels the entire script process group',mac,async t=>{
  const {cwd,run}=fixture(t);
  const result=await run('while :; do printf 012345678901234567890123456789; done');
  assert.equal(result.success,false);
  assert.match(result.text,/32 KB/);
  for(const cancel of [true,false]){
    const controller=new AbortController();
    const file=cancel?'pending':'background';
    const task=run('sleep 8 & echo $! > '+file+(cancel?'; wait':''),controller.signal);
    for(let i=0;i<100&&!existsSync(join(cwd,file));i++)await sleep(15);
    if(cancel)controller.abort();
    const answer=await task;
    assert.equal(answer.success,!cancel);
    const pid=Number(readFileSync(join(cwd,file),'utf8'));
    assert.ok(Number.isInteger(pid)&&pid>0);
    const alive=()=>{
      try{process.kill(pid,0);return true}catch(e){if(e.code==='ESRCH')return false;throw e}
    };
    for(let i=0;i<100&&alive();i++)await sleep(15);
    assert.equal(alive(),false,'background process survived');
  }
});

test('a protected member can manage its own documents but cannot inspect simulated owner or other member directories',mac,async t=>{
  const {run,other}=fixture(t);
  for(const name of ['Desktop','Documents','Downloads','Library/Keychains','Library/Application Support/AgentLink','other-member']){
    const dir=join(other,name);
    mkdirSync(dir,{recursive:true});
    writeFileSync(join(dir,'outside.txt'),'PRIVATE_FIXTURE');
    for(const command of ['ls "'+dir+'"','cat "'+dir+'/outside.txt"','echo blocked > "'+dir+'/outside.txt"']){
      const result=await run(command);
      assert.ok(!result.success);
      assert.doesNotMatch(result.text,/PRIVATE_FIXTURE/);
    }
    assert.equal(readFileSync(join(dir,'outside.txt'),'utf8'),'PRIVATE_FIXTURE');
  }
  assert.deepEqual(await run('mkdir local && echo hello > note && echo world >> note && mv note local/note && grep world local/note && rm local/note && rmdir local'),
    {success:true,text:'world'});
});
