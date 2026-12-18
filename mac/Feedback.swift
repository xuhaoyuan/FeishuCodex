import AppKit
import SwiftUI

// Diagnostics are built from a small projection of existing state. Do not
// serialize a Report, read log files or include the local account label.
struct FeedbackContext {
    enum Area: String {
        case app = "应用", diagnosis = "应用诊断", feishu = "飞书", wechat = "微信主账号", member = "微信成员"
    }
    let area: Area
    let summary: String

    private static let errors: Set<String> = [
        "startup_error", "wechat_error", "wechat_retry", "wechat_expired", "lark_identity_mismatch",
        "lark_ws_locked", "lark_ws_timeout", "lark_ws_disconnected", "lark_ws_closed",
        "writer_busy", "workspace_busy", "codex_retry", "turn_error", "route_error", "send_error",
        "file_error", "inbox_error", "section_failed", "stream_unavailable", "stream_close_failed",
        "stream_uncertain", "panel_failed", "panel_update_failed", "card_failed", "card_update_failed",
        "wechat_quote_mismatch", "wechat_approval_no_receipt", "feedback_unavailable", "progress_unavailable"
    ]

    // Only accept an app-generated checklist. Drop the whole block if a
    // path, credential or other unexpected private value is detected.
    init(diagnosis: String) {
        area = .diagnosis
        let text = diagnosis.trimmingCharacters(in: .whitespacesAndNewlines)
        summary = text.isEmpty || FeedbackIssue.warning(text) != nil ? "" : text
    }

    init(_ area: Area, engine: Engine? = nil, bound: Bool = false, enabled: Bool = false,
         expired: Bool = false, online: Bool = false, report: Report? = nil,
         health: Health = Health(), events: [Activity] = []) {
        self.area = area
        let os = ProcessInfo.processInfo.operatingSystemVersion
        var lines = ["AgentLink \(appVersion) · macOS \(os.majorVersion).\(os.minorVersion).\(os.patchVersion)"]
        if area != .app {
            let status = !bound ? "未绑定" : expired ? "授权过期" : !enabled ? "已暂停" : online ? "在线" : "未连接"
            lines.append([area.rawValue, engine?.title, status].compactMap { $0 }.joined(separator: " · "))
        }
        if let report {
            func result(_ ok: Bool) -> String { ok ? "正常" : "未就绪" }
            var checks = ["Node.js " + result(report.nodeReady), report.engine.title + (report.ready ? " 已登录" : " 未确认登录")]
            if area == .feishu { checks.append("飞书 CLI " + result(report.larkReady)) }
            lines.append("最近检查 · " + checks.joined(separator: " · "))
        }
        var codes: [String] = []
        let outstanding = engine.flatMap { health.agentFailure(for: $0)?.rawValue }
        for code in [outstanding ?? "", health.lastError, health.lastEvent] + events.map(\.code)
            where (Self.errors.contains(code) || AgentFailure(rawValue: code) != nil) && !codes.contains(code) {
            codes.append(code)
            if codes.count == 3 { break }
        }
        if !codes.isEmpty { lines.append("近期异常 · " + codes.joined(separator: ", ")) }
        summary = lines.joined(separator: "\n")
    }

    @MainActor static func choices(_ m: Model) -> [(label: String, context: Self)] {
        let r = m.report
        let checked = !r.node.isEmpty || r.ready || !r.issues.isEmpty
        let feishu = Self(.feishu, engine: m.config?.bindings.feishu ?? (checked ? r.engine : nil),
                          bound: m.config != nil, enabled: m.enabled || m.config?.enabled == true,
                          online: m.workerOnline, report: checked ? r : nil, health: m.health, events: m.events)
        var choices = [(Area.app.rawValue, Self(.app)), (Area.feishu.rawValue, feishu)]
        for account in m.weChatAccounts {
            let area: Area = account.memberID == nil ? .wechat : .member
            let label = area == .member ? area.rawValue + " · " + account.memberName : area.rawValue
            let context = Self(area, engine: account.profile?.engine ?? account.report?.engine,
                               bound: account.bound, enabled: account.enabled, expired: account.expired,
                               online: account.online, report: account.report, health: account.health, events: account.events)
            choices.append((label, context))
        }
        return choices
    }
}

struct FeedbackIssue: Identifiable {
    enum Kind: String, CaseIterable {
        case problem = "使用问题", setup = "安装与登录", idea = "功能建议"
    }
    let id = UUID()
    let title: String
    let body: String
    let url: URL
    let pasteBody: Bool
    static let limit = 2000
    static let destination = "https://github.com/xuhaoyuan/FeishuCodex/issues/new"

