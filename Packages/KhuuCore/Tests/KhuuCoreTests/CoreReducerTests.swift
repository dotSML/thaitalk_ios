import Foundation
import Testing
@testable import KhuuCore

@Suite("KhuuCore extracted reducers")
struct CoreReducerTests {
    @Test("LiveStreamWatchdog detects translating stalls and force-reconnects only in auto mode")
    func streamWatchdogStallLifecycle() {
        var watchdog = LiveStreamWatchdog()
        watchdog.lastServerFrameAtMs = 1_000

        // Idle listening never trips the watchdog.
        let idle = watchdog.evaluate(
            liveMode: "auto",
            liveState: .listening,
            activeTurnsCount: 0,
            isVoiceDetected: false,
            nowMs: 30_000
        )
        #expect(!idle.stalled)

        // Translating with no server response stalls after threshold.
        let translating = watchdog.evaluate(
            liveMode: "auto",
            liveState: .translating,
            activeTurnsCount: 0,
            isVoiceDetected: false,
            nowMs: 1_000
        )
        #expect(!translating.stalled)
        let stalled = watchdog.evaluate(
            liveMode: "auto",
            liveState: .translating,
            activeTurnsCount: 0,
            isVoiceDetected: false,
            nowMs: 1_000 + LiveStreamWatchdog().stallThresholdMs + 500
        )
        #expect(stalled.stalled)
        #expect(stalled.stallStateChanged)
        #expect(!stalled.shouldForceReconnect)

        // Auto mode forces reconnect after the force delay while still stalled.
        let force = watchdog.evaluate(
            liveMode: "auto",
            liveState: .translating,
            activeTurnsCount: 0,
            isVoiceDetected: false,
            nowMs: 1_000 + LiveStreamWatchdog().stallThresholdMs + 15_500
        )
        #expect(force.shouldForceReconnect)

        // A real server frame clears stalled state.
        let cleared = watchdog.noteServerFrame(nowMs: 20_000)
        #expect(cleared)
        #expect(!watchdog.isStreamStalled)
    }

    @Test("TurnSignatureRegistry deduplicates and evicts oldest entries")
    func turnSignatureRegistryDedup() {
        var registry = TurnSignatureRegistry(maxEntries: 2)
        let first = registry.register(key: "a", signature: "1")
        let duplicate = registry.register(key: "a", signature: "1")
        let updated = registry.register(key: "a", signature: "2")
        let second = registry.register(key: "b", signature: "1")
        let third = registry.register(key: "c", signature: "1")
        // "a" was evicted when "c" pushed the registry past maxEntries.
        let reinserted = registry.register(key: "a", signature: "2")
        #expect(first)
        #expect(!duplicate)
        #expect(updated)
        #expect(second)
        #expect(third)
        #expect(reinserted)
    }

    @Test("ManualHandshakeBuffer retains pre-ready audio and coalesces on ready")
    func manualHandshakeBufferReplaysAndCoalesces() {
        let buffer = ManualHandshakeBuffer()
        buffer.reset(mode: "manual")
        let frame = Data([0, 0, 0, 0]).base64EncodedString()
        #expect(buffer.acceptCapturedFrames([frame, frame, frame]).isEmpty)
        #expect(!buffer.isReady())

        var deliveredControl = false
        var sent: [String] = []
        buffer.markReadyAndDrain(
            deliverControl: { deliveredControl = true },
            sendAudio: { sent = $0 }
        )
        #expect(deliveredControl)
        #expect(buffer.isReady())
        #expect(sent.count == 1)
        #expect(Data(base64Encoded: sent[0])?.count == 12)
        // After ready, frames pass straight through.
        #expect(buffer.acceptCapturedFrames(["next"]) == ["next"])
    }

    @Test("LiveAudioMeterState freezes noise floor while still updating clipping ratio")
    func liveAudioMeterState() {
        var meter = LiveAudioMeterState(noiseFloor: 0.01)
        let frozen = meter.update(frameRms: 0.5, sampleCount: 320, clippedSamples: 32, freezeNoiseFloor: true)
        #expect(frozen.noiseFloor == 0.01)
        #expect(frozen.clippingRatio == 0.1)

        _ = meter.update(frameRms: 0.005, sampleCount: 320, clippedSamples: 0, freezeNoiseFloor: false)
        #expect(meter.noiseFloor < 0.01)

        var throttle = LiveAudioMeterThrottle(minIntervalMs: 50)
        let firstEmit = throttle.shouldEmit(nowMs: 100, gateOpen: false, shielded: true, shieldReason: .activePlayback, isAmbientNoisy: false)
        let suppressed = throttle.shouldEmit(nowMs: 110, gateOpen: false, shielded: true, shieldReason: .activePlayback, isAmbientNoisy: false)
        let changedState = throttle.shouldEmit(nowMs: 120, gateOpen: true, shielded: false, shieldReason: .open, isAmbientNoisy: false)
        #expect(firstEmit)
        #expect(!suppressed)
        #expect(changedState)
    }

    @Test("WebSocketReconnectPolicy only resets retry budget after a stable connection window")
    func webSocketReconnectPolicy() {
        // A connection that sends ready and drops almost immediately must keep counting retries.
        #expect(
            !WebSocketReconnectPolicy.shouldResetAttemptBudget(
                connectedAtUptime: 1_000,
                failedAtUptime: 1_002
            )
        )
        // Never connected at all (no ready/snapshot) also never resets.
        #expect(
            !WebSocketReconnectPolicy.shouldResetAttemptBudget(
                connectedAtUptime: 0,
                failedAtUptime: 5_000
            )
        )
        // A connection that stayed healthy past the stability window gets a fresh budget.
        #expect(
            WebSocketReconnectPolicy.shouldResetAttemptBudget(
                connectedAtUptime: 1_000,
                failedAtUptime: 1_000 + WebSocketReconnectPolicy.stableConnectionResetSeconds
            )
        )
        // The first force-reconnect is always allowed; bursts inside the cooldown are ignored.
        #expect(
            WebSocketReconnectPolicy.shouldAllowForceReconnect(
                lastForceReconnectUptime: 0,
                nowUptime: 10
            )
        )
        #expect(
            !WebSocketReconnectPolicy.shouldAllowForceReconnect(
                lastForceReconnectUptime: 10,
                nowUptime: 10.5
            )
        )
        #expect(
            WebSocketReconnectPolicy.shouldAllowForceReconnect(
                lastForceReconnectUptime: 10,
                nowUptime: 10 + WebSocketReconnectPolicy.forceReconnectCooldownSeconds
            )
        )
    }
}
