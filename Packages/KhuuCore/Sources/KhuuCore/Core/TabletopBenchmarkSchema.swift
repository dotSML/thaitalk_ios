import Foundation

// MARK: - Stage E Tabletop Benchmark Schema
//
// Pure Foundation mirrors of the cross-language Stage E telemetry contract in
// `backend/evals/tabletop/types.ts`. These DTOs are intentionally free of any
// platform/audio-live dependencies so they can be shared by on-device capture
// and offline tooling on iOS, macOS, and Linux.

public enum TabletopAecBackend: String, Codable, Sendable, Equatable {
    case vpioVideoChat = "vpio_videoChat"
    case sessionEchoCancelledInput = "session_echoCancelledInput"
    case vpioVoiceChat = "vpio_voiceChat"
    case none
}

public enum TabletopThermalState: String, Codable, Sendable, Equatable {
    case nominal
    case fair
    case serious
    case critical
}

public enum TabletopBargeInTier: String, Codable, Sendable, Equatable {
    case A
    case B
}

public enum StageETelemetrySchemaError: Error, Equatable, Sendable, LocalizedError, CustomStringConvertible {
    case unknownEventType(String)
    case mismatchedEventType(expected: String, actual: String)
    case invalidSchemaVersion(Int)
    case invalidSampleRate(Int)
    case nonFiniteNumber(field: String)
    case embeddedNewline
    case invalidUTF8

    public var errorDescription: String? { description }

    public var description: String {
        switch self {
        case .unknownEventType(let type):
            return "Unknown Stage E telemetry event type \"\(type)\"."
        case .mismatchedEventType(let expected, let actual):
            return "Expected Stage E telemetry event type \"\(expected)\", got \"\(actual)\"."
        case .invalidSchemaVersion(let version):
            return "Unsupported Stage E session schemaVersion \(version); expected 1."
        case .invalidSampleRate(let rate):
            return "Unsupported Stage E sample rate \(rate) Hz; expected 16000."
        case .nonFiniteNumber(let field):
            return "Non-finite number in Stage E telemetry field \"\(field)\" cannot be encoded as JSON."
        case .embeddedNewline:
            return "Encoded Stage E telemetry JSON unexpectedly contains a line break."
        case .invalidUTF8:
            return "Stage E telemetry JSON could not be decoded or encoded as UTF-8."
        }
    }
}

private func stageEValidateFinite(_ value: Double, field: String) throws {
    guard value.isFinite else {
        throw StageETelemetrySchemaError.nonFiniteNumber(field: field)
    }
}

private func stageEValidateFinite(_ value: Double?, field: String) throws {
    if let value {
        try stageEValidateFinite(value, field: field)
    }
}

private struct StageETextEventEnvelope: Decodable {
    let type: String
}

// MARK: - Session files & header

public struct StageESessionFiles: Codable, Sendable, Equatable {
    public let processedWav: String
    public let postVpioRawWav: String?
    public let measurementRawWav: String?
    public let ttsReferenceWav: String?

    public init(
        processedWav: String,
        postVpioRawWav: String? = nil,
        measurementRawWav: String? = nil,
        ttsReferenceWav: String? = nil
    ) {
        self.processedWav = processedWav
        self.postVpioRawWav = postVpioRawWav
        self.measurementRawWav = measurementRawWav
        self.ttsReferenceWav = ttsReferenceWav
    }

    private enum CodingKeys: String, CodingKey {
        case processedWav
        case postVpioRawWav
        case measurementRawWav
        case ttsReferenceWav
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        processedWav = try container.decode(String.self, forKey: .processedWav)
        postVpioRawWav = try container.decodeIfPresent(String.self, forKey: .postVpioRawWav)
        measurementRawWav = try container.decodeIfPresent(String.self, forKey: .measurementRawWav)
        ttsReferenceWav = try container.decodeIfPresent(String.self, forKey: .ttsReferenceWav)
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(processedWav, forKey: .processedWav)
        try container.encodeIfPresent(postVpioRawWav, forKey: .postVpioRawWav)
        try container.encodeIfPresent(measurementRawWav, forKey: .measurementRawWav)
        try container.encodeIfPresent(ttsReferenceWav, forKey: .ttsReferenceWav)
    }
}

