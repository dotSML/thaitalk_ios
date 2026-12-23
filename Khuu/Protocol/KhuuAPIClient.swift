import KhuuCore
import Foundation
import os

public enum KhuuAPIError: LocalizedError, Sendable, Equatable {
    case invalidBaseURL
    case unauthorized(String? = nil)
    case httpStatus(Int, String)
    case decodingFailed
    case responseTooLarge(Int)
    case transport(String)

    public var errorDescription: String? {
        switch self {
        case .invalidBaseURL:
            return "Invalid server URL. Check Server Settings."
        case .unauthorized(let msg):
            if let msg, !msg.isEmpty {
                return msg
            }
            return "Server access token rejected (401). Update your API token in Settings."
        case .httpStatus(_, let msg):
            return msg
        case .decodingFailed:
            return "Unexpected response format from translation server."
        case .responseTooLarge:
            return "Server response exceeded the allowed size limit."
        case .transport(let msg):
            return msg
        }
    }
}

/// Protocol seam allowing deterministic unit testing of ViewModels without network I/O.
public protocol KhuuAPIProviding: Sendable {
    func currentBaseURLString() -> String
    func currentAPIToken() -> String
    func checkHealth(baseURLOverride: String?) async throws -> HealthResponseDTO
    func fetchLiveCapabilities(baseURLOverride: String?, tokenOverride: String?) async throws -> LiveCapabilities
    func translateText(_ request: TranslateRequestDTO, walkieToken: String?) async throws -> TranslateResponseDTO
    func submitVoiceTurn(_ request: VoiceTurnRequestDTO, walkieToken: String?) async throws -> VoiceTurnResponseDTO
    func fetchTTS(_ request: TTSRequestDTO, walkieToken: String?) async throws -> Data
    func fetchTTSAudio(_ request: TTSRequestDTO, walkieToken: String?) async throws -> (data: Data, mimeType: String?)
    func enrichThaiPhonetics(
        thaiText: String,
        partnerLanguage: PartnerLanguage,
        walkieToken: String?
    ) async -> String
    func fetchSavedVoices() async throws -> SavedVoicesResponseDTO
    func enrollSavedVoice(_ request: EnrollVoiceRequestDTO) async throws -> EnrollVoiceResponseDTO
    func deleteSavedVoice(slot: SavedVoiceSlot) async throws -> DeleteVoiceResponseDTO
    func createWalkieRoom(
        deviceId: String,
        displayName: String,
        roomName: String,
        lang: LanguageCode,
        uiLocale: LanguageCode,
        gender: SpeakerGender,
        tone: ToneRegister,
        partnerLanguage: PartnerLanguage
    ) async throws -> WalkieRoomResponseDTO
    func joinWalkieRoom(
        roomCode: String,
        deviceId: String,
        memberToken: String?,
        displayName: String,
        lang: LanguageCode,
        uiLocale: LanguageCode,
        gender: SpeakerGender
    ) async throws -> WalkieRoomResponseDTO
    func updateWalkieRoom(
        roomCode: String,
        memberToken: String,
        name: String?,
        tone: ToneRegister?,
        partnerLanguage: PartnerLanguage?
    ) async throws -> WalkieRoom
    func updateWalkieMember(
        roomCode: String,
        memberToken: String,
        displayName: String?,
        lang: LanguageCode?,
        uiLocale: LanguageCode?,
        gender: SpeakerGender?,
        status: WalkieMemberStatus?,
        voiceAutoPlay: Bool?
    ) async throws -> WalkieRoomMember
    func postWalkieMessage(
        roomCode: String,
        memberToken: String,
        senderName: String,
        sourceLang: LanguageCode,
        targetLang: LanguageCode,
        originalText: String,
        translatedText: String,
        phonetic: String,
        tone: ToneRegister,
        inputMode: String,
        id: String?
    ) async throws -> WalkieMessage
    func correctWalkieMessage(
        roomCode: String,
        messageId: String,
        memberToken: String,
        originalText: String,
        translatedText: String,
        phonetic: String
    ) async throws -> WalkieMessage
    func clearWalkieMessages(roomCode: String, memberToken: String) async throws
}

