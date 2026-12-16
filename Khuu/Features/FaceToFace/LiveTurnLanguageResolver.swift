import Foundation

/// Fills in `sourceLang` / `targetLang` on a live snapshot when the stream has not supplied them yet.
///
/// Mirrors `resolveLiveTurnLanguages` / `detectPrimaryLanguage` in `src/utils/liveTranscriptLogic.ts`.
public enum LiveTurnLanguageResolver {
    private static let estonianDiacritics = Set<UnicodeScalar>("ÄÖÜÕäöüõŠŽšž".unicodeScalars)

    /// Order of precedence: manual speaker → server hint (full or single-sided) → script detection of
    /// input → script detection of output → partner speaks to Thai.
    public static func resolve(
        _ snapshot: LiveTurnSnapshot,
        partnerLang: LanguageCode,
        activeManualSpeaker: LanguageCode? = nil
    ) -> LiveTurnSnapshot {
        let partner: LanguageCode = partnerLang == .th ? .en : partnerLang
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
        let safePartner: LanguageCode = partner == .th ? .en : partner

        if let speaker {
            return speaker == .th ? (.th, safePartner) : (safePartner, .th)
        }
        if let s = hintSource, let t = hintTarget, (s == .th) != (t == .th) {
            return (s == .th ? .th : safePartner, t == .th ? .th : safePartner)
        }
        if let s = hintSource, hintTarget == nil {
            let normSrc: LanguageCode = (s == .th) ? .th : safePartner
            return (normSrc, normSrc == .th ? safePartner : .th)
        }
        if let t = hintTarget, hintSource == nil {
            let normTgt: LanguageCode = (t == .th) ? .th : safePartner
            return (normTgt == .th ? safePartner : .th, normTgt)
        }
        if hasLetters(input) {
            let source = detectPrimaryLanguage(input, partner: safePartner)
            return (source, source == .th ? safePartner : .th)
        }
        if hasLetters(output) {
            let target = detectPrimaryLanguage(output, partner: safePartner)
            return (target == .th ? safePartner : .th, target)
        }
        return (safePartner, .th)
    }

    /// Script-based detection: Thai if Thai letters dominate (excluding Thai digits/currency/punctuation),
    /// counting both ASCII Latin and Estonian diacritic letters on the partner side.
    public static func detectPrimaryLanguage(_ text: String, partner: LanguageCode) -> LanguageCode {
        let safePartner: LanguageCode = partner == .th ? .en : partner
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
        return thai > latin ? .th : safePartner
    }

    private static func isThaiLetterScalar(_ scalar: UnicodeScalar) -> Bool {
        let v = scalar.value
        // Thai consonants/vowels/tone marks (U+0E01...U+0E3A, U+0E40...U+0E4E);
        // intentionally excludes currency symbol ฿ (U+0E3F), Thai digits ๐-๙ (U+0E50...U+0E59), and punctuation.
        return (v >= 0x0E01 && v <= 0x0E3A) || (v >= 0x0E40 && v <= 0x0E4E)
    }

    private static func isLatinOrEstonianLetterScalar(_ scalar: UnicodeScalar) -> Bool {
        let v = scalar.value
        if (v >= 0x41 && v <= 0x5A) || (v >= 0x61 && v <= 0x7A) {
            return true
        }
        return estonianDiacritics.contains(scalar)
    }

    private static func hasLetters(_ text: String) -> Bool {
        text.unicodeScalars.contains { scalar in
            isThaiLetterScalar(scalar) || isLatinOrEstonianLetterScalar(scalar)
        }
    }
}
