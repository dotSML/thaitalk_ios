import Foundation
import Testing
@testable import KhuuCore

private struct T24LCG {
    var state: UInt64

    init(seed: UInt64) {
        self.state = seed
    }

    mutating func nextUnit() -> Double {
        state = state &* 6364136223846793005 &+ 1442695040888963407
        let bits = (state >> 11) & 0x1F_FFFF_FFFF_FFFF
        return Double(bits) / Double(0x1F_FFFF_FFFF_FFFF)
    }

    mutating func nextSigned() -> Double {
        nextUnit() * 2.0 - 1.0
    }
}

private func t24AmbientStream(count: Int, rms: Double, seed: UInt64) -> [Float] {
    var rng = T24LCG(seed: seed)
    let scale = rms * sqrt(3.0)
    var samples = [Float](repeating: 0, count: count)
    for index in 0..<count {
        samples[index] = Float(rng.nextSigned() * scale)
    }
    return samples
}

private func t24SpikeShape(count: Int, peak: Double) -> [Float] {
    var samples = [Float](repeating: 0, count: count)
    for index in 0..<count {
        let t = Double(index)
        let decay = exp(-t / 9.0)
        let carrier = cos(2.0 * Double.pi * 2200.0 * t / 16_000.0)
        samples[index] = Float(peak * decay * carrier)
    }
    return samples
}

private func t24ToneBurst(count: Int, peak: Double, frequency: Double = 1_300.0) -> [Float] {
    var samples = [Float](repeating: 0, count: count)
    for index in 0..<count {
        let t = Double(index)
        samples[index] = Float(peak * sin(2.0 * Double.pi * frequency * t / 16_000.0))
    }
    return samples
}

private func t24RMS(_ samples: [Float]) -> Double {
    guard !samples.isEmpty else { return 0 }
    var sumSq = 0.0
    for sample in samples {
        let value = Double(sample)
        sumSq += value * value
    }
    return sqrt(sumSq / Double(samples.count))
}

@Suite("T2.4 SubFrameImpulseClamp")
struct SubFrameImpulseClampTests {
    @Test("Isolated 1.5 ms metallic spike is clamped >=75% while medRms stays near ambient 0.004")
    func isolatedSpikeClamped() {
        let frameCount = 320
        var frame = t24AmbientStream(count: frameCount, rms: 0.004, seed: 0x1234)
        let spike = t24SpikeShape(count: 24, peak: 0.45)
        let spikeStart = 100
        for index in 0..<spike.count {
            frame[spikeStart + index] += spike[index]
        }

        var clamp = SubFrameImpulseClamp()
        var processed = frame
        let result = clamp.processInPlace(&processed)

        #expect(result.isImpulseClamped)
        #expect(result.clampedSubFrameCount >= 1)
        #expect(result.clampedSubFrameCount <= 3)
        #expect(abs(result.medRms - 0.004) < 0.0015)
        #expect(result.rawFrameRms > 0.02)

        let drop = 1.0 - result.postFrameRms / result.rawFrameRms
        #expect(drop >= 0.75, "Expected >=75% frame RMS drop, got \(drop)")

        // With 16-sample lookahead the clamped spike appears shifted by 16 samples.
        let outputSpike = Array(processed[spikeStart + 16..<(spikeStart + spike.count + 16)])
        let outputPeak = outputSpike.map { abs($0) }.max() ?? 0
        #expect(outputPeak < 0.15)
    }

    @Test("Thai /pʰ/ plosive bursts (10-60 ms) pass through 100% bit-exact")
    func plosiveBurstsAreBitExact() {
        for durationMs in [10.0, 20.0, 60.0] {
            let burstCount = Int(durationMs * 16.0)
            let burstStart = 260
            let total = max(4 * 320, burstStart + burstCount + 320)
            let frameCount = (total + 319) / 320
            let sampleCount = frameCount * 320
            var stream = t24AmbientStream(count: sampleCount, rms: 0.004, seed: UInt64(burstCount) &+ 77)
            let burst = t24ToneBurst(count: burstCount, peak: 0.50)
            for index in 0..<burst.count {
                stream[burstStart + index] += burst[index]
            }

            // Lookahead enabled: pure sample-exact 16-sample delay.
            var clamp = SubFrameImpulseClamp()
            var output: [Float] = []
            for start in stride(from: 0, to: sampleCount, by: 320) {
                var frame = Array(stream[start..<(start + 320)])
                let result = clamp.processInPlace(&frame)
                #expect(!result.isImpulseClamped)
                #expect(result.clampedSubFrameCount == 0)
                output.append(contentsOf: frame)
            }
            let expectedDelayed = [Float](repeating: 0, count: 16) + stream[0..<(sampleCount - 16)]
            #expect(output == expectedDelayed)

            // Lookahead disabled: exact identity.
            var directClamp = SubFrameImpulseClamp(config: SubFrameImpulseClampConfig(lookaheadSamples: 0))
            var directOutput: [Float] = []
            for start in stride(from: 0, to: sampleCount, by: 320) {
                var frame = Array(stream[start..<(start + 320)])
                let result = directClamp.processInPlace(&frame)
                #expect(!result.isImpulseClamped)
                #expect(result.clampedSubFrameCount == 0)
                directOutput.append(contentsOf: frame)
            }
            #expect(directOutput == stream)
        }
    }

