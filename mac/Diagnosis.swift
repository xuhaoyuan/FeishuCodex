import AppKit
import Darwin
import Foundation

struct DiagnosisScope: Equatable {
    enum EngineChoice: String, CaseIterable, Codable {
        case codex, antigravity, both
        var title: String { Engine(rawValue: rawValue)?.title ?? "全部" }
    }
    enum ChannelChoice: String, CaseIterable, Codable {
        case feishu, wechat, both
        var title: String {
            switch self {
            case .feishu: return "飞书"
            case .wechat: return "微信"
            case .both: return "全部"
            }
        }
    }
    var engine: EngineChoice
    var channel: ChannelChoice
    var engines: [Engine] { Engine.allCases.filter { engine == .both || engine.rawValue == $0.rawValue } }
    var channels: [Channel] { Channel.allCases.filter { channel == .both || channel.title == $0.title } }
    var title: String {
        engines.map(\.title).joined(separator: "、") + " · " + channels.map(\.title).joined(separator: "、")
    }
    static func parse(_ args: [String]) -> Self? {
        guard args.count == 4 else { return nil }
        var selection = [String: String]()
        for i in [0, 2] { selection[args[i]] = args[i+1] }
        guard let e = selection["--engine"].flatMap(EngineChoice.init),
              let c = selection["--channel"].flatMap(ChannelChoice.init) else { return nil }
        return Self(engine: e, channel: c)
    }

    var prompt: String {
        let options = " --engine " + engine.rawValue + " --channel " + channel.rawValue
        return "请全程代我诊断和修复这台 Mac 上的 AgentLink。范围仅限「" + title +
            "」。在应用程序目录找到 AgentLink.app，核验签名，按包内 Contents/Resources/AI-SETUP.md 的「AI 环境诊断」操作。" +
            "用 Contents/MacOS/AgentLink --diagnose" + options +
            " 检查，自己处理安装和排错，再用相同命令复测。登录、授权时提示我。保留绑定、工作区、会话和权限，不中断任务，不输出凭据。" +
            "告诉我修复结果。仅当问题仍未解决时，运行 Contents/MacOS/AgentLink --diagnose-feedback" + options +
            " 打开反馈确认，由我决定是否公开发送。不要替我发 Issue。"
    }

    @MainActor func copyPrompt(_ board: NSPasteboard = .general) -> Bool {
        board.clearContents()
        return board.setString(prompt, forType: .string)
    }
}

// The CLI and the feedback handoff share the same finite set of values.
// Raw tool output, profile identifiers, command lines and project names cannot
// be embedded in an issue by a local request file.
struct DiagnosisResult: Codable, Equatable {
    enum Area: String, Codable {
        case app, feishu, wechat, member
        var title: String {
            switch self {
            case .app: return "应用"
            case .feishu: return "飞书"
            case .wechat: return "微信主账号"
            case .member: return "微信成员"
            }
        }
    }
    enum Code: String, Codable {
        case ready, online, unbound, paused, other_engine, needs_login, missing_cli, missing_node
        case runtime_error, protection_unavailable, bot_not_ready, identity_mismatch, permissions_missing
        case unreadable, expired, offline, busy, workspace_missing, legacy_service, bundle_incomplete
        case lark_cli_unavailable, connecting, request_pending, recent_failure
        case codex_not_enabled, codex_auth_required, codex_limit, codex_access_denied, codex_permission_unsupported, codex_policy_mismatch
        case agy_permission_scope, agy_permission_unsupported, agy_permission_denied, agy_permission_timeout
        case agy_approval_undelivered, agy_permission_changed, agy_empty_reply
        case agy_auth_required, agy_attachment_unavailable, file_blocked, file_changed
    }
    struct Check: Codable, Equatable {
        let area: Area
        let engine: Engine?
        let code: Code
    }
    let engine: DiagnosisScope.EngineChoice
    let channel: DiagnosisScope.ChannelChoice
    private(set) var checks: [Check] = []
    var scope: DiagnosisScope { DiagnosisScope(engine: engine, channel: channel) }
    init(_ scope: DiagnosisScope) { engine = scope.engine; channel = scope.channel }
    mutating func add(_ area: Area, _ code: Code, _ selected: Engine? = nil) {
        let item = Check(area:area,engine:selected,code:code)
        if !checks.contains(item) { checks.append(item) }
    }

