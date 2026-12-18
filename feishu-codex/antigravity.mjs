import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { searchRow } from './session-search.mjs';

class AgentError extends Error {
  constructor(message) { super('Antigravity ' + message); }
}
const error = text => new AgentError(text);
const present = value => typeof value === 'string' && !!value.trim();
const supported = capability => capability === true || (capability && typeof capability === 'object' && !Array.isArray(capability));
const cancelled = {outcome:{outcome:'cancelled'}};
const selected = optionId => ({outcome:{outcome:'selected', optionId}});
const environment = () => Object.fromEntries(
  ['HOME','USER','LOGNAME','PATH','TMPDIR','LANG','LC_ALL','SHELL']
    .filter(k => process.env[k]).map(k => [k,process.env[k]]));
const inWorkspace = (cwd, path) => path === cwd || path.startsWith(cwd + sep);
const validId = id => present(id) && id.length <= 512 && !/[\x00-\x1f\x7f]/.test(id);
function localTarget(cwd, path) {
  // For creations, check every existing component, including dangling symlinks.
  if (!present(path) || path.split(sep).includes('..') || /^[a-z][\w+.-]*:/i.test(path)) return false;
  const target=resolve(cwd,path);
  if (target===cwd || !inWorkspace(cwd,target)) return false;
  let current=cwd;
  for (const part of target.slice(cwd.length+1).split(sep)) {
    current=resolve(current,part);
    const stat=lstatSync(current,{throwIfNoEntry:false});
    if (!stat) break;
    if (current===target ? !stat.isFile() || stat.nlink!==1 : !stat.isDirectory()) return false;
  }
  return true;
}
function sameProject(info, cwd) {
  return info.cwd === cwd && (info.additionalDirectories == null ||
    (Array.isArray(info.additionalDirectories) && info.additionalDirectories.every(d => d === cwd)));
}
function failedRpc(code) {
  if (code === -32000) return error('需要登录。请先在 Mac 终端登录 agy。');
  if (code === -32002) return error('找不到该 CLI 会话，请重新选择或发送 /新建。');
  return error('请求失败，请检查本机 CLI 登录和连接。');
}

// Only the local ACP peer can offer and select Auto. A CLI flag that bypasses
// permissions would also suppress requests which require the owner's decision.
function modeOptions(info) {
  return Array.isArray(info.configOptions) ? info.configOptions.filter(x=>x?.id==='mode') : [];
}
function modeValues(info) {
  return [info.modes?.currentModeId,info.currentModeId,info.modeId,
    ...modeOptions(info).map(x=>x.currentValue)].filter(x=>x!=null);
}
function autoMethod(info) {
  const options=modeOptions(info), modes=info.modes?.availableModes;
  if (modes!=null && (!Array.isArray(modes) || !modes.some(m=>m?.id==='auto'))) return;
  if (options.length) {
    if (options.length===1 && Array.isArray(options[0].options) &&
        options[0].options.some(o=>o?.value==='auto')) return 'session/set_config_option';
  } else if (modes) return 'session/set_mode';
}

