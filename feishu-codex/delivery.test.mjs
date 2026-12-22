import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {linkSync,mkdirSync,mkdtempSync,realpathSync,renameSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setImmediate as settle} from 'node:timers/promises';
import {Bridge,storeState} from './bridge.mjs';
import {memberPolicy} from './member.mjs';
import {publicPart} from './delivery.mjs';

const uuid=()=>randomUUID().toUpperCase();
const report='资料 清单.txt';
const content='mock order detail';
const proposal=(token,paths)=>'已找到资料。\n'+token+' '+JSON.stringify(paths);

// Use the production router and member identity checks. The model and the
// final private-chat transport are the only simulated participants.
function fixture(t,channel,engine,memberAccess){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'delivery-'))),previousHome=process.env.HOME;
  process.env.HOME=home;
  let bridge;
  t.after(async()=>{
    try{await bridge?.close();await bridge?.job}
    finally{
      if(previousHome===undefined)delete process.env.HOME;else process.env.HOME=previousHome;
      rmSync(home,{recursive:true,force:true});
    }
  });
  const wechat=channel==='wechat',owner=wechat?'owner@im.wechat':'ou_owner',chatId=wechat?owner:'oc_owner';
  const memberID=uuid(),data=join(home,'Library','Application Support','AgentLink','wechat');
  const base=join(data,uuid()),other=join(home,'OtherProject'),docs=join(home,'Documents');
  const cwd=memberAccess?join(data,'members',memberID,'workspace'):join(home,'Project');
  for(const path of [base,cwd,other,docs])mkdirSync(path,{recursive:true,mode:0o700});
  const local=join(cwd,report),external=join(docs,'其他资料.txt'),sibling=join(other,'其他项目.txt');
  for(const path of [local,external,sibling])writeFileSync(path,content);
  const projects=[{name:'当前项目',cwd}];
  if(memberAccess!=='private')projects.push({name:'其他项目',cwd:other});
  const cfg={owner,channel,engine,projects,memberID,memberAccess,botId:'account@im.bot',boundAt:Date.now()-60000};
  const member=memberAccess?memberPolicy(cfg,base,memberID):undefined;
  const messages=[],files=[],events=[],tokens=[],store=storeState(join(base,'state.json'));
  let seq=100,answer,generatedFiles;
  const receipt=value=>{
    const messageId=wechat?String(++seq):'om_msg_'+ ++seq;
    messages.push({messageId,value});
    return {messageId,chatId};
  };
  const transport={
    send:async text=>receipt(text),card:async card=>receipt(card),
    async updateCard(messageId,value){messages.push({messageId,value})},
    async file(...args){
      files.push(args);
      return receipt('sent');
    }
  };
  const agent={
    async run(input){
      const token=input.fileInstructions?.match(/\[\[ALFILE:[a-f0-9]{32}\]\]/)?.[0];
      tokens.push(token);
      return {text:answer(token),threadId:'mock-thread',generatedFiles};
    },async close(){}
  };
  bridge=new Bridge({...cfg,agent,transport,member,store,timeout:1500,log:event=>events.push(event)});
  const route=text=>bridge.route(text,chatId);
  async function request(pathsOrReply,images){
    generatedFiles=images;
    answer=typeof pathsOrReply==='function'?pathsOrReply:token=>proposal(token,pathsOrReply);
    const count=tokens.length;
    await route('把资料发给我');
    await settle();
    assert.equal(tokens.length,count+1);
    assert.ok(tokens.at(-1),'the model receives a single-turn file instruction');
    assert.equal(new Set(tokens).size,tokens.length);
  }
  function beforeUpload(fn){
    const changed=bridge.changed.bind(bridge);
    bridge.changed=()=>{
      if(bridge.uploading){bridge.changed=changed;fn()}
      changed();
    };
  }
  const visible=()=>JSON.stringify([messages,events,store.read()]);
  return {bridge,home,cwd,other,local,external,sibling,route,request,beforeUpload,files,events,tokens,visible};
}

