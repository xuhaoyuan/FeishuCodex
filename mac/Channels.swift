import SwiftUI

enum ChannelSection: String, CaseIterable, Identifiable {
    case connection = "连接设置", workspace = "工作区", history = "最近活动"
    var id:Self {self}
}

// A rebind rotates the key. A page opened for an old binding must not
// silently display the replacement's log or the primary account's projects.
struct WeChatAccountRoute:Equatable {
    let memberID:UUID?
    let key:UUID
    let fromUserList:Bool
}

enum AddUserTarget: Equatable {
    case feishu, primary, member
    var channel: Channel { self == .feishu ? .feishu : .wechat }
    var title: String { channel.title }
}

enum Channel:Int, Identifiable, CaseIterable {
    case feishu=2, wechat=3
    var id:Int {rawValue}
    var title:String { self == .feishu ? "飞书":"微信" }
    var symbol:String { self == .feishu ? "paperplane.fill":"bubble.left.and.bubble.right.fill" }
    var tint:Color { self == .feishu ? ink:Color(red:0.06,green:0.68,blue:0.37) }
    // An expired binding stays discoverable so the user can repair it.
    static func visible(feishu:Bool, wechat:Bool, expired:Bool)->[Channel] {
        allCases.filter { $0 == .feishu ? feishu : wechat || expired }
    }
}

extension Project {
    var isDefault:Bool {cwd==home.appendingPathComponent("Projects/FeishuWorkspace").path}
    var title:String {isDefault && name=="飞书工作区" ? "默认工作区":name}
    func matches(_ reported:String)->Bool {
        name==reported || title==reported
    }
}

// Only the running listener can change its selected project. An index is
// meaningful only within the exact project list used by that listener.
struct ProjectSelection:Encodable {
    // The directory includes the per-binding key. This snapshot stays in the
    // app so a rebind, grant change or reordered list invalidates the receipt.
    struct Target:Equatable {
        let directory:URL
        let projects:[Project]
        var memberID:UUID?
        var access:MemberAccess?
        var accessAt:Int64?
        var engine:Engine?
        var engineAt:Int64?
        var appID:String?
    }
    let channel:Channel
    let pid:Int32
    let at:Int64
    let index:Int
    var target:Target?
    enum CodingKeys:String,CodingKey {case pid,at,index}
    enum Result {case waiting,confirmed,rejected,unknown}
    func result(_ h:Health,now:Int64)->Result {
        guard pid==h.pid else{return .unknown}
        if let engine=target?.engine,let reported=h.engine,reported != engine {return .unknown}
        if h.projectRequestAt==at {
            return h.projectRequestOK==true && h.projectIndex==index ? .confirmed:.rejected
        }
        return now-at>10000 ? .unknown:.waiting
    }
}

extension Model {
    func workspaceNameInUse(_ name:String,in list:[Project],excluding current:Project?=nil)->Bool {
        let same=WeChatMembers.sameWorkspaceName
        return list.contains { p in
            p.id != current?.id && (same(name,p.title) || same(name,p.name))
        } || members.contains { same(name,$0.memberWorkspace?.name ?? "") }
    }
    func workspaceNameIssue(_ name:String,for project:Project)->String? {
        guard projects.contains(project) else {return "工作区已变更，请重新选择。"}
        guard WeChatMembers.validWorkspaceName(name) else {return "请输入 1 至 48 个字，不能只用数字或包含换行。"}
        if project.id==projects.first?.id && name=="飞书工作区" {
            return "这是旧版默认名称，请换一个名称。"
        }
        if workspaceNameInUse(name,in:projects,excluding:project) {return "这个名称已有工作区在用，请换一个。"}
        return nil
    }
    func renameWorkspace(_ project:Project,to name:String) {
        guard !channelBusy,!isLocked,!terminating,workspaceNameIssue(name,for:project)==nil,
              let index=projects.firstIndex(of:project),name != project.title else {return}
        var list=projects
        list[index].name=name
        selectionMessage=""
        if var c=config {c.projects=list;reconfigure(c)} else {projects=list;syncWeChatProjects()}
    }
    // Dashboard includes paused and expired users, unlike the compact menu.
    var dashboardWeChat:[WeChatModel] { weChatAccounts.filter(\.bound) }
    var dashboardCount:Int { (config == nil ? 0:1) + dashboardWeChat.count }
    var addWeChatTarget:AddUserTarget { wx.bound ? .member:.primary }
    func canAddUser(_ target:AddUserTarget)->Bool {
        guard tab==0,!terminating,!weChatPairing,!isBindingWeChat else {return false}
        switch target {
        case .feishu: return config==nil && !isLocked && !busy
        case .primary: return !wx.bound && !wx.locked && !wx.busy
        case .member: return wx.bound && !wx.locked
        }
    }
    @discardableResult func addUser(_ target:AddUserTarget)->Bool {
        guard canAddUser(target), !showingFeedback else {return false}
        showingAddMenu=false
        switch target {
        case .feishu, .primary:
            navigate(target.channel.id)
            awaitingEngine=target.channel
            if target == .feishu {copiedSetup=false;issue="";info=""}
            else {wx.copied=false;wx.report=nil;wx.issue="";wx.note=""}
        case .member:
            memberSetup=MemberSetup()
        }
        return true
    }

