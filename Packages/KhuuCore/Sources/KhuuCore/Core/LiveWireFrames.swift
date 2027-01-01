import Foundation

// MARK: - HTTP Request / Response DTOs

public struct TranslateRequestDTO: Codable, Sendable {
    public let text: String
    public let sourceLang: LanguageCode?
    public let targetLang: LanguageCode?
    public let partnerLanguage: PartnerLanguage
    public let tone: ToneRegister
    public let speakerGender: SpeakerGender
    public let contextHistory: [ContextMessage]
    public let speakerMemory: SpeakerMemory?
    public let proMode: Bool
    public let partnerProfile: PartnerProfile?

    public init(
        text: String,
        sourceLang: LanguageCode?,
        targetLang: LanguageCode?,
        partnerLanguage: PartnerLanguage,
        tone: ToneRegister,
        speakerGender: SpeakerGender,
        contextHistory: [ContextMessage] = [],
        speakerMemory: SpeakerMemory? = nil,
        proMode: Bool = false,
        partnerProfile: PartnerProfile? = nil
    ) {
        self.text = text
        self.sourceLang = sourceLang
        self.targetLang = targetLang
        self.partnerLanguage = partnerLanguage
        self.tone = tone
        self.speakerGender = speakerGender
        self.contextHistory = contextHistory
        self.speakerMemory = speakerMemory
        self.proMode = proMode
        self.partnerProfile = partnerProfile
    }
}

public struct TranslateResponseDTO: Codable, Sendable, Equatable {
    public let translation: String
    public let phonetic: String
    public let alternatives: [String]
    public let detectedSourceLang: LanguageCode?
    public let targetLang: LanguageCode?
    public let status: String?

    public init(
        translation: String,
        phonetic: String = "",
        alternatives: [String] = [],
        detectedSourceLang: LanguageCode? = nil,
        targetLang: LanguageCode? = nil,
        status: String? = nil
    ) {
        self.translation = translation
        self.phonetic = phonetic
        self.alternatives = alternatives
        self.detectedSourceLang = detectedSourceLang
        self.targetLang = targetLang
        self.status = status
    }

    /// True when the server intentionally skipped translation (silence/noise or already in target language).
    public var isNoop: Bool {
        isNoopNoise || isNoopSameLanguage
    }

    public var isNoopNoise: Bool { status == "noop_noise" }

    public var isNoopSameLanguage: Bool { status == "noop_same_language" }

    private enum CodingKeys: String, CodingKey {
        case translation, phonetic, alternatives, detectedSourceLang, targetLang, status
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        translation = try c.decodeIfPresent(String.self, forKey: .translation) ?? ""
        phonetic = try c.decodeIfPresent(String.self, forKey: .phonetic) ?? ""
        alternatives = try c.decodeIfPresent([String].self, forKey: .alternatives) ?? []
        let rawSrc = try c.decodeIfPresent(String.self, forKey: .detectedSourceLang)
        detectedSourceLang = rawSrc.flatMap(LanguageCode.init(rawValue:))
        let rawTgt = try c.decodeIfPresent(String.self, forKey: .targetLang)
        targetLang = rawTgt.flatMap(LanguageCode.init(rawValue:))
        status = try c.decodeIfPresent(String.self, forKey: .status)
    }
}

public struct VoiceTurnRequestDTO: Codable, Sendable {
    public let audioBase64: String
    public let mimeType: String
    public let sourceLang: String
    public let targetLang: LanguageCode
    public let partnerLanguage: PartnerLanguage
    public let tone: ToneRegister
    public let speakerGender: SpeakerGender
    public let enSpeakerName: String
    public let thSpeakerName: String
    public let ambientNoisy: Bool
    public let contextHistory: [ContextMessage]
    public let speakerMemory: SpeakerMemory?
    public let includeAudio: Bool
    public let proMode: Bool
    public let partnerProfile: PartnerProfile?
    public let voiceId: String?
    public let voiceAutoMatch: Bool?

    public init(
        audioBase64: String,
        mimeType: String,
        sourceLang: String,
        targetLang: LanguageCode,
        partnerLanguage: PartnerLanguage,
        tone: ToneRegister,
        speakerGender: SpeakerGender,
        enSpeakerName: String,
        thSpeakerName: String,
        ambientNoisy: Bool,
        contextHistory: [ContextMessage] = [],
        speakerMemory: SpeakerMemory? = nil,
        includeAudio: Bool = true,
        proMode: Bool = false,
        partnerProfile: PartnerProfile? = nil,
        voiceId: String? = nil,
        voiceAutoMatch: Bool? = nil
    ) {
        self.audioBase64 = audioBase64
        self.mimeType = mimeType
        self.sourceLang = sourceLang
        self.targetLang = targetLang
        self.partnerLanguage = partnerLanguage
        self.tone = tone
        self.speakerGender = speakerGender
        self.enSpeakerName = enSpeakerName
        self.thSpeakerName = thSpeakerName
        self.ambientNoisy = ambientNoisy
        self.contextHistory = contextHistory
        self.speakerMemory = speakerMemory
        self.includeAudio = includeAudio
        self.proMode = proMode
        self.partnerProfile = partnerProfile
        self.voiceId = voiceId
        self.voiceAutoMatch = voiceAutoMatch
    }
}

public struct VoiceTurnResponseDTO: Codable, Sendable, Equatable {
    public let transcript: String
    public let translation: String
    public let phonetic: String
    public let alternatives: [String]
    public let detectedSourceLang: LanguageCode?
    public let targetLang: LanguageCode?
    public let audioBase64: String?
    public let audioMimeType: String?
    public let matchedVoiceId: String?

    public init(
        transcript: String,
        translation: String,
        phonetic: String = "",
        alternatives: [String] = [],
        detectedSourceLang: LanguageCode? = nil,
        targetLang: LanguageCode? = nil,
        audioBase64: String? = nil,
        audioMimeType: String? = nil,
        matchedVoiceId: String? = nil
    ) {
        self.transcript = transcript
        self.translation = translation
        self.phonetic = phonetic
        self.alternatives = alternatives
        self.detectedSourceLang = detectedSourceLang
        self.targetLang = targetLang
        self.audioBase64 = audioBase64
        self.audioMimeType = audioMimeType
        self.matchedVoiceId = matchedVoiceId
    }

    private enum CodingKeys: String, CodingKey {
        case transcript, translation, phonetic, alternatives
        case detectedSourceLang, targetLang, audioBase64, audioMimeType, matchedVoiceId
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        transcript = try c.decodeIfPresent(String.self, forKey: .transcript) ?? ""
        translation = try c.decodeIfPresent(String.self, forKey: .translation) ?? ""
        phonetic = try c.decodeIfPresent(String.self, forKey: .phonetic) ?? ""
        alternatives = try c.decodeIfPresent([String].self, forKey: .alternatives) ?? []
        let rawSrc = try c.decodeIfPresent(String.self, forKey: .detectedSourceLang)
        detectedSourceLang = rawSrc.flatMap(LanguageCode.init(rawValue:))
        let rawTgt = try c.decodeIfPresent(String.self, forKey: .targetLang)
        targetLang = rawTgt.flatMap(LanguageCode.init(rawValue:))
        audioBase64 = try c.decodeIfPresent(String.self, forKey: .audioBase64)
        audioMimeType = try c.decodeIfPresent(String.self, forKey: .audioMimeType)
        matchedVoiceId = try c.decodeIfPresent(String.self, forKey: .matchedVoiceId)
    }
}

public struct TTSRequestDTO: Codable, Sendable, Equatable {
    public let text: String
    public let targetLang: LanguageCode
    public let tone: ToneRegister
    public let voiceGender: SpeakerGender
    public let slow: Bool
    public let sourceLang: LanguageCode?
    public let voiceId: String?
    public let voiceAutoMatch: Bool?

    public init(
        text: String,
        targetLang: LanguageCode,
        tone: ToneRegister,
        voiceGender: SpeakerGender,
        slow: Bool,
        sourceLang: LanguageCode? = nil,
        voiceId: String? = nil,
        voiceAutoMatch: Bool? = nil
    ) {
        self.text = text
        self.targetLang = targetLang
        self.tone = tone
        self.voiceGender = voiceGender
        self.slow = slow
        self.sourceLang = sourceLang
        self.voiceId = voiceId
        self.voiceAutoMatch = voiceAutoMatch
    }
}

// MARK: - Persistent Saved Voice DTOs

public enum SavedVoiceSlot: String, Codable, Sendable, Equatable, CaseIterable, Identifiable {
    case partner
    case th