    var summary: String {
        let os = ProcessInfo.processInfo.operatingSystemVersion
        var lines = ["AgentLink " + appVersion + " · macOS \(os.majorVersion).\(os.minorVersion).\(os.patchVersion)",
                     "检查范围 · " + scope.title]
        var groups = [String: [String]](), order = [String]()
        for row in checks {
            let name = [row.area.title, row.engine?.title].compactMap { $0 }.joined(separator: " / ")
            if groups[name] == nil { order.append(name) }
            groups[name,default:[]].append(row.code.rawValue)
        }
        for key in order { lines.append(key + " · " + (groups[key] ?? []).joined(separator:", ")) }
        return lines.joined(separator:"\n")
    }

    func json() throws -> Data {
        var obj = try JSONSerialization.jsonObject(with: JSONEncoder().encode(self)) as! [String:Any]
        obj["version"] = appVersion
        return try JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys])
    }

    mutating func environment(_ report: Report, area: Area, protected: Bool) {
        let e = report.engine
        if !report.nodeReady { add(area, report.node.isEmpty ? .missing_node : .runtime_error,e) }
        if (e == .codex ? report.codex : report.agy).isEmpty { add(area,.missing_cli,e) }
        else if protected && (!fm.isExecutableFile(atPath: "/usr/bin/sandbox-exec") ||
                     report.issues.contains(where: { $0.contains("隔离成员设置") || $0.contains("sandbox-exec") })) {
            add(area,.protection_unavailable,e)
        } else if !report.ready {
            add(area, report.codexBridgeUnavailable || report.issues.contains(where: { $0.contains("ACP") }) ? .runtime_error : .needs_login,e)
        } else if report.nodeReady {
            add(area,.ready,e)
            if !protected && e == .antigravity && !report.agyAttachmentIssue.isEmpty {
                add(area,.agy_attachment_unavailable,e)
            }
        }
    }

    mutating func service(_ area: Area, engine e: Engine, enabled: Bool, expired: Bool,
                          health h: Health?, running: Bool, projects: [Project]) {
        guard scope.engines.contains(e) else { add(area,.other_engine); return }
        guard !expired else { add(area,.expired,e); return }
        guard enabled else { add(area,.paused,e); return }
        guard let h, running, h.updatedAt >= time() - (area == .feishu ? 45000 : 65000),
              h.updatedAt <= time()+1000, (h.engine ?? .codex) == e else { add(area,.offline,e); return }
        add(area,h.connection == "online" ? .online : h.connection == "connecting" ? .connecting : .offline,e)
        if h.hasTask { add(area,.busy,e) }
        if let failure=h.agentFailure(for:e),let code=Code(rawValue:failure.rawValue) {
            add(area,code,e)
        } else if !h.lastError.isEmpty { add(area,.recent_failure,e) }
        // Inspect just the active directory. Never enumerate project files.
        if let i=h.projectIndex, projects.indices.contains(i) {
            let path=projects[i].cwd
            var directory: ObjCBool=false
            if !path.hasPrefix("/") || !fm.fileExists(atPath:path,isDirectory:&directory) || !directory.boolValue {
                add(area,.workspace_missing,e)
            }
        }
    }
}

