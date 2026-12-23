import AppKit
import SwiftUI
let ink=Color(red:0.17,green:0.38,blue:0.88)
let teal=Color(red:0.02,green:0.66,blue:0.48)
extension Model{
    var tone:Color {
        if workerOnline { return health.activity=="approval" ? .orange : busy ? .blue : teal }
        if checking || changing {return .blue}
        return !problem.isEmpty ? .orange : .secondary
    }
    var person:String { report.name.isEmpty ? (config==nil ? "未绑定" : "本人") : report.name }
    var isLocked:Bool{checking || changing || !authState.isEmpty || agyAuthorizing}
    var engineStatus:String {
        if config == nil {return "待配置"}
        if changing {return "切换中"}
        if checking && !engineDirty {return "检测中"}
        return engineReady ? "已登录" : "待检查"
    }
}
struct Panel<Content:View>:View{
    @ViewBuilder var content:()->Content
    var body:some View{
        content().background(RoundedRectangle(cornerRadius:14,style:.continuous).fill(Color(nsColor:.controlBackgroundColor)))
            .overlay(RoundedRectangle(cornerRadius:14,style:.continuous).strokeBorder(Color.primary.opacity(0.085),lineWidth:0.8))
    }
}
struct Mark:View {
    var icon:String
    var tint:Color
    var size:CGFloat=32
    var body:some View{
        Image(systemName:icon).font(.system(size:size*0.48,weight:.medium)).foregroundColor(tint)
        .frame(width:size,height:size).background(tint.opacity(0.105),in:RoundedRectangle(cornerRadius:size*0.29,style:.continuous))
    }
}
struct Dot:View{
    var color:Color
    var body:some View {
        Circle().fill(color).frame(width:9,height:9).padding(4).background(Circle().fill(color.opacity(0.14)))
    }
}
// The popover and both connection panes use the same label and action.
enum ServiceAction:Equatable {
    case pause, start, interrupt, rejectAndStop, stopping, uploading

    init(enabled:Bool,busy:Bool,health:Health) {
        if !busy { self = enabled ? .pause : .start;return }
        switch health.activity {
        case "approval":self = .rejectAndStop
        case "stopping":self = .stopping
        case "uploading":self = .uploading
        default:self = .interrupt
        }
    }
    var symbol:String {
        switch self {
        case .pause:return "pause.fill"
        case .start:return "play.fill"
        case .interrupt,.rejectAndStop:return "stop.fill"
        case .stopping:return "hourglass"
        case .uploading:return "arrow.up.circle"
        }
    }
    func title(_ channel:Channel)->String {
        switch self {
        case .pause:return "暂停"+channel.title
        case .start:return "启动"+channel.title
        case .interrupt:return "中断任务"
        case .rejectAndStop:return "拒绝并中断"
        case .stopping:return "中断中"
        case .uploading:return "上传中"
        }
    }
}

struct ServiceButton:View {
    @ObservedObject var m:Model
    let channel:Channel
    var member:WeChatModel? = nil
    private var wechat:Bool {channel == .wechat}
    private var account:WeChatModel {member ?? m.wx}
    private var busy:Bool {wechat ? account.busy:m.busy}
    private var health:Health {wechat ? account.health:m.health}
    private var action:ServiceAction {
        ServiceAction(enabled:wechat ? account.enabled:m.enabled,busy:busy,health:health)
    }
    private var disabled:Bool {
        if busy {return !health.canInterrupt || (wechat && account.locked)}
        return (wechat ? account.locked || m.weChatPairing || m.isBindingWeChat:m.isLocked) || m.isSelecting(channel,member:member)
    }
    private func perform(_ requested:ServiceAction) {
        guard requested==action,!disabled else{return}
        switch requested {
        case .pause:if wechat {account.pause()}else{m.stop()}
        case .start:if wechat {account.check(.resume,projects:m.projects)}else{m.check(activate:true)}
        case .interrupt,.rejectAndStop:if wechat {account.interrupt()}else{m.interrupt()}
        case .stopping,.uploading:break
        }
    }
    private var title:String {
        guard wechat, !m.members.isEmpty else {return action.title(channel)}
        let accountLabel = member == nil ? "主账号" : ""
        switch action {
        case .pause: return "暂停"+accountLabel
        case .start: return "启动"+accountLabel
        default: return action.title(channel)
        }
    }
    var body:some View {
        let item=action
        let control=Button{perform(item)}label:{
            Label(title,systemImage:item.symbol).labelStyle(.titleAndIcon)
        }.disabled(disabled).fixedSize(horizontal:true,vertical:false)
            .help(member.map{title+" · "+$0.memberName} ?? title)
            .accessibilityIdentifier("service."+(member?.memberID?.uuidString ?? String(channel.id)))
        if item == .start {control.buttonStyle(.borderedProminent)}
        else {control.buttonStyle(.bordered)}
    }
}

