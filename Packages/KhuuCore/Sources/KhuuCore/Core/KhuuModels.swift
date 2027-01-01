import Foundation

public enum PartnerLanguage: String, CaseIterable, Codable, Sendable, Identifiable {
    case en
    case et

    public var id: String { rawValue }

    public var shortLabel: String {
        switch self {
        case .en: return "EN"
        case .et: return "ET"
        }
    }

    public var fullLabel: String {
        switch self {
        case .en: return "English"
        case .et: return "Estonian"
        }
    }
}

public enum LanguageCode: String, CaseIterable, Codable, Sendable, Identifiable {
    case en
    case et
    case th

    public var id: String { rawValue }

    public var shortLabel: String {
        switch self {
        case .en: return "EN"
        case .et: return "ET"
        case .th: return "ไทย"
        }
    }

    public var fullLabel: String {
        switch self {
        case .en: return "English"
        case .et: return "Estonian"
        case .th: return "ภาษาไทย"
        }
    }

    public var isThai: Bool { self == .th }
}

public enum ToneRegister: String, CaseIterable, Codable, Sendable, Identifiable {
    case couple
    case casual
    case polite

    public var id: String { rawValue }

    public var next: ToneRegister {
        switch self {
        case .couple: return .casual
        case .casual: return .polite
        case .polite: return .couple
        }
    }

    public func label(for lang: LanguageCode) -> String {
        switch (self, lang) {
        case (.couple, .th): return "แฟน"
        case (.casual, .th): return "กันเอง"
        case (.polite, .th): return "สุภาพ"
        case (.couple, .et): return "Paar"
        case (.casual, .et): return "Vaba"
        case (.polite, .et): return "Viisakas"
        case (.couple, .en): return "Couple"
        case (.casual, .en): return "Casual"
        case (.polite, .en): return "Polite"
        }
    }
}

public enum SpeakerGender: String, CaseIterable, Codable, Sendable, Identifiable {
    case male
    case female
    case neutral

    public var id: String { rawValue }

    public func shortLabel(for lang: LanguageCode) -> String {
        switch (self, lang) {
        case (.male, .th): return "ชาย · ครับ"
        case (.female, .th): return "หญิง · ค่ะ"
        case (.neutral, .th): return "ไม่ระบุ"
        case (.male, .et): return "Mees · ครับ"
        case (.female, .et): return "Naine · ค่ะ"
        case (.neutral, .et): return "Neutraalne"
        case (.male, .en): return "Male · ครับ"
        case (.female, .en): return "Female · ค่ะ"
        case (.neutral, .en): return "Neutral"
        }
    }

    public var symbol: String {
        switch self {
        case .male: return "♂"
        case .female: return "♀"
        case .neutral: return "○"
        }
    }
}

public enum LiveModelProvider: String, Codable, Sendable {
    case soniox
    case gemini
    case anthropic
    case openrouter
    case apple
}

public enum LivePipelineKind: String, Codable, Sendable {
    case sonioxDirect = "soniox-direct"
    case sonioxGeminiPolish = "soniox-gemini-polish"
    case geminiLiveNative = "gemini-live-native"
    case geminiLiveNativeFull = "gemini-live-native-full"
    case geminiLiveTranslate = "gemini-live-translate"
    case geminiLiveDuplex = "gemini-live-duplex"
    case llmTts = "llm-tts"
    case appleOffline = "apple-offline"
}

public enum LiveModelId: String, CaseIterable, Codable, Sendable, Identifiable {
    case sonioxStsV6 = "soniox_sts_v6"
    case sonioxGeminiPolish = "soniox_gemini_polish"
    case geminiLiveTranslate = "gemini_live_translate"
    case appleOffline = "apple_offline"
    case sonioxDirect = "soniox-direct"
    case geminiLive1 = "gemini-live-1"
    case geminiLive1Full = "gemini-live-1-full"
    case geminiLiveDuplex1 = "gemini-live-duplex-1"
    /// Legacy persisted id accepted for migration only.
    case gemini4Live = "gemini-4-live"
    case gemini4Helium = "gemini-4-helium"
    case gemini4Neon = "gemini-4-neon"
    case claudeHaiku55 = "claude-haiku-5-5"
    case gpt6LunaFast = "gpt-6-luna-fast"

    public var id: String { rawValue }

    public var shortLabel: String {
        switch self {
        case .sonioxStsV6: return "STS v6"
        case .sonioxGeminiPolish: return "Polish"
        case .geminiLiveTranslate: return "Live Translate"
        case .appleOffline: return "Offline"
        case .sonioxDirect: return "Direct"
        case .geminiLive1: return "Live 1"
        case .geminiLive1Full: return "Live 1 Full"
        case .geminiLiveDuplex1: return "Duplex 1"
        case .gemini4Live: return "Live"
        case .gemini4Helium: return "Helium"
        case .gemini4Neon: return "Neon"
        case .claudeHaiku55: return "Haiku 5.5"
        case .gpt6LunaFast: return "Luna Fast"
        }
    }

    public var fullLabel: String {
        switch self {
        case .sonioxStsV6: return "Soniox STS v6"
        case .sonioxGeminiPolish: return "Soniox + Gemini Register Polish"
        case .geminiLiveTranslate: return "Gemini Live Translate"
        case .appleOffline: return "Apple On-Device Offline"
        case .sonioxDirect: return "Soniox Direct"
        case .geminiLive1: return "Gemini Live 1"
        case .geminiLive1Full: return "Gemini Live 1 Full"
        case .geminiLiveDuplex1: return "Gemini Live Duplex 1 (Beta)"
        case .gemini4Live: return "Gemini 4 Live"
        case .gemini4Helium: return "Gemini 4 Helium"
        case .gemini4Neon: return "Gemini 4 Neon"
        case .claudeHaiku55: return "Claude Haiku 5.5"
        case .gpt6LunaFast: return "GPT 6 Luna Fast"
        }
    }

    public var supportsGathering: Bool {
        switch self {
        case .sonioxStsV6, .sonioxGeminiPolish, .gemini4Helium, .gemini4Neon, .claudeHaiku55, .gpt6LunaFast: return true
        case .geminiLiveTranslate, .appleOffline, .sonioxDirect, .geminiLive1, .geminiLive1Full, .geminiLiveDuplex1, .gemini4Live: return false
        }
    }

    public var supportsTtsSelection: Bool {
        switch self {
        case .geminiLiveTranslate, .appleOffline, .geminiLive1, .geminiLive1Full, .geminiLiveDuplex1, .gemini4Live: return false
        default: return true
        }
    }

    public var supportsSttSelection: Bool {
        switch self {
        case .gemini4Helium, .gemini4Neon, .claudeHaiku55, .gpt6LunaFast, .geminiLive1, .gemini4Live: return true
        default: return false
        }
    }

    /// Whether the translator honors tone register, polite particles, scene/glossary
    /// hints, and speaker memory. Matches backend `supportsToneAndMemory`: Fast
    /// (`soniox_sts_v6`) and Direct (`soniox-direct`) skip polish and memory.
    public var supportsToneAndMemory: Bool {
        switch self {
        case .sonioxStsV6, .sonioxDirect: return false
        default: return true
        }
    }

    public var supportsSimultaneousSpeech: Bool {
        switch self {
        case .sonioxStsV6, .sonioxGeminiPolish, .sonioxDirect: return true
        default: return false
        }
    }

    public var isExperimental: Bool {
        self == .geminiLiveDuplex1
    }

    /// UI display grouping matching the server capability provider labels.
    public var providerForDisplay: LiveModelProvider {
        switch self {
        case .sonioxStsV6, .sonioxGeminiPolish, .sonioxDirect: return .soniox
        case .claudeHaiku55: return .anthropic
        case .gpt6LunaFast: return .openrouter
        case .appleOffline: return .apple
        case .geminiLiveTranslate, .geminiLive1, .geminiLive1Full, .geminiLiveDuplex1, .gemini4Live, .gemini4Helium, .gemini4Neon: return .gemini
        }
    }
}

fileprivate extension LiveModelId {
    /// Migrates the legacy persisted `.gemini4Live` id to its canonical replacement.
    var canonicalized: LiveModelId {
        self == .gemini4Live ? .geminiLive1 : self
    }
}

public enum LiveTtsBackend: String, CaseIterable, Codable, Sendable, Identifiable {
    case gemini38Tts = "gemini-3.8-tts"
    case sonioxTtsRtV2 = "soniox-tts-rt-v2"

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .gemini38Tts: return "Gemini 3.8"
        case .sonioxTtsRtV2: return "Soniox"
        }
    }
}

public enum LiveSttBackend: String, CaseIterable, Codable, Sendable, Identifiable {
    case sonioxSttRtV6 = "soniox-stt-rt-v6"
    case geminiTranscribeLive1 = "gemini-transcribe-live-1"

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .sonioxSttRtV6: return "Soniox STT"
        case .geminiTranscribeLive1: return "Gemini Transcribe Live 1"
        }
    }

    public var shortLabel: String {
        switch self {
        case .sonioxSttRtV6: return "Soniox"
        case .geminiTranscribeLive1: return "Gemini STT"
        }
    }

    public var supportsDiarization: Bool {
        self == .sonioxSttRtV6
    }
}

public enum LivePresetId: String, CaseIterable, Codable, Sendable, Identifiable {
    case pro
    case fast
    case haiku
    case regular

    public var id: String { rawValue }

    /// Pro is the #1 recommended default preset: register polish + deterministic guardrails.
    public static var recommended: LivePresetId { .pro }

    public var isRecommended: Bool { self == .pro }

    public var label: String {
        switch self {
        case .fast: return "Fast"
        case .haiku: return "Haiku 5.5"
        case .regular: return "Regular"
        case .pro: return "Pro"
        }
    }

    public var subtitle: String {
        switch self {
        case .fast: return "Lowest latency — skips register polish, polite particles, tone & speaker memory"
        case .haiku: return "Ultra-fast AI"
        case .regular: return "Dedicated expressive interpreter"
        case .pro: return "Recommended default — register polish + guardrails"
        }
    }

    public var liveModel: LiveModelId {
        switch self {
        case .fast: return .sonioxStsV6
        case .haiku: return .claudeHaiku55
        case .regular: return .geminiLiveTranslate
        case .pro: return .sonioxGeminiPolish
        }
    }

    public var liveTts: LiveTtsBackend? {
        switch self {
        case .fast: return .sonioxTtsRtV2
        case .haiku: return .gemini38Tts
        case .regular: return nil
        case .pro: return .sonioxTtsRtV2
        }
    }
}

public enum LiveDirection: String, Codable, Sendable {
    case auto
    case enToTh = "en-to-th"
    case thToEn = "th-to-en"
    case etToTh = "et-to-th"
    case thToEt = "th-to-et"
}

public enum ThaiPoliteParticle: String, CaseIterable, Codable, Sendable, Identifiable {
    case khrap
    case kha
    case none

    public var id: String { rawValue }

    public var thaiParticle: String {
        switch self {
        case .khrap: return "ครับ"
        case .kha: return "ค่ะ"
        case .none: return ""
        }
    }
}

public enum ThaiSpeechRegister: String, CaseIterable, Codable, Sendable, Identifiable {
    case polite
    case casual
    case formal

    public var id: String { rawValue }
}

