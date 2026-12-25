import Foundation

public struct LiveTurnInputMetadata: Sendable, Equatable {
    public var avgConfidence: Double?
    public var uncertainSpans: [UncertainSpan]?
    public var speakingRateWpm: Double?
    public var speakerId: String?
    public var speakerLabel: String?
    public var speakerColorIndex: Int?
    public var speakerVoiceStatus: GatheringSpeakerVoiceStatus?

    public init(
        avgConfidence: Double? = nil,
        uncertainSpans: [UncertainSpan]? = nil,
        speakingRateWpm: Double? = nil,
        speakerId: String? = nil,
        speakerLabel: String? = nil,
        speakerColorIndex: Int? = nil,
        speakerVoiceStatus: GatheringSpeakerVoiceStatus? = nil
    ) {
        self.avgConfidence = avgConfidence
        self.uncertainSpans = uncertainSpans
        self.speakingRateWpm = speakingRateWpm
        self.speakerId = speakerId
        self.speakerLabel = speakerLabel
        self.speakerColorIndex = speakerColorIndex
        self.speakerVoiceStatus = speakerVoiceStatus
    }
}

public struct LiveTurnSnapshot: Sendable, Equatable, Identifiable {
    private enum OutputState: Sendable, Equatable {
        case empty
        case committed(String)
        case volatileTail(String)
        case mixed(committed: String, volatileTail: String)

        init(committed: String, volatileTail: String) {
            switch (committed.isEmpty, volatileTail.isEmpty) {
            case (true, true):
                self = .empty
            case (true, false):
                self = .volatileTail(volatileTail)
            case (false, true):
                self = .committed(committed)
            case (false, false):
                self = .mixed(committed: committed, volatileTail: volatileTail)
            }
        }

        var committedText: String {
            switch self {
            case .empty, .volatileTail:
                return ""
            case .committed(let committed):
                return committed
            case .mixed(let committed, _):
                return committed
            }
        }

        var volatileTailText: String {
            switch self {
            case .empty, .committed:
                return ""
            case .volatileTail(let tail):
                return tail
            case .mixed(_, let tail):
                return tail
            }
        }
    }

    public var id: Int { turnId }
    public let turnId: Int
    public var input: String
    public var provisionalInput: String?
    private var outputState: OutputState
    /// Immutable prefix locked from finalized (`is_final: true`) tokens.
    public var committedText: String {
        get { outputState.committedText }
        set {
            outputState = OutputState(
                committed: newValue,
                volatileTail: outputState.volatileTailText
            )
        }
    }
    /// Speculative non-final suffix rendered muted and debounced by the UI.
    public var volatileTailText: String {
        get { outputState.volatileTailText }
        set {
            outputState = OutputState(
                committed: outputState.committedText,
                volatileTail: newValue
            )
        }
    }
    /// Backwards-compatible combined output (committed + speculative tail).
    public var output: String {
        get { outputState.committedText + outputState.volatileTailText }
        set {
            outputState = OutputState(committed: newValue, volatileTail: "")
        }
    }
    public var turnSeq: Int?
    public var segmentId: String?
    public var sourceLang: LanguageCode?
    public var targetLang: LanguageCode?
    public var avgConfidence: Double?
    public var uncertainSpans: [UncertainSpan]?
    public var speakingRateWpm: Double?
    public var speakerId: String?
    public var speakerLabel: String?
    public var speakerColorIndex: Int?
    public var speakerVoiceStatus: GatheringSpeakerVoiceStatus?
    public var updatedAtMs: Double

