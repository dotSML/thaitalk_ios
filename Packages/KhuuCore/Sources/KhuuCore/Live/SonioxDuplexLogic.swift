import Foundation

public enum SpeechLaneId: String, Sendable, Equatable {
    case th
    case partner
}

public enum SonioxLaneId: String, Sendable, Equatable {
    case th
    case partner
    case all
}

/// Mirrors `calibrateTokenConfidence` in `backend/server/shared/utils/confidenceCalibration.ts`.
public enum ConfidenceCalibration {
    public static let defaultLangTemperatures: [LanguageCode: Double] = [
        .th: 1.3,
        .en: 1.25,
        .et: 1.35,
    ]

    public static func calibrateTokenConfidence(
        rawProb: Double,
        lang: LanguageCode,
        temperature: Double? = nil
    ) -> Double {
        guard rawProb.isFinite else { return 0.5 }
        let clamped = max(1e-4, min(1 - 1e-4, rawProb))
        let temp: Double = {
            if let temperature, temperature.isFinite, temperature > 0 { return temperature }
            return defaultLangTemperatures[lang] ?? 1.3
        }()
        let logit = log(clamped / (1 - clamped))
        return 1 / (1 + exp(-logit / temp))
    }
}

public enum SonioxDuplexText {
    private static func regex(_ pattern: String, options: NSRegularExpression.Options = []) -> NSRegularExpression {
        try! NSRegularExpression(pattern: pattern, options: options)
    }

    static let thaiCharRegex = regex("[\\u0E00-\\u0E7F]")
    static let latinLetterRegex = regex("[A-Za-zÄÖÜÕäöüõŠŽšž]")
    static let stripNonWord = regex("[^\\p{L}\\p{M}\\p{N}]")
    static let boundaryThaiLatin = regex("([\\u0E00-\\u0E7F])([a-z0-9])")
    static let boundaryLatinThai = regex("([a-z0-9])([\\u0E00-\\u0E7F])")
    static let smartQuotes = regex("[\\u2018\\u2019\\u201B]")
    static let nonWordKeepSpace = regex("[^\\p{L}\\p{M}\\p{N}\\s']")
    static let strayQuote = regex("(^|\\s)'+|'+(\\s|$)")
    static let whitespaceRun = regex("\\s+")
    static let questionEnding = regex("(?:[?？]|(?:ไหม|มั้ย|เหรอ|หรือเปล่า|ป่าว|หรือยัง|รึยัง)\\s*(?:(?:คะ|ค่ะ|ครับ|คับ|นะ|นะคะ|นะครับ|จ๊ะ|จ้ะ|จ๋า|ล่ะ|หล่ะ|เนอะ|เนาะ)\\s*)*[.!?？]*)$")
    static let thaiQuestionParticleEnd = regex("(?:ไหม|มั้ย|เหรอ|หรือเปล่า|ป่าว|หรือยัง|รึยัง)\\s*(?:(?:คะ|ค่ะ|ครับ|คับ|นะ|นะคะ|นะครับ|จ๊ะ|จ้ะ|จ๋า|ล่ะ|หล่ะ|เนอะ|เนาะ)\\s*)*[.!?？]*$")
    static let shortQuickReply = regex("^(?:yes|yeah|yep|yup|no|nope|ok|okay|sure|thanks|thank\\s+you|sorry|hello|hi|hey|bye|fine|good|great|nice|right|true|wait|really|ใช่|ใช่เลย|ไม่ใช่|ไม่|ได้|ได้เลย|โอเค|โอเคเลย|ขอบคุณ|ขอบคุณนะ|ขอบคุณครับ|ขอบคุณค่ะ|ขอบคุณนะครับ|ขอบคุณนะคะ|ขอโทษ|อร่อย|อร่อยมาก|จริงเหรอ|ครับ|ค่ะ|คะ|จ้า|จ๊ะ|เปล่า|ป่าว|ไม่เป็นไร|ไม่เป็นไรครับ|ไม่เป็นไรค่ะ|แป๊บ|แป๊บนึง|เดี๋ยว|เดี๋ยวนะ|ไปกัน|ไปเลย|มาแล้ว|เอา|ไม่เอา|อันนี้|ตรงนี้|ที่ไหน|อะไร|อะไรนะ|ทำไม|เมื่อไหร่|เท่าไหร่|กี่โมง|หิว|หิวแล้ว|อิ่ม|ร้อน|หนาว|เหนื่อย|ง่วง|รักนะ|คิดถึง|ไม่รู้|รู้แล้ว|เข้าใจ|ดี|ดีมาก|สวย|น่ารัก|เก่ง|เผ็ด|หวาน|เค็ม|เปรี้ยว|จริง|จริงดิ|จริงอ่ะ|เหรอ|ไปไหม|ไปมั้ย|เอาไหม|เอามั้ย|สวัสดี|สวัสดีครับ|สวัสดีค่ะ|ได้ครับ|ได้ค่ะ|เดี๋ยวนะ|ป่ะ|ปะ|ได้ไหม|ถูกต้อง|ja|jah|jaa|ei|okei|aitäh|tänan|hea|väga\\s+hea|mis|kus|kes|oota|palun|halba|mhm|noh)[.!?？]*$", options: [.caseInsensitive])
    static let questionMarkEnd = regex("[?？]$")
    static let latinScriptRunRegex = regex("\\p{Script=Latin}+")
    static let anyLetterRegex = regex("\\p{L}")

