import AppKit
import SwiftUI

/// Uses simulated discovery results and a private pasteboard. No real login,
/// account setup, installer or system clipboard is involved.
@MainActor enum EnvironmentTests {
    static func run() throws {
        _ = NSApplication.shared
        precondition(Doctor.supportsCodexBridge("Usage: codex app-server [OPTIONS]\n  --listen <URL>"))
        precondition(Doctor.supportsCodexBridge("codex app-server --listen=stdio://"))
        for unsupported in ["", "codex app-server --listen-addr", "codex --listen", "codex app-server --print-startup-config"] {
            precondition(!Doctor.supportsCodexBridge(unsupported))
        }
        var old = Report()
        old.nodeReady = true
        old.codex = "/fixture/codex"
        old.codexBridgeUnavailable = true
        var diagnosis = DiagnosisResult(.init(engine: .codex, channel: .wechat))
        diagnosis.environment(old,area:.wechat,protected:false)
        precondition(diagnosis.checks.map(\.code) == [.runtime_error])
        guard case .unavailable(let reason) = MemberSetup.Availability.result(old, for: .codex),
              reason.contains("更新 Codex") else { fatalError("Missing CLI upgrade guidance") }
        func probe(_ engine: Engine, node: Bool, installed: Bool, loggedIn: Bool) -> LocalEnvironment.Probe {
            var r = Report()
            r.engine = engine
            r.node = "/Users/PRIVATE_TEST/node"
            r.nodeReady = node
            r.owner = "PRIVATE_TEST_OWNER"
            r.issues = ["PRIVATE_TEST_ERROR"]
            if installed {
                r.codex = "/Users/PRIVATE_TEST/codex"
                r.agy = "/Users/PRIVATE_TEST/agy"
            }
            r.codexReady = loggedIn && engine == .codex
            r.agyReady = loggedIn && engine == .antigravity
            return .init(r)
        }

        let board = NSPasteboard.withUniqueName()
        defer { board.releaseGlobally() }
        precondition(Setup.copyEnvironmentPrompt(board))
        let prompt = board.string(forType: .string) ?? ""
        precondition(prompt == Setup.environmentPrompt && !prompt.contains("\n"))
        for key in ["AgentLink.app", "签名", "AI-SETUP.md", "--environment-status", "Node.js",
                    "官方来源", "ChatGPT", "Google", "不绑定账号", "不更改已有配置"] {
            precondition(prompt.contains(key))
        }
        for key in ["/Users/", "PRIVATE_TEST", "--wechat-setup", "--setup ", "--engine"] {
            precondition(!prompt.contains(key))
        }

        var env = LocalEnvironment()
        precondition(env.checking && env.node == nil && env.available.isEmpty)
        env.results[.antigravity] = probe(.antigravity, node: true, installed: true, loggedIn: true)
        precondition(env.available == [.antigravity] && env.checking && env.payload["codex"] == nil)
        env.results[.codex] = .init(Report())
        precondition(env.available == [.antigravity] && !env.checking && env.payload["ready"] as? Bool == true)
        precondition(env.payload["codex"] as? String == "missing")
        var count = 0
        for engine in Engine.allCases {
            for node in [true, false] {
                for loggedIn in [true, false] {
                    let other: Engine = engine == .codex ? .antigravity : .codex
                    env.results[engine] = probe(engine, node: node, installed: true, loggedIn: loggedIn)
                    env.results[other] = probe(other, node: true, installed: false, loggedIn: false)
                    precondition(env.available == (node && loggedIn ? [engine] : []))
                    let obj = env.payload
                    precondition(Set(obj.keys) == ["node", "codex", "antigravity", "ready", "version"])
                    precondition(obj["ready"] as? Bool == (node && loggedIn))
                    precondition(obj[engine.rawValue] as? String == (loggedIn ? "ready" : "attention"))
                    let data = try JSONSerialization.data(withJSONObject: obj)
                    precondition(!String(decoding: data, as: UTF8.self).contains("PRIVATE_TEST"))
                    let host = NSHostingController(rootView: EnvironmentChecklist(check: env, refresh: {}))
                    let size = host.sizeThatFits(in: CGSize(width: 710, height: 350))
                    precondition(size.width <= 711 && size.height <= 270 && size.height > 0)
                    count += 1
                }
            }
        }
        print("PASS · Environment readiness, private AI handoff, redacted diagnostic output and \(count) checklist layouts")
    }
}
