import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {mkdirSync,mkdtempSync,realpathSync,renameSync,rmSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {bindAgent} from './main.mjs';
import {Bridge,storeState} from './bridge.mjs';
import {memberPolicy} from './member.mjs';

const key=()=>randomUUID().toUpperCase();
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const engines=['codex','antigravity'];
const history=(base,engine)=>storeState(join(base,engine==='codex'?'member-history.json':'member-antigravity-history.json'));

// Build the old format independently of the app's migration code. Both
// engines have a selected session before the single directory rename.
function fixture(t,memberAccess='shared',destination='AgentLink'){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'agentlink-move-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const support=join(root,'Library','Application Support');
  const old=join(support,'FeishuCodex'),next=join(support,destination),memberID=key(),binding=key();
  const baseFor=dir=>join(dir,'wechat',binding);
  const personal=dir=>join(dir,'wechat','members',memberID,'workspace');
  const from=personal(old),to=personal(next),base=baseFor(next),other=join(root,'FeishuCodex','unrelated');
  for(const path of [baseFor(old),from,other])mkdirSync(path,{recursive:true,mode:0o700});
  const shared=memberAccess==='private'?[]:[{name:'shared',cwd:other}];
  const now=Date.now();
  const cfg={memberID,memberAccess,memberAccessAt:now-30000,boundAt:now-60000,owner:'mock@im.wechat',
    botId:'mock@im.bot',bin:join(root,'never-run'),engine:'codex',projects:[{name:'personal',cwd:from},...shared]};
  const roots=cfg.projects.map(({cwd})=>{
    const st=statSync(cwd,{bigint:true});
    return [cwd,st.dev+':'+st.ino];
  });
  const scope=hash([memberID,memberAccess,cfg.memberAccessAt,roots,cfg.owner,cfg.botId,cfg.boundAt]);
  assert.equal(memberPolicy(cfg,baseFor(old),memberID).scope,scope);
  const state={current:from,idx:0,seen:['sent'],scope,threads:{},channelThreads:{wechat:{}},
    agentLinkGroups:{unrelated:{[from]:['unrelated']}},note:from};
  const rows={},groups=memberAccess==='owner'?['WechatCodex','WechatAntigravity']:['微信成员会话','微信成员会话 · Antigravity'];
  for(const [idx,engine] of engines.entries()){
    const group=groups[idx];
    state.channelThreads.wechat[engine]={[from]:engine};
    state.agentLinkGroups[group]={[from]:[engine,'previous-'+engine]};
    if(shared.length){
      state.channelThreads.wechat[engine][other]='other-'+engine;
      state.agentLinkGroups[group][other]=['other-'+engine];
    }
    if(memberAccess==='owner')continue;
    rows[engine]=[{id:engine,cwd:from,title:from,updatedAt:1,turns:[{user:from,assistant:'see '+from}]},
      {id:'sub',cwd:join(from,'subdirectory'),title:'untouched'},
      ...shared.map(({cwd})=>({id:'other-'+engine,cwd,title:from}))];
    history(baseFor(old),engine).write({scope:idx?hash([scope,engine]):scope,rows:rows[engine]});
  }
  storeState(join(baseFor(old),'state.json')).write(state);
  renameSync(old,next);
  cfg.projects[0].cwd=to;
  const policy=(patch={})=>memberPolicy({...cfg,...patch},base,memberID);
  const store=storeState(join(base,'state.json'));
  const open=async engine=>{
    const options={...cfg,engine,memberEngineAt:Date.now()-1000};
    const binding=await bindAgent(options,'wechat',base,memberID);
    return new Bridge({...options,...binding,store,channel:'wechat',transport:{}});
  };
  return {base,from,to,other,cfg,scope,policy,store,open,groups,rows};
}

for(const access of ['private','shared','owner'])test(access+' keeps both engines and relocates only exact workspace keys',async t=>{
  const {base,from,to,other,scope,policy,store,open,groups,rows}=fixture(t,access);
  assert.equal(policy().scope,scope);
  policy().check(to);
  assert.throws(()=>policy().check(from));
  for(const engine of ['antigravity','codex','antigravity']){
    const bridge=await open(engine);
    try{
      assert.equal(bridge.id,engine);
      const saved=store.read();
      assert.equal(saved.current,to);
      assert.equal(saved.projectReset,undefined);
      assert.equal(saved.note,from);
      assert.deepEqual(saved.seen,['sent']);
      assert.deepEqual(saved.agentLinkGroups.unrelated,{[from]:['unrelated']});
      for(const [idx,name] of engines.entries()){
        const ids=saved.channelThreads.wechat[name],group=saved.agentLinkGroups[groups[idx]];
        assert.equal(ids[to],name);
        assert.equal(ids[from],undefined);
        assert.deepEqual(group[to],[name,'previous-'+name]);
        assert.equal(group[from],undefined);
        if(access!=='private'){
          assert.equal(ids[other],'other-'+name);
          assert.deepEqual(group[other],['other-'+name]);
        }
      }
      if(access!=='owner'){
        const [first,...rest]=rows[engine];
        assert.deepEqual(history(base,engine).read().rows,[{...first,cwd:to},...rest]);
        assert.deepEqual((await bridge.agent.list(to)).map(row=>row.id),[engine]);
        await assert.rejects(bridge.agent.list(from));
      }
    }finally{await bridge.close()}
  }
});

test('identity, grants, other paths and device/inode checks survive relocation, and no old directory is granted',async t=>{
  const {from,to,other,scope,policy,cfg}=fixture(t);
  mkdirSync(from,{recursive:true});
  const before=policy();
  assert.throws(()=>before.check(from));
  assert.throws(()=>policy({projects:[...cfg.projects,{cwd:from}]}));
  for(const change of [{owner:'different@im.wechat'},{botId:'different@im.bot'},{boundAt:cfg.boundAt+1},
      {memberAccessAt:cfg.memberAccessAt+1},{memberAccess:'owner'},{projects:[cfg.projects[0]]}])
    assert.notEqual(policy(change).scope,scope);
  renameSync(other,other+'-moved');
  assert.notEqual(policy({projects:[cfg.projects[0],{cwd:other+'-moved'}]}).scope,scope);
  mkdirSync(other);
  assert.throws(()=>before.check(other));
  assert.notEqual(policy().scope,scope);
  renameSync(to,to+'-saved');mkdirSync(to);
  assert.throws(()=>before.check(to));
});

for(const target of ['replaced','other-name'])test(target+' cannot import the previous member state or histories',async t=>{
  const {base,to,scope,policy,store,open}=fixture(t,'private',target==='replaced'?'AgentLink':'AgentLink-copy');
  if(target==='replaced'){renameSync(to,to+'-old');mkdirSync(to)}
  assert.notEqual(policy().scope,scope);
  for(const engine of engines){
    const bridge=await open(engine);
    try{
      assert.equal(bridge.id,undefined);
      assert.equal(store.read().agentLinkGroups,undefined);
      assert.deepEqual(store.read().seen,['sent']);
      assert.deepEqual(history(base,engine).read().rows,[]);
    }finally{await bridge.close()}
  }
});

test('a selected shared project stays selected and a missing membership link is never inferred',async t=>{
  const {other,store,open,to,from,groups}=fixture(t);
  const old=store.read();
  old.current=other;
  delete old.agentLinkGroups[groups[0]][from];
  store.write(old);
  const bridge=await open('codex');
  try{
    assert.equal(bridge.project.cwd,other);
    assert.equal(bridge.id,'other-codex');
    assert.equal(store.read().channelThreads.wechat.codex[to],undefined);
  }finally{await bridge.close()}
});
