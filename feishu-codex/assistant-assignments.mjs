import {createHash, randomUUID} from 'node:crypto';
import {lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync} from 'node:fs';
import {join, basename, dirname} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {parseAssignment} from './assistant-intent.mjs';

const hash=(...args)=>createHash('sha256').update(JSON.stringify(args)).digest('hex');
const uuid=s=>typeof s==='string'&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(s);
const bad=()=>{throw Error('invalid_assistant_routing')};
const active=p=>p?.engine==='codex'&&p.assistantMode===true&&p.enabled===true&&p.expired===false&&
  Number.isSafeInteger(p.assistantModeAt)&&p.assistantModeAt>0&&p.assistantModeAt<=Date.now()+30000&&
  uuid(p.key)&&Array.isArray(p.projects);
// Only pre-policy profiles that explicitly opted into the former assistant
// mode inherit background work. A missing or malformed new grant is passive.
export function assistantPolicy(p){
  const valid=t=>Number.isSafeInteger(t)&&t>0&&t<=Date.now()+30000;
  const enabled=p?.assistantMode===true&&valid(p.assistantModeAt);
  const legacy=enabled&&p.assistantFollow===undefined&&p.assistantFollowAt===undefined&&
    p.assistantAutoReply===undefined;
  const followSince=legacy?p.assistantModeAt:enabled&&p.assistantFollow===true&&
    valid(p.assistantFollowAt)&&p.assistantFollowAt>=p.assistantModeAt?p.assistantFollowAt:0;
  return {followSince,mayAutoReply:!!followSince&&(legacy||p.assistantAutoReply===true)};
}

const profileID=p=>hash(p.key,p.memberID??null,p.assistantModeAt);
const projectID=(cwd,key)=>hash(cwd,key);
const threadID=(project,id)=>hash(project,id);
const disabled='分工未启用。请在 Mac 上核对主微信和本人微信的 Codex 私人助理设置。';
const changed='助理、项目或会话已变化，未调整分工。请发 /分工 或 /助理 会话 重新核对。';
const busy='分工正在更新，请稍后再试。';
function directory(path,create=false){
  if(create)mkdirSync(path,{recursive:true,mode:0o700});
  const st=lstatSync(path);
  if(!st.isDirectory()||st.uid!==process.getuid()||(st.mode&0o022)||realpathSync(path)!==path)bad();
  return path;
}
// Only the app's non-secret profile settings; never read a credential, cursor or transcript.
function profile(dir){
  const file=join(directory(dir),'settings.json');
  const st=lstatSync(file,{throwIfNoEntry:false});
  if(!st)return;
  if(!st.isFile()||st.uid!==process.getuid()||st.nlink!==1||st.size>8*1024*1024||(st.mode&0o022))bad();
  return JSON.parse(readFileSync(file,'utf8'));
}
function sameRoot(cwd,key){
  try{
    const s=lstatSync(cwd,{bigint:true});
    return s.isDirectory()&&realpathSync(cwd)===cwd&&key===s.dev+':'+s.ino;
  }catch{return false}
}
function until(duration,now){
  if(duration==='hour')return now+3600000;
  if(duration==='today'){const d=new Date(now);d.setHours(24,0,0,0);return d.valueOf()}
}
function expiry(t){
  if(!t)return '';
  const d=new Date(t),pad=n=>String(n).padStart(2,'0');
  return '（至'+(d.getMonth()+1)+'月'+d.getDate()+'日 '+pad(d.getHours())+':'+pad(d.getMinutes())+'）';
}
const turnKey=row=>hash(row.cwd,row.id,row.lastTurnId);

export function personalMember(cfg,binding,base){
  return binding.engine==='codex'&&binding.member?.access==='owner'&&cfg.personalCodex===true&&
    cfg.memberAccess==='owner'&&uuid(cfg.memberID)&&uuid(cfg.assistantProfileKey)&&uuid(cfg.personalPrimaryKey)&&
    cfg.personalPrimaryKey!==cfg.assistantProfileKey&&basename(base)===cfg.assistantProfileKey&&
    typeof cfg.assistantName==='string'&&!!cfg.assistantName.trim();
}