public extension KhuuAPIProviding {
    func checkHealth() async throws -> HealthResponseDTO {
        try await checkHealth(baseURLOverride: nil)
    }

    func fetchLiveCapabilities() async throws -> LiveCapabilities {
        try await fetchLiveCapabilities(baseURLOverride: nil, tokenOverride: nil)
    }

    func translateText(_ request: TranslateRequestDTO) async throws -> TranslateResponseDTO {
        try await translateText(request, walkieToken: nil)
    }

    func submitVoiceTurn(_ request: VoiceTurnRequestDTO) async throws -> VoiceTurnResponseDTO {
        try await submitVoiceTurn(request, walkieToken: nil)
    }

    func fetchTTS(_ request: TTSRequestDTO) async throws -> Data {
        try await fetchTTS(request, walkieToken: nil)
    }

    func fetchTTSAudio(_ request: TTSRequestDTO) async throws -> (data: Data, mimeType: String?) {
        try await fetchTTSAudio(request, walkieToken: nil)
    }

    func enrichThaiPhonetics(thaiText: String, partnerLanguage: PartnerLanguage) async -> String {
        await enrichThaiPhonetics(thaiText: thaiText, partnerLanguage: partnerLanguage, walkieToken: nil)
    }

    func fetchSavedVoices() async throws -> SavedVoicesResponseDTO {
        SavedVoicesResponseDTO(voices: SavedVoicesStateDTO(), sonioxConfigured: false)
    }

    func enrollSavedVoice(_ request: EnrollVoiceRequestDTO) async throws -> EnrollVoiceResponseDTO {
        throw KhuuAPIError.decodingFailed
    }

    func deleteSavedVoice(slot: SavedVoiceSlot) async throws -> DeleteVoiceResponseDTO {
        DeleteVoiceResponseDTO(deleted: false, voices: SavedVoicesStateDTO())
    }
}

/// Strips sensitive auth headers on cross-origin or HTTPS->HTTP downgrade redirects.
internal final class AuthStrippingRedirectDelegate: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
        let originalURL = task.originalRequest?.url ?? task.currentRequest?.url
        let nextURL = request.url
        if Self.shouldStripAuthHeaders(from: originalURL, to: nextURL) {
            var sanitized = request
            sanitized.setValue(nil, forHTTPHeaderField: "Authorization")
            sanitized.setValue(nil, forHTTPHeaderField: "X-Walkie-Token")
            completionHandler(sanitized)
            return
        }
        completionHandler(request)
    }

    static func shouldStripAuthHeaders(from original: URL?, to next: URL?) -> Bool {
        guard let orig = original, let dest = next else { return true }
        let origScheme = orig.scheme?.lowercased()
        let destScheme = dest.scheme?.lowercased()
        let origHost = orig.host?.lowercased()
        let destHost = dest.host?.lowercased()
        if origScheme != destScheme || origHost != destHost {
            return true
        }
        let origPort = orig.port ?? (origScheme == "https" ? 443 : (origScheme == "http" ? 80 : nil))
        let destPort = dest.port ?? (destScheme == "https" ? 443 : (destScheme == "http" ? 80 : nil))
        return origPort != destPort
    }
}

/// Async REST client for Khuu backend (`/api/*`), supporting Bearer auth and Walkie member tokens.
public final class KhuuAPIClient: KhuuAPIProviding, @unchecked Sendable {
    private static let logger = Logger(subsystem: "ee.personal.khuu", category: "KhuuAPIClient")

    private enum ResponseLimits {
        /// JSON control/capability/translation responses.
        static let standard = 2 * 1024 * 1024
        /// TTS and voice-turn responses carry base64 audio payloads.
        static let audio = 24 * 1024 * 1024
    }

    private static let maxServerErrorMessageBytes = 200

