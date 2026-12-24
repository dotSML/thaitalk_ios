import Foundation

public struct UncertainTextSegment: Sendable, Equatable, Identifiable {
    public let id: Int
    public let text: String
    public let span: UncertainSpan?

    public init(id: Int, text: String, span: UncertainSpan? = nil) {
        self.id = id
        self.text = text
        self.span = span
    }
}

/// UTF-16 code-unit segmenter matching JS `string.slice(start, end)` offsets in
/// `segmentTextWithUncertainSpans` (`backend/server/shared/utils/`).
public enum UncertainTextSegmenter {
    public static let defaultConfidenceThreshold: Double = 0.75
    private static let maxDriftChars = 32

    private static let thaiEndRegex = try! NSRegularExpression(pattern: "[\\u0E00-\\u0E7F]$")
    private static let thaiStartRegex = try! NSRegularExpression(pattern: "^[\\u0E00-\\u0E7F]")
    private static let leadingClosingPunctRegex = try! NSRegularExpression(pattern: "^[.,!?;:)\\]}\"'”’]")

    private struct NormalizedSpan {
        let rawStart: Int
        let rawEnd: Int
        let span: UncertainSpan
        let order: Int
    }

    private static func regexMatches(_ regex: NSRegularExpression, _ text: String) -> Bool {
        regex.firstMatch(in: text, range: NSRange(location: 0, length: (text as NSString).length)) != nil
    }

    private static func normalizedUncertainSpans(_ spans: [UncertainSpan]) -> [NormalizedSpan] {
        var normalized: [NormalizedSpan] = []
        for (index, span) in spans.enumerated() {
            if span.text.isEmpty { continue }
            if span.end <= span.start { continue }
            normalized.append(NormalizedSpan(rawStart: span.start, rawEnd: span.end, span: span, order: index))
        }
        normalized.sort { a, b in
            if a.rawStart != b.rawStart { return a.rawStart < b.rawStart }
            if a.span.confidence != b.span.confidence { return a.span.confidence < b.span.confidence }
            if a.rawEnd != b.rawEnd { return a.rawEnd > b.rawEnd }
            return a.order < b.order
        }
        return normalized
    }

    private static func matchesAt(_ start: Int, _ needle: [UInt16], units: [UInt16], len: Int) -> Bool {
        guard start >= 0, start <= len, needle.count <= len - start else { return false }
        for offset in 0..<needle.count where units[start + offset] != needle[offset] {
            return false
        }
        return true
    }

    private static func resolveRange(
        for item: NormalizedSpan,
        units: [UInt16],
        len: Int,
        cursor: Int
    ) -> (start: Int, end: Int) {
        let clampedStart = max(0, min(len, item.rawStart))
        let clampedEnd = max(0, min(len, item.rawEnd))
        let needle = Array(item.span.text.utf16)
        var resolvedStart = -1
        var resolvedEnd = -1

        if clampedEnd > clampedStart,
           clampedEnd - clampedStart == needle.count,
           matchesAt(clampedStart, needle, units: units, len: len) {
            resolvedStart = clampedStart
            resolvedEnd = clampedEnd
        } else {
            let driftAnchor = clampedStart
            let minStart = max(cursor, driftAnchor - maxDriftChars)
            let maxStart = min(len - needle.count, driftAnchor + maxDriftChars)
            if minStart <= maxStart {
                var bestStart = -1
                var bestDist = Int.max
                var idx = minStart
                while idx <= maxStart {
                    if matchesAt(idx, needle, units: units, len: len) {
                        let dist = abs(idx - driftAnchor)
                        if dist < bestDist {
                            bestDist = dist
                            bestStart = idx
                        }
                    }
                    idx += 1
                }
                if bestStart != -1 {
                    resolvedStart = bestStart
                    resolvedEnd = bestStart + needle.count
                }
            }
        }
        return (resolvedStart, resolvedEnd)
    }

    public static func segment(
        text: String,
        spans: [UncertainSpan]?,
        confidenceThreshold: Double = defaultConfidenceThreshold
    ) -> [UncertainTextSegment] {
        guard !text.isEmpty else { return [] }
        guard let spans, !spans.isEmpty else {
            return [UncertainTextSegment(id: 0, text: text, span: nil)]
        }
        let threshold = confidenceThreshold.isFinite
            ? max(0, min(1, confidenceThreshold))
            : defaultConfidenceThreshold
        let uncertainSpans = spans.filter { $0.confidence < threshold }
        guard !uncertainSpans.isEmpty else {
            return [UncertainTextSegment(id: 0, text: text, span: nil)]
        }

        let units = Array(text.utf16)
        let len = units.count
        let normalized = normalizedUncertainSpans(uncertainSpans)
        guard !normalized.isEmpty else {
            return [UncertainTextSegment(id: 0, text: text, span: nil)]
        }

        func slice(_ start: Int, _ end: Int) -> String {
            String(decoding: units[start..<end], as: UTF16.self)
        }

        var segments: [UncertainTextSegment] = []
        var nextId = 0
        var cursor = 0

        for item in normalized {
            let (resolvedStart, resolvedEnd) = resolveRange(
                for: item,
                units: units,
                len: len,
                cursor: cursor
            )

            if resolvedStart == -1 || resolvedEnd <= cursor { continue }
            let effectiveStart = max(cursor, resolvedStart)
            if effectiveStart > cursor {
                segments.append(
                    UncertainTextSegment(id: nextId, text: slice(cursor, effectiveStart), span: nil)
                )
                nextId += 1
            }
            if resolvedEnd > effectiveStart {
                // Always emit the effective (clamped, cursor-adjusted) span range so
                // exact clamped matches and overlapping spans never surface raw
                // out-of-range offsets to highlighters.
                let clampedSpanStart = max(0, min(len, effectiveStart))
                let clampedSpanEnd = max(clampedSpanStart, min(len, resolvedEnd))
                if clampedSpanEnd > clampedSpanStart {
                    let spanValue = UncertainSpan(
                        start: clampedSpanStart,
                        end: clampedSpanEnd,
                        text: item.span.text,
                        confidence: item.span.confidence,
                        isEntityOrNumber: item.span.isEntityOrNumber
                    )
                    segments.append(
                        UncertainTextSegment(
                            id: nextId,
                            text: slice(clampedSpanStart, clampedSpanEnd),
                            span: spanValue
                        )
                    )
                    nextId += 1
                }
            }
            cursor = resolvedEnd
        }

        if cursor < len {
            let tail = slice(cursor, len)
            if !tail.isEmpty {
                segments.append(UncertainTextSegment(id: nextId, text: tail, span: nil))
            }
        }
        if segments.isEmpty {
            return [UncertainTextSegment(id: 0, text: text, span: nil)]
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
        if regexMatches(leadingClosingPunctRegex, cleanProvisional) {
            return (committed, "", cleanProvisional)
        }
        if regexMatches(thaiEndRegex, committed) && regexMatches(thaiStartRegex, cleanProvisional) {
            return (committed, "", cleanProvisional)
        }
        return (committed, " ", cleanProvisional)
    }
}