for(const channel of ['feishu','wechat'])for(const engine of ['codex','antigravity']){
  test(channel+' '+engine+' directly delivers compliant files once to the requesting account',async t=>{
    const f=fixture(t,channel,engine);
    f.bridge.autoReview=true;
    await f.request([f.external,f.external,report,f.sibling]);
    const payload={data:Buffer.from(content),name:'其他资料.txt',image:false};
    const localPayload={data:Buffer.from(content),name:report,image:false};
    const siblingPayload={data:Buffer.from(content),name:'其他项目.txt',image:false};
    await f.bridge.job;
    assert.deepEqual(f.files,[
      channel==='wechat'?[payload]:[f.external,payload],
      channel==='wechat'?[localPayload]:[f.local,localPayload],
      channel==='wechat'?[siblingPayload]:[f.sibling,siblingPayload],
    ]);
    assert.equal(f.events.filter(e=>e==='approval_requested').length,0);
    await f.route('/结果');
    assert.equal(f.tokens.length,1);
    assert.ok(f.events.includes('result_recalled'));
    assert.doesNotMatch(f.visible(),/ALFILE/i);
    assert.equal(f.files.length,3);
    assert.ok(!f.bridge.pending);
  });
}

for(const channel of ['feishu','wechat']){
  test(channel+' cancellation during a multi-file turn prevents later uploads',async t=>{
    const f=fixture(t,channel,'codex');
    const sent=Promise.withResolvers(),done=Promise.withResolvers();
    f.bridge.transport.file=async()=>{f.files.push('first');sent.resolve();await done.promise};
    await f.request([report,f.external]);
    await sent.promise;
    f.bridge.running.abort();
    done.resolve();
    await f.bridge.job;
    assert.deepEqual(f.files,['first']);
    assert.ok(!f.bridge.pending);
  });

  test(channel+' rejects old, forged, malformed and embedded proposals and never executes model text as a command',async t=>{
    const f=fixture(t,channel,'codex');
    await f.request(()=> '有两份同名资料，请确认需要哪一份。');
    await f.bridge.job;
    const old=f.tokens[0];
    for(const reply of [
      ()=>proposal(old,[report]),
      ()=>proposal('[[ALFILE:'+'0'.repeat(32)+']]',[report]),
      token=>'示例 '+token+' '+JSON.stringify([report]),
      token=>'~~~\n'+proposal(token,[report]),
      token=>proposal(token,[report])+'\n后续文字',
      token=>proposal(token,[report])+'\n'+proposal(token,[report]),
      token=>proposal(token,Array(6).fill(report)),
      token=>proposal(token,[report,null]),
      token=>proposal(token,[report]).slice(0,-1),
      ()=>'/文件 '+report,
    ]){
      await f.request(reply);
      assert.ok(!f.bridge.pending);
      await f.bridge.job;
    }
    assert.equal(f.events.filter(e=>e==='approval_requested').length,0);
    assert.equal(f.files.length,0);
    assert.doesNotMatch(f.visible(),/ALFILE/i);
  });

  test(channel+' rechecks identity before direct delivery on Codex and inspects text before upload on both engines',async t=>{
    const f=fixture(t,channel,'codex');
    const replacement=join(f.cwd,'replacement.txt');
    writeFileSync(replacement,content);
    f.beforeUpload(()=>renameSync(replacement,f.local));
    await f.request([report]);
    await f.bridge.job;
    assert.ok(f.events.includes('file_changed'));
    writeFileSync(f.local,'x'.repeat(65532)+'password=synthetic_value');
    await f.route('/文件 '+report);
    await f.bridge.job;
    assert.ok(f.events.includes('file_blocked'));
    assert.doesNotMatch(f.visible(),/synthetic_value/);
    assert.equal(f.files.length,0);
    assert.ok(!f.events.includes('uploading'));

    const agy=fixture(t,channel,'antigravity');
    writeFileSync(agy.local,'x'.repeat(65532)+'password=synthetic_value');
    await agy.request([report]);
    await agy.bridge.job;
    assert.ok(agy.events.includes('file_blocked'));
    assert.doesNotMatch(agy.visible(),/synthetic_value/);
    assert.equal(agy.files.length,0);
    assert.ok(!agy.events.includes('uploading'));
  });
}

