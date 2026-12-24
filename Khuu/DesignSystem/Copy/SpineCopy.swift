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
    public let keepScreenAwakeLabel: String
    public let swapSidesAria: String
    public let walkieLabel: String
    public let walkieAria: String
    public let gatheringLabel: String
    public let gatheringAria: String
    public let serverAudioLabel: String
    public let moreLabel: String
    public let a11yAutoLiveHint: String
    public let a11yMuteHint: String
    public let a11yWalkieHint: String
    public let a11yGatheringHint: String
    public let a11yMoreHint: String
    public let a11yValueActive: String
    public let a11yValueInactive: String
    public let a11yValueMuted: String
    public let a11yValueUnmuted: String
    public let a11yValuePaired: String
    public let a11yValueUnpaired: String

    private static func fallback(_ key: String, _ defaultValue: String, locale: Locale) -> String {
        KhuuCopyLookup.value(key, fallback: defaultValue, table: "Spine", locale: locale)
    }

    public static func make(
        mainLang: LanguageCode,
        tone: ToneRegister,
        engineSummary: String,
        isAutoLiveActive: Bool,
        isLiveMuted: Bool,
        voiceEnabled: Bool,
        isHorizontalSplit: Bool = false
    ) -> SpineCopy {
        let targetLocale = KhuuCopyLookup.locale(for: mainLang)
        let bundle = KhuuCopyLookup.localizedBundle(for: targetLocale)
        let toneLabel = tone.label(for: mainLang)
        return SpineCopy(
            toolbarAria: String(localized: "spine.toolbarAria", table: "Spine", bundle: bundle, locale: targetLocale),
            tonePrimary: toneLabel,
            toneAria: String(format: String(localized: "spine.toneAria", table: "Spine", bundle: bundle, locale: targetLocale), arguments: [toneLabel]),
            clearAria: String(localized: "spine.clearAria", table: "Spine", bundle: bundle, locale: targetLocale),
            autoLiveIdle: String(localized: "spine.autoLiveIdle", table: "Spine", bundle: bundle, locale: targetLocale),
            autoLiveConnecting: String(localized: "spine.autoLiveConnecting", table: "Spine", bundle: bundle, locale: targetLocale),
            autoLiveStop: String(localized: "spine.autoLiveStop", table: "Spine", bundle: bundle, locale: targetLocale),
            autoLiveAria: isAutoLiveActive
                ? String(localized: "spine.autoLiveAria.active", table: "Spine", bundle: bundle, locale: targetLocale)
                : String(localized: "spine.autoLiveAria.inactive", table: "Spine", bundle: bundle, locale: targetLocale),
            liveSettingsAria: String(format: String(localized: "spine.liveSettingsAria", table: "Spine", bundle: bundle, locale: targetLocale), arguments: [engineSummary]),
            muteLiveAria: isLiveMuted
                ? String(localized: "spine.muteLiveAria.muted", table: "Spine", bundle: bundle, locale: targetLocale)
                : String(localized: "spine.muteLiveAria.unmuted", table: "Spine", bundle: bundle, locale: targetLocale),
            voiceAria: voiceEnabled
                ? String(localized: "spine.voiceAria.enabled", table: "Spine", bundle: bundle, locale: targetLocale)
                : String(localized: "spine.voiceAria.disabled", table: "Spine", bundle: bundle, locale: targetLocale),
            layoutSideBySideLabel: String(localized: "spine.layoutSideBySideLabel", table: "Spine", bundle: bundle, locale: targetLocale),
            layoutAcrossTableLabel: String(localized: "spine.layoutAcrossTableLabel", table: "Spine", bundle: bundle, locale: targetLocale),
            keepScreenAwakeLabel: fallback("spine.keepScreenAwakeLabel", "Keep Screen Awake While Idle", locale: targetLocale),
            swapSidesAria: isHorizontalSplit
                ? String(localized: "spine.swapSidesAria.horizontal", table: "Spine", bundle: bundle, locale: targetLocale)
                : String(localized: "spine.swapSidesAria.vertical", table: "Spine", bundle: bundle, locale: targetLocale),
            walkieLabel: String(localized: "spine.walkieLabel", table: "Spine", bundle: bundle, locale: targetLocale),
            walkieAria: String(localized: "spine.walkieAria", table: "Spine", bundle: bundle, locale: targetLocale),
            gatheringLabel: String(localized: "spine.gatheringLabel", table: "Spine", bundle: bundle, locale: targetLocale),
            gatheringAria: String(localized: "spine.gatheringAria", table: "Spine", bundle: bundle, locale: targetLocale),
            serverAudioLabel: String(localized: "spine.serverAudioLabel", table: "Spine", bundle: bundle, locale: targetLocale),
            moreLabel: String(localized: "spine.moreLabel", table: "Spine", bundle: bundle, locale: targetLocale),
            a11yAutoLiveHint: fallback("spine.a11y.autoLiveHint", "Toggles hands-free two-way live translation.", locale: targetLocale),
            a11yMuteHint: fallback("spine.a11y.muteHint", "Mutes or unmutes the live microphone.", locale: targetLocale),
            a11yWalkieHint: fallback("spine.a11y.walkieHint", "Opens or joins a Walkie-Talkie room.", locale: targetLocale),
            a11yGatheringHint: fallback("spine.a11y.gatheringHint", "Toggles multi-speaker Gathering mode.", locale: targetLocale),
            a11yMoreHint: fallback("spine.a11y.moreHint", "Shows layout, settings, and conversation actions.", locale: targetLocale),
            a11yValueActive: fallback("spine.a11y.value.active", "Active", locale: targetLocale),
            a11yValueInactive: fallback("spine.a11y.value.inactive", "Inactive", locale: targetLocale),
            a11yValueMuted: fallback("spine.a11y.value.muted", "Muted", locale: targetLocale),
            a11yValueUnmuted: fallback("spine.a11y.value.unmuted", "Unmuted", locale: targetLocale),
            a11yValuePaired: fallback("spine.a11y.value.paired", "Paired", locale: targetLocale),
            a11yValueUnpaired: fallback("spine.a11y.value.unpaired", "Not paired", locale: targetLocale),
        )
    }
}
