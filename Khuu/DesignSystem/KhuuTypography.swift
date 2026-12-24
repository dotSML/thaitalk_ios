import KhuuCore
import SwiftUI
import UIKit

private let thaiUnicodeScalarRange: ClosedRange<UInt32> = 0x0E00...0x0E7F
private let defaultThaiLineSpacing: CGFloat = 5
private let defaultNonThaiLineSpacing: CGFloat = 2

/// Thai-safe Dynamic Type typography and font helpers matching Khuu's Noto Sans Thai + display line-height rules.
public enum KhuuFont {
    /// Extra leading added between Thai lines as a fraction of the base point size.
    /// Stacked upper vowels and tone marks (◌ั, ◌ี, ◌้, ◌๋) need more room than Latin text.
    public static let thaiLineSpacingRatio: CGFloat = 0.45
    public static let latinLineSpacingRatio: CGFloat = 0.16
    private static let thaiNaturalLineHeightFactor: CGFloat = 1.32
    private static let latinNaturalLineHeightFactor: CGFloat = 1.20
    private static let boldFontName = "NotoSansThai-Bold"
    private static let semiboldFontName = "NotoSansThai-SemiBold"
    private static let mediumFontName = "NotoSansThai-Medium"
    private static let regularFontName = "NotoSansThai-Regular"

    public static func uiTextStyle(for textStyle: Font.TextStyle) -> UIFont.TextStyle {
        switch textStyle {
        case .largeTitle: return .largeTitle
        case .title: return .title1
        case .title2: return .title2
        case .title3: return .title3
        case .headline: return .headline
        case .subheadline: return .subheadline
        case .callout: return .callout
        case .footnote: return .footnote
        case .caption: return .caption1
        case .caption2: return .caption2
        default: return .body
        }
    }

    public static func scaledPointSize(
        _ baseSize: CGFloat,
        relativeTo textStyle: Font.TextStyle,
        compatibleWith traitCollection: UITraitCollection? = nil
    ) -> CGFloat {
        UIFontMetrics(forTextStyle: uiTextStyle(for: textStyle))
            .scaledValue(for: baseSize, compatibleWith: traitCollection)
    }

    public static func containsThai(_ text: String) -> Bool {
        text.unicodeScalars.contains { thaiUnicodeScalarRange.contains($0.value) }
    }

    public static func display(_ lang: LanguageCode, size: CGFloat, relativeTo textStyle: Font.TextStyle = .title2) -> Font {
        if lang == .th {
            return .custom(boldFontName, size: size, relativeTo: textStyle)
        }
        return .system(size: scaledPointSize(size, relativeTo: textStyle), weight: .bold)
    }

    public static func body(_ lang: LanguageCode, size: CGFloat = 15, weight: Font.Weight = .regular, relativeTo textStyle: Font.TextStyle = .body) -> Font {
        if lang == .th {
            let name: String
            switch weight {
            case .bold, .heavy, .black: name = boldFontName
            case .semibold: name = semiboldFontName
            case .medium: name = mediumFontName
            default: name = regularFontName
            }
            return .custom(name, size: size, relativeTo: textStyle)
        }
        return .system(size: scaledPointSize(size, relativeTo: textStyle), weight: weight)
    }

    /// Unscaled base leading for a font size before Dynamic Type scaling.
    public static func baseLineSpacing(_ lang: LanguageCode, size: CGFloat) -> CGFloat {
        round(size * (lang == .th ? thaiLineSpacingRatio : latinLineSpacingRatio))
    }

    /// Dynamic-Type-scaled line spacing so Thai tone marks never clip at large accessibility sizes.
    public static func lineSpacing(
        _ lang: LanguageCode,
        size: CGFloat,
        relativeTo textStyle: Font.TextStyle = .body,
        compatibleWith traitCollection: UITraitCollection? = nil
    ) -> CGFloat {
        let base = baseLineSpacing(lang, size: size)
        return round(scaledPointSize(base, relativeTo: textStyle, compatibleWith: traitCollection))
    }

