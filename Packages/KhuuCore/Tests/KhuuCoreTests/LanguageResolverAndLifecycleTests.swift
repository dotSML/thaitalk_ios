import Foundation
import Testing
@testable import KhuuCore

@Suite("Language resolver and lifecycle hardening")
struct LanguageResolverAndLifecycleTests {
    @Test("Lifecycle reducer legacy default uses English partner language")
    func lifecycleLegacyDefaultPartner() {
        let reducer = LiveSessionLifecycleReducer()
        _ = reducer.apply(.start(mode: "auto"))
        _ = reducer.apply(.inputTranscript(turnId: 1, text: "Hello"))
        _ = reducer.apply(.outputTranscript(turnId: 1, text: "สวัสดี"))
        let result = reducer.apply(
            .turnComplete(turnId: 1, sourceLang: nil, targetLang: nil, speaker: nil)
        )
        let committed = result.snapshot.committed.last
        #expect(committed?.sourceLang == .en)
        #expect(committed?.targetLang == .th)
        #expect(result.snapshot.pendingPhonetics == [1])
        #expect(result.effects.contains("commit_turn"))
        #expect(result.effects.contains("start_phonetic"))
    }

    @Test("Lifecycle reducer honors Estonian partner language for Thai and Estonian directions")
    func lifecycleEstonianPartner() {
        let reducer = LiveSessionLifecycleReducer(partnerLang: .et)
        _ = reducer.apply(.start(mode: "auto"))
        _ = reducer.apply(.inputTranscript(turnId: 2, text: "Tere hommikust"))
        _ = reducer.apply(.outputTranscript(turnId: 2, text: "สวัสดีตอนเช้า"))
        let estonian = reducer.apply(
            .turnComplete(turnId: 2, sourceLang: nil, targetLang: nil, speaker: nil)
        ).snapshot.committed.last
        #expect(estonian?.sourceLang == .et)
        #expect(estonian?.targetLang == .th)

        _ = reducer.apply(.inputTranscript(turnId: 3, text: "สวัสดี"))
        _ = reducer.apply(.outputTranscript(turnId: 3, text: "Tere"))
        let thai = reducer.apply(
            .turnComplete(turnId: 3, sourceLang: nil, targetLang: nil, speaker: nil)
        ).snapshot.committed.last
        #expect(thai?.sourceLang == .th)
        #expect(thai?.targetLang == .et)
    }

    @Test("Lifecycle start event can override partner language without breaking defaults")
    func lifecycleStartOverride() {
        let reducer = LiveSessionLifecycleReducer()
        _ = reducer.apply(.start(mode: "manual", partnerLang: .et))
        _ = reducer.apply(.inputTranscript(turnId: 5, text: "Tere"))
        _ = reducer.apply(.outputTranscript(turnId: 5, text: "สวัสดี"))
        let committed = reducer.apply(
            .turnComplete(turnId: 5, sourceLang: nil, targetLang: nil, speaker: nil)
        ).snapshot.committed.last
        #expect(committed?.sourceLang == .et)
        #expect(committed?.targetLang == .th)

        // A later start without partnerLang keeps the configured language.
        let explicit = LiveSessionLifecycleReducer(partnerLang: .et)
        _ = explicit.apply(.start(mode: "auto"))
        _ = explicit.apply(.inputTranscript(turnId: 6, text: "Tere"))
        _ = explicit.apply(.outputTranscript(turnId: 6, text: "สวัสดี"))
        let kept = explicit.apply(
            .turnComplete(turnId: 6, sourceLang: nil, targetLang: nil, speaker: nil)
        ).snapshot.committed.last
        #expect(kept?.sourceLang == .et)
    }

    @Test("Lifecycle drained completion uses completed turnId instead of collapsing to zero")
    func lifecycleDrainedTurnId() {
        let reducer = LiveSessionLifecycleReducer()
        _ = reducer.apply(.start(mode: "manual"))
        _ = reducer.apply(.inputTranscript(turnId: 7, text: "Hello"))
        _ = reducer.apply(.outputTranscript(turnId: 7, text: "สวัสดี"))
        let result = reducer.apply(
            .turnComplete(turnId: nil, sourceLang: nil, targetLang: nil, speaker: nil)
        )
        let committed = result.snapshot.committed.last
        #expect(committed?.turnId == 7)
        #expect(result.snapshot.pendingPhonetics == [7])
        let phonetic = reducer.apply(.phoneticCompleted(turnId: 7, phonetic: "sa-wat-di"))
        #expect(phonetic.effects == ["phonetic_applied"])
        #expect(phonetic.snapshot.committed.last?.phonetic == "sa-wat-di")
    }

