import KhuuCore
import SwiftUI

public extension Color {
    init(hex: UInt32, alpha: Double = 1.0) {
        let r = Double((hex >> 16) & 0xFF) / 255.0
        let g = Double((hex >> 8) & 0xFF) / 255.0
        let b = Double(hex & 0xFF) / 255.0
        self.init(.sRGB, red: r, green: g, blue: b, opacity: alpha)
    }
}

/// Exact Tailwind v4 color tokens mirrored from the original Khuu design system.
public enum Tw {
    public static let teal50  = Color(hex: 0xF0FDFA)
    public static let teal200 = Color(hex: 0x99F6E4)
    public static let teal300 = Color(hex: 0x5EEAD4)
    public static let teal500 = Color(hex: 0x14B8A6)
    public static let teal600 = Color(hex: 0x0D9488)
    public static let teal700 = Color(hex: 0x0F766E)
    public static let teal800 = Color(hex: 0x115E59)
    public static let teal900 = Color(hex: 0x134E4A)
    public static let teal950 = Color(hex: 0x042F2E)

    public static let blue200 = Color(hex: 0xBFDBFE)
    public static let blue300 = Color(hex: 0x93C5FD)
    public static let blue400 = Color(hex: 0x60A5FA)
    public static let blue500 = Color(hex: 0x3B82F6)
    public static let blue600 = Color(hex: 0x2563EB)
    public static let blue700 = Color(hex: 0x1D4ED8)
    public static let blue800 = Color(hex: 0x1E40AF)
    public static let blue900 = Color(hex: 0x1E3A8A)

    public static let rose50  = Color(hex: 0xFFF1F2)
    public static let rose200 = Color(hex: 0xFECDD3)
    public static let rose300 = Color(hex: 0xFDA4AF)
    public static let rose500 = Color(hex: 0xF43F5E)
    public static let rose600 = Color(hex: 0xE11D48)
    public static let rose800 = Color(hex: 0x9F1239)
    public static let rose950 = Color(hex: 0x4C0519)

    public static let emerald50  = Color(hex: 0xECFDF5)
    public static let emerald200 = Color(hex: 0xA7F3D0)
    public static let emerald300 = Color(hex: 0x6EE7B7)
    public static let emerald400 = Color(hex: 0x34D399)
    public static let emerald500 = Color(hex: 0x10B981)
    public static let emerald600 = Color(hex: 0x059669)
    public static let emerald800 = Color(hex: 0x065F46)
    public static let emerald900 = Color(hex: 0x064E3B)

    public static let amber50  = Color(hex: 0xFFFBEB)
    public static let amber200 = Color(hex: 0xFDE68A)
    public static let amber300 = Color(hex: 0xFCD34D)
    public static let amber500 = Color(hex: 0xF59E0B)
    public static let amber600 = Color(hex: 0xD97706)
    public static let amber800 = Color(hex: 0x92400E)
    public static let amber950 = Color(hex: 0x451A03)

    public static let violet50  = Color(hex: 0xF5F3FF)
    public static let violet200 = Color(hex: 0xDDD6FE)
    public static let violet300 = Color(hex: 0xC4B5FD)
    public static let violet500 = Color(hex: 0x8B5CF6)
    public static let violet600 = Color(hex: 0x7C3AED)
    public static let violet800 = Color(hex: 0x5B21B6)

    public static let sky300 = Color(hex: 0x7DD3FC)
    public static let sky600 = Color(hex: 0x0284C7)
    public static let sky800 = Color(hex: 0x075985)

    public static let indigo300 = Color(hex: 0xA5B4FC)
    public static let indigo600 = Color(hex: 0x4F46E5)
    public static let indigo800 = Color(hex: 0x3730A3)

    public static let slate100 = Color(hex: 0xF1F5F9)
    public static let slate200 = Color(hex: 0xE2E8F0)
    public static let slate300 = Color(hex: 0xCBD5E1)
    public static let slate400 = Color(hex: 0x94A3B8)
    public static let slate600 = Color(hex: 0x475569)
    public static let slate700 = Color(hex: 0x334155)
    public static let slate800 = Color(hex: 0x1E293B)
    public static let slate900 = Color(hex: 0x0F172A)
}

public enum PaneBorderState: Sendable {
    case idle
    case yourTurn
    case autoIdle
    case autoSpeakingHere
    case receivingOrSpeaking
    case recording
}

