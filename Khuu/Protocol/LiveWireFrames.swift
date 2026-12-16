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

    public init(
        text: String,
        sourceLang: LanguageCode?,
        targetLang: LanguageCode?,
        partnerLanguage: PartnerLanguage,
        tone: ToneRegister,
        speakerGender: SpeakerGender,
        contextHistory: [ContextMessage] = [],
        speakerMemory: SpeakerMemory? = nil,
        proMode: Bool = false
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
    }
}

public struct TranslateResponseDTO: Codable, Sendable, Equatable {
    public let translation: String
    public let phonetic: String
    public let alternatives: [String]
    public let detectedSourceLang: LanguageCode?
    public let targetLang: LanguageCode?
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
}

public struct TTSRequestDTO: Codable, Sendable {
    public let text: String
    public let targetLang: LanguageCode
    public let tone: ToneRegister
    public let voiceGender: SpeakerGender
    public let slow: Bool
}

public struct TTSResponseDTO: Codable, Sendable, Equatable {
    public let audioBase64: String
    public let mimeType: String?
}

public struct PhoneticEnrichRequestDTO: Codable, Sendable {
    public let thaiText: String
    public let partnerLanguage: PartnerLanguage
}

public struct PhoneticEnrichResponseDTO: Codable, Sendable, Equatable {
    public let phonetic: String
}

public struct HealthResponseDTO: Codable, Sendable, Equatable {
    public let ok: Bool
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
        devConfig: ServerDevConfig?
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
        pausePacing: LivePausePacing?
    )
    case ambientUpdate(ambientNoisy: Bool?, aecActive: Bool?)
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

    public func encodeJSON() throws -> String {
        let encoder = JSONEncoder()
        let data: Data
        switch self {
        case .ping:
            data = try encoder.encode(TypeOnlyFrame(type: "ping"))
        case .sessionInit(let enName, let thName, let mem, let ctx, let scene, let glossary, let pacing, let dev):
            data = try encoder.encode(
                SessionInitPayload(
                    enSpeakerName: enName,
                    thSpeakerName: thName,
                    speakerMemory: mem,
                    recentContext: ctx,
                    scenePreset: scene,
                    sessionGlossary: glossary,
                    pausePacing: pacing,
                    devConfig: (dev?.isEmpty == false) ? dev : nil
                )
            )
        case .audio(let b64):
            data = try encoder.encode(AudioPayload(audio: b64))
        case .activityStart:
            data = try encoder.encode(TypeOnlyFrame(type: "activityStart"))
        case .activityEnd:
            data = try encoder.encode(TypeOnlyFrame(type: "activityEnd"))
        case .audioStreamEnd:
            data = try encoder.encode(TypeOnlyFrame(type: "audioStreamEnd"))
        case .toneUpdate(let tone):
            data = try encoder.encode(ToneUpdatePayload(tone: tone))
        case .genderUpdate(let enG, let thG):
            data = try encoder.encode(GenderUpdatePayload(enSpeakerGender: enG, thSpeakerGender: thG))
        case .voiceOutputUpdate(let muted):
            data = try encoder.encode(VoiceOutputUpdatePayload(muted: muted))
        case .contextSeed(let turns):
            data = try encoder.encode(ContextSeedPayload(turns: turns))
        case .memoryUpdate(let mem, let glossary, let scene, let pacing):
            data = try encoder.encode(
                MemoryUpdatePayload(
                    speakerMemory: mem,
                    sessionGlossary: glossary,
                    scenePreset: scene,
                    pausePacing: pacing
                )
            )
        case .ambientUpdate(let noisy, let aec):
            data = try encoder.encode(AmbientUpdatePayload(ambientNoisy: noisy, aecActive: aec))
        case .gatheringSpeakerUpdate(let spkId, let name, let gender):
            data = try encoder.encode(
                GatheringSpeakerUpdatePayload(speakerId: spkId, customName: name, gender: gender)
            )
        case .devConfigUpdate(let cfg):
            data = try encoder.encode(DevConfigUpdatePayload(devConfig: cfg))
        case .cancelPlayback(let turnId):
            data = try encoder.encode(CancelPlaybackPayload(turnId: turnId))
        case .playbackState(let state, let turnId, let rem, let tail, let startsIn):
            data = try encoder.encode(
                PlaybackStatePayload(
                    state: state,
                    turnId: turnId,
                    remainingMs: rem,
                    hardwareTailMs: tail,
                    startsInMs: startsIn
                )
            )
        }
        return String(decoding: data, as: UTF8.self)
    }

    private struct TypeOnlyFrame: Encodable { let type: String }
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
    }
    private struct AmbientUpdatePayload: Encodable {
        let type = "ambientUpdate"
        let ambientNoisy: Bool?
        let aecActive: Bool?
    }
    private struct GatheringSpeakerUpdatePayload: Encodable {
        let type = "gatheringSpeakerUpdate"
        let speakerId: String
        let customName: String?
        let gender: SpeakerGender?
    }
    private struct DevConfigUpdatePayload: Encodable {
        let type = "devConfigUpdate"
        let devConfig: ServerDevConfig?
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
}