    public var id: String { rawValue }
}

public struct SavedVoiceRecordDTO: Codable, Sendable, Equatable {
    public let slot: SavedVoiceSlot
    public let voiceId: String
    public let name: String
    public let createdAt: String
    public let durationSec: Double?
    public let region: String?

    public init(
        slot: SavedVoiceSlot,
        voiceId: String,
        name: String,
        createdAt: String,
        durationSec: Double? = nil,
        region: String? = nil
    ) {
        self.slot = slot
        self.voiceId = voiceId
        self.name = name
        self.createdAt = createdAt
        self.durationSec = durationSec
        self.region = region
    }
}

public struct SavedVoicesStateDTO: Codable, Sendable, Equatable {
    public let partner: SavedVoiceRecordDTO?
    public let th: SavedVoiceRecordDTO?

    public init(partner: SavedVoiceRecordDTO? = nil, th: SavedVoiceRecordDTO? = nil) {
        self.partner = partner
        self.th = th
    }
}

public struct SavedVoicesResponseDTO: Codable, Sendable, Equatable {
    public let voices: SavedVoicesStateDTO
    public let sonioxConfigured: Bool

    public init(voices: SavedVoicesStateDTO, sonioxConfigured: Bool) {
        self.voices = voices
        self.sonioxConfigured = sonioxConfigured
    }
}

public struct EnrollVoiceRequestDTO: Codable, Sendable, Equatable {
    public let slot: SavedVoiceSlot
    public let audioBase64: String
    public let mimeType: String
    public let sampleRate: Int?
    public let name: String?

    public init(
        slot: SavedVoiceSlot,
        audioBase64: String,
        mimeType: String = "audio/wav",
        sampleRate: Int? = 16_000,
        name: String? = nil
    ) {
        self.slot = slot
        self.audioBase64 = audioBase64
        self.mimeType = mimeType
        self.sampleRate = sampleRate
        self.name = name
    }
}

public struct EnrollVoiceResponseDTO: Codable, Sendable, Equatable {
    public let voice: SavedVoiceRecordDTO
    public let voices: SavedVoicesStateDTO

    public init(voice: SavedVoiceRecordDTO, voices: SavedVoicesStateDTO) {
        self.voice = voice
        self.voices = voices
    }
}

public struct DeleteVoiceResponseDTO: Codable, Sendable, Equatable {
    public let deleted: Bool
    public let voices: SavedVoicesStateDTO

    public init(deleted: Bool, voices: SavedVoicesStateDTO) {
        self.deleted = deleted
        self.voices = voices
    }
}

public struct TTSResponseDTO: Codable, Sendable, Equatable {
    public let audioBase64: String
    public let mimeType: String?

    public init(audioBase64: String, mimeType: String? = nil) {
        self.audioBase64 = audioBase64
        self.mimeType = mimeType
    }
}

public struct PhoneticEnrichRequestDTO: Codable, Sendable {
    public let thaiText: String
    public let partnerLanguage: PartnerLanguage

    public init(thaiText: String, partnerLanguage: PartnerLanguage) {
        self.thaiText = thaiText
        self.partnerLanguage = partnerLanguage
    }
}

public struct PhoneticEnrichResponseDTO: Codable, Sendable, Equatable {
    public let phonetic: String

    public init(phonetic: String) {
        self.phonetic = phonetic
    }
}

public struct HealthResponseDTO: Codable, Sendable, Equatable {
    public let ok: Bool

    public init(ok: Bool) {
        self.ok = ok
    }
}

// MARK: - /ws/live-translate Client -> Server Frames

public enum ClientLiveFrame: Sendable {
    case ping
    case sessionInit(
        enSpeakerName: String,
        thSpeakerName: String,
        speakerMemory: SpeakerMemory,
        recentContext: [ContextMessage],
        scenePreset: LiveScenePreset,
        sessionGlossary: String,
        pausePacing: LivePausePacing,
        devConfig: ServerDevConfig?,
        partnerProfile: PartnerProfile? = nil,
        simultaneousSpeech: Bool? = nil
    )
    case audio(base64Pcm: String)
    case activityStart
    case activityEnd
    case audioStreamEnd
    case toneUpdate(ToneRegister)
    case genderUpdate(enSpeakerGender: SpeakerGender, thSpeakerGender: SpeakerGender)
    case voiceOutputUpdate(muted: Bool)
    case contextSeed([ContextMessage])
    case memoryUpdate(
        speakerMemory: SpeakerMemory?,
        sessionGlossary: String?,
        scenePreset: LiveScenePreset?,
        pausePacing: LivePausePacing?,
        simultaneousSpeech: Bool? = nil
    )
    case ambientUpdate(ambientNoisy: Bool?, aecActive: Bool?, outputIsolated: Bool? = nil)
    case gatheringSpeakerUpdate(speakerId: String, customName: String?, gender: SpeakerGender?)
    case devConfigUpdate(ServerDevConfig?)
    case cancelPlayback(turnId: Int?)
    case playbackState(
        state: String,
        turnId: Int?,
        remainingMs: Int?,
        hardwareTailMs: Int?,
        startsInMs: Int?
    )
    case playbackProgress(
        turnId: Int?,
        playedMs: Int?,
        durationMs: Int?,
        text: String?,
        characterIndex: Int?,
        audioEnded: Bool
    )
    case partnerProfile(PartnerProfile?)

    public func encodeJSON() throws -> String {
        switch self {
        case .ping:
            return #"{"type":"ping"}"#
        case .activityStart:
            return #"{"type":"activityStart"}"#
        case .activityEnd:
            return #"{"type":"activityEnd"}"#
        case .audioStreamEnd:
            return #"{"type":"audioStreamEnd"}"#
        case .partnerProfile(nil):
            return #"{"type":"partner_profile","partnerProfile":null}"#
        case .audio(let b64):
            // Fast path for clean Base64 PCM chunks (50 Hz) avoiding JSONEncoder/Data allocations.
            if !b64.utf8.contains(where: { $0 == 0x22 || $0 == 0x5C || $0 < 0x20 }) {
                return "{\"audio\":\"\(b64)\"}"
            }
            return try Self.encodeJSONPayload(AudioPayload(audio: b64))
        case .sessionInit(let enName, let thName, let mem, let ctx, let scene, let glossary, let pacing, let dev, let partnerProfile, let simultaneousSpeech):
            return try Self.encodeJSONPayload(
                SessionInitPayload(
                    enSpeakerName: enName,
                    thSpeakerName: thName,
                    speakerMemory: mem,
                    recentContext: ctx,
                    scenePreset: scene,
                    sessionGlossary: glossary,
                    pausePacing: pacing,
                    devConfig: (dev?.isEmpty == false) ? dev : nil,
                    partnerProfile: partnerProfile,
                    simultaneousSpeech: simultaneousSpeech
                )
            )
        case .toneUpdate(let tone):
            return try Self.encodeJSONPayload(ToneUpdatePayload(tone: tone))
        case .genderUpdate(let enG, let thG):
            return try Self.encodeJSONPayload(GenderUpdatePayload(enSpeakerGender: enG, thSpeakerGender: thG))
        case .voiceOutputUpdate(let muted):
            return try Self.encodeJSONPayload(VoiceOutputUpdatePayload(muted: muted))
        case .contextSeed(let turns):
            return try Self.encodeJSONPayload(ContextSeedPayload(turns: turns))
        case .memoryUpdate(let mem, let glossary, let scene, let pacing, let simultaneousSpeech):
            return try Self.encodeJSONPayload(
                MemoryUpdatePayload(
                    speakerMemory: mem,
                    sessionGlossary: glossary,
                    scenePreset: scene,
                    pausePacing: pacing,
                    simultaneousSpeech: simultaneousSpeech
                )
            )
        case .ambientUpdate(let noisy, let aec, let outputIsolated):
            return try Self.encodeJSONPayload(
                AmbientUpdatePayload(
                    ambientNoisy: noisy,
                    aecActive: aec,
                    outputIsolated: outputIsolated
                )
            )
        case .gatheringSpeakerUpdate(let spkId, let name, let gender):
            return try Self.encodeJSONPayload(
                GatheringSpeakerUpdatePayload(speakerId: spkId, customName: name, gender: gender)
            )
        case .devConfigUpdate(let cfg):
            // Always emit explicit "devConfig": {} when clearing overrides instead of omitting the key.
            return try Self.encodeJSONPayload(DevConfigUpdatePayload(devConfig: cfg ?? ServerDevConfig()))
        case .cancelPlayback(let turnId):
            return try Self.encodeJSONPayload(CancelPlaybackPayload(turnId: turnId))
        case .playbackState(let state, let turnId, let rem, let tail, let startsIn):
            return try Self.encodeJSONPayload(
                PlaybackStatePayload(
                    state: state,
                    turnId: turnId,
                    remainingMs: rem,
                    hardwareTailMs: tail,
                    startsInMs: startsIn
                )
            )
        case .playbackProgress(let turnId, let playedMs, let durationMs, let text, let characterIndex, let audioEnded):
            return try Self.encodeJSONPayload(
                PlaybackProgressPayload(
                    turnId: turnId,
                    playedMs: playedMs,
                    durationMs: durationMs,
                    text: text,
                    characterIndex: characterIndex,
                    audioEnded: audioEnded
                )
            )
        case .partnerProfile(let profile):
            return try Self.encodeJSONPayload(PartnerProfileUpdatePayload(partnerProfile: profile))
        }
    }

