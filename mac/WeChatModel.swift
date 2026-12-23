import AppKit
import Foundation
import Security
import Combine

// Only the opaque keychain reference, local runtime paths and preferences live here.
struct WeChatProfile: Codable, AssistantPreferences {
    var key: UUID
    var ownerLabel: String
    var engine: Engine
    var node: String
    var bin: String
    var enabled: Bool
    var expired: Bool
    var projects: [Project]
    var memberID: UUID?
    var memberName: String?
    var memberWorkspaceName: String?
    var memberAccess: MemberAccess?
    // The first message eligible for this grant must postdate the change.
    // Keep the original binding timestamp for the WeChat transport cursor.
    var memberAccessAt: Int64?
    // Reject messages queued before an engine switch without changing the
    // access scope. Switching back can then resume that engine's own history.
    var memberEngineAt: Int64?
    // The primary WeChat preferences can supply both executables to members.
    // Only the selected executable is ever sent to a worker.
    var alternateBin: String?
    // Only new bindings opt in. A saved cursor always takes precedence.
    var welcome: Bool?
    // One-shot confirmation token created only when switching engines on a bound account.
    var engineNoticeID: UUID?
    var assistantMode: Bool?
    var assistantModeAt: Int64?
    var assistantFollow: Bool?
    var assistantFollowAt: Int64?
    var assistantAutoReply: Bool?
    // Independent, explicit consent for an additional *personal* WeChat. An
    // owner-level member grant by itself must never opt someone into scanning.
    var personalCodex: Bool?
    var personalPrimaryKey: UUID?
    var personalCodexEligible: Bool {
        guard memberID != nil, memberAccess == .owner, engine == .codex,
              let name = memberName, WeChatMembers.validName(name) else { return false }
        return !WeChatMembers.sameWorkspaceName(name, "主微信")
    }
    var supportsAssistant: Bool {
        if memberID == nil { return memberAccess == nil && personalCodex == nil && personalPrimaryKey == nil }
        return personalCodex == true && personalCodexEligible &&
            personalPrimaryKey != nil && personalPrimaryKey != key
    }
    var validAssistantGrant: Bool {
        if memberID == nil { return personalCodex == nil && personalPrimaryKey == nil }
        if personalCodex == nil {
            return assistantMode == nil && assistantModeAt == nil && personalPrimaryKey == nil &&
                assistantFollow == nil && assistantFollowAt == nil && assistantAutoReply == nil
        }
        return usesAssistant && (assistantModeAt ?? 0) <= time() + 30_000
    }
    mutating func clearPersonalCodex() {
        guard memberID != nil else { return }
        personalCodex = nil
        personalPrimaryKey = nil
        assistantMode = nil
        assistantModeAt = nil
        assistantFollow = nil
        assistantFollowAt = nil
        assistantAutoReply = nil
    }
    func matchesPrimary(_ primary: WeChatProfile?) -> Bool {
        guard usesAssistant, let primary, primary.memberID == nil, primary.engine == .codex,
              primary.usesAssistant, primary.key == personalPrimaryKey else { return false }
        return (assistantModeAt ?? 0) >= (primary.assistantModeAt ?? 0)
    }
    @discardableResult mutating func setPersonalCodex(_ enabled: Bool, primaryKey: UUID?) -> Bool {
        guard memberID != nil, validAssistantGrant, enabled != usesAssistant else { return false }
        if !enabled {
            // Reject queued messages from the old mode without changing history.
            memberEngineAt=Self.nextTimestamp(after:max(memberEngineAt ?? 0,assistantModeAt ?? 0))
            clearPersonalCodex()
            return true
        }
        guard personalCodexEligible, !expired, let primaryKey, primaryKey != key else { return false }
        personalCodex = true
        personalPrimaryKey = primaryKey
        prepareAssistant(reset: true, notBefore: Self.nextTimestamp(after: max(memberAccessAt ?? 0, memberEngineAt ?? 0)))
        return true
    }
    mutating func applyEngine(_ selected:Engine, bin:String, node:String, recordSwitch:Bool) {
        if memberID == nil { prepareAssistant(reset: engine != selected) }
        if engine != selected {
            clearPersonalCodex()
            if recordSwitch { engineNoticeID = UUID() }
        }
        engine = selected
        self.bin = bin
        self.node = node
    }
    mutating func renewAccess() {
        guard memberID != nil else {return}
        memberAccessAt=Self.nextTimestamp(after:memberAccessAt)
    }
    private static func nextTimestamp(after prior:Int64?)->Int64 {
        let now=Int64((Date().timeIntervalSince1970 * 1000).rounded(.up))
        guard let prior,prior>=now,prior<Int64.max else {return now}
        return prior+1
    }
    // Display names are independent of the worker's scope and session history.
    mutating func setProjects(_ dirs:[Project],access:MemberAccess?) {
        if memberAccess != access || projects.map(\.cwd) != dirs.map(\.cwd) {renewAccess()}
        if access != .owner || memberAccess != access { clearPersonalCodex() }
        memberAccess=access
        projects=dirs
    }
    mutating func setWorkspaceName(_ name:String)->Bool {
        guard let id=memberID,projects.first?.cwd==WeChatMembers.workspace(id).cwd,
              WeChatMembers.validWorkspaceName(name) else {return false}
        memberWorkspaceName=name
        projects[0].name=name
        return true
    }
    static let root = file("wechat")
    static let location = root.appendingPathComponent("settings.json")
    var directory: URL { Self.root.appendingPathComponent(key.uuidString) }
    var log: URL { directory.appendingPathComponent("service.log") }
    var status: URL { directory.appendingPathComponent("health.json") }
    var workerEnvironment:[String:String] {
        let search=([node,bin].map{URL(fileURLWithPath:$0).deletingLastPathComponent().path} +
                    ["/opt/homebrew/bin","/usr/local/bin","/usr/bin","/bin","/usr/sbin","/sbin"]).joined(separator:":")
        var env=["PATH":search,"USER":NSUserName(),"LOGNAME":NSUserName(),"HOME":home.path,
            "LANG":"zh_CN.UTF-8","TMPDIR":NSTemporaryDirectory(),"SHELL":"/bin/zsh",
            "AGENTLINK_WECHAT_HOME":directory.path,"AGENTLINK_LOCK_DIR":file("locks").path,
            "FEISHU_CODEX_PARENT":String(getpid())]
        if let id=memberID {env["AGENTLINK_MEMBER_ID"]=id.uuidString}
        return env
    }
    func preferences(_ other:Paths) -> Paths {
        var value=other
        value.node=node
        if engine == .codex {
            value.codex=bin
            if let alternateBin {value.agy=alternateBin}
        } else {
            value.agy=bin
            if let alternateBin {value.codex=alternateBin}
        }
        return value
    }
    static func valid(_ values:[Project]) -> Bool {
        !values.isEmpty && values.allSatisfy {
            $0.cwd.hasPrefix("/") && $0.cwd != "/" &&
            !$0.name.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty &&
            ($0.cwd+$0.name).rangeOfCharacter(from:.controlCharacters)==nil
        }
    }
    private var validMemberScope:Bool {
        guard validAssistantGrant,let id=memberID,let access=memberAccess,
              let first=projects.first,first.cwd==WeChatMembers.workspace(id).cwd,
              WeChatMembers.validWorkspaceName(first.name),memberWorkspaceName==nil || memberWorkspaceName==first.name,
              !projects.dropFirst().contains(where:{WeChatMembers.sameWorkspaceName(first.name,$0.name)}),
              access != .private || projects.count==1 else {return false}
        return projects.dropFirst().allSatisfy(WeChatMembers.shareable)
    }
    func switchingMember(to selected:Engine,verified report:Report,available:[Project])->Self? {
        let executable=selected == .codex ? report.codex:report.agy
        guard memberID != nil,let access=memberAccess,selected != engine,report.engine==selected,report.issues.isEmpty,
              report.nodeReady,report.ready,report.node.hasPrefix("/"),executable.hasPrefix("/") else {return nil}
        var next=self
        // A failed startup check may have delayed syncing the project list.
        // Drop stale grants, but never add a directory during an engine switch.
        if access != .private {
            let allowed=Set(available.map(\.cwd))
            let retained=Array(projects.prefix(1))+projects.dropFirst().filter{allowed.contains($0.cwd)}
            next.setProjects(retained,access:access)
        }
        guard next.validMemberScope else {return nil}
        next.clearPersonalCodex()
        next.engine=selected
        next.bin=executable
        next.node=report.node
        next.engineNoticeID=UUID()
        next.memberEngineAt=Self.nextTimestamp(after:memberEngineAt)
        return next
    }
    func bootData(_ login:WeChatCredential) throws -> Data {
        guard login.isValid, Self.valid(projects), node.hasPrefix("/"),bin.hasPrefix("/"),
              validAssistantGrant, personalCodex != true || (assistantModeAt ?? 0) >= login.boundAt else {
            throw CocoaError(.fileReadCorruptFile)
        }
        if memberID != nil {
            guard validMemberScope else {throw CocoaError(.fileReadCorruptFile)}
        }else if memberAccess != nil || memberName != nil || memberWorkspaceName != nil ||
                 memberAccessAt != nil || memberEngineAt != nil {throw CocoaError(.fileReadCorruptFile)}
        struct Input: Encodable {
            let owner:String, botId:String, token:String, baseURL:String, boundAt:Int64
            let engine:Engine, bin:String, projects:[Project]
            let memberID:String?, memberAccess:MemberAccess?
            let memberAccessAt:Int64?,memberEngineAt:Int64?
            let welcome:Bool?,engineNoticeID:String?
            let assistantMode:Bool?,assistantModeAt:Int64?
            let assistantFollow:Bool?,assistantFollowAt:Int64?,assistantAutoReply:Bool?
            let personalCodex:Bool?,assistantName:String?,assistantProfileKey:String?,personalPrimaryKey:String?
        }
        var prefs=self
        prefs.prepareAssistant(notBefore:login.boundAt)
        let dirs=memberID == nil ? WeChatMembers.weChatProjects(projects):projects
        var bytes=try JSONEncoder().encode(Input(owner:login.owner,botId:login.botId,token:login.token,
            baseURL:login.baseURL,boundAt:login.boundAt,engine:engine,bin:bin,projects:dirs,
            memberID:memberID?.uuidString,memberAccess:memberAccess,
            memberAccessAt:memberID == nil ? nil:max(login.boundAt,memberAccessAt ?? 0),
            memberEngineAt:memberEngineAt.map{max(login.boundAt,$0)},welcome:welcome,
            engineNoticeID:engineNoticeID?.uuidString,
            assistantMode:prefs.assistantMode,assistantModeAt:prefs.assistantModeAt,
            assistantFollow:prefs.assistantFollow,assistantFollowAt:prefs.assistantFollowAt,assistantAutoReply:prefs.assistantAutoReply,
            personalCodex:personalCodex,assistantName:personalCodex == true ? memberName:nil,
            assistantProfileKey:engine == .codex && (memberID == nil || personalCodex == true) ? key.uuidString:nil,
            personalPrimaryKey:personalPrimaryKey?.uuidString))
        bytes.append(10)
        guard bytes.count <= 1024*1024 else {throw CocoaError(.fileWriteOutOfSpace)}
        return bytes
    }
}

