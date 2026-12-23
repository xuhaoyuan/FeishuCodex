import { execFile, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { searchRow } from './session-search.mjs';
import { isOwnerPath, ordinaryComponent } from './local-path.mjs';
import { analysisBlock, analysisMedia, imageExtension } from './inbox.mjs';

// The macOS app also ships with Node 20, before Promise.withResolvers.
export function deferred() {
  let resolve, reject;
  const promise = new Promise((ok, fail) => { resolve=ok; reject=fail; });
  return {promise, resolve, reject};
}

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
// Only fixed diagnostics may leave the adapter. Neither denied inputs nor
// private tool results belong in errors, service logs or fallback replies.
const issues={
  agy_permission_scope:'有一项访问申请未转交审批。路径超出可申请范围、含链接或无法核实，请指定普通文件或文件夹。',
  agy_permission_unsupported:'有一项权限请求无法安全转交审批。请指定要查找的目录和文件名，或在 Mac 上核对操作。',
  agy_permission_denied:'有一项操作未获得本次批准。请核对审批消息和已完成的步骤。',
  agy_permission_timeout:'审批已超时，未放行该操作。请核对已完成的步骤，需要时重新发起。',
  agy_approval_undelivered:'审批消息未能送达当前私聊，已取消该操作。请检查聊天连接后重试。',
  agy_permission_changed:'审批期间操作或目标已变化，原批准未生效。请重新核对目标。',
  agy_auth_required:'需要登录。请在 Mac 上重新登录 Antigravity CLI。',
  agy_attachment_unavailable:'无法启动隔离的文本分析。常规文字聊天不受影响，请在 Mac 上检查 CLI 版本、登录和沙箱环境。',
  agy_empty_reply:'本轮结束时没有返回可展示的文字说明。请先核对任务结果，避免重复执行。'
};
const issueError=code=>Object.assign(error(issues[code]),{code});
function noteIssue(turn,code) {
  if (!turn) return;
  turn.issue=code;
  try { Promise.resolve(turn.onPermissionIssue?.(code)).catch(()=>{}); } catch {}
}
const invalidPath=()=>{ throw issueError('agy_permission_scope'); };
const controls=/[\x00-\x1f\x7f-\x9f\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/;

// Inspect only declared targets. Existing projects keep their configured
// root, while every external target must also satisfy the owner path policy.
// Repeating these checks after the single-use decision catches replacement
// of files and parent directories, including formerly missing edit targets.
function inspection(cwd) {
  const stamps=[];
  let external=false;
  function check(path,type) {
    if (!present(path) || controls.test(path) || path.split(sep).includes('..') ||
        /^(?:[a-z][\w+.-]*:|~(?!\/)|~\/\/|\/\/)|[\\$*?]/i.test(path)) invalidPath();
    if (path.startsWith('~/') && (!process.env.HOME || !isAbsolute(process.env.HOME))) invalidPath();
    const expanded=path.startsWith('~/')?resolve(process.env.HOME,path.slice(2)):path;
    const target=resolve(cwd,expanded);
    if (target===sep || target===process.env.HOME || target==='/Volumes') invalidPath();
    const outside=!inWorkspace(cwd,target);
    if (outside ? !isOwnerPath(target) : target!==cwd &&
        !target.slice(cwd.length+1).split(sep).every(ordinaryComponent)) invalidPath();
    if (outside) external=true;
    let current=sep;
    for (const component of target.slice(1).split(sep)) {
      current=resolve(current,component);
      const stat=lstatSync(current,{bigint:true,throwIfNoEntry:false});
      if (!stat) {
        if (type!=='edit' || (outside && current!==target)) invalidPath();
        stamps.push([target,'missing',current]);
        return target;
      }
      if (current!==target || type==='directory') {
        if (!stat.isDirectory()) invalidPath();
      } else if (!(type==='either' && stat.isDirectory()) && (!stat.isFile() || stat.nlink!==1n)) invalidPath();
      stamps.push([String(stat.dev),String(stat.ino),String(stat.mode),
        ...(stat.isFile()?[String(stat.ctimeNs),String(stat.size)]:[])]);
    }
    if (realpathSync(target)!==target) invalidPath();
    return target;
  }
  check(cwd,'directory');
  return {check,offer:(kind,dir,command,possibleExternal=false)=>({
    detail:{kind,cwd:dir,command,external:external||possibleExternal},stamp:JSON.stringify(stamps)
  })};
}
function sameProject(info, cwd) {
  return info.cwd === cwd && (info.additionalDirectories == null ||
    (Array.isArray(info.additionalDirectories) && info.additionalDirectories.every(d => d === cwd)));
}
function failedRpc(code) {
  if (code === -32000) return issueError('agy_auth_required');
  if (code === -32002) return error('找不到该 CLI 会话，请重新选择或发送 /新建。');
  return error('请求失败，请检查本机 CLI 登录和连接。');
}

// Only the local ACP peer can offer and select Auto. A CLI flag that bypasses
// permissions would also suppress requests which require the owner's decision.
function configOption(info, id) {
  const list = Array.isArray(info?.configOptions) ? info.configOptions.filter(x=>x?.id===id) : [];
  return list.length === 1 ? list[0] : null;
}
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
function extractCatalog(info) {
  const modelOpt = configOption(info, 'model');
  const effortOpt = configOption(info, 'thought_level');
  const models = Array.isArray(modelOpt?.options)
    ? modelOpt.options.filter(o=>validId(o?.value)).map(o=>({value:o.value,name:present(o.name)?o.name.trim().slice(0,80):o.value}))
    : [];
  const efforts = Array.isArray(effortOpt?.options)
    ? effortOpt.options.filter(o=>validId(o?.value)).map(o=>({value:o.value,name:present(o.name)?o.name.trim().slice(0,80):o.value}))
    : [];
  return {
    model: validId(modelOpt?.currentValue) ? modelOpt.currentValue : undefined,
    effort: validId(effortOpt?.currentValue) ? effortOpt.currentValue : undefined,
    models,
    efforts,
  };
}
// Map only known, fixed autoReview escalation triggers to concise Chinese labels.
// Never surface raw server text or tool payloads as an approval explanation.
function autoReviewReason(params) {
  const meta = params?._meta?.antigravity?.autoReview ?? params?.toolCall?._meta?.antigravity?.autoReview;
  if (!meta || typeof meta !== 'object') return;
  const raw = [meta.trigger, meta.reason, meta.category, meta.decision, meta.status]
    .filter(x => typeof x === 'string').join(' ').toLowerCase();
  if (!raw) return;
  if (/outside.?sandbox|unsandboxed|bypass.?sandbox/.test(raw)) return '涉及沙箱外执行，自动审核升级为人工确认';
  if (/outside.?workspace|external/.test(raw)) return '涉及工作区外访问，自动审核升级为人工确认';
  if (/irreversible|destructive|delete|high.?risk/.test(raw)) return '属于高风险或不可逆操作，需本人确认';
  if (/network|url|remote/.test(raw)) return '涉及外部网络操作，需本人确认';
  if (/ask.?rule|policy|admin/.test(raw)) return '命中本机或组织询问规则，需本人确认';
  if (/timeout|timed.?out/.test(raw)) return '自动审核超时，已转为人工确认';
  if (/escalat|manual|review|denied|uncertain/.test(raw)) return '自动审核已升级为人工确认';
}
function formatQuotaJson(raw) {
  let data;
  try { data = JSON.parse(raw); } catch { return; }
  const groups = data?.command?.data?.groups;
  if (Array.isArray(groups) && groups.length) {
    const lines = ['Antigravity 账号额度'];
    for (const group of groups) {
      if (!present(group?.name) || !Array.isArray(group.buckets)) continue;
      lines.push('· ' + group.name.trim().slice(0, 80));
      for (const b of group.buckets) {
        if (!present(b?.name)) continue;
        const pct = typeof b.remaining_fraction === 'number' && Number.isFinite(b.remaining_fraction)
          ? Math.round(Math.max(0, Math.min(1, b.remaining_fraction)) * 100) + '%' : '';
        const reset = present(b.reset_time) ? '（重置 ' + b.reset_time.slice(0, 19).replace('T', ' ') + 'Z）' : '';
        lines.push('  - ' + b.name.trim().slice(0, 60) + (pct ? '：' + pct : '') + reset);
      }
    }
    if (lines.length > 1) return lines.join('\n');
  }
  if (present(data?.response)) {
    const text = data.response.replace(/\r/g, '').trim();
    if (text && text.length <= 4000) return 'Antigravity 账号额度\n' + text;
  }
}

const keyOf=name=>name.replaceAll('_','').toLowerCase();
const object=x=>!!x && typeof x==='object' && !Array.isArray(x);
const hasOnly=(obj,keys)=>object(obj) && Object.keys(obj).every(k=>keys.has(keyOf(k)));
const pathKeys=new Set(['path','absolutepath','file','filepath','targetfile','targetpath']);
const dirKeys=new Set(['dir','directory','dirpath','directorypath','targetdirectory','searchdirectory','searchpath','root']);
const commandDirs=new Set(['cwd','workingdirectory','dirpath','workdir']);
const commandKeys=new Set([...commandDirs,'command','commandline','blocking','waitmsbeforeasync','waitms','timeout',
  'timeoutms','notificationtimeoutseconds','safetoautorun','bypasssandbox','isdaemon','toolsummary',
  'description','explanation','requiresapproval','justification','requestexplanation']);
const changeKeys=new Set(['startline','endline','targetcontent','replacementcontent','target','replacement','allowmultiple']);
const editKeys=new Set([...pathKeys,...changeKeys,'content','newtext','oldtext','newstring','oldstring','replaceall',
  'codecontent','replacementchunks','edits','overwrite','append','isartifact','description','instruction','commitmessage','complexity']);
const diffKeys=new Set(['type','path','newtext','oldtext']);
const describeInput=value=>JSON.stringify(value);
const singleEditTextKeys=new Set(['content','newtext','newstring','codecontent','replacementcontent','replacement']);
const chunkArrayKeys=new Set(['replacementchunks','edits']);
function validEditChunk(item) {
  if (!hasOnly(item,changeKeys)) return false;
  const entries=Object.entries(item);
  if (entries.some(([,v])=>!['boolean','number','string'].includes(typeof v))) return false;
  const byKey=new Map(entries.map(([k,v])=>[keyOf(k),v]));
  return (typeof byKey.get('targetcontent')==='string' && typeof byKey.get('replacementcontent')==='string') ||
    (typeof byKey.get('target')==='string' && typeof byKey.get('replacement')==='string');
}

// Require a single explicit location and a closed set of scalar parameters.
// A title, an ACL request or a list of capabilities is never a file operation.
function inspectionRequest(tool,raw,view) {
  const search=tool.kind==='search', list=tool.kind==='list';
  let target,query,filtered=false,dir=list;
  const names=new Set();
  for (const [name,value] of Object.entries(raw)) {
    const key=keyOf(name);
    if (names.has(key)) return;
    names.add(key);
    if (pathKeys.has(key) || dirKeys.has(key) || ((list||search) && key==='cwd')) {
      if (target!=null || !present(value)) return;
      target=value;
      dir ||= dirKeys.has(key);
    } else if (search && ['query','pattern','glob','filepattern','filename'].includes(key)) {
      if (query!=null || !present(value) || controls.test(value)) return;
      query=value;
    } else if (['startline','endline','offset','byteoffset','limit','maxdepth','maxresults','maxlines','contextlines'].includes(key)) {
      if (!Number.isSafeInteger(value) || value<0) return;
    } else if (['isregex','casesensitive','caseinsensitive','ignorecase','matchperline','recursive','fixedstrings','fullpath'].includes(key)) {
      if (typeof value!=='boolean') return;
    } else if (search && key==='type') {
      if (!['file','directory','any'].includes(value)) return;
      filtered=true;
    } else if (search && ['includes','excludes','extensions'].includes(key)) {
      if (!Array.isArray(value) || value.some(x=>!present(x) || controls.test(x) || isAbsolute(x) ||
          x.includes('\\') || x.split(sep).some(p=>p.startsWith('.')))) return;
      if (value.length) filtered=true;
    } else if (key==='respectgitignore') {
      if (value!==true) return;
    } else if (!(['followlinks','followsymlinks','includehidden','includeignoredfiles'].includes(key) && value===false)) return;
  }
  if (!target || (search && !query && !filtered)) return;
  const path=view.check(target,search?'either':dir?'directory':'file');
  if (tool.locations?.some(l=>!present(l?.path)||view.check(l.path,'either')!==path)) return;
  const action=search?'搜索':dir?'列出目录':'读取文件';
  const command=action+' '+path+'\n参数 '+describeInput(raw);
  return view.offer(search?'search':'read',lstatSync(path).isDirectory()?path:dirname(path),command);
}

// Describe structured inputs in full. A tool title alone is never a permission request.
function describe(tool, cwd) {
  if (restricted(tool) || (tool.status != null && !['pending','in_progress'].includes(tool.status))) return;
  const raw = tool.rawInput ?? {};
  const locations=tool.locations??[],content=tool.content??[];
  if (!object(raw) || !Array.isArray(locations) || locations.length>32 || !Array.isArray(content) ||
      content.length>32 || (tool.kind!=='edit' && content.some(x=>x?.type==='diff'))) return;
  const view=inspection(cwd);
  if (['read','search','list'].includes(tool.kind)) return inspectionRequest(tool,raw,view);
  if (tool.kind === 'execute') {
    if (!hasOnly(raw,commandKeys)) return;
    const args=Object.entries(raw);
    const values=args.filter(([name])=>['command','commandline'].includes(keyOf(name)));
    if (values.length!==1 || !present(values[0][1])) return;
    const [name,command]=values[0];
    const dirs=args.filter(([k])=>commandDirs.has(keyOf(k)));
    if (dirs.length>1 || (dirs.length && !present(dirs[0][1]))) return;
    const actual=view.check(dirs.length?dirs[0][1]:cwd,'directory');
    const {[name]:_,...extra}=raw;
    if (Object.values(extra).some(v=>!['boolean','number','string'].includes(typeof v))) return;
    let bypassSandbox=false;
    for (const [k,v] of Object.entries(extra)) {
      const normalized=keyOf(k);
      if (normalized==='isdaemon' && v!==false) return;
      if (normalized==='bypasssandbox') {
        if (typeof v!=='boolean') return;
        bypassSandbox ||= v;
      }
      if (normalized==='toolsummary' && (typeof v!=='string' || controls.test(v) || v.length>240)) return;
    }
    for (const location of locations) view.check(location?.path,'either');
    if (locations.length) extra.locations=locations;
    // Shell syntax can compute targets. Do not pretend to confine it by
    // parsing strings: retain the CLI sandbox and show the complete command.
    if (/(?:^|[\s"'=\/])(?:\.(?:ssh|gnupg|aws|lark-cli|codex|gemini|netrc|npmrc|env)|Keychains?|credentials?|secrets?|passwords?|tokens?)(?=$|[.\s"'\/])|\.(?:keychain(?:-db)?|p12|pfx|pem|key|kdbx)(?:$|[\s"'])/i.test(command)) invalidPath();
    const possibleExternal=bypassSandbox || /(?:^|[\s"'=<>;&|])(?:\/|~|\.\.\/)|[$\x60]/.test(command);
    const prefix = bypassSandbox ? '[申请绕过沙箱]\n' : '';
    const detail = Object.keys(extra).length ? '\n参数 '+JSON.stringify(extra) : '';
    return view.offer('command',actual,prefix+command+detail,possibleExternal);
  }
  if (tool.kind !== 'edit' || !hasOnly(raw,editKeys)) return;
  const diffs = content.filter(x => x?.type === 'diff');
  const rawEntries=Object.entries(raw);
  const targets=rawEntries.filter(([name])=>pathKeys.has(keyOf(name))).map(([,v])=>v);
  if (targets.length>1 || targets.some(p=>!present(p))) return;
  const path=targets[0];
  const hasNewText = rawEntries.some(([k,v])=>singleEditTextKeys.has(keyOf(k)) && typeof v==='string');
  const chunkEntries=rawEntries.filter(([k])=>chunkArrayKeys.has(keyOf(k)));
  if (chunkEntries.length>1) return;
  const chunks = chunkEntries[0]?.[1];
  const hasReplacements = Array.isArray(chunks) && chunks.length && chunks.every(validEditChunk);
  if (rawEntries.some(([key,v])=>chunkArrayKeys.has(keyOf(key))?!hasReplacements:
      !['boolean','number','string'].includes(typeof v))) return;
  if (!diffs.length && !(present(path) && (hasNewText || hasReplacements))) return;
  for (const diff of diffs) {
    if (!hasOnly(diff,diffKeys) || !present(diff.path) || typeof diff.newText !== 'string' ||
        (diff.oldText != null && typeof diff.oldText !== 'string')) return;
  }
  const paths=diffs.map(diff=>view.check(diff.path,'edit'));
  if (path!=null) {
    const target=view.check(path,'edit');
    if (paths.some(p=>p!==target)) return;
    paths.push(target);
  }
  if (locations.some(l=>!paths.includes(view.check(l?.path,'edit')))) return;
  // The bridge also rejects descriptions too large or sensitive to show on one card.
  return view.offer('edit',cwd,describeInput({...(diffs.length ? {diffs} : {}),
    ...(Object.keys(raw).length ? {input:raw} : {}),...(locations.length ? {locations}:{})}));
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
  availableCommands = new Set();
  contextUsage = null;
  catalog = null;
  constructor(bin, cwd, isolatedChild, isolatedOptions) {
    this.cwd = cwd;
    this.isolated = !!isolatedChild;
    this.isolatedCloudTools = Boolean(this.isolated && isolatedOptions?.cloudTools === true);
    this.allowedIsolatedTools = new Set();
    this.imageSubagentAllowed = false;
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
      this.permission.done.resolve();
      this.permission=null;
    }
    if (this.turn) {
      const turn=this.turn;
      this.turn=null;
      turn.onSteerReady?.(null);
      for (const h of turn.steers.values()) h.resolve('unknown');
      turn.steers.clear();
      turn.done.reject(reason);
    }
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
  #allowIsolatedTool(u) {
    if (!this.isolatedCloudTools || !validId(u?.toolCallId)) return false;
    const {sessionUpdate,toolCallId,name,kind,args}=u;
    if (name==='search_web' && (kind==null || kind==='search')) {
      this.allowedIsolatedTools.add(toolCallId);
      return true;
    }
    if (name==='invoke_subagent' && args?.TypeName==='image-generator' &&
        (args.Workspace==null || args.Workspace==='inherit')) {
      this.allowedIsolatedTools.add(toolCallId);
      this.imageSubagentAllowed=true;
      return true;
    }
    if (name==='send_message' && this.imageSubagentAllowed) {
      this.allowedIsolatedTools.add(toolCallId);
      return true;
    }
    if (sessionUpdate==='tool_call_update' && name==null && this.allowedIsolatedTools.has(toolCallId)) {
      return true;
    }
    return false;
  }
  receive({jsonrpc,id,method,params:p,result,error:rpcError}) {
    if (jsonrpc !== '2.0') return this.fail(error('本地 CLI 协议格式不兼容。'));
    if (method) {
      // Protected ACP never allows client RPCs or permission prompts. Only an
      // explicit cloud-only tool whitelist (web search / image-generator) may
      // run when enabled for a sandboxed member; attachment analysis stays tool-less.
      const isToolUpdate=['tool_call','tool_call_update'].includes(p?.update?.sessionUpdate);
      if (this.isolated && (id != null || (isToolUpdate && !this.#allowIsolatedTool(p?.update)))) {
        if (id != null) this.send(method==='session/request_permission'?{id,result:cancelled}:
          {id,error:{code:-32601,message:'Unsupported client method'}});
        return this.cancel(error('受保护模式禁止调用原生工具。本轮已停止。'));
      }
      if (id != null) {
        if (method === 'session/request_permission') this.approve(id,p);
        else this.send({id,error:{code:-32601,message:'Unsupported client method'}});
      } else if (method === 'session/update' && p?.sessionId) {
        if (p.update?.sessionUpdate === 'available_commands_update' && Array.isArray(p.update.availableCommands)) {
          for (const c of p.update.availableCommands) if (validId(c?.name)) this.availableCommands.add(c.name);
        }
        if (p.update?.sessionUpdate === 'usage_update' && Number.isSafeInteger(p.update.used) && Number.isSafeInteger(p.update.size) && p.update.size > 0) {
          this.contextUsage = { used: p.update.used, size: p.update.size };
        }
        if (p.update?.sessionUpdate === 'config_option_update' && Array.isArray(p.update.configOptions)) {
          const next = extractCatalog(p.update);
          if (next.models.length || next.efforts.length || next.model || next.effort) {
            this.catalog = {
              model: next.model ?? this.catalog?.model,
              effort: next.effort ?? this.catalog?.effort,
              models: next.models.length ? next.models : (this.catalog?.models ?? []),
              efforts: next.efforts.length ? next.efforts : (this.catalog?.efforts ?? []),
            };
          }
        }
        if (this.turn?.sessionId === p.sessionId) this.update(p.update);
        else if (this.setting?.sessionId === p.sessionId &&
            ['current_mode_update','config_option_update'].includes(p.update?.sessionUpdate))
          this.setting.values.push(...modeValues(p.update));
        else if (this.activeSession?.sessionId === p.sessionId &&
            ((p.update?.sessionUpdate === 'current_mode_update' && p.update.currentModeId !== this.activeSession.mode) ||
             (p.update?.sessionUpdate === 'config_option_update' &&
               p.update.configOptions?.some(x=>x.id==='mode' && x.currentValue!==this.activeSession.mode))))
          this.fail(error('权限模式变化，已中断任务。'));
      }
      return;
    }
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    if (entry.method === 'session/prompt') {
      const turn = this.turn;
      if (!turn) return;
      const handoff = turn.steers.get(id);
      if (handoff) {
        turn.steers.delete(id);
        if (!rpcError && result && typeof result === 'object') handoff.resolve('accepted');
        else handoff.resolve('unknown');
        return;
      }
      if (entry.isSteer && turn.steers.has(entry.prevId)) {
        const prev = turn.steers.get(entry.prevId);
        turn.steers.delete(entry.prevId);
        if (turn.promptId === id) turn.promptId = entry.prevId;
        if (rpcError) prev.resolve('defer');
        else prev.resolve(result && typeof result === 'object' ? 'accepted' : 'unknown');
        return;
      }
      if (id !== turn.promptId) return;
      this.permission?.finish(cancelled,'agy_permission_denied');
      this.turn = null;
      turn.onSteerReady?.(null);
      for (const h of turn.steers.values()) h.resolve('unknown');
      turn.steers.clear();
      if (rpcError) turn.done.reject(failedRpc(rpcError.code));
      else if (!result || typeof result !== 'object') turn.done.reject(error('本地 CLI 响应不完整。'));
      else turn.done.resolve(result);
      return;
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
    if (tool.name==='invoke_subagent' && tool.args?.TypeName==='image-generator') turn.usedImageGenerator=true;
    if (!turn.onStage && !turn.hints) return;
    if (tool.status==='completed' || tool.status==='failed' || tool.status==='cancelled' || restricted(tool)) {
      turn.finished.add(toolId);
      if (!this.permission && !turn.text.trim() && (tool.status==='completed' || tool.status==='failed'))
        turn.hints?.rearm?.();
      return endStage(turn,toolId,restricted(tool)?undefined:tool.status);
    }
    if (tool.status==='pending') return endStage(turn,toolId);
    // Some peers report an initial tool_call without a status. An explicit
    // pending state or a permission request alone never starts execution.
    if (this.permission || turn.finished.has(toolId) || turn.active.has(toolId) ||
        !(u.status==='in_progress' || (u.status==null && u.sessionUpdate==='tool_call'))) return;
    flushFeedback(turn);
    const name=tool.name==='search_web'?'搜索网络':
      (tool.name==='invoke_subagent'&&tool.args?.TypeName==='image-generator'?'生成图片':stages.get(tool.kind));
    if (!name || !turn.onStage) return;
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
    const turn = this.turn;
    const decline = (code='agy_permission_unsupported') => {
      if (turn && p?.sessionId===turn.sessionId) noteIssue(turn,code);
      this.send({id,result:no});
    };
    if (typeof turn?.onApproval!=='function' || p?.sessionId !== turn.sessionId || this.permission || !allow ||
        !validId(p.toolCall?.toolCallId)) return decline();
    const toolId=p.toolCall.toolCallId;
    const previous=this.calls.get(toolId);
    if (['completed','failed','cancelled'].includes(previous?.status) ||
        (previous?.kind && p.toolCall.kind && previous.kind!==p.toolCall.kind)) return decline('agy_permission_changed');
    const tool = {...previous, ...p.toolCall};
    let proposal;
    try { proposal=describe(tool,this.cwd); }
    catch (e) { return decline(e.code==='agy_permission_scope'||e.syscall?'agy_permission_scope':undefined); }
    if (!proposal) return decline();
    const {detail,stamp}=proposal;
    const reviewHint = autoReviewReason(p);
    turn.hints?.discard?.();
    endStage(turn,toolId);
    this.calls.set(toolId,tool);
    const permissionDone = deferred();
    const finish = (result,issue) => {
      if (this.permission?.finish !== finish) return;
      clearTimeout(this.permission.timer);
      this.permission=null;
      if (issue) noteIssue(turn,issue);
      else turn.issue=null;
      this.send({id,result});
      permissionDone.resolve();
    };
    const denied=(code='agy_permission_denied')=>finish(no,code);
    this.permission = {finish,done:permissionDone,timer:setTimeout(()=>denied('agy_permission_timeout'),310000)};
    const outcome={};
    const offered=reviewHint?{...detail,reason:reviewHint}:{...detail};
    Promise.resolve().then(()=>this.turn===turn && turn.onApproval(offered,outcome))
      .then(yes=>{
        if (yes!==true || this.turn!==turn || this.permission?.finish!==finish) {
          if (this.turn===turn && this.permission?.finish===finish && typeof outcome.reason==='string') {
            const mapped={expired:'agy_permission_timeout',undelivered:'agy_approval_undelivered',
              unsupported:'agy_permission_unsupported',denied:'agy_permission_denied'}[outcome.reason];
            return finish(no, outcome.reason==='cancelled' ? undefined : (mapped ?? 'agy_permission_denied'));
          }
          return denied();
        }
        // Never apply a decision to a changed tool call or redirected path.
        let current;
        try { current=describe(this.calls.get(toolId),this.cwd); } catch {}
        if (!current || current.stamp!==stamp || JSON.stringify(current.detail)!==JSON.stringify(detail))
          return finish(no,'agy_permission_changed');
        finish(selected(allow));
      }).catch(()=>denied());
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
    this.ownSessions?.mark(info.sessionId);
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
    // Mark before any prompt. A failed or cancelled first turn can still
    // leave a persistent session visible to another channel's assistant.
    this.ownSessions?.mark(sessionId);
    const catalog = extractCatalog(info);
    if (catalog.models.length || catalog.efforts.length || catalog.model || catalog.effort) this.catalog = catalog;
    return {sessionId,info};
  }
  async applyConfig(sessionId, {model, effort}) {
    const apply = async (configId, value) => {
      if (!validId(value)) return;
      const opt = configId === 'model' ? this.catalog?.models : this.catalog?.efforts;
      if (opt?.length && !opt.some(o => o.value === value)) return;
      const current = configId === 'model' ? this.catalog?.model : this.catalog?.effort;
      if (current === value) return;
      try {
        const res = await this.request('session/set_config_option', {sessionId, configId, value});
        const next = extractCatalog(res);
        if (next.models.length || next.efforts.length || next.model || next.effort) {
          this.catalog = {
            model: next.model ?? this.catalog?.model,
            effort: next.effort ?? this.catalog?.effort,
            models: next.models.length ? next.models : (this.catalog?.models ?? []),
            efforts: next.efforts.length ? next.efforts : (this.catalog?.efforts ?? []),
          };
        } else if (this.catalog) {
          if (configId === 'model') this.catalog.model = value;
          else this.catalog.effort = value;
        }
      } catch (e) {
        if (this.failure) throw e;
      }
    };
    await apply('model', model);
    await apply('thought_level', effort);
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
  async prompt({threadId,text,onApproval,onPermissionIssue,onProgress,onAnswerDelta,hints,fileInstructions,assistantInstructions,onStage,onSteerReady,channel,wechat,autoReview,onReview,model,effort,dataBlock,mediaBlocks}) {
    const preferAuto=Boolean((wechat || channel==='feishu' || channel==='wechat') && autoReview===true);
    let sessionId, mode;
    if (!this.isolated && this.activeSession && threadId!=null &&
        this.activeSession.sessionId===threadId && this.activeSession.preferAuto===preferAuto) {
      ({sessionId, mode} = this.activeSession);
    } else {
      // Only the broker's bounded follow-ups may reuse this one scratch session.
      const session=this.scratchSession??await this.open(threadId);
      if (this.isolated) this.scratchSession=session;
      sessionId=session.sessionId;
      mode=session.mode??await this.selectMode(sessionId,session.info,preferAuto);
      if (this.isolated) session.mode=mode;
      else this.activeSession={sessionId,mode,preferAuto};
    }
    if (!this.isolated && (model || effort)) await this.applyConfig(sessionId, {model, effort});
    if (preferAuto) onReview?.(mode==='auto'?'active':'manual');
    const steerCallback=!this.isolated && typeof onSteerReady==='function' ? onSteerReady : undefined;
    // Ignore replayed content and permission requests until our own prompt begins.
    const done=deferred();
    done.promise.catch(()=>{});
    const turn=this.turn={sessionId,mode,onApproval,onPermissionIssue,onProgress,onAnswerDelta,hints,onStage,
      onSteerReady:steerCallback,wechat,text:'',active:new Map(),finished:new Set(),
      promptId:null,steers:new Map(),usedImageGenerator:false,startedAt:Date.now()-1000,done};
    const prompt=[{type:'text',text}];
    if (this.isolated && dataBlock) prompt.push({type:'text',text:dataBlock});
    if (this.isolated && Array.isArray(mediaBlocks) && mediaBlocks.length) {
      const caps = this.capabilities?.promptCapabilities || {};
      for (const item of mediaBlocks) {
        if (item.kind === 'image') {
          if (caps.image !== true) throw issueError('agy_attachment_unavailable');
          prompt.push({type:'image', data:item.data, mimeType:item.mimeType});
        } else if (item.kind === 'audio') {
          if (caps.audio !== true) throw issueError('agy_attachment_unavailable');
          prompt.push({type:'audio', data:item.data, mimeType:item.mimeType});
        } else if (item.kind === 'pdf') {
          if (caps.embeddedContext !== true) throw issueError('agy_attachment_unavailable');
          prompt.push({type:'resource', resource:{uri:'attachment://'+encodeURIComponent(item.name), mimeType:item.mimeType, blob:item.data}});
        }
      }
    }
    if (hints) prompt.push({type:'text',text:hints.instructions});
    if (fileInstructions) prompt.push({type:'text',text:fileInstructions});
    if (assistantInstructions) prompt.push({type:'text',text:assistantInstructions});
    if (this.failure) {
      this.turn=null;
      throw this.failure;
    }
    const promptIds=[];
    const promptId=++this.sequence;
    turn.promptId=promptId;
    promptIds.push(promptId);
    const turnTimer=setTimeout(()=>this.cancel(error('请求超时，请稍后重试。')),4*3600000);
    this.pending.set(promptId,{method:'session/prompt',resolve:()=>{},reject:()=>{}});
    this.send({id:promptId,method:'session/prompt',params:{sessionId,prompt}});
    if (steerCallback) {
      // agy acp natively steers an active turn when another session/prompt arrives
      // for the same sessionId: the previous prompt resolves end_turn immediately
      // and the new prompt owns completion of the steered turn.
      steerCallback(async (followText, followAttachments) => {
        if (followAttachments?.length || !present(followText)) return 'defer';
        while (this.permission && !this.failure && !this.closing && this.turn===turn) {
          await this.permission.done.promise;
        }
        if (this.failure || this.closing || this.turn!==turn || turn.promptId==null) return 'defer';
        const prevId=turn.promptId;
        const nextId=++this.sequence;
        turn.promptId=nextId;
        promptIds.push(nextId);
        const handoff=deferred();
        turn.steers.set(prevId,{nextId,resolve:handoff.resolve});
        this.pending.set(nextId,{method:'session/prompt',isSteer:true,prevId,resolve:()=>{},reject:()=>{}});
        this.send({id:nextId,method:'session/prompt',params:{sessionId,prompt:[{type:'text',text:followText}]}});
        return await handoff.promise;
      });
    }
    try {
      const answer=await done.promise;
      if (answer.stopReason==='cancelled' && turn.issue) throw issueError(turn.issue);
      if (answer.stopReason !== 'end_turn') throw error(answer.stopReason === 'cancelled'
        ? '任务已中断。' : '回复未完成，请在本机确认任务状态。');
      flushFeedback(turn);
      if (!turn.text.trim()) throw issueError(turn.issue || 'agy_empty_reply');
      return {threadId:sessionId,text:turn.text.trim(),
        ...(turn.usedImageGenerator?{usedImageGenerator:true,startedAt:turn.startedAt}:{})};
    } catch (e) {
      clearAnswer(turn);
      throw e;
    } finally {
      clearTimeout(turnTimer);
      for (const pid of promptIds) this.pending.delete(pid);
      if (this.turn===turn) this.turn=null;
      steerCallback?.(null);
      for (const h of turn.steers.values()) h.resolve('unknown');
      turn.steers.clear();
      for (const toolId of turn.active.keys()) endStage(turn,toolId);
      this.calls.clear();
    }
  }
  setIdle(idle) {
    const fn=idle?'unref':'ref';
    this.child[fn]?.();
    this.child.stdin?.[fn]?.();
    this.child.stdout?.[fn]?.();
  }
  async close() {
    if (this.closing) return this.exited;
    this.closing=true;
    this.setIdle(false);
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
export async function isolatedConversation(child,cwd,signal,action,options={}){
  if(!child)throw error('成员隔离环境不可用。');
  const rpc=new Connection(null,cwd,child,options);
  const abort=()=>rpc.cancel();
  signal.addEventListener('abort',abort,{once:true});
  try{
    signal.throwIfAborted();
    await rpc.init();
    return await action(async(text,hints,dataBlock,mediaBlocks)=>(await rpc.prompt({
      text,hints,dataBlock,mediaBlocks,wechat:true,onStage:options.onTool,
    })).text);
  }finally{
    signal.removeEventListener('abort',abort);
    await rpc.close();
  }
}

const genImageExts=new Set(['.png','.jpg','.jpeg','.webp','.gif']);
const maxGenImageBytes=30*1024*1024;
const escRegex=s=>s.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');

function savePrimaryImage(cwd,rawName,ext,data){
  const rawStem=basename(rawName,extname(rawName)).replace(/[^A-Za-z0-9._\u4e00-\u9fff-]/g,'_').replace(/^[._-]+/,'').slice(0,80);
  const stem=rawStem||'generated-image';
  for(let attempt=0;attempt<20;attempt++){
    const suffix=attempt===0?'':(attempt<10?'-'+(attempt+1):'-'+randomBytes(3).toString('hex'));
    const name=stem+suffix+ext;
    try{
      writeFileSync(join(cwd,name),data,{flag:'wx',mode:0o600});
      return name;
    }catch(e){
      if(e.code!=='EEXIST')throw e;
    }
  }
  const fallback='generated-'+randomBytes(4).toString('hex')+ext;
  writeFileSync(join(cwd,fallback),data,{flag:'wx',mode:0o600});
  return fallback;
}

// Harvest images freshly written by Antigravity's image-generator under ~/.gemini/*/brain
// into the active workspace so both Feishu and WeChat can send them directly without
// exposing hidden .gemini paths.
export function harvestPrimaryImages({cwd,since,text,home=process.env.HOME||homedir()}){
  const roots=[join(home,'.gemini','antigravity-cli','brain'),join(home,'.gemini','antigravity','brain')];
  const candidates=[];
  let visited=0;
  function scan(dir,depth){
    if(depth>4||visited>=400)return;
    let names;
    try{names=readdirSync(dir);}catch{return;}
    for(const name of names){
      if(++visited>400)return;
      const full=join(dir,name);
      let st;
      try{st=lstatSync(full);}catch{continue;}
      if(st.isSymbolicLink())continue;
      if(st.isDirectory()){
        // Skip unrelated older conversation directories at depth 0.
        if(depth===0 && st.mtimeMs<since-60000)continue;
        scan(full,depth+1);
        continue;
      }
      if(!st.isFile()||st.nlink!==1||st.size<=0||st.size>maxGenImageBytes||st.mtimeMs<since)continue;
      const ext=extname(name).toLowerCase();
      if(!genImageExts.has(ext))continue;
      let data;
      try{data=readFileSync(full);}catch{continue;}
      const detected=imageExtension(data);
      if(!detected||detected!==(ext==='.jpeg'?'.jpg':ext))continue;
      candidates.push({srcPath:full,name,ext:detected,data,mtimeMs:st.mtimeMs});
    }
  }
  for(const root of roots)scan(root,0);
  candidates.sort((a,b)=>a.mtimeMs-b.mtimeMs);
  const picked=candidates.slice(-5), saved=[];
  for(const item of picked){
    const destName=savePrimaryImage(cwd,item.name,item.ext,item.data);
    saved.push({srcPath:item.srcPath,name:destName});
  }
  let clean=String(text??'');
  for(const {srcPath,name} of saved){
    const esc=escRegex(srcPath);
    clean=clean.replace(new RegExp('\\[[^\\]\\r\\n]*\\]\\(file://'+esc+'\\)','g'),name);
    clean=clean.replaceAll('file://'+srcPath,name);
    clean=clean.replaceAll(srcPath,name);
  }
  return {text:clean,generatedFiles:saved.map(x=>x.name)};
}

function dirIdentity(dir) {
  const st=lstatSync(dir,{bigint:true});
  return st.isDirectory()?String(st.dev)+':'+String(st.ino):null;
}

export { describe as describeAcpPermission, restricted as isRestrictedAcpPart, privateChunk as isPrivateAcpChunk, autoReviewReason };

export class Antigravity {
  #active=new Set();
  #ownSessions;
  #channel;
  #warm=null;
  #idleMs;
  #closing=false;
  constructor({bin,channel,idleMs=5*60*1000}={}) {
    if (!present(bin) || !isAbsolute(bin)) throw error('需要指定 agy 的绝对路径。');
    this.bin=bin;
    this.#channel=channel;
    this.#idleMs=idleMs;
  }
  setSessionRegistry(registry) { this.#ownSessions=registry; }
  #connect(cwd) {
    const rpc=new Connection(this.bin,cwd);
    rpc.ownSessions=this.#ownSessions;
    return rpc;
  }
  async #dropWarm() {
    const warm=this.#warm;
    if (!warm) return;
    this.#warm=null;
    clearTimeout(warm.timer);
    if (warm.onExit) process.off('beforeExit',warm.onExit);
    await warm.rpc.close();
    this.#active.delete(warm.rpc);
  }
  #parkWarm(rpc,cwd,dirId,sessionId,preferAuto) {
    if (this.#closing || rpc.failure || rpc.closing || !validId(sessionId) || !(this.#idleMs>0)) return false;
    rpc.setIdle(true);
    const timer=setTimeout(()=>{ if (this.#warm?.rpc===rpc) void this.#dropWarm(); },this.#idleMs);
    timer.unref?.();
    const onExit=()=>{ if (this.#warm?.rpc===rpc) void this.#dropWarm(); };
    process.once('beforeExit',onExit);
    this.#warm={rpc,cwd,dirId,sessionId,preferAuto,timer,onExit};
    return true;
  }
  async #withServer(dir,signal,action) {
    let rpc,abort;
    try {
      if (!isAbsolute(dir)) throw error('需要指定绝对项目路径。');
      signal.throwIfAborted();
      rpc=this.#connect(realpathSync(dir));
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
    await this.#dropWarm();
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
  async usage(cwd, threadId) {
    if (!isAbsolute(cwd)) throw error('需要指定绝对项目路径。');
    const realCwd = realpathSync(cwd), dirId = dirIdentity(realCwd);
    const warm = this.#warm;
    // If a live warm ACP session advertises native /usage, query it directly
    // (returns both live session context window and refreshed account quota with zero model calls).
    if (warm && !warm.rpc.failure && !warm.rpc.closing &&
        warm.cwd === realCwd && warm.dirId === dirId &&
        (!threadId || warm.sessionId === threadId) && warm.rpc.availableCommands.has('usage')) {
      this.#warm = null;
      clearTimeout(warm.timer);
      if (warm.onExit) process.off('beforeExit', warm.onExit);
      warm.rpc.setIdle(false);
      let keep = false;
      try {
        const res = await warm.rpc.prompt({ threadId: warm.sessionId, text: '/usage', channel: this.#channel, wechat: this.#channel === 'wechat', autoReview: warm.preferAuto });
        keep = this.#parkWarm(warm.rpc, realCwd, dirId, warm.sessionId, warm.preferAuto);
        return res.text;
      } finally {
        if (!keep) { await warm.rpc.close(); this.#active.delete(warm.rpc); }
      }
    }
    const contextLine = warm && warm.cwd === realCwd && warm.rpc.contextUsage
      ? `当前会话上下文：${warm.rpc.contextUsage.used} / ${warm.rpc.contextUsage.size} tokens（${Math.round(warm.rpc.contextUsage.used * 100 / warm.rpc.contextUsage.size)}%）\n`
      : '';
    const raw = await new Promise((resolve, reject) => {
      execFile(this.bin, ['usage', '--json'], { cwd: realCwd, env: environment(), timeout: 20000, maxBuffer: 512 * 1024 }, (err, stdout) => {
        if (err) reject(error('无法读取额度信息，请检查本机 Antigravity CLI 版本和登录状态。'));
        else resolve(String(stdout || ''));
      });
    });
    const formatted = formatQuotaJson(raw);
    if (!formatted) throw error('无法解析额度信息，请检查本机 Antigravity CLI 版本。');
    return contextLine + formatted;
  }
  async models(cwd, threadId) {
    if (!isAbsolute(cwd)) throw error('需要指定绝对项目路径。');
    const realCwd = realpathSync(cwd), dirId = dirIdentity(realCwd);
    const warm = this.#warm;
    if (warm && !warm.rpc.failure && !warm.rpc.closing && warm.cwd === realCwd && warm.dirId === dirId && warm.rpc.catalog) {
      return warm.rpc.catalog;
    }
    return this.#withServer(realCwd, AbortSignal.timeout(45000), async rpc => {
      await rpc.open(threadId ?? undefined);
      return rpc.catalog || { models: [], efforts: [] };
    });
  }
  async #analyze(text,attachments,base,signal) {
    const dataBlock=analysisBlock(attachments);
    const mediaBlocks=analysisMedia(attachments);
    if ((!dataBlock && !mediaBlocks?.length) || !['wechat','feishu'].includes(this.#channel)) throw error('请重新发送支持的附件。');
    const stop=new AbortController();
    const abort=AbortSignal.any([stop.signal,AbortSignal.timeout(30*60*1000),...(signal?[signal]:[])]);
    let finish;
    const closed=new Promise(resolve=>{finish=resolve});
    const worker={close:()=>{stop.abort();return closed}};
    this.#active.add(worker);
    try {
      // Never open or resume an ordinary session with attachment contents.
      // No command broker, approval callback, file proposal or saved history.
      if (!present(base) || !isAbsolute(base) || realpathSync(base)!==base) throw Error();
      const dir=lstatSync(base);
      if (!dir.isDirectory() || dir.uid!==process.getuid() || (dir.mode & 0o077)) throw Error();
      const {sandboxedTurn}=await import('./member-antigravity.mjs');
      const answer=await sandboxedTurn({bin:this.bin,base,signal:abort},ask=>ask(text,undefined,dataBlock,mediaBlocks));
      abort.throwIfAborted();
      return {ephemeral:true,text:answer};
    } catch (e) {
      abort.throwIfAborted();
      if (e instanceof AgentError && e.code==='agy_auth_required') throw e;
      throw issueError('agy_attachment_unavailable');
    } finally {this.#active.delete(worker);finish()}
  }
  async run({cwd,threadId,text,attachments=[],attachmentBase,onApproval,onPermissionIssue,onProgress,onAnswerDelta,feishuFeedback,wechatFeedback,fileInstructions,assistantInstructions,onStage,onTool,onAnswerReady,onSteerReady,signal,autoReview,onReview,model,effort}) {
    if(!present(text)) throw error('请提供任务内容。');
    if(!Array.isArray(attachments)) throw error('附件格式不受支持。');
    if(attachments.length)return this.#analyze(text,attachments,attachmentBase,signal);
    const feishu=this.#channel==='feishu',wechat=this.#channel==='wechat';
    const stage=feishu?onStage:wechat&&wechatFeedback?onTool:undefined;
    const preferAuto=Boolean((wechat || feishu) && autoReview===true);
    const activeSignal=signal??new AbortController().signal;
    let rpc,abort,keep=false;
    try {
      if (!isAbsolute(cwd)) throw error('需要指定绝对项目路径。');
      activeSignal.throwIfAborted();
      const realCwd=realpathSync(cwd), dirId=dirIdentity(realCwd);
      if (!dirId) throw error('需要指定绝对项目路径。');
      const warm=this.#warm;
      if (warm && !warm.rpc.failure && !warm.rpc.closing && threadId!=null &&
          warm.sessionId===threadId && warm.cwd===realCwd && warm.dirId===dirId && warm.preferAuto===preferAuto) {
        this.#warm=null;
        clearTimeout(warm.timer);
        if (warm.onExit) process.off('beforeExit',warm.onExit);
        warm.rpc.setIdle(false);
        rpc=warm.rpc;
      } else {
        await this.#dropWarm();
        activeSignal.throwIfAborted();
        rpc=this.#connect(realCwd);
        this.#active.add(rpc);
      }
      abort=()=>rpc.cancel(activeSignal.reason?.name==='TimeoutError'?error('任务已超时。'):undefined);
      activeSignal.addEventListener('abort',abort,{once:true});
      if (!rpc.capabilities) await rpc.init();
      const result=await rpc.prompt({threadId,text,onApproval,onPermissionIssue,onProgress,onSteerReady,
        channel:this.#channel,wechat,autoReview,onReview,model,effort,
        fileInstructions:feishu||wechat?fileInstructions:undefined,
        assistantInstructions:feishu||wechat?assistantInstructions:undefined,
        hints:feishu?feishuFeedback:wechat?wechatFeedback:undefined,
        onStage:typeof stage==='function'?stage:undefined,
        onAnswerDelta:feishu&&typeof onAnswerDelta==='function'?onAnswerDelta:undefined})
        .finally(()=>{
          // End transient feedback before waiting for ACP process shutdown.
          if (wechat && onAnswerReady) {
            try { Promise.resolve(onAnswerReady()).catch(()=>{}); } catch {}
          }
        });
      keep=this.#parkWarm(rpc,realCwd,dirId,result.threadId,preferAuto);
      if (result.usedImageGenerator) {
        const harvested=harvestPrimaryImages({cwd:realCwd,since:result.startedAt,text:result.text});
        return {threadId:result.threadId,text:harvested.text,
          ...(harvested.generatedFiles.length?{generatedFiles:harvested.generatedFiles}:{})};
      }
      return result;
    } catch (e) {
      if (activeSignal.aborted && activeSignal.reason?.name!=='TimeoutError')
        throw Object.assign(error('任务已中断。'),{name:'AbortError'});
      throw e instanceof AgentError ? e : error('本地服务不可用，请检查 agy 路径和版本。');
    } finally {
      if (abort) activeSignal.removeEventListener('abort',abort);
      if (rpc && !keep) { await rpc.close();this.#active.delete(rpc); }
    }
  }
  async close() {
    this.#closing=true;
    const warm=this.#warm;
    if (warm) {
      clearTimeout(warm.timer);
      if (warm.onExit) process.off('beforeExit',warm.onExit);
      this.#warm=null;
    }
    await Promise.all([...this.#active].map(rpc=>rpc.close()));
    this.#active.clear();
  }
}
