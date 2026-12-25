import Foundation
import Testing
@testable import KhuuCore

/// Independent shadow model for LiveTurnBuffer's observable state.
private struct ShadowTurn: Equatable {
    var turnId: Int
    var input: String = ""
    var provisionalInput: String?
    var committed: String = ""
    var volatile: String = ""
    var turnSeq: Int?
    var segmentId: String?
    var sourceLang: LanguageCode?
    var targetLang: LanguageCode?
    var avgConfidence: Double?
    var uncertainSpans: [UncertainSpan]?
    var speakingRateWpm: Double?
    var speakerId: String?
    var speakerLabel: String?
    var speakerColorIndex: Int?
    var speakerVoiceStatus: GatheringSpeakerVoiceStatus?
    var updatedAtMs: Double

    var output: String { committed + volatile }
    var trimmedInput: String { input.trimmingCharacters(in: .whitespacesAndNewlines) }
    var trimmedProvisional: String { (provisionalInput ?? "").trimmingCharacters(in: .whitespacesAndNewlines) }
    var trimmedOutput: String { output.trimmingCharacters(in: .whitespacesAndNewlines) }
    var isActive: Bool { !trimmedInput.isEmpty || !trimmedProvisional.isEmpty || !trimmedOutput.isEmpty }
    var hasPendingInputOnly: Bool { (!trimmedInput.isEmpty || !trimmedProvisional.isEmpty) && trimmedOutput.isEmpty }

    init(turnId: Int, updatedAtMs: Double) {
        self.turnId = turnId
        self.updatedAtMs = updatedAtMs
    }
}

private struct ShadowLiveTurnBuffer {
    static let maxTurns = 8
    var order: [Int] = []
    var turns: [Int: ShadowTurn] = [:]

    mutating func getOrCreate(_ turnId: Int, nowMs: Double) -> ShadowTurn {
        if var existing = turns.removeValue(forKey: turnId) {
            existing.updatedAtMs = nowMs
            return existing
        }
        let created = ShadowTurn(turnId: turnId, updatedAtMs: nowMs)
        order.append(turnId)
        while order.count > Self.maxTurns {
            let oldest = order.removeFirst()
            turns.removeValue(forKey: oldest)
        }
        return created
    }

    mutating func save(_ entry: ShadowTurn) {
        turns[entry.turnId] = entry
    }

    var activeTurnIds: [Int] {
        order.compactMap { turns[$0] }.filter(\.isActive).map(\.turnId)
    }

    var allOrdered: [ShadowTurn] {
        order.compactMap { turns[$0] }
    }
}

@Suite("LiveTurnBuffer and pre-roll buffer property invariants")
struct LiveTurnBufferPropertyTests {
    private static let modelSeed: UInt64 = 0x4C54_4231_0000_0001
    private static let mergeSeed: UInt64 = 0x4C54_4231_0000_0002
    private static let preRollSeed: UInt64 = 0x4C54_4231_0000_0003

    private static func mismatch(_ actual: LiveTurnSnapshot?, expected: ShadowTurn?) -> String? {
        guard let actual else {
            return expected == nil ? nil : "expected turn \(expected!.turnId), got nil"
        }
        guard let expected else { return "unexpected turn \(actual.turnId)" }
        var diffs: [String] = []
        if actual.turnId != expected.turnId { diffs.append("turnId") }
        if actual.input != expected.input { diffs.append("input=\(PropGen.preview(actual.input)) expected=\(PropGen.preview(expected.input))") }
        if actual.provisionalInput != expected.provisionalInput { diffs.append("provisional=\(PropGen.preview(actual.provisionalInput as Any)) expected=\(PropGen.preview(expected.provisionalInput as Any))") }
        if actual.committedText != expected.committed { diffs.append("committed=\(PropGen.preview(actual.committedText)) expected=\(PropGen.preview(expected.committed))") }
        if actual.volatileTailText != expected.volatile { diffs.append("volatile=\(PropGen.preview(actual.volatileTailText)) expected=\(PropGen.preview(expected.volatile))") }
        if actual.output != expected.output { diffs.append("output=\(PropGen.preview(actual.output)) expected=\(PropGen.preview(expected.output))") }
        if actual.turnSeq != expected.turnSeq { diffs.append("turnSeq") }
        if actual.segmentId != expected.segmentId { diffs.append("segmentId") }
        if actual.sourceLang != expected.sourceLang { diffs.append("sourceLang") }
        if actual.targetLang != expected.targetLang { diffs.append("targetLang") }
        if actual.avgConfidence != expected.avgConfidence { diffs.append("avgConfidence=\(String(describing: actual.avgConfidence)) expected=\(String(describing: expected.avgConfidence))") }
        if actual.uncertainSpans != expected.uncertainSpans { diffs.append("uncertainSpans") }
        if actual.speakingRateWpm != expected.speakingRateWpm { diffs.append("speakingRateWpm") }
        if actual.speakerId != expected.speakerId { diffs.append("speakerId") }
        if actual.speakerLabel != expected.speakerLabel { diffs.append("speakerLabel") }
        if actual.speakerColorIndex != expected.speakerColorIndex { diffs.append("speakerColorIndex") }
        if actual.speakerVoiceStatus != expected.speakerVoiceStatus { diffs.append("speakerVoiceStatus") }
        if actual.updatedAtMs != expected.updatedAtMs { diffs.append("updatedAtMs=\(actual.updatedAtMs) expected=\(expected.updatedAtMs)") }
        return diffs.isEmpty ? nil : diffs.joined(separator: ", ")
    }

    private static func mismatch(_ actual: LiveTurnSnapshot, expected: ShadowTurn) -> String? {
        mismatch(Optional(actual), expected: Optional(expected))
    }

    private static func activeSnapshots(_ buffer: LiveTurnBuffer) -> [LiveTurnSnapshot] {
        buffer.getActiveTurns()
    }

