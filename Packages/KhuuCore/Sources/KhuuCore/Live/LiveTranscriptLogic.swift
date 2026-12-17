import Foundation

/// Deterministic Swift mirror of the transcript cleaning / language-resolution helpers in
/// `backend/src/utils/liveTranscriptLogic.ts` used by the parity harness.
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

    private static let thaiCharRegex = regex("[\\u0E00-\\u0E7F]")
    private static let latinCharRegex = regex("[A-Za-zÄÖÜÕäöüõŠŽšž]")
    private static let thaiGrammarMarker = regex("(?:นะ|ครับ|ค่ะ|คะ|มั้ย|ไหม|ป่าว|เหรอ|หรือ|ยัง|แล้ว|อยู่|หน่อย|กัน|เลย|มาก|ไป|มา|ไม่|ได้|จะ|ให้|เอา|อยาก|ต้อง|ซื้อ|กิน|ดู|สั่ง|ส่ง|ชอบ|จอง|เจอ|ที่|ใช้|กำลัง|เพิ่ง)")
    private static let enFunctionWord = regex("\\b(?:i|you|we|they|he|she|it|is|are|was|were|am|do|does|did|can|will|would|should|have|has|had|let|us|get|want|to|for|with|from|this|that|what|where|when|why|how)\\b", options: [.caseInsensitive])
    private static let etFunctionWord = regex("\\b(?:ma|sa|ta|me|te|nad|on|ei|kas|kui|et|ja|või|aga|see|seda|mul|sul)\\b", options: [.caseInsensitive])
    private static let lowercaseThe = regex("\\bthe\\b")
    private static let hasLetterRegex = regex("[A-Za-zÄÖÜÕäöüõŠŽšž\\u0E00-\\u0E7F]")

    private static func countMatches(_ regex: NSRegularExpression, in text: String) -> Int {
        regex.numberOfMatches(in: text, range: NSRange(location: 0, length: (text as NSString).length))
    }

    public static func detectPrimaryLanguage(
        _ text: String,
        partnerLang: PartnerLanguage = .en
    ) -> LanguageCode {
        let thaiMatches = countMatches(thaiCharRegex, in: text)
        let latinMatches = countMatches(latinCharRegex, in: text)
        if thaiMatches == 0 { return partnerLang == .et ? .et : .en }
        if latinMatches == 0 { return .th }
        if thaiMatches > latinMatches { return .th }
        let hasPartnerFunctionWord =
            countMatches(enFunctionWord, in: text) > 0 ||
            countMatches(lowercaseThe, in: text) > 0 ||
            (partnerLang == .et && countMatches(etFunctionWord, in: text) > 0)
        if thaiMatches >= 2 &&
            countMatches(thaiGrammarMarker, in: text) > 0 &&
            !hasPartnerFunctionWord {
            return .th
        }
        return partnerLang == .et ? .et : .en
    }

    public static func resolveLiveTurnLanguages(
        speaker: String,
        inputText: String,
        outputText: String,
        partnerLang: PartnerLanguage = .en,
        hintSourceLang: LanguageCode? = nil,
        hintTargetLang: LanguageCode? = nil
    ) -> (sourceLang: LanguageCode, targetLang: LanguageCode) {
        let partner: LanguageCode = partnerLang == .et ? .et : .en
        if speaker == "en" || speaker == "et" {
            return (speaker == "et" ? .et : .en, .th)
        }
        if speaker == "th" {
            return (.th, partner)
        }
        if let s = hintSourceLang, let t = hintTargetLang, s != t {
            return (s, t)
        }

        let hasInputLetters = hasLetterRegex.firstMatch(
            in: inputText,
            range: NSRange(location: 0, length: (inputText as NSString).length)
        ) != nil
        if hasInputLetters {
            let source = detectPrimaryLanguage(inputText, partnerLang: partnerLang)
            return (source, source == .th ? partner : .th)
        }

        let hasOutputLetters = hasLetterRegex.firstMatch(
            in: outputText,
            range: NSRange(location: 0, length: (outputText as NSString).length)
        ) != nil
        if hasOutputLetters {
            let target = detectPrimaryLanguage(outputText, partnerLang: partnerLang)
            return (target == .th ? partner : .th, target)
        }

        return (partner, .th)
    }
}
