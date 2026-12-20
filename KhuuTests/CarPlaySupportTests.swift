import KhuuCore
import CarPlay
import Foundation
import MediaPlayer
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

        var minorPartial = baseState
        minorPartial.translatedText = "ไปกันเถอะ"
        if case .deferTrailing(let delayMs) = gate.evaluate(state: minorPartial, immediate: false, nowMs: 1_700) {
            XCTAssertEqual(delayMs, 120, accuracy: 1)
        } else {
            XCTFail("Expected sub-16-char partial delta to defer trailing flush")
        }

        var laterPartial = baseState
        laterPartial.translatedText = "ไปกันเถอะครับเราจะไปเที่ยวทะเลกันวันนี้เลยนะ"
        XCTAssertEqual(gate.evaluate(state: laterPartial, immediate: false, nowMs: 1_700), .sendNow)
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
        try? await Task.sleep(for: .milliseconds(200))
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
                turnSequence: 1
            )
            controller.update(snapshot: next)
            try? await Task.sleep(for: .milliseconds(10))
        }

        XCTAssertLessThanOrEqual(controller.artworkRenderLaunchCount, 3)
    }

    private func makeKhuuCarPlaySnapshot(
        isMuted: Bool = false,
        originalText: String = "Where is the station?",
        translatedText: String = "สถานีอยู่ที่ไหน",
        phoneticText: String = "sà-thǎa-nii yùu thîi nǎi",
        isStreamingPartial: Bool = false
    ) -> CarPlaySurfaceSnapshot {
        CarPlaySurfaceSnapshot(
            status: isMuted ? .muted : .listening,
            isMuted: isMuted,
            isPlayingAudio: false,
            sourceLang: .en,
            targetLang: .th,
            partnerLang: .en,
            speakerName: "Sten",
            originalText: originalText,
            translatedText: translatedText,
            phoneticText: phoneticText,
            tone: .couple,
            isGathering: false,
            isCarAudio: true,
            carPortName: "CarPlay",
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
        XCTAssertEqual(active.items[0].title, "สถานีอยู่ที่ไหน")
        XCTAssertEqual(active.items[0].detail, "Sten: Where is the station?")
        XCTAssertEqual(active.items[1].title, "Pronunciation")
        XCTAssertEqual(active.items[1].detail, "sà-thǎa-nii yùu thîi nǎi")
        XCTAssertTrue(active.items[2].detail.contains("Listening"))
        XCTAssertTrue(active.items[2].detail.contains("EN → ไทย"))
        XCTAssertTrue(active.items[2].detail.contains("Couple"))
        XCTAssertEqual(active.buttons.map(\.action), [.toggleMute, .replay, .stop])
        XCTAssertEqual(active.buttons.map(\.title), ["Mute", "Replay", "Stop"])
        XCTAssertEqual(active.buttons.map(\.style), [.normal, .normal, .cancel])

        let muted = KhuuCarPlayContentBuilder.liveContent(
            snapshot: makeKhuuCarPlaySnapshot(isMuted: true),
            isSessionActive: true
        )
        XCTAssertEqual(muted.buttons.first?.action, .toggleMute)
        XCTAssertEqual(muted.buttons.first?.title, "Unmute")
        XCTAssertTrue(muted.items.last?.detail.contains("Muted") == true)

        let empty = KhuuCarPlayContentBuilder.liveContent(
            snapshot: makeKhuuCarPlaySnapshot(originalText: "", translatedText: "", phoneticText: ""),
            isSessionActive: true
        )
        XCTAssertEqual(empty.items.count, 2)
        XCTAssertEqual(empty.buttons.map(\.action), [.toggleMute, .stop])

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

        try? await Task.sleep(for: .milliseconds(900))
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
        XCTAssertEqual(liveTemplate.items.first?.title, "สถานีอยู่ที่ไหน")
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
        XCTAssertEqual(detailTemplate.items.first?.title, "Thank you")
        XCTAssertEqual(detailTemplate.items.count, 3)
    }
}
