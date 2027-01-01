import Foundation
import KhuuCore
import os

public enum BangkokAPIError: LocalizedError, Sendable, Equatable {
    case invalidBaseURL
    case unauthorized(String? = nil)
    case forbidden(String? = nil)
    case rateLimited
    case httpStatus(Int, String)
    case decodingFailed
    case responseTooLarge(Int)
    case transport(String)

    public var errorDescription: String? {
        switch self {
        case .invalidBaseURL:
            return "Invalid Bangkok server URL. Check Server Settings."
        case .unauthorized(let msg):
            if let msg, !msg.isEmpty { return msg }
            return "Bangkok rejected your shared API token (401). Check KHUU_API_TOKEN in Settings."
        case .forbidden(let msg):
            if let msg, !msg.isEmpty { return msg }
            return "Access forbidden (403)."
        case .rateLimited:
            return "Too many requests — please wait a few seconds."
        case .httpStatus(_, let msg):
            return msg
        case .decodingFailed:
            return "Unexpected response format from Bangkok server."
        case .responseTooLarge:
            return "Bangkok response exceeded the allowed size limit."
        case .transport(let msg):
            return msg
        }
    }
}

/// Protocol seam allowing deterministic unit testing of Bangkok stores and ViewModels without network I/O.
public protocol BangkokAPIProviding: Sendable {
    func currentBaseURLString() -> String
    func currentAPIToken() -> String

    func ping(baseURLOverride: String?) async throws -> BangkokPingDTO
    func fetchAuthStatus(baseURLOverride: String?, tokenOverride: String?) async throws -> BangkokAuthStatusDTO

    func fetchAccountSettings() async throws -> [String: BangkokJSONValue]
    func updateAccountSettings(_ payload: [String: BangkokJSONValue]) async throws -> [String: BangkokJSONValue]

    func translate(_ request: BangkokTranslateRequestDTO) async throws -> BangkokTranslateResponseDTO
    func fetchPronunciation(translation: String, direction: BangkokDirection) async throws -> BangkokPronunciationResponseDTO
    func fetchHistory() async throws -> [BangkokHistoryItemDTO]

    func fetchPersonalizationStatus() async throws -> BangkokPersonalizationStatusDTO
    func fetchPersonalizationSchema() async throws -> BangkokPersonalizationSchemaDTO
    func fetchPartners() async throws -> [BangkokPartnerProfileDTO]
    func createPartner(name: String, relationship: String) async throws -> [BangkokPartnerProfileDTO]
    func updatePartner(id: Int, body: BangkokPartnerUpdateRequestDTO) async throws -> [BangkokPartnerProfileDTO]
    func deletePartner(id: Int) async throws -> [BangkokPartnerProfileDTO]
    func fetchGlossary() async throws -> [BangkokGlossaryTermDTO]
    func addGlossaryTerm(_ request: BangkokGlossaryCreateRequestDTO) async throws -> [BangkokGlossaryTermDTO]
    func removeGlossaryTerm(id: Int) async throws -> [BangkokGlossaryTermDTO]

    func fetchPromptTemplates() async throws -> BangkokPromptTemplatesResponseDTO
    func fetchPromptVersions(promptKey: String) async throws -> [BangkokPromptVersionDTO]
    func updatePromptTemplate(promptKey: String, template: String) async throws -> BangkokPromptUpdateResponseDTO

    func fetchModelStats(range: BangkokStatsRange) async throws -> [BangkokModelStatsDTO]
}

public extension BangkokAPIProviding {
    func ping() async throws -> BangkokPingDTO {
        try await ping(baseURLOverride: nil)
    }

    func fetchAuthStatus() async throws -> BangkokAuthStatusDTO {
        try await fetchAuthStatus(baseURLOverride: nil, tokenOverride: nil)
    }
}

/// Async REST client for bangkok-service (`/api/*`) authenticating with the shared `KHUU_API_TOKEN` Bearer token.
public final class BangkokAPIClient: BangkokAPIProviding, @unchecked Sendable {
    public static let defaultBaseURL = "https://bangkok-api.sml.ee"

    private static let logger = Logger(subsystem: "ee.personal.khuu", category: "BangkokAPIClient")
    private static let maxResponseBytes = 4 * 1024 * 1024

