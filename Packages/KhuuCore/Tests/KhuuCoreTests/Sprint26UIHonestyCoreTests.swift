import Foundation
import Testing
@testable import KhuuCore

@Suite("Sprint 26 UI honesty — model presets, capabilities & effective model")
struct Sprint26UIHonestyCoreTests {
    @Test("LiveModelId.supportsToneAndMemory matches backend capability semantics")
    func supportsToneAndMemoryMatchesBackend() {
        #expect(!LiveModelId.sonioxStsV6.supportsToneAndMemory)
        #expect(!LiveModelId.sonioxDirect.supportsToneAndMemory)
        #expect(LiveModelId.sonioxGeminiPolish.supportsToneAndMemory)
        #expect(LiveModelId.geminiLiveTranslate.supportsToneAndMemory)
        #expect(LiveModelId.appleOffline.supportsToneAndMemory)
        #expect(LiveModelId.geminiLive1.supportsToneAndMemory)
        #expect(LiveModelId.geminiLive1Full.supportsToneAndMemory)
        #expect(LiveModelId.geminiLiveDuplex1.supportsToneAndMemory)
        #expect(LiveModelId.gemini4Helium.supportsToneAndMemory)
        #expect(LiveModelId.gemini4Neon.supportsToneAndMemory)
        #expect(LiveModelId.claudeHaiku55.supportsToneAndMemory)
        #expect(LiveModelId.gpt6LunaFast.supportsToneAndMemory)
    }

    @Test("Pro is the first and recommended preset while Fast stays available")
    func proPresetIsRecommendedAndFirst() {
        #expect(LivePresetId.allCases.first == .pro)
        #expect(LivePresetId.recommended == .pro)
        #expect(LivePresetId.pro.isRecommended)
        #expect(!LivePresetId.fast.isRecommended)
        #expect(LivePresetId.pro.liveModel == .sonioxGeminiPolish)
        #expect(LivePresetId.fast.liveModel == .sonioxStsV6)
        #expect(LivePresetId.pro.subtitle.localizedCaseInsensitiveContains("recommended"))
        #expect(LivePresetId.pro.subtitle.localizedCaseInsensitiveContains("guardrail"))
        #expect(LivePresetId.fast.subtitle.localizedCaseInsensitiveContains("polish"))
        #expect(LivePresetId.fast.subtitle.localizedCaseInsensitiveContains("particles"))
        #expect(LivePresetId.fast.subtitle.localizedCaseInsensitiveContains("tone"))
        #expect(LivePresetId.fast.subtitle.localizedCaseInsensitiveContains("memory"))
    }

    @Test("effectiveLiveModel keeps saved 2-person model and resolves capability/gathering fallbacks")
    func effectiveLiveModelResolution() {
        var settings = UserSettings()
        #expect(settings.liveModel == .sonioxGeminiPolish)
        #expect(settings.effectiveLiveModel() == .sonioxGeminiPolish)

        // Gathering forces an LLM translator for models that do not support Gathering.
        settings.liveModel = .geminiLiveTranslate
        settings.gatheringMode = true
        #expect(settings.effectiveLiveModel() == .sonioxGeminiPolish)
        #expect(settings.effectiveLiveModel(capabilities: nil) == .sonioxGeminiPolish)

        // Server defaultProModel wins when advertised.
        let proCaps = LiveCapabilities(
            providers: LiveCapabilitiesProviders(soniox: true, gemini: true, anthropic: true),
            defaultModel: .sonioxGeminiPolish,
            models: [
                LiveCapabilitiesModel(
                    id: .geminiLiveTranslate,
                    provider: .gemini,
                    pipeline: .geminiLiveTranslate,
                    available: true,
                    supportsGathering: false,
                    supportsTtsSelection: false,
                    supportsSttSelection: false
                ),
                LiveCapabilitiesModel(
                    id: .claudeHaiku55,
                    provider: .anthropic,
                    pipeline: .llmTts,
                    available: true,
                    supportsGathering: true,
                    supportsTtsSelection: true,
                    supportsSttSelection: true
                ),
            ],
            defaultTts: .sonioxTtsRtV2,
            ttsBackends: [],
            defaultProModel: .claudeHaiku55
        )
        #expect(settings.effectiveLiveModel(capabilities: proCaps) == .claudeHaiku55)

        // Non-gathering keeps the saved model (and does not mutate settings).
        #expect(settings.effectiveLiveModel(capabilities: proCaps, gatheringActive: false) == .geminiLiveTranslate)
        #expect(settings.liveModel == .geminiLiveTranslate)
        settings.gatheringMode = false
        #expect(settings.effectiveLiveModel(capabilities: proCaps) == .geminiLiveTranslate)

        // Unavailable saved model falls back to server defaultModel.
        let fallbackCaps = LiveCapabilities(
            providers: LiveCapabilitiesProviders(soniox: true, gemini: true),
            defaultModel: .gemini4Helium,
            models: [
                LiveCapabilitiesModel(
                    id: .geminiLiveTranslate,
                    provider: .gemini,
                    pipeline: .geminiLiveTranslate,
                    available: false,
                    supportsGathering: false,
                    supportsTtsSelection: false,
                    supportsSttSelection: false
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
        #expect(settings.effectiveLiveModel(capabilities: fallbackCaps) == .gemini4Helium)
    }

    @Test("engineSummary(capabilities:) uses the effective gathering model")
    func engineSummaryUsesEffectiveGatheringModel() {
        var settings = UserSettings()
        settings.liveModel = .geminiLiveTranslate
        settings.gatheringMode = true
        settings.liveStt = .sonioxSttRtV6

        let summary = settings.engineSummary(capabilities: nil)
        #expect(summary.contains("Polish"))
        #expect(!summary.contains("Gemini Live Translate"))
        #expect(settings.engineSummary() == summary)

        // Simultaneous speech suffix is derived from the effective model.
        settings.liveModel = .sonioxGeminiPolish
        settings.liveTts = .sonioxTtsRtV2
        settings.simultaneousSpeech = true
        settings.autoPlayAudio = true
        #expect(settings.engineSummary().contains("Live Speak"))

        // Fast/Direct skip tone & memory; their engine summary remains the direct model label.
        var fast = UserSettings()
        fast.liveModel = .sonioxStsV6
        fast.liveTts = .sonioxTtsRtV2
        #expect(fast.engineSummary() == "Soniox STS v6")
        var direct = UserSettings()
        direct.liveModel = .sonioxDirect
        direct.liveTts = .sonioxTtsRtV2
        #expect(direct.engineSummary() == "Soniox Direct")
    }
}
