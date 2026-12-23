import KhuuCore
import CarPlay
import Foundation
import os
import UIKit
import XCTest
@testable import Khuu

final class CarPlaySupportTests: XCTestCase {
    @MainActor
    func testColdCarPlayBootstrapSharesContainerAndIsGatedUnderXCTest() {
        XCTAssertTrue(KhuuAppBootstrap.isRunningUnderXCTest)
        XCTAssertNil(KhuuAppBootstrap.containerIfNeeded())

        let first = KhuuAppBootstrap.containerIfNeeded(allowingXCTest: true)
        let second = KhuuAppBootstrap.containerIfNeeded(allowingXCTest: true)
        XCTAssertNotNil(first)
        XCTAssertTrue(first === second)
    }

    func testCarAudioRouteDetectionAcrossPortConfigurations() {
        let speakerOnly = CarAudioRouteDetection.detect(
            inputs: [(.builtInMic, "iPhone Microphone")],
            outputs: [(.builtInSpeaker, "Speaker")],
            availableInputs: [(.builtInMic, "iPhone Microphone")]
        )
        XCTAssertFalse(speakerOnly.isCarRouteActive)
        XCTAssertFalse(speakerOnly.isCarAudioAvailable)
        XCTAssertNil(speakerOnly.carPortName)

        let carAvailableOnly = CarAudioRouteDetection.detect(
            inputs: [(.builtInMic, "iPhone Microphone")],
            outputs: [(.builtInSpeaker, "Speaker")],
            availableInputs: [(.builtInMic, "iPhone Microphone"), (.carAudio, "Volvo CarPlay")]
        )
        XCTAssertFalse(carAvailableOnly.isCarRouteActive)
        XCTAssertTrue(carAvailableOnly.isCarAudioAvailable)
        XCTAssertEqual(carAvailableOnly.carPortName, "Volvo CarPlay")

        let carActive = CarAudioRouteDetection.detect(
            inputs: [(.carAudio, "CarPlay Mic")],
            outputs: [(.carAudio, "CarPlay Speakers")],
            availableInputs: [(.carAudio, "CarPlay Mic")]
        )
        XCTAssertTrue(carActive.isCarRouteActive)
        XCTAssertTrue(carActive.isCarAudioAvailable)
        XCTAssertEqual(carActive.carPortName, "CarPlay Speakers")
    }

    func testAutoCarAudioSwitchTransitionsAndManualOverrideAndPreservedSavedProfile() {
        let onConnect = CarAudioAutoSwitchTransition.resolve(
            activeProfile: .tabletopSpeakerphone,
            savedPreCarProfile: nil,
            isCarConnected: true,
            autoSwitchEnabled: true,
            userOverrodeInCar: false
        )
        XCTAssertEqual(onConnect.targetProfile, .carAudio)
        XCTAssertEqual(onConnect.savedPreCarProfile, .tabletopSpeakerphone)

        let steady = CarAudioAutoSwitchTransition.resolve(
            activeProfile: .carAudio,
            savedPreCarProfile: .tabletopSpeakerphone,
            isCarConnected: true,
            autoSwitchEnabled: true,
            userOverrodeInCar: false
        )
        XCTAssertNil(steady.targetProfile)
        XCTAssertEqual(steady.savedPreCarProfile, .tabletopSpeakerphone)

        // Toggling autoSwitchEnabled OFF preserves savedPreCarProfile so toggling back ON still restores properly
        let toggledOff = CarAudioAutoSwitchTransition.resolve(
            activeProfile: .carAudio,
            savedPreCarProfile: .headsetEarbuds,
            isCarConnected: true,
            autoSwitchEnabled: false,
            userOverrodeInCar: false
        )
        XCTAssertNil(toggledOff.targetProfile)
        XCTAssertEqual(toggledOff.savedPreCarProfile, .headsetEarbuds)

        let onDisconnect = CarAudioAutoSwitchTransition.resolve(
            activeProfile: .carAudio,
            savedPreCarProfile: .tabletopSpeakerphone,
            isCarConnected: false,
            autoSwitchEnabled: true,
            userOverrodeInCar: false
        )
        XCTAssertEqual(onDisconnect.targetProfile, .tabletopSpeakerphone)
        XCTAssertNil(onDisconnect.savedPreCarProfile)

        let overridden = CarAudioAutoSwitchTransition.resolve(
            activeProfile: .headsetEarbuds,
            savedPreCarProfile: nil,
            isCarConnected: true,
            autoSwitchEnabled: true,
            userOverrodeInCar: true
        )
        XCTAssertNil(overridden.targetProfile)
    }

    func testCarPlaySurfaceSnapshotBuildsIdleStreamingAndCompletedStates() {
        var settings = UserSettings()
        settings.partnerLanguage = .en
        settings.enSpeakerName = "Sten"
        settings.thSpeakerName = "May"
        settings.defaultTone = .couple
        settings.showPhonetics = true

        let idle = CarPlaySurfaceSnapshot.build(
            liveState: .listening,
            isMicMuted: false,
            isPlayingLiveAudio: false,
            settings: settings,
            activeTurns: [],
            turns: [],
            isCarAudio: true,
            carPortName: "CarPlay"
        )
        XCTAssertFalse(idle.hasTranslationContent)
        XCTAssertEqual(idle.directionBadge, "EN ↔ ไทย")
        XCTAssertEqual(idle.statusBadge, "LISTENING")
        XCTAssertEqual(idle.toneDisplayLabel, "Couple")

        var partial = LiveTurnSnapshot(turnId: 7)
        partial.input = "Turn left at the "
        partial.provisionalInput = "next light"
        partial.output = "เลี้ยวซ้ายตรงไฟแดงหน้า"
        let streaming = CarPlaySurfaceSnapshot.build(
            liveState: .translating,
            isMicMuted: false,
            isPlayingLiveAudio: false,
            settings: settings,
            activeTurns: [partial],
            turns: [],
            isCarAudio: true,
            carPortName: "CarPlay"
        )
        XCTAssertTrue(streaming.isStreamingPartial)
        XCTAssertEqual(streaming.sourceLang, .en)
        XCTAssertEqual(streaming.targetLang, .th)
        XCTAssertEqual(streaming.originalText, "Turn left at the next light")
        XCTAssertEqual(streaming.translatedText, "เลี้ยวซ้ายตรงไฟแดงหน้า")
        XCTAssertEqual(streaming.directionBadge, "EN → ไทย")

        let turn = ConversationTurn(
            speaker: .en,
            sourceLang: .en,
            targetLang: .th,
            originalText: "Are we almost there?",
            translatedText: "ใกล้ถึงหรือยัง",
            phonetic: "klâi thǔeng rǔe yang",
            tone: .couple
        )
        let completed = CarPlaySurfaceSnapshot.build(
            liveState: .listening,
            isMicMuted: false,
            isPlayingLiveAudio: true,
            settings: settings,
            activeTurns: [],
            turns: [turn],
            isCarAudio: true,
            carPortName: "CarPlay"
        )
        XCTAssertFalse(completed.isStreamingPartial)
        XCTAssertEqual(completed.statusBadge, "SPEAKING")
        XCTAssertEqual(completed.originalText, "Are we almost there?")
        XCTAssertEqual(completed.translatedText, "ใกล้ถึงหรือยัง")
        XCTAssertEqual(completed.phoneticText, "klâi thǔeng rǔe yang")

        let muted = CarPlaySurfaceSnapshot.build(
            liveState: .muted,
            isMicMuted: true,
            isPlayingLiveAudio: false,
            settings: settings,
            activeTurns: [],
            turns: [turn],
            isCarAudio: true,
            carPortName: "CarPlay"
        )
        XCTAssertEqual(muted.statusBadge, "MUTED")
        XCTAssertEqual(muted.translatedText, "ใกล้ถึงหรือยัง")
    }

    func testLiveActivityContentStatePayloadStaysWellUnder4KBLimitEvenForWorstCaseStackedThai() throws {
        var settings = UserSettings()
        settings.showPhonetics = true
        settings.defaultTone = .polite
        // Worst-case dense stacked Thai grapheme cluster (9 UTF-8 bytes per Swift Character: ก + ื + ้)
        let denseCluster = "\u{0E01}\u{0E37}\u{0E49}"
        XCTAssertEqual(denseCluster.count, 1)
        XCTAssertEqual(denseCluster.utf8.count, 9)

        let turn = ConversationTurn(
            speaker: .th,
            sourceLang: .th,
            targetLang: .en,
            originalText: String(repeating: denseCluster, count: 200),
            translatedText: String(repeating: denseCluster, count: 250),
            phonetic: String(repeating: denseCluster, count: 200),
            tone: .polite
        )

        let snapshot = CarPlaySurfaceSnapshot.build(
            liveState: .listening,
            isMicMuted: false,
            isPlayingLiveAudio: false,
            settings: settings,
            activeTurns: [],
            turns: [turn],
            isCarAudio: true,
            carPortName: "CarPlay"
        )
        let contentState = LiveActivityController.makeContentState(from: snapshot)
        let encoded = try JSONEncoder().encode(contentState)

        // ActivityKit hard ceiling is 4,096 bytes; UTF-8 byte-capped Khuu payloads must stay safely under 3,600 bytes.
        XCTAssertLessThan(encoded.count, 3_600)
        XCTAssertLessThanOrEqual(contentState.originalText.utf8.count, 600)
        XCTAssertLessThanOrEqual(contentState.translatedText.utf8.count, 900)
        XCTAssertLessThanOrEqual(contentState.phoneticText.utf8.count, 420)
        XCTAssertEqual(contentState.directionBadge, "ไทย → EN")
        XCTAssertEqual(contentState.compactDirectionBadge, "TH→EN")
        XCTAssertEqual(contentState.toneSystemImage, "checkmark.seal.fill")
    }

    func testLiveActivityContentStateComputedProperties() {
        let idle = KhuuLiveActivityAttributes.ContentState(
            status: .listening,
            sourceLangRaw: "en",
            targetLangRaw: "th",
            partnerLangRaw: "et",
            speakerName: "Sten",
            originalText: "",
            translatedText: "",
            phoneticText: "",
            toneLabel: "Couple",
            toneRaw: "couple",
            isGathering: false,
            isCarAudio: true,
            isVoiceOutputEnabled: true,
            isPlayingAudio: false,
            isStreamingPartial: false,
            turnSequence: 0
        )
        XCTAssertEqual(idle.directionBadge, "ET ↔ ไทย")
        XCTAssertEqual(idle.compactDirectionBadge, "ET↔TH")
        XCTAssertEqual(idle.statusLabel, "Listening")
        XCTAssertEqual(idle.primaryDisplayText, "Listening · Just speak")
        XCTAssertTrue(idle.secondaryDisplayText.contains("Estonian"))

        var muted = idle
        muted.status = .muted
        XCTAssertTrue(muted.isMuted)
        XCTAssertEqual(muted.statusLabel, "Muted")
        XCTAssertEqual(muted.primaryDisplayText, "Microphone paused")
    }

