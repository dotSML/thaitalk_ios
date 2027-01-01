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

/// Exact Tailwind v4 color tokens mirrored for compatibility, plus warm Stone neutrals for Bangkok Sunset.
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

    public static let orange50  = Color(hex: 0xFFF7ED)
    public static let orange200 = Color(hex: 0xFED7AA)
    public static let orange300 = Color(hex: 0xFDBA74)
    public static let orange500 = Color(hex: 0xF97316)
    public static let orange600 = Color(hex: 0xEA580C)
    public static let orange700 = Color(hex: 0xC2410C)
    public static let orange800 = Color(hex: 0x9A3412)
    public static let orange950 = Color(hex: 0x431407)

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
    public static let amber400 = Color(hex: 0xFBBF24)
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

    // Warm Bangkok Sunset Stone Scale
    public static let stone50  = Color(hex: 0xF6F4F1)
    public static let stone100 = Color(hex: 0xF1EDE7)
    public static let stone200 = Color(hex: 0xE7E2DA)
    public static let stone300 = Color(hex: 0xD6CFC5)
    public static let stone400 = Color(hex: 0x8C847C)
    public static let stone500 = Color(hex: 0x79716B)
    public static let stone600 = Color(hex: 0x57534E)
    public static let stone700 = Color(hex: 0x2A2522)
    public static let stone800 = Color(hex: 0x262220)
    public static let stone900 = Color(hex: 0x1C1917)
    public static let stone950 = Color(hex: 0x0C0A09)

    // Legacy aliases mapped to warm stone so existing UI harmonizes automatically
    public static let slate100 = stone100
    public static let slate200 = stone200
    public static let slate300 = stone300
    public static let slate400 = stone400
    public static let slate600 = stone600
    public static let slate700 = stone700
    public static let slate800 = stone800
    public static let slate900 = stone900
}

public enum PaneBorderState: Sendable {
    case idle
    case yourTurn
    case autoIdle
    case autoSpeakingHere
    case receivingOrSpeaking
    case recording
}

/// Unified "Bangkok Sunset" design palette: warm porcelain + burnt marigold (light) and warm obsidian + temple gold (dark),
/// paired with Jade Teal as the complementary partner language accent.
public enum KhuuTheme {
    // Primary Brand Colors
    public static let burntMarigold = Color(hex: KhuuColorTokens.lightAccentFill)
    public static let deepMarigold = Color(hex: KhuuColorTokens.lightAccentText)
    public static let templeGold = Color(hex: KhuuColorTokens.darkAccentFill)
    public static let templeGoldHover = Tw.amber400
    public static let templeGoldInk = Color(hex: KhuuColorTokens.darkAccentInk)

    public static let sapphire = Tw.teal600
    public static let deepSapphire = Tw.teal700
    public static let teal = Tw.teal600
    public static let deepTeal = Tw.teal700
    public static let coupleRose = Tw.rose600
    public static let emerald = Tw.emerald600
    public static let dangerRed = Color(hex: KhuuColorTokens.lightDangerFill)

    // Gathering 6-Speaker Palette (distinct from warm marigold/gold and jade teal)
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

    // MARK: - Bangkok Sunset Brand Accent

    public static func sunsetAccent(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? templeGold : burntMarigold
    }

    public static func sunsetAccentHover(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? templeGoldHover : deepMarigold
    }

    public static func sunsetAccentInk(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? templeGoldInk : .white
    }

    public static func sunsetAccentText(_ scheme: ColorScheme) -> Color {
        adaptiveColor(light: KhuuColorTokens.lightAccentText, dark: KhuuColorTokens.darkAccentText, scheme)
    }

    public static func sunsetAccentGlow(_ scheme: ColorScheme) -> Color {
        scheme == .dark
            ? Color(hex: KhuuColorTokens.darkAccentFill, alpha: 0.14)
            : Color(hex: KhuuColorTokens.lightAccentFill, alpha: 0.10)
    }

    // MARK: - Language Accents (Thai = Burnt Marigold / Gold, Partner = Jade Teal)

    public static func accent(for lang: LanguageCode) -> Color {
        lang == .th ? burntMarigold : deepTeal
    }

    public static func accentFill(for lang: LanguageCode, _ scheme: ColorScheme) -> Color {
        if lang == .th {
            // Solid pill buttons across Khuu pair accentFill with white text; deepMarigold (7.2:1) keeps white crisp in both modes.
            return scheme == .dark ? Color(hex: 0xB45309) : burntMarigold
        }
        return tealFill(scheme)
    }

    public static func accentText(for lang: LanguageCode, _ scheme: ColorScheme) -> Color {
        if lang == .th {
            return sunsetAccentText(scheme)
        }
        return tealText(scheme)
    }

    public static func phoneticText(_ scheme: ColorScheme) -> Color {
        sunsetAccentText(scheme)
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

    public static func successGlow(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color(hex: 0x34D399, alpha: 0.14) : Color(hex: 0x047857, alpha: 0.12)
    }

    public static func dangerGlow(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color(hex: 0xF87171, alpha: 0.12) : Color(hex: 0xDC2626, alpha: 0.10)
    }

    // MARK: - Borders & Surfaces

    public static func subtleBorder(_ scheme: ColorScheme) -> Color {
        scheme == .dark
            ? Color(hex: 0xF5F0EB, alpha: 0.09)
            : Color(hex: 0x1C1917, alpha: 0.08)
    }

    public static func strongBorder(_ scheme: ColorScheme) -> Color {
        scheme == .dark
            ? Color(hex: 0xF5F0EB, alpha: 0.18)
            : Color(hex: 0x1C1917, alpha: 0.16)
    }

    public static func controlBorder(_ scheme: ColorScheme) -> Color {
        strongBorder(scheme)
    }

    public static func fieldBackground(_ scheme: ColorScheme) -> Color {
        adaptiveColor(light: KhuuColorTokens.lightField, dark: KhuuColorTokens.darkField, scheme)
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

    public static func primaryText(_ scheme: ColorScheme) -> Color {
        adaptiveColor(light: KhuuColorTokens.lightPrimaryText, dark: KhuuColorTokens.darkPrimaryText, scheme)
    }

    public static func secondaryText(_ scheme: ColorScheme) -> Color {
        adaptiveColor(light: KhuuColorTokens.lightSecondaryText, dark: KhuuColorTokens.darkSecondaryText, scheme)
    }

    public static func mutedText(_ scheme: ColorScheme) -> Color {
        adaptiveColor(light: KhuuColorTokens.lightMutedText, dark: KhuuColorTokens.darkMutedText, scheme)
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
            return lang == .th ? sunsetAccent(scheme) : Tw.teal500
        case .autoIdle:
            if lang == .th {
                return scheme == .dark ? Tw.amber800.opacity(0.6) : Tw.orange200
            }
            return scheme == .dark ? Tw.teal900 : Tw.teal200
        case .yourTurn:
            if lang == .th {
                return scheme == .dark ? Tw.amber500.opacity(0.7) : Tw.orange300
            }
            return scheme == .dark ? Tw.teal800 : Tw.teal300
        }
    }

    public static func toneColor(_ tone: ToneRegister) -> Color {
        switch tone {
        case .couple: return coupleRose
        case .casual: return Tw.stone600
        case .polite: return deepTeal
        }
    }

    public static func toneText(_ tone: ToneRegister, _ scheme: ColorScheme) -> Color {
        switch tone {
        case .couple: return scheme == .dark ? Tw.rose300 : Tw.rose800
        case .casual: return secondaryText(scheme)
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
