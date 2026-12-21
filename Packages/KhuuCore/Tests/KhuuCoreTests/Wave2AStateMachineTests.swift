import Foundation
import Testing
@testable import KhuuCore

private final class Wave2AClock {
    var nowMs: Double

    init(_ nowMs: Double) {
        self.nowMs = nowMs
    }
}

@Suite("Wave 2A — modernized typed state machines")
struct Wave2AStateMachineTests {
    private func requireSendable<T: Sendable>(_ value: T) -> T {
        value
    }

    @Test("LiveSessionMode parses wire strings and typed bridge preserves invalid-start noop semantics")
    func liveSessionModeFacade() {
        #expect(requireSendable(LiveSessionMode.auto) == .auto)
        #expect(LiveSessionMode(rawValue: "idle") == .idle)
        #expect(LiveSessionMode(rawValue: "auto") == .auto)
        #expect(LiveSessionMode(rawValue: "manual") == .manual)
        #expect(LiveSessionMode(rawValue: "bogus") == nil)
        #expect(LiveSessionMode.auto.isStartable)
        #expect(LiveSessionMode.manual.isStartable)
        #expect(!LiveSessionMode.idle.isStartable)

        let reducer = LiveSessionLifecycleReducer()
        #expect(reducer.snapshot().typedMode == .idle)

        let idleStart = reducer.apply(.start(mode: "idle"))
        #expect(idleStart.effects == ["noop"])
        #expect(idleStart.snapshot.mode == "idle")
        #expect(idleStart.snapshot.typedMode == .idle)

        let invalidCase = reducer.apply(.start(mode: "AUTO", partnerLang: .et))
        #expect(invalidCase.effects == ["noop"])
        #expect(invalidCase.snapshot.mode == "idle")

        let manual = reducer.apply(mode: .manual, partnerLang: .et)
        #expect(manual.effects == ["session_started"])
        #expect(manual.snapshot.mode == "manual")
        #expect(manual.snapshot.typedMode == .manual)

        #expect(reducer.apply(.becameIdle).snapshot.typedMode == .idle)

        let auto = reducer.apply(.start(mode: "auto"))
        #expect(auto.effects == ["session_started"])
        #expect(auto.snapshot.mode == "auto")
        #expect(auto.snapshot.typedMode == .auto)
        #expect(reducer.apply(.stop).snapshot.typedMode == .idle)
    }

    @Test("SonioxTurnMode typed initializer matches legacy string parsing and mode gating")
    func sonioxTurnModeTypedInitializer() {
        #expect(requireSendable(SonioxTurnMode.auto) == .auto)
        #expect(SonioxTurnMode(rawValue: "auto") == .auto)
        #expect(SonioxTurnMode(rawValue: "manual") == .manual)
        #expect(SonioxTurnMode(rawValue: "bogus") == nil)

        let typedManual = SonioxLiveTurnAssembler(turnMode: .manual)
        #expect(typedManual.mode == .manual)
        let legacyInvalid = SonioxLiveTurnAssembler(turnMode: "bogus")
        #expect(legacyInvalid.mode == .manual)

        // Manual mode ignores <end> and never splits on speaker changes.
        let manualSplit = SonioxLiveTurnAssembler(
            turnMode: .manual,
            partnerLang: .en,
            splitOnSpeakerChange: true
        )
        manualSplit.setSplitOnSpeakerChange(true)
        let manualResult = manualSplit.pushMessage(
            SonioxStreamMessage(tokens: [
                SonioxStreamToken(text: "Hi", isFinal: true, language: "en", speaker: "1"),
                SonioxStreamToken(text: " there", isFinal: true, language: "en", speaker: "2"),
                SonioxStreamToken(text: "<end>", isFinal: true),
            ])
        )
        #expect(manualResult.completedTurn == nil)
        #expect(manualResult.inputDelta == "Hi there")

        // Typed auto mode honors endpoint completion and split toggling.
        let auto = SonioxLiveTurnAssembler(
            turnMode: .auto,
            partnerLang: .en,
            splitOnSpeakerChange: true
        )
        #expect(auto.mode == .auto)
        let split = auto.pushMessage(
            SonioxStreamMessage(tokens: [
                SonioxStreamToken(text: "Hi", isFinal: true, language: "en", speaker: "1"),
                SonioxStreamToken(text: " there", isFinal: true, language: "en", speaker: "2"),
            ])
        )
        #expect(split.completedTurn?.reason == "speaker_change")
        #expect(split.postCompleteInputDelta == " there")

        auto.setSplitOnSpeakerChange(false)
        let endpoint = auto.pushMessage(
            SonioxStreamMessage(tokens: [
                SonioxStreamToken(text: " friend", isFinal: true, language: "en", speaker: "2"),
                SonioxStreamToken(text: "<end>", isFinal: true),
            ])
        )
        #expect(endpoint.completedTurn?.text == "there friend")
        #expect(endpoint.completedTurn?.reason == "endpoint")
    }

