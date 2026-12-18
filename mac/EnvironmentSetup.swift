import AppKit
import SwiftUI

/// Discovery uses the same rules as a new account. This check never reads channel
/// settings, contacts the Feishu robot, or stores a default engine.
struct LocalEnvironment {
    enum State: String {
        case missing, attention, ready
    }

    struct Probe {
        let node: State
        let engine: State

        init(_ report: Report) {
            node = report.nodeReady ? .ready : report.node.isEmpty ? .missing : .attention
            let path = report.engine == .codex ? report.codex : report.agy
            engine = report.ready ? .ready : path.isEmpty ? .missing : .attention
        }

        static func inspect(_ engine: Engine) -> Probe {
            Probe(Doctor.inspect(node: "", codex: "", lark: "", verify: true, engine: engine,
                                 requireFeishu: false))
        }
    }

    var results: [Engine: Probe] = [:]
    var checking: Bool { results.count < Engine.allCases.count }
    var node: State? {
        if results.values.contains(where: { $0.node == .ready }) { return .ready }
        if results.values.contains(where: { $0.node == .attention }) { return .attention }
        return results.isEmpty ? nil : .missing
    }
    // Never combine a successful runtime check from one probe with an
    // unrelated login check from a probe whose own runtime failed.
    var available: [Engine] {
        Engine.allCases.filter { results[$0]?.node == .ready && results[$0]?.engine == .ready }
    }

    var payload: [String: Any] {
        var object: [String: Any] = ["version": appVersion, "ready": !available.isEmpty]
        if let node { object["node"] = node.rawValue }
        for (engine, result) in results { object[engine.rawValue] = result.engine.rawValue }
        return object
    }

    static func status(_ engine: Engine? = nil) -> [String: Any] {
        var local = LocalEnvironment()
        for option in Engine.allCases where engine == nil || engine == option {
            local.results[option] = .inspect(option)
        }
        return local.payload
    }
}

@MainActor struct EnvironmentSetupView: View {
    @ObservedObject var m: Model
    let onFinish: () -> Void
    @State private var check = LocalEnvironment()
    @State private var refresh = 0
    @State private var copied = false
    @State private var copyFailed = false
    @State private var preview = false
    @State private var showHelp = false

    private var ready: Bool { !check.available.isEmpty }

    private func rescan() {
        guard !m.terminating, !check.checking else { return }
        check = LocalEnvironment()
        refresh += 1
    }

    private var copyButton: some View {
        Button {
            copied = Setup.copyEnvironmentPrompt()
            copyFailed = !copied
            if copyFailed { preview = true }
        } label: {
            Label(copied ? "再次复制" : "复制指令给 AI", systemImage: copied ? "checkmark" : "doc.on.doc")
        }.controlSize(.large).fixedSize().accessibilityIdentifier("environment.copy")
    }