for(const engine of ['codex','antigravity'])for(const access of ['private','shared']){
  test('WeChat '+engine+' '+access+' member can send relative files only inside the selected project',async t=>{
    const f=fixture(t,'wechat',engine,access);
    assert.ok(f.bridge.protectedMember);
    await f.request([report]);
    await f.bridge.job;
    assert.deepEqual(f.files,[[{name:report,data:Buffer.from(content),image:false}]]);
    symlinkSync(f.external,join(f.cwd,'link.txt'));
    symlinkSync(f.other,join(f.cwd,'folder'),'dir');
    linkSync(f.external,join(f.cwd,'hard.txt'));
    writeFileSync(join(f.cwd,'.hidden.txt'),content);
    for(const path of [f.local,f.sibling,f.external,'~/Documents/其他资料.txt','../workspace/'+report,
      'link.txt','folder/其他项目.txt','hard.txt','.hidden.txt']){
      // An invalid later item must not trigger even the first approval or upload.
      await f.request([report,path]);
      assert.ok(!f.bridge.pending,path);
      await f.bridge.job;
      await f.route('/文件 '+path);
      assert.ok(!f.bridge.pending,path);
      await f.bridge.job;
    }
    assert.equal(f.events.filter(e=>e==='approval_requested').length,0);
    assert.equal(f.files.length,1);
    assert.ok(!f.visible().includes(f.external));
    if(access==='shared'){
      await f.route('/切换 2');
      assert.equal(f.bridge.project.cwd,f.other);
      await f.route('/文件 其他项目.txt');
      await f.bridge.job;
      assert.equal(f.files[1][0].name,'其他项目.txt');
    }
  });
}

test('explicit owner-level Antigravity member directly sends compliant owner files while blocking hidden or sensitive files',async t=>{
  const f=fixture(t,'wechat','antigravity','owner');
  const protectedPath=join(f.home,'Library','test.txt');
  writeFileSync(protectedPath,content);
  writeFileSync(join(f.cwd,'auth.json'),'{}');
  writeFileSync(join(f.cwd,'empty.txt'),'');
  writeFileSync(join(f.cwd,'.hidden.txt'),content);
  symlinkSync(f.external,join(f.cwd,'link.txt'));
  linkSync(f.sibling,join(f.cwd,'hard.txt'));
  for(const path of [protectedPath,'auth.json','empty.txt','.hidden.txt','link.txt','hard.txt']){
    await f.request([path]);
    assert.ok(!f.bridge.pending,path);
    await f.bridge.job;
  }
  assert.ok(!f.events.includes('approval_requested'));
  assert.equal(f.files.length,0);
  await f.request(['~/Documents/其他资料.txt']);
  await f.bridge.job;
  assert.ok(!f.events.includes('approval_requested'));
  assert.deepEqual(f.files,[[{name:'其他资料.txt',data:Buffer.from(content),image:false}]]);
});

test('replacing a member file with a link at upload time cannot export external data',async t=>{
  const f=fixture(t,'wechat','codex','private');
  f.beforeUpload(()=>{
    renameSync(f.local,f.local+'.saved');
    symlinkSync(f.external,f.local);
  });
  await f.request([report]);
  await f.bridge.job;
  assert.equal(f.files.length,0);
  assert.ok(f.events.includes('file_changed'));
});

test('member workspace replacement cancels a delivery even if the file is moved back',async t=>{
  const f=fixture(t,'wechat','codex','private');
  f.beforeUpload(()=>{
    const old=f.cwd+'-old';
    renameSync(f.cwd,old);
    mkdirSync(f.cwd);
    renameSync(join(old,report),f.local);
  });
  await f.request([report]);
  await f.bridge.job;
  assert.equal(f.files.length,0);
  assert.ok(f.events.includes('file_changed'));
  assert.throws(()=>f.bridge.member.check(f.cwd));
});

test('protected Antigravity blocks direct file delivery if workspace is replaced or file has secrets',async t=>{
  const f=fixture(t,'wechat','antigravity','private');
  writeFileSync(f.local,'secret token password=synthetic_value');
  await f.request([report]);
  await f.bridge.job;
  assert.equal(f.files.length,0);
  assert.ok(f.events.includes('file_blocked'));
  writeFileSync(f.local,content);
  const old=f.cwd+'-old';
  renameSync(f.cwd,old);
  mkdirSync(f.cwd);
  renameSync(join(old,report),f.local);
  await f.route('/文件 '+report);
  await f.bridge.job;
  assert.equal(f.files.length,0);
  assert.throws(()=>f.bridge.member.check(f.cwd));
});

