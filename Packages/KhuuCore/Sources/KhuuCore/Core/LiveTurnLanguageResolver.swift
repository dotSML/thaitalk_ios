import Foundation

/// Fills in `sourceLang` / `targetLang` on a live snapshot when the stream has not supplied them yet.
///
/// Mirrors `resolveLiveTurnLanguages` / `detectPrimaryLanguage` in `src/utils/liveTranscriptLogic.ts`.
public enum LiveTurnLanguageResolver {
    /// Order of precedence: manual speaker → complete distinct server hint pair →
    /// script detection of input → script detection of output → partner speaks to Thai.
    private static func normalizedPartner(_ partner: LanguageCode) -> LanguageCode {
        partner == .th ? .en : partner
    }

    public static func resolve(
        _ snapshot: LiveTurnSnapshot,
        partnerLang: LanguageCode,
        activeManualSpeaker: LanguageCode? = nil
    ) -> LiveTurnSnapshot {
        let partner = normalizedPartner(partnerLang)
        var out = snapshot
        let langs = resolveLanguages(
            input: snapshot.input + (snapshot.provisionalInput ?? ""),
            output: snapshot.output,
            hintSource: snapshot.sourceLang,
            hintTarget: snapshot.targetLang,
            partner: partner,
            speaker: activeManualSpeaker
        )
        out.sourceLang = langs.source
        out.targetLang = langs.target
        return out
    }

    public static func resolveLanguages(
        input: String,
        output: String,
        hintSource: LanguageCode?,
        hintTarget: LanguageCode?,
        partner: LanguageCode,
        speaker: LanguageCode?
    ) -> (source: LanguageCode, target: LanguageCode) {
        let safePartner = normalizedPartner(partner)

        if let resolved = speakerResolution(speaker: speaker, partner: safePartner) {
            return resolved
        }
        if let resolved = completeHintPairResolution(
            hintSource: hintSource,
            hintTarget: hintTarget,
            partner: safePartner
        ) {
            return resolved
        }
        let inputHasLetters = hasLetters(input)
        let outputHasLetters = hasLetters(output)
        if !inputHasLetters && !outputHasLetters,
           let resolved = singleSidedHintResolution(
               hintSource: hintSource,
               hintTarget: hintTarget,
               partner: safePartner
           ) {
            return resolved
        }
        if inputHasLetters {
            return inputLanguageResolution(input, partner: safePartner)
        }
        if outputHasLetters {
            return outputLanguageResolution(output, partner: safePartner)
        }
        return (safePartner, .th)
    }

    private static func speakerResolution(
        speaker: LanguageCode?,
        partner: LanguageCode
    ) -> (source: LanguageCode, target: LanguageCode)? {
        guard let speaker else { return nil }
        if speaker == .th {
            return (.th, partner)
        }
        return (speaker, .th)
    }

    // Only trust complete metadata hint pairs: both source and target must
    // be present and distinct. Non-Thai sides normalize to the partner language
    // unless both sides are non-Thai (e.g. et↔en), in which case the explicit
    // server pair is preserved as-is.
    private static func completeHintPairResolution(
        hintSource: LanguageCode?,
        hintTarget: LanguageCode?,
        partner: LanguageCode
    ) -> (source: LanguageCode, target: LanguageCode)? {
        guard let s = hintSource, let t = hintTarget, s != t else { return nil }
        let normSrc: LanguageCode = s == .th ? .th : partner
        let normTgt: LanguageCode = t == .th ? .th : partner
        if normSrc != normTgt {
            return (normSrc, normTgt)
        }
        return (s, t)
    }

    // Single-sided hints are never trusted over real script evidence; retain
    // them only as a deterministic last resort when both texts have no letters.
    private static func singleSidedHintResolution(
        hintSource: LanguageCode?,
        hintTarget: LanguageCode?,
        partner: LanguageCode
    ) -> (source: LanguageCode, target: LanguageCode)? {
        if let s = hintSource, hintTarget == nil {
            let normSrc: LanguageCode = (s == .th) ? .th : partner
            return (normSrc, normSrc == .th ? partner : .th)
        }
        if let t = hintTarget, hintSource == nil {
            let normTgt: LanguageCode = (t == .th) ? .th : partner
            return (normTgt == .th ? partner : .th, normTgt)
        }
        return nil
    }

    private static func inputLanguageResolution(
        _ input: String,
        partner: LanguageCode
    ) -> (source: LanguageCode, target: LanguageCode) {
        let source = detectPrimaryLanguage(input, partner: partner)
        return (source, source == .th ? partner : .th)
    }