enum Diagnosis {
    typealias Inspect = (Paths, Engine, Bool, Bool) -> Report
    private static func inspect(_ paths: Paths, _ e: Engine, _ feishu: Bool, _ protected: Bool) -> Report {
        Doctor.inspect(node: paths.node, codex: paths.codex, lark: paths.lark, verify:true,
                       agy: paths.agy, engine:e, requireFeishu:feishu, protectedMember:protected)
    }
    static func scan(_ scope: DiagnosisScope, root: URL = store, probe: Inspect? = nil) -> DiagnosisResult {
        let inspect = probe ?? Self.inspect
        var result = DiagnosisResult(scope)
        func health(_ dir: URL) -> Health? { decode(dir.appendingPathComponent("health.json"),Health.self) }
        func live(_ h: Health?) -> Bool { h.map { $0.pid > 1 && kill($0.pid,0) == 0 } ?? false }
        func exists(_ file: URL) -> Bool { fm.fileExists(atPath:file.path) }
        let bridge=bundle.bundleURL.appendingPathComponent("Contents/Resources/Bridge")
        let required = (scope.channels.contains(.feishu) ? ["main.mjs"] : []) +
                       (scope.channels.contains(.wechat) ? ["wechat-main.mjs","member.mjs"] : []) +
                       scope.engines.map { $0.rawValue+".mjs" }
        if !required.allSatisfy({ exists(bridge.appendingPathComponent($0)) }) { result.add(.app,.bundle_incomplete) }

        if scope.channels.contains(.feishu) {
            let file = root.appendingPathComponent("settings.json")
            let config = decode(file,Config.self)
            let paths = config?.paths ?? Paths()
            if root == store && exists(oldAgent) { result.add(.feishu,.legacy_service) }
            for (index,e) in scope.engines.enumerated() {
                // Check the bot and its permissions once, independent of the engine.
                let r = inspect(paths,e,index == 0,false)
                result.environment(r,area:.feishu,protected:false)
                if index == 0 {
                    if !r.larkReady { result.add(.feishu,.lark_cli_unavailable) }
                    else if r.appId.isEmpty || r.owner.isEmpty { result.add(.feishu,.bot_not_ready) }
                    else if let config, r.owner != config.owner || r.appId != config.appId { result.add(.feishu,.identity_mismatch) }
                    else if !r.feishuReady {
                        result.add(.feishu,r.issues.contains { $0.contains("缺少") && $0.contains("权限") } ? .permissions_missing : .bot_not_ready)
                    }
                }
            }
            if let config {
                let h=health(root)
                result.service(.feishu,engine:config.bindings.feishu,enabled:config.enabled==true,
                               expired:false,health:h,running:live(h),projects:config.projects)
            } else { result.add(.feishu,exists(file) ? .unreadable : .unbound) }
        }
        if scope.channels.contains(.wechat) {
            let wx=root.appendingPathComponent("wechat")
            let file=wx.appendingPathComponent("settings.json")
            let owner=decode(file,WeChatProfile.self)
            let paths=owner?.preferences(Paths()) ?? Paths()
            func service(_ profile:WeChatProfile,_ area:DiagnosisResult.Area) {
                guard scope.engines.contains(profile.engine) else { result.add(area,.other_engine);return }
                let h=health(wx.appendingPathComponent(profile.key.uuidString))
                result.service(area,engine:profile.engine,enabled:profile.enabled,expired:profile.expired,
                               health:h,running:live(h),projects:profile.projects)
            }
            for e in scope.engines { result.environment(inspect(paths,e,false,false),area:.wechat,protected:false) }
            if let owner, owner.memberID == nil { service(owner,.wechat) }
            else { result.add(.wechat,exists(file) ? .unreadable : .unbound) }
            // The app validates each saved grant. Group identical checks and do
            // not report member names, paths, account IDs or credential labels.
            let members = wx.appendingPathComponent("members")
            if exists(members) {
                guard WeChatMembers.safeDirectory(members),
                      let items=try? fm.contentsOfDirectory(at:members,includingPropertiesForKeys:nil) else {
                    result.add(.member,.unreadable);return result
                }
                var verified = [(Paths,Engine,Bool)]()
                var keys = Set([owner?.key].compactMap{$0})
                for item in items.sorted(by:{$0.path<$1.path}) {
                    guard let id=UUID(uuidString:item.lastPathComponent),id.uuidString==item.lastPathComponent else {continue}
                    let settings=item.appendingPathComponent("settings.json")
                    guard exists(settings) else {continue}
                    guard WeChatMembers.safeDirectory(item),WeChatMembers.canonical(settings.path),
                          let p = root == store ? WeChatMembers.read(id) : decode(settings,WeChatProfile.self),
                          p.memberID==id, let access=p.memberAccess,keys.insert(p.key).inserted else {
                        result.add(.member,.unreadable); continue
                    }
                    guard scope.engines.contains(p.engine) else { result.add(.member,.other_engine); continue }
                    let protected = access != .owner
                    var target=p.preferences(Paths())
                    if !paths.node.isEmpty { target.node=paths.node }
                    if !paths.codex.isEmpty { target.codex=paths.codex }
                    if !paths.agy.isEmpty { target.agy=paths.agy }
                    if !verified.contains(where: { $0.0==target && $0.1==p.engine && $0.2==protected }) {
                        verified.append((target,p.engine,protected))
                        result.environment(inspect(target,p.engine,false,protected),area:.member,protected:protected)
                    }
                    service(p,.member)
                }
            }
        }
        return result
    }
}

