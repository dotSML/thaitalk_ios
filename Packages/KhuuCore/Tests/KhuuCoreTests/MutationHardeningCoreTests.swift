import Foundation
import Testing
@testable import KhuuCore

@Suite("Mutation hardening — Core")
struct MutationHardeningCoreTests {
    private func speechInput(
        nowMs: Double,
        processorSpeech: Bool = false,
        frameRms: Double = 0,
        applyBoundaryFade: Bool = false
    ) -> SpeechGateFrameInput {
        let pcm = Data([0, 0]).base64EncodedString()
        return SpeechGateFrameInput(
            pcmBase64: pcm,
            silenceBase64: pcm,
            samplesLength: 320,
            frameRms: frameRms,
            noiseFloor: 0.005,
            isProcessorSpeech: processorSpeech,
            playbackActive: false,
            nowMs: nowMs,
            frameDurationMs: 20,
            sampleRate: 16_000,
            whisperSafe: false,
            aecConfirmedOn: true,
            coalescePreRoll: false,
            applyBoundaryFade: applyBoundaryFade
        )
    }

    private func echoInput(nowMs: Double) -> EchoShieldInput {
        EchoShieldInput(
            nowMs: nowMs,
            turnMode: "auto",
            voiceOutputMuted: false,
            modelResponding: false,
            modelRespondingAtMs: 0,
            activeLiveSourcesCount: 0,
            isExternalPlaybackActive: false,
            playbackEndedAtMs: 1_000,
            forcedHoldUntilMs: 0,
            frameRms: 0.001,
            noiseFloor: 0.005,
            frameDurationMs: 20
        )
    }

    @Test("CORE-02 quiet-tail boundary reopens exactly at decayQuietMs")
    func core02QuietTailBoundary() {
        let shield = AdaptiveEchoShield()
        let input = echoInput(nowMs: 1_400)
        let first = shield.evaluate(input)
        let second = shield.evaluate(input)
        let third = shield.evaluate(input)
        #expect(first == EchoShieldDecision(shielded: true, reason: .decayTail, justReopened: false))
        #expect(second == EchoShieldDecision(shielded: true, reason: .decayTail, justReopened: false))
        #expect(third == EchoShieldDecision(shielded: false, reason: .open, justReopened: true))
    }

    @Test("CORE-05 ToneRegister.next cycles through all registers")
    func core05ToneRegisterCycle() {
        #expect(ToneRegister.couple.next == .casual)
        #expect(ToneRegister.casual.next == .polite)
        #expect(ToneRegister.polite.next == .couple)
    }

    @Test("CORE-06 gathering-capable models report supportsGathering true")
    func core06GatheringCapableModels() {
        for model in [
            LiveModelId.sonioxStsV6,
            .sonioxGeminiPolish,
            .gemini4Hydrogen,
            .gemini4Neon,
            .claudeHaiku55,
            .gpt6LunaFast,
        ] {
            #expect(model.supportsGathering, "\(model.rawValue) should support gathering")
        }
    }

