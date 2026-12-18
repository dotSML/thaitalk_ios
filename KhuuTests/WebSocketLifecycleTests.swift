import KhuuCore
import Foundation
import XCTest
import os
@testable import Khuu

final class WebSocketLifecycleTests: XCTestCase {
    private func makeLiveOptions(gathering: Bool = false) -> LiveSessionStartOptions {
        LiveSessionStartOptions(
            direction: .auto,
            partnerLang: .et,
            turnMode: "auto",
            liveModel: .gemini4Hydrogen,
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
            gatheringAutoClone: true,
            textOnly: false
        )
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
        XCTAssertTrue(query.contains("liveModel=gemini-4-hydrogen"))
        XCTAssertTrue(query.contains("liveTts=gemini-3.8-tts"))
        XCTAssertTrue(query.contains("liveStt=soniox-stt-rt-v6"))
        XCTAssertTrue(query.contains("ambientNoisy=1"))
        XCTAssertTrue(query.contains("gathering=1"))
        XCTAssertTrue(query.contains("awaitInit=1"))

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
        let svc = "ee.personal.khuu.tests.ws.\(UUID().uuidString)"
        let keychain = KeychainStore.inMemory(service: svc)
        defer { keychain.delete(for: .serverBaseURL) }
        try? keychain.saveString("ftp://invalid-scheme.example", for: .serverBaseURL)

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
        let svc = "ee.personal.khuu.tests.livews.\(UUID().uuidString)"
        let keychain = KeychainStore.inMemory(service: svc)
        defer { keychain.delete(for: .serverBaseURL) }
        try? keychain.saveString("ftp://invalid-scheme.example", for: .serverBaseURL)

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
            textOnly: options.textOnly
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
}
