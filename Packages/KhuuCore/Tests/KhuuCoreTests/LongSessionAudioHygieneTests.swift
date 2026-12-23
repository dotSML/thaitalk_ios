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

    @Test("noise floor freezes above 1.25x and only drifts upward very slowly below it")
    func noiseFloorDoesNotRatchetOnSoftSpeech() {
        var meter = LiveAudioMeterState(noiseFloor: 0.004)
        // 0.006 is 1.5x floor: old 1.85x threshold ratcheted the floor up toward soft speech.
        for _ in 0..<200 {
            _ = meter.update(
                frameRms: 0.006,
                sampleCount: 320,
                clippedSamples: 0,
                freezeNoiseFloor: false
            )
        }
        #expect(abs(meter.noiseFloor - 0.004) < 1e-12)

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
        let isolated = AdaptiveEchoShield().evaluate(
            EchoShieldInput(
                nowMs: 1_000,
                turnMode: "auto",
                voiceOutputMuted: false,
                modelResponding: true,
                modelRespondingAtMs: 900,
                activeLiveSourcesCount: 3,
                isExternalPlaybackActive: true,
                playbackEndedAtMs: 950,
                forcedHoldUntilMs: 1_500,
                frameRms: 0.05,
                noiseFloor: 0.005,
                outputIsolated: true
            )
        )
        #expect(!isolated.shielded)
        #expect(isolated.reason == .open)

        let muted = AdaptiveEchoShield().evaluate(
            EchoShieldInput(
                nowMs: 1_000,
                turnMode: "auto",
                voiceOutputMuted: true,
                modelResponding: false,
                modelRespondingAtMs: 0,
                activeLiveSourcesCount: 3,
                isExternalPlaybackActive: false,
                playbackEndedAtMs: 0,
                forcedHoldUntilMs: 0,
                frameRms: 0.05,
                noiseFloor: 0.005
            )
        )
        #expect(!muted.shielded, "voiceOutputMuted must ignore activeLiveSourcesCount too")

        let fullDuplexAec = AdaptiveEchoShield().evaluate(
            EchoShieldInput(
                nowMs: 1_000,
                turnMode: "auto",
                voiceOutputMuted: false,
                modelResponding: true,
                modelRespondingAtMs: 900,
                activeLiveSourcesCount: 2,
                isExternalPlaybackActive: true,
                playbackEndedAtMs: 0,
                forcedHoldUntilMs: 1_500,
                frameRms: 0.05,
                noiseFloor: 0.005,
                fullDuplex: true,
                aecConfirmedOn: true
            )
        )
        #expect(!fullDuplexAec.shielded, "Confirmed full-duplex AEC ignores forced hold and external playback")

        let unconfirmed = AdaptiveEchoShield().evaluate(
            EchoShieldInput(
                nowMs: 1_000,
                turnMode: "auto",
                voiceOutputMuted: false,
                modelResponding: false,
                modelRespondingAtMs: 0,
                activeLiveSourcesCount: 0,
                isExternalPlaybackActive: true,
                playbackEndedAtMs: 0,
                forcedHoldUntilMs: 0,
                frameRms: 0.05,
                noiseFloor: 0.005,
                fullDuplex: true,
                aecConfirmedOn: false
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
}
