import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, normalize, resolve as absolute, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { turnImages } from './codex-images.mjs';
import { isOwnerPath } from './local-path.mjs';
import { searchRow } from './session-search.mjs';

// The server evaluates eligible requests. Never synthesize an approval locally.
export const manual = Object.freeze({approvalPolicy:'on-request',approvalsReviewer:'user'});
const automatic = Object.freeze({approvalPolicy:'on-request',approvalsReviewer:'auto_review'});
const sources = ['cli', 'vscode', 'exec', 'appServer'];
const events = {
  commandExecution: '正在执行本地命令',
  fileChange: '正在处理项目文件',
  webSearch: '正在查询公开资料',
  imageGeneration: '正在生成图片',
  contextCompaction: '正在整理会话上下文',
};
const commandRequest = 'item/commandExecution/requestApproval';
const permissionRequest = 'item/permissions/requestApproval';
const editRequest = 'item/fileChange/requestApproval';
// Distinguish a definite rejection from a missing or malformed acknowledgement.
const steerDeclined = Symbol('steerDeclined');
function declinedSteer(error) {
  return error?.code === -32601 ||
    ([-32600, -32602].includes(error?.code) &&
      /\b(?:no active turn|expected active turn id|cannot steer a (?:review|compact) turn)\b/i.test(error.message));
}
const writerBusy = () => Object.assign(new Error(
  '所选会话仍被占用，暂时无法安全分支。本次未执行，请稍后重发或发 /新建。'
), {code: 'writer_busy'});

// Report only a fixed local diagnosis. Error payloads may include arbitrary
// provider text, request identifiers, user input, local paths or credentials.
const issues = {
  codex_not_enabled:'当前账号或组织未开通 Codex。请在 Mac 上核对登录账号和使用权限，或切换智能体。',
  codex_auth_required:'登录或凭据验证失败。请在 Mac 上重新登录 Codex 或检查凭据，再重试。',
  codex_limit:'请求频率或可用额度已达上限。请稍后重试，或在 Mac 上检查 Codex 额度。',
  codex_access_denied:'请求被服务拒绝。请在 Mac 上核对账号、模型和组织权限。',
  codex_policy_mismatch:'审批或沙箱设置与当前工作区不符，任务未发送。',
  codex_permission_unsupported:'无法安全确认这次授权，已拒绝该操作。请缩小范围，或在 Mac 上核对目录和权限。',
};
const issue = code => Object.assign(new Error('Codex ' + issues[code]), {code});
const limits = new Set(['usageLimitExceeded','apiKeySpendLimitExceeded','projectSpendLimitExceeded',
  'organizationSpendLimitExceeded','gatewaySpendLimitExceeded','sessionBudgetExceeded','rateLimitExceeded',
  'usage_limit_reached','usage_limit_exceeded','insufficient_quota','rate_limit_exceeded']);
const httpVariants = ['httpConnectionFailed','responseStreamConnectionFailed',
  'responseStreamDisconnected','responseTooManyFailedAttempts'];

function serviceIssue(error) {
  if (!error || typeof error!=='object') return;
  const records=[error,error.data,error.data?.error].filter(x=>x && typeof x==='object');
  const tags=records.flatMap(x=>[x.codexErrorInfo,x.code]).filter(x=>typeof x==='string');
  const codes=records.flatMap(x=>[x.httpStatusCode,x.statusCode,x.code,
    ...httpVariants.map(k=>x.codexErrorInfo?.[k]?.httpStatusCode)]);
  const text=records.flatMap(x=>[x.message,x.additionalDetails])
    .filter(x=>typeof x==='string').map(x=>x.slice(0,4096)).join('\n');
  // A bare 403, model rejection, or local file permission error does not
  // establish whether the plan or the workspace includes Codex.
  if (tags.some(x=>/^(?:codex_not_enabled|codex_access_disabled|codex_not_entitled|codex_not_available_for_plan)$/i.test(x)) ||
      /\b(?:access to codex|codex(?: access)?) (?:is |has been )?(?:(?:currently )?not enabled|disabled|not (?:included|available) (?:in|on|for) (?:your |this |the )?(?:current )?(?:chatgpt )?(?:plan|workspace|account|organization))\b/i.test(text) ||
      /\bto use codex\b[^.\n]{0,75}\bupgrade (?:your (?:chatgpt )?plan|to (?:plus|pro|business|team|enterprise))\b/i.test(text) ||
      /\b(?:you|your (?:account|workspace|organization)) (?:do not|does not|don't|doesn't) have access to codex\b(?![- ](?:models?|cli|mini|tools?|api)\b)/i.test(text) ||
      /(?:未开通|没有开通|未启用|无权使用)\s*Codex|Codex\s*(?:权限)?(?:尚未开通|未开通|未启用)/i.test(text))
    return issue('codex_not_enabled');
  if (tags.some(x=>limits.has(x))) return issue('codex_limit');
  if (tags.some(x=>['unauthorized','invalid_api_key','invalid_token','token_expired','not_logged_in'].includes(x)))
    return issue('codex_auth_required');
  for (const status of [401,403,429]) {
    if (codes.includes(status) || new RegExp('(?:\\b(?:http(?: status)?|status(?: code)?|last status)[: =]+|^)' + status + '\\b','i').test(text))
      return issue(status===401?'codex_auth_required':status===429?'codex_limit':'codex_access_denied');
  }
  if (/\b(?:usage limit (?:reached|exceeded)|hit your usage limit|rate limit (?:reached|exceeded)|exceeded your current quota|insufficient_quota|usage_limit_reached|out of (?:codex )?credits)\b/i.test(text))
    return issue('codex_limit');
  if (/\b(?:not logged in|login required|authentication required|please log in again|incorrect api key provided|refresh token has (?:expired|already been used))\b/i.test(text))
    return issue('codex_auth_required');
}

function cleanEnv() {
  const keys = ['HOME', 'USER', 'LOGNAME', 'PATH', 'TMPDIR', 'LANG', 'LC_ALL', 'SHELL'];
  return Object.fromEntries(keys.filter(k => process.env[k]).map(k => [k, process.env[k]]));
}

