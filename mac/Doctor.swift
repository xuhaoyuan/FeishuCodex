import Foundation
import Darwin

struct Report {
    var node = ""
    var codex = ""
    var agy = ""
    var agyReady = false
    var agyAttachmentReady = false
    var agyAttachmentIssue = ""
    var engine:Engine = .codex
    var ready:Bool {engine == .codex ? codexReady : agyReady}
    var lark = ""
    var appId = ""
    var owner = ""
    var name = ""
    var codexReady = false
    var codexBridgeUnavailable = false
    var feishuReady = false
    var nodeReady = false
    var larkReady = false
    var issues: [String] = []
}

/// Invoke verification on a background queue. Local discovery never starts a subprocess.
struct Doctor {
    private static let home = FileManager.default.homeDirectoryForCurrentUser

    // Deliberately project only the non-secret fields, including for malformed/mixed profiles.
    private struct Accounts: Decodable {
        struct App: Decodable {
            struct User: Decodable {
                let userOpenId: String
                let userName: String?
            }
            let appId: String
            let brand: String
            let users: [User]?
        }
        let apps: [App]
    }

    static func memberProtectionIssue(_ usage:String,sandboxAvailable:Bool)->String? {
        guard sandboxAvailable else {return "此 Mac 缺少 sandbox-exec，无法启用受保护的 Antigravity 成员。"}
        let flags=Set(usage.split(whereSeparator: \.isWhitespace))
        guard flags.contains("--gemini-dir"),flags.contains("--include-default-customizations") else {
            return "此版本的 Antigravity CLI 不支持隔离成员设置，请更新 CLI。"
        }
        return nil
    }

    static func attachmentAnalysisIssue(_ usage:String,sandboxAvailable:Bool)->String? {
        guard memberProtectionIssue(usage,sandboxAvailable:sandboxAvailable) != nil else {return nil}
        return "当前环境缺少隔离沙箱选项，常规文字聊天可正常使用，文本附件临时分析暂不可用。"
    }

    // Both Codex adapters invoke app-server --listen stdio://. Help and login
    // status can confirm local prerequisites, never model access or quota.
    static func supportsCodexBridge(_ help:String)->Bool {
        let tokens=help.split { $0.isWhitespace || $0 == "=" }
        return tokens.contains("app-server") && tokens.contains("--listen")
    }

