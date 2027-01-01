import Foundation
import KhuuCore
import XCTest
import os
@testable import Khuu

final class BangkokAPIClientTests: XCTestCase {
    private final class StubURLProtocol: URLProtocol, @unchecked Sendable {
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
                client?.urlProtocol(self, didFailWithError: URLError(.badURL))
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

    private func makeClient(token: String = "shared-khuu-token") -> BangkokAPIClient {
        let keychain = KeychainStore.inMemory(service: "bangkok-api-tests-\(UUID().uuidString)")
        try? keychain.saveString("https://bangkok-test.local", for: .bangkokBaseURL)
        try? keychain.saveString(token, for: .backendAPIToken)
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubURLProtocol.self]
        let session = URLSession(configuration: config)
        return BangkokAPIClient(keychain: keychain, session: session)
    }

    override func tearDown() {
        StubURLProtocol.setHandler(nil)
        super.tearDown()
    }

    func testPingDoesNotSendAuthHeaderAndDecodesVersion() async throws {
        StubURLProtocol.setHandler { req in
            XCTAssertNil(req.value(forHTTPHeaderField: "Authorization"))
            XCTAssertEqual(req.url?.path, "/api/ping")
            let data = Data(#"{"status":"ok","version":"5.2.0+abc1234"}"#.utf8)
            return (HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, data)
        }

        let client = makeClient()
        let ping = try await client.ping()
        XCTAssertTrue(ping.isOk)
        XCTAssertEqual(ping.version, "5.2.0+abc1234")
    }

    func testProtectedEndpointsAttachSharedBearerTokenAndMapErrors() async throws {
        StubURLProtocol.setHandler { req in
            XCTAssertEqual(req.value(forHTTPHeaderField: "Authorization"), "Bearer shared-khuu-token")
            XCTAssertEqual(req.url?.path, "/api/auth")
            let data = Data(#"{"authenticated":true,"username":"sten","role":"ADMIN"}"#.utf8)
            return (HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, data)
        }

        let client = makeClient()
        let status = try await client.fetchAuthStatus()
        XCTAssertTrue(status.authenticated)
        XCTAssertEqual(status.username, "sten")
        XCTAssertTrue(status.isAdmin)

        StubURLProtocol.setHandler { req in
            let data = Data(#"{"error":"Invalid token"}"#.utf8)
            return (HTTPURLResponse(url: req.url!, statusCode: 401, httpVersion: nil, headerFields: nil)!, data)
        }
        do {
            _ = try await client.fetchHistory()
            XCTFail("Expected unauthorized")
        } catch let error as BangkokAPIError {
            XCTAssertEqual(error, .unauthorized("Invalid token"))
        }

        StubURLProtocol.setHandler { req in
            return (HTTPURLResponse(url: req.url!, statusCode: 429, httpVersion: nil, headerFields: nil)!, Data())
        }
        do {
            _ = try await client.fetchModelStats(range: .month)
            XCTFail("Expected rateLimited")
        } catch let error as BangkokAPIError {
            XCTAssertEqual(error, .rateLimited)
        }
    }
}
