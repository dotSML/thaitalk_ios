import Foundation
import Security
import os

/// Serializes keychain reads/mutations per store account so duplicate recovery
/// never races another writer in the same process (Security calls remain synchronous).
private final class KeychainAccountLockRegistry: @unchecked Sendable {
    private let tableLock = NSLock()
    private var locks: [String: NSLock] = [:]

    func withLock<T>(for account: String, _ body: () throws -> T) rethrows -> T {
        let accountLock: NSLock
        tableLock.lock()
        if let existing = locks[account] {
            accountLock = existing
        } else {
            let created = NSLock()
            locks[account] = created
            accountLock = created
        }
        tableLock.unlock()
        accountLock.lock()
        defer { accountLock.unlock() }
        return try body()
    }
}

/// Injection seam for `KeychainStore` so tests can run deterministically even when
/// unsigned Simulator builds return `errSecMissingEntitlement` from Security.framework.
internal protocol KeychainBacking: Sendable {
    func readData(service: String, account: String) -> Data?
    func saveData(_ data: Data, service: String, account: String) throws
    func delete(service: String, account: String)
}

private struct SecurityKeychainBacking: KeychainBacking {
    private static let logger = Logger(subsystem: "ee.personal.khuu", category: "KeychainStore")

    func readData(service: String, account: String) -> Data? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne
        ]
        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status != errSecSuccess && status != errSecItemNotFound {
            Self.logger.error("Keychain read failed (OSStatus \(status)) for account \(account, privacy: .public)")
        }
        guard status == errSecSuccess, let data = result as? Data else {
            return nil
        }
        return data
    }

    /// Atomically updates an existing Keychain entry via `SecItemUpdate`, falling back to `SecItemAdd`
    /// only on `errSecItemNotFound` so an existing secret is never deleted if writing fails.
    func saveData(_ data: Data, service: String, account: String) throws {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        let attributesToUpdate: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        func updateItem() -> OSStatus {
            SecItemUpdate(query as CFDictionary, attributesToUpdate as CFDictionary)
        }
        func addItem() -> OSStatus {
            var addQuery = query
            addQuery[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            addQuery[kSecValueData as String] = data
            return SecItemAdd(addQuery as CFDictionary, nil)
        }
        func failure(_ status: OSStatus) -> NSError {
            NSError(domain: NSOSStatusErrorDomain, code: Int(status))
        }

        let updateStatus = updateItem()
        if updateStatus == errSecSuccess {
            return
        }
        guard updateStatus == errSecItemNotFound else {
            Self.logger.error("Keychain update failed (OSStatus \(updateStatus)) for account \(account, privacy: .public)")
            throw failure(updateStatus)
        }
        let addStatus = addItem()
        if addStatus == errSecSuccess {
            return
        }
        if addStatus == errSecDuplicateItem {
            // A concurrent writer inserted the item after our update probe. Retry update in place
            // instead of deleting (which could lose a concurrent secret on a failed re-add).
            let retryUpdate = updateItem()
            if retryUpdate == errSecSuccess {
                return
            }
            if retryUpdate == errSecItemNotFound {
                // Item was deleted concurrently; a single retry add is safe.
                let retryAdd = addItem()
                if retryAdd == errSecSuccess {
                    return
                }
                Self.logger.error("Keychain add retry failed (OSStatus \(retryAdd)) for account \(account, privacy: .public)")
                throw failure(retryAdd)
            }
            Self.logger.error("Keychain duplicate recovery update failed (OSStatus \(retryUpdate)) for account \(account, privacy: .public)")
            throw failure(retryUpdate)
        }
        Self.logger.error("Keychain add failed (OSStatus \(addStatus)) for account \(account, privacy: .public)")
        throw failure(addStatus)
    }

    func delete(service: String, account: String) {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account
        ]
        let status = SecItemDelete(query as CFDictionary)
        if status != errSecSuccess && status != errSecItemNotFound {
            Self.logger.error("Keychain delete failed (OSStatus \(status)) for account \(account, privacy: .public)")
        }
    }
}

internal final class InMemoryKeychainBacking: KeychainBacking, @unchecked Sendable {
    private struct State: Sendable {
        var storage: [String: Data] = [:]
    }

    private let lock = OSAllocatedUnfairLock(initialState: State())

