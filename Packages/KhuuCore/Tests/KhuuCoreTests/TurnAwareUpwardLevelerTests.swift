import Foundation
import Testing
@testable import KhuuCore

private func levelerSine(
    amplitude: Double,
    count: Int,
    frequency: Double = 440.0,
    sampleRate: Double = 16_000.0
) -> [Float] {
    var samples = [Float](repeating: 0, count: count)
    let angular = 2.0 * Double.pi * frequency / sampleRate
    for i in 0..<count {
        samples[i] = Float(amplitude * sin(angular * Double(i)))
    }
    return samples
}

private func levelerRMS(_ samples: [Float]) -> Double {
    guard !samples.isEmpty else { return 0 }
    var sumSq = 0.0
    for sample in samples {
        let value = Double(sample)
        sumSq += value * value
    }
    return sqrt(sumSq / Double(samples.count))
}

private func levelerPCM16(_ samples: [Float]) -> Data {
    PCMCodec.encodeFloat32ToInt16DataWithMetrics(samples).pcm16
}

@Suite("T2.3 Turn-Aware Upward Leveler")
struct TurnAwareUpwardLevelerTests {

    @Test("Rule 1: loud near-field speech stays at exact 1.0x and bits are untouched")
    func rule1UnityOnNearFieldSpeech() {
        let config = TurnAwareUpwardLevelerConfig()
        var leveler = TurnAwareUpwardLeveler(config: config)

        // computeBoundedTargetGain returns unity at -16 dBFS and -26 dBFS.
        #expect(leveler.computeBoundedTargetGain(rms: 0.158, noiseFloor: 0.001) == 1.0)
        #expect(leveler.computeBoundedTargetGain(rms: 0.050, noiseFloor: 0.001) == 1.0)
        #expect(leveler.computeBoundedTargetGain(rms: 0.045, noiseFloor: 0.001) == 1.0)
        // Invalid RMS also returns unity.
        #expect(leveler.computeBoundedTargetGain(rms: 0.0, noiseFloor: 0.001) == 1.0)
        #expect(leveler.computeBoundedTargetGain(rms: .nan, noiseFloor: 0.001) == 1.0)

        // Feed loud near-field frames: gain remains exactly 1.0x.
        for _ in 0..<100 {
            let gain = leveler.stepGain(
                rms: 0.158,
                sileroSpeechProb: 0.95,
                noiseFloor: 0.001,
                frameDurationMs: 20.0,
                isPlaybackActive: false,
                isImpulseClamped: false
            )
            #expect(gain == 1.0)
        }
        #expect(leveler.currentGainLinear == 1.0)
        #expect(leveler.currentGainDb == 0.0)

        // Loud PCM frame passes through bit-exact with 0.0 dB applied.
        let loudSamples = levelerSine(amplitude: 0.158 * sqrt(2.0), count: 320)
        let loudPCM = levelerPCM16(loudSamples)
        let result = leveler.applyToPCM16LE(loudPCM)
        #expect(result.pcm16LE == loudPCM)
        #expect(result.appliedGainDb == 0.0)

        // Also check -26 dBFS directly on float samples.
        var nearField = levelerSine(amplitude: 0.050 * sqrt(2.0), count: 320)
        let original = nearField
        let appliedDb = leveler.applyInPlace(&nearField)
        #expect(appliedDb == 0.0)
        #expect(nearField == original)

        // An immediate soft turn after loud speech is never ducked below 1.0x.
        let afterLoud = leveler.stepGain(
            rms: 0.00631,
            sileroSpeechProb: 0.9,
            noiseFloor: 0.00158,
            frameDurationMs: 20.0,
            isPlaybackActive: false,
            isImpulseClamped: false
        )
        #expect(afterLoud >= 1.0)
        #expect(leveler.computeBoundedTargetGain(rms: 0.00631, noiseFloor: 0.00158) >= 1.0)

        // Even with a soft frame right after loud speech, applied gain is never negative.
        var soft = levelerSine(amplitude: 0.00631 * sqrt(2.0), count: 320)
        let softDb = leveler.applyInPlace(&soft)
        #expect(softDb >= 0.0)
    }

