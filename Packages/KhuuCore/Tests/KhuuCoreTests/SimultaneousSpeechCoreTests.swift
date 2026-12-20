import Foundation
import Testing
@testable import KhuuCore

@Suite("Simultaneous Speech shared core reducers")
struct SimultaneousSpeechCoreTests {
    // MARK: - LivePlaybackProgressTracker

    @Test("Mid-turn pause keeps open simultaneous turn alive for clause 2 and terminates on markStreamCompleted")
    func playbackTrackerMidTurnPauseRetainsOpenTurn() {
        var tracker = LivePlaybackProgressTracker()
        tracker.recordChunk(turnId: 1, chunkMs: 600, nowMs: 0, text: "Clause one.")
        _ = tracker.setPlaybackActive(true, nowMs: 0)

        // Clause 1 drains while the stream is still open: non-terminal update.
        let clauseOneDrained = tracker.tick(nowMs: 600)
        #expect(
            clauseOneDrained == [
                .init(turnId: 1, playedMs: 600, durationMs: 600, audioEnded: false, text: "Clause one."),
            ]
        )
        #expect(tracker.activeTurnId == 1)

        // Mid-turn buffer drain stops playback: must not finalize the open stream.
        let paused = tracker.setPlaybackActive(false, nowMs: 650)
        #expect(
            paused == [
                .init(turnId: 1, playedMs: 600, durationMs: 600, audioEnded: false, text: "Clause one."),
            ]
        )
        #expect(tracker.hasPendingTurns)
        #expect(tracker.pendingTurnIds == [1])

        // Clause 2 arrives while the same turn is still streaming.
        tracker.recordChunk(turnId: 1, chunkMs: 400, nowMs: 800, text: "Clause one. Clause two.")
        #expect(tracker.activeTurnId == 1)
        #expect(tracker.pendingTurnIds == [1])

        // Resuming playback anchors the clock and drains only the new 400 ms tail.
        #expect(tracker.setPlaybackActive(true, nowMs: 800).isEmpty)
        let partial = tracker.tick(nowMs: 1_000)
        #expect(
            partial == [
                .init(turnId: 1, playedMs: 800, durationMs: 1_000, audioEnded: false, text: "Clause one. Clause two."),
            ]
        )
        let drainedClauseTwo = tracker.tick(nowMs: 1_200)
        #expect(
            drainedClauseTwo == [
                .init(turnId: 1, playedMs: 1_000, durationMs: 1_000, audioEnded: false, text: "Clause one. Clause two."),
            ]
        )
        #expect(tracker.hasPendingTurns)

        // turnComplete arrives after the last clause already drained: terminal update immediately.
        let terminal = tracker.markStreamCompleted(turnId: 1)
        #expect(
            terminal == .init(turnId: 1, playedMs: 1_000, durationMs: 1_000, audioEnded: true, text: "Clause one. Clause two.")
        )
        #expect(!tracker.hasPendingTurns)
        #expect(tracker.activeTurnId == nil)
    }

    @Test("markStreamCompleted while stopped after drain emits terminal audioEnded and prunes")
    func playbackTrackerMarkStreamCompletedWhileStopped() {
        var tracker = LivePlaybackProgressTracker()
        tracker.recordChunk(turnId: 3, chunkMs: 500, nowMs: 0, text: "สวัสดี")
        _ = tracker.setPlaybackActive(true, nowMs: 0)
        _ = tracker.tick(nowMs: 500)
        let paused = tracker.setPlaybackActive(false, nowMs: 500)
        #expect(paused == [.init(turnId: 3, playedMs: 500, durationMs: 500, audioEnded: false, text: "สวัสดี")])
        #expect(tracker.activeTurnId == 3)

        let terminal = tracker.markStreamCompleted(turnId: 3)
        #expect(terminal == .init(turnId: 3, playedMs: 500, durationMs: 500, audioEnded: true, text: "สวัสดี"))
        #expect(!tracker.hasPendingTurns)
        #expect(tracker.pendingTurnIds.isEmpty)
        // Repeated/unknown completions are ignored.
        #expect(tracker.markStreamCompleted(turnId: 3) == nil)
        #expect(tracker.markStreamCompleted(turnId: 0) == nil)
    }

    @Test("markStreamCompleted while playing waits for drain when chunks remain and finalizes when drained")
    func playbackTrackerMarkStreamCompletedWhilePlaying() {
        var tracker = LivePlaybackProgressTracker()
        tracker.recordChunk(turnId: 5, chunkMs: 400, nowMs: 0)
        _ = tracker.setPlaybackActive(true, nowMs: 0)
        _ = tracker.tick(nowMs: 100)

        // Chunks still remain: only record streamCompleted.
        #expect(tracker.markStreamCompleted(turnId: 5) == nil)
        #expect(tracker.activeTurnId == 5)
        let drained = tracker.tick(nowMs: 500)
        #expect(drained == [.init(turnId: 5, playedMs: 400, durationMs: 400, audioEnded: true)])
        #expect(!tracker.hasPendingTurns)
    }

    @Test("markStreamCompleted before playback begins does not drop pending turn")
    func playbackTrackerMarkStreamCompletedBeforePlayback() {
        var tracker = LivePlaybackProgressTracker()
        tracker.recordChunk(turnId: 6, chunkMs: 300, nowMs: 0)
        #expect(tracker.markStreamCompleted(turnId: 6) == nil)
        #expect(tracker.pendingTurnIds == [6])
        #expect(tracker.setPlaybackActive(true, nowMs: 0).isEmpty)
        #expect(tracker.tick(nowMs: 300) == [.init(turnId: 6, playedMs: 300, durationMs: 300, audioEnded: true)])
        #expect(!tracker.hasPendingTurns)
    }

    @Test("Turn-end stop finalizes completed streams with audioEnded true")
    func playbackTrackerCompletedStreamStopUnchanged() {
        var tracker = LivePlaybackProgressTracker()
        tracker.recordChunk(turnId: 1, chunkMs: 300, nowMs: 0)
        tracker.recordChunk(turnId: 2, chunkMs: 400, nowMs: 0)
        tracker.markStreamCompleted(turnId: 1)
        tracker.markStreamCompleted(turnId: 2)
        _ = tracker.setPlaybackActive(true, nowMs: 0)
        _ = tracker.tick(nowMs: 100)
        let ended = tracker.setPlaybackActive(false, nowMs: 150)
        #expect(
            ended == [
                .init(turnId: 1, playedMs: 300, durationMs: 300, audioEnded: true),
                .init(turnId: 2, playedMs: 400, durationMs: 400, audioEnded: true),
            ]
        )
        #expect(!tracker.hasPendingTurns)
    }

    // MARK: - LiveSpeechGate

    @Test("simultaneousMode clamps open gate hangover on playback start while default mode closes")
    func speechGateSimultaneousModeParity() {
        let silence = PCMCodec.silenceBase64(sampleCount: 320)
        let frame = "UklGRg=="
        let config = LiveSpeechGateConfig(hangoverMs: 1_900, playbackHangoverMs: 700, preRollMs: 400, minOnsetMs: 20)

        func run(simultaneousMode: Bool) -> [SpeechGateFrameResult] {
            let gate = LiveSpeechGate(initialConfig: config)
            var results: [SpeechGateFrameResult] = []
            // Idle speech opens the gate with the long idle hangover.
            results.append(
                gate.evaluateFrame(
                    SpeechGateFrameInput(
                        pcmBase64: frame,
                        silenceBase64: silence,
                        samplesLength: 320,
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
            )
            // Playback starts mid-utterance on a transient soft/quiet frame.
            results.append(
                gate.evaluateFrame(
                    SpeechGateFrameInput(
                        pcmBase64: frame,
                        silenceBase64: silence,
                        samplesLength: 320,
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
            )
            return results
        }

        let simultaneous = run(simultaneousMode: true)
        #expect(simultaneous[0].gateOpen)
        #expect(simultaneous[1].gateOpen)
        #expect(simultaneous[1].framesToSend == [frame])

        let legacy = run(simultaneousMode: false)
        #expect(legacy[0].gateOpen)
        #expect(!legacy[1].gateOpen)
        #expect(legacy[1].framesToSend == [silence])
    }

    // MARK: - SimultaneousDuckingEnvelope

    @Test("Ducking envelope attacks smoothly toward clamped target and releases toward unity")
    func duckingEnvelopeAttackAndRelease() {
        var envelope = SimultaneousDuckingEnvelope()
        #expect(envelope.gain == 1.0)
        var gain: Float = 1.0
        var previous: Float = 1.0
        for _ in 0..<3 {
            gain = envelope.step(shouldDuck: true, targetDuckGain: 0.62, frameMs: 20)
            #expect(gain < previous)
            #expect(gain >= 0.62)
            previous = gain
        }
        // ~60 ms one-pole attack reaches ~63% of the way from 1.0 to 0.62.
        #expect(abs(Double(gain) - 0.7602) < 0.01)
        for _ in 0..<40 {
            gain = envelope.step(shouldDuck: true, targetDuckGain: 0.62, frameMs: 20)
        }
        #expect(abs(Double(gain) - 0.62) < 0.001)

        // Release begins on the first non-ducked frame and reaches unity smoothly.
        let firstRelease = envelope.step(shouldDuck: false, targetDuckGain: 0.62, frameMs: 20)
        #expect(firstRelease > gain)
        #expect(firstRelease < 1.0)
        var released = firstRelease
        for _ in 0..<14 {
            released = envelope.step(shouldDuck: false, targetDuckGain: 0.62, frameMs: 20)
        }
        // ~280 ms one-pole release reaches ~63% of the way back to 1.0.
        #expect(abs(Double(released) - 0.860) < 0.02)
        for _ in 0..<100 {
            released = envelope.step(shouldDuck: false, targetDuckGain: 0.62, frameMs: 20)
        }
        #expect(abs(Double(released) - 1.0) < 0.001)

        // Attack is faster than release for the same frame duration.
        var attack = SimultaneousDuckingEnvelope()
        let attackStep = attack.step(shouldDuck: true, targetDuckGain: 0.35, frameMs: 20)
        var release = SimultaneousDuckingEnvelope()
        for _ in 0..<200 {
            _ = release.step(shouldDuck: true, targetDuckGain: 0.5, frameMs: 20)
        }
        let releaseStep = release.step(shouldDuck: false, targetDuckGain: 0.5, frameMs: 20)
        let attackDelta = 1.0 - attackStep
        let releaseDelta = releaseStep - 0.5
        #expect(attackDelta > releaseDelta)
    }

    @Test("Ducking envelope clamps targets, handles invalid input, and resets to unity")
    func duckingEnvelopeClampInvalidAndReset() {
        var envelope = SimultaneousDuckingEnvelope()
        for _ in 0..<200 {
            _ = envelope.step(shouldDuck: true, targetDuckGain: 0.01, frameMs: 20)
        }
        #expect(envelope.gain >= Float(SimultaneousDuckingEnvelope.minGain))
        #expect(abs(Double(envelope.gain) - 0.35) < 0.001)

        // Target above unity clamps to 1.0; non-finite targets fall back to unity.
        let resetGain = envelope.reset()
        #expect(resetGain == 1.0)
        #expect(envelope.gain == 1.0)
        #expect(envelope.step(shouldDuck: true, targetDuckGain: 2.0, frameMs: 20) == 1.0)
        #expect(envelope.step(shouldDuck: true, targetDuckGain: .nan, frameMs: 20) == 1.0)
        #expect(envelope.step(shouldDuck: true, targetDuckGain: .infinity, frameMs: 20) == 1.0)

        // Zero/negative/non-finite frame durations do not move the envelope.
        let ducked = envelope.step(shouldDuck: true, targetDuckGain: 0.62, frameMs: 20)
        #expect(envelope.step(shouldDuck: true, targetDuckGain: 0.62, frameMs: 0) == ducked)
        #expect(envelope.step(shouldDuck: true, targetDuckGain: 0.62, frameMs: -20) == ducked)
        #expect(envelope.step(shouldDuck: true, targetDuckGain: 0.62, frameMs: .nan) == ducked)

        // Reset both resets state and returns unity.
        #expect(envelope.reset() == 1.0)
        #expect(envelope.gain == 1.0)
        #expect(envelope.step(shouldDuck: false, targetDuckGain: 0.35, frameMs: 20) == 1.0)
    }

    // MARK: - SpokenAudioTurnSequencer.cancelTurn

    @Test("cancelTurn removes only the queued turn and preserves current and other queued turns")
    func sequencerCancelQueuedTurnOnly() {
        var audio: [(Int, String)] = []
        var completed: [(Int, Bool?)] = []
        let sequencer = SpokenAudioTurnSequencer(
            callbacks: SpokenAudioTurnSequencerCallbacks(
                emitAudio: { audio.append(($0, $1)) },
                emitComplete: { completed.append(($0, $1)) }
            )
        )
        sequencer.pushAudio(turnId: 1, chunk: "one-a")
        sequencer.pushAudio(turnId: 2, chunk: "two-a")
        sequencer.pushAudio(turnId: 3, chunk: "three-a")
        sequencer.pushAudio(turnId: 2, chunk: "two-b")
        #expect(sequencer.speakingTurnId == 1)
        #expect(sequencer.hasQueuedAudio)

        #expect(sequencer.cancelTurn(turnId: 2))
        #expect(sequencer.speakingTurnId == 1)
        #expect(!sequencer.cancelTurn(turnId: 2))
        #expect(!sequencer.cancelTurn(turnId: 99))

        sequencer.complete(turnId: 1, empty: false)
        #expect(sequencer.speakingTurnId == 3)
        sequencer.complete(turnId: 3, empty: false)
        #expect(sequencer.speakingTurnId == nil)
        #expect(!sequencer.hasQueuedAudio)
        #expect(audio.map { "\($0.0):\($0.1)" } == ["1:one-a", "3:three-a"])
        #expect(completed.map { $0.0 } == [1, 3])
    }

    @Test("cancelTurn on the current turn clears it and advances to the next queued lane")
    func sequencerCancelCurrentAdvances() {
        var audio: [(Int, String)] = []
        var completed: [(Int, Bool?)] = []
        let sequencer = SpokenAudioTurnSequencer(
            callbacks: SpokenAudioTurnSequencerCallbacks(
                emitAudio: { audio.append(($0, $1)) },
                emitComplete: { completed.append(($0, $1)) }
            )
        )
        sequencer.pushAudio(turnId: 10, chunk: "ten-a")
        sequencer.pushAudio(turnId: 11, chunk: "eleven-a")
        sequencer.pushAudio(turnId: 12, chunk: "twelve-a")

        #expect(sequencer.cancelTurn(turnId: 10))
        #expect(sequencer.speakingTurnId == 11)
        #expect(audio.map { "\($0.0):\($0.1)" } == ["10:ten-a", "11:eleven-a"])
        #expect(completed.isEmpty)
        #expect(!sequencer.cancelTurn(turnId: 10))

        // Cancelling the final speaking turn leaves the sequencer idle.
        #expect(sequencer.cancelTurn(turnId: 11))
        #expect(sequencer.speakingTurnId == 12)
        #expect(sequencer.cancelTurn(turnId: 12))
        #expect(sequencer.speakingTurnId == nil)
        #expect(!sequencer.hasQueuedAudio)
        #expect(audio.map { "\($0.0):\($0.1)" } == ["10:ten-a", "11:eleven-a", "12:twelve-a"])
    }
}
