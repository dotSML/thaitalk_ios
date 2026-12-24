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

    @Test("Drift search window is exactly +/-32 UTF-16 units")
    func driftWindowBoundary() {
        let needle = "NEEDLE"

        // Forward +32 resolves; +33 does not.
        let forward32 = String(repeating: "a", count: 32) + needle
        let spanForward = UncertainSpan(start: 0, end: 6, text: needle, confidence: 0.2)
        let found32 = UncertainTextSegmenter.segment(text: forward32, spans: [spanForward])
        #expect(found32.count == 2)
        #expect(found32[0] == UncertainTextSegment(id: 0, text: String(repeating: "a", count: 32), span: nil))
        #expect(found32[1].text == needle)
        #expect(found32[1].span?.start == 32)
        #expect(found32[1].span?.end == 38)

        let forward33 = String(repeating: "a", count: 33) + needle
        let missing33 = UncertainTextSegmenter.segment(text: forward33, spans: [spanForward])
        #expect(missing33 == [UncertainTextSegment(id: 0, text: forward33, span: nil)])

        // Backward -32 resolves; -33 does not.
        let backward32 = String(repeating: "a", count: 8) + needle + String(repeating: "a", count: 32)
        let spanBackward = UncertainSpan(start: 40, end: 46, text: needle, confidence: 0.2)
        let foundBackward = UncertainTextSegmenter.segment(text: backward32, spans: [spanBackward])
        #expect(foundBackward.count == 3)
        #expect(foundBackward[0].text == String(repeating: "a", count: 8))
        #expect(foundBackward[1].text == needle)
        #expect(foundBackward[1].span?.start == 8)
        #expect(foundBackward[1].span?.end == 14)
        #expect(foundBackward[2].text == String(repeating: "a", count: 32))

        let backward33 = String(repeating: "a", count: 7) + needle + String(repeating: "a", count: 33)
        let missingBackward = UncertainTextSegmenter.segment(text: backward33, spans: [spanBackward])
        #expect(missingBackward == [UncertainTextSegment(id: 0, text: backward33, span: nil)])
    }

    @Test("Span sort tie-breakers prefer lower confidence, longer raw end, then input order")
    func spanSortTieBreakers() {
        // Confidence ascending wins even when the lower-confidence span has an earlier raw end.
        let text = "HelloWorld"
        let longLowConfidence = UncertainSpan(start: 0, end: 10, text: "HelloWorld", confidence: 0.2)
        let shortHighConfidence = UncertainSpan(start: 0, end: 5, text: "Hello", confidence: 0.5)
        let confidenceSorted = UncertainTextSegmenter.segment(
            text: text,
            spans: [shortHighConfidence, longLowConfidence]
        )
        #expect(confidenceSorted.count == 1)
        #expect(confidenceSorted[0].text == "HelloWorld")
        #expect(confidenceSorted[0].span?.confidence == 0.2)
        #expect(confidenceSorted[0].span?.start == 0)
        #expect(confidenceSorted[0].span?.end == 10)

        // Same confidence: larger rawEnd sorts first and consumes the cursor.
        let longerFirst = UncertainTextSegmenter.segment(
            text: text,
            spans: [
                UncertainSpan(start: 0, end: 5, text: "Hello", confidence: 0.2),
                UncertainSpan(start: 0, end: 10, text: "HelloWorld", confidence: 0.2),
            ]
        )
        #expect(longerFirst.count == 1)
        #expect(longerFirst[0].text == "HelloWorld")
        #expect(longerFirst[0].span?.text == "HelloWorld")

        // Same start/confidence/rawEnd: earlier input order wins and advances the cursor.
        let orderedText = "cd xx ab"
        let ordered = UncertainTextSegmenter.segment(
            text: orderedText,
            spans: [
                UncertainSpan(start: 0, end: 2, text: "cd", confidence: 0.2),
                UncertainSpan(start: 0, end: 2, text: "ab", confidence: 0.2),
            ]
        )
        #expect(ordered.map(\.text) == ["cd", " xx ", "ab"])
        #expect(ordered[0].span?.start == 0)
        #expect(ordered[0].span?.end == 2)
        #expect(ordered[1].span == nil)
        #expect(ordered[2].span?.start == 6)
        #expect(ordered[2].span?.end == 8)

        // Reversing input order changes the resolved layout (order is observable).
        let reversed = UncertainTextSegmenter.segment(
            text: orderedText,
            spans: [
                UncertainSpan(start: 0, end: 2, text: "ab", confidence: 0.2),
                UncertainSpan(start: 0, end: 2, text: "cd", confidence: 0.2),
            ]
        )
        #expect(reversed.map(\.text) == ["cd xx ", "ab"])
        #expect(reversed[0].span == nil)
        #expect(reversed[1].span?.start == 6)
    }

    @Test("Overlapping resolved spans truncate the leading slice at the cursor")
    func overlappingCursorTruncation() {
        let text = "Hello World"
        let segments = UncertainTextSegmenter.segment(
            text: text,
            spans: [
                UncertainSpan(start: 0, end: 5, text: "Hello", confidence: 0.2),
                UncertainSpan(start: 2, end: 8, text: "llo Wo", confidence: 0.2),
            ]
        )
        #expect(segments.map(\.text) == ["Hello", " Wo", "rld"])
        #expect(segments[0].span?.start == 0)
        #expect(segments[0].span?.end == 5)
        #expect(segments[1].span?.start == 5)
        #expect(segments[1].span?.end == 8)
        // Payload span text is preserved even though the emitted slice was cursor-truncated.
        #expect(segments[1].span?.text == "llo Wo")
        #expect(segments[2].span == nil)
    }

    @Test("Non-BMP spans resolve and emit using UTF-16 code-unit offsets")
    func nonBMPSpanOffsets() {
        let text = "ab😀สวัสดี" // a0 b1 😀2-4 ส4 ว5 ั6 ส7 ด8 ี9
        let segments = UncertainTextSegmenter.segment(
            text: text,
            spans: [
                UncertainSpan(start: 2, end: 4, text: "😀", confidence: 0.3),
                UncertainSpan(start: 4, end: 10, text: "สวัสดี", confidence: 0.4),
            ]
        )
        #expect(segments.map(\.text) == ["ab", "😀", "สวัสดี"])
        #expect(segments[0].span == nil)
        #expect(segments[1].span?.start == 2)
        #expect(segments[1].span?.end == 4)
        #expect(segments[2].span?.start == 4)
        #expect(segments[2].span?.end == 10)
        #expect(segments.map(\.id) == [0, 1, 2])
    }

    @Test("Confidence threshold clamps NaN to default and finite values to 0...1")
    func thresholdClampBehavior() {
        let span74 = UncertainSpan(start: 0, end: 5, text: "Hello", confidence: 0.74)
        let span75 = UncertainSpan(start: 0, end: 5, text: "Hello", confidence: 0.75)
        let spanNeg = UncertainSpan(start: 0, end: 5, text: "Hello", confidence: -0.1)
        let spanZero = UncertainSpan(start: 0, end: 5, text: "Hello", confidence: 0.0)
        let span999 = UncertainSpan(start: 0, end: 5, text: "Hello", confidence: 0.999)
        let spanOne = UncertainSpan(start: 0, end: 5, text: "Hello", confidence: 1.0)

        // NaN uses default 0.75: 0.74 highlights, 0.75 does not.
        #expect(UncertainTextSegmenter.segment(
            text: "Hello",
            spans: [span74],
            confidenceThreshold: .nan
        ).first?.span != nil)
        #expect(UncertainTextSegmenter.segment(
            text: "Hello",
            spans: [span75],
            confidenceThreshold: .nan
        ).first?.span == nil)

        // Negative thresholds clamp to 0: -0.1 highlights, 0 does not.
        #expect(UncertainTextSegmenter.segment(
            text: "Hello",
            spans: [spanNeg],
            confidenceThreshold: -5
        ).first?.span != nil)
        #expect(UncertainTextSegmenter.segment(
            text: "Hello",
            spans: [spanZero],
            confidenceThreshold: -5
        ).first?.span == nil)

        // Thresholds >1 clamp to 1: 0.999 highlights, 1.0 does not.
        #expect(UncertainTextSegmenter.segment(
            text: "Hello",
            spans: [span999],
            confidenceThreshold: 5
        ).first?.span != nil)
        #expect(UncertainTextSegmenter.segment(
            text: "Hello",
            spans: [spanOne],
            confidenceThreshold: 5
        ).first?.span == nil)
    }
}
