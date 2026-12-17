import KhuuCore
import SwiftUI
import UIKit

/// Thai-safe Dynamic Type typography and font helpers matching Khuu's Noto Sans Thai + display line-height rules.
public enum KhuuFont {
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

    public static func scaledPointSize(_ baseSize: CGFloat, relativeTo textStyle: Font.TextStyle) -> CGFloat {
        UIFontMetrics(forTextStyle: uiTextStyle(for: textStyle)).scaledValue(for: baseSize)
    }

    public static func containsThai(_ text: String) -> Bool {
        text.unicodeScalars.contains { $0.value >= 0x0E00 && $0.value <= 0x0E7F }
    }

    private static func scaledTextStyle(for size: CGFloat) -> Font.TextStyle {
        switch size {
        case ..<11.5: return .caption2
        case ..<12.5: return .caption
        case ..<13.5: return .footnote
        case ..<15.5: return .subheadline
        case ..<18: return .body
        case ..<21: return .title3
        case ..<24: return .title2
        case ..<30: return .title
        default: return .largeTitle
        }
    }

    public static func display(_ lang: LanguageCode, size: CGFloat, relativeTo textStyle: Font.TextStyle = .title2) -> Font {
        if lang == .th {
            return .custom("NotoSansThai-Bold", size: size, relativeTo: textStyle)
        }
        return .system(scaledTextStyle(for: size), design: .default, weight: .bold)
    }

    public static func body(_ lang: LanguageCode, size: CGFloat = 15, weight: Font.Weight = .regular, relativeTo textStyle: Font.TextStyle = .body) -> Font {
        if lang == .th {
            let name: String
            switch weight {
            case .bold, .heavy, .black: name = "NotoSansThai-Bold"
            case .semibold: name = "NotoSansThai-SemiBold"
            case .medium: name = "NotoSansThai-Medium"
            default: name = "NotoSansThai-Regular"
            }
            return .custom(name, size: size, relativeTo: textStyle)
        }
        return .system(scaledTextStyle(for: size), design: .default, weight: weight)
    }

    /// Dynamic-Type-scaled line spacing so Thai tone marks never clip at large accessibility sizes.
    public static func lineSpacing(
        _ lang: LanguageCode,
        size: CGFloat,
        relativeTo textStyle: Font.TextStyle = .body
    ) -> CGFloat {
        let base = lang == .th ? round(size * 0.45) : round(size * 0.16)
        return round(scaledPointSize(base, relativeTo: textStyle))
    }
}

private struct ThaiTextModifier: ViewModifier {
    let applyThaiTypesetting: Bool
    @ScaledMetric private var scaledSpacing: CGFloat

    init(lineSpacing: CGFloat, applyThaiTypesetting: Bool = true) {
        self.applyThaiTypesetting = applyThaiTypesetting
        self._scaledSpacing = ScaledMetric(wrappedValue: lineSpacing, relativeTo: .body)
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
    func thaiText(lineSpacing: CGFloat = 5) -> some View {
        modifier(ThaiTextModifier(lineSpacing: lineSpacing, applyThaiTypesetting: true))
    }

    /// Applies `.typesettingLanguage(.thai)` only when `lang == .th` so pure EN/ET text retains native Latin metrics.
    func thaiText(for lang: LanguageCode, lineSpacing: CGFloat? = nil) -> some View {
        let spacing = lineSpacing ?? (lang == .th ? 5 : 2)
        return modifier(ThaiTextModifier(lineSpacing: spacing, applyThaiTypesetting: lang == .th))
    }

    /// Applies `.typesettingLanguage(.thai)` only if `text` contains Thai Unicode scalars.
    func thaiTextIfNeeded(_ text: String, lineSpacing: CGFloat = 5) -> some View {
        let isThai = KhuuFont.containsThai(text)
        return modifier(ThaiTextModifier(lineSpacing: isThai ? lineSpacing : min(2, lineSpacing), applyThaiTypesetting: isThai))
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
