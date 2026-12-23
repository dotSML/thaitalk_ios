import Foundation
import Testing
@testable import KhuuCore

@Suite("LiveTurnBuffer and LiveSpeechGate hardening")
struct TurnBufferAndSpeechGateHardeningTests {
    @Test("Turn buffer never drops provisional-only input when draining or merging")
    func provisionalInputSurvivesDrain() {
        let single = LiveTurnBuffer()
        single.setProvisionalInput(turnId: 4, text: "สวัสดี", nowMs: 100)
        single.appendOutput(text: "Hello", turnId: 4, nowMs: 120)
        let completed = single.completeTurnOrDrain(turnId: nil, drainWhenMissing: false)
        #expect(completed.input == "สวัสดี")
        #expect(completed.provisionalInput == nil)
        #expect(completed.output == "Hello")

        // Targeted completion returns a live snapshot and keeps provisional input visible
        // instead of silently discarding it.
        let targeted = LiveTurnBuffer()
        targeted.setProvisionalInput(turnId: 4, text: "สวัสดี", nowMs: 100)
        targeted.appendOutput(text: "Hello", turnId: 4, nowMs: 120)
        let targetedCompleted = targeted.completeTurnOrDrain(turnId: 4, drainWhenMissing: false)
        #expect(targetedCompleted.provisionalInput == "สวัสดี")

        let merged = LiveTurnBuffer()
        merged.setProvisionalInput(turnId: 1, text: " provisional one", nowMs: 100)
        merged.appendOutput(text: "One", turnId: 1, nowMs: 110)
        merged.appendInput(text: "two", turnId: 2, nowMs: 120)
        merged.setProvisionalInput(turnId: 2, text: " tail", nowMs: 130)
        merged.appendOutput(text: "Two", turnId: 2, nowMs: 140)
        let drained = merged.completeTurnOrDrain(turnId: 99, drainWhenMissing: true)
        #expect(drained.input == "provisional one two tail")
        #expect(drained.output == "One Two")
        #expect(drained.provisionalInput == nil)

        // Both finalized prefix and provisional tail are retained in order during drain.
        let both = LiveTurnBuffer()
        both.appendInput(text: "Hello", turnId: 1, nowMs: 10)
        both.setProvisionalInput(turnId: 1, text: "world", nowMs: 20)
        both.appendOutput(text: "Hi", turnId: 1, nowMs: 30)
        let combined = both.completeTurnOrDrain(turnId: nil)
        #expect(combined.input == "Hello world")
    }

    @Test("Turn buffer preserves coherent single-turn languages and speaker tuple")
    func bufferMetadataCoherence() {
        let buffer = LiveTurnBuffer()
        buffer.appendInput(text: "Hello", turnId: 1, nowMs: 10, sourceLang: .en, targetLang: .th)
        buffer.appendOutput(text: "สวัสดี", turnId: 1, nowMs: 20)
        let single = buffer.completeTurnOrDrain(turnId: 1)
        #expect(single.sourceLang == .en)
        #expect(single.targetLang == .th)

        // Partial language pairs are cleared instead of exposing an incoherent half.
        let partial = LiveTurnBuffer()
        partial.appendInput(text: "Hello", turnId: 1, nowMs: 10)
        partial.appendOutput(text: "Hi", turnId: 1, nowMs: 20)
        partial.setInputMetadata(
            turnId: 1,
            meta: LiveTurnInputMetadata(speakerId: "spk_1"),
            nowMs: 30
        )
        let missing = partial.completeTurnOrDrain(turnId: 1)
        #expect(missing.sourceLang == nil)
        #expect(missing.targetLang == nil)

        // Multi-turn merge picks one speaker tuple rather than mixing fields across turns.
        let multi = LiveTurnBuffer()
        multi.appendInput(text: "first", turnId: 1, nowMs: 10)
        multi.setInputMetadata(
            turnId: 1,
            meta: LiveTurnInputMetadata(
                speakerId: "spk_1",
                speakerLabel: "May",
                speakerColorIndex: 3,
                speakerVoiceStatus: .cloned
            ),
            nowMs: 10
        )
        multi.appendOutput(text: "one", turnId: 1, nowMs: 20)
        multi.appendInput(text: "second", turnId: 2, nowMs: 30)
        multi.setInputMetadata(
            turnId: 2,
            meta: LiveTurnInputMetadata(speakerId: "spk_2"),
            nowMs: 30
        )
        multi.appendOutput(text: "two", turnId: 2, nowMs: 40)
        let merged = multi.completeTurnOrDrain(turnId: nil, drainWhenMissing: true)
        #expect(merged.speakerId == "spk_2")
        #expect(merged.speakerLabel == nil)
        #expect(merged.speakerColorIndex == nil)
        #expect(merged.speakerVoiceStatus == nil)
        #expect(merged.sourceLang == nil)
        #expect(merged.targetLang == nil)
    }