enum WeChatKeychain {
    private static func query(_ key:UUID,memberID:UUID?)->[String:Any] {
        [kSecClass as String:kSecClassGenericPassword,
         kSecAttrService as String:"local.feishu.codex.mac.wechat"+(memberID.map{".member."+$0.uuidString} ?? ""),
         kSecAttrAccount as String:key.uuidString,
         kSecAttrSynchronizable as String:false]
    }
    static func save(_ login:WeChatCredential,key:UUID,memberID:UUID?=nil)throws {
        guard login.isValid else {throw CocoaError(.fileWriteUnknown)}
        var q=query(key,memberID:memberID)
        q[kSecAttrLabel as String]="AgentLink · 微信"
        q[kSecValueData as String]=try JSONEncoder().encode(login)
        guard SecItemAdd(q as CFDictionary,nil)==errSecSuccess else {throw CocoaError(.fileWriteNoPermission)}
    }
    static func get(_ key:UUID,memberID:UUID?=nil)throws -> WeChatCredential {
        try WeChatVault(root:store,key:key,memberID:memberID).resolve {
            try keychainLogin(key,memberID:memberID)
        }
    }
    private static func keychainLogin(_ key:UUID,memberID:UUID?)throws -> WeChatCredential {
        var q=query(key,memberID:memberID)
        q[kSecReturnData as String]=true
        q[kSecMatchLimit as String]=kSecMatchLimitOne
        var item:CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary,&item)==errSecSuccess, let data=item as? Data,
              let value=try? JSONDecoder().decode(WeChatCredential.self,from:data),value.isValid
        else {throw CocoaError(.fileReadNoPermission)}
        return value
    }
    static func usesLocalFile(_ profile:WeChatProfile)->Bool {
        let vault=WeChatVault(root:store,key:profile.key,memberID:profile.memberID)
        return (try? vault.enabled()) == true
    }
    static func setLocalFile(_ enabled:Bool,profile:WeChatProfile,
                             ready:@escaping @MainActor (Bool)->Void) {
        DispatchQueue.global(qos:.userInitiated).async {
            let vault=WeChatVault(root:store,key:profile.key,memberID:profile.memberID)
            let result=Result<Void,Error> {
                try vault.change(toLocal:enabled) {
                    let login=try keychainLogin(profile.key,memberID:profile.memberID)
                    // A Keychain dialog may have outlived this account's binding.
                    let url=profile.memberID.map(WeChatMembers.location) ?? WeChatProfile.location
                    guard let saved=decode(url,WeChatProfile.self),saved.key==profile.key,
                          saved.memberID==profile.memberID,saved.ownerLabel==login.ownerSuffix
                    else {throw CocoaError(.fileReadCorruptFile)}
                    return login
                }
            }
            DispatchQueue.main.async {ready((try? result.get()) != nil)}
        }
    }
    // SecItemCopyMatching may wait for a person at the Mac. Keep the menu
    // and the independent Feishu connection responsive during that wait.
    static func prepare(_ profile:WeChatProfile,
                        read:((UUID)throws->WeChatCredential)? = nil,
                        ready:@escaping @MainActor (Data?)->Void) {
        DispatchQueue.global(qos:.userInitiated).async {
            let input=try? profile.bootData(read?(profile.key) ?? get(profile.key,memberID:profile.memberID))
            DispatchQueue.main.async {ready(input)}
        }
    }
    @discardableResult static func remove(_ key:UUID,memberID:UUID?=nil)->Bool{
        do {try WeChatVault(root:store,key:key,memberID:memberID).remove()} catch {return false}
        let status=SecItemDelete(query(key,memberID:memberID) as CFDictionary)
        return status==errSecSuccess || status==errSecItemNotFound
    }
}

