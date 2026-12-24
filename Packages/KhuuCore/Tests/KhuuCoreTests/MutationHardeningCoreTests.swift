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
            .gemini4Helium,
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

    @Test("AdaptiveEchoShield isFullDuplexLiveSession precedence matrix")
    func echoShieldFullDuplexMatrix() {
        // explicit half-duplex always wins
        #expect(!AdaptiveEchoShield.isFullDuplexLiveSession(
            turnMode: "auto",
            sessionModel: "soniox-sts-v6",
            aecActive: true,
            runtimeEchoLeak: false,
            duplexMode: "half-duplex"
        ))
        #expect(!AdaptiveEchoShield.isFullDuplexLiveSession(
            turnMode: "auto",
            sessionModel: "soniox-sts-v6",
            duplexMode: "half-duplex"
        ))

        // explicit full-duplex depends only on auto turn mode (ignores AEC/leak/model)
        #expect(AdaptiveEchoShield.isFullDuplexLiveSession(
            turnMode: "auto",
            sessionModel: "gemini-live-1",
            aecActive: false,
            runtimeEchoLeak: true,
            duplexMode: "full-duplex"
        ))
        #expect(!AdaptiveEchoShield.isFullDuplexLiveSession(
            turnMode: "manual",
            sessionModel: "soniox-sts-v6",
            duplexMode: "full-duplex"
        ))

        // auto/unknown duplex mode requires AEC, no leak, auto mode, and a Soniox prefix
        for model in ["soniox-helium", "soniox_sts_v6", "soniox-", "soniox_"] {
            #expect(AdaptiveEchoShield.isFullDuplexLiveSession(
                turnMode: "auto",
                sessionModel: model,
                aecActive: true,
                runtimeEchoLeak: false,
                duplexMode: "auto"
            ), "\(model)")
        }
        for model in ["soniox", "Soniox-sts-v6", "gemini-live-1", ""] {
            #expect(!AdaptiveEchoShield.isFullDuplexLiveSession(
                turnMode: "auto",
                sessionModel: model,
                aecActive: true,
                runtimeEchoLeak: false,
                duplexMode: "auto"
            ), "\(model)")
        }
        #expect(!AdaptiveEchoShield.isFullDuplexLiveSession(
            turnMode: "manual",
            sessionModel: "soniox-sts-v6"
        ))
        #expect(!AdaptiveEchoShield.isFullDuplexLiveSession(
            turnMode: "auto",
            sessionModel: "soniox-sts-v6",
            aecActive: false
        ))
        #expect(!AdaptiveEchoShield.isFullDuplexLiveSession(
            turnMode: "auto",
            sessionModel: "soniox-sts-v6",
            runtimeEchoLeak: true
        ))
        // Unknown/empty duplexMode falls through to the auto branch.
        #expect(AdaptiveEchoShield.isFullDuplexLiveSession(
            turnMode: "auto",
            sessionModel: "soniox-sts-v6",
            duplexMode: "bogus"
        ))
        #expect(!AdaptiveEchoShield.isFullDuplexLiveSession(
            turnMode: "auto",
            sessionModel: "gemini-live-1",
            duplexMode: ""
        ))
    }

    @Test("AdaptiveEchoShield updateConfig reconciles one-sided nonfinite/negative bounds")
    func echoShieldOneSidedConfigReconciliation() {
        func decision(
            config: AdaptiveEchoShieldConfig?,
            elapsedMs: Double
        ) -> EchoShieldDecision {
            let shield = AdaptiveEchoShield(initialConfig: config)
            return shield.evaluate(
                EchoShieldInput(
                    nowMs: 1_000 + elapsedMs,
                    turnMode: "auto",
                    voiceOutputMuted: false,
                    modelResponding: false,
                    modelRespondingAtMs: 0,
                    activeLiveSourcesCount: 0,
                    isExternalPlaybackActive: false,
                    playbackEndedAtMs: 1_000,
                    forcedHoldUntilMs: 0,
                    frameRms: 0.5,
                    noiseFloor: 0.005,
                    frameDurationMs: 20
                )
            )
        }

        // Invalid min with valid max below default min collapses both to max.
        let invalidMin = AdaptiveEchoShieldConfig(decayMinMs: .nan, decayMaxMs: 100)
        #expect(decision(config: invalidMin, elapsedMs: 99).reason == .decayTail)
        #expect(decision(config: invalidMin, elapsedMs: 100).reason == .open)

        // Negative min is ignored; valid max above default min keeps min at default.
        let negativeMin = AdaptiveEchoShieldConfig(decayMinMs: -5, decayMaxMs: 800)
        #expect(decision(config: negativeMin, elapsedMs: 359).reason == .decayTail)
        #expect(decision(config: negativeMin, elapsedMs: 799).reason == .decayTail)
        #expect(decision(config: negativeMin, elapsedMs: 800).reason == .open)

        // Valid min with nonfinite max keeps max at default.
        let nonfiniteMax = AdaptiveEchoShieldConfig(decayMinMs: 500, decayMaxMs: .nan)
        #expect(decision(config: nonfiniteMax, elapsedMs: 499).reason == .decayTail)
        #expect(decision(config: nonfiniteMax, elapsedMs: 919).reason == .decayTail)
        #expect(decision(config: nonfiniteMax, elapsedMs: 920).reason == .open)

        // Infinite max is rejected and raises default max to a higher min.
        let infiniteMax = AdaptiveEchoShieldConfig(decayMinMs: 1_000, decayMaxMs: .infinity)
        #expect(decision(config: infiniteMax, elapsedMs: 999).reason == .decayTail)
        #expect(decision(config: infiniteMax, elapsedMs: 1_000).reason == .open)

        // Infinite min is rejected and lowers default min to a valid max.
        let infiniteMin = AdaptiveEchoShieldConfig(decayMinMs: .infinity, decayMaxMs: 200)
        #expect(decision(config: infiniteMin, elapsedMs: 199).reason == .decayTail)
        #expect(decision(config: infiniteMin, elapsedMs: 200).reason == .open)

        // updateConfig(nil) restores defaults after a custom configuration.
        let shield = AdaptiveEchoShield(initialConfig: AdaptiveEchoShieldConfig(decayMinMs: 1_000, decayMaxMs: 2_000))
        shield.updateConfig(nil)
        let expired = shield.evaluate(
            EchoShieldInput(
                nowMs: 1_920,
                turnMode: "auto",
                voiceOutputMuted: false,
                modelResponding: false,
                modelRespondingAtMs: 0,
                activeLiveSourcesCount: 0,
                isExternalPlaybackActive: false,
                playbackEndedAtMs: 1_000,
                forcedHoldUntilMs: 0,
                frameRms: 0.5,
                noiseFloor: 0.005,
                frameDurationMs: 20
            )
        )
        #expect(expired.reason == .open)
    }
}

