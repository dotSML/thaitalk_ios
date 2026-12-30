import AVFAudio
import AudioToolbox
import Foundation
import KhuuCore
import os
import XCTest
@testable import Khuu

private struct FarFieldDataSourceStub {
    let dataSourceName: String
    let orientation: AVAudioSession.Orientation?
    let location: AVAudioSession.Location?
}

private final class AudioHardeningCounter: @unchecked Sendable {
    private let lock = OSAllocatedUnfairLock(uncheckedState: 0)

    var value: Int {
        lock.withLockUnchecked { $0 }
    }

    func increment() {
        lock.withLockUnchecked { $0 += 1 }
    }
}

private final class AudioHardeningBoolBox: @unchecked Sendable {
    private let lock: OSAllocatedUnfairLock<Bool>

    init(_ value: Bool) {
        lock = OSAllocatedUnfairLock(uncheckedState: value)
    }

    var value: Bool {
        get { lock.withLockUnchecked { $0 } }
        set { lock.withLockUnchecked { $0 = newValue } }
    }
}

private final class AudioHardeningDoubleBox: @unchecked Sendable {
    private let lock: OSAllocatedUnfairLock<Double>

    init(_ value: Double) {
        lock = OSAllocatedUnfairLock(uncheckedState: value)
    }

    var value: Double {
        get { lock.withLockUnchecked { $0 } }
        set { lock.withLockUnchecked { $0 = newValue } }
    }

    func advance(by delta: Double) {
        lock.withLockUnchecked { $0 += delta }
    }
}

private final class AudioHardeningIntBox: @unchecked Sendable {
    private let lock: OSAllocatedUnfairLock<Int>

    init(_ value: Int) {
        lock = OSAllocatedUnfairLock(uncheckedState: value)
    }

    var value: Int {
        get { lock.withLockUnchecked { $0 } }
        set { lock.withLockUnchecked { $0 = newValue } }
    }
}

private final class AudioHardeningCallsBox: @unchecked Sendable {
    private let lock = OSAllocatedUnfairLock(
        uncheckedState: [(KhuuAudioProfile, AudioCaptureIntent)]()
    )

    var count: Int {
        lock.withLockUnchecked { $0.count }
    }

    var values: [(KhuuAudioProfile, AudioCaptureIntent)] {
        lock.withLockUnchecked { $0 }
    }

    func append(_ profile: KhuuAudioProfile, _ intent: AudioCaptureIntent) {
        lock.withLockUnchecked { $0.append((profile, intent)) }
    }
}

private final class AudioHardeningMixerBox: @unchecked Sendable {
    let mixer = AVAudioMixerNode()

    var volume: Float {
        get { mixer.outputVolume }
        set { mixer.outputVolume = newValue }
    }
}

private final class AudioHardeningApplyGate: @unchecked Sendable {
    private let startedLock = OSAllocatedUnfairLock<Bool>(initialState: false)
    private let release = DispatchSemaphore(value: 0)

    var hasStarted: Bool {
        startedLock.withLockUnchecked { $0 }
    }

    func markStarted() {
        startedLock.withLockUnchecked { $0 = true }
    }

    func waitForRelease() {
        release.wait()
    }

    func releaseNow() {
        release.signal()
    }
}

private struct AudioHardeningPlaybackEnv: Sendable {
    let pipeline: AudioPlaybackPipeline
    let store: AudioEngineStateStore
    let audioQueue: DispatchQueue
    let dspQueue: DispatchQueue
}

final class AudioPipelineHardeningTests: XCTestCase {
    private func makeCapturePipeline(queueLabel: String) -> AudioCapturePipeline {
        AudioCapturePipeline(
            stateStore: AudioEngineStateStore(),
            dspQueue: DispatchQueue(label: queueLabel),
            telemetry: AudioTelemetryPublisher()
        )
    }

    private func makeIdlePauseConfig() -> AudioCaptureConfig {
        var config = AudioCaptureConfig()
        config.turnMode = "auto"
        config.isSonioxIdlePauseEligible = true
        config.idleSilencePauseMs = 40
        return config
    }

    private func makeEngineFixture(queueLabel: String) -> (engine: LiveAudioEngine, audioQueue: DispatchQueue) {
        let audioQueue = DispatchQueue(label: queueLabel)
        let dspQueue = DispatchQueue(label: "\(queueLabel).dsp")
        let engine = LiveAudioEngine(audioQueue: audioQueue, dspQueue: dspQueue)
        return (engine: engine, audioQueue: audioQueue)
    }

    // MARK: - AudioSessionCoordinator

    @MainActor
    func testEnsureActiveIsIdempotentForMatchingProfileIntentAndReappliesAfterDeactivate() {
        let coordinator = AudioSessionCoordinator()
        let calls = AudioHardeningCallsBox()
        coordinator.sessionActivationOverrideForTesting = { profile, intent in
            calls.append(profile, intent)
            return true
        }

        XCTAssertTrue(coordinator.ensureActive(profile: .headsetEarbuds, intent: .handheldDirectional))
        XCTAssertEqual(calls.count, 1)
        XCTAssertTrue(coordinator.isSessionActive)
        XCTAssertTrue(coordinator.isSessionDesiredActive)
        XCTAssertTrue(coordinator.isSessionConfiguredForEffectiveProfileForTesting)

        // Matching profile + intent while already active must not touch AVAudioSession again.
        XCTAssertTrue(coordinator.ensureActive(profile: .headsetEarbuds, intent: .handheldDirectional))
        XCTAssertEqual(calls.count, 1)

        // Changing only the capture intent re-applies once.
        XCTAssertTrue(coordinator.ensureActive(profile: .headsetEarbuds, intent: .tabletopFarField))
        XCTAssertEqual(calls.count, 2)
        XCTAssertEqual(calls.values.last?.0, .headsetEarbuds)
        XCTAssertEqual(calls.values.last?.1, .tabletopFarField)

        // setPreferredProfile on an already-active matching profile/intent is a no-op.
        coordinator.setPreferredProfile(.headsetEarbuds, intent: .tabletopFarField)
        XCTAssertEqual(calls.count, 2)
        XCTAssertEqual(coordinator.activeProfile, .headsetEarbuds)
        XCTAssertEqual(coordinator.effectiveProfile, .headsetEarbuds)

        // Switching profile while active re-configures immediately.
        coordinator.setPreferredProfile(.sharedAirPods, intent: .tabletopFarField)
        XCTAssertEqual(calls.count, 3)
        XCTAssertEqual(coordinator.activeProfile, .sharedAirPods)
        XCTAssertEqual(coordinator.effectiveProfile, .sharedAirPods)

        coordinator.deactivate()
        XCTAssertFalse(coordinator.isSessionActive)
        XCTAssertFalse(coordinator.isSessionDesiredActive)
        XCTAssertFalse(coordinator.isSessionConfiguredForEffectiveProfileForTesting)

        // After deactivation a matching request must re-apply cleanly.
        XCTAssertTrue(coordinator.ensureActive(profile: .sharedAirPods, intent: .tabletopFarField))
        XCTAssertEqual(calls.count, 4)
        coordinator.deactivate()
    }

    @MainActor
    func testFailedApplyClearsDesiredStateAndLaterRetries() {
        let coordinator = AudioSessionCoordinator()
        let shouldSucceed = AudioHardeningBoolBox(false)
        let calls = AudioHardeningCounter()
        coordinator.sessionActivationOverrideForTesting = { _, _ in
            calls.increment()
            return shouldSucceed.value
        }

        XCTAssertFalse(coordinator.ensureActive(profile: .tabletopSpeakerphone, intent: .tabletopFarField))
        XCTAssertEqual(calls.value, 1)
        XCTAssertFalse(coordinator.isSessionActive)
        XCTAssertFalse(coordinator.isSessionDesiredActive)
        XCTAssertFalse(coordinator.isSessionConfiguredForEffectiveProfileForTesting)
        XCTAssertNotNil(coordinator.lastError)

        shouldSucceed.value = true
        XCTAssertTrue(coordinator.ensureActive(profile: .tabletopSpeakerphone, intent: .tabletopFarField))
        XCTAssertEqual(calls.value, 2)
        XCTAssertTrue(coordinator.isSessionActive)
        XCTAssertTrue(coordinator.isSessionDesiredActive)
        XCTAssertTrue(coordinator.isSessionConfiguredForEffectiveProfileForTesting)
        XCTAssertNil(coordinator.lastError)

        // Idempotent once healthy.
        XCTAssertTrue(coordinator.ensureActive(profile: .tabletopSpeakerphone, intent: .tabletopFarField))
        XCTAssertEqual(calls.value, 2)
        coordinator.deactivate()
    }

    @MainActor
    func testDeactivateClearsActivityTokensAndDesiredState() {
        let coordinator = AudioSessionCoordinator()
        coordinator.sessionActivationOverrideForTesting = { _, _ in true }
        let token = coordinator.beginAudioActivity()
        XCTAssertTrue(coordinator.ensureActive(profile: .tabletopSpeakerphone, intent: .tabletopFarField))
        XCTAssertEqual(coordinator.activeAudioActivityCount, 1)

        coordinator.deactivate()
        XCTAssertFalse(coordinator.isSessionActive)
        XCTAssertFalse(coordinator.isSessionDesiredActive)
        XCTAssertFalse(coordinator.isSessionConfiguredForEffectiveProfileForTesting)
        XCTAssertFalse(coordinator.hasActiveAudioActivity)
        XCTAssertEqual(coordinator.activeAudioActivityCount, 0)

        // Ending a stale token after deactivate is a safe no-op.
        coordinator.endAudioActivity(token)
        XCTAssertFalse(coordinator.isSessionActive)
        XCTAssertEqual(coordinator.activeAudioActivityCount, 0)
    }

    @MainActor
    func testSharedAirPodsWaitingRouteSchedulesSingleRecheckWithoutApplyThrash() {
        let coordinator = AudioSessionCoordinator()
        let uptime = AudioHardeningDoubleBox(1_000.0)
        coordinator.uptimeProviderForTesting = { uptime.value }
        let applyCount = AudioHardeningCounter()
        coordinator.sessionActivationOverrideForTesting = { _, _ in
            applyCount.increment()
            return true
        }
        coordinator.sharedAirPodsRouteStateOverrideForTesting = { .headphoneConnectedWaitingForStereo }

        XCTAssertTrue(coordinator.ensureActive(profile: .sharedAirPods, intent: .tabletopFarField))
        XCTAssertEqual(applyCount.value, 1)
        XCTAssertEqual(coordinator.effectiveProfile, .sharedAirPods)

        let routeChangeNotifications = AudioHardeningCounter()
        coordinator.onRouteDidChange = { routeChangeNotifications.increment() }

        uptime.advance(by: 1.0) // move outside the self-apply suppression window
        coordinator.handleRouteChangeNotification(
            reasonRaw: AVAudioSession.RouteChangeReason.routeConfigurationChange.rawValue
        )
        XCTAssertEqual(applyCount.value, 1, "Mono HFP waiting must not re-run apply() while already configured")
        XCTAssertNotNil(coordinator.fallbackNotice)
        XCTAssertNotNil(coordinator.sharedAirPodsRecheckTaskForTesting)
        let recheckTask = coordinator.sharedAirPodsRecheckTaskForTesting
        XCTAssertGreaterThanOrEqual(routeChangeNotifications.value, 1)

        // A second newDeviceAvailable notification while the recheck watcher is alive must not
        // thrash apply() again.
        coordinator.handleRouteChangeNotification(
            reasonRaw: AVAudioSession.RouteChangeReason.newDeviceAvailable.rawValue
        )
        XCTAssertEqual(applyCount.value, 1)

        coordinator.deactivate()
        XCTAssertTrue(recheckTask?.isCancelled ?? false)
        XCTAssertNil(coordinator.sharedAirPodsRecheckTaskForTesting)
        XCTAssertNil(coordinator.fallbackNotice)
        XCTAssertFalse(coordinator.isSessionDesiredActive)
        XCTAssertFalse(coordinator.isSessionActive)
        XCTAssertFalse(coordinator.isSessionConfiguredForEffectiveProfileForTesting)
    }

    @MainActor
    func testDualRouteEligibilityMismatchReappliesOnRouteConfigurationChange() {
        let coordinator = AudioSessionCoordinator()
        let uptime = AudioHardeningDoubleBox(2_000.0)
        coordinator.uptimeProviderForTesting = { uptime.value }
        let eligible = AudioHardeningBoolBox(true)
        coordinator.eligibleSecondaryDeviceOverrideForTesting = { eligible.value }
        let applyCount = AudioHardeningCounter()
        coordinator.sessionActivationOverrideForTesting = { _, _ in
            applyCount.increment()
            return true
        }

        coordinator.apply(profile: .dualRouteWhisper, intent: .tabletopFarField)
        XCTAssertEqual(applyCount.value, 1)
        XCTAssertTrue(coordinator.isDualRouteActive)

        uptime.advance(by: 1.0)
        coordinator.handleRouteChangeNotification(
            reasonRaw: AVAudioSession.RouteChangeReason.routeConfigurationChange.rawValue
        )
        XCTAssertEqual(applyCount.value, 1, "Matching dual-route hardware must not re-apply")

        eligible.value = false
        coordinator.handleRouteChangeNotification(
            reasonRaw: AVAudioSession.RouteChangeReason.routeConfigurationChange.rawValue
        )
        XCTAssertEqual(applyCount.value, 2, "Route configuration changes must re-evaluate dual-route eligibility")
        coordinator.deactivate()
    }

    // MARK: - AudioPlaybackPipeline

    func testFirstBurstFlushDelaySubtractsAlreadyBufferedSamples() {
        // 55ms @ 24 kHz = 1,320 samples. A 60ms first TTS burst (1,440 samples / 2,880 bytes)
        // already exceeds the cushion and clamps to the 10ms minimum flush delay.
        XCTAssertEqual(
            AudioPlaybackPipeline.firstBurstFlushDelayMs(pendingSamples: 1_440, cushionMs: 55),
            10
        )
        // Tiny 20ms chunk (480 samples): full 55ms underrun cushion leaves 35ms remaining.
        XCTAssertEqual(
            AudioPlaybackPipeline.firstBurstFlushDelayMs(pendingSamples: 480, cushionMs: 55),
            35
        )
        // Empty buffer waits the full cushion.
        XCTAssertEqual(
            AudioPlaybackPipeline.firstBurstFlushDelayMs(pendingSamples: 0, cushionMs: 55),
            55
        )
        // A chunk that meets/exceeds the 55ms cushion clamps to the 10ms minimum if queried.
        XCTAssertEqual(
            AudioPlaybackPipeline.firstBurstFlushDelayMs(pendingSamples: 1_320, cushionMs: 55),
            10
        )
        XCTAssertEqual(
            AudioPlaybackPipeline.firstBurstFlushDelayMs(pendingSamples: 2_880, cushionMs: 55),
            10
        )
        // Non-finite, zero, and negative cushions fall back to the safe 55ms default.
        for badCushion in [Double.nan, .infinity, -.infinity, 0, -40] {
            XCTAssertEqual(
                AudioPlaybackPipeline.firstBurstFlushDelayMs(pendingSamples: 0, cushionMs: badCushion),
                55,
                "Invalid cushion \(badCushion) must fall back to 55ms"
            )
            XCTAssertEqual(
                AudioPlaybackPipeline.firstBurstFlushDelayMs(pendingSamples: 1_200, cushionMs: badCushion),
                10,
                "Invalid cushion \(badCushion) still credits buffered 50ms chunk"
            )
        }
        // Negative pending samples are clamped to zero.
        XCTAssertEqual(
            AudioPlaybackPipeline.firstBurstFlushDelayMs(pendingSamples: -100, cushionMs: 55),
            55
        )
        // Fractional remaining time rounds up so the cushion is never undercut.
        XCTAssertEqual(
            AudioPlaybackPipeline.firstBurstFlushDelayMs(pendingSamples: 1_000, cushionMs: 55),
            14
        )
    }

    func testPlaybackFirstBurstCushionDefaultsTo55msAndFlushes1320SamplesImmediately() {
        let config = AudioCaptureConfig()
        XCTAssertEqual(config.playbackFirstBurstCushionMs, 55.0, accuracy: 0.0001)

        let env = makePipeline()
        // 1,319 samples @ 24 kHz is one sample below the 55ms cushion (1,320 samples / 2,640 bytes).
        let belowThreshold = env.audioQueue.sync {
            env.pipeline.appendLiveChunkForTesting(
                Data(repeating: 0x11, count: 1_319 * 2),
                kind: .speaker
            )
        }
        XCTAssertFalse(belowThreshold.shouldFlushNow)
        XCTAssertEqual(belowThreshold.remainingDelayMs, 10)

        // The next 2-byte sample crosses 1,320 samples and must flush immediately.
        let atThreshold = env.audioQueue.sync {
            env.pipeline.appendLiveChunkForTesting(
                Data(repeating: 0x22, count: 2),
                kind: .speaker
            )
        }
        XCTAssertTrue(atThreshold.shouldFlushNow)
        XCTAssertEqual(atThreshold.remainingDelayMs, 0)

        // A fresh 60ms server burst (2,880 bytes = 1,440 samples) also flushes immediately.
        let burstEnv = makePipeline()
        let burst = burstEnv.audioQueue.sync {
            burstEnv.pipeline.appendLiveChunkForTesting(
                Data(repeating: 0x33, count: 2_880),
                kind: .speaker
            )
        }
        XCTAssertTrue(burst.shouldFlushNow)
        XCTAssertEqual(burst.remainingDelayMs, 0)
    }