    func testContentStateTailFitCompactPrimaryTextAndAsciiDirectionBadge() {
        let base = KhuuLiveActivityAttributes.ContentState(
            status: .listening,
            sourceLangRaw: "en",
            targetLangRaw: "th",
            partnerLangRaw: "en",
            speakerName: "Sten",
            originalText: "Where?",
            translatedText: "ที่ไหน",
            phoneticText: "",
            toneLabel: "Couple",
            toneRaw: "couple",
            isGathering: false,
            isCarAudio: true,
            isVoiceOutputEnabled: true,
            isPlayingAudio: false,
            isStreamingPartial: false,
            turnSequence: 1
        )

        // Short text stays untouched; compact primary uses primaryDisplayText.
        XCTAssertEqual(
            KhuuLiveActivityAttributes.ContentState.tailFit("Hello there", maxChars: 20),
            "Hello there"
        )
        XCTAssertEqual(base.compactPrimaryText(maxChars: 20), "ที่ไหน")
        XCTAssertEqual(base.asciiDirectionBadge, "EN → TH")

        // Long EN tails at a word boundary and keeps the newest words.
        let longEN = "Where is the station?"
        XCTAssertEqual(
            KhuuLiveActivityAttributes.ContentState.tailFit(longEN, maxChars: 12),
            "…station?"
        )
        let fittedEN = KhuuLiveActivityAttributes.ContentState.tailFit(longEN, maxChars: 14)
        XCTAssertTrue(fittedEN.hasPrefix("…"))
        XCTAssertLessThanOrEqual(fittedEN.count, 14)

        // Stacked Thai grapheme clusters are never split and never start on a combining mark.
        let denseCluster = "\u{0E01}\u{0E37}\u{0E49}"
        let longTH = String(repeating: denseCluster, count: 12)
        var longTHState = base
        longTHState.translatedText = longTH
        let fittedTH = longTHState.compactPrimaryText(maxChars: 8)
        XCTAssertEqual(fittedTH, "…" + String(repeating: denseCluster, count: 7))
        XCTAssertEqual(fittedTH.count, 8)
        XCTAssertEqual(fittedTH.unicodeScalars.dropFirst().first?.value, 0x0E01)

        let partnerOnly = KhuuLiveActivityAttributes.ContentState(
            status: .listening,
            sourceLangRaw: "th",
            targetLangRaw: "en",
            partnerLangRaw: "et",
            speakerName: "",
            originalText: "",
            translatedText: "",
            phoneticText: "",
            toneLabel: "",
            toneRaw: "casual",
            isGathering: false,
            isCarAudio: false,
            isVoiceOutputEnabled: false,
            isPlayingAudio: false,
            isStreamingPartial: false,
            turnSequence: 0
        )
        XCTAssertEqual(partnerOnly.asciiDirectionBadge, "ET ↔ TH")
    }

    func testLiveActivityUpdateGateDeduplicatesAndThrottlesStreamingPartials() {
        var gate = LiveActivityUpdateGate(minPartialIntervalMs: 450)
        let baseState = KhuuLiveActivityAttributes.ContentState(
            status: .translating,
            sourceLangRaw: "en",
            targetLangRaw: "th",
            partnerLangRaw: "en",
            speakerName: "You",
            originalText: "Hello",
            translatedText: "สวัสดี",
            phoneticText: "",
            toneLabel: "Couple",
            toneRaw: "couple",
            isGathering: false,
            isCarAudio: true,
            isVoiceOutputEnabled: true,
            isPlayingAudio: false,
            isStreamingPartial: true,
            turnSequence: 1
        )

        XCTAssertEqual(gate.evaluate(state: baseState, immediate: false, nowMs: 1_000), .sendNow)
        XCTAssertEqual(gate.evaluate(state: baseState, immediate: false, nowMs: 1_100), .skipDuplicate)

        var nextPartial = baseState
        nextPartial.translatedText = "สวัสดีครับ"
        if case .deferTrailing(let delayMs) = gate.evaluate(state: nextPartial, immediate: false, nowMs: 1_150) {
            XCTAssertEqual(delayMs, 300, accuracy: 1)
        } else {
            XCTFail("Expected rapid partial update to defer trailing flush")
        }

        var finalState = nextPartial
        finalState.isStreamingPartial = false
        XCTAssertEqual(gate.evaluate(state: finalState, immediate: true, nowMs: 1_200), .sendNow)
    }

    func testLiveActivityUpdateGateSuppressesMinorPartialDeltasAndFlushesFinalImmediately() {
        var gate = LiveActivityUpdateGate(minPartialIntervalMs: 1_200)
        var sends = 0
        let baseState = KhuuLiveActivityAttributes.ContentState(
            status: .translating,
            sourceLangRaw: "en",
            targetLangRaw: "th",
            partnerLangRaw: "en",
            speakerName: "You",
            originalText: "Hello there",
            translatedText: "",
            phoneticText: "",
            toneLabel: "Couple",
            toneRaw: "couple",
            isGathering: false,
            isCarAudio: true,
            isVoiceOutputEnabled: true,
            isPlayingAudio: false,
            isStreamingPartial: true,
            turnSequence: 6
        )
        for idx in 0..<20 {
            var partial = baseState
            partial.translatedText = String(repeating: "ก", count: idx + 1)
            let nowMs = Double(idx * 150)
            switch gate.evaluate(state: partial, immediate: false, nowMs: nowMs) {
            case .sendNow: sends += 1
            case .skipDuplicate, .deferTrailing: break
            }
        }
        XCTAssertLessThanOrEqual(sends, 3)

        var finalState = baseState
        finalState.translatedText = "final translation text"
        finalState.isStreamingPartial = false
        XCTAssertEqual(gate.evaluate(state: finalState, immediate: false, nowMs: 3_000), .sendNow)
    }

    func testLiveActivityUpdateGateFlushesFirstTranslatedAppearanceImmediately() {
        var gate = LiveActivityUpdateGate(minPartialIntervalMs: 1_200)
        let base = KhuuLiveActivityAttributes.ContentState(
            status: .translating,
            sourceLangRaw: "en",
            targetLangRaw: "th",
            partnerLangRaw: "en",
            speakerName: "Sten",
            originalText: "Where is the station?",
            translatedText: "",
            phoneticText: "",
            toneLabel: "Couple",
            toneRaw: "couple",
            isGathering: false,
            isCarAudio: true,
            isVoiceOutputEnabled: true,
            isPlayingAudio: false,
            isStreamingPartial: true,
            turnSequence: 1
        )
        XCTAssertEqual(gate.evaluate(state: base, immediate: false, nowMs: 1_000), .sendNow)

        var firstTranslation = base
        firstTranslation.translatedText = "สถานีอยู่ที่ไหน"
        // First translated words flush immediately inside the 1,200 ms floor.
        XCTAssertEqual(gate.evaluate(state: firstTranslation, immediate: false, nowMs: 1_050), .sendNow)
    }

    @MainActor
    func testLiveActivityControllerFastLocalCarPlayCadenceIgnoresFrequentPushesDisabled() {
        let controller = LiveActivityController()
        controller.activitiesEnabledProviderForTesting = { true }
        controller.frequentPushesEnabledProviderForTesting = { false }
        let foreground = OSAllocatedUnfairLock<Bool>(initialState: true)
        controller.isAppInForegroundProviderForTesting = { foreground.withLock { $0 } }
        let deliveries = OSAllocatedUnfairLock<[KhuuLiveActivityAttributes.ContentState]>(initialState: [])
        controller.onUpdateSentForTesting = { state, _ in
            deliveries.withLock { $0.append(state) }
        }

        let carSnapshot = makeKhuuCarPlaySnapshot(isCarAudio: true)
        controller.seedActiveActivityForTesting(
            id: "car-local",
            initialState: LiveActivityController.makeContentState(from: carSnapshot)
        )

        // Sideloaded builds report frequentPushesEnabled == false, yet local pushType:nil
        // updates use the 1,800 ms CarPlay cadence (5x longer chronod budget) instead of
        // the old 350 ms floor that burned ~95 updates/min.
        controller.update(
            snapshot: makeKhuuCarPlaySnapshot(translatedText: "สถานีอยู่ที่ไหนครับ", isCarAudio: true)
        )
        XCTAssertEqual(controller.currentMinPartialIntervalMsForTesting, 1_800, accuracy: 0.1)

        // Foreground non-CarPlay stays at 2,000 ms; background tightens to 1,800 ms.
        controller.update(snapshot: makeKhuuCarPlaySnapshot(isCarAudio: false))
        XCTAssertEqual(controller.currentMinPartialIntervalMsForTesting, 2_000, accuracy: 0.1)

        foreground.withLock { $0 = false }
        controller.update(
            snapshot: makeKhuuCarPlaySnapshot(translatedText: "สถานีอยู่ที่ไหนอีก", isCarAudio: false)
        )
        XCTAssertEqual(controller.currentMinPartialIntervalMsForTesting, 1_800, accuracy: 0.1)
        XCTAssertFalse(deliveries.withLock { $0 }.isEmpty)
    }

    func testLiveActivityUpdateGateThrottlesListeningSpeakingAndTranslatingBounces() {
        var gate = LiveActivityUpdateGate(minPartialIntervalMs: 1_200)
        let baseState = KhuuLiveActivityAttributes.ContentState(
            status: .listening,
            sourceLangRaw: "en",
            targetLangRaw: "th",
            partnerLangRaw: "en",
            speakerName: "Sten",
            originalText: "Where is the station?",
            translatedText: "สถานีอยู่ที่ไหน",
            phoneticText: "",
            toneLabel: "Couple",
            toneRaw: "couple",
            isGathering: false,
            isCarAudio: true,
            isVoiceOutputEnabled: true,
            isPlayingAudio: false,
            isStreamingPartial: true,
            turnSequence: 1
        )

        XCTAssertEqual(gate.evaluate(state: baseState, immediate: false, nowMs: 1_000), .sendNow)

        // VAD `.listening ↔ .speaking ↔ .translating` flicker is soft, never a structural
        // bypass and never a standalone Activity.update().
        var speaking = baseState
        speaking.status = .speaking
        XCTAssertEqual(gate.evaluate(state: speaking, immediate: false, nowMs: 1_100), .skipDuplicate)

        var translating = baseState
        translating.status = .translating
        XCTAssertEqual(gate.evaluate(state: translating, immediate: false, nowMs: 1_150), .skipDuplicate)

        // `isPlayingAudio`-only flips are skipped too instead of spending an update.
        var playing = baseState
        playing.isPlayingAudio = true
        XCTAssertEqual(gate.evaluate(state: playing, immediate: false, nowMs: 1_200), .skipDuplicate)

        // Finalizing a turn still flushes immediately mid-interval.
        var finalized = playing
        finalized.translatedText = "สถานีอยู่ที่ไหนครับ"
        finalized.isStreamingPartial = false
        XCTAssertEqual(gate.evaluate(state: finalized, immediate: false, nowMs: 1_250), .sendNow)

        // Structural status transitions (e.g. mute) always send immediately.
        var muted = finalized
        muted.status = .muted
        XCTAssertEqual(gate.evaluate(state: muted, immediate: false, nowMs: 1_300), .sendNow)
    }

    func testLiveActivityUpdateGateThrottlesStreamingTo1800msAnd28CharDelta() {
        var gate = LiveActivityUpdateGate(minPartialIntervalMs: 1_800)
        let base = KhuuLiveActivityAttributes.ContentState(
            status: .translating,
            sourceLangRaw: "en",
            targetLangRaw: "th",
            partnerLangRaw: "en",
            speakerName: "Sten",
            originalText: "Where is the station?",
            translatedText: "สถานี",
            phoneticText: "",
            toneLabel: "Couple",
            toneRaw: "couple",
            isGathering: false,
            isCarAudio: true,
            isVoiceOutputEnabled: true,
            isPlayingAudio: false,
            isStreamingPartial: true,
            turnSequence: 1
        )
        XCTAssertEqual(gate.evaluate(state: base, immediate: false, nowMs: 1_000), .sendNow)

        // `.translating` ↔ `.listening` bounce without text changes never burns an update.
        var listening = base
        listening.status = .listening
        XCTAssertEqual(gate.evaluate(state: listening, immediate: false, nowMs: 1_100), .skipDuplicate)

        // 10-char delta after 1,900 ms defers (floor requires >= 28 chars at 1,800 ms cadence).
        var smallDelta = base
        smallDelta.translatedText = String(repeating: "ก", count: base.translatedText.count + 10)
        if case .deferTrailing(let delayMs) = gate.evaluate(state: smallDelta, immediate: false, nowMs: 2_900) {
            XCTAssertLessThanOrEqual(delayMs, 1_800)
        } else {
            XCTFail("Expected small streaming delta to defer behind the 1,800 ms / 28-char floor")
        }

        // >= 28-char delta after the interval sends.
        var bigDelta = base
        bigDelta.translatedText = String(repeating: "ก", count: base.translatedText.count + 28)
        XCTAssertEqual(gate.evaluate(state: bigDelta, immediate: false, nowMs: 2_900), .sendNow)
    }

    func testLiveActivityUpdateGateFirstTranslatedAppearanceImmediateAtCarPlayCadence() {
        var gate = LiveActivityUpdateGate(minPartialIntervalMs: 1_800)
        var base = KhuuLiveActivityAttributes.ContentState(
            status: .listening,
            sourceLangRaw: "en",
            targetLangRaw: "th",
            partnerLangRaw: "en",
            speakerName: "Sten",
            originalText: "Where is the station?",
            translatedText: "",
            phoneticText: "",
            toneLabel: "Couple",
            toneRaw: "couple",
            isGathering: false,
            isCarAudio: true,
            isVoiceOutputEnabled: true,
            isPlayingAudio: false,
            isStreamingPartial: true,
            turnSequence: 1
        )
        XCTAssertEqual(gate.evaluate(state: base, immediate: false, nowMs: 1_000), .sendNow)
        base.translatedText = "สถานีอยู่ที่ไหน"
        // First translated words still pop onto CarPlay instantly inside the 1,800 ms floor.
        XCTAssertEqual(gate.evaluate(state: base, immediate: false, nowMs: 1_020), .sendNow)
    }