    // A first explicit click must check the CLI even when the in-memory
    // placeholder happens to be the same engine.
    func selectAccountEngine(_ selected: Engine, for channel: Channel) {
        guard tab==channel.id, !terminating, !weChatPairing, !isBindingWeChat else {return}
        let first=awaitingEngine==channel
        if channel == .wechat {
            guard !wx.locked, !wx.busy, first || wx.engine != selected else {return}
            awaitingEngine=nil
            wx.engine=selected
            wx.copied=false
            wx.report=nil
            wx.check(projects:projects)
        } else {
            guard !isLocked, !busy, first || engine != selected else {return}
            awaitingEngine=nil
            engine=selected
            copiedSetup=false
            issue="";info=""
            check()
        }
    }

    var shownChannels:[Channel] {
        Channel.visible(feishu:config?.enabled==true || enabled, wechat:weChatEnabled, expired:weChatAccounts.contains{$0.expired} || !memberIssue.isEmpty)
    }
    var hiddenChannels:[Channel] {Channel.allCases.filter{!shownChannels.contains($0)}}
    var routedWeChatAccount:WeChatModel? {
        guard let route=weChatRoute else {return nil}
        return weChatAccounts.first { $0.memberID==route.memberID && $0.profile?.key==route.key }
    }
    func navigate(_ page:Int,section:ChannelSection = .connection,account:WeChatModel?=nil) {
        guard !weChatPairing,!isBindingWeChat,!showingFeedback else {return}
        var route:WeChatAccountRoute?
        if page==Channel.wechat.id && (section != .connection || account?.memberID != nil) {
            let target=account ?? wx
            guard weChatAccounts.contains(where:{$0===target}) else {return}
            if let p=target.profile {
                let direct = target.memberID != nil && (section == .connection ||
                    (weChatRoute?.fromUserList == true && routedWeChatAccount === target))
                route=WeChatAccountRoute(memberID:target.memberID,key:p.key,fromUserList:direct)
            } else if account != nil {return}
        }
        showingAddMenu=false
        if page != awaitingEngine?.id {awaitingEngine=nil}
        returnToMember=nil
        weChatRoute=route
        tab=page
        detail=page==Channel.wechat.id && route==nil ? .connection:section
        if selection==nil {selectionMessage=""}
    }
    func backFromPage() {
        if tab==Self.environmentPage {finishEnvironment(addUser:false);return}
        if tab==Channel.feishu.id && detail != .connection && config != nil {
            navigate(Channel.feishu.id)
            return
        }
        if tab==Channel.wechat.id && detail != .connection {
            if weChatRoute?.fromUserList == true {
                if let account=routedWeChatAccount {navigate(Channel.wechat.id,account:account)}
                else {navigate(0)}
                return
            }
            let previous=routedWeChatAccount?.memberID
            navigate(Channel.wechat.id)
            returnToMember=previous
        } else {navigate(0)}
    }
    func heartbeat(_ c:Channel)->Health {c == .wechat ? wx.health:health}
    func online(_ c:Channel)->Bool {c == .wechat ? wx.online:workerOnline}
    func configured(_ c:Channel)->Bool {c == .wechat ? wx.bound:config != nil}
    func channelEngine(_ c:Channel)->Engine {c == .wechat ? wx.actual:activeEngine}
    func usesAssistant(_ c: Channel) -> Bool {
        c == .wechat ? wx.profile?.usesAssistant == true : config?.usesAssistant == true
    }
    func canChangeAssistant(_ c: Channel) -> Bool {
        guard !terminating, !isSelecting(c), !weChatPairing, !isBindingWeChat else { return false }
        switch c {
        case .feishu:
            return config?.supportsAssistant == true && !isLocked && !busy &&
                (usesAssistant(c) || (!needsSetup && !engineDirty))
        case .wechat:
            return wx.canChangeAssistant
        }
    }
    func chooseAssistant(_ value: Bool, for c: Channel) {
        guard canChangeAssistant(c), usesAssistant(c) != value else { return }
        if value {
            let key = wx.profile?.key, owner = config?.owner, appID = config?.appId
            let engine = channelEngine(c)
            let name = c == .wechat ? "微信主账号" : "飞书机器人"
            let detail: String
            if engine == .antigravity {
                detail = """
                助理可查看所有已配置工作区中的 Antigravity CLI 会话，包括以后添加的工作区。仅覆盖 Antigravity CLI 会话，不包含桌面版与编辑器聊天，并排除已归档、子代理、微信成员和 AgentLink 自己的会话。

                助理会自动跟进新问题，在原会话回复普通问题，重要决定先通过私聊问你。自动跟进会使用你的 Antigravity 额度。自动代答使用受限沙箱，禁止读写目标工作区，不开启 Auto，遇到工具请求会中止。

                飞书和微信均使用 Antigravity 并开启助理时，同一问题只处理一次。切回独立会话或切换到 Codex 会关闭该账号的助理，原会话保留。
                """
            } else {
                detail = """
                助理可查看所有已配置工作区中的 Codex 会话，包括以后添加的工作区。排除已归档、子代理、微信成员和 AgentLink 自己的会话。

                \(c == .wechat ? "默认由主微信跟进。为本人的另一个微信开启助理后，可按项目和会话分工。" : "飞书和微信同时开启时，同一问题只处理一次。")

                助理会自动跟进新问题，在原会话回复普通问题，重要决定先通过私聊问你。自动跟进会使用你的 Codex 额度。代答后在桌面重开会话可能沿用只读权限，需要修改文件时可在 Codex 中切换。

                切回独立会话或切换到 Antigravity 会关闭该账号的助理，原会话保留。
                """
            }
            guard confirm("为\(name)开启私人助理？", detail, "开启私人助理"),
                  canChangeAssistant(c),
                  channelEngine(c) == engine,
                  c == .wechat ? wx.profile?.key == key : (config?.owner == owner && config?.appId == appID)
            else { return }
        }
        if c == .wechat { wx.setAssistantMode(value) }
        else { setFeishuAssistantMode(value) }
    }
    func channelProblem(_ c:Channel)->String {c == .wechat ? wx.problem:problem}
    func channelLabel(_ c:Channel)->String {
        if online(c) {return "已连接"}
        if c == .wechat {return wx.label}
        if !issue.isEmpty && !checking && !changing {return "需检查"}
        return label
    }
    func channelTone(_ c:Channel)->Color {
        if online(c) {return teal}
        if !channelProblem(c).isEmpty {return .orange}
        return .secondary
    }
    func taskLabel(_ c:Channel)->String {
        heartbeat(c).taskText ?? (online(c) ? "空闲":"未运行")
    }
    private func projectTarget(_ c:Channel,member:WeChatModel?)->ProjectSelection.Target? {
        if c == .feishu {
            guard member==nil,let config else {return nil}
            return .init(directory:store,projects:config.projects,appID:config.appId)
        }
        let account=member ?? wx
        guard let p=account.profile,p.memberID==account.memberID else {return nil}
        if let member {
            guard member.memberID != nil,members.contains(where:{$0===member}),
                  let access=p.memberAccess,p.projects.first==member.memberWorkspace,
                  access != .private || p.projects.count==1,
                  !weChatAccounts.contains(where:{$0 !== member && $0.profile?.key==p.key}) else {return nil}
        }
        return .init(directory:p.directory,projects:p.projects,memberID:p.memberID,
                     access:p.memberAccess,accessAt:p.memberAccessAt,engine:p.engine,engineAt:p.memberEngineAt)
    }
    func projectList(_ c:Channel,member:WeChatModel?=nil)->[Project]? {
        projectTarget(c,member:member)?.projects
    }
    func projectOptions(_ c:Channel,member:WeChatModel?=nil)->[Project] {
        member == nil ? projects:projectList(c,member:member) ?? []
    }
    func currentProject(_ c:Channel,member:WeChatModel?=nil)->Project? {
        guard let target=projectTarget(c,member:member) else {return nil}
        let list=target.projects
        let h=member?.health ?? heartbeat(c)
        if let engine=target.engine,let reported=h.engine,reported != engine {return nil}
        if let idx=h.projectIndex,list.indices.contains(idx) {return list[idx]}
        return list.first{$0.matches(h.project)}
    }
    func projectTitle(_ c:Channel,member:WeChatModel?=nil)->String {
        if let p=currentProject(c,member:member) {return p.title}
        // Never show an unverified heartbeat title after a grant is withdrawn.
        if let member {return member.online ? "正在读取":"尚未连接"}
        if !heartbeat(c).project.isEmpty {return heartbeat(c).project}
        return online(c) ? "正在读取":"尚未连接"
    }
    func isSelecting(_ c:Channel,member:WeChatModel?=nil)->Bool {
        guard let selection,selection.channel==c,let target=selection.target else {return false}
        // Binding checks also pass the primary model explicitly.
        return target==projectTarget(c,member:c == .wechat && member===wx ? nil:member)
    }
    func projectFeedback(_ c:Channel,member:WeChatModel?=nil)->String? {
        guard selectionChannel==c,!selectionMessage.isEmpty,let selectionTarget,
              selectionTarget==projectTarget(c,member:member) else {return nil}
        return selectionMessage
    }
    func canSwitch(_ c:Channel,member:WeChatModel?=nil)->Bool {
        guard selection==nil,!terminating,let list=projectList(c,member:member) else {return false}
        if let member {
            return member.enabled && !member.expired && member.online && !member.locked && !member.health.hasTask
        }
        guard online(c),!heartbeat(c).hasTask,list==projects else{return false}
        return c == .wechat ? !wx.locked:!isLocked
    }
    // Planning does no I/O. Resolve the index against this worker's own list,
    // which may differ from both the primary and another member's list.
    func projectRequest(_ p:Project,in c:Channel,member:WeChatModel?=nil,at:Int64)->ProjectSelection? {
        guard let target=projectTarget(c,member:member),let i=target.projects.firstIndex(of:p) else {return nil}
        let h=member?.health ?? heartbeat(c)
        if let engine=target.engine,let reported=h.engine,reported != engine {return nil}
        guard h.pid>1 else {return nil}
        return ProjectSelection(channel:c,pid:h.pid,at:at,index:i,target:target)
    }
    func selectProject(_ p:Project,in c:Channel,member:WeChatModel?=nil){
        guard canSwitch(c,member:member),let request=projectRequest(p,in:c,member:member,at:time()),
              let target=request.target else{return}
        selectionTarget=target
        selectionFailed=false
        selectionChannel=c
        do {
            try write(request,target.directory.appendingPathComponent("project-request.json"))
            selection=request
            selectionMessage="正在切换到「"+p.title+"」…"
        }catch{selectionMessage="无法提交切换请求，请检查本机目录权限。";selectionFailed=true}
    }
    func reconcileProject(){
        guard let r=selection else{return}
        let member=r.target?.memberID.flatMap {id in members.first{$0.memberID==id}}
        let result:ProjectSelection.Result
        if r.target?.memberID==member?.memberID,isSelecting(r.channel,member:member) {
            result=r.result(member?.health ?? heartbeat(r.channel),now:time())
        }else {result = .unknown}
        switch result {
        case .waiting:return
        case .confirmed:
            selectionMessage=(member?.memberName ?? r.channel.title)+"已切换到「"+projectTitle(r.channel,member:member)+"」。"
            selectionFailed=false
        case .rejected:
            selectionMessage="未切换。请确认目录仍存在，等任务结束后再试。"
            selectionFailed=true
        case .unknown:
            selectionMessage="没有收到切换确认，请以当前工作区为准。"
            selectionFailed=true
        }
        selection=nil
    }
}