    private static func encodeJSONPayload<T: Encodable>(_ payload: T) throws -> String {
        let data = try JSONEncoder().encode(payload)
        return String(decoding: data, as: UTF8.self)
    }

    private struct AudioPayload: Encodable { let audio: String }
    private struct SessionInitPayload: Encodable {
        let type = "sessionInit"
        let enSpeakerName: String
        let thSpeakerName: String
        let speakerMemory: SpeakerMemory
        let recentContext: [ContextMessage]
        let scenePreset: LiveScenePreset
        let sessionGlossary: String
        let pausePacing: LivePausePacing
        let devConfig: ServerDevConfig?
        let partnerProfile: PartnerProfile?
        let simultaneousSpeech: Bool?
    }
    private struct ToneUpdatePayload: Encodable {
        let type = "toneUpdate"
        let tone: ToneRegister
    }
    private struct GenderUpdatePayload: Encodable {
        let type = "genderUpdate"
        let enSpeakerGender: SpeakerGender
        let thSpeakerGender: SpeakerGender
    }
    private struct VoiceOutputUpdatePayload: Encodable {
        let type = "voiceOutputUpdate"
        let muted: Bool
    }
    private struct ContextSeedPayload: Encodable {
        let type = "contextSeed"
        let turns: [ContextMessage]
    }
    private struct MemoryUpdatePayload: Encodable {
        let type = "memoryUpdate"
        let speakerMemory: SpeakerMemory?
        let sessionGlossary: String?
        let scenePreset: LiveScenePreset?
        let pausePacing: LivePausePacing?
        let simultaneousSpeech: Bool?
    }
    private struct AmbientUpdatePayload: Encodable {
        let type = "ambientUpdate"
        let ambientNoisy: Bool?
        let aecActive: Bool?
        let outputIsolated: Bool?
    }
    private struct GatheringSpeakerUpdatePayload: Encodable {
        let type = "gatheringSpeakerUpdate"
        let speakerId: String
        let customName: String?
        let gender: SpeakerGender?
    }
    private struct DevConfigUpdatePayload: Encodable {
        let type = "devConfigUpdate"
        let devConfig: ServerDevConfig
    }
    private struct CancelPlaybackPayload: Encodable {
        let type = "cancelPlayback"
        let turnId: Int?
    }
    private struct PlaybackStatePayload: Encodable {
        let type = "playbackState"
        let state: String
        let turnId: Int?
        let remainingMs: Int?
        let hardwareTailMs: Int?
        let startsInMs: Int?
    }
    private struct PlaybackProgressPayload: Encodable {
        let type = "playback_progress"
        let turnId: Int?
        let playedMs: Int?
        let durationMs: Int?
        let text: String?
        let characterIndex: Int?
        let audioEnded: Bool
    }
    private struct PartnerProfileUpdatePayload: Encodable {
        let type = "partner_profile"
        let partnerProfile: PartnerProfile?
    }
}

// MARK: - /ws/live-translate Server -> Client Frames

public enum ServerLiveFrame: Sendable, Equatable {
    case ready(
        model: String,
        liveModel: LiveModelId?,
        liveTts: LiveTtsBackend?,
        sttRegion: String?,
        engine: String? = nil,
        engineSubMode: String? = nil,
        appliedDevConfig: ServerDevConfig? = nil,
        direction: LiveDirection? = nil,
        turnMode: String? = nil,
        tone: ToneRegister? = nil,
        proModel: LiveModelId? = nil,
        proTts: LiveTtsBackend? = nil,
        liveStt: LiveSttBackend? = nil
    )
    case inputTranscript(
        text: String,
        turnId: Int,
        sourceLang: LanguageCode?,
        targetLang: LanguageCode?,
        provisional: Bool,
        avgConfidence: Double?,
        uncertainSpans: [UncertainSpan]?,
        speakingRateWpm: Double?,
        echoFiltered: Bool,
        speakerId: String?,
        speakerLabel: String?,
        speakerColorIndex: Int?,
        speakerVoiceStatus: GatheringSpeakerVoiceStatus?,
        turnSeq: Int? = nil,
        segmentId: String? = nil
    )
    case outputTranscript(
        text: String,
        turnId: Int,
        sourceLang: LanguageCode?,
        targetLang: LanguageCode?,
        turnSeq: Int? = nil,
        segmentId: String? = nil,
        replaceText: String? = nil
    )
    case audio(base64Pcm24k: String, turnId: Int, targetLang: LanguageCode?)
    case turnProgress(turnId: Int)
    case turnComplete(
        empty: Bool,
        turnId: Int,
        sourceLang: LanguageCode?,
        targetLang: LanguageCode?,
        echoFiltered: Bool,
        avgConfidence: Double?,
        uncertainSpans: [UncertainSpan]?,
        speakingRateWpm: Double?,
        speakerId: String?,
        speakerLabel: String?,
        speakerColorIndex: Int?,
        speakerVoiceStatus: GatheringSpeakerVoiceStatus?,
        telemetry: LiveTurnTelemetry?,
        turnSeq: Int? = nil,
        segmentId: String? = nil
    )
    case bargeIn(turnId: Int?, sourceLang: LanguageCode?, text: String?)
    case health(LiveHealthEvent)
    case guardrailEvent(
        turnId: Int?,
        reason: String,
        detail: String?,
        action: String,
        targetLang: LanguageCode?,
        atMs: Double?
    )
    case devTelemetry(LiveTurnTelemetry)
    case devConfigAck(pendingRestartKeys: [String], appliedDevConfig: ServerDevConfig? = nil)
    case gatheringSpeaker(GatheringSpeakerProfile)
    case error(message: String, fatal: Bool)
    case pong
    case unknown(String)

    private static func isHexDigit(_ scalar: Unicode.Scalar) -> Bool {
        let value = scalar.value
        return (value >= 0x30 && value <= 0x39)
            || (value >= 0x41 && value <= 0x46)
            || (value >= 0x61 && value <= 0x66)
    }

    /// Parses the additive zero-PII `sid` session correlation token from a raw
    /// `ready` frame while leaving the frozen v1 `.ready` associated-value shape
    /// unchanged for existing decoders and fixtures. Non-hex/oversized values
    /// are rejected so the token can be logged safely.
    public static func readySessionId(from data: Data) -> String? {
        guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let type = object["type"] as? String,
              type == "ready",
              let raw = object["sid"] as? String else {
            return nil
        }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let scalars = trimmed.unicodeScalars
        guard !scalars.isEmpty,
              scalars.count <= 32,
              scalars.allSatisfy({ Self.isHexDigit($0) }) else {
            return nil
        }
        return trimmed.lowercased()
    }

    public static func decode(from data: Data) throws -> ServerLiveFrame {
        let envelope = try JSONDecoder().decode(TypeEnvelope.self, from: data)
        let decoder = JSONDecoder()
        switch envelope.type {
        case "ready":
            return try decodeReady(from: data, decoder: decoder)
        case "inputTranscript":
            return try decodeInputTranscript(from: data, decoder: decoder)
        case "outputTranscript":
            return try decodeOutputTranscript(from: data, decoder: decoder)
        case "audio":
            return try decodeAudio(from: data, decoder: decoder)
        case "turnProgress":
            return try decodeTurnProgress(from: data, decoder: decoder)
        case "turnComplete":
            return try decodeTurnComplete(from: data, decoder: decoder)
        case "guardrail_event":
            return try decodeGuardrailEvent(from: data, decoder: decoder)
        case "bargeIn":
            return try decodeBargeIn(from: data, decoder: decoder)
        case "health":
            return try decodeHealth(from: data, decoder: decoder)
        case "devTelemetry":
            return try decodeDevTelemetry(from: data, decoder: decoder)
        case "devConfigAck":
            return try decodeDevConfigAck(from: data, decoder: decoder)
        case "gatheringSpeaker":
            return try decodeGatheringSpeaker(from: data, decoder: decoder)
        case "error":
            return try decodeError(from: data, decoder: decoder)
        case "pong":
            return .pong
        default:
            return .unknown(envelope.type)
        }
    }

