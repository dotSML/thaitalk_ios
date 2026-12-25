import Foundation
import Testing
@testable import KhuuCore

@Suite("LiveTurnBuffer and LiveSpeechGate hardening")
struct TurnBufferAndSpeechGateHardeningTests {
    private func gateInput(
        pcmBase64: String,
        silenceBase64: String,
        samplesLength: Int = 320,
        frameRms: Double,
        noiseFloor: Double,
        isProcessorSpeech: Bool = false,
        isRejectedNoise: Bool = false,
        playbackActive: Bool = false,
        simultaneousMode: Bool = false,
        nowMs: Double,
        frameDurationMs: Double? = nil,
        sampleRate: Double = 16_000,
        whisperSafe: Bool = false,
        aecConfirmedOn: Bool = true,
        coalescePreRoll: Bool = true,
        applyBoundaryFade: Bool = true,
        config: LiveSpeechGateConfig? = nil,
        fullDuplexAec: Bool = false
    ) -> SpeechGateFrameInput {
        SpeechGateFrameInput(
            pcmBase64: pcmBase64,
            silenceBase64: silenceBase64,
            samplesLength: samplesLength,
            frameRms: frameRms,
            noiseFloor: noiseFloor,
            isProcessorSpeech: isProcessorSpeech,
            isRejectedNoise: isRejectedNoise,
            playbackActive: playbackActive,
            simultaneousMode: simultaneousMode,
            nowMs: nowMs,
            frameDurationMs: frameDurationMs,
            sampleRate: sampleRate,
            whisperSafe: whisperSafe,
            aecConfirmedOn: aecConfirmedOn,
            coalescePreRoll: coalescePreRoll,
            applyBoundaryFade: applyBoundaryFade,
            config: config,
            fullDuplexAec: fullDuplexAec
        )
    }

