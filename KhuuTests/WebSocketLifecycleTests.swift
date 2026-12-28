import KhuuCore
import Foundation
import XCTest
import os
@testable import Khuu

private final class RecordingLiveWebSocketProvider: LiveWebSocketProviding, @unchecked Sendable {
    private struct State {
        var onFrame: (@Sendable (ServerLiveFrame) -> Void)?
        var onRttMeasured: (@Sendable (Double) -> Void)?
        var onDisconnected: (@Sendable (String?) -> Void)?
        var onReconnecting: (@Sendable (Int) -> Void)?
        var onRecoveryStateChange: (@Sendable (WebSocketRecoverySnapshot) -> Void)?
        var optionsProvider: (@Sendable () -> LiveSessionStartOptions?)?
        var sentFrames: [ClientLiveFrame] = []
    }

    private let lock = OSAllocatedUnfairLock(uncheckedState: State())

    var onFrame: (@Sendable (ServerLiveFrame) -> Void)? {
        get { lock.withLockUnchecked { $0.onFrame } }
        set { lock.withLockUnchecked { $0.onFrame = newValue } }
    }
    var onRttMeasured: (@Sendable (Double) -> Void)? {
        get { lock.withLockUnchecked { $0.onRttMeasured } }
        set { lock.withLockUnchecked { $0.onRttMeasured = newValue } }
    }
    var onDisconnected: (@Sendable (String?) -> Void)? {
        get { lock.withLockUnchecked { $0.onDisconnected } }
        set { lock.withLockUnchecked { $0.onDisconnected = newValue } }
    }
    var onReconnecting: (@Sendable (Int) -> Void)? {
        get { lock.withLockUnchecked { $0.onReconnecting } }
        set { lock.withLockUnchecked { $0.onReconnecting = newValue } }
    }
    var onRecoveryStateChange: (@Sendable (WebSocketRecoverySnapshot) -> Void)? {
        get { lock.withLockUnchecked { $0.onRecoveryStateChange } }
        set { lock.withLockUnchecked { $0.onRecoveryStateChange = newValue } }
    }
    var optionsProvider: (@Sendable () -> LiveSessionStartOptions?)? {
        get { lock.withLockUnchecked { $0.optionsProvider } }
        set { lock.withLockUnchecked { $0.optionsProvider = newValue } }
    }
    var sentFrames: [ClientLiveFrame] { lock.withLockUnchecked { $0.sentFrames } }

    func connect(options: LiveSessionStartOptions) {}
    func disconnect() {}
    func updateOptions(_ options: LiveSessionStartOptions) {}
    func reconnectNowIfWaiting() {}
    func forceReconnect() {}
    func send(_ frame: ClientLiveFrame) {
        lock.withLockUnchecked { $0.sentFrames.append(frame) }
    }
    func currentRecoverySnapshot() -> WebSocketRecoverySnapshot {
        WebSocketRecoverySnapshot(phase: .connected)
    }
    func outboundBufferHealth() -> OutboundBufferHealth { .empty }
}

final class WebSocketLifecycleTests: XCTestCase {
    private func makeLiveOptions(
        gathering: Bool = false,
        gatheringAutoClone: Bool = true,
        voiceAutoMatch: Bool = true,
        turnMode: String = "auto",
        binaryAudioEnabled: Bool = true,
        enVoiceId: String? = nil,
        thVoiceId: String? = nil
    ) -> LiveSessionStartOptions {
        LiveSessionStartOptions(
            direction: .auto,
            partnerLang: .et,
            turnMode: turnMode,
            liveModel: .gemini4Helium,
            liveTts: .gemini38Tts,
            tone: .couple,
            enSpeakerGender: .male,
            thSpeakerGender: .female,
            enSpeakerName: "Sten",
            thSpeakerName: "May",
            speakerMemory: SpeakerMemory(),
            recentContext: [],
            scenePreset: .travel,
            sessionGlossary: "",
            pausePacing: .normal,
            inputSampleRate: 16_000,
            ambientNoisy: true,
            gatheringMode: gathering,
            gatheringAutoClone: gatheringAutoClone,
            textOnly: false,
            binaryAudioEnabled: binaryAudioEnabled,
            enVoiceId: enVoiceId,
            thVoiceId: thVoiceId,
            voiceAutoMatch: voiceAutoMatch
        )
    }

    private func makeInvalidBaseURLKeychain(
        servicePrefix: String
    ) -> (keychain: KeychainStore, cleanup: () -> Void) {
        let service = "ee.personal.khuu.tests.\(servicePrefix).\(UUID().uuidString)"
        let keychain = KeychainStore.inMemory(service: service)
        try? keychain.saveString("ftp://invalid-scheme.example", for: .serverBaseURL)
        return (
            keychain: keychain,
            cleanup: { keychain.delete(for: .serverBaseURL) }
        )
    }

    func testFaceToFaceAutoLiveAppendsSavedVoiceIdsOnlyWhenTrimmedNonEmpty() throws {
        func queryValues(_ options: LiveSessionStartOptions) throws -> [String: String] {
            let url = try XCTUnwrap(
                LiveWebSocketClient.buildWebSocketURL(
                    baseURLString: "https://khuu.sml.ee",
                    options: options
                )
            )
            let components = try XCTUnwrap(URLComponents(url: url, resolvingAgainstBaseURL: false))
            var result: [String: String] = [:]
            for item in components.queryItems ?? [] {
                result[item.name] = item.value ?? ""
            }
            return result
        }

        let faceToFace = try queryValues(
            makeLiveOptions(
                gathering: false,
                turnMode: "auto",
                enVoiceId: "  v_en_123  ",
                thVoiceId: "v_th_456"
            )
        )
        XCTAssertEqual(faceToFace["enVoiceId"], "v_en_123")
        XCTAssertEqual(faceToFace["thVoiceId"], "v_th_456")

        let blankValues = try queryValues(
            makeLiveOptions(
                gathering: false,
                turnMode: "auto",
                enVoiceId: "   ",
                thVoiceId: ""
            )
        )
        XCTAssertNil(blankValues["enVoiceId"])
        XCTAssertNil(blankValues["thVoiceId"])

        let gathering = try queryValues(
            makeLiveOptions(
                gathering: true,
                turnMode: "auto",
                enVoiceId: "v_en_123",
                thVoiceId: "v_th_456"
            )
        )
        XCTAssertNil(gathering["enVoiceId"])
        XCTAssertNil(gathering["thVoiceId"])

        let manual = try queryValues(
            makeLiveOptions(
                gathering: false,
                turnMode: "manual",
                enVoiceId: "v_en_123",
                thVoiceId: "v_th_456"
            )
        )
        XCTAssertNil(manual["enVoiceId"])
        XCTAssertNil(manual["thVoiceId"])
    }

    func testLiveAndWalkieWebSocketURLBuildersPreserveSubpathsAndHandleUpperCaseSchemes() throws {
        let liveURL = try XCTUnwrap(
            LiveWebSocketClient.buildWebSocketURL(
                baseURLString: "HTTPS://khuu.sml.ee/reverse-proxy/",
                options: makeLiveOptions(gathering: true)
            )
        )
        XCTAssertEqual(liveURL.scheme, "wss")
        XCTAssertEqual(liveURL.host, "khuu.sml.ee")
        XCTAssertEqual(liveURL.path, "/reverse-proxy/ws/live-translate")
        let query = liveURL.query ?? ""
        XCTAssertTrue(query.contains("partnerLang=et"))
        XCTAssertTrue(query.contains("liveModel=gemini-4-helium"))
        XCTAssertTrue(query.contains("liveTts=gemini-3.8-tts"))
        XCTAssertTrue(query.contains("liveStt=soniox-stt-rt-v6"))
        XCTAssertTrue(query.contains("ambientNoisy=1"))
        XCTAssertTrue(query.contains("gathering=1"))
        XCTAssertTrue(query.contains("awaitInit=1"))
        XCTAssertTrue(query.contains("binaryAudio=1"))

        let httpLiveURL = try XCTUnwrap(
            LiveWebSocketClient.buildWebSocketURL(
                baseURLString: "HTTP://127.0.0.1:8787/",
                options: makeLiveOptions(gathering: false)
            )
        )
        XCTAssertEqual(httpLiveURL.scheme, "ws")
        XCTAssertEqual(httpLiveURL.port, 8787)
        XCTAssertEqual(httpLiveURL.path, "/ws/live-translate")

        let walkieURL = try XCTUnwrap(
            WalkieWebSocketClient.buildWebSocketURL(
                baseURLString: "https://khuu.sml.ee/khuu/",
                roomCode: "kh7m4p"
            )
        )
        XCTAssertEqual(walkieURL.scheme, "wss")
        XCTAssertEqual(walkieURL.path, "/khuu/ws/walkie")
        XCTAssertEqual(walkieURL.query, "room=KH7M4P")

        XCTAssertNil(WalkieWebSocketClient.buildWebSocketURL(baseURLString: "ftp://bad.host", roomCode: "KH7M4P"))
        XCTAssertNil(WalkieWebSocketClient.buildWebSocketURL(baseURLString: "https://khuu.sml.ee", roomCode: "   "))
    }