public enum RelationshipPreset: String, CaseIterable, Codable, Sendable, Identifiable {
    case partner
    case friend
    case elder
    case service

    public var id: String { rawValue }

    /// Default Thai speech register for the preset (partner/friend casual, elder/service polite).
    public var defaultThaiRegister: ThaiSpeechRegister {
        switch self {
        case .partner, .friend: return .casual
        case .elder, .service: return .polite
        }
    }

    /// Default polite particle for a known speaker gender; `nil` leaves the current particle untouched.
    public func defaultPoliteParticle(for gender: SpeakerGender) -> ThaiPoliteParticle? {
        switch gender {
        case .male: return .khrap
        case .female: return .kha
        case .neutral: return nil
        }
    }
}

public struct PartnerProfile: Codable, Sendable, Equatable {
    public var politeParticle: ThaiPoliteParticle
    public var register: ThaiSpeechRegister
    public var customGlossary: [String: String]
    /// Optional social relationship preset; `nil` preserves legacy behavior and is omitted on the wire.
    public var relationshipPreset: RelationshipPreset?

    public init(
        politeParticle: ThaiPoliteParticle = .none,
        register: ThaiSpeechRegister = .casual,
        customGlossary: [String: String] = [:],
        relationshipPreset: RelationshipPreset? = nil
    ) {
        self.politeParticle = politeParticle
        self.register = register
        self.customGlossary = customGlossary
        self.relationshipPreset = relationshipPreset
    }

    private enum CodingKeys: String, CodingKey {
        case politeParticle, register, customGlossary, relationshipPreset
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        politeParticle = try c.decodeIfPresent(ThaiPoliteParticle.self, forKey: .politeParticle) ?? .none
        register = try c.decodeIfPresent(ThaiSpeechRegister.self, forKey: .register) ?? .casual
        customGlossary = try c.decodeIfPresent([String: String].self, forKey: .customGlossary) ?? [:]
        relationshipPreset = (try? c.decode(String.self, forKey: .relationshipPreset))
            .flatMap(RelationshipPreset.init(rawValue:))
    }
}

public enum LiveScenePreset: String, CaseIterable, Codable, Sendable, Identifiable {
    case everyday
    case dining
    case travel
    case medical
    case work

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .everyday: return "Everyday"
        case .dining: return "Dining"
        case .travel: return "Travel"
        case .medical: return "Medical"
        case .work: return "Work"
        }
    }
}

public enum LivePausePacing: String, CaseIterable, Codable, Sendable, Identifiable {
    case fast
    case normal
    case relaxed

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .fast: return "Fast"
        case .normal: return "Normal"
        case .relaxed: return "Relaxed"
        }
    }
}

public enum GatheringSpeakerVoiceStatus: String, Codable, Sendable {
    case preset
    case cloning
    case cloned
    case failed
}

public struct GatheringSpeakerProfile: Codable, Sendable, Equatable, Identifiable {
    public var id: String { speakerId }
    public let speakerId: String
    public var label: String
    public var customName: String?
    public var gender: SpeakerGender
    public var estimatedPitchHz: Double?
    public var geminiVoiceName: String
    public var sonioxVoiceName: String
    public var clonedVoiceId: String?
    public var voiceStatus: GatheringSpeakerVoiceStatus
    public var colorIndex: Int
    public var speechDurationMs: Double

    public init(
        speakerId: String,
        label: String,
        customName: String? = nil,
        gender: SpeakerGender = .neutral,
        estimatedPitchHz: Double? = nil,
        geminiVoiceName: String = "",
        sonioxVoiceName: String = "",
        clonedVoiceId: String? = nil,
        voiceStatus: GatheringSpeakerVoiceStatus = .preset,
        colorIndex: Int = 0,
        speechDurationMs: Double = 0
    ) {
        self.speakerId = speakerId
        self.label = label
        self.customName = customName
        self.gender = gender
        self.estimatedPitchHz = estimatedPitchHz
        self.geminiVoiceName = geminiVoiceName
        self.sonioxVoiceName = sonioxVoiceName
        self.clonedVoiceId = clonedVoiceId
        self.voiceStatus = voiceStatus
        self.colorIndex = colorIndex
        self.speechDurationMs = speechDurationMs
    }

    private enum CodingKeys: String, CodingKey {
        case speakerId, label, customName, gender, estimatedPitchHz
        case geminiVoiceName, sonioxVoiceName, clonedVoiceId, voiceStatus
        case colorIndex, speechDurationMs
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let id = try c.decode(String.self, forKey: .speakerId)
        speakerId = id
        label = try c.decodeIfPresent(String.self, forKey: .label) ?? id
        customName = try c.decodeIfPresent(String.self, forKey: .customName)
        let rawGender = try c.decodeIfPresent(String.self, forKey: .gender)
        gender = rawGender.flatMap(SpeakerGender.init(rawValue:)) ?? .neutral
        estimatedPitchHz = try c.decodeIfPresent(Double.self, forKey: .estimatedPitchHz)
        geminiVoiceName = try c.decodeIfPresent(String.self, forKey: .geminiVoiceName) ?? ""
        sonioxVoiceName = try c.decodeIfPresent(String.self, forKey: .sonioxVoiceName) ?? ""
        clonedVoiceId = try c.decodeIfPresent(String.self, forKey: .clonedVoiceId)
        let rawStatus = try c.decodeIfPresent(String.self, forKey: .voiceStatus)
        voiceStatus = rawStatus.flatMap(GatheringSpeakerVoiceStatus.init(rawValue:)) ?? .preset
        colorIndex = try c.decodeIfPresent(Int.self, forKey: .colorIndex) ?? 0
        speechDurationMs = try c.decodeIfPresent(Double.self, forKey: .speechDurationMs) ?? 0
    }

    public var displayName: String {
        if let customName, !customName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return customName
        }
        return label
    }
}

public struct UncertainSpan: Codable, Sendable, Equatable {
    public let start: Int
    public let end: Int
    public let text: String
    public let confidence: Double
    public let isEntityOrNumber: Bool?

    public init(
        start: Int,
        end: Int,
        text: String,
        confidence: Double,
        isEntityOrNumber: Bool? = nil
    ) {
        self.start = start
        self.end = end
        self.text = text
        self.confidence = confidence
        self.isEntityOrNumber = isEntityOrNumber
    }

    private enum CodingKeys: String, CodingKey {
        case start, end, text, confidence, isEntityOrNumber
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        start = (try? c.decode(Int.self, forKey: .start)) ?? 0
        end = (try? c.decode(Int.self, forKey: .end)) ?? 0
        text = (try? c.decode(String.self, forKey: .text)) ?? ""
        let rawConfidence = (try? c.decode(Double.self, forKey: .confidence)) ?? 0
        confidence = rawConfidence.isFinite ? rawConfidence : 0
        isEntityOrNumber = try? c.decode(Bool.self, forKey: .isEntityOrNumber)
    }
}

public enum LiveHealthEventCode: String, Codable, Sendable {
    case aecOff = "aec_off"
    case echoLeak = "echo_leak"
    case narrowbandBt = "narrowband_bt"
    case micClipping = "mic_clipping"
    case micLow = "mic_low"
    case speakingFast = "speaking_fast"
    case asrStall = "asr_stall"
    case rtfShedding = "rtf_shedding"
    case queueBusy = "queue_busy"
    case modelFallback = "model_fallback"
    case ttsFallback = "tts_fallback"
    case entityMismatch = "entity_mismatch"
    case guardrailReject = "guardrail_reject"
}

public struct LiveHealthEvent: Codable, Sendable, Equatable {
    public let code: LiveHealthEventCode
    public let severity: String
    public let message: String?
    public let detail: String?
    public var atMs: Double?

    public init(
        code: LiveHealthEventCode,
        severity: String,
        message: String? = nil,
        detail: String? = nil,
        atMs: Double? = nil
    ) {
        self.code = code
        self.severity = severity
        self.message = message
        self.detail = detail
        self.atMs = atMs
    }
}

public struct LiveTurnTelemetry: Codable, Sendable, Equatable {
    public var turnId: Int?
    public var sttBackend: String?
    public var sttRegion: String?
    public var sttLagMs: Double?
    /// Optional additive STT processing/finalization lag fields from advanced server
    /// telemetry; both remain nil for frozen v1 fixtures.
    public var sttProcLagMs: Double?
    public var sttFinalLagMs: Double?
    public var turnDurationMs: Double?
    public var rawAvgConfidence: Double?
    public var calibratedConfidence: Double?
    public var mtModel: String?
    public var mtUsedFallback: Bool?
    public var mtTtftMs: Double?
    public var mtDurationMs: Double?
    public var ttsFirstAudioMs: Double?
    public var e2eMs: Double?
    public var rtf: Double?
    public var rollingMedianRtf: Double?
    public var shedLoad: Bool?
    public var queueDepth: Int?
    public var dropReason: String?
    public var guardrailRejectCount: Int?
    public var firstAudioLatencyMs: Double?
    public var engine: String?
    public var engineSubMode: String?
    public var simultaneousActive: Bool?
    public var timestamp: Double?

    public init(
        turnId: Int? = nil,
        sttBackend: String? = nil,
        sttRegion: String? = nil,
        sttLagMs: Double? = nil,
        sttProcLagMs: Double? = nil,
        sttFinalLagMs: Double? = nil,
        turnDurationMs: Double? = nil,
        rawAvgConfidence: Double? = nil,
        calibratedConfidence: Double? = nil,
        mtModel: String? = nil,
        mtUsedFallback: Bool? = nil,
        mtTtftMs: Double? = nil,
        mtDurationMs: Double? = nil,
        ttsFirstAudioMs: Double? = nil,
        e2eMs: Double? = nil,
        rtf: Double? = nil,
        rollingMedianRtf: Double? = nil,
        shedLoad: Bool? = nil,
        queueDepth: Int? = nil,
        dropReason: String? = nil,
        guardrailRejectCount: Int? = nil,
        firstAudioLatencyMs: Double? = nil,
        engine: String? = nil,
        engineSubMode: String? = nil,
        simultaneousActive: Bool? = nil,
        timestamp: Double? = nil
    ) {
        self.turnId = turnId
        self.sttBackend = sttBackend
        self.sttRegion = sttRegion
        self.sttLagMs = sttLagMs
        self.sttProcLagMs = sttProcLagMs
        self.sttFinalLagMs = sttFinalLagMs
        self.turnDurationMs = turnDurationMs
        self.rawAvgConfidence = rawAvgConfidence
        self.calibratedConfidence = calibratedConfidence
        self.mtModel = mtModel
        self.mtUsedFallback = mtUsedFallback
        self.mtTtftMs = mtTtftMs
        self.mtDurationMs = mtDurationMs
        self.ttsFirstAudioMs = ttsFirstAudioMs
        self.e2eMs = e2eMs
        self.rtf = rtf
        self.rollingMedianRtf = rollingMedianRtf
        self.shedLoad = shedLoad
        self.queueDepth = queueDepth
        self.dropReason = dropReason
        self.guardrailRejectCount = guardrailRejectCount
        self.firstAudioLatencyMs = firstAudioLatencyMs
        self.engine = engine
        self.engineSubMode = engineSubMode
        self.simultaneousActive = simultaneousActive
        self.timestamp = timestamp
    }

