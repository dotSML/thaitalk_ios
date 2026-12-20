import Foundation
import Testing
@testable import KhuuCore

@Suite("Simultaneous Speech model and wire parity")
struct SimultaneousModelParityTests {
    private func jsonObject(_ data: Data) throws -> [String: Any] {
        let object = try JSONSerialization.jsonObject(with: data)
        return try #require(object as? [String: Any])
    }

    private func jsonObject(_ frame: ClientLiveFrame) throws -> [String: Any] {
        try jsonObject(Data(try frame.encodeJSON().utf8))
    }

    @Test("LiveModelId advertises simultaneous speech support only for Soniox streaming models")
    func modelSupportsSimultaneousSpeech() {
        #expect(LiveModelId.sonioxStsV6.supportsSimultaneousSpeech)
        #expect(LiveModelId.sonioxGeminiPolish.supportsSimultaneousSpeech)
        #expect(LiveModelId.sonioxDirect.supportsSimultaneousSpeech)
        #expect(!LiveModelId.geminiLiveTranslate.supportsSimultaneousSpeech)
        #expect(!LiveModelId.geminiLive1.supportsSimultaneousSpeech)
        #expect(!LiveModelId.claudeHaiku55.supportsSimultaneousSpeech)
        #expect(!LiveModelId.appleOffline.supportsSimultaneousSpeech)
    }

