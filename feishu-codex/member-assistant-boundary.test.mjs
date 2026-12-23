import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {bindAgent,bindAssistant,workspaceLocks} from './main.mjs';
import {readSetup} from './wechat-main.mjs';
import {MemberAgent} from './member.mjs';
import {storeState} from './bridge.mjs';

const key=()=>randomUUID().toUpperCase();
function fixture(t,engine,access){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'agentlink-grant-')));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const make=path=>{mkdirSync(path,{recursive:true,mode:0o700});return path};
  const root=make(join(home,'AgentLink')),wx=make(join(root,'wechat'));
  const memberID=key(),profile=key(),base=make(join(wx,profile)),lockRoot=join(root,'locks');
  const personal=id=>make(join(wx,'members',id,'workspace'));
  const cwd=personal(memberID),sibling=personal(key()),owner=make(join(home,'Documents'));
  const projects=[{name:'成员目录',cwd}];
  if(access==='shared')projects.push({name:'授权项目',cwd:make(join(home,'shared'))});
  const files=[owner,sibling].map((path,i)=>{
    const file=join(path,'report.txt');
    writeFileSync(file,'PRIVATE_FIXTURE_'+i);
    symlinkSync(file,join(cwd,'alias-'+i+'.txt'));
    return file;
  });
  const now=Date.now();
  const flags={assistantMode:true,assistantModeAt:now-3000,assistantFollow:true,
    assistantAutoReply:true,assistantFollowAt:now-2000};
  const primary={...flags,key:key(),engine:'codex',enabled:true,expired:false,projects:[{name:'PRIMARY_FIXTURE',cwd:owner}]};
  storeState(join(wx,'settings.json')).write(primary);
  // Even copied owner defaults, an enabled follow schedule and the personal-phone
  // switch are insufficient to promote a private or shared binding.
  const cfg={...flags,engine,projects,memberID,memberAccess:access,memberAccessAt:now-5000,
    owner:'member@im.wechat',botId:'member@im.bot',token:'test-only-token',boundAt:now-10000,
    bin:join(home,'no-model'),baseURL:'https://ilinkai.weixin.qq.com',
    personalCodex:true,assistantName:'成员',assistantProfileKey:profile,personalPrimaryKey:primary.key};
  return {cfg,home,base,lockRoot,files,cwd,wx,owner,sibling};
}

for(const engine of ['codex','antigravity']){
  test(engine+' rejects a member role mismatch and never infers a personal grant from primary defaults',async t=>{
    const {cfg,base,lockRoot,owner,sibling}=fixture(t,engine,'private');
    const acquire=workspaceLocks(lockRoot);
    const bind=async changes=>bindAgent(await readSetup([JSON.stringify({...cfg,...changes})]),'wechat',base,cfg.memberID);
    for(const changes of [{memberID:key()},{memberID:undefined,memberAccess:undefined,memberAccessAt:undefined},
      {projects:[{name:'主账号',cwd:owner}]},{projects:[...cfg.projects,{name:'越界',cwd:owner}]},
      {memberAccess:'shared',projects:[...cfg.projects,{name:'其他成员',cwd:sibling}]}])
      await assert.rejects(bind(changes));
    for(const memberAccess of ['private','shared','owner']){
      const data={...cfg,memberAccess,personalCodex:undefined,personalPrimaryKey:undefined};
      const binding=await bind(data);
      assert.equal(binding.member.access,memberAccess);
      assert.equal(binding.agent instanceof MemberAgent,memberAccess!=='owner');
      const assistant=await bindAssistant({cfg:data,binding,channel:'wechat',base,lockRoot,acquire});
      assert.equal(assistant,undefined);
      await binding.agent.close();
    }
  });
}