    // Catch common accidental pastes before previewing a draft.
    // Users still review the exact text, including anything they typed.
    static func warning(_ input: String) -> String? {
        if input.utf8.count > 16000 || input.count > limit { return "内容过长，请缩短后再预览。" }
        if input.unicodeScalars.contains(where: {
            ($0.value < 32 && ![9, 10, 13].contains($0.value)) || $0.properties.isBidiControl
        }) { return "内容含有不可见的控制字符，请改用纯文字描述。" }
        let sensitive = [
            #"(?i)(?:https?://|file:|~/|/(?:Users|Volumes|private|var|tmp|Applications|Library|home|etc|usr|opt)/)"#,
            #"(?i)(?:[\w.+-]+@[\w.-]+\.[\w-]+|1[3-9]\d{9}|(?<![A-Za-z0-9_])(?:cli_|ou_|om_|oc_|wxid_|gh[pousr]_|github_pat_|sk-)[\w-]{6,})"#,
            #"(?i)(?:bearer\s+\S+|(?:token|secret|password|api[_ -]?key|密钥|密码|验证码)["']?\s*[=:：]\s*\S+|(?:验证码|口令)\s*(?:是|为)?\s*\d{4,8}|[A-Za-z0-9_-]{32,})"#
        ]
        if sensitive.contains(where: { input.range(of: $0, options: .regularExpression) != nil }) {
            return "可能含有账号、密钥、链接或路径，请先删除这些内容。"
        }
        return nil
    }

    init?(kind: Kind, input: String, context: FeedbackContext, diagnostics: Bool) {
        let trimmed = input.trimmingCharacters(in: .whitespacesAndNewlines)
        let automatic = context.area == .diagnosis && diagnostics && !context.summary.isEmpty
        let message = automatic && trimmed.isEmpty ? "本机诊断后问题仍未解决。" : trimmed
        guard !message.isEmpty, Self.warning(input) == nil else { return nil }
        let first = message.prefix { !$0.isNewline }
        let excerpt = first.prefix(42)
        let prefix = "[\(context.area.rawValue) · \(kind.rawValue)]"
        title = excerpt.utf8.count > 250 ? prefix : prefix + " " + excerpt + (excerpt.count < first.count ? "…" : "")
        body = message + (diagnostics && !context.summary.isEmpty ? "\n\n【诊断摘要】\n\n" + context.summary.replacingOccurrences(of: "\n", with: "  \n") : "")

        func issueURL(_ items: [URLQueryItem]) -> URL? {
            var parts = URLComponents(string: Self.destination)
            parts?.queryItems = items
            // GitHub decodes '+' as a space in query parameters.
            let query = parts?.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
            parts?.percentEncodedQuery = query
            return parts?.url
        }
        let subject = URLQueryItem(name: "title", value: title)
        guard let full = issueURL([subject, URLQueryItem(name: "body", value: body)]) else { return nil }
        pasteBody = full.absoluteString.utf8.count > 3800
        if pasteBody {
            guard let short = issueURL([subject]), short.absoluteString.utf8.count <= 3800 else { return nil }
            url = short
        } else {
            url = full
        }
    }
}

// Keep credentials inside gh. No shell, inherited environment, project directory,
// user-controlled API target, diagnostics in arguments, or app-level retries.
struct FeedbackGitHub {
    struct Account: Equatable {
        let executable: URL
        let login: String
    }

    enum Delivery: Equatable {
        case checking, browser, ready(Account), sending, changed, uncertain, sent(URL), openedBrowser

        mutating func beginSend() -> Account? {
            guard case let .ready(account) = self else { return nil }
            self = .sending
            return account
        }

        var canEdit: Bool {
            switch self {
            case .checking, .ready, .browser, .changed: return true
            default: return false
            }
        }
    }

    struct Request {
        let executable: URL
        let input: Data?
        var arguments: [String] {
            let base = ["api", "--hostname", "github.com", "--method"]
            if input == nil {
                return base + ["GET", "https://api.github.com/user", "--jq", "{login: .login}"]
            }
            return base + ["POST", "https://api.github.com/repos/xuhaoyuan/FeishuCodex/issues",
                           "--input", "-", "--header", "Content-Type: application/json",
                           "--jq", "{number: .number, url: .html_url}"]
        }

