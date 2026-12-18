import AppKit
import SwiftUI

// Use the same entry points in the primary card and each member row.
struct WeChatAccountLinks: View {
    @ObservedObject var m: Model
    @ObservedObject var account: WeChatModel

    private var workspace: String {
        if let current = m.currentProject(.wechat, member: account.memberID == nil ? nil : account) {
            return current.title
        }
        if let list = account.profile?.projects, list.count == 1 { return list[0].title }
        return account.online ? "正在读取" : "查看目录"
    }
    private func entry(_ section: ChannelSection, icon: String, value: String) -> some View {
        let name = account.memberID == nil ? "主账号" : account.memberName
        return Button {
            m.navigate(Channel.wechat.id, section: section, account: account)
        } label: {
            HStack(spacing: 8) {
                Image(systemName: icon).foregroundStyle(teal).frame(width: 18)
                Text(section.rawValue).fontWeight(.medium).fixedSize()
                Spacer(minLength: 4)
                Text(value).font(.callout.monospacedDigit()).foregroundStyle(.secondary)
                    .lineLimit(1).truncationMode(.middle)
                Image(systemName: "chevron.right").font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(.tertiary)
            }
            .padding(.horizontal, 13).frame(maxWidth: .infinity, minHeight: 42)
            .contentShape(Rectangle())
        }
        .buttonStyle(AccountLinkStyle())
        .help(name + " · " + section.rawValue + " · " + value)
        .accessibilityLabel(name + "的" + section.rawValue)
        .accessibilityValue(value)
    }
    var body: some View {
        HStack(spacing: 0) {
            entry(.workspace, icon: "folder", value: workspace)
            Divider().frame(height: 18)
            entry(.history, icon: "clock.arrow.circlepath", value: account.events.first?.hour ?? "暂无记录")
        }
        .background(Color.primary.opacity(0.038), in: RoundedRectangle(cornerRadius: 9))
        .disabled(!account.bound || account.changing || m.weChatPairing || m.isBindingWeChat)
    }
}

private struct AccountLinkStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        Highlight(label: configuration.label, pressed: configuration.isPressed)
    }
    private struct Highlight: View {
        let label: ButtonStyleConfiguration.Label
        let pressed: Bool
        @State private var hover = false
        var body: some View {
            label.background(Color.primary.opacity(pressed ? 0.09 : hover ? 0.045 : 0),
                             in: RoundedRectangle(cornerRadius: 9))
                .onHover { hover = $0 }
        }
    }
}

struct WeChatPane: View {
    @ObservedObject var m: Model
    @ObservedObject var wx: WeChatModel
    init(m: Model) { self.m=m; self.wx=m.wx }

    private var ready: Bool {
        guard let r = wx.report else { return false }
        return r.engine == wx.engine && r.nodeReady && r.ready
    }
    private var pairingLocked: Bool {
        wx.locked || wx.busy || m.weChatPairing || m.isBindingWeChat || m.isSelecting(.wechat)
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
                    Mark(icon: "person.crop.circle.fill", tint: teal, size: 38)
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 7) {
                            Text(wx.bound ? "主账号" : "绑定主账号").font(.headline)
                            if wx.bound {
                                let tone: Color = !wx.problem.isEmpty ? .orange : wx.online ? teal : .secondary
                                Dot(color: tone)
                                Text(wx.label).font(.callout).foregroundColor(tone)
                            }
                        }
                        if let p = wx.profile {
                            Text("尾号 " + p.ownerLabel + "  ·  " + wx.actual.title)
                                .foregroundStyle(.secondary).font(.callout)
                        } else {
                            Text("环境就绪后，用自己的微信扫码，在这台 Mac 上确认绑定。")
                                .foregroundStyle(.secondary).font(.callout)
                        }
                    }
                    Spacer(minLength: 0)
                    if wx.busy || (wx.bound && !wx.expired) {
                        ServiceButton(m: m, channel: .wechat)
                    } else {
                        let scan = Button { wx.check(.pair, projects: m.projects) } label: {
                            Label(wx.expired ? "重新扫码" : "扫码绑定微信", systemImage: "qrcode")
                        }.disabled(pairingLocked)
                        if ready || wx.expired { scan.buttonStyle(.borderedProminent) }
                        else { scan.buttonStyle(.bordered) }
                    }
                    if wx.bound { management }
                }
                if wx.bound { WeChatAccountLinks(m: m, account: wx) }
                if wx.locked || !wx.problem.isEmpty || !wx.note.isEmpty {
                    HStack(spacing: 10) {
                        if wx.locked { ProgressView().controlSize(.small) }
                        Text(wx.locked ? "正在检查微信连接和本机环境…" : wx.problem.isEmpty ? wx.note : wx.problem)
                            .foregroundColor(wx.problem.isEmpty ? .secondary : .orange)
                            .fixedSize(horizontal: false, vertical: true)
                        Spacer()
                        if wx.bound && wx.enabled && !wx.problem.isEmpty && !wx.expired {
                            Button("重新连接") { wx.check(.restore, projects: m.projects) }
                                .disabled(pairingLocked)
                        }
                    }.font(.callout)
                }
            }.padding(17)
        }
    }
    private var usage: some View {
        Panel {
            VStack(alignment: .leading, spacing: 12) {
                HStack(spacing: 10) {
                    Label(wx.bound ? "在微信里使用" : "连接自己的微信", systemImage: "bubble.left")
                        .font(.headline).foregroundStyle(.primary)
                    Spacer(minLength: 0)
                    Link(destination: wx.engine == .codex ? codexLink : agyLink) {
                        HStack(spacing: 5) {
                            Text("安装 " + wx.engine.title + " CLI")
                            Image(systemName: "arrow.up.right").font(.caption.weight(.semibold))
                        }
                    }.foregroundStyle(Color.accentColor)
                }
                if !ready {
                    tip("终端登录", wx.engine == .codex ? "codex login" : "agy login")
                }
                tip("开始使用", wx.bound ? "发送 /状态 检查连接，发送 /会话 选择当前工作区的历史对话。" :
                    "手机微信需支持 ClawBot 插件。扫码授权后，回到这台 Mac 核对账号。")
                tip(wx.engine.title, wx.engine.connectionHint + (wx.engine == .antigravity ?
                    "微信默认优先使用 Auto，可直接修改文件和执行安全命令。空闲时发送 /自动审批 关闭 可切回默认审批。" : ""))
                tip("确认操作", Channel.wechat.approvalHint)
            }.foregroundStyle(.secondary).font(.callout).padding(17)
        }
    }
    private func tip(_ title: String, _ value: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text(title).fontWeight(.medium).foregroundStyle(.primary).frame(width: 76, alignment: .leading)
            Text(value).lineSpacing(2).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    if wx.bound { connection }
                    if wx.bound || !m.members.isEmpty || !m.memberIssue.isEmpty { WeChatMembersPanel(m: m) }
                    SetupCard(m: m, channel: .wechat)
                        .disabled(m.weChatPairing || m.isBindingWeChat || m.isSelecting(.wechat))
                    if !wx.bound { connection }
                    usage
                }.padding(24)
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
