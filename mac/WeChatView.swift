import AppKit
import SwiftUI

// Use the same choices during pairing and when changing one account.
struct EnginePicker: View {
    @Binding var selection: Engine?
    var showAccountHints = false
    var body: some View {
        HStack(spacing: 8) {
            ForEach(Engine.allCases) { engine in
                let selected = selection == engine
                Button {
                    selection = engine
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                            .foregroundColor(selected ? .accentColor : .secondary)
                        VStack(alignment: .leading, spacing: 3) {
                            Text(engine.title).fontWeight(.medium)
                            if showAccountHints {
                                Text(engine == .codex ? "使用 ChatGPT 账号" : "使用 Google 账号")
                                    .font(.callout).foregroundStyle(.secondary)
                            }
                        }
                    }.frame(maxWidth: .infinity, minHeight: showAccountHints ? 58 : 36)
                        .background(selected ? Color.accentColor.opacity(0.08) : Color.clear,
                                    in: RoundedRectangle(cornerRadius: 9))
                        .overlay(RoundedRectangle(cornerRadius: 9)
                            .strokeBorder(selected ? Color.accentColor : Color.primary.opacity(0.14)))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(engine.title)
                .accessibilityAddTraits(selected ? .isSelected : [])
            }
        }.accessibilityElement(children: .contain).accessibilityLabel("智能体")
    }
}

extension Engine {
    var memberHint: String {
        let login = "共用这台 Mac 的 " + title + " 登录和额度。"
        return login + "可发语音、截图、PDF 和纯文本。搜索和生图取决于账号能力，本地命令仍受工作区保护。"
    }
}

extension Color {
    static var weChatStatus: Color {
        Color(nsColor: NSColor(name: nil) { appearance in
            appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
                ? NSColor(srgbRed: 0.23, green: 0.83, blue: 0.65, alpha: 1)
                : NSColor(srgbRed: 0.02, green: 0.47, blue: 0.35, alpha: 1)
        })
    }
}

struct WeChatIdentity: View {
    @ObservedObject var account: WeChatModel
    private var name: String { account.memberID == nil ? "主账号" : account.memberName }
    private var color: Color {
        if !account.problem.isEmpty || account.health.activity == "approval" { return .orange }
        if account.busy || account.checking { return .blue }
        return account.online ? .weChatStatus : .secondary
    }
    private var status: String {
        if let pending = account.pendingEngine { return "正在检查 " + pending.title + "…" }
        if account.checking { return "正在检查…" }
        if account.online && !account.busy && account.visibleAgentFailure != nil { return "微信已连接" }
        return account.label
    }

    var body: some View {
        HStack(spacing: 11) {
            Mark(icon: account.memberID == nil ? "person.crop.circle.fill" : "person.fill", tint: teal, size: 36)
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 8) {
                    Text(name).font(.system(size: 14, weight: .semibold)).lineLimit(1).help(name)
                    Circle().fill(color).frame(width: 7, height: 7)
                    Text(status).font(.callout).foregroundColor(color).lineLimit(1).layoutPriority(1)
                }
                if let p = account.profile {
                    Text("尾号 " + p.ownerLabel).font(.callout.monospacedDigit()).foregroundStyle(.secondary)
                }
            }
        }
    }
}

// Draft changes are local to the popover until the user confirms them.
struct WeChatEngineChooser: View {
    @ObservedObject var m: Model
    @ObservedObject var account: WeChatModel
    @State private var choice: Engine
    @Environment(\.dismiss) private var dismiss

    init(m: Model, account: WeChatModel) {
        self.m = m
        self.account = account
        _choice = State(initialValue: account.actual)
    }

