import AppKit
import Foundation
import Darwin

/// This text deliberately includes no machine-specific path, login, diagnostics or event data.
enum Setup {
    static let environmentPrompt =
        "请全程代我准备这台 Mac 上的 AgentLink 运行环境。找到 AgentLink.app 并校验签名完整性，按包内 Contents/Resources/AI-SETUP.md 的「仅准备使用环境」操作。" +
        "运行 --environment-status，优先复用已有工具。需要选择时，只用日常语言问我习惯用 ChatGPT 还是 Google。" +
        "请直接从官方来源安装或修复需要的 Node.js 和目标智能体，自己处理命令、路径和排错，复检直到可用，登录或授权时再让我操作。" +
        "不输出凭据，不绑定账号，不更改已有配置、权限和项目。最后告诉我检查结果和下一步。"

    @MainActor static func copyEnvironmentPrompt(_ board: NSPasteboard = .general) -> Bool {
        board.clearContents()
        return board.setString(environmentPrompt, forType: .string)
    }

    static func instruction(channel: Channel, engine: Engine) -> String {
        let access = channel == .wechat
            ? "仅连接本人微信，二维码和验证码由我在本机处理。"
            : "优先复用本人的飞书机器人，未确认前不要新建。"
        return "请在这台 Mac 上配置 AgentLink，让" + channel.title + "连接 " + engine.title +
            "。在应用程序目录找到 AgentLink.app，先校验签名完整性，再按包内 Contents/Resources/AI-SETUP.md 的" +
            channel.title + "步骤操作。请直接检查 Node.js 和 " + engine.title +
            " CLI，缺失时从官方来源安装，自动排错并复检，不要让我手动运行命令。保留原有配置和项目，不输出凭据。" + access +
            "登录、授权和绑定由我确认，完成后请核验连接。"
    }
    static func prompt(for engine: Engine) -> String {
        instruction(channel: .feishu, engine: engine)
    }
    static func wechatPrompt(for engine: Engine) -> String {
        instruction(channel: .wechat, engine: engine)
    }
    static func memberPrompt(for engine: Engine) -> String {
        "请在这台 Mac 上为 AgentLink 的微信成员准备 " + engine.title + " CLI。先校验 AgentLink.app 的签名完整性，再按包内 Contents/Resources/AI-SETUP.md 的微信成员说明检查 Node.js 和 " +
        engine.title + " CLI，缺失时从官方来源安装，自动排错并复检，不要让我手动运行命令。登录由我确认，不输出凭据。保留主账号和成员的绑定、智能体、工作区及权限。只核验依赖，扫码和切换由我在 App 内完成。"
    }
    static let ticket = file("setup-request.json")
    struct Request: Codable { let requestedAt: Int64; let engine:Engine?; var wechat:Bool? }
    static func take<T:Decodable>(_ type:T.Type, from url:URL, limit:Int) -> T? {
        guard fm.fileExists(atPath:url.path) else {return nil}
        let local = url.deletingLastPathComponent().appendingPathComponent("request-" + UUID().uuidString)
        do { try fm.moveItem(at:url,to:local) } catch { return nil }
        defer { try? fm.removeItem(at:local) }
        var st=stat()
        guard lstat(local.path,&st)==0, st.st_mode & S_IFMT == S_IFREG, st.st_uid==getuid(),
              st.st_nlink==1, st.st_size>0, st.st_size<limit else {return nil}
        return decode(local,type)
    }
    static func claim() -> Request? {
        guard let r=take(Request.self,from:ticket,limit:256) else {return nil}
        let now=time()
        return r.requestedAt <= now && r.requestedAt >= now-90000 ? r : nil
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
        let selected=cfg?.bindings.feishu ?? r.engine
        let matches=(health?.engine ?? .codex) == selected
        let online = cfg?.enabled == true && current && matches && health?.connection == "online"
        return ["version":appVersion, "profile":status,
                "engine":selected.rawValue,"engineReady":r.engine==selected && r.ready,
                "agyReady":r.agyReady,"nodeReady":r.nodeReady, "codexReady":r.codexReady, "larkReady":r.larkReady,
                "feishuReady":r.feishuReady, "configured":cfg != nil, "enabled":cfg?.enabled == true,
                "online":online, "busy":current && health?.activity != "idle",
                "loginItem":fm.fileExists(atPath:userAgent.path),
                "needsReview":invalid || legacy || mismatch || status=="conflict",
                "requestPending":pending, "issues":issues]
    }
    static func status(_ requested:Engine?=nil) -> [String:Any] {
        let cfg=decode(file("settings.json"),Config.self)
        let r=Doctor.inspect(node:cfg?.node ?? "",codex:cfg?.codex ?? "",lark:cfg?.lark ?? "",verify:true,
                             agy:cfg?.agy ?? "",engine:cfg?.bindings.feishu ?? requested ?? .codex)
        let h=decode(file("health.json"),Health.self)
        let running=h.map { $0.pid>1 && kill($0.pid,0)==0 } ?? false
        return report(cfg,r,FeishuSetup.inspect(FeishuSetup.target),h,running:running,
                      invalid:cfg==nil && fm.fileExists(atPath:file("settings.json").path),
                      legacy:fm.fileExists(atPath:oldAgent.path),pending:fm.fileExists(atPath:ticket.path))
    }
    static func handleCLI(_ args:[String]) -> Int32? {
        if let code=Diagnosis.handleCLI(args) {return code}
        guard let action=args.first, ["--environment-status","--setup-status","--setup-prompt","--setup","--wechat-status","--wechat-prompt","--wechat-setup"].contains(action) else {return nil}
        let selected=args.count==3 && args[1]=="--engine" ? Engine(rawValue:args[2]):nil
        guard args.count==1 || selected != nil else {print("可使用 --engine codex 或 --engine antigravity");return 2}
        if action=="--environment-status" {
            guard let bytes=try? JSONSerialization.data(withJSONObject:LocalEnvironment.status(selected),
                                                        options:[.sortedKeys]) else{return 1}
            print(String(decoding:bytes,as:UTF8.self))
            return 0
        }
        if action=="--wechat-prompt" {
            print(wechatPrompt(for:selected ?? decode(WeChatProfile.location,WeChatProfile.self)?.engine ?? .codex));return 0
        }
        if action=="--wechat-status" {
            let p=decode(WeChatProfile.location,WeChatProfile.self)
            let h=p.flatMap {decode($0.status,Health.self)}
            let e=p?.engine ?? selected ?? .codex
            let defaults=decode(file("settings.json"),Config.self)?.paths ?? Paths()
            let paths=p?.preferences(defaults) ?? defaults
            let r=Doctor.inspect(node:paths.node,codex:paths.codex,lark:"",verify:true,agy:paths.agy,engine:e,requireFeishu:false)
            let live=h.map{$0.pid>1 && kill($0.pid,0)==0 && time()-$0.updatedAt<65000 && $0.updatedAt<=time()+1000} ?? false
            let obj:[String:Any]=["version":appVersion,"channel":"wechat","configured":p != nil,"engine":e.rawValue,
                "enabled":p?.enabled==true,"engineReady":r.ready,"nodeReady":r.nodeReady,"expired":p?.expired==true,
                "online":p?.enabled==true && live && h?.connection=="online" && h?.engine==e,
                "busy":live && h?.activity != "idle","issues":r.issues,
                "needsReview":p==nil && fm.fileExists(atPath:WeChatProfile.location.path)]
            guard let bytes=try? JSONSerialization.data(withJSONObject:obj,options:[.sortedKeys]) else {return 1}
            print(String(decoding:bytes,as:UTF8.self));return 0
        }
        if action=="--setup-status" {
            guard let bytes=try? JSONSerialization.data(withJSONObject:status(selected),options:[.sortedKeys]) else{return 1}
            print(String(decoding:bytes,as:UTF8.self))
            return 0
        }
        if action=="--setup-prompt" {
            print(prompt(for:selected ?? decode(file("settings.json"),Config.self)?.bindings.feishu ?? .codex)); return 0
        }
        let path=bundle.bundleURL.resolvingSymlinksInPath().path
        guard AppLocation.validPaths.contains(path) else {
            print("请先将 AgentLink.app 安装到「应用程序」，然后重试。");return 2
        }
        do {
            // Local request can only open the interactive setup. No commands, credentials or settings are accepted.
            try secureDir(store)
            try write(Request(requestedAt:time(),engine:selected,wechat:action=="--wechat-setup"),ticket)
            let p=Process()
            p.executableURL=URL(fileURLWithPath:"/usr/bin/open")
            p.arguments=[path]
            try p.run();p.waitUntilExit()
            if p.terminationStatus != 0 {throw CocoaError(.executableNotLoadable)}
            if action=="--wechat-setup" {print("请在 AgentLink 微信页中扫码并确认，使用 --wechat-status 核验。");return 0}
            print("已请求在 AgentLink 中检查配置。请在本机确认授权，使用 --setup-status 核验实际结果。")
            return 0
        }catch{
            try? fm.removeItem(at:ticket)
            print("无法打开配置引导，请从已安装的 AgentLink 设置页启动。")
            return 1
        }
    }
}

