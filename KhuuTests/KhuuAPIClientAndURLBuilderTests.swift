import KhuuCore
import Foundation
import XCTest
import os
@testable import Khuu

private final class MockURLProtocol: URLProtocol, @unchecked Sendable {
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

final class KhuuAPIClientAndURLBuilderTests: XCTestCase {
    private var keychain: KeychainStore!
    private var api: KhuuAPIClient!
    private var serviceName: String!

    override func setUp() {
        super.setUp()
        serviceName = "ee.personal.khuu.tests.api.\(UUID().uuidString)"
        keychain = KeychainStore.inMemory(service: serviceName)
        try? keychain.saveString("https://proxy.example.com/khuu/", for: .serverBaseURL)
        try? keychain.saveString("  secret-bearer-token  ", for: .backendAPIToken)

        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [MockURLProtocol.self]
        let session = URLSession(configuration: cfg)
        api = KhuuAPIClient(keychain: keychain, session: session)
    }

    override func tearDown() {
        MockURLProtocol.setHandler(nil)
        keychain.delete(for: .serverBaseURL)
        keychain.delete(for: .backendAPIToken)
        super.tearDown()
    }

    // MARK: - KhuuURLBuilder Tests

    func testURLBuilderNormalizesSchemePreservesSubpathAndStripsSlashesAndFragment() {
        XCTAssertEqual(
            KhuuURLBuilder.normalizeBaseURLString("khuu.sml.ee"),
            "https://khuu.sml.ee"
        )
        XCTAssertEqual(
            KhuuURLBuilder.normalizeBaseURLString("HTTPS://khuu.sml.ee/sub/path///#frag"),
            "https://khuu.sml.ee/sub/path"
        )
        XCTAssertEqual(
            KhuuURLBuilder.normalizeBaseURLString("HTTP://192.168.1.10:3000/khuu/"),
            "http://192.168.1.10:3000/khuu"
        )

        // Reject invalid schemes, empty hosts, and whitespace
        XCTAssertNil(KhuuURLBuilder.normalizeBaseURLString(""))
        XCTAssertNil(KhuuURLBuilder.normalizeBaseURLString("   "))
        XCTAssertNil(KhuuURLBuilder.normalizeBaseURLString("ftp://khuu.sml.ee"))
        XCTAssertNil(KhuuURLBuilder.normalizeBaseURLString("javascript:alert(1)"))
        XCTAssertNil(KhuuURLBuilder.normalizeBaseURLString("https:///only-path"))
        XCTAssertNil(KhuuURLBuilder.normalizeBaseURLString("https://bad host.com"))

        // Subpath preserved for HTTP and WS URLs
        let httpURL = KhuuURLBuilder.buildHTTPURL(baseURLString: "https://khuu.sml.ee/khuu/", path: "/api/health")
        XCTAssertEqual(httpURL?.absoluteString, "https://khuu.sml.ee/khuu/api/health")

        let wsURL = KhuuURLBuilder.buildWebSocketURL(
            baseURLString: "HTTP://khuu.local:8080/proxy/",
            path: "/ws/walkie",
            queryItems: [URLQueryItem(name: "room", value: "KH7M4P")]
        )
        XCTAssertEqual(wsURL?.absoluteString, "ws://khuu.local:8080/proxy/ws/walkie?room=KH7M4P")

        // Path segment encoding blocks traversal characters
        XCTAssertEqual(KhuuURLBuilder.encodePathSegment("../admin?x=1"), "..%2Fadmin%3Fx%3D1")
        XCTAssertNil(KhuuURLBuilder.encodePathSegment(""))
        XCTAssertNil(KhuuURLBuilder.encodePathSegment("   "))
    }

    // MARK: - KhuuAPIClient Request / Response / Error Tests

