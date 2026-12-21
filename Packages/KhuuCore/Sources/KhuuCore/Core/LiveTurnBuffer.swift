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
            if let sourceLang, let targetLang {
                entry.sourceLang = sourceLang
                entry.targetLang = targetLang
            }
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
            if let sourceLang, let targetLang {
                entry.sourceLang = sourceLang
                entry.targetLang = targetLang
            }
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
            if let sourceLang, let targetLang {
                entry.sourceLang = sourceLang
                entry.targetLang = targetLang
            }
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
            if let sourceLang, let targetLang {
                entry.sourceLang = sourceLang
                entry.targetLang = targetLang
            }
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
                if !entry.input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
                    !(entry.provisionalInput ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
                    !entry.output.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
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
                return (!entry.input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
                        !(entry.provisionalInput ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty) &&
                    entry.output.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            }
            for key in state.order {
                guard let entry = state.turns[key] else { continue }
                if (!entry.input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
                    !(entry.provisionalInput ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty),
                   entry.output.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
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
                if !entry.output.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    return true
                }
            }
            return false
        }
    }

    public func discardTurn(_ turnId: Int = 0) {
        lock.withLock { state in
            state.turns.removeValue(forKey: turnId)
            state.order.removeAll { $0 == turnId }
        }
    }

    public func expireStaleInputOnly(_ turnId: Int) -> Bool {
        lock.withLock { state in
            guard let entry = state.turns[turnId],
                  entry.output.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                return false
            }
            state.turns.removeValue(forKey: turnId)
            state.order.removeAll { $0 == turnId }
            return true
        }
    }

    public func completeTurn(_ turnId: Int = 0) -> LiveTurnSnapshot {
        lock.withLock { state in
            guard let entry = state.turns.removeValue(forKey: turnId) else {
                return LiveTurnSnapshot(turnId: turnId)
            }
            state.order.removeAll { $0 == turnId }
            return entry
        }
    }

    /// Combines finalized input with any non-final provisional tail so draining/merging
    /// never silently drops spoken text that only arrived as provisional. Returns the
    /// combined text and the raw string its uncertain spans were measured against.
    private static func combinedInputText(_ turn: LiveTurnSnapshot) -> (text: String, spanBase: String?) {
        let rawInput = turn.input
        let trimmedInput = rawInput.trimmingCharacters(in: .whitespacesAndNewlines)
        let rawProvisional = turn.provisionalInput ?? ""
        let trimmedProvisional = rawProvisional.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmedInput.isEmpty {
            if trimmedProvisional.isEmpty { return ("", nil) }
            return (trimmedProvisional, rawProvisional)
        }
        if trimmedProvisional.isEmpty { return (trimmedInput, rawInput) }
        let separator = UncertainTextSegmenter.joinCommittedAndProvisional(
            committed: trimmedInput,
            provisional: trimmedProvisional
        ).separator
        return (trimmedInput + separator + trimmedProvisional, rawInput)
    }

    public func completeTurnOrDrain(turnId: Int?, drainWhenMissing: Bool = false) -> LiveTurnSnapshot {
        lock.withLock { state in
            if let turnId {
                if let existing = state.turns.removeValue(forKey: turnId) {
                    state.order.removeAll { $0 == turnId }
                    return existing
                }
                if !drainWhenMissing {
                    return LiveTurnSnapshot(turnId: turnId)
                }
            }

            let drained = state.order.compactMap { state.turns[$0] }
            state.order.removeAll()
            state.turns.removeAll()

            if drained.isEmpty {
                return LiveTurnSnapshot(turnId: turnId ?? 0)
            }

            func trimmed(_ text: String) -> String {
                text.trimmingCharacters(in: .whitespacesAndNewlines)
            }
            let combinedOutput = drained
                .map { trimmed($0.output) }
                .filter { !$0.isEmpty }
                .joined(separator: " ")

            if drained.count == 1 {
                var only = drained[0]
                let combined = Self.combinedInputText(only)
                only.input = combined.text
                only.provisionalInput = nil
                only.output = combinedOutput
                if only.sourceLang == nil || only.targetLang == nil {
                    only.sourceLang = nil
                    only.targetLang = nil
                }
                return only
            }

            var mergedSpans: [UncertainSpan] = []
            var utf16Cursor = 0
            var inputParts: [String] = []
            for turn in drained {
                let rawInput = turn.input
                let trimmedInput = trimmed(rawInput)
                let rawProvisional = turn.provisionalInput ?? ""
                let trimmedProvisional = trimmed(rawProvisional)
                let combinedText: String
                let spanBase: String
                let trimmedBase: String
                if trimmedInput.isEmpty {
                    guard !trimmedProvisional.isEmpty else { continue }
                    combinedText = trimmedProvisional
                    spanBase = rawProvisional
                    trimmedBase = trimmedProvisional
                } else if trimmedProvisional.isEmpty {
                    combinedText = trimmedInput
                    spanBase = rawInput
                    trimmedBase = trimmedInput
                } else {
                    let separator = UncertainTextSegmenter.joinCommittedAndProvisional(
                        committed: trimmedInput,
                        provisional: trimmedProvisional
                    ).separator
                    combinedText = trimmedInput + separator + trimmedProvisional
                    spanBase = rawInput
                    trimmedBase = trimmedInput
                }
                let leadingTrimUtf16: Int
                if !trimmedBase.isEmpty, let firstNonWs = spanBase.range(of: trimmedBase) {
                    leadingTrimUtf16 = spanBase.utf16.distance(from: spanBase.startIndex, to: firstNonWs.lowerBound)
                } else {
                    leadingTrimUtf16 = 0
                }
                if !inputParts.isEmpty { utf16Cursor += 1 }
                let segmentStart = utf16Cursor
                let segmentLen = combinedText.utf16.count
                let spanLimit = trimmedBase.utf16.count
                inputParts.append(combinedText)
                if let spans = turn.uncertainSpans {
                    for span in spans {
                        let clampedSpanStart = max(0, min(spanLimit, span.start))
                        let clampedSpanEnd = max(clampedSpanStart, min(spanLimit, span.end))
                        let adjustedStart = max(0, clampedSpanStart - leadingTrimUtf16)
                        let adjustedEnd = max(adjustedStart, clampedSpanEnd - leadingTrimUtf16)
                        mergedSpans.append(
                            UncertainSpan(
                                start: segmentStart + adjustedStart,
                                end: segmentStart + adjustedEnd,
                                text: span.text,
                                confidence: span.confidence,
                                isEntityOrNumber: span.isEntityOrNumber
                            )
                        )
                    }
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
    }

    public func pruneStaleTurnIds(nowMs: Double = Date().timeIntervalSince1970 * 1000, maxAgeMs: Double = 25_000) -> [Int] {
        lock.withLock { state in
            var pruned: [Int] = []
            for key in state.order {
                guard let entry = state.turns[key] else { continue }
                if entry.output.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                   (nowMs - entry.updatedAtMs) >= maxAgeMs {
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
            let targetId = turnId ?? state.order.first
            guard let targetId, var entry = state.turns[targetId] else { return }
            entry.output = ""
            if clearInput {
                entry.input = ""
                entry.provisionalInput = nil
            }
            if entry.input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
                (entry.provisionalInput ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
                entry.output.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                state.turns.removeValue(forKey: targetId)
                state.order.removeAll { $0 == targetId }
            } else {
                state.turns[targetId] = entry
            }
        }
    }

    public func getPreview() -> LiveTurnSnapshot? {
        lock.withLock { state in
            for key in state.order {
                if let entry = state.turns[key], !entry.output.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    return entry
                }
            }
            var latestWithInput: LiveTurnSnapshot?
            for key in state.order {
                if let entry = state.turns[key],
                   !entry.input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
                   !(entry.provisionalInput ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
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
                if !entry.input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
                    !(entry.provisionalInput ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
                    !entry.output.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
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
        guard !chunk.isEmpty, capacitySamples > 0 else { return }
        samples.append(contentsOf: chunk)
        let overflow = samples.count - capacitySamples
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