/// ThaiTalk Khuu design palette matching the web app's refined sapphire, jade-teal, and couple-rose visual language.
public enum KhuuTheme {
    // Primary Brand Colors
    public static let sapphire = Tw.blue600
    public static let deepSapphire = Tw.blue700
    public static let teal = Tw.teal600
    public static let deepTeal = Tw.teal700
    public static let coupleRose = Tw.rose600
    public static let emerald = Tw.emerald600
    public static let dangerRed = Tw.rose600

    // Gathering 6-Speaker Palette (violet, sky, amber, rose, emerald, indigo — no teal so Thai side stays distinct)
    public static let speakerPalette: [Color] = [
        Tw.violet600,
        Tw.sky600,
        Tw.amber600,
        Tw.rose600,
        Tw.emerald600,
        Tw.indigo600,
    ]

    private static let speakerInkLight: [Color] = [
        Tw.violet800, Tw.sky800, Tw.amber800, Tw.rose800, Tw.emerald800, Tw.indigo800,
    ]

    private static let speakerInkDark: [Color] = [
        Tw.violet300, Tw.sky300, Tw.amber300, Tw.rose300, Tw.emerald300, Tw.indigo300,
    ]

    private static func speakerIndex(_ index: Int) -> Int {
        let count = speakerPalette.count
        guard count > 0 else { return 0 }
        let remainder = index % count
        return remainder >= 0 ? remainder : remainder + count
    }

    public static func speakerColor(index: Int) -> Color {
        speakerPalette[speakerIndex(index)]
    }

    public static func speakerInk(index: Int, _ scheme: ColorScheme) -> Color {
        let safe = speakerIndex(index)
        return scheme == .dark ? speakerInkDark[safe] : speakerInkLight[safe]
    }

    public static func speakerTint(index: Int, _ scheme: ColorScheme) -> Color {
        speakerColor(index: index).opacity(scheme == .dark ? 0.20 : 0.10)
    }

    public static func accent(for lang: LanguageCode) -> Color {
        lang == .th ? deepTeal : deepSapphire
    }

    public static func accentFill(for lang: LanguageCode, _ scheme: ColorScheme) -> Color {
        if lang == .th {
            return tealFill(scheme)
        }
        return infoFill(scheme)
    }

    public static func accentText(for lang: LanguageCode, _ scheme: ColorScheme) -> Color {
        if lang == .th {
            return tealText(scheme)
        }
        return infoText(scheme)
    }

    public static func phoneticText(_ scheme: ColorScheme) -> Color {
        tealText(scheme)
    }

    private static func adaptiveColor(light: UInt32, dark: UInt32, _ scheme: ColorScheme) -> Color {
        Color(hex: scheme == .dark ? dark : light)
    }

    public static func successText(_ scheme: ColorScheme) -> Color {
        adaptiveColor(light: KhuuColorTokens.lightSuccessText, dark: KhuuColorTokens.darkSuccessText, scheme)
    }

    public static func warningText(_ scheme: ColorScheme) -> Color {
        adaptiveColor(light: KhuuColorTokens.lightWarningText, dark: KhuuColorTokens.darkWarningText, scheme)
    }

    public static func dangerText(_ scheme: ColorScheme) -> Color {
        adaptiveColor(light: KhuuColorTokens.lightDangerText, dark: KhuuColorTokens.darkDangerText, scheme)
    }

    public static func infoText(_ scheme: ColorScheme) -> Color {
        adaptiveColor(light: KhuuColorTokens.lightInfoText, dark: KhuuColorTokens.darkInfoText, scheme)
    }

    public static func violetText(_ scheme: ColorScheme) -> Color {
        adaptiveColor(light: KhuuColorTokens.lightVioletText, dark: KhuuColorTokens.darkVioletText, scheme)
    }

    public static func tealText(_ scheme: ColorScheme) -> Color {
        adaptiveColor(light: KhuuColorTokens.lightTealText, dark: KhuuColorTokens.darkTealText, scheme)
    }

    public static func successFill(_ scheme: ColorScheme) -> Color {
        adaptiveColor(light: KhuuColorTokens.lightSuccessFill, dark: KhuuColorTokens.darkSuccessFill, scheme)
    }

    public static func warningFill(_ scheme: ColorScheme) -> Color {
        adaptiveColor(light: KhuuColorTokens.lightWarningFill, dark: KhuuColorTokens.darkWarningFill, scheme)
    }

    public static func dangerFill(_ scheme: ColorScheme) -> Color {
        adaptiveColor(light: KhuuColorTokens.lightDangerFill, dark: KhuuColorTokens.darkDangerFill, scheme)
    }