    /// Accepts only short, plain-text server error messages; HTML/long/control-laden bodies
    /// fall back to a generic status message instead of being reflected in the UI.
    internal static func sanitizeServerMessage(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let collapsed = raw
            .components(separatedBy: .whitespacesAndNewlines)
            .filter { !$0.isEmpty }
            .joined(separator: " ")
        guard !collapsed.isEmpty, collapsed.utf8.count <= maxServerErrorMessageBytes else {
            return nil
        }
        for scalar in collapsed.unicodeScalars {
            if scalar.value < 0x20 || scalar.value == 0x7F {
                return nil
            }
            if scalar == "<" || scalar == ">" {
                return nil
            }
        }
        let lowered = collapsed.lowercased()
        if lowered.contains("&lt;") || lowered.contains("&gt;") || lowered.contains("&#") || lowered.contains("<!doctype") {
            return nil
        }
        return collapsed
    }

    private let keychain: KeychainStore
    private let session: URLSession
    private let ownsSession: Bool

    public init(keychain: KeychainStore, session: URLSession? = nil) {
        self.keychain = keychain
        if let session {
            self.session = session
            self.ownsSession = false
        } else {
            let config = URLSessionConfiguration.ephemeral
            config.waitsForConnectivity = false
            config.requestCachePolicy = .reloadIgnoringLocalCacheData
            config.timeoutIntervalForResource = 60
            config.urlCache = nil
            config.httpCookieStorage = nil
            self.session = URLSession(configuration: config, delegate: AuthStrippingRedirectDelegate(), delegateQueue: nil)
            self.ownsSession = true
        }
    }

    deinit {
        if ownsSession {
            session.finishTasksAndInvalidate()
        }
    }

    public func currentBaseURLString() -> String {
        if let saved = keychain.readString(for: .serverBaseURL),
           let normalized = KhuuURLBuilder.normalizeBaseURLString(saved, allowBareHost: true) {
            return normalized
        }
        return LocalPersistence.defaultServerURL
    }

    public func currentAPIToken() -> String {
        keychain.readString(for: .backendAPIToken)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    }

    public func checkHealth(baseURLOverride: String?) async throws -> HealthResponseDTO {
        try await get(path: "/api/health", timeout: 6, baseURLOverride: baseURLOverride, includeAuth: false)
    }

    public func fetchLiveCapabilities(
        baseURLOverride: String?,
        tokenOverride: String?
    ) async throws -> LiveCapabilities {
        try await get(
            path: "/api/live-capabilities",
            timeout: 8,
            baseURLOverride: baseURLOverride,
            tokenOverride: tokenOverride,
            includeAuth: true
        )
    }

    public func translateText(_ request: TranslateRequestDTO, walkieToken: String?) async throws -> TranslateResponseDTO {
        try await post(path: "/api/translate", body: request, timeout: 19, walkieToken: walkieToken)
    }

    public func submitVoiceTurn(_ request: VoiceTurnRequestDTO, walkieToken: String?) async throws -> VoiceTurnResponseDTO {
        try await post(
            path: "/api/voice-turn",
            body: request,
            timeout: 42,
            walkieToken: walkieToken,
            maxResponseBytes: ResponseLimits.audio
        )
    }

    public func fetchTTSAudio(
        _ request: TTSRequestDTO,
        walkieToken: String?
    ) async throws -> (data: Data, mimeType: String?) {
        let response: TTSResponseDTO = try await post(
            path: "/api/tts",
            body: request,
            timeout: 30,
            walkieToken: walkieToken,
            maxResponseBytes: ResponseLimits.audio
        )
        guard let data = Data(base64Encoded: response.audioBase64, options: .ignoreUnknownCharacters), !data.isEmpty else {
            throw KhuuAPIError.decodingFailed
        }
        return (data, response.mimeType)
    }

    public func fetchTTS(_ request: TTSRequestDTO, walkieToken: String?) async throws -> Data {
        try await fetchTTSAudio(request, walkieToken: walkieToken).data
    }

    public func enrichThaiPhonetics(
        thaiText: String,
        partnerLanguage: PartnerLanguage,
        walkieToken: String?
    ) async -> String {
        do {
            let res: PhoneticEnrichResponseDTO = try await post(
                path: "/api/phonetic-enrich",
                body: PhoneticEnrichRequestDTO(thaiText: thaiText, partnerLanguage: partnerLanguage),
                timeout: 9,
                walkieToken: walkieToken
            )
            return res.phonetic
        } catch {
            return ""
        }
    }