struct WindowRoot:View {
    @ObservedObject var m:Model
    var channel:Channel? {Channel(rawValue:m.tab)}
    var body:some View{
        VStack(spacing:0) {
            if let c=channel {
                header(c)
                Divider()
                page(c).id(m.weChatRoute?.key)
                    .frame(maxWidth:.infinity,maxHeight:.infinity)
            }else if m.tab==Model.environmentPage {
                HStack(spacing:14) {
                    if m.environmentOrigin != .welcome {back}
                    Mark(icon:"checkmark.circle",tint:teal,size:34)
                    Text("检查使用环境").font(.system(size:17,weight:.semibold))
                    Spacer()
                    if m.environmentOrigin == .welcome {
                        Button("稍后设置") {m.finishEnvironment(addUser:false)}
                            .buttonStyle(.bordered).controlSize(.large)
                    }
                }.frame(minHeight:38).padding(.horizontal,24).padding(.top,6).padding(.bottom,16)
                Divider()
                EnvironmentSetupView(m:m,onFinish:{m.finishEnvironment(addUser:true)})
                    .frame(maxWidth:.infinity,maxHeight:.infinity)
            }else if m.tab==4 {
                header(nil)
                Divider()
                GlobalSettings(m:m)
            }else{Dashboard(m:m)}
        }.background(Color(nsColor:.windowBackgroundColor))
        .frame(minWidth:760,idealWidth:798,minHeight:555,idealHeight:577)
        .sheet(item:$m.helpPanel) { panel in
            switch panel {
            case .diagnosis: DiagnosisSheet()
            case .feedback: FeedbackSheet(m:m)
            case .unresolved(let summary): FeedbackSheet(diagnosis:summary)
            }
        }
    }
    private var accountPage:Bool {(channel == .feishu && m.detail != .connection) || (channel == .wechat && (m.detail != .connection || m.weChatRoute != nil))}

    @ViewBuilder private func page(_ c:Channel)->some View {
        if c == .wechat {
            if m.detail == .connection && m.weChatRoute == nil {
                WeChatPane(m:m)
            } else if let account=m.routedWeChatAccount {
                if m.detail == .connection {
                    MemberSettings(m:m,member:account)
                } else if m.detail == .workspace {
                    ProjectsPane(m:m,channel:c,member:account.memberID == nil ? nil:account)
                } else {
                    ChannelActivity(m:m,channel:c,member:account)
                }
            } else {
                VStack(spacing:12) {
                    Text("微信绑定已变化，请重新选择账号。").foregroundStyle(.secondary)
                    Button(m.weChatRoute?.fromUserList == true ? "返回首页":"返回微信设置"){m.backFromPage()}
                }
            }
        } else {
            switch m.detail {
            case .connection:
                if let config = m.config { FeishuAccountPane(m: m, config: config) }
                else { ConfigPane(m:m) }
            case .workspace:ProjectsPane(m:m,channel:c)
            case .history:ChannelActivity(m:m,channel:c)
            }
        }
    }
    @ViewBuilder private var accountHeading:some View {
        if channel == .feishu {
            Image(systemName:"chevron.right").font(.caption.bold()).foregroundStyle(.tertiary)
            Text("飞书机器人").font(.headline)
            Image(systemName:"chevron.right").font(.caption.bold()).foregroundStyle(.tertiary)
            Text(m.detail.rawValue).font(.headline).fixedSize()
        } else if let account=m.routedWeChatAccount {
            Image(systemName:"chevron.right").font(.caption.bold()).foregroundStyle(.tertiary)
            Text(account.memberID == nil ? "主账号":account.memberName)
                .font(.headline).lineLimit(1).truncationMode(.middle)
            Image(systemName:"chevron.right").font(.caption.bold()).foregroundStyle(.tertiary)
            Text(m.detail.rawValue).font(.headline).fixedSize()
        }
    }
    private func header(_ c:Channel?) -> some View {
        HStack(spacing:14) {
            back
            HStack(spacing:8) {
                Mark(icon:c?.symbol ?? "gearshape.fill",tint:c?.tint ?? .secondary,size:34)
                Text(c?.title ?? "全局设置").font(.system(size:17,weight:.semibold)).fixedSize()
                if accountPage {accountHeading}
            }
            Spacer()
            if accountPage, c == .feishu, let config = m.config {
                Text("应用尾号 " + config.appId.suffix(6) + "  ·  " + m.activeEngine.title)
                    .font(.callout).foregroundStyle(.secondary).fixedSize()
            } else if accountPage, let account=m.routedWeChatAccount, let p=account.profile {
                Text("尾号 "+p.ownerLabel+"  ·  "+account.actual.title)
                    .font(.callout).foregroundStyle(.secondary).fixedSize()
            } else if let c,!accountPage, m.awaitingEngine != c {
                Button {
                    if c == .wechat {m.wx.check(projects:m.projects)}else{m.check()}
                } label:{
                    Label(c == .wechat ? (!m.members.isEmpty ? "检查主账号环境":"检查微信环境"):"检查飞书连接",systemImage:"arrow.clockwise")
                }.buttonStyle(.bordered).controlSize(.large)
                    .disabled(c == .wechat ? m.wx.locked || m.wx.busy || m.weChatPairing || m.isBindingWeChat:m.isLocked || m.busy)
            }
        }
        .frame(minHeight:38)
        .padding(.horizontal,24).padding(.top,6).padding(.bottom,16)
    }
    private var back:some View {
        Button {m.backFromPage()} label:{
            Label("返回",systemImage:"chevron.backward")
                .labelStyle(.titleAndIcon).font(.system(size:14,weight:.medium))
                .frame(minWidth:48,minHeight:20)
        }.buttonStyle(.bordered).controlSize(.large)
            .keyboardShortcut("[",modifiers:.command).help(m.tab == Model.environmentPage && m.environmentOrigin == .settings ? "返回设置" : accountPage && m.detail != .connection ? "返回账号设置":"返回首页")
    }
}