@MainActor final class WeChatModel:ObservableObject {
    let memberID:UUID?
    let memberName:String
    @Published private var draftWorkspaceName:String
    var memberWorkspace:Project? {
        memberID.map{WeChatMembers.workspace($0,name:profile?.memberWorkspaceName ?? draftWorkspaceName)}
    }
    private var location:URL {memberID.map(WeChatMembers.location) ?? WeChatProfile.location}
    var sharing:Bool {memberID != nil && (profile?.memberAccess ?? .private) != .private}
    var ownerAccess:Bool {memberID != nil && profile?.memberAccess == .owner}
    var sharedProjects:[Project] {sharing ? Array((profile?.projects ?? []).dropFirst()):[]}
    @Published private(set) var profile:WeChatProfile?
    @Published private(set) var pairing=false
    @Published var binding=false
    @Published var engine:Engine = .codex
    @Published private(set) var pendingEngine:Engine?
    @Published var paths=Paths()
    var weChatDefaults:(()->Paths?)?
    // Do not run unsaved edits from the primary account's path fields when
    // a different member starts or reconnects. Legacy profiles have one bin.
    var savedPaths:Paths {
        guard let p=profile else {return paths}
        var defaults=paths
        if memberID==nil {
            if p.engine == .codex {defaults.agy=originalAlternate}
            else {defaults.codex=originalAlternate}
        }
        return p.preferences(defaults)
    }
    private var memberPaths:Paths {
        var value=savedPaths
        if let defaults=weChatDefaults?() {
            if !defaults.node.isEmpty {value.node=defaults.node}
            if !defaults.codex.isEmpty {value.codex=defaults.codex}
            if !defaults.agy.isEmpty {value.agy=defaults.agy}
        }
        return value
    }
    private var alternatePath:String {engine == .codex ? paths.agy:paths.codex}
    private var originalAlternate=""
    @Published var health=Health()
    @Published var report:Report?
    @Published var events:[Activity]=[]
    @Published private(set) var readingLogin=false
    @Published var checking=false
    @Published var changing=false
    @Published var showingQR=false
    @Published var issue=""
    @Published var note=""
    @Published var copied=false
    private var worker:Process?
    private var afterStop:(()->Void)?
    private var retryAt:Date?
    private var pendingProjects:[Project]?
    private var failedLoginKey: UUID?
    private static let storageIssue="授权存储切换失败，请检查钥匙串授权和本机文件权限。"
    private var closing=false
    private var version=0
    var bound:Bool {profile != nil}
    var actual:Engine {profile?.engine ?? engine}
    var enabled:Bool {profile?.enabled==true}
    var expired:Bool {profile?.expired==true}
    var dirty:Bool {
        guard let p=profile else {return false}
        return p.engine != engine || p.node != paths.node || p.bin != (engine == .codex ? paths.codex : paths.agy) ||
            (memberID==nil && originalAlternate != alternatePath)
    }
    var online:Bool {worker?.isRunning==true && health.connection=="online" && time()-health.updatedAt<65000}
    var busy:Bool {worker?.isRunning==true && health.hasTask}
    var locked:Bool {checking || changing || binding || readingLogin || showingQR || closing}
    func changeLocalStorage(_ enabled: Bool) {
        guard let p=profile,!locked,!busy,!expired else {return}
        let detail = enabled
            ? "首次复制可能需要允许访问钥匙串。此后启动和更新从本机文件读取这个微信的授权，原钥匙串记录保留用于恢复。密钥和密文分开保存在当前 Mac 账户下，有相同文件访问权限的程序可能同时读取两者。"
            : "将先验证钥匙串中的原授权，再移除本机文件副本。以后启动时可能再次请求钥匙串访问。"
        guard confirm(enabled ? "将这个微信的授权保存在本机文件？" : "恢复从钥匙串读取？",
                      detail, enabled ? "保存到本机" : "恢复钥匙串"),
              !locked,!busy,!expired,profile?.key==p.key else {return}
        changing=true
        WeChatKeychain.setLocalFile(enabled,profile:p) { [weak self] success in
            guard let self else {return}
            self.changing=false
            guard !self.closing,let saved=self.profile,saved.key==p.key else {return}
            if success {
                let shouldRetry=self.failedLoginKey==p.key && saved.enabled && !saved.expired &&
                    self.worker==nil && self.pendingProjects==nil && self.retryAt==nil && !self.locked
                if shouldRetry || self.issue==Self.storageIssue {self.issue=""}
                self.note=enabled ? "已保存授权，以后启动从本机加密文件读取。" : "已恢复从钥匙串读取授权。"
                if shouldRetry {self.start(saved)}
            } else {
                self.issue=Self.storageIssue
            }
        }
    }
    var label:String {
        if binding {return "正在核对微信"}
        if readingLogin {return "正在读取微信授权"}
        if changing {return "切换中"}
        if expired {return "授权过期"}
        if !bound {return "未绑定"}
        if !enabled {return "已暂停"}
        if busy, let text=health.taskText {return text}
        if online {return "已连接"}
        if retryAt != nil || health.connection=="connecting" && health.lastEvent=="wechat_retry" {return "正在重连"}
        if !issue.isEmpty {return "需检查"}
        return "连接中"
    }
    var visibleAgentFailure:AgentFailure? {
        issue.isEmpty && !expired ? health.agentFailure(for:actual) : nil
    }
    var problem:String {
        if !issue.isEmpty {return issue}
        if expired {return "微信授权失效，请重新扫码。"}
        if let failure=visibleAgentFailure {return failure.message.detail}
        let problem=isAssistantFailure(health.lastError) ||
            ["wechat_retry","wechat_error","send_error","writer_busy","turn_error","file_error"].contains(health.lastError)
        return problem ? activityText(health.lastError,wechat:true) ?? "" : ""
    }
    var workspace:String {health.project.isEmpty ? (memberWorkspace?.name ?? "默认工作区"):health.project}
    init(memberID:UUID?=nil,memberName:String="",workspaceName:String?=nil,restored:WeChatProfile?=nil) {
        self.memberID=memberID
        self.memberName=memberName
        draftWorkspaceName=workspaceName ?? WeChatMembers.defaultWorkspaceName(memberName)
        let saved=memberID == nil ? decode(WeChatProfile.location,WeChatProfile.self):restored
        if var p=saved,p.memberID==memberID,p.validAssistantGrant,
           memberID == nil ? (p.memberAccess==nil && p.memberName==nil && p.memberWorkspaceName==nil &&
                              p.memberAccessAt==nil && p.memberEngineAt==nil) : p.memberAccess != nil {
            if memberID != nil && !p.setWorkspaceName(p.memberWorkspaceName ?? draftWorkspaceName) {
                issue="成员工作区名称或路径无效，请检查成员配置。";return
            }
            p.prepareAssistant()
            profile=p
        }
        if let p=profile {
            engine=p.engine;paths=p.preferences(Paths());events=readEvents(p.log,wechat:true)
            originalAlternate=alternatePath
        }else if fm.fileExists(atPath:location.path){
            issue="微信配置不可读，已保留原文件。请先检查数据目录。"
        }
    }
    private func allowed(_ available:[Project],access:MemberAccess?=nil)->[Project] {
        guard let memberID,let workspace=memberWorkspace else {return available}
        return WeChatMembers.projects(id:memberID,access:access ?? profile?.memberAccess ?? .private,
                                      available:available,name:workspace.name)
    }
    @discardableResult func renameWorkspace(_ name:String)->Bool {
        readHealth()
        guard let id=memberID,!locked,!busy,pendingProjects==nil else {
            issue="请等这位成员的任务或连接操作结束后再改名。";return false
        }
        guard WeChatMembers.validWorkspaceName(name) else {issue="工作区名称无效。";return false}
        guard var p=profile else {
            draftWorkspaceName=name;issue="";return true
        }
        guard p.memberID==id,p.setWorkspaceName(name) else {issue="成员工作区配置无效。";return false}
        if profile?.memberWorkspaceName==name {issue="";return true}
        do {
            try WeChatMembers.prepare(p)
            try write(p,location)
        }catch {issue="无法保存工作区名称，原名称保持不变。";return false}
        profile=p;issue="";note=""
        stop {
            self.health=Health()
            if p.enabled && !p.expired && self.pendingProjects==nil {self.start(p)}
        }
        return true
    }
    func begin(paths defaults:Paths,projects:[Project]) {
        paths=profile?.preferences(defaults) ?? defaults
        originalAlternate=alternatePath
        guard let p=profile else {return}
        if !p.enabled || p.expired {
            if memberID != nil {syncProjects(projects)}
            return
        }
        check(.restore,projects:projects)
    }
    // Keep the old listener and saved profile until the target CLI is verified.
    // A revocation or shutdown increments version and invalidates a late result.
    func switchEngine(to selected:Engine,available:@escaping ()->[Project]?)->Bool {
        readHealth()
        guard let id=memberID,let p=profile,p.memberID==id,p.memberAccess != nil,
              selected != p.engine,!locked,!busy,pendingProjects==nil else {return false}
        let target=memberPaths,request=version
        pendingEngine=selected;checking=true;issue="";note=""
        DispatchQueue.global(qos:.userInitiated).async { [weak self] in
            let result=Doctor.inspect(node:target.node,codex:target.codex,lark:"",verify:true,
                                      agy:target.agy,engine:selected,requireFeishu:false,protectedMember:p.memberAccess != .owner)
            DispatchQueue.main.async { [weak self] in
                guard let self,!self.closing,self.version==request,self.pendingEngine==selected else {return}
                self.pendingEngine=nil;self.checking=false;self.report=result
                self.readHealth()
                guard let current=self.profile,current.key==p.key,current.memberID==id,
                      current.engine==p.engine,current.memberAccess==p.memberAccess,
                      current.memberAccessAt==p.memberAccessAt,current.projects==p.projects,
                      self.pendingProjects==nil,!self.locked,!self.busy,let projects=available() else {
                    self.issue="任务或工作区状态已变化，未切换智能体。请稍后重试。";return
                }
                guard let next=current.switchingMember(to:selected,verified:result,available:projects) else {
                    self.issue="未切换智能体。"+(result.issues.first ?? "请检查成员工作区和智能体配置。");return
                }
                do {
                    try WeChatMembers.prepare(next)
                    try write(next,self.location)
                } catch {
                    self.issue="无法保存智能体选择，已保留原设置。";return
                }
                self.profile=next;self.engine=selected;self.paths=next.preferences(target)
                self.issue=""
                self.note="已切换到 "+selected.title+"。"+(current.usesAssistant ? "此微信的私人助理已关闭。":"")+(next.memberAccessAt==current.memberAccessAt
                    ? "各智能体的会话分别保留。":"已移除失效的共享目录，并重开成员会话。")
                self.stop {
                    self.health=Health()
                    if next.enabled && !next.expired && self.pendingProjects==nil {self.start(next)}
                }
            }
        }
        return true
    }
    enum Action {case inspect,pair,restore,apply,resume}
    func check(_ action:Action = .inspect, projects:[Project]) {
        guard !locked,!busy,memberID==nil || action != .apply else {return}
        if !bound && fm.fileExists(atPath:location.path) {
            issue="已有微信配置无法识别，请先检查数据目录。";return
        }
        let saved=action == .restore || action == .resume
        let selected:Engine=saved || memberID != nil ? actual:engine
        let target=memberID != nil ? memberPaths : saved ? savedPaths:paths
        let protectedMember=memberID != nil && !ownerAccess
        checking=true;pairing=action == .pair;issue="";note=""
        let request=version
        DispatchQueue.global(qos:.userInitiated).async { [weak self] in
            let r=Doctor.inspect(node:target.node,codex:target.codex,lark:"",verify:true,
                                 agy:target.agy,engine:selected,requireFeishu:false,protectedMember:protectedMember)
            DispatchQueue.main.async { [weak self] in
                guard let self=self,!self.closing,self.version==request else {return}
                self.checking=false;self.pairing=false
                self.report=r
                let alternate=selected == .codex ? r.agy:r.codex
                if self.memberID==nil && action == .apply && selected==self.actual &&
                    alternate.isEmpty && !self.alternatePath.isEmpty &&
                    self.alternatePath != self.originalAlternate {
                    self.issue="另一智能体的程序路径无效，请选择可执行文件或将路径留空。"
                    return
                }
                let keepDraft=saved && self.dirty
                if !keepDraft {
                    if !r.node.isEmpty {self.paths.node=r.node}
                    if !r.agy.isEmpty {self.paths.agy=r.agy}
                    if !r.codex.isEmpty {self.paths.codex=r.codex}
                }
                guard r.issues.isEmpty,r.ready,r.nodeReady else {
                    self.issue=r.issues.first ?? "请检查智能体登录状态。"
                    return
                }
                guard saved || selected==self.engine else {return}
                switch action {
                case .inspect:self.note=selected.title+" 已登录，账号权限和额度以实际任务为准。"
                case .pair:self.showingQR=true
                case .apply,.restore,.resume:
                    guard var p=self.profile,!p.expired else {return}
                    p.applyEngine(selected,bin:selected == .codex ? r.codex:r.agy,node:r.node,recordSwitch:action == .apply)
                    if self.memberID==nil && !keepDraft {
                        p.alternateBin=alternate
                        self.paths=p.preferences(self.paths)
                    }
                    if action == .resume {p.enabled=true}
                    let dirs=self.allowed(self.pendingProjects ?? projects)
                    p.setProjects(dirs,access:p.memberAccess)
                    self.replace(p)
                }
            }
        }
    }
    func finishBinding(_ credential:WeChatCredential,key:UUID,available:[Project],onSaved:((WeChatModel)->Void)?=nil) {
        let selected=allowed(available)
        guard credential.isValid,let r=report,r.ready,r.nodeReady,r.engine==engine,
              memberID == nil || actual==engine,WeChatProfile.valid(selected),!busy,!locked else {
            WeChatKeychain.remove(key,memberID:memberID)
            issue="绑定未完成，请重新检查连接。";return
        }
        var next=WeChatProfile(key:key,ownerLabel:credential.ownerSuffix,engine:engine,node:r.node,
                  bin:engine == .codex ? r.codex:r.agy,enabled:true,expired:false,projects:selected,
                  memberID:memberID,memberName:memberID == nil ? nil:memberName,
                  memberWorkspaceName:memberWorkspace?.name,
                  memberAccess:memberID == nil ? nil:profile?.memberAccess ?? .private,
                  memberAccessAt:memberID == nil ? nil:credential.boundAt,
                  alternateBin:memberID == nil ? (engine == .codex ? r.agy:r.codex):nil,
                  welcome:profile == nil ? true:nil,
                  engineNoticeID:profile != nil && profile?.engine != engine ? UUID():nil)
        if memberID == nil { next.prepareAssistant(reset:true, notBefore:credential.boundAt) }
        replace(next,newKey:true,onSaved:onSaved)
    }

