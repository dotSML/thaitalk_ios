import Foundation
import KhuuCore

public struct PaneCopy: Sendable {
    public struct LiveSettingsCopy: Sendable {
        public let title: String
        public let subtitle: String
        public let shortcutLabel: String
        public let quickPresetsLabel: String
        public let recommendedBadge: String
        public let presets: [LivePresetId: String]
        public let presetSubtitles: [LivePresetId: String]
        public let customBadge: String
        public let translatorLabel: String
        public let modelHints: [LiveModelId: String]
        public let noKey: String
        public let noKeyAria: @Sendable (String) -> String
        public let experimentalBadge: String
        public let sttLabel: String
        public let sttHints: [LiveSttBackend: String]
        public let sttBuiltInLabel: String
        public let sttBuiltInHint: String
        public let sttGatheringForcedNotice: String
        public let sttFallbackNotice: @Sendable (String, String) -> String
        public let duplexBetaNotice: String
        public let voiceLabel: String
        public let voiceHints: [LiveTtsBackend: String]
        public let voiceBuiltInLabel: String
        public let voiceBuiltInHint: String
        public let voiceMutedNotice: String
        public let midSessionLockNotice: String
        public let simultaneousSpeechLabel: String
        public let simultaneousSpeechHint: String
        public let simultaneousSonioxOnlyNotice: String
        public let simultaneousPolishNotice: String
        public let gatheringTranslatorBadge: String
        public let gatheringTranslatorNotice: @Sendable (String) -> String
        public let sonioxMissingBanner: String
        public let contextSectionLabel: String
        public let gatheringSectionLabel: String
        public let developerModeLabel: String
        public let openDeveloperSettings: String
        public let liveDiagnosticsHud: String
        public let modifiedCount: @Sendable (Int) -> String
        public let serverDevConfigDisabledNote: String
        public let iosSectionLabel: String
        public let hapticCuesLabel: String
        public let keepScreenAwakeLabel: String
        public let keepScreenAwakeHint: String
        public let liveActivityLabel: String
        public let autoCarProfileLabel: String
        public let offlineFallbackLabel: String
        public let iosSectionFooter: String
        public let voiceAppleOfflineLabel: String
        public let voiceAppleOfflineHint: String
        public let voiceGeminiLiveTranslateLabel: String
        public let voiceGeminiLiveTranslateHint: String
        public let voiceAutoMatchSubtitle: String
        public let voiceAutoMatchGeminiHint: String
        public let voiceCloningLabel: String
        public let voiceCloningSubtitle: String
        public let voiceCloningSonioxTtsNotice: String
        public let voiceBuiltInNoMatchNotice: String
        public let voiceModeAmericanDefaultHint: String
        public let voiceModePresetMatchHint: String
        public let voiceModeCloningHint: String
        public let voiceModeCloningAndMatchHint: String
    }

    public struct GatheringCopy: Sendable {
        public let title: String
        public let backToTwoPerson: String
        public let backToTwoPersonAria: String
        public let autoMatchVoices: String
        public let voiceMatched: String
        public let matchingVoice: String
        public let distinctVoice: String
        public let voiceFailed: String
        public let ephemeralVoicesNotice: String
        public let startGathering: String
        public let stopGathering: String
        public let listeningForSpeakers: String
        public let renameSpeaker: String
        public let renamePlaceholder: String
        public let speakerGender: String
        public let saveSpeaker: String
        public let editSpeakerAria: @Sendable (String) -> String
        public let emptyTitle: String
        public let emptyHint: String
        public let emptyHintNoVoiceMatch: String
        public let emptyHintTextOnly: String
        public let manualRoomSpeak: String
        public let manualThaiSpeak: String
        public let backendPickerAria: String
        public let roomSpeakerFallback: String
        public let thaiSpeakerFallback: String
        public let pauseMic: String
        public let resumeMic: String
        public let clearHistoryAria: String
        public let scrollToLatestLabel: String
        public let voiceProfileSection: String
        public let voiceStatusLabel: String
        public let geminiVoiceLabel: String
        public let sonioxVoiceLabel: String
        public let voiceStatusPreset: String
        public let voiceStatusCloning: String
        public let voiceStatusCloned: String
        public let voiceStatusFailed: String
        public let directionSuffix: String

        public func localizedVoiceStatus(_ status: GatheringSpeakerVoiceStatus) -> String {
            switch status {
            case .preset: return voiceStatusPreset
            case .cloning: return voiceStatusCloning
            case .cloned: return voiceStatusCloned
            case .failed: return voiceStatusFailed
            }
        }
    }

    public struct SavedVoicesCopy: Sendable {
        public let title: String
        public let savedBadge: String
        public let savedOffBadge: String
        public let partnerSlotTitle: @Sendable (String) -> String
        public let thSlotTitleEn: @Sendable (String) -> String
        public let thSlotTitleEt: @Sendable (String) -> String
        public let partnerSubtitleOn: String
        public let partnerSubtitleOff: String
        public let partnerSubtitleCloningOff: String
        public let partnerSubtitleNotEnrolledAuto: String
        public let partnerSubtitleNotEnrolledDefault: String
        public let thSubtitleOn: String
        public let thSubtitleOff: String
        public let thSubtitleCloningOff: String
        public let thSubtitleNotEnrolled: String
        public let previewAction: String
        public let rerecordAction: String
        public let deleteAction: String
        public let recordSampleAction: String
        public let recordSampleAria: @Sendable (String) -> String
        public let useSavedVoiceAria: @Sendable (String) -> String
        public let footerAutoLiveReplay: String
        public let footerGatheringIgnored: String
        public let cloningOffNotice: String
        public let cloningUnavailableNotice: String
        public let stopLiveToRecordNotice: String
        public let readyToSave: String
        public let keepSpeaking: String
        public let stopAndSave: String
        public let cancelAction: String
        public let cloningVoiceStatus: String
        public let readingPromptPartnerEn: String
        public let readingPromptPartnerEt: String
        public let readingPromptThaiMale: String
        public let readingPromptThaiFemale: String
        public let deleteDialogTitle: String
        public let deleteDialogMessagePartner: String
        public let deleteDialogMessageTh: String
        public let deleteDialogConfirm: String
    }

