import { readFileSync, appendFileSync, statSync, lstatSync, renameSync, existsSync,
  openSync, closeSync, fstatSync, constants,
  realpathSync, unlinkSync, mkdirSync, readdirSync, rmdirSync, writeFileSync, mkdtempSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Codex } from './codex.mjs';
import { agentErrors, assistantFailures, Bridge, markLinkedAntigravity, storeState, safeText } from './bridge.mjs';
import { Lark } from './lark.mjs';

// A route is fixed for the lifetime of its listener. Never silently send a
// message to a different provider when the selected agent is unavailable.
export async function bindAgent(cfg, channel, base, expected=process.env.AGENTLINK_MEMBER_ID) {
  if (!['feishu','wechat'].includes(channel)) throw Error('unsupported_channel');
  const engine = channel === 'wechat' ? cfg.engine :
    Object.hasOwn(cfg, 'bindings') ? cfg.bindings?.[channel] : 'codex';
  if (engine !== 'codex' && engine !== 'antigravity') throw Error('invalid_binding');
  const bin = channel === 'wechat' ? cfg.bin : engine === 'codex' ? cfg.codex : cfg.agy;
  if (typeof bin !== 'string' || !isAbsolute(bin) || /[\0\r\n]/.test(bin)) throw Error('invalid_agent_path');
  let member;
  if(channel==='wechat'&&(expected!==undefined || ['memberID','memberAccess','memberAccessAt','memberEngineAt'].some(k=>k in cfg))){
    const {MemberAgent,memberPolicy}=await import('./member.mjs');
    member=memberPolicy(cfg,base,expected);
    if(member.access!=='owner'){
      const file=engine==='codex'?'member-history.json':'member-antigravity-history.json';
      return {engine,member,agent:new MemberAgent({bin,base,policy:member,safeText,history:storeState(resolve(base,file))})};
    }
  }
  const Adapter = engine === 'codex' ? Codex : (await import('./antigravity.mjs')).Antigravity;
  return { engine, ...(member?{member}:{}), agent: new Adapter({ bin, channel }) };
}

// Publish a non-empty directory by rename. A process which dies before the
// rename leaves no lock, and a replacement cannot overwrite a live holder.
// Only remove the exact, random marker observed on the dead owner.
export function workspaceLocks(root) {
  if (!isAbsolute(root)) throw Error('invalid_lock_dir');
  mkdirSync(root, {recursive:true, mode:0o700});
  const info = lstatSync(root);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o022))
    throw Error('invalid_lock_dir');
  function remove(dir, marker) {
    try { unlinkSync(resolve(dir, marker)); }
    catch (err) { if (err.code !== 'ENOENT') throw err; }
    try { rmdirSync(dir); }
    catch (err) { if (!['ENOTEMPTY','EEXIST','ENOENT'].includes(err.code)) throw err; }
  }
  return cwd => {
    const st = statSync(cwd, {bigint:true});
    if (!st.isDirectory()) throw Error('invalid_project');
    const key = createHash('sha256').update(String(st.dev)+':'+st.ino).digest('hex');
    const target = resolve(root, key);
    const staging = mkdtempSync(resolve(root, '.next-'));
    const marker = process.pid+'-'+randomBytes(16).toString('hex');
    let acquired = false;
    try {
      writeFileSync(resolve(staging, marker),'',{flag:'wx',mode:0o600});
      for (let attempt=0; attempt<3; attempt++) {
        try {
          renameSync(staging, target);
          acquired = true;
          return () => remove(target, marker);
        } catch (err) {
          if (!['ENOTEMPTY','EEXIST'].includes(err.code)) throw err;
        }
        let names;
        try {
          const held = lstatSync(target);
          if (!held.isDirectory() || held.uid !== process.getuid()) throw Error('invalid_lock');
          names = readdirSync(target);
        } catch (err) { if (err.code==='ENOENT') continue; throw err; }
        if (!names.length) continue; // released between rename and inspection
        const match = names.length===1 && /^([1-9]\d{0,9})-[a-f0-9]{32}$/.exec(names[0]);
        if (!match) throw Error('invalid_lock');
        try { process.kill(Number(match[1]),0); return null; }
        catch (err) { if (err.code!=='ESRCH') return null; }
        remove(target,names[0]);
      }
      return null;
    } finally { if (!acquired) remove(staging,marker); }
  };
}

