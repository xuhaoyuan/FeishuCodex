import {shortcuts} from './lark-chat.mjs';

// Never interpolate a workspace, account, thread, file or message into the
// introduction. The transport decides when a new binding can receive it.
function inputs({channel,engine,inbox}){
  if(channel==='wechat')return engine==='codex'
    ?'可以发文字、语音、截图或文件。'
    :'可以发文字、语音、截图、PDF 或纯文本附件。';
  return !inbox?'请发文字提问。':engine==='codex'?'可以发文字、截图或文件。':'可以发文字、截图、PDF 或纯文本附件。';
}

function scope({member}){
  switch(member?.access){
    case 'private':return '仅限你的专属工作区。';
    case 'shared':return '可切换共享工作区，操作仅限当前目录。';
    case 'owner':return '已授予主账号权限，操作可能影响工作区外的文件。';
    default:return '';
  }
}

export function welcomeText(route){
  return [
    route.routeName+(route.channel==='wechat'&&route.engine==='codex'?'\n微信已连接，发一句话就可以开始。':' 已连接'),
    inputs(route)+'我能回答问题、整理资料，也能处理工作区里的文件。',
    '试试发「帮我列一份周末出行清单，按用途分类」。',
    scope(route),
    '/状态 看进度  ·  /会话 续聊  ·  /帮助 看全部用法',
  ].filter(Boolean).join('\n');
}

export function engineSwitchedText(route){
  const agy=route.engine==='antigravity';
  const mode=route.protectedMember
    ? scope(route)
    : agy
      ? (route.autoReview?'当前默认开启自动审批（Auto），必要时仍会请你确认。':'当前使用默认审批，发 /自动审批 可随时切换。')
      : (route.channel==='wechat'&&route.autoReview?'当前已开启自动审批，必要时仍会请你确认。':'');
  return [
    '已切换至 '+route.engineName+'，连接已就绪。',
    '后续消息将由 '+route.engineName+' 处理，两种智能体的历史对话会分别保留。',
    mode,
    '发 /状态 查看当前配置，发 /帮助 查看全部用法。',
  ].filter(Boolean).join('\n');
}

// Keep the issued controls and callback names of the original Feishu menu.
// The full guide is one tap away, with the same text used on card failure.
export function helpMenu(route){
  const menu=shortcuts(route.engineName);
  menu.subtitle=inputs(route)+'任务中也可以补充要求。';
  const sessions=menu.rows.find(row=>row.action==='sessions');
  sessions.detail+='   ·   /继续 编号'+(route.engine==='antigravity'?'   ·   /分支':'');
  menu.rows.push({title:'回复显示',detail:'/流式 开启或关闭   ·   /进度 自动或关闭'});
  if(route.assistant)menu.rows.unshift({title:'私人助理',detail:'/助理 会话   ·   /待办   ·   /回复 编号 内容'});
  menu.note='点「完整说明」或发 /指令 查看用法。仅限本人私聊，请勿发送密码、密钥或验证码。';
  return menu;
}

