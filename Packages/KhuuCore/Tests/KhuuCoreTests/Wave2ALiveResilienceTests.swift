import Foundation
import Testing
@testable import KhuuCore

@Suite("Wave 2A LiveStreamWatchdog resilience")
struct Wave2AStreamWatchdogTests {
    @Test("Confirmed-speech accumulation ignores invalid frames, resolves clocks, and resets")
    func confirmedSpeechAccumulationAndReset() {
        var watchdog = LiveStreamWatchdog()
        #expect(watchdog.unansweredSpeechThresholdMs == 18_000)
        #expect(watchdog.unansweredSpeechMinDurationMs == 1_200)
        #expect(watchdog.unansweredSpeechStartedAtMs == nil)
        #expect(watchdog.unansweredSpeechAccumulatedMs == 0)

        for invalid in [Double.nan, .infinity, -.infinity, 0, -20] {
            watchdog.noteConfirmedSpeechFrame(durationMs: invalid, nowMs: 100)
        }
        #expect(watchdog.unansweredSpeechStartedAtMs == nil)
        #expect(watchdog.unansweredSpeechAccumulatedMs == 0)

        watchdog.noteConfirmedSpeechFrame(nowMs: 500)
        #expect(watchdog.unansweredSpeechStartedAtMs == 500)
        #expect(watchdog.unansweredSpeechAccumulatedMs == 20)
        watchdog.noteConfirmedSpeechFrame(durationMs: 100, nowMs: 600)
        #expect(watchdog.unansweredSpeechStartedAtMs == 500)
        #expect(watchdog.unansweredSpeechAccumulatedMs == 120)

        var monotonic = LiveStreamWatchdog()
        monotonic.noteConfirmedSpeechFrame(durationMs: 20, nowMs: .nan)
        #expect(monotonic.unansweredSpeechStartedAtMs?.isFinite == true)
        #expect(monotonic.unansweredSpeechAccumulatedMs == 20)

        watchdog.reset()
        #expect(watchdog.unansweredSpeechStartedAtMs == nil)
        #expect(watchdog.unansweredSpeechAccumulatedMs == 0)

        watchdog.noteConfirmedSpeechFrame(durationMs: 900, nowMs: 1_000)
        #expect(watchdog.unansweredSpeechAccumulatedMs == 900)
        let cleared = watchdog.noteServerFrame(nowMs: 2_000)
        #expect(!cleared)
        #expect(watchdog.unansweredSpeechStartedAtMs == nil)
        #expect(watchdog.unansweredSpeechAccumulatedMs == 0)
    }

    @Test("Guard states clear confirmed-speech accumulation and manual mode never stalls from it")
    func confirmedSpeechGuardAndManualMode() {
        for state in [LiveStreamState.idle, .connecting, .reconnecting] {
            var watchdog = LiveStreamWatchdog()
            watchdog.noteConfirmedSpeechFrame(durationMs: 1_200, nowMs: 0)
            #expect(watchdog.unansweredSpeechAccumulatedMs == 1_200)
            let decision = watchdog.evaluate(
                liveMode: "auto",
                liveState: state,
                activeTurnsCount: 1,
                isVoiceDetected: true,
                nowMs: 100
            )
            #expect(!decision.stalled)
            #expect(watchdog.unansweredSpeechStartedAtMs == nil)
            #expect(watchdog.unansweredSpeechAccumulatedMs == 0)
        }

        var nilMode = LiveStreamWatchdog()
        nilMode.noteConfirmedSpeechFrame(durationMs: 1_200, nowMs: 0)
        _ = nilMode.evaluate(
            liveMode: nil,
            liveState: .listening,
            activeTurnsCount: 0,
            isVoiceDetected: true,
            nowMs: 100
        )
        #expect(nilMode.unansweredSpeechStartedAtMs == nil)
        #expect(nilMode.unansweredSpeechAccumulatedMs == 0)

        var manual = LiveStreamWatchdog()
        manual.noteConfirmedSpeechFrame(durationMs: 1_200, nowMs: 0)
        let manualDecision = manual.evaluate(
            liveMode: "manual",
            liveState: .listening,
            activeTurnsCount: 0,
            isVoiceDetected: true,
            nowMs: 100_000
        )
        #expect(!manualDecision.stalled)
        #expect(!manualDecision.shouldForceReconnect)
    }