    private func storageKey(service: String, account: String) -> String {
        "\(service)\u{0}\(account)"
    }

    func readData(service: String, account: String) -> Data? {
        let key = storageKey(service: service, account: account)
        return lock.withLock { $0.storage[key] }
    }

    func saveData(_ data: Data, service: String, account: String) throws {
        let key = storageKey(service: service, account: account)
        lock.withLock { $0.storage[key] = data }
    }

    func delete(service: String, account: String) {
        let key = storageKey(service: service, account: account)
        _ = lock.withLock { $0.storage.removeValue(forKey: key) }
    }
}

/// Thread-safe Keychain wrapper for Khuu server URL, API bearer token, device ID, and per-room Walkie tokens.
public final class KeychainStore: Sendable {
    public enum SecretKey: Sendable {
        case serverBaseURL
        case bangkokBaseURL
        case backendAPIToken
        case deviceId
        case walkieMemberToken(roomCode: String, serverScope: String)

        var account: String {
            switch self {
            case .serverBaseURL:
                return "ee.personal.khuu.server_base_url"
            case .bangkokBaseURL:
                return "ee.personal.khuu.bangkok_base_url"
            case .backendAPIToken:
                return "ee.personal.khuu.backend_api_token"
            case .deviceId:
                return "ee.personal.khuu.device_id"
            case .walkieMemberToken(let code, let serverScope):
                return "ee.personal.khuu.walkie_token.\(Self.scopeDigest(serverScope)).\(code.uppercased())"
            }
        }

        private static let fnvOffsetBasis: UInt64 = 0xcbf29ce484222325
        private static let fnvPrime: UInt64 = 0x100000001b3

        /// Stable non-reversible fingerprint so credentials are scoped to one configured server
        /// and the account name does not expose the full server URL in diagnostics/logs.
        private static func scopeDigest(_ scope: String) -> String {
            var hash = fnvOffsetBasis
            for byte in scope.utf8 {
                hash ^= UInt64(byte)
                hash = hash &* fnvPrime
            }
            return String(hash, radix: 16)
        }
    }

    private let service: String
    private let backend: any KeychainBacking
    private let accountLocks = KeychainAccountLockRegistry()
    /// Read-through in-memory cache keyed by account. A present entry with a `nil`
    /// value is a cached miss so repeated lookups for absent secrets never re-enter
    /// Security.framework (`SecItemCopyMatching` XPC) on every API request.
    private let cache = OSAllocatedUnfairLock<[String: Data?]>(initialState: [:])

    public init(service: String = "ee.personal.khuu") {
        self.service = service
        self.backend = SecurityKeychainBacking()
    }

    internal init(service: String, backend: any KeychainBacking) {
        self.service = service
        self.backend = backend
    }

    /// Test-only factory backed by an isolated, thread-safe in-memory store.
    internal static func inMemory(service: String) -> KeychainStore {
        KeychainStore(service: service, backend: InMemoryKeychainBacking())
    }

    public func readString(for key: SecretKey) -> String? {
        guard let data = readData(for: key) else { return nil }
        return String(data: data, encoding: .utf8)
    }

    public func saveString(_ value: String, for key: SecretKey) throws {
        guard let data = value.data(using: .utf8) else { return }
        try saveData(data, for: key)
    }

    public func readData(for key: SecretKey) -> Data? {
        let account = key.account
        return accountLocks.withLock(for: account) {
            if let cached = cache.withLock({ $0[account] }) {
                return cached
            }
            let data = backend.readData(service: service, account: account)
            cache.withLock { $0[account] = .some(data) }
            return data
        }
    }

    /// Atomically updates an existing Keychain entry via `SecItemUpdate`, falling back to `SecItemAdd`
    /// only on `errSecItemNotFound` so an existing secret is never deleted if writing fails.
    public func saveData(_ data: Data, for key: SecretKey) throws {
        let account = key.account
        try accountLocks.withLock(for: account) {
            try backend.saveData(data, service: service, account: account)
            cache.withLock { $0[account] = .some(data) }
        }
    }

    public func delete(for key: SecretKey) {
        let account = key.account
        accountLocks.withLock(for: account) {
            backend.delete(service: service, account: account)
            cache.withLock { $0[account] = .some(nil) }
        }
    }
}
