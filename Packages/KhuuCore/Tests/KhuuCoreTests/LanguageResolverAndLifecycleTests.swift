import Foundation
import Testing
@testable import KhuuCore

@Suite("Language resolver and lifecycle hardening")
struct LanguageResolverAndLifecycleTests {
    private enum LifecycleCompleteTurn {
        case eventTurn
        case explicit(Int?)
    }

    private func applyLifecycleTurn(
        _ reducer: LiveSessionLifecycleReducer,
        start: (mode: String, partnerLang: PartnerLanguage?)? = ("auto", nil),
        eventTurnId: Int,
        input: String,
        output: String,
        completeTurn: LifecycleCompleteTurn = .eventTurn
    ) -> LifecycleStepResult {
        if let start {
            _ = reducer.apply(.start(mode: start.mode, partnerLang: start.partnerLang))
        }
        _ = reducer.apply(.inputTranscript(turnId: eventTurnId, text: input))
        _ = reducer.apply(.outputTranscript(turnId: eventTurnId, text: output))
        let completeTurnId: Int?
        switch completeTurn {
        case .eventTurn:
            completeTurnId = eventTurnId
        case .explicit(let turnId):
            completeTurnId = turnId
        }
        return reducer.apply(
            .turnComplete(
                turnId: completeTurnId,
                sourceLang: nil,
                targetLang: nil,
                speaker: nil
            )
        )
    }

