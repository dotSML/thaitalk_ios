import Foundation

/// Canonical semantic palette hex values for Khuu's design tokens.
/// UI layers map these values to platform colors; contrast tests guard them in `KhuuCoreTests`.
public enum KhuuColorTokens {
    // MARK: Surfaces

    public static let lightCanvas: UInt32 = 0xF8F9FA
    public static let lightSurface: UInt32 = 0xFFFFFF
    public static let lightElevatedSurface: UInt32 = 0xF1F5F9
    public static let lightPaneThai: UInt32 = 0xF6FAF9
    public static let lightPanePartner: UInt32 = 0xF8FAFC
    public static let darkCanvas: UInt32 = 0x0B1117
    public static let darkSurface: UInt32 = 0x111923
    public static let darkElevatedSurface: UInt32 = 0x1B2634
    public static let darkPaneThai: UInt32 = 0x0D1519
    public static let darkPanePartner: UInt32 = 0x0B1117
    public static let darkWalkieIncomingBubble: UInt32 = 0x15202E

    public static let lightSurfaces: [UInt32] = [
        lightCanvas, lightSurface, lightElevatedSurface, lightPaneThai, lightPanePartner,
    ]

    public static let darkSurfaces: [UInt32] = [
        darkCanvas, darkSurface, darkElevatedSurface, darkPaneThai, darkPanePartner, darkWalkieIncomingBubble,
    ]

    // MARK: Semantic foreground text (WCAG AA >= 4.5:1 on every matching surface)

    public static let lightPrimaryText: UInt32 = 0x0F172A // slate-900
    public static let lightSecondaryText: UInt32 = 0x334155 // slate-700
    public static let darkPrimaryText: UInt32 = 0xF4F7FB
    public static let darkSecondaryText: UInt32 = 0xCBD5E1 // slate-300

    public static let lightSuccessText: UInt32 = 0x047857 // emerald-700
    public static let lightWarningText: UInt32 = 0x92400E // amber-800
    public static let lightDangerText: UInt32 = 0xBE123C // rose-700
    public static let lightInfoText: UInt32 = 0x1D4ED8 // blue-700
    public static let lightVioletText: UInt32 = 0x6D28D9 // violet-700
    public static let lightTealText: UInt32 = 0x115E59 // teal-800

    public static let darkSuccessText: UInt32 = 0x6EE7B7 // emerald-300
    public static let darkWarningText: UInt32 = 0xFCD34D // amber-300
    public static let darkDangerText: UInt32 = 0xFDA4AF // rose-300
    public static let darkInfoText: UInt32 = 0x93C5FD // blue-300
    public static let darkVioletText: UInt32 = 0xC4B5FD // violet-300
    public static let darkTealText: UInt32 = 0x5EEAD4 // teal-300

    public static let semanticTextTokens: [(light: UInt32, dark: UInt32)] = [
        (lightPrimaryText, darkPrimaryText),
        (lightSecondaryText, darkSecondaryText),
        (lightSuccessText, darkSuccessText),
        (lightWarningText, darkWarningText),
        (lightDangerText, darkDangerText),
        (lightInfoText, darkInfoText),
        (lightVioletText, darkVioletText),
        (lightTealText, darkTealText),
    ]

    // MARK: Solid fills paired with white foreground text (>= 4.5:1)

    public static let lightSuccessFill: UInt32 = 0x047857 // emerald-700
    public static let lightWarningFill: UInt32 = 0xB45309 // amber-700
    public static let lightDangerFill: UInt32 = 0xBE123C // rose-700
    public static let lightInfoFill: UInt32 = 0x1D4ED8 // blue-700
    public static let lightVioletFill: UInt32 = 0x7C3AED // violet-600
    public static let lightTealFill: UInt32 = 0x0F766E // teal-700

    public static let darkSuccessFill: UInt32 = 0x047857 // emerald-700
    public static let darkWarningFill: UInt32 = 0xB45309 // amber-700
    public static let darkDangerFill: UInt32 = 0xE11D48 // rose-600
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
