import Foundation

/// Canonical semantic palette hex values for Khuu's "Bangkok Sunset" design tokens.
/// UI layers map these values to platform colors; contrast tests guard them in `KhuuCoreTests`.
public enum KhuuColorTokens {
    // MARK: Surfaces (Bangkok Sunset warm porcelain / warm obsidian)

    public static let lightCanvas: UInt32 = 0xF6F4F1
    public static let lightSurface: UInt32 = 0xFFFFFF
    public static let lightElevatedSurface: UInt32 = 0xF1EDE7
    public static let lightField: UInt32 = 0xF4F1EC
    public static let lightPaneThai: UInt32 = 0xF7F1EB
    public static let lightPanePartner: UInt32 = 0xF4F3F0
    public static let darkCanvas: UInt32 = 0x0C0A09
    public static let darkSurface: UInt32 = 0x1C1917
    public static let darkElevatedSurface: UInt32 = 0x2A2522
    public static let darkField: UInt32 = 0x262220
    public static let darkPaneThai: UInt32 = 0x161210
    public static let darkPanePartner: UInt32 = 0x0C0A09
    public static let darkWalkieIncomingBubble: UInt32 = 0x241F1C

    public static let lightSurfaces: [UInt32] = [
        lightCanvas, lightSurface, lightElevatedSurface, lightField, lightPaneThai, lightPanePartner,
    ]

    public static let darkSurfaces: [UInt32] = [
        darkCanvas, darkSurface, darkElevatedSurface, darkField, darkPaneThai, darkPanePartner, darkWalkieIncomingBubble,
    ]

    // MARK: Semantic foreground text (WCAG AA >= 4.5:1 on every matching surface)

    public static let lightPrimaryText: UInt32 = 0x1C1917 // warm near-black ink
    public static let lightSecondaryText: UInt32 = 0x57534E // warm stone-600
    public static let lightMutedText: UInt32 = 0x79716B // metadata/eyebrows (>= 4.10:1)
    public static let darkPrimaryText: UInt32 = 0xF7F5F2 // warm off-white ink
    public static let darkSecondaryText: UInt32 = 0xB8B0A9 // warm stone-300
    public static let darkMutedText: UInt32 = 0x8C847C // metadata/eyebrows (>= 4.12:1)

    public static let lightAccentText: UInt32 = 0x9A3412 // deep burnt marigold
    public static let lightSuccessText: UInt32 = 0x047857 // emerald-700
    public static let lightWarningText: UInt32 = 0x92400E // amber-800
    public static let lightDangerText: UInt32 = 0xB91C1C // red-700
    public static let lightInfoText: UInt32 = 0x1D4ED8 // blue-700
    public static let lightVioletText: UInt32 = 0x6D28D9 // violet-700
    public static let lightTealText: UInt32 = 0x115E59 // teal-800

    public static let darkAccentText: UInt32 = 0xF59E0B // temple gold
    public static let darkSuccessText: UInt32 = 0x34D399 // emerald-400
    public static let darkWarningText: UInt32 = 0xFCD34D // amber-300
    public static let darkDangerText: UInt32 = 0xF87171 // red-400
    public static let darkInfoText: UInt32 = 0x93C5FD // blue-300
    public static let darkVioletText: UInt32 = 0xC4B5FD // violet-300
    public static let darkTealText: UInt32 = 0x5EEAD4 // teal-300

    public static let semanticTextTokens: [(light: UInt32, dark: UInt32)] = [
        (lightPrimaryText, darkPrimaryText),
        (lightSecondaryText, darkSecondaryText),
        (lightAccentText, darkAccentText),
        (lightSuccessText, darkSuccessText),
        (lightWarningText, darkWarningText),
        (lightDangerText, darkDangerText),
        (lightInfoText, darkInfoText),
        (lightVioletText, darkVioletText),
        (lightTealText, darkTealText),
    ]

    // MARK: Primary Sunset Accent Fills

    public static let lightAccentFill: UInt32 = 0xC2410C // burnt marigold (white ink = 5.18:1)
    public static let darkAccentFill: UInt32 = 0xF59E0B // temple gold (darkAccentInk = 8.44:1)
    public static let darkAccentInk: UInt32 = 0x211303 // warm espresso ink on gold

    // MARK: Solid fills paired with white foreground text (>= 4.5:1)

    public static let lightSuccessFill: UInt32 = 0x047857 // emerald-700
    public static let lightWarningFill: UInt32 = 0xB45309 // amber-700
    public static let lightDangerFill: UInt32 = 0xB91C1C // red-700
    public static let lightInfoFill: UInt32 = 0x1D4ED8 // blue-700
    public static let lightVioletFill: UInt32 = 0x7C3AED // violet-600
    public static let lightTealFill: UInt32 = 0x0F766E // teal-700

    public static let darkSuccessFill: UInt32 = 0x047857 // emerald-700
    public static let darkWarningFill: UInt32 = 0xB45309 // amber-700
    public static let darkDangerFill: UInt32 = 0xDC2626 // red-600
    public static let darkInfoFill: UInt32 = 0x2563EB // blue-600
    public static let darkVioletFill: UInt32 = 0x7C3AED // violet-600
    public static let darkTealFill: UInt32 = 0x0F766E // teal-700

    public static let fillTokens: [(light: UInt32, dark: UInt32)] = [
        (lightSuccessFill, darkSuccessFill),
        (lightWarningFill, darkWarningFill),
        (lightDangerFill, darkDangerFill),
        (lightInfoFill, darkInfoFill),
        (lightVioletFill, darkVioletFill),
        (lightTealFill, darkTealFill),
    ]

    public static let white: UInt32 = 0xFFFFFF
}

/// WCAG 2.x relative luminance and contrast ratio helpers for hex RGB colors.
public enum KhuuContrast {
    private static let redLuminanceCoefficient = 0.2126
    private static let greenLuminanceCoefficient = 0.7152
    private static let blueLuminanceCoefficient = 0.0722
    private static let luminanceOffset = 0.05
    private static let linearChannelThreshold = 0.03928
    private static let linearChannelDivisor = 12.92
    private static let gammaOffset = 0.055
    private static let gammaDivisor = 1.055
    private static let gammaExponent = 2.4
    private static let largeTextMinimumRatio = 3.0
    private static let normalTextMinimumRatio = 4.5

    public static func relativeLuminance(hex: UInt32) -> Double {
        let r = channel(hex >> 16)
        let g = channel(hex >> 8)
        let b = channel(hex)
        return redLuminanceCoefficient * r
            + greenLuminanceCoefficient * g
            + blueLuminanceCoefficient * b
    }

    public static func ratio(_ lhs: UInt32, _ rhs: UInt32) -> Double {
        let a = relativeLuminance(hex: lhs)
        let b = relativeLuminance(hex: rhs)
        return (max(a, b) + luminanceOffset) / (min(a, b) + luminanceOffset)
    }

    public static func passesAA(_ foreground: UInt32, on background: UInt32, largeText: Bool = false) -> Bool {
        ratio(foreground, background) >= (largeText ? largeTextMinimumRatio : normalTextMinimumRatio)
    }

    private static func channel(_ raw: UInt32) -> Double {
        let value = Double(raw & 0xFF) / 255.0
        return value <= linearChannelThreshold
            ? value / linearChannelDivisor
            : pow((value + gammaOffset) / gammaDivisor, gammaExponent)
    }
}
