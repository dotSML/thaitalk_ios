import Foundation

public extension WalkieLogic {
    /// Sorts chronologically (oldest first) with id tie-break and keeps the most recent `maxCount`.
    static func sortedMessages(_ input: [WalkieMessage], maxCount: Int = 250) -> [WalkieMessage] {
        let sorted = input.sorted {
            if $0.clientCreatedAtMs != $1.clientCreatedAtMs {
                return $0.clientCreatedAtMs < $1.clientCreatedAtMs
            }
            return $0.id < $1.id
        }
        return sorted.count > maxCount ? Array(sorted.suffix(maxCount)) : sorted
    }

    static func upsertMessage(_ message: WalkieMessage, into messages: [WalkieMessage]) -> [WalkieMessage] {
        var updated = messages
        if let idx = updated.firstIndex(where: { $0.id == message.id }) {
            updated[idx] = message
        } else {
            updated.append(message)
        }
        return sortedMessages(updated)
    }

    static func targetLanguage(for source: LanguageCode, partnerLanguage: PartnerLanguage) -> LanguageCode {
        source == .th ? (partnerLanguage == .et ? .et : .en) : .th
    }
}