    @Test("CORE-07 UserSettings migrates legacy darkMode into appearance")
    func core07LegacyDarkModeMigration() throws {
        let dark = try JSONDecoder().decode(
            UserSettings.self,
            from: Data(#"{"darkMode":true}"#.utf8)
        )
        let light = try JSONDecoder().decode(
            UserSettings.self,
            from: Data(#"{"darkMode":false}"#.utf8)
        )
        #expect(dark.appearance == .dark)
        #expect(light.appearance == .system)
    }

    @Test("CORE-08 engineSummary appends only non-default STT backends")
    func core08EngineSummarySttSuffix() {
        var geminiSettings = UserSettings()
        geminiSettings.liveModel = .geminiLive1
        geminiSettings.liveStt = .geminiTranscribeLive1
        #expect(geminiSettings.engineSummary() == "Gemini Live 1 · Gemini STT")

        var defaultSttSettings = UserSettings()
        defaultSttSettings.liveModel = .geminiLive1
        defaultSttSettings.liveStt = .sonioxSttRtV6
        #expect(defaultSttSettings.engineSummary() == "Gemini Live 1")
    }

    @Test("CORE-09 LiveCapabilities prefers first available model when defaultModel is absent")
    func core09CapabilitiesDefaultModelFallback() throws {
        let json = Data(#"""
        {
          "models": [
            {"id":"gemini-live-1","available":false},
            {"id":"soniox_gemini_polish","available":true}
          ]
        }
        """#.utf8)
        let caps = try JSONDecoder().decode(LiveCapabilities.self, from: json)
        #expect(caps.defaultModel == .sonioxGeminiPolish)
    }

    @Test("CORE-10 encodePathSegment rejects whitespace-only input")
    func core10EncodePathSegmentWhitespace() {
        #expect(KhuuURLBuilder.encodePathSegment("") == nil)
        #expect(KhuuURLBuilder.encodePathSegment("   ") == nil)
        #expect(KhuuURLBuilder.encodePathSegment("\n\t") == nil)
        #expect(KhuuURLBuilder.encodePathSegment("a b") == "a%20b")
    }

    @Test("CORE-11 normalizeBaseURLString honors allowBareHost both ways")
    func core11NormalizeBareHostFlag() {
        #expect(KhuuURLBuilder.normalizeBaseURLString("khuu.sml.ee") == "https://khuu.sml.ee")
        #expect(
            KhuuURLBuilder.normalizeBaseURLString("khuu.sml.ee", allowBareHost: false) == nil
        )
    }

    @Test("CORE-12 buildHTTPURL preserves query items")
    func core12BuildHTTPURLQueryItems() throws {
        let url = try #require(
            KhuuURLBuilder.buildHTTPURL(
                baseURLString: "https://example.com/base",
                path: "/api/health",
                queryItems: [URLQueryItem(name: "q", value: "a b")]
            )
        )
        let comps = try #require(URLComponents(url: url, resolvingAgainstBaseURL: false))
        #expect(comps.percentEncodedPath == "/base/api/health")
        #expect(comps.queryItems == [URLQueryItem(name: "q", value: "a b")])
    }

    @Test("CORE-13 normalizeBaseURLString strips every trailing slash")
    func core13StripAllTrailingSlashes() {
        #expect(
            KhuuURLBuilder.normalizeBaseURLString("https://example.com/base///?x=1#frag")
                == "https://example.com/base"
        )
    }

    @Test("CORE-14 ready frame defaults missing model to empty string")
    func core14ReadyModelFallback() throws {
        let frame = try ServerLiveFrame.decode(from: Data(#"{"type":"ready"}"#.utf8))
        #expect(
            frame == .ready(
                model: "",
                liveModel: nil,
                liveTts: nil,
                sttRegion: nil,
                engine: nil,
                engineSubMode: nil,
                appliedDevConfig: nil
            )
        )
    }

    @Test("CORE-15 guardrail event defaults missing reason and action")
    func core15GuardrailEventDefaults() throws {
        let frame = try ServerLiveFrame.decode(
            from: Data(#"{"type":"guardrail_event"}"#.utf8)
        )
        #expect(
            frame == .guardrailEvent(
                turnId: nil,
                reason: "meta_commentary",
                detail: nil,
                action: "rejected",
                targetLang: nil,
                atMs: nil
            )
        )
    }

    @Test("CORE-16 audio frame fast path escapes backslashes via JSONEncoder")
    func core16AudioFrameBackslashEscaping() throws {
        let payload = "quoted\\slash"
        let json = try ClientLiveFrame.audio(base64Pcm: payload).encodeJSON()
        let object = try JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: String]
        #expect(object?["audio"] == payload)
    }

    @Test("CORE-17 Walkie error event keeps non-empty fallback message")
    func core17WalkieErrorFallback() throws {
        let event = try WalkieServerEvent.decode(from: Data(#"{"type":"error"}"#.utf8))
        #expect(event == .error("Walkie connection error."))
    }

    @Test("CORE-18 hasRecentSpeechActivity includes exact window boundary")
    func core18RecentSpeechWindowBoundary() {
        let gate = LiveSpeechGate(initialConfig: LiveSpeechGateConfig(hangoverMs: 0, preRollMs: 0))
        let opened = gate.evaluateFrame(speechInput(nowMs: 1_000, processorSpeech: true))
        #expect(opened.gateOpen)
        let closed = gate.evaluateFrame(speechInput(nowMs: 1_020, processorSpeech: false))
        #expect(!closed.gateOpen)
        gate.onTurnCompleted()
        #expect(gate.hasRecentSpeechActivity(nowMs: 6_000, windowMs: 5_000))
        #expect(!gate.hasRecentSpeechActivity(nowMs: 6_001, windowMs: 5_000))
    }

    @Test("CORE-19 coalesce keeps exact max-byte payload in one chunk")
    func core19CoalesceExactMaxBytes() {
        let first = Data([1, 2]).base64EncodedString()
        let second = Data([3, 4]).base64EncodedString()
        let result = LiveSpeechGate.coalescePcm16Base64Chunks(
            [first, second],
            maxSingleFrameBytes: 4
        )
        #expect(result.count == 1)
        #expect(Data(base64Encoded: result[0]) == Data([1, 2, 3, 4]))
    }

    @Test("CORE-21 AudioPreRollRingBuffer trims exactly to capacity")
    func core21PreRollRingBufferCapacity() {
        var ring = AudioPreRollRingBuffer(sampleRate: 1_000, maxDurationMs: 10)
        #expect(ring.capacitySamples == 10)
        ring.append((0..<12).map { Float($0) })
        #expect(ring.count == 10)
        #expect(ring.snapshot().first == 2)
        #expect(ring.snapshot().last == 11)
    }

    @Test("CORE-22 equal Thai/Latin counts resolve to partner language")
    func core22LanguageResolverTie() {
        #expect(
            LiveTurnLanguageResolver.detectPrimaryLanguage("กขzx", partner: .en) == .en
        )
    }

    @Test("CORE-23 PCM clipping counts samples exactly at 0.98")
    func core23PCMClippedBoundary() {
        let metrics = PCMCodec.encodeFloat32ToInt16Base64WithMetrics([0.98, -0.98, 0.979])
        #expect(metrics.clippedSamples == 2)
    }

    @Test("CORE-24 WAV wrapper trims odd trailing byte from raw PCM")
    func core24WAVOddByteTrim() throws {
        let wav = PCMCodec.wrapRawPCM16AsWavData(pcm: Data([0x01, 0x02, 0x03]), sampleRate: 16_000)
        #expect(wav.count == 46)
        let dataSize = wav.subdata(in: 40..<44).withUnsafeBytes { raw in
            UInt32(littleEndian: raw.loadUnaligned(as: UInt32.self))
        }
        #expect(dataSize == 2)
    }

    @Test("CORE-25 isRejected mirrors evaluate(ok:) for accepted and empty output")
    func core25TranslationGuardrailIsRejected() {
        #expect(!TranslationGuardrail.isRejected(sourceText: "Hello", outputText: "สวัสดี", targetLang: .th))
        #expect(TranslationGuardrail.isRejected(sourceText: "Hello", outputText: "", targetLang: .th))
    }

    @Test("CORE-26 uncertain span at exact confidence threshold stays non-uncertain")
    func core26UncertainConfidenceBoundary() {
        let span = UncertainSpan(start: 0, end: 5, text: "hello", confidence: 0.75)
        let segments = UncertainTextSegmenter.segment(
            text: "hello",
            spans: [span],
            confidenceThreshold: 0.75
        )
        #expect(segments.count == 1)
        #expect(segments[0].span == nil)
    }

    @Test("CORE-28 ServerDevConfig with only emitTurnTelemetry is not empty")
    func core28ServerDevConfigIsEmptyTelemetry() {
        var config = ServerDevConfig()
        config.emitTurnTelemetry = true
        #expect(!config.isEmpty)
    }
}
