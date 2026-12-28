import Foundation
import Testing
@testable import KhuuCore

@Suite("Wave 2A LiveStreamWatchdog resilience")
struct Wave2AStreamWatchdogTests {
    @Test("Confirmed-speech accumulation ignores invalid frames, resolves clocks, and resets")
    func confirmedSpeechAccumulationAndReset() {
        var watchdog = LiveStreamWatchdog()
        #expect(watchdog.unansweredSpeechThresholdMs == 12_000)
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
            nowMs: 11_999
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
            nowMs: 12_000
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
            nowMs: 12_100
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
            nowMs: 31_000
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
            nowMs: 16_999
        )
        #expect(!before.stalled)
        #expect(!before.shouldForceReconnect)

        let atThreshold = watchdog.evaluate(
            liveMode: "auto",
            liveState: .listening,
            activeTurnsCount: 0,
            isVoiceDetected: false,
            nowMs: 17_000
        )
        #expect(atThreshold.stalled)
        #expect(atThreshold.stallStateChanged)
        #expect(atThreshold.shouldForceReconnect)
    }

    @Test("Control frames refresh transport liveness without masking deaf-ASR stalls")
    func controlFramesDoNotMaskDeafASR() {
        var watchdog = LiveStreamWatchdog()
        watchdog.noteConfirmedSpeechFrame(durationMs: 1_200, nowMs: 1_000)
        #expect(watchdog.unansweredSpeechStartedAtMs == 1_000)
        #expect(watchdog.unansweredSpeechAccumulatedMs == 1_200)

        // A guardrail event or empty turnComplete arrives mid-episode. It proves socket
        // liveness, but must never count as server translation progress.
        watchdog.noteControlFrameReceived(nowMs: 6_000)
        #expect(watchdog.lastControlFrameAtMs == 6_000)
        #expect(watchdog.lastInboundAtMs == 6_000)
        #expect(watchdog.lastServerFrameAtMs == 0)
        #expect(watchdog.lastProgressFrameAtMs == 0)
        #expect(watchdog.unansweredSpeechStartedAtMs == 1_000)
        #expect(watchdog.unansweredSpeechAccumulatedMs == 1_200)

        let beforeThreshold = watchdog.evaluate(
            liveMode: "auto",
            liveState: .listening,
            activeTurnsCount: 0,
            isVoiceDetected: false,
            nowMs: 12_999
        )
        #expect(!beforeThreshold.stalled)
        #expect(!beforeThreshold.shouldForceReconnect)

        let stalled = watchdog.evaluate(
            liveMode: "auto",
            liveState: .listening,
            activeTurnsCount: 0,
            isVoiceDetected: false,
            nowMs: 13_000
        )
        #expect(stalled == StreamWatchdogDecision(
            stalled: true,
            stallStateChanged: true,
            shouldForceReconnect: true
        ))

        // Control traffic during an active deaf-ASR stall must not clear or delay it.
        let recoveredFromSocketStale = watchdog.noteControlFrameReceived(nowMs: 20_000)
        #expect(!recoveredFromSocketStale)
        #expect(watchdog.isStreamStalled)
        #expect(watchdog.unansweredSpeechStartedAtMs == 1_000)
        #expect(watchdog.unansweredSpeechAccumulatedMs == 1_200)
        let stillStalled = watchdog.evaluate(
            liveMode: "auto",
            liveState: .listening,
            activeTurnsCount: 0,
            isVoiceDetected: false,
            nowMs: 20_100
        )
        #expect(stillStalled == StreamWatchdogDecision(
            stalled: true,
            stallStateChanged: false,
            shouldForceReconnect: false
        ))

        // A genuine server progress frame still clears the episode.
        let cleared = watchdog.noteServerFrame(nowMs: 21_000)
        #expect(cleared)
        #expect(!watchdog.isStreamStalled)
        #expect(watchdog.lastProgressFrameAtMs == 21_000)
        #expect(watchdog.unansweredSpeechStartedAtMs == nil)
        #expect(watchdog.unansweredSpeechAccumulatedMs == 0)

        // Control-only traffic must not mask an active translation stall either.
        var translating = LiveStreamWatchdog()
        _ = translating.noteServerFrame(nowMs: 1_000)
        _ = translating.evaluate(
            liveMode: "auto",
            liveState: .translating,
            activeTurnsCount: 0,
            isVoiceDetected: false,
            nowMs: 1_000
        )
        _ = translating.noteControlFrameReceived(nowMs: 4_000)
        let translatingStalled = translating.evaluate(
            liveMode: "auto",
            liveState: .translating,
            activeTurnsCount: 0,
            isVoiceDetected: false,
            nowMs: 7_001
        )
        #expect(translatingStalled.stalled)
    }

    @Test("Control frames heal stale socket liveness without touching translation stall state")
    func controlFrameSocketLivenessRecovery() {
        var watchdog = LiveStreamWatchdog()
        _ = watchdog.evaluateSocketLiveness(
            isConnected: true,
            lastInboundAtMs: 1_000,
            nowMs: 1_000,
            staleThresholdMs: 100,
            forceReconnectAfterMs: 200
        )
        let stale = watchdog.evaluateSocketLiveness(
            isConnected: true,
            nowMs: 1_201,
            staleThresholdMs: 100,
            forceReconnectAfterMs: 200
        )
        #expect(stale.staleStateChanged)
        #expect(stale.shouldForceReconnect)
        #expect(watchdog.isSocketStale)

        let recovered = watchdog.noteControlFrameReceived(nowMs: 2_000)
        #expect(recovered)
        #expect(!watchdog.isSocketStale)
        #expect(!watchdog.didForceReconnectForSocketStale)
        #expect(watchdog.lastInboundAtMs == 2_000)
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

    @Test("Sub-threshold speech blips split by burst gap reset while continuous speech still triggers at 12s")
    func confirmedSpeechBurstGapResetsBlips() {
        var blipWatchdog = LiveStreamWatchdog()
        #expect(blipWatchdog.unansweredSpeechBurstGapMs == 1_500)
        #expect(blipWatchdog.lastConfirmedSpeechAtMs == nil)

        // Ten 200ms blips spaced 2s apart: each gap exceeds 1,500ms, so no burst
        // ever accumulates past 200ms even though total wall time spans ~18s.
        for burst in 0..<10 {
            let burstStartMs = Double(burst) * 2_000
            for frame in 0..<10 {
                blipWatchdog.noteConfirmedSpeechFrame(
                    durationMs: 20,
                    nowMs: burstStartMs + Double(frame) * 20
                )
            }
            #expect(blipWatchdog.unansweredSpeechStartedAtMs == burstStartMs)
            #expect(blipWatchdog.unansweredSpeechAccumulatedMs == 200)
            #expect(blipWatchdog.lastConfirmedSpeechAtMs == burstStartMs + 180)
        }
        let scattered = blipWatchdog.evaluate(
            liveMode: "auto",
            liveState: .listening,
            activeTurnsCount: 0,
            isVoiceDetected: false,
            nowMs: 18_000 + 12_000
        )
        #expect(!scattered.stalled)
        #expect(!scattered.shouldForceReconnect)

        // A continuous >= 1,200ms speech episode is not cleared by later silence and
        // still triggers the 12s deaf-ASR reconnect deadline.
        var continuous = LiveStreamWatchdog()
        for frame in 0..<60 {
            continuous.noteConfirmedSpeechFrame(
                durationMs: 20,
                nowMs: Double(frame) * 20
            )
        }
        #expect(continuous.unansweredSpeechStartedAtMs == 0)
        #expect(continuous.unansweredSpeechAccumulatedMs == 1_200)
        #expect(continuous.lastConfirmedSpeechAtMs == 1_180)

        // A later note after >1,500ms gap must not reset an already-minimal episode.
        continuous.noteConfirmedSpeechFrame(durationMs: 20, nowMs: 5_000)
        #expect(continuous.unansweredSpeechStartedAtMs == 0)
        #expect(continuous.unansweredSpeechAccumulatedMs == 1_220)
        #expect(continuous.lastConfirmedSpeechAtMs == 5_000)

        let before = continuous.evaluate(
            liveMode: "auto",
            liveState: .listening,
            activeTurnsCount: 0,
            isVoiceDetected: false,
            nowMs: 11_999
        )
        #expect(!before.stalled)
        #expect(!before.shouldForceReconnect)
        let atDeadline = continuous.evaluate(
            liveMode: "auto",
            liveState: .listening,
            activeTurnsCount: 0,
            isVoiceDetected: false,
            nowMs: 12_000
        )
        #expect(atDeadline.stalled)
        #expect(atDeadline.shouldForceReconnect)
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
        processorSpeech: Bool = false,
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
            isProcessorSpeech: processorSpeech,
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
        processorSpeech: Bool = false,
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
                    processorSpeech: processorSpeech,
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

    @Test("Half-duplex playback barge-in threshold stays capped under drifted noiseFloor")
    func halfDuplexPlaybackThresholdCeiling() {
        let config = LiveSpeechGateConfig(hangoverMs: 0, preRollMs: 0, minOnsetMs: 40)

        // Whisper-safe AEC: uncapped floor-derived threshold would be 0.045 * 1.65 = 0.07425.
        let whisperBlocked = openCount(
            gate: LiveSpeechGate(initialConfig: config),
            frames: 10,
            rms: 0.024,
            noiseFloor: 0.045,
            whisperSafe: true,
            playbackActive: true
        )
        #expect(whisperBlocked == 0, "0.024 must stay below the 0.028 whisper AEC playback ceiling")
        let whisperOpened = openCount(
            gate: LiveSpeechGate(initialConfig: config),
            frames: 3,
            rms: 0.030,
            noiseFloor: 0.045,
            whisperSafe: true,
            playbackActive: true
        )
        #expect(whisperOpened == 1)

        // Non-whisper: uncapped floor-derived threshold would be 0.045 * 3.5 = 0.1575.
        let defaultBlocked = openCount(
            gate: LiveSpeechGate(initialConfig: config),
            frames: 10,
            rms: 0.050,
            noiseFloor: 0.045,
            whisperSafe: false,
            playbackActive: true
        )
        #expect(defaultBlocked == 0, "0.050 must stay below the 0.055 default playback ceiling")
        let defaultOpened = openCount(
            gate: LiveSpeechGate(initialConfig: config),
            frames: 3,
            rms: 0.060,
            noiseFloor: 0.045,
            whisperSafe: false,
            playbackActive: true
        )
        #expect(defaultOpened == 1)

        // Explicit playbackRmsMin above the ceiling stays uncapped like full-duplex AEC.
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
            playbackActive: true
        )
        #expect(highOverrideBlocked == 0, "explicit playbackRmsMin > 0.028 ceiling must stay uncapped")
    }

    @Test("Non-speech single 20ms click stays closed while VPIO-confirmed strong speech opens")
    func clickImmunityAndProcessorStrongOnset() {
        let config = LiveSpeechGateConfig(hangoverMs: 0, preRollMs: 0, minOnsetMs: 40)

        // A single loud non-processor 20ms click must not open the 40ms idle gate.
        let clickGate = LiveSpeechGate(initialConfig: config)
        let firstClick = clickGate.evaluateRawFrame(
            input(rms: 0.08, noiseFloor: 0.002, whisperSafe: false, nowMs: 0, config: config)
        )
        #expect(!firstClick.gateOpen, "Single 20ms non-speech click must remain blocked")
        let secondFrame = clickGate.evaluateRawFrame(
            input(rms: 0.08, noiseFloor: 0.002, whisperSafe: false, nowMs: 20, config: config)
        )
        #expect(secondFrame.gateOpen, "Two sustained 20ms frames reach the 40ms onset")

        // Strong VPIO-confirmed idle speech (>= 1.8x threshold) opens cleanly.
        let strongGate = LiveSpeechGate(initialConfig: config)
        let strong = strongGate.evaluateRawFrame(
            input(
                rms: 0.02,
                noiseFloor: 0.002,
                whisperSafe: false,
                processorSpeech: true,
                nowMs: 0,
                config: config
            )
        )
        #expect(strong.gateOpen, "Processor-confirmed strong speech must open on onset")
    }

    @Test("Full-duplex AEC strong VPIO processor reply uses 40ms onset while non-speech needs 60ms")
    func fullDuplexAecProcessorStrongOnset() {
        let config = LiveSpeechGateConfig(hangoverMs: 0, preRollMs: 0, minOnsetMs: 20)

        // Full-duplex AEC threshold is 0.0065; 0.02 clears the 1.6x strong-reply bar (0.0104).
        let strongGate = LiveSpeechGate(initialConfig: config)
        let firstReply = strongGate.evaluateRawFrame(
            input(
                rms: 0.02,
                noiseFloor: 0.0006,
                whisperSafe: true,
                processorSpeech: true,
                playbackActive: true,
                fullDuplexAec: true,
                nowMs: 0,
                config: config
            )
        )
        #expect(!firstReply.gateOpen, "Strong VPIO reply still requires two frames (40ms)")
        let secondReply = strongGate.evaluateRawFrame(
            input(
                rms: 0.02,
                noiseFloor: 0.0006,
                whisperSafe: true,
                processorSpeech: true,
                playbackActive: true,
                fullDuplexAec: true,
                nowMs: 20,
                config: config
            )
        )
        #expect(secondReply.gateOpen, "Strong VPIO reply opens after 40ms (2 frames)")

        // Non-processor genuine speech above threshold keeps the 60ms (3-frame) onset.
        let plainGate = LiveSpeechGate(initialConfig: config)
        let plainCount = openCount(
            gate: plainGate,
            frames: 3,
            rms: 0.02,
            noiseFloor: 0.0006,
            whisperSafe: true,
            playbackActive: true,
            fullDuplexAec: true,
            config: config
        )
        #expect(plainCount == 1)
    }

    @Test("Speech gate reports active speech only on the detecting frame, not hangover tail")
    func activeSpeechFlagExcludesHangoverTail() {
        let config = LiveSpeechGateConfig(hangoverMs: 1_900, preRollMs: 0, minOnsetMs: 40)
        let gate = LiveSpeechGate(initialConfig: config)

        // First 20ms frame only accumulates half of the 40ms onset: closed, not active.
        let onset = gate.evaluateRawFrame(
            input(rms: 0.05, noiseFloor: 0.002, whisperSafe: false, nowMs: 0, config: config)
        )
        #expect(!onset.gateOpen)
        #expect(!onset.isActiveSpeech)

        // Second 20ms frame detects active speech on this frame.
        let active = gate.evaluateRawFrame(
            input(rms: 0.05, noiseFloor: 0.002, whisperSafe: false, nowMs: 20, config: config)
        )
        #expect(active.gateOpen)
        #expect(active.isActiveSpeech)

        // Silence during the 1,900ms hangover keeps gateOpen true but is not active speech.
        let hangover = gate.evaluateRawFrame(
            input(rms: 0.0005, noiseFloor: 0.002, whisperSafe: false, nowMs: 40, config: config)
        )
        #expect(hangover.gateOpen)
        #expect(!hangover.isActiveSpeech)

        let laterHangover = gate.evaluateRawFrame(
            input(rms: 0.0005, noiseFloor: 0.002, whisperSafe: false, nowMs: 60, config: config)
        )
        #expect(laterHangover.gateOpen)
        #expect(!laterHangover.isActiveSpeech)

        // Full-duplex AEC playback keeps an already-open gate open, but silent/residual
        // echo frames must NOT report isActiveSpeech == true.
        let fullDuplexSilent = gate.evaluateRawFrame(
            input(
                rms: 0.0005,
                noiseFloor: 0.002,
                whisperSafe: false,
                processorSpeech: false,
                playbackActive: true,
                fullDuplexAec: true,
                nowMs: 80,
                config: config
            )
        )
        #expect(fullDuplexSilent.gateOpen)
        #expect(!fullDuplexSilent.isActiveSpeech)
    }
}