// Describe structured inputs in full. A tool title alone is never a permission request.
function describe(tool, cwd) {
  if (tool.status != null && !['pending','in_progress'].includes(tool.status)) return;
  if (realpathSync(cwd)!==cwd) return;
  const raw = tool.rawInput || {};
  if (typeof raw !== 'object' || Array.isArray(raw)) return;
  if (tool.kind === 'execute') {
    const {command, commandLine, command_line, CommandLine, ...extra} = raw;
    const values = [command,commandLine,command_line,CommandLine].filter(x => x != null);
    if (values.length !== 1 || !present(values[0])) return;
    const dirs = [raw.cwd,raw.Cwd,raw.workingDirectory,raw.working_directory,raw.dir_path]
      .filter(x => x != null);
    const dir = dirs[0] ?? cwd;
    if (dirs.some(d=>d!==dir) || !present(dir) || dir.split(sep).includes('..')) return;
    const actual = realpathSync(resolve(cwd, dir));
    if (!inWorkspace(cwd, actual)) return;
    const detail = Object.keys(extra).length ? '\n参数 '+JSON.stringify(extra) : '';
    return {kind:'command', cwd:actual, command:values[0]+detail};
  }
  if (tool.kind !== 'edit') return;
  const diffs = (tool.content || []).filter(x => x?.type === 'diff');
  const targets=[raw.path,raw.file_path,raw.filePath,raw.TargetFile,raw.target_file].filter(x=>x!=null);
  if (targets.some(p=>p!==targets[0])) return;
  const path=targets[0];
  const hasNewText = [raw.content,raw.newText,raw.new_string,raw.CodeContent,raw.ReplacementContent]
    .some(x => typeof x === 'string');
  const chunks = raw.ReplacementChunks;
  const hasReplacements = Array.isArray(chunks) && chunks.length && chunks.every(x =>
    typeof x?.TargetContent === 'string' && typeof x.ReplacementContent === 'string');
  if (!diffs.length && !(present(path) && (hasNewText || hasReplacements))) return;
  for (const diff of diffs) {
    if (!present(diff.path) || typeof diff.newText !== 'string' ||
        (diff.oldText != null && typeof diff.oldText !== 'string')) return;
  }
  const paths = [...diffs, ...(tool.locations || [])].map(x => x.path);
  if (path != null) paths.push(path);
  if (!paths.every(p=>localTarget(cwd,p))) return;
  // The bridge also rejects descriptions too large or sensitive to show on one card.
  return {kind:'edit', cwd, command:JSON.stringify({...(diffs.length ? {diffs} : {}),
    ...(Object.keys(raw).length ? {input:raw} : {})}, null, 2)};
}

// ACP separates agent_message_chunk from thought, tool and notice events.
// Preview only text for the user during the one live session/prompt.
function showAnswer(turn, text) {
  try { Promise.resolve(turn.onAnswerDelta(text)).catch(()=>{}); } catch {}
}
function clearAnswer(turn) {
  if (!turn.onAnswerDelta) return;
  if (turn.previewed) showAnswer(turn,'');
  turn.onAnswerDelta = null;
}
function restricted(part) {
  const mod=part.moderation;
  const audience=part.annotations?.audience;
  return (audience != null && (!Array.isArray(audience) || !audience.includes('user'))) ||
    part.hidden === true || part.delivery != null || part.questions != null ||
    (mod != null && (mod.moderated !== false || (mod.display != null && mod.display.mode !== 'show')));
}
function privateChunk(part) {
  return (part.phase != null && part.phase !== 'final_answer') || part.toolCallId != null || restricted(part);
}

function appendAnswer(turn, text) {
  if (!text) return;
  turn.text += text;
  if (!turn.onAnswerDelta) return;
  if (turn.text.length > 128000) return clearAnswer(turn);
  if (turn.previewed || text.trim()) {
    turn.previewed=true;
    showAnswer(turn,turn.text);
  }
}
function flushFeedback(turn) {
  if (!turn.pendingText) return;
  turn.pendingText=false;
  appendAnswer(turn,turn.hints.flush());
}

// Never forward ACP IDs, titles, paths or arguments to a presentation callback.
const stages=new Map([
  ['execute','运行命令'],['edit','修改文件'],['move','修改文件'],['delete','修改文件'],
  ['read','检查文件'],['search','检查文件'],['fetch','查询资料'],['view_image','查看图片'],
]);
function reportStage(turn, stage, phase) {
  try { Promise.resolve(turn.onStage({...stage,phase})).catch(()=>{}); } catch {}
}
function endStage(turn, toolId, status) {
  const stage=turn.active.get(toolId);
  if (!stage) return;
  turn.active.delete(toolId);
  if (turn.wechat) stage.status=['completed','failed'].includes(status)?status:'unknown';
  reportStage(turn,stage,'end');
}

