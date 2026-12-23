import AppKit
import SwiftUI
import Foundation

/// Standalone local checks. Compile instead of App.swift. Never start the service,
/// claim a setup request, call Doctor.inspect, or use the user's pasteboard.
@main @MainActor
struct SetupTests {
    static func main() throws {
        SleepTests.run()
        try StorageTests.run()
        try VaultTests.run()
        try MemberTests.run()
        try EnvironmentTests.run()
        try FeedbackTests.run()
        try DiagnosisTests.run()
        try DiagnosisViewTests.run()
        try userJourney()
        let project = Project(name:"PRIVATE_PROJECT_5179", cwd:"/Users/fixture-771/PRIVATE_PROJECT_5179")
        var report = Report()
        report.appId = "cli_fixture_529164"
        report.owner = "ou_fixture_203743"
        report.name = "PRIVATE_USER_11609"
        report.node = "/opt/fixture-impl-8199/bin/node"
        report.codex = "/opt/fixture-impl-8199/bin/codex"
        report.lark = "/opt/fixture-impl-8199/bin/lark-cli"
        report.codexReady = true
        report.nodeReady = true
        report.larkReady = true
        report.feishuReady = true
        let cfg = Config(owner:report.owner, appId:report.appId, codex:report.codex,
                         lark:report.lark, projects:[project], node:report.node, enabled:true)
        var h = Health()
        h.pid = 753091
        h.updatedAt = time()
        h.connection = "online"
        h.project = project.name
        h.lastEvent = "PRIVATE_EVENT_24625"
        h.lastError = "PRIVATE_ERROR_62253"
        let sensitive = [report.appId, report.owner, report.name, report.node, report.codex, report.lark,
                         project.name, project.cwd, h.lastEvent, h.lastError, "753091", "fixture-", "cli_",
                         "ou_", "/Users/", "user_code=", "app_secret", "client_secret", "access_token"]
        func checkPrivate(_ text:String) {
            for key in sensitive {
                precondition(!text.localizedCaseInsensitiveContains(key), "Sensitive fixture escaped into output")
            }
        }
        let allowed = Set(["version","profile","engine","engineReady","agyReady","nodeReady","codexReady","larkReady","feishuReady",
                           "configured","enabled","online","busy","loginItem","needsReview","requestPending","issues"])
        var count = 0
        func expect(_ config:Config?, _ r:Report, _ profile:FeishuSetup, _ heartbeat:Health?,
                    running:Bool = true, invalid:Bool = false, legacy:Bool = false, pending:Bool = false,
                    status:String = "bound", review:Bool = false, online:Bool = false,
                    busy:Bool = false, issueContains:String? = nil) throws {
            let obj = Setup.report(config,r,profile,heartbeat,running:running,invalid:invalid,legacy:legacy,pending:pending)
            precondition(Set(obj.keys) == allowed, "Unexpected report fields")
            precondition(obj["profile"] as? String == status, "Wrong profile")
            precondition(obj["version"] as? String == appVersion)
            precondition(obj["loginItem"] is Bool)
            let chosen=config?.bindings.feishu ?? r.engine
            precondition(obj["engine"] as? String == chosen.rawValue)
            precondition(obj["engineReady"] as? Bool == (r.engine==chosen && r.ready))
            precondition(obj["agyReady"] as? Bool == r.agyReady)
            let flags = ["online":online, "busy":busy, "needsReview":review, "requestPending":pending,
                         "configured":config != nil, "enabled":config?.enabled == true,
                         "nodeReady":r.nodeReady, "codexReady":r.codexReady,
                         "larkReady":r.larkReady, "feishuReady":r.feishuReady]
            for (key, value) in flags {
                precondition((obj[key] as? Bool) == value, "Incorrect flag \(key) in case \(count+1)")
            }
            guard let issues = obj["issues"] as? [String] else { fatalError("Missing issues") }
            precondition(issues.starts(with:r.issues))
            if let clue = issueContains { precondition(issues.contains { $0.contains(clue) }) }
            let bytes = try JSONSerialization.data(withJSONObject:obj,options:[.withoutEscapingSlashes,.sortedKeys])
            checkPrivate(String(decoding:bytes,as:UTF8.self))
            count += 1
        }

        var empty = Report()
        empty.issues = ["缺少依赖。"]
        try expect(nil,empty,.create,nil,running:false,pending:true,status:"missing")
        var login = report
        login.owner = ""; login.name = ""; login.feishuReady = false
        try expect(nil,login,.login(report.appId),nil,running:false,status:"login")
        try expect(nil,report,.bound,nil,running:false)
        try expect(nil,empty,.invalid,nil,status:"conflict",review:true)
        try expect(nil,report,.bound,nil,invalid:true,review:true,issueContains:"不完整")
        try expect(cfg,report,.bound,nil,legacy:true,review:true,issueContains:"旧服务")
        var different = report
        different.owner = "ou_other_7781"
        try expect(cfg,different,.bound,nil,review:true,issueContains:"身份")
        different = report
        different.appId = "cli_other_4272"
        try expect(cfg,different,.bound,nil,review:true,issueContains:"身份")

        try expect(cfg,report,.bound,h,online:true)
        var paused = cfg
        paused.enabled = false
        try expect(paused,report,.bound,h)
        try expect(cfg,report,.bound,nil)
        for activity in ["running","retrying","approval","stopping","uploading"] {
            h.activity = activity
            precondition(h.hasTask && h.canInterrupt == !["stopping","uploading"].contains(activity))
            try expect(cfg,report,.bound,h,pending:true,online:true,busy:true)
        }
        for wechat in [false,true] {
            precondition(activityText("codex_retry",wechat:wechat) == "Codex 正在重连")
            precondition(activityText("result_recalled",wechat:wechat)?.contains("上次回复") == true)
            precondition(activityText("engine_switched_notified",wechat:wechat)?.contains("切换通知") == true)
            precondition(activityText("engine_switch_notice_unavailable",wechat:wechat)?.contains("切换通知") == true)
        }
        // Feishu Config.updated emits engineNoticeID only on actual engine switches, never on bind/reset/same-engine.
        let firstBind = Config.updated(from:nil, result:report, projects:[project])
        precondition(firstBind.welcomeID != nil && firstBind.engineNoticeID == nil)
        let sameEngine = Config.updated(from:firstBind, result:report, projects:[project])
        precondition(sameEngine.welcomeID == firstBind.welcomeID && sameEngine.engineNoticeID == nil)
        var switchToAgyReport = report
        switchToAgyReport.engine = .antigravity; switchToAgyReport.agy = "/sandbox/test/agy"
        let switchedToAgy = Config.updated(from:firstBind, result:switchToAgyReport, projects:[project])
        precondition(switchedToAgy.welcomeID == firstBind.welcomeID && switchedToAgy.engineNoticeID != nil)
        let sameAgy = Config.updated(from:switchedToAgy, result:switchToAgyReport, projects:[project])
        precondition(sameAgy.engineNoticeID == switchedToAgy.engineNoticeID)
        let switchedBack = Config.updated(from:switchedToAgy, result:report, projects:[project])
        precondition(switchedBack.engineNoticeID != nil && switchedBack.engineNoticeID != switchedToAgy.engineNoticeID)
        let resetBind = Config.updated(from:switchedBack, result:report, projects:[project], reset:true)
        precondition(resetBind.welcomeID != nil && resetBind.welcomeID != switchedBack.welcomeID && resetBind.engineNoticeID == nil)
        for code in ["reply_sent","result_delivered","result_recalled"] {
            precondition(activityText(code,wechat:true)?.contains("已提交微信") == true)
        }
        try assistantModes(firstBind,report:report,google:switchToAgyReport)
        try expect(cfg,report,.bound,h,running:false)
        h.updatedAt = time() - 46_000
        try expect(cfg,report,.bound,h)
        h.updatedAt = time() + 60_000
        try expect(cfg,report,.bound,h)
        h.updatedAt = time(); h.connection = "connecting"; h.activity = "idle"
        try expect(cfg,report,.bound,h)

        var agy=cfg
        agy.bindings.feishu = .antigravity
        agy.agy="/sandbox/test/agy";agy.codex=""
        var google=report
        google.codex="";google.codexReady=false;google.agyReady=true;google.engine = .antigravity
        h.connection="online";h.engine = .antigravity
        try expect(agy,google,.bound,h,online:true)
        try expect(cfg,report,.bound,h)
        try expect(nil,google,.bound,nil)
        h.engine=nil
        try expect(agy,google,.bound,h)
        var object=try JSONSerialization.jsonObject(with:JSONEncoder().encode(cfg)) as! [String:Any]
        object.removeValue(forKey:"bindings")
        let old=try JSONDecoder().decode(Config.self,from:JSONSerialization.data(withJSONObject:object))
        precondition(old.bindings.feishu == .codex && old.agy == nil && old.projects == cfg.projects)
        for invalid:Any in [NSNull(), ["feishu":"auto"], ["feishu":false], ["other":"codex"]] as [Any] {
            object["bindings"]=invalid
            let test=try JSONSerialization.data(withJSONObject:object)
            precondition((try? JSONDecoder().decode(Config.self,from:test))==nil)
        }
        let restored=try JSONDecoder().decode(Config.self,from:JSONEncoder().encode(agy))
        precondition(restored.bindings.feishu == .antigravity && restored.agy==agy.agy && restored.codex.isEmpty)
        let app="/Applications/AgentLink.app"
        let previous=home.appendingPathComponent("Applications/FeishuCodex.app").path
        let suffix="/Contents/Helpers/lark-cli"
        precondition(AppLocation.larkPath(previous+suffix,bundlePath:app)==app+suffix)
        precondition(AppLocation.larkPath("/opt/cli",bundlePath:app)=="/opt/cli")
        var item:[String:Any]=["Label":"local.feishu.codex.menu","RunAtLoad":true,"ProgramArguments":["/usr/bin/open","-gj",previous,"--args","--login"]]
        precondition(AppLocation.shouldUpdateLogin(item,bundlePath:app))
        item["RunAtLoad"]=false
        precondition(!AppLocation.shouldUpdateLogin(item,bundlePath:app))
        for e in Engine.allCases {
            let prompt=Setup.prompt(for:e)
            checkPrivate(prompt)
            for key in ["AgentLink.app","AI-SETUP.md","签名","优先复用","飞书","Node.js","官方来源",e.title+" CLI"] {
                precondition(prompt.contains(key), "Setup prompt lacks \(key)")
            }
            precondition(!prompt.contains("\n"))
        }
        let origin="https://ilinkai.weixin.qq.com"
        let loginWX=WeChatCredential(owner:"user123456@im.wechat",botId:"test1234@im.bot",
            token:"fixture-private-value",baseURL:origin,boundAt:1234)
        precondition(loginWX.isValid && loginWX.ownerSuffix=="3456")
        precondition(WeChatCredential.normalizedBaseURL(origin+"/")==origin)
        precondition(WeChatCredential.normalizedBaseURL("https://ilinkai2.weixin.qq.com") != nil)
        for fake in ["http://ilinkai.weixin.qq.com",origin+".example.com",origin+"/path",origin+"?key=a",
                     origin+"@example.org",origin+":443",origin+"#x","https://ilinkai%2eweixin.qq.com"] {
            precondition(WeChatCredential.normalizedBaseURL(fake)==nil)
        }
        let invalidWX=WeChatCredential(owner:"user@im.bot",botId:loginWX.botId,token:loginWX.token,baseURL:origin,boundAt:1234)
        precondition(!invalidWX.isValid)
        precondition(!WeChatProfile.valid([Project(name:"no",cwd:"/")]))
        for e in Engine.allCases {
            let prompt=Setup.wechatPrompt(for:e)
            precondition(!prompt.contains("\n") && !prompt.contains("飞书"))
            for key in ["AgentLink.app", "AI-SETUP.md", "签名", "微信", "Node.js", "官方来源", e.title+" CLI", "验证码"] {
                precondition(prompt.contains(key), "WeChat setup prompt lacks \(key)")
            }
            checkPrivate(prompt)
            let memberPrompt = Setup.memberPrompt(for: e)
            checkPrivate(memberPrompt)
            for key in ["微信成员", "签名", "Node.js", e.title + " CLI", "只核验依赖", "保留主账号", "权限"] {
                precondition(memberPrompt.contains(key), "Incomplete member setup prompt")
            }
            precondition(!memberPrompt.contains(e == .codex ? "Antigravity":"Codex"))
            precondition(!memberPrompt.contains("--wechat-setup") && !memberPrompt.contains("\n"))
            let wp=WeChatProfile(key:UUID(),ownerLabel:loginWX.ownerSuffix,engine:e,node:report.node,
                bin:e == .codex ? report.codex:"/opt/fixture/bin/agy",enabled:true,expired:false,
                projects:[Project(name:"飞书工作区",cwd:project.cwd)])
            let disk=String(decoding:try JSONEncoder().encode(wp),as:UTF8.self)
            for value in [loginWX.token,loginWX.owner,loginWX.botId,loginWX.baseURL,report.appId,report.owner] {
                precondition(!disk.contains(value) && !prompt.contains(value))
            }
            let data=try wp.bootData(loginWX)
            let obj=try JSONSerialization.jsonObject(with:data) as! [String:Any]
            precondition(obj["bin"] as? String==wp.bin && obj["engine"] as? String==e.rawValue)
            precondition(obj["token"] as? String==loginWX.token && obj["owner"] as? String==loginWX.owner)
            precondition(obj["botId"] as? String==loginWX.botId && obj["boundAt"] as? Int==1234)
            precondition((obj["projects"] as? [[String:String]])?.first?["name"]=="默认工作区")
            precondition(obj["lark"]==nil && obj["appId"]==nil && (try? wp.bootData(invalidWX))==nil)
        }
        _ = NSApplication.shared
        let testProfile=WeChatProfile(key:UUID(),ownerLabel:loginWX.ownerSuffix,engine:.codex,
            node:report.node,bin:report.codex,enabled:true,expired:false,projects:[project])
        // A simulated Keychain prompt must not prevent the main queue from
        // servicing the menu or dispatching another channel's startup.
        for allow in [true,false] {
            let gate=DispatchSemaphore(value:0)
            var menuReady=false,completed=false
            WeChatKeychain.prepare(testProfile,read:{key in
                precondition(key==testProfile.key && !Thread.isMainThread)
                precondition(gate.wait(timeout:.now()+4) == .success)
                if !allow {throw CocoaError(.fileReadNoPermission)}
                return loginWX
            },ready:{data in
                precondition(Thread.isMainThread && menuReady && (data != nil)==allow)
                completed=true
            })
            DispatchQueue.main.async {menuReady=true;gate.signal()}
            let until=Date().addingTimeInterval(5)
            while !completed && Date()<until {RunLoop.current.run(until:Date().addingTimeInterval(0.01))}
            precondition(completed)
        }
        print("PASS · menu remains responsive through simulated credential allow and denial")
        let board = NSPasteboard.withUniqueName()
        defer {board.releaseGlobally()}
        let m = Model() // init only reads defaults. Use synthetic values before creating views.
        m.report = report; m.projects = [project]; m.health = h; m.events = []
        m.paths = Paths(node:report.node,codex:report.codex,lark:report.lark)
        m.issue = ""; m.info = ""; m.login = false
        var layouts=0
        for selected in Engine.allCases {
          m.engine=selected
          for installed in [false,true] {
            m.config = installed ? cfg : nil
            m.needsSetup = !installed
            precondition(m.activeEngine == (installed ? .codex:selected))
            precondition(m.engineDirty == (installed && selected != .codex))
            m.copiedSetup = false
            precondition(SetupCard(m: m).recommendsAI == (!installed || selected != .codex))
            for copied in [false,true] {
                if copied {
                    board.clearContents()
                    precondition(board.setString(project.cwd,forType:.string))
                    m.copySetup(board)
                    precondition(m.copiedSetup && m.issue.isEmpty)
                    precondition(board.string(forType:.string)==Setup.prompt(for:selected))
                    checkPrivate(board.string(forType:.string) ?? "")
                    precondition(m.worker == nil && m.authProcess == nil && !m.checking && !m.changing)
                }
                for width:CGFloat in [710,750,870] { // Window widths minus the 25 pt side insets.
                    let host = NSHostingController(rootView:SetupCard(m:m))
                    let size = host.sizeThatFits(in:CGSize(width:width,height:1000))
                    precondition(size.width > 0 && size.width <= width+1 && size.height > 0 && size.height <= (installed ? 210 : 244),
                                 "SetupCard too large at \(width) pt: \(size)")
                    layouts += 1
                }
            }
        }
        }

        // The helper can differ from the target CLI. An unavailable engine
        // must leave the copy action usable even before a WeChat QR is requested.
        for engine in Engine.allCases {
            m.engine = engine == .codex ? .antigravity : .codex
            m.wx.engine = engine
            var missing = Report()
            missing.engine = engine
            m.wx.report = missing
            m.wx.copied = false
            for copied in [false, true] {
                if copied {
                    precondition(m.copySetup(board, channel: .wechat))
                    let text = board.string(forType: .string) ?? ""
                    checkPrivate(text)
                    precondition(text == Setup.wechatPrompt(for: engine))
                    precondition(!text.contains(m.engine.title) && m.wx.copied && !m.copiedSetup)
                    precondition(!m.wx.showingQR && !m.wx.checking && !m.wx.changing)
                }
                let card = SetupCard(m: m, channel: .wechat)
                precondition(card.recommendsAI)
                for width: CGFloat in [710, 750, 870] {
                    let host = NSHostingController(rootView: card)
                    let size = host.sizeThatFits(in: CGSize(width: width, height: 1000))
                    precondition(size.width > 0 && size.width <= width + 1 && size.height > 0 && size.height <= (m.wx.bound ? 210 : 244),
                                 "WeChat setup too large at \(width) pt: \(size)")
                    layouts += 1
                }
            }
        }
        m.wx.report = nil
        m.wx.copied = false
        memberEngineControls()
        for key in ["按需审批","运行命令","修改或删除工作区文件","超出沙箱权限","申请批准"] {
            precondition(Engine.codex.connectionHint.contains(key))
        }
        precondition(!Engine.antigravity.connectionHint.contains("按需审批"))
        precondition(Channel.feishu.approvalHint.contains("审批卡片"))
        for channel in Channel.allCases { precondition(channel.approvalHint.contains("/测试审批")) }
        for key in ["引用原审批消息","「批准」或「拒绝」","无法核对引用","批准 口令","拒绝 口令"] {
            precondition(Channel.wechat.approvalHint.contains(key))
        }
        precondition(Channel.visible(feishu:false,wechat:false,expired:false).isEmpty)
        precondition(Channel.visible(feishu:true,wechat:false,expired:false)==[.feishu])
        precondition(Channel.visible(feishu:false,wechat:true,expired:false)==[.wechat])
        precondition(Channel.visible(feishu:true,wechat:true,expired:false)==[.feishu,.wechat])
        precondition(Channel.visible(feishu:false,wechat:false,expired:true)==[.wechat])
        let fallback=Project(name:"飞书工作区",cwd:home.appendingPathComponent("Projects/FeishuWorkspace").path)
        precondition(fallback.title=="默认工作区" && fallback.matches("飞书工作区") && fallback.matches("默认工作区"))
        let changedTitle=Project(name:"日常工作",cwd:fallback.cwd)
        precondition(changedTitle.title=="日常工作" && changedTitle.matches("日常工作") && !changedTitle.matches("默认工作区"))
        m.projects=[fallback,Project(name:"Photos",cwd:"/tmp/al-names-photos")]
        precondition(m.workspaceNameIssue("日常工作",for:fallback)==nil)
        precondition(m.workspaceNameIssue("photos",for:fallback) != nil)
        precondition(m.workspaceNameIssue("123",for:fallback) != nil)
        precondition(m.workspaceNameIssue("默认工作区",for:m.projects[1]) != nil)
        m.config=cfg
        m.engine = .codex
        m.projects=[project]
        m.health=h
        m.health.activity="retrying"
        m.wx.health.activity="retrying"
        for channel in Channel.allCases {
            precondition(m.taskLabel(channel) == "Codex 正在重连" && !m.canSwitch(channel))
        }
        m.health.activity="idle"
        m.wx.health.activity="idle"
        precondition(!m.health.hasTask && !m.health.canInterrupt)
        m.health.projectIndex=0
        precondition(m.currentProject(.feishu)==project && !m.canSwitch(.feishu))
        let request=ProjectSelection(channel:.feishu,pid:h.pid,at:h.updatedAt,index:0)
        let wire=try JSONSerialization.jsonObject(with:JSONEncoder().encode(request)) as! [String:Any]
        precondition(Set(wire.keys)==["pid","at","index"])
        precondition(request.result(m.health,now:h.updatedAt+100) == .waiting)
        precondition(request.result(m.health,now:h.updatedAt+35000) == .unknown)
        m.health.projectRequestAt=h.updatedAt
        m.health.projectRequestOK=false
        precondition(request.result(m.health,now:h.updatedAt+1200) == .rejected)
        m.health.projectRequestOK=true
        precondition(request.result(m.health,now:h.updatedAt+1200) == .confirmed)
        m.health.projectIndex=1
        precondition(request.result(m.health,now:h.updatedAt+1200) == .rejected)
        m.health.pid+=1
        precondition(request.result(m.health,now:h.updatedAt+1200) == .unknown)
        m.navigate(2,section:.history)
        m.navigate(3)
        precondition(m.tab==3 && m.detail == .connection)
        m.wx.showingQR=true
        m.navigate(4)
        precondition(m.tab==3)
        m.wx.showingQR=false
        var windows=0
        for width:CGFloat in [760,798,920] {
            for tab in [0,2,3,4] {
                for section in (Channel(rawValue:tab)==nil ? [.connection]:ChannelSection.allCases) {
                    m.navigate(tab,section:section)
                    let checkBoth = Channel(rawValue:tab) != nil && section == .connection
                    for engine in (checkBoth ? Engine.allCases : [.codex]) {
                        m.engine=engine
                        m.wx.engine=engine
                        let host=NSHostingController(rootView:WindowRoot(m:m))
                        let size=host.sizeThatFits(in:CGSize(width:width,height:555))
                        precondition(size.width>0 && size.width<=width+1 && size.height>0 && size.height<=556,
                                     "AgentLink layout too large: \(tab) \(section) \(engine.title) \(size)")
                        windows+=1
                    }
                }
            }
        }
        let transitions:[(String,ServiceAction,String)]=[
            ("idle",.pause,"pause.fill"), ("running",.interrupt,"stop.fill"),
            ("retrying",.interrupt,"stop.fill"), ("approval",.rejectAndStop,"stop.fill"),
            ("stopping",.stopping,"hourglass"), ("uploading",.uploading,"arrow.up.circle")
        ]
        for channel in Channel.allCases {
            var state=Health()
            let start=ServiceAction(enabled:false,busy:false,health:state)
            precondition(start == .start && start.symbol=="play.fill" && start.title(channel)=="启动"+channel.title)
            for (activity,expected,symbol) in transitions {
                state.activity=activity
                let item=ServiceAction(enabled:true,busy:state.hasTask,health:state)
                precondition(item == expected && item.symbol==symbol)
                precondition(NSImage(systemSymbolName:item.symbol,accessibilityDescription:nil) != nil)
                if item == .pause {precondition(item.title(channel)=="暂停"+channel.title)}
                if item == .rejectAndStop {precondition(item.title(channel)=="拒绝并中断")}
            }
        }
        var readout=Health()
        for value:Bool? in [nil,false,true] {
            readout.codexAutoReview=value
            let decoded=try JSONDecoder().decode(Health.self,from:JSONEncoder().encode(readout))
            precondition(decoded.codexAutoReview==value)
            precondition(decoded.reviewIndicator(channel:.wechat,engine:.codex)?.active==value)
            precondition(decoded.reviewIndicator(channel:.wechat,engine:.antigravity)==nil)
        }
        let modes=[("preferred","待下轮确认"),("active","最近一轮使用 Auto"),
                   ("manual","Auto 已关闭"),("fallback","Auto 不可用")]
        for (mode,hint) in modes {
            readout.antigravityReview=mode
            readout.codexAutoReview=mode != "active"
            let decoded=try JSONDecoder().decode(Health.self,from:JSONEncoder().encode(readout))
            let indicator=decoded.reviewIndicator(channel:.wechat,engine:.antigravity)
            precondition(indicator?.text.contains(hint)==true && indicator?.active == (mode=="active"))
            precondition(decoded.reviewIndicator(channel:.wechat,engine:.codex)?.active==readout.codexAutoReview)
            let feishuAgy=decoded.reviewIndicator(channel:.feishu,engine:.antigravity)
            precondition(feishuAgy?.text.contains(hint)==true && feishuAgy?.active == (mode=="active"))
            precondition(decoded.reviewIndicator(channel:.feishu,engine:.codex)?.active==false)
        }
        readout.antigravityReview="unknown"
        precondition(readout.reviewIndicator(channel:.wechat,engine:.antigravity)==nil)
        m.config=cfg;m.config?.enabled=true;m.enabled=true;m.needsSetup=false
        m.config?.projects=[Project(name:String(repeating:"超长工作区-Workspace",count:12),cwd:project.cwd)]
        m.health.projectIndex=0
        m.paths=cfg.paths
        for engine in Engine.allCases {
            m.config?.bindings.feishu=engine;m.engine=engine
            for channel in Channel.allCases {
                let row=NSHostingController(rootView:QuickChannel(m:m,channel:channel,open:{_,_ in}))
                let fit=row.sizeThatFits(in:CGSize(width:292,height:300))
                precondition(fit.width<=293 && fit.height<90,"Channel row overflow: \(fit)")
            }
        }
        for page in [ChannelSection.workspace, .history] {
            m.navigate(Channel.feishu.id, section:page)
            precondition(m.detail == page && m.weChatRoute == nil)
            m.backFromPage()
            precondition(m.tab == Channel.feishu.id && m.detail == .connection)
            m.backFromPage()
            precondition(m.tab == 0)
        }
        m.navigate(Channel.feishu.id)
        for agent in Engine.allCases {
            m.config?.bindings.feishu=agent
            m.engine=agent
            let picker=NSHostingController(rootView:FeishuEngineChooser(m:m))
            let fit=picker.sizeThatFits(in:CGSize(width:328,height:500))
            precondition(fit.width<=329 && fit.height<450)
            let host=NSHostingController(rootView:WindowRoot(m:m))
            let frame=host.sizeThatFits(in:CGSize(width:760,height:555))
            precondition(frame.width<=761 && frame.height<=556)
            m.checking=true
            precondition(!m.canChooseFeishuEngine)
            m.checking=false
        }
        let quick=NSHostingController(rootView:QuickPanel(m:m,open:{_,_ in},quit:{}))
        let panelSize=quick.sizeThatFits(in:CGSize(width:326,height:900))
        precondition(panelSize.width<=327 && panelSize.height<550)
        print("PASS · WeChat identity, credential isolation, channel visibility, navigation, project receipts, \(windows) app layouts, menu panel, 14 channel actions and review indicator")
        print("PASS · \(count) setup reports, 6 private pasteboard checks, \(layouts) SetupCard layouts")
    }
    private static func assistantModes(_ bound: Config, report: Report, google: Report) throws {
        func expectOnDemand(_ cfg:Config) {
            precondition(cfg.usesAssistant && cfg.assistantFollow==false && cfg.assistantAutoReply==false)
            precondition(cfg.assistantFollowAt==nil && !cfg.permits(.follow) && !cfg.permits(.autoReply))
        }
        expectOnDemand(bound)
        let grant=bound.assistantModeAt!
        var legacy=bound
        legacy.assistantMode=nil;legacy.assistantModeAt=nil
        legacy.assistantFollow=nil;legacy.assistantAutoReply=nil
        expectOnDemand(Config.updated(from:legacy,result:report,projects:bound.projects))
        legacy.assistantMode=false;legacy.assistantModeAt=1234
        expectOnDemand(Config.updated(from:legacy,result:report,projects:bound.projects))
        legacy.assistantMode=true
        let optedIn=Config.updated(from:legacy,result:report,projects:bound.projects)
        precondition(optedIn.assistantModeAt==1234 && optedIn.assistantFollowAt==1234 && optedIn.permits(.autoReply))
        for invalid in [nil, 0, 1233, Int64.max] as [Int64?] {
            var partial=optedIn
            partial.assistantFollowAt=invalid
            expectOnDemand(Config.updated(from:partial,result:report,projects:bound.projects))
        }
        legacy.assistantModeAt=Int64.max
        expectOnDemand(Config.updated(from:legacy,result:report,projects:bound.projects))
        var enabled=bound
        precondition(!enabled.setAssistantOption(.autoReply,true))
        precondition(enabled.setAssistantOption(.follow,true) && enabled.permits(.follow) && !enabled.permits(.autoReply))
        let since=enabled.assistantFollowAt!
        precondition(enabled.setAssistantOption(.autoReply,true) && enabled.permits(.autoReply))
        precondition(!enabled.setAssistantOption(.follow,true) && enabled.assistantModeAt==grant && enabled.assistantFollowAt==since)
        let bytes=try JSONEncoder().encode(enabled)
        let wire=try JSONSerialization.jsonObject(with:bytes) as! [String:Any]
        precondition(wire["assistantMode"] as? Bool == true && wire["assistantModeAt"] as? Int64 == grant)
        precondition(wire["assistantFollow"] as? Bool == true && wire["assistantAutoReply"] as? Bool == true)
        precondition(wire["assistantFollowAt"] as? Int64 == since)
        let saved=try JSONDecoder().decode(Config.self,from:bytes)
        let projects=bound.projects+[Project(name:"Later",cwd:"/test/later")]
        var paused=Config.updated(from:saved,result:report,projects:projects,enabled:false)
        precondition(paused.permits(.autoReply) && paused.assistantModeAt==grant && paused.enabled==false)
        precondition(paused.assistantFollowAt==since && paused.setAssistantOption(.follow,false))
        expectOnDemand(paused)
        precondition(paused.assistantModeAt==grant && paused.projects==projects && paused.welcomeID==bound.welcomeID && paused.engineNoticeID==nil)
        var switched=Config.updated(from:saved,result:google,projects:projects)
        expectOnDemand(switched)
        precondition(switched.setAssistantOption(.follow,true) && switched.usesAssistant)
        let agyGrant=switched.assistantModeAt!
        precondition(agyGrant > grant)
        let backToCodex=Config.updated(from:switched,result:report,projects:projects)
        expectOnDemand(backToCodex)
        precondition(backToCodex.assistantModeAt!>agyGrant)
        expectOnDemand(Config.updated(from:saved,result:report,projects:projects,reset:true))
        var other=report
        other.appId="other"
        expectOnDemand(Config.updated(from:saved,result:other,projects:projects))
        other=report
        other.owner="other"
        expectOnDemand(Config.updated(from:saved,result:other,projects:projects))

        let m=Model()
        m.needsSetup=false
        for cfg in [bound,saved,switched,backToCodex] {
            m.config=cfg
            m.projects=cfg.projects
            m.paths=cfg.paths
            m.engine=cfg.bindings.feishu
            precondition(m.usesAssistant(.feishu)==cfg.usesAssistant)
            precondition(m.canChangeAssistant(.feishu)==cfg.supportsAssistant)
            precondition(m.canChooseAssistant(.follow, for:.feishu))
            precondition(m.canChooseAssistant(.autoReply, for:.feishu)==cfg.permits(.follow))
            m.changing=true
            precondition(!m.canChangeAssistant(.feishu))
            m.changing=false
            for channel in Channel.allCases {
                let mode=NSHostingController(rootView:AssistantControls(m:m,channel:channel))
                let size=mode.sizeThatFits(in:CGSize(width:590,height:300))
                precondition(size.width<=591 && size.height<95)
                let quick=NSHostingController(rootView:QuickChannel(m:m,channel:channel,open:{_,_ in}))
                let row=quick.sizeThatFits(in:CGSize(width:292,height:200))
                precondition(row.width<=293 && row.height<130)
                for code in ["assistant-check-failed","assistant-replied","assistant-pending","assistant-delivery-failed","assistant-stale"] {
                    precondition(activityText(code,wechat:channel == .wechat)?.contains("私人助理")==true)
                }
            }
        }
        m.issue=""
        m.wx.issue=""
        for code in ["welcome_deferred","welcome_submitted","welcome_resubmitted","welcome_unavailable"] {
            precondition(activityText(code,wechat:true)?.contains("欢迎")==true)
            precondition(!isAssistantFailure(code))
        }
        precondition(activityText("welcome_unavailable",wechat:true)?.contains("仍可直接")==true)
        precondition(activityText("welcome_unavailable",wechat:false)?.contains("/帮助")==true)
        precondition(!isAssistantFailure("assistant-pending") && !isAssistantFailure("assistant-unknown-failed"))
        for code in ["assistant-check-failed","assistant-delivery-failed","assistant-settings-failed",
                     "assistant-scan-failed","assistant-model-failed","assistant-read-failed","assistant-transfer-failed"] {
            precondition(isAssistantFailure(code))
            m.health.lastError=code
            m.wx.health.lastError=code
            precondition(m.problem.contains("私人助理"))
            if !m.wx.expired {precondition(m.wx.problem.contains("私人助理"))}
        }
        print("PASS · On-demand primary assistants, opt-in migration, follow/reply controls, revocation, engine changes, activity labels and compact layouts")
    }