const disabledFeatures=['--disable', 'apps', '--disable', 'plugins', '--disable', 'computer_use', '--disable', 'browser_use'];
const disabledServers=['act','node_repl'];

// On a clean installation, overriding just .enabled creates a partial table
// with no transport. Probe bootstrap settings, never credentials or history.
// For a missing table supply a disabled, inert stdio command. Existing HTTP
// and stdio definitions keep their own transport and remain disabled.
async function serverArgs(bin,cwd,signal) {
  const absent=new Set();
  for(;;){
    const args=[...disabledFeatures,'-c','features.omit_app_server_notification_media=false',...disabledServers.flatMap(name=>[
      '-c',absent.has(name)
        ? 'mcp_servers.'+name+'={enabled=false,command="/usr/bin/false"}'
        : 'mcp_servers.'+name+'.enabled=false',
    ])];
    if(absent.size===disabledServers.length)return args;
    signal.throwIfAborted();
    const detail=await new Promise(resolve=>{
      const check=execFile(bin,['app-server','--print-startup-config',...args],{
        cwd,env:cleanEnv(),timeout:4000,maxBuffer:256*1024,signal,
      },(error,stdout)=>{
        if(!error)return resolve('');
        try{
          const info=JSON.parse(stdout)?.error;
          resolve(info?.code===-32600 && info.data?.reason==='configLoad' ? info.data.detail : '');
        }catch{resolve('');}
      });
      check.stdin?.on('error',()=>{});
      check.stdin?.end();
    });
    signal.throwIfAborted();
    const name=disabledServers.find(key=>!absent.has(key) &&
      typeof detail==='string' && detail.trim()==='invalid transport\nin `mcp_servers.'+key+'`');
    if(!name)return args;
    absent.add(name);
  }
}

function deny(method) {
  switch (method) {
    case commandRequest:
    case editRequest: return { result: { decision: 'decline' } };
    case permissionRequest: return { result: { permissions: {}, scope: 'turn' } };
    case 'mcpServer/elicitation/request': return { result: { action: 'decline' } };
    case 'item/tool/requestUserInput': return { result: { answers: {} } };
    default: return { error: { code: -32601, message: 'Unsupported request' } };
  }
}

const within = (cwd,path) => path===cwd || path.startsWith(cwd+sep);
const hasOnly = (o,keys) => o && typeof o==='object' && !Array.isArray(o) &&
  Object.keys(o).every(k=>keys.includes(k));
const itemId = value => typeof value==='string' && value.trim() && value.length<=512;

// Local, explicit paths only. Snapshot the real object before asking and
// compare it again immediately before sending the user's decision.
function snapshot(path,type='read') {
  if (type!=='cwd' && !isOwnerPath(path)) throw Error();
  const stat=lstatSync(path,{bigint:true,throwIfNoEntry:false});
  if (type==='add') {
    if (stat) throw Error();
    return snapshot(dirname(path),'cwd');
  }
  if (!stat || realpathSync(path)!==path) throw Error();
  if (stat.isDirectory() && type!=='file') return 'directory:'+stat.dev+':'+stat.ino;
  if (type!=='cwd' && stat.isFile() && stat.nlink===1n)
    return 'file:'+stat.dev+':'+stat.ino+':'+stat.ctimeNs+':'+stat.size;
  throw Error();
}

// Codex grants permissions for an entire turn or session, never a single
// read. Accept only an explicit read set. Entries and legacy lists must
// agree if both are present. Never echo a supplied permission profile.
function readSet(permissions) {
  if (!hasOnly(permissions,['network','fileSystem'])) return;
  const {network,fileSystem:fs}=permissions;
  if (network!=null && (!hasOnly(network,['enabled']) || ![false,null].includes(network.enabled))) return;
  if (!hasOnly(fs,['read','write','entries']) ||
      (fs.write!=null && (!Array.isArray(fs.write) || fs.write.length))) return;
  const read=fs.read??[], entries=fs.entries??[];
  if (![read,entries].every(a=>Array.isArray(a) && a.length<=8)) return;
  if (!entries.every(e=>hasOnly(e,['path','access']) && e.access==='read' &&
      hasOnly(e.path,['type','path']) && e.path.type==='path')) return;
  const listed=entries.map(e=>e.path.path);
  const paths=read.length ? read:listed;
  if (!paths.length || new Set(paths).size!==paths.length ||
      (read.length && listed.length && (read.length!==listed.length ||
        new Set(listed).size!==listed.length || listed.some(path=>!read.includes(path))))) return;
  const ids=paths.map(path=>snapshot(path));
  const detail=paths.map((path,i)=> (ids[i].startsWith('directory:')?'目录及全部子项 ':'文件 ')+path).join('\n');
  const fileSystem={read:read.length?[...read]:null,write:null};
  if (listed.length) fileSystem.entries=listed.map(path=>({access:'read',path:{type:'path',path}}));
  return {paths,ids,detail,fileSystem};
}