struct Dashboard: View {
    @ObservedObject var m: Model
    private var online: Int { (m.workerOnline ? 1 : 0) + m.dashboardWeChat.filter(\.online).count }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 12) {
                Image(nsImage: NSApp.applicationIconImage).resizable().frame(width: 38, height: 38)
                Text("AgentLink").font(.system(size: 20, weight: .bold, design: .rounded))
                if m.dashboardCount > 0 {
                    Text("\(online) / \(m.dashboardCount) 在线")
                        .font(.callout.monospacedDigit()).foregroundStyle(.secondary)
                }
                Spacer()
                Button { m.showingAddMenu.toggle() } label: {
                    Image(systemName: "plus").font(.system(size: 18, weight: .medium))
                        .frame(width: 32, height: 32).contentShape(Rectangle())
                }.buttonStyle(.plain).help("添加用户").accessibilityLabel("添加用户")
                    .keyboardShortcut("n", modifiers: .command)
                    .popover(isPresented: $m.showingAddMenu, arrowEdge: .bottom) {
                        AddUserMenu(m: m)
                    }
                Button { m.navigate(4) } label: {
                    Image(systemName: "gearshape").font(.system(size: 18))
                        .frame(width: 32, height: 32).contentShape(Rectangle())
                }.buttonStyle(.plain).help("全局设置").accessibilityLabel("全局设置")
            }.padding(.horizontal, 26).padding(.top, 6).padding(.bottom, 16)
            Divider()
            if !m.memberIssue.isEmpty {
                HStack(spacing: 10) {
                    Label(m.memberIssue, systemImage: "exclamationmark.triangle").foregroundStyle(.orange)
                    Spacer()
                    Button("检查微信设置") { m.navigate(Channel.wechat.id) }
                }.font(.callout).padding(.horizontal, 26).padding(.top, 14)
            }
            if m.dashboardCount == 0 {
                VStack(spacing: 9) {
                    Image(systemName: "person.crop.circle.badge.plus").font(.system(size: 34, weight: .light))
                        .foregroundStyle(.secondary).padding(.bottom, 4)
                    Text("还没有用户").font(.title3.weight(.semibold))
                    Text("点右上角的 ＋，添加飞书或微信用户。")
                        .foregroundStyle(.secondary)
                    Button("检查使用环境") { m.openEnvironment(.home) }
                        .buttonStyle(.link).padding(.top, 5)
                }.frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollView {
                    VStack(spacing: 10) {
                        UserColumns(identity: Text("用户"), engine: Text("智能体"),
                                    workspace: Text("当前工作区"), status: Text("状态"))
                            .font(.callout.weight(.medium)).foregroundStyle(.secondary)
                        Panel {
                            VStack(spacing: 0) {
                                if m.config != nil { UserRow(m: m, account: nil) }
                                ForEach(m.dashboardWeChat, id: \.memberID) { account in
                                    if m.config != nil || account !== m.dashboardWeChat.first {
                                        Divider().padding(.horizontal, 18)
                                    }
                                    UserRow(m: m, account: account)
                                }
                            }.padding(.vertical, 3)
                        }
                    }.padding(.horizontal, 24).padding(.vertical, 22)
                }
            }
        }
        .sheet(item: $m.memberSetup) { setup in
            AddMemberSheet(m: m, setup: setup)
        }
    }
}

struct AddUserMenu: View {
    @ObservedObject var m: Model

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("添加用户").font(.headline).padding(.leading, 6).padding(.vertical, 4)
            option(.feishu, hint: m.config == nil ? "连接自己的飞书机器人" : "已绑定，请在首页管理")
            option(m.addWeChatTarget, hint: m.wx.bound ? "添加成员，使用独立工作区" : "扫码绑定主账号")
        }.padding(12).frame(width: 290)
    }

    private func option(_ target: AddUserTarget, hint: String) -> some View {
        let channel = target.channel
        return Button {
            m.addUser(target)
        } label: {
            HStack(spacing: 11) {
                Mark(icon: channel.symbol, tint: channel.tint, size: 34)
                VStack(alignment: .leading, spacing: 3) {
                    Text(target.title).fontWeight(.medium)
                    Text(hint).font(.callout).foregroundStyle(.secondary)
                }
                Spacer()
                Image(systemName: target == .feishu && m.config != nil ? "checkmark" : "chevron.right")
                    .font(.callout.weight(.semibold)).foregroundStyle(.secondary)
            }.padding(9).contentShape(Rectangle())
                .background(Color.primary.opacity(0.045), in: RoundedRectangle(cornerRadius: 10))
        }.buttonStyle(.plain).disabled(!m.canAddUser(target))
            .accessibilityLabel(target.title).accessibilityHint(hint)
    }
}

