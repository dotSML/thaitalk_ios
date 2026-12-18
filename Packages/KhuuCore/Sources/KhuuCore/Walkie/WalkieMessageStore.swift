import Foundation

/// Public pure helpers for ordering, upserting, and localizing Walkie messages.
/// Mirrors `backend/src/utils/walkieLogic.ts` and is shared by the app and parity harness.
public enum WalkieMessageStore {
    /// Sorts chronologically (oldest first) with id tie-break and keeps the most recent `maxCount`.
    public static func sortedMessages(_ input: [WalkieMessage], maxCount: Int = 250) -> [WalkieMessage] {
        let sorted = input.sorted {
            if $0.clientCreatedAtMs != $1.clientCreatedAtMs {
                return $0.clientCreatedAtMs < $1.clientCreatedAtMs
            }
            return $0.id < $1.id
        }
        return sorted.count > maxCount ? Array(sorted.suffix(maxCount)) : sorted
    }

    public static func upsertMessage(_ message: WalkieMessage, into messages: [WalkieMessage]) -> [WalkieMessage] {
        var updated = messages
        if let idx = updated.firstIndex(where: { $0.id == message.id }) {
            updated[idx] = message
        } else {
            updated.append(message)
        }
        return sortedMessages(updated)
    }

    public static func targetLanguage(for source: LanguageCode, partnerLanguage: PartnerLanguage) -> LanguageCode {
        source == .th ? (partnerLanguage == .et ? .et : .en) : .th
    }
}

public extension WalkieLogic {
    /// Backwards-compatible facade kept on `WalkieLogic` for existing callers and parity harnesses.
    static func sortedMessages(_ input: [WalkieMessage], maxCount: Int = 250) -> [WalkieMessage] {
        WalkieMessageStore.sortedMessages(input, maxCount: maxCount)
    }

    static func upsertMessage(_ message: WalkieMessage, into messages: [WalkieMessage]) -> [WalkieMessage] {
        WalkieMessageStore.upsertMessage(message, into: messages)
    }

    static func targetLanguage(for source: LanguageCode, partnerLanguage: PartnerLanguage) -> LanguageCode {
        WalkieMessageStore.targetLanguage(for: source, partnerLanguage: partnerLanguage)
    }
}
