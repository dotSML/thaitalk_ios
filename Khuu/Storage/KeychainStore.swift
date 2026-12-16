import Foundation
import Security

/// Thread-safe Keychain wrapper for Khuu server URL, API bearer token, device ID, and per-room Walkie tokens.
public final class KeychainStore: Sendable {
    public enum SecretKey: Sendable {
        case serverBaseURL
        case backendAPIToken
        case deviceId
        case walkieMemberToken(roomCode: String)

        var account: String {
            switch self {
            case .serverBaseURL:
                return "ee.personal.khuu.server_base_url"
            case .backendAPIToken:
                return "ee.personal.khuu.backend_api_token"
            case .deviceId:
                return "ee.personal.khuu.device_id"
            case .walkieMemberToken(let code):
                return "ee.personal.khuu.walkie_token.\(code.uppercased())"
            }
        }
    }

    private let service: String

    public init(service: String = "ee.personal.khuu") {
        self.service = service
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
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key.account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne
        ]
        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        guard status == errSecSuccess, let data = result as? Data else {
            return nil
        }
        return data
    }

    /// Atomically updates an existing Keychain entry via `SecItemUpdate`, falling back to `SecItemAdd`
    /// only on `errSecItemNotFound` so an existing secret is never deleted if writing fails.
    public func saveData(_ data: Data, for key: SecretKey) throws {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key.account,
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
            let addStatus = SecItemAdd(addQuery as CFDictionary, nil)
            guard addStatus == errSecSuccess else {
                throw NSError(domain: NSOSStatusErrorDomain, code: Int(addStatus))
            }
            return
        }
        throw NSError(domain: NSOSStatusErrorDomain, code: Int(updateStatus))
    }

    public func delete(for key: SecretKey) {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key.account
        ]
        SecItemDelete(query as CFDictionary)
    }
}