// One journal per primary binding. The process-wide directory lock protects only short synchronous
// transactions. Neither a model call nor a user confirmation is ever awaited with this lock held.
export class Assignments {
  constructor({cfg,base,acquire,storeState,now=Date.now}){
    const {assistantProfileKey:key,personalPrimaryKey,memberID,assistantModeAt}=cfg;
    if(!uuid(key)||basename(base)!==key||basename(dirname(base))!=='wechat')bad();
    this.home=directory(dirname(base));
    this.primaryKey=memberID?personalPrimaryKey:key;
    this.self=profileID({key,memberID,assistantModeAt});
    this.secondary=!!memberID;
    this.acquire=acquire;
    this.now=now;
    if(!uuid(this.primaryKey))bad();
    const shared=directory(join(this.home,'assistant-routing'),true);
    this.dir=directory(join(shared,hash(this.primaryKey)),true);
    this.scanDir=directory(join(this.dir,'scan'),true);
    this.store=storeState(join(this.dir,'assignments.json'));
    this.index=storeState(join(this.scanDir,'index.json'));
  }
  view(roots){
    const main=profile(this.home);
    if(!active(main)||main.key!==this.primaryKey||main.memberID||main.memberAccess)return;
    const primary=profileID(main),peers=[{id:primary,name:'主微信',config:main}];
    const members=join(this.home,'members');
    if(lstatSync(members,{throwIfNoEntry:false})){
      for(const id of readdirSync(directory(members)).filter(uuid)){
        if(lstatSync(join(this.home,'wechat.member.paused.'+id),{throwIfNoEntry:false}))continue;
        let p;
        try{p=profile(join(members,id))}catch{continue}
        if(!active(p)||p.assistantModeAt<main.assistantModeAt||p.memberID!==id||p.memberAccess!=='owner'||p.personalCodex!==true||
           p.projects[0]?.cwd!==join(members,id,'workspace')||p.personalPrimaryKey!==this.primaryKey||p.key===main.key||typeof p.memberName!=='string'||
           !p.memberName.trim()||p.memberName.length>128||/[\x00-\x1f\x7f]/.test(p.memberName))continue;
        peers.push({id:profileID(p),name:p.memberName,config:p});
      }
    }
    if(!peers.some(p=>p.id===this.self))return;
    const projects=[],byPath=new Map(),byID=new Map();
    for(const {cwd,name} of main.projects){
      const key=roots.get(cwd)?.key;
      if(!key||cwd===members||cwd.startsWith(members+'/')||byPath.has(cwd)||!sameRoot(cwd,key))continue;
      const allowed=new Set(peers.filter(p=>p.config.projects.some(x=>x?.cwd===cwd)).map(p=>p.id));
      if(!allowed.has(this.self))continue;
      const item={id:projectID(cwd,key),cwd,name:roots.get(cwd).name,allowed};
      projects.push(item);byPath.set(cwd,item);byID.set(item.id,item);
    }
    const data=this.store.read({version:1,revision:0,projects:{},threads:{},pending:{},imports:{}});
    if(data.version!==1||!Number.isSafeInteger(data.revision)||!['projects','threads','pending','imports'].every(k=>
      data[k]&&typeof data[k]==='object'&&!Array.isArray(data[k])))bad();
    const clock=this.now();
    const valid=(p,rule)=>p?.allowed.has(rule?.owner)&&(!rule.until||rule.until>clock);
    const select=(p,thread)=>{
      const project=data.projects[p.id];
      // Temporary delegation wins. Removing it restores the permanent thread/project owner.
      return [thread?.temp,project?.temp,thread?.base,project?.base].find(x=>valid(p,x))??{owner:primary};
    };
    const route=(p,id)=>p&&select(p,id&&data.threads[threadID(p.id,id)]);
    const owner=row=>route(byPath.get(row.cwd),row.id);
    const owns=row=>owner(row)?.owner===this.self;
    const signature=hash(primary,peers.map(p=>p.id),projects.map(p=>[p.id,p.name,...p.allowed]));

    // Assignment and on-demand access outlive background opt-in. A passive
    // project is listed only if an individual thread was explicitly given
    // to an active peer. Never cache even locators of its other threads.
    const policies=new Map(peers.map(p=>[p.id,assistantPolicy(p.config)]));
    const {followSince,mayAutoReply}=policies.get(this.self);
    // No need to walk individual overrides during ordinary foreground use.
    let scope;
    const plan=()=>{
      if(scope)return scope;
      const scanning=new Set(),actors=new Set(),owners=[];
      let after=0;
      const include=(p,rule,key)=>{
        // Temporary rules can expire without changing the journal revision.
        owners.push([key,rule.owner]);
        const since=policies.get(rule.owner)?.followSince;
        if(!since)return;
        scanning.add(p.cwd);
        actors.add(rule.owner);
        if(!after||after>since)after=since;
      };
      for(const p of projects)include(p,route(p),p.id);
      for(const [key,thread] of Object.entries(data.threads)){
        const p=byID.get(thread.project);
        if(p)include(p,select(p,thread),key);
      }
      scope={after,scanning,hasWork:actors.has(this.self),tag:hash(signature,data.revision,[...policies],owners)};
      return scope;
    };
    const scannable=row=>{
      const since=policies.get(owner(row)?.owner)?.followSince;
      return !!since&&Number.isSafeInteger(row.updatedAt)&&row.updatedAt*1000>since;
    };
    const canFollow=row=>!!followSince&&row.updatedAt*1000>followSince&&owns(row);
    return {primary,peers,projects,byPath,byID,signature,data,clock,route,owner,owns,
      followSince,mayAutoReply,canFollow,scannable,get hasWork(){return plan().hasWork},
      get scanAfter(){return plan().after},scanProject:cwd=>plan().scanning.has(cwd),
      get scanTag(){return plan().tag},refresh:()=>this.view(roots)};
  }
  update(roots,fn){
    const release=this.acquire(this.dir);
    if(!release)throw Error('routing_busy');
    try{
      const v=this.view(roots);
      if(!v)throw Error('routing_revoked');
      const result=fn(v);
      if(result!==false)this.store.write(v.data);
      return result;
    }finally{release()}
  }