    static func matches(_ regex: NSRegularExpression, _ text: String) -> Bool {
        regex.firstMatch(in: text, range: NSRange(location: 0, length: (text as NSString).length)) != nil
    }

    static func replaceAll(_ regex: NSRegularExpression, _ text: String, _ template: String) -> String {
        regex.stringByReplacingMatches(
            in: text,
            range: NSRange(location: 0, length: (text as NSString).length),
            withTemplate: template
        )
    }
}

private enum SonioxEchoNormalizationRules {
    static let replacements: [(String, String)] = [
        ("เค้า", "เขา"),
        ("มั้ย", "ไหม"),
        ("คับ", "ครับ"),
        ("อ่ะ", "อะ"),
        ("ป่าว", "เปล่า"),
        ("รึ", "หรือ"),
    ]
}

public func normalizeForEchoCompare(_ text: String) -> String {
    var out = text.lowercased()
    for (from, to) in SonioxEchoNormalizationRules.replacements {
        out = out.replacingOccurrences(of: from, with: to)
    }
    return SonioxDuplexText.replaceAll(SonioxDuplexText.stripNonWord, out, "")
}

func extractNormalizedWords(_ text: String) -> [String] {
    var out = text.lowercased()
    out = SonioxDuplexText.replaceAll(SonioxDuplexText.smartQuotes, out, "'")
    out = SonioxDuplexText.replaceAll(SonioxDuplexText.boundaryThaiLatin, out, "$1 $2")
    out = SonioxDuplexText.replaceAll(SonioxDuplexText.boundaryLatinThai, out, "$1 $2")
    out = SonioxDuplexText.replaceAll(SonioxDuplexText.nonWordKeepSpace, out, " ")
    out = SonioxDuplexText.replaceAll(SonioxDuplexText.strayQuote, out, " ")
    let collapsed = SonioxDuplexText.replaceAll(SonioxDuplexText.whitespaceRun, out, " ")
    return collapsed.split(separator: " ").map(String.init).filter { !$0.isEmpty }
}

private func wordOverlapContainment(
    input: String,
    reference: String,
    inputUnitsCount: Int
) -> Double? {
    guard !SonioxDuplexText.matches(SonioxDuplexText.thaiCharRegex, input) else { return nil }
    let inWords = extractNormalizedWords(input)
    guard inputUnitsCount < 3 || (inWords.count == 1 && inputUnitsCount <= 5) else { return nil }
    if inWords.isEmpty { return 0 }
    let refWordSet = Set(extractNormalizedWords(reference))
    let matched = inWords.filter { refWordSet.contains($0) }.count
    return Double(matched) / Double(inWords.count)
}

private func trigramContainment(inputUnits: [UInt16], referenceUnits: [UInt16]) -> Double {
    var refGrams = Set<String>()
    if referenceUnits.count >= 3 {
        for i in 0...(referenceUnits.count - 3) {
            refGrams.insert(String(decoding: referenceUnits[i..<(i + 3)], as: UTF16.self))
        }
    }
    var hits = 0
    var total = 0
    if inputUnits.count >= 3 {
        for i in 0...(inputUnits.count - 3) {
            total += 1
            if refGrams.contains(String(decoding: inputUnits[i..<(i + 3)], as: UTF16.self)) {
                hits += 1
            }
        }
    }
    return total > 0 ? Double(hits) / Double(total) : 0
}

public func computeEchoContainment(input: String, reference: String) -> Double {
    let a = normalizeForEchoCompare(input)
    let b = normalizeForEchoCompare(reference)
    if a.isEmpty || b.isEmpty { return 0 }
    let aUnits = Array(a.utf16)
    let bUnits = Array(b.utf16)

    if let wordOverlap = wordOverlapContainment(
        input: input,
        reference: reference,
        inputUnitsCount: aUnits.count
    ) {
        return wordOverlap
    }
    if aUnits.count < 3 {
        return b == a || b.hasSuffix(a) ? 1 : 0
    }
    return trigramContainment(inputUnits: aUnits, referenceUnits: bUnits)
}

/// Mirrors `isStrayThirdLanguageNoiseToken`.
public func isStrayThirdLanguageNoiseToken(
    _ tok: SonioxStreamToken,
    partnerLang: PartnerLanguage
) -> Bool {
    let text = tok.text
    if text.isEmpty || text == "<end>" || text == "<fin>" { return false }
    if tok.translationStatus == "translation" { return false }
    // Never drop Thai Unicode script.
    if SonioxDuplexText.matches(SonioxDuplexText.thaiCharRegex, text) { return false }
    let rawLang = (tok.language?.isEmpty == false ? tok.language : tok.sourceLanguage) ?? ""
    let lang = String(rawLang.trimmingCharacters(in: .whitespacesAndNewlines).lowercased().prefix(2))
    if lang.isEmpty || lang == "th" || lang == partnerLang.rawValue { return false }
    if partnerLang == .et {
        let strippedLatin = SonioxDuplexText.replaceAll(
            SonioxDuplexText.latinScriptRunRegex,
            text,
            ""
        )
        // Truly foreign scripts remain stray noise even at high token confidence or if
        // mis-tagged `en`/`fi`.
        if SonioxDuplexText.matches(SonioxDuplexText.anyLetterRegex, strippedLatin) {
            return true
        }
        // Estonian speakers routinely mix English brands/loanwords; Soniox's low-resource
        // LID often tags Estonian words as Finnish. Keep those Latin tokens on the Estonian side.
        if lang == "en" { return false }
        if lang == "fi" && SonioxDuplexText.matches(SonioxDuplexText.latinLetterRegex, text) {
            return false
        }
    }
    return true
}