    private enum CodingKeys: String, CodingKey {
        case turnId, sttBackend, sttRegion, sttLagMs, sttProcLagMs, sttFinalLagMs, turnDurationMs
        case rawAvgConfidence, calibratedConfidence, mtModel, mtUsedFallback
        case mtTtftMs, mtDurationMs, ttsFirstAudioMs, e2eMs, rtf, rollingMedianRtf
        case shedLoad, queueDepth, dropReason, guardrailRejectCount
        case firstAudioLatencyMs, engine, engineSubMode, simultaneousActive, timestamp
    }

    private static func lossy<T: Decodable>(
        _ container: KeyedDecodingContainer<CodingKeys>,
        _ key: CodingKeys
    ) -> T? {
        try? container.decode(T.self, forKey: key)
    }

    /// Per-field tolerant decoding: one malformed telemetry value becomes `nil`
    /// instead of rejecting the whole `turnComplete` frame.
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        turnId = Self.lossy(c, .turnId)
        sttBackend = Self.lossy(c, .sttBackend)
        sttRegion = Self.lossy(c, .sttRegion)
        sttLagMs = Self.lossy(c, .sttLagMs)
        sttProcLagMs = Self.lossy(c, .sttProcLagMs)
        sttFinalLagMs = Self.lossy(c, .sttFinalLagMs)
        turnDurationMs = Self.lossy(c, .turnDurationMs)
        rawAvgConfidence = Self.lossy(c, .rawAvgConfidence)
        calibratedConfidence = Self.lossy(c, .calibratedConfidence)
        mtModel = Self.lossy(c, .mtModel)
        mtUsedFallback = Self.lossy(c, .mtUsedFallback)
        mtTtftMs = Self.lossy(c, .mtTtftMs)
        mtDurationMs = Self.lossy(c, .mtDurationMs)
        ttsFirstAudioMs = Self.lossy(c, .ttsFirstAudioMs)
        e2eMs = Self.lossy(c, .e2eMs)
        rtf = Self.lossy(c, .rtf)
        rollingMedianRtf = Self.lossy(c, .rollingMedianRtf)
        shedLoad = Self.lossy(c, .shedLoad)
        queueDepth = Self.lossy(c, .queueDepth)
        dropReason = Self.lossy(c, .dropReason)
        guardrailRejectCount = Self.lossy(c, .guardrailRejectCount)
        firstAudioLatencyMs = Self.lossy(c, .firstAudioLatencyMs)
        engine = Self.lossy(c, .engine)
        engineSubMode = Self.lossy(c, .engineSubMode)
        simultaneousActive = Self.lossy(c, .simultaneousActive)
        timestamp = Self.lossy(c, .timestamp)
    }
}

public enum LiveStreamState: String, Codable, Sendable {
    case idle
    case connecting
    case reconnecting
    case listening
    case speaking
    case translating
    case muted
}

public struct LiveDiagnosticsState: Sendable, Equatable {
    public var aecActive: Bool = true
    public var sampleRateHz: Int = 16_000
    public var isBluetoothRoute: Bool = false
    public var narrowbandDetected: Bool = false
    public var clippingRatio: Double = 0
    public var micLowWarning: Bool = false
    public var speakingRateWpm: Double?
    public var playbackUnderrunCount: Int = 0
    public var rtfShedding: Bool = false
    public var lastHealthEvent: LiveHealthEvent?
    public var sessionModel: String?
    public var sttBackend: String?
    public var sttRegion: String?
    public var isFullDuplex: Bool = false
    public var wsRttMs: Double?
    public var frameRms: Double = 0
    public var noiseFloor: Double = 0.005
    public var gateOpen: Bool = false
    public var shieldReason: String?
    public var reconnectAttempts: Int = 0
    public var latestTurnTelemetry: LiveTurnTelemetry?
    public var pendingServerRestartKeys: [String] = []
    public var speechConfidence: Double = 0
    public var rejectedNoiseConfidence: Double = 0
    public var isAmbientNoisy: Bool = false
    public var dualRouteSplitActive: Bool = false
    public var guardrailRejectCount: Int = 0
    public var echoGateSuppressedMs: Double = 0
    public var agentTextActive: Bool = false
    public var firstAudioLatencyMs: Double?
    public var captionFlickerRate: Double = 0
    public var wsReconnectCount: Int = 0
    public var activeEngine: String?
    public var engineSubMode: String?
    public var simultaneousActive: Bool = false
    public var isStreamStalled: Bool = false
    public var lastGuardrailReason: String?

    public init() {}
}

public struct ContextMessage: Codable, Sendable, Equatable {
    public let speaker: LanguageCode
    public let originalText: String
    public let translatedText: String
    public let speakerLabel: String?

    public init(
        speaker: LanguageCode,
        originalText: String,
        translatedText: String,
        speakerLabel: String? = nil
    ) {
        self.speaker = speaker
        self.originalText = originalText
        self.translatedText = translatedText
        self.speakerLabel = speakerLabel
    }
}

public struct LearnedCorrection: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let heard: String
    public let meant: String
    public let lang: LanguageCode

    public init(id: String = UUID().uuidString, heard: String, meant: String, lang: LanguageCode) {
        self.id = id
        self.heard = heard
        self.meant = meant
        self.lang = lang
    }
}

public struct SpeakerMemory: Codable, Sendable, Equatable {
    public var vocabulary: [String]
    public var corrections: [LearnedCorrection]

    public init(vocabulary: [String] = [], corrections: [LearnedCorrection] = []) {
        self.vocabulary = vocabulary
        self.corrections = corrections
    }
}

public struct ConversationTurn: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let speaker: LanguageCode
    public let sourceLang: LanguageCode
    public let targetLang: LanguageCode
    public var originalText: String
    public var translatedText: String
    public var phonetic: String
    public var alternatives: [String]
    public let tone: ToneRegister
    public let timestamp: Double
    public var uncertainSpans: [UncertainSpan]?
    public var avgConfidence: Double?
    public var speakerId: String?
    public var speakerLabel: String?
    public var speakerColorIndex: Int?
    public var speakerVoiceStatus: GatheringSpeakerVoiceStatus?
    public var isGatheringTurn: Bool?
    public var turnSeq: Int?
    public var segmentId: String?
    public var backTranslation: String?

    public init(
        id: String = UUID().uuidString,
        speaker: LanguageCode,
        sourceLang: LanguageCode,
        targetLang: LanguageCode,
        originalText: String,
        translatedText: String,
        phonetic: String = "",
        alternatives: [String] = [],
        tone: ToneRegister = .couple,
        timestamp: Double = Date().timeIntervalSince1970 * 1000,
        uncertainSpans: [UncertainSpan]? = nil,
        avgConfidence: Double? = nil,
        speakerId: String? = nil,
        speakerLabel: String? = nil,
        speakerColorIndex: Int? = nil,
        speakerVoiceStatus: GatheringSpeakerVoiceStatus? = nil,
        isGatheringTurn: Bool? = nil,
        turnSeq: Int? = nil,
        segmentId: String? = nil,
        backTranslation: String? = nil
    ) {
        self.id = id
        self.speaker = speaker
        self.sourceLang = sourceLang
        self.targetLang = targetLang
        self.originalText = originalText
        self.translatedText = translatedText
        self.phonetic = phonetic
        self.alternatives = alternatives
        self.tone = tone
        self.timestamp = timestamp
        self.uncertainSpans = uncertainSpans
        self.avgConfidence = avgConfidence
        self.speakerId = speakerId
        self.speakerLabel = speakerLabel
        self.speakerColorIndex = speakerColorIndex
        self.speakerVoiceStatus = speakerVoiceStatus
        self.isGatheringTurn = isGatheringTurn
        self.turnSeq = turnSeq
        self.segmentId = segmentId
        self.backTranslation = backTranslation
    }

    private enum CodingKeys: String, CodingKey {
        case id, speaker, sourceLang, targetLang, originalText, translatedText
        case phonetic, alternatives, tone, timestamp, uncertainSpans, avgConfidence
        case speakerId, speakerLabel, speakerColorIndex, speakerVoiceStatus
        case isGatheringTurn, turnSeq, segmentId, backTranslation
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = (try? c.decode(String.self, forKey: .id)).flatMap { $0.isEmpty ? nil : $0 } ?? UUID().uuidString
        let rawSource = (try? c.decode(String.self, forKey: .sourceLang)).flatMap(LanguageCode.init(rawValue:)) ?? .en
        sourceLang = rawSource
        let defaultTarget: LanguageCode = rawSource == .th ? .en : .th
        targetLang = (try? c.decode(String.self, forKey: .targetLang)).flatMap(LanguageCode.init(rawValue:)) ?? defaultTarget
        speaker = (try? c.decode(String.self, forKey: .speaker)).flatMap(LanguageCode.init(rawValue:)) ?? rawSource
        originalText = (try? c.decode(String.self, forKey: .originalText)) ?? ""
        translatedText = (try? c.decode(String.self, forKey: .translatedText)) ?? ""
        phonetic = (try? c.decode(String.self, forKey: .phonetic)) ?? ""
        alternatives = (try? c.decode([String].self, forKey: .alternatives)) ?? []
        tone = (try? c.decode(String.self, forKey: .tone)).flatMap(ToneRegister.init(rawValue:)) ?? .couple
        let rawTimestamp = (try? c.decode(Double.self, forKey: .timestamp)) ?? (Date().timeIntervalSince1970 * 1000)
        timestamp = rawTimestamp.isFinite ? rawTimestamp : (Date().timeIntervalSince1970 * 1000)
        uncertainSpans = try? c.decode([UncertainSpan].self, forKey: .uncertainSpans)
        let rawConfidence = try? c.decode(Double.self, forKey: .avgConfidence)
        avgConfidence = rawConfidence.flatMap { $0.isFinite ? $0 : nil }
        speakerId = try? c.decode(String.self, forKey: .speakerId)
        speakerLabel = try? c.decode(String.self, forKey: .speakerLabel)
        speakerColorIndex = try? c.decode(Int.self, forKey: .speakerColorIndex)
        speakerVoiceStatus = (try? c.decode(String.self, forKey: .speakerVoiceStatus))
            .flatMap(GatheringSpeakerVoiceStatus.init(rawValue:))
        isGatheringTurn = try? c.decode(Bool.self, forKey: .isGatheringTurn)
        turnSeq = try? c.decode(Int.self, forKey: .turnSeq)
        segmentId = try? c.decode(String.self, forKey: .segmentId)
        backTranslation = try? c.decode(String.self, forKey: .backTranslation)
    }
}

public enum AppearancePref: String, CaseIterable, Codable, Sendable, Identifiable {
    case system
    case light
    case dark

    public var id: String { rawValue }
}

public enum DualRouteOutputPolicy: String, CaseIterable, Codable, Sendable, Identifiable {
    case splitByLanguage
    case earbudsOnly
    case both

    public var id: String { rawValue }

    public var displayName: String {
        switch self {
        case .splitByLanguage: return "Split (Partner → Earbuds, You → Speaker)"
        case .earbudsOnly: return "Earbuds Only (Private Whisper)"
        case .both: return "Both Outputs"
        }
    }
}

