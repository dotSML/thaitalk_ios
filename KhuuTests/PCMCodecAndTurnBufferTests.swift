import KhuuCore
import Foundation
import XCTest
@testable import Khuu

final class PCMCodecAndTurnBufferTests: XCTestCase {
    func testPCM16RoundTripAndWavHeader() throws {
        let samples: [Float] = (0..<320).map { i in
            0.5 * sinf(Float(i) * 0.1)
        }
        let encoded = PCMCodec.encodeFloat32ToInt16Base64WithMetrics(samples)
        XCTAssertGreaterThan(encoded.rms, 0.3)
        XCTAssertEqual(encoded.clippedSamples, 0)
        XCTAssertEqual(encoded.pcm16Data.count, 640)
        XCTAssertEqual(encoded.pcm16Data, Data(base64Encoded: encoded.base64))

        let decoded = PCMCodec.decodeInt16Base64ToFloat32(encoded.base64)
        XCTAssertEqual(decoded.count, 320)
        for i in 0..<320 {
            XCTAssertEqual(decoded[i], samples[i], accuracy: 0.001)
        }

        let wav = try XCTUnwrap(PCMCodec.wrapPCM16AsWavData(pcmChunksBase64: [encoded.base64], sampleRate: 16_000))
        XCTAssertEqual(String(decoding: wav.prefix(4), as: UTF8.self), "RIFF")
        XCTAssertEqual(String(decoding: wav.subdata(in: 8..<12), as: UTF8.self), "WAVE")
        XCTAssertEqual(wav.count, 44 + 640)
    }

    func testWavDecoderHandlesDataSliceDataBeforeFmtAndRejectsNonPCM() throws {
        let samples: [Float] = (0..<160).map { 0.4 * sinf(Float($0) * 0.15) }
        let pcm = PCMCodec.encodeFloat32ToInt16Base64WithMetrics(samples).pcm16Data
        let wav = PCMCodec.wrapRawPCM16AsWavData(pcm: pcm, sampleRate: 16_000)

        // 1. Non-zero startIndex Data slice (odd byte offset 3) must decode safely without crash
        var padded = Data([0xAA, 0xBB, 0xCC])
        padded.append(wav)
        let slice = padded.dropFirst(3)
        XCTAssertEqual(slice.startIndex, 3)
        let sliceDecoded = try XCTUnwrap(PCMCodec.decodeWavToFloat32PCM(slice))
        XCTAssertEqual(sliceDecoded.samples.count, 160)
        XCTAssertEqual(sliceDecoded.sampleRate, 16_000)

        // 2. Non-PCM wFormatTag = 3 (IEEE float) must be rejected
        var nonPcm = wav
        nonPcm[20] = 3 // wFormatTag = 3
        XCTAssertNil(PCMCodec.decodeWavToFloat32PCM(nonPcm))

        // 3. Invalid channel count (0 or 9) must be rejected
        var badCh = wav
        badCh[22] = 0
        XCTAssertNil(PCMCodec.decodeWavToFloat32PCM(badCh))
        badCh[22] = 9
        XCTAssertNil(PCMCodec.decodeWavToFloat32PCM(badCh))

        // 4. "data" chunk appearing BEFORE "fmt " chunk must still parse cleanly
        let fmtChunk = wav.subdata(in: 12..<36)   // 24 bytes
        let dataChunk = wav.subdata(in: 36..<wav.count)
        var reordered = Data()
        reordered.append(contentsOf: "RIFF".utf8)
        var riffSize = UInt32(4 + dataChunk.count + fmtChunk.count).littleEndian
        withUnsafeBytes(of: &riffSize) { reordered.append(contentsOf: $0) }
        reordered.append(contentsOf: "WAVE".utf8)
        reordered.append(dataChunk)
        reordered.append(fmtChunk)
        let reorderedDecoded = try XCTUnwrap(PCMCodec.decodeWavToFloat32PCM(reordered))
        XCTAssertEqual(reorderedDecoded.samples.count, 160)
        XCTAssertEqual(reorderedDecoded.sampleRate, 16_000)
    }

    func testHighPassFilterAndRMSAreSafeAgainstNaN() {
        var filter = ButterworthHighPassFilter(cutoffHz: 65, sampleRate: 16_000)
        var dcSignal = [Float](repeating: 0.5, count: 4000)
        filter.processInPlace(&dcSignal)
        let tailAbs = abs(dcSignal.last ?? 1.0)
        XCTAssertLessThan(tailAbs, 0.01)

        // Inject NaN & Infinity — must not permanently poison IIR state
        var poisoned: [Float] = [0.2, .nan, .infinity, 0.3, -0.3, 0.25]
        filter.processInPlace(&poisoned)
        for sample in poisoned {
            XCTAssertTrue(sample.isFinite)
        }

        let rms = PCMCodec.computeRMS([0.5, .nan, -0.5, .infinity])
        XCTAssertTrue(rms.isFinite)
        XCTAssertGreaterThan(rms, 0)
    }

    func testCommittedPrefixStaysImmutableAndVolatileTailCommitsOnFinal() {
        let buffer = LiveTurnBuffer()
        buffer.appendOutput(text: "สวัสดี", turnId: 1, isFinal: true)
        buffer.appendOutput(text: "ครับ", turnId: 1, isFinal: false)
        let withTail = buffer.getTurn(1)
        XCTAssertEqual(withTail?.committedText, "สวัสดี")
        XCTAssertEqual(withTail?.volatileTailText, "ครับ")
        XCTAssertEqual(withTail?.output, "สวัสดีครับ")

        buffer.commitVolatileOutput(turnId: 1)
        buffer.appendOutput(text: "นะ", turnId: 1, isFinal: false)
        let next = buffer.getTurn(1)
        XCTAssertEqual(next?.committedText, "สวัสดีครับ")
        XCTAssertEqual(next?.volatileTailText, "นะ")
        XCTAssertEqual(next?.output, "สวัสดีครับนะ")
    }

