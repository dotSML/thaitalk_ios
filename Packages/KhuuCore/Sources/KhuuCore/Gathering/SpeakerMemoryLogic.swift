import Foundation

public struct RawLearnedCorrection: Sendable, Equatable {
    public var id: String?
    public var heard: String?
    public var meant: String?
    public var lang: String?

    public init(id: String? = nil, heard: String? = nil, meant: String? = nil, lang: String? = nil) {
        self.id = id
        self.heard = heard
        self.meant = meant
        self.lang = lang
    }
}

public struct RawSpeakerMemory: Sendable, Equatable {
    public var vocabulary: [String]?
    public var corrections: [RawLearnedCorrection]?

    public init(vocabulary: [String]? = nil, corrections: [RawLearnedCorrection]? = nil) {
        self.vocabulary = vocabulary
        self.corrections = corrections
    }
}

/// Mirrors speaker-memory helpers in `backend/server/shared/utils/speakerMemoryLogic.ts`.
public enum SpeakerMemoryLogic {
    public static let maxVocabulary = 40
    public static let maxCorrections = 12
    public static let maxVocabTermLen = 48
    public static let maxAsrVocabTerms = 40

    private static let genericSkipWords: Set<String> = [
        "you", "partner", "me", "her", "him", "hello", "hi", "hey", "okay", "ok",
        "yes", "no", "thanks", "thank you", "sorry", "please", "good", "bad",
        "food", "water", "home", "work", "today", "tomorrow",
        "สวัสดี", "ขอบคุณ", "ขอโทษ", "โอเค", "ครับ", "ค่ะ", "นะ",
        "tere", "aitäh", "jah", "ei",
    ]

    private static let linebreakRun = try! NSRegularExpression(pattern: "[\\r\\n\\t]+")
    private static let whitespaceRun = try! NSRegularExpression(pattern: "\\s+")
    private static let digitsOnly = try! NSRegularExpression(pattern: "^\\d+$")

    private static func matches(_ regex: NSRegularExpression, _ text: String) -> Bool {
        regex.firstMatch(in: text, range: NSRange(location: 0, length: (text as NSString).length)) != nil
    }

    private static func utf16Prefix(_ text: String, _ maxLen: Int) -> String {
        let units = Array(text.utf16)
        guard units.count > maxLen else { return text }
        return String(decoding: units.prefix(maxLen), as: UTF16.self)
    }

    public static func cleanShortTerm(_ raw: String, maxLen: Int = maxVocabTermLen) -> String {
        var out = raw
        out = SonioxDuplexText.replaceAll(linebreakRun, out, " ")
        out = SonioxDuplexText.replaceAll(whitespaceRun, out, " ")
        out = out.trimmingCharacters(in: .whitespacesAndNewlines)
        return utf16Prefix(out, maxLen)
    }

    private static func stableCorrectionId(lang: LanguageCode, heard: String, meant: String) -> String {
        var hash: UInt64 = 14_695_981_039_346_656_037
        let material = "\(lang.rawValue)|\(heard.lowercased())|\(meant.lowercased())"
        for byte in material.utf8 {
            hash ^= UInt64(byte)
            hash = hash &* 1_099_511_628_211
        }
        return "corr-\(String(hash, radix: 16))"
    }

    private static func isUsefulVocabTerm(_ term: String) -> Bool {
        let cleaned = cleanShortTerm(term, maxLen: maxVocabTermLen)
        if cleaned.utf16.count < 2 { return false }
        if matches(digitsOnly, cleaned) { return false }
        if genericSkipWords.contains(cleaned.lowercased()) { return false }
        return true
    }

    public static func createEmptySpeakerMemory() -> SpeakerMemory {
        SpeakerMemory(vocabulary: [], corrections: [])
    }

    public static func sanitizeSpeakerMemory(_ raw: RawSpeakerMemory?) -> SpeakerMemory {
        guard let raw else { return createEmptySpeakerMemory() }
        var vocabSeen = Set<String>()
        var vocabulary: [String] = []
        for item in raw.vocabulary ?? [] {
            let cleaned = cleanShortTerm(item, maxLen: maxVocabTermLen)
            if !isUsefulVocabTerm(cleaned) { continue }
            let key = cleaned.lowercased()
            if vocabSeen.contains(key) { continue }
            vocabSeen.insert(key)
            vocabulary.append(cleaned)
            if vocabulary.count >= maxVocabulary { break }
        }

        var corrSeen = Set<String>()
        var corrections: [LearnedCorrection] = []
        for item in raw.corrections ?? [] {
            let heard = cleanShortTerm(item.heard ?? "", maxLen: 40)
            let meant = cleanShortTerm(item.meant ?? "", maxLen: 40)
            let lang: LanguageCode =
                item.lang == "th" ? .th :
                item.lang == "et" ? .et : .en
            if heard.isEmpty || meant.isEmpty || heard.lowercased() == meant.lowercased() { continue }
            let key = "\(lang.rawValue):\(heard.lowercased())"
            if corrSeen.contains(key) { continue }
            corrSeen.insert(key)
            let rawId = cleanShortTerm(item.id ?? "", maxLen: 64)
            let id = rawId.isEmpty ? "corr-\(corrections.count + 1)" : rawId
            corrections.append(LearnedCorrection(id: id, heard: heard, meant: meant, lang: lang))
            if corrections.count >= maxCorrections { break }
        }
        return SpeakerMemory(vocabulary: vocabulary, corrections: corrections)
    }