@MainActor extension Model {
    var damagedConfig:Bool {config==nil && fm.fileExists(atPath:file("settings.json").path)}
    @discardableResult
    func copySetup(_ board: NSPasteboard = .general, channel: Channel = .feishu) -> Bool {
        let selection = channel == .wechat ? wx.engine : engine
        let text = Setup.instruction(channel: channel, engine: selection)
        board.clearContents()
        let copied = board.setString(text, forType: .string)
        copiedSetup = channel == .feishu && copied
        wx.copied = channel == .wechat && copied
        return copied
    }
    func handleSetupRequest(){
        guard !isLocked,!wx.locked,!weChatPairing,!isBindingWeChat,!showingFeedback,!terminating,let request=Setup.claim() else{return}
        awaitingEngine=nil
        if request.wechat==true {
            showWechat()
            guard !wx.bound else {return}
            if let engine = request.engine, engine != wx.engine { wx.copied = false; wx.engine = engine }
            wx.check(.pair,projects:projects)
            return
        }
        showSetup()
        if let selected=request.engine {
            if config==nil {
                if engine != selected { copiedSetup = false; engine = selected }
            }
            else if activeEngine != selected {
                info="当前已绑定 "+activeEngine.title+"。请在设置中选择 "+selected.title+" 并确认更换。"
                return
            }
        }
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
              !fm.fileExists(atPath:oldAgent.path),r.nodeReady,r.ready,r.larkReady else {return}
        switch FeishuSetup.inspect(FeishuSetup.target) {
        case .create where r.appId.isEmpty, .login where r.owner.isEmpty:
            setupInProgress=true
            authorizeFeishu()
            if authProcess==nil {setupInProgress=false}
        default:break
        }
    }
}