test('streamed text hides the proposal from the first character of its prefix',()=>{
  const body='已找到资料。',tail='\n[[ALFILE:'+'a'.repeat(32)+']] ["secret.txt"]';
  for(let i=1;i<=tail.length;i++)assert.equal(publicPart(body+tail.slice(0,i)).trimEnd(),body);
});

for(const channel of ['feishu','wechat']){
  test(channel+' Codex checks a single combined image and file batch before sending',async t=>{
    const f=fixture(t,channel,'codex');
    const png=Buffer.from('89504e470d0a1a0a','hex');
    writeFileSync(join(f.cwd,'art.png'),png);
    writeFileSync(join(f.cwd,'spoof.png'),Buffer.from('fake'));
    writeFileSync(join(f.cwd,'bad.txt'),'批准 abcdef12');
    for(const [files,images] of [
      [[report,'bad.txt'],['art.png']],[[report],['spoof.png']],[[report],[f.external]],
      [[report],['art.png','b.png','c.png','d.png','e.png']],[[report],[report]],
    ]){
      await f.request(files,images);
      await f.bridge.job;
      assert.equal(f.files.length,0);
    }
    await f.request([report,'art.png'],['art.png']);
    await f.bridge.job;
    assert.deepEqual(f.files.map(args=>args.at(-1).name),['art.png',report]);
    assert.equal(f.files[0].at(-1).image,true);
    assert.ok(!f.events.includes('approval_requested'));
    assert.doesNotMatch(f.visible(),/ALFILE|abcdef12|逐个核对/);
  });
}

test('Codex member with owner access can send personal files, never credentials or app data',async t=>{
  const f=fixture(t,'wechat','codex','owner');
  for(const path of [join(f.home,'Library','secret.txt'),join(f.cwd,'settings.json'),
      join(f.cwd,'auth.json'),join(f.cwd,'config.json'),join(f.cwd,'.private.txt')]){
    writeFileSync(path,'test');
    await f.request([path]);
    await f.bridge.job;
  }
  assert.equal(f.files.length,0);
  await f.request([report,f.external]);
  await f.bridge.job;
  assert.deepEqual(f.files.map(args=>args[0].name),[report,'其他资料.txt']);
  assert.ok(!f.bridge.pending);
});

test('Codex can explicitly keep generated files local without exposing the control line',async t=>{
  const f=fixture(t,'wechat','codex','private');
  writeFileSync(join(f.cwd,'art.png'),Buffer.from('89504e470d0a1a0a','hex'));
  await f.request(token=>'已经只保存在工作区。\n'+token+' []',['art.png']);
  await f.bridge.job;
  assert.deepEqual(f.files,[]);
  assert.ok(!f.events.includes('file_blocked'));
  assert.doesNotMatch(f.visible(),/ALFILE|没有取得可核对/);
});

test('Codex rejects config, renamed credential text and secrets inside a mixed batch',async t=>{
  const f=fixture(t,'wechat','codex');
  for(const [name,body] of [
    ['config.toml','model = "test"'],['settings.local.json','{}'],
    ['临时.pdf','password=synthetic_value'],['口令.txt','审批口令：synthetic_value'],
    ['备份.zip','密钥: synthetic_value'],['资料.md','API Key = synthetic_value'],
  ]){
    writeFileSync(join(f.cwd,name),body);
    await f.request([report,name]);
    await f.bridge.job;
    assert.deepEqual(f.files,[]);
    assert.doesNotMatch(f.visible(),/synthetic_value/);
  }
});

