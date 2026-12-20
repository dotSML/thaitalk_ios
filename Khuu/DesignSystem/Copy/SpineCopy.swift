import Foundation
import KhuuCore

public struct SpineCopy: Sendable {
    public let toolbarAria: String
    public let tonePrimary: String
    public let toneAria: String
    public let clearAria: String
    public let autoLiveIdle: String
    public let autoLiveConnecting: String
    public let autoLiveStop: String
    public let autoLiveAria: String
    public let liveSettingsAria: String
    public let muteLiveAria: String
    public let voiceAria: String
    public let layoutSideBySideLabel: String
    public let layoutAcrossTableLabel: String
    public let swapSidesAria: String
    public let walkieLabel: String
    public let walkieAria: String
    public let gatheringLabel: String
    public let gatheringAria: String
    public let serverAudioLabel: String
    public let moreLabel: String

    public static func make(
        mainLang: LanguageCode,
        tone: ToneRegister,
        engineSummary: String,
        isAutoLiveActive: Bool,
        isLiveMuted: Bool,
        voiceEnabled: Bool,
        isHorizontalSplit: Bool = false
    ) -> SpineCopy {
        let targetLocale: Locale
        switch mainLang {
        case .th: targetLocale = Locale(identifier: "th")
        case .et: targetLocale = Locale(identifier: "et")
        case .en: targetLocale = Locale(identifier: "en")
        }
        let toneLabel = tone.label(for: mainLang)
        return SpineCopy(
            toolbarAria: String(localized: "spine.toolbarAria", table: "Spine", bundle: .main, locale: targetLocale),
            tonePrimary: toneLabel,
            toneAria: String(format: String(localized: "spine.toneAria", table: "Spine", bundle: .main, locale: targetLocale), arguments: [toneLabel]),
            clearAria: String(localized: "spine.clearAria", table: "Spine", bundle: .main, locale: targetLocale),
            autoLiveIdle: String(localized: "spine.autoLiveIdle", table: "Spine", bundle: .main, locale: targetLocale),
            autoLiveConnecting: String(localized: "spine.autoLiveConnecting", table: "Spine", bundle: .main, locale: targetLocale),
            autoLiveStop: String(localized: "spine.autoLiveStop", table: "Spine", bundle: .main, locale: targetLocale),
            autoLiveAria: isAutoLiveActive
                ? String(localized: "spine.autoLiveAria.active", table: "Spine", bundle: .main, locale: targetLocale)
                : String(localized: "spine.autoLiveAria.inactive", table: "Spine", bundle: .main, locale: targetLocale),
            liveSettingsAria: String(format: String(localized: "spine.liveSettingsAria", table: "Spine", bundle: .main, locale: targetLocale), arguments: [engineSummary]),
            muteLiveAria: isLiveMuted
                ? String(localized: "spine.muteLiveAria.muted", table: "Spine", bundle: .main, locale: targetLocale)
                : String(localized: "spine.muteLiveAria.unmuted", table: "Spine", bundle: .main, locale: targetLocale),
            voiceAria: voiceEnabled
                ? String(localized: "spine.voiceAria.enabled", table: "Spine", bundle: .main, locale: targetLocale)
                : String(localized: "spine.voiceAria.disabled", table: "Spine", bundle: .main, locale: targetLocale),
            layoutSideBySideLabel: String(localized: "spine.layoutSideBySideLabel", table: "Spine", bundle: .main, locale: targetLocale),
            layoutAcrossTableLabel: String(localized: "spine.layoutAcrossTableLabel", table: "Spine", bundle: .main, locale: targetLocale),
            swapSidesAria: isHorizontalSplit
                ? String(localized: "spine.swapSidesAria.horizontal", table: "Spine", bundle: .main, locale: targetLocale)
                : String(localized: "spine.swapSidesAria.vertical", table: "Spine", bundle: .main, locale: targetLocale),
            walkieLabel: String(localized: "spine.walkieLabel", table: "Spine", bundle: .main, locale: targetLocale),
            walkieAria: String(localized: "spine.walkieAria", table: "Spine", bundle: .main, locale: targetLocale),
            gatheringLabel: String(localized: "spine.gatheringLabel", table: "Spine", bundle: .main, locale: targetLocale),
            gatheringAria: String(localized: "spine.gatheringAria", table: "Spine", bundle: .main, locale: targetLocale),
            serverAudioLabel: String(localized: "spine.serverAudioLabel", table: "Spine", bundle: .main, locale: targetLocale),
            moreLabel: String(localized: "spine.moreLabel", table: "Spine", bundle: .main, locale: targetLocale),
        )
    }
}