    @Test("Model-based LiveTurnBuffer operations match an independent shadow state across 1500 seeded steps")
    func modelBasedBufferProperties() {
        let seed = Self.modelSeed
        var rng = SeededPRNG(seed: seed)
        let buffer = LiveTurnBuffer()
        var model = ShadowLiveTurnBuffer()
        var failure: String?
        let languages = LanguageCode.allCases
        let statuses: [GatheringSpeakerVoiceStatus] = [.preset, .cloning, .cloned, .failed]

        let allIDs = Array(-1...13)

        var trace: [String] = []
        for step in 0..<1_500 {
            let turnId = rng.int(in: 0...12)
            let nowMs = Double(step * 10 + rng.int(in: 0...9))
            var problems: [String] = []
            let op = rng.nextInt(16)
            trace.append("\(step):op\(op):turn\(turnId)")

            switch op {
            case 0:
                let text = rng.chance(1, outOf: 5) ? "" : PropGen.randomText(&rng, maxTokens: 5)
                let useLangs = rng.bool()
                let src: LanguageCode? = useLangs ? rng.pick(languages) : nil
                let tgt: LanguageCode? = useLangs ? rng.pick(languages) : nil
                _ = buffer.appendInput(text: text, turnId: turnId, nowMs: nowMs, sourceLang: src, targetLang: tgt)
                var entry = model.getOrCreate(turnId, nowMs: nowMs)
                if !text.isEmpty {
                    entry.input += text
                    entry.provisionalInput = nil
                }
                if let src, let tgt {
                    entry.sourceLang = src
                    entry.targetLang = tgt
                }
                model.save(entry)

            case 1:
                let text = rng.chance(1, outOf: 5) ? "" : PropGen.randomText(&rng, maxTokens: 5)
                let useLangs = rng.bool()
                let src: LanguageCode? = useLangs ? rng.pick(languages) : nil
                let tgt: LanguageCode? = useLangs ? rng.pick(languages) : nil
                _ = buffer.setProvisionalInput(turnId: turnId, text: text, sourceLang: src, targetLang: tgt, nowMs: nowMs)
                var entry = model.getOrCreate(turnId, nowMs: nowMs)
                entry.provisionalInput = text.isEmpty ? nil : text
                if let src, let tgt {
                    entry.sourceLang = src
                    entry.targetLang = tgt
                }
                model.save(entry)

            case 2:
                let text = rng.chance(1, outOf: 5) ? "" : PropGen.randomText(&rng, maxTokens: 5)
                let isFinal = rng.bool()
                let useLangs = rng.bool()
                let src: LanguageCode? = useLangs ? rng.pick(languages) : nil
                let tgt: LanguageCode? = useLangs ? rng.pick(languages) : nil
                _ = buffer.appendOutput(
                    text: text,
                    turnId: turnId,
                    nowMs: nowMs,
                    sourceLang: src,
                    targetLang: tgt,
                    isFinal: isFinal
                )
                var entry = model.getOrCreate(turnId, nowMs: nowMs)
                if isFinal {
                    entry.committed += entry.volatile + text
                    entry.volatile = ""
                } else {
                    entry.volatile += text
                }
                if let src, let tgt {
                    entry.sourceLang = src
                    entry.targetLang = tgt
                }
                model.save(entry)

            case 3:
                let returned = buffer.commitVolatileOutput(turnId: turnId, nowMs: nowMs)
                if var entry = model.turns[turnId] {
                    entry.committed += entry.volatile
                    entry.volatile = ""
                    entry.updatedAtMs = nowMs
                    model.save(entry)
                    if let diff = Self.mismatch(returned, expected: entry) {
                        problems.append("commitVolatile return: \(diff)")
                    }
                } else if returned != nil {
                    problems.append("commitVolatile returned for missing turn \(turnId)")
                }

            case 4:
                let confidence: Double? = rng.bool() ? (rng.chance(1, outOf: 8) ? .nan : rng.double(in: 0...1)) : nil
                let spans: [UncertainSpan]? = {
                    if rng.chance(1, outOf: 4) { return nil }
                    if rng.chance(1, outOf: 4) { return [] }
                    let count = rng.int(in: 1...3)
                    return (0..<count).map { index in
                        let start = rng.int(in: -5...20)
                        let end = rng.int(in: -5...20)
                        return UncertainSpan(
                            start: start,
                            end: end,
                            text: PropGen.randomText(&rng, maxTokens: 2),
                            confidence: rng.double(in: 0...1),
                            isEntityOrNumber: rng.bool()
                        )
                    }
                }()
                let wpm: Double? = rng.bool() ? (rng.chance(1, outOf: 8) ? .infinity : rng.double(in: 0...300)) : nil
                let speakerId: String? = rng.bool() ? rng.pick([" spk_1 ", "   ", "", "spk_2", "สวัสดี\n"]) : nil
                let speakerLabel: String? = rng.bool() ? rng.pick([" May ", "\t", "You", "Somchai"]) : nil
                let color: Int? = rng.bool() ? rng.int(in: -3...5) : nil
                let status: GatheringSpeakerVoiceStatus? = rng.bool() ? rng.pick(statuses) : nil
                let meta = LiveTurnInputMetadata(
                    avgConfidence: confidence,
                    uncertainSpans: spans,
                    speakingRateWpm: wpm,
                    speakerId: speakerId,
                    speakerLabel: speakerLabel,
                    speakerColorIndex: color,
                    speakerVoiceStatus: status
                )
                _ = buffer.setInputMetadata(turnId: turnId, meta: meta, nowMs: nowMs)
                var entry = model.getOrCreate(turnId, nowMs: nowMs)
                if let confidence, confidence.isFinite { entry.avgConfidence = confidence }
                if let spans { entry.uncertainSpans = spans.isEmpty ? nil : spans }
                if let wpm, wpm.isFinite { entry.speakingRateWpm = wpm }
                if let speakerId {
                    let trimmed = speakerId.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !trimmed.isEmpty {
                        if let existing = entry.speakerId, !existing.isEmpty, existing != trimmed {
                            entry.speakerLabel = nil
                            entry.speakerColorIndex = nil
                            entry.speakerVoiceStatus = nil
                        }
                        entry.speakerId = trimmed
                    }
                }
                if let speakerLabel {
                    let trimmed = speakerLabel.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !trimmed.isEmpty { entry.speakerLabel = trimmed }
                }
                if let color, color >= 0 { entry.speakerColorIndex = color }
                if let status { entry.speakerVoiceStatus = status }
                model.save(entry)

            case 5:
                let seq: Int? = rng.bool() ? rng.int(in: 0...1000) : nil
                let seg: String? = rng.bool() ? PropGen.randomText(&rng, maxTokens: 2) : nil
                let returned = buffer.setTurnIdentity(turnId: turnId, turnSeq: seq, segmentId: seg)
                if var entry = model.turns[turnId] {
                    if let seq { entry.turnSeq = seq }
                    if let seg { entry.segmentId = seg }
                    model.save(entry)
                    if let diff = Self.mismatch(returned, expected: entry) {
                        problems.append("setTurnIdentity return: \(diff)")
                    }
                } else if returned != nil {
                    problems.append("setTurnIdentity returned for missing turn")
                }

            case 6:
                buffer.touchTurn(turnId, nowMs: nowMs)
                if var entry = model.turns[turnId] {
                    entry.updatedAtMs = nowMs
                    model.save(entry)
                } else if turnId == 0 {
                    for key in model.order {
                        if var entry = model.turns[key] {
                            entry.updatedAtMs = nowMs
                            model.save(entry)
                        }
                    }
                }

            case 7:
                buffer.discardTurn(turnId)
                model.turns.removeValue(forKey: turnId)
                model.order.removeAll { $0 == turnId }

            case 8:
                let expired = buffer.expireStaleInputOnly(turnId)
                let expectedExpired: Bool = {
                    guard let entry = model.turns[turnId], entry.trimmedOutput.isEmpty else { return false }
                    model.turns.removeValue(forKey: turnId)
                    model.order.removeAll { $0 == turnId }
                    return true
                }()
                if expired != expectedExpired {
                    problems.append("expireStaleInputOnly(\(turnId))=\(expired) expected \(expectedExpired)")
                }

            case 9:
                let completed = buffer.completeTurn(turnId)
                if let entry = model.turns.removeValue(forKey: turnId) {
                    model.order.removeAll { $0 == turnId }
                    if let diff = Self.mismatch(completed, expected: entry) {
                        problems.append("completeTurn return: \(diff)")
                    }
                } else {
                    if completed.turnId != turnId || !completed.input.isEmpty || completed.output.isEmpty == false
                        || completed.turnSeq != nil || completed.sourceLang != nil
                    {
                        problems.append("completeTurn(missing) did not return an empty snapshot for \(turnId)")
                    }
                }

            case 10:
                let requested: Int? = rng.bool() ? turnId : nil
                let drain = rng.bool()
                let completed = buffer.completeTurnOrDrain(turnId: requested, drainWhenMissing: drain)
                trace[trace.count - 1] += ":req=\(String(describing: requested)):drain=\(drain):modelOrder=\(model.order)"
                if let requested, model.turns[requested] != nil {
                    let expected = model.turns.removeValue(forKey: requested)!
                    model.order.removeAll { $0 == requested }
                    if let diff = Self.mismatch(completed, expected: expected) {
                        problems.append("completeTurnOrDrain(existing) return: \(diff)")
                    }
                } else if let requested, !drain {
                    if completed.turnId != requested || !completed.input.isEmpty || !completed.output.isEmpty {
                        problems.append("completeTurnOrDrain(missing) not empty")
                    }
                } else {
                    let drained = model.allOrdered
                    let distinctSpeakers = Set(
                        drained.compactMap {
                            $0.speakerId?.trimmingCharacters(in: .whitespacesAndNewlines)
                        }.filter { !$0.isEmpty }
                    )
                    func expectedCombinedInput(_ entry: ShadowTurn) -> String {
                        let trimmedInput = entry.trimmedInput
                        let trimmedProvisional = entry.trimmedProvisional
                        if trimmedInput.isEmpty { return trimmedProvisional }
                        if trimmedProvisional.isEmpty { return trimmedInput }
                        let separator = UncertainTextSegmenter.joinCommittedAndProvisional(
                            committed: trimmedInput,
                            provisional: trimmedProvisional
                        ).separator
                        return trimmedInput + separator + trimmedProvisional
                    }
                    if drained.count > 1 && distinctSpeakers.count > 1 {
                        let oldest = drained[0]
                        model.turns.removeValue(forKey: oldest.turnId)
                        model.order.removeAll { $0 == oldest.turnId }
                        if completed.turnId != oldest.turnId {
                            problems.append("multi-speaker drain turnId=\(completed.turnId) expected=\(oldest.turnId)")
                        }
                        if completed.input != expectedCombinedInput(oldest) {
                            problems.append("multi-speaker drain input=\(PropGen.preview(completed.input)) expected=\(PropGen.preview(expectedCombinedInput(oldest)))")
                        }
                        if completed.output != oldest.trimmedOutput {
                            problems.append("multi-speaker drain output=\(PropGen.preview(completed.output)) expected=\(PropGen.preview(oldest.trimmedOutput))")
                        }
                        if completed.volatileTailText != "" {
                            problems.append("multi-speaker drain left volatile tail")
                        }
                        if let spans = completed.uncertainSpans {
                            let length = completed.input.utf16.count
                            if spans.contains(where: { $0.start < 0 || $0.end < $0.start || $0.end > length }) {
                                problems.append("multi-speaker drained spans out of bounds length=\(length)")
                            }
                        }
                    } else {
                        let expectedInput = drained.map(expectedCombinedInput).filter { !$0.isEmpty }.joined(separator: " ")
                        let expectedOutput = drained.map(\.trimmedOutput).filter { !$0.isEmpty }.joined(separator: " ")
                        if completed.input != expectedInput {
                            problems.append("drain input=\(PropGen.preview(completed.input)) expected=\(PropGen.preview(expectedInput))")
                        }
                        if completed.output != expectedOutput {
                            problems.append("drain output=\(PropGen.preview(completed.output)) expected=\(PropGen.preview(expectedOutput))")
                        }
                        if completed.volatileTailText != "" {
                            problems.append("drain left volatile tail")
                        }
                        // Both single-turn and multi-turn drains must clamp uncertain spans
                        // to the trimmed combined input length.
                        if let spans = completed.uncertainSpans {
                            let length = completed.input.utf16.count
                            if spans.contains(where: { $0.start < 0 || $0.end < $0.start || $0.end > length }) {
                                problems.append("drained spans out of bounds length=\(length) spans=\(spans.count)")
                            }
                        }
                        model.turns.removeAll()
                        model.order.removeAll()
                        if !drained.isEmpty {
                            let expectedTurnId: Int
                            if drained.count == 1 {
                                expectedTurnId = drained[0].turnId
                            } else {
                                expectedTurnId = requested ?? drained.last!.turnId
                            }
                            if completed.turnId != expectedTurnId {
                                problems.append("drain turnId=\(completed.turnId) expected=\(expectedTurnId)")
                            }
                        }
                    }
                }

            case 11:
                let target: Int? = rng.bool() ? turnId : nil
                let clearInput = rng.bool()
                buffer.interruptTurn(target, clearInput: clearInput)
                let resolved: Int? = target ?? model.order.last(where: { id in
                    guard let entry = model.turns[id] else { return false }
                    return !entry.trimmedOutput.isEmpty
                }) ?? model.order.last
                if let resolved, var entry = model.turns[resolved] {
                    entry.committed = ""
                    entry.volatile = ""
                    if clearInput {
                        entry.input = ""
                        entry.provisionalInput = nil
                    }
                    if entry.trimmedInput.isEmpty && entry.trimmedProvisional.isEmpty && entry.trimmedOutput.isEmpty {
                        model.turns.removeValue(forKey: resolved)
                        model.order.removeAll { $0 == resolved }
                    } else {
                        model.save(entry)
                    }
                }

            case 12:
                let maxAge = Double(rng.int(in: 0...5000))
                let pruned = buffer.pruneStaleTurnIds(nowMs: nowMs, maxAgeMs: maxAge)
                var expectedPruned: [Int] = []
                let orphanedOutputMaxAge = max(maxAge * 4, 120_000)
                for key in model.order {
                    guard let entry = model.turns[key] else { continue }
                    let age = nowMs - entry.updatedAtMs
                    let shouldPrune: Bool
                    if entry.trimmedOutput.isEmpty {
                        shouldPrune = age >= maxAge
                    } else {
                        shouldPrune = age >= orphanedOutputMaxAge
                    }
                    if shouldPrune {
                        model.turns.removeValue(forKey: key)
                        expectedPruned.append(key)
                    }
                }
                if !expectedPruned.isEmpty {
                    let set = Set(expectedPruned)
                    model.order.removeAll { set.contains($0) }
                }
                if pruned != expectedPruned {
                    problems.append("prune=\(pruned) expected=\(expectedPruned)")
                }

            case 13:
                let drained = buffer.drainAll()
                let expected = model.allOrdered
                if drained.count != expected.count {
                    problems.append("drainAll count=\(drained.count) expected=\(expected.count)")
                } else {
                    for (actual, want) in zip(drained, expected) {
                        if let diff = Self.mismatch(actual, expected: want) {
                            problems.append("drainAll item \(want.turnId): \(diff)")
                            break
                        }
                    }
                }
                model = ShadowLiveTurnBuffer()

            case 14:
                buffer.clear()
                model = ShadowLiveTurnBuffer()

            default:
                // Empty-input append exercises the "noop text but still registers turn" path.
                _ = buffer.appendInput(text: "", turnId: turnId, nowMs: nowMs)
                let entry = model.getOrCreate(turnId, nowMs: nowMs)
                model.save(entry)
            }

            // Query invariants after every step.
            for id in allIDs {
                if let diff = Self.mismatch(buffer.getTurn(id), expected: model.turns[id]) {
                    problems.append("getTurn(\(id)): \(diff)")
                    break
                }
            }
            let active = Self.activeSnapshots(buffer)
            let expectedActive = model.activeTurnIds
            if active.map(\.turnId) != expectedActive {
                problems.append("activeTurns=\(active.map(\.turnId)) expected=\(expectedActive)")
            } else {
                for snapshot in active {
                    if let expected = model.turns[snapshot.turnId] {
                        if let diff = Self.mismatch(Optional(snapshot), expected: expected) {
                            problems.append("active snapshot \(snapshot.turnId): \(diff)")
                            break
                        }
                        if snapshot.output != snapshot.committedText + snapshot.volatileTailText {
                            problems.append("output getter invariant broken for \(snapshot.turnId)")
                        }
                    }
                }
            }
            if buffer.hasAnyContent != model.allOrdered.contains(where: \.isActive) {
                problems.append("hasAnyContent unexpected")
            }
            if buffer.hasAnyOutput != model.allOrdered.contains(where: { !$0.trimmedOutput.isEmpty }) {
                problems.append("hasAnyOutput unexpected")
            }
            let anyPending = model.allOrdered.contains(where: \.hasPendingInputOnly)
            if buffer.hasPendingInputOnly() != anyPending {
                problems.append("hasPendingInputOnly() unexpected")
            }
            let randomId = rng.int(in: -1...13)
            let expectedPending = model.turns[randomId]?.hasPendingInputOnly ?? false
            if buffer.hasPendingInputOnly(randomId) != expectedPending {
                problems.append("hasPendingInputOnly(\(randomId)) unexpected")
            }

            let expectedPreview: Int? = {
                if let firstOutput = model.allOrdered.first(where: { !$0.trimmedOutput.isEmpty }) {
                    return firstOutput.turnId
                }
                var latest: Int?
                for entry in model.allOrdered where !entry.trimmedInput.isEmpty || !entry.trimmedProvisional.isEmpty {
                    latest = entry.turnId
                }
                return latest
            }()
            if buffer.getPreview()?.turnId != expectedPreview {
                problems.append("preview turn=\(String(describing: buffer.getPreview()?.turnId)) expected=\(String(describing: expectedPreview))")
            }

            if !problems.isEmpty {
                let tail = trace.suffix(14).joined(separator: " | ")
                failure = PropCheck.message(
                    seed: seed,
                    step: step,
                    "\(problems.joined(separator: "; ")) :: trace \(tail)"
                )
                break
            }
        }
        PropCheck.expectNoFailure(failure)
    }

