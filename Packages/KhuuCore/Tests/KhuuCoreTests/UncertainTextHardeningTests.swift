import Foundation
import Testing
@testable import KhuuCore

@Suite("UncertainTextSegmenter hardening")
struct UncertainTextHardeningTests {
    @Test("Clamped exact match spans never emit negative start offsets")
    func clampsNegativeStartOnExactMatch() {
        let text = "Hello world"
        let span = UncertainSpan(start: -3, end: 5, text: "Hello", confidence: 0.2)
        let segments = UncertainTextSegmenter.segment(text: text, spans: [span])
        #expect(segments.map(\.text).joined() == text)
        let uncertain = segments.compactMap(\.span)
        #expect(uncertain.count == 1)
        #expect(uncertain.first?.start == 0)
        #expect(uncertain.first?.end == 5)
    }

    @Test("Clamped exact match spans never emit end offsets past text length")
    func clampsOverlongEndOnExactMatch() {
        let text = "Hello world"
        let span = UncertainSpan(start: 6, end: 99, text: "world", confidence: 0.2)
        let segments = UncertainTextSegmenter.segment(text: text, spans: [span])
        #expect(segments.map(\.text).joined() == text)
        let uncertain = segments.compactMap(\.span)
        #expect(uncertain.count == 1)
        #expect(uncertain.first?.start == 6)
        #expect(uncertain.first?.end == 11)
    }

    @Test("Overlapping spans emit clamped ranges matching the emitted segment slice")
    func clampsOverlapSpanToEffectiveRange() {
        let text = "Hello world"
        let spans = [
            UncertainSpan(start: 0, end: 3, text: "Hel", confidence: 0.2),
            UncertainSpan(start: 1, end: 6, text: "ello ", confidence: 0.3),
        ]
        let segments = UncertainTextSegmenter.segment(text: text, spans: spans)
        #expect(segments.map(\.text).joined() == text)
        for segment in segments {
            guard let span = segment.span else { continue }
            #expect(span.start >= 0)
            #expect(span.end >= span.start)
            #expect(span.end <= text.utf16.count)
            #expect(segment.text == String(decoding: Array(text.utf16)[span.start..<span.end], as: UTF16.self))
        }
        let uncertain = segments.filter { $0.span != nil }
        #expect(uncertain.map(\.text) == ["Hel", "lo "])
        #expect(uncertain.count == 2)
        #expect(uncertain[1].span?.start == 3)
        #expect(uncertain[1].span?.end == 6)
    }

    @Test("Extreme span bounds stay clamped to the source string")
    func extremeBoundsStayClamped() {
        let text = "Hello world"
        let spans = [
            UncertainSpan(start: Int.min, end: Int.max, text: "world", confidence: 0.2),
            UncertainSpan(start: Int.max, end: Int.min, text: "Hello", confidence: 0.1),
            UncertainSpan(start: -999, end: 5, text: "Hello", confidence: 0.1),
            UncertainSpan(start: 6, end: 999, text: "world", confidence: 0.1),
        ]
        let segments = UncertainTextSegmenter.segment(text: text, spans: spans)
        #expect(segments.map(\.text).joined() == text)
        let length = text.utf16.count
        for span in segments.compactMap(\.span) {
            #expect(span.start >= 0)
            #expect(span.end >= span.start)
            #expect(span.end <= length)
        }
    }
}