// MARK: - /ws/live-translate Server -> Client Frames

public enum ServerLiveFrame: Sendable, Equatable {
    case ready(
        model: String,
        liveModel: LiveModelId?,
        liveTts: LiveTtsBackend?,
        sttRegion: String?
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
        speakerVoiceStatus: GatheringSpeakerVoiceStatus?
    )
    case outputTranscript(
        text: String,
        turnId: Int,
        sourceLang: LanguageCode?,
        targetLang: LanguageCode?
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
        telemetry: LiveTurnTelemetry?
    )
    case bargeIn(turnId: Int?, sourceLang: LanguageCode?, text: String?)
    case health(LiveHealthEvent)
    case devTelemetry(LiveTurnTelemetry)
    case devConfigAck(pendingRestartKeys: [String])
    case gatheringSpeaker(GatheringSpeakerProfile)
    case error(message: String, fatal: Bool)
    case pong
    case unknown(String)

    public static func decode(from data: Data) throws -> ServerLiveFrame {
        let raw = try JSONDecoder().decode(RawServerFrame.self, from: data)
        let parsedSourceLang = raw.sourceLang.flatMap { LanguageCode(rawValue: $0) }
        let parsedTargetLang = raw.targetLang.flatMap { LanguageCode(rawValue: $0) }
        let parsedLiveModel = raw.liveModel.flatMap { LiveModelId(rawValue: $0) }
        let parsedLiveTts = raw.liveTts.flatMap { LiveTtsBackend(rawValue: $0) }
        let parsedVoiceStatus = raw.speakerVoiceStatus.flatMap { GatheringSpeakerVoiceStatus(rawValue: $0) }
        let parsedHealthCode = raw.code.flatMap { LiveHealthEventCode(rawValue: $0) }
        switch raw.type {
        case "ready":
            return .ready(
                model: raw.model ?? "",
                liveModel: parsedLiveModel,
                liveTts: parsedLiveTts,
                sttRegion: raw.sttRegion
            )
        case "inputTranscript":
            return .inputTranscript(
                text: raw.text ?? "",
                turnId: raw.turnId ?? 0,
                sourceLang: parsedSourceLang,
                targetLang: parsedTargetLang,
                provisional: raw.provisional ?? false,
                avgConfidence: raw.avgConfidence,
                uncertainSpans: raw.uncertainSpans,
                speakingRateWpm: raw.speakingRateWpm,
                echoFiltered: raw.echoFiltered ?? false,
                speakerId: raw.speakerId,
                speakerLabel: raw.speakerLabel,
                speakerColorIndex: raw.speakerColorIndex,
                speakerVoiceStatus: parsedVoiceStatus
            )
        case "outputTranscript":
            return .outputTranscript(
                text: raw.text ?? "",
                turnId: raw.turnId ?? 0,
                sourceLang: parsedSourceLang,
                targetLang: parsedTargetLang
            )
        case "audio":
            return .audio(base64Pcm24k: raw.audio ?? "", turnId: raw.turnId ?? 0, targetLang: parsedTargetLang)
        case "turnProgress":
            return .turnProgress(turnId: raw.turnId ?? 0)
        case "turnComplete":
            return .turnComplete(
                empty: raw.empty ?? false,
                turnId: raw.turnId ?? 0,
                sourceLang: parsedSourceLang,
                targetLang: parsedTargetLang,
                echoFiltered: raw.echoFiltered ?? false,
                avgConfidence: raw.avgConfidence,
                uncertainSpans: raw.uncertainSpans,
                speakingRateWpm: raw.speakingRateWpm,
                speakerId: raw.speakerId,
                speakerLabel: raw.speakerLabel,
                speakerColorIndex: raw.speakerColorIndex,
                speakerVoiceStatus: parsedVoiceStatus,
                telemetry: raw.telemetry
            )
        case "bargeIn":
            return .bargeIn(turnId: raw.turnId, sourceLang: parsedSourceLang, text: raw.text)
        case "health":
            if let code = parsedHealthCode {
                return .health(
                    LiveHealthEvent(
                        code: code,
                        severity: raw.severity ?? "info",
                        message: raw.message,
                        detail: raw.detail,
                        atMs: Date().timeIntervalSince1970 * 1000
                    )
                )
            }
            return .unknown("health")
        case "devTelemetry":
            return .devTelemetry(raw.telemetry ?? LiveTurnTelemetry())
        case "devConfigAck":
            return .devConfigAck(pendingRestartKeys: raw.pendingRestartKeys ?? [])
        case "gatheringSpeaker":
            if let speaker = raw.speaker {
                return .gatheringSpeaker(speaker)
            }
            return .unknown("gatheringSpeaker")
        case "error":
            return .error(
                message: raw.error ?? "Live voice connection interrupted.",
                fatal: raw.fatal ?? false
            )
        case "pong":
            return .pong
        default:
            return .unknown(raw.type)
        }
    }

