import Foundation
import Testing
@testable import KhuuCore

@Suite("Long-session audio hygiene")
struct LongSessionAudioHygieneTests {
    private let silence = Data(count: 640)
    private let speech = Data(repeating: 0x22, count: 640)

    private func rawInput(
        pcm: Data? = nil,
        rms: Double,
        processorSpeech: Bool = false,
        nowMs: Double,
        coalescePreRoll: Bool = false,
        applyBoundaryFade: Bool = false,
        upstreamSilenceSuppressed: Bool = false
    ) -> SpeechGateRawFrameInput {
        SpeechGateRawFrameInput(
            pcm16: pcm ?? speech,
            silencePCM16: silence,
            samplesLength: 320,
            frameRms: rms,
            noiseFloor: 0.001,
            isProcessorSpeech: processorSpeech,
            nowMs: nowMs,
            frameDurationMs: 20,
            sampleRate: 16_000,
            coalescePreRoll: coalescePreRoll,
            applyBoundaryFade: applyBoundaryFade,
            upstreamSilenceSuppressed: upstreamSilenceSuppressed
        )
    }

    @Test("consumeShieldedFrame repays 400ms pre-roll debt with shielded silence skips then resumes silence")
    func shieldedFrameDebtRepayment() {
        let gate = LiveSpeechGate(
            initialConfig: LiveSpeechGateConfig(hangoverMs: 0, preRollMs: 200, minOnsetMs: 20)
        )
        // 10 x 20ms idle frames = 200ms pre-roll window (each emitted as silence).
        for idx in 0..<10 {
            let res = gate.evaluateRawFrame(
                rawInput(rms: 0.0004, nowMs: Double(idx * 20))
            )
            #expect(res.framesPCM16 == [silence])
        }
        let onset = gate.evaluateRawFrame(
            rawInput(rms: 0.08, processorSpeech: true, nowMs: 200)
        )
        #expect(onset.gateOpen)
        #expect(onset.framesPCM16.count == 11)

        // Debt is 10 frames * 320 samples = 3,200 samples (200ms): skip exactly 10 shielded frames.
        var skipped = 0
        for idx in 0..<10 {
            if gate.consumeShieldedFrame(samples: 320) {
                skipped += 1
            }
            _ = idx
        }
        #expect(skipped == 10)
        #expect(!gate.consumeShieldedFrame(samples: 320), "Debt fully repaid; shielded silence must resume")

        // Normal closed gate emits silence again (no lingering drift).
        let after = gate.evaluateRawFrame(rawInput(rms: 0.0004, nowMs: 420))
        #expect(!after.gateOpen)
        #expect(after.framesPCM16 == [silence])

        // Legacy onShielded() still clears debt completely (preserved behavior).
        for idx in 0..<10 {
            _ = gate.evaluateRawFrame(rawInput(rms: 0.0004, nowMs: 440 + Double(idx * 20)))
        }
        let reopened = gate.evaluateRawFrame(rawInput(rms: 0.08, processorSpeech: true, nowMs: 700))
        #expect(reopened.gateOpen)
        gate.onShielded()
        #expect(!gate.consumeShieldedFrame(samples: 320), "onShielded must continue clearing pending debt")
    }

    @Test("upstreamSilenceSuppressed pre-roll frames never incur bogus clock debt on onset")
    func upstreamSilenceSuppressedAvoidsDebt() {
        let suppressedGate = LiveSpeechGate(
            initialConfig: LiveSpeechGateConfig(hangoverMs: 0, preRollMs: 200, minOnsetMs: 20)
        )
        // Idle-paused frames were never sent upstream, so they must not be tagged as sent silence.
        for idx in 0..<10 {
            _ = suppressedGate.evaluateRawFrame(
                rawInput(rms: 0.0004, nowMs: Double(idx * 20), upstreamSilenceSuppressed: true)
            )
        }
        let onset = suppressedGate.evaluateRawFrame(
            rawInput(rms: 0.08, processorSpeech: true, nowMs: 200, upstreamSilenceSuppressed: false)
        )
        #expect(onset.gateOpen)
        let next = suppressedGate.evaluateRawFrame(
            rawInput(rms: 0.0004, nowMs: 220, upstreamSilenceSuppressed: false)
        )
        #expect(next.framesPCM16 == [silence], "No bogus silence-skip debt after idle-paused pre-roll")

        // Control: without the flag, the same sequence repays 200ms of trailing silence.
        let controlGate = LiveSpeechGate(
            initialConfig: LiveSpeechGateConfig(hangoverMs: 0, preRollMs: 200, minOnsetMs: 20)
        )
        for idx in 0..<10 {
            _ = controlGate.evaluateRawFrame(rawInput(rms: 0.0004, nowMs: Double(idx * 20)))
        }
        let controlOnset = controlGate.evaluateRawFrame(
            rawInput(rms: 0.08, processorSpeech: true, nowMs: 200)
        )
        #expect(controlOnset.gateOpen)
        let skipped = controlGate.evaluateRawFrame(rawInput(rms: 0.0004, nowMs: 220))
        #expect(skipped.framesPCM16.isEmpty, "Control gate must skip trailing silence while repaying pre-roll")
    }

