import Foundation
import Testing
@testable import KhuuCore

@Suite("LiveSessionLifecycleReducer state-machine property invariants")
struct LiveSessionLifecyclePropertyTests {
    private static let sequenceSeed: UInt64 = 0x4C53_4C43_0000_0001

    private static func randomEvent(_ rng: inout SeededPRNG) -> LiveSessionLifecycleEvent {
        let turnId = rng.int(in: 0...5)
        let langs: [LanguageCode?] = [nil, .en, .et, .th]
        let speakers: [String?] = [nil, "auto", "en", "th", "et", "unknown"]
        switch rng.nextInt(11) {
        case 0, 1:
            return .start(mode: rng.pick(["auto", "manual", "idle", "bogus", ""]))
        case 2, 3:
            let text = rng.chance(1, outOf: 4) ? "" : PropGen.randomText(&rng, maxTokens: 5)
            return .inputTranscript(turnId: turnId, text: text)
        case 4:
            let text = rng.chance(1, outOf: 5) ? "" : PropGen.randomText(&rng, maxTokens: 4)
            return .interimTranscript(turnId: turnId, text: text)
        case 5, 6:
            let text = rng.chance(1, outOf: 5) ? "" : PropGen.randomText(&rng, maxTokens: 5)
            return .outputTranscript(turnId: turnId, text: text)
        case 7, 8:
            // Explicit turnIds only here; nil turnComplete is isolated in the BUG-001 regression.
            return .turnComplete(
                turnId: turnId,
                sourceLang: rng.pick(langs),
                targetLang: rng.pick(langs),
                speaker: rng.pick(speakers)
            )
        case 9:
            return .phoneticCompleted(turnId: turnId, phonetic: PropGen.randomText(&rng, maxTokens: 3))
        case 10:
            return rng.bool() ? .becameIdle : .stop
        default:
            return .stop
        }
    }

