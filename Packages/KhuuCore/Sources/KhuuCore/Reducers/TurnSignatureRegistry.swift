import Foundation

/// Bounded dedup registry keyed by `seq:<turnSeq>` / `seg:<segmentId>` signatures.
public struct TurnSignatureRegistry: Sendable, Equatable {
    private var signatures: [String: String] = [:]
    private var order: [String] = []
    public let maxEntries: Int

    public init(maxEntries: Int = 256) {
        self.maxEntries = maxEntries
    }

    public mutating func register(key: String, signature: String) -> Bool {
        if let existing = signatures[key], existing == signature {
            return false
        }
        if signatures[key] == nil {
            order.append(key)
        }
        signatures[key] = signature
        while order.count > maxEntries {
            let oldest = order.removeFirst()
            signatures.removeValue(forKey: oldest)
        }
        return true
    }

    public mutating func reset() {
        signatures.removeAll()
        order.removeAll()
    }
}