    private static func outputLanguageResolution(
        _ output: String,
        partner: LanguageCode
    ) -> (source: LanguageCode, target: LanguageCode) {
        let target = detectPrimaryLanguage(output, partner: partner)
        return (target == .th ? partner : .th, target)
    }

    private static let thaiGrammarMarker = try! NSRegularExpression(
        pattern: "(?:นะ|ครับ|ค่ะ|คะ|มั้ย|ไหม|ป่าว|เหรอ|หรือ|ยัง|แล้ว|อยู่|หน่อย|กัน|เลย|มาก|ไป|มา|ไม่|ได้|จะ|ให้|เอา|อยาก|ต้อง|ซื้อ|กิน|ดู|สั่ง|ส่ง|ชอบ|จอง|เจอ|ที่|ใช้|กำลัง|เพิ่ง)"
    )
    private static let enFunctionWord = try! NSRegularExpression(
        pattern: "\\b(?:i|you|we|they|he|she|it|is|are|was|were|am|do|does|did|can|will|would|should|have|has|had|let|us|get|want|to|for|with|from|this|that|what|where|when|why|how)\\b",
        options: [.caseInsensitive]
    )
    private static let etFunctionWord = try! NSRegularExpression(
        pattern: "\\b(?:ma|sa|ta|me|te|nad|on|ei|kas|kui|et|ja|või|aga|see|seda|mul|sul)\\b",
        options: [.caseInsensitive]
    )
    private static let lowercaseThe = try! NSRegularExpression(pattern: "\\bthe\\b")

    private static func regexMatches(_ regex: NSRegularExpression, _ text: String) -> Bool {
        regex.firstMatch(in: text, range: NSRange(location: 0, length: (text as NSString).length)) != nil
    }

    /// Script-based detection matching `detectPrimaryLanguage` in `liveTranscriptLogic.ts`:
    /// Thai if Thai letters dominate (excluding Thai digits/currency/punctuation), or when Thai
    /// grammar particles frame partner-language loanwords without partner function words.
    public static func detectPrimaryLanguage(_ text: String, partner: LanguageCode) -> LanguageCode {
        let safePartner = normalizedPartner(partner)
        var thai = 0
        var latin = 0
        for scalar in text.unicodeScalars {
            if isThaiLetterScalar(scalar) {
                thai += 1
            } else if isLatinOrEstonianLetterScalar(scalar) {
                latin += 1
            }
        }
        if thai == 0 { return safePartner }
        if latin == 0 { return .th }
        if thai > latin { return .th }
        // When the partner language is Estonian, English loanwords (e.g.
        // "ไป The Mall กัน", "for you นะ") must not flip a Thai utterance to
        // Estonian; require Estonian-specific function words instead.
        let hasPartnerFunctionWord = Self.hasPartnerFunctionWord(text, partner: safePartner)
        if thai >= 2 && regexMatches(thaiGrammarMarker, text) && !hasPartnerFunctionWord {
            return .th
        }
        return safePartner
    }

    private static func hasPartnerFunctionWord(_ text: String, partner: LanguageCode) -> Bool {
        if partner == .et {
            return regexMatches(etFunctionWord, text)
        }
        return regexMatches(enFunctionWord, text) ||
            regexMatches(lowercaseThe, text)
    }

    private static func isThaiLetterScalar(_ scalar: UnicodeScalar) -> Bool {
        let v = scalar.value
        // Thai consonants/vowels/tone marks (U+0E01...U+0E3A, U+0E40...U+0E4E);
        // intentionally excludes currency symbol ฿ (U+0E3F), Thai digits ๐-๙ (U+0E50...U+0E59), and punctuation.
        return (v >= 0x0E01 && v <= 0x0E3A) || (v >= 0x0E40 && v <= 0x0E4E)
    }

    /// Exact Latin scalar set used by `LATIN_CHAR_REGEX` in TS `liveTranscriptLogic.ts`.
    private static let latinLetterScalars: Set<UInt32> = Set(
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyzÄÖÜÕäöüõŠŽšž"
            .unicodeScalars.map { $0.value }
    )

    private static func isLatinOrEstonianLetterScalar(_ scalar: UnicodeScalar) -> Bool {
        latinLetterScalars.contains(scalar.value)
    }

    /// True when `text` contains at least one Thai or Latin/Estonian letter scalar
    /// (the same classification used by `detectPrimaryLanguage`).
    public static func hasLetters(_ text: String) -> Bool {
        text.unicodeScalars.contains { scalar in
            isThaiLetterScalar(scalar) || isLatinOrEstonianLetterScalar(scalar)
        }
    }
}