    @MainActor
    func testLiveActivityControllerTracksUpdatesAndRotatesAtForegroundThreshold() {
        let controller = LiveActivityController()
        controller.activitiesEnabledProviderForTesting = { true }
        controller.frequentPushesEnabledProviderForTesting = { true }
        let foreground = OSAllocatedUnfairLock<Bool>(initialState: true)
        controller.isAppInForegroundProviderForTesting = { foreground.withLock { $0 } }
        let deliveries = OSAllocatedUnfairLock<[KhuuLiveActivityAttributes.ContentState]>(initialState: [])
        controller.onUpdateSentForTesting = { state, _ in
            deliveries.withLock { $0.append(state) }
        }

        let base = makeKhuuCarPlaySnapshot(isCarAudio: true)
        controller.seedActiveActivityForTesting(
            id: "test-track",
            initialState: LiveActivityController.makeContentState(from: base)
        )
        XCTAssertEqual(controller.updatesSentForCurrentActivityForTesting, 0)

        controller.update(
            snapshot: makeKhuuCarPlaySnapshot(translatedText: "หนึ่ง", isCarAudio: true),
            immediate: true
        )
        controller.update(
            snapshot: makeKhuuCarPlaySnapshot(translatedText: "หนึ่งสอง", isCarAudio: true),
            immediate: true
        )
        XCTAssertEqual(controller.updatesSentForCurrentActivityForTesting, 2)
        XCTAssertEqual(deliveries.withLock { $0 }.count, 2)

        // Re-seeding a fresh activity resets the per-activity update counter.
        controller.seedActiveActivityForTesting(
            id: "test-track-2",
            initialState: LiveActivityController.makeContentState(from: base)
        )
        XCTAssertEqual(controller.updatesSentForCurrentActivityForTesting, 0)

        // Crossing the foreground rotation threshold rotates silently and resets the counter.
        XCTAssertEqual(LiveActivityController.foregroundRotationUpdateThreshold, 180)
        for idx in 1...180 {
            controller.update(
                snapshot: makeKhuuCarPlaySnapshot(
                    translatedText: "rot-\(idx)",
                    isCarAudio: true
                ),
                immediate: true
            )
        }
        XCTAssertEqual(controller.updatesSentForCurrentActivityForTesting, 180)
        controller.update(
            snapshot: makeKhuuCarPlaySnapshot(
                translatedText: "rot-after-threshold",
                isCarAudio: true
            ),
            immediate: true
        )
        XCTAssertEqual(controller.updatesSentForCurrentActivityForTesting, 0)

        // Backgrounded updates never rotate (Activity.request is rejected in background).
        foreground.withLock { $0 = false }
        controller.seedActiveActivityForTesting(
            id: "test-track-bg",
            initialState: LiveActivityController.makeContentState(from: base)
        )
        for idx in 1...181 {
            controller.update(
                snapshot: makeKhuuCarPlaySnapshot(
                    translatedText: "bg-\(idx)",
                    isCarAudio: false
                ),
                immediate: true
            )
        }
        XCTAssertEqual(controller.updatesSentForCurrentActivityForTesting, 181)
    }

    @MainActor
    func testLiveActivitySkipDuplicateCancelsPendingTrailingFlush() {
        let controller = LiveActivityController()
        controller.activitiesEnabledProviderForTesting = { true }
        controller.frequentPushesEnabledProviderForTesting = { true }
        let deliveries = OSAllocatedUnfairLock<[KhuuLiveActivityAttributes.ContentState]>(initialState: [])
        controller.onUpdateSentForTesting = { state, _ in
            deliveries.withLock { $0.append(state) }
        }

        let baseSnapshot = makeKhuuCarPlaySnapshot(isStreamingPartial: true)
        let initialState = LiveActivityController.makeContentState(from: baseSnapshot)
        controller.seedActiveActivityForTesting(id: "test-1", initialState: initialState)

        controller.update(
            snapshot: makeKhuuCarPlaySnapshot(
                translatedText: "สถานีอยู่ที่ไหนครับ",
                isStreamingPartial: true
            )
        )
        XCTAssertTrue(controller.hasPendingTrailingFlushForTesting)

        controller.update(snapshot: baseSnapshot)
        XCTAssertFalse(controller.hasPendingTrailingFlushForTesting)
        XCTAssertTrue(deliveries.withLock { $0 }.isEmpty, "Cancelled trailing flush must never emit a stale partial state")
    }

    func testLiveActivityStaleIntervalExtendsWhenMuted() {
        let active = KhuuLiveActivityAttributes.ContentState(
            status: .listening,
            sourceLangRaw: "en",
            targetLangRaw: "th",
            partnerLangRaw: "en",
            speakerName: "Sten",
            originalText: "",
            translatedText: "",
            phoneticText: "",
            toneLabel: "Couple",
            toneRaw: "couple",
            isGathering: false,
            isCarAudio: true,
            isVoiceOutputEnabled: true,
            isPlayingAudio: false,
            isStreamingPartial: false,
            turnSequence: 0
        )
        var muted = active
        muted.status = .muted

        XCTAssertEqual(LiveActivityController.staleInterval(for: active), 240)
        XCTAssertEqual(LiveActivityController.staleInterval(for: muted), 600)
    }

    func testCarPlaySurfaceSnapshotTurnSequenceContinuesMonotonicallyPast50TurnCap() {
        let turns = (0..<50).map { idx in
            ConversationTurn(
                speaker: .en,
                sourceLang: .en,
                targetLang: .th,
                originalText: "Turn \(idx)",
                translatedText: "รอบที่ \(idx)",
                tone: .couple
            )
        }
        var partial = LiveTurnSnapshot(turnId: 99)
        partial.input = "Next"
        partial.output = "ต่อไป"

        let idleWithHistory = CarPlaySurfaceSnapshot.build(
            liveState: .listening,
            isMicMuted: false,
            isPlayingLiveAudio: false,
            settings: UserSettings(),
            activeTurns: [],
            turns: turns,
            committedTurnCount: 127,
            isCarAudio: true,
            carPortName: "CarPlay"
        )
        XCTAssertEqual(idleWithHistory.turnSequence, 127)

        let streaming = CarPlaySurfaceSnapshot.build(
            liveState: .translating,
            isMicMuted: false,
            isPlayingLiveAudio: false,
            settings: UserSettings(),
            activeTurns: [partial],
            turns: turns,
            committedTurnCount: 127,
            isCarAudio: true,
            carPortName: "CarPlay"
        )
        XCTAssertEqual(streaming.turnSequence, 128)
    }

    @MainActor
    func testCarPlayBridgeSkipsDeepTurnArrayComparisonViaTurnsRevisionAndZeroObservers() async {
        let bridge = KhuuCarPlayAppBridge()
        let first = ConversationTurn(
            speaker: .en,
            sourceLang: .en,
            targetLang: .th,
            originalText: "First",
            translatedText: "หนึ่ง",
            tone: .couple
        )
        let second = ConversationTurn(
            speaker: .en,
            sourceLang: .en,
            targetLang: .th,
            originalText: "Second",
            translatedText: "สอง",
            tone: .couple
        )

        // Zero-observer fast path stores state without scheduling delivery tasks or deep compares.
        bridge.update(snapshot: nil, recentTurns: [first], isSessionActive: false, turnsRevision: 10)
        XCTAssertEqual(bridge.state.turnsRevision, 10)
        XCTAssertEqual(bridge.state.recentTurns.map(\.id), [first.id])

        // Same non-zero revision is O(1)-equal even when the array contents differ.
        bridge.update(snapshot: nil, recentTurns: [second], isSessionActive: false, turnsRevision: 10)
        XCTAssertEqual(bridge.state.recentTurns.map(\.id), [first.id])

        var delivered: [KhuuCarPlayAppState] = []
        let token = bridge.addObserver { delivered.append($0) }
        defer { bridge.removeObserver(token) }
        let deliveredUnexpectedly = await waitUntil(timeoutMs: 120) { !delivered.isEmpty }
        XCTAssertFalse(deliveredUnexpectedly, "Zero-observer updates must not leave queued deliveries")
        XCTAssertTrue(delivered.isEmpty, "Zero-observer updates must not leave queued deliveries")

        let partial = makeKhuuCarPlaySnapshot(translatedText: "หนึ่ง", isStreamingPartial: true)
        bridge.update(snapshot: partial, recentTurns: [first], isSessionActive: true, turnsRevision: 10)
        XCTAssertEqual(delivered.count, 1)
        XCTAssertEqual(delivered.last?.turnsRevision, 10)
    }

    func testLiveActivityGateAndCarPlayBridgeDefaultCadenceStayResponsive() {
        let gate = LiveActivityUpdateGate()
        XCTAssertGreaterThanOrEqual(gate.minPartialIntervalMs, 1_000)
        XCTAssertLessThanOrEqual(gate.minPartialIntervalMs, 1_500)
        XCTAssertLessThanOrEqual(KhuuCarPlayAppBridge.minStreamingIntervalMs, 200)
    }

    @MainActor
    func testLiveActivityActionBusDispatchesActions() {
        var received: [KhuuLiveActivityAction] = []
        let bus = KhuuLiveActivityActionBus.shared
        let previous = bus.onAction
        defer { bus.onAction = previous }

        bus.onAction = { action in
            received.append(action)
            return true
        }
        XCTAssertTrue(bus.dispatch(.toggleMute))
        XCTAssertTrue(bus.dispatch(.replayLast))
        XCTAssertTrue(bus.dispatch(.stopLive))
        XCTAssertTrue(bus.dispatch(.startLive))
        XCTAssertEqual(received, [.toggleMute, .replayLast, .stopLive, .startLive])

        // Idle/cold in-process session declines the action so intents can clear orphaned activities.
        bus.onAction = { _ in false }
        XCTAssertFalse(bus.dispatch(.toggleMute))
        XCTAssertFalse(bus.dispatch(.replayLast))
        XCTAssertFalse(bus.dispatch(.stopLive))
        XCTAssertFalse(bus.dispatch(.startLive))

        bus.onAction = nil
        XCTAssertFalse(bus.dispatch(.stopLive))
    }

    @MainActor
    func testCarPlayWidgetSyncAndLiveActivityDegradeSafelyWithoutStoreOrCapability() async {
        let writes = OSAllocatedUnfairLock<Int>(initialState: 0)
        let reloads = OSAllocatedUnfairLock<Int>(initialState: 0)
        let unavailableWidgetSync = CarPlayWidgetSyncController(
            isStoreAvailableProvider: { false },
            writeHandler: { _ in
                writes.withLock { $0 += 1 }
                return true
            },
            readHandler: { nil },
            reloadHandler: { reloads.withLock { $0 += 1 } }
        )
        let snapshot = makeKhuuCarPlaySnapshot()
        unavailableWidgetSync.sync(
            snapshot: snapshot,
            previousTurn: nil,
            isSessionActive: true,
            immediate: true
        )
        unavailableWidgetSync.markSessionEnded(lastSnapshot: snapshot, previousTurn: nil)
        unavailableWidgetSync.markSessionEndedForAppTermination()
        unavailableWidgetSync.markSessionEndedIfIdle()
        let wroteUnexpectedly = await waitUntil(timeoutMs: 100) {
            writes.withLock { $0 } > 0 || reloads.withLock { $0 } > 0
        }
        XCTAssertFalse(wroteUnexpectedly, "Unavailable widget store must never write or reload")
        XCTAssertEqual(writes.withLock { $0 }, 0)
        XCTAssertEqual(reloads.withLock { $0 }, 0)
        XCTAssertFalse(unavailableWidgetSync.hasPendingTrailingFlushForTesting)
        XCTAssertFalse(unavailableWidgetSync.hasActiveHeartbeatForTesting)

        let liveActivity = LiveActivityController()
        liveActivity.activitiesEnabledProviderForTesting = { false }
        liveActivity.frequentPushesEnabledProviderForTesting = { false }
        let status = liveActivity.capabilityStatus
        XCTAssertEqual(status.deliveryMode, .unavailable)
        XCTAssertFalse(status.activitiesEnabled)
        XCTAssertTrue(status.isDegraded)
        XCTAssertTrue(status.usesAudioSessionFallbackCues)
        XCTAssertFalse(status.remotePushSupported)
        XCTAssertTrue(liveActivity.isDegradedMode)

        liveActivity.start(snapshot: snapshot)
        liveActivity.update(snapshot: makeKhuuCarPlaySnapshot(isMuted: true), immediate: true)
        liveActivity.retryStartIfNeeded(snapshot: snapshot)
        XCTAssertFalse(liveActivity.hasPendingTrailingFlushForTesting)
        XCTAssertFalse(liveActivity.hasActiveHeartbeatForTesting)
    }