    func testPlaybackUnderrunCountIncrementsOncePerActiveDrainEpisode() {
        let env = makePipeline()
        let generation: UInt64 = 7
        let futureDeadlineMs = (ProcessInfo.processInfo.systemUptime * 1_000) + 60_000
        env.store.withLockUnchecked { state in
            state.modelResponding = true
            state.modelRespondingDeadlineMs = futureDeadlineMs
            state.speakerLane.generation = generation
            state.speakerLane.turnActive = true
            state.speakerLane.activeBuffers = 1
        }

        env.audioQueue.sync {
            env.pipeline.handleLaneBufferCompletionOnQueue(
                kind: .speaker,
                expectedGeneration: generation
            )
        }
        var lane = env.store.withLockUnchecked { $0.speakerLane }
        XCTAssertEqual(env.store.withLockUnchecked { $0.playbackUnderrunCount }, 1)
        XCTAssertTrue(lane.awaitingStreamContinuation)
        XCTAssertTrue(
            lane.turnActive,
            "Drain grace must keep turnActive so tightly spaced chunks skip the first-burst cushion"
        )

        // A repeated drain notification during the same wait must not inflate the counter.
        env.audioQueue.sync {
            env.pipeline.handleLaneBufferCompletionOnQueue(
                kind: .speaker,
                expectedGeneration: generation
            )
        }
        lane = env.store.withLockUnchecked { $0.speakerLane }
        XCTAssertEqual(env.store.withLockUnchecked { $0.playbackUnderrunCount }, 1)
        XCTAssertTrue(lane.awaitingStreamContinuation)

        // Scheduling a fresh PCM buffer closes the previous episode and resets the latch.
        XCTAssertNotNil(
            env.pipeline.recordScheduledLaneBufferForTesting(
                kind: .speaker,
                expectedGeneration: generation,
                bufferDurationMs: 120,
                nowMs: 1_000
            )
        )
        lane = env.store.withLockUnchecked { $0.speakerLane }
        XCTAssertFalse(lane.awaitingStreamContinuation)
        XCTAssertEqual(lane.activeBuffers, 1)

        env.audioQueue.sync {
            env.pipeline.handleLaneBufferCompletionOnQueue(
                kind: .speaker,
                expectedGeneration: generation
            )
        }
        XCTAssertEqual(
            env.store.withLockUnchecked { $0.playbackUnderrunCount },
            2,
            "A newly scheduled buffer starts a new drain episode and can count once"
        )

        // Finalizing the drained lane clears both the continuation latch and turnActive.
        env.store.withLockUnchecked { state in
            state.modelResponding = false
        }
        env.audioQueue.sync {
            env.pipeline.handleLaneBufferCompletionOnQueue(
                kind: .speaker,
                expectedGeneration: generation
            )
        }
        lane = env.store.withLockUnchecked { $0.speakerLane }
        XCTAssertFalse(lane.awaitingStreamContinuation)
        XCTAssertFalse(lane.turnActive)

        var resetLane = lane
        resetLane.awaitingStreamContinuation = true
        resetLane.resetForFlush()
        XCTAssertFalse(resetLane.awaitingStreamContinuation)
    }

    func testEnqueueEnginePreparationFailurePreservesPostPlaybackEchoShield() {
        let env = makePipeline()
        let host = LiveAudioEngine()
        host.sessionFormatValidatorForTesting = { false }
        env.pipeline.attachHost(host)
        env.store.withLockUnchecked { state in
            state.postPlaybackGateUntilMs = 123_456
            state.modelResponding = true
            state.modelRespondingAtMs = 111
            state.modelRespondingDeadlineMs = 222
            state.playbackEndedAtMs = 5_000
        }

        env.audioQueue.sync {
            env.pipeline.enqueueLivePCM24kOnQueue(
                Data(repeating: 0x7F, count: 2_880),
                turnId: -1,
                bus: .defaultBus
            )
        }

        let snapshot = env.store.withLockUnchecked { state in
            (
                postPlaybackGateUntilMs: state.postPlaybackGateUntilMs,
                modelRespondingAtMs: state.modelRespondingAtMs,
                modelRespondingDeadlineMs: state.modelRespondingDeadlineMs,
                pendingChunks: state.speakerLane.pendingChunks.count,
                pendingSamples: state.speakerLane.pendingSamples
            )
        }
        XCTAssertEqual(snapshot.postPlaybackGateUntilMs, 123_456)
        XCTAssertEqual(snapshot.modelRespondingAtMs, 111)
        XCTAssertEqual(snapshot.modelRespondingDeadlineMs, 222)
        XCTAssertEqual(snapshot.pendingChunks, 1, "Failed preparation must retain the chunk for retry")
        XCTAssertEqual(snapshot.pendingSamples, 1_440)
        env.audioQueue.sync {
            env.pipeline.cancelPendingFlushWorkItemsOnQueue()
        }
    }

    private func makePipeline() -> AudioHardeningPlaybackEnv {
        let store = AudioEngineStateStore()
        let audioQueue = DispatchQueue(label: "ee.personal.khuu.tests.playback.audio")
        let dspQueue = DispatchQueue(label: "ee.personal.khuu.tests.playback.dsp")
        let pipeline = AudioPlaybackPipeline(
            stateStore: store,
            audioQueue: audioQueue,
            dspQueue: dspQueue,
            echoShield: AdaptiveEchoShield()
        )
        return AudioHardeningPlaybackEnv(
            pipeline: pipeline,
            store: store,
            audioQueue: audioQueue,
            dspQueue: dspQueue
        )
    }

    func testBargeFadeInterruptedByNewChunkRestoresMixerVolumeAndKeepsFreshAudio() {
        let env = makePipeline()
        let mixerBox = AudioHardeningMixerBox()
        env.audioQueue.sync {
            mixerBox.volume = 1.0
        }
        env.store.withLockUnchecked { state in
            state.speakerLane.turnActive = true
            state.speakerLane.pendingChunks = [Data([1, 2, 3, 4])]
            state.speakerLane.pendingSamples = 2
        }

        let fadedVolume = env.audioQueue.sync { () -> Float in
            env.pipeline.beginBargeFadeFlushOnQueue(
                mixer: mixerBox.mixer,
                originalVolume: 1.0,
                fadeMs: 300
            )
            return mixerBox.volume
        }
        XCTAssertLessThan(fadedVolume, 1.0)
        XCTAssertGreaterThan(fadedVolume, 0.0)

        // A fresh TTS chunk arriving during the fade completes the pending barge flush
        // (enqueueLivePCM24kOnQueue calls finishPendingBargeFlushOnQueue before appending).
        env.audioQueue.sync {
            env.pipeline.finishPendingBargeFlushOnQueue()
        }
        XCTAssertEqual(env.audioQueue.sync { mixerBox.volume }, 1.0, accuracy: 0.0001)
        let anyOldLaneActive = env.store.withLockUnchecked { state in
            state.speakerLane.isActive || state.earbudLane.isActive || state.bothLane.isActive
        }
        XCTAssertFalse(anyOldLaneActive)

        // New audio scheduled after the interrupted fade must survive the old fade deadline.
        env.store.withLockUnchecked { state in
            state.speakerLane.generation &+= 1
            state.speakerLane.turnActive = true
            state.speakerLane.pendingChunks = [Data([0x10, 0x20])]
            state.speakerLane.pendingSamples = 1
        }
        Thread.sleep(forTimeInterval: 0.35)

        XCTAssertEqual(env.audioQueue.sync { mixerBox.volume }, 1.0, accuracy: 0.0001)
        let freshAudioIntact = env.store.withLockUnchecked { state in
            state.speakerLane.turnActive && state.speakerLane.pendingChunks == [Data([0x10, 0x20])]
        }
        XCTAssertTrue(freshAudioIntact)
    }

    func testCancelPendingBargeFlushRestoresVolumeWithoutDelayedFadeSteps() {
        let env = makePipeline()
        let mixerBox = AudioHardeningMixerBox()
        env.audioQueue.sync {
            mixerBox.volume = 1.1
        }
        let fadedVolume = env.audioQueue.sync { () -> Float in
            env.pipeline.beginBargeFadeFlushOnQueue(
                mixer: mixerBox.mixer,
                originalVolume: 1.1,
                fadeMs: 300
            )
            return mixerBox.volume
        }
        XCTAssertLessThan(fadedVolume, 1.1)

        env.audioQueue.sync {
            env.pipeline.cancelPendingBargeFlushOnQueue(restoreVolume: true)
        }
        XCTAssertEqual(env.audioQueue.sync { mixerBox.volume }, 1.1, accuracy: 0.0001)

        Thread.sleep(forTimeInterval: 0.35)
        XCTAssertEqual(env.audioQueue.sync { mixerBox.volume }, 1.1, accuracy: 0.0001)
    }

    func testRestoredExtractedBurstPreservesPayloadAndOddByteOrdering() {
        let env = makePipeline()
        env.store.withLockUnchecked { state in
            state.speakerLane.generation = 9
            state.speakerLane.turnActive = true
            state.speakerLane.oddByteRemainder = 0xAB
            state.speakerLane.pendingChunks = []
            state.speakerLane.pendingSamples = 0
        }

        env.audioQueue.sync {
            env.pipeline.restoreExtractedBurstOnQueue(
                kind: .speaker,
                expectedGeneration: 9,
                wasAlreadyActive: false,
                payload: Data([0x01, 0x02, 0x03, 0x04])
            )
        }

        let lane = env.store.withLockUnchecked { $0.speakerLane }
        XCTAssertEqual(lane.generation, 9)
        XCTAssertFalse(lane.turnActive)
        XCTAssertNil(lane.oddByteRemainder)
        XCTAssertEqual(lane.pendingChunks.first, Data([0x01, 0x02, 0x03, 0x04, 0xAB]))
        XCTAssertEqual(lane.pendingSamples, 2)

        // Mismatched generations must never mutate a newer lane.
        env.store.withLockUnchecked { state in
            state.speakerLane.generation = 10
            state.speakerLane.pendingChunks = []
            state.speakerLane.pendingSamples = 0
        }
        env.audioQueue.sync {
            env.pipeline.restoreExtractedBurstOnQueue(
                kind: .speaker,
                expectedGeneration: 9,
                wasAlreadyActive: true,
                payload: Data([0x05, 0x06])
            )
        }
        let untouched = env.store.withLockUnchecked { state in
            state.speakerLane.pendingChunks.isEmpty
                && state.speakerLane.pendingSamples == 0
                && state.speakerLane.generation == 10
        }
        XCTAssertTrue(untouched)
    }

    func testStaleReplayCompletionCannotClearNewerReplayState() {
        let env = makePipeline()
        let stale = AudioHardeningCounter()
        let fresh = AudioHardeningCounter()

        env.store.withLockUnchecked { state in
            state.replayGeneration = 4
            state.isExternalPlaying = true
            state.pendingReplayCompletion = { stale.increment() }
        }

        // Buffer completion carrying an older replay generation is ignored.
        env.audioQueue.sync {
            env.pipeline.finishReplayBufferOnQueue(expectedGeneration: 3)
        }
        XCTAssertEqual(stale.value, 0)
        let stillPending = env.store.withLockUnchecked { state in
            state.isExternalPlaying && state.pendingReplayCompletion != nil
        }
        XCTAssertTrue(stillPending)

        // Matching generation completes once and clears pending state.
        env.store.withLockUnchecked { state in
            state.pendingReplayCompletion = { fresh.increment() }
        }
        env.audioQueue.sync {
            env.pipeline.finishReplayBufferOnQueue(expectedGeneration: 4)
        }
        XCTAssertEqual(fresh.value, 1)
        XCTAssertEqual(stale.value, 0)
        let cleared = env.store.withLockUnchecked { state in
            !state.isExternalPlaying && state.pendingReplayCompletion == nil
        }
        XCTAssertTrue(cleared)

        // stopReplay() invalidates the generation and drains the displaced completion once.
        let stopped = AudioHardeningCounter()
        env.store.withLockUnchecked { state in
            state.isExternalPlaying = true
            state.pendingReplayCompletion = { stopped.increment() }
        }
        env.audioQueue.sync {
            env.pipeline.stopReplayOnQueue()
        }
        XCTAssertEqual(stopped.value, 1)
        let stoppedGeneration = env.store.withLockUnchecked { $0.replayGeneration }

        env.audioQueue.sync {
            env.pipeline.finishReplayBufferOnQueue(expectedGeneration: stoppedGeneration - 1)
        }
        XCTAssertEqual(stopped.value, 1)
        XCTAssertFalse(env.store.withLockUnchecked { $0.isExternalPlaying })
    }

    func testPlayWavDataDisplacesPendingCompletionEvenWithoutHost() {
        let env = makePipeline()
        let displaced = AudioHardeningCounter()
        let current = AudioHardeningCounter()

        env.store.withLockUnchecked { state in
            state.replayGeneration = 2
            state.isExternalPlaying = true
            state.pendingReplayCompletion = { displaced.increment() }
        }

        env.audioQueue.sync {
            env.pipeline.playWavDataOnQueue(
                Data(),
                playbackRate: 1.0,
                bus: .defaultBus,
                onComplete: { current.increment() }
            )
        }

        XCTAssertEqual(displaced.value, 1)
        XCTAssertEqual(current.value, 1)
        let state = env.store.withLockUnchecked { state in
            (state.replayGeneration, state.isExternalPlaying, state.pendingReplayCompletion == nil)
        }
        XCTAssertEqual(state.0, 3)
        XCTAssertFalse(state.1)
        XCTAssertTrue(state.2)
    }

    // MARK: - Far-field tabletop capture

    func testTabletopSpeakerphoneUsesVideoChatAndOmitsFarFieldAndHFP() {
        XCTAssertEqual(
            AudioSessionCoordinator.resolvedTabletopSessionMode("videoChat"),
            .videoChat
        )
        XCTAssertEqual(
            AudioSessionCoordinator.resolvedTabletopSessionMode("unknown"),
            .videoChat
        )
        XCTAssertEqual(
            AudioSessionCoordinator.resolvedTabletopSessionMode("voiceChat"),
            .voiceChat
        )

        let tabletop = AudioSessionCoordinator.tabletopSpeakerphoneOptions(for: .tabletopFarField)
        // iOS 26.2 .farFieldInput is a Bluetooth HFP accessory option; never set it on built-in mic.
        XCTAssertFalse(tabletop.contains(.farFieldInput))
        XCTAssertTrue(tabletop.contains(.defaultToSpeaker))
        // Never enable HFP on tabletop speakerphone: pocketed AirPods must not hijack to mono HFP.
        XCTAssertFalse(tabletop.contains(.allowBluetoothHFP))

        let handheld = AudioSessionCoordinator.tabletopSpeakerphoneOptions(for: .handheldDirectional)
        XCTAssertFalse(handheld.contains(.farFieldInput))
        XCTAssertTrue(handheld.contains(.defaultToSpeaker))
        XCTAssertFalse(handheld.contains(.allowBluetoothHFP))
    }

    func testBuiltInMicDriftPredicateDetectsPortCapsuleAndPolarPatternDrift() {
        // Already pinned to built-in Front Omnidirectional -> no repin needed.
        XCTAssertFalse(
            AudioSessionCoordinator.needsBuiltInMicRepin(
                currentInputPorts: [.builtInMic],
                selectedOrientation: .front,
                selectedLocation: .upper,
                selectedPolarPattern: .omnidirectional,
                desiredOrientation: .front,
                desiredLocation: .upper,
                desiredPolarPattern: .omnidirectional
            )
        )
        // Bluetooth HFP hijacked input -> must repin.
        XCTAssertTrue(
            AudioSessionCoordinator.needsBuiltInMicRepin(
                currentInputPorts: [.bluetoothHFP],
                selectedOrientation: .front,
                selectedLocation: .upper,
                selectedPolarPattern: .omnidirectional,
                desiredOrientation: .front,
                desiredLocation: .upper,
                desiredPolarPattern: .omnidirectional
            )
        )
        // Back capsule selected -> always disqualified, must repin.
        XCTAssertTrue(
            AudioSessionCoordinator.needsBuiltInMicRepin(
                currentInputPorts: [.builtInMic],
                selectedOrientation: .back,
                selectedLocation: .lower,
                selectedPolarPattern: .omnidirectional,
                desiredOrientation: .front,
                desiredLocation: .upper,
                desiredPolarPattern: .omnidirectional
            )
        )
        // VPIO reset polar pattern to cardioid -> must repin.
        XCTAssertTrue(
            AudioSessionCoordinator.needsBuiltInMicRepin(
                currentInputPorts: [.builtInMic],
                selectedOrientation: .front,
                selectedLocation: .upper,
                selectedPolarPattern: .cardioid,
                desiredOrientation: .front,
                desiredLocation: .upper,
                desiredPolarPattern: .omnidirectional
            )
        )
    }

