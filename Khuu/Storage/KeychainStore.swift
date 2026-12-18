import Foundation
import Security
import os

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
        let updateStatus = SecItemUpdate(query as CFDictionary, attributesToUpdate as CFDictionary)
        if updateStatus == errSecSuccess {
            return
        }
        if updateStatus == errSecItemNotFound {
            var addQuery = query
            addQuery[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            addQuery[kSecValueData as String] = data
            var addStatus = SecItemAdd(addQuery as CFDictionary, nil)
            if addStatus == errSecDuplicateItem {
                // A concurrent writer inserted the item after our SecItemUpdate probe.
                let deleteStatus = SecItemDelete(query as CFDictionary)
                if deleteStatus != errSecSuccess && deleteStatus != errSecItemNotFound {
                    Self.logger.error("Keychain duplicate recovery delete failed (OSStatus \(deleteStatus)) for account \(account, privacy: .public)")
                    throw NSError(domain: NSOSStatusErrorDomain, code: Int(deleteStatus))
                }
                addStatus = SecItemAdd(addQuery as CFDictionary, nil)
            }
            guard addStatus == errSecSuccess else {
                Self.logger.error("Keychain add failed (OSStatus \(addStatus)) for account \(account, privacy: .public)")
                throw NSError(domain: NSOSStatusErrorDomain, code: Int(addStatus))
            }
            return
        }
        Self.logger.error("Keychain update failed (OSStatus \(updateStatus)) for account \(account, privacy: .public)")
        throw NSError(domain: NSOSStatusErrorDomain, code: Int(updateStatus))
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
        case backendAPIToken
        case deviceId
        case walkieMemberToken(roomCode: String, serverScope: String)

        var account: String {
            switch self {
            case .serverBaseURL:
                return "ee.personal.khuu.server_base_url"
            case .backendAPIToken:
                return "ee.personal.khuu.backend_api_token"
            case .deviceId:
                return "ee.personal.khuu.device_id"
            case .walkieMemberToken(let code, let serverScope):
                return "ee.personal.khuu.walkie_token.\(Self.scopeDigest(serverScope)).\(code.uppercased())"
            }
        }

        /// Stable non-reversible fingerprint so credentials are scoped to one configured server
        /// and the account name does not expose the full server URL in diagnostics/logs.
        private static func scopeDigest(_ scope: String) -> String {
            var hash: UInt64 = 0xcbf29ce484222325
            for byte in scope.utf8 {
                hash ^= UInt64(byte)
                hash = hash &* 0x100000001b3
            }
            return String(hash, radix: 16)
        }
    }

    private let service: String
    private let backend: any KeychainBacking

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
        backend.readData(service: service, account: key.account)
    }

    /// Atomically updates an existing Keychain entry via `SecItemUpdate`, falling back to `SecItemAdd`
    /// only on `errSecItemNotFound` so an existing secret is never deleted if writing fails.
    public func saveData(_ data: Data, for key: SecretKey) throws {
        try backend.saveData(data, service: service, account: key.account)
    }

    public func delete(for key: SecretKey) {
        backend.delete(service: service, account: key.account)
    }
}
