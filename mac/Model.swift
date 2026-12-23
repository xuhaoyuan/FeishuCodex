import AppKit
import Foundation
import SwiftUI
import Combine
import Darwin

let fm = FileManager.default
let home = fm.homeDirectoryForCurrentUser
let store = AppStorage.current(in:AppStorage.parent)
let userAgent = home.appendingPathComponent("Library/LaunchAgents/local.feishu.codex.menu.plist")
let oldAgent = userAgent.deletingLastPathComponent().appendingPathComponent("local.feishu.codex.plist")
let bundle = Bundle.main
let appVersion = bundle.object(forInfoDictionaryKey:"CFBundleShortVersionString") as? String ?? "1.0"
let time: () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) }
let codexLink = URL(string:"https://developers.openai.com/codex/cli/")!
let agyLink = URL(string:"https://antigravity.google/download/?os=macos")!
let feishuLink = URL(string:"https://open.feishu.cn/app")!
let iso = ISO8601DateFormatter()
func file(_ n:String) -> URL {store.appendingPathComponent(n)}
func decode<T:Decodable>(_ url:URL,_ t:T.Type)->T? {
    guard let data = try? Data(contentsOf:url) else{return nil}
    return try? JSONDecoder().decode(t,from:data)
}
func write<T:Encodable>(_ value:T, _ url:URL)throws{
    let encoder=JSONEncoder()
    encoder.outputFormatting=[.prettyPrinted,.sortedKeys,.withoutEscapingSlashes]
    try encoder.encode(value).write(to:url,options:.atomic)
}
func secureDir(_ url:URL) throws {
    try fm.createDirectory(at:url,withIntermediateDirectories:true,attributes:[.posixPermissions:0o700])
}
struct Project: Codable, Identifiable, Equatable {
    var name:String
    var cwd:String
    var id:String {cwd}
    var display:String {(cwd as NSString).abbreviatingWithTildeInPath}
}
enum Engine:String,Codable,CaseIterable,Identifiable {
    case codex, antigravity
    var id:String { rawValue }
    var title:String { self == .codex ? "Codex" : "Antigravity" }
}
struct Bindings: Codable {
    var feishu: Engine
}
// Only the absence of bindings denotes pre-AgentLink data. Never silently pick
// another engine on malformed or unsupported routes.
extension KeyedDecodingContainer {
    func decode(_ type:Bindings.Type, forKey key:Key) throws -> Bindings {
        guard contains(key) else {return Bindings(feishu:.codex)}
        return try Bindings(from:superDecoder(forKey:key))
    }
}
// The binding identity is stable across permission changes. Turning on
// background work starts a separate cutoff, without changing project ownership.
enum AssistantOption: String, CaseIterable {
    case follow, autoReply
    var title: String { self == .follow ? "主动跟进其他会话" : "自动代答普通问题" }
}
protocol AssistantPreferences {
    var assistantMode: Bool? { get set }
    var assistantModeAt: Int64? { get set }
    var assistantFollow: Bool? { get set }
    var assistantFollowAt: Int64? { get set }
    var assistantAutoReply: Bool? { get set }
    var supportsAssistant: Bool { get }
}
extension AssistantPreferences {
    var usesAssistant: Bool {
        supportsAssistant && assistantMode == true && (assistantModeAt ?? 0) > 0
    }
    func permits(_ option: AssistantOption) -> Bool {
        usesAssistant && assistantFollow == true && (option == .follow || assistantAutoReply == true)
    }
    // Only apply to a primary account or a separately authorized personal WeChat.
    // Preserve legacy opt-ins only when both new switches were absent.
    mutating func prepareAssistant(reset: Bool = false, notBefore: Int64 = 0) {
        guard supportsAssistant else { return }
        let now = time(), stamp = assistantModeAt ?? 0
        if reset || !usesAssistant || stamp < notBefore || stamp > now + 30_000 {
            assistantMode = true
            let next = stamp < now + 30_000 ? stamp + 1 : now
            assistantModeAt = max(now, notBefore, next)
            assistantFollow = false
            assistantAutoReply = false
            assistantFollowAt = nil
            return
        }
        let legacy = assistantFollow == nil && assistantAutoReply == nil && assistantFollowAt == nil
        let since = legacy ? stamp : (assistantFollowAt ?? 0)
        let follow = legacy || (assistantFollow == true && since >= stamp && since <= now + 30_000)
        assistantFollow = follow
        assistantAutoReply = follow && (legacy || assistantAutoReply == true)
        assistantFollowAt = follow ? since : nil
    }
    @discardableResult mutating func setAssistantOption(_ option: AssistantOption, _ value: Bool) -> Bool {
        guard usesAssistant, permits(option) != value else { return false }
        switch option {
        case .follow:
            assistantFollow = value
            assistantFollowAt = value ? max(time(), assistantModeAt ?? 0) : nil
            assistantAutoReply = false
        case .autoReply:
            guard permits(.follow) else { return false }
            assistantAutoReply = value
        }
        return true
    }
}
struct Config:Codable, AssistantPreferences {
    var owner:String
    var appId:String
    var codex:String
    var lark:String
    var projects:[Project]
    var node:String?
    var enabled:Bool?
    var agy:String?
    var bindings=Bindings(feishu:.codex)
    var welcomeID:UUID?
    var engineNoticeID:UUID?
    var assistantMode:Bool?
    var assistantModeAt:Int64?
    var assistantFollow:Bool?
    var assistantFollowAt:Int64?
    var assistantAutoReply:Bool?
    var supportsAssistant:Bool {bindings.feishu == .codex || bindings.feishu == .antigravity}
    var paths: Paths {Paths(node:node ?? "",codex:codex,lark:lark,agy:agy ?? "")}
    static func updated(from previous:Config?,result:Report,projects:[Project],reset:Bool=false,enabled:Bool=true)->Config {
        let switched = previous != nil && !reset && previous?.bindings.feishu != result.engine
        var next = Config(owner:result.owner,appId:result.appId,
                      codex:result.codex.isEmpty ? previous?.codex ?? "" : result.codex,
                      lark:result.lark,projects:projects,node:result.node,enabled:enabled,
                      agy:result.agy.isEmpty ? previous?.agy : result.agy,bindings:Bindings(feishu:result.engine),
                      welcomeID:previous == nil || reset ? UUID() : previous?.welcomeID,
                      engineNoticeID:previous == nil || reset ? nil : (switched ? UUID() : previous?.engineNoticeID))
        if let prior=previous,!reset,prior.owner==result.owner,prior.appId==result.appId {
            next.assistantMode=prior.assistantMode
            next.assistantModeAt=prior.assistantModeAt
            next.assistantFollow=prior.assistantFollow
            next.assistantFollowAt=prior.assistantFollowAt
            next.assistantAutoReply=prior.assistantAutoReply
        }
        next.prepareAssistant(reset: switched)
        return next
    }
}
struct Health:Codable,Equatable {
    var pid:Int32 = 0
    var updatedAt:Int64 = 0
    var engine:Engine?
    var connection="offline", activity="idle", project="", lastEvent="", lastError=""
    var lastAgentError:String?, lastAgentErrorAt:Int64?
    var codexAutoReview:Bool?
    var antigravityReview:String?
    var projectIndex:Int?, projectRequestAt:Int64?, projectRequestOK:Bool?
    var lastMessageAt:Int64 = 0, lastResultAt:Int64 = 0
    var taskText:String? {
        switch activity {
        case "idle":return nil
        case "retrying":return "Codex 正在重连"
        case "approval":return "等待审批"
        case "stopping":return "中断中"
        case "uploading":return "上传中"
        default:return "执行中"
        }
    }
    var hasTask:Bool {activity != "idle"}
    var canInterrupt:Bool {hasTask && activity != "stopping" && activity != "uploading"}

