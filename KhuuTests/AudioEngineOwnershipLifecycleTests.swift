import KhuuCore
import Foundation
import os
import XCTest
@testable import Khuu

private final class TestClock: @unchecked Sendable {
    private let lock = OSAllocatedUnfairLock(uncheckedState: 1_000.0)

    var nowMs: Double {
        get { lock.withLockUnchecked { $0 } }
        set { lock.withLockUnchecked { $0 = newValue } }
    }

    func advance(byMs ms: Double) {
        lock.withLockUnchecked { $0 += ms }
    }
}

private final class TestCounter: @unchecked Sendable {
    private let lock = OSAllocatedUnfairLock(uncheckedState: 0)

    var value: Int {
        lock.withLockUnchecked { $0 }
    }

    func increment() {
        lock.withLockUnchecked { $0 += 1 }
    }
}

private final class QueueGate: @unchecked Sendable {
    let entered = DispatchSemaphore(value: 0)
    let proceed = DispatchSemaphore(value: 0)
}

final class AudioEngineOwnershipLifecycleTests: XCTestCase {
    private func makeEngine(
        queueSuffix: String,
        nowMs: (@Sendable () -> Double)? = nil
    ) -> (engine: LiveAudioEngine, audioQueue: DispatchQueue) {
        let audioQueue = DispatchQueue(label: "ee.personal.khuu.tests.audio.\(queueSuffix)")
        let dspQueue = DispatchQueue(label: "ee.personal.khuu.tests.dsp.\(queueSuffix)")
        let engine: LiveAudioEngine
        if let nowMs {
            engine = LiveAudioEngine(
                audioQueue: audioQueue,
                dspQueue: dspQueue,
                modelRespondingNowMs: nowMs
            )
        } else {
            engine = LiveAudioEngine(audioQueue: audioQueue, dspQueue: dspQueue)
        }
        return (engine: engine, audioQueue: audioQueue)
    }

    func testReleaseOwnershipClearsStateChangeListenerAtomicallyAndRebindingWorks() {
        let engine = LiveAudioEngine()
        let fired = TestCounter()
        let lease = engine.acquireOwnership(
            .conversation,
            callbacks: AudioEngineCallbacks(onStateChanged: { fired.increment() })
        )
        engine.emitEngineStateChanged()
        XCTAssertEqual(fired.value, 1)

        engine.releaseOwnership(lease)
        engine.emitEngineStateChanged()
        XCTAssertEqual(fired.value, 1)

        // Legacy setStateChangeListener binding must not survive a lease release either.
        let legacyFired = TestCounter()
        let secondLease = engine.acquireOwnership(.conversation, callbacks: AudioEngineCallbacks())
        engine.setStateChangeListener { legacyFired.increment() }
        engine.emitEngineStateChanged()
        XCTAssertEqual(legacyFired.value, 1)
        engine.releaseOwnership(secondLease)
        engine.emitEngineStateChanged()
        XCTAssertEqual(legacyFired.value, 1)

        // Re-acquiring ownership and re-binding works after release.
        let reboundFired = TestCounter()
        let thirdLease = engine.acquireOwnership(.conversation, callbacks: AudioEngineCallbacks())
        engine.setStateChangeListener { reboundFired.increment() }
        engine.emitEngineStateChanged()
        XCTAssertEqual(reboundFired.value, 1)
        engine.releaseOwnership(thirdLease)
        engine.emitEngineStateChanged()
        XCTAssertEqual(reboundFired.value, 1)
    }

    func testOwnershipHandoffReplacesListenerAndStaleReleaseIsIgnored() {
        let fixture = makeEngine(queueSuffix: "handoff")
        let engine = fixture.engine
        let audioQueue = fixture.audioQueue
        let oldFired = TestCounter()
        let newFired = TestCounter()

        let conversation = engine.acquireOwnership(
            .conversation,
            callbacks: AudioEngineCallbacks(onStateChanged: { oldFired.increment() })
        )
        let walkie = engine.acquireOwnership(
            .walkie,
            callbacks: AudioEngineCallbacks(onStateChanged: { newFired.increment() })
        )
        XCTAssertEqual(engine.ownershipHandoffCount, 1)
        audioQueue.sync {}

        engine.emitEngineStateChanged()
        XCTAssertEqual(oldFired.value, 0)
        XCTAssertEqual(newFired.value, 1)

        // Releasing the superseded conversation lease must not clear the walkie listener.
        engine.releaseOwnership(conversation)
        engine.emitEngineStateChanged()
        XCTAssertEqual(newFired.value, 2)

        engine.releaseOwnership(walkie)
        engine.emitEngineStateChanged()
        XCTAssertEqual(newFired.value, 2)
        audioQueue.sync {}
    }