    private static func decodeReady(from data: Data, decoder: JSONDecoder) throws -> ServerLiveFrame {
        let p = try decoder.decode(ReadyPayload.self, from: data)
        return .ready(
            model: p.model ?? "",
            liveModel: p.liveModel.flatMap(Self.readyLiveModel),
            liveTts: p.liveTts.flatMap(LiveTtsBackend.init(rawValue:)),
            sttRegion: p.sttRegion,
            engine: p.engine,
            engineSubMode: p.engineSubMode,
            appliedDevConfig: p.appliedDevConfig,
            direction: p.direction.flatMap(LiveDirection.init(rawValue:)),
            turnMode: p.turnMode,
            tone: p.tone.flatMap(ToneRegister.init(rawValue:)),
            proModel: p.proModel.flatMap(Self.readyLiveModel),
            proTts: p.proTts.flatMap(LiveTtsBackend.init(rawValue:)),
            liveStt: p.liveStt.flatMap(LiveSttBackend.init(rawValue:))
        )
    }

    private static func decodeInputTranscript(from data: Data, decoder: JSONDecoder) throws -> ServerLiveFrame {
        let p = try decoder.decode(InputTranscriptPayload.self, from: data)
        return .inputTranscript(
            text: p.text ?? "",
            turnId: p.turnId ?? 0,
            sourceLang: p.sourceLang.flatMap(LanguageCode.init(rawValue:)),
            targetLang: p.targetLang.flatMap(LanguageCode.init(rawValue:)),
            provisional: p.provisional ?? false,
            avgConfidence: p.avgConfidence,
            uncertainSpans: p.uncertainSpans,
            speakingRateWpm: p.speakingRateWpm,
            echoFiltered: p.echoFiltered ?? false,
            speakerId: p.speakerId,
            speakerLabel: p.speakerLabel,
            speakerColorIndex: p.speakerColorIndex,
            speakerVoiceStatus: p.speakerVoiceStatus.flatMap(GatheringSpeakerVoiceStatus.init(rawValue:)),
            turnSeq: p.turnSeq,
            segmentId: p.segmentId
        )
    }

    private static func decodeOutputTranscript(from data: Data, decoder: JSONDecoder) throws -> ServerLiveFrame {
        let p = try decoder.decode(OutputTranscriptPayload.self, from: data)
        return .outputTranscript(
            text: p.text ?? "",
            turnId: p.turnId ?? 0,
            sourceLang: p.sourceLang.flatMap(LanguageCode.init(rawValue:)),
            targetLang: p.targetLang.flatMap(LanguageCode.init(rawValue:)),
            turnSeq: p.turnSeq,
            segmentId: p.segmentId,
            replaceText: p.replaceText
        )
    }

    private static func decodeAudio(from data: Data, decoder: JSONDecoder) throws -> ServerLiveFrame {
        let p = try decoder.decode(AudioPayload.self, from: data)
        return .audio(
            base64Pcm24k: p.audio ?? "",
            turnId: p.turnId ?? 0,
            targetLang: p.targetLang.flatMap(LanguageCode.init(rawValue:))
        )
    }

    private static func decodeTurnProgress(from data: Data, decoder: JSONDecoder) throws -> ServerLiveFrame {
        let p = try decoder.decode(TurnProgressPayload.self, from: data)
        return .turnProgress(turnId: p.turnId ?? 0)
    }

    private static func decodeTurnComplete(from data: Data, decoder: JSONDecoder) throws -> ServerLiveFrame {
        let p = try decoder.decode(TurnCompletePayload.self, from: data)
        return .turnComplete(
            empty: p.empty ?? false,
            turnId: p.turnId ?? 0,
            sourceLang: p.sourceLang.flatMap(LanguageCode.init(rawValue:)),
            targetLang: p.targetLang.flatMap(LanguageCode.init(rawValue:)),
            echoFiltered: p.echoFiltered ?? false,
            avgConfidence: p.avgConfidence,
            uncertainSpans: p.uncertainSpans,
            speakingRateWpm: p.speakingRateWpm,
            speakerId: p.speakerId,
            speakerLabel: p.speakerLabel,
            speakerColorIndex: p.speakerColorIndex,
            speakerVoiceStatus: p.speakerVoiceStatus.flatMap(GatheringSpeakerVoiceStatus.init(rawValue:)),
            telemetry: p.telemetry,
            turnSeq: p.turnSeq,
            segmentId: p.segmentId
        )
    }

    private static func decodeGuardrailEvent(from data: Data, decoder: JSONDecoder) throws -> ServerLiveFrame {
        let p = try decoder.decode(GuardrailEventPayload.self, from: data)
        return .guardrailEvent(
            turnId: p.turnId,
            reason: p.reason ?? "meta_commentary",
            detail: p.detail,
            action: p.action ?? "rejected",
            targetLang: p.targetLang.flatMap(LanguageCode.init(rawValue:)),
            atMs: p.atMs
        )
    }

    private static func decodeBargeIn(from data: Data, decoder: JSONDecoder) throws -> ServerLiveFrame {
        let p = try decoder.decode(BargeInPayload.self, from: data)
        return .bargeIn(
            turnId: p.turnId,
            sourceLang: p.sourceLang.flatMap(LanguageCode.init(rawValue:)),
            text: p.text
        )
    }

    private static func decodeHealth(from data: Data, decoder: JSONDecoder) throws -> ServerLiveFrame {
        let p = try decoder.decode(HealthPayload.self, from: data)
        if let code = p.code.flatMap(LiveHealthEventCode.init(rawValue:)) {
            return .health(
                LiveHealthEvent(
                    code: code,
                    severity: p.severity ?? "info",
                    message: p.message,
                    detail: p.detail,
                    atMs: p.atMs ?? (Date().timeIntervalSince1970 * 1000)
                )
            )
        }
        return .unknown("health")
    }

    private static func decodeDevTelemetry(from data: Data, decoder: JSONDecoder) throws -> ServerLiveFrame {
        let p = try decoder.decode(DevTelemetryPayload.self, from: data)
        return .devTelemetry(p.telemetry ?? LiveTurnTelemetry())
    }

    private static func decodeDevConfigAck(from data: Data, decoder: JSONDecoder) throws -> ServerLiveFrame {
        let p = try decoder.decode(DevConfigAckPayload.self, from: data)
        return .devConfigAck(
            pendingRestartKeys: p.pendingRestartKeys ?? [],
            appliedDevConfig: p.appliedDevConfig
        )
    }

    private static func decodeGatheringSpeaker(from data: Data, decoder: JSONDecoder) throws -> ServerLiveFrame {
        let p = try decoder.decode(GatheringSpeakerPayload.self, from: data)
        if let speaker = p.speaker {
            return .gatheringSpeaker(speaker)
        }
        return .unknown("gatheringSpeaker")
    }

    private static func decodeError(from data: Data, decoder: JSONDecoder) throws -> ServerLiveFrame {
        let p = try decoder.decode(ErrorPayload.self, from: data)
        return .error(
            message: firstNonEmpty(p.error, p.message) ?? "Live voice connection interrupted.",
            fatal: p.fatal ?? false
        )
    }

    private struct TypeEnvelope: Decodable {
        let type: String
    }

    private struct ReadyPayload: Decodable {
        let model: String?
        let engine: String?
        let engineSubMode: String?
        let liveModel: String?
        let liveTts: String?
        let sttRegion: String?
        let appliedDevConfig: ServerDevConfig?
        let direction: String?
        let turnMode: String?
        let tone: String?
        let proModel: String?
        let proTts: String?
        let liveStt: String?
    }

    /// Maps legacy persisted `gemini-4-live` ready frames to the canonical native
    /// `gemini-live-1` model id; unknown future ids still decode to nil.
    private static func readyLiveModel(_ raw: String) -> LiveModelId? {
        if raw == LiveModelId.gemini4Live.rawValue {
            return .geminiLive1
        }
        return LiveModelId(rawValue: raw)
    }

