import Foundation
import Testing
@testable import KhuuCore

@Suite("Shard 03 guardrail and transcript deloop parity")
struct Shard03GuardrailTranscriptTests {
    private func guardrail(
        source: String,
        output: String,
        target: LanguageCode,
        sourceLang: LanguageCode? = nil
    ) -> TranslationGuardrailResult {
        TranslationGuardrail.evaluate(
            sourceText: source,
            outputText: output,
            targetLang: target,
            sourceLang: sourceLang
        )
    }

    @Test("Repeated n-gram spans and single-token bursts reject per backend parity")
    func repeatedNgramLoops() {
        let source = String(repeating: "q", count: 100)
        let enLoopOutputs = [
            "thank you thank you thank you",
            "a b c a b c a b c",
            "Huh? Huh? Huh? Huh?",
            "okay, okay, okay, okay",
            "no no no no",
            "hello hello hello",
        ]
        for output in enLoopOutputs {
            let result = guardrail(source: source, output: output, target: .en)
            #expect(result.reason == .repetitionLoop, "output=\(output) result=\(result)")
        }
        let thaiOutputs = [
            "สบายดี ไหม สบายดี ไหม สบายดี ไหม",
            "โอเค โอเค โอเค",
        ]
        for output in thaiOutputs {
            let result = guardrail(source: source, output: output, target: .th)
            #expect(result.reason == .repetitionLoop, "output=\(output) result=\(result)")
        }

        // Source with its own genuinely 3x-repeated emphatic token allows a literal translation.
        #expect(guardrail(source: "no no no", output: "no no no", target: .en).ok)
        // Three repeats of a real word alongside a clean source reject.
        #expect(guardrail(source: "Hello", output: "hello hello hello", target: .en).reason == .repetitionLoop)
        #expect(guardrail(source: "Okay", output: "โอเค โอเค โอเค", target: .th).reason == .repetitionLoop)
        // Under 3 tokens never enters n-gram loop detection.
        #expect(guardrail(source: "Hello", output: "hello hello", target: .en).ok)
        // Single-scalar token repeated 3x is not treated as a word loop; 4x is unconditional.
        #expect(guardrail(source: "x", output: "a a a", target: .en).ok)
        #expect(guardrail(source: "x", output: "a a a a", target: .en).reason == .repetitionLoop)
    }

    @Test("Thai-to-Estonian inference requires Thai scalars when sourceLang is nil")
    func thaiToEstonianInference() {
        let latinSource = String(repeating: "q", count: 12)
        let latin48 = "abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuv"
        #expect(latin48.unicodeScalars.count == 48)
        // English/Latin source with nil sourceLang uses the generic short-source ceiling (42).
        #expect(guardrail(source: latinSource, output: latin48, target: .et).reason == .lengthRatio)
        // Explicit Thai source keeps the +34 Thai->Estonian headroom (48 accepted).
        #expect(guardrail(source: latinSource, output: latin48, target: .et, sourceLang: .th).ok)
        // A Thai source string with nil sourceLang still infers Thai->Estonian.
        let thaiSource = "ไปไหนมา"
        let etOutput = "Tere hommikust, kallis sõber, kuidas elad"
        #expect(guardrail(source: thaiSource, output: etOutput, target: .et).ok)
    }

    @Test("deloopTranscript drops whole-loop and cleans embedded/trailing hallucination loops")
    func deloopTranscriptBehavior() {
        let empty = LiveTranscriptLogic.deloopTranscript("   ")
        #expect(empty == TranscriptDeloopResult(text: "", hadLoop: false, droppedEntirely: false))

        let plain = LiveTranscriptLogic.deloopTranscript("Hello world")
        #expect(plain == TranscriptDeloopResult(text: "Hello world", hadLoop: false, droppedEntirely: false))

        let wholeLoops = [
            "ขอบคุณขอบคุณขอบคุณ",
            "ขอบคุณ, ขอบคุณ, ขอบคุณ",
            "โอเค, โอเค, โอเค",
            "hellohellohello",
            "nägemistnägemistnägemist",
            "thank you thank you thank you",
            "hello hello hello",
            "no no no",
            "a b c d e f g h a b c d e f g h a b c d e f g h",
        ]
        for loop in wholeLoops {
            let result = LiveTranscriptLogic.deloopTranscript(loop)
            #expect(result.droppedEntirely, "loop=\(loop) result=\(result)")
            #expect(result.hadLoop, "loop=\(loop)")
            #expect(result.text.isEmpty, "loop=\(loop) text=\(result.text)")
            #expect(
                LiveTranscriptLogic.isRepeatedTokenHallucinationLoop(loop),
                "loop=\(loop)"
            )
        }

        let trailing = LiveTranscriptLogic.deloopTranscript("Let us go you you you")
        #expect(trailing.text == "Let us go")
        #expect(trailing.hadLoop)
        #expect(!trailing.droppedEntirely)
        #expect(!LiveTranscriptLogic.isRepeatedTokenHallucinationLoop("Let us go you you you"))