    func testReconnectBackoffDelayIsBoundedAndRespectsJitter() {
        XCTAssertEqual(LiveWebSocketClient.reconnectBackoffSeconds(attempt: 1, jitterFactor: 1.0), 1.6, accuracy: 0.001)
        XCTAssertEqual(LiveWebSocketClient.reconnectBackoffSeconds(attempt: 10, jitterFactor: 1.0), 12.0, accuracy: 0.001)
        XCTAssertEqual(WalkieWebSocketClient.reconnectBackoffSeconds(attempt: 10, jitterFactor: 1.0), 15.0, accuracy: 0.001)
        let jittered = LiveWebSocketClient.reconnectBackoffSeconds(attempt: 2)
        XCTAssertGreaterThanOrEqual(jittered, 2.56 * 0.79)
        XCTAssertLessThanOrEqual(jittered, 2.56 * 1.21)
    }

    func testWalkieWebSocketInvalidURLEmitsConnectingThenDisconnectedAndError() {
        let invalidKeychain = makeInvalidBaseURLKeychain(servicePrefix: "ws")
        defer { invalidKeychain.cleanup() }
        let keychain = invalidKeychain.keychain

        let client = WalkieWebSocketClient(keychain: keychain)
        let states = OSAllocatedUnfairLock<[WalkieWSConnectionState]>(initialState: [])
        let events = OSAllocatedUnfairLock<[WalkieServerEvent]>(initialState: [])

        client.onStateChange = { st in states.withLock { $0.append(st) } }
        client.onEvent = { ev in events.withLock { $0.append(ev) } }

        client.connect(roomCode: "KH7M4P", memberToken: "tok")

        XCTAssertEqual(states.withLock { $0 }, [.connecting, .disconnected])
        let receivedEvents = events.withLock { $0 }
        XCTAssertEqual(receivedEvents.count, 1)
        if case .error(let msg)? = receivedEvents.first {
            XCTAssertTrue(msg.lowercased().contains("url"))
        } else {
            XCTFail("Expected .error event on invalid WS URL")
        }
    }

    func testLiveWebSocketInvalidURLEmitsDisconnectedReason() {
        let invalidKeychain = makeInvalidBaseURLKeychain(servicePrefix: "livews")
        defer { invalidKeychain.cleanup() }
        let keychain = invalidKeychain.keychain

        let client = LiveWebSocketClient(keychain: keychain)
        let reasonBox = OSAllocatedUnfairLock<String?>(initialState: nil)
        client.onDisconnected = { reason in reasonBox.withLock { $0 = reason } }

        client.connect(options: makeLiveOptions())
        XCTAssertEqual(reasonBox.withLock { $0 }, "Invalid server URL.")
    }

    func testWalkieWebSocketRetryExhaustionDoesNotMarkExplicitlyClosed() {
        let beforeLimit = WalkieWebSocketClient.autoReconnectPolicy(attempt: 7, maxAttempts: 8)
        XCTAssertTrue(beforeLimit.shouldRetry)
        XCTAssertFalse(beforeLimit.exhausted)
        XCTAssertFalse(beforeLimit.closesPermanently)

        let atLimit = WalkieWebSocketClient.autoReconnectPolicy(attempt: 8, maxAttempts: 8)
        XCTAssertFalse(atLimit.shouldRetry)
        XCTAssertTrue(atLimit.exhausted)
        XCTAssertFalse(atLimit.closesPermanently)
    }

    func testWebSocketURLBuilderNormalizesBareHostAndStripsCredentials() throws {
        let liveURL = try XCTUnwrap(
            LiveWebSocketClient.buildWebSocketURL(
                baseURLString: "khuu.sml.ee/proxy/",
                options: makeLiveOptions()
            )
        )
        XCTAssertEqual(liveURL.scheme, "wss")
        XCTAssertEqual(liveURL.host, "khuu.sml.ee")
        XCTAssertEqual(liveURL.path, "/proxy/ws/live-translate")

        let credsURL = try XCTUnwrap(
            WalkieWebSocketClient.buildWebSocketURL(
                baseURLString: "https://user:pass@khuu.sml.ee/",
                roomCode: "kh7m4p"
            )
        )
        XCTAssertNil(credsURL.user)
        XCTAssertNil(credsURL.password)
        XCTAssertEqual(credsURL.host, "khuu.sml.ee")
    }

    func testLiveWebSocketURLSerializesGeminiSttOnlyForSttSelectableModels() throws {
        var options = makeLiveOptions()
        options = LiveSessionStartOptions(
            direction: options.direction,
            partnerLang: options.partnerLang,
            turnMode: options.turnMode,
            liveModel: .geminiLive1,
            liveTts: options.liveTts,
            liveStt: .geminiTranscribeLive1,
            tone: options.tone,
            enSpeakerGender: options.enSpeakerGender,
            thSpeakerGender: options.thSpeakerGender,
            enSpeakerName: options.enSpeakerName,
            thSpeakerName: options.thSpeakerName,
            speakerMemory: options.speakerMemory,
            recentContext: options.recentContext,
            scenePreset: options.scenePreset,
            sessionGlossary: options.sessionGlossary,
            pausePacing: options.pausePacing,
            inputSampleRate: options.inputSampleRate,
            ambientNoisy: options.ambientNoisy,
            gatheringMode: options.gatheringMode,
            gatheringAutoClone: options.gatheringAutoClone,
            textOnly: options.textOnly,
            voiceAutoMatch: options.voiceAutoMatch
        )
        let live1URL = try XCTUnwrap(
            LiveWebSocketClient.buildWebSocketURL(baseURLString: "https://khuu.test", options: options)
        )
        XCTAssertTrue((live1URL.query ?? "").contains("liveStt=gemini-transcribe-live-1"))
        XCTAssertFalse((live1URL.query ?? "").contains("liveTts="))

        let coupled = LiveSessionStartOptions(
            direction: .auto,
            partnerLang: .en,
            turnMode: "auto",
            liveModel: .sonioxGeminiPolish,
            liveTts: .sonioxTtsRtV2,
            liveStt: .geminiTranscribeLive1,
            tone: .couple,
            enSpeakerGender: .male,
            thSpeakerGender: .female,
            enSpeakerName: "Sten",
            thSpeakerName: "May",
            speakerMemory: SpeakerMemory(),
            recentContext: [],
            scenePreset: .everyday,
            sessionGlossary: "",
            pausePacing: .normal
        )
        let coupledURL = try XCTUnwrap(
            LiveWebSocketClient.buildWebSocketURL(baseURLString: "https://khuu.test", options: coupled)
        )
        XCTAssertFalse((coupledURL.query ?? "").contains("liveStt="))
    }

    // MARK: - W2 connection-loss & session recovery hardening

