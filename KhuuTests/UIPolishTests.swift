import KhuuCore
import UIKit
import XCTest
@testable import Khuu

final class UIPolishTests: XCTestCase {
    func testPaneCopyCoversAllPresetsAndHealthEventCodesAcrossAllLanguages() {
        let allHealthCodes: [LiveHealthEventCode] = [
            .aecOff, .echoLeak, .narrowbandBt, .micClipping, .micLow,
            .speakingFast, .asrStall, .rtfShedding, .queueBusy,
            .modelFallback, .ttsFallback, .entityMismatch, .guardrailReject,
        ]

        for lang in LanguageCode.allCases {
            for partner in PartnerLanguage.allCases {
                let copy = PaneCopy.make(pane: lang, partner: partner)
                XCTAssertFalse(copy.yourTurn.isEmpty)
                XCTAssertFalse(copy.tapToSpeak.isEmpty)
                XCTAssertFalse(copy.readyHeadline.isEmpty)
                XCTAssertFalse(copy.gathering.emptyTitle.isEmpty)
                XCTAssertFalse(copy.gathering.scrollToLatestLabel.isEmpty)
                XCTAssertFalse(copy.liveSettings.title.isEmpty)
                XCTAssertTrue(copy.partnerSpeaking("Alex").contains("Alex"))
                XCTAssertTrue(copy.sessionGlossaryCount(3).contains("3"))

                for preset in LivePresetId.allCases {
                    XCTAssertNotNil(copy.liveSettings.presets[preset], "Missing preset \(preset) for \(lang)")
                    XCTAssertNotNil(copy.liveSettings.presetSubtitles[preset], "Missing preset subtitle \(preset) for \(lang)")
                }
                for model in LiveModelId.allCases {
                    XCTAssertFalse(copy.liveSettings.modelHints[model, default: ""].isEmpty, "Missing model hint \(model) for \(lang)")
                    XCTAssertFalse(model.shortLabel.isEmpty)
                    XCTAssertFalse(model.fullLabel.isEmpty)
                }
                for code in allHealthCodes {
                    let banner = copy.healthBanners[code.rawValue]
                    XCTAssertFalse((banner ?? "").isEmpty, "Missing health banner \(code.rawValue) for \(lang)")
                }
                XCTAssertFalse(copy.thaiSpeechProfileTitle.isEmpty)
                XCTAssertFalse(copy.checkMeaningLabel.isEmpty)
                XCTAssertFalse(copy.moreActionsAria.isEmpty)
                XCTAssertFalse(copy.copyTurnLabel.isEmpty)
                XCTAssertFalse(copy.liveSettings.iosSectionLabel.isEmpty)
                XCTAssertFalse(copy.liveSettings.voiceAppleOfflineLabel.isEmpty)
                XCTAssertFalse(copy.liveSettings.voiceGeminiLiveTranslateLabel.isEmpty)
                XCTAssertEqual(copy.appearanceSystem.isEmpty, false)
                XCTAssertFalse(copy.offlineEnThOnlyNotice.isEmpty)
                XCTAssertFalse((copy.healthBanners["guardrail_reject"] ?? "").isEmpty)
            }
        }

        let etCopy = PaneCopy.make(pane: .et, partner: .en)
        let etGuardrail = etCopy.healthBanners["guardrail_reject"] ?? ""
        XCTAssertTrue(etGuardrail.contains("Peatasin tõlke"), "Estonian guardrail copy must say withheld, not preserved: \(etGuardrail)")
        XCTAssertFalse(etGuardrail.contains("Säilitasin"))
    }