function offerApproval(method,p,cwd,patches) {
  if ((p.environmentId!=null && p.environmentId!=='local') || p.grantRoot!=null || p.networkApprovalContext!=null ||
      (p.scope!=null && (method!==permissionRequest || p.scope!=='turn')) ||
      (p.permissions!=null && method!==permissionRequest) ||
      (p.additionalPermissions!=null && method!==commandRequest)) return;
  const request={kind:'command',cwd,reason:typeof p.reason==='string'?p.reason:''};
  const ids=[];
  const offer={request,ids,result:{decision:'accept'}};
  if (method===editRequest) {
    // A grantRoot would grant write access beyond the displayed patch.
    const changes=patches.get(p.itemId);
    if (!changes?.length) return;
    request.kind='edit';
    request.command=changes.map(change=>{
      const {path,kind,diff}=change;
      if (!hasOnly(change,['path','kind','diff']) || !hasOnly(kind,['type','move_path']) ||
          !['add','update','delete'].includes(kind.type) || kind.move_path!=null ||
          typeof path!=='string'||!path || path.split(sep).includes('..') ||
          typeof diff!=='string' || !diff.trim()) throw Error();
      const target=absolute(cwd,path);
      ids.push(snapshot(target,kind.type==='add'?'add':'file'));
      if (!within(cwd,target)) request.external=true;
      return {add:'新建',update:'修改',delete:'删除'}[kind.type]+' '+target+'\n'+diff;
    }).join('\n');
    return offer;
  }
  const dir=p.cwd;
  if (typeof dir!=='string' || !isAbsolute(dir) || normalize(dir)!==dir) return;
  if (!within(cwd,dir)) {
    if (!isOwnerPath(dir)) return;
    request.external=true;
  }
  ids.push(snapshot(dir,'cwd'));
  request.cwd=dir;
  if (method===commandRequest) {
    // commandActions is best-effort metadata. Display the actual command and
    // retain single-use acceptance even if the server offers policy changes.
    if (![undefined,'command','humanCommand'].includes(p.kind) ||
        typeof p.command!=='string' || !p.command.trim() || (p.availableDecisions!=null &&
          (!Array.isArray(p.availableDecisions) || !p.availableDecisions.includes('accept')))) return;
    request.command=p.command;
    if (p.additionalPermissions==null) return offer;
  } else if (method!==permissionRequest || !itemId(p.itemId)) return;
  const grant=readSet(method===permissionRequest?p.permissions:p.additionalPermissions);
  if (!grant) return;
  ids.push(...grant.ids);
  if (grant.paths.some(path=>!within(cwd,path))) request.external=true;
  if (method===permissionRequest) {
    request.kind='read';
    request.scope='turn';
    request.command='仅本轮可多次读取，回合结束后失效。\n'+grant.detail;
    offer.result={permissions:{fileSystem:grant.fileSystem},scope:'turn'};
  } else request.command+='\n这条命令还申请读取\n'+grant.detail;
  return offer;
}

// One stdio server per operation. No public listener, shared sessions or shell interpolation.
export class Rpc {
  pending = new Map();
  seq = 0;
  stopping = false;
  constructor(bin, cwd, overrides, env=cleanEnv()) {
    this.child = spawn(bin, ['app-server','--listen','stdio://',...overrides], { cwd, env, stdio: ['pipe', 'pipe', 'ignore'] });

    this.exited = new Promise(resolve => this.child.once('close', resolve));
    const disconnected = () => this.fail(new Error('Codex 本地服务连接已断开'));
    this.child.on('error', disconnected);
    this.child.stdin.on('error', disconnected);
    this.child.stdout.on('error', disconnected);
    const input = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    input.on('error', disconnected);
    input.on('close', disconnected);
    input.on('line', line => {
      if (this.stopping) return;
      try { this.receive(JSON.parse(line)); }
      catch { this.fail(new Error('无法解析 Codex 响应')); }
    });
  }
  fail(error) {
    if (this.failure) return;
    this.failure = error;
    for (const req of this.pending.values()) req.reject(error);
    this.pending.clear();
    this.onFailure?.(error);
  }
  send(data) {
    if (!this.failure && !this.stopping) this.child.stdin.write(JSON.stringify(data) + '\n');
  }
  receive(packet) {
    const { id, method, result, error } = packet;
    if (method) {
      if (this.handle) this.handle(packet);
      else if (id != null) this.send({ id, ...deny(method) });
      return;
    }
    const req = this.pending.get(id);
    if (!req) return;
    this.pending.delete(id);
    // Keep the selected thread. Never retry a turn or expose server messages to chat.
    if (req.method === 'thread/resume' && error?.code === -32600 &&
        /\balready has an active writer\b/i.test(error.message)) req.reject(writerBusy());
    else if (req.method === 'turn/steer' && result === undefined && declinedSteer(error))
      req.resolve(steerDeclined);
    else if (error) {
      const {code}=error;
      const suffix=Number.isInteger(code) && code>=-32768 && code<=-32000 ? '（'+code+'）':'';
      req.reject(serviceIssue(error) ?? new Error('Codex ' + req.method + ' 失败'+suffix));
    } else req.resolve(result);
  }
  async call(method, params, timeout = 45000) {
    if (this.failure) throw this.failure;
    const id = ++this.seq;
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Codex ' + method + ' 超时')), timeout);
        this.pending.set(id, { method, resolve, reject });
        this.send({ id, method, params });
      });
    } finally {
      this.pending.delete(id);
      clearTimeout(timer);
    }
  }
  async init(capabilities) {
    await this.call('initialize', { capabilities, clientInfo: { name: 'feishu_local_codex', version: '1.0.0' } });
    this.send({ method: 'initialized', params: {} });
  }
  async close() {
    if (this.stopping) return this.exited;
    this.stopping = true;
    this.fail(new Error('Codex 会话已关闭'));
    this.child.stdin.end();
    const terminate = setTimeout(() => this.child.kill('SIGTERM'), 1500);
    const kill = setTimeout(() => this.child.kill('SIGKILL'), 3500);
    try { await this.exited; }
    finally { clearTimeout(terminate); clearTimeout(kill); }
  }
}

export function listParams(cwd) {
  return { cwd, currentAccountOnly: true, archived: false, sourceKinds: sources,
    sortKey: 'updated_at', sortDirection: 'desc', limit: 100 };
}

const sections = {wechat:'WechatCodex',feishu:'FeishuCodex'};

// Only the trusted attachment preparer supplies paths. Never interpret a
// path, URL or JSON object embedded in the user's text as a media request.
export function userInput(text, attachments, wechat, steering=false) {
  if (typeof text!=='string' || !text.trim()) throw new Error('请提供任务内容');
  if (!Array.isArray(attachments) || attachments.length>32 || attachments.some(a=>
      wechat?a?.channel==='feishu':a?.channel!=='feishu'||!['file','image'].includes(a.kind)))
    throw new Error('Codex 附件列表无效，未提交任务。');
  const input=[steering ? {type:'text',text,text_elements:[]} : {type:'text',text}];
  for (const attachment of attachments) {
    const {kind,path}=attachment??{};
    if (!['image','audio','file'].includes(kind) || typeof path!=='string' ||
        !isAbsolute(path) || normalize(path)!==path || /[\x00-\x1f\x7f]/.test(path))
      throw new Error('Codex 附件无效，未提交任务。');
    // Other files are referenced in the bridge's text, not a media item.
    if (kind!=='file') input.push({type:kind==='image'?'localImage':'localAudio',path});
  }
  return input;
}