    func testCarPlayWidgetReloadGateFlushesFirstTranslatedAppearanceImmediately() {
        var gate = CarPlayWidgetReloadGate()
        XCTAssertEqual(gate.minPartialReloadIntervalMs, 2_000)
        let base = KhuuSharedWidgetPayload(
            updatedAt: Date(timeIntervalSince1970: 100),
            isSessionActive: true,
            state: makeWidgetContentState(
                translatedText: "",
                isStreamingPartial: true
            )
        )
        XCTAssertEqual(gate.evaluate(payload: base, immediate: false, nowMs: 10_000), .sendNow)

        var firstTranslation = base
        firstTranslation.updatedAt = Date(timeIntervalSince1970: 101)
        firstTranslation.state.translatedText = "ใกล้ถึงหรือยัง"
        // First translated words bypass the 2,000 ms partial reload floor.
        XCTAssertEqual(gate.evaluate(payload: firstTranslation, immediate: false, nowMs: 10_100), .sendNow)
    }

    @MainActor
    func testCarPlayWidgetSyncControllerThrottlesNonCarFinalizedReloadsButStillWritesJSON() async {
        let written = OSAllocatedUnfairLock<[KhuuSharedWidgetPayload]>(initialState: [])
        let reloads = OSAllocatedUnfairLock<Int>(initialState: 0)
        let stored = OSAllocatedUnfairLock<KhuuSharedWidgetPayload?>(initialState: nil)
        let controller = CarPlayWidgetSyncController(
            writeHandler: { payload in
                written.withLock { $0.append(payload) }
                stored.withLock { $0 = payload }
                return true
            },
            readHandler: { stored.withLock { $0 } },
            reloadHandler: { reloads.withLock { $0 += 1 } },
            nonCarFinalizedMinIntervalMs: 15_000
        )

        let base = makeKhuuCarPlaySnapshot(
            originalText: "Where is the station?",
            translatedText: "สถานีอยู่ที่ไหน",
            isStreamingPartial: false,
            isCarAudio: false
        )
        controller.sync(snapshot: base, previousTurn: nil, isSessionActive: true, immediate: true)
        await waitUntil { written.withLock { $0 }.count == 1 && reloads.withLock { $0 } == 1 }
        XCTAssertEqual(reloads.withLock { $0 }, 1)

        // Routine finalized turn outside CarPlay inside the throttle window writes JSON
        // immediately without spending a WidgetKit chronod reload (even if active-flow status
        // flipped between `.listening` and `.translating`).
        let finalized = makeKhuuCarPlaySnapshot(
            originalText: "Where is the station?",
            translatedText: "สถานีอยู่ที่ไหนครับ",
            isStreamingPartial: false,
            status: .translating,
            isCarAudio: false
        )
        controller.sync(snapshot: finalized, previousTurn: nil, isSessionActive: true, immediate: false)
        let wroteFinalized = await waitUntil { written.withLock { $0 }.count == 2 }
        XCTAssertTrue(wroteFinalized, "Finalized non-CarPlay turn must still write JSON")
        let reloadedUnexpectedly = await waitUntil(timeoutMs: 80) { reloads.withLock { $0 } > 1 }
        XCTAssertFalse(reloadedUnexpectedly, "Non-CarPlay finalized turn inside throttle must not reload WidgetKit")
        XCTAssertEqual(written.withLock { $0 }.last?.state.translatedText, "สถานีอยู่ที่ไหนครับ")
        XCTAssertEqual(reloads.withLock { $0 }, 1)

        // Entering CarPlay reloads immediately regardless of the non-CarPlay throttle.
        let carPlay = makeKhuuCarPlaySnapshot(
            originalText: "Where is the station?",
            translatedText: "สถานีอยู่ที่ไหนครับ",
            isStreamingPartial: false,
            isCarAudio: true
        )
        controller.sync(snapshot: carPlay, previousTurn: nil, isSessionActive: true, immediate: false)
        await waitUntil { written.withLock { $0 }.count == 3 && reloads.withLock { $0 } == 2 }
        XCTAssertEqual(reloads.withLock { $0 }, 2)

        // Mute transitions reload immediately.
        let muted = makeKhuuCarPlaySnapshot(
            isMuted: true,
            originalText: "Where is the station?",
            translatedText: "สถานีอยู่ที่ไหนครับ",
            isStreamingPartial: false,
            isCarAudio: false
        )
        controller.sync(snapshot: muted, previousTurn: nil, isSessionActive: true, immediate: false)
        await waitUntil { written.withLock { $0 }.count == 4 && reloads.withLock { $0 } == 3 }
        XCTAssertEqual(written.withLock { $0 }.last?.state.status, .muted)

        // Ending the session always reloads.
        controller.markSessionEnded(lastSnapshot: finalized, previousTurn: nil)
        await waitUntil { written.withLock { $0 }.count == 5 && reloads.withLock { $0 } == 4 }
        XCTAssertEqual(written.withLock { $0 }.last?.isSessionActive, false)
        XCTAssertEqual(reloads.withLock { $0 }, 4)
    }

    func testWidgetStaleIntervalsStayLongEnoughForQuietDriving() {
        XCTAssertEqual(KhuuAppGroupConfig.widgetActiveStaleIntervalSeconds, 1_800)
        XCTAssertEqual(KhuuAppGroupConfig.widgetMutedStaleIntervalSeconds, 3_600)
    }

    private func makeKhuuCarPlaySnapshot(
        isMuted: Bool = false,
        originalText: String = "Where is the station?",
        translatedText: String = "สถานีอยู่ที่ไหน",
        phoneticText: String = "sà-thǎa-nii yùu thîi nǎi",
        isStreamingPartial: Bool = false,
        isPlayingAudio: Bool = false,
        status: LiveStreamState? = nil,
        isCarAudio: Bool = true
    ) -> CarPlaySurfaceSnapshot {
        CarPlaySurfaceSnapshot(
            status: status ?? (isMuted ? .muted : .listening),
            isMuted: isMuted,
            isPlayingAudio: isPlayingAudio,
            sourceLang: .en,
            targetLang: .th,
            partnerLang: .en,
            speakerName: "Sten",
            originalText: originalText,
            translatedText: translatedText,
            phoneticText: phoneticText,
            tone: .couple,
            isGathering: false,
            isCarAudio: isCarAudio,
            carPortName: isCarAudio ? "CarPlay" : nil,
            isVoiceOutputEnabled: false,
            isStreamingPartial: isStreamingPartial,
            turnSequence: 1
        )
    }

    func testKhuuCarPlayContentBuilderMapsLiveMutedAndIdleStates() {
        let active = KhuuCarPlayContentBuilder.liveContent(
            snapshot: makeKhuuCarPlaySnapshot(),
            isSessionActive: true
        )
        XCTAssertEqual(active.title, "Khuu Live")
        XCTAssertEqual(active.items.count, 3)
        XCTAssertEqual(active.items[0].title, "EN → ไทย · Listening")
        XCTAssertEqual(active.items[0].detail, "สถานีอยู่ที่ไหน")
        XCTAssertEqual(active.items[1].title, "Original")
        XCTAssertEqual(active.items[1].detail, "Sten: Where is the station?")
        XCTAssertEqual(active.items[2].title, "Pronunciation")
        XCTAssertEqual(active.items[2].detail, "sà-thǎa-nii yùu thîi nǎi")
        XCTAssertEqual(active.buttons.map(\.action), [.toggleMute, .replay, .stop])
        XCTAssertEqual(active.buttons.map(\.title), ["Mute", "Replay", "Stop"])
        XCTAssertEqual(active.buttons.map(\.style), [.normal, .normal, .cancel])

        let muted = KhuuCarPlayContentBuilder.liveContent(
            snapshot: makeKhuuCarPlaySnapshot(isMuted: true),
            isSessionActive: true
        )
        XCTAssertEqual(muted.buttons.first?.action, .toggleMute)
        XCTAssertEqual(muted.buttons.first?.title, "Unmute")
        XCTAssertEqual(muted.items.first?.title, "EN → ไทย · Muted")
        XCTAssertEqual(muted.items.first?.detail, "สถานีอยู่ที่ไหน")

        let empty = KhuuCarPlayContentBuilder.liveContent(
            snapshot: makeKhuuCarPlaySnapshot(originalText: "", translatedText: "", phoneticText: ""),
            isSessionActive: true
        )
        XCTAssertEqual(empty.items.count, 2)
        XCTAssertEqual(empty.items[0].title, "Listening · EN ↔ ไทย")
        XCTAssertEqual(empty.items[0].detail, "Listening · Just speak")
        XCTAssertEqual(empty.items[1].title, "Tone")
        XCTAssertEqual(empty.items[1].detail, "Couple")
        XCTAssertEqual(empty.buttons.map(\.action), [.toggleMute, .stop])

        let ended = KhuuCarPlayContentBuilder.liveContent(
            snapshot: makeKhuuCarPlaySnapshot(),
            isSessionActive: false
        )
        XCTAssertEqual(ended.items.count, 2)
        XCTAssertEqual(ended.items[0].title, "Session ended · EN → ไทย")
        XCTAssertEqual(ended.items[0].detail, "สถานีอยู่ที่ไหน")
        XCTAssertEqual(ended.items[1].title, "Pronunciation")
        XCTAssertEqual(ended.buttons.map(\.action), [.start])

        let idle = KhuuCarPlayContentBuilder.liveContent(snapshot: nil, isSessionActive: false)
        XCTAssertEqual(idle.items.first?.title, "Khuu Live")
        XCTAssertEqual(idle.items.first?.detail, "Ready · Start a live session")
        XCTAssertEqual(idle.buttons.map(\.action), [.start])
        XCTAssertEqual(idle.buttons.first?.title, "Start Live")
        XCTAssertEqual(idle.buttons.first?.style, .confirm)
    }

    func testKhuuCarPlayHistorySummariesAreNewestFirstBoundedAndSanitized() {
        let older = ConversationTurn(
            speaker: .en,
            sourceLang: .en,
            targetLang: .th,
            originalText: "Hello",
            translatedText: "สวัสดี",
            phonetic: "sà-wàt-dii",
            tone: .couple
        )
        let empty = ConversationTurn(
            speaker: .en,
            sourceLang: .en,
            targetLang: .th,
            originalText: "   ",
            translatedText: "",
            tone: .couple
        )
        let newer = ConversationTurn(
            speaker: .th,
            sourceLang: .th,
            targetLang: .en,
            originalText: "ขอบคุณ",
            translatedText: "Thank you",
            tone: .polite
        )

        let summaries = KhuuCarPlayContentBuilder.historySummaries(
            from: [older, empty, newer],
            limit: 10
        )
        XCTAssertEqual(summaries.map(\.id), [newer.id, older.id])
        XCTAssertEqual(summaries[0].listTitle, "Thank you")
        XCTAssertEqual(summaries[0].listDetail, "ขอบคุณ")
        XCTAssertEqual(summaries[0].directionBadge, "ไทย → EN")
        XCTAssertEqual(summaries[0].toneLabel, "Polite")
        XCTAssertEqual(summaries[1].listTitle, "สวัสดี")
        XCTAssertEqual(summaries[1].listDetail, "Hello · sà-wàt-dii")
        XCTAssertEqual(summaries[1].directionBadge, "EN → ไทย")

        let limited = KhuuCarPlayContentBuilder.historySummaries(from: [older, newer], limit: 1)
        XCTAssertEqual(limited.map(\.id), [newer.id])
    }

