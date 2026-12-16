import SwiftUI

/// ThaiTalk Khuu design palette matching the web app's sapphire/teal/couple-rose visual language.
public enum KhuuTheme {
    // Primary Brand Colors
    public static let sapphire = Color(red: 0.145, green: 0.388, blue: 0.922)       // #2563EB (EN/ET side)
    public static let teal = Color(red: 0.051, green: 0.580, blue: 0.533)           // #0D9488 (Thai side)
    public static let coupleRose = Color(red: 0.882, green: 0.114, blue: 0.282)     // #E11D48
    public static let proViolet = Color(red: 0.486, green: 0.227, blue: 0.929)      // #7C3AED
    public static let amber = Color(red: 0.851, green: 0.467, blue: 0.024)          // #D97706
    public static let emerald = Color(red: 0.020, green: 0.588, blue: 0.412)        // #059669
    public static let dangerRed = Color(red: 0.863, green: 0.149, blue: 0.149)      // #DC2626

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
        lang == .th ? teal : sapphire
    }

    public static func canvasBackground(_ scheme: ColorScheme) -> Color {
        scheme == .dark
            ? Color(red: 0.043, green: 0.067, blue: 0.090) // #0B1117
            : Color(red: 0.973, green: 0.976, blue: 0.980) // #F8F9FA
    }

    public static func surfaceBackground(_ scheme: ColorScheme) -> Color {
        scheme == .dark
            ? Color(red: 0.067, green: 0.098, blue: 0.137) // #111923
            : Color.white
    }

    public static func elevatedSurface(_ scheme: ColorScheme) -> Color {
        scheme == .dark
            ? Color(red: 0.102, green: 0.141, blue: 0.192)
            : Color(red: 0.945, green: 0.953, blue: 0.965)
    }

    public static func subtleBorder(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color.white.opacity(0.10) : Color.black.opacity(0.08)
    }

    public static func primaryText(_ scheme: ColorScheme) -> Color {
        scheme == .dark
            ? Color(red: 0.945, green: 0.961, blue: 0.976)
            : Color(red: 0.067, green: 0.094, blue: 0.153)
    }

    public static func secondaryText(_ scheme: ColorScheme) -> Color {
        scheme == .dark
            ? Color(red: 0.620, green: 0.690, blue: 0.770)
            : Color(red: 0.392, green: 0.455, blue: 0.545)
    }

    public static func toneColor(_ tone: ToneRegister) -> Color {
        switch tone {
        case .couple: return coupleRose
        case .casual: return teal
        case .polite: return sapphire
        }
    }
}