    static func inspect(node: String, codex: String, lark: String, verify: Bool, agy:String="", engine:Engine = .codex,
                        requireFeishu:Bool=true,protectedMember:Bool=false) -> Report {
        var result = Report()
        result.engine=engine
        let dirs = lookupDirectories()
        let apps = ["/Applications", home.path + "/Applications"]
        let chat = apps.map { $0 + "/ChatGPT.app/Contents/Resources" }
        let helpers = Bundle.main.bundleURL.appendingPathComponent("Contents/Helpers").path
        result.node = find(node, candidates:
            dirs.map { $0 + "/node" } + chat.map { $0 + "/node" })
        result.codex = find(codex, candidates:
            chat.map { $0 + "/codex-cli/CodexCLI.app/Contents/MacOS/codex" } +
            chat.map { $0 + "/codex-cli/bin/codex" } +
            apps.map { $0 + "/Codex.app/Contents/Resources/codex" } +
            dirs.map { $0 + "/codex" })
        result.agy = find(agy, candidates: dirs.map { $0 + "/agy" } +
            [store.path + "/tools/agy"])
        result.lark = find(AppLocation.larkPath(lark,bundlePath:Bundle.main.bundleURL.path), candidates:
            [helpers + "/lark-cli", store.path + "/tools/node_modules/.bin/lark-cli"]
            + dirs.map { $0 + "/lark-cli" })

        if result.node.isEmpty { result.issues.append("找不到 Node.js，请选择 20.3 或更高版本的 node 可执行文件。") }
        if engine == .antigravity && result.agy.isEmpty {
            result.issues.append("找不到 agy。请安装 Antigravity CLI 或在程序路径中选择它。")
        }
        if engine == .codex && result.codex.isEmpty { result.issues.append("找不到 Codex，请安装 ChatGPT 或选择 codex 可执行文件。") }
        if requireFeishu && result.lark.isEmpty { result.issues.append("找不到飞书 CLI，请检查 lark-cli 的路径。") }
        if requireFeishu {identify(&result)}
        guard verify else { return result }

        let runner = Runner(node: result.node)
        if !result.node.isEmpty {
            let version = runner.text(result.node, ["--version"])
            let major = Int(version.dropFirst().prefix { $0.isNumber }) ?? 0
            let minor = version.split(separator:".").dropFirst().first.flatMap { Int($0) } ?? -1
            result.nodeReady = version.hasPrefix("v") && minor >= 0 && (major > 20 || (major == 20 && minor >= 3))
            if !result.nodeReady {
                result.issues.append("Node.js 版本过低或无法启动，请选择 20.3 或更高版本。")
            }
        }
        if engine == .antigravity && !result.agy.isEmpty {
            // `login --status` signals authentication via exit status. Discard account details.
            let usage=runner.text(result.agy, ["acp","--help"]).lowercased()
            if !usage.contains("agy acp") || !usage.contains("--sandbox") || !usage.contains("--disable-telemetry") {
                result.issues.append("当前 agy 缺少所需的 ACP 或沙箱选项，请更新 Antigravity CLI 并检查路径。")
            } else if protectedMember,let problem=memberProtectionIssue(usage,
                        sandboxAvailable:FileManager.default.isExecutableFile(atPath:"/usr/bin/sandbox-exec")) {
                result.issues.append(problem)
            } else if runner.output(result.agy, ["login","--status"], timeout:10, includeError:false) != nil {
                result.agyReady=true
                let sandbox=FileManager.default.isExecutableFile(atPath:"/usr/bin/sandbox-exec")
                if let note=attachmentAnalysisIssue(usage,sandboxAvailable:sandbox) {
                    result.agyAttachmentIssue=note
                } else {
                    result.agyAttachmentReady=true
                }
            } else {
                result.issues.append(requireFeishu ? "未确认 Antigravity CLI 登录，请点「登录」或在终端运行 agy login。" :
                    "未确认 Antigravity CLI 登录，请在终端运行 agy login 后重试。")
            }
        }
        if engine == .codex && !result.codex.isEmpty {
            if !supportsCodexBridge(runner.text(result.codex, ["app-server", "--help"])) {
                result.codexBridgeUnavailable=true
                result.issues.append("无法确认 Codex 支持本机连接，请让 AI 检查或更新 Codex CLI。")
            } else {
                let status = runner.text(result.codex, ["login", "status"])
                result.codexReady = status.split(whereSeparator: \.isNewline).contains {
                    $0 == "Logged in" || $0.hasPrefix("Logged in using ")
                }
                if !result.codexReady {
                    result.issues.append("请在这台 Mac 上登录 Codex，再重新检查。")
                }
            }
        }
        guard requireFeishu,!result.lark.isEmpty else { return result }
        let version = runner.text(result.lark, ["--version"])
        guard version.contains("lark-cli"), version.contains(where: \.isNumber) else {
            result.issues.append("飞书 CLI 无法启动，请检查 lark-cli 及其运行环境。")
            return result
        }
        if !runner.text(result.lark, ["event", "+subscribe", "--help"]).contains("--event-types") {
            result.issues.append("飞书 CLI 缺少 event +subscribe，请使用应用内置版本。")
            return result
        }
        result.larkReady = true
        if !result.owner.isEmpty {
            verifyBot(&result, runner: runner)
        }
        return result
    }