const stages={fileChange:'修改文件',webSearch:'查询资料',imageView:'查看图片',imageGeneration:'生成图片',contextCompaction:'整理上下文'};
function stageName(item) {
  if (item.type!=='commandExecution') return Object.hasOwn(stages,item.type)?stages[item.type]:null;
  const actions=item.commandActions;
  if (Array.isArray(actions) && actions.length &&
      actions.every(a=>['read','listFiles','search'].includes(a?.type))) return '检查文件';
  const cmd=typeof item.command==='string'?item.command.slice(0,1024):'';
  if (/\b(?:pytest|jest|vitest|xctest|unittest|ctest|test(?:Debug|Release)?UnitTest|test)\b/i.test(cmd)) return '测试';
  if (/\b(?:xcodebuild|make|ninja|cmake|build|assemble\w*|bundle(?:Debug|Release)|archive)\b/i.test(cmd)) return '构建';
  if (/\b(?:cat|ls|head|tail|rg|grep|find|stat|sed|wc|du)\b/.test(cmd)) return '检查文件';
  return '运行命令';
}
function stageStatus(item) {
  if (item.type==='imageGeneration' && item.failure!=null) return 'failed';
  if (item.status==='declined' || item.status==='blocked') return 'blocked';
  if (item.status==='failed' || (Number.isInteger(item.exitCode)&&item.exitCode!==0)) return 'failed';
  if (item.status==='completed' || item.exitCode===0 ||
      (item.status==null && ['webSearch','imageView','contextCompaction'].includes(item.type))) return 'completed';
  return 'unknown';
}

// Sections control sidebar placement only. Never move a desktop conversation
// selected through /继续 merely because it was read or resumed from this app.
async function findSection(rpc, name) {
  let cursor;
  const seen = new Set();
  for(let n=0;n<10;n++){
    const page=await rpc.call('threadSection/list',{limit:100,cursor},3500);
    if(!Array.isArray(page?.data))throw Error('section list unavailable');
    const section=page.data.find(row=>row?.name===name);
    if(section)return section;
    if(!page.nextCursor)return null;
    if(seen.has(page.nextCursor))break;
    cursor=page.nextCursor;seen.add(cursor);
  }
  throw Error('section list truncated');
}

async function groupCreatedThread(rpc, threadId, name) {
  let section=await findSection(rpc,name);
  if(!section) ({section}=await rpc.call('threadSection/create',{name},3500));
  if(section?.name!==name||typeof section.id!=='string'||!section.id)throw Error('section unavailable');
  await rpc.call('thread/section/move',{threadId,sectionId:section.id},3500);
}

async function checkedThread(rpc,cwd,threadId) {
  const { data } = await rpc.call('thread/list', { ...listParams(cwd), includedThreadIds: [threadId] });
  const match = data.find(t => t.id === threadId && t.cwd === cwd);
  if (!match) throw new Error('当前账号或项目中没有此会话');
  if (match.status?.type === 'active') throw writerBusy();
  return match;
}

async function completedHead(rpc,cwd,threadId) {
  // A stdio server may see a desktop-owned thread as notLoaded even when
  // someone else holds the writer. Inspect the last stored turn without items.
  const match=await checkedThread(rpc,cwd,threadId);
  if(!['idle','notLoaded'].includes(match.status?.type)) throw writerBusy();
  const page=await rpc.call('thread/turns/list',{
    threadId,sortDirection:'desc',limit:1,itemsView:'notLoaded',
  });
  const head=page?.data?.[0];
  if(head?.status!=='completed'||typeof head.id!=='string'||!head.id||
      (head.itemsView!=null && head.itemsView!=='notLoaded'))throw writerBusy();
  return head.id;
}

export function validateThread(info,cwd,original,forked,requested) {
  const { thread, sandbox } = info;
  if (typeof thread?.id!=='string'|| !thread.id || thread.cwd !== cwd || info.cwd !== cwd ||
      (original && !forked && thread.id !== original) ||
      (forked && (thread.id===original || thread.forkedFromId!==original || thread.status?.type!=='idle')))
    throw new Error('Codex 会话或项目路径不匹配，已停止');
  if (thread.status?.type === 'active') throw writerBusy();
  // A server may restrict an automatic request to human review. Keep that
  // restriction for the turn. Never silently upgrade a manual session.
  const review=info.approvalsReviewer==='user'?manual:
    requested===automatic && ['auto_review','guardian_subagent'].includes(info.approvalsReviewer)?automatic:null;
  const roots=info.runtimeWorkspaceRoots;
  // A restored thread may inherit e.g. a desktop visualization directory
  // even with an empty sandbox_workspace_write.writable_roots override.
  // Check both independent sets of roots before sending any user input.
  let reason;
  if (!review || info.approvalPolicy !== review.approvalPolicy) reason='未按要求启用操作审批';
  else if (sandbox?.type !== 'workspaceWrite' || sandbox.networkAccess !== false)
    reason='未启用断网的工作区写入沙箱';
  else if (!Array.isArray(roots) || roots.length!==1 || roots[0]!==cwd ||
      !Array.isArray(sandbox.writableRoots) || sandbox.writableRoots.some(root => root !== cwd))
    reason='无法确认写入范围仅限当前项目';
  if (reason) {
    const error=issue('codex_policy_mismatch');
    error.message='Codex '+reason+'，本次任务未发送。已保留原会话，请在 Mac 上检查 Codex 版本和项目权限。';
    throw error;
  }
  return {id:thread.id,forked,review};
}

// developerInstructions replaces the configured instructions. If we cannot
// read the effective project setting, keep the normal turn unmodified.
async function feedbackInstructions(rpc, cwd, feedback, fileInstructions, assistantInstructions) {
  const cue=typeof feedback?.commentary==='function' ? feedback.instructions : undefined;
  const instructions=[cue,fileInstructions,assistantInstructions].filter(s=>typeof s==='string'&&s.trim()).join('\n\n');
  if (!instructions) return;
  const {config} = await rpc.call('config/read',{cwd,includeLayers:false},1000).catch(()=>null) || {};
  if (!config || typeof config !== 'object' || Array.isArray(config)) return;
  const existing = config.developer_instructions;
  if (existing != null && typeof existing !== 'string') return;
  return existing ? existing + '\n\n' + instructions : instructions;
}