  // Two workers can finish different projects in the same millisecond. A
  // busy journal means no write began, so only retry the local pending
  // record, never a model call, a delivery or a decision from the user.
  async recordNotice(a,row,signal){
    for(const ms of [1,2,4,8]){
      try{return a.pending(row)}
      catch(error){
        if(error.message!=='routing_busy')throw error;
        await delay(ms,undefined,{signal});
      }
    }
    return a.pending(row);
  }

  // Background scans share a short-lived ID/timestamp index. No titles or message text on disk.
  async scan(view,load,signal){
    if(!view.hasWork)return [];
    const {scanTag:tag}=view;
    const loadIndex=async()=>{
      const rows=await load();
      // A switch or reassignment may have happened during the CLI call.
      if(view.refresh()?.scanTag!==tag)return;
      return rows.filter(view.scannable).map(({id,cwd,status,updatedAt})=>({id,cwd,status,updatedAt}));
    };
    if(view.peers.length===1)return await loadIndex()??[];
    const cached=()=>{
      const index=this.index.read(),now=this.now();
      if(index?.tag===tag&&now>=index.at&&now-index.at<40000&&Array.isArray(index.rows))
        return index.rows.filter(view.scannable);
    };
    // Separate workers often poll at the same time. Let the peer publish its
    // index during this check instead of silently skipping an entire cycle.
    let release;
    for(const ms of [0,25,50,100,200,400,800,1000,1000]){
      if(ms){
        await delay(ms,undefined,{signal});
        if(view.refresh()?.scanTag!==tag)return [];
      }
      signal?.throwIfAborted();
      const hit=cached();
      if(hit)return hit;
      release=this.acquire(this.scanDir);
      if(release)break;
    }
    if(!release)return [];
    try{
      // A worker may have finished just before the lock became available.
      const hit=cached();
      if(hit)return hit;
      const rows=await loadIndex();
      if(!rows)return [];
      this.index.write({tag,at:this.now(),rows});
      return rows;
    }finally{release()}
  }