    func testWalkieAndSpineCopyAllLanguagesIncludingOrientationAwareSwapAria() {
        for lang in LanguageCode.allCases {
            let w = WalkieCopy.make(locale: lang)
            XCTAssertFalse(w.pairingTitle.isEmpty)
            XCTAssertFalse(w.roomNotFoundError.isEmpty)
            XCTAssertFalse(w.nearbyHeader.isEmpty)
            XCTAssertFalse(w.cameraPermissionTitle.isEmpty)
            XCTAssertTrue(w.rejoinSavedBtn("KH7M4P").contains("KH7M4P"))

            let portraitSpine = SpineCopy.make(
                mainLang: lang,
                tone: .couple,
                engineSummary: "Gemini 4",
                isAutoLiveActive: false,
                isLiveMuted: false,
                voiceEnabled: true,
                isHorizontalSplit: false
            )
            let landscapeSpine = SpineCopy.make(
                mainLang: lang,
                tone: .couple,
                engineSummary: "Gemini 4",
                isAutoLiveActive: false,
                isLiveMuted: false,
                voiceEnabled: true,
                isHorizontalSplit: true
            )
            XCTAssertFalse(portraitSpine.autoLiveIdle.isEmpty)
            XCTAssertFalse(portraitSpine.layoutAcrossTableLabel.isEmpty)
            XCTAssertFalse(portraitSpine.serverAudioLabel.isEmpty)
            XCTAssertNotEqual(portraitSpine.swapSidesAria, landscapeSpine.swapSidesAria)
        }
    }

    @MainActor
    func testSideBySideSpineSwitchesToCompactLayoutOnShortLandscapeHeights() {
        XCTAssertTrue(CenterControlSpineView.usesCompactVerticalLayout(forHeight: 390))
        XCTAssertTrue(CenterControlSpineView.usesCompactVerticalLayout(forHeight: 430))
        XCTAssertFalse(CenterControlSpineView.usesCompactVerticalLayout(forHeight: 744))
        XCTAssertFalse(CenterControlSpineView.usesCompactVerticalLayout(forHeight: 1024))
    }

    @MainActor
    func testSideBySideLocksLandscapeOnlyWhileAcrossTableLocksPortrait() {
        XCTAssertEqual(AppOrientationPolicy.mask(sideBySide: false), .portrait)
        XCTAssertEqual(AppOrientationPolicy.mask(sideBySide: true), [.landscapeLeft, .landscapeRight])
        XCTAssertFalse(AppOrientationPolicy.mask(sideBySide: true).contains(.portrait))
        XCTAssertFalse(AppOrientationPolicy.mask(sideBySide: true).contains(.portraitUpsideDown))
    }

    @MainActor
    func testOrientationLockAppliesOnlyToPhoneIdiom() {
        XCTAssertEqual(AppOrientationPolicy.mask(sideBySide: true, idiom: .phone), [.landscapeLeft, .landscapeRight])
        XCTAssertEqual(AppOrientationPolicy.mask(sideBySide: false, idiom: .phone), .portrait)
        XCTAssertEqual(AppOrientationPolicy.mask(sideBySide: true, idiom: .pad), .all)
        XCTAssertEqual(AppOrientationPolicy.mask(sideBySide: false, idiom: .pad), .all)
    }

    @MainActor
    func testBundledNotoSansThaiFontsLoadAtRuntime() {
        for fontName in [
            "NotoSansThai-Regular",
            "NotoSansThai-Medium",
            "NotoSansThai-SemiBold",
            "NotoSansThai-Bold",
        ] {
            XCTAssertNotNil(UIFont(name: fontName, size: 16), "Failed to load bundled font \(fontName)")
        }
    }

    @MainActor
    func testToastCenterUpsertPlacementChangeEvictionAndDismissCallback() {
        let center = ToastCenter()
        center.hapticsEnabled = false
        var dismissed = false

        center.show(.init(id: "p", message: "Offline", tone: .warning, placement: .top, persistent: true))
        center.show(.init(id: "a", message: "One", tone: .info, placement: .top, onDismiss: { dismissed = true }))
        center.show(.init(id: "b", message: "Two", tone: .info, placement: .top))
        center.show(.init(id: "c", message: "Three", tone: .info, placement: .top))

        // Max 3 per placement; persistent "p" should survive and "a" should be evicted with onDismiss invoked
        let ids = center.items.map(\.id)
        XCTAssertEqual(ids.count, 3)
        XCTAssertTrue(ids.contains("p"))
        XCTAssertFalse(ids.contains("a"))
        XCTAssertTrue(ids.contains("c"))
        XCTAssertTrue(dismissed)

        // Upsert updates in place without increasing count
        center.show(.init(id: "b", message: "Two Updated", tone: .success, placement: .top))
        XCTAssertEqual(center.items.count, 3)
        XCTAssertEqual(center.items.first(where: { $0.id == "b" })?.message, "Two Updated")
    }