public enum DualRouteEarbudWearer: String, CaseIterable, Codable, Sendable, Identifiable {
    case partner // Non-Thai speaker wears AirPods (or the left pod in Shared AirPods mode)
    case thai    // Thai speaker wears AirPods (or the left pod in Shared AirPods mode)

    public var id: String { rawValue }
}

public struct UserSettings: Codable, Sendable, Equatable {
    public var partnerLanguage: PartnerLanguage = .en
    public var enSpeakerName: String = "You"
    public var thSpeakerName: String = "Partner"
    public var enSpeakerGender: SpeakerGender = .male
    public var thSpeakerGender: SpeakerGender = .female
    public var defaultTone: ToneRegister = .couple
    public var autoPlayAudio: Bool = true
    public var showPhonetics: Bool = true
    public var appearance: AppearancePref = .system
    public var liveModel: LiveModelId = .sonioxGeminiPolish
    public var liveTts: LiveTtsBackend = .sonioxTtsRtV2
    public var liveStt: LiveSttBackend = .sonioxSttRtV6
    public var scenePreset: LiveScenePreset = .everyday
    public var sessionGlossary: String = ""
    public var pausePacing: LivePausePacing = .normal
    public var simultaneousSpeech: Bool = false
    public var gatheringMode: Bool = false
    public var voiceAutoMatch: Bool = true
    public var voiceCloningEnabled: Bool = false
    /// Legacy compatibility alias. Maps to voiceCloningEnabled for call sites
    /// that still read or write the old gathering "Auto-match voices" toggle.
    public var gatheringAutoClone: Bool {
        get { voiceCloningEnabled }
        set { voiceCloningEnabled = newValue }
    }
    public var dualRouteOutputPolicy: DualRouteOutputPolicy = .splitByLanguage
    public var dualRouteWearer: DualRouteEarbudWearer = .partner
    public var hapticsEnabled: Bool = true
    public var offlineFallbackEnabled: Bool = true
    public var autoCarAudioProfile: Bool = true
    public var carPlayLiveActivityEnabled: Bool = true
    public var keepScreenAwake: Bool = false
    public var partnerProfile: PartnerProfile = PartnerProfile()
    public var savedEnVoiceId: String? = nil
    public var savedThVoiceId: String? = nil
    public var useSavedEnVoice: Bool = true
    public var useSavedThVoice: Bool = true

    public init() {}

    private enum CodingKeys: String, CodingKey {
        case partnerLanguage
        case enSpeakerName
        case thSpeakerName
        case enSpeakerGender
        case thSpeakerGender
        case defaultTone
        case autoPlayAudio
        case showPhonetics
        case appearance
        case darkMode
        case liveModel
        case liveTts
        case liveStt
        case scenePreset
        case sessionGlossary
        case pausePacing
        case simultaneousSpeech
        case gatheringMode
        case gatheringAutoClone
        case voiceAutoMatch
        case voiceCloningEnabled
        case dualRouteOutputPolicy
        case dualRouteWearer
        case hapticsEnabled
        case offlineFallbackEnabled
        case autoCarAudioProfile
        case carPlayLiveActivityEnabled
        case keepScreenAwake
        case partnerProfile
        case savedEnVoiceId
        case savedThVoiceId
        case useSavedEnVoice
        case useSavedThVoice
    }

    private static func decodeLossy<T: Decodable>(
        _ type: T.Type,
        forKey key: CodingKeys,
        from container: KeyedDecodingContainer<CodingKeys>
    ) -> T? {
        try? container.decode(T.self, forKey: key)
    }

    private static func decodeOptionalLossy<T: Decodable>(
        _ type: T.Type,
        forKey key: CodingKeys,
        from container: KeyedDecodingContainer<CodingKeys>
    ) -> T? {
        try? container.decodeIfPresent(T.self, forKey: key)
    }

    private static func decodeEnum<T: RawRepresentable>(
        _ type: T.Type,
        forKey key: CodingKeys,
        from container: KeyedDecodingContainer<CodingKeys>,
        default defaultValue: T
    ) -> T where T.RawValue == String {
        decodeLossy(String.self, forKey: key, from: container)
            .flatMap(T.init(rawValue:)) ?? defaultValue
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        partnerLanguage = Self.decodeEnum(
            PartnerLanguage.self,
            forKey: .partnerLanguage,
            from: c,
            default: .en
        )
        enSpeakerName = Self.decodeLossy(String.self, forKey: .enSpeakerName, from: c) ?? "You"
        thSpeakerName = Self.decodeLossy(String.self, forKey: .thSpeakerName, from: c) ?? "Partner"
        enSpeakerGender = Self.decodeEnum(
            SpeakerGender.self,
            forKey: .enSpeakerGender,
            from: c,
            default: .male
        )
        thSpeakerGender = Self.decodeEnum(
            SpeakerGender.self,
            forKey: .thSpeakerGender,
            from: c,
            default: .female
        )
        defaultTone = Self.decodeEnum(
            ToneRegister.self,
            forKey: .defaultTone,
            from: c,
            default: .couple
        )
        autoPlayAudio = Self.decodeLossy(Bool.self, forKey: .autoPlayAudio, from: c) ?? true
        showPhonetics = Self.decodeLossy(Bool.self, forKey: .showPhonetics, from: c) ?? true
        if let rawAppearance = Self.decodeLossy(String.self, forKey: .appearance, from: c),
           let app = AppearancePref(rawValue: rawAppearance) {
            appearance = app
        } else if let legacyDark = Self.decodeLossy(Bool.self, forKey: .darkMode, from: c) {
            appearance = legacyDark ? .dark : .system
        } else {
            appearance = .system
        }
        let decodedModel = Self.decodeEnum(
            LiveModelId.self,
            forKey: .liveModel,
            from: c,
            default: .sonioxGeminiPolish
        )
        liveModel = decodedModel.canonicalized
        liveTts = Self.decodeEnum(
            LiveTtsBackend.self,
            forKey: .liveTts,
            from: c,
            default: .sonioxTtsRtV2
        )
        liveStt = Self.decodeEnum(
            LiveSttBackend.self,
            forKey: .liveStt,
            from: c,
            default: .sonioxSttRtV6
        )
        scenePreset = Self.decodeEnum(
            LiveScenePreset.self,
            forKey: .scenePreset,
            from: c,
            default: .everyday
        )
        sessionGlossary = Self.decodeLossy(String.self, forKey: .sessionGlossary, from: c) ?? ""
        pausePacing = Self.decodeEnum(
            LivePausePacing.self,
            forKey: .pausePacing,
            from: c,
            default: .normal
        )
        simultaneousSpeech = Self.decodeLossy(Bool.self, forKey: .simultaneousSpeech, from: c) ?? false
        gatheringMode = Self.decodeLossy(Bool.self, forKey: .gatheringMode, from: c) ?? false
        // Migration: prefer the new voiceAutoMatch key; otherwise inherit the
        // legacy gatheringAutoClone value (the old "Auto-match voices" toggle);
        // otherwise default ON.
        if let voiceAutoMatchValue = Self.decodeLossy(Bool.self, forKey: .voiceAutoMatch, from: c) {
            voiceAutoMatch = voiceAutoMatchValue
        } else if let legacyAutoClone = Self.decodeLossy(Bool.self, forKey: .gatheringAutoClone, from: c) {
            voiceAutoMatch = legacyAutoClone
        } else {
            voiceAutoMatch = true
        }
        // Voice cloning is opt-in: never inherit legacy gatheringAutoClone.
        voiceCloningEnabled = Self.decodeLossy(Bool.self, forKey: .voiceCloningEnabled, from: c) ?? false
        dualRouteOutputPolicy = Self.decodeEnum(
            DualRouteOutputPolicy.self,
            forKey: .dualRouteOutputPolicy,
            from: c,
            default: .splitByLanguage
        )
        dualRouteWearer = Self.decodeEnum(
            DualRouteEarbudWearer.self,
            forKey: .dualRouteWearer,
            from: c,
            default: .partner
        )
        hapticsEnabled = Self.decodeLossy(Bool.self, forKey: .hapticsEnabled, from: c) ?? true
        offlineFallbackEnabled = Self.decodeLossy(Bool.self, forKey: .offlineFallbackEnabled, from: c) ?? true
        autoCarAudioProfile = Self.decodeLossy(Bool.self, forKey: .autoCarAudioProfile, from: c) ?? true
        carPlayLiveActivityEnabled = Self.decodeLossy(
            Bool.self,
            forKey: .carPlayLiveActivityEnabled,
            from: c
        ) ?? true
        keepScreenAwake = Self.decodeLossy(Bool.self, forKey: .keepScreenAwake, from: c) ?? false
        partnerProfile = Self.decodeLossy(PartnerProfile.self, forKey: .partnerProfile, from: c)
            ?? PartnerProfile()
        savedEnVoiceId = Self.decodeOptionalLossy(String.self, forKey: .savedEnVoiceId, from: c)
        savedThVoiceId = Self.decodeOptionalLossy(String.self, forKey: .savedThVoiceId, from: c)
        useSavedEnVoice = Self.decodeLossy(Bool.self, forKey: .useSavedEnVoice, from: c) ?? true
        useSavedThVoice = Self.decodeLossy(Bool.self, forKey: .useSavedThVoice, from: c) ?? true
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(partnerLanguage, forKey: .partnerLanguage)
        try c.encode(enSpeakerName, forKey: .enSpeakerName)
        try c.encode(thSpeakerName, forKey: .thSpeakerName)
        try c.encode(enSpeakerGender, forKey: .enSpeakerGender)
        try c.encode(thSpeakerGender, forKey: .thSpeakerGender)
        try c.encode(defaultTone, forKey: .defaultTone)
        try c.encode(autoPlayAudio, forKey: .autoPlayAudio)
        try c.encode(showPhonetics, forKey: .showPhonetics)
        try c.encode(appearance, forKey: .appearance)
        try c.encode(appearance == .dark, forKey: .darkMode)
        try c.encode(liveModel.canonicalized, forKey: .liveModel)
        try c.encode(liveTts, forKey: .liveTts)
        try c.encode(liveStt, forKey: .liveStt)
        try c.encode(scenePreset, forKey: .scenePreset)
        try c.encode(sessionGlossary, forKey: .sessionGlossary)
        try c.encode(pausePacing, forKey: .pausePacing)
        try c.encode(simultaneousSpeech, forKey: .simultaneousSpeech)
        try c.encode(gatheringMode, forKey: .gatheringMode)
        try c.encode(voiceAutoMatch, forKey: .voiceAutoMatch)
        try c.encode(voiceCloningEnabled, forKey: .voiceCloningEnabled)
        // Legacy readers expect gatheringAutoClone; mirror voiceCloningEnabled.
        try c.encode(voiceCloningEnabled, forKey: .gatheringAutoClone)
        try c.encode(dualRouteOutputPolicy, forKey: .dualRouteOutputPolicy)
        try c.encode(dualRouteWearer, forKey: .dualRouteWearer)
        try c.encode(hapticsEnabled, forKey: .hapticsEnabled)
        try c.encode(offlineFallbackEnabled, forKey: .offlineFallbackEnabled)
        try c.encode(autoCarAudioProfile, forKey: .autoCarAudioProfile)
        try c.encode(carPlayLiveActivityEnabled, forKey: .carPlayLiveActivityEnabled)
        try c.encode(keepScreenAwake, forKey: .keepScreenAwake)
        try c.encode(partnerProfile, forKey: .partnerProfile)
        try c.encodeIfPresent(savedEnVoiceId, forKey: .savedEnVoiceId)
        try c.encodeIfPresent(savedThVoiceId, forKey: .savedThVoiceId)
        try c.encode(useSavedEnVoice, forKey: .useSavedEnVoice)
        try c.encode(useSavedThVoice, forKey: .useSavedThVoice)
    }

