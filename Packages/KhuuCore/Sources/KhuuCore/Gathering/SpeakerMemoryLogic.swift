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

    private static let thaiCombiningScalars: Set<UInt32> = {
        var values = Set<UInt32>()
        values.insert(UInt32(0x0E31))
        for v in UInt32(0x0E34)...UInt32(0x0E3A) { values.insert(v) }
        for v in UInt32(0x0E47)...UInt32(0x0E4E) { values.insert(v) }
        return values
    }()

    private static func containsThaiScalar(_ text: String) -> Bool {
        text.unicodeScalars.contains { $0.value >= 0x0E00 && $0.value <= 0x0E7F }
    }

    private static func thaiScalarCount(_ text: String) -> Int {
        text.unicodeScalars.reduce(0) { count, scalar in
            count + ((scalar.value >= 0x0E00 && scalar.value <= 0x0E7F) ? 1 : 0)
        }
    }

    private static func hasWhitespace(_ text: String) -> Bool {
        text.unicodeScalars.contains { $0.properties.isWhitespace }
    }

    /// Common Thai sentence particles/function words used as deterministic word-boundary
    /// evidence (cross-platform parity without relying on OS dictionary segmentation).
    private static let thaiSentenceMarkers: [String] = [
        "ครับ", "ค่ะ", "คะ", "นะ", "ไหม", "มั้ย", "หรือยัง", "หรือ", "อะไร", "ไหน",
        "ยังไง", "อย่างไร", "เท่าไหร่", "เท่าไร", "ป่าว", "เลย", "มาก", "ด้วย",
        "กัน", "กับ", "แถว", "ที่", "อยู่", "ไป", "มา", "กิน", "ข้าว", "น้ำ", "รอ",
        "ไม่", "ได้", "จะ", "ให้", "เอา", "อยาก", "ต้อง", "ซื้อ", "ดู", "สั่ง", "ส่ง",
        "ชอบ", "จอง", "เจอ", "ใช้", "กำลัง", "เพิ่ง", "วันนี้", "ตอน", "เช้า", "เย็น",
        "บ่าย", "เรา", "ฉัน", "คุณ", "เขา", "เธอ", "ร้าน", "บ้าน", "เพื่อน",
    ]

    /// Rejects unspaced multi-word Thai sentences from being promoted into vocabulary
    /// or Soniox `context.terms`. A long unspaced run (>16 Thai scalars) or a short run
    /// combining a common particle/verb with extra content is a sentence/phrase rather
    /// than a reusable name/term (e.g. "ส้มตำ" and "พลอย" remain valid).
    private static func isUnsafeUnspacedThaiSentence(_ text: String) -> Bool {
        guard containsThaiScalar(text) else { return false }
        guard !hasWhitespace(text) else { return false }
        let scalarCount = thaiScalarCount(text)
        if scalarCount > 16 { return true }
        for marker in thaiSentenceMarkers where text.contains(marker) {
            if scalarCount > marker.unicodeScalars.count + 1 {
                return true
            }
        }
        return false
    }

    private static func isUsefulVocabTerm(_ term: String) -> Bool {
        let cleaned = cleanShortTerm(term, maxLen: maxVocabTermLen)
        if cleaned.utf16.count < 2 { return false }
        if matches(digitsOnly, cleaned) { return false }
        if genericSkipWords.contains(cleaned.lowercased()) { return false }
        if isUnsafeUnspacedThaiSentence(cleaned) { return false }
        return true
    }

    private static func isThaiConsonantScalar(_ value: UInt32) -> Bool {
        value >= 0x0E01 && value <= 0x0E2E
    }

    private static func isThaiLeadingVowelScalar(_ value: UInt32) -> Bool {
        value >= 0x0E40 && value <= 0x0E44
    }

    private static func isThaiBoundary(_ scalars: [UnicodeScalar], at index: Int) -> Bool {
        guard index > 0, index < scalars.count else { return false }
        let current = scalars[index].value
        let previous = scalars[index - 1].value
        if isThaiLeadingVowelScalar(current) { return true }
        // A consonant immediately following a leading-vowel syllable begins a new word
        // (e.g. "ไป|ทอง").
        if index >= 2 {
            let twoBack = scalars[index - 2].value
            if isThaiLeadingVowelScalar(twoBack),
               isThaiConsonantScalar(previous),
               isThaiConsonantScalar(current) {
                return true
            }
        }
        // A consonant followed by a combining vowel/tone mark starts the next syllable/word
        // (e.g. "ย|หิว", "อ|กัน").
        if isThaiConsonantScalar(current),
           index + 1 < scalars.count,
           thaiCombiningScalars.contains(scalars[index + 1].value) {
            return true
        }
        return false
    }

    private static func stripEdgePunctuation(_ word: String) -> String {
        func isEdgePunctuation(_ scalar: UnicodeScalar) -> Bool {
            switch scalar {
            case ".", ",", "!", "?", ";", ":", "\"", "'", "“", "”", "‘", "’", "(", ")":
                return true
            default:
                return false
            }
        }
        let scalars = Array(word.unicodeScalars)
        var start = 0
        var end = scalars.count
        while start < end, isEdgePunctuation(scalars[start]) { start += 1 }
        while end > start, isEdgePunctuation(scalars[end - 1]) { end -= 1 }
        return String(String.UnicodeScalarView(scalars[start..<end]))
    }

    private static func hasWordCharacter(_ text: String) -> Bool {
        text.unicodeScalars.contains { scalar in
            scalar.properties.isAlphabetic || scalar.properties.numericType != nil
        }
    }

    private static func validateCorrectionPair(
        heard: String,
        meant: String
    ) -> (heard: String, meant: String)? {
        let heardClean = stripEdgePunctuation(heard.trimmingCharacters(in: .whitespacesAndNewlines))
        let meantClean = stripEdgePunctuation(meant.trimmingCharacters(in: .whitespacesAndNewlines))
        guard !heardClean.isEmpty,
              !meantClean.isEmpty,
              hasWordCharacter(heardClean),
              hasWordCharacter(meantClean),
              heardClean.utf16.count <= 40,
              meantClean.utf16.count <= 40,
              heardClean.lowercased() != meantClean.lowercased() else {
            return nil
        }
        return (heardClean, meantClean)
    }

    private static func extractWordDiffCorrectionPair(
        origWords: [String],
        nextWords: [String]
    ) -> (heard: String, meant: String)? {
        guard origWords.count > 1 && nextWords.count > 1 else { return nil }
        var prefix = 0
        while prefix < origWords.count && prefix < nextWords.count {
            let a = stripEdgePunctuation(origWords[prefix]).lowercased()
            let b = stripEdgePunctuation(nextWords[prefix]).lowercased()
            if a != b { break }
            prefix += 1
        }
        var suffix = 0
        while suffix < origWords.count - prefix && suffix < nextWords.count - prefix {
            let a = stripEdgePunctuation(origWords[origWords.count - 1 - suffix]).lowercased()
            let b = stripEdgePunctuation(nextWords[nextWords.count - 1 - suffix]).lowercased()
            if a != b { break }
            suffix += 1
        }
        let heardDiff = origWords[prefix..<(origWords.count - suffix)]
            .map(stripEdgePunctuation)
            .filter { !$0.isEmpty }
            .joined(separator: " ")
        let meantDiff = nextWords[prefix..<(nextWords.count - suffix)]
            .map(stripEdgePunctuation)
            .filter { !$0.isEmpty }
            .joined(separator: " ")
        return validateCorrectionPair(heard: heardDiff, meant: meantDiff)
    }

    /// Extracts the narrowest changed word/phrase pair between an original transcript
    /// and a user's corrected turn so whole sentences are never learned as vocabulary.
    /// Mirrors `extractCorrectionPair` in `backend/server/shared/utils/speakerMemoryLogic.ts`.
    public static func extractCorrectionPair(
        originalText: String,
        correctedText: String
    ) -> (heard: String, meant: String)? {
        let orig = cleanShortTerm(originalText, maxLen: 160)
        let next = cleanShortTerm(correctedText, maxLen: 160)
        guard !orig.isEmpty, !next.isEmpty, orig.lowercased() != next.lowercased() else {
            return nil
        }

        let origWords = orig.split(whereSeparator: { $0.isWhitespace }).map(String.init)
        let nextWords = next.split(whereSeparator: { $0.isWhitespace }).map(String.init)

        if let valid = extractWordDiffCorrectionPair(origWords: origWords, nextWords: nextWords) {
            return valid
        }

        if containsThaiScalar(orig) || containsThaiScalar(next) {
            if let pair = extractThaiCorrectionPair(orig: orig, next: next) {
                return pair
            }
        }

        if orig.utf16.count <= 40 && next.utf16.count <= 40 {
            if let valid = validateCorrectionPair(heard: orig, meant: next) {
                return valid
            }
        }
        return nil
    }

    private static func extractThaiCorrectionPair(
        orig: String,
        next: String
    ) -> (heard: String, meant: String)? {
        let origScalars = Array(orig.unicodeScalars)
        let nextScalars = Array(next.unicodeScalars)
        let origCount = origScalars.count
        let nextCount = nextScalars.count
        guard origCount > 0, nextCount > 0 else { return nil }

        var prefix = 0
        let minCount = min(origCount, nextCount)
        while prefix < minCount, origScalars[prefix] == nextScalars[prefix] {
            prefix += 1
        }
        while prefix > 0, prefix < origCount, thaiCombiningScalars.contains(origScalars[prefix].value) {
            prefix -= 1
        }
        var suffix = 0
        while suffix < origCount - prefix,
              suffix < nextCount - prefix,
              origScalars[origCount - 1 - suffix] == nextScalars[nextCount - 1 - suffix] {
            suffix += 1
        }
        while suffix > 0, thaiCombiningScalars.contains(origScalars[origCount - suffix].value) {
            suffix -= 1
        }

        var start = prefix
        var origEnd = origCount - suffix
        var nextEnd = nextCount - suffix
        while start > 0, !isThaiBoundary(origScalars, at: start) {
            start -= 1
        }
        while origEnd < origCount,
              nextEnd < nextCount,
              !(isThaiBoundary(origScalars, at: origEnd) && isThaiBoundary(nextScalars, at: nextEnd)) {
            origEnd += 1
            nextEnd += 1
        }

        let heardSlice = String(String.UnicodeScalarView(origScalars[start..<max(start, origEnd)]))
        let meantSlice = String(String.UnicodeScalarView(nextScalars[start..<max(start, nextEnd)]))
        let heard = stripEdgePunctuation(heardSlice.trimmingCharacters(in: .whitespacesAndNewlines))
        let meant = stripEdgePunctuation(meantSlice.trimmingCharacters(in: .whitespacesAndNewlines))
        // Strip a shared Thai word prefix (e.g. common "กับ") when present so the
        // learned pair stays narrow enough for vocabulary/context-term use.
        let (narrowedHeard, narrowedMeant) = stripSharedThaiPrefixes(heard: heard, meant: meant)
        if let valid = validateCorrectionPair(heard: narrowedHeard, meant: narrowedMeant) {
            return valid
        }
        return validateCorrectionPair(heard: heard, meant: meant)
    }

    private static func stripSharedThaiPrefixes(
        heard: String,
        meant: String
    ) -> (String, String) {
        var h = Array(heard.unicodeScalars)
        var m = Array(meant.unicodeScalars)
        let sharedPrefixWords: [String] = [
            "กับ", "และ", "แล้ว", "แต่", "เพราะ", "เมื่อ", "ตอน", "ที่", "ใน", "ของ", "ให้", "ไป", "มา", "ไม่", "ได้", "จะ",
        ]
        var changed = true
        while changed {
            changed = false
            for word in sharedPrefixWords {
                let w = Array(word.unicodeScalars)
                if h.count > w.count, m.count > w.count,
                   Array(h.prefix(w.count)) == w,
                   Array(m.prefix(w.count)) == w {
                    h.removeFirst(w.count)
                    m.removeFirst(w.count)
                    changed = true
                    break
                }
            }
        }
        return (
            String(String.UnicodeScalarView(h)),
            String(String.UnicodeScalarView(m))
        )
    }

    public static func createEmptySpeakerMemory() -> SpeakerMemory {
        SpeakerMemory(vocabulary: [], corrections: [])
    }

    private static func sanitizeVocabulary(_ rawItems: [String]?) -> [String] {
        var vocabSeen = Set<String>()
        var vocabulary: [String] = []
        for item in rawItems ?? [] {
            let cleaned = cleanShortTerm(item, maxLen: maxVocabTermLen)
            if !isUsefulVocabTerm(cleaned) { continue }
            let key = cleaned.lowercased()
            if vocabSeen.contains(key) { continue }
            vocabSeen.insert(key)
            vocabulary.append(cleaned)
            if vocabulary.count >= maxVocabulary { break }
        }
        return vocabulary
    }

    private static func sanitizeCorrections(_ rawItems: [RawLearnedCorrection]?) -> [LearnedCorrection] {
        var corrSeen = Set<String>()
        var corrections: [LearnedCorrection] = []
        for item in rawItems ?? [] {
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
        return corrections
    }

    public static func sanitizeSpeakerMemory(_ raw: RawSpeakerMemory?) -> SpeakerMemory {
        guard let raw else { return createEmptySpeakerMemory() }
        let vocabulary = sanitizeVocabulary(raw.vocabulary)
        let corrections = sanitizeCorrections(raw.corrections)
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
        if meant.utf16.count <= 28 && wordCount <= 3 && !isUnsafeUnspacedThaiSentence(meant) {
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
