import Foundation
import Testing
@testable import KhuuCore

private func mutationSquareWavePCM16(samples: Int, period: Int, amplitude: Int16 = 10_000) -> Data {
    var data = Data(capacity: samples * 2)
    for index in 0..<samples {
        let value: Int16 = (index % period) < (period / 2) ? amplitude : -amplitude
        var little = value.littleEndian
        withUnsafeBytes(of: &little) { raw in
            data.append(contentsOf: raw)
        }
    }
    return data
}

private func mutationMixedSquarePCM16(
    samples: Int,
    periods: [Int],
    amplitudes: [Double]
) -> Data {
    var data = Data(capacity: samples * 2)
    for index in 0..<samples {
        var value = 0.0
        for (period, amplitude) in zip(periods, amplitudes) {
            value += (index % period) < (period / 2) ? amplitude : -amplitude
        }
        let clamped = Int16(max(-32767, min(32767, value.rounded())))
        var little = clamped.littleEndian
        withUnsafeBytes(of: &little) { raw in
            data.append(contentsOf: raw)
        }
    }
    return data
}

@Suite("Mutation hardening — Gathering")
struct MutationHardeningGatheringTests {
    @Test("GATH-01 getProfile normalizes its speaker-id lookup")
    func gath01GetProfileNormalizesID() {
        let registry = GatheringSpeakerRegistry()
        let created = registry.ensureSpeaker("Guest\nOne")
        #expect(created.speakerId == "Guest One")
        let found = registry.getProfile("Guest\nOne")
        #expect(found?.speakerId == "Guest One")
    }

    @Test("GATH-02 control-char sanitizer maps newlines to spaces")
    func gath02SanitizerNewlineToSpace() {
        let registry = GatheringSpeakerRegistry()
        #expect(registry.ensureSpeaker("Guest\nOne").speakerId == "Guest One")
    }

    @Test("GATH-03 SpeakerPcmRingBuffer clamps arbitrary sample rates to 16 kHz")
    func gath03RingSampleRateClamp() {
        let ring = SpeakerPcmRingBuffer(
            options: SpeakerPcmRingBufferOptions(maxDurationMs: 1_000, sampleRate: 44_100)
        )
        #expect(ring.sampleRate == 16_000)
        let eightK = SpeakerPcmRingBuffer(
            options: SpeakerPcmRingBufferOptions(maxDurationMs: 1_000, sampleRate: 8_000)
        )
        #expect(eightK.sampleRate == 8_000)
    }

    @Test("GATH-04 zero-even-byte PCM push is ignored")
    func gath04RingRejectsZeroEvenBytes() {
        let ring = SpeakerPcmRingBuffer(
            options: SpeakerPcmRingBufferOptions(maxDurationMs: 1_000, sampleRate: 16_000)
        )
        ring.pushPcm(Data([1, 0, 2, 0]))
        let audioBefore = ring.totalAudioMs
        ring.pushPcm(Data([3]))
        #expect(ring.chunkCount == 1)
        #expect(ring.totalAudioMs == audioBefore)
    }

    @Test("GATH-05 extractCleanRange excludes playback-active chunks")
    func gath05RingExtractExcludesPlaybackChunks() {
        let ring = SpeakerPcmRingBuffer(
            options: SpeakerPcmRingBufferOptions(maxDurationMs: 1_000, sampleRate: 16_000)
        )
        let clean = Data([0x01, 0x00, 0x02, 0x00])
        let active = Data([0x03, 0x00, 0x04, 0x00])
        ring.pushPcm(clean, playbackActive: false)
        ring.pushPcm(active, playbackActive: true)
        let extracted = ring.extractCleanRange(startMs: 0, endMs: 10)
        #expect(extracted.pcm == clean)
        #expect(abs(extracted.durationMs - 0.125) < 0.0001)
    }

    @Test("GATH-06 pitch estimator rejects sample rates below 4 kHz")
    func gath06PitchEstimatorMinimumSampleRate() {
        let pcm = mutationSquareWavePCM16(samples: 700, period: 20)
        #expect(SpeakerPitchEstimator.estimateSpeakerPitchHz(pcm16: pcm, sampleRate: 3_500) == nil)
        // Sanity check the fixture is valid at a supported rate (300 Hz).
        let valid = SpeakerPitchEstimator.estimateSpeakerPitchHz(pcm16: pcm, sampleRate: 6_000)
        #expect(valid != nil)
    }