    @Test("pre-roll debt is capped at one pre-roll window across repeated bursts")
    func preRollDebtBoundedToOneWindow() {
        let gate = LiveSpeechGate(
            initialConfig: LiveSpeechGateConfig(hangoverMs: 0, preRollMs: 400, minOnsetMs: 20)
        )
        // Buffer 400ms (20 frames) of silence-tagged pre-roll.
        for idx in 0..<20 {
            let res = gate.evaluateRawFrame(rawInput(rms: 0.0004, nowMs: Double(idx * 20)))
            #expect(res.framesPCM16 == [silence])
        }
        // Shrink window to 200ms (10 frames) without clearing existing pre-roll entries.
        gate.updateConfig(LiveSpeechGateConfig(hangoverMs: 0, preRollMs: 200, minOnsetMs: 20))
        let onset = gate.evaluateRawFrame(rawInput(rms: 0.08, processorSpeech: true, nowMs: 400))
        #expect(onset.gateOpen)

        var skipped = 0
        var resumedSilence = false
        for idx in 0..<30 {
            let res = gate.evaluateRawFrame(
                rawInput(rms: 0.0004, nowMs: 420 + Double(idx * 20))
            )
            if res.framesPCM16.isEmpty {
                skipped += 1
            } else if res.framesPCM16 == [silence] {
                resumedSilence = true
                break
            }
        }
        // Debt must be capped to maxIdlePreRollSamples = 200ms = 10 frames, not 20.
        #expect(skipped == 10)
        #expect(resumedSilence)

        // A second rapid burst also stays within one 200ms window.
        for idx in 0..<10 {
            _ = gate.evaluateRawFrame(rawInput(rms: 0.0004, nowMs: 1_000 + Double(idx * 20)))
        }
        let secondOnset = gate.evaluateRawFrame(rawInput(rms: 0.08, processorSpeech: true, nowMs: 1_200))
        #expect(secondOnset.gateOpen)
        var secondSkipped = 0
        for idx in 0..<30 {
            let res = gate.evaluateRawFrame(
                rawInput(rms: 0.0004, nowMs: 1_220 + Double(idx * 20))
            )
            if res.framesPCM16.isEmpty {
                secondSkipped += 1
            } else {
                break
            }
        }
        #expect(secondSkipped == 10)
    }