    @Test("Turn buffer distinguishes finalized output from volatile provisional output")
    func outputFinalityAndVolatileCommit() {
        let buffer = LiveTurnBuffer()
        buffer.appendOutput(text: "Hello", turnId: 1, nowMs: 10, isFinal: true)
        buffer.appendOutput(text: " world", turnId: 1, nowMs: 20, isFinal: false)
        let provisional = buffer.getTurn(1)
        #expect(provisional?.committedText == "Hello")
        #expect(provisional?.volatileTailText == " world")
        #expect(provisional?.output == "Hello world")

        buffer.appendOutput(text: "!", turnId: 1, nowMs: 30, isFinal: true)
        let committed = buffer.getTurn(1)
        #expect(committed?.committedText == "Hello world!")
        #expect(committed?.volatileTailText == "")
        #expect(committed?.output == "Hello world!")

        buffer.appendOutput(text: " next", turnId: 1, nowMs: 40, isFinal: false)
        let promoted = buffer.commitVolatileOutput(turnId: 1, nowMs: 50)
        #expect(promoted?.committedText == "Hello world! next")
        #expect(promoted?.volatileTailText == "")
        #expect(promoted?.output == "Hello world! next")
    }

    @Test("touchTurn zero wildcard is explicit and tested")
    func touchTurnZeroWildcard() {
        let buffer = LiveTurnBuffer()
        buffer.appendInput(text: "one", turnId: 1, nowMs: 100)
        buffer.appendInput(text: "two", turnId: 2, nowMs: 100)
        buffer.touchTurn(0, nowMs: 500)
        #expect(buffer.getTurn(1)?.updatedAtMs == 500)
        #expect(buffer.getTurn(2)?.updatedAtMs == 500)

        buffer.touchTurn(2, nowMs: 900)
        #expect(buffer.getTurn(1)?.updatedAtMs == 500)
        #expect(buffer.getTurn(2)?.updatedAtMs == 900)
    }

