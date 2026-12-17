import Foundation

/// Shared URL normalization and safe REST/WebSocket URL construction for Khuu.
public enum KhuuURLBuilder {
    private static let pathSegmentAllowedCharacters: CharacterSet = {
        var set = CharacterSet.alphanumerics
        set.insert(charactersIn: "-._~")
        return set
    }()

    /// Strictly percent-encodes a single URL path segment (RFC 3986 unreserved characters only).
    /// Rejects empty or whitespace-only segments.
    public static func encodePathSegment(_ raw: String) -> String? {
        guard !raw.isEmpty else { return nil }
        guard !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        return raw.addingPercentEncoding(withAllowedCharacters: pathSegmentAllowedCharacters)
    }

    /// Normalizes a user-entered or saved HTTP(S) base URL string.
    /// - Lowercases scheme (`http`/`https`; also maps `ws` -> `http`, `wss` -> `https`).
    /// - Optionally defaults bare hostnames (e.g. `khuu.sml.ee`) to `https://`.
    /// - Requires a valid non-empty host.
    /// - Preserves reverse-proxy subpaths (e.g. `/khuu`) while stripping all trailing `/`.
    /// - Clears query and fragment components.
    public static func normalizeBaseURLString(_ raw: String, allowBareHost: Bool = true) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        guard trimmed.rangeOfCharacter(from: .whitespacesAndNewlines) == nil else { return nil }

        let candidate: String
        if trimmed.contains("://") {
            candidate = trimmed
        } else {
            guard allowBareHost else { return nil }
            // Reject non-HTTP scheme prefixes such as "javascript:alert(1)" or "mailto:a@b"
            if let colonIdx = trimmed.firstIndex(of: ":") {
                let afterColon = trimmed[trimmed.index(after: colonIdx)...]
                let hostPortPart = afterColon.prefix(while: { $0 != "/" && $0 != "?" && $0 != "#" })
                if hostPortPart.isEmpty || !hostPortPart.allSatisfy(\.isASCII) || !hostPortPart.allSatisfy(\.isNumber) {
                    return nil
                }
            }
            candidate = "https://\(trimmed)"
        }

        guard var comps = URLComponents(string: candidate) else { return nil }
        guard let rawScheme = comps.scheme?.lowercased() else { return nil }
        switch rawScheme {
        case "http", "ws":
            comps.scheme = "http"
        case "https", "wss":
            comps.scheme = "https"
        default:
            return nil
        }

        guard let host = comps.host, !host.isEmpty else { return nil }
        guard host.rangeOfCharacter(from: .whitespacesAndNewlines) == nil else { return nil }

        // Never allow embedded credentials to survive normalization or be echoed into logs.
        comps.user = nil
        comps.password = nil
        comps.query = nil
        comps.fragment = nil
        comps.percentEncodedPath = stripTrailingSlashes(comps.percentEncodedPath)
        return comps.url?.absoluteString
    }

    /// Builds an HTTP(S) URL for a plain endpoint path (e.g. `"/api/health"`), preserving any base subpath.
    public static func buildHTTPURL(
        baseURLString: String,
        path: String,
        queryItems: [URLQueryItem]? = nil
    ) -> URL? {
        buildHTTPURL(baseURLString: baseURLString, percentEncodedPath: path, queryItems: queryItems)
    }

    /// Builds an HTTP(S) URL from an already percent-encoded endpoint path, preserving any base subpath.
    public static func buildHTTPURL(
        baseURLString: String,
        percentEncodedPath: String,
        queryItems: [URLQueryItem]? = nil
    ) -> URL? {
        guard let normalizedBase = normalizeBaseURLString(baseURLString, allowBareHost: false),
              var comps = URLComponents(string: normalizedBase) else {
            return nil
        }
        let basePath = stripTrailingSlashes(comps.percentEncodedPath)
        let suffix = percentEncodedPath.hasPrefix("/") ? percentEncodedPath : "/\(percentEncodedPath)"
        comps.percentEncodedPath = basePath + suffix
        comps.queryItems = (queryItems?.isEmpty == false) ? queryItems : nil
        comps.fragment = nil
        return comps.url
    }

    /// Builds a `ws://` or `wss://` URL from an HTTP(S)/WS(S) base URL, preserving any reverse-proxy subpath.
    public static func buildWebSocketURL(
        baseURLString: String,
        path: String,
        queryItems: [URLQueryItem] = []
    ) -> URL? {
        guard let normalized = normalizeBaseURLString(baseURLString, allowBareHost: true),
              var comps = URLComponents(string: normalized),
              let rawScheme = comps.scheme?.lowercased(),
              let host = comps.host, !host.isEmpty else {
            return nil
        }
        comps.user = nil
        comps.password = nil

        switch rawScheme {
        case "http", "ws":
            comps.scheme = "ws"
        case "https", "wss":
            comps.scheme = "wss"
        default:
            return nil
        }

        let basePath = stripTrailingSlashes(comps.percentEncodedPath)
        let suffix = path.hasPrefix("/") ? path : "/\(path)"
        comps.percentEncodedPath = basePath + suffix
        comps.queryItems = queryItems.isEmpty ? nil : queryItems
        comps.fragment = nil
        return comps.url
    }

    private static func stripTrailingSlashes(_ path: String) -> String {
        var result = path
        while result.hasSuffix("/") {
            result.removeLast()
        }
        return result
    }
}