    /// Resolves the translator model that will actually serve the next session.
    ///
    /// Applies server-capability availability fallback and, when Gathering mode is active
    /// (`gatheringActive` defaults to `gatheringMode`), upgrades unsupported saved models
    /// to the server's Pro model (`defaultProModel ?? .sonioxGeminiPolish`) without
    /// overwriting the user's 2-person preference.
    public func effectiveLiveModel(capabilities: LiveCapabilities? = nil) -> LiveModelId {
        effectiveLiveModel(capabilities: capabilities, gatheringActive: gatheringMode)
    }

    public func effectiveLiveModel(
        capabilities: LiveCapabilities?,
        gatheringActive: Bool
    ) -> LiveModelId {
        let resolved: LiveModelId
        if let caps = capabilities, !caps.models.isEmpty {
            if liveModel == .appleOffline {
                resolved = partnerLanguage == .et ? caps.defaultModel : liveModel
            } else if let current = caps.models.first(where: { $0.id == liveModel }), current.available {
                resolved = liveModel
            } else {
                resolved = caps.defaultModel
            }
        } else {
            resolved = liveModel
        }
        if gatheringActive && !resolved.supportsGathering {
            return capabilities?.defaultProModel ?? .sonioxGeminiPolish
        }
        return resolved
    }

    public func engineSummary() -> String {
        engineSummary(capabilities: nil)
    }

    public func engineSummary(capabilities: LiveCapabilities?) -> String {
        let effectiveModel = effectiveLiveModel(capabilities: capabilities)
        let base: String
        if !effectiveModel.supportsTtsSelection {
            base = effectiveModel.fullLabel
        } else if (effectiveModel == .sonioxDirect || effectiveModel == .sonioxStsV6),
                  liveTts == .sonioxTtsRtV2 {
            base = effectiveModel.fullLabel
        } else {
            base = "\(effectiveModel.shortLabel) · \(liveTts.label)"
        }
        var summary = base
        if effectiveModel.supportsSttSelection && liveStt != .sonioxSttRtV6 {
            summary = "\(summary) · \(liveStt.shortLabel)"
        }
        if simultaneousSpeech && effectiveModel.supportsSimultaneousSpeech && autoPlayAudio {
            summary = "\(summary) · Live Speak"
        }
        return summary
    }
}

public struct ClientDevConfig: Codable, Sendable, Equatable {
    private static let defaultEchoCancellation = true
    private static let defaultVoiceProcessingAGC = false
    private static let defaultVpioAdvancedDucking = false
    private static let defaultTabletopSessionMode = "videoChat"
    private static let supportedTabletopSessionModes: Set<String> = ["videoChat", "voiceChat"]
    private static let defaultNeuralVadEnabled = true
    private static let defaultAmbientSoundAnalysisEnabled = true
    private static let defaultHighPassCutoffHz = 75.0
    private static let defaultWhisperSafeMode = "auto"
    private static let defaultSpeechGateIdleRmsMin = 0.0010
    private static let defaultSpeechGateIdleFloorMult = 1.35
    private static let defaultSpeechGatePlaybackRmsMin = 0.0030
    private static let defaultSpeechGateHangoverMs = 1900.0
    private static let defaultSpeechGatePlaybackHangoverMs = 700.0
    private static let defaultSpeechGatePreRollMs = 400.0
    private static let defaultSpeechGateMinOnsetMs = 40.0
    private static let defaultIdleSilencePauseMs = 8_000.0
    private static let defaultDuplexMode = "auto"
    private static let defaultEchoDecayMinMs = 360.0
    private static let defaultEchoDecayMaxMs = 920.0
    private static let defaultEchoPostPlaybackGateMs = 360.0
    private static let defaultUncertainConfidenceThreshold = 0.75
    private static let defaultOutputBusGain = 0.88
    private static let defaultTtsOnsetRampMs = 20.0
    private static let defaultBargeInFadeOutMs = 25.0
    private static let defaultPlaybackFirstBurstCushionMs = 55.0
    private static let defaultSimultaneousSpeakerDuckGain = 0.62
    private static let minimumSimultaneousSpeakerDuckGain = 0.35
    private static let maximumSimultaneousSpeakerDuckGain = 1.0
    private static let defaultBinaryAudioEnabled = true
    private static let defaultPlaybackHighPassCutoffHz = 160.0
    private static let maximumPlaybackHighPassCutoffHz = 250.0
    private static let defaultPlaybackPeakLimiterEnabled = true
    private static let defaultVpioColdStartOnsetRampMs = 200.0
    private static let maximumVpioColdStartOnsetRampMs = 500.0
    private static let defaultOpenStreamDuringAecPlayback = false
    private static let defaultConversationalHoldMs = 0.0
    private static let maximumConversationalHoldMs = 30_000.0
    private static let defaultComfortFloorGain = 0.0
    private static let minimumComfortFloorGain = 0.0
    private static let maximumComfortFloorGain = 0.5
    private static let defaultSileroVadEnabled = true
    private static let defaultSileroComputeUnits = "cpuOnly"
    private static let supportedSileroComputeUnits: Set<String> = ["cpuOnly", "cpuAndNeuralEngine"]
    private static let defaultCaptureHpfOrder4 = true
    private static let defaultUpwardLevelerEnabled = true
    private static let defaultImpulseClampEnabled = true
    private static let defaultTwoTierBargeInEnabled = true
    private static let defaultKpa2Enabled = true
    private static let defaultBenchmarkRecordingEnabled = false

    public var echoCancellation: Bool = true
    public var voiceProcessingAGC: Bool = false
    public var vpioAdvancedDucking: Bool = false
    public var tabletopSessionMode: String = "videoChat"
    public var neuralVadEnabled: Bool = true
    public var ambientSoundAnalysisEnabled: Bool = true
    public var highPassCutoffHz: Double = 75
    public var whisperSafeMode: String = "auto"
    public var speechGateIdleRmsMin: Double = 0.0010
    public var speechGateIdleFloorMult: Double = 1.35
    public var speechGatePlaybackRmsMin: Double = 0.0030
    public var speechGateHangoverMs: Double = 1900
    public var speechGatePlaybackHangoverMs: Double = 700
    public var speechGatePreRollMs: Double = 400
    public var speechGateMinOnsetMs: Double = 40
    public var idleSilencePauseMs: Double = 8_000
    public var duplexMode: String = "auto"
    public var echoDecayMinMs: Double = 360
    public var echoDecayMaxMs: Double = 920
    public var echoPostPlaybackGateMs: Double = 360
    public var uncertainConfidenceThreshold: Double = 0.75
    public var outputBusGain: Double = 0.88
    public var ttsOnsetRampMs: Double = 20
    public var bargeInFadeOutMs: Double = 25
    public var playbackFirstBurstCushionMs: Double = 55
    public var simultaneousSpeakerDuckGain: Double = 0.62
    public var binaryAudioEnabled: Bool = true
    public var playbackHighPassCutoffHz: Double = 160
    public var playbackPeakLimiterEnabled: Bool = true
    public var vpioColdStartOnsetRampMs: Double = 200
    public var openStreamDuringAecPlayback: Bool = false
    public var conversationalHoldMs: Double = 0
    public var comfortFloorGain: Double = 0.0
    public var sileroVadEnabled: Bool = true
    public var sileroComputeUnits: String = "cpuOnly"
    public var captureHpfOrder4: Bool = true
    public var upwardLevelerEnabled: Bool = true
    public var impulseClampEnabled: Bool = true
    public var twoTierBargeInEnabled: Bool = true
    public var kpa2Enabled: Bool = true
    public var benchmarkRecordingEnabled: Bool = false

    public init() {}

    /// One-tap rollback to the legacy 65 Hz 2nd-order capture DSP and KPA1-only wire format.
    public mutating func applyLegacyTabletopDspRevert() {
        sileroVadEnabled = false
        captureHpfOrder4 = false
        highPassCutoffHz = 65.0
        upwardLevelerEnabled = false
        impulseClampEnabled = false
        twoTierBargeInEnabled = false
        kpa2Enabled = false
    }

    private enum CodingKeys: String, CodingKey {
        case echoCancellation
        case voiceProcessingAGC
        case vpioAdvancedDucking
        case tabletopSessionMode
        case neuralVadEnabled
        case ambientSoundAnalysisEnabled
        case highPassCutoffHz
        case whisperSafeMode
        case speechGateIdleRmsMin
        case speechGateIdleFloorMult
        case speechGatePlaybackRmsMin
        case speechGateHangoverMs
        case speechGatePlaybackHangoverMs
        case speechGatePreRollMs
        case speechGateMinOnsetMs
        case idleSilencePauseMs
        case duplexMode
        case echoDecayMinMs
        case echoDecayMaxMs
        case echoPostPlaybackGateMs
        case uncertainConfidenceThreshold
        case outputBusGain
        case ttsOnsetRampMs
        case bargeInFadeOutMs
        case playbackFirstBurstCushionMs
        case simultaneousSpeakerDuckGain
        case binaryAudioEnabled
        case playbackHighPassCutoffHz
        case playbackPeakLimiterEnabled
        case vpioColdStartOnsetRampMs
        case openStreamDuringAecPlayback
        case conversationalHoldMs
        case comfortFloorGain
        case sileroVadEnabled
        case sileroComputeUnits
        case captureHpfOrder4
        case upwardLevelerEnabled
        case impulseClampEnabled
        case twoTierBargeInEnabled
        case kpa2Enabled
        case benchmarkRecordingEnabled
    }

