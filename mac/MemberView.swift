import AppKit
import SwiftUI

extension Model {
    var memberPresence: String {
        let online = members.filter { $0.online }.count
        return "成员 \(online)/\(members.count) 在线"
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

    private var form: some View {
        VStack(alignment: .leading, spacing: 18) {
            HStack(spacing: 13) {
                Mark(icon: "person.badge.plus", tint: teal, size: 42)
                VStack(alignment: .leading, spacing: 4) {
                    Text("添加微信成员").font(.title2.bold())
                    Text("填写成员信息，再请本人用微信扫码。")
                        .font(.callout).foregroundStyle(.secondary)
                }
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
            Label("默认只开放专属工作区。成员的会话和审批独立，共用这台 Mac 的 Codex 登录和额度。",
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
                    .disabled(setup.cleanName.isEmpty || !m.wx.bound || m.isBindingWeChat)
            }
        }
        .textFieldStyle(.roundedBorder).controlSize(.large)
        .padding(24).onAppear { editing = .member }
    }
}

@MainActor private struct MemberPairingStep: View {
    @ObservedObject var m: Model
    @ObservedObject var setup: MemberSetup
    @ObservedObject var account: WeChatModel

    var body: some View {
        if account.showingQR {
            WeChatLoginView(memberName: account.memberName, workspaceName: account.memberWorkspace?.name,
                            onSuccess: { m.bindWeChat(account, credential: $0) },
                            onCancel: { setup.cancel(in: m) }, onBack: { setup.back() })
        } else {
            let saving = account.binding || account.changing || account.bound
            let failed = !saving && !account.checking && !account.issue.isEmpty
            VStack(spacing: 16) {
                Text("为「" + account.memberName + "」绑定微信").font(.title2.bold()).lineLimit(2)
                if let project = account.memberWorkspace {
                    Label(project.name, systemImage: "folder")
                        .font(.headline).foregroundStyle(.secondary).lineLimit(2)
                }
                VStack(spacing: 14) {
                    if failed {
                        Image(systemName: "exclamationmark.circle").font(.largeTitle).foregroundStyle(.orange)
                        Text(account.issue).font(.headline).fixedSize(horizontal: false, vertical: true)
                    } else {
                        ProgressView(saving ? "正在核对微信账号并保存绑定…" : "正在检查 Node.js 和 Codex 登录状态…")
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

struct WeChatMembersPanel: View {
    @ObservedObject var m: Model
    @State private var editingID: UUID?
    private var canPair: Bool { m.wx.bound && !m.weChatPairing && !m.isBindingWeChat }

    var body: some View {
        Panel {
            VStack(alignment: .leading, spacing: 13) {
                HStack(spacing: 13) {
                    Mark(icon: "person.2.fill", tint: teal, size: 38)
                    VStack(alignment: .leading, spacing: 5) {
                        HStack(spacing: 9) {
                            Text("微信成员").font(.headline)
                            if !m.members.isEmpty {
                                Text(m.memberPresence).font(.callout.monospacedDigit()).foregroundStyle(.secondary)
                            }
                        }
                        Text("每人用自己的微信扫码，默认使用专属工作区和独立会话，共用这台 Mac 的 Codex 额度。")
                            .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    }
                    Spacer(minLength: 4)
                    Button {
                        guard canPair else { return }
                        m.memberSetup = MemberSetup()
                    } label: {
                        Label("添加成员", systemImage: "person.badge.plus")
                    }.controlSize(.large).buttonStyle(.borderedProminent).disabled(!canPair || editingID != nil)
                }
                if !m.wx.bound {
                    Text("绑定主账号后可以继续添加成员。").font(.callout).foregroundStyle(.secondary)
                }
                if !m.memberIssue.isEmpty {
                    Text(m.memberIssue).font(.callout).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
                }
                ForEach(m.members, id: \.memberID) { member in
                    Divider()
                    MemberRow(m: m, member: member, editingID: $editingID).id(member.memberID)
                }
            }.padding(17)
        }
        .sheet(item: $m.memberSetup) { setup in
            AddMemberSheet(m: m, setup: setup)
        }
    }
}

private struct MemberRow: View {
    @ObservedObject var m: Model
    @ObservedObject var member: WeChatModel
    @Binding var editingID: UUID?
    @State private var draft = ""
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
    private var color: Color {
        if !member.problem.isEmpty || member.health.activity == "approval" { return .orange }
        return member.online ? teal : .secondary
    }

    private func changeAccess(sharing: Bool, ownerAccess: Bool) {
        let name = "「" + member.memberName + "」"
        if ownerAccess {
            guard confirm("授予" + name + "主账号权限？",
                          "这会同时开放主账号现有和今后添加的全部工作区。成员可以让 Codex 执行命令、修改或删除文件，还可能访问工作区外的本机文件。仅向完全信任的人开放。",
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

    private var access: some View {
        HStack(spacing: 18) {
            Toggle("开放其他工作区", isOn: Binding(get: { member.sharing }, set: { enabled in
                changeAccess(sharing: enabled, ownerAccess: false)
            }))
            .disabled(busy && !member.sharing)
            .help("开启后自动共享现在和今后添加的工作区。关闭时同时收回主账号权限。")
            Divider().frame(height: 15)
            Toggle("与主账号相同权限", isOn: Binding(get: { member.ownerAccess }, set: { enabled in
                changeAccess(sharing: true, ownerAccess: enabled)
            }))
            .disabled(busy && !member.ownerAccess)
            .help("开启后自动开放其他工作区，允许成员以主账号的 Codex 权限执行任务。")
            Spacer(minLength: 0)
            Label(member.ownerAccess ? "主账号权限" : member.sharing ? "全部工作区" : "仅专属工作区",
                  systemImage: member.ownerAccess ? "exclamationmark.shield" : member.sharing ? "folder" : "lock.shield")
                .font(.callout).foregroundColor(member.ownerAccess ? .orange : .secondary)
        }
        .toggleStyle(.switch).controlSize(.small)
        .padding(.horizontal, 13).padding(.vertical, 9)
        .background((member.ownerAccess ? Color.orange : teal).opacity(0.07), in: RoundedRectangle(cornerRadius: 9))
        .disabled(member.changing || m.weChatPairing || m.isBindingWeChat)
    }

    private func pair() {
        guard !pairingLocked else { return }
        member.check(.pair, projects: m.projects)
    }

    private var actions: some View {
        Menu {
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
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 12) {
                Mark(icon: "person.fill", tint: teal, size: 38)
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 7) {
                        Text(member.memberName).font(.headline).lineLimit(1).help(member.memberName)
                        Dot(color: color)
                        Text(member.checking ? "正在检查 Codex…" : member.label)
                            .font(.callout).foregroundColor(color).fixedSize()
                    }
                    if let profile = member.profile {
                        Text("尾号 " + profile.ownerLabel + "  ·  Codex")
                            .foregroundStyle(.secondary).font(.callout).lineLimit(1)
                    }
                }
                Spacer(minLength: 3)
                if let project = member.memberWorkspace {
                    Button { browse(URL(fileURLWithPath: project.cwd)) } label: {
                        Label("专属目录", systemImage: "folder")
                    }.buttonStyle(.link).disabled(!fm.fileExists(atPath: project.cwd))
                        .help("在访达中显示 " + project.display)
                }
                if member.bound && !member.expired {
                    ServiceButton(m: m, channel: .wechat, member: member)
                } else {
                    Button(action: pair) {
                        Label(member.expired ? "重新扫码" : "扫码绑定", systemImage: "qrcode")
                    }.disabled(pairingLocked)
                }
                actions
            }
            if renaming { renameForm }
            if !member.problem.isEmpty || !member.note.isEmpty {
                Text(member.problem.isEmpty ? member.note : member.problem)
                    .foregroundColor(member.problem.isEmpty ? .secondary : .orange)
                    .font(.callout).fixedSize(horizontal: false, vertical: true)
            }
            if member.bound {
                WeChatAccountLinks(m: m, account: member)
                access
            }
        }
        .sheet(isPresented: $member.showingQR) {
            WeChatLoginView(memberName: member.memberName, workspaceName: workspaceName,
                            sharing: member.sharing, ownerAccess: member.ownerAccess,
                            onSuccess: { m.bindWeChat(member, credential: $0) }, onCancel: { member.showingQR = false })
        }
    }
}
