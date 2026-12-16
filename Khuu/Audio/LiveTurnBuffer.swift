import Foundation
import os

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
    public var output: String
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
        updatedAtMs: Double = Date().timeIntervalSince1970 * 1000
    ) {
        self.turnId = turnId
        self.input = input
        self.provisionalInput = provisionalInput
        self.output = output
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

    private let lock = OSAllocatedUnfairLock(initialState: State())

    public init() {}

    private static func getOrCreate(in state: inout State, turnId: Int, nowMs: Double) -> LiveTurnSnapshot {
        if var existing = state.turns[turnId] {
            existing.updatedAtMs = nowMs
            state.turns[turnId] = existing
            return existing
        }
        let created = LiveTurnSnapshot(turnId: turnId, updatedAtMs: nowMs)
        state.order.append(turnId)
        state.turns[turnId] = created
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
        targetLang: LanguageCode? = nil
    ) -> LiveTurnSnapshot {
        lock.withLock { state in
            var entry = Self.getOrCreate(in: &state, turnId: turnId, nowMs: nowMs)
            entry.output += text
            if let sourceLang, let targetLang {
                entry.sourceLang = sourceLang
                entry.targetLang = targetLang
            }
            state.turns[turnId] = entry
            return entry
        }
    }

    public func touchTurn(_ turnId: Int = 0, nowMs: Double = Date().timeIntervalSince1970 * 1000) {
        lock.withLock { state in
            if var entry = state.turns[turnId] {
                entry.updatedAtMs = nowMs
                state.turns[turnId] = entry
            } else if turnId == 0 {
                for key in state.order {
                    if var entry = state.turns[key] {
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
                    var finalized = existing
                    if finalized.input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                       let prov = finalized.provisionalInput?.trimmingCharacters(in: .whitespacesAndNewlines),
                       !prov.isEmpty {
                        finalized.input = prov
                    }
                    return finalized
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
            if drained.count == 1, var only = drained.first {
                if only.input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                   let prov = only.provisionalInput?.trimmingCharacters(in: .whitespacesAndNewlines),
                   !prov.isEmpty {
                    only.input = prov
                }
                return only
            }

            var inputParts: [String] = []
            var mergedSpans: [UncertainSpan] = []
            var utf16Cursor = 0

            for turn in drained {
                let rawInput = turn.input
                let trimmedInput = rawInput.trimmingCharacters(in: .whitespacesAndNewlines)
                let usedInput: String
                let leadingTrimUtf16: Int

                if !trimmedInput.isEmpty {
                    usedInput = trimmedInput
                    if let firstNonWs = rawInput.range(of: trimmedInput) {
                        leadingTrimUtf16 = rawInput.utf16.distance(from: rawInput.startIndex, to: firstNonWs.lowerBound)
                    } else {
                        leadingTrimUtf16 = 0
                    }
                } else {
                    let trimmedProv = (turn.provisionalInput ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    usedInput = trimmedProv
                    leadingTrimUtf16 = 0
                }

                guard !usedInput.isEmpty else { continue }
                if !inputParts.isEmpty {
                    utf16Cursor += 1 // space separator
                }
                let segmentStart = utf16Cursor
                let segmentLen = usedInput.utf16.count
                inputParts.append(usedInput)

                if let spans = turn.uncertainSpans {
                    for span in spans {
                        let adjustedStart = max(0, span.start - leadingTrimUtf16)
                        let adjustedEnd = max(adjustedStart, min(segmentLen, span.end - leadingTrimUtf16))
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
            let combinedOutput = drained
                .map { $0.output.trimmingCharacters(in: .whitespacesAndNewlines) }
                .filter { !$0.isEmpty }
                .joined(separator: " ")

            let sourceLang = drained.last(where: { $0.sourceLang != nil })?.sourceLang
            let targetLang = drained.last(where: { $0.targetLang != nil })?.targetLang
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
                sourceLang: sourceLang,
                targetLang: targetLang,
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
                if (nowMs - entry.updatedAtMs) >= maxAgeMs {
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
