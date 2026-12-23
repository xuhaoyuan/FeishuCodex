import AppKit
import SwiftUI

extension Engine {
    var connectionHint: String {
        switch self {
        case .codex:
            return "Codex 按需审批，可在沙箱内直接运行命令、修改或删除工作区文件。超出沙箱权限时需先申请批准。"
        case .antigravity:
            return "Antigravity 使用独立的 CLI 对话，无法接续桌面端的会话。"
        }
    }
}

extension Channel {
    static let assistantGuide = "可以说「汇总几个项目的进度」。发 /助理 会话 查看会话编号，发 /待办 查看需要你决定的问题，再用 /回复 编号 内容 把决定发回原会话。"
    var approvalHint: String {
        switch self {
        case .feishu:
            return "核对审批卡片中的操作和范围后再批准。标为「仅本轮允许」的读取可在本轮重复使用。发送 /测试审批 可试用。"
        case .wechat:
            return "核对操作后，引用原审批消息回复「批准」或「拒绝」。若无法核对引用，请直接发送原消息中的「批准 口令」或「拒绝 口令」。5 分钟未处理会自动拒绝。发送 /测试审批 可试用。"
        }
    }
}

// Primary accounts always have on-demand help. The same optional background
// controls appear for a second personal WeChat only after its separate grant.
struct AssistantControls: View {
    @ObservedObject var m: Model
    let channel: Channel
    var member: WeChatModel? = nil
    private var prefs: (any AssistantPreferences)? { m.assistantPreferences(channel, member:member) }
    private var hint: String {
        if (member?.busy ?? (channel == .wechat ? m.wx.busy : m.busy)) { return "任务结束后可以调整跟进设置。" }
        if prefs?.permits(.follow) == true {
            return prefs?.permits(.autoReply) == true ?
                "自动在原会话答复普通问题，重要决定先问你。" : "主动提醒你处理新问题，由你决定如何回复。"
        }
        if channel == .wechat && m.channelEngine(channel) == .codex {
            if member != nil { return "仅在你提出要求时查询其他会话，不主动跟进。" }
            return "按需处理当前任务或查询其他会话。多个本人微信可发 /分工 查看分配。"
        }
        let sessions = m.channelEngine(channel) == .antigravity ? "其他 CLI 会话（不含桌面版）" : "其他会话"
        return "直接说出需求，助理会按需处理当前任务或查询" + sessions + "。"
    }
    var body: some View {
        VStack(alignment:.leading, spacing:6) {
            HStack(spacing:16) {
                if member == nil { Text("会话跟进").fontWeight(.medium) }
                Spacer(minLength:0)
                ForEach(AssistantOption.allCases, id:\.self) { option in
                    Toggle(option.title, isOn: Binding(
                        get: { prefs?.permits(option) == true },
                        set: { m.chooseAssistant(option, $0, for:channel, member:member) }
                    ))
                    .disabled(!m.canChooseAssistant(option, for:channel, member:member))
                    .help(option == .follow ? "关闭后同时停止自动代答，仍可随时主动询问其他会话。" :
                        "先开启主动跟进，再允许助理直接在原会话答复普通问题。")
                    .accessibilityIdentifier("assistant." + String(channel.rawValue) + "." + option.rawValue)
                }
            }.toggleStyle(.switch).controlSize(.small)
            Text(hint).font(.callout).foregroundStyle(.secondary)
                .fixedSize(horizontal:false, vertical:true)
        }
    }
}