    private enum EndpointPaths {
        static let ping = "/api/ping"
        static let auth = "/api/auth"
        static let settings = "/api/auth/settings"
        static let translate = "/api/translate"
        static let pronunciation = "/api/translate/pronunciation"
        static let history = "/api/translate/history"
        static let personalizationStatus = "/api/personalization/status"
        static let personalizationSchema = "/api/personalization/schema"
        static let partners = "/api/personalization/partners"
        static let glossary = "/api/personalization/glossary"
        static let prompts = "/api/translation-prompts"
        static let modelStats = "/api/stats/models"
    }

    private enum EndpointTimeouts {
        static let ping: TimeInterval = 6
        static let auth: TimeInterval = 8
        static let settings: TimeInterval = 10
        static let translate: TimeInterval = 95
        static let pronunciation: TimeInterval = 12
        static let history: TimeInterval = 15
        static let personalization: TimeInterval = 15
        static let prompts: TimeInterval = 15
        static let stats: TimeInterval = 15
    }

    private let keychain: KeychainStore
    private let session: URLSession
    private let ownsSession: Bool
    private let redirectDelegate = AuthStrippingRedirectDelegate()

    public init(keychain: KeychainStore, session: URLSession? = nil) {
        self.keychain = keychain
        if let session {
            self.session = session
            self.ownsSession = false
        } else {
            let config = URLSessionConfiguration.ephemeral
            config.timeoutIntervalForRequest = 30
            config.timeoutIntervalForResource = 100
            config.httpCookieAcceptPolicy = .never
            config.httpShouldSetCookies = false
            config.requestCachePolicy = .reloadIgnoringLocalCacheData
            self.session = URLSession(configuration: config, delegate: redirectDelegate, delegateQueue: nil)
            self.ownsSession = true
        }
    }

    deinit {
        if ownsSession {
            session.invalidateAndCancel()
        }
    }

    public func currentBaseURLString() -> String {
        let raw = keychain.readString(for: .bangkokBaseURL) ?? Self.defaultBaseURL
        return KhuuURLBuilder.normalizeBaseURLString(raw, allowBareHost: true) ?? Self.defaultBaseURL
    }

    public func currentAPIToken() -> String {
        keychain.readString(for: .backendAPIToken)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    }

    // MARK: - Health & Auth

    public func ping(baseURLOverride: String? = nil) async throws -> BangkokPingDTO {
        try await request(
            method: "GET",
            path: EndpointPaths.ping,
            timeout: EndpointTimeouts.ping,
            requiresAuth: false,
            baseURLOverride: baseURLOverride
        )
    }

    public func fetchAuthStatus(
        baseURLOverride: String? = nil,
        tokenOverride: String? = nil
    ) async throws -> BangkokAuthStatusDTO {
        try await request(
            method: "GET",
            path: EndpointPaths.auth,
            timeout: EndpointTimeouts.auth,
            requiresAuth: true,
            baseURLOverride: baseURLOverride,
            tokenOverride: tokenOverride
        )
    }

    // MARK: - Account Settings

    public func fetchAccountSettings() async throws -> [String: BangkokJSONValue] {
        try await request(
            method: "GET",
            path: EndpointPaths.settings,
            timeout: EndpointTimeouts.settings,
            requiresAuth: true
        )
    }

    public func updateAccountSettings(
        _ payload: [String: BangkokJSONValue]
    ) async throws -> [String: BangkokJSONValue] {
        try await request(
            method: "PUT",
            path: EndpointPaths.settings,
            body: payload,
            timeout: EndpointTimeouts.settings,
            requiresAuth: true
        )
    }

    // MARK: - Translation & History

    public func translate(_ requestBody: BangkokTranslateRequestDTO) async throws -> BangkokTranslateResponseDTO {
        try await request(
            method: "POST",
            path: EndpointPaths.translate,
            body: requestBody,
            timeout: EndpointTimeouts.translate,
            requiresAuth: true
        )
    }

    public func fetchPronunciation(
        translation: String,
        direction: BangkokDirection
    ) async throws -> BangkokPronunciationResponseDTO {
        try await request(
            method: "POST",
            path: EndpointPaths.pronunciation,
            body: BangkokPronunciationRequestDTO(translation: translation, direction: direction.rawValue),
            timeout: EndpointTimeouts.pronunciation,
            requiresAuth: true
        )
    }

    public func fetchHistory() async throws -> [BangkokHistoryItemDTO] {
        try await request(
            method: "GET",
            path: EndpointPaths.history,
            timeout: EndpointTimeouts.history,
            requiresAuth: true
        )
    }