    @MainActor
    func testPostEngineStartMicVerificationFiresAfterDelayAndCancelsOnDeactivate() async {
        let coordinator = AudioSessionCoordinator()
        coordinator.sessionActivationOverrideForTesting = { _, _ in true }
        coordinator.postStartMicVerifyDelayMsForTesting = 15
        let verifyCount = OSAllocatedUnfairLock(initialState: 0)
        coordinator.postStartMicVerifyHookForTesting = { _ in
            verifyCount.withLock { $0 += 1 }
            return false
        }

        XCTAssertTrue(coordinator.ensureActive(profile: .tabletopSpeakerphone, intent: .tabletopFarField))
        coordinator.schedulePostEngineStartMicVerification()
        var verifyWait = 0
        while verifyCount.withLock({ $0 }) < 1 && verifyWait < 100 {
            try? await Task.sleep(for: .milliseconds(10))
            verifyWait += 1
        }
        AudioSessionCoordinator.sessionIOQueue.sync {}
        XCTAssertEqual(verifyCount.withLock { $0 }, 1)

        // Rapid deactivate cancels a pending post-start verification before it can fire.
        coordinator.postStartMicVerifyDelayMsForTesting = 120
        coordinator.schedulePostEngineStartMicVerification()
        coordinator.deactivate()
        try? await Task.sleep(for: .milliseconds(180))
        AudioSessionCoordinator.sessionIOQueue.sync {}
        XCTAssertEqual(verifyCount.withLock { $0 }, 1)
    }

    @MainActor
    func testDelayedSessionDeactivationRunsAfterDelayAndCancelsOnRapidReapply() async {
        let coordinator = AudioSessionCoordinator()
        let deactivateCalls = OSAllocatedUnfairLock(initialState: 0)
        coordinator.hardwareApplyOverrideForTesting = { profile, _ in
            HardwareApplyOutcome(
                effectiveProfile: profile,
                isDualRouteActive: false,
                isSharedAirPodsSessionConfigured: false,
                isSharedAirPodsStereoReady: nil,
                fallbackNotice: nil,
                errorMessage: nil,
                cancelSharedAirPodsRechecks: false,
                scheduleSharedAirPodsRecheck: false
            )
        }
        coordinator.hardwareDeactivateOverrideForTesting = {
            deactivateCalls.withLock { $0 += 1 }
        }
        coordinator.sessionDeactivateDelayMsForTesting = 80

        coordinator.apply(profile: .tabletopSpeakerphone, intent: .tabletopFarField)
        var activeWait = 0
        while coordinator.sessionStateForTesting != .active && activeWait < 100 {
            try? await Task.sleep(for: .milliseconds(10))
            activeWait += 1
        }
        XCTAssertEqual(coordinator.sessionStateForTesting, .active)

        // Deactivate then immediately reapply within the delay window -> deactivation is cancelled.
        coordinator.deactivate()
        XCTAssertEqual(deactivateCalls.withLock { $0 }, 0)
        coordinator.apply(profile: .tabletopSpeakerphone, intent: .tabletopFarField)
        try? await Task.sleep(for: .milliseconds(140))
        AudioSessionCoordinator.sessionIOQueue.sync {}
        XCTAssertEqual(deactivateCalls.withLock { $0 }, 0)

        // Deactivate without reapply -> fires after the configured delay.
        coordinator.deactivate()
        XCTAssertEqual(deactivateCalls.withLock { $0 }, 0)
        // A second redundant deactivate() within the 500 ms delay window must NOT drop
        // the pending hardware deactivation.
        coordinator.deactivate()
        XCTAssertEqual(deactivateCalls.withLock { $0 }, 0)
        var deactivateWait = 0
        while deactivateCalls.withLock({ $0 }) < 1 && deactivateWait < 100 {
            try? await Task.sleep(for: .milliseconds(10))
            deactivateWait += 1
        }
        AudioSessionCoordinator.sessionIOQueue.sync {}
        XCTAssertEqual(deactivateCalls.withLock { $0 }, 1)
    }

    func testAmbientSoundTrackerDoesNotTreatChatterAsRejectedNoise() {
        XCTAssertFalse(AmbientSoundTracker.nonSpeechNoiseLabels.contains("chatter"))

        // Dining-table and speech-adjacent labels must never be treated as rejected noise.
        for label in ["crowd", "laughter", "singing", "crying_sobbing", "dishes_pots_and_pans", "cutlery_silverware", "dog", "bark"] {
            XCTAssertFalse(
                AmbientSoundTracker.nonSpeechNoiseLabels.contains(label),
                "\(label) must not veto conversation as noise"
            )
        }
        // Apple's speech sub-labels are recognized as speech evidence.
        for label in ["male_speech_man_speaking", "female_speech_woman_speaking", "child_speech_kid_speaking", "babbling"] {
            XCTAssertTrue(AmbientSoundTracker.speechLabels.contains(label))
        }

        let chatter = AmbientSoundTracker.classificationConfidences([
            (identifier: "chatter", confidence: 0.95),
        ])
        XCTAssertEqual(chatter.speech, 0, accuracy: 1e-6)
        XCTAssertEqual(chatter.noise, 0, accuracy: 1e-6)

        let maleSpeech = AmbientSoundTracker.classificationConfidences([
            (identifier: "male_speech_man_speaking", confidence: 0.9),
        ])
        XCTAssertEqual(maleSpeech.speech, 0.9, accuracy: 1e-6)
        XCTAssertEqual(maleSpeech.noise, 0, accuracy: 1e-6)

        var tracker = AmbientSoundTracker()
        var snap = AmbientSoundSnapshot.neutral
        for i in 0..<4 {
            snap = tracker.ingest(
                speechConfidence: chatter.speech,
                noiseConfidence: chatter.noise,
                noiseFloor: 0.004,
                nowMs: Double(i * 100)
            )
        }
        XCTAssertFalse(snap.isRejectedNoise)

        // True environmental noise labels still reject as noise.
        let music = AmbientSoundTracker.classificationConfidences([
            (identifier: "music", confidence: 0.95),
        ])
        XCTAssertEqual(music.noise, 0.95, accuracy: 1e-6)
    }

    // MARK: - Long-session audio hygiene

    func testAmbientSoundTrackerExitsAmbientNoisyAfter2_5SecondsAtNormalRoomLevels() {
        var tracker = AmbientSoundTracker()
        var snap = AmbientSoundSnapshot.neutral
        for i in 0..<8 {
            snap = tracker.ingest(
                speechConfidence: 0.04,
                noiseConfidence: 0.9,
                noiseFloor: 0.024,
                nowMs: Double(i * 400)
            )
        }
        XCTAssertTrue(snap.isAmbientNoisy)

        // First quiet frame still has high smoothedNoise; second enters quietSample at 4500ms.
        for t in [4000.0, 4500.0, 5000.0] {
            snap = tracker.ingest(
                speechConfidence: 0.05,
                noiseConfidence: 0.05,
                noiseFloor: 0.004,
                nowMs: t
            )
        }
        XCTAssertTrue(snap.isAmbientNoisy)

        snap = tracker.ingest(
            speechConfidence: 0.05,
            noiseConfidence: 0.05,
            noiseFloor: 0.004,
            nowMs: 6999
        )
        XCTAssertTrue(snap.isAmbientNoisy, "Quiet streak just under 2.5s must stay noisy")

        snap = tracker.ingest(
            speechConfidence: 0.05,
            noiseConfidence: 0.05,
            noiseFloor: 0.004,
            nowMs: 7000
        )
        XCTAssertFalse(snap.isAmbientNoisy, "Normal room levels must clear ambientNoisy after 2.5s")

        // Widened quiet threshold: noiseFloor 0.013 (between old 0.012 and new 0.014) still clears.
        var widened = AmbientSoundTracker()
        for i in 0..<8 {
            snap = widened.ingest(
                speechConfidence: 0.04,
                noiseConfidence: 0.9,
                noiseFloor: 0.024,
                nowMs: Double(i * 400)
            )
        }
        XCTAssertTrue(snap.isAmbientNoisy)
        for t in [4000.0, 4500.0, 5000.0, 6999.0] {
            snap = widened.ingest(
                speechConfidence: 0.05,
                noiseConfidence: 0.05,
                noiseFloor: 0.013,
                nowMs: t
            )
        }
        XCTAssertTrue(snap.isAmbientNoisy)
        snap = widened.ingest(
            speechConfidence: 0.05,
            noiseConfidence: 0.05,
            noiseFloor: 0.013,
            nowMs: 7000
        )
        XCTAssertFalse(snap.isAmbientNoisy)
    }

    func testAudioTelemetryPublisherResetMeterForNewSessionRestoresFloorAndWindows() {
        let telemetry = AudioTelemetryPublisher()
        XCTAssertEqual(telemetry.noiseFloor, 0.0025, accuracy: 0.0001)

        _ = telemetry.updateMeter(
            frameRms: 0.001,
            sampleCount: 100,
            clippedSamples: 0,
            freezeNoiseFloor: false
        )
        XCTAssertLessThan(telemetry.noiseFloor, 0.0025)
        _ = telemetry.updateMeter(
            frameRms: 0.001,
            sampleCount: 100,
            clippedSamples: 50,
            freezeNoiseFloor: true
        )

        telemetry.resetMeterForNewSession()
        XCTAssertEqual(telemetry.noiseFloor, 0.0025, accuracy: 0.0001)
        let after = telemetry.updateMeter(
            frameRms: 0.02,
            sampleCount: 100,
            clippedSamples: 0,
            freezeNoiseFloor: true
        )
        XCTAssertEqual(after.noiseFloor, 0.0025, accuracy: 0.0001)
        XCTAssertEqual(after.clippingRatio, 0, accuracy: 0.0001)
    }

    func testAudioCapturePipelineExposesIdleSilencePauseStateOnDspQueue() {
        let pipeline = makeCapturePipeline(queueLabel: "ee.personal.khuu.tests.capture.pause.expose")
        let config = makeIdlePauseConfig()

        XCTAssertFalse(pipeline.isIdleSilencePausedOnDspQueue)
        var paused = false
        for _ in 0..<3 {
            paused = pipeline.updateIdleSilencePauseOnDspQueue(
                gateOpen: false,
                modelOrPlaybackActive: false,
                config: config
            )
        }
        XCTAssertTrue(paused)
        XCTAssertTrue(pipeline.isIdleSilencePausedOnDspQueue)
        _ = pipeline.updateIdleSilencePauseOnDspQueue(
            gateOpen: true,
            modelOrPlaybackActive: false,
            config: config
        )
        XCTAssertFalse(pipeline.isIdleSilencePausedOnDspQueue)
    }


    // MARK: - AudioCaptureRingBuffer

    func testAudioCaptureRingBufferMatchesReferenceFIFOAcrossWraparound() {
        var ring = AudioCaptureRingBuffer()
        var reference: [Float] = []
        var destination: [Float] = []
        var next: Float = 0
        let limit = 640

        func appendChunk(_ count: Int) {
            let chunk = (0..<count).map { _ -> Float in
                next += 1
                return next
            }
            ring.append(chunk, maxBuffered: limit)
            reference.append(contentsOf: chunk)
            if reference.count > limit {
                reference.removeFirst(reference.count - limit)
            }
            XCTAssertEqual(ring.count, reference.count)
        }

        func popChunk(_ count: Int) {
            if reference.count >= count {
                XCTAssertTrue(ring.popFirst(count, into: &destination))
                let expected = Array(reference.prefix(count))
                reference.removeFirst(count)
                XCTAssertEqual(destination, expected)
            } else {
                XCTAssertFalse(ring.popFirst(count, into: &destination))
            }
            XCTAssertEqual(ring.count, reference.count)
            XCTAssertEqual(ring.isEmpty, reference.isEmpty)
        }

        appendChunk(300)
        popChunk(320)
        appendChunk(20)
        popChunk(320)
        popChunk(1)
        appendChunk(500)
        popChunk(160)
        appendChunk(400)
        popChunk(680)
        appendChunk(100)
        popChunk(100)
        appendChunk(7)
    }

    func testAudioCaptureRingBufferOverflowDropsOldestSamples() {
        var ring = AudioCaptureRingBuffer()
        var destination: [Float] = []

        ring.append((1...8).map { Float($0) }, maxBuffered: 10)
        ring.append((9...12).map { Float($0) }, maxBuffered: 10)
        XCTAssertEqual(ring.count, 10)
        XCTAssertTrue(ring.popFirst(10, into: &destination))
        XCTAssertEqual(destination, (3...12).map { Float($0) })
        XCTAssertTrue(ring.isEmpty)

        // A single append larger than maxBuffered keeps only the newest maxBuffered samples.
        ring.append((1...25).map { Float($0) }, maxBuffered: 10)
        XCTAssertEqual(ring.count, 10)
        XCTAssertTrue(ring.popFirst(10, into: &destination))
        XCTAssertEqual(destination, (16...25).map { Float($0) })

        // Shrinking maxBuffered while samples are buffered drops the oldest to the new cap.
        ring.append((1...100).map { Float($0) }, maxBuffered: 100)
        ring.append([101, 102, 103, 104, 105], maxBuffered: 10)
        XCTAssertEqual(ring.count, 10)
        XCTAssertTrue(ring.popFirst(10, into: &destination))
        XCTAssertEqual(destination, (96...105).map { Float($0) })
    }

    func testAudioCaptureRingBufferPopFirstRejectsUnderfullAndInvalidCounts() {
        var ring = AudioCaptureRingBuffer()
        ring.append((1...4).map { Float($0) }, maxBuffered: 8)
        var destination: [Float] = [42, 43]

        XCTAssertFalse(ring.popFirst(0, into: &destination))
        XCTAssertEqual(destination, [42, 43])
        XCTAssertFalse(ring.popFirst(-3, into: &destination))
        XCTAssertEqual(destination, [42, 43])
        XCTAssertFalse(ring.popFirst(5, into: &destination))
        XCTAssertEqual(destination, [42, 43])
        XCTAssertEqual(ring.count, 4)

        XCTAssertTrue(ring.popFirst(2, into: &destination))
        XCTAssertEqual(destination, [1, 2])
        XCTAssertEqual(ring.count, 2)
        XCTAssertFalse(ring.popFirst(3, into: &destination))
        XCTAssertEqual(destination, [1, 2])
        XCTAssertEqual(ring.count, 2)
    }

    func testAudioCaptureRingBufferRemoveAllKeepingCapacityVariants() {
        var ring = AudioCaptureRingBuffer()
        var destination: [Float] = []

        ring.append((1...300).map { Float($0) }, maxBuffered: 300)
        ring.removeAll(keepingCapacity: true)
        XCTAssertTrue(ring.isEmpty)
        XCTAssertEqual(ring.count, 0)
        ring.append([7, 8, 9], maxBuffered: 300)
        XCTAssertTrue(ring.popFirst(3, into: &destination))
        XCTAssertEqual(destination, [7, 8, 9])

        ring.append([10, 11], maxBuffered: 300)
        ring.removeAll(keepingCapacity: false)
        XCTAssertTrue(ring.isEmpty)
        XCTAssertEqual(ring.count, 0)
        ring.append([20, 21], maxBuffered: 300)
        XCTAssertTrue(ring.popFirst(2, into: &destination))
        XCTAssertEqual(destination, [20, 21])
    }

    func testAudioCaptureRingBufferHandlesMaxBufferedGrowthAcrossSampleRates() {
        var ring = AudioCaptureRingBuffer()
        var destination: [Float] = []

        // 20ms at 8 kHz.
        ring.append((0..<160).map { Float($0) }, maxBuffered: 8_000)
        XCTAssertTrue(ring.popFirst(160, into: &destination))
        XCTAssertEqual(destination, (0..<160).map { Float($0) })

        // Grow capacity while samples are buffered: existing FIFO order must survive.
        ring.append((1...100).map { Float($0) }, maxBuffered: 8_000)
        ring.append((101...200).map { Float($0) }, maxBuffered: 16_000)
        XCTAssertTrue(ring.popFirst(200, into: &destination))
        XCTAssertEqual(destination, (1...200).map { Float($0) })

        // 20ms at 16 kHz.
        ring.append((0..<320).map { Float($0) }, maxBuffered: 16_000)
        XCTAssertTrue(ring.popFirst(320, into: &destination))
        XCTAssertEqual(destination, (0..<320).map { Float($0) })

        // 20ms at 48 kHz.
        ring.append((0..<960).map { Float($0) }, maxBuffered: 48_000)
        XCTAssertTrue(ring.popFirst(960, into: &destination))
        XCTAssertEqual(destination, (0..<960).map { Float($0) })

        // Fill the full 48 kHz buffer and drain in 20ms frames across wraparound.
        var expected: [Float] = []
        var appended: Float = 0
        for _ in 0..<50 {
            let chunk = (0..<960).map { _ -> Float in
                appended += 1
                return appended
            }
            ring.append(chunk, maxBuffered: 48_000)
            expected.append(contentsOf: chunk)
        }
        XCTAssertEqual(ring.count, 48_000)
        for frameIndex in 0..<50 {
            XCTAssertTrue(ring.popFirst(960, into: &destination))
            let start = frameIndex * 960
            XCTAssertEqual(destination, Array(expected[start..<(start + 960)]))
        }
        XCTAssertTrue(ring.isEmpty)
    }

