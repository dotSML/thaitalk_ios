import Foundation

public struct TranscriptDeloopResult: Sendable, Equatable {
    public let text: String
    public let hadLoop: Bool
    public let droppedEntirely: Bool

    public init(text: String, hadLoop: Bool, droppedEntirely: Bool) {
        self.text = text
        self.hadLoop = hadLoop
        self.droppedEntirely = droppedEntirely
    }
}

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

    /// Unspaced/punctuated Thai repeating chunks (2..16 scalars repeated >=3 times).
    private static let unspacedThaiLoop = regex(
        "([\\u0E00-\\u0E7F]{2,16})(?:[\\s,.;:!?…—–\\-]*\\1){2,}"
    )
    /// Unspaced Latin repeating chunks (3..16 letters repeated >=3 times).
    private static let unspacedLatinLoop = regex(
        "([A-Za-zÄÖÜÕäöüõŠŽšž]{3,16})\\1{2,}",
        options: [.caseInsensitive]
    )
    private static let unspacedLoopPunctuation = regex("[\\s.!?,;:\"'“”‘’()…]+")
    private static let trailingLoopTrim = regex("[,;:\\s]+$")
    private static let trailingDominantLoopTrim = regex("[,;:\\s—–]+$")
    private static let dominantLoopGluedSep = regex("([,;—–…])(?=\\S)")
    private static let loopTokenTrimCharacterSet = CharacterSet(charactersIn: ".!?,;:\"'“”‘’()[]…")
    private static let dominantLoopTrimCharacterSet = CharacterSet(charactersIn: ".!?,;:\"'“”‘’()[]…—–")
    private static let letterOrDigit = regex("[A-Za-zÄÖÜÕäöüõŠŽšž\\u0E00-\\u0E7F0-9\\u0E50-\\u0E59]")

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

    private static func stripLoopPunctuation(_ text: String) -> String {
        replaceAll(unspacedLoopPunctuation, in: text, template: "")
    }

    private static func normalizedLoopSpacing(_ text: String) -> String {
        var out = replaceAll(whitespaceRun, in: text, template: " ")
        out = replaceAll(spaceBeforePunct, in: out, template: "$1")
        return out.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func normalizedWordLoopText(_ text: String) -> String {
        var out = replaceAll(whitespaceRun, in: text, template: " ")
        out = replaceAll(trailingLoopTrim, in: out, template: "")
        return out.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func normalizeLoopWord(_ word: String) -> String {
        word.lowercased().trimmingCharacters(in: loopTokenTrimCharacterSet)
    }

    private static func containsLetterOrDigit(_ text: String) -> Bool {
        let ns = text as NSString
        return letterOrDigit.firstMatch(
            in: text,
            range: NSRange(location: 0, length: ns.length)
        ) != nil
    }

    private static func normalizeDominantLoopWord(_ word: String) -> String {
        word
            .precomposedStringWithCanonicalMapping
            .lowercased()
            .trimmingCharacters(in: dominantLoopTrimCharacterSet)
    }

    private static func cleanupDominantTokenLoop(
        _ input: String,
        dominantToken: String
    ) -> (text: String, droppedEntirely: Bool) {
        let expanded = replaceAll(dominantLoopGluedSep, in: input, template: "$1 ")
        let rawWords = expanded
            .split(whereSeparator: { $0.isWhitespace })
            .map(String.init)
            .filter { !$0.isEmpty }
        let normalizedWords = rawWords.map(normalizeDominantLoopWord)
        let hasNonDominantWord = normalizedWords.contains { $0 != dominantToken }
        var keptWords: [String] = []
        var keptFirstDominant = false
        var distinctMeaningfulOthers = Set<String>()

        for index in rawWords.indices {
            let word = rawWords[index]
            let normalized = normalizedWords[index]
            if normalized == dominantToken {
                if !keptFirstDominant && hasNonDominantWord {
                    keptWords.append(word)
                    keptFirstDominant = true
                }
                continue
            }
            keptWords.append(word)
            if !normalized.isEmpty,
               containsLetterOrDigit(word),
               !TranslationGuardrail.dominantLoopStopwords.contains(normalized) {
                distinctMeaningfulOthers.insert(normalized)
            }
        }

        var cleaned = keptWords.joined(separator: " ")
        cleaned = replaceAll(whitespaceRun, in: cleaned, template: " ")
        cleaned = replaceAll(spaceBeforePunct, in: cleaned, template: "$1")
        cleaned = replaceAll(trailingDominantLoopTrim, in: cleaned, template: "")
        cleaned = cleaned.trimmingCharacters(in: .whitespacesAndNewlines)
        if distinctMeaningfulOthers.count < 2 || cleaned.isEmpty {
            return ("", true)
        }
        return (cleaned, false)
    }

    private static func processUnspacedLoops(
        _ input: String,
        regex: NSRegularExpression,
        acceptMatch: ((String) -> Bool)? = nil
    ) -> (text: String, hadLoop: Bool) {
        let ns = input as NSString
        let fullRange = NSRange(location: 0, length: ns.length)
        let matches = regex.matches(in: input, options: [], range: fullRange).filter { match in
            guard let acceptMatch else { return true }
            return acceptMatch(ns.substring(with: match.range))
        }
        guard !matches.isEmpty else { return (input, false) }

        if matches.count == 1 {
            let match = matches[0]
            let before = stripLoopPunctuation(ns.substring(to: match.range.location))
            let afterStart = match.range.location + match.range.length
            let after = stripLoopPunctuation(ns.substring(from: afterStart))
            if before.isEmpty && after.isEmpty {
                return ("", true)
            }
        }

        var out = ""
        var lastEnd = 0
        for match in matches {
            let start = match.range.location
            let end = start + match.range.length
            let afterClean = stripLoopPunctuation(ns.substring(from: end))
            let beforeClean = stripLoopPunctuation(ns.substring(to: start))
            out += ns.substring(with: NSRange(location: lastEnd, length: start - lastEnd))
            if !(afterClean.isEmpty && !beforeClean.isEmpty) {
                let groupRange = match.range(at: 1)
                if groupRange.location != NSNotFound {
                    out += ns.substring(with: groupRange)
                }
            }
            lastEnd = end
        }
        out += ns.substring(from: lastEnd)
        return (normalizedLoopSpacing(out), true)
    }

    /// Mirrors `deloopTranscript`: strips ASR/LLM repetition hallucination loops.
    /// - Whole-utterance loops are dropped entirely.
    /// - Trailing loops after valid speech are removed.
    /// - Mid-sentence loops collapse to a single copy.
    public static func deloopTranscript(_ text: String, sourceText: String = "") -> TranscriptDeloopResult {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if !sourceText.isEmpty,
           TranslationGuardrail.isFaithfulRepeatedInterjection(output: text, source: sourceText) {
            return TranscriptDeloopResult(text: trimmed, hadLoop: false, droppedEntirely: false)
        }
        let collapsed = replaceAll(whitespaceRun, in: text, template: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !collapsed.isEmpty else {
            return TranscriptDeloopResult(text: "", hadLoop: false, droppedEntirely: false)
        }

        var current = collapsed
        var hadLoop = false

        // Step 1: unspaced/punctuated Thai and unspaced Latin repeating chunks.
        let thaiLoops = processUnspacedLoops(
            current,
            regex: unspacedThaiLoop,
            acceptMatch: { TranslationGuardrail.hasUnspacedThaiLoop($0) }
        )
        current = thaiLoops.text
        if thaiLoops.hadLoop { hadLoop = true }
        if current.isEmpty && hadLoop {
            return TranscriptDeloopResult(text: "", hadLoop: true, droppedEntirely: true)
        }

        let latinLoops = processUnspacedLoops(current, regex: unspacedLatinLoop)
        current = latinLoops.text
        if latinLoops.hadLoop { hadLoop = true }
        if current.isEmpty && hadLoop {
            return TranscriptDeloopResult(text: "", hadLoop: true, droppedEntirely: true)
        }

        // Step 3: non-consecutive dominant-token loop (e.g. interleaved filler drift).
        // Runs before the consecutive n-gram pass so dense loops like
        // "like, yeah, like, like, like" are dropped as a whole instead of being
        // partially trimmed as a trailing n-gram.
        if TranslationGuardrail.hasDominantTokenLoop(current),
           let dominant = TranslationGuardrail.dominantLoopToken(current) {
            hadLoop = true
            let cleaned = cleanupDominantTokenLoop(current, dominantToken: dominant)
            if cleaned.droppedEntirely {
                return TranscriptDeloopResult(text: "", hadLoop: true, droppedEntirely: true)
            }
            current = cleaned.text
        }

        // Step 2: 1..8-word consecutive n-gram repetition loops (>=3 occurrences).
        let rawWords = current
            .split(whereSeparator: { $0.isWhitespace })
            .map(String.init)
            .filter { !$0.isEmpty }
        if rawWords.count >= 3 {
            let normWords = rawWords.map(normalizeLoopWord)
            var keptWords: [String] = []
            var i = 0
            var wordLoopFound = false
            var wholeUtteranceWasLoop = false

            while i < rawWords.count {
                var matchedN = 0
                var matchedRepeats = 0
                let maxN = min(8, (rawWords.count - i) / 3)
                if maxN >= 1 {
                    for n in 1...maxN {
                        let gram = Array(normWords[i..<(i + n)])
                        if gram.contains(where: { $0.isEmpty || $0.utf16.count > 24 }) {
                            continue
                        }
                        var reps = 1
                        while i + (reps + 1) * n <= rawWords.count {
                            var same = true
                            for k in 0..<n {
                                if normWords[i + reps * n + k] != gram[k] {
                                    same = false
                                    break
                                }
                            }
                            if !same { break }
                            reps += 1
                        }
                        if reps >= 3 {
                            matchedN = n
                            matchedRepeats = reps
                            break
                        }
                    }
                }

                if matchedN > 0 {
                    wordLoopFound = true
                    hadLoop = true
                    let runEnd = i + matchedN * matchedRepeats
                    let coversWhole = i == 0 && runEnd == rawWords.count
                    let isTrailingTail = runEnd == rawWords.count && !keptWords.isEmpty
                    if coversWhole {
                        wholeUtteranceWasLoop = true
                        break
                    }
                    if !isTrailingTail {
                        // Mid-sentence loop -> keep one copy.
                        for k in 0..<matchedN {
                            keptWords.append(rawWords[i + k])
                        }
                    }
                    i = runEnd
                } else {
                    keptWords.append(rawWords[i])
                    i += 1
                }
            }

            if wholeUtteranceWasLoop {
                return TranscriptDeloopResult(text: "", hadLoop: true, droppedEntirely: true)
            }
            if wordLoopFound {
                current = normalizedWordLoopText(keptWords.joined(separator: " "))
                if current.isEmpty {
                    return TranscriptDeloopResult(text: "", hadLoop: true, droppedEntirely: true)
                }
            }
        }

        return TranscriptDeloopResult(
            text: current,
            hadLoop: hadLoop,
            droppedEntirely: false
        )
    }

    /// Mirrors TS `isRepeatedTokenHallucinationLoop`: true when the entire text is a
    /// repetition hallucination loop (dropped entirely by `deloopTranscript`).
    public static func isRepeatedTokenHallucinationLoop(_ text: String) -> Bool {
        deloopTranscript(text).droppedEntirely
    }
}
