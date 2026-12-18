import SwiftUI

enum ChannelSection: String, CaseIterable, Identifiable {
    case connection = "连接设置", workspace = "工作区", history = "最近活动"
    var id:Self {self}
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
    let channel:Channel
    let pid:Int32
    let at:Int64
    let index:Int
    enum CodingKeys:String,CodingKey {case pid,at,index}
    enum Result {case waiting,confirmed,rejected,unknown}
    func result(_ h:Health,now:Int64)->Result {
        guard pid==h.pid else{return .unknown}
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
    var shownChannels:[Channel] {
        Channel.visible(feishu:config?.enabled==true || enabled, wechat:weChatEnabled, expired:weChatAccounts.contains{$0.expired} || !memberIssue.isEmpty)
    }
    var hiddenChannels:[Channel] {Channel.allCases.filter{!shownChannels.contains($0)}}
    func navigate(_ page:Int,section:ChannelSection = .connection) {
        if weChatPairing {return}
        tab=page
        detail=section
        if selection==nil {selectionMessage=""}
    }
    func heartbeat(_ c:Channel)->Health {c == .wechat ? wx.health:health}
    func online(_ c:Channel)->Bool {c == .wechat ? wx.online:workerOnline}
    func configured(_ c:Channel)->Bool {c == .wechat ? wx.bound:config != nil}
    func channelEngine(_ c:Channel)->Engine {c == .wechat ? wx.actual:activeEngine}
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
    func projectList(_ c:Channel)->[Project]? {
        c == .wechat ? wx.profile?.projects:config?.projects
    }
    func currentProject(_ c:Channel)->Project? {
        let h=heartbeat(c)
        guard let list=projectList(c) else {return nil}
        if let idx=h.projectIndex,list.indices.contains(idx) {return list[idx]}
        return list.first{$0.matches(h.project)}
    }
    func projectTitle(_ c:Channel)->String {
        if let p=currentProject(c) {return p.title}
        if !heartbeat(c).project.isEmpty {return heartbeat(c).project}
        return online(c) ? "正在读取":"尚未连接"
    }
    func canSwitch(_ c:Channel)->Bool {
        guard online(c),!heartbeat(c).hasTask,selection==nil,!terminating,
              projectList(c)==projects else{return false}
        return c == .wechat ? !wx.locked:!isLocked
    }
    func selectProject(_ p:Project,in c:Channel){
        guard canSwitch(c),let i=projects.firstIndex(of:p),let dir=(c == .wechat ? wx.profile?.directory:store) else{return}
        let h=heartbeat(c)
        guard h.pid>1 else{return}
        let request=ProjectSelection(channel:c,pid:h.pid,at:time(),index:i)
        selectionFailed=false
        selectionChannel=c
        do {
            try write(request,dir.appendingPathComponent("project-request.json"))
            selection=request
            selectionMessage="正在切换到「"+p.title+"」…"
        }catch{selectionMessage="无法提交切换请求，请检查本机目录权限。";selectionFailed=true}
    }
    func reconcileProject(){
        guard let r=selection else{return}
        let result=r.result(heartbeat(r.channel),now:time())
        switch result {
        case .waiting:return
        case .confirmed:
            selectionMessage=r.channel.title+"已切换到「"+projectTitle(r.channel)+"」。"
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