    @Test("UserSettings simultaneousSpeech round-trips, defaults false, and updates engineSummary")
    func userSettingsSimultaneousSpeechRoundTrip() throws {
        var settings = UserSettings()
        #expect(settings.simultaneousSpeech == false)
        #expect(!settings.engineSummary().contains("Live Speak"))

        settings.simultaneousSpeech = true
        settings.liveModel = .sonioxGeminiPolish
        settings.autoPlayAudio = true
        #expect(settings.engineSummary().contains("Live Speak"))

        let encoded = try JSONEncoder().encode(settings)
        let object = try jsonObject(encoded)
        #expect(object["simultaneousSpeech"] as? Bool == true)
        let decoded = try JSONDecoder().decode(UserSettings.self, from: encoded)
        #expect(decoded == settings)
        #expect(decoded.simultaneousSpeech == true)

        // Missing and malformed values fall back to false.
        let missing = try JSONDecoder().decode(UserSettings.self, from: Data(#"{}"#.utf8))
        #expect(missing.simultaneousSpeech == false)
        let malformed = try JSONDecoder().decode(
            UserSettings.self,
            from: Data(#"{"simultaneousSpeech":"yes"}"#.utf8)
        )
        #expect(malformed.simultaneousSpeech == false)
        let explicitFalse = try JSONDecoder().decode(
            UserSettings.self,
            from: Data(#"{"simultaneousSpeech":false}"#.utf8)
        )
        #expect(!explicitFalse.simultaneousSpeech)

        // unsupported models / muted audio do not add the Live Speak suffix.
        settings.liveModel = .geminiLiveTranslate
        #expect(!settings.engineSummary().contains("Live Speak"))
        settings.liveModel = .sonioxGeminiPolish
        settings.autoPlayAudio = false
        #expect(!settings.engineSummary().contains("Live Speak"))
    }

    @Test("ClientDevConfig simultaneousSpeakerDuckGain round-trips with default and clamp")
    func clientDevConfigDuckGainRoundTrip() throws {
        let defaultConfig = ClientDevConfig()
        #expect(defaultConfig.simultaneousSpeakerDuckGain == 0.62)
        let defaultData = try JSONEncoder().encode(defaultConfig)
        let defaultObject = try jsonObject(defaultData)
        #expect((defaultObject["simultaneousSpeakerDuckGain"] as? Double) == 0.62)
        #expect(try JSONDecoder().decode(ClientDevConfig.self, from: defaultData) == defaultConfig)

        var custom = ClientDevConfig()
        custom.simultaneousSpeakerDuckGain = 0.75
        let customData = try JSONEncoder().encode(custom)
        let customObject = try jsonObject(customData)
        #expect((customObject["simultaneousSpeakerDuckGain"] as? Double) == 0.75)
        let customDecoded = try JSONDecoder().decode(ClientDevConfig.self, from: customData)
        #expect(customDecoded == custom)
        #expect(customDecoded.simultaneousSpeakerDuckGain == 0.75)

        let missing = try JSONDecoder().decode(ClientDevConfig.self, from: Data(#"{}"#.utf8))
        #expect(missing.simultaneousSpeakerDuckGain == 0.62)
        let low = try JSONDecoder().decode(
            ClientDevConfig.self,
            from: Data(#"{"simultaneousSpeakerDuckGain":0.1}"#.utf8)
        )
        #expect(low.simultaneousSpeakerDuckGain == 0.35)
        let high = try JSONDecoder().decode(
            ClientDevConfig.self,
            from: Data(#"{"simultaneousSpeakerDuckGain":4.0}"#.utf8)
        )
        #expect(high.simultaneousSpeakerDuckGain == 1.0)
    }

    @Test("ServerDevConfig simultaneousMinStartChars round-trips and affects isEmpty")
    func serverDevConfigMinStartCharsRoundTrip() throws {
        #expect(ServerDevConfig.defaultSimultaneousMinStartChars == 22)
        var config = ServerDevConfig()
        #expect(config.simultaneousMinStartChars == nil)
        #expect(config.isEmpty)

        config.simultaneousMinStartChars = 30
        #expect(!config.isEmpty)
        let data = try JSONEncoder().encode(config)
        let object = try jsonObject(data)
        #expect(object["simultaneousMinStartChars"] as? Int == 30)
        let decoded = try JSONDecoder().decode(ServerDevConfig.self, from: data)
        #expect(decoded == config)
        #expect(decoded.simultaneousMinStartChars == 30)

        let emptyRoundTrip = try JSONDecoder().decode(
            ServerDevConfig.self,
            from: JSONEncoder().encode(ServerDevConfig())
        )
        #expect(emptyRoundTrip.isEmpty)
        #expect(emptyRoundTrip.simultaneousMinStartChars == nil)
    }

    @Test("LiveDiagnosticsState and LiveTurnTelemetry expose simultaneousActive")
    func diagnosticsAndTelemetrySimultaneousActive() throws {
        var diagnostics = LiveDiagnosticsState()
        #expect(!diagnostics.simultaneousActive)
        diagnostics.simultaneousActive = true
        #expect(diagnostics.simultaneousActive)

        let legacyTelemetry = try JSONDecoder().decode(
            LiveTurnTelemetry.self,
            from: Data(#"{"turnId":1}"#.utf8)
        )
        #expect(legacyTelemetry.simultaneousActive == nil)

        let telemetry = LiveTurnTelemetry(turnId: 2, engineSubMode: "simultaneous", simultaneousActive: true)
        let encoded = try JSONEncoder().encode(telemetry)
        let object = try jsonObject(encoded)
        #expect(object["simultaneousActive"] as? Bool == true)
        let decoded = try JSONDecoder().decode(LiveTurnTelemetry.self, from: encoded)
        #expect(decoded == telemetry)
        #expect(decoded.simultaneousActive == true)
    }

    @Test("ClientLiveFrame sessionInit, memoryUpdate, and ambientUpdate encode new fields")
    func clientLiveFrameNewFieldsRoundTrip() throws {
        let memory = SpeakerMemory(vocabulary: ["Khao Soi"], corrections: [])
        let context = [ContextMessage(speaker: .en, originalText: "Hi", translatedText: "สวัสดี")]
        let sessionInit = ClientLiveFrame.sessionInit(
            enSpeakerName: "Alex",
            thSpeakerName: "May",
            speakerMemory: memory,
            recentContext: context,
            scenePreset: .dining,
            sessionGlossary: "tom yum",
            pausePacing: .relaxed,
            devConfig: nil,
            partnerProfile: nil,
            simultaneousSpeech: true
        )
        let sessionObject = try jsonObject(sessionInit)
        #expect(sessionObject["type"] as? String == "sessionInit")
        #expect(sessionObject["simultaneousSpeech"] as? Bool == true)
        #expect(sessionObject["enSpeakerName"] as? String == "Alex")
        #expect(sessionObject["thSpeakerName"] as? String == "May")

        // Default nil parameter stays source-compatible and omits the key.
        let legacySession = ClientLiveFrame.sessionInit(
            enSpeakerName: "Alex",
            thSpeakerName: "May",
            speakerMemory: memory,
            recentContext: context,
            scenePreset: .dining,
            sessionGlossary: "tom yum",
            pausePacing: .relaxed,
            devConfig: nil
        )
        let legacySessionObject = try jsonObject(legacySession)
        #expect(legacySessionObject["simultaneousSpeech"] == nil)

        let memoryOn = ClientLiveFrame.memoryUpdate(
            speakerMemory: nil,
            sessionGlossary: nil,
            scenePreset: nil,
            pausePacing: nil,
            simultaneousSpeech: true
        )
        let memoryOnObject = try jsonObject(memoryOn)
        #expect(memoryOnObject["type"] as? String == "memoryUpdate")
        #expect(memoryOnObject["simultaneousSpeech"] as? Bool == true)
        #expect(memoryOnObject.count == 2)

        let memoryOff = ClientLiveFrame.memoryUpdate(
            speakerMemory: nil,
            sessionGlossary: nil,
            scenePreset: nil,
            pausePacing: nil,
            simultaneousSpeech: false
        )
        let memoryOffObject = try jsonObject(memoryOff)
        #expect(memoryOffObject["simultaneousSpeech"] as? Bool == false)
        let memoryLegacy = ClientLiveFrame.memoryUpdate(
            speakerMemory: nil,
            sessionGlossary: nil,
            scenePreset: nil,
            pausePacing: nil
        )
        let memoryLegacyObject = try jsonObject(memoryLegacy)
        #expect(memoryLegacyObject["simultaneousSpeech"] == nil)

        let ambient = ClientLiveFrame.ambientUpdate(ambientNoisy: false, aecActive: true, outputIsolated: true)
        let ambientObject = try jsonObject(ambient)
        #expect(ambientObject["type"] as? String == "ambientUpdate")
        #expect(ambientObject["ambientNoisy"] as? Bool == false)
        #expect(ambientObject["aecActive"] as? Bool == true)
        #expect(ambientObject["outputIsolated"] as? Bool == true)

        let ambientLegacy = ClientLiveFrame.ambientUpdate(ambientNoisy: true, aecActive: false)
        let ambientLegacyObject = try jsonObject(ambientLegacy)
        #expect(ambientLegacyObject["outputIsolated"] == nil)
        #expect(ambientLegacyObject["ambientNoisy"] as? Bool == true)
        #expect(ambientLegacyObject["aecActive"] as? Bool == false)
    }
}
