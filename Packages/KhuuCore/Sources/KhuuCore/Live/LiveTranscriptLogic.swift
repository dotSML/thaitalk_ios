import Foundation

/// Deterministic Swift mirror of the transcript cleaning helpers in
/// `backend/server/shared/utils/liveTranscriptLogic.ts`.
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

    private static func replaceAll(
        _ regex: NSRegularExpression,
        in text: String,
        template: String
    ) -> String {
        regex.stringByReplacingMatches(
            in: text,
            range: NSRange(location: 0, length: (text as NSString).length),
            withTemplate: template
        )
    }

    public static func cleanLiveTranscript(_ text: String) -> String {
        var out = text
        for (pattern, replacement) in cleanPatterns {
            out = replaceAll(pattern, in: out, template: replacement)
        }
        out = replaceAll(whitespaceRun, in: out, template: " ")
        out = replaceAll(spaceBeforePunct, in: out, template: "$1")
        return out.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}
