import Foundation
import Testing
@testable import KhuuCore

@Suite("KhuuCore defensive parsing and overflow safety")
struct DefensiveParsingTests {
    @Test("UncertainTextSegmenter tolerates Int.min/Int.max span bounds without trapping")
    func segmenterExtremeBounds() {
        let text = "Hello world"
        let spans = [
            UncertainSpan(start: Int.min, end: Int.max, text: "world", confidence: 0.2),
            UncertainSpan(start: Int.max, end: Int.min, text: "Hello", confidence: 0.1),
        ]
        let segments = UncertainTextSegmenter.segment(text: text, spans: spans)
        #expect(segments.map(\.text).joined() == text)
        #expect(segments.contains { $0.span != nil })
    }

    @Test("LiveTurnBuffer clamps extreme uncertain span offsets while merging drained turns")
    func liveTurnBufferExtremeSpanBounds() {
        let buffer = LiveTurnBuffer()
        let extreme = UncertainSpan(start: Int.min, end: Int.max, text: "Hello", confidence: 0.2)
        for turnId in [1, 2] {
            buffer.appendInput(text: "  Hello", turnId: turnId)
            buffer.setInputMetadata(
                turnId: turnId,
                meta: LiveTurnInputMetadata(uncertainSpans: [extreme])
            )
            buffer.appendOutput(text: "Hi", turnId: turnId)
        }
        let completed = buffer.completeTurnOrDrain(turnId: nil)
        let length = completed.input.utf16.count
        for span in completed.uncertainSpans ?? [] {
            #expect(span.start >= 0)
            #expect(span.end >= span.start)
            #expect(span.end <= length)
        }
    }