    public static func addVocabularyTerm(_ memory: SpeakerMemory, _ term: String) -> SpeakerMemory {
        let cleaned = cleanShortTerm(term, maxLen: maxVocabTermLen)
        if !isUsefulVocabTerm(cleaned) { return memory }
        let filtered = memory.vocabulary.filter { $0.lowercased() != cleaned.lowercased() }
        var next = memory
        next.vocabulary = Array(([cleaned] + filtered).prefix(maxVocabulary))
        return next
    }

    public static func recordCorrection(
        _ memory: SpeakerMemory,
        heard rawHeard: String,
        meant rawMeant: String,
        lang: LanguageCode
    ) -> SpeakerMemory {
        let heard = cleanShortTerm(rawHeard, maxLen: 40)
        let meant = cleanShortTerm(rawMeant, maxLen: 40)
        if heard.isEmpty || meant.isEmpty || heard.lowercased() == meant.lowercased() {
            return memory
        }
        let nextCorrection = LearnedCorrection(
            id: stableCorrectionId(lang: lang, heard: heard, meant: meant),
            heard: heard,
            meant: meant,
            lang: lang
        )
        let deduped = memory.corrections.filter { existing in
            !(existing.lang == lang && existing.heard.lowercased() == heard.lowercased())
        }
        var updated = memory
        updated.corrections = Array(([nextCorrection] + deduped).prefix(maxCorrections))
        let wordCount = meant.split(whereSeparator: { $0.isWhitespace }).count
        if meant.utf16.count <= 28 && wordCount <= 3 {
            updated = addVocabularyTerm(updated, meant)
        }
        return updated
    }

    public static func removeVocabulary(_ memory: SpeakerMemory, _ value: String) -> SpeakerMemory {
        let target = cleanShortTerm(value, maxLen: maxVocabTermLen).lowercased()
        var next = memory
        next.vocabulary = memory.vocabulary.filter {
            cleanShortTerm($0, maxLen: maxVocabTermLen).lowercased() != target
        }
        return next
    }

    public static func removeCorrection(_ memory: SpeakerMemory, id: String) -> SpeakerMemory {
        var next = memory
        next.corrections = memory.corrections.filter { $0.id != id }
        return next
    }

    public static func extractLearnedVocabForAsr(
        _ memory: SpeakerMemory?,
        direction: LiveDirection = .auto,
        partnerLang: PartnerLanguage = .en
    ) -> [String] {
        guard let memory else { return [] }
        let candidates = memory.corrections.map(\.meant) + memory.vocabulary
        var seen = Set<String>()
        var out: [String] = []
        for raw in candidates {
            let cleaned = cleanShortTerm(raw, maxLen: maxVocabTermLen)
            if !isUsefulVocabTerm(cleaned) { continue }
            if cleaned.split(whereSeparator: { $0.isWhitespace }).count > 4 { continue }
            let key = cleaned.lowercased()
            if seen.contains(key) { continue }
            seen.insert(key)
            out.append(cleaned)
            if out.count >= maxAsrVocabTerms { break }
        }
        return out
    }

    public static func buildSpeakerMemoryPromptBlock(_ memory: SpeakerMemory?) -> String {
        guard let memory else { return "" }
        var lines: [String] = []
        if !memory.vocabulary.isEmpty {
            let terms = memory.vocabulary.prefix(12).joined(separator: ", ")
            lines.append("- Known names, nicknames & favorite terms: \(terms)")
        }
        if !memory.corrections.isEmpty {
            let pairs = memory.corrections.prefix(6).map { "\"\($0.heard)\" → \"\($0.meant)\"" }.joined(separator: "; ")
            lines.append("- Frequent speech mishearings to auto-fix: \(pairs)")
        }
        if lines.isEmpty { return "" }
        return "LEARNED COUPLE MEMORY (apply ONLY when heard in the current turn—never insert unprompted):\n" + lines.joined(separator: "\n")
    }
}
