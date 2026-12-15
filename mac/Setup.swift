import AppKit
import Foundation
import Darwin

/// This text deliberately includes no machine-specific path, login, diagnostics or event data.
enum Setup {
    static let prompt = "请直接帮我配置这台 Mac 上的 FeishuCodex，找到「应用程序」或「~/Applications」下已安装的 FeishuCodex.app，先校验应用签名完整性并阅读包内 Contents/Resources/AI-SETUP.md，按规则用我的飞书和本机 Codex 自动检查、补齐依赖、绑定、启动并验证，优先复用已有机器人，不覆盖配置或泄露凭据，需要我登录、确认或审批时再提醒我。"
    static let ticket = file("setup-request.json")
    struct Request: Codable { let requestedAt: Int64 }
    static func claim() -> Bool {
        guard fm.fileExists(atPath:ticket.path) else { return false }
        let local = file("setup-" + UUID().uuidString)
        do { try fm.moveItem(at:ticket,to:local) } catch { return false }
        defer { try? fm.removeItem(at:local) }
        var st=stat()
        guard lstat(local.path,&st)==0, st.st_mode & S_IFMT == S_IFREG, st.st_uid==getuid(),
              st.st_nlink==1, st.st_size>0, st.st_size<256,
              let r=decode(local,Request.self) else {return false}
        let now=time()
        return r.requestedAt <= now && r.requestedAt >= now-90000
    }
    static func report(_ cfg:Config?, _ r:Report, _ profile:FeishuSetup, _ health:Health?, running:Bool,
                       invalid:Bool, legacy:Bool, pending:Bool) -> [String:Any] {
        let status:String
        switch profile {
        case .create: status="missing"
        case .login: status="login"
        case .bound: status="bound"
        case .invalid: status="conflict"
        }
        var issues = r.issues
        let mismatch = cfg.map { $0.owner != r.owner || $0.appId != r.appId } ?? false
        if invalid {issues.append("已有配置不完整，请在本机检查，不要覆盖。")}
        if mismatch {issues.append("飞书身份与现有绑定不同，需本人核对。")}
        if legacy {issues.append("检测到旧服务，禁止重复订阅。")}
        let current = running && health.map { $0.updatedAt >= time()-45000 && $0.updatedAt <= time()+1000 } == true
        let online = cfg?.enabled == true && current && health?.connection == "online"
        return ["version":appVersion, "profile":status,
                "nodeReady":r.nodeReady, "codexReady":r.codexReady, "larkReady":r.larkReady,
                "feishuReady":r.feishuReady, "configured":cfg != nil, "enabled":cfg?.enabled == true,
                "online":online, "busy":current && health?.activity != "idle",
                "loginItem":fm.fileExists(atPath:userAgent.path),
                "needsReview":invalid || legacy || mismatch || status=="conflict",
                "requestPending":pending, "issues":issues]
    }
    static func status() -> [String:Any] {
        let cfg=decode(file("settings.json"),Config.self)
        let r=Doctor.inspect(node:cfg?.node ?? "",codex:cfg?.codex ?? "",lark:cfg?.lark ?? "",verify:true)
        let h=decode(file("health.json"),Health.self)
        let running=h.map { $0.pid>1 && kill($0.pid,0)==0 } ?? false
        return report(cfg,r,FeishuSetup.inspect(FeishuSetup.target),h,running:running,
                      invalid:cfg==nil && fm.fileExists(atPath:file("settings.json").path),
                      legacy:fm.fileExists(atPath:oldAgent.path),pending:fm.fileExists(atPath:ticket.path))
    }
    static func handleCLI(_ args:[String]) -> Int32? {
        if args == ["--setup-status"] {
            guard let bytes=try? JSONSerialization.data(withJSONObject:status(),options:[.sortedKeys]) else{return 1}
            print(String(decoding:bytes,as:UTF8.self))
            return 0
        }
        if args == ["--setup-prompt"] {print(prompt);return 0}
        guard args == ["--setup"] else {return nil}
        let path=bundle.bundleURL.resolvingSymlinksInPath().path
        guard ["/Applications/FeishuCodex.app",home.appendingPathComponent("Applications/FeishuCodex.app").path].contains(path) else {
            print("请先将 FeishuCodex.app 安装到「应用程序」，然后重试。");return 2
        }
        do {
            // Local request can only open the interactive setup. No commands, credentials or settings are accepted.
            try secureDir(store)
            try write(Request(requestedAt:time()),ticket)
            let p=Process()
            p.executableURL=URL(fileURLWithPath:"/usr/bin/open")
            p.arguments=[path]
            try p.run();p.waitUntilExit()
            if p.terminationStatus != 0 {throw CocoaError(.executableNotLoadable)}
            print("已请求在 FeishuCodex 中检查配置。请在本机确认授权，使用 --setup-status 核验实际结果。")
            return 0
        }catch{
            try? fm.removeItem(at:ticket)
            print("无法打开配置引导，请从已安装的 FeishuCodex 设置页启动。")
            return 1
        }
    }
}

@MainActor extension Model {
    var damagedConfig:Bool {config==nil && fm.fileExists(atPath:file("settings.json").path)}
    func copySetup(_ board:NSPasteboard = .general) {
        board.clearContents()
        copiedSetup=board.setString(Setup.prompt,forType:.string)
        if !copiedSetup {issue="无法访问剪贴板，请点「查看指令」手动复制。"}
    }
    func handleSetupRequest(){
        guard !isLocked,!terminating,Setup.claim() else{return}
        showSetup()
        beginSetup()
    }
    func beginSetup() {
        guard !isLocked,!terminating else{return}
        if busy || worker != nil {
            info=workerOnline ? "服务已连接，现有配置和任务保持不变。":"服务正在连接，请等待检测完成。"
            return
        }
        if fm.fileExists(atPath:oldAgent.path) || damagedConfig {
            issue="检测到旧服务或无法读取的配置。请先检查数据目录，原有内容会保留。"
            return
        }
        if config != nil {
            check()
            return
        }
        check(assist:true)
    }
    func advanceSetup(_ r:Report) {
        guard !setupInProgress,!terminating,config==nil,!damagedConfig,
              !fm.fileExists(atPath:oldAgent.path),r.nodeReady,r.codexReady,r.larkReady else {return}
        switch FeishuSetup.inspect(FeishuSetup.target) {
        case .create where r.appId.isEmpty, .login where r.owner.isEmpty:
            setupInProgress=true
            authorizeFeishu()
            if authProcess==nil {setupInProgress=false}
        default:break
        }
    }
}