private func sonioxDetectEchoOscillation(
    prevOutputText: String,
    nextInputText: String,
    elapsedMs: Double,
    exactShortOscillationWindowMs: Double = 2_000
) -> Bool {
    if !elapsedMs.isFinite || elapsedMs < 0 || elapsedMs > 8000 { return false }
    let trimmedNext = nextInputText.trimmingCharacters(in: .whitespacesAndNewlines)
    let trimmedPrev = prevOutputText.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmedNext.isEmpty || trimmedPrev.isEmpty { return false }
    let compactNext = normalizeForEchoCompare(trimmedNext)
    let compactPrev = normalizeForEchoCompare(trimmedPrev)
    if compactNext.isEmpty || compactPrev.isEmpty { return false }
    let isShortQuickReply = SonioxDuplexText.matches(SonioxDuplexText.shortQuickReply, trimmedNext)
    if compactNext == compactPrev {
        return !isShortQuickReply || elapsedMs <= exactShortOscillationWindowMs
    }
    if isShortQuickReply { return false }
    if compactNext.utf16.count < 4 || compactPrev.utf16.count < 4 { return false }
    let forward = computeEchoContainment(input: trimmedNext, reference: trimmedPrev)
    if forward >= 0.65 { return true }
    if compactPrev.utf16.count >= 6 {
        let reverse = computeEchoContainment(input: trimmedPrev, reference: trimmedNext)
        if reverse >= 0.7 { return true }
    }
    return false
}

/// Mirrors `detectEchoOscillation`.
public func detectEchoOscillation(
    prevOutputText: String,
    nextInputText: String,
    elapsedMs: Double,
    exactShortOscillationWindowMs: Double = 2_000
) -> Bool {
    sonioxDetectEchoOscillation(
        prevOutputText: prevOutputText,
        nextInputText: nextInputText,
        elapsedMs: elapsedMs,
        exactShortOscillationWindowMs: exactShortOscillationWindowMs
    )
}

public func resolveOutputLane(targetLang: LanguageCode) -> SpeechLaneId {
    targetLang == .th ? .th : .partner
}

public func shouldUseLanguageLanes(direction: LiveDirection, turnMode: String) -> Bool {
    direction == .auto && turnMode == "auto"
}

public func classifySonioxTokenLane(
    _ tok: SonioxStreamToken,
    partnerLang: PartnerLanguage
) -> SpeechLaneId? {
    let text = tok.text
    let rawLang = (tok.language?.isEmpty == false ? tok.language : tok.sourceLanguage) ?? ""
    let lang = String(rawLang.trimmingCharacters(in: .whitespacesAndNewlines).lowercased().prefix(2))
    let hasThai = SonioxDuplexText.matches(SonioxDuplexText.thaiCharRegex, text)
    let hasLatin = SonioxDuplexText.matches(SonioxDuplexText.latinLetterRegex, text)
    let hasExplicitLang = lang.count >= 2
    let partnerLatinExempt = partnerLang == .et
        && (lang == "en" || lang == "fi")
        && hasLatin
        && !hasThai
    let tagLane: SpeechLaneId?
    if lang == "th" {
        tagLane = .th
    } else if lang == partnerLang.rawValue || partnerLatinExempt {
        tagLane = .partner
    } else {
        tagLane = nil
    }
    if !hasThai && !hasLatin {
        return text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : tagLane
    }
    if hasThai && !hasLatin { return .th }
    if let tagLane { return tagLane }
    if hasThai { return .th }
    // Explicit third-language tags are never coerced into the partner lane; only
    // untagged Latin tokens fall back to `partner`.
    if hasExplicitLang { return nil }
    return .partner
}

public struct SpokenOutputEchoTrackerOptions {
    public var now: () -> Double
    public var partnerLang: PartnerLanguage
    public var networkLeadMs: Double
    public var tailMs: Double
    public var dropMinScore: Double
    public var confirmedProvisionalTailMs: Double
    public var confirmedFinalTailMs: Double
    public var cancelledTailMs: Double
    public var retentionMs: Double

    public init(
        now: @escaping () -> Double = { Date().timeIntervalSince1970 * 1000 },
        partnerLang: PartnerLanguage = .en,
        networkLeadMs: Double = 250,
        tailMs: Double = 1800,
        dropMinScore: Double = 0.55,
        confirmedProvisionalTailMs: Double = 1100,
        confirmedFinalTailMs: Double = 1550,
        cancelledTailMs: Double = 350,
        retentionMs: Double = 20_000
    ) {
        self.now = now
        self.partnerLang = partnerLang
        self.networkLeadMs = networkLeadMs
        self.tailMs = tailMs
        self.dropMinScore = dropMinScore
        self.confirmedProvisionalTailMs = confirmedProvisionalTailMs
        self.confirmedFinalTailMs = confirmedFinalTailMs
        self.cancelledTailMs = cancelledTailMs
        self.retentionMs = retentionMs
    }
}

private enum SpokenOutputPlaybackState: Equatable {
    case noAudio
    case active
    case confirmed
    case cancelled
}

