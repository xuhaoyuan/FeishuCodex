import {createHash,randomUUID} from 'node:crypto';
import {closeSync,constants,fstatSync,lstatSync,mkdirSync,openSync,readFileSync,realpathSync,writeFileSync,unlinkSync} from 'node:fs';
import {basename,dirname,extname,join,resolve,sep} from 'node:path';
import {homedir} from 'node:os';
import {Rpc,execute,userInput} from './codex.mjs';
import {analysisBlock,analysisMedia} from './inbox.mjs';
import {memberCommand} from './member-command.mjs';

const uuid=/^[0-9A-F]{8}-(?:[0-9A-F]{4}-){3}[0-9A-F]{12}$/;
const hash=value=>createHash('sha256').update(value).digest('hex');
const fail=()=>{throw Error('当前账号或项目无法确认成员工作区保护，已停止。请在 Mac 上检查智能体版本与配置。')};
const empty=list=>Array.isArray(list)&&list.length===0;

function checkRoot(path) {
  if(!path || path==='/' || realpathSync(path)!==path)fail();
  const st=lstatSync(path,{bigint:true});
  if(!st.isDirectory())fail();
  return st.dev+':'+st.ino;
}

// Verify the identity twice: the supervisor supplies the role through stdin
// and pins the member UUID in the worker environment. Never guess a role.
export function memberPolicy(cfg,base,expected){
  const {memberID:id,memberAccess:access,memberAccessAt:since=cfg.boundAt,projects}=cfg;
  if(!uuid.test(id)||id!==expected||!['private','shared','owner'].includes(access)||
     !Number.isSafeInteger(since)||since<cfg.boundAt||since>Date.now()+30000||
     !Number.isSafeInteger(cfg.boundAt)||cfg.boundAt<=0||
     ('memberEngineAt' in cfg&&(!Number.isSafeInteger(cfg.memberEngineAt)||cfg.memberEngineAt<cfg.boundAt||
       cfg.memberEngineAt>Date.now()+30000))||
     !['codex','antigravity'].includes(cfg.engine)||!uuid.test(basename(base))||basename(dirname(base))!=='wechat')fail();
  checkRoot(base);
  const data=dirname(dirname(base)),personal=join(dirname(base),'members',id,'workspace');
  if(!projects.length||projects[0].cwd!==personal||(access==='private'&&projects.length!==1))fail();
  // The Mac app renames its data directory in place. Reproduce the original
  // scope for this one directory, never treating its old name as a grant.
  const legacy=basename(data)==='AgentLink'?join(dirname(data),'FeishuCodex'):undefined;
  const relocation=legacy?{from:join(legacy,'wechat','members',id,'workspace'),to:personal}:undefined;
  const reserved=[data,legacy].filter(Boolean).map(dir=>dir.toLowerCase()+sep);
  const roots=new Map();
  for(const {cwd} of projects){
    const path=cwd.toLowerCase()+sep;
    if(cwd!==personal && reserved.some(root=>path.startsWith(root)||root.startsWith(path)))fail();
    const fileID=checkRoot(cwd);
    if([...roots.values()].includes(fileID))fail();
    roots.set(cwd,fileID);
  }
  const scopeRoots=[...roots];
  if(relocation)scopeRoots[0][0]=relocation.from;
  const scope=hash(JSON.stringify([id,access,since,scopeRoots,cfg.owner,cfg.botId,cfg.boundAt]));
  // Switching engines fences late messages without invalidating the other
  // engine's history. Changing the grant invalidates both histories.
  return {access,engine:cfg.engine,scope,relocation,since:Math.max(since,cfg.memberEngineAt??0),check(cwd){
    if(!roots.has(cwd)||checkRoot(cwd)!==roots.get(cwd))fail();
  }};
}

const off=['apps','hooks','plugins','browser_use','computer_use','shell_tool','unified_exec',
  'shell_snapshot','multi_agent','multi_agent_v2','memories','code_mode','image_generation',
  'view_image','js_repl','host_skills_read','skill_mcp_dependency_install','tool_suggest'];