    func testAPIClientAttachesTrimmedBearerAndWalkieHeadersAndPreservesSubpath() async throws {
        let captured = OSAllocatedUnfairLock<URLRequest?>(initialState: nil)
        MockURLProtocol.setHandler { req in
            captured.withLock { $0 = req }
            let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
            let body = Data(#"{"translation":"สวัสดี","phonetic":"sa-wat-di","alternatives":[]}"#.utf8)
            return (resp, body)
        }

        let res = try await api.translateText(
            TranslateRequestDTO(
                text: "Hello",
                sourceLang: .en,
                targetLang: .th,
                partnerLanguage: .en,
                tone: .couple,
                speakerGender: .male
            ),
            walkieToken: "  walkie-tok-123  "
        )
        XCTAssertEqual(res.translation, "สวัสดี")
        let req = try XCTUnwrap(captured.withLock { $0 })
        XCTAssertEqual(req.url?.absoluteString, "https://proxy.example.com/khuu/api/translate")
        XCTAssertEqual(req.value(forHTTPHeaderField: "Authorization"), "Bearer secret-bearer-token")
        XCTAssertEqual(req.value(forHTTPHeaderField: "X-Walkie-Token"), "walkie-tok-123")
    }

    func testEmptyBaseURLOverrideThrowsInvalidBaseURL() async {
        do {
            _ = try await api.checkHealth(baseURLOverride: "   ")
            XCTFail("Expected invalidBaseURL")
        } catch let err as KhuuAPIError {
            XCTAssertEqual(err, .invalidBaseURL)
        } catch {
            XCTFail("Unexpected error: \(error)")
        }
    }

    func testStatusErrorParsing401_403_429RetryAfter_500() async {
        // 401 preserves custom server error message
        MockURLProtocol.setHandler { req in
            let resp = HTTPURLResponse(url: req.url!, statusCode: 401, httpVersion: nil, headerFields: nil)!
            return (resp, Data(#"{"message":"Token expired"}"#.utf8))
        }
        do {
            _ = try await api.fetchLiveCapabilities()
            XCTFail("Expected 401")
        } catch let KhuuAPIError.unauthorized(msg) {
            XCTAssertEqual(msg, "Token expired")
        } catch {
            XCTFail("Unexpected error: \(error)")
        }

        // 429 parses Retry-After and detail fallback
        MockURLProtocol.setHandler { req in
            let resp = HTTPURLResponse(
                url: req.url!,
                statusCode: 429,
                httpVersion: nil,
                headerFields: ["Retry-After": "15"]
            )!
            return (resp, Data(#"{"error":"  ","detail":"Slow down"}"#.utf8))
        }
        do {
            _ = try await api.fetchLiveCapabilities()
            XCTFail("Expected 429")
        } catch let KhuuAPIError.httpStatus(code, msg) {
            XCTAssertEqual(code, 429)
            XCTAssertTrue(msg.contains("Slow down"))
            XCTAssertTrue(msg.contains("15s"))
        } catch {
            XCTFail("Unexpected error: \(error)")
        }

        // 403 default message when body is empty
        MockURLProtocol.setHandler { req in
            let resp = HTTPURLResponse(url: req.url!, statusCode: 403, httpVersion: nil, headerFields: nil)!
            return (resp, Data())
        }
        do {
            _ = try await api.fetchLiveCapabilities()
            XCTFail("Expected 403")
        } catch let KhuuAPIError.httpStatus(code, msg) {
            XCTAssertEqual(code, 403)
            XCTAssertTrue(msg.contains("403"))
        } catch {
            XCTFail("Unexpected error: \(error)")
        }
    }

    func testCancelledRequestRethrowsCancellationErrorNotTransport() async {
        MockURLProtocol.setHandler { _ in
            throw URLError(.cancelled)
        }
        do {
            _ = try await api.checkHealth()
            XCTFail("Expected CancellationError")
        } catch is CancellationError {
            // Expected!
        } catch {
            XCTFail("Expected CancellationError, got \(error)")
        }
    }

    func testFetchTTSAudioDecodesWithWhitespaceAndPreservesMimeType() async throws {
        let rawAudio = Data([0x52, 0x49, 0x46, 0x46, 0x01, 0x02, 0x03, 0x04])
        let b64WithNewlines = rawAudio.base64EncodedString() + "\n "
        MockURLProtocol.setHandler { req in
            let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
            let json = #"{"audioBase64":"\#(b64WithNewlines.replacingOccurrences(of: "\n", with: "\\n"))","mimeType":"audio/wav"}"#
            return (resp, Data(json.utf8))
        }
        let result = try await api.fetchTTSAudio(
            TTSRequestDTO(text: "Hi", targetLang: .th, tone: .couple, voiceGender: .male, slow: false)
        )
        XCTAssertEqual(result.data, rawAudio)
        XCTAssertEqual(result.mimeType, "audio/wav")
    }

    func testClearWalkieMessagesAccepts204AndRejectsOkFalse() async throws {
        MockURLProtocol.setHandler { req in
            XCTAssertEqual(req.httpMethod, "DELETE")
            let resp = HTTPURLResponse(url: req.url!, statusCode: 204, httpVersion: nil, headerFields: nil)!
            return (resp, Data())
        }
        try await api.clearWalkieMessages(roomCode: "KH7M4P", memberToken: "tok")

        MockURLProtocol.setHandler { req in
            let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
            return (resp, Data(#"{"ok":false}"#.utf8))
        }
        do {
            try await api.clearWalkieMessages(roomCode: "KH7M4P", memberToken: "tok")
            XCTFail("Expected error on ok=false")
        } catch let KhuuAPIError.httpStatus(code, _) {
            XCTAssertEqual(code, 200)
        }
    }
}