@Suite("Shard 03 fast pause pacing and cushion defaults")
struct Shard03FastPacingDefaultsTests {
    @Test("LivePausePacing exposes fast/normal/relaxed in order with labels and Codable round-trip")
    func livePausePacingFastCase() throws {
        #expect(LivePausePacing.allCases == [.fast, .normal, .relaxed])
        #expect(LivePausePacing.fast.rawValue == "fast")
        #expect(LivePausePacing.fast.label == "Fast")
        #expect(LivePausePacing.fast.id == "fast")
        #expect(LivePausePacing.normal.label == "Normal")
        #expect(LivePausePacing.relaxed.label == "Relaxed")

        let encoded = try JSONEncoder().encode(LivePausePacing.fast)
        #expect(String(data: encoded, encoding: .utf8) == "\"fast\"")
        let decoded = try JSONDecoder().decode(LivePausePacing.self, from: encoded)
        #expect(decoded == .fast)

        // UserSettings keeps .normal as its default while supporting .fast round-trip.
        #expect(UserSettings().pausePacing == .normal)
        var settings = UserSettings()
        settings.pausePacing = .fast
        let settingsData = try JSONEncoder().encode(settings)
        let decodedSettings = try JSONDecoder().decode(UserSettings.self, from: settingsData)
        #expect(decodedSettings.pausePacing == .fast)
    }

