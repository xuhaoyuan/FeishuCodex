import AppKit
import SwiftUI

struct WeChatPane: View {
    @ObservedObject var m:Model
    @ObservedObject var wx:WeChatModel
    init(m:Model){self.m=m;self.wx=m.wx}
    var statusText:String {
        if wx.expired {return "请使用本人微信重新扫码"}
        if wx.bound {return "尾号 "+(wx.profile?.ownerLabel ?? "")+"  ·  "+wx.actual.title+"  ·  "+wx.workspace}
        return "环境就绪后，用手机微信扫一扫，在这台 Mac 上确认账号。"
    }
    private var ready: Bool {
        guard let r = wx.report else { return false }
        return r.engine == wx.engine && r.nodeReady && r.ready
    }
    private var connection: some View {
        Panel {
            HStack(spacing: 13) {
                Mark(icon: Channel.wechat.symbol, tint: Channel.wechat.tint, size: 38)
                VStack(alignment: .leading, spacing: 5) {
                    HStack(spacing: 6) {
                        if wx.bound {
                            Dot(color: wx.online ? teal : wx.expired ? .orange : .secondary)
                        }
                        Text(wx.bound ? "主账号 · "+wx.label : "绑定主账号").font(.headline)
                    }
                    Text(statusText).foregroundStyle(.secondary).font(.callout).lineLimit(2)
                }
                Spacer()
                if wx.busy || (wx.bound && !wx.expired) {
                    ServiceButton(m: m, channel: .wechat)
                } else {
                    let scan = Button {
                        wx.check(.pair, projects: m.projects)
                    } label: {
                        Label(wx.expired ? "重新扫码" : "扫码绑定微信", systemImage: "qrcode")
                    }.disabled(wx.locked || m.weChatPairing || m.isBindingWeChat)
                    if ready || wx.expired { scan.buttonStyle(.borderedProminent) }
                    else { scan.buttonStyle(.bordered) }
                }
            }.controlSize(.large).padding(17)
        }
    }
    var body: some View {
        ScrollView {
            VStack(alignment:.leading,spacing:16) {
                if wx.bound { connection }
                if wx.bound || !m.members.isEmpty || !m.memberIssue.isEmpty { WeChatMembersPanel(m: m) }
                SetupCard(m: m, channel: .wechat).disabled(m.weChatPairing || m.isBindingWeChat)
                if !wx.bound { connection }
                if wx.locked || !wx.problem.isEmpty || !wx.note.isEmpty {
                    HStack(spacing:10){
                        if wx.locked {ProgressView().controlSize(.small)}
                        Text(wx.locked ? "正在检查微信连接和本机环境…" : wx.problem.isEmpty ? wx.note:wx.problem)
                            .foregroundColor(wx.problem.isEmpty ? .secondary:.orange)
                        Spacer()
                        if wx.bound && wx.enabled && !wx.problem.isEmpty && !wx.expired {
                            Button("重新连接"){wx.check(.restore,projects:m.projects)}.disabled(wx.busy || wx.locked)
                        }
                    }.font(.callout)
                }
                Panel{
                    VStack(alignment:.leading,spacing:8){
                        Label(wx.bound ? "在微信里使用":"连接自己的微信",systemImage:"bubble.left")
                            .font(.headline).foregroundStyle(.primary)
                        Text(wx.bound ? "向微信机器人发送 /状态 检查连接。" :
                            "手机微信需支持 ClawBot 插件。扫码授权后，回到这台 Mac 核对账号。")
                        Text(wx.engine.connectionHint)
                        if wx.engine == .antigravity {
                            Text("微信默认优先使用 Auto。CLI 可直接修改文件、执行安全命令，需要你确认时会发来审批消息。空闲时在微信私聊发送 /自动审批 关闭 可切回默认审批。")
                                .textSelection(.enabled)
                        }
                        Text(Channel.wechat.approvalHint)
                        Text("主账号和飞书共用工作区清单，各自续聊。发送 /会话 可选择同一项目的历史。家人可在「微信成员」中单独扫码绑定。")
                        if !ready {
                            Text("需要登录时，在终端运行 "+(wx.engine == .codex ? "codex login":"agy login")+"。")
                                .textSelection(.enabled)
                        }
                    }.foregroundStyle(.secondary).font(.callout).fixedSize(horizontal:false,vertical:true)
                     .frame(maxWidth:.infinity,alignment:.leading).padding(17)
                }
                HStack {
                    Link("安装 "+wx.engine.title+" CLI",destination:wx.engine == .codex ? codexLink:agyLink)
                    Spacer()
                    if let p=wx.profile {Button("查看微信记录"){NSWorkspace.shared.open(p.log)}.disabled(!fm.fileExists(atPath:p.log.path))}
                }.font(.callout)
                if wx.bound {
                    Divider()
                    HStack {
                        Text("管理主账号").font(.headline)
                        Spacer()
                        if !wx.expired {
                            Button("重新扫码"){
                                if confirm("重新绑定微信？","请使用本人的微信扫码。绑定成功后会重新开始微信会话，原来的飞书连接不变。","继续"){
                                    wx.check(.pair,projects:m.projects)
                                }
                            }
                        }
                        Button("断开绑定"){wx.unlink()}
                    }.disabled(wx.locked || wx.busy || m.weChatPairing || m.isBindingWeChat)
                }
            }.padding(24)
        }.sheet(isPresented:$wx.showingQR) {
            WeChatLoginView(onSuccess:{value in m.bindWeChat(wx,credential:value)},onCancel:{wx.showingQR=false})
        }
    }
}