    private struct InputTranscriptPayload: Decodable {
        let text: String?
        let turnId: Int?
        let sourceLang: String?
        let targetLang: String?
        let provisional: Bool?
        let avgConfidence: Double?
        let uncertainSpans: [UncertainSpan]?
        let speakingRateWpm: Double?
        let echoFiltered: Bool?
        let speakerId: String?
        let speakerLabel: String?
        let speakerColorIndex: Int?
        let speakerVoiceStatus: String?
        let turnSeq: Int?
        let segmentId: String?

        private enum CodingKeys: String, CodingKey {
            case text, turnId, sourceLang, targetLang, provisional, avgConfidence
            case uncertainSpans, speakingRateWpm, echoFiltered, speakerId, speakerLabel
            case speakerColorIndex, speakerVoiceStatus
            case turnSeq = "turn_seq"
            case segmentId = "segment_id"
        }
    }

    private struct OutputTranscriptPayload: Decodable {
        let text: String?
        let turnId: Int?
        let sourceLang: String?
        let targetLang: String?
        let turnSeq: Int?
        let segmentId: String?
        let replaceText: String?

        private enum CodingKeys: String, CodingKey {
            case text, turnId, sourceLang, targetLang, replaceText
            case turnSeq = "turn_seq"
            case segmentId = "segment_id"
        }
    }

    private struct AudioPayload: Decodable {
        let audio: String?
        let turnId: Int?
        let targetLang: String?
    }

    private struct TurnProgressPayload: Decodable {
        let turnId: Int?
    }

    private struct TurnCompletePayload: Decodable {
        let empty: Bool?
        let turnId: Int?
        let sourceLang: String?
        let targetLang: String?
        let echoFiltered: Bool?
        let avgConfidence: Double?
        let uncertainSpans: [UncertainSpan]?
        let speakingRateWpm: Double?
        let speakerId: String?
        let speakerLabel: String?
        let speakerColorIndex: Int?
        let speakerVoiceStatus: String?
        let telemetry: LiveTurnTelemetry?
        let turnSeq: Int?
        let segmentId: String?

        private enum CodingKeys: String, CodingKey {
            case empty, turnId, sourceLang, targetLang, echoFiltered, avgConfidence
            case uncertainSpans, speakingRateWpm, speakerId, speakerLabel
            case speakerColorIndex, speakerVoiceStatus, telemetry
            case turnSeq = "turn_seq"
            case segmentId = "segment_id"
        }

        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            empty = try c.decodeIfPresent(Bool.self, forKey: .empty)
            turnId = try c.decodeIfPresent(Int.self, forKey: .turnId)
            sourceLang = try c.decodeIfPresent(String.self, forKey: .sourceLang)
            targetLang = try c.decodeIfPresent(String.self, forKey: .targetLang)
            echoFiltered = try c.decodeIfPresent(Bool.self, forKey: .echoFiltered)
            avgConfidence = try c.decodeIfPresent(Double.self, forKey: .avgConfidence)
            uncertainSpans = try c.decodeIfPresent([UncertainSpan].self, forKey: .uncertainSpans)
            speakingRateWpm = try c.decodeIfPresent(Double.self, forKey: .speakingRateWpm)
            speakerId = try c.decodeIfPresent(String.self, forKey: .speakerId)
            speakerLabel = try c.decodeIfPresent(String.self, forKey: .speakerLabel)
            speakerColorIndex = try c.decodeIfPresent(Int.self, forKey: .speakerColorIndex)
            speakerVoiceStatus = try c.decodeIfPresent(String.self, forKey: .speakerVoiceStatus)
            // Malformed telemetry (wrong container or fields) degrades to nil/partial
            // instead of rejecting the whole turnComplete frame.
            telemetry = try? c.decode(LiveTurnTelemetry.self, forKey: .telemetry)
            turnSeq = try c.decodeIfPresent(Int.self, forKey: .turnSeq)
            segmentId = try c.decodeIfPresent(String.self, forKey: .segmentId)
        }
    }

    private struct GuardrailEventPayload: Decodable {
        let turnId: Int?
        let reason: String?
        let detail: String?
        let action: String?
        let targetLang: String?
        let atMs: Double?
    }

    private struct BargeInPayload: Decodable {
        let turnId: Int?
        let sourceLang: String?
        let text: String?
    }

    private struct HealthPayload: Decodable {
        let code: String?
        let severity: String?
        let message: String?
        let detail: String?
        let atMs: Double?
    }

    private struct DevTelemetryPayload: Decodable {
        let telemetry: LiveTurnTelemetry?

        private enum CodingKeys: String, CodingKey {
            case telemetry
        }

        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            telemetry = try? c.decode(LiveTurnTelemetry.self, forKey: .telemetry)
        }
    }

    private struct DevConfigAckPayload: Decodable {
        let appliedDevConfig: ServerDevConfig?
        let pendingRestartKeys: [String]?
    }

    private struct GatheringSpeakerPayload: Decodable {
        let speaker: GatheringSpeakerProfile?
    }

    private struct ErrorPayload: Decodable {
        let error: String?
        let message: String?
        let fatal: Bool?
    }
}

// MARK: - Negotiated KPA1/KPA2 raw PCM16LE binary audio frames

public enum LiveBinaryAudioFrameCodecError: Error, Equatable, Sendable {
    case invalidMagic
    case unsupportedVersion(UInt8)
    case unsupportedFrameType(UInt8)
    case unsupportedFlags(UInt16)
    case unsupportedSampleRate(UInt32)
    case invalidPayloadLength(UInt32)
    case oversizedPayload(Int, max: Int)
    case oddPayloadLength(Int)
    case payloadLengthMismatch(expected: Int, actual: Int)
    case truncatedFrame(expected: Int, actual: Int)
    case invalidBase64
}

/// KPA2 per-frame telemetry packed into header bytes 5..7 while keeping the
/// sample rate, sequence, and payload offsets identical to KPA1.
public struct Kpa2FrameTelemetry: Sendable, Equatable {
    public static let flagPlaybackActive: UInt8 = 1 << 0
    public static let flagVpioConverged: UInt8 = 1 << 1
    public static let flagImpulseClamped: UInt8 = 1 << 2
    public static let validFlagsMask: UInt8 = 0x07
    public static let minLevelerGainDb = -32.0
    public static let maxLevelerGainDb = 31.75

    public let sileroSpeechProb: Double
    public let levelerGainDb: Double
    public let isPlaybackActive: Bool
    public let isVpioConverged: Bool
    public let isImpulseClamped: Bool

    public init(
        sileroSpeechProb: Double,
        levelerGainDb: Double,
        isPlaybackActive: Bool,
        isVpioConverged: Bool,
        isImpulseClamped: Bool
    ) {
        self.sileroSpeechProb = sileroSpeechProb
        self.levelerGainDb = levelerGainDb
        self.isPlaybackActive = isPlaybackActive
        self.isVpioConverged = isVpioConverged
        self.isImpulseClamped = isImpulseClamped
    }

    public var flags: UInt8 {
        var flags: UInt8 = 0
        if isPlaybackActive { flags |= Self.flagPlaybackActive }
        if isVpioConverged { flags |= Self.flagVpioConverged }
        if isImpulseClamped { flags |= Self.flagImpulseClamped }
        return flags
    }

    /// Clamps and quantizes a Silero speech probability into the packed U8 range.
    /// Uses `floor(x + 0.5)` quantization to match JS `Math.round` at .5 boundaries.
    public static func quantizeSpeechProbability(_ probability: Double) -> UInt8 {
        let clamped = clampFinite(probability, min: 0.0, max: 1.0)
        let rounded = Int(floor(clamped * 255.0 + 0.5))
        return UInt8(clamping: rounded)
    }

    /// Clamps and quantizes gain dB into 0.25 dB Int8 steps.
    /// Uses `floor(x + 0.5)` quantization to match JS `Math.round` at .5 boundaries.
    public static func quantizeLevelerGainDb(_ gainDb: Double) -> Int8 {
        let clamped = clampFinite(
            gainDb,
            min: Self.minLevelerGainDb,
            max: Self.maxLevelerGainDb
        )
        let rounded = Int(floor(clamped * 4.0 + 0.5))
        return Int8(clamping: rounded)
    }

    public static func decodeSpeechProbability(_ byte: UInt8) -> Double {
        Double(byte) / 255.0
    }

    public static func decodeLevelerGainDb(_ value: Int8) -> Double {
        Double(value) / 4.0
    }

    private static func clampFinite(
        _ value: Double,
        min lower: Double,
        max upper: Double
    ) -> Double {
        if value.isNaN {
            return Swift.min(Swift.max(0.0, lower), upper)
        }
        if value == .infinity { return upper }
        if value == -.infinity { return lower }
        if value < lower { return lower }
        if value > upper { return upper }
        return value
    }
}