    func testReconnectPolicyFlappingCooldownAndTerminalDegradedOfflineTransitions() {
        // Rapid interface flapping inside the network transition cooldown is coalesced,
        // while a later change (or config/sample-rate bypass) is allowed.
        XCTAssertFalse(
            WebSocketReconnectPolicy.shouldAllowForceReconnect(
                lastForceReconnectUptime: 10,
                nowUptime: 10 + WebSocketReconnectPolicy.networkTransitionCooldownSeconds - 0.01,
                cooldownSeconds: WebSocketReconnectPolicy.networkTransitionCooldownSeconds
            )
        )
        XCTAssertTrue(
            WebSocketReconnectPolicy.shouldAllowForceReconnect(
                lastForceReconnectUptime: 10,
                nowUptime: 10 + WebSocketReconnectPolicy.networkTransitionCooldownSeconds,
                cooldownSeconds: WebSocketReconnectPolicy.networkTransitionCooldownSeconds
            )
        )
        XCTAssertTrue(
            WebSocketReconnectPolicy.shouldAllowForceReconnect(
                lastForceReconnectUptime: 0,
                nowUptime: 0
            )
        )
        XCTAssertFalse(
            WebSocketReconnectPolicy.shouldAllowForceReconnect(
                lastForceReconnectUptime: 100,
                nowUptime: 100.1
            )
        )
        XCTAssertTrue(
            WebSocketReconnectPolicy.shouldAllowForceReconnect(
                lastForceReconnectUptime: 100,
                nowUptime: 100 + WebSocketReconnectPolicy.forceReconnectCooldownSeconds
            )
        )

        // Flapping connections that never stay up for the stability window increment the
        // attempt budget on every drop and never reset it from a premature ready/snapshot.
        var attempt = 0
        for expectedAttempt in 1...5 {
            let decision = WebSocketReconnectPolicy.reconnectDecision(
                attempt: attempt,
                maxAttempts: 5,
                connectedAtUptime: 1_000,
                failedAtUptime: 1_000 + WebSocketReconnectPolicy.stableConnectionResetSeconds - 0.25,
                hasConnectivity: true
            )
            XCTAssertTrue(decision.shouldRetry, "attempt \(expectedAttempt) must still retry")
            XCTAssertEqual(decision.nextAttempt, expectedAttempt)
            XCTAssertEqual(decision.phase, .reconnecting)
            XCTAssertFalse(decision.isTerminal)
            XCTAssertFalse(decision.shouldClearTransientState)
            attempt = decision.nextAttempt
        }

        let exhaustedOnline = WebSocketReconnectPolicy.reconnectDecision(
            attempt: attempt,
            maxAttempts: 5,
            connectedAtUptime: 0,
            failedAtUptime: 1_100,
            hasConnectivity: true,
            reason: "Server unreachable"
        )
        XCTAssertFalse(exhaustedOnline.shouldRetry)
        XCTAssertEqual(exhaustedOnline.phase, .degraded)
        XCTAssertTrue(exhaustedOnline.isTerminal)
        XCTAssertTrue(exhaustedOnline.shouldClearTransientState)
        XCTAssertEqual(exhaustedOnline.message, "Server unreachable")

        let exhaustedOffline = WebSocketReconnectPolicy.reconnectDecision(
            attempt: attempt,
            maxAttempts: 5,
            connectedAtUptime: 0,
            failedAtUptime: 1_100,
            hasConnectivity: false
        )
        XCTAssertFalse(exhaustedOffline.shouldRetry)
        XCTAssertEqual(exhaustedOffline.phase, .offline)
        XCTAssertTrue(exhaustedOffline.isTerminal)
        XCTAssertTrue(exhaustedOffline.shouldClearTransientState)
        XCTAssertEqual(exhaustedOffline.message, "You're offline. Waiting for network.")

        // A connection that stayed healthy past the stability window earns a fresh budget.
        let stableReset = WebSocketReconnectPolicy.reconnectDecision(
            attempt: 5,
            maxAttempts: 5,
            connectedAtUptime: 2_000,
            failedAtUptime: 2_000 + WebSocketReconnectPolicy.stableConnectionResetSeconds,
            hasConnectivity: true
        )
        XCTAssertTrue(stableReset.shouldRetry)
        XCTAssertEqual(stableReset.nextAttempt, 1)
        XCTAssertEqual(stableReset.phase, .reconnecting)

        // Invalid clocks must not fabricate stable windows or terminal states.
        let invalidClock = WebSocketReconnectPolicy.reconnectDecision(
            attempt: 0,
            maxAttempts: 5,
            connectedAtUptime: .nan,
            failedAtUptime: .infinity,
            hasConnectivity: false
        )
        XCTAssertTrue(invalidClock.shouldRetry)
    }

    func testConnectAndHandshakeTimeoutsAreBoundedWithInvalidClockGuards() {
        let started = 1_000.0
        let handshake = WebSocketReconnectPolicy.handshakeTimeoutSeconds
        XCTAssertFalse(
            WebSocketReconnectPolicy.handshakeTimedOut(
                startedAtUptime: started,
                nowUptime: started + handshake - 0.01
            )
        )
        XCTAssertTrue(
            WebSocketReconnectPolicy.handshakeTimedOut(
                startedAtUptime: started,
                nowUptime: started + handshake
            )
        )
        let connect = WebSocketReconnectPolicy.connectTimeoutSeconds
        XCTAssertFalse(
            WebSocketReconnectPolicy.connectTimedOut(
                startedAtUptime: started,
                nowUptime: started + connect - 0.01
            )
        )
        XCTAssertTrue(
            WebSocketReconnectPolicy.connectTimedOut(
                startedAtUptime: started,
                nowUptime: started + connect
            )
        )
        XCTAssertFalse(
            WebSocketReconnectPolicy.hasTimedOut(
                startedAtUptime: 0,
                nowUptime: 1_000_000,
                timeoutSeconds: 1
            )
        )
        XCTAssertFalse(
            WebSocketReconnectPolicy.hasTimedOut(
                startedAtUptime: started,
                nowUptime: .nan,
                timeoutSeconds: 1
            )
        )
        XCTAssertFalse(
            WebSocketReconnectPolicy.hasTimedOut(
                startedAtUptime: started,
                nowUptime: started + 10,
                timeoutSeconds: -.infinity
            )
        )
        XCTAssertTrue(
            WebSocketReconnectPolicy.hasTimedOut(
                startedAtUptime: started,
                nowUptime: started + 10,
                timeoutSeconds: 0
            )
        )
    }

    func testOfflineErrorClassificationSeparatesDegradedFromOffline() {
        XCTAssertTrue(
            WebSocketReconnectPolicy.isOfflineError(URLError(.notConnectedToInternet))
        )
        XCTAssertTrue(
            WebSocketReconnectPolicy.isOfflineError(URLError(.networkConnectionLost))
        )
        XCTAssertFalse(
            WebSocketReconnectPolicy.isOfflineError(URLError(.timedOut))
        )
        XCTAssertFalse(
            WebSocketReconnectPolicy.isOfflineError(
                NSError(domain: "ee.personal.khuu.tests", code: 1)
            )
        )
        let offlineCode = URLError.Code.notConnectedToInternet.rawValue
        XCTAssertTrue(WebSocketReconnectPolicy.isOfflineURLErrorCode(offlineCode))
        XCTAssertFalse(
            WebSocketReconnectPolicy.isOfflineURLErrorCode(URLError.Code.timedOut.rawValue)
        )
    }