    @Test("Seeded lifecycle events keep mode, buffer, committed, phonetic, and effect invariants")
    func lifecycleInvariantsAcrossSeededSequences() {
        let seed = Self.sequenceSeed
        var rng = SeededPRNG(seed: seed)
        let reducer = LiveSessionLifecycleReducer()
        var events: [LiveSessionLifecycleEvent] = []
        var results: [LifecycleStepResult] = []
        var failure: String?
        var previous = reducer.snapshot()

        for step in 0..<1_200 {
            let event = Self.randomEvent(&rng)
            let result = reducer.apply(event)
            let before = previous
            let after = result.snapshot
            var problems: [String] = []

            if after != reducer.snapshot() {
                problems.append("returned snapshot differs from reducer.snapshot()")
            }
            if !["idle", "auto", "manual"].contains(after.mode) {
                problems.append("invalid mode \(after.mode)")
            }
            let bufferedIds = after.buffered.map(\.turnId)
            if Set(bufferedIds).count != bufferedIds.count {
                problems.append("duplicate buffered turnIds \(bufferedIds)")
            }
            for turn in after.buffered {
                let hasContent = !turn.input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    || !(turn.provisionalInput ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    || !turn.output.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                if !hasContent {
                    problems.append("buffered turn \(turn.turnId) has no visible content")
                    break
                }
            }
            for turn in after.committed {
                if turn.translatedText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    problems.append("committed turn \(turn.turnId) has empty translation")
                    break
                }
                if turn.originalText.isEmpty {
                    problems.append("committed turn \(turn.turnId) has empty originalText")
                    break
                }
                if turn.sourceLang == turn.targetLang {
                    problems.append("committed turn \(turn.turnId) has identical source/target \(turn.sourceLang.rawValue)")
                    break
                }
            }
            if after.pendingPhonetics != after.pendingPhonetics.sorted() {
                problems.append("pendingPhonetics not sorted \(after.pendingPhonetics)")
            }
            if Set(after.pendingPhonetics).count != after.pendingPhonetics.count {
                problems.append("pendingPhonetics has duplicates")
            }
            for pendingId in after.pendingPhonetics {
                let matching = after.committed.filter { $0.turnId == pendingId }
                if !matching.contains(where: { $0.targetLang == .th }) {
                    problems.append("pending phonetic \(pendingId) not backed by th committed turn")
                    break
                }
            }
            if after.latePhoneticsDropped < 0 {
                problems.append("negative latePhoneticsDropped")
            }

            func expectUnchanged(_ label: String) {
                if after != before { problems.append("\(label) mutated snapshot") }
            }

            switch event {
            case .start(let nextMode, _):
                if nextMode == "auto" || nextMode == "manual" {
                    if result.effects != ["session_started"] {
                        problems.append("start effects=\(result.effects)")
                    }
                    if after.mode != nextMode || !after.buffered.isEmpty || !after.committed.isEmpty
                        || !after.pendingPhonetics.isEmpty || after.latePhoneticsDropped != 0
                    {
                        problems.append("valid start did not reset state")
                    }
                } else {
                    if result.effects != ["noop"] { problems.append("invalid start effects=\(result.effects)") }
                    expectUnchanged("invalid start")
                }

            case .inputTranscript(_, let text):
                if before.mode == "idle" {
                    if result.effects != ["ignore_idle"] { problems.append("idle input effects=\(result.effects)") }
                    expectUnchanged("idle input")
                } else if text.isEmpty {
                    if result.effects != ["noop"] { problems.append("empty input effects=\(result.effects)") }
                    if after.mode != before.mode || after.committed != before.committed {
                        problems.append("empty input changed mode/committed")
                    }
                } else {
                    if result.effects != ["input_appended"] { problems.append("input effects=\(result.effects)") }
                    if after.mode != before.mode || after.committed != before.committed
                        || after.pendingPhonetics != before.pendingPhonetics
                    {
                        problems.append("input changed committed/pending/mode")
                    }
                }

            case .interimTranscript:
                if before.mode == "idle" {
                    if result.effects != ["ignore_idle"] { problems.append("idle interim effects=\(result.effects)") }
                    expectUnchanged("idle interim")
                } else {
                    if result.effects != ["interim_updated"] { problems.append("interim effects=\(result.effects)") }
                    if after.mode != before.mode || after.committed != before.committed
                        || after.pendingPhonetics != before.pendingPhonetics
                        || after.latePhoneticsDropped != before.latePhoneticsDropped
                    {
                        problems.append("interim changed mode/committed/pending/late")
                    }
                }

            case .outputTranscript(_, let text):
                if before.mode == "idle" {
                    if result.effects != ["ignore_idle"] { problems.append("idle output effects=\(result.effects)") }
                    expectUnchanged("idle output")
                } else if text.isEmpty {
                    if result.effects != ["noop"] { problems.append("empty output effects=\(result.effects)") }
                    if after.mode != before.mode || after.committed != before.committed {
                        problems.append("empty output changed mode/committed")
                    }
                } else {
                    if result.effects != ["output_appended"] { problems.append("output effects=\(result.effects)") }
                    if after.mode != before.mode || after.committed != before.committed
                        || after.pendingPhonetics != before.pendingPhonetics
                    {
                        problems.append("output changed committed/pending/mode")
                    }
                }

            case .turnComplete(let requestedId, _, _, _):
                if before.mode == "idle" {
                    if result.effects != ["ignore_idle"] { problems.append("idle complete effects=\(result.effects)") }
                    expectUnchanged("idle complete")
                } else if result.effects == ["drop_empty"] {
                    if after.committed != before.committed || after.pendingPhonetics != before.pendingPhonetics
                        || after.latePhoneticsDropped != before.latePhoneticsDropped
                    {
                        problems.append("drop_empty changed committed/pending/late")
                    }
                } else if result.effects.first == "commit_turn" {
                    if after.committed.count != before.committed.count + 1 {
                        problems.append("commit did not append exactly one committed turn")
                    } else if let committed = after.committed.last {
                        if let requestedId, committed.turnId != requestedId {
                            problems.append("explicit turnId \(requestedId) committed as \(committed.turnId)")
                        }
                        let expectedEffects = committed.targetLang == .th ? ["commit_turn", "start_phonetic"] : ["commit_turn"]
                        if result.effects != expectedEffects {
                            problems.append("commit effects=\(result.effects) expected=\(expectedEffects)")
                        }
                        if committed.targetLang == .th && !after.pendingPhonetics.contains(committed.turnId) {
                            problems.append("th commit missing from pendingPhonetics")
                        }
                        if committed.targetLang != .th && after.pendingPhonetics.contains(committed.turnId)
                            && !before.pendingPhonetics.contains(committed.turnId)
                        {
                            problems.append("non-th commit inserted into pendingPhonetics")
                        }
                    }
                    if after.mode != before.mode || after.buffered.count > before.buffered.count {
                        problems.append("complete changed mode or grew buffered list")
                    }
                } else {
                    problems.append("unexpected complete effects \(result.effects)")
                }

            case .phoneticCompleted(let turnId, let phonetic):
                if before.pendingPhonetics.contains(turnId) {
                    if result.effects != ["phonetic_applied"] {
                        problems.append("phonetic applied effects=\(result.effects)")
                    }
                    if after.pendingPhonetics != before.pendingPhonetics.filter({ $0 != turnId }) {
                        problems.append("pendingPhonetics not updated")
                    }
                    if after.latePhoneticsDropped != before.latePhoneticsDropped {
                        problems.append("applied phonetic changed late count")
                    }
                    if let index = after.committed.firstIndex(where: { $0.turnId == turnId }) {
                        if after.committed[index].phonetic != phonetic {
                            problems.append("phonetic not stored on committed turn")
                        }
                        if Array(after.committed.enumerated().filter { $0.offset != index }.map(\.element))
                            != Array(before.committed.enumerated().filter { $0.offset != index }.map(\.element))
                        {
                            problems.append("unrelated committed turns changed")
                        }
                    } else {
                        problems.append("pending phonetic has no committed turn")
                    }
                } else {
                    if result.effects != ["phonetic_dropped"] {
                        problems.append("phonetic dropped effects=\(result.effects)")
                    }
                    if after.latePhoneticsDropped != before.latePhoneticsDropped + 1 {
                        problems.append("latePhoneticsDropped did not increment")
                    }
                    if after.committed != before.committed || after.pendingPhonetics != before.pendingPhonetics {
                        problems.append("dropped phonetic mutated committed/pending")
                    }
                }

            case .becameIdle:
                if before.mode == "idle" {
                    if result.effects != ["noop"] { problems.append("idle becameIdle effects=\(result.effects)") }
                    expectUnchanged("becameIdle idle")
                } else {
                    let cancelled = before.pendingPhonetics.count
                    let expected = ["clear_interim", "cancel_phonetic:\(cancelled)", "became_idle"]
                    if result.effects != expected { problems.append("becameIdle effects=\(result.effects) expected=\(expected)") }
                    if after.mode != "idle" || !after.buffered.isEmpty || !after.pendingPhonetics.isEmpty {
                        problems.append("becameIdle did not clear buffered/pending")
                    }
                    if after.committed != before.committed || after.latePhoneticsDropped != before.latePhoneticsDropped {
                        problems.append("becameIdle changed committed/late")
                    }
                }

            case .stop:
                if before.mode == "idle" {
                    if result.effects != ["noop"] { problems.append("idle stop effects=\(result.effects)") }
                    expectUnchanged("stop idle")
                } else {
                    let expected = [
                        "discard_buffered:\(before.buffered.count)",
                        "cancel_phonetic:\(before.pendingPhonetics.count)",
                        "stop_live",
                    ]
                    if result.effects != expected { problems.append("stop effects=\(result.effects) expected=\(expected)") }
                    if after.mode != "idle" || !after.buffered.isEmpty || !after.pendingPhonetics.isEmpty {
                        problems.append("stop did not clear buffered/pending")
                    }
                    if after.committed != before.committed || after.latePhoneticsDropped != before.latePhoneticsDropped {
                        problems.append("stop changed committed/late")
                    }
                }
            }

            events.append(event)
            results.append(result)
            previous = after

            if !problems.isEmpty {
                failure = PropCheck.message(
                    seed: seed,
                    step: step,
                    "event=\(PropGen.preview(event)): \(problems.joined(separator: "; "))"
                )
                break
            }
        }
        PropCheck.expectNoFailure(failure)

        // Same seed/events on a fresh reducer must produce byte-for-byte identical results.
        let replay = LiveSessionLifecycleReducer()
        var replayFailure: String?
        for (index, event) in events.enumerated() {
            let replayed = replay.apply(event)
            if replayed != results[index] {
                replayFailure = PropCheck.message(
                    seed: seed,
                    step: index,
                    "replay diverged for event \(PropGen.preview(event))"
                )
                break
            }
        }
        PropCheck.expectNoFailure(replayFailure)
    }

