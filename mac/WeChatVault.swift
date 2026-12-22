import Foundation
import CryptoKit
import Darwin

/// Optional local copy of one binding. The key and payload are separate files
/// under the current user's private app data. This protects against an exposed
/// payload alone, not a process running with the same user's access.
struct WeChatVault {
    enum Problem: Error { case unsafe, io, invalid }
    private static let lock = NSLock()
    private static let keyName = "binding.key"
    private static let dataName = "login.gcm"
    private let root: URL
    private let name: String
    private var pending: String { name + ".pending" }
    private var aad: Data { Data(("AgentLink/WeChat/v1/" + name).utf8) }

    init(root: URL, key: UUID, memberID: UUID?) {
        self.root = root
        name = (memberID?.uuidString ?? "primary") + "." + key.uuidString
    }

    // The directory itself is the commit marker. Invalid contents in a
    // committed directory never cause a silent switch to a different store.
    func enabled() throws -> Bool {
        try withVault(create: false) { parent in
            guard let parent, let fd = try Self.directory(parent, name) else { return false }
            close(fd)
            return true
        }
    }

    func read() throws -> WeChatCredential? {
        try withVault(create: false) { parent in
            guard let parent else { return nil }
            try discardPending(parent)
            guard let fd = try Self.directory(parent, name) else { return nil }
            defer { close(fd) }
            return try decrypt(fd)
        }
    }

    func resolve(orKeychain retrieve: () throws -> WeChatCredential) throws -> WeChatCredential {
        if let local = try read() { return local }
        return try retrieve()
    }

    /// Access to the original Keychain item is requested only on explicit
    /// migration, outside the file lock. Keep that item intact for rollback.
    func change(toLocal enabled: Bool, authorize: () throws -> WeChatCredential) throws {
        let login = try authorize()
        guard login.isValid else { throw Problem.invalid }
        if !enabled {
            try remove()
            return
        }
        try withVault(create: true) { parent in
            guard let parent else { throw Problem.io }
            try discardPending(parent)
            if let live = try Self.directory(parent, name) {
                defer { close(live) }
                guard try matches(decrypt(live), login) else { throw Problem.invalid }
                return
            }
            guard mkdirat(parent, pending, 0o700) == 0 else { throw Problem.io }
            var committed = false
            defer { if !committed { try? discardPending(parent) } }
            guard let fd = try Self.directory(parent, pending) else { throw Problem.io }
            defer { close(fd) }
            let key = SymmetricKey(size: .bits256)
            var bytes = try JSONEncoder().encode(login)
            defer { bytes.resetBytes(in: bytes.indices) }
            let box = try AES.GCM.seal(bytes, using: key, authenticating: aad)
            guard let ciphertext = box.combined else { throw Problem.invalid }
            try Self.write(fd, Self.dataName, bytes: ciphertext)
            var raw = key.withUnsafeBytes { Data($0) }
            defer { raw.resetBytes(in: raw.indices) }
            try Self.write(fd, Self.keyName, bytes: raw)
            guard try matches(decrypt(fd), login) else { throw Problem.invalid }
            _ = fsync(fd)
            guard renameatx_np(parent, pending, parent, name, UInt32(RENAME_EXCL)) == 0
            else { throw Problem.io }
            committed = true
            _ = fsync(parent)
        }
    }

    /// Atomic deactivation. An interrupted migration or removal only leaves
    /// this binding's private staging directory, cleaned on the next access.
    func remove() throws {
        try withVault(create: false) { parent in
            guard let parent else { return }
            try discardPending(parent)
            guard let live = try Self.directory(parent, name) else { return }
            defer { close(live) }
            guard renameatx_np(parent, name, parent, pending, UInt32(RENAME_EXCL)) == 0
            else { throw Problem.io }
            try discardPending(parent)
            _ = fsync(parent)
        }
    }

    private func matches(_ lhs: WeChatCredential, _ rhs: WeChatCredential) -> Bool {
        lhs.owner == rhs.owner && lhs.botId == rhs.botId && lhs.token == rhs.token &&
            lhs.boundAt == rhs.boundAt && lhs.baseURL == rhs.baseURL
    }

