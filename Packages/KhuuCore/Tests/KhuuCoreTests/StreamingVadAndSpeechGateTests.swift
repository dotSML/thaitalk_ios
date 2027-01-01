import Foundation
import Testing
@testable import KhuuCore

private final class RecordingVadModel: SpeechProbabilityModel, @unchecked Sendable {
    struct Call: Sendable {
        let window: [Float]
        let hiddenState: [Float]
        let cellState: [Float]
    }

    private let lock = NSLock()
    private var recordedCalls: [Call] = []
    private var callIndex = 0
    private let behavior: @Sendable (Call, Int) throws -> StreamingVadInferenceOutput

    init(
        behavior: @escaping @Sendable (Call, Int) throws -> StreamingVadInferenceOutput
    ) {
        self.behavior = behavior
    }

    func predict(
        audioWindow576: [Float],
        hiddenState128: [Float],
        cellState128: [Float]
    ) throws -> StreamingVadInferenceOutput {
        let call = Call(
            window: audioWindow576,
            hiddenState: hiddenState128,
            cellState: cellState128
        )
        lock.lock()
        let index = callIndex
        callIndex += 1
        recordedCalls.append(call)
        lock.unlock()
        return try behavior(call, index)
    }

    var calls: [Call] {
        lock.lock()
        defer { lock.unlock() }
        return recordedCalls
    }
}

private enum TestVadError: Error {
    case inferenceFailed
}

private func defaultVadOutput(probability: Float = 0.5) -> StreamingVadInferenceOutput {
    StreamingVadInferenceOutput(
        probability: probability,
        nextHiddenState: [Float](repeating: 0, count: 128),
        nextCellState: [Float](repeating: 0, count: 128)
    )
}

@Suite("Streaming Silero VAD framer")
struct StreamingVadFramerTests {
    @Test("20 ms frames accumulate in FIFO without zero-padding and emit only on full 512 sample hops")
    func twentyMsFrameCadence() {
        var framer = StreamingVadFramer()
        let model = RecordingVadModel { _, _ in defaultVadOutput(probability: 0.5) }
        let samples = (0..<1_600).map { Float($0) }

        let out1 = framer.push(samples: Array(samples[0..<320]), generation: 1, model: model)
        #expect(out1.isEmpty)
        #expect(framer.evaluatedChunkCount == 0)
        #expect(framer.pending.count == 320)

        let out2 = framer.push(samples: Array(samples[320..<640]), generation: 1, model: model)
        #expect(out2 == [0.5])
        #expect(framer.evaluatedChunkCount == 1)
        #expect(framer.pending.count == 128)

        let out3 = framer.push(samples: Array(samples[640..<960]), generation: 1, model: model)
        #expect(out3.isEmpty)
        #expect(framer.evaluatedChunkCount == 1)
        #expect(framer.pending.count == 448)

        let out4 = framer.push(samples: Array(samples[960..<1_280]), generation: 1, model: model)
        #expect(out4 == [0.5])
        #expect(framer.evaluatedChunkCount == 2)
        #expect(framer.pending.count == 256)

        _ = framer.push(samples: Array(samples[1_280..<1_600]), generation: 1, model: model)
        #expect(framer.evaluatedChunkCount == 3)
        #expect(framer.pending.count == 64)

        let calls = model.calls
        #expect(calls.count == 3)

        let chunk0Expected = [Float](repeating: 0, count: 64) + Array(samples[0..<512])
        let chunk1Expected = Array(samples[448..<512]) + Array(samples[512..<1_024])
        let chunk2Expected = Array(samples[960..<1_024]) + Array(samples[1_024..<1_536])
        #expect(calls[0].window == chunk0Expected)
        #expect(calls[1].window == chunk1Expected)
        #expect(calls[2].window == chunk2Expected)
        #expect(calls.allSatisfy { $0.window.count == 576 })
    }

