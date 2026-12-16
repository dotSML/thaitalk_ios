import Foundation
import XCTest
@testable import Khuu

final class LiveSpeechGateTests: XCTestCase {
    private func makeToneBase64(amplitude: Float = 0.25, samples: Int = 320) -> String {
        let pcm = (0..<samples).map { i in
            amplitude * sinf(Float(i) * 0.15)
        }
        return PCMCodec.encodeFloat32ToInt16Base64WithMetrics(pcm).base64
    }

    func testIdleBuffersPreRollAndFlushesCoalescedOnSpeechOnset() {
        let gate = LiveSpeechGate()
        let silence = PCMCodec.silenceBase64(sampleCount: 320)
        let frame = makeToneBase64(amplitude: 0.2)

        // 4 quiet frames (80 ms) stay closed and emit silence
        for idx in 0..<4 {
            let res = gate.evaluateFrame(
                SpeechGateFrameInput(
                    pcmBase64: frame,
                    silenceBase64: silence,
                    samplesLength: 320,
                    frameRms: 0.0005,
                    noiseFloor: 0.002,
                    nowMs: Double(idx * 20)
                )
            )
            XCTAssertFalse(res.gateOpen)
            XCTAssertEqual(res.framesToSend, [silence])
        }

        // First loud frame starts onset streak (20ms < 40ms required)
        let onset1 = gate.evaluateFrame(
            SpeechGateFrameInput(
                pcmBase64: frame,
                silenceBase64: silence,
                samplesLength: 320,
                frameRms: 0.08,
                noiseFloor: 0.002,
                nowMs: 100
            )
        )
        XCTAssertFalse(onset1.gateOpen)

        // Second loud frame (40ms) opens gate and flushes coalesced pre-roll
        let onset2 = gate.evaluateFrame(
            SpeechGateFrameInput(
                pcmBase64: frame,
                silenceBase64: silence,
                samplesLength: 320,
                frameRms: 0.08,
                noiseFloor: 0.002,
                nowMs: 120,
                coalescePreRoll: true
            )
        )
        XCTAssertTrue(onset2.gateOpen)
        XCTAssertTrue(onset2.hasSpeechInTurn)
        XCTAssertEqual(onset2.framesToSend.count, 1)
        let flushedBytes = Data(base64Encoded: onset2.framesToSend[0])?.count ?? 0
        XCTAssertGreaterThan(flushedBytes, 640) // more than a single 320-sample frame
    }

    func testHangoverClosesWithCosineFadeOut() {
        let gate = LiveSpeechGate(initialConfig: LiveSpeechGateConfig(hangoverMs: 40))
        let silence = PCMCodec.silenceBase64(sampleCount: 320)
        let frame = makeToneBase64(amplitude: 0.3)

        // Open gate with processor speech hint
        let open = gate.evaluateFrame(
            SpeechGateFrameInput(
                pcmBase64: frame,
                silenceBase64: silence,
                samplesLength: 320,
                frameRms: 0.05,
                noiseFloor: 0.002,
                isProcessorSpeech: true,
                nowMs: 0
            )
        )
        XCTAssertTrue(open.gateOpen)

        // 20ms quiet -> still in hangover (20ms remaining)
        let h1 = gate.evaluateFrame(
            SpeechGateFrameInput(
                pcmBase64: frame,
                silenceBase64: silence,
                samplesLength: 320,
                frameRms: 0.0002,
                noiseFloor: 0.002,
                nowMs: 20,
                applyBoundaryFade: true
            )
        )
        XCTAssertTrue(h1.gateOpen)

        // Next 20ms quiet -> hangover expires, emits faded closing frame (not silence, not raw)
        let closed = gate.evaluateFrame(
            SpeechGateFrameInput(
                pcmBase64: frame,
                silenceBase64: silence,
                samplesLength: 320,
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
    }

    func testShieldedWipesPreRollAndClosesGate() {
        let gate = LiveSpeechGate()
        let silence = PCMCodec.silenceBase64(sampleCount: 320)
        let frame = makeToneBase64(amplitude: 0.2)

        _ = gate.evaluateFrame(
            SpeechGateFrameInput(
                pcmBase64: frame,
                silenceBase64: silence,
                samplesLength: 320,
                frameRms: 0.1,
                noiseFloor: 0.002,
                isProcessorSpeech: true,
                nowMs: 0
            )
        )
        XCTAssertTrue(gate.isGateOpen)

        gate.onShielded()
        XCTAssertFalse(gate.isGateOpen)
    }
}
