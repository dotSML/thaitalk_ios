import Foundation
import Testing
@testable import KhuuCore

private final class LiveMutationClock {
    var nowMs: Double = 0
}

private final class LiveSequencerRecorder {
    var audio: [(turnId: Int, chunk: String)] = []
    var complete: [(turnId: Int, empty: Bool?)] = []
}

@Suite("Mutation hardening — Live")
struct MutationHardeningLiveTests {
    @Test("LIVE-02 lifecycle commits the real input text, not placeholder")
    func live02LifecycleOriginalText() {
        let lifecycle = LiveSessionLifecycleReducer()
        _ = lifecycle.apply(.start(mode: "auto"))
        _ = lifecycle.apply(.inputTranscript(turnId: 1, text: "Hello"))
        _ = lifecycle.apply(.outputTranscript(turnId: 1, text: "สวัสดี"))
        let result = lifecycle.apply(
            .turnComplete(turnId: 1, sourceLang: .en, targetLang: .th, speaker: "en")
        )
        #expect(result.snapshot.committed.first?.originalText == "Hello")
        #expect(result.snapshot.committed.first?.translatedText == "สวัสดี")
    }

    @Test("LIVE-05 cleanLiveTranscript removes spaces before punctuation")
    func live05CleanTranscriptPunctuation() {
        #expect(LiveTranscriptLogic.cleanLiveTranscript("Hello , world !") == "Hello, world!")
    }

    @Test("LIVE-09 Estonian token confidence uses 1.35 temperature")
    func live09EstonianConfidenceTemperature() {
        let raw = 0.8
        let expected = 1.0 / (1.0 + exp(-log(raw / (1 - raw)) / 1.35))
        let actual = ConfidenceCalibration.calibrateTokenConfidence(rawProb: raw, lang: .et)
        #expect(abs(actual - expected) < 1e-9)
    }

    @Test("LIVE-10 Thai-tagged tokens are never stray third-language noise")
    func live10ThaiTaggedTokenNotStray() {
        let token = SonioxStreamToken(
            text: "bonjour",
            isFinal: false,
            language: "th",
            confidence: 0.5
        )
        #expect(!isStrayThirdLanguageNoiseToken(token, partnerLang: .en))
    }

    @Test("LIVE-11 updateTuning clamps small dropMinScore up to 0.05")
    func live11DropMinScoreLowerClamp() {
        let clock = LiveMutationClock()
        let tracker = SpokenOutputEchoTracker(
            options: SpokenOutputEchoTrackerOptions(
                now: { clock.nowMs },
                partnerLang: .en
            )
        )
        tracker.updateTuning(dropMinScore: 0.01)
        tracker.noteOutputText(turnId: 1, lane: .th, text: "hello")
        tracker.noteAudioEmitted(turnId: 1, lane: .th, durationMs: 1_000)
        // 1 matching trigram out of 40 => containment 0.025, below the 0.05 clamp.
        let lowOverlap = "hel" + String(repeating: "x", count: 39)
        #expect(!tracker.shouldDropAsEcho(lane: .all, text: lowOverlap, sinceMs: 0))
    }

    @Test("LIVE-12 confirmed tail scales when tailMs is above 1800 ms")
    func live12ConfirmedTailScalingThreshold() {
        let clock = LiveMutationClock()
        let tracker = SpokenOutputEchoTracker(
            options: SpokenOutputEchoTrackerOptions(
                now: { clock.nowMs },
                partnerLang: .en
            )
        )
        tracker.updateTuning(tailMs: 1_900)
        tracker.noteOutputText(turnId: 1, lane: .th, text: "hello")
        tracker.noteAudioEmitted(turnId: 1, lane: .th, durationMs: 1_000)
        tracker.noteClientPlaybackEnded(turnId: 1, hardwareTailMs: 200)
        // playbackEndAt=200, scaled tail=1636 -> echo risk at 1800; unscaled 1550 -> 1750.
        #expect(tracker.isEchoRisk(lane: .th, now: 1_800))
    }

    @Test("LIVE-13 playback-started clamps low hardware tail to 80 ms")
    func live13HardwareTailClamp() {
        let clock = LiveMutationClock()
        let tracker = SpokenOutputEchoTracker(
            options: SpokenOutputEchoTrackerOptions(
                now: { clock.nowMs },
                partnerLang: .en
            )
        )
        tracker.noteOutputText(turnId: 1, lane: .th, text: "hello")
        tracker.noteAudioEmitted(turnId: 1, lane: .th, durationMs: 100)
        tracker.noteClientPlaybackStarted(
            turnId: 1,
            remainingMs: 1_000,
            hardwareTailMs: 10,
            startsInMs: 0
        )
        // playbackEndAt=1000+80=1080 -> risk at 2850 with 1800 tail; 1010 would end at 2810.
        #expect(tracker.isEchoRisk(lane: .th, now: 2_850))
    }