    @Test("Confirmed speech stalls and force-reconnects once per episode and rearms on server frame")
    func confirmedSpeechDeafASRWatchdog() {
        var watchdog = LiveStreamWatchdog()

        // 59 * 20ms = 1,180ms, just below the 1,200ms min speech duration.
        for index in 0..<59 {
            watchdog.noteConfirmedSpeechFrame(nowMs: Double(index * 20))
        }
        #expect(watchdog.unansweredSpeechStartedAtMs == 0)
        #expect(watchdog.unansweredSpeechAccumulatedMs == 1_180)
        let belowMinDuration = watchdog.evaluate(
            liveMode: "auto",
            liveState: .listening,
            activeTurnsCount: 0,
            isVoiceDetected: false,
            nowMs: 1_200
        )
        #expect(!belowMinDuration.stalled)
        #expect(watchdog.unansweredSpeechStartedAtMs == 0)
        #expect(watchdog.unansweredSpeechAccumulatedMs == 1_180)

        watchdog.noteConfirmedSpeechFrame(nowMs: 1_200)
        #expect(watchdog.unansweredSpeechAccumulatedMs == 1_200)

        let beforeThreshold = watchdog.evaluate(
            liveMode: "auto",
            liveState: .listening,
            activeTurnsCount: 0,
            isVoiceDetected: false,
            nowMs: 17_999
        )
        #expect(beforeThreshold == StreamWatchdogDecision(
            stalled: false,
            stallStateChanged: false,
            shouldForceReconnect: false
        ))
        #expect(watchdog.unansweredSpeechStartedAtMs == 0)
        #expect(watchdog.unansweredSpeechAccumulatedMs == 1_200)
        #expect(!watchdog.isStreamStalled)

        let stalled = watchdog.evaluate(
            liveMode: "auto",
            liveState: .listening,
            activeTurnsCount: 0,
            isVoiceDetected: false,
            nowMs: 18_000
        )
        #expect(stalled == StreamWatchdogDecision(
            stalled: true,
            stallStateChanged: true,
            shouldForceReconnect: true
        ))
        #expect(watchdog.isStreamStalled)
        #expect(watchdog.didForceReconnectForStall)

        // Same episode never fires a second force reconnect.
        let duplicate = watchdog.evaluate(
            liveMode: "auto",
            liveState: .listening,
            activeTurnsCount: 0,
            isVoiceDetected: false,
            nowMs: 18_100
        )
        #expect(duplicate == StreamWatchdogDecision(
            stalled: true,
            stallStateChanged: false,
            shouldForceReconnect: false
        ))

        let recovered = watchdog.noteServerFrame(nowMs: 19_000)
        #expect(recovered)
        #expect(!watchdog.isStreamStalled)
        #expect(watchdog.unansweredSpeechStartedAtMs == nil)
        #expect(watchdog.unansweredSpeechAccumulatedMs == 0)
        #expect(!watchdog.didForceReconnectForStall)

        // A second confirmed-speech episode later in a long session can force again.
        watchdog.noteConfirmedSpeechFrame(durationMs: 1_200, nowMs: 19_000)
        let secondEpisode = watchdog.evaluate(
            liveMode: "auto",
            liveState: .listening,
            activeTurnsCount: 0,
            isVoiceDetected: false,
            nowMs: 37_000
        )
        #expect(secondEpisode == StreamWatchdogDecision(
            stalled: true,
            stallStateChanged: true,
            shouldForceReconnect: true
        ))
    }

    @Test("Confirmed-speech baseline respects the latest server frame timestamp")
    func confirmedSpeechBaselineUsesLastServerFrame() {
        var watchdog = LiveStreamWatchdog()
        watchdog.noteConfirmedSpeechFrame(durationMs: 1_200, nowMs: 1_000)
        watchdog.lastServerFrameAtMs = 5_000

        let before = watchdog.evaluate(
            liveMode: "auto",
            liveState: .listening,
            activeTurnsCount: 0,
            isVoiceDetected: false,
            nowMs: 22_999
        )
        #expect(!before.stalled)
        #expect(!before.shouldForceReconnect)

        let atThreshold = watchdog.evaluate(
            liveMode: "auto",
            liveState: .listening,
            activeTurnsCount: 0,
            isVoiceDetected: false,
            nowMs: 23_000
        )
        #expect(atThreshold.stalled)
        #expect(atThreshold.stallStateChanged)
        #expect(atThreshold.shouldForceReconnect)
    }

    @Test("Active translation stall still wins over confirmed-speech path")
    func activeTranslationStallUnchanged() {
        var watchdog = LiveStreamWatchdog()
        watchdog.noteConfirmedSpeechFrame(durationMs: 1_200, nowMs: 0)
        _ = watchdog.evaluate(
            liveMode: "auto",
            liveState: .translating,
            activeTurnsCount: 0,
            isVoiceDetected: false,
            nowMs: 0
        )
        let stalled = watchdog.evaluate(
            liveMode: "auto",
            liveState: .translating,
            activeTurnsCount: 0,
            isVoiceDetected: false,
            nowMs: 6_001
        )
        #expect(stalled.stalled)
        #expect(!stalled.shouldForceReconnect)
        let forced = watchdog.evaluate(
            liveMode: "auto",
            liveState: .translating,
            activeTurnsCount: 0,
            isVoiceDetected: false,
            nowMs: 6_001 + 15_000
        )
        #expect(forced.shouldForceReconnect)
    }
}

