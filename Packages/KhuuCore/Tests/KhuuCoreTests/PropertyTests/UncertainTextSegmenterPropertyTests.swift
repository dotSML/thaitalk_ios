import Foundation
import Testing
@testable import KhuuCore

@Suite("UncertainTextSegmenter property and golden fixtures")
struct UncertainTextSegmenterPropertyTests {
    private static let arbitrarySeed: UInt64 = 0x554E_4331_0000_0001
    private static let validSeed: UInt64 = 0x554E_4331_0000_0002
    private static let joinSeed: UInt64 = 0x554E_4331_0000_0003

    private static func resolvedThreshold(_ raw: Double) -> Double {
        raw.isFinite ? max(0, min(1, raw)) : UncertainTextSegmenter.defaultConfidenceThreshold
    }

    @Test("Arbitrary spans preserve concatenation, ids, threshold filtering, and determinism")
    func arbitrarySpanProperties() {
        let seed = Self.arbitrarySeed
        var rng = SeededPRNG(seed: seed)
        let thresholds: [Double] = [-1, 0, 0.25, 0.5, 0.75, 1, 2, .nan, .infinity, -.infinity]
        var failure: String?

        for step in 0..<1_000 {
            // Mostly non-empty strings; empty is covered explicitly.
            let text: String = {
                if step % 37 == 0 { return "" }
                let value = PropGen.randomTokenString(&rng, maxTokens: 7)
                return value.isEmpty ? "x" : value
            }()
            let spanCount = rng.nextInt(6)
            var spans: [UncertainSpan] = []
            for _ in 0..<spanCount {
                let start: Int
                let end: Int
                let kind = rng.nextInt(8)
                if kind == 0 {
                    start = rng.bool() ? Int.min : Int.max
                    end = rng.bool() ? Int.max : Int.min
                } else if kind == 1 {
                    start = rng.int(in: -20...20)
                    end = rng.int(in: -20...20)
                } else {
                    let len = text.utf16.count
                    start = rng.int(in: 0...max(0, len))
                    end = rng.int(in: 0...max(0, len))
                }
                let spanText: String = {
                    switch rng.nextInt(4) {
                    case 0: return ""
                    case 1: return PropGen.randomText(&rng, maxTokens: 2)
                    default:
                        let units = Array(text.utf16)
                        let a = max(0, min(units.count, min(start, end)))
                        let b = max(0, min(units.count, max(start, end)))
                        return a < b ? String(decoding: units[a..<b], as: UTF16.self) : ""
                    }
                }()
                let confidence: Double
                switch rng.nextInt(12) {
                case 0: confidence = .nan
                case 1: confidence = rng.pick([-.infinity, .infinity])
                default: confidence = rng.double(in: -0.5...1.5)
                }
                spans.append(
                    UncertainSpan(
                        start: start,
                        end: end,
                        text: spanText,
                        confidence: confidence,
                        isEntityOrNumber: rng.chance(1, outOf: 3) ? rng.bool() : nil
                    )
                )
            }
            if rng.chance(1, outOf: 10) { spans = [] }
            let threshold = rng.pick(thresholds)
            let effectiveThreshold = Self.resolvedThreshold(threshold)
            let inputSpans: [UncertainSpan]? = rng.chance(1, outOf: 12) ? nil : spans

            let segments = UncertainTextSegmenter.segment(
                text: text,
                spans: inputSpans,
                confidenceThreshold: threshold
            )
            let again = UncertainTextSegmenter.segment(
                text: text,
                spans: inputSpans,
                confidenceThreshold: threshold
            )

            var problems: [String] = []
            if segments.map(\.text).joined() != text {
                problems.append("joined text differs: \(PropGen.preview(segments.map(\.text)))")
            }
            if segments.map(\.id) != Array(0..<segments.count) {
                problems.append("ids=\(segments.map(\.id))")
            }
            if text.isEmpty {
                if !segments.isEmpty { problems.append("empty text returned non-empty segments") }
            } else {
                if segments.isEmpty { problems.append("non-empty text returned no segments") }
                if segments.contains(where: { $0.text.isEmpty }) {
                    problems.append("segment has empty text")
                }
            }
            for segment in segments {
                if let span = segment.span, !(span.confidence < effectiveThreshold) {
                    problems.append("highlighted span confidence=\(span.confidence) not < \(effectiveThreshold)")
                    break
                }
            }
            let hasQualifyingSpan = spans.contains { span in
                !span.text.isEmpty && span.end > span.start && span.confidence < effectiveThreshold
            }
            if !text.isEmpty && !hasQualifyingSpan {
                if segments.count != 1 || segments.first?.text != text || segments.first?.span != nil {
                    problems.append("no qualifying spans should return single plain segment")
                }
            }

            if segments != again {
                problems.append("non-deterministic output")
            }

            if !problems.isEmpty {
                failure = PropCheck.message(
                    seed: seed,
                    step: step,
                    "text=\(PropGen.preview(text)) threshold=\(threshold) spans=\(PropGen.preview(spans)): \(problems.joined(separator: "; "))"
                )
                break
            }
        }
        PropCheck.expectNoFailure(failure)
    }