private struct SpokenOutputEntry {
    var turnId: Int
    var lane: SpeechLaneId
    var text: String = ""
    var playback: SpokenOutputPlaybackState = .noAudio
    var emitOrder: Int = 0
    var durationMs: Double = 0
    var firstAudioAt: Double = 0
    var playbackEndAt: Double = 0

    var hasAudio: Bool { playback != .noAudio }
    var clientEndedConfirmed: Bool { playback == .confirmed || playback == .cancelled }
    var cancelled: Bool { playback == .cancelled }
}

/// Mirrors `SpokenOutputEchoTracker` in `backend/server/shared/utils/sonioxDuplexLogic.ts`.
public final class SpokenOutputEchoTracker {
    private static let tailScalingBaselineMs = 1800.0

    private let now: () -> Double
    private let partnerLang: PartnerLanguage
    private let networkLeadMs: Double
    private var tailMs: Double
    private var dropMinScore: Double
    private let confirmedProvisionalTailMs: Double
    private let confirmedFinalTailMs: Double
    private let cancelledTailMs: Double
    private let retentionMs: Double
    private var entries: [Int: SpokenOutputEntry] = [:]
    private var order: [Int] = []
    private var audioEmitSeq = 0
    private var playbackCursor: Double = 0
    private var clientHardwareTailMs: Double = 200

    public init(options: SpokenOutputEchoTrackerOptions = SpokenOutputEchoTrackerOptions()) {
        self.now = options.now
        self.partnerLang = options.partnerLang
        self.networkLeadMs = options.networkLeadMs
        self.tailMs = options.tailMs
        self.dropMinScore = options.dropMinScore
        self.confirmedProvisionalTailMs = options.confirmedProvisionalTailMs
        self.confirmedFinalTailMs = options.confirmedFinalTailMs
        self.cancelledTailMs = options.cancelledTailMs
        self.retentionMs = options.retentionMs
    }

    public func updateTuning(tailMs: Double? = nil, dropMinScore: Double? = nil) {
        if let tailMs, tailMs.isFinite, tailMs >= 0 {
            self.tailMs = tailMs.rounded()
        }
        if let dropMinScore, dropMinScore.isFinite, dropMinScore >= 0 {
            self.dropMinScore = max(0.05, min(1, dropMinScore))
        }
    }

    public func detectEchoOscillation(
        prevOutputText: String,
        nextInputText: String,
        elapsedMs: Double,
        exactShortOscillationWindowMs: Double = 2_000
    ) -> Bool {
        sonioxDetectEchoOscillation(
            prevOutputText: prevOutputText,
            nextInputText: nextInputText,
            elapsedMs: elapsedMs,
            exactShortOscillationWindowMs: exactShortOscillationWindowMs
        )
    }

    private func getOrCreate(turnId: Int, lane: SpeechLaneId) -> SpokenOutputEntry {
        if var existing = entries[turnId] {
            existing.lane = lane
            entries[turnId] = existing
            return existing
        }
        let entry = SpokenOutputEntry(turnId: turnId, lane: lane)
        entries[turnId] = entry
        order.append(turnId)
        return entry
    }

    private func mutate(_ turnId: Int, _ body: (inout SpokenOutputEntry) -> Void) {
        guard var entry = entries[turnId] else { return }
        body(&entry)
        entries[turnId] = entry
    }

    private func effectiveTailMs(_ entry: SpokenOutputEntry, hadProvisionalActivity: Bool = false) -> Double {
        if entry.cancelled {
            return min(tailMs, cancelledTailMs)
        }
        if entry.clientEndedConfirmed {
            let baseConfirmed = hadProvisionalActivity ? confirmedProvisionalTailMs : confirmedFinalTailMs
            if tailMs > Self.tailScalingBaselineMs {
                return min(tailMs, (baseConfirmed * (tailMs / Self.tailScalingBaselineMs)).rounded())
            }
            return min(tailMs, baseConfirmed)
        }
        return tailMs
    }

    private static func sanitizedHardwareTailMs(_ raw: Double) -> Double {
        max(80, min(600, raw.rounded()))
    }

    private func resolveHardwareTailMs(_ hardwareTailMs: Double?) -> Double {
        if let hardwareTailMs, hardwareTailMs.isFinite {
            return Self.sanitizedHardwareTailMs(hardwareTailMs)
        }
        return clientHardwareTailMs
    }

    public func noteOutputText(turnId: Int, lane: SpeechLaneId, text: String) {
        if text.isEmpty { return }
        prune(now())
        _ = getOrCreate(turnId: turnId, lane: lane)
        mutate(turnId) { $0.text += text }
    }

    public func noteAudioEmitted(turnId: Int, lane: SpeechLaneId, durationMs: Double) {
        let now = self.now()
        prune(now)
        _ = getOrCreate(turnId: turnId, lane: lane)
        let leadMs = max(networkLeadMs, clientHardwareTailMs)
        let startAt = max(playbackCursor, now + leadMs)
        let safeDuration = max(0, durationMs)
        mutate(turnId) { entry in
            if !entry.hasAudio {
                audioEmitSeq += 1
                entry.emitOrder = audioEmitSeq
                entry.firstAudioAt = max(now, startAt - leadMs)
            }
            entry.playback = .active
            entry.durationMs += safeDuration
            playbackCursor = startAt + safeDuration
            entry.playbackEndAt = playbackCursor
        }
    }