@Suite("WebSocketReconnectPolicy characterization")
struct WebSocketReconnectPolicyCharacterizationTests {
    private enum SampleError: Error {
        case boom
    }

    @Test("backoffSeconds applies exponential base, caps, jitter clamping, and fallbacks")
    func backoffSecondsEdges() {
        #expect(abs(WebSocketReconnectPolicy.backoffSeconds(attempt: -5, maxDelaySeconds: 12, jitterFactor: 1) - 1.6) < 1e-12)
        #expect(abs(WebSocketReconnectPolicy.backoffSeconds(attempt: 0, maxDelaySeconds: 12, jitterFactor: 1) - 1.6) < 1e-12)
        #expect(abs(WebSocketReconnectPolicy.backoffSeconds(attempt: 1, maxDelaySeconds: 12, jitterFactor: 1) - 1.6) < 1e-12)
        #expect(abs(WebSocketReconnectPolicy.backoffSeconds(attempt: 2, maxDelaySeconds: 12, jitterFactor: 1) - 2.56) < 1e-12)
        #expect(abs(WebSocketReconnectPolicy.backoffSeconds(attempt: 3, maxDelaySeconds: 12, jitterFactor: 1) - 4.096) < 1e-12)
        #expect(abs(WebSocketReconnectPolicy.backoffSeconds(attempt: 100, maxDelaySeconds: 12, jitterFactor: 1) - 12) < 1e-12)
        #expect(abs(WebSocketReconnectPolicy.backoffSeconds(attempt: 2, maxDelaySeconds: 2, jitterFactor: 1) - 2) < 1e-12)

        // Invalid max delay falls back to the 12s cap.
        for maxDelay in [0.0, -5.0, .nan, .infinity, -.infinity] {
            #expect(abs(WebSocketReconnectPolicy.backoffSeconds(attempt: 100, maxDelaySeconds: maxDelay, jitterFactor: 1) - 12) < 1e-12)
        }

        // Jitter is clamped to 0.5...1.5; nonfinite jitter becomes 1.0.
        #expect(abs(WebSocketReconnectPolicy.backoffSeconds(attempt: 1, maxDelaySeconds: 12, jitterFactor: 0.1) - 0.8) < 1e-12)
        #expect(abs(WebSocketReconnectPolicy.backoffSeconds(attempt: 1, maxDelaySeconds: 12, jitterFactor: -2) - 0.8) < 1e-12)
        #expect(abs(WebSocketReconnectPolicy.backoffSeconds(attempt: 1, maxDelaySeconds: 12, jitterFactor: 5) - 2.4) < 1e-12)
        #expect(abs(WebSocketReconnectPolicy.backoffSeconds(attempt: 1, maxDelaySeconds: 12, jitterFactor: .nan) - 1.6) < 1e-12)
        #expect(abs(WebSocketReconnectPolicy.backoffSeconds(attempt: 1, maxDelaySeconds: 12, jitterFactor: .infinity) - 1.6) < 1e-12)

        // Nil jitter samples deterministic 0.8...1.2 range.
        for _ in 0..<50 {
            let value = WebSocketReconnectPolicy.backoffSeconds(attempt: 1, maxDelaySeconds: 12)
            #expect(value >= 1.6 * 0.8 - 1e-12)
            #expect(value <= 1.6 * 1.2 + 1e-12)
        }
    }

