import KhuuCore
import Foundation
import XCTest
@testable import Khuu

final class LiveSpeechGateTests: XCTestCase {
    private func makeToneBase64(amplitude: Float = 0.25, samples: Int = 320, phaseOffset: Float = 0) -> String {
        let pcm = (0..<samples).map { i in
            amplitude * sinf(Float(i) * 0.15 + phaseOffset)
        }
        return PCMCodec.encodeFloat32ToInt16Base64WithMetrics(pcm).base64
    }

    private func makeFrameInput(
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

    func testIdleBuffersPreRollAndFlushesCoalescedOnSpeechOnset() {
        let gate = LiveSpeechGate()
        let silence = PCMCodec.silenceBase64(sampleCount: 320)
        let frame = makeToneBase64(amplitude: 0.2)

        // 4 quiet frames (80 ms) stay closed and emit silence
        for idx in 0..<4 {
            let res = gate.evaluateFrame(
                makeFrameInput(
                    pcmBase64: frame,
                    silenceBase64: silence,
                    frameRms: 0.0005,
                    noiseFloor: 0.002,
                    nowMs: Double(idx * 20)
                )
            )
            XCTAssertFalse(res.gateOpen)
            XCTAssertEqual(res.framesToSend, [silence])
        }

        // 40ms sustained speech onset is required: first loud frame (20ms) stays closed.
        let onset1 = gate.evaluateFrame(
            makeFrameInput(
                pcmBase64: frame,
                silenceBase64: silence,
                frameRms: 0.08,
                noiseFloor: 0.002,
                nowMs: 100
            )
        )
        XCTAssertFalse(onset1.gateOpen, "Gate opened early on first 20ms frame")

        // 2nd loud frame (40ms) opens gate and flushes coalesced pre-roll (400ms window).
        let onset2 = gate.evaluateFrame(
            makeFrameInput(
                pcmBase64: frame,
                silenceBase64: silence,
                frameRms: 0.08,
                noiseFloor: 0.002,
                nowMs: 120,
                coalescePreRoll: true
            )
        )
        XCTAssertTrue(onset2.gateOpen)
        XCTAssertTrue(onset2.hasSpeechInTurn)
        XCTAssertEqual(onset2.framesToSend.count, 1)
        let flushedBytes = onset2.framesToSend.reduce(0) { total, chunk in
            total + (Data(base64Encoded: chunk)?.count ?? 0)
        }
        XCTAssertEqual(flushedBytes, 6 * 640)
        XCTAssertTrue(onset2.framesToSend.allSatisfy { chunk in
            (Data(base64Encoded: chunk)?.count ?? Int.max) <= LiveSpeechGate.coalesceSingleMaxBytes
        })
        XCTAssertEqual(LiveSpeechGate.preRollMs, 400)
        XCTAssertEqual(LiveSpeechGate.softOnsetMs, 40)
    }

    func testFlushedPreRollIsRepaidBySkippingLaterIdleSilence() {
        let gate = LiveSpeechGate(initialConfig: LiveSpeechGateConfig(hangoverMs: 0, preRollMs: 200))
        let silence = PCMCodec.silenceBase64(sampleCount: 320)
        let frame = makeToneBase64(amplitude: 0.2)

        // 10 x 20ms idle frames (200ms pre-roll window): send silence while buffering raw audio.
        for idx in 0..<10 {
            let idle = gate.evaluateFrame(
                makeFrameInput(
                    pcmBase64: frame,
                    silenceBase64: silence,
                    frameRms: 0.0005,
                    noiseFloor: 0.001,
                    nowMs: Double(idx * 20),
                    frameDurationMs: 20,
                    applyBoundaryFade: false
                )
            )
            XCTAssertFalse(idle.gateOpen)
            XCTAssertEqual(idle.framesToSend, [silence])
        }

        // Onset flushes 10 pre-roll frames + current frame (11 frames = 220ms for a 20ms tick).
        let onset = gate.evaluateFrame(
            makeFrameInput(
                pcmBase64: frame,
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
        XCTAssertTrue(onset.gateOpen)
        XCTAssertEqual(onset.framesToSend.count, 11)

        // The next 10 closed frames must skip silence to repay the 200ms pre-roll debt,
        // then normal silence resumes on the 11th frame.
        for idx in 0..<10 {
            let repay = gate.evaluateFrame(
                makeFrameInput(
                    pcmBase64: frame,
                    silenceBase64: silence,
                    frameRms: 0.0005,
                    noiseFloor: 0.001,
                    nowMs: 220 + Double(idx * 20),
                    frameDurationMs: 20,
                    applyBoundaryFade: false
                )
            )
            XCTAssertFalse(repay.gateOpen)
            XCTAssertEqual(repay.framesToSend, [], "Expected skipped silence frame \(idx)")
        }
        let resumed = gate.evaluateFrame(
            makeFrameInput(
                pcmBase64: frame,
                silenceBase64: silence,
                frameRms: 0.0005,
                noiseFloor: 0.001,
                nowMs: 420,
                frameDurationMs: 20,
                applyBoundaryFade: false
            )
        )
        XCTAssertEqual(resumed.framesToSend, [silence])
    }

    func testShortThaiUtteranceAndProcessorSpeechOpenPromptly() {
        let gate = LiveSpeechGate()
        let silence = PCMCodec.silenceBase64(sampleCount: 320)
        let frame = makeToneBase64(amplitude: 0.12)

        // Neural VAD speech hint opens immediately on idle when not rejected noise
        let vadOpen = gate.evaluateFrame(
            makeFrameInput(
                pcmBase64: frame,
                silenceBase64: silence,
                frameRms: 0.001,
                noiseFloor: 0.002,
                isProcessorSpeech: true,
                isRejectedNoise: false,
                nowMs: 0
            )
        )
        XCTAssertTrue(vadOpen.gateOpen)

        // Rejected noise is advisory only: it must never veto real speech (including processor
        // speech hints) but low-level rejected noise below threshold still stays closed.
        gate.reset()
        let rejectedSpeech = gate.evaluateFrame(
            makeFrameInput(
                pcmBase64: frame,
                silenceBase64: silence,
                frameRms: 0.1,
                noiseFloor: 0.002,
                isProcessorSpeech: true,
                isRejectedNoise: true,
                nowMs: 20
            )
        )
        XCTAssertTrue(rejectedSpeech.gateOpen)

        gate.onShielded()
        let rejectedLowLevel = gate.evaluateFrame(
            makeFrameInput(
                pcmBase64: frame,
                silenceBase64: silence,
                frameRms: 0.001,
                noiseFloor: 0.002,
                isProcessorSpeech: false,
                isRejectedNoise: true,
                nowMs: 40
            )
        )
        XCTAssertFalse(rejectedLowLevel.gateOpen)
    }

    func testHangoverClosesWithCosineFadeOutAndDoesNotDuplicateOnQuickResume() {
        let gate = LiveSpeechGate(initialConfig: LiveSpeechGateConfig(hangoverMs: 40, minOnsetMs: 20))
        let silence = PCMCodec.silenceBase64(sampleCount: 320)
        let frame = makeToneBase64(amplitude: 0.3)
        let resumeFrame = makeToneBase64(amplitude: 0.4, phaseOffset: 1.0)

        // Open gate with processor speech hint
        let open = gate.evaluateFrame(
            makeFrameInput(
                pcmBase64: frame,
                silenceBase64: silence,
                frameRms: 0.05,
                noiseFloor: 0.002,
                isProcessorSpeech: true,
                nowMs: 0
            )
        )
        XCTAssertTrue(open.gateOpen)

        // 20ms quiet -> still in hangover (20ms remaining)
        let h1 = gate.evaluateFrame(
            makeFrameInput(
                pcmBase64: frame,
                silenceBase64: silence,
                frameRms: 0.0002,
                noiseFloor: 0.002,
                nowMs: 20,
                applyBoundaryFade: true
            )
        )
        XCTAssertTrue(h1.gateOpen)

        // Next 20ms quiet -> hangover expires, emits faded closing frame (not silence, not raw)
        let closed = gate.evaluateFrame(
            makeFrameInput(
                pcmBase64: frame,
                silenceBase64: silence,
                frameRms: 0.0002,
                noiseFloor: 0.002,
                nowMs: 40,
                applyBoundaryFade: true
            )
        )
        XCTAssertFalse(closed.gateOpen)
        XCTAssertEqual(closed.framesToSend.count, 1)
        XCTAssertNotEqual(closed.framesToSend[0], silence)
        XCTAssertNotEqual(closed.framesToSend[0], frame)

        // Quick speech resume on the very next frame must NOT re-emit the already-sent boundary frame from pre-roll
        let resumed = gate.evaluateFrame(
            makeFrameInput(
                pcmBase64: resumeFrame,
                silenceBase64: silence,
                frameRms: 0.08,
                noiseFloor: 0.002,
                isProcessorSpeech: true,
                nowMs: 60,
                coalescePreRoll: false
            )
        )
        XCTAssertTrue(resumed.gateOpen)
        XCTAssertEqual(resumed.framesToSend, [resumeFrame])
    }

    func testShieldedWipesPreRollAndClosesGate() {
        let gate = LiveSpeechGate(initialConfig: LiveSpeechGateConfig(minOnsetMs: 20))
        let silence = PCMCodec.silenceBase64(sampleCount: 320)
        let quietFrame = makeToneBase64(amplitude: 0.01, phaseOffset: 0.2)
        let speechFrame = makeToneBase64(amplitude: 0.25, phaseOffset: 0.8)

        // Populate pre-roll with 4 quiet frames
        for i in 0..<4 {
            _ = gate.evaluateFrame(
                makeFrameInput(
                    pcmBase64: quietFrame,
                    silenceBase64: silence,
                    frameRms: 0.0004,
                    noiseFloor: 0.002,
                    nowMs: Double(i * 20)
                )
            )
        }
        XCTAssertFalse(gate.isGateOpen)

        // Shield wipes pre-roll
        gate.onShielded()
        XCTAssertFalse(gate.isGateOpen)

        // Immediate speech opening must send ONLY the new speech frame (pre-roll was wiped)
        let opened = gate.evaluateFrame(
            makeFrameInput(
                pcmBase64: speechFrame,
                silenceBase64: silence,
                frameRms: 0.1,
                noiseFloor: 0.002,
                isProcessorSpeech: true,
                nowMs: 100,
                coalescePreRoll: false
            )
        )
        XCTAssertTrue(opened.gateOpen)
        XCTAssertEqual(opened.framesToSend, [speechFrame])

        // Shield while open also closes gate immediately
        gate.onShielded()
        XCTAssertFalse(gate.isGateOpen)
    }

    func testPlaybackBargeInAndRejectedNoiseSuppression() {
        let gate = LiveSpeechGate(initialConfig: LiveSpeechGateConfig(minOnsetMs: 20))
        let silence = PCMCodec.silenceBase64(sampleCount: 320)
        let frame = makeToneBase64(amplitude: 0.2)

        // Rejected noise is advisory only: minOnsetMs 20 + a 20 ms cushion = 40 ms (2 frames),
        // never a hard veto.
        var strongRejectedOpen = false
        for i in 0..<4 {
            let res = gate.evaluateFrame(
                makeFrameInput(
                    pcmBase64: frame,
                    silenceBase64: silence,
                    frameRms: 0.2,
                    noiseFloor: 0.003,
                    isProcessorSpeech: false,
                    isRejectedNoise: true,
                    nowMs: Double(i * 20)
                )
            )
            if i < 1 {
                XCTAssertFalse(res.gateOpen)
            }
            strongRejectedOpen = res.gateOpen
        }
        XCTAssertTrue(strongRejectedOpen)

        // Moderate rejected noise above the active threshold (even below the old 1.45x foreground
        // margin) now opens after the gentle +20ms cushion instead of being vetoed.
        gate.onShielded()
        var moderateOpened = false
        for i in 0..<5 {
            let res = gate.evaluateFrame(
                makeFrameInput(
                    pcmBase64: frame,
                    silenceBase64: silence,
                    frameRms: 0.007,
                    noiseFloor: 0.003,
                    isProcessorSpeech: false,
                    isRejectedNoise: true,
                    nowMs: 100 + Double(i * 20)
                )
            )
            if i < 1 {
                XCTAssertFalse(res.gateOpen)
            }
            moderateOpened = res.gateOpen
        }
        XCTAssertTrue(moderateOpened)

        // Rejected noise below the active threshold stays blocked.
        gate.onShielded()
        for i in 0..<5 {
            let res = gate.evaluateFrame(
                makeFrameInput(
                    pcmBase64: frame,
                    silenceBase64: silence,
                    frameRms: 0.004,
                    noiseFloor: 0.003,
                    isProcessorSpeech: false,
                    isRejectedNoise: true,
                    nowMs: 300 + Double(i * 20)
                )
            )
            XCTAssertFalse(res.gateOpen)
        }

        // Open gate in idle
        _ = gate.evaluateFrame(
            makeFrameInput(
                pcmBase64: frame,
                silenceBase64: silence,
                frameRms: 0.08,
                noiseFloor: 0.003,
                isProcessorSpeech: true,
                nowMs: 200
            )
        )
        XCTAssertTrue(gate.isGateOpen)

        // Playback starts while user is quiet -> gate closes immediately (not loud barge-in)
        let quietDuringPlayback = gate.evaluateFrame(
            makeFrameInput(
                pcmBase64: frame,
                silenceBase64: silence,
                frameRms: 0.001,
                noiseFloor: 0.003,
                playbackActive: true,
                nowMs: 220,
                applyBoundaryFade: false
            )
        )
        XCTAssertFalse(quietDuringPlayback.gateOpen)

        // Sustained loud barge-in (3 frames = 60ms = playbackOnsetMs) re-opens during playback
        var bargeRes = quietDuringPlayback
        for i in 0..<3 {
            bargeRes = gate.evaluateFrame(
                makeFrameInput(
                    pcmBase64: frame,
                    silenceBase64: silence,
                    frameRms: 0.15,
                    noiseFloor: 0.003,
                    playbackActive: true,
                    nowMs: 240 + Double(i * 20)
                )
            )
            if i < 2 {
                XCTAssertFalse(bargeRes.gateOpen)
            }
        }
        XCTAssertTrue(bargeRes.gateOpen)
    }

    func testCoalesceSplitsLargePreRollIntoOneOrTwoLosslessAlignedFrames() {
        let singleChunk = Data(repeating: 0x2A, count: 640).base64EncodedString()
        // 32 chunks * 640 bytes = 20,480 bytes (> 6400) -> 2 balanced sample-aligned frames (TS parity)
        let chunks = Array(repeating: singleChunk, count: 32)
        let coalesced = LiveSpeechGate.coalescePcm16Base64Chunks(chunks, maxSingleFrameBytes: 6400)

        XCTAssertEqual(coalesced.count, 2) // 10,240 + 10,240
        var totalBytes = 0
        for part in coalesced {
            let bytes = Data(base64Encoded: part)?.count ?? 0
            XCTAssertEqual(bytes % 2, 0)
            XCTAssertGreaterThan(bytes, 0)
            totalBytes += bytes
        }
        XCTAssertEqual(totalBytes, 20_480)

        // Small bursts <= max still coalesce into a single frame.
        let small = LiveSpeechGate.coalescePcm16Base64Chunks(Array(chunks.prefix(4)), maxSingleFrameBytes: 6400)
        XCTAssertEqual(small.count, 1)
        XCTAssertEqual(Data(base64Encoded: small[0])?.count, 4 * 640)
    }

    func testPlaybackProcessorSpeechQuietBleedNeverOpensOrOscillatesGate() {
        let gate = LiveSpeechGate(initialConfig: LiveSpeechGateConfig(playbackHangoverMs: 700, minOnsetMs: 20))
        let silence = PCMCodec.silenceBase64(sampleCount: 320)
        let speech = makeToneBase64(amplitude: 0.25)
        let quietBleed = makeToneBase64(amplitude: 0.01, phaseOffset: 0.7)

        // Open the gate with genuine idle speech, then switch to playback.
        let opened = gate.evaluateFrame(
            makeFrameInput(
                pcmBase64: speech,
                silenceBase64: silence,
                frameRms: 0.08,
                noiseFloor: 0.004,
                isProcessorSpeech: true,
                nowMs: 0
            )
        )
        XCTAssertTrue(opened.gateOpen)

        let quietStart = gate.evaluateFrame(
            makeFrameInput(
                pcmBase64: quietBleed,
                silenceBase64: silence,
                frameRms: 0.001,
                noiseFloor: 0.004,
                isProcessorSpeech: true,
                playbackActive: true,
                nowMs: 20,
                applyBoundaryFade: false
            )
        )
        XCTAssertFalse(quietStart.gateOpen)

        // Speaker bleed below playbackRmsMin (0.022) must never open the gate even when
        // the neural SoundAnalysis VAD labels it speech, and must reset soft-onset accumulation.
        for i in 1...80 {
            let res = gate.evaluateFrame(
                makeFrameInput(
                    pcmBase64: quietBleed,
                    silenceBase64: silence,
                    frameRms: 0.001,
                    noiseFloor: 0.004,
                    isProcessorSpeech: true,
                    playbackActive: true,
                    nowMs: 20 + Double(i * 20),
                    applyBoundaryFade: false
                )
            )
            XCTAssertFalse(res.gateOpen, "Playback bleed opened gate at frame \(i)")
        }

        // Real loud barge-in still opens after the 60 ms playback onset window.
        var barge = quietStart
        for i in 0..<4 {
            barge = gate.evaluateFrame(
                makeFrameInput(
                    pcmBase64: speech,
                    silenceBase64: silence,
                    frameRms: 0.12,
                    noiseFloor: 0.004,
                    playbackActive: true,
                    nowMs: 1_700 + Double(i * 20)
                )
            )
        }
        XCTAssertTrue(barge.gateOpen)
    }

    func testSimultaneousModeKeepsOpenGateAcrossPlaybackStartWhileDefaultCloses() {
        let silence = PCMCodec.silenceBase64(sampleCount: 320)
        let openFrame = makeToneBase64(amplitude: 0.2)
        let quietFrame = makeToneBase64(amplitude: 0.0002)
        let config = LiveSpeechGateConfig(hangoverMs: 1_900, playbackHangoverMs: 700, preRollMs: 400, minOnsetMs: 20)

        func run(simultaneousMode: Bool) -> (opened: Bool, afterPlaybackStart: Bool) {
            let gate = LiveSpeechGate(initialConfig: config)
            let opened = gate.evaluateFrame(
                makeFrameInput(
                    pcmBase64: openFrame,
                    silenceBase64: silence,
                    frameRms: 0.08,
                    noiseFloor: 0.001,
                    isProcessorSpeech: true,
                    playbackActive: false,
                    simultaneousMode: simultaneousMode,
                    nowMs: 0,
                    frameDurationMs: 20,
                    coalescePreRoll: false,
                    applyBoundaryFade: false
                )
            )
            let afterPlaybackStart = gate.evaluateFrame(
                makeFrameInput(
                    pcmBase64: quietFrame,
                    silenceBase64: silence,
                    frameRms: 0.0005,
                    noiseFloor: 0.001,
                    playbackActive: true,
                    simultaneousMode: simultaneousMode,
                    nowMs: 20,
                    frameDurationMs: 20,
                    coalescePreRoll: false,
                    applyBoundaryFade: false
                )
            )
            return (opened.gateOpen, afterPlaybackStart.gateOpen)
        }

        let simultaneous = run(simultaneousMode: true)
        XCTAssertTrue(simultaneous.opened)
        XCTAssertTrue(
            simultaneous.afterPlaybackStart,
            "simultaneousMode must clamp hangover instead of closing on playback start mid-utterance"
        )

        let legacy = run(simultaneousMode: false)
        XCTAssertTrue(legacy.opened)
        XCTAssertFalse(
            legacy.afterPlaybackStart,
            "default mode must preserve immediate close on quiet playback start"
        )
    }

    func testFullDuplexAecKeepsOpenGateAcrossPlaybackStartAndUsesGentleThresholds() {
        let silence = PCMCodec.silenceBase64(sampleCount: 320)
        let speech = makeToneBase64(amplitude: 0.2)
        let quiet = makeToneBase64(amplitude: 0.0004)
        let config = LiveSpeechGateConfig(hangoverMs: 1_900, playbackHangoverMs: 700, preRollMs: 400, minOnsetMs: 20)

        let gate = LiveSpeechGate(initialConfig: config)
        let opened = gate.evaluateFrame(
            makeFrameInput(
                pcmBase64: speech,
                silenceBase64: silence,
                frameRms: 0.08,
                noiseFloor: 0.001,
                isProcessorSpeech: true,
                nowMs: 0,
                frameDurationMs: 20,
                coalescePreRoll: false,
                applyBoundaryFade: false,
                fullDuplexAec: true
            )
        )
        XCTAssertTrue(opened.gateOpen)
        let afterPlaybackStart = gate.evaluateFrame(
            makeFrameInput(
                pcmBase64: quiet,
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
        XCTAssertTrue(
            afterPlaybackStart.gateOpen,
            "fullDuplexAec must not slam the open gate shut when playback starts mid-utterance"
        )

        // Residual VPIO AEC echo during playback at 0.0012 is below the full-duplex AEC
        // floor max(0.0065, safeFloor * 2.0) and must stay closed even if tagged processor
        // speech. Genuine human barge-in above 0.0065 opens after 60ms / 3 frames.
        let residualGate = LiveSpeechGate(initialConfig: config)
        let residual = residualGate.evaluateFrame(
            makeFrameInput(
                pcmBase64: speech,
                silenceBase64: silence,
                frameRms: 0.0012,
                noiseFloor: 0.0006,
                isProcessorSpeech: true,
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
        XCTAssertFalse(
            residual.gateOpen,
            "Residual AEC echo during full-duplex playback must stay closed"
        )
        var bargeOpen = false
        for index in 0..<3 {
            let barge = residualGate.evaluateFrame(
                makeFrameInput(
                    pcmBase64: speech,
                    silenceBase64: silence,
                    frameRms: 0.007,
                    noiseFloor: 0.0006,
                    playbackActive: true,
                    nowMs: Double(20 + index * 20),
                    frameDurationMs: 20,
                    whisperSafe: true,
                    aecConfirmedOn: true,
                    coalescePreRoll: false,
                    applyBoundaryFade: false,
                    fullDuplexAec: true
                )
            )
            if index < 2 {
                XCTAssertFalse(barge.gateOpen, "Barge-in opened before 60ms at frame \(index)")
            }
            bargeOpen = barge.gateOpen
        }
        XCTAssertTrue(bargeOpen, "Genuine barge-in above 0.0065 must open after 60ms / 3 frames")
    }

    func testRestaurantTableFarFieldSoftVoiceWithWhisperSafeAndAecConfirmedStaysOpen() {
        let silence = PCMCodec.silenceBase64(sampleCount: 320)
        let softVoice = makeToneBase64(amplitude: 0.006, samples: 320)
        let config = LiveSpeechGateConfig(
            hangoverMs: 120,
            playbackHangoverMs: 700,
            preRollMs: 400,
            minOnsetMs: 20
        )

        // Dining-table noise floor 0.004: whisperSafe idle threshold = max(0.0010, 0.004 * 1.35) = 0.0054;
        // legacy non-whisperSafe idle threshold = max(0.0055, 0.004 * 1.65) = 0.0066.
        let whisperGate = LiveSpeechGate(initialConfig: config)
        let opened = whisperGate.evaluateFrame(
            makeFrameInput(
                pcmBase64: softVoice,
                silenceBase64: silence,
                frameRms: 0.0060,
                noiseFloor: 0.004,
                nowMs: 0,
                frameDurationMs: 20,
                whisperSafe: true,
                aecConfirmedOn: true,
                coalescePreRoll: false,
                applyBoundaryFade: false
            )
        )
        XCTAssertTrue(
            opened.gateOpen,
            "Far-field soft voice (0.0060 RMS) at a 0.004 restaurant noise floor must open with whisperSafe"
        )

        let legacyGate = LiveSpeechGate(initialConfig: config)
        let blocked = legacyGate.evaluateFrame(
            makeFrameInput(
                pcmBase64: softVoice,
                silenceBase64: silence,
                frameRms: 0.0060,
                noiseFloor: 0.004,
                nowMs: 0,
                frameDurationMs: 20,
                whisperSafe: false,
                aecConfirmedOn: true,
                coalescePreRoll: false,
                applyBoundaryFade: false
            )
        )
        XCTAssertFalse(
            blocked.gateOpen,
            "Control without whisperSafe must stay below the stricter legacy dining-room threshold"
        )

        // Confirmed hardware AEC + full duplex keeps the open tabletop gate open across playback
        // and sustained soft speech over the same restaurant noise floor.
        var last = opened
        for i in 1...12 {
            last = whisperGate.evaluateFrame(
                makeFrameInput(
                    pcmBase64: softVoice,
                    silenceBase64: silence,
                    frameRms: 0.0060,
                    noiseFloor: 0.004,
                    playbackActive: true,
                    nowMs: Double(i * 20),
                    frameDurationMs: 20,
                    whisperSafe: true,
                    aecConfirmedOn: true,
                    coalescePreRoll: false,
                    applyBoundaryFade: false,
                    fullDuplexAec: true
                )
            )
            XCTAssertTrue(last.gateOpen, "Soft far-field speech closed during playback at frame \(i)")
        }

        // A fresh closed gate receiving soft speech during playback stays closed below the
        // full-duplex AEC residual-echo floor max(0.0065, safeFloor * 2.0) = 0.008.
        let freshGate = LiveSpeechGate(initialConfig: config)
        let freshClosed = freshGate.evaluateFrame(
            makeFrameInput(
                pcmBase64: softVoice,
                silenceBase64: silence,
                frameRms: 0.0060,
                noiseFloor: 0.004,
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
        XCTAssertFalse(
            freshClosed.gateOpen,
            "Closed full-duplex AEC gate must reject soft residual echo below max(0.0065, safeFloor * 2.0)"
        )
        // Genuine barge-in above the raised floor still opens after 60ms / 3 frames.
        var freshBarge = freshClosed
        for index in 0..<3 {
            freshBarge = freshGate.evaluateFrame(
                makeFrameInput(
                    pcmBase64: softVoice,
                    silenceBase64: silence,
                    frameRms: 0.012,
                    noiseFloor: 0.004,
                    playbackActive: true,
                    nowMs: Double(20 + index * 20),
                    frameDurationMs: 20,
                    whisperSafe: true,
                    aecConfirmedOn: true,
                    coalescePreRoll: false,
                    applyBoundaryFade: false,
                    fullDuplexAec: true
                )
            )
            if index < 2 {
                XCTAssertFalse(freshBarge.gateOpen, "Barge-in opened before 60ms at frame \(index)")
            }
        }
        XCTAssertTrue(
            freshBarge.gateOpen,
            "Genuine barge-in above the full-duplex AEC floor must open after 60ms / 3 frames"
        )
    }

    func testSingleFrame20msLoudIdleClickDoesNotOpenGate() {
        let silence = PCMCodec.silenceBase64(sampleCount: 320)
        let frame = makeToneBase64(amplitude: 0.25)
        let gate = LiveSpeechGate(
            initialConfig: LiveSpeechGateConfig(hangoverMs: 0, preRollMs: 0, minOnsetMs: 40)
        )
        let first = gate.evaluateFrame(
            makeFrameInput(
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
        XCTAssertFalse(first.gateOpen, "Single 20ms loud idle click must not bypass the 40ms onset")
        let second = gate.evaluateFrame(
            makeFrameInput(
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
        XCTAssertTrue(second.gateOpen, "Sustained 40ms idle speech must open the gate")
    }

    func testResetMeterWindowForNewCaptureRestoresSoftThaiSpeechSensitivity() {
        let telemetry = AudioTelemetryPublisher()
        // A loud prior session ratchets the adaptive floor upward toward 0.003.
        for _ in 0..<600 {
            _ = telemetry.updateMeter(
                frameRms: 0.0030,
                sampleCount: 100,
                clippedSamples: 0,
                freezeNoiseFloor: false
            )
        }
        XCTAssertGreaterThan(telemetry.noiseFloor, 0.0028)

        let silence = PCMCodec.silenceBase64(sampleCount: 320)
        let softVoice = makeToneBase64(amplitude: 0.0038, samples: 320)
        let config = LiveSpeechGateConfig(
            hangoverMs: 120,
            playbackHangoverMs: 700,
            preRollMs: 400,
            minOnsetMs: 20
        )

        let elevatedGate = LiveSpeechGate(initialConfig: config)
        let blockedAtElevatedFloor = elevatedGate.evaluateFrame(
            makeFrameInput(
                pcmBase64: softVoice,
                silenceBase64: silence,
                frameRms: 0.0038,
                noiseFloor: telemetry.noiseFloor,
                nowMs: 0,
                frameDurationMs: 20,
                whisperSafe: true,
                aecConfirmedOn: true,
                coalescePreRoll: false,
                applyBoundaryFade: false
            )
        )
        XCTAssertFalse(
            blockedAtElevatedFloor.gateOpen,
            "Elevated noise floor carried over from a loud session must block soft tabletop speech"
        )

        telemetry.resetMeterWindowForNewCapture()
        XCTAssertEqual(telemetry.noiseFloor, 0.0025, accuracy: 0.0001)

        let freshGate = LiveSpeechGate(initialConfig: config)
        let openedAfterReset = freshGate.evaluateFrame(
            makeFrameInput(
                pcmBase64: softVoice,
                silenceBase64: silence,
                frameRms: 0.0038,
                noiseFloor: telemetry.noiseFloor,
                nowMs: 0,
                frameDurationMs: 20,
                whisperSafe: true,
                aecConfirmedOn: true,
                coalescePreRoll: false,
                applyBoundaryFade: false
            )
        )
        XCTAssertTrue(
            openedAfterReset.gateOpen,
            "Resetting meter/noise floor for a new capture must let soft Thai speech open the gate"
        )
    }

}