    public let sectionAria: String
    public let profileAria: String
    public let langFull: String
    public let yourTurn: String
    public let prevTurnAria: String
    public let nextTurnAria: String
    public let speakingTranslation: String
    public let stop: String
    public let translating: String
    public let connecting: String
    public let reconnecting: String
    public let replyNow: String
    public let pausedResume: String
    public let noisyAudioTapToEdit: String
    public let scenePresetLabel: String
    public let scenePresets: [LiveScenePreset: String]
    public let sessionGlossaryLabel: String
    public let sessionGlossaryPlaceholder: String
    public let sessionGlossaryCount: @Sendable (Int) -> String
    public let pausePacingLabel: String
    public let pausePacingNormal: String
    public let pausePacingRelaxed: String
    public let switchToTapToSpeak: String
    public let dismissHealthAria: String
    public let healthBanners: [String: String]
    public let listeningTimer: String
    public let voiceLocked: String
    public let hearingYou: String
    public let liveLabel: String
    public let partnerSpeaking: @Sendable (String) -> String
    public let autoListening: String
    public let autoReadyHeadline: String
    public let autoReadySub: String
    public let translateNow: String
    public let listenAria: String
    public let listenAltAria: @Sendable (String) -> String
    public let listen: String
    public let slowAria: String
    public let slow: String
    public let fixWord: String
    public let fixAria: String
    public let fixPlaceholder: String
    public let saveFix: String
    public let cancelFix: String
    public let learnedTitle: String
    public let learnedEmpty: String
    public let learnedCount: @Sendable (Int) -> String
    public let addWordPlaceholder: String
    public let addWordBtn: String
    public let resetMemory: String
    public let resetMemoryConfirm: String
    public let removeItemAria: @Sendable (String) -> String
    public let nameLabel: String
    public let namePlaceholder: String
    public let done: String
    public let genderLabel: String
    public let swapGenders: String
    public let liveSettings: LiveSettingsCopy
    public let moveToBottom: String
    public let swapSides: String
    public let swapSidesHorizontal: String
    public let voiceOn: String
    public let textOnly: String
    public let light: String
    public let dark: String
    public let themeToLightAria: String
    public let themeToDarkAria: String
    public let readyHeadline: String
    public let readySub: @Sendable (Bool) -> String
    public let seatHelper: String
    public let typePlaceholder: String
    public let typeAria: String
    public let sendAria: String
    public let closeKeyboardAria: String
    public let doneTranslate: String
    public let finishTranslate: String
    public let yourTurnReply: String
    public let tapToSpeak: String
    public let cancelRecAria: String
    public let cancelTitle: String
    public let openKeyboardAria: String
    public let gathering: GatheringCopy
    public let thaiSpeechProfileTitle: String
    public let registerLabel: String
    public let registerPolite: String
    public let registerCasual: String
    public let registerFormal: String
    public let politeParticleLabel: String
    public let politeParticleNone: String
    public let relationshipPresetLabel: String
    public let relationshipPresetUnset: String
    public let relationshipPresetClear: String
    public let relationshipPresetAria: String
    public let relationshipPresets: [RelationshipPreset: String]
    public let relationshipPresetHints: [RelationshipPreset: String]
    public let customGlossaryPlaceholder: String
    public let saveProfile: String
    public let checkMeaningLabel: String
    public let checkMeaningAria: String
    public let backTranslationCheckAria: String
    public let moreActionsAria: String
    public let copyTurnLabel: String
    public let copyTurnAria: String
    public let appearanceLabel: String
    public let appearanceSystem: String
    public let offlineEnThOnlyNotice: String
    public let toneAndMemoryUnsupportedNotice: String
    public let savedVoices: SavedVoicesCopy

    // Accessibility hints, values, and action labels. English fallbacks keep these
    // usable until their translations are added to Pane.xcstrings.
    public let a11yReplayHint: String
    public let a11yReplaySlowHint: String
    public let a11ySwapSidesHint: String
    public let a11yInterruptHint: String
    public let a11yCommitLiveHint: String
    public let a11yOpenKeyboardHint: String
    public let a11yCloseKeyboardHint: String
    public let a11yOpenProfileHint: String
    public let a11yOpenSettingsHint: String
    public let a11yFixHint: String
    public let a11yCheckMeaningHint: String
    public let a11yMoreActionsHint: String
    public let a11yPauseMicLabel: String
    public let a11yResumeMicLabel: String
    public let a11yPauseMicHint: String
    public let a11yResumeMicHint: String
    public let a11yCancelLiveHint: String
    public let a11yManualMicHint: String
    public let a11yGatheringLiveHint: String
    public let a11ySwitchToPttHint: String
    public let a11yValueActive: String
    public let a11yValueInactive: String
    public let a11yValueMuted: String
    public let a11yValueUnmuted: String
    public let a11yValueRecording: String
    public let a11yValueReady: String
    public let a11yValuePlaying: String
    public let turnPosition: @Sendable (Int, Int) -> String

    private static func localizedBundle(for locale: Locale) -> Bundle {
        let code = locale.identifier
        if let path = Bundle.main.path(forResource: code, ofType: "lproj"),
           let localized = Bundle(path: path) {
            return localized
        }
        return .main
    }

    private static func fallback(_ key: String, _ defaultValue: String, locale: Locale) -> String {
        KhuuCopyLookup.value(key, fallback: defaultValue, table: "Pane", locale: locale)
    }

    private static let thEnCopy = build(pane: .th, partner: .en)
    private static let thEtCopy = build(pane: .th, partner: .et)
    private static let etEnCopy = build(pane: .et, partner: .en)
    private static let etEtCopy = build(pane: .et, partner: .et)
    private static let enEnCopy = build(pane: .en, partner: .en)
    private static let enEtCopy = build(pane: .en, partner: .et)

