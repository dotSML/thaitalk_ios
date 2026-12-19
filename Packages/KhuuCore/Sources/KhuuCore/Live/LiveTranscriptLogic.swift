import Foundation

/// Deterministic Swift mirror of the transcript cleaning helpers in
/// `backend/src/utils/liveTranscriptLogic.ts` used by the parity harness.
///
/// Language detection / direction resolution lives in `LiveTurnLanguageResolver`
/// (single canonical implementation shared with `LiveSessionLifecycleReducer` and
/// `WalkieLogic`).
public enum LiveTranscriptLogic {
    private static func regex(_ pattern: String, options: NSRegularExpression.Options = []) -> NSRegularExpression {
        try! NSRegularExpression(pattern: pattern, options: options)
    }

    private static let cleanPatterns: [(NSRegularExpression, String)] = [
        (regex("<(thought|thinking|meta)\\b[^>]*>[\\s\\S]*?</\\1>", options: [.caseInsensitive]), " "),
        (regex("</?(?:speaker(?::[^>]*)?|partial|thought|thinking|meta)>", options: [.caseInsensitive]), " "),
        (regex("<(?:no[\\s_-]?speech|noise|unk|inaudible|silence|music|laughter|pause)>", options: [.caseInsensitive]), " "),
        (regex("\\[(?:no[\\s_-]?speech|noise|inaudible|music|silence|applause|laughter|blank_audio|pause)\\]", options: [.caseInsensitive]), " "),
        (regex("\\{(?:no[\\s_-]?speech|noise|inaudible|music|silence|pause|laughter)\\}", options: [.caseInsensitive]), " "),
        (regex("\\((?:noise|inaudible|music|cough|sigh|laughter|background noise|pause)\\)", options: [.caseInsensitive]), " "),
    ]

    private static let whitespaceRun = regex("\\s+")
    private static let spaceBeforePunct = regex("\\s+([,?!.:;])")

    public static func cleanLiveTranscript(_ text: String) -> String {
        var out = text
        for (pattern, replacement) in cleanPatterns {
            out = pattern.stringByReplacingMatches(
                in: out,
                range: NSRange(location: 0, length: (out as NSString).length),
                withTemplate: replacement
            )
        }
        out = whitespaceRun.stringByReplacingMatches(
            in: out,
            range: NSRange(location: 0, length: (out as NSString).length),
            withTemplate: " "
        )
        out = spaceBeforePunct.stringByReplacingMatches(
            in: out,
            range: NSRange(location: 0, length: (out as NSString).length),
            withTemplate: "$1"
        )
        return out.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}