    private static func decodeValue<T: Decodable>(
        _ type: T.Type,
        forKey key: CodingKeys,
        from container: KeyedDecodingContainer<CodingKeys>,
        default defaultValue: T
    ) throws -> T {
        try container.decodeIfPresent(T.self, forKey: key) ?? defaultValue
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        echoCancellation = try Self.decodeValue(
            Bool.self,
            forKey: .echoCancellation,
            from: c,
            default: Self.defaultEchoCancellation
        )
        voiceProcessingAGC = try Self.decodeValue(
            Bool.self,
            forKey: .voiceProcessingAGC,
            from: c,
            default: Self.defaultVoiceProcessingAGC
        )
        vpioAdvancedDucking = try Self.decodeValue(
            Bool.self,
            forKey: .vpioAdvancedDucking,
            from: c,
            default: Self.defaultVpioAdvancedDucking
        )
        let rawTabletopSessionMode = try Self.decodeValue(
            String.self,
            forKey: .tabletopSessionMode,
            from: c,
            default: Self.defaultTabletopSessionMode
        )
        tabletopSessionMode = Self.supportedTabletopSessionModes.contains(rawTabletopSessionMode)
            ? rawTabletopSessionMode
            : Self.defaultTabletopSessionMode
        neuralVadEnabled = try Self.decodeValue(
            Bool.self,
            forKey: .neuralVadEnabled,
            from: c,
            default: Self.defaultNeuralVadEnabled
        )
        ambientSoundAnalysisEnabled = try Self.decodeValue(
            Bool.self,
            forKey: .ambientSoundAnalysisEnabled,
            from: c,
            default: Self.defaultAmbientSoundAnalysisEnabled
        )
        highPassCutoffHz = try Self.decodeValue(
            Double.self,
            forKey: .highPassCutoffHz,
            from: c,
            default: Self.defaultHighPassCutoffHz
        )
        whisperSafeMode = try Self.decodeValue(
            String.self,
            forKey: .whisperSafeMode,
            from: c,
            default: Self.defaultWhisperSafeMode
        )
        speechGateIdleRmsMin = try Self.decodeValue(
            Double.self,
            forKey: .speechGateIdleRmsMin,
            from: c,
            default: Self.defaultSpeechGateIdleRmsMin
        )
        speechGateIdleFloorMult = try Self.decodeValue(
            Double.self,
            forKey: .speechGateIdleFloorMult,
            from: c,
            default: Self.defaultSpeechGateIdleFloorMult
        )
        speechGatePlaybackRmsMin = try Self.decodeValue(
            Double.self,
            forKey: .speechGatePlaybackRmsMin,
            from: c,
            default: Self.defaultSpeechGatePlaybackRmsMin
        )
        speechGateHangoverMs = try Self.decodeValue(
            Double.self,
            forKey: .speechGateHangoverMs,
            from: c,
            default: Self.defaultSpeechGateHangoverMs
        )
        speechGatePlaybackHangoverMs = try Self.decodeValue(
            Double.self,
            forKey: .speechGatePlaybackHangoverMs,
            from: c,
            default: Self.defaultSpeechGatePlaybackHangoverMs
        )
        speechGatePreRollMs = try Self.decodeValue(
            Double.self,
            forKey: .speechGatePreRollMs,
            from: c,
            default: Self.defaultSpeechGatePreRollMs
        )
        speechGateMinOnsetMs = try Self.decodeValue(
            Double.self,
            forKey: .speechGateMinOnsetMs,
            from: c,
            default: Self.defaultSpeechGateMinOnsetMs
        )
        idleSilencePauseMs = try Self.decodeValue(
            Double.self,
            forKey: .idleSilencePauseMs,
            from: c,
            default: Self.defaultIdleSilencePauseMs
        )
        duplexMode = try Self.decodeValue(
            String.self,
            forKey: .duplexMode,
            from: c,
            default: Self.defaultDuplexMode
        )
        echoDecayMinMs = try Self.decodeValue(
            Double.self,
            forKey: .echoDecayMinMs,
            from: c,
            default: Self.defaultEchoDecayMinMs
        )
        echoDecayMaxMs = try Self.decodeValue(
            Double.self,
            forKey: .echoDecayMaxMs,
            from: c,
            default: Self.defaultEchoDecayMaxMs
        )
        echoPostPlaybackGateMs = try Self.decodeValue(
            Double.self,
            forKey: .echoPostPlaybackGateMs,
            from: c,
            default: Self.defaultEchoPostPlaybackGateMs
        )
        uncertainConfidenceThreshold = try Self.decodeValue(
            Double.self,
            forKey: .uncertainConfidenceThreshold,
            from: c,
            default: Self.defaultUncertainConfidenceThreshold
        )
        outputBusGain = try Self.decodeValue(
            Double.self,
            forKey: .outputBusGain,
            from: c,
            default: Self.defaultOutputBusGain
        )
        ttsOnsetRampMs = try Self.decodeValue(
            Double.self,
            forKey: .ttsOnsetRampMs,
            from: c,
            default: Self.defaultTtsOnsetRampMs
        )
        bargeInFadeOutMs = try Self.decodeValue(
            Double.self,
            forKey: .bargeInFadeOutMs,
            from: c,
            default: Self.defaultBargeInFadeOutMs
        )
        playbackFirstBurstCushionMs = try Self.decodeValue(
            Double.self,
            forKey: .playbackFirstBurstCushionMs,
            from: c,
            default: Self.defaultPlaybackFirstBurstCushionMs
        )
        let rawSimultaneousSpeakerDuckGain = try Self.decodeValue(
            Double.self,
            forKey: .simultaneousSpeakerDuckGain,
            from: c,
            default: Self.defaultSimultaneousSpeakerDuckGain
        )
        simultaneousSpeakerDuckGain = rawSimultaneousSpeakerDuckGain.isFinite
            ? min(
                Self.maximumSimultaneousSpeakerDuckGain,
                max(Self.minimumSimultaneousSpeakerDuckGain, rawSimultaneousSpeakerDuckGain)
            )
            : Self.defaultSimultaneousSpeakerDuckGain
        binaryAudioEnabled = try Self.decodeValue(
            Bool.self,
            forKey: .binaryAudioEnabled,
            from: c,
            default: Self.defaultBinaryAudioEnabled
        )
        let rawPlaybackHighPassCutoffHz = try Self.decodeValue(
            Double.self,
            forKey: .playbackHighPassCutoffHz,
            from: c,
            default: Self.defaultPlaybackHighPassCutoffHz
        )
        playbackHighPassCutoffHz = rawPlaybackHighPassCutoffHz.isFinite
            ? min(
                Self.maximumPlaybackHighPassCutoffHz,
                max(0.0, rawPlaybackHighPassCutoffHz)
            )
            : Self.defaultPlaybackHighPassCutoffHz
        playbackPeakLimiterEnabled = try Self.decodeValue(
            Bool.self,
            forKey: .playbackPeakLimiterEnabled,
            from: c,
            default: Self.defaultPlaybackPeakLimiterEnabled
        )
        let rawVpioColdStartOnsetRampMs = try Self.decodeValue(
            Double.self,
            forKey: .vpioColdStartOnsetRampMs,
            from: c,
            default: Self.defaultVpioColdStartOnsetRampMs
        )
        vpioColdStartOnsetRampMs = rawVpioColdStartOnsetRampMs.isFinite
            ? min(
                Self.maximumVpioColdStartOnsetRampMs,
                max(0.0, rawVpioColdStartOnsetRampMs)
            )
            : Self.defaultVpioColdStartOnsetRampMs
        openStreamDuringAecPlayback = try Self.decodeValue(
            Bool.self,
            forKey: .openStreamDuringAecPlayback,
            from: c,
            default: Self.defaultOpenStreamDuringAecPlayback
        )
        let rawConversationalHoldMs = try Self.decodeValue(
            Double.self,
            forKey: .conversationalHoldMs,
            from: c,
            default: Self.defaultConversationalHoldMs
        )
        conversationalHoldMs = rawConversationalHoldMs.isFinite
            ? min(
                Self.maximumConversationalHoldMs,
                max(0.0, rawConversationalHoldMs)
            )
            : Self.defaultConversationalHoldMs
        let rawComfortFloorGain = try Self.decodeValue(
            Double.self,
            forKey: .comfortFloorGain,
            from: c,
            default: Self.defaultComfortFloorGain
        )
        comfortFloorGain = rawComfortFloorGain.isFinite
            ? min(
                Self.maximumComfortFloorGain,
                max(Self.minimumComfortFloorGain, rawComfortFloorGain)
            )
            : Self.defaultComfortFloorGain
        sileroVadEnabled = try Self.decodeValue(
            Bool.self,
            forKey: .sileroVadEnabled,
            from: c,
            default: Self.defaultSileroVadEnabled
        )
        let rawSileroComputeUnits = try Self.decodeValue(
            String.self,
            forKey: .sileroComputeUnits,
            from: c,
            default: Self.defaultSileroComputeUnits
        )
        sileroComputeUnits = Self.supportedSileroComputeUnits.contains(rawSileroComputeUnits)
            ? rawSileroComputeUnits
            : Self.defaultSileroComputeUnits
        captureHpfOrder4 = try Self.decodeValue(
            Bool.self,
            forKey: .captureHpfOrder4,
            from: c,
            default: Self.defaultCaptureHpfOrder4
        )
        upwardLevelerEnabled = try Self.decodeValue(
            Bool.self,
            forKey: .upwardLevelerEnabled,
            from: c,
            default: Self.defaultUpwardLevelerEnabled
        )
        impulseClampEnabled = try Self.decodeValue(
            Bool.self,
            forKey: .impulseClampEnabled,
            from: c,
            default: Self.defaultImpulseClampEnabled
        )
        twoTierBargeInEnabled = try Self.decodeValue(
            Bool.self,
            forKey: .twoTierBargeInEnabled,
            from: c,
            default: Self.defaultTwoTierBargeInEnabled
        )
        kpa2Enabled = try Self.decodeValue(
            Bool.self,
            forKey: .kpa2Enabled,
            from: c,
            default: Self.defaultKpa2Enabled
        )
        benchmarkRecordingEnabled = try Self.decodeValue(
            Bool.self,
            forKey: .benchmarkRecordingEnabled,
            from: c,
            default: Self.defaultBenchmarkRecordingEnabled
        )
    }
}

public struct ServerDevConfig: Codable, Sendable, Equatable {
    public static let defaultMaxEndpointDelayMs = 1500
    public static let defaultEmitTurnTelemetry = false
    public static let defaultSimultaneousMinStartChars = 22
    public static let defaultAgentTextLookaheadMs = 700
    public static let supportedSonioxRegions: Set<String> = ["auto", "eu", "global"]

    public var maxEndpointDelayMs: Int?
    public var sonioxRegion: String?
    public var geminiThinkingLevel: String?
    public var geminiLiveTranslateModel: String?
    public var echoGuardEnabled: Bool?
    public var bargeInEnabled: Bool?
    public var emitTurnTelemetry: Bool?
    public var simultaneousMinStartChars: Int?
    public var agentTextLookaheadMs: Int?

    public init() {}

    public var isEmpty: Bool {
        self == ServerDevConfig()
    }
}

public struct DevSettingsState: Codable, Sendable, Equatable {
    public var enabled: Bool = false
    public var showHud: Bool = false
    public var client: ClientDevConfig = ClientDevConfig()
    public var server: ServerDevConfig = ServerDevConfig()

    public init() {}
}

// MARK: - Capabilities & Walkie Models

public struct LiveCapabilitiesProviders: Codable, Sendable, Equatable {
    public let soniox: Bool
    public let gemini: Bool
    public let anthropic: Bool
    public let openrouter: Bool
    public let apple: Bool

    public init(
        soniox: Bool = false,
        gemini: Bool = false,
        anthropic: Bool = false,
        openrouter: Bool = false,
        apple: Bool = false
    ) {
        self.soniox = soniox
        self.gemini = gemini
        self.anthropic = anthropic
        self.openrouter = openrouter
        self.apple = apple
    }

    private enum CodingKeys: String, CodingKey {
        case soniox, gemini, anthropic, openrouter, apple
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        soniox = try c.decodeIfPresent(Bool.self, forKey: .soniox) ?? false
        gemini = try c.decodeIfPresent(Bool.self, forKey: .gemini) ?? false
        anthropic = try c.decodeIfPresent(Bool.self, forKey: .anthropic) ?? false
        openrouter = try c.decodeIfPresent(Bool.self, forKey: .openrouter) ?? false
        apple = try c.decodeIfPresent(Bool.self, forKey: .apple) ?? false
    }
}