        let midSentence = LiveTranscriptLogic.deloopTranscript("Something hello hello hello world")
        #expect(midSentence.text == "Something hello world")
        #expect(midSentence.hadLoop)
        #expect(!midSentence.droppedEntirely)

        let midThai = LiveTranscriptLogic.deloopTranscript("ก่อนหน้า โอเค โอเค โอเค")
        #expect(midThai.text == "ก่อนหน้า")
        #expect(midThai.hadLoop)
        #expect(!midThai.droppedEntirely)

        // Two repeats are not a 3-copy loop.
        let two = LiveTranscriptLogic.deloopTranscript("hello hello")
        #expect(two == TranscriptDeloopResult(text: "hello hello", hadLoop: false, droppedEntirely: false))
        // A 9-word repeated span is beyond the 1..8-word deloop guard.
        let longSpan = "a b c d e f g h i a b c d e f g h i a b c d e f g h i"
        let longSpanResult = LiveTranscriptLogic.deloopTranscript(longSpan)
        #expect(!longSpanResult.hadLoop)
        #expect(!longSpanResult.droppedEntirely)
    }
}

@Suite("Shard 03 speech gate and echo shield fixes")
struct Shard03SpeechGateEchoShieldTests {
    private static let speechPCM = Data(repeating: 0x22, count: 640).base64EncodedString()
    private static let silencePCM = Data(count: 640).base64EncodedString()

    private func gateInput(
        rms: Double,
        noiseFloor: Double = 0.002,
        processorSpeech: Bool = false,
        rejectedNoise: Bool = false,
        playbackActive: Bool = false,
        simultaneousMode: Bool = false,
        nowMs: Double,
        frameDurationMs: Double? = 20,
        whisperSafe: Bool = false,
        fullDuplexAec: Bool = false,
        config: LiveSpeechGateConfig? = nil
    ) -> SpeechGateFrameInput {
        SpeechGateFrameInput(
            pcmBase64: Self.speechPCM,
            silenceBase64: Self.silencePCM,
            samplesLength: 320,
            frameRms: rms,
            noiseFloor: noiseFloor,
            isProcessorSpeech: processorSpeech,
            isRejectedNoise: rejectedNoise,
            playbackActive: playbackActive,
            simultaneousMode: simultaneousMode,
            nowMs: nowMs,
            frameDurationMs: frameDurationMs,
            sampleRate: 16_000,
            whisperSafe: whisperSafe,
            aecConfirmedOn: true,
            coalescePreRoll: false,
            applyBoundaryFade: false,
            config: config,
            fullDuplexAec: fullDuplexAec
        )
    }

    private func echoInput(
        nowMs: Double,
        playbackEndedAtMs: Double = 1_000,
        frameRms: Double = 0.001,
        noiseFloor: Double = 0.005,
        frameDurationMs: Double = 20,
        aecConfirmedOn: Bool = false
    ) -> EchoShieldInput {
        EchoShieldInput(
            nowMs: nowMs,
            turnMode: "auto",
            voiceOutputMuted: false,
            modelResponding: false,
            modelRespondingAtMs: 0,
            activeLiveSourcesCount: 0,
            isExternalPlaybackActive: false,
            playbackEndedAtMs: playbackEndedAtMs,
            forcedHoldUntilMs: 0,
            frameRms: frameRms,
            noiseFloor: noiseFloor,
            frameDurationMs: frameDurationMs,
            fullDuplex: false,
            externalPlaybackEndedAtMs: 0,
            outputIsolated: false,
            aecConfirmedOn: aecConfirmedOn
        )
    }

    @Test("Idle onset decays gently across dips and requires sustained 40ms even for loud speech")
    func idleOnsetDecayAndStrictSustainedOnset() {
        let gate = LiveSpeechGate(
            initialConfig: LiveSpeechGateConfig(hangoverMs: 0, preRollMs: 0, minOnsetMs: 60)
        )
        // The weak dip decays 40 -> 30 instead of resetting to 0, so two more moderate frames
        // reach 70 >= 60.
        let rmsSequence = [0.007, 0.007, 0.001, 0.007, 0.007]
        var opens: [Bool] = []
        for (index, rms) in rmsSequence.enumerated() {
            let result = gate.evaluateFrame(
                gateInput(rms: rms, nowMs: Double(index) * 20)
            )
            opens.append(result.gateOpen)
        }
        #expect(opens == [false, false, false, false, true])

        // Even a loud clear idle frame needs a second 20ms frame: no single-frame click/pop bypass.
        let sustainedGate = LiveSpeechGate(
            initialConfig: LiveSpeechGateConfig(hangoverMs: 0, preRollMs: 0, minOnsetMs: 40)
        )
        let first = sustainedGate.evaluateFrame(gateInput(rms: 0.02, nowMs: 0))
        #expect(!first.gateOpen, "A single 20ms loud idle frame must not open a 40ms-onset gate")
        let second = sustainedGate.evaluateFrame(gateInput(rms: 0.02, nowMs: 20))
        #expect(second.gateOpen)

        // Rejected noise keeps its +20ms onset cushion too.
        let rejectedGate = LiveSpeechGate(
            initialConfig: LiveSpeechGateConfig(hangoverMs: 0, preRollMs: 0, minOnsetMs: 40)
        )
        let rejected = rejectedGate.evaluateFrame(
            gateInput(rms: 0.02, rejectedNoise: true, nowMs: 0)
        )
        #expect(!rejected.gateOpen)
    }

