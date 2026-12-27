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

    @Test("Ambient road noise never trips stream stall; translating and active turns still force-reconnect")
    func streamWatchdogIgnoresAmbientNoise() {
        // Sustained road/engine/AC noise keeps local RMS isVoiceDetected true for 35s while
        // Soniox suppresses non-speech and emits no frames. The watchdog must stay healthy.
        var noiseWatchdog = LiveStreamWatchdog()
        noiseWatchdog.lastServerFrameAtMs = 1_000
        var nowMs = 1_000.0
        while nowMs <= 36_000 {
            let decision = noiseWatchdog.evaluate(
                liveMode: "auto",
                liveState: .speaking,
                activeTurnsCount: 0,
                isVoiceDetected: true,
                nowMs: nowMs
            )
            #expect(!decision.stalled)
            #expect(!decision.stallStateChanged)
            #expect(!decision.shouldForceReconnect)
            #expect(noiseWatchdog.awaitingServerSinceMs == nil)
            nowMs += 250
        }

        // Translating still stalls at 6s and force-reconnects at 21s after the last frame.
        var translatingWatchdog = LiveStreamWatchdog()
        translatingWatchdog.lastServerFrameAtMs = 1_000
        _ = translatingWatchdog.evaluate(
            liveMode: "auto",
            liveState: .translating,
            activeTurnsCount: 0,
            isVoiceDetected: false,
            nowMs: 1_000
        )
        let translatingStalled = translatingWatchdog.evaluate(
            liveMode: "auto",
            liveState: .translating,
            activeTurnsCount: 0,
            isVoiceDetected: false,
            nowMs: 1_000 + 6_001
        )
        #expect(translatingStalled.stalled)
        #expect(!translatingStalled.shouldForceReconnect)
        let translatingForced = translatingWatchdog.evaluate(
            liveMode: "auto",
            liveState: .translating,
            activeTurnsCount: 0,
            isVoiceDetected: false,
            nowMs: 1_000 + 6_001 + 15_000
        )
        #expect(translatingForced.stalled)
        #expect(translatingForced.shouldForceReconnect)

        // Active turns still stall at 6s and force-reconnect at 21s even while listening.
        var activeTurnsWatchdog = LiveStreamWatchdog()
        activeTurnsWatchdog.lastServerFrameAtMs = 1_000
        _ = activeTurnsWatchdog.evaluate(
            liveMode: "auto",
            liveState: .speaking,
            activeTurnsCount: 1,
            isVoiceDetected: true,
            nowMs: 1_000
        )
        let activeTurnsStalled = activeTurnsWatchdog.evaluate(
            liveMode: "auto",
            liveState: .speaking,
            activeTurnsCount: 1,
            isVoiceDetected: true,
            nowMs: 1_000 + 6_001
        )
        #expect(activeTurnsStalled.stalled)
        #expect(!activeTurnsStalled.shouldForceReconnect)
        let activeTurnsForced = activeTurnsWatchdog.evaluate(
            liveMode: "auto",
            liveState: .speaking,
            activeTurnsCount: 1,
            isVoiceDetected: true,
            nowMs: 1_000 + 6_001 + 15_000
        )
        #expect(activeTurnsForced.stalled)
        #expect(activeTurnsForced.shouldForceReconnect)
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

    @Test("ManualHandshakeBuffer retains the newest pre-ready frames when capped")
    func manualHandshakeBufferKeepsNewest() {
        let buffer = ManualHandshakeBuffer()
        buffer.reset(mode: "auto")
        // Cap is 200 auto frames (4s at 20ms frames); feed 205 distinct one-byte-pair frames.
        let frames: [String] = (0..<205).map { idx in
            Data([UInt8(idx), 0]).base64EncodedString()
        }
        _ = buffer.acceptCapturedFrames(frames)
        var sent: [String] = []
        buffer.markReadyAndDrain(deliverControl: {}, sendAudio: { sent = $0 })
        var decoded = Data()
        for part in sent {
            decoded.append(Data(base64Encoded: part) ?? Data())
        }
        #expect(decoded.count == 200 * 2)
        // First retained frame should be index 5, last frame should be index 204.
        #expect(decoded.first == 5)
        #expect(decoded.last == 0)
        #expect(Array(decoded.suffix(2)) == [204, 0])
        #expect(buffer.isReady())
    }

    @Test("LiveAudioMeterState freezes noise floor while still updating clipping ratio")
    func liveAudioMeterState() {
        var meter = LiveAudioMeterState(noiseFloor: 0.01)
        let frozen = meter.update(frameRms: 0.5, sampleCount: 320, clippedSamples: 32, freezeNoiseFloor: true)
        #expect(frozen.noiseFloor == 0.01)
        #expect(frozen.clippingRatio == 0.1)

        _ = meter.update(frameRms: 0.005, sampleCount: 320, clippedSamples: 0, freezeNoiseFloor: false)
        #expect(meter.noiseFloor < 0.01)

        // High-SNR un-gated foreground frames must not ratchet noiseFloor upward,
        // while quieter-room downward adaptation still tracks.
        var unGatedMeter = LiveAudioMeterState(noiseFloor: 0.01)
        for _ in 0..<40 {
            _ = unGatedMeter.update(
                frameRms: 0.05,
                sampleCount: 320,
                clippedSamples: 0,
                freezeNoiseFloor: false
            )
        }
        #expect(abs(unGatedMeter.noiseFloor - 0.01) < 1e-12)
        _ = unGatedMeter.update(
            frameRms: 0.004,
            sampleCount: 320,
            clippedSamples: 0,
            freezeNoiseFloor: false
        )
        #expect(unGatedMeter.noiseFloor < 0.01)

        // Continuous speech must never drag the noise floor upward toward speech RMS.
        var speechMeter = LiveAudioMeterState(noiseFloor: 0.005)
        let floorBeforeSpeech = speechMeter.noiseFloor
        for _ in 0..<500 {
            _ = speechMeter.update(
                frameRms: 0.03,
                sampleCount: 320,
                clippedSamples: 0,
                freezeNoiseFloor: false,
                isSpeech: true
            )
        }
        #expect(speechMeter.noiseFloor == floorBeforeSpeech)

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

    @Test("LivePlaybackProgressTracker advances per-turn FIFO progress and ends every turn")
    func livePlaybackProgressTrackerFIFO() {
        var tracker = LivePlaybackProgressTracker()
        tracker.recordChunk(turnId: 1, chunkMs: 500, nowMs: 0)
        tracker.markStreamCompleted(turnId: 1)
        tracker.recordChunk(turnId: 2, chunkMs: 800, nowMs: 100)
        tracker.markStreamCompleted(turnId: 2)
        #expect(tracker.pendingTurnIds == [1, 2])
        #expect(tracker.activeTurnId == 1)

        _ = tracker.setPlaybackActive(true, nowMs: 0)
        let at250 = tracker.tick(nowMs: 250)
        #expect(at250 == [.init(turnId: 1, playedMs: 250, durationMs: 500, audioEnded: false)])

        let at500 = tracker.tick(nowMs: 500)
        #expect(at500.count == 2)
        #expect(at500[0] == .init(turnId: 1, playedMs: 500, durationMs: 500, audioEnded: true))
        #expect(at500[1] == .init(turnId: 2, playedMs: 0, durationMs: 800, audioEnded: false))
        #expect(tracker.activeTurnId == 2)

        let at750 = tracker.tick(nowMs: 750)
        #expect(at750 == [.init(turnId: 2, playedMs: 250, durationMs: 800, audioEnded: false)])

        let at1300 = tracker.tick(nowMs: 1300)
        #expect(at1300 == [.init(turnId: 2, playedMs: 800, durationMs: 800, audioEnded: true)])
        #expect(!tracker.hasPendingTurns)
    }

    @Test("LivePlaybackProgressTracker queues overlapping turns and drains FIFO on stop")
    func livePlaybackProgressTrackerOverlappingAndDrain() {
        var tracker = LivePlaybackProgressTracker()
        tracker.recordChunk(turnId: 7, chunkMs: 300, nowMs: 0)
        tracker.recordChunk(turnId: 8, chunkMs: 400, nowMs: 0)
        tracker.recordChunk(turnId: 7, chunkMs: 200, nowMs: 0)
        #expect(tracker.pendingTurnIds == [7, 8])

        _ = tracker.setPlaybackActive(true, nowMs: 0)
        let at200 = tracker.tick(nowMs: 200)
        #expect(at200.last == .init(turnId: 7, playedMs: 200, durationMs: 500, audioEnded: false))

        // Buffered audio played, but the turn stream has not completed yet: stay on turn 7.
        let at600 = tracker.tick(nowMs: 600)
        #expect(at600 == [.init(turnId: 7, playedMs: 500, durationMs: 500, audioEnded: false)])
        #expect(tracker.activeTurnId == 7)

        let terminalTurn7 = tracker.markStreamCompleted(turnId: 7)
        #expect(terminalTurn7 == .init(turnId: 7, playedMs: 500, durationMs: 500, audioEnded: true))
        let afterComplete = tracker.tick(nowMs: 600)
        #expect(afterComplete.first?.turnId == 8)
        #expect(afterComplete.first?.audioEnded == false)
        #expect(tracker.activeTurnId == 8)

        tracker.markStreamCompleted(turnId: 8)
        let drained = tracker.setPlaybackActive(false, nowMs: 700)
        #expect(drained == [.init(turnId: 8, playedMs: 400, durationMs: 400, audioEnded: true)])
        #expect(!tracker.hasPendingTurns)
    }

    @Test("LivePlaybackProgressTracker cancelTurn emits terminal audioEnded and unblocks newer queued turn")
    func livePlaybackProgressTrackerCancelUnblocksNext() {
        var tracker = LivePlaybackProgressTracker()
        tracker.recordChunk(turnId: 1, chunkMs: 500, nowMs: 0, text: "first")
        tracker.recordChunk(turnId: 2, chunkMs: 400, nowMs: 0, text: "second")
        tracker.markStreamCompleted(turnId: 2)
        _ = tracker.setPlaybackActive(true, nowMs: 0)
        #expect(tracker.tick(nowMs: 100) == [.init(turnId: 1, playedMs: 100, durationMs: 500, audioEnded: false, text: "first")])

        let ended = tracker.cancelTurn(turnId: 1)
        #expect(ended == .init(turnId: 1, playedMs: 100, durationMs: 500, audioEnded: true, text: "first"))
        #expect(tracker.activeTurnId == 2)
        #expect(
            tracker.tick(nowMs: 350) == [
                .init(turnId: 2, playedMs: 250, durationMs: 400, audioEnded: false, text: "second"),
            ]
        )

        // cancelTurn(nil) clears all entries and terminates the front entry if it had started.
        var allTracker = LivePlaybackProgressTracker()
        allTracker.recordChunk(turnId: 9, chunkMs: 300, nowMs: 0, text: "nine")
        _ = allTracker.setPlaybackActive(true, nowMs: 0)
        _ = allTracker.tick(nowMs: 50)
        let cleared = allTracker.cancelTurn(turnId: nil)
        #expect(cleared?.turnId == 9)
        #expect(cleared?.audioEnded == true)
        #expect(!allTracker.hasPendingTurns)
    }

    @Test("LivePlaybackProgressTracker keeps an exhausted open head turn until stream completion")
    func livePlaybackProgressTrackerAutoFinalizesHeadOfLine() {
        var tracker = LivePlaybackProgressTracker()
        tracker.recordChunk(turnId: 1, chunkMs: 300, nowMs: 0, text: "one")
        tracker.recordChunk(turnId: 2, chunkMs: 400, nowMs: 0, text: "two")
        tracker.markStreamCompleted(turnId: 2)
        _ = tracker.setPlaybackActive(true, nowMs: 0)
        let first = tracker.tick(nowMs: 300)
        #expect(first == [.init(turnId: 1, playedMs: 300, durationMs: 300, audioEnded: false, text: "one")])
        // A newer queued turn does not finalize the still-open head turn.
        let second = tracker.tick(nowMs: 350)
        #expect(second.isEmpty)
        #expect(tracker.pendingTurnIds == [1, 2])
        #expect(tracker.activeTurnId == 1)
        // Explicit stream completion finalizes it and unblocks the queued turn.
        let ended = tracker.markStreamCompleted(turnId: 1)
        #expect(ended == .init(turnId: 1, playedMs: 300, durationMs: 300, audioEnded: true, text: "one"))
        #expect(tracker.activeTurnId == 2)
        let next = tracker.tick(nowMs: 750)
        #expect(next == [.init(turnId: 2, playedMs: 400, durationMs: 400, audioEnded: true, text: "two")])
    }

    @Test("LivePlaybackProgressTracker anchors playback time at activation and across idle gaps")
    func livePlaybackProgressTrackerAnchorsClock() {
        var tracker = LivePlaybackProgressTracker()
        // Chunk arrived at t=0, but the engine only becomes audible at t=5000.
        tracker.recordChunk(turnId: 1, chunkMs: 400, nowMs: 0)
        tracker.markStreamCompleted(turnId: 1)
        #expect(tracker.setPlaybackActive(true, nowMs: 5000).isEmpty)
        #expect(tracker.tick(nowMs: 5250) == [.init(turnId: 1, playedMs: 250, durationMs: 400, audioEnded: false)])
        #expect(tracker.tick(nowMs: 5500) == [.init(turnId: 1, playedMs: 400, durationMs: 400, audioEnded: true)])
        #expect(!tracker.hasPendingTurns)

        // Engine remains active while idle, then a new turn's first chunk arrives much later.
        var continuous = LivePlaybackProgressTracker()
        #expect(continuous.setPlaybackActive(true, nowMs: 0).isEmpty)
        _ = continuous.tick(nowMs: 500)
        continuous.recordChunk(turnId: 2, chunkMs: 400, nowMs: 10_000)
        continuous.updateText(turnId: 2, text: " สวัสดี ")
        continuous.markStreamCompleted(turnId: 2)
        #expect(
            continuous.tick(nowMs: 10_250) == [
                .init(turnId: 2, playedMs: 250, durationMs: 400, audioEnded: false, text: "สวัสดี"),
            ]
        )
        #expect(
            continuous.tick(nowMs: 10_400) == [
                .init(turnId: 2, playedMs: 400, durationMs: 400, audioEnded: true, text: "สวัสดี"),
            ]
        )

        // Protocol contract requires positive turn IDs; server drops turnId <= 0.
        var nonPositive = LivePlaybackProgressTracker()
        nonPositive.recordChunk(turnId: 0, chunkMs: 300, nowMs: 0)
        nonPositive.markStreamCompleted(turnId: 0)
        #expect(!nonPositive.hasPendingTurns)
        #expect(nonPositive.tick(nowMs: 100).isEmpty)
    }

    @Test("TranslateResponseDTO decodes status and flags noop responses")
    func translateResponseStatusDecoding() throws {
        let noopNoise = try JSONDecoder().decode(
            TranslateResponseDTO.self,
            from: Data(#"{"translation":"","phonetic":"","alternatives":[],"detectedSourceLang":"en","targetLang":"th","status":"noop_noise"}"#.utf8)
        )
        #expect(noopNoise.status == "noop_noise")
        #expect(noopNoise.isNoop)
        #expect(noopNoise.isNoopNoise)
        #expect(!noopNoise.isNoopSameLanguage)

        let sameLanguage = try JSONDecoder().decode(
            TranslateResponseDTO.self,
            from: Data(#"{"translation":"","status":"noop_same_language"}"#.utf8)
        )
        #expect(sameLanguage.isNoop)
        #expect(sameLanguage.isNoopSameLanguage)

        let legacy = try JSONDecoder().decode(
            TranslateResponseDTO.self,
            from: Data(#"{"translation":"hi","detectedSourceLang":"en","targetLang":"th"}"#.utf8)
        )
        #expect(legacy.status == nil)
        #expect(!legacy.isNoop)
    }

    @Test("WalkieLogic client message ids match the backend id charset contract")
    func walkieClientMessageIdContract() {
        let id = WalkieLogic.makeClientMessageId(nowMs: 1_765_860_025_000, nonce: "AB-12cd_34-EF56")
        #expect(id == "msg_c_1765860025000_ab12cd34ef56")
        #expect(id.range(of: "^[a-zA-Z0-9_-]{1,128}$", options: .regularExpression) != nil)
    }

    @Test("ServerDevConfig ignores unknown keys and devConfigAck decodes cleanly")
    func serverDevConfigForwardCompatibleDecoding() throws {
        let cfg = try JSONDecoder().decode(
            ServerDevConfig.self,
            from: Data(#"{"sonioxRegion":"eu","futureServerKnob":true,"nested":{"x":1}}"#.utf8)
        )
        #expect(cfg.sonioxRegion == "eu")
        #expect(cfg.maxEndpointDelayMs == nil)
        #expect(!cfg.isEmpty)

        let empty = try JSONDecoder().decode(ServerDevConfig.self, from: Data("{}".utf8))
        #expect(empty.isEmpty)

        let frame = try ServerLiveFrame.decode(
            from: Data(#"{"type":"devConfigAck","pendingRestartKeys":[],"appliedDevConfig":{"sonioxRegion":"eu","futureFlag":1}}"#.utf8)
        )
        guard case .devConfigAck(_, let applied) = frame else {
            Issue.record("Expected devConfigAck frame")
            return
        }
        #expect(applied?.sonioxRegion == "eu")
        #expect(applied?.maxEndpointDelayMs == nil)

        // Resetting overrides encodes an explicit empty JSON object, never stale keys.
        let emptyData = try JSONEncoder().encode(ServerDevConfig())
        let emptyObj = try JSONSerialization.jsonObject(with: emptyData) as? [String: Any]
        #expect(emptyObj?.isEmpty == true)

        let clearFrameJSON = try ClientLiveFrame.devConfigUpdate(nil).encodeJSON()
        let clearObj = try JSONSerialization.jsonObject(with: Data(clearFrameJSON.utf8)) as? [String: Any]
        #expect(clearObj?["type"] as? String == "devConfigUpdate")
        let clearConfig = clearObj?["devConfig"] as? [String: Any]
        #expect(clearConfig?.isEmpty == true)

        var nonEmpty = ServerDevConfig()
        nonEmpty.sonioxRegion = "eu"
        let nonEmptyData = try JSONEncoder().encode(nonEmpty)
        let nonEmptyObj = try JSONSerialization.jsonObject(with: nonEmptyData) as? [String: Any]
        #expect(nonEmptyObj?["sonioxRegion"] as? String == "eu")
        #expect(nonEmptyObj?.count == 1)
    }

    @Test("WalkieServerEvent messageCreated decodes the optional room snapshot")
    func walkieMessageCreatedDecodesOptionalRoom() throws {
        let json = #"""
        {"type":"messageCreated","message":{"id":"m1","senderUid":"u1","senderSlot":"creator","senderName":"Alex","sourceLang":"en","targetLang":"th","originalText":"Hi","translatedText":"สวัสดี","tone":"couple","clientCreatedAtMs":1000},"room":{"roomCode":"KH7M4P","name":"Room","creatorUid":"u1","tone":"couple","partnerLanguage":"en"}}
        """#
        let event = try WalkieServerEvent.decode(from: Data(json.utf8))
        guard case .messageCreated(let message, let room) = event else {
            Issue.record("Expected messageCreated event")
            return
        }
        #expect(message.id == "m1")
        #expect(room?.roomCode == "KH7M4P")
    }

    @Test("TurnReplayGuard key precedence, signature updates, eviction, and reset")
    func turnReplayGuardKeyPrecedenceAndLifecycle() {
        #expect(TurnReplayGuard.key(turnId: 7, turnSeq: nil, segmentId: nil) == "turn:7")
        #expect(TurnReplayGuard.key(turnId: 7, turnSeq: nil, segmentId: "   ") == "turn:7")
        #expect(TurnReplayGuard.key(turnId: 7, turnSeq: nil, segmentId: "  seg  ") == "seg:seg")
        #expect(TurnReplayGuard.key(turnId: 7, turnSeq: 0, segmentId: "seg") == "seq:0")
        #expect(TurnReplayGuard.key(turnId: 7, turnSeq: -3, segmentId: nil) == "seq:-3")
        #expect(TurnReplayGuard.key(turnId: 7, turnSeq: nil, segmentId: "") == "turn:7")

        var replayGuard = TurnReplayGuard(maxEntries: 2)
        let acceptNew = replayGuard.accept(turnId: 1, turnSeq: nil, segmentId: "s1", signature: "a")
        #expect(acceptNew)
        let acceptDuplicate = replayGuard.accept(turnId: 1, turnSeq: nil, segmentId: "s1", signature: "a")
        #expect(!acceptDuplicate)
        // Same trimmed segment key ignores turnId and surrounding whitespace.
        let acceptTrimmedDuplicate = replayGuard.accept(turnId: 99, turnSeq: nil, segmentId: "  s1  ", signature: "a")
        #expect(!acceptTrimmedDuplicate)
        // Updated signature for an existing key commits again without reordering.
        let acceptUpdated = replayGuard.accept(turnId: 1, turnSeq: nil, segmentId: "s1", signature: "b")
        #expect(acceptUpdated)

        let acceptSeq5 = replayGuard.accept(turnId: 1, turnSeq: 5, segmentId: "ignored", signature: "x")
        #expect(acceptSeq5)
        let acceptSeq5Duplicate = replayGuard.accept(turnId: 2, turnSeq: 5, segmentId: "other", signature: "x")
        #expect(!acceptSeq5Duplicate)
        let acceptSeq5Updated = replayGuard.accept(turnId: 2, turnSeq: 5, segmentId: "other", signature: "y")
        #expect(acceptSeq5Updated)

        // Adding seq:6 evicts the oldest key (seg:s1), not the updated seq:5 entry.
        let acceptSeq6 = replayGuard.accept(turnId: 3, turnSeq: 6, segmentId: nil, signature: "z")
        #expect(acceptSeq6)
        let acceptReinserted = replayGuard.accept(turnId: 1, turnSeq: nil, segmentId: "s1", signature: "b")
        #expect(acceptReinserted)
        // Reinserting seg:s1 pushes order back over maxEntries and evicts updated seq:5.
        let acceptSeq5Evicted = replayGuard.accept(turnId: 1, turnSeq: 5, segmentId: nil, signature: "y")
        #expect(acceptSeq5Evicted)

        replayGuard.reset()
        let acceptAfterReset = replayGuard.accept(turnId: 1, turnSeq: 5, segmentId: nil, signature: "y")
        #expect(acceptAfterReset)

        // Zero/negative maxEntries disables storage entirely.
        var disabled = TurnReplayGuard(maxEntries: 0)
        let disabledFirst = disabled.accept(turnId: 1, turnSeq: 1, segmentId: nil, signature: "a")
        let disabledSecond = disabled.accept(turnId: 1, turnSeq: 1, segmentId: nil, signature: "a")
        #expect(!disabledFirst)
        #expect(!disabledSecond)
        var negative = TurnReplayGuard(maxEntries: -5)
        let negativeFirst = negative.accept(turnId: 1, turnSeq: 1, segmentId: nil, signature: "a")
        #expect(!negativeFirst)
    }

    @Test("evaluateSocketLiveness resets on disconnect, tracks observed max, and seeds from lastServerFrame")
    func socketLivenessDisconnectObservedAndInitialization() {
        var watchdog = LiveStreamWatchdog()
        let seed = watchdog.evaluateSocketLiveness(
            isConnected: true,
            lastInboundAtMs: 1_000,
            nowMs: 1_000,
            staleThresholdMs: 100,
            forceReconnectAfterMs: 500
        )
        #expect(seed == SocketLivenessDecision(stale: false, staleStateChanged: false, shouldForceReconnect: false))
        #expect(watchdog.lastInboundAtMs == 1_000)

        // Smaller observed value is ignored; strict > threshold boundary stays healthy.
        let smaller = watchdog.evaluateSocketLiveness(
            isConnected: true,
            lastInboundAtMs: 500,
            nowMs: 1_050,
            staleThresholdMs: 100,
            forceReconnectAfterMs: 500
        )
        #expect(!smaller.stale)
        #expect(watchdog.lastInboundAtMs == 1_000)

        // Zero, negative, and non-finite observed values are ignored.
        for invalidObserved in [0.0, -50.0, Double.nan, Double.infinity] {
            _ = watchdog.evaluateSocketLiveness(
                isConnected: true,
                lastInboundAtMs: invalidObserved,
                nowMs: 1_100,
                staleThresholdMs: 100,
                forceReconnectAfterMs: 500
            )
            #expect(watchdog.lastInboundAtMs == 1_000)
            #expect(!watchdog.isSocketStale)
        }

        let stale = watchdog.evaluateSocketLiveness(
            isConnected: true,
            lastInboundAtMs: nil,
            nowMs: 1_101,
            staleThresholdMs: 100,
            forceReconnectAfterMs: 500
        )
        #expect(stale == SocketLivenessDecision(stale: true, staleStateChanged: true, shouldForceReconnect: false))

        // Newer observed inbound updates max and heals stale state.
        let healed = watchdog.evaluateSocketLiveness(
            isConnected: true,
            lastInboundAtMs: 2_000,
            nowMs: 2_100,
            staleThresholdMs: 100,
            forceReconnectAfterMs: 500
        )
        #expect(healed == SocketLivenessDecision(stale: false, staleStateChanged: true, shouldForceReconnect: false))
        #expect(watchdog.lastInboundAtMs == 2_000)

        // Disconnect resets inbound and stale flags even if observedInbound is passed.
        _ = watchdog.evaluateSocketLiveness(
            isConnected: true,
            lastInboundAtMs: nil,
            nowMs: 2_101,
            staleThresholdMs: 100,
            forceReconnectAfterMs: 500
        )
        #expect(watchdog.isSocketStale)
        let disconnected = watchdog.evaluateSocketLiveness(
            isConnected: false,
            lastInboundAtMs: 9_000,
            nowMs: 2_102,
            staleThresholdMs: 100,
            forceReconnectAfterMs: 500
        )
        #expect(disconnected == SocketLivenessDecision(stale: false, staleStateChanged: true, shouldForceReconnect: false))
        #expect(watchdog.lastInboundAtMs == 0)
        #expect(!watchdog.isSocketStale)
        #expect(!watchdog.didForceReconnectForSocketStale)
        let disconnectedAgain = watchdog.evaluateSocketLiveness(
            isConnected: false,
            lastInboundAtMs: nil,
            nowMs: 2_103,
            staleThresholdMs: 100,
            forceReconnectAfterMs: 500
        )
        #expect(disconnectedAgain == SocketLivenessDecision(stale: false, staleStateChanged: false, shouldForceReconnect: false))

        // Initialization prefers a positive finite lastServerFrameAtMs over safeNow.
        var seeded = LiveStreamWatchdog()
        seeded.lastServerFrameAtMs = 5_000
        let atBoundary = seeded.evaluateSocketLiveness(
            isConnected: true,
            lastInboundAtMs: nil,
            nowMs: 5_100,
            staleThresholdMs: 100,
            forceReconnectAfterMs: 500
        )
        #expect(!atBoundary.stale)
        #expect(seeded.lastInboundAtMs == 5_000)
        let pastBoundary = seeded.evaluateSocketLiveness(
            isConnected: true,
            lastInboundAtMs: nil,
            nowMs: 5_101,
            staleThresholdMs: 100,
            forceReconnectAfterMs: 500
        )
        #expect(pastBoundary.stale)

        // With no server frame baseline, safeNow seeds lastInboundAtMs.
        var fresh = LiveStreamWatchdog()
        let freshDecision = fresh.evaluateSocketLiveness(
            isConnected: true,
            lastInboundAtMs: nil,
            nowMs: 10_000,
            staleThresholdMs: 100,
            forceReconnectAfterMs: 500
        )
        #expect(!freshDecision.stale)
        #expect(fresh.lastInboundAtMs == 10_000)

        var nonFiniteFrame = LiveStreamWatchdog()
        nonFiniteFrame.lastServerFrameAtMs = .infinity
        _ = nonFiniteFrame.evaluateSocketLiveness(
            isConnected: true,
            lastInboundAtMs: nil,
            nowMs: 7_000,
            staleThresholdMs: 100,
            forceReconnectAfterMs: 500
        )
        #expect(nonFiniteFrame.lastInboundAtMs == 7_000)
    }

    @Test("evaluateSocketLiveness thresholds, force deadlines, one-shot reconnect, and clock fallback")
    func socketLivenessThresholdsForceAndNonFiniteClock() {
        // Nil threshold falls back to configured socketStaleThresholdMs.
        var configured = LiveStreamWatchdog()
        configured.socketStaleThresholdMs = 200
        let atThreshold = configured.evaluateSocketLiveness(
            isConnected: true,
            lastInboundAtMs: 1_000,
            nowMs: 1_200,
            staleThresholdMs: nil,
            forceReconnectAfterMs: 500
        )
        #expect(!atThreshold.stale)
        let pastThreshold = configured.evaluateSocketLiveness(
            isConnected: true,
            lastInboundAtMs: 1_000,
            nowMs: 1_201,
            staleThresholdMs: nil,
            forceReconnectAfterMs: 500
        )
        #expect(pastThreshold == SocketLivenessDecision(stale: true, staleStateChanged: true, shouldForceReconnect: false))

        // Invalid passed threshold falls back to configured threshold.
        for invalid in [0.0, -1.0, Double.nan, Double.infinity] {
            var fallback = LiveStreamWatchdog()
            fallback.socketStaleThresholdMs = 100
            let decision = fallback.evaluateSocketLiveness(
                isConnected: true,
                lastInboundAtMs: 1_000,
                nowMs: 1_100,
                staleThresholdMs: invalid,
                forceReconnectAfterMs: 500
            )
            #expect(!decision.stale)
        }

        // Invalid configured threshold also falls back to the 35_000 ms default.
        var defaulted = LiveStreamWatchdog()
        defaulted.socketStaleThresholdMs = 0
        let atDefault = defaulted.evaluateSocketLiveness(
            isConnected: true,
            lastInboundAtMs: 1_000,
            nowMs: 36_000,
            staleThresholdMs: Double.nan,
            forceReconnectAfterMs: 500
        )
        #expect(!atDefault.stale)
        let pastDefault = defaulted.evaluateSocketLiveness(
            isConnected: true,
            lastInboundAtMs: 1_000,
            nowMs: 36_001,
            staleThresholdMs: Double.nan,
            forceReconnectAfterMs: 500
        )
        #expect(pastDefault.stale)

        // Force deadline is exclusive (> forceDeadline) and one-shot until healthy again.
        var forcing = LiveStreamWatchdog()
        let staleNotForced = forcing.evaluateSocketLiveness(
            isConnected: true,
            lastInboundAtMs: 1_000,
            nowMs: 1_500,
            staleThresholdMs: 100,
            forceReconnectAfterMs: 500
        )
        #expect(staleNotForced == SocketLivenessDecision(stale: true, staleStateChanged: true, shouldForceReconnect: false))
        let forced = forcing.evaluateSocketLiveness(
            isConnected: true,
            lastInboundAtMs: nil,
            nowMs: 1_501,
            staleThresholdMs: 100,
            forceReconnectAfterMs: 500
        )
        #expect(forced == SocketLivenessDecision(stale: true, staleStateChanged: false, shouldForceReconnect: true))
        #expect(forcing.didForceReconnectForSocketStale)
        let duplicate = forcing.evaluateSocketLiveness(
            isConnected: true,
            lastInboundAtMs: nil,
            nowMs: 1_502,
            staleThresholdMs: 100,
            forceReconnectAfterMs: 500
        )
        #expect(duplicate == SocketLivenessDecision(stale: true, staleStateChanged: false, shouldForceReconnect: false))

        let healthyAgain = forcing.evaluateSocketLiveness(
            isConnected: true,
            lastInboundAtMs: 1_600,
            nowMs: 1_600,
            staleThresholdMs: 100,
            forceReconnectAfterMs: 500
        )
        #expect(healthyAgain == SocketLivenessDecision(stale: false, staleStateChanged: true, shouldForceReconnect: false))
        #expect(!forcing.didForceReconnectForSocketStale)
        _ = forcing.evaluateSocketLiveness(
            isConnected: true,
            lastInboundAtMs: nil,
            nowMs: 1_701,
            staleThresholdMs: 100,
            forceReconnectAfterMs: 500
        )
        let secondForce = forcing.evaluateSocketLiveness(
            isConnected: true,
            lastInboundAtMs: nil,
            nowMs: 2_101,
            staleThresholdMs: 100,
            forceReconnectAfterMs: 500
        )
        #expect(secondForce.shouldForceReconnect)

        // A force delay below the stale threshold clamps up to the threshold.
        var clampedForce = LiveStreamWatchdog()
        let clamped = clampedForce.evaluateSocketLiveness(
            isConnected: true,
            lastInboundAtMs: 1_000,
            nowMs: 1_101,
            staleThresholdMs: 100,
            forceReconnectAfterMs: 50
        )
        #expect(clamped == SocketLivenessDecision(stale: true, staleStateChanged: true, shouldForceReconnect: true))

        // Invalid force delay falls back to the stale threshold (immediate force once stale).
        for invalidForce in [0.0, -5.0, Double.nan, Double.infinity] {
            var fallbackForce = LiveStreamWatchdog()
            let decision = fallbackForce.evaluateSocketLiveness(
                isConnected: true,
                lastInboundAtMs: 1_000,
                nowMs: 1_101,
                staleThresholdMs: 100,
                forceReconnectAfterMs: invalidForce
            )
            #expect(decision == SocketLivenessDecision(stale: true, staleStateChanged: true, shouldForceReconnect: true))
        }

        // Non-finite nowMs falls back to monotonic clock and seeds inbound without stale flap.
        for nonFiniteNow in [Double.nan, Double.infinity] {
            var monotonic = LiveStreamWatchdog()
            let decision = monotonic.evaluateSocketLiveness(
                isConnected: true,
                lastInboundAtMs: nil,
                nowMs: nonFiniteNow,
                staleThresholdMs: 100,
                forceReconnectAfterMs: 500
            )
            #expect(decision == SocketLivenessDecision(stale: false, staleStateChanged: false, shouldForceReconnect: false))
            #expect(monotonic.lastInboundAtMs.isFinite)
            #expect(monotonic.lastInboundAtMs > 0)
        }
    }

    @Test("evaluate clears stalls for nil mode and non-active states while rearming force flag")
    func streamWatchdogEvaluateClearPathsAndFlagRearm() {
        func stalledWatchdog() -> LiveStreamWatchdog {
            var watchdog = LiveStreamWatchdog()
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
            #expect(stalled.stallStateChanged)
            return watchdog
        }

        var nilMode = stalledWatchdog()
        #expect(nilMode.awaitingServerSinceMs == 0)
        #expect(nilMode.stallFirstObservedAtMs == 6_001)
        let clearedNil = nilMode.evaluate(
            liveMode: nil,
            liveState: .translating,
            activeTurnsCount: 1,
            isVoiceDetected: true,
            nowMs: 6_002
        )
        #expect(clearedNil == StreamWatchdogDecision(stalled: false, stallStateChanged: true, shouldForceReconnect: false))
        #expect(nilMode.awaitingServerSinceMs == nil)
        #expect(nilMode.stallFirstObservedAtMs == nil)
        #expect(!nilMode.isStreamStalled)
        let clearedNilAgain = nilMode.evaluate(
            liveMode: nil,
            liveState: .translating,
            activeTurnsCount: 0,
            isVoiceDetected: false,
            nowMs: 6_003
        )
        #expect(clearedNilAgain == StreamWatchdogDecision(stalled: false, stallStateChanged: false, shouldForceReconnect: false))

        for state in [LiveStreamState.idle, .connecting, .reconnecting] {
            var watchdog = stalledWatchdog()
            let cleared = watchdog.evaluate(
                liveMode: "auto",
                liveState: state,
                activeTurnsCount: 1,
                isVoiceDetected: true,
                nowMs: 6_010
            )
            #expect(cleared == StreamWatchdogDecision(stalled: false, stallStateChanged: true, shouldForceReconnect: false))
            #expect(watchdog.awaitingServerSinceMs == nil)
            #expect(watchdog.stallFirstObservedAtMs == nil)
            #expect(!watchdog.isStreamStalled)
        }

        // No expected server response clears a stall even in a healthy live mode.
        for (state, activeTurns) in [(LiveStreamState.listening, 0), (.speaking, 0)] {
            var watchdog = stalledWatchdog()
            let cleared = watchdog.evaluate(
                liveMode: "auto",
                liveState: state,
                activeTurnsCount: activeTurns,
                isVoiceDetected: true,
                nowMs: 6_010
            )
            #expect(cleared == StreamWatchdogDecision(stalled: false, stallStateChanged: true, shouldForceReconnect: false))
            #expect(watchdog.awaitingServerSinceMs == nil)
            #expect(watchdog.stallFirstObservedAtMs == nil)
            #expect(!watchdog.isStreamStalled)
        }

        // clearStall rearms didForceReconnectForStall so a later stall episode can force
        // another reconnect, while a single stall episode still only forces once.
        var forced = LiveStreamWatchdog()
        _ = forced.evaluate(
            liveMode: "auto",
            liveState: .translating,
            activeTurnsCount: 0,
            isVoiceDetected: false,
            nowMs: 0
        )
        _ = forced.evaluate(
            liveMode: "auto",
            liveState: .translating,
            activeTurnsCount: 0,
            isVoiceDetected: false,
            nowMs: 6_001
        )
        let force = forced.evaluate(
            liveMode: "auto",
            liveState: .translating,
            activeTurnsCount: 0,
            isVoiceDetected: false,
            nowMs: 21_001
        )
        #expect(force.shouldForceReconnect)
        #expect(forced.didForceReconnectForStall)

        // Duplicate evaluation in the same stall episode does not force twice.
        let sameEpisode = forced.evaluate(
            liveMode: "auto",
            liveState: .translating,
            activeTurnsCount: 0,
            isVoiceDetected: false,
            nowMs: 21_002
        )
        #expect(sameEpisode.stalled)
        #expect(!sameEpisode.shouldForceReconnect)

        // Clearing the stall (reconnecting/idle/connecting) re-arms the force latch.
        let reconnect = forced.evaluate(
            liveMode: "auto",
            liveState: .reconnecting,
            activeTurnsCount: 0,
            isVoiceDetected: false,
            nowMs: 21_010
        )
        #expect(!reconnect.stalled)
        #expect(reconnect.stallStateChanged)
        #expect(!forced.didForceReconnectForStall)

        let newWaiter = forced.evaluate(
            liveMode: "auto",
            liveState: .translating,
            activeTurnsCount: 0,
            isVoiceDetected: false,
            nowMs: 22_000
        )
        #expect(!newWaiter.stalled)
        #expect(forced.awaitingServerSinceMs == 22_000)
        let restalled = forced.evaluate(
            liveMode: "auto",
            liveState: .translating,
            activeTurnsCount: 0,
            isVoiceDetected: false,
            nowMs: 28_001
        )
        #expect(restalled.stalled)
        #expect(restalled.stallStateChanged)
        let secondForce = forced.evaluate(
            liveMode: "auto",
            liveState: .translating,
            activeTurnsCount: 0,
            isVoiceDetected: false,
            nowMs: 43_001
        )
        #expect(secondForce.stalled)
        #expect(secondForce.shouldForceReconnect)
        #expect(forced.didForceReconnectForStall)
        let noThirdForce = forced.evaluate(
            liveMode: "auto",
            liveState: .translating,
            activeTurnsCount: 0,
            isVoiceDetected: false,
            nowMs: 43_002
        )
        #expect(noThirdForce.stalled)
        #expect(!noThirdForce.shouldForceReconnect)

        let recovered = forced.noteServerFrame(nowMs: 43_100)
        #expect(recovered)
        #expect(!forced.didForceReconnectForStall)

        // The non-stalled branch of the server-response stall check also re-arms the latch.
        var elseRearm = LiveStreamWatchdog()
        elseRearm.didForceReconnectForStall = true
        let notYetStalled = elseRearm.evaluate(
            liveMode: "auto",
            liveState: .translating,
            activeTurnsCount: 0,
            isVoiceDetected: false,
            nowMs: 0
        )
        #expect(!notYetStalled.stalled)
        #expect(!elseRearm.didForceReconnectForStall)
    }

    @Test("WalkieLogic store helpers sort, upsert, and resolve target language")
    func walkieMessageStoreHelpers() {
        func message(
            id: String,
            originalText: String,
            translatedText: String,
            clientCreatedAtMs: Double
        ) -> WalkieMessage {
            WalkieMessage(
                id: id,
                senderUid: "u1",
                senderSlot: .creator,
                senderName: "Alex",
                sourceLang: .en,
                targetLang: .th,
                originalText: originalText,
                translatedText: translatedText,
                clientCreatedAtMs: clientCreatedAtMs
            )
        }
        let newer = message(
            id: "a",
            originalText: "a",
            translatedText: "ก",
            clientCreatedAtMs: 2000
        )
        let older = message(
            id: "b",
            originalText: "b",
            translatedText: "ข",
            clientCreatedAtMs: 1000
        )
        #expect(WalkieLogic.sortedMessages([newer, older]).map(\.id) == ["b", "a"])
        #expect(WalkieMessageStore.sortedMessages([newer, older]).map(\.id) == ["b", "a"])
        let updatedMessage = message(
            id: "b",
            originalText: "b",
            translatedText: "updated",
            clientCreatedAtMs: 1000
        )
        let merged = WalkieLogic.upsertMessage(updatedMessage, into: [newer, older])
        let mergedViaStore = WalkieMessageStore.upsertMessage(updatedMessage, into: [newer, older])
        #expect(merged.map(\.id) == ["b", "a"])
        #expect(merged.first?.translatedText == "updated")
        #expect(mergedViaStore == merged)
        #expect(WalkieLogic.targetLanguage(for: .en, partnerLanguage: .et) == .th)
        #expect(WalkieLogic.targetLanguage(for: .th, partnerLanguage: .et) == .et)
        #expect(WalkieMessageStore.targetLanguage(for: .en, partnerLanguage: .et) == .th)
        #expect(WalkieMessageStore.targetLanguage(for: .th, partnerLanguage: .et) == .et)
    }
}