    @Test("UserSettings decodes invalid enum/type fields per-field instead of resetting the file")
    func userSettingsTolerantDecode() throws {
        let json = Data(#"""
        {
          "partnerLanguage": "xx",
          "enSpeakerGender": "unknown",
          "defaultTone": 42,
          "liveModel": "unknown-model",
          "liveTts": "unknown-tts",
          "appearance": "not-a-theme",
          "gatheringMode": "not-a-bool",
          "enSpeakerName": "Laur"
        }
        """#.utf8)
        let settings = try JSONDecoder().decode(UserSettings.self, from: json)
        #expect(settings.partnerLanguage == .en)
        #expect(settings.enSpeakerGender == .male)
        #expect(settings.defaultTone == .couple)
        #expect(settings.liveModel == .sonioxGeminiPolish)
        #expect(settings.appearance == .system)
        #expect(settings.gatheringMode == false)
        #expect(settings.enSpeakerName == "Laur")
    }

    @Test("ConversationTurn and UncertainSpan tolerate malformed persisted fields")
    func conversationTurnTolerantDecode() throws {
        let json = Data(#"""
        {
          "id": "t1",
          "speaker": "bad",
          "sourceLang": "th",
          "targetLang": "bad",
          "originalText": "สวัสดี",
          "translatedText": 17,
          "alternatives": "nope",
          "tone": "unknown",
          "timestamp": "yesterday",
          "uncertainSpans": [
            {"start": "bad", "end": null, "text": 9, "confidence": "bad"}
          ]
        }
        """#.utf8)
        let turn = try JSONDecoder().decode(ConversationTurn.self, from: json)
        #expect(turn.id == "t1")
        #expect(turn.sourceLang == .th)
        #expect(turn.targetLang == .en)
        #expect(turn.speaker == .th)
        #expect(turn.originalText == "สวัสดี")
        #expect(turn.translatedText == "")
        #expect(turn.alternatives == [])
        #expect(turn.tone == .couple)
        #expect(turn.uncertainSpans?.count == 1)
        #expect(turn.uncertainSpans?.first?.start == 0)
        #expect(turn.uncertainSpans?.first?.confidence == 0)
    }
}

@Suite("LiveTurnLanguageResolver wrapper and marker characterization")
struct LiveTurnLanguageResolverCharacterizationTests {
    @Test("resolve concatenates provisional input and honors activeManualSpeaker precedence")
    func resolveWrapperProvisionalAndManualSpeaker() {
        let snapshot = LiveTurnSnapshot(
            turnId: 1,
            input: "Hello",
            provisionalInput: "สวัสดีครับ",
            output: "Hi"
        )
        // Combined input is Thai-dominant, so detection resolves Thai -> partner.
        let resolved = LiveTurnLanguageResolver.resolve(snapshot, partnerLang: .en)
        #expect(resolved.sourceLang == .th)
        #expect(resolved.targetLang == .en)
        #expect(resolved.input == "Hello")
        #expect(resolved.provisionalInput == "สวัสดีครับ")

        // Without provisional input the same snapshot detects English input.
        var withoutProvisional = snapshot
        withoutProvisional.provisionalInput = nil
        let sourceOnly = LiveTurnLanguageResolver.resolve(withoutProvisional, partnerLang: .en)
        #expect(sourceOnly.sourceLang == .en)
        #expect(sourceOnly.targetLang == .th)

        // Manual speaker overrides hints and detection; partner .th normalizes to .en.
        let manualEt = LiveTurnLanguageResolver.resolve(
            snapshot,
            partnerLang: .en,
            activeManualSpeaker: .et
        )
        #expect(manualEt.sourceLang == .et)
        #expect(manualEt.targetLang == .th)

        let manualTh = LiveTurnLanguageResolver.resolve(
            snapshot,
            partnerLang: .th,
            activeManualSpeaker: .th
        )
        #expect(manualTh.sourceLang == .th)
        #expect(manualTh.targetLang == .en)

        // Complete distinct non-Thai hint pairs are preserved over detection.
        var hinated = snapshot
        hinated.sourceLang = .en
        hinated.targetLang = .et
        let hintResolved = LiveTurnLanguageResolver.resolve(hinated, partnerLang: .et)
        #expect(hintResolved.sourceLang == .en)
        #expect(hintResolved.targetLang == .et)

        // Manual speaker still overrides complete hints.
        let manualOverHints = LiveTurnLanguageResolver.resolve(
            hinated,
            partnerLang: .et,
            activeManualSpeaker: .et
        )
        #expect(manualOverHints.sourceLang == .et)
        #expect(manualOverHints.targetLang == .th)

        // Distinct Thai pair normalizes its non-Thai side to the partner language.
        var thaiHint = snapshot
        thaiHint.sourceLang = .en
        thaiHint.targetLang = .th
        let thaiHintResolved = LiveTurnLanguageResolver.resolve(thaiHint, partnerLang: .et)
        #expect(thaiHintResolved.sourceLang == .et)
        #expect(thaiHintResolved.targetLang == .th)
    }

    @Test("Single-sided hints apply only as a last resort when both texts lack letters")
    func singleSidedHintFallbackMatrix() {
        let noLettersInput = "12345 !!!"
        let noLettersOutput = "67890 ???"

        let sourceThai = LiveTurnLanguageResolver.resolveLanguages(
            input: noLettersInput,
            output: noLettersOutput,
            hintSource: .th,
            hintTarget: nil,
            partner: .et,
            speaker: nil
        )
        #expect(sourceThai.source == .th)
        #expect(sourceThai.target == .et)

        let sourceEnglish = LiveTurnLanguageResolver.resolveLanguages(
            input: noLettersInput,
            output: noLettersOutput,
            hintSource: .en,
            hintTarget: nil,
            partner: .et,
            speaker: nil
        )
        #expect(sourceEnglish.source == .et)
        #expect(sourceEnglish.target == .th)

        let targetThai = LiveTurnLanguageResolver.resolveLanguages(
            input: noLettersInput,
            output: noLettersOutput,
            hintSource: nil,
            hintTarget: .th,
            partner: .en,
            speaker: nil
        )
        #expect(targetThai.source == .en)
        #expect(targetThai.target == .th)

        let targetEstonian = LiveTurnLanguageResolver.resolveLanguages(
            input: noLettersInput,
            output: noLettersOutput,
            hintSource: nil,
            hintTarget: .et,
            partner: .en,
            speaker: nil
        )
        #expect(targetEstonian.source == .th)
        #expect(targetEstonian.target == .en)

        // When any script evidence exists, a single-sided hint is ignored.
        let ignored = LiveTurnLanguageResolver.resolveLanguages(
            input: "Hello",
            output: "12345",
            hintSource: .th,
            hintTarget: nil,
            partner: .en,
            speaker: nil
        )
        #expect(ignored.source == .en)
        #expect(ignored.target == .th)
    }

    @Test("Complete non-Thai hint pairs are preserved as-is")
    func completeNonThaiHintPairPreserved() {
        let etEn = LiveTurnLanguageResolver.resolveLanguages(
            input: "Hello",
            output: "สวัสดี",
            hintSource: .et,
            hintTarget: .en,
            partner: .th,
            speaker: nil
        )
        #expect(etEn.source == .et)
        #expect(etEn.target == .en)

        let enEt = LiveTurnLanguageResolver.resolveLanguages(
            input: "Hello",
            output: "สวัสดี",
            hintSource: .en,
            hintTarget: .et,
            partner: .en,
            speaker: nil
        )
        #expect(enEt.source == .en)
        #expect(enEt.target == .et)
    }

    @Test("Thai grammar-marker tie breaks respect English/Estonian function words and exclusions")
    func detectPrimaryLanguageMarkerAndExclusions() {
        // Tie: Thai grammar marker alone keeps Thai unless partner function words appear.
        #expect(LiveTurnLanguageResolver.detectPrimaryLanguage("นะ go", partner: .en) == .th)
        #expect(LiveTurnLanguageResolver.detectPrimaryLanguage("นะ is", partner: .en) == .en)
        #expect(LiveTurnLanguageResolver.detectPrimaryLanguage("นะ the", partner: .en) == .en)
        #expect(LiveTurnLanguageResolver.detectPrimaryLanguage("นะ go", partner: .et) == .th)
        #expect(LiveTurnLanguageResolver.detectPrimaryLanguage("นะ on", partner: .et) == .et)
        // "the" is only an English-partner function word, so Estonian partner stays Thai.
        #expect(LiveTurnLanguageResolver.detectPrimaryLanguage("นะ the", partner: .et) == .th)

        // Thai letter count strictly above Latin wins before function-word checks.
        #expect(LiveTurnLanguageResolver.detectPrimaryLanguage("กขค is", partner: .en) == .th)
        // The Thai grammar-marker override applies even when Latin outnumbers Thai
        // unless a partner function word is present.
        #expect(LiveTurnLanguageResolver.detectPrimaryLanguage("abc นะ", partner: .en) == .th)
        #expect(LiveTurnLanguageResolver.detectPrimaryLanguage("abc นะ", partner: .et) == .th)
        #expect(LiveTurnLanguageResolver.detectPrimaryLanguage("abc is นะ", partner: .en) == .en)
        #expect(LiveTurnLanguageResolver.detectPrimaryLanguage("abc on นะ", partner: .et) == .et)
        // "on" is not an English-partner function word, so the marker keeps Thai.
        #expect(LiveTurnLanguageResolver.detectPrimaryLanguage("abc on นะ", partner: .en) == .th)
        // No Thai letters returns the partner language regardless of markers.
        #expect(LiveTurnLanguageResolver.detectPrimaryLanguage("abc def", partner: .en) == .en)
        #expect(LiveTurnLanguageResolver.detectPrimaryLanguage("abc def", partner: .et) == .et)

        // Thai digits/currency are excluded from the Thai letter count.
        #expect(LiveTurnLanguageResolver.detectPrimaryLanguage("๑๒๓ ฿", partner: .en) == .en)
        #expect(LiveTurnLanguageResolver.detectPrimaryLanguage("๑๒๓ ฿", partner: .et) == .et)
        #expect(LiveTurnLanguageResolver.detectPrimaryLanguage("กข๑๒๓฿", partner: .en) == .th)
        #expect(!LiveTurnLanguageResolver.hasLetters("๑๒๓ ฿"))
        #expect(LiveTurnLanguageResolver.hasLetters("กข"))
        #expect(LiveTurnLanguageResolver.hasLetters("abc"))
    }
}
