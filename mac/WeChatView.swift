import AppKit
import SwiftUI

struct WeChatPane: View {
    @ObservedObject var m:Model
    @State private var showPrompt=false
    @ObservedObject var wx:WeChatModel
    init(m:Model){self.m=m;self.wx=m.wx}
    var statusText:String {
        if wx.expired {return "请使用本人微信重新扫码"}
        if wx.bound {return "账号尾号 "+(wx.profile?.ownerLabel ?? "")+"  ·  "+wx.actual.title+"  ·  "+wx.workspace}
        return "用手机微信扫一扫授权此 Mac。仅处理绑定微信本人的私聊。"
    }
    var body: some View {
        ScrollView {
            VStack(alignment:.leading,spacing:16) {
                VStack(spacing:14){
                    HStack(spacing:13) {
                        Mark(icon:"bubble.left.and.bubble.right.fill",tint:.green,size:43)
                        VStack(alignment:.leading,spacing:5){
                            HStack(spacing:6){
                                Dot(color:wx.online ? teal:wx.expired ? .orange:.secondary)
                                Text(wx.label).font(.headline)
                            }
                            Text(statusText).foregroundStyle(.secondary).font(.callout).lineLimit(2)
                        }
                        Spacer()
                        Group {
                            if wx.busy || (wx.bound && !wx.expired) {
                                ServiceButton(m:m,channel:.wechat)
                            } else {
                                Button {wx.check(.pair,projects:m.projects)} label: {
                                    Label(wx.expired ? "重新扫码":"扫码绑定微信",systemImage:"qrcode")
                                }.buttonStyle(.borderedProminent).disabled(wx.locked)
                            }
                        }.controlSize(.large)
                    }
                    Divider()
                    HStack {
                        Text("智能体").font(.headline)
                        Picker("微信智能体",selection:Binding(get:{wx.engine},set:{choice in
                            guard choice != wx.engine else{return}
                            wx.engine=choice;wx.copied=false;wx.report=nil
                            wx.check(projects:m.projects)
                        })) {
                            ForEach(Engine.allCases) {engine in Text(engine.title).tag(engine)}
                        }.labelsHidden().pickerStyle(.segmented).frame(width:236)
                        Spacer()
                        if wx.dirty {Text("尚未应用").foregroundColor(.secondary)}
                        if wx.report?.engine==wx.engine && wx.report?.ready==true {
                            Label("已登录",systemImage:"checkmark.circle.fill").foregroundStyle(teal)
                        }
                        if wx.bound && !wx.expired && wx.dirty {
                            Button("应用更改"){wx.check(.apply,projects:m.projects)}.buttonStyle(.borderedProminent)
                        }
                    }.disabled(wx.locked || wx.busy)
                }.padding(18)
                 .background(LinearGradient(colors:[Color.green.opacity(0.11),Color.teal.opacity(0.04)],startPoint:.topLeading,endPoint:.bottomTrailing),in:RoundedRectangle(cornerRadius:15))
                 .overlay(RoundedRectangle(cornerRadius:15).strokeBorder(Color.green.opacity(0.22)))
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
                        Text(Channel.wechat.approvalHint)
                        Text("仅支持文字私聊。微信和飞书共用工作区清单，各自续聊。发送 /会话 可选择同一项目的历史。")
                        if wx.report?.engine != wx.engine || wx.report?.ready != true {
                            Text("需要登录时，在终端运行 "+(wx.engine == .codex ? "codex login":"agy login")+"。")
                                .textSelection(.enabled)
                        }
                    }.foregroundStyle(.secondary).font(.callout).fixedSize(horizontal:false,vertical:true)
                     .frame(maxWidth:.infinity,alignment:.leading).padding(17)
                }
                HStack {
                    Button {
                        let board=NSPasteboard.general
                        board.clearContents()
                        wx.copied=board.setString(Setup.wechatPrompt(for:wx.engine),forType:.string)
                    } label: {Label(wx.copied ? "已复制微信配置指令":"复制微信配置指令",systemImage:"doc.on.doc")}
                    Button(showPrompt ? "收起指令":"查看指令"){showPrompt.toggle()}.buttonStyle(.link)
                    Spacer()
                    if let p=wx.profile {Button("查看微信记录"){NSWorkspace.shared.open(p.log)}.disabled(!fm.fileExists(atPath:p.log.path))}
                    Link("安装 "+wx.engine.title,destination:wx.engine == .codex ? codexLink:agyLink)
                }.font(.callout)
                if showPrompt {Text(Setup.wechatPrompt(for:wx.engine)).font(.callout).textSelection(.enabled)}
                if wx.bound {
                    Divider()
                    HStack {
                        Text("管理绑定").font(.headline)
                        Spacer()
                        if !wx.expired {
                            Button("重新扫码"){
                                if confirm("重新绑定微信？","请使用本人的微信扫码。绑定成功后会重新开始微信会话，原来的飞书连接不变。","继续"){
                                    wx.check(.pair,projects:m.projects)
                                }
                            }
                        }
                        Button("断开绑定"){wx.unlink()}
                    }.disabled(wx.locked || wx.busy)
                }
            }.padding(24)
        }.sheet(isPresented:$wx.showingQR) {
            WeChatLoginView(onSuccess:{value in wx.bind(value,projects:m.projects)},onCancel:{wx.showingQR=false})
        }
    }
}
