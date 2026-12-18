import Foundation
import Darwin

// Exercise only disposable profiles and injected probes. Never claim a live
// request, run a CLI, access a keychain, open a window or contact GitHub.
@MainActor enum DiagnosisTests {
    private static let marker = "PRIVATE_DIAGNOSIS_FIXTURE"
    private typealias Check = DiagnosisResult.Check

    static func run() throws {
        let root = URL(fileURLWithPath: "/private/tmp/AgentLink-diagnosis-" + UUID().uuidString)
        try secureDir(root)
        defer { try? fm.removeItem(at: root) }
        let ticket = root.appendingPathComponent("request.json")
        let wx = root.appendingPathComponent("wechat")
        let members = wx.appendingPathComponent("members")
        try secureDir(members)
        let projects = [Project(name: marker, cwd: root.appendingPathComponent("missing").path)]
        let config = Config(owner: marker, appId: marker, codex: marker, lark: marker, projects: projects,
                            node: marker, enabled: true, agy: marker)
        try write(config, root.appendingPathComponent("settings.json"))
        var health = Health(pid: getpid(), updatedAt: time(), engine: .codex, connection: "online",
                            activity: "approval", project: marker, lastEvent: marker, lastError: marker)
        health.projectIndex = 0
        try write(health, root.appendingPathComponent("health.json"))
        let primary = WeChatProfile(key: UUID(), ownerLabel: marker, engine: .antigravity, node: marker,
                                    bin: marker, enabled: true, expired: true, projects: projects, alternateBin: marker)
        try write(primary, wx.appendingPathComponent("settings.json"))
        var hidden = [root.path, marker, primary.key.uuidString]
        for access in [MemberAccess.private, .shared, .owner] {
            let id = UUID()
            let directory = members.appendingPathComponent(id.uuidString)
            try secureDir(directory)
            var member = primary
            member.key = UUID()
            member.memberID = id
            member.memberName = marker
            member.memberWorkspaceName = marker
            member.memberAccess = access
            member.engine = access == .owner ? .codex : .antigravity
            member.enabled = false
            member.expired = false
            member.node = "obsolete-member-path"
            member.bin = member.node
            hidden += [member.key.uuidString, id.uuidString]
            try write(member, directory.appendingPathComponent("settings.json"))
        }

        var count = 0
        for engine in DiagnosisScope.EngineChoice.allCases {
            for channel in DiagnosisScope.ChannelChoice.allCases {
                let scope = DiagnosisScope(engine: engine, channel: channel)
                let options = ["--engine", engine.rawValue, "--channel", channel.rawValue]
                precondition(DiagnosisScope.parse(options) == scope)
                precondition(DiagnosisScope.parse(["--channel",channel.rawValue,"--engine",engine.rawValue]) == scope)
                for command in ["--diagnose ", "--diagnose-feedback "] {
                    precondition(scope.prompt.contains(command + options.joined(separator: " ")))
                }

                var botChecks = 0, protectedChecks = 0, calls = 0
                let result = Diagnosis.scan(scope, root: root) { paths, selected, bot, protected in
                    calls += 1
                    precondition(scope.engines.contains(selected) && paths.node == marker)
                    precondition((selected == .codex ? paths.codex : paths.agy) == marker)
                    if bot { botChecks += 1 }
                    if protected { protectedChecks += 1 }
                    var r = Report()
                    r.engine = selected
                    r.node = marker
                    r.codex = marker
                    r.agy = marker
                    r.name = marker
                    r.appId = marker
                    r.owner = marker
                    r.nodeReady = true
                    r.codexReady = true
                    r.agyReady = !protected
                    r.larkReady = bot
                    r.issues = [marker]
                    if bot { r.issues.append("缺少测试权限") }
                    if protected { r.issues.append("隔离成员设置") }
                    return r
                }
                let feishu = channel != .wechat
                let wechat = channel != .feishu
                let codex = engine != .antigravity
                let agy = engine != .codex
                // The two protected accounts have the same binaries and
                // engine. They need one isolated probe, separate from primary.
                precondition(botChecks == (feishu ? 1 : 0) && protectedChecks == (wechat && agy ? 1 : 0))
                precondition(calls == (codex && agy ? 2 : 1) * ((feishu ? 1 : 0) + (wechat ? 2 : 0)))
                func has(_ area: DiagnosisResult.Area, _ code: DiagnosisResult.Code, _ e: Engine? = nil) -> Bool {
                    result.checks.contains(Check(area: area, engine: e, code: code))
                }
                precondition(has(.feishu,.permissions_missing) == feishu)
                for status in [DiagnosisResult.Code.online, .busy, .recent_failure, .workspace_missing] {
                    precondition(has(.feishu,status,.codex) == (feishu && codex))
                }
                precondition(has(.wechat,.expired,.antigravity) == (wechat && agy))
                precondition(has(.member,.protection_unavailable,.antigravity) == (wechat && agy))
                precondition(has(.member,.ready,.codex) == (wechat && codex))
                precondition(has(.member,.paused,.antigravity) == (wechat && agy))
                precondition(!result.checks.contains { $0.area == .feishu && !feishu ||
                    ($0.area == .wechat || $0.area == .member) && !wechat })
                let raw = try result.json()
                let decoded = try JSONDecoder().decode(DiagnosisResult.self, from: raw)
                precondition(decoded == result && decoded.scope == scope)
                let summary = result.summary
                let context = FeedbackContext(diagnosis: summary)
                precondition(context.summary == summary)
                let draft = FeedbackIssue(kind: .problem, input: "", context: context, diagnostics: true)!
                for value in hidden {
                    precondition(![scope.prompt, String(decoding: raw, as: UTF8.self), summary, draft.title, draft.body]
                        .contains { $0.contains(value) })
                }
                try write(Diagnosis.Request(requestedAt: time(), report: result), ticket)
                precondition(Diagnosis.claim(at: ticket) == result && Diagnosis.claim(at: ticket) == nil)
                count += 1
            }
        }
        precondition(count == 9)
        try agentFailures(root)
        try requests(ticket)
        try unavailable(root.appendingPathComponent("empty"))
        print("PASS · Nine diagnosis scopes, protected member probes, private summaries and single-use requests")
    }