@Suite("Wave 2A WebSocket recovery snapshot")
struct Wave2ARecoverySnapshotTests {
    @Test("isRetryableDegraded defaults false, round-trips true, and participates in equality")
    func retryableDegradedSnapshotField() {
        let legacy = WebSocketRecoverySnapshot(
            phase: .degraded,
            retryDelaySeconds: 1.6,
            message: "down"
        )
        #expect(!legacy.isRetryableDegraded)
        #expect(legacy.isTerminal)
        #expect(legacy.shouldClearTransientState)

        let retryable = WebSocketRecoverySnapshot(
            phase: .degraded,
            isRetryableDegraded: true
        )
        #expect(retryable.isRetryableDegraded)
        #expect(retryable.isTerminal)
        #expect(retryable != legacy)
        #expect(retryable != WebSocketRecoverySnapshot(phase: .degraded))
        #expect(
            WebSocketRecoverySnapshot(phase: .connected)
                == WebSocketRecoverySnapshot(phase: .connected, isRetryableDegraded: false)
        )
    }
}

@Suite("Wave 2A speech gate noise-floor ceilings")
struct Wave2ASpeechGateCeilingTests {
    private let silence = Data(count: 640)
    private let speech = Data(repeating: 0x22, count: 640)

    private func input(
        rms: Double,
        noiseFloor: Double,
        whisperSafe: Bool,
        playbackActive: Bool = false,
        fullDuplexAec: Bool = false,
        nowMs: Double,
        config: LiveSpeechGateConfig? = nil
    ) -> SpeechGateRawFrameInput {
        SpeechGateRawFrameInput(
            pcm16: speech,
            silencePCM16: silence,
            samplesLength: 320,
            frameRms: rms,
            noiseFloor: noiseFloor,
            isProcessorSpeech: false,
            playbackActive: playbackActive,
            nowMs: nowMs,
            frameDurationMs: 20,
            sampleRate: 16_000,
            whisperSafe: whisperSafe,
            aecConfirmedOn: true,
            coalescePreRoll: false,
            applyBoundaryFade: false,
            config: config,
            fullDuplexAec: fullDuplexAec
        )
    }

    private func openCount(
        gate: LiveSpeechGate,
        frames: Int,
        rms: Double,
        noiseFloor: Double,
        whisperSafe: Bool,
        playbackActive: Bool = false,
        fullDuplexAec: Bool = false,
        config: LiveSpeechGateConfig? = nil
    ) -> Int {
        var opened = 0
        for index in 0..<frames {
            let result = gate.evaluateRawFrame(
                input(
                    rms: rms,
                    noiseFloor: noiseFloor,
                    whisperSafe: whisperSafe,
                    playbackActive: playbackActive,
                    fullDuplexAec: fullDuplexAec,
                    nowMs: Double(index * 20),
                    config: config
                )
            )
            if result.gateOpen { opened += 1 }
        }
        return opened
    }

    @Test("Non-whisper idle threshold is capped at 0.026 under drifted ambient floor")
    func nonWhisperIdleCeiling() {
        let config = LiveSpeechGateConfig(hangoverMs: 0, preRollMs: 0, minOnsetMs: 40)
        let blocked = openCount(
            gate: LiveSpeechGate(initialConfig: config),
            frames: 10,
            rms: 0.024,
            noiseFloor: 0.045,
            whisperSafe: false
        )
        #expect(blocked == 0, "0.024 must stay below the 0.026 non-whisper ceiling")
        let opened = openCount(
            gate: LiveSpeechGate(initialConfig: config),
            frames: 2,
            rms: 0.028,
            noiseFloor: 0.045,
            whisperSafe: false
        )
        #expect(opened == 1, "0.028 must open above the capped non-whisper threshold")
    }

