import Foundation
import Darwin

/// Exercises storage in a temporary root only. No Keychain API or live profile is accessed.
enum VaultTests {
    static func run() throws {
        let fm = FileManager.default
        let root = URL(fileURLWithPath: "/private/tmp/AgentLinkVault-" + UUID().uuidString)
        try fm.createDirectory(at: root, withIntermediateDirectories: false,
                               attributes: [.posixPermissions: 0o700])
        defer { try? fm.removeItem(at: root) }
        let login = WeChatCredential(owner: "test0001@im.wechat", botId: "test0001@im.bot",
                                     token: "fake-vault-credential", baseURL: "https://ilinkai.weixin.qq.com",
                                     boundAt: 1234)
        let key = UUID(), member = UUID()
        let primary = WeChatVault(root: root, key: key, memberID: nil)
        let secondary = WeChatVault(root: root, key: key, memberID: member)
        let parent = root.appendingPathComponent("wechat-vault")
        let slot = parent.appendingPathComponent("primary." + key.uuidString)
        let pending = slot.appendingPathExtension("pending")
        let other = parent.appendingPathComponent(member.uuidString + "." + key.uuidString)
        let payload = slot.appendingPathComponent("login.gcm")
        let secret = slot.appendingPathComponent("binding.key")
        func require(_ condition: Bool, line: UInt = #line) { precondition(condition, "vault line \(line)") }
        func mustFail(_ run: () throws -> Void, line: UInt = #line) {
            do { try run(); preconditionFailure("unexpected vault success at line \(line)") } catch {}
        }
        func permissions(_ file: URL) throws -> Int {
            let attrs = try fm.attributesOfItem(atPath: file.path)
            return (attrs[.posixPermissions] as! NSNumber).intValue
        }
        try require(primary.read() == nil)
        var reads = 0
        func simulatedKeychain() -> WeChatCredential { reads += 1; return login }
        try require(primary.resolve(orKeychain: simulatedKeychain).token == login.token)
        require(reads == 1)
        require(!fm.fileExists(atPath: parent.path))
        mustFail { try primary.change(toLocal: true) { throw WeChatVault.Problem.invalid } }
        require(!fm.fileExists(atPath: parent.path))
        try primary.change(toLocal: true) { login }
        try require(primary.enabled())
        try require(permissions(parent) == 0o700)
        try require(permissions(slot) == 0o700)
        try require(permissions(payload) == 0o600)
        try require(permissions(secret) == 0o600)
        let ciphertext = try Data(contentsOf: payload)
        let raw = try Data(contentsOf: secret)
        require(raw.count == 32 && ciphertext.range(of: Data(login.token.utf8)) == nil)
        let afterUpdate = WeChatVault(root: root, key: key, memberID: nil)
        try require(afterUpdate.resolve(orKeychain: simulatedKeychain).token == login.token)
        require(reads == 1)
        try require(secondary.read() == nil)
        try secondary.change(toLocal: true) { login }
        try require(Data(contentsOf: other.appendingPathComponent("binding.key")) != raw)
        try require(Data(contentsOf: other.appendingPathComponent("login.gcm")) != ciphertext)
        try require(secondary.read()?.token == login.token)

        // Moving both files together to another binding must still fail authentication.
        try fm.removeItem(at: other)
        try fm.copyItem(at: slot, to: other)
        mustFail { _ = try secondary.read() }
        try secondary.remove()
        try require(primary.read()?.token == login.token)
        var damaged = ciphertext
        damaged[damaged.count - 1] ^= 1
        try damaged.write(to: payload)
        try fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: payload.path)
        mustFail { _ = try primary.resolve(orKeychain: simulatedKeychain) }
        require(reads == 1)
        try require(primary.enabled())
        try ciphertext.write(to: payload)
        try fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: payload.path)
        try require(primary.read()?.token == login.token)
        mustFail { try primary.change(toLocal: false) { throw WeChatVault.Problem.invalid } }
        try require(primary.read()?.token == login.token)
        try fm.setAttributes([.posixPermissions: 0o644], ofItemAtPath: secret.path)
        mustFail { _ = try primary.read() }
        try fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: secret.path)
        let outside = root.appendingPathComponent("outside")
        try fm.linkItem(at: secret, to: outside)
        mustFail { _ = try primary.read() }
        try fm.removeItem(at: secret)
        mustFail { _ = try primary.read() }
        try fm.createSymbolicLink(at: secret, withDestinationURL: outside)
        mustFail { _ = try primary.read() }
        try primary.change(toLocal: false) { login }
        try require(primary.read() == nil)
        try require(Data(contentsOf: outside) == raw)
        try fm.createSymbolicLink(at: slot, withDestinationURL: root)
        mustFail { _ = try primary.read() }
        mustFail { try primary.remove() }
        try fm.removeItem(at: slot)
        try fm.createSymbolicLink(at: pending, withDestinationURL: root)
        mustFail { try primary.change(toLocal: true) { login } }
        try fm.removeItem(at: pending)

        // Interrupted commits/removals are never active. Only the named staging area is reclaimed.
        try primary.change(toLocal: true) { login }
        try fm.moveItem(at: slot, to: pending)
        try require(primary.read() == nil)
        require(!fm.fileExists(atPath: pending.path))
        try primary.change(toLocal: true) { login }
        try require(Data(contentsOf: secret) != raw)
        try primary.change(toLocal: false) { login }
        try primary.remove()
        try require(primary.read() == nil)
        try require(primary.resolve(orKeychain: simulatedKeychain).token == login.token)
        require(reads == 2)
        try fm.setAttributes([.posixPermissions: 0o755], ofItemAtPath: parent.path)
        mustFail { try primary.change(toLocal: true) { login } }
        try fm.removeItem(at: parent)
        try fm.createSymbolicLink(at: parent, withDestinationURL: root)
        mustFail { _ = try primary.read() }
        mustFail { try primary.change(toLocal: true) { login } }
        try require(Data(contentsOf: outside) == raw)
        print("PASS · 微信本机授权、重启读取、逐绑定隔离、篡改拒绝、安全权限和中断恢复")
    }
}
