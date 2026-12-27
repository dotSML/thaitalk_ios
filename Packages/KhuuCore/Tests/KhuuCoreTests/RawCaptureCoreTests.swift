import Foundation
import Testing
@testable import KhuuCore

@Suite("Zero-copy raw PCM16 capture core parity")
struct RawCaptureCoreTests {
    private func makeToneSamples(amplitude: Float = 0.25, count: Int = 320, phase: Float = 0) -> [Float] {
        (0..<count).map { i in
            amplitude * sinf(Float(i) * 0.15 + phase)
        }
    }

    private func makeToneData(amplitude: Float = 0.25, count: Int = 320, phase: Float = 0) -> Data {
        PCMCodec.encodeFloat32ToInt16DataWithMetrics(
            makeToneSamples(amplitude: amplitude, count: count, phase: phase)
        ).pcm16
    }

    @Test("Raw Float32 -> PCM16 encode matches Base64 metrics byte-for-byte")
    func rawEncodeParity() {
        let samples: [Float] = [0, 0.1, -0.25, 0.999, -1.0, .nan, .infinity, 0.5, -0.75]
        let raw = PCMCodec.encodeFloat32ToInt16DataWithMetrics(samples)
        let legacy = PCMCodec.encodeFloat32ToInt16Base64WithMetrics(samples)

        #expect(raw.pcm16 == legacy.pcm16Data)
        #expect(raw.pcm16.base64EncodedString() == legacy.base64)
        #expect(raw.peak == legacy.peak)
        #expect(raw.clippedSamples == legacy.clippedSamples)
        #expect(raw.rms == legacy.rms)
        #expect(raw.pcm16.count == samples.count * 2)
        #expect(raw.tuple.pcm16 == raw.pcm16)
        #expect(raw.tuple.rms == Double(raw.rms))
        #expect(raw.tuple.peak == Double(raw.peak))

        let empty = PCMCodec.encodeFloat32ToInt16DataWithMetrics([])
        #expect(empty.pcm16.isEmpty)
        #expect(empty.rms == 0)
        #expect(empty.peak == 0)
        #expect(empty.clippedSamples == 0)
    }

    @Test("Raw silence and fade helpers match legacy Base64 helpers")
    func silenceAndFadeParity() {
        for count in [0, 1, 160, 320, 1024] {
            let rawSilence = PCMCodec.silencePCM16Data(frameCount: count)
            let legacySilence = PCMCodec.silenceBase64(sampleCount: count)
            #expect(rawSilence.base64EncodedString() == legacySilence)
            #expect(rawSilence.count == max(1, count) * 2)
            #expect(rawSilence.allSatisfy { $0 == 0 })
        }

        let tone = makeToneData(amplitude: 0.4, count: 320)
        for sampleRate in [8_000.0, 16_000.0] {
            let rawFaded = PCMCodec.applyFadeOutPCM16(tone, fadeMs: 15, sampleRate: sampleRate)
            let legacyFaded = PCMCodec.applyFadeOutBase64(
                tone.base64EncodedString(),
                fadeMs: 15,
                sampleRate: sampleRate
            )
            #expect(rawFaded.base64EncodedString() == legacyFaded)
            #expect(rawFaded.count == tone.count)
        }

        // Empty/odd inputs: fade preserves byte alignment rules.
        let empty = Data()
        #expect(PCMCodec.applyFadeOutPCM16(empty) == empty)
        let odd = tone + Data([0x7F])
        let fadedOdd = PCMCodec.applyFadeOutPCM16(odd, fadeMs: 15, sampleRate: 16_000)
        #expect(fadedOdd.count == tone.count)
        // Invalid base64 legacy input still passes through unchanged.
        #expect(PCMCodec.applyFadeOutBase64("!!!!") == "!!!!")
        #expect(PCMCodec.applyFadeOutBase64("") == "")
    }

