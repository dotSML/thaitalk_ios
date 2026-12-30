import AVFoundation
import Foundation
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
                XCTAssertFalse(copy.liveSettings.keepScreenAwakeLabel.isEmpty)
                XCTAssertFalse(copy.liveSettings.voiceAppleOfflineLabel.isEmpty)
                XCTAssertFalse(copy.liveSettings.voiceGeminiLiveTranslateLabel.isEmpty)
                XCTAssertFalse(copy.appearanceSystem.isEmpty)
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
    func testReconnectingBannerShowsOnlyForActualReconnectNotBriefStalls() {
        let nonReconnectingStates: [LiveStreamState] = [
            .idle, .connecting, .listening, .speaking, .translating, .muted,
        ]
        for state in nonReconnectingStates {
            for stalled in [false, true] {
                XCTAssertFalse(
                    FaceToFaceScreen.shouldShowReconnectingBanner(liveState: state, isStreamStalled: stalled),
                    "FaceToFaceScreen should not show Reconnecting banner for \(state) (stalled: \(stalled))"
                )
                XCTAssertFalse(
                    GatheringScreen.shouldShowReconnectingBanner(liveState: state, isStreamStalled: stalled),
                    "GatheringScreen should not show Reconnecting banner for \(state) (stalled: \(stalled))"
                )
            }
        }
        for stalled in [false, true] {
            XCTAssertTrue(
                FaceToFaceScreen.shouldShowReconnectingBanner(liveState: .reconnecting, isStreamStalled: stalled),
                "FaceToFaceScreen must show Reconnecting banner when liveState == .reconnecting (stalled: \(stalled))"
            )
            XCTAssertTrue(
                GatheringScreen.shouldShowReconnectingBanner(liveState: .reconnecting, isStreamStalled: stalled),
                "GatheringScreen must show Reconnecting banner when liveState == .reconnecting (stalled: \(stalled))"
            )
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

        // Changing placement enforces the destination cap and evicts its oldest transient toast
        let moveCenter = ToastCenter()
        moveCenter.hapticsEnabled = false
        moveCenter.show(.init(id: "top1", message: "Top 1", tone: .info, placement: .top))
        moveCenter.show(.init(id: "top2", message: "Top 2", tone: .info, placement: .top))
        moveCenter.show(.init(id: "top3", message: "Top 3", tone: .info, placement: .top))
        moveCenter.show(.init(id: "bot1", message: "Bot 1", tone: .info, placement: .bottom))
        moveCenter.show(.init(id: "bot2", message: "Bot 2", tone: .info, placement: .bottom))
        moveCenter.show(.init(id: "bot3", message: "Bot 3", tone: .info, placement: .bottom))
        moveCenter.show(.init(id: "top3", message: "Top 3 moved", tone: .success, placement: .bottom))

        XCTAssertEqual(moveCenter.items.filter { $0.placement == .top }.map(\.id), ["top1", "top2"])
        XCTAssertEqual(moveCenter.items.filter { $0.placement == .bottom }.map(\.id), ["top3", "bot2", "bot3"])
        XCTAssertEqual(moveCenter.items.first(where: { $0.id == "top3" })?.message, "Top 3 moved")
        XCTAssertFalse(moveCenter.items.contains(where: { $0.id == "bot1" }))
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

    func testDevSettingCatalogModifiedCountCoversAll32SettingsAndFloatEpsilon() {
        var client = ClientDevConfig()
        var server = ServerDevConfig()
        XCTAssertEqual(DevSettingCatalog.modifiedCount(client: client, server: server), 0)

        // Tiny floating-point drift within 1e-6 epsilon must NOT count as modified
        client.speechGateIdleRmsMin += 1e-7
        client.outputBusGain -= 1e-7
        XCTAssertEqual(DevSettingCatalog.modifiedCount(client: client, server: server), 0)

        // Flip all 33 client settings + all 9 server settings = 42 total
        client.echoCancellation = false
        client.voiceProcessingAGC = true
        client.vpioAdvancedDucking = true
        client.tabletopSessionMode = "voiceChat"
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
        client.openStreamDuringAecPlayback = false
        client.conversationalHoldMs = 0
        client.comfortFloorGain = 0.0
        client.idleSilencePauseMs = 8_000
        client.duplexMode = "half-duplex"
        client.echoDecayMinMs = 500
        client.echoDecayMaxMs = 1000
        client.echoPostPlaybackGateMs = 650
        client.uncertainConfidenceThreshold = 0.8
        client.outputBusGain = 1.10
        client.playbackHighPassCutoffHz = 0
        client.playbackPeakLimiterEnabled = false
        client.ttsOnsetRampMs = 150
        client.vpioColdStartOnsetRampMs = 20
        client.bargeInFadeOutMs = 40
        client.playbackFirstBurstCushionMs = 130
        client.simultaneousSpeakerDuckGain = 0.85
        client.binaryAudioEnabled = false

        server.maxEndpointDelayMs = 1500
        server.sonioxRegion = "eu"
        server.geminiThinkingLevel = "low"
        server.geminiLiveTranslateModel = "gemini-4-live-translate"
        server.emitTurnTelemetry = false
        server.echoGuardEnabled = false
        server.agentTextLookaheadMs = 80
        server.bargeInEnabled = true
        server.simultaneousMinStartChars = 28

        XCTAssertEqual(DevSettingCatalog.modifiedCount(client: client, server: server), 42)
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

        XCTAssertEqual(ServerDevConfig.defaultMaxEndpointDelayMs, 1500)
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

    // MARK: - Wave 1 Track E: Thai typography, Dynamic Type & VoiceOver accessibility

    @MainActor
    func testThaiTypographyBaseAndScaledLineMetricsGrowAcrossDynamicType() {
        XCTAssertEqual(KhuuFont.baseLineSpacing(.th, size: 20), 9, accuracy: 0.0001)
        XCTAssertEqual(KhuuFont.baseLineSpacing(.en, size: 20), 3, accuracy: 0.0001)
        XCTAssertTrue(KhuuFont.containsThai("น้ำ"))
        XCTAssertTrue(KhuuFont.containsThai("Hello ไทย"))
        XCTAssertFalse(KhuuFont.containsThai("Eesti õäöü"))

        let standard = UITraitCollection(preferredContentSizeCategory: .large)
        let xxxLarge = UITraitCollection(preferredContentSizeCategory: .extraExtraExtraLarge)
        let accessibility2 = UITraitCollection(preferredContentSizeCategory: .accessibilityLarge)
        let base: CGFloat = 22

        let standardSize = KhuuFont.scaledPointSize(base, relativeTo: .title2, compatibleWith: standard)
        let xxxSize = KhuuFont.scaledPointSize(base, relativeTo: .title2, compatibleWith: xxxLarge)
        let axSize = KhuuFont.scaledPointSize(base, relativeTo: .title2, compatibleWith: accessibility2)
        XCTAssertGreaterThanOrEqual(standardSize, base)
        XCTAssertGreaterThan(xxxSize, standardSize)
        XCTAssertGreaterThan(axSize, xxxSize)

        let standardSpacing = KhuuFont.lineSpacing(.th, size: base, relativeTo: .title2, compatibleWith: standard)
        let xxxSpacing = KhuuFont.lineSpacing(.th, size: base, relativeTo: .title2, compatibleWith: xxxLarge)
        let axSpacing = KhuuFont.lineSpacing(.th, size: base, relativeTo: .title2, compatibleWith: accessibility2)
        XCTAssertGreaterThan(standardSpacing, 0)
        XCTAssertGreaterThan(xxxSpacing, standardSpacing)
        XCTAssertGreaterThan(axSpacing, xxxSpacing)
        XCTAssertGreaterThan(
            axSpacing,
            KhuuFont.lineSpacing(.en, size: base, relativeTo: .title2, compatibleWith: accessibility2)
        )

        let standardHeight = KhuuFont.diacriticSafeLineHeight(.th, size: base, relativeTo: .title2, compatibleWith: standard)
        let axHeight = KhuuFont.diacriticSafeLineHeight(.th, size: base, relativeTo: .title2, compatibleWith: accessibility2)
        XCTAssertGreaterThanOrEqual(standardHeight, standardSize + standardSpacing)
        XCTAssertGreaterThanOrEqual(axHeight, axSize + axSpacing)
        XCTAssertGreaterThan(axHeight, standardHeight * 1.25)
        XCTAssertGreaterThan(
            KhuuFont.diacriticSafeLineHeight(.th, size: base, relativeTo: .title2, compatibleWith: accessibility2),
            KhuuFont.diacriticSafeLineHeight(.en, size: base, relativeTo: .title2, compatibleWith: accessibility2)
        )
    }

    func testAudioBarsReduceMotionAndClampingHelpers() {
        XCTAssertEqual(AudioBarsView.clampedLevel(0.42), 0.42, accuracy: 0.0001)
        XCTAssertEqual(AudioBarsView.clampedLevel(-0.2), 0, accuracy: 0.0001)
        XCTAssertEqual(AudioBarsView.clampedLevel(1.4), 1, accuracy: 0.0001)
        XCTAssertEqual(AudioBarsView.clampedLevel(.nan), 0, accuracy: 0.0001)
        XCTAssertEqual(AudioBarsView.clampedLevel(.infinity), 0, accuracy: 0.0001)

        XCTAssertTrue(AudioBarsView.shouldAnimate(active: true, voiceDetected: true, reduceMotion: false))
        XCTAssertFalse(AudioBarsView.shouldAnimate(active: true, voiceDetected: true, reduceMotion: true))
        XCTAssertFalse(AudioBarsView.shouldAnimate(active: false, voiceDetected: true, reduceMotion: false))
        XCTAssertFalse(AudioBarsView.shouldAnimate(active: true, voiceDetected: false, reduceMotion: false))
    }

    func testPaneAndSpineAccessibilityCopyCoversAllLanguages() {
        for lang in LanguageCode.allCases {
            for partner in PartnerLanguage.allCases {
                let copy = PaneCopy.make(pane: lang, partner: partner)
                let paneStrings = [
                    copy.a11yReplayHint, copy.a11yReplaySlowHint, copy.a11ySwapSidesHint,
                    copy.a11yInterruptHint, copy.a11yCommitLiveHint,
                    copy.a11yOpenKeyboardHint, copy.a11yCloseKeyboardHint,
                    copy.a11yOpenProfileHint, copy.a11yOpenSettingsHint, copy.a11yFixHint,
                    copy.a11yCheckMeaningHint, copy.a11yMoreActionsHint,
                    copy.a11yPauseMicLabel, copy.a11yResumeMicLabel,
                    copy.a11yPauseMicHint, copy.a11yResumeMicHint,
                    copy.a11yCancelLiveHint, copy.a11yManualMicHint,
                    copy.a11yGatheringLiveHint, copy.a11ySwitchToPttHint,
                    copy.a11yValueActive, copy.a11yValueInactive,
                    copy.a11yValueMuted, copy.a11yValueUnmuted,
                    copy.a11yValueRecording, copy.a11yValueReady, copy.a11yValuePlaying,
                ]
                for value in paneStrings {
                    XCTAssertFalse(value.isEmpty, "Empty pane accessibility copy for \(lang)/\(partner)")
                }
                XCTAssertFalse(copy.turnPosition(3, 12).isEmpty)
                XCTAssertTrue(copy.turnPosition(3, 12).contains("3"))
                XCTAssertTrue(copy.turnPosition(3, 12).contains("12"))

                let gathering = copy.gathering
                let gatheringStrings = [
                    gathering.voiceProfileSection,
                    gathering.voiceStatusLabel,
                    gathering.geminiVoiceLabel,
                    gathering.sonioxVoiceLabel,
                    gathering.directionSuffix,
                ]
                for value in gatheringStrings {
                    XCTAssertFalse(value.isEmpty, "Empty Gathering copy for \(lang)/\(partner)")
                }
                for status in [
                    GatheringSpeakerVoiceStatus.preset,
                    .cloning,
                    .cloned,
                    .failed,
                ] {
                    XCTAssertFalse(gathering.localizedVoiceStatus(status).isEmpty)
                }
            }

            let spine = SpineCopy.make(
                mainLang: lang,
                tone: .couple,
                engineSummary: "Gemini",
                isAutoLiveActive: false,
                isLiveMuted: false,
                voiceEnabled: true
            )
            let spineStrings = [
                spine.a11yAutoLiveHint, spine.a11yMuteHint, spine.a11yWalkieHint,
                spine.a11yGatheringHint, spine.a11yMoreHint,
                spine.a11yValueActive, spine.a11yValueInactive,
                spine.a11yValueMuted, spine.a11yValueUnmuted,
                spine.a11yValuePaired, spine.a11yValueUnpaired,
                spine.keepScreenAwakeLabel,
            ]
            for value in spineStrings {
                XCTAssertFalse(value.isEmpty, "Empty spine accessibility copy for \(lang)")
            }
        }
        XCTAssertFalse(KhuuAccessibilityCopy.dismiss.isEmpty)
        XCTAssertEqual(
            KhuuCopyLookup.value(
                "pane.a11y.__missing_test_key__",
                fallback: "Fallback",
                table: "Pane",
                locale: Locale(identifier: "en")
            ),
            "Fallback"
        )
    }

    func testKhuuAccessibilityHelpersClampHistoryAndRoutePlayback() {
        XCTAssertEqual(KhuuAccessibility.clampedSelectedIndexFromEnd(-2, turnCount: 5), 0)
        XCTAssertEqual(KhuuAccessibility.clampedSelectedIndexFromEnd(99, turnCount: 5), 4)
        XCTAssertEqual(KhuuAccessibility.clampedSelectedIndexFromEnd(3, turnCount: 0), 0)
        XCTAssertEqual(KhuuAccessibility.selectedIndexFromEnd(afterMoving: 1, from: 3, turnCount: 5), 4)
        XCTAssertEqual(KhuuAccessibility.selectedIndexFromEnd(afterMoving: -10, from: 3, turnCount: 5), 0)
        XCTAssertTrue(KhuuAccessibility.canMoveToPreviousTurn(selectedIndexFromEnd: 0, turnCount: 3))
        XCTAssertFalse(KhuuAccessibility.canMoveToPreviousTurn(selectedIndexFromEnd: 2, turnCount: 3))
        XCTAssertTrue(KhuuAccessibility.canMoveToNextTurn(selectedIndexFromEnd: 2, turnCount: 3))
        XCTAssertFalse(KhuuAccessibility.canMoveToNextTurn(selectedIndexFromEnd: 0, turnCount: 3))
        XCTAssertFalse(KhuuAccessibility.canMoveToNextTurn(selectedIndexFromEnd: 1, turnCount: 1))

        XCTAssertTrue(
            KhuuAccessibility.isActivePlaybackInPane(
                isPlayingLiveAudio: true,
                activePlaybackTargetLang: .en,
                paneLang: .en
            )
        )
        XCTAssertFalse(
            KhuuAccessibility.isActivePlaybackInPane(
                isPlayingLiveAudio: true,
                activePlaybackTargetLang: .th,
                paneLang: .en
            )
        )
        XCTAssertTrue(
            KhuuAccessibility.isActivePlaybackInPane(
                isPlayingLiveAudio: true,
                activePlaybackTargetLang: nil,
                paneLang: .th
            )
        )
        XCTAssertFalse(
            KhuuAccessibility.isActivePlaybackInPane(
                isPlayingLiveAudio: false,
                activePlaybackTargetLang: .en,
                paneLang: .en
            )
        )

        XCTAssertTrue(KhuuAccessibility.canShowMuteToggle(isAutoLiveActive: true, liveState: .listening))
        XCTAssertFalse(KhuuAccessibility.canShowMuteToggle(isAutoLiveActive: true, liveState: .connecting))
        XCTAssertFalse(KhuuAccessibility.canShowMuteToggle(isAutoLiveActive: false, liveState: .listening))
        XCTAssertTrue(
            KhuuAccessibility.canCommitLiveTurn(
                isAutoLiveActive: true,
                isMicMuted: false,
                liveState: .speaking
            )
        )
        XCTAssertFalse(
            KhuuAccessibility.canCommitLiveTurn(
                isAutoLiveActive: true,
                isMicMuted: true,
                liveState: .speaking
            )
        )
        XCTAssertFalse(
            KhuuAccessibility.canCommitLiveTurn(
                isAutoLiveActive: true,
                isMicMuted: false,
                liveState: .idle
            )
        )
    }

    func testOnlyActivePlaybackPaneShowsSpeakingStatusWhenTwoTurnsAreActive() {
        let thPreview = LiveTurnSnapshot(
            turnId: 1,
            input: "Hello",
            output: "สวัสดี",
            sourceLang: .en,
            targetLang: .th
        )
        let enPreview = LiveTurnSnapshot(
            turnId: 2,
            input: "สวัสดี",
            output: "Hello",
            sourceLang: .th,
            targetLang: .en
        )

        // Thai is actively speaking: only the Thai pane may show "Speaking…".
        XCTAssertTrue(
            PartnerStatusActionsView.showsSpeakingTranslation(
                isPlayingLiveAudio: true,
                livePreviewTargetLang: thPreview.targetLang,
                activePlaybackTargetLang: .th,
                paneLang: .th
            )
        )
        XCTAssertFalse(
            PartnerStatusActionsView.showsSpeakingTranslation(
                isPlayingLiveAudio: true,
                livePreviewTargetLang: enPreview.targetLang,
                activePlaybackTargetLang: .th,
                paneLang: .en
            )
        )
        // Legacy/unknown active target still requires the pane's own preview target.
        XCTAssertTrue(
            PartnerStatusActionsView.showsSpeakingTranslation(
                isPlayingLiveAudio: true,
                livePreviewTargetLang: enPreview.targetLang,
                activePlaybackTargetLang: nil,
                paneLang: .en
            )
        )
        XCTAssertFalse(
            PartnerStatusActionsView.showsSpeakingTranslation(
                isPlayingLiveAudio: false,
                livePreviewTargetLang: enPreview.targetLang,
                activePlaybackTargetLang: .en,
                paneLang: .en
            )
        )
        XCTAssertFalse(
            PartnerStatusActionsView.showsSpeakingTranslation(
                isPlayingLiveAudio: true,
                livePreviewTargetLang: enPreview.targetLang,
                activePlaybackTargetLang: nil,
                paneLang: .th
            )
        )

        // Pane border green state follows the same single-active-pane rule.
        XCTAssertTrue(
            PartnerPaneView.isReceivingOrSpeaking(
                livePreview: thPreview,
                paneLang: .th,
                isPlayingLiveAudio: true,
                activePlaybackTargetLang: .th
            )
        )
        XCTAssertFalse(
            PartnerPaneView.isReceivingOrSpeaking(
                livePreview: enPreview,
                paneLang: .en,
                isPlayingLiveAudio: true,
                activePlaybackTargetLang: .th
            )
        )
        XCTAssertFalse(
            PartnerPaneView.isReceivingOrSpeaking(
                livePreview: nil,
                paneLang: .en,
                isPlayingLiveAudio: true,
                activePlaybackTargetLang: .th
            )
        )
    }

    func testTurnAccessibilityLabelsUseTargetLanguageAndPositionComponents() {
        let thTurn = turn(source: .en, target: .th, original: "Hello", translated: "สวัสดี")
        let thListen = KhuuAccessibility.replayLabel(for: thTurn, partnerLanguage: .en)
        XCTAssertEqual(thListen, PaneCopy.make(pane: .th, partner: .en).listenAria)
        XCTAssertNotEqual(thListen, PaneCopy.make(pane: .en, partner: .en).listenAria)

        let copy = PaneCopy.make(pane: .en, partner: .en)
        let slow = KhuuAccessibility.slowReplayLabel(copy: copy, targetLang: .th)
        XCTAssertTrue(slow.contains(copy.slowAria))
        XCTAssertTrue(slow.contains(LanguageCode.th.fullLabel))

        XCTAssertNil(PartnerStatusActionsView.positionComponents(turnCount: 0, selectedIndexFromEnd: 0)?.current)
        let current = PartnerStatusActionsView.positionComponents(turnCount: 5, selectedIndexFromEnd: 2)
        XCTAssertEqual(current?.current ?? -1, 3)
        XCTAssertEqual(current?.total ?? -1, 5)
        XCTAssertEqual(PartnerStatusActionsView.positionLabel(turnCount: 5, selectedIndexFromEnd: 2), "3/5")
    }

    func testSprint25DevDefaultsAreNotShadowedByLegacyValues() throws {
        let client = ClientDevConfig()
        XCTAssertEqual(client.speechGateIdleRmsMin, 0.0010, accuracy: 1e-9)
        XCTAssertEqual(client.speechGatePlaybackRmsMin, 0.0030, accuracy: 1e-9)
        XCTAssertEqual(client.idleSilencePauseMs, 30_000, accuracy: 0.001)
        XCTAssertEqual(client.outputBusGain, 0.88, accuracy: 0.001)
        XCTAssertEqual(client.playbackHighPassCutoffHz, 160, accuracy: 0.001)
        XCTAssertTrue(client.playbackPeakLimiterEnabled)
        XCTAssertEqual(client.ttsOnsetRampMs, 20, accuracy: 0.001)
        XCTAssertEqual(client.vpioColdStartOnsetRampMs, 200, accuracy: 0.001)
        XCTAssertTrue(client.openStreamDuringAecPlayback)
        XCTAssertEqual(client.conversationalHoldMs, 13_500, accuracy: 0.001)
        XCTAssertEqual(client.comfortFloorGain, 0.10, accuracy: 0.001)
        XCTAssertEqual(ServerDevConfig.defaultMaxEndpointDelayMs, 1500)
        XCTAssertEqual(ServerDevConfig.defaultAgentTextLookaheadMs, 700)

        let decoded = try JSONDecoder().decode(ClientDevConfig.self, from: Data("{}".utf8))
        XCTAssertEqual(decoded.speechGateIdleRmsMin, 0.0010, accuracy: 1e-9)
        XCTAssertEqual(decoded.speechGatePlaybackRmsMin, 0.0030, accuracy: 1e-9)
        XCTAssertEqual(decoded.idleSilencePauseMs, 30_000, accuracy: 0.001)
        XCTAssertEqual(decoded.outputBusGain, 0.88, accuracy: 0.001)
        XCTAssertEqual(decoded.playbackHighPassCutoffHz, 160, accuracy: 0.001)
        XCTAssertTrue(decoded.playbackPeakLimiterEnabled)
        XCTAssertEqual(decoded.ttsOnsetRampMs, 20, accuracy: 0.001)
        XCTAssertEqual(decoded.vpioColdStartOnsetRampMs, 200, accuracy: 0.001)
        XCTAssertTrue(decoded.openStreamDuringAecPlayback)
        XCTAssertEqual(decoded.conversationalHoldMs, 13_500, accuracy: 0.001)
        XCTAssertEqual(decoded.comfortFloorGain, 0.10, accuracy: 0.001)
    }

    @MainActor
    func testNetworkMonitorOfflineTransitionFiresOnBecameOffline() {
        let monitor = NetworkMonitor()
        var onlineCount = 0
        var offlineCount = 0
        monitor.onBecameOnline = { onlineCount += 1 }
        monitor.onBecameOffline = { offlineCount += 1 }

        monitor.applyPathSnapshotForTesting(satisfied: true, kind: .wifi, primaryInterfaceName: "en0")
        monitor.applyPathSnapshotForTesting(satisfied: false, kind: .offline, primaryInterfaceName: "")
        monitor.applyPathSnapshotForTesting(satisfied: false, kind: .offline, primaryInterfaceName: "")

        XCTAssertEqual(offlineCount, 1)
        XCTAssertEqual(onlineCount, 0)

        monitor.applyPathSnapshotForTesting(satisfied: true, kind: .cellular, primaryInterfaceName: "pdp_ip0")
        XCTAssertEqual(onlineCount, 1)
    }

    @MainActor
    func testNetworkMonitorInitialPathAppliesImmediatelyWithoutDebounce() {
        let monitor = NetworkMonitor()
        XCTAssertFalse(monitor.hasReceivedInitialPath)
        monitor.ingestPathSnapshotForTesting(satisfied: true, kind: .wifi, primaryInterfaceName: "en0")
        XCTAssertTrue(monitor.hasReceivedInitialPath)
        XCTAssertTrue(monitor.isConnected)
        XCTAssertEqual(monitor.interfaceKind, .wifi)
        XCTAssertEqual(monitor.primaryInterfaceName, "en0")
    }

    func testTabletopVoiceIsolationWarningPredicateAndDismissalCopy() {
        XCTAssertTrue(
            SessionConnectionStore.shouldShowVoiceIsolationWarning(
                liveMode: "auto",
                profile: .tabletopSpeakerphone,
                microphoneMode: .voiceIsolation
            )
        )
        XCTAssertTrue(
            SessionConnectionStore.shouldShowVoiceIsolationWarning(
                liveMode: "auto",
                profile: .carAudio,
                microphoneMode: .voiceIsolation
            )
        )
        XCTAssertFalse(
            SessionConnectionStore.shouldShowVoiceIsolationWarning(
                liveMode: "manual",
                profile: .tabletopSpeakerphone,
                microphoneMode: .voiceIsolation
            )
        )
        XCTAssertFalse(
            SessionConnectionStore.shouldShowVoiceIsolationWarning(
                liveMode: "auto",
                profile: .tabletopSpeakerphone,
                microphoneMode: .standard
            )
        )
        XCTAssertFalse(
            SessionConnectionStore.shouldShowVoiceIsolationWarning(
                liveMode: "auto",
                profile: .tabletopSpeakerphone,
                microphoneMode: .voiceIsolation,
                dismissed: true
            )
        )
        XCTAssertTrue(SessionConnectionStore.tabletopVoiceIsolationWarningMessage.contains("Control Center"))
        XCTAssertTrue(SessionConnectionStore.tabletopVoiceIsolationWarningMessage.contains("Wide Spectrum"))
        XCTAssertTrue(SessionConnectionStore.tabletopVoiceIsolationWarningMessage.contains("Standard"))
    }

    // MARK: - Sprint 26 Track 1: UI honesty, Saved Voices & Start Live unification

    func testSprint26ModelPresetAndVoiceHonestyCopyCoversAllLanguages() {
        let en = PaneCopy.make(pane: .en, partner: .en)
        let enFastSubtitle = en.liveSettings.presetSubtitles[.fast] ?? ""
        XCTAssertTrue(enFastSubtitle.contains("polish"), enFastSubtitle)
        XCTAssertTrue(enFastSubtitle.contains("particles"), enFastSubtitle)
        XCTAssertTrue(enFastSubtitle.contains("tone"), enFastSubtitle)
        XCTAssertTrue(enFastSubtitle.contains("memory"), enFastSubtitle)
        let enProSubtitle = en.liveSettings.presetSubtitles[.pro] ?? ""
        XCTAssertTrue(enProSubtitle.localizedCaseInsensitiveContains("recommended"), enProSubtitle)
        XCTAssertTrue(enProSubtitle.localizedCaseInsensitiveContains("guardrail"), enProSubtitle)
        let enFastHint = en.liveSettings.modelHints[.sonioxStsV6] ?? ""
        XCTAssertTrue(enFastHint.contains("polish"), enFastHint)
        XCTAssertTrue(enFastHint.contains("particles"), enFastHint)
        XCTAssertTrue(enFastHint.contains("tone"), enFastHint)
        XCTAssertTrue(enFastHint.contains("memory"), enFastHint)
        XCTAssertTrue((en.liveSettings.modelHints[.sonioxGeminiPolish] ?? "").localizedCaseInsensitiveContains("recommended"))
        XCTAssertTrue(en.liveSettings.simultaneousSonioxOnlyNotice.contains("Direct"))
        XCTAssertEqual(en.liveSettings.voiceBuiltInNoMatchNotice, "Built-in voice model — voice matching and cloning do not apply.")
        XCTAssertEqual(en.liveSettings.voiceAutoMatchGeminiHint, "Soniox preset matching only applies to Soniox voices")
        XCTAssertTrue(en.liveSettings.voiceCloningSonioxTtsNotice.contains("Soniox TTS"))
        XCTAssertTrue(en.liveSettings.voiceModeCloningAndMatchHint.contains("preset matching"))
        XCTAssertTrue(en.liveSettings.keepScreenAwakeLabel.contains("Idle"))
        XCTAssertTrue(en.liveSettings.keepScreenAwakeHint.contains("idle"))
        XCTAssertTrue(en.liveSettings.iosSectionFooter.contains("controls both"))
        XCTAssertEqual(en.gathering.distinctVoice, "Preset voice")
        XCTAssertEqual(en.gathering.voiceFailed, "Voice failed")
        XCTAssertTrue(en.gathering.emptyHintNoVoiceMatch.contains("default voices"))
        XCTAssertTrue(en.gathering.emptyHintTextOnly.contains("text"))

        for lang in LanguageCode.allCases {
            for partner in PartnerLanguage.allCases {
                let copy = PaneCopy.make(pane: lang, partner: partner)
                XCTAssertFalse(copy.liveSettings.recommendedBadge.isEmpty)
                XCTAssertFalse(copy.liveSettings.keepScreenAwakeHint.isEmpty)
                XCTAssertFalse(copy.liveSettings.voiceBuiltInNoMatchNotice.isEmpty)
                XCTAssertFalse(copy.liveSettings.voiceAutoMatchGeminiHint.isEmpty)
                XCTAssertFalse(copy.liveSettings.voiceCloningSonioxTtsNotice.isEmpty)
                XCTAssertFalse(copy.liveSettings.voiceModeCloningAndMatchHint.isEmpty)
                XCTAssertFalse(copy.toneAndMemoryUnsupportedNotice.isEmpty)
                XCTAssertFalse(copy.gathering.voiceFailed.isEmpty)
                XCTAssertFalse(copy.gathering.emptyHintNoVoiceMatch.isEmpty)
                XCTAssertFalse(copy.gathering.emptyHintTextOnly.isEmpty)

                let sv = copy.savedVoices
                let svStrings = [
                    sv.title, sv.savedBadge, sv.savedOffBadge,
                    sv.partnerSubtitleOn, sv.partnerSubtitleOff,
                    sv.partnerSubtitleCloningOff, sv.partnerSubtitleNotEnrolledAuto,
                    sv.partnerSubtitleNotEnrolledDefault, sv.thSubtitleOn,
                    sv.thSubtitleOff, sv.thSubtitleCloningOff, sv.thSubtitleNotEnrolled,
                    sv.previewAction, sv.rerecordAction, sv.deleteAction,
                    sv.recordSampleAction, sv.footerAutoLiveReplay,
                    sv.footerGatheringIgnored, sv.cloningOffNotice,
                    sv.cloningUnavailableNotice, sv.stopLiveToRecordNotice,
                    sv.readyToSave, sv.keepSpeaking, sv.stopAndSave, sv.cancelAction,
                    sv.cloningVoiceStatus, sv.readingPromptPartnerEn,
                    sv.readingPromptPartnerEt, sv.readingPromptThaiMale,
                    sv.readingPromptThaiFemale, sv.deleteDialogTitle,
                    sv.deleteDialogMessagePartner, sv.deleteDialogMessageTh,
                    sv.deleteDialogConfirm,
                ]
                for value in svStrings {
                    XCTAssertFalse(value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, "Missing Saved Voices copy for \(lang)/\(partner)")
                }
                XCTAssertTrue(sv.partnerSlotTitle("Alex").contains("Alex"))
                XCTAssertTrue(sv.thSlotTitleEn("Mali").contains("Mali"))
                XCTAssertTrue(sv.thSlotTitleEt("Mali").contains("Mali"))
                XCTAssertTrue(sv.recordSampleAria("Alex").contains("Alex"))
                XCTAssertTrue(sv.useSavedVoiceAria("Alex").contains("Alex"))
            }
        }
    }

    func testSprint26SavedVoicesPresentationHonestyAndLockRules() {
        let en = PaneCopy.make(pane: .en, partner: .en)
        let badgeText = { (hasSavedVoice: Bool, cloningEnabled: Bool, slotEnabled: Bool) in
            SavedVoicesPresentation.badgeText(
                hasSavedVoice: hasSavedVoice,
                cloningEnabled: cloningEnabled,
                slotEnabled: slotEnabled,
                copy: en
            )
        }
        let subtitle = { (
            slot: SavedVoiceSlot,
            hasSavedVoice: Bool,
            cloningEnabled: Bool,
            slotEnabled: Bool,
            voiceAutoMatchEnabled: Bool
        ) in
            SavedVoicesPresentation.subtitle(
                slot: slot,
                hasSavedVoice: hasSavedVoice,
                cloningEnabled: cloningEnabled,
                slotEnabled: slotEnabled,
                voiceAutoMatchEnabled: voiceAutoMatchEnabled,
                copy: en
            )
        }

        XCTAssertTrue(
            SavedVoicesPresentation.isSlotActive(hasSavedVoice: true, cloningEnabled: true, slotEnabled: true)
        )
        XCTAssertFalse(
            SavedVoicesPresentation.isSlotActive(hasSavedVoice: true, cloningEnabled: true, slotEnabled: false)
        )
        XCTAssertFalse(
            SavedVoicesPresentation.isSlotActive(hasSavedVoice: true, cloningEnabled: false, slotEnabled: true)
        )

        XCTAssertEqual(badgeText(true, true, true), "Saved")
        XCTAssertEqual(badgeText(true, true, false), "Saved · Off")
        XCTAssertEqual(badgeText(true, false, true), "Saved · Off")

        XCTAssertEqual(
            subtitle(.partner, true, true, true, true),
            "Uses your voice from turn #1"
        )
        XCTAssertEqual(
            subtitle(.partner, true, true, false, true),
            "Saved voice is off — turns use the default or matched voice instead."
        )
        XCTAssertEqual(
            subtitle(.partner, true, false, true, true),
            "Saved voice is off while Voice cloning is turned off."
        )
        XCTAssertEqual(
            subtitle(.partner, false, true, true, false),
            "Not enrolled — uses default voices"
        )
        XCTAssertEqual(
            subtitle(.partner, false, true, true, true),
            "Not enrolled — uses auto-match after ~5s"
        )
        XCTAssertTrue(
            subtitle(.th, true, true, false, false).contains("off")
        )

        XCTAssertTrue(SavedVoicesPresentation.isSlotToggleDisabled(isLiveLocked: true, cloningEnabled: true))
        XCTAssertTrue(SavedVoicesPresentation.isSlotToggleDisabled(isLiveLocked: false, cloningEnabled: false))
        XCTAssertFalse(SavedVoicesPresentation.isSlotToggleDisabled(isLiveLocked: false, cloningEnabled: true))
        XCTAssertTrue(SavedVoicesPresentation.isDeleteDisabled(isLiveLocked: true, recorderBusy: false))
        XCTAssertFalse(SavedVoicesPresentation.isDeleteDisabled(isLiveLocked: false, recorderBusy: false))
        XCTAssertTrue(SavedVoicesPresentation.isRerecordDisabled(isLiveLocked: true, recorderBusy: false))
        XCTAssertFalse(SavedVoicesPresentation.isRerecordDisabled(isLiveLocked: false, recorderBusy: false))
    }

    func testSprint26GatheringForcedModelBannerAndSurfaceGatingHelpers() {
        XCTAssertEqual(LivePresetId.allCases.first, .pro)
        XCTAssertTrue(LivePresetId.pro.isRecommended)
        XCTAssertFalse(LiveModelId.sonioxStsV6.supportsToneAndMemory)
        XCTAssertFalse(LiveModelId.sonioxDirect.supportsToneAndMemory)
        XCTAssertTrue(LiveModelId.sonioxGeminiPolish.supportsToneAndMemory)

        var settings = UserSettings()
        settings.liveModel = .geminiLiveTranslate
        settings.gatheringMode = true
        let effective = settings.effectiveLiveModel(capabilities: nil)
        XCTAssertEqual(effective, .sonioxGeminiPolish)
        let notice = PaneCopy.make(pane: .en, partner: .en).liveSettings.gatheringTranslatorNotice(effective.shortLabel)
        XCTAssertTrue(notice.contains("Polish"), notice)
        XCTAssertFalse(notice.contains("Helium"), notice)
        XCTAssertTrue(settings.engineSummary(capabilities: nil).contains("Polish"))

        XCTAssertFalse(SurfaceSyncCoordinator.shouldSyncCarPlaySurfaces(carPlayLiveActivityEnabled: false))
        XCTAssertTrue(SurfaceSyncCoordinator.shouldSyncCarPlaySurfaces(carPlayLiveActivityEnabled: true))
    }

    @MainActor
    func testSprint26ExternalStartLivePrepExitsWalkieAndGathering() {
        let container = AppContainer()
        container.conversationVM.settings.gatheringMode = true
        container.openWalkieMode()
        XCTAssertEqual(container.screenMode, .walkie)

        container.prepareForExternalStartLive()

        XCTAssertEqual(container.screenMode, .faceToFace)
        XCTAssertFalse(container.conversationVM.settings.gatheringMode)
    }
    @MainActor
    func testHealthBannerEscalatesRepeatedAsrStallMessageButKeepsLocalizedSingleWarning() {
        let copy = PaneCopy.make(pane: .en, partner: .en)
        let regular = HealthBannerView(
            event: LiveHealthEvent(
                code: .asrStall,
                severity: "warn",
                message: "Server stalled",
                detail: "loudSpeechRunMs=7000 consecutiveStalls=1"
            ),
            copy: copy,
            onDismiss: {}
        )
        XCTAssertEqual(regular.displayMessage, copy.healthBanners["asr_stall"])

        let escalated = HealthBannerView(
            event: LiveHealthEvent(
                code: .asrStall,
                severity: "warn",
                message: "Reconnecting to recover translation.",
                detail: "loudSpeechRunMs=18200 consecutiveStalls=2"
            ),
            copy: copy,
            onDismiss: {}
        )
        XCTAssertEqual(escalated.displayMessage, "Reconnecting to recover translation.")

        let mentionOnly = HealthBannerView(
            event: LiveHealthEvent(
                code: .asrStall,
                severity: "warn",
                message: "Reconnecting live audio",
                detail: "consecutiveStalls=1"
            ),
            copy: copy,
            onDismiss: {}
        )
        XCTAssertEqual(mentionOnly.displayMessage, "Reconnecting live audio")
    }

    func testPausePacingCopyCoversFastNormalAndRelaxedAcrossLanguages() {
        let en = PaneCopy.make(pane: .en, partner: .en)
        let et = PaneCopy.make(pane: .et, partner: .en)
        let th = PaneCopy.make(pane: .th, partner: .en)

        XCTAssertEqual(en.pausePacingFast, "Fast · 0.9s")
        XCTAssertEqual(et.pausePacingFast, "Kiire · 0,9s")
        XCTAssertEqual(th.pausePacingFast, "เร็ว · 0.9วิ")

        XCTAssertEqual(en.pausePacingNormal, "Normal · 1.5s")
        XCTAssertEqual(et.pausePacingNormal, "Tavaline · 1,5s")
        XCTAssertEqual(th.pausePacingNormal, "ปกติ · 1.5วิ")

        XCTAssertEqual(en.pausePacingRelaxed, "Relaxed · 2.1s")
        XCTAssertEqual(et.pausePacingRelaxed, "Rahulik · 2,1s")
        XCTAssertEqual(th.pausePacingRelaxed, "ผ่อนคลาย · 2.1วิ")

        XCTAssertEqual(en.liveSettings.audioRoutingLabel, "Audio Routing")
        XCTAssertEqual(et.liveSettings.audioRoutingLabel, "Heli suunamine")
        XCTAssertEqual(th.liveSettings.audioRoutingLabel, "เส้นทางเสียง")

        for lang in LanguageCode.allCases {
            for partner in PartnerLanguage.allCases {
                let copy = PaneCopy.make(pane: lang, partner: partner)
                XCTAssertFalse(copy.pausePacingFast.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                XCTAssertFalse(copy.pausePacingNormal.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                XCTAssertFalse(copy.pausePacingRelaxed.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
    }

}