// Doctor requires only the selected engine. Don't let an invalid edit to the
// other executable silently revert to its old saved value on apply.
@MainActor func validAlternatePath(_ m: Model) -> Bool {
    let alternate: Engine = m.engine == .codex ? .antigravity : .codex
    let value = alternate == .codex ? m.paths.codex : m.paths.agy
    let saved = alternate == .codex ? m.config?.codex : m.config?.agy
    guard !value.isEmpty, value != saved else { return true }
    let path = (value as NSString).expandingTildeInPath
    let url = URL(fileURLWithPath: path).resolvingSymlinksInPath()
    guard path.hasPrefix("/"), !path.contains(":"), path.rangeOfCharacter(from: .controlCharacters) == nil,
          fm.isExecutableFile(atPath: path), (try? url.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true else {
        m.issue = "请在「全局设置 → 高级选项」中选择有效的 " + alternate.title + " 可执行文件，或将路径留空。"
        return false
    }
    return true
}

struct SetupCard: View {
    @ObservedObject var m: Model
    let channel: Channel
    @State private var preview = false
    @State private var copyFailed = false

    let embedded: Bool

    init(m: Model, channel: Channel = .feishu, embedded: Bool = false) {
        self.m = m
        self.channel = channel
        self.embedded = embedded
    }

    private var wechat: Bool { channel == .wechat }
    private var engine: Engine { wechat ? m.wx.engine : m.engine }
    private var bound: Bool { m.configured(channel) }
    private var busy: Bool { wechat ? m.wx.busy : m.busy }
    private var locked: Bool { wechat ? m.wx.locked : m.isLocked }
    private var copied: Bool { wechat ? m.wx.copied : m.copiedSetup }
    private var pending: Bool { bound && engine != m.channelEngine(channel) }
    var recommendsAI: Bool {
        if !bound || pending { return true }
        if wechat { return m.wx.report?.ready == false || !m.wx.issue.isEmpty }
        return m.needsSetup || !m.issue.isEmpty
    }
    private var selectionHint: String {
        if busy { return "任务结束后可切换" }
        if !bound { return "选择处理" + channel.title + "消息的智能体" }
        if pending { return "尚未应用 · 当前为 " + m.channelEngine(channel).title }
        return "切换智能体不会转移会话"
    }
    private var nextStep: String {
        if copied {
            if wechat && bound {
                return "把指令粘贴给本机 AI。完成后回到这里检查主账号环境。"
            }
            return "打开能操作这台 Mac 的 AI 对话，按 ⌘V 粘贴并发送。\n" +
                (wechat ? "按提示完成登录，再回到这里扫码并确认微信账号。" : "按提示完成登录，再回到这里核对飞书账号并绑定。")
        }
        if !bound && engineAvailable {
            return wechat ? "可以直接扫码绑定。需要帮助时，把指令粘贴给本机 AI。" :
                "让本机 AI 检查机器人配置。登录和授权时按提示操作。"
        }
        return "把指令粘贴给能操作这台 Mac 的 AI，发送后它会检查并安装缺少的程序。\n登录和扫码时按提示操作。"
    }

    private var awaiting: Bool { !bound && m.awaitingEngine == channel }
    private var checkReport: Report? { wechat ? m.wx.report : m.report }
    private var engineAvailable: Bool {
        guard let r = checkReport else { return false }
        return !awaiting && r.engine == engine && r.ready && r.nodeReady
    }
    private func choose(_ selection: Engine) {
        guard !busy, !locked else { return }
        preview = false
        copyFailed = false
        m.selectAccountEngine(selection, for: channel)
    }

    private var checkText: String {
        if locked { return "正在检查 " + engine.title + " 和登录状态…" }
        if engineAvailable { return engine.title + " 已登录 · 尚未验证使用权限和额度" }
        if let r = checkReport, r.engine == engine {
            if !r.nodeReady { return "需要安装或更新运行环境，让 AI 帮你处理。" }
            if (engine == .codex ? r.codex : r.agy).isEmpty { return "未找到 " + engine.title + "，可以让 AI 帮你安装。" }
            if r.codexBridgeUnavailable { return "请让 AI 检查或更新 Codex CLI。" }
            return engine.title + " 尚不可用，让 AI 检查登录或版本。"
        }
        return "请重新检查 " + engine.title + " 是否可用。"
    }

    private var newAccountPicker: some View {
        VStack(alignment: .leading, spacing: 11) {
            HStack {
                Text("用哪个智能体回复" + channel.title + "消息？").font(.system(size: 16, weight: .semibold))
                Spacer()
                if !awaiting {
                    if locked { ProgressView().controlSize(.small) }
                    Label(checkText, systemImage: locked ? "clock" : engineAvailable ? "checkmark.circle.fill" : "exclamationmark.circle")
                        .font(.callout).foregroundColor(locked ? .secondary : engineAvailable ? .weChatStatus : .orange)
                }
            }
            EnginePicker(selection: Binding(get: { awaiting ? nil : engine }, set: { if let value = $0 { choose(value) } }),
                         showAccountHints: true)
                .disabled(locked || busy)
            if awaiting {
                Text("按你平时使用的账号选择。选好后自动检查这台 Mac，缺少的程序可以交给 AI 安装。")
                    .font(.callout).foregroundStyle(.secondary)
            }
        }
    }

    private var copyButton: some View {
        Button {
            copyFailed = !m.copySetup(channel: channel)
            if copyFailed { preview = true }
        } label: {
            Label(copied ? "再次复制" : "复制指令给 AI", systemImage: copied ? "checkmark" : "doc.on.doc")
        }.fixedSize()
            .help("只复制所选渠道和智能体的配置指令，不会自动发送")
            .accessibilityIdentifier("setup.copy." + String(channel.id))
    }

    var body: some View {
        if embedded {
            content
        } else {
            content.padding(16)
                .background(LinearGradient(colors: [channel.tint.opacity(0.10), teal.opacity(0.045)], startPoint: .topLeading, endPoint: .bottomTrailing), in: RoundedRectangle(cornerRadius: 14))
                .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(channel.tint.opacity(0.18), lineWidth: 0.8))
        }
    }

    private var content: some View {
        VStack(alignment: .leading, spacing: 11) {
            if !bound {
                newAccountPicker
            } else if !embedded {
                HStack(spacing: 11) {
                    Label(wechat && !m.members.isEmpty ? "微信主账号" : channel.title, systemImage: channel.symbol).font(.headline)
                    Image(systemName: "arrow.right").foregroundStyle(.secondary)
                    Picker(channel.title + "智能体", selection: Binding(get: { engine }, set: choose)) {
                        ForEach(Engine.allCases) { option in Text(option.title).tag(option) }
                    }.pickerStyle(.segmented).labelsHidden().frame(width: 236)
                        .disabled(busy || locked)
                    Spacer(minLength: 6)
                    Text(selectionHint).font(.callout).foregroundColor(pending ? ink : .secondary)
                }
                Divider()
            } else if pending {
                Text("准备切换至 " + engine.title + " · 当前使用 " + m.channelEngine(channel).title)
                    .font(.callout).foregroundColor(ink)
            }
            if !awaiting { instructions }
        }
    }

    @ViewBuilder private var instructions: some View {
        if recommendsAI {
            HStack(spacing: 14) {
                Mark(icon: "sparkles", tint: .blue, size: 42)
                VStack(alignment: .leading, spacing: 5) {
                    HStack(spacing: 8) {
                        Text(copied ? "指令已复制，粘贴给 AI" : "让 AI 帮你接入")
                            .font(.system(size: 17, weight: .semibold))
                        if !copied {
                            Text("推荐").font(.callout.weight(.medium)).foregroundStyle(.blue)
                                .padding(.horizontal, 7).padding(.vertical, 2)
                                .background(Color.blue.opacity(0.12), in: Capsule())
                        }
                    }
                    Text(nextStep).font(.callout).foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true).lineSpacing(2)
                }
                Spacer(minLength: 0)
                copyButton.buttonStyle(.borderedProminent).tint(.blue).controlSize(.large)
            }
        }
        HStack(spacing: 14) {
            if !recommendsAI { copyButton }
            Button(preview ? "收起指令" : "查看指令") { preview.toggle() }.buttonStyle(.link)
            if let url = bundle.url(forResource: "AI-SETUP", withExtension: "md") {
                Button("查看配置规则") { NSWorkspace.shared.open(url) }.buttonStyle(.link)
            }
            Spacer(minLength: 0)
            if !wechat && !bound {
                Button("直接在本机配置") { if validAlternatePath(m) { m.beginSetup() } }
                    .disabled(locked || busy)
            } else if wechat && bound && !m.wx.expired && m.wx.dirty {
                if pending {
                    Button("取消切换") { choose(m.wx.actual) }.disabled(locked || busy)
                }
                Button("应用更改") { m.wx.check(.apply, projects: m.projects) }
                    .disabled(locked || busy)
            } else {
                Text(copied && !recommendsAI ? "已复制，粘贴给本机 AI" : "指令不含账号、密钥和项目路径")
                    .foregroundStyle(.secondary)
            }
        }.font(.callout)
        if copyFailed {
            Text("无法访问剪贴板，请手动复制下方指令。").foregroundColor(.orange).font(.callout)
        }
        if preview {
            Text(Setup.instruction(channel: channel, engine: engine)).textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true).font(.callout).lineSpacing(3)
                .padding(12).frame(maxWidth: .infinity, alignment: .leading)
                .background(.background, in: RoundedRectangle(cornerRadius: 8))
        }
    }
}
struct AgentSetupRow:View {
    @ObservedObject var m:Model
    var isAgy:Bool {m.engine == .antigravity}
    var ready:Bool {
        if !m.engineDirty && m.engineReady {return true}
        return isAgy ? m.report.agyReady : m.report.codexReady
    }
    var body:some View{
        HStack(spacing:12){
            Mark(icon:"terminal.fill",tint:.indigo,size:34)
            VStack(alignment:.leading,spacing:4){
                Text(m.engine.title).font(.headline).foregroundStyle(.primary)
                if isAgy {
                    if m.agyAuthorizing {
                        Text("请在浏览器中完成 Google 授权，然后返回 AgentLink。")
                    }else if !ready && !m.checking {
                        Text("安装 Antigravity CLI 后先检查连接。需要授权时请点「登录」。")
                    }
                }else if !ready && !m.checking {
                    Text("请安装并登录 Codex，再检查连接。")
                }
                Text(m.engine.connectionHint)
            }.font(.callout).foregroundStyle(.secondary).fixedSize(horizontal:false,vertical:true)
            Spacer(minLength:6)
            if m.agyAuthorizing {
                Button("取消授权"){m.cancelAuthorization()}
            }else if m.checking {
                Text("检测中").foregroundColor(.secondary)
            }else if ready {
                Label("已登录",systemImage:"checkmark.circle.fill").foregroundStyle(teal)
            }else{
                Link("安装说明",destination:isAgy ? agyLink : codexLink)
                if isAgy {
                    Button("登录"){m.loginAntigravity()}.disabled(m.isLocked || m.busy)
                        .help("运行 agy login，在浏览器中登录 Google 账号")
                }
            }
        }.padding(.vertical,12).frame(minHeight:68)
    }
}
struct ConfigPane:View{
    @ObservedObject var m:Model
    var body:some View{
        ScrollView{
            VStack(alignment:.leading,spacing:16){
                SetupCard(m:m)
                if m.awaitingEngine != .feishu { details }
            }.padding(24).frame(maxWidth:.infinity,alignment:.topLeading)
        }.safeAreaInset(edge:.bottom,spacing:0){
            if m.awaitingEngine != .feishu { actions }
        }
    }
    @ViewBuilder var details: some View {
        Panel{
            VStack(spacing:0){
                AgentSetupRow(m:m)
                Divider()
                HStack(spacing:12){
                    Mark(icon:"paperplane.fill",tint:.blue,size:34)
                    VStack(alignment:.leading,spacing:4){
                        Text("飞书机器人").font(.headline)
                        Text(m.report.appId.isEmpty ? "使用自己的飞书应用，每台 Mac 单独绑定。":m.person+"  ·  应用尾号 "+String(m.report.appId.suffix(6))).font(.callout).foregroundStyle(.secondary)
                    }
                    Spacer()
                    if !m.authState.isEmpty && !m.agyAuthorizing {
                        Button("取消授权"){m.cancelAuthorization()}
                    }else if m.report.appId.isEmpty || m.report.owner.isEmpty {
                        Button(m.report.appId.isEmpty ? "配置飞书":"登录飞书"){m.authorizeFeishu()}.disabled(m.isLocked || m.busy || m.damagedConfig)
                    }else{
                        Link("开发者后台",destination:feishuLink)
                    }
                }.frame(height:68)
            }.padding(.horizontal,18)
        }
        VStack(alignment:.leading,spacing:6){
            Text("飞书后台需启用机器人，通过长连接接收私聊和「卡片回传交互」。")
            Text(Channel.feishu.approvalHint)
        }.font(.callout).foregroundColor(.secondary).fixedSize(horizontal:false,vertical:true)
    }
    private var actions: some View {
        VStack(spacing:0){
            Divider()
            HStack(spacing:14){
                Group {
                    if !m.authState.isEmpty {Text(m.authState)}
                    else if !m.checking && m.report.engine != m.engine && !m.damagedConfig &&
                                (m.issue.isEmpty || m.report.issues.contains(m.issue)) {
                        Text("点「检查飞书连接」确认 "+m.engine.title+" 的登录状态。").foregroundColor(.secondary)
                    }
                    else if !m.issue.isEmpty {Text(m.issue).foregroundColor(.orange)}
                    else if !m.info.isEmpty {Text(m.info).foregroundColor(teal)}
                }.font(.callout).textSelection(.enabled).fixedSize(horizontal:false,vertical:true)
                Spacer(minLength:0)
                if m.isLocked{ProgressView().controlSize(.small)}
                Button("绑定并启动"){
                    if validAlternatePath(m) {m.check(activate:true,apply:true)}
                }
                .keyboardShortcut(.defaultAction).controlSize(.large)
                .disabled(m.isLocked || m.busy || m.damagedConfig || m.report.engine != m.engine || !m.report.nodeReady || !m.report.ready || !m.report.feishuReady)
            }.padding(.horizontal,25).padding(.vertical,10)
        }.background(Color(nsColor:.windowBackgroundColor))
    }
}