    // MARK: - Persistent Saved Voices

    public func fetchSavedVoices() async throws -> SavedVoicesResponseDTO {
        try await get(path: "/api/voices", timeout: 15, includeAuth: true)
    }

    public func enrollSavedVoice(_ request: EnrollVoiceRequestDTO) async throws -> EnrollVoiceResponseDTO {
        try await post(path: "/api/voices/enroll", body: request, timeout: 45)
    }

    public func deleteSavedVoice(slot: SavedVoiceSlot) async throws -> DeleteVoiceResponseDTO {
        guard let encodedSlot = KhuuURLBuilder.encodePathSegment(slot.rawValue) else {
            throw KhuuAPIError.invalidBaseURL
        }
        let url = try makeURL(percentEncodedPath: "/api/voices/\(encodedSlot)")
        var req = URLRequest(url: url)
        req.httpMethod = "DELETE"
        req.timeoutInterval = 15
        applyAuthHeaders(&req, tokenOverride: nil, walkieToken: nil, includeAuth: true)
        return try await execute(req)
    }

    // MARK: - Walkie REST Endpoints

    public func createWalkieRoom(
        deviceId: String,
        displayName: String,
        roomName: String,
        lang: LanguageCode,
        uiLocale: LanguageCode,
        gender: SpeakerGender,
        tone: ToneRegister,
        partnerLanguage: PartnerLanguage
    ) async throws -> WalkieRoomResponseDTO {
        struct Body: Encodable {
            let deviceId: String
            let displayName: String
            let roomName: String
            let lang: LanguageCode
            let uiLocale: LanguageCode
            let gender: SpeakerGender
            let tone: ToneRegister
            let partnerLanguage: PartnerLanguage
        }
        return try await post(
            path: "/api/walkie/rooms",
            body: Body(
                deviceId: deviceId,
                displayName: displayName,
                roomName: roomName,
                lang: lang,
                uiLocale: uiLocale,
                gender: gender,
                tone: tone,
                partnerLanguage: partnerLanguage
            ),
            timeout: 12
        )
    }

    public func joinWalkieRoom(
        roomCode: String,
        deviceId: String,
        memberToken: String?,
        displayName: String,
        lang: LanguageCode,
        uiLocale: LanguageCode,
        gender: SpeakerGender
    ) async throws -> WalkieRoomResponseDTO {
        guard let encodedCode = KhuuURLBuilder.encodePathSegment(roomCode.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()) else {
            throw KhuuAPIError.invalidBaseURL
        }
        struct Body: Encodable {
            let deviceId: String
            let memberToken: String?
            let displayName: String
            let lang: LanguageCode
            let uiLocale: LanguageCode
            let gender: SpeakerGender
        }
        let trimmedToken = memberToken?.trimmingCharacters(in: .whitespacesAndNewlines)
        let effectiveToken = (trimmedToken?.isEmpty == false) ? trimmedToken : nil
        return try await post(
            path: "/api/walkie/rooms/\(encodedCode)/join",
            body: Body(
                deviceId: deviceId,
                memberToken: effectiveToken,
                displayName: displayName,
                lang: lang,
                uiLocale: uiLocale,
                gender: gender
            ),
            timeout: 12,
            walkieToken: effectiveToken
        )
    }

    public func updateWalkieRoom(
        roomCode: String,
        memberToken: String,
        name: String?,
        tone: ToneRegister?,
        partnerLanguage: PartnerLanguage?
    ) async throws -> WalkieRoom {
        guard let encodedCode = KhuuURLBuilder.encodePathSegment(roomCode.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()) else {
            throw KhuuAPIError.invalidBaseURL
        }
        struct Body: Encodable {
            let name: String?
            let tone: ToneRegister?
            let partnerLanguage: PartnerLanguage?
        }
        struct Resp: Decodable { let room: WalkieRoom }
        let res: Resp = try await send(
            method: "PATCH",
            path: "/api/walkie/rooms/\(encodedCode)",
            body: Body(name: name, tone: tone, partnerLanguage: partnerLanguage),
            timeout: 10,
            walkieToken: memberToken
        )
        return res.room
    }

