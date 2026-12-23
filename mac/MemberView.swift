import AppKit
import SwiftUI

extension Model {
    var memberPresence: String { "成员 " + memberOnlineCount }
    var memberOnlineCount: String {
        let online = members.filter { $0.online }.count
        return "\(online)/\(members.count) 在线"
    }
}

@MainActor struct AddMemberSheet: View {
    private enum Field { case member, workspace }
    @ObservedObject var m: Model
    @ObservedObject var setup: MemberSetup
    @FocusState private var editing: Field?

    var body: some View {
        Group {
            if let draft = setup.draft {
                MemberPairingStep(m: m, setup: setup, account: draft)
            } else {
                form
            }
        }
        .frame(width: 448)
        .interactiveDismissDisabled()
    }

    @ViewBuilder private var availability: some View {
        switch setup.availability {
        case .unselected:
            Text("选好后自动检查这台 Mac，缺少的程序可以让 AI 安装。")
                .foregroundStyle(.secondary)
        case .checking:
            HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text("正在检查安装、登录和工作区保护…").foregroundStyle(.secondary)
            }
        case .ready:
            Label("已登录，尚未验证智能体账号的权限和额度。", systemImage: "checkmark.circle.fill")
                .foregroundStyle(Color.weChatStatus)
        case .unavailable(let reason):
            Label(reason, systemImage: "exclamationmark.triangle")
                .foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
            if let engine = setup.engine {
                MemberDependencyHelp(engine: engine, retry: { setup.select(engine, in: m) })
                    .id(engine)
            }
        }
    }

    private var form: some View {
        VStack(alignment: .leading, spacing: 13) {
            HStack(spacing: 13) {
                Mark(icon: "person.badge.plus", tint: teal, size: 42)
                VStack(alignment: .leading, spacing: 4) {
                    Text("添加微信成员").font(.title2.bold())
                    Text("先选择智能体，填写称呼后请本人扫码。")
                        .font(.callout).foregroundStyle(.secondary)
                }
            }
            VStack(alignment: .leading, spacing: 7) {
                Text("智能体").font(.headline)
                EnginePicker(selection: Binding(get: { setup.engine }, set: { selected in
                    if let selected { setup.select(selected, in: m) }
                }), showAccountHints: true)
                availability.font(.callout)
            }
            VStack(alignment: .leading, spacing: 7) {
                Text("成员称呼").font(.headline)
                TextField("例如小雨", text: $setup.name)
                    .accessibilityLabel("成员称呼").focused($editing, equals: .member)
                    .onSubmit { editing = .workspace }
            }
            VStack(alignment: .leading, spacing: 7) {
                Text("工作区名称").font(.headline)
                TextField("工作区名称", text: $setup.workspaceName, prompt: Text(setup.suggestedName))
                    .accessibilityLabel("工作区名称").focused($editing, equals: .workspace)
                    .onSubmit { setup.check(in: m) }
                Text("留空时按称呼生成，也可填写「家庭相册」。")
                    .font(.callout).foregroundStyle(.secondary)
            }
            Label("每位成员有独立会话，默认只开放专属工作区。" + (setup.engine?.memberHint ?? "共用这台 Mac 上所选智能体的登录和额度。"),
                  systemImage: "lock.shield")
                .font(.callout).fixedSize(horizontal: false, vertical: true)
                .padding(12).frame(maxWidth: .infinity, alignment: .leading)
                .background(teal.opacity(0.07), in: RoundedRectangle(cornerRadius: 10))
            if !setup.issue.isEmpty {
                Text(setup.issue).font(.callout).foregroundStyle(.orange)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Divider()
            HStack {
                Button("取消") { setup.cancel(in: m) }.keyboardShortcut(.cancelAction)
                Spacer()
                Button { setup.check(in: m) } label: {
                    Label("生成二维码", systemImage: "qrcode")
                }.buttonStyle(.borderedProminent).keyboardShortcut(.defaultAction)
                    .disabled(!setup.ready || setup.cleanName.isEmpty || !m.wx.bound || m.isBindingWeChat)
            }
        }
        .textFieldStyle(.roundedBorder).controlSize(.large)
        .padding(.horizontal, 24).padding(.vertical, 20).onAppear { editing = .member }
    }
}

