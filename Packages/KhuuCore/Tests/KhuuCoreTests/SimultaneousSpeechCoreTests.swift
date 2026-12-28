import Foundation
import Testing
@testable import KhuuCore

@Suite("Simultaneous Speech shared core reducers")
struct SimultaneousSpeechCoreTests {
    private final class SequencerProbeRecorder {
        var audio: [(Int, String)] = []
        var completed: [(Int, Bool?)] = []
    }

    private func makeSequencerProbe() -> (
        sequencer: SpokenAudioTurnSequencer,
        recorder: SequencerProbeRecorder
    ) {
        let recorder = SequencerProbeRecorder()
        let sequencer = SpokenAudioTurnSequencer(
            callbacks: SpokenAudioTurnSequencerCallbacks(
                emitAudio: { recorder.audio.append(($0, $1)) },
                emitComplete: { recorder.completed.append(($0, $1)) }
            )
        )
        return (sequencer: sequencer, recorder: recorder)
    }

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

    @Test("Playback stop does not finalize a queued completed turn behind an open head")
    func playbackTrackerQueuedCompletedTurnBehindOpenHeadSurvivesStop() {
        var tracker = LivePlaybackProgressTracker()
        tracker.recordChunk(turnId: 1, chunkMs: 300, nowMs: 0, text: "head")
        tracker.recordChunk(turnId: 2, chunkMs: 400, nowMs: 0, text: "queued")
        tracker.markStreamCompleted(turnId: 2)
        _ = tracker.setPlaybackActive(true, nowMs: 0)
        #expect(tracker.tick(nowMs: 100) == [
            .init(turnId: 1, playedMs: 100, durationMs: 300, audioEnded: false, text: "head"),
        ])

        let paused = tracker.setPlaybackActive(false, nowMs: 150)
        #expect(paused == [
            .init(turnId: 1, playedMs: 100, durationMs: 300, audioEnded: false, text: "head"),
        ])
        #expect(tracker.pendingTurnIds == [1, 2])
        // Turn 2 must still be cancellable/unstarted rather than falsely marked played/ended.
        #expect(tracker.cancelTurn(turnId: 2, includeUnstarted: true) == .init(
            turnId: 2,
            playedMs: 0,
            durationMs: 400,
            audioEnded: true,
            text: "queued"
        ))
        #expect(tracker.pendingTurnIds == [1])
    }

    @Test("Playback stop keeps zero-played open turns unstarted")
    func playbackTrackerStopKeepsUnplayedOpenTurnUnstarted() {
        var tracker = LivePlaybackProgressTracker()
        tracker.recordChunk(turnId: 1, chunkMs: 500, nowMs: 0, text: "unplayed")
        _ = tracker.setPlaybackActive(true, nowMs: 0)
        let stopped = tracker.setPlaybackActive(false, nowMs: 0)
        #expect(stopped == [
            .init(turnId: 1, playedMs: 0, durationMs: 500, audioEnded: false, text: "unplayed"),
        ])
        #expect(tracker.pendingTurnIds == [1])
        #expect(tracker.cancelTurn(turnId: 1) == nil)
    }

    @Test("Paused tick evicts a stalled drained open head with a queued newer turn")
    func playbackTrackerPausedTickEvictsStalledOpenHead() {
        var tracker = LivePlaybackProgressTracker(openHeadStallFallbackMs: 500)
        tracker.recordChunk(turnId: 1, chunkMs: 200, nowMs: 0, text: "one")
        tracker.recordChunk(turnId: 2, chunkMs: 300, nowMs: 0, text: "two")
        _ = tracker.setPlaybackActive(true, nowMs: 0)
        #expect(tracker.tick(nowMs: 200) == [
            .init(turnId: 1, playedMs: 200, durationMs: 200, audioEnded: false, text: "one"),
        ])
        _ = tracker.setPlaybackActive(false, nowMs: 200)
        #expect(tracker.pendingTurnIds == [1, 2])
        #expect(tracker.tick(nowMs: 499).isEmpty)
        #expect(tracker.tick(nowMs: 500) == [
            .init(turnId: 1, playedMs: 200, durationMs: 200, audioEnded: true, text: "one"),
        ])
        #expect(tracker.pendingTurnIds == [2])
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
        let (sequencer, recorder) = makeSequencerProbe()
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
        #expect(recorder.audio.map { "\($0.0):\($0.1)" } == ["1:one-a", "3:three-a"])
        #expect(recorder.completed.map { $0.0 } == [1, 3])
    }

    @Test("cancelTurn on the current turn clears it and advances to the next queued lane")
    func sequencerCancelCurrentAdvances() {
        let (sequencer, recorder) = makeSequencerProbe()
        sequencer.pushAudio(turnId: 10, chunk: "ten-a")
        sequencer.pushAudio(turnId: 11, chunk: "eleven-a")
        sequencer.pushAudio(turnId: 12, chunk: "twelve-a")

        #expect(sequencer.cancelTurn(turnId: 10))
        #expect(sequencer.speakingTurnId == 11)
        #expect(recorder.audio.map { "\($0.0):\($0.1)" } == ["10:ten-a", "11:eleven-a"])
        #expect(recorder.completed.isEmpty)
        #expect(!sequencer.cancelTurn(turnId: 10))

        // Cancelling the final speaking turn leaves the sequencer idle.
        #expect(sequencer.cancelTurn(turnId: 11))
        #expect(sequencer.speakingTurnId == 12)
        #expect(sequencer.cancelTurn(turnId: 12))
        #expect(sequencer.speakingTurnId == nil)
        #expect(!sequencer.hasQueuedAudio)
        #expect(recorder.audio.map { "\($0.0):\($0.1)" } == ["10:ten-a", "11:eleven-a", "12:twelve-a"])
    }

    // MARK: - LivePlaybackProgressTracker edge branches

    @Test("Open simultaneous turns preserve actual played progress and stay audioEnded false until stream completion")
    func playbackTrackerMultipleDrainedOpenTurnsFinalizeOnResumeTick() {
        var tracker = LivePlaybackProgressTracker()
        tracker.recordChunk(turnId: 1, chunkMs: 200, nowMs: 0, text: "one")
        tracker.recordChunk(turnId: 2, chunkMs: 200, nowMs: 0, text: "two")
        #expect(tracker.setPlaybackActive(true, nowMs: 0).isEmpty)
        #expect(
            tracker.tick(nowMs: 200) == [
                .init(turnId: 1, playedMs: 200, durationMs: 200, audioEnded: false, text: "one"),
            ]
        )
        let paused = tracker.setPlaybackActive(false, nowMs: 200)
        // Playback stop must not report unplayed turn 2 audio as drained.
        #expect(
            paused == [
                .init(turnId: 1, playedMs: 200, durationMs: 200, audioEnded: false, text: "one"),
                .init(turnId: 2, playedMs: 0, durationMs: 200, audioEnded: false, text: "two"),
            ]
        )
        #expect(tracker.pendingTurnIds == [1, 2])
        #expect(tracker.setPlaybackActive(true, nowMs: 200).isEmpty)
        // A newer queued turn must not finalize an open turn whose stream is still incomplete.
        let resumedTick = tracker.tick(nowMs: 200)
        #expect(resumedTick.isEmpty)
        #expect(tracker.pendingTurnIds == [1, 2])
        #expect(tracker.activeTurnId == 1)

        // Only explicit markStreamCompleted finalizes each open turn in turn.
        let firstEnded = tracker.markStreamCompleted(turnId: 1, nowMs: 210)
        #expect(firstEnded == .init(turnId: 1, playedMs: 200, durationMs: 200, audioEnded: true, text: "one"))
        #expect(
            tracker.tick(nowMs: 400) == [
                .init(turnId: 2, playedMs: 200, durationMs: 200, audioEnded: false, text: "two"),
            ]
        )
        #expect(tracker.markStreamCompleted(turnId: 2, nowMs: 410) == .init(
            turnId: 2,
            playedMs: 200,
            durationMs: 200,
            audioEnded: true,
            text: "two"
        ))
        #expect(!tracker.hasPendingTurns)
        #expect(tracker.pendingTurnIds.isEmpty)
        #expect(tracker.activeTurnId == nil)

        // With a single open drained turn the count guard does not finalize it either.
        var single = LivePlaybackProgressTracker()
        single.recordChunk(turnId: 1, chunkMs: 200, nowMs: 0, text: "only")
        _ = single.setPlaybackActive(true, nowMs: 0)
        #expect(
            single.tick(nowMs: 200) == [
                .init(turnId: 1, playedMs: 200, durationMs: 200, audioEnded: false, text: "only"),
            ]
        )
        let singlePaused = single.setPlaybackActive(false, nowMs: 200)
        #expect(
            singlePaused == [
                .init(turnId: 1, playedMs: 200, durationMs: 200, audioEnded: false, text: "only"),
            ]
        )
        _ = single.setPlaybackActive(true, nowMs: 200)
        #expect(single.tick(nowMs: 200).isEmpty)
        #expect(single.pendingTurnIds == [1])
        #expect(single.activeTurnId == 1)
    }

    @Test("cancelTurn(nil) clears all pending entries and reports only a started front turn")
    func playbackTrackerCancelAllMultiplePending() {
        var tracker = LivePlaybackProgressTracker()
        tracker.recordChunk(turnId: 1, chunkMs: 500, nowMs: 0, text: "first")
        tracker.recordChunk(turnId: 2, chunkMs: 400, nowMs: 0, text: "second")
        _ = tracker.setPlaybackActive(true, nowMs: 0)
        _ = tracker.tick(nowMs: 100)
        let cancelled = tracker.cancelTurn(turnId: nil)
        #expect(cancelled == .init(turnId: 1, playedMs: 100, durationMs: 500, audioEnded: true, text: "first"))
        #expect(!tracker.hasPendingTurns)
        #expect(tracker.pendingTurnIds.isEmpty)
        #expect(tracker.activeTurnId == nil)

        var unstarted = LivePlaybackProgressTracker()
        unstarted.recordChunk(turnId: 1, chunkMs: 300, nowMs: 0, text: "one")
        unstarted.recordChunk(turnId: 2, chunkMs: 300, nowMs: 0, text: "two")
        #expect(unstarted.cancelTurn(turnId: nil) == nil)
        #expect(!unstarted.hasPendingTurns)
        #expect(unstarted.pendingTurnIds.isEmpty)
    }

    // MARK: - SpokenAudioTurnSequencer edge branches

    @Test("Reentrant emitAudio completion during advance drops remaining chunks and advances")
    func sequencerReentrantEmitAudioMutatesAdvance() {
        var audio: [String] = []
        var completed: [(turnId: Int, empty: Bool?)] = []
        var sequencer: SpokenAudioTurnSequencer?
        sequencer = SpokenAudioTurnSequencer(
            callbacks: SpokenAudioTurnSequencerCallbacks(
                emitAudio: { turnId, chunk in
                    audio.append("\(turnId):\(chunk)")
                    if turnId == 2 && chunk == "b1" {
                        sequencer?.complete(turnId: 2, empty: true)
                    }
                },
                emitComplete: { turnId, empty in
                    completed.append((turnId, empty))
                }
            )
        )
        let seq = sequencer!
        seq.pushAudio(turnId: 1, chunk: "a1")
        seq.pushAudio(turnId: 2, chunk: "b1")
        seq.pushAudio(turnId: 2, chunk: "b2")
        seq.pushAudio(turnId: 3, chunk: "c1")
        seq.complete(turnId: 1, empty: false)
        // Reentrant complete(2) clears current mid-loop, so b2 is skipped and turn 3 advances.
        #expect(audio == ["1:a1", "2:b1", "3:c1"])
        #expect(completed.map(\.turnId) == [1, 2])
        #expect(completed[0].empty == false)
        #expect(completed[1].empty == true)
        #expect(seq.speakingTurnId == 3)
        #expect(!seq.hasQueuedAudio)
    }

    @Test("Reentrant emitComplete pushAudio hijacks current and leaves later queued turns waiting")
    func sequencerReentrantEmitCompleteMutatesCurrentAndQueue() {
        var audio: [String] = []
        var completed: [(turnId: Int, empty: Bool?)] = []
        var sequencer: SpokenAudioTurnSequencer?
        sequencer = SpokenAudioTurnSequencer(
            callbacks: SpokenAudioTurnSequencerCallbacks(
                emitAudio: { turnId, chunk in
                    audio.append("\(turnId):\(chunk)")
                },
                emitComplete: { turnId, empty in
                    completed.append((turnId, empty))
                    if turnId == 2 {
                        sequencer?.pushAudio(turnId: 4, chunk: "d")
                    }
                }
            )
        )
        let seq = sequencer!
        seq.pushAudio(turnId: 1, chunk: "a")
        seq.pushAudio(turnId: 2, chunk: "b")
        seq.complete(turnId: 2, empty: false)
        seq.pushAudio(turnId: 3, chunk: "c")
        seq.complete(turnId: 1, empty: true)
        // emitComplete(2) runs after current is cleared, so pushAudio(4) emits synchronously
        // and makes turn 4 current; advance stops with turn 3 still queued.
        #expect(audio == ["1:a", "2:b", "4:d"])
        #expect(completed.map(\.turnId) == [1, 2])
        #expect(completed[0].empty == true)
        #expect(completed[1].empty == false)
        #expect(seq.speakingTurnId == 4)
        #expect(seq.hasQueuedAudio)

        seq.complete(turnId: 4, empty: nil)
        #expect(audio == ["1:a", "2:b", "4:d", "3:c"])
        #expect(completed.map(\.turnId) == [1, 2, 4])
        #expect(completed[2].empty == nil)
        #expect(seq.speakingTurnId == 3)

        // Unknown turn completion emits directly without changing current or queue.
        seq.complete(turnId: 99, empty: true)
        #expect(audio == ["1:a", "2:b", "4:d", "3:c"])
        #expect(completed.map(\.turnId) == [1, 2, 4, 99])
        #expect(completed.last?.empty == true)
        #expect(seq.speakingTurnId == 3)
    }

    @Test("cancelAll orders current before queued and emits only pending queued completions")
    func sequencerCancelAllOrderingAndCompletionEvents() {
        var audio: [String] = []
        var completed: [(turnId: Int, empty: Bool?)] = []
        let seq = SpokenAudioTurnSequencer(
            callbacks: SpokenAudioTurnSequencerCallbacks(
                emitAudio: { turnId, chunk in audio.append("\(turnId):\(chunk)") },
                emitComplete: { turnId, empty in completed.append((turnId, empty)) }
            )
        )
        seq.pushAudio(turnId: 1, chunk: "a1")
        seq.pushAudio(turnId: 2, chunk: "b1")
        seq.complete(turnId: 2, empty: true)
        seq.pushAudio(turnId: 3, chunk: "c1")
        seq.complete(turnId: 3, empty: nil)
        seq.pushAudio(turnId: 4, chunk: "d1")
        seq.pushAudio(turnId: 5, chunk: "e1")
        seq.complete(turnId: 5, empty: false)

        let cancelled = seq.cancelAll()
        #expect(cancelled == [1, 2, 3, 4, 5])
        // Current turn 1 is cancelled without a terminal callback; queued completed turns emit.
        #expect(completed.map(\.turnId) == [2, 3, 5])
        #expect(completed[0].empty == true)
        #expect(completed[1].empty == nil)
        #expect(completed[2].empty == false)
        #expect(audio == ["1:a1"])
        #expect(seq.speakingTurnId == nil)
        #expect(!seq.hasQueuedAudio)
        #expect(seq.cancelAll().isEmpty)
        #expect(completed.map(\.turnId) == [2, 3, 5])
    }

    @Test("Queued 4000-chunk cap keeps pending completion ordered after the last retained chunk")
    func sequencerQueuedChunkCapWithPendingCompletion() {
        var audio: [(turnId: Int, chunk: String)] = []
        var completed: [(turnId: Int, empty: Bool?)] = []
        let seq = SpokenAudioTurnSequencer(
            callbacks: SpokenAudioTurnSequencerCallbacks(
                emitAudio: { audio.append(($0, $1)) },
                emitComplete: { completed.append(($0, $1)) }
            )
        )
        seq.pushAudio(turnId: 1, chunk: "start")
        for index in 0..<4_005 {
            seq.pushAudio(turnId: 2, chunk: "c\(index)")
        }
        seq.complete(turnId: 2, empty: true)
        #expect(completed.isEmpty)
        seq.complete(turnId: 1, empty: false)

        let turnTwoChunks = audio.filter { $0.turnId == 2 }.map(\.chunk)
        #expect(turnTwoChunks.count == 4_000)
        #expect(turnTwoChunks.first == "c0")
        #expect(turnTwoChunks.last == "c3999")
        #expect(completed.map(\.turnId) == [1, 2])
        #expect(completed[0].empty == false)
        #expect(completed[1].empty == true)
        #expect(seq.speakingTurnId == nil)
        #expect(!seq.hasQueuedAudio)
    }

    @Test("Paused tick stays FIFO-aware and never finalizes a completed queued turn behind an open head")
    func pausedTickDoesNotFinalizeQueuedCompletedTurnBehindOpenHead() {
        var tracker = LivePlaybackProgressTracker(openHeadStallFallbackMs: 2_500)
        tracker.recordChunk(turnId: 1, chunkMs: 500, nowMs: 0, text: "open-head")
        tracker.recordChunk(turnId: 2, chunkMs: 400, nowMs: 0, text: "queued-complete")
        #expect(tracker.markStreamCompleted(turnId: 2, nowMs: 0) == nil)
        _ = tracker.setPlaybackActive(false, nowMs: 0)

        // After completion grace (1500ms), open unplayed turn 1 is still head, so turn 2 must NOT finalize out of FIFO order.
        let updatesAt1600 = tracker.tick(nowMs: 1_600)
        #expect(updatesAt1600.isEmpty)
        #expect(tracker.pendingTurnIds == [1, 2])

        // Once turn 1 completes and ages past grace, both finalize in strict FIFO order.
        #expect(tracker.markStreamCompleted(turnId: 1, nowMs: 1_600) == nil)
        let updatesAt3200 = tracker.tick(nowMs: 3_200)
        #expect(updatesAt3200.map(\.turnId) == [1, 2])
        #expect(updatesAt3200.map(\.audioEnded) == [true, true])
        #expect(!tracker.hasPendingTurns)
    }
}
