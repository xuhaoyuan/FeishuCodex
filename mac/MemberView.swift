import AppKit
import SwiftUI

extension Model {
    var memberPresence: String {
        let online = members.filter { $0.online }.count
        return "成员 \(online)/\(members.count) 在线"
    }
}

struct WeChatMembersPanel: View {
    private enum Field { case member, workspace }
    @ObservedObject var m: Model
    @State private var adding = false
    @State private var name = ""
    @State private var workspaceName = ""
    @State private var editingID: UUID?
    @FocusState private var editing: Field?

    private var canPair: Bool { m.wx.bound && !m.weChatPairing && !m.isBindingWeChat }
    private var cleanName: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var suggestedName: String {
        WeChatMembers.defaultWorkspaceName(cleanName.isEmpty ? "小雨" : cleanName)
    }

    private func closeForm() {
        adding = false
        name = ""
        workspaceName = ""
    }

    private func add() {
        guard canPair, !cleanName.isEmpty,
              let member = m.addMember(name: cleanName, workspaceName: workspaceName) else { return }
        closeForm()
        member.check(.pair, projects: m.projects)
    }

    private var addForm: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 14) {
                VStack(alignment: .leading, spacing: 5) {
                    Text("成员称呼").font(.callout.weight(.medium))
                    TextField("例如小雨", text: $name)
                        .accessibilityLabel("成员称呼").focused($editing, equals: .member)
                        .onAppear { editing = .member }.onSubmit { editing = .workspace }
                }.frame(minWidth: 0, maxWidth: .infinity)
                VStack(alignment: .leading, spacing: 5) {
                    Text("工作区名称").font(.callout.weight(.medium))
                    TextField("工作区名称", text: $workspaceName, prompt: Text(suggestedName))
                        .accessibilityLabel("工作区名称").focused($editing, equals: .workspace).onSubmit(add)
                }.frame(minWidth: 0, maxWidth: .infinity)
            }.textFieldStyle(.roundedBorder)
            HStack(spacing: 10) {
                Text("工作区名称留空时按称呼生成，也可填写「家庭相册」。")
                    .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
                Button("取消", action: closeForm).keyboardShortcut(.cancelAction)
                Button(action: add) {
                    Label("生成二维码", systemImage: "qrcode")
                }.buttonStyle(.borderedProminent).disabled(!canPair || cleanName.isEmpty)
            }
        }.controlSize(.large)
    }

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
                    if !adding {
                        Button {
                            adding = true
                        } label: {
                            Label("添加成员", systemImage: "person.badge.plus")
                        }.controlSize(.large).buttonStyle(.borderedProminent).disabled(!canPair || editingID != nil)
                    }
                }
                if !m.wx.bound {
                    Text("绑定主账号后可以继续添加成员。").font(.callout).foregroundStyle(.secondary)
                } else if adding {
                    addForm
                }
                if !m.memberIssue.isEmpty {
                    Text(m.memberIssue).font(.callout).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
                }
                ForEach(m.members, id: \.memberID) { member in
                    Divider()
                    MemberRow(m: m, member: member, editingID: $editingID, adding: adding)
                }
            }.padding(17)
        }
    }
}

private struct MemberRow: View {
    @ObservedObject var m: Model
    @ObservedObject var member: WeChatModel
    @Binding var editingID: UUID?
    let adding: Bool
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

    private var pairingLocked: Bool {
        member.locked || member.busy || m.weChatPairing || m.isBindingWeChat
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
            .disabled(member.busy && !member.sharing)
            .help("开启后自动共享现在和今后添加的工作区。关闭时同时收回主账号权限。")
            Divider().frame(height: 15)
            Toggle("与主账号相同权限", isOn: Binding(get: { member.ownerAccess }, set: { enabled in
                changeAccess(sharing: true, ownerAccess: enabled)
            }))
            .disabled(member.busy && !member.ownerAccess)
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
            Button("修改工作区名称") {
                draft = workspaceName
                editingID = member.memberID
            }.disabled(adding || editingID != nil || pairingLocked)
            if member.bound && !member.expired {
                if member.enabled {
                    Button("重新连接") { member.check(.restore, projects: m.projects) }.disabled(pairingLocked)
                }
                Button("重新扫码", action: pair).disabled(pairingLocked)
            }
            if let profile = member.profile {
                Button("查看成员记录") { NSWorkspace.shared.open(profile.log) }
                    .disabled(!fm.fileExists(atPath: profile.log.path))
            }
            Divider()
            Button("移除成员", role: .destructive) { m.removeMember(member) }.disabled(pairingLocked || renaming)
        } label: {
            Image(systemName: "ellipsis.circle").font(.title3)
        }.menuStyle(.borderlessButton).menuIndicator(.hidden).frame(width: 26)
            .help("管理成员").accessibilityLabel("管理成员 " + member.memberName)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 11) {
                Dot(color: color)
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 8) {
                        Text(member.memberName).font(.headline).lineLimit(1).help(member.memberName)
                        Text(member.checking ? "正在检查 Codex…" : member.label)
                            .font(.callout).foregroundColor(color).fixedSize()
                    }
                    HStack(spacing: 8) {
                        if let profile = member.profile {
                            Text("尾号 " + profile.ownerLabel + "  ·  Codex").fixedSize()
                        }
                        Label(workspaceName, systemImage: "folder")
                            .truncationMode(.middle).help("专属工作区 · " + workspaceName)
                        if member.online && member.workspace != workspaceName {
                            Text("当前 · " + member.workspace).truncationMode(.middle).help(member.workspace)
                        }
                    }.foregroundStyle(.secondary).font(.callout).lineLimit(1)
                }
                Spacer(minLength: 3)
                if let project = member.memberWorkspace, fm.fileExists(atPath: project.cwd) {
                    Button { browse(URL(fileURLWithPath: project.cwd)) } label: {
                        Label("专属目录", systemImage: "folder")
                    }.buttonStyle(.link).help("在访达中显示 " + project.display)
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
            if member.bound { access }
        }
        .sheet(isPresented: $member.showingQR) {
            WeChatLoginView(memberName: member.memberName, workspaceName: workspaceName,
                            sharing: member.sharing, ownerAccess: member.ownerAccess,
                            onSuccess: { m.bindWeChat(member, credential: $0) }, onCancel: { member.showingQR = false })
        }
    }
}
