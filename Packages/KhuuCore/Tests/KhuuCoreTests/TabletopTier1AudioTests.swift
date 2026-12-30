import Foundation
import Testing
@testable import KhuuCore

private func tier1SineSamples(
    frequency: Double,
    sampleRate: Double,
    count: Int,
    amplitude: Double,
    phase: Double = 0.0
) -> [Float] {
    var samples = [Float](repeating: 0, count: count)
    let angular = 2.0 * Double.pi * frequency / sampleRate
    for index in 0..<count {
        samples[index] = Float(amplitude * sin(angular * Double(index) + phase))
    }
    return samples
}

private func tier1RMS(_ samples: [Float], range: Range<Int>? = nil) -> Double {
    let slice = range.map { samples[$0] } ?? samples[...]
    guard !slice.isEmpty else { return 0 }
    var sumSq = 0.0
    for sample in slice {
        let value = Double(sample)
        sumSq += value * value
    }
    return sqrt(sumSq / Double(slice.count))
}

private func tier1PCMData(_ samples: [Int16]) -> Data {
    var data = Data(capacity: samples.count * 2)
    for sample in samples {
        var little = sample.littleEndian
        withUnsafeBytes(of: &little) { data.append(contentsOf: $0) }
    }
    return data
}

private func tier1PCMInt16(_ data: Data) -> [Int16] {
    let count = data.count / 2
    var out = [Int16](repeating: 0, count: count)
    data.withUnsafeBytes { raw in
        for index in 0..<count {
            let value = raw.loadUnaligned(fromByteOffset: index * 2, as: Int16.self)
            out[index] = Int16(littleEndian: value)
        }
    }
    return out
}

private func tier1JSOrderedRound(_ value: Double) -> Double {
    floor(value + 0.5)
}

@Suite("Stage B PlaybackAudioConditioner")
struct StageBPlaybackAudioConditionerTests {
    @Test("160 Hz 2nd-order Butterworth HPF attenuation at 24 kHz and 0 Hz bypass")
    func highPassAttenuationAndBypass() {
        let sampleRate = 24_000.0
        let count = 24_000
        let measureStart = 4_800

        func attenuationDB(at frequency: Double) -> Double {
            var conditioner = PlaybackAudioConditioner(
                highPassCutoffHz: 160.0,
                sampleRate: sampleRate,
                limiterEnabled: false
            )
            let original = tier1SineSamples(
                frequency: frequency,
                sampleRate: sampleRate,
                count: count,
                amplitude: 0.5
            )
            var processed = original
            var applied = 0
            conditioner.processInPlace(&processed, rampTotalSamples: 0, rampSamplesApplied: &applied)
            let inputRMS = tier1RMS(original, range: measureStart..<count)
            let outputRMS = tier1RMS(processed, range: measureStart..<count)
            return 20.0 * log10(max(outputRMS, 1e-12) / max(inputRMS, 1e-12))
        }

        #expect(attenuationDB(at: 50.0) <= -19.0)
        #expect(attenuationDB(at: 100.0) <= -7.0)
        #expect(attenuationDB(at: 500.0) >= -0.6)
        #expect(attenuationDB(at: 1_000.0) >= -0.6)

        var bypass = PlaybackAudioConditioner(
            highPassCutoffHz: 0.0,
            sampleRate: sampleRate,
            limiterEnabled: false
        )
        #expect(!bypass.highPassEnabled)
        var samples = tier1SineSamples(frequency: 50.0, sampleRate: sampleRate, count: 1_024, amplitude: 0.25)
        let original = samples
        var applied = 0
        bypass.processInPlace(&samples, rampTotalSamples: 0, rampSamplesApplied: &applied)
        #expect(samples == original)
    }

    @Test("Filter and limiter state stay continuous across chunk boundaries")
    func chunkBoundaryContinuity() {
        let sampleRate = 24_000.0
        let original = tier1SineSamples(
            frequency: 220.0,
            sampleRate: sampleRate,
            count: 12_000,
            amplitude: 0.9
        )

        var whole = original
        var wholeConditioner = PlaybackAudioConditioner(
            highPassCutoffHz: 160.0,
            sampleRate: sampleRate,
            limiterEnabled: true
        )
        var wholeApplied = 0
        wholeConditioner.processInPlace(&whole, rampTotalSamples: 0, rampSamplesApplied: &wholeApplied)

        var chunked: [Float] = []
        var chunkConditioner = PlaybackAudioConditioner(
            highPassCutoffHz: 160.0,
            sampleRate: sampleRate,
            limiterEnabled: true
        )
        var chunkApplied = 0
        var offset = 0
        while offset < original.count {
            let end = min(original.count, offset + 320)
            var chunk = Array(original[offset..<end])
            chunkConditioner.processInPlace(&chunk, rampTotalSamples: 0, rampSamplesApplied: &chunkApplied)
            chunked.append(contentsOf: chunk)
            offset = end
        }
        #expect(whole.count == chunked.count)
        for index in whole.indices {
            #expect(abs(whole[index] - chunked[index]) < 1e-6)
        }
    }