    public static func infoFill(_ scheme: ColorScheme) -> Color {
        adaptiveColor(light: KhuuColorTokens.lightInfoFill, dark: KhuuColorTokens.darkInfoFill, scheme)
    }

    public static func tealFill(_ scheme: ColorScheme) -> Color {
        adaptiveColor(light: KhuuColorTokens.lightTealFill, dark: KhuuColorTokens.darkTealFill, scheme)
    }

    public static func controlBorder(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Tw.slate700 : Tw.slate300
    }

    public static func paneBackground(for lang: LanguageCode, _ scheme: ColorScheme) -> Color {
        if lang == .th {
            return adaptiveColor(light: KhuuColorTokens.lightPaneThai, dark: KhuuColorTokens.darkPaneThai, scheme)
        }
        return adaptiveColor(light: KhuuColorTokens.lightPanePartner, dark: KhuuColorTokens.darkPanePartner, scheme)
    }

    public static func canvasBackground(_ scheme: ColorScheme) -> Color {
        adaptiveColor(light: KhuuColorTokens.lightCanvas, dark: KhuuColorTokens.darkCanvas, scheme)
    }

    public static func surfaceBackground(_ scheme: ColorScheme) -> Color {
        adaptiveColor(light: KhuuColorTokens.lightSurface, dark: KhuuColorTokens.darkSurface, scheme)
    }

    public static func elevatedSurface(_ scheme: ColorScheme) -> Color {
        adaptiveColor(light: KhuuColorTokens.lightElevatedSurface, dark: KhuuColorTokens.darkElevatedSurface, scheme)
    }

    public static func walkieIncomingBubble(_ scheme: ColorScheme) -> Color {
        adaptiveColor(light: KhuuColorTokens.white, dark: KhuuColorTokens.darkWalkieIncomingBubble, scheme)
    }

    public static func subtleBorder(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Tw.slate800 : Tw.slate200
    }

    public static func primaryText(_ scheme: ColorScheme) -> Color {
        adaptiveColor(light: KhuuColorTokens.lightPrimaryText, dark: KhuuColorTokens.darkPrimaryText, scheme)
    }

    public static func secondaryText(_ scheme: ColorScheme) -> Color {
        adaptiveColor(light: KhuuColorTokens.lightSecondaryText, dark: KhuuColorTokens.darkSecondaryText, scheme)
    }

    public static func turnBorderColor(_ state: PaneBorderState, lang: LanguageCode, _ scheme: ColorScheme) -> Color {
        switch state {
        case .idle:
            return .clear
        case .recording:
            return Tw.rose500
        case .receivingOrSpeaking:
            return Tw.emerald500
        case .autoSpeakingHere:
            return lang == .th ? Tw.teal500 : Tw.blue500
        case .autoIdle:
            if lang == .th {
                return scheme == .dark ? Tw.teal900 : Tw.teal200
            }
            return scheme == .dark ? Tw.blue900 : Tw.blue200
        case .yourTurn:
            if lang == .th {
                return scheme == .dark ? Tw.teal800 : Tw.teal300
            }
            return scheme == .dark ? Tw.blue800 : Tw.blue300
        }
    }

    public static func toneColor(_ tone: ToneRegister) -> Color {
        switch tone {
        case .couple: return coupleRose
        case .casual: return Tw.slate600
        case .polite: return deepTeal
        }
    }

    public static func toneText(_ tone: ToneRegister, _ scheme: ColorScheme) -> Color {
        switch tone {
        case .couple: return scheme == .dark ? Tw.rose300 : Tw.rose800
        case .casual: return scheme == .dark ? Tw.slate300 : Tw.slate700
        case .polite: return scheme == .dark ? Tw.teal300 : Tw.teal800
        }
    }

    public static func toneFill(_ tone: ToneRegister, _ scheme: ColorScheme) -> Color {
        switch tone {
        case .couple: return scheme == .dark ? Tw.rose950.opacity(0.6) : Tw.rose50
        case .casual: return elevatedSurface(scheme)
        case .polite: return scheme == .dark ? Tw.teal950.opacity(0.6) : Tw.teal50
        }
    }

    public static func toneBorder(_ tone: ToneRegister, _ scheme: ColorScheme) -> Color {
        switch tone {
        case .couple: return scheme == .dark ? Tw.rose800 : Tw.rose200
        case .casual: return subtleBorder(scheme)
        case .polite: return scheme == .dark ? Tw.teal800 : Tw.teal200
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