    // MARK: - AudioSession async IO queue

    func testAudioSessionWaitForPendingSessionWorkOffMainThreadCompletes() {
        let gate = AudioHardeningApplyGate()
        DispatchQueue.global(qos: .userInitiated).async {
            AudioSessionCoordinator.sessionIOQueue.async {
                Thread.sleep(forTimeInterval: 0.01)
            }
            AudioSessionCoordinator.waitForPendingSessionWorkOffMainThread()
            gate.markStarted()
        }
        let deadline = ProcessInfo.processInfo.systemUptime + 2.0
        while !gate.hasStarted && ProcessInfo.processInfo.systemUptime < deadline {
            Thread.sleep(forTimeInterval: 0.005)
        }
        XCTAssertTrue(gate.hasStarted, "Off-main wait must drain queued session IO work and complete")
    }

    @MainActor
    func testAsyncSessionDeactivateGenerationFenceNeverClobbersSubsequentApply() async {
        let coordinator = AudioSessionCoordinator()
        let gate = AudioHardeningApplyGate()
        let applyCalls = OSAllocatedUnfairLock<[KhuuAudioProfile]>(initialState: [])
        let applyCount = OSAllocatedUnfairLock<Int>(initialState: 0)
        let deactivateCalls = OSAllocatedUnfairLock<Int>(initialState: 0)

        coordinator.hardwareApplyOverrideForTesting = { profile, _ in
            let call = applyCount.withLock { count -> Int in
                count += 1
                return count
            }
            applyCalls.withLock { $0.append(profile) }
            if call == 1 {
                gate.markStarted()
                gate.waitForRelease()
            }
            return HardwareApplyOutcome(
                effectiveProfile: profile,
                isDualRouteActive: false,
                isSharedAirPodsSessionConfigured: false,
                isSharedAirPodsStereoReady: nil,
                fallbackNotice: nil,
                errorMessage: nil,
                cancelSharedAirPodsRechecks: false,
                scheduleSharedAirPodsRecheck: false
            )
        }
        coordinator.hardwareDeactivateOverrideForTesting = {
            deactivateCalls.withLock { $0 += 1 }
        }

        XCTAssertTrue(coordinator.ensureActive(profile: .tabletopSpeakerphone))
        XCTAssertEqual(coordinator.sessionStateForTesting, .activating)
        XCTAssertFalse(coordinator.isSessionActive)

        // Wait until the first hardware apply is in-flight on sessionIOQueue.
        var waited = 0
        while !gate.hasStarted && waited < 200 {
            try? await Task.sleep(for: .milliseconds(5))
            waited += 1
        }
        XCTAssertTrue(gate.hasStarted)

        // Deactivate while first apply is in-flight, then immediately start a newer apply.
        coordinator.deactivate()
        XCTAssertFalse(coordinator.isSessionActive)
        XCTAssertTrue(coordinator.ensureActive(profile: .headsetEarbuds))
        XCTAssertFalse(coordinator.isSessionActive)
        XCTAssertEqual(coordinator.sessionStateForTesting, .activating)
        XCTAssertEqual(coordinator.activeProfile, .headsetEarbuds)

        gate.releaseNow()

        var applyWait = 0
        while (applyCalls.withLock({ $0.count }) < 2 || coordinator.sessionStateForTesting != .active)
            && applyWait < 400 {
            try? await Task.sleep(for: .milliseconds(5))
            applyWait += 1
        }

        // The superseded deactivation must be generation-fenced and never run.
        XCTAssertEqual(deactivateCalls.withLock { $0 }, 0)
        // The newer apply's outcome remains authoritative.
        XCTAssertEqual(applyCalls.withLock { $0 }, [.tabletopSpeakerphone, .headsetEarbuds])
        XCTAssertTrue(coordinator.isSessionActive)
        XCTAssertEqual(coordinator.activeProfile, .headsetEarbuds)
        XCTAssertEqual(coordinator.effectiveProfile, .headsetEarbuds)

        // A clean deactivate with no newer generation does execute hardware deactivation once.
        coordinator.deactivate()
        var deactivateWait = 0
        while deactivateCalls.withLock({ $0 }) < 1 && deactivateWait < 400 {
            try? await Task.sleep(for: .milliseconds(5))
            deactivateWait += 1
        }
        XCTAssertEqual(deactivateCalls.withLock { $0 }, 1)
        XCTAssertFalse(coordinator.isSessionActive)
    }


    // MARK: - Capture generation fence

    func testStopCaptureAndStopAllAdvanceGenerationAndCancelSupersededStart() {
        let fixture = makeEngineFixture(queueLabel: "ee.personal.khuu.tests.capture.fence")
        let engine = fixture.engine
        let audioQueue = fixture.audioQueue
        let errors = OSAllocatedUnfairLock<[String]>(initialState: [])
        engine.onEngineError = { message in errors.withLock { $0.append(message) } }

        let gate = AudioHardeningApplyGate()
        audioQueue.async {
            gate.markStarted()
            gate.waitForRelease()
        }
        let startDeadline = ProcessInfo.processInfo.systemUptime + 2.0
        while !gate.hasStarted && ProcessInfo.processInfo.systemUptime < startDeadline {
            Thread.sleep(forTimeInterval: 0.005)
        }
        XCTAssertTrue(gate.hasStarted)

        XCTAssertEqual(engine.captureGenerationForTesting, 0)
        engine.startCapture(clearManualBuffer: true)
        let afterStart = engine.captureGenerationForTesting
        XCTAssertEqual(afterStart, 1)

        // Quick-cancel increments the generation synchronously before the queued start runs.
        engine.stopCapture()
        let afterStop = engine.captureGenerationForTesting
        XCTAssertEqual(afterStop, afterStart + 1)

        gate.releaseNow()
        audioQueue.sync {}
        XCTAssertFalse(engine.isCapturingForTesting)
        XCTAssertTrue(errors.withLock { $0 }.isEmpty, "Superseded start must return before touching AVAudioSession/VPIO")

        // `stopAll()` also advances the fence synchronously and rejects stale generations.
        let staleGeneration = engine.captureGenerationForTesting
        engine.stopAll()
        XCTAssertGreaterThan(engine.captureGenerationForTesting, staleGeneration)
        engine.attemptCaptureStartForTesting(expectedGeneration: staleGeneration)
        XCTAssertFalse(engine.isCapturingForTesting)
        audioQueue.sync {}
    }

    // MARK: - Audio hardening

    @MainActor
    func testVoiceIsolationWarningFlagsOnlySpeakerphoneAndCarProfiles() {
        let coordinator = AudioSessionCoordinator()
        coordinator.activeMicrophoneMode = .voiceIsolation
        coordinator.activeProfile = .tabletopSpeakerphone
        coordinator.effectiveProfile = .tabletopSpeakerphone
        XCTAssertTrue(coordinator.isVoiceIsolationWarningActive)

        coordinator.effectiveProfile = .carAudio
        XCTAssertTrue(coordinator.isVoiceIsolationWarningActive)

        coordinator.effectiveProfile = .headsetEarbuds
        XCTAssertFalse(coordinator.isVoiceIsolationWarningActive)

        coordinator.effectiveProfile = .tabletopSpeakerphone
        coordinator.activeMicrophoneMode = .standard
        coordinator.preferredMicrophoneMode = .standard
        XCTAssertFalse(coordinator.isVoiceIsolationWarningActive)

        coordinator.preferredMicrophoneMode = .voiceIsolation
        XCTAssertTrue(coordinator.isVoiceIsolationWarningActive)
    }

    func testAudioCaptureRingBufferTracksDroppedSamplesOnOverflow() {
        var ring = AudioCaptureRingBuffer()
        ring.append((1...8).map { Float($0) }, maxBuffered: 10)
        XCTAssertEqual(ring.captureFifoDroppedSamples, 0)

        ring.append((9...12).map { Float($0) }, maxBuffered: 10)
        XCTAssertEqual(ring.count, 10)
        XCTAssertEqual(ring.captureFifoDroppedSamples, 2)

        // Single oversized append: 15 incoming dropped + 10 stored dropped = 25 more.
        ring.append((1...25).map { Float($0) }, maxBuffered: 10)
        XCTAssertEqual(ring.count, 10)
        XCTAssertEqual(ring.captureFifoDroppedSamples, 27)
    }

    func testAudioTelemetryPublisherTracksCaptureHealthCountersAndResets() {
        let telemetry = AudioTelemetryPublisher()
        telemetry.recordCaptureFrame(sent: true, gateClosed: false, shielded: false, rejectedNoise: false, idlePaused: false)
        telemetry.recordCaptureFrame(sent: false, gateClosed: true, shielded: true, rejectedNoise: true, idlePaused: true)
        telemetry.recordCaptureFifoDrops(160)

        let snapshot = telemetry.captureHealthSnapshot()
        XCTAssertEqual(snapshot.capFramesIn, 2)
        XCTAssertEqual(snapshot.capFramesSent, 1)
        XCTAssertEqual(snapshot.capGateClosed, 1)
        XCTAssertEqual(snapshot.capShielded, 1)
        XCTAssertEqual(snapshot.capRejectedNoise, 1)
        XCTAssertEqual(snapshot.capIdlePaused, 1)
        XCTAssertEqual(snapshot.capFifoDrops, 160)

        let reset = telemetry.captureHealthSnapshot(reset: true)
        XCTAssertEqual(reset.capFramesIn, 2)
        let cleared = telemetry.captureHealthSnapshot()
        XCTAssertEqual(cleared, AudioCaptureHealthSnapshot())
    }

    func testAudioCapturePipelineIdleSilencePauseFrameDurationAndTwoPhaseReconciliation() {
        let pipeline = makeCapturePipeline(queueLabel: "ee.personal.khuu.tests.capture.pause.sprint25")
        let config = makeIdlePauseConfig()

        // Actual frame duration drives elapsed time (25ms x 2 = 50ms >= 40ms).
        XCTAssertFalse(
            pipeline.updateIdleSilencePauseOnDspQueue(
                gateOpen: false,
                modelOrPlaybackActive: false,
                config: config,
                frameDurationMs: 25
            )
        )
        XCTAssertTrue(
            pipeline.updateIdleSilencePauseOnDspQueue(
                gateOpen: false,
                modelOrPlaybackActive: false,
                config: config,
                frameDurationMs: 25
            )
        )
        pipeline.resetIdleSilencePauseOnDspQueue()

        // Two-phase: pre-gate state matches emitted suppression; post-gate open resets cleanly.
        XCTAssertFalse(
            pipeline.beginIdleSilencePauseForFrameOnDspQueue(
                previousGateOpen: false,
                modelOrPlaybackActive: false,
                config: config,
                frameDurationMs: 20
            )
        )
        XCTAssertTrue(
            pipeline.beginIdleSilencePauseForFrameOnDspQueue(
                previousGateOpen: false,
                modelOrPlaybackActive: false,
                config: config,
                frameDurationMs: 20
            )
        )
        XCTAssertTrue(
            pipeline.finishIdleSilencePauseForFrameOnDspQueue(
                previousGateOpen: false,
                gateOpen: false,
                modelOrPlaybackActive: false,
                config: config,
                frameDurationMs: 20
            )
        )
        _ = pipeline.beginIdleSilencePauseForFrameOnDspQueue(
            previousGateOpen: false,
            modelOrPlaybackActive: false,
            config: config,
            frameDurationMs: 20
        )
        XCTAssertFalse(
            pipeline.finishIdleSilencePauseForFrameOnDspQueue(
                previousGateOpen: false,
                gateOpen: true,
                modelOrPlaybackActive: false,
                config: config,
                frameDurationMs: 20
            )
        )
        XCTAssertFalse(pipeline.isIdleSilencePausedOnDspQueue)
    }

    func testLiveAudioEngineDefaultTTSRampOutputGainAndDeepIdlePauseAreTuned() {
        let config = AudioCaptureConfig()
        XCTAssertEqual(config.ttsOnsetRampMs, 20.0, accuracy: 0.0001)
        XCTAssertEqual(config.vpioColdStartOnsetRampMs, 200.0, accuracy: 0.0001)
        XCTAssertEqual(config.outputBusGain, 0.88, accuracy: 0.0001)
        XCTAssertEqual(config.playbackHighPassCutoffHz, 160.0, accuracy: 0.0001)
        XCTAssertTrue(config.playbackPeakLimiterEnabled)
        XCTAssertEqual(config.idleSilencePauseMs, 8_000.0, accuracy: 0.0001)

        // Stage B cold-start 200 ms onset ramp applies ONLY on unconverged speaker lanes.
        XCTAssertEqual(
            AudioPlaybackPipeline.resolveOnsetRampMs(
                ttsOnsetRampMs: 20,
                coldStartRampMs: 200,
                isVpioConvergedOnCurrentRoute: false,
                isSpeakerAudibleLane: true
            ),
            200,
            accuracy: 0.001
        )
        XCTAssertEqual(
            AudioPlaybackPipeline.resolveOnsetRampMs(
                ttsOnsetRampMs: 20,
                coldStartRampMs: 200,
                isVpioConvergedOnCurrentRoute: true,
                isSpeakerAudibleLane: true
            ),
            20,
            accuracy: 0.001
        )
        XCTAssertEqual(
            AudioPlaybackPipeline.resolveOnsetRampMs(
                ttsOnsetRampMs: 20,
                coldStartRampMs: 200,
                isVpioConvergedOnCurrentRoute: false,
                isSpeakerAudibleLane: false
            ),
            20,
            accuracy: 0.001
        )

        // Default outputVolume clamps strictly to [0.2, 1.0]; DevSettings A/B permits up to 1.15.
        XCTAssertEqual(LiveAudioEngine.clampedOutputVolume(for: 0.88, allowOverUnity: false), 0.88, accuracy: 1e-5)
        XCTAssertEqual(LiveAudioEngine.clampedOutputVolume(for: 1.10, allowOverUnity: false), 1.0, accuracy: 1e-5)
        XCTAssertEqual(LiveAudioEngine.clampedOutputVolume(for: 1.10, allowOverUnity: true), 1.10, accuracy: 1e-5)
        XCTAssertEqual(LiveAudioEngine.clampedOutputVolume(for: 1.50, allowOverUnity: true), 1.15, accuracy: 1e-5)
    }

    func testCapturePipelineNeverPausesDuringConversationalHoldOrCrossfadeAndPausesInComfortFloorAfterDeepIdle() {
        let stateStore = AudioEngineStateStore()
        let dspQueue = DispatchQueue(label: "ee.personal.khuu.tests.deep-idle")
        let telemetry = AudioTelemetryPublisher()
        let pipeline = AudioCapturePipeline(stateStore: stateStore, dspQueue: dspQueue, telemetry: telemetry)

        var config = AudioCaptureConfig()
        config.turnMode = "auto"
        config.isSonioxIdlePauseEligible = true
        config.idleSilencePauseMs = 60

        dspQueue.sync {
            // Even past 60 ms elapsed, conversational hold and crossfade MUST keep uplink streaming.
            for _ in 0..<5 {
                _ = pipeline.beginIdleSilencePauseForFrameOnDspQueue(
                    previousGateOpen: false,
                    modelOrPlaybackActive: false,
                    config: config,
                    frameDurationMs: 20
                )
                let paused = pipeline.finishIdleSilencePauseForFrameOnDspQueue(
                    previousGateOpen: false,
                    gateOpen: false,
                    modelOrPlaybackActive: false,
                    config: config,
                    frameDurationMs: 20,
                    streamState: .unityConversationalHold
                )
                XCTAssertFalse(paused)
            }
            let pausedDuringCrossfade = pipeline.finishIdleSilencePauseForFrameOnDspQueue(
                previousGateOpen: false,
                gateOpen: false,
                modelOrPlaybackActive: false,
                config: config,
                frameDurationMs: 20,
                streamState: .comfortCrossfade
            )
            XCTAssertFalse(pausedDuringCrossfade)

            // Once settled into comfortFloor past idleSilencePauseMs, deep-idle pauses uplink.
            let pausedInComfortFloor = pipeline.finishIdleSilencePauseForFrameOnDspQueue(
                previousGateOpen: false,
                gateOpen: false,
                modelOrPlaybackActive: false,
                config: config,
                frameDurationMs: 20,
                streamState: .comfortFloor
            )
            XCTAssertTrue(pausedInComfortFloor)
            pipeline.resetIdleSilencePauseOnDspQueue()
        }
    }