    @Test("Echo shield enum phases preserve disarm, reset, config, and forced-hold transitions")
    func echoShieldPhaseTransitions() {
        func input(
            nowMs: Double,
            playbackEndedAtMs: Double = 1_000,
            forcedHoldUntilMs: Double = 0,
            turnMode: String = "auto"
        ) -> EchoShieldInput {
            EchoShieldInput(
                nowMs: nowMs,
                turnMode: turnMode,
                voiceOutputMuted: false,
                modelResponding: false,
                modelRespondingAtMs: 0,
                activeLiveSourcesCount: 0,
                isExternalPlaybackActive: false,
                playbackEndedAtMs: playbackEndedAtMs,
                forcedHoldUntilMs: forcedHoldUntilMs,
                frameRms: 0.5,
                noiseFloor: 0.005
            )
        }

        let shield = AdaptiveEchoShield()
        #expect(shield.evaluate(input(nowMs: 1_200)).reason == .decayTail)
        shield.disarmPostPlaybackGate(playbackEndedAtMs: 1_000)
        #expect(
            shield.evaluate(input(nowMs: 1_200))
                == EchoShieldDecision(shielded: false, reason: .open, justReopened: false)
        )

        // Reset clears the disarmed marker, allowing the same playback timestamp to shield again.
        shield.reset()
        #expect(shield.evaluate(input(nowMs: 1_200)).reason == .decayTail)

        // Updating decay config while shielded preserves the shield phase; disarm resets only state.
        let configured = AdaptiveEchoShield()
        #expect(configured.evaluate(input(nowMs: 1_200)).reason == .decayTail)
        configured.updateConfig(AdaptiveEchoShieldConfig(decayMinMs: 500, decayMaxMs: 600))
        #expect(configured.evaluate(input(nowMs: 1_599)).reason == .decayTail)
        #expect(configured.evaluate(input(nowMs: 1_600)).reason == .open)
        configured.reset()
        #expect(configured.evaluate(input(nowMs: 1_499)).reason == .decayTail)
        #expect(configured.evaluate(input(nowMs: 1_500)).reason == .decayTail)
        #expect(configured.evaluate(input(nowMs: 1_600)).reason == .open)