    @Test("Cross-boundary 2 ms spike is clamped across the 20 ms frame boundary")
    func crossBoundarySpikeClamped() {
        var stream = t24AmbientStream(count: 640, rms: 0.004, seed: 0xBEEF)
        let spike = t24SpikeShape(count: 32, peak: 0.45)
        let spikeStart = 304
        for index in 0..<spike.count {
            stream[spikeStart + index] += spike[index]
        }

        var clamp = SubFrameImpulseClamp()
        var frame1 = Array(stream[0..<320])
        var frame2 = Array(stream[320..<640])
        let result1 = clamp.processInPlace(&frame1)
        let result2 = clamp.processInPlace(&frame2)

        #expect(!result1.isImpulseClamped)
        #expect(result2.isImpulseClamped)
        #expect(result2.clampedSubFrameCount >= 1)
        #expect(result2.clampedSubFrameCount <= 3)

        // Frame2 output begins with the clamped frame1 tail (16) + clamped frame2 head (16).
        let clampedRegion = Array(frame2[0..<32])
        let clampedPeak = clampedRegion.map { abs($0) }.max() ?? 0
        #expect(clampedPeak < 0.15)

        // Every sample outside the delayed spike boundary region stays bit-exact.
        let expectedDelayed = [Float](repeating: 0, count: 16) + stream[0..<(640 - 16)]
        let combined = frame1 + frame2
        #expect(combined[0..<16] == expectedDelayed[0..<16])
        #expect(Array(combined[48...199]) == Array(expectedDelayed[48...199]))
    }

    @Test("Cross-boundary 10 ms burst is NOT split into small runs and stays bit-exact")
    func crossBoundaryBurstBitExact() {
        var stream = t24AmbientStream(count: 640, rms: 0.004, seed: 0xCAFE)
        let burstCount = 160
        let burstStart = 288 // 2 sub-frames before the boundary, 8 after
        let burst = t24ToneBurst(count: burstCount, peak: 0.50)
        for index in 0..<burst.count {
            stream[burstStart + index] += burst[index]
        }

        var clamp = SubFrameImpulseClamp()
        var frame1 = Array(stream[0..<320])
        var frame2 = Array(stream[320..<640])
        let result1 = clamp.processInPlace(&frame1)
        let result2 = clamp.processInPlace(&frame2)

        #expect(!result1.isImpulseClamped)
        #expect(!result2.isImpulseClamped)
        #expect(result1.clampedSubFrameCount == 0)
        #expect(result2.clampedSubFrameCount == 0)

        let combined = frame1 + frame2
        let expectedDelayed = [Float](repeating: 0, count: 16) + stream[0..<(640 - 16)]
        #expect(combined == expectedDelayed)
    }
}

@Suite("T2.4 TwoTierBargeInController")
struct TwoTierBargeInControllerTests {
    @Test("Cold-start guard ignores local VAD triggers before VPIO convergence or 200 ms")
    func coldStartGuardIgnoresTriggers() {
        var controller = TwoTierBargeInController()
        for index in 0..<6 {
            let nowMs = 1_000.0 + Double(index) * 32.0
            let elapsedMs = Double(index) * 32.0
            let update = controller.evaluate(
                sileroSpeechProb: 0.95,
                vadChunkAdvanced: true,
                frameDurationMs: 32.0,
                nowMs: nowMs,
                isSpeakerPlaybackActive: true,
                isVpioConverged: false,
                playbackElapsedMs: elapsedMs,
                simultaneousMode: false,
                turnMode: "auto"
            )
            #expect(!update.tierADuckActive)
            #expect(!update.tierADuckJustEngaged)
            #expect(update.targetDuckGain == 1.0)
            #expect(update.rampMs == 0.0)
            #expect(update.speechOnsetMs == nil)
            #expect(!update.shouldStopPlayback)
            #expect(update.stopReason == nil)
        }
    }