    @Test("LSTM hidden and cell state thread across chunks and reset on generation change or reset")
    func lstmStateThreadingAndReset() {
        var framer = StreamingVadFramer()
        let model = RecordingVadModel { call, _ in
            StreamingVadInferenceOutput(
                probability: 0.6,
                nextHiddenState: call.hiddenState.map { $0 + 1 },
                nextCellState: call.cellState.map { $0 + 2 }
            )
        }
        let chunk = [Float](repeating: 0.25, count: 512)

        _ = framer.push(samples: chunk, generation: 1, model: model)
        _ = framer.push(samples: chunk, generation: 1, model: model)
        _ = framer.push(samples: chunk, generation: 1, model: model)

        let calls = model.calls
        #expect(calls.count == 3)
        #expect(calls[0].hiddenState == [Float](repeating: 0, count: 128))
        #expect(calls[0].cellState == [Float](repeating: 0, count: 128))
        #expect(calls[1].hiddenState == [Float](repeating: 1, count: 128))
        #expect(calls[1].cellState == [Float](repeating: 2, count: 128))
        #expect(calls[2].hiddenState == [Float](repeating: 2, count: 128))
        #expect(calls[2].cellState == [Float](repeating: 4, count: 128))

        // Generation change resets pending FIFO and LSTM state before inference.
        _ = framer.push(samples: chunk, generation: 2, model: model)
        #expect(framer.generation == 2)
        #expect(model.calls.last?.hiddenState == [Float](repeating: 0, count: 128))
        #expect(model.calls.last?.cellState == [Float](repeating: 0, count: 128))

        // Explicit reset(generation:) adopts the new generation and zeros state.
        framer.reset(generation: 7)
        #expect(framer.generation == 7)
        #expect(framer.evaluatedChunkCount == 0)
        #expect(framer.hiddenState == [Float](repeating: 0, count: 128))
        #expect(framer.cellState == [Float](repeating: 0, count: 128))
        _ = framer.push(samples: chunk, generation: 7, model: model)
        #expect(model.calls.last?.hiddenState == [Float](repeating: 0, count: 128))

        // Plain reset() also zeros all buffers/states while staying in the same generation.
        _ = framer.push(samples: chunk, generation: 7, model: model)
        framer.reset()
        #expect(framer.evaluatedChunkCount == 0)
        #expect(framer.pending.isEmpty)
        #expect(framer.context == [Float](repeating: 0, count: 64))
        _ = framer.push(samples: chunk, generation: 7, model: model)
        #expect(model.calls.last?.hiddenState == [Float](repeating: 0, count: 128))
        #expect(model.calls.last?.cellState == [Float](repeating: 0, count: 128))
    }

    @Test("Non-finite samples are sanitized to zero and repeated failures trigger probability fallback")
    func sanitizationAndFailureFallback() {
        var framer = StreamingVadFramer()
        let sanitizeModel = RecordingVadModel { _, _ in defaultVadOutput(probability: 0.4) }
        var samples = [Float](repeating: 0.25, count: 512)
        samples[0] = .nan
        samples[10] = .infinity
        samples[20] = -.infinity
        _ = framer.push(samples: samples, generation: 1, model: sanitizeModel)
        let window = sanitizeModel.calls[0].window
        #expect(window.count == 576)
        #expect(window[64] == 0)
        #expect(window[74] == 0)
        #expect(window[84] == 0)
        #expect(window[65] == 0.25)
        #expect(window.allSatisfy { $0.isFinite })

        var failingFramer = StreamingVadFramer()
        let failureModel = RecordingVadModel { call, index in
            switch index {
            case 0:
                return StreamingVadInferenceOutput(
                    probability: 0.75,
                    nextHiddenState: [Float](repeating: 1, count: 128),
                    nextCellState: [Float](repeating: 2, count: 128)
                )
            case 1:
                throw TestVadError.inferenceFailed
            case 2:
                return StreamingVadInferenceOutput(
                    probability: .nan,
                    nextHiddenState: [Float](repeating: 3, count: 128),
                    nextCellState: [Float](repeating: 4, count: 128)
                )
            case 3:
                throw TestVadError.inferenceFailed
            default:
                // Over-range probability is clamped; malformed/non-finite state falls back to zeros.
                return StreamingVadInferenceOutput(
                    probability: 1.5,
                    nextHiddenState: [Float](repeating: .nan, count: 128),
                    nextCellState: [Float](repeating: 4, count: 127)
                )
            }
        }
        let chunk = [Float](repeating: 0.1, count: 512)

        let first = failingFramer.push(samples: chunk, generation: 1, model: failureModel)
        #expect(first == [0.75])
        #expect(failingFramer.currentProbability() == 0.75)
        #expect(failingFramer.hasEvaluatedChunk)
        #expect(failingFramer.evaluatedChunkCount == 1)
        #expect(failingFramer.consecutiveFailures == 0)
        #expect(failingFramer.hiddenState == [Float](repeating: 1, count: 128))
        #expect(failingFramer.cellState == [Float](repeating: 2, count: 128))

        _ = failingFramer.push(samples: chunk, generation: 1, model: failureModel)
        #expect(failingFramer.consecutiveFailures == 1)
        #expect(failingFramer.currentProbability() == 0.75)
        #expect(failingFramer.hiddenState == [Float](repeating: 0, count: 128))
        #expect(failingFramer.cellState == [Float](repeating: 0, count: 128))

        _ = failingFramer.push(samples: chunk, generation: 1, model: failureModel)
        #expect(failingFramer.consecutiveFailures == 2)
        #expect(failingFramer.currentProbability() == 0.75)
        #expect(failingFramer.evaluatedChunkCount == 1)

        _ = failingFramer.push(samples: chunk, generation: 1, model: failureModel)
        #expect(failingFramer.consecutiveFailures == 3)
        #expect(failingFramer.currentProbability() == nil)
        #expect(failingFramer.currentProbability(maxFailuresBeforeFallback: 4) == 0.75)
        #expect(failingFramer.evaluatedChunkCount == 1)

        let recovered = failingFramer.push(samples: chunk, generation: 1, model: failureModel)
        #expect(recovered == [1.0])
        #expect(failingFramer.consecutiveFailures == 0)
        #expect(failingFramer.hasEvaluatedChunk)
        #expect(failingFramer.evaluatedChunkCount == 2)
        #expect(failingFramer.latestProbability == 1.0)
        #expect(failingFramer.currentProbability() == 1.0)
        #expect(failingFramer.hiddenState == [Float](repeating: 0, count: 128))
        #expect(failingFramer.cellState == [Float](repeating: 0, count: 128))
    }
}