    @Test("GATH-07 pitch 162 Hz is neutral, not male")
    func gath07GenderPitchBoundary() {
        #expect(inferGenderFromPitchHz(162) == .neutral)
        #expect(inferGenderFromPitchHz(161.9) == .male)
        #expect(inferGenderFromPitchHz(178) == .female)
    }

    @Test("GATH-09 enrollment accumulates across chunks at the same sample rate")
    func gath09EnrollmentSameRateAccumulates() {
        let registry = GatheringSpeakerRegistry(
            options: GatheringSpeakerRegistryOptions(cloneMinSpeechMs: 500)
        )
        let chunk = Data(count: 8_000) // 4000 samples @ 16 kHz = 250 ms
        let first = registry.recordSpeakerSpeech(
            speakerId: "spk_1",
            pcm: chunk,
            sampleRate: 16_000,
            nowMs: 0
        )
        #expect(!first.readyForClone)
        let second = registry.recordSpeakerSpeech(
            speakerId: "spk_1",
            pcm: chunk,
            sampleRate: 16_000,
            nowMs: 250
        )
        #expect(second.readyForClone)
        #expect(second.enrollmentPcmBytes == 16_000)
    }

    @Test("GATH-11 resolveEffectiveSpeakerId honors exact fallback window boundary")
    func gath11SpeakerFallbackBoundary() {
        let registry = GatheringSpeakerRegistry()
        #expect(GatheringVoices.speakerFallbackWindowMs == 2_500)
        #expect(registry.resolveEffectiveSpeakerId(rawSpeaker: "speaker_2", nowMs: 1_000) == "speaker_2")
        let atBoundary = 1_000 + GatheringVoices.speakerFallbackWindowMs
        #expect(registry.resolveEffectiveSpeakerId(rawSpeaker: nil, nowMs: atBoundary) == "speaker_2")
        #expect(registry.resolveEffectiveSpeakerId(rawSpeaker: nil, nowMs: atBoundary + 1) == "1")
    }

    @Test("GATH-11b untagged speaker speech does not refresh the fallback timer")
    func gath11bUntaggedSpeechDoesNotRefreshFallback() {
        let registry = GatheringSpeakerRegistry()
        #expect(registry.resolveEffectiveSpeakerId(rawSpeaker: "speaker_2", nowMs: 10_000) == "speaker_2")

        let untagged = registry.recordSpeakerSpeech(
            speakerId: "speaker_3",
            pcm: Data(count: 0),
            sampleRate: 16_000,
            nowMs: 12_000,
            hasExplicitSpeakerTag: false
        )
        #expect(untagged.profile.speakerId == "speaker_3")
        // Fallback pointer must still reference speaker_2 from t=10_000.
        #expect(registry.resolveEffectiveSpeakerId(rawSpeaker: nil, nowMs: 12_000) == "speaker_2")
        #expect(registry.resolveEffectiveSpeakerId(rawSpeaker: nil, nowMs: 12_501) == "1")

        // Explicitly tagged speech does refresh the fallback pointer.
        _ = registry.recordSpeakerSpeech(
            speakerId: "speaker_4",
            pcm: Data(count: 0),
            sampleRate: 16_000,
            nowMs: 20_000,
            hasExplicitSpeakerTag: true
        )
        #expect(registry.resolveEffectiveSpeakerId(rawSpeaker: nil, nowMs: 22_500) == "speaker_4")
        #expect(registry.resolveEffectiveSpeakerId(rawSpeaker: nil, nowMs: 22_501) == "1")
    }

    @Test("GATH-14 removeCorrection removes only the matching id")
    func gath14RemoveCorrection() {
        let memory = SpeakerMemory(
            vocabulary: [],
            corrections: [
                LearnedCorrection(id: "c1", heard: "one", meant: "1", lang: .en),
                LearnedCorrection(id: "c2", heard: "two", meant: "2", lang: .en),
            ]
        )
        let updated = SpeakerMemoryLogic.removeCorrection(memory, id: "c1")
        #expect(updated.corrections.map(\.id) == ["c2"])
    }

    @Test("GATH-15 ASR vocabulary extraction keeps up to 40 terms")
    func gath15AsrVocabularyCap() {
        let terms = (0..<35).map { "Term\($0)" }
        let memory = SpeakerMemory(vocabulary: terms, corrections: [])
        let extracted = SpeakerMemoryLogic.extractLearnedVocabForAsr(memory)
        #expect(extracted.count == 35)
        #expect(extracted.last == "Term34")
    }