const ERRORS = new Set([
  'lark_identity_mismatch', 'lark_ws_locked', 'lark_ws_timeout', 'lark_ws_spawn_error',
  'lark_ws_io_error', 'lark_ws_disconnected', 'lark_ws_closed', 'lark_receive_error',
  'lark_disconnect_error', 'promise_error', 'unexpected_error', 'startup_error',
  ...Object.keys(assistantFailures),'assistant-delivery-failed',
  'writer_busy', 'turn_error', 'route_error', 'send_error', 'file_error',
  'card_failed','card_update_failed','wechat_expired','wechat_error',
]);
// A new binding opts in once. Claim before submission so reconnects and
// uncertain responses cannot generate duplicate DMs. Existing users opt out.
export async function welcomeFeishu({base,cfg,transport,bridge,log}) {
  const id=cfg.welcomeID;
  if(typeof id!=='string'||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id))return;
  try {
    writeFileSync(resolve(base,'.welcome-'+id.toLowerCase()),'',{flag:'wx',mode:0o600});
  } catch(error) {
    if(error.code!=='EEXIST')log('welcome_unavailable');
    return;
  }
  try {
    await transport.send(bridge.welcomeText());
    log('welcome_submitted');
  } catch { log('welcome_unavailable'); }
}

// Engine switch confirmation is claimed once per switch UUID before sending.
export async function notifyFeishuSwitch({base,cfg,transport,bridge,log}) {
  const id=cfg.engineNoticeID;
  if(typeof id!=='string'||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id))return;
  try {
    writeFileSync(resolve(base,'.switch-'+id.toLowerCase()),'',{flag:'wx',mode:0o600});
  } catch(error) {
    if(error.code!=='EEXIST')log('engine_switch_notice_unavailable');
    return;
  }
  try {
    await transport.send(bridge.engineSwitchedText());
    log('engine_switched_notified');
  } catch { log('engine_switch_notice_unavailable'); }
}

const EVENTS = new Set([
  'assistant-replied','assistant-pending','assistant-stale',
  ...ERRORS, ...agentErrors, 'welcome_submitted', 'welcome_unavailable',
  'welcome_deferred', 'welcome_resubmitted',
  'engine_switched_notified', 'engine_switch_notice_unavailable', 'starting', 'ready', 'stopping', 'restart_requested', 'lark_ws_connected',
  'approval_requested', 'approval_granted', 'approval_denied', 'stop_requested',
  'owner_message', 'reply_sent', 'project_changed', 'project_reset', 'thread_selected',
  'thread_new', 'thread_forked', 'manual_fork', 'section_failed', 'turn_start', 'turn_completed', 'turn_cancelled', 'result_delivered',
  'codex_retry','result_recalled',
  'feedback_sent','feedback_filtered','feedback_unavailable',
  'followup_received','followup_accepted','followup_deferred','followup_started','followup_uncertain',
  'uploading', 'file_sent', 'stop_blocked','workspace_busy','wechat_connected','wechat_retry',
  'progress_unavailable','inbox_error','quote_unavailable','wechat_typing_unavailable','wechat_approval_no_receipt','wechat_quote_missing',
  'wechat_quote_no_receipt','wechat_quote_invalid','wechat_quote_mismatch','wechat_quote_matched',
  'review_enabled','review_disabled','review_unreadable','review_active','review_manual',
  'review_approved','review_denied','review_timed_out','review_aborted',
  'stream_started','stream_updated','stream_finished','stream_close_failed','stream_unavailable','stream_uncertain',
  'panel_sent','panel_updated','panel_failed','panel_update_failed',
  'card_sent','card_updated','test_requested','test_approved','test_declined',
]);