    func testQueuedReleaseStopIsSkippedWhenNewerLeaseAcquired() {
        let fixture = makeEngine(queueSuffix: "release.race")
        let engine = fixture.engine
        let audioQueue = fixture.audioQueue
        let gate = QueueGate()

        // Hold audioQueue so the queued release stop cannot run until after a newer lease exists.
        audioQueue.async {
            gate.entered.signal()
            gate.proceed.wait()
        }
        XCTAssertEqual(gate.entered.wait(timeout: .now() + 1.0), .success)

        let oldLease = engine.acquireOwnership(
            .conversation,
            callbacks: AudioEngineCallbacks(onCaptureFrame: { _ in })
        )
        engine.releaseOwnership(oldLease)
        let newLease = engine.acquireOwnership(
            .conversation,
            callbacks: AudioEngineCallbacks(onCaptureFrame: { _ in })
        )

        gate.proceed.signal()
        audioQueue.sync {}

        XCTAssertEqual(engine.queuedReleaseStopSkippedCount, 1)
        XCTAssertEqual(engine.queuedReleaseStopAppliedCount, 0)
        XCTAssertNotNil(engine.onCaptureFrame)

        engine.releaseOwnership(newLease)
        audioQueue.sync {}
        XCTAssertEqual(engine.queuedReleaseStopAppliedCount, 1)
        XCTAssertNil(engine.onCaptureFrame)
    }

    func testLastOwnerReleaseStopsCaptureAndClearsModelResponding() {
        let fixture = makeEngine(queueSuffix: "lastowner")
        let engine = fixture.engine
        let audioQueue = fixture.audioQueue

        let lease = engine.acquireOwnership(.walkie, callbacks: AudioEngineCallbacks())
        engine.setModelResponding(true)
        XCTAssertTrue(engine.isModelResponding)

        engine.releaseOwnership(lease)
        XCTAssertFalse(engine.isModelResponding)
        audioQueue.sync {}

        XCTAssertEqual(engine.queuedReleaseStopAppliedCount, 1)
        XCTAssertEqual(engine.queuedReleaseStopSkippedCount, 0)
    }

    func testModelRespondingDeadlineClearsAndNotifies() {
        let clock = TestClock()
        let engine = LiveAudioEngine(
            modelRespondingTimeoutMs: 2_500,
            modelRespondingNowMs: { clock.nowMs }
        )
        let fired = TestCounter()
        let lease = engine.acquireOwnership(
            .conversation,
            callbacks: AudioEngineCallbacks(onStateChanged: { fired.increment() })
        )

        engine.setModelResponding(true)
        XCTAssertTrue(engine.isModelResponding)

        clock.advance(byMs: 2_499)
        engine.evaluateModelRespondingDeadlineForTesting()
        XCTAssertTrue(engine.isModelResponding)
        XCTAssertEqual(engine.modelRespondingTimeoutCount, 0)
        XCTAssertEqual(fired.value, 0)

        clock.advance(byMs: 1)
        engine.evaluateModelRespondingDeadlineForTesting()
        XCTAssertFalse(engine.isModelResponding)
        XCTAssertEqual(engine.modelRespondingTimeoutCount, 1)
        XCTAssertEqual(fired.value, 1)

        // Progress refreshes the deadline rather than leaving the original expiry armed.
        engine.setModelResponding(true)
        clock.advance(byMs: 2_000)
        engine.noteModelProgress()
        clock.advance(byMs: 1_000)
        engine.evaluateModelRespondingDeadlineForTesting()
        XCTAssertTrue(engine.isModelResponding)

        clock.advance(byMs: 1_500)
        engine.evaluateModelRespondingDeadlineForTesting()
        XCTAssertFalse(engine.isModelResponding)
        XCTAssertEqual(engine.modelRespondingTimeoutCount, 2)
        XCTAssertEqual(fired.value, 2)

        engine.releaseOwnership(lease)
    }