    @Test("noise floor freezes below 75 elevated frames then converges slowly toward ambient cap")
    func noiseFloorDoesNotRatchetOnSoftSpeech() {
        var meter = LiveAudioMeterState(noiseFloor: 0.004)
        // 0.006 is 1.5x floor: brief/soft elevated noise must not ratchet the floor.
        for _ in 0..<74 {
            _ = meter.update(
                frameRms: 0.006,
                sampleCount: 320,
                clippedSamples: 0,
                freezeNoiseFloor: false
            )
        }
        #expect(abs(meter.noiseFloor - 0.004) < 1e-12)
        #expect(meter.consecutiveElevatedNoiseFrames == 74)

        // The 75th continuous elevated non-speech frame starts slow upward convergence.
        let beforeStep = meter.noiseFloor
        _ = meter.update(
            frameRms: 0.006,
            sampleCount: 320,
            clippedSamples: 0,
            freezeNoiseFloor: false
        )
        #expect(meter.consecutiveElevatedNoiseFrames == 75)
        let expectedStep = beforeStep * 0.995 + 0.006 * 0.005
        #expect(abs(meter.noiseFloor - expectedStep) < 1e-12)

        // Elevated counter resets on speech, frozen frames, and non-elevated frames.
        var resetCounter = LiveAudioMeterState(noiseFloor: 0.004)
        for _ in 0..<10 {
            _ = resetCounter.update(frameRms: 0.006, sampleCount: 320, clippedSamples: 0, freezeNoiseFloor: false)
        }
        #expect(resetCounter.consecutiveElevatedNoiseFrames == 10)
        _ = resetCounter.update(frameRms: 0.006, sampleCount: 320, clippedSamples: 0, freezeNoiseFloor: false, isSpeech: true)
        #expect(resetCounter.consecutiveElevatedNoiseFrames == 0)
        for _ in 0..<10 {
            _ = resetCounter.update(frameRms: 0.006, sampleCount: 320, clippedSamples: 0, freezeNoiseFloor: false)
        }
        _ = resetCounter.update(frameRms: 0.006, sampleCount: 320, clippedSamples: 0, freezeNoiseFloor: true)
        #expect(resetCounter.consecutiveElevatedNoiseFrames == 0)
        for _ in 0..<10 {
            _ = resetCounter.update(frameRms: 0.006, sampleCount: 320, clippedSamples: 0, freezeNoiseFloor: false)
        }
        _ = resetCounter.update(frameRms: 0.004, sampleCount: 320, clippedSamples: 0, freezeNoiseFloor: false)
        #expect(resetCounter.consecutiveElevatedNoiseFrames == 0)

        // Sustained noisy-room ambient audio converges and caps at 0.045.
        var noisyRoom = LiveAudioMeterState(noiseFloor: 0.0025)
        for _ in 0..<5_000 {
            _ = noisyRoom.update(frameRms: 0.08, sampleCount: 320, clippedSamples: 0, freezeNoiseFloor: false)
        }
        #expect(abs(noisyRoom.noiseFloor - 0.045) < 1e-9)
        #expect(noisyRoom.consecutiveElevatedNoiseFrames == 5_000)

        var gentle = LiveAudioMeterState(noiseFloor: 0.01)
        _ = gentle.update(
            frameRms: 0.0105,
            sampleCount: 320,
            clippedSamples: 0,
            freezeNoiseFloor: false
        )
        #expect(abs(gentle.noiseFloor - (0.01 * 0.992 + 0.0105 * 0.008)) < 1e-9)

        var downward = LiveAudioMeterState(noiseFloor: 0.01)
        _ = downward.update(
            frameRms: 0.005,
            sampleCount: 320,
            clippedSamples: 0,
            freezeNoiseFloor: false
        )
        #expect(abs(downward.noiseFloor - (0.01 * 0.96 + 0.005 * 0.04)) < 1e-9)

        var frozen = LiveAudioMeterState(noiseFloor: 0.01)
        _ = frozen.update(
            frameRms: 0.0105,
            sampleCount: 320,
            clippedSamples: 0,
            freezeNoiseFloor: false,
            freezeUpwardAdaptation: true
        )
        #expect(frozen.noiseFloor == 0.01)
    }

    @Test("echo shield opens for isolated output, muted active sources, and confirmed full-duplex AEC")
    func echoShieldIsolationAndAecBehavior() {
        func shieldInput(
            voiceOutputMuted: Bool = false,
            modelResponding: Bool = false,
            modelRespondingAtMs: Double = 0,
            activeLiveSourcesCount: Int = 0,
            isExternalPlaybackActive: Bool = false,
            playbackEndedAtMs: Double = 0,
            forcedHoldUntilMs: Double = 0,
            fullDuplex: Bool = false,
            outputIsolated: Bool = false,
            aecConfirmedOn: Bool = false
        ) -> EchoShieldInput {
            EchoShieldInput(
                nowMs: 1_000,
                turnMode: "auto",
                voiceOutputMuted: voiceOutputMuted,
                modelResponding: modelResponding,
                modelRespondingAtMs: modelRespondingAtMs,
                activeLiveSourcesCount: activeLiveSourcesCount,
                isExternalPlaybackActive: isExternalPlaybackActive,
                playbackEndedAtMs: playbackEndedAtMs,
                forcedHoldUntilMs: forcedHoldUntilMs,
                frameRms: 0.05,
                noiseFloor: 0.005,
                fullDuplex: fullDuplex,
                outputIsolated: outputIsolated,
                aecConfirmedOn: aecConfirmedOn
            )
        }

        let isolated = AdaptiveEchoShield().evaluate(
            shieldInput(
                modelResponding: true,
                modelRespondingAtMs: 900,
                activeLiveSourcesCount: 3,
                isExternalPlaybackActive: true,
                playbackEndedAtMs: 950,
                forcedHoldUntilMs: 1_500,
                outputIsolated: true
            )
        )
        #expect(!isolated.shielded)
        #expect(isolated.reason == .open)

        let muted = AdaptiveEchoShield().evaluate(
            shieldInput(
                voiceOutputMuted: true,
                activeLiveSourcesCount: 3
            )
        )
        #expect(!muted.shielded, "voiceOutputMuted must ignore activeLiveSourcesCount too")

        let fullDuplexAec = AdaptiveEchoShield().evaluate(
            shieldInput(
                modelResponding: true,
                modelRespondingAtMs: 900,
                activeLiveSourcesCount: 2,
                isExternalPlaybackActive: true,
                forcedHoldUntilMs: 1_500,
                fullDuplex: true,
                aecConfirmedOn: true
            )
        )
        #expect(!fullDuplexAec.shielded, "Confirmed full-duplex AEC ignores forced hold and external playback")

        let unconfirmed = AdaptiveEchoShield().evaluate(
            shieldInput(
                isExternalPlaybackActive: true,
                fullDuplex: true
            )
        )
        #expect(unconfirmed.shielded, "Unconfirmed AEC keeps half-duplex style external playback guard")
    }