    @Test("Raised-cosine 200 ms onset ramp advances seamlessly across chunks")
    func raisedCosineOnsetRampAcrossChunks() {
        var conditioner = PlaybackAudioConditioner(
            highPassCutoffHz: 0.0,
            sampleRate: 24_000.0,
            limiterEnabled: false
        )
        var applied = 0
        let totalRamp = 4_800
        var chunk1 = [Float](repeating: 1.0, count: 1_000)
        var chunk2 = [Float](repeating: 1.0, count: 2_000)
        var chunk3 = [Float](repeating: 1.0, count: 1_800)
        var after = [Float](repeating: 1.0, count: 320)

        conditioner.processInPlace(&chunk1, rampTotalSamples: totalRamp, rampSamplesApplied: &applied)
        #expect(applied == 1_000)
        #expect(abs(chunk1[0]) < 1e-6)
        conditioner.processInPlace(&chunk2, rampTotalSamples: totalRamp, rampSamplesApplied: &applied)
        #expect(applied == 3_000)
        // Global sample index 2400 sits at progress 0.5 -> raised-cosine gain 0.5.
        #expect(abs(Double(chunk2[1_400]) - 0.5) < 1e-4)
        conditioner.processInPlace(&chunk3, rampTotalSamples: totalRamp, rampSamplesApplied: &applied)
        #expect(applied == totalRamp)
        #expect(chunk3[1_799] > 0.999)
        conditioner.processInPlace(&after, rampTotalSamples: totalRamp, rampSamplesApplied: &applied)
        #expect(applied == totalRamp)
        #expect(after.allSatisfy { $0 == 1.0 })

        let ramped = chunk1 + chunk2 + chunk3
        for index in 1..<ramped.count {
            #expect(ramped[index] >= ramped[index - 1] - 1e-6)
        }
    }
}

@Suite("Stage B PlaybackTruePeakLimiter")
struct StageBPlaybackTruePeakLimiterTests {
    @Test("Zero-THD bit-linearity below -1.5 dBTP keeps unity gain")
    func bitLinearBelowCeiling() {
        var limiter = PlaybackTruePeakLimiter(
            sampleRate: 24_000.0,
            ceilingLinear: PlaybackTruePeakLimiter.defaultCeilingLinear
        )
        #expect(limiter.lookaheadSamples == 36)
        let input = tier1SineSamples(
            frequency: 1_000.0,
            sampleRate: 24_000.0,
            count: 4_800,
            amplitude: 0.5
        )
        var output = input
        limiter.processInPlace(&output)
        let latency = limiter.lookaheadSamples
        for index in 0..<latency {
            #expect(abs(output[index]) < 1e-6)
        }
        for index in latency..<output.count {
            #expect(abs(output[index] - input[index - latency]) < 1e-6)
        }
    }

    @Test("Peak and inter-sample bursts are clamped to -1.5 dBTP ceiling")
    func peakAndInterSampleLimiting() {
        let ceiling = Double(PlaybackTruePeakLimiter.defaultCeilingLinear)
        for amplitude in [1.0, 1.4125375446227544] {
            var limiter = PlaybackTruePeakLimiter()
            var samples = tier1SineSamples(
                frequency: 1_000.0,
                sampleRate: 24_000.0,
                count: 4_800,
                amplitude: amplitude
            )
            samples.append(contentsOf: [Float](repeating: 0, count: 1_200))
            limiter.processInPlace(&samples)
            let maxAbs = samples.map { abs(Double($0)) }.max() ?? 0
            #expect(maxAbs <= ceiling + 1e-5)
            #expect(maxAbs >= 0.78)
            #expect(samples.allSatisfy { $0.isFinite })
        }

        // 6 kHz at fs/4 with 45-degree phase: sample peak is 0.7778 (< ceiling), but the
        // true inter-sample peak is ~1.1 Hz tone amplitude, so the limiter must engage.
        var interSampleLimiter = PlaybackTruePeakLimiter()
        var interSample = tier1SineSamples(
            frequency: 6_000.0,
            sampleRate: 24_000.0,
            count: 4_800,
            amplitude: 1.1,
            phase: Double.pi / 4.0
        )
        interSampleLimiter.processInPlace(&interSample)
        let maxInterSampleSamplePeak = interSample.map { abs(Double($0)) }.max() ?? 0
        #expect(maxInterSampleSamplePeak <= ceiling + 1e-5)
        #expect(maxInterSampleSamplePeak < 0.74)
    }

