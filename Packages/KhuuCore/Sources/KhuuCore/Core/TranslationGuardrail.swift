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
    private static let shortSourceMaxScalars = 12
    private static let mediumSourceMaxScalars = 40
    private static let shortThaiToEstonianRatio = 4.0
    private static let shortThaiToEstonianHeadroom = 34
    private static let shortDefaultRatio = 3.5
    private static let shortDefaultHeadroom = 30
    private static let mediumThaiMaxRatio = 2.2
    private static let mediumThaiToEstonianMaxRatio = 3.0
    private static let mediumDefaultMaxRatio = 2.5
    private static let longThaiMaxRatio = 1.8
    private static let longThaiToEstonianMaxRatio = 2.4
    private static let longDefaultMaxRatio = 2.0
    private static let thaiScriptPurityMinimumScalars = 25
    private static let thaiMaxLatinShare = 0.35
    private static let latinMaxThaiShare = 0.20
    private static let latinMetaLengthRatio = 2.5
    private static let latinMetaMinimumScalars = 80
    private static let thaiMetaLengthRatio = 1.8
    private static let thaiMetaMinimumScalars = 60
    private static let maxTrailingGlossShare = 0.3
    private static let thaiCompressionRatioLimit = 3.3
    private static let defaultCompressionRatioLimit = 2.4
    private static let minimumCompressionBytes = 80

    private static let thaiBlockRange: ClosedRange<UInt32> = 0x0E00...0x0E7F
    private static let thaiBaseConsonantRange: ClosedRange<UInt32> = 0x0E01...0x0E2E
    private static let thaiLeadingVowelRange: ClosedRange<UInt32> = 0x0E40...0x0E44
    private static let thaiCombiningMarkRange: ClosedRange<UInt32> = 0x0E30...0x0E3A
    private static let thaiUpperCombiningRange: ClosedRange<UInt32> = 0x0E45...0x0E4E
    private static let thaiMaiHanAkatScalar: UInt32 = 0x0E2F
    private static let minimumRepeatedThaiScalars = 6
    private static let maximumRepeatedThaiRunLength = 16
    private static let requiredThaiRunRepeats = 3
    private static let thaiRunAlwaysRejectRepeats = 4
    private static let thaiRunShortChunkScalars = 2
    private static let thaiRunSeparatorScalars: Set<UInt32> = [
        0x20, 0x09, 0x0A, 0x2C, 0x2E, 0x3B, 0x3A, 0x21, 0x3F,
        0x2026, 0x2014, 0x2013, 0x2D,
    ]

    private static let minimumRepeatingTokenCount = 3
    private static let maximumRepeatingSpan = 8
    private static let maxFaithfulRepeatedInterjectionCount = 4
    private static let maxFaithfulSourceExtraTokensPure = 1
    private static let maxFaithfulSourceExtraTokensEmbedded = 2
    private static let maxFaithfulOutputExtraTokensEmbedded = 3
    private static let tokenTrimCharacterSet = CharacterSet(charactersIn: ".!?,;:\"'“”‘’()[]…—–-")

    private static let gzipHeaderTrailerOverhead = 18
    private static let maximumLzMatchDistance = 32_768
    private static let maximumLzMatchLength = 258
    private static let minimumLzMatchLength = 3
    private static let baseTokenCost = 2
    private static let mediumMatchCostThreshold = 10
    private static let longMatchCostThreshold = 30
    private static let nearMatchDistanceThreshold = 256
    private static let farMatchDistanceThreshold = 4_096

    private static let sourceAsksEnglishRegex = try! NSRegularExpression(
        pattern: #"\b(?:nuance|meaning|means|note|particle|translate|translation|thai|thailand|word|phrase|culture|cultural)\b"#,
        options: [.caseInsensitive]
    )
    private static let sourceAsksThaiRegex = try! NSRegularExpression(
        pattern: #"(?:หมายถึง|หมายความ|แปลว่า|แปลว่าอะไร|ความหมาย|คำว่า|ภาษาไทย|คำลงท้าย|หมายเหตุ)"#
    )
    private static let sourceAsksEstonianRegex = try! NSRegularExpression(
        pattern: #"\b(?:tõlge|tähendab|märkus|sõna|väljend|eesti keeles|tai keeles)\b"#,
        options: [.caseInsensitive]
    )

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
        let isThaiToEstonian: Bool
        if target == "et" {
            if let sourceLang {
                isThaiToEstonian = sourceLang == .th
            } else {
                isThaiToEstonian = source.unicodeScalars.contains { isThaiScalar($0) }
            }
        } else {
            isThaiToEstonian = false
        }

        // 1. Piecewise length-ratio ceiling (EN->TH / TH->EN calibrated,
        // with extra Estonian headroom for agglutinative TH->ET expansion).
        if let violation = lengthRatioViolation(
            srcLen: srcLen,
            outLen: outLen,
            target: target,
            isThaiToEstonian: isThaiToEstonian
        ) {
            return violation
        }

        // 2. Target-script purity.
        if let violation = scriptPurityViolation(
            output: output,
            source: source,
            outLen: outLen,
            target: target
        ) {
            return violation
        }

        // 2b. Target-language leakage: Finnish-only markers absent from source.
        if let violation = finnishLeakageViolation(output: output, source: source, target: target) {
            return violation
        }

        // 3. Bilingual meta-commentary blacklist (absent from source).
        if let violation = metaCommentaryViolation(
            output: output,
            source: source,
            srcLen: srcLen,
            outLen: outLen,
            target: target
        ) {
            return violation
        }

        // 4. Decoder-loop guard: zlib/gzip ratio and repeated token spans.
        // Run before trailing gloss so repeated dash-joined loops report repetition_loop
        // instead of parenthetical_gloss (TS parity).
        // Thai UTF-8 uses 3-byte scalars over a narrow range, so natural Thai has
        // higher zlib ratios than Latin; keep the ceiling calibrated per target.
        if let violation = compressionOrLoopViolation(output: output, source: source, target: target) {
            return violation
        }

        // Trailing parenthetical / em-dash gloss > 30% when absent from source.
        if let violation = parentheticalGlossViolation(source: source, output: output, outLen: outLen) {
            return violation
        }

        return TranslationGuardrailResult(ok: true)
    }

    private static func lengthRatioViolation(
        srcLen: Int,
        outLen: Int,
        target: String,
        isThaiToEstonian: Bool
    ) -> TranslationGuardrailResult? {
        guard srcLen > 0 else { return nil }
        if srcLen <= shortSourceMaxScalars {
            let limit: Double
            if isThaiToEstonian {
                limit = max(
                    shortThaiToEstonianRatio * Double(srcLen),
                    Double(srcLen + shortThaiToEstonianHeadroom)
                )
            } else {
                limit = max(
                    shortDefaultRatio * Double(srcLen),
                    Double(srcLen + shortDefaultHeadroom)
                )
            }
            if Double(outLen) > limit {
                return TranslationGuardrailResult(
                    ok: false,
                    reason: .lengthRatio,
                    detail: "short-source expansion \(outLen)>\(Int(limit))"
                )
            }
        } else if srcLen <= mediumSourceMaxScalars {
            let ratio = Double(outLen) / Double(srcLen)
            let maxRatio: Double
            if target == "th" {
                maxRatio = mediumThaiMaxRatio
            } else if isThaiToEstonian {
                maxRatio = mediumThaiToEstonianMaxRatio
            } else {
                maxRatio = mediumDefaultMaxRatio
            }
            if ratio > maxRatio {
                return TranslationGuardrailResult(
                    ok: false,
                    reason: .lengthRatio,
                    detail: String(format: "medium-source ratio %.2f>%.1f", ratio, maxRatio)
                )
            }
        } else {
            let ratio = Double(outLen) / Double(srcLen)
            let maxRatio: Double
            if target == "th" {
                maxRatio = longThaiMaxRatio
            } else if isThaiToEstonian {
                maxRatio = longThaiToEstonianMaxRatio
            } else {
                maxRatio = longDefaultMaxRatio
            }
            if ratio > maxRatio {
                return TranslationGuardrailResult(
                    ok: false,
                    reason: .lengthRatio,
                    detail: String(format: "long-source ratio %.2f>%.1f", ratio, maxRatio)
                )
            }
        }
        return nil
    }

    private static func scriptPurityViolation(
        output: String,
        source: String,
        outLen: Int,
        target: String
    ) -> TranslationGuardrailResult? {
        if target == "th" {
            if outLen > thaiScriptPurityMinimumScalars {
                let stripped = stripSourceVerbatimLatinTokens(output: output, source: source)
                let thaiCount = stripped.unicodeScalars.filter { isThaiScalar($0) }.count
                let latinCount = stripped.unicodeScalars.filter { isLatinLetter($0) }.count
                let total = thaiCount + latinCount
                if total > 0, Double(latinCount) / Double(total) > thaiMaxLatinShare {
                    return TranslationGuardrailResult(
                        ok: false,
                        reason: .scriptPurity,
                        detail: String(format: "latin share %.2f>0.35", Double(latinCount) / Double(total))
                    )
                }
            }
        } else if target == "en" || target == "et" {
            let strippedOutput = stripSourceVerbatimThaiTokens(output: output, source: source)
            let thaiCount = strippedOutput.unicodeScalars.filter { isThaiScalar($0) }.count
            let latinCount = output.unicodeScalars.filter { isLatinLetter($0) }.count
            let total = thaiCount + latinCount
            if total > 0, Double(thaiCount) / Double(total) > latinMaxThaiShare {
                return TranslationGuardrailResult(
                    ok: false,
                    reason: .scriptPurity,
                    detail: String(format: "thai share %.2f>0.20", Double(thaiCount) / Double(total))
                )
            }
        }
        return nil
    }

    private static func finnishLeakageViolation(
        output: String,
        source: String,
        target: String
    ) -> TranslationGuardrailResult? {
        guard target == "et",
              let finnishLeak = firstFinnishLeakage(output: output, source: source) else {
            return nil
        }
        return TranslationGuardrailResult(
            ok: false,
            reason: .scriptPurity,
            detail: "finnish leakage: \(finnishLeak)"
        )
    }

    private static func allowedLiteralQuestion(
        targetMatches: Bool,
        sourceAsksAboutLanguage: Bool,
        metaMatchCount: Int?,
        shortEnough: Bool,
        isQuestionLike: Bool
    ) -> Bool {
        targetMatches
            && sourceAsksAboutLanguage
            && (metaMatchCount == nil || metaMatchCount == 1)
            && shortEnough
            && isQuestionLike
    }

    private static func metaCommentaryViolation(
        output: String,
        source: String,
        srcLen: Int,
        outLen: Int,
        target: String
    ) -> TranslationGuardrailResult? {
        let outputLower = output.lowercased()
        let sourceLower = source.lowercased()
        let sourceAsksLanguage = sourceAsksAboutLanguage(sourceLower)
        let hasSimpleQuestionEnding =
            output.range(of: #"\?\s*$"#, options: [.regularExpression]) != nil
        let shortEnoughForLatinMeta =
            outLen <= max(Int(Double(srcLen) * latinMetaLengthRatio), latinMetaMinimumScalars)

        if target == "en" {
            let allowedLiteralQuestion = Self.allowedLiteralQuestion(
                targetMatches: target == "en",
                sourceAsksAboutLanguage: sourceAsksLanguage,
                metaMatchCount: nil,
                shortEnough: shortEnoughForLatinMeta,
                isQuestionLike: hasSimpleQuestionEnding
            )
            if !allowedLiteralQuestion {
                let nsOutput = output as NSString
                for (label, regex) in englishMetaPatterns {
                    guard let match = regex.firstMatch(
                        in: output,
                        range: NSRange(location: 0, length: nsOutput.length)
                    ) else { continue }
                    let matched = nsOutput.substring(with: match.range).lowercased()
                    guard !sourceLower.contains(matched) else { continue }
                    return TranslationGuardrailResult(
                        ok: false,
                        reason: .metaCommentary,
                        detail: "meta phrase: \(label)"
                    )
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
            let allowedLiteralQuestion = Self.allowedLiteralQuestion(
                targetMatches: target == "et",
                sourceAsksAboutLanguage: sourceAsksLanguage,
                metaMatchCount: matchedEstonianMeta.count,
                shortEnough: shortEnoughForLatinMeta,
                isQuestionLike: hasSimpleQuestionEnding
            )
            if !allowedLiteralQuestion {
                return TranslationGuardrailResult(
                    ok: false,
                    reason: .metaCommentary,
                    detail: "meta phrase: \(matchedEstonianMeta[0])"
                )
            }
        }
        let matchedThaiMeta = thaiMetaPhrases.filter {
            outputLower.contains($0) && !sourceLower.contains($0)
        }
        if !matchedThaiMeta.isEmpty {
            let isQuestionLike = output.range(
                of: #"(?:อะไร|ไหม|มั้ย|หรือเปล่า|อย่างไร|ยังไง|\?)\s*(?:นะครับ|นะคะ|ครับ|ค่ะ|คะ|นะ|จ๊ะ|จ้ะ)?\s*$"#,
                options: [.regularExpression]
            ) != nil
            let shortEnough = outLen <= max(Int(Double(srcLen) * thaiMetaLengthRatio), thaiMetaMinimumScalars)
            let allowedLiteralQuestion = Self.allowedLiteralQuestion(
                targetMatches: target == "th",
                sourceAsksAboutLanguage: sourceAsksLanguage,
                metaMatchCount: matchedThaiMeta.count,
                shortEnough: shortEnough,
                isQuestionLike: isQuestionLike
            )
            if !allowedLiteralQuestion {
                return TranslationGuardrailResult(
                    ok: false,
                    reason: .metaCommentary,
                    detail: "meta phrase: \(matchedThaiMeta[0])"
                )
            }
        }
        return nil
    }

    private static func parentheticalGlossViolation(
        source: String,
        output: String,
        outLen: Int
    ) -> TranslationGuardrailResult? {
        if !source.contains("("),
           let match = firstMatch(in: output, pattern: #"\([^()]*\)\s*[.!?…]*$"#) {
            let trailingLen = match.unicodeScalars.count
            if Double(trailingLen) / Double(max(1, outLen)) > maxTrailingGlossShare {
                return TranslationGuardrailResult(
                    ok: false,
                    reason: .parentheticalGloss,
                    detail: "trailing parenthetical \(trailingLen)/\(outLen)"
                )
            }
        }
        if !source.contains("—"), !source.contains("–"), !source.contains(" - "),
           let match = firstMatch(in: output, pattern: #"(?:—|–|--|\s-\s)[^—–]*?[.!?…]*$"#) {
            let trailingLen = match.unicodeScalars.count
            if Double(trailingLen) / Double(max(1, outLen)) > maxTrailingGlossShare {
                return TranslationGuardrailResult(
                    ok: false,
                    reason: .parentheticalGloss,
                    detail: "dash gloss \(trailingLen)/\(outLen)"
                )
            }
        }
        return nil
    }

    private static func compressionOrLoopViolation(
        output: String,
        source: String,
        target: String
    ) -> TranslationGuardrailResult? {
        let utf8Bytes = output.utf8.count
        let maxCompressionRatio = target == "th" ? thaiCompressionRatioLimit : defaultCompressionRatioLimit
        if utf8Bytes > minimumCompressionBytes,
           let compressed = deterministicCompressedByteCount(Data(output.utf8)),
           compressed > 0,
           Double(utf8Bytes) / Double(compressed) > maxCompressionRatio {
            return TranslationGuardrailResult(
                ok: false,
                reason: .repetitionLoop,
                detail: String(
                    format: "compression ratio %.2f>%.1f",
                    Double(utf8Bytes) / Double(compressed),
                    maxCompressionRatio
                )
            )
        }
        if hasRepeatingLoop(output, source: source) {
            return TranslationGuardrailResult(
                ok: false,
                reason: .repetitionLoop,
                detail: "repeated token span"
            )
        }
        return nil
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
    private static func isThaiScalar(_ scalar: Unicode.Scalar) -> Bool {
        thaiBlockRange.contains(scalar.value)
    }

    private static func isThaiBaseConsonant(_ value: UInt32) -> Bool {
        thaiBaseConsonantRange.contains(value)
    }

    private static func isThaiLeadingVowel(_ value: UInt32) -> Bool {
        thaiLeadingVowelRange.contains(value)
    }

    private static func isThaiCombiningOrVowelMark(_ value: UInt32) -> Bool {
        thaiCombiningMarkRange.contains(value)
            || thaiUpperCombiningRange.contains(value)
            || value == thaiMaiHanAkatScalar
    }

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
            if isThaiScalar(scalar) {
                let isBaseConsonant = isThaiBaseConsonant(value)
                let isLeadingVowel = isThaiLeadingVowel(value)
                let isCombiningOrVowelMark = isThaiCombiningOrVowelMark(value)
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
                    let previousIsLeadingVowel = previous.map { isThaiLeadingVowel($0.value) } ?? false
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
                        let lastIsLeadingVowel = isThaiLeadingVowel(last)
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
        let thai = text.unicodeScalars.filter { isThaiScalar($0) }.count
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

    private static func regexMatches(_ regex: NSRegularExpression, _ text: String) -> Bool {
        regex.firstMatch(in: text, range: NSRange(location: 0, length: (text as NSString).length)) != nil
    }

    private static func sourceAsksAboutLanguage(_ sourceLower: String) -> Bool {
        regexMatches(sourceAsksEnglishRegex, sourceLower)
            || regexMatches(sourceAsksThaiRegex, sourceLower)
            || regexMatches(sourceAsksEstonianRegex, sourceLower)
    }

    private static func stripSourceVerbatimLatinTokens(output: String, source: String) -> String {
        guard !source.isEmpty,
              let regex = try? NSRegularExpression(pattern: #"\p{Script=Latin}+"#) else {
            return output
        }
        let sourceNS = source as NSString
        let sourceTokens = Set(
            regex.matches(in: source, range: NSRange(location: 0, length: sourceNS.length))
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

    /// Port of TS `stripSourceVerbatimThaiTokens`: removes Thai runs of >=2 scalars
    /// that appear verbatim in the source before measuring en/et script purity.
    public static func stripSourceVerbatimThaiTokens(output: String, source: String) -> String {
        guard !source.isEmpty else { return output }
        var sourceTokens = Set<String>()
        var current = ""
        var currentCount = 0
        func flush() {
            if currentCount >= 2 {
                sourceTokens.insert(current)
            }
            current = ""
            currentCount = 0
        }
        for scalar in source.unicodeScalars {
            if isThaiScalar(scalar) {
                current.unicodeScalars.append(scalar)
                currentCount += 1
            } else {
                flush()
            }
        }
        flush()
        guard !sourceTokens.isEmpty else { return output }
        let sortedTokens = sourceTokens.sorted { lhs, rhs in
            let lhsCount = lhs.unicodeScalars.count
            let rhsCount = rhs.unicodeScalars.count
            if lhsCount != rhsCount { return lhsCount > rhsCount }
            return lhs < rhs
        }
        var stripped = output
        for token in sortedTokens {
            stripped = stripped.replacingOccurrences(of: token, with: " ")
        }
        return stripped
    }

    private static func firstMatch(in text: String, pattern: String) -> String? {
        guard let regex = try? NSRegularExpression(pattern: pattern),
              let match = regex.firstMatch(in: text, range: NSRange(location: 0, length: (text as NSString).length)) else {
            return nil
        }
        return (text as NSString).substring(with: match.range)
    }

    /// Deterministic cross-platform guardrail loop tokenizer: splits on whitespace,
    /// `,;—–…`, and two-or-more dots, then lowercases and trims edge punctuation.
    public static func normalizeGuardrailLoopTokens(_ text: String) -> [String] {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return [] }
        guard let regex = try? NSRegularExpression(pattern: #"[\s,;—–…]+|\.{2,}"#) else {
            return trimmed
                .split(whereSeparator: { $0.isWhitespace })
                .map { String($0).lowercased().trimmingCharacters(in: tokenTrimCharacterSet) }
                .filter { !$0.isEmpty }
        }
        let ns = trimmed as NSString
        var tokens: [String] = []
        var lastEnd = 0
        func appendPiece(_ piece: String) {
            let normalized = piece.lowercased().trimmingCharacters(in: tokenTrimCharacterSet)
            if !normalized.isEmpty { tokens.append(normalized) }
        }
        for match in regex.matches(in: trimmed, range: NSRange(location: 0, length: ns.length)) {
            let start = match.range.location
            if start > lastEnd {
                appendPiece(ns.substring(with: NSRange(location: lastEnd, length: start - lastEnd)))
            }
            lastEnd = start + match.range.length
        }
        if lastEnd < ns.length {
            appendPiece(ns.substring(from: lastEnd))
        }
        return tokens
    }

    internal static let dominantLoopStopwords: Set<String> = [
        "the", "a", "an", "to", "of", "in", "on", "at", "for", "and", "or",
        "i", "you", "it", "is", "are", "be", "my", "me", "we", "he", "she",
        "they", "that", "this", "ja", "et", "ma", "sa", "ta", "ei", "see",
        "kui", "และ", "ที่", "ของ", "ใน", "ก็", "จะ", "ได้", "มี", "ไป", "มา",
        "ไม่", "ผม", "ฉัน", "คุณ", "เขา", "มัน", "เรา",
    ]

    private static func isEligibleDominantLoopToken(_ token: String) -> Bool {
        if dominantLoopStopwords.contains(token) { return false }
        let scalars = token.unicodeScalars
        if scalars.count >= 2 { return true }
        return scalars.contains { isThaiScalar($0) }
    }

    /// Returns the dominant eligible non-consecutive token when an output is a
    /// high-frequency token loop, or `nil` when no loop is present. Mirrors TS
    /// `dominantLoopToken` / `hasDominantTokenLoop`.
    internal static func dominantLoopToken(_ output: String) -> String? {
        let tokens = normalizeGuardrailLoopTokens(output)
        let total = tokens.count
        guard total >= 5 else { return nil }
        let eligible = tokens.filter(isEligibleDominantLoopToken)
        guard !eligible.isEmpty else { return nil }
        var counts: [String: Int] = [:]
        for token in eligible {
            counts[token, default: 0] += 1
        }
        var dominant: String?
        var maxCount = 0
        for token in eligible {
            let count = counts[token] ?? 0
            if count > maxCount {
                maxCount = count
                dominant = token
            }
        }
        guard let dominant else { return nil }
        let isDominantLoop =
            (total >= 8 && maxCount >= 5 && Double(maxCount) / Double(total) >= 0.45)
            || (total >= 5 && total <= 7 && maxCount >= 4)
        return isDominantLoop ? dominant : nil
    }

    public static func hasDominantTokenLoop(_ output: String) -> Bool {
        dominantLoopToken(output) != nil
    }

    private struct ThaiRepeatMeasurement {
        let repeats: Int
        let hadSeparatorBetweenCopies: Bool
        let end: Int
    }

    private struct ThaiRepeatAnalysis {
        let maxRepeats: Int
        let hasTrailingContent: Bool
    }

    private struct TokenRepeatAnalysis {
        let maxRun: Int
        let hasTrailingContent: Bool
    }

    private struct SourceRepeatProfile {
        let maxRepeatCount: Int
        let tokenCount: Int
        let hasTrailingContent: Bool
    }

    private static func measureThaiRepeat(
        scalars: [Unicode.Scalar],
        start: Int,
        length: Int
    ) -> ThaiRepeatMeasurement {
        var cursor = start + length
        var repeats = 1
        var hadSeparatorBetweenCopies = false
        while true {
            var probe = cursor
            var skippedSeparator = false
            while probe < scalars.count, isThaiRunSeparator(scalars[probe]) {
                probe += 1
                skippedSeparator = true
            }
            let probeEnd = probe + length
            guard probeEnd <= scalars.count else { break }
            var same = true
            for offset in 0..<length {
                if scalars[probe + offset] != scalars[start + offset] {
                    same = false
                    break
                }
            }
            guard same else { break }
            repeats += 1
            if skippedSeparator { hadSeparatorBetweenCopies = true }
            cursor = probeEnd
        }
        return ThaiRepeatMeasurement(
            repeats: repeats,
            hadSeparatorBetweenCopies: hadSeparatorBetweenCopies,
            end: cursor
        )
    }

    private static func hasNonSeparatorAfter(
        _ scalars: [Unicode.Scalar],
        from index: Int
    ) -> Bool {
        var probe = index
        while probe < scalars.count, isThaiRunSeparator(scalars[probe]) {
            probe += 1
        }
        return probe < scalars.count
    }

    /// Tightened unspaced Thai loop detector mirroring TS `hasUnspacedThaiLoop`:
    /// rejects >=4 repeats of any 2..16-scalar chunk, >=3 repeats of a >=3-scalar
    /// chunk, or >=3 separated repeats of a 2-scalar chunk; an unspaced 2-scalar
    /// triple is treated as natural/accidental overlap.
    internal static func hasUnspacedThaiLoop(_ output: String) -> Bool {
        let scalars = Array(output.unicodeScalars)
        guard scalars.count >= minimumRepeatedThaiScalars else { return false }
        for start in 0..<scalars.count {
            guard isThaiScalar(scalars[start]) else { continue }
            let maxLength = min(maximumRepeatedThaiRunLength, scalars.count - start)
            guard maxLength >= 2 else { continue }
            for length in 2...maxLength {
                let groupEnd = start + length
                let group = scalars[start..<groupEnd]
                guard group.allSatisfy(isThaiScalar) else { break }
                let measurement = measureThaiRepeat(scalars: scalars, start: start, length: length)
                if measurement.repeats >= thaiRunAlwaysRejectRepeats {
                    return true
                }
                if measurement.repeats >= requiredThaiRunRepeats {
                    if length > thaiRunShortChunkScalars {
                        return true
                    }
                    if length == thaiRunShortChunkScalars && measurement.hadSeparatorBetweenCopies {
                        return true
                    }
                }
            }
        }
        return false
    }

    private static func analyzeThaiRepeatSource(_ source: String) -> ThaiRepeatAnalysis {
        let scalars = Array(source.unicodeScalars)
        guard scalars.count >= minimumRepeatedThaiScalars else {
            return ThaiRepeatAnalysis(maxRepeats: 0, hasTrailingContent: false)
        }
        var maxRepeats = 0
        var hasTrailingContent = false
        for start in 0..<scalars.count {
            guard isThaiScalar(scalars[start]) else { continue }
            let maxLength = min(maximumRepeatedThaiRunLength, scalars.count - start)
            guard maxLength >= 2 else { continue }
            for length in 2...maxLength {
                let groupEnd = start + length
                let group = scalars[start..<groupEnd]
                guard group.allSatisfy(isThaiScalar) else { break }
                let measurement = measureThaiRepeat(scalars: scalars, start: start, length: length)
                guard measurement.repeats >= requiredThaiRunRepeats else { continue }
                let trailing = hasNonSeparatorAfter(scalars, from: measurement.end)
                if measurement.repeats > maxRepeats {
                    maxRepeats = measurement.repeats
                    hasTrailingContent = trailing
                } else if measurement.repeats == maxRepeats && trailing {
                    hasTrailingContent = true
                }
            }
        }
        return ThaiRepeatAnalysis(maxRepeats: maxRepeats, hasTrailingContent: hasTrailingContent)
    }

    private static func analyzeTokenRepeatSource(_ tokens: [String]) -> TokenRepeatAnalysis {
        guard !tokens.isEmpty else {
            return TokenRepeatAnalysis(maxRun: 0, hasTrailingContent: false)
        }
        var maxRun = 0
        var hasTrailingContent = false
        var index = 0
        while index < tokens.count {
            let token = tokens[index]
            var end = index + 1
            while end < tokens.count, tokens[end] == token {
                end += 1
            }
            let runLength = end - index
            let trailing = end < tokens.count
            if runLength > maxRun {
                maxRun = runLength
                hasTrailingContent = trailing
            } else if runLength == maxRun && trailing {
                hasTrailingContent = true
            }
            index = end
        }
        return TokenRepeatAnalysis(maxRun: maxRun, hasTrailingContent: hasTrailingContent)
    }

    private static func resolveSourceRepeatProfile(_ source: String) -> SourceRepeatProfile? {
        let trimmed = source.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let sourceTokens = normalizeGuardrailLoopTokens(source)
        let tokenAnalysis = analyzeTokenRepeatSource(sourceTokens)
        let thaiAnalysis = analyzeThaiRepeatSource(source)
        let maxRepeatCount = max(tokenAnalysis.maxRun, thaiAnalysis.maxRepeats)
        guard maxRepeatCount >= minimumRepeatingTokenCount,
              maxRepeatCount <= maxFaithfulRepeatedInterjectionCount else {
            return nil
        }
        var hasTrailingContent = false
        if tokenAnalysis.maxRun == maxRepeatCount {
            hasTrailingContent = hasTrailingContent || tokenAnalysis.hasTrailingContent
        }
        if thaiAnalysis.maxRepeats == maxRepeatCount {
            hasTrailingContent = hasTrailingContent || thaiAnalysis.hasTrailingContent
        }
        return SourceRepeatProfile(
            maxRepeatCount: maxRepeatCount,
            tokenCount: sourceTokens.count,
            hasTrailingContent: hasTrailingContent
        )
    }

    private static func pureUnspacedThaiRepeatCount(_ token: String) -> Int? {
        let scalars = Array(token.unicodeScalars)
        guard scalars.count >= 2 * requiredThaiRunRepeats,
              scalars.allSatisfy(isThaiScalar) else {
            return nil
        }
        let maxPeriod = min(
            maximumRepeatedThaiRunLength,
            scalars.count / requiredThaiRunRepeats
        )
        guard maxPeriod >= 2 else { return nil }
        for period in 2...maxPeriod {
            guard scalars.count % period == 0 else { continue }
            let repeatCount = scalars.count / period
            guard repeatCount >= requiredThaiRunRepeats else { continue }
            var matches = true
            for index in 0..<scalars.count {
                if scalars[index] != scalars[index % period] {
                    matches = false
                    break
                }
            }
            if matches { return repeatCount }
        }
        return nil
    }

    /// Mirrors TS `isFaithfulRepeatedInterjection`: allows a literal translation of a
    /// genuinely 3x/4x-repeated emphatic source interjection (e.g. "No, no, no!" ->
    /// "ไม่ ไม่ ไม่!" / "ไม่ไม่ไม่", or a short embedded repeat), with at most one
    /// distinct trailing Thai polite particle. No 5+ repeats, multi-span loops, or
    /// secondary loops are allowed.
    public static func isFaithfulRepeatedInterjection(output: String, source: String) -> Bool {
        guard let sourceProfile = resolveSourceRepeatProfile(source) else { return false }
        let outputTokens = normalizeGuardrailLoopTokens(output)
        guard !outputTokens.isEmpty else { return false }
        let politeParticles: Set<String> = [
            "ครับ", "ค่ะ", "คะ", "นะ", "นะครับ", "นะคะ", "จ้า", "ครับผม",
        ]
        var coreOutput = outputTokens
        if outputTokens.count >= 4,
           let last = outputTokens.last,
           politeParticles.contains(last),
           last != outputTokens[outputTokens.count - 2] {
            coreOutput.removeLast()
        }
        let maxCount = sourceProfile.maxRepeatCount
        let pureSourceBound =
            sourceProfile.tokenCount <= maxCount + maxFaithfulSourceExtraTokensPure

        if coreOutput.count >= minimumRepeatingTokenCount,
           coreOutput.count <= maxCount,
           let first = coreOutput.first,
           coreOutput.allSatisfy({ $0 == first }),
           pureSourceBound,
           !hasRawRepetitionLoop(first),
           pureUnspacedThaiRepeatCount(first) == nil {
            return true
        }

        if outputTokens.count == 1,
           pureSourceBound,
           let repeatCount = pureUnspacedThaiRepeatCount(outputTokens[0]),
           repeatCount >= minimumRepeatingTokenCount,
           repeatCount <= maxCount {
            return true
        }

        guard sourceProfile.hasTrailingContent,
              sourceProfile.tokenCount <=
                maxCount + maxFaithfulSourceExtraTokensEmbedded else {
            return false
        }

        let firstToken = outputTokens[0]
        var runCount = 0
        while runCount < outputTokens.count, outputTokens[runCount] == firstToken {
            runCount += 1
        }
        if runCount >= minimumRepeatingTokenCount,
           runCount <= maxCount,
           runCount < outputTokens.count,
           outputTokens.count <= runCount + maxFaithfulOutputExtraTokensEmbedded,
           !hasRawRepetitionLoop(firstToken),
           pureUnspacedThaiRepeatCount(firstToken) == nil {
            let trailingTokens = outputTokens[runCount...]
            if !hasRawRepetitionLoop(trailingTokens.joined(separator: " ")) {
                return true
            }
        }

        if outputTokens.count >= 2,
           let repeatCount = pureUnspacedThaiRepeatCount(firstToken),
           repeatCount >= minimumRepeatingTokenCount,
           repeatCount <= maxCount,
           outputTokens.count <= repeatCount + maxFaithfulOutputExtraTokensEmbedded {
            let trailingTokens = outputTokens[1...]
            if !hasRawRepetitionLoop(trailingTokens.joined(separator: " ")) {
                return true
            }
        }

        return false
    }

    private static func hasRawRepetitionLoop(_ output: String) -> Bool {
        if hasUnspacedThaiLoop(output) {
            return true
        }
        if output.range(
            of: #"([A-Za-zÄÖÜÕäöüõŠŽšž]{3,16})\1{2,}"#,
            options: [.regularExpression, .caseInsensitive]
        ) != nil {
            return true
        }
        if hasDominantTokenLoop(output) {
            return true
        }
        return hasRepeatingTokenSpanLoop(normalizeGuardrailLoopTokens(output))
    }

    private static func hasRepeatingTokenSpanLoop(_ tokens: [String]) -> Bool {
        guard tokens.count >= minimumRepeatingTokenCount else { return false }
        let maxSpan = min(maximumRepeatingSpan, tokens.count / 3)
        guard maxSpan >= 1 else { return false }

        for span in 1...maxSpan {
            for start in 0...(tokens.count - span * 3) {
                var repeats = 1
                while start + (repeats + 1) * span <= tokens.count {
                    let next = tokens[(start + repeats * span)..<(start + (repeats + 1) * span)]
                    let base = tokens[start..<(start + span)]
                    if next.elementsEqual(base) { repeats += 1 } else { break }
                }
                guard repeats >= 3 else { continue }
                if span == 1 {
                    if repeats >= 4 { return true }
                    let token = tokens[start]
                    let scalars = token.unicodeScalars
                    let hasEnoughScalars = scalars.count >= 2
                        || scalars.contains { isThaiScalar($0) }
                    if hasEnoughScalars { return true }
                } else {
                    return true
                }
            }
        }
        return false
    }

    private static func hasRepeatingLoop(_ output: String, source: String) -> Bool {
        if hasRepeatedThaiRun(output, source: source) {
            return true
        }
        if output.range(of: #"([A-Za-zÄÖÜÕäöüõŠŽšž]{3,16})\1{2,}"#, options: [.regularExpression, .caseInsensitive]) != nil {
            return true
        }
        if !isFaithfulRepeatedInterjection(output: output, source: source),
           hasDominantTokenLoop(output) {
            return true
        }
        return hasRepeatingNgramLoop(output, source: source)
    }

    private static func hasRepeatingNgramLoop(_ output: String, source: String) -> Bool {
        if isFaithfulRepeatedInterjection(output: output, source: source) {
            return false
        }
        if hasDominantTokenLoop(output) {
            return true
        }
        return hasRepeatingTokenSpanLoop(normalizeGuardrailLoopTokens(output))
    }

    private static func isThaiRunSeparator(_ scalar: Unicode.Scalar) -> Bool {
        scalar.properties.isWhitespace || thaiRunSeparatorScalars.contains(scalar.value)
    }

    /// Deterministic cross-platform replacement for the ICU backreference regex
    /// `([\u0E00-\u0E7F]{2,16})(?:\s*\1){2,}`. macOS and Linux ICU builds differ on
    /// `\u` escapes inside character classes, so scan Thai scalar runs directly.
    /// Optional whitespace and punctuation separators are allowed between repeated
    /// chunks, matching the backend guardrail.
    private static func hasRepeatedThaiRun(_ output: String, source: String) -> Bool {
        if isFaithfulRepeatedInterjection(output: output, source: source) {
            return false
        }
        return hasUnspacedThaiLoop(output)
    }

    /// Deterministic cross-platform compressed-size estimate (greedy LZ77 with a
    /// gzip-style framing overhead). Replaces platform-gated zlib so Apple and Linux
    /// produce identical guardrail decisions; threshold calibration matches Node's
    /// gzip-based TS guardrail on representative Thai/Latin outputs.
    private static func deterministicCompressedByteCount(_ data: Data) -> Int? {
        guard !data.isEmpty else { return nil }
        let bytes = [UInt8](data)
        let count = bytes.count
        var compressed = gzipHeaderTrailerOverhead // gzip header + trailer overhead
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
               index - previous <= maximumLzMatchDistance {
                let maxLength = min(maximumLzMatchLength, count - index)
                var length = 0
                while length < maxLength && bytes[previous + length] == bytes[index + length] {
                    length += 1
                }
                if length >= minimumLzMatchLength {
                    matchLength = length
                    matchDistance = index - previous
                }
            }
            if matchLength >= minimumLzMatchLength {
                // Literal/match token overhead approximating deflate fixed-Huffman bytes.
                var tokenCost = baseTokenCost
                if matchLength > mediumMatchCostThreshold { tokenCost += 1 }
                if matchLength > longMatchCostThreshold { tokenCost += 1 }
                if matchDistance > nearMatchDistanceThreshold { tokenCost += 1 }
                if matchDistance > farMatchDistanceThreshold { tokenCost += 1 }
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