    // MARK: - Personalization

    public func fetchPersonalizationStatus() async throws -> BangkokPersonalizationStatusDTO {
        try await request(
            method: "GET",
            path: EndpointPaths.personalizationStatus,
            timeout: EndpointTimeouts.personalization,
            requiresAuth: true
        )
    }

    public func fetchPersonalizationSchema() async throws -> BangkokPersonalizationSchemaDTO {
        try await request(
            method: "GET",
            path: EndpointPaths.personalizationSchema,
            timeout: EndpointTimeouts.personalization,
            requiresAuth: true
        )
    }

    public func fetchPartners() async throws -> [BangkokPartnerProfileDTO] {
        try await request(
            method: "GET",
            path: EndpointPaths.partners,
            timeout: EndpointTimeouts.personalization,
            requiresAuth: true
        )
    }

    public func createPartner(name: String, relationship: String) async throws -> [BangkokPartnerProfileDTO] {
        try await request(
            method: "POST",
            path: EndpointPaths.partners,
            body: BangkokPartnerCreateRequestDTO(name: name, relationship: relationship),
            timeout: EndpointTimeouts.personalization,
            requiresAuth: true
        )
    }

    public func updatePartner(
        id: Int,
        body: BangkokPartnerUpdateRequestDTO
    ) async throws -> [BangkokPartnerProfileDTO] {
        try await request(
            method: "PUT",
            path: "\(EndpointPaths.partners)/\(id)",
            body: body,
            timeout: EndpointTimeouts.personalization,
            requiresAuth: true
        )
    }

    public func deletePartner(id: Int) async throws -> [BangkokPartnerProfileDTO] {
        try await request(
            method: "DELETE",
            path: "\(EndpointPaths.partners)/\(id)",
            timeout: EndpointTimeouts.personalization,
            requiresAuth: true
        )
    }

    public func fetchGlossary() async throws -> [BangkokGlossaryTermDTO] {
        try await request(
            method: "GET",
            path: EndpointPaths.glossary,
            timeout: EndpointTimeouts.personalization,
            requiresAuth: true
        )
    }

    public func addGlossaryTerm(
        _ requestBody: BangkokGlossaryCreateRequestDTO
    ) async throws -> [BangkokGlossaryTermDTO] {
        try await request(
            method: "POST",
            path: EndpointPaths.glossary,
            body: requestBody,
            timeout: EndpointTimeouts.personalization,
            requiresAuth: true
        )
    }

    public func removeGlossaryTerm(id: Int) async throws -> [BangkokGlossaryTermDTO] {
        try await request(
            method: "DELETE",
            path: "\(EndpointPaths.glossary)/\(id)",
            timeout: EndpointTimeouts.personalization,
            requiresAuth: true
        )
    }

    // MARK: - Admin Prompt Templates

    public func fetchPromptTemplates() async throws -> BangkokPromptTemplatesResponseDTO {
        try await request(
            method: "GET",
            path: EndpointPaths.prompts,
            timeout: EndpointTimeouts.prompts,
            requiresAuth: true
        )
    }

    public func fetchPromptVersions(promptKey: String) async throws -> [BangkokPromptVersionDTO] {
        let encodedKey = Self.encodePathSegment(promptKey)
        return try await request(
            method: "GET",
            path: "\(EndpointPaths.prompts)/\(encodedKey)/versions",
            timeout: EndpointTimeouts.prompts,
            requiresAuth: true
        )
    }

    public func updatePromptTemplate(
        promptKey: String,
        template: String
    ) async throws -> BangkokPromptUpdateResponseDTO {
        let encodedKey = Self.encodePathSegment(promptKey)
        return try await request(
            method: "PUT",
            path: "\(EndpointPaths.prompts)/\(encodedKey)",
            body: ["template": template],
            timeout: EndpointTimeouts.prompts,
            requiresAuth: true
        )
    }

    // MARK: - Stats

    public func fetchModelStats(range: BangkokStatsRange) async throws -> [BangkokModelStatsDTO] {
        try await request(
            method: "GET",
            path: EndpointPaths.modelStats,
            queryItems: [URLQueryItem(name: "range", value: range.rawValue)],
            timeout: EndpointTimeouts.stats,
            requiresAuth: true
        )
    }

    // MARK: - Core Transport

