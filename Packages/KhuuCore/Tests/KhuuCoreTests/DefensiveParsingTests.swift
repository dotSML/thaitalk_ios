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
