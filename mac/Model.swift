import AppKit
import Foundation
import SwiftUI
import Darwin

let fm = FileManager.default
let home = fm.homeDirectoryForCurrentUser
let store = home.appendingPathComponent("Library/Application Support/FeishuCodex")
let userAgent = home.appendingPathComponent("Library/LaunchAgents/local.feishu.codex.menu.plist")
let oldAgent = userAgent.deletingLastPathComponent().appendingPathComponent("local.feishu.codex.plist")
let bundle = Bundle.main
let appVersion = bundle.object(forInfoDictionaryKey:"CFBundleShortVersionString") as? String ?? "1.0"
let time: () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) }
let codexLink = URL(string:"https://developers.openai.com/codex/cli/")!
let feishuLink = URL(string:"https://open.feishu.cn/app")!
let iso = ISO8601DateFormatter()
func file(_ n:String) -> URL {store.appendingPathComponent(n)}
func decode<T:Decodable>(_ url:URL,_ t:T.Type)->T? {
    guard let data = try? Data(contentsOf:url) else{return nil}
    return try? JSONDecoder().decode(t,from:data)
}
func write<T:Encodable>(_ value:T, _ url:URL)throws{
    let encoder=JSONEncoder()
    encoder.outputFormatting=[.prettyPrinted,.sortedKeys,.withoutEscapingSlashes]
    try encoder.encode(value).write(to:url,options:.atomic)
}
func secureDir(_ url:URL) throws {
    try fm.createDirectory(at:url,withIntermediateDirectories:true,attributes:[.posixPermissions:0o700])
}
struct Project: Codable, Identifiable, Equatable {
    var name:String
    var cwd:String
    var id:String {cwd}
    var display:String {(cwd as NSString).abbreviatingWithTildeInPath}
}
struct Config:Codable {
    var owner:String
    var appId:String
    var codex:String
    var lark:String
    var projects:[Project]
    var node:String?
    var enabled:Bool?
}
struct Health:Codable,Equatable {
    var pid:Int32 = 0
    var updatedAt:Int64 = 0
    var connection="offline", activity="idle", project="", lastEvent="", lastError=""
    var lastMessageAt:Int64 = 0, lastResultAt:Int64 = 0
}
let eventText=[
    "starting":"正在连接飞书", "ready":"飞书连接就绪", "lark_ws_connected":"长连接已建立",
    "stopping":"服务已停止","restart_requested":"连接中断，准备重连","owner_message":"收到本人私聊",
    "reply_sent":"已发送回复","turn_start":"开始处理任务","turn_completed":"Codex 已完成任务",
    "turn_cancelled":"已中断任务","result_delivered":"结果已送达","thread_new":"已切换至新对话",
    "project_changed":"工作区已切换","project_reset":"已恢复默认工作区","thread_selected":"已选择对话",
    "approval_requested":"等待飞书审批","approval_granted":"已批准一次操作","approval_denied":"操作未获批准",
    "test_requested":"等待模拟审批","test_approved":"模拟审批已批准","test_declined":"模拟审批未通过",
    "card_failed":"审批卡片未送达，操作已拒绝","card_update_failed":"卡片状态未能更新，原卡片已失效",
    "file_sent":"已发送文件","uploading":"正在上传","stop_requested":"已请求中断",
    "writer_busy":"会话被其他窗口占用。可在飞书发 /新建，或释放后重试。",
    "turn_error":"Codex 任务失败，请查看飞书回复","route_error":"消息处理失败","send_error":"回复发送失败",
    "file_error":"文件发送失败","lark_identity_mismatch":"飞书身份已变化，请重新绑定",
    "lark_ws_locked":"已有进程正在订阅此应用","lark_ws_timeout":"连接飞书超时",
    "lark_ws_disconnected":"飞书已断开","lark_ws_closed":"长连接已关闭",
    "startup_error":"服务未能启动，请检查连接设置"
]
struct Activity:Identifiable {let id:Int; let hour:String;let code:String;let text:String}
struct Paths:Equatable {var node="",codex="",lark=""}
func readEvents()->[Activity]{
    guard let f=try? FileHandle(forReadingFrom:file("service.log")) else{return []}
    defer{try? f.close()}
    if let n=try? f.seekToEnd(){try? f.seek(toOffset:n>5000 ? n-5000:0)}
    guard let data=try? f.readToEnd() else{return []}
    let format=DateFormatter();format.dateFormat="HH:mm:ss"
    let parser=ISO8601DateFormatter();parser.formatOptions=[.withInternetDateTime,.withFractionalSeconds]
    return String(decoding:data,as:UTF8.self).split(separator:"\n").reversed().compactMap{ line -> (String,String)? in
        let parts=line.split(separator:" ")
        guard parts.count==2, let date=parser.date(from:String(parts[0])),
            eventText[String(parts[1])] != nil, !["lark_ws_connected","reply_sent"].contains(String(parts[1])) else{return nil}
        return (format.string(from:date),String(parts[1]))
    }.prefix(12).enumerated().map{Activity(id:$0.offset,hour:$0.element.0,code:$0.element.1,text:eventText[$0.element.1]!)}
}
func browse(_ path:URL){NSWorkspace.shared.activateFileViewerSelecting([path])}
func confirm(_ message:String,_ detail:String,_ action:String)->Bool{
    let a=NSAlert(); a.messageText=message;a.informativeText=detail
    a.addButton(withTitle:action);a.addButton(withTitle:"取消")
    NSApp.activate(ignoringOtherApps:true)
    return a.runModal() == .alertFirstButtonReturn
}
@MainActor final class Model:ObservableObject {
    @Published var tab=0
    @Published var health=Health()
    @Published var events:[Activity]=[]
    @Published var projects:[Project]=[]
    @Published var report=Report()
    @Published var checking=false
    @Published var changing=false
    @Published var enabled=false
    @Published var login=false
    @Published var paths=Paths()
    @Published var issue=""
    @Published var info=""
    @Published var authState=""
    @Published var needsSetup=false
    @Published var copiedSetup=false
    @Published var autoUpdates=false
    var setAutomaticChecks:(Bool)->Void = {_ in}
    var checkUpdates:()->Void = {}
    var setupInProgress=false
    var showSetup:()->Void = {}
    var config:Config?
    var worker:Process?
    var authProcess:Process?
    var nextTry:Date?
    var lastLaunch=Date.distantPast
    var refresh:()->Void = {}
    var timer:Timer?
    var terminating=false
    var workerOnline:Bool {health.connection=="online" && worker?.isRunning==true && time()-health.updatedAt<45000}
    var busy:Bool {workerOnline && health.activity != "idle"}
    var liveName:String {health.project.isEmpty ? projects.first?.name ?? "尚未选择" : health.project}
    var activity:String {
        switch health.activity{
        case "running":return "执行中"
        case "approval":return "等待审批"
        case "stopping":return "中断中"
        case "uploading":return "上传中"
        default:return workerOnline ? "空闲":"未运行"
        }
    }
    var label:String {
        if workerOnline {return busy ? activity : "已连接"}
        if changing {return "切换中"}
        if checking {return "检查中"}
        if needsSetup {return "待配置"}
        if !enabled {return "已停止"}
        if nextTry != nil{return "等待重连"}
        return "连接中"
    }
    var recent:String {events.first.map{$0.hour+"  "+$0.text} ?? "暂无活动"}
    var problem:String {
        if !issue.isEmpty {return issue}
        if !health.lastError.isEmpty {return eventText[health.lastError] ?? "连接异常，请检查飞书与 Codex"}
        return ""
    }
    init(){
        config=decode(file("settings.json"),Config.self)
        projects=config?.projects ?? [Project(name:"飞书工作区",cwd:home.appendingPathComponent("Projects/FeishuWorkspace").path)]
        if projects.isEmpty {projects=[Project(name:"飞书工作区",cwd:home.appendingPathComponent("Projects/FeishuWorkspace").path)]}
        if let cfg=config {paths=Paths(node:cfg.node ?? "",codex:cfg.codex,lark:cfg.lark)}
        needsSetup=config==nil
        tab=needsSetup ? 2:0
        login=fm.fileExists(atPath:userAgent.path)
        events=readEvents()
    }
    func begin(){
        timer=Timer.scheduledTimer(withTimeInterval:1,repeats:true){[weak self] _ in
            Task{@MainActor in self?.tick()}
        }
        if fm.fileExists(atPath:oldAgent.path) {
            issue="检测到旧版后台仍已安装。为避免重复监听，尚未启动新连接。"
            return
        }
        if damagedConfig {issue="现有配置无法读取。请先核对数据目录中的 settings.json。";return}
        check(activate:config?.enabled==true)
    }
    func tick(){
        if let p=worker,p.isRunning,let h=decode(file("health.json"),Health.self),h.pid==p.processIdentifier {
            if h != health {
                health=h;events=readEvents()
                if h.connection=="online" {issue="";nextTry=nil}
            }
            if time()-h.updatedAt>45000 && h.connection=="online" {issue="服务心跳中断，请尝试重启连接"}
        }
        if let when=nextTry, Date()>=when,worker==nil,enabled,!terminating,!checking,!changing {
            nextTry=nil;check(activate:true)
        }
        handleSetupRequest()
        refresh()
    }
    func check(activate:Bool=false,apply:Bool=false,assist:Bool=false){
        guard !checking,!changing else{return}
        let target=paths
        checking=true;issue="";info=""
        DispatchQueue.global(qos:.userInitiated).async {
            let result=Doctor.inspect(node:target.node,codex:target.codex,lark:target.lark,verify:true)
            DispatchQueue.main.async {
                self.checking=false
                guard !self.terminating else{return}
                self.report=result
                self.paths=Paths(node:result.node,codex:result.codex,lark:result.lark)
                guard result.issues.isEmpty,result.codexReady,result.feishuReady,!result.owner.isEmpty,!result.appId.isEmpty else{
                    self.issue=result.issues.first ?? "请完成飞书与 Codex 登录。"
                    self.needsSetup=self.config==nil
                    if assist {self.advanceSetup(result);return}
                    if activate && !apply && self.config?.enabled==true {
                        self.enabled=true
                        self.nextTry=Date().addingTimeInterval(30)
                    }
                    return
                }
                let changed=self.config.map{$0.owner != result.owner || $0.appId != result.appId} ?? false
                if changed && !apply {
                    self.issue="当前飞书账号与之前绑定的账号不同，请确认后重新连接。"
                    if self.worker==nil {self.enabled=false;self.nextTry=nil}
                    self.needsSetup=true;return
                }
                if !apply && !activate && !assist {self.info="检测通过";return}
                if self.damagedConfig || fm.fileExists(atPath:oldAgent.path) {
                    self.issue="现有配置无法读取或旧服务仍在，请先检查本机配置。";return
                }
                if assist && self.config != nil {return}
                guard !self.busy else {self.issue="请等待当前任务完成再应用设置。";return}
                if changed {
                    guard confirm("改绑当前飞书账号？","将解除原账号的访问权限，并清空项目列表和对话关联。项目文件和 Codex 历史不会删除。","更换账号") else{return}
                }else if self.config==nil {
                    let who=result.name.isEmpty ? "用户尾号 "+String(result.owner.suffix(6)) : result.name
                    guard confirm("允许本人从飞书发起任务？","\(who) · 应用尾号 \(result.appId.suffix(6))\n仅接受本人的私聊。Codex 可在选定的工作区修改文件和执行命令。请核对账号后确认。","绑定并启动") else{return}
                    guard !self.damagedConfig,FeishuSetup.inspect(FeishuSetup.target) == .bound else{
                        self.issue="本机配置已变更，请重新检查连接。";return
                    }
                }
                self.apply(result,reset:changed)
            }
        }
    }
    func apply(_ result:Report,reset:Bool=false){
        let list=reset ? [Project(name:"飞书工作区",cwd:home.appendingPathComponent("Projects/FeishuWorkspace").path)]:projects
        let cfg=Config(owner:result.owner,appId:result.appId,codex:result.codex,lark:result.lark,projects:list,node:result.node,enabled:true)
        reconfigure(cfg,reset:reset)
    }
    func reconfigure(_ cfg:Config,reset:Bool=false){
        guard !busy,!changing,!terminating else{issue="请先等待任务结束。";return}
        do {
            try secureDir(store)
            if let p=cfg.projects.first, p.cwd==home.appendingPathComponent("Projects/FeishuWorkspace").path {
                try secureDir(URL(fileURLWithPath:p.cwd))
            }
            guard !cfg.projects.isEmpty else{return}
            let done={ [weak self] ()->Void in
                guard let self=self,!self.terminating else{return}
                do{
                    if reset && fm.fileExists(atPath:file("state.json").path){try fm.removeItem(at:file("state.json"))}
                    try write(cfg,file("settings.json"))
                    self.config=cfg;self.projects=cfg.projects;self.needsSetup=false;self.changing=false
                    self.issue="";self.enabled=cfg.enabled==true
                    if self.enabled {self.start()}
                }catch{self.changing=false;self.issue="无法更新本机配置，请检查目录权限。"}
            }
            changing=true;stopWorker(done:done)
        }catch{issue="无法创建应用目录或工作区。"}
    }
    private var afterStop:(()->Void)?
    func stopWorker(done:(()->Void)?=nil){
        nextTry=nil
        if let p=worker, p.isRunning {afterStop=done;p.terminate()}
        else {worker=nil;done?()}
    }
    func stop(){
        guard !busy,!checking,!changing else{return}
        if var c=config {
            c.enabled=false
            do{try write(c,file("settings.json"));config=c}catch{issue="无法保存暂停状态";return}
        }
        enabled=false;changing=true;stopWorker{[weak self] in self?.changing=false}
    }
    func start(){
        guard let cfg=config, let node=cfg.node, enabled, worker==nil, !terminating else{return}
        guard !fm.fileExists(atPath:oldAgent.path) else {issue="旧版服务仍在，请勿重复启动";enabled=false;return}
        let p=Process()
        p.executableURL=URL(fileURLWithPath:node)
        p.arguments=[bundle.resourceURL!.appendingPathComponent("Bridge/main.mjs").path]
        p.currentDirectoryURL=store
        let search=([node,cfg.codex,cfg.lark].map{URL(fileURLWithPath:$0).deletingLastPathComponent().path}+["/opt/homebrew/bin","/usr/local/bin","/usr/bin","/bin","/usr/sbin","/sbin"]).joined(separator:":")
        p.environment=["PATH":search,"USER":NSUserName(),"LOGNAME":NSUserName(),"HOME":home.path,"LANG":"zh_CN.UTF-8","TMPDIR":NSTemporaryDirectory(),"SHELL":"/bin/zsh","FEISHU_CODEX_HOME":store.path,"FEISHU_CODEX_PARENT":String(getpid())]
        p.standardInput=FileHandle.nullDevice;p.standardOutput=FileHandle.nullDevice;p.standardError=FileHandle.nullDevice
        p.terminationHandler={ [weak self] proc in DispatchQueue.main.async{self?.ended(proc)} }
        do{
            health=Health();health.connection="connecting";lastLaunch=Date()
            worker=p;try p.run()
        }catch{worker=nil;enabled=false;issue="启动失败，请检查 Node 和程序路径。"}
    }
    func ended(_ p:Process){
        guard p===worker else{return}
        if let h=decode(file("health.json"),Health.self),h.pid==p.processIdentifier{health=h}
        health.connection="offline";health.activity="idle";worker=nil
        if let done=afterStop {afterStop=nil;done();return}
        if enabled && !terminating {
            nextTry=Date().addingTimeInterval(Date().timeIntervalSince(lastLaunch)<8 ? 20:5)
            if health.lastError.isEmpty {issue="连接中断，将自动重试。"}
        }
    }
    func interrupt(){
        guard busy,health.activity != "uploading",health.activity != "stopping" else{return}
        do{try write(["pid":Int64(health.pid),"at":time()],file("stop-request.json"))}
        catch{issue="中断请求发送失败"}
    }
    func setLogin(_ state:Bool){
        do{
            if state{
                try fm.createDirectory(at:userAgent.deletingLastPathComponent(),withIntermediateDirectories:true)
                let p:[String:Any]=["Label":"local.feishu.codex.menu","RunAtLoad":true,"LimitLoadToSessionType":"Aqua","ProgramArguments":["/usr/bin/open","-gj",bundle.bundleURL.path,"--args","--login"]]
                try PropertyListSerialization.data(fromPropertyList:p,format:.xml,options:0).write(to:userAgent,options:.atomic)
            }else if fm.fileExists(atPath:userAgent.path){try fm.removeItem(at:userAgent)}
            login=state
        }catch{issue="无法更新登录项。请检查系统设置中的登录项。"}
    }
    func addProject(){
        guard !busy,!changing,!checking else{return}
        let panel=NSOpenPanel();panel.canChooseDirectories=true;panel.canChooseFiles=false;panel.allowsMultipleSelection=true
        panel.prompt="添加工作区"
        guard panel.runModal() == .OK else{return}
        var list=projects
        for value in panel.urls {
            let path=value.resolvingSymlinksInPath().standardizedFileURL
            let name=path.lastPathComponent
            guard !["/",home.path,"/Users","/System","/Applications","/Library","/private","/private/tmp","/Volumes",home.appendingPathComponent("Library").path].contains(path.path),
                !path.path.hasPrefix(store.path+"/"),path.path != store.path,!path.path.hasPrefix(home.path+"/."),
                !name.isEmpty,!name.hasPrefix("."),name.count<=72,!name.contains("\n"),!list.contains(where:{$0.cwd==path.path}) else{issue="目录重复、范围过大或不适合用作项目。";return}
            var title=name;var count=2
            while list.contains(where:{$0.name.lowercased()==title.lowercased()}){title=name+" (\(count))";count+=1}
            list.append(Project(name:title,cwd:path.path))
        }
        if var c=config {c.projects=list;reconfigure(c)} else {projects=list}
    }
    func remove(_ project:Project){
        guard !busy,!changing,!checking,project.id != projects.first?.id,confirm("从清单移除「\(project.name)」？","此操作只修改可选工作区，不会删除项目文件。","移除") else{return}
        var list=projects;list.removeAll{$0.id==project.id}
        if var c=config {c.projects=list;reconfigure(c)} else {projects=list}
    }
    func shutdown(){
        terminating=true;timer?.invalidate();authProcess?.terminate()
        if let p=worker,p.isRunning {
            p.terminate()
            for _ in 0..<60 {if !p.isRunning{break};Thread.sleep(forTimeInterval:0.1)}
        }
    }
}