    private var help: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("先安装一个能操作 Mac 的 AI").font(.headline)
            Text("按常用账号选一个桌面应用。安装并登录后，打开能操作本机的对话，把刚才复制的指令粘贴进去并发送。")
                .fixedSize(horizontal: false, vertical: true).lineSpacing(3)
            Link("使用 ChatGPT 账号 → 下载 ChatGPT", destination: URL(string: "https://learn.chatgpt.com/docs/app")!)
            Link("使用 Google 账号 → 下载 Antigravity", destination: agyLink)
            Text("如果助手只能聊天，请换到支持本机操作的模式。")
                .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }.padding(18).frame(width: 334)
    }

    private var guidance: String {
        if copied {
            return "在能操作本机的 AI 对话里按 ⌘V 粘贴并发送。\n按提示登录或授权，完成后回到这里重新检查。"
        }
        if ready {
            return "可以直接添加用户。需要 AI 帮忙检查或修复环境时，\n复制指令发给能操作这台 Mac 的 AI。"
        }
        return "把指令发给能操作本机的 AI，它会检查、安装并验证。\n你只需按提示登录或授权，无需输入命令。"
    }

    private var assistant: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 14) {
                Mark(icon: "sparkles", tint: .blue, size: 44)
                VStack(alignment: .leading, spacing: 5) {
                    Text(copied ? "已复制，粘贴给这台 Mac 上的 AI" :
                            ready ? check.available.map(\.title).joined(separator: " 和 ") + " 已登录" : "让 AI 帮你准备这台 Mac")
                        .font(.system(size: 17, weight: .semibold))
                    Text(guidance)
                        .font(.callout).foregroundStyle(.secondary).lineSpacing(3)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 0)
                if ready { copyButton.buttonStyle(.bordered) }
                else { copyButton.buttonStyle(.borderedProminent) }
            }
            HStack(spacing: 17) {
                Button(preview ? "收起指令" : "查看指令") { preview.toggle() }
                Button("还没有本机 AI？") { showHelp = true }
                    .popover(isPresented: $showHelp) { help }
            }.font(.callout).buttonStyle(.link).padding(.leading, 58)
            if copyFailed {
                Text("复制失败，请手动复制下方指令。").font(.callout).foregroundColor(.orange)
            }
            if preview {
                Text(Setup.environmentPrompt).textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true).font(.callout).lineSpacing(3)
                    .padding(12).frame(maxWidth: .infinity, alignment: .leading)
                    .background(.background, in: RoundedRectangle(cornerRadius: 8))
            }
        }.padding(18)
            .background(LinearGradient(colors: [.blue.opacity(0.095), teal.opacity(0.045)],
                                       startPoint: .topLeading, endPoint: .bottomTrailing),
                        in: RoundedRectangle(cornerRadius: 14))
            .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(Color.blue.opacity(0.15)))
    }

    var body: some View {
        VStack(spacing: 0) {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    assistant
                    EnvironmentChecklist(check: check, refresh: rescan)
                }.padding(.horizontal, 24).padding(.vertical, 18)
            }
            Divider()
            HStack(spacing: 14) {
                Label(ready ? "本机检查已通过。智能体账号的权限和额度以实际任务为准。" :
                          "基础组件和任一智能体就绪后，即可添加用户。",
                      systemImage: ready ? "checkmark.circle.fill" : "info.circle")
                    .foregroundColor(ready ? Color.weChatStatus : .secondary)
                Spacer()
                Button(action: onFinish) {
                    Label("添加用户", systemImage: "plus")
                }.buttonStyle(.borderedProminent).controlSize(.large)
                    .disabled(!ready || m.terminating || m.weChatPairing || m.isBindingWeChat)
                    .accessibilityIdentifier("environment.continue")
            }.padding(.horizontal, 24).padding(.vertical, 14)
        }
        .task(id: refresh) {
            guard !m.terminating else { return }
            await withTaskGroup(of: (Engine, LocalEnvironment.Probe).self) { group in
                for engine in Engine.allCases {
                    group.addTask { (engine, .inspect(engine)) }
                }
                for await (engine, result) in group {
                    guard !Task.isCancelled, !m.terminating else { return }
                    check.results[engine] = result
                }
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
            if copied { rescan() }
        }
    }
}

struct EnvironmentChecklist: View {
    let check: LocalEnvironment
    let refresh: () -> Void

    private func row(_ title: String, _ hint: String, _ symbol: String, _ tint: Color,
                     _ state: LocalEnvironment.State?, runtime: Bool = false) -> some View {
        HStack(spacing: 12) {
            Mark(icon: symbol, tint: tint)
            Text(title).font(.headline).frame(width: 106, alignment: .leading)
            Text(hint).font(.callout).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 8)
            Group {
                switch state {
                case .ready:
                    Label(runtime ? "可用" : "已登录", systemImage: "checkmark.circle.fill")
                        .foregroundColor(.weChatStatus)
                case .missing:
                    Label("未检测到", systemImage: "minus.circle").foregroundStyle(.secondary)
                case .attention:
                    Label(runtime ? "需修复" : "需检查登录或版本", systemImage: "exclamationmark.circle")
                        .foregroundColor(.orange)
                case nil:
                    Text("检查中…").foregroundStyle(.secondary)
                }
            }.font(.callout.weight(.medium)).fixedSize()
        }.frame(minHeight: 54)
    }

    var body: some View {
        VStack(spacing: 10) {
            HStack(spacing: 10) {
                Text("本机检查").font(.headline)
                Text("只需准备一个智能体").font(.callout).foregroundStyle(.secondary)
                Spacer()
                if check.checking { ProgressView().controlSize(.small) }
                Button(action: refresh) {
                    Label("重新检查", systemImage: "arrow.clockwise")
                }.disabled(check.checking)
            }
            Panel {
                VStack(spacing: 0) {
                    row("基础组件", "运行 AgentLink 所需的工具（Node.js）", "shippingbox",
                        .blue, check.node, runtime: true)
                    Divider().padding(.leading, 44)
                    row("Codex", "平时用 ChatGPT，可选这个智能体", "terminal",
                        .indigo, check.results[.codex]?.engine)
                    Divider().padding(.leading, 44)
                    row("Antigravity", "平时用 Google 账号，可选这个智能体", "sparkles",
                        teal, check.results[.antigravity]?.engine)
                }.padding(.horizontal, 16).padding(.vertical, 3)
            }
        }
    }
}