        var environment: [String: String] {
            ["PATH": "/usr/bin:/bin", "HOME": FileManager.default.homeDirectoryForCurrentUser.path,
             "LANG": "en_US.UTF-8", "GH_HOST": "github.com", "GH_PROMPT_DISABLED": "1",
             "GH_NO_UPDATE_NOTIFIER": "1", "GH_NO_EXTENSION_UPDATE_NOTIFIER": "1",
             "GH_NO_ANALYTICS": "1", "NO_COLOR": "1"]
        }
    }

    var locate: () -> URL? = findCLI
    var invoke: (Request) -> Data? = run

    private static func findCLI() -> URL? {
        for prefix in ["/opt/homebrew", "/usr/local", "/opt/local"] {
            let fixed = prefix + "/bin/gh"
            let url = URL(fileURLWithPath: fixed).resolvingSymlinksInPath()
            let cellar = "^" + prefix + #"/Cellar/gh/[0-9._]+/bin/gh$"#
            guard url.path == fixed || url.path.range(of: cellar, options: .regularExpression) != nil,
                  FileManager.default.isExecutableFile(atPath: url.path),
                  let attrs = try? FileManager.default.attributesOfItem(atPath: url.path),
                  attrs[.type] as? FileAttributeType == .typeRegular,
                  let owner = attrs[.ownerAccountID] as? NSNumber, [0, getuid()].contains(owner.uint32Value),
                  let mode = attrs[.posixPermissions] as? NSNumber, mode.intValue & 0o022 == 0 else { continue }
            return url
        }
        return nil
    }

    private static func run(_ request: Request) -> Data? {
        let task = Process()
        task.executableURL = request.executable
        task.arguments = request.arguments
        task.environment = request.environment
        task.currentDirectoryURL = URL(fileURLWithPath: "/")
        task.standardError = FileHandle.nullDevice
        let output = Pipe()
        task.standardOutput = output
        let input = Pipe()
        if request.input != nil {
            guard fcntl(input.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1) == 0 else { return nil }
            task.standardInput = input
        } else {
            task.standardInput = FileHandle.nullDevice
        }
        let done = DispatchSemaphore(value: 0)
        task.terminationHandler = { _ in done.signal() }
        do { try task.run() } catch { return nil }
        if let data = request.input {
            DispatchQueue.global(qos: .userInitiated).async {
                defer { try? input.fileHandleForWriting.close() }
                try? input.fileHandleForWriting.write(contentsOf: data)
            }
        }
        guard done.wait(timeout: .now() + .seconds(request.input == nil ? 10 : 35)) == .success else {
            if task.isRunning { task.terminate() }
            return nil
        }
        guard task.terminationStatus == 0 else { return nil }
        // jq projects at most a short username or issue reference. Do not
        // display subprocess output, raw API responses, or error details.
        return try? output.fileHandleForReading.read(upToCount: 4096)
    }

    func account() -> Account? {
        struct User: Decodable { let login: String }
        guard let path = locate(), let data = invoke(Request(executable: path, input: nil)),
              let user = try? JSONDecoder().decode(User.self, from: data),
              user.login.range(of: #"\A[A-Za-z0-9][A-Za-z0-9-]{0,38}\z"#, options: .regularExpression) != nil
        else { return nil }
        return Account(executable: path, login: user.login)
    }

    func submit(_ issue: FeedbackIssue, as approved: Account) -> Delivery {
        struct Receipt: Decodable { let number: Int; let url: String }
        guard let data = try? JSONSerialization.data(withJSONObject: ["title": issue.title, "body": issue.body]),
              account() == approved else { return .changed }
        // After POST even a timeout might mean success. Never fall through
        // to a second attempt or a prefilled form on an ambiguous result.
        guard let response = invoke(Request(executable: approved.executable, input: data)),
              let receipt = try? JSONDecoder().decode(Receipt.self, from: response),
              receipt.number > 0, receipt.url == Self.issues.absoluteString + "/" + String(receipt.number),
              let url = URL(string: receipt.url) else { return .uncertain }
        return .sent(url)
    }

    static let issues = URL(string: "https://github.com/xuhaoyuan/FeishuCodex/issues")!
}

@MainActor struct FeedbackSheet: View {
    @Environment(\.dismiss) private var dismiss
    // Freeze choices so a reordered member list cannot silently substitute
    // another user's diagnostics after the user has reviewed the form.
    @State private var choices: [(label: String, context: FeedbackContext)]
    @State private var selection = 0
    @State private var kind = FeedbackIssue.Kind.problem
    @State private var input = ""
    @State private var includeDiagnostics = true
    @State private var preview: FeedbackIssue?
    @State private var delivery: FeedbackGitHub.Delivery = .checking
    @State private var notice = ""

