import AVFAudio
import Foundation
import XCTest
@testable import Khuu

final class NativeAudioUpgradeTests: XCTestCase {
    func testDualRouteTopologyComputesChannelMapsAcrossHardwareLayouts() {
        // Built-in speaker only -> cannot split
        let speakerOnly = DualRouteChannelTopology.compute(outputs: [
            (.builtInSpeaker, 1),
        ])
        XCTAssertFalse(speakerOnly.supportsIndependentSplit)
        XCTAssertEqual(speakerOnly.primarySpeakerChannels, [0])
        XCTAssertTrue(speakerOnly.secondaryEarbudChannels.isEmpty)

        // Stereo built-in speaker (0,1) + Bluetooth HFP (2) -> independent split supported
        let dualHfp = DualRouteChannelTopology.compute(outputs: [
            (.builtInSpeaker, 2),
            (.bluetoothHFP, 1),
        ])
        XCTAssertTrue(dualHfp.supportsIndependentSplit)
        XCTAssertEqual(dualHfp.primarySpeakerChannels, [0, 1])
        XCTAssertEqual(dualHfp.secondaryEarbudChannels, [2])
        XCTAssertEqual(DualRouteChannelTopology.buildSplitChannelMap(for: dualHfp), [0, 0, 1])

        // Built-in speaker (0) + Bluetooth LE stereo AirPods (1,2)
        let dualBtLe = DualRouteChannelTopology.compute(outputs: [
            (.builtInSpeaker, 1),
            (.bluetoothLE, 2),
        ])
        XCTAssertTrue(dualBtLe.supportsIndependentSplit)
        XCTAssertEqual(DualRouteChannelTopology.buildSplitChannelMap(for: dualBtLe), [0, 1, 1])
    }

    func testAmbientSoundTrackerDetectsSpeechRejectsNoiseAndAppliesHysteresis() {
        var tracker = AmbientSoundTracker()

        // Sustained speech rises above processor speech threshold
        var snap = AmbientSoundSnapshot.neutral
        for i in 0..<4 {
            snap = tracker.ingest(
                speechConfidence: 0.88,
                noiseConfidence: 0.05,
                noiseFloor: 0.004,
                nowMs: Double(i * 300)
            )
        }
        XCTAssertTrue(snap.isProcessorSpeech)
        XCTAssertFalse(snap.isRejectedNoise)
        XCTAssertFalse(snap.isAmbientNoisy)

        // Burst of music/clapping triggers rejected noise, and >2.5s triggers ambientNoisy
        for i in 0..<10 {
            snap = tracker.ingest(
                speechConfidence: 0.04,
                noiseConfidence: 0.90,
                noiseFloor: 0.024,
                nowMs: 2000 + Double(i * 400)
            )
        }
        XCTAssertFalse(snap.isProcessorSpeech)
        XCTAssertTrue(snap.isRejectedNoise)
        XCTAssertTrue(snap.isAmbientNoisy)

        // Quiet environment must sustain >= 4s before clearing ambientNoisy
        let stillNoisy = tracker.ingest(
            speechConfidence: 0.05,
            noiseConfidence: 0.05,
            noiseFloor: 0.003,
            nowMs: 7000
        )
        XCTAssertTrue(stillNoisy.isAmbientNoisy)

        for i in 1...12 {
            snap = tracker.ingest(
                speechConfidence: 0.05,
                noiseConfidence: 0.05,
                noiseFloor: 0.003,
                nowMs: 7000 + Double(i * 500)
            )
        }
        XCTAssertFalse(snap.isAmbientNoisy)
    }

    func testInMemoryWavDecoderParsesStandardAndChunkedWav() throws {
        let samples: [Float] = (0..<480).map { 0.4 * sinf(Float($0) * 0.12) }
        let encoded = PCMCodec.encodeFloat32ToInt16Base64WithMetrics(samples)
        let pcmData = try XCTUnwrap(Data(base64Encoded: encoded.base64))
        let wav = PCMCodec.wrapRawPCM16AsWavData(pcm: pcmData, sampleRate: 24_000)

        let decoded = try XCTUnwrap(PCMCodec.decodeWavToFloat32PCM(wav))
        XCTAssertEqual(decoded.sampleRate, 24_000)
        XCTAssertEqual(decoded.channels, 1)
        XCTAssertEqual(decoded.samples.count, 480)
        XCTAssertEqual(decoded.samples[10], samples[10], accuracy: 0.001)

        // Build WAV with a JUNK chunk inserted between fmt and data
        var chunked = Data()
        chunked.append(wav.prefix(36)) // RIFF + fmt
        chunked.append(contentsOf: "JUNK".utf8)
        var junkSize = UInt32(4).littleEndian
        withUnsafeBytes(of: &junkSize) { chunked.append(contentsOf: $0) }
        chunked.append(Data([1, 2, 3, 4]))
        chunked.append(wav.dropFirst(36)) // data chunk
        // Update RIFF size
        var totalPayload = UInt32(chunked.count - 8).littleEndian
        withUnsafeBytes(of: &totalPayload) { chunked.replaceSubrange(4..<8, with: $0) }

        let decodedChunked = try XCTUnwrap(PCMCodec.decodeWavToFloat32PCM(chunked))
        XCTAssertEqual(decodedChunked.samples.count, 480)
        XCTAssertEqual(decodedChunked.samples[25], samples[25], accuracy: 0.001)

        XCTAssertNil(PCMCodec.decodeWavToFloat32PCM(Data("NOT_A_WAV".utf8)))
    }

    func testLegacySettingsAndDevConfigDecodeWithNewDefaults() throws {
        let legacyUserJson = Data("""
        {"partnerLanguage":"et","enSpeakerName":"Sten","thSpeakerName":"May","autoPlayAudio":true}
        """.utf8)
        let settings = try JSONDecoder().decode(UserSettings.self, from: legacyUserJson)
        XCTAssertEqual(settings.partnerLanguage, .et)
        XCTAssertEqual(settings.dualRouteOutputPolicy, .splitByLanguage)
        XCTAssertEqual(settings.dualRouteWearer, .partner)
        XCTAssertTrue(settings.hapticsEnabled)
        XCTAssertTrue(settings.nowPlayingEnabled)
        XCTAssertTrue(settings.offlineFallbackEnabled)
        XCTAssertTrue(settings.autoCarAudioProfile)
        XCTAssertTrue(settings.carPlayLiveActivityEnabled)

        let legacyDevJson = Data("""
        {"echoCancellation":false,"highPassCutoffHz":80}
        """.utf8)
        let dev = try JSONDecoder().decode(ClientDevConfig.self, from: legacyDevJson)
        XCTAssertFalse(dev.echoCancellation)
        XCTAssertEqual(dev.highPassCutoffHz, 80)
        XCTAssertTrue(dev.voiceProcessingAGC)
        XCTAssertTrue(dev.neuralVadEnabled)
        XCTAssertTrue(dev.ambientSoundAnalysisEnabled)
    }

    func testOfflineTranslationSupportsOnlyEnThPair() {
        XCTAssertTrue(OfflineTranslationService.supportsPair(source: .en, target: .th))
        XCTAssertTrue(OfflineTranslationService.supportsPair(source: .th, target: .en))
        XCTAssertFalse(OfflineTranslationService.supportsPair(source: .et, target: .th))
        XCTAssertFalse(OfflineTranslationService.supportsPair(source: .th, target: .et))
    }
}