    @Test("ClientDevConfig playbackFirstBurstCushionMs defaults to 55ms")
    func playbackFirstBurstCushionDefault() throws {
        let config = ClientDevConfig()
        #expect(config.playbackFirstBurstCushionMs == 55.0)
        let encoded = try JSONEncoder().encode(config)
        let object = try #require(JSONSerialization.jsonObject(with: encoded) as? [String: Any])
        #expect((object["playbackFirstBurstCushionMs"] as? Double) == 55.0)

        let missing = try JSONDecoder().decode(ClientDevConfig.self, from: Data(#"{}"#.utf8))
        #expect(missing.playbackFirstBurstCushionMs == 55.0)
        let explicit = try JSONDecoder().decode(
            ClientDevConfig.self,
            from: Data(#"{"playbackFirstBurstCushionMs":130}"#.utf8)
        )
        #expect(explicit.playbackFirstBurstCushionMs == 130)
    }
}

@Suite("Shard 03 EchoShield AEC default decay floor protection")
struct Shard03EchoShieldAecDefaultProtectionTests {
    private func echoInput(
        nowMs: Double,
        frameRms: Double = 0.001,
        noiseFloor: Double = 0.005,
        aecConfirmedOn: Bool = true
    ) -> EchoShieldInput {
        EchoShieldInput(
            nowMs: nowMs,
            turnMode: "auto",
            voiceOutputMuted: false,
            modelResponding: false,
            modelRespondingAtMs: 0,
            activeLiveSourcesCount: 0,
            isExternalPlaybackActive: false,
            playbackEndedAtMs: 1_000,
            forcedHoldUntilMs: 0,
            frameRms: frameRms,
            noiseFloor: noiseFloor,
            frameDurationMs: 20,
            fullDuplex: false,
            externalPlaybackEndedAtMs: 0,
            outputIsolated: false,
            aecConfirmedOn: aecConfirmedOn
        )
    }

    @Test("Standard 360ms default keeps 220ms AEC floor and 160ms loud-speech clear")
    func standardDefaultAecProtection() {
        // Quiet tail sits behind the 220ms floor then clears after 60ms quiet.
        let quiet = AdaptiveEchoShield(
            initialConfig: AdaptiveEchoShieldConfig(decayMinMs: 360)
        )
        #expect(quiet.evaluate(echoInput(nowMs: 1_220)).shielded) // elapsed 220, quiet 20
        #expect(quiet.evaluate(echoInput(nowMs: 1_240)).shielded) // quiet 40
        let opened = quiet.evaluate(echoInput(nowMs: 1_260)) // quiet 60 reaches decayQuietMs
        #expect(!opened.shielded)
        #expect(opened.justReopened)

        // Loud clear speech opens once elapsed >= 160ms.
        let early = AdaptiveEchoShield(
            initialConfig: AdaptiveEchoShieldConfig(decayMinMs: 360)
        )
        #expect(
            early.evaluate(echoInput(nowMs: 1_159, frameRms: 0.05)).shielded
        )
        let loud = AdaptiveEchoShield(
            initialConfig: AdaptiveEchoShieldConfig(decayMinMs: 360)
        )
        #expect(loud.evaluate(echoInput(nowMs: 1_100, frameRms: 0.05)).shielded)
        let cleared = loud.evaluate(echoInput(nowMs: 1_160, frameRms: 0.05))
        #expect(!cleared.shielded)
        #expect(cleared.justReopened)
    }

    @Test("Route-widened 540ms default keeps 320ms AEC floor and 200ms loud-speech clear")
    func routeWidenedDefaultAecProtection() {
        #expect(AdaptiveEchoShield.routeWidenedDecayMinDefaultMs == 540)

        let quiet = AdaptiveEchoShield(
            initialConfig: AdaptiveEchoShieldConfig(decayMinMs: 540)
        )
        #expect(quiet.evaluate(echoInput(nowMs: 1_300)).shielded) // elapsed 300 < 320 floor
        #expect(quiet.evaluate(echoInput(nowMs: 1_320)).shielded) // quiet 20
        #expect(quiet.evaluate(echoInput(nowMs: 1_340)).shielded) // quiet 40
        let opened = quiet.evaluate(echoInput(nowMs: 1_360)) // quiet 60 reaches decayQuietMs
        #expect(!opened.shielded)
        #expect(opened.justReopened)

        let early = AdaptiveEchoShield(
            initialConfig: AdaptiveEchoShieldConfig(decayMinMs: 540)
        )
        #expect(
            early.evaluate(echoInput(nowMs: 1_199, frameRms: 0.05)).shielded
        )
        let loud = AdaptiveEchoShield(
            initialConfig: AdaptiveEchoShieldConfig(decayMinMs: 540)
        )
        #expect(loud.evaluate(echoInput(nowMs: 1_100, frameRms: 0.05)).shielded)
        let cleared = loud.evaluate(echoInput(nowMs: 1_200, frameRms: 0.05))
        #expect(!cleared.shielded)
        #expect(cleared.justReopened)
    }

    @Test("Genuinely custom decayMinMs values disable AEC default protection and keep their floor")
    func customDecayMinPreserved() {
        // 450ms is custom: loud clear at 160ms must NOT reopen early.
        let custom450Loud = AdaptiveEchoShield(
            initialConfig: AdaptiveEchoShieldConfig(decayMinMs: 450)
        )
        #expect(
            custom450Loud.evaluate(echoInput(nowMs: 1_160, frameRms: 0.05)).shielded
        )

        // Its floor stays 450ms instead of dropping to 220/320ms.
        let custom450Floor = AdaptiveEchoShield(
            initialConfig: AdaptiveEchoShieldConfig(decayMinMs: 450)
        )
        #expect(custom450Floor.evaluate(echoInput(nowMs: 1_440)).shielded)
        #expect(custom450Floor.evaluate(echoInput(nowMs: 1_450)).shielded)
        #expect(custom450Floor.evaluate(echoInput(nowMs: 1_470)).shielded)
        let opened450 = custom450Floor.evaluate(echoInput(nowMs: 1_490))
        #expect(!opened450.shielded)
        #expect(opened450.justReopened)

        // 700ms custom floor also respects custom semantics and loud clear bypass stays off.
        let custom700Loud = AdaptiveEchoShield(
            initialConfig: AdaptiveEchoShieldConfig(decayMinMs: 700)
        )
        #expect(
            custom700Loud.evaluate(echoInput(nowMs: 1_200, frameRms: 0.05)).shielded
        )
        let custom700Floor = AdaptiveEchoShield(
            initialConfig: AdaptiveEchoShieldConfig(decayMinMs: 700)
        )
        #expect(custom700Floor.evaluate(echoInput(nowMs: 1_690)).shielded)
        #expect(custom700Floor.evaluate(echoInput(nowMs: 1_700)).shielded)
        #expect(custom700Floor.evaluate(echoInput(nowMs: 1_720)).shielded)
        let opened700 = custom700Floor.evaluate(echoInput(nowMs: 1_740))
        #expect(!opened700.shielded)
        #expect(opened700.justReopened)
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