    @Test("LIVE-15 sequencer caps queued chunks at 4000 per turn")
    func live15QueuedChunkCap() {
        let recorder = LiveSequencerRecorder()
        let sequencer = SpokenAudioTurnSequencer(
            callbacks: SpokenAudioTurnSequencerCallbacks(
                emitAudio: { turnId, chunk in
                    recorder.audio.append((turnId, chunk))
                },
                emitComplete: { turnId, empty in
                    recorder.complete.append((turnId, empty))
                }
            )
        )
        sequencer.pushAudio(turnId: 1, chunk: "start")
        for index in 0..<4_005 {
            sequencer.pushAudio(turnId: 2, chunk: "c\(index)")
        }
        sequencer.complete(turnId: 1, empty: false)
        let turnTwoAudio = recorder.audio.filter { $0.turnId == 2 }
        #expect(turnTwoAudio.count == 4_000)
    }

    @Test("LIVE-16 shouldUseLanguageLanes requires auto direction and auto mode")
    func live16LanguageLanesGate() {
        #expect(shouldUseLanguageLanes(direction: .auto, turnMode: "auto"))
        #expect(!shouldUseLanguageLanes(direction: .auto, turnMode: "manual"))
        #expect(!shouldUseLanguageLanes(direction: .enToTh, turnMode: "auto"))
    }

    @Test("LIVE-17 resolveOutputLane maps Thai to th and other targets to partner")
    func live17ResolveOutputLane() {
        #expect(resolveOutputLane(targetLang: .th) == .th)
        #expect(resolveOutputLane(targetLang: .en) == .partner)
        #expect(resolveOutputLane(targetLang: .et) == .partner)
    }

    @Test("LIVE-18 provisional text retains all 15 tokens")
    func live18ProvisionalTokenCap() {
        let assembler = SonioxLiveTurnAssembler(turnMode: "auto")
        let letters = Array("abcdefghijklmno").map(String.init)
        let tokens = letters.map {
            SonioxStreamToken(text: $0 + " ", isFinal: false, language: "en")
        }
        let result = assembler.pushMessage(SonioxStreamMessage(tokens: tokens))
        #expect(result.provisionalText == letters.joined(separator: " "))
    }

    @Test("LIVE-19 provisional text bounds by 120 chars, not 110")
    func live19ProvisionalCharCap() {
        let assembler = SonioxLiveTurnAssembler(turnMode: "auto")
        let letters = Array("abcdefghijkl")
        let parts = letters.map { String(repeating: String($0), count: 10) }
        let tokens = parts.map {
            SonioxStreamToken(text: $0 + " ", isFinal: false, language: "en")
        }
        let full = parts.joined(separator: " ")
        #expect(full.utf16.count > 120)
        let result = assembler.pushMessage(SonioxStreamMessage(tokens: tokens))
        #expect(result.provisionalText == String(full.suffix(120)))
    }

    @Test("LIVE-23 provisional token cap keeps newest tokens, not oldest")
    func live23ProvisionalKeepsSuffix() {
        let assembler = SonioxLiveTurnAssembler(turnMode: "auto")
        let letters = Array("abcdefghijklmnop").map(String.init)
        let tokens = letters.map {
            SonioxStreamToken(text: $0 + " ", isFinal: false, language: "en")
        }
        let result = assembler.pushMessage(SonioxStreamMessage(tokens: tokens))
        #expect(result.provisionalText == letters.dropFirst().joined(separator: " "))
    }

    @Test("LIVE-25 empty token frame does not retract while flush is pending")
    func live25EmptyTokensPendingFlush() {
        let assembler = SonioxLiveTurnAssembler(turnMode: "auto")
        _ = assembler.pushMessage(
            SonioxStreamMessage(
                tokens: [SonioxStreamToken(text: "hello ", isFinal: false, language: "en")]
            )
        )
        #expect(assembler.hasProvisionalText())
        assembler.markPendingFlush()
        let result = assembler.pushMessage(SonioxStreamMessage(tokens: []))
        #expect(assembler.hasProvisionalText())
        #expect(result.provisionalText == nil)
    }
}