    @Test("Speech gate preserves speech flag across turnComplete during hangover")
    func speechGateHangoverFlag() {
        let gate = LiveSpeechGate(initialConfig: LiveSpeechGateConfig(hangoverMs: 60, minOnsetMs: 20))
        let silence = PCMCodec.silenceBase64(sampleCount: 320)
        let speech = "UklGRg=="
        _ = gate.evaluateFrame(
            SpeechGateFrameInput(
                pcmBase64: speech,
                silenceBase64: silence,
                samplesLength: 320,
                frameRms: 0.1,
                noiseFloor: 0.002,
                isProcessorSpeech: true,
                nowMs: 0
            )
        )
        let hangoverFrame = gate.evaluateFrame(
            SpeechGateFrameInput(
                pcmBase64: speech,
                silenceBase64: silence,
                samplesLength: 320,
                frameRms: 0.0002,
                noiseFloor: 0.002,
                nowMs: 20,
                applyBoundaryFade: false
            )
        )
        #expect(hangoverFrame.gateOpen)
        gate.onTurnCompleted()
        #expect(gate.hasSentSpeechSinceTurnReset)

        // Exhaust hangover and emit the closed frame, then completing clears the flag.
        _ = gate.evaluateFrame(
            SpeechGateFrameInput(
                pcmBase64: speech,
                silenceBase64: silence,
                samplesLength: 320,
                frameRms: 0.0002,
                noiseFloor: 0.002,
                nowMs: 40,
                applyBoundaryFade: false
            )
        )
        let closed = gate.evaluateFrame(
            SpeechGateFrameInput(
                pcmBase64: speech,
                silenceBase64: silence,
                samplesLength: 320,
                frameRms: 0.0002,
                noiseFloor: 0.002,
                nowMs: 60,
                applyBoundaryFade: false
            )
        )
        #expect(!closed.gateOpen)
        gate.onTurnCompleted()
        #expect(!gate.hasSentSpeechSinceTurnReset)
    }

    @Test("Speech gate onShielded clears pending silence-skip debt")
    func speechGateShieldedClearsDebt() {
        let gate = LiveSpeechGate(
            initialConfig: LiveSpeechGateConfig(hangoverMs: 0, preRollMs: 200, minOnsetMs: 20)
        )
        let silence = PCMCodec.silenceBase64(sampleCount: 320)
        let speech = "UklGRg=="
        for index in 0..<10 {
            _ = gate.evaluateFrame(
                SpeechGateFrameInput(
                    pcmBase64: speech,
                    silenceBase64: silence,
                    samplesLength: 320,
                    frameRms: 0.0004,
                    noiseFloor: 0.001,
                    nowMs: Double(index * 20),
                    frameDurationMs: 20,
                    applyBoundaryFade: false
                )
            )
        }
        let opened = gate.evaluateFrame(
            SpeechGateFrameInput(
                pcmBase64: speech,
                silenceBase64: silence,
                samplesLength: 320,
                frameRms: 0.08,
                noiseFloor: 0.001,
                isProcessorSpeech: true,
                nowMs: 200,
                frameDurationMs: 20,
                coalescePreRoll: false,
                applyBoundaryFade: false
            )
        )
        #expect(opened.gateOpen)
        #expect(opened.framesToSend.count == 11)

        gate.onShielded()
        let next = gate.evaluateFrame(
            SpeechGateFrameInput(
                pcmBase64: speech,
                silenceBase64: silence,
                samplesLength: 320,
                frameRms: 0.0004,
                noiseFloor: 0.001,
                nowMs: 220,
                frameDurationMs: 20,
                applyBoundaryFade: false
            )
        )
        #expect(!next.gateOpen)
        #expect(next.framesToSend == [silence])
    }

    @Test("Speech gate derives consistent frame timing from samples and sample rate")
    func speechGateConsistentFrameTiming() {
        let silence = PCMCodec.silenceBase64(sampleCount: 320)
        let frame = "UklGRg=="

        // 320 samples at 8 kHz is a 40 ms frame, so a 40 ms onset opens on the first frame.
        let narrowband = LiveSpeechGate(initialConfig: LiveSpeechGateConfig(hangoverMs: 0, minOnsetMs: 40))
        let wideFrame = narrowband.evaluateFrame(
            SpeechGateFrameInput(
                pcmBase64: frame,
                silenceBase64: silence,
                samplesLength: 320,
                frameRms: 0.08,
                noiseFloor: 0.001,
                nowMs: 0,
                sampleRate: 8000,
                applyBoundaryFade: false
            )
        )
        #expect(wideFrame.gateOpen)

        // 160 samples at 16 kHz is 10 ms; 40 ms onset requires four frames.
        let normal = LiveSpeechGate(initialConfig: LiveSpeechGateConfig(hangoverMs: 0, minOnsetMs: 40))
        var opened = false
        for index in 0..<3 {
            let res = normal.evaluateFrame(
                SpeechGateFrameInput(
                    pcmBase64: frame,
                    silenceBase64: silence,
                    samplesLength: 160,
                    frameRms: 0.08,
                    noiseFloor: 0.001,
                    nowMs: Double(index * 10),
                    sampleRate: 16000,
                    applyBoundaryFade: false
                )
            )
            opened = res.gateOpen
        }
        #expect(!opened)
        let fourth = normal.evaluateFrame(
            SpeechGateFrameInput(
                pcmBase64: frame,
                silenceBase64: silence,
                samplesLength: 160,
                frameRms: 0.08,
                noiseFloor: 0.001,
                nowMs: 30,
                sampleRate: 16000,
                applyBoundaryFade: false
            )
        )
        #expect(fourth.gateOpen)
    }

