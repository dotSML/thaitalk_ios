
/// Bounded dedup registry keyed by `seq:<turnSeq>` / `seg:<segmentId>` signatures.
public struct TurnSignatureRegistry: Sendable, Equatable {
    private var signatures: [String: String] = [:]
    private var order: [String] = []
    public let maxEntries: Int

    public init(maxEntries: Int = 256) {
        // Clamp negative caps to 0 so registration is a safe no-op instead of an
        // infinite/empty eviction trap. 0 disables storage.
        self.maxEntries = max(0, maxEntries)
    }

    public mutating func register(key: String, signature: String) -> Bool {
        guard maxEntries > 0 else { return false }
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