    @Test("Exponential release recovers smoothly after a limited burst")
    func smoothReleaseRecovery() {
        var limiter = PlaybackTruePeakLimiter(
            sampleRate: 24_000.0,
            ceilingLinear: PlaybackTruePeakLimiter.defaultCeilingLinear,
            lookaheadMs: 1.5,
            releaseMs: 50.0
        )
        var input = [Float](repeating: 0.4, count: 8_000)
        for index in 0..<100 {
            input[index] = index.isMultiple(of: 2) ? 1.4 : -1.4
        }
        var output = input
        limiter.processInPlace(&output)
        let latency = limiter.lookaheadSamples
        let earlyConstant = output[(latency + 100 + 100)..<(latency + 100 + 140)]
        let lateConstant = output[(latency + 100 + 4_800)..<(latency + 100 + 4_840)]
        let earlyMean = earlyConstant.reduce(0.0) { $0 + Double($1) } / Double(earlyConstant.count)
        let lateMean = lateConstant.reduce(0.0) { $0 + Double($1) } / Double(lateConstant.count)
        #expect(earlyMean < 0.35)
        #expect(earlyMean > 0.05)
        #expect(abs(lateMean - 0.4) < 0.01)
        #expect(lateMean > earlyMean)
        var maxJump = 0.0
        for index in (latency + 101)..<(latency + 2_000) {
            maxJump = max(maxJump, abs(Double(output[index] - output[index - 1])))
        }
        #expect(maxJump < 0.05)
    }
}

@Suite("Stage B PCM helpers")
struct StageBPCMHelperTests {
    @Test("scalePCM16 applies -20 dB gain and clamps endpoints")
    func scalePCM16GainAccuracy() {
        let input = tier1PCMData([32_767, -32_768, 16_000, -16_000, 12_345, -12_345, 0, 1_000])
        let scaled = PCMCodec.scalePCM16(input, gain: 0.10)
        #expect(scaled.count == input.count)
        let values = tier1PCMInt16(scaled)
        let original = tier1PCMInt16(input)
        for (source, actual) in zip(original, values) {
            let expected = Int16(
                max(
                    -32_768.0,
                    min(32_767.0, tier1JSOrderedRound(Double(source) * 0.10))
                )
            )
            #expect(actual == expected)
        }

        let zero = PCMCodec.scalePCM16(input, gain: 0.0)
        #expect(zero.count == input.count)
        #expect(zero == Data(count: input.count))

        let negative = PCMCodec.scalePCM16(input, gain: -3.0)
        #expect(negative == Data(count: input.count))

        let boosted = tier1PCMInt16(PCMCodec.scalePCM16(tier1PCMData([30_000, -30_000]), gain: 4.0))
        #expect(boosted == [32_767, -32_768])
    }

    @Test("applyGainRampPCM16 spans a 30 ms 480-sample crossfade across two 320-sample frames")
    func gainRampAcrossTwoFrames() {
        let frame1 = tier1PCMData([Int16](repeating: 10_000, count: 320))
        let frame2 = tier1PCMData([Int16](repeating: 10_000, count: 320))
        let first = PCMCodec.applyGainRampPCM16(
            frame1,
            startGain: 1.0,
            endGain: 0.10,
            rampTotalSamples: 480,
            rampOffsetSamples: 0
        )
        #expect(first.nextOffsetSamples == 320)
        #expect(first.data.count == frame1.count)
        let firstValues = tier1PCMInt16(first.data)
        #expect(firstValues[0] == 10_000)
        #expect(abs(firstValues[240] - 5_500) <= 1)

        let second = PCMCodec.applyGainRampPCM16(
            frame2,
            startGain: 1.0,
            endGain: 0.10,
            rampTotalSamples: 480,
            rampOffsetSamples: first.nextOffsetSamples
        )
        #expect(second.nextOffsetSamples == 480)
        let secondValues = tier1PCMInt16(second.data)
        #expect(abs(Int(secondValues[0]) - Int(firstValues[319])) < 100)
        #expect(secondValues[0] < firstValues[319])
        #expect(secondValues[159] <= 1_100)
        for index in 160..<320 {
            #expect(secondValues[index] == 1_000)
        }

        let held = PCMCodec.applyGainRampPCM16(
            frame2,
            startGain: 1.0,
            endGain: 0.10,
            rampTotalSamples: 480,
            rampOffsetSamples: 480
        )
        #expect(held.nextOffsetSamples == 480)
        #expect(tier1PCMInt16(held.data).allSatisfy { $0 == 1_000 })
    }
}

@Suite("Stage B LiveSpeechGate conversational streaming")
struct StageBLiveSpeechGateStreamingTests {
    private let testPCM = tier1PCMData([Int16](repeating: 16_384, count: 320))
    private let testSilence = Data(count: 640)

    private func rawInput(
        pcm: Data? = nil,
        rms: Double,
        noiseFloor: Double = 0.001,
        processorSpeech: Bool = false,
        playbackActive: Bool = false,
        nowMs: Double,
        frameDurationMs: Double? = 20,
        sampleRate: Double = 16_000,
        whisperSafe: Bool = false,
        aecConfirmedOn: Bool = true,
        coalescePreRoll: Bool = false,
        applyBoundaryFade: Bool = false,
        config: LiveSpeechGateConfig? = nil,
        upstreamSilenceSuppressed: Bool = false,
        fullDuplexAec: Bool = false
    ) -> SpeechGateRawFrameInput {
        SpeechGateRawFrameInput(
            pcm16: pcm ?? testPCM,
            silencePCM16: testSilence,
            samplesLength: 320,
            frameRms: rms,
            noiseFloor: noiseFloor,
            isProcessorSpeech: processorSpeech,
            playbackActive: playbackActive,
            nowMs: nowMs,
            frameDurationMs: frameDurationMs,
            sampleRate: sampleRate,
            whisperSafe: whisperSafe,
            aecConfirmedOn: aecConfirmedOn,
            coalescePreRoll: coalescePreRoll,
            applyBoundaryFade: applyBoundaryFade,
            config: config,
            upstreamSilenceSuppressed: upstreamSilenceSuppressed,
            fullDuplexAec: fullDuplexAec
        )
    }