struct GlobalSettings: View {
    @ObservedObject var m: Model
    @ObservedObject private var wx: WeChatModel
    @State private var selected: Channel
    @State private var loginError = ""
    @State private var advanced = false

    init(m: Model) {
        self.m = m
        self.wx = m.wx
        _selected = State(initialValue: m.config == nil && m.wx.bound ? .wechat : .feishu)
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                Panel {
                    HStack(spacing: 20) {
                        preference("power", .blue, "登录 Mac 后自动启动", "在菜单栏中运行", Binding(
                            get: { m.login },
                            set: { requested in
                                m.setLogin(requested)
                                loginError = requested == m.login ? "" : m.issue
                            }
                        ))
                        Divider().frame(height: 34)
                        preference("arrow.triangle.2.circlepath", .indigo, "自动检查更新", "每天检查，安装前由你确认", Binding(
                            get: { m.autoUpdates }, set: { m.setAutomaticChecks($0) }
                        ))
                    }.padding(.horizontal, 18).padding(.vertical, 16)
                }
                Panel { SleepPreference(control: m.sleepControl).padding(18) }
                if !loginError.isEmpty {
                    Text(loginError).font(.callout).foregroundColor(.orange)
                }
                Panel {
                    VStack(spacing: 0) {
                        action("checkmark.circle", teal, "检查使用环境", "首次使用，检查所需程序和登录状态") {
                            m.openEnvironment(.settings)
                        }
                        Divider().padding(.leading, 46)
                        action("stethoscope", .indigo, "AI 环境诊断", "指定智能体和聊天应用，让 AI 排查、修复并复测") {
                            m.helpPanel = .diagnosis
                        }
                        Divider().padding(.leading, 46)
                        action("bubble.left.and.exclamationmark.bubble.right", .blue, "问题反馈", "预览诊断摘要，在 GitHub 上提交问题或建议") {
                            m.helpPanel = .feedback
                        }
                    }.padding(.horizontal, 18)
                }
                Panel {
                    DisclosureGroup(isExpanded: $advanced) {
                        VStack(alignment: .leading, spacing: 12) {
                            Divider()
                            HStack(spacing: 12) {
                                VStack(alignment: .leading, spacing: 3) {
                                    Text("程序路径").font(.headline)
                                    Text("留空自动查找。请只选择可信的程序。").font(.callout).foregroundStyle(.secondary)
                                }
                                Spacer()
                                Picker("渠道", selection: $selected) {
                                    ForEach(Channel.allCases) { channel in Text(channel.title).tag(channel) }
                                }.labelsHidden().pickerStyle(.segmented).frame(width: 158)
                            }
                            if selected == .wechat {
                                ChannelPaths(m: m, source: .wechat, paths: $wx.paths)
                            } else {
                                ChannelPaths(m: m, source: .feishu, paths: $m.paths)
                            }
                            Divider()
                            Button("打开数据目录") { NSWorkspace.shared.open(store) }
                        }.padding(.top, 10)
                    } label: {
                        HStack(spacing: 10) {
                            Text("高级选项").font(.headline)
                            Text("程序路径和数据目录").font(.callout).foregroundStyle(.secondary)
                            Spacer()
                        }.contentShape(Rectangle()).onTapGesture { advanced.toggle() }
                    }.padding(.horizontal, 18).padding(.vertical, 14)
                }
                HStack(spacing: 12) {
                    Image(nsImage: NSApp.applicationIconImage).resizable().frame(width: 38, height: 38)
                    VStack(alignment: .leading, spacing: 2) {
                        Text("AgentLink").font(.headline)
                        Text("版本 " + appVersion).font(.callout).foregroundStyle(.secondary)
                    }
                    Spacer()
                    Button("关于 AgentLink") { NSApp.orderFrontStandardAboutPanel(nil) }
                    Button("检查更新…") { m.checkUpdates() }.disabled(m.channelBusy || m.isLocked)
                }.padding(.horizontal, 5)
            }.padding(.horizontal,24).padding(.vertical,16).frame(maxWidth: .infinity, alignment: .topLeading)
        }
    }

    private func action(_ icon: String, _ tint: Color, _ title: String, _ hint: String,
                        run: @escaping () -> Void) -> some View {
        Button(action: run) {
            HStack(spacing: 12) {
                Mark(icon: icon, tint: tint, size: 34)
                VStack(alignment: .leading, spacing: 3) {
                    Text(title).font(.headline)
                    Text(hint).font(.callout).foregroundStyle(.secondary)
                }
                Spacer()
                Image(systemName: "chevron.right").font(.callout.bold()).foregroundStyle(.secondary)
            }.padding(.vertical, 10).contentShape(Rectangle())
        }.buttonStyle(.plain).accessibilityLabel(title).accessibilityHint(hint)
    }

    private func preference(_ icon: String, _ tint: Color, _ title: String, _ hint: String,
                            _ isOn: Binding<Bool>) -> some View {
        HStack(spacing: 12) {
            Mark(icon: icon, tint: tint, size: 34)
            VStack(alignment: .leading, spacing: 3) {
                Text(title).font(.headline)
                Text(hint).font(.callout).foregroundStyle(.secondary)
            }
            Spacer(minLength: 0)
            Toggle(title, isOn: isOn).labelsHidden().toggleStyle(.switch).controlSize(.small)
        }.frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct ChannelPaths: View {
    @ObservedObject var m: Model
    let source: Channel
    @Binding var paths: Paths
    @State private var action: Action = .none
    private enum Action { case none, inspect, apply }

    private var wechat: Bool { source == .wechat }
    private var engine: Engine { wechat ? m.wx.engine : m.engine }
    private var bound: Bool { m.configured(source) }
    private var enabled: Bool { wechat ? m.wx.enabled : m.config?.enabled == true }
    private var busy: Bool { wechat ? m.wx.busy : m.busy }
    private var locked: Bool { m.selection?.channel == source || (wechat ? m.wx.locked : m.isLocked) }
    private var issue: String { wechat ? m.wx.issue : m.issue }
    private var dirty: Bool { wechat ? m.wx.dirty : m.config?.paths != paths }
    private var pendingEngine: Bool { wechat ? engine != m.wx.actual : m.engineDirty }
    private var needsBinding: Bool { !bound || (wechat ? m.wx.expired : m.needsSetup || m.damagedConfig) }
    private var channel: String { source.title }

    var body: some View {
        VStack(spacing: 10) {
            row("Node.js", $paths.node)
            row("Codex", $paths.codex)
            row("Antigravity", $paths.agy)
            if !wechat { row("飞书 CLI", $paths.lark) }
        }.disabled(locked || busy)
        if wechat {
            Text("检测依赖只检查主账号使用的智能体。微信成员在添加、切换智能体或重新连接时使用新路径。")
                .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }
        HStack(spacing: 10) {
            if locked { ProgressView().controlSize(.small) }
            feedback.font(.callout).fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
            Button("检测依赖") {
                action = .inspect
                if wechat { m.wx.check(.inspect, projects: m.projects) }
                else if validAlternatePath(m) { m.check() }
            }.disabled(locked || busy).help("检查当前渠道的 Node.js、" + engine.title + " 和登录状态")
            if needsBinding || pendingEngine {
                Button("前往" + channel + "设置") { m.navigate(source.rawValue) }
            } else {
                Button("应用路径") { apply() }.buttonStyle(.borderedProminent)
                    .disabled(locked || busy || !dirty)
            }
        }
    }

    @ViewBuilder private var feedback: some View {
        if locked {
            Text("正在处理" + channel + "设置…").foregroundStyle(.secondary)
        } else if busy {
            Text("任务结束后可更改路径。").foregroundStyle(.secondary)
        } else if action != .none && !issue.isEmpty {
            Text(issue).foregroundColor(.orange).textSelection(.enabled)
        } else if pendingEngine {
            Text("智能体尚未切换，请在" + channel + "设置中一并应用。").foregroundStyle(.secondary)
        } else if action == .inspect {
            Label("Node.js 和 " + engine.title + " 可用", systemImage: "checkmark.circle.fill").foregroundStyle(teal)
        } else if needsBinding {
            Text("选择的路径将在绑定" + channel + "时保存。").foregroundStyle(.secondary)
        } else if dirty {
            Text(enabled ? "应用后会重新连接" + (wechat ? "微信主账号" : channel) + "。" : "应用后" + (wechat ? "微信主账号" : channel) + "仍保持暂停。")
                .foregroundStyle(.secondary)
        } else if action == .apply {
            Label("路径已保存", systemImage: "checkmark.circle.fill").foregroundStyle(teal)
        } else {
            Text("程序路径由本机自动查找或按保存的设置使用。").foregroundStyle(.secondary)
        }
    }

    private func apply() {
        guard bound, !needsBinding, !pendingEngine, !locked, !busy, dirty else { return }
        action = .apply
        if wechat {
            m.wx.check(.apply, projects: m.projects)
        } else if validAlternatePath(m) {
            // This mode rejects a changed identity and preserves a paused service.
            m.check(activate: m.config?.enabled == true, apply: true, preservePause: true)
        }
    }

    private func row(_ label: String, _ value: Binding<String>) -> some View {
        HStack(spacing: 12) {
            Text(label).frame(width: 94, alignment: .leading)
            TextField("留空自动查找", text: Binding(
                get: { value.wrappedValue },
                set: { path in value.wrappedValue = path; action = .none }
            )).textFieldStyle(.roundedBorder).font(.system(size: 12, design: .monospaced))
                .accessibilityLabel(channel + " " + label + " 程序路径")
            Button("选择…") {
                let panel = NSOpenPanel()
                panel.canChooseFiles = true
                panel.canChooseDirectories = false
                panel.allowsMultipleSelection = false
                panel.showsHiddenFiles = true
                panel.title = "选择" + channel + "使用的 " + label
                if panel.runModal() == .OK, let url = panel.url, !locked, !busy {
                    value.wrappedValue = url.path
                    action = .none
                }
            }.help("选择 " + label + " 可执行文件")
        }
    }
}