    @MainActor
    func testKhuuCarPlayAppBridgeNotifiesObserversOnlyWhenStateChanges() {
        let bridge = KhuuCarPlayAppBridge()
        var announced: [KhuuCarPlayAppState] = []
        let token = bridge.addObserver { announced.append($0) }

        let turn = ConversationTurn(
            speaker: .en,
            sourceLang: .en,
            targetLang: .th,
            originalText: "Hi",
            translatedText: "หวัดดี",
            tone: .casual
        )
        bridge.update(snapshot: nil, recentTurns: [turn], isSessionActive: false)
        XCTAssertEqual(announced.count, 1)
        XCTAssertEqual(bridge.state.recentTurns.map(\.id), [turn.id])

        bridge.update(snapshot: nil, recentTurns: [turn], isSessionActive: false)
        XCTAssertEqual(announced.count, 1)

        bridge.update(snapshot: nil, recentTurns: [], isSessionActive: false)
        XCTAssertEqual(announced.count, 2)

        bridge.removeObserver(token)
        bridge.update(snapshot: makeKhuuCarPlaySnapshot(), recentTurns: [], isSessionActive: true)
        XCTAssertEqual(announced.count, 2)
        XCTAssertTrue(bridge.state.isSessionActive)
    }

    @MainActor
    func testKhuuCarPlayAppBridgeThrottlesStreamingPartialsWithTrailingFlush() async {
        let bridge = KhuuCarPlayAppBridge()
        var delivered: [KhuuCarPlayAppState] = []
        bridge.addObserver { delivered.append($0) }

        let first = makeKhuuCarPlaySnapshot(translatedText: "หนึ่ง", isStreamingPartial: true)
        bridge.update(snapshot: first, recentTurns: [], isSessionActive: true)
        XCTAssertEqual(delivered.count, 1)

        let second = makeKhuuCarPlaySnapshot(translatedText: "หนึ่งสอง", isStreamingPartial: true)
        bridge.update(snapshot: second, recentTurns: [], isSessionActive: true)
        XCTAssertEqual(delivered.count, 1)

        let deliveredTrailing = await waitUntil(timeoutMs: 2_000) {
            delivered.count == 2
        }
        XCTAssertTrue(deliveredTrailing, "Trailing streaming partial must flush after the throttle interval")
        XCTAssertEqual(delivered.count, 2)
        XCTAssertEqual(delivered.last?.snapshot?.translatedText, "หนึ่งสอง")
    }

    @MainActor
    func testKhuuCarPlayTemplateBuilderBuildsTemplatesAndDispatchesSelection() {
        let liveTemplate = KhuuCarPlayTemplateBuilder.makeLiveTemplate(
            content: KhuuCarPlayContentBuilder.liveContent(
                snapshot: makeKhuuCarPlaySnapshot(),
                isSessionActive: true
            )
        )
        XCTAssertEqual(liveTemplate.title, "Khuu Live")
        XCTAssertEqual(liveTemplate.items.count, 3)
        XCTAssertEqual(liveTemplate.items.first?.title, "EN → ไทย · Listening")
        XCTAssertEqual(liveTemplate.items.first?.detail, "สถานีอยู่ที่ไหน")
        XCTAssertEqual(liveTemplate.actions.map(\.title), ["Mute", "Replay", "Stop"])
        XCTAssertEqual(liveTemplate.actions.first?.textStyle.rawValue, CPTextButtonStyle.normal.rawValue)
        XCTAssertEqual(liveTemplate.actions.last?.textStyle.rawValue, CPTextButtonStyle.cancel.rawValue)

        KhuuCarPlayTemplateBuilder.apply(
            KhuuCarPlayContentBuilder.liveContent(snapshot: nil, isSessionActive: false),
            to: liveTemplate
        )
        XCTAssertEqual(liveTemplate.actions.map(\.title), ["Start Live"])
        XCTAssertEqual(liveTemplate.actions.first?.textStyle.rawValue, CPTextButtonStyle.confirm.rawValue)

        let summary = KhuuCarPlayTurnSummary(
            id: "turn-1",
            translatedText: "Thank you",
            originalText: "ขอบคุณ",
            phoneticText: "khàawp-khun",
            directionBadge: "ไทย → EN",
            toneLabel: "Polite"
        )
        var selected: KhuuCarPlayTurnSummary?
        let section = KhuuCarPlayTemplateBuilder.makeHistorySection(summaries: [summary]) { picked in
            selected = picked
        }
        XCTAssertEqual(section.items.count, 1)
        let listItem = section.items.first as? CPListItem
        XCTAssertEqual(listItem?.text, "Thank you")
        XCTAssertEqual(listItem?.detailText, "ขอบคุณ · khàawp-khun")
        if let listItem, let handler = listItem.handler {
            handler(listItem, {})
        }
        XCTAssertEqual(selected?.id, "turn-1")

        let historyTemplate = KhuuCarPlayTemplateBuilder.makeHistoryTemplate(summaries: [summary]) { _ in }
        XCTAssertEqual(historyTemplate.title, "Recent")
        XCTAssertEqual(historyTemplate.sections.count, 1)
        XCTAssertEqual(historyTemplate.emptyViewTitleVariants, ["No translations yet"])

        let detailTemplate = KhuuCarPlayTemplateBuilder.makeHistoryDetailTemplate(for: summary)
        XCTAssertEqual(detailTemplate.title, "Translation")
        XCTAssertEqual(detailTemplate.items.count, 3)
        XCTAssertEqual(detailTemplate.items[0].title, "ไทย → EN")
        XCTAssertEqual(detailTemplate.items[0].detail, "Thank you")
        XCTAssertEqual(detailTemplate.items[1].title, "Original")
        XCTAssertEqual(detailTemplate.items[1].detail, "ขอบคุณ")
        XCTAssertEqual(detailTemplate.items[2].title, "Pronunciation")
        XCTAssertEqual(detailTemplate.items[2].detail, "khàawp-khun")

        let originalOnly = KhuuCarPlayTurnSummary(
            id: "turn-2",
            translatedText: "",
            originalText: "ขอบคุณ",
            phoneticText: "",
            directionBadge: "ไทย → EN",
            toneLabel: "Polite"
        )
        let originalOnlyTemplate = KhuuCarPlayTemplateBuilder.makeHistoryDetailTemplate(for: originalOnly)
        XCTAssertEqual(originalOnlyTemplate.items.count, 1)
        XCTAssertEqual(originalOnlyTemplate.items[0].title, "ไทย → EN")
        XCTAssertEqual(originalOnlyTemplate.items[0].detail, "ขอบคุณ")
    }

    // MARK: - Shared CarPlay Widget Tests

    func testAppGroupConfigResolvesSideStoreIloaderAndDefaultInOrder() {
        let appURL = URL(fileURLWithPath: "/private/var/containers/Bundle/Application/X/Khuu.app")
        let widgetURL = URL(
            fileURLWithPath: "/private/var/containers/Bundle/Application/X/Khuu.app/PlugIns/KhuuWidgets.appex"
        )

        // SideStore / AltStore ALTAppGroups entries come first, deduplicated.
        let alt = KhuuAppGroupConfig.candidateGroupIDs(
            altAppGroups: ["group.alt.custom", "group.alt.custom"],
            bundleIdentifier: "ee.personal.khuu",
            bundleURL: appURL
        )
        XCTAssertEqual(alt, ["group.alt.custom", "group.ee.personal.khuu"])

        // iloader-signed widget bundle ID strips `.widgets` to derive dynamic host group.
        let iloaderWidget = KhuuAppGroupConfig.candidateGroupIDs(
            altAppGroups: nil,
            bundleIdentifier: "ee.personal.khuu.RX6MS57W2J.widgets",
            bundleURL: widgetURL
        )
        XCTAssertEqual(iloaderWidget, ["group.ee.personal.khuu.RX6MS57W2J", "group.ee.personal.khuu"])

        // Parent `.app` bundle ID takes priority when supplied.
        XCTAssertEqual(
            KhuuAppGroupConfig.hostBundleIdentifier(
                bundleIdentifier: "ee.personal.khuu.RX6MS57W2J.widgets",
                bundleURL: widgetURL,
                parentBundleIdentifier: "ee.personal.khuu.RX6MS57W2J"
            ),
            "ee.personal.khuu.RX6MS57W2J"
        )

        // Unknown host bundle falls back to its dynamic group then the default group.
        let foreign = KhuuAppGroupConfig.candidateGroupIDs(
            altAppGroups: nil,
            bundleIdentifier: "com.example.other",
            bundleURL: URL(fileURLWithPath: "/Applications/Other.app")
        )
        XCTAssertEqual(foreign, ["group.com.example.other", "group.ee.personal.khuu"])
    }