    @Test("Confirmed-AEC playback keeps a unity open stream through the 1500 ms post window without false speech")
    func playbackOpenStreamAndPostWindow() {
        let config = LiveSpeechGateConfig(
            hangoverMs: 1_900,
            playbackHangoverMs: 700,
            preRollMs: 400,
            minOnsetMs: 20,
            openStreamDuringAecPlayback: true,
            postPlaybackOpenWindowMs: 1_500,
            conversationalHoldMs: 0,
            comfortFloorGain: 0,
            comfortFloorCrossfadeMs: 30
        )
        let gate = LiveSpeechGate(initialConfig: config)
        for index in 0..<10 {
            let result = gate.evaluateRawFrame(
                rawInput(
                    rms: 0.0005,
                    playbackActive: true,
                    nowMs: Double(index) * 20,
                    fullDuplexAec: true
                )
            )
            #expect(!result.gateOpen)
            #expect(!result.isActiveSpeech)
            #expect(result.streamState == .unityPlaybackOpen)
            #expect(result.framesPCM16 == [testPCM])
        }

        // Last active playback frame was at now=180 ms; window stays open until now=1680 ms.
        for step in 10...83 {
            let nowMs = Double(step) * 20
            let result = gate.evaluateRawFrame(
                rawInput(
                    rms: 0.0005,
                    playbackActive: false,
                    nowMs: nowMs,
                    fullDuplexAec: true
                )
            )
            #expect(!result.gateOpen)
            #expect(!result.isActiveSpeech)
            #expect(result.streamState == .unityPlaybackOpen)
            #expect(result.framesPCM16 == [testPCM])
        }
        let expired = gate.evaluateRawFrame(
            rawInput(
                rms: 0.0005,
                playbackActive: false,
                nowMs: 1_680,
                fullDuplexAec: true
            )
        )
        #expect(expired.streamState == .closedSilence)
        #expect(expired.framesPCM16 == [testSilence])
        #expect(!expired.gateOpen)
    }

    @Test("Actual user speech during playback opens the gate with unitySpeech and no pre-roll burst")
    func actualSpeechDuringPlayback() {
        let config = LiveSpeechGateConfig(
            hangoverMs: 1_900,
            playbackHangoverMs: 700,
            preRollMs: 400,
            minOnsetMs: 20,
            openStreamDuringAecPlayback: true,
            postPlaybackOpenWindowMs: 1_500,
            conversationalHoldMs: 0,
            comfortFloorGain: 0
        )
        let gate = LiveSpeechGate(initialConfig: config)
        let first = gate.evaluateRawFrame(
            rawInput(
                rms: 0.08,
                processorSpeech: true,
                playbackActive: true,
                nowMs: 0,
                fullDuplexAec: true
            )
        )
        #expect(!first.gateOpen)
        #expect(!first.isActiveSpeech)
        #expect(first.streamState == .unityPlaybackOpen)
        #expect(first.framesPCM16 == [testPCM])
        let second = gate.evaluateRawFrame(
            rawInput(
                rms: 0.08,
                processorSpeech: true,
                playbackActive: true,
                nowMs: 20,
                fullDuplexAec: true
            )
        )
        #expect(second.gateOpen)
        #expect(second.isActiveSpeech)
        #expect(second.streamState == .unitySpeech)
        #expect(second.framesPCM16 == [testPCM])

        // Speech during the post-playback window also opens directly without pre-roll debt.
        let postGate = LiveSpeechGate(initialConfig: config)
        _ = postGate.evaluateRawFrame(
            rawInput(rms: 0.0005, playbackActive: true, nowMs: 0, fullDuplexAec: true)
        )
        let postIdle = postGate.evaluateRawFrame(
            rawInput(rms: 0.0005, playbackActive: false, nowMs: 40, fullDuplexAec: true)
        )
        #expect(postIdle.streamState == .unityPlaybackOpen)
        let speech = postGate.evaluateRawFrame(
            rawInput(
                rms: 0.08,
                processorSpeech: true,
                playbackActive: false,
                nowMs: 60,
                fullDuplexAec: true
            )
        )
        #expect(speech.gateOpen)
        #expect(speech.isActiveSpeech)
        #expect(speech.streamState == .unitySpeech)
        #expect(speech.framesPCM16 == [testPCM])
    }