    @Test("GATH-16 prompt block includes 12 vocabulary terms")
    func gath16PromptVocabularyTruncation() {
        let memory = SpeakerMemory(
            vocabulary: (0..<12).map { "Term\($0)" },
            corrections: []
        )
        let block = SpeakerMemoryLogic.buildSpeakerMemoryPromptBlock(memory)
        #expect(block.contains("Term11"))
    }

    @Test("GATH-17 prompt block includes 6 corrections")
    func gath17PromptCorrectionsTruncation() {
        let corrections = (0..<6).map { index in
            LearnedCorrection(
                id: "c\(index)",
                heard: "heard\(index)",
                meant: "meant\(index)",
                lang: .en
            )
        }
        let block = SpeakerMemoryLogic.buildSpeakerMemoryPromptBlock(
            SpeakerMemory(vocabulary: [], corrections: corrections)
        )
        #expect(block.contains("\"heard5\" → \"meant5\""))
    }

    @Test("GATH-20 addVocabularyTerm replaces matching term case-insensitively")
    func gath20AddVocabularyCaseInsensitiveDedupe() {
        let memory = SpeakerMemory(vocabulary: ["Khao Soi", "Laur"], corrections: [])
        let updated = SpeakerMemoryLogic.addVocabularyTerm(memory, "khao soi")
        #expect(updated.vocabulary == ["khao soi", "Laur"])
    }

    @Test("GATH-22 cleanShortTerm truncates at maxLen exactly")
    func gath22CleanShortTermMaxLen() {
        #expect(SpeakerMemoryLogic.cleanShortTerm("abcdef", maxLen: 5) == "abcde")
    }

    @Test("GATH-23 sanitizeSpeakerMemory keeps up to 40 vocabulary terms")
    func gath23SanitizeVocabularyCap() {
        let raw = RawSpeakerMemory(
            vocabulary: (0..<35).map { "Term\($0)" },
            corrections: nil
        )
        let memory = SpeakerMemoryLogic.sanitizeSpeakerMemory(raw)
        #expect(memory.vocabulary.count == 35)
        #expect(memory.vocabulary.last == "Term34")
    }

    @Test("GATH-24 recordCorrection auto-adds 28-char meant text to vocabulary")
    func gath24CorrectionAutoVocabBoundary() {
        let meant = String(repeating: "a", count: 28)
        let updated = SpeakerMemoryLogic.recordCorrection(
            SpeakerMemory(),
            heard: "wrong",
            meant: meant,
            lang: .en
        )
        #expect(updated.vocabulary == [meant])
    }