export function helpText(route){
  const {channel,engine,member,protectedMember,panels,inbox,reviewStore}=route;
  const wechat=channel==='wechat',agy=engine==='antigravity';
  const section=(...lines)=>lines.filter(Boolean).join('\n');
  return [
    section(route.routeName+' · 仅限本人私聊',inputs(route)+
      (inbox?(member?'可引用本账号当前对话中能核对的消息追问。':'可引用当前对话中能核对的消息追问。'):''),
      panels&&'/菜单 打开快捷操作卡片，或发 /指令 查看这份说明。'),
    route.assistant&&section('【私人助理】',route.assistant.modeLabel,
      (route.channel==='wechat'&&route.engine==='codex'?'发 /分工 查看负责的项目':'可按需查询已配置的工作区')+(route.engine==='antigravity'?'（仅 Antigravity CLI 会话，不含桌面版与编辑器聊天）':'')+'。直接说「汇总最近会话进度」或指定要回复的会话。',
      '/助理 会话　查看最近的 '+(route.engine==='antigravity'?'Antigravity CLI':'Codex')+' 会话',
      '/待办　查看重要问题。发 /回复 编号 内容 或 /忽略 编号'),
    section('【任务】',
      protectedMember?'直接发消息交代任务，补充要求会在本轮正常结束后处理。':
        '直接发消息交代任务。中途可以补充要求，赶不上本轮的会在本轮正常结束后处理。',
      '/状态　查看当前工作区、会话和进度',
      '/停止　中断任务并清空待处理消息，已开始的上传无法撤回',
      '/结果　取回当前对话上一条文字答复，最多保留 30 分钟'),
    section('【工作区与会话】',scope(route),
      '/项目　查看可用工作区，可加关键词筛选',
      member?.access!=='private'&&'/切换 编号　选择工作区，也可用完整名称',
      member?'/会话 或 /分区　只列出本账号在当前工作区与该智能体的对话，可加关键词':
        '/会话　查看当前工作区的最近对话，可加关键词',
      !member&&'/分区　只看当前渠道分组中的会话，可加关键词',
      panels&&'/搜索 关键词　搜索会话标题和预览，多个词用空格隔开',
      '/继续 编号　接着聊，列表 10 分钟内有效',
      '/新建　下一条消息开始新对话',
      agy&&!protectedMember&&'/额度　查看当前会话上下文与账号剩余额度（不消耗模型调用）',
      agy&&!protectedMember&&'/模型　查看或切换模型；/思考 可调整思考档位',
      agy&&!protectedMember&&'/分支　从当前对话另开分支，需本机版本支持',
      agy&&!protectedMember&&'这里的会话不包含 Antigravity 桌面版和编辑器中的聊天。'),
    section('【文件与审批】',
      agy&&inbox&&'可发 UTF-8 文本（txt、md、csv、json、log，合计最多 64 KiB）、截图（单张最多 4 MiB）、PDF（最多 8 MiB）'+(wechat?'或语音':'')+(protectedMember?'给我处理。':'给我临时分析，不调用电脑工具，追问请重新附文件。'),
      !agy&&protectedMember&&'可发 PNG、JPG、GIF、WebP 图片、微信语音、PDF（每批 8 MiB、12 页以内）和 UTF-8 纯文本（TXT、MD、CSV、JSON、LOG）。',
      '直接说「把报告发给我」或「画一张图发给我」，合规的文件和图片会直接发给你（每轮最多 5 个，单个最多 30 MB），无需手动输入 /文件 或确认。',
      protectedMember?'取回文件只能用当前工作区的相对路径。':'可以请我在桌面、下载或文稿中查找文件。工作区外使用完整路径，如 ~/Downloads/report.pdf。',
      !protectedMember&&!agy&&'标为「仅本轮允许」的读取授权，本轮可多次读取列出的文件或目录。',
      wechat?'支持日志、图片、文档和构建包等。':'支持日志、图片、PDF、Office 文档、MP4 和构建包等。',
      inbox&&'/清理附件　清除本机临时附件和引用缓存，保留项目文件',
      protectedMember?'成员可在当前目录读写、删除文件。'+'账号支持时可用云端搜索和生成图片。'+'任务命令不能联网或越过目录，只有 Mac 管理者能更改权限。':
        agy?'普通编辑可能直接执行，请先核对工作区。':'按需审批。允许范围内可直接执行命令、修改或删除工作区文件。',
      (wechat||agy)&&reviewStore&&!protectedMember&&('/自动审批　查看设置，加「开启」或「关闭」可切换。'+
        (agy?'默认优先使用 Auto，仍可能需要确认。':'仅对本账号的当前智能体生效。')),
      '/测试审批　试用'+(wechat?'文字审批':'审批卡片')+'，不执行命令或传文件',
      wechat?'核对后引用审批消息回复「批准」或「拒绝」，也可复制带口令的一整行发送。':
        '核对后在审批卡片点「批准一次」或「拒绝」。',
      '5 分钟未确认会自动拒绝。普通对话不会批准操作。'),
    wechat?section('【回复偏好】',
      '/反馈　文字进展，可加「自动」或「关闭」',
      '/进度　输入状态和长任务进度，可加「自动」或「关闭」'):
      panels&&section('【回复偏好】',
        '/进度　表情和长任务进度卡，可加「自动」或「关闭」',
        '/流式　实时显示回答，可加「开启」或「关闭」',
        '/测试流式　用模拟文字测试实时显示，不调用智能体'),
    '指令请单独发文字。不要发送密码、验证码或密钥。',
  ].filter(Boolean).join('\n\n');
}