    public func updateWalkieMember(
        roomCode: String,
        memberToken: String,
        displayName: String?,
        lang: LanguageCode?,
        uiLocale: LanguageCode?,
        gender: SpeakerGender?,
        status: WalkieMemberStatus?,
        voiceAutoPlay: Bool?
    ) async throws -> WalkieRoomMember {
        guard let encodedCode = KhuuURLBuilder.encodePathSegment(roomCode.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()) else {
            throw KhuuAPIError.invalidBaseURL
        }
        struct Body: Encodable {
            let displayName: String?
            let lang: LanguageCode?
            let uiLocale: LanguageCode?
            let gender: SpeakerGender?
            let status: WalkieMemberStatus?
            let voiceAutoPlay: Bool?
        }
        struct Resp: Decodable { let member: WalkieRoomMember }
        let res: Resp = try await send(
            method: "PATCH",
            path: "/api/walkie/rooms/\(encodedCode)/member",
            body: Body(
                displayName: displayName,
                lang: lang,
                uiLocale: uiLocale,
                gender: gender,
                status: status,
                voiceAutoPlay: voiceAutoPlay
            ),
            timeout: 10,
            walkieToken: memberToken
        )
        return res.member
    }

    public func postWalkieMessage(
        roomCode: String,
        memberToken: String,
        senderName: String,
        sourceLang: LanguageCode,
        targetLang: LanguageCode,
        originalText: String,
        translatedText: String,
        phonetic: String,
        tone: ToneRegister,
        inputMode: String,
        id: String? = nil
    ) async throws -> WalkieMessage {
        guard let encodedCode = KhuuURLBuilder.encodePathSegment(roomCode.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()) else {
            throw KhuuAPIError.invalidBaseURL
        }
        let trimmedId = id?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let clientId = trimmedId.isEmpty ? WalkieLogic.makeClientMessageId() : trimmedId
        struct Body: Encodable {
            let id: String
            let senderName: String
            let sourceLang: LanguageCode
            let targetLang: LanguageCode
            let originalText: String
            let translatedText: String
            let phonetic: String
            let tone: ToneRegister
            let inputMode: String
            let clientCreatedAtMs: Double
        }
        struct Resp: Decodable { let message: WalkieMessage }
        let res: Resp = try await post(
            path: "/api/walkie/rooms/\(encodedCode)/messages",
            body: Body(
                id: clientId,
                senderName: senderName,
                sourceLang: sourceLang,
                targetLang: targetLang,
                originalText: originalText,
                translatedText: translatedText,
                phonetic: phonetic,
                tone: tone,
                inputMode: inputMode,
                clientCreatedAtMs: Date().timeIntervalSince1970 * 1000
            ),
            timeout: 12,
            walkieToken: memberToken
        )
        return res.message
    }

    public func correctWalkieMessage(
        roomCode: String,
        messageId: String,
        memberToken: String,
        originalText: String,
        translatedText: String,
        phonetic: String
    ) async throws -> WalkieMessage {
        guard let encodedCode = KhuuURLBuilder.encodePathSegment(roomCode.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()),
              let encodedMessageId = KhuuURLBuilder.encodePathSegment(messageId) else {
            throw KhuuAPIError.invalidBaseURL
        }
        struct Body: Encodable {
            let originalText: String
            let translatedText: String
            let phonetic: String
        }
        struct Resp: Decodable { let message: WalkieMessage }
        let res: Resp = try await send(
            method: "PATCH",
            path: "/api/walkie/rooms/\(encodedCode)/messages/\(encodedMessageId)",
            body: Body(originalText: originalText, translatedText: translatedText, phonetic: phonetic),
            timeout: 12,
            walkieToken: memberToken
        )
        return res.message
    }