    @Test("Whisper-safe far-field speech and soft playback barge-in open at tuned thresholds")
    func whisperSafeFarFieldSoftVoiceThresholds() {
        let silence = PCMCodec.silenceBase64(sampleCount: 320)
        let frame = "UklGRg=="

        // Soft far-field speech (~0.0012 RMS) at a low tabletop noise floor opens on the
        // 40ms whisperSafe onset instead of being clipped.
        let idleGate = LiveSpeechGate()
        for index in 0..<2 {
            let res = idleGate.evaluateFrame(
                SpeechGateFrameInput(
                    pcmBase64: frame,
                    silenceBase64: silence,
                    samplesLength: 320,
                    frameRms: 0.0012,
                    noiseFloor: 0.0006,
                    nowMs: Double(index * 20),
                    frameDurationMs: 20,
                    whisperSafe: true,
                    aecConfirmedOn: true,
                    coalescePreRoll: false,
                    applyBoundaryFade: false
                )
            )
            if index == 0 {
                #expect(!res.gateOpen)
            } else {
                #expect(res.gateOpen)
            }
        }

        // Soft playback barge-in (~0.0032 RMS) opens after the 60ms playback onset.
        let playbackGate = LiveSpeechGate()
        for index in 0..<3 {
            let res = playbackGate.evaluateFrame(
                SpeechGateFrameInput(
                    pcmBase64: frame,
                    silenceBase64: silence,
                    samplesLength: 320,
                    frameRms: 0.0032,
                    noiseFloor: 0.0006,
                    playbackActive: true,
                    nowMs: Double(index * 20),
                    frameDurationMs: 20,
                    whisperSafe: true,
                    aecConfirmedOn: true,
                    coalescePreRoll: false,
                    applyBoundaryFade: false
                )
            )
            if index < 2 {
                #expect(!res.gateOpen)
            } else {
                #expect(res.gateOpen)
            }
        }
        #expect(LiveSpeechGate.playbackOnsetMs == 60)
    }