@MainActor private struct MemberPairingStep: View {
    @ObservedObject var m: Model
    @ObservedObject var setup: MemberSetup
    @ObservedObject var account: WeChatModel

    var body: some View {
        if account.showingQR {
            WeChatLoginView(memberName: account.memberName, workspaceName: account.memberWorkspace?.name,
                            engine: account.actual, onSuccess: { m.bindWeChat(account, credential: $0) },
                            onCancel: { setup.cancel(in: m) }, onBack: { setup.back() })
        } else {
            let saving = account.binding || account.changing || account.bound
            let failed = !saving && !account.checking && !account.issue.isEmpty
            VStack(spacing: 16) {
                Text("为「" + account.memberName + "」绑定微信").font(.title2.bold()).lineLimit(2)
                if let project = account.memberWorkspace {
                    HStack(spacing: 12) {
                        Label(account.actual.title, systemImage: "cpu").fixedSize()
                        Label(project.name, systemImage: "folder").lineLimit(2)
                    }.font(.headline).foregroundStyle(.secondary)
                }
                VStack(spacing: 14) {
                    if failed {
                        Image(systemName: "exclamationmark.circle").font(.largeTitle).foregroundStyle(.orange)
                        Text(account.issue).font(.headline).fixedSize(horizontal: false, vertical: true)
                        if account.missingDependencies != nil {
                            MemberDependencyHelp(engine: account.actual)
                        }
                    } else {
                        ProgressView(saving ? "正在核对微信账号并保存绑定…" : "正在检查 Node.js 和 " + account.actual.title + " 登录状态…")
                    }
                }.frame(maxWidth: .infinity, minHeight: 216)
                Divider()
                HStack {
                    Button("取消") { setup.cancel(in: m) }.keyboardShortcut(.cancelAction)
                    Button("上一步") { setup.back() }
                    Spacer()
                    if failed {
                        Button("重试") { setup.check(in: m) }
                            .buttonStyle(.borderedProminent).keyboardShortcut(.defaultAction)
                    }
                }.controlSize(.large).disabled(saving)
            }
            .padding(24).multilineTextAlignment(.center)
        }
    }
}

private extension WeChatModel {
    var missingDependencies: Engine? {
        guard let report, !issue.isEmpty, !checking,
              !report.nodeReady || !report.ready || !report.issues.isEmpty else { return nil }
        return report.engine
    }
}

private struct MemberDependencyHelp: View {
    let engine: Engine
    var retry: (() -> Void)? = nil
    @State private var copied: Bool?

    var body: some View {
        VStack(spacing: 9) {
            HStack(spacing: 14) {
                let copy = Button {
                    let board = NSPasteboard.general
                    board.clearContents()
                    copied = board.setString(Setup.memberPrompt(for: engine), forType: .string)
                } label: {
                    Label(copied == true ? "已复制，粘贴给 AI" : "复制指令给 AI", systemImage: "sparkles")
                }.controlSize(.regular).help("只协助准备成员需要的依赖，不更改主账号")
                if let retry {
                    copy.buttonStyle(.borderedProminent)
                    Button("重新检查", action: retry).controlSize(.regular)
                } else {
                    copy
                    Link("安装 " + engine.title + " CLI", destination: engine == .codex ? codexLink : agyLink)
                }
            }
            if copied == false {
                ScrollView {
                    Text(Setup.memberPrompt(for: engine)).font(.callout).textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                }.frame(height: 33)
            }
        }
    }
}