public struct StageESessionHeader: Codable, Sendable, Equatable {
    public let type: String
    public let schemaVersion: Int
    public let sessionId: String
    public let recordedAt: String
    public let buildVersion: String
    public let stageLabel: String
    public let deviceModel: String?
    public let iosVersion: String?
    public let aecBackend: TabletopAecBackend
    public let captureProfile: String?
    public let sampleRateHz: Int
    public let dspDelayMs: Double?
    public let files: StageESessionFiles

    public init(
        type: String = "session_header",
        schemaVersion: Int = 1,
        sessionId: String,
        recordedAt: String,
        buildVersion: String,
        stageLabel: String,
        deviceModel: String? = nil,
        iosVersion: String? = nil,
        aecBackend: TabletopAecBackend,
        captureProfile: String? = nil,
        sampleRateHz: Int = 16000,
        dspDelayMs: Double? = nil,
        files: StageESessionFiles
    ) {
        self.type = type
        self.schemaVersion = schemaVersion
        self.sessionId = sessionId
        self.recordedAt = recordedAt
        self.buildVersion = buildVersion
        self.stageLabel = stageLabel
        self.deviceModel = deviceModel
        self.iosVersion = iosVersion
        self.aecBackend = aecBackend
        self.captureProfile = captureProfile
        self.sampleRateHz = sampleRateHz
        self.dspDelayMs = dspDelayMs
        self.files = files
    }

    private enum CodingKeys: String, CodingKey {
        case type
        case schemaVersion
        case sessionId
        case recordedAt
        case buildVersion
        case stageLabel
        case deviceModel
        case iosVersion
        case aecBackend
        case captureProfile
        case sampleRateHz
        case dspDelayMs
        case files
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let rawType = try container.decode(String.self, forKey: .type)
        guard rawType == "session_header" else {
            throw StageETelemetrySchemaError.mismatchedEventType(
                expected: "session_header",
                actual: rawType
            )
        }
        let rawSchemaVersion = try container.decode(Int.self, forKey: .schemaVersion)
        guard rawSchemaVersion == 1 else {
            throw StageETelemetrySchemaError.invalidSchemaVersion(rawSchemaVersion)
        }
        let rawSampleRateHz = try container.decode(Int.self, forKey: .sampleRateHz)
        guard rawSampleRateHz == 16000 else {
            throw StageETelemetrySchemaError.invalidSampleRate(rawSampleRateHz)
        }
        self.type = rawType
        self.schemaVersion = rawSchemaVersion
        self.sessionId = try container.decode(String.self, forKey: .sessionId)
        self.recordedAt = try container.decode(String.self, forKey: .recordedAt)
        self.buildVersion = try container.decode(String.self, forKey: .buildVersion)
        self.stageLabel = try container.decode(String.self, forKey: .stageLabel)
        self.deviceModel = try container.decodeIfPresent(String.self, forKey: .deviceModel)
        self.iosVersion = try container.decodeIfPresent(String.self, forKey: .iosVersion)
        self.aecBackend = try container.decode(TabletopAecBackend.self, forKey: .aecBackend)
        self.captureProfile = try container.decodeIfPresent(String.self, forKey: .captureProfile)
        self.sampleRateHz = rawSampleRateHz
        self.dspDelayMs = try container.decodeIfPresent(Double.self, forKey: .dspDelayMs)
        self.files = try container.decode(StageESessionFiles.self, forKey: .files)
    }