async function openThread(rpc, cwd, threadId, allowFork, signal, review, developerInstructions) {
  const params = {
    cwd, runtimeWorkspaceRoots:[cwd], ...review, sandbox: 'workspace-write', developerInstructions,
    config: { 'sandbox_workspace_write.network_access': false, 'sandbox_workspace_write.writable_roots': [] },
  };
  if(!threadId){
    const info=await rpc.call('thread/start',params);
    return validateThread(info,cwd,null,false,review);
  }
  const match=await checkedThread(rpc,cwd,threadId);
  let info;
  try {
    info=await rpc.call('thread/resume',{...params,threadId,excludeTurns:true});
  } catch (error) {
    // Only this exact resume refusal occurs before turn/start. Never retry a
    // prompt, fall back to a blank chat, or take ownership of the other writer.
    if (!allowFork || error.code!=='writer_busy' ||
        !['idle','notLoaded'].includes(match.status?.type)) throw error;
    let lastTurnId;
    try {
      lastTurnId=await completedHead(rpc,cwd,threadId);
      signal.throwIfAborted();
      info=await rpc.call('thread/fork',{...params,threadId,lastTurnId,excludeTurns:true});
    } catch (e) {
      signal.throwIfAborted();
      if (Object.hasOwn(issues,e?.code)) throw e;
      throw writerBusy();
    }
    const opened=validateThread(info,cwd,threadId,true,review);
    // Refuse a moving source even if a fork was successfully created.
    if(await completedHead(rpc,cwd,threadId)!==lastTurnId)throw writerBusy();
    return opened;
  }
  return validateThread(info,cwd,threadId,false,review);
}

// Deltas carry no phase. Only an explicit terminal assistant item can open
// a live preview. The existing completed-turn path remains authoritative.
function answerPreview(emit) {
  let id, shown = '', previewed = false, complete = false, closed = false;
  const excluded = new Set();
  function close() {
    if (closed) return;
    closed = true;
    if (previewed) emit('');
  }
  function append(delta) {
    if (!delta) return;
    if (shown.length + delta.length > 128000) return close();
    shown += delta;
    if (previewed || delta.trim()) {
      previewed = true;
      emit(shown);
    }
  }
  function publish(text) {
    if (!text.startsWith(shown)) return close();
    append(text.slice(shown.length));
  }
  function observe(item, stage, approving) {
    if (closed || typeof item?.id !== 'string' || !item.id.trim() || item.id.length > 512) return;
    if (stage === 'snapshot' && item.id !== id) return;
    if (item.type !== 'agentMessage' || approving || item.phase !== 'final_answer') {
      if (item.id === id) return close();
      // Some providers first supply the phase on item/completed. Wait for the
      // verified whole text in that case, never replay the preceding deltas.
      if (stage === 'start' && item.phase == null && item.type === 'agentMessage' && !approving) return;
      if (excluded.size >= 4096) return close();
      excluded.add(item.id);
      return;
    }
    if (excluded.has(item.id)) return;
    if (id && id !== item.id) return close();
    id = item.id;
    if (stage === 'start') {
      if (complete) return;
      if (typeof item.text === 'string' && item.text) publish(item.text);
      return;
    }
    if (typeof item.text !== 'string' || !item.text.trim() || (complete && item.text !== shown)) return close();
    complete = true;
    if (stage !== 'snapshot') publish(item.text);
    else if (!item.text.startsWith(shown)) close();
  }
  return {
    observe, close,
    hide(itemId) { if (id && itemId === id) close(); },
    delta(p, approving) {
      if (!id || closed || complete || p.itemId !== id) return;
      if (approving || (p.phase != null && p.phase !== 'final_answer') ||
          typeof p.delta !== 'string') return close();
      append(p.delta);
    },
    verify(text) {
      if (shown && !text.startsWith(shown.trim())) close();
    },
  };
}

// The app-server also emits turn/moderationMetadata for successful prompt
// checks. Admit only that complete, explicitly non-blocking envelope. Any
// additional decision, unrecognized format or earlier block stays closed.
export function clearPromptCheck(metadata) {
  const object=x=>x!=null&&typeof x==='object'&&!Array.isArray(x);
  const allowed=(x,keys)=>object(x)&&Object.keys(x).every(k=>keys.includes(k));
  if (!allowed(metadata,['prompt','generation','tool_call','tool_response','commentary'])||
      !allowed(metadata.prompt,['omnimod'])) return false;
  if (Object.entries(metadata).some(([key,value])=>key!=='prompt'&&!allowed(value,[]))) return false;
  const check=metadata.prompt.omnimod;
  return allowed(check,['protection_type','outputs'])&&typeof check.protection_type==='string'&&
    Array.isArray(check.outputs)&&check.outputs.length>0&&check.outputs.every(output=>
      allowed(output,['results','is_blocked'])&&output.is_blocked===false&&
      Array.isArray(output.results)&&output.results.length>0&&
      output.results.every(result=>allowed(result,['category_flags'])&&Object.hasOwn(result,'category_flags')));
}

export function isPublic(message) {
  const mod=message.moderation;
  return message.hidden !== true && message.delivery == null && message.questions == null &&
      (mod == null || (mod.moderated === false && (mod.display == null || mod.display.mode === 'show')));
}