struct WeChatMembersPanel: View {
    @ObservedObject var m: Model
    @State private var editingID: UUID?
    private var canPair: Bool { m.wx.bound && !m.weChatPairing && !m.isBindingWeChat }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 10) {
                Label("微信成员", systemImage: "person.2.fill").font(.headline)
                if !m.members.isEmpty {
                    Text(m.memberOnlineCount).font(.callout.monospacedDigit()).foregroundStyle(.secondary)
                }
                Spacer()
                Button {
                    guard canPair else { return }
                    m.memberSetup = MemberSetup()
                } label: {
                    Label("添加成员", systemImage: "person.badge.plus")
                }.buttonStyle(.borderedProminent).disabled(!canPair || editingID != nil)
            }.padding(.horizontal, 3)
            if !m.wx.bound {
                Text("绑定主账号后可以继续添加成员。").font(.callout).foregroundStyle(.secondary)
            } else if m.members.isEmpty {
                Text("成员用自己的微信扫码，可以单独选择智能体。每人默认使用专属工作区，共用这台 Mac 上所选智能体的登录和额度。")
                    .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            if !m.memberIssue.isEmpty {
                Text(m.memberIssue).font(.callout).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
            }
            ForEach(m.members, id: \.memberID) { member in
                MemberRow(m: m, member: member, editingID: $editingID).id(member.memberID)
            }
        }
        .sheet(item: $m.memberSetup) { setup in
            AddMemberSheet(m: m, setup: setup)
        }
    }
}

struct MemberSettings: View {
    @ObservedObject var m: Model
    @ObservedObject var member: WeChatModel
    @State private var editingID: UUID?
    var body: some View {
        ScrollView {
            MemberRow(m: m, member: member, editingID: $editingID, showAccess: true)
                .padding(.horizontal, 24).padding(.vertical, 18)
        }
    }
}

private struct MemberRow: View {
    @ObservedObject var m: Model
    @ObservedObject var member: WeChatModel
    @Binding var editingID: UUID?
    @State private var draft = ""
    @State var showAccess = false
    @FocusState private var editing: Bool

    private var renaming: Bool { editingID != nil && editingID == member.memberID }
    private var workspaceName: String {
        member.memberWorkspace?.name ?? WeChatMembers.defaultWorkspaceName(member.memberName)
    }
    private var canSave: Bool {
        let value = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        return !pairingLocked && !value.isEmpty && value != workspaceName
    }

    private func saveName() {
        guard canSave, m.renameMemberWorkspace(member, name: draft) else { return }
        editingID = nil
    }