    @Test("hasTimedOut and connect/handshake wrappers enforce boundaries and fail closed")
    func timeoutBoundaries() {
        #expect(WebSocketReconnectPolicy.hasTimedOut(startedAtUptime: 100, nowUptime: 110, timeoutSeconds: 10))
        #expect(!WebSocketReconnectPolicy.hasTimedOut(startedAtUptime: 100, nowUptime: 109.999, timeoutSeconds: 10))
        #expect(WebSocketReconnectPolicy.hasTimedOut(startedAtUptime: 100, nowUptime: 100, timeoutSeconds: 0))
        #expect(!WebSocketReconnectPolicy.hasTimedOut(startedAtUptime: 100, nowUptime: 99, timeoutSeconds: 0))
        #expect(!WebSocketReconnectPolicy.hasTimedOut(startedAtUptime: 100, nowUptime: 110, timeoutSeconds: -1))
        #expect(!WebSocketReconnectPolicy.hasTimedOut(startedAtUptime: 100, nowUptime: 110, timeoutSeconds: .nan))
        #expect(!WebSocketReconnectPolicy.hasTimedOut(startedAtUptime: 100, nowUptime: 110, timeoutSeconds: .infinity))
        #expect(!WebSocketReconnectPolicy.hasTimedOut(startedAtUptime: 0, nowUptime: 10_000, timeoutSeconds: 1))
        #expect(!WebSocketReconnectPolicy.hasTimedOut(startedAtUptime: -1, nowUptime: 10_000, timeoutSeconds: 1))
        #expect(!WebSocketReconnectPolicy.hasTimedOut(startedAtUptime: .nan, nowUptime: 10_000, timeoutSeconds: 1))
        #expect(!WebSocketReconnectPolicy.hasTimedOut(startedAtUptime: 100, nowUptime: .nan, timeoutSeconds: 1))
        #expect(!WebSocketReconnectPolicy.hasTimedOut(startedAtUptime: 100, nowUptime: .infinity, timeoutSeconds: 1))

        #expect(WebSocketReconnectPolicy.connectTimeoutSeconds == 15)
        #expect(WebSocketReconnectPolicy.handshakeTimeoutSeconds == 12)
        #expect(!WebSocketReconnectPolicy.connectTimedOut(startedAtUptime: 1_000, nowUptime: 1_014.999))
        #expect(WebSocketReconnectPolicy.connectTimedOut(startedAtUptime: 1_000, nowUptime: 1_015))
        #expect(!WebSocketReconnectPolicy.handshakeTimedOut(startedAtUptime: 1_000, nowUptime: 1_011.999))
        #expect(WebSocketReconnectPolicy.handshakeTimedOut(startedAtUptime: 1_000, nowUptime: 1_012))
    }