    public func noteClientPlaybackStarted(
        turnId: Int? = nil,
        remainingMs: Double? = nil,
        hardwareTailMs: Double? = nil,
        startsInMs: Double? = nil
    ) {
        let now = self.now()
        if let hardwareTailMs, hardwareTailMs.isFinite {
            clientHardwareTailMs = Self.sanitizedHardwareTailMs(hardwareTailMs)
        }
        var targetId: Int?
        if let turnId, entries[turnId] != nil {
            targetId = turnId
        }
        if targetId == nil {
            for id in order {
                guard let entry = entries[id] else { continue }
                if entry.playback == .active {
                    targetId = id
                }
            }
        }
        guard let targetId, let target = entries[targetId], target.hasAudio else { return }
        let starts: Double
        if let startsInMs, startsInMs.isFinite, startsInMs > 0 {
            starts = startsInMs
        } else {
            starts = 0
        }
        let audibleAt = now + starts

        var updated = target
        updated.firstAudioAt = updated.firstAudioAt > 0 ? min(updated.firstAudioAt, audibleAt) : audibleAt
        updated.playback = .active
        if let remainingMs, remainingMs.isFinite, remainingMs > 0 {
            let candidateEnd = now + remainingMs + clientHardwareTailMs
            if candidateEnd > updated.playbackEndAt {
                updated.playbackEndAt = candidateEnd
            }
            if updated.playbackEndAt > playbackCursor {
                playbackCursor = updated.playbackEndAt
            }
        }
        entries[targetId] = updated
    }

    public func noteClientPlaybackEnded(turnId: Int? = nil, hardwareTailMs: Double? = nil) {
        let now = self.now()
        let hwTail = resolveHardwareTailMs(hardwareTailMs)
        clientHardwareTailMs = hwTail
        let actualEndAt = now + hwTail

        if let turnId, let exactEmitOrder = confirmExactTurn(turnId: turnId, actualEndAt: actualEndAt) {
            confirmEarlierActiveTurns(
                exactTurnId: turnId,
                exactEmitOrder: exactEmitOrder,
                actualEndAt: actualEndAt
            )
            reflowLaterQueuedTurns(exactEmitOrder: exactEmitOrder, actualEndAt: actualEndAt)
        } else {
            confirmActiveTurnsStarted(before: now, actualEndAt: actualEndAt)
        }

        recomputePlaybackCursor(actualEndAt: actualEndAt)
        prune(now)
    }

    private func confirmExactTurn(turnId: Int, actualEndAt: Double) -> Int? {
        guard var exact = entries[turnId], exact.hasAudio else { return nil }
        exact.playbackEndAt = actualEndAt
        exact.playback = exact.playback == .cancelled ? .cancelled : .confirmed
        entries[turnId] = exact
        return exact.emitOrder
    }

    private func confirmEarlierActiveTurns(
        exactTurnId: Int,
        exactEmitOrder: Int,
        actualEndAt: Double
    ) {
        for id in order {
            guard var entry = entries[id], id != exactTurnId else { continue }
            if entry.playback == .active && entry.emitOrder > 0 && entry.emitOrder < exactEmitOrder {
                entry.playbackEndAt = min(entry.playbackEndAt, actualEndAt)
                entry.playback = .confirmed
                entries[id] = entry
            }
        }
    }

    private func reflowLaterQueuedTurns(exactEmitOrder: Int, actualEndAt: Double) {
        let laterQueued = order.compactMap { entries[$0] }
            .filter { $0.playback == .active && $0.emitOrder > exactEmitOrder }
            .sorted { $0.emitOrder < $1.emitOrder }
        var reflowCursor = actualEndAt
        let leadMs = max(networkLeadMs, clientHardwareTailMs)
        for queued in laterQueued {
            var entry = queued
            let earliestStart = max(entry.firstAudioAt, reflowCursor - leadMs)
            entry.firstAudioAt = earliestStart
            let minEnd = reflowCursor + max(0, entry.durationMs)
            if minEnd > entry.playbackEndAt {
                entry.playbackEndAt = minEnd
            }
            reflowCursor = max(reflowCursor, entry.playbackEndAt)
            entries[entry.turnId] = entry
        }
    }

    private func confirmActiveTurnsStarted(before now: Double, actualEndAt: Double) {
        for id in order {
            guard var entry = entries[id] else { continue }
            if entry.playback == .active && entry.firstAudioAt <= now {
                entry.playbackEndAt = min(entry.playbackEndAt, actualEndAt)
                entry.playback = .confirmed
                entries[id] = entry
            }
        }
    }

    private func recomputePlaybackCursor(actualEndAt: Double) {
        var maxRemainingActiveEnd = 0.0
        for id in order {
            guard let entry = entries[id] else { continue }
            if entry.playback == .active {
                maxRemainingActiveEnd = max(maxRemainingActiveEnd, entry.playbackEndAt)
            }
        }
        playbackCursor = maxRemainingActiveEnd > 0
            ? max(maxRemainingActiveEnd, actualEndAt)
            : min(playbackCursor, actualEndAt)
    }

    public func notePlaybackCancelled() {
        let now = self.now()
        for id in order {
            guard var entry = entries[id] else { continue }
            if entry.hasAudio && entry.playbackEndAt + tailMs >= now {
                if entry.playbackEndAt > now {
                    entry.playbackEndAt = now
                }
                entry.playback = .cancelled
                entries[id] = entry
            }
        }
        playbackCursor = min(playbackCursor, now)
    }

    private func matchesLane(_ entry: SpokenOutputEntry, _ lane: SonioxLaneId) -> Bool {
        lane == .all || entry.lane.rawValue == lane.rawValue
    }