    public func encode(to encoder: Encoder) throws {
        try stageEValidateFinite(dspDelayMs, field: "dspDelayMs")
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(type, forKey: .type)
        try container.encode(schemaVersion, forKey: .schemaVersion)
        try container.encode(sessionId, forKey: .sessionId)
        try container.encode(recordedAt, forKey: .recordedAt)
        try container.encode(buildVersion, forKey: .buildVersion)
        try container.encode(stageLabel, forKey: .stageLabel)
        try container.encodeIfPresent(deviceModel, forKey: .deviceModel)
        try container.encodeIfPresent(iosVersion, forKey: .iosVersion)
        try container.encode(aecBackend, forKey: .aecBackend)
        try container.encodeIfPresent(captureProfile, forKey: .captureProfile)
        try container.encode(sampleRateHz, forKey: .sampleRateHz)
        try container.encodeIfPresent(dspDelayMs, forKey: .dspDelayMs)
        try container.encode(files, forKey: .files)
    }
}

// MARK: - Audio frame event

public struct StageEAudioFrameEvent: Codable, Sendable, Equatable {
    public let type: String
    public let seq: Int
    public let tsMs: Double
    public let rms: Double
    public let medRms: Double?
    public let sileroProb: Double?
    public let levelerGainDb: Double?
    public let isPlaybackActive: Bool
    public let isVpioConverged: Bool?
    public let isImpulseClamped: Bool?

    public init(
        type: String = "audio_frame",
        seq: Int,
        tsMs: Double,
        rms: Double,
        medRms: Double? = nil,
        sileroProb: Double? = nil,
        levelerGainDb: Double? = nil,
        isPlaybackActive: Bool,
        isVpioConverged: Bool? = nil,
        isImpulseClamped: Bool? = nil
    ) {
        self.type = type
        self.seq = seq
        self.tsMs = tsMs
        self.rms = rms
        self.medRms = medRms
        self.sileroProb = sileroProb
        self.levelerGainDb = levelerGainDb
        self.isPlaybackActive = isPlaybackActive
        self.isVpioConverged = isVpioConverged
        self.isImpulseClamped = isImpulseClamped
    }

    private enum CodingKeys: String, CodingKey {
        case type
        case seq
        case tsMs
        case rms
        case medRms
        case sileroProb
        case levelerGainDb
        case isPlaybackActive
        case isVpioConverged
        case isImpulseClamped
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let rawType = try container.decode(String.self, forKey: .type)
        guard rawType == "audio_frame" else {
            throw StageETelemetrySchemaError.mismatchedEventType(
                expected: "audio_frame",
                actual: rawType
            )
        }
        self.type = rawType
        self.seq = try container.decode(Int.self, forKey: .seq)
        self.tsMs = try container.decode(Double.self, forKey: .tsMs)
        self.rms = try container.decode(Double.self, forKey: .rms)
        self.medRms = try container.decodeIfPresent(Double.self, forKey: .medRms)
        self.sileroProb = try container.decodeIfPresent(Double.self, forKey: .sileroProb)
        self.levelerGainDb = try container.decodeIfPresent(Double.self, forKey: .levelerGainDb)
        self.isPlaybackActive = try container.decode(Bool.self, forKey: .isPlaybackActive)
        self.isVpioConverged = try container.decodeIfPresent(Bool.self, forKey: .isVpioConverged)
        self.isImpulseClamped = try container.decodeIfPresent(Bool.self, forKey: .isImpulseClamped)
    }

    public func encode(to encoder: Encoder) throws {
        try stageEValidateFinite(tsMs, field: "tsMs")
        try stageEValidateFinite(rms, field: "rms")
        try stageEValidateFinite(medRms, field: "medRms")
        try stageEValidateFinite(sileroProb, field: "sileroProb")
        try stageEValidateFinite(levelerGainDb, field: "levelerGainDb")
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(type, forKey: .type)
        try container.encode(seq, forKey: .seq)
        try container.encode(tsMs, forKey: .tsMs)
        try container.encode(rms, forKey: .rms)
        try container.encodeIfPresent(medRms, forKey: .medRms)
        try container.encodeIfPresent(sileroProb, forKey: .sileroProb)
        try container.encodeIfPresent(levelerGainDb, forKey: .levelerGainDb)
        try container.encode(isPlaybackActive, forKey: .isPlaybackActive)
        try container.encodeIfPresent(isVpioConverged, forKey: .isVpioConverged)
        try container.encodeIfPresent(isImpulseClamped, forKey: .isImpulseClamped)
    }
}

