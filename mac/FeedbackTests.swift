import AppKit
import SwiftUI

// Synthetic values only. Never write to the pasteboard, open a browser or post an issue.
@MainActor enum FeedbackTests {
    static func run() throws {
        let secret = "UNEXPECTED"
        var report = Report()
        report.name = secret
        report.owner = secret
        report.appId = secret
        report.node = "/Users/" + secret
        report.agy = "/tmp/" + secret
        report.engine = .antigravity
        report.agyReady = true
        report.nodeReady = true
        report.issues = [secret]
        var h = Health()
        h.lastEvent = secret
        h.project = secret
        h.lastError = "wechat_expired"
        h.connection = secret
        h.activity = secret
        let events = ["wechat_expired", "writer_busy", "send_error", secret, "owner_message", "turn_error"].map {
            Activity(id: 0, hour: secret, code: $0, text: secret)
        }
        let member = FeedbackContext(.member, engine: .antigravity, bound: true, enabled: true,
                                     expired: true, report: report, health: h, events: events)
        let summary = member.summary
        for text in ["微信成员", "Antigravity", "Node.js", "授权过期", "wechat_expired, writer_busy, send_error"] {
            precondition(summary.contains(text))
        }
        for text in [secret, "owner_message", "turn_error", "飞书", "Codex", "/Users/", "/tmp/"] {
            precondition(!summary.contains(text))
        }
        let feishu = FeedbackContext(.feishu, engine: .codex, bound: true, enabled: false, report: Report())
        precondition(feishu.summary.contains("已暂停") && feishu.summary.contains("飞书 CLI"))
        let app = FeedbackContext(.app)
        precondition(!app.summary.contains("微信") && !app.summary.contains("飞书"))
        let input = "点击 + 后没有反应 &body=其他?\n测试 #3 %25 👋"
        let draft = FeedbackIssue(kind: .problem, input: input, context: member, diagnostics: true)!
        func fields(_ d: FeedbackIssue) -> [String: String] {
            let url = d.url
            precondition(url.scheme == "https" && url.host == "github.com" && url.path == "/xuhaoyuan/FeishuCodex/issues/new")
            precondition(!url.absoluteString.contains("+") && url.fragment == nil && url.absoluteString.utf8.count <= 3800)
            return Dictionary(uniqueKeysWithValues: URLComponents(url: url, resolvingAgainstBaseURL: false)!.queryItems!.map { ($0.name,$0.value!) })
        }
        precondition(!draft.pasteBody && draft.body.hasPrefix(input) && draft.body.contains("诊断摘要"))
        precondition(fields(draft) == ["title": draft.title, "body": draft.body] && !draft.body.contains(secret))
        let plain = FeedbackIssue(kind: .idea, input: input, context: member, diagnostics: false)!
        precondition(plain.body == input && !plain.title.contains("Antigravity") && !plain.title.contains("macOS"))
        let long = String(repeating: "微信登录", count: 460)
        let oversized = FeedbackIssue(kind: .setup, input: long, context: member, diagnostics: false)!
        precondition(oversized.pasteBody && fields(oversized) == ["title": oversized.title] && oversized.body == long)
        for privateInput in [" \n ", "邮箱 test@example.org", "token=not-for-sharing", "验证码 123456",
                             "手机号 13800000000", "在 /Users/test 目录", "https://example.org", "sk-" + String(repeating: "x", count: 30),
                             "Bearer fake-token", "不可见\u{202e}字符", String(repeating: "字", count: FeedbackIssue.limit + 1)] {
            precondition(FeedbackIssue(kind: .setup, input: privateInput, context: app, diagnostics: true) == nil)
        }
        let choices = [("应用", app), (String(repeating: "长", count: 32), member)]
        for issue in [nil, draft, oversized] {
            let sheet = FeedbackSheet(choices: choices, preview: issue)
            let size = NSHostingController(rootView: sheet).sizeThatFits(in: CGSize(width: 522, height: 555))
            precondition(size.width <= 523 && size.height <= 530 && size.height > 200, "Feedback sheet size \(size)")
        }
        try deliveryTests()
        print("PASS · GitHub feedback privacy, diagnostics, URL encoding, long text fallback and preview")
    }

