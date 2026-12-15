import AppKit
import SwiftUI
import Foundation

/// Standalone local checks. Compile instead of App.swift. Never start the service,
/// claim a setup request, call Doctor.inspect, or use the user's pasteboard.
@main @MainActor
struct SetupTests {
    static func main() throws {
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
        let allowed = Set(["version","profile","nodeReady","codexReady","larkReady","feishuReady",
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
        for activity in ["running","approval","stopping","uploading"] {
            h.activity = activity
            try expect(cfg,report,.bound,h,pending:true,online:true,busy:true)
        }
        try expect(cfg,report,.bound,h,running:false)
        h.updatedAt = time() - 46_000
        try expect(cfg,report,.bound,h)
        h.updatedAt = time() + 60_000
        try expect(cfg,report,.bound,h)
        h.updatedAt = time(); h.connection = "connecting"; h.activity = "idle"
        try expect(cfg,report,.bound,h)

        checkPrivate(Setup.prompt)
        for key in ["FeishuCodex.app", "AI-SETUP.md", "签名", "优先复用"] {
            precondition(Setup.prompt.contains(key), "Setup prompt lacks \(key)")
        }
        precondition(!Setup.prompt.contains("\n"))
        _ = NSApplication.shared
        let board = NSPasteboard.withUniqueName()
        defer {board.releaseGlobally()}
        let m = Model() // init only reads defaults. Use synthetic values before creating views.
        m.report = report; m.projects = [project]; m.health = h; m.events = []
        m.paths = Paths(node:report.node,codex:report.codex,lark:report.lark)
        m.issue = ""; m.info = ""; m.login = false
        var layouts=0
        for installed in [false,true] {
            m.config = installed ? cfg : nil
            m.needsSetup = !installed
            m.copiedSetup = false
            for copied in [false,true] {
                if copied {
                    board.clearContents()
                    precondition(board.setString(project.cwd,forType:.string))
                    m.copySetup(board)
                    precondition(m.copiedSetup && m.issue.isEmpty)
                    precondition(board.string(forType:.string)==Setup.prompt)
                    checkPrivate(board.string(forType:.string) ?? "")
                    precondition(m.worker == nil && m.authProcess == nil && !m.checking && !m.changing)
                }
                for width:CGFloat in [710,750,870] { // Window widths minus the 25 pt side insets.
                    let host = NSHostingController(rootView:SetupCard(m:m))
                    let size = host.sizeThatFits(in:CGSize(width:width,height:1000))
                    precondition(size.width > 0 && size.width <= width+1 && size.height > 0 && size.height <= 210,
                                 "SetupCard too large at \(width) pt: \(size)")
                    layouts += 1
                }
            }
        }
        print("PASS · \(count) setup reports, 2 private pasteboard checks, \(layouts) SetupCard layouts")
    }
}