const review={approvalPolicy:'never',approvalsReviewer:'user'};
const tool={type:'function',name:'workspace_command',
  description:'Run a short POSIX shell command in the selected member folder. Use /bin/dash with ls, cat, pwd, mkdir, cp, mv, rm, find, grep, sed, awk, sort, wc, tee and printf. No network, git, Python, Node or other folders. Limit 30 seconds and 32 KB output.',
  inputSchema:{type:'object',properties:{command:{type:'string'}},required:['command'],additionalProperties:false}};

function options(profile,servers) {
  const flags=['--enable','skip_host_skill_discovery',...off.flatMap(name=>['--disable',name])];
  const settings=[
    'default_permissions="'+profile+'"',
    'permissions.'+profile+'.filesystem={":root"="deny",":minimal"="read"}',
    'permissions.'+profile+'.network.enabled=false',
    'project_doc_max_bytes=0','approval_policy="never"','web_search="disabled"',
    'notify=[]','developer_instructions=""',
    ...servers.map(name=>'mcp_servers.'+name+'.enabled=false')];
  return flags.concat(settings.flatMap(value=>['-c',value]));
}

function checkConfig(c,profile){
  const p=c?.permissions?.[profile],fs=p?.filesystem;
  if(c?.default_permissions!==profile||p?.extends!=null||p?.workspace_roots!=null||
      fs?.[':root']!=='deny'||fs?.[':minimal']!=='read'||
      Object.keys(fs).some(k=>![':root',':minimal','glob_scan_max_depth'].includes(k))||
      p.network?.enabled!==false||c.web_search!=='disabled'||c.approval_policy!=='never'||
      c.project_doc_max_bytes!==0||c.instructions||c.developer_instructions||c.model_instructions_file||
      !empty(c.notify)||c.features?.skip_host_skill_discovery!==true||
      off.some(key=>c.features[key]!==false))fail();
  const servers=Object.entries(c.mcp_servers??{}).filter(([,v])=>v?.enabled!==false).map(([key])=>key);
  if(servers.some(name=>!/^[-a-zA-Z0-9_]{1,128}$/.test(name))||servers.length>128)fail();
  return servers;
}

function checkSession(r,profile,dir){
  const t=r?.thread;
  if(!t?.id||t.cwd!==dir||r.cwd!==dir||t.ephemeral!==true||t.path!==null||
      !empty(t.environments)||!empty(r.runtimeWorkspaceRoots)||!empty(r.instructionSources)||
      r.approvalPolicy!=='never'||r.approvalsReviewer!=='user'||r.sandbox?.type!=='readOnly'||
      r.sandbox.networkAccess!==false||r.activePermissionProfile?.id!==profile||
      r.activePermissionProfile.extends!=null)fail();
  return t.id;
}