    @Test("isOfflineError and isOfflineURLErrorCode classify the five offline codes and domains")
    func offlineErrorClassification() {
        let offline: [URLError.Code] = [
            .notConnectedToInternet,
            .networkConnectionLost,
            .dataNotAllowed,
            .internationalRoamingOff,
            .callIsActive,
        ]
        for code in offline {
            #expect(WebSocketReconnectPolicy.isOfflineURLErrorCode(code.rawValue))
            #expect(WebSocketReconnectPolicy.isOfflineError(
                NSError(domain: NSURLErrorDomain, code: code.rawValue)
            ))
            // Same numeric code in another domain is not an offline URL error.
            #expect(!WebSocketReconnectPolicy.isOfflineError(
                NSError(domain: NSPOSIXErrorDomain, code: code.rawValue)
            ))
        }
        for code in [URLError.timedOut, .cannotConnectToHost, .cancelled, .badURL, .dnsLookupFailed] {
            #expect(!WebSocketReconnectPolicy.isOfflineURLErrorCode(code.rawValue))
            #expect(!WebSocketReconnectPolicy.isOfflineError(
                NSError(domain: NSURLErrorDomain, code: code.rawValue)
            ))
        }
        #expect(!WebSocketReconnectPolicy.isOfflineURLErrorCode(9_999))
        #expect(!WebSocketReconnectPolicy.isOfflineError(NSError(domain: NSCocoaErrorDomain, code: 4)))
        #expect(!WebSocketReconnectPolicy.isOfflineError(SampleError.boom))
    }

    @Test("reconnectDecision resets budgets, handles flapping/exhaustion, and prioritizes reasons")
    func reconnectDecisionTransitions() {
        let retry = WebSocketReconnectPolicy.reconnectDecision(
            attempt: 1,
            maxAttempts: 3,
            connectedAtUptime: 0,
            failedAtUptime: 500
        )
        #expect(retry == WebSocketReconnectDecision(
            shouldRetry: true,
            nextAttempt: 2,
            phase: .reconnecting,
            isTerminal: false,
            shouldClearTransientState: false,
            message: nil
        ))

        // Negative attempts clamp to zero before incrementing.
        let clampedRetry = WebSocketReconnectPolicy.reconnectDecision(
            attempt: -4,
            maxAttempts: 2,
            connectedAtUptime: 0,
            failedAtUptime: 500
        )
        #expect(clampedRetry.shouldRetry)
        #expect(clampedRetry.nextAttempt == 1)

        // maxAttempts 0 or negative terminates immediately at the clamped attempt.
        for maxAttempts in [0, -3] {
            let terminal = WebSocketReconnectPolicy.reconnectDecision(
                attempt: 4,
                maxAttempts: maxAttempts,
                connectedAtUptime: 0,
                failedAtUptime: 500
            )
            #expect(!terminal.shouldRetry)
            #expect(terminal.nextAttempt == 4)
            #expect(terminal.phase == .degraded)
            #expect(terminal.isTerminal)
            #expect(terminal.shouldClearTransientState)
            #expect(terminal.message == "Connection lost. Unable to reconnect.")

            let negativeAttempt = WebSocketReconnectPolicy.reconnectDecision(
                attempt: -4,
                maxAttempts: maxAttempts,
                connectedAtUptime: 0,
                failedAtUptime: 500
            )
            #expect(!negativeAttempt.shouldRetry)
            #expect(negativeAttempt.nextAttempt == 0)
            #expect(negativeAttempt.phase == .degraded)
        }

        // Stable connection resets the budget before deciding (even when attempt is exhausted).
        let resetRetry = WebSocketReconnectPolicy.reconnectDecision(
            attempt: 99,
            maxAttempts: 2,
            connectedAtUptime: 1_000,
            failedAtUptime: 1_000 + WebSocketReconnectPolicy.stableConnectionResetSeconds
        )
        #expect(resetRetry.shouldRetry)
        #expect(resetRetry.nextAttempt == 1)
        #expect(resetRetry.phase == .reconnecting)

        // Flapping connection (< stability window) does not reset.
        let flapping = WebSocketReconnectPolicy.reconnectDecision(
            attempt: 2,
            maxAttempts: 2,
            connectedAtUptime: 1_000,
            failedAtUptime: 1_009.999
        )
        #expect(!flapping.shouldRetry)
        #expect(flapping.nextAttempt == 2)
        #expect(flapping.phase == .degraded)
        #expect(flapping.isTerminal)
        #expect(flapping.shouldClearTransientState)
        #expect(flapping.message == "Connection lost. Unable to reconnect.")

        // Invalid clock values never reset budget.
        let invalidClock = WebSocketReconnectPolicy.reconnectDecision(
            attempt: 2,
            maxAttempts: 2,
            connectedAtUptime: .nan,
            failedAtUptime: 5_000
        )
        #expect(!invalidClock.shouldRetry)
        #expect(invalidClock.nextAttempt == 2)

        // Offline terminal phase/message when connectivity is gone.
        let offline = WebSocketReconnectPolicy.reconnectDecision(
            attempt: 1,
            maxAttempts: 1,
            connectedAtUptime: 0,
            failedAtUptime: 500,
            hasConnectivity: false
        )
        #expect(!offline.shouldRetry)
        #expect(offline.phase == .offline)
        #expect(offline.isTerminal)
        #expect(offline.message == "You're offline. Waiting for network.")

        // Non-empty trimmed reason wins over connectivity-derived messages.
        let reasoned = WebSocketReconnectPolicy.reconnectDecision(
            attempt: 1,
            maxAttempts: 1,
            connectedAtUptime: 0,
            failedAtUptime: 500,
            hasConnectivity: false,
            reason: "  server busy  "
        )
        #expect(reasoned.phase == .offline)
        #expect(reasoned.message == "server busy")

        // Whitespace-only reason falls back to connectivity message.
        let blankReason = WebSocketReconnectPolicy.reconnectDecision(
            attempt: 1,
            maxAttempts: 1,
            connectedAtUptime: 0,
            failedAtUptime: 500,
            hasConnectivity: false,
            reason: " \n\t "
        )
        #expect(blankReason.message == "You're offline. Waiting for network.")
    }

    @Test("Recovery snapshot and decision initializers clamp defaults")
    func snapshotAndDecisionInitializers() {
        #expect(WebSocketRecoveryPhase.idle.isTerminal == false)
        #expect(WebSocketRecoveryPhase.idle.isRecovering == false)
        #expect(WebSocketRecoveryPhase.connecting.isRecovering)
        #expect(WebSocketRecoveryPhase.connected.isRecovering == false)
        #expect(WebSocketRecoveryPhase.reconnecting.isRecovering)
        #expect(!WebSocketRecoveryPhase.reconnecting.isTerminal)
        #expect(WebSocketRecoveryPhase.degraded.isTerminal)
        #expect(WebSocketRecoveryPhase.offline.isTerminal)

        let clamped = WebSocketRecoverySnapshot(
            phase: .connected,
            attempt: -3,
            maxAttempts: -2
        )
        #expect(clamped.attempt == 0)
        #expect(clamped.maxAttempts == 0)
        #expect(clamped.retryDelaySeconds == nil)
        #expect(!clamped.isTerminal)
        #expect(!clamped.shouldClearTransientState)
        #expect(clamped.message == nil)

        let idle = WebSocketRecoverySnapshot(phase: .idle)
        #expect(!idle.isTerminal)
        #expect(idle.shouldClearTransientState)

        let degraded = WebSocketRecoverySnapshot(phase: .degraded, retryDelaySeconds: 1.6, message: "down")
        #expect(degraded.isTerminal)
        #expect(degraded.shouldClearTransientState)
        #expect(degraded.retryDelaySeconds == 1.6)
        #expect(degraded.message == "down")

        let explicitOverride = WebSocketRecoverySnapshot(
            phase: .offline,
            isTerminal: false,
            shouldClearTransientState: false
        )
        #expect(!explicitOverride.isTerminal)
        #expect(!explicitOverride.shouldClearTransientState)

        let decision = WebSocketReconnectDecision(
            shouldRetry: false,
            nextAttempt: -5,
            phase: .offline,
            isTerminal: true,
            shouldClearTransientState: true,
            message: "offline"
        )
        #expect(decision.nextAttempt == 0)
        #expect(!decision.shouldRetry)
        #expect(decision.phase == .offline)
        #expect(decision.isTerminal)
        #expect(decision.shouldClearTransientState)
        #expect(decision.message == "offline")
    }
}