    @Test("Well-formed non-overlapping spans round-trip exact UTF-16 ranges and highlighted texts")
    func wellFormedSpanProperties() {
        let seed = Self.validSeed
        var rng = SeededPRNG(seed: seed)
        var failure: String?

        for step in 0..<800 {
            let characterCount = rng.int(in: 1...24)
            var raw = ""
            for _ in 0..<characterCount {
                raw += rng.pick(PropGen.unicodeTokens)
            }
            let text = raw.isEmpty ? "x" : raw
            let characters = Array(text)
            let utf16Offsets: [Int] = {
                var offsets: [Int] = [0]
                var cursor = 0
                for character in characters {
                    cursor += String(character).utf16.count
                    offsets.append(cursor)
                }
                return offsets
            }()

            var spans: [UncertainSpan] = []
            var cursor = 0
            while cursor < characters.count {
                let skip = rng.int(in: 0...3)
                cursor = min(characters.count, cursor + skip)
                guard cursor < characters.count else { break }
                let length = rng.int(in: 1...4)
                let end = min(characters.count, cursor + length)
                if rng.chance(2, outOf: 3) {
                    let startOffset = utf16Offsets[cursor]
                    let endOffset = utf16Offsets[end]
                    let spanText = String(characters[cursor..<end])
                    spans.append(
                        UncertainSpan(
                            start: startOffset,
                            end: endOffset,
                            text: spanText,
                            confidence: rng.double(in: 0.0...0.74),
                            isEntityOrNumber: rng.chance(1, outOf: 3) ? rng.bool() : nil
                        )
                    )
                }
                cursor = end
            }

            let segments = UncertainTextSegmenter.segment(text: text, spans: spans)
            var problems: [String] = []
            if segments.map(\.text).joined() != text {
                problems.append("joined != text")
            }
            if segments.map(\.id) != Array(0..<segments.count) {
                problems.append("ids not sequential")
            }
            var previousSpanEnd = 0
            var highlightedText = ""
            let units = Array(text.utf16)
            for segment in segments {
                guard let span = segment.span else { continue }
                if span.text != segment.text {
                    problems.append("span text \(PropGen.preview(span.text)) != segment text \(PropGen.preview(segment.text))")
                    break
                }
                if span.start < 0 || span.end > text.utf16.count || span.start >= span.end {
                    problems.append("span bounds \(span.start)..<\(span.end) invalid for length \(text.utf16.count)")
                    break
                }
                if span.start < previousSpanEnd {
                    problems.append("overlapping spans: previous end \(previousSpanEnd), next start \(span.start)")
                    break
                }
                let sliced = String(decoding: units[span.start..<span.end], as: UTF16.self)
                if sliced != span.text {
                    problems.append("span offsets slice \(PropGen.preview(sliced)) != span text \(PropGen.preview(span.text))")
                    break
                }
                previousSpanEnd = span.end
                highlightedText += span.text
            }
            let expectedHighlighted = spans.filter { $0.confidence < UncertainTextSegmenter.defaultConfidenceThreshold }.map(\.text).joined()
            if highlightedText != expectedHighlighted {
                problems.append("highlighted text order/selection mismatch")
            }

            if !problems.isEmpty {
                failure = PropCheck.message(
                    seed: seed,
                    step: step,
                    "text=\(PropGen.preview(text)) spans=\(PropGen.preview(spans)): \(problems.joined(separator: "; "))"
                )
                break
            }
        }
        PropCheck.expectNoFailure(failure)
    }