    func testMalformedFramesAreRejectedByClientDecodeSeams() {
        XCTAssertNil(
            LiveWebSocketClient.decodeServerFrame(from: Data("not-json".utf8))
        )
        XCTAssertNil(
            LiveWebSocketClient.decodeServerFrame(
                from: Data(#"{"type":"ready","model":42}"#.utf8)
            )
        )
        XCTAssertEqual(
            LiveWebSocketClient.decodeServerFrame(from: Data(#"{"type":"pong"}"#.utf8)),
            ServerLiveFrame.pong
        )

        XCTAssertNil(
            WalkieWebSocketClient.decodeServerEvent(from: Data("not-json".utf8))
        )
        XCTAssertNil(
            WalkieWebSocketClient.decodeServerEvent(
                from: Data(#"{"type":42}"#.utf8)
            )
        )
        XCTAssertEqual(
            WalkieWebSocketClient.decodeServerEvent(from: Data(#"{"type":"pong"}"#.utf8)),
            WalkieServerEvent.pong
        )
    }

    func testLiveWebSocketURLIncludesStableLowercaseClientInstanceId() throws {
        func queryItems(_ options: LiveSessionStartOptions) throws -> [String: String] {
            let url = try XCTUnwrap(
                LiveWebSocketClient.buildWebSocketURL(
                    baseURLString: "https://khuu.test",
                    options: options
                )
            )
            let components = try XCTUnwrap(URLComponents(url: url, resolvingAgainstBaseURL: false))
            var result: [String: String] = [:]
            for item in components.queryItems ?? [] {
                result[item.name] = item.value ?? ""
            }
            return result
        }

        let first = try queryItems(makeLiveOptions())
        let second = try queryItems(makeLiveOptions(binaryAudioEnabled: false))
        let clientInstanceId = try XCTUnwrap(first["clientInstanceId"])
        XCTAssertNotNil(UUID(uuidString: clientInstanceId))
        XCTAssertEqual(clientInstanceId.count, 36)
        XCTAssertEqual(clientInstanceId, clientInstanceId.lowercased())
        XCTAssertEqual(clientInstanceId, second["clientInstanceId"])
    }

    func testLiveWebSocketClientSocketAttemptIDIncrementsForNewConnections() {
        let invalidKeychain = makeInvalidBaseURLKeychain(servicePrefix: "livews.attempt")
        defer { invalidKeychain.cleanup() }
        let client = LiveWebSocketClient(keychain: invalidKeychain.keychain)
        XCTAssertEqual(client.currentSocketAttemptID, 0)
        client.connect(options: makeLiveOptions())
        XCTAssertEqual(client.currentSocketAttemptID, 1)
        client.connect(options: makeLiveOptions())
        XCTAssertEqual(client.currentSocketAttemptID, 2)
        XCTAssertEqual(RecordingLiveWebSocketProvider().currentSocketAttemptID, 0)
        client.disconnect()
    }

    func testLiveWebSocketURLBinaryAudioQueryReflectsOption() throws {
        let enabledOptions = makeLiveOptions()
        XCTAssertTrue(enabledOptions.binaryAudioEnabled)
        let enabledURL = try XCTUnwrap(
            LiveWebSocketClient.buildWebSocketURL(
                baseURLString: "https://khuu.test",
                options: enabledOptions
            )
        )
        XCTAssertTrue((enabledURL.query ?? "").contains("binaryAudio=1"))

        let disabledOptions = makeLiveOptions(binaryAudioEnabled: false)
        XCTAssertFalse(disabledOptions.binaryAudioEnabled)
        let disabledURL = try XCTUnwrap(
            LiveWebSocketClient.buildWebSocketURL(
                baseURLString: "https://khuu.test",
                options: disabledOptions
            )
        )
        let disabledQuery = disabledURL.query ?? ""
        XCTAssertFalse(disabledQuery.contains("binaryAudio="))
        XCTAssertTrue(disabledQuery.contains("awaitInit=1"))
    }

    func testReadyBinaryAudioNegotiationParsesRawReadyJSON() {
        let negotiated = """
        {"type":"ready","model":"soniox","direction":"auto","binaryAudio":true,"binaryAudioCapability":{"protocol":"kpa1","version":1,"negotiated":true,"sampleRate":16000,"frameHeaderBytes":20,"maxFrameBytes":262164,"maxPayloadBytes":262144}}
        """
        XCTAssertTrue(
            LiveWebSocketClient.readyNegotiatesBinaryAudio(from: Data(negotiated.utf8))
        )

        let declined = #"{"type":"ready","model":"soniox","binaryAudio":false,"binaryAudioCapability":{"negotiated":false}}"#
        XCTAssertFalse(
            LiveWebSocketClient.readyNegotiatesBinaryAudio(from: Data(declined.utf8))
        )

        let binaryTrueCapabilityFalse = #"{"type":"ready","binaryAudio":true,"binaryAudioCapability":{"negotiated":false}}"#
        XCTAssertFalse(
            LiveWebSocketClient.readyNegotiatesBinaryAudio(
                from: Data(binaryTrueCapabilityFalse.utf8)
            )
        )

        let binaryFalseCapabilityTrue = #"{"type":"ready","binaryAudio":false,"binaryAudioCapability":{"negotiated":true}}"#
        XCTAssertFalse(
            LiveWebSocketClient.readyNegotiatesBinaryAudio(
                from: Data(binaryFalseCapabilityTrue.utf8)
            )
        )

        let absent = #"{"type":"ready","model":"soniox"}"#
        XCTAssertFalse(
            LiveWebSocketClient.readyNegotiatesBinaryAudio(from: Data(absent.utf8))
        )

        XCTAssertFalse(
            LiveWebSocketClient.readyNegotiatesBinaryAudio(
                from: Data(#"{"type":"ready","binaryAudio":"yes","binaryAudioCapability":{"negotiated":true}}"#.utf8)
            )
        )
        XCTAssertFalse(
            LiveWebSocketClient.readyNegotiatesBinaryAudio(from: Data("not-json".utf8))
        )
    }

    func testOutboundBinaryAudioFrameRoundTripsWithJSONFallback() throws {
        let pcm = Data((0..<640).map { UInt8(truncatingIfNeeded: $0 * 13) })
        let base64 = pcm.base64EncodedString()
        let binaryFrame = try LiveBinaryAudioFrame.fromBase64PCM(
            base64,
            sampleRate: 8_000,
            sequence: 17
        )
        let encoded = binaryFrame.encode()
        let decoded = try LiveBinaryAudioFrame.decode(encoded)
        XCTAssertEqual(decoded, binaryFrame)
        XCTAssertEqual(decoded.sampleRate, 8_000)
        XCTAssertEqual(decoded.sequence, 17)
        XCTAssertEqual(decoded.pcm16LE, pcm)
        XCTAssertEqual(
            try decoded.clientLiveFrame.encodeJSON(),
            try ClientLiveFrame.audio(base64Pcm: base64).encodeJSON()
        )
        XCTAssertEqual(
            try decoded.encodeClientJSON(),
            try ClientLiveFrame.audio(base64Pcm: base64).encodeJSON()
        )

        let buffered = BufferedOutboundFrame(
            payload: try ClientLiveFrame.audio(base64Pcm: base64).encodeJSON(),
            isAudio: true,
            byteCount: encoded.count,
            durationMs: BoundedOutboundRingBuffer.estimatedPcmDurationMs(
                base64: base64,
                sampleRate: 8_000
            ),
            sequence: 1,
            binaryPayload: encoded
        )
        XCTAssertEqual(buffered.binaryPayload, encoded)
        // Flat (non-framed) KPA1 payload is exactly header + PCM bytes.
        XCTAssertEqual(encoded.count, LiveBinaryAudioFrame.headerByteCount + pcm.count)
        XCTAssertLessThan(encoded.count, buffered.payload.utf8.count)
    }

    func testClientsEmitDegradedAndIdleRecoverySnapshotsWithoutRealSockets() {
        let liveInvalidKeychain = makeInvalidBaseURLKeychain(servicePrefix: "livews.recovery")
        defer { liveInvalidKeychain.cleanup() }
        let liveKeychain = liveInvalidKeychain.keychain

        let live = LiveWebSocketClient(keychain: liveKeychain)
        let liveSnapshots = OSAllocatedUnfairLock<[WebSocketRecoverySnapshot]>(initialState: [])
        live.onRecoveryStateChange = { snapshot in
            liveSnapshots.withLock { $0.append(snapshot) }
        }
        live.connect(options: makeLiveOptions())

        let liveAfterConnect = liveSnapshots.withLock { $0 }
        XCTAssertEqual(
            liveAfterConnect.map(\.phase),
            [WebSocketRecoveryPhase.connecting, .degraded]
        )
        XCTAssertTrue(liveAfterConnect.last?.isTerminal == true)
        XCTAssertTrue(liveAfterConnect.last?.shouldClearTransientState == true)
        let currentLive = live.currentRecoverySnapshot()
        XCTAssertEqual(currentLive.phase, .degraded)
        XCTAssertTrue(currentLive.isTerminal)
        XCTAssertTrue(currentLive.shouldClearTransientState)
        XCTAssertEqual(currentLive.message, "Invalid server URL.")

        live.disconnect()
        XCTAssertEqual(
            liveSnapshots.withLock { $0.last?.phase },
            WebSocketRecoveryPhase.idle
        )
        XCTAssertTrue(liveSnapshots.withLock { $0.last?.shouldClearTransientState == true })
        let liveBufferHealth = live.outboundBufferHealth()
        XCTAssertEqual(liveBufferHealth.bufferedFrames, 0)
        XCTAssertEqual(liveBufferHealth.droppedFrames, 0)
        XCTAssertGreaterThan(liveBufferHealth.maxFrames, 0)
        XCTAssertGreaterThan(liveBufferHealth.maxBytes, 0)

        let walkieInvalidKeychain = makeInvalidBaseURLKeychain(servicePrefix: "ws.recovery")
        defer { walkieInvalidKeychain.cleanup() }
        let walkieKeychain = walkieInvalidKeychain.keychain

        let walkie = WalkieWebSocketClient(keychain: walkieKeychain)
        let walkieStates = OSAllocatedUnfairLock<[WalkieWSConnectionState]>(initialState: [])
        let walkieSnapshots = OSAllocatedUnfairLock<[WebSocketRecoverySnapshot]>(initialState: [])
        walkie.onStateChange = { state in
            walkieStates.withLock { $0.append(state) }
        }
        walkie.onRecoveryStateChange = { snapshot in
            walkieSnapshots.withLock { $0.append(snapshot) }
        }
        walkie.connect(roomCode: "KH7M4P", memberToken: "tok")

        XCTAssertEqual(walkieStates.withLock { $0 }, [.connecting, .disconnected])
        XCTAssertEqual(
            walkieSnapshots.withLock { $0.map(\.phase) },
            [WebSocketRecoveryPhase.connecting, .degraded]
        )
        let currentWalkie = walkie.currentRecoverySnapshot()
        XCTAssertEqual(currentWalkie.phase, .degraded)
        XCTAssertTrue(currentWalkie.isTerminal)
        XCTAssertTrue(currentWalkie.shouldClearTransientState)
        XCTAssertTrue(WalkieWSConnectionState.disconnected.isTerminal)
        XCTAssertTrue(WalkieWSConnectionState.reconnecting.isRecovering)

        walkie.disconnect()
        XCTAssertEqual(
            walkieSnapshots.withLock { $0.last?.phase },
            WebSocketRecoveryPhase.idle
        )
        XCTAssertTrue(walkieSnapshots.withLock { $0.last?.shouldClearTransientState == true })
    }

    // MARK: - Sprint 3 Issue 1: KPA1 outbound hot path helpers

    func testLiveWebSocketBinaryAudioHotPathPatchesSequenceAndFallbackJSON() throws {
        let pcm = Data((0..<640).map { UInt8(truncatingIfNeeded: $0 * 17) })
        let template = try XCTUnwrap(
            LiveWebSocketClient.binaryAudioTemplate(pcm16LE: pcm, sampleRate: 16_000)
        )
        XCTAssertEqual(template.count, LiveBinaryAudioFrame.headerByteCount + pcm.count)
        XCTAssertEqual(Array(template[12..<16]), [0, 0, 0, 0])

        let patched = LiveWebSocketClient.patchBinaryAudioSequence(template, sequence: 0x0102_0304)
        XCTAssertEqual(Array(patched[12..<16]), [0x04, 0x03, 0x02, 0x01])
        XCTAssertEqual(Array(patched[0..<12]), Array(template[0..<12]))
        XCTAssertEqual(Array(patched[16..<20]), Array(template[16..<20]))
        XCTAssertEqual(patched.count, template.count)

        let decoded = try LiveBinaryAudioFrame.decode(patched)
        XCTAssertEqual(decoded.sequence, 0x0102_0304)
        XCTAssertEqual(decoded.sampleRate, 16_000)
        XCTAssertEqual(decoded.pcm16LE, pcm)

        // Raw PCM16 framing matches the base64 JSON-derived KPA1 frame byte-for-byte.
        let fromBase64 = try LiveBinaryAudioFrame.fromBase64PCM(
            pcm.base64EncodedString(),
            sampleRate: 16_000,
            sequence: 0x0102_0304
        ).encode()
        XCTAssertEqual(patched, fromBase64)

        // Lazy JSON fallback reconstructs the exact v1 audio frame for reconnect-before-renegotiation.
        let fallback = try XCTUnwrap(
            LiveWebSocketClient.jsonAudioFallback(fromBinaryPayload: patched)
        )
        XCTAssertEqual(
            fallback,
            try ClientLiveFrame.audio(base64Pcm: pcm.base64EncodedString()).encodeJSON()
        )
        XCTAssertNil(LiveWebSocketClient.jsonAudioFallback(fromBinaryPayload: Data("not-kpa1".utf8)))
        XCTAssertNil(LiveWebSocketClient.binaryAudioTemplate(pcm16LE: Data([0x01]), sampleRate: 16_000))
        XCTAssertNil(LiveWebSocketClient.binaryAudioTemplate(pcm16LE: pcm, sampleRate: 44_100))
    }

    func testLiveWebSocketAudioPCM16DefaultFallbackSendsJSONBase64Audio() {
        let provider = RecordingLiveWebSocketProvider()
        let pcm = Data((0..<256).map { UInt8(truncatingIfNeeded: $0) })

        provider.sendAudioPCM16(pcm)
        XCTAssertEqual(provider.sentFrames.count, 1)
        guard let first = provider.sentFrames.first,
              case .audio(let base64) = first else {
            return XCTFail("Expected default sendAudioPCM16 to emit .audio")
        }
        XCTAssertEqual(base64, pcm.base64EncodedString())

        provider.sendAudioPCM16(Data([0x01]))
        XCTAssertEqual(provider.sentFrames.count, 1, "Odd-byte PCM must be ignored")
        provider.sendAudioPCM16(Data())
        XCTAssertEqual(provider.sentFrames.count, 1, "Empty PCM must be ignored")
    }


    func testLiveWebSocketURLBinaryTtsQueryMirrorsBinaryAudioOption() throws {
        let enabledOptions = makeLiveOptions(binaryAudioEnabled: true)
        let enabledURL = try XCTUnwrap(
            LiveWebSocketClient.buildWebSocketURL(
                baseURLString: "https://khuu.test",
                options: enabledOptions
            )
        )
        let enabledQuery = enabledURL.query ?? ""
        XCTAssertTrue(enabledQuery.contains("binaryAudio=1"))
        XCTAssertTrue(enabledQuery.contains("binaryTts=1"))

        let disabledOptions = makeLiveOptions(binaryAudioEnabled: false)
        let disabledURL = try XCTUnwrap(
            LiveWebSocketClient.buildWebSocketURL(
                baseURLString: "https://khuu.test",
                options: disabledOptions
            )
        )
        let disabledQuery = disabledURL.query ?? ""
        XCTAssertFalse(disabledQuery.contains("binaryAudio="))
        XCTAssertFalse(disabledQuery.contains("binaryTts="))
        XCTAssertTrue(disabledQuery.contains("awaitInit=1"))
    }

    func testLiveWebSocketURLIncludesAutoCloneForFaceToFaceAutoMode() throws {
        // Face-to-Face Auto Live opts into ephemeral live voice auto-cloning.
        let autoURL = try XCTUnwrap(
            LiveWebSocketClient.buildWebSocketURL(
                baseURLString: "https://khuu.test",
                options: makeLiveOptions(gathering: false, gatheringAutoClone: true, turnMode: "auto")
            )
        )
        let autoQuery = autoURL.query ?? ""
        XCTAssertTrue(autoQuery.contains("autoClone=1"))
        XCTAssertFalse(autoQuery.contains("gathering=1"))

        // Disabling Auto-match voices sends autoClone=0 explicitly for Face-to-Face Auto Live.
        let autoDisabledURL = try XCTUnwrap(
            LiveWebSocketClient.buildWebSocketURL(
                baseURLString: "https://khuu.test",
                options: makeLiveOptions(gathering: false, gatheringAutoClone: false, turnMode: "auto")
            )
        )
        let autoDisabledQuery = autoDisabledURL.query ?? ""
        XCTAssertTrue(autoDisabledQuery.contains("autoClone=0"))
        XCTAssertFalse(autoDisabledQuery.contains("gathering=1"))

        // Manual Tap-to-Speak does not send autoClone unless in Gathering Mode.
        let manualURL = try XCTUnwrap(
            LiveWebSocketClient.buildWebSocketURL(
                baseURLString: "https://khuu.test",
                options: makeLiveOptions(gathering: false, gatheringAutoClone: true, turnMode: "manual")
            )
        )
        let manualQuery = manualURL.query ?? ""
        XCTAssertFalse(manualQuery.contains("autoClone="))
        XCTAssertFalse(manualQuery.contains("gathering=1"))

        // Gathering Mode still sends gathering=1 and autoClone=1/0.
        let gatheringEnabledURL = try XCTUnwrap(
            LiveWebSocketClient.buildWebSocketURL(
                baseURLString: "https://khuu.test",
                options: makeLiveOptions(gathering: true, gatheringAutoClone: true, turnMode: "manual")
            )
        )
        let gatheringEnabledQuery = gatheringEnabledURL.query ?? ""
        XCTAssertTrue(gatheringEnabledQuery.contains("gathering=1"))
        XCTAssertTrue(gatheringEnabledQuery.contains("autoClone=1"))

        let gatheringDisabledURL = try XCTUnwrap(
            LiveWebSocketClient.buildWebSocketURL(
                baseURLString: "https://khuu.test",
                options: makeLiveOptions(gathering: true, gatheringAutoClone: false, turnMode: "manual")
            )
        )
        let gatheringDisabledQuery = gatheringDisabledURL.query ?? ""
        XCTAssertTrue(gatheringDisabledQuery.contains("gathering=1"))
        XCTAssertTrue(gatheringDisabledQuery.contains("autoClone=0"))
    }

    func testLiveWebSocketURLSerializesVoiceMatchAndAutoCloneIndependently() throws {
        func query(_ options: LiveSessionStartOptions) throws -> String {
            let url = try XCTUnwrap(
                LiveWebSocketClient.buildWebSocketURL(
                    baseURLString: "https://khuu.test",
                    options: options
                )
            )
            return url.query ?? ""
        }

        // Auto-match ON, cloning OFF (new defaults): voiceMatch=1, autoClone=0.
        let autoMatchOnly = try query(makeLiveOptions(
            gathering: false,
            gatheringAutoClone: false,
            voiceAutoMatch: true,
            turnMode: "auto"
        ))
        XCTAssertTrue(autoMatchOnly.contains("voiceMatch=1"))
        XCTAssertTrue(autoMatchOnly.contains("autoClone=0"))

        // Auto-match OFF, cloning ON: independent flags.
        let cloningOnly = try query(makeLiveOptions(
            gathering: false,
            gatheringAutoClone: true,
            voiceAutoMatch: false,
            turnMode: "auto"
        ))
        XCTAssertTrue(cloningOnly.contains("voiceMatch=0"))
        XCTAssertTrue(cloningOnly.contains("autoClone=1"))

        // Manual Tap-to-Speak always sends voiceMatch but omits autoClone outside Gathering.
        let manual = try query(makeLiveOptions(
            gathering: false,
            gatheringAutoClone: true,
            voiceAutoMatch: false,
            turnMode: "manual"
        ))
        XCTAssertTrue(manual.contains("voiceMatch=0"))
        XCTAssertFalse(manual.contains("autoClone="))

        // Gathering Mode sends both flags.
        let gathering = try query(makeLiveOptions(
            gathering: true,
            gatheringAutoClone: true,
            voiceAutoMatch: true,
            turnMode: "manual"
        ))
        XCTAssertTrue(gathering.contains("voiceMatch=1"))
        XCTAssertTrue(gathering.contains("autoClone=1"))
    }

    func testReadyBinaryTtsNegotiationParsesRawReadyJSON() {
        let enabled = #"{"type":"ready","model":"soniox","direction":"auto","binaryTts":true}"#
        XCTAssertTrue(LiveBinaryTtsFrame.readyNegotiatesBinaryTts(from: Data(enabled.utf8)))
        XCTAssertTrue(LiveWebSocketClient.readyNegotiatesBinaryTts(from: Data(enabled.utf8)))

        let disabled = #"{"type":"ready","model":"soniox","binaryTts":false}"#
        XCTAssertFalse(LiveBinaryTtsFrame.readyNegotiatesBinaryTts(from: Data(disabled.utf8)))

        let absent = #"{"type":"ready","model":"soniox"}"#
        XCTAssertFalse(LiveBinaryTtsFrame.readyNegotiatesBinaryTts(from: Data(absent.utf8)))

        let nonReady = #"{"type":"pong","binaryTts":true}"#
        XCTAssertFalse(LiveBinaryTtsFrame.readyNegotiatesBinaryTts(from: Data(nonReady.utf8)))

        let malformedBool = #"{"type":"ready","binaryTts":"true"}"#
        XCTAssertFalse(LiveBinaryTtsFrame.readyNegotiatesBinaryTts(from: Data(malformedBool.utf8)))

        XCTAssertFalse(LiveBinaryTtsFrame.readyNegotiatesBinaryTts(from: Data("not-json".utf8)))
        XCTAssertFalse(LiveBinaryTtsFrame.readyNegotiatesBinaryTts(from: Data()))
    }


    func testNetworkHandoffAudioPrunerKeepsOnlyNewest300msAndControlFrames() {
        var frames: [BufferedOutboundFrame] = [
            BufferedOutboundFrame(
                payload: #"{"type":"activityStart"}"#,
                isAudio: false,
                byteCount: 24,
                durationMs: 0,
                sequence: 1
            ),
        ]
        for index in 0..<20 {
            frames.append(
                BufferedOutboundFrame(
                    payload: "",
                    isAudio: true,
                    byteCount: 3200,
                    durationMs: 100,
                    sequence: UInt64(index + 2),
                    binaryPayload: Data([0x01, 0x02])
                )
            )
        }
        frames.append(
            BufferedOutboundFrame(
                payload: #"{"type":"audioStreamEnd"}"#,
                isAudio: false,
                isTurnBoundary: true,
                byteCount: 26,
                durationMs: 0,
                sequence: 22
            )
        )

        let pruned = LiveWebSocketClient.pruneStaleAudioFrames(frames, keepMs: 300)
        let keptAudio = pruned.filter(\.isAudio)
        let keptControl = pruned.filter { !$0.isAudio }
        XCTAssertEqual(keptAudio.count, 3)
        XCTAssertEqual(keptAudio.reduce(0) { $0 + $1.durationMs }, 300, accuracy: 0.001)
        XCTAssertEqual(keptAudio.map(\.sequence), [19, 20, 21])
        XCTAssertEqual(keptControl.map(\.sequence), [1, 22])

        let short = Array(frames.prefix(4))
        XCTAssertEqual(LiveWebSocketClient.pruneStaleAudioFrames(short, keepMs: 300), short)
    }

    func testReadySessionIdParsesAdditiveSidToken() {
        let valid = Data(#"{"type":"ready","model":"soniox","sid":"A1B2C3D4"}"#.utf8)
        XCTAssertEqual(LiveWebSocketClient.readySessionId(from: valid), "a1b2c3d4")
        XCTAssertNil(LiveWebSocketClient.readySessionId(from: Data(#"{"type":"pong","sid":"a1b2c3d4"}"#.utf8)))
        XCTAssertNil(LiveWebSocketClient.readySessionId(from: Data(#"{"type":"ready","sid":"not hex!"}"#.utf8)))
    }

    // MARK: - Wave 2B Live WebSocket resilience hardening

    func testRetryableDegradedSnapshotPropagationAndAutoOnlyPolicy() {
        let retryable = LiveWebSocketClient.recoverySnapshot(
            phase: .degraded,
            attempt: 5,
            message: "Connection lost. Unable to reconnect.",
            isRetryableDegraded: true
        )
        XCTAssertEqual(retryable.phase, .degraded)
        XCTAssertEqual(retryable.attempt, 5)
        XCTAssertEqual(retryable.maxAttempts, 5)
        XCTAssertTrue(retryable.isTerminal)
        XCTAssertTrue(retryable.shouldClearTransientState)
        XCTAssertEqual(retryable.message, "Connection lost. Unable to reconnect.")
        XCTAssertTrue(retryable.isRetryableDegraded)
        XCTAssertNotEqual(retryable, LiveWebSocketClient.recoverySnapshot(phase: .degraded, attempt: 5))

        let nonRetryable = LiveWebSocketClient.recoverySnapshot(
            phase: .degraded,
            attempt: 5,
            message: "Server access token rejected (401). Update your API token in Settings."
        )
        XCTAssertFalse(nonRetryable.isRetryableDegraded)

        let autoExhaustedOnline = WebSocketReconnectPolicy.reconnectDecision(
            attempt: 5,
            maxAttempts: 5,
            connectedAtUptime: 0,
            failedAtUptime: 100,
            hasConnectivity: true,
            reason: "Server unreachable"
        )
        XCTAssertTrue(
            LiveWebSocketClient.isRetryableDegraded(
                turnMode: "auto",
                budgetDecision: autoExhaustedOnline
            )
        )

        let autoExhaustedOffline = WebSocketReconnectPolicy.reconnectDecision(
            attempt: 5,
            maxAttempts: 5,
            connectedAtUptime: 0,
            failedAtUptime: 100,
            hasConnectivity: false
        )
        XCTAssertFalse(
            LiveWebSocketClient.isRetryableDegraded(
                turnMode: "auto",
                budgetDecision: autoExhaustedOffline
            )
        )

        XCTAssertFalse(
            LiveWebSocketClient.isRetryableDegraded(
                turnMode: "manual",
                budgetDecision: autoExhaustedOnline
            ),
            "Manual Tap-to-Speak turns must stay terminally degraded instead of auto-retrying"
        )

        let autoRetrying = WebSocketReconnectPolicy.reconnectDecision(
            attempt: 0,
            maxAttempts: 5,
            connectedAtUptime: 0,
            failedAtUptime: 100,
            hasConnectivity: true
        )
        XCTAssertFalse(
            LiveWebSocketClient.isRetryableDegraded(
                turnMode: "auto",
                budgetDecision: autoRetrying
            )
        )

        // Non-retryable invalid-URL failures propagate `isRetryableDegraded == false`
        // through both emitted snapshots and `currentRecoverySnapshot()`.
        let invalidKeychain = makeInvalidBaseURLKeychain(servicePrefix: "livews.retryable")
        defer { invalidKeychain.cleanup() }
        let live = LiveWebSocketClient(keychain: invalidKeychain.keychain)
        let snapshots = OSAllocatedUnfairLock<[WebSocketRecoverySnapshot]>(initialState: [])
        live.onRecoveryStateChange = { snapshot in
            snapshots.withLock { $0.append(snapshot) }
        }
        live.connect(options: makeLiveOptions())
        let emitted = snapshots.withLock { $0 }
        XCTAssertEqual(emitted.map(\.phase), [.connecting, .degraded])
        XCTAssertTrue(emitted.allSatisfy { !$0.isRetryableDegraded })
        XCTAssertFalse(live.currentRecoverySnapshot().isRetryableDegraded)
        live.disconnect()
        XCTAssertFalse(live.currentRecoverySnapshot().isRetryableDegraded)
    }

    func testReconnectAudioPruningAndAutoTurnBoundaryStripping() {
        XCTAssertEqual(LiveWebSocketClient.reconnectAudioKeepMs, 1_500, accuracy: 0.001)
        XCTAssertEqual(LiveWebSocketClient.networkHandoffAudioKeepMs, 300, accuracy: 0.001)

        var frames: [BufferedOutboundFrame] = [
            BufferedOutboundFrame(
                payload: #"{"type":"activityStart"}"#,
                isAudio: false,
                isTurnBoundary: true,
                byteCount: 24,
                durationMs: 0,
                sequence: 1
            ),
            BufferedOutboundFrame(
                payload: #"{"type":"ping"}"#,
                isAudio: false,
                isTurnBoundary: false,
                byteCount: 14,
                durationMs: 0,
                sequence: 2
            ),
        ]
        for index in 0..<20 {
            frames.append(
                BufferedOutboundFrame(
                    payload: "",
                    isAudio: true,
                    byteCount: 3200,
                    durationMs: 100,
                    sequence: UInt64(index + 3),
                    binaryPayload: Data([0x01, 0x02])
                )
            )
        }
        frames.append(
            BufferedOutboundFrame(
                payload: #"{"type":"activityEnd"}"#,
                isAudio: false,
                isTurnBoundary: true,
                byteCount: 22,
                durationMs: 0,
                sequence: 23
            )
        )

        let reconnectPruned = LiveWebSocketClient.pruneStaleAudioFrames(
            frames,
            keepMs: LiveWebSocketClient.reconnectAudioKeepMs
        )
        let keptAudio = reconnectPruned.filter(\.isAudio)
        XCTAssertEqual(keptAudio.count, 15)
        XCTAssertEqual(keptAudio.reduce(0) { $0 + $1.durationMs }, 1_500, accuracy: 0.001)
        XCTAssertEqual(keptAudio.map(\.sequence), Array(UInt64(8)...UInt64(22)))
        XCTAssertEqual(
            reconnectPruned.filter { !$0.isAudio }.map(\.sequence),
            [1, 2, 23]
        )

        // Auto reconnects open a fresh server bridge: strip stale old-session turn
        // boundaries while preserving non-boundary control frames and all audio.
        let autoStripped = LiveWebSocketClient.stripStaleTurnBoundaries(
            reconnectPruned,
            turnMode: "auto"
        )
        XCTAssertEqual(autoStripped.filter(\.isAudio).map(\.sequence), keptAudio.map(\.sequence))
        XCTAssertEqual(
            autoStripped.filter { !$0.isAudio }.map(\.sequence),
            [2]
        )
        XCTAssertTrue(autoStripped.allSatisfy { !$0.isTurnBoundary })

        // Manual Tap-to-Speak must preserve turn boundaries so an active manual turn
        // is not corrupted across a reconnect.
        let manualKept = LiveWebSocketClient.stripStaleTurnBoundaries(
            reconnectPruned,
            turnMode: "manual"
        )
        XCTAssertEqual(manualKept, reconnectPruned)
        XCTAssertEqual(
            manualKept.filter(\.isTurnBoundary).map(\.sequence),
            [1, 23]
        )

        // Network handoff uses the tighter 300 ms keep window.
        let handoffPruned = LiveWebSocketClient.pruneStaleAudioFrames(
            frames,
            keepMs: LiveWebSocketClient.networkHandoffAudioKeepMs
        )
        XCTAssertEqual(handoffPruned.filter(\.isAudio).count, 3)
        XCTAssertEqual(handoffPruned.filter(\.isAudio).map(\.sequence), [20, 21, 22])
    }

    func testReconnectPruningDropsStaleEphemeralPlaybackControlsInAutoAndManualModes() {
        let ephemeralPayloads = [
            #"{"audioEnded":false,"durationMs":900,"playedMs":300,"turnId":1,"type":"playback_progress"}"#,
            #"{"state":"playing","turnId":1,"type":"playbackState"}"#,
            #"{"turnId":1,"type":"cancelPlayback"}"#,
        ]
        for payload in ephemeralPayloads {
            XCTAssertTrue(LiveWebSocketClient.isEphemeralSessionControlPayload(payload))
        }
        let configPayloads = [
            #"{"type":"memoryUpdate"}"#,
            #"{"tone":"couple","type":"toneUpdate"}"#,
            #"{"type":"genderUpdate"}"#,
            #"{"muted":false,"type":"voiceOutputUpdate"}"#,
            #"{"turns":[],"type":"contextSeed"}"#,
            #"{"type":"partner_profile","partnerProfile":null}"#,
            #"{"type":"ambientUpdate"}"#,
            #"{"devConfig":{},"type":"devConfigUpdate"}"#,
            #"{"speakerId":"s1","type":"gatheringSpeakerUpdate"}"#,
        ]
        for payload in configPayloads {
            XCTAssertFalse(LiveWebSocketClient.isEphemeralSessionControlPayload(payload))
        }

        var frames: [BufferedOutboundFrame] = [
            BufferedOutboundFrame(
                payload: #"{"type":"activityStart"}"#,
                isAudio: false,
                isTurnBoundary: true,
                byteCount: 24,
                durationMs: 0,
                sequence: 1
            ),
            BufferedOutboundFrame(
                payload: #"{"type":"toneUpdate"}"#,
                isAudio: false,
                isTurnBoundary: false,
                byteCount: 20,
                durationMs: 0,
                sequence: 2
            ),
            BufferedOutboundFrame(
                payload: #"{"type":"memoryUpdate"}"#,
                isAudio: false,
                isTurnBoundary: false,
                byteCount: 22,
                durationMs: 0,
                sequence: 3
            ),
        ]
        for (offset, payload) in ephemeralPayloads.enumerated() {
            frames.append(
                BufferedOutboundFrame(
                    payload: payload,
                    isAudio: false,
                    isTurnBoundary: false,
                    byteCount: payload.utf8.count,
                    durationMs: 0,
                    sequence: UInt64(offset + 4)
                )
            )
        }
        for index in 0..<20 {
            frames.append(
                BufferedOutboundFrame(
                    payload: "",
                    isAudio: true,
                    byteCount: 3200,
                    durationMs: 100,
                    sequence: UInt64(index + 7),
                    binaryPayload: Data([0x01, 0x02])
                )
            )
        }
        frames.append(
            BufferedOutboundFrame(
                payload: #"{"type":"activityEnd"}"#,
                isAudio: false,
                isTurnBoundary: true,
                byteCount: 22,
                durationMs: 0,
                sequence: 27
            )
        )

        let pruned = LiveWebSocketClient.pruneStaleAudioFrames(
            frames,
            keepMs: LiveWebSocketClient.reconnectAudioKeepMs
        )
        XCTAssertEqual(pruned.filter(\.isAudio).count, 15)
        XCTAssertEqual(pruned.filter(\.isAudio).map(\.sequence), Array(UInt64(12)...UInt64(26)))

        for turnMode in ["auto", "manual"] {
            let stripped = LiveWebSocketClient.stripStaleTurnBoundaries(
                pruned,
                turnMode: turnMode
            )
            let controlSequences = stripped.filter { !$0.isAudio }.map(\.sequence)
            XCTAssertFalse(controlSequences.contains(4))
            XCTAssertFalse(controlSequences.contains(5))
            XCTAssertFalse(controlSequences.contains(6))
            XCTAssertTrue(controlSequences.contains(2))
            XCTAssertTrue(controlSequences.contains(3))
            XCTAssertTrue(stripped.contains { $0.payload == #"{"type":"toneUpdate"}"# })
            XCTAssertTrue(stripped.contains { $0.payload == #"{"type":"memoryUpdate"}"# })
            XCTAssertEqual(stripped.filter(\.isAudio).map(\.sequence), Array(UInt64(12)...UInt64(26)))
            if turnMode == "auto" {
                XCTAssertFalse(stripped.contains { $0.isTurnBoundary })
            } else {
                XCTAssertEqual(
                    stripped.filter { $0.isTurnBoundary }.map(\.sequence),
                    [1, 27]
                )
            }
        }
    }

    func testReserveWireSendDelaySecondsKeepsControlFramesBehindPacedAudioFIFO() {
        let t0 = 1_000.0
        let interval = 0.005
        var nextScheduled = 0.0
        var audioDelays: [Double] = []
        var audioWireTimes: [Double] = []
        for _ in 0..<3 {
            let reservation = LiveWebSocketClient.reserveWireSendDelaySeconds(
                nowUptime: t0,
                nextScheduledUptime: nextScheduled,
                paceAudio: true,
                minIntervalSeconds: interval
            )
            audioDelays.append(reservation.delaySeconds)
            audioWireTimes.append(t0 + reservation.delaySeconds)
            nextScheduled = reservation.updatedNextUptime
        }
        XCTAssertEqual(audioDelays[0], 0.0, accuracy: 1e-9)
        XCTAssertEqual(audioDelays[1], 0.005, accuracy: 1e-9)
        XCTAssertEqual(audioDelays[2], 0.010, accuracy: 1e-9)
        XCTAssertEqual(audioWireTimes[1] - audioWireTimes[0], interval, accuracy: 1e-9)
        XCTAssertEqual(audioWireTimes[2] - audioWireTimes[1], interval, accuracy: 1e-9)

        let cancelPayload = try? ClientLiveFrame.cancelPlayback(turnId: 1).encodeJSON()
        let audioStreamEndPayload = try? ClientLiveFrame.audioStreamEnd.encodeJSON()
        XCTAssertNotNil(cancelPayload)
        XCTAssertNotNil(audioStreamEndPayload)
        XCTAssertTrue(
            cancelPayload.map { LiveWebSocketClient.isEphemeralSessionControlPayload($0) } ?? false
        )
        XCTAssertFalse(
            audioStreamEndPayload.map { LiveWebSocketClient.isEphemeralSessionControlPayload($0) } ?? true
        )

        // A .cancelPlayback or .audioStreamEnd control frame dequeued right after three
        // paced audio frames must never overtake audio #2 or #3 on the wire.
        var prevSlot = nextScheduled
        for _ in 0..<2 {
            let control = LiveWebSocketClient.reserveWireSendDelaySeconds(
                nowUptime: t0,
                nextScheduledUptime: prevSlot,
                paceAudio: false,
                minIntervalSeconds: interval
            )
            XCTAssertGreaterThan(control.delaySeconds, audioDelays[2])
            let controlWireTime = t0 + control.delaySeconds
            XCTAssertGreaterThan(controlWireTime, audioWireTimes[1])
            XCTAssertGreaterThan(controlWireTime, audioWireTimes[2])
            XCTAssertGreaterThan(control.updatedNextUptime, prevSlot)
            prevSlot = control.updatedNextUptime
        }

        // Even if the control arrives slightly after audio #3 was reserved, its absolute
        // wire-send time still lands strictly after the previously reserved slot.
        let laterControl = LiveWebSocketClient.reserveWireSendDelaySeconds(
            nowUptime: t0 + 0.002,
            nextScheduledUptime: prevSlot,
            paceAudio: false,
            minIntervalSeconds: interval
        )
        XCTAssertGreaterThan(t0 + 0.002 + laterControl.delaySeconds, prevSlot)
        XCTAssertGreaterThan(laterControl.updatedNextUptime, prevSlot)

        // When nothing is pending, a control frame still transmits immediately.
        let idleControl = LiveWebSocketClient.reserveWireSendDelaySeconds(
            nowUptime: 50,
            nextScheduledUptime: 0,
            paceAudio: false,
            minIntervalSeconds: interval
        )
        XCTAssertEqual(idleControl.delaySeconds, 0, accuracy: 1e-9)
        XCTAssertEqual(idleControl.updatedNextUptime, 50, accuracy: 1e-9)
    }

    func testPreReadyHandshakeGateHoldsQueuedFramesUntilReadyAndRespectsInFlightCap() {
        XCTAssertEqual(LiveWebSocketClient.maxInFlightSends, 24)
        // Pre-ready `.ready` has not arrived yet: even with in-flight budget available,
        // queued frames must stay buffered behind the handshake gate.
        XCTAssertFalse(
            LiveWebSocketClient.canDequeueOutboundFrame(handshakePending: true, inFlightSends: 0)
        )
        XCTAssertFalse(
            LiveWebSocketClient.canDequeueOutboundFrame(handshakePending: true, inFlightSends: 1)
        )
        XCTAssertTrue(
            LiveWebSocketClient.canDequeueOutboundFrame(handshakePending: false, inFlightSends: 0)
        )
        XCTAssertTrue(
            LiveWebSocketClient.canDequeueOutboundFrame(handshakePending: false, inFlightSends: 23)
        )
        XCTAssertFalse(
            LiveWebSocketClient.canDequeueOutboundFrame(handshakePending: false, inFlightSends: 24)
        )

        // Exercise the gate against a real bounded ring: nothing dequeues before ready,
        // then ready clears the gate and dequeues at most maxInFlightSends FIFO frames.
        var buffer = BoundedOutboundRingBuffer(
            maxFrames: 32,
            maxBytes: 10_000,
            maxDurationMs: 2_000
        )
        for sequence in 1...30 {
            buffer.append(
                BufferedOutboundFrame(
                    payload: "audio-\(sequence)",
                    isAudio: true,
                    byteCount: 8,
                    durationMs: 20,
                    sequence: UInt64(sequence)
                )
            )
        }

        var inFlightSends = 0
        var poppedBeforeReady: [UInt64] = []
        while LiveWebSocketClient.canDequeueOutboundFrame(
            handshakePending: true,
            inFlightSends: inFlightSends
        ), let next = buffer.popFirst() {
            poppedBeforeReady.append(next.sequence)
            inFlightSends += 1
        }
        XCTAssertTrue(poppedBeforeReady.isEmpty)
        XCTAssertEqual(buffer.count, 30)

        var poppedAfterReady: [UInt64] = []
        while LiveWebSocketClient.canDequeueOutboundFrame(
            handshakePending: false,
            inFlightSends: inFlightSends
        ), let next = buffer.popFirst() {
            poppedAfterReady.append(next.sequence)
            inFlightSends += 1
        }
        XCTAssertEqual(poppedAfterReady, Array(UInt64(1)...UInt64(24)))
        XCTAssertEqual(inFlightSends, 24)
        XCTAssertEqual(buffer.count, 6)
    }
}