    // A transport heartbeat or delivery receipt cannot prove the model recovered.
    // Use the worker's outstanding issue, never an old failure from the activity log.
    func agentFailure(for active:Engine)->AgentFailure? {
        guard engine == nil || engine == active else {return nil}
        let failure = lastAgentError.flatMap(AgentFailure.init) ?? AgentFailure(rawValue:lastError)
        guard let failure, failure.engine == nil || failure.engine == active else {return nil}
        return failure
    }
    func agentProblem(for active:Engine)->String? {agentFailure(for:active)?.message.detail}
    func taskFailureStatus(for active:Engine)->String? {
        guard connection == "online", !hasTask else {return nil}
        return agentFailure(for:active)?.message.status ?? (lastError == "turn_error" ? "任务失败" : nil)
    }
}

// No service response, account identifier, command or file path is shown here.
enum AgentFailure:String,CaseIterable {
    case codex_not_enabled, codex_auth_required, codex_limit, codex_access_denied, codex_permission_unsupported, codex_policy_mismatch
    case agy_permission_scope, agy_permission_unsupported, agy_permission_denied, agy_permission_timeout
    case agy_approval_undelivered, agy_permission_changed, agy_empty_reply
    case agy_auth_required, agy_attachment_unavailable, file_blocked, file_changed

