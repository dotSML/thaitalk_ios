import Foundation
import Testing
@testable import KhuuCore

@Suite("Wire frame and walkie hardening")
struct WireFrameAndWalkieHardeningTests {
    @Test("Ready frame decodes additive fields and maps legacy gemini-4-live")
    func readyFrameAdditiveAndLegacyMapping() throws {
        let legacyJSON = """
        {"type":"ready","model":"soniox-stt-rt-v6+gemini-4-live+soniox-tts-rt-v2","direction":"auto","turnMode":"auto","tone":"polite","liveModel":"gemini-4-live","liveTts":"soniox-tts-rt-v2","sttRegion":"eu","engine":"gemini-live-1","engineSubMode":"native_voice","proModel":"gemini-4-live","proTts":"soniox-tts-rt-v2","liveStt":"soniox-stt-rt-v6"}
        """
        let frame = try ServerLiveFrame.decode(from: Data(legacyJSON.utf8))
        guard case .ready(
            let model,
            let liveModel,
            let liveTts,
            let sttRegion,
            let engine,
            let engineSubMode,
            _,
            let direction,
            let turnMode,
            let tone,
            let proModel,
            let proTts,
            let liveStt
        ) = frame else {
            Issue.record("Expected ready frame")
            return
        }
        #expect(model.contains("gemini-4-live"))
        #expect(liveModel == .geminiLive1)
        #expect(liveTts == .sonioxTtsRtV2)
        #expect(sttRegion == "eu")
        #expect(engine == "gemini-live-1")
        #expect(engineSubMode == "native_voice")
        #expect(direction == .auto)
        #expect(turnMode == "auto")
        #expect(tone == .polite)
        #expect(proModel == .geminiLive1)
        #expect(proTts == .sonioxTtsRtV2)
        #expect(liveStt == .sonioxSttRtV6)

        // Unknown additive values degrade to nil without dropping the frame.
        let future = try ServerLiveFrame.decode(
            from: Data(#"{"type":"ready","model":"future","liveModel":"future-model","direction":"future","tone":"future","proTts":"future","liveStt":"future"}"#.utf8)
        )
        guard case .ready(_, let futureModel, _, _, _, _, _, let futureDirection, _, let futureTone, _, let futureProTts, let futureStt) = future else {
            Issue.record("Expected future ready frame")
            return
        }
        #expect(futureModel == nil)
        #expect(futureDirection == nil)
        #expect(futureTone == nil)
        #expect(futureProTts == nil)
        #expect(futureStt == nil)

        // Existing callers constructing with only the legacy associated labels still compile.
        let constructed = ServerLiveFrame.ready(
            model: "soniox_gemini_polish",
            liveModel: .sonioxGeminiPolish,
            liveTts: .sonioxTtsRtV2,
            sttRegion: "eu"
        )
        guard case .ready(let cModel, _, _, _, _, _, _, let cDirection, _, _, _, _, _) = constructed else {
            Issue.record("Expected constructed ready frame")
            return
        }
        #expect(cModel == "soniox_gemini_polish")
        #expect(cDirection == nil)
    }

    @Test("turnComplete tolerates malformed LiveTurnTelemetry fields per field")
    func telemetryTolerantPerFieldDecoding() throws {
        let json = """
        {"type":"turnComplete","turnId":9,"sourceLang":"th","targetLang":"en","telemetry":{"turnId":9,"guardrailRejectCount":"bad","ttsFirstAudioMs":"nope","engine":"soniox_gemini_polish","queueDepth":4,"dropReason":17,"mtModel":"gemini-4-hydrogen"}}
        """
        let frame = try ServerLiveFrame.decode(from: Data(json.utf8))
        guard case .turnComplete(
            _,
            let turnId,
            let sourceLang,
            let targetLang,
            _,
            _,
            _,
            _,
            _,
            _,
            _,
            _,
            let telemetry,
            _,
            _
        ) = frame else {
            Issue.record("Expected turnComplete frame")
            return
        }
        #expect(turnId == 9)
        #expect(sourceLang == .th)
        #expect(targetLang == .en)
        let parsed = try #require(telemetry)
        #expect(parsed.turnId == 9)
        #expect(parsed.engine == "soniox_gemini_polish")
        #expect(parsed.queueDepth == 4)
        #expect(parsed.mtModel == "gemini-4-hydrogen")
        #expect(parsed.guardrailRejectCount == nil)
        #expect(parsed.ttsFirstAudioMs == nil)
        #expect(parsed.dropReason == nil)

        // A non-object telemetry value degrades to nil but keeps the frame.
        let malformedTelemetry = #"{"type":"turnComplete","turnId":10,"telemetry":"not-an-object"}"#
        let decoded = try ServerLiveFrame.decode(from: Data(malformedTelemetry.utf8))
        guard case .turnComplete(_, let malformedTurnId, _, _, _, _, _, _, _, _, _, _, let malformedParsed, _, _) = decoded else {
            Issue.record("Expected tolerant turnComplete")
            return
        }
        #expect(malformedTurnId == 10)
        #expect(malformedParsed == nil)

        let devTelemetry = try ServerLiveFrame.decode(
            from: Data(#"{"type":"devTelemetry","telemetry":{"turnId":3,"queueDepth":"bad"}}"#.utf8)
        )
        guard case .devTelemetry(let partial) = devTelemetry else {
            Issue.record("Expected devTelemetry")
            return
        }
        #expect(partial.turnId == 3)
        #expect(partial.queueDepth == nil)
    }

    @Test("WalkieServerEvent decodes payloads lazily and ignores malformed unrelated fields")
    func walkieEventLazyDecoding() throws {
        #expect(
            try WalkieServerEvent.decode(
                from: Data(#"{"type":"pong","room":"not-a-room","members":42,"message":false}"#.utf8)
            ) == .pong
        )
        #expect(
            try WalkieServerEvent.decode(
                from: Data(#"{"type":"messagesCleared","slot":123,"member":"broken"}"#.utf8)
            ) == .messagesCleared
        )
        #expect(
            try WalkieServerEvent.decode(
                from: Data(#"{"type":"error","error":"Room closed","room":{"broken":true}}"#.utf8)
            ) == .error("Room closed")
        )
        #expect(
            try WalkieServerEvent.decode(
                from: Data(#"{"type":"error","message":"Rate limited","members":[1,2]}"#.utf8)
            ) == .error("Rate limited")
        )
        let unknown = try WalkieServerEvent.decode(
            from: Data(#"{"type":"futureEvent","members":"broken"}"#.utf8)
        )
        #expect(unknown == .unknown("futureEvent"))
        let invalidSnapshot = try WalkieServerEvent.decode(
            from: Data(#"{"type":"snapshot","room":"broken","slot":"creator"}"#.utf8)
        )
        #expect(invalidSnapshot == .unknown("snapshot"))
    }

    @Test("WalkieRoomReconciler reconciles optimistic snapshots and bounds pending rows")
    func walkieReconcilerSnapshotsAndBounds() {
        let reconciler = WalkieRoomReconciler()
        _ = reconciler.receiveOptimistic(WalkieMessageRecord(id: "optimistic-1", clientCreatedAtMs: 100, text: "pending"))
        let snapshot = [
            WalkieMessageRecord(id: "server-1", clientCreatedAtMs: 50, text: "confirmed"),
        ]
        let afterSnapshot = reconciler.receiveRemoteSnapshot(snapshot)
        #expect(afterSnapshot.messages.map(\.id) == ["server-1"])
        #expect(reconciler.optimisticCount == 0)

        _ = reconciler.receiveOptimistic(WalkieMessageRecord(id: "optimistic-2", clientCreatedAtMs: 200, text: "pending"))
        let reconnect = reconciler.reconnect(
            snapshot: [WalkieMessageRecord(id: "server-2", clientCreatedAtMs: 150, text: "snap")],
            slotParams: WalkieSlotParams(
                myUid: "u1",
                myDeviceId: "dev_aaaaaaaaaa",
                creatorUid: "u1",
                partnerUid: "u2"
            )
        )
        #expect(reconnect.messages.map(\.id) == ["server-2"])
        #expect(reconciler.optimisticCount == 0)

        for index in 0..<50 {
            _ = reconciler.receiveOptimistic(
                WalkieMessageRecord(id: "m\(index)", clientCreatedAtMs: Double(index), text: "t")
            )
        }
        #expect(reconciler.optimisticCount == WalkieRoomReconciler.maxOptimisticCount)
        let ids = Set(reconciler.messages.map(\.id))
        #expect(ids.contains("m49"))
        #expect(!ids.contains("m0"))
    }

    @Test("makeClientMessageId enforces ASCII id charset and clamps unsafe timestamps")
    func clientMessageIdASCIIAndInt64Safety() {
        let huge = WalkieLogic.makeClientMessageId(
            nowMs: 1e300,
            nonce: "ÄÖ-üß_ไทย-ABC123"
        )
        let hugeIsASCII = huge.unicodeScalars.allSatisfy { $0.isASCII }
        #expect(huge == "msg_c_9223372036854775807_abc123")
        #expect(hugeIsASCII)
        #expect(huge.range(of: "^[a-zA-Z0-9_-]{1,128}$", options: .regularExpression) != nil)

        for unsafe in [Double.infinity, Double.nan, -10, 0, -1e300] {
            let id = WalkieLogic.makeClientMessageId(nowMs: unsafe, nonce: "abc")
            #expect(id == "msg_c_0_abc")
            #expect(id.range(of: "^[a-zA-Z0-9_-]{1,128}$", options: .regularExpression) != nil)
        }
        let unicodeOnly = WalkieLogic.makeClientMessageId(nowMs: 1234, nonce: "ไทย-😀-äö")
        let unicodeOnlyIsASCII = unicodeOnly.unicodeScalars.allSatisfy { $0.isASCII }
        #expect(unicodeOnly == "msg_c_1234_0000000000000000")
        #expect(unicodeOnlyIsASCII)
    }

    @Test("TurnSignatureRegistry clamps negative and zero maxEntries into safe no-ops")
    func signatureRegistryNegativeCap() {
        var negative = TurnSignatureRegistry(maxEntries: -5)
        #expect(negative.maxEntries == 0)
        let firstRegister = negative.register(key: "a", signature: "1")
        #expect(!firstRegister)
        negative.reset()
        let afterResetRegister = negative.register(key: "a", signature: "1")
        #expect(!afterResetRegister)

        var zero = TurnSignatureRegistry(maxEntries: 0)
        #expect(zero.maxEntries == 0)
        let zeroRegister = zero.register(key: "k", signature: "v")
        #expect(!zeroRegister)
    }
}