    func testModelRespondingClearsOnTurnCompletionFlushAndReconnectReset() {
        let clock = TestClock()
        let fixture = makeEngine(queueSuffix: "respond", nowMs: { clock.nowMs })
        let engine = fixture.engine
        let audioQueue = fixture.audioQueue
        let lease = engine.acquireOwnership(.conversation, callbacks: AudioEngineCallbacks())

        engine.setModelResponding(true)
        engine.notifyTurnCompleted()
        XCTAssertFalse(engine.isModelResponding)

        engine.setModelResponding(true)
        engine.flushLivePlayback()
        audioQueue.sync {}
        XCTAssertFalse(engine.isModelResponding)

        engine.setModelResponding(true)
        engine.clearCapturedTurnAudio()
        XCTAssertFalse(engine.isModelResponding)

        XCTAssertEqual(engine.modelRespondingTimeoutCount, 0)
        engine.releaseOwnership(lease)
        audioQueue.sync {}
    }

    @MainActor
    func testAudioRoutePreferredProfileAndActivityLifecycleDoNotActivateWhenIdle() {
        let route = AudioRouteController()
        XCTAssertFalse(route.isSessionActive)
        XCTAssertFalse(route.isSessionDesiredActive)
        XCTAssertFalse(route.hasActiveAudioActivity)

        route.setPreferredProfile(.headsetEarbuds, intent: .handheldDirectional)
        XCTAssertEqual(route.activeProfile, .headsetEarbuds)
        XCTAssertEqual(route.activeCaptureIntent, .handheldDirectional)
        XCTAssertEqual(route.effectiveProfile, .headsetEarbuds)
        XCTAssertFalse(route.isSessionActive)
        XCTAssertFalse(route.isSessionDesiredActive)

        let first = route.beginAudioActivity()
        let second = route.beginAudioActivity()
        XCTAssertEqual(route.activeAudioActivityCount, 2)
        XCTAssertTrue(route.hasActiveAudioActivity)

        route.endAudioActivity(first)
        XCTAssertEqual(route.activeAudioActivityCount, 1)
        // Ending an already-ended token is a safe no-op.
        route.endAudioActivity(first)
        XCTAssertEqual(route.activeAudioActivityCount, 1)

        route.endAudioActivity(second)
        XCTAssertEqual(route.activeAudioActivityCount, 0)
        XCTAssertFalse(route.hasActiveAudioActivity)
        XCTAssertFalse(route.isSessionActive)
        XCTAssertFalse(route.isSessionDesiredActive)

        route.deactivate()
        route.deactivate()
        XCTAssertFalse(route.isSessionActive)
        XCTAssertFalse(route.isSessionDesiredActive)
        XCTAssertFalse(route.hasActiveAudioActivity)
        XCTAssertEqual(route.activeProfile, .headsetEarbuds)
    }

    @MainActor
    func testAudioRouteDeactivateResetsStateAfterApplySuccessOrFailure() {
        let route = AudioRouteController()
        route.sessionActivationOverrideForTesting = { _, _ in true }
        route.apply(profile: .tabletopSpeakerphone)
        XCTAssertTrue(route.isSessionActive)
        XCTAssertTrue(route.isSessionDesiredActive)

        let token = route.beginAudioActivity()
        route.endAudioActivity(token)
        route.deactivate()
        route.deactivate()

        XCTAssertFalse(route.isSessionActive)
        XCTAssertFalse(route.isSessionDesiredActive)
        XCTAssertFalse(route.hasActiveAudioActivity)

        route.sessionActivationOverrideForTesting = { _, _ in false }
        route.apply(profile: .tabletopSpeakerphone)
        // A failed apply must not leave stale desired-active state behind.
        XCTAssertFalse(route.isSessionActive)
        XCTAssertFalse(route.isSessionDesiredActive)
    }