public struct LiveCapabilitiesModel: Codable, Sendable, Equatable, Identifiable {
    public let id: LiveModelId
    public let provider: LiveModelProvider
    public let pipeline: LivePipelineKind
    public let available: Bool
    public let supportsGathering: Bool
    public let supportsTtsSelection: Bool
    public let supportsSttSelection: Bool
    public let experimental: Bool

    public init(
        id: LiveModelId,
        provider: LiveModelProvider,
        pipeline: LivePipelineKind,
        available: Bool,
        supportsGathering: Bool,
        supportsTtsSelection: Bool,
        supportsSttSelection: Bool = false,
        experimental: Bool = false
    ) {
        self.id = id
        self.provider = provider
        self.pipeline = pipeline
        self.available = available
        self.supportsGathering = supportsGathering
        self.supportsTtsSelection = supportsTtsSelection
        self.supportsSttSelection = supportsSttSelection
        self.experimental = experimental
    }
}

public struct LiveCapabilitiesSttBackend: Codable, Sendable, Equatable, Identifiable {
    public let id: LiveSttBackend
    public let provider: String
    public let available: Bool
    public let supportsDiarization: Bool?
    public let supportsConfidence: Bool?

    public init(
        id: LiveSttBackend,
        provider: String,
        available: Bool,
        supportsDiarization: Bool? = nil,
        supportsConfidence: Bool? = nil
    ) {
        self.id = id
        self.provider = provider
        self.available = available
        self.supportsDiarization = supportsDiarization
        self.supportsConfidence = supportsConfidence
    }
}

public struct LiveCapabilitiesTtsBackend: Codable, Sendable, Equatable, Identifiable {
    public let id: LiveTtsBackend
    public let provider: String
    public let available: Bool

    public init(id: LiveTtsBackend, provider: String, available: Bool) {
        self.id = id
        self.provider = provider
        self.available = available
    }
}

public struct LiveCapabilitiesProModel: Codable, Sendable, Equatable, Identifiable {
    public let id: LiveModelId
    public let provider: String
    public let available: Bool

    public init(id: LiveModelId, provider: String, available: Bool) {
        self.id = id
        self.provider = provider
        self.available = available
    }
}

public struct LiveCapabilities: Codable, Sendable, Equatable {
    public let providers: LiveCapabilitiesProviders
    public let defaultModel: LiveModelId
    public let models: [LiveCapabilitiesModel]
    public let defaultTts: LiveTtsBackend
    public let ttsBackends: [LiveCapabilitiesTtsBackend]
    public let defaultProModel: LiveModelId?
    public let proModels: [LiveCapabilitiesProModel]?
    public let devConfigEnabled: Bool?
    public let defaultStt: LiveSttBackend
    public let sttBackends: [LiveCapabilitiesSttBackend]

    public init(
        providers: LiveCapabilitiesProviders,
        defaultModel: LiveModelId,
        models: [LiveCapabilitiesModel],
        defaultTts: LiveTtsBackend,
        ttsBackends: [LiveCapabilitiesTtsBackend],
        defaultProModel: LiveModelId? = nil,
        proModels: [LiveCapabilitiesProModel]? = nil,
        devConfigEnabled: Bool? = nil,
        defaultStt: LiveSttBackend = .sonioxSttRtV6,
        sttBackends: [LiveCapabilitiesSttBackend] = []
    ) {
        self.providers = providers
        self.defaultModel = defaultModel
        self.models = models
        self.defaultTts = defaultTts
        self.ttsBackends = ttsBackends
        self.defaultProModel = defaultProModel
        self.proModels = proModels
        self.devConfigEnabled = devConfigEnabled
        self.defaultStt = defaultStt
        self.sttBackends = sttBackends
    }

    private enum CodingKeys: String, CodingKey {
        case providers, defaultModel, models, defaultTts, ttsBackends
        case defaultProModel, proModels, devConfigEnabled
        case defaultStt, sttBackends
    }

    private struct RawModel: Decodable {
        let id: String
        let provider: String?
        let pipeline: String?
        let available: Bool?
        let supportsGathering: Bool?
        let supportsTtsSelection: Bool?
        let supportsSttSelection: Bool?
        let experimental: Bool?
    }

    private struct RawSttBackend: Decodable {
        let id: String
        let provider: String?
        let available: Bool?
        let supportsDiarization: Bool?
        let supportsConfidence: Bool?
    }

    private struct RawTtsBackend: Decodable {
        let id: String
        let provider: String?
        let available: Bool?
    }

    private struct RawProModel: Decodable {
        let id: String
        let provider: String?
        let available: Bool?
    }

    private static func parseModels(_ rawModels: [RawModel]) -> [LiveCapabilitiesModel] {
        var parsedModels: [LiveCapabilitiesModel] = []
        for raw in rawModels {
            guard let rawModelId = LiveModelId(rawValue: raw.id) else { continue }
            let modelId = rawModelId.canonicalized
            let provider: LiveModelProvider
            if let rawProv = raw.provider, let p = LiveModelProvider(rawValue: rawProv) {
                provider = p
            } else {
                provider = modelId.providerForDisplay
            }
            let pipeline: LivePipelineKind
            if let rawPipe = raw.pipeline, let p = LivePipelineKind(rawValue: rawPipe) {
                pipeline = p
            } else {
                switch modelId {
                case .sonioxStsV6, .sonioxDirect: pipeline = .sonioxDirect
                case .sonioxGeminiPolish: pipeline = .sonioxGeminiPolish
                case .geminiLiveTranslate: pipeline = .geminiLiveTranslate
                case .appleOffline: pipeline = .appleOffline
                case .geminiLive1, .gemini4Live: pipeline = .geminiLiveNative
                case .geminiLive1Full: pipeline = .geminiLiveNativeFull
                case .geminiLiveDuplex1: pipeline = .geminiLiveDuplex
                case .gemini4Helium, .gemini4Neon, .claudeHaiku55, .gpt6LunaFast: pipeline = .llmTts
                }
            }
            parsedModels.append(
                LiveCapabilitiesModel(
                    id: modelId,
                    provider: provider,
                    pipeline: pipeline,
                    available: raw.available ?? false,
                    supportsGathering: raw.supportsGathering ?? modelId.supportsGathering,
                    supportsTtsSelection: raw.supportsTtsSelection ?? modelId.supportsTtsSelection,
                    supportsSttSelection: raw.supportsSttSelection ?? modelId.supportsSttSelection,
                    experimental: raw.experimental ?? modelId.isExperimental
                )
            )
        }
        return parsedModels
    }

    private static func resolveDefaultModel(
        rawDefaultModel: String?,
        parsedModels: [LiveCapabilitiesModel]
    ) -> LiveModelId {
        let canonicalDefaultModel = rawDefaultModel
            .flatMap(LiveModelId.init(rawValue:))?
            .canonicalized
        return canonicalDefaultModel
            ?? parsedModels.first(where: { $0.available })?.id
            ?? parsedModels.first?.id
            ?? .sonioxGeminiPolish
    }

    private static func parseTtsBackends(_ rawTtsBackends: [RawTtsBackend]) -> [LiveCapabilitiesTtsBackend] {
        var parsedTts: [LiveCapabilitiesTtsBackend] = []
        for raw in rawTtsBackends {
            guard let ttsId = LiveTtsBackend(rawValue: raw.id) else { continue }
            parsedTts.append(
                LiveCapabilitiesTtsBackend(
                    id: ttsId,
                    provider: raw.provider ?? "",
                    available: raw.available ?? false
                )
            )
        }
        return parsedTts
    }

    private static func resolveDefaultTts(
        rawDefaultTts: String?,
        parsedTts: [LiveCapabilitiesTtsBackend]
    ) -> LiveTtsBackend {
        rawDefaultTts.flatMap(LiveTtsBackend.init(rawValue:))
            ?? parsedTts.first(where: { $0.available })?.id
            ?? parsedTts.first?.id
            ?? .sonioxTtsRtV2
    }

    private static func parseSttBackends(
        _ rawSttBackends: [RawSttBackend],
        providers: LiveCapabilitiesProviders
    ) -> [LiveCapabilitiesSttBackend] {
        var parsedStt: [LiveCapabilitiesSttBackend] = []
        for raw in rawSttBackends {
            guard let sttId = LiveSttBackend(rawValue: raw.id) else { continue }
            parsedStt.append(
                LiveCapabilitiesSttBackend(
                    id: sttId,
                    provider: raw.provider ?? "",
                    available: raw.available ?? false,
                    supportsDiarization: raw.supportsDiarization,
                    supportsConfidence: raw.supportsConfidence
                )
            )
        }
        if parsedStt.isEmpty {
            // Older servers only supported Soniox STT.
            parsedStt = [
                LiveCapabilitiesSttBackend(
                    id: .sonioxSttRtV6,
                    provider: "soniox",
                    available: providers.soniox,
                    supportsDiarization: true,
                    supportsConfidence: true
                )
            ]
        }
        return parsedStt
    }

    private static func resolveDefaultStt(
        rawDefaultStt: String?,
        parsedStt: [LiveCapabilitiesSttBackend]
    ) -> LiveSttBackend {
        rawDefaultStt.flatMap(LiveSttBackend.init(rawValue:))
            ?? parsedStt.first(where: { $0.available })?.id
            ?? parsedStt.first?.id
            ?? .sonioxSttRtV6
    }

    private static func parseProModels(_ rawProModels: [RawProModel]?) -> [LiveCapabilitiesProModel]? {
        guard let rawProModels else { return nil }
        return rawProModels.compactMap { raw in
            guard let id = LiveModelId(rawValue: raw.id) else { return nil }
            return LiveCapabilitiesProModel(id: id, provider: raw.provider ?? "", available: raw.available ?? false)
        }
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        providers = try c.decodeIfPresent(LiveCapabilitiesProviders.self, forKey: .providers) ?? LiveCapabilitiesProviders()

        let rawModels = try c.decodeIfPresent([RawModel].self, forKey: .models) ?? []
        let parsedModels = Self.parseModels(rawModels)
        models = parsedModels

        let rawDefaultModel = try c.decodeIfPresent(String.self, forKey: .defaultModel)
        defaultModel = Self.resolveDefaultModel(rawDefaultModel: rawDefaultModel, parsedModels: parsedModels)

        let rawTtsBackends = try c.decodeIfPresent([RawTtsBackend].self, forKey: .ttsBackends) ?? []
        let parsedTts = Self.parseTtsBackends(rawTtsBackends)
        ttsBackends = parsedTts

        let rawDefaultTts = try c.decodeIfPresent(String.self, forKey: .defaultTts)
        defaultTts = Self.resolveDefaultTts(rawDefaultTts: rawDefaultTts, parsedTts: parsedTts)

        let rawSttBackends = try c.decodeIfPresent([RawSttBackend].self, forKey: .sttBackends) ?? []
        let parsedStt = Self.parseSttBackends(rawSttBackends, providers: providers)
        sttBackends = parsedStt
        let rawDefaultStt = try c.decodeIfPresent(String.self, forKey: .defaultStt)
        defaultStt = Self.resolveDefaultStt(rawDefaultStt: rawDefaultStt, parsedStt: parsedStt)

        let rawDefaultPro = try c.decodeIfPresent(String.self, forKey: .defaultProModel)
        defaultProModel = rawDefaultPro.flatMap(LiveModelId.init(rawValue:))

        proModels = Self.parseProModels(try c.decodeIfPresent([RawProModel].self, forKey: .proModels))

        devConfigEnabled = try c.decodeIfPresent(Bool.self, forKey: .devConfigEnabled)
    }
}

