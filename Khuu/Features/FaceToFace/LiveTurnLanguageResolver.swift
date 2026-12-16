import Foundation

/// Fills in `sourceLang` / `targetLang` on a live snapshot when the stream has not supplied them yet.
///
/// Mirrors `resolveLiveTurnLanguages` / `detectPrimaryLanguage` in
/// `src/utils/liveTranscriptLogic.ts`. Without this, a snapshot with unknown languages was handed to
/// *both* panes as "the speaker", so the listening pane rendered the source transcript (Thai again)
/// and the translated English output was never shown while Live was running.
public enum LiveTurnLanguageResolver {
    /// Order of precedence (same as web): manual speaker → server hint → script detection of the
    /// input → script detection of the output → partner speaks to Thai.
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
        if let speaker {
            return speaker == .th ? (.th, partner) : (partner, .th)
        }
        if let s = hintSource, let t = hintTarget, (s == .th) != (t == .th) {
            // Normalise any non-Thai side onto the active partner language so pane matching is stable.
            return (s == .th ? .th : partner, t == .th ? .th : partner)
        }
        if hasLetters(input) {
            let source = detectPrimaryLanguage(input, partner: partner)
            return (source, source == .th ? partner : .th)
        }
        if hasLetters(output) {
            let target = detectPrimaryLanguage(output, partner: partner)
            return (target == .th ? partner : .th, target)
        }
        return (partner, .th)
    }

    /// Script-based detection: Thai if Thai letters dominate (or are the only script), else partner.
    public static func detectPrimaryLanguage(_ text: String, partner: LanguageCode) -> LanguageCode {
        var thai = 0
        var latin = 0
        for scalar in text.unicodeScalars {
            let v = scalar.value
            if v >= 0x0E00 && v <= 0x0E7F {
                thai += 1
            } else if (v >= 0x41 && v <= 0x5A) || (v >= 0x61 && v <= 0x7A) {
                latin += 1
            }
        }
        if thai == 0 { return partner }
        if latin == 0 { return .th }
        return thai > latin ? .th : partner
    }

    private static func hasLetters(_ text: String) -> Bool {
        text.unicodeScalars.contains { scalar in
            let v = scalar.value
            return (v >= 0x41 && v <= 0x5A) || (v >= 0x61 && v <= 0x7A)
                || (v >= 0x0E00 && v <= 0x0E7F)
                || "ÄÖÜÕäöüõŠŽšž".unicodeScalars.contains(scalar)
        }
    }
}
