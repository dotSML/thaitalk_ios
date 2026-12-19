import KhuuCore
import Foundation
import XCTest
import os
@testable import Khuu

private final class ChaosURLProtocol: URLProtocol, @unchecked Sendable {
    typealias Handler = @Sendable (URLRequest) throws -> (HTTPURLResponse, Data)

    private static let handlerLock = OSAllocatedUnfairLock<Handler?>(initialState: nil)

    static func setHandler(_ handler: Handler?) {
        handlerLock.withLock { $0 = handler }
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let handler = Self.handlerLock.withLock { $0 }
        guard let handler else {
            client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
            return
        }
        do {
            let (response, data) = try handler(request)
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {}
}

private struct ObservedRequest: Sendable {
    let method: String
    let path: String
    let timeout: TimeInterval
    let authorization: String?
    let walkieToken: String?
}

private func chaosResponse(
    _ request: URLRequest,
    status: Int = 200,
    headers: [String: String]? = nil
) -> HTTPURLResponse {
    HTTPURLResponse(
        url: request.url!,
        statusCode: status,
        httpVersion: nil,
        headerFields: headers
    )!
}

private func contractResponse(for request: URLRequest) -> (HTTPURLResponse, Data) {
    let path = request.url?.path ?? ""
    let method = request.httpMethod ?? "GET"

    func respond(_ status: Int, _ json: String) -> (HTTPURLResponse, Data) {
        (chaosResponse(request, status: status), Data(json.utf8))
    }

    if path.hasSuffix("/api/health") {
        return respond(200, #"{"ok":true}"#)
    }
    if path.hasSuffix("/api/live-capabilities") {
        return respond(
            200,
            #"{"providers":{"soniox":true,"gemini":true,"apple":true},"defaultModel":"soniox_gemini_polish","models":[],"defaultTts":"soniox-tts-rt-v2","ttsBackends":[],"defaultStt":"soniox-stt-rt-v6","sttBackends":[]}"#
        )
    }
    if path.hasSuffix("/api/translate") {
        return respond(200, #"{"translation":"ok","phonetic":"","alternatives":[]}"#)
    }
    if path.hasSuffix("/api/voice-turn") {
        return respond(200, #"{"transcript":"hi","translation":"ok"}"#)
    }
    if path.hasSuffix("/api/tts") {
        return respond(200, #"{"audioBase64":"AA==","mimeType":"audio/wav"}"#)
    }
    if path.hasSuffix("/api/phonetic-enrich") {
        return respond(200, #"{"phonetic":"sa"}"#)
    }
    if path.hasSuffix("/join") {
        return respond(
            200,
            #"{"room":{"roomCode":"KH7M4P","name":"Room","creatorUid":"u1"},"slot":"creator","members":{},"messages":[],"memberToken":"tok","deviceId":"dev_1234567890"}"#
        )
    }
    if path.hasSuffix("/member") {
        return respond(
            200,
            #"{"member":{"slot":"creator","uid":"u1","deviceId":"dev_1234567890","displayName":"Alex"}}"#
        )
    }
    if path.contains("/messages/") {
        return respond(
            200,
            #"{"message":{"id":"m1","senderUid":"u1","senderSlot":"creator","senderName":"Alex","sourceLang":"en","targetLang":"th","originalText":"Hi","translatedText":"สวัสดี"}}"#
        )
    }
    if path.hasSuffix("/messages") {
        if method == "DELETE" {
            return respond(200, #"{"ok":true}"#)
        }
        return respond(
            201,
            #"{"message":{"id":"m1","senderUid":"u1","senderSlot":"creator","senderName":"Alex","sourceLang":"en","targetLang":"th","originalText":"Hi","translatedText":"สวัสดี"},"room":{"roomCode":"KH7M4P","name":"Room","creatorUid":"u1"}}"#
        )
    }
    if path.hasSuffix("/api/walkie/rooms") {
        return respond(
            201,
            #"{"room":{"roomCode":"KH7M4P","name":"Room","creatorUid":"u1"},"slot":"creator","members":{},"messages":[],"memberToken":"tok","deviceId":"dev_1234567890"}"#
        )
    }
    if method == "PATCH" {
        return respond(
            200,
            #"{"room":{"roomCode":"KH7M4P","name":"Room","creatorUid":"u1"}}"#
        )
    }
    return respond(500, #"{"error":"unexpected contract request"}"#)
}

final class APIAndStreamChaosTests: XCTestCase {
    private var keychain: KeychainStore!
    private var api: KhuuAPIClient!
    private var serviceName: String!

    override func setUp() {
        super.setUp()
        serviceName = "ee.personal.khuu.tests.chaos.\(UUID().uuidString)"
        keychain = KeychainStore.inMemory(service: serviceName)
        try? keychain.saveString("https://proxy.example.com/khuu/", for: .serverBaseURL)
        try? keychain.saveString("  secret-token  ", for: .backendAPIToken)

        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [ChaosURLProtocol.self]
        api = KhuuAPIClient(keychain: keychain, session: URLSession(configuration: cfg))
    }

    override func tearDown() {
        ChaosURLProtocol.setHandler(nil)
        keychain.delete(for: .serverBaseURL)
        keychain.delete(for: .backendAPIToken)
        super.tearDown()
    }

    private func assertAPIError(
        _ error: Error,
        equals expected: KhuuAPIError,
        file: StaticString = #filePath,
        line: UInt = #line
    ) {
        guard let apiError = error as? KhuuAPIError else {
            XCTFail("Expected KhuuAPIError, got \(error)", file: file, line: line)
            return
        }
        XCTAssertEqual(apiError, expected, file: file, line: line)
    }

    private func translateRequest() -> TranslateRequestDTO {
        TranslateRequestDTO(
            text: "Hello",
            sourceLang: .en,
            targetLang: .th,
            partnerLanguage: .en,
            tone: .couple,
            speakerGender: .male
        )
    }

    private func voiceRequest() -> VoiceTurnRequestDTO {
        VoiceTurnRequestDTO(
            audioBase64: "AAAA",
            mimeType: "audio/wav",
            sourceLang: "en",
            targetLang: .th,
            partnerLanguage: .en,
            tone: .couple,
            speakerGender: .male,
            enSpeakerName: "Alex",
            thSpeakerName: "May",
            ambientNoisy: false
        )
    }

    private func ttsRequest() -> TTSRequestDTO {
        TTSRequestDTO(text: "Hi", targetLang: .th, tone: .couple, voiceGender: .male, slow: false)
    }

    private func makeLiveOptions() -> LiveSessionStartOptions {
        LiveSessionStartOptions(
            direction: .auto,
            partnerLang: .en,
            turnMode: "auto",
            liveModel: .sonioxGeminiPolish,
            liveTts: .sonioxTtsRtV2,
            liveStt: .sonioxSttRtV6,
            tone: .couple,
            enSpeakerGender: .male,
            thSpeakerGender: .female,
            enSpeakerName: "Alex",
            thSpeakerName: "May",
            speakerMemory: SpeakerMemory(),
            recentContext: [],
            scenePreset: .everyday,
            sessionGlossary: "",
            pausePacing: .normal,
            inputSampleRate: 16_000,
            ambientNoisy: false,
            gatheringMode: false,
            gatheringAutoClone: true,
            textOnly: false
        )
    }

    // MARK: - Deterministic API failure-path tests

    func testEndpointTimeoutBudgetsMethodsAndAuthHeadersMatchContract() async throws {
        let observed = OSAllocatedUnfairLock<[ObservedRequest]>(initialState: [])
        ChaosURLProtocol.setHandler { request in
            observed.withLock { list in
                list.append(
                    ObservedRequest(
                        method: request.httpMethod ?? "",
                        path: request.url?.path ?? "",
                        timeout: request.timeoutInterval,
                        authorization: request.value(forHTTPHeaderField: "Authorization"),
                        walkieToken: request.value(forHTTPHeaderField: "X-Walkie-Token")
                    )
                )
            }
            return contractResponse(for: request)
        }

        _ = try await api.checkHealth()
        _ = try await api.fetchLiveCapabilities()
        _ = try await api.translateText(translateRequest())
        _ = try await api.submitVoiceTurn(voiceRequest())
        _ = try await api.fetchTTSAudio(ttsRequest())
        _ = await api.enrichThaiPhonetics(thaiText: "สวัสดี", partnerLanguage: .en)
        _ = try await api.createWalkieRoom(
            deviceId: "dev_1234567890",
            displayName: "Alex",
            roomName: "Room",
            lang: .en,
            uiLocale: .en,
            gender: .male,
            tone: .couple,
            partnerLanguage: .en
        )
        _ = try await api.joinWalkieRoom(
            roomCode: "KH7M4P",
            deviceId: "dev_1234567890",
            memberToken: "walkie-token",
            displayName: "May",
            lang: .th,
            uiLocale: .th,
            gender: .female
        )
        _ = try await api.updateWalkieRoom(
            roomCode: "KH7M4P",
            memberToken: "walkie-token",
            name: "New Room",
            tone: .casual,
            partnerLanguage: .en
        )
        _ = try await api.updateWalkieMember(
            roomCode: "KH7M4P",
            memberToken: "walkie-token",
            displayName: "May",
            lang: .th,
            uiLocale: .th,
            gender: .female,
            status: .online,
            voiceAutoPlay: true
        )
        _ = try await api.postWalkieMessage(
            roomCode: "KH7M4P",
            memberToken: "walkie-token",
            senderName: "Alex",
            sourceLang: .en,
            targetLang: .th,
            originalText: "Hi",
            translatedText: "สวัสดี",
            phonetic: "sa",
            tone: .couple,
            inputMode: "text",
            id: "client-id-1"
        )
        _ = try await api.correctWalkieMessage(
            roomCode: "KH7M4P",
            messageId: "m1",
            memberToken: "walkie-token",
            originalText: "Hi",
            translatedText: "สวัสดี",
            phonetic: "sa"
        )
        try await api.clearWalkieMessages(roomCode: "KH7M4P", memberToken: "walkie-token")

        let expected: [(method: String, path: String, timeout: TimeInterval, walkie: String?)] = [
            ("GET", "/khuu/api/health", 6, nil),
            ("GET", "/khuu/api/live-capabilities", 8, nil),
            ("POST", "/khuu/api/translate", 19, nil),
            ("POST", "/khuu/api/voice-turn", 42, nil),
            ("POST", "/khuu/api/tts", 30, nil),
            ("POST", "/khuu/api/phonetic-enrich", 9, nil),
            ("POST", "/khuu/api/walkie/rooms", 12, nil),
            ("POST", "/khuu/api/walkie/rooms/KH7M4P/join", 12, "walkie-token"),
            ("PATCH", "/khuu/api/walkie/rooms/KH7M4P", 10, "walkie-token"),
            ("PATCH", "/khuu/api/walkie/rooms/KH7M4P/member", 10, "walkie-token"),
            ("POST", "/khuu/api/walkie/rooms/KH7M4P/messages", 12, "walkie-token"),
            ("PATCH", "/khuu/api/walkie/rooms/KH7M4P/messages/m1", 12, "walkie-token"),
            ("DELETE", "/khuu/api/walkie/rooms/KH7M4P/messages", 10, "walkie-token"),
        ]
        let requests = observed.withLock { $0 }
        XCTAssertEqual(requests.count, expected.count)
        guard requests.count == expected.count else { return }
        for (index, item) in requests.enumerated() {
            let want = expected[index]
            XCTAssertEqual(item.method, want.method, "method #\(index)")
            XCTAssertEqual(item.path, want.path, "path #\(index)")
            XCTAssertEqual(item.timeout, want.timeout, accuracy: 0.01, "timeout #\(index)")
            if index == 0 {
                XCTAssertNil(item.authorization, "health must not send auth")
            } else {
                XCTAssertEqual(item.authorization, "Bearer secret-token", "auth #\(index)")
            }
            XCTAssertEqual(item.walkieToken, want.walkie, "walkie header #\(index)")
        }
    }

    func testTimeoutAndDisconnectErrorsMapToTransportWithoutAutomaticRetry() async {
        let codes: [URLError.Code] = [
            .timedOut,
            .networkConnectionLost,
            .notConnectedToInternet,
            .cannotConnectToHost,
        ]
        for code in codes {
            let calls = OSAllocatedUnfairLock<Int>(initialState: 0)
            let rawCode = code.rawValue
            ChaosURLProtocol.setHandler { _ in
                calls.withLock { $0 += 1 }
                throw NSError(domain: NSURLErrorDomain, code: rawCode)
            }
            do {
                _ = try await api.checkHealth()
                XCTFail("Expected transport error for \(code)")
            } catch {
                guard let apiError = error as? KhuuAPIError else {
                    XCTFail("Expected KhuuAPIError, got \(error)")
                    continue
                }
                guard case .transport(let message) = apiError else {
                    XCTFail("Expected .transport for \(code), got \(apiError)")
                    continue
                }
                XCTAssertFalse(message.isEmpty)
            }
            XCTAssertEqual(calls.withLock { $0 }, 1, "must not auto-retry \(code)")
        }
    }

    func testCancellationIsRethrownForAPIAndSwallowedByPhoneticEnrichment() async {
        let calls = OSAllocatedUnfairLock<Int>(initialState: 0)
        ChaosURLProtocol.setHandler { _ in
            calls.withLock { $0 += 1 }
            throw URLError(.cancelled)
        }

        do {
            _ = try await api.translateText(translateRequest())
            XCTFail("Expected CancellationError")
        } catch is CancellationError {
            // Expected.
        } catch {
            XCTFail("Expected CancellationError, got \(error)")
        }

        let phonetic = await api.enrichThaiPhonetics(thaiText: "สวัสดี", partnerLanguage: .en)
        XCTAssertEqual(phonetic, "")
        XCTAssertEqual(calls.withLock { $0 }, 2)
    }

    func testMalformedSuccessBodiesFailClosedAsDecodingFailed() async {
        ChaosURLProtocol.setHandler { request in
            (chaosResponse(request), Data("{not-json".utf8))
        }
        do {
            _ = try await api.translateText(translateRequest())
            XCTFail("Expected decodingFailed for truncated JSON")
        } catch {
            assertAPIError(error, equals: .decodingFailed)
        }

        ChaosURLProtocol.setHandler { request in
            (chaosResponse(request), Data(#"{"translation":42}"#.utf8))
        }
        do {
            _ = try await api.translateText(translateRequest())
            XCTFail("Expected decodingFailed for wrong field type")
        } catch {
            assertAPIError(error, equals: .decodingFailed)
        }

        ChaosURLProtocol.setHandler { request in
            (chaosResponse(request), Data())
        }
        do {
            _ = try await api.translateText(translateRequest())
            XCTFail("Expected decodingFailed for empty body")
        } catch {
            assertAPIError(error, equals: .decodingFailed)
        }

        ChaosURLProtocol.setHandler { request in
            (chaosResponse(request), Data(#"{"providers":"not-an-object"}"#.utf8))
        }
        do {
            _ = try await api.fetchLiveCapabilities()
            XCTFail("Expected decodingFailed for malformed capabilities")
        } catch {
            assertAPIError(error, equals: .decodingFailed)
        }

        for malformedTTS in [#"{"audioBase64":"!!!"}"#, #"{"audioBase64":""}"#] {
            ChaosURLProtocol.setHandler { request in
                (chaosResponse(request), Data(malformedTTS.utf8))
            }
            do {
                _ = try await api.fetchTTSAudio(ttsRequest())
                XCTFail("Expected decodingFailed for malformed TTS audio")
            } catch {
                assertAPIError(error, equals: .decodingFailed)
            }
        }

        ChaosURLProtocol.setHandler { request in
            (chaosResponse(request), Data("not-json".utf8))
        }
        do {
            try await api.clearWalkieMessages(roomCode: "KH7M4P", memberToken: "tok")
            XCTFail("Expected decodingFailed for malformed clear response")
        } catch {
            assertAPIError(error, equals: .decodingFailed)
        }

        ChaosURLProtocol.setHandler { request in
            (chaosResponse(request), Data(#"{"room":{"name":"Missing code"},"slot":"creator"}"#.utf8))
        }
        do {
            _ = try await api.createWalkieRoom(
                deviceId: "dev_1234567890",
                displayName: "Alex",
                roomName: "Room",
                lang: .en,
                uiLocale: .en,
                gender: .male,
                tone: .couple,
                partnerLanguage: .en
            )
            XCTFail("Expected decodingFailed for missing roomCode")
        } catch {
            assertAPIError(error, equals: .decodingFailed)
        }
    }

    func testHTTPErrorPayloadsAndRetryAfterAreMappedDeterministically() async {
        ChaosURLProtocol.setHandler { request in
            (chaosResponse(request, status: 401), Data("<html>".utf8))
        }
        do {
            _ = try await api.fetchLiveCapabilities()
            XCTFail("Expected unauthorized")
        } catch {
            assertAPIError(error, equals: .unauthorized(nil))
        }

        ChaosURLProtocol.setHandler { request in
            (chaosResponse(request, status: 403), Data("<html>".utf8))
        }
        do {
            _ = try await api.fetchLiveCapabilities()
            XCTFail("Expected 403")
        } catch {
            assertAPIError(
                error,
                equals: .httpStatus(403, "Access forbidden (403). Check your server credentials or room access.")
            )
        }

        let throttledCalls = OSAllocatedUnfairLock<Int>(initialState: 0)
        ChaosURLProtocol.setHandler { request in
            throttledCalls.withLock { $0 += 1 }
            return (
                chaosResponse(request, status: 429, headers: ["Retry-After": "15"]),
                Data(#"{"error":"Slow down"}"#.utf8)
            )
        }
        do {
            _ = try await api.fetchLiveCapabilities()
            XCTFail("Expected 429")
        } catch {
            assertAPIError(error, equals: .httpStatus(429, "Slow down (retry after 15s)"))
        }
        XCTAssertEqual(throttledCalls.withLock { $0 }, 1)

        ChaosURLProtocol.setHandler { request in
            (
                chaosResponse(request, status: 429, headers: ["Retry-After": "not-a-number"]),
                Data(#"{"error":"  ","detail":""}"#.utf8)
            )
        }
        do {
            _ = try await api.fetchLiveCapabilities()
            XCTFail("Expected 429 fallback")
        } catch {
            assertAPIError(
                error,
                equals: .httpStatus(429, "Rate limit exceeded (429). Please wait a moment and try again.")
            )
        }

        ChaosURLProtocol.setHandler { request in
            (
                chaosResponse(request, status: 429, headers: ["Retry-After": "0"]),
                Data()
            )
        }
        do {
            _ = try await api.fetchLiveCapabilities()
            XCTFail("Expected 429 fallback")
        } catch {
            assertAPIError(
                error,
                equals: .httpStatus(429, "Rate limit exceeded (429). Please wait a moment and try again.")
            )
        }

        ChaosURLProtocol.setHandler { request in
            (chaosResponse(request, status: 500), Data("<html>upstream</html>".utf8))
        }
        do {
            _ = try await api.translateText(translateRequest())
            XCTFail("Expected 500")
        } catch {
            assertAPIError(
                error,
                equals: .httpStatus(500, "Translation server unavailable (HTTP 500).")
            )
        }

        ChaosURLProtocol.setHandler { request in
            (
                chaosResponse(request, status: 422),
                Data(#"{"error":"Translation was withheld."}"#.utf8)
            )
        }
        do {
            _ = try await api.translateText(translateRequest())
            XCTFail("Expected 422")
        } catch {
            assertAPIError(error, equals: .httpStatus(422, "Translation was withheld."))
        }
    }

    func testInvalidWalkiePathSegmentsFailBeforeNetworkIO() async {
        let calls = OSAllocatedUnfairLock<Int>(initialState: 0)
        ChaosURLProtocol.setHandler { request in
            calls.withLock { $0 += 1 }
            return contractResponse(for: request)
        }

        do {
            _ = try await api.joinWalkieRoom(
                roomCode: "   ",
                deviceId: "dev_1234567890",
                memberToken: nil,
                displayName: "May",
                lang: .th,
                uiLocale: .th,
                gender: .female
            )
            XCTFail("Expected invalidBaseURL")
        } catch {
            assertAPIError(error, equals: .invalidBaseURL)
        }

        do {
            _ = try await api.correctWalkieMessage(
                roomCode: "KH7M4P",
                messageId: "   ",
                memberToken: "tok",
                originalText: "Hi",
                translatedText: "สวัสดี",
                phonetic: ""
            )
            XCTFail("Expected invalidBaseURL")
        } catch {
            assertAPIError(error, equals: .invalidBaseURL)
        }

        do {
            try await api.clearWalkieMessages(roomCode: "", memberToken: "tok")
            XCTFail("Expected invalidBaseURL")
        } catch {
            assertAPIError(error, equals: .invalidBaseURL)
        }

        XCTAssertEqual(calls.withLock { $0 }, 0)
    }

    func testAuthStrippingRedirectDelegateDropsCredentialsAcrossOrigins() {
        let base = URL(string: "https://proxy.example.com/khuu/api/health")!
        XCTAssertFalse(
            AuthStrippingRedirectDelegate.shouldStripAuthHeaders(
                from: base,
                to: URL(string: "https://proxy.example.com/other/path")!
            )
        )
        XCTAssertFalse(
            AuthStrippingRedirectDelegate.shouldStripAuthHeaders(
                from: base,
                to: URL(string: "https://proxy.example.com:443/other")!
            )
        )
        XCTAssertTrue(
            AuthStrippingRedirectDelegate.shouldStripAuthHeaders(
                from: base,
                to: URL(string: "http://proxy.example.com/khuu/api/health")!
            )
        )
        XCTAssertTrue(
            AuthStrippingRedirectDelegate.shouldStripAuthHeaders(
                from: base,
                to: URL(string: "https://evil.example.com/khuu/api/health")!
            )
        )
        XCTAssertTrue(
            AuthStrippingRedirectDelegate.shouldStripAuthHeaders(
                from: base,
                to: URL(string: "https://proxy.example.com:8443/khuu/api/health")!
            )
        )
        XCTAssertTrue(
            AuthStrippingRedirectDelegate.shouldStripAuthHeaders(
                from: nil,
                to: URL(string: "https://proxy.example.com/other")!
            )
        )
        XCTAssertTrue(
            AuthStrippingRedirectDelegate.shouldStripAuthHeaders(
                from: base,
                to: nil
            )
        )
    }

    // MARK: - Deterministic WebSocket policy/failure-callback tests

    func testReconnectBackoffClampsJitterAndRetryPolicyBoundaries() {
        XCTAssertEqual(LiveWebSocketClient.reconnectBackoffSeconds(attempt: 0, jitterFactor: 1), 1.6, accuracy: 0.001)
        XCTAssertEqual(LiveWebSocketClient.reconnectBackoffSeconds(attempt: 1, jitterFactor: 1), 1.6, accuracy: 0.001)
        XCTAssertEqual(LiveWebSocketClient.reconnectBackoffSeconds(attempt: 5, jitterFactor: 1), 10.48576, accuracy: 0.001)
        XCTAssertEqual(LiveWebSocketClient.reconnectBackoffSeconds(attempt: 6, jitterFactor: 1), 12.0, accuracy: 0.001)
        XCTAssertEqual(LiveWebSocketClient.reconnectBackoffSeconds(attempt: 1, jitterFactor: 0), 0.8, accuracy: 0.001)
        XCTAssertEqual(LiveWebSocketClient.reconnectBackoffSeconds(attempt: 1, jitterFactor: -10), 0.8, accuracy: 0.001)
        XCTAssertEqual(LiveWebSocketClient.reconnectBackoffSeconds(attempt: 1, jitterFactor: 10), 2.4, accuracy: 0.001)

        XCTAssertEqual(WalkieWebSocketClient.reconnectBackoffSeconds(attempt: 0, jitterFactor: 1), 1.6, accuracy: 0.001)
        XCTAssertEqual(WalkieWebSocketClient.reconnectBackoffSeconds(attempt: 5, jitterFactor: 1), 10.48576, accuracy: 0.001)
        XCTAssertEqual(WalkieWebSocketClient.reconnectBackoffSeconds(attempt: 6, jitterFactor: 1), 15.0, accuracy: 0.001)
        XCTAssertEqual(WalkieWebSocketClient.reconnectBackoffSeconds(attempt: 10, jitterFactor: 0), 7.5, accuracy: 0.001)
        XCTAssertEqual(WalkieWebSocketClient.reconnectBackoffSeconds(attempt: 1, jitterFactor: 10), 2.4, accuracy: 0.001)

        let negativeAttempt = WalkieWebSocketClient.autoReconnectPolicy(attempt: -3, maxAttempts: 8)
        XCTAssertTrue(negativeAttempt.shouldRetry)
        XCTAssertFalse(negativeAttempt.exhausted)
        XCTAssertFalse(negativeAttempt.closesPermanently)

        let zeroAttempt = WalkieWebSocketClient.autoReconnectPolicy(attempt: 0, maxAttempts: 8)
        XCTAssertTrue(zeroAttempt.shouldRetry)

        let beforeLimit = WalkieWebSocketClient.autoReconnectPolicy(attempt: 7, maxAttempts: 8)
        XCTAssertTrue(beforeLimit.shouldRetry)
        XCTAssertFalse(beforeLimit.exhausted)

        let atLimit = WalkieWebSocketClient.autoReconnectPolicy(attempt: 8, maxAttempts: 8)
        XCTAssertFalse(atLimit.shouldRetry)
        XCTAssertTrue(atLimit.exhausted)
        XCTAssertFalse(atLimit.closesPermanently)

        let pastLimit = WalkieWebSocketClient.autoReconnectPolicy(attempt: 9, maxAttempts: 8)
        XCTAssertFalse(pastLimit.shouldRetry)
        XCTAssertTrue(pastLimit.exhausted)

        let zeroMax = WalkieWebSocketClient.autoReconnectPolicy(attempt: 0, maxAttempts: 0)
        XCTAssertFalse(zeroMax.shouldRetry)
        XCTAssertTrue(zeroMax.exhausted)
    }

    func testWebSocketClientsEmitFailureCallbacksWithoutRealSockets() {
        let service = "ee.personal.khuu.tests.wschaos.\(UUID().uuidString)"
        let keychain = KeychainStore.inMemory(service: service)
        defer { keychain.delete(for: .serverBaseURL) }
        try? keychain.saveString("ftp://invalid-scheme.example", for: .serverBaseURL)

        let live = LiveWebSocketClient(keychain: keychain)
        let reasons = OSAllocatedUnfairLock<[String?]>(initialState: [])
        live.onDisconnected = { reason in
            reasons.withLock { $0.append(reason) }
        }
        live.connect(options: makeLiveOptions())
        live.connect(options: makeLiveOptions())
        XCTAssertEqual(reasons.withLock { $0 }, ["Invalid server URL.", "Invalid server URL."])

        let walkie = WalkieWebSocketClient(keychain: keychain)
        let states = OSAllocatedUnfairLock<[WalkieWSConnectionState]>(initialState: [])
        walkie.onStateChange = { state in
            states.withLock { $0.append(state) }
        }
        walkie.disconnect()
        XCTAssertEqual(states.withLock { $0 }, [.disconnected])
    }
}