    @Test("Lifecycle ignores empty input and never commits empty turns")
    func lifecycleEmptyTurnAvoidance() {
        let reducer = LiveSessionLifecycleReducer()
        _ = reducer.apply(.start(mode: "auto"))
        let emptyInput = reducer.apply(.inputTranscript(turnId: 3, text: ""))
        #expect(emptyInput.effects == ["noop"])
        #expect(emptyInput.snapshot.buffered.isEmpty)

        let emptyComplete = reducer.apply(
            .turnComplete(turnId: 3, sourceLang: nil, targetLang: nil, speaker: nil)
        )
        #expect(emptyComplete.effects == ["drop_empty"])
        #expect(emptyComplete.snapshot.committed.isEmpty)
        #expect(emptyComplete.snapshot.pendingPhonetics.isEmpty)

        // Output containing only cleanable noise markers is also dropped.
        _ = reducer.apply(.inputTranscript(turnId: 4, text: "Hello"))
        _ = reducer.apply(.outputTranscript(turnId: 4, text: "<noise>"))
        let noiseComplete = reducer.apply(
            .turnComplete(turnId: 4, sourceLang: nil, targetLang: nil, speaker: nil)
        )
        #expect(noiseComplete.effects == ["drop_empty"])
        #expect(noiseComplete.snapshot.committed.isEmpty)
    }

    @Test("Thai with English loanwords stays Thai when partner is Estonian")
    func thaiEnglishLoanwordsWithEstonianPartner() {
        for text in ["ไป The Mall กัน", "for you นะ", "ไป Starbucks กันมั้ย"] {
            #expect(
                LiveTurnLanguageResolver.detectPrimaryLanguage(text, partner: .et) == .th,
                "Expected Thai for: \(text)"
            )
        }
        #expect(
            LiveTurnLanguageResolver.detectPrimaryLanguage("Tere hommikust", partner: .et) == .et
        )
    }

    @Test("Walkie text direction uses canonical script detector")
    func walkieCanonicalDetector() {
        let mixed = "ไป Starbucks กันมั้ย"
        #expect(LiveTurnLanguageResolver.detectPrimaryLanguage(mixed, partner: .et) == .th)
        let thai = WalkieLogic.resolveWalkieTextDirection(
            text: mixed,
            myLang: .en,
            partnerNonThaiLang: .et
        )
        #expect(thai.sourceLang == .th)
        #expect(thai.targetLang == .et)

        let estonian = WalkieLogic.resolveWalkieTextDirection(
            text: "Tere hommikust",
            myLang: .et,
            partnerNonThaiLang: .et
        )
        #expect(estonian.sourceLang == .et)
        #expect(estonian.targetLang == .th)

        // Thai digits/currency are not conversational letters.
        let numeric = WalkieLogic.resolveWalkieTextDirection(
            text: "๑๒๓",
            myLang: .en,
            partnerNonThaiLang: .et
        )
        #expect(numeric.sourceLang == .en)
        #expect(numeric.targetLang == .th)
    }

    @Test("Canonical resolver handles single-sided and non-Thai hints deterministically")
    func canonicalResolverHints() {
        let sourceOnly = LiveTurnLanguageResolver.resolveLanguages(
            input: "",
            output: "",
            hintSource: .et,
            hintTarget: nil,
            partner: .en,
            speaker: nil
        )
        #expect(sourceOnly.source == .en)
        #expect(sourceOnly.target == .th)

        let nonThaiPair = LiveTurnLanguageResolver.resolveLanguages(
            input: "Hello",
            output: "สวัสดี",
            hintSource: .et,
            hintTarget: .en,
            partner: .et,
            speaker: nil
        )
        // Non-Thai mismatched hint pairs normalize through script detection instead of
        // passing through arbitrary et->en directions.
        #expect(nonThaiPair.source == .et)
        #expect(nonThaiPair.target == .th)
    }
}