    private func buildURL(
        path: String,
        queryItems: [URLQueryItem],
        baseURLOverride: String?
    ) throws -> URL {
        let baseRaw = baseURLOverride ?? currentBaseURLString()
        guard let normalized = KhuuURLBuilder.normalizeBaseURLString(baseRaw, allowBareHost: true),
              var components = URLComponents(string: normalized) else {
            throw BangkokAPIError.invalidBaseURL
        }
        let basePath = components.path.hasSuffix("/") ? String(components.path.dropLast()) : components.path
        components.path = basePath + path
        if !queryItems.isEmpty {
            components.queryItems = queryItems
        }
        guard let url = components.url else {
            throw BangkokAPIError.invalidBaseURL
        }
        return url
    }

    private func request<Response: Decodable>(
        method: String,
        path: String,
        queryItems: [URLQueryItem] = [],
        timeout: TimeInterval,
        requiresAuth: Bool,
        baseURLOverride: String? = nil,
        tokenOverride: String? = nil
    ) async throws -> Response {
        try await performRequest(
            method: method,
            path: path,
            queryItems: queryItems,
            bodyData: nil,
            timeout: timeout,
            requiresAuth: requiresAuth,
            baseURLOverride: baseURLOverride,
            tokenOverride: tokenOverride
        )
    }

    private func request<Body: Encodable, Response: Decodable>(
        method: String,
        path: String,
        queryItems: [URLQueryItem] = [],
        body: Body,
        timeout: TimeInterval,
        requiresAuth: Bool,
        baseURLOverride: String? = nil,
        tokenOverride: String? = nil
    ) async throws -> Response {
        let bodyData: Data
        do {
            bodyData = try JSONEncoder().encode(body)
        } catch {
            throw BangkokAPIError.transport("Failed to encode Bangkok request payload.")
        }
        return try await performRequest(
            method: method,
            path: path,
            queryItems: queryItems,
            bodyData: bodyData,
            timeout: timeout,
            requiresAuth: requiresAuth,
            baseURLOverride: baseURLOverride,
            tokenOverride: tokenOverride
        )
    }

    private func performRequest<Response: Decodable>(
        method: String,
        path: String,
        queryItems: [URLQueryItem],
        bodyData: Data?,
        timeout: TimeInterval,
        requiresAuth: Bool,
        baseURLOverride: String?,
        tokenOverride: String?
    ) async throws -> Response {
        let url = try buildURL(path: path, queryItems: queryItems, baseURLOverride: baseURLOverride)
        var req = URLRequest(url: url, timeoutInterval: timeout)
        req.httpMethod = method
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        if let bodyData {
            req.httpBody = bodyData
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        if requiresAuth {
            let token = (tokenOverride ?? currentAPIToken()).trimmingCharacters(in: .whitespacesAndNewlines)
            if !token.isEmpty {
                req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            }
        }

        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: req)
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            throw BangkokAPIError.transport(error.localizedDescription)
        }

        if data.count > Self.maxResponseBytes {
            throw BangkokAPIError.responseTooLarge(data.count)
        }

        guard let http = response as? HTTPURLResponse else {
            throw BangkokAPIError.transport("Invalid HTTP response from Bangkok server.")
        }

        guard (200...299).contains(http.statusCode) else {
            let serverMsg = Self.extractErrorMessage(from: data)
            switch http.statusCode {
            case 401:
                throw BangkokAPIError.unauthorized(serverMsg)
            case 403:
                throw BangkokAPIError.forbidden(serverMsg)
            case 429:
                throw BangkokAPIError.rateLimited
            default:
                throw BangkokAPIError.httpStatus(
                    http.statusCode,
                    serverMsg ?? "Bangkok request failed (HTTP \(http.statusCode))."
                )
            }
        }

        do {
            return try JSONDecoder().decode(Response.self, from: data)
        } catch {
            Self.logger.error("Bangkok decode failed for \(path, privacy: .public): \(String(describing: error), privacy: .public)")
            throw BangkokAPIError.decodingFailed
        }
    }

    private static func extractErrorMessage(from data: Data) -> String? {
        guard !data.isEmpty,
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let raw = (json["error"] as? String) ?? (json["message"] as? String) else {
            return nil
        }
        return KhuuAPIClient.sanitizeServerMessage(raw)
    }

    private static func encodePathSegment(_ raw: String) -> String {
        var allowed = CharacterSet.urlPathAllowed
        allowed.remove(charactersIn: "/?#")
        return raw.addingPercentEncoding(withAllowedCharacters: allowed) ?? raw
    }
}