    // Write the new scope before waiting for the previous listener to exit.
    // A quit during that wait must not resurrect a grant on the next launch.
    @discardableResult func changeAccess(_ access:MemberAccess,available:[Project])->Bool {
        guard let id=memberID,var p=profile,let previous=p.memberAccess,
              !changing,!binding,!showingQR,!closing else {return false}
        readHealth()
        let dirs=allowed(available,access:access)
        let reducing=access.rank < previous.rank ||
            !Set(p.projects.map{$0.cwd}).isSubset(of:Set(dirs.map{$0.cwd}))
        guard reducing || (!locked && !busy) else {issue="请等待成员任务结束后再开放工作区。";return false}
        guard p.memberID==id else {return false}
        if p.memberAccess==access && p.projects==dirs {return true}
        p.setProjects(dirs,access:access)
        pendingProjects=nil
        do {
            try WeChatMembers.prepare(p)
            try write(p,location)
        }catch {
            if reducing {
                p.clearPersonalCodex()
                p.enabled=false;p.memberAccess = .private;p.projects=Array(dirs.prefix(1))
                profile=p
                WeChatMembers.setRecovery(true,id:id)
                stop {}
                issue="无法保存权限，已暂停成员并关闭共享。请检查目录权限后重新连接。"
            }else {issue="无法保存成员权限，原设置保持不变。"}
            return false
        }
        WeChatMembers.setRecovery(false,id:id)
        profile=p
        issue="";note=""
        stop {
            self.health=Health()
            if p.enabled && !p.expired {self.start(p)}
        }
        return true
    }
    func pause() {
        guard var p=profile,!locked,!busy else {return}
        p.enabled=false;replace(p)
    }
    func syncProjects(_ projects:[Project]){
        pendingProjects=nil
        let dirs=allowed(projects)
        guard var p=profile,p.projects != dirs,!closing else {return}
        readHealth()
        let shrinking=memberID != nil && !Set(p.projects.map{$0.cwd}).isSubset(of:Set(dirs.map{$0.cwd}))
        if (busy || locked) && (!shrinking || changing || binding || showingQR) {
            pendingProjects=projects
            issue="微信仍使用上次的工作区清单，空闲后将自动同步。"
            return
        }
        if let access=p.memberAccess {
            changeAccess(access,available:projects)
        }else {
            p.projects=dirs;replace(p)
        }
    }
    func unlink(){
        guard memberID==nil,bound,!busy,!locked,confirm("断开此微信？","这会停止本机主微信服务，删除该绑定的本机授权。可在手机微信插件中解除授权。其他成员、飞书和项目文件保持原样。","断开微信") else {return}
        removeBinding {}
    }
    func removeBinding(_ done:@escaping ()->Void){
        readHealth()
        guard !busy,!locked else {issue="请等待当前微信任务结束。";return}
        guard let old=profile else {done();return}
        if let id=memberID {
            // If the app closes during shutdown or keychain removal fails,
            // the old grant must not restart on the next launch.
            WeChatMembers.setRecovery(true,id:id)
            var paused=old
            paused.clearPersonalCodex()
            paused.enabled=false;paused.memberAccess = .private
            paused.projects=Array(old.projects.prefix(1));paused.renewAccess()
            profile=paused;pendingProjects=nil
            try? write(paused,location)
        }
        stop {
            guard WeChatKeychain.remove(old.key,memberID:self.memberID) else {
                self.issue="无法删除本机微信授权，请重试。";return
            }
            do {
                try fm.removeItem(at:self.location)
                if let id=self.memberID {WeChatMembers.setRecovery(false,id:id)}
                self.profile=nil;self.pendingProjects=nil;self.health=Health();self.events=[];self.note="已断开微信。";self.issue=""
                done()
            }catch {self.issue="本机授权已删除，未能移除微信设置。"}
        }
    }
    var canChangeAssistant: Bool {
        profile?.usesAssistant == true && !locked && !busy && pendingProjects == nil
    }
    func setAssistantOption(_ option: AssistantOption, _ value: Bool) {
        readHealth()
        guard canChangeAssistant, var next=profile, next.setAssistantOption(option, value) else { return }
        saveAssistant(next)
    }
    var canChangePersonalCodex: Bool {
        guard memberID != nil, let profile, !locked, !busy else { return false }
        return profile.usesAssistant || (profile.personalCodexEligible && !expired &&
            profile.engine == engine && pendingProjects == nil)
    }
    func changePersonalCodex(_ enabled: Bool, primaryKey: UUID?) {
        readHealth()
        guard canChangePersonalCodex, var next=profile,
              next.setPersonalCodex(enabled,primaryKey:primaryKey) else { return }
        saveAssistant(next)
    }
    private func saveAssistant(_ next: WeChatProfile) {
        // Revoke on disk first, as with a change to a member's access.
        do {
            if memberID != nil { try WeChatMembers.prepare(next) }
            try write(next, location)
        }
        catch { issue="无法保存微信助理设置，请检查配置目录权限。"; return }
        profile=next
        issue="";note=""
        stop {
            if next.enabled && !next.expired && self.pendingProjects == nil { self.start(next) }
        }
    }
    private func replace(_ p:WeChatProfile,newKey:Bool=false,onSaved:((WeChatModel)->Void)?=nil){
        readHealth()
        guard !busy,!changing,!closing,WeChatProfile.valid(p.projects) else {
            if newKey {WeChatKeychain.remove(p.key,memberID:p.memberID)}
            else if busy && p.projects != profile?.projects {pendingProjects=p.projects}
            issue="请等待当前微信任务结束。";return
        }
        let prior=profile
        stop {
            do {
                try secureDir(WeChatProfile.root)
                if p.memberID != nil {try WeChatMembers.prepare(p)}else{try secureDir(p.directory)}
                let workspace=home.appendingPathComponent("Projects/FeishuWorkspace")
                if p.projects.first?.cwd==workspace.path {try secureDir(workspace)}
                try write(p,self.location)
            }catch{
                if newKey {WeChatKeychain.remove(p.key,memberID:p.memberID)}
                self.issue="无法保存微信配置。"
                if self.memberID==nil,let old=prior,old.enabled,!old.expired {
                    if old.projects==p.projects {self.start(old)}
                    else {self.issue="工作区清单未能保存，微信已停止。检查目录权限后请重新连接。"}
                }
                return
            }
            if let id=p.memberID {WeChatMembers.setRecovery(false,id:id)}
            if let pending=self.pendingProjects,self.allowed(pending)==p.projects {self.pendingProjects=nil}
            self.profile=p;self.issue="";self.note=""
            if self.memberID==nil {self.originalAlternate=p.alternateBin ?? self.originalAlternate}
            if newKey,let old=prior,old.key != p.key,!WeChatKeychain.remove(old.key,memberID:self.memberID) {
                self.issue="已换绑，原授权仍保留在本机。请在旧微信中解除授权。"
            }
            onSaved?(self)
            if p.enabled && !p.expired && self.pendingProjects == nil {self.start(p)}
        }
    }
    private func stop(_ done:@escaping ()->Void) {
        version+=1;checking=false;pendingEngine=nil;pairing=false;readingLogin=false;retryAt=nil;changing=true
        let finish={ [weak self] in
            guard let self=self,!self.closing else{return}
            self.changing=false;done()
        }
        if let task=worker,task.isRunning {
            afterStop=finish;task.terminate()
            if memberID != nil {
                DispatchQueue.main.asyncAfter(deadline:.now()+6) { [weak self] in
                    guard let self,self.worker===task,task.isRunning else {return}
                    _=kill(task.processIdentifier,SIGKILL)
                }
            }
        }
        else {worker=nil;finish()}
    }
    private func start(_ p:WeChatProfile){
        guard !closing,!readingLogin,worker==nil,p.enabled,!p.expired,p.memberID==memberID else {return}
        let request=version
        readingLogin=true
        WeChatKeychain.prepare(p) { [weak self] input in
            guard let self,!self.closing,self.version==request else{return}
            self.readingLogin=false
            guard let saved=self.profile,saved.key==p.key,saved.enabled,!saved.expired,
                  saved.engine==p.engine,saved.memberEngineAt==p.memberEngineAt,
                  saved.assistantMode==p.assistantMode,saved.assistantModeAt==p.assistantModeAt,
                  saved.assistantFollow==p.assistantFollow,saved.assistantFollowAt==p.assistantFollowAt,
                  saved.assistantAutoReply==p.assistantAutoReply,
                  saved.personalCodex==p.personalCodex,saved.personalPrimaryKey==p.personalPrimaryKey,
                  saved.memberAccess==p.memberAccess,saved.memberAccessAt==p.memberAccessAt,saved.projects==p.projects,
                  self.worker==nil,self.pendingProjects==nil else{return}
            guard let input else {
                self.failedLoginKey=p.key
                self.issue="无法读取微信授权。请检查本机授权存储后重新连接。";return
            }
            self.failedLoginKey=nil
            self.launch(p,input:input)
        }
    }
    private func launch(_ p:WeChatProfile,input:Data){
        let proc=Process()
        proc.executableURL=URL(fileURLWithPath:p.node)
        proc.arguments=[bundle.resourceURL!.appendingPathComponent("Bridge/wechat-main.mjs").path]
        proc.currentDirectoryURL=p.directory
        proc.environment=p.workerEnvironment
        let pipe=Pipe()
        proc.standardInput=pipe
        proc.standardOutput=FileHandle.nullDevice;proc.standardError=FileHandle.nullDevice
        proc.terminationHandler={ [weak self] task in DispatchQueue.main.async{self?.ended(task)} }
        do {
            health=Health();health.connection="connecting";worker=proc
            try proc.run()
            let fd=pipe.fileHandleForWriting
            _=fcntl(fd.fileDescriptor,F_SETNOSIGPIPE,1)
            DispatchQueue.global(qos:.userInitiated).async {
                defer {try? fd.close()}
                try? fd.write(contentsOf:input)
            }
        }catch{worker=nil;issue="微信服务无法启动，请检查程序路径。"}
    }
    private func ended(_ proc:Process){
        guard worker===proc else {return}
        readHealth()
        worker=nil;health.connection="offline";health.activity="idle"
        if let finish=afterStop {afterStop=nil;finish();return}
        guard !closing,var p=profile,p.enabled else {return}
        if proc.terminationReason == .exit && proc.terminationStatus==23 || health.lastError=="wechat_expired" {
            p.enabled=false;p.expired=true;profile=p
            try? write(p,location)
            issue="微信授权已过期，请重新扫码。"
        }else{
            issue="微信连接断开，稍后自动重连。";retryAt=Date().addingTimeInterval(20)
        }
    }
    private func readHealth(){
        guard let task=worker,let p=profile,let h=decode(p.status,Health.self),h.pid==task.processIdentifier,
              h.engine==p.engine || h.engine==nil else {return}
        if h != health {
            health=h;events=readEvents(p.log,wechat:true)
            if online && issue=="微信连接断开，稍后自动重连。" {issue=""}
        }
    }
    func tick(){
        readHealth()
        // The worker durably records the intent in its cursor before polling.
        // Retire the bootstrap flag after handoff, even if the cursor is later lost.
        if online,!locked,!closing,var current=profile,current.welcome==true || current.engineNoticeID != nil,
           fm.fileExists(atPath:current.directory.appendingPathComponent("cursor.json").path) {
            current.welcome=nil
            current.engineNoticeID=nil
            if (try? write(current,location)) != nil {profile=current}
        }
        if let list=pendingProjects,!busy,!locked {
            syncProjects(list)
            return
        }
        if let retry=retryAt,Date()>=retry,!locked,worker==nil,let p=profile,p.enabled {
            retryAt=nil;start(p)
        }
    }
    func interrupt(){
        guard busy,health.canInterrupt,let p=profile else {return}
        do {try write(["pid":Int64(health.pid),"at":time()],p.directory.appendingPathComponent("stop-request.json"))}
        catch{issue="中断请求发送失败。"}
    }
    func shutdown(){
        version+=1;closing=true;retryAt=nil;afterStop=nil
        if let p=worker,p.isRunning {
            p.terminate()
        }
    }
    func waitForExit(){
        if let p=worker,p.isRunning {
            for _ in 0..<55 {if !p.isRunning{break};Thread.sleep(forTimeInterval:0.1)}
            if memberID != nil && p.isRunning {_=kill(p.processIdentifier,SIGKILL)}
        }
    }
}