    @Test("Raw PCM16 coalescing matches legacy Base64 coalescing and split rules")
    func coalesceParity() {
        let small = [Data(repeating: 0x2A, count: 640), Data(repeating: 0x11, count: 640)]
        let smallRaw = PCMCodec.coalescePCM16Chunks(small, maxChunkBytes: 6_400)
        #expect(smallRaw.count == 1)
        #expect(smallRaw[0].count == 1_280)
        let smallLegacy = LiveSpeechGate.coalescePcm16Base64Chunks(
            small.map { $0.base64EncodedString() },
            maxSingleFrameBytes: 6_400
        )
        #expect(smallLegacy == smallRaw.map { $0.base64EncodedString() })

        // 32 x 640 = 20,480 bytes -> two balanced sample-aligned frames.
        let large = Array(repeating: Data(repeating: 0x2A, count: 640), count: 32)
        let largeRaw = PCMCodec.coalescePCM16Chunks(large, maxChunkBytes: 6_400)
        let largeLegacy = LiveSpeechGate.coalescePcm16Base64Chunks(
            large.map { $0.base64EncodedString() },
            maxSingleFrameBytes: 6_400
        )
        #expect(largeRaw.count == 2)
        #expect(largeRaw.map(\.count) == [10_240, 10_240])
        #expect(largeRaw.map { $0.base64EncodedString() } == largeLegacy)
        #expect(largeRaw.reduce(0) { $0 + $1.count } == 20_480)

        // Single chunk and odd-byte trimming mirror the legacy helper.
        let single = Data([1, 2, 3, 4])
        #expect(PCMCodec.coalescePCM16Chunks([single]) == [single])
        let oddRaw = PCMCodec.coalescePCM16Chunks([Data([1, 2, 3]), Data([4, 5])])
        #expect(oddRaw == [Data([1, 2, 4, 5])])
        let oddLegacy = LiveSpeechGate.coalescePcm16Base64Chunks(
            [Data([1, 2, 3]).base64EncodedString(), Data([4, 5]).base64EncodedString()]
        )
        #expect(oddLegacy == oddRaw.map { $0.base64EncodedString() })
        // Invalid legacy Base64 still passes through untouched.
        #expect(LiveSpeechGate.coalescePcm16Base64Chunks(["!!!!", "AQ=="]) == ["!!!!", "AQ=="])
    }

    @Test("Raw gate evaluation matches Base64 wrapper across pre-roll, onset, hangover, and fade")
    func speechGateRawParity() {
        let config = LiveSpeechGateConfig(hangoverMs: 40, preRollMs: 200, minOnsetMs: 20)
        let legacyGate = LiveSpeechGate(initialConfig: config)
        let rawGate = LiveSpeechGate(initialConfig: config)
        let toneData = makeToneData(amplitude: 0.3)
        let resumeData = makeToneData(amplitude: 0.4, phase: 1.0)
        let silenceData = PCMCodec.silencePCM16Data(frameCount: 320)
        let toneBase64 = toneData.base64EncodedString()
        let resumeBase64 = resumeData.base64EncodedString()
        let silenceBase64 = silenceData.base64EncodedString()

        func legacyResult(
            pcm: String,
            silence: String = silenceBase64,
            rms: Double,
            processorSpeech: Bool = false,
            nowMs: Double,
            coalescePreRoll: Bool = true,
            applyBoundaryFade: Bool = true
        ) -> SpeechGateFrameResult {
            legacyGate.evaluateFrame(
                SpeechGateFrameInput(
                    pcmBase64: pcm,
                    silenceBase64: silence,
                    samplesLength: 320,
                    frameRms: rms,
                    noiseFloor: 0.002,
                    isProcessorSpeech: processorSpeech,
                    nowMs: nowMs,
                    frameDurationMs: 20,
                    coalescePreRoll: coalescePreRoll,
                    applyBoundaryFade: applyBoundaryFade,
                    config: config
                )
            )
        }

        func rawResult(
            pcm: Data,
            silence: Data = silenceData,
            rms: Double,
            processorSpeech: Bool = false,
            nowMs: Double,
            coalescePreRoll: Bool = true,
            applyBoundaryFade: Bool = true
        ) -> SpeechGateFrameResult {
            rawGate.evaluateRawFrame(
                SpeechGateRawFrameInput(
                    pcm16: pcm,
                    silencePCM16: silence,
                    samplesLength: 320,
                    frameRms: rms,
                    noiseFloor: 0.002,
                    isProcessorSpeech: processorSpeech,
                    nowMs: nowMs,
                    frameDurationMs: 20,
                    coalescePreRoll: coalescePreRoll,
                    applyBoundaryFade: applyBoundaryFade,
                    config: config
                )
            )
        }

        func expectParity(
            _ legacy: SpeechGateFrameResult,
            _ raw: SpeechGateFrameResult,
            label: String
        ) {
            #expect(raw.framesToSend.isEmpty, "Raw path must not allocate Base64 strings: \(label)")
            #expect(legacy.framesPCM16.isEmpty, "Legacy wrapper keeps framesPCM16 empty: \(label)")
            #expect(raw.gateOpen == legacy.gateOpen, "gateOpen mismatch: \(label)")
            #expect(raw.hasSpeechInTurn == legacy.hasSpeechInTurn, "hasSpeechInTurn mismatch: \(label)")
            #expect(
                raw.framesPCM16.map { $0.base64EncodedString() } == legacy.framesToSend,
                "frame payload mismatch: \(label)"
            )
        }

