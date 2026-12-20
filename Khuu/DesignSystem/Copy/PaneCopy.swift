import Foundation
import KhuuCore

public struct PaneCopy: Sendable {
    public struct LiveSettingsCopy: Sendable {
        public let title: String
        public let subtitle: String
        public let shortcutLabel: String
        public let quickPresetsLabel: String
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
        public let liveActivityLabel: String
        public let autoCarProfileLabel: String
        public let offlineFallbackLabel: String
        public let iosSectionFooter: String
        public let voiceAppleOfflineLabel: String
        public let voiceAppleOfflineHint: String
        public let voiceGeminiLiveTranslateLabel: String
        public let voiceGeminiLiveTranslateHint: String
    }

    public struct GatheringCopy: Sendable {
        public let title: String
        public let backToTwoPerson: String
        public let backToTwoPersonAria: String
        public let autoMatchVoices: String
        public let voiceMatched: String
        public let matchingVoice: String
        public let distinctVoice: String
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
        public let manualRoomSpeak: String
        public let manualThaiSpeak: String
        public let backendPickerAria: String
        public let roomSpeakerFallback: String
        public let thaiSpeakerFallback: String
        public let pauseMic: String
        public let resumeMic: String
        public let clearHistoryAria: String
        public let scrollToLatestLabel: String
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
            sectionAria: String(localized: "pane.sectionAria", table: "Pane", bundle: .main, locale: locale),
            profileAria: String(localized: "pane.profileAria", table: "Pane", bundle: .main, locale: locale),
            langFull: String(localized: "pane.langFull", table: "Pane", bundle: .main, locale: locale),
            yourTurn: String(localized: "pane.yourTurn", table: "Pane", bundle: .main, locale: locale),
            prevTurnAria: String(localized: "pane.prevTurnAria", table: "Pane", bundle: .main, locale: locale),
            nextTurnAria: String(localized: "pane.nextTurnAria", table: "Pane", bundle: .main, locale: locale),
            speakingTranslation: String(localized: "pane.speakingTranslation", table: "Pane", bundle: .main, locale: locale),
            stop: String(localized: "pane.stop", table: "Pane", bundle: .main, locale: locale),
            translating: String(localized: "pane.translating", table: "Pane", bundle: .main, locale: locale),
            connecting: String(localized: "pane.connecting", table: "Pane", bundle: .main, locale: locale),
            reconnecting: String(localized: "pane.reconnecting", table: "Pane", bundle: .main, locale: locale),
            replyNow: String(localized: "pane.replyNow", table: "Pane", bundle: .main, locale: locale),
            pausedResume: String(localized: "pane.pausedResume", table: "Pane", bundle: .main, locale: locale),
            noisyAudioTapToEdit: String(localized: "pane.noisyAudioTapToEdit", table: "Pane", bundle: .main, locale: locale),
            scenePresetLabel: String(localized: "pane.scenePresetLabel", table: "Pane", bundle: .main, locale: locale),
            scenePresets: [
                .everyday: String(localized: "pane.scenePreset.everyday", table: "Pane", bundle: .main, locale: locale),
                .dining: String(localized: "pane.scenePreset.dining", table: "Pane", bundle: .main, locale: locale),
                .travel: String(localized: "pane.scenePreset.travel", table: "Pane", bundle: .main, locale: locale),
                .medical: String(localized: "pane.scenePreset.medical", table: "Pane", bundle: .main, locale: locale),
                .work: String(localized: "pane.scenePreset.work", table: "Pane", bundle: .main, locale: locale),
            ],
            sessionGlossaryLabel: String(localized: "pane.sessionGlossaryLabel", table: "Pane", bundle: .main, locale: locale),
            sessionGlossaryPlaceholder: String(localized: "pane.sessionGlossaryPlaceholder", table: "Pane", bundle: .main, locale: locale),
            sessionGlossaryCount: { count in
                let template = count == 1
                    ? String(localized: "pane.sessionGlossaryCount.one", table: "Pane", bundle: .main, locale: locale)
                    : String(localized: "pane.sessionGlossaryCount.other", table: "Pane", bundle: .main, locale: locale)
                return String(format: template, arguments: [count])
            },
            pausePacingLabel: String(localized: "pane.pausePacingLabel", table: "Pane", bundle: .main, locale: locale),
            pausePacingNormal: String(localized: "pane.pausePacingNormal", table: "Pane", bundle: .main, locale: locale),
            pausePacingRelaxed: String(localized: "pane.pausePacingRelaxed", table: "Pane", bundle: .main, locale: locale),
            switchToTapToSpeak: String(localized: "pane.switchToTapToSpeak", table: "Pane", bundle: .main, locale: locale),
            dismissHealthAria: String(localized: "pane.dismissHealthAria", table: "Pane", bundle: .main, locale: locale),
            healthBanners: [
                "tap-to-unlock": String(localized: "pane.healthBanner.tap-to-unlock", table: "Pane", bundle: .main, locale: locale),
                "aec_off": String(localized: "pane.healthBanner.aec_off", table: "Pane", bundle: .main, locale: locale),
                "echo_leak": String(localized: "pane.healthBanner.echo_leak", table: "Pane", bundle: .main, locale: locale),
                "asr_stall": String(localized: "pane.healthBanner.asr_stall", table: "Pane", bundle: .main, locale: locale),
                "recovering-mic": String(localized: "pane.healthBanner.recovering-mic", table: "Pane", bundle: .main, locale: locale),
                "narrowband_bt": String(localized: "pane.healthBanner.narrowband_bt", table: "Pane", bundle: .main, locale: locale),
                "mic_clipping": String(localized: "pane.healthBanner.mic_clipping", table: "Pane", bundle: .main, locale: locale),
                "mic_low": String(localized: "pane.healthBanner.mic_low", table: "Pane", bundle: .main, locale: locale),
                "speaking_fast": String(localized: "pane.healthBanner.speaking_fast", table: "Pane", bundle: .main, locale: locale),
                "rtf_shedding": String(localized: "pane.healthBanner.rtf_shedding", table: "Pane", bundle: .main, locale: locale),
                "queue_busy": String(localized: "pane.healthBanner.queue_busy", table: "Pane", bundle: .main, locale: locale),
                "model_fallback": String(localized: "pane.healthBanner.model_fallback", table: "Pane", bundle: .main, locale: locale),
                "tts_fallback": String(localized: "pane.healthBanner.tts_fallback", table: "Pane", bundle: .main, locale: locale),
                "entity_mismatch": String(localized: "pane.healthBanner.entity_mismatch", table: "Pane", bundle: .main, locale: locale),
                "guardrail_reject": String(localized: "pane.healthBanner.guardrail_reject", table: "Pane", bundle: .main, locale: locale),
            ],
            listeningTimer: String(localized: "pane.listeningTimer", table: "Pane", bundle: .main, locale: locale),
            voiceLocked: String(localized: "pane.voiceLocked", table: "Pane", bundle: .main, locale: locale),
            hearingYou: String(localized: "pane.hearingYou", table: "Pane", bundle: .main, locale: locale),
            liveLabel: String(localized: "pane.liveLabel", table: "Pane", bundle: .main, locale: locale),
            partnerSpeaking: { name in
                let template = String(localized: "pane.partnerSpeaking", table: "Pane", bundle: .main, locale: locale)
                return String(format: template, arguments: [name])
            },
            autoListening: String(localized: "pane.autoListening", table: "Pane", bundle: .main, locale: locale),
            autoReadyHeadline: String(localized: "pane.autoReadyHeadline", table: "Pane", bundle: .main, locale: locale),
            autoReadySub: String(localized: "pane.autoReadySub", table: "Pane", bundle: .main, locale: locale),
            translateNow: String(localized: "pane.translateNow", table: "Pane", bundle: .main, locale: locale),
            listenAria: String(localized: "pane.listenAria", table: "Pane", bundle: .main, locale: locale),
            listenAltAria: { alt in
                let template = String(localized: "pane.listenAltAria", table: "Pane", bundle: .main, locale: locale)
                return String(format: template, arguments: [alt])
            },
            listen: String(localized: "pane.listen", table: "Pane", bundle: .main, locale: locale),
            slowAria: String(localized: "pane.slowAria", table: "Pane", bundle: .main, locale: locale),
            slow: String(localized: "pane.slow", table: "Pane", bundle: .main, locale: locale),
            fixWord: String(localized: "pane.fixWord", table: "Pane", bundle: .main, locale: locale),
            fixAria: String(localized: "pane.fixAria", table: "Pane", bundle: .main, locale: locale),
            fixPlaceholder: String(localized: "pane.fixPlaceholder", table: "Pane", bundle: .main, locale: locale),
            saveFix: String(localized: "pane.saveFix", table: "Pane", bundle: .main, locale: locale),
            cancelFix: String(localized: "pane.cancelFix", table: "Pane", bundle: .main, locale: locale),
            learnedTitle: String(localized: "pane.learnedTitle", table: "Pane", bundle: .main, locale: locale),
            learnedEmpty: String(localized: "pane.learnedEmpty", table: "Pane", bundle: .main, locale: locale),
            learnedCount: { count in
                let template = String(localized: "pane.learnedCount", table: "Pane", bundle: .main, locale: locale)
                return String(format: template, arguments: [count])
            },
            addWordPlaceholder: String(localized: "pane.addWordPlaceholder", table: "Pane", bundle: .main, locale: locale),
            addWordBtn: String(localized: "pane.addWordBtn", table: "Pane", bundle: .main, locale: locale),
            resetMemory: String(localized: "pane.resetMemory", table: "Pane", bundle: .main, locale: locale),
            resetMemoryConfirm: String(localized: "pane.resetMemoryConfirm", table: "Pane", bundle: .main, locale: locale),
            removeItemAria: { label in
                let template = String(localized: "pane.removeItemAria", table: "Pane", bundle: .main, locale: locale)
                return String(format: template, arguments: [label])
            },
            nameLabel: String(localized: "pane.nameLabel", table: "Pane", bundle: .main, locale: locale),
            namePlaceholder: String(localized: "pane.namePlaceholder", table: "Pane", bundle: .main, locale: locale),
            done: String(localized: "pane.done", table: "Pane", bundle: .main, locale: locale),
            genderLabel: String(localized: "pane.genderLabel", table: "Pane", bundle: .main, locale: locale),
            swapGenders: String(localized: "pane.swapGenders", table: "Pane", bundle: .main, locale: locale),
            liveSettings: makeLiveSettings(locale: locale),
            moveToBottom: String(localized: "pane.moveToBottom", table: "Pane", bundle: .main, locale: locale),
            swapSides: String(localized: "pane.swapSides", table: "Pane", bundle: .main, locale: locale),
            swapSidesHorizontal: String(localized: "pane.swapSidesHorizontal", table: "Pane", bundle: .main, locale: locale),
            voiceOn: String(localized: "pane.voiceOn", table: "Pane", bundle: .main, locale: locale),
            textOnly: String(localized: "pane.textOnly", table: "Pane", bundle: .main, locale: locale),
            light: String(localized: "pane.light", table: "Pane", bundle: .main, locale: locale),
            dark: String(localized: "pane.dark", table: "Pane", bundle: .main, locale: locale),
            themeToLightAria: String(localized: "pane.themeToLightAria", table: "Pane", bundle: .main, locale: locale),
            themeToDarkAria: String(localized: "pane.themeToDarkAria", table: "Pane", bundle: .main, locale: locale),
            readyHeadline: String(localized: "pane.readyHeadline", table: "Pane", bundle: .main, locale: locale),
            readySub: { swapped in
                let template = String(localized: "pane.readySub", table: "Pane", bundle: .main, locale: locale)
                let labelLocale = swapped ? Locale(identifier: "th") : fallbackLabelLocale
                let label = String(localized: "pane.liveLabel", table: "Pane", bundle: .main, locale: labelLocale)
                return String(format: template, arguments: [label])
            },
            seatHelper: partnerLang == .et
                ? String(localized: "pane.seatHelper.partnerEt", table: "Pane", bundle: .main, locale: locale)
                : String(localized: "pane.seatHelper.partnerEn", table: "Pane", bundle: .main, locale: locale),
            typePlaceholder: String(localized: "pane.typePlaceholder", table: "Pane", bundle: .main, locale: locale),
            typeAria: String(localized: "pane.typeAria", table: "Pane", bundle: .main, locale: locale),
            sendAria: String(localized: "pane.sendAria", table: "Pane", bundle: .main, locale: locale),
            closeKeyboardAria: String(localized: "pane.closeKeyboardAria", table: "Pane", bundle: .main, locale: locale),
            doneTranslate: String(localized: "pane.doneTranslate", table: "Pane", bundle: .main, locale: locale),
            finishTranslate: String(localized: "pane.finishTranslate", table: "Pane", bundle: .main, locale: locale),
            yourTurnReply: String(localized: "pane.yourTurnReply", table: "Pane", bundle: .main, locale: locale),
            tapToSpeak: String(localized: "pane.tapToSpeak", table: "Pane", bundle: .main, locale: locale),
            cancelRecAria: String(localized: "pane.cancelRecAria", table: "Pane", bundle: .main, locale: locale),
            cancelTitle: String(localized: "pane.cancelTitle", table: "Pane", bundle: .main, locale: locale),
            openKeyboardAria: String(localized: "pane.openKeyboardAria", table: "Pane", bundle: .main, locale: locale),
            gathering: makeGathering(locale: locale, partnerLang: partnerLang),
            thaiSpeechProfileTitle: String(localized: "pane.thaiSpeechProfileTitle", table: "Pane", bundle: .main, locale: locale),
            registerLabel: String(localized: "pane.registerLabel", table: "Pane", bundle: .main, locale: locale),
            registerPolite: String(localized: "pane.registerPolite", table: "Pane", bundle: .main, locale: locale),
            registerCasual: String(localized: "pane.registerCasual", table: "Pane", bundle: .main, locale: locale),
            registerFormal: String(localized: "pane.registerFormal", table: "Pane", bundle: .main, locale: locale),
            politeParticleLabel: String(localized: "pane.politeParticleLabel", table: "Pane", bundle: .main, locale: locale),
            politeParticleNone: String(localized: "pane.politeParticleNone", table: "Pane", bundle: .main, locale: locale),
            customGlossaryPlaceholder: String(localized: "pane.customGlossaryPlaceholder", table: "Pane", bundle: .main, locale: locale),
            saveProfile: String(localized: "pane.saveProfile", table: "Pane", bundle: .main, locale: locale),
            checkMeaningLabel: String(localized: "pane.checkMeaningLabel", table: "Pane", bundle: .main, locale: locale),
            checkMeaningAria: String(localized: "pane.checkMeaningAria", table: "Pane", bundle: .main, locale: locale),
            backTranslationCheckAria: String(localized: "pane.backTranslationCheckAria", table: "Pane", bundle: .main, locale: locale),
            moreActionsAria: String(localized: "pane.moreActionsAria", table: "Pane", bundle: .main, locale: locale),
            copyTurnLabel: String(localized: "pane.copyTurnLabel", table: "Pane", bundle: .main, locale: locale),
            copyTurnAria: String(localized: "pane.copyTurnAria", table: "Pane", bundle: .main, locale: locale),
            appearanceLabel: String(localized: "pane.appearanceLabel", table: "Pane", bundle: .main, locale: locale),
            appearanceSystem: String(localized: "pane.appearanceSystem", table: "Pane", bundle: .main, locale: locale),
            offlineEnThOnlyNotice: String(localized: "pane.offlineEnThOnlyNotice", table: "Pane", bundle: .main, locale: locale),
        )
    }

    private static func makeLiveSettings(locale: Locale) -> LiveSettingsCopy {
        LiveSettingsCopy(
            title: String(localized: "pane.liveSettings.title", table: "Pane", bundle: .main, locale: locale),
            subtitle: String(localized: "pane.liveSettings.subtitle", table: "Pane", bundle: .main, locale: locale),
            shortcutLabel: String(localized: "pane.liveSettings.shortcutLabel", table: "Pane", bundle: .main, locale: locale),
            quickPresetsLabel: String(localized: "pane.liveSettings.quickPresetsLabel", table: "Pane", bundle: .main, locale: locale),
            presets: [
                .fast: String(localized: "pane.liveSettings.preset.fast", table: "Pane", bundle: .main, locale: locale),
                .haiku: String(localized: "pane.liveSettings.preset.haiku", table: "Pane", bundle: .main, locale: locale),
                .regular: String(localized: "pane.liveSettings.preset.regular", table: "Pane", bundle: .main, locale: locale),
                .pro: String(localized: "pane.liveSettings.preset.pro", table: "Pane", bundle: .main, locale: locale),
            ],
            presetSubtitles: [
                .fast: String(localized: "pane.liveSettings.presetSubtitle.fast", table: "Pane", bundle: .main, locale: locale),
                .haiku: String(localized: "pane.liveSettings.presetSubtitle.haiku", table: "Pane", bundle: .main, locale: locale),
                .regular: String(localized: "pane.liveSettings.presetSubtitle.regular", table: "Pane", bundle: .main, locale: locale),
                .pro: String(localized: "pane.liveSettings.presetSubtitle.pro", table: "Pane", bundle: .main, locale: locale),
            ],
            customBadge: String(localized: "pane.liveSettings.customBadge", table: "Pane", bundle: .main, locale: locale),
            translatorLabel: String(localized: "pane.liveSettings.translatorLabel", table: "Pane", bundle: .main, locale: locale),
            modelHints: [
                .sonioxStsV6: String(localized: "pane.liveSettings.modelHint.sonioxStsV6", table: "Pane", bundle: .main, locale: locale),
                .sonioxGeminiPolish: String(localized: "pane.liveSettings.modelHint.sonioxGeminiPolish", table: "Pane", bundle: .main, locale: locale),
                .geminiLiveTranslate: String(localized: "pane.liveSettings.modelHint.geminiLiveTranslate", table: "Pane", bundle: .main, locale: locale),
                .appleOffline: String(localized: "pane.liveSettings.modelHint.appleOffline", table: "Pane", bundle: .main, locale: locale),
                .sonioxDirect: String(localized: "pane.liveSettings.modelHint.sonioxDirect", table: "Pane", bundle: .main, locale: locale),
                .gemini4Live: String(localized: "pane.liveSettings.modelHint.gemini4Live", table: "Pane", bundle: .main, locale: locale),
                .geminiLive1: String(localized: "pane.liveSettings.modelHint.geminiLive1", table: "Pane", bundle: .main, locale: locale),
                .geminiLive1Full: String(localized: "pane.liveSettings.modelHint.geminiLive1Full", table: "Pane", bundle: .main, locale: locale),
                .geminiLiveDuplex1: String(localized: "pane.liveSettings.modelHint.geminiLiveDuplex1", table: "Pane", bundle: .main, locale: locale),
                .gemini4Helium: String(localized: "pane.liveSettings.modelHint.gemini4Helium", table: "Pane", bundle: .main, locale: locale),
                .gemini4Neon: String(localized: "pane.liveSettings.modelHint.gemini4Neon", table: "Pane", bundle: .main, locale: locale),
                .claudeHaiku55: String(localized: "pane.liveSettings.modelHint.claudeHaiku55", table: "Pane", bundle: .main, locale: locale),
                .gpt6LunaFast: String(localized: "pane.liveSettings.modelHint.gpt6LunaFast", table: "Pane", bundle: .main, locale: locale),
            ],
            noKey: String(localized: "pane.liveSettings.noKey", table: "Pane", bundle: .main, locale: locale),
            noKeyAria: { label in
                let template = String(localized: "pane.liveSettings.noKeyAria", table: "Pane", bundle: .main, locale: locale)
                return String(format: template, arguments: [label])
            },
            experimentalBadge: String(localized: "pane.liveSettings.experimentalBadge", table: "Pane", bundle: .main, locale: locale),
            sttLabel: String(localized: "pane.liveSettings.sttLabel", table: "Pane", bundle: .main, locale: locale),
            sttHints: [
                .sonioxSttRtV6: String(localized: "pane.liveSettings.sttHint.sonioxSttRtV6", table: "Pane", bundle: .main, locale: locale),
                .geminiTranscribeLive1: String(localized: "pane.liveSettings.sttHint.geminiTranscribeLive1", table: "Pane", bundle: .main, locale: locale),
            ],
            sttBuiltInLabel: String(localized: "pane.liveSettings.sttBuiltInLabel", table: "Pane", bundle: .main, locale: locale),
            sttBuiltInHint: String(localized: "pane.liveSettings.sttBuiltInHint", table: "Pane", bundle: .main, locale: locale),
            sttGatheringForcedNotice: String(localized: "pane.liveSettings.sttGatheringForcedNotice", table: "Pane", bundle: .main, locale: locale),
            sttFallbackNotice: { saved, effective in
                let template = String(localized: "pane.liveSettings.sttFallbackNotice", table: "Pane", bundle: .main, locale: locale)
                return String(format: template, arguments: [saved, effective])
            },
            duplexBetaNotice: String(localized: "pane.liveSettings.duplexBetaNotice", table: "Pane", bundle: .main, locale: locale),
            voiceLabel: String(localized: "pane.liveSettings.voiceLabel", table: "Pane", bundle: .main, locale: locale),
            voiceHints: [
                .gemini38Tts: String(localized: "pane.liveSettings.voiceHint.gemini38Tts", table: "Pane", bundle: .main, locale: locale),
                .sonioxTtsRtV2: String(localized: "pane.liveSettings.voiceHint.sonioxTtsRtV2", table: "Pane", bundle: .main, locale: locale),
            ],
            voiceBuiltInLabel: String(localized: "pane.liveSettings.voiceBuiltInLabel", table: "Pane", bundle: .main, locale: locale),
            voiceBuiltInHint: String(localized: "pane.liveSettings.voiceBuiltInHint", table: "Pane", bundle: .main, locale: locale),
            voiceMutedNotice: String(localized: "pane.liveSettings.voiceMutedNotice", table: "Pane", bundle: .main, locale: locale),
            midSessionLockNotice: String(localized: "pane.liveSettings.midSessionLockNotice", table: "Pane", bundle: .main, locale: locale),
            simultaneousSpeechLabel: String(localized: "pane.liveSettings.simultaneousSpeechLabel", table: "Pane", bundle: .main, locale: locale),
            simultaneousSpeechHint: String(localized: "pane.liveSettings.simultaneousSpeechHint", table: "Pane", bundle: .main, locale: locale),
            simultaneousSonioxOnlyNotice: String(localized: "pane.liveSettings.simultaneousSonioxOnlyNotice", table: "Pane", bundle: .main, locale: locale),
            simultaneousPolishNotice: String(localized: "pane.liveSettings.simultaneousPolishNotice", table: "Pane", bundle: .main, locale: locale),
            gatheringTranslatorBadge: String(localized: "pane.liveSettings.gatheringTranslatorBadge", table: "Pane", bundle: .main, locale: locale),
            gatheringTranslatorNotice: { effective in
                let template = String(localized: "pane.liveSettings.gatheringTranslatorNotice", table: "Pane", bundle: .main, locale: locale)
                return String(format: template, arguments: [effective])
            },
            sonioxMissingBanner: String(localized: "pane.liveSettings.sonioxMissingBanner", table: "Pane", bundle: .main, locale: locale),
            contextSectionLabel: String(localized: "pane.liveSettings.contextSectionLabel", table: "Pane", bundle: .main, locale: locale),
            gatheringSectionLabel: String(localized: "pane.liveSettings.gatheringSectionLabel", table: "Pane", bundle: .main, locale: locale),
            developerModeLabel: String(localized: "pane.liveSettings.developerModeLabel", table: "Pane", bundle: .main, locale: locale),
            openDeveloperSettings: String(localized: "pane.liveSettings.openDeveloperSettings", table: "Pane", bundle: .main, locale: locale),
            liveDiagnosticsHud: String(localized: "pane.liveSettings.liveDiagnosticsHud", table: "Pane", bundle: .main, locale: locale),
            modifiedCount: { count in
                let template = String(localized: "pane.liveSettings.modifiedCount", table: "Pane", bundle: .main, locale: locale)
                return String(format: template, arguments: [count])
            },
            serverDevConfigDisabledNote: String(localized: "pane.liveSettings.serverDevConfigDisabledNote", table: "Pane", bundle: .main, locale: locale),
            iosSectionLabel: String(localized: "pane.liveSettings.iosSectionLabel", table: "Pane", bundle: .main, locale: locale),
            hapticCuesLabel: String(localized: "pane.liveSettings.hapticCuesLabel", table: "Pane", bundle: .main, locale: locale),
            liveActivityLabel: String(localized: "pane.liveSettings.liveActivityLabel", table: "Pane", bundle: .main, locale: locale),
            autoCarProfileLabel: String(localized: "pane.liveSettings.autoCarProfileLabel", table: "Pane", bundle: .main, locale: locale),
            offlineFallbackLabel: String(localized: "pane.liveSettings.offlineFallbackLabel", table: "Pane", bundle: .main, locale: locale),
            iosSectionFooter: String(localized: "pane.liveSettings.iosSectionFooter", table: "Pane", bundle: .main, locale: locale),
            voiceAppleOfflineLabel: String(localized: "pane.liveSettings.voiceAppleOfflineLabel", table: "Pane", bundle: .main, locale: locale),
            voiceAppleOfflineHint: String(localized: "pane.liveSettings.voiceAppleOfflineHint", table: "Pane", bundle: .main, locale: locale),
            voiceGeminiLiveTranslateLabel: String(localized: "pane.liveSettings.voiceGeminiLiveTranslateLabel", table: "Pane", bundle: .main, locale: locale),
            voiceGeminiLiveTranslateHint: String(localized: "pane.liveSettings.voiceGeminiLiveTranslateHint", table: "Pane", bundle: .main, locale: locale),
        )
    }

    private static func makeGathering(locale: Locale, partnerLang: PartnerLanguage) -> GatheringCopy {
        GatheringCopy(
            title: String(localized: "pane.gathering.title", table: "Pane", bundle: .main, locale: locale),
            backToTwoPerson: String(localized: "pane.gathering.backToTwoPerson", table: "Pane", bundle: .main, locale: locale),
            backToTwoPersonAria: String(localized: "pane.gathering.backToTwoPersonAria", table: "Pane", bundle: .main, locale: locale),
            autoMatchVoices: String(localized: "pane.gathering.autoMatchVoices", table: "Pane", bundle: .main, locale: locale),
            voiceMatched: String(localized: "pane.gathering.voiceMatched", table: "Pane", bundle: .main, locale: locale),
            matchingVoice: String(localized: "pane.gathering.matchingVoice", table: "Pane", bundle: .main, locale: locale),
            distinctVoice: String(localized: "pane.gathering.distinctVoice", table: "Pane", bundle: .main, locale: locale),
            ephemeralVoicesNotice: String(localized: "pane.gathering.ephemeralVoicesNotice", table: "Pane", bundle: .main, locale: locale),
            startGathering: String(localized: "pane.gathering.startGathering", table: "Pane", bundle: .main, locale: locale),
            stopGathering: String(localized: "pane.gathering.stopGathering", table: "Pane", bundle: .main, locale: locale),
            listeningForSpeakers: String(localized: "pane.gathering.listeningForSpeakers", table: "Pane", bundle: .main, locale: locale),
            renameSpeaker: String(localized: "pane.gathering.renameSpeaker", table: "Pane", bundle: .main, locale: locale),
            renamePlaceholder: String(localized: "pane.gathering.renamePlaceholder", table: "Pane", bundle: .main, locale: locale),
            speakerGender: String(localized: "pane.gathering.speakerGender", table: "Pane", bundle: .main, locale: locale),
            saveSpeaker: String(localized: "pane.gathering.saveSpeaker", table: "Pane", bundle: .main, locale: locale),
            editSpeakerAria: { name in
                let template = String(localized: "pane.gathering.editSpeakerAria", table: "Pane", bundle: .main, locale: locale)
                return String(format: template, arguments: [name])
            },
            emptyTitle: String(localized: "pane.gathering.emptyTitle", table: "Pane", bundle: .main, locale: locale),
            emptyHint: partnerLang == .et
                ? String(localized: "pane.gathering.emptyHint.partnerEt", table: "Pane", bundle: .main, locale: locale)
                : String(localized: "pane.gathering.emptyHint.partnerEn", table: "Pane", bundle: .main, locale: locale),
            manualRoomSpeak: partnerLang == .et
                ? String(localized: "pane.gathering.manualRoomSpeak.partnerEt", table: "Pane", bundle: .main, locale: locale)
                : String(localized: "pane.gathering.manualRoomSpeak.partnerEn", table: "Pane", bundle: .main, locale: locale),
            manualThaiSpeak: partnerLang == .et
                ? String(localized: "pane.gathering.manualThaiSpeak.partnerEt", table: "Pane", bundle: .main, locale: locale)
                : String(localized: "pane.gathering.manualThaiSpeak.partnerEn", table: "Pane", bundle: .main, locale: locale),
            backendPickerAria: String(localized: "pane.gathering.backendPickerAria", table: "Pane", bundle: .main, locale: locale),
            roomSpeakerFallback: String(localized: "pane.gathering.roomSpeakerFallback", table: "Pane", bundle: .main, locale: locale),
            thaiSpeakerFallback: String(localized: "pane.gathering.thaiSpeakerFallback", table: "Pane", bundle: .main, locale: locale),
            pauseMic: String(localized: "pane.gathering.pauseMic", table: "Pane", bundle: .main, locale: locale),
            resumeMic: String(localized: "pane.gathering.resumeMic", table: "Pane", bundle: .main, locale: locale),
            clearHistoryAria: String(localized: "pane.gathering.clearHistoryAria", table: "Pane", bundle: .main, locale: locale),
            scrollToLatestLabel: String(localized: "pane.gathering.scrollToLatestLabel", table: "Pane", bundle: .main, locale: locale),
        )
    }
}