export function execute(rpc, { returnTurnId=false, readOnlyReply=false, member, threadId, cwd, input, wechat, onTool, onStage, onCommentary, onAnswerReady, onAnswerDelta, review, onReview, onApproval, onPermissionIssue, onProgress, onRetry, onSteerReady, signal }) {
  return new Promise((resolve, reject) => {
    let turnId, done = false, approving = false, lastProgress = 0;
    let retryReported = false, awaitingProgress = false, terminalIssue, permissionIssue;
    let commentaryOpen = typeof onCommentary === 'function';
    const startedAt = Date.now();
    const seenCommentary = new Set();
    const early = [];
    const reviewCompleted='item/autoApprovalReview/completed';
    const answers = new Map();
    const images = turnImages(member ? member.imageWorkspace : {cwd,check:()=>!readOnlyReply},isPublic);
    const hidden = new Set();
    const pendingSteers = new Set();
    const usedCalls = new Set();
    const tools = new Map();
    const patches = new Map();
    function steer(message, attachments=[]) {
      if (done || signal.aborted || !turnId) return Promise.resolve('defer');
      let followup;
      try { followup=userInput(message,attachments,wechat,true); }
      catch { return Promise.resolve('defer'); }
      const pending = rpc.call('turn/steer', {
        threadId, expectedTurnId: turnId,
        input: followup,
      }, 5000).then(
        result => result === steerDeclined ? 'defer' : result?.turnId === turnId ? 'accepted' : 'unknown',
        () => 'unknown'
      );
      pendingSteers.add(pending);
      pending.then(() => pendingSteers.delete(pending));
      return pending;
    }
    // Status observers must never block a turn or receive server diagnostics.
    function report(callback, ...args) {
      try { Promise.resolve(callback?.(...args)).catch(() => {}); } catch {}
    }
    let ready=false;
    function answerReady() {
      if (ready) return;
      ready=true;
      report(onAnswerReady);
    }
    const preview = typeof onAnswerDelta === 'function' ? answerPreview(text=>{
      if(images.internal(text))preview.close();
      else report(onAnswerDelta,text);
    }) : null;
    // A hidden item stays hidden even if a later snapshot omits its flags.
    // Apply this before both preview and final-answer collection on either channel.
    function visible(message, id) {
      if (hidden.has(id)) return false;
      if (isPublic(message)) return true;
      hidden.add(id);
      answers.delete(id);
      preview?.hide(id);
      return false;
    }
    // Match server IDs only within this validated turn. The channel gets a
    // fresh opaque ID and a fixed label, never a command, path or tool output.
    const observer=wechat?onTool:onStage;
    function toolStarted(item) {
      if (!observer || typeof item?.id!=='string' || !item.id || item.id.length>512 ||
          typeof item.type!=='string' || tools.has(item.id) || tools.size>=4096) return;
      const name=stageName(item);
      if (!name) return;
      if (!isPublic(item) || (wechat && item.status==='pending')) return;
      const tool={id:randomUUID(),name,type:item.type};
      tools.set(item.id,tool);
      report(observer,{id:tool.id,phase:'start',name,status:'unknown'});
    }
    function toolEnded(key,tool,status) {
      tools.set(key,null); // prevent duplicate notifications from restarting this tool
      report(observer,{id:tool.id,phase:'end',name:tool.name,status});
    }
    function progress(status) {
      awaitingProgress = false;
      lastProgress = Date.now();
      report(onProgress, status);
    }
    function finish(error) {
      if (done) return;
      done = true;
      for (const [key,tool] of tools) if (tool) toolEnded(key,tool,'unknown');
      tools.clear();
      rpc.handle = rpc.onFailure = undefined;
      signal.removeEventListener('abort', abort);
      report(onSteerReady, null);
      if (error) { preview?.close(); return reject(error); }
      const reply = [...answers.values()].join('\n\n').trim();
      preview?.verify(reply);
      // turn/completed may arrive before the last turn/steer reply on stdio.
      // Keep reading responses until it settles, without accepting new input.
      Promise.all(pendingSteers).then(()=>images.finish(rpc,threadId,turnId,signal,reply)).then(result=>{
        if (!result.text) return reject(terminalIssue ?? permissionIssue ?? new Error('Codex 本轮结束但未返回可展示的答复'));
        resolve(returnTurnId ? {...result,turnId} : result);
      },reject);
    }
    async function abort() {
      preview?.close();
      if (turnId) {
        try { await rpc.call('turn/interrupt', { threadId, turnId }, 3000); } catch {}
      }
      finish(signal.reason);
    }
    async function approve({ method, id, params: p }) {
      const no = () => rpc.send({ id, ...deny(method) });
      if (readOnlyReply) return no();
      if (member && method==='item/tool/call') {
        const call=p.callId;
        if (approving || signal.aborted || p.threadId!==threadId || p.turnId!==turnId ||
            p.namespace!=null || p.tool!=='workspace_command' || typeof call!=='string' || !call ||
            usedCalls.size>=128 || usedCalls.has(call)) return no();
        usedCalls.add(call);
        approving=true;
        let output={success:false,text:'工作区操作未执行。'};
        const key=randomUUID(),name='运行命令';
        report(observer,{id:key,phase:'start',name,status:'unknown'});
        try { output=await member.command(p.arguments); }
        catch { /* do not disclose host paths or errors */ }
        finally { approving=false; }
        report(observer,{id:key,phase:'end',name,status:output.success?'completed':'failed'});
        if (!done && !signal.aborted) rpc.send({id,result:{success:output.success,
          contentItems:[{type:'inputText',text:output.text}]}});
        return;
      }
      if (member || !onApproval || approving || signal.aborted || p.threadId!==threadId || p.turnId!==turnId ||
          ![commandRequest,permissionRequest,editRequest].includes(method)) return no();
      const unsupported=()=>{
        if (!permissionIssue) {
          permissionIssue=issue('codex_permission_unsupported');
          report(onPermissionIssue,permissionIssue.code);
        }
        no();
      };
      let offered;
      try { offered=offerApproval(method,p,cwd,patches); } catch { return unsupported(); }
      if (!offered) return unsupported();
      approving = true;
      let yes;
      try {
        yes = await onApproval({...offered.request});
      } catch { yes = false; }
      finally { approving = false; }
      if (done || signal.aborted || yes !== true) return no();
      try {
        const current=offerApproval(method,p,cwd,patches);
        if (!current || JSON.stringify(current)!==JSON.stringify(offered)) return unsupported();
      } catch { return unsupported(); }
      if (method===editRequest) patches.set(p.itemId,null);
      rpc.send({id,result:offered.result});
    }
    function completedCommentary(item) {
      if (!commentaryOpen || done || signal.aborted || typeof item.id !== 'string' ||
          !item.id.trim() || item.id.length > 512 || seenCommentary.size >= 1024 ||
          seenCommentary.has(item.id)) return;
      // A hidden or paused item cannot reappear via a duplicate completion.
      seenCommentary.add(item.id);
      if (approving || typeof item.text !== 'string' || !item.text.trim() || images.internal(item.text)) return;
      if (awaitingProgress) progress('正在生成回复');
      report(onCommentary, item.text.trim());
    }
    function itemCompleted(item, live = false) {
      if (item?.type==='imageGeneration') {
        preview?.close();
        images.observe(item,true);
      }
      const tool=tools.get(item?.id);
      if (tool && item.type===tool.type) toolEnded(item.id,tool,stageStatus(item));
      if (item?.type !== 'agentMessage') return;
      // Only a live, completed public message is eligible. Never replay
      // turn/completed snapshots or use a progress note as the final answer.
      if (item.phase === 'commentary') {
        if (live) completedCommentary(item);
        return;
      }
      if (item.phase != null && item.phase !== 'final_answer') return;
      if (item.phase === 'final_answer') commentaryOpen = false;
      if (typeof item.text === 'string') {
        answers.set(item.id, item.text);
        if (awaitingProgress && item.text.trim()) progress('正在生成回复');
      }
    }
    function handle(packet) {
      const { method, id, params: p = {} } = packet;
      if (done) return;
      if (p.threadId !== threadId) {
        if (id != null) rpc.send({ id, ...deny(method) });
        return;
      }
      if (!turnId) {
        if (id != null || method===reviewCompleted || method==='turn/moderationMetadata' ||
            method === 'error' ||
            ['item/started', 'item/completed', 'item/agentMessage/delta', 'turn/completed'].includes(method))
          early.push(packet);
        return;
      }
      if (id != null) { void approve(packet); return; }
      if (method === 'turn/completed' && p.turn?.id === turnId && (p.turnId==null || p.turnId===turnId)) {
        // Drop queued progress before pending steers and sidebar updates drain.
        answerReady();
        if (signal.aborted) return finish(signal.reason);
        for (const item of p.turn.items || []) {
          if (item?.type === 'agentMessage' && !visible(item,item.id)) continue;
          preview?.observe(item,'snapshot',approving);
          itemCompleted(item);
        }
        if (p.turn.status === 'interrupted') return finish(new Error('Codex 任务已中断'));
        if (p.turn.status !== 'completed')
          return finish(serviceIssue(p.turn.error) ?? terminalIssue ?? permissionIssue ?? new Error('Codex 任务执行失败'));
        return finish();
      }
      if (p.turnId !== turnId || signal.aborted) return;
      if (method==='item/started' && p.item?.type==='imageGeneration') {
        preview?.close();
        images.observe(p.item,false);
      }
      const restrictedEvent=method==='turn/moderationMetadata'&&p.metadata!=null&&!clearPromptCheck(p.metadata);
      if (restrictedEvent) images.block();
      if (!member && onApproval && ['item/started','item/completed'].includes(method) && itemId(p.item?.id)) {
        const item=p.item;
        // Bind a patch approval to the exact in-progress item. A replacement,
        // duplicate or completed item invalidates a pending decision.
        if (patches.has(item.id)) patches.set(item.id,null);
        else if (item.type==='fileChange' && patches.size<128) {
          const ok=method==='item/started' && item.status==='inProgress' && isPublic(item) &&
            Array.isArray(item.changes) && JSON.stringify(item.changes).length<=4096;
          patches.set(item.id,ok?item.changes:null);
        }
      }
      if (commentaryOpen) {
        // Delayed completions cannot issue cosmetic actions after approval,
        // moderation, or the beginning of a final answer. Older servers have
        // no completion timestamp, but still require the exact live turn.
        const delta=method==='item/agentMessage/delta';
        const message=(method==='item/started'||method==='item/completed') && p.item?.type==='agentMessage';
        if (restrictedEvent ||
            (message && (p.item.phase==='final_answer' || (method==='item/completed' && p.item.phase==null))) ||
            (delta && p.phase==='final_answer')) commentaryOpen=false;
        const at=p.completedAtMs, now=Date.now();
        const expired=method==='item/completed' && at!==undefined &&
          (!Number.isSafeInteger(at) || at<Math.max(startedAt-2000,now-30000) || at>now+2000);
        if ((message || delta) && (approving || expired) && seenCommentary.size<1024)
          seenCommentary.add(delta ? p.itemId : p.item.id);
      }
      if ((method === 'item/started' || method === 'item/completed') &&
          p.item?.type === 'agentMessage' && !visible(p.item,p.item.id)) return;
      if (method === 'item/agentMessage/delta' && !visible(p,p.itemId)) return;
      if (!approving && (
          (['item/started','item/completed'].includes(method) && p.item?.type==='agentMessage' &&
            p.item.phase==='final_answer' && itemId(p.item.id)) ||
          (method==='item/agentMessage/delta' && p.phase==='final_answer' && itemId(p.itemId)))) answerReady();
      if (preview) {
        if (method === 'item/started') preview.observe(p.item,'start',approving);
        if (method === 'item/completed') preview.observe(p.item,'complete',approving);
        if (method === 'item/agentMessage/delta') preview.delta(p,approving);
        if (restrictedEvent) preview.close();
      }
      if (method===reviewCompleted && review===automatic) {
        // Notifications are final outcomes, never permission to retry a command.
        const status=p.review?.status;
        if (['approved','denied','timedOut','aborted'].includes(status)) report(onReview,status);
        return;
      }
      if (method === 'error' && p.willRetry === false) terminalIssue = serviceIssue(p.error);
      if (method === 'error' && p.willRetry === true && !retryReported) {
        // The server owns the retry. Never submit another turn/start here.
        retryReported = awaitingProgress = true;
        report(onRetry);
      }
      if (awaitingProgress && method === 'item/agentMessage/delta' &&
          typeof p.delta === 'string' && p.delta.trim()) progress('正在生成回复');
      if (method === 'item/completed') itemCompleted(p.item, true);
      if (method === 'item/started') toolStarted(p.item);
      if (method === 'item/started' && Object.hasOwn(events, p.item?.type) && isPublic(p.item) &&
          (awaitingProgress || Date.now() - lastProgress >= 15000)) progress(events[p.item.type]);
    }
    rpc.onFailure = finish;
    rpc.handle = handle;
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) return finish(signal.reason);
    rpc.call('turn/start', {
      threadId, cwd, ...review,
      ...(readOnlyReply ? {environments:[],runtimeWorkspaceRoots:[],sandboxPolicy:{type:'readOnly',networkAccess:false}}
        : member ? {environments:[],runtimeWorkspaceRoots:[],permissions:member.profile}
        : {runtimeWorkspaceRoots:[cwd],sandboxPolicy:{type:'workspaceWrite',writableRoots:[],networkAccess:false}}),
      input,
    }).then(({ turn }) => {
      if (done) return;
      if (typeof turn?.id !== 'string' || !turn.id) return finish(new Error('Codex 未返回本轮标识'));
      turnId = turn.id;
      const active=turn.status==null || turn.status==='inProgress';
      if (!active) {
        commentaryOpen = false;
        preview?.close();
      }
      for (const packet of early) {
        if (!active && packet.id!=null) rpc.send({id:packet.id,...deny(packet.method)});
        else handle(packet);
      }
      early.length = 0;
      if (!done && ['failed','interrupted'].includes(turn.status)) handle({method:'turn/completed',params:{threadId,turn}});
      if (!done && !signal.aborted && active) report(onSteerReady, steer);
    }).catch(finish);
  });
}

