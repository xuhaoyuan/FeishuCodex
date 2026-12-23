import AppKit
import Combine
import Foundation
import Darwin

// The primary account retains its original settings, keychain namespace and
// project list. Each additional account has a stable workspace independent of
// the keychain key, which rotates when the same person scans again.
enum MemberAccess: String, Codable {
    case `private`, shared, owner
    var rank:Int {self == .owner ? 2 : self == .shared ? 1 : 0}

    static func requested(sharing:Bool,ownerAccess:Bool)->Self {
        ownerAccess ? .owner : sharing ? .shared : .private
    }
}

enum WeChatMembers {
    static let root=WeChatProfile.root.appendingPathComponent("members")
    static func directory(_ id:UUID)->URL {root.appendingPathComponent(id.uuidString)}
    static func location(_ id:UUID)->URL {directory(id).appendingPathComponent("settings.json")}
    static func workspace(_ id:UUID,name:String="专属工作区")->Project {
        Project(name:name,cwd:directory(id).appendingPathComponent("workspace").path)
    }
    static func defaultWorkspaceName(_ memberName:String)->String {
        memberName.trimmingCharacters(in:.whitespacesAndNewlines)+"的工作区"
    }
    static func validWorkspaceName(_ name:String)->Bool {
        !name.isEmpty && name.count<=48 && name==name.trimmingCharacters(in:.whitespacesAndNewlines) &&
            name.rangeOfCharacter(from:.controlCharacters.union(.newlines))==nil &&
            !name.allSatisfy(\.isNumber)
    }
    static func sameWorkspaceName(_ lhs:String,_ rhs:String)->Bool {
        lhs.trimmingCharacters(in:.whitespacesAndNewlines).compare(
            rhs.trimmingCharacters(in:.whitespacesAndNewlines),options:[.caseInsensitive,.widthInsensitive]) == .orderedSame
    }
    static func workspaceNameIssue(_ name:String,taken:[String])->String? {
        guard validWorkspaceName(name) else {return "工作区名称须为 1 至 48 个字，不能是纯数字或含有控制字符。"}
        guard !taken.contains(where:{sameWorkspaceName($0,name)}) else {return "工作区名称已使用，请换一个名称。"}
        return nil
    }
    static func legacyWorkspaceName(_ memberName:String,taken:[String])->String {
        let base=defaultWorkspaceName(memberName)
        var result=base,index=2
        while taken.contains(where:{sameWorkspaceName(result,$0)}) {
            result=base+" ("+String(index)+")"
            index+=1
        }
        return result
    }
    static func weChatProjects(_ available:[Project])->[Project] {
        var dirs=available
        if dirs.first?.name=="飞书工作区" {dirs[0].name="默认工作区"}
        return dirs
    }
    static func validName(_ name:String)->Bool {
        let clean=name.trimmingCharacters(in:.whitespacesAndNewlines)
        return !clean.isEmpty && clean==name && clean.count<=32 &&
            clean.rangeOfCharacter(from:.controlCharacters)==nil
    }
    // Match the worker's realpath check. URL.standardizedFileURL rewrites
    // /private/tmp to /tmp on macOS even though the latter is a symlink.
    static func canonical(_ path:String)->Bool {
        guard let resolved=realpath(path,nil) else {return false}
        defer {free(resolved)}
        return String(cString:resolved)==path
    }
    static func safeDirectory(_ url:URL)->Bool {
        guard canonical(url.path),
              let a=try? fm.attributesOfItem(atPath:url.path),
              a[.type] as? FileAttributeType == .typeDirectory,
              (a[.ownerAccountID] as? NSNumber)?.uint32Value == getuid(),
              let mode=(a[.posixPermissions] as? NSNumber)?.intValue else {return false}
        return mode & 0o022 == 0
    }
    static func prepare(_ profile:WeChatProfile)throws {
        guard let id=profile.memberID else {throw CocoaError(.fileWriteUnknown)}
        for url in [WeChatProfile.root,root,directory(id),directory(id).appendingPathComponent("workspace"),profile.directory] {
            try secureDir(url)
            guard safeDirectory(url) else {throw CocoaError(.fileWriteNoPermission)}
        }
    }
    // Never grant the directory holding credentials, other member workspaces
    // or runtime state through an alias, a parent, or a nested project.
    static func shareable(_ p:Project)->Bool {
        guard WeChatProfile.valid([p]),canonical(p.cwd) else {return false}
        let candidate=p.cwd.lowercased()+"/"
        let reserved=["AgentLink","FeishuCodex"].map {AppStorage.parent.appendingPathComponent($0).path.lowercased()+"/"}
        var isDirectory:ObjCBool=false
        return !reserved.contains(where:{candidate.hasPrefix($0) || $0.hasPrefix(candidate)}) &&
            fm.fileExists(atPath:p.cwd,isDirectory:&isDirectory) && isDirectory.boolValue
    }
    static func projects(id:UUID,access:MemberAccess,available:[Project],name:String="专属工作区")->[Project] {
        [workspace(id,name:name)] + (access == .private ? [] : weChatProjects(available).filter(shareable))
    }
    // A failed revocation write cannot allow an old, broader settings.json to
    // restart the listener. Keep a separate, restrictive-only recovery flag.
    static func recoveryKey(_ id:UUID)->String {"wechat.member.paused."+id.uuidString}
    // The routing workers cannot read UserDefaults. Put a restrictive marker
    // outside the member directory in case writing its settings failed.
    static func setRecovery(_ paused:Bool,id:UUID) {
        let key=recoveryKey(id)
        let marker=WeChatProfile.root.appendingPathComponent(key)
        if paused {
            UserDefaults.standard.set(true,forKey:key)
            if safeDirectory(WeChatProfile.root) {try? write(true,marker)}
        } else {
            UserDefaults.standard.removeObject(forKey:key)
            if safeDirectory(WeChatProfile.root) { _ = unlink(marker.path) }
        }
    }
    static func read(_ id:UUID)->WeChatProfile? {
        let url=location(id)
        guard safeDirectory(directory(id)),canonical(url.path),
              var p=decode(url,WeChatProfile.self),p.memberID==id,p.memberAccess != nil,
              validName(p.memberName ?? "") else {return nil}
        if UserDefaults.standard.bool(forKey:recoveryKey(id)) {
            p.enabled=false
            p.clearPersonalCodex()
            p.memberAccess = .private
            p.projects=[workspace(id,name:p.memberWorkspaceName ?? defaultWorkspaceName(p.memberName ?? ""))]
            p.renewAccess()
        }
        return p.validAssistantGrant ? p : nil
    }

