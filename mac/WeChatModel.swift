import AppKit
import Foundation
import Security
import Combine

// Only the opaque keychain reference, local runtime paths and preferences live here.
struct WeChatProfile: Codable {
    var key: UUID
    var ownerLabel: String
    var engine: Engine
    var node: String
    var bin: String
    var enabled: Bool
    var expired: Bool
    var projects: [Project]
    static let root = file("wechat")
    static let location = root.appendingPathComponent("settings.json")
    var directory: URL { Self.root.appendingPathComponent(key.uuidString) }
    var log: URL { directory.appendingPathComponent("service.log") }
    var status: URL { directory.appendingPathComponent("health.json") }
    func preferences(_ other:Paths) -> Paths {
        var value=other
        value.node=node
        if engine == .codex {value.codex=bin} else {value.agy=bin}
        return value
    }
    static func valid(_ values:[Project]) -> Bool {
        !values.isEmpty && values.allSatisfy {
            $0.cwd.hasPrefix("/") && $0.cwd != "/" &&
            !$0.name.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty &&
            ($0.cwd+$0.name).rangeOfCharacter(from:.controlCharacters)==nil
        }
    }
    func bootData(_ login:WeChatCredential) throws -> Data {
        guard login.isValid, Self.valid(projects), node.hasPrefix("/"),bin.hasPrefix("/") else {
            throw CocoaError(.fileReadCorruptFile)
        }
        struct Input: Encodable {
            let owner:String, botId:String, token:String, baseURL:String, boundAt:Int64
            let engine:Engine, bin:String, projects:[Project]
        }
        var dirs=projects
        if dirs[0].name=="飞书工作区" {dirs[0].name="默认工作区"}
        var bytes=try JSONEncoder().encode(Input(owner:login.owner,botId:login.botId,token:login.token,
            baseURL:login.baseURL,boundAt:login.boundAt,engine:engine,bin:bin,projects:dirs))
        bytes.append(10)
        guard bytes.count <= 1024*1024 else {throw CocoaError(.fileWriteOutOfSpace)}
        return bytes
    }
}

enum WeChatKeychain {
    private static func query(_ key:UUID)->[String:Any] {
        [kSecClass as String:kSecClassGenericPassword,
         kSecAttrService as String:"local.feishu.codex.mac.wechat",
         kSecAttrAccount as String:key.uuidString,
         kSecAttrSynchronizable as String:false]
    }
    static func save(_ login:WeChatCredential,key:UUID)throws {
        guard login.isValid else {throw CocoaError(.fileWriteUnknown)}
        var q=query(key)
        q[kSecAttrLabel as String]="AgentLink · 微信"
        q[kSecValueData as String]=try JSONEncoder().encode(login)
        guard SecItemAdd(q as CFDictionary,nil)==errSecSuccess else {throw CocoaError(.fileWriteNoPermission)}
    }
    static func get(_ key:UUID)throws -> WeChatCredential {
        var q=query(key)
        q[kSecReturnData as String]=true
        q[kSecMatchLimit as String]=kSecMatchLimitOne
        var item:CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary,&item)==errSecSuccess, let data=item as? Data,
              let value=try? JSONDecoder().decode(WeChatCredential.self,from:data),value.isValid
        else {throw CocoaError(.fileReadNoPermission)}
        return value
    }
    // SecItemCopyMatching may wait for a person at the Mac. Keep the menu
    // and the independent Feishu connection responsive during that wait.
    static func prepare(_ profile:WeChatProfile,
                        read:@escaping (UUID)throws->WeChatCredential = get,
                        ready:@escaping @MainActor (Data?)->Void) {
        DispatchQueue.global(qos:.userInitiated).async {
            let input=try? profile.bootData(read(profile.key))
            DispatchQueue.main.async {ready(input)}
        }
    }
    @discardableResult static func remove(_ key:UUID)->Bool{
        let status=SecItemDelete(query(key) as CFDictionary)
        return status==errSecSuccess || status==errSecItemNotFound
    }
}