// One shared set of column widths keeps long names from shifting neighboring rows.
private struct UserColumns<Identity: View, Agent: View, Workspace: View, Status: View>: View {
    let identity: Identity
    let engine: Agent
    let workspace: Workspace
    let status: Status
    var body: some View {
        HStack(spacing: 16) {
            identity.frame(maxWidth: .infinity, alignment: .leading)
            engine.frame(width: 106, alignment: .leading)
            workspace.frame(maxWidth: .infinity, alignment: .leading)
            status.frame(width: 104, alignment: .leading)
            Color.clear.frame(width: 12, height: 1)
        }.lineLimit(1).padding(.horizontal, 18)
    }
}

private struct UserRow: View {
    @ObservedObject var m: Model
    let account: WeChatModel?
    @State private var hover = false
    private var channel: Channel { account == nil ? .feishu : .wechat }
    private var member: WeChatModel? { account?.memberID == nil ? nil : account }
    private var assistant: Bool { member == nil ? m.usesAssistant(channel) : member?.profile?.matchesPrimary(m.wx.profile) == true }
    private var name: String {
        if let account { return account.memberID == nil ? "微信主账号" : account.memberName }
        return m.report.owner == m.config?.owner && !m.report.name.isEmpty ? m.report.name : "飞书账号"
    }
    private var caption: String {
        if let account {
            return "微信 · 尾号 " + (account.profile?.ownerLabel ?? "—")
        }
        return "飞书 · 本人"
    }
    private var workspace: String {
        if let project = m.currentProject(channel, member: member) { return project.title }
        if let list = m.projectList(channel, member: member), list.count == 1 { return list[0].title }
        return (account?.online ?? m.workerOnline) ? "正在读取" : "—"
    }
    private var problem: String { account?.problem ?? m.problem }
    private var status: String {
        if let account {
            if account.checking { return "检查中" }
            if account.enabled && account.issue.isEmpty && !account.expired,
               let status = account.health.taskFailureStatus(for: account.actual) { return status }
            return account.label
        }
        if m.busy { return m.activity }
        if m.enabled && m.issue.isEmpty, let status = m.health.taskFailureStatus(for: m.activeEngine) { return status }
        if !m.enabled && m.config?.enabled == false && m.issue.isEmpty { return "已暂停" }
        return m.channelLabel(.feishu)
    }
    private var tone: Color {
        if !problem.isEmpty || (account?.health ?? m.health).activity == "approval" { return .orange }
        if account?.busy ?? m.busy { return .blue }
        return (account?.online ?? m.workerOnline) ? .weChatStatus : .secondary
    }
    private var identity: some View {
        HStack(spacing: 11) {
            if let member {
                Text(String(member.memberName.prefix(1))).font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(Color.weChatStatus).frame(width: 38, height: 38)
                    .background(teal.opacity(0.11), in: Circle())
            } else {
                Mark(icon: channel.symbol, tint: channel.tint, size: 38)
            }
            VStack(alignment: .leading, spacing: 4) {
                Text(name).font(.system(size: 14, weight: .semibold)).truncationMode(.middle)
                Text(caption).font(.callout.monospacedDigit()).foregroundStyle(.secondary)
            }
        }.help(name + " · " + caption)
    }
    private var agent: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text((account?.actual ?? m.activeEngine).title)
            if assistant {
                Text("私人助理")
                    .font(.callout).foregroundColor(.accentColor)
            }
        }
    }
    private var folder: some View {
        HStack(spacing: 7) {
            if let member {
                Image(systemName: member.ownerAccess ? "exclamationmark.shield" : member.sharing ? "folder" : "lock.shield")
                    .foregroundColor(member.ownerAccess ? .orange : .secondary)
                    .help(member.ownerAccess ? "主账号权限" : member.sharing ? "全部工作区" : "仅专属工作区")
            }
            Text(workspace).truncationMode(.middle).help(workspace)
        }
    }
    private var state: some View {
        HStack(spacing: 7) {
            if problem.isEmpty {
                Circle().fill(tone).frame(width: 7, height: 7)
            } else {
                Image(systemName: "exclamationmark.triangle")
            }
            Text(status).font(.callout.weight(.medium))
        }.foregroundColor(tone).help(problem.isEmpty ? status : problem)
    }
    var body: some View {
        Button { m.navigate(channel.id, account: member) } label: {
            UserColumns(identity: identity, engine: agent,
                        workspace: folder, status: state)
                .frame(minHeight: 74)
                .overlay(alignment: .trailing) {
                    Image(systemName: "chevron.right").font(.callout.bold()).foregroundColor(hover ? .accentColor : .secondary)
                        .padding(.trailing, 18)
                }
                .background(Color.accentColor.opacity(hover ? 0.07 : 0), in: RoundedRectangle(cornerRadius: 10))
                .contentShape(Rectangle())
        }.buttonStyle(.plain).onHover { hover = $0 }
            .accessibilityLabel(name + "的设置").accessibilityValue(caption + (assistant ? "，私人助理" : "") + "，" + status)
    }
}