@Suite("LiveSpeechGate VAD policy")
struct LiveSpeechGateVadPolicyTests {
    private let testPCM = Data(repeating: 0x40, count: 640)
    private let testSilence = Data(count: 640)

    private func rawInput(
        nowMs: Double,
        frameDurationMs: Double? = 20,
        rms: Double = 0.0004,
        processorSpeech: Bool = false,
        coalescePreRoll: Bool = false,
        applyBoundaryFade: Bool = false,
        vadProbability: Double?,
        vadChunkAdvanced: Bool = false,
        playbackActive: Bool = false
    ) -> SpeechGateRawFrameInput {
        SpeechGateRawFrameInput(
            pcm16: testPCM,
            silencePCM16: testSilence,
            samplesLength: 320,
            frameRms: rms,
            noiseFloor: 0.001,
            isProcessorSpeech: processorSpeech,
            playbackActive: playbackActive,
            nowMs: nowMs,
            frameDurationMs: frameDurationMs,
            coalescePreRoll: coalescePreRoll,
            applyBoundaryFade: applyBoundaryFade,
            vadSpeechProbability: vadProbability,
            vadChunkAdvanced: vadChunkAdvanced
        )
    }

    @Test("Fast onset opens on one chunk and flushes 400 ms pre-roll with aligned probabilities")
    func fastOnsetOpensAndFlushesPreRoll() {
        let config = LiveSpeechGateConfig(
            hangoverMs: 1_900,
            playbackHangoverMs: 700,
            preRollMs: 400,
            minOnsetMs: 20,
            vadFastOnsetProb: 0.45,
            vadSoftOnsetProb: 0.28,
            vadSoftOnsetChunks: 2,
            vadHangoverMs: 1_900
        )
        let gate = LiveSpeechGate(initialConfig: config)
        for index in 0..<20 {
            let result = gate.evaluateRawFrame(
                rawInput(
                    nowMs: Double(index) * 20,
                    vadProbability: 0.05,
                    vadChunkAdvanced: true
                )
            )
            #expect(!result.gateOpen)
            #expect(result.framesPCM16 == [testSilence])
            #expect(result.frameProbabilities == [0.05])
            #expect(!result.isNewTurnOnset)
        }

        let onset = gate.evaluateRawFrame(
            rawInput(
                nowMs: 400,
                vadProbability: 0.45,
                vadChunkAdvanced: true
            )
        )
        #expect(onset.gateOpen)
        #expect(onset.isActiveSpeech)
        #expect(onset.isNewTurnOnset)
        #expect(onset.streamState == .unitySpeech)
        #expect(onset.flushedPreRollFrameCount == 20)
        #expect(onset.framesPCM16.count == 21)
        #expect(onset.frameProbabilities.count == onset.framesPCM16.count)
        #expect(onset.frameProbabilities.prefix(20).allSatisfy { $0 == 0.05 })
        #expect(onset.frameProbabilities.last == 0.45)
    }