extension Diagnosis {
    static let ticket = file("diagnosis-request.json")
    struct Request: Codable {
        let requestedAt: Int64
        let report: DiagnosisResult
    }

    static func claim(at url:URL = ticket) -> DiagnosisResult? {
        guard let request = Setup.take(Request.self, from:url, limit:16384),
              request.requestedAt <= time(), request.requestedAt >= time()-300000,
              !request.report.checks.isEmpty, request.report.checks.count <= 128 else {return nil}
        let scope = request.report.scope
        for check in request.report.checks {
            if let e = check.engine, !scope.engines.contains(e) {return nil}
            if check.area == .feishu && scope.channel == .wechat {return nil}
            if (check.area == .wechat || check.area == .member) && scope.channel == .feishu {return nil}
        }
        return request.report
    }

    static func handleCLI(_ args: [String]) -> Int32? {
        guard let action=args.first, ["--diagnose","--diagnose-feedback"].contains(action) else { return nil }
        guard let scope = DiagnosisScope.parse(Array(args.dropFirst())) else {
            print("请指定 --engine codex|antigravity|both 和 --channel feishu|wechat|both")
            return 2
        }
        let path=bundle.bundleURL.resolvingSymlinksInPath().path
        if action=="--diagnose-feedback" && !AppLocation.validPaths.contains(path) {
            print("请从已安装的 AgentLink 发起反馈。"); return 2
        }
        let report=scan(scope)
        if action=="--diagnose" {
            guard let data=try? report.json() else {return 1}
            print(String(decoding:data,as:UTF8.self))
            return 0
        }
        // Rerun the exact scope rather than accepting free text or a payload
        // from another process. This request can only present a local form.
        do {
            try secureDir(store)
            try write(Request(requestedAt:time(),report:report),ticket)
            let process=Process()
            process.executableURL=URL(fileURLWithPath:"/usr/bin/open")
            process.arguments=[path]
            try process.run()
            process.waitUntilExit()
            guard process.terminationStatus==0 else {throw CocoaError(.executableNotLoadable)}
            print("已请求 AgentLink 显示反馈确认，尚未发送。")
            return 0
        } catch {
            try? fm.removeItem(at:ticket)
            print("请在 AgentLink 的「全局设置」中选择「问题反馈」。")
            return 1
        }
    }
}

enum HelpPanel: Identifiable {
    case diagnosis, feedback, unresolved(String)
    var id: String {
        switch self {
        case .diagnosis: return "diagnosis"
        case .feedback: return "feedback"
        case .unresolved: return "unresolved"
        }
    }
}

@MainActor extension Model {
    func handleDiagnosisRequest(at url:URL = Diagnosis.ticket) {
        guard !terminating, !weChatPairing, !isBindingWeChat, !isLocked,
              fm.fileExists(atPath:url.path) else {return}
        // Do not replace another draft or a pending confirmation.
        if case .diagnosis = helpPanel {helpPanel=nil;return}
        guard helpPanel == nil, let result=Diagnosis.claim(at:url) else {return}
        showFeedbackWindow()
        helpPanel = .unresolved(result.summary)
    }
}