    enum BindingError:Error {
        case duplicate,wrongMember
    }
    // Never infer identity from the masked UI label. A member can renew a
    // binding for the same account, but cannot transfer its permissions.
    static func checkIdentity(_ candidate:WeChatCredential,target:UUID?,profiles:[WeChatProfile],
                              read:(WeChatProfile)throws->WeChatCredential)throws {
        for p in profiles {
            let saved=try read(p)
            if p.memberID==target {
                guard saved.owner==candidate.owner else {throw BindingError.wrongMember}
            }else if saved.owner==candidate.owner || saved.botId==candidate.botId {
                throw BindingError.duplicate
            }
        }
    }
}

// The sheet owns an unbound account. It never participates in polling,
// navigation, project synchronization or account counts before a saved bind.
@MainActor final class MemberSetup: ObservableObject, Identifiable {
    enum Availability: Equatable {
        case unselected, checking, ready, unavailable(String)

        static func result(_ report: Report, for engine: Engine) -> Self {
            guard report.engine == engine else { return .unavailable("检查结果已过期，请重新检查。") }
            guard report.nodeReady else { return .unavailable("需要安装或更新这台 Mac 的运行环境。") }
            guard !(engine == .codex ? report.codex : report.agy).isEmpty else {
                return .unavailable("这台 Mac 上没有找到 " + engine.title + "，可以请 AI 安装。")
            }
            if report.issues.contains(where: { $0.contains("sandbox-exec") }) {
                return .unavailable("这台 Mac 无法开启成员工作区保护。")
            }
            if report.codexBridgeUnavailable {
                return .unavailable("无法确认 Codex 支持本机连接，请让 AI 检查或更新 Codex CLI。")
            }
            if engine == .antigravity && report.issues.contains(where: { $0.contains("ACP") || $0.contains("隔离成员设置") }) {
                return .unavailable("请先更新 Antigravity，以支持成员工作区保护。")
            }
            guard report.ready, report.issues.isEmpty else {
                return .unavailable("尚未确认 " + engine.title + " 可用，请让 AI 检查安装和登录。")
            }
            return .ready
        }
    }

    let id = UUID()
    @Published var name = "" { didSet { if !issue.isEmpty { issue = "" } } }
    @Published var workspaceName = "" { didSet { if !issue.isEmpty { issue = "" } } }
    @Published private(set) var engine: Engine?
    @Published private(set) var availability: Availability = .unselected
    @Published private(set) var issue = ""
    @Published private(set) var draft: WeChatModel?
    private let inspect: @Sendable (Engine, Paths) -> Report
    private var probe: Task<Void, Never>?
    var ready: Bool { availability == .ready }

