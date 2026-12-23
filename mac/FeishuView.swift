import SwiftUI

struct FeishuEngineChooser: View {
    @ObservedObject var m: Model
    @State private var choice: Engine
    @Environment(\.dismiss) private var dismiss

    init(m: Model) {
        self.m = m
        _choice = State(initialValue: m.activeEngine)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 13) {
            HStack {
                Text("飞书机器人").font(.headline)
                Spacer()
                Text("当前使用 " + m.activeEngine.title).font(.callout).foregroundStyle(.secondary)
            }
            EnginePicker(selection: Binding(get: { choice }, set: { if let value = $0 { choice = value } }))
            Text("只切换这个机器人的智能体。两种智能体分别保存会话，工作区和微信账号保持不变。")
                .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            if m.follows(.feishu) && choice != m.activeEngine {
                Text("切换后将关闭主动跟进和自动代答，仍可按需使用助理。").font(.callout).foregroundStyle(.orange)
            }
            if m.paths != m.config?.paths {
                Text("切换时将一并应用已修改的程序路径。").font(.callout).foregroundStyle(.secondary)
            }
            HStack {
                Button("取消") { dismiss() }.keyboardShortcut(.cancelAction)
                Spacer()
                Button("切换智能体") {
                    guard m.canChooseFeishuEngine, choice != m.activeEngine else { return }
                    m.engine = choice
                    m.copiedSetup = false
                    m.applyFeishuChanges()
                    dismiss()
                }.buttonStyle(.borderedProminent).keyboardShortcut(.defaultAction)
                    .disabled(!m.canChooseFeishuEngine || choice == m.activeEngine)
            }
        }.padding(18).frame(width: 328)
    }
}

extension Model {
    var canChooseFeishuEngine: Bool {
        config != nil && !needsSetup && !busy && !isLocked && !terminating &&
            !damagedConfig && !isSelecting(.feishu) && !weChatPairing && !isBindingWeChat
    }
    func applyFeishuChanges() {
        guard canChooseFeishuEngine, validAlternatePath(self) else { return }
        check(activate: config?.enabled == true, apply: true, preservePause: true)
    }
}

struct FeishuAccountPane: View {
    @ObservedObject var m: Model
    let config: Config
    @State private var showSetup = false
    @State private var showGuide = false