const footer=[
  '<oai-mem-citation>','<citation_entries>',
  'MEMORY.md:12-14|note=[private-fixture]',
  '</citation_entries>','<rollout_ids>','00000000-0000-0000-0000-000000000001',
  '</rollout_ids>','</oai-mem-citation>',
].join('\n');
for(const channel of ['feishu','wechat']){
  test(channel+' Codex delivers a ZIP once with a trailing memory footer and recalls only the answer',async t=>{
    const f=fixture(t,channel,'codex');
    // Stored ZIP containing readme.txt with the single word "sample".
    const data=Buffer.from('UEsDBBQAAAAAAAAAIQDDdgvxBgAAAAYAAAAKAAAAcmVhZG1lLnR4dHNhbXBsZVBLAQIUAxQAAAAAAAAAIQDDdgvxBgAAAAYAAAAKAAAAAAAAAAAAAACAAQAAAAByZWFkbWUudHh0UEsFBgAAAAABAAEAOAAAAC4AAAAAAA==','base64');
    const name='AgentLink-trial.zip',path=join(f.cwd,name);
    writeFileSync(path,data);
    await f.request(token=>{
      const reply=proposal(token,[name])+'\n\n'+footer;
      assert.equal(publicPart(reply),'已找到资料。');
      return channel==='wechat'?reply:reply.replaceAll('\n','\r\n');
    });
    await f.bridge.job;
    await f.route('/结果');
    const payload={data,name,image:false};
    assert.deepEqual(f.files,[channel==='wechat'?[payload]:[path,payload]]);
    assert.equal(f.events.filter(e=>e==='file_sent').length,1);
    assert.ok(f.events.includes('result_recalled'));
    assert.ok(!f.events.includes('file_blocked'));
    assert.match(f.visible(),/已找到资料/);
    assert.doesNotMatch(f.visible(),/ALFILE|oai-mem-citation|private-fixture|MEMORY\.md|rollout_ids/i);
  });

  test(channel+' Codex never joins text around citations or accepts extra text, markers or malformed footers',async t=>{
    const f=fixture(t,channel,'codex');
    await f.request(()=> '请先确认文件。');
    await f.bridge.job;
    const stale=proposal(f.tokens[0],[report]);
    const invalid=[
      line=>stale+'\n'+footer,
      line=>line+footer,
      line=>line+'\n附加说明\n'+footer,
      line=>line+'\n'+footer+'\n附加说明',
      line=>line+'\n'+footer.slice(0,-1),
      line=>line+'\n'+footer+'\n'+footer,
      line=>line+'\n'+footer.replace('private-fixture',footer),
      line=>line+'\n'+footer.replace('private-fixture',stale),
      line=>line+'\n'+footer.replace('private-fixture',line),
      line=>line+'\n'+stale+'\n'+footer,
      line=>footer+'\n'+line,
      line=>'<oai-mem-citation>\n'+line+'\n</oai-mem-citation>',
      line=>'<oai-mem-citation>\nprivate-fixture\n'+line,
      line=>line.slice(0,-1)+'\n'+footer+'\n]',
      line=>'  ~~~\n'+line+'\n'+footer,
      line=>line+'\n<oai-mem-citation>'+('a'.repeat(65536))+'</oai-mem-citation>',
    ];
    for(const compose of invalid){
      await f.request(token=>compose(proposal(token,[report])));
      await f.bridge.job;
    }
    assert.deepEqual(f.files,[]);
    assert.equal(f.events.filter(e=>e==='file_blocked').length,invalid.length);
    assert.doesNotMatch(f.visible(),/ALFILE|oai-mem-citation|private-fixture|MEMORY\.md|rollout_ids/i);
  });
}

test('a Codex footer cannot bypass protected WeChat member checks or local-only image delivery',async t=>{
  const f=fixture(t,'wechat','codex','private');
  symlinkSync(f.external,join(f.cwd,'alias.txt'));
  linkSync(f.external,join(f.cwd,'hard.txt'));
  writeFileSync(join(f.cwd,'auth.json'),'{}');
  writeFileSync(join(f.cwd,'test.log'),'password=synthetic_value');
  for(const paths of [[f.external],['../other.txt'],['alias.txt'],['hard.txt'],['auth.json'],['test.log'],Array(6).fill(report)]){
    await f.request(token=>proposal(token,paths)+'\n'+footer);
    await f.bridge.job;
    assert.deepEqual(f.files,[]);
  }
  writeFileSync(join(f.cwd,'art.png'),Buffer.from('89504e470d0a1a0a','hex'));
  await f.request(token=>proposal(token,[])+'\n'+footer,['art.png']);
  await f.bridge.job;
  assert.deepEqual(f.files,[]);
  assert.match(f.visible(),/已找到资料/);
  await f.request(token=>proposal(token,[report])+'\n'+footer);
  await f.bridge.job;
  assert.deepEqual(f.files,[[{name:report,data:Buffer.from(content),image:false}]]);
  assert.doesNotMatch(f.visible(),/ALFILE|private-fixture|synthetic_value|其他资料/);
});