        // 5 idle frames populate the 200 ms pre-roll window; each closed frame emits raw silence.
        for idx in 0..<5 {
            let legacy = legacyResult(pcm: toneBase64, rms: 0.0004, nowMs: Double(idx * 20))
            let raw = rawResult(pcm: toneData, rms: 0.0004, nowMs: Double(idx * 20))
            expectParity(legacy, raw, label: "idle-\(idx)")
            #expect(raw.framesPCM16 == [silenceData])
        }

        // Onset opens and coalesces pre-roll + current frame into one aligned raw frame.
        let onsetLegacy = legacyResult(pcm: toneBase64, rms: 0.08, processorSpeech: true, nowMs: 100)
        let onsetRaw = rawResult(pcm: toneData, rms: 0.08, processorSpeech: true, nowMs: 100)
        expectParity(onsetLegacy, onsetRaw, label: "onset")
        #expect(onsetRaw.gateOpen)
        #expect(onsetRaw.framesPCM16.count == 1)
        #expect(onsetRaw.framesPCM16[0].count == 6 * 640)
        #expect(onsetRaw.framesPCM16[0].count <= LiveSpeechGate.coalesceSingleMaxBytes)
        #expect(onsetRaw.framesPCM16[0].count % 2 == 0)

        // Hangover frame stays open, then boundary fade matches byte-for-byte.
        let hangLegacy = legacyResult(pcm: toneBase64, rms: 0.0002, nowMs: 120)
        let hangRaw = rawResult(pcm: toneData, rms: 0.0002, nowMs: 120)
        expectParity(hangLegacy, hangRaw, label: "hangover-1")

        let closeLegacy = legacyResult(pcm: toneBase64, rms: 0.0002, nowMs: 140)
        let closeRaw = rawResult(pcm: toneData, rms: 0.0002, nowMs: 140)
        expectParity(closeLegacy, closeRaw, label: "boundary-fade")
        #expect(!closeRaw.gateOpen)
        #expect(closeRaw.framesPCM16.count == 1)
        #expect(closeRaw.framesPCM16[0] != toneData)
        #expect(closeRaw.framesPCM16[0] != silenceData)

        // Quick resume uses the resumed frame only (no duplicate boundary re-emission).
        let resumeLegacy = legacyResult(
            pcm: resumeBase64,
            rms: 0.08,
            processorSpeech: true,
            nowMs: 160,
            coalescePreRoll: false
        )
        let resumeRaw = rawResult(
            pcm: resumeData,
            rms: 0.08,
            processorSpeech: true,
            nowMs: 160,
            coalescePreRoll: false
        )
        expectParity(resumeLegacy, resumeRaw, label: "resume")
        #expect(resumeRaw.framesPCM16 == [resumeData])