    private func preRollPrimedGate() -> (gate: LiveSpeechGate, silence: String, frame: String) {
        let gate = LiveSpeechGate(
            initialConfig: LiveSpeechGateConfig(hangoverMs: 0, preRollMs: 200, minOnsetMs: 20)
        )
        let silence = PCMCodec.silenceBase64(sampleCount: 320)
        let frame = "UklGRg=="
        for index in 0..<10 {
            _ = gate.evaluateFrame(
                gateInput(
                    pcmBase64: frame,
                    silenceBase64: silence,
                    frameRms: 0.0004,
                    noiseFloor: 0.001,
                    nowMs: Double(index * 20),
                    frameDurationMs: 20,
                    applyBoundaryFade: false
                )
            )
        }
        return (gate, silence, frame)
    }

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
            meta: LiveTurnInputMetadata(speakerId: "spk_1"),
            nowMs: 30
        )
        multi.appendOutput(text: "two", turnId: 2, nowMs: 40)
        let merged = multi.completeTurnOrDrain(turnId: nil, drainWhenMissing: true)
        #expect(merged.speakerId == "spk_1")
        #expect(merged.speakerLabel == nil)
        #expect(merged.speakerColorIndex == nil)
        #expect(merged.speakerVoiceStatus == nil)
        #expect(merged.sourceLang == nil)
        #expect(merged.targetLang == nil)
    }

    @Test("setInputMetadata clears stale speaker tuple when speakerId changes")
    func speakerMetadataTupleResetsOnSpeakerChange() {
        let buffer = LiveTurnBuffer()
        buffer.appendInput(text: "Hello", turnId: 1, nowMs: 10)
        buffer.setInputMetadata(
            turnId: 1,
            meta: LiveTurnInputMetadata(
                speakerId: "spk_1",
                speakerLabel: "May",
                speakerColorIndex: 3,
                speakerVoiceStatus: .cloned
            ),
            nowMs: 20
        )

        // Speaker change with only a color clears the old label/voice tuple.
        let switched = buffer.setInputMetadata(
            turnId: 1,
            meta: LiveTurnInputMetadata(
                speakerId: "spk_2",
                speakerColorIndex: 4
            ),
            nowMs: 30
        )
        #expect(switched.speakerId == "spk_2")
        #expect(switched.speakerLabel == nil)
        #expect(switched.speakerColorIndex == 4)
        #expect(switched.speakerVoiceStatus == nil)

        // Same-speaker metadata updates still preserve unspecified tuple fields.
        let same = buffer.setInputMetadata(
            turnId: 1,
            meta: LiveTurnInputMetadata(
                speakerId: " spk_2 ",
                speakerLabel: "Nok"
            ),
            nowMs: 40
        )
        #expect(same.speakerId == "spk_2")
        #expect(same.speakerLabel == "Nok")
        #expect(same.speakerColorIndex == 4)
        #expect(same.speakerVoiceStatus == nil)

        // Another speaker change with only a voice status clears stale label/color.
        let cleared = buffer.setInputMetadata(
            turnId: 1,
            meta: LiveTurnInputMetadata(
                speakerId: "spk_3",
                speakerVoiceStatus: .preset
            ),
            nowMs: 50
        )
        #expect(cleared.speakerId == "spk_3")
        #expect(cleared.speakerLabel == nil)
        #expect(cleared.speakerColorIndex == nil)
        #expect(cleared.speakerVoiceStatus == .preset)

        // A speaker change may populate a fresh coherent tuple from the same frame.
        let fresh = buffer.setInputMetadata(
            turnId: 1,
            meta: LiveTurnInputMetadata(
                speakerId: "spk_4",
                speakerLabel: "Somchai",
                speakerColorIndex: 5,
                speakerVoiceStatus: .failed
            ),
            nowMs: 60
        )
        #expect(fresh.speakerId == "spk_4")
        #expect(fresh.speakerLabel == "Somchai")
        #expect(fresh.speakerColorIndex == 5)
        #expect(fresh.speakerVoiceStatus == .failed)
    }

    @Test("completeTurnOrDrain drains oldest only when distinct Gathering speakers are buffered")
    func multiSpeakerDrainPreservesOtherSpeakerTurns() {
        let buffer = LiveTurnBuffer()
        buffer.appendInput(text: "first", turnId: 1, nowMs: 10)
        buffer.setInputMetadata(
            turnId: 1,
            meta: LiveTurnInputMetadata(
                speakerId: "spk_1",
                speakerLabel: "May",
                speakerColorIndex: 0,
                speakerVoiceStatus: .preset
            ),
            nowMs: 11
        )
        buffer.appendOutput(text: "one", turnId: 1, nowMs: 12)

        buffer.appendInput(text: "second", turnId: 2, nowMs: 20)
        buffer.setInputMetadata(
            turnId: 2,
            meta: LiveTurnInputMetadata(
                speakerId: "spk_2",
                speakerLabel: "Somchai",
                speakerColorIndex: 1,
                speakerVoiceStatus: .cloned
            ),
            nowMs: 21
        )
        buffer.appendOutput(text: "two", turnId: 2, nowMs: 22)

        let oldest = buffer.completeTurnOrDrain(turnId: nil, drainWhenMissing: false)
        #expect(oldest.turnId == 1)
        #expect(oldest.input == "first")
        #expect(oldest.output == "one")
        #expect(oldest.speakerId == "spk_1")
        #expect(oldest.speakerLabel == "May")
        #expect(oldest.speakerColorIndex == 0)
        #expect(oldest.speakerVoiceStatus == .preset)

        // Remaining speaker turn stays intact and drains on its own turnComplete.
        let remaining = buffer.getTurn(2)
        #expect(remaining?.input == "second")
        #expect(remaining?.output == "two")
        #expect(remaining?.speakerId == "spk_2")
        let second = buffer.completeTurnOrDrain(turnId: 2, drainWhenMissing: false)
        #expect(second.turnId == 2)
        #expect(second.input == "second")
        #expect(second.output == "two")
        #expect(second.speakerId == "spk_2")
        #expect(second.speakerLabel == "Somchai")
        #expect(second.speakerColorIndex == 1)
        #expect(second.speakerVoiceStatus == .cloned)
        #expect(buffer.getTurn(1) == nil)
        #expect(buffer.getTurn(2) == nil)

        // Same-speaker multi-turn drain keeps the existing merged behavior.
        let sameSpeaker = LiveTurnBuffer()
        sameSpeaker.appendInput(text: "alpha", turnId: 1, nowMs: 10)
        sameSpeaker.setInputMetadata(
            turnId: 1,
            meta: LiveTurnInputMetadata(speakerId: "spk_1"),
            nowMs: 11
        )
        sameSpeaker.appendOutput(text: "A", turnId: 1, nowMs: 12)
        sameSpeaker.appendInput(text: "beta", turnId: 2, nowMs: 20)
        sameSpeaker.setInputMetadata(
            turnId: 2,
            meta: LiveTurnInputMetadata(speakerId: " spk_1 "),
            nowMs: 21
        )
        sameSpeaker.appendOutput(text: "B", turnId: 2, nowMs: 22)
        let mergedSame = sameSpeaker.completeTurnOrDrain(turnId: nil, drainWhenMissing: false)
        #expect(mergedSame.turnId == 2)
        #expect(mergedSame.input == "alpha beta")
        #expect(mergedSame.output == "A B")
        #expect(mergedSame.speakerId == "spk_1")
        #expect(sameSpeaker.getTurn(1) == nil)
        #expect(sameSpeaker.getTurn(2) == nil)

        // Untagged multi-turn drain keeps the existing merged behavior.
        let untagged = LiveTurnBuffer()
        untagged.appendInput(text: "one", turnId: 1, nowMs: 10)
        untagged.appendOutput(text: "1", turnId: 1, nowMs: 11)
        untagged.appendInput(text: "two", turnId: 2, nowMs: 20)
        untagged.appendOutput(text: "2", turnId: 2, nowMs: 21)
        let mergedUntagged = untagged.completeTurnOrDrain(turnId: nil, drainWhenMissing: false)
        #expect(mergedUntagged.input == "one two")
        #expect(mergedUntagged.output == "1 2")
        #expect(mergedUntagged.speakerId == nil)
        #expect(untagged.getTurn(1) == nil)
        #expect(untagged.getTurn(2) == nil)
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
            gateInput(
                pcmBase64: speech,
                silenceBase64: silence,
                frameRms: 0.1,
                noiseFloor: 0.002,
                isProcessorSpeech: true,
                nowMs: 0
            )
        )
        let hangoverFrame = gate.evaluateFrame(
            gateInput(
                pcmBase64: speech,
                silenceBase64: silence,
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
            gateInput(
                pcmBase64: speech,
                silenceBase64: silence,
                frameRms: 0.0002,
                noiseFloor: 0.002,
                nowMs: 40,
                applyBoundaryFade: false
            )
        )
        let closed = gate.evaluateFrame(
            gateInput(
                pcmBase64: speech,
                silenceBase64: silence,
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
        let (gate, silence, speech) = preRollPrimedGate()
        let opened = gate.evaluateFrame(
            gateInput(
                pcmBase64: speech,
                silenceBase64: silence,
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
            gateInput(
                pcmBase64: speech,
                silenceBase64: silence,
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
            gateInput(
                pcmBase64: frame,
                silenceBase64: silence,
                frameRms: 0.08,
                noiseFloor: 0.001,
                nowMs: 0,
                sampleRate: 8000,
                applyBoundaryFade: false
            )
        )
        #expect(wideFrame.gateOpen)

        // 160 samples at 16 kHz is 10 ms; a moderate frame below the 1.8x strong-onset
        // boost requires four frames for a 40 ms onset.
        let normal = LiveSpeechGate(initialConfig: LiveSpeechGateConfig(hangoverMs: 0, minOnsetMs: 40))
        var opened = false
        for index in 0..<3 {
            let res = normal.evaluateFrame(
                gateInput(
                    pcmBase64: frame,
                    silenceBase64: silence,
                    samplesLength: 160,
                    frameRms: 0.008,
                    noiseFloor: 0.001,
                    nowMs: Double(index * 10),
                    applyBoundaryFade: false
                )
            )
            opened = res.gateOpen
        }
        #expect(!opened)
        let fourth = normal.evaluateFrame(
            gateInput(
                pcmBase64: frame,
                silenceBase64: silence,
                samplesLength: 160,
                frameRms: 0.008,
                noiseFloor: 0.001,
                nowMs: 30,
                applyBoundaryFade: false
            )
        )
        #expect(fourth.gateOpen)
    }

    @Test("Single 20ms loud idle click stays closed while 40ms sustained speech opens and weak dips leak")
    func speechGateStrictSustainedIdleOnset() {
        let silence = PCMCodec.silenceBase64(sampleCount: 320)
        let frame = "UklGRg=="

        let clickGate = LiveSpeechGate(
            initialConfig: LiveSpeechGateConfig(hangoverMs: 0, preRollMs: 0, minOnsetMs: 40)
        )
        let click = clickGate.evaluateFrame(
            gateInput(
                pcmBase64: frame,
                silenceBase64: silence,
                frameRms: 0.08,
                noiseFloor: 0.002,
                nowMs: 0,
                frameDurationMs: 20,
                coalescePreRoll: false,
                applyBoundaryFade: false
            )
        )
        #expect(!click.gateOpen, "Loud single-frame 20ms idle click must never bypass the 40ms onset")
        let sustained = clickGate.evaluateFrame(
            gateInput(
                pcmBase64: frame,
                silenceBase64: silence,
                frameRms: 0.08,
                noiseFloor: 0.002,
                nowMs: 20,
                frameDurationMs: 20,
                coalescePreRoll: false,
                applyBoundaryFade: false
            )
        )
        #expect(sustained.gateOpen)

        // Weak idle frames below threshold still decay gently (40ms -> 30ms), preserving soft onset.
        let dipGate = LiveSpeechGate(
            initialConfig: LiveSpeechGateConfig(hangoverMs: 0, preRollMs: 0, minOnsetMs: 60)
        )
        #expect(!dipGate.evaluateFrame(gateInput(
            pcmBase64: frame,
            silenceBase64: silence,
            frameRms: 0.008,
            noiseFloor: 0.002,
            nowMs: 0,
            frameDurationMs: 20,
            coalescePreRoll: false,
            applyBoundaryFade: false
        )).gateOpen)
        #expect(!dipGate.evaluateFrame(gateInput(
            pcmBase64: frame,
            silenceBase64: silence,
            frameRms: 0.008,
            noiseFloor: 0.002,
            nowMs: 20,
            frameDurationMs: 20,
            coalescePreRoll: false,
            applyBoundaryFade: false
        )).gateOpen)
        #expect(!dipGate.evaluateFrame(gateInput(
            pcmBase64: frame,
            silenceBase64: silence,
            frameRms: 0.001,
            noiseFloor: 0.002,
            nowMs: 40,
            frameDurationMs: 20,
            coalescePreRoll: false,
            applyBoundaryFade: false
        )).gateOpen)
        // After 40ms progress -> 30ms after weak dip, next frame reaches 50 < 60, then 70 >= 60.
        let stillClosed = dipGate.evaluateFrame(gateInput(
            pcmBase64: frame,
            silenceBase64: silence,
            frameRms: 0.008,
            noiseFloor: 0.002,
            nowMs: 60,
            frameDurationMs: 20,
            coalescePreRoll: false,
            applyBoundaryFade: false
        ))
        #expect(!stillClosed.gateOpen)
        let reopened = dipGate.evaluateFrame(gateInput(
            pcmBase64: frame,
            silenceBase64: silence,
            frameRms: 0.008,
            noiseFloor: 0.002,
            nowMs: 80,
            frameDurationMs: 20,
            coalescePreRoll: false,
            applyBoundaryFade: false
        ))
        #expect(reopened.gateOpen)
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
                gateInput(
                    pcmBase64: frame,
                    silenceBase64: silence,
                    frameRms: 0.0012,
                    noiseFloor: 0.0006,
                    nowMs: Double(index * 20),
                    frameDurationMs: 20,
                    whisperSafe: true,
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
                gateInput(
                    pcmBase64: frame,
                    silenceBase64: silence,
                    frameRms: 0.0032,
                    noiseFloor: 0.0006,
                    playbackActive: true,
                    nowMs: Double(index * 20),
                    frameDurationMs: 20,
                    whisperSafe: true,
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
                gateInput(
                    pcmBase64: frame,
                    silenceBase64: silence,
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
                gateInput(
                    pcmBase64: frame,
                    silenceBase64: silence,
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
        let (gate, silence, frame) = preRollPrimedGate()
        let opened = gate.evaluateFrame(
            gateInput(
                pcmBase64: frame,
                silenceBase64: silence,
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
            gateInput(
                pcmBase64: frame,
                silenceBase64: silence,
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
            gateInput(
                pcmBase64: frame,
                silenceBase64: silence,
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
            gateInput(
                pcmBase64: frame,
                silenceBase64: silence,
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
            gateInput(
                pcmBase64: frame,
                silenceBase64: silence,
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

        // Residual VPIO AEC echo during playback must stay closed even if tagged processor speech.
        let fresh = LiveSpeechGate(initialConfig: config)
        let residual = fresh.evaluateFrame(
            gateInput(
                pcmBase64: frame,
                silenceBase64: silence,
                frameRms: 0.0012,
                noiseFloor: 0.0006,
                playbackActive: true,
                nowMs: 0,
                frameDurationMs: 20,
                whisperSafe: true,
                coalescePreRoll: false,
                applyBoundaryFade: false,
                fullDuplexAec: true
            )
        )
        #expect(!residual.gateOpen)
        let residualSpeechBypass = fresh.evaluateFrame(
            gateInput(
                pcmBase64: frame,
                silenceBase64: silence,
                frameRms: 0.004,
                noiseFloor: 0.0006,
                isProcessorSpeech: true,
                playbackActive: true,
                nowMs: 20,
                frameDurationMs: 20,
                whisperSafe: true,
                coalescePreRoll: false,
                applyBoundaryFade: false,
                fullDuplexAec: true
            )
        )
        #expect(!residualSpeechBypass.gateOpen)

        // Genuine human barge-in above the moderate 0.0065 AEC threshold opens after 60ms.
        let bargeIn = LiveSpeechGate(initialConfig: config)
        for index in 0..<3 {
            let res = bargeIn.evaluateFrame(
                gateInput(
                    pcmBase64: frame,
                    silenceBase64: silence,
                    frameRms: 0.007,
                    noiseFloor: 0.0006,
                    playbackActive: true,
                    nowMs: Double(index * 20),
                    frameDurationMs: 20,
                    whisperSafe: true,
                    coalescePreRoll: false,
                    applyBoundaryFade: false,
                    fullDuplexAec: true
                )
            )
            if index < 2 {
                #expect(!res.gateOpen)
            } else {
                #expect(res.gateOpen)
            }
        }

        // Control without full-duplex AEC uses the stricter playback barge-in threshold.
        let control = LiveSpeechGate(initialConfig: config)
        let blocked = control.evaluateFrame(
            gateInput(
                pcmBase64: frame,
                silenceBase64: silence,
                frameRms: 0.0012,
                noiseFloor: 0.0006,
                playbackActive: true,
                nowMs: 0,
                frameDurationMs: 20,
                whisperSafe: true,
                coalescePreRoll: false,
                applyBoundaryFade: false,
                fullDuplexAec: false
            )
        )
        #expect(!blocked.gateOpen)
    }

    @Test("evaluateFrame and evaluateRawFrame stay byte-identical across coalesce, fade, and skip paths")
    func rawAndBase64GateParity() {
        let config = LiveSpeechGateConfig(hangoverMs: 0, preRollMs: 200, minOnsetMs: 20)
        let baseGate = LiveSpeechGate(initialConfig: config)
        let rawGate = LiveSpeechGate(initialConfig: config)
        let silenceBytes = Data(count: 640)

        func bytes(_ id: Int) -> Data {
            Data(repeating: UInt8(truncatingIfNeeded: id + 1), count: 640)
        }
        func inputs(
            pcm: Data,
            rms: Double,
            processorSpeech: Bool = false,
            nowMs: Double,
            coalescePreRoll: Bool,
            applyBoundaryFade: Bool
        ) -> (SpeechGateFrameInput, SpeechGateRawFrameInput) {
            let base64 = pcm.base64EncodedString()
            let silenceBase64 = silenceBytes.base64EncodedString()
            let base = SpeechGateFrameInput(
                pcmBase64: base64,
                silenceBase64: silenceBase64,
                samplesLength: 320,
                frameRms: rms,
                noiseFloor: 0.001,
                isProcessorSpeech: processorSpeech,
                nowMs: nowMs,
                frameDurationMs: 20,
                coalescePreRoll: coalescePreRoll,
                applyBoundaryFade: applyBoundaryFade
            )
            let raw = SpeechGateRawFrameInput(
                pcm16: pcm,
                silencePCM16: silenceBytes,
                samplesLength: 320,
                frameRms: rms,
                noiseFloor: 0.001,
                isProcessorSpeech: processorSpeech,
                nowMs: nowMs,
                frameDurationMs: 20,
                coalescePreRoll: coalescePreRoll,
                applyBoundaryFade: applyBoundaryFade
            )
            return (base, raw)
        }
        func parity(
            _ label: String,
            _ base: SpeechGateFrameResult,
            _ raw: SpeechGateFrameResult
        ) {
            #expect(base.gateOpen == raw.gateOpen, "\(label) gateOpen")
            #expect(base.hasSpeechInTurn == raw.hasSpeechInTurn, "\(label) hasSpeechInTurn")
            #expect(base.framesPCM16.isEmpty, "\(label) base framesPCM16")
            #expect(raw.framesToSend.isEmpty, "\(label) raw framesToSend")
            #expect(
                base.framesToSend == raw.framesPCM16.map { $0.base64EncodedString() },
                "\(label) frames"
            )
        }

        // 10 idle pre-roll frames (sent as silence) followed by a speech onset with coalesce.
        for index in 0..<10 {
            let (baseIn, rawIn) = inputs(
                pcm: bytes(index),
                rms: 0.0004,
                nowMs: Double(index * 20),
                coalescePreRoll: true,
                applyBoundaryFade: false
            )
            let base = baseGate.evaluateFrame(baseIn)
            let raw = rawGate.evaluateRawFrame(rawIn)
            parity("idle\(index)", base, raw)
        }
        let (onsetBaseIn, onsetRawIn) = inputs(
            pcm: bytes(99),
            rms: 0.08,
            processorSpeech: true,
            nowMs: 200,
            coalescePreRoll: true,
            applyBoundaryFade: false
        )
        let onsetBase = baseGate.evaluateFrame(onsetBaseIn)
        let onsetRaw = rawGate.evaluateRawFrame(onsetRawIn)
        parity("onset", onsetBase, onsetRaw)
        #expect(onsetBase.gateOpen)
        #expect(onsetBase.framesToSend.count == 2)
        #expect(onsetRaw.framesPCM16.map(\.count) == [3520, 3520])
        #expect(onsetRaw.framesPCM16.reduce(0) { $0 + $1.count } == 11 * 640)

        // Boundary-faded closure produces identical bytes.
        let (fadeBaseIn, fadeRawIn) = inputs(
            pcm: bytes(50),
            rms: 0.0004,
            nowMs: 220,
            coalescePreRoll: false,
            applyBoundaryFade: true
        )
        let fadeBase = baseGate.evaluateFrame(fadeBaseIn)
        let fadeRaw = rawGate.evaluateRawFrame(fadeRawIn)
        parity("boundaryFade", fadeBase, fadeRaw)
        #expect(!fadeBase.gateOpen)
        #expect(fadeBase.hasSpeechInTurn)
        #expect(fadeBase.framesToSend.count == 1)
        #expect(fadeRaw.framesPCM16 != [bytes(50)])

        // Debt repayment skip returns no frames on both paths.
        let (skipBaseIn, skipRawIn) = inputs(
            pcm: bytes(60),
            rms: 0.0004,
            nowMs: 240,
            coalescePreRoll: false,
            applyBoundaryFade: false
        )
        let skipBase = baseGate.evaluateFrame(skipBaseIn)
        let skipRaw = rawGate.evaluateRawFrame(skipRawIn)
        parity("debtSkip", skipBase, skipRaw)
        #expect(skipBase.framesToSend.isEmpty)
        #expect(!skipBase.gateOpen)
    }

    @Test("Legacy Base64 payloads preserve invalid and non-canonical strings until fading")
    func legacyBase64PassthroughAndFade() {
        let silence = Data(count: 640).base64EncodedString()

        // Invalid Base64 opens directly with its original representation.
        let invalidGate = LiveSpeechGate(
            initialConfig: LiveSpeechGateConfig(hangoverMs: 0, preRollMs: 0, minOnsetMs: 20)
        )
        let opened = invalidGate.evaluateFrame(
            SpeechGateFrameInput(
                pcmBase64: "!!!!",
                silenceBase64: silence,
                samplesLength: 320,
                frameRms: 0.08,
                noiseFloor: 0.001,
                isProcessorSpeech: true,
                nowMs: 0,
                frameDurationMs: 20,
                coalescePreRoll: false,
                applyBoundaryFade: false
            )
        )
        #expect(opened.gateOpen)
        #expect(opened.framesToSend == ["!!!!"])

        // Invalid payload bypasses the boundary fade (not decodable) and passes through.
        let closedInvalid = invalidGate.evaluateFrame(
            SpeechGateFrameInput(
                pcmBase64: "!!!!",
                silenceBase64: silence,
                samplesLength: 320,
                frameRms: 0.0004,
                noiseFloor: 0.001,
                nowMs: 20,
                frameDurationMs: 20,
                coalescePreRoll: false,
                applyBoundaryFade: true
            )
        )
        #expect(!closedInvalid.gateOpen)
        #expect(closedInvalid.framesToSend == ["!!!!"])

        // Non-canonical decodable Base64 ("AQJ=" decodes to [1,2] but canonical is "AQI=").
        let nonCanonicalGate = LiveSpeechGate(
            initialConfig: LiveSpeechGateConfig(hangoverMs: 0, preRollMs: 0, minOnsetMs: 20)
        )
        let nonCanonicalOpen = nonCanonicalGate.evaluateFrame(
            SpeechGateFrameInput(
                pcmBase64: "AQJ=",
                silenceBase64: silence,
                samplesLength: 320,
                frameRms: 0.08,
                noiseFloor: 0.001,
                isProcessorSpeech: true,
                nowMs: 0,
                frameDurationMs: 20,
                coalescePreRoll: false,
                applyBoundaryFade: false
            )
        )
        #expect(nonCanonicalOpen.framesToSend == ["AQJ="])

        // Decodable non-canonical payload fades the decoded sample and re-encodes canonically.
        let nonCanonicalClosed = nonCanonicalGate.evaluateFrame(
            SpeechGateFrameInput(
                pcmBase64: "AQJ=",
                silenceBase64: silence,
                samplesLength: 320,
                frameRms: 0.0004,
                noiseFloor: 0.001,
                nowMs: 20,
                frameDurationMs: 20,
                coalescePreRoll: false,
                applyBoundaryFade: true
            )
        )
        #expect(!nonCanonicalClosed.gateOpen)
        #expect(nonCanonicalClosed.framesToSend == [Data([0, 0]).base64EncodedString()])

        // Coalescing a pre-roll containing invalid Base64 returns all payloads unchanged.
        let coalesceGate = LiveSpeechGate(
            initialConfig: LiveSpeechGateConfig(hangoverMs: 0, preRollMs: 20, minOnsetMs: 20)
        )
        _ = coalesceGate.evaluateFrame(
            SpeechGateFrameInput(
                pcmBase64: "!!!!",
                silenceBase64: silence,
                samplesLength: 320,
                frameRms: 0.0004,
                noiseFloor: 0.001,
                nowMs: 0,
                frameDurationMs: 20,
                coalescePreRoll: true,
                applyBoundaryFade: false
            )
        )
        let coalescedOnset = coalesceGate.evaluateFrame(
            SpeechGateFrameInput(
                pcmBase64: "AQI=",
                silenceBase64: silence,
                samplesLength: 320,
                frameRms: 0.08,
                noiseFloor: 0.001,
                isProcessorSpeech: true,
                nowMs: 20,
                frameDurationMs: 20,
                coalescePreRoll: true,
                applyBoundaryFade: false
            )
        )
        #expect(coalescedOnset.gateOpen)
        #expect(coalescedOnset.framesToSend == ["!!!!", "AQI="])
    }

    @Test("consumeShieldedFrame treats samples=0 and negatives as one-sample debt repayment")
    func consumeShieldedFrameZeroAndNegativeSamples() {
        func makeDebtGate() -> LiveSpeechGate {
            let gate = LiveSpeechGate(
                initialConfig: LiveSpeechGateConfig(hangoverMs: 0, preRollMs: 1, minOnsetMs: 20)
            )
            let pcm = Data(repeating: 0x22, count: 160).base64EncodedString()
            let silence = Data(count: 160).base64EncodedString()
            _ = gate.evaluateFrame(
                SpeechGateFrameInput(
                    pcmBase64: pcm,
                    silenceBase64: silence,
                    samplesLength: 80,
                    frameRms: 0.0004,
                    noiseFloor: 0.001,
                    nowMs: 0,
                    frameDurationMs: 20,
                    coalescePreRoll: false,
                    applyBoundaryFade: false
                )
            )
            let onset = gate.evaluateFrame(
                SpeechGateFrameInput(
                    pcmBase64: pcm,
                    silenceBase64: silence,
                    samplesLength: 80,
                    frameRms: 0.08,
                    noiseFloor: 0.001,
                    isProcessorSpeech: true,
                    nowMs: 20,
                    frameDurationMs: 20,
                    coalescePreRoll: false,
                    applyBoundaryFade: false
                )
            )
            #expect(onset.gateOpen)
            return gate
        }

        // preRollMs 1 => max 16 samples, one 80-sample sent-as-silence frame incurs debt capped at 16.
        let zeroGate = makeDebtGate()
        var zeroSkips = 0
        for _ in 0..<20 {
            if zeroGate.consumeShieldedFrame(samples: 0) { zeroSkips += 1 }
        }
        #expect(zeroSkips == 16)

        let negativeGate = makeDebtGate()
        #expect(negativeGate.consumeShieldedFrame(samples: -5)) // repays exactly max(1, -5) = 1
        var remaining = 0
        for _ in 0..<20 {
            if negativeGate.consumeShieldedFrame(samples: 0) { remaining += 1 }
        }
        #expect(remaining == 15)
    }

    @Test("Full-duplex AEC raw-frame path ignores playback start and uses gentle idle thresholds")
    func fullDuplexAecRawFramePath() {
        let config = LiveSpeechGateConfig(
            hangoverMs: 1_900,
            playbackHangoverMs: 0,
            preRollMs: 400,
            minOnsetMs: 20
        )
        let silence = Data(count: 640)
        let speech = Data(repeating: 0x22, count: 640)
        func rawInput(
            rms: Double,
            processorSpeech: Bool = false,
            playbackActive: Bool = false,
            whisperSafe: Bool = false,
            nowMs: Double,
            fullDuplexAec: Bool
        ) -> SpeechGateRawFrameInput {
            SpeechGateRawFrameInput(
                pcm16: speech,
                silencePCM16: silence,
                samplesLength: 320,
                frameRms: rms,
                noiseFloor: 0.0006,
                isProcessorSpeech: processorSpeech,
                playbackActive: playbackActive,
                nowMs: nowMs,
                frameDurationMs: 20,
                whisperSafe: whisperSafe,
                aecConfirmedOn: true,
                coalescePreRoll: false,
                applyBoundaryFade: false,
                fullDuplexAec: fullDuplexAec
            )
        }

        let full = LiveSpeechGate(initialConfig: config)
        let opened = full.evaluateRawFrame(rawInput(rms: 0.08, processorSpeech: true, nowMs: 0, fullDuplexAec: true))
        #expect(opened.gateOpen)
        let duringPlayback = full.evaluateRawFrame(
            rawInput(rms: 0.0005, playbackActive: true, nowMs: 20, fullDuplexAec: true)
        )
        #expect(duringPlayback.gateOpen)
        #expect(duringPlayback.framesPCM16 == [speech])
        #expect(duringPlayback.hasSpeechInTurn)

        // Without full-duplex AEC, playback start with playbackHangoverMs=0 closes the gate.
        let control = LiveSpeechGate(initialConfig: config)
        _ = control.evaluateRawFrame(rawInput(rms: 0.08, processorSpeech: true, nowMs: 0, fullDuplexAec: false))
        let controlPlayback = control.evaluateRawFrame(
            rawInput(rms: 0.0005, playbackActive: true, nowMs: 20, fullDuplexAec: false)
        )
        #expect(!controlPlayback.gateOpen)

        // Residual AEC echo during playback stays closed in full-duplex AEC mode, while
        // genuine barge-in above 0.0065 opens after 60ms; non-AEC control stays blocked.
        let softFull = LiveSpeechGate(initialConfig: config)
        let softOpened = softFull.evaluateRawFrame(
            rawInput(
                rms: 0.0012,
                playbackActive: true,
                whisperSafe: true,
                nowMs: 0,
                fullDuplexAec: true
            )
        )
        #expect(!softOpened.gateOpen)

        let residualFull = LiveSpeechGate(initialConfig: config)
        let residualOpened = residualFull.evaluateRawFrame(
            rawInput(
                rms: 0.004,
                processorSpeech: true,
                playbackActive: true,
                nowMs: 0,
                fullDuplexAec: true
            )
        )
        #expect(!residualOpened.gateOpen)

        let bargeFull = LiveSpeechGate(initialConfig: config)
        var bargeOpened = false
        for index in 0..<3 {
            let frame = bargeFull.evaluateRawFrame(
                rawInput(
                    rms: 0.007,
                    playbackActive: true,
                    whisperSafe: true,
                    nowMs: Double(index * 20),
                    fullDuplexAec: true
                )
            )
            bargeOpened = frame.gateOpen
            if index < 2 {
                #expect(!frame.gateOpen)
            }
        }
        #expect(bargeOpened)

        let softControl = LiveSpeechGate(initialConfig: config)
        let softBlocked = softControl.evaluateRawFrame(
            rawInput(
                rms: 0.0012,
                playbackActive: true,
                whisperSafe: true,
                nowMs: 0,
                fullDuplexAec: false
            )
        )
        #expect(!softBlocked.gateOpen)
    }

    @Test("Noisy-room noise floor ceiling keeps whisper-safe idle speech and full-duplex AEC barge-in reachable")
    func noisyRoomNoiseFloorCeilingKeepsSpeechReachable() {
        let silence = PCMCodec.silenceBase64(sampleCount: 320)
        let frame = "UklGRg=="
        let noisyFloor = 0.045
        let config = LiveSpeechGateConfig(hangoverMs: 0, preRollMs: 0, minOnsetMs: 40)

        // Uncapped whisper-safe idle threshold would be 0.045 * 1.35 = 0.06075; the default
        // production path caps it at 0.018 so 0.020 tabletop/far-field speech still opens.
        let idleGate = LiveSpeechGate(initialConfig: config)
        var idleOpened = false
        for index in 0..<2 {
            let result = idleGate.evaluateFrame(
                gateInput(
                    pcmBase64: frame,
                    silenceBase64: silence,
                    frameRms: 0.020,
                    noiseFloor: noisyFloor,
                    nowMs: Double(index * 20),
                    frameDurationMs: 20,
                    whisperSafe: true,
                    coalescePreRoll: false,
                    applyBoundaryFade: false
                )
            )
            idleOpened = result.gateOpen
            if index == 0 {
                #expect(!result.gateOpen, "40ms whisper-safe onset must require two 20ms frames")
            }
        }
        #expect(idleOpened, "0.020 tabletop speech must open above the 0.018 whisper-safe ceiling")

        // Floor-derived values below the cap remain blocked (0.017 < 0.018).
        let subCeilingGate = LiveSpeechGate(initialConfig: config)
        var subCeilingOpened = false
        for index in 0..<10 {
            let result = subCeilingGate.evaluateFrame(
                gateInput(
                    pcmBase64: frame,
                    silenceBase64: silence,
                    frameRms: 0.017,
                    noiseFloor: noisyFloor,
                    nowMs: Double(index * 20),
                    frameDurationMs: 20,
                    whisperSafe: true,
                    coalescePreRoll: false,
                    applyBoundaryFade: false
                )
            )
            if result.gateOpen { subCeilingOpened = true }
        }
        #expect(!subCeilingOpened, "Speech below the 0.018 whisper-safe ceiling must stay blocked")

        // Full-duplex AEC playback barge-in: uncapped floor-derived threshold would be
        // 0.045 * 2.0 = 0.090; capped at 0.028 so 0.032 genuine human speech opens after 60ms.
        let aecGate = LiveSpeechGate(initialConfig: config)
        var aecOpened = false
        for index in 0..<3 {
            let result = aecGate.evaluateFrame(
                gateInput(
                    pcmBase64: frame,
                    silenceBase64: silence,
                    frameRms: 0.032,
                    noiseFloor: noisyFloor,
                    playbackActive: true,
                    nowMs: Double(index * 20),
                    frameDurationMs: 20,
                    whisperSafe: true,
                    coalescePreRoll: false,
                    applyBoundaryFade: false,
                    fullDuplexAec: true
                )
            )
            aecOpened = result.gateOpen
            if index < 2 {
                #expect(!result.gateOpen, "Full-duplex AEC barge-in must require the 60ms playback onset")
            }
        }
        #expect(aecOpened, "0.032 barge-in must open above the 0.028 full-duplex AEC ceiling")

        // Explicit dev overrides bypass the production caps and keep their higher thresholds.
        let idleOverrideGate = LiveSpeechGate(
            initialConfig: LiveSpeechGateConfig(idleRmsMin: 0.03, hangoverMs: 0, preRollMs: 0, minOnsetMs: 40)
        )
        var idleOverrideOpened = false
        for index in 0..<10 {
            let result = idleOverrideGate.evaluateFrame(
                gateInput(
                    pcmBase64: frame,
                    silenceBase64: silence,
                    frameRms: 0.032,
                    noiseFloor: noisyFloor,
                    nowMs: Double(index * 20),
                    frameDurationMs: 20,
                    whisperSafe: true,
                    coalescePreRoll: false,
                    applyBoundaryFade: false
                )
            )
            if result.gateOpen { idleOverrideOpened = true }
        }
        #expect(!idleOverrideOpened, "Explicit idleRmsMin override must not be capped at 0.018")

        let playbackOverrideGate = LiveSpeechGate(
            initialConfig: LiveSpeechGateConfig(
                playbackRmsMin: 0.03,
                hangoverMs: 0,
                preRollMs: 0,
                minOnsetMs: 40
            )
        )
        var playbackOverrideOpened = false
        for index in 0..<10 {
            let result = playbackOverrideGate.evaluateFrame(
                gateInput(
                    pcmBase64: frame,
                    silenceBase64: silence,
                    frameRms: 0.032,
                    noiseFloor: noisyFloor,
                    playbackActive: true,
                    nowMs: Double(index * 20),
                    frameDurationMs: 20,
                    whisperSafe: true,
                    coalescePreRoll: false,
                    applyBoundaryFade: false,
                    fullDuplexAec: true
                )
            )
            if result.gateOpen { playbackOverrideOpened = true }
        }
        #expect(!playbackOverrideOpened, "Explicit playbackRmsMin override must not be capped at 0.028")

        // Frozen contract: a 0.0029 floor still yields 0.003915 threshold and blocks 0.0038 speech.
        let softGate = LiveSpeechGate(initialConfig: config)
        var softOpened = false
        for index in 0..<10 {
            let result = softGate.evaluateFrame(
                gateInput(
                    pcmBase64: frame,
                    silenceBase64: silence,
                    frameRms: 0.0038,
                    noiseFloor: 0.0029,
                    nowMs: Double(index * 20),
                    frameDurationMs: 20,
                    whisperSafe: true,
                    coalescePreRoll: false,
                    applyBoundaryFade: false
                )
            )
            if result.gateOpen { softOpened = true }
        }
        #expect(!softOpened, "0.0029 noise floor must still block 0.0038 soft speech until meter reset")
    }
}