    public init(
        turnId: Int,
        input: String = "",
        provisionalInput: String? = nil,
        output: String = "",
        sourceLang: LanguageCode? = nil,
        targetLang: LanguageCode? = nil,
        avgConfidence: Double? = nil,
        uncertainSpans: [UncertainSpan]? = nil,
        speakingRateWpm: Double? = nil,
        speakerId: String? = nil,
        speakerLabel: String? = nil,
        speakerColorIndex: Int? = nil,
        speakerVoiceStatus: GatheringSpeakerVoiceStatus? = nil,
        updatedAtMs: Double = Date().timeIntervalSince1970 * 1000,
        turnSeq: Int? = nil,
        segmentId: String? = nil
    ) {
        self.turnId = turnId
        self.input = input
        self.provisionalInput = provisionalInput
        self.outputState = OutputState(committed: output, volatileTail: "")
        self.turnSeq = turnSeq
        self.segmentId = segmentId
        self.sourceLang = sourceLang
        self.targetLang = targetLang
        self.avgConfidence = avgConfidence
        self.uncertainSpans = uncertainSpans
        self.speakingRateWpm = speakingRateWpm
        self.speakerId = speakerId
        self.speakerLabel = speakerLabel
        self.speakerColorIndex = speakerColorIndex
        self.speakerVoiceStatus = speakerVoiceStatus
        self.updatedAtMs = updatedAtMs
    }
}

