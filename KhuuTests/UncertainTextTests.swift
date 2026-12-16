import XCTest
@testable import Khuu

final class UncertainTextTests: XCTestCase {
    func testThaiCombiningMarksUTF16OffsetsSliceExactly() {
        // Thai string with stacked vowels & tone marks:
        // "ฉันชอบกินน้ำแข็งใสมากครับ"
        // In JS/Node (UTF-16), "น้ำแข็งใส" starts at UTF-16 offset 9 and ends at 18 (9 UTF-16 code units).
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

    func testDriftSearchRecoversSlightlyShiftedSpan() {
        let text = "Let us meet at Chiang Mai station at 14:30"
        let span = UncertainSpan(
            start: 10, // drifted by 5 code units
            end: 20,
            text: "Chiang Mai",
            confidence: 0.62,
            isEntityOrNumber: true
        )
        let segments = UncertainTextSegmenter.segment(text: text, spans: [span])
        XCTAssertEqual(segments.map(\.text).joined(), text)
        XCTAssertEqual(segments.first(where: { $0.span != nil })?.text, "Chiang Mai")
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
}