    @Test("Rule 2: boost is capped by +12 dB, SNR multiplier, and -34 dBFS lifted-noise ceiling")
    func rule2SNRAndNoiseCeilings() {
        let leveler = TurnAwareUpwardLeveler()

        // Soft -44 dBFS speech in -56 dBFS quiet noise: desired 6.34x capped at 4.0x (+12 dB).
        let quietBoost = leveler.computeBoundedTargetGain(rms: 0.00631, noiseFloor: 0.00158)
        #expect(abs(quietBoost - 4.0) < 1e-6)
        #expect(abs(20.0 * log10(quietBoost) - 12.0412) < 0.05)

        // -50 dBFS cafe noise: capped at 1.8 * rms / floor = 3.594x (+11.1 dB).
        let cafeGain = leveler.computeBoundedTargetGain(rms: 0.00631, noiseFloor: 0.00316)
        let cafeSNRCap = 1.8 * (0.00631 / 0.00316)
        #expect(cafeGain <= cafeSNRCap + 1e-9)
        #expect(abs(cafeGain - cafeSNRCap) < 1e-6)
        #expect(abs(20.0 * log10(cafeGain) - 11.11) < 0.1)
        #expect(0.00316 * cafeGain <= 0.020)

        // Heavy -36 dBFS noise: SNR cap is below 1, so gain clamps to unity and noise
        // is never lifted above -34 dBFS.
        let heavyGain = leveler.computeBoundedTargetGain(rms: 0.00631, noiseFloor: 0.0158)
        #expect(heavyGain == 1.0)
        #expect(0.0158 * heavyGain <= 0.020)

        // Unique noise ceiling case: gain > 1 but noise cap binds to keep floor <= 0.020.
        let noiseBoundGain = leveler.computeBoundedTargetGain(rms: 0.015, noiseFloor: 0.012)
        let snrBound = 1.8 * (0.015 / 0.012)
        let noiseBound = 0.020 / 0.012
        #expect(noiseBound < snrBound)
        #expect(abs(noiseBoundGain - noiseBound) < 1e-6)
        #expect(0.012 * noiseBoundGain <= 0.020 + 1e-12)

        // Invalid noise floor falls back to the safe floor and still caps gain.
        let fallbackGain = leveler.computeBoundedTargetGain(rms: 0.00631, noiseFloor: 0.0)
        #expect(fallbackGain >= 1.0)
        #expect(fallbackGain <= 4.0)
    }