    var engine:Engine? {
        if rawValue.hasPrefix("codex_") {return .codex}
        if rawValue.hasPrefix("agy_") {return .antigravity}
        return nil
    }
    var message:(status:String,detail:String) {
        switch self {
        case .codex_not_enabled:
            return ("Codex 未开通","当前账号或组织未开放 Codex。请联系管理员、换用有权限的账号，或切换到 Antigravity。")
        case .codex_auth_required:
            return ("需登录 Codex","Codex 登录验证失败。请在这台 Mac 上重新登录 Codex，再重发任务。")
        case .codex_limit:
            return ("Codex 限额","Codex 已达到用量或频率上限。请检查剩余额度，稍后再试。")
        case .codex_access_denied:
            return ("访问被拒","Codex 拒绝了上次请求。请检查所选模型和组织的访问权限。")
        case .codex_policy_mismatch:
            return ("项目权限不符","Codex 返回的审批方式或沙箱范围与当前工作区不符，任务未发送。请检查 Codex 版本和项目权限，原会话已保留。")
        case .codex_permission_unsupported:
            return ("无法审批","Codex 请求的权限无法单次批准。请缩小操作范围，或在 Mac 上手动处理。")
        case .agy_permission_scope:
            return ("路径受限","Antigravity 无法确认路径在允许范围内。请选择普通文件或文件夹。")
        case .agy_permission_unsupported:
            return ("无法审批","Antigravity 的权限请求无法安全转交。请指定目标目录和文件名，或在 Mac 上核对操作。")
        case .agy_permission_denied:
            return ("未获批准","Antigravity 的操作未获批准。请核对操作内容，需要时重新发起。")
        case .agy_permission_timeout:
            return ("审批超时","Antigravity 的审批请求已超时未确认，操作未执行。请核对已完成步骤，需要时重新发起。")
        case .agy_approval_undelivered:
            return ("审批未送达","Antigravity 的审批消息未能送达私聊，操作已取消。请检查聊天连接后重试。")
        case .agy_permission_changed:
            return ("审批已失效","审批期间 Antigravity 的操作或目标发生变化，原批准未生效。请重新核对目标。")
        case .agy_auth_required:
            return ("需登录 Antigravity","Antigravity 需要登录。请在这台 Mac 上重新登录 Antigravity CLI。")
        case .agy_attachment_unavailable:
            return ("无法分析附件","Antigravity 未能启动临时分析。请检查 CLI 登录和沙箱环境，或切换到 Codex。")
        case .agy_empty_reply:
            return ("未收到正文","Antigravity 没有返回文字。请先核对任务结果，避免重复执行。")
        case .file_blocked:
            return ("文件受限","文件未通过发送检查。请核对工作区、文件类型和大小。")
        case .file_changed:
            return ("文件已变化","文件已经变化，已取消发送。请核对最新内容后重新发送。")
        }
    }
}
func isAssistantFailure(_ code:String)->Bool {
    code.hasPrefix("assistant-") && code.hasSuffix("-failed") && eventText[code] != nil
}
let eventText=[
    "welcome_submitted":"已提交连接欢迎消息","welcome_unavailable":"未确认欢迎消息送达，可发送 /帮助",
    "welcome_deferred":"欢迎消息未确认，收到你的私聊后会补发一次",
    "welcome_resubmitted":"已向微信补发欢迎消息",

    "engine_switched_notified":"已提交智能体切换通知","engine_switch_notice_unavailable":"切换通知未确认，可发送 /状态",
    "review_enabled":"已设置为优先自动审核","review_disabled":"已关闭自动审核",
    "review_unreadable":"未能读取自动审核设置，使用人工审批",
    "review_active":"本轮使用自动审核","review_manual":"本轮使用人工审批",
    "review_approved":"自动审核已通过","review_denied":"自动审核未通过",
    "review_timed_out":"自动审核超时","review_aborted":"自动审核已中止",
    "assistant-check-failed":"私人助理未能检查其他会话",
    "assistant-settings-failed":"私人助理无法核对分工，请检查微信助理设置",
    "assistant-scan-failed":"私人助理无法读取会话列表，请检查智能体连接",
    "assistant-model-failed":"私人助理未能完成会话分析，请检查智能体登录和额度",
    "assistant-read-failed":"私人助理无法读取目标会话，请核对该会话是否仍可用",
    "assistant-transfer-failed":"私人助理未能确认转达或交接结果，请核对原会话和待办",
    "assistant-replied":"私人助理已在原会话回复",
    "assistant-pending":"私人助理有重要决定等你确认",
    "assistant-delivery-failed":"私人助理未能确认消息送达，请查看原会话",
    "assistant-stale":"私人助理未能确认代答成功，请在 Mac 核对原会话",
    "followup_accepted":"已将补充消息交给当前任务","followup_deferred":"补充消息将在本轮结束后处理",
    "followup_started":"开始处理补充消息","followup_uncertain":"暂时无法确认补充消息的处理状态",
    "inbox_error":"附件接收失败","feedback_unavailable":"未能确认进度消息发送成功",
    "progress_unavailable":"微信暂时无法显示工具进度",
    "wechat_quote_matched":"已核对审批引用","wechat_quote_mismatch":"审批引用与当前请求不匹配",
    "wechat_approval_no_receipt":"微信未返回审批消息编号，请使用备用口令",
    "codex_retry":"Codex 正在重连","result_recalled":"已按请求取回上次回复",
    "workspace_busy":"工作区正由另一个渠道使用",
    "section_failed":"会话未能自动归入 Codex 分区，任务结果已保留",
    "thread_forked":"已从最后完成的一轮分支续聊，原记录保留",
    "manual_fork":"已切换到新建的 Antigravity CLI 分支",
    "wechat_connected":"微信连接就绪","wechat_retry":"微信网络中断，正在重连",
    "wechat_error":"微信连接异常，请检查网络或授权","wechat_expired":"微信授权已过期，请重新扫码",
    "starting":"正在连接飞书", "ready":"飞书连接就绪", "lark_ws_connected":"长连接已建立",
    "stopping":"服务已停止","restart_requested":"连接中断，准备重连","owner_message":"收到本人私聊",
    "stream_started":"开始流式回复","stream_finished":"已完成流式回复",
    "stream_close_failed":"正文已送达，未确认卡片是否已结束生成",
    "stream_unavailable":"流式卡片暂不可用","stream_uncertain":"未能确认流式卡片的发送结果",
    "panel_sent":"已发送操作卡片","panel_updated":"已更新操作卡片",
    "panel_failed":"操作卡片未能送达","panel_update_failed":"操作卡片未能更新",
    "reply_sent":"已发送回复","turn_start":"开始处理任务","turn_completed":"任务已完成",
    "turn_cancelled":"已中断任务","result_delivered":"结果已提交飞书","thread_new":"已切换至新对话",
    "project_changed":"工作区已切换","project_reset":"已恢复默认工作区","thread_selected":"已选择对话",
    "approval_requested":"等待飞书审批","approval_granted":"已按请求范围批准操作","approval_denied":"操作未获批准",
    "test_requested":"等待模拟审批","test_approved":"模拟审批已批准","test_declined":"模拟审批未通过",
    "card_failed":"审批卡片未送达，操作已拒绝","card_update_failed":"卡片状态未能更新，原卡片已失效",
    "file_sent":"已发送文件","uploading":"正在上传","stop_requested":"已请求中断",
    "writer_busy":"会话占用中，未能安全分支。请等待或发 /新建。",
    "turn_error":"未能完成任务，未收到具体原因。请核对执行结果，必要时在设置中运行 AI 环境诊断。","route_error":"消息处理失败","send_error":"回复发送失败",
    "file_error":"未确认文件送达，请先核对原私聊，避免重复发送。","lark_identity_mismatch":"飞书身份已变化，请重新绑定",
    "lark_ws_locked":"已有进程正在订阅此应用","lark_ws_timeout":"连接飞书超时",
    "lark_ws_disconnected":"飞书已断开","lark_ws_closed":"长连接已关闭",
    "startup_error":"服务未能启动，请检查连接设置"
]
func activityText(_ code:String,wechat:Bool)->String? {
    if let failure=AgentFailure(rawValue:code) {return failure.message.detail}
    guard let text=eventText[code] else{return nil}
    guard wechat else{return text}
    switch code {
    case "welcome_unavailable":return "未确认欢迎消息送达，仍可直接发消息"
    case "reply_sent":return "回复已提交微信"
    case "result_delivered":return "结果已提交微信"
    case "result_recalled":return "上次回复已提交微信"
    default:return text.replacingOccurrences(of:"飞书",with:"微信")
    }
}
struct Activity:Identifiable {let id:Int; let hour:String;let code:String;let text:String}
struct Paths:Equatable {var node="",codex="",lark="",agy=""}
enum AppLocation {
    static let validPaths = ["/Applications", home.appendingPathComponent("Applications").path].flatMap { dir in
        ["AgentLink","FeishuCodex"].map { dir + "/" + $0 + ".app" }
    }
    static func larkPath(_ old:String,bundlePath:String) -> String {
        let suffix="/Contents/Helpers/lark-cli"
        guard validPaths.contains(bundlePath), validPaths.contains(where: {old == $0 + suffix}) else {return old}
        return bundlePath + suffix
    }
    static func shouldUpdateLogin(_ item:[String:Any],bundlePath:String) -> Bool {
        guard item["Label"] as? String == "local.feishu.codex.menu",
              item["RunAtLoad"] as? Bool == true,
              let args=item["ProgramArguments"] as? [String], args.count==5,
              args==["/usr/bin/open","-gj",args[2],"--args","--login"],
              validPaths.contains(args[2]), validPaths.contains(bundlePath) else {return false}
        return args[2] != bundlePath
    }
}
func readEvents(_ log:URL=file("service.log"),wechat:Bool=false)->[Activity]{
    guard let f=try? FileHandle(forReadingFrom:log) else{return []}
    defer{try? f.close()}
    if let n=try? f.seekToEnd(){try? f.seek(toOffset:n>5000 ? n-5000:0)}
    guard let data=try? f.readToEnd() else{return []}
    let format=DateFormatter();format.dateFormat="MM-dd HH:mm:ss"
    let parser=ISO8601DateFormatter();parser.formatOptions=[.withInternetDateTime,.withFractionalSeconds]
    return String(decoding:data,as:UTF8.self).split(separator:"\n").reversed().compactMap{ line -> (String,String,String)? in
        let parts=line.split(separator:" ")
        guard parts.count==2, let date=parser.date(from:String(parts[0])),
            !["lark_ws_connected","reply_sent"].contains(String(parts[1])),
            let text=activityText(String(parts[1]),wechat:wechat) else{return nil}
        return (format.string(from:date),String(parts[1]),text)
    }.prefix(12).enumerated().map{Activity(id:$0.offset,hour:$0.element.0,code:$0.element.1,text:$0.element.2)}
}
func browse(_ path:URL){NSWorkspace.shared.activateFileViewerSelecting([path])}
func confirm(_ message:String,_ detail:String,_ action:String)->Bool{
    let a=NSAlert(); a.messageText=message;a.informativeText=detail
    a.addButton(withTitle:action);a.addButton(withTitle:"取消")
    NSApp.activate(ignoringOtherApps:true)
    return a.runModal() == .alertFirstButtonReturn
}
@MainActor final class Model:ObservableObject {
    let wx=WeChatModel()
    @Published var members:[WeChatModel]=[] {didSet {observeMembers()}}
    @Published var memberSetup:MemberSetup?
    @Published var memberIssue=""
    var memberObservers=[AnyCancellable]()
    let sleepControl=SleepControl()
    private var wxUpdates:AnyCancellable?
    var anyBusy:Bool {busy || weChatAccounts.contains{$0.busy}}
    var channelBusy:Bool {anyBusy || changing || weChatLocked || selection != nil}
    var connected:Bool {workerOnline || weChatOnline}
    var appLabel:String {
        if busy {return activity}
        if let member=members.first(where:{$0.busy}) {return member.memberName+" · "+member.label}
        if wx.busy {return wx.label}
        if workerOnline && weChatOnline {return "双渠道在线"}
        if workerOnline {return "飞书在线"}
        if weChatOnline {return "微信在线"}
        if shownChannels.isEmpty {return "未启用"}
        if shownChannels == [.wechat] {return wx.label}
        return label
    }
    @Published var tab=0
    @Published var awaitingEngine: Channel?
    @Published var showingAddMenu = false
    @Published var helpPanel: HelpPanel?
    var showingFeedback: Bool {helpPanel != nil}
    var showFeedbackWindow: () -> Void = {}
    var environmentOrigin: EnvironmentOrigin = .home
    enum EnvironmentOrigin { case welcome, home, settings }
    static let environmentPage = 5
    private static let introductionKey = "AgentLinkEnvironmentIntroduced"