    @Test("13.5 s conversational hold transitions through a 30 ms cosine crossfade to the 0.10x comfort floor")
    func conversationalHoldCrossfadeAndComfortFloor() {
        let config = LiveSpeechGateConfig(
            hangoverMs: 1_900,
            preRollMs: 400,
            minOnsetMs: 20,
            openStreamDuringAecPlayback: false,
            conversationalHoldMs: 13_500,
            comfortFloorGain: 0.10,
            comfortFloorCrossfadeMs: 30
        )
        let gate = LiveSpeechGate(initialConfig: config)
        let opened = gate.evaluateRawFrame(
            rawInput(rms: 0.08, processorSpeech: true, nowMs: 0)
        )
        #expect(opened.gateOpen)
        #expect(opened.isActiveSpeech)
        #expect(opened.streamState == .unitySpeech)

        var holdFrames = 0
        for index in 1...675 {
            let result = gate.evaluateRawFrame(
                rawInput(rms: 0.0004, nowMs: Double(index) * 20)
            )
            if index == 1 {
                #expect(result.gateOpen)
                #expect(!result.isActiveSpeech)
                #expect(result.streamState == .unitySpeech)
                #expect(result.framesPCM16 == [testPCM])
            }
            if result.streamState == .unityConversationalHold {
                holdFrames += 1
                #expect(!result.gateOpen)
                #expect(!result.isActiveSpeech)
                #expect(result.framesPCM16 == [testPCM])
            }
            if index == 675 {
                #expect(result.streamState == .comfortCrossfade)
                #expect(!result.gateOpen)
                #expect(!result.isActiveSpeech)
                #expect(result.framesPCM16.count == 1)
                #expect(result.framesPCM16[0] != testPCM)
                #expect(tier1PCMInt16(result.framesPCM16[0])[0] == 16_384)
            }
        }
        #expect(holdFrames == 580)

        let secondCrossfade = gate.evaluateRawFrame(
            rawInput(rms: 0.0004, nowMs: 676 * 20)
        )
        #expect(secondCrossfade.streamState == .comfortCrossfade)
        let floorFrame = gate.evaluateRawFrame(
            rawInput(rms: 0.0004, nowMs: 677 * 20)
        )
        #expect(floorFrame.streamState == .comfortFloor)
        #expect(floorFrame.gateOpen == false)
        #expect(floorFrame.framesPCM16.count == 1)
        let floorValues = tier1PCMInt16(floorFrame.framesPCM16[0])
        #expect(floorValues.count == 320)
        let inputRMS = Double(16_384)
        let floorRMS = sqrt(floorValues.reduce(0.0) { $0 + Double($1) * Double($1) } / 320.0)
        #expect(floorRMS > 0)
        #expect(abs(floorRMS / inputRMS - 0.10) < 0.005)
    }

    @Test("Speech during conversational hold transitions directly to unitySpeech")
    func speechDuringHold() {
        let config = LiveSpeechGateConfig(
            hangoverMs: 100,
            preRollMs: 0,
            minOnsetMs: 20,
            conversationalHoldMs: 13_500,
            comfortFloorGain: 0.10,
            comfortFloorCrossfadeMs: 30
        )
        let gate = LiveSpeechGate(initialConfig: config)
        _ = gate.evaluateRawFrame(rawInput(rms: 0.08, processorSpeech: true, nowMs: 0))
        var enteredHold = false
        var now = 20.0
        while now <= 500.0 {
            let result = gate.evaluateRawFrame(rawInput(rms: 0.0004, nowMs: now))
            if result.streamState == .unityConversationalHold {
                enteredHold = true
                break
            }
            now += 20
        }
        #expect(enteredHold)
        let resumed = gate.evaluateRawFrame(
            rawInput(rms: 0.08, processorSpeech: true, nowMs: now + 20)
        )
        #expect(resumed.gateOpen)
        #expect(resumed.isActiveSpeech)
        #expect(resumed.streamState == .unitySpeech)
        #expect(resumed.framesPCM16 == [testPCM])
    }

    @Test("Post-playback window expiry starts a full conversational hold")
    func postPlaybackWindowExpiryEntersHold() {
        let config = LiveSpeechGateConfig(
            hangoverMs: 1_900,
            preRollMs: 0,
            minOnsetMs: 20,
            openStreamDuringAecPlayback: true,
            postPlaybackOpenWindowMs: 1_500,
            conversationalHoldMs: 1_000,
            comfortFloorGain: 0.10,
            comfortFloorCrossfadeMs: 30
        )
        let gate = LiveSpeechGate(initialConfig: config)
        let playback = gate.evaluateRawFrame(
            rawInput(rms: 0.0005, playbackActive: true, nowMs: 0, fullDuplexAec: true)
        )
        #expect(playback.streamState == .unityPlaybackOpen)
        let stillOpen = gate.evaluateRawFrame(
            rawInput(rms: 0.0005, playbackActive: false, nowMs: 1_480, fullDuplexAec: true)
        )
        #expect(stillOpen.streamState == .unityPlaybackOpen)
        #expect(stillOpen.framesPCM16 == [testPCM])
        let expired = gate.evaluateRawFrame(
            rawInput(rms: 0.0005, playbackActive: false, nowMs: 1_500, fullDuplexAec: true)
        )
        #expect(expired.streamState == .unityConversationalHold)
        #expect(expired.framesPCM16 == [testPCM])
        #expect(!expired.gateOpen)
        #expect(!expired.isActiveSpeech)
    }