    init(m: Model) {
        self.init(choices: FeedbackContext.choices(m))
    }

    init(diagnosis: String) {
        self.init(choices: [("诊断", FeedbackContext(diagnosis: diagnosis))])
    }

    init(choices: [(label: String, context: FeedbackContext)], preview: FeedbackIssue? = nil,
         delivery: FeedbackGitHub.Delivery = .checking) {
        _choices = State(initialValue: choices)
        _includeDiagnostics = State(initialValue: !choices[0].context.summary.isEmpty)
        _preview = State(initialValue: preview)
        _delivery = State(initialValue: delivery)
    }

    private var context: FeedbackContext { choices[selection].context }
    private var diagnosis: Bool { context.area == .diagnosis }
    private var title: String {
        if preview == nil { return diagnosis ? "问题未解决，是否发送反馈？" : "问题反馈" }
        if case .sent = delivery { return "已发送反馈" }
        return "预览反馈"
    }

    private var subtitle: String {
        if case .sent = delivery { return "已创建公开的 GitHub Issue，点击下方链接可以查看进展。" }
        return "反馈会在 GitHub 公开。请勿填写姓名、账号、聊天记录或其他隐私。"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 15) {
            HStack(spacing: 12) {
                Mark(icon: "bubble.left.and.exclamationmark.bubble.right", tint: .blue, size: 38)
                VStack(alignment: .leading, spacing: 4) {
                    Text(title).font(.title2.bold())
                    Text(subtitle)
                        .font(.callout).foregroundStyle(.secondary)
                }
            }
            if let preview { review(preview) } else { compose }
        }
        .padding(22).frame(width: 522).interactiveDismissDisabled()
    }

    private var compose: some View {
        VStack(alignment: .leading, spacing: 12) {
            if !diagnosis {
                HStack(spacing: 18) {
                    Picker("类型", selection: $kind) {
                        ForEach(FeedbackIssue.Kind.allCases, id: \.self) { type in Text(type.rawValue).tag(type) }
                    }.frame(width: 178)
                    Picker("相关位置", selection: $selection) {
                        ForEach(choices.indices, id: \.self) { index in Text(choices[index].label).lineLimit(1).tag(index) }
                    }.frame(maxWidth: .infinity)
                }.controlSize(.large)
            }
            Text(diagnosis ? (includeDiagnostics ? "补充遇到的情况（选填）" : "遇到了什么情况？") :
                    kind == .idea ? "你希望增加什么功能？" : "做了什么操作，遇到了什么情况？").font(.headline)
            TextEditor(text: $input).font(.body).padding(7).frame(height: 120)
                .background(Color(nsColor: .textBackgroundColor), in: RoundedRectangle(cornerRadius: 8))
                .overlay(RoundedRectangle(cornerRadius: 8).stroke(Color.primary.opacity(0.18)))
                .accessibilityLabel("反馈内容")
            HStack {
                if let warning = FeedbackIssue.warning(input) { Text(warning).foregroundColor(.orange) }
                Spacer()
                Text("\(input.count) / \(FeedbackIssue.limit)").foregroundStyle(.secondary).monospacedDigit()
            }.font(.callout)
            Toggle("附上诊断摘要", isOn: $includeDiagnostics).disabled(context.summary.isEmpty)
            Text(guidance).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            Divider()
            HStack {
                Button(diagnosis ? "暂不发送" : "取消") { dismiss() }.keyboardShortcut(.cancelAction)
                Spacer()
                Button("预览反馈") { prepare() }.buttonStyle(.borderedProminent).accessibilityIdentifier("feedback.preview")
                    .disabled((!diagnosis || !includeDiagnostics) && input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
                              FeedbackIssue.warning(input) != nil)
            }.controlSize(.large)
        }
    }

    private var guidance: String {
        if context.summary.isEmpty { return "诊断内容不适合公开，已省略。请用自己的话描述问题。" }
        if !includeDiagnostics { return "仅发送反馈类型、位置类别和你填写的内容。" }
        if diagnosis { return "包含应用和系统版本、本次检查结果。你可以先预览，确认后才会发送。" }
        if selection == 0 { return "仅包含应用和系统版本。选择相关账号可附上连接与检查结果。" }
        return "包含版本、智能体、连接与检查结果及常见错误代码。不会附上账号名或日志原文。"
    }