// The UI receives a fixed projection, never message bodies, thread IDs or command arguments.
export function monitor(base, { now = Date.now, pid = process.pid } = {}) {
  const started = now();
  const health = storeState(resolve(base, 'health.json'));
  const logPath = resolve(base, 'service.log');
  const stopRequest = resolve(base, 'stop-request.json');
  const projectRequest = resolve(base, 'project-request.json');
  let bridge, lastStop = 0;
  let projectRequestAt = 0, projectRequestOK = false, wasBusy = false, busyThrough = 0;
  let connection = 'connecting', lastEvent = 'starting', lastError = '';
  let lastMessageAt = 0, lastResultAt = 0;
  let lastAgentError, lastAgentErrorAt, issueInTurn=false;
  function update() {
    const updatedAt = now();
    // A request written during a turn must still be rejected if the turn
    // completes between the file write and the next polling tick.
    const busy = bridge?.projectBusy ?? false;
    if (wasBusy && !busy) busyThrough = updatedAt;
    wasBusy = busy;
    const name = bridge?.project?.name || '';
    const project = /(?:\b(?:ou|om|oc|cli)_[\w-]+|@im\.(?:wechat|bot)|\bsk-[\w-]{20,}|[\x00-\x1f]|(?:token|secret|password|key)\s*[:=])/i.test(name)
      ? '当前项目' : name;
    health.write({
      updatedAt, pid, connection, activity: connection === 'offline' ? 'idle' : bridge?.inbox?.busy&&bridge.activity==='idle'?'running':bridge?.activity || 'idle',
      projectIndex: bridge?.s.idx ?? -1, projectRequestAt, projectRequestOK,
      lastAgentError,lastAgentErrorAt,engine: bridge?.engine, project, lastEvent, lastError, lastMessageAt, lastResultAt,
      codexAutoReview: bridge?.channel==='wechat' && bridge.engine==='codex' && !bridge.protectedMember ? bridge.autoReview : undefined,
      antigravityReview: bridge?.antigravityReview,
    });
  }
  function log(value) {
    const code = EVENTS.has(value) ? value : 'status';
    if (code===lastEvent && ['wechat_error','wechat_expired'].includes(code)) return;
    lastEvent = code;
    const at = now();
    if (['ready','lark_ws_connected','wechat_connected'].includes(code)) connection = 'online';
    if (code === 'wechat_retry') connection = 'connecting';
    if (['stopping','restart_requested','wechat_expired','wechat_error'].includes(code)) connection = 'offline';
    if (code==='turn_start')issueInTurn=false;
    if (agentErrors.has(code)){
      lastAgentError=code;lastAgentErrorAt=at;issueInTurn=true;
    } else if (((code==='turn_completed'||code==='turn_error')&&!issueInTurn)||
               (code==='file_sent'&&lastAgentError?.startsWith('file_'))){
      lastAgentError=lastAgentErrorAt=undefined;
    }
    if (code === 'owner_message') lastMessageAt = at;
    if (['panel_sent','panel_updated'].includes(code) && lastError==='send_error') lastError='';
    if (['result_delivered','result_recalled','file_sent'].includes(code)) lastResultAt = at;
    if (ERRORS.has(code)) lastError = code;
    if (code==='file_sent' && lastError==='file_error') lastError='';
    if (['ready','wechat_connected','result_delivered', 'result_recalled', 'thread_new', 'thread_selected', 'thread_forked', 'project_changed','card_sent'].includes(code))
      lastError = '';
    if (existsSync(logPath) && statSync(logPath).size > 524288) renameSync(logPath, logPath + '.1');
    appendFileSync(logPath, new Date(at).toISOString() + ' ' + code + '\n', { mode: 0o600 });
    update();
  }
  function takeRequest(request, lastAt, fields) {
    if (!existsSync(request)) return;
    // Claim one atomic request before opening it. A newer request stays at the original path.
    const claim = request + '.' + randomBytes(8).toString('hex');
    let data, fd;
    try {
      if (!lstatSync(request).isFile()) return;
      renameSync(request, claim);
      fd = openSync(claim, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const st = fstatSync(fd);
      if (!st.isFile() || st.nlink !== 1 || st.size > 512 || st.uid !== process.getuid() || (st.mode & 0o022)) return;
      data = JSON.parse(readFileSync(fd, 'utf8'));
    } catch { return; }
    finally {
      if (fd !== undefined) closeSync(fd);
      try { unlinkSync(claim); } catch {}
    }
    const at = data?.at;
    if (data?.pid !== pid || !Number.isSafeInteger(at)) return;
    const age = now() - at;
    if (Object.keys(data).length !== fields || at < started || at <= lastAt || age < 0 || age > 30000) return;
    return data;
  }
  function consumeStop() {
    const data = takeRequest(stopRequest, lastStop, 2);
    if (!data) return false;
    lastStop = data.at;
    if (!bridge || data.at < bridge.activeSince || bridge.closed) return false;
    const result = bridge.cancel();
    if (result === 'uploading') log('stop_blocked');
    return result === 'turn' || result === 'approval' || result === 'receiving';
  }
  function consumeProject() {
    const data = takeRequest(projectRequest, projectRequestAt, 3);
    if (!data || !Object.hasOwn(data, 'index')) return false;
    projectRequestAt = data.at;
    projectRequestOK = connection === 'online' && data.at > busyThrough &&
      !!bridge && bridge.selectProject(data.index);
    if (projectRequestOK) log('project_changed');
    else update();
    return projectRequestOK;
  }
  return {
    update, log, consumeStop, consumeProject,
    bind(instance) { bridge = instance; if (instance.s.projectReset) log('project_reset'); else update(); },
  };
}

// Pre-upgrade accounts may be paused, using Codex now, or still starting.
// Mark their linked sessions before the very first ACP list. Only read our
// own state indexes, never credentials, conversation files or attachments.
function indexAntigravityBindings(root,own){
  const directory=path=>{
    const st=lstatSync(path,{throwIfNoEntry:false});
    if(!st)return false;
    if(!st.isDirectory()||st.uid!==process.getuid()||(st.mode&0o022))throw Error('invalid_assistant_index');
    return true;
  };
  const index=base=>{
    // A running worker atomically replaces state.json. Validate and read
    // the same descriptor, accepting either complete version of the index.
    let fd;
    try{fd=openSync(resolve(base,'state.json'),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)}
    catch(e){if(e.code==='ENOENT')return;throw Error('invalid_assistant_index')}
    try{
      const st=fstatSync(fd);
      if(!st.isFile()||st.uid!==process.getuid()||(st.mode&0o022)||st.nlink>1||st.size>16*1024*1024)
        throw Error('invalid_assistant_index');
      markLinkedAntigravity(JSON.parse(readFileSync(fd,'utf8')),own);
    }finally{closeSync(fd)}
  };
  if(!directory(root))throw Error('invalid_assistant_index');
  index(root);
  const wechat=resolve(root,'wechat');
  if(!directory(wechat))return;
  for(const name of readdirSync(wechat)){
    if(!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(name))continue;
    const dir=resolve(wechat,name);
    if(directory(dir))index(dir);
  }
}

// Owner-level access is insufficient. A second phone also needs a separate,
// explicit Mac grant tied to the current primary WeChat binding.
export async function bindAssistant({cfg,channel,base,binding,lockRoot,acquire,ownSessions,log}){
  if(cfg.assistantMode!==true||!['codex','antigravity'].includes(binding.engine))return;
  const {assistantPolicy}=await import('./assistant-assignments.mjs');
  const policy=assistantPolicy(cfg);
  let assignments;
  if(channel==='wechat'&&binding.engine==='codex'&&cfg.assistantProfileKey){
    const {Assignments,personalMember}=await import('./assistant-assignments.mjs');
    if(binding.member&&!personalMember(cfg,binding,base))return;
    if(!binding.member&&(cfg.memberID||cfg.personalCodex))return;
    assignments=new Assignments({cfg,base,acquire,storeState});
  }
  if(binding.member&&!assignments?.secondary)return;
  const since=cfg.assistantModeAt;
  if(!Number.isSafeInteger(since)||since<=0||since>Date.now()+30000||
     (channel==='wechat'&&since<cfg.boundAt))return;
  const {PersonalAssistant}=await import('./assistant.mjs');
  if(binding.engine==='antigravity'){
    const {AntigravityAssistantModel}=await import('./assistant-antigravity-model.mjs');
    const {AntigravityAssistantThreads,OwnSessions}=await import('./assistant-antigravity-threads.mjs');
    const bin=channel==='wechat'?cfg.bin:cfg.agy;
    if(typeof bin!=='string'||!isAbsolute(bin)||/[\0\r\n]/.test(bin))return;
    const own=ownSessions??new OwnSessions(resolve(lockRoot,'../assistant-own-agy'));
    indexAntigravityBindings(resolve(lockRoot,'..'),own);
    return new PersonalAssistant({...policy,projects:cfg.projects,
      threads:new AntigravityAssistantThreads({bin,ownSessions:own}),
      model:new AntigravityAssistantModel({bin,base}),acquire,
      sharedDir:resolve(lockRoot,'../assistant-claims-antigravity'),
      store:storeState(resolve(base,'assistant-antigravity-state.json')),since,
      scope:[channel,binding.engine,cfg.owner,cfg.appId??cfg.botId,cfg.boundAt],
      engine:'antigravity',safeText,log});
  }
  const {AssistantModel}=await import('./assistant-model.mjs');
  const {AssistantThreads}=await import('./assistant-threads.mjs');
  const bin=channel==='wechat'?cfg.bin:cfg.codex;
  if(typeof bin!=='string'||!isAbsolute(bin)||/[\0\r\n]/.test(bin))return;
  return new PersonalAssistant({...policy,projects:binding.member?cfg.projects.slice(1):cfg.projects,assignments,threads:new AssistantThreads({bin}),
    model:new AssistantModel({bin,base}),acquire,sharedDir:resolve(lockRoot,'../assistant-claims'),
    store:storeState(resolve(base,'assistant-state.json')),since,
    scope:[channel,cfg.owner,cfg.appId??cfg.botId,cfg.boundAt],engine:'codex',safeText,log});
}

export async function serve({channel,base,readConfig,createTransport}) {
  process.umask(0o077);
  const parent = process.env.FEISHU_CODEX_PARENT;
  const orphaned = () => parent !== undefined && String(process.ppid) !== parent;
  const { log, bind, update, consumeStop, consumeProject } = monitor(base);
  let exiting = false, heartbeat, poll, transport, bridge;
  // Shutdown aborts in-flight sends and approvals. Their cleanup events must
  // not replace an expired credential's terminal status in health.json.
  const whileActive = event => { if (!exiting) log(event); };
  async function end(code,reason=code?'restart_requested':'stopping') {
    if (exiting) return;
    exiting = true;
    clearInterval(heartbeat);
    clearInterval(poll);
    setTimeout(() => process.exit(code), 5000).unref();
    try { log(reason); } catch {}
    await Promise.allSettled([transport?.close(), bridge?.close()]);
    process.exit(code);
  }
  const fail = key => {
    if (exiting) return;
    if (channel==='wechat') {
      const expired = key==='wechat_expired';
      void end(expired?23:1,expired?'wechat_expired':'wechat_error');
    } else {
      try { log(key); } catch {}
      void end(1);
    }
  };
  process.on('uncaughtException', () => fail('unexpected_error'));
  process.on('unhandledRejection', () => fail('promise_error'));
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => void end(0));
  try {
    if (orphaned()) return end(0);
    log('starting');
    poll = setInterval(() => {
      if (orphaned()) void end(0);
      else if (bridge) { consumeStop(); consumeProject(); }
    }, 400);
    const cfg = await readConfig();
    const binding = await bindAgent(cfg, channel, base);
    if (exiting || orphaned()) return end(0);
    const lockRoot = process.env.AGENTLINK_LOCK_DIR ??
      (channel==='feishu' ? resolve(base,'locks') : '');
    const acquire = workspaceLocks(lockRoot);
    let ownSessions;
    // A member may have used native Antigravity before changing roles.
    // Mark any real linked IDs before its old state is rotated. A protected
    // member with only synthetic history needs no shared registry access.
    let previousNative=false;
    if(binding.member&&binding.member.access!=='owner'){
      markLinkedAntigravity(storeState(resolve(base,'state.json')).read(),{mark(){previousNative=true}});
    }
    if((binding.engine==='antigravity'&&!binding.member)||binding.member?.access==='owner'||previousNative){
      const {OwnSessions}=await import('./assistant-antigravity-threads.mjs');
      ownSessions=new OwnSessions(resolve(lockRoot,'../assistant-own-agy'));
    }
    // Assistant state is optional. An unavailable journal or session index must
    // never disable the local chat. Never fall back to an unscoped assistant.
    let assistant;
    try{assistant=await bindAssistant({cfg,channel,base,binding,lockRoot,acquire,ownSessions,log:whileActive})}
    catch{whileActive('assistant-settings-failed')}

    transport = createTransport(cfg, whileActive);
    bridge = new Bridge({ owner: cfg.owner, projects: cfg.projects, channel,
      botId:cfg.botId, boundAt:cfg.boundAt, acquire, transport, assistant,ownSessions,modeAt:assistant?.since,
      inboxBase:base,
      reviewStore:(channel==='wechat'||binding.engine==='antigravity')&&(!binding.member||binding.member.access==='owner')?storeState(resolve(base,binding.engine+'-review.json')):undefined,
      store: storeState(resolve(base, 'state.json')), ...binding, log:whileActive, changed:update });
    bind(bridge);
    heartbeat = setInterval(update, 15000);
    await transport.start(m => bridge.receive(m), reason => {
      if (channel==='wechat') fail(reason);
      else void end(1);
    },channel==='wechat' ? {since:bridge.boundAt,text:()=>bridge.welcomeText(),switchText:()=>bridge.engineSwitchedText()} : undefined);
    if (!exiting && channel==='feishu') {
      log('ready');
      await welcomeFeishu({base,cfg,transport,bridge,log:whileActive});
      await notifyFeishuSwitch({base,cfg,transport,bridge,log:whileActive});
    }
    if(!exiting)bridge.startAssistant();
  } catch (error) {
    if (!exiting) fail(ERRORS.has(error.message) ? error.message : 'startup_error');
  }
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const base = process.env.FEISHU_CODEX_HOME || fileURLToPath(new URL('.', import.meta.url));
  await serve({
    channel:'feishu', base,
    readConfig:() => JSON.parse(readFileSync(resolve(base, 'settings.json'), 'utf8')),
    createTransport:(cfg,log) => new Lark({bin:cfg.lark, appId:cfg.appId, owner:cfg.owner, log}),
  });
}