    @Test("Multi-turn drain preserves order, trims, span bounds, and metadata aggregates")
    func multiTurnDrainProperties() {
        let seed = Self.mergeSeed
        var rng = SeededPRNG(seed: seed)
        var failure: String?

        for step in 0..<600 {
            let buffer = LiveTurnBuffer()
            let turnCount = rng.int(in: 2...5)
            var inputs: [Int: String] = [:]
            var outputs: [Int: String] = [:]
            var confidences: [Double] = []
            var expectedWpm: Double?
            var expectedUpdatedAt: Double = 0
            var storedSpeakerIds: [Int: String] = [:]
            var storedSpeakerLabels: [Int: String] = [:]
            var storedColors: [Int: Int] = [:]
            var storedStatuses: [Int: GatheringSpeakerVoiceStatus] = [:]
            let statuses: [GatheringSpeakerVoiceStatus] = [.preset, .cloning, .cloned, .failed]

            for index in 0..<turnCount {
                let turnId = index + 1
                let now = Double(step * 100 + index * 7 + 1)
                let input = PropGen.randomText(&rng, maxTokens: 5)
                let output = PropGen.randomNonEmptyText(&rng, maxTokens: 4)
                let inputNow = now + Double(rng.int(in: 0...3))
                let outputNow = now + Double(rng.int(in: 4...6))
                buffer.appendInput(text: input, turnId: turnId, nowMs: inputNow)
                buffer.appendOutput(text: output, turnId: turnId, nowMs: outputNow)
                inputs[turnId] = input
                outputs[turnId] = output
                expectedUpdatedAt = max(expectedUpdatedAt, outputNow)

                var spans: [UncertainSpan] = []
                let spanCount = rng.nextInt(3)
                for _ in 0..<spanCount {
                    let start = rng.int(in: -10...30)
                    let end = rng.int(in: -10...30)
                    spans.append(
                        UncertainSpan(
                            start: start,
                            end: end,
                            text: PropGen.randomText(&rng, maxTokens: 2),
                            confidence: rng.double(in: 0...1),
                            isEntityOrNumber: rng.bool()
                        )
                    )
                }
                let confidence: Double? = rng.chance(1, outOf: 3) ? rng.double(in: 0...1) : nil
                if let confidence { confidences.append(confidence) }
                let wpm: Double? = rng.chance(1, outOf: 2) ? rng.double(in: 0...300) : nil
                if let wpm { expectedWpm = wpm }
                let speakerId: String? = rng.chance(1, outOf: 2) ? "spk_\(index)" : nil
                let speakerLabel: String? = rng.chance(1, outOf: 2) ? "Speaker \(index)" : nil
                let color: Int? = rng.chance(1, outOf: 2) ? index : nil
                let status: GatheringSpeakerVoiceStatus? = rng.chance(1, outOf: 2) ? rng.pick(statuses) : nil
                if let speakerId { storedSpeakerIds[turnId] = speakerId }
                if let speakerLabel { storedSpeakerLabels[turnId] = speakerLabel }
                if let color { storedColors[turnId] = color }
                if let status { storedStatuses[turnId] = status }
                buffer.setInputMetadata(
                    turnId: turnId,
                    meta: LiveTurnInputMetadata(
                        avgConfidence: confidence,
                        uncertainSpans: spans.isEmpty ? nil : spans,
                        speakingRateWpm: wpm,
                        speakerId: speakerId,
                        speakerLabel: speakerLabel,
                        speakerColorIndex: color,
                        speakerVoiceStatus: status
                    ),
                    nowMs: outputNow
                )
            }

            let completed = buffer.completeTurnOrDrain(turnId: nil, drainWhenMissing: false)
            var problems: [String] = []
            if Set(storedSpeakerIds.values).count > 1 {
                // Distinct Gathering speakers must never merge on nil-turn drain; oldest drains first.
                let expectedInput = inputs[1]!.trimmingCharacters(in: .whitespacesAndNewlines)
                let expectedOutput = outputs[1]!.trimmingCharacters(in: .whitespacesAndNewlines)
                if completed.turnId != 1 {
                    problems.append("multi-speaker turnId=\(completed.turnId) expected=1")
                }
                if completed.input != expectedInput {
                    problems.append("multi-speaker input=\(PropGen.preview(completed.input)) expected=\(PropGen.preview(expectedInput))")
                }
                if completed.output != expectedOutput {
                    problems.append("multi-speaker output=\(PropGen.preview(completed.output)) expected=\(PropGen.preview(expectedOutput))")
                }
                let expectedRemainingActive = (2...turnCount).filter { id in
                    !inputs[id]!.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                        || !outputs[id]!.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                }.count
                if buffer.getActiveTurns().count != expectedRemainingActive {
                    problems.append("multi-speaker remaining=\(buffer.getActiveTurns().count) expected=\(expectedRemainingActive)")
                }
                if completed.speakerId != storedSpeakerIds[1] {
                    problems.append("multi-speaker speakerId=\(String(describing: completed.speakerId)) expected=\(String(describing: storedSpeakerIds[1]))")
                }
                if let spans = completed.uncertainSpans {
                    let length = completed.input.utf16.count
                    if spans.contains(where: { $0.start < 0 || $0.end < $0.start || $0.end > length }) {
                        problems.append("multi-speaker spans out of bounds")
                    }
                }
            } else {
                let trimmedInputs = (1...turnCount).map { inputs[$0]!.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
                let trimmedOutputs = (1...turnCount).map { outputs[$0]!.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
                let expectedInput = trimmedInputs.joined(separator: " ")
                let expectedOutput = trimmedOutputs.joined(separator: " ")

                if completed.input != expectedInput {
                    problems.append("input=\(PropGen.preview(completed.input)) expected=\(PropGen.preview(expectedInput))")
                }
                if completed.output != expectedOutput {
                    problems.append("output=\(PropGen.preview(completed.output)) expected=\(PropGen.preview(expectedOutput))")
                }
                if completed.turnId != turnCount {
                    problems.append("turnId=\(completed.turnId) expected=\(turnCount)")
                }
                if completed.sourceLang != nil || completed.targetLang != nil {
                    problems.append("multi-drain should drop unpaired languages")
                }
                if completed.provisionalInput != nil {
                    problems.append("provisionalInput should be nil after drain")
                }
                if completed.updatedAtMs != expectedUpdatedAt {
                    problems.append("updatedAt=\(completed.updatedAtMs) expected=\(expectedUpdatedAt)")
                }
                let expectedAvg: Double? = confidences.isEmpty ? nil : confidences.reduce(0, +) / Double(confidences.count)
                if let expectedAvg {
                    if let actual = completed.avgConfidence, abs(actual - expectedAvg) > 1e-9 {
                        problems.append("avgConfidence=\(actual) expected=\(expectedAvg)")
                    } else if completed.avgConfidence == nil {
                        problems.append("avgConfidence missing")
                    }
                } else if completed.avgConfidence != nil {
                    problems.append("avgConfidence present unexpectedly")
                }
                if completed.speakingRateWpm != expectedWpm {
                    problems.append("wpm=\(String(describing: completed.speakingRateWpm)) expected=\(String(describing: expectedWpm))")
                }
                let orderedIds = Array(1...turnCount)
                let speakerTurnId = orderedIds.last {
                    storedSpeakerIds[$0] != nil ||
                        storedSpeakerLabels[$0] != nil ||
                        storedColors[$0] != nil ||
                        storedStatuses[$0] != nil
                }
                let expectedSpeakerId = speakerTurnId.flatMap { storedSpeakerIds[$0] }
                let expectedSpeakerLabel = speakerTurnId.flatMap { storedSpeakerLabels[$0] }
                let expectedColor = speakerTurnId.flatMap { storedColors[$0] }
                let expectedStatus = speakerTurnId.flatMap { storedStatuses[$0] }
                if completed.speakerId != expectedSpeakerId {
                    problems.append("speakerId=\(String(describing: completed.speakerId)) expected=\(String(describing: expectedSpeakerId))")
                }
                if completed.speakerLabel != expectedSpeakerLabel {
                    problems.append("speakerLabel=\(String(describing: completed.speakerLabel)) expected=\(String(describing: expectedSpeakerLabel))")
                }
                if completed.speakerColorIndex != expectedColor {
                    problems.append("color=\(String(describing: completed.speakerColorIndex)) expected=\(String(describing: expectedColor))")
                }
                if completed.speakerVoiceStatus != expectedStatus {
                    problems.append("status=\(String(describing: completed.speakerVoiceStatus)) expected=\(String(describing: expectedStatus))")
                }
                let mergedLength = completed.input.utf16.count
                for span in completed.uncertainSpans ?? [] {
                    if span.start < 0 || span.end < span.start || span.end > mergedLength {
                        problems.append("span \(span.start)..<\(span.end) out of 0..<\(mergedLength)")
                        break
                    }
                }
                if !buffer.getActiveTurns().isEmpty || buffer.hasAnyContent || buffer.getPreview() != nil {
                    problems.append("buffer not empty after drain")
                }
            }

            if !problems.isEmpty {
                failure = PropCheck.message(
                    seed: seed,
                    step: step,
                    "turns=\(turnCount) inputs=\(PropGen.preview(inputs)) outputs=\(PropGen.preview(outputs)): \(problems.joined(separator: "; "))"
                )
                break
            }
        }
        PropCheck.expectNoFailure(failure)
    }

    @Test("BUG-003: single-turn drain trimming keeps uncertain spans within the trimmed input")
    func singleTurnDrainSpanBoundsRegression() {
        let buffer = LiveTurnBuffer()
        buffer.appendInput(text: "  Hello", turnId: 1, nowMs: 100)
        buffer.setInputMetadata(
            turnId: 1,
            meta: LiveTurnInputMetadata(
                uncertainSpans: [
                    UncertainSpan(start: 2, end: 7, text: "Hello", confidence: 0.4),
                    UncertainSpan(start: -5, end: 3, text: "He", confidence: 0.3),
                ]
            ),
            nowMs: 110
        )
        let completed = buffer.completeTurnOrDrain(turnId: nil, drainWhenMissing: false)
        #expect(completed.input == "Hello")
        let length = completed.input.utf16.count
        for span in completed.uncertainSpans ?? [] {
            #expect(span.start >= 0)
            #expect(span.end >= span.start)
            #expect(span.end <= length)
        }
    }

    @Test("BUG-002: multi-turn drain subtracts leading trim from an already-clamped span end")
    func multiTurnLeadingTrimSpanRegression() {
        let buffer = LiveTurnBuffer()
        buffer.appendInput(text: "  Hello", turnId: 1, nowMs: 1)
        buffer.setInputMetadata(
            turnId: 1,
            meta: LiveTurnInputMetadata(
                uncertainSpans: [UncertainSpan(start: 2, end: 7, text: "Hello", confidence: 0.5)]
            ),
            nowMs: 2
        )
        buffer.appendInput(text: "x", turnId: 2, nowMs: 3)
        let completed = buffer.completeTurnOrDrain(turnId: nil, drainWhenMissing: false)
        #expect(completed.input == "Hello x")
        #expect(completed.uncertainSpans?.count == 1)
        #expect(completed.uncertainSpans?.first?.start == 0)
        #expect(completed.uncertainSpans?.first?.end == 5)
        #expect(completed.uncertainSpans?.first?.text == "Hello")
    }

    @Test("AudioPreRollRingBuffer keeps exactly the newest capacitySamples across arbitrary chunking")
    func audioPreRollBufferProperties() {
        let seed = Self.preRollSeed
        var rng = SeededPRNG(seed: seed)
        var failure: String?

        for step in 0..<700 {
            let sampleRate = rng.pick([8_000.0, 16_000.0, 44_100.0, 48_000.0, 1.0, 0.0, -10.0, .nan])
            let maxDurationMs = rng.pick([0.0, 5.0, 250.0, 1_000.0, .nan])
            var ring = AudioPreRollRingBuffer(sampleRate: sampleRate, maxDurationMs: maxDurationMs)
            let expectedCapacity = Int(round((max(1, sampleRate) * max(0, maxDurationMs)) / 1000.0))
            var expected: [Float] = []
            var problems: [String] = []
            if ring.capacitySamples != expectedCapacity {
                problems.append("capacity=\(ring.capacitySamples) expected=\(expectedCapacity)")
            }
            let chunkCount = rng.int(in: 1...12)
            for _ in 0..<chunkCount {
                let count = rng.int(in: 0...300)
                let chunk = (0..<count).map { _ in Float(rng.double(in: -1...1)) }
                ring.append(chunk)
                if ring.capacitySamples > 0 && !chunk.isEmpty {
                    expected.append(contentsOf: chunk)
                    let overflow = expected.count - ring.capacitySamples
                    if overflow > 0 { expected.removeFirst(overflow) }
                }
                if ring.snapshot() != expected || ring.count != expected.count {
                    problems.append("snapshot mismatch after chunk of \(count) (count=\(ring.count) expected=\(expected.count))")
                    break
                }
                if rng.chance(1, outOf: 5) {
                    ring.clear()
                    ring.clear()
                    expected.removeAll()
                    if ring.count != 0 || !ring.snapshot().isEmpty {
                        problems.append("clear did not empty ring")
                        break
                    }
                }
            }
            if !problems.isEmpty {
                failure = PropCheck.message(
                    seed: seed,
                    step: step,
                    "rate=\(sampleRate) duration=\(maxDurationMs): \(problems.joined(separator: "; "))"
                )
                break
            }
        }
        PropCheck.expectNoFailure(failure)

        var zeroRing = AudioPreRollRingBuffer(sampleRate: 16_000, maxDurationMs: 0)
        zeroRing.append([1, 2, 3])
        #expect(zeroRing.count == 0)
        #expect(zeroRing.snapshot().isEmpty)
        let defaultRing = AudioPreRollRingBuffer()
        #expect(defaultRing.capacitySamples == 4_000)
    }

    @Test("Golden LiveTurnBuffer scripted session snapshot")
    func goldenBufferFixture() {
        let buffer = LiveTurnBuffer()
        buffer.appendInput(text: "Hello ", turnId: 2, nowMs: 100, sourceLang: .en, targetLang: .th)
        buffer.appendOutput(text: "สวัสดี", turnId: 2, nowMs: 110, isFinal: true)
        buffer.appendOutput(text: "ครับ", turnId: 2, nowMs: 120, isFinal: false)
        buffer.setTurnIdentity(turnId: 2, turnSeq: 7, segmentId: "seg-a")
        buffer.setInputMetadata(
            turnId: 2,
            meta: LiveTurnInputMetadata(
                avgConfidence: 0.75,
                uncertainSpans: [UncertainSpan(start: 0, end: 5, text: "Hello", confidence: 0.5)],
                speakingRateWpm: 120,
                speakerId: " spk_1 ",
                speakerLabel: " May ",
                speakerColorIndex: 1,
                speakerVoiceStatus: .cloned
            ),
            nowMs: 130
        )
        buffer.appendInput(text: "Hi", turnId: 3, nowMs: 140, sourceLang: .en, targetLang: .th)
        buffer.appendOutput(text: "หวัดดี", turnId: 3, nowMs: 150, isFinal: true)

        func line(_ turn: LiveTurnSnapshot?) -> String {
            guard let turn else { return "nil" }
            let spans = (turn.uncertainSpans ?? []).map { "\($0.start)..<\($0.end):\($0.text)" }.joined(separator: ",")
            return [
                "id=\(turn.turnId)",
                "input=\(turn.input)",
                "provisional=\(turn.provisionalInput ?? "nil")",
                "committed=\(turn.committedText)",
                "volatile=\(turn.volatileTailText)",
                "output=\(turn.output)",
                "seq=\(turn.turnSeq.map(String.init) ?? "nil")",
                "seg=\(turn.segmentId ?? "nil")",
                "langs=\(turn.sourceLang?.rawValue ?? "nil")->\(turn.targetLang?.rawValue ?? "nil")",
                "conf=\(turn.avgConfidence.map { String(format: "%.2f", $0) } ?? "nil")",
                "spans=[\(spans)]",
                "wpm=\(turn.speakingRateWpm.map { String(format: "%.0f", $0) } ?? "nil")",
                "speaker=\(turn.speakerId ?? "nil")/\(turn.speakerLabel ?? "nil")/\(turn.speakerColorIndex.map(String.init) ?? "nil")/\(turn.speakerVoiceStatus?.rawValue ?? "nil")",
                "updated=\(String(format: "%.0f", turn.updatedAtMs))",
            ].joined(separator: " ")
        }

        let goldenBefore = """
        preview=\(line(buffer.getPreview()))
        turn2=\(line(buffer.getTurn(2)))
        active=\(buffer.getActiveTurns().map { "\($0.turnId)" }.joined(separator: ","))
        pendingOnly=\(buffer.hasPendingInputOnly())
        """
        let expectedBefore = """
        preview=id=2 input=Hello  provisional=nil committed=สวัสดี volatile=ครับ output=สวัสดีครับ seq=7 seg=seg-a langs=en->th conf=0.75 spans=[0..<5:Hello] wpm=120 speaker=spk_1/May/1/cloned updated=130
        turn2=id=2 input=Hello  provisional=nil committed=สวัสดี volatile=ครับ output=สวัสดีครับ seq=7 seg=seg-a langs=en->th conf=0.75 spans=[0..<5:Hello] wpm=120 speaker=spk_1/May/1/cloned updated=130
        active=2,3
        pendingOnly=false
        """
        #expect(goldenBefore == expectedBefore)

        let merged = buffer.completeTurnOrDrain(turnId: nil, drainWhenMissing: false)
        let goldenAfter = """
        merged=\(line(merged))
        empty=\(buffer.hasAnyContent)
        """
        let expectedAfter = """
        merged=id=3 input=Hello Hi provisional=nil committed=สวัสดีครับ หวัดดี volatile= output=สวัสดีครับ หวัดดี seq=nil seg=nil langs=nil->nil conf=0.75 spans=[0..<5:Hello] wpm=120 speaker=spk_1/May/1/cloned updated=150
        empty=false
        """
        #expect(goldenAfter == expectedAfter)
    }

    @Test("completeTurnOrDrain handles non-nil missing turn IDs with drainWhenMissing flip")
    func completeTurnOrDrainMissingIDBehavior() {
        let buffer = LiveTurnBuffer()
        buffer.appendInput(text: "one", turnId: 1, nowMs: 10)
        buffer.appendOutput(text: "uno", turnId: 1, nowMs: 20)
        buffer.appendInput(text: "two", turnId: 2, nowMs: 30)
        buffer.appendOutput(text: "dos", turnId: 2, nowMs: 40)

        // Missing non-nil turn with drainWhenMissing false returns an empty snapshot and keeps turns.
        let kept = buffer.completeTurnOrDrain(turnId: 99, drainWhenMissing: false)
        #expect(kept == LiveTurnSnapshot(turnId: 99, updatedAtMs: kept.updatedAtMs))
        #expect(kept.input.isEmpty)
        #expect(kept.output.isEmpty)
        #expect(kept.provisionalInput == nil)
        #expect(buffer.getTurn(1) != nil)
        #expect(buffer.getTurn(2) != nil)

        // Missing non-nil turn with drainWhenMissing true drains every buffered turn.
        let drained = buffer.completeTurnOrDrain(turnId: 99, drainWhenMissing: true)
        #expect(drained.turnId == 99)
        #expect(drained.input == "one two")
        #expect(drained.output == "uno dos")
        #expect(buffer.getTurn(1) == nil)
        #expect(buffer.getTurn(2) == nil)
        #expect(buffer.drainAll().isEmpty)

        // drainWhenMissing true on an empty buffer returns an empty snapshot with the requested id.
        let empty = buffer.completeTurnOrDrain(turnId: 42, drainWhenMissing: true)
        #expect(empty.turnId == 42)
        #expect(empty.input.isEmpty)
        #expect(empty.output.isEmpty)
    }

    @Test("Multi-turn drain aggregates finite confidences, newest WPM, and newest speaker tuple")
    func multiTurnMetadataPrecedence() {
        let buffer = LiveTurnBuffer()
        buffer.appendInput(text: "first", turnId: 1, nowMs: 10)
        buffer.setInputMetadata(
            turnId: 1,
            meta: LiveTurnInputMetadata(
                avgConfidence: 0.2,
                speakingRateWpm: 100,
                speakerId: "spk_1",
                speakerLabel: "One",
                speakerColorIndex: 1,
                speakerVoiceStatus: .preset
            ),
            nowMs: 11
        )
        buffer.appendOutput(text: "one", turnId: 1, nowMs: 12)

        buffer.appendInput(text: "second", turnId: 2, nowMs: 20)
        buffer.setInputMetadata(
            turnId: 2,
            meta: LiveTurnInputMetadata(
                avgConfidence: .nan,
                speakingRateWpm: 120,
                speakerLabel: "Two"
            ),
            nowMs: 21
        )
        buffer.appendOutput(text: "two", turnId: 2, nowMs: 22)

        buffer.appendInput(text: "third", turnId: 3, nowMs: 30)
        buffer.setInputMetadata(
            turnId: 3,
            meta: LiveTurnInputMetadata(
                avgConfidence: 0.8,
                speakingRateWpm: .nan
            ),
            nowMs: 31
        )
        buffer.appendOutput(text: "three", turnId: 3, nowMs: 32)

        let merged = buffer.completeTurnOrDrain(turnId: nil)
        #expect(merged.input == "first second third")
        // Non-finite confidence is ignored by setInputMetadata; average spans 0.2 and 0.8.
        #expect(merged.avgConfidence == 0.5)
        // Newest finite non-nil WPM (turn 2's 120) survives later nil/nonfinite values.
        #expect(merged.speakingRateWpm == 120)
        // Speaker tuple comes wholly from turn 2 (the newest turn carrying any speaker field).
        #expect(merged.speakerLabel == "Two")
        #expect(merged.speakerId == nil)
        #expect(merged.speakerColorIndex == nil)
        #expect(merged.speakerVoiceStatus == nil)
    }

    @Test("Multi-turn UTF-16 span cursor offsets account for trimmed provisional input and emoji")
    func multiTurnUTF16SpanCursorWithTrimmedProvisional() {
        let buffer = LiveTurnBuffer()

        // Turn 1: raw "  😀Hello  " + provisional " tail " -> combined "😀Hello tail" (12 UTF-16 units).
        buffer.appendInput(text: "  😀Hello  ", turnId: 1, nowMs: 10)
        buffer.setProvisionalInput(turnId: 1, text: " tail ", nowMs: 11)
        buffer.setInputMetadata(
            turnId: 1,
            meta: LiveTurnInputMetadata(
                uncertainSpans: [
                    UncertainSpan(start: 4, end: 9, text: "Hello", confidence: 0.2)
                ]
            ),
            nowMs: 12
        )
        buffer.appendOutput(text: "one", turnId: 1, nowMs: 13)

        // Turn 2: raw "  สวัสดี  " -> combined "สวัสดี" (6 units) at cursor offset 13.
        buffer.appendInput(text: "  สวัสดี  ", turnId: 2, nowMs: 20)
        buffer.setInputMetadata(
            turnId: 2,
            meta: LiveTurnInputMetadata(
                uncertainSpans: [
                    UncertainSpan(start: 2, end: 8, text: "สวัสดี", confidence: 0.3)
                ]
            ),
            nowMs: 21
        )
        buffer.appendOutput(text: "two", turnId: 2, nowMs: 22)

        // Turn 3: input empty, provisional "  😀Hi  " -> trimmed base "😀Hi" at offset 20.
        buffer.setProvisionalInput(turnId: 3, text: "  😀Hi  ", nowMs: 30)
        buffer.setInputMetadata(
            turnId: 3,
            meta: LiveTurnInputMetadata(
                uncertainSpans: [
                    UncertainSpan(start: 4, end: 6, text: "Hi", confidence: 0.4)
                ]
            ),
            nowMs: 31
        )
        buffer.appendOutput(text: "three", turnId: 3, nowMs: 32)

        let merged = buffer.completeTurnOrDrain(turnId: nil)
        #expect(merged.input == "😀Hello tail สวัสดี 😀Hi")
        #expect(merged.input.utf16.count == 24)
        let spans = merged.uncertainSpans ?? []
        #expect(spans.count == 3)
        #expect(spans.map(\.start) == [2, 13, 22])
        #expect(spans.map(\.end) == [7, 19, 24])
        #expect(spans.map(\.text) == ["Hello", "สวัสดี", "Hi"])
        let units = Array(merged.input.utf16)
        for span in spans {
            #expect(String(decoding: units[span.start..<span.end], as: UTF16.self) == span.text)
        }
    }

    @Test("Buffer evicts beyond 8 turns and touchTurn(0) wildcard refreshes survivors")
    func evictionAndTouchZeroWildcard() {
        let buffer = LiveTurnBuffer()
        for turnId in 1...10 {
            buffer.appendInput(text: "t\(turnId)", turnId: turnId, nowMs: Double(turnId * 10))
        }
        #expect(buffer.getTurn(1) == nil)
        #expect(buffer.getTurn(2) == nil)
        #expect(buffer.getTurn(3) != nil)
        #expect(buffer.getTurn(10) != nil)
        #expect(buffer.getActiveTurns().map(\.turnId) == [3, 4, 5, 6, 7, 8, 9, 10])

        // turn 0 is absent, so touchTurn(0) touches every buffered turn.
        buffer.touchTurn(0, nowMs: 500)
        for turnId in 3...10 {
            #expect(buffer.getTurn(turnId)?.updatedAtMs == 500)
        }

        // Explicit non-zero id only touches that turn.
        buffer.touchTurn(9, nowMs: 600)
        #expect(buffer.getTurn(8)?.updatedAtMs == 500)
        #expect(buffer.getTurn(9)?.updatedAtMs == 600)
        #expect(buffer.getTurn(10)?.updatedAtMs == 500)

        // Creating a turn when turn 0 exists touches only it, not the wildcard.
        let withZero = LiveTurnBuffer()
        withZero.appendInput(text: "zero", turnId: 0, nowMs: 1)
        withZero.appendInput(text: "one", turnId: 1, nowMs: 2)
        withZero.touchTurn(0, nowMs: 50)
        #expect(withZero.getTurn(0)?.updatedAtMs == 50)
        #expect(withZero.getTurn(1)?.updatedAtMs == 2)
    }

    @Test("AudioPreRollRingBuffer handles oversize chunks and NaN/negative configs")
    func preRollOversizeAndInvalidConfig() {
        var ring = AudioPreRollRingBuffer(sampleRate: 16_000, maxDurationMs: 10)
        #expect(ring.capacitySamples == 160)
        ring.append((0..<500).map { Float($0) })
        #expect(ring.count == 160)
        #expect(ring.snapshot() == (340..<500).map { Float($0) })

        var negativeRate = AudioPreRollRingBuffer(sampleRate: -10, maxDurationMs: 1_000)
        #expect(negativeRate.sampleRate == 1)
        #expect(negativeRate.capacitySamples == 1)
        negativeRate.append([1, 2, 3])
        #expect(negativeRate.snapshot() == [3])

        var nanConfig = AudioPreRollRingBuffer(sampleRate: .nan, maxDurationMs: .nan)
        #expect(nanConfig.sampleRate == 1)
        #expect(nanConfig.maxDurationMs == 0)
        #expect(nanConfig.capacitySamples == 0)
        nanConfig.append([1, 2, 3])
        #expect(nanConfig.snapshot().isEmpty)
    }
}