public enum WalkieMemberStatus: String, Codable, Sendable {
    case online
    case speaking
    case translating
    case offline
}

public enum WalkieMemberSlot: String, Codable, Sendable {
    case creator
    case partner
}

public struct WalkieRoom: Codable, Sendable, Equatable {
    public let roomCode: String
    public var name: String
    public let creatorUid: String
    public var partnerUid: String
    public var creatorDeviceId: String?
    public var partnerDeviceId: String?
    public var memberCount: Int
    public var tone: ToneRegister
    public var partnerLanguage: PartnerLanguage
    public var lastMessagePreview: String
    public var lastMessageSenderUid: String
    public let createdAtMs: Double
    public var updatedAtMs: Double

    public init(
        roomCode: String,
        name: String,
        creatorUid: String,
        partnerUid: String = "",
        creatorDeviceId: String? = nil,
        partnerDeviceId: String? = nil,
        memberCount: Int = 1,
        tone: ToneRegister = .couple,
        partnerLanguage: PartnerLanguage = .en,
        lastMessagePreview: String = "",
        lastMessageSenderUid: String = "",
        createdAtMs: Double = 0,
        updatedAtMs: Double = 0
    ) {
        self.roomCode = roomCode
        self.name = name
        self.creatorUid = creatorUid
        self.partnerUid = partnerUid
        self.creatorDeviceId = creatorDeviceId
        self.partnerDeviceId = partnerDeviceId
        self.memberCount = memberCount
        self.tone = tone
        self.partnerLanguage = partnerLanguage
        self.lastMessagePreview = lastMessagePreview
        self.lastMessageSenderUid = lastMessageSenderUid
        self.createdAtMs = createdAtMs
        self.updatedAtMs = updatedAtMs
    }

    private enum CodingKeys: String, CodingKey {
        case roomCode, name, creatorUid, partnerUid, creatorDeviceId, partnerDeviceId
        case memberCount, tone, partnerLanguage, lastMessagePreview, lastMessageSenderUid
        case createdAtMs, updatedAtMs
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        roomCode = try c.decode(String.self, forKey: .roomCode)
        name = try c.decodeIfPresent(String.self, forKey: .name) ?? ""
        creatorUid = try c.decodeIfPresent(String.self, forKey: .creatorUid) ?? ""
        partnerUid = try c.decodeIfPresent(String.self, forKey: .partnerUid) ?? ""
        creatorDeviceId = try c.decodeIfPresent(String.self, forKey: .creatorDeviceId)
        partnerDeviceId = try c.decodeIfPresent(String.self, forKey: .partnerDeviceId)
        memberCount = try c.decodeIfPresent(Int.self, forKey: .memberCount) ?? 1
        let rawTone = try c.decodeIfPresent(String.self, forKey: .tone)
        tone = rawTone.flatMap(ToneRegister.init(rawValue:)) ?? .couple
        let rawPartnerLang = try c.decodeIfPresent(String.self, forKey: .partnerLanguage)
        partnerLanguage = rawPartnerLang.flatMap(PartnerLanguage.init(rawValue:)) ?? .en
        lastMessagePreview = try c.decodeIfPresent(String.self, forKey: .lastMessagePreview) ?? ""
        lastMessageSenderUid = try c.decodeIfPresent(String.self, forKey: .lastMessageSenderUid) ?? ""
        createdAtMs = try c.decodeIfPresent(Double.self, forKey: .createdAtMs) ?? 0
        updatedAtMs = try c.decodeIfPresent(Double.self, forKey: .updatedAtMs) ?? 0
    }
}

public struct WalkieRoomMember: Codable, Sendable, Equatable {
    public let slot: WalkieMemberSlot
    public let uid: String
    public let deviceId: String
    public var displayName: String
    public var lang: LanguageCode
    public var uiLocale: LanguageCode
    public var gender: SpeakerGender
    public var status: WalkieMemberStatus
    public var voiceAutoPlay: Bool
    public var pushEnabled: Bool
    public var pushEndpoint: String
    public var pushP256dh: String
    public var pushAuth: String
    public var lastSeenAtMs: Double
    public var updatedAtMs: Double

    public init(
        slot: WalkieMemberSlot,
        uid: String,
        deviceId: String,
        displayName: String,
        lang: LanguageCode = .en,
        uiLocale: LanguageCode = .en,
        gender: SpeakerGender = .neutral,
        status: WalkieMemberStatus = .offline,
        voiceAutoPlay: Bool = false,
        pushEnabled: Bool = false,
        pushEndpoint: String = "",
        pushP256dh: String = "",
        pushAuth: String = "",
        lastSeenAtMs: Double = 0,
        updatedAtMs: Double = 0
    ) {
        self.slot = slot
        self.uid = uid
        self.deviceId = deviceId
        self.displayName = displayName
        self.lang = lang
        self.uiLocale = uiLocale
        self.gender = gender
        self.status = status
        self.voiceAutoPlay = voiceAutoPlay
        self.pushEnabled = pushEnabled
        self.pushEndpoint = pushEndpoint
        self.pushP256dh = pushP256dh
        self.pushAuth = pushAuth
        self.lastSeenAtMs = lastSeenAtMs
        self.updatedAtMs = updatedAtMs
    }

    private enum CodingKeys: String, CodingKey {
        case slot, uid, deviceId, displayName, lang, uiLocale, gender, status
        case voiceAutoPlay, pushEnabled, pushEndpoint, pushP256dh, pushAuth
        case lastSeenAtMs, updatedAtMs
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let rawSlot = try c.decodeIfPresent(String.self, forKey: .slot)
        slot = rawSlot.flatMap(WalkieMemberSlot.init(rawValue:)) ?? .partner
        uid = try c.decodeIfPresent(String.self, forKey: .uid) ?? ""
        deviceId = try c.decodeIfPresent(String.self, forKey: .deviceId) ?? uid
        displayName = try c.decodeIfPresent(String.self, forKey: .displayName) ?? ""
        let rawLang = try c.decodeIfPresent(String.self, forKey: .lang)
        lang = rawLang.flatMap(LanguageCode.init(rawValue:)) ?? .en
        let rawLocale = try c.decodeIfPresent(String.self, forKey: .uiLocale)
        uiLocale = rawLocale.flatMap(LanguageCode.init(rawValue:)) ?? lang
        let rawGender = try c.decodeIfPresent(String.self, forKey: .gender)
        gender = rawGender.flatMap(SpeakerGender.init(rawValue:)) ?? .neutral
        let rawStatus = try c.decodeIfPresent(String.self, forKey: .status)
        status = rawStatus.flatMap(WalkieMemberStatus.init(rawValue:)) ?? .offline
        voiceAutoPlay = try c.decodeIfPresent(Bool.self, forKey: .voiceAutoPlay) ?? false
        pushEnabled = try c.decodeIfPresent(Bool.self, forKey: .pushEnabled) ?? false
        pushEndpoint = try c.decodeIfPresent(String.self, forKey: .pushEndpoint) ?? ""
        pushP256dh = try c.decodeIfPresent(String.self, forKey: .pushP256dh) ?? ""
        pushAuth = try c.decodeIfPresent(String.self, forKey: .pushAuth) ?? ""
        lastSeenAtMs = try c.decodeIfPresent(Double.self, forKey: .lastSeenAtMs) ?? 0
        updatedAtMs = try c.decodeIfPresent(Double.self, forKey: .updatedAtMs) ?? 0
    }
}

public struct WalkieMessage: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let senderUid: String
    public let senderSlot: WalkieMemberSlot
    public let senderName: String
    public let roomCreatorUid: String
    public let roomPartnerUid: String
    public let allowedUids: [String]
    public let sourceLang: LanguageCode
    public let targetLang: LanguageCode
    public var originalText: String
    public var translatedText: String
    public var phonetic: String
    public let tone: ToneRegister
    public let inputMode: String
    public let clientCreatedAtMs: Double

    public init(
        id: String,
        senderUid: String,
        senderSlot: WalkieMemberSlot,
        senderName: String,
        roomCreatorUid: String = "",
        roomPartnerUid: String = "",
        allowedUids: [String] = [],
        sourceLang: LanguageCode,
        targetLang: LanguageCode,
        originalText: String,
        translatedText: String,
        phonetic: String = "",
        tone: ToneRegister = .couple,
        inputMode: String = "text",
        clientCreatedAtMs: Double = 0
    ) {
        self.id = id
        self.senderUid = senderUid
        self.senderSlot = senderSlot
        self.senderName = senderName
        self.roomCreatorUid = roomCreatorUid
        self.roomPartnerUid = roomPartnerUid
        self.allowedUids = allowedUids
        self.sourceLang = sourceLang
        self.targetLang = targetLang
        self.originalText = originalText
        self.translatedText = translatedText
        self.phonetic = phonetic
        self.tone = tone
        self.inputMode = inputMode
        self.clientCreatedAtMs = clientCreatedAtMs
    }

    private enum CodingKeys: String, CodingKey {
        case id, senderUid, senderSlot, senderName, roomCreatorUid, roomPartnerUid
        case allowedUids, sourceLang, targetLang, originalText, translatedText
        case phonetic, tone, inputMode, clientCreatedAtMs
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        senderUid = try c.decodeIfPresent(String.self, forKey: .senderUid) ?? ""
        let rawSlot = try c.decodeIfPresent(String.self, forKey: .senderSlot)
        senderSlot = rawSlot.flatMap(WalkieMemberSlot.init(rawValue:)) ?? .partner
        senderName = try c.decodeIfPresent(String.self, forKey: .senderName) ?? ""
        roomCreatorUid = try c.decodeIfPresent(String.self, forKey: .roomCreatorUid) ?? ""
        roomPartnerUid = try c.decodeIfPresent(String.self, forKey: .roomPartnerUid) ?? ""
        allowedUids = try c.decodeIfPresent([String].self, forKey: .allowedUids) ?? []
        let rawSrc = try c.decodeIfPresent(String.self, forKey: .sourceLang)
        sourceLang = rawSrc.flatMap(LanguageCode.init(rawValue:)) ?? .en
        let rawTgt = try c.decodeIfPresent(String.self, forKey: .targetLang)
        targetLang = rawTgt.flatMap(LanguageCode.init(rawValue:)) ?? .th
        originalText = try c.decodeIfPresent(String.self, forKey: .originalText) ?? ""
        translatedText = try c.decodeIfPresent(String.self, forKey: .translatedText) ?? ""
        phonetic = try c.decodeIfPresent(String.self, forKey: .phonetic) ?? ""
        let rawTone = try c.decodeIfPresent(String.self, forKey: .tone)
        tone = rawTone.flatMap(ToneRegister.init(rawValue:)) ?? .couple
        inputMode = try c.decodeIfPresent(String.self, forKey: .inputMode) ?? "text"
        clientCreatedAtMs = try c.decodeIfPresent(Double.self, forKey: .clientCreatedAtMs) ?? 0
    }
}