    @Test("Rule 3: pre-roll initialization lifts frame 1 immediately after 300 ms non-speech")
    func rule3PreRollTurnInitialization() {
        var leveler = TurnAwareUpwardLeveler()

        // Accumulate 300 ms of non-speech.
        for _ in 0..<15 {
            _ = leveler.stepGain(
                rms: 0.0015,
                sileroSpeechProb: 0.05,
                noiseFloor: 0.00158,
                frameDurationMs: 20.0,
                isPlaybackActive: false,
                isImpulseClamped: false
            )
        }
        #expect(leveler.continuousNonSpeechMs >= 300.0)

        let observations = (0..<8).map { _ in
            LevelerFrameObservation(
                rms: 0.00631,
                sileroSpeechProb: 0.9,
                noiseFloor: 0.00158,
                isImpulseClamped: false
            )
        }
        let initialized = leveler.initializeTurnFromPreRoll(observations, isPlaybackActive: false)
        #expect(initialized > 3.16)
        #expect(20.0 * log10(initialized) >= 10.0)
        #expect(abs(initialized - 4.0) < 1e-6)
        #expect(leveler.continuousNonSpeechMs == 0.0)
        #expect(abs(leveler.currentGainLinear - initialized) < 1e-12)

        // First flushed pre-roll syllable arrives at steady gain from sample 0 (no attack ramp).
        var firstFrame = levelerSine(amplitude: 0.00631 * sqrt(2.0), count: 320)
        let originalFirstFrame = firstFrame
        _ = leveler.applyInPlace(&firstFrame)
        let expectedFirst = Double(originalFirstFrame[0]) * 4.0
        #expect(abs(Double(firstFrame[0]) - expectedFirst) < 1e-4)
        let boostedRMS = levelerRMS(firstFrame)
        let originalRMS = levelerRMS(originalFirstFrame)
        #expect(boostedRMS / originalRMS > 3.9)

        // Pre-roll initialization is skipped during playback.
        var duringPlayback = TurnAwareUpwardLeveler()
        duringPlayback.continuousNonSpeechMs = 300.0
        let avoided = duringPlayback.initializeTurnFromPreRoll(observations, isPlaybackActive: true)
        #expect(avoided == 1.0)
        #expect(duringPlayback.continuousNonSpeechMs == 300.0)

        // Pre-roll initialization is skipped when the non-speech gap is < 250 ms.
        var tooSoon = TurnAwareUpwardLeveler()
        tooSoon.continuousNonSpeechMs = 200.0
        let notYet = tooSoon.initializeTurnFromPreRoll(observations, isPlaybackActive: false)
        #expect(notYet == 1.0)

        // Impulse-clamped and unvoiced frames are excluded; no voiced frames means no init.
        var unvoicedOnly = TurnAwareUpwardLeveler()
        unvoicedOnly.continuousNonSpeechMs = 300.0
        let rejected = [
            LevelerFrameObservation(rms: 0.00631, sileroSpeechProb: 0.9, noiseFloor: 0.00158, isImpulseClamped: true),
            LevelerFrameObservation(rms: 0.00631, sileroSpeechProb: 0.1, noiseFloor: 0.00158, isImpulseClamped: false),
        ]
        let unchanged = unvoicedOnly.initializeTurnFromPreRoll(rejected, isPlaybackActive: false)
        #expect(unchanged == 1.0)
    }

    @Test("Rule 4: pause freezes boost and relaxes toward unity with 2.5 s tau")
    func rule4PauseHoldsAndRelaxes() {
        var leveler = TurnAwareUpwardLeveler()
        leveler.continuousNonSpeechMs = 300.0
        let observations = [LevelerFrameObservation(
            rms: 0.00631,
            sileroSpeechProb: 0.9,
            noiseFloor: 0.00158
        )]
        let startGain = leveler.initializeTurnFromPreRoll(observations, isPlaybackActive: false)
        #expect(abs(startGain - 4.0) < 1e-6)

        var previousGain = startGain
        var previousDb = leveler.currentGainDb
        // 2 seconds of pause (100 x 20 ms) in -48 dBFS noise (0.00398 RMS).
        for _ in 0..<100 {
            let gain = leveler.stepGain(
                rms: 0.00398,
                sileroSpeechProb: 0.05,
                noiseFloor: 0.00398,
                frameDurationMs: 20.0,
                isPlaybackActive: false,
                isImpulseClamped: false
            )
            #expect(gain <= previousGain + 1e-12)
            #expect(leveler.currentGainDb <= previousDb + 1e-9)
            previousGain = gain
            previousDb = leveler.currentGainDb
        }

        // Expected after 2 s: 1 + 3 * exp(-2 / 2.5) ~= 2.348.
        let expected = 1.0 + 3.0 * exp(-2.0 / 2.5)
        #expect(abs(leveler.currentGainLinear - expected) < 0.05)
        #expect(leveler.continuousNonSpeechMs >= 2_000.0)

        // Far fewer seconds would leave more gain; no noise pumping occurred because every
        // step monotonically decreased. Continue to confirm asymptotic approach to 1.0x.
        for _ in 0..<2_000 {
            _ = leveler.stepGain(
                rms: 0.00398,
                sileroSpeechProb: 0.05,
                noiseFloor: 0.00398,
                frameDurationMs: 20.0,
                isPlaybackActive: false,
                isImpulseClamped: false
            )
        }
        #expect(leveler.currentGainLinear < 1.001)
        #expect(leveler.currentGainLinear >= 1.0)
    }