  // Share only locators of decisions, never the question. The new owner revalidates the latest
  // turn in Codex. Binding-specific references become unusable on the former phone.
  hasPending(){
    const data=this.store.read();
    if(data==null)return false;
    if(data.version!==1||!data.pending||typeof data.pending!=='object'||Array.isArray(data.pending))bad();
    return Object.keys(data.pending).length>0;
  }
  sync(a){
    let v=this.view(a.roots);
    if(!v)return;
    // Only a pre-assignment inbox needs importing. Both workers normally
    // start together, so a fresh binding must not contend for a write to
    // the shared journal just to record that there was nothing to import.
    if(!a.state.usesAssignments&&a.state.pending.length&&!v.data.imports[a.state.binding]){
      this.update(a.roots,fresh=>{
        if(fresh.data.imports[a.state.binding])return false;
        for(const row of a.state.pending){
          const p=fresh.byPath.get(row.cwd);
          if(!p||!fresh.owns(row))continue;
          const key=turnKey(row);
          fresh.data.pending[key]??={project:p.id,id:row.id,lastTurnId:row.lastTurnId,
            notified:this.self,...(row.retryAt?{retryAt:row.retryAt}:{})};
        }
        fresh.data.imports[a.state.binding]=true;
      });
      v=this.view(a.roots);
      if(!v)return;
    }
    const pending=[];
    for(const [key,item] of Object.entries(v.data.pending)){
      const p=v.byID.get(item.project);
      if(!p)continue;
      const row={cwd:p.cwd,id:item.id,lastTurnId:item.lastTurnId};
      if(key!==turnKey(row)||!v.owns(row))continue;
      const route=v.owner(row);
      // Old or undated decisions remain visible in /待办 but must not
      // trigger a read, notification or retry after a new opt-in.
      const follow=!!v.followSince&&Number.isSafeInteger(item.completedAt)&&item.completedAt*1000>v.followSince;
      const action=!follow?{}:item.notified!==this.self?{handoff:true}:item.retryAt?{retryAt:item.retryAt}:{};
      pending.push({...row,ref:hash(a.state.binding,key,...(route.nonce?[route.nonce]:[])).slice(0,8),...action});
    }
    if(!a.state.usesAssignments||JSON.stringify(pending)!==JSON.stringify(a.state.pending)){
      a.state.usesAssignments=true;
      a.state.pending=pending;a.save();
    }
    return v;
  }
  record(a,row,retryAt){
    return this.update(a.roots,v=>{
      const key=turnKey(row),rule=v.owner(row);
      if(!rule)return false;
      v.data.imports[a.state.binding]=true;
      v.data.pending[key]={project:v.byPath.get(row.cwd).id,id:row.id,lastTurnId:row.lastTurnId,
        completedAt:row.completedAt,notified:this.self,...(retryAt?{retryAt}:{})};
      if(!v.owns(row))return null; // A concurrent transfer will pick up this pending decision.
      return hash(a.state.binding,key,...(rule.nonce?[rule.nonce]:[])).slice(0,8);
    });
  }
  forget(a,item){
    this.update(a.roots,v=>{
      if(!v.owns(item))return false;
      const k=turnKey(item);
      if(!v.data.pending[k])return false;
      delete v.data.pending[k];
    });
  }
  describe(v,owner){
    const label=id=>v.peers.find(p=>p.id===id)?.name;
    const lines=['Codex 分工 · 当前是'+label(this.self)];
    for(const peer of v.peers){
      if(owner&&peer.id!==owner)continue;
      const names=v.projects.filter(p=>v.route(p).owner===peer.id).map(p=>p.name+expiry(v.route(p).until));
      const {followSince,mayAutoReply}=assistantPolicy(peer.config);
      const mode=!followSince?'按需查询':mayAutoReply?'主动跟进和普通代答':'主动跟进，决定由你回复';
      lines.push(peer.name+'（'+names.length+'）'+mode+'\n'+(names.join('、')||'暂未分配项目'));
    }
    const items=Object.values(v.data.threads).filter(r=>v.byID.has(r.project)&&
      [r.temp,r.base].some(x=>v.byID.get(r.project).allowed.has(x?.owner)&&(!x.until||x.until>v.clock)));
    if(items.length)lines.push('单独委派的会话 '+items.length+' 个，请在负责的微信发 /助理 会话 查看编号。');
    lines.push(v.peers.length===1?'可在 Mac 上为自己的第二个微信开启 Codex 私人助理。':
      '例「以后 '+(v.projects[0]?.name??'项目名')+' 交给'+v.peers[1].name+'负责」或 /委派 会话编号 给 助理名。');
    lines.push('分工不会开启主动跟进，也不会改变账号权限或当前工作区。');
    return lines.join('\n');
  }
  async request(a,input,ctx,v){
    // A recognized assistant request must never fall through to the current
    // workspace when a binding or a member grant disappears.
    if(!v)return (ctx.intent||/^\/(?:助理|待办|回复|忽略|分工|分配|委派|收回)(?:\s|$)/u.test(input))?disabled:null;
    const offers=[...a.offers].filter(([,r])=>r.until>this.now()).map(([ref,r])=>({ref,title:r.title}));
    const intent=parseAssignment(input,{peers:v.peers,projects:v.projects,self:this.self,offers});
    if(!intent)return null;
    if(intent.action==='error')return intent.text;
    if(intent.action==='show')return this.describe(v,intent.owner);
    const {owner,duration}=intent;
    const offered=intent.action==='thread'?a.offers.get(intent.ref):null;
    if(intent.action==='thread'){
      if(!offered||!v.owns(offered))return changed;
      ctx.stage='read';
      const target=await a.read(offered,ctx.signal);
      if(!target||target.updatedAt!==offered.updatedAt)return changed;
    }
    ctx.stage='transfer';
    const targets=offered?[v.byPath.get(offered.cwd)]:intent.action==='cover'?
      v.projects.filter(p=>v.route(p).owner===intent.from):intent.projects.map(id=>v.byID.get(id));
    if(!targets.length)return '没有需要接管的项目。';
    if(targets.some(p=>!p||(owner&&!p.allowed.has(owner))))return '目标助理没有这个工作区的权限，未更改分工。';
    const names=offered?a.label(offered):targets.map(p=>p.name).join('、');
    const label=v.peers.find(p=>p.id===owner)?.name;
    const end=until(duration,v.clock);
    const plan=names+' → '+(label??'按项目跟进')+expiry(end);
    if(targets.length>1&&(!ctx.confirm||!await ctx.confirm('批量分工\n'+plan+'\n只调整助理跟进，不变更文件权限。','assignment')))
      return '已取消，分工未改变。';
    ctx.signal.throwIfAborted();
    try{
      const count=this.update(a.roots,fresh=>{
        if(fresh.signature!==v.signature||fresh.data.revision!==v.data.revision||
           (offered&&(!fresh.owns(offered)||offered.until<=fresh.clock))||
           (end&&end<=fresh.clock))return false;
        const data=fresh.data;
        for(const p of targets){
          const map=offered?data.threads:data.projects;
          const key=offered?threadID(p.id,offered.id):p.id;
          if(!owner){delete map[key];continue}
          const rule={owner,nonce:randomUUID(),...(end?{until:end}:{})};
          map[key]={project:p.id,...(end?{base:map[key]?.base,temp:rule}:{base:rule})};
        }
        data.revision++;
        return Object.entries(data.pending).filter(([key,item])=>{
          const p=fresh.byID.get(item.project);
          return p&&fresh.route(p,item.id).owner!==v.route(p,item.id).owner;
        }).length;
      });
      if(count===false)return changed;
      a.buffer=[];this.sync(a);
      return '分工已更新\n'+plan+(count?'\n同步 '+count+' 项待办，请在接手微信发 /待办。':'')+
        '\n已开始的任务和审批留在原微信。';
    }catch(e){
      if(e.message==='routing_busy')return busy;
      if(e.message==='routing_revoked')return disabled;
      throw e;
    }
  }
}
