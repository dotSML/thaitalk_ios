import Foundation

/// Shared text helpers for committed conversation turns.
enum TurnTextFormatting {
    private static let spokenTurnPlaceholder = "(Spoken turn)"
    private static let thaiSpokenTurnPlaceholder = "(พูด)"

    /// Placeholder text used when only an audio turn without transcript was captured.
    static func isSpokenPlaceholder(_ text: String) -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty
            || trimmed == Self.spokenTurnPlaceholder
            || trimmed == Self.thaiSpokenTurnPlaceholder
    }
}