// MARK: - TTS playout event

public struct StageETtsPlayoutEvent: Codable, Sendable, Equatable {
    public let type: String
    public let turnId: String
    public let ttsText: String
    public let startedAtMs: Double
    public let endedAtMs: Double
    public let isQuietRoomSingleTalk: Bool?
    public let adaptationWindowMs: Double?
    public let measureWindowMs: Double?
    public let phantomSttTokens: [String]?

    public init(
        type: String = "tts_playout",
        turnId: String,
        ttsText: String,
        startedAtMs: Double,
        endedAtMs: Double,
        isQuietRoomSingleTalk: Bool? = nil,
        adaptationWindowMs: Double? = nil,
        measureWindowMs: Double? = nil,
        phantomSttTokens: [String]? = nil
    ) {
        self.type = type
        self.turnId = turnId
        self.ttsText = ttsText
        self.startedAtMs = startedAtMs
        self.endedAtMs = endedAtMs
        self.isQuietRoomSingleTalk = isQuietRoomSingleTalk
        self.adaptationWindowMs = adaptationWindowMs
        self.measureWindowMs = measureWindowMs
        self.phantomSttTokens = phantomSttTokens
    }

    private enum CodingKeys: String, CodingKey {
        case type
        case turnId
        case ttsText
        case startedAtMs
        case endedAtMs
        case isQuietRoomSingleTalk
        case adaptationWindowMs
        case measureWindowMs
        case phantomSttTokens
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let rawType = try container.decode(String.self, forKey: .type)
        guard rawType == "tts_playout" else {
            throw StageETelemetrySchemaError.mismatchedEventType(
                expected: "tts_playout",
                actual: rawType
            )
        }
        self.type = rawType
        self.turnId = try container.decode(String.self, forKey: .turnId)
        self.ttsText = try container.decode(String.self, forKey: .ttsText)
        self.startedAtMs = try container.decode(Double.self, forKey: .startedAtMs)
        self.endedAtMs = try container.decode(Double.self, forKey: .endedAtMs)
        self.isQuietRoomSingleTalk = try container.decodeIfPresent(
            Bool.self,
            forKey: .isQuietRoomSingleTalk
        )
        self.adaptationWindowMs = try container.decodeIfPresent(
            Double.self,
            forKey: .adaptationWindowMs
        )
        self.measureWindowMs = try container.decodeIfPresent(Double.self, forKey: .measureWindowMs)
        self.phantomSttTokens = try container.decodeIfPresent([String].self, forKey: .phantomSttTokens)
    }

    public func encode(to encoder: Encoder) throws {
        try stageEValidateFinite(startedAtMs, field: "startedAtMs")
        try stageEValidateFinite(endedAtMs, field: "endedAtMs")
        try stageEValidateFinite(adaptationWindowMs, field: "adaptationWindowMs")
        try stageEValidateFinite(measureWindowMs, field: "measureWindowMs")
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(type, forKey: .type)
        try container.encode(turnId, forKey: .turnId)
        try container.encode(ttsText, forKey: .ttsText)
        try container.encode(startedAtMs, forKey: .startedAtMs)
        try container.encode(endedAtMs, forKey: .endedAtMs)
        try container.encodeIfPresent(isQuietRoomSingleTalk, forKey: .isQuietRoomSingleTalk)
        try container.encodeIfPresent(adaptationWindowMs, forKey: .adaptationWindowMs)
        try container.encodeIfPresent(measureWindowMs, forKey: .measureWindowMs)
        try container.encodeIfPresent(phantomSttTokens, forKey: .phantomSttTokens)
    }
}

// MARK: - Barge-in duck event

public struct StageEBargeInDuckEvent: Codable, Sendable, Equatable {
    public let type: String
    public let turnId: String
    public let speechOnsetMs: Double
    public let duckAppliedMs: Double
    public let latencyMs: Double
    public let tier: TabletopBargeInTier