    public func clearWalkieMessages(roomCode: String, memberToken: String) async throws {
        guard let encodedCode = KhuuURLBuilder.encodePathSegment(roomCode.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()) else {
            throw KhuuAPIError.invalidBaseURL
        }
        let url = try makeURL(percentEncodedPath: "/api/walkie/rooms/\(encodedCode)/messages")
        var req = URLRequest(url: url)
        req.httpMethod = "DELETE"
        req.timeoutInterval = 10
        applyAuthHeaders(&req, tokenOverride: nil, walkieToken: memberToken, includeAuth: true)

        let (data, http) = try await executeRaw(req)
        if http.statusCode == 204 || data.isEmpty {
            return
        }
        struct Resp: Decodable { let ok: Bool? }
        do {
            let res = try JSONDecoder().decode(Resp.self, from: data)
            if res.ok == false {
                throw KhuuAPIError.httpStatus(http.statusCode, "Server declined clearing Walkie messages.")
            }
        } catch let apiErr as KhuuAPIError {
            throw apiErr
        } catch {
            logDecodingError(error, endpoint: req.url?.path ?? "/api/walkie/rooms/*/messages")
            throw KhuuAPIError.decodingFailed
        }
    }

    // MARK: - Internal Request Plumbing

    private func makeURL(percentEncodedPath: String, baseURLOverride: String? = nil) throws -> URL {
        let baseRaw: String
        if let override = baseURLOverride {
            let trimmed = override.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else {
                throw KhuuAPIError.invalidBaseURL
            }
            baseRaw = trimmed
        } else {
            baseRaw = currentBaseURLString()
        }
        guard let url = KhuuURLBuilder.buildHTTPURL(baseURLString: baseRaw, percentEncodedPath: percentEncodedPath) else {
            throw KhuuAPIError.invalidBaseURL
        }
        return url
    }

    private func applyAuthHeaders(
        _ req: inout URLRequest,
        tokenOverride: String?,
        walkieToken: String?,
        includeAuth: Bool
    ) {
        if includeAuth {
            let token = (tokenOverride ?? currentAPIToken()).trimmingCharacters(in: .whitespacesAndNewlines)
            if !token.isEmpty {
                req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            }
        }
        if let trimmedWalkie = walkieToken?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmedWalkie.isEmpty {
            req.setValue(trimmedWalkie, forHTTPHeaderField: "X-Walkie-Token")
        }
    }

    private func get<T: Decodable>(
        path: String,
        timeout: TimeInterval,
        baseURLOverride: String? = nil,
        tokenOverride: String? = nil,
        includeAuth: Bool = true
    ) async throws -> T {
        let url = try makeURL(percentEncodedPath: path, baseURLOverride: baseURLOverride)
        var req = URLRequest(url: url)
        req.httpMethod = "GET"
        req.timeoutInterval = timeout
        applyAuthHeaders(&req, tokenOverride: tokenOverride, walkieToken: nil, includeAuth: includeAuth)
        return try await execute(req)
    }

    private func post<B: Encodable, T: Decodable>(
        path: String,
        body: B,
        timeout: TimeInterval,
        walkieToken: String? = nil,
        maxResponseBytes: Int = ResponseLimits.standard
    ) async throws -> T {
        try await send(
            method: "POST",
            path: path,
            body: body,
            timeout: timeout,
            walkieToken: walkieToken,
            maxResponseBytes: maxResponseBytes
        )
    }

    private func send<B: Encodable, T: Decodable>(
        method: String,
        path: String,
        body: B,
        timeout: TimeInterval,
        walkieToken: String? = nil,
        maxResponseBytes: Int = ResponseLimits.standard
    ) async throws -> T {
        let url = try makeURL(percentEncodedPath: path)
        var req = URLRequest(url: url)
        req.httpMethod = method
        req.timeoutInterval = timeout
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuthHeaders(&req, tokenOverride: nil, walkieToken: walkieToken, includeAuth: true)
        req.httpBody = try JSONEncoder().encode(body)
        return try await execute(req, maxResponseBytes: maxResponseBytes)
    }

    private struct ErrorPayload: Decodable {
        let error: String?
        let message: String?
        let detail: String?

        var bestMessage: String? {
            for candidate in [error, message, detail] {
                if let safe = KhuuAPIClient.sanitizeServerMessage(candidate) {
                    return safe
                }
            }
            return nil
        }
    }