    // Only render and measure synthetic bindings. Never submit a switch or contact a CLI.
    private static func userJourney() throws {
        let m = Model()
        let suite = "AgentLink-SetupTests-" + UUID().uuidString
        let defaults = UserDefaults(suiteName:suite)!
        defer { defaults.removePersistentDomain(forName:suite) }
        let hasUser = m.dashboardCount > 0
        m.prepareFirstLaunch(defaults:defaults)
        if hasUser { precondition(m.tab == 0) }
        if m.tab == Model.environmentPage {
            precondition(m.environmentOrigin == .welcome)
            m.backFromPage()
        }
        m.prepareFirstLaunch(defaults:defaults)
        precondition(m.tab == 0 && !m.showingAddMenu)
        m.navigate(4)
        m.openEnvironment(.settings)
        precondition(m.tab == Model.environmentPage)
        m.backFromPage()
        precondition(m.tab == 4)
        m.openEnvironment(.settings)
        m.finishEnvironment(addUser:true)
        precondition(m.tab == 0 && m.showingAddMenu)
        m.config=nil
        precondition(m.addUser(.feishu))
        precondition(m.tab == Channel.feishu.id && m.awaitingEngine == .feishu)
        precondition(!m.showingAddMenu && !m.checking && !m.copiedSetup)
        m.backFromPage()
        precondition(m.tab == 0 && m.awaitingEngine == nil)
        m.navigate(4)
        m.helpPanel = .feedback
        m.navigate(2)
        precondition(m.tab == 4 && !m.addUser(.feishu))
        m.helpPanel=nil
        m.backFromPage()
        precondition(m.tab == 0)
        print("PASS · First-run eligibility, returning from setup, choosing a channel and retaining feedback drafts")
    }

