import SwiftUI

/// Thai-safe typography and font helpers matching the PWA's Noto Sans Thai + display line-height rules.
public enum KhuuFont {
    public static func display(_ lang: LanguageCode, size: CGFloat, relativeTo textStyle: Font.TextStyle = .title2) -> Font {
        if lang == .th {
            return .custom("NotoSansThai-Bold", size: size, relativeTo: textStyle)
        }
        return .system(size: size, weight: .bold)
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
        return .system(size: size, weight: weight)
    }

    /// Extra line spacing added on top of native font metrics so Thai tone marks never clip.
    public static func lineSpacing(_ lang: LanguageCode, size: CGFloat) -> CGFloat {
        lang == .th ? round(size * 0.45) : round(size * 0.16)
    }
}

private struct ThaiTextModifier: ViewModifier {
    let lineSpacing: CGFloat

    func body(content: Content) -> some View {
        content
            .typesettingLanguage(.init(languageCode: .thai))
            .tracking(0)
            .lineSpacing(lineSpacing)
    }
}

public extension View {
    func thaiText(lineSpacing: CGFloat = 5) -> some View {
        modifier(ThaiTextModifier(lineSpacing: lineSpacing))
    }
}