        // Forced hold maps to the shared decay-tail reason and reopens exactly at expiry.
        let held = AdaptiveEchoShield()
        #expect(
            held.evaluate(
                input(nowMs: 1_999, playbackEndedAtMs: 0, forcedHoldUntilMs: 2_000)
            )
                == EchoShieldDecision(shielded: true, reason: .decayTail, justReopened: false)
        )
        #expect(
            held.evaluate(
                input(nowMs: 2_000, playbackEndedAtMs: 0, forcedHoldUntilMs: 2_000)
            )
                == EchoShieldDecision(shielded: false, reason: .open, justReopened: true)
        )
        // Manual mode collapses any shielded phase without reporting a reopen.
        let manual = AdaptiveEchoShield()
        #expect(manual.evaluate(input(nowMs: 1_000, playbackEndedAtMs: 0)).reason == .open)
        _ = manual.evaluate(
            EchoShieldInput(
                nowMs: 1_020,
                turnMode: "auto",
                voiceOutputMuted: false,
                modelResponding: true,
                modelRespondingAtMs: 1_020,
                activeLiveSourcesCount: 0,
                isExternalPlaybackActive: false,
                playbackEndedAtMs: 0,
                forcedHoldUntilMs: 0,
                frameRms: 0.001,
                noiseFloor: 0.005
            )
        )
        #expect(
            manual.evaluate(
                EchoShieldInput(
                    nowMs: 1_040,
                    turnMode: "manual",
                    voiceOutputMuted: false,
                    modelResponding: false,
                    modelRespondingAtMs: 0,
                    activeLiveSourcesCount: 0,
                    isExternalPlaybackActive: false,
                    playbackEndedAtMs: 0,
                    forcedHoldUntilMs: 0,
                    frameRms: 0.001,
                    noiseFloor: 0.005
                )
            )
                == EchoShieldDecision(shielded: false, reason: .open, justReopened: false)
        )
    }

    @Test("Speech gate phases preserve open, hangover, closed-after-speech, and shield state")
    func speechGatePhaseTransitions() {
        let gate = LiveSpeechGate(
            initialConfig: LiveSpeechGateConfig(hangoverMs: 40, preRollMs: 0, minOnsetMs: 20)
        )
        let silence = Data([0, 0]).base64EncodedString()
        let speech = Data([1, 2]).base64EncodedString()

        func frame(
            nowMs: Double,
            processorSpeech: Bool = false,
            rms: Double = 0,
            applyBoundaryFade: Bool = false
        ) -> SpeechGateFrameInput {
            SpeechGateFrameInput(
                pcmBase64: speech,
                silenceBase64: silence,
                samplesLength: 320,
                frameRms: rms,
                noiseFloor: 0.001,
                isProcessorSpeech: processorSpeech,
                nowMs: nowMs,
                frameDurationMs: 20,
                coalescePreRoll: false,
                applyBoundaryFade: applyBoundaryFade
            )
        }

        #expect(!gate.isGateOpen)
        #expect(!gate.hasSentSpeechSinceTurnReset)

        let opened = gate.evaluateFrame(frame(nowMs: 0, processorSpeech: true, rms: 0.08))
        #expect(opened.gateOpen)
        #expect(opened.hasSpeechInTurn)
        #expect(gate.isGateOpen)
        #expect(gate.hasSentSpeechSinceTurnReset)

        // Turn completion during an open gate preserves speech for the ongoing turn.
        gate.onTurnCompleted()
        #expect(gate.hasSentSpeechSinceTurnReset)

        let hangoverOpen = gate.evaluateFrame(frame(nowMs: 20, rms: 0.0004))
        #expect(hangoverOpen.gateOpen)
        #expect(hangoverOpen.hasSpeechInTurn)

        let closed = gate.evaluateFrame(frame(nowMs: 40, rms: 0.0004))
        #expect(!closed.gateOpen)
        #expect(closed.hasSpeechInTurn)
        #expect(!gate.isGateOpen)
        #expect(gate.hasSentSpeechSinceTurnReset)

        // Shielding closes the gate but keeps turn speech history until turn completion.
        gate.onShielded()
        #expect(!gate.isGateOpen)
        #expect(gate.hasSentSpeechSinceTurnReset)
        gate.onTurnCompleted()
        #expect(!gate.hasSentSpeechSinceTurnReset)

        // Shielding during an open gate preserves the speech flag as well.
        let active = LiveSpeechGate(
            initialConfig: LiveSpeechGateConfig(hangoverMs: 40, preRollMs: 0, minOnsetMs: 20)
        )
        _ = active.evaluateFrame(frame(nowMs: 0, processorSpeech: true, rms: 0.08))
        #expect(active.isGateOpen)
        active.onShielded()
        #expect(!active.isGateOpen)
        #expect(active.hasSentSpeechSinceTurnReset)
    }

    @Test("LiveTurnSnapshot output enum state preserves direct property mutation semantics")
    func liveTurnSnapshotOutputState() {
        var snapshot = LiveTurnSnapshot(turnId: 1, output: "Hello", updatedAtMs: 10)
        #expect(snapshot.committedText == "Hello")
        #expect(snapshot.volatileTailText == "")
        #expect(snapshot.output == "Hello")

        snapshot.volatileTailText = " world"
        #expect(snapshot.committedText == "Hello")
        #expect(snapshot.volatileTailText == " world")
        #expect(snapshot.output == "Hello world")

        snapshot.committedText = "Hi"
        #expect(snapshot.committedText == "Hi")
        #expect(snapshot.volatileTailText == " world")
        #expect(snapshot.output == "Hi world")

        snapshot.output = "Cleared tail"
        #expect(snapshot.committedText == "Cleared tail")
        #expect(snapshot.volatileTailText == "")
        #expect(snapshot.output == "Cleared tail")

        var empty = LiveTurnSnapshot(turnId: 2, output: "", updatedAtMs: 20)
        empty.volatileTailText = ""
        #expect(empty == LiveTurnSnapshot(turnId: 2, output: "", updatedAtMs: 20))

        var tailOnly = LiveTurnSnapshot(turnId: 3, output: "x", updatedAtMs: 30)
        tailOnly.committedText = ""
        #expect(tailOnly.committedText == "")
        #expect(tailOnly.volatileTailText == "")
        #expect(tailOnly.output == "")

        let buffer = LiveTurnBuffer()
        _ = buffer.appendOutput(text: "Final", turnId: 4, nowMs: 40, isFinal: true)
        _ = buffer.appendOutput(text: " tail", turnId: 4, nowMs: 50, isFinal: false)
        let buffered = buffer.getTurn(4)
        #expect(buffered?.committedText == "Final")
        #expect(buffered?.volatileTailText == " tail")
        #expect(buffered?.output == "Final tail")
    }

    @Test("Gathering voice lifecycle enum enforces clone caps and cleanup across all transitions")
    func gatheringVoiceLifecycleTransitions() {
        let registry = GatheringSpeakerRegistry(
            options: GatheringSpeakerRegistryOptions(
                maxClonedSpeakers: 1,
                cloneMinSpeechMs: 500,
                now: { 0 }
            )
        )
        let chunk = Data(count: 16_000) // 500ms at 16 kHz.
        let initial = registry.ensureSpeaker("spk")
        #expect(initial.voiceStatus == .preset)
        #expect(initial.clonedVoiceId == nil)

        let ready = registry.recordSpeakerSpeech(
            speakerId: "spk",
            pcm: chunk,
            sampleRate: 16_000,
            nowMs: 0
        )
        #expect(ready.readyForClone)
        #expect(ready.enrollmentPcmBytes == 16_000)

        #expect(registry.markCloning("spk"))
        #expect(registry.getProfile("spk")?.voiceStatus == .cloning)
        #expect(!registry.markCloning("spk"))
        #expect(!registry.markCloned("spk", clonedVoiceId: "   "))
        #expect(registry.markCloned("spk", clonedVoiceId: "  voice_a  "))
        let cloned = registry.getProfile("spk")
        #expect(cloned?.voiceStatus == .cloned)
        #expect(cloned?.clonedVoiceId == "voice_a")

        #expect(registry.markCloneFailed("spk"))
        let failed = registry.getProfile("spk")
        #expect(failed?.voiceStatus == .failed)
        #expect(failed?.clonedVoiceId == nil)

        // Failed speakers do not enroll or ready for clone, but can retry cloning within the cap.
        let failedRecord = registry.recordSpeakerSpeech(
            speakerId: "spk",
            pcm: chunk,
            sampleRate: 16_000,
            nowMs: 1
        )
        #expect(!failedRecord.readyForClone)
        #expect(failedRecord.enrollmentPcmBytes == 0)
        #expect(registry.markCloning("spk"))
        #expect(registry.getProfile("spk")?.voiceStatus == .cloning)
        #expect(registry.markCloneFailed("spk"))

        // Active clone count includes cloning and cloned speakers, excluding self on markCloned.
        let capped = GatheringSpeakerRegistry(
            options: GatheringSpeakerRegistryOptions(
                maxClonedSpeakers: 1,
                cloneMinSpeechMs: 500,
                now: { 0 }
            )
        )
        _ = capped.ensureSpeaker("a")
        _ = capped.ensureSpeaker("b")
        #expect(capped.markCloning("a"))
        #expect(!capped.markCloning("b"))
        #expect(capped.markCloned("b", clonedVoiceId: "voice_b") == false)
        #expect(capped.markCloneFailed("a"))
        #expect(capped.markCloning("b"))
        #expect(capped.markCloned("b", clonedVoiceId: "voice_b"))
        #expect(capped.markCloneFailed("b"))
        #expect(capped.markCloning("a"))
    }

    @Test("KhuuStateLock serializes concurrent mutations and rethrows body errors")
    func stateLockThreadSafety() async {
        let lock = requireSendable(KhuuStateLock(initialState: 0))
        await withTaskGroup(of: Void.self) { group in
            for _ in 0..<8 {
                group.addTask {
                    for _ in 0..<250 {
                        lock.withLock { $0 += 1 }
                    }
                }
            }
        }
        #expect(lock.withLock { $0 } == 2_000)

        struct ProbeError: Error {}
        do {
            try lock.withLock { _ in throw ProbeError() }
            Issue.record("Expected withLock to rethrow")
        } catch is ProbeError {
            // Expected.
        } catch {
            Issue.record("Unexpected error: \(error)")
        }
        #expect(lock.withLock { $0 } == 2_000)

        let alias = lock
        alias.withLock { $0 += 1 }
        #expect(lock.withLock { $0 } == 2_001)
    }

    @Test("KhuuStateLock preserves unconstrained generic state compatibility")
    func stateLockUnconstrainedGenericState() {
        final class NonSendableState {
            var value = 0
        }
        let lock = KhuuStateLock(initialState: NonSendableState())
        lock.withLock { $0.value += 1 }
        #expect(lock.withLock { $0.value } == 1)
    }

    @Test("KhuuTiming Duration bridge converts to milliseconds without rounding drift")
    func timingDurationBridge() {
        #expect(abs(KhuuTiming.milliseconds(from: .seconds(2)) - 2_000) < 1e-9)
        #expect(abs(KhuuTiming.milliseconds(from: .milliseconds(1_500)) - 1_500) < 1e-9)
        #expect(abs(KhuuTiming.milliseconds(from: .microseconds(250)) - 0.25) < 1e-12)
    }

    @Test("Echo tracker cancelled playback state reactivates on fresh audio emission")
    func echoTrackerCancelledStateReactivation() {
        let clock = Wave2AClock(10_000)
        let tracker = SpokenOutputEchoTracker(
            options: SpokenOutputEchoTrackerOptions(
                now: { clock.nowMs },
                partnerLang: .en,
                tailMs: 1_800
            )
        )
        tracker.noteOutputText(turnId: 1, lane: .th, text: "hello")
        tracker.noteAudioEmitted(turnId: 1, lane: .th, durationMs: 500)
        clock.nowMs = 10_500
        tracker.notePlaybackCancelled()
        #expect(tracker.isEchoRisk(lane: .th, now: 10_850))
        #expect(!tracker.isEchoRisk(lane: .th, now: 10_851))

        // A fresh emission transitions cancelled -> active with the regular tail again.
        tracker.noteAudioEmitted(turnId: 1, lane: .th, durationMs: 200)
        #expect(tracker.isEchoRisk(lane: .th, now: 12_750))
        #expect(!tracker.isEchoRisk(lane: .th, now: 12_751))
    }
}