export class Codex {
  #active = new Set();
  #starting = new Set();
  constructor({ bin, channel }) {
    this.section=Object.hasOwn(sections,channel)?sections[channel]:null;
    if (!isAbsolute(bin)) throw new Error('需要提供 Codex 可执行文件的绝对路径');
    this.bin = bin;
  }
  async withServer(dir, signal, fn, capabilities) {
    if (!isAbsolute(dir)) throw new Error('需要指定绝对项目路径');
    const cwd = await realpath(dir);
    signal.throwIfAborted();
    const controller=new AbortController();
    this.#starting.add(controller);
    let args;
    try { args=await serverArgs(this.bin,cwd,AbortSignal.any([signal,controller.signal])); }
    finally {this.#starting.delete(controller);}
    signal.throwIfAborted();
    const rpc = new Rpc(this.bin, cwd,args);
    this.#active.add(rpc);
    const stop = () => { if (!rpc.handle) void rpc.close(); };
    signal.addEventListener('abort', stop, { once: true });
    try {
      await rpc.init(capabilities);
      return await fn(rpc, cwd);
    } catch (error) {
      signal.throwIfAborted();
      throw error;
    } finally {
      signal.removeEventListener('abort', stop);
      await rpc.close();
      this.#active.delete(rpc);
    }
  }
  async list(cwd,{sectionOnly=false,search=false}={}) {
    return this.withServer(cwd, AbortSignal.timeout(60000), async (rpc, dir) => {
      const params=listParams(dir);
      if(sectionOnly){
        if(!this.section)return [];
        const section=await findSection(rpc,this.section);
        if(!section?.id)return [];
        params.sectionId=section.id;
      }
      const rows=[], ids=new Set(), seen=new Set();
      for(let page=0;page<(search===true?5:1);page++){
        const {data,nextCursor}=await rpc.call('thread/list',params);
        for(const t of data.slice(0,params.limit)){
          if(t?.cwd!==dir || !t.id || t.archived===true || (sectionOnly&&t.section?.id!==params.sectionId))continue;
          if(search===true){
            if(ids.has(t.id))continue;
            ids.add(t.id);
            rows.push(searchRow(t.id,dir,t.updatedAt,t.name,t.preview));
          }else{
            rows.push({id:t.id,title:(t.name||t.preview||'未命名会话').replace(/\s+/g,' ').slice(0,80),
              updatedAt:t.updatedAt,cwd:dir});
          }
        }
        if(typeof nextCursor!=='string'||!nextCursor.trim()||seen.has(nextCursor))break;
        seen.add(nextCursor);
        params.cursor=nextCursor;
      }
      return rows.sort((a,b)=>b.updatedAt-a.updatedAt);
    });
  }
  async run({ cwd, threadId, text, attachments=[], onTool, onStage, onCommentary, feishuFeedback, wechatFeedback, fileInstructions, assistantInstructions, onAnswerReady, onAnswerDelta, autoReview, onReview, onApproval, onPermissionIssue, onProgress, onRetry, onSteerReady, signal, onFork }) {
    const wechat=this.section===sections.wechat;
    const input=userInput(text,attachments,wechat);
    const limit = AbortSignal.timeout(4 * 3600000);
    const cancel = signal ? AbortSignal.any([signal, limit]) : limit;
    return this.withServer(cwd, cancel, async (rpc, dir) => {
      const requested=wechat && autoReview===true ? automatic : manual;
      const hints=wechat ? wechatFeedback : this.section===sections.feishu ? feishuFeedback : undefined;
      const instructions=await feedbackInstructions(rpc,dir,hints,this.section?fileInstructions:undefined,this.section?assistantInstructions:undefined);
      cancel.throwIfAborted();
      const {id,forked,review}=await openThread(rpc,dir,threadId,!!this.section,cancel,requested,instructions);
      cancel.throwIfAborted();
      if(requested===automatic)onReview?.(review===automatic?'active':'manual');
      if(forked) await onFork?.(id);
      cancel.throwIfAborted();
      const answer=await execute(rpc,{threadId:id,cwd:dir,input,wechat,onStage,
        onTool:onTool??wechatFeedback?.toolStarted,onAnswerReady:wechat||feishuFeedback?onAnswerReady:undefined,
        onCommentary:instructions && hints?.commentary ? text=>hints.commentary(text) : wechat&&!hints ? onCommentary : undefined,
        onAnswerDelta:this.section===sections.feishu?onAnswerDelta:undefined,
        review,onReview,onApproval,onPermissionIssue,onProgress,onRetry,onSteerReady,signal:cancel});
      if(forked) answer.forked=true;
      // A fresh thread may not be persisted until after its first turn.
      if(this.section && (!threadId||forked) && !cancel.aborted){
        try {await groupCreatedThread(rpc,id,this.section);}
        catch {answer.sectionFailed=true;}
      }
      return answer;
    },{experimentalApi:true}); // runtimeWorkspaceRoots requires this capability.
  }
  async close() {
    for(const c of this.#starting)c.abort(new Error('Codex 会话已关闭'));
    await Promise.all([...this.#active].map(rpc => rpc.close()));
  }
}