    @Test("Coalesced pre-roll onset preserves exact frameProbabilities count alignment")
    func coalescedPreRollProbabilityAlignment() {
        let config = LiveSpeechGateConfig(
            hangoverMs: 1_900,
            preRollMs: 400,
            minOnsetMs: 20
        )
        let gate = LiveSpeechGate(initialConfig: config)
        for index in 0..<20 {
            _ = gate.evaluateRawFrame(
                rawInput(
                    nowMs: Double(index) * 20,
                    coalescePreRoll: true,
                    vadProbability: 0.02,
                    vadChunkAdvanced: true
                )
            )
        }
        let onset = gate.evaluateRawFrame(
            rawInput(
                nowMs: 400,
                coalescePreRoll: true,
                vadProbability: 0.8,
                vadChunkAdvanced: true
            )
        )
        #expect(onset.gateOpen)
        #expect(onset.isNewTurnOnset)
        #expect(onset.flushedPreRollFrameCount == 20)
        #expect(onset.framesPCM16.count == 2)
        #expect(onset.frameProbabilities.count == onset.framesPCM16.count)
        #expect(onset.frameProbabilities.last == 0.8)
    }

    @Test("Soft onset requires consecutive chunks and resets when interrupted by low probability")
    func softOnsetConsecutiveChunksAndReset() {
        let gate = LiveSpeechGate(
            initialConfig: LiveSpeechGateConfig(
                hangoverMs: 1_900,
                preRollMs: 0,
                minOnsetMs: 20
            )
        )
        let first = gate.evaluateRawFrame(
            rawInput(nowMs: 0, vadProbability: 0.30, vadChunkAdvanced: true)
        )
        #expect(!first.gateOpen)
        #expect(!first.isNewTurnOnset)
        #expect(first.frameProbabilities == [0.30])

        let second = gate.evaluateRawFrame(
            rawInput(nowMs: 20, vadProbability: 0.30, vadChunkAdvanced: true)
        )
        #expect(second.gateOpen)
        #expect(second.isActiveSpeech)
        #expect(second.isNewTurnOnset)
        #expect(second.streamState == .unitySpeech)

        let interruptedGate = LiveSpeechGate(
            initialConfig: LiveSpeechGateConfig(
                hangoverMs: 1_900,
                preRollMs: 0,
                minOnsetMs: 20
            )
        )
        #expect(!interruptedGate.evaluateRawFrame(
            rawInput(nowMs: 0, vadProbability: 0.30, vadChunkAdvanced: true)
        ).gateOpen)
        #expect(!interruptedGate.evaluateRawFrame(
            rawInput(nowMs: 20, vadProbability: 0.10, vadChunkAdvanced: true)
        ).gateOpen)
        #expect(!interruptedGate.evaluateRawFrame(
            rawInput(nowMs: 40, vadProbability: 0.30, vadChunkAdvanced: true)
        ).gateOpen)
        #expect(interruptedGate.evaluateRawFrame(
            rawInput(nowMs: 60, vadProbability: 0.30, vadChunkAdvanced: true)
        ).gateOpen)

        // Without chunk-advance signaling, soft frames accumulate in 32 ms blocks.
        let accumulatedGate = LiveSpeechGate(
            initialConfig: LiveSpeechGateConfig(
                hangoverMs: 1_900,
                preRollMs: 0,
                minOnsetMs: 20
            )
        )
        #expect(!accumulatedGate.evaluateRawFrame(
            rawInput(
                nowMs: 0,
                frameDurationMs: 32,
                vadProbability: 0.30,
                vadChunkAdvanced: false
            )
        ).gateOpen)
        #expect(accumulatedGate.evaluateRawFrame(
            rawInput(
                nowMs: 32,
                frameDurationMs: 32,
                vadProbability: 0.30,
                vadChunkAdvanced: false
            )
        ).gateOpen)
    }

    @Test("Hangover holds open for 1900 ms after probability drops, then transitions as configured")
    func hangoverHoldAndTransitions() {
        let gate = LiveSpeechGate(
            initialConfig: LiveSpeechGateConfig(
                hangoverMs: 1_900,
                preRollMs: 0,
                minOnsetMs: 20,
                comfortFloorGain: 0,
                vadHangoverMs: 1_900
            )
        )
        let onset = gate.evaluateRawFrame(
            rawInput(nowMs: 0, vadProbability: 0.45, vadChunkAdvanced: true)
        )
        #expect(onset.gateOpen)
        #expect(onset.isActiveSpeech)

        for step in 1..<95 {
            let held = gate.evaluateRawFrame(
                rawInput(
                    nowMs: Double(step) * 20,
                    vadProbability: 0.05,
                    vadChunkAdvanced: true
                )
            )
            #expect(held.gateOpen, "VAD hangover closed early at step \(step)")
            #expect(held.streamState == .unitySpeech)
            #expect(!held.isActiveSpeech)
        }
        let closed = gate.evaluateRawFrame(
            rawInput(nowMs: 1_900, vadProbability: 0.05, vadChunkAdvanced: true)
        )
        #expect(!closed.gateOpen)
        #expect(closed.streamState == .closedSilence)
        #expect(closed.framesPCM16 == [testSilence])

        // Configured conversational hold starts once the VAD hangover expires.
        let holdGate = LiveSpeechGate(
            initialConfig: LiveSpeechGateConfig(
                hangoverMs: 1_900,
                preRollMs: 0,
                minOnsetMs: 20,
                conversationalHoldMs: 260,
                comfortFloorGain: 0.1,
                comfortFloorCrossfadeMs: 30,
                vadHangoverMs: 60
            )
        )
        _ = holdGate.evaluateRawFrame(
            rawInput(nowMs: 0, vadProbability: 0.45, vadChunkAdvanced: true)
        )
        var enteredHold = false
        var enteredCrossfade = false
        var now = 20.0
        while now <= 500 {
            let result = holdGate.evaluateRawFrame(
                rawInput(nowMs: now, vadProbability: 0.05, vadChunkAdvanced: true)
            )
            if result.streamState == .unityConversationalHold {
                enteredHold = true
                #expect(!result.gateOpen)
            }
            if result.streamState == .comfortCrossfade {
                enteredCrossfade = true
                #expect(!result.gateOpen)
                #expect(result.frameProbabilities.count == result.framesPCM16.count)
                break
            }
            now += 20
        }
        #expect(enteredHold)
        #expect(enteredCrossfade)
    }

    @Test("Nil VAD probability preserves legacy RMS onset, pre-roll, and hangover behavior")
    func nilVadMatchesLegacyRMSBehavior() {
        let config = LiveSpeechGateConfig(
            hangoverMs: 60,
            playbackHangoverMs: 20,
            preRollMs: 200,
            minOnsetMs: 20
        )
        let gate = LiveSpeechGate(initialConfig: config)
        for index in 0..<10 {
            let result = gate.evaluateRawFrame(
                rawInput(
                    nowMs: Double(index) * 20,
                    vadProbability: nil,
                    vadChunkAdvanced: false
                )
            )
            #expect(!result.gateOpen)
            #expect(result.streamState == .closedSilence)
            #expect(result.framesPCM16 == [testSilence])
            #expect(result.frameProbabilities == [nil])
        }

        let onset = gate.evaluateRawFrame(
            rawInput(
                nowMs: 200,
                rms: 0.08,
                processorSpeech: false,
                vadProbability: nil
            )
        )
        #expect(onset.gateOpen)
        #expect(onset.isActiveSpeech)
        #expect(onset.isNewTurnOnset)
        #expect(onset.flushedPreRollFrameCount == 10)
        #expect(onset.framesPCM16.count == 11)
        #expect(onset.frameProbabilities.count == 11)
        #expect(onset.frameProbabilities.allSatisfy { $0 == nil })

        let hangover = gate.evaluateRawFrame(
            rawInput(
                nowMs: 220,
                vadProbability: nil
            )
        )
        #expect(hangover.gateOpen)
        #expect(!hangover.isActiveSpeech)
        #expect(!hangover.isNewTurnOnset)

        let stillOpenHangover = gate.evaluateRawFrame(
            rawInput(
                nowMs: 240,
                vadProbability: nil
            )
        )
        #expect(stillOpenHangover.gateOpen)
        #expect(!stillOpenHangover.isActiveSpeech)

        let closed = gate.evaluateRawFrame(
            rawInput(
                nowMs: 260,
                vadProbability: nil
            )
        )
        #expect(!closed.gateOpen)
        #expect(closed.streamState == .closedSilence)
    }
}