    @Test("drainForPlaybackStop leaves queued completed turns untouched and keeps unplayed emittedStart false")
    func drainForPlaybackStopQueuedCompletedAndUnplayed() {
        var tracker = LivePlaybackProgressTracker()
        tracker.recordChunk(turnId: 1, chunkMs: 300, nowMs: 0, text: "head")
        tracker.recordChunk(turnId: 2, chunkMs: 400, nowMs: 0, text: "queued")
        tracker.markStreamCompleted(turnId: 2)
        #expect(tracker.setPlaybackActive(true, nowMs: 0).isEmpty)
        #expect(tracker.tick(nowMs: 100) == [
            .init(turnId: 1, playedMs: 100, durationMs: 300, audioEnded: false, text: "head"),
        ])

        let paused = tracker.setPlaybackActive(false, nowMs: 150)
        // Turn 2 is a queued completed stream behind an open head: it must not be finalized
        // or reported as fully played.
        #expect(paused == [
            .init(turnId: 1, playedMs: 100, durationMs: 300, audioEnded: false, text: "head"),
        ])
        #expect(tracker.pendingTurnIds == [1, 2])

        // Unplayed open turns never synthesize emittedStart, so cancelTurn treats them unstarted.
        var unplayed = LivePlaybackProgressTracker()
        unplayed.recordChunk(turnId: 7, chunkMs: 500, nowMs: 0, text: "unplayed")
        #expect(unplayed.setPlaybackActive(true, nowMs: 0).isEmpty)
        #expect(unplayed.setPlaybackActive(false, nowMs: 0) == [
            .init(turnId: 7, playedMs: 0, durationMs: 500, audioEnded: false, text: "unplayed"),
        ])
        #expect(unplayed.cancelTurn(turnId: 7) == nil)

        // Resume drains turn 1, then turn 2 still plays its own 400 ms instead of being skipped.
        #expect(tracker.setPlaybackActive(true, nowMs: 1_000).isEmpty)
        #expect(tracker.tick(nowMs: 1_200) == [
            .init(turnId: 1, playedMs: 300, durationMs: 300, audioEnded: false, text: "head"),
        ])
        #expect(tracker.markStreamCompleted(turnId: 1) == .init(
            turnId: 1,
            playedMs: 300,
            durationMs: 300,
            audioEnded: true,
            text: "head"
        ))
        #expect(tracker.pendingTurnIds == [2])
        #expect(tracker.tick(nowMs: 1_600) == [
            .init(turnId: 2, playedMs: 400, durationMs: 400, audioEnded: true, text: "queued"),
        ])
        #expect(!tracker.hasPendingTurns)
    }

    @Test("paused tick evicts stalled drained open head when newer turns are queued")
    func pausedTickEvictsStalledOpenHead() {
        var tracker = LivePlaybackProgressTracker(openHeadStallFallbackMs: 500)
        tracker.recordChunk(turnId: 1, chunkMs: 200, nowMs: 0, text: "one")
        tracker.recordChunk(turnId: 2, chunkMs: 300, nowMs: 0, text: "two")
        #expect(tracker.setPlaybackActive(true, nowMs: 0).isEmpty)
        #expect(tracker.tick(nowMs: 200) == [
            .init(turnId: 1, playedMs: 200, durationMs: 200, audioEnded: false, text: "one"),
        ])
        #expect(tracker.setPlaybackActive(false, nowMs: 200).map(\.turnId) == [1, 2])
        #expect(tracker.pendingTurnIds == [1, 2])
        #expect(tracker.tick(nowMs: 499).isEmpty)
        #expect(tracker.tick(nowMs: 500) == [
            .init(turnId: 1, playedMs: 200, durationMs: 200, audioEnded: true, text: "one"),
        ])
        #expect(tracker.pendingTurnIds == [2])

        // Without a newer queued turn the single open head is still preserved.
        var single = LivePlaybackProgressTracker(openHeadStallFallbackMs: 500)
        single.recordChunk(turnId: 3, chunkMs: 200, nowMs: 0, text: "only")
        #expect(single.setPlaybackActive(true, nowMs: 0).isEmpty)
        _ = single.tick(nowMs: 200)
        _ = single.setPlaybackActive(false, nowMs: 200)
        #expect(single.tick(nowMs: 10_000).isEmpty)
        #expect(single.pendingTurnIds == [3])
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

    @Test("Auto-reconnect handshake buffer caps pre-ready audio at 1.5s (75 frames / 54,000 bytes)")
    func autoReconnectBufferCapsAtOnePointFiveSeconds() {
        let buffer = ManualHandshakeBuffer()
        buffer.reset(mode: "auto-reconnect")
        let initialHealth = buffer.health()
        #expect(initialHealth.mode == "auto-reconnect")
        #expect(initialHealth.maxBufferedFrames == 75)
        #expect(initialHealth.maxBufferedBytes == 54_000)

        // 100 * 20ms = 2.0s; only the newest 75 frames (1.5s) survive.
        let frame = Data(repeating: 0x44, count: 640)
        let immediate = buffer.acceptCapturedPCM16Frames(Array(repeating: frame, count: 100))
        #expect(immediate.isEmpty)
        let frameCapped = buffer.health()
        #expect(frameCapped.bufferedFrames == 75)
        #expect(frameCapped.bufferedBytes == 48_000)
        #expect(frameCapped.droppedFrames == 25)
        #expect(frameCapped.droppedBytes == 16_000)

        // Byte cap is also 54,000: 2,000-byte frames evict oldest once over 54 KB.
        buffer.reset(mode: "auto-reconnect")
        let largeFrame = Data(repeating: 0x55, count: 2_000)
        _ = buffer.acceptCapturedPCM16Frames(Array(repeating: largeFrame, count: 30))
        let byteCapped = buffer.health()
        #expect(byteCapped.bufferedFrames == 27)
        #expect(byteCapped.bufferedBytes == 54_000)
        #expect(byteCapped.droppedFrames == 3)
        #expect(byteCapped.droppedBytes == 6_000)

        // Base64 pre-ready path shares the same auto-reconnect mode and caps.
        buffer.reset(mode: "auto-reconnect")
        let base64 = Data(repeating: 0x66, count: 640).base64EncodedString()
        let base64Immediate = buffer.acceptCapturedFrames(Array(repeating: base64, count: 80))
        #expect(base64Immediate.isEmpty)
        let base64Capped = buffer.health()
        #expect(base64Capped.bufferedFrames == 75)
        #expect(base64Capped.bufferedBytes == 48_000)
        #expect(base64Capped.droppedFrames == 5)
    }

    @Test("Initial auto handshake buffer keeps 4s (200 frames / 180,000 bytes) capacity")
    func initialAutoBufferKeepsFourSecondCapacity() {
        let buffer = ManualHandshakeBuffer()
        buffer.reset(mode: "auto")
        let health = buffer.health()
        #expect(health.maxBufferedFrames == 200)
        #expect(health.maxBufferedBytes == 180_000)

        let frame = Data(repeating: 0x77, count: 640)
        let immediate = buffer.acceptCapturedPCM16Frames(Array(repeating: frame, count: 200))
        #expect(immediate.isEmpty)
        let buffered = buffer.health()
        #expect(buffered.bufferedFrames == 200)
        #expect(buffered.bufferedBytes == 128_000)
        #expect(buffered.droppedFrames == 0)
        #expect(buffered.droppedBytes == 0)
    }

    @Test("ManualHandshakeBuffer reset during drain aborts stale delivery and preserves new generation")
    func handshakeBufferResetDuringDrain() {
        let buffer = ManualHandshakeBuffer()
        buffer.reset(mode: "manual")
        let oldBase64 = Data([1, 2, 3, 4]).base64EncodedString()
        let oldRaw = Data([5, 6, 7, 8])
        _ = buffer.acceptCapturedFrames([oldBase64])
        _ = buffer.acceptCapturedPCM16Frames([oldRaw])

        var sentBase64: [[String]] = []
        var sentRaw: [[Data]] = []
        buffer.markReadyAndDrainPayloads(
            deliverControl: {},
            sendAudioBase64: { chunks in
                sentBase64.append(chunks)
                // Simulate a reconnect reset landing reentrantly from the send callback.
                buffer.reset(mode: "auto-reconnect")
                _ = buffer.acceptCapturedFrames([Data([9, 10]).base64EncodedString()])
            },
            sendAudioPCM16: { chunks in
                sentRaw.append(chunks)
            }
        )
        #expect(sentBase64.count == 1)
        #expect(sentRaw.isEmpty)
        #expect(!buffer.isReady())
        #expect(buffer.health().mode == "auto-reconnect")
        #expect(buffer.health().bufferedFrames == 1)

        var freshBase64: [String] = []
        buffer.markReadyAndDrainPayloads(
            deliverControl: {},
            sendAudioBase64: { freshBase64.append(contentsOf: $0) },
            sendAudioPCM16: { _ in }
        )
        #expect(freshBase64 == [Data([9, 10]).base64EncodedString()])
        #expect(buffer.isReady())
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
