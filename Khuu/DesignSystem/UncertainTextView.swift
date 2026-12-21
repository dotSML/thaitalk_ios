import SwiftUI
import KhuuCore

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
        let containsThai = KhuuFont.containsThai(joined.committed)
            || KhuuFont.containsThai(joined.provisional)

        Text(buildAttributedString(segments: segments, separator: joined.separator, provisional: joined.provisional))
            .font(font)
            .tint(primaryColor)
            .if(containsThai) { $0.typesettingLanguage(.init(languageCode: .thai)) }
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
