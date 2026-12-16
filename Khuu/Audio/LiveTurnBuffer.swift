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
public final class LiveTurnBuffer: @unchecked Sendable {
    private static let maxBufferedTurns = 8
    private var order: [Int] = []
    private var turns: [Int: LiveTurnSnapshot] = [:]

    public init() {}

    private func getOrCreate(turnId: Int, nowMs: Double) -> LiveTurnSnapshot {
        if var existing = turns[turnId] {
            existing.updatedAtMs = nowMs
            turns[turnId] = existing
            return existing
        }
        let created = LiveTurnSnapshot(turnId: turnId, updatedAtMs: nowMs)
        order.append(turnId)
        turns[turnId] = created
        while order.count > Self.maxBufferedTurns {
            let oldest = order.removeFirst()
            turns.removeValue(forKey: oldest)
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
        var entry = getOrCreate(turnId: turnId, nowMs: nowMs)
        if !text.isEmpty {
            entry.input += text
            entry.provisionalInput = nil
        }
        if let sourceLang, let targetLang {
            entry.sourceLang = sourceLang
            entry.targetLang = targetLang
        }
        turns[turnId] = entry
        return entry
    }

    @discardableResult
    public func setProvisionalInput(
        turnId: Int = 0,
        text: String,
        sourceLang: LanguageCode? = nil,
        targetLang: LanguageCode? = nil,
        nowMs: Double = Date().timeIntervalSince1970 * 1000
    ) -> LiveTurnSnapshot {
        var entry = getOrCreate(turnId: turnId, nowMs: nowMs)
        entry.provisionalInput = text.isEmpty ? nil : text
        if let sourceLang, let targetLang {
            entry.sourceLang = sourceLang
            entry.targetLang = targetLang
        }
        turns[turnId] = entry
        return entry
    }

    @discardableResult
    public func setInputMetadata(
        turnId: Int = 0,
        meta: LiveTurnInputMetadata,
        nowMs: Double = Date().timeIntervalSince1970 * 1000
    ) -> LiveTurnSnapshot {
        var entry = getOrCreate(turnId: turnId, nowMs: nowMs)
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
        turns[turnId] = entry
        return entry
    }

    @discardableResult
    public func appendOutput(
        text: String,
        turnId: Int = 0,
        nowMs: Double = Date().timeIntervalSince1970 * 1000,
        sourceLang: LanguageCode? = nil,
        targetLang: LanguageCode? = nil
    ) -> LiveTurnSnapshot {
        var entry = getOrCreate(turnId: turnId, nowMs: nowMs)
        entry.output += text
        if let sourceLang, let targetLang {
            entry.sourceLang = sourceLang
            entry.targetLang = targetLang
        }
        turns[turnId] = entry
        return entry
    }

    public func touchTurn(_ turnId: Int = 0, nowMs: Double = Date().timeIntervalSince1970 * 1000) {
        if var entry = turns[turnId] {
            entry.updatedAtMs = nowMs
            turns[turnId] = entry
        } else if turnId == 0 {
            for key in order {
                if var entry = turns[key] {
                    entry.updatedAtMs = nowMs
                    turns[key] = entry
                }
            }
        }
    }

    public func getTurn(_ turnId: Int = 0) -> LiveTurnSnapshot? {
        turns[turnId]
    }

    public var hasAnyContent: Bool {
        for key in order {
            guard let entry = turns[key] else { continue }
            if !entry.input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
                !(entry.provisionalInput ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
                !entry.output.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                return true
            }
        }
        return false
    }

    public func completeTurn(_ turnId: Int = 0) -> LiveTurnSnapshot {
        guard let entry = turns.removeValue(forKey: turnId) else {
            return LiveTurnSnapshot(turnId: turnId)
        }
        order.removeAll { $0 == turnId }
        return entry
    }

    public func completeTurnOrDrain(turnId: Int?, drainWhenMissing: Bool = false) -> LiveTurnSnapshot {
        if let turnId {
            if turns[turnId] != nil {
                return completeTurn(turnId)
            }
            if !drainWhenMissing {
                return LiveTurnSnapshot(turnId: turnId)
            }
        }
        let drained = drainAll()
        if drained.isEmpty {
            return LiveTurnSnapshot(turnId: turnId ?? 0)
        }
        if drained.count == 1, let only = drained.first {
            return only
        }
        let combinedInput = drained
            .map { $0.input.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
            .joined(separator: " ")
        let combinedOutput = drained
            .map { $0.output.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
            .joined(separator: " ")
        return LiveTurnSnapshot(turnId: turnId ?? 0, input: combinedInput, output: combinedOutput)
    }

    public func pruneStaleTurnIds(nowMs: Double = Date().timeIntervalSince1970 * 1000, maxAgeMs: Double = 25_000) -> [Int] {
        var pruned: [Int] = []
        for key in order {
            guard let entry = turns[key] else { continue }
            if entry.output.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && (nowMs - entry.updatedAtMs) >= maxAgeMs {
                turns.removeValue(forKey: key)
                pruned.append(key)
            }
        }
        if !pruned.isEmpty {
            let set = Set(pruned)
            order.removeAll { set.contains($0) }
        }
        return pruned
    }

    public func interruptTurn(_ turnId: Int?, clearInput: Bool = false) {
        let targetId = turnId ?? order.first
        guard let targetId, var entry = turns[targetId] else { return }
        entry.output = ""
        if clearInput {
            entry.input = ""
            entry.provisionalInput = nil
        }
        if entry.input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
            (entry.provisionalInput ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
            entry.output.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            turns.removeValue(forKey: targetId)
            order.removeAll { $0 == targetId }
        } else {
            turns[targetId] = entry
        }
    }

    public func getPreview() -> LiveTurnSnapshot? {
        for key in order {
            if let entry = turns[key], !entry.output.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                return entry
            }
        }
        var latestWithInput: LiveTurnSnapshot?
        for key in order {
            if let entry = turns[key],
               !entry.input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
               !(entry.provisionalInput ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                latestWithInput = entry
            }
        }
        return latestWithInput
    }

    public func getActiveTurns() -> [LiveTurnSnapshot] {
        var out: [LiveTurnSnapshot] = []
        for key in order {
            guard let entry = turns[key] else { continue }
            if !entry.input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
                !(entry.provisionalInput ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
                !entry.output.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                out.append(entry)
            }
        }
        return out
    }

    public func drainAll() -> [LiveTurnSnapshot] {
        let items = order.compactMap { turns[$0] }
        order.removeAll()
        turns.removeAll()
        return items
    }

    public func clear() {
        order.removeAll()
        turns.removeAll()
    }
}
