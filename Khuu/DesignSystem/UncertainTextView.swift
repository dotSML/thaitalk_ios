import SwiftUI

public struct UncertainTextSegment: Sendable, Equatable, Identifiable {
    public let id: Int
    public let text: String
    public let span: UncertainSpan?
}

/// Pure UTF-16 code-unit segmenter matching Node/JS `string.slice(start, end)` offsets
/// so Thai stacked vowels/tone marks never drift or crash on grapheme boundaries.
public enum UncertainTextSegmenter {
    public static let defaultConfidenceThreshold: Double = 0.75

    public static func segment(
        text: String,
        spans: [UncertainSpan]?,
        confidenceThreshold: Double = defaultConfidenceThreshold
    ) -> [UncertainTextSegment] {
        guard !text.isEmpty else { return [] }
        guard let spans, !spans.isEmpty else {
            return [UncertainTextSegment(id: 0, text: text, span: nil)]
        }
        let threshold = confidenceThreshold.isFinite ? max(0, min(1, confidenceThreshold)) : defaultConfidenceThreshold
        let uncertainSpans = spans.filter { $0.confidence < threshold }
        guard !uncertainSpans.isEmpty else {
            return [UncertainTextSegment(id: 0, text: text, span: nil)]
        }

        let utf16 = text.utf16
        let totalUnits = utf16.count
        let sorted = uncertainSpans.sorted { lhs, rhs in
            if lhs.start != rhs.start { return lhs.start < rhs.start }
            return lhs.end < rhs.end
        }

        var resolved: [(range: Range<String.Index>, span: UncertainSpan)] = []
        var cursorUnits = 0

        for span in sorted {
            guard !span.text.isEmpty else { continue }
            guard let match = resolveSpanRange(
                in: text,
                utf16: utf16,
                totalUnits: totalUnits,
                span: span,
                minStartUnits: cursorUnits
            ) else {
                continue
            }
            resolved.append((match.range, span))
            cursorUnits = match.endUnits
        }

        guard !resolved.isEmpty else {
            return [UncertainTextSegment(id: 0, text: text, span: nil)]
        }

        var segments: [UncertainTextSegment] = []
        var currentIndex = text.startIndex
        var nextId = 0

        for item in resolved {
            // Strictly guard against any overlapping grapheme-expanded range.
            guard item.range.lowerBound >= currentIndex else { continue }
            if currentIndex < item.range.lowerBound {
                let prefix = String(text[currentIndex..<item.range.lowerBound])
                if !prefix.isEmpty {
                    segments.append(UncertainTextSegment(id: nextId, text: prefix, span: nil))
                    nextId += 1
                }
            }
            let highlighted = String(text[item.range])
            if !highlighted.isEmpty {
                segments.append(UncertainTextSegment(id: nextId, text: highlighted, span: item.span))
                nextId += 1
            }
            currentIndex = item.range.upperBound
        }

        if currentIndex < text.endIndex {
            let tail = String(text[currentIndex..<text.endIndex])
            if !tail.isEmpty {
                segments.append(UncertainTextSegment(id: nextId, text: tail, span: nil))
            }
        }

        return segments
    }

    public static func joinCommittedAndProvisional(
        committed: String,
        provisional: String?
    ) -> (committed: String, separator: String, provisional: String) {
        let cleanProvisional = provisional ?? ""
        guard !committed.isEmpty, !cleanProvisional.isEmpty else {
            return (committed, "", cleanProvisional)
        }
        let endsWithSpace = committed.last?.isWhitespace ?? false
        let startsWithSpace = cleanProvisional.first?.isWhitespace ?? false
        if endsWithSpace || startsWithSpace {
            return (committed, "", cleanProvisional)
        }
        let lastIsThai = isThaiScalar(committed.unicodeScalars.last)
        let firstIsThai = isThaiScalar(cleanProvisional.unicodeScalars.first)
        let sep = (lastIsThai && firstIsThai) ? "" : " "
        return (committed, sep, cleanProvisional)
    }

    private static func isThaiScalar(_ scalar: UnicodeScalar?) -> Bool {
        guard let v = scalar?.value else { return false }
        return v >= 0x0E00 && v <= 0x0E7F
    }

    private static func resolveSpanRange(
        in text: String,
        utf16: String.UTF16View,
        totalUnits: Int,
        span: UncertainSpan,
        minStartUnits: Int
    ) -> (range: Range<String.Index>, endUnits: Int)? {
        let clampedStart = max(minStartUnits, min(totalUnits, span.start))
        let clampedEnd = max(clampedStart, min(totalUnits, span.end))

        if clampedEnd > clampedStart,
           let directRange = utf16RangeToStringRange(in: text, utf16: utf16, start: clampedStart, end: clampedEnd),
           String(text[directRange]) == span.text {
            let directEndUnits = utf16.distance(
                from: utf16.startIndex,
                to: directRange.upperBound.samePosition(in: utf16) ?? utf16.endIndex
            )
            return (directRange, directEndUnits)
        }

        // Bounded ±32 UTF-16 code-unit drift search, selecting the occurrence nearest to `clampedStart`.
        let searchMin = max(minStartUnits, clampedStart - 32)
        let searchMax = min(totalUnits, clampedEnd + 32)
        guard searchMin < searchMax,
              let windowRange = utf16RangeToStringRange(in: text, utf16: utf16, start: searchMin, end: searchMax) else {
            return nil
        }

        var bestRange: Range<String.Index>?
        var bestDistance = Int.max
        var searchStart = windowRange.lowerBound

        while searchStart < windowRange.upperBound,
              let found = text.range(of: span.text, range: searchStart..<windowRange.upperBound) {
            let startUnits = utf16.distance(
                from: utf16.startIndex,
                to: found.lowerBound.samePosition(in: utf16) ?? utf16.endIndex
            )
            if startUnits >= minStartUnits {
                let dist = abs(startUnits - clampedStart)
                if dist < bestDistance {
                    bestDistance = dist
                    bestRange = found
                }
            }
            searchStart = found.upperBound
        }

        if let bestRange {
            let foundEndUnits = utf16.distance(
                from: utf16.startIndex,
                to: bestRange.upperBound.samePosition(in: utf16) ?? utf16.endIndex
            )
            return (bestRange, foundEndUnits)
        }
        return nil
    }

