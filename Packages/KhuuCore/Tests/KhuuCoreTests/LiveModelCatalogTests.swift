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
        XCTAssertTrue(LiveModelId.gemini4Helium.supportsSttSelection)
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
            {"id":"gemini-4-helium","provider":"gemini","pipeline":"llm-tts","available":true,"supportsGathering":true,"supportsTtsSelection":true,"supportsSttSelection":true}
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

    func testEffectiveLiveModelAppleOfflinePartnerAndGatheringRules() {
        let caps = LiveCapabilities(
            providers: LiveCapabilitiesProviders(soniox: true, apple: true),
            defaultModel: .sonioxGeminiPolish,
            models: [
                LiveCapabilitiesModel(
                    id: .sonioxGeminiPolish,
                    provider: .soniox,
                    pipeline: .sonioxGeminiPolish,
                    available: true,
                    supportsGathering: true,
                    supportsTtsSelection: true,
                    supportsSttSelection: false
                )
            ],
            defaultTts: .sonioxTtsRtV2,
            ttsBackends: []
        )

        var settings = UserSettings()
        settings.liveModel = .appleOffline
        settings.partnerLanguage = .en
        XCTAssertEqual(settings.effectiveLiveModel(capabilities: caps, gatheringActive: false), .appleOffline)
        XCTAssertEqual(settings.effectiveLiveModel(capabilities: caps), .appleOffline)

        settings.partnerLanguage = .et
        XCTAssertEqual(settings.effectiveLiveModel(capabilities: caps, gatheringActive: false), .sonioxGeminiPolish)
        XCTAssertEqual(settings.effectiveLiveModel(capabilities: caps), .sonioxGeminiPolish)

        // Without capabilities, Apple Offline stays saved even for Estonian partners.
        settings.partnerLanguage = .et
        XCTAssertEqual(settings.effectiveLiveModel(capabilities: nil, gatheringActive: false), .appleOffline)
        settings.partnerLanguage = .en
        XCTAssertEqual(settings.effectiveLiveModel(capabilities: nil, gatheringActive: true), .sonioxGeminiPolish)
    }

    func testEffectiveLiveModelUnavailableMissingAndEmptyCapabilities() {
        let caps = LiveCapabilities(
            providers: LiveCapabilitiesProviders(soniox: true, gemini: true),
            defaultModel: .gemini4Helium,
            models: [
                LiveCapabilitiesModel(
                    id: .geminiLiveTranslate,
                    provider: .gemini,
                    pipeline: .geminiLiveTranslate,
                    available: false,
                    supportsGathering: false,
                    supportsTtsSelection: false
                ),
                LiveCapabilitiesModel(
                    id: .gemini4Helium,
                    provider: .gemini,
                    pipeline: .llmTts,
                    available: true,
                    supportsGathering: true,
                    supportsTtsSelection: true,
                    supportsSttSelection: true
                ),
            ],
            defaultTts: .sonioxTtsRtV2,
            ttsBackends: []
        )
        var settings = UserSettings()
        settings.liveModel = .geminiLiveTranslate
        // Selected model is listed but unavailable -> server defaultModel.
        XCTAssertEqual(settings.effectiveLiveModel(capabilities: caps, gatheringActive: false), .gemini4Helium)

        // Selected model is absent from the advertised list -> server defaultModel.
        settings.liveModel = .claudeHaiku55
        XCTAssertEqual(settings.effectiveLiveModel(capabilities: caps, gatheringActive: false), .gemini4Helium)

        // An empty models list bypasses server defaults and keeps the saved model.
        let emptyCaps = LiveCapabilities(
            providers: LiveCapabilitiesProviders(soniox: true),
            defaultModel: .claudeHaiku55,
            models: [],
            defaultTts: .sonioxTtsRtV2,
            ttsBackends: []
        )
        settings.liveModel = .geminiLive1
        XCTAssertEqual(settings.effectiveLiveModel(capabilities: emptyCaps, gatheringActive: false), .geminiLive1)
        XCTAssertEqual(settings.effectiveLiveModel(capabilities: emptyCaps, gatheringActive: true), .sonioxGeminiPolish)

        // Gathering upgrade with no advertised Pro model falls back to Soniox Gemini Polish.
        let noProCaps = LiveCapabilities(
            providers: LiveCapabilitiesProviders(soniox: true),
            defaultModel: .geminiLive1,
            models: caps.models,
            defaultTts: .sonioxTtsRtV2,
            ttsBackends: [],
            defaultProModel: nil
        )
        settings.liveModel = .geminiLiveTranslate
        settings.gatheringMode = false
        XCTAssertEqual(settings.effectiveLiveModel(capabilities: noProCaps, gatheringActive: true), .sonioxGeminiPolish)

        // Advertised defaultProModel wins when set.
        let proCaps = LiveCapabilities(
            providers: LiveCapabilitiesProviders(soniox: true),
            defaultModel: .geminiLive1,
            models: caps.models,
            defaultTts: .sonioxTtsRtV2,
            ttsBackends: [],
            defaultProModel: .claudeHaiku55
        )
        XCTAssertEqual(settings.effectiveLiveModel(capabilities: proCaps, gatheringActive: true), .claudeHaiku55)
    }

    func testEngineSummaryCombinations() {
        var settings = UserSettings()

        // Non-TTS selection models use the full label and ignore liveTts.
        settings.liveModel = .appleOffline
        settings.liveTts = .gemini38Tts
        settings.liveStt = .geminiTranscribeLive1
        settings.simultaneousSpeech = true
        XCTAssertEqual(settings.engineSummary(), "Apple On-Device Offline")

        settings.liveModel = .geminiLiveTranslate
        settings.liveTts = .sonioxTtsRtV2
        XCTAssertEqual(settings.engineSummary(), "Gemini Live Translate")

        // Soniox STS/Direct with Soniox TTS use full labels (no TTS suffix).
        settings.liveModel = .sonioxStsV6
        XCTAssertEqual(settings.engineSummary(), "Soniox STS v6 · Live Speak")
        settings.liveTts = .gemini38Tts
        XCTAssertEqual(settings.engineSummary(), "STS v6 · Gemini 3.8 · Live Speak")

        settings.liveModel = .sonioxDirect
        settings.liveTts = .sonioxTtsRtV2
        XCTAssertEqual(settings.engineSummary(), "Soniox Direct · Live Speak")
        settings.liveTts = .gemini38Tts
        XCTAssertEqual(settings.engineSummary(), "Direct · Gemini 3.8 · Live Speak")

        // Live Speak requires both simultaneousSpeech and autoPlayAudio.
        settings.autoPlayAudio = false
        XCTAssertEqual(settings.engineSummary(), "Direct · Gemini 3.8")
        settings.autoPlayAudio = true
        settings.simultaneousSpeech = false
        XCTAssertEqual(settings.engineSummary(), "Direct · Gemini 3.8")

        // STT suffix only for models supporting STT selection and non-default STT.
        settings.liveModel = .geminiLive1
        settings.liveTts = .sonioxTtsRtV2
        settings.liveStt = .sonioxSttRtV6
        XCTAssertEqual(settings.engineSummary(), "Gemini Live 1")
        settings.liveStt = .geminiTranscribeLive1
        XCTAssertEqual(settings.engineSummary(), "Gemini Live 1 · Gemini STT")

        // Models without STT selection omit the suffix even for custom STT.
        settings.liveModel = .sonioxGeminiPolish
        XCTAssertEqual(settings.engineSummary(), "Polish · Soniox")
        settings.liveModel = .gemini4Helium
        XCTAssertEqual(settings.engineSummary(), "Helium · Soniox · Gemini STT")
        settings.liveModel = .claudeHaiku55
        XCTAssertEqual(settings.engineSummary(), "Haiku 5.5 · Soniox · Gemini STT")
    }

    func testCapabilitiesSkipInvalidEntriesAndPreserveLegacySTTFallback() throws {
        let json = Data(#"""
        {
          "providers": {"soniox": true, "gemini": false, "apple": true},
          "defaultModel": "bogus-model",
          "models": [
            {"id": "bogus-model", "available": true},
            {"id": "gemini-live-1", "available": true, "supportsGathering": true},
            {"id": "soniox_sts_v6", "available": false}
          ],
          "defaultTts": "bogus-tts",
          "ttsBackends": [
            {"id": "bogus-tts", "provider": "soniox", "available": true},
            {"id": "gemini-3.8-tts", "provider": "gemini", "available": false},
            {"id": "soniox-tts-rt-v2", "provider": "soniox", "available": true}
          ],
          "defaultStt": "bogus-stt",
          "sttBackends": [
            {"id": "bogus-stt", "provider": "soniox", "available": true},
            {"id": "gemini-transcribe-live-1", "provider": "gemini", "available": false},
            {"id": "soniox-stt-rt-v6", "provider": "soniox", "available": true}
          ],
          "defaultProModel": "bogus-pro",
          "proModels": [
            {"id": "bogus-pro", "provider": "x", "available": true},
            {"id": "claude-haiku-5-5", "provider": "anthropic", "available": true}
          ]
        }
        """#.utf8)
        let caps = try JSONDecoder().decode(LiveCapabilities.self, from: json)
        XCTAssertEqual(caps.models.map(\.id), [.geminiLive1, .sonioxStsV6])
        XCTAssertEqual(caps.defaultModel, .geminiLive1)
        XCTAssertEqual(caps.ttsBackends.map(\.id), [.gemini38Tts, .sonioxTtsRtV2])
        XCTAssertEqual(caps.defaultTts, .sonioxTtsRtV2)
        XCTAssertEqual(caps.sttBackends.map(\.id), [.geminiTranscribeLive1, .sonioxSttRtV6])
        XCTAssertEqual(caps.defaultStt, .sonioxSttRtV6)
        XCTAssertNil(caps.defaultProModel)
        XCTAssertEqual(caps.proModels?.map(\.id), [.claudeHaiku55])
        XCTAssertNil(caps.devConfigEnabled)

        // proModels absent stays nil; explicit empty array stays [].
        let absent = try JSONDecoder().decode(LiveCapabilities.self, from: Data(#"{}"#.utf8))
        XCTAssertNil(absent.proModels)
        XCTAssertEqual(absent.models, [])
        XCTAssertEqual(absent.defaultModel, .sonioxGeminiPolish)
        XCTAssertEqual(absent.defaultTts, .sonioxTtsRtV2)
        XCTAssertEqual(absent.defaultStt, .sonioxSttRtV6)
        XCTAssertEqual(
            absent.sttBackends,
            [
                LiveCapabilitiesSttBackend(
                    id: .sonioxSttRtV6,
                    provider: "soniox",
                    available: false,
                    supportsDiarization: true,
                    supportsConfidence: true
                )
            ]
        )
        let emptyPro = try JSONDecoder().decode(
            LiveCapabilities.self,
            from: Data(#"{"proModels":[]}"#.utf8)
        )
        XCTAssertEqual(emptyPro.proModels, [])

        // Present-but-all-invalid STT list still falls back to the legacy Soniox STT.
        let invalidStt = try JSONDecoder().decode(
            LiveCapabilities.self,
            from: Data(#"{"providers":{"soniox":true},"sttBackends":[{"id":"bogus","available":true}]}"#.utf8)
        )
        XCTAssertEqual(invalidStt.sttBackends.map(\.id), [.sonioxSttRtV6])
        XCTAssertEqual(invalidStt.sttBackends.first?.available, true)
        XCTAssertEqual(invalidStt.defaultStt, .sonioxSttRtV6)
    }

    func testLegacyGemini4LiveProFieldsRetainAlias() throws {
        // HANDS-OFF latent bug: models/defaultModel/ready canonicalize gemini-4-live,
        // but defaultProModel and proModels retain the legacy alias.
        let json = Data(#"""
        {
          "defaultModel": "gemini-4-live",
          "models": [
            {"id": "gemini-4-live", "available": true},
            {"id": "gemini-live-1", "available": true}
          ],
          "defaultProModel": "gemini-4-live",
          "proModels": [
            {"id": "gemini-4-live", "provider": "gemini", "available": true}
          ]
        }
        """#.utf8)
        let caps = try JSONDecoder().decode(LiveCapabilities.self, from: json)
        XCTAssertEqual(caps.models.map(\.id), [.geminiLive1, .geminiLive1])
        XCTAssertEqual(caps.defaultModel, .geminiLive1)
        XCTAssertEqual(caps.defaultProModel, .gemini4Live)
        XCTAssertEqual(caps.proModels?.map(\.id), [.gemini4Live])

        // Because the alias is retained, gathering upgrade can surface .gemini4Live.
        var settings = UserSettings()
        settings.liveModel = .geminiLiveTranslate
        XCTAssertEqual(settings.effectiveLiveModel(capabilities: caps, gatheringActive: true), .gemini4Live)

        let proOnly = try JSONDecoder().decode(
            LiveCapabilities.self,
            from: Data(#"{"models":[{"id":"gemini-live-1","available":true}],"proModels":[{"id":"gemini-4-live","available":true}]}"#.utf8)
        )
        XCTAssertEqual(proOnly.proModels?.first?.id, .gemini4Live)
        XCTAssertEqual(proOnly.proModels?.first?.provider, "")
        XCTAssertEqual(proOnly.proModels?.first?.available, true)
    }
}