/// Deterministic raw PCM16LE audio chunk frame for negotiated `binaryAudio=1` WebSockets.
/// Wire layout matches backend `httpSecurity.ts` KPA1/KPA2 parser:
/// KPA1: 0..3 "KPA1", 4 version=1, 5 frame type=1, 6..7 flags=0.
/// KPA2: 0..3 "KPA2", 4 version=2, 5 (1 << 4) | telemetry flags (bits 0..2),
/// 6 sileroSpeechProb U8, 7 levelerGainDb Int8 (0.25 dB steps).
/// Shared: 8..11 sampleRate LE (8000|16000), 12..15 sequence LE,
/// 16..19 payload byte count LE, 20.. raw PCM16LE payload.
public struct LiveBinaryAudioFrame: Sendable, Equatable {
    public static let magicBytes: [UInt8] = [0x4B, 0x50, 0x41, 0x31] // "KPA1"
    public static let magicString = "KPA1"
    public static let version: UInt8 = 1
    public static let kpa2MagicBytes: [UInt8] = [0x4B, 0x50, 0x41, 0x32] // "KPA2"
    public static let kpa2MagicString = "KPA2"
    public static let kpa2Version: UInt8 = 2
    public static let supportedVersions: [UInt8] = [1, 2]
    public static let pcm16FrameType: UInt8 = 1
    public static let headerByteCount = 20
    public static let supportedSampleRates: [Int] = [8_000, 16_000]
    public static let maxPayloadBytes = 256 * 1024
    public static let maxFrameBytes = headerByteCount + maxPayloadBytes
    public static let queryParameterName = "binaryAudio"
    public static let negotiatedQueryValue = "1"

    public let sampleRate: Int
    public let sequence: UInt32
    public let pcm16LE: Data
    public let telemetry: Kpa2FrameTelemetry?

    public init(
        sampleRate: Int = 16_000,
        sequence: UInt32 = 0,
        pcm16LE: Data,
        telemetry: Kpa2FrameTelemetry? = nil
    ) throws {
        guard Self.supportedSampleRates.contains(sampleRate) else {
            throw LiveBinaryAudioFrameCodecError.unsupportedSampleRate(
                UInt32(clamping: sampleRate)
            )
        }
        guard !pcm16LE.isEmpty else {
            throw LiveBinaryAudioFrameCodecError.invalidPayloadLength(0)
        }
        guard pcm16LE.count % 2 == 0 else {
            throw LiveBinaryAudioFrameCodecError.oddPayloadLength(pcm16LE.count)
        }
        guard pcm16LE.count <= Self.maxPayloadBytes else {
            throw LiveBinaryAudioFrameCodecError.oversizedPayload(
                pcm16LE.count,
                max: Self.maxPayloadBytes
            )
        }
        self.sampleRate = sampleRate
        self.sequence = sequence
        self.pcm16LE = pcm16LE
        self.telemetry = telemetry
    }

    public var protocolVersion: UInt8 {
        telemetry == nil ? Self.version : Self.kpa2Version
    }

    public var base64PCM: String {
        pcm16LE.base64EncodedString()
    }

    public var clientLiveFrame: ClientLiveFrame {
        .audio(base64Pcm: base64PCM)
    }

    public func encodeClientJSON() throws -> String {
        try clientLiveFrame.encodeJSON()
    }

    public func encode() -> Data {
        var frame = Data(capacity: Self.headerByteCount + pcm16LE.count)
        if let telemetry {
            frame.append(contentsOf: Self.kpa2MagicBytes)
            frame.append(Self.kpa2Version)
            frame.append((Self.pcm16FrameType << 4) | telemetry.flags)
            frame.append(
                Kpa2FrameTelemetry.quantizeSpeechProbability(telemetry.sileroSpeechProb)
            )
            frame.append(
                UInt8(
                    bitPattern: Kpa2FrameTelemetry.quantizeLevelerGainDb(
                        telemetry.levelerGainDb
                    )
                )
            )
        } else {
            frame.append(contentsOf: Self.magicBytes)
            frame.append(Self.version)
            frame.append(Self.pcm16FrameType)
            Self.appendUInt16LE(&frame, 0)
        }
        appendUInt32LE(&frame, UInt32(sampleRate))
        appendUInt32LE(&frame, sequence)
        appendUInt32LE(&frame, UInt32(pcm16LE.count))
        frame.append(pcm16LE)
        return frame
    }

    public static func encode(
        pcm16LE: Data,
        sampleRate: Int = 16_000,
        sequence: UInt32 = 0
    ) throws -> Data {
        try LiveBinaryAudioFrame(
            sampleRate: sampleRate,
            sequence: sequence,
            pcm16LE: pcm16LE
        ).encode()
    }

    public static func encode(
        pcm16LE: Data,
        sampleRate: Int = 16_000,
        sequence: UInt32 = 0,
        telemetry: Kpa2FrameTelemetry?
    ) throws -> Data {
        try LiveBinaryAudioFrame(
            sampleRate: sampleRate,
            sequence: sequence,
            pcm16LE: pcm16LE,
            telemetry: telemetry
        ).encode()
    }

    public static func decode(_ data: Data) throws -> LiveBinaryAudioFrame {
        let bytes = [UInt8](data)
        let actualCount = bytes.count
        guard actualCount >= headerByteCount else {
            throw LiveBinaryAudioFrameCodecError.truncatedFrame(
                expected: headerByteCount,
                actual: actualCount
            )
        }
        guard actualCount <= maxFrameBytes else {
            throw LiveBinaryAudioFrameCodecError.oversizedPayload(
                actualCount - headerByteCount,
                max: maxPayloadBytes
            )
        }
        let isKpa1 = bytes[0] == magicBytes[0]
            && bytes[1] == magicBytes[1]
            && bytes[2] == magicBytes[2]
            && bytes[3] == magicBytes[3]
        let isKpa2 = bytes[0] == kpa2MagicBytes[0]
            && bytes[1] == kpa2MagicBytes[1]
            && bytes[2] == kpa2MagicBytes[2]
            && bytes[3] == kpa2MagicBytes[3]
        guard isKpa1 || isKpa2 else {
            throw LiveBinaryAudioFrameCodecError.invalidMagic
        }
        let expectedVersion = isKpa2 ? kpa2Version : version
        guard bytes[4] == expectedVersion else {
            throw LiveBinaryAudioFrameCodecError.unsupportedVersion(bytes[4])
        }
        var telemetry: Kpa2FrameTelemetry?
        if isKpa1 {
            guard bytes[5] == pcm16FrameType else {
                throw LiveBinaryAudioFrameCodecError.unsupportedFrameType(bytes[5])
            }
            let flags = UInt16(bytes[6]) | (UInt16(bytes[7]) << 8)
            guard flags == 0 else {
                throw LiveBinaryAudioFrameCodecError.unsupportedFlags(flags)
            }
        } else {
            let headerByte = bytes[5]
            let frameType = headerByte >> 4
            guard frameType == pcm16FrameType else {
                throw LiveBinaryAudioFrameCodecError.unsupportedFrameType(headerByte)
            }
            let flags = headerByte & 0x0F
            guard (flags & ~Kpa2FrameTelemetry.validFlagsMask) == 0 else {
                throw LiveBinaryAudioFrameCodecError.unsupportedFlags(UInt16(flags))
            }
            telemetry = Kpa2FrameTelemetry(
                sileroSpeechProb: Kpa2FrameTelemetry.decodeSpeechProbability(bytes[6]),
                levelerGainDb: Kpa2FrameTelemetry.decodeLevelerGainDb(
                    Int8(bitPattern: bytes[7])
                ),
                isPlaybackActive:
                    (flags & Kpa2FrameTelemetry.flagPlaybackActive) != 0,
                isVpioConverged:
                    (flags & Kpa2FrameTelemetry.flagVpioConverged) != 0,
                isImpulseClamped:
                    (flags & Kpa2FrameTelemetry.flagImpulseClamped) != 0
            )
        }
        let rawSampleRate = readUInt32LE(bytes, 8)
        guard supportedSampleRates.contains(Int(rawSampleRate)) else {
            throw LiveBinaryAudioFrameCodecError.unsupportedSampleRate(rawSampleRate)
        }
        let sequence = readUInt32LE(bytes, 12)
        let rawPayloadLength = readUInt32LE(bytes, 16)
        guard rawPayloadLength > 0 else {
            throw LiveBinaryAudioFrameCodecError.invalidPayloadLength(rawPayloadLength)
        }
        guard rawPayloadLength <= UInt32(maxPayloadBytes) else {
            throw LiveBinaryAudioFrameCodecError.oversizedPayload(
                Int(rawPayloadLength),
                max: maxPayloadBytes
            )
        }
        let payloadLength = Int(rawPayloadLength)
        guard payloadLength % 2 == 0 else {
            throw LiveBinaryAudioFrameCodecError.oddPayloadLength(payloadLength)
        }
        let remaining = actualCount - headerByteCount
        guard payloadLength == remaining else {
            throw LiveBinaryAudioFrameCodecError.payloadLengthMismatch(
                expected: payloadLength,
                actual: remaining
            )
        }
        let payload = Data(bytes[headerByteCount..<actualCount])
        return try LiveBinaryAudioFrame(
            sampleRate: Int(rawSampleRate),
            sequence: sequence,
            pcm16LE: payload,
            telemetry: telemetry
        )
    }

