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
    public var id: Int { turnId }
    public let turnId: Int
    public var input: String
    public var provisionalInput: String?
    /// Immutable prefix locked from finalized (`is_final: true`) tokens.
    public var committedText: String
    /// Speculative non-final suffix rendered muted and debounced by the UI.
    public var volatileTailText: String
    /// Backwards-compatible combined output (committed + speculative tail).
    public var output: String {
        get { committedText + volatileTailText }
        set {
            committedText = newValue
            volatileTailText = ""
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
        self.committedText = output
        self.volatileTailText = ""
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
            let combinedInput = drained
                .map { trimmed($0.input) }
                .filter { !$0.isEmpty }
                .joined(separator: " ")
            let combinedOutput = drained
                .map { trimmed($0.output) }
                .filter { !$0.isEmpty }
                .joined(separator: " ")

            if drained.count == 1 {
                var only = drained[0]
                only.input = combinedInput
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
                guard !trimmedInput.isEmpty else { continue }
                let leadingTrimUtf16: Int
                if let firstNonWs = rawInput.range(of: trimmedInput) {
                    leadingTrimUtf16 = rawInput.utf16.distance(from: rawInput.startIndex, to: firstNonWs.lowerBound)
                } else {
                    leadingTrimUtf16 = 0
                }
                if !inputParts.isEmpty { utf16Cursor += 1 }
                let segmentStart = utf16Cursor
                let segmentLen = trimmedInput.utf16.count
                inputParts.append(trimmedInput)
                if let spans = turn.uncertainSpans {
                    for span in spans {
                        let clampedSpanStart = max(0, min(segmentLen, span.start))
                        let clampedSpanEnd = max(clampedSpanStart, min(segmentLen, span.end))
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

            let confidences = drained.compactMap(\.avgConfidence).filter(\.isFinite)
            let avgConfidence = confidences.isEmpty ? nil : (confidences.reduce(0, +) / Double(confidences.count))
            let speakingRateWpm = drained.last(where: { $0.speakingRateWpm != nil })?.speakingRateWpm
            let speakerTurn = drained.last(where: { $0.speakerId != nil || $0.speakerLabel != nil })
            let updatedAtMs = drained.map(\.updatedAtMs).max() ?? Date().timeIntervalSince1970 * 1000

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
                speakerId: speakerTurn?.speakerId ?? drained.last(where: { $0.speakerId != nil })?.speakerId,
                speakerLabel: speakerTurn?.speakerLabel ?? drained.last(where: { $0.speakerLabel != nil })?.speakerLabel,
                speakerColorIndex: speakerTurn?.speakerColorIndex ?? drained.last(where: { $0.speakerColorIndex != nil })?.speakerColorIndex,
                speakerVoiceStatus: speakerTurn?.speakerVoiceStatus ?? drained.last(where: { $0.speakerVoiceStatus != nil })?.speakerVoiceStatus,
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