    @Test("Faithful repeated interjections pass while non-faithful and empty-source loops reject")
    func faithfulRepeatedInterjectionParity() {
        func guardrail(
            source: String,
            output: String,
            target: LanguageCode
        ) -> TranslationGuardrailResult {
            TranslationGuardrail.evaluate(
                sourceText: source,
                outputText: output,
                targetLang: target
            )
        }
        // Faithful literal translations of genuinely 3x/4x-repeated emphatic speech pass.
        #expect(guardrail(source: "No, no, no!", output: "ไม่ ไม่ ไม่!", target: .th).ok)
        #expect(guardrail(source: "No, no, no!", output: "ไม่ ไม่ ไม่ ครับ", target: .th).ok)
        #expect(guardrail(source: "No, no, no, no!", output: "ไม่ ไม่ ไม่ ไม่!", target: .th).ok)
        // Non-faithful shapes still reject.
        #expect(
            guardrail(source: "No, no, no!", output: "ครับ okay okay okay", target: .th).reason ==
                .repetitionLoop
        )
        #expect(
            guardrail(source: "Okay", output: "สวัสดี—สวัสดี—สวัสดี", target: .th).reason ==
                .repetitionLoop
        )
        #expect(
            guardrail(source: "", output: "okay okay okay", target: .en).reason ==
                .repetitionLoop
        )
        // Comma/ellipsis/dash tokenization handles unspaced-ish separators.
        #expect(TranslationGuardrail.normalizeGuardrailLoopTokens("No,no;no—no…no...") == [
            "no", "no", "no", "no", "no",
        ])
        // deloopTranscript honors faithful interjections when source is supplied.
        let faithful = LiveTranscriptLogic.deloopTranscript(
            "ไม่ ไม่ ไม่ ครับ",
            sourceText: "No, no, no!"
        )
        #expect(faithful == TranscriptDeloopResult(text: "ไม่ ไม่ ไม่ ครับ", hadLoop: false, droppedEntirely: false))
        // Without source it still drops as before.
        #expect(LiveTranscriptLogic.deloopTranscript("ไม่ ไม่ ไม่").droppedEntirely)
    }

    @Test("en/et script purity strips source-verbatim Thai runs while keeping unseen Thai rejected")
    func sourceVerbatimThaiStrippingParity() {
        let source = "คำว่า สบายดี หมายถึงอะไร"
        let quoted = TranslationGuardrail.evaluate(
            sourceText: source,
            outputText: "What does สบายดี mean?",
            targetLang: .en
        )
        #expect(quoted.ok, "\(quoted)")
        #expect(
            TranslationGuardrail.stripSourceVerbatimThaiTokens(
                output: "What does สบายดี mean?",
                source: source
            ) == "What does   mean?"
        )
        // Longest-first replacement strips the full quoted phrase before shorter substrings.
        let longSource = "สบายดีมาก"
        #expect(
            TranslationGuardrail.stripSourceVerbatimThaiTokens(
                output: "สบายดีมาก",
                source: longSource
            ) == " "
        )
        // Thai not present in source still trips script purity.
        let unseen = TranslationGuardrail.evaluate(
            sourceText: source,
            outputText: "What does สวัสดี mean?",
            targetLang: .en
        )
        #expect(unseen.reason == .scriptPurity)
    }

    @Test("Playback onset keeps the hard reset so echo spikes cannot accumulate")
    func playbackOnsetHardReset() {
        let gate = LiveSpeechGate(
            initialConfig: LiveSpeechGateConfig(hangoverMs: 0, preRollMs: 0, minOnsetMs: 20)
        )
        let rmsSequence = [0.03, 0.001, 0.03, 0.03, 0.03]
        var opens: [Bool] = []
        for (index, rms) in rmsSequence.enumerated() {
            let result = gate.evaluateFrame(
                gateInput(rms: rms, playbackActive: true, nowMs: Double(index) * 20)
            )
            opens.append(result.gateOpen)
        }
        #expect(opens == [false, false, false, false, true])
    }

    @Test("Full-duplex AEC playback blocks residual echo, requires 60ms barge-in, and keeps open gates open")
    func fullDuplexAecResidualEchoAndOpenGate() {
        let residualGate = LiveSpeechGate(
            initialConfig: LiveSpeechGateConfig(hangoverMs: 0, preRollMs: 0, minOnsetMs: 20)
        )
        // VPIO residual echo around 0.004-0.005 must not open even when tagged processor speech.
        for index in 0..<10 {
            let rms = index.isMultiple(of: 2) ? 0.004 : 0.005
            let result = residualGate.evaluateFrame(
                gateInput(
                    rms: rms,
                    processorSpeech: true,
                    playbackActive: true,
                    nowMs: Double(index) * 20,
                    fullDuplexAec: true
                )
            )
            #expect(!result.gateOpen, "index=\(index)")
        }

        // Genuine barge-in above 0.0065 (no processor-speech bypass) needs 60ms = 3 frames.
        let bargeGate = LiveSpeechGate(
            initialConfig: LiveSpeechGateConfig(hangoverMs: 0, preRollMs: 0, minOnsetMs: 20)
        )
        var bargeOpens: [Bool] = []
        for index in 0..<3 {
            let result = bargeGate.evaluateFrame(
                gateInput(
                    rms: 0.007,
                    playbackActive: true,
                    nowMs: Double(index) * 20,
                    fullDuplexAec: true
                )
            )
            bargeOpens.append(result.gateOpen)
        }
        #expect(bargeOpens == [false, false, true])

        // An already-open gate is never slammed shut across long full-duplex AEC playback.
        let openGate = LiveSpeechGate(
            initialConfig: LiveSpeechGateConfig(hangoverMs: 100, preRollMs: 0, minOnsetMs: 20)
        )
        #expect(openGate.evaluateFrame(gateInput(rms: 0.08, processorSpeech: true, nowMs: 0)).gateOpen)
        var allOpen = true
        for index in 1...150 {
            let result = openGate.evaluateFrame(
                gateInput(
                    rms: 0.0005,
                    playbackActive: true,
                    nowMs: Double(index) * 20,
                    fullDuplexAec: true
                )
            )
            if !result.gateOpen {
                allOpen = false
                break
            }
        }
        #expect(allOpen)
    }

    @Test("Echo-leak switching off fullDuplexAec mid-playback clamps hangover")
    func midPlaybackEchoLeakClampsHangover() {
        let config = LiveSpeechGateConfig(
            hangoverMs: 500,
            playbackHangoverMs: 60,
            preRollMs: 0,
            minOnsetMs: 20
        )
        let gate = LiveSpeechGate(initialConfig: config)
        #expect(gate.evaluateFrame(gateInput(rms: 0.08, processorSpeech: true, nowMs: 0)).gateOpen)
        #expect(
            gate.evaluateFrame(
                gateInput(rms: 0.0005, playbackActive: true, nowMs: 20, fullDuplexAec: true)
            ).gateOpen
        )
        // fullDuplexAec turns off (echo_leak) while playback stays active; simultaneousMode
        // clamps the remaining hangover to playbackHangoverMs (60ms) instead of 500ms.
        #expect(
            gate.evaluateFrame(
                gateInput(
                    rms: 0.0005,
                    playbackActive: true,
                    simultaneousMode: true,
                    nowMs: 40,
                    fullDuplexAec: false
                )
            ).gateOpen
        )
        #expect(
            gate.evaluateFrame(
                gateInput(
                    rms: 0.0005,
                    playbackActive: true,
                    simultaneousMode: true,
                    nowMs: 60,
                    fullDuplexAec: false
                )
            ).gateOpen
        )
        #expect(
            !gate.evaluateFrame(
                gateInput(
                    rms: 0.0005,
                    playbackActive: true,
                    simultaneousMode: true,
                    nowMs: 80,
                    fullDuplexAec: false
                )
            ).gateOpen
        )
    }

    @Test("Decay tail holds residual echo below the raised settled threshold")
    func echoShieldSettledThreshold() {
        let residual = AdaptiveEchoShield()
        let noisy = echoInput(nowMs: 1_400, frameRms: 0.007, noiseFloor: 0.001)
        for _ in 0..<5 {
            #expect(residual.evaluate(noisy).shielded)
        }

        let quietShield = AdaptiveEchoShield()
        let quiet = echoInput(nowMs: 1_400, frameRms: 0.005, noiseFloor: 0.001)
        #expect(quietShield.evaluate(quiet).shielded)
        #expect(quietShield.evaluate(quiet).shielded)
        let reopened = quietShield.evaluate(quiet)
        #expect(!reopened.shielded)
        #expect(reopened.justReopened)
    }

    @Test("AEC-confirmed default decay floor is 220ms with 160ms clear-loud reopen")
    func echoShieldAecFastReplyProtection() {
        let shield = AdaptiveEchoShield()
        let lowAec = { (now: Double) in
            self.echoInput(nowMs: now, frameRms: 0.001, noiseFloor: 0.005, aecConfirmedOn: true)
        }
        #expect(shield.evaluate(lowAec(1_200)).shielded) // elapsed 200 < 220
        #expect(shield.evaluate(lowAec(1_220)).shielded) // quiet 20ms
        #expect(shield.evaluate(lowAec(1_240)).shielded) // quiet 40ms
        let opened = shield.evaluate(lowAec(1_260)) // quiet 60ms
        #expect(!opened.shielded)
        #expect(opened.justReopened)

        // Without confirmed AEC the default 360ms floor remains.
        let legacy = AdaptiveEchoShield()
        #expect(
            legacy.evaluate(
                echoInput(nowMs: 1_260, frameRms: 0.001, noiseFloor: 0.005, aecConfirmedOn: false)
            ).shielded
        )

        // Clear loud speech reopens immediately once elapsed >= 160ms.
        let fast = AdaptiveEchoShield()
        #expect(
            fast.evaluate(
                echoInput(nowMs: 1_100, frameRms: 0.05, noiseFloor: 0.005, aecConfirmedOn: true)
            ).shielded
        )
        let fastLoud = fast.evaluate(
            echoInput(nowMs: 1_160, frameRms: 0.05, noiseFloor: 0.005, aecConfirmedOn: true)
        )
        #expect(!fastLoud.shielded)
        #expect(fastLoud.justReopened)

        // Before 160ms even loud speech stays shielded; below loud threshold stays shielded too.
        let early = AdaptiveEchoShield()
        #expect(
            early.evaluate(
                echoInput(nowMs: 1_159, frameRms: 0.05, noiseFloor: 0.005, aecConfirmedOn: true)
            ).shielded
        )
        let notLoud = AdaptiveEchoShield()
        #expect(
            notLoud.evaluate(
                echoInput(nowMs: 1_180, frameRms: 0.02, noiseFloor: 0.005, aecConfirmedOn: true)
            ).shielded
        )
        // Loud threshold scales with noiseFloor * 4.5 (0.01 -> 0.045).
        let highFloor = AdaptiveEchoShield()
        #expect(
            highFloor.evaluate(
                echoInput(nowMs: 1_180, frameRms: 0.04, noiseFloor: 0.01, aecConfirmedOn: true)
            ).shielded
        )
        let highFloorLoud = highFloor.evaluate(
            echoInput(nowMs: 1_200, frameRms: 0.05, noiseFloor: 0.01, aecConfirmedOn: true)
        )
        #expect(!highFloorLoud.shielded)
        #expect(highFloorLoud.justReopened)

        // Explicit custom decayMinMs overrides are preserved even with AEC on.
        let custom = AdaptiveEchoShield(
            initialConfig: AdaptiveEchoShieldConfig(decayMinMs: 500)
        )
        #expect(
            custom.evaluate(
                echoInput(nowMs: 1_200, frameRms: 0.05, noiseFloor: 0.005, aecConfirmedOn: true)
            ).shielded
        )
        let customShort = AdaptiveEchoShield(
            initialConfig: AdaptiveEchoShieldConfig(decayMinMs: 100)
        )
        let shortQuiet = echoInput(nowMs: 1_100, frameRms: 0.001, noiseFloor: 0.005, aecConfirmedOn: true)
        #expect(customShort.evaluate(shortQuiet).shielded)
        #expect(customShort.evaluate(shortQuiet).shielded)
        #expect(!customShort.evaluate(shortQuiet).shielded)
    }
}