    @Test("Waking from comfort floor during deep-idle pause flushes 400 ms pre-roll with zero clock debt")
    func wakeFromComfortFloorDeepIdlePause() {
        let config = LiveSpeechGateConfig(
            hangoverMs: 0,
            preRollMs: 400,
            minOnsetMs: 20,
            openStreamDuringAecPlayback: false,
            conversationalHoldMs: 0,
            comfortFloorGain: 0.10,
            comfortFloorCrossfadeMs: 30
        )
        let gate = LiveSpeechGate(initialConfig: config)
        let opened = gate.evaluateRawFrame(
            rawInput(rms: 0.08, processorSpeech: true, nowMs: 0)
        )
        #expect(opened.gateOpen)
        #expect(opened.streamState == .unitySpeech)

        let crossfade1 = gate.evaluateRawFrame(rawInput(rms: 0.0004, nowMs: 20))
        #expect(crossfade1.streamState == .comfortCrossfade)
        let crossfade2 = gate.evaluateRawFrame(rawInput(rms: 0.0004, nowMs: 40))
        #expect(crossfade2.streamState == .comfortCrossfade)
        let floor = gate.evaluateRawFrame(rawInput(rms: 0.0004, nowMs: 60))
        #expect(floor.streamState == .comfortFloor)
        #expect(floor.framesPCM16.count == 1)
        #expect(floor.framesPCM16[0] != testPCM)
        #expect(floor.framesPCM16[0] != testSilence)

        for index in 0..<20 {
            let result = gate.evaluateRawFrame(
                rawInput(
                    rms: 0.0004,
                    nowMs: 80 + Double(index) * 20,
                    upstreamSilenceSuppressed: true
                )
            )
            #expect(result.streamState == .comfortFloor)
            #expect(!result.gateOpen)
            #expect(result.framesPCM16.count == 1)
        }

        let wake = gate.evaluateRawFrame(
            rawInput(
                rms: 0.08,
                processorSpeech: true,
                nowMs: 480,
                upstreamSilenceSuppressed: false
            )
        )
        #expect(wake.gateOpen)
        #expect(wake.isActiveSpeech)
        #expect(wake.streamState == .unitySpeech)
        #expect(wake.framesPCM16.count == 21)
        #expect(wake.framesPCM16.allSatisfy { $0 == testPCM })

        // Zero clock debt: the very next closed frame is emitted (not skipped).
        let next = gate.evaluateRawFrame(
            rawInput(rms: 0.0004, nowMs: 500, upstreamSilenceSuppressed: false)
        )
        #expect(!next.gateOpen)
        #expect(next.streamState == .comfortCrossfade)
        #expect(!next.framesPCM16.isEmpty)
    }

    @Test("Legacy Stage A mode with nil or zero comfort floor preserves hard-zero silence")
    func legacyStageAModePreserved() {
        for floorGain in [Double?.none, 0.0] {
            let config = LiveSpeechGateConfig(
                hangoverMs: 0,
                preRollMs: 0,
                minOnsetMs: 20,
                conversationalHoldMs: 0,
                comfortFloorGain: floorGain
            )
            let gate = LiveSpeechGate(initialConfig: config)
            let idle = gate.evaluateRawFrame(rawInput(rms: 0.0004, nowMs: 0))
            #expect(!idle.gateOpen)
            #expect(idle.streamState == .closedSilence)
            #expect(idle.framesPCM16 == [testSilence])

            let opened = gate.evaluateRawFrame(
                rawInput(rms: 0.08, processorSpeech: true, nowMs: 20)
            )
            #expect(opened.gateOpen)
            let closed = gate.evaluateRawFrame(rawInput(rms: 0.0004, nowMs: 40))
            #expect(!closed.gateOpen)
            #expect(closed.streamState == .closedSilence)
            #expect(closed.framesPCM16 == [testSilence])
        }
    }
}

@Suite("Stage B AdaptiveEchoShield non-AEC fallback")
struct StageBAdaptiveEchoShieldTests {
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