    func testAudioTelemetryPublisherFreezesUpwardAdaptationBelowHighSnrThreshold() {
        let telemetry = AudioTelemetryPublisher()
        let baseline = telemetry.noiseFloor
        // 1.04x floor is below the 1.25x auto-freeze threshold, so only freezeUpwardAdaptation holds it.
        let after = telemetry.updateMeter(
            frameRms: baseline * 1.04,
            sampleCount: 100,
            clippedSamples: 0,
            freezeNoiseFloor: false,
            freezeUpwardAdaptation: true
        )
        XCTAssertEqual(after.noiseFloor, baseline, accuracy: 1e-9)
    }

    func testLiveAudioEngineExposesCaptureHealthSnapshotAndReset() {
        let engine = makeEngineFixture(queueLabel: "ee.personal.khuu.tests.capture.health").engine
        engine.resetCaptureHealthCounters()
        XCTAssertEqual(engine.captureHealthSnapshot(), AudioCaptureHealthSnapshot())
        XCTAssertEqual(engine.captureHealthSnapshot(reset: true), AudioCaptureHealthSnapshot())
    }

    func testMinimumManualExportPcmBytesRequires200msWithFloor() {
        XCTAssertEqual(LiveAudioEngine.minimumManualExportPcmBytes(sampleRate: 16_000), 6_400)
        XCTAssertEqual(LiveAudioEngine.minimumManualExportPcmBytes(sampleRate: 8_000), 3_200)
        XCTAssertEqual(LiveAudioEngine.minimumManualExportPcmBytes(sampleRate: 0), 6_400)
    }

    func testCarAudioRouteDetectionTracksCarInputAvailability() {
        let inputOnly = CarAudioRouteDetection.detect(
            inputs: [],
            outputs: [],
            availableInputs: [(.carAudio, "CarPlay Mic")]
        )
        XCTAssertTrue(inputOnly.isCarAudioAvailable)
        XCTAssertTrue(inputOnly.hasCarInput)

        let outputOnly = CarAudioRouteDetection.detect(
            inputs: [(.builtInMic, "iPhone Mic")],
            outputs: [(.carAudio, "CarPlay Speakers")],
            availableInputs: [(.builtInMic, "iPhone Mic")]
        )
        XCTAssertTrue(outputOnly.isCarRouteActive)
        XCTAssertTrue(outputOnly.isCarAudioAvailable)
        XCTAssertFalse(outputOnly.hasCarInput)
    }


    // MARK: - Audio regression hardening

    func testPrioritizedFarFieldDataSourcesPrefersFrontTopUpperAndDisqualifiesBack() {
        let bottom = FarFieldDataSourceStub(dataSourceName: "Bottom", orientation: .bottom, location: .lower)
        let back = FarFieldDataSourceStub(dataSourceName: "Back", orientation: .back, location: .lower)
        let upper = FarFieldDataSourceStub(dataSourceName: "Upper", orientation: nil, location: .upper)
        let front = FarFieldDataSourceStub(dataSourceName: "Front", orientation: .front, location: .upper)
        let top = FarFieldDataSourceStub(dataSourceName: "Top", orientation: .top, location: .upper)

        let ordered = AudioSessionCoordinator.prioritizedFarFieldOrder([
            bottom, back, upper, front, top,
        ]) { ($0.orientation, $0.location) }
        XCTAssertEqual(
            ordered.map(\.dataSourceName),
            ["Front", "Upper", "Top", "Bottom"],
            "Far-field tabletop capture must prioritize Front, then Top/Upper, over Bottom, and disqualify Back"
        )

        // Back capsule is strictly disqualified when face-up on a table.
        XCTAssertEqual(
            AudioSessionCoordinator.prioritizedFarFieldOrder([bottom, back]) { ($0.orientation, $0.location) }.map(\.dataSourceName),
            ["Bottom"]
        )
        XCTAssertTrue(
            AudioSessionCoordinator.prioritizedFarFieldOrder([back]) { ($0.orientation, $0.location) }.isEmpty
        )
        XCTAssertEqual(
            AudioSessionCoordinator.prioritizedFarFieldOrder([front, top]) { ($0.orientation, $0.location) }.map(\.dataSourceName),
            ["Front", "Top"]
        )
        XCTAssertEqual(
            AudioSessionCoordinator.prioritizedFarFieldOrder([bottom, top, front]) { ($0.orientation, $0.location) }.map(\.dataSourceName),
            ["Front", "Top", "Bottom"],
            "Front must outrank both Top and Bottom for flat-tabletop capture"
        )
    }

    func testTabletopPolarPatternIsStrictlyOmnidirectionalAndNeverFallsBackToDirectional() {
        let tabletop = AudioSessionCoordinator.desiredPolarPatterns(for: .tabletopFarField)
        XCTAssertEqual(tabletop, [.omnidirectional])
        XCTAssertFalse(tabletop.contains(.cardioid))
        XCTAssertFalse(tabletop.contains(.subcardioid))

        let handheld = AudioSessionCoordinator.desiredPolarPatterns(for: .handheldDirectional)
        XCTAssertEqual(handheld, [.cardioid, .subcardioid, .omnidirectional])
    }

    func testAudioTelemetryPublisherResetMeterWindowForNewCaptureRestoresBaselineFloorAndWindows() {
        let telemetry = AudioTelemetryPublisher()
        // Nudge the noise floor upward from the default baseline with near-floor frames.
        for _ in 0..<100 {
            _ = telemetry.updateMeter(
                frameRms: 0.0026,
                sampleCount: 100,
                clippedSamples: 0,
                freezeNoiseFloor: false
            )
        }
        XCTAssertGreaterThan(telemetry.noiseFloor, 0.0025)
        _ = telemetry.updateMeter(
            frameRms: 0.002,
            sampleCount: 100,
            clippedSamples: 50,
            freezeNoiseFloor: true
        )

        telemetry.resetMeterWindowForNewCapture()
        XCTAssertEqual(telemetry.noiseFloor, 0.0025, accuracy: 0.0001)
        let after = telemetry.updateMeter(
            frameRms: 0.02,
            sampleCount: 100,
            clippedSamples: 0,
            freezeNoiseFloor: true
        )
        XCTAssertEqual(after.noiseFloor, 0.0025, accuracy: 0.0001)
        XCTAssertEqual(after.clippingRatio, 0, accuracy: 0.0001)
    }

    func testLiveAudioEnginePendingLivePlaybackExcludesStandaloneReplayOnly() {
        XCTAssertFalse(
            LiveAudioEngine.resolveHasPendingLivePlayback(
                speakerLaneActive: false,
                earbudLaneActive: false,
                bothLaneActive: false,
                isExternalPlaying: true,
                isStandaloneHistoryReplay: true
            ),
            "Explicit standalone history replay must not count as pending live playback"
        )
        XCTAssertTrue(
            LiveAudioEngine.resolveHasPendingLivePlayback(
                speakerLaneActive: false,
                earbudLaneActive: false,
                bothLaneActive: false,
                isExternalPlaying: true,
                isStandaloneHistoryReplay: false
            ),
            "External on-device speech still counts as pending playback"
        )
        XCTAssertTrue(
            LiveAudioEngine.resolveHasPendingLivePlayback(
                speakerLaneActive: true,
                earbudLaneActive: false,
                bothLaneActive: false,
                isExternalPlaying: false,
                isStandaloneHistoryReplay: false
            )
        )
        XCTAssertTrue(
            LiveAudioEngine.resolveHasPendingLivePlayback(
                speakerLaneActive: true,
                earbudLaneActive: false,
                bothLaneActive: false,
                isExternalPlaying: true,
                isStandaloneHistoryReplay: true
            ),
            "Active live TTS lane still counts even beside a standalone replay flag"
        )
    }

    func testStandaloneHistoryReplayFlagIsExplicitAndResetOnStop() {
        let env = makePipeline()
        let initial = env.store.withLockUnchecked { state in
            (state.isExternalPlaying, state.isStandaloneHistoryReplay)
        }
        XCTAssertFalse(initial.0)
        XCTAssertFalse(initial.1, "Standalone replay flag must default false")

        env.store.withLockUnchecked { state in
            state.isExternalPlaying = true
            state.isStandaloneHistoryReplay = true
        }
        env.audioQueue.sync {
            env.pipeline.playWavDataOnQueue(
                Data(),
                playbackRate: 1.0,
                bus: .defaultBus,
                isStandaloneHistoryReplay: true,
                onComplete: {}
            )
        }
        // With no attached host the replay fails immediately and clears both flags.
        let afterFailedPlay = env.store.withLockUnchecked { state in
            (state.isExternalPlaying, state.isStandaloneHistoryReplay)
        }
        XCTAssertFalse(afterFailedPlay.0)
        XCTAssertFalse(afterFailedPlay.1)

        env.store.withLockUnchecked { state in
            state.isExternalPlaying = true
            state.isStandaloneHistoryReplay = true
        }
        let pendingDuringStandalone = env.store.withLockUnchecked { state in
            LiveAudioEngine.resolveHasPendingLivePlayback(
                speakerLaneActive: state.speakerLane.isActive,
                earbudLaneActive: state.earbudLane.isActive,
                bothLaneActive: state.bothLane.isActive,
                isExternalPlaying: state.isExternalPlaying,
                isStandaloneHistoryReplay: state.isStandaloneHistoryReplay
            )
        }
        XCTAssertFalse(pendingDuringStandalone)
        env.audioQueue.sync {
            env.pipeline.stopReplayOnQueue()
        }
        let afterStop = env.store.withLockUnchecked { state in
            (state.isExternalPlaying, state.isStandaloneHistoryReplay)
        }
        XCTAssertFalse(afterStop.0)
        XCTAssertFalse(afterStop.1, "stopReplay must clear the standalone replay flag")
    }

    func testResetMeterWindowForNewCaptureAndSessionClearElevatedNoiseStreak() {
        let telemetry = AudioTelemetryPublisher()
        for _ in 0..<80 {
            _ = telemetry.updateMeter(
                frameRms: 0.006,
                sampleCount: 320,
                clippedSamples: 0,
                freezeNoiseFloor: false
            )
        }
        XCTAssertGreaterThan(telemetry.noiseFloor, 0.0025)
        telemetry.resetMeterWindowForNewCapture()
        XCTAssertEqual(telemetry.noiseFloor, 0.0025, accuracy: 0.0001)
        let afterCaptureReset = telemetry.updateMeter(
            frameRms: 0.006,
            sampleCount: 320,
            clippedSamples: 0,
            freezeNoiseFloor: false
        )
        XCTAssertEqual(
            afterCaptureReset.noiseFloor,
            0.0025,
            accuracy: 0.0001,
            "Elevated-noise streak must not carry into a fresh capture"
        )

        for _ in 0..<80 {
            _ = telemetry.updateMeter(
                frameRms: 0.006,
                sampleCount: 320,
                clippedSamples: 0,
                freezeNoiseFloor: false
            )
        }
        XCTAssertGreaterThan(telemetry.noiseFloor, 0.00255)
        telemetry.resetMeterForNewSession()
        XCTAssertEqual(telemetry.noiseFloor, 0.0025, accuracy: 0.0001)
        let afterSessionReset = telemetry.updateMeter(
            frameRms: 0.006,
            sampleCount: 320,
            clippedSamples: 0,
            freezeNoiseFloor: false
        )
        XCTAssertEqual(
            afterSessionReset.noiseFloor,
            0.0025,
            accuracy: 0.0001,
            "Elevated-noise streak must not carry into a new session"
        )
    }

    func testRestaurantTableNoiseLabelsDoNotRejectConversationOrTripAmbientNoisy() {
        let restaurantLabels: [(identifier: String, confidence: Double)] = [
            (identifier: "dishes_pots_and_pans", confidence: 0.92),
            (identifier: "cutlery_silverware", confidence: 0.88),
            (identifier: "crowd", confidence: 0.84),
            (identifier: "laughter", confidence: 0.81),
        ]
        let clatter = AmbientSoundTracker.classificationConfidences(restaurantLabels)
        XCTAssertEqual(clatter.speech, 0, accuracy: 1e-6)
        XCTAssertEqual(clatter.noise, 0, accuracy: 1e-6)

        var tracker = AmbientSoundTracker()
        var snap = AmbientSoundSnapshot.neutral
        for i in 0..<20 {
            snap = tracker.ingest(
                speechConfidence: clatter.speech,
                noiseConfidence: clatter.noise,
                noiseFloor: 0.012,
                nowMs: Double(i * 200)
            )
        }
        XCTAssertFalse(snap.isRejectedNoise, "Dining-table dishes/cutlery/crowd/laughter must never be rejected as noise")
        XCTAssertFalse(snap.isAmbientNoisy, "0.012 dining-room noise floor must not stick ambientNoisy")

        // A soft far-field speaker over the same dining-table clatter is still speech evidence.
        let softSpeechWithClatter = AmbientSoundTracker.classificationConfidences(
            restaurantLabels + [(identifier: "female_speech_woman_speaking", confidence: 0.68)]
        )
        XCTAssertEqual(softSpeechWithClatter.speech, 0.68, accuracy: 1e-6)
        XCTAssertEqual(softSpeechWithClatter.noise, 0, accuracy: 1e-6)
        for i in 0..<8 {
            snap = tracker.ingest(
                speechConfidence: softSpeechWithClatter.speech,
                noiseConfidence: softSpeechWithClatter.noise,
                noiseFloor: 0.012,
                nowMs: 5_000 + Double(i * 200)
            )
        }
        XCTAssertTrue(snap.isProcessorSpeech, "Soft tabletop speech must survive restaurant clatter")
        XCTAssertFalse(snap.isRejectedNoise)
        XCTAssertFalse(snap.isAmbientNoisy)
    }

    // MARK: - Capture liveness / converter / playback / interruption races