    func testAppearancePrefMigrationFromLegacyDarkMode() throws {
        let darkJson = #"{"darkMode":true}"#.data(using: .utf8)!
        let darkDecoded = try JSONDecoder().decode(UserSettings.self, from: darkJson)
        XCTAssertEqual(darkDecoded.appearance, .dark)

        let offJson = #"{"darkMode":false}"#.data(using: .utf8)!
        let offDecoded = try JSONDecoder().decode(UserSettings.self, from: offJson)
        XCTAssertEqual(offDecoded.appearance, .system)

        let lightJson = #"{"appearance":"light"}"#.data(using: .utf8)!
        let lightDecoded = try JSONDecoder().decode(UserSettings.self, from: lightJson)
        XCTAssertEqual(lightDecoded.appearance, .light)
    }

    func testQRScannerExtractRoomCodeValidatesStrictlyAndBlocksPathTraversal() {
        XCTAssertEqual(QRScannerSheet.extractRoomCode(from: "KH7M4P"), "KH7M4P")
        XCTAssertEqual(QRScannerSheet.extractRoomCode(from: "k7m9p2"), "K7M9P2")
        XCTAssertEqual(QRScannerSheet.extractRoomCode(from: "https://khuu.sml.ee/?mode=walkie&room=ab12cd"), "AB12CD")
        XCTAssertEqual(QRScannerSheet.extractRoomCode(from: "khuu://walkie?room=XY789Z"), "XY789Z")

        // Path traversal, missing mode=walkie, bad scheme, non-ASCII 6-char, and bad length MUST be rejected
        XCTAssertNil(QRScannerSheet.extractRoomCode(from: "https://khuu.sml.ee/?mode=walkie&room=../../"))
        XCTAssertNil(QRScannerSheet.extractRoomCode(from: "https://khuu.sml.ee/?room=AB12CD"))
        XCTAssertNil(QRScannerSheet.extractRoomCode(from: "javascript:alert(1)?room=AB12CD"))
        XCTAssertNil(QRScannerSheet.extractRoomCode(from: "กขคงจฉ"))
        XCTAssertNil(QRScannerSheet.extractRoomCode(from: "https://example.com/not-a-room"))
        XCTAssertNil(QRScannerSheet.extractRoomCode(from: "TOO_LONG_CODE"))
    }

    func testDevSettingCatalogModifiedCountCoversAll29SettingsAndFloatEpsilon() {
        var client = ClientDevConfig()
        var server = ServerDevConfig()
        XCTAssertEqual(DevSettingCatalog.modifiedCount(client: client, server: server), 0)

        // Tiny floating-point drift within 1e-6 epsilon must NOT count as modified
        client.speechGateIdleRmsMin += 1e-7
        client.outputBusGain -= 1e-7
        XCTAssertEqual(DevSettingCatalog.modifiedCount(client: client, server: server), 0)

        // Flip all 22 client settings + all 7 server settings = 29 total
        client.echoCancellation = false
        client.voiceProcessingAGC = false
        client.neuralVadEnabled = false
        client.ambientSoundAnalysisEnabled = false
        client.whisperSafeMode = "off"
        client.highPassCutoffHz = 80
        client.speechGateIdleRmsMin = 0.0025
        client.speechGateIdleFloorMult = 1.6
        client.speechGatePlaybackRmsMin = 0.008
        client.speechGateHangoverMs = 1500
        client.speechGatePlaybackHangoverMs = 500
        client.speechGatePreRollMs = 300
        client.speechGateMinOnsetMs = 400
        client.duplexMode = "half-duplex"
        client.echoDecayMinMs = 500
        client.echoDecayMaxMs = 1000
        client.echoPostPlaybackGateMs = 650
        client.uncertainConfidenceThreshold = 0.8
        client.outputBusGain = 1.25
        client.ttsOnsetRampMs = 150
        client.bargeInFadeOutMs = 40
        client.playbackFirstBurstCushionMs = 130

        server.maxEndpointDelayMs = 1500
        server.sonioxRegion = "eu"
        server.geminiThinkingLevel = "low"
        server.geminiLiveTranslateModel = "gemini-4-live-translate"
        server.emitTurnTelemetry = false
        server.echoGuardEnabled = false
        server.bargeInEnabled = true

        XCTAssertEqual(DevSettingCatalog.modifiedCount(client: client, server: server), 29)
    }