@Suite("Shard 03 meter, playback tracker, turn buffer, and duplex logic fixes")
struct Shard03ReducerAndDuplexTests {
    private func makeTracker() -> LivePlaybackProgressTracker {
        var tracker = LivePlaybackProgressTracker()
        tracker.recordChunk(turnId: 1, chunkMs: 200, nowMs: 0, text: "one")
        tracker.recordChunk(turnId: 2, chunkMs: 300, nowMs: 0, text: "two")
        return tracker
    }

    @Test("Stationary elevated noise counter resets on exact boundary, speech, and freeze")
    func meterElevatedNoiseCounter() {
        var meter = LiveAudioMeterState(noiseFloor: 0.004)
        for _ in 0..<10 {
            _ = meter.update(frameRms: 0.0051, sampleCount: 320, clippedSamples: 0, freezeNoiseFloor: false)
        }
        #expect(meter.consecutiveElevatedNoiseFrames == 10)
        // Exactly 1.25x floor resets the elevated counter.
        _ = meter.update(frameRms: 0.005, sampleCount: 320, clippedSamples: 0, freezeNoiseFloor: false)
        #expect(meter.consecutiveElevatedNoiseFrames == 0)

        for _ in 0..<10 {
            _ = meter.update(frameRms: 0.006, sampleCount: 320, clippedSamples: 0, freezeNoiseFloor: false)
        }
        _ = meter.update(frameRms: 0.006, sampleCount: 320, clippedSamples: 0, freezeNoiseFloor: false, isSpeech: true)
        #expect(meter.consecutiveElevatedNoiseFrames == 0)

        for _ in 0..<10 {
            _ = meter.update(frameRms: 0.006, sampleCount: 320, clippedSamples: 0, freezeNoiseFloor: false)
        }
        _ = meter.update(frameRms: 0.006, sampleCount: 320, clippedSamples: 0, freezeNoiseFloor: true)
        #expect(meter.consecutiveElevatedNoiseFrames == 0)

        // resetWindow restores the baseline floor and clears elevated/noise/clipping windows.
        var resetting = LiveAudioMeterState(noiseFloor: 0.004)
        for _ in 0..<80 {
            _ = resetting.update(frameRms: 0.006, sampleCount: 320, clippedSamples: 10, freezeNoiseFloor: false)
        }
        #expect(resetting.consecutiveElevatedNoiseFrames == 80)
        #expect(resetting.totalSamplesWindow > 0)
        resetting.resetWindow(noiseFloor: Float(0.0025))
        #expect(resetting.noiseFloor == Double(Float(0.0025)))
        #expect(resetting.consecutiveElevatedNoiseFrames == 0)
        #expect(resetting.totalSamplesWindow == 0)
        #expect(resetting.clippedSamplesWindow == 0)
    }