    @Test("Stock explicit dev thresholds no longer bypass whisper/non-whisper ceilings")
    func stockDevDefaultsStayCapped() {
        let stock = LiveSpeechGateConfig(
            idleRmsMin: 0.0055,
            idleFloorMult: 1.65,
            playbackRmsMin: 0.022,
            hangoverMs: 0,
            preRollMs: 0,
            minOnsetMs: 40
        )

        let whisperBlocked = openCount(
            gate: LiveSpeechGate(initialConfig: stock),
            frames: 10,
            rms: 0.017,
            noiseFloor: 0.045,
            whisperSafe: true
        )
        #expect(whisperBlocked == 0)
        let whisperOpened = openCount(
            gate: LiveSpeechGate(initialConfig: stock),
            frames: 2,
            rms: 0.020,
            noiseFloor: 0.045,
            whisperSafe: true
        )
        #expect(whisperOpened == 1)

        let nonWhisperBlocked = openCount(
            gate: LiveSpeechGate(initialConfig: stock),
            frames: 10,
            rms: 0.024,
            noiseFloor: 0.045,
            whisperSafe: false
        )
        #expect(nonWhisperBlocked == 0)
        let nonWhisperOpened = openCount(
            gate: LiveSpeechGate(initialConfig: stock),
            frames: 2,
            rms: 0.028,
            noiseFloor: 0.045,
            whisperSafe: false
        )
        #expect(nonWhisperOpened == 1)
    }

    @Test("Explicit high idle override stays uncapped while high floor multiplier is capped")
    func idleOverrideAndFloorMultiplier() {
        let config = LiveSpeechGateConfig(hangoverMs: 0, preRollMs: 0, minOnsetMs: 40)
        let highOverride = LiveSpeechGate(
            initialConfig: LiveSpeechGateConfig(
                idleRmsMin: 0.03,
                hangoverMs: 0,
                preRollMs: 0,
                minOnsetMs: 40
            )
        )
        let highOverrideBlocked = openCount(
            gate: highOverride,
            frames: 10,
            rms: 0.032,
            noiseFloor: 0.045,
            whisperSafe: false,
            config: config
        )
        #expect(highOverrideBlocked == 0, "explicit idleRmsMin > ceiling must stay uncapped")

        let multConfig = LiveSpeechGateConfig(
            idleFloorMult: 10,
            hangoverMs: 0,
            preRollMs: 0,
            minOnsetMs: 40
        )
        let multBlocked = openCount(
            gate: LiveSpeechGate(initialConfig: multConfig),
            frames: 10,
            rms: 0.024,
            noiseFloor: 0.01,
            whisperSafe: false
        )
        #expect(multBlocked == 0)
        let multOpened = openCount(
            gate: LiveSpeechGate(initialConfig: multConfig),
            frames: 2,
            rms: 0.03,
            noiseFloor: 0.01,
            whisperSafe: false
        )
        #expect(multOpened == 1, "floor multiplier cannot exceed the 0.026 ceiling")
    }

    @Test("Full-duplex AEC playback threshold stays capped with stock playbackRmsMin")
    func fullDuplexAecPlaybackStockOverrideCapped() {
        let stockPlayback = LiveSpeechGateConfig(
            playbackRmsMin: 0.022,
            hangoverMs: 0,
            preRollMs: 0,
            minOnsetMs: 40
        )
        let blocked = openCount(
            gate: LiveSpeechGate(initialConfig: stockPlayback),
            frames: 10,
            rms: 0.024,
            noiseFloor: 0.045,
            whisperSafe: true,
            playbackActive: true,
            fullDuplexAec: true
        )
        #expect(blocked == 0, "0.024 must stay below the 0.028 full-duplex AEC ceiling")
        let opened = openCount(
            gate: LiveSpeechGate(initialConfig: stockPlayback),
            frames: 3,
            rms: 0.032,
            noiseFloor: 0.045,
            whisperSafe: true,
            playbackActive: true,
            fullDuplexAec: true
        )
        #expect(opened == 1)

        let nonWhisperOpened = openCount(
            gate: LiveSpeechGate(initialConfig: LiveSpeechGateConfig(
                hangoverMs: 0,
                preRollMs: 0,
                minOnsetMs: 40
            )),
            frames: 3,
            rms: 0.032,
            noiseFloor: 0.045,
            whisperSafe: false,
            playbackActive: true,
            fullDuplexAec: true
        )
        #expect(nonWhisperOpened == 1)

        let highOverride = LiveSpeechGate(
            initialConfig: LiveSpeechGateConfig(
                playbackRmsMin: 0.03,
                hangoverMs: 0,
                preRollMs: 0,
                minOnsetMs: 40
            )
        )
        let highOverrideBlocked = openCount(
            gate: highOverride,
            frames: 10,
            rms: 0.032,
            noiseFloor: 0.045,
            whisperSafe: true,
            playbackActive: true,
            fullDuplexAec: true
        )
        #expect(highOverrideBlocked == 0, "explicit playbackRmsMin > ceiling must stay uncapped")
    }
}