    private struct RawServerFrame: Decodable {
        let type: String
        let model: String?
        let liveModel: String?
        let liveTts: String?
        let sttRegion: String?
        let text: String?
        let audio: String?
        let turnId: Int?
        let empty: Bool?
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
        let telemetry: LiveTurnTelemetry?
        let code: String?
        let severity: String?
        let message: String?
        let detail: String?
        let pendingRestartKeys: [String]?
        let speaker: GatheringSpeakerProfile?
        let error: String?
        let fatal: Bool?
    }
}

// MARK: - Walkie REST & WebSocket DTOs

public struct WalkieRoomResponseDTO: Codable, Sendable, Equatable {
    public let room: WalkieRoom
    public let slot: WalkieMemberSlot
    public let members: [String: WalkieRoomMember]
    public let messages: [WalkieMessage]
    public let memberToken: String?
    public let deviceId: String?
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

    public static func decode(from data: Data) throws -> WalkieServerEvent {
        let raw = try JSONDecoder().decode(RawWalkieEvent.self, from: data)
        switch raw.type {
        case "snapshot":
            if let room = raw.room, let slot = raw.slot {
                return .snapshot(
                    room: room,
                    slot: slot,
                    members: raw.members ?? [:],
                    messages: raw.messages ?? []
                )
            }
            return .unknown("snapshot")
        case "roomUpdated":
            if let room = raw.room { return .roomUpdated(room) }
            return .unknown("roomUpdated")
        case "memberUpdated":
            if let member = raw.member { return .memberUpdated(member) }
            return .unknown("memberUpdated")
        case "messageCreated":
            if let message = raw.message {
                return .messageCreated(message: message, room: raw.room)
            }
            return .unknown("messageCreated")
        case "messageUpdated":
            if let message = raw.message { return .messageUpdated(message) }
            return .unknown("messageUpdated")
        case "messagesCleared":
            return .messagesCleared
        case "pong":
            return .pong
        case "error":
            return .error(raw.error ?? "Walkie connection error.")
        default:
            return .unknown(raw.type)
        }
    }

    private struct RawWalkieEvent: Decodable {
        let type: String
        let room: WalkieRoom?
        let slot: WalkieMemberSlot?
        let members: [String: WalkieRoomMember]?
        let member: WalkieRoomMember?
        let messages: [WalkieMessage]?
        let message: WalkieMessage?
        let error: String?
    }
}