@MainActor final class WeChatModel:ObservableObject {
    @Published private(set) var profile=decode(WeChatProfile.location,WeChatProfile.self)
    @Published var engine:Engine = .codex
    @Published var paths=Paths()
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
    private var closing=false
    private var version=0
    var bound:Bool {profile != nil}
    var actual:Engine {profile?.engine ?? engine}
    var enabled:Bool {profile?.enabled==true}
    var expired:Bool {profile?.expired==true}
    var dirty:Bool {
        guard let p=profile else {return false}
        return p.engine != engine || p.node != paths.node || p.bin != (engine == .codex ? paths.codex : paths.agy)
    }
    var online:Bool {worker?.isRunning==true && health.connection=="online" && time()-health.updatedAt<65000}
    var busy:Bool {worker?.isRunning==true && health.hasTask}
    var locked:Bool {checking || changing || readingLogin || showingQR || closing}
    var label:String {
        if readingLogin {return "等待钥匙串授权"}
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
    var problem:String {
        if !issue.isEmpty {return issue}
        if expired {return "微信授权失效，请重新扫码。"}
        return ["wechat_retry","wechat_error","send_error","writer_busy","turn_error"].contains(health.lastError)
              ? activityText(health.lastError,wechat:true) ?? "" : ""
    }
    var workspace:String {health.project.isEmpty ? "默认工作区":health.project}
    init() {
        if let p=profile {
            engine=p.engine;paths=p.preferences(Paths());events=readEvents(p.log,wechat:true)
        }else if fm.fileExists(atPath:WeChatProfile.location.path){
            issue="微信配置不可读，已保留原文件。请先检查数据目录。"
        }
    }
    func begin(paths defaults:Paths,projects:[Project]) {
        paths=profile?.preferences(defaults) ?? defaults
        guard let p=profile,p.enabled,!p.expired else {return}
        check(.restore,projects:projects)
    }
    enum Action {case inspect,pair,restore,apply,resume}
    func check(_ action:Action = .inspect, projects:[Project]) {
        guard !locked,!busy else {return}
        if !bound && fm.fileExists(atPath:WeChatProfile.location.path) {
            issue="已有微信配置无法识别，请先检查数据目录。";return
        }
        let saved=action == .restore || action == .resume
        let selected=saved ? actual:engine
        let target=saved ? profile?.preferences(paths) ?? paths:paths
        checking=true;issue="";note=""
        let request=version
        DispatchQueue.global(qos:.userInitiated).async { [weak self] in
            let r=Doctor.inspect(node:target.node,codex:target.codex,lark:"",verify:true,
                                 agy:target.agy,engine:selected,requireFeishu:false)
            DispatchQueue.main.async { [weak self] in
                guard let self=self,!self.closing,self.version==request else {return}
                self.checking=false
                self.report=r
                if !saved || !self.dirty {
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
                case .inspect:self.note=selected.title+" 已登录，运行环境可用。"
                case .pair:self.showingQR=true
                case .apply,.restore,.resume:
                    guard var p=self.profile,!p.expired else {return}
                    p.engine=selected;p.bin=selected == .codex ? r.codex:r.agy;p.node=r.node
                    if action == .resume {p.enabled=true}
                    p.projects=projects
                    self.replace(p)
                }
            }
        }
    }
    func bind(_ credential:WeChatCredential,projects:[Project]) {
        showingQR=false
        guard credential.isValid,let r=report,r.ready,r.nodeReady,r.engine==engine,
              WeChatProfile.valid(projects),!busy,!closing else {issue="绑定未完成，请重新检查连接。";return}
        let key=UUID()
        let next=WeChatProfile(key:key,ownerLabel:credential.ownerSuffix,engine:engine,node:r.node,
                  bin:engine == .codex ? r.codex:r.agy,enabled:true,expired:false,projects:projects)
        do {
            try WeChatKeychain.save(credential,key:key)
            replace(next,newKey:true)
        } catch {issue="无法将微信授权保存到登录钥匙串，未开启连接。"}
    }
    func pause() {
        guard var p=profile,!locked,!busy else {return}
        p.enabled=false;replace(p)
    }
    func syncProjects(_ projects:[Project]){
        pendingProjects=nil
        guard var p=profile,p.projects != projects,!closing else {return}
        readHealth()
        if busy || locked {
            pendingProjects=projects
            issue="微信仍使用上次的工作区清单，空闲后将自动同步。"
            return
        }
        p.projects=projects;replace(p)
    }
    func unlink(){
        guard let old=profile,!busy,!locked,confirm("断开此微信？","这会停止本机微信服务，删除该绑定的本机钥匙串凭据。可在手机微信插件中解除授权。飞书和项目文件保持原样。","断开微信") else {return}
        stop {
            guard WeChatKeychain.remove(old.key) else {self.issue="无法删除微信钥匙串项，请重试。";return}
            do {
                try fm.removeItem(at:WeChatProfile.location)
                self.profile=nil;self.pendingProjects=nil;self.health=Health();self.events=[];self.note="已断开微信。";self.issue=""
            }catch {self.issue="本机授权已删除，未能移除微信设置。"}
        }
    }
    private func replace(_ p:WeChatProfile,newKey:Bool=false){
        readHealth()
        guard !busy,!changing,!closing,WeChatProfile.valid(p.projects) else {
            if newKey {WeChatKeychain.remove(p.key)}
            else if busy && p.projects != profile?.projects {pendingProjects=p.projects}
            issue="请等待当前微信任务结束。";return
        }
        let prior=profile
        stop {
            do {
                try secureDir(WeChatProfile.root)
                try secureDir(p.directory)
                let workspace=home.appendingPathComponent("Projects/FeishuWorkspace")
                if p.projects.first?.cwd==workspace.path {try secureDir(workspace)}
                try write(p,WeChatProfile.location)
            }catch{
                if newKey {WeChatKeychain.remove(p.key)}
                self.issue="无法保存微信配置。"
                if let old=prior,old.enabled,!old.expired {
                    if old.projects==p.projects {self.start(old)}
                    else {self.issue="工作区清单未能保存，微信已停止。检查目录权限后请重新连接。"}
                }
                return
            }
            if self.pendingProjects==p.projects {self.pendingProjects=nil}
            self.profile=p;self.issue="";self.note=""
            if newKey,let old=prior,old.key != p.key,!WeChatKeychain.remove(old.key) {
                self.issue="已换绑，原授权仍保留在登录钥匙串。请在旧微信中解除授权。"
            }
            if p.enabled && !p.expired && self.pendingProjects == nil {self.start(p)}
        }
    }
    private func stop(_ done:@escaping ()->Void) {
        version+=1;checking=false;readingLogin=false;retryAt=nil;changing=true
        let finish={ [weak self] in
            guard let self=self,!self.closing else{return}
            self.changing=false;done()
        }
        if let task=worker,task.isRunning {afterStop=finish;task.terminate()}
        else {worker=nil;finish()}
    }
    private func start(_ p:WeChatProfile){
        guard !closing,!readingLogin,worker==nil,p.enabled,!p.expired else {return}
        let request=version
        readingLogin=true
        WeChatKeychain.prepare(p) { [weak self] input in
            guard let self,!self.closing,self.version==request else{return}
            self.readingLogin=false
            guard let saved=self.profile,saved.key==p.key,saved.enabled,!saved.expired,
                  self.worker==nil,self.pendingProjects==nil else{return}
            guard let input else {
                self.issue="无法读取微信授权。请检查登录钥匙串后重新连接。";return
            }
            self.launch(p,input:input)
        }
    }
    private func launch(_ p:WeChatProfile,input:Data){
        let proc=Process()
        proc.executableURL=URL(fileURLWithPath:p.node)
        proc.arguments=[bundle.resourceURL!.appendingPathComponent("Bridge/wechat-main.mjs").path]
        proc.currentDirectoryURL=p.directory
        let search=([p.node,p.bin].map{URL(fileURLWithPath:$0).deletingLastPathComponent().path} +
                    ["/opt/homebrew/bin","/usr/local/bin","/usr/bin","/bin","/usr/sbin","/sbin"]).joined(separator:":")
        proc.environment=["PATH":search,"USER":NSUserName(),"LOGNAME":NSUserName(),"HOME":home.path,
            "LANG":"zh_CN.UTF-8","TMPDIR":NSTemporaryDirectory(),"SHELL":"/bin/zsh",
            "AGENTLINK_WECHAT_HOME":p.directory.path,"AGENTLINK_LOCK_DIR":file("locks").path,
            "FEISHU_CODEX_PARENT":String(getpid())]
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
            try? write(p,WeChatProfile.location)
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
        closing=true;retryAt=nil;afterStop=nil
        if let p=worker,p.isRunning {
            p.terminate()
            for _ in 0..<55 {if !p.isRunning{break};Thread.sleep(forTimeInterval:0.1)}
        }
    }
}