    func prepareFirstLaunch(defaults: UserDefaults = .standard) {
        guard !defaults.bool(forKey: Self.introductionKey) else { return }
        let saved = config != nil || wx.bound || !members.isEmpty || damagedConfig ||
            !memberIssue.isEmpty || fm.fileExists(atPath: WeChatProfile.location.path)
        defaults.set(true, forKey: Self.introductionKey)
        guard !saved, !fm.fileExists(atPath: Setup.ticket.path), !fm.fileExists(atPath:Diagnosis.ticket.path), tab == 0 else { return }
        openEnvironment(.welcome)
    }

    func openEnvironment(_ origin: EnvironmentOrigin) {
        guard !weChatPairing, !isBindingWeChat, !showingFeedback else { return }
        environmentOrigin = origin
        navigate(Self.environmentPage)
    }

    func finishEnvironment(addUser: Bool) {
        guard tab == Self.environmentPage else { return }
        navigate(!addUser && environmentOrigin == .settings ? 4 : 0)
        if addUser && tab == 0 { showingAddMenu = true }
    }
    @Published var detail:ChannelSection = .connection
    @Published var weChatRoute:WeChatAccountRoute?
    var returnToMember:UUID?
    @Published var selection:ProjectSelection?
    @Published var selectionMessage=""
    @Published var selectionChannel:Channel?
    @Published var selectionFailed=false
    var selectionTarget:ProjectSelection.Target?
    @Published var health=Health()
    @Published var events:[Activity]=[]
    @Published var projects:[Project]=[]
    @Published var report=Report()
    @Published var checking=false
    @Published var changing=false
    @Published var enabled=false
    @Published var login=false
    @Published var paths=Paths()
    @Published var engine:Engine = .codex
    @Published private var verifiedEngine:Engine?
    var activeEngine:Engine {config?.bindings.feishu ?? engine}
    var engineReady:Bool {verifiedEngine == activeEngine || (report.engine == activeEngine && report.ready)}
    var engineDirty:Bool {engine != activeEngine}
    func applyEngine(_ e:Engine){
        guard !isLocked,!busy,!terminating else{return}
        engine=e
        guard let cfg=config else {tab=2; return}
        guard cfg.bindings.feishu != e else {return}
        paths=cfg.paths
        check(activate:cfg.enabled==true,apply:true,preservePause:true)
    }
    @Published var issue=""
    @Published var info=""
    @Published var authState=""
    @Published var agyAuthorizing=false
    @Published var needsSetup=false
    @Published var copiedSetup=false
    @Published var autoUpdates=false
    var setAutomaticChecks:(Bool)->Void = {_ in}
    var checkUpdates:()->Void = {}
    var setupInProgress=false
    var showWechat:()->Void = {}
    var showSetup:()->Void = {}
    var config:Config?
    var worker:Process?
    var authProcess:Process?
    var nextTry:Date?
    var lastLaunch=Date.distantPast
    var refresh:()->Void = {}
    var timer:Timer?
    var terminating=false
    var workerOnline:Bool {health.connection=="online" && worker?.isRunning==true && time()-health.updatedAt<45000}
    var busy:Bool {workerOnline && health.hasTask}
    var liveName:String {health.project.isEmpty ? projects.first?.name ?? "尚未选择" : health.project}
    var activity:String {health.taskText ?? (workerOnline ? "空闲":"未运行")}
    var label:String {
        if workerOnline {return busy ? activity : "已连接"}
        if changing {return "切换中"}
        if checking {return "检查中"}
        if needsSetup {return "待配置"}
        if !enabled {return "已停止"}
        if nextTry != nil{return "等待重连"}
        return "连接中"
    }
    var recent:String {events.first.map{$0.hour+"  "+$0.text} ?? "暂无活动"}
    var visibleAgentFailure:AgentFailure? {
        issue.isEmpty ? health.agentFailure(for:activeEngine) : nil
    }
    var problem:String {
        if !issue.isEmpty {return issue}
        if let failure=visibleAgentFailure {return failure.message.detail}
        if AgentFailure(rawValue:health.lastError) != nil {return ""}
        if !health.lastError.isEmpty {return eventText[health.lastError] ?? "连接异常，请检查飞书与智能体"}
        return ""
    }
    init(){
        config=decode(file("settings.json"),Config.self)
        projects=config?.projects ?? wx.profile?.projects ?? [Project(name:"飞书工作区",cwd:home.appendingPathComponent("Projects/FeishuWorkspace").path)]
        if projects.isEmpty {projects=[Project(name:"飞书工作区",cwd:home.appendingPathComponent("Projects/FeishuWorkspace").path)]}
        if var cfg=config {
            cfg.prepareAssistant()
            cfg.lark=AppLocation.larkPath(cfg.lark,bundlePath:bundle.bundleURL.path)
            config=cfg; paths=cfg.paths; engine=cfg.bindings.feishu
        }
        needsSetup=config==nil
        tab=0
        loadMembers()
        wxUpdates=wx.objectWillChange.sink { [weak self] _ in self?.objectWillChange.send() }
        login=fm.fileExists(atPath:userAgent.path)
        events=readEvents()
    }
    func begin(){
        if login, let contents=try? Data(contentsOf:userAgent),
           let item=try? PropertyListSerialization.propertyList(from:contents,format:nil) as? [String:Any],
           AppLocation.shouldUpdateLogin(item,bundlePath:bundle.bundleURL.path) {
            setLogin(true)
        }
        timer=Timer.scheduledTimer(withTimeInterval:1,repeats:true){[weak self] _ in
            Task{@MainActor in self?.tick()}
        }
        sleepControl.start(running:enabled || weChatEnabled)
        wx.begin(paths:paths,projects:projects)
        for member in members {member.begin(paths:wx.paths,projects:projects)}
        if config==nil && (wx.bound || !members.isEmpty) {return}
        if fm.fileExists(atPath:oldAgent.path) {
            issue="检测到旧版后台仍已安装。为避免重复监听，尚未启动新连接。"
            return
        }
        if damagedConfig {issue="现有配置无法读取。请先核对数据目录中的 settings.json。";return}
        // New installs inspect only the engine explicitly chosen when adding a user.
        if let config {check(activate:config.enabled==true)}
    }
    func tick(){
        for account in weChatAccounts {account.tick()}
        sleepControl.update(running:enabled || weChatEnabled)
        if let p=worker,p.isRunning,let h=decode(file("health.json"),Health.self),h.pid==p.processIdentifier {
            if h != health {
                health=h;events=readEvents()
                if h.connection=="online" {
                    if issue=="服务心跳中断，请尝试重启连接" {issue=""}
                    nextTry=nil
                }
            }
            if time()-h.updatedAt>45000 && h.connection=="online" {issue="服务心跳中断，请尝试重启连接"}
        }
        if let when=nextTry, Date()>=when,worker==nil,enabled,!terminating,!checking,!changing {
            nextTry=nil;check(activate:true)
        }
        reconcileProject()
        handleSetupRequest()
        handleDiagnosisRequest()
        refresh()
    }
    func check(activate:Bool=false,apply:Bool=false,assist:Bool=false,preservePause:Bool=false){
        guard !checking,!changing,!terminating else{return}
        // A reconnect or resume must use the saved binding, never an unsaved selection.
        let saved=activate && !apply ? config:nil
        let restoring=saved != nil
        let selected=saved?.bindings.feishu ?? engine
        let target=saved?.paths ?? paths
        let keepDraft=restoring && (engineDirty || paths != target)
        checking=true;issue="";info=""
        DispatchQueue.global(qos:.userInitiated).async {
            let result=Doctor.inspect(node:target.node,codex:target.codex,lark:target.lark,verify:true,agy:target.agy,engine:selected)
            DispatchQueue.main.async {
                self.checking=false
                guard !self.terminating else{return}
                self.report=result
                if !keepDraft {
                    self.paths=Paths(node:result.node.isEmpty ? target.node : result.node,
                                     codex:result.codex.isEmpty ? target.codex : result.codex,
                                     lark:result.lark.isEmpty ? target.lark : result.lark,
                                     agy:result.agy.isEmpty ? target.agy : result.agy)
                }
                if selected==self.activeEngine && !keepDraft {self.verifiedEngine=result.ready ? selected:nil}
                guard result.issues.isEmpty,result.ready,result.feishuReady,!result.owner.isEmpty,!result.appId.isEmpty else{
                    self.issue=result.issues.first ?? "请完成飞书与智能体登录。"
                    if preservePause && self.tab != 4 {self.navigate(2)}
                    self.needsSetup=self.config==nil
                    if assist {self.advanceSetup(result);return}
                    if activate && !apply && self.config?.enabled==true {
                        self.enabled=true
                        self.nextTry=Date().addingTimeInterval(30)
                    }
                    return
                }
                let changed=self.config.map{$0.owner != result.owner || $0.appId != result.appId} ?? false
                if changed && (!apply || preservePause) {
                    self.issue="当前飞书账号与之前绑定的账号不同，请确认后重新连接。"
                    if self.worker==nil {self.enabled=false;self.nextTry=nil}
                    self.needsSetup=true;return
                }
                if !apply && !activate && !assist {self.info="检测通过";return}
                if self.damagedConfig || fm.fileExists(atPath:oldAgent.path) {
                    self.issue="现有配置无法读取或旧服务仍在，请先检查本机配置。";return
                }
                if assist && self.config != nil {return}
                guard !self.busy else {self.issue="请等待当前任务完成再应用设置。";return}
                if changed {
                    guard confirm("改绑当前飞书账号？","将解除原账号的访问权限，并清空项目列表和对话关联。项目文件和智能体历史不会删除。新账号连接后会收到一条使用说明。","更换账号") else{return}
                }else if self.config==nil {
                    let who=result.name.isEmpty ? "用户尾号 "+String(result.owner.suffix(6)) : result.name
                    guard confirm("允许本人从飞书发起任务？","\(who) · 应用尾号 \(result.appId.suffix(6))\n仅接受本人的私聊。\(selected.title) 可在选定的工作区修改文件和执行命令。连接后会向你发送一条使用说明。请核对账号后确认。","绑定并启动") else{return}
                    guard !self.damagedConfig,FeishuSetup.inspect(FeishuSetup.target) == .bound else{
                        self.issue="本机配置已变更，请重新检查连接。";return
                    }
                }
                if !restoring && self.engine != selected {self.issue="选择已变化，请重新检查。";return}
                self.apply(result,reset:changed,enabled:!preservePause || activate,keepDraft:keepDraft)
            }
        }
    }
    func apply(_ result:Report,reset:Bool=false,enabled:Bool=true,keepDraft:Bool=false){
        let list=reset ? [Project(name:"飞书工作区",cwd:home.appendingPathComponent("Projects/FeishuWorkspace").path)]:projects
        let cfg=Config.updated(from:config,result:result,projects:list,reset:reset,enabled:enabled)
        reconfigure(cfg,reset:reset,verified:result.engine,keepDraft:keepDraft)
    }
    // Persist before shutdown so quitting during revocation cannot restore a grant.
    func setFeishuAssistantOption(_ option: AssistantOption, _ value: Bool) {
        if let p=worker, p.isRunning, let latest=decode(file("health.json"), Health.self),
           latest.pid == p.processIdentifier { health=latest }
        guard canChangeAssistant(.feishu), !(worker?.isRunning == true && health.hasTask),
              var next=config, next.setAssistantOption(option, value) else { return }
        do { try write(next, file("settings.json")) }
        catch { issue="无法保存飞书助理设置，请检查配置目录权限。"; return }
        config=next
        changing=true
        stopWorker { [weak self] in
            guard let self, !self.terminating else { return }
            self.changing=false
            if self.enabled { self.start() }
        }
    }
    func reconfigure(_ cfg:Config,reset:Bool=false,verified:Engine?=nil,keepDraft:Bool=false){
        // A task might have arrived while login and permissions were being checked.
        if let p=worker, p.isRunning, let latest=decode(file("health.json"),Health.self),
           latest.pid==p.processIdentifier {health=latest}
        guard !busy,!changing,!terminating,(cfg.projects==projects || (!anyBusy && !weChatLocked)) else{issue="请先等待任务结束。";return}
        do {
            try secureDir(store)
            if let p=cfg.projects.first, p.cwd==home.appendingPathComponent("Projects/FeishuWorkspace").path {
                try secureDir(URL(fileURLWithPath:p.cwd))
            }
            guard !cfg.projects.isEmpty else{return}
            let done={ [weak self] ()->Void in
                guard let self=self,!self.terminating else{return}
                do{
                    if reset && fm.fileExists(atPath:file("state.json").path){try fm.removeItem(at:file("state.json"))}
                    try write(cfg,file("settings.json"))
                    let updatedProjects=self.projects != cfg.projects
                    self.config=cfg;self.projects=cfg.projects;self.needsSetup=false;self.changing=false
                    if let verified {
                        self.verifiedEngine=verified
                        if !keepDraft {self.engine=verified;self.paths=cfg.paths}
                    }
                    self.issue="";self.enabled=cfg.enabled==true
                    if updatedProjects {self.syncWeChatProjects()}
                    if self.enabled {self.start()}
                }catch{self.changing=false;self.issue="无法更新本机配置，请检查目录权限。"}
            }
            changing=true;stopWorker(done:done)
        }catch{issue="无法创建应用目录或工作区。"}
    }
    private var afterStop:(()->Void)?
    func stopWorker(done:(()->Void)?=nil){
        nextTry=nil
        if let p=worker, p.isRunning {afterStop=done;p.terminate()}
        else {worker=nil;done?()}
    }
    func stop(){
        guard !busy,!checking,!changing else{return}
        if var c=config {
            c.enabled=false
            do{try write(c,file("settings.json"));config=c}catch{issue="无法保存暂停状态";return}
        }
        enabled=false;changing=true;stopWorker{[weak self] in self?.changing=false}
    }
    func start(){
        guard let cfg=config, let node=cfg.node, enabled, worker==nil, !terminating else{return}
        guard !fm.fileExists(atPath:oldAgent.path) else {issue="旧版服务仍在，请勿重复启动";enabled=false;return}
        let p=Process()
        p.executableURL=URL(fileURLWithPath:node)
        p.arguments=[bundle.resourceURL!.appendingPathComponent("Bridge/main.mjs").path]
        p.currentDirectoryURL=store
        let selected=cfg.bindings.feishu == .codex ? cfg.codex : cfg.agy ?? ""
        let search=([node,selected,cfg.lark].filter{!$0.isEmpty}.map{URL(fileURLWithPath:$0).deletingLastPathComponent().path}+["/opt/homebrew/bin","/usr/local/bin","/usr/bin","/bin","/usr/sbin","/sbin"]).joined(separator:":")
        p.environment=["PATH":search,"USER":NSUserName(),"LOGNAME":NSUserName(),"HOME":home.path,"LANG":"zh_CN.UTF-8","TMPDIR":NSTemporaryDirectory(),"SHELL":"/bin/zsh","FEISHU_CODEX_HOME":store.path,"AGENTLINK_LOCK_DIR":file("locks").path,"FEISHU_CODEX_PARENT":String(getpid())]
        p.standardInput=FileHandle.nullDevice;p.standardOutput=FileHandle.nullDevice;p.standardError=FileHandle.nullDevice
        p.terminationHandler={ [weak self] proc in DispatchQueue.main.async{self?.ended(proc)} }
        do{
            health=Health();health.connection="connecting";lastLaunch=Date()
            worker=p;try p.run()
        }catch{worker=nil;enabled=false;issue="启动失败，请检查 Node 和程序路径。"}
    }
    func ended(_ p:Process){
        guard p===worker else{return}
        if let h=decode(file("health.json"),Health.self),h.pid==p.processIdentifier{health=h}
        health.connection="offline";health.activity="idle";worker=nil
        if let done=afterStop {afterStop=nil;done();return}
        if enabled && !terminating {
            nextTry=Date().addingTimeInterval(Date().timeIntervalSince(lastLaunch)<8 ? 20:5)
            if health.lastError.isEmpty {issue="连接中断，将自动重试。"}
        }
    }
    func interrupt(){
        guard busy,health.canInterrupt else{return}
        do{try write(["pid":Int64(health.pid),"at":time()],file("stop-request.json"))}
        catch{issue="中断请求发送失败"}
    }
    func setLogin(_ state:Bool){
        do{
            if state{
                try fm.createDirectory(at:userAgent.deletingLastPathComponent(),withIntermediateDirectories:true)
                let p:[String:Any]=["Label":"local.feishu.codex.menu","RunAtLoad":true,"LimitLoadToSessionType":"Aqua","ProgramArguments":["/usr/bin/open","-gj",bundle.bundleURL.path,"--args","--login"]]
                try PropertyListSerialization.data(fromPropertyList:p,format:.xml,options:0).write(to:userAgent,options:.atomic)
            }else if fm.fileExists(atPath:userAgent.path){try fm.removeItem(at:userAgent)}
            login=state
        }catch{issue="无法更新登录项。请检查系统设置中的登录项。"}
    }
    func addProject(){
        guard !channelBusy,!checking else{return}
        let panel=NSOpenPanel();panel.canChooseDirectories=true;panel.canChooseFiles=false;panel.allowsMultipleSelection=true
        panel.prompt="添加工作区"
        guard panel.runModal() == .OK else{return}
        var list=projects
        for value in panel.urls {
            let path=value.resolvingSymlinksInPath().standardizedFileURL
            let name=path.lastPathComponent
            guard !["/",home.path,"/Users","/System","/Applications","/Library","/private","/private/tmp","/Volumes",home.appendingPathComponent("Library").path].contains(path.path),
                !path.path.hasPrefix(store.path+"/"),path.path != store.path,!path.path.hasPrefix(home.path+"/."),
                !name.isEmpty,!name.hasPrefix("."),name.count<=72,!name.contains("\n"),!list.contains(where:{$0.cwd==path.path}) else{issue="目录重复、范围过大或不适合用作项目。";return}
            var title=name;var count=2
            while workspaceNameInUse(title,in:list){title=name+" (\(count))";count+=1}
            list.append(Project(name:title,cwd:path.path))
        }
        if var c=config {c.projects=list;reconfigure(c)} else {projects=list;syncWeChatProjects()}
    }
    func remove(_ project:Project){
        guard !channelBusy,!checking,project.id != projects.first?.id,confirm("从清单移除「\(project.name)」？","两个渠道的清单都会移除这个项目。使用该项目的渠道会切回默认工作区，磁盘上的文件会保留。","移除") else{return}
        var list=projects;list.removeAll{$0.id==project.id}
        if var c=config {c.projects=list;reconfigure(c)} else {projects=list;syncWeChatProjects()}
    }
    func shutdown(){
        terminating=true;sleepControl.stop();timer?.invalidate();authProcess?.terminate()
        for account in weChatAccounts {account.shutdown()}
        if let p=worker,p.isRunning {
            p.terminate()
            for _ in 0..<60 {if !p.isRunning{break};Thread.sleep(forTimeInterval:0.1)}
        }
        for account in weChatAccounts {account.waitForExit()}
    }
}
