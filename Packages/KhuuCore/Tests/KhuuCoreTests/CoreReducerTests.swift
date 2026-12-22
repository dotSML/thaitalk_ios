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
        // Cap is 75 auto frames; feed 80 distinct one-byte-pair frames (0..79).
        let frames: [String] = (0..<80).map { idx in
            Data([UInt8(idx), 0]).base64EncodedString()
        }
        _ = buffer.acceptCapturedFrames(frames)
        var sent: [String] = []
        buffer.markReadyAndDrain(deliverControl: {}, sendAudio: { sent = $0 })
        var decoded = Data()
        for part in sent {
            decoded.append(Data(base64Encoded: part) ?? Data())
        }
        #expect(decoded.count == 75 * 2)
        // First retained frame should be index 5, last should be index 79.
        #expect(decoded.first == 5)
        #expect(decoded.last == 0)
        #expect(Array(decoded.suffix(2)) == [79, 0])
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

    @Test("LivePlaybackProgressTracker auto-finalizes exhausted head turn when a newer turn is queued")
    func livePlaybackProgressTrackerAutoFinalizesHeadOfLine() {
        var tracker = LivePlaybackProgressTracker()
        tracker.recordChunk(turnId: 1, chunkMs: 300, nowMs: 0, text: "one")
        tracker.recordChunk(turnId: 2, chunkMs: 400, nowMs: 0, text: "two")
        tracker.markStreamCompleted(turnId: 2)
        _ = tracker.setPlaybackActive(true, nowMs: 0)
        let first = tracker.tick(nowMs: 300)
        #expect(first == [.init(turnId: 1, playedMs: 300, durationMs: 300, audioEnded: false, text: "one")])
        let second = tracker.tick(nowMs: 350)
        #expect(second.count == 2)
        #expect(second[0] == .init(turnId: 1, playedMs: 300, durationMs: 300, audioEnded: true, text: "one"))
        #expect(second[1].turnId == 2)
        #expect(second[1].audioEnded == false)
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

    @Test("WalkieLogic store helpers sort, upsert, and resolve target language")
    func walkieMessageStoreHelpers() {
        let newer = WalkieMessage(
            id: "a",
            senderUid: "u1",
            senderSlot: .creator,
            senderName: "Alex",
            sourceLang: .en,
            targetLang: .th,
            originalText: "a",
            translatedText: "ก",
            clientCreatedAtMs: 2000
        )
        let older = WalkieMessage(
            id: "b",
            senderUid: "u1",
            senderSlot: .creator,
            senderName: "Alex",
            sourceLang: .en,
            targetLang: .th,
            originalText: "b",
            translatedText: "ข",
            clientCreatedAtMs: 1000
        )
        #expect(WalkieLogic.sortedMessages([newer, older]).map(\.id) == ["b", "a"])
        #expect(WalkieMessageStore.sortedMessages([newer, older]).map(\.id) == ["b", "a"])
        let updatedMessage = WalkieMessage(
            id: "b",
            senderUid: "u1",
            senderSlot: .creator,
            senderName: "Alex",
            sourceLang: .en,
            targetLang: .th,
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