    func testSampleRateFormattingIncludes44Point1kHz() {
        XCTAssertEqual(ServerConnectionSheet.formatSampleRate(48_000), "48 kHz")
        XCTAssertEqual(ServerConnectionSheet.formatSampleRate(44_100), "44.1 kHz")
        XCTAssertEqual(ServerConnectionSheet.formatSampleRate(16_000), "16 kHz")
        XCTAssertEqual(ServerConnectionSheet.formatSampleRate(8_000), "8 kHz")
    }

    // MARK: - Face-to-Face pane header / turn stage regressions

    private func turn(source: LanguageCode, target: LanguageCode, original: String, translated: String, phonetic: String = "") -> ConversationTurn {
        ConversationTurn(
            speaker: source,
            sourceLang: source,
            targetLang: target,
            originalText: original,
            translatedText: translated,
            phonetic: phonetic
        )
    }

    func testStepperPositionLabelIsSingleUnbreakableToken() {
        XCTAssertEqual(PartnerStatusActionsView.positionLabel(turnCount: 0, selectedIndexFromEnd: 0), "")
        XCTAssertEqual(PartnerStatusActionsView.positionLabel(turnCount: 1, selectedIndexFromEnd: 0), "1/1")
        XCTAssertEqual(PartnerStatusActionsView.positionLabel(turnCount: 24, selectedIndexFromEnd: 12), "12/24")
        XCTAssertEqual(PartnerStatusActionsView.positionLabel(turnCount: 5, selectedIndexFromEnd: 99), "1/5")
        XCTAssertEqual(PartnerStatusActionsView.positionLabel(turnCount: 5, selectedIndexFromEnd: -3), "5/5")
        XCTAssertFalse(PartnerStatusActionsView.positionLabel(turnCount: 24, selectedIndexFromEnd: 0).contains(" "))
    }

    func testPaneTurnTextThaiUtteranceAppearsInBothPanesWithPhoneticOnPartnerPane() {
        let t = turn(source: .th, target: .en, original: "สวัสดีนะ", translated: "Hello", phonetic: "sà-wàt-dee ná")

        let thai = PaneTurnText.resolve(turn: t, lang: .th, showPhonetics: true)
        XCTAssertFalse(thai.isIncoming)
        XCTAssertEqual(thai.primary, "สวัสดีนะ")
        XCTAssertEqual(thai.secondary, "Hello")
        XCTAssertEqual(thai.phonetic, "")

        let en = PaneTurnText.resolve(turn: t, lang: .en, showPhonetics: true)
        XCTAssertTrue(en.isIncoming)
        XCTAssertEqual(en.primary, "Hello")
        XCTAssertEqual(en.secondary, "สวัสดีนะ")
        XCTAssertEqual(en.phonetic, "sà-wàt-dee ná")
    }