    /// Conservative minimum line box height for one line of text at the current Dynamic Type
    /// category, including natural ascender/descender room for stacked Thai marks plus the
    /// scaled inter-line leading. Useful for layout tests and custom pill/chip minimum heights.
    public static func diacriticSafeLineHeight(
        _ lang: LanguageCode,
        size: CGFloat,
        relativeTo textStyle: Font.TextStyle = .body,
        compatibleWith traitCollection: UITraitCollection? = nil
    ) -> CGFloat {
        let scaledSize = scaledPointSize(size, relativeTo: textStyle, compatibleWith: traitCollection)
        let factor = lang == .th ? thaiNaturalLineHeightFactor : latinNaturalLineHeightFactor
        let naturalHeight = ceil(scaledSize * factor)
        return naturalHeight + lineSpacing(
            lang,
            size: size,
            relativeTo: textStyle,
            compatibleWith: traitCollection
        )
    }
}

private struct ThaiTextModifier: ViewModifier {
    let applyThaiTypesetting: Bool
    @ScaledMetric private var scaledSpacing: CGFloat

    init(
        lineSpacing: CGFloat,
        relativeTo textStyle: Font.TextStyle = .body,
        applyThaiTypesetting: Bool = true
    ) {
        self.applyThaiTypesetting = applyThaiTypesetting
        self._scaledSpacing = ScaledMetric(wrappedValue: lineSpacing, relativeTo: textStyle)
    }

    func body(content: Content) -> some View {
        if applyThaiTypesetting {
            content
                .typesettingLanguage(.init(languageCode: .thai))
                .tracking(0)
                .lineSpacing(scaledSpacing)
        } else {
            content
                .lineSpacing(scaledSpacing)
        }
    }
}

public extension View {
    func thaiText(
        lineSpacing: CGFloat = 5,
        relativeTo textStyle: Font.TextStyle = .body
    ) -> some View {
        modifier(
            ThaiTextModifier(
                lineSpacing: lineSpacing,
                relativeTo: textStyle,
                applyThaiTypesetting: true
            )
        )
    }

    /// Applies `.typesettingLanguage(.thai)` only when `lang == .th` so pure EN/ET text retains native Latin metrics.
    func thaiText(
        for lang: LanguageCode,
        lineSpacing: CGFloat? = nil,
        relativeTo textStyle: Font.TextStyle = .body
    ) -> some View {
        let spacing = lineSpacing ?? (lang == .th ? defaultThaiLineSpacing : defaultNonThaiLineSpacing)
        return modifier(
            ThaiTextModifier(
                lineSpacing: spacing,
                relativeTo: textStyle,
                applyThaiTypesetting: lang == .th
            )
        )
    }

    /// Applies `.typesettingLanguage(.thai)` only if `text` contains Thai Unicode scalars.
    func thaiTextIfNeeded(
        _ text: String,
        lineSpacing: CGFloat = 5,
        relativeTo textStyle: Font.TextStyle = .body
    ) -> some View {
        let isThai = KhuuFont.containsThai(text)
        return modifier(
            ThaiTextModifier(
                lineSpacing: isThai ? lineSpacing : min(defaultNonThaiLineSpacing, lineSpacing),
                relativeTo: textStyle,
                applyThaiTypesetting: isThai
            )
        )
    }

    /// Single-line label that keeps its ideal width: it can never wrap digits one per line,
    /// hyphenate English words mid-word, or split Thai base + combining marks across lines.
    /// Use for chips, pills, steppers and button titles; let a parent `ViewThatFits` choose a
    /// more compact variant when the ideal width does not fit.
    func atomicLabel() -> some View {
        lineLimit(1)
            .fixedSize(horizontal: true, vertical: false)
    }

    /// Single-line label that may truncate or shrink slightly instead of wrapping (long names).
    func truncatingLabel(minimumScale: CGFloat = 0.85) -> some View {
        lineLimit(1)
            .minimumScaleFactor(minimumScale)
            .truncationMode(.tail)
    }
}
