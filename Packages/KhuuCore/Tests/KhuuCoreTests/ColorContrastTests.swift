import Testing
@testable import KhuuCore

@Suite("Khuu semantic color contrast")
struct ColorContrastTests {
    @Test("contrast ratio matches WCAG extremes")
    func contrastRatioExtremes() {
        #expect(abs(KhuuContrast.ratio(0x000000, 0xFFFFFF) - 21.0) < 0.001)
        #expect(abs(KhuuContrast.ratio(0xFFFFFF, 0xFFFFFF) - 1.0) < 0.001)
    }

    @Test("semantic text tokens pass WCAG AA on every matching surface")
    func semanticTextTokensPassAA() {
        for (light, dark) in KhuuColorTokens.semanticTextTokens {
            for surface in KhuuColorTokens.lightSurfaces {
                let ratio = KhuuContrast.ratio(light, surface)
                #expect(ratio >= 4.5, "light token \(String(light, radix: 16)) on \(String(surface, radix: 16)) = \(ratio)")
            }
            for surface in KhuuColorTokens.darkSurfaces {
                let ratio = KhuuContrast.ratio(dark, surface)
                #expect(ratio >= 4.5, "dark token \(String(dark, radix: 16)) on \(String(surface, radix: 16)) = \(ratio)")
            }
        }
    }

    @Test("AA helper applies WCAG normal and large text thresholds")
    func passesAAThresholds() {
        #expect(KhuuContrast.passesAA(KhuuColorTokens.white, on: 0x000000))
        #expect(!KhuuContrast.passesAA(0x777777, on: KhuuColorTokens.white))
        // 0x888888 on white is ~3.54:1: large text passes, body text does not.
        #expect(KhuuContrast.passesAA(0x888888, on: KhuuColorTokens.white, largeText: true))
        #expect(!KhuuContrast.passesAA(0x888888, on: KhuuColorTokens.white, largeText: false))
        #expect(KhuuContrast.passesAA(0x767676, on: KhuuColorTokens.white, largeText: false))
    }

    @Test("Thai pane accents and phonetic text pass AA in both schemes")
    func thaiPaneAccentsPassAA() {
        let pairs: [(foreground: UInt32, background: UInt32, label: String)] = [
            (KhuuColorTokens.lightAccentText, KhuuColorTokens.lightPaneThai, "light Thai Sunset accent"),
            (KhuuColorTokens.darkAccentText, KhuuColorTokens.darkPaneThai, "dark Thai Sunset accent"),
            (KhuuColorTokens.lightTealText, KhuuColorTokens.lightPanePartner, "light partner teal accent"),
            (KhuuColorTokens.darkTealText, KhuuColorTokens.darkPanePartner, "dark partner teal accent"),
            (KhuuColorTokens.lightInfoText, KhuuColorTokens.lightPanePartner, "light info accent"),
            (KhuuColorTokens.darkInfoText, KhuuColorTokens.darkPanePartner, "dark info accent"),
            (KhuuColorTokens.lightVioletText, KhuuColorTokens.lightElevatedSurface, "light Gathering accent"),
            (KhuuColorTokens.darkVioletText, KhuuColorTokens.darkElevatedSurface, "dark Gathering accent"),
        ]
        for pair in pairs {
            let ratio = KhuuContrast.ratio(pair.foreground, pair.background)
            #expect(ratio >= 4.5, "\(pair.label) contrast = \(ratio)")
        }
    }

    @Test("Bangkok Sunset accent fills keep their paired inks readable and visible on canvas")
    func sunsetAccentFillsPassAA() {
        #expect(KhuuContrast.ratio(KhuuColorTokens.white, KhuuColorTokens.lightAccentFill) >= 4.5)
        #expect(KhuuContrast.ratio(KhuuColorTokens.darkAccentInk, KhuuColorTokens.darkAccentFill) >= 4.5)
        #expect(KhuuContrast.ratio(KhuuColorTokens.lightAccentFill, KhuuColorTokens.lightCanvas) >= 3.0)
        #expect(KhuuContrast.ratio(KhuuColorTokens.darkAccentFill, KhuuColorTokens.darkCanvas) >= 3.0)
    }

    @Test("solid fills keep white text readable and stay visible against canvas")
    func fillTokensAreUsable() {
        for (light, dark) in KhuuColorTokens.fillTokens {
            let lightOnWhite = KhuuContrast.ratio(KhuuColorTokens.white, light)
            let darkOnWhite = KhuuContrast.ratio(KhuuColorTokens.white, dark)
            #expect(lightOnWhite >= 4.5, "light fill \(String(light, radix: 16)) with white text = \(lightOnWhite)")
            #expect(darkOnWhite >= 4.5, "dark fill \(String(dark, radix: 16)) with white text = \(darkOnWhite)")

            let lightCanvasRatio = KhuuContrast.ratio(light, KhuuColorTokens.lightCanvas)
            let darkCanvasRatio = KhuuContrast.ratio(dark, KhuuColorTokens.darkCanvas)
            #expect(lightCanvasRatio >= 3.0, "light fill \(String(light, radix: 16)) on canvas = \(lightCanvasRatio)")
            #expect(darkCanvasRatio >= 3.0, "dark fill \(String(dark, radix: 16)) on canvas = \(darkCanvasRatio)")
        }
    }
}
