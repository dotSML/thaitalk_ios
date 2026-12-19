import Foundation
import Testing
@testable import KhuuCore

@Suite("KhuuURLBuilder hardening")
struct URLBuilderTests {
    @Test("Path segment encoding rejects dot and dot-dot segments")
    func rejectsDotSegments() {
        #expect(KhuuURLBuilder.encodePathSegment(".") == nil)
        #expect(KhuuURLBuilder.encodePathSegment("..") == nil)
        #expect(KhuuURLBuilder.encodePathSegment(" . ") == nil)
        #expect(KhuuURLBuilder.encodePathSegment("%2e") == nil)
        #expect(KhuuURLBuilder.encodePathSegment("%2e%2e") == nil)
        #expect(KhuuURLBuilder.encodePathSegment(".%2e") == nil)
        #expect(KhuuURLBuilder.encodePathSegment("") == nil)
        #expect(KhuuURLBuilder.encodePathSegment("   ") == nil)
    }

    @Test("Path segment encoding preserves ordinary ids and encodes traversal payloads")
    func encodesOrdinarySegments() {
        #expect(KhuuURLBuilder.encodePathSegment("msg_c_1765860025000_ab12") == "msg_c_1765860025000_ab12")
        #expect(KhuuURLBuilder.encodePathSegment("a.b~c-d") == "a.b~c-d")
        #expect(KhuuURLBuilder.encodePathSegment("../admin?x=1") == "..%2Fadmin%3Fx%3D1")
        #expect(KhuuURLBuilder.encodePathSegment("KH7M4P") == "KH7M4P")
    }

    @Test("Base URL normalization rejects dot/empty path segments and preserves safe subpaths")
    func rejectsUnsafeBasePaths() {
        #expect(
            KhuuURLBuilder.normalizeBaseURLString("HTTPS://khuu.sml.ee/sub/path///#frag")
                == "https://khuu.sml.ee/sub/path"
        )
        #expect(KhuuURLBuilder.normalizeBaseURLString("khuu.sml.ee") == "https://khuu.sml.ee")
        #expect(KhuuURLBuilder.normalizeBaseURLString("https://khuu.sml.ee/a/../b") == nil)
        #expect(KhuuURLBuilder.normalizeBaseURLString("https://khuu.sml.ee/./a") == nil)
        #expect(KhuuURLBuilder.normalizeBaseURLString("https://khuu.sml.ee/a/%2e%2e/b") == nil)
        #expect(KhuuURLBuilder.normalizeBaseURLString("https://khuu.sml.ee/a//b") == nil)
        #expect(KhuuURLBuilder.normalizeBaseURLString("https://khuu.sml.ee/a/..") == nil)
    }

    @Test("HTTP/WS builders reject dot and empty path segments")
    func buildersRejectUnsafePaths() {
        #expect(
            KhuuURLBuilder.buildHTTPURL(baseURLString: "https://khuu.sml.ee/khuu/", path: "/api/health")?.absoluteString
                == "https://khuu.sml.ee/khuu/api/health"
        )
        #expect(
            KhuuURLBuilder.buildWebSocketURL(
                baseURLString: "HTTP://khuu.local:8080/proxy/",
                path: "/ws/walkie",
                queryItems: [URLQueryItem(name: "room", value: "KH7M4P")]
            )?.absoluteString == "ws://khuu.local:8080/proxy/ws/walkie?room=KH7M4P"
        )

        for badPath in ["/../admin", "/api/./health", "/api//health", "/api/%2e%2e/x", "/api/.%2e/x"] {
            #expect(
                KhuuURLBuilder.buildHTTPURL(baseURLString: "https://khuu.sml.ee", path: badPath) == nil,
                "expected HTTP path rejection for \(badPath)"
            )
            #expect(
                KhuuURLBuilder.buildHTTPURL(baseURLString: "https://khuu.sml.ee", percentEncodedPath: badPath) == nil,
                "expected percent-encoded HTTP path rejection for \(badPath)"
            )
            #expect(
                KhuuURLBuilder.buildWebSocketURL(baseURLString: "https://khuu.sml.ee", path: badPath) == nil,
                "expected WS path rejection for \(badPath)"
            )
        }
        #expect(KhuuURLBuilder.buildHTTPURL(baseURLString: "https://khuu.sml.ee", path: "") == nil)
        #expect(KhuuURLBuilder.buildWebSocketURL(baseURLString: "https://khuu.sml.ee", path: "") == nil)
    }
}