    func testAudioFormatSupportFormatsMatchComparesChannelLayout() throws {
        let mono = try XCTUnwrap(AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: 16_000,
            channels: 1,
            interleaved: false
        ))
        let stereo = try XCTUnwrap(AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: 16_000,
            channels: 2,
            interleaved: false
        ))
        XCTAssertTrue(AudioFormatSupport.formatsMatch(mono, mono))
        XCTAssertFalse(AudioFormatSupport.formatsMatch(mono, stereo))

        let monoLayout = try XCTUnwrap(
            AVAudioChannelLayout(layoutTag: kAudioChannelLayoutTag_Mono)
        )
        let discreteLayout = try XCTUnwrap(
            AVAudioChannelLayout(layoutTag: kAudioChannelLayoutTag_DiscreteInOrder | 1)
        )
        let monoWithLayout = AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: 16_000,
            interleaved: false,
            channelLayout: monoLayout
        )
        let monoDiscrete = AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: 16_000,
            interleaved: false,
            channelLayout: discreteLayout
        )
        XCTAssertEqual(monoDiscrete.sampleRate, monoWithLayout.sampleRate)
        XCTAssertEqual(monoDiscrete.channelCount, monoWithLayout.channelCount)
        XCTAssertEqual(monoDiscrete.commonFormat, monoWithLayout.commonFormat)
        XCTAssertEqual(monoDiscrete.isInterleaved, monoWithLayout.isInterleaved)
        XCTAssertNotEqual(monoWithLayout.channelLayout?.layoutTag, monoDiscrete.channelLayout?.layoutTag)
        XCTAssertFalse(
            AudioFormatSupport.formatsMatch(monoWithLayout, monoDiscrete),
            "Channel-layout shifts must force the capture converter to rebuild"
        )
    }

    func testPoisonedCaptureConverterIsDiscardedAndRebuiltLazily() throws {
        let store = AudioEngineStateStore()
        let dspQueue = DispatchQueue(label: "ee.personal.khuu.tests.capture.converter")
        let telemetry = AudioTelemetryPublisher()
        let capture = AudioCapturePipeline(
            stateStore: store,
            dspQueue: dspQueue,
            telemetry: telemetry
        )
        let inputFormat = try XCTUnwrap(AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: 48_000,
            channels: 1,
            interleaved: false
        ))
        let targetFormat = try XCTUnwrap(AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: 16_000,
            channels: 1,
            interleaved: false
        ))
        let converter = try XCTUnwrap(
            AudioCapturePipeline.makeAudioConverter(from: inputFormat, to: targetFormat)
        )
        store.withLockUnchecked { state in
            state.isCapturing = true
            state.captureGeneration = 1
            state.captureSampleRate = 16_000
            state.config.ambientSoundAnalysisEnabled = false
        }
        capture.scheduleCaptureDspConfiguration(
            generation: 1,
            converter: converter,
            targetFormat: targetFormat,
            cutoffHz: 65,
            targetRate: 16_000
        )
        dspQueue.sync {}
        XCTAssertTrue(capture.hasCaptureConverterOnDspQueueForTesting)

        dspQueue.sync {
            capture.handleCaptureConversionFailureOnDspQueue()
        }
        XCTAssertEqual(capture.consecutiveConvertFailures, 1)
        XCTAssertFalse(
            capture.hasCaptureConverterOnDspQueueForTesting,
            "Poisoned converter must be discarded so the next tap buffer rebuilds a fresh one"
        )
        dspQueue.sync {
            capture.handleCaptureConversionFailureOnDspQueue()
        }
        XCTAssertEqual(capture.consecutiveConvertFailures, 2)

        let inputBuffer = try XCTUnwrap(AVAudioPCMBuffer(
            pcmFormat: inputFormat,
            frameCapacity: 480
        ))
        inputBuffer.frameLength = 480
        if let channel = inputBuffer.floatChannelData?[0] {
            for index in 0..<480 {
                channel[index] = 0.1
            }
        }
        dspQueue.sync {
            capture.processCopiedInputBufferOnDspQueue(inputBuffer, generation: 1)
        }
        XCTAssertEqual(capture.consecutiveConvertFailures, 0)
        XCTAssertTrue(capture.hasCaptureConverterOnDspQueueForTesting)
        XCTAssertGreaterThan(
            store.withLockUnchecked { $0.lastConvertedCaptureFrameAtMs },
            0
        )
        XCTAssertGreaterThan(
            store.withLockUnchecked { $0.pendingCaptureSamples.count },
            0
        )

        dspQueue.sync {
            capture.handleCaptureConversionFailureOnDspQueue()
        }
        XCTAssertEqual(capture.consecutiveConvertFailures, 1)
        capture.scheduleDspResetAfterStop(nextGeneration: 2)
        dspQueue.sync {}
        XCTAssertEqual(capture.consecutiveConvertFailures, 0)

        dspQueue.sync {
            capture.handleCaptureConversionFailureOnDspQueue()
        }
        let nextConverter = try XCTUnwrap(
            AudioCapturePipeline.makeAudioConverter(from: inputFormat, to: targetFormat)
        )
        capture.scheduleCaptureDspConfiguration(
            generation: 2,
            converter: nextConverter,
            targetFormat: targetFormat,
            cutoffHz: 65,
            targetRate: 16_000
        )
        dspQueue.sync {}
        XCTAssertEqual(capture.consecutiveConvertFailures, 0)
    }

    func testRebuildFailureRollsBackCapturingAfterBoundedRetries() {
        let fixture = makeEngineFixture(queueLabel: "ee.personal.khuu.tests.rebuild.retry")
        let engine = fixture.engine
        let errors = OSAllocatedUnfairLock<[String]>(initialState: [])
        let stateChanges = AudioHardeningCounter()
        engine.onEngineError = { message in errors.withLock { $0.append(message) } }
        engine.setStateChangeListener { stateChanges.increment() }
        engine.sessionFormatValidatorForTesting = { false }
        engine.seedActiveCaptureStateForTesting()
        XCTAssertTrue(engine.isCapturingForTesting)

        engine.triggerInternalRebuildForTesting()
        XCTAssertTrue(engine.isCapturingForTesting, "Retries must keep capture state until exhausted")

        let deadline = ProcessInfo.processInfo.systemUptime + 3.0
        while (engine.isCapturingForTesting || errors.withLock { $0.isEmpty }),
              ProcessInfo.processInfo.systemUptime < deadline {
            Thread.sleep(forTimeInterval: 0.01)
        }
        XCTAssertFalse(
            engine.isCapturingForTesting,
            "Exhausted rebuild retries must roll back isCapturing honestly"
        )
        XCTAssertTrue(
            errors.withLock { $0 }.contains { $0.contains("Audio engine reconfigure failed") }
        )
        XCTAssertGreaterThanOrEqual(stateChanges.value, 1)
    }

    func testClearCapturedTurnAudioResetsNoiseFloorMeterWindow() {
        let engine = makeEngineFixture(queueLabel: "ee.personal.khuu.tests.clear.turn").engine
        for _ in 0..<80 {
            _ = engine.updateMeterForTesting(
                frameRms: 0.006,
                sampleCount: 320,
                clippedSamples: 0,
                freezeNoiseFloor: false
            )
        }
        XCTAssertGreaterThan(engine.noiseFloorForTesting, 0.0025)

        engine.clearCapturedTurnAudio()
        XCTAssertEqual(engine.noiseFloorForTesting, 0.0025, accuracy: 0.0001)
        let afterReset = engine.updateMeterForTesting(
            frameRms: 0.006,
            sampleCount: 320,
            clippedSamples: 0,
            freezeNoiseFloor: false
        )
        XCTAssertEqual(
            afterReset,
            0.0025,
            accuracy: 0.0001,
            "Elevated noise streak must not carry across a WebSocket reconnect"
        )
    }

    func testExhaustedPlaybackFlushRetriesResetStuckLaneAndClearModelResponding() {
        let env = makePipeline()
        let host = LiveAudioEngine()
        env.pipeline.attachHost(host)
        let events = OSAllocatedUnfairLock<[PlaybackStateEvent]>(initialState: [])
        let stateChanges = AudioHardeningCounter()
        host.onPlaybackStateChanged = { event in
            events.withLock { $0.append(event) }
        }
        host.setStateChangeListener { stateChanges.increment() }

        env.store.withLockUnchecked { state in
            state.modelResponding = true
            state.modelRespondingDeadlineMs = 9_999_999
            state.speakerLane.turnActive = true
            state.speakerLane.pendingChunks = [Data(repeating: 0x11, count: 4)]
            state.speakerLane.pendingSamples = 2
            state.speakerLane.flushRetryAttempts = AudioPlaybackPipeline.maxFlushRetryAttempts
        }

        env.audioQueue.sync {
            env.pipeline.schedulePendingFlushRetryOnQueue(kind: .speaker)
        }

        let lane = env.store.withLockUnchecked { $0.speakerLane }
        XCTAssertTrue(lane.pendingChunks.isEmpty, "Exhausted retries must not abandon pendingChunks forever")
        XCTAssertEqual(lane.pendingSamples, 0)
        XCTAssertFalse(lane.turnActive)
        XCTAssertEqual(lane.activeBuffers, 0)
        XCTAssertEqual(lane.flushRetryAttempts, 0)
        XCTAssertFalse(
            env.store.withLockUnchecked { $0.modelResponding },
            "Clearing the stuck lane must unblock modelResponding"
        )
        XCTAssertEqual(events.withLock { $0.last?.isPlaying }, false)
        XCTAssertGreaterThanOrEqual(stateChanges.value, 1)
    }

    @MainActor
    func testInterruptionBeganInvalidatesInFlightHardwareApply() async {
        let coordinator = AudioSessionCoordinator()
        let gate = AudioHardeningApplyGate()
        let applyCount = OSAllocatedUnfairLock<Int>(initialState: 0)
        let deactivateCalls = OSAllocatedUnfairLock<Int>(initialState: 0)
        coordinator.hardwareApplyOverrideForTesting = { profile, _ in
            let call = applyCount.withLock { count -> Int in
                count += 1
                return count
            }
            if call == 1 {
                gate.markStarted()
                gate.waitForRelease()
            }
            return HardwareApplyOutcome(
                effectiveProfile: profile,
                isDualRouteActive: false,
                isSharedAirPodsSessionConfigured: false,
                isSharedAirPodsStereoReady: nil,
                fallbackNotice: nil,
                errorMessage: nil,
                cancelSharedAirPodsRechecks: false,
                scheduleSharedAirPodsRecheck: false
            )
        }
        coordinator.hardwareDeactivateOverrideForTesting = {
            deactivateCalls.withLock { $0 += 1 }
        }

        coordinator.apply(profile: .tabletopSpeakerphone)
        XCTAssertEqual(coordinator.sessionStateForTesting, .activating)
        XCTAssertFalse(coordinator.isSessionActive)
        XCTAssertTrue(coordinator.isSessionDesiredActive)

        var waited = 0
        while !gate.hasStarted && waited < 200 {
            try? await Task.sleep(for: .milliseconds(5))
            waited += 1
        }
        XCTAssertTrue(gate.hasStarted)

        coordinator.handleInterruption(
            typeRaw: AVAudioSession.InterruptionType.began.rawValue,
            optionsRaw: 0
        )
        XCTAssertFalse(coordinator.isSessionActive)
        XCTAssertEqual(coordinator.sessionStateForTesting, .inactive)
        XCTAssertFalse(coordinator.isSessionConfiguredForEffectiveProfileForTesting)
        XCTAssertTrue(coordinator.isSessionDesiredActive)

        gate.releaseNow()
        try? await Task.sleep(for: .milliseconds(80))

        XCTAssertFalse(
            coordinator.isSessionActive,
            "Stale in-flight hardware apply must not flip session active after interruption began"
        )
        XCTAssertEqual(coordinator.sessionStateForTesting, .inactive)
        XCTAssertFalse(coordinator.isSessionConfiguredForEffectiveProfileForTesting)

        coordinator.deactivate()
        var deactivateWait = 0
        while deactivateCalls.withLock({ $0 }) < 1 && deactivateWait < 200 {
            try? await Task.sleep(for: .milliseconds(5))
            deactivateWait += 1
        }
        XCTAssertEqual(deactivateCalls.withLock { $0 }, 1)
        XCTAssertFalse(coordinator.isSessionActive)
    }

    // MARK: - Route retry ladder, modelResponding cap, Shared AirPods fallback, replay watchdog

    func testCaptureRouteNotReadyRetryLadderExhaustsAfterBoundedRungs() {
        XCTAssertEqual(LiveAudioEngine.captureRouteNotReadyRetryDelaysMs, [150, 400, 900, 1800])
        let fixture = makeEngineFixture(queueLabel: "ee.personal.khuu.tests.capture.route.ladder")
        let engine = fixture.engine
        let audioQueue = fixture.audioQueue
        engine.captureRouteNotReadyRetryDelaysMsForTesting = [5, 5, 5, 5]

        let validatorCalls = AudioHardeningCounter()
        engine.sessionFormatValidatorForTesting = {
            validatorCalls.increment()
            return false
        }
        let errors = OSAllocatedUnfairLock<[String]>(initialState: [])
        engine.onEngineError = { message in
            errors.withLock { $0.append(message) }
        }

        engine.startCapture(clearManualBuffer: true)
        let deadline = ProcessInfo.processInfo.systemUptime + 3.0
        while errors.withLock({ $0.isEmpty }),
              ProcessInfo.processInfo.systemUptime < deadline {
            Thread.sleep(forTimeInterval: 0.005)
        }

        XCTAssertEqual(
            validatorCalls.value,
            5,
            "Initial attempt plus all four ladder rungs must run before rollback"
        )
        XCTAssertTrue(
            errors.withLock { $0 }.contains { $0.contains("Audio capture failed") }
        )
        XCTAssertFalse(engine.isCapturingForTesting)
        XCTAssertEqual(
            audioQueue.sync { engine.captureRouteNotReadyRetryAttemptForTesting },
            0,
            "Rolling back an exhausted capture retry ladder must reset the rung"
        )
        engine.stopCapture()
        audioQueue.sync {}
    }

    func testCaptureRouteNotReadyRetryAttemptResetsOnStop() {
        let fixture = makeEngineFixture(queueLabel: "ee.personal.khuu.tests.capture.route.stop")
        let engine = fixture.engine
        let audioQueue = fixture.audioQueue
        engine.captureRouteNotReadyRetryDelaysMsForTesting = [1_000, 1_000, 1_000, 1_000]

        let validatorCalls = AudioHardeningCounter()
        engine.sessionFormatValidatorForTesting = {
            validatorCalls.increment()
            return false
        }
        let errors = OSAllocatedUnfairLock<[String]>(initialState: [])
        engine.onEngineError = { message in
            errors.withLock { $0.append(message) }
        }

        engine.startCapture(clearManualBuffer: true)
        let deadline = ProcessInfo.processInfo.systemUptime + 1.0
        var attempt = 0
        while ProcessInfo.processInfo.systemUptime < deadline {
            attempt = audioQueue.sync { engine.captureRouteNotReadyRetryAttemptForTesting }
            if attempt >= 1 { break }
            Thread.sleep(forTimeInterval: 0.005)
        }
        XCTAssertEqual(attempt, 1)

        engine.stopCapture()
        audioQueue.sync {}
        XCTAssertEqual(
            audioQueue.sync { engine.captureRouteNotReadyRetryAttemptForTesting },
            0,
            "Clean stop must reset the next capture epoch to rung zero"
        )
        let callsAfterStop = validatorCalls.value
        Thread.sleep(forTimeInterval: 0.05)
        XCTAssertEqual(validatorCalls.value, callsAfterStop, "Stop must cancel the pending retry")
        XCTAssertFalse(engine.isCapturingForTesting)
    }

    func testModelRespondingAbsoluteLifetimeCapClearsDespiteSlidingProgress() {
        let now = AudioHardeningDoubleBox(0)
        let audioQueue = DispatchQueue(label: "ee.personal.khuu.tests.model.cap.audio")
        let dspQueue = DispatchQueue(label: "ee.personal.khuu.tests.model.cap.dsp")
        let engine = LiveAudioEngine(
            audioQueue: audioQueue,
            dspQueue: dspQueue,
            modelRespondingTimeoutMs: 2_500,
            modelRespondingNowMs: { now.value }
        )
        XCTAssertEqual(LiveAudioEngine.modelRespondingMaxLifetimeMs, 15_000, accuracy: 0.0001)

        engine.setModelResponding(true)
        for _ in 0..<14 {
            now.advance(by: 1_000)
            engine.noteModelProgress()
        }
        // Sliding deadline is now 16_500 ms, but the absolute 15_000 ms cap must still win.
        now.value = 14_999
        engine.evaluateModelRespondingDeadlineForTesting()
        XCTAssertTrue(engine.isModelResponding)

        now.value = 15_000
        engine.evaluateModelRespondingDeadlineForTesting()
        XCTAssertFalse(
            engine.isModelResponding,
            "Absolute lifetime cap must clear modelResponding when no buffers remain pending"
        )
        XCTAssertEqual(engine.modelRespondingTimeoutCount, 1)
    }

    func testRollbackFailedCaptureClearsModelRespondingAndExternalPlayback() {
        let fixture = makeEngineFixture(queueLabel: "ee.personal.khuu.tests.capture.rollback.flags")
        let engine = fixture.engine
        engine.setModelResponding(true)
        engine.setExternalSpeechActive(true)
        XCTAssertTrue(engine.isModelResponding)
        XCTAssertTrue(engine.isExternalPlayingForTesting)

        let result = engine.simulateCaptureStartFailureForTesting()
        XCTAssertTrue(result.generationAdvanced)
        XCTAssertFalse(engine.isCapturingForTesting)
        XCTAssertFalse(engine.isModelResponding)
        XCTAssertFalse(engine.isExternalPlayingForTesting)
        XCTAssertFalse(engine.hasPendingLivePlayback)
    }

    func testResetPlaybackStateClearsModelRespondingAndExternalPlayback() {
        let fixture = makeEngineFixture(queueLabel: "ee.personal.khuu.tests.capture.reset.flags")
        let engine = fixture.engine
        let audioQueue = fixture.audioQueue
        engine.setModelResponding(true)
        engine.setExternalSpeechActive(true)
        XCTAssertTrue(engine.isModelResponding)
        XCTAssertTrue(engine.isExternalPlayingForTesting)

        engine.stopAll()
        audioQueue.sync {}
        XCTAssertFalse(engine.isModelResponding)
        XCTAssertFalse(engine.isExternalPlayingForTesting)
        XCTAssertFalse(engine.hasPendingLivePlayback)
    }

    @MainActor
    func testInterruptionBeganCancelsSharedAirPodsRecheckTask() {
        let coordinator = AudioSessionCoordinator()
        let uptime = AudioHardeningDoubleBox(4_000.0)
        coordinator.uptimeProviderForTesting = { uptime.value }
        coordinator.sessionActivationOverrideForTesting = { _, _ in true }
        coordinator.sharedAirPodsRouteStateOverrideForTesting = { .headphoneConnectedWaitingForStereo }
        coordinator.sharedAirPodsRecheckDelaysMsForTesting = [10_000]

        XCTAssertTrue(coordinator.ensureActive(profile: .sharedAirPods, intent: .tabletopFarField))
        uptime.advance(by: 1.0)
        coordinator.handleRouteChangeNotification(
            reasonRaw: AVAudioSession.RouteChangeReason.routeConfigurationChange.rawValue
        )
        let recheckTask = coordinator.sharedAirPodsRecheckTaskForTesting
        XCTAssertNotNil(recheckTask)

        coordinator.handleInterruption(
            typeRaw: AVAudioSession.InterruptionType.began.rawValue,
            optionsRaw: 0
        )
        XCTAssertNil(coordinator.sharedAirPodsRecheckTaskForTesting)
        XCTAssertTrue(recheckTask?.isCancelled ?? false)
        coordinator.deactivate()
    }

    @MainActor
    func testSharedAirPodsRecheckExhaustionFallsBackToHeadsetEarbuds() async {
        let coordinator = AudioSessionCoordinator()
        let uptime = AudioHardeningDoubleBox(5_000.0)
        coordinator.uptimeProviderForTesting = { uptime.value }
        coordinator.sessionActivationOverrideForTesting = { _, _ in true }
        coordinator.sharedAirPodsRouteStateOverrideForTesting = { .headphoneConnectedWaitingForStereo }
        coordinator.sharedAirPodsRecheckDelaysMsForTesting = [1]

        XCTAssertTrue(coordinator.ensureActive(profile: .sharedAirPods, intent: .tabletopFarField))
        XCTAssertEqual(coordinator.effectiveProfile, .sharedAirPods)
        let routeChanges = AudioHardeningCounter()
        coordinator.onRouteDidChange = { routeChanges.increment() }

        uptime.advance(by: 1.0)
        coordinator.handleRouteChangeNotification(
            reasonRaw: AVAudioSession.RouteChangeReason.routeConfigurationChange.rawValue
        )
        var waited = 0
        while coordinator.sharedAirPodsRecheckTaskForTesting != nil && waited < 200 {
            try? await Task.sleep(for: .milliseconds(5))
            waited += 1
        }

        XCTAssertNil(coordinator.sharedAirPodsRecheckTaskForTesting)
        XCTAssertEqual(
            coordinator.effectiveProfile,
            .headsetEarbuds,
            "Exhausted mono HFP negotiation must fall back off Shared AirPods stereo split/AEC-off"
        )
        XCTAssertEqual(coordinator.activeProfile, .sharedAirPods)
        XCTAssertFalse(coordinator.isSharedAirPodsStereoReady)
        XCTAssertNotNil(coordinator.fallbackNotice)
        XCTAssertGreaterThanOrEqual(routeChanges.value, 1)
        coordinator.deactivate()

        XCTAssertEqual(
            AudioSessionCoordinator.sharedAirPodsExhaustionFallbackProfile(
                for: .headphoneConnectedWaitingForStereo
            ),
            .headsetEarbuds
        )
        XCTAssertEqual(
            AudioSessionCoordinator.sharedAirPodsExhaustionFallbackProfile(
                for: .noHeadphoneOutput
            ),
            .tabletopSpeakerphone
        )
    }

    @MainActor
    func testRouteSignatureTracksConfigAffectingFields() {
        let coordinator = AudioSessionCoordinator()
        let base = coordinator.currentRouteSignature()

        let originalProfile = coordinator.effectiveProfile
        coordinator.effectiveProfile = originalProfile == .headsetEarbuds
            ? .tabletopSpeakerphone
            : .headsetEarbuds
        XCTAssertNotEqual(coordinator.currentRouteSignature(), base)
        coordinator.effectiveProfile = originalProfile

        let originalMode = coordinator.activeMicrophoneMode
        coordinator.activeMicrophoneMode = originalMode == .standard ? .voiceIsolation : .standard
        XCTAssertNotEqual(coordinator.currentRouteSignature(), base)
        coordinator.activeMicrophoneMode = originalMode

        coordinator.requiresEchoWidening = !coordinator.requiresEchoWidening
        XCTAssertNotEqual(coordinator.currentRouteSignature(), base)
        coordinator.requiresEchoWidening = !coordinator.requiresEchoWidening

        coordinator.isSharedAirPodsStereoReady = !coordinator.isSharedAirPodsStereoReady
        XCTAssertNotEqual(coordinator.currentRouteSignature(), base)
        coordinator.isSharedAirPodsStereoReady = !coordinator.isSharedAirPodsStereoReady

        XCTAssertEqual(coordinator.currentRouteSignature(), base)
    }

    func testLaneCompletionWatchdogUsesCumulativeRemainingScheduledDuration() {
        let env = makePipeline()
        env.store.withLockUnchecked { state in
            state.speakerLane.generation = 3
        }
        var remainingMs = 0.0
        for index in 0..<4 {
            let updated = env.pipeline.recordScheduledLaneBufferForTesting(
                kind: .speaker,
                expectedGeneration: 3,
                bufferDurationMs: 1_500,
                nowMs: 1_000 + Double(index * 100)
            )
            remainingMs = updated ?? -1
        }
        XCTAssertEqual(remainingMs, 5_700, accuracy: 0.001)
        let lane = env.store.withLockUnchecked { $0.speakerLane }
        XCTAssertEqual(lane.activeBuffers, 4)
        XCTAssertEqual(lane.remainingScheduledAudioMs, 5_700, accuracy: 0.001)
        XCTAssertEqual(lane.scheduledAudioUpdatedAtMs, 1_300, accuracy: 0.001)

        XCTAssertEqual(
            AudioPlaybackPipeline.laneCompletionWatchdogTimeoutMs(
                remainingScheduledAudioMs: remainingMs
            ),
            8_700,
            accuracy: 0.001,
            "Four queued short buffers must extend the watchdog beyond a single buffer"
        )
        XCTAssertEqual(
            AudioPlaybackPipeline.laneCompletionWatchdogTimeoutMs(remainingScheduledAudioMs: 800),
            4_000,
            accuracy: 0.001
        )

        let beforeArmMs = ProcessInfo.processInfo.systemUptime * 1_000.0
        let deadlineMs: Double? = env.audioQueue.sync {
            env.pipeline.rearmActiveLaneCompletionWatchdogsOnQueue()
            return env.pipeline.laneCompletionWatchdogDeadlineMsForTesting(kind: .speaker)
        }
        let afterArmMs = ProcessInfo.processInfo.systemUptime * 1_000.0
        XCTAssertNotNil(deadlineMs)
        if let deadlineMs {
            XCTAssertGreaterThanOrEqual(deadlineMs - beforeArmMs, 8_700)
            XCTAssertLessThanOrEqual(deadlineMs - afterArmMs, 8_700)
        }
        env.audioQueue.sync {
            env.pipeline.cancelPendingFlushWorkItemsOnQueue()
        }
    }

    func testReplayCompletionSafetyWatchdogClearsStuckExternalPlayback() {
        let env = makePipeline()
        XCTAssertEqual(
            AudioPlaybackPipeline.replayCompletionWatchdogTimeoutMs(wavDurationMs: 1_500),
            4_500,
            accuracy: 0.001
        )
        let callback = AudioHardeningCounter()
        env.store.withLockUnchecked { state in
            state.replayGeneration = 7
            state.isExternalPlaying = true
            state.isStandaloneHistoryReplay = false
            state.pendingReplayCompletion = { callback.increment() }
        }

        env.audioQueue.sync {
            env.pipeline.armReplayCompletionWatchdogForTesting(
                expectedGeneration: 7,
                wavDurationMs: 1_500
            )
            XCTAssertTrue(env.pipeline.hasReplayCompletionWatchdogForTesting)
            XCTAssertGreaterThan(env.pipeline.replayCompletionWatchdogDeadlineMsForTesting, 0)
            env.pipeline.evaluateReplayCompletionWatchdogForTesting()
            XCTAssertFalse(env.pipeline.hasReplayCompletionWatchdogForTesting)
        }
        XCTAssertEqual(callback.value, 1)
        let cleared = env.store.withLockUnchecked { state in
            !state.isExternalPlaying && state.pendingReplayCompletion == nil
        }
        XCTAssertTrue(cleared)

        // `.dataPlayedBack` (via finishReplay) cancels the safety timer and completes once.
        let delivered = AudioHardeningCounter()
        env.store.withLockUnchecked { state in
            state.replayGeneration = 8
            state.isExternalPlaying = true
            state.pendingReplayCompletion = { delivered.increment() }
        }
        env.audioQueue.sync {
            env.pipeline.armReplayCompletionWatchdogForTesting(
                expectedGeneration: 8,
                wavDurationMs: 2_000
            )
            env.pipeline.finishReplayBufferOnQueue(expectedGeneration: 8)
            XCTAssertFalse(env.pipeline.hasReplayCompletionWatchdogForTesting)
            env.pipeline.evaluateReplayCompletionWatchdogForTesting()
        }
        XCTAssertEqual(delivered.value, 1)

        // `stopReplayOnQueue` also cancels the safety timer and drains completion once.
        let stopped = AudioHardeningCounter()
        env.store.withLockUnchecked { state in
            state.replayGeneration = 9
            state.isExternalPlaying = true
            state.pendingReplayCompletion = { stopped.increment() }
        }
        env.audioQueue.sync {
            env.pipeline.armReplayCompletionWatchdogForTesting(
                expectedGeneration: 9,
                wavDurationMs: 2_000
            )
            env.pipeline.stopReplayOnQueue()
            XCTAssertFalse(env.pipeline.hasReplayCompletionWatchdogForTesting)
            env.pipeline.evaluateReplayCompletionWatchdogForTesting()
        }
        XCTAssertEqual(stopped.value, 1)
    }

    // MARK: - Audio session explicit activation state + serialized mute

    @MainActor
    func testSessionActivationStateOnlyActiveAfterHardwareSuccessAndFailedStateRetries() async {
        let coordinator = AudioSessionCoordinator()
        let gate = AudioHardeningApplyGate()
        let calls = OSAllocatedUnfairLock<Int>(initialState: 0)
        coordinator.hardwareApplyOverrideForTesting = { profile, _ in
            let call = calls.withLock { count -> Int in
                count += 1
                return count
            }
            if call == 1 {
                gate.markStarted()
                gate.waitForRelease()
                return HardwareApplyOutcome(
                    effectiveProfile: profile,
                    isDualRouteActive: false,
                    isSharedAirPodsSessionConfigured: false,
                    isSharedAirPodsStereoReady: nil,
                    fallbackNotice: nil,
                    errorMessage: "activation failed",
                    cancelSharedAirPodsRechecks: false,
                    scheduleSharedAirPodsRecheck: false
                )
            }
            return HardwareApplyOutcome(
                effectiveProfile: profile,
                isDualRouteActive: false,
                isSharedAirPodsSessionConfigured: false,
                isSharedAirPodsStereoReady: nil,
                fallbackNotice: nil,
                errorMessage: nil,
                cancelSharedAirPodsRechecks: false,
                scheduleSharedAirPodsRecheck: false
            )
        }

        coordinator.apply(profile: .tabletopSpeakerphone)
        XCTAssertEqual(coordinator.sessionStateForTesting, .activating)
        XCTAssertFalse(coordinator.isSessionActive)
        XCTAssertFalse(coordinator.isSessionConfiguredForEffectiveProfileForTesting)
        XCTAssertTrue(coordinator.isSessionDesiredActive)

        var waited = 0
        while !gate.hasStarted && waited < 200 {
            try? await Task.sleep(for: .milliseconds(5))
            waited += 1
        }
        XCTAssertTrue(gate.hasStarted)
        gate.releaseNow()

        var stateWait = 0
        while coordinator.sessionStateForTesting == .activating && stateWait < 400 {
            try? await Task.sleep(for: .milliseconds(5))
            stateWait += 1
        }
        XCTAssertEqual(coordinator.sessionStateForTesting, .failed)
        XCTAssertFalse(coordinator.isSessionActive)
        XCTAssertFalse(coordinator.isSessionConfiguredForEffectiveProfileForTesting)
        XCTAssertFalse(coordinator.isSessionDesiredActive)
        XCTAssertNotNil(coordinator.lastError)

        XCTAssertTrue(coordinator.ensureActive(profile: .tabletopSpeakerphone))
        stateWait = 0
        while coordinator.sessionStateForTesting != .active && stateWait < 400 {
            try? await Task.sleep(for: .milliseconds(5))
            stateWait += 1
        }
        XCTAssertEqual(coordinator.sessionStateForTesting, .active)
        XCTAssertTrue(coordinator.isSessionActive)
        XCTAssertTrue(coordinator.isSessionConfiguredForEffectiveProfileForTesting)
        XCTAssertNil(coordinator.lastError)
        XCTAssertEqual(calls.withLock { $0 }, 2)
        coordinator.hardwareDeactivateOverrideForTesting = {}
        coordinator.deactivate()
    }

    @MainActor
    func testHardwareInputMuteIsSerializedAfterSessionApplyOnSessionIOQueue() async {
        let coordinator = AudioSessionCoordinator()
        let events = OSAllocatedUnfairLock<[String]>(initialState: [])
        coordinator.hardwareApplyOverrideForTesting = { profile, _ in
            events.withLock { $0.append("apply") }
            return HardwareApplyOutcome(
                effectiveProfile: profile,
                isDualRouteActive: false,
                isSharedAirPodsSessionConfigured: false,
                isSharedAirPodsStereoReady: nil,
                fallbackNotice: nil,
                errorMessage: nil,
                cancelSharedAirPodsRechecks: false,
                scheduleSharedAirPodsRecheck: false
            )
        }
        coordinator.hardwareDeactivateOverrideForTesting = {}
        AudioSessionCoordinator.setHardwareInputMuteHookForTesting({ muted in
            events.withLock { $0.append("mute:\(muted)") }
        })
        defer { AudioSessionCoordinator.setHardwareInputMuteHookForTesting(nil) }

        coordinator.apply(profile: .tabletopSpeakerphone)
        coordinator.setHardwareInputMuted(false)

        var waited = 0
        while events.withLock({ $0.count }) < 2 && waited < 400 {
            try? await Task.sleep(for: .milliseconds(5))
            waited += 1
        }
        XCTAssertEqual(events.withLock { $0 }, ["apply", "mute:false"])
        coordinator.deactivate()
    }

    // MARK: - All-zero capture liveness + runtime VPIO AEC

    func testCapturePipelineTracksConsecutiveExactAllZeroAndResetsOnNoise() {
        let store = AudioEngineStateStore()
        let pipeline = AudioCapturePipeline(
            stateStore: store,
            dspQueue: DispatchQueue(label: "ee.personal.khuu.tests.capture.zero.tracking"),
            telemetry: AudioTelemetryPublisher()
        )
        store.withLockUnchecked { state in
            state.isCapturing = true
            state.captureGeneration = 11
            state.captureSampleRate = 16_000
        }

        let zeros = [Float](repeating: 0, count: 320)
        let first = pipeline.recordConvertedSamplesForTesting(zeros, generation: 11)
        XCTAssertTrue(first.accepted)
        XCTAssertEqual(first.consecutiveAllZeroCaptureMs, 20, accuracy: 0.01)
        let second = pipeline.recordConvertedSamplesForTesting(zeros, generation: 11)
        XCTAssertEqual(second.consecutiveAllZeroCaptureMs, 40, accuracy: 0.01)

        let noise = [Float](repeating: 0.0005, count: 320)
        let reset = pipeline.recordConvertedSamplesForTesting(noise, generation: 11)
        XCTAssertEqual(reset.consecutiveAllZeroCaptureMs, 0, accuracy: 0.001)

        let stale = pipeline.recordConvertedSamplesForTesting(zeros, generation: 10)
        XCTAssertFalse(stale.accepted)
        XCTAssertEqual(stale.consecutiveAllZeroCaptureMs, 0, accuracy: 0.001)
    }

    func testAllZeroCaptureWatchdogRequestsHardwareUnmuteOnceAndBoundsRecoveryAttempts() {
        let fixture = makeEngineFixture(queueLabel: "ee.personal.khuu.tests.capture.zero.watchdog")
        let engine = fixture.engine
        let audioQueue = fixture.audioQueue
        engine.captureLivenessEngineRunningOverrideForTesting = true
        engine.captureAllZeroUnmuteThresholdMsForTesting = 100
        engine.captureAllZeroRecoveryThresholdMsForTesting = 500
        engine.sessionFormatValidatorForTesting = { false }
        engine.seedActiveCaptureStateForTesting()
        engine.seedAllZeroCaptureStateForTesting(consecutiveMs: 150)

        engine.evaluateCaptureLivenessWatchdogForTesting()
        var zeroState = engine.captureAllZeroStateForTesting
        XCTAssertTrue(zeroState.hardwareUnmuteAttempted)
        XCTAssertEqual(zeroState.recoveryAttempts, 0)
        XCTAssertTrue(engine.isCapturingForTesting)

        // At the hard recovery-attempt bound, persistent simulator/hardware silence must not
        // rebuild/roll back forever.
        engine.seedAllZeroCaptureStateForTesting(
            consecutiveMs: 10_000,
            recoveryAttempts: 2,
            hardwareUnmuteAttempted: true
        )
        engine.evaluateCaptureLivenessWatchdogForTesting()
        zeroState = engine.captureAllZeroStateForTesting
        XCTAssertEqual(zeroState.recoveryAttempts, 2)
        XCTAssertTrue(engine.isCapturingForTesting)

        engine.stopCapture()
        audioQueue.sync {}
    }

    func testRuntimeAecRequiresConfigIntentAndActualVoiceProcessingActivation() {
        XCTAssertTrue(
            LiveAudioEngine.effectiveAecConfirmedOn(
                configIntent: true,
                runtimeVoiceProcessingActive: true
            )
        )
        XCTAssertFalse(
            LiveAudioEngine.effectiveAecConfirmedOn(
                configIntent: true,
                runtimeVoiceProcessingActive: false
            )
        )
        XCTAssertFalse(
            LiveAudioEngine.effectiveAecConfirmedOn(
                configIntent: false,
                runtimeVoiceProcessingActive: true
            )
        )
        XCTAssertFalse(
            LiveAudioEngine.effectiveAecConfirmedOn(
                configIntent: false,
                runtimeVoiceProcessingActive: false
            )
        )
    }

    // MARK: - Multi-turn modelResponding, turn-scoped cancel, wedged player recovery

    func testTurnScopedModelRespondingWaitsForAllSiblingTurns() {
        let fixture = makeEngineFixture(queueLabel: "ee.personal.khuu.tests.model.turns")
        let engine = fixture.engine
        let audioQueue = fixture.audioQueue

        engine.setModelResponding(true, turnId: 1)
        engine.setModelResponding(true, turnId: 2)
        XCTAssertTrue(engine.isModelResponding)

        engine.notifyTurnCompleted(turnId: 1)
        XCTAssertTrue(
            engine.isModelResponding,
            "Completing turn 1 must not clear modelResponding while sibling turn 2 streams"
        )

        engine.setModelResponding(false, turnId: 2)
        XCTAssertFalse(engine.isModelResponding)

        engine.setModelResponding(true, turnId: 3)
        engine.setModelResponding(true, turnId: 4)
        engine.cancelLivePlayback(turnId: 3)
        audioQueue.sync {}
        XCTAssertTrue(
            engine.isModelResponding,
            "Cancelling turn 3 must not clear sibling turn 4's modelResponding"
        )
        engine.cancelLivePlayback(turnId: 4)
        audioQueue.sync {}
        XCTAssertFalse(engine.isModelResponding)
    }

    func testModelRespondingAbsoluteCapClearsDespitePendingChunks() {
        let now = AudioHardeningDoubleBox(0)
        let audioQueue = DispatchQueue(label: "ee.personal.khuu.tests.model.cap.pending.audio")
        let dspQueue = DispatchQueue(label: "ee.personal.khuu.tests.model.cap.pending.dsp")
        let engine = LiveAudioEngine(
            audioQueue: audioQueue,
            dspQueue: dspQueue,
            modelRespondingTimeoutMs: 2_500,
            modelRespondingNowMs: { now.value }
        )
        var state = EngineState()
        state.modelResponding = true
        state.respondingTurnIds = [1]
        state.modelRespondingFirstSetAtMs = 0
        state.modelRespondingAtMs = 0
        state.modelRespondingDeadlineMs = 2_500
        state.speakerLane.pendingChunks = [Data(repeating: 0x11, count: 4)]
        state.speakerLane.pendingSamples = 2
        state.speakerLane.pendingChunksSinceMs = 0

        XCTAssertFalse(engine.expireModelRespondingIfDeadlineElapsedLocked(&state, nowMs: 2_600))
        XCTAssertTrue(state.modelResponding)

        XCTAssertTrue(engine.expireModelRespondingIfDeadlineElapsedLocked(&state, nowMs: 15_000))
        XCTAssertFalse(state.modelResponding)
        XCTAssertEqual(state.modelRespondingTimeoutCount, 1)
    }

    func testPendingChunkPlaybackActivityFreshnessIsBounded() {
        XCTAssertFalse(
            LiveAudioEngine.isPendingChunkActivityFresh(
                pendingChunkCount: 0,
                pendingChunksSinceMs: 1_000,
                nowMs: 1_500,
                maxAgeMs: 5_000
            )
        )
        XCTAssertTrue(
            LiveAudioEngine.isPendingChunkActivityFresh(
                pendingChunkCount: 1,
                pendingChunksSinceMs: 1_000,
                nowMs: 1_500,
                maxAgeMs: 5_000
            )
        )
        XCTAssertFalse(
            LiveAudioEngine.isPendingChunkActivityFresh(
                pendingChunkCount: 1,
                pendingChunksSinceMs: 1_000,
                nowMs: 6_000,
                maxAgeMs: 5_000
            )
        )
    }

    func testCancelLivePlaybackDropsOnlyMatchingTurnAndKeepsSiblingActive() {
        let env = makePipeline()
        let turnOneChunk = Data(repeating: 0x11, count: 4)
        let turnThreeChunk = Data(repeating: 0x33, count: 4)
        env.store.withLockUnchecked { state in
            state.modelResponding = true
            state.respondingTurnIds = [1, 2]
            state.modelRespondingFirstSetAtMs = 100
            state.modelRespondingDeadlineMs = 9_999_999
            state.speakerLane.generation = 4
            state.speakerLane.activeBuffers = 1
            state.speakerLane.activeChunkTurnIds = [2]
            state.speakerLane.turnActive = true
            state.speakerLane.pendingChunks = [turnOneChunk, turnThreeChunk]
            state.speakerLane.pendingChunkTurnIds = [1, 3]
            state.speakerLane.pendingSamples = 4
        }

        env.audioQueue.sync {
            XCTAssertTrue(env.pipeline.cancelLivePlaybackOnQueue(turnId: 1))
        }
        var lane = env.store.withLockUnchecked { $0.speakerLane }
        XCTAssertEqual(lane.activeBuffers, 1, "Sibling active turn 2 must keep playing")
        XCTAssertEqual(lane.activeChunkTurnIds, [2])
        XCTAssertEqual(lane.pendingChunks, [turnThreeChunk])
        XCTAssertEqual(lane.pendingChunkTurnIds, [3])
        XCTAssertTrue(env.store.withLockUnchecked { $0.modelResponding })

        env.audioQueue.sync {
            XCTAssertTrue(env.pipeline.cancelLivePlaybackOnQueue(turnId: 2))
        }
        lane = env.store.withLockUnchecked { $0.speakerLane }
        XCTAssertEqual(lane.activeBuffers, 0, "Cancelling the currently playing turn stops active audio")
        XCTAssertTrue(lane.activeChunkTurnIds.isEmpty)
        XCTAssertEqual(lane.pendingChunks, [turnThreeChunk])

        env.audioQueue.sync {
            XCTAssertTrue(env.pipeline.cancelLivePlaybackOnQueue(turnId: 3))
            env.pipeline.cancelPendingFlushWorkItemsOnQueue()
        }
        lane = env.store.withLockUnchecked { $0.speakerLane }
        XCTAssertTrue(lane.pendingChunks.isEmpty)
        XCTAssertFalse(env.store.withLockUnchecked { $0.modelResponding })
    }

    func testForceFinalizeStuckLaneStopsResetsPlayerAndClearsModelResponding() {
        let env = makePipeline()
        let engine = AVAudioEngine()
        let mixer = AVAudioMixerNode()
        let speaker = AVAudioPlayerNode()
        let earbud = AVAudioPlayerNode()
        let both = AVAudioPlayerNode()
        let replay = AVAudioPlayerNode()
        let pitch = AVAudioUnitTimePitch()
        guard let format = AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: 24_000,
            channels: 1,
            interleaved: false
        ) else {
            XCTFail("Failed to build 24 kHz mono format")
            return
        }
        env.audioQueue.sync {
            env.pipeline.attachGraphOnQueue(
                engine: engine,
                mixer: mixer,
                speaker: speaker,
                earbud: earbud,
                both: both,
                replay: replay,
                pitch: pitch,
                format: format
            )
        }
        env.store.withLockUnchecked { state in
            state.modelResponding = true
            state.respondingTurnIds = [9]
            state.modelRespondingFirstSetAtMs = 100
            state.modelRespondingDeadlineMs = 9_999_999
            state.speakerLane.generation = 5
            state.speakerLane.activeBuffers = 1
            state.speakerLane.activeChunkTurnIds = [9]
            state.speakerLane.turnActive = true
            state.speakerLane.pendingChunks = [Data([1, 2])]
            state.speakerLane.pendingChunkTurnIds = [9]
        }

        env.audioQueue.sync {
            env.pipeline.forceFinalizeStuckLaneOnQueue(kind: .speaker, expectedGeneration: 5)
        }
        let lane = env.store.withLockUnchecked { $0.speakerLane }
        XCTAssertEqual(lane.activeBuffers, 0)
        XCTAssertTrue(lane.activeChunkTurnIds.isEmpty)
        XCTAssertTrue(lane.pendingChunks.isEmpty)
        XCTAssertFalse(lane.turnActive)
        XCTAssertFalse(env.store.withLockUnchecked { $0.modelResponding })
    }

    func testCaptureLivenessWatchdogDefersDuringPendingConfigRecovery() {
        let fixture = makeEngineFixture(queueLabel: "ee.personal.khuu.tests.capture.config.defer")
        let engine = fixture.engine
        let audioQueue = fixture.audioQueue
        let rebuildAttempts = AudioHardeningIntBox(0)
        engine.sessionFormatValidatorForTesting = { false }
        engine.buildGraphAttemptObserverForTesting = { _ in
            rebuildAttempts.value += 1
        }
        engine.captureLivenessEngineRunningOverrideForTesting = false
        engine.seedActiveCaptureStateForTesting()
        engine.setPendingConfigReconfigureForTesting(true)

        engine.evaluateCaptureLivenessWatchdogForTesting()
        XCTAssertEqual(
            rebuildAttempts.value,
            0,
            "Liveness watchdog must defer instead of rebuilding while configuration recovery is pending"
        )
        XCTAssertTrue(engine.isCapturingForTesting)

        engine.setPendingConfigReconfigureForTesting(false)
        engine.stopCapture()
        audioQueue.sync {}
    }

    func testCaptureRequestedOrActiveTracksInFlightStartAndClearsOnRollback() {
        let fixture = makeEngineFixture(queueLabel: "ee.personal.khuu.tests.capture.requested")
        let engine = fixture.engine
        let audioQueue = fixture.audioQueue
        engine.sessionFormatValidatorForTesting = { false }

        XCTAssertFalse(engine.isCaptureRequestedOrActive)
        engine.startCapture(clearManualBuffer: false)
        XCTAssertTrue(
            engine.isCaptureRequestedOrActive,
            "in-flight startCapture must mark capture requested synchronously to prevent duplicate tap installs"
        )

        let rollback = engine.simulateCaptureStartFailureForTesting()
        XCTAssertFalse(rollback.isCapturing)
        XCTAssertTrue(rollback.generationAdvanced)
        XCTAssertFalse(
            engine.isCaptureRequestedOrActive,
            "failed capture rollback must clear captureRequested so route healing can retry"
        )

        engine.stopCapture()
        audioQueue.sync {}
    }

    func testNonVpioEnginePrimingAccessesInputNodeBeforeStart() {
        let fixture = makeEngineFixture(queueLabel: "ee.personal.khuu.tests.engine.nonvpio.prime")
        let engine = fixture.engine
        let audioQueue = fixture.audioQueue
        var cfg = AudioCaptureConfig()
        cfg.aecConfirmedOn = false
        engine.updateConfig(cfg)
        engine.sessionFormatValidatorForTesting = { true }

        _ = try? engine.prepareEngineForTesting()

        XCTAssertTrue(engine.didPrimeInputNodeBeforeStartForTesting)
        XCTAssertFalse(engine.isVoiceProcessingActive)
        engine.stopAll()
        audioQueue.sync {}
    }

    @MainActor
    func testDualRouteSettleRecheckIsIdempotentAndFallsBackToTabletop() async {
        let coordinator = AudioSessionCoordinator()
        coordinator.eligibleSecondaryDeviceOverrideForTesting = { true }
        coordinator.dualRouteRecheckDelaysMsForTesting = [10, 10]
        coordinator.sessionDeactivateDelayMsForTesting = 0
        let applyCalls = AudioHardeningCallsBox()
        coordinator.hardwareApplyOverrideForTesting = { profile, intent in
            applyCalls.append(profile, intent)
            switch profile {
            case .dualRouteWhisper:
                return HardwareApplyOutcome(
                    effectiveProfile: .dualRouteWhisper,
                    isDualRouteActive: false,
                    isDualRouteSessionConfigured: true,
                    isSharedAirPodsSessionConfigured: false,
                    isSharedAirPodsStereoReady: nil,
                    fallbackNotice: "Connecting earbuds for DualRoute Whisper…",
                    errorMessage: nil,
                    cancelSharedAirPodsRechecks: false,
                    scheduleSharedAirPodsRecheck: false,
                    cancelDualRouteRechecks: false,
                    scheduleDualRouteRecheck: true
                )
            case .tabletopSpeakerphone, .headsetEarbuds, .carAudio, .sharedAirPods:
                return HardwareApplyOutcome(
                    effectiveProfile: profile,
                    isDualRouteActive: false,
                    isDualRouteSessionConfigured: false,
                    isSharedAirPodsSessionConfigured: false,
                    isSharedAirPodsStereoReady: nil,
                    fallbackNotice: nil,
                    errorMessage: nil,
                    cancelSharedAirPodsRechecks: false,
                    scheduleSharedAirPodsRecheck: false,
                    cancelDualRouteRechecks: false,
                    scheduleDualRouteRecheck: false
                )
            }
        }
        coordinator.hardwareDeactivateOverrideForTesting = {}

        XCTAssertTrue(coordinator.ensureActive(
            profile: .dualRouteWhisper,
            intent: .tabletopFarField
        ))

        var waited = 0
        while (coordinator.sessionStateForTesting != .active
                || coordinator.effectiveProfile != .dualRouteWhisper
                || !coordinator.isDualRouteSessionConfigured)
            && waited < 200 {
            try? await Task.sleep(for: .milliseconds(5))
            waited += 1
        }
        XCTAssertEqual(coordinator.sessionStateForTesting, .active)
        XCTAssertEqual(coordinator.effectiveProfile, .dualRouteWhisper)
        XCTAssertTrue(coordinator.isDualRouteSessionConfigured)
        XCTAssertFalse(coordinator.isDualRouteActive)
        XCTAssertNotNil(coordinator.dualRouteRecheckTaskForTesting)
        XCTAssertEqual(applyCalls.count, 1)

        // While settling, ensureActive must be idempotent and must not re-run hardware apply.
        XCTAssertTrue(coordinator.ensureActive(
            profile: .dualRouteWhisper,
            intent: .tabletopFarField
        ))
        XCTAssertEqual(applyCalls.count, 1)

        // Short recheck ladder exhausts without split channels and falls back cleanly to tabletop.
        waited = 0
        while (applyCalls.count < 2 || coordinator.sessionStateForTesting != .active)
            && waited < 400 {
            try? await Task.sleep(for: .milliseconds(5))
            waited += 1
        }
        XCTAssertEqual(coordinator.sessionStateForTesting, .active)
        XCTAssertEqual(coordinator.effectiveProfile, .tabletopSpeakerphone)
        XCTAssertFalse(coordinator.isDualRouteSessionConfigured)
        XCTAssertFalse(coordinator.isDualRouteActive)
        XCTAssertNil(coordinator.dualRouteRecheckTaskForTesting)
        XCTAssertEqual(
            coordinator.fallbackNotice,
            "DualRoute split unavailable; using Tabletop Speakerphone."
        )
        XCTAssertEqual(applyCalls.count, 2)
        XCTAssertEqual(applyCalls.values.first?.0, .dualRouteWhisper)
        XCTAssertEqual(applyCalls.values.last?.0, .tabletopSpeakerphone)
        XCTAssertEqual(coordinator.activeProfile, .dualRouteWhisper)

        coordinator.deactivate()
        AudioSessionCoordinator.sessionIOQueue.sync {}
    }

    func testResolveTargetLaneKindHonorsStereoAndDualRouteSplitReadiness() {
        let laneCases: [(bus: AudioOutputBus, expected: PlaybackLaneKind)] = [
            (.earbudsOnly, .earbud),
            (.speakerOnly, .speaker),
            (.defaultBus, .both),
        ]
        for laneCase in laneCases {
            // Stereo earbud split alone is sufficient.
            XCTAssertEqual(
                AudioPlaybackPipeline.resolveTargetLaneKind(
                    bus: laneCase.bus,
                    stereoEarbudSplitActive: true,
                    dualRouteSplitActive: false,
                    supportsIndependentSplit: false,
                    dualRouteChannelMapApplied: false
                ),
                laneCase.expected
            )
            // DualRoute requires split active + independent-capable topology + applied channel map.
            XCTAssertEqual(
                AudioPlaybackPipeline.resolveTargetLaneKind(
                    bus: laneCase.bus,
                    stereoEarbudSplitActive: false,
                    dualRouteSplitActive: true,
                    supportsIndependentSplit: true,
                    dualRouteChannelMapApplied: true
                ),
                laneCase.expected
            )
            // Neither split path ready falls back to the speaker lane.
            XCTAssertEqual(
                AudioPlaybackPipeline.resolveTargetLaneKind(
                    bus: laneCase.bus,
                    stereoEarbudSplitActive: false,
                    dualRouteSplitActive: false,
                    supportsIndependentSplit: true,
                    dualRouteChannelMapApplied: true
                ),
                .speaker
            )
            XCTAssertEqual(
                AudioPlaybackPipeline.resolveTargetLaneKind(
                    bus: laneCase.bus,
                    stereoEarbudSplitActive: false,
                    dualRouteSplitActive: true,
                    supportsIndependentSplit: false,
                    dualRouteChannelMapApplied: true
                ),
                .speaker
            )
            XCTAssertEqual(
                AudioPlaybackPipeline.resolveTargetLaneKind(
                    bus: laneCase.bus,
                    stereoEarbudSplitActive: false,
                    dualRouteSplitActive: true,
                    supportsIndependentSplit: true,
                    dualRouteChannelMapApplied: false
                ),
                .speaker
            )
        }
    }

}