    @Test("Speech gate opens for rejected-noise speech above threshold with only a +20ms onset cushion")
    func speechGateRejectedNoiseStrongForegroundOnset() {
        let gate = LiveSpeechGate(
            initialConfig: LiveSpeechGateConfig(hangoverMs: 0, preRollMs: 400, minOnsetMs: 40)
        )
        let silence = PCMCodec.silenceBase64(sampleCount: 320)
        let frame = "UklGRg=="
        // Rejected noise is advisory only: minOnsetMs 40 + 20ms rejected-noise cushion = 60ms onset.
        var opened = false
        for index in 0..<4 {
            let result = gate.evaluateFrame(
                SpeechGateFrameInput(
                    pcmBase64: frame,
                    silenceBase64: silence,
                    samplesLength: 320,
                    frameRms: 0.02,
                    noiseFloor: 0.002,
                    isProcessorSpeech: false,
                    isRejectedNoise: true,
                    nowMs: Double(index * 20),
                    frameDurationMs: 20,
                    coalescePreRoll: false,
                    applyBoundaryFade: false
                )
            )
            opened = result.gateOpen
            if index < 2 {
                #expect(!opened, "Rejected-noise onset requires 40ms + 20ms cushion (60ms)")
            }
        }
        #expect(opened, "Rejected noise must never veto speech above threshold")

        // Frames below the active threshold stay blocked even with rejected-noise soft onset.
        // With whisperSafe=false, noiseFloor 0.002 uses the standard idle threshold
        // max(0.0055, 0.002 * 1.65 = 0.0033) = 0.0055.
        let noisyGate = LiveSpeechGate(
            initialConfig: LiveSpeechGateConfig(hangoverMs: 0, preRollMs: 400, minOnsetMs: 40)
        )
        for index in 0..<10 {
            let result = noisyGate.evaluateFrame(
                SpeechGateFrameInput(
                    pcmBase64: frame,
                    silenceBase64: silence,
                    samplesLength: 320,
                    frameRms: 0.003,
                    noiseFloor: 0.002,
                    isProcessorSpeech: false,
                    isRejectedNoise: true,
                    nowMs: Double(index * 20),
                    frameDurationMs: 20,
                    coalescePreRoll: false,
                    applyBoundaryFade: false
                )
            )
            #expect(!result.gateOpen)
        }
    }