    private func prepare() {
        guard preview == nil,
              let draft = FeedbackIssue(kind: kind, input: input, context: context, diagnostics: includeDiagnostics)
        else { return }
        preview = draft
        delivery = .checking
        Task {
            let login = await Task.detached { FeedbackGitHub().account() }.value
            guard preview?.id == draft.id, delivery == .checking else { return }
            delivery = login.map(FeedbackGitHub.Delivery.ready) ?? .browser
        }
    }

    private func review(_ draft: FeedbackIssue) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            ScrollView {
                VStack(alignment: .leading, spacing: 10) {
                    Text(verbatim: draft.title).font(.headline)
                    Divider()
                    Text(verbatim: draft.body)
                }.frame(maxWidth: .infinity, alignment: .leading).textSelection(.enabled).padding(13)
            }.frame(height: 186).background(Color(nsColor: .textBackgroundColor), in: RoundedRectangle(cornerRadius: 9))
            Text("公开反馈至 GitHub · xuhaoyuan/FeishuCodex").font(.callout.weight(.medium))
            details(draft).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            if !notice.isEmpty { Text(notice).font(.callout).foregroundColor(.secondary).textSelection(.enabled) }
            Divider()
            HStack {
                if delivery != .sending {
                    Button(delivery.canEdit ? "取消" : "关闭") { dismiss() }.keyboardShortcut(.cancelAction)
                    if delivery.canEdit { Button("返回修改") { preview = nil; notice = "" } }
                    Spacer()
                    Button("复制内容") {
                        if copy(draft.title + "\n\n" + draft.body) { notice = "已复制标题和正文。" }
                    }
                    if case .ready = delivery {
                        Button("公开发送") { send(draft) }.buttonStyle(.borderedProminent)
                            .accessibilityIdentifier("feedback.submit")
                    } else if delivery == .browser {
                        Button(draft.pasteBody ? "复制并前往 GitHub" : "前往 GitHub") { openBrowser(draft) }
                            .buttonStyle(.borderedProminent)
                    }
                } else {
                    ProgressView().controlSize(.small)
                    Text("正在发送…")
                }
            }.controlSize(.large)
        }
    }

    @ViewBuilder private func details(_ draft: FeedbackIssue) -> some View {
        switch delivery {
        case .checking: Text("正在检查 GitHub 登录状态，尚未发送反馈。")
        case .ready(let account):
            Text("将以 @\(account.login) 发送。反馈内容和你的 GitHub 用户名对所有人可见。")
        case .changed: Text("GitHub 登录状态已变化，未发送反馈。请返回并重新预览。")
        case .browser:
            Text(draft.pasteBody
                 ? "无法直接发送。内容较长，将复制正文并在浏览器预填标题。登录 GitHub 后按 ⌘V 粘贴正文，确认后提交。"
                 : "无法直接发送。可将以上内容交给浏览器预填 GitHub 表单，请登录后检查并提交。")
        case .openedBrowser: Text(draft.pasteBody ? "请在 GitHub 粘贴正文，确认后提交。" : "请在 GitHub 网页中确认并提交。")
        case .sending: Text("请等待 GitHub 返回结果。")
        case .sent(let url):
            Link(url.absoluteString, destination: url).foregroundColor(.accentColor).textSelection(.enabled)
        case .uncertain:
            VStack(alignment: .leading, spacing: 4) {
                Text("未能确认发送结果。请先查看反馈列表，以免重复提交。")
                Link("查看 GitHub 反馈列表", destination: FeedbackGitHub.issues).foregroundColor(.accentColor)
            }
        }
    }

    private func send(_ draft: FeedbackIssue) {
        guard preview?.id == draft.id, let account = delivery.beginSend() else { return }
        notice = ""
        Task {
            delivery = await Task.detached { FeedbackGitHub().submit(draft, as: account) }.value
        }
    }

    private func openBrowser(_ draft: FeedbackIssue) {
        guard delivery == .browser, !draft.pasteBody || copy(draft.body) else { return }
        if NSWorkspace.shared.open(draft.url) {
            notice = ""
            delivery = .openedBrowser
        } else {
            notice = "无法打开浏览器，请复制内容后访问\n" + FeedbackIssue.destination
        }
    }

    private func copy(_ text: String) -> Bool {
        let board = NSPasteboard.general
        board.clearContents()
        guard board.setString(text, forType: .string) else {
            notice = "无法写入剪贴板，请选中预览文字手动复制。"
            return false
        }
        return true
    }
}