    private var dirty: Bool { m.engineDirty || m.paths != config.paths }
    private var setupRequired: Bool { m.needsSetup || dirty || !m.authState.isEmpty || !m.issue.isEmpty }
    private var blocked: Bool { m.isLocked || m.busy || m.isSelecting(.feishu) }
    private var workspace: String {
        if let current = m.currentProject(.feishu) { return current.title }
        if config.projects.count == 1 { return config.projects[0].title }
        return m.workerOnline ? "正在读取" : "查看目录"
    }
    private var message: String {
        if !m.authState.isEmpty { return m.authState }
        if m.checking { return "正在检查飞书连接和 " + m.engine.title + "…" }
        if !m.problem.isEmpty { return m.problem }
        if !m.info.isEmpty { return m.info }
        if m.activeEngine == .antigravity && m.report.engine == .antigravity && m.report.agyReady && !m.report.agyAttachmentIssue.isEmpty {
            return m.report.agyAttachmentIssue
        }
        return ""
    }
    private var identity: some View {
        HStack(spacing: 11) {
            Mark(icon: "person.crop.circle.fill", tint: ink, size: 36)
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 8) {
                    Text("飞书机器人").font(.system(size: 14, weight: .semibold))
                    Circle().fill(m.tone).frame(width: 7, height: 7)
                    Text(m.channelLabel(.feishu)).font(.callout).foregroundColor(m.tone).lineLimit(1)
                }
                Text("应用尾号 " + config.appId.suffix(6)).font(.callout.monospacedDigit()).foregroundStyle(.secondary)
            }
            Spacer(minLength: 0)
            if !setupRequired {
                Button { showSetup.toggle() } label: {
                    Label(showSetup ? "收起配置" : "AI 配置", systemImage: "sparkles")
                }.buttonStyle(.link)
            }
            if m.enabled || m.busy || !m.needsSetup { ServiceButton(m: m, channel: .feishu) }
            Menu {
                if m.enabled {
                    Button { m.check(activate: true) } label: {
                        Label("重新连接", systemImage: "arrow.clockwise")
                    }.disabled(blocked)
                }
                Link(destination: feishuLink) { Label("管理飞书应用", systemImage: "arrow.up.right.square") }
            } label: {
                Image(systemName: "ellipsis.circle").font(.title3)
            }.menuStyle(.borderlessButton).menuIndicator(.hidden).frame(width: 26)
                .help("管理飞书机器人").accessibilityLabel("管理飞书机器人")
        }
    }
    @ViewBuilder private var actions: some View {
        if m.needsSetup || dirty {
            HStack {
                Spacer()
                if m.engineDirty {
                    Button("取消切换") {
                        m.selectAccountEngine(m.activeEngine, for: .feishu)
                    }.disabled(blocked)
                }
                if m.needsSetup {
                    Button("重新绑定并启动") {
                        if validAlternatePath(m) { m.check(activate: true, apply: true) }
                    }.disabled(blocked || m.damagedConfig)
                } else {
                    Button(m.enabled ? "应用并重连" : "保存更改") { m.applyFeishuChanges() }
                        .disabled(!m.canChooseFeishuEngine)
                }
            }.buttonStyle(.bordered)
        }
    }
    private var account: some View {
        Panel {
            VStack(alignment: .leading, spacing: 12) {
                identity
                AccountLinks(name: "飞书机器人", tint: ink, engine: m.activeEngine, workspace: workspace,
                             latest: m.events.first?.hour, canChoose: m.canChooseFeishuEngine,
                             open: { m.navigate(Channel.feishu.id, section: $0) }) {
                    FeishuEngineChooser(m: m)
                }.disabled(m.changing)
                AssistantControls(m: m, channel: .feishu)
                if !message.isEmpty || m.isLocked {
                    HStack(spacing: 10) {
                        if m.isLocked { ProgressView().controlSize(.small) }
                        Text(message).foregroundColor(m.problem.isEmpty || m.isLocked ? .secondary : .orange)
                            .fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
                        Spacer()
                    }.font(.callout)
                }
                if showSetup || setupRequired {
                    Divider()
                    SetupCard(m: m, channel: .feishu, embedded: true)
                    actions
                }
            }.padding(.horizontal, 16).padding(.vertical, 14)
        }
    }
    private var usage: some View {
        Panel {
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    Button { showGuide.toggle() } label: {
                        HStack {
                            Label("在飞书里使用", systemImage: "bubble.left").font(.headline)
                            Image(systemName: showGuide ? "chevron.up" : "chevron.down")
                                .font(.caption.bold()).foregroundStyle(.secondary)
                        }
                    }.buttonStyle(.plain)
                    Spacer()
                    if showGuide {
                        Link("安装 " + m.activeEngine.title, destination: m.activeEngine == .codex ? codexLink : agyLink)
                    }
                }
                if showGuide {
                    Divider()
                    Text("在机器人私聊中发 /帮助 查看用法，发 /会话 选择历史对话。也可以直接说「把报告发给我」，通过检查的文件会直接发到当前私聊。")
                    if m.usesAssistant(.feishu) { Text(Channel.assistantGuide) }
                    Text(m.activeEngine.connectionHint)
                    if m.activeEngine == .antigravity {
                        Text("默认优先使用 Auto 自动审批，发 /自动审批 关闭 可切回默认审批。支持 /额度 查看配额、/模型 切换模型，以及临时隔离分析纯文本、截图和 PDF（不调用电脑工具，追问请重新附文件）。")
                    }
                    Text(Channel.feishu.approvalHint)
                }
            }.font(.callout).lineSpacing(2).fixedSize(horizontal: false, vertical: true).padding(16)
        }
    }
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                account
                if showSetup || setupRequired { ConfigPane(m: m).details }
                usage
            }.padding(.horizontal, 24).padding(.vertical, 18)
        }
    }
}