struct ChannelActivity:View {
    @ObservedObject var m:Model
    let channel:Channel
    var member:WeChatModel?=nil
    private var account:WeChatModel {member ?? m.wx}
    var items:[Activity]{channel == .wechat ? account.events:m.events}
    var log:URL? {channel == .wechat ? account.profile?.log:file("service.log")}
    var body:some View {
        VStack(alignment:.leading,spacing:16){
            HStack {
                if channel == .wechat {
                    Label("最近活动",systemImage:"clock.arrow.circlepath").font(.title3.bold())
                }else{Text("飞书的最近活动").font(.title2.bold())}
                Spacer()
                Button {
                    if let log {NSWorkspace.shared.open(log)}
                } label: {Label("查看完整记录",systemImage:"doc.text")}.disabled(log.map{!fm.fileExists(atPath:$0.path)} ?? true)
            }
            HStack(spacing:8) {
                if channel == .wechat && account.memberID != nil {
                    Label(account.ownerAccess ? "主账号权限":account.sharing ? "全部工作区":"仅专属工作区",systemImage:"lock.shield")
                    Spacer()
                    Text("仅显示这位成员的服务记录").foregroundStyle(.secondary)
                } else {
                    let engine=m.channelEngine(channel)
                    let name=(channel == .wechat ? "Wechat":"Feishu")+engine.title
                    Label(engine == .codex ? "Codex 分区":"AgentLink 本机分组",systemImage:"rectangle.stack")
                    Text(name).fontWeight(.medium).textSelection(.enabled)
                    Spacer()
                    Text(m.follows(channel) ? "私聊发 /待办 查看需要你决定的问题" : "私聊发 /分区 查看当前项目的对话")
                        .foregroundStyle(.secondary)
                }
            }.font(.callout)
            Panel{
                if items.isEmpty {
                    VStack(spacing:12){
                        Image(systemName:"clock.arrow.circlepath").font(.system(size:30))
                        Text(channel == .wechat ? "这个账号还没有活动":"还没有飞书活动")
                    }.foregroundColor(.secondary).frame(maxWidth:.infinity,maxHeight:.infinity)
                }else{
                    ScrollView{
                        LazyVStack(spacing:0){
                            ForEach(items){item in
                                HStack(spacing:12){
                                    let error=AgentFailure(rawValue:item.code) != nil || item.code.contains("error") ||
                                        isAssistantFailure(item.code) || ["writer_busy","wechat_expired","workspace_busy","assistant-stale","welcome_deferred","welcome_unavailable"].contains(item.code)
                                    Image(systemName:error ? "exclamationmark.circle":icon(item.code))
                                        .foregroundStyle(error ? .orange:channel.tint).frame(width:20)
                                    Text(item.text).fixedSize(horizontal:false,vertical:true)
                                    Spacer()
                                    Text(item.hour).font(.callout.monospacedDigit()).foregroundStyle(.secondary).fixedSize()
                                }.frame(minHeight:43)
                                if item.id != items.last?.id{Divider().padding(.leading,32)}
                            }
                        }.padding(.horizontal,18).padding(.vertical,4)
                    }
                }
            }.frame(maxHeight:.infinity)
            Label("仅显示服务事件，不记录消息正文。",systemImage:"lock.shield").font(.callout).foregroundStyle(.secondary)
        }.padding(24)
    }
    func icon(_ code:String)->String{
        switch code {
        case "ready","starting","wechat_connected":return "antenna.radiowaves.left.and.right"
        case "codex_retry":return "arrow.triangle.2.circlepath"
        case "result_recalled":return "arrow.uturn.backward.circle"
        case "result_delivered","turn_completed","assistant-replied","welcome_submitted","welcome_resubmitted":return "checkmark.circle"
        case "assistant-pending":return "questionmark.bubble"
        case "owner_message":return "bubble.left"
        case "turn_start":return "play.circle"
        case "stopping","turn_cancelled":return "stop.circle"
        case "project_changed":return "folder"
        case "thread_forked":return "arrow.triangle.branch"
        case "approval_requested":return "hand.raised"
        default:return "clock"
        }
    }
}

private struct WorkspaceNameSheet:View {
    @ObservedObject var m:Model
    let project:Project
    @State var draft:String
    @Environment(\.dismiss) private var dismiss
    private var name:String {draft.trimmingCharacters(in:.whitespacesAndNewlines)}
    private var issue:String? {m.workspaceNameIssue(name,for:project)}

    var body:some View {
        VStack(alignment:.leading,spacing:14) {
            Label("修改工作区名称",systemImage:"folder").font(.title3.bold())
            Text(project.display).font(.callout.monospaced()).foregroundStyle(.secondary)
                .lineLimit(2).truncationMode(.middle).help(project.cwd)
            TextField("例如，日常工作",text:$draft).textFieldStyle(.roundedBorder).controlSize(.large)
            Text(issue ?? "飞书、微信主账号和已获授权的成员都会看到新名称。文件夹路径和会话保持不变。")
                .font(.callout).foregroundColor(issue == nil ? .secondary:.orange)
                .fixedSize(horizontal:false,vertical:true)
            HStack {
                Spacer()
                Button("取消"){dismiss()}.keyboardShortcut(.cancelAction)
                Button("保存"){m.renameWorkspace(project,to:name);dismiss()}
                    .keyboardShortcut(.defaultAction)
                    .disabled(issue != nil || name==project.title || m.channelBusy || m.isLocked)
            }
        }.padding(24).frame(width:440)
    }
}