@Suite("Wave 2A playback progress resilience")
struct Wave2APlaybackProgressTrackerTests {
    @Test("cancelTurn includeUnstarted emits terminal update for unstarted turns only when requested")
    func cancelUnstartedTurns() {
        var legacy = LivePlaybackProgressTracker()
        legacy.recordChunk(turnId: 4, chunkMs: 500, nowMs: 0, text: "unstarted")
        #expect(legacy.cancelTurn(turnId: 4) == nil)
        #expect(!legacy.hasPendingTurns)

        var tracker = LivePlaybackProgressTracker()
        tracker.recordChunk(turnId: 4, chunkMs: 500, nowMs: 0, text: "unstarted")
        #expect(
            tracker.cancelTurn(turnId: 4, includeUnstarted: true)
                == .init(turnId: 4, playedMs: 0, durationMs: 500, audioEnded: true, text: "unstarted")
        )
        #expect(!tracker.hasPendingTurns)
        #expect(tracker.cancelTurn(turnId: 4, includeUnstarted: true) == nil)
        #expect(tracker.cancelTurn(turnId: 99, includeUnstarted: true) == nil)

        var partial = LivePlaybackProgressTracker()
        partial.recordChunk(turnId: 7, chunkMs: 800, nowMs: 0, text: "partial")
        _ = partial.setPlaybackActive(true, nowMs: 0)
        #expect(partial.tick(nowMs: 250) == [
            .init(turnId: 7, playedMs: 250, durationMs: 800, audioEnded: false, text: "partial"),
        ])
        #expect(
            partial.cancelTurn(turnId: 7, includeUnstarted: true)
                == .init(turnId: 7, playedMs: 250, durationMs: 800, audioEnded: true, text: "partial")
        )

        var nilCases = LivePlaybackProgressTracker()
        nilCases.recordChunk(turnId: 1, chunkMs: 300, nowMs: 0, text: "one")
        #expect(nilCases.cancelTurn(turnId: nil, includeUnstarted: true) == nil)
        #expect(!nilCases.hasPendingTurns)
    }

    @Test("drainForPlaybackStop preserves open-turn playedMs while completed streams still end at duration")
    func drainForPlaybackStopPreservesOpenProgress() {
        var tracker = LivePlaybackProgressTracker()
        tracker.recordChunk(turnId: 1, chunkMs: 1_000, nowMs: 0, text: "partial")
        #expect(tracker.setPlaybackActive(true, nowMs: 0).isEmpty)
        #expect(tracker.tick(nowMs: 250) == [
            .init(turnId: 1, playedMs: 250, durationMs: 1_000, audioEnded: false, text: "partial"),
        ])
        let paused = tracker.setPlaybackActive(false, nowMs: 250)
        #expect(paused == [
            .init(turnId: 1, playedMs: 250, durationMs: 1_000, audioEnded: false, text: "partial"),
        ])
        #expect(tracker.pendingTurnIds == [1])

        // Resuming continues from the preserved 250ms rather than the full 1,000ms duration.
        #expect(tracker.setPlaybackActive(true, nowMs: 1_000).isEmpty)
        #expect(tracker.tick(nowMs: 1_250) == [
            .init(turnId: 1, playedMs: 500, durationMs: 1_000, audioEnded: false, text: "partial"),
        ])
        #expect(tracker.tick(nowMs: 1_750) == [
            .init(turnId: 1, playedMs: 1_000, durationMs: 1_000, audioEnded: false, text: "partial"),
        ])
        #expect(tracker.markStreamCompleted(turnId: 1) == .init(
            turnId: 1,
            playedMs: 1_000,
            durationMs: 1_000,
            audioEnded: true,
            text: "partial"
        ))
        #expect(!tracker.hasPendingTurns)

        var unplayed = LivePlaybackProgressTracker()
        unplayed.recordChunk(turnId: 2, chunkMs: 600, nowMs: 0, text: "unplayed")
        _ = unplayed.setPlaybackActive(true, nowMs: 0)
        let stoppedUnplayed = unplayed.setPlaybackActive(false, nowMs: 0)
        #expect(stoppedUnplayed == [
            .init(turnId: 2, playedMs: 0, durationMs: 600, audioEnded: false, text: "unplayed"),
        ])
        #expect(unplayed.pendingTurnIds == [2])

        var completed = LivePlaybackProgressTracker()
        completed.recordChunk(turnId: 3, chunkMs: 400, nowMs: 0, text: "done")
        completed.markStreamCompleted(turnId: 3)
        _ = completed.setPlaybackActive(true, nowMs: 0)
        #expect(completed.tick(nowMs: 100) == [
            .init(turnId: 3, playedMs: 100, durationMs: 400, audioEnded: false, text: "done"),
        ])
        #expect(completed.setPlaybackActive(false, nowMs: 100) == [
            .init(turnId: 3, playedMs: 400, durationMs: 400, audioEnded: true, text: "done"),
        ])
        #expect(!completed.hasPendingTurns)
    }

    @Test("tick clamps extreme finite clock deltas to 0...3,600,000ms before Int conversion")
    func tickClampsExtremeDeltas() {
        var tracker = LivePlaybackProgressTracker()
        tracker.recordChunk(turnId: 1, chunkMs: 4_000_000, nowMs: 0, text: "long")
        #expect(tracker.setPlaybackActive(true, nowMs: 0).isEmpty)

        let hugeForward = tracker.tick(nowMs: 1e300)
        #expect(hugeForward == [
            .init(turnId: 1, playedMs: 3_600_000, durationMs: 4_000_000, audioEnded: false, text: "long"),
        ])
        let hugeBackward = tracker.tick(nowMs: -1e300)
        #expect(hugeBackward == [
            .init(turnId: 1, playedMs: 3_600_000, durationMs: 4_000_000, audioEnded: false, text: "long"),
        ])
    }
}