    func testSharedWidgetStoreRoundTripsThaiUTF8AndHandlesMissingContainer() throws {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("khuu-widget-store-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: directory) }

        // Worst-case stacked Thai grapheme cluster (9 UTF-8 bytes): ก + ื + ้
        let denseThai = "\u{0E01}\u{0E37}\u{0E49}"
        XCTAssertEqual(denseThai.count, 1)
        XCTAssertEqual(denseThai.utf8.count, 9)

        let payload = KhuuSharedWidgetPayload(
            updatedAt: Date(timeIntervalSince1970: 1_700_000_000),
            isSessionActive: true,
            state: makeWidgetContentState(
                translatedText: "ใกล้ถึงหรือยัง \(denseThai)",
                originalText: "Are we almost there? \(denseThai)"
            ),
            previousTurnTranslated: denseThai,
            previousTurnOriginal: "Previous"
        )

        XCTAssertTrue(KhuuSharedWidgetStore.write(payload, directoryOverride: directory))
        let loaded = try XCTUnwrap(KhuuSharedWidgetStore.read(directoryOverride: directory))
        XCTAssertEqual(loaded, payload)
        XCTAssertTrue(loaded.state.translatedText.contains(denseThai))
        XCTAssertTrue(loaded.previousTurnTranslated.contains(denseThai))
        XCTAssertTrue(KhuuSharedWidgetStore.isAvailable(directoryOverride: directory))

        KhuuSharedWidgetStore.clear(directoryOverride: directory)
        XCTAssertNil(KhuuSharedWidgetStore.read(directoryOverride: directory))

        // Missing App Group container with Keychain fallback disabled degrades gracefully
        // without touching a live Keychain on unsigned hosts.
        XCTAssertNil(KhuuSharedWidgetStore.read(containerURLProvider: { nil }, allowKeychainFallback: false))
        XCTAssertFalse(KhuuSharedWidgetStore.write(
            payload,
            containerURLProvider: { nil },
            allowKeychainFallback: false
        ))
        XCTAssertFalse(KhuuSharedWidgetStore.isAvailable(
            containerURLProvider: { nil },
            allowKeychainFallback: false
        ))
    }

    func testCarPlayWidgetReloadGateThrottlesVADPlaybackAndPartialJitter() {
        var gate = CarPlayWidgetReloadGate()
        XCTAssertEqual(gate.minPartialReloadIntervalMs, 2_000)

        let base = KhuuSharedWidgetPayload(
            updatedAt: Date(timeIntervalSince1970: 100),
            isSessionActive: true,
            state: makeWidgetContentState(isPlayingAudio: false, isStreamingPartial: true)
        )
        XCTAssertEqual(gate.evaluate(payload: base, immediate: false, nowMs: 10_000), .sendNow)

        // VAD `.listening ↔ .speaking ↔ .translating` flicker normalizes to the same key.
        var speaking = base
        speaking.updatedAt = Date(timeIntervalSince1970: 101)
        speaking.state.status = .speaking
        XCTAssertEqual(gate.evaluate(payload: speaking, immediate: false, nowMs: 10_100), .skipDuplicate)
        var translating = base
        translating.updatedAt = Date(timeIntervalSince1970: 101)
        translating.state.status = .translating
        XCTAssertEqual(gate.evaluate(payload: translating, immediate: false, nowMs: 10_150), .skipDuplicate)

        // `isPlayingAudio` flips are intentionally omitted from the normalized key.
        var playing = base
        playing.state.isPlayingAudio = true
        XCTAssertEqual(gate.evaluate(payload: playing, immediate: false, nowMs: 10_200), .skipDuplicate)

        // Streaming partial text throttles behind the 2,000 ms partial floor.
        var streaming = base
        streaming.state.translatedText = "ใกล้ถึงหรือยังครับ"
        XCTAssertEqual(
            gate.evaluate(payload: streaming, immediate: false, nowMs: 10_500),
            .deferTrailing(delayMs: 1_500)
        )
        XCTAssertEqual(
            gate.evaluate(payload: streaming, immediate: false, allowTrailingFlush: true, nowMs: 12_100),
            .sendNow
        )

        // Finalized turn commits flush immediately even mid-interval.
        var finalized = streaming
        finalized.state.isStreamingPartial = false
        XCTAssertEqual(gate.evaluate(payload: finalized, immediate: false, nowMs: 12_150), .sendNow)

        // Structural mute transitions flush immediately.
        var muted = finalized
        muted.state.status = .muted
        XCTAssertEqual(gate.evaluate(payload: muted, immediate: false, nowMs: 12_200), .sendNow)
    }

    @MainActor
    func testCarPlayWidgetSyncControllerThrottlesAndClearsStaleLaunchState() async {
        let written = OSAllocatedUnfairLock<[KhuuSharedWidgetPayload]>(initialState: [])
        let reloads = OSAllocatedUnfairLock<Int>(initialState: 0)
        let stored = OSAllocatedUnfairLock<KhuuSharedWidgetPayload?>(initialState: nil)
        let controller = CarPlayWidgetSyncController(
            writeHandler: { payload in
                written.withLock { $0.append(payload) }
                stored.withLock { $0 = payload }
                return true
            },
            readHandler: { stored.withLock { $0 } },
            reloadHandler: { reloads.withLock { $0 += 1 } }
        )

        let baseSnapshot = makeKhuuCarPlaySnapshot()
        controller.sync(snapshot: baseSnapshot, previousTurn: nil, isSessionActive: true, immediate: true)
        await waitUntil { written.withLock { $0 }.count == 1 && reloads.withLock { $0 } == 1 }
        XCTAssertEqual(written.withLock { $0 }.count, 1)
        XCTAssertEqual(reloads.withLock { $0 }, 1)
        XCTAssertEqual(written.withLock { $0 }.last?.isSessionActive, true)
        XCTAssertEqual(written.withLock { $0 }.last?.state.translatedText, "สถานีอยู่ที่ไหน")

        // Identical content (ignoring updatedAt) is deduplicated with zero writes/reloads.
        controller.sync(snapshot: baseSnapshot, previousTurn: nil, isSessionActive: true, immediate: false)
        let duplicateWrote = await waitUntil(timeoutMs: 120) {
            written.withLock { $0 }.count > 1 || reloads.withLock { $0 } > 1
        }
        XCTAssertFalse(duplicateWrote, "Identical content must be deduplicated")
        XCTAssertEqual(written.withLock { $0 }.count, 1)
        XCTAssertEqual(reloads.withLock { $0 }, 1)

        // Streaming partial text (even in CarPlay) is skipped for WidgetKit reloads; the
        // Live Activity carries streaming partials while the widget updates on finalized turns.
        let partialSnapshot = makeKhuuCarPlaySnapshot(
            translatedText: "สถานีอยู่ที่ไหนครับ",
            isStreamingPartial: true,
            isPlayingAudio: true
        )
        controller.sync(snapshot: partialSnapshot, previousTurn: nil, isSessionActive: true, immediate: false)
        XCTAssertFalse(controller.hasPendingTrailingFlushForTesting)
        let partialWrote = await waitUntil(timeoutMs: 120) {
            written.withLock { $0 }.count > 1 || reloads.withLock { $0 } > 1
        }
        XCTAssertFalse(partialWrote, "Streaming partial must not write or reload WidgetKit")
        XCTAssertEqual(written.withLock { $0 }.count, 1)
        XCTAssertEqual(reloads.withLock { $0 }, 1)

        // Identical content remains deduplicated with zero writes/reloads.
        controller.sync(snapshot: baseSnapshot, previousTurn: nil, isSessionActive: true, immediate: false)
        XCTAssertFalse(controller.hasPendingTrailingFlushForTesting)

        // Mute transition flushes immediately.
        controller.sync(
            snapshot: makeKhuuCarPlaySnapshot(isMuted: true),
            previousTurn: nil,
            isSessionActive: true,
            immediate: false
        )
        await waitUntil { written.withLock { $0 }.count == 2 && reloads.withLock { $0 } == 2 }
        XCTAssertEqual(written.withLock { $0 }.count, 2)
        XCTAssertEqual(written.withLock { $0 }.last?.state.status, .muted)
        XCTAssertEqual(reloads.withLock { $0 }, 2)

        // Ending the session clears active state and stops the heartbeat.
        controller.markSessionEnded(lastSnapshot: baseSnapshot, previousTurn: nil)
        await waitUntil { written.withLock { $0 }.count == 3 && reloads.withLock { $0 } == 3 }
        XCTAssertEqual(written.withLock { $0 }.count, 3)
        XCTAssertEqual(written.withLock { $0 }.last?.isSessionActive, false)
        XCTAssertEqual(reloads.withLock { $0 }, 3)
        XCTAssertFalse(controller.hasActiveHeartbeatForTesting)

        // Stale launch cleanup resets an active payload left behind by a prior crash/force-kill.
        let stalePayload = KhuuSharedWidgetPayload(
            updatedAt: Date(timeIntervalSince1970: 500),
            isSessionActive: true,
            state: makeWidgetContentState()
        )
        let staleStore = OSAllocatedUnfairLock<KhuuSharedWidgetPayload?>(initialState: stalePayload)
        let staleWrites = OSAllocatedUnfairLock<[KhuuSharedWidgetPayload]>(initialState: [])
        let staleReloads = OSAllocatedUnfairLock<Int>(initialState: 0)
        let cleanupController = CarPlayWidgetSyncController(
            writeHandler: { payload in
                staleWrites.withLock { $0.append(payload) }
                staleStore.withLock { $0 = payload }
                return true
            },
            readHandler: { staleStore.withLock { $0 } },
            reloadHandler: { staleReloads.withLock { $0 += 1 } }
        )

        cleanupController.markSessionEndedIfIdle()
        await waitUntil { staleWrites.withLock { $0 }.count == 1 && staleReloads.withLock { $0 } == 1 }
        XCTAssertEqual(staleWrites.withLock { $0 }.count, 1)
        XCTAssertEqual(staleStore.withLock { $0 }?.isSessionActive, false)
        XCTAssertEqual(staleReloads.withLock { $0 }, 1)

        // Already-idle installs are left untouched.
        cleanupController.markSessionEndedIfIdle()
        let idleInstallWrote = await waitUntil(timeoutMs: 120) {
            staleWrites.withLock { $0 }.count > 1 || staleReloads.withLock { $0 } > 1
        }
        XCTAssertFalse(idleInstallWrote, "Already-idle install must be left untouched")
        XCTAssertEqual(staleWrites.withLock { $0 }.count, 1)
        XCTAssertEqual(staleReloads.withLock { $0 }, 1)
    }

    @MainActor
    @discardableResult
    private func waitUntil(
        timeoutMs: Int = 5_000,
        pollMs: Int = 10,
        _ condition: () -> Bool
    ) async -> Bool {
        let deadline = ProcessInfo.processInfo.systemUptime + Double(timeoutMs) / 1_000.0
        while !condition() {
            if ProcessInfo.processInfo.systemUptime >= deadline { return false }
            try? await Task.sleep(for: .milliseconds(pollMs))
        }
        return true
    }

    private func makeWidgetContentState(
        status: KhuuActivityLiveStatus = .listening,
        translatedText: String = "ใกล้ถึงหรือยัง",
        originalText: String = "Are we almost there?",
        isPlayingAudio: Bool = false,
        isStreamingPartial: Bool = false
    ) -> KhuuLiveActivityAttributes.ContentState {
        KhuuLiveActivityAttributes.ContentState(
            status: status,
            sourceLangRaw: "en",
            targetLangRaw: "th",
            partnerLangRaw: "en",
            speakerName: "Sten",
            originalText: originalText,
            translatedText: translatedText,
            phoneticText: "klâi thǔeng rǔe yang",
            toneLabel: "Couple",
            toneRaw: "couple",
            isGathering: false,
            isCarAudio: true,
            isVoiceOutputEnabled: true,
            isPlayingAudio: isPlayingAudio,
            isStreamingPartial: isStreamingPartial,
            turnSequence: 1
        )
    }

    @MainActor
    func testCarPlayWidgetSyncControllerSkipsNonCarStreamingPartialsButDeliversFinalAndLifecycle() async {
        let written = OSAllocatedUnfairLock<[KhuuSharedWidgetPayload]>(initialState: [])
        let reloads = OSAllocatedUnfairLock<Int>(initialState: 0)
        let stored = OSAllocatedUnfairLock<KhuuSharedWidgetPayload?>(initialState: nil)
        let controller = CarPlayWidgetSyncController(
            writeHandler: { payload in
                written.withLock { $0.append(payload) }
                stored.withLock { $0 = payload }
                return true
            },
            readHandler: { stored.withLock { $0 } },
            reloadHandler: { reloads.withLock { $0 += 1 } }
        )

        let base = makeKhuuCarPlaySnapshot(isStreamingPartial: false, isCarAudio: false)
        controller.sync(snapshot: base, previousTurn: nil, isSessionActive: true, immediate: true)
        await waitUntil { written.withLock { $0 }.count == 1 && reloads.withLock { $0 } == 1 }
        XCTAssertEqual(reloads.withLock { $0 }, 1)

        // Streaming partial outside CarPlay must not write/reload or schedule trailing flush.
        let partial = makeKhuuCarPlaySnapshot(
            translatedText: "สถานี",
            isStreamingPartial: true,
            isCarAudio: false
        )
        controller.sync(snapshot: partial, previousTurn: nil, isSessionActive: true, immediate: false)
        try? await Task.sleep(for: .milliseconds(120))
        XCTAssertFalse(controller.hasPendingTrailingFlushForTesting)
        XCTAssertEqual(written.withLock { $0 }.count, 1)
        XCTAssertEqual(reloads.withLock { $0 }, 1)

        // Structural mute while streaming partial still delivers.
        let mutedPartial = makeKhuuCarPlaySnapshot(
            isMuted: true,
            translatedText: "สถานี",
            isStreamingPartial: true,
            isCarAudio: false
        )
        controller.sync(snapshot: mutedPartial, previousTurn: nil, isSessionActive: true, immediate: false)
        await waitUntil { written.withLock { $0 }.count == 2 && reloads.withLock { $0 } == 2 }
        XCTAssertEqual(written.withLock { $0 }.last?.state.status, .muted)

        // Finalized turn commits outside CarPlay still deliver.
        let finalized = makeKhuuCarPlaySnapshot(
            translatedText: "สถานีอยู่ที่ไหนครับ",
            isStreamingPartial: false,
            isCarAudio: false
        )
        controller.sync(snapshot: finalized, previousTurn: nil, isSessionActive: true, immediate: false)
        await waitUntil { written.withLock { $0 }.count == 3 && reloads.withLock { $0 } == 3 }
        XCTAssertEqual(written.withLock { $0 }.last?.state.translatedText, "สถานีอยู่ที่ไหนครับ")

        // Session end still writes the ended payload.
        controller.markSessionEnded(lastSnapshot: finalized, previousTurn: nil)
        await waitUntil { written.withLock { $0 }.count == 4 && reloads.withLock { $0 } == 4 }
        XCTAssertEqual(written.withLock { $0 }.last?.isSessionActive, false)
    }

    @MainActor
    func testLiveActivityControllerSkipsForegroundNonCarStreamingPartials() {
        let controller = LiveActivityController()
        controller.activitiesEnabledProviderForTesting = { true }
        controller.frequentPushesEnabledProviderForTesting = { true }
        let foreground = OSAllocatedUnfairLock<Bool>(initialState: true)
        controller.isAppInForegroundProviderForTesting = { foreground.withLock { $0 } }
        let deliveries = OSAllocatedUnfairLock<[KhuuLiveActivityAttributes.ContentState]>(initialState: [])
        controller.onUpdateSentForTesting = { state, _ in
            deliveries.withLock { $0.append(state) }
        }

        let base = makeKhuuCarPlaySnapshot(isStreamingPartial: false, isCarAudio: false)
        controller.seedActiveActivityForTesting(
            id: "test-1",
            initialState: LiveActivityController.makeContentState(from: base)
        )
        XCTAssertTrue(deliveries.withLock { $0 }.isEmpty)

        // Foreground non-CarPlay streaming partials are skipped with no trailing flush.
        let partial1 = makeKhuuCarPlaySnapshot(
            translatedText: "หนึ่ง",
            isStreamingPartial: true,
            isCarAudio: false
        )
        controller.update(snapshot: partial1)
        let partial2 = makeKhuuCarPlaySnapshot(
            translatedText: "หนึ่งสอง",
            isStreamingPartial: true,
            isCarAudio: false
        )
        controller.update(snapshot: partial2)
        XCTAssertFalse(controller.hasPendingTrailingFlushForTesting)
        XCTAssertTrue(deliveries.withLock { $0 }.isEmpty)

        // Routine finalized turn text churn is skipped too while foregrounded outside CarPlay.
        let finalized = makeKhuuCarPlaySnapshot(
            translatedText: "หนึ่งสองสาม",
            isStreamingPartial: false,
            isCarAudio: false
        )
        controller.update(snapshot: finalized)
        XCTAssertFalse(controller.hasPendingTrailingFlushForTesting)
        XCTAssertTrue(deliveries.withLock { $0 }.isEmpty)

        // Structural status change (muted) while streaming partial still delivers immediately.
        let mutedPartial = makeKhuuCarPlaySnapshot(
            isMuted: true,
            translatedText: "หนึ่งสองสาม",
            isStreamingPartial: true,
            isCarAudio: false
        )
        controller.update(snapshot: mutedPartial)
        XCTAssertEqual(deliveries.withLock { $0 }.count, 1)
        XCTAssertEqual(deliveries.withLock { $0 }.last?.status, .muted)

        // Leaving foreground flushes the exact latest turn to the Lock Screen immediately.
        let backgroundSnapshot = makeKhuuCarPlaySnapshot(
            translatedText: "หนึ่งสองสามสี่",
            isStreamingPartial: false,
            isCarAudio: false
        )
        controller.flushForBackground(snapshot: backgroundSnapshot)
        XCTAssertEqual(deliveries.withLock { $0 }.count, 2)
        XCTAssertEqual(deliveries.withLock { $0 }.last?.translatedText, "หนึ่งสองสามสี่")

        // Backgrounded streaming partials still flow (throttled/trailing path).
        foreground.withLock { $0 = false }
        let bgPartial = makeKhuuCarPlaySnapshot(
            translatedText: "หนึ่งสองสามสี่ห้า",
            isStreamingPartial: true,
            isCarAudio: false
        )
        controller.update(snapshot: bgPartial)
        let backgroundDeliveredOrDeferred = controller.hasPendingTrailingFlushForTesting
            || deliveries.withLock { $0 }.count > 2
        XCTAssertTrue(backgroundDeliveredOrDeferred)

        // CarPlay streaming partials still flow while foregrounded.
        foreground.withLock { $0 = true }
        let carPartial = makeKhuuCarPlaySnapshot(
            translatedText: "หนึ่งสองสามสี่ห้าหก",
            isStreamingPartial: true,
            isCarAudio: true
        )
        controller.update(snapshot: carPartial)
        let carDeliveredOrDeferred = controller.hasPendingTrailingFlushForTesting
            || deliveries.withLock { $0 }.count > 2
        XCTAssertTrue(carDeliveredOrDeferred)
    }


    @MainActor
    func testLiveActivityControllerSkipsForegroundNonCarActiveFlowStatusBouncesButDeliversSignificantChanges() {
        let controller = LiveActivityController()
        controller.activitiesEnabledProviderForTesting = { true }
        controller.frequentPushesEnabledProviderForTesting = { true }
        let foreground = OSAllocatedUnfairLock<Bool>(initialState: true)
        controller.isAppInForegroundProviderForTesting = { foreground.withLock { $0 } }
        let deliveries = OSAllocatedUnfairLock<[KhuuLiveActivityAttributes.ContentState]>(initialState: [])
        controller.onUpdateSentForTesting = { state, _ in
            deliveries.withLock { $0.append(state) }
        }

        let base = makeKhuuCarPlaySnapshot(
            originalText: "Where is the station?",
            translatedText: "สถานีอยู่ที่ไหน",
            isStreamingPartial: false,
            isCarAudio: false
        )
        controller.seedActiveActivityForTesting(
            id: "test-flow",
            initialState: LiveActivityController.makeContentState(from: base)
        )

        // `.listening ↔ .translating` and `.speaking` active-flow flips are soft even when
        // the snapshot is finalized (isStreamingPartial == false).
        let translating = makeKhuuCarPlaySnapshot(
            originalText: "Where is the station?",
            translatedText: "สถานีอยู่ที่ไหน",
            isStreamingPartial: false,
            status: .translating,
            isCarAudio: false
        )
        controller.update(snapshot: translating)
        let speaking = makeKhuuCarPlaySnapshot(
            originalText: "Where is the station?",
            translatedText: "สถานีอยู่ที่ไหน",
            isStreamingPartial: false,
            status: .speaking,
            isCarAudio: false
        )
        controller.update(snapshot: speaking)
        XCTAssertFalse(controller.hasPendingTrailingFlushForTesting)
        XCTAssertTrue(deliveries.withLock { $0 }.isEmpty)

        // Playback flag flips alone are also soft while foregrounded outside CarPlay.
        let playing = makeKhuuCarPlaySnapshot(
            originalText: "Where is the station?",
            translatedText: "สถานีอยู่ที่ไหน",
            isStreamingPartial: false,
            isPlayingAudio: true,
            isCarAudio: false
        )
        controller.update(snapshot: playing)
        XCTAssertTrue(deliveries.withLock { $0 }.isEmpty)

        // Routine finalized turn text churn is skipped too while foregrounded outside CarPlay.
        let finalized = makeKhuuCarPlaySnapshot(
            originalText: "Where is the station?",
            translatedText: "สถานีอยู่ที่ไหนครับ",
            isStreamingPartial: false,
            status: .translating,
            isCarAudio: false
        )
        controller.update(snapshot: finalized)
        XCTAssertFalse(controller.hasPendingTrailingFlushForTesting)
        XCTAssertTrue(deliveries.withLock { $0 }.isEmpty)

        // Leaving foreground flushes the exact latest finalized turn immediately.
        controller.flushForBackground(snapshot: finalized)
        XCTAssertEqual(deliveries.withLock { $0 }.count, 1)
        XCTAssertEqual(deliveries.withLock { $0 }.last?.translatedText, "สถานีอยู่ที่ไหนครับ")

        // Mute status changes remain significant while foregrounded.
        let muted = makeKhuuCarPlaySnapshot(
            isMuted: true,
            originalText: "Where is the station?",
            translatedText: "สถานีอยู่ที่ไหนครับ",
            isStreamingPartial: false,
            isCarAudio: false
        )
        controller.update(snapshot: muted)
        XCTAssertEqual(deliveries.withLock { $0 }.count, 2)
        XCTAssertEqual(deliveries.withLock { $0 }.last?.status, .muted)

        // Backgrounded active-flow updates still flow.
        foreground.withLock { $0 = false }
        let backgrounded = makeKhuuCarPlaySnapshot(
            originalText: "Where is the station?",
            translatedText: "สถานีอยู่ที่ไหนครับ",
            isStreamingPartial: false,
            status: .translating,
            isCarAudio: false
        )
        controller.update(snapshot: backgrounded)
        XCTAssertEqual(deliveries.withLock { $0 }.count, 3)
        XCTAssertEqual(deliveries.withLock { $0 }.last?.status, .translating)

        // CarPlay active-flow updates still flow while foregrounded.
        foreground.withLock { $0 = true }
        let carPlay = makeKhuuCarPlaySnapshot(
            originalText: "Where is the station?",
            translatedText: "สถานีอยู่ที่ไหนครับ",
            isStreamingPartial: false,
            status: .translating,
            isCarAudio: true
        )
        controller.update(snapshot: carPlay)
        XCTAssertEqual(deliveries.withLock { $0 }.count, 4)
        XCTAssertEqual(deliveries.withLock { $0 }.last?.isCarAudio, true)

        // Reconnect status transitions remain significant while foregrounded outside CarPlay.
        let reconnecting = makeKhuuCarPlaySnapshot(
            originalText: "Where is the station?",
            translatedText: "สถานีอยู่ที่ไหนครับ",
            isStreamingPartial: false,
            status: .reconnecting,
            isCarAudio: false
        )
        controller.update(snapshot: reconnecting)
        XCTAssertEqual(deliveries.withLock { $0 }.count, 5)
        XCTAssertEqual(deliveries.withLock { $0 }.last?.status, .reconnecting)
    }

    @MainActor
    func testCarPlayWidgetSyncControllerSkipsNonCarActiveFlowStatusBouncesButDeliversMuteFinalAndEnd() async {
        let written = OSAllocatedUnfairLock<[KhuuSharedWidgetPayload]>(initialState: [])
        let reloads = OSAllocatedUnfairLock<Int>(initialState: 0)
        let stored = OSAllocatedUnfairLock<KhuuSharedWidgetPayload?>(initialState: nil)
        let controller = CarPlayWidgetSyncController(
            writeHandler: { payload in
                written.withLock { $0.append(payload) }
                stored.withLock { $0 = payload }
                return true
            },
            readHandler: { stored.withLock { $0 } },
            reloadHandler: { reloads.withLock { $0 += 1 } }
        )

        let base = makeKhuuCarPlaySnapshot(
            originalText: "Where is the station?",
            translatedText: "สถานีอยู่ที่ไหน",
            isStreamingPartial: false,
            isCarAudio: false
        )
        controller.sync(snapshot: base, previousTurn: nil, isSessionActive: true, immediate: true)
        await waitUntil { written.withLock { $0 }.count == 1 && reloads.withLock { $0 } == 1 }
        XCTAssertEqual(written.withLock { $0 }.count, 1)

        // `.listening ↔ .translating` and `.speaking` status bounces outside CarPlay are
        // active-flow noise even when the snapshot is finalized.
        let translating = makeKhuuCarPlaySnapshot(
            originalText: "Where is the station?",
            translatedText: "สถานีอยู่ที่ไหน",
            isStreamingPartial: false,
            status: .translating,
            isCarAudio: false
        )
        controller.sync(snapshot: translating, previousTurn: nil, isSessionActive: true, immediate: false)
        let speaking = makeKhuuCarPlaySnapshot(
            originalText: "Where is the station?",
            translatedText: "สถานีอยู่ที่ไหน",
            isStreamingPartial: false,
            status: .speaking,
            isCarAudio: false
        )
        controller.sync(snapshot: speaking, previousTurn: nil, isSessionActive: true, immediate: false)
        try? await Task.sleep(for: .milliseconds(120))
        XCTAssertFalse(controller.hasPendingTrailingFlushForTesting)
        XCTAssertEqual(written.withLock { $0 }.count, 1)
        XCTAssertEqual(reloads.withLock { $0 }, 1)

        // Finalized turn commits still deliver.
        let finalized = makeKhuuCarPlaySnapshot(
            originalText: "Where is the station?",
            translatedText: "สถานีอยู่ที่ไหนครับ",
            isStreamingPartial: false,
            isCarAudio: false
        )
        controller.sync(snapshot: finalized, previousTurn: nil, isSessionActive: true, immediate: false)
        await waitUntil { written.withLock { $0 }.count == 2 && reloads.withLock { $0 } == 2 }
        XCTAssertEqual(written.withLock { $0 }.last?.state.translatedText, "สถานีอยู่ที่ไหนครับ")

        // Mute transitions still deliver.
        let muted = makeKhuuCarPlaySnapshot(
            isMuted: true,
            originalText: "Where is the station?",
            translatedText: "สถานีอยู่ที่ไหนครับ",
            isStreamingPartial: false,
            isCarAudio: false
        )
        controller.sync(snapshot: muted, previousTurn: nil, isSessionActive: true, immediate: false)
        await waitUntil { written.withLock { $0 }.count == 3 && reloads.withLock { $0 } == 3 }
        XCTAssertEqual(written.withLock { $0 }.last?.state.status, .muted)

        // Session end still writes the ended payload.
        controller.markSessionEnded(lastSnapshot: finalized, previousTurn: nil)
        await waitUntil { written.withLock { $0 }.count == 4 && reloads.withLock { $0 } == 4 }
        XCTAssertEqual(written.withLock { $0 }.last?.isSessionActive, false)
    }

    @MainActor
    func testCarPlayWidgetSyncControllerSkipsCarPlayStreamingPartialsAndShieldsCarFinalizedBudget() async {
        let written = OSAllocatedUnfairLock<[KhuuSharedWidgetPayload]>(initialState: [])
        let reloads = OSAllocatedUnfairLock<Int>(initialState: 0)
        let stored = OSAllocatedUnfairLock<KhuuSharedWidgetPayload?>(initialState: nil)
        let controller = CarPlayWidgetSyncController(
            writeHandler: { payload in
                written.withLock { $0.append(payload) }
                stored.withLock { $0 = payload }
                return true
            },
            readHandler: { stored.withLock { $0 } },
            reloadHandler: { reloads.withLock { $0 += 1 } },
            carFinalizedMinIntervalMs: 5_000
        )

        let base = makeKhuuCarPlaySnapshot(
            translatedText: "สถานีอยู่ที่ไหน",
            isStreamingPartial: false,
            isCarAudio: true
        )
        controller.sync(snapshot: base, previousTurn: nil, isSessionActive: true, immediate: true)
        await waitUntil { written.withLock { $0 }.count == 1 && reloads.withLock { $0 } == 1 }
        XCTAssertEqual(reloads.withLock { $0 }, 1)

        // `.listening ↔ .translating` bounces and streaming partials never spend a WidgetKit
        // reload even while `isCarAudio == true`.
        for (idx, partialText) in ["สถานี", "สถานีอยู่", "สถานีอยู่ที่"].enumerated() {
            controller.sync(
                snapshot: makeKhuuCarPlaySnapshot(
                    translatedText: partialText,
                    isStreamingPartial: true,
                    status: idx.isMultiple(of: 2) ? .translating : .listening,
                    isCarAudio: true
                ),
                previousTurn: nil,
                isSessionActive: true,
                immediate: false
            )
        }
        try? await Task.sleep(for: .milliseconds(120))
        XCTAssertFalse(controller.hasPendingTrailingFlushForTesting)
        XCTAssertEqual(written.withLock { $0 }.count, 1)
        XCTAssertEqual(reloads.withLock { $0 }, 1)

        // Finalized turn inside the 5s budget window writes JSON without a chronod reload.
        let finalized = makeKhuuCarPlaySnapshot(
            translatedText: "สถานีอยู่ที่ไหนครับ",
            isStreamingPartial: false,
            status: .translating,
            isCarAudio: true
        )
        controller.sync(snapshot: finalized, previousTurn: nil, isSessionActive: true, immediate: false)
        await waitUntil { written.withLock { $0 }.count == 2 }
        try? await Task.sleep(for: .milliseconds(40))
        XCTAssertEqual(written.withLock { $0 }.last?.state.translatedText, "สถานีอยู่ที่ไหนครับ")
        XCTAssertEqual(reloads.withLock { $0 }, 1)

        // Mute transitions always reload immediately despite the CarPlay finalized floor.
        let muted = makeKhuuCarPlaySnapshot(
            isMuted: true,
            translatedText: "สถานีอยู่ที่ไหนครับ",
            isStreamingPartial: false,
            isCarAudio: true
        )
        controller.sync(snapshot: muted, previousTurn: nil, isSessionActive: true, immediate: false)
        await waitUntil { written.withLock { $0 }.count == 3 && reloads.withLock { $0 } == 2 }
        XCTAssertEqual(written.withLock { $0 }.last?.state.status, .muted)
        XCTAssertEqual(reloads.withLock { $0 }, 2)

        // Reconnect transitions always reload immediately too.
        let reconnecting = makeKhuuCarPlaySnapshot(
            translatedText: "สถานีอยู่ที่ไหนครับ",
            isStreamingPartial: false,
            status: .reconnecting,
            isCarAudio: true
        )
        controller.sync(snapshot: reconnecting, previousTurn: nil, isSessionActive: true, immediate: false)
        await waitUntil { written.withLock { $0 }.count == 4 && reloads.withLock { $0 } == 3 }
        XCTAssertEqual(written.withLock { $0 }.last?.state.status, .reconnecting)
        XCTAssertEqual(reloads.withLock { $0 }, 3)

        // Session end always reloads.
        controller.markSessionEnded(lastSnapshot: finalized, previousTurn: nil)
        await waitUntil { written.withLock { $0 }.count == 5 && reloads.withLock { $0 } == 4 }
        XCTAssertEqual(written.withLock { $0 }.last?.isSessionActive, false)
        XCTAssertEqual(reloads.withLock { $0 }, 4)
    }

    @MainActor
    func testCarPlayWidgetSyncControllerCarFinalizedFloorReloadsAfterInterval() async {
        let written = OSAllocatedUnfairLock<[KhuuSharedWidgetPayload]>(initialState: [])
        let reloads = OSAllocatedUnfairLock<Int>(initialState: 0)
        let stored = OSAllocatedUnfairLock<KhuuSharedWidgetPayload?>(initialState: nil)
        let controller = CarPlayWidgetSyncController(
            writeHandler: { payload in
                written.withLock { $0.append(payload) }
                stored.withLock { $0 = payload }
                return true
            },
            readHandler: { stored.withLock { $0 } },
            reloadHandler: { reloads.withLock { $0 += 1 } },
            carFinalizedMinIntervalMs: 750
        )

        let base = makeKhuuCarPlaySnapshot(
            translatedText: "สถานีอยู่ที่ไหน",
            isStreamingPartial: false,
            isCarAudio: true
        )
        let finalized1 = makeKhuuCarPlaySnapshot(
            translatedText: "สถานีอยู่ที่ไหนครับ",
            isStreamingPartial: false,
            isCarAudio: true
        )
        let finalized2 = makeKhuuCarPlaySnapshot(
            translatedText: "สถานีอยู่ที่ไหนครับผม",
            isStreamingPartial: false,
            isCarAudio: true
        )

        controller.sync(snapshot: base, previousTurn: nil, isSessionActive: true, immediate: true)
        await waitUntil { written.withLock { $0 }.count == 1 && reloads.withLock { $0 } == 1 }
        controller.sync(snapshot: finalized1, previousTurn: nil, isSessionActive: true, immediate: false)
        let wroteFinalized1 = await waitUntil { written.withLock { $0 }.count == 2 }
        XCTAssertTrue(wroteFinalized1, "First finalized turn must write JSON")
        XCTAssertEqual(reloads.withLock { $0 }, 1)

        let floorStart = ProcessInfo.processInfo.systemUptime
        let floorElapsed = await waitUntil(timeoutMs: 2_000) {
            ProcessInfo.processInfo.systemUptime - floorStart >= 0.85
        }
        XCTAssertTrue(floorElapsed, "carFinalizedMinIntervalMs floor must elapse")
        controller.sync(snapshot: finalized2, previousTurn: nil, isSessionActive: true, immediate: false)
        let reloadedAfterFloor = await waitUntil { written.withLock { $0 }.count == 3 && reloads.withLock { $0 } == 2 }
        XCTAssertTrue(reloadedAfterFloor, "Finalized turn after interval floor must reload")
        XCTAssertEqual(written.withLock { $0 }.last?.state.translatedText, "สถานีอยู่ที่ไหนครับผม")
        XCTAssertEqual(reloads.withLock { $0 }, 2)
    }

    func testLiveActivityUpdateGateDefersLatePhoneticOnlyUpdateAfterFinalizedTurn() {
        var gate = LiveActivityUpdateGate(minPartialIntervalMs: 1_200)
        var base = KhuuLiveActivityAttributes.ContentState(
            status: .listening,
            sourceLangRaw: "en",
            targetLangRaw: "th",
            partnerLangRaw: "en",
            speakerName: "Sten",
            originalText: "Hello",
            translatedText: "สวัสดี",
            phoneticText: "",
            toneLabel: "Couple",
            toneRaw: "couple",
            isGathering: false,
            isCarAudio: true,
            isVoiceOutputEnabled: true,
            isPlayingAudio: false,
            isStreamingPartial: false,
            turnSequence: 1
        )
        XCTAssertEqual(gate.evaluate(state: base, immediate: false, nowMs: 1_000), .sendNow)

        // Phonetic enrichment arriving shortly after the finalized turn is deferred behind
        // the partial interval instead of forcing an immediate duplicate ActivityKit push.
        var phoneticOnly = base
        phoneticOnly.phoneticText = "sà-wàt-dii"
        if case .deferTrailing(let delayMs) = gate.evaluate(state: phoneticOnly, immediate: false, nowMs: 1_450) {
            XCTAssertEqual(delayMs, 750, accuracy: 1)
        } else {
            XCTFail("Expected late phonetic-only update to defer behind the partial interval")
        }

        // The trailing flush coalesces a single update once the floor elapses.
        XCTAssertEqual(
            gate.evaluate(state: phoneticOnly, immediate: false, allowTrailingFlush: true, nowMs: 2_200),
            .sendNow
        )

        // A genuine new turn still delivers immediately even mid-interval.
        var newTurn = base
        newTurn.turnSequence = 2
        newTurn.originalText = "Thank you"
        newTurn.translatedText = "ขอบคุณ"
        XCTAssertEqual(gate.evaluate(state: newTurn, immediate: false, nowMs: 2_250), .sendNow)

        // Structural status transitions (mute) still deliver immediately.
        var muted = newTurn
        muted.status = .muted
        XCTAssertEqual(gate.evaluate(state: muted, immediate: false, nowMs: 2_260), .sendNow)
    }

    @MainActor
    func testLiveActivityControllerDefersLatePhoneticOnlyUpdateAndCoalescesAfterFinalizedTurn() {
        let controller = LiveActivityController()
        controller.activitiesEnabledProviderForTesting = { true }
        controller.frequentPushesEnabledProviderForTesting = { true }
        let foreground = OSAllocatedUnfairLock<Bool>(initialState: true)
        controller.isAppInForegroundProviderForTesting = { foreground.withLock { $0 } }
        let deliveries = OSAllocatedUnfairLock<[KhuuLiveActivityAttributes.ContentState]>(initialState: [])
        controller.onUpdateSentForTesting = { state, _ in
            deliveries.withLock { $0.append(state) }
        }

        let base = makeKhuuCarPlaySnapshot(
            originalText: "Where is the station?",
            translatedText: "สถานีอยู่ที่ไหน",
            phoneticText: "sà-thǎa-nii yùu thîi nǎi",
            isStreamingPartial: false,
            isCarAudio: true
        )
        controller.seedActiveActivityForTesting(
            id: "test-phonetic",
            initialState: LiveActivityController.makeContentState(from: base)
        )

        // Late phonetic-only enrichment (same turn/texts, non-immediate) arriving right after
        // the finalized turn must defer instead of firing a duplicate ActivityKit push.
        let phoneticOnly = makeKhuuCarPlaySnapshot(
            originalText: "Where is the station?",
            translatedText: "สถานีอยู่ที่ไหน",
            phoneticText: "sà-thǎa-nii yùu thîi nǎi khrap",
            isStreamingPartial: false,
            isCarAudio: true
        )
        controller.update(snapshot: phoneticOnly, immediate: false)
        XCTAssertTrue(deliveries.withLock { $0 }.isEmpty)
        XCTAssertTrue(controller.hasPendingTrailingFlushForTesting)

        // A genuine new turn still delivers immediately and cancels the deferred phonetic flush.
        let newTurn = makeKhuuCarPlaySnapshot(
            originalText: "Thank you",
            translatedText: "ขอบคุณ",
            phoneticText: "",
            isStreamingPartial: false,
            isCarAudio: true
        )
        controller.update(snapshot: newTurn, immediate: false)
        XCTAssertEqual(deliveries.withLock { $0 }.count, 1)
        XCTAssertEqual(deliveries.withLock { $0 }.last?.translatedText, "ขอบคุณ")
        XCTAssertFalse(controller.hasPendingTrailingFlushForTesting)

        // Structural transitions (mute) still deliver immediately.
        let muted = makeKhuuCarPlaySnapshot(
            isMuted: true,
            originalText: "Thank you",
            translatedText: "ขอบคุณ",
            phoneticText: "",
            isStreamingPartial: false,
            isCarAudio: true
        )
        controller.update(snapshot: muted, immediate: false)
        XCTAssertEqual(deliveries.withLock { $0 }.count, 2)
        XCTAssertEqual(deliveries.withLock { $0 }.last?.status, .muted)
    }

}