fileprivate extension LiveTurnSnapshot {
    var hasTrimmedInput: Bool {
        !input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var hasTrimmedProvisionalInput: Bool {
        !(provisionalInput ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var hasTrimmedOutput: Bool {
        !output.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var isActive: Bool {
        hasTrimmedInput || hasTrimmedProvisionalInput || hasTrimmedOutput
    }

    var hasPendingInputOnly: Bool {
        (hasTrimmedInput || hasTrimmedProvisionalInput) && !hasTrimmedOutput
    }
}

/// Turn-keyed live transcript buffer matching `src/utils/liveTurnBuffer.ts`.
public final class LiveTurnBuffer: Sendable {
    private static let maxBufferedTurns = 8

    private struct State: Sendable {
        var order: [Int] = []
        var turns: [Int: LiveTurnSnapshot] = [:]
    }

    private let lock = KhuuStateLock(initialState: State())

    public init() {}

    /// Removes the turn from the dictionary and returns the owned value so callers can
    /// mutate its Strings in place before reinserting. Leaving a copy in the dictionary
    /// during mutation forces Swift String COW to copy the entire growing text per token.
    private static func getOrCreate(in state: inout State, turnId: Int, nowMs: Double) -> LiveTurnSnapshot {
        if var existing = state.turns.removeValue(forKey: turnId) {
            existing.updatedAtMs = nowMs
            return existing
        }
        let created = LiveTurnSnapshot(turnId: turnId, updatedAtMs: nowMs)
        state.order.append(turnId)
        while state.order.count > Self.maxBufferedTurns {
            let oldest = state.order.removeFirst()
            state.turns.removeValue(forKey: oldest)
        }
        return created
    }

    private static func applyLanguages(
        _ sourceLang: LanguageCode?,
        _ targetLang: LanguageCode?,
        to entry: inout LiveTurnSnapshot
    ) {
        if let sourceLang, let targetLang {
            entry.sourceLang = sourceLang
            entry.targetLang = targetLang
        }
    }

    @discardableResult
    private static func removeTurnAndOrder(_ turnId: Int, in state: inout State) -> LiveTurnSnapshot? {
        let removed = state.turns.removeValue(forKey: turnId)
        state.order.removeAll { $0 == turnId }
        return removed
    }

    @discardableResult
    public func appendInput(
        text: String,
        turnId: Int = 0,
        nowMs: Double = Date().timeIntervalSince1970 * 1000,
        sourceLang: LanguageCode? = nil,
        targetLang: LanguageCode? = nil
    ) -> LiveTurnSnapshot {
        lock.withLock { state in
            var entry = Self.getOrCreate(in: &state, turnId: turnId, nowMs: nowMs)
            if !text.isEmpty {
                entry.input += text
                entry.provisionalInput = nil
            }
            Self.applyLanguages(sourceLang, targetLang, to: &entry)
            state.turns[turnId] = entry
            return entry
        }
    }

    @discardableResult
    public func setProvisionalInput(
        turnId: Int = 0,
        text: String,
        sourceLang: LanguageCode? = nil,
        targetLang: LanguageCode? = nil,
        nowMs: Double = Date().timeIntervalSince1970 * 1000
    ) -> LiveTurnSnapshot {
        lock.withLock { state in
            var entry = Self.getOrCreate(in: &state, turnId: turnId, nowMs: nowMs)
            entry.provisionalInput = text.isEmpty ? nil : text
            Self.applyLanguages(sourceLang, targetLang, to: &entry)
            state.turns[turnId] = entry
            return entry
        }
    }

    @discardableResult
    public func setInputMetadata(
        turnId: Int = 0,
        meta: LiveTurnInputMetadata,
        nowMs: Double = Date().timeIntervalSince1970 * 1000
    ) -> LiveTurnSnapshot {
        lock.withLock { state in
            var entry = Self.getOrCreate(in: &state, turnId: turnId, nowMs: nowMs)
            if let c = meta.avgConfidence, c.isFinite { entry.avgConfidence = c }
            if let spans = meta.uncertainSpans { entry.uncertainSpans = spans.isEmpty ? nil : spans }
            if let wpm = meta.speakingRateWpm, wpm.isFinite { entry.speakingRateWpm = wpm }
            if let sid = meta.speakerId?.trimmingCharacters(in: .whitespacesAndNewlines), !sid.isEmpty {
                let existingSpeakerId = entry.speakerId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                if !existingSpeakerId.isEmpty && existingSpeakerId != sid {
                    entry.speakerLabel = nil
                    entry.speakerColorIndex = nil
                    entry.speakerVoiceStatus = nil
                }
                entry.speakerId = sid
            }
            if let label = meta.speakerLabel?.trimmingCharacters(in: .whitespacesAndNewlines), !label.isEmpty {
                entry.speakerLabel = label
            }
            if let color = meta.speakerColorIndex, color >= 0 { entry.speakerColorIndex = color }
            if let status = meta.speakerVoiceStatus { entry.speakerVoiceStatus = status }
            state.turns[turnId] = entry
            return entry
        }
    }

    @discardableResult
    public func appendOutput(
        text: String,
        turnId: Int = 0,
        nowMs: Double = Date().timeIntervalSince1970 * 1000,
        sourceLang: LanguageCode? = nil,
        targetLang: LanguageCode? = nil,
        isFinal: Bool = true
    ) -> LiveTurnSnapshot {
        lock.withLock { state in
            var entry = Self.getOrCreate(in: &state, turnId: turnId, nowMs: nowMs)
            if isFinal {
                // Lock finalized tokens permanently into the committed prefix; commit any
                // in-flight speculative tail before appending so mixed isFinal deltas never
                // drop already-rendered text.
                entry.committedText += entry.volatileTailText + text
                entry.volatileTailText = ""
            } else {
                entry.volatileTailText += text
            }
            Self.applyLanguages(sourceLang, targetLang, to: &entry)
            state.turns[turnId] = entry
            return entry
        }
    }

    /// Atomically replaces a turn's buffered output with authoritative finalized text
    /// (e.g. backend gemini polish replacing raw STT `directText` with spoken text).
    @discardableResult
    public func replaceOutput(
        text: String,
        turnId: Int = 0,
        nowMs: Double = Date().timeIntervalSince1970 * 1000,
        sourceLang: LanguageCode? = nil,
        targetLang: LanguageCode? = nil
    ) -> LiveTurnSnapshot {
        lock.withLock { state in
            var entry = Self.getOrCreate(in: &state, turnId: turnId, nowMs: nowMs)
            entry.committedText = text
            entry.volatileTailText = ""
            Self.applyLanguages(sourceLang, targetLang, to: &entry)
            state.turns[turnId] = entry
            return entry
        }
    }

    @discardableResult
    public func commitVolatileOutput(turnId: Int = 0, nowMs: Double = Date().timeIntervalSince1970 * 1000) -> LiveTurnSnapshot? {
        lock.withLock { state in
            guard var entry = state.turns.removeValue(forKey: turnId) else { return nil }
            entry.committedText += entry.volatileTailText
            entry.volatileTailText = ""
            entry.updatedAtMs = nowMs
            state.turns[turnId] = entry
            return entry
        }
    }

    @discardableResult
    public func setTurnIdentity(turnId: Int, turnSeq: Int?, segmentId: String?) -> LiveTurnSnapshot? {
        lock.withLock { state in
            guard var entry = state.turns.removeValue(forKey: turnId) else { return nil }
            if let turnSeq { entry.turnSeq = turnSeq }
            if let segmentId { entry.segmentId = segmentId }
            state.turns[turnId] = entry
            return entry
        }
    }

    /// Refreshes `updatedAtMs` for an in-flight turn. Legacy `turnProgress` frames can
    /// omit `turnId` (coerced to 0); when turn 0 itself is absent, `touchTurn(0)` refreshes
    /// every buffered turn. Explicit turn IDs only touch that turn.
    public func touchTurn(_ turnId: Int = 0, nowMs: Double = Date().timeIntervalSince1970 * 1000) {
        lock.withLock { state in
            if var entry = state.turns.removeValue(forKey: turnId) {
                entry.updatedAtMs = nowMs
                state.turns[turnId] = entry
            } else if turnId == 0 {
                for key in state.order {
                    if var entry = state.turns.removeValue(forKey: key) {
                        entry.updatedAtMs = nowMs
                        state.turns[key] = entry
                    }
                }
            }
        }
    }

    public func getTurn(_ turnId: Int = 0) -> LiveTurnSnapshot? {
        lock.withLock { $0.turns[turnId] }
    }

    public var hasAnyContent: Bool {
        lock.withLock { state in
            for key in state.order {
                guard let entry = state.turns[key] else { continue }
                if entry.isActive {
                    return true
                }
            }
            return false
        }
    }

    public func hasPendingInputOnly(_ turnId: Int? = nil) -> Bool {
        lock.withLock { state in
            if let turnId {
                guard let entry = state.turns[turnId] else { return false }
                return entry.hasPendingInputOnly
            }
            for key in state.order {
                guard let entry = state.turns[key] else { continue }
                if entry.hasPendingInputOnly {
                    return true
                }
            }
            return false
        }
    }

    public var hasAnyOutput: Bool {
        lock.withLock { state in
            for key in state.order {
                guard let entry = state.turns[key] else { continue }
                if entry.hasTrimmedOutput {
                    return true
                }
            }
            return false
        }
    }

    public func discardTurn(_ turnId: Int = 0) {
        lock.withLock { state in
            Self.removeTurnAndOrder(turnId, in: &state)
        }
    }

    public func expireStaleInputOnly(_ turnId: Int) -> Bool {
        lock.withLock { state in
            guard let entry = state.turns[turnId],
                  !entry.hasTrimmedOutput else {
                return false
            }
            Self.removeTurnAndOrder(turnId, in: &state)
            return true
        }
    }

    public func completeTurn(_ turnId: Int = 0) -> LiveTurnSnapshot {
        lock.withLock { state in
            guard let entry = Self.removeTurnAndOrder(turnId, in: &state) else {
                return LiveTurnSnapshot(turnId: turnId)
            }
            return entry
        }
    }

    /// Combines finalized input with any non-final provisional tail so draining/merging
    /// never silently drops spoken text that only arrived as provisional. Returns the
    /// combined text, the raw string its uncertain spans were measured against, and the
    /// trimmed base text used to clamp span offsets.
    private static func combinedInput(
        _ turn: LiveTurnSnapshot
    ) -> (text: String, spanBase: String, trimmedBase: String) {
        let rawInput = turn.input
        let trimmedInput = rawInput.trimmingCharacters(in: .whitespacesAndNewlines)
        let rawProvisional = turn.provisionalInput ?? ""
        let trimmedProvisional = rawProvisional.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmedInput.isEmpty {
            if trimmedProvisional.isEmpty { return ("", rawInput, "") }
            return (trimmedProvisional, rawProvisional, trimmedProvisional)
        }
        if trimmedProvisional.isEmpty { return (trimmedInput, rawInput, trimmedInput) }
        let separator = UncertainTextSegmenter.joinCommittedAndProvisional(
            committed: trimmedInput,
            provisional: trimmedProvisional
        ).separator
        return (trimmedInput + separator + trimmedProvisional, rawInput, trimmedInput)
    }

    /// Clamps uncertain spans to the trimmed input while preserving raw offsets relative
    /// to `spanBase`. Clamping to `rawLimit` before subtracting `leadingTrimUtf16` avoids
    /// shrinking spans that end in leading whitespace and prevents overflow for
    /// `Int.min`/`Int.max` span bounds.
    private static func adjustedUncertainSpans(
        _ spans: [UncertainSpan],
        spanBase: String,
        trimmedBase: String,
        offset: Int = 0
    ) -> [UncertainSpan] {
        let leadingTrimUtf16: Int
        if !trimmedBase.isEmpty, let firstNonWs = spanBase.range(of: trimmedBase) {
            leadingTrimUtf16 = spanBase.utf16.distance(from: spanBase.startIndex, to: firstNonWs.lowerBound)
        } else {
            leadingTrimUtf16 = 0
        }
        let spanLimit = trimmedBase.utf16.count
        let rawLimit = spanLimit + leadingTrimUtf16
        return spans.map { span in
            let clampedStart = max(0, min(rawLimit, span.start))
            let clampedEnd = max(clampedStart, max(0, min(rawLimit, span.end)))
            let adjustedStart = max(0, min(spanLimit, clampedStart - leadingTrimUtf16))
            let adjustedEnd = max(adjustedStart, min(spanLimit, clampedEnd - leadingTrimUtf16))
            return UncertainSpan(
                start: offset + adjustedStart,
                end: offset + adjustedEnd,
                text: span.text,
                confidence: span.confidence,
                isEntityOrNumber: span.isEntityOrNumber
            )
        }
    }

    private static func finalizeSingleTurn(
        _ only: LiveTurnSnapshot,
        combinedOutput: String
    ) -> LiveTurnSnapshot {
        var only = only
        let combined = combinedInput(only)
        only.input = combined.text
        only.provisionalInput = nil
        only.output = combinedOutput
        if let spans = only.uncertainSpans, !spans.isEmpty {
            only.uncertainSpans = adjustedUncertainSpans(
                spans,
                spanBase: combined.spanBase,
                trimmedBase: combined.trimmedBase
            )
        }
        if only.sourceLang == nil || only.targetLang == nil {
            only.sourceLang = nil
            only.targetLang = nil
        }
        return only
    }

    private static func mergeDrainedTurns(
        _ drained: [LiveTurnSnapshot],
        turnId: Int?,
        combinedOutput: String
    ) -> LiveTurnSnapshot {
        var mergedSpans: [UncertainSpan] = []
        var utf16Cursor = 0
        var inputParts: [String] = []
        for turn in drained {
            let combined = combinedInput(turn)
            let combinedText = combined.text
            guard !combinedText.isEmpty else { continue }
            if !inputParts.isEmpty { utf16Cursor += 1 }
            let segmentStart = utf16Cursor
            let segmentLen = combinedText.utf16.count
            inputParts.append(combinedText)
            if let spans = turn.uncertainSpans, !spans.isEmpty {
                mergedSpans.append(
                    contentsOf: adjustedUncertainSpans(
                        spans,
                        spanBase: combined.spanBase,
                        trimmedBase: combined.trimmedBase,
                        offset: segmentStart
                    )
                )
            }
            utf16Cursor += segmentLen
        }
        let combinedInput = inputParts.joined(separator: " ")

        let confidences = drained.compactMap(\.avgConfidence).filter(\.isFinite)
        let avgConfidence = confidences.isEmpty ? nil : (confidences.reduce(0, +) / Double(confidences.count))
        let speakingRateWpm = drained.last(where: { $0.speakingRateWpm != nil })?.speakingRateWpm
        // Keep speaker metadata as one coherent tuple from the newest turn that
        // carries speaker info instead of mixing id/label/color/status across turns.
        let speakerTurn = drained.last { turn in
            turn.speakerId != nil ||
                turn.speakerLabel != nil ||
                turn.speakerColorIndex != nil ||
                turn.speakerVoiceStatus != nil
        }
        let updatedAtMs = drained.map(\.updatedAtMs).max() ?? KhuuTiming.wallClockNowMs

        return LiveTurnSnapshot(
            turnId: turnId ?? drained.last?.turnId ?? 0,
            input: combinedInput,
            provisionalInput: nil,
            output: combinedOutput,
            sourceLang: nil,
            targetLang: nil,
            avgConfidence: avgConfidence,
            uncertainSpans: mergedSpans.isEmpty ? nil : mergedSpans,
            speakingRateWpm: speakingRateWpm,
            speakerId: speakerTurn?.speakerId,
            speakerLabel: speakerTurn?.speakerLabel,
            speakerColorIndex: speakerTurn?.speakerColorIndex,
            speakerVoiceStatus: speakerTurn?.speakerVoiceStatus,
            updatedAtMs: updatedAtMs
        )
    }

    public func completeTurnOrDrain(turnId: Int?, drainWhenMissing: Bool = false) -> LiveTurnSnapshot {
        lock.withLock { state in
            if let turnId {
                if let existing = Self.removeTurnAndOrder(turnId, in: &state) {
                    return existing
                }
                if !drainWhenMissing {
                    return LiveTurnSnapshot(turnId: turnId)
                }
            }

            let drained = state.order.compactMap { state.turns[$0] }

            if drained.count > 1 {
                let distinctSpeakerIds = Set(
                    drained
                        .compactMap { $0.speakerId?.trimmingCharacters(in: .whitespacesAndNewlines) }
                        .filter { !$0.isEmpty }
                )
                if distinctSpeakerIds.count > 1 {
                    guard let oldestId = state.order.first,
                          let oldest = Self.removeTurnAndOrder(oldestId, in: &state) else {
                        return LiveTurnSnapshot(turnId: turnId ?? 0)
                    }
                    let oldestOutput = oldest.output.trimmingCharacters(in: .whitespacesAndNewlines)
                    return Self.finalizeSingleTurn(oldest, combinedOutput: oldestOutput)
                }
            }

            state.order.removeAll()
            state.turns.removeAll()

            if drained.isEmpty {
                return LiveTurnSnapshot(turnId: turnId ?? 0)
            }

            let combinedOutput = drained
                .map { $0.output.trimmingCharacters(in: .whitespacesAndNewlines) }
                .filter { !$0.isEmpty }
                .joined(separator: " ")

            if drained.count == 1 {
                return Self.finalizeSingleTurn(drained[0], combinedOutput: combinedOutput)
            }

            return Self.mergeDrainedTurns(
                drained,
                turnId: turnId,
                combinedOutput: combinedOutput
            )
        }
    }

    public func pruneStaleTurnIds(nowMs: Double = Date().timeIntervalSince1970 * 1000, maxAgeMs: Double = 25_000) -> [Int] {
        lock.withLock { state in
            var pruned: [Int] = []
            let orphanedOutputMaxAgeMs = max(maxAgeMs * 4, 120_000)
            for key in state.order {
                guard let entry = state.turns[key] else { continue }
                let ageMs = nowMs - entry.updatedAtMs
                let hasOutput = !entry.output.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                if !hasOutput {
                    if ageMs >= maxAgeMs {
                        state.turns.removeValue(forKey: key)
                        pruned.append(key)
                    }
                } else if ageMs >= orphanedOutputMaxAgeMs {
                    // Stuck orphaned output turns (e.g. dropped turnComplete) must never
                    // wedge the live preview forever once they are far past stale age.
                    state.turns.removeValue(forKey: key)
                    pruned.append(key)
                }
            }
            if !pruned.isEmpty {
                let set = Set(pruned)
                state.order.removeAll { set.contains($0) }
            }
            return pruned
        }
    }

    public func pruneStaleTurns(nowMs: Double = Date().timeIntervalSince1970 * 1000, maxAgeMs: Double = 25_000) -> Int {
        pruneStaleTurnIds(nowMs: nowMs, maxAgeMs: maxAgeMs).count
    }

    public func interruptTurn(_ turnId: Int?, clearInput: Bool = false) {
        lock.withLock { state in
            let targetId: Int?
            if let turnId {
                targetId = turnId
            } else {
                targetId = state.order.last { id in
                    state.turns[id]?.output
                        .trimmingCharacters(in: .whitespacesAndNewlines)
                        .isEmpty == false
                } ?? state.order.last
            }
            guard let targetId, var entry = state.turns[targetId] else { return }
            entry.output = ""
            if clearInput {
                entry.input = ""
                entry.provisionalInput = nil
            }
            if !entry.isActive {
                Self.removeTurnAndOrder(targetId, in: &state)
            } else {
                state.turns[targetId] = entry
            }
        }
    }

    public func getPreview() -> LiveTurnSnapshot? {
        lock.withLock { state in
            for key in state.order {
                if let entry = state.turns[key], entry.hasTrimmedOutput {
                    return entry
                }
            }
            var latestWithInput: LiveTurnSnapshot?
            for key in state.order {
                if let entry = state.turns[key],
                   entry.hasTrimmedInput || entry.hasTrimmedProvisionalInput {
                    latestWithInput = entry
                }
            }
            return latestWithInput
        }
    }

    public func getActiveTurns() -> [LiveTurnSnapshot] {
        lock.withLock { state in
            var out: [LiveTurnSnapshot] = []
            for key in state.order {
                guard let entry = state.turns[key] else { continue }
                if entry.isActive {
                    out.append(entry)
                }
            }
            return out
        }
    }

    public func drainAll() -> [LiveTurnSnapshot] {
        lock.withLock { state in
            let items = state.order.compactMap { state.turns[$0] }
            state.order.removeAll()
            state.turns.removeAll()
            return items
        }
    }

    public func clear() {
        lock.withLock { state in
            state.order.removeAll()
            state.turns.removeAll()
        }
    }
}

/// Fixed-window circular pre-roll buffer retaining `maxDurationMs` (default 250ms)
/// of Float32 mono audio so speech onset never clips soft initial consonants/tones.
public struct AudioPreRollRingBuffer: Sendable, Equatable {
    public let sampleRate: Double
    public let maxDurationMs: Double
    private var samples: [Float] = []

    public init(sampleRate: Double = 16_000, maxDurationMs: Double = 250) {
        self.sampleRate = max(1, sampleRate)
        self.maxDurationMs = max(0, maxDurationMs)
    }

    public var capacitySamples: Int {
        Int(round((sampleRate * maxDurationMs) / 1000.0))
    }

    public mutating func append(_ chunk: [Float]) {
        guard !chunk.isEmpty else { return }
        let capacity = capacitySamples
        guard capacity > 0 else { return }
        samples.append(contentsOf: chunk)
        let overflow = samples.count - capacity
        if overflow > 0 {
            samples.removeFirst(overflow)
        }
    }

    public func snapshot() -> [Float] {
        samples
    }

    public var count: Int { samples.count }

    public mutating func clear() {
        samples.removeAll(keepingCapacity: true)
    }
}