    public func isEchoRisk(lane: SonioxLaneId, now: Double, hadProvisionalActivity: Bool = false) -> Bool {
        for id in order {
            guard let entry = entries[id] else { continue }
            if entry.hasAudio && matchesLane(entry, lane) &&
                now >= entry.firstAudioAt &&
                now <= entry.playbackEndAt + effectiveTailMs(entry, hadProvisionalActivity: hadProvisionalActivity) {
                return true
            }
        }
        return false
    }

    public func hasUnpopulatedAudio(lane: SonioxLaneId, sinceMs: Double) -> Bool {
        let now = self.now()
        for id in order {
            guard let entry = entries[id] else { continue }
            if entry.hasAudio && entry.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
                matchesLane(entry, lane) &&
                entry.firstAudioAt <= now &&
                entry.playbackEndAt + effectiveTailMs(entry, hadProvisionalActivity: false) >= sinceMs {
                return true
            }
        }
        return false
    }

    private func getOverlappingEntries(
        lane: SonioxLaneId,
        sinceMs: Double,
        hadProvisionalActivity: Bool = false,
        untilMs: Double? = nil
    ) -> [SpokenOutputEntry] {
        let upperMs = untilMs ?? now()
        var matched: [SpokenOutputEntry] = []
        for id in order {
            guard let entry = entries[id] else { continue }
            if entry.hasAudio && !entry.text.isEmpty &&
                matchesLane(entry, lane) &&
                entry.firstAudioAt <= upperMs &&
                entry.playbackEndAt + effectiveTailMs(entry, hadProvisionalActivity: hadProvisionalActivity) >= sinceMs {
                matched.append(entry)
            }
        }
        return matched
    }

    public func echoScore(lane: SonioxLaneId, text: String, sinceMs: Double) -> Double {
        let matched = getOverlappingEntries(lane: lane, sinceMs: sinceMs)
        if matched.isEmpty { return 0 }
        return computeEchoContainment(input: text, reference: matched.map(\.text).joined(separator: " "))
    }

    private func calibratedAverageConfidence(
        avgConfidence: Double?,
        confidenceIsCalibrated: Bool,
        lane: SonioxLaneId,
        trimmedText: String
    ) -> Double? {
        guard let avgConfidence, avgConfidence.isFinite else { return nil }
        let effectiveLang: LanguageCode =
            lane == .th || SonioxDuplexText.matches(SonioxDuplexText.thaiCharRegex, trimmedText)
                ? .th
                : (partnerLang == .et ? .et : .en)
        return confidenceIsCalibrated
            ? avgConfidence
            : ConfidenceCalibration.calibrateTokenConfidence(rawProb: avgConfidence, lang: effectiveLang)
    }

    private func contributingEntries(
        matched: [SpokenOutputEntry],
        text: String,
        isGarbledLowConfEcho: Bool
    ) -> [SpokenOutputEntry] {
        let contributingMin = isGarbledLowConfEcho ? 0.3 : min(0.4, dropMinScore)
        let contributing = matched.filter {
            computeEchoContainment(input: text, reference: $0.text) >= contributingMin
        }
        return contributing.isEmpty ? matched : contributing
    }

    private func isRejectedQuickReply(
        trimmedText: String,
        compactInput: String,
        activeMatched: [SpokenOutputEntry],
        allEndedBeforeSpeech: Bool,
        isLowConfidence: Bool,
        sinceMs: Double,
        exactShortOutputTailMs: Double = 650
    ) -> Bool {
        let isStandaloneQuickReply = SonioxDuplexText.matches(SonioxDuplexText.shortQuickReply, trimmedText)
        guard isStandaloneQuickReply && !compactInput.isEmpty else { return false }
        // Exact normalized copy of a just-played short output inside the acoustic tail is
        // speaker feedback, not a protected listener reply.
        let isExactShortOutputEcho = activeMatched.contains { entry in
            let compactRef = normalizeForEchoCompare(entry.text)
            return !compactRef.isEmpty
                && compactRef == compactInput
                && sinceMs <= entry.playbackEndAt + exactShortOutputTailMs
        }
        if isExactShortOutputEcho { return false }
        if allEndedBeforeSpeech {
            let isLowConfImmediateSuffixLeak = isLowConfidence && activeMatched.contains { entry in
                let compactRef = normalizeForEchoCompare(entry.text)
                return !compactRef.isEmpty &&
                    compactRef.hasSuffix(compactInput) &&
                    sinceMs <= entry.playbackEndAt + 400
            }
            if !isLowConfImmediateSuffixLeak {
                return true
            }
        }
        let isNonEdgeInMuchLongerOutput = activeMatched.allSatisfy { entry in
            let compactRef = normalizeForEchoCompare(entry.text)
            if compactRef.isEmpty { return true }
            return Double(compactInput.utf16.count) < Double(compactRef.utf16.count) * 0.5 &&
                !compactRef.hasPrefix(compactInput) &&
                !compactRef.hasSuffix(compactInput)
        }
        return isNonEdgeInMuchLongerOutput
    }

