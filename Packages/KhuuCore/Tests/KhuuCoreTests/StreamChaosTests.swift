import Foundation
import Testing
@testable import KhuuCore

@Suite("KhuuCore stream chaos and failure paths")
struct StreamChaosTests {
    private func decodeLive(_ json: String) throws -> ServerLiveFrame {
        try ServerLiveFrame.decode(from: Data(json.utf8))
    }

    private func decodeWalkie(_ json: String) throws -> WalkieServerEvent {
        try WalkieServerEvent.decode(from: Data(json.utf8))
    }

    private func expectDecodeFailure<T>(_ label: String, _ body: () throws -> T) {
        do {
            _ = try body()
            Issue.record("Expected decode failure for \(label)")
        } catch {
            // Expected: malformed wire data must not be accepted as a valid frame.
        }
    }

    @Test("Malformed live frames are rejected or degraded without trapping")
    func malformedLiveFrames() throws {
        expectDecodeFailure("empty payload") {
            try ServerLiveFrame.decode(from: Data())
        }
        expectDecodeFailure("truncated JSON") {
            try ServerLiveFrame.decode(from: Data(#"{"type":"ready""#.utf8))
        }
        expectDecodeFailure("non-object root") {
            try ServerLiveFrame.decode(from: Data("[]".utf8))
        }
        expectDecodeFailure("missing envelope type") {
            try ServerLiveFrame.decode(from: Data("{}".utf8))
        }
        expectDecodeFailure("non-string envelope type") {
            try ServerLiveFrame.decode(from: Data(#"{"type":42}"#.utf8))
        }
        expectDecodeFailure("ready with wrongly typed enum field") {
            try ServerLiveFrame.decode(from: Data(#"{"type":"ready","liveModel":123}"#.utf8))
        }
        expectDecodeFailure("inputTranscript with wrongly typed turnId") {
            try ServerLiveFrame.decode(from: Data(#"{"type":"inputTranscript","text":"hi","turnId":"1"}"#.utf8))
        }

        // Unknown frame types and unknown health/gatheringSpeaker payloads degrade instead of crashing.
        #expect(try decodeLive(#"{"type":"futureFrameV9"}"#) == .unknown("futureFrameV9"))
        #expect(try decodeLive(#"{"type":"health","code":"future_health_code"}"#) == .unknown("health"))
        #expect(try decodeLive(#"{"type":"gatheringSpeaker"}"#) == .unknown("gatheringSpeaker"))

        // Error frames fall back to a stable message when fields are blank or missing.
        #expect(
            try decodeLive(#"{"type":"error"}"#) ==
                .error(message: "Live voice connection interrupted.", fatal: false)
        )
        #expect(
            try decodeLive(#"{"type":"error","error":"   ","message":"Backend busy","fatal":true}"#) ==
                .error(message: "Backend busy", fatal: true)
        )

        // Unknown optional enums and tolerant uncertain spans still decode the surrounding frame.
        let ready = try decodeLive(
            #"{"type":"ready","model":"m","liveModel":"future-live","liveTts":"future-tts","sttRegion":"eu"}"#
        )
        if case .ready(let model, let liveModel, let liveTts, let region, _, _, _, _, _, _, _, _, _) = ready {
            #expect(model == "m")
            #expect(liveModel == nil)
            #expect(liveTts == nil)
            #expect(region == "eu")
        } else {
            Issue.record("Expected ready frame")
        }

        let transcript = try decodeLive(
            #"{"type":"inputTranscript","text":"hi","turnId":2,"uncertainSpans":[{"start":"bad","end":null,"text":9,"confidence":"bad"}]}"#
        )
        if case .inputTranscript(_, let turnId, _, _, _, _, let spans, _, _, _, _, _, _, _, _) = transcript {
            #expect(turnId == 2)
            #expect(spans?.count == 1)
            #expect(spans?.first?.start == 0)
            #expect(spans?.first?.end == 0)
            #expect(spans?.first?.confidence == 0)
        } else {
            Issue.record("Expected tolerant inputTranscript frame")
        }
    }

    @Test("Malformed Walkie events and DTOs fail closed or degrade predictably")
    func malformedWalkieEvents() throws {
        expectDecodeFailure("empty payload") {
            try WalkieServerEvent.decode(from: Data())
        }
        expectDecodeFailure("truncated JSON") {
            try WalkieServerEvent.decode(from: Data(#"{"type":"snapshot""#.utf8))
        }
        expectDecodeFailure("non-object root") {
            try WalkieServerEvent.decode(from: Data("[]".utf8))
        }
        expectDecodeFailure("missing type") {
            try WalkieServerEvent.decode(from: Data("{}".utf8))
        }
        // Malformed payload fields now degrade to .unknown instead of throwing on the base branch.
        #expect(try decodeWalkie(#"{"type":"snapshot","room":"bad","slot":"creator"}"#) == .unknown("snapshot"))
        #expect(
            try decodeWalkie(#"{"type":"messageCreated","message":{"senderName":"Alex"}}"#) == .unknown("messageCreated")
        )

        #expect(try decodeWalkie(#"{"type":"futureEvent"}"#) == .unknown("futureEvent"))
        #expect(try decodeWalkie(#"{"type":"snapshot","slot":"creator"}"#) == .unknown("snapshot"))
        #expect(try decodeWalkie(#"{"type":"roomUpdated"}"#) == .unknown("roomUpdated"))
        #expect(try decodeWalkie(#"{"type":"memberUpdated"}"#) == .unknown("memberUpdated"))
        #expect(
            try decodeWalkie(#"{"type":"error","error":"   ","message":"Rate limited"}"#) ==
                .error("Rate limited")
        )
        #expect(
            try decodeWalkie(#"{"type":"error","message":{"nested":1}}"#) ==
                .error("Walkie connection error.")
        )

        // HTTP WalkieRoomResponseDTO: missing room fails, unknown slot falls back to partner.
        expectDecodeFailure("WalkieRoomResponseDTO missing room") {
            try JSONDecoder().decode(
                WalkieRoomResponseDTO.self,
                from: Data(#"{"slot":"creator","members":{}}"#.utf8)
            )
        }
        let response = try JSONDecoder().decode(
            WalkieRoomResponseDTO.self,
            from: Data(#"{"room":{"roomCode":"KH7M4P"},"slot":"future_slot"}"#.utf8)
        )
        #expect(response.room.roomCode == "KH7M4P")
        #expect(response.slot == .partner)
        #expect(response.messages.isEmpty)
    }

    @Test("Client frames encode hostile audio and clearing controls as valid JSON")
    func hostileClientFrameEncoding() throws {
        let hostileAudio = "AA\"\\\\\n\t"
        let hostileJSON = try ClientLiveFrame.audio(base64Pcm: hostileAudio).encodeJSON()
        let hostileObj = try JSONSerialization.jsonObject(with: Data(hostileJSON.utf8)) as? [String: Any]
        #expect(hostileObj?["audio"] as? String == hostileAudio)
        #expect(hostileObj?["type"] == nil)

        // The fast path emits compact JSON for clean base64 without corrupting it.
        let fastJSON = try ClientLiveFrame.audio(base64Pcm: "AAAA").encodeJSON()
        #expect(fastJSON == #"{"audio":"AAAA"}"#)

        // Clearing partner profile/explain dev config must be explicit null/empty objects, never omitted.
        let clearProfileJSON = try ClientLiveFrame.partnerProfile(nil).encodeJSON()
        let clearProfileObj = try JSONSerialization.jsonObject(with: Data(clearProfileJSON.utf8)) as? [String: Any]
        #expect(clearProfileObj?["type"] as? String == "partner_profile")
        #expect(clearProfileObj?["partnerProfile"] is NSNull)

        let clearDevJSON = try ClientLiveFrame.devConfigUpdate(nil).encodeJSON()
        let clearDevObj = try JSONSerialization.jsonObject(with: Data(clearDevJSON.utf8)) as? [String: Any]
        #expect(clearDevObj?["type"] as? String == "devConfigUpdate")
        #expect((clearDevObj?["devConfig"] as? [String: Any])?.isEmpty == true)

        let sessionJSON = try ClientLiveFrame.sessionInit(
            enSpeakerName: "Alex\nName",
            thSpeakerName: "May",
            speakerMemory: SpeakerMemory(),
            recentContext: [],
            scenePreset: .travel,
            sessionGlossary: "",
            pausePacing: .normal,
            devConfig: nil,
            partnerProfile: nil
        ).encodeJSON()
        let sessionObj = try JSONSerialization.jsonObject(with: Data(sessionJSON.utf8)) as? [String: Any]
        #expect(sessionObj?["type"] as? String == "sessionInit")
        #expect(sessionObj?["enSpeakerName"] as? String == "Alex\nName")
        #expect(sessionObj?["devConfig"] == nil)
    }

    @Test("Reconnect stability and force-reconnect guards reject invalid clocks safely")
    func reconnectPolicyEdges() {
        #expect(
            !WebSocketReconnectPolicy.shouldResetAttemptBudget(
                connectedAtUptime: .nan,
                failedAtUptime: 10
            )
        )
        #expect(
            !WebSocketReconnectPolicy.shouldResetAttemptBudget(
                connectedAtUptime: 1_000,
                failedAtUptime: .infinity
            )
        )
        #expect(
            !WebSocketReconnectPolicy.shouldResetAttemptBudget(
                connectedAtUptime: 1_000,
                failedAtUptime: 999
            )
        )
        #expect(
            !WebSocketReconnectPolicy.shouldResetAttemptBudget(
                connectedAtUptime: 0,
                failedAtUptime: 50_000
            )
        )
        #expect(
            WebSocketReconnectPolicy.shouldResetAttemptBudget(
                connectedAtUptime: 1_000,
                failedAtUptime: 11_000
            )
        )
        #expect(
            WebSocketReconnectPolicy.shouldResetAttemptBudget(
                connectedAtUptime: 1_000,
                failedAtUptime: 1_000,
                stableSeconds: 0
            )
        )
        #expect(
            !WebSocketReconnectPolicy.shouldResetAttemptBudget(
                connectedAtUptime: 1_000,
                failedAtUptime: 999,
                stableSeconds: 0
            )
        )

        // First force reconnect is always allowed; invalid clock values fail open; cooldown is enforced.
        #expect(WebSocketReconnectPolicy.shouldAllowForceReconnect(lastForceReconnectUptime: 0, nowUptime: 0))
        #expect(WebSocketReconnectPolicy.shouldAllowForceReconnect(lastForceReconnectUptime: 0, nowUptime: .nan))
        #expect(WebSocketReconnectPolicy.shouldAllowForceReconnect(lastForceReconnectUptime: .nan, nowUptime: 10))
        #expect(!WebSocketReconnectPolicy.shouldAllowForceReconnect(lastForceReconnectUptime: 10, nowUptime: 10))
        #expect(!WebSocketReconnectPolicy.shouldAllowForceReconnect(lastForceReconnectUptime: 10, nowUptime: 11.49))
        #expect(WebSocketReconnectPolicy.shouldAllowForceReconnect(lastForceReconnectUptime: 10, nowUptime: 11.5))
    }

    @Test("Stream watchdog handles stalls, forced reconnect once, recovery, and disconnect resets")
    func streamWatchdogFailureLifecycle() {
        var watchdog = LiveStreamWatchdog()
        let initialDecision = watchdog.evaluate(
            liveMode: "auto",
            liveState: .translating,
            activeTurnsCount: 0,
            isVoiceDetected: false,
            nowMs: 0
        )
        #expect(!initialDecision.stalled)
        let firstStall = watchdog.evaluate(
            liveMode: "auto",
            liveState: .translating,
            activeTurnsCount: 0,
            isVoiceDetected: false,
            nowMs: 6_001
        )
        #expect(firstStall.stalled)
        #expect(firstStall.stallStateChanged)
        #expect(!firstStall.shouldForceReconnect)

        let stillStalled = watchdog.evaluate(
            liveMode: "auto",
            liveState: .translating,
            activeTurnsCount: 0,
            isVoiceDetected: false,
            nowMs: 6_001 + 14_999
        )
        #expect(stillStalled.stalled)
        #expect(!stillStalled.stallStateChanged)
        #expect(!stillStalled.shouldForceReconnect)

        let forced = watchdog.evaluate(
            liveMode: "auto",
            liveState: .translating,
            activeTurnsCount: 0,
            isVoiceDetected: false,
            nowMs: 6_001 + 15_000
        )
        #expect(forced.stalled)
        #expect(forced.shouldForceReconnect)

        // Never force-reconnect twice for the same stall episode.
        let duplicateForce = watchdog.evaluate(
            liveMode: "auto",
            liveState: .translating,
            activeTurnsCount: 0,
            isVoiceDetected: false,
            nowMs: 6_001 + 15_001
        )
        #expect(!duplicateForce.shouldForceReconnect)

        let recovered = watchdog.noteServerFrame(nowMs: 30_000)
        #expect(recovered)
        #expect(!watchdog.isStreamStalled)
        let stillHealthy = watchdog.noteServerFrame(nowMs: 30_001)
        #expect(!stillHealthy)

        // Disconnect/reconnect state clears an active stall and re-arms the response waiter.
        var disconnectWatchdog = LiveStreamWatchdog()
        _ = disconnectWatchdog.evaluate(
            liveMode: "auto",
            liveState: .translating,
            activeTurnsCount: 0,
            isVoiceDetected: false,
            nowMs: 0
        )
        let stalledBeforeDisconnect = disconnectWatchdog.evaluate(
            liveMode: "auto",
            liveState: .translating,
            activeTurnsCount: 0,
            isVoiceDetected: false,
            nowMs: 7_000
        )
        #expect(stalledBeforeDisconnect.stalled)
        let disconnected = disconnectWatchdog.evaluate(
            liveMode: "auto",
            liveState: .reconnecting,
            activeTurnsCount: 0,
            isVoiceDetected: false,
            nowMs: 8_000
        )
        #expect(!disconnected.stalled)
        #expect(disconnected.stallStateChanged)
        #expect(!disconnected.shouldForceReconnect)
        let afterReconnectDecision = disconnectWatchdog.evaluate(
            liveMode: "auto",
            liveState: .translating,
            activeTurnsCount: 0,
            isVoiceDetected: false,
            nowMs: 8_001
        )
        #expect(!afterReconnectDecision.stalled)

        // Active turns count as an expected response even while listening.
        var activeWatchdog = LiveStreamWatchdog()
        _ = activeWatchdog.evaluate(
            liveMode: "auto",
            liveState: .listening,
            activeTurnsCount: 1,
            isVoiceDetected: false,
            nowMs: 0
        )
        let activeDecision = activeWatchdog.evaluate(
            liveMode: "auto",
            liveState: .listening,
            activeTurnsCount: 1,
            isVoiceDetected: false,
            nowMs: 6_001
        )
        #expect(activeDecision.stalled)

        // Manual mode reports stalls but never force-reconnects automatically.
        var manualWatchdog = LiveStreamWatchdog()
        _ = manualWatchdog.evaluate(
            liveMode: "manual",
            liveState: .translating,
            activeTurnsCount: 0,
            isVoiceDetected: false,
            nowMs: 0
        )
        let manualStalled = manualWatchdog.evaluate(
            liveMode: "manual",
            liveState: .translating,
            activeTurnsCount: 0,
            isVoiceDetected: false,
            nowMs: 100_000
        )
        #expect(manualStalled.stalled)
        #expect(!manualStalled.shouldForceReconnect)
        let manualLater = manualWatchdog.evaluate(
            liveMode: "manual",
            liveState: .translating,
            activeTurnsCount: 0,
            isVoiceDetected: false,
            nowMs: 200_000
        )
        #expect(!manualLater.shouldForceReconnect)

        watchdog.reset()
        #expect(!watchdog.isStreamStalled)
        #expect(watchdog.awaitingServerSinceMs == nil)
    }

    @Test("Manual handshake buffer drops malformed frames, drains once, and resets on reconnect")
    func handshakeBufferChaos() {
        let buffer = ManualHandshakeBuffer()
        buffer.reset(mode: "manual")
        #expect(buffer.acceptCapturedFrames(["", "AA==", "!!!!", "AAA="]).isEmpty)
        #expect(!buffer.isReady())

        var controlDeliveries = 0
        let chunks = KhuuStateLock(initialState: [String]())
        buffer.markReadyAndDrain(
            deliverControl: { controlDeliveries += 1 },
            sendAudio: { newChunks in
                chunks.withLock { $0.append(contentsOf: newChunks) }
            }
        )
        #expect(controlDeliveries == 1)
        let drained = chunks.withLock { $0 }
        #expect(drained.count == 1)
        // "AA==" (1 byte) + "AAA=" (2 bytes) aligned down to even = 2 bytes; invalid "!!!!" dropped.
        #expect(Data(base64Encoded: drained.first ?? "")?.count == 2)
        #expect(buffer.isReady())

        // Repeated ready must not replay control or audio.
        buffer.markReadyAndDrain(
            deliverControl: { controlDeliveries += 1 },
            sendAudio: { newChunks in
                chunks.withLock { $0.append(contentsOf: newChunks) }
            }
        )
        #expect(controlDeliveries == 1)
        #expect(chunks.withLock { $0 }.count == 1)
        #expect(buffer.acceptCapturedFrames(["next"]) == ["next"])

        // Reconnect reset discards pre-ready audio from the previous generation.
        buffer.reset(mode: "auto")
        #expect(!buffer.isReady())
        #expect(buffer.acceptCapturedFrames(["AAA="]).isEmpty)
        let reconnectChunks = KhuuStateLock(initialState: [String]())
        buffer.markReadyAndDrain(
            deliverControl: {},
            sendAudio: { newChunks in
                reconnectChunks.withLock { $0.append(contentsOf: newChunks) }
            }
        )
        let afterReset = reconnectChunks.withLock { $0 }
        #expect(afterReset.count == 1)
        #expect(Data(base64Encoded: afterReset.first ?? "")?.count == 2)
    }

    @Test("Live turn buffer evicts, ignores unknown turn completions, and drains deterministically")
    func liveTurnBufferChaos() {
        let buffer = LiveTurnBuffer()
        for turnId in 1...10 {
            buffer.appendInput(text: "t\(turnId)", turnId: turnId, nowMs: Double(turnId))
        }
        #expect(buffer.getActiveTurns().map(\.turnId) == Array(3...10))

        let missing = buffer.completeTurnOrDrain(turnId: 99, drainWhenMissing: false)
        #expect(missing.turnId == 99)
        #expect(missing.input.isEmpty)
        #expect(missing.output.isEmpty)
        #expect(buffer.getActiveTurns().map(\.turnId) == Array(3...10))

        let drained = buffer.completeTurnOrDrain(turnId: 99, drainWhenMissing: true)
        #expect(drained.turnId == 99)
        #expect(drained.input.split(separator: " ").count == 8)
        #expect(drained.input.contains("t3"))
        #expect(drained.input.contains("t10"))
        #expect(drained.output.isEmpty)
        #expect(buffer.getActiveTurns().isEmpty)

        buffer.interruptTurn(12_345, clearInput: true)
        #expect(buffer.completeTurnOrDrain(turnId: nil).input.isEmpty)

        let pruning = LiveTurnBuffer()
        pruning.appendInput(text: "stale", turnId: 1, nowMs: 1_000)
        pruning.appendOutput(text: "done", turnId: 2, nowMs: 1_000)
        #expect(pruning.pruneStaleTurnIds(nowMs: 26_000, maxAgeMs: 25_000) == [1])
        #expect(pruning.getTurn(1) == nil)
        #expect(pruning.getTurn(2) != nil)
        #expect(pruning.pruneStaleTurnIds(nowMs: 26_001, maxAgeMs: 25_000).isEmpty)
        #expect(pruning.expireStaleInputOnly(999) == false)
        #expect(pruning.setTurnIdentity(turnId: 999, turnSeq: 1, segmentId: "seg") == nil)
        #expect(pruning.commitVolatileOutput(turnId: 999) == nil)
    }

    @Test("Playback progress tracker drains on stop and survives NaN clocks and invalid turns")
    func playbackTrackerChaos() {
        var tracker = LivePlaybackProgressTracker()
        tracker.recordChunk(turnId: 0, chunkMs: 100, nowMs: 0)
        tracker.recordChunk(turnId: -4, chunkMs: 100, nowMs: 0)
        #expect(!tracker.hasPendingTurns)

        tracker.recordChunk(turnId: 1, chunkMs: -50, nowMs: 0)
        tracker.markStreamCompleted(turnId: 1)
        tracker.markStreamCompleted(turnId: 999)
        let activated = tracker.setPlaybackActive(true, nowMs: 5)
        #expect(activated.isEmpty)
        let finished = tracker.tick(nowMs: 5)
        #expect(
            finished == [
                .init(turnId: 1, playedMs: 0, durationMs: 0, audioEnded: true),
            ]
        )
        #expect(!tracker.hasPendingTurns)

        var nanTracker = LivePlaybackProgressTracker()
        nanTracker.recordChunk(turnId: 2, chunkMs: 200, nowMs: 0, text: "  hello  ")
        nanTracker.updateText(turnId: 2, text: "   ")
        let nanActivated = nanTracker.setPlaybackActive(true, nowMs: 0)
        #expect(nanActivated.isEmpty)
        let nanTick = nanTracker.tick(nowMs: .nan)
        #expect(nanTick.count == 1)
        #expect(nanTick[0].playedMs == 0)
        #expect(nanTick[0].text == "hello")
        let afterNaN = nanTracker.tick(nowMs: 100)
        #expect(afterNaN.count == 1)
        #expect(afterNaN[0].playedMs == 0)
        nanTracker.markStreamCompleted(turnId: 2)
        let drainedPending = nanTracker.setPlaybackActive(false, nowMs: 100)
        #expect(
            drainedPending == [
                .init(turnId: 2, playedMs: 200, durationMs: 200, audioEnded: true, text: "hello"),
            ]
        )
        #expect(!nanTracker.hasPendingTurns)
        let postDrainTick = nanTracker.tick(nowMs: 200)
        #expect(postDrainTick.isEmpty)
    }

    @Test("Live lifecycle reducer drops late phonetics, cancels on idle, and discards buffered turns on stop")
    func lifecycleReducerChaos() {
        let reducer = LiveSessionLifecycleReducer()
        #expect(reducer.apply(.start(mode: "auto")).effects == ["session_started"])
        _ = reducer.apply(.inputTranscript(turnId: 1, text: "Hello"))
        _ = reducer.apply(.outputTranscript(turnId: 1, text: "สวัสดี"))
        let committed = reducer.apply(.turnComplete(turnId: 1, sourceLang: .en, targetLang: .th, speaker: nil))
        #expect(committed.effects.contains("commit_turn"))
        #expect(committed.effects.contains("start_phonetic"))
        #expect(committed.snapshot.pendingPhonetics == [1])

        let idle = reducer.apply(.becameIdle)
        #expect(idle.snapshot.mode == "idle")
        #expect(idle.snapshot.pendingPhonetics.isEmpty)
        #expect(idle.effects.contains("cancel_phonetic:1"))

        let late = reducer.apply(.phoneticCompleted(turnId: 1, phonetic: "sa-wat-di"))
        #expect(late.effects == ["phonetic_dropped"])
        #expect(late.snapshot.latePhoneticsDropped == 1)
        #expect(late.snapshot.committed.first?.phonetic == nil)
        #expect(reducer.apply(.inputTranscript(turnId: 2, text: "ignored")).effects == ["ignore_idle"])
        #expect(reducer.apply(.start(mode: "bogus")).effects == ["noop"])

        _ = reducer.apply(.start(mode: "manual"))
        _ = reducer.apply(.inputTranscript(turnId: 7, text: "hi"))
        let droppedEmpty = reducer.apply(.turnComplete(turnId: 7, sourceLang: .en, targetLang: .th, speaker: "en"))
        #expect(droppedEmpty.effects == ["drop_empty"])

        _ = reducer.apply(.inputTranscript(turnId: 8, text: "Buffered"))
        let stopped = reducer.apply(.stop)
        #expect(stopped.effects.contains("discard_buffered:1"))
        #expect(stopped.snapshot.mode == "idle")
        #expect(reducer.apply(.stop).effects == ["noop"])
    }

    @Test("Manual resilience and bounded PCM buffer classify retries, timeouts, and overflow")
    func manualResilienceChaos() {
        #expect(ManualTurnResilience.shouldRetryGetUserMediaError(nil))
        #expect(!ManualTurnResilience.shouldRetryGetUserMediaError(WrappedError(name: "NotAllowedError")))
        #expect(
            !ManualTurnResilience.shouldRetryGetUserMediaError(
                WrappedError(name: "Error", message: "Permission denied by user")
            )
        )
        #expect(!ManualTurnResilience.shouldRetryGetUserMediaError(WrappedError(name: "NotFoundError")))
        #expect(ManualTurnResilience.shouldRetryGetUserMediaError(WrappedError(name: "NotReadableError")))
        #expect(ManualTurnResilience.shouldRetryGetUserMediaError(WrappedError(name: "RequestTimeoutError")))
        #expect(ManualTurnResilience.shouldRetryGetUserMediaError(WrappedError(name: "")))

        #expect(
            ManualTurnResilience.formatMicStartErrorMessage(WrappedError(name: "RequestTimeoutError")) ==
                "Microphone took too long to start. Please tap again."
        )
        #expect(
            ManualTurnResilience.formatMicStartErrorMessage(WrappedError(name: "NotFoundError")) ==
                "No microphone was found on this device."
        )
        #expect(
            ManualTurnResilience.formatMicStartErrorMessage(WrappedError(name: "NotAllowedError")) ==
                "Microphone access is needed for voice translation. Please allow microphone permissions."
        )
        #expect(
            ManualTurnResilience.resolveManualReadyAction(
                pendingFinishAfterReady: true,
                drainingOrStartingMic: true,
                queuedFramesCount: 5
            ) == .deferUntilDrain
        )
        #expect(
            ManualTurnResilience.resolveManualReadyAction(
                pendingFinishAfterReady: true,
                drainingOrStartingMic: false,
                queuedFramesCount: 0
            ) == .finishEmpty
        )
        #expect(ManualTurnResilience.computePcm16FrameDurationMs(sampleCount: .nan) == 0)
        #expect(ManualTurnResilience.computePcm16FrameDurationMs(sampleCount: -10) == 0)

        let buffer = BoundedManualPcmBuffer(maxDurationMs: 1_000)
        #expect(buffer.push(base64: "", frameDurationMs: 20).accepted == false)
        #expect(buffer.push(base64: "AAAA", frameDurationMs: .nan).accepted == false)
        #expect(!buffer.hasOverflowed)
        #expect(buffer.push(base64: "AAAA", frameDurationMs: 600) == (true, false))
        #expect(buffer.push(base64: "BBBB", frameDurationMs: 400) == (true, false))
        #expect(buffer.push(base64: "CCCC", frameDurationMs: 1) == (false, true))
        #expect(buffer.hasOverflowed)
        #expect(buffer.push(base64: "DDDD", frameDurationMs: 1).accepted == false)
        #expect(buffer.drain() == ["AAAA", "BBBB"])
        #expect(buffer.length == 0)
        #expect(buffer.currentDurationMs == 0)
        #expect(!buffer.hasOverflowed)
        #expect(buffer.push(base64: "EEEE", frameDurationMs: 20) == (true, false))
    }

    @Test("Echo shield tolerates non-finite inputs and never shields manual tap-to-speak")
    func echoShieldChaos() {
        let shield = AdaptiveEchoShield(
            initialConfig: AdaptiveEchoShieldConfig(decayMinMs: .nan, decayMaxMs: -100)
        )
        let malformed = shield.evaluate(
            EchoShieldInput(
                nowMs: .nan,
                turnMode: "auto",
                voiceOutputMuted: false,
                modelResponding: false,
                modelRespondingAtMs: .nan,
                activeLiveSourcesCount: 0,
                isExternalPlaybackActive: false,
                playbackEndedAtMs: .nan,
                forcedHoldUntilMs: .nan,
                frameRms: .nan,
                noiseFloor: .nan,
                frameDurationMs: .nan,
                fullDuplex: false,
                externalPlaybackEndedAtMs: .nan
            )
        )
        #expect(!malformed.shielded)
        #expect(malformed.reason == .open)

        let manual = AdaptiveEchoShield()
        let manualDecision = manual.evaluate(
            EchoShieldInput(
                nowMs: 1_000,
                turnMode: "manual",
                voiceOutputMuted: false,
                modelResponding: true,
                modelRespondingAtMs: 999,
                activeLiveSourcesCount: 1,
                isExternalPlaybackActive: true,
                playbackEndedAtMs: 990,
                forcedHoldUntilMs: 5_000,
                frameRms: 0.5,
                noiseFloor: 0.005
            )
        )
        #expect(!manualDecision.shielded)
        #expect(manualDecision.reason == .open)
    }

    @Test("Manual resilience Base64 estimator rejects malformed payloads and floors odd bytes")
    func manualResilienceBase64EstimatorEdges() {
        #expect(ManualTurnResilience.estimateBase64DecodedByteCount("") == 0)
        #expect(ManualTurnResilience.estimateBase64DecodedByteCount("   \n\t") == 0)
        // Lengths not divisible by 4.
        #expect(ManualTurnResilience.estimateBase64DecodedByteCount("A") == 0)
        #expect(ManualTurnResilience.estimateBase64DecodedByteCount("AAA") == 0)
        #expect(ManualTurnResilience.estimateBase64DecodedByteCount("AAAAA") == 0)
        // Padding placement and count.
        #expect(ManualTurnResilience.estimateBase64DecodedByteCount("AAAA") == 3)
        #expect(ManualTurnResilience.estimateBase64DecodedByteCount("AAA=") == 2)
        #expect(ManualTurnResilience.estimateBase64DecodedByteCount("AA==") == 1)
        #expect(ManualTurnResilience.estimateBase64DecodedByteCount("A===") == 0)
        #expect(ManualTurnResilience.estimateBase64DecodedByteCount("=AAA") == 0)
        #expect(ManualTurnResilience.estimateBase64DecodedByteCount("A=AA") == 0)
        #expect(ManualTurnResilience.estimateBase64DecodedByteCount("AA=A") == 0)
        #expect(ManualTurnResilience.estimateBase64DecodedByteCount("AAAA====") == 0)
        #expect(ManualTurnResilience.estimateBase64DecodedByteCount("AAAAAA==") == 4)
        // Non-canonical trailing bits are still accepted by the length estimator.
        #expect(ManualTurnResilience.estimateBase64DecodedByteCount("AB==") == 1)
        #expect(ManualTurnResilience.estimateBase64DecodedByteCount("AAB=") == 2)
        // Embedded whitespace, non-ASCII, URL-safe, and other non-alphabet bytes.
        #expect(ManualTurnResilience.estimateBase64DecodedByteCount("AA A") == 0)
        #expect(ManualTurnResilience.estimateBase64DecodedByteCount("AA\nA") == 0)
        #expect(ManualTurnResilience.estimateBase64DecodedByteCount("AA\u{00A0}A") == 0)
        #expect(ManualTurnResilience.estimateBase64DecodedByteCount("éééé") == 0)
        #expect(ManualTurnResilience.estimateBase64DecodedByteCount("AA-_") == 0)
        #expect(ManualTurnResilience.estimateBase64DecodedByteCount("!!!!") == 0)
        #expect(ManualTurnResilience.estimateBase64DecodedByteCount("AA+/") == 3)
        // Leading/trailing whitespace is trimmed before validation.
        #expect(ManualTurnResilience.estimateBase64DecodedByteCount(" \n AA== \t") == 1)

        // Duration floors odd decoded bytes to whole PCM16 samples.
        #expect(abs(ManualTurnResilience.estimatePcm16DurationMs(base64: "AAAA") - 0.0625) < 1e-12)
        #expect(abs(ManualTurnResilience.estimatePcm16DurationMs(base64: "AAA=") - 0.0625) < 1e-12)
        #expect(abs(ManualTurnResilience.estimatePcm16DurationMs(base64: "AAAAAAE=") - 0.125) < 1e-12)
        #expect(ManualTurnResilience.estimateBase64DecodedByteCount("AAAAAAE=") == 5)
        #expect(abs(ManualTurnResilience.estimatePcm16DurationMs(base64: "AAAAAA==") - 0.125) < 1e-12)
        #expect(abs(ManualTurnResilience.estimatePcm16DurationMs(base64: "AAAA", sampleRate: 8_000) - 0.125) < 1e-12)

        // Fewer than two decoded bytes or invalid sample rates yield zero.
        #expect(ManualTurnResilience.estimatePcm16DurationMs(base64: "AA==") == 0)
        #expect(ManualTurnResilience.estimatePcm16DurationMs(base64: "!!!!") == 0)
        for invalidRate in [0.0, -16_000.0, Double.nan, Double.infinity, -Double.infinity] {
            #expect(ManualTurnResilience.estimatePcm16DurationMs(base64: "AAAA", sampleRate: invalidRate) == 0)
        }
    }

    @Test("Walkie reconciliation deduplicates retries, resolves late slots, and sanitizes errors")
    func walkieReconciliationChaos() {
        let reconciler = WalkieRoomReconciler()
        let optimistic = WalkieMessageRecord(id: "msg_c_1", clientCreatedAtMs: 2_000, text: "local")
        let remote = WalkieMessageRecord(id: "msg_c_2", clientCreatedAtMs: 1_000, text: "remote")

        #expect(reconciler.receiveOptimistic(optimistic).messages.map(\.id) == ["msg_c_1"])
        #expect(reconciler.receiveRealtime(remote).messages.map(\.id) == ["msg_c_2", "msg_c_1"])
        // Duplicate retry broadcast of the same message must not duplicate the list.
        #expect(reconciler.receiveRealtime(remote).messages.map(\.id) == ["msg_c_2", "msg_c_1"])
        #expect(reconciler.receiveOptimistic(optimistic).messages.map(\.id) == ["msg_c_2", "msg_c_1"])
        #expect(reconciler.acknowledge("msg_c_1").effects == ["acknowledged"])
        #expect(reconciler.acknowledge("msg_c_1").effects == ["noop"])
        #expect(reconciler.messages.map(\.id) == ["msg_c_2"])

        let reconnect = reconciler.reconnect(
            snapshot: [remote],
            slotParams: WalkieSlotParams(myUid: "", myDeviceId: "", creatorUid: "", partnerUid: "")
        )
        #expect(reconnect.effects == ["reconnect", "slot_unresolved"])
        #expect(reconciler.reconnectCount == 1)
        #expect(reconciler.currentSlot == nil)
        #expect(reconciler.reset().messages.isEmpty)

        #expect(
            WalkieLogic.formatWalkieActionError(message: "   ", fallback: "Safe") == "Safe"
        )
        #expect(
            WalkieLogic.formatWalkieActionError(message: "{bad json", fallback: "Safe") == "Safe"
        )
        #expect(
            WalkieLogic.formatWalkieActionError(
                message: #"{"error":"permission_denied"}"#,
                fallback: "Safe"
            ) == "Safe"
        )
        #expect(
            WalkieLogic.formatWalkieActionError(
                message: #"{"error":"Room full"}"#,
                fallback: "Safe"
            ) == "Room full"
        )
    }
}