    private func executeRaw(
        _ request: URLRequest,
        maxResponseBytes: Int = ResponseLimits.standard
    ) async throws -> (Data, HTTPURLResponse) {
        let data: Data
        let http: HTTPURLResponse
        do {
            let (bytes, response) = try await session.bytes(for: request)
            guard let httpResponse = response as? HTTPURLResponse else {
                throw KhuuAPIError.decodingFailed
            }
            if httpResponse.expectedContentLength > Int64(maxResponseBytes) {
                throw KhuuAPIError.responseTooLarge(maxResponseBytes)
            }
            var collected = Data()
            if httpResponse.expectedContentLength > 0 {
                collected.reserveCapacity(min(maxResponseBytes, Int(httpResponse.expectedContentLength)))
            }
            for try await byte in bytes {
                guard collected.count < maxResponseBytes else {
                    throw KhuuAPIError.responseTooLarge(maxResponseBytes)
                }
                collected.append(byte)
            }
            data = collected
            http = httpResponse
        } catch is CancellationError {
            throw CancellationError()
        } catch let urlError as URLError where urlError.code == .cancelled {
            throw CancellationError()
        } catch let apiError as KhuuAPIError {
            throw apiError
        } catch {
            throw KhuuAPIError.transport(error.localizedDescription)
        }

        let serverMessage: String? = (200...299).contains(http.statusCode)
            ? nil
            : (try? JSONDecoder().decode(ErrorPayload.self, from: data))?.bestMessage

        if http.statusCode == 401 {
            throw KhuuAPIError.unauthorized(serverMessage)
        }

        if !(200...299).contains(http.statusCode) {
            let message: String
            switch http.statusCode {
            case 403:
                message = serverMessage ?? "Access forbidden (403). Check your server credentials or room access."
            case 429:
                let retryAfter = http.value(forHTTPHeaderField: "Retry-After")
                    .flatMap { Int($0.trimmingCharacters(in: .whitespacesAndNewlines)) }
                if let retryAfter, retryAfter > 0 {
                    if let serverMessage {
                        message = "\(serverMessage) (retry after \(retryAfter)s)"
                    } else {
                        message = "Rate limit exceeded (429). Please retry in \(retryAfter)s."
                    }
                } else {
                    message = serverMessage ?? "Rate limit exceeded (429). Please wait a moment and try again."
                }
            case 500...599:
                message = serverMessage ?? "Translation server unavailable (HTTP \(http.statusCode))."
            default:
                message = serverMessage ?? "Server returned HTTP \(http.statusCode)."
            }
            throw KhuuAPIError.httpStatus(http.statusCode, message)
        }

        return (data, http)
    }

    private func execute<T: Decodable>(
        _ request: URLRequest,
        maxResponseBytes: Int = ResponseLimits.standard
    ) async throws -> T {
        let (data, _) = try await executeRaw(request, maxResponseBytes: maxResponseBytes)
        do {
            return try JSONDecoder().decode(T.self, from: data)
        } catch {
            logDecodingError(error, endpoint: request.url?.path ?? "<unknown>")
            throw KhuuAPIError.decodingFailed
        }
    }

    private func logDecodingError(_ error: Error, endpoint: String) {
        if let decodingError = error as? DecodingError {
            let summary: String
            switch decodingError {
            case .keyNotFound(let key, let ctx):
                let path = ctx.codingPath.map(\.stringValue).joined(separator: ".")
                summary = "keyNotFound(\(key.stringValue)) at \(path)"
            case .typeMismatch(let type, let ctx):
                let path = ctx.codingPath.map(\.stringValue).joined(separator: ".")
                summary = "typeMismatch(\(type)) at \(path)"
            case .valueNotFound(let type, let ctx):
                let path = ctx.codingPath.map(\.stringValue).joined(separator: ".")
                summary = "valueNotFound(\(type)) at \(path)"
            case .dataCorrupted(let ctx):
                let path = ctx.codingPath.map(\.stringValue).joined(separator: ".")
                summary = "dataCorrupted at \(path)"
            @unknown default:
                summary = "unknownDecodingError"
            }
            Self.logger.error("Decoding failed for \(endpoint, privacy: .public): \(summary, privacy: .public)")
        } else {
            Self.logger.error("Decoding failed for \(endpoint, privacy: .public): \(String(describing: type(of: error)), privacy: .public)")
        }
    }
}