    @Test("joinCommittedAndProvisional preserves inputs, uses only space separators, and follows boundary rules")
    func joinProperties() {
        let seed = Self.joinSeed
        var rng = SeededPRNG(seed: seed)
        var failure: String?

        for step in 0..<1_000 {
            let committed = rng.chance(1, outOf: 5) ? "" : PropGen.randomText(&rng, maxTokens: 5)
            let provisional: String? = rng.chance(1, outOf: 6) ? nil : (rng.chance(1, outOf: 5) ? "" : PropGen.randomText(&rng, maxTokens: 5))
            let result = UncertainTextSegmenter.joinCommittedAndProvisional(committed: committed, provisional: provisional)
            let cleanProvisional = provisional ?? ""

            var problems: [String] = []
            if result.committed != committed || result.provisional != cleanProvisional {
                problems.append("inputs mutated")
            }
            if result.separator != "" && result.separator != " " {
                problems.append("invalid separator \(PropGen.preview(result.separator))")
            }
            if committed.isEmpty || cleanProvisional.isEmpty {
                if result.separator != "" { problems.append("non-empty separator for empty side") }
            } else {
                let joinedScalars = Array((result.committed + result.separator + result.provisional).unicodeScalars)
                let committedScalars = Array(committed.unicodeScalars)
                let provisionalScalars = Array(cleanProvisional.unicodeScalars)
                if joinedScalars.count != committedScalars.count + provisionalScalars.count + result.separator.unicodeScalars.count
                    || joinedScalars.prefix(committedScalars.count) != committedScalars[...]
                    || joinedScalars.suffix(provisionalScalars.count) != provisionalScalars[...]
                {
                    problems.append("joined scalar sequence does not preserve inputs")
                }
                if result.separator == " " {
                    if committed.last?.isWhitespace == true || cleanProvisional.first?.isWhitespace == true {
                        problems.append("inserted space next to whitespace edge")
                    }
                    if let first = cleanProvisional.first, ".,!?;:)]}\"'”’".contains(first) {
                        problems.append("inserted space before leading closing punctuation")
                    }
                }
            }

            if !problems.isEmpty {
                failure = PropCheck.message(
                    seed: seed,
                    step: step,
                    "committed=\(PropGen.preview(committed)) provisional=\(PropGen.preview(provisional as Any)): \(problems.joined(separator: "; "))"
                )
                break
            }
        }
        PropCheck.expectNoFailure(failure)
    }

    @Test("Golden segmenter outputs for Thai, emoji, drift, and join spacing fixtures")
    func goldenSegmenterFixtures() {
        // UTF-16 layout: G0 o1 ' '2 😀3-4 ' '5 ส6 ว7 ั8 ส9 ด10 ี11 ' '12 ค13 ร14 ั15 บ16 !17
        let text = "Go 😀 สวัสดี ครับ!"
        let spans = [
            UncertainSpan(start: 3, end: 5, text: "😀", confidence: 0.4, isEntityOrNumber: false),
            UncertainSpan(start: 6, end: 12, text: "สวัสดี", confidence: 0.55, isEntityOrNumber: nil),
        ]
        let segments = UncertainTextSegmenter.segment(text: text, spans: spans)
        let golden = segments.map { segment -> String in
            let spanDescription: String
            if let span = segment.span {
                spanDescription = "\(span.start)..<\(span.end):\(span.text):\(String(format: "%.2f", span.confidence))"
            } else {
                spanDescription = "plain"
            }
            return "\(segment.id)|\(segment.text)|\(spanDescription)"
        }.joined(separator: "\n")
        let expected = """
        0|Go |plain
        1|😀|3..<5:😀:0.40
        2| |plain
        3|สวัสดี|6..<12:สวัสดี:0.55
        4| ครับ!|plain
        """
        #expect(golden == expected)

        // Drifted duplicate picks nearest occurrence and rewrites offsets.
        let driftText = "go go to go home"
        let driftSpan = UncertainSpan(start: 10, end: 12, text: "go", confidence: 0.52)
        let driftSegments = UncertainTextSegmenter.segment(text: driftText, spans: [driftSpan])
        let driftGolden = driftSegments.map { segment -> String in
            if let span = segment.span {
                return "\(segment.text)|\(span.start)..<\(span.end)|\(span.text)"
            }
            return "\(segment.text)|plain"
        }.joined(separator: "\n")
        #expect(driftGolden == "go go to |plain\ngo|9..<11|go\n home|plain")

        // Threshold boundary: confidence equal to threshold is not highlighted.
        let boundary = UncertainTextSegmenter.segment(
            text: "Hello",
            spans: [UncertainSpan(start: 0, end: 5, text: "Hello", confidence: 0.75)]
        )
        #expect(boundary.count == 1)
        #expect(boundary[0].span == nil)

        let joinCases: [(String, String?, String)] = [
            ("Hello", "world", " "),
            ("Hello ", "world", ""),
            ("Hello", " world", ""),
            ("Hello", ".", ""),
            ("สวัสดี", "ครับ", ""),
            ("Go", "😀", " "),
            ("", "world", ""),
            ("Hello", nil, ""),
        ]
        for (committed, provisional, expectedSeparator) in joinCases {
            let result = UncertainTextSegmenter.joinCommittedAndProvisional(committed: committed, provisional: provisional)
            #expect(result.separator == expectedSeparator, "committed=\(committed) provisional=\(provisional ?? "nil")")
            #expect(result.committed == committed)
            #expect(result.provisional == (provisional ?? ""))
        }
    }
}