    private var isMember: Bool { account.memberID != nil }
    private var name: String { isMember ? account.memberName : "主账号" }
    private var canApply: Bool { choice != account.actual && m.canChooseEngine(account) }
    private func apply() {
        guard canApply else { return }
        if isMember {
            guard m.switchMemberEngine(account, to: choice) else { return }
        } else {
            account.engine = choice
            account.copied = false
            account.report = nil
            account.check(.apply, projects: m.projects)
        }
        dismiss()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 13) {
            HStack {
                Text(name).font(.headline).lineLimit(1).truncationMode(.middle)
                Spacer()
                Text("当前使用 " + account.actual.title).font(.callout).foregroundStyle(.secondary).fixedSize()
            }
            EnginePicker(selection: Binding(get: { choice }, set: { if let value = $0 { choice = value } }))
            Text("两种智能体分别保存会话，切换不会改变工作区和文件权限。")
                .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            if choice != account.actual {
                if account === m.wx && m.hasPersonalWechatAssistants {
                    Text("切换后，其他本人微信需在主微信恢复使用 Codex 时重新授权私人助理。")
                        .font(.callout).foregroundStyle(.orange).fixedSize(horizontal:false,vertical:true)
                }
                if account === m.wx && m.follows(.wechat) {
                    Text("切换后将关闭主动跟进和自动代答，仍可按需使用助理。").font(.callout).foregroundStyle(.orange)
                } else if isMember && account.profile?.usesAssistant == true {
                    Text("切换后将关闭此微信的私人助理。").font(.callout).foregroundStyle(.orange)
                }
            }
            if isMember {
                Label(choice.memberHint, systemImage: "person.2")
                    .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                if account.ownerAccess {
                    Label("已授予主账号权限，智能体可能访问工作区外的文件。", systemImage: "exclamationmark.shield")
                        .font(.callout).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
                }
            } else if account.dirty {
                Text("切换时将一并应用已修改的程序路径。")
                    .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            HStack {
                Button("取消") { dismiss() }.keyboardShortcut(.cancelAction)
                Spacer()
                Button("切换智能体", action: apply).buttonStyle(.borderedProminent)
                    .keyboardShortcut(.defaultAction).disabled(!canApply)
            }
        }.padding(18).frame(width: 328)
    }
}

private extension Model {
    func canChooseEngine(_ account: WeChatModel) -> Bool {
        if account !== wx { return canSwitchMemberEngine(account) }
        return account.bound && !terminating && !account.expired && !account.locked && !account.busy
            && !weChatPairing && !isBindingWeChat && !isSelecting(.wechat)
    }
}

// The active engine, workspace and log always refer to one binding.
struct WeChatAccountLinks: View {
    @ObservedObject var m: Model
    @ObservedObject var account: WeChatModel
    private var name: String { account.memberID == nil ? "主账号" : account.memberName }
    private var workspace: String {
        if let current = m.currentProject(.wechat, member: account.memberID == nil ? nil : account) {
            return current.title
        }
        if let list = account.profile?.projects, list.count == 1 { return list[0].title }
        return account.online ? "正在读取" : "查看目录"
    }
    var body: some View {
        AccountLinks(name: name, tint: teal, engine: account.actual, workspace: workspace,
                     latest: account.events.first?.hour, canChoose: m.canChooseEngine(account),
                     open: { m.navigate(Channel.wechat.id, section: $0, account: account) }) {
            WeChatEngineChooser(m: m, account: account)
        }
        .disabled(!account.bound || account.changing || m.weChatPairing || m.isBindingWeChat)
    }
}

struct WeChatStorageToggle: View {
    @ObservedObject var m: Model
    @ObservedObject var account: WeChatModel
    var body: some View {
        if let profile=account.profile {
            Toggle("微信授权保存在本机加密文件", isOn: Binding(
                get: { WeChatKeychain.usesLocalFile(profile) },
                set: { account.changeLocalStorage($0) }
            ))
            .toggleStyle(.switch).controlSize(.small).font(.caption)
            .help("首次开启可能需要允许访问钥匙串。后续启动和更新优先从本机文件读取这个微信的授权。")
            .disabled(account.locked || account.busy || account.expired || m.weChatPairing || m.isBindingWeChat || m.terminating)
        }
    }
}

// Keep navigation, hover state and keyboard accessibility identical for both channels.
struct AccountLinks<Chooser: View>: View {
    let name: String
    let tint: Color
    let engine: Engine
    let workspace: String
    let latest: String?
    let canChoose: Bool
    let open: (ChannelSection) -> Void
    @ViewBuilder let chooser: () -> Chooser
    @State private var choosing = false

    private func entry(_ title: String, icon: String, value: String, picker: Bool = false,
                       action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 10) {
                Image(systemName: icon).foregroundStyle(tint).frame(width: 18)
                VStack(alignment: .leading, spacing: 3) {
                    Text(title).font(.callout).foregroundStyle(.secondary)
                    Text(value).fontWeight(.medium).monospacedDigit()
                        .lineLimit(1).truncationMode(.middle)
                }
                Spacer(minLength: 0)
                Image(systemName: picker ? "chevron.up.chevron.down" : "chevron.right")
                    .font(.system(size: 10, weight: .semibold)).foregroundStyle(.secondary)
            }
            .padding(.horizontal, 13).frame(maxWidth: .infinity, minHeight: 52)
            .contentShape(Rectangle())
        }
        .buttonStyle(AccountLinkStyle())
        .help(name + " · " + title + " · " + value)
        .accessibilityLabel(name + "的" + title)
        .accessibilityValue(value)
    }
    var body: some View {
        HStack(spacing: 0) {
            entry("智能体", icon: "cpu", value: engine.title, picker: true) { choosing = true }
                .disabled(!canChoose)
                .popover(isPresented: $choosing) { chooser() }
            Divider().frame(height: 26)
            entry("工作区", icon: "folder", value: workspace) { open(.workspace) }
            Divider().frame(height: 26)
            entry("最近活动", icon: "clock.arrow.circlepath", value: latest ?? "暂无记录") { open(.history) }
        }
        .background(Color.primary.opacity(0.038), in: RoundedRectangle(cornerRadius: 9))
    }
}

