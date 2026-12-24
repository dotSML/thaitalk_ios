import SwiftUI
import KhuuCore

private let fixScheme = "khuu"
private let fixHost = "fix"
private let fixLinkURL = URL(string: "khuu://fix")
private let provisionalOpacity = 0.85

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
                if url.scheme == fixScheme, url.host == fixHost, let onTapUncertain {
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
            result.append(attributedSegment(segment))
        }
        if !separator.isEmpty {
            result.append(attributedSeparator(separator))
        }
        if !provisional.isEmpty {
            result.append(attributedProvisional(provisional))
        }
        return result
    }

    private func attributedSegment(_ segment: UncertainTextSegment) -> AttributedString {
        var part = AttributedString(segment.text)
        part.foregroundColor = primaryColor
        if segment.span != nil {
            part.underlineStyle = Text.LineStyle(
                pattern: .dot,
                color: Tw.amber500.opacity(0.9)
            )
            if onTapUncertain != nil {
                part.link = fixLinkURL
            }
        }
        return part
    }

    private func attributedSeparator(_ separator: String) -> AttributedString {
        var sep = AttributedString(separator)
        sep.foregroundColor = secondaryColor
        return sep
    }

    private func attributedProvisional(_ provisional: String) -> AttributedString {
        var prov = AttributedString(provisional)
        prov.foregroundColor = secondaryColor.opacity(provisionalOpacity)
        // Avoid synthetic italic on NotoSansThai (clips/slants stacked tone marks).
        if !KhuuFont.containsThai(provisional) {
            prov.font = font.italic()
        }
        return prov
    }
}