class Connection {
  pending = new Map();
  sequence = 0;
  calls = new Map();
  constructor(bin, cwd, isolatedChild) {
    this.cwd = cwd;
    this.isolated = !!isolatedChild;
    this.child = isolatedChild ?? spawn(bin, ['acp','--sandbox','--disable-telemetry'],
      {cwd, env:environment(), stdio:['pipe','pipe','ignore']});
    this.exited = new Promise(resolve => this.child.once('close',resolve));
    const disconnected = () => this.fail(error('本地 CLI 连接已断开。'));
    // A subprocess inheriting agy's stdout can delay EOF even after agy has exited.
    this.child.once('exit',()=>{
      const timer=setTimeout(disconnected,250);
      this.exited.then(()=>clearTimeout(timer));
    });
    for (const stream of [this.child,this.child.stdin,this.child.stdout]) stream.on('error',disconnected);
    const lines = createInterface({input:this.child.stdout,crlfDelay:Infinity});
    lines.on('close',disconnected);
    lines.on('error',disconnected);
    lines.on('line',line => {
      if (this.failure || !line.trim()) return;
      try { this.receive(JSON.parse(line)); }
      catch { this.fail(error('本地 CLI 返回了无效数据。')); }
    });
  }
  send(packet) {
    if (!this.failure && this.child.stdin.writable)
      this.child.stdin.write(JSON.stringify({jsonrpc:'2.0',...packet})+'\n');
  }
  fail(reason) {
    if (this.failure) return;
    this.failure = reason;
    if (this.permission) {
      clearTimeout(this.permission.timer);
      this.permission=null;
    }
    this.turn = null;
    for (const q of this.pending.values()) q.reject(reason);
    this.pending.clear();
  }
  cancel(reason = error('任务已中断。')) {
    if (this.turn) {
      if (this.permission) this.permission.finish(cancelled);
      this.send({method:'session/cancel',params:{sessionId:this.turn.sessionId}});
    }
    this.fail(reason);
  }
  async request(method, params, ms = 45000) {
    if (this.failure) throw this.failure;
    const id = ++this.sequence;
    const timer = setTimeout(() => this.cancel(error('请求超时，请稍后重试。')),ms);
    try {
      return await new Promise((resolve,reject)=>{
        this.pending.set(id,{resolve,reject,method});
        this.send({id,method,params});
      });
    } finally { clearTimeout(timer); this.pending.delete(id); }
  }
  receive({jsonrpc,id,method,params:p,result,error:rpcError}) {
    if (jsonrpc !== '2.0') return this.fail(error('本地 CLI 协议格式不兼容。'));
    if (method) {
      // Protected ACP is text-only. A permission request cannot be approved
      // by the member, even if a future client adds a new privileged method.
      if (this.isolated && (id != null || ['tool_call','tool_call_update'].includes(p?.update?.sessionUpdate))) {
        if (id != null) this.send(method==='session/request_permission'?{id,result:cancelled}:
          {id,error:{code:-32601,message:'Unsupported client method'}});
        return this.cancel(error('受保护模式禁止调用原生工具。本轮已停止。'));
      }
      if (id != null) {
        if (method === 'session/request_permission') this.approve(id,p);
        else this.send({id,error:{code:-32601,message:'Unsupported client method'}});
      } else if (method === 'session/update' && p?.sessionId) {
        if (this.turn?.sessionId === p.sessionId) this.update(p.update);
        else if (this.setting?.sessionId === p.sessionId &&
            ['current_mode_update','config_option_update'].includes(p.update?.sessionUpdate))
          this.setting.values.push(...modeValues(p.update));
      }
      return;
    }
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    if (entry.method === 'session/prompt') {
      this.permission?.finish(cancelled);
      this.turn = null;
    }
    if (rpcError) entry.reject(failedRpc(rpcError.code));
    else if (!result || typeof result !== 'object') entry.reject(error('本地 CLI 响应不完整。'));
    else entry.resolve(result);
  }
  update(u) {
    if (u?.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text' &&
        typeof u.content.text === 'string' && u.content.text) {
      const turn=this.turn, audience=u.content.annotations?.audience;
      if (audience != null && (!Array.isArray(audience) || !audience.includes('user'))) {
        turn.hints?.discard?.();
        return;
      }
      // Only public chunks may enter the final text, even without a preview observer.
      if (this.permission || privateChunk(u) || privateChunk(u.content)) {
        turn.hints?.discard?.();
        return clearAnswer(turn);
      }
      if (!turn.hints) return appendAnswer(turn,u.content.text);
      turn.pendingText=true;
      return appendAnswer(turn,turn.hints.chunk(u.content.text));
    }
    if ((u?.sessionUpdate === 'current_mode_update' && u.currentModeId !== this.turn.mode) ||
        (u?.sessionUpdate === 'config_option_update' &&
          u.configOptions?.some(x=>x.id==='mode' && x.currentValue!==this.turn.mode)))
      return this.cancel(error('权限模式变化，已中断任务。'));
    if (!['tool_call','tool_call_update'].includes(u?.sessionUpdate) || !validId(u.toolCallId)) return;
    const previous = this.calls.get(u.toolCallId);
    const tool={...previous,...u};
    this.calls.set(u.toolCallId,tool);
    if (!previous && this.turn.onProgress) {
      const progress=this.turn.onProgress;
      Promise.resolve().then(()=>progress('正在处理…')).catch(()=>{});
    }
    const turn=this.turn, toolId=u.toolCallId;
    if (!turn.onStage && !turn.hints) return;
    if (tool.status==='completed' || tool.status==='failed' || tool.status==='cancelled' || restricted(tool)) {
      turn.finished.add(toolId);
      return endStage(turn,toolId,restricted(tool)?undefined:tool.status);
    }
    if (tool.status==='pending') return endStage(turn,toolId);
    // Some peers report an initial tool_call without a status. An explicit
    // pending state or a permission request alone never starts execution.
    if (this.permission || turn.finished.has(toolId) || turn.active.has(toolId) ||
        !(u.status==='in_progress' || (u.status==null && u.sessionUpdate==='tool_call'))) return;
    const name=stages.get(tool.kind);
    if (!name) return;
    flushFeedback(turn);
    if (!turn.onStage) return;
    const stage={id:randomUUID(),name};
    turn.active.set(toolId,stage);
    reportStage(turn,stage,'start');
  }
  approve(id,p) {
    const options = Array.isArray(p?.options) ? p.options : [];
    const unambiguous = options.every(o=>validId(o?.optionId)) &&
      new Set(options.map(o=>o.optionId)).size === options.length;
    const once = kind => {
      const matches=options.filter(o=>o?.kind===kind);
      return unambiguous && matches.length===1 ? matches[0].optionId : undefined;
    };
    const allow = once('allow_once'), reject = once('reject_once');
    const no = reject ? selected(reject) : cancelled;
    const decline = () => this.send({id,result:no});
    const turn = this.turn;
    if (!turn?.onApproval || p?.sessionId !== turn.sessionId || this.permission || !allow ||
        !validId(p.toolCall?.toolCallId)) return decline();
    const toolId=p.toolCall.toolCallId;
    const previous=this.calls.get(toolId);
    if (['completed','failed'].includes(previous?.status)) return decline();
    const tool = {...previous, ...p.toolCall};
    let detail;
    try { detail=describe(tool,this.cwd); } catch { return decline(); }
    if (!detail) return decline();
    turn.hints?.discard?.();
    endStage(turn,toolId);
    this.calls.set(toolId,tool);
    const finish = result => {
      if (this.permission?.finish !== finish) return;
      clearTimeout(this.permission.timer);
      this.permission=null;
      this.send({id,result});
    };
    this.permission = {finish,timer:setTimeout(()=>finish(no),310000)};
    Promise.resolve().then(()=>this.turn===turn && turn.onApproval({...detail}))
      .then(yes=>{
        if (yes!==true || this.turn!==turn || this.permission?.finish!==finish) return finish(no);
        // Never apply a decision to a changed tool call or redirected path.
        const current=describe(this.calls.get(toolId),this.cwd);
        const same=current?.kind===detail.kind && current.cwd===detail.cwd && current.command===detail.command;
        finish(same ? selected(allow) : no);
      }).catch(()=>finish(no));
  }
  async init() {
    const hello = await this.request('initialize',{protocolVersion:1,clientCapabilities:{},
      clientInfo:{name:'AgentLink',version:'1.0.0'}});
    if (hello.protocolVersion !== 1) throw error('需要支持 ACP v1 的 agy。');
    this.capabilities=hello.agentCapabilities || {};
    this.session=this.capabilities.sessionCapabilities || {};
  }
  async list(expected, existingIds, search=false) {
    if (!supported(this.session.list)) throw error('当前 CLI 不支持核对会话目录，请更新 agy。');
    const found=new Map(), seen=new Set();
    // ACP controls its own page size. Keep the existing 20-page bound and
    // cap keyword searches by rows scanned, including rejected workspaces.
    let cursor, remaining=500;
    for(let i=0;i<20;i++){
      const page=await this.request('session/list',{cwd:this.cwd,cursor});
      if(!Array.isArray(page.sessions)) throw error('会话列表格式无效。');
      const entries=search?page.sessions.slice(0,remaining):page.sessions;
      if(search)remaining-=entries.length;
      for(const item of entries) {
        if (!validId(item?.sessionId)) continue;
        existingIds?.add(item.sessionId);
        if (!sameProject(item,this.cwd)) {
          if (item.sessionId === expected) throw error('会话或工作目录不匹配。');
          continue;
        }
        const updatedAt=Math.floor((Date.parse(item.updatedAt)||0)/1000);
        if(search){
          if(item.archived!==true && !found.has(item.sessionId))
            found.set(item.sessionId,searchRow(item.sessionId,this.cwd,updatedAt,item.title,item.preview));
        }else{
          const title = present(item.title) ? item.title.replace(/\s+/g,' ').slice(0,80) : '未命名会话';
          found.set(item.sessionId,{id:item.sessionId,title,cwd:this.cwd,updatedAt});
        }
      }
      cursor=page.nextCursor;
      if (!present(cursor)) break;
      // Before a fork, an already listed ID must never be accepted as its result.
      if (existingIds && (seen.has(cursor) || i===19)) throw error('会话清单不完整，无法核对分支。');
      if (seen.has(cursor) || (search ? remaining===0 : !existingIds && (expected ? found.has(expected) : found.size>=100))) break;
      seen.add(cursor);
    }
    return [...found.values()].sort((a,b)=>b.updatedAt-a.updatedAt);
  }
  resumeMethod() {
    if (supported(this.session.resume)) return 'session/resume';
    if (supported(this.session.load) || this.capabilities.loadSession===true) return 'session/load';
    throw error('当前 CLI 不支持恢复对话，请更新 agy。');
  }
  async verifySession(threadId, existingIds) {
    if (!validId(threadId) || !(await this.list(threadId,existingIds)).some(x=>x.id===threadId))
      throw error('当前项目中没有此会话，请重新选择或发送 /新建。');
  }
  async fork(threadId) {
    if (!supported(this.session.fork)) throw error('当前 CLI 不支持会话分支，请更新 agy。');
    this.resumeMethod();
    const existingIds=new Set();
    await this.verifySession(threadId,existingIds);
    // Never load the source or submit a prompt. Only an explicit fork calls this method.
    const info=await this.request('session/fork',{sessionId:threadId,cwd:this.cwd,mcpServers:[]});
    if (!validId(info.sessionId) || existingIds.has(info.sessionId) ||
        !sameProject({cwd:this.cwd,...info},this.cwd)) throw error('无法核对新分支，原会话未切换。');
    return info.sessionId;
  }
  async open(threadId) {
    const params={cwd:this.cwd,mcpServers:[]};
    let info;
    if (threadId != null) {
      await this.verifySession(threadId);
      info=await this.request(this.resumeMethod(),{...params,sessionId:threadId});
    } else info=await this.request('session/new',params);
    const sessionId=threadId??info.sessionId;
    if (!validId(sessionId) || (info.sessionId!=null && info.sessionId!==sessionId) ||
        !sameProject({cwd:this.cwd,...info},this.cwd)) throw error('会话或工作目录不匹配。');
    return {sessionId,info};
  }
  async setMode(sessionId,method,mode) {
    const setting=this.setting={sessionId,values:[]};
    try {
      const result=await this.request(method,method==='session/set_config_option'
        ? {sessionId,configId:'mode',value:mode} : {sessionId,modeId:mode});
      if (result.sessionId!=null && result.sessionId!==sessionId) return false;
      const values=[...setting.values,...modeValues(result)];
      // ACP set_mode may acknowledge with {}. Require explicit evidence for Auto.
      return (mode==='default' || values.length>0) && values.every(v=>v===mode);
    } finally { this.setting=null; }
  }
  async selectMode(sessionId,info,preferAuto) {
    const current=modeValues(info);
    const method=preferAuto && autoMethod(info);
    if (method) {
      if (current.length && current.every(v=>v==='auto')) return 'auto';
      try {
        if (await this.setMode(sessionId,method,'auto')) return 'auto';
      } catch (e) {
        if (this.failure) throw e;
      }
      // A failed or unconfirmed switch may have changed the peer. Restore
      // Default before the single prompt, even when it was the initial mode.
    } else if (current.length && current.every(v=>v==='default')) return 'default';
    if (!await this.setMode(sessionId,'session/set_mode','default'))
      throw error('无法确认默认权限模式。');
    return 'default';
  }
  async prompt({threadId,text,onApproval,onProgress,onAnswerDelta,hints,onStage,wechat,autoReview,onReview}) {
    // Only the broker's bounded follow-ups may reuse this one scratch session.
    const session=this.scratchSession??await this.open(threadId);
    if (this.isolated) this.scratchSession=session;
    const {sessionId,info}=session;
    const preferAuto=wechat && autoReview===true;
    const mode=session.mode??await this.selectMode(sessionId,info,preferAuto);
    if (this.isolated) session.mode=mode;
    if (preferAuto) onReview?.(mode==='auto'?'active':'manual');
    // Ignore replayed content and permission requests until our own prompt begins.
    const turn=this.turn={sessionId,mode,onApproval,onProgress,onAnswerDelta,hints,onStage,wechat,
      text:'',active:new Map(),finished:new Set()};
    const prompt=[{type:'text',text}];
    if (hints) prompt.push({type:'text',text:hints.instructions});
    try {
      const answer=await this.request('session/prompt',{sessionId,prompt},4*3600000);
      if (answer.stopReason !== 'end_turn') throw error(answer.stopReason === 'cancelled'
        ? '任务已中断。' : '回复未完成，请在本机确认任务状态。');
      flushFeedback(turn);
      if (!turn.text.trim()) throw error('本轮没有可展示的回复。');
      return {threadId:sessionId,text:turn.text.trim()};
    } catch (e) {
      clearAnswer(turn);
      throw e;
    } finally {
      for (const toolId of turn.active.keys()) endStage(turn,toolId);
    }
  }
  async close() {
    if (this.closing) return this.exited;
    this.closing=true;
    this.cancel();
    this.child.stdin.end();
    const term=setTimeout(()=>this.child.kill('SIGTERM'),1000);
    const kill=setTimeout(()=>{
      this.child.kill('SIGKILL');
      this.child.stdin.destroy();
      this.child.stdout.destroy();
    },3000);
    try { await this.exited; }
    finally { clearTimeout(term);clearTimeout(kill); }
  }
}