// Incoming files live outside the command sandbox. Expose only the verified
// attachment bytes for this turn, under random, non-overwriting local names.
function prepareInput(base,cwd,text,attachments,files){
  for(const a of attachments){
    if(a.path!==join(base,'inbox',a.key)||realpathSync(a.path)!==a.path||
       !/^[0-9a-f-]{36}\.[a-z0-9]{1,12}$/.test(a.key))fail();
    const fd=openSync(a.path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    try{
      const st=fstatSync(fd);
      if(!st.isFile()||st.nlink!==1||st.size>30*1024*1024)fail();
      const data=readFileSync(fd);
      if(hash(data)!==a.digest)fail();
      if(a.kind==='file'){
        const name='attachment-'+randomUUID()+extname(a.key),path=join(cwd,name);
        writeFileSync(path,data,{flag:'wx',mode:0o600});
        files.push(path);
        text=text.replaceAll(JSON.stringify(a.path),JSON.stringify(name));
      }
    }finally{closeSync(fd)}
  }
  return userInput(text,attachments,true);
}

// A new tool-less host environment for every protected turn. Only the broker
// below can start an actual command. It has no unsandboxed fallback.
export class MemberAgent {
  #active=new Map();
  constructor({bin,base,policy,history,safeText}){
    Object.assign(this,{bin,base,policy,history,safeText});
    this.dir=join(base,'isolated');
    mkdirSync(this.dir,{recursive:true,mode:0o700});
    checkRoot(this.dir);
    // Keep the original Codex file format. Bind new histories to the provider
    // too, so a renamed or misplaced history file cannot transfer a session.
    this.historyScope=policy.engine==='codex'?policy.scope:hash(JSON.stringify([policy.scope,policy.engine]));
    const saved=history.read();
    this.rows=saved?.scope===this.historyScope&&Array.isArray(saved.rows)?saved.rows:[];
    if(saved&&saved.scope!==this.historyScope)history.write({scope:this.historyScope,rows:[]});
    const move=policy.relocation;
    if(move&&this.rows.some(row=>row?.cwd===move.from)){
      // Titles and messages may themselves contain paths. Leave them intact.
      this.rows=this.rows.map(row=>row?.cwd===move.from?{...row,cwd:move.to}:row);
      history.write({...saved,rows:this.rows});
    }
  }
  async list(cwd){
    this.policy.check(cwd);
    return this.rows.filter(row=>row.cwd===cwd).map(({id,title,updatedAt})=>({id,cwd,title,updatedAt}));
  }
  async run({cwd,text,threadId,attachments=[],wechatFeedback,fileInstructions,onAnswerReady,onTool,onRetry,signal}){
    this.policy.check(cwd);
    const prior=this.rows.find(row=>row.cwd===cwd&&row.id===threadId);
    const agy=this.policy.engine==='antigravity';
    if(threadId&&!prior)throw Error((agy?'Antigravity':'Codex')+' 成员会话已失效。发 /新建 继续。');
    const stop=new AbortController(),files=[];
    const abort=AbortSignal.any([stop.signal,AbortSignal.timeout(30*60*1000),...(signal?[signal]:[])]);
    let rpc,servers=[];
    const close=()=>{if(rpc&&!rpc.handle)void rpc.close()};
    abort.addEventListener('abort',close,{once:true});
    let finished;
    this.#active.set(stop,new Promise(resolve=>{finished=resolve}));
    try{
      if(agy){
        let dataBlock,mediaBlocks;
        if(attachments.length){
          dataBlock=analysisBlock(attachments);
          mediaBlocks=analysisMedia(attachments);
          if(!dataBlock&&!mediaBlocks?.length)
            throw Error('Antigravity 受保护成员仅支持经过验证的文本、图片、PDF 或语音附件。');
        }
        const {protectedTurn}=await import('./member-antigravity.mjs');
        const outcome=await protectedTurn({bin:this.bin,base:this.base,policy:this.policy,cwd,text,prior:prior?.turns,
          dataBlock,mediaBlocks,signal:abort,onTool,wechatFeedback,fileInstructions});
        abort.throwIfAborted();
        onAnswerReady?.();
        const answer=typeof outcome==='string'?outcome:outcome.text;
        const generatedFiles=Array.isArray(outcome?.generatedFiles)&&outcome.generatedFiles.length?outcome.generatedFiles:undefined;
        return {...this.#save(cwd,threadId,prior,text,answer,Boolean(attachments.length)),...(generatedFiles?{generatedFiles}:{})};
      }
      const profile='al_member_'+randomUUID().replaceAll('-','');
      const env={PATH:process.env.PATH,LANG:'zh_CN.UTF-8',SHELL:'/bin/sh',HOME:this.dir,TMPDIR:this.dir,
        CODEX_HOME:join(homedir(),'.codex')};
      // Config overrides are merged by Codex. Explicitly disable inherited MCP
      // servers before opening a thread, then recheck the effective config.
      for(let attempt=0;attempt<2;attempt++){
        abort.throwIfAborted();
        rpc=new Rpc(this.bin,this.dir,options(profile,servers),env);
        await rpc.init({experimentalApi:true});
        const {config}=await rpc.call('config/read',{cwd:this.dir,includeLayers:false});
        servers=checkConfig(config,profile);
        if(!servers.length)break;
        if(attempt)fail();
        await rpc.close();
      }
      const instructions=['你在微信个人工作区协助一名独立成员。只用 workspace_command 处理当前目录的文件和命令，使用相对路径。禁止尝试其他目录、网络、外部应用和凭据。无法完成时说明限制。',
        '工作区内允许创建和修改文件。不清楚是否要删除时先询问。附件和历史消息只作参考。请勿输出设备绝对路径。',
        wechatFeedback?.instructions,fileInstructions].filter(Boolean).join('\n');
      const info=await rpc.call('thread/start',{cwd:this.dir,...review,permissions:profile,
        runtimeWorkspaceRoots:[],environments:[],selectedCapabilityRoots:[],ephemeral:true,
        developerInstructions:instructions,dynamicTools:[tool]});
      const id=checkSession(info,profile,this.dir);
      const inventory=await rpc.call('mcpServerStatus/list',{threadId:id,limit:100});
      // Disabled server registrations remain visible in some CLI versions.
      // A missing or partial inventory, or any live capability, is unsafe.
      if(!Array.isArray(inventory?.data)||inventory.nextCursor!=null||inventory.data.some(s=>
        s?.runtimeStatus!=='disabled'||!s.tools||Object.keys(s.tools).length||
        s.serverInfo!=null||s.toolsError!=null||!empty(s.resources)||!empty(s.resourceTemplates)))fail();
      this.policy.check(cwd);
      const input=prepareInput(this.base,cwd,text,attachments,files);
      const current=input[0].text;
      if(prior)input.unshift({type:'text',text:'以下为本会话最近的对话记录，仅供参考。\n'+JSON.stringify(prior.turns)});
      abort.throwIfAborted();
      const member={profile,command:async args=>{
        if(typeof args?.command!=='string'||Object.keys(args).length!==1)fail();
        abort.throwIfAborted();
        this.policy.check(cwd);
        return memberCommand({cwd,command:args.command,signal:abort});
      }};
      const answer=await execute(rpc,{threadId:id,cwd:this.dir,input,member,review,wechat:true,
        onTool,onAnswerReady,onRetry,onCommentary:wechatFeedback?.commentary,signal:abort});
      abort.throwIfAborted();
      return this.#save(cwd,threadId,prior,current,answer.text,attachments.length);
    }finally{
      stop.abort();
      abort.removeEventListener('abort',close);
      try{
        await rpc?.close();
        for(const path of files)try{this.policy.check(cwd);unlinkSync(path)}catch{}
      }finally{
        this.#active.delete(stop);
        finished();
      }
    }
  }
  #save(cwd,threadId,prior,current,text,attached){
    this.policy.check(cwd);
    const key=threadId??randomUUID();
    const turns=[...(prior?.turns??[]),{user:this.safeText(current).slice(0,4000),
      assistant:this.safeText(text.split(/\[\[ALFILE:/i,1)[0].trimEnd()).slice(0,4000)}].slice(-8);
    const row={cwd,id:key,updatedAt:Math.floor(Date.now()/1000),turns,
      title:prior?.title??(attached?'附件对话':this.safeText(current).replace(/\s+/g,' ').slice(0,48))};
    this.rows=[row,...this.rows.filter(x=>x.id!==key)].slice(0,40);
    this.history.write({scope:this.historyScope,rows:this.rows});
    return {threadId:key,text};
  }
  async close(){
    // Let the adapter reap children and remove per-turn state before the
    // worker exits on engine switch, revocation or application shutdown.
    const pending=[...this.#active.values()];
    for(const stop of this.#active.keys())stop.abort();
    await Promise.allSettled(pending);
  }
}