    func testPaneTurnTextPhoneticSurvivesLiveToIdleAndRespectsSetting() {
        var t = turn(source: .th, target: .en, original: "สวัสดีนะ", translated: "Hello")
        XCTAssertEqual(PaneTurnText.resolve(turn: t, lang: .en, showPhonetics: true).phonetic, "")
        t.phonetic = "  sà-wàt-dee ná \n"
        XCTAssertEqual(PaneTurnText.resolve(turn: t, lang: .en, showPhonetics: true).phonetic, "sà-wàt-dee ná")
        XCTAssertEqual(PaneTurnText.resolve(turn: t, lang: .en, showPhonetics: false).phonetic, "")
    }

    func testPaneTurnTextTreatsAnyNonThaiTargetAsPartnerPane() {
        let t = turn(source: .th, target: .en, original: "ขอบคุณ", translated: "Thanks", phonetic: "kɔ̀ɔp-kun")
        let et = PaneTurnText.resolve(turn: t, lang: .et, showPhonetics: true)
        XCTAssertTrue(et.isIncoming)
        XCTAssertEqual(et.primary, "Thanks")
        XCTAssertEqual(et.phonetic, "kɔ̀ɔp-kun")

        let speaker = turn(source: .en, target: .th, original: "Thank you", translated: "ขอบคุณ")
        XCTAssertFalse(PaneTurnText.resolve(turn: speaker, lang: .et, showPhonetics: true).isIncoming)
        XCTAssertTrue(PaneTurnText.resolve(turn: speaker, lang: .th, showPhonetics: true).isIncoming)
    }

    func testLiveTurnLanguageResolverHandlesEstonianDiacriticsThaiCurrencySingleHintsAndPartnerNormalization() {
        // Basic unlabeled Thai -> EN
        let unlabeled = LiveTurnSnapshot(turnId: 1, input: "สวัสดีนะ", output: "Hello")
        let r = LiveTurnLanguageResolver.resolve(unlabeled, partnerLang: .en)
        XCTAssertEqual(r.sourceLang, .th)
        XCTAssertEqual(r.targetLang, .en)

        // Estonian diacritics counted as Latin letters (even alongside a single Thai word)
        let estonian = LiveTurnLanguageResolver.detectPrimaryLanguage("Töö öö õõ üü ก", partner: .et)
        XCTAssertEqual(estonian, .et)

        // Thai currency ฿ and digits ๐-๙ are NOT treated as Thai letters
        let priceOnly = LiveTurnLanguageResolver.resolveLanguages(
            input: "฿500 ๕๐๐",
            output: "ห้าร้อยบาท",
            hintSource: nil,
            hintTarget: nil,
            partner: .en,
            speaker: nil
        )
        XCTAssertEqual(priceOnly.source, .en)
        XCTAssertEqual(priceOnly.target, .th)

        // Single-sided server hint (source only, or target only)
        let srcHintOnly = LiveTurnLanguageResolver.resolveLanguages(
            input: "",
            output: "",
            hintSource: .th,
            hintTarget: nil,
            partner: .et,
            speaker: nil
        )
        XCTAssertEqual(srcHintOnly.source, .th)
        XCTAssertEqual(srcHintOnly.target, .et)

        let tgtHintOnly = LiveTurnLanguageResolver.resolveLanguages(
            input: "",
            output: "",
            hintSource: nil,
            hintTarget: .th,
            partner: .et,
            speaker: nil
        )
        XCTAssertEqual(tgtHintOnly.source, .et)
        XCTAssertEqual(tgtHintOnly.target, .th)

        // Defensive normalization if partner == .th is passed directly
        let normPartner = LiveTurnLanguageResolver.resolveLanguages(
            input: "Hello",
            output: "สวัสดี",
            hintSource: nil,
            hintTarget: nil,
            partner: .th,
            speaker: nil
        )
        XCTAssertEqual(normPartner.source, .en)
        XCTAssertEqual(normPartner.target, .th)
    }