    private static func agentFailures(_ root: URL) throws {
        let scope = DiagnosisScope(engine: .both, channel: .both)
        let log = root.appendingPathComponent("sample.log")
        let legacy = try JSONDecoder().decode(Health.self, from: JSONEncoder().encode(Health()))
        precondition(legacy.lastAgentError == nil && legacy.lastAgentErrorAt == nil)
        for failure in AgentFailure.allCases {
            let engine = failure.engine ?? .codex
            var h = Health(updatedAt: time(), engine: engine, connection: "online", lastError: failure.rawValue)
            precondition(h.agentFailure(for:engine) == failure)
            h.lastAgentError = failure.rawValue
            h.lastAgentErrorAt = h.updatedAt
            h.lastError = ""
            h.lastEvent = "reply_sent"
            h.updatedAt += 1
            let loaded = try JSONDecoder().decode(Health.self, from: JSONEncoder().encode(h))
            precondition(loaded.agentFailure(for:engine) == failure && loaded.lastAgentErrorAt == h.lastAgentErrorAt)
            precondition(loaded.taskFailureStatus(for:engine) == failure.message.status)
            precondition(loaded.agentFailure(for:engine == .codex ? .antigravity : .codex) == nil)
            let record = "2026-12-18T07:59:00.000Z "
            try (record + failure.rawValue + "\n" + record + marker + "\n").write(to: log, atomically: true, encoding: .utf8)
            for wechat in [true, false] {
                let events = readEvents(log, wechat:wechat)
                precondition(events.map(\.text) == [failure.message.detail])
                var result = DiagnosisResult(scope)
                result.service(wechat ? .member : .feishu,engine:engine,enabled:true,expired:false,
                               health:h,running:true,projects:[])
                precondition(result.checks.map(\.code.rawValue) == ["online",failure.rawValue])
                let context = FeedbackContext(wechat ? .member : .feishu,engine:engine,health:h)
                precondition(context.summary.contains(failure.rawValue))
            }
            h.activity = "approval"
            precondition(h.taskFailureStatus(for:engine) == nil)
            h.activity = "idle"
            h.lastAgentError = nil
            h.lastEvent = "turn_completed"
            precondition(h.agentFailure(for:engine) == nil)
        }
        var h = Health(engine:.codex, connection:"online", lastError:"turn_error", lastAgentError:marker)
        precondition(h.agentProblem(for:.codex) == nil)
        precondition(h.taskFailureStatus(for:.codex) == "任务失败")
        precondition(!FeedbackContext(.wechat,engine:.codex,health:h).summary.contains(marker))
        h.lastAgentError = "codex_access_denied"
        precondition(h.agentProblem(for:.codex)?.contains("未开放") == false)
        h.lastAgentError = "codex_not_enabled"
        precondition(h.agentProblem(for:.codex)?.contains("未开放 Codex") == true)
        precondition(Doctor.attachmentAnalysisIssue("agy acp --sandbox --disable-telemetry", sandboxAvailable: true) != nil)
        precondition(Doctor.attachmentAnalysisIssue("agy acp --sandbox --disable-telemetry --gemini-dir --include-default-customizations", sandboxAvailable: true) == nil)
        precondition(Doctor.attachmentAnalysisIssue("agy acp --sandbox --disable-telemetry --gemini-dir --include-default-customizations", sandboxAvailable: false) != nil)
        var partial = Report()
        partial.engine = .antigravity
        partial.node = marker
        partial.agy = marker
        partial.nodeReady = true
        partial.agyReady = true
        partial.agyAttachmentReady = false
        partial.agyAttachmentIssue = Doctor.attachmentAnalysisIssue("agy acp --sandbox --disable-telemetry", sandboxAvailable: true) ?? ""
        var envResult = DiagnosisResult(DiagnosisScope(engine: .antigravity, channel: .feishu))
        envResult.environment(partial, area: .feishu, protected: false)
        precondition(envResult.checks.contains(Check(area: .feishu, engine: .antigravity, code: .ready)))
        precondition(envResult.checks.contains(Check(area: .feishu, engine: .antigravity, code: .agy_attachment_unavailable)))
        print("PASS · Per-account model and file failures survive heartbeats, with safe activity and diagnosis codes")
    }