    init(inspect: @escaping @Sendable (Engine, Paths) -> Report = { selected, paths in
        Doctor.inspect(node: paths.node, codex: paths.codex, lark: "", verify: true,
                       agy: paths.agy, engine: selected, requireFeishu: false, protectedMember: true)
    }) {
        self.inspect = inspect
    }

    // A preflight cannot open a QR window or change the primary account. The
    // pairing step still performs its own verification immediately before scan.
    func select(_ selected: Engine, in m: Model) {
        guard m.memberSetup === self, draft == nil, !m.terminating else { return }
        probe?.cancel()
        engine = selected
        availability = .checking
        issue = ""
        let paths = m.wx.savedPaths
        probe = Task { [weak self, weak m, inspect] in
            do { try await Task.sleep(nanoseconds: 120_000_000) } catch { return }
            let report = await Task.detached(priority: .userInitiated) { inspect(selected, paths) }.value
            guard !Task.isCancelled, let self, let m, !m.terminating, m.memberSetup === self,
                  self.draft == nil, self.engine == selected else { return }
            if m.wx.savedPaths != paths { self.select(selected, in: m); return }
            self.availability = .result(report, for: selected)
        }
    }

    var cleanName: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }
    var suggestedName: String {
        WeChatMembers.defaultWorkspaceName(cleanName.isEmpty ? "小雨" : cleanName)
    }

    @discardableResult func prepare(in m: Model) -> WeChatModel? {
        guard m.memberSetup === self, draft == nil, !m.terminating else { return nil }
        guard let engine else { issue = "请先选择 Codex 或 Antigravity。"; return nil }
        guard ready else { return nil }
        let clean = workspaceName.trimmingCharacters(in: .whitespacesAndNewlines)
        let title = clean.isEmpty ? suggestedName : clean
        if let problem = m.memberNameIssue(cleanName, workspace: title) {
            issue = problem
            return nil
        }
        issue = ""
        let candidate = WeChatModel(memberID: UUID(), memberName: cleanName, workspaceName: title)
        candidate.engine = engine
        candidate.paths = m.wx.savedPaths
        draft = candidate
        return candidate
    }

    func check(in m: Model) {
        guard m.memberSetup === self, !m.terminating, !m.isBindingWeChat else { return }
        guard ready else { return }
        guard m.wx.bound else { issue = "请先绑定微信主账号。"; return }
        guard let account = draft ?? prepare(in: m), account.engine == engine else { return }
        account.check(.pair, projects: m.projects)
    }

    func back() {
        guard draft?.binding != true, draft?.bound != true else { return }
        if let report = draft?.report, let engine {
            availability = .result(report, for: engine)
        }
        draft?.showingQR = false
        draft?.shutdown()
        draft = nil
        issue = ""
    }

    func cancel(in m: Model) {
        guard m.memberSetup === self, draft?.binding != true else { return }
        probe?.cancel()
        back()
        engine = nil
        availability = .unselected
        m.memberSetup = nil
    }
}

@MainActor extension Model {
    var weChatAccounts:[WeChatModel] {[wx]+members}
    var weChatPairing:Bool {memberSetup != nil || weChatAccounts.contains{$0.pairing || $0.showingQR}}
    var isBindingWeChat:Bool {memberSetup?.draft?.binding == true || weChatAccounts.contains{$0.binding}}
    var weChatEnabled:Bool {weChatAccounts.contains{$0.enabled}}
    var weChatOnline:Bool {weChatAccounts.contains{$0.online}}
    var weChatLocked:Bool {memberSetup != nil || weChatAccounts.contains{$0.locked}}