    private static func snappedUTF16Range(in text: String, start: Int, end: Int) -> (Int, Int)? {
        guard start >= 0, end > start, end <= text.utf16.count else { return nil }
        var cursor = 0
        var snappedStart: Int? = nil
        var snappedEnd: Int? = nil
        for character in text {
            let length = character.utf16.count
            let next = cursor + length
            if snappedStart == nil, start < next {
                snappedStart = cursor
            }
            if snappedEnd == nil, end <= next {
                snappedEnd = next
            }
            cursor = next
            if snappedStart != nil && snappedEnd != nil { break }
        }
        let s = snappedStart ?? 0
        let e = snappedEnd ?? cursor
        guard e > s else { return nil }
        return (s, e)
    }

    private static func utf16RangeToStringRange(
        in text: String,
        utf16: String.UTF16View,
        start: Int,
        end: Int
    ) -> Range<String.Index>? {
        // Always snap outward to grapheme boundaries so Thai combining vowels/tone marks
        // (U+0E31...U+0E4E) are never detached from their base consonant into separate runs.
        guard let (snappedStart, snappedEnd) = snappedUTF16Range(in: text, start: start, end: end) else {
            return nil
        }
        let uStart = utf16.index(utf16.startIndex, offsetBy: snappedStart)
        let uEnd = utf16.index(utf16.startIndex, offsetBy: snappedEnd)
        let sStart = uStart.samePosition(in: text)
            ?? text.rangeOfComposedCharacterSequence(at: uStart).lowerBound
        let sEnd: String.Index
        if let exactEnd = uEnd.samePosition(in: text) {
            sEnd = exactEnd
        } else if uEnd < text.endIndex {
            sEnd = text.rangeOfComposedCharacterSequence(at: uEnd).upperBound
        } else {
            sEnd = text.endIndex
        }
        guard sStart < sEnd, sEnd <= text.endIndex else { return nil }
        return sStart..<sEnd
    }
}

/// Renders committed text with amber-underlined uncertain spans + muted trailing provisional captions.
public struct UncertainTextView: View {
    public let text: String
    public let provisionalText: String?
    public let spans: [UncertainSpan]?
    public let font: Font
    public let primaryColor: Color
    public let secondaryColor: Color
    public let confidenceThreshold: Double
    public let onTapUncertain: (() -> Void)?

    public init(
        text: String,
        provisionalText: String? = nil,
        spans: [UncertainSpan]? = nil,
        font: Font = .body,
        primaryColor: Color = .primary,
        secondaryColor: Color = .secondary,
        confidenceThreshold: Double = UncertainTextSegmenter.defaultConfidenceThreshold,
        onTapUncertain: (() -> Void)? = nil
    ) {
        self.text = text
        self.provisionalText = provisionalText
        self.spans = spans
        self.font = font
        self.primaryColor = primaryColor
        self.secondaryColor = secondaryColor
        self.confidenceThreshold = confidenceThreshold
        self.onTapUncertain = onTapUncertain
    }

    public var body: some View {
        let joined = UncertainTextSegmenter.joinCommittedAndProvisional(
            committed: text,
            provisional: provisionalText
        )
        let segments = UncertainTextSegmenter.segment(
            text: joined.committed,
            spans: spans,
            confidenceThreshold: confidenceThreshold
        )

        Text(buildAttributedString(segments: segments, separator: joined.separator, provisional: joined.provisional))
            .font(font)
            .tint(primaryColor)
            .fixedSize(horizontal: false, vertical: true)
            .environment(\.openURL, OpenURLAction { url in
                if url.scheme == "khuu", url.host == "fix", let onTapUncertain {
                    onTapUncertain()
                    return .handled
                }
                return .systemAction
            })
    }

    private func buildAttributedString(
        segments: [UncertainTextSegment],
        separator: String,
        provisional: String
    ) -> AttributedString {
        var result = AttributedString()
        for segment in segments {
            var part = AttributedString(segment.text)
            part.foregroundColor = primaryColor
            if segment.span != nil {
                part.underlineStyle = Text.LineStyle(
                    pattern: .dot,
                    color: Tw.amber500.opacity(0.9)
                )
                if onTapUncertain != nil {
                    part.link = URL(string: "khuu://fix")
                }
            }
            result.append(part)
        }
        if !separator.isEmpty {
            var sep = AttributedString(separator)
            sep.foregroundColor = secondaryColor
            result.append(sep)
        }
        if !provisional.isEmpty {
            var prov = AttributedString(provisional)
            prov.foregroundColor = secondaryColor.opacity(0.85)
            // Avoid synthetic italic on NotoSansThai (clips/slants stacked tone marks).
            if !KhuuFont.containsThai(provisional) {
                prov.font = font.italic()
            }
            result.append(prov)
        }
        return result
    }
}