@Suite("Wave 2A handshake buffer capacity and overflow safety")
struct Wave2AHandshakeBufferTests {
    @Test("Auto handshake buffer preserves 3s of opening speech and reports 200-frame cap")
    func autoBufferPreservesThreeSecondOpeningSpeech() {
        let buffer = ManualHandshakeBuffer()
        buffer.reset(mode: "auto")
        let frame = Data(repeating: 0x33, count: 640)
        // 150 frames * 20ms = 3.0s, well within the raised 200-frame (4.0s) cap.
        #expect(buffer.acceptCapturedPCM16Frames(Array(repeating: frame, count: 150)).isEmpty)
        let health = buffer.health()
        #expect(health.bufferedFrames == 150)
        #expect(health.bufferedBytes == 96_000)
        #expect(health.droppedFrames == 0)
        #expect(health.droppedBytes == 0)
        #expect(health.maxBufferedFrames == 200)
        #expect(health.maxBufferedBytes == 180_000)

        var drained: [Data] = []
        buffer.markReadyAndDrainPCM16(deliverControl: {}, sendAudio: { drained = $0 })
        #expect(drained.reduce(0) { $0 + $1.count } == 96_000)
        #expect(drained.allSatisfy { $0.count <= 6_400 && $0.count % 2 == 0 })
    }

    @Test("BoundedOutboundRingBuffer saturates dropped byte/frame counters instead of trapping")
    func ringBufferSaturatingDropCounters() {
        var ring = BoundedOutboundRingBuffer(maxFrames: 10, maxBytes: 100, maxDurationMs: 1_000)
        let huge = BufferedOutboundFrame(payload: "x", isAudio: true, byteCount: Int.max)
        ring.append(huge)
        ring.append(huge)
        ring.append(huge)
        let health = ring.health()
        #expect(health.droppedFrames == 3)
        #expect(health.droppedBytes == Int.max)
        #expect(health.isOverflowed)
        #expect(ring.isEmpty)
        #expect(ring.count == 0)
    }
}