    func loadMembers(){
        let root=WeChatMembers.root
        guard fm.fileExists(atPath:root.path) else {return}
        guard WeChatMembers.safeDirectory(root),
              let entries=try? fm.contentsOfDirectory(at:root,includingPropertiesForKeys:nil) else {
            memberIssue="成员目录不可读，请检查数据目录权限。";return
        }
        var keys=Set([wx.profile?.key].compactMap{$0})
        var saved=[WeChatProfile]()
        for item in entries.sorted(by:{$0.path<$1.path}) {
            guard let id=UUID(uuidString:item.lastPathComponent),item.lastPathComponent==id.uuidString,
                  fm.fileExists(atPath:WeChatMembers.location(id).path) else {continue}
            guard let p=WeChatMembers.read(id),keys.insert(p.key).inserted else {
                memberIssue="有成员配置无法验证，已保留原文件并跳过连接。";continue
            }
            saved.append(p)
        }
        var loaded=[WeChatModel]()
        var taken=WeChatMembers.weChatProjects(projects).map(\.name)
        // Reserve existing custom names before naming profiles from older builds.
        for p in saved.sorted(by:{$0.memberWorkspaceName != nil && $1.memberWorkspaceName == nil}) {
            guard let id=p.memberID,let name=p.memberName else {continue}
            let title=p.memberWorkspaceName ?? WeChatMembers.legacyWorkspaceName(name,taken:taken)
            var savedProfile=p
            // Upgrading a previously independent primary must not reactivate a dormant grant.
            if savedProfile.usesAssistant && !savedProfile.matchesPrimary(wx.profile) {
                savedProfile.setPersonalCodex(false, primaryKey:nil)
            }
            let member=WeChatModel(memberID:id,memberName:name,workspaceName:title,restored:savedProfile)
            guard member.bound else {memberIssue="有成员配置无法验证，已保留原文件并跳过连接。";continue}
            taken.append(title)
            loaded.append(member)
        }
        members=loaded.sorted{$0.memberName.localizedStandardCompare($1.memberName) == .orderedAscending}
    }
    func observeMembers(){
        memberObservers=members.map { member in
            member.weChatDefaults={ [weak wx] in wx?.bound==true ? wx?.savedPaths:nil }
            return member.objectWillChange.sink { [weak self] _ in self?.objectWillChange.send() }
        }
    }
    func canSwitchMemberEngine(_ member:WeChatModel)->Bool {
        guard let id=member.memberID,let p=member.profile,p.memberID==id,p.memberAccess != nil,
              members.contains(where:{$0===member}),
              !weChatAccounts.contains(where:{$0 !== member && $0.profile?.key==p.key}) else {return false}
        return !terminating && !weChatPairing && !isBindingWeChat && !member.locked &&
            !member.busy && !isSelecting(.wechat,member:member)
    }
    @discardableResult func switchMemberEngine(_ member:WeChatModel,to engine:Engine)->Bool {
        guard canSwitchMemberEngine(member),member.actual != engine else {return false}
        return member.switchEngine(to:engine) { [weak self,weak member] in
            guard let self,let member,self.canSwitchMemberEngine(member) else {return nil}
            return self.projects
        }
    }
    var hasPersonalWechatAssistants: Bool {
        members.contains { $0.profile?.matchesPrimary(wx.profile) == true }
    }
    var primaryCodexAssistant: Bool {
        wx.bound && wx.actual == .codex && wx.enabled && !wx.expired && usesAssistant(.wechat)
    }
    func canChangePersonalCodex(_ member: WeChatModel) -> Bool {
        guard canSwitchMemberEngine(member), member.canChangePersonalCodex else { return false }
        if member.profile?.usesAssistant == true { return true }
        return primaryCodexAssistant && !wx.locked &&
            !members.contains { $0 !== member && WeChatMembers.sameWorkspaceName($0.memberName,member.memberName) }
    }
    func choosePersonalCodex(_ enabled: Bool, for member: WeChatModel) {
        guard canChangePersonalCodex(member), let current=member.profile,
              current.usesAssistant != enabled else { return }
        let primaryKey=wx.profile?.key
        if enabled {
            let text = """
            仅在「\(member.memberName)」是你本人使用的微信时开启。它可按需查看和转达共享工作区中的 Codex 会话。主动跟进和自动代答均默认关闭，需单独开启。

            两个账号都有主账号权限，可能访问工作区以外的文件。项目分工只决定由谁跟进，不会缩小文件权限。收回主账号权限、切换智能体或重新绑定此微信会关闭它的私人助理。
            """
            guard confirm("确认这是我本人的微信并开启私人助理？",text,"确认并开启"),
                  canChangePersonalCodex(member), wx.profile?.key == primaryKey,
                  member.profile?.key == current.key, member.profile?.usesAssistant == false,
                  member.profile?.memberAccessAt == current.memberAccessAt,
                  member.profile?.memberEngineAt == current.memberEngineAt else { return }
        }
        member.changePersonalCodex(enabled, primaryKey:primaryKey)
    }
    private func workspaceNameIssue(_ name:String,excluding:WeChatModel?=nil)->String? {
        let taken=WeChatMembers.weChatProjects(projects).map(\.name) +
            members.compactMap{$0 === excluding ? nil : $0.memberWorkspace?.name}
        return WeChatMembers.workspaceNameIssue(name,taken:taken)
    }
    fileprivate func memberNameIssue(_ name:String,workspace:String)->String? {
        guard WeChatMembers.validName(name) else {return "请输入 1 至 32 个字的成员称呼。"}
        guard !WeChatMembers.sameWorkspaceName(name,"主微信") else {return "「主微信」是主账号的称呼，请换一个称呼。"}
        guard !members.contains(where:{WeChatMembers.sameWorkspaceName($0.memberName,name)}) else {
            return "此成员称呼已使用，请换一个称呼。"
        }
        return workspaceNameIssue(workspace)
    }
    @discardableResult func renameMemberWorkspace(_ member:WeChatModel,name:String)->Bool {
        guard !terminating,member.memberID != nil,members.contains(where:{$0===member}),
              !isSelecting(.wechat,member:member) else {return false}
        let title=name.trimmingCharacters(in:.whitespacesAndNewlines)
        if let problem=workspaceNameIssue(title,excluding:member) {member.issue=problem;return false}
        return member.renameWorkspace(title)
    }
    func removeMember(_ member:WeChatModel) {
        guard members.contains(where:{$0===member}),!terminating,!isBindingWeChat,!member.locked,!member.busy else {return}
        let detail=member.bound ? "将停止此成员的微信服务，删除本机绑定和授权。专属工作区文件保留，不会分配给新成员。":"这位成员尚未绑定微信。"
        guard confirm("移除「"+member.memberName+"」？",detail,"移除成员") else {return}
        member.removeBinding { [weak self] in
            self?.members.removeAll{$0===member}
        }
    }
    @discardableResult func setMemberAccess(_ member:WeChatModel,sharing:Bool,ownerAccess:Bool)->Bool {
        guard !terminating,members.contains(where:{$0===member}) else {return false}
        let access=MemberAccess.requested(sharing:sharing,ownerAccess:ownerAccess)
        if isSelecting(.wechat,member:member), access.rank > (member.profile?.memberAccess ?? .private).rank {return false}
        return member.changeAccess(access,available:projects)
    }
    func syncWeChatProjects(){
        for account in weChatAccounts {account.syncProjects(projects)}
    }
    private func canBind(_ account:WeChatModel)->Bool {
        if let setup=memberSetup {
            guard wx.bound,setup.draft===account,setup.engine==account.engine,!account.bound,let id=account.memberID,
                  !members.contains(where:{$0.memberID==id}),let workspace=account.memberWorkspace else {return false}
            return memberNameIssue(account.memberName,workspace:workspace.name)==nil
        }
        return weChatAccounts.contains(where:{$0===account}) && !isSelecting(.wechat,member:account)
    }
    func bindWeChat(_ account:WeChatModel,credential:WeChatCredential) {
        account.showingQR=false
        guard !terminating,canBind(account),
              !isBindingWeChat,!weChatAccounts.contains(where:{$0.changing}),!account.locked,!account.busy,
              credential.isValid,account.report?.ready==true,account.report?.nodeReady==true,
              account.report?.engine==account.engine else {
            account.issue="绑定未完成。请等其他绑定操作结束后重试。";return
        }
        let saved=weChatAccounts.compactMap{$0.profile}
        let target=account.memberID
        let key=UUID()
        account.binding=true
        account.issue=""
        DispatchQueue.global(qos:.userInitiated).async { [weak self,weak account] in
            let result:Result<Void,Error> = Result {
                try WeChatMembers.checkIdentity(credential,target:target,profiles:saved) { p in
                    try WeChatKeychain.get(p.key,memberID:p.memberID)
                }
                try WeChatKeychain.save(credential,key:key,memberID:target)
            }
            DispatchQueue.main.async { [weak self,weak account] in
                account?.binding=false
                switch result {
                case .failure(WeChatMembers.BindingError.duplicate):
                    account?.issue="该微信或机器人已在此 Mac 绑定，请在原账号中重新扫码。"
                case .failure(WeChatMembers.BindingError.wrongMember):
                    account?.issue=target == nil ? "请用原主账号扫码。更换主账号前请先断开，家人请使用添加成员。":"请用这位成员原来的微信扫码。其他微信请添加为新成员。"
                case .failure:
                    account?.issue="无法核对现有账号或保存授权，请检查本机授权存储后重试。"
                case .success:
                    guard let self,let account,!self.terminating,
                          self.canBind(account),
                          self.weChatAccounts.compactMap({$0.profile?.key})==saved.map({$0.key}) else {
                        WeChatKeychain.remove(key,memberID:target)
                        account?.issue="账号清单已变化，请重新绑定。";return
                    }
                    account.finishBinding(credential,key:key,available:self.projects) { [weak self] savedAccount in
                        guard let self, self.memberSetup?.draft === savedAccount else {return}
                        self.members.append(savedAccount)
                        self.memberSetup=nil
                    }
                }
            }
        }
    }
}
