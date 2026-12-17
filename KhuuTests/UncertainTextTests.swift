import XCTest
@testable import Khuu

final class UncertainTextTests: XCTestCase {
    func testThaiCombiningMarksUTF16OffsetsSliceExactly() {
        let text = "ฉันชอบกินน้ำแข็งใสมากครับ"
        let target = "น้ำแข็งใส"
        let ns = text as NSString
        let range = ns.range(of: target)
        XCTAssertNotEqual(range.location, NSNotFound)

        let span = UncertainSpan(
            start: range.location,
            end: range.location + range.length,
            text: target,
            confidence: 0.58,
            isEntityOrNumber: false
        )

        let segments = UncertainTextSegmenter.segment(text: text, spans: [span])
        XCTAssertEqual(segments.count, 3)
        XCTAssertEqual(segments[0].text, "ฉันชอบกิน")
        XCTAssertNil(segments[0].span)
        XCTAssertEqual(segments[1].text, "น้ำแข็งใส")
        XCTAssertEqual(segments[1].span?.confidence, 0.58)
        XCTAssertEqual(segments[2].text, "มากครับ")
        XCTAssertNil(segments[2].span)
    }

    func testDriftSearchRecoversSlightlyShiftedSpanAndPicksNearestDuplicate() {
        let text = "go go to go home"
        // "go" occurs at UTF-16 offsets 0, 3, and 9. A drifted span targeting offset 10 must pick the one at 9, NOT 0 or 3.
        let span = UncertainSpan(start: 10, end: 12, text: "go", confidence: 0.52)
        let segments = UncertainTextSegmenter.segment(text: text, spans: [span])
        XCTAssertEqual(segments.map(\.text).joined(), text)
        XCTAssertEqual(segments.count, 3)
        XCTAssertEqual(segments[0].text, "go go to ")
        XCTAssertEqual(segments[1].text, "go")
        XCTAssertNotNil(segments[1].span)
        XCTAssertEqual(segments[2].text, " home")
    }

    func testOverlappingAndMidGraphemeSpansNeverCrashOrDuplicateText() {
        let text = "กื้ขื้คื้"
        // Overlapping spans splitting mid-combining-mark UTF-16 offsets
        let spans = [
            UncertainSpan(start: 0, end: 2, text: "กื้", confidence: 0.5),
            UncertainSpan(start: 1, end: 5, text: "ขื้", confidence: 0.6),
        ]
        let segments = UncertainTextSegmenter.segment(text: text, spans: spans)
        XCTAssertEqual(segments.map(\.text).joined(), text)
    }

    func testOnlySpansBelow075ThresholdAreHighlighted() {
        let text = "Hello world"
        let high = UncertainSpan(start: 0, end: 5, text: "Hello", confidence: 0.9)
        let low = UncertainSpan(start: 6, end: 11, text: "world", confidence: 0.6)
        let defaultSegments = UncertainTextSegmenter.segment(text: text, spans: [high, low])
        XCTAssertEqual(defaultSegments.count, 2)
        XCTAssertNil(defaultSegments[0].span)
        XCTAssertEqual(defaultSegments[0].text, "Hello ")
        XCTAssertEqual(defaultSegments[1].text, "world")
        XCTAssertNotNil(defaultSegments[1].span)
        XCTAssertEqual(defaultSegments[1].span?.confidence, 0.6)

        let strict = UncertainTextSegmenter.segment(text: text, spans: [high, low], confidenceThreshold: 0.5)
        XCTAssertEqual(strict.map(\.text).joined(), text)
        XCTAssertEqual(strict.count, 1)
        XCTAssertNil(strict[0].span)
    }

    func testJoinCommittedAndProvisionalRespectsThaiSpacing() {
        let thaiJoin = UncertainTextSegmenter.joinCommittedAndProvisional(
            committed: "สวัสดี",
            provisional: "ครับ"
        )
        XCTAssertEqual(thaiJoin.separator, "")

        let englishJoin = UncertainTextSegmenter.joinCommittedAndProvisional(
            committed: "Hello",
            provisional: "world"
        )
        XCTAssertEqual(englishJoin.separator, " ")
    }

    func testSegmentedRunsNeverBeginWithDetachedCombiningMarks() {
        let text = "กื้ขื้คื้"
        let spans = [
            UncertainSpan(start: 1, end: 2, text: "ื", confidence: 0.4),
            UncertainSpan(start: 3, end: 5, text: "ขื้", confidence: 0.5),
        ]
        let segments = UncertainTextSegmenter.segment(text: text, spans: spans)
        XCTAssertEqual(segments.map(\.text).joined(), text)
        for segment in segments {
            guard let first = segment.text.unicodeScalars.first else { continue }
            XCTAssertNotEqual(first.properties.generalCategory, .nonspacingMark, "Segment \(segment.text) starts with a detached mark")
            XCTAssertFalse(
                (0x0E31...0x0E4E).contains(first.value),
                "Segment \(segment.text) starts with a Thai combining mark"
            )
        }
    }
}