    @Test("Lifecycle reducer legacy default uses English partner language")
    func lifecycleLegacyDefaultPartner() {
        let reducer = LiveSessionLifecycleReducer()
        let result = applyLifecycleTurn(
            reducer,
            eventTurnId: 1,
            input: "Hello",
            output: "สวัสดี"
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
        let estonian = applyLifecycleTurn(
            reducer,
            eventTurnId: 2,
            input: "Tere hommikust",
            output: "สวัสดีตอนเช้า"
        ).snapshot.committed.last
        #expect(estonian?.sourceLang == .et)
        #expect(estonian?.targetLang == .th)

        let thai = applyLifecycleTurn(
            reducer,
            start: nil,
            eventTurnId: 3,
            input: "สวัสดี",
            output: "Tere"
        ).snapshot.committed.last
        #expect(thai?.sourceLang == .th)
        #expect(thai?.targetLang == .et)
    }

    @Test("Lifecycle start event can override partner language without breaking defaults")
    func lifecycleStartOverride() {
        let reducer = LiveSessionLifecycleReducer()
        let committed = applyLifecycleTurn(
            reducer,
            start: (mode: "manual", partnerLang: .et),
            eventTurnId: 5,
            input: "Tere",
            output: "สวัสดี"
        ).snapshot.committed.last
        #expect(committed?.sourceLang == .et)
        #expect(committed?.targetLang == .th)

        // A later start without partnerLang keeps the configured language.
        let explicit = LiveSessionLifecycleReducer(partnerLang: .et)
        let kept = applyLifecycleTurn(
            explicit,
            eventTurnId: 6,
            input: "Tere",
            output: "สวัสดี"
        ).snapshot.committed.last
        #expect(kept?.sourceLang == .et)
    }

    @Test("Lifecycle drained completion uses completed turnId instead of collapsing to zero")
    func lifecycleDrainedTurnId() {
        let reducer = LiveSessionLifecycleReducer()
        let result = applyLifecycleTurn(
            reducer,
            start: (mode: "manual", partnerLang: nil),
            eventTurnId: 7,
            input: "Hello",
            output: "สวัสดี",
            completeTurn: .explicit(nil)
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
        // Complete distinct metadata hint pairs are trusted as-is when both sides are
        // non-Thai (et->en pair preserved instead of falling through to script detection).
        #expect(nonThaiPair.source == .et)
        #expect(nonThaiPair.target == .en)
    }

    @Test("Single-sided hints are ignored when script evidence exists; both hints must be distinct")
    func completeHintPairRequirement() {
        let ignoredSingle = LiveTurnLanguageResolver.resolveLanguages(
            input: "Hello",
            output: "สวัสดี",
            hintSource: .th,
            hintTarget: nil,
            partner: .en,
            speaker: nil
        )
        #expect(ignoredSingle.source == .en)
        #expect(ignoredSingle.target == .th)

        let ignoredTargetSingle = LiveTurnLanguageResolver.resolveLanguages(
            input: "Hello",
            output: "สวัสดี",
            hintSource: nil,
            hintTarget: .th,
            partner: .en,
            speaker: nil
        )
        #expect(ignoredTargetSingle.source == .en)
        #expect(ignoredTargetSingle.target == .th)

        let distinctThaiPair = LiveTurnLanguageResolver.resolveLanguages(
            input: "ignored",
            output: "ignored",
            hintSource: .en,
            hintTarget: .th,
            partner: .et,
            speaker: nil
        )
        #expect(distinctThaiPair.source == .et)
        #expect(distinctThaiPair.target == .th)
    }

    @Test("Latin scalar classification matches the narrow TS liveTranscriptLogic set")
    func narrowLatinScalarClassification() {
        // Non-Estonian Latin diacritics (é/ñ) are ignored like TS LATIN_CHAR_REGEX.
        #expect(LiveTurnLanguageResolver.detectPrimaryLanguage("กé", partner: .en) == .th)
        #expect(LiveTurnLanguageResolver.detectPrimaryLanguage("Töö öö õõ üü ก", partner: .et) == .et)
        #expect(LiveTurnLanguageResolver.hasLetters("กé"))
        #expect(!LiveTurnLanguageResolver.hasLetters("éñ ฿๕๐"))
    }
}

@Suite("Speaker memory correction pair extraction and Thai vocabulary safety")
struct SpeakerMemoryCorrectionPairTests {
    @Test("extractCorrectionPair isolates the narrowest changed word or phrase")
    func correctionPairIsolation() {
        func expectPair(original: String, corrected: String, heard: String, meant: String) {
            let pair = SpeakerMemoryLogic.extractCorrectionPair(
                originalText: original,
                correctedText: corrected
            )
            #expect(pair?.heard == heard)
            #expect(pair?.meant == meant)
        }

        expectPair(
            original: "Hey Laura, are you ready?",
            corrected: "Hey Laur, are you ready?",
            heard: "Laura",
            meant: "Laur"
        )

        expectPair(
            original: "Let us eat at Tonkatsu",
            corrected: "Let us eat at Thonglor",
            heard: "Tonkatsu",
            meant: "Thonglor"
        )

        expectPair(
            original: "พอยหิวไหม",
            corrected: "พลอยหิวไหม",
            heard: "พอย",
            meant: "พลอย"
        )

        expectPair(
            original: "วันนี้ตอนเย็นเราไปกินข้าวแถวทองหล่อกับพอยกันไหมเธอ",
            corrected: "วันนี้ตอนเย็นเราไปกินข้าวแถวทองหล่อกับพลอยกันไหมเธอ",
            heard: "พอย",
            meant: "พลอย"
        )

        expectPair(
            original: "ไปทองรอกันไหม",
            corrected: "ไปทองหล่อกันไหม",
            heard: "ทองรอ",
            meant: "ทองหล่อ"
        )

        #expect(SpeakerMemoryLogic.extractCorrectionPair(originalText: "Same sentence", correctedText: "same sentence") == nil)
        #expect(SpeakerMemoryLogic.extractCorrectionPair(originalText: "...", correctedText: "?") == nil)
        #expect(SpeakerMemoryLogic.extractCorrectionPair(originalText: "Hello!", correctedText: "Hello?") == nil)
    }

    @Test("unspaced Thai sentences are never promoted into vocabulary or ASR context terms")
    func thaiSentencesRejectedFromVocabulary() {
        let sentence = "เราไปกินข้าวกันที่ร้านนะครับ"
        #expect(sentence.unicodeScalars.count > 16)
        let shortSentence = "กินข้าวหรือยัง"
        #expect(shortSentence.unicodeScalars.count <= 16)

        let record = SpeakerMemoryLogic.recordCorrection(
            SpeakerMemoryLogic.createEmptySpeakerMemory(),
            heard: "wrong",
            meant: sentence,
            lang: .th
        )
        #expect(record.vocabulary.isEmpty)
        #expect(record.corrections.first?.meant == sentence)

        let added = SpeakerMemoryLogic.addVocabularyTerm(
            SpeakerMemoryLogic.createEmptySpeakerMemory(),
            sentence
        )
        #expect(added.vocabulary.isEmpty)

        let shortContext = SpeakerMemoryLogic.recordCorrection(
            SpeakerMemoryLogic.createEmptySpeakerMemory(),
            heard: "wrong",
            meant: shortSentence,
            lang: .th
        )
        #expect(shortContext.vocabulary.isEmpty)
        #expect(SpeakerMemoryLogic.addVocabularyTerm(SpeakerMemoryLogic.createEmptySpeakerMemory(), shortSentence).vocabulary.isEmpty)

        let legacy = SpeakerMemory(
            vocabulary: [sentence, "Khao Soi"],
            corrections: [LearnedCorrection(id: "c1", heard: "wrong", meant: sentence, lang: .th)]
        )
        let extracted = SpeakerMemoryLogic.extractLearnedVocabForAsr(legacy)
        #expect(!extracted.contains(sentence))
        #expect(extracted.contains("Khao Soi"))

        // Short single Thai terms remain valid vocabulary.
        let short = SpeakerMemoryLogic.recordCorrection(
            SpeakerMemoryLogic.createEmptySpeakerMemory(),
            heard: "Sawasdee",
            meant: "ส้มตำ",
            lang: .th
        )
        #expect(short.vocabulary == ["ส้มตำ"])
    }

    @Test("Thai correction extraction backs off combining marks and expands to word boundaries")
    func thaiCombiningBackoffAndBoundaryExpansion() {
        // Common prefix stops before differing tone marks; combining-prefix backoff restores both marks.
        let prefixMark = SpeakerMemoryLogic.extractCorrectionPair(
            originalText: "ก่",
            correctedText: "ก้"
        )
        #expect(prefixMark?.heard == "ก่")
        #expect(prefixMark?.meant == "ก้")

        // Common suffix starts on a combining tone mark; suffix backoff keeps the full syllable.
        let suffixMark = SpeakerMemoryLogic.extractCorrectionPair(
            originalText: "ก่า",
            correctedText: "ข่า"
        )
        #expect(suffixMark?.heard == "ก่า")
        #expect(suffixMark?.meant == "ข่า")

        let suffixMarkTwo = SpeakerMemoryLogic.extractCorrectionPair(
            originalText: "ก่ะ",
            correctedText: "ข่ะ"
        )
        #expect(suffixMarkTwo?.heard == "ก่ะ")
        #expect(suffixMarkTwo?.meant == "ข่ะ")

        // Left/right expansion walks back to a Thai boundary then forward until both sides align.
        let expanded = SpeakerMemoryLogic.extractCorrectionPair(
            originalText: "กับพอย",
            correctedText: "กับพลอย"
        )
        #expect(expanded?.heard == "พอย")
        #expect(expanded?.meant == "พลอย")

        let compound = SpeakerMemoryLogic.extractCorrectionPair(
            originalText: "ไปทองรอกันไหม",
            correctedText: "ไปทองหล่อกันไหม"
        )
        #expect(compound?.heard == "ทองรอ")
        #expect(compound?.meant == "ทองหล่อ")
    }

    @Test("narrowSharedThaiAffixes strips repeated shared prefix words and stops before emptying")
    func thaiSharedPrefixNarrowing() {
        let twoPrefixes = SpeakerMemoryLogic.extractCorrectionPair(
            originalText: "กับตอนก",
            correctedText: "กับตอนข"
        )
        #expect(twoPrefixes?.heard == "ก")
        #expect(twoPrefixes?.meant == "ข")

        let prefixAndPhrase = SpeakerMemoryLogic.extractCorrectionPair(
            originalText: "กับตอนทองรอ",
            correctedText: "กับตอนทองหล่อ"
        )
        #expect(prefixAndPhrase?.heard == "ทองรอ")
        #expect(prefixAndPhrase?.meant == "ทองหล่อ")

        let singlePrefix = SpeakerMemoryLogic.extractCorrectionPair(
            originalText: "กับก",
            correctedText: "กับข"
        )
        #expect(singlePrefix?.heard == "ก")
        #expect(singlePrefix?.meant == "ข")

        // Stripping requires both sides to be longer than the prefix word ("h.count > w.count").
        let wouldEmpty = SpeakerMemoryLogic.extractCorrectionPair(
            originalText: "กับ",
            correctedText: "กับข"
        )
        #expect(wouldEmpty?.heard == "กับ")
        #expect(wouldEmpty?.meant == "กับข")
    }
}
