import Foundation

public enum KhuuAPIError: LocalizedError, Sendable {
    case invalidBaseURL
    case unauthorized
    case httpStatus(Int, String)
    case decodingFailed
    case transport(String)

    public var errorDescription: String? {
        switch self {
        case .invalidBaseURL:
            return "Invalid server URL. Check Server Settings."
        case .unauthorized:
            return "Server access token rejected (401). Update your API token in Settings."
        case .httpStatus(_, let msg):
            return msg
        case .decodingFailed:
            return "Unexpected response format from translation server."
        case .transport(let msg):
            return msg
        }
    }
}

/// Async REST client for Khuu backend (`/api/*`), supporting Bearer auth and Walkie member tokens.
public final class KhuuAPIClient: Sendable {
    private let keychain: KeychainStore
    private let session: URLSession

    public init(keychain: KeychainStore) {
        self.keychain = keychain
        let config = URLSessionConfiguration.default
        config.waitsForConnectivity = false
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        self.session = URLSession(configuration: config)
    }

    public func currentBaseURLString() -> String {
        let saved = keychain.readString(for: .serverBaseURL)?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let saved, !saved.isEmpty {
            return saved.hasSuffix("/") ? String(saved.dropLast()) : saved
        }
        return LocalPersistence.defaultServerURL
    }

    public func currentAPIToken() -> String {
        keychain.readString(for: .backendAPIToken)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    }

    public func checkHealth(baseURLOverride: String? = nil) async throws -> HealthResponseDTO {
        try await get(path: "/api/health", timeout: 6, baseURLOverride: baseURLOverride, includeAuth: false)
    }

    public func fetchLiveCapabilities(
        baseURLOverride: String? = nil,
        tokenOverride: String? = nil
    ) async throws -> LiveCapabilities {
        try await get(
            path: "/api/live-capabilities",
            timeout: 8,
            baseURLOverride: baseURLOverride,
            tokenOverride: tokenOverride,
            includeAuth: true
        )
    }

    public func translateText(_ request: TranslateRequestDTO, walkieToken: String? = nil) async throws -> TranslateResponseDTO {
        try await post(path: "/api/translate", body: request, timeout: 19, walkieToken: walkieToken)
    }

    public func submitVoiceTurn(_ request: VoiceTurnRequestDTO, walkieToken: String? = nil) async throws -> VoiceTurnResponseDTO {
        try await post(path: "/api/voice-turn", body: request, timeout: 42, walkieToken: walkieToken)
    }

    public func fetchTTS(_ request: TTSRequestDTO, walkieToken: String? = nil) async throws -> Data {
        let response: TTSResponseDTO = try await post(path: "/api/tts", body: request, timeout: 30, walkieToken: walkieToken)
        guard let data = Data(base64Encoded: response.audioBase64), !data.isEmpty else {
            throw KhuuAPIError.decodingFailed
        }
        return data
    }

    public func enrichThaiPhonetics(
        thaiText: String,
        partnerLanguage: PartnerLanguage
    ) async -> String {
        do {
            let res: PhoneticEnrichResponseDTO = try await post(
                path: "/api/phonetic-enrich",
                body: PhoneticEnrichRequestDTO(thaiText: thaiText, partnerLanguage: partnerLanguage),
                timeout: 9
            )
            return res.phonetic
        } catch {
            return ""
        }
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
        struct Body: Encodable {
            let deviceId: String
            let memberToken: String?
            let displayName: String
            let lang: LanguageCode
            let uiLocale: LanguageCode
            let gender: SpeakerGender
        }
        return try await post(
            path: "/api/walkie/rooms/\(roomCode.uppercased())/join",
            body: Body(
                deviceId: deviceId,
                memberToken: memberToken,
                displayName: displayName,
                lang: lang,
                uiLocale: uiLocale,
                gender: gender
            ),
            timeout: 12,
            walkieToken: memberToken
        )
    }

    public func updateWalkieRoom(
        roomCode: String,
        memberToken: String,
        name: String? = nil,
        tone: ToneRegister? = nil,
        partnerLanguage: PartnerLanguage? = nil
    ) async throws -> WalkieRoom {
        struct Body: Encodable {
            let name: String?
            let tone: ToneRegister?
            let partnerLanguage: PartnerLanguage?
        }
        struct Resp: Decodable { let room: WalkieRoom }
        let res: Resp = try await send(
            method: "PATCH",
            path: "/api/walkie/rooms/\(roomCode.uppercased())",
            body: Body(name: name, tone: tone, partnerLanguage: partnerLanguage),
            timeout: 10,
            walkieToken: memberToken
        )
        return res.room
    }