    @Test("Non-AEC default decay floor widens to 550 ms and route-widened to 680 ms")
    func nonAecDefaultFloors() {
        #expect(AdaptiveEchoShield.nonAecDecayMinDefaultMs == 550)
        #expect(AdaptiveEchoShield.routeWidenedNonAecDecayMinDefaultMs == 680)
        #expect(AdaptiveEchoShield.decayMinDefaultMs == 360)
        #expect(AdaptiveEchoShield.routeWidenedDecayMinDefaultMs == 540)
        #expect(AdaptiveEchoShield.postPlaybackGateDefaultMs == 360)

        let justBelow = AdaptiveEchoShield()
        let belowInput = echoInput(nowMs: 1_549)
        for _ in 0..<5 {
            #expect(justBelow.evaluate(belowInput).reason == .decayTail)
        }
        let atFloor = AdaptiveEchoShield()
        let floorInput = echoInput(nowMs: 1_550)
        #expect(atFloor.evaluate(floorInput).shielded)
        #expect(atFloor.evaluate(floorInput).shielded)
        let opened = atFloor.evaluate(floorInput)
        #expect(!opened.shielded)
        #expect(opened.justReopened)

        let routeBelow = AdaptiveEchoShield(
            initialConfig: AdaptiveEchoShieldConfig(decayMinMs: 540)
        )
        let routeBelowInput = echoInput(nowMs: 1_679)
        for _ in 0..<5 {
            #expect(routeBelow.evaluate(routeBelowInput).reason == .decayTail)
        }
        let routeAtFloor = AdaptiveEchoShield(
            initialConfig: AdaptiveEchoShieldConfig(decayMinMs: 540)
        )
        let routeFloorInput = echoInput(nowMs: 1_680)
        #expect(routeAtFloor.evaluate(routeFloorInput).shielded)
        #expect(routeAtFloor.evaluate(routeFloorInput).shielded)
        let routeOpened = routeAtFloor.evaluate(routeFloorInput)
        #expect(!routeOpened.shielded)
        #expect(routeOpened.justReopened)
    }

    @Test("AEC-confirmed floor stays 220 ms and custom decay floors stay intact")
    func aecConfirmedAndCustomOverrides() {
        let aec = AdaptiveEchoShield()
        let aecInput = echoInput(nowMs: 1_220, aecConfirmedOn: true)
        #expect(aec.evaluate(aecInput).shielded)
        #expect(aec.evaluate(aecInput).shielded)
        let aecOpened = aec.evaluate(aecInput)
        #expect(!aecOpened.shielded)
        #expect(aecOpened.justReopened)

        let customShort = AdaptiveEchoShield(
            initialConfig: AdaptiveEchoShieldConfig(decayMinMs: 450)
        )
        let shortInput = echoInput(nowMs: 1_450)
        #expect(customShort.evaluate(shortInput).shielded)
        #expect(customShort.evaluate(shortInput).shielded)
        let shortOpened = customShort.evaluate(shortInput)
        #expect(!shortOpened.shielded)
        #expect(shortOpened.justReopened)

        let customLong = AdaptiveEchoShield(
            initialConfig: AdaptiveEchoShieldConfig(decayMinMs: 700)
        )
        let longInput = echoInput(nowMs: 1_600)
        for _ in 0..<5 {
            #expect(customLong.evaluate(longInput).reason == .decayTail)
        }
    }

    @Test("disarmPostPlaybackGate disarms immediately when new TTS arrives")
    func disarmIsImmediate() {
        let shield = AdaptiveEchoShield()
        let first = echoInput(nowMs: 1_300, playbackEndedAtMs: 1_000)
        #expect(shield.evaluate(first).reason == .decayTail)
        shield.disarmPostPlaybackGate(playbackEndedAtMs: 1_000)
        let disarmed = shield.evaluate(first)
        #expect(!disarmed.shielded)
        #expect(disarmed.reason == .open)
        #expect(!disarmed.justReopened)

        let newTTS = echoInput(nowMs: 1_400, playbackEndedAtMs: 1_200)
        #expect(shield.evaluate(newTTS).reason == .decayTail)
        shield.disarmPostPlaybackGate(playbackEndedAtMs: 1_200)
        let newDisarmed = shield.evaluate(newTTS)
        #expect(!newDisarmed.shielded)
        #expect(newDisarmed.reason == .open)
    }
}

@Suite("Stage B SpeakerPitchEstimator T1.4 parity")
struct StageBSpeakerPitchEstimatorTests {
    private func sinePCM16(
        frequency: Double,
        sampleRate: Double,
        seconds: Double,
        rms: Double
    ) -> Data {
        let count = Int(sampleRate * seconds)
        let amplitude = rms * sqrt(2.0)
        var samples = [Int16](repeating: 0, count: count)
        for index in 0..<count {
            let value = amplitude * sin(2.0 * Double.pi * frequency * Double(index) / sampleRate)
            let scaled = value * 32_768.0
            samples[index] = Int16(max(-32_767.0, min(32_767.0, scaled.rounded())))
        }
        return tier1PCMData(samples)
    }

    @Test("Tracks -46 dBFS and -48 dBFS male and female voiced signals within 3 Hz")
    func tracksSoftVoicedSignals() {
        let cases: [(frequency: Double, rms: Double)] = [
            (120.0, 0.0050),
            (220.0, 0.0050),
            (120.0, 0.0040),
            (220.0, 0.0040),
        ]
        for item in cases {
            let pcm = sinePCM16(
                frequency: item.frequency,
                sampleRate: 16_000.0,
                seconds: 1.0,
                rms: item.rms
            )
            let pitch = SpeakerPitchEstimator.estimateSpeakerPitchHz(
                pcm16: pcm,
                sampleRate: 16_000.0
            )
            #expect(pitch != nil, "freq=\(item.frequency) rms=\(item.rms)")
            if let pitch {
                #expect(abs(pitch - item.frequency) < 3.0, "pitch=\(pitch) expected=\(item.frequency)")
            }
        }
    }