    public static func fromBase64PCM(
        _ base64: String,
        sampleRate: Int = 16_000,
        sequence: UInt32 = 0
    ) throws -> LiveBinaryAudioFrame {
        guard let pcm = PCMCodec.pcm16Data(fromBase64: base64) else {
            throw LiveBinaryAudioFrameCodecError.invalidBase64
        }
        return try LiveBinaryAudioFrame(
            sampleRate: sampleRate,
            sequence: sequence,
            pcm16LE: pcm
        )
    }

    /// Parses additive `binaryAudio` / `binaryAudioCapability.negotiated` fields from a
    /// raw `ready` frame JSON without changing the frozen `ServerLiveFrame.ready` arity.
    /// Missing, false, non-ready, or malformed payloads conservatively fall back to JSON.
    public static func readyNegotiatesBinaryAudio(from data: Data) -> Bool {
        guard let payload = try? JSONDecoder().decode(
            ReadyBinaryAudioNegotiationPayload.self,
            from: data
        ) else {
            return false
        }
        return payload.type == "ready"
            && payload.binaryAudio == true
            && payload.binaryAudioCapability?.negotiated == true
    }

    /// Returns true when a raw `ready` JSON frame negotiates binary audio AND advertises KPA2.
    public static func readyNegotiatesKpa2(from data: Data) -> Bool {
        guard readyNegotiatesBinaryAudio(from: data),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return false
        }
        return supportsKpa2(inReadyPayload: json)
    }

    /// Returns true when a `ready` payload advertises KPA2 either through
    /// `binaryAudioCapability.versions` containing 2 or a `version >= 2`.
    public static func supportsKpa2(inReadyPayload json: [String: Any]) -> Bool {
        guard let capability = json["binaryAudioCapability"] as? [String: Any] else {
            return false
        }
        if let versions = capability["versions"] as? [Any] {
            for entry in versions {
                if let number = entry as? NSNumber, number.doubleValue >= 2.0 {
                    return true
                }
            }
        }
        if let version = capability["version"] as? NSNumber, version.doubleValue >= 2.0 {
            return true
        }
        return false
    }

    private static func appendUInt16LE(_ data: inout Data, _ value: UInt16) {
        var littleEndian = value.littleEndian
        withUnsafeBytes(of: &littleEndian) { data.append(contentsOf: $0) }
    }

}

// MARK: - Negotiated KPT1 raw PCM16LE 24 kHz binary TTS frames

public enum LiveBinaryTtsFrameCodecError: Error, Equatable, Sendable {
    case invalidMagic
    case unsupportedVersion(UInt8)
    case unsupportedFrameType(UInt8)
    case invalidTargetLangCode(UInt8)
    case unsupportedFlags(UInt8)
    case unsupportedSampleRate(UInt32)
    case invalidPayloadLength(UInt32)
    case oversizedPayload(Int, max: Int)
    case oddPayloadLength(Int)
    case payloadLengthMismatch(expected: Int, actual: Int)
    case truncatedFrame(expected: Int, actual: Int)
    case invalidTurnId(Int)
}

/// Deterministic raw PCM16LE 24 kHz TTS downlink frame for negotiated `binaryTts=1` WebSockets.
/// Wire layout (20-byte little-endian header):
/// 0..3 "KPT1", 4 version=1, 5 frame type=1, 6 targetLangCode (0 nil, 1 en, 2 th, 3 et),
/// 7 flags=0, 8..11 sampleRate LE (24000), 12..15 turnId LE, 16..19 payloadLength LE,
/// 20.. raw PCM16LE 24 kHz audio bytes.
public struct LiveBinaryTtsFrame: Sendable, Equatable {
    public static let magicBytes: [UInt8] = [0x4B, 0x50, 0x54, 0x31] // "KPT1"
    public static let magicString = "KPT1"
    public static let version: UInt8 = 1
    public static let pcm16FrameType: UInt8 = 1
    public static let headerByteCount = 20
    public static let supportedSampleRates: [Int] = [24_000]
    public static let maxPayloadBytes = 512 * 1024
    public static let maxFrameBytes = headerByteCount + maxPayloadBytes
    public static let queryParameterName = "binaryTts"
    public static let negotiatedQueryValue = "1"

    public let sampleRate: Int
    public let turnId: Int
    public let targetLang: LanguageCode?
    public let pcm16LE: Data

    public init(
        sampleRate: Int = 24_000,
        turnId: Int,
        targetLang: LanguageCode? = nil,
        pcm16LE: Data
    ) throws {
        guard Self.supportedSampleRates.contains(sampleRate) else {
            throw LiveBinaryTtsFrameCodecError.unsupportedSampleRate(
                UInt32(clamping: sampleRate)
            )
        }
        guard turnId >= 0, UInt64(turnId) <= UInt64(UInt32.max) else {
            throw LiveBinaryTtsFrameCodecError.invalidTurnId(turnId)
        }
        guard !pcm16LE.isEmpty else {
            throw LiveBinaryTtsFrameCodecError.invalidPayloadLength(0)
        }
        guard pcm16LE.count % 2 == 0 else {
            throw LiveBinaryTtsFrameCodecError.oddPayloadLength(pcm16LE.count)
        }
        guard pcm16LE.count <= Self.maxPayloadBytes else {
            throw LiveBinaryTtsFrameCodecError.oversizedPayload(
                pcm16LE.count,
                max: Self.maxPayloadBytes
            )
        }
        self.sampleRate = sampleRate
        self.turnId = turnId
        self.targetLang = targetLang
        self.pcm16LE = pcm16LE
    }

    public static func hasMagicPrefix(_ data: Data) -> Bool {
        guard data.count >= 4 else { return false }
        return data.withUnsafeBytes { (raw: UnsafeRawBufferPointer) in
            raw[0] == magicBytes[0]
                && raw[1] == magicBytes[1]
                && raw[2] == magicBytes[2]
                && raw[3] == magicBytes[3]
        }
    }

    public var durationMs: Int {
        Int((Double(pcm16LE.count / 2) * 1000.0 / Double(sampleRate)).rounded())
    }

    public func encode() -> Data {
        var frame = Data(capacity: Self.headerByteCount + pcm16LE.count)
        frame.append(contentsOf: Self.magicBytes)
        frame.append(Self.version)
        frame.append(Self.pcm16FrameType)
        frame.append(Self.targetLangCode(for: targetLang))
        frame.append(0) // flags
        appendUInt32LE(&frame, UInt32(sampleRate))
        appendUInt32LE(&frame, UInt32(turnId))
        appendUInt32LE(&frame, UInt32(pcm16LE.count))
        frame.append(pcm16LE)
        return frame
    }