struct ProjectsPane:View{
    @ObservedObject var m:Model
    let channel:Channel
    var member:WeChatModel?=nil
    @State private var query=""
    @State private var editing:Project?
    private var options:[Project] {m.projectOptions(channel,member:member)}
    private var current:Project? {m.currentProject(channel,member:member)}
    private var isPrivate:Bool {member?.sharing == false}
    private var filtered:[Project] {
        let value=query.trimmingCharacters(in:.whitespacesAndNewlines)
        return options.filter{p in
            value.isEmpty || [p.title,p.name,p.display,p.cwd].contains{$0.localizedCaseInsensitiveContains(value)}
        }
    }
    private var listLocked:Bool {member != nil || m.channelBusy || m.isLocked || !m.configured(channel)}
    private var feedback:String? {m.projectFeedback(channel,member:member)}
    private var message:String {
        if let feedback {return feedback}
        if member==nil && !m.configured(channel) {return "先在连接设置中启用"+channel.title+"，然后选择工作区。"}
        if !(member?.online ?? m.online(channel)) {return "连接恢复后可切换工作区。"}
        if (member?.health ?? m.heartbeat(channel)).hasTask {return "任务完成后可切换工作区。"}
        if m.projectList(channel,member:member) != options {return "正在同步项目列表，暂时无法切换。"}
        if m.selection != nil {return "正在等待另一账号确认切换。"}
        if member != nil {return "仅列出这个成员已获授权的目录。共享项目可在主账号的工作区中管理。"}
        if !m.members.isEmpty {return "飞书和微信主账号共用清单，已开放其他工作区的成员也会同步新增目录。"}
        return "两个渠道共用项目清单，各自选择工作区。~ 代表你的 Mac 用户主目录。"
    }
    private var intro:String {
        if let member {
            if member.ownerAccess {return "此成员拥有主账号权限。切换只影响这个成员，其他账号仍在各自的工作区里。"}
            return "此成员的操作限于所选目录。共享项目使用同一份文件，切换只影响这个成员。"
        }
        if m.follows(channel) {
            return "当前工作区是处理文件和执行命令的起点。助理会按分工跟进清单内的工作区，包括新增目录。"
        }
        return "AI 会从这个文件夹开始查看文件和执行命令。只聊天可用默认工作区，切换项目只影响"+(channel == .wechat ? "微信主账号":"飞书")+"。"
    }
    private var selectedHeader:some View {
        let p=current ?? (isPrivate ? options.first:nil)
        return HStack(spacing:15){
            Mark(icon:isPrivate ? "lock.shield.fill":"folder.fill",tint:channel.tint,size:42)
            VStack(alignment:.leading,spacing:6){
                HStack(spacing:9){
                    Text(isPrivate ? "专属工作区":channel == .wechat ? "当前工作区":"飞书当前工作区")
                        .font(.callout).foregroundStyle(.secondary)
                    Text(p?.title ?? m.projectTitle(channel,member:member))
                        .font(.headline).lineLimit(1).truncationMode(.middle)
                }
                if let p {
                    Text(p.display).lineLimit(1).truncationMode(.middle).font(.callout.monospaced())
                        .foregroundStyle(.secondary).textSelection(.enabled).help(p.cwd)
                }
            }
            Spacer(minLength:8)
            if let p {
                Button("在访达中显示"){browse(URL(fileURLWithPath:p.cwd))}.fixedSize()
            }
        }.padding(17).background(channel.tint.opacity(0.075),in:RoundedRectangle(cornerRadius:13))
    }

    var body:some View{
        VStack(alignment:.leading,spacing:14){
            selectedHeader
            if isPrivate {
                Panel {
                    VStack(alignment:.leading,spacing:9) {
                        Label("仅使用专属工作区", systemImage:"lock").font(.headline)
                        Text("这位成员只能在上面的目录里处理文件。若要共享项目，请返回微信设置，点这位成员的「仅专属工作区」，再开启「开放其他工作区」。")
                            .font(.callout).foregroundStyle(.secondary).lineSpacing(2)
                            .fixedSize(horizontal:false,vertical:true)
                    }.frame(maxWidth:.infinity,alignment:.leading).padding(17)
                }
                Spacer()
            } else {
                projectList
            }
        }.padding(.horizontal,24).padding(.vertical,19)
        .sheet(item:$editing) { p in
            if member == nil {WorkspaceNameSheet(m:m,project:p,draft:p.title)}
        }
    }