    @Test("LiveTurnBuffer replaceOutput replaces final and volatile output and wire decodes replaceText")
    func turnBufferReplaceOutputAndWireDecode() throws {
        let buffer = LiveTurnBuffer()
        _ = buffer.appendOutput(text: "direct", turnId: 4, nowMs: 100)
        _ = buffer.appendOutput(text: " tail", turnId: 4, nowMs: 110, isFinal: false)
        let snapshot = buffer.replaceOutput(
            text: "polished text",
            turnId: 4,
            nowMs: 1_234,
            sourceLang: .en,
            targetLang: .th
        )
        #expect(snapshot.committedText == "polished text")
        #expect(snapshot.volatileTailText.isEmpty)
        #expect(snapshot.output == "polished text")
        #expect(snapshot.sourceLang == .en)
        #expect(snapshot.targetLang == .th)
        #expect(snapshot.updatedAtMs == 1_234)

        let data = Data(
            #"{"type":"outputTranscript","text":"","replaceText":"polished text","turnId":4,"sourceLang":"en","targetLang":"th"}"#.utf8
        )
        let frame = try ServerLiveFrame.decode(from: data)
        #expect(
            frame == .outputTranscript(
                text: "",
                turnId: 4,
                sourceLang: .en,
                targetLang: .th,
                replaceText: "polished text"
            )
        )
    }

    @Test("Speech gate keeps pre-roll debt repayment after a boundary-fade closure")
    func speechGateBoundaryFadeDebtRepayment() {
        let gate = LiveSpeechGate(
            initialConfig: LiveSpeechGateConfig(hangoverMs: 0, preRollMs: 200, minOnsetMs: 20)
        )
        let silence = PCMCodec.silenceBase64(sampleCount: 320)
        let frame = "UklGRg=="
        for index in 0..<10 {
            _ = gate.evaluateFrame(
                SpeechGateFrameInput(
                    pcmBase64: frame,
                    silenceBase64: silence,
                    samplesLength: 320,
                    frameRms: 0.0004,
                    noiseFloor: 0.001,
                    nowMs: Double(index * 20),
                    frameDurationMs: 20,
                    applyBoundaryFade: false
                )
            )
        }
        let opened = gate.evaluateFrame(
            SpeechGateFrameInput(
                pcmBase64: frame,
                silenceBase64: silence,
                samplesLength: 320,
                frameRms: 0.08,
                noiseFloor: 0.001,
                isProcessorSpeech: true,
                nowMs: 200,
                frameDurationMs: 20,
                coalescePreRoll: false,
                applyBoundaryFade: true
            )
        )
        #expect(opened.gateOpen)
        #expect(opened.framesToSend.count == 11)

        let closed = gate.evaluateFrame(
            SpeechGateFrameInput(
                pcmBase64: frame,
                silenceBase64: silence,
                samplesLength: 320,
                frameRms: 0.0004,
                noiseFloor: 0.001,
                nowMs: 220,
                frameDurationMs: 20,
                applyBoundaryFade: true
            )
        )
        #expect(!closed.gateOpen)
        #expect(closed.framesToSend.count == 1)
        #expect(closed.framesToSend[0] != silence)

        let skipped = gate.evaluateFrame(
            SpeechGateFrameInput(
                pcmBase64: frame,
                silenceBase64: silence,
                samplesLength: 320,
                frameRms: 0.0004,
                noiseFloor: 0.001,
                nowMs: 240,
                frameDurationMs: 20,
                applyBoundaryFade: false
            )
        )
        #expect(skipped.framesToSend.isEmpty)
    }

    @Test("Full-duplex AEC gate keeps an open gate across playback start and uses gentle idle thresholds")
    func speechGateFullDuplexAecPlaybackTransparency() {
        let config = LiveSpeechGateConfig(hangoverMs: 1_900, playbackHangoverMs: 700, preRollMs: 400, minOnsetMs: 20)
        let gate = LiveSpeechGate(initialConfig: config)
        let silence = PCMCodec.silenceBase64(sampleCount: 320)
        let frame = "UklGRg=="
        let opened = gate.evaluateFrame(
            SpeechGateFrameInput(
                pcmBase64: frame,
                silenceBase64: silence,
                samplesLength: 320,
                frameRms: 0.08,
                noiseFloor: 0.001,
                isProcessorSpeech: true,
                playbackActive: false,
                nowMs: 0,
                frameDurationMs: 20,
                coalescePreRoll: false,
                applyBoundaryFade: false,
                fullDuplexAec: true
            )
        )
        #expect(opened.gateOpen)
        let duringPlayback = gate.evaluateFrame(
            SpeechGateFrameInput(
                pcmBase64: frame,
                silenceBase64: silence,
                samplesLength: 320,
                frameRms: 0.0005,
                noiseFloor: 0.001,
                playbackActive: true,
                nowMs: 20,
                frameDurationMs: 20,
                coalescePreRoll: false,
                applyBoundaryFade: false,
                fullDuplexAec: true
            )
        )
        #expect(duringPlayback.gateOpen, "Full-duplex AEC must not close an open gate on playback start")

        // Soft far-field speech during playback opens on the gentle idle threshold when AEC is active.
        let fresh = LiveSpeechGate(initialConfig: config)
        let soft = fresh.evaluateFrame(
            SpeechGateFrameInput(
                pcmBase64: frame,
                silenceBase64: silence,
                samplesLength: 320,
                frameRms: 0.0012,
                noiseFloor: 0.0006,
                playbackActive: true,
                nowMs: 0,
                frameDurationMs: 20,
                whisperSafe: true,
                aecConfirmedOn: true,
                coalescePreRoll: false,
                applyBoundaryFade: false,
                fullDuplexAec: true
            )
        )
        #expect(soft.gateOpen)

        // Control without full-duplex AEC uses the stricter playback barge-in threshold (0.003).
        let control = LiveSpeechGate(initialConfig: config)
        let blocked = control.evaluateFrame(
            SpeechGateFrameInput(
                pcmBase64: frame,
                silenceBase64: silence,
                samplesLength: 320,
                frameRms: 0.0012,
                noiseFloor: 0.0006,
                playbackActive: true,
                nowMs: 0,
                frameDurationMs: 20,
                whisperSafe: true,
                aecConfirmedOn: true,
                coalescePreRoll: false,
                applyBoundaryFade: false,
                fullDuplexAec: false
            )
        )
        #expect(!blocked.gateOpen)
    }
}