        // Shielded reset parity.
        legacyGate.onShielded()
        rawGate.onShielded()
        #expect(rawGate.isGateOpen == legacyGate.isGateOpen)
        #expect(rawGate.hasSentSpeechSinceTurnReset == legacyGate.hasSentSpeechSinceTurnReset)
    }

    @Test("ManualHandshakeBuffer raw PCM16 accepts, coalesces, drains, and caps without Base64")
    func handshakeBufferRawPath() {
        let buffer = ManualHandshakeBuffer()
        buffer.reset(mode: "manual")
        let chunk = Data(repeating: 0x22, count: 640)
        #expect(buffer.acceptCapturedPCM16Frames(Array(repeating: chunk, count: 12)).isEmpty)
        let health = buffer.health()
        #expect(health.bufferedFrames == 12)
        #expect(health.bufferedBytes == 12 * 640)
        #expect(!health.isReady)

        var controlDelivered = 0
        var sentRaw: [Data] = []
        buffer.markReadyAndDrainPCM16(
            deliverControl: { controlDelivered += 1 },
            sendAudio: { sentRaw = $0 }
        )
        #expect(controlDelivered == 1)
        // 12 x 640 = 7,680 bytes exceeds the 6,400-byte chunk cap -> two aligned frames.
        #expect(sentRaw.count == 2)
        #expect(sentRaw.map(\.count) == [6_400, 1_280])
        #expect(sentRaw.reduce(0) { $0 + $1.count } == 12 * 640)
        #expect(sentRaw.allSatisfy { $0.count <= 6_400 && $0.count % 2 == 0 })
        let ready = buffer.health()
        #expect(ready.isReady)
        #expect(ready.bufferedFrames == 0)
        #expect(ready.bufferedBytes == 0)
        #expect(ready.coalescedChunksSent == 2)
        // Pass-through after ready without Base64 conversion.
        let live = Data([1, 2, 3, 4])
        #expect(buffer.acceptCapturedPCM16Frames([live]) == [live])

        // Newest-frame eviction cap mirrors legacy Base64 path (200 frames in auto mode).
        buffer.reset(mode: "auto")
        let distinct: [Data] = (0..<205).map { idx in
            Data([UInt8(idx), 0])
        }
        #expect(buffer.acceptCapturedPCM16Frames(distinct).isEmpty)
        let capped = buffer.health()
        #expect(capped.bufferedFrames == 200)
        #expect(capped.bufferedBytes == 400)
        #expect(capped.droppedFrames == 5)
        #expect(capped.droppedBytes == 10)
        var drained: [Data] = []
        buffer.markReadyAndDrainPCM16(deliverControl: {}, sendAudio: { drained = $0 })
        let combined = drained.reduce(Data(), +)
        #expect(combined.count == 400)
        #expect(Array(combined.prefix(2)) == [5, 0])
        #expect(Array(combined.suffix(2)) == [204, 0])

        // Odd-byte raw frame trimming is counted in droppedBytes.
        buffer.reset(mode: "manual")
        _ = buffer.acceptCapturedPCM16Frames([Data([1, 2, 3])])
        var trimmed: [Data] = []
        buffer.markReadyAndDrainPCM16(deliverControl: {}, sendAudio: { trimmed = $0 })
        #expect(trimmed == [Data([1, 2])])
        #expect(buffer.health().droppedBytes == 1)
    }

    @Test("ManualHandshakeBuffer dual-payload drain preserves FIFO order across Base64 and raw frames")
    func handshakeBufferMixedDrain() {
        let buffer = ManualHandshakeBuffer()
        buffer.reset(mode: "manual")
        let legacyFrame = Data([1, 2, 3, 4])
        let rawFrame = Data([5, 6, 7, 8])
        _ = buffer.acceptCapturedFrames([legacyFrame.base64EncodedString()])
        _ = buffer.acceptCapturedPCM16Frames([rawFrame])

        var deliveredBase64: [String] = []
        var deliveredRaw: [Data] = []
        buffer.markReadyAndDrainPayloads(
            deliverControl: {},
            sendAudioBase64: { deliveredBase64.append(contentsOf: $0) },
            sendAudioPCM16: { deliveredRaw.append(contentsOf: $0) }
        )
        #expect(deliveredBase64 == [legacyFrame.base64EncodedString()])
        #expect(deliveredRaw == [rawFrame])
        #expect(buffer.isReady())

        // Legacy Base64 drain can still decode raw-buffered frames when callers use the old API.
        let legacyOnly = ManualHandshakeBuffer()
        legacyOnly.reset(mode: "manual")
        _ = legacyOnly.acceptCapturedPCM16Frames([rawFrame])
        var base64Out: [String] = []
        legacyOnly.markReadyAndDrain(deliverControl: {}, sendAudio: { base64Out = $0 })
        #expect(base64Out == [rawFrame.base64EncodedString()])
    }
}
