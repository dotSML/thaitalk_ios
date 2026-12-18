import XCTest
@testable import KhuuCore

final class LiveModelCatalogTests: XCTestCase {
    func testLiveModelCatalogIncludesLive1AndDuplexWithExpectedCapabilities() {
        XCTAssertEqual(LiveModelId.geminiLive1.rawValue, "gemini-live-1")
        XCTAssertEqual(LiveModelId.geminiLive1Full.rawValue, "gemini-live-1-full")
        XCTAssertEqual(LiveModelId.geminiLiveDuplex1.rawValue, "gemini-live-duplex-1")
        XCTAssertEqual(LivePipelineKind.geminiLiveNativeFull.rawValue, "gemini-live-native-full")
        XCTAssertTrue(LiveModelId.geminiLive1.supportsSttSelection)
        XCTAssertFalse(LiveModelId.geminiLive1Full.supportsSttSelection)
        XCTAssertFalse(LiveModelId.geminiLive1Full.supportsTtsSelection)
        XCTAssertFalse(LiveModelId.geminiLive1Full.supportsGathering)
        XCTAssertTrue(LiveModelId.gemini4Hydrogen.supportsSttSelection)
        XCTAssertFalse(LiveModelId.sonioxGeminiPolish.supportsSttSelection)
        XCTAssertFalse(LiveModelId.geminiLiveDuplex1.supportsSttSelection)
        XCTAssertFalse(LiveModelId.geminiLiveDuplex1.supportsTtsSelection)
        XCTAssertFalse(LiveModelId.geminiLiveDuplex1.supportsGathering)
        XCTAssertTrue(LiveModelId.geminiLiveDuplex1.isExperimental)
        XCTAssertEqual(LivePipelineKind.geminiLiveDuplex.rawValue, "gemini-live-duplex")
    }

    func testUserSettingsDefaultsAndMigratesLegacyLiveModel() throws {
        let defaults = UserSettings()
        XCTAssertEqual(defaults.liveStt, .sonioxSttRtV6)

        let legacyJson = Data(#"{"liveModel":"gemini-4-live","liveTts":"soniox-tts-rt-v2"}"#.utf8)
        let decoded = try JSONDecoder().decode(UserSettings.self, from: legacyJson)
        XCTAssertEqual(decoded.liveModel, .geminiLive1)
        XCTAssertEqual(decoded.liveStt, .sonioxSttRtV6)

        var settings = decoded
        settings.liveStt = .geminiTranscribeLive1
        let reencoded = try JSONEncoder().encode(settings)
        let roundTripped = try JSONDecoder().decode(UserSettings.self, from: reencoded)
        XCTAssertEqual(roundTripped.liveStt, .geminiTranscribeLive1)
        XCTAssertEqual(roundTripped.liveModel, .geminiLive1)
    }

    func testCapabilitiesDecodeSttBackendsAndLegacyFallback() throws {
        let json = Data(#"""
        {
          "providers": {"soniox": true, "gemini": true, "anthropic": false, "openrouter": false, "apple": true},
          "defaultModel": "soniox_gemini_polish",
          "models": [
            {"id":"gemini-live-1","provider":"gemini","pipeline":"gemini-live-native","available":true,"supportsGathering":false,"supportsTtsSelection":false,"supportsSttSelection":true},
            {"id":"gemini-4-hydrogen","provider":"gemini","pipeline":"llm-tts","available":true,"supportsGathering":true,"supportsTtsSelection":true,"supportsSttSelection":true}
          ],
          "defaultTts": "soniox-tts-rt-v2",
          "ttsBackends": [{"id":"soniox-tts-rt-v2","provider":"soniox","available":true}],
          "defaultStt": "gemini-transcribe-live-1",
          "sttBackends": [
            {"id":"soniox-stt-rt-v6","provider":"soniox","available":true,"supportsDiarization":true,"supportsConfidence":true},
            {"id":"gemini-transcribe-live-1","provider":"gemini","available":true,"supportsDiarization":false,"supportsConfidence":false}
          ]
        }
        """#.utf8)
        let caps = try JSONDecoder().decode(LiveCapabilities.self, from: json)
        XCTAssertEqual(caps.defaultStt, .geminiTranscribeLive1)
        XCTAssertEqual(caps.sttBackends.count, 2)
        XCTAssertTrue(caps.models.first { $0.id == .geminiLive1 }?.supportsSttSelection == true)

        let legacy = Data(#"""
        {
          "providers": {"soniox": false, "gemini": true, "anthropic": false, "apple": true},
          "defaultModel": "soniox_gemini_polish",
          "models": [
            {"id":"gemini-live-1","provider":"gemini","pipeline":"gemini-live-native","available":true,"supportsGathering":false,"supportsTtsSelection":false}
          ]
        }
        """#.utf8)
        let legacyCaps = try JSONDecoder().decode(LiveCapabilities.self, from: legacy)
        XCTAssertEqual(legacyCaps.defaultStt, .sonioxSttRtV6)
        XCTAssertEqual(legacyCaps.sttBackends.count, 1)
        XCTAssertEqual(legacyCaps.sttBackends.first?.available, false)
        XCTAssertTrue(legacyCaps.models.first?.supportsSttSelection == true)
    }
}