    @Test("Rule 4: slow upward drift preserves syllable contour; 150 ms downward step-down")
    func rule4SlowUpwardAndDownwardBallistics() {
        var leveler = TurnAwareUpwardLeveler()
        // Initialize steady gain at 2.0x (soft -34 dBFS with quiet noise: 0.040 / 0.020 = 2.0).
        leveler.continuousNonSpeechMs = 300.0
        let initObs = [LevelerFrameObservation(
            rms: 0.020,
            sileroSpeechProb: 0.9,
            noiseFloor: 0.001
        )]
        let startGain = leveler.initializeTurnFromPreRoll(initObs, isPlaybackActive: false)
        #expect(abs(startGain - 2.0) < 1e-6)
        let startDb = leveler.currentGainDb

        // 100 ms active speech whose bounded target is 4.0x: upward drift must stay < 1 dB.
        for _ in 0..<5 {
            _ = leveler.stepGain(
                rms: 0.00631,
                sileroSpeechProb: 0.8,
                noiseFloor: 0.00158,
                frameDurationMs: 20.0,
                isPlaybackActive: false,
                isImpulseClamped: false
            )
        }
        let driftDb = leveler.currentGainDb - startDb
        #expect(driftDb > 0.0)
        #expect(driftDb < 1.0)
        let expectedGain = 2.0 + (4.0 - 2.0) * (1.0 - exp(-100.0 / 1_000.0))
        #expect(abs(leveler.currentGainLinear - expectedGain) < 0.01)

        // Loud near-talker interruption (RMS 0.15) targets unity with 150 ms tau downward.
        let beforeStepDown = leveler.currentGainLinear
        _ = leveler.stepGain(
            rms: 0.15,
            sileroSpeechProb: 0.9,
            noiseFloor: 0.00158,
            frameDurationMs: 150.0,
            isPlaybackActive: false,
            isImpulseClamped: false
        )
        let expectedDown = 1.0 + (beforeStepDown - 1.0) * exp(-150.0 / 150.0)
        #expect(abs(leveler.currentGainLinear - expectedDown) < 0.01)
        #expect(leveler.currentGainLinear < beforeStepDown)
        #expect(leveler.currentGainLinear >= 1.0)

        // Downward step reaches unity and never overshoots below 1.0x.
        for _ in 0..<200 {
            _ = leveler.stepGain(
                rms: 0.15,
                sileroSpeechProb: 0.9,
                noiseFloor: 0.00158,
                frameDurationMs: 20.0,
                isPlaybackActive: false,
                isImpulseClamped: false
            )
        }
        #expect(abs(leveler.currentGainLinear - 1.0) < 0.001)
    }

    @Test("Rule 4: playback, impulse clamp, and hysteresis never increase upward gain")
    func rule4GatesHoldGain() {
        let base = TurnAwareUpwardLeveler()

        var playback = base
        for _ in 0..<50 {
            let gain = playback.stepGain(
                rms: 0.00631,
                sileroSpeechProb: 0.95,
                noiseFloor: 0.00158,
                frameDurationMs: 20.0,
                isPlaybackActive: true,
                isImpulseClamped: false
            )
            #expect(gain == 1.0)
        }
        #expect(playback.currentGainLinear == 1.0)

        var clamped = base
        for _ in 0..<50 {
            let gain = clamped.stepGain(
                rms: 0.00631,
                sileroSpeechProb: 0.95,
                noiseFloor: 0.00158,
                frameDurationMs: 20.0,
                isPlaybackActive: false,
                isImpulseClamped: true
            )
            #expect(gain == 1.0)
        }
        #expect(clamped.currentGainLinear == 1.0)

        // Hysteresis band (0.35 <= p < 0.55) holds gain unchanged.
        var hysteresis = base
        hysteresis.currentGainLinear = 2.5
        for _ in 0..<25 {
            let gain = hysteresis.stepGain(
                rms: 0.00631,
                sileroSpeechProb: 0.45,
                noiseFloor: 0.00158,
                frameDurationMs: 20.0,
                isPlaybackActive: false,
                isImpulseClamped: false
            )
            #expect(gain == 2.5)
        }
        #expect(hysteresis.currentGainLinear == 2.5)
    }