    @Test("Two consecutive p=0.65 chunks engage Tier A in 64 ms and p=0.10 releases cleanly")
    func tierAEngageAndRelease() {
        var controller = TwoTierBargeInController()
        let first = controller.evaluate(
            sileroSpeechProb: 0.65,
            vadChunkAdvanced: true,
            frameDurationMs: 32.0,
            nowMs: 5_000.0,
            isSpeakerPlaybackActive: true,
            isVpioConverged: true,
            playbackElapsedMs: 64.0,
            simultaneousMode: false,
            turnMode: "auto"
        )
        #expect(!first.tierADuckActive)
        #expect(!first.tierADuckJustEngaged)
        #expect(first.targetDuckGain == 1.0)
        #expect(first.speechOnsetMs == 5_000.0)

        let second = controller.evaluate(
            sileroSpeechProb: 0.65,
            vadChunkAdvanced: true,
            frameDurationMs: 32.0,
            nowMs: 5_032.0,
            isSpeakerPlaybackActive: true,
            isVpioConverged: true,
            playbackElapsedMs: 96.0,
            simultaneousMode: false,
            turnMode: "auto"
        )
        #expect(second.tierADuckActive)
        #expect(second.tierADuckJustEngaged)
        #expect(second.targetDuckGain == 0.50)
        #expect(second.rampMs == 50.0)
        #expect(second.speechOnsetMs == 5_000.0)
        #expect(!second.shouldStopPlayback)

        // Also verify the >=200 ms elapsed path works without VPIO convergence.
        var elapsedPath = TwoTierBargeInController()
        let e0 = elapsedPath.evaluate(
            sileroSpeechProb: 0.65,
            vadChunkAdvanced: true,
            frameDurationMs: 32.0,
            nowMs: 7_000.0,
            isSpeakerPlaybackActive: true,
            isVpioConverged: false,
            playbackElapsedMs: 200.0,
            simultaneousMode: false,
            turnMode: "auto"
        )
        #expect(!e0.tierADuckActive)
        let e1 = elapsedPath.evaluate(
            sileroSpeechProb: 0.65,
            vadChunkAdvanced: true,
            frameDurationMs: 32.0,
            nowMs: 7_032.0,
            isSpeakerPlaybackActive: true,
            isVpioConverged: false,
            playbackElapsedMs: 232.0,
            simultaneousMode: false,
            turnMode: "auto"
        )
        #expect(e1.tierADuckActive)
        #expect(e1.tierADuckJustEngaged)
        #expect(e1.rampMs == 50.0)

        var nowMs = 5_064.0
        var sawHold = false
        var released: TwoTierBargeInUpdate?
        for _ in 0..<10 {
            let update = controller.evaluate(
                sileroSpeechProb: 0.10,
                vadChunkAdvanced: true,
                frameDurationMs: 32.0,
                nowMs: nowMs,
                isSpeakerPlaybackActive: true,
                isVpioConverged: true,
                playbackElapsedMs: 160.0,
                simultaneousMode: false,
                turnMode: "auto"
            )
            if update.tierADuckActive {
                sawHold = true
                #expect(update.targetDuckGain == 0.50)
                #expect(update.rampMs == 0.0)
                #expect(!update.tierADuckJustEngaged)
            } else {
                released = update
                break
            }
            nowMs += 32.0
        }

        #expect(sawHold)
        #expect(released != nil)
        #expect(released?.targetDuckGain == 1.0)
        #expect(released?.rampMs == 300.0)
        #expect(released?.tierADuckActive == false)
        #expect(released?.tierADuckJustEngaged == false)
    }