    private func isShortQuestionEchoReply(
        trimmedText: String,
        compactInput: String,
        activeMatched: [SpokenOutputEntry],
        isLowConfidence: Bool,
        sinceMs: Double
    ) -> Bool {
        guard !compactInput.isEmpty else { return false }
        return activeMatched.allSatisfy { entry in
            let trimmedRef = entry.text.trimmingCharacters(in: .whitespacesAndNewlines)
            if !SonioxDuplexText.matches(SonioxDuplexText.questionEnding, trimmedRef) { return false }
            let compactRef = normalizeForEchoCompare(trimmedRef)
            if compactRef.isEmpty { return false }
            if Double(compactInput.utf16.count) < Double(compactRef.utf16.count) * 0.85 &&
                !compactRef.hasSuffix(compactInput) {
                return true
            }
            return SonioxDuplexText.matches(SonioxDuplexText.questionMarkEnd, trimmedRef) &&
                !SonioxDuplexText.matches(SonioxDuplexText.thaiQuestionParticleEnd, trimmedText) &&
                !isLowConfidence &&
                sinceMs >= entry.playbackEndAt + 500 &&
                Double(compactInput.utf16.count) < Double(compactRef.utf16.count) * 0.55
        }
    }

    public func shouldDropAsEcho(
        lane: SonioxLaneId,
        text: String,
        sinceMs: Double,
        hadProvisionalActivity: Bool = false,
        untilMs: Double? = nil,
        avgConfidence: Double? = nil,
        confidenceIsCalibrated: Bool = false
    ) -> Bool {
        let matched = getOverlappingEntries(
            lane: lane,
            sinceMs: sinceMs,
            hadProvisionalActivity: hadProvisionalActivity,
            untilMs: untilMs
        )
        if matched.isEmpty { return false }

        let trimmedText = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let compactInput = normalizeForEchoCompare(trimmedText)
        let combinedRef = matched.map(\.text).joined(separator: " ")
        let score = computeEchoContainment(input: text, reference: combinedRef)
        let calibratedConf = calibratedAverageConfidence(
            avgConfidence: avgConfidence,
            confidenceIsCalibrated: confidenceIsCalibrated,
            lane: lane,
            trimmedText: trimmedText
        )
        let isGarbledLowConfEcho =
            calibratedConf != nil &&
            (calibratedConf ?? 1) < 0.62 &&
            score >= 0.3 &&
            compactInput.utf16.count >= 3
        if score < dropMinScore && !isGarbledLowConfEcho { return false }

        let activeMatched = contributingEntries(
            matched: matched,
            text: text,
            isGarbledLowConfEcho: isGarbledLowConfEcho
        )
        let allEndedBeforeSpeech = activeMatched.allSatisfy {
            $0.clientEndedConfirmed && sinceMs >= $0.playbackEndAt
        }
        let isLowConfidence = (calibratedConf ?? 1) < 0.72

        if isRejectedQuickReply(
            trimmedText: trimmedText,
            compactInput: compactInput,
            activeMatched: activeMatched,
            allEndedBeforeSpeech: allEndedBeforeSpeech,
            isLowConfidence: isLowConfidence,
            sinceMs: sinceMs
        ) {
            return false
        }

        if allEndedBeforeSpeech,
           isShortQuestionEchoReply(
               trimmedText: trimmedText,
               compactInput: compactInput,
               activeMatched: activeMatched,
               isLowConfidence: isLowConfidence,
               sinceMs: sinceMs
           ) {
            return false
        }
        return true
    }

    public func shouldDropCrossLaneEcho(
        lane: SonioxLaneId,
        text: String,
        sinceMs: Double,
        hadProvisionalActivity: Bool = false,
        untilMs: Double? = nil
    ) -> Bool {
        if lane == .all { return false }
        let compactIn = normalizeForEchoCompare(text)
        if compactIn.utf16.count < 3 { return false }
        let upperMs = untilMs ?? now()
        var matchedEntries: [SpokenOutputEntry] = []
        for id in order {
            guard let entry = entries[id] else { continue }
            if !entry.hasAudio || entry.text.isEmpty || entry.lane.rawValue == lane.rawValue ||
                entry.firstAudioAt > upperMs ||
                entry.playbackEndAt + effectiveTailMs(entry, hadProvisionalActivity: hadProvisionalActivity) < sinceMs {
                continue
            }
            if lane == .partner && !SonioxDuplexText.matches(SonioxDuplexText.latinLetterRegex, entry.text) {
                continue
            }
            if lane == .th && !SonioxDuplexText.matches(SonioxDuplexText.thaiCharRegex, entry.text) {
                continue
            }
            matchedEntries.append(entry)
        }
        if matchedEntries.isEmpty { return false }
        let refs = matchedEntries.map(\.text).joined(separator: " ")
        if computeEchoContainment(input: text, reference: refs) < 0.85 { return false }
        let trimmedText = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let contributing = matchedEntries.filter {
            computeEchoContainment(input: text, reference: $0.text) >= 0.4
        }
        let activeMatched = contributing.isEmpty ? matchedEntries : contributing
        if SonioxDuplexText.matches(SonioxDuplexText.shortQuickReply, trimmedText) &&
            activeMatched.allSatisfy({ $0.clientEndedConfirmed && sinceMs >= $0.playbackEndAt }) {
            return false
        }
        return true
    }

    private func prune(_ now: Double) {
        var removed = Set<Int>()
        for id in order {
            guard let entry = entries[id] else { continue }
            if entry.hasAudio && now - (entry.playbackEndAt + tailMs) > retentionMs {
                entries.removeValue(forKey: id)
                removed.insert(id)
            }
        }
        if !removed.isEmpty {
            order.removeAll { removed.contains($0) }
        }
        if entries.count > 32 {
            for id in order {
                guard let entry = entries[id] else { continue }
                if !entry.hasAudio {
                    entries.removeValue(forKey: id)
                    order.removeAll { $0 == id }
                }
                if entries.count <= 24 { break }
            }
        }
    }