private struct AccountLinkStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        Highlight(label: configuration.label, pressed: configuration.isPressed)
    }
    private struct Highlight: View {
        let label: ButtonStyleConfiguration.Label
        let pressed: Bool
        @Environment(\.isEnabled) private var enabled
        @State private var hover = false
        var body: some View {
            label.background(Color.primary.opacity(pressed ? 0.09 : enabled && hover ? 0.045 : 0),
                             in: RoundedRectangle(cornerRadius: 9))
                .opacity(enabled ? 1 : 0.62)
                .onHover { hover = $0 }
        }
    }
}

struct WeChatPane: View {
    @ObservedObject var m: Model
    @ObservedObject var wx: WeChatModel
    @State private var showSetup = false
    @State private var showGuide = false

    init(m: Model) { self.m=m; self.wx=m.wx }

    private var ready: Bool {
        guard let r = wx.report else { return false }
        return r.engine == wx.engine && r.nodeReady && r.ready
    }
    private var pairingLocked: Bool {
        wx.locked || wx.busy || m.weChatPairing || m.isBindingWeChat || m.isSelecting(.wechat)
    }
    private var needsSetup: Bool {
        wx.bound && !wx.expired && (wx.dirty || (wx.report != nil && !ready))
    }
    private var management: some View {
        Menu {
            if !wx.expired {
                Button {
                    guard confirm("重新绑定微信主账号？",
                        "请使用原主账号扫码。成功后主账号会重新开始对话，成员和飞书不受影响。", "继续") else { return }
                    wx.check(.pair, projects: m.projects)
                } label: { Label("重新扫码", systemImage: "qrcode") }
                Divider()
            }
            Button(role: .destructive) { wx.unlink() } label: {
                Label("断开绑定", systemImage: "xmark.circle")
            }
        } label: {
            Image(systemName: "ellipsis.circle").font(.title3)
        }.menuStyle(.borderlessButton).menuIndicator(.hidden).frame(width: 26)
            .disabled(pairingLocked).help("管理主账号").accessibilityLabel("管理主账号")
    }
    private var connection: some View {
        Panel {
            VStack(alignment: .leading, spacing: 12) {
                HStack(spacing: 12) {
                    if wx.bound {
                        WeChatIdentity(account: wx)
                    } else {
                        Mark(icon: "person.crop.circle.fill", tint: teal, size: 36)
                        VStack(alignment: .leading, spacing: 4) {
                            Text("绑定主账号").font(.headline)
                            Text("环境就绪后，用自己的微信扫码，在这台 Mac 上确认绑定。")
                                .foregroundStyle(.secondary).font(.callout)
                        }
                    }
                    Spacer(minLength: 0)
                    if wx.bound && !needsSetup {
                        Button {
                            showSetup.toggle()
                        } label: {
                            Label(showSetup ? "收起配置" : "AI 配置", systemImage: "sparkles")
                        }.buttonStyle(.link).help("查看主账号的 AI 配置指令")
                    }
                    if wx.busy || (wx.bound && !wx.expired) {
                        ServiceButton(m: m, channel: .wechat)
                    } else {
                        let scan = Button { wx.check(.pair, projects: m.projects) } label: {
                            Label(wx.expired ? "重新扫码" : "扫码绑定微信", systemImage: "qrcode")
                        }.disabled(pairingLocked || (!wx.bound && !ready))
                        if ready || wx.expired { scan.buttonStyle(.borderedProminent) }
                        else { scan.buttonStyle(.bordered) }
                    }
                    if wx.bound { management }
                }
                if wx.bound {
                    WeChatAccountLinks(m: m, account: wx)
                    WeChatStorageToggle(m: m, account: wx)
                    AssistantControls(m: m, channel: .wechat)
                }
                let attachmentNote = wx.actual == .antigravity && wx.report?.engine == .antigravity &&
                    wx.report?.agyReady == true ? (wx.report?.agyAttachmentIssue ?? "") : ""
                let displayNote = wx.note.isEmpty ? attachmentNote : wx.note
                if (wx.bound && (wx.locked || !wx.problem.isEmpty || !displayNote.isEmpty)) || (!wx.bound && (ready || wx.report == nil) && !wx.issue.isEmpty) {
                    HStack(spacing: 10) {
                        if wx.locked { ProgressView().controlSize(.small) }
                        Text(wx.locked ? "正在检查微信连接和本机环境…" : wx.problem.isEmpty ? displayNote : wx.problem)
                            .foregroundColor(wx.problem.isEmpty ? .secondary : .orange)
                            .fixedSize(horizontal: false, vertical: true)
                        Spacer()
                        if wx.bound && wx.enabled && !wx.problem.isEmpty && !wx.expired &&
                            (!wx.issue.isEmpty || wx.health.taskFailureStatus(for: wx.actual) == nil) {
                            Button("重新连接") { wx.check(.restore, projects: m.projects) }
                                .disabled(pairingLocked)
                        }
                    }.font(.callout)
                }
                if wx.bound && (showSetup || needsSetup) {
                    Divider()
                    SetupCard(m: m, channel: .wechat, embedded: true)
                        .disabled(m.weChatPairing || m.isBindingWeChat || m.isSelecting(.wechat))
                }
            }.padding(.horizontal, 16).padding(.vertical, 14)
        }
    }
    private var usage: some View {
        Panel {
            VStack(alignment: .leading, spacing: 12) {
                HStack(spacing: 14) {
                    if wx.bound {
                        Button {
                            showGuide.toggle()
                        } label: {
                            HStack {
                                Label("在微信里使用", systemImage: "bubble.left").font(.headline)
                                Image(systemName: showGuide ? "chevron.up" : "chevron.down")
                                    .font(.caption.bold()).foregroundStyle(.secondary)
                            }
                        }.buttonStyle(.plain)
                    } else {
                        Label("连接自己的微信", systemImage: "bubble.left").font(.headline)
                    }
                    Spacer(minLength: 0)
                    if wx.bound && showGuide {
                        Link("安装 " + wx.actual.title, destination: wx.actual == .codex ? codexLink : agyLink)
                    }
                }
                if showGuide || !wx.bound {
                    Divider()
                    tip("开始使用", wx.bound ? "发送 /帮助 查看用法，发送 /会话 继续历史对话。也可以直接说「把报告发给我」，通过检查的文件会直接发到当前私聊。" :
                        "手机微信需支持 ClawBot 插件。扫码授权后，回到这台 Mac 核对账号。")
                    if m.usesAssistant(.wechat) { tip("私人助理", Channel.assistantGuide) }
                    tip("主账号", wx.actual.connectionHint + (wx.actual == .antigravity ?
                        "支持临时隔离分析纯文本、截图、PDF 和语音，以及 /额度、/模型。默认优先使用 Auto，空闲时发 /自动审批 关闭 可切回默认审批。" : ""))
                    if wx.bound {
                        tip("微信成员", "每人单独选择智能体，分别保存会话。授权范围由这台 Mac 管理，切换智能体不会扩大权限。")
                    }
                    tip("确认操作", Channel.wechat.approvalHint)
                }
            }.font(.callout).padding(16)
        }
    }
    private func tip(_ title: String, _ value: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text(title).fontWeight(.medium).frame(width: 76, alignment: .leading)
            Text(value).foregroundStyle(.secondary).lineSpacing(2).textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true).frame(maxWidth: .infinity, alignment: .leading)
        }
    }
    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    if !wx.bound {
                        SetupCard(m: m, channel: .wechat)
                            .disabled(m.weChatPairing || m.isBindingWeChat || m.isSelecting(.wechat))
                    }
                    if m.awaitingEngine != .wechat {
                        connection
                        if wx.bound || !m.members.isEmpty || !m.memberIssue.isEmpty { WeChatMembersPanel(m: m) }
                        if wx.bound || ready { usage }
                    }
                }.padding(.horizontal, 24).padding(.vertical, 18)
            }.onAppear {
                if let id = m.returnToMember {
                    m.returnToMember=nil
                    proxy.scrollTo(Optional(id), anchor: .center)
                }
            }
        }.sheet(isPresented: $wx.showingQR) {
            WeChatLoginView(onSuccess: { value in m.bindWeChat(wx, credential: value) },
                            onCancel: { wx.showingQR=false })
        }
    }
}