    public static func make(pane paneLang: LanguageCode, partner partnerLang: PartnerLanguage) -> PaneCopy {
        switch (paneLang, partnerLang) {
        case (.th, .en): return thEnCopy
        case (.th, .et): return thEtCopy
        case (.et, .en): return etEnCopy
        case (.et, .et): return etEtCopy
        case (.en, .en): return enEnCopy
        case (.en, .et): return enEtCopy
        }
    }

    private static func build(pane paneLang: LanguageCode, partner partnerLang: PartnerLanguage) -> PaneCopy {
        let locale: Locale
        switch paneLang {
        case .th: locale = Locale(identifier: "th")
        case .et: locale = Locale(identifier: "et")
        case .en: locale = Locale(identifier: "en")
        }
        let fallbackLabelLocale: Locale
        if paneLang == .th {
            fallbackLabelLocale = partnerLang == .et
                ? Locale(identifier: "et")
                : Locale(identifier: "en")
        } else {
            fallbackLabelLocale = locale
        }
        return PaneCopy(
            sectionAria: String(localized: "pane.sectionAria", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            profileAria: String(localized: "pane.profileAria", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            langFull: String(localized: "pane.langFull", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            yourTurn: String(localized: "pane.yourTurn", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            prevTurnAria: String(localized: "pane.prevTurnAria", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            nextTurnAria: String(localized: "pane.nextTurnAria", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            speakingTranslation: String(localized: "pane.speakingTranslation", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            stop: String(localized: "pane.stop", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            translating: String(localized: "pane.translating", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            connecting: String(localized: "pane.connecting", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            reconnecting: String(localized: "pane.reconnecting", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            replyNow: String(localized: "pane.replyNow", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            pausedResume: String(localized: "pane.pausedResume", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            noisyAudioTapToEdit: String(localized: "pane.noisyAudioTapToEdit", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            scenePresetLabel: String(localized: "pane.scenePresetLabel", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            scenePresets: [
                .everyday: String(localized: "pane.scenePreset.everyday", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
                .dining: String(localized: "pane.scenePreset.dining", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
                .travel: String(localized: "pane.scenePreset.travel", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
                .medical: String(localized: "pane.scenePreset.medical", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
                .work: String(localized: "pane.scenePreset.work", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            ],
            sessionGlossaryLabel: String(localized: "pane.sessionGlossaryLabel", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            sessionGlossaryPlaceholder: String(localized: "pane.sessionGlossaryPlaceholder", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            sessionGlossaryCount: { count in
                let template = count == 1
                    ? String(localized: "pane.sessionGlossaryCount.one", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale)
                    : String(localized: "pane.sessionGlossaryCount.other", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale)
                return String(format: template, arguments: [count])
            },
            pausePacingLabel: String(localized: "pane.pausePacingLabel", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            pausePacingNormal: String(localized: "pane.pausePacingNormal", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            pausePacingRelaxed: String(localized: "pane.pausePacingRelaxed", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            switchToTapToSpeak: String(localized: "pane.switchToTapToSpeak", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            dismissHealthAria: String(localized: "pane.dismissHealthAria", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            healthBanners: [
                "tap-to-unlock": String(localized: "pane.healthBanner.tap-to-unlock", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
                "aec_off": String(localized: "pane.healthBanner.aec_off", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
                "echo_leak": String(localized: "pane.healthBanner.echo_leak", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
                "asr_stall": String(localized: "pane.healthBanner.asr_stall", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
                "recovering-mic": String(localized: "pane.healthBanner.recovering-mic", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
                "narrowband_bt": String(localized: "pane.healthBanner.narrowband_bt", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
                "mic_clipping": String(localized: "pane.healthBanner.mic_clipping", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
                "mic_low": String(localized: "pane.healthBanner.mic_low", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
                "speaking_fast": String(localized: "pane.healthBanner.speaking_fast", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
                "rtf_shedding": String(localized: "pane.healthBanner.rtf_shedding", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
                "queue_busy": String(localized: "pane.healthBanner.queue_busy", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
                "model_fallback": String(localized: "pane.healthBanner.model_fallback", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
                "tts_fallback": String(localized: "pane.healthBanner.tts_fallback", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
                "entity_mismatch": String(localized: "pane.healthBanner.entity_mismatch", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
                "guardrail_reject": String(localized: "pane.healthBanner.guardrail_reject", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            ],
            listeningTimer: String(localized: "pane.listeningTimer", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            voiceLocked: String(localized: "pane.voiceLocked", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            hearingYou: String(localized: "pane.hearingYou", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            liveLabel: String(localized: "pane.liveLabel", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            partnerSpeaking: { name in
                let template = String(localized: "pane.partnerSpeaking", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale)
                return String(format: template, arguments: [name])
            },
            autoListening: String(localized: "pane.autoListening", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            autoReadyHeadline: String(localized: "pane.autoReadyHeadline", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            autoReadySub: String(localized: "pane.autoReadySub", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            translateNow: String(localized: "pane.translateNow", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            listenAria: String(localized: "pane.listenAria", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            listenAltAria: { alt in
                let template = String(localized: "pane.listenAltAria", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale)
                return String(format: template, arguments: [alt])
            },
            listen: String(localized: "pane.listen", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            slowAria: String(localized: "pane.slowAria", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            slow: String(localized: "pane.slow", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            fixWord: String(localized: "pane.fixWord", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            fixAria: String(localized: "pane.fixAria", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            fixPlaceholder: String(localized: "pane.fixPlaceholder", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            saveFix: String(localized: "pane.saveFix", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            cancelFix: String(localized: "pane.cancelFix", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            learnedTitle: String(localized: "pane.learnedTitle", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            learnedEmpty: String(localized: "pane.learnedEmpty", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            learnedCount: { count in
                let template = String(localized: "pane.learnedCount", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale)
                return String(format: template, arguments: [count])
            },
            addWordPlaceholder: String(localized: "pane.addWordPlaceholder", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            addWordBtn: String(localized: "pane.addWordBtn", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            resetMemory: String(localized: "pane.resetMemory", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            resetMemoryConfirm: String(localized: "pane.resetMemoryConfirm", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            removeItemAria: { label in
                let template = String(localized: "pane.removeItemAria", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale)
                return String(format: template, arguments: [label])
            },
            nameLabel: String(localized: "pane.nameLabel", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            namePlaceholder: String(localized: "pane.namePlaceholder", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            done: String(localized: "pane.done", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            genderLabel: String(localized: "pane.genderLabel", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            swapGenders: String(localized: "pane.swapGenders", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            liveSettings: makeLiveSettings(locale: locale),
            moveToBottom: String(localized: "pane.moveToBottom", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            swapSides: String(localized: "pane.swapSides", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            swapSidesHorizontal: String(localized: "pane.swapSidesHorizontal", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            voiceOn: String(localized: "pane.voiceOn", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            textOnly: String(localized: "pane.textOnly", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            light: String(localized: "pane.light", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            dark: String(localized: "pane.dark", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            themeToLightAria: String(localized: "pane.themeToLightAria", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            themeToDarkAria: String(localized: "pane.themeToDarkAria", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            readyHeadline: String(localized: "pane.readyHeadline", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            readySub: { swapped in
                let template = String(localized: "pane.readySub", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale)
                let labelLocale = swapped ? Locale(identifier: "th") : fallbackLabelLocale
                let label = String(localized: "pane.liveLabel", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: labelLocale)
                return String(format: template, arguments: [label])
            },
            seatHelper: partnerLang == .et
                ? String(localized: "pane.seatHelper.partnerEt", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale)
                : String(localized: "pane.seatHelper.partnerEn", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            typePlaceholder: String(localized: "pane.typePlaceholder", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            typeAria: String(localized: "pane.typeAria", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            sendAria: String(localized: "pane.sendAria", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            closeKeyboardAria: String(localized: "pane.closeKeyboardAria", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            doneTranslate: String(localized: "pane.doneTranslate", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            finishTranslate: String(localized: "pane.finishTranslate", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            yourTurnReply: String(localized: "pane.yourTurnReply", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            tapToSpeak: String(localized: "pane.tapToSpeak", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            cancelRecAria: String(localized: "pane.cancelRecAria", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            cancelTitle: String(localized: "pane.cancelTitle", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            openKeyboardAria: String(localized: "pane.openKeyboardAria", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            gathering: makeGathering(locale: locale, partnerLang: partnerLang),
            thaiSpeechProfileTitle: String(localized: "pane.thaiSpeechProfileTitle", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            registerLabel: String(localized: "pane.registerLabel", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            registerPolite: String(localized: "pane.registerPolite", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            registerCasual: String(localized: "pane.registerCasual", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            registerFormal: String(localized: "pane.registerFormal", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            politeParticleLabel: String(localized: "pane.politeParticleLabel", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            politeParticleNone: String(localized: "pane.politeParticleNone", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            relationshipPresetLabel: String(localized: "pane.relationshipPresetLabel", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            relationshipPresetUnset: String(localized: "pane.relationshipPresetUnset", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            relationshipPresetClear: String(localized: "pane.relationshipPresetClear", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            relationshipPresetAria: String(localized: "pane.relationshipPresetAria", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            relationshipPresets: [
                .partner: String(localized: "pane.relationshipPreset.partner", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
                .friend: String(localized: "pane.relationshipPreset.friend", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
                .elder: String(localized: "pane.relationshipPreset.elder", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
                .service: String(localized: "pane.relationshipPreset.service", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            ],
            relationshipPresetHints: [
                .partner: String(localized: "pane.relationshipPresetHint.partner", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
                .friend: String(localized: "pane.relationshipPresetHint.friend", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
                .elder: String(localized: "pane.relationshipPresetHint.elder", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
                .service: String(localized: "pane.relationshipPresetHint.service", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            ],
            customGlossaryPlaceholder: String(localized: "pane.customGlossaryPlaceholder", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            saveProfile: String(localized: "pane.saveProfile", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            checkMeaningLabel: String(localized: "pane.checkMeaningLabel", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            checkMeaningAria: String(localized: "pane.checkMeaningAria", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            backTranslationCheckAria: String(localized: "pane.backTranslationCheckAria", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            moreActionsAria: String(localized: "pane.moreActionsAria", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            copyTurnLabel: String(localized: "pane.copyTurnLabel", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            copyTurnAria: String(localized: "pane.copyTurnAria", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            appearanceLabel: String(localized: "pane.appearanceLabel", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            appearanceSystem: String(localized: "pane.appearanceSystem", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            offlineEnThOnlyNotice: String(localized: "pane.offlineEnThOnlyNotice", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            toneAndMemoryUnsupportedNotice: String(localized: "pane.liveSettings.toneAndMemoryUnsupportedNotice", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            savedVoices: makeSavedVoices(locale: locale),
            a11yReplayHint: fallback("pane.a11y.replayHint", "Plays the translated audio.", locale: locale),
            a11yReplaySlowHint: fallback("pane.a11y.replaySlowHint", "Plays the translated audio slowly.", locale: locale),
            a11ySwapSidesHint: fallback("pane.a11y.swapSidesHint", "Switches which side of the table each speaker is on.", locale: locale),
            a11yInterruptHint: fallback("pane.a11y.interruptHint", "Stops playing audio so you can reply now.", locale: locale),
            a11yCommitLiveHint: fallback("pane.a11y.commitLiveHint", "Finishes the current live turn now.", locale: locale),
            a11yOpenKeyboardHint: fallback("pane.a11y.openKeyboardHint", "Switches to typing instead of speaking.", locale: locale),
            a11yCloseKeyboardHint: fallback("pane.a11y.closeKeyboardHint", "Returns to hold-to-talk microphone controls.", locale: locale),
            a11yOpenProfileHint: fallback("pane.a11y.openProfileHint", "Opens speaker name, gender, voice, and saved words.", locale: locale),
            a11yOpenSettingsHint: fallback("pane.a11y.openSettingsHint", "Opens live translation settings.", locale: locale),
            a11yFixHint: fallback("pane.a11y.fixHint", "Edits this turn and remembers the correction.", locale: locale),
            a11yCheckMeaningHint: fallback("pane.a11y.checkMeaningHint", "Back-translates this turn to check its meaning.", locale: locale),
            a11yMoreActionsHint: fallback("pane.a11y.moreActionsHint", "Shows slow playback, fix, and meaning check actions.", locale: locale),
            a11yPauseMicLabel: fallback("pane.a11y.pauseMic", "Pause microphone", locale: locale),
            a11yResumeMicLabel: fallback("pane.a11y.resumeMic", "Resume microphone", locale: locale),
            a11yPauseMicHint: fallback("pane.a11y.pauseMicHint", "Pauses live microphone capture.", locale: locale),
            a11yResumeMicHint: fallback("pane.a11y.resumeMicHint", "Resumes live microphone capture.", locale: locale),
            a11yCancelLiveHint: fallback("pane.a11y.cancelLiveHint", "Stops Auto Live and switches to Tap-to-Speak.", locale: locale),
            a11yManualMicHint: fallback("pane.a11y.manualMicHint", "Tap to start speaking; tap again to finish and translate.", locale: locale),
            a11yGatheringLiveHint: fallback("pane.a11y.gatheringLiveHint", "Starts or stops hands-free multi-speaker live translation.", locale: locale),
            a11ySwitchToPttHint: fallback("pane.a11y.switchToPttHint", "Stops Auto Live and switches to Tap-to-Speak.", locale: locale),
            a11yValueActive: fallback("pane.a11y.value.active", "Active", locale: locale),
            a11yValueInactive: fallback("pane.a11y.value.inactive", "Inactive", locale: locale),
            a11yValueMuted: fallback("pane.a11y.value.muted", "Muted", locale: locale),
            a11yValueUnmuted: fallback("pane.a11y.value.unmuted", "Unmuted", locale: locale),
            a11yValueRecording: fallback("pane.a11y.value.recording", "Recording", locale: locale),
            a11yValueReady: fallback("pane.a11y.value.ready", "Ready", locale: locale),
            a11yValuePlaying: fallback("pane.a11y.value.playing", "Playing", locale: locale),
            turnPosition: { current, total in
                let template = fallback("pane.a11y.turnPosition", "Turn %lld of %lld", locale: locale)
                return String(format: template, arguments: [current, total])
            },
        )
    }

    private static func makeLiveSettings(locale: Locale) -> LiveSettingsCopy {
        LiveSettingsCopy(
            title: String(localized: "pane.liveSettings.title", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            subtitle: String(localized: "pane.liveSettings.subtitle", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            shortcutLabel: String(localized: "pane.liveSettings.shortcutLabel", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            quickPresetsLabel: String(localized: "pane.liveSettings.quickPresetsLabel", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            recommendedBadge: String(localized: "pane.liveSettings.recommendedBadge", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            presets: [
                .fast: String(localized: "pane.liveSettings.preset.fast", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
                .haiku: String(localized: "pane.liveSettings.preset.haiku", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
                .regular: String(localized: "pane.liveSettings.preset.regular", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
                .pro: String(localized: "pane.liveSettings.preset.pro", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            ],
            presetSubtitles: [
                .fast: String(localized: "pane.liveSettings.presetSubtitle.fast", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
                .haiku: String(localized: "pane.liveSettings.presetSubtitle.haiku", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
                .regular: String(localized: "pane.liveSettings.presetSubtitle.regular", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
                .pro: String(localized: "pane.liveSettings.presetSubtitle.pro", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            ],
            customBadge: String(localized: "pane.liveSettings.customBadge", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            translatorLabel: String(localized: "pane.liveSettings.translatorLabel", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            modelHints: [
                .sonioxStsV6: String(localized: "pane.liveSettings.modelHint.sonioxStsV6", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
                .sonioxGeminiPolish: String(localized: "pane.liveSettings.modelHint.sonioxGeminiPolish", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
                .geminiLiveTranslate: String(localized: "pane.liveSettings.modelHint.geminiLiveTranslate", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
                .appleOffline: String(localized: "pane.liveSettings.modelHint.appleOffline", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
                .sonioxDirect: String(localized: "pane.liveSettings.modelHint.sonioxDirect", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
                .gemini4Live: String(localized: "pane.liveSettings.modelHint.gemini4Live", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
                .geminiLive1: String(localized: "pane.liveSettings.modelHint.geminiLive1", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
                .geminiLive1Full: String(localized: "pane.liveSettings.modelHint.geminiLive1Full", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
                .geminiLiveDuplex1: String(localized: "pane.liveSettings.modelHint.geminiLiveDuplex1", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
                .gemini4Helium: String(localized: "pane.liveSettings.modelHint.gemini4Helium", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
                .gemini4Neon: String(localized: "pane.liveSettings.modelHint.gemini4Neon", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
                .claudeHaiku55: String(localized: "pane.liveSettings.modelHint.claudeHaiku55", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
                .gpt6LunaFast: String(localized: "pane.liveSettings.modelHint.gpt6LunaFast", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            ],
            noKey: String(localized: "pane.liveSettings.noKey", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            noKeyAria: { label in
                let template = String(localized: "pane.liveSettings.noKeyAria", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale)
                return String(format: template, arguments: [label])
            },
            experimentalBadge: String(localized: "pane.liveSettings.experimentalBadge", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            sttLabel: String(localized: "pane.liveSettings.sttLabel", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            sttHints: [
                .sonioxSttRtV6: String(localized: "pane.liveSettings.sttHint.sonioxSttRtV6", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
                .geminiTranscribeLive1: String(localized: "pane.liveSettings.sttHint.geminiTranscribeLive1", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            ],
            sttBuiltInLabel: String(localized: "pane.liveSettings.sttBuiltInLabel", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            sttBuiltInHint: String(localized: "pane.liveSettings.sttBuiltInHint", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            sttGatheringForcedNotice: String(localized: "pane.liveSettings.sttGatheringForcedNotice", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            sttFallbackNotice: { saved, effective in
                let template = String(localized: "pane.liveSettings.sttFallbackNotice", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale)
                return String(format: template, arguments: [saved, effective])
            },
            duplexBetaNotice: String(localized: "pane.liveSettings.duplexBetaNotice", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            voiceLabel: String(localized: "pane.liveSettings.voiceLabel", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            voiceHints: [
                .gemini38Tts: String(localized: "pane.liveSettings.voiceHint.gemini38Tts", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
                .sonioxTtsRtV2: String(localized: "pane.liveSettings.voiceHint.sonioxTtsRtV2", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            ],
            voiceBuiltInLabel: String(localized: "pane.liveSettings.voiceBuiltInLabel", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            voiceBuiltInHint: String(localized: "pane.liveSettings.voiceBuiltInHint", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            voiceMutedNotice: String(localized: "pane.liveSettings.voiceMutedNotice", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            midSessionLockNotice: String(localized: "pane.liveSettings.midSessionLockNotice", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            simultaneousSpeechLabel: String(localized: "pane.liveSettings.simultaneousSpeechLabel", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            simultaneousSpeechHint: String(localized: "pane.liveSettings.simultaneousSpeechHint", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            simultaneousSonioxOnlyNotice: String(localized: "pane.liveSettings.simultaneousSonioxOnlyNotice", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            simultaneousPolishNotice: String(localized: "pane.liveSettings.simultaneousPolishNotice", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            gatheringTranslatorBadge: String(localized: "pane.liveSettings.gatheringTranslatorBadge", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            gatheringTranslatorNotice: { effective in
                let template = String(localized: "pane.liveSettings.gatheringTranslatorNotice", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale)
                return String(format: template, arguments: [effective])
            },
            sonioxMissingBanner: String(localized: "pane.liveSettings.sonioxMissingBanner", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            contextSectionLabel: String(localized: "pane.liveSettings.contextSectionLabel", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            gatheringSectionLabel: String(localized: "pane.liveSettings.gatheringSectionLabel", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            developerModeLabel: String(localized: "pane.liveSettings.developerModeLabel", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            openDeveloperSettings: String(localized: "pane.liveSettings.openDeveloperSettings", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            liveDiagnosticsHud: String(localized: "pane.liveSettings.liveDiagnosticsHud", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            modifiedCount: { count in
                let template = String(localized: "pane.liveSettings.modifiedCount", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale)
                return String(format: template, arguments: [count])
            },
            serverDevConfigDisabledNote: String(localized: "pane.liveSettings.serverDevConfigDisabledNote", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            iosSectionLabel: String(localized: "pane.liveSettings.iosSectionLabel", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            hapticCuesLabel: String(localized: "pane.liveSettings.hapticCuesLabel", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            keepScreenAwakeLabel: String(localized: "pane.liveSettings.keepScreenAwakeLabel", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            keepScreenAwakeHint: String(localized: "pane.liveSettings.keepScreenAwakeHint", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            liveActivityLabel: String(localized: "pane.liveSettings.liveActivityLabel", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            autoCarProfileLabel: String(localized: "pane.liveSettings.autoCarProfileLabel", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            offlineFallbackLabel: String(localized: "pane.liveSettings.offlineFallbackLabel", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            iosSectionFooter: String(localized: "pane.liveSettings.iosSectionFooter", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            voiceAppleOfflineLabel: String(localized: "pane.liveSettings.voiceAppleOfflineLabel", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            voiceAppleOfflineHint: String(localized: "pane.liveSettings.voiceAppleOfflineHint", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            voiceGeminiLiveTranslateLabel: String(localized: "pane.liveSettings.voiceGeminiLiveTranslateLabel", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            voiceGeminiLiveTranslateHint: String(localized: "pane.liveSettings.voiceGeminiLiveTranslateHint", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            voiceAutoMatchSubtitle: fallback("pane.liveSettings.voiceAutoMatchSubtitle", "Pick the closest Soniox studio voice to match each speaker", locale: locale),
            voiceAutoMatchGeminiHint: fallback("pane.liveSettings.voiceAutoMatchGeminiHint", "Soniox preset matching only applies to Soniox voices", locale: locale),
            voiceCloningLabel: fallback("pane.liveSettings.voiceCloningLabel", "Voice cloning", locale: locale),
            voiceCloningSubtitle: fallback("pane.liveSettings.voiceCloningSubtitle", "Clone actual voices live or from saved samples", locale: locale),
            voiceCloningSonioxTtsNotice: fallback("pane.liveSettings.voiceCloningSonioxTtsNotice", "Cloned voices always speak through Soniox TTS, even when Gemini 3.8 TTS is selected.", locale: locale),
            voiceBuiltInNoMatchNotice: fallback("pane.liveSettings.voiceBuiltInNoMatchNotice", "Built-in voice model — voice matching and cloning do not apply.", locale: locale),
            voiceModeAmericanDefaultHint: fallback("pane.liveSettings.voiceModeAmericanDefaultHint", "Both off: default American voices matching gender only (Adrian / Grace).", locale: locale),
            voiceModePresetMatchHint: fallback("pane.liveSettings.voiceModePresetMatchHint", "Preset matching on: picks a fitting Soniox studio voice for each speaker without cloning.", locale: locale),
            voiceModeCloningHint: fallback("pane.liveSettings.voiceModeCloningHint", "Voice cloning on: uses Saved Voices below or clones new speakers automatically.", locale: locale),
            voiceModeCloningAndMatchHint: fallback("pane.liveSettings.voiceModeCloningAndMatchHint", "Voice cloning and preset matching on: Saved Voices or cloned voices speak first; preset matching picks studio voices for any other speaker.", locale: locale),
        )
    }

    private static func makeGathering(locale: Locale, partnerLang: PartnerLanguage) -> GatheringCopy {
        GatheringCopy(
            title: String(localized: "pane.gathering.title", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            backToTwoPerson: String(localized: "pane.gathering.backToTwoPerson", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            backToTwoPersonAria: String(localized: "pane.gathering.backToTwoPersonAria", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            autoMatchVoices: String(localized: "pane.gathering.autoMatchVoices", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            voiceMatched: String(localized: "pane.gathering.voiceMatched", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            matchingVoice: String(localized: "pane.gathering.matchingVoice", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            distinctVoice: String(localized: "pane.gathering.distinctVoice", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            voiceFailed: fallback("pane.gathering.voiceFailed", "Voice failed", locale: locale),
            ephemeralVoicesNotice: String(localized: "pane.gathering.ephemeralVoicesNotice", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            startGathering: String(localized: "pane.gathering.startGathering", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            stopGathering: String(localized: "pane.gathering.stopGathering", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            listeningForSpeakers: String(localized: "pane.gathering.listeningForSpeakers", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            renameSpeaker: String(localized: "pane.gathering.renameSpeaker", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            renamePlaceholder: String(localized: "pane.gathering.renamePlaceholder", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            speakerGender: String(localized: "pane.gathering.speakerGender", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            saveSpeaker: String(localized: "pane.gathering.saveSpeaker", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            editSpeakerAria: { name in
                let template = String(localized: "pane.gathering.editSpeakerAria", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale)
                return String(format: template, arguments: [name])
            },
            emptyTitle: String(localized: "pane.gathering.emptyTitle", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            emptyHint: partnerLang == .et
                ? String(localized: "pane.gathering.emptyHint.partnerEt", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale)
                : String(localized: "pane.gathering.emptyHint.partnerEn", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            emptyHintNoVoiceMatch: partnerLang == .et
                ? fallback("pane.gathering.emptyHintNoVoiceMatch.partnerEt", "Guests speak Estonian one at a time — translated turns use default voices (auto-match and cloning are off). The Thai speaker can talk anytime hands-free.", locale: locale)
                : fallback("pane.gathering.emptyHintNoVoiceMatch.partnerEn", "Guests speak English one at a time — translated turns use default voices (auto-match and cloning are off). The Thai speaker can talk anytime hands-free.", locale: locale),
            emptyHintTextOnly: partnerLang == .et
                ? fallback("pane.gathering.emptyHintTextOnly.partnerEt", "Guests speak Estonian one at a time — translations appear as text. The Thai speaker can talk anytime hands-free.", locale: locale)
                : fallback("pane.gathering.emptyHintTextOnly.partnerEn", "Guests speak English one at a time — translations appear as text. The Thai speaker can talk anytime hands-free.", locale: locale),
            manualRoomSpeak: partnerLang == .et
                ? String(localized: "pane.gathering.manualRoomSpeak.partnerEt", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale)
                : String(localized: "pane.gathering.manualRoomSpeak.partnerEn", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            manualThaiSpeak: partnerLang == .et
                ? String(localized: "pane.gathering.manualThaiSpeak.partnerEt", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale)
                : String(localized: "pane.gathering.manualThaiSpeak.partnerEn", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            backendPickerAria: String(localized: "pane.gathering.backendPickerAria", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            roomSpeakerFallback: String(localized: "pane.gathering.roomSpeakerFallback", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            thaiSpeakerFallback: String(localized: "pane.gathering.thaiSpeakerFallback", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            pauseMic: String(localized: "pane.gathering.pauseMic", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            resumeMic: String(localized: "pane.gathering.resumeMic", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            clearHistoryAria: String(localized: "pane.gathering.clearHistoryAria", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            scrollToLatestLabel: String(localized: "pane.gathering.scrollToLatestLabel", table: "Pane", bundle: PaneCopy.localizedBundle(for: locale), locale: locale),
            voiceProfileSection: fallback("pane.gathering.voiceProfileSection", "Voice Profile", locale: locale),
            voiceStatusLabel: fallback("pane.gathering.voiceStatusLabel", "Status", locale: locale),
            geminiVoiceLabel: fallback("pane.gathering.geminiVoiceLabel", "Gemini Voice", locale: locale),
            sonioxVoiceLabel: fallback("pane.gathering.sonioxVoiceLabel", "Soniox Voice", locale: locale),
            voiceStatusPreset: fallback("pane.gathering.voiceStatus.preset", "Preset", locale: locale),
            voiceStatusCloning: fallback("pane.gathering.voiceStatus.cloning", "Cloning", locale: locale),
            voiceStatusCloned: fallback("pane.gathering.voiceStatus.cloned", "Cloned", locale: locale),
            voiceStatusFailed: fallback("pane.gathering.voiceStatus.failed", "Failed", locale: locale),
            directionSuffix: fallback("pane.gathering.directionSuffix", "↔ TH", locale: locale),
        )
    }

    private static func makeSavedVoices(locale: Locale) -> SavedVoicesCopy {
        SavedVoicesCopy(
            title: fallback("pane.savedVoices.title", "Saved Voices", locale: locale),
            savedBadge: fallback("pane.savedVoices.savedBadge", "Saved", locale: locale),
            savedOffBadge: fallback("pane.savedVoices.savedOffBadge", "Saved · Off", locale: locale),
            partnerSlotTitle: { name in
                let template = fallback("pane.savedVoices.partnerSlotTitle", "%@ (speaks Thai)", locale: locale)
                return String(format: template, arguments: [name])
            },
            thSlotTitleEn: { name in
                let template = fallback("pane.savedVoices.thSlotTitleEn", "%@ (speaks English)", locale: locale)
                return String(format: template, arguments: [name])
            },
            thSlotTitleEt: { name in
                let template = fallback("pane.savedVoices.thSlotTitleEt", "%@ (speaks Estonian)", locale: locale)
                return String(format: template, arguments: [name])
            },
            partnerSubtitleOn: fallback("pane.savedVoices.partnerSubtitleOn", "Uses your voice from turn #1", locale: locale),
            partnerSubtitleOff: fallback("pane.savedVoices.partnerSubtitleOff", "Saved voice is off — turns use the default or matched voice instead.", locale: locale),
            partnerSubtitleCloningOff: fallback("pane.savedVoices.partnerSubtitleCloningOff", "Saved voice is off while Voice cloning is turned off.", locale: locale),
            partnerSubtitleNotEnrolledAuto: fallback("pane.savedVoices.partnerSubtitleNotEnrolledAuto", "Not enrolled — uses auto-match after ~5s", locale: locale),
            partnerSubtitleNotEnrolledDefault: fallback("pane.savedVoices.partnerSubtitleNotEnrolledDefault", "Not enrolled — uses default voices", locale: locale),
            thSubtitleOn: fallback("pane.savedVoices.thSubtitleOn", "Uses this saved voice from turn #1", locale: locale),
            thSubtitleOff: fallback("pane.savedVoices.thSubtitleOff", "Saved voice is off — turns use the default or matched voice instead.", locale: locale),
            thSubtitleCloningOff: fallback("pane.savedVoices.thSubtitleCloningOff", "Saved voice is off while Voice cloning is turned off.", locale: locale),
            thSubtitleNotEnrolled: fallback("pane.savedVoices.thSubtitleNotEnrolled", "Not enrolled — uses a matched or cloned voice", locale: locale),
            previewAction: fallback("pane.savedVoices.previewAction", "Preview", locale: locale),
            rerecordAction: fallback("pane.savedVoices.rerecordAction", "Re-record", locale: locale),
            deleteAction: fallback("pane.savedVoices.deleteAction", "Delete", locale: locale),
            recordSampleAction: fallback("pane.savedVoices.recordSampleAction", "Record 6s Sample", locale: locale),
            recordSampleAria: { name in
                let template = fallback("pane.savedVoices.recordSampleAria", "Record 6 second voice sample for %@", locale: locale)
                return String(format: template, arguments: [name])
            },
            useSavedVoiceAria: { name in
                let template = fallback("pane.savedVoices.useSavedVoiceAria", "Use saved voice for %@", locale: locale)
                return String(format: template, arguments: [name])
            },
            footerAutoLiveReplay: fallback("pane.savedVoices.footerAutoLiveReplay", "Saved voices speak from turn #1 in Auto Live and Replay, and survive app reinstalls. Turn a saved voice off when talking to someone else to auto-clone or match their voice instead.", locale: locale),
            footerGatheringIgnored: fallback("pane.savedVoices.footerGatheringIgnored", "Gathering mode ignores Saved Voices — guests use separate per-speaker voices.", locale: locale),
            cloningOffNotice: fallback("pane.savedVoices.cloningOffNotice", "Voice cloning is off — saved voices are not used until it is turned back on.", locale: locale),
            cloningUnavailableNotice: fallback("pane.savedVoices.cloningUnavailableNotice", "Voice cloning is not configured on the server right now.", locale: locale),
            stopLiveToRecordNotice: fallback("pane.savedVoices.stopLiveToRecordNotice", "Stop Live session to record a new voice sample.", locale: locale),
            readyToSave: fallback("pane.savedVoices.readyToSave", "Ready to save", locale: locale),
            keepSpeaking: fallback("pane.savedVoices.keepSpeaking", "Keep speaking...", locale: locale),
            stopAndSave: fallback("pane.savedVoices.stopAndSave", "Stop & Save", locale: locale),
            cancelAction: fallback("pane.savedVoices.cancelAction", "Cancel", locale: locale),
            cloningVoiceStatus: fallback("pane.savedVoices.cloningVoiceStatus", "Cloning voice with Soniox...", locale: locale),
            readingPromptPartnerEn: fallback("pane.savedVoices.readingPromptPartnerEn", "Read aloud naturally for 6–8 seconds: \"Hey! I'm recording my voice for Khuu so my Thai translations sound just like me from the very first word.\"", locale: locale),
            readingPromptPartnerEt: fallback("pane.savedVoices.readingPromptPartnerEt", "Loe loomulikult 6–8 sekundit: \"Tere! Salvestan oma hääle Khuu jaoks, et minu tai keele tõlked kõlaksid kohe esimesest sõnast minu moodi.\"", locale: locale),
            readingPromptThaiMale: fallback("pane.savedVoices.readingPromptThaiMale", "พูดตามธรรมชาติ 6–8 วินาที: \"สวัสดีครับ กำลังบันทึกเสียงไว้ใน Khuu เพื่อให้คำแปลฟังดูเป็นธรรมชาติเหมือนเสียงตัวเองตั้งแต่คำแรกเลย\"", locale: locale),
            readingPromptThaiFemale: fallback("pane.savedVoices.readingPromptThaiFemale", "พูดตามธรรมชาติ 6–8 วินาที: \"สวัสดีค่ะ กำลังบันทึกเสียงไว้ใน Khuu เพื่อให้คำแปลฟังดูเป็นธรรมชาติเหมือนเสียงตัวเองตั้งแต่คำแรกเลย\"", locale: locale),
            deleteDialogTitle: fallback("pane.savedVoices.deleteDialogTitle", "Delete saved voice?", locale: locale),
            deleteDialogMessagePartner: fallback("pane.savedVoices.deleteDialogMessagePartner", "This removes your cloned voice from the server. You can record a new sample anytime.", locale: locale),
            deleteDialogMessageTh: fallback("pane.savedVoices.deleteDialogMessageTh", "This removes your partner's cloned voice from the server. You can record a new sample anytime.", locale: locale),
            deleteDialogConfirm: fallback("pane.savedVoices.deleteDialogConfirm", "Delete Saved Voice", locale: locale)
        )
    }
}