    public init(
        type: String = "barge_in_duck",
        turnId: String,
        speechOnsetMs: Double,
        duckAppliedMs: Double,
        latencyMs: Double,
        tier: TabletopBargeInTier
    ) {
        self.type = type
        self.turnId = turnId
        self.speechOnsetMs = speechOnsetMs
        self.duckAppliedMs = duckAppliedMs
        self.latencyMs = latencyMs
        self.tier = tier
    }

    private enum CodingKeys: String, CodingKey {
        case type
        case turnId
        case speechOnsetMs
        case duckAppliedMs
        case latencyMs
        case tier
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let rawType = try container.decode(String.self, forKey: .type)
        guard rawType == "barge_in_duck" else {
            throw StageETelemetrySchemaError.mismatchedEventType(
                expected: "barge_in_duck",
                actual: rawType
            )
        }
        self.type = rawType
        self.turnId = try container.decode(String.self, forKey: .turnId)
        self.speechOnsetMs = try container.decode(Double.self, forKey: .speechOnsetMs)
        self.duckAppliedMs = try container.decode(Double.self, forKey: .duckAppliedMs)
        self.latencyMs = try container.decode(Double.self, forKey: .latencyMs)
        self.tier = try container.decode(TabletopBargeInTier.self, forKey: .tier)
    }

    public func encode(to encoder: Encoder) throws {
        try stageEValidateFinite(speechOnsetMs, field: "speechOnsetMs")
        try stageEValidateFinite(duckAppliedMs, field: "duckAppliedMs")
        try stageEValidateFinite(latencyMs, field: "latencyMs")
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(type, forKey: .type)
        try container.encode(turnId, forKey: .turnId)
        try container.encode(speechOnsetMs, forKey: .speechOnsetMs)
        try container.encode(duckAppliedMs, forKey: .duckAppliedMs)
        try container.encode(latencyMs, forKey: .latencyMs)
        try container.encode(tier, forKey: .tier)
    }
}

// MARK: - Echo shield event

public struct StageEEchoShieldEvent: Codable, Sendable, Equatable {
    public let type: String
    public let tsMs: Double
    public let turnId: String?
    public let halfDuplexFallbackEngaged: Bool
    public let reason: String?

    public init(
        type: String = "echo_shield_event",
        tsMs: Double,
        turnId: String? = nil,
        halfDuplexFallbackEngaged: Bool,
        reason: String? = nil
    ) {
        self.type = type
        self.tsMs = tsMs
        self.turnId = turnId
        self.halfDuplexFallbackEngaged = halfDuplexFallbackEngaged
        self.reason = reason
    }

    private enum CodingKeys: String, CodingKey {
        case type
        case tsMs
        case turnId
        case halfDuplexFallbackEngaged
        case reason
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let rawType = try container.decode(String.self, forKey: .type)
        guard rawType == "echo_shield_event" else {
            throw StageETelemetrySchemaError.mismatchedEventType(
                expected: "echo_shield_event",
                actual: rawType
            )
        }
        self.type = rawType
        self.tsMs = try container.decode(Double.self, forKey: .tsMs)
        self.turnId = try container.decodeIfPresent(String.self, forKey: .turnId)
        self.halfDuplexFallbackEngaged = try container.decode(
            Bool.self,
            forKey: .halfDuplexFallbackEngaged
        )
        self.reason = try container.decodeIfPresent(String.self, forKey: .reason)
    }

    public func encode(to encoder: Encoder) throws {
        try stageEValidateFinite(tsMs, field: "tsMs")
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(type, forKey: .type)
        try container.encode(tsMs, forKey: .tsMs)
        try container.encodeIfPresent(turnId, forKey: .turnId)
        try container.encode(halfDuplexFallbackEngaged, forKey: .halfDuplexFallbackEngaged)
        try container.encodeIfPresent(reason, forKey: .reason)
    }
}

// MARK: - System sample event

public struct StageESystemSampleEvent: Codable, Sendable, Equatable {
    public let type: String
    public let tsMs: Double
    public let cpuPct: Double
    public let thermalState: TabletopThermalState

