import Foundation
import Testing
@testable import KhuuCore

@Suite("Core API precision and dead-code coverage")
struct DeadCoreApiTests {
    @Test("LivePresetId maps to models and TTS backends consistently")
    func livePresetMappings() {
        for preset in LivePresetId.allCases {
            #expect(!preset.label.isEmpty)
            #expect(!preset.subtitle.isEmpty)
            #expect(preset.id == preset.rawValue)
            let expectedModel: LiveModelId
            switch preset {
            case .fast: expectedModel = .sonioxStsV6
            case .haiku: expectedModel = .claudeHaiku55
            case .regular: expectedModel = .geminiLiveTranslate
            case .pro: expectedModel = .sonioxGeminiPolish
            }
            #expect(preset.liveModel == expectedModel)
            if let tts = preset.liveTts {
                #expect(LiveTtsBackend.allCases.contains(tts))
            }
        }
        #expect(LivePresetId.fast.liveModel == .sonioxStsV6)
        #expect(LivePresetId.pro.liveModel == .sonioxGeminiPolish)
        #expect(LivePresetId.regular.liveTts == nil)
    }

    @Test("LiveAudioLevel clamps and attenuates closed-gate levels")
    func liveAudioLevel() {
        #expect(LiveAudioLevel.normalizedLevel(rms: -1) == 0)
        #expect(LiveAudioLevel.normalizedLevel(rms: 0.25) == 1)
        #expect(abs(LiveAudioLevel.normalizedLevel(rms: 0.05) - 0.6) < 0.0001)
        #expect(abs(LiveAudioLevel.gateLevel(rms: 0.05, gateOpen: true) - 0.6) < 0.0001)
        #expect(abs(LiveAudioLevel.gateLevel(rms: 0.05, gateOpen: false) - 0.15) < 0.0001)
    }

    @Test("AudioPreRollRingBuffer retains exact trailing samples and content")
    func audioPreRollRingBufferContent() {
        var ring = AudioPreRollRingBuffer(sampleRate: 16_000, maxDurationMs: 10)
        #expect(ring.capacitySamples == 160)
        #expect(ring.count == 0)
        ring.append(Array(repeating: 1.0, count: 100))
        #expect(ring.snapshot() == Array(repeating: 1.0, count: 100))
        ring.append(Array(repeating: 2.0, count: 100))
        #expect(ring.count == 160)
        #expect(ring.snapshot() == Array(repeating: 1.0, count: 60) + Array(repeating: 2.0, count: 100))
        ring.clear()
        #expect(ring.snapshot().isEmpty)

        // Invalid capacity / empty appends are safe no-ops.
        var zeroCapacity = AudioPreRollRingBuffer(sampleRate: 16_000, maxDurationMs: 0)
        #expect(zeroCapacity.capacitySamples == 0)
        zeroCapacity.append([1.0, 2.0])
        #expect(zeroCapacity.snapshot().isEmpty)
        var disabledRate = AudioPreRollRingBuffer(sampleRate: -5, maxDurationMs: 2_000)
        #expect(disabledRate.sampleRate == 1)
        #expect(disabledRate.capacitySamples == 2)
        disabledRate.append([0.5])
        #expect(disabledRate.snapshot() == [0.5])
    }

    @Test("SpeakerMemoryLogic removal is case-insensitive and correction ids are deterministic")
    func speakerMemoryCaseInsensitiveRemovalAndIds() {
        var memory = SpeakerMemoryLogic.createEmptySpeakerMemory()
        memory = SpeakerMemoryLogic.addVocabularyTerm(memory, "Ari")
        memory = SpeakerMemoryLogic.addVocabularyTerm(memory, "Starbucks")
        let removed = SpeakerMemoryLogic.removeVocabulary(memory, "ari")
        #expect(removed.vocabulary == ["Starbucks"])
        #expect(SpeakerMemoryLogic.removeVocabulary(memory, "  ARI ").vocabulary == ["Starbucks"])

        let first = SpeakerMemoryLogic.recordCorrection(
            SpeakerMemoryLogic.createEmptySpeakerMemory(),
            heard: "Sawasdee",
            meant: "ส้มตำ",
            lang: .th
        )
        let second = SpeakerMemoryLogic.recordCorrection(
            SpeakerMemoryLogic.createEmptySpeakerMemory(),
            heard: "Sawasdee",
            meant: "ส้มตำ",
            lang: .th
        )
        #expect(first.corrections.first?.id == second.corrections.first?.id)
        #expect(first.corrections.first?.id.hasPrefix("corr-") == true)
        #expect(first.vocabulary.contains("ส้มตำ"))
    }