    @Test("Rejects sub-0.0035 RMS voiced signals and white noise under strict CMND threshold")
    func rejectsSubThresholdAndNoise() {
        let subFloorPCM = sinePCM16(
            frequency: 150.0,
            sampleRate: 16_000.0,
            seconds: 0.5,
            rms: 0.0033
        )
        #expect(
            SpeakerPitchEstimator.estimateSpeakerPitchHz(
                pcm16: subFloorPCM,
                sampleRate: 16_000.0
            ) == nil
        )

        let veryLowPCM = sinePCM16(
            frequency: 150.0,
            sampleRate: 16_000.0,
            seconds: 0.5,
            rms: 0.0020
        )
        #expect(
            SpeakerPitchEstimator.estimateSpeakerPitchHz(
                pcm16: veryLowPCM,
                sampleRate: 16_000.0
            ) == nil
        )

        var seed: UInt64 = 0x9E37_79B9_7F4A_7C15
        var noise = [Int16](repeating: 0, count: 16_000)
        for index in noise.indices {
            seed = seed &* 6_364_136_223_846_793_005 &+ 1_442_695_040_888_963_407
            let unit = Double(seed >> 11) / Double(1 << 53) * 2.0 - 1.0
            noise[index] = Int16(max(-32_767.0, min(32_767.0, (unit * 0.05 * 32_768.0).rounded())))
        }
        let noisePCM = tier1PCMData(noise)
        #expect(
            SpeakerPitchEstimator.estimateSpeakerPitchHz(
                pcm16: noisePCM,
                sampleRate: 16_000.0
            ) == nil
        )
    }
}

@Suite("Stage B DevSettings models")
struct StageBDevSettingsModelTests {
    @Test("ClientDevConfig Stage B defaults, legacy JSON, round-trip, and clamping")
    func clientDevConfigStageBFields() throws {
        let defaults = ClientDevConfig()
        #expect(defaults.outputBusGain == 0.88)
        #expect(defaults.idleSilencePauseMs == 30_000)
        #expect(defaults.playbackHighPassCutoffHz == 160)
        #expect(defaults.playbackPeakLimiterEnabled == true)
        #expect(defaults.vpioColdStartOnsetRampMs == 200)
        #expect(defaults.openStreamDuringAecPlayback == true)
        #expect(defaults.conversationalHoldMs == 13_500)
        #expect(defaults.comfortFloorGain == 0.10)

        let legacy = try JSONDecoder().decode(ClientDevConfig.self, from: Data("{}".utf8))
        #expect(legacy == defaults)

        var custom = ClientDevConfig()
        custom.outputBusGain = 0.75
        custom.idleSilencePauseMs = 12_345
        custom.playbackHighPassCutoffHz = 120
        custom.playbackPeakLimiterEnabled = false
        custom.vpioColdStartOnsetRampMs = 150
        custom.openStreamDuringAecPlayback = false
        custom.conversationalHoldMs = 9_000
        custom.comfortFloorGain = 0.2
        let encoded = try JSONEncoder().encode(custom)
        let decoded = try JSONDecoder().decode(ClientDevConfig.self, from: encoded)
        #expect(decoded == custom)

        let clamped = try JSONDecoder().decode(
            ClientDevConfig.self,
            from: Data(
                #"{"playbackHighPassCutoffHz":999,"vpioColdStartOnsetRampMs":-50,"conversationalHoldMs":99999,"comfortFloorGain":2.0}"#
                    .utf8
            )
        )
        #expect(clamped.playbackHighPassCutoffHz == 250)
        #expect(clamped.vpioColdStartOnsetRampMs == 0)
        #expect(clamped.conversationalHoldMs == 30_000)
        #expect(clamped.comfortFloorGain == 0.5)

        let clampedLow = try JSONDecoder().decode(
            ClientDevConfig.self,
            from: Data(
                #"{"playbackHighPassCutoffHz":-25,"comfortFloorGain":-1.0}"#.utf8
            )
        )
        #expect(clampedLow.playbackHighPassCutoffHz == 0)
        #expect(clampedLow.comfortFloorGain == 0.0)
    }

    @Test("ServerDevConfig agentTextLookaheadMs defaults to 700 and round-trips")
    func serverDevConfigAgentLookahead() throws {
        #expect(ServerDevConfig.defaultAgentTextLookaheadMs == 700)
        let empty = try JSONDecoder().decode(ServerDevConfig.self, from: Data("{}".utf8))
        #expect(empty.agentTextLookaheadMs == nil)
        #expect(empty.isEmpty)

        var config = ServerDevConfig()
        config.agentTextLookaheadMs = 900
        #expect(!config.isEmpty)
        let data = try JSONEncoder().encode(config)
        let object = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        #expect(object["agentTextLookaheadMs"] as? Int == 900)
        let decoded = try JSONDecoder().decode(ServerDevConfig.self, from: data)
        #expect(decoded == config)
        #expect(decoded.agentTextLookaheadMs == 900)
    }
}