    @Test("Peak safety ceiling and PCM16LE round-trip on boosted frames")
    func peakSafetyAndPCM16RoundTrip() {
        let config = TurnAwareUpwardLevelerConfig()
        var leveler = TurnAwareUpwardLeveler(config: config)
        leveler.continuousNonSpeechMs = 300.0
        let obs = [LevelerFrameObservation(rms: 0.00631, sileroSpeechProb: 0.9, noiseFloor: 0.00158)]
        _ = leveler.initializeTurnFromPreRoll(obs, isPlaybackActive: false)
        #expect(abs(leveler.currentGainLinear - 4.0) < 1e-6)

        // Large peak frame cannot exceed the -1.0 dBFS ceiling (0.89125).
        var hot = levelerSine(amplitude: 0.5, count: 320)
        let appliedDb = leveler.applyInPlace(&hot)
        #expect(appliedDb < 12.0412)
        var peak = 0.0
        for sample in hot {
            let magnitude = abs(Double(sample))
            #expect(magnitude <= Double(config.peakSafetyCeiling) + 1e-4)
            if magnitude > peak { peak = magnitude }
        }
        #expect(abs(peak - Double(config.peakSafetyCeiling)) < 1e-3)

        // PCM16LE round-trip: soft boosted frame is lifted ~4x and decodes cleanly.
        var pcmLeveler = TurnAwareUpwardLeveler(config: config)
        pcmLeveler.continuousNonSpeechMs = 300.0
        _ = pcmLeveler.initializeTurnFromPreRoll(obs, isPlaybackActive: false)
        let softSamples = levelerSine(amplitude: 0.005, count: 320)
        let inputPCM = levelerPCM16(softSamples)
        let inputRMS = levelerRMS(PCMCodec.decodeInt16DataToFloat32(inputPCM))
        let output = pcmLeveler.applyToPCM16LE(inputPCM)
        #expect(output.appliedGainDb > 11.9)
        let outputSamples = PCMCodec.decodeInt16DataToFloat32(output.pcm16LE)
        let outputRMS = levelerRMS(outputSamples)
        #expect(abs(outputRMS / inputRMS - 4.0) < 0.05)
        #expect(output.pcm16LE.count == inputPCM.count)

        // Hard ceiling also holds through the PCM16LE path.
        var hotPCMLeveler = TurnAwareUpwardLeveler(config: config)
        hotPCMLeveler.continuousNonSpeechMs = 300.0
        _ = hotPCMLeveler.initializeTurnFromPreRoll(obs, isPlaybackActive: false)
        let hotPCM = levelerPCM16(levelerSine(amplitude: 0.5, count: 320))
        let hotOutput = hotPCMLeveler.applyToPCM16LE(hotPCM)
        let hotDecoded = PCMCodec.decodeInt16DataToFloat32(hotOutput.pcm16LE)
        for sample in hotDecoded {
            #expect(abs(Double(sample)) <= Double(config.peakSafetyCeiling) + 1e-4)
        }

        // Unity path is bit-exact and reports 0.0 dB.
        var unityLeveler = TurnAwareUpwardLeveler()
        let unityOut = unityLeveler.applyToPCM16LE(inputPCM)
        #expect(unityOut.pcm16LE == inputPCM)
        #expect(unityOut.appliedGainDb == 0.0)

        // Reset restores unity gain, previous applied gain, and non-speech counter.
        leveler.reset()
        #expect(leveler.currentGainLinear == 1.0)
        #expect(leveler.currentGainDb == 0.0)
        #expect(leveler.previousAppliedGain == 1.0)
        #expect(leveler.continuousNonSpeechMs == 0.0)
    }
}