    public static func decode(_ data: Data) throws -> LiveBinaryTtsFrame {
        let bytes = [UInt8](data)
        let actualCount = bytes.count
        guard actualCount >= headerByteCount else {
            throw LiveBinaryTtsFrameCodecError.truncatedFrame(
                expected: headerByteCount,
                actual: actualCount
            )
        }
        guard actualCount <= maxFrameBytes else {
            throw LiveBinaryTtsFrameCodecError.oversizedPayload(
                actualCount - headerByteCount,
                max: maxPayloadBytes
            )
        }
        guard bytes[0] == magicBytes[0],
              bytes[1] == magicBytes[1],
              bytes[2] == magicBytes[2],
              bytes[3] == magicBytes[3] else {
            throw LiveBinaryTtsFrameCodecError.invalidMagic
        }
        guard bytes[4] == version else {
            throw LiveBinaryTtsFrameCodecError.unsupportedVersion(bytes[4])
        }
        guard bytes[5] == pcm16FrameType else {
            throw LiveBinaryTtsFrameCodecError.unsupportedFrameType(bytes[5])
        }
        let rawLangCode = bytes[6]
        let targetLang: LanguageCode?
        switch rawLangCode {
        case 0: targetLang = nil
        case 1: targetLang = .en
        case 2: targetLang = .th
        case 3: targetLang = .et
        default:
            throw LiveBinaryTtsFrameCodecError.invalidTargetLangCode(rawLangCode)
        }
        let flags = bytes[7]
        guard flags == 0 else {
            throw LiveBinaryTtsFrameCodecError.unsupportedFlags(flags)
        }
        let rawSampleRate = readUInt32LE(bytes, 8)
        guard supportedSampleRates.contains(Int(rawSampleRate)) else {
            throw LiveBinaryTtsFrameCodecError.unsupportedSampleRate(rawSampleRate)
        }
        let rawTurnId = readUInt32LE(bytes, 12)
        let rawPayloadLength = readUInt32LE(bytes, 16)
        guard rawPayloadLength > 0 else {
            throw LiveBinaryTtsFrameCodecError.invalidPayloadLength(rawPayloadLength)
        }
        guard rawPayloadLength <= UInt32(maxPayloadBytes) else {
            throw LiveBinaryTtsFrameCodecError.oversizedPayload(
                Int(rawPayloadLength),
                max: maxPayloadBytes
            )
        }
        let payloadLength = Int(rawPayloadLength)
        guard payloadLength % 2 == 0 else {
            throw LiveBinaryTtsFrameCodecError.oddPayloadLength(payloadLength)
        }
        let remaining = actualCount - headerByteCount
        guard payloadLength == remaining else {
            throw LiveBinaryTtsFrameCodecError.payloadLengthMismatch(
                expected: payloadLength,
                actual: remaining
            )
        }
        let payload = Data(bytes[headerByteCount..<actualCount])
        return try LiveBinaryTtsFrame(
            sampleRate: Int(rawSampleRate),
            turnId: Int(rawTurnId),
            targetLang: targetLang,
            pcm16LE: payload
        )
    }

    /// Parses additive `binaryTts` from a raw `ready` frame JSON without changing the frozen
    /// `ServerLiveFrame.ready` arity. Missing, false, non-ready, or malformed payloads
    /// conservatively fall back to JSON v1 audio frames.
    public static func readyNegotiatesBinaryTts(from data: Data) -> Bool {
        guard let payload = try? JSONDecoder().decode(
            ReadyBinaryTtsNegotiationPayload.self,
            from: data
        ) else {
            return false
        }
        return payload.type == "ready" && payload.binaryTts == true
    }

    private static func targetLangCode(for lang: LanguageCode?) -> UInt8 {
        switch lang {
        case .none: return 0
        case .some(.en): return 1
        case .some(.th): return 2
        case .some(.et): return 3
        }
    }

}

fileprivate func firstNonEmpty(_ candidates: String?...) -> String? {
    for candidate in candidates {
        if let trimmed = candidate?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty {
            return trimmed
        }
    }
    return nil
}

fileprivate func appendUInt32LE(_ data: inout Data, _ value: UInt32) {
    var littleEndian = value.littleEndian
    withUnsafeBytes(of: &littleEndian) { data.append(contentsOf: $0) }
}

fileprivate func readUInt32LE(_ bytes: [UInt8], _ offset: Int) -> UInt32 {
    UInt32(bytes[offset])
        | (UInt32(bytes[offset + 1]) << 8)
        | (UInt32(bytes[offset + 2]) << 16)
        | (UInt32(bytes[offset + 3]) << 24)
}

private struct ReadyBinaryTtsNegotiationPayload: Decodable {
    let type: String?
    let binaryTts: Bool?
}

private struct ReadyBinaryAudioNegotiationPayload: Decodable {
    struct Capability: Decodable {
        let negotiated: Bool?
    }

    let type: String?
    let binaryAudio: Bool?
    let binaryAudioCapability: Capability?
}

// MARK: - Walkie REST & WebSocket DTOs

public struct WalkieRoomResponseDTO: Codable, Sendable, Equatable {
    public let room: WalkieRoom
    public let slot: WalkieMemberSlot
    public let members: [String: WalkieRoomMember]
    public let messages: [WalkieMessage]
    public let memberToken: String?
    public let deviceId: String?

    public init(
        room: WalkieRoom,
        slot: WalkieMemberSlot,
        members: [String: WalkieRoomMember] = [:],
        messages: [WalkieMessage] = [],
        memberToken: String? = nil,
        deviceId: String? = nil
    ) {
        self.room = room
        self.slot = slot
        self.members = members
        self.messages = messages
        self.memberToken = memberToken
        self.deviceId = deviceId
    }

    private enum CodingKeys: String, CodingKey {
        case room, slot, members, messages, memberToken, deviceId
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        room = try c.decode(WalkieRoom.self, forKey: .room)
        let rawSlot = try c.decodeIfPresent(String.self, forKey: .slot)
        slot = rawSlot.flatMap(WalkieMemberSlot.init(rawValue:)) ?? .partner
        members = try c.decodeIfPresent([String: WalkieRoomMember].self, forKey: .members) ?? [:]
        messages = try c.decodeIfPresent([WalkieMessage].self, forKey: .messages) ?? []
        memberToken = try c.decodeIfPresent(String.self, forKey: .memberToken)
        deviceId = try c.decodeIfPresent(String.self, forKey: .deviceId)
    }
}

public enum WalkieServerEvent: Sendable, Equatable {
    case snapshot(room: WalkieRoom, slot: WalkieMemberSlot, members: [String: WalkieRoomMember], messages: [WalkieMessage])
    case roomUpdated(WalkieRoom)
    case memberUpdated(WalkieRoomMember)
    case messageCreated(message: WalkieMessage, room: WalkieRoom?)
    case messageUpdated(WalkieMessage)
    case messagesCleared
    case pong
    case error(String)
    case unknown(String)

    private struct WalkieEventEnvelope: Decodable {
        let type: String
    }

    public static func decode(from data: Data) throws -> WalkieServerEvent {
        let envelope = try JSONDecoder().decode(WalkieEventEnvelope.self, from: data)
        guard let object = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw DecodingError.dataCorrupted(
                DecodingError.Context(codingPath: [], debugDescription: "Walkie event must be a JSON object")
            )
        }

        func field<T: Decodable>(_ type: T.Type, _ key: String) -> T? {
            guard let raw = object[key], !(raw is NSNull) else { return nil }
            guard let fieldData = try? JSONSerialization.data(
                withJSONObject: raw,
                options: [.fragmentsAllowed]
            ) else {
                return nil
            }
            return try? JSONDecoder().decode(type, from: fieldData)
        }

        switch envelope.type {
        case "snapshot":
            guard let room = field(WalkieRoom.self, "room"),
                  let rawSlot = object["slot"] as? String,
                  let slot = WalkieMemberSlot(rawValue: rawSlot) else {
                return .unknown("snapshot")
            }
            let members: [String: WalkieRoomMember] = field([String: WalkieRoomMember].self, "members") ?? [:]
            let messages: [WalkieMessage] = field([WalkieMessage].self, "messages") ?? []
            return .snapshot(room: room, slot: slot, members: members, messages: messages)

        case "roomUpdated":
            guard let room: WalkieRoom = field(WalkieRoom.self, "room") else {
                return .unknown("roomUpdated")
            }
            return .roomUpdated(room)

        case "memberUpdated":
            guard let member: WalkieRoomMember = field(WalkieRoomMember.self, "member") else {
                return .unknown("memberUpdated")
            }
            return .memberUpdated(member)

        case "messageCreated":
            guard let message: WalkieMessage = field(WalkieMessage.self, "message") else {
                return .unknown("messageCreated")
            }
            return .messageCreated(
                message: message,
                room: field(WalkieRoom.self, "room")
            )

        case "messageUpdated":
            guard let message: WalkieMessage = field(WalkieMessage.self, "message") else {
                return .unknown("messageUpdated")
            }
            return .messageUpdated(message)

        case "messagesCleared":
            // Payload/unknown keys are never decoded for control events, so malformed
            // unrelated fields cannot reject a valid cleared/pong frame.
            return .messagesCleared

        case "pong":
            return .pong

        case "error":
            let error: String? = field(String.self, "error")
            let message: String? = field(String.self, "message")
            return .error(firstNonEmpty(error, message) ?? "Walkie connection error.")

        default:
            return .unknown(envelope.type)
        }
    }
}