    func testAudioTelemetryPublisherThrottlesUIUpdatesAndResetsThrottle() {
        let telemetry = AudioTelemetryPublisher(minIntervalMs: 50)

        XCTAssertTrue(
            telemetry.shouldEmitUIUpdate(
                nowMs: 1_000,
                gateOpen: false,
                shielded: false,
                shieldReason: .open,
                isAmbientNoisy: false
            )
        )
        XCTAssertFalse(
            telemetry.shouldEmitUIUpdate(
                nowMs: 1_020,
                gateOpen: false,
                shielded: false,
                shieldReason: .open,
                isAmbientNoisy: false
            )
        )
        // State transition emits immediately without waiting for the 50 ms interval.
        XCTAssertTrue(
            telemetry.shouldEmitUIUpdate(
                nowMs: 1_020,
                gateOpen: true,
                shielded: false,
                shieldReason: .open,
                isAmbientNoisy: false
            )
        )

        telemetry.resetThrottle()
        XCTAssertTrue(
            telemetry.shouldEmitUIUpdate(
                nowMs: 1_030,
                gateOpen: false,
                shielded: false,
                shieldReason: .open,
                isAmbientNoisy: false
            )
        )
        XCTAssertFalse(
            telemetry.shouldEmitUIUpdate(
                nowMs: 1_040,
                gateOpen: false,
                shielded: false,
                shieldReason: .open,
                isAmbientNoisy: false
            )
        )
    }

    func testAudioTelemetryPublisherMeterTracksNoiseFloorAndClippingWindow() {
        let telemetry = AudioTelemetryPublisher()
        XCTAssertEqual(telemetry.noiseFloor, 0.0025, accuracy: 0.0001)

        telemetry.resetMeterWindowForNewCapture()
        let frozen = telemetry.updateMeter(
            frameRms: 0.02,
            sampleCount: 100,
            clippedSamples: 5,
            freezeNoiseFloor: true
        )
        XCTAssertEqual(frozen.noiseFloor, 0.0025, accuracy: 0.0001)
        XCTAssertEqual(frozen.clippingRatio, 0.05, accuracy: 0.0001)

        let quiet = telemetry.updateMeter(
            frameRms: 0.001,
            sampleCount: 100,
            clippedSamples: 0,
            freezeNoiseFloor: false
        )
        XCTAssertLessThan(quiet.noiseFloor, 0.0025)
    }

    func testAudioCapturePipelineIdleSilencePauseSuppressesRedundantFrames() {
        let dspQueue = DispatchQueue(label: "ee.personal.khuu.tests.capture.pause")
        let store = AudioEngineStateStore()
        let telemetry = AudioTelemetryPublisher()
        let pipeline = AudioCapturePipeline(stateStore: store, dspQueue: dspQueue, telemetry: telemetry)

        var config = AudioCaptureConfig()
        config.turnMode = "auto"
        config.isSonioxIdlePauseEligible = true
        config.idleSilencePauseMs = 40

        XCTAssertFalse(
            pipeline.updateIdleSilencePauseOnDspQueue(
                gateOpen: false,
                modelOrPlaybackActive: false,
                config: config
            )
        )
        XCTAssertTrue(
            pipeline.updateIdleSilencePauseOnDspQueue(
                gateOpen: false,
                modelOrPlaybackActive: false,
                config: config
            )
        )
        // Any gate/model activity wakes the stream immediately.
        XCTAssertFalse(
            pipeline.updateIdleSilencePauseOnDspQueue(
                gateOpen: true,
                modelOrPlaybackActive: false,
                config: config
            )
        )
        pipeline.resetIdleSilencePauseOnDspQueue()
    }

    @MainActor
    func testAudioSessionCoordinatorBacksRouteFacadeState() {
        let coordinator = AudioSessionCoordinator()
        coordinator.setPreferredProfile(.headsetEarbuds, intent: .handheldDirectional)
        XCTAssertEqual(coordinator.activeProfile, .headsetEarbuds)
        XCTAssertEqual(coordinator.effectiveProfile, .headsetEarbuds)
        XCTAssertEqual(coordinator.activeCaptureIntent, .handheldDirectional)
        XCTAssertFalse(coordinator.isSessionActive)

        let token = coordinator.beginAudioActivity()
        XCTAssertEqual(coordinator.activeAudioActivityCount, 1)
        coordinator.endAudioActivity(token)
        XCTAssertEqual(coordinator.activeAudioActivityCount, 0)

        XCTAssertTrue(
            AudioSessionCoordinator.isNarrowbandSampleRate(
                8_000,
                isBluetoothRoute: true,
                isCarAudioRoute: false
            )
        )
        XCTAssertEqual(
            AudioSessionCoordinator.sharedAirPodsRouteState(
                outputs: [(.bluetoothA2DP, nil)],
                totalOutputChannels: 2
            ),
            .stereoReady
        )
    }
}
