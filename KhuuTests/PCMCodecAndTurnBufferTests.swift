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

    func testHighPassFilterAttenuatesDCOffset() {
        var filter = ButterworthHighPassFilter(cutoffHz: 65, sampleRate: 16_000)
        var dcSignal = [Float](repeating: 0.5, count: 4000)
        filter.processInPlace(&dcSignal)
        let tailAbs = abs(dcSignal.last ?? 1.0)
        XCTAssertLessThan(tailAbs, 0.01)
    }

    func testLiveTurnBufferIsolatesInterleavedTurnsAndDrains() {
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

        // Turn 2 remains intact
        XCTAssertEqual(buffer.getTurn(2)?.input, "สวัสดี")

        // Prune stale input-only turn 2 after 25s
        let pruned = buffer.pruneStaleTurnIds(nowMs: 30_000, maxAgeMs: 25_000)
        XCTAssertEqual(pruned, [2])
        XCTAssertFalse(buffer.hasAnyContent)
    }
}