    private static func requests(_ ticket: URL) throws {
        for args in [[], ["--engine","both"], ["--engine","both","--engine","codex"],
                     ["--engine","unknown","--channel","wechat"], ["--channel","all","--engine","codex"],
                     ["--engine","both","--channel","both","extra"]] {
            precondition(DiagnosisScope.parse(args) == nil)
        }
        let scope = DiagnosisScope(engine: .codex, channel: .wechat)
        var report = DiagnosisResult(scope)
        func reject(_ r: DiagnosisResult, at stamp: Int64 = time()) throws {
            try write(Diagnosis.Request(requestedAt: stamp, report: r), ticket)
            precondition(Diagnosis.claim(at: ticket) == nil && !fm.fileExists(atPath: ticket.path))
        }
        try reject(report)
        report.add(.wechat,.needs_login,.codex)
        try reject(report, at: time() - 310_000)
        try reject(report, at: time() + 60_000)
        var wrong = report
        wrong.add(.member,.ready,.antigravity)
        try reject(wrong)
        wrong = report
        wrong.add(.feishu,.online,.codex)
        try reject(wrong)
        wrong = DiagnosisResult(.init(engine: .both,channel: .feishu))
        wrong.add(.member,.offline,.codex)
        try reject(wrong)
        let valid = try JSONEncoder().encode(Diagnosis.Request(requestedAt: time(), report: report))
        let illegal = String(decoding: valid, as: UTF8.self).replacingOccurrences(of: "needs_login", with: marker)
        for bytes in [Data(illegal.utf8), valid + Data(repeating: 32, count: 16_384), Data("{".utf8)] {
            try bytes.write(to: ticket)
            precondition(Diagnosis.claim(at: ticket) == nil)
        }
        let original = ticket.appendingPathExtension("original")
        try valid.write(to: original)
        try fm.createSymbolicLink(at: ticket, withDestinationURL: original)
        precondition(Diagnosis.claim(at: ticket) == nil)
        try fm.linkItem(at: original, to: ticket)
        precondition(Diagnosis.claim(at: ticket) == nil)
        let preserved = try Data(contentsOf: original)
        precondition(preserved == valid)
    }

    private static func unavailable(_ root: URL) throws {
        try secureDir(root)
        let scope = DiagnosisScope(engine: .codex, channel: .both)
        let probe: Diagnosis.Inspect = { _, _, _, _ in Report() }
        let missing = Diagnosis.scan(scope, root: root, probe: probe)
        precondition(missing.checks.filter { $0.code == .unbound }.count == 2)
        precondition(missing.checks.filter { $0.code == .missing_node }.count == 2)
        precondition(missing.checks.filter { $0.code == .missing_cli }.count == 2)
        try Data(marker.utf8).write(to: root.appendingPathComponent("settings.json"))
        let corrupt = Diagnosis.scan(scope, root: root, probe: probe)
        precondition(corrupt.checks.contains(Check(area: .feishu, engine: nil, code: .unreadable)))
        precondition(!corrupt.summary.contains(marker))
    }
}