    @Test("Open simultaneous turn stays open during tick and cancelAllTurns ends every pending turn")
    func playbackTrackerOpenTurnAndCancelAll() {
        var tracker = makeTracker()
        _ = tracker.setPlaybackActive(true, nowMs: 0)
        let afterFirst = tracker.tick(nowMs: 200)
        #expect(afterFirst == [.init(turnId: 1, playedMs: 200, durationMs: 200, audioEnded: false, text: "one")])
        // Turn 2 is queued but turn 1's stream is not completed: no audioEnded: true yet.
        #expect(tracker.tick(nowMs: 500).isEmpty)
        #expect(tracker.pendingTurnIds == [1, 2])
        #expect(tracker.activeTurnId == 1)
        #expect(tracker.markStreamCompleted(turnId: 1) == .init(
            turnId: 1,
            playedMs: 200,
            durationMs: 200,
            audioEnded: true,
            text: "one"
        ))

        // Stopping playback preserves each open turn's actual played progress instead of
        // jumping unplayed audio to duration, and cancelAllTurns must still emit terminal
        // audioEnded updates for every pending turn.
        var multi = makeTracker()
        _ = multi.setPlaybackActive(true, nowMs: 0)
        _ = multi.tick(nowMs: 100)
        let paused = multi.setPlaybackActive(false, nowMs: 100)
        #expect(paused.map(\.turnId) == [1, 2])
        #expect(paused.allSatisfy { !$0.audioEnded })
        #expect(paused[0].playedMs == 100)
        #expect(paused[1].playedMs == 0)
        let cancelled = multi.cancelAllTurns()
        #expect(cancelled.map(\.turnId) == [1, 2])
        #expect(cancelled.allSatisfy { $0.audioEnded })
        #expect(cancelled[0].playedMs == 100)
        #expect(cancelled[1].playedMs == 0)
        #expect(!multi.hasPendingTurns)
        #expect(multi.pendingTurnIds.isEmpty)

        // Queued unstarted turns also produce terminal updates so pre-seeded agent_text
        // segments close and queued turns are cleared, and the playback clock stops.
        var unstarted = makeTracker()
        let unstartedCancelled = unstarted.cancelAllTurns()
        #expect(unstartedCancelled.map(\.turnId) == [1, 2])
        #expect(unstartedCancelled.allSatisfy { $0.audioEnded })
        #expect(!unstarted.hasPendingTurns)
        #expect(unstarted.getTurnForTest(1) == nil)

        // A lost turnComplete on an open drained head cannot wedge newer queued turns forever.
        var stalled = LivePlaybackProgressTracker(openHeadStallFallbackMs: 500)
        stalled.recordChunk(turnId: 1, chunkMs: 200, nowMs: 0, text: "one")
        stalled.recordChunk(turnId: 2, chunkMs: 300, nowMs: 0, text: "two")
        _ = stalled.setPlaybackActive(true, nowMs: 0)
        #expect(stalled.tick(nowMs: 200) == [.init(turnId: 1, playedMs: 200, durationMs: 200, audioEnded: false, text: "one")])
        #expect(stalled.tick(nowMs: 499).isEmpty)
        let autoFinalized = stalled.tick(nowMs: 500)
        #expect(autoFinalized.first == .init(turnId: 1, playedMs: 200, durationMs: 200, audioEnded: true, text: "one"))
        #expect(stalled.pendingTurnIds == [2])
        // Default fallback still holds an open head before 2500ms.
        var defaultStalled = makeTracker()
        _ = defaultStalled.setPlaybackActive(true, nowMs: 0)
        _ = defaultStalled.tick(nowMs: 200)
        #expect(defaultStalled.tick(nowMs: 2_499).isEmpty)
        #expect(defaultStalled.pendingTurnIds == [1, 2])
        let defaultAuto = defaultStalled.tick(nowMs: 2_500)
        #expect(defaultAuto.first?.turnId == 1)
        #expect(defaultAuto.first?.audioEnded == true)
    }

    @Test("interruptTurn(nil) targets newest output turn with fallback to newest turn")
    func turnBufferInterruptNilTarget() {
        let buffer = LiveTurnBuffer()
        buffer.appendInput(text: "one", turnId: 1, nowMs: 10)
        buffer.appendOutput(text: "uno", turnId: 1, nowMs: 20)
        buffer.appendInput(text: "two", turnId: 2, nowMs: 30)
        buffer.appendOutput(text: "dos", turnId: 2, nowMs: 40)
        buffer.appendInput(text: "three", turnId: 3, nowMs: 50)

        buffer.interruptTurn(nil)
        #expect(buffer.getTurn(1)?.output == "uno")
        #expect(buffer.getTurn(2)?.output == "")
        #expect(buffer.getTurn(3)?.input == "three")

        // With no output turns, fallback targets the newest turn (and clears its input).
        let fallback = LiveTurnBuffer()
        fallback.appendInput(text: "first", turnId: 1, nowMs: 10)
        fallback.appendInput(text: "last", turnId: 2, nowMs: 20)
        fallback.interruptTurn(nil, clearInput: true)
        #expect(fallback.getTurn(1)?.input == "first")
        #expect(fallback.getTurn(2) == nil)
    }

    @Test("pruneStaleTurnIds prunes stuck orphaned output turns after the bounded orphan age")
    func turnBufferOrphanedOutputPrune() {
        let buffer = LiveTurnBuffer()
        buffer.appendOutput(text: "done", turnId: 1, nowMs: 1_000)
        buffer.appendInput(text: "stale", turnId: 2, nowMs: 1_000)

        // Empty-output turn prunes at maxAgeMs; output turn remains until orphan threshold.
        #expect(buffer.pruneStaleTurnIds(nowMs: 26_000, maxAgeMs: 25_000) == [2])
        #expect(buffer.getTurn(1) != nil)
        #expect(buffer.getTurn(2) == nil)
        // Orphan threshold = max(25_000 * 4, 120_000) = 120_000 -> prune at updatedAt + 120_000.
        #expect(buffer.pruneStaleTurnIds(nowMs: 120_999, maxAgeMs: 25_000).isEmpty)
        #expect(buffer.pruneStaleTurnIds(nowMs: 121_000, maxAgeMs: 25_000) == [1])
        #expect(buffer.getTurn(1) == nil)

        // A larger maxAge scales the orphan threshold above 120_000.
        let scaled = LiveTurnBuffer()
        scaled.appendOutput(text: "done", turnId: 7, nowMs: 1_000)
        #expect(scaled.pruneStaleTurnIds(nowMs: 160_999, maxAgeMs: 40_000).isEmpty)
        #expect(scaled.pruneStaleTurnIds(nowMs: 161_000, maxAgeMs: 40_000) == [7])
        let larger = LiveTurnBuffer()
        larger.appendOutput(text: "done", turnId: 8, nowMs: 1_000)
        #expect(larger.pruneStaleTurnIds(nowMs: 161_000, maxAgeMs: 50_000).isEmpty)
        #expect(larger.pruneStaleTurnIds(nowMs: 201_000, maxAgeMs: 50_000) == [8])
    }

    private func token(_ text: String, language: String? = nil, sourceLanguage: String? = nil, translationStatus: String? = nil, confidence: Double? = nil) -> SonioxStreamToken {
        SonioxStreamToken(
            text: text,
            isFinal: true,
            translationStatus: translationStatus,
            language: language,
            sourceLanguage: sourceLanguage,
            confidence: confidence
        )
    }

    @Test("Stray third-language tokens drop regardless of confidence with Estonian exemptions")
    func strayThirdLanguageTokenParity() {
        #expect(isStrayThirdLanguageNoiseToken(token("Bonjour", language: "fr", confidence: 0.99), partnerLang: .en))
        #expect(isStrayThirdLanguageNoiseToken(token("Bonjour", language: "fr"), partnerLang: .en))
        #expect(isStrayThirdLanguageNoiseToken(token("Bonjour", sourceLanguage: "fr"), partnerLang: .en))
        #expect(isStrayThirdLanguageNoiseToken(token("Bonjour", language: "", sourceLanguage: "fr"), partnerLang: .en))
        #expect(!isStrayThirdLanguageNoiseToken(token("Bonjour", language: "th", confidence: 0.01), partnerLang: .en))
        #expect(!isStrayThirdLanguageNoiseToken(token("Bonjour", language: "th", translationStatus: "translation"), partnerLang: .en))
        #expect(!isStrayThirdLanguageNoiseToken(token("สวัสดี", language: "fr"), partnerLang: .en))
        #expect(isStrayThirdLanguageNoiseToken(token("Bonjour", language: "et", confidence: 0.99), partnerLang: .en))

        // Estonian partner preserves English/Finnish Latin exemptions, still drops other tags/scripts.
        #expect(!isStrayThirdLanguageNoiseToken(token("Tere", language: "en", confidence: 0.3), partnerLang: .et))
        #expect(!isStrayThirdLanguageNoiseToken(token("Tere", language: "fi", confidence: 0.3), partnerLang: .et))
        #expect(isStrayThirdLanguageNoiseToken(token("Bonjour", language: "fr", confidence: 0.99), partnerLang: .et))
        #expect(isStrayThirdLanguageNoiseToken(token("Привет", language: "en", confidence: 0.99), partnerLang: .et))
        #expect(isStrayThirdLanguageNoiseToken(token("Привет", language: "fi", confidence: 0.99), partnerLang: .et))
        #expect(isStrayThirdLanguageNoiseToken(token("123", language: "fi"), partnerLang: .et))
    }

    @Test("Token lane classification matches TS unknown/third-language nil and Estonian exemptions")
    func tokenLaneClassificationParity() {
        #expect(classifySonioxTokenLane(token("Hello", language: "fr"), partnerLang: .en) == nil)
        #expect(classifySonioxTokenLane(token("Tere", language: "et"), partnerLang: .en) == nil)
        #expect(classifySonioxTokenLane(token("Hello", sourceLanguage: "fr"), partnerLang: .en) == nil)
        #expect(classifySonioxTokenLane(token("Hello", language: "", sourceLanguage: "fr"), partnerLang: .en) == nil)
        #expect(classifySonioxTokenLane(token("Hello"), partnerLang: .en) == .partner)
        #expect(classifySonioxTokenLane(token("Hello", language: "de"), partnerLang: .et) == nil)
        // Estonian partner exempts Latin en/fi tokens into the partner lane.
        #expect(classifySonioxTokenLane(token("Hello", language: "en"), partnerLang: .et) == .partner)
        #expect(classifySonioxTokenLane(token("Tere", language: "fi"), partnerLang: .et) == .partner)
        #expect(classifySonioxTokenLane(token("123", language: "fi"), partnerLang: .et) == nil)
        #expect(classifySonioxTokenLane(token("สวัสดี", language: "fr"), partnerLang: .en) == .th)
        #expect(classifySonioxTokenLane(token(".", language: "th"), partnerLang: .en) == .th)
        #expect(classifySonioxTokenLane(token("  ", language: "th"), partnerLang: .en) == nil)
    }

    @Test("Expanded quick replies are protected except exact-match playback echoes")
    func quickReplyVocabularyAndExactEcho() {
        let replies = [
            "โอเคเลย", "ขอบคุณนะ", "ขอบคุณครับ", "ขอบคุณค่ะ", "ครับ", "ค่ะ", "คะ",
            "จ้า", "จ๊ะ", "เปล่า", "ป่าว", "ไม่เป็นไร", "แป๊บ", "แป๊บนึง", "เดี๋ยว",
            "ไปกัน", "ไปเลย", "มาแล้ว", "เอา", "ไม่เอา", "อันนี้", "ตรงนี้", "ที่ไหน",
            "อะไร", "อะไรนะ", "ทำไม", "เมื่อไหร่", "เท่าไหร่", "กี่โมง", "หิว", "อิ่ม",
            "ร้อน", "หนาว", "เหนื่อย", "ง่วง", "รักนะ", "คิดถึง", "ไม่รู้", "รู้แล้ว",
            "เข้าใจ", "ดี", "ดีมาก", "สวย", "น่ารัก", "เก่ง", "เผ็ด", "หวาน", "เค็ม",
            "เปรี้ยว", "จริง", "เหรอ", "ไปไหม", "ไปมั้ย", "เอาไหม", "เอามั้ย",
            "สวัสดี", "ได้ครับ", "ได้ค่ะ", "ได้ไหม", "ถูกต้อง",
        ]
        for reply in replies {
            #expect(
                SonioxDuplexText.matches(SonioxDuplexText.shortQuickReply, reply),
                "reply=\(reply) should match shortQuickReply"
            )
        }

        // Exact-match quick replies are echo oscillation, not exempt listener replies.
        #expect(detectEchoOscillation(prevOutputText: "Okay", nextInputText: "okay", elapsedMs: 500))
        #expect(detectEchoOscillation(prevOutputText: "ขอบคุณครับ", nextInputText: "ขอบคุณครับ", elapsedMs: 500))
        #expect(detectEchoOscillation(prevOutputText: "Starbucks", nextInputText: "Starbucks", elapsedMs: 500))
        // Punct/case normalization still detects exact-match echoes.
        #expect(detectEchoOscillation(prevOutputText: "Okay!", nextInputText: "okay", elapsedMs: 500))
        // Non-exact quick replies remain exempt quick replies.
        #expect(!detectEchoOscillation(prevOutputText: "Where is the station?", nextInputText: "yes", elapsedMs: 500))
        #expect(!detectEchoOscillation(prevOutputText: "คุณจะไปไหน", nextInputText: "ที่ไหน", elapsedMs: 500))
    }
}

private extension LivePlaybackProgressTracker {
    /// Test-only inspection helper: whether a turn still exists in the tracker is observable
    /// through `hasPendingTurns`; this helper stays unused unless future internal state is exposed.
    func getTurnForTest(_ turnId: Int) -> Int? {
        pendingTurnIds.contains(turnId) ? turnId : nil
    }
}