// The protected transport can only use a child that has already been launched
// inside the OS sandbox. It cannot load, search or fork any local CLI session.
export async function isolatedConversation(child,cwd,signal,action){
  if(!child)throw error('成员隔离环境不可用。');
  const rpc=new Connection(null,cwd,child);
  const abort=()=>rpc.cancel();
  signal.addEventListener('abort',abort,{once:true});
  try{
    signal.throwIfAborted();
    await rpc.init();
    return await action(async(text,hints)=>(await rpc.prompt({text,hints,wechat:true})).text);
  }finally{
    signal.removeEventListener('abort',abort);
    await rpc.close();
  }
}

export class Antigravity {
  #active=new Set();
  #channel;
  constructor({bin,channel}={}) {
    if (!present(bin) || !isAbsolute(bin)) throw error('需要指定 agy 的绝对路径。');
    this.bin=bin;
    this.#channel=channel;
  }
  async #withServer(dir,signal,action) {
    let rpc,abort;
    try {
      if (!isAbsolute(dir)) throw error('需要指定绝对项目路径。');
      signal.throwIfAborted();
      rpc=new Connection(this.bin,realpathSync(dir));
      this.#active.add(rpc);
      abort=()=>rpc.cancel(signal.reason?.name==='TimeoutError'?error('任务已超时。'):undefined);
      signal.addEventListener('abort',abort,{once:true});
      await rpc.init();
      return await action(rpc);
    } catch (e) {
      if (signal.aborted && signal.reason?.name!=='TimeoutError')
        throw Object.assign(error('任务已中断。'),{name:'AbortError'});
      throw e instanceof AgentError ? e : error('本地服务不可用，请检查 agy 路径和版本。');
    } finally {
      if (abort) signal.removeEventListener('abort',abort);
      if (rpc) { await rpc.close();this.#active.delete(rpc); }
    }
  }
  async list(cwd,{search=false}={}) {
    return this.#withServer(cwd,AbortSignal.timeout(60000),rpc=>search===true
      ?rpc.list(undefined,undefined,true):rpc.list().then(rows=>rows.slice(0,100)));
  }
  async fork(cwd,threadId) {
    const signal=AbortSignal.timeout(90000);
    const id=await this.#withServer(cwd,signal,rpc=>{
      if (rpc.cwd!==cwd) throw error('工作目录已变化，请重新选择项目。');
      return rpc.fork(threadId);
    });
    // The next turn gets a fresh agy process. Verify persistence and recovery
    // under the same conditions before the bridge replaces its binding.
    return this.#withServer(cwd,signal,async rpc=>{
      if (rpc.cwd!==cwd) throw error('工作目录已变化，原会话未切换。');
      await rpc.open(id);
      return id;
    });
  }
  async run({cwd,threadId,text,onApproval,onProgress,onAnswerDelta,feishuFeedback,wechatFeedback,onStage,onTool,onAnswerReady,signal,autoReview,onReview}) {
    if(!present(text)) throw error('请提供任务内容。');
    const feishu=this.#channel==='feishu',wechat=this.#channel==='wechat';
    const stage=feishu?onStage:wechat&&wechatFeedback?onTool:undefined;
    return this.#withServer(cwd,signal??new AbortController().signal,
      rpc=>rpc.prompt({threadId,text,onApproval,onProgress,wechat,autoReview,onReview,
        hints:feishu?feishuFeedback:wechat?wechatFeedback:undefined,
        onStage:typeof stage==='function'?stage:undefined,
        onAnswerDelta:feishu&&typeof onAnswerDelta==='function'?onAnswerDelta:undefined})
        .finally(()=>{
          // End transient feedback before waiting for ACP process shutdown.
          if (wechat && onAnswerReady) {
            try { Promise.resolve(onAnswerReady()).catch(()=>{}); } catch {}
          }
        }));
  }
  async close() { await Promise.all([...this.#active].map(rpc=>rpc.close())); }
}