    @Test("high-pass cutoff clamps into speech-safe 40...250 Hz range")
    func highPassCutoffClamp() {
        #expect(ButterworthHighPassFilter(cutoffHz: 5, sampleRate: 16_000).cutoffHz == 40)
        #expect(ButterworthHighPassFilter(cutoffHz: 5_000, sampleRate: 16_000).cutoffHz == 250)
        #expect(ButterworthHighPassFilter(cutoffHz: .nan, sampleRate: 16_000).cutoffHz == 40)
        #expect(ButterworthHighPassFilter(cutoffHz: 65, sampleRate: 16_000).cutoffHz == 65)
    }

    @Test("audio meter characterizes non-finite floor/RMS, negative windows, and integer EMA truncation")
    func audioMeterNonFiniteNegativeAndTruncationEdges() {
        // NaN RMS takes the upward-adaptation branch: min/max clamp the NaN result to 0.06.
        var nanRms = LiveAudioMeterState(noiseFloor: 0.01)
        let nanResult = nanRms.update(
            frameRms: .nan,
            sampleCount: 320,
            clippedSamples: 0,
            freezeNoiseFloor: false
        )
        #expect(nanResult.noiseFloor == 0.06)
        #expect(nanRms.noiseFloor == 0.06)
        #expect(nanRms.totalSamplesWindow == 320)
        #expect(nanRms.clippedSamplesWindow == 0)
        #expect(nanResult.clippingRatio == 0)

        var frozenNan = LiveAudioMeterState(noiseFloor: 0.01)
        let frozenNanResult = frozenNan.update(
            frameRms: .nan,
            sampleCount: 320,
            clippedSamples: 0,
            freezeNoiseFloor: true
        )
        #expect(frozenNanResult.noiseFloor == 0.01)

        // +infinity freezes upward adaptation; -infinity clamps the floor to its lower bound.
        var posInf = LiveAudioMeterState(noiseFloor: 0.01)
        #expect(
            posInf.update(frameRms: .infinity, sampleCount: 320, clippedSamples: 0, freezeNoiseFloor: false).noiseFloor == 0.01
        )
        var negInf = LiveAudioMeterState(noiseFloor: 0.01)
        #expect(
            negInf.update(frameRms: -.infinity, sampleCount: 320, clippedSamples: 0, freezeNoiseFloor: false).noiseFloor == 0.0004
        )

        // Non-finite existing noise floors deterministically clamp/reject through min/max.
        var nanFloor = LiveAudioMeterState(noiseFloor: .nan)
        #expect(
            nanFloor.update(frameRms: 0.005, sampleCount: 320, clippedSamples: 0, freezeNoiseFloor: false).noiseFloor == 0.06
        )
        var infFloor = LiveAudioMeterState(noiseFloor: .infinity)
        #expect(
            infFloor.update(frameRms: 0.005, sampleCount: 320, clippedSamples: 0, freezeNoiseFloor: false).noiseFloor == 0.06
        )
        var negInfFloor = LiveAudioMeterState(noiseFloor: -.infinity)
        let negInfFloorResult = negInfFloor.update(
            frameRms: 0.005,
            sampleCount: 320,
            clippedSamples: 0,
            freezeNoiseFloor: false
        )
        #expect(negInfFloorResult.noiseFloor == -Double.infinity)
        #expect(negInfFloor.noiseFloor == -Double.infinity)

        // Negative sampleCount/clippedSamples floor the window counters to 1 and 0.
        var negative = LiveAudioMeterState(noiseFloor: 0.005)
        let negativeFirst = negative.update(
            frameRms: 0.005,
            sampleCount: -10,
            clippedSamples: -5,
            freezeNoiseFloor: true
        )
        #expect(negative.totalSamplesWindow == 1)
        #expect(negative.clippedSamplesWindow == 0)
        #expect(negativeFirst.clippingRatio == 0)
        _ = negative.update(
            frameRms: 0.005,
            sampleCount: -1,
            clippedSamples: -1,
            freezeNoiseFloor: true
        )
        #expect(negative.totalSamplesWindow == 1)
        #expect(negative.clippedSamplesWindow == 0)

        // Clipping ratio caps at 1.0; negative clipped samples drain an existing window.
        var capped = LiveAudioMeterState(noiseFloor: 0.005)
        let cappedResult = capped.update(
            frameRms: 0.005,
            sampleCount: 10,
            clippedSamples: 50,
            freezeNoiseFloor: true
        )
        #expect(capped.totalSamplesWindow == 10)
        #expect(capped.clippedSamplesWindow == 50)
        #expect(cappedResult.clippingRatio == 1.0)

        var drained = LiveAudioMeterState(noiseFloor: 0.005)
        let drainedFirst = drained.update(
            frameRms: 0.005,
            sampleCount: 1_000,
            clippedSamples: 100,
            freezeNoiseFloor: true
        )
        #expect(abs(drainedFirst.clippingRatio - 0.1) < 1e-12)
        let drainedSecond = drained.update(
            frameRms: 0.005,
            sampleCount: 0,
            clippedSamples: -200,
            freezeNoiseFloor: true
        )
        #expect(drained.totalSamplesWindow == 950)
        #expect(drained.clippedSamplesWindow == 0)
        #expect(drainedSecond.clippingRatio == 0)

        // Integer EMA uses (window * 95) / 100 truncation toward zero.
        var truncating = LiveAudioMeterState(noiseFloor: 0.005)
        _ = truncating.update(frameRms: 0.005, sampleCount: 10, clippedSamples: 0, freezeNoiseFloor: true)
        #expect(truncating.totalSamplesWindow == 10)
        _ = truncating.update(frameRms: 0.005, sampleCount: 0, clippedSamples: 0, freezeNoiseFloor: true)
        #expect(truncating.totalSamplesWindow == 9)
        _ = truncating.update(frameRms: 0.005, sampleCount: 0, clippedSamples: 0, freezeNoiseFloor: true)
        #expect(truncating.totalSamplesWindow == 8)
        _ = truncating.update(frameRms: 0.005, sampleCount: 0, clippedSamples: 0, freezeNoiseFloor: true)
        #expect(truncating.totalSamplesWindow == 7)

        var floorClamped = LiveAudioMeterState(noiseFloor: 0.005)
        _ = floorClamped.update(frameRms: 0.005, sampleCount: 1, clippedSamples: 0, freezeNoiseFloor: true)
        #expect(floorClamped.totalSamplesWindow == 1)
        _ = floorClamped.update(frameRms: 0.005, sampleCount: 0, clippedSamples: 0, freezeNoiseFloor: true)
        #expect(floorClamped.totalSamplesWindow == 1)

        var clipDecay = LiveAudioMeterState(noiseFloor: 0.005)
        _ = clipDecay.update(frameRms: 0.005, sampleCount: 1_000, clippedSamples: 10, freezeNoiseFloor: true)
        #expect(clipDecay.clippedSamplesWindow == 10)
        let decayed = clipDecay.update(frameRms: 0.005, sampleCount: 0, clippedSamples: 0, freezeNoiseFloor: true)
        #expect(clipDecay.totalSamplesWindow == 950)
        #expect(clipDecay.clippedSamplesWindow == 9)
        #expect(abs(decayed.clippingRatio - (9.0 / 950.0)) < 1e-12)

        var singleClip = LiveAudioMeterState(noiseFloor: 0.005)
        _ = singleClip.update(frameRms: 0.005, sampleCount: 100, clippedSamples: 1, freezeNoiseFloor: true)
        #expect(singleClip.clippedSamplesWindow == 1)
        _ = singleClip.update(frameRms: 0.005, sampleCount: 0, clippedSamples: 0, freezeNoiseFloor: true)
        #expect(singleClip.clippedSamplesWindow == 0)
    }
}