    private static func identify(_ report: inout Report) {
        let path = home.appendingPathComponent(".lark-cli/config.json")
        guard let attributes = try? path.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]),
              attributes.isRegularFile == true, let size = attributes.fileSize, size <= 1024 * 1024,
              let bytes = try? Data(contentsOf: path),
              let config = try? JSONDecoder().decode(Accounts.self, from: bytes) else {
            report.issues.append("未找到有效的飞书配置，请先用自己的飞书账号创建或绑定机器人。")
            return
        }
        guard config.apps.count == 1, let app = config.apps.first,
              app.brand == "feishu", validID(app.appId, prefix: "cli_") else {
            report.issues.append("需要一个独立的飞书应用。当前配置无法唯一确定机器人，请检查飞书 CLI 配置。")
            return
        }
        report.appId = app.appId
        guard let users = app.users, users.count == 1, let user = users.first,
              validID(user.userOpenId, prefix: "ou_") else {
            report.issues.append("请用本人的飞书账号完成授权，当前应用须绑定且只绑定一位用户。")
            return
        }
        report.owner = user.userOpenId
        report.name = String((user.userName ?? "").components(separatedBy: .controlCharacters)
            .joined().trimmingCharacters(in: .whitespacesAndNewlines).prefix(80))
    }

    private static func validID(_ id: String, prefix: String) -> Bool {
        id.hasPrefix(prefix) && id.utf8.count > prefix.utf8.count && id.utf8.count <= 128 &&
            id.utf8.allSatisfy { (48...57).contains($0) || (65...90).contains($0) ||
                (97...122).contains($0) || $0 == 45 || $0 == 95 }
    }

    private static func verifyBot(_ report: inout Report, runner: Runner) {
        let lark = report.lark
        typealias Object = [String: Any]
        func get(_ path: String, _ params: String = "{}") -> Object? {
            let args = ["api", "GET", "/open-apis/" + path, "--as", "bot", "--params", params]
            guard let data = runner.output(lark, args, timeout: 9),
                  let reply = (try? JSONSerialization.jsonObject(with: data)) as? Object,
                  (reply["code"] as? Int == 0 || reply["ok"] as? Bool == true),
                  reply["ok"] as? Bool != false,
                  reply["identity"] == nil || reply["identity"] as? String == "bot" else { return nil }
            return reply["data"] as? Object ?? reply
        }

        guard let bot = get("bot/v3/info")?["bot"] as? Object,
              let id = bot["open_id"] as? String, validID(id, prefix: "ou_"),
              bot["activate_status"] as? Int == 2 else {
            report.issues.append("无法确认飞书机器人已启用，请检查网络、钥匙串访问和机器人配置。")
            return
        }
        // The app metadata endpoint requires extra permissions. If available, check both IDs.
        if let info = get("application/v6/applications/me", #"{"lang":"zh_cn","user_id_type":"open_id"}"#) {
            let app = info["app"] as? Object ?? info
            let owner = (app["owner"] as? Object)?["owner_id"] as? String
            guard app["app_id"] as? String == report.appId,
                  owner == nil || owner == "" || owner == report.owner else {
                report.issues.append("线上应用或应用所有者与本机账号不一致，请使用自己创建的飞书机器人。")
                return
            }
        }
        guard let response = get("application/v6/scopes"), let scopes = response["scopes"] as? [Object] else {
            report.issues.append("未能读取飞书应用权限，请检查网络和应用配置后重试。")
            return
        }
        let active = Set(scopes.compactMap { scope -> String? in
            guard scope["grant_status"] as? Int == 1, scope["scope_type"] as? String == "tenant" else { return nil }
            return scope["scope_name"] as? String
        })
        // Reading chat history via im:message alone does not enable private message events.
        let receive = !active.isDisjoint(with: ["im:message.p2p_msg:readonly", "im:message.p2p_msg"])
        let send = !active.isDisjoint(with: ["im:message:send_as_bot", "im:message", "im:message:send"])
        if !receive { report.issues.append("飞书应用缺少接收私聊的权限 im:message.p2p_msg:readonly。") }
        if !send { report.issues.append("飞书应用缺少机器人发消息的权限 im:message:send_as_bot。") }
        var current = Report()
        identify(&current)
        guard current.appId == report.appId, current.owner == report.owner else {
            report.issues.append("检测期间飞书账号发生变化，请重新检查。")
            return
        }
        report.feishuReady = receive && send
    }

    private static func lookupDirectories() -> [String] {
        var paths = ["/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin",
                     home.path + "/.local/bin", home.path + "/.npm-global/bin",
                     home.path + "/.volta/bin", home.path + "/Library/pnpm"]
        for versions in [".nvm/versions/node", ".asdf/installs/nodejs", ".local/share/mise/installs/node"] {
            let folder = home.appendingPathComponent(versions)
            if let entries = try? FileManager.default.contentsOfDirectory(atPath: folder.path) {
                paths += entries.sorted { $0.compare($1, options: .numeric) == .orderedDescending }
                    .map { folder.appendingPathComponent($0).path + "/bin" }
            }
        }
        for major in [26, 24, 22, 20] {
            paths += ["/opt/homebrew/opt/node@\(major)/bin", "/usr/local/opt/node@\(major)/bin"]
        }
        return paths
    }

    private static func find(_ specified: String, candidates: [String]) -> String {
        let paths = specified.isEmpty ? candidates : [(specified as NSString).expandingTildeInPath]
        return paths.first { path in
            guard path.hasPrefix("/"), !path.contains(":"), path.rangeOfCharacter(from: .controlCharacters) == nil,
                  FileManager.default.isExecutableFile(atPath: path) else { return false }
            let real = URL(fileURLWithPath: path).resolvingSymlinksInPath()
            return (try? real.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true
        } ?? ""
    }

    private struct Runner {
        let node: String

        func text(_ tool: String, _ args: [String]) -> String {
            guard let data = output(tool, args, timeout: 5, includeError: true) else { return "" }
            return String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
        }

        // Drain the pipe while the process runs. Neither a full pipe nor a grandchild
        // keeping a descriptor open may turn the deadline into an unbounded wait.
        func output(_ tool: String, _ args: [String], timeout: Int, includeError: Bool = false) -> Data? {
            guard tool.hasPrefix("/") else { return nil }
            let process = Process()
            process.executableURL = URL(fileURLWithPath: tool)
            process.arguments = args
            process.currentDirectoryURL = URL(fileURLWithPath: "/")
            var env = ProcessInfo.processInfo.environment.filter { ["USER", "LOGNAME", "TMPDIR"].contains($0.key) }
            env["HOME"] = Doctor.home.path
            env["LANG"] = "en_US.UTF-8"
            let nodeDir = node.isEmpty ? [] : [(node as NSString).deletingLastPathComponent]
            env["PATH"] = (nodeDir + ["/usr/bin", "/bin", "/usr/sbin", "/sbin", "/opt/homebrew/bin", "/usr/local/bin"])
                .joined(separator: ":")
            process.environment = env
            let pipe = Pipe()
            let fd = pipe.fileHandleForReading.fileDescriptor
            guard fcntl(fd, F_SETFL, O_NONBLOCK) == 0 else { return nil }
            process.standardInput = FileHandle.nullDevice
            process.standardOutput = pipe
            process.standardError = includeError ? pipe as Any : FileHandle.nullDevice
            let done = DispatchSemaphore(value: 0)
            process.terminationHandler = { _ in done.signal() }
            do { try process.run() } catch { return nil }
            let deadline = DispatchTime.now() + .seconds(timeout)
            defer {
                if process.isRunning {
                    let pid = process.processIdentifier
                    if pid > 1 { _ = kill(getpgid(pid) == pid ? -pid : pid, SIGKILL) }
                }
                try? pipe.fileHandleForReading.close()
            }
            var buffer = [UInt8](repeating: 0, count: 16384)
            var data = Data()
            var finished = false
            while DispatchTime.now() < deadline {
                let count = read(fd, &buffer, buffer.count)
                if count > 0 {
                    guard data.count + count <= 1024 * 1024 else { return nil }
                    data.append(contentsOf: buffer.prefix(count))
                } else if count < 0 && errno == EINTR {
                    continue
                } else if count < 0 && errno != EAGAIN {
                    return nil
                } else if finished {
                    return process.terminationStatus == 0 ? data : nil
                } else {
                    finished = done.wait(timeout: .now() + .milliseconds(15)) == .success
                }
            }
            return nil
        }
    }
}
