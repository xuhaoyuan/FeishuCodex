import Foundation
import SwiftUI
import CoreImage

struct WeChatCredential: Codable {
    let owner: String
    let botId: String
    let token: String
    let baseURL: String
    let boundAt: Int64

    // Accept a bare iLink origin only. Neither paths nor percent-escaped hosts
    // belong in a credential that will later be used to send a bearer token.
    static func normalizedBaseURL(_ raw: String) -> String? {
        guard raw.utf8.count <= 90, raw.utf8.allSatisfy({ $0 < 128 }) else { return nil }
        let origin = raw.lowercased()
        guard origin.range(of: #"\Ahttps://ilinkai[0-9]{0,56}\.weixin\.qq\.com/?\z"#,
                           options: .regularExpression) != nil else { return nil }
        return origin.hasSuffix("/") ? String(origin.dropLast()) : origin
    }

    var isValid: Bool {
        Self.normalizedBaseURL(baseURL) == baseURL && boundAt > 0 &&
        boundAt <= Int64(Date().timeIntervalSince1970 * 1000) + 30_000 &&
        owner.range(of: #"\A[A-Za-z0-9_.-]{1,128}@im\.wechat\z"#, options: .regularExpression) != nil &&
        botId.range(of: #"\A[A-Za-z0-9_.-]{1,128}@im\.bot\z"#, options: .regularExpression) != nil &&
        (1...8192).contains(token.utf8.count) && token.utf8.allSatisfy { (33...126).contains($0) }
    }

    var ownerSuffix: String {
        let user = owner.prefix { $0 != "@" }
        return String(user.suffix(min(4, user.count / 2)))
    }
}

// HTTP redirects are never used. Only a validated IDC hint in the JSON
// response can change the host of the next poll.
private final class WeChatRedirectGuard: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

private enum WeChatLoginError: Error {
    case invalid, expired, blocked, bound, cancelled, network
    var message: String {
        switch self {
        case .invalid: return "无法验证微信返回的登录信息，已停止连接。"
        case .expired: return "二维码已过期，请重新扫码。"
        case .blocked: return "验证码错误次数过多，请稍后重试。"
        case .bound: return "微信已有绑定，请在手机微信的插件设置中核对连接。"
        case .cancelled: return "手机端已取消本次授权。"
        case .network: return "暂时无法连接微信，请检查网络后重试。"
        }
    }
}

private struct WeChatLoginAPI {
    static let origin = "https://ilinkai.weixin.qq.com"
    struct Response: Decodable {
        let ret, errcode: Int?
        let qrcode, qrcode_img_content, status, redirect_host: String?
        let ilink_user_id, ilink_bot_id, bot_token, baseurl: String?
    }

    let session: URLSession
    init() {
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.urlCredentialStorage = nil
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.timeoutIntervalForResource = 38
        session = URLSession(configuration: config, delegate: WeChatRedirectGuard(), delegateQueue: nil)
    }

    func request(_ url: URL, create: Bool, timeout: TimeInterval) async throws -> Response {
        var req = URLRequest(url: url, timeoutInterval: timeout)
        req.setValue("bot", forHTTPHeaderField: "iLink-App-Id")
        req.setValue(String(0x02040A), forHTTPHeaderField: "iLink-App-ClientVersion") // 2.4.10
        req.setValue("no-store", forHTTPHeaderField: "Cache-Control")
        if create {
            // Owner binding only. Never send another installation's credentials.
            req.httpMethod = "POST"
            req.httpBody = Data(#"{"local_token_list":[]}"#.utf8)
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.setValue("ilink_bot_token", forHTTPHeaderField: "AuthorizationType")
            let uin = String(UInt32.random(in: .min ... .max))
            req.setValue(Data(uin.utf8).base64EncodedString(), forHTTPHeaderField: "X-WECHAT-UIN")
        }
        let (bytes, response) = try await session.bytes(for: req)
        guard let http = response as? HTTPURLResponse, http.url == url else { throw WeChatLoginError.invalid }
        if http.statusCode == 408 || http.statusCode >= 500 { throw URLError(.timedOut) }
        guard (200...299).contains(http.statusCode) else { throw WeChatLoginError.invalid }
        var data = Data()
        for try await byte in bytes {
            guard data.count < 65_536 else { throw WeChatLoginError.invalid }
            data.append(byte)
        }
        guard let value = try? JSONDecoder().decode(Response.self, from: data),
              (value.ret ?? 0) == 0, (value.errcode ?? 0) == 0 else { throw WeChatLoginError.invalid }
        return value
    }

    func createQR() async throws -> (String, CGImage) {
        let url = URL(string: Self.origin + "/ilink/bot/get_bot_qrcode?bot_type=3")!
        let reply = try await request(url, create: true, timeout: 15)
        guard let ticket = reply.qrcode, (1...4096).contains(ticket.utf8.count),
              let content = reply.qrcode_img_content, let image = Self.makeQR(content) else {
            throw WeChatLoginError.invalid
        }
        return (ticket, image)
    }

    // The QR payload is rendered locally. It never becomes a request URL.
    static func makeQR(_ content: String) -> CGImage? {
        guard content.utf8.count <= 2000, let link = URLComponents(string: content),
              link.scheme == "https", link.host == "liteapp.weixin.qq.com",
              link.user == nil, link.password == nil, link.port == nil,
              let filter = CIFilter(name: "CIQRCodeGenerator") else { return nil }
        filter.setValue(Data(content.utf8), forKey: "inputMessage")
        filter.setValue("M", forKey: "inputCorrectionLevel")
        guard let image = filter.outputImage else { return nil }
        // Keep a pixel per QR module. SwiftUI enlarges it with no interpolation.
        if let bitmap = image.cgImage { return bitmap }
        return CIContext(options: [.cacheIntermediates: false]).createCGImage(image, from: image.extent)
    }

    func poll(_ origin: String, ticket: String, pin: String?) async throws -> Response {
        guard WeChatCredential.normalizedBaseURL(origin) == origin,
              var parts = URLComponents(string: origin + "/ilink/bot/get_qrcode_status") else {
            throw WeChatLoginError.invalid
        }
        var fields = [URLQueryItem(name: "qrcode", value: ticket)]
        if let pin { fields.append(URLQueryItem(name: "verify_code", value: pin)) }
        parts.queryItems = fields
        parts.percentEncodedQuery = parts.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        guard let url = parts.url else { throw WeChatLoginError.invalid }
        return try await request(url, create: false, timeout: 35)
    }
}

@MainActor private final class WeChatLoginModel: ObservableObject {
    enum Phase {
        case loading, scan(CGImage, String), scanned, input(Bool), verifying
        case review(String), failed(String)
    }
    @Published private(set) var phase: Phase = .loading
    @Published var code = ""
    private var submitted: String?
    private var job: Task<Void, Never>?
    private var session: URLSession?
    private var candidate: WeChatCredential?

    var canSubmit: Bool {
        (1...16).contains(code.utf8.count) && code.utf8.allSatisfy { (48...57).contains($0) }
    }

    func submit() {
        guard case .input = phase, canSubmit else { return }
        submitted = code
        code = ""
        phase = .verifying
    }

    func stop() {
        job?.cancel()
        job = nil
        session?.invalidateAndCancel()
        session = nil
        code = ""
        submitted = nil
        candidate = nil
        phase = .loading
    }

    func bind() -> WeChatCredential? {
        guard case .review = phase, let c = candidate, c.isValid else { return nil }
        stop()
        return WeChatCredential(owner: c.owner, botId: c.botId, token: c.token, baseURL: c.baseURL,
                                boundAt: Int64(Date().timeIntervalSince1970 * 1000))
    }

    func start(member: Bool) {
        stop()
        let api = WeChatLoginAPI()
        session = api.session
        job = Task {
            defer { api.session.invalidateAndCancel() }
            do {
                var notice = member ? "请这位成员用自己的微信扫码。" : "请用本人的手机微信扫一扫。"
                for attempt in 1...3 {
                    try Task.checkCancellation()
                    let (ticket, image) = try await api.createQR()
                    try Task.checkCancellation()
                    phase = .scan(image, notice)
                    do {
                        try await poll(api, ticket: ticket)
                        return
                    } catch let reason as WeChatLoginError {
                        try Task.checkCancellation()
                        guard attempt < 3, reason == .expired || reason == .blocked else { throw reason }
                        code = ""
                        submitted = nil
                        phase = .loading
                        notice = reason == .expired ? "上一个二维码已过期，请重新扫码。" : "验证码已失效，请重新扫码。"
                    }
                }
            } catch {
                guard !Task.isCancelled else { return }
                code = ""
                submitted = nil
                phase = .failed(((error as? WeChatLoginError) ?? .network).message)
            }
        }
    }

    private func poll(_ api: WeChatLoginAPI, ticket: String) async throws {
        var base = WeChatLoginAPI.origin
        var pin: String?
        var redirects = 0
        var failures = 0
        let expiry = ContinuousClock.now.advanced(by: .seconds(300))
        while ContinuousClock.now < expiry {
            try Task.checkCancellation()
            let result: WeChatLoginAPI.Response
            do {
                result = try await api.poll(base, ticket: ticket, pin: pin)
                failures = 0
            } catch let e as URLError {
                try Task.checkCancellation()
                if e.code != .timedOut { failures += 1 }
                guard failures < 3 else { throw WeChatLoginError.network }
                try await Task.sleep(nanoseconds: 1_000_000_000)
                continue
            }
            try Task.checkCancellation()
            guard ContinuousClock.now < expiry else { throw WeChatLoginError.expired }
            switch result.status ?? "" {
            case "wait": break
            case "scaned", "scanned":
                pin = nil
                phase = .scanned
            case "scaned_but_redirect":
                redirects += 1
                guard redirects <= 3, let host = result.redirect_host, !host.contains("/"),
                      let next = WeChatCredential.normalizedBaseURL("https://" + host) else {
                    throw WeChatLoginError.invalid
                }
                base = next
                pin = nil
                phase = .scanned
            case "expired": throw WeChatLoginError.expired
            case "verify_code_blocked": throw WeChatLoginError.blocked
            case "binded_redirect": throw WeChatLoginError.bound
            case "cancel", "cancelled", "canceled": throw WeChatLoginError.cancelled
            case let status where status.contains("need_verifycode"):
                phase = .input(pin != nil)
                pin = nil
                while submitted == nil {
                    if ContinuousClock.now >= expiry { throw WeChatLoginError.expired }
                    try await Task.sleep(nanoseconds: 200_000_000)
                }
                try Task.checkCancellation()
                pin = submitted
                submitted = nil
                continue
            case "confirmed":
                guard let owner = result.ilink_user_id, let id = result.ilink_bot_id,
                      let token = result.bot_token,
                      let origin = WeChatCredential.normalizedBaseURL(result.baseurl ?? base) else {
                    throw WeChatLoginError.invalid
                }
                let c = WeChatCredential(owner: owner, botId: id, token: token, baseURL: origin,
                                         boundAt: Int64(Date().timeIntervalSince1970 * 1000))
                guard c.isValid else { throw WeChatLoginError.invalid }
                candidate = c
                phase = .review(c.ownerSuffix)
                return
            default: throw WeChatLoginError.invalid
            }
            try await Task.sleep(nanoseconds: 1_000_000_000)
        }
        throw WeChatLoginError.expired
    }
}

@MainActor struct WeChatLoginView: View {
    var memberName: String? = nil
    var workspaceName: String? = nil
    var engine: Engine = .codex
    var sharing = false
    var ownerAccess = false
    let onSuccess: (WeChatCredential) -> Void
    let onCancel: () -> Void
    var onBack: (() -> Void)? = nil
    @StateObject private var login = WeChatLoginModel()
    @Environment(\.displayScale) private var displayScale

    var body: some View {
        VStack(spacing: 16) {
            Text(memberName.map { "为「" + $0 + "」绑定微信" } ?? "连接主账号微信")
                .font(.title2.bold()).lineLimit(2)
            if let workspaceName {
                HStack(spacing: 12) {
                    Label(engine.title, systemImage: "cpu").fixedSize()
                    Label(workspaceName, systemImage: "folder").lineLimit(2)
                }.font(.headline).foregroundStyle(.secondary)
            }
            content.frame(maxWidth: .infinity, minHeight: 242)
            Text("在手机微信「我 → 设置 → 插件」中查看或管理微信 ClawBot。")
                .font(.callout).foregroundStyle(.secondary)
            Divider()
            HStack {
                Button("取消") {
                    login.stop()
                    onCancel()
                }.keyboardShortcut(.cancelAction)
                if let onBack {
                    Button("上一步") {
                        login.stop()
                        onBack()
                    }
                }
                Spacer()
                switch login.phase {
                case .review:
                    Button("绑定并启动") {
                        if let credential = login.bind() { onSuccess(credential) }
                    }.buttonStyle(.borderedProminent)
                case .input:
                    refresh
                    Button("提交验证码") { login.submit() }
                        .keyboardShortcut(.defaultAction).disabled(!login.canSubmit)
                case .loading:
                    EmptyView()
                default: refresh
                }
            }.controlSize(.large)
        }
        .padding(24).frame(width: 448)
        .multilineTextAlignment(.center)
        .onAppear { login.start(member: memberName != nil) }
        .onDisappear { login.stop() }
    }

    private var refresh: some View {
        Button("刷新二维码") { login.start(member: memberName != nil) }
    }

    @ViewBuilder private var content: some View {
        switch login.phase {
        case .loading:
            ProgressView("正在申请微信二维码…")
        case .scan(let image, let notice):
            let module = CGFloat(image.width) / displayScale
            let side = module * max(1, floor(200 / module))
            VStack(spacing: 12) {
                Image(decorative: image, scale: 1).resizable().interpolation(.none)
                    .frame(width: side, height: side)
                    .frame(width: 236, height: 236).background(.white, in: RoundedRectangle(cornerRadius: 10))
                    .privacySensitive()
                Text(notice).font(.headline)
                Text("请勿转发二维码。手机确认后，还需在本机核对绑定。")
                    .font(.callout).foregroundStyle(.secondary)
            }
        case .scanned:
            ProgressView("已扫码，请在手机微信中确认。")
        case .input(let retry):
            VStack(spacing: 14) {
                Image(systemName: "lock.shield").font(.largeTitle).foregroundStyle(.tint)
                Text(retry ? "数字不匹配，请重新输入" : "输入手机微信显示的数字").font(.headline)
                SecureField("验证码", text: $login.code).textFieldStyle(.roundedBorder)
                    .controlSize(.large).frame(width: 180).privacySensitive()
                Text("仅用于本次微信验证，请勿发送到聊天中。")
                    .font(.callout).foregroundStyle(.secondary)
            }
        case .verifying:
            ProgressView("正在验证，请留意手机微信提示…")
        case .review(let suffix):
            VStack(spacing: 14) {
                Image(systemName: "person.crop.circle.badge.checkmark")
                    .font(.system(size: 42)).foregroundStyle(.green)
                Text("微信账号标识 · ••••" + suffix).font(.title3.weight(.semibold))
                Text(memberName == nil ? "请确认刚才扫码的是你的主账号。" : "请核对扫码成员的微信账号。")
                Text(accessNotice)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(12).background(Color.orange.opacity(0.10), in: RoundedRectangle(cornerRadius: 10))
                Text("首次连接会发送使用说明。取消则不保存本次授权凭据。")
                    .font(.callout).foregroundStyle(.secondary)
            }
        case .failed(let message):
            VStack(spacing: 14) {
                Image(systemName: "exclamationmark.circle").font(.largeTitle).foregroundStyle(.orange)
                Text(message).font(.headline)
            }
        }
    }

    private var accessNotice: String {
        guard memberName != nil else {
            return "主账号可使用本机项目清单，智能体可执行命令和修改文件。家人请从「微信成员」单独添加。"
        }
        let login = "成员使用这台 Mac 的 " + engine.title + " 登录和额度。"
        if ownerAccess { return login + "已授予主账号权限，可执行命令、修改本机文件，也可能访问工作区外的文件。" }
        if sharing { return login + "已开放全部现有及新增工作区，成员可查看、修改或删除所选目录中的文件。" }
        return login + "仅开放成员的专属工作区。"
    }
}
