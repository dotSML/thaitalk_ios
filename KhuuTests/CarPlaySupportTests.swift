import KhuuCore
import AVFAudio
import Foundation
import MediaPlayer
import UIKit
import XCTest
@testable import Khuu

final class CarPlaySupportTests: XCTestCase {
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
        XCTAssertTrue(idle.nowPlayingAlbum.contains("CarPlay"))
        XCTAssertTrue(idle.nowPlayingAlbum.contains("Couple"))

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
        XCTAssertEqual(completed.nowPlayingTitle, "ใกล้ถึงหรือยัง")
        XCTAssertTrue(completed.nowPlayingArtist.contains("klâi thǔeng rǔe yang"))
        XCTAssertTrue(completed.nowPlayingArtist.contains("Are we almost there?"))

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
        XCTAssertTrue(muted.nowPlayingTitle.contains("Muted"))
        XCTAssertEqual(muted.nowPlayingArtist, "ใกล้ถึงหรือยัง")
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

        var laterPartial = baseState
        laterPartial.translatedText = "ไปกันเถอะ"
        XCTAssertEqual(gate.evaluate(state: laterPartial, immediate: false, nowMs: 1_700), .sendNow)
    }

    func testNowPlayingCardRendererProducesCrispDefaultAndCustomScaledImages() {
        var settings = UserSettings()
        settings.showPhonetics = true
        let turn = ConversationTurn(
            speaker: .en,
            sourceLang: .en,
            targetLang: .th,
            originalText: "Let's stop for iced coffee",
            translatedText: "แวะซื้อกาแฟเย็นกันไหม",
            phonetic: "wáe súe kaa-fae yen kan mái",
            tone: .couple
        )

        let activeSnap = CarPlaySurfaceSnapshot.build(
            liveState: .listening,
            isMicMuted: false,
            isPlayingLiveAudio: true,
            settings: settings,
            activeTurns: [],
            turns: [turn],
            isCarAudio: true,
            carPortName: "CarPlay"
        )
        let activeImage = NowPlayingCardRenderer.renderCardImage(for: activeSnap)
        XCTAssertEqual(activeImage.size, CGSize(width: 600, height: 600))
        XCTAssertNotNil(activeImage.cgImage)

        let smallImage = NowPlayingCardRenderer.renderCardImage(for: activeSnap, size: CGSize(width: 300, height: 300))
        XCTAssertEqual(smallImage.size, CGSize(width: 300, height: 300))
        XCTAssertNotNil(smallImage.cgImage)

        let largeImage = NowPlayingCardRenderer.renderCardImage(for: activeSnap, size: CGSize(width: 900, height: 900))
        XCTAssertEqual(largeImage.size, CGSize(width: 900, height: 900))
        XCTAssertNotNil(largeImage.cgImage)
    }

    private struct SendableArtworkBox: @unchecked Sendable {
        let artwork: MPMediaItemArtwork
    }

    func testNowPlayingArtworkRequestHandlerIsSafeOffMainActor() async {
        let box = await MainActor.run {
            let snap = CarPlaySurfaceSnapshot.build(
                liveState: .listening,
                isMicMuted: false,
                isPlayingLiveAudio: false,
                settings: UserSettings(),
                activeTurns: [],
                turns: [],
                isCarAudio: true,
                carPortName: "CarPlay"
            )
            let image = NowPlayingCardRenderer.renderCardImage(for: snap)
            return SendableArtworkBox(artwork: NowPlayingSessionController.makeArtwork(image: image))
        }
        let fetchedSize: CGSize? = await withCheckedContinuation { continuation in
            DispatchQueue.global(qos: .userInitiated).async {
                let fetched = box.artwork.image(at: CGSize(width: 600, height: 600))
                continuation.resume(returning: fetched?.size)
            }
        }
        XCTAssertEqual(fetchedSize, CGSize(width: 600, height: 600))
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
        XCTAssertEqual(received, [.toggleMute, .replayLast, .stopLive])

        // Idle/cold in-process session declines the action so intents can clear orphaned activities.
        bus.onAction = { _ in false }
        XCTAssertFalse(bus.dispatch(.toggleMute))
        XCTAssertFalse(bus.dispatch(.replayLast))
        XCTAssertFalse(bus.dispatch(.stopLive))

        bus.onAction = nil
        XCTAssertFalse(bus.dispatch(.stopLive))
    }

    @MainActor
    func testNowPlayingArtworkSingleFlightThrottlesRapidPartialTokenBursts() async {
        let controller = NowPlayingSessionController()
        controller.isEnabled = true
        defer { controller.deactivate() }

        let snapshot = CarPlaySurfaceSnapshot(
            status: .translating,
            isMuted: false,
            isPlayingAudio: false,
            sourceLang: .en,
            targetLang: .th,
            partnerLang: .en,
            speakerName: "Sten",
            originalText: "Hello",
            translatedText: "กำลังแปล",
            phoneticText: "",
            tone: .couple,
            isGathering: false,
            isCarAudio: true,
            carPortName: "CarPlay",
            isVoiceOutputEnabled: true,
            isStreamingPartial: true,
            turnSequence: 1
        )
        controller.activate(snapshot: snapshot)

        for idx in 0..<20 {
            let next = CarPlaySurfaceSnapshot(
                status: .translating,
                isMuted: false,
                isPlayingAudio: false,
                sourceLang: .en,
                targetLang: .th,
                partnerLang: .en,
                speakerName: "Sten",
                originalText: "Hello",
                translatedText: "กำลังแปล \(idx)",
                phoneticText: "",
                tone: .couple,
                isGathering: false,
                isCarAudio: true,
                carPortName: "CarPlay",
                isVoiceOutputEnabled: true,
                isStreamingPartial: true,
                turnSequence: idx + 2
            )
            controller.update(snapshot: next)
            try? await Task.sleep(for: .milliseconds(10))
        }

        XCTAssertLessThanOrEqual(controller.artworkRenderLaunchCount, 3)
    }
}