    public func updateWalkieMember(
        roomCode: String,
        memberToken: String,
        displayName: String? = nil,
        lang: LanguageCode? = nil,
        uiLocale: LanguageCode? = nil,
        gender: SpeakerGender? = nil,
        status: WalkieMemberStatus? = nil,
        voiceAutoPlay: Bool? = nil
    ) async throws -> WalkieRoomMember {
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
            path: "/api/walkie/rooms/\(roomCode.uppercased())/member",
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
        inputMode: String
    ) async throws -> WalkieMessage {
        struct Body: Encodable {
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
            path: "/api/walkie/rooms/\(roomCode.uppercased())/messages",
            body: Body(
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
        struct Body: Encodable {
            let originalText: String
            let translatedText: String
            let phonetic: String
        }
        struct Resp: Decodable { let message: WalkieMessage }
        let res: Resp = try await send(
            method: "PATCH",
            path: "/api/walkie/rooms/\(roomCode.uppercased())/messages/\(messageId)",
            body: Body(originalText: originalText, translatedText: translatedText, phonetic: phonetic),
            timeout: 12,
            walkieToken: memberToken
        )
        return res.message
    }

    public func clearWalkieMessages(roomCode: String, memberToken: String) async throws {
        struct Resp: Decodable { let ok: Bool }
        let _: Resp = try await sendEmptyBody(
            method: "DELETE",
            path: "/api/walkie/rooms/\(roomCode.uppercased())/messages",
            timeout: 10,
            walkieToken: memberToken
        )
    }

    // MARK: - Internal Request Plumbing

    private func makeURL(path: String, baseURLOverride: String? = nil) throws -> URL {
        let baseRaw = (baseURLOverride ?? currentBaseURLString()).trimmingCharacters(in: .whitespacesAndNewlines)
        let normalizedBase = baseRaw.hasSuffix("/") ? String(baseRaw.dropLast()) : baseRaw
        guard let url = URL(string: "\(normalizedBase)\(path)") else {
            throw KhuuAPIError.invalidBaseURL
        }
        return url
    }

    private func get<T: Decodable>(
        path: String,
        timeout: TimeInterval,
        baseURLOverride: String? = nil,
        tokenOverride: String? = nil,
        includeAuth: Bool = true
    ) async throws -> T {
        let url = try makeURL(path: path, baseURLOverride: baseURLOverride)
        var req = URLRequest(url: url)
        req.httpMethod = "GET"
        req.timeoutInterval = timeout
        if includeAuth {
            let token = (tokenOverride ?? currentAPIToken()).trimmingCharacters(in: .whitespacesAndNewlines)
            if !token.isEmpty {
                req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            }
        }
        return try await execute(req)
    }

    private func post<B: Encodable, T: Decodable>(
        path: String,
        body: B,
        timeout: TimeInterval,
        walkieToken: String? = nil
    ) async throws -> T {
        try await send(method: "POST", path: path, body: body, timeout: timeout, walkieToken: walkieToken)
    }

    private func send<B: Encodable, T: Decodable>(
        method: String,
        path: String,
        body: B,
        timeout: TimeInterval,
        walkieToken: String? = nil
    ) async throws -> T {
        let url = try makeURL(path: path)
        var req = URLRequest(url: url)
        req.httpMethod = method
        req.timeoutInterval = timeout
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let token = currentAPIToken()
        if !token.isEmpty {
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        if let walkieToken, !walkieToken.isEmpty {
            req.setValue(walkieToken, forHTTPHeaderField: "X-Walkie-Token")
        }
        req.httpBody = try JSONEncoder().encode(body)
        return try await execute(req)
    }

    private func sendEmptyBody<T: Decodable>(
        method: String,
        path: String,
        timeout: TimeInterval,
        walkieToken: String? = nil
    ) async throws -> T {
        let url = try makeURL(path: path)
        var req = URLRequest(url: url)
        req.httpMethod = method
        req.timeoutInterval = timeout
        let token = currentAPIToken()
        if !token.isEmpty {
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        if let walkieToken, !walkieToken.isEmpty {
            req.setValue(walkieToken, forHTTPHeaderField: "X-Walkie-Token")
        }
        return try await execute(req)
    }

    private struct ErrorPayload: Decodable {
        let error: String?
    }

    private func execute<T: Decodable>(_ request: URLRequest) async throws -> T {
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request)
        } catch {
            throw KhuuAPIError.transport(error.localizedDescription)
        }

        guard let http = response as? HTTPURLResponse else {
            throw KhuuAPIError.decodingFailed
        }

        if http.statusCode == 401 {
            throw KhuuAPIError.unauthorized
        }

        if !(200...299).contains(http.statusCode) {
            let message = (try? JSONDecoder().decode(ErrorPayload.self, from: data))?.error
                ?? "Server returned HTTP \(http.statusCode)."
            throw KhuuAPIError.httpStatus(http.statusCode, message)
        }

        do {
            return try JSONDecoder().decode(T.self, from: data)
        } catch {
            throw KhuuAPIError.decodingFailed
        }
    }
}