    public func forget(turnId: Int) {
        if let entry = entries[turnId], !entry.hasAudio {
            entries.removeValue(forKey: turnId)
            order.removeAll { $0 == turnId }
        }
    }

    public func reset() {
        entries.removeAll()
        order.removeAll()
        audioEmitSeq = 0
        playbackCursor = 0
    }
}

public struct SpokenAudioTurnSequencerCallbacks {
    public var emitAudio: (Int, String) -> Void
    public var emitComplete: (Int, Bool?) -> Void

    public init(
        emitAudio: @escaping (Int, String) -> Void,
        emitComplete: @escaping (Int, Bool?) -> Void
    ) {
        self.emitAudio = emitAudio
        self.emitComplete = emitComplete
    }
}

private enum QueuedTurnCompletion: Equatable {
    case pending
    case completed(empty: Bool?)
}

private struct QueuedSpokenTurn {
    var order: Int
    var chunks: [String] = []
    var completion: QueuedTurnCompletion = .pending
}

private enum ActiveTurnState: Equatable {
    case idle
    case speaking(turnId: Int)
}

/// Mirrors `SpokenAudioTurnSequencer` in `backend/server/shared/utils/sonioxDuplexLogic.ts`.
public final class SpokenAudioTurnSequencer {
    private static let maxQueuedChunksPerTurn = 4000
    private let callbacks: SpokenAudioTurnSequencerCallbacks
    private var activeTurn: ActiveTurnState = .idle
    private var queued: [Int: QueuedSpokenTurn] = [:]
    private var queuedChunkCount = 0
    private var orderSeq = 0
    private var advancing = false

    private var current: Int? {
        get {
            if case .speaking(let turnId) = activeTurn { return turnId }
            return nil
        }
        set {
            if let turnId = newValue {
                activeTurn = .speaking(turnId: turnId)
            } else {
                activeTurn = .idle
            }
        }
    }

    public init(callbacks: SpokenAudioTurnSequencerCallbacks) {
        self.callbacks = callbacks
    }

    public var speakingTurnId: Int? {
        if case .speaking(let turnId) = activeTurn { return turnId }
        return nil
    }
    public var hasQueuedAudio: Bool { !queued.isEmpty }

    public func pushAudio(turnId: Int, chunk: String) {
        if chunk.isEmpty { return }
        if current == nil && queued[turnId] == nil {
            current = turnId
        }
        if current == turnId {
            callbacks.emitAudio(turnId, chunk)
            return
        }
        if queued[turnId] == nil {
            orderSeq += 1
            queued[turnId] = QueuedSpokenTurn(order: orderSeq)
        }
        if queued[turnId]!.chunks.count < Self.maxQueuedChunksPerTurn {
            queued[turnId]!.chunks.append(chunk)
            queuedChunkCount += 1
        }
    }

    public func complete(turnId: Int, empty: Bool?) {
        if current == turnId {
            current = nil
            callbacks.emitComplete(turnId, empty)
            advance()
            return
        }
        if queued[turnId] != nil {
            queued[turnId]!.completion = .completed(empty: empty)
            return
        }
        callbacks.emitComplete(turnId, empty)
    }

    private func advance() {
        if advancing { return }
        advancing = true
        defer { advancing = false }
        while current == nil && !queued.isEmpty {
            var nextId: Int?
            var nextOrder = Int.max
            for (id, entry) in queued {
                if entry.order < nextOrder {
                    nextOrder = entry.order
                    nextId = id
                }
            }
            guard let nextId else { return }
            let entry = queued.removeValue(forKey: nextId)!
            queuedChunkCount = max(0, queuedChunkCount - entry.chunks.count)
            current = nextId
            for chunk in entry.chunks {
                if current != nextId { break }
                callbacks.emitAudio(nextId, chunk)
            }
            if case .completed(let empty) = entry.completion, current == nextId {
                current = nil
                callbacks.emitComplete(nextId, empty)
            }
        }
    }

    /// Cancels only `turnId`'s spoken audio: if it is currently speaking, clears the current
    /// slot and advances to the next queued turn; if it is queued, removes only that turn
    /// without disturbing `current` or other queued turns. Mirrors
    /// `SpokenAudioTurnSequencer.cancelTurn` in `backend/server/shared/utils/sonioxDuplexLogic.ts`.
    public func cancelTurn(turnId: Int) -> Bool {
        if current == turnId {
            current = nil
            advance()
            return true
        }
        if let entry = queued.removeValue(forKey: turnId) {
            queuedChunkCount = max(0, queuedChunkCount - entry.chunks.count)
            return true
        }
        return false
    }

    public func cancelAll() -> [Int] {
        var cancelled: [Int] = []
        if let current {
            cancelled.append(current)
            self.current = nil
        }
        let pendingQueued = queued.sorted { $0.value.order < $1.value.order }
        queued.removeAll()
        queuedChunkCount = 0
        for (id, entry) in pendingQueued {
            cancelled.append(id)
            if case .completed(let empty) = entry.completion {
                callbacks.emitComplete(id, empty)
            }
        }
        return cancelled
    }

    public func reset() {
        current = nil
        queued.removeAll()
        queuedChunkCount = 0
    }
}
