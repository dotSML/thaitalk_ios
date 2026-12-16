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

    func testAutoCarAudioSwitchTransitionsAndManualOverride() {
        // Connect CarPlay while on Tabletop -> switches to .carAudio and saves .tabletopSpeakerphone
        let onConnect = CarAudioAutoSwitchTransition.resolve(
            activeProfile: .tabletopSpeakerphone,
            savedPreCarProfile: nil,
            isCarConnected: true,
            autoSwitchEnabled: true,
            userOverrodeInCar: false
        )
        XCTAssertEqual(onConnect.targetProfile, .carAudio)
        XCTAssertEqual(onConnect.savedPreCarProfile, .tabletopSpeakerphone)

        // Stay connected -> no redundant switch, keeps saved profile
        let steady = CarAudioAutoSwitchTransition.resolve(
            activeProfile: .carAudio,
            savedPreCarProfile: .tabletopSpeakerphone,
            isCarConnected: true,
            autoSwitchEnabled: true,
            userOverrodeInCar: false
        )
        XCTAssertNil(steady.targetProfile)
        XCTAssertEqual(steady.savedPreCarProfile, .tabletopSpeakerphone)

        // Disconnect CarPlay -> restores saved .tabletopSpeakerphone
        let onDisconnect = CarAudioAutoSwitchTransition.resolve(
            activeProfile: .carAudio,
            savedPreCarProfile: .tabletopSpeakerphone,
            isCarConnected: false,
            autoSwitchEnabled: true,
            userOverrodeInCar: false
        )
        XCTAssertEqual(onDisconnect.targetProfile, .tabletopSpeakerphone)
        XCTAssertNil(onDisconnect.savedPreCarProfile)

        // User manually picked earbuds while in car -> do not fight their choice
        let overridden = CarAudioAutoSwitchTransition.resolve(
            activeProfile: .headsetEarbuds,
            savedPreCarProfile: nil,
            isCarConnected: true,
            autoSwitchEnabled: true,
            userOverrodeInCar: true
        )
        XCTAssertNil(overridden.targetProfile)

        // Auto-switch disabled -> no-op
        let disabled = CarAudioAutoSwitchTransition.resolve(
            activeProfile: .tabletopSpeakerphone,
            savedPreCarProfile: nil,
            isCarConnected: true,
            autoSwitchEnabled: false,
            userOverrodeInCar: false
        )
        XCTAssertNil(disabled.targetProfile)
    }

    func testCarPlaySurfaceSnapshotBuildsIdleStreamingAndCompletedStates() {
        var settings = UserSettings()
        settings.partnerLanguage = .en
        settings.enSpeakerName = "Sten"
        settings.thSpeakerName = "May"
        settings.defaultTone = .couple
        settings.showPhonetics = true

        // 1. Idle listening state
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

        // 2. Streaming partial turn overrides previous history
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

        // 3. Finalized turn with phonetics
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

        // 4. Muted state surfaces clear pause prompt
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

    func testLiveActivityContentStatePayloadStaysWellUnder4KBLimit() throws {
        var settings = UserSettings()
        settings.showPhonetics = true
        settings.defaultTone = .polite
        let veryLong = String(repeating: "กำลังขับรถไปสนามบินสุวรรณภูมิ ", count: 40)
        let turn = ConversationTurn(
            speaker: .th,
            sourceLang: .th,
            targetLang: .en,
            originalText: veryLong,
            translatedText: String(repeating: "We are driving to Suvarnabhumi Airport right now. ", count: 30),
            phonetic: String(repeating: "kam-lang khap rot ", count: 40),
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

        // Apple ActivityKit hard cap is 4096 bytes; sanitized Khuu payloads stay compact.
        XCTAssertLessThan(encoded.count, 1800)
        XCTAssertLessThanOrEqual(contentState.originalText.count, 140)
        XCTAssertLessThanOrEqual(contentState.translatedText.count, 180)
        XCTAssertLessThanOrEqual(contentState.phoneticText.count, 140)
        XCTAssertEqual(contentState.directionBadge, "ไทย → EN")
        XCTAssertEqual(contentState.toneSystemImage, "checkmark.seal.fill")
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

        // Immediate update (e.g. turnComplete / mute) bypasses throttle
        var finalState = nextPartial
        finalState.isStreamingPartial = false
        XCTAssertEqual(gate.evaluate(state: finalState, immediate: true, nowMs: 1_200), .sendNow)

        // After interval elapses, another streaming partial sends immediately
        var laterPartial = baseState
        laterPartial.translatedText = "ไปกันเถอะ"
        XCTAssertEqual(gate.evaluate(state: laterPartial, immediate: false, nowMs: 1_700), .sendNow)
    }

    @MainActor
    func testNowPlayingCardRendererProducesCrispSquareImages() {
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

        let idleSnap = CarPlaySurfaceSnapshot.build(
            liveState: .listening,
            isMicMuted: false,
            isPlayingLiveAudio: false,
            settings: settings,
            activeTurns: [],
            turns: [],
            isCarAudio: false,
            carPortName: nil
        )
        let idleImage = NowPlayingCardRenderer.renderCardImage(for: idleSnap)
        XCTAssertEqual(idleImage.size, CGSize(width: 600, height: 600))
    }

    private struct SendableArtworkBox: @unchecked Sendable {
        let artwork: MPMediaItemArtwork
    }

    /// Regression test for Swift 6 `_swift_task_checkIsolatedSwift` SIGTRAP crash when
    /// `MPNowPlayingInfoCenter` invokes `MPMediaItemArtwork`'s request handler on a background queue.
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
        }
        bus.dispatch(.toggleMute)
        bus.dispatch(.replayLast)
        bus.dispatch(.stopLive)

        XCTAssertEqual(received, [.toggleMute, .replayLast, .stopLive])
    }
}