    @Test("Sustained p=0.82 for 220 ms triggers Tier B in Auto Live only")
    func tierBSustainedLocalVad() {
        var controller = TwoTierBargeInController()
        var firedIndex: Int?
        for index in 0..<10 {
            let update = controller.evaluate(
                sileroSpeechProb: 0.82,
                vadChunkAdvanced: true,
                frameDurationMs: 32.0,
                nowMs: 1_000.0 + Double(index) * 32.0,
                isSpeakerPlaybackActive: true,
                isVpioConverged: true,
                playbackElapsedMs: 500.0,
                simultaneousMode: false,
                turnMode: "auto"
            )
            if update.shouldStopPlayback {
                #expect(update.stopReason == .sustainedLocalVad)
                #expect(index == 6)
                firedIndex = index
                break
            }
        }
        #expect(firedIndex == 6)

        // Once per playback turn: a subsequent sustained chunk does not re-fire.
        let after = controller.evaluate(
            sileroSpeechProb: 0.85,
            vadChunkAdvanced: true,
            frameDurationMs: 32.0,
            nowMs: 1_500.0,
            isSpeakerPlaybackActive: true,
            isVpioConverged: true,
            playbackElapsedMs: 900.0,
            simultaneousMode: false,
            turnMode: "auto"
        )
        #expect(!after.shouldStopPlayback)
        #expect(after.stopReason == nil)

        // Simultaneous Speech and Manual modes never stop playback from local VAD.
        let blockedModes: [(Bool, String)] = [(true, "auto"), (false, "manual"), (true, "manual")]
        for (simultaneous, turnMode) in blockedModes {
            var blocked = TwoTierBargeInController()
            var didDuck = false
            for index in 0..<15 {
                let update = blocked.evaluate(
                    sileroSpeechProb: 0.85,
                    vadChunkAdvanced: true,
                    frameDurationMs: 32.0,
                    nowMs: 1_000.0 + Double(index) * 32.0,
                    isSpeakerPlaybackActive: true,
                    isVpioConverged: true,
                    playbackElapsedMs: 500.0,
                    simultaneousMode: simultaneous,
                    turnMode: turnMode
                )
                #expect(!update.shouldStopPlayback)
                #expect(update.stopReason == nil)
                if update.tierADuckActive { didDuck = true }
            }
            #expect(didDuck)
        }
    }

    @Test("Non-echo provisional tokens stop playback immediately in Auto Live only, once per turn")
    func nonEchoProvisionalTokensStop() {
        var controller = TwoTierBargeInController()
        let first = controller.onNonEchoProvisionalUserTokens(
            nowMs: 2_000.0,
            isSpeakerPlaybackActive: true,
            simultaneousMode: false,
            turnMode: "auto"
        )
        #expect(first.shouldStopPlayback)
        #expect(first.stopReason == .sonioxProvisionalTokens)

        let second = controller.onNonEchoProvisionalUserTokens(
            nowMs: 2_032.0,
            isSpeakerPlaybackActive: true,
            simultaneousMode: false,
            turnMode: "auto"
        )
        #expect(!second.shouldStopPlayback)
        #expect(second.stopReason == nil)

        // Playback stopping ends the turn, allowing the next playback turn to stop once more.
        _ = controller.evaluate(
            sileroSpeechProb: nil,
            vadChunkAdvanced: true,
            frameDurationMs: 32.0,
            nowMs: 2_064.0,
            isSpeakerPlaybackActive: false,
            isVpioConverged: true,
            playbackElapsedMs: 0.0,
            simultaneousMode: false,
            turnMode: "auto"
        )
        let nextTurn = controller.onNonEchoProvisionalUserTokens(
            nowMs: 3_000.0,
            isSpeakerPlaybackActive: true,
            simultaneousMode: false,
            turnMode: "auto"
        )
        #expect(nextTurn.shouldStopPlayback)
        #expect(nextTurn.stopReason == .sonioxProvisionalTokens)

        for (simultaneous, turnMode) in [(true, "auto"), (false, "manual"), (true, "manual")] {
            var blocked = TwoTierBargeInController()
            let update = blocked.onNonEchoProvisionalUserTokens(
                nowMs: 4_000.0,
                isSpeakerPlaybackActive: true,
                simultaneousMode: simultaneous,
                turnMode: turnMode
            )
            #expect(!update.shouldStopPlayback)
            #expect(update.stopReason == nil)
        }

        var inactive = TwoTierBargeInController()
        let noPlayback = inactive.onNonEchoProvisionalUserTokens(
            nowMs: 4_000.0,
            isSpeakerPlaybackActive: false,
            simultaneousMode: false,
            turnMode: "auto"
        )
        #expect(!noPlayback.shouldStopPlayback)
        #expect(noPlayback.stopReason == nil)
    }
}
