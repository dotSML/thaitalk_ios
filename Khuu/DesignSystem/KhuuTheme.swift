import SwiftUI

/// ThaiTalk Khuu design palette matching the web app's refined sapphire, jade-teal, and couple-rose visual language.
public enum KhuuTheme {
    // Primary Brand Colors
    public static let sapphire = Color(red: 0.145, green: 0.388, blue: 0.922)       // #2563EB
    public static let deepSapphire = Color(red: 0.114, green: 0.306, blue: 0.847)   // #1D4ED8
    public static let teal = Color(red: 0.051, green: 0.580, blue: 0.533)           // #0D9488
    public static let deepTeal = Color(red: 0.059, green: 0.463, blue: 0.431)       // #0F766E
    public static let coupleRose = Color(red: 0.882, green: 0.114, blue: 0.282)     // #E11D48
    public static let proViolet = Color(red: 0.486, green: 0.227, blue: 0.929)      // #7C3AED
    public static let amber = Color(red: 0.851, green: 0.467, blue: 0.024)          // #D97706
    public static let emerald = Color(red: 0.020, green: 0.588, blue: 0.412)        // #059669
    public static let dangerRed = Color(red: 0.882, green: 0.114, blue: 0.282)      // #E11D48 (Rose 600)
    public static let inkSlate = Color(red: 0.059, green: 0.090, blue: 0.165)       // #0F172A

    // Gathering 6-Speaker Palette
    public static let speakerPalette: [Color] = [
        Color(red: 0.145, green: 0.388, blue: 0.922), // Sapphire
        Color(red: 0.051, green: 0.580, blue: 0.533), // Teal
        Color(red: 0.882, green: 0.114, blue: 0.282), // Rose
        Color(red: 0.851, green: 0.467, blue: 0.024), // Amber
        Color(red: 0.486, green: 0.227, blue: 0.929), // Violet
        Color(red: 0.020, green: 0.588, blue: 0.412), // Emerald
    ]

    public static func speakerColor(index: Int) -> Color {
        let safe = abs(index) % speakerPalette.count
        return speakerPalette[safe]
    }

    public static func accent(for lang: LanguageCode) -> Color {
        lang == .th ? deepTeal : deepSapphire
    }

    public static func brightAccent(for lang: LanguageCode) -> Color {
        lang == .th ? teal : sapphire
    }

    public static func paneBackground(for lang: LanguageCode, _ scheme: ColorScheme) -> Color {
        if lang == .th {
            return scheme == .dark
                ? Color(red: 0.047, green: 0.086, blue: 0.098) // #0C1619
                : Color(red: 0.957, green: 0.980, blue: 0.976) // #F4FAF9
        }
        return scheme == .dark
            ? Color(red: 0.043, green: 0.067, blue: 0.090) // #0B1117
            : Color(red: 0.973, green: 0.980, blue: 0.988) // #F8FAFC
    }

    public static func canvasBackground(_ scheme: ColorScheme) -> Color {
        scheme == .dark
            ? Color(red: 0.043, green: 0.067, blue: 0.090) // #0B1117
            : Color(red: 0.965, green: 0.973, blue: 0.982) // #F6F8FB
    }

    public static func surfaceBackground(_ scheme: ColorScheme) -> Color {
        scheme == .dark
            ? Color(red: 0.067, green: 0.098, blue: 0.137) // #111923
            : Color.white
    }

    public static func elevatedSurface(_ scheme: ColorScheme) -> Color {
        scheme == .dark
            ? Color(red: 0.106, green: 0.149, blue: 0.204) // #1B2634
            : Color(red: 0.945, green: 0.961, blue: 0.976) // #F1F5F9
    }

    public static func subtleBorder(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color.white.opacity(0.11) : Color.black.opacity(0.08)
    }

    public static func primaryText(_ scheme: ColorScheme) -> Color {
        scheme == .dark
            ? Color(red: 0.957, green: 0.969, blue: 0.984)
            : Color(red: 0.059, green: 0.090, blue: 0.165)
    }

    public static func secondaryText(_ scheme: ColorScheme) -> Color {
        scheme == .dark
            ? Color(red: 0.580, green: 0.655, blue: 0.745)
            : Color(red: 0.392, green: 0.455, blue: 0.545)
    }

    public static func toneColor(_ tone: ToneRegister) -> Color {
        switch tone {
        case .couple: return coupleRose
        case .casual: return deepSapphire
        case .polite: return deepTeal
        }
    }

    public static func toneIconName(_ tone: ToneRegister) -> String {
        switch tone {
        case .couple: return "heart.fill"
        case .casual: return "bubble.left.fill"
        case .polite: return "person.crop.circle.badge.checkmark"
        }
    }
}