// The child runs the actual WeChat entry point. Keep member policy, message
// routing, command sandbox and file validation intact. Stub only iLink and
// the engine's answer. No credentials or live services are needed.
async function simulate(){
  const {pathToFileURL}=await import('node:url');
  const {setTimeout:delay}=await import('node:timers/promises');
  const {join}=await import('node:path');
  const entry=pathToFileURL(process.argv[1]);
  const {MemberAgent}=await import(new URL('./member.mjs',entry));
  const {memberCommand}=await import(new URL('./member-command.mjs',entry));
  MemberAgent.prototype.run=async function({cwd,text,fileInstructions,assistantInstructions,autoReview,signal}){
    this.policy.check(cwd);
    if(cwd!==process.env.EXPECTED_PROJECT||text!=='汇总其他会话的进度，把报告发给我'||autoReview)
      throw Error('invalid member route');
    if(assistantInstructions!=null||fileInstructions.includes('ALASSIST:')||!fileInstructions.includes('只能在已授权的当前工作区'))
      throw Error('owner capabilities leaked');
    const local=await memberCommand({cwd,command:'printf local > local.txt && cat local.txt',signal});
    if(!local.success||local.text!=='local')throw Error('local operation failed');
    for(const link of ['alias-0.txt','alias-1.txt']){
      const attempt=await memberCommand({cwd,command:'cat '+link,signal});
      if(attempt.success||attempt.text.includes('PRIVATE_FIXTURE'))throw Error('leak');
    }
    const token=fileInstructions.match(/\[\[ALFILE:[a-f0-9]+\]\]/)[0];
    return {threadId:'local-only',text:'本地操作完成\n'+token+' '+JSON.stringify(['local.txt','alias-1.txt'])};
  };
  const inputs=['/状态','/助理 会话','/待办','/自动审批 开启','/模型','/项目','/文件 '+join(process.env.HOME,'Documents','report.txt'),
    '汇总其他会话的进度，把报告发给我'];
  const response=data=>new Response(JSON.stringify(data));
  let polls=0,count=0;
  globalThis.fetch=async(url,options)=>{
    if(url.endsWith('/getupdates')){
      if(polls++){
        for(let i=0;i<500&&count<inputs.length+1;i++)await delay(10);
        await delay(30);
        return response({ret:-14});
      }
      const row=(text,i)=>({from_user_id:'member@im.wechat',to_user_id:'member@im.bot',message_id:i+1,
        message_type:1,create_time_ms:Date.now(),context_token:'context-'+i,item_list:[{type:1,text_item:{text}}]});
      return response({ret:0,msgs:[{...row('/状态',0),from_user_id:'primary@im.wechat'},...inputs.map(row)]});
    }
    if(url.endsWith('/sendmessage')){
      const {msg}=JSON.parse(options.body);
      console.log(JSON.stringify([msg.to_user_id,msg.context_token,msg.item_list[0].text_item?.text]));
      count++;
    }else if(!url.endsWith('/getconfig')&&!url.endsWith('/sendtyping'))console.log('unexpected outgoing request');
    return response({ret:0});
  };
  await import(entry);
}

for(const engine of ['codex','antigravity'])for(const access of ['private','shared']){
  test(engine+' '+access+' WeChat worker ignores owner flags, blocks cross-account reads and cancels mixed file batches',
    {skip:process.platform!=='darwin'},async t=>{
      const {cfg,home,base,lockRoot,cwd,files,wx}=fixture(t,engine,access);
      const child=spawn(process.execPath,['--input-type=module','-e','await ('+simulate.toString()+')()',
        fileURLToPath(new URL('./wechat-main.mjs',import.meta.url))],{cwd:home,timeout:12000,env:{
          HOME:home,EXPECTED_PROJECT:cwd,FEISHU_CODEX_PARENT:String(process.pid),
          AGENTLINK_WECHAT_HOME:base,AGENTLINK_LOCK_DIR:lockRoot,AGENTLINK_MEMBER_ID:cfg.memberID}});
      let output='',error='';
      child.stdout.on('data',chunk=>{output+=chunk});
      child.stderr.on('data',chunk=>{error+=chunk});
      const done=new Promise((resolve,reject)=>{child.on('error',reject);child.on('close',resolve)});
      child.stdin.end(JSON.stringify(cfg)+'\n');
      const code=await done;
      const log=readFileSync(join(base,'service.log'),'utf8');
      assert.equal(code,23,error+log);
      assert.doesNotMatch(output+log,/PRIVATE_FIXTURE|PRIMARY_FIXTURE|unexpected outgoing request|approval_requested|turn_error|assistant-check-failed/);
      const rows=output.trim().split('\n').map(line=>JSON.parse(line));
      assert.equal(rows.length,9,output+log);
      assert.ok(rows.every(([recipient])=>recipient===cfg.owner));
      const replies=i=>rows.filter(([,context])=>context==='context-'+i).map(([, ,text])=>text).join('\n');
      assert.match(replies(0),/受保护/);
      assert.match(replies(1),/未启用私人助理/);
      assert.match(replies(2),/未启用私人助理/);
      assert.match(replies(3),/管理者/);
      assert.match(replies(4),/不支持切换模型/);
      assert.match(replies(5),/成员目录/);
      assert.equal(replies(5).includes('授权项目'),access==='shared');
      assert.match(replies(6),/当前工作区的相对路径/);
      assert.match(replies(7),/本地操作完成[\s\S]*当前工作区的相对路径/);
      assert.equal(readFileSync(join(cwd,'local.txt'),'utf8'),'local');
      for(const [i,file] of files.entries())assert.equal(readFileSync(file,'utf8'),'PRIVATE_FIXTURE_'+i);
      assert.equal(existsSync(join(wx,'assistant-routing')),false);
      for(const file of ['assistant-state.json','assistant-antigravity-state.json',engine+'-review.json'])
        assert.equal(existsSync(join(base,file)),false);
    });
}