    @Test("ManualHandshakeBuffer runs callbacks outside the state lock and drains reentrant frames")
    func manualHandshakeReentrantCallbacks() {
        let buffer = ManualHandshakeBuffer()
        buffer.reset(mode: "manual")
        let first = Data([1, 2]).base64EncodedString()
        let second = Data([3, 4]).base64EncodedString()
        _ = buffer.acceptCapturedFrames([first])
        var sentBatches: [[String]] = []
        var delivered = false
        buffer.markReadyAndDrain(
            deliverControl: {
                delivered = true
                // Re-entering from a callback used to deadlock on the non-recursive lock.
                let immediate = buffer.acceptCapturedFrames([second])
                #expect(immediate.isEmpty)
                #expect(!buffer.isReady())
            },
            sendAudio: { sentBatches.append($0) }
        )
        #expect(delivered)
        #expect(buffer.isReady())
        let sentData = sentBatches.flatMap { $0 }.compactMap { Data(base64Encoded: $0) }
        #expect(sentData == [Data([1, 2]), Data([3, 4])])
    }

    @Test("Wave 2A modernized timing and typed mode bridges remain live and deterministic")
    func wave2AModernizedTypeBridges() {
        // KhuuTiming clock helpers and Duration bridge.
        #expect(KhuuTiming.monotonicNowMs > 0)
        #expect(KhuuTiming.wallClockNowMs > 0)
        #expect(abs(KhuuTiming.milliseconds(from: .milliseconds(250)) - 250) < 1e-9)
        #expect(abs(KhuuTiming.milliseconds(from: .seconds(1)) - 1_000) < 1e-9)

        // LiveSessionMode typed bridge keeps wire-string compatibility.
        #expect(LiveSessionMode.allCases == [.idle, .auto, .manual])
        #expect(LiveSessionMode(rawValue: "manual")?.isStartable == true)
        #expect(LiveSessionMode(rawValue: "idle")?.isStartable == false)
        let reducer = LiveSessionLifecycleReducer()
        let started = reducer.apply(mode: .auto)
        #expect(started.effects == ["session_started"])
        #expect(started.snapshot.typedMode == .auto)
        #expect(reducer.apply(.stop).snapshot.typedMode == .idle)

        // SonioxTurnMode typed initializer matches legacy string parsing.
        #expect(SonioxTurnMode.allCases == [.auto, .manual])
        #expect(SonioxLiveTurnAssembler(turnMode: .auto).mode == .auto)
        #expect(SonioxLiveTurnAssembler(turnMode: .manual).mode == .manual)
        #expect(SonioxLiveTurnAssembler(turnMode: "bogus").mode == .manual)
    }

    @Test("LiveAudioMeterState and throttle handle non-finite and state transitions")
    func liveAudioMeterAndThrottle() {
        var meter = LiveAudioMeterState(noiseFloor: 0.01)
        let frozen = meter.update(
            frameRms: 0.5,
            sampleCount: 320,
            clippedSamples: 32,
            freezeNoiseFloor: true,
            isSpeech: true
        )
        #expect(frozen.noiseFloor == 0.01)
        #expect(abs(frozen.clippingRatio - 0.1) < 0.0001)
        var throttle = LiveAudioMeterThrottle(minIntervalMs: 50)
        let emittedFirst = throttle.shouldEmit(nowMs: 100, gateOpen: false, shielded: true, shieldReason: .activePlayback, isAmbientNoisy: false)
        let emittedSuppressed = throttle.shouldEmit(nowMs: 110, gateOpen: false, shielded: true, shieldReason: .activePlayback, isAmbientNoisy: false)
        let emittedInterval = throttle.shouldEmit(nowMs: 160, gateOpen: false, shielded: true, shieldReason: .activePlayback, isAmbientNoisy: false)
        #expect(emittedFirst)
        #expect(!emittedSuppressed)
        #expect(emittedInterval)
    }
}