    private var renameForm: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 10) {
                Text("工作区名称").font(.callout.weight(.medium))
                TextField("工作区名称", text: $draft).textFieldStyle(.roundedBorder)
                    .focused($editing).onSubmit(saveName).onAppear { editing = true }
                Button("取消") { editingID = nil }.keyboardShortcut(.cancelAction)
                Button("保存", action: saveName).buttonStyle(.borderedProminent).disabled(!canSave)
            }.controlSize(.large)
            Text("仅修改显示名称，目录路径和对话历史保持不变。")
                .font(.callout).foregroundStyle(.secondary)
        }
    }

    private var busy: Bool { member.busy || m.isSelecting(.wechat, member: member) }
    private var pairingLocked: Bool {
        member.locked || busy || m.weChatPairing || m.isBindingWeChat
    }
    private var permissionTitle: String {
        if member.profile?.matchesPrimary(m.wx.profile) == true { return "主账号权限 · 私人助理" }
        return member.ownerAccess ? "主账号权限" : member.sharing ? "全部工作区" : "仅专属工作区"
    }

    private var permissionButton: some View {
        Button {
            showAccess.toggle()
        } label: {
            HStack(spacing: 5) {
                Image(systemName: member.ownerAccess ? "exclamationmark.shield" : member.sharing ? "folder" : "lock.shield")
                Text(permissionTitle)
                Image(systemName: showAccess ? "chevron.up" : "chevron.down").font(.caption.bold())
            }
            .font(.callout.weight(.medium)).foregroundColor(member.ownerAccess ? .orange : .weChatStatus)
            .padding(.horizontal, 10).padding(.vertical, 5)
            .background((member.ownerAccess ? Color.orange : teal).opacity(0.09), in: Capsule())
        }
        .buttonStyle(.plain).fixedSize()
        .help("管理" + member.memberName + "的工作区权限")
        .accessibilityLabel(member.memberName + "的权限")
        .accessibilityValue(permissionTitle + (showAccess ? "，已展开" : "，已收起"))
    }

    private func changeAccess(sharing: Bool, ownerAccess: Bool) {
        let name = "「" + member.memberName + "」"
        if ownerAccess {
            guard confirm("授予" + name + "主账号权限？",
                          "这会同时开放主账号现有和今后添加的全部工作区。成员可通过所选智能体执行命令、修改或删除文件，还可能访问工作区外的本机文件。切换智能体后仍保留此权限。仅向完全信任的人开放。",
                          "授予主账号权限") else { return }
        } else if sharing && !member.sharing {
            guard confirm("向" + name + "开放全部工作区？",
                          "包括主账号现有和今后添加的工作区。成员可在微信里切换项目，查看、修改或删除所选目录中的文件。会话仍彼此独立。",
                          "开放全部工作区") else { return }
        } else if member.busy {
            guard confirm("收回" + name + "的权限？",
                          "将中断这位成员当前的任务，已完成的操作不会撤销。",
                          "中断并收回") else { return }
        }
        _ = m.setMemberAccess(member, sharing: sharing, ownerAccess: ownerAccess)
    }

    private var personalHelp: String {
        if !member.ownerAccess { return "仅限本人使用的微信，需先在上方单独授予主账号权限。" }
        if member.profile?.personalCodexEligible != true { return "此成员称呼与主微信冲突，无法开启私人助理。" }
        if member.profile?.usesAssistant == true && member.profile?.matchesPrimary(m.wx.profile) != true {
            return "主微信绑定或智能体已变化。请关闭此开关，确认主微信正在使用 Codex 后重新开启。"
        }
        if !m.primaryCodexAssistant { return "请让主微信使用 Codex，并保持主微信服务开启。" }
        if member.profile?.usesAssistant == true {
            return "在任一微信发送 /分工 查看分配。可直接说「以后把某个项目交给\(member.memberName)负责」。"
        }
        return "开启后可与主微信分管项目和会话。分工只决定跟进范围，文件权限保持不变。"
    }

    private var access: some View {
        VStack(alignment: .leading, spacing: 10) {
            Divider()
            HStack(spacing: 18) {
                Toggle("开放其他工作区", isOn: Binding(get: { member.sharing }, set: { enabled in
                    changeAccess(sharing: enabled, ownerAccess: false)
                }))
                .disabled((busy || member.locked) && !member.sharing)
                .help("开启后自动共享现在和今后添加的工作区。关闭时同时收回主账号权限。")
                Divider().frame(height: 15)
                Toggle("与主账号相同权限", isOn: Binding(get: { member.ownerAccess }, set: { enabled in
                    changeAccess(sharing: true, ownerAccess: enabled)
                }))
                .disabled((busy || member.locked) && !member.ownerAccess)
                .help("同时开放其他工作区，允许使用完整智能体，可能访问工作区以外的本机文件。")
            }.toggleStyle(.switch).controlSize(.small)
            Text(member.ownerAccess ? "此成员可能访问工作区外的文件。关闭共享也会收回主账号权限。" :
                 member.sharing ? "共享主账号现有和今后添加的工作区。成员只能在当前所选目录里处理文件。" :
                 "开启共享后，成员可切换到主账号现有和今后添加的工作区。")
                .font(.callout).foregroundColor(member.ownerAccess ? .orange : .secondary)
                .fixedSize(horizontal: false, vertical: true)
            Text("更改权限会回到专属工作区，并开启新会话。").font(.callout).foregroundStyle(.secondary)
            if member.actual == .codex {
                Divider()
                Toggle("这是我本人的微信 · 私人助理", isOn: Binding(
                    get: { member.profile?.usesAssistant == true },
                    set: { m.choosePersonalCodex($0, for: member) }
                ))
                .toggleStyle(.switch).controlSize(.small)
                .disabled(!m.canChangePersonalCodex(member))
                .accessibilityIdentifier("wechat.member.personalCodex")
                Text(personalHelp)
                    .font(.callout).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                if member.profile?.usesAssistant == true && member.profile?.matchesPrimary(m.wx.profile) == true {
                    AssistantControls(m:m, channel:.wechat, member:member)
                }
            }
        }
        .disabled(member.changing || m.weChatPairing || m.isBindingWeChat)
    }

    private func pair() {
        guard !pairingLocked else { return }
        member.check(.pair, projects: m.projects)
    }

    private var actions: some View {
        Menu {
            if let project = member.memberWorkspace {
                Button { browse(URL(fileURLWithPath: project.cwd)) } label: {
                    Label("在访达中显示专属目录", systemImage: "folder")
                }.disabled(!fm.fileExists(atPath: project.cwd))
            }
            Button {
                draft = workspaceName
                editingID = member.memberID
            } label: { Label("修改工作区名称", systemImage: "pencil") }
                .disabled(editingID != nil || pairingLocked)
            if member.bound && !member.expired {
                if member.enabled {
                    Button { member.check(.restore, projects: m.projects) } label: {
                        Label("重新连接", systemImage: "arrow.clockwise")
                    }.disabled(pairingLocked)
                }
                Button(action: pair) { Label("重新扫码", systemImage: "qrcode") }.disabled(pairingLocked)
            }
            Divider()
            Button(role: .destructive) { m.removeMember(member) } label: {
                Label("移除成员", systemImage: "person.badge.minus")
            }.disabled(pairingLocked || renaming)
        } label: {
            Image(systemName: "ellipsis.circle").font(.title3)
        }.menuStyle(.borderlessButton).menuIndicator(.hidden).frame(width: 26)
            .help("管理成员").accessibilityLabel("管理成员 " + member.memberName)
    }

    var body: some View {
        Panel {
            VStack(alignment: .leading, spacing: 12) {
                HStack(spacing: 12) {
                    WeChatIdentity(account: member)
                    Spacer(minLength: 3)
                    if member.bound { permissionButton }
                    if member.bound && !member.expired {
                        ServiceButton(m: m, channel: .wechat, member: member)
                    } else {
                        Button(action: pair) {
                            Label(member.expired ? "重新扫码" : "扫码绑定", systemImage: "qrcode")
                        }.disabled(pairingLocked)
                    }
                    actions
                }
                if member.bound {
                    WeChatAccountLinks(m: m, account: member)
                    WeChatStorageToggle(m: m, account: member)
                }
                if renaming { renameForm }
                if !member.problem.isEmpty || !member.note.isEmpty {
                    Text(member.problem.isEmpty ? member.note : member.problem)
                        .foregroundColor(member.problem.isEmpty ? .secondary : .orange)
                        .font(.callout).fixedSize(horizontal: false, vertical: true)
                    if let engine = member.missingDependencies {
                        MemberDependencyHelp(engine: engine).id(engine)
                    }
                }
                if member.bound && showAccess { access }
            }.padding(.horizontal, 16).padding(.vertical, 14)
        }
        .sheet(isPresented: $member.showingQR) {
            WeChatLoginView(memberName: member.memberName, workspaceName: workspaceName, engine: member.actual,
                            sharing: member.sharing, ownerAccess: member.ownerAccess,
                            onSuccess: { m.bindWeChat(member, credential: $0) }, onCancel: { member.showingQR = false })
        }
    }
}