    @Test("GATH-25 long PCM scales estimator hop cap so base-hop aligned bursts are skipped")
    func gath25PitchEstimatorLongPcmHopScaling() {
        // 6 kHz frame is 180 samples, maxStart 30_000 => estFrames 334 > 240, so the
        // hop scales from base 90 to ceil(30_000 / 240) = 125.
        let totalSamples = 30_180
        let constant = mutationSquareWavePCM16(samples: totalSamples, period: 20)
        let constantPitch = SpeakerPitchEstimator.estimateSpeakerPitchHz(
            pcm16: constant,
            sampleRate: 6_000
        )
        #expect(constantPitch != nil)
        #expect(abs((constantPitch ?? 0) - 300.1) < 1e-9)

        // A 3-cycle 300 Hz burst at [75, 135) is sampled by the unscaled 90-sample hop
        // grid but falls between the scaled 125-sample grid starts (0, 125, 250...).
        var burstSamples = [Int16](repeating: 0, count: totalSamples)
        for index in 75..<135 {
            burstSamples[index] = ((index - 75) % 20) < 10 ? 10_000 : -10_000
        }
        var burstData = Data(capacity: burstSamples.count * 2)
        for sample in burstSamples {
            var little = sample.littleEndian
            withUnsafeBytes(of: &little) { raw in
                burstData.append(contentsOf: raw)
            }
        }
        #expect(
            SpeakerPitchEstimator.estimateSpeakerPitchHz(pcm16: burstData, sampleRate: 6_000) == nil
        )
    }

    @Test("GATH-26 YIN fallback threshold, boundary skip guards, and parabolic refinement are deterministic")
    func gath26YinFallbackSkipAndRefinementBranches() {
        // Global-minimum fallback (<0.25 but never <0.15) resolves mixed period 28/84.
        let mixed = mutationMixedSquarePCM16(
            samples: 1_200,
            periods: [28, 84],
            amplitudes: [10_000, 6_000]
        )
        let fallbackPitch = SpeakerPitchEstimator.estimateSpeakerPitchHz(pcm16: mixed, sampleRate: 6_000)
        #expect(fallbackPitch != nil)
        #expect(abs((fallbackPitch ?? 0) - 107.3) < 1e-9)

        // Best-tau exactly at maxLag skips parabolic refinement and yields 75.0 Hz.
        let maxLagPitch = SpeakerPitchEstimator.estimateSpeakerPitchHz(
            pcm16: mutationSquareWavePCM16(samples: 1_200, period: 80),
            sampleRate: 6_000
        )
        #expect(maxLagPitch != nil)
        #expect(abs((maxLagPitch ?? 0) - 75.0) < 1e-9)

        // Local-min skip guard at maxLag rejects decreasing boundary minima.
        let skippedMax = SpeakerPitchEstimator.estimateSpeakerPitchHz(
            pcm16: mutationSquareWavePCM16(samples: 1_200, period: 81),
            sampleRate: 6_000
        )
        #expect(skippedMax != nil)
        #expect(abs((skippedMax ?? 0) - 75.0) < 1e-9)
        #expect(
            SpeakerPitchEstimator.estimateSpeakerPitchHz(
                pcm16: mutationSquareWavePCM16(samples: 1_200, period: 82),
                sampleRate: 6_000
            ) == nil
        )
        // Period 83 reaches max-lag through the YIN fallback path and is then skipped.
        #expect(
            SpeakerPitchEstimator.estimateSpeakerPitchHz(
                pcm16: mutationSquareWavePCM16(samples: 1_200, period: 83),
                sampleRate: 6_000
            ) == nil
        )

        // Local-min skip guard at minLag: 16 kHz period 46 lands on the min-lag boundary.
        #expect(
            SpeakerPitchEstimator.estimateSpeakerPitchHz(
                pcm16: mutationSquareWavePCM16(samples: 1_440, period: 46),
                sampleRate: 16_000
            ) == nil
        )

        // Interior local minima refine parabolically before conversion to Hz.
        let highPitch = SpeakerPitchEstimator.estimateSpeakerPitchHz(
            pcm16: mutationSquareWavePCM16(samples: 700, period: 20),
            sampleRate: 6_000
        )
        #expect(highPitch != nil)
        #expect(abs((highPitch ?? 0) - 300.1) < 1e-9)
        let refinedPitch = SpeakerPitchEstimator.estimateSpeakerPitchHz(
            pcm16: mutationSquareWavePCM16(samples: 700, period: 18),
            sampleRate: 6_000
        )
        #expect(refinedPitch != nil)
        #expect(abs((refinedPitch ?? 0) - 332.9) < 1e-9)
    }

    @Test("GATH-27 exhausted voice pools scan for the least-used voice instead of blindly cycling")
    func gath27LeastUsedVoicePoolFallback() {
        let registry = GatheringSpeakerRegistry(
            options: GatheringSpeakerRegistryOptions(now: { 0 })
        )
        let initialProfiles = (1...6).map { registry.ensureSpeaker("spk_\($0)") }
        #expect(initialProfiles.map(\.geminiVoiceName) == GatheringVoices.geminiNeutral)
        #expect(initialProfiles.map(\.sonioxVoiceName) == GatheringVoices.sonioxNeutral)

        // Moving speaker 6 to female frees its neutral-pool voices (Orus/Reid).
        let moved = registry.applyUserUpdate(
            "spk_6",
            update: GatheringSpeakerUpdate(gender: .female)
        )
        #expect(GatheringVoices.geminiFemale.contains(moved.geminiVoiceName))
        #expect(GatheringVoices.sonioxFemale.contains(moved.sonioxVoiceName))

        // Ordinal 7 starts with pool[0] (count 1) then scans to the freed zero-count slots.
        let seventh = registry.ensureSpeaker("spk_7")
        #expect(seventh.geminiVoiceName == "Orus")
        #expect(seventh.sonioxVoiceName == "Reid")

        // Once all six neutral voices are used again, ties keep the ordinal-indexed slot.
        let eighth = registry.ensureSpeaker("spk_8")
        #expect(eighth.geminiVoiceName == "Puck")
        #expect(eighth.sonioxVoiceName == "Adrian")
    }
}