    public init(
        type: String = "system_sample",
        tsMs: Double,
        cpuPct: Double,
        thermalState: TabletopThermalState
    ) {
        self.type = type
        self.tsMs = tsMs
        self.cpuPct = cpuPct
        self.thermalState = thermalState
    }

    private enum CodingKeys: String, CodingKey {
        case type
        case tsMs
        case cpuPct
        case thermalState
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let rawType = try container.decode(String.self, forKey: .type)
        guard rawType == "system_sample" else {
            throw StageETelemetrySchemaError.mismatchedEventType(
                expected: "system_sample",
                actual: rawType
            )
        }
        self.type = rawType
        self.tsMs = try container.decode(Double.self, forKey: .tsMs)
        self.cpuPct = try container.decode(Double.self, forKey: .cpuPct)
        self.thermalState = try container.decode(TabletopThermalState.self, forKey: .thermalState)
    }

    public func encode(to encoder: Encoder) throws {
        try stageEValidateFinite(tsMs, field: "tsMs")
        try stageEValidateFinite(cpuPct, field: "cpuPct")
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(type, forKey: .type)
        try container.encode(tsMs, forKey: .tsMs)
        try container.encode(cpuPct, forKey: .cpuPct)
        try container.encode(thermalState, forKey: .thermalState)
    }
}

// MARK: - Discriminated telemetry event

public enum StageETelemetryEvent: Codable, Sendable, Equatable {
    case sessionHeader(StageESessionHeader)
    case audioFrame(StageEAudioFrameEvent)
    case ttsPlayout(StageETtsPlayoutEvent)
    case bargeInDuck(StageEBargeInDuckEvent)
    case echoShieldEvent(StageEEchoShieldEvent)
    case systemSample(StageESystemSampleEvent)

    public init(from decoder: Decoder) throws {
        let envelope = try StageETextEventEnvelope(from: decoder)
        switch envelope.type {
        case "session_header":
            self = .sessionHeader(try StageESessionHeader(from: decoder))
        case "audio_frame":
            self = .audioFrame(try StageEAudioFrameEvent(from: decoder))
        case "tts_playout":
            self = .ttsPlayout(try StageETtsPlayoutEvent(from: decoder))
        case "barge_in_duck":
            self = .bargeInDuck(try StageEBargeInDuckEvent(from: decoder))
        case "echo_shield_event":
            self = .echoShieldEvent(try StageEEchoShieldEvent(from: decoder))
        case "system_sample":
            self = .systemSample(try StageESystemSampleEvent(from: decoder))
        default:
            throw StageETelemetrySchemaError.unknownEventType(envelope.type)
        }
    }

    public func encode(to encoder: Encoder) throws {
        switch self {
        case .sessionHeader(let event):
            try event.encode(to: encoder)
        case .audioFrame(let event):
            try event.encode(to: encoder)
        case .ttsPlayout(let event):
            try event.encode(to: encoder)
        case .bargeInDuck(let event):
            try event.encode(to: encoder)
        case .echoShieldEvent(let event):
            try event.encode(to: encoder)
        case .systemSample(let event):
            try event.encode(to: encoder)
        }
    }

    /// Encodes the event as a single-line, sorted-key JSONL record.
    /// Non-finite floating-point values are rejected before reaching JSONEncoder.
    public func encodeJSONLine() throws -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        let data = try encoder.encode(self)
        guard let line = String(data: data, encoding: .utf8) else {
            throw StageETelemetrySchemaError.invalidUTF8
        }
        guard !line.contains("\n"), !line.contains("\r") else {
            throw StageETelemetrySchemaError.embeddedNewline
        }
        return line
    }

    /// Decodes a single JSONL record discriminated by its `"type"` field.
    public static func decodeJSONLine(_ line: String) throws -> StageETelemetryEvent {
        guard let data = line.data(using: .utf8) else {
            throw StageETelemetrySchemaError.invalidUTF8
        }
        return try JSONDecoder().decode(StageETelemetryEvent.self, from: data)
    }
}
