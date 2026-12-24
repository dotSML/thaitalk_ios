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

    @Test("Base URL normalization strips embedded credentials and maps ws/wss schemes")
    func stripsCredentialsAndMapsWebSocketSchemes() {
        #expect(
            KhuuURLBuilder.normalizeBaseURLString("https://user:pass@khuu.sml.ee/khuu/?x=1#frag")
                == "https://khuu.sml.ee/khuu"
        )
        #expect(
            KhuuURLBuilder.normalizeBaseURLString("http://token@khuu.sml.ee")
                == "http://khuu.sml.ee"
        )
        #expect(
            KhuuURLBuilder.normalizeBaseURLString("ws://khuu.local:8080/khuu/")
                == "http://khuu.local:8080/khuu"
        )
        #expect(
            KhuuURLBuilder.normalizeBaseURLString("WSS://khuu.local/proxy")
                == "https://khuu.local/proxy"
        )
        #expect(
            KhuuURLBuilder.normalizeBaseURLString("wss://u:p@khuu.local/proxy?q=1")
                == "https://khuu.local/proxy"
        )
        // Non-HTTP schemes with an authority are rejected.
        for raw in ["ftp://khuu.local", "file://localhost/tmp", "javascript://x"] {
            #expect(KhuuURLBuilder.normalizeBaseURLString(raw) == nil, "\(raw)")
        }
    }

    @Test("Bare host colon-port grammar accepts numeric ports and rejects malformed suffixes")
    func bareHostColonPortGrammar() {
        #expect(
            KhuuURLBuilder.normalizeBaseURLString("khuu.local:8080")
                == "https://khuu.local:8080"
        )
        #expect(
            KhuuURLBuilder.normalizeBaseURLString("khuu.local:8080/khuu/")
                == "https://khuu.local:8080/khuu"
        )
        #expect(
            KhuuURLBuilder.normalizeBaseURLString("localhost:9000?x=1#frag")
                == "https://localhost:9000"
        )
        let rejected = [
            "khuu.local:abc",
            "khuu.local:",
            "khuu.local:80:90",
            "khuu.local:80a",
            "khuu.local:-1",
            "javascript:alert(1)",
            "mailto:a@b",
            "data:text/plain,hi",
        ]
        for raw in rejected {
            #expect(KhuuURLBuilder.normalizeBaseURLString(raw) == nil, "Expected nil for \(raw)")
            #expect(KhuuURLBuilder.normalizeBaseURLString(raw, allowBareHost: false) == nil)
        }
    }

    @Test("Base URL normalization rejects empty, whitespace, and hostless inputs")
    func rejectsInvalidOrEmptyHosts() {
        for raw in [
            "",
            "   ",
            "\n\t",
            "https://",
            "https:///path",
            "http://?x=1",
            "https://#frag",
            "https://khuu.sml.ee/ path",
            "https:// user@khuu.sml.ee",
            "https://user:pass@/path",
        ] {
            #expect(KhuuURLBuilder.normalizeBaseURLString(raw) == nil, "Expected nil for \(raw)")
        }
        #expect(KhuuURLBuilder.normalizeBaseURLString("https://khuu.sml.ee/a%20b/") == "https://khuu.sml.ee/a%20b")
    }

    @Test("HTTP builder accepts percent-encoded paths without a leading slash and drops empty queries")
    func httpBuilderPercentEncodedPathAndQueries() throws {
        let relative = try #require(
            KhuuURLBuilder.buildHTTPURL(
                baseURLString: "https://khuu.sml.ee/khuu/",
                percentEncodedPath: "api/a%20b"
            )
        )
        #expect(relative.absoluteString == "https://khuu.sml.ee/khuu/api/a%20b")
        #expect(relative.query == nil)

        let emptyQuery = try #require(
            KhuuURLBuilder.buildHTTPURL(
                baseURLString: "https://khuu.sml.ee",
                percentEncodedPath: "/api/health",
                queryItems: []
            )
        )
        #expect(emptyQuery.absoluteString == "https://khuu.sml.ee/api/health")
        #expect(emptyQuery.query == nil)

        let nilQuery = try #require(
            KhuuURLBuilder.buildHTTPURL(
                baseURLString: "https://khuu.sml.ee",
                percentEncodedPath: "api/health",
                queryItems: nil
            )
        )
        #expect(nilQuery.absoluteString == "https://khuu.sml.ee/api/health")

        // Safe path overload continues to require a non-empty validated path.
        #expect(
            KhuuURLBuilder.buildHTTPURL(
                baseURLString: "https://khuu.sml.ee",
                percentEncodedPath: "/api/health",
                queryItems: [URLQueryItem(name: "q", value: "a b")]
            )?.absoluteString == "https://khuu.sml.ee/api/health?q=a%20b"
        )
    }

    @Test("WebSocket builder preserves subpaths, maps schemes, and distinguishes empty queries")
    func webSocketBuilderQueriesAndSchemeMapping() throws {
        let noQuery = try #require(
            KhuuURLBuilder.buildWebSocketURL(
                baseURLString: "wss://khuu.local:9443/proxy/",
                path: "ws/walkie"
            )
        )
        #expect(noQuery.absoluteString == "wss://khuu.local:9443/proxy/ws/walkie")
        #expect(noQuery.query == nil)

        let emptyQuery = try #require(
            KhuuURLBuilder.buildWebSocketURL(
                baseURLString: "ws://khuu.local:8080",
                path: "/ws/walkie",
                queryItems: []
            )
        )
        #expect(emptyQuery.absoluteString == "ws://khuu.local:8080/ws/walkie")
        #expect(emptyQuery.query == nil)

        let withQuery = try #require(
            KhuuURLBuilder.buildWebSocketURL(
                baseURLString: "khuu.local:8080",
                path: "/ws/walkie",
                queryItems: [URLQueryItem(name: "room", value: "KH7M4P")]
            )
        )
        #expect(withQuery.absoluteString == "wss://khuu.local:8080/ws/walkie?room=KH7M4P")

        let httpMapped = try #require(
            KhuuURLBuilder.buildWebSocketURL(
                baseURLString: "http://khuu.local/proxy/",
                path: "/ws"
            )
        )
        #expect(httpMapped.absoluteString == "ws://khuu.local/proxy/ws")
        let httpsMapped = try #require(
            KhuuURLBuilder.buildWebSocketURL(
                baseURLString: "https://khuu.local/proxy",
                path: "/ws"
            )
        )
        #expect(httpsMapped.absoluteString == "wss://khuu.local/proxy/ws")

        // Bare non-HTTP prefixes and hostless bases are rejected.
        for base in ["javascript:alert(1)", "mailto:a@b", "https://", "ftp://khuu.local"] {
            #expect(KhuuURLBuilder.buildWebSocketURL(baseURLString: base, path: "/ws") == nil, "\(base)")
            #expect(KhuuURLBuilder.buildHTTPURL(baseURLString: base, path: "/api") == nil, "\(base)")
        }
    }
}