    func testDevSettingsStepperBoundsAreCongruentWithContractDefaults() {
        let d = ClientDevConfig()
        XCTAssertTrue(DevSettingCatalog.speechGateIdleRmsRange.contains(d.speechGateIdleRmsMin))
        XCTAssertTrue(DevSettingCatalog.echoDecayMaxRange.contains(d.echoDecayMaxMs))

        let idleSteps = (d.speechGateIdleRmsMin - DevSettingCatalog.speechGateIdleRmsRange.lowerBound) / DevSettingCatalog.speechGateIdleRmsStep
        XCTAssertEqual(idleSteps.rounded(), idleSteps, accuracy: 1e-6)
        let maxSteps = (d.echoDecayMaxMs - DevSettingCatalog.echoDecayMaxRange.lowerBound) / DevSettingCatalog.echoDecayMaxStep
        XCTAssertEqual(maxSteps.rounded(), maxSteps, accuracy: 1e-6)

        XCTAssertEqual(ServerDevConfig.defaultMaxEndpointDelayMs, 1700)
        XCTAssertFalse(ServerDevConfig.defaultEmitTurnTelemetry)
        XCTAssertTrue(ServerDevConfig.supportedSonioxRegions.contains("eu"))
        XCTAssertTrue(ServerDevConfig.supportedSonioxRegions.contains("global"))
        XCTAssertFalse(ServerDevConfig.supportedSonioxRegions.contains("us"))
        XCTAssertFalse(ServerDevConfig.supportedSonioxRegions.contains("jp"))
    }

    func testQRScannerServerHostExtractionAndHostMismatchCopy() {
        XCTAssertEqual(
            QRScannerSheet.extractServerHost(from: "https://khuu.sml.ee/?mode=walkie&room=AB12CD"),
            "khuu.sml.ee"
        )
        XCTAssertNil(QRScannerSheet.extractServerHost(from: "khuu://walkie?room=AB12CD"))
        XCTAssertNil(QRScannerSheet.extractServerHost(from: "AB12CD"))
        let warning = WalkieCopy.make(locale: .en).crossServerQrWarning("other.example")
        XCTAssertTrue(warning.contains("other.example"))
    }

    @MainActor
    func testFaceToFacePaneStateStoreIsolatesPerLanguageStateAcrossSwap() {
        let store = FaceToFacePaneStateStore()
        var en = store[.en]
        en.showComposer = true
        en.editingTurnId = "turn-1"
        en.editDraft = "hello"
        store[.en] = en

        var th = store[.th]
        th.showProfileCard = true
        store[.th] = th

        // Reordering panes on swap only re-identifies views; per-language state must survive.
        XCTAssertTrue(store[.en].showComposer)
        XCTAssertEqual(store[.en].editingTurnId, "turn-1")
        XCTAssertEqual(store[.en].editDraft, "hello")
        XCTAssertFalse(store[.en].showProfileCard)
        XCTAssertTrue(store[.th].showProfileCard)
        XCTAssertNil(store[.th].editingTurnId)

        var editing = store[.en]
        editing.cancelFix()
        store[.en] = editing
        XCTAssertNil(store[.en].editingTurnId)
        XCTAssertEqual(store[.en].editDraft, "")
        XCTAssertTrue(store[.en].showComposer)

        store.reset()
        XCTAssertFalse(store[.en].showComposer)
        XCTAssertFalse(store[.th].showProfileCard)
    }

    @MainActor
    func testAudioMeterStoreLeafThresholdingAndVoiceReset() {
        let meter = AudioMeterStore()
        meter.update(level: 0.25)
        XCTAssertEqual(meter.audioLevel, 0.25, accuracy: 0.0001)
        meter.update(level: 0.26)
        XCTAssertEqual(meter.audioLevel, 0.25, accuracy: 0.0001)
        meter.update(level: 0.3)
        XCTAssertEqual(meter.audioLevel, 0.3, accuracy: 0.0001)
        meter.updateVoiceDetected(true)
        XCTAssertTrue(meter.isVoiceDetected)
        meter.reset()
        XCTAssertEqual(meter.audioLevel, 0)
        XCTAssertFalse(meter.isVoiceDetected)
    }
}