    func testAudioPreRollRingBufferRetains250msWindow() {
        var preRoll = AudioPreRollRingBuffer(sampleRate: 16_000, maxDurationMs: 250)
        XCTAssertEqual(preRoll.capacitySamples, 4_000)
        preRoll.append([Float](repeating: 0.1, count: 2_000))
        preRoll.append([Float](repeating: 0.2, count: 3_000))
        XCTAssertEqual(preRoll.count, 4_000)
        let snapshot = preRoll.snapshot()
        XCTAssertEqual(snapshot.count, 4_000)
        XCTAssertEqual(snapshot.first, 0.1)
        XCTAssertEqual(snapshot[999], 0.1)
        XCTAssertEqual(snapshot[1_000], 0.2)
        XCTAssertEqual(snapshot.last, 0.2)
        preRoll.clear()
        XCTAssertTrue(preRoll.snapshot().isEmpty)
    }

    func testLiveTurnBufferIsolatesInterleavedTurnsEvictsAndPreservesMetadataOnDrain() {
        let buffer = LiveTurnBuffer()
        buffer.appendInput(text: "Hello ", turnId: 1, nowMs: 1000, sourceLang: .en, targetLang: .th)
        buffer.setProvisionalInput(turnId: 1, text: "there", sourceLang: .en, targetLang: .th, nowMs: 1050)
        buffer.appendInput(text: "สวัสดี", turnId: 2, nowMs: 1100, sourceLang: .th, targetLang: .en)
        buffer.appendOutput(text: "สวัสดีครับ", turnId: 1, nowMs: 1200, sourceLang: .en, targetLang: .th)

        // Preview prefers oldest turn with output (turn 1)
        let preview = buffer.getPreview()
        XCTAssertEqual(preview?.turnId, 1)
        XCTAssertEqual(preview?.output, "สวัสดีครับ")

        let completed1 = buffer.completeTurn(1)
        XCTAssertEqual(completed1.input, "Hello ")
        XCTAssertEqual(completed1.output, "สวัสดีครับ")

        // TS parity: output-bearing turns are never pruned as stale input-only entries
        buffer.appendOutput(text: "Partial", turnId: 2, nowMs: 1100, sourceLang: .th, targetLang: .en)
        let pruned = buffer.pruneStaleTurnIds(nowMs: 30_000, maxAgeMs: 25_000)
        XCTAssertEqual(pruned, [])
        XCTAssertTrue(buffer.hasAnyContent)
        buffer.clear()

        // 8-turn FIFO eviction
        for id in 1...10 {
            buffer.appendInput(text: "turn \(id)", turnId: id, nowMs: Double(id * 100))
        }
        XCTAssertNil(buffer.getTurn(1))
        XCTAssertNil(buffer.getTurn(2))
        XCTAssertNotNil(buffer.getTurn(3))
        XCTAssertNotNil(buffer.getTurn(10))
        buffer.clear()

        // Multi-turn completeTurnOrDrain preserves metadata and shifts uncertainSpans
        buffer.appendInput(text: "Meet at Ari", turnId: 10, nowMs: 2000, sourceLang: .en, targetLang: .th)
        buffer.setInputMetadata(
            turnId: 10,
            meta: LiveTurnInputMetadata(
                avgConfidence: 0.7,
                uncertainSpans: [UncertainSpan(start: 8, end: 11, text: "Ari", confidence: 0.55)],
                speakerId: "spk_1",
                speakerLabel: "Guest 1",
                speakerColorIndex: 2,
                speakerVoiceStatus: .cloned
            ),
            nowMs: 2000
        )
        buffer.appendInput(text: "at 7", turnId: 11, nowMs: 2100, sourceLang: .en, targetLang: .th)
        buffer.setInputMetadata(
            turnId: 11,
            meta: LiveTurnInputMetadata(
                avgConfidence: 0.9,
                uncertainSpans: [UncertainSpan(start: 3, end: 4, text: "7", confidence: 0.6)]
            ),
            nowMs: 2100
        )
        buffer.appendOutput(text: "เจอกันที่อารีย์ตอนทุ่มนึง", turnId: 11, nowMs: 2200, sourceLang: .en, targetLang: .th)

        let drained = buffer.completeTurnOrDrain(turnId: 99, drainWhenMissing: true)
        XCTAssertEqual(drained.input, "Meet at Ari at 7")
        XCTAssertEqual(drained.output, "เจอกันที่อารีย์ตอนทุ่มนึง")
        // TS parity: multi-turn drain returns no per-language hint
        XCTAssertNil(drained.sourceLang)
        XCTAssertNil(drained.targetLang)
        XCTAssertEqual(drained.avgConfidence ?? 0, 0.8, accuracy: 0.001)
        XCTAssertEqual(drained.speakerId, "spk_1")
        XCTAssertEqual(drained.speakerLabel, "Guest 1")
        XCTAssertEqual(drained.speakerColorIndex, 2)
        XCTAssertEqual(drained.speakerVoiceStatus, .cloned)
        XCTAssertEqual(drained.uncertainSpans?.count, 2)
        // Second span "7" shifted by ("Meet at Ari".utf16.count + 1 space) = 12 -> start 15, end 16
        XCTAssertEqual(drained.uncertainSpans?[1].start, 15)
        XCTAssertEqual(drained.uncertainSpans?[1].end, 16)
    }
}