    @Test("Golden live session lifecycle fixture")
    func goldenLifecycleFixture() {
        let reducer = LiveSessionLifecycleReducer()
        func describe(_ result: LifecycleStepResult) -> String {
            let buffered = result.snapshot.buffered.map { turn in
                "\(turn.turnId){in=\(turn.input)|prov=\(turn.provisionalInput ?? "nil")|out=\(turn.output)}"
            }.joined(separator: ",")
            let committed = result.snapshot.committed.map { turn in
                "\(turn.turnId){orig=\(turn.originalText)|trans=\(turn.translatedText)|\(turn.sourceLang.rawValue)->\(turn.targetLang.rawValue)|phon=\(turn.phonetic ?? "nil")}"
            }.joined(separator: ",")
            return [
                "mode=\(result.snapshot.mode)",
                "buffered=[\(buffered)]",
                "committed=[\(committed)]",
                "pending=\(result.snapshot.pendingPhonetics)",
                "late=\(result.snapshot.latePhoneticsDropped)",
                "effects=\(result.effects)",
            ].joined(separator: " ")
        }

        let events: [LiveSessionLifecycleEvent] = [
            .inputTranscript(turnId: 1, text: "ignored"),
            .start(mode: "auto"),
            .inputTranscript(turnId: 1, text: "Hello <noise> world"),
            .interimTranscript(turnId: 1, text: "Hello"),
            .outputTranscript(turnId: 1, text: "สวัสดี"),
            .outputTranscript(turnId: 1, text: "ครับ"),
            .turnComplete(turnId: 1, sourceLang: .en, targetLang: .th, speaker: nil),
            .phoneticCompleted(turnId: 1, phonetic: "sawatdee"),
            .phoneticCompleted(turnId: 1, phonetic: "late"),
            .inputTranscript(turnId: 2, text: "Hi"),
            .outputTranscript(turnId: 2, text: "หวัดดี"),
            .turnComplete(turnId: 2, sourceLang: nil, targetLang: nil, speaker: "en"),
            .becameIdle,
            .stop,
            .start(mode: "manual"),
            .stop,
        ]
        let lines = events.map { describe(reducer.apply($0)) }
        let golden = lines.joined(separator: "\n")

        let expected = """
        mode=idle buffered=[] committed=[] pending=[] late=0 effects=["ignore_idle"]
        mode=auto buffered=[] committed=[] pending=[] late=0 effects=["session_started"]
        mode=auto buffered=[1{in=Hello <noise> world|prov=nil|out=}] committed=[] pending=[] late=0 effects=["input_appended"]
        mode=auto buffered=[1{in=Hello <noise> world|prov=Hello|out=}] committed=[] pending=[] late=0 effects=["interim_updated"]
        mode=auto buffered=[1{in=Hello <noise> world|prov=Hello|out=สวัสดี}] committed=[] pending=[] late=0 effects=["output_appended"]
        mode=auto buffered=[1{in=Hello <noise> world|prov=Hello|out=สวัสดีครับ}] committed=[] pending=[] late=0 effects=["output_appended"]
        mode=auto buffered=[] committed=[1{orig=Hello world|trans=สวัสดีครับ|en->th|phon=nil}] pending=[1] late=0 effects=["commit_turn", "start_phonetic"]
        mode=auto buffered=[] committed=[1{orig=Hello world|trans=สวัสดีครับ|en->th|phon=sawatdee}] pending=[] late=0 effects=["phonetic_applied"]
        mode=auto buffered=[] committed=[1{orig=Hello world|trans=สวัสดีครับ|en->th|phon=sawatdee}] pending=[] late=1 effects=["phonetic_dropped"]
        mode=auto buffered=[2{in=Hi|prov=nil|out=}] committed=[1{orig=Hello world|trans=สวัสดีครับ|en->th|phon=sawatdee}] pending=[] late=1 effects=["input_appended"]
        mode=auto buffered=[2{in=Hi|prov=nil|out=หวัดดี}] committed=[1{orig=Hello world|trans=สวัสดีครับ|en->th|phon=sawatdee}] pending=[] late=1 effects=["output_appended"]
        mode=auto buffered=[] committed=[1{orig=Hello world|trans=สวัสดีครับ|en->th|phon=sawatdee},2{orig=Hi|trans=หวัดดี|en->th|phon=nil}] pending=[2] late=1 effects=["commit_turn", "start_phonetic"]
        mode=idle buffered=[] committed=[1{orig=Hello world|trans=สวัสดีครับ|en->th|phon=sawatdee},2{orig=Hi|trans=หวัดดี|en->th|phon=nil}] pending=[] late=1 effects=["clear_interim", "cancel_phonetic:1", "became_idle"]
        mode=idle buffered=[] committed=[1{orig=Hello world|trans=สวัสดีครับ|en->th|phon=sawatdee},2{orig=Hi|trans=หวัดดี|en->th|phon=nil}] pending=[] late=1 effects=["noop"]
        mode=manual buffered=[] committed=[] pending=[] late=0 effects=["session_started"]
        mode=idle buffered=[] committed=[] pending=[] late=0 effects=["discard_buffered:0", "cancel_phonetic:0", "stop_live"]
        """
        #expect(golden == expected)
    }
}