    private static func memberEngineControls() {
        let m = Model()
        var layouts = 0
        for engine in Engine.allCases {
            precondition(engine.memberHint.contains(engine.title))
            precondition(engine.memberHint.contains("额度"))
            for access: MemberAccess in [.private, .shared, .owner] {
                let id = UUID()
                let name = String(repeating: "家", count: 32)
                let workspace = WeChatMembers.workspace(id, name: String(repeating: "图", count: 48))
                let profile = WeChatProfile(key: UUID(), ownerLabel: "1234", engine: engine, node: "/test/node",
                    bin: "/test/agent", enabled: false, expired: false, projects: [workspace],
                    memberID: id, memberName: name, memberWorkspaceName: workspace.name, memberAccess: access)
                let member = WeChatModel(memberID: id, memberName: name, restored: profile)
                m.members = [member]
                let chooser = NSHostingController(rootView: WeChatEngineChooser(m: m, account: member))
                let size = chooser.sizeThatFits(in: CGSize(width: 328, height: 555))
                precondition(size.width <= 329 && size.height > 0 && size.height <= 330, "Engine popover too large: \(size)")
                let controls = NSHostingController(rootView: WeChatAccountLinks(m: m, account: member))
                let row = controls.sizeThatFits(in: CGSize(width: 680, height: 110))
                precondition(row.width <= 681 && row.height > 0 && row.height <= 62, "Account controls overflow: \(row)")
                let storage = NSHostingController(rootView: WeChatStorageToggle(m: m, account: member))
                let toggle = storage.sizeThatFits(in: CGSize(width: 328, height: 60))
                precondition(toggle.width <= 329 && toggle.height > 0 && toggle.height <= 40, "Storage toggle overflow: \(toggle)")
                precondition(member.actual == engine && !member.enabled && member.profile?.memberAccess == access)
                layouts += 1
            }
        }
        print("PASS · \(layouts) WeChat engine pickers and account cards, engine-specific setup instructions")
    }

}
