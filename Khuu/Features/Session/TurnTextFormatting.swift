import Foundation

/// Shared text helpers for committed conversation turns.
enum TurnTextFormatting {
    /// Placeholder text used when only an audio turn without transcript was captured.
    static func isSpokenPlaceholder(_ text: String) -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty || trimmed == "(Spoken turn)" || trimmed == "(พูด)"
    }
}
