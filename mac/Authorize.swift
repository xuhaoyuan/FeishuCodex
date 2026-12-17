import AppKit
import Darwin
import Foundation

enum FeishuSetup: Equatable {
    case create, login(String), bound, invalid

    private struct Profile: Decodable {
        struct App: Decodable {
            struct User: Decodable { let userOpenId: String }
            let appId: String
            let brand: String
            let users: [User]?
        }
        let apps: [App]
    }

    static var target: URL { home.appendingPathComponent(".lark-cli/config.json") }

    static func inspect(_ url: URL) -> FeishuSetup {
        var st = stat()
        if lstat(url.deletingLastPathComponent().path, &st) == 0 {
            guard (st.st_mode & S_IFMT) == S_IFDIR, st.st_uid == getuid() else { return .invalid }
        } else if errno != ENOENT { return .invalid }
        guard lstat(url.path, &st) == 0 else { return errno == ENOENT ? .create : .invalid }
        guard (st.st_mode & S_IFMT) == S_IFREG, st.st_uid == getuid(), st.st_size <= 1024 * 1024,
              let config = decode(url, Profile.self), config.apps.count == 1,
              let app = config.apps.first, app.brand == "feishu",
              app.appId.range(of: #"\Acli_[A-Za-z0-9_-]{1,120}\z"#, options: .regularExpression) != nil
        else { return .invalid }
        guard let users = app.users, !users.isEmpty else { return .login(app.appId) }
        return users.count == 1 && users[0].userOpenId.hasPrefix("ou_") ? .bound : .invalid
    }

    // Only accept the complete URL on the dedicated stderr line emitted by lark-cli.
    func verificationURL(_ line: String) -> URL? {
        let value = line.trimmingCharacters(in: .whitespacesAndNewlines)
        guard value.utf8.count <= 4096, value.hasPrefix("https://"),
              !value.contains("\\"), value.rangeOfCharacter(from: .controlCharacters) == nil,
              let c = URLComponents(string: value), c.scheme == "https",
              c.user == nil, c.password == nil, c.port == nil, c.fragment == nil,
              c.queryItems?.contains(where: { $0.name == "user_code" && $0.value?.isEmpty == false }) == true
        else { return nil }
        switch self {
        case .create:
            guard c.host == "open.feishu.cn", ["/page/cli", "/page/openclaw"].contains(c.percentEncodedPath) else { return nil }
        case .login:
            guard c.host == "accounts.feishu.cn", c.percentEncodedPath == "/oauth/v1/device/verify" else { return nil }
        default: return nil
        }
        return c.url
    }
}

@MainActor extension Model {
    private func existingRobot() -> (id:String, secret:Data)? {
        let alert=NSAlert()
        alert.messageText="绑定已有机器人"
        alert.informativeText="请本人在飞书开放平台的「凭证与基础信息」中核对并填写。密钥只交给内置飞书 CLI，请勿发给 AI。"
        let fields=NSView(frame:NSRect(x:0,y:0,width:340,height:70))
        let id=NSTextField(frame:NSRect(x:0,y:38,width:340,height:26))
        let secret=NSSecureTextField(frame:NSRect(x:0,y:2,width:340,height:26))
        id.placeholderString="App ID"
        secret.placeholderString="App Secret"
        fields.addSubview(id);fields.addSubview(secret);id.nextKeyView=secret
        alert.accessoryView=fields;alert.window.initialFirstResponder=id
        alert.addButton(withTitle:"保存到本机");alert.addButton(withTitle:"取消")
        defer {secret.stringValue=""}
        guard alert.runModal() == .alertFirstButtonReturn else{return nil}
        let value=id.stringValue.trimmingCharacters(in:.whitespacesAndNewlines)
        let key=secret.stringValue.trimmingCharacters(in:.whitespacesAndNewlines)
        guard value.range(of:#"\Acli_[A-Za-z0-9_-]{1,120}\z"#,options:.regularExpression) != nil,
              !key.isEmpty,key.utf8.count<1024,!key.contains(where:{$0.isWhitespace || $0.isNewline}) else{
            issue="应用标识或密钥格式不正确，请重新填写。";return nil
        }
        return (value,Data((key+"\n").utf8))
    }
    func authorizeFeishu() {
        guard !checking, !changing, !busy, !terminating, authProcess == nil else { return }
        let target = FeishuSetup.target
        let step = FeishuSetup.inspect(target)
        let args: [String]
        var credential:(id:String,secret:Data)?
        switch step {
        case .create:
            let alert=NSAlert()
            alert.messageText="选择你的飞书机器人"
            alert.informativeText="本机还没有飞书配置。如果已经有自己的机器人，可直接绑定。确认没有可复用的机器人后，再到飞书官方页面新建。"
            alert.addButton(withTitle:"绑定已有机器人")
            alert.addButton(withTitle:"新建机器人")
            alert.addButton(withTitle:"取消")
            NSApp.activate(ignoringOtherApps:true)
            switch alert.runModal(){
            case .alertFirstButtonReturn:
                guard let value=existingRobot() else{return}
                credential=value
                args=["config","init","--app-id",value.id,"--app-secret-stdin","--brand","feishu"]
            case .alertSecondButtonReturn:args = ["config", "init", "--new"]
            default:return
            }
        case .login(let id):
            guard confirm("登录飞书账号？",
                          "应用尾号 \(id.suffix(6))。飞书 CLI 将请求本人基本信息和离线续期，具体以授权页为准。请用创建机器人的账号登录。",
                          "继续登录") else { return }
            args = ["auth", "login", "--scope", "contact:user.base:readonly"]
        case .bound:
            issue = "本机已有飞书账号，请点「检查连接」确认身份。"
            return
        case .invalid:
            issue = "已有配置无法唯一确定飞书应用或用户。为避免覆盖，请先检查飞书 CLI 配置。"
            return
        }
        let tools = Doctor.inspect(node: paths.node, codex: paths.codex, lark: paths.lark, verify: false, agy: paths.agy, engine: engine)
        guard !tools.lark.isEmpty, !terminating, FeishuSetup.inspect(target) == step else {
            issue = "飞书 CLI 不可用或配置已变化，请重新检查连接。"
            return
        }
        let process = Process()
        process.executableURL = bundle.bundleURL.appendingPathComponent("Contents/Helpers/lark-cli")
        process.arguments = args
        process.currentDirectoryURL = URL(fileURLWithPath: "/")
        let nodeDir = tools.node.isEmpty ? [] : [(tools.node as NSString).deletingLastPathComponent]
        let search = nodeDir + ["/usr/bin", "/bin", "/usr/sbin", "/sbin", "/opt/homebrew/bin", "/usr/local/bin"]
        var env = ["PATH": search.joined(separator: ":"), "HOME": home.path, "USER": NSUserName(),
                   "LOGNAME": NSUserName(), "LANG": "zh_CN.UTF-8", "TMPDIR": NSTemporaryDirectory()]
        // CLI v1 init replaces any existing config. Isolate the new app, then install
        // its config with link(2), which fails if another profile appeared meanwhile.
        var staging: URL?
        let pipe = Pipe()
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = FileHandle.nullDevice
        process.standardError = pipe
        do {
            if step == .create {
                let parent = target.deletingLastPathComponent()
                try secureDir(parent)
                let directory = parent.appendingPathComponent(".setup-" + UUID().uuidString)
                try fm.createDirectory(at: directory, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
                staging = directory
                env["LARKSUITE_CLI_CONFIG_DIR"] = directory.path
            }
            process.environment = env
            guard fcntl(pipe.fileHandleForReading.fileDescriptor, F_SETFL, O_NONBLOCK) == 0,
                  FeishuSetup.inspect(target) == step else { throw CocoaError(.fileReadUnknown) }
            if let credential {
                let input=Pipe()
                try input.fileHandleForWriting.write(contentsOf:credential.secret)
                try input.fileHandleForWriting.close()
                process.standardInput=input
            }
            try process.run()
        } catch {
            if let staging { try? fm.removeItem(at: staging) }
            issue = "未能启动飞书授权，请检查程序路径和本机目录权限。"
            return
        }
        authProcess = process
        changing = true
        let expectedID=credential?.id
        authState = expectedID==nil ? "正在请求飞书授权页面…":"正在绑定已有机器人…"
        issue = ""
        info = ""
        Task { await watchAuthorization(process, pipe, step, staging,expectedID) }
    }

    func loginAntigravity() {
        guard engine == .antigravity, !isLocked, !busy, !terminating, authProcess == nil else {return}
        let tools=Doctor.inspect(node:paths.node,codex:paths.codex,lark:paths.lark,verify:false,agy:paths.agy,engine:.antigravity)
        guard !tools.agy.isEmpty else {
            issue="请先安装 Antigravity CLI，再登录。"
            NSWorkspace.shared.open(agyLink)
            return
        }
        let p=Process()
        p.executableURL=URL(fileURLWithPath:tools.agy)
        p.arguments=["login"]
        p.environment=["HOME":home.path,"USER":NSUserName(),"LANG":"en_US.UTF-8","TMPDIR":NSTemporaryDirectory(),
                       "PATH":"/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin"]
        p.currentDirectoryURL=home
        p.standardInput=FileHandle.nullDevice
        p.standardOutput=FileHandle.nullDevice
        p.standardError=FileHandle.nullDevice
        p.terminationHandler={ [weak self] proc in
            DispatchQueue.main.async {
                guard let self=self, !self.terminating, self.authProcess === proc else{return}
                self.authProcess=nil;self.agyAuthorizing=false;self.authState=""
                if proc.terminationStatus==0 {self.check()}
                else {self.issue="登录未完成。可在终端运行 agy login 后再检查连接。"}
            }
        }
        do {
            try p.run()
            authProcess=p; agyAuthorizing=true; paths.agy=tools.agy
            authState="请在浏览器中完成 Google 登录。"; issue=""; info=""
        } catch {issue="无法启动 agy，请检查程序路径。"}
    }

    func cancelAuthorization() {
        guard let process = authProcess else { return }
        authProcess = nil
        if agyAuthorizing {
            agyAuthorizing=false;authState="";stopAuthorization(process)
            issue="已取消 Antigravity 登录。";return
        }
        authState = "正在取消授权…"
        stopAuthorization(process)
    }

    private func stopAuthorization(_ p: Process) {
        guard p.isRunning else { return }
        let pid = p.processIdentifier
        if pid > 1 { _ = kill(getpgid(pid) == pid ? -pid : pid, SIGKILL) }
    }

    private func watchAuthorization(_ process: Process, _ pipe: Pipe, _ step: FeishuSetup, _ staging: URL?, _ expectedID:String?) async {
        defer {
            try? pipe.fileHandleForReading.close()
            if let staging { try? fm.removeItem(at: staging) }
        }
        let fd = pipe.fileHandleForReading.fileDescriptor
        var bytes = [UInt8](repeating: 0, count: 16384)
        var pending = Data()
        var opened = false
        var error = ""
        let start = DispatchTime.now()
        while authProcess === process && !terminating && process.isRunning {
            if DispatchTime.now() >= start + .seconds(opened ? 300 : 45) {
                error = "等待飞书授权超时，请重试。"
                break
            }
            let n = read(fd, &bytes, bytes.count)
            if n > 0 && !opened && expectedID==nil {
                pending.append(contentsOf: bytes.prefix(n))
                while let end = pending.firstIndex(of: 10) {
                    let line = String(decoding: pending[..<end], as: UTF8.self)
                    pending.removeSubrange(...end)
                    guard let link = step.verificationURL(line) else { continue }
                    guard NSWorkspace.shared.open(link) else {
                        error = "无法打开飞书官方授权页，请检查默认浏览器。"
                        break
                    }
                    opened = true
                    authState = "请在浏览器中使用本人的飞书账号确认。"
                    pending.removeAll()
                    break
                }
                if pending.count > 16384 { error = "飞书授权页面格式异常，请重试。" }
                if !error.isEmpty { break }
            }
            try? await Task.sleep(nanoseconds: 80_000_000)
        }
        if authProcess !== process || terminating { error = "已取消本次授权。" }
        if !error.isEmpty { stopAuthorization(process) }
        else if (!opened && expectedID==nil) || process.terminationStatus != 0 {
            error = "飞书授权未完成，请检查网络、账号或组织权限后重试。"
        } else if let staging {
            let fresh = staging.appendingPathComponent("config.json")
            guard case .login(let id) = FeishuSetup.inspect(fresh), expectedID==nil || expectedID==id,
                  FeishuSetup.inspect(FeishuSetup.target) == .create,
                  link(fresh.path, FeishuSetup.target.path) == 0 else {
                finishAuthorization("未能安全保存新应用，已有配置不会被覆盖。请检查飞书 CLI。")
                return
            }
        } else if FeishuSetup.inspect(FeishuSetup.target) != .bound {
            error = "未检测到唯一的飞书用户，请重新检查登录状态。"
        }
        finishAuthorization(error)
    }

    private func finishAuthorization(_ message: String) {
        authProcess = nil
        changing = false
        authState = ""
        guard !terminating else { return }
        let resume = setupInProgress && message.isEmpty
        setupInProgress = false
        if message.isEmpty { check(assist: resume) } else { issue = message }
    }
}