    private static func deliveryTests() throws {
        let report = FeedbackContext(.app).summary + "\n检查范围 · Codex、Antigravity · 飞书、微信\n飞书 / Codex · lark_cli_unavailable, needs_login"
        let context = FeedbackContext(diagnosis: report)
        precondition(context.summary == report)
        let draft = FeedbackIssue(kind: .problem, input: "", context: context, diagnostics: true)!
        precondition(draft.body.contains("lark_cli_unavailable") && draft.body.contains("本机诊断后"))
        precondition(FeedbackIssue(kind: .problem, input: " ", context: context, diagnostics: false) == nil)
        let plain = FeedbackIssue(kind: .problem, input: "收不到回复", context: context, diagnostics: false)!
        precondition(plain.body == "收不到回复" && !plain.title.contains("Codex"))
        for unsafe in ["/Users/example", "验证码 123456", "token=hidden", "https://example.invalid"] {
            let rejected = FeedbackContext(diagnosis: report + "\n" + unsafe)
            precondition(rejected.summary.isEmpty)
            precondition(FeedbackIssue(kind: .problem, input: "", context: rejected, diagnostics: true) == nil)
        }

        let path = URL(fileURLWithPath: "/fixture/gh")
        let issuePath = "https://github.com/xuhaoyuan/FeishuCodex/issues/42"
        var calls: [FeedbackGitHub.Request] = []
        var identity: String? = "example-user"
        var receipt: String? = #"{"number":42,"url":"\#(issuePath)"}"#
        let mock = FeedbackGitHub(locate: { path }, invoke: { request in
            calls.append(request)
            precondition(request.executable == path)
            precondition(request.environment["GH_HOST"] == "github.com")
            precondition(request.environment.keys.allSatisfy {
                !["GH_REPO","GH_TOKEN","GITHUB_TOKEN","GH_DEBUG","GH_CONFIG_DIR"].contains($0) && !$0.contains("PROXY")
            })
            precondition(request.arguments.prefix(4) == ["api","--hostname","github.com","--method"])
            if request.input == nil {
                precondition(request.arguments[4] == "GET" && request.arguments[5] == "https://api.github.com/user")
                return identity.map { Data("{\"login\":\"\($0)\"}".utf8) }
            }
            precondition(request.arguments[4] == "POST" && request.arguments[5] == "https://api.github.com/repos/xuhaoyuan/FeishuCodex/issues")
            precondition(request.arguments[6...7] == ["--input","-"])
            precondition(!request.arguments.joined().contains("lark_cli_unavailable"))
            return receipt.map { Data($0.utf8) }
        })
        let account = mock.account()!
        precondition(account.login == identity && calls.count == 1 && calls[0].input == nil)
        var phase = FeedbackGitHub.Delivery.ready(account)
        // Cancellation during preview must not issue any POST.
        phase = .checking
        precondition(phase.beginSend() == nil && calls.count == 1)
        phase = .ready(account)
        let approved = phase.beginSend()!
        precondition(phase == .sending && phase.beginSend() == nil)
        phase = mock.submit(draft, as: approved)
        precondition(phase == .sent(URL(string: issuePath)!) && !phase.canEdit && phase.beginSend() == nil)
        precondition(calls.count == 3 && calls[1].input == nil)
        let posted = try JSONSerialization.jsonObject(with: calls[2].input!) as! [String:String]
        precondition(posted == ["title": draft.title, "body": draft.body])
        identity = "other"
        precondition(mock.submit(draft, as: account) == .changed && calls.last?.input == nil && calls.count == 4)
        for invalid in [nil, "", "bad/login", "account@example.org"] {
            identity = invalid
            precondition(mock.account() == nil && calls.last?.input == nil)
        }
        identity = account.login
        for failure in [nil, "private error details", #"{"number":42,"url":"https://example.org/issues/42"}"#,
                        #"{"number":43,"url":"\#(issuePath)"}"#] {
            receipt = failure
            let before = calls.count
            phase = mock.submit(draft, as: account)
            precondition(phase == .uncertain && !phase.canEdit && phase.beginSend() == nil)
            precondition(calls.count == before + 2 && calls[before].input == nil && calls[before+1].input != nil)
        }

        let missing = FeedbackGitHub(locate: { nil }, invoke: { _ in preconditionFailure("No process expected") })
        precondition(missing.account() == nil)
        let initial = FeedbackSheet(diagnosis: report)
        var views = [initial]
        for state in [FeedbackGitHub.Delivery.ready(account), .sending, .changed, .uncertain, .browser,
                      .openedBrowser, .sent(URL(string: issuePath)!)] {
            views.append(FeedbackSheet(choices: [("诊断",context)], preview: draft, delivery: state))
        }
        for view in views {
            let size = NSHostingController(rootView: view).sizeThatFits(in: CGSize(width: 522, height: 555))
            precondition(size.width <= 523 && size.height <= 530 && size.height > 200)
        }
        print("PASS · Diagnosis consent, GitHub identity guard, single simulated POST, receipt validation and browser fallback")
    }
}