    private func decrypt(_ fd: Int32) throws -> WeChatCredential {
        var raw = try Self.readFile(fd, Self.keyName, limit: 32)
        defer { raw.resetBytes(in: raw.indices) }
        guard raw.count == 32 else { throw Problem.invalid }
        let box = try AES.GCM.SealedBox(combined: Self.readFile(fd, Self.dataName, limit: 65536))
        var bytes = try AES.GCM.open(box, using: SymmetricKey(data: raw), authenticating: aad)
        defer { bytes.resetBytes(in: bytes.indices) }
        let login = try JSONDecoder().decode(WeChatCredential.self, from: bytes)
        guard login.isValid else { throw Problem.invalid }
        return login
    }

    private func discardPending(_ parent: Int32) throws {
        guard let fd = try Self.directory(parent, pending) else { return }
        defer { close(fd) }
        for file in [Self.keyName, Self.dataName] {
            guard unlinkat(fd, file, 0) == 0 || errno == ENOENT else { throw Problem.io }
        }
        guard unlinkat(parent, pending, AT_REMOVEDIR) == 0 else { throw Problem.io }
    }

    // Pin every directory with a descriptor. Filenames below this point are
    // constants and canonical UUIDs, never arbitrary profile paths.
    private func withVault<T>(create: Bool, _ action: (Int32?) throws -> T) throws -> T {
        Self.lock.lock()
        defer { Self.lock.unlock() }
        let base = Darwin.open(root.path, O_RDONLY | O_CLOEXEC | O_DIRECTORY | O_NOFOLLOW_ANY)
        guard base >= 0 else { throw Problem.unsafe }
        defer { close(base) }
        var info = stat()
        guard fstat(base, &info) == 0, info.st_uid == getuid(), info.st_mode & 0o022 == 0
        else { throw Problem.unsafe }
        if create && mkdirat(base, "wechat-vault", 0o700) != 0 && errno != EEXIST {
            throw Problem.io
        }
        let parent = try Self.directory(base, "wechat-vault")
        defer { if let parent { close(parent) } }
        return try action(parent)
    }

    private static func directory(_ parent: Int32, _ name: String) throws -> Int32? {
        let fd = openat(parent, name, O_RDONLY | O_CLOEXEC | O_DIRECTORY | O_NOFOLLOW)
        if fd < 0 && errno == ENOENT { return nil }
        guard fd >= 0 else { throw Problem.unsafe }
        var info = stat()
        guard fstat(fd, &info) == 0, info.st_uid == getuid(), info.st_mode & 0o777 == 0o700 else {
            close(fd)
            throw Problem.unsafe
        }
        return fd
    }

    private static func write(_ parent: Int32, _ name: String, bytes: Data) throws {
        let fd = openat(parent, name, O_CREAT | O_EXCL | O_WRONLY | O_CLOEXEC | O_NOFOLLOW, 0o600)
        guard fd >= 0 else { throw Problem.io }
        defer { close(fd) }
        try bytes.withUnsafeBytes { buffer in
            guard let start = buffer.baseAddress else { throw Problem.invalid }
            var offset = 0
            while offset < buffer.count {
                let n = Darwin.write(fd, start + offset, buffer.count - offset)
                if n < 0 && errno == EINTR { continue }
                guard n > 0 else { throw Problem.io }
                offset += n
            }
        }
        guard fsync(fd) == 0 else { throw Problem.io }
    }

    private static func readFile(_ parent: Int32, _ name: String, limit: Int) throws -> Data {
        let fd = openat(parent, name, O_RDONLY | O_CLOEXEC | O_NONBLOCK | O_NOFOLLOW)
        guard fd >= 0 else { throw Problem.unsafe }
        defer { close(fd) }
        var info = stat()
        guard fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFREG,
              info.st_mode & 0o777 == 0o600, info.st_nlink == 1, info.st_uid == getuid(),
              info.st_size > 0 && info.st_size <= limit else { throw Problem.unsafe }
        var data = Data(count: Int(info.st_size))
        try data.withUnsafeMutableBytes { buffer in
            guard let start = buffer.baseAddress else { throw Problem.invalid }
            var offset = 0
            while offset < buffer.count {
                let n = Darwin.read(fd, start + offset, buffer.count - offset)
                if n < 0 && errno == EINTR { continue }
                guard n > 0 else { throw Problem.invalid }
                offset += n
            }
        }
        return data
    }
}