    @ViewBuilder private var projectList:some View {
        Text(intro).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal:false,vertical:true)
        HStack(spacing:12){
            Text("可选项目").font(.headline)
            Text("\(filtered.count)").foregroundStyle(.secondary).monospacedDigit()
            Spacer()
            TextField("搜索名称或路径",text:$query).textFieldStyle(.roundedBorder).frame(width:205)
            if member == nil {
                Button{
                    m.selectionMessage=""
                    m.addProject()
                }label:{Label("添加目录",systemImage:"plus")}.disabled(listLocked)
            }
        }
        Panel {
            ScrollView{
                LazyVStack(spacing:0){
                    if filtered.isEmpty {Text("没有匹配的项目").foregroundStyle(.secondary).padding(30)}
                    ForEach(filtered){p in
                        projectRow(p)
                        if p != filtered.last {Divider().padding(.leading,33)}
                    }
                }.padding(.horizontal,16)
            }
        }.frame(maxHeight:.infinity)
        Text(message).font(.callout)
            .foregroundColor(m.selectionFailed && feedback != nil ? .orange:.secondary)
            .lineLimit(2).fixedSize(horizontal:false,vertical:true)
    }
    func projectRow(_ p:Project)->some View{
        let selected=current==p
        return HStack(spacing:11){
            Image(systemName:selected ? "checkmark.circle.fill":"folder.fill")
                .foregroundColor(selected ? teal:.secondary).frame(width:21)
            VStack(alignment:.leading,spacing:4){
                Text(p.title).font(.system(size:13,weight:.medium)).lineLimit(1).truncationMode(.middle)
                Text(p.display).font(.caption).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle).help(p.cwd)
            }
            Spacer()
            if selected {
                Text("当前使用").foregroundColor(teal).font(.callout)
            }else{
                Button("切换到此项目"){m.selectProject(p,in:channel,member:member)}
                    .controlSize(.small).disabled(!m.canSwitch(channel,member:member))
                    .help("只更改"+(member?.memberName ?? channel.title)+"的工作区")
            }
            Menu{
                if member == nil {Button("修改工作区名称"){editing=p}.disabled(listLocked)}
                Button("在访达中显示"){browse(URL(fileURLWithPath:p.cwd))}
                Button("复制完整路径"){
                    let board=NSPasteboard.general
                    board.clearContents()
                    board.setString(p.cwd,forType:.string)
                }
                if member == nil {
                    Divider()
                    Button("从共享清单移除"){
                        m.selectionMessage=""
                        m.remove(p)
                    }.disabled(listLocked || m.projects.first==p)
                }
            }label:{Image(systemName:"ellipsis.circle")}
                .menuStyle(.borderlessButton).menuIndicator(.hidden).frame(width:25)
                .help("项目操作").accessibilityLabel(p.title+"的操作")
        }.frame(height:55)
    }
}

struct QuickPanel:View {
    @ObservedObject var m:Model
    let open:(Int,ChannelSection)->Void
    let quit:()->Void
    private var paused:[Channel] {m.hiddenChannels.filter{m.configured($0)}}
    var body:some View {
        VStack(alignment:.leading,spacing:12) {
            HStack(spacing:9) {
                Image(nsImage:NSApp.applicationIconImage).resizable().frame(width:28,height:28)
                Text("AgentLink").font(.system(size:15,weight:.semibold,design:.rounded))
                Spacer()
                if !paused.isEmpty {
                    Menu("已暂停") {
                        ForEach(paused){channel in
                            Button("管理"+channel.title){open(channel.id,.connection)}
                        }
                    }.fixedSize().controlSize(.small).help("打开已暂停渠道的连接设置")
                }
                Button{open(4,.connection)}label:{
                    Image(systemName:"gearshape").font(.system(size:16))
                        .frame(width:28,height:28).contentShape(Rectangle())
                }.buttonStyle(.plain).help("全局设置").accessibilityLabel("全局设置")
            }
            if m.shownChannels.isEmpty {
                Divider()
                Text(paused.isEmpty ? "还没有启用渠道":"所有渠道均已暂停").foregroundStyle(.secondary)
            }else{
                ForEach(m.shownChannels){channel in
                    Divider()
                    QuickChannel(m:m,channel:channel,open:open)
                }
            }
            Divider()
            SleepPreference(control:m.sleepControl,compact:true)
            Divider()
            HStack(spacing:12) {
                Button(m.shownChannels.isEmpty && paused.isEmpty ? "添加用户":"打开主窗口"){open(0,.connection)}
                    .buttonStyle(.borderedProminent)
                Spacer(minLength:0)
                Button("检查更新…"){m.checkUpdates()}.buttonStyle(.plain).font(.callout).disabled(m.channelBusy || m.isLocked)
                Button("退出"){quit()}.buttonStyle(.plain).font(.callout)
            }
        }.padding(17).frame(width:326)
    }
}

extension Health {
    func reviewIndicator(channel:Channel,engine:Engine)->(text:String,active:Bool)? {
        switch (channel,engine) {
        case (.feishu,.codex):return ("飞书 · 人工审批",false)
        case (.feishu,.antigravity), (.wechat,.antigravity):
            let name = channel.title
            switch antigravityReview {
            case "preferred":return (name + " · 优先使用 Auto，待下轮确认",false)
            case "active":return (name + " · 最近一轮使用 Auto",true)
            case "manual":return (name + " · Auto 已关闭，使用默认审批",false)
            case "fallback":return (name + " · Auto 不可用，最近一轮使用默认审批",false)
            default:return nil
            }
        case (.wechat,.codex):
            guard let auto=codexAutoReview else{return nil}
            return (auto ? "微信 · 已开启自动审核":"微信 · 已关闭自动审核",auto)
        }
    }
}

