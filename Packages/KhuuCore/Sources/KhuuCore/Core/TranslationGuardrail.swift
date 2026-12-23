import Foundation

public enum TranslationGuardrailReason: String, Sendable, Equatable {
    case emptyOutput = "empty_output"
    case lengthRatio = "length_ratio"
    case scriptPurity = "script_purity"
    case metaCommentary = "meta_commentary"
    case parentheticalGloss = "parenthetical_gloss"
    case repetitionLoop = "repetition_loop"
}

public struct TranslationGuardrailResult: Sendable, Equatable {
    public let ok: Bool
    public let reason: TranslationGuardrailReason?
    public let detail: String?

    public init(ok: Bool, reason: TranslationGuardrailReason? = nil, detail: String? = nil) {
        self.ok = ok
        self.reason = reason
        self.detail = detail
    }
}

/// Deterministic iOS mirror of the backend `evaluateTranslationGuardrail`.
/// Runs before rendering captions or calling TTS for every LLM-generated
/// translation; calibrated for EN<->TH expansion and Thai script purity.
public enum TranslationGuardrail {
    private static let englishMetaPatterns: [(label: String, regex: NSRegularExpression)] = [
        ("nuance", try! NSRegularExpression(pattern: #"\bnuance\b"#, options: [.caseInsensitive])),
        ("in thai", try! NSRegularExpression(pattern: #"\bin thai\b"#, options: [.caseInsensitive])),
        ("literally means", try! NSRegularExpression(pattern: #"\bliterally means\b"#, options: [.caseInsensitive])),
        ("polite particle", try! NSRegularExpression(pattern: #"\bpolite particle\b"#, options: [.caseInsensitive])),
        ("carries a nuance", try! NSRegularExpression(pattern: #"\bcarries a (?:[A-Za-z]+[ ,]+){0,4}(?:nuance|connotation|tone)\b"#, options: [.caseInsensitive])),
        ("cultural note", try! NSRegularExpression(pattern: #"\bcultural (?:note|nuance|context|explanation|meaning)\b"#, options: [.caseInsensitive])),
        ("as an ai", try! NSRegularExpression(pattern: #"\bas an ai\b"#, options: [.caseInsensitive])),
        ("here is the translation", try! NSRegularExpression(pattern: #"\bhere(?:'s| is) the translation\b"#, options: [.caseInsensitive])),
        ("this phrase means", try! NSRegularExpression(pattern: #"\bthis phrase (?:means|carries)\b"#, options: [.caseInsensitive])),
        ("would you like me to", try! NSRegularExpression(pattern: #"\bwould you like me to\b"#, options: [.caseInsensitive])),
        ("note:", try! NSRegularExpression(pattern: #"^\s*note\s*:"#, options: [.caseInsensitive])),
    ]

    /// Unambiguous Finnish-only tokens that must never leak into Estonian output.
    /// Ordinary Estonian uses "mina", "sina", "küll", "see", "hea", "aitäh",
    /// "vabandust", and "ma ei ole", so these terms are high-precision flags.
    private static let finnishOnlyMarkers: [(label: String, regex: NSRegularExpression)] = [
        ("minä", try! NSRegularExpression(pattern: "(?<![\\p{L}])minä(?![\\p{L}])", options: [.caseInsensitive])),
        ("sinä", try! NSRegularExpression(pattern: "(?<![\\p{L}])sinä(?![\\p{L}])", options: [.caseInsensitive])),
        ("kyllä", try! NSRegularExpression(pattern: "(?<![\\p{L}])kyllä(?![\\p{L}])", options: [.caseInsensitive])),
        ("tämä", try! NSRegularExpression(pattern: "(?<![\\p{L}])tämä(?![\\p{L}])", options: [.caseInsensitive])),
        ("tuo", try! NSRegularExpression(pattern: "(?<![\\p{L}])tuo(?![\\p{L}])", options: [.caseInsensitive])),
        ("hyvä", try! NSRegularExpression(pattern: "(?<![\\p{L}])hyvä(?![\\p{L}])", options: [.caseInsensitive])),
        ("kiitos", try! NSRegularExpression(pattern: "(?<![\\p{L}])kiitos(?![\\p{L}])", options: [.caseInsensitive])),
        ("anteeksi", try! NSRegularExpression(pattern: "(?<![\\p{L}])anteeksi(?![\\p{L}])", options: [.caseInsensitive])),
        ("en ole", try! NSRegularExpression(pattern: "(?<![\\p{L}])en ole(?![\\p{L}])", options: [.caseInsensitive])),
    ]

    private static let thaiMetaPhrases: [String] = [
        "ความหมายแฝง", "ในภาษาไทย", "คำลงท้าย", "ช่วยเน้นความหมาย",
        "ฟังดูสุภาพ", "แปลเป็นภาษาไทยว่า", "หมายเหตุ",
    ]

    private static let estonianMetaPatterns: [(label: String, regex: NSRegularExpression)] = [
        ("tõlge:", try! NSRegularExpression(pattern: #"^\s*tõlge\s*:"#, options: [.caseInsensitive])),
        ("märkus:", try! NSRegularExpression(pattern: #"^\s*märkus\s*:"#, options: [.caseInsensitive])),
        ("selgitus:", try! NSRegularExpression(pattern: #"^\s*selgitus\s*:"#, options: [.caseInsensitive])),
        ("tähendus:", try! NSRegularExpression(pattern: #"^\s*tähendus\s*:"#, options: [.caseInsensitive])),
        ("eesti keeles tähendab see", try! NSRegularExpression(pattern: #"eesti\s+keeles\s+tähendab\s+see"#, options: [.caseInsensitive])),
        ("see väljend tähendab", try! NSRegularExpression(pattern: #"see\s+väljend\s+tähendab"#, options: [.caseInsensitive])),
        ("see sõna tähendab", try! NSRegularExpression(pattern: #"see\s+sõna\s+tähendab"#, options: [.caseInsensitive])),
        ("tai keeles tähendab", try! NSRegularExpression(pattern: #"tai\s+keeles\s+tähendab"#, options: [.caseInsensitive])),
        ("võib tõlkida kui", try! NSRegularExpression(pattern: #"võib\s+tõlkida\s+kui"#, options: [.caseInsensitive])),
        ("sõna-sõnalt tähendab", try! NSRegularExpression(pattern: #"sõna-sõnalt\s+tähendab"#, options: [.caseInsensitive])),
        ("quoted gloss", try! NSRegularExpression(pattern: #"[„“"'][^„“"']+["“”']\s+tähendab\b"#, options: [.caseInsensitive])),
    ]

    public static func evaluate(
        sourceText: String,
        outputText: String,
        targetLang: LanguageCode,
        sourceLang: LanguageCode? = nil
    ) -> TranslationGuardrailResult {
        evaluate(
            sourceText: sourceText,
            outputText: outputText,
            targetLang: targetLang.rawValue,
            sourceLang: sourceLang
        )
    }

    public static func evaluate(
        sourceText: String,
        outputText: String,
        targetLang: String,
        sourceLang: LanguageCode? = nil
    ) -> TranslationGuardrailResult {
        let source = sourceText.trimmingCharacters(in: .whitespacesAndNewlines)
        let output = outputText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !output.isEmpty else {
            return TranslationGuardrailResult(ok: false, reason: .emptyOutput, detail: "empty output")
        }

        let srcLen = source.unicodeScalars.count
        let outLen = output.unicodeScalars.count
        let target = String(targetLang.trimmingCharacters(in: .whitespacesAndNewlines).lowercased().prefix(2))
        let isThaiToEstonian = target == "et" && (sourceLang == nil || sourceLang == .th)

        // 1. Piecewise length-ratio ceiling (EN->TH / TH->EN calibrated,
        // with extra Estonian headroom for agglutinative TH->ET expansion).
        if srcLen > 0 {
            if srcLen <= 12 {
                let limit: Double
                if isThaiToEstonian {
                    limit = max(4.0 * Double(srcLen), Double(srcLen + 34))
                } else {
                    limit = max(3.5 * Double(srcLen), Double(srcLen + 30))
                }
                if Double(outLen) > limit {
                    return TranslationGuardrailResult(ok: false, reason: .lengthRatio, detail: "short-source expansion \(outLen)>\(Int(limit))")
                }
            } else if srcLen <= 40 {
                let ratio = Double(outLen) / Double(srcLen)
                let maxRatio: Double
                if target == "th" {
                    maxRatio = 2.2
                } else if isThaiToEstonian {
                    maxRatio = 3.0
                } else {
                    maxRatio = 2.5
                }
                if ratio > maxRatio {
                    return TranslationGuardrailResult(ok: false, reason: .lengthRatio, detail: String(format: "medium-source ratio %.2f>%.1f", ratio, maxRatio))
                }
            } else {
                let ratio = Double(outLen) / Double(srcLen)
                let maxRatio: Double
                if target == "th" {
                    maxRatio = 1.8
                } else if isThaiToEstonian {
                    maxRatio = 2.4
                } else {
                    maxRatio = 2.0
                }
                if ratio > maxRatio {
                    return TranslationGuardrailResult(ok: false, reason: .lengthRatio, detail: String(format: "long-source ratio %.2f>%.1f", ratio, maxRatio))
                }
            }
        }

        // 2. Target-script purity.
        if target == "th" {
            if outLen > 25 {
                let stripped = stripSourceVerbatimLatinTokens(output: output, source: source)
                let thaiCount = stripped.unicodeScalars.filter { $0.value >= 0x0E00 && $0.value <= 0x0E7F }.count
                let latinCount = stripped.unicodeScalars.filter { isLatinLetter($0) }.count
                let total = thaiCount + latinCount
                if total > 0, Double(latinCount) / Double(total) > 0.35 {
                    return TranslationGuardrailResult(ok: false, reason: .scriptPurity, detail: String(format: "latin share %.2f>0.35", Double(latinCount) / Double(total)))
                }
            }
        } else if target == "en" || target == "et" {
            let thaiCount = output.unicodeScalars.filter { $0.value >= 0x0E00 && $0.value <= 0x0E7F }.count
            let latinCount = output.unicodeScalars.filter { isLatinLetter($0) }.count
            let total = thaiCount + latinCount
            if total > 0, Double(thaiCount) / Double(total) > 0.20 {
                return TranslationGuardrailResult(ok: false, reason: .scriptPurity, detail: String(format: "thai share %.2f>0.20", Double(thaiCount) / Double(total)))
            }
        }

        // 2b. Target-language leakage: Finnish-only markers absent from source.
        if target == "et",
           let finnishLeak = firstFinnishLeakage(output: output, source: source) {
            return TranslationGuardrailResult(
                ok: false,
                reason: .scriptPurity,
                detail: "finnish leakage: \(finnishLeak)"
            )
        }

        // 3. Bilingual meta-commentary blacklist (absent from source).
        let outputLower = output.lowercased()
        let sourceLower = source.lowercased()
        if target == "en" {
            let isQuestionLike = output.range(of: #"\?\s*$"#, options: [.regularExpression]) != nil
            let shortEnough = outLen <= max(Int(Double(srcLen) * 2.5), 80)
            let allowedLiteralQuestion = sourceAsksAboutLanguage(sourceLower) && shortEnough && isQuestionLike
            if !allowedLiteralQuestion {
                let nsOutput = output as NSString
                for (label, regex) in englishMetaPatterns {
                    guard let match = regex.firstMatch(
                        in: output,
                        range: NSRange(location: 0, length: nsOutput.length)
                    ) else { continue }
                    let matched = nsOutput.substring(with: match.range).lowercased()
                    guard !sourceLower.contains(matched) else { continue }
                    return TranslationGuardrailResult(ok: false, reason: .metaCommentary, detail: "meta phrase: \(label)")
                }
            }
        }
        let matchedEstonianMeta = matchedEstonianMetaLabels(
            output: output,
            sourceLower: sourceLower
        )
        if !matchedEstonianMeta.isEmpty {
            // Tightened to genuine meta/assistant leakage only: ordinary
            // Estonian sentences containing standalone "tähendab" or
            // "eesti keeles" are never flagged.
            let isQuestionLike = output.range(
                of: #"\?\s*$"#,
                options: [.regularExpression]
            ) != nil
            let shortEnough = outLen <= max(Int(Double(srcLen) * 2.5), 80)
            let allowedLiteralQuestion = target == "et"
                && sourceAsksAboutLanguage(sourceLower)
                && matchedEstonianMeta.count == 1
                && shortEnough
                && isQuestionLike
            if !allowedLiteralQuestion {
                return TranslationGuardrailResult(ok: false, reason: .metaCommentary, detail: "meta phrase: \(matchedEstonianMeta[0])")
            }
        }
        let matchedThaiMeta = thaiMetaPhrases.filter {
            outputLower.contains($0) && !sourceLower.contains($0)
        }
        if !matchedThaiMeta.isEmpty {
            let sourceAsksAboutLanguage = sourceAsksAboutLanguage(sourceLower)
            let isQuestionLike = output.range(
                of: #"(?:อะไร|ไหม|มั้ย|หรือเปล่า|อย่างไร|ยังไง|\?)\s*(?:นะครับ|นะคะ|ครับ|ค่ะ|คะ|นะ|จ๊ะ|จ้ะ)?\s*$"#,
                options: [.regularExpression]
            ) != nil
            let shortEnough = outLen <= max(Int(Double(srcLen) * 1.8), 60)
            let allowedLiteralQuestion = target == "th"
                && sourceAsksAboutLanguage
                && matchedThaiMeta.count == 1
                && shortEnough
                && isQuestionLike
            if !allowedLiteralQuestion {
                return TranslationGuardrailResult(ok: false, reason: .metaCommentary, detail: "meta phrase: \(matchedThaiMeta[0])")
            }
        }

        // Trailing parenthetical / em-dash gloss > 30% when absent from source.
        if !source.contains("("),
           let match = firstMatch(in: output, pattern: #"\([^()]*\)\s*[.!?…]*$"#) {
            let trailingLen = match.unicodeScalars.count
            if Double(trailingLen) / Double(max(1, outLen)) > 0.3 {
                return TranslationGuardrailResult(ok: false, reason: .parentheticalGloss, detail: "trailing parenthetical \(trailingLen)/\(outLen)")
            }
        }
        if !source.contains("—"), !source.contains("–"), !source.contains(" - "),
           let match = firstMatch(in: output, pattern: #"(?:—|–|--|\s-\s)[^—–]*?[.!?…]*$"#) {
            let trailingLen = match.unicodeScalars.count
            if Double(trailingLen) / Double(max(1, outLen)) > 0.3 {
                return TranslationGuardrailResult(ok: false, reason: .parentheticalGloss, detail: "dash gloss \(trailingLen)/\(outLen)")
            }
        }

        // 4. Decoder-loop guard: zlib/gzip ratio and repeated token spans.
        // Thai UTF-8 uses 3-byte scalars over a narrow range, so natural Thai has
        // higher zlib ratios than Latin; keep the ceiling calibrated per target.
        let utf8Bytes = output.utf8.count
        let maxCompressionRatio = target == "th" ? 3.3 : 2.4
        if utf8Bytes > 80, let compressed = deterministicCompressedByteCount(Data(output.utf8)),
           compressed > 0, Double(utf8Bytes) / Double(compressed) > maxCompressionRatio {
            return TranslationGuardrailResult(ok: false, reason: .repetitionLoop, detail: String(format: "compression ratio %.2f>%.1f", Double(utf8Bytes) / Double(compressed), maxCompressionRatio))
        }
        if hasRepeatingLoop(output) {
            return TranslationGuardrailResult(ok: false, reason: .repetitionLoop, detail: "repeated token span")
        }

        return TranslationGuardrailResult(ok: true)
    }

    public static func isRejected(
        sourceText: String,
        outputText: String,
        targetLang: LanguageCode
    ) -> Bool {
        !evaluate(sourceText: sourceText, outputText: outputText, targetLang: targetLang).ok
    }

    /// Deterministic cross-platform tokenizer approximating Thai word segmentation
    /// without relying on NaturalLanguage (which is unavailable on Linux and varies by OS
    /// dictionary version). Groups non-Thai word runs and breaks Thai runs before each
    /// base consonant not already attached to a leading vowel.
    public static func thaiWordTokens(_ text: String) -> [String] {
        var tokens: [String] = []
        var current = ""
        var currentIsThai = false

        func flush() {
            let trimmed = current.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { tokens.append(trimmed) }
            current = ""
            currentIsThai = false
        }

        let scalars = Array(text.unicodeScalars)
        var index = 0
        while index < scalars.count {
            let scalar = scalars[index]
            let value = scalar.value
            let whitespace = scalar.properties.isWhitespace
            if whitespace {
                flush()
                index += 1
                continue
            }
            if value >= 0x0E00 && value <= 0x0E7F {
                let isBaseConsonant = value >= 0x0E01 && value <= 0x0E2E
                let isLeadingVowel = value >= 0x0E40 && value <= 0x0E44
                let isCombiningOrVowelMark =
                    (value >= 0x0E30 && value <= 0x0E3A) ||
                    (value >= 0x0E45 && value <= 0x0E4E) ||
                    value == 0x0E2F
                if isCombiningOrVowelMark {
                    if current.isEmpty || !currentIsThai {
                        flush()
                        currentIsThai = true
                    }
                    current.unicodeScalars.append(scalar)
                    index += 1
                    continue
                }
                if isBaseConsonant {
                    let previous = index > 0 ? scalars[index - 1] : nil
                    let previousIsLeadingVowel = previous.map { $0.value >= 0x0E40 && $0.value <= 0x0E44 } ?? false
                    if !previousIsLeadingVowel && !current.isEmpty {
                        flush()
                    }
                    currentIsThai = true
                    current.unicodeScalars.append(scalar)
                    index += 1
                    continue
                }
                if isLeadingVowel {
                    if currentIsThai && !current.isEmpty {
                        let last = current.unicodeScalars.last?.value ?? 0
                        let lastIsLeadingVowel = last >= 0x0E40 && last <= 0x0E44
                        if !lastIsLeadingVowel { flush() }
                    }
                    currentIsThai = true
                    current.unicodeScalars.append(scalar)
                    index += 1
                    continue
                }
                // Thai punctuation / digits: keep attached to the current Thai run token.
                if currentIsThai {
                    current.unicodeScalars.append(scalar)
                } else {
                    flush()
                    current = String(scalar)
                }
                index += 1
                continue
            }
            // Latin, digits, punctuation: group word characters, split on separators.
            if scalar.properties.isAlphabetic || scalar.properties.numericType != nil {
                if currentIsThai { flush() }
                current.unicodeScalars.append(scalar)
            } else {
                flush()
            }
            index += 1
        }
        flush()
        return tokens
    }

    /// Deterministic script-ratio language hint used on every platform (no
    /// `NLLanguageRecognizer` dependency).
    public static func constrainedLanguage(of text: String) -> LanguageCode? {
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        return scriptLanguage(of: text)
    }

    private static func scriptLanguage(of text: String) -> LanguageCode? {
        let thai = text.unicodeScalars.filter { $0.value >= 0x0E00 && $0.value <= 0x0E7F }.count
        let latin = text.unicodeScalars.filter { isLatinLetter($0) }.count
        if thai == 0 && latin == 0 { return nil }
        return thai >= latin ? .th : .en
    }

    private static func isLatinLetter(_ scalar: Unicode.Scalar) -> Bool {
        guard scalar.properties.isAlphabetic else { return false }
        let v = scalar.value
        if (0x0041...0x005A).contains(v) || (0x0061...0x007A).contains(v) { return true }
        return (0x00C0...0x024F).contains(v)
            || (0x1D00...0x1D7F).contains(v)
            || (0x1E00...0x1EFF).contains(v)
            || (0x2C60...0x2C7F).contains(v)
            || (0xA720...0xA7FF).contains(v)
            || (0xAB30...0xAB6F).contains(v)
            || (0xFB00...0xFB06).contains(v)
    }

    private static func firstFinnishLeakage(output: String, source: String) -> String? {
        let outputNS = output as NSString
        let sourceNS = source as NSString
        let outputRange = NSRange(location: 0, length: outputNS.length)
        let sourceRange = NSRange(location: 0, length: sourceNS.length)
        for (label, regex) in finnishOnlyMarkers {
            guard regex.firstMatch(in: output, range: outputRange) != nil else { continue }
            guard regex.firstMatch(in: source, range: sourceRange) == nil else { continue }
            return label
        }
        return nil
    }

    private static func matchedEstonianMetaLabels(
        output: String,
        sourceLower: String
    ) -> [String] {
        var labels: [String] = []
        let nsOutput = output as NSString
        for (label, regex) in estonianMetaPatterns {
            guard let match = regex.firstMatch(
                in: output,
                range: NSRange(location: 0, length: nsOutput.length)
            ) else { continue }
            let matchedLower = nsOutput.substring(with: match.range).lowercased()
            guard !sourceLower.contains(matchedLower) else { continue }
            labels.append(label)
        }
        return labels
    }

    private static func sourceAsksAboutLanguage(_ sourceLower: String) -> Bool {
        sourceLower.range(
            of: #"\b(?:nuance|meaning|means|note|particle|translate|translation|thai|thailand|word|phrase|culture|cultural)\b"#,
            options: [.regularExpression, .caseInsensitive]
        ) != nil || sourceLower.range(of: #"(?:หมายถึง|หมายความ|แปลว่า|แปลว่าอะไร|ความหมาย|คำว่า|ภาษาไทย|คำลงท้าย|หมายเหตุ)"#, options: [.regularExpression]) != nil || sourceLower.range(
            of: #"\b(?:tõlge|tähendab|märkus|sõna|väljend|eesti keeles|tai keeles)\b"#,
            options: [.regularExpression, .caseInsensitive]
        ) != nil
    }

    private static func stripSourceVerbatimLatinTokens(output: String, source: String) -> String {
        guard !source.isEmpty,
              let regex = try? NSRegularExpression(pattern: #"\p{Script=Latin}+"#),
              let sourceRegex = try? NSRegularExpression(pattern: #"\p{Script=Latin}+"#) else {
            return output
        }
        let sourceNS = source as NSString
        let sourceTokens = Set(
            sourceRegex.matches(in: source, range: NSRange(location: 0, length: sourceNS.length))
                .map { sourceNS.substring(with: $0.range).lowercased() }
        )
        guard !sourceTokens.isEmpty else { return output }
        let ns = output as NSString
        let matches = regex.matches(in: output, range: NSRange(location: 0, length: ns.length))
        var result = output
        var seen = Set<String>()
        for match in matches {
            let token = ns.substring(with: match.range)
            let key = token.lowercased()
            guard !seen.contains(key) else { continue }
            seen.insert(key)
            guard sourceTokens.contains(key) else { continue }
            result = result.replacingOccurrences(
                of: #"(?<!\p{Script=Latin})\#(NSRegularExpression.escapedPattern(for: token))(?!\p{Script=Latin})"#,
                with: " ",
                options: [.regularExpression, .caseInsensitive]
            )
        }
        return result
    }

    private static func firstMatch(in text: String, pattern: String) -> String? {
        guard let regex = try? NSRegularExpression(pattern: pattern),
              let match = regex.firstMatch(in: text, range: NSRange(location: 0, length: (text as NSString).length)) else {
            return nil
        }
        return (text as NSString).substring(with: match.range)
    }

    private static func hasRepeatingLoop(_ output: String) -> Bool {
        if hasRepeatedThaiRun(output) {
            return true
        }
        if output.range(of: #"([A-Za-zÄÖÜÕäöüõŠŽšž]{3,16})\1{2,}"#, options: [.regularExpression, .caseInsensitive]) != nil {
            return true
        }
        let tokens = output
            .split(whereSeparator: { $0.isWhitespace })
            .map { token -> String in
                String(token).lowercased().trimmingCharacters(in: CharacterSet(charactersIn: ".!?,;:\"'“”‘’()[]…"))
            }
            .filter { !$0.isEmpty }
        guard tokens.count >= 12 else { return false }
        let maxSpan = min(8, tokens.count / 3)
        guard maxSpan >= 4 else { return false }
        for span in 4...maxSpan {
            for start in 0...(tokens.count - span * 3) {
                var repeats = 1
                while start + (repeats + 1) * span <= tokens.count {
                    let next = tokens[(start + repeats * span)..<(start + (repeats + 1) * span)]
                    let base = tokens[start..<(start + span)]
                    if Array(next) == Array(base) { repeats += 1 } else { break }
                }
                if repeats >= 3 { return true }
            }
        }
        return false
    }

    /// Deterministic cross-platform replacement for the ICU backreference regex
    /// `([\u0E00-\u0E7F]{2,16})(?:\s*\1){2,}`. macOS and Linux ICU builds differ on
    /// `\u` escapes inside character classes, so scan Thai scalar runs directly.
    private static func hasRepeatedThaiRun(_ output: String) -> Bool {
        let scalars = Array(output.unicodeScalars)
        func isThai(_ scalar: Unicode.Scalar) -> Bool {
            scalar.value >= 0x0E00 && scalar.value <= 0x0E7F
        }
        guard scalars.count >= 6 else { return false }
        for start in 0..<scalars.count {
            guard isThai(scalars[start]) else { continue }
            let maxLength = min(16, scalars.count - start)
            guard maxLength >= 2 else { continue }
            for length in 2...maxLength {
                let groupEnd = start + length
                let group = scalars[start..<groupEnd]
                guard group.allSatisfy(isThai) else { break }
                var cursor = groupEnd
                var repeats = 1
                while repeats < 3 {
                    var probe = cursor
                    while probe < scalars.count, scalars[probe].properties.isWhitespace {
                        probe += 1
                    }
                    let probeEnd = probe + length
                    guard probeEnd <= scalars.count else { break }
                    guard scalars[probe..<probeEnd].elementsEqual(group) else { break }
                    repeats += 1
                    cursor = probeEnd
                }
                if repeats >= 3 { return true }
            }
        }
        return false
    }

    /// Deterministic cross-platform compressed-size estimate (greedy LZ77 with a
    /// gzip-style framing overhead). Replaces platform-gated zlib so Apple and Linux
    /// produce identical guardrail decisions; threshold calibration matches Node's
    /// gzip-based TS guardrail on representative Thai/Latin outputs.
    private static func deterministicCompressedByteCount(_ data: Data) -> Int? {
        guard !data.isEmpty else { return nil }
        let bytes = [UInt8](data)
        let count = bytes.count
        var compressed = 18 // gzip header + trailer overhead
        var hashTable: [Int: Int] = [:]
        var index = 0

        func key(at position: Int) -> Int? {
            guard position >= 0, position + 3 <= count else { return nil }
            return (Int(bytes[position]) << 16) | (Int(bytes[position + 1]) << 8) | Int(bytes[position + 2])
        }

        while index < count {
            var matchLength = 0
            var matchDistance = 0
            if let currentKey = key(at: index),
               let previous = hashTable[currentKey],
               index - previous <= 32_768,
               previous < index {
                let maxLength = min(258, count - index)
                var length = 0
                while length < maxLength && bytes[previous + length] == bytes[index + length] {
                    length += 1
                }
                if length >= 3 {
                    matchLength = length
                    matchDistance = index - previous
                }
            }
            if matchLength >= 3 {
                // Literal/match token overhead approximating deflate fixed-Huffman bytes.
                var tokenCost = 2
                if matchLength > 10 { tokenCost += 1 }
                if matchLength > 30 { tokenCost += 1 }
                if matchDistance > 256 { tokenCost += 1 }
                if matchDistance > 4_096 { tokenCost += 1 }
                compressed += tokenCost
                let end = index + matchLength
                var update = index
                while update < end {
                    if let nextKey = key(at: update) {
                        hashTable[nextKey] = update
                    }
                    update += 1
                }
                index = end
            } else {
                compressed += 1
                if let currentKey = key(at: index) {
                    hashTable[currentKey] = index
                }
                index += 1
            }
        }
        return max(1, compressed)
    }
}