struct QuickChannel:View {
    @ObservedObject var m:Model
    let channel:Channel
    let open:(Int,ChannelSection)->Void
    @State private var hovering=false
    private var wechat:Bool {channel == .wechat}
    private var busy:Bool {wechat ? m.wx.busy:m.busy}
    private var dirty:Bool {wechat ? m.wx.dirty:m.engineDirty || m.config?.paths != m.paths}
    private var needsSetup:Bool {wechat ? m.wx.expired || !m.wx.bound : m.needsSetup}
    private var locked:Bool {busy || needsSetup || m.isSelecting(channel) || (wechat ? m.wx.locked || m.weChatPairing || m.isBindingWeChat:m.isLocked)}
    private var statusText:String {busy ? m.taskLabel(channel):m.channelLabel(channel)}
    private var tone:Color {
        if busy {
            switch m.heartbeat(channel).activity {
            case "approval","retrying":return .orange
            case "stopping":return .secondary
            default:return .blue
            }
        }
        return m.channelTone(channel)
    }
    private var review:(text:String,active:Bool)? {
        guard m.online(channel) else{return nil}
        return m.heartbeat(channel).reviewIndicator(channel:channel,engine:m.channelEngine(channel))
    }
    private var agentMenu:some View {
        Menu {
            ForEach(Engine.allCases){e in
                Button{
                    guard !locked,m.channelEngine(channel) != e else{return}
                    if wechat {m.wx.engine=e;m.wx.copied=false;m.wx.check(.apply,projects:m.projects)}
                    else {m.applyEngine(e)}
                }label:{
                    if e==m.channelEngine(channel) {Label(e.title,systemImage:"checkmark")}
                    else if wechat && m.hasPersonalWechatAssistants {
                        Text(e.title + (m.follows(channel) ? "（关闭跟进，其他本人微信需重新授权）" : "（其他本人微信需重新授权）"))
                    } else {Text(m.follows(channel) ? e.title + "（关闭主动跟进）" : e.title)}
                }
            }
            if let review {Divider();Text(review.text)}
        }label:{Text(m.channelEngine(channel).title)}
        .fixedSize().disabled(locked).help("切换"+(wechat ? "微信主账号":channel.title)+"的智能体")
    }
    var body:some View {
        VStack(spacing:8){
            HStack(spacing:6){
                Button{open(channel.id,.connection)}label:{
                    HStack(spacing:8){
                        Mark(icon:channel.symbol,tint:channel.tint,size:27)
                        ViewThatFits(in:.horizontal){
                            HStack(spacing:8){name;status}.fixedSize()
                            VStack(alignment:.leading,spacing:1){name;status}
                        }
                    }.contentShape(Rectangle())
                }.buttonStyle(.plain).help("打开"+channel.title+"连接设置")
                if let review {
                    Image(systemName:review.active ? "checkmark.shield.fill":"shield")
                        .font(.callout).foregroundStyle(.secondary)
                        .help(review.text).accessibilityLabel(review.text)
                }
                Spacer(minLength:0)
                if dirty || needsSetup {
                    Button(needsSetup ? (wechat ? (m.wx.bound ? "重新授权":"绑定主账号"):"检查设置"):"设置待应用"){
                        open(channel.id,.connection)
                    }.buttonStyle(.link).fixedSize()
                } else {
                    agentMenu
                }
            }
            HStack(spacing:6){
                if m.usesAssistant(channel) {
                    Button { open(channel.id, .connection) } label: {
                        Text("私人助理").font(.callout.weight(.medium)).fixedSize()
                    }.buttonStyle(.link).help("打开" + channel.title + "会话跟进设置")
                }
                Button{open(channel.id,wechat && !m.wx.bound ? .connection:.workspace)}label:{
                    HStack(spacing:5) {
                        Image(systemName:"folder")
                        Text(m.projectTitle(channel)).lineLimit(1).truncationMode(.middle)
                        Image(systemName:"chevron.right").font(.system(size:9,weight:.semibold))
                    }.font(.callout).foregroundColor(hovering ? .accentColor:.secondary)
                        .frame(minHeight:24).contentShape(Rectangle())
                }.buttonStyle(.plain).onHover{hovering=$0}
                    .help("打开"+(wechat ? "微信主账号":channel.title)+"工作区 · "+m.projectTitle(channel))
                    .accessibilityLabel(channel.title+"工作区，"+m.projectTitle(channel))
                Spacer(minLength:0)
                if busy || !needsSetup {
                    ServiceButton(m:m,channel:channel).controlSize(.small)
                }
            }
            if wechat && !m.members.isEmpty {
                Button{open(channel.id,.connection)}label:{
                    HStack(spacing:5){
                        Label(m.memberPresence,systemImage:"person.2.fill")
                        Spacer()
                        Text("管理成员")
                        Image(systemName:"chevron.right").font(.system(size:9,weight:.semibold))
                    }.font(.callout.monospacedDigit()).contentShape(Rectangle())
                }.buttonStyle(.plain).foregroundStyle(.secondary)
            }
        }
    }
    private var name:some View {Text(wechat && !m.members.isEmpty ? "微信主账号":channel.title).font(.headline).fixedSize()}
    private var status:some View {
        HStack(spacing:4){
            Circle().fill(tone).frame(width:6,height:6).accessibilityHidden(true)
            Text(statusText).font(.callout).foregroundColor(tone).lineLimit(1)
        }
    }
}
