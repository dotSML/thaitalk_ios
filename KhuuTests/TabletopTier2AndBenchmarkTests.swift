import Foundation
import KhuuCore
import XCTest
@testable import Khuu

final class TabletopTier2AndBenchmarkTests: XCTestCase {
    // MARK: - ClientDevConfig

    func testClientDevConfigTabletopDefaultsLegacyJSONAndLegacyRevert() throws {
        let defaults = ClientDevConfig()
        XCTAssertTrue(defaults.sileroVadEnabled)
        XCTAssertEqual(defaults.sileroComputeUnits, "cpuOnly")
        XCTAssertTrue(defaults.captureHpfOrder4)
        XCTAssertTrue(defaults.upwardLevelerEnabled)
        XCTAssertTrue(defaults.impulseClampEnabled)
        XCTAssertTrue(defaults.twoTierBargeInEnabled)
        XCTAssertTrue(defaults.kpa2Enabled)
        XCTAssertFalse(defaults.benchmarkRecordingEnabled)
        XCTAssertEqual(defaults.highPassCutoffHz, 75.0, accuracy: 1e-9)

        // Older stored JSON without any Tier 2 / KPA2 / Stage E keys must decode cleanly.
        let legacyJSON = Data(
            #"{"echoCancellation":false,"highPassCutoffHz":65,"binaryAudioEnabled":true}"#.utf8
        )
        let legacy = try JSONDecoder().decode(ClientDevConfig.self, from: legacyJSON)
        XCTAssertFalse(legacy.echoCancellation)
        XCTAssertEqual(legacy.highPassCutoffHz, 65.0, accuracy: 1e-9)
        XCTAssertTrue(legacy.sileroVadEnabled)
        XCTAssertEqual(legacy.sileroComputeUnits, "cpuOnly")
        XCTAssertTrue(legacy.captureHpfOrder4)
        XCTAssertTrue(legacy.upwardLevelerEnabled)
        XCTAssertTrue(legacy.impulseClampEnabled)
        XCTAssertTrue(legacy.twoTierBargeInEnabled)
        XCTAssertTrue(legacy.kpa2Enabled)
        XCTAssertFalse(legacy.benchmarkRecordingEnabled)

        // Invalid compute units fall back to CPU-only; valid ANE selection round-trips.
        let invalidUnits = try JSONDecoder().decode(
            ClientDevConfig.self,
            from: Data(#"{"sileroComputeUnits":"gpuPlusMouse"}"#.utf8)
        )
        XCTAssertEqual(invalidUnits.sileroComputeUnits, "cpuOnly")

        var custom = ClientDevConfig()
        custom.sileroVadEnabled = false
        custom.sileroComputeUnits = "cpuAndNeuralEngine"
        custom.captureHpfOrder4 = false
        custom.upwardLevelerEnabled = false
        custom.impulseClampEnabled = false
        custom.twoTierBargeInEnabled = false
        custom.kpa2Enabled = false
        custom.benchmarkRecordingEnabled = true
        let roundTripped = try JSONDecoder().decode(
            ClientDevConfig.self,
            from: try JSONEncoder().encode(custom)
        )
        XCTAssertEqual(roundTripped, custom)
        XCTAssertEqual(roundTripped.sileroComputeUnits, "cpuAndNeuralEngine")

        // One-tap legacy revert flips every Tier 2 / KPA2 toggle and restores 65 Hz HPF.
        var reverted = ClientDevConfig()
        reverted.benchmarkRecordingEnabled = true
        reverted.applyLegacyTabletopDspRevert()
        XCTAssertFalse(reverted.sileroVadEnabled)
        XCTAssertFalse(reverted.captureHpfOrder4)
        XCTAssertEqual(reverted.highPassCutoffHz, 65.0, accuracy: 1e-9)
        XCTAssertFalse(reverted.upwardLevelerEnabled)
        XCTAssertFalse(reverted.impulseClampEnabled)
        XCTAssertFalse(reverted.twoTierBargeInEnabled)
        XCTAssertFalse(reverted.kpa2Enabled)
        XCTAssertTrue(reverted.benchmarkRecordingEnabled, "Revert touches DSP/telemetry toggles only")
    }

    // MARK: - KPA2 / KPA1 Framing Fallback

    func testLiveWebSocketClientKPA2FramingAndKPA1Fallback() throws {
        let pcm = Data((0..<640).map { UInt8(truncatingIfNeeded: $0 * 13) })
        let telemetry = Kpa2FrameTelemetry(
            sileroSpeechProb: 0.75,
            levelerGainDb: 3.5,
            isPlaybackActive: true,
            isVpioConverged: false,
            isImpulseClamped: true
        )

        // kpa2Negotiated == false must always emit a KPA1 frame, even with telemetry supplied.
        let kpa1Template = try XCTUnwrap(
            LiveWebSocketClient.binaryAudioTemplate(
                pcm16LE: pcm,
                sampleRate: 16_000,
                telemetry: telemetry,
                kpa2Negotiated: false
            )
        )
        XCTAssertEqual(Array(kpa1Template.prefix(4)), Array("KPA1".utf8))
        let decodedKpa1 = try LiveBinaryAudioFrame.decode(kpa1Template)
        XCTAssertNil(decodedKpa1.telemetry)
        XCTAssertEqual(decodedKpa1.pcm16LE, pcm)

        // kpa2Negotiated == true with telemetry emits KPA2 carrying quantized telemetry.
        let kpa2Template = try XCTUnwrap(
            LiveWebSocketClient.binaryAudioTemplate(
                pcm16LE: pcm,
                sampleRate: 16_000,
                telemetry: telemetry,
                kpa2Negotiated: true
            )
        )
        XCTAssertEqual(Array(kpa2Template.prefix(4)), Array("KPA2".utf8))
        let decodedKpa2 = try LiveBinaryAudioFrame.decode(kpa2Template)
        XCTAssertNotNil(decodedKpa2.telemetry)
        XCTAssertEqual(decodedKpa2.pcm16LE, pcm)
        XCTAssertEqual(decodedKpa2.telemetry?.isPlaybackActive, true)
        XCTAssertEqual(decodedKpa2.telemetry?.isVpioConverged, false)
        XCTAssertEqual(decodedKpa2.telemetry?.isImpulseClamped, true)
        XCTAssertEqual(decodedKpa2.telemetry?.sileroSpeechProb ?? -1, 0.75, accuracy: 1.0 / 255.0)
        XCTAssertEqual(decodedKpa2.telemetry?.levelerGainDb ?? 0, 3.5, accuracy: 0.25)

        // Shared sequence offset (bytes 12..15) works identically on KPA2.
        let kpa2Sequenced = LiveWebSocketClient.patchBinaryAudioSequence(kpa2Template, sequence: 0x0102_0304)
        let decodedSequenced = try LiveBinaryAudioFrame.decode(kpa2Sequenced)
        XCTAssertEqual(decodedSequenced.sequence, 0x0102_0304)

        // Missing telemetry or socket-side KPA2 disable also falls back to KPA1.
        let noTelemetry = try XCTUnwrap(
            LiveWebSocketClient.binaryAudioTemplate(
                pcm16LE: pcm,
                sampleRate: 16_000,
                telemetry: nil,
                kpa2Negotiated: true
            )
        )
        XCTAssertEqual(Array(noTelemetry.prefix(4)), Array("KPA1".utf8))
        let socketDisabled = try XCTUnwrap(
            LiveWebSocketClient.binaryAudioTemplate(
                pcm16LE: pcm,
                sampleRate: 16_000,
                telemetry: telemetry,
                kpa2Negotiated: true,
                socketKpa2Enabled: false
            )
        )
        XCTAssertEqual(Array(socketDisabled.prefix(4)), Array("KPA1".utf8))

        let readyKpa2 = Data(
            #"{"type":"ready","binaryAudio":true,"binaryAudioCapability":{"protocol":"kpa2","version":2,"versions":[1,2],"negotiated":true}}"#.utf8
        )
        let readyKpa1 = Data(
            #"{"type":"ready","binaryAudio":true,"binaryAudioCapability":{"protocol":"kpa1","version":1,"versions":[1],"negotiated":true}}"#.utf8
        )
        XCTAssertTrue(LiveWebSocketClient.readyNegotiatesKpa2(from: readyKpa2))
        XCTAssertFalse(LiveWebSocketClient.readyNegotiatesKpa2(from: readyKpa1))
    }

    func testLiveWebSocketClientDowngradesQueuedKPA2FramesToKPA1WhenServerIsKPA1Only() throws {
        let pcm = Data((0..<640).map { UInt8(truncatingIfNeeded: $0 * 7) })
        let telemetry = Kpa2FrameTelemetry(
            sileroSpeechProb: 0.5,
            levelerGainDb: -2.5,
            isPlaybackActive: false,
            isVpioConverged: true,
            isImpulseClamped: false
        )
        let kpa2Template = try XCTUnwrap(
            LiveWebSocketClient.binaryAudioTemplate(
                pcm16LE: pcm,
                sampleRate: 16_000,
                telemetry: telemetry,
                kpa2Negotiated: true,
                socketKpa2Enabled: true
            )
        )
        XCTAssertTrue(LiveWebSocketClient.isKpa2BinaryAudioFrame(kpa2Template))
        let queued = BufferedOutboundFrame(
            payload: "",
            isAudio: true,
            byteCount: kpa2Template.count,
            durationMs: 20,
            sequence: 42,
            binaryPayload: kpa2Template
        )

        // Fresh ready on a KPA1-only backend must rewrite every queued KPA2 frame to KPA1.
        let kpa1Only = LiveWebSocketClient.renumberBinaryAudioFrames(
            [queued],
            kpa2Negotiated: false
        )
        XCTAssertEqual(kpa1Only.nextSequence, 1)
        let rewritten = try XCTUnwrap(kpa1Only.frames.first)
        let downgraded = try XCTUnwrap(rewritten.binaryPayload)
        XCTAssertEqual(Array(downgraded.prefix(4)), Array("KPA1".utf8))
        XCTAssertFalse(LiveWebSocketClient.isKpa2BinaryAudioFrame(downgraded))
        let decodedDowngraded = try LiveBinaryAudioFrame.decode(downgraded)
        XCTAssertNil(decodedDowngraded.telemetry)
        XCTAssertEqual(decodedDowngraded.pcm16LE, pcm)
        XCTAssertEqual(decodedDowngraded.sequence, 1)
        XCTAssertEqual(rewritten.sequence, 42)

        // A KPA2-negotiated backend still gets telemetry intact with a fresh sequence.
        let kpa2 = LiveWebSocketClient.renumberBinaryAudioFrames(
            [queued],
            kpa2Negotiated: true
        )
        let retainedFrame = try XCTUnwrap(kpa2.frames.first?.binaryPayload)
        XCTAssertEqual(Array(retainedFrame.prefix(4)), Array("KPA2".utf8))
        let decodedRetained = try LiveBinaryAudioFrame.decode(retainedFrame)
        XCTAssertNotNil(decodedRetained.telemetry)
        XCTAssertEqual(decodedRetained.pcm16LE, pcm)
        XCTAssertEqual(decodedRetained.sequence, 1)
    }

    // MARK: - Real CoreML Silero VAD Smoke Test

    func testSileroVadModelCoreMLRealInferenceSmoke() throws {
        let modelURL = try XCTUnwrap(
            SileroVadModel.bundledModelURL(in: .main),
            "Bundled SileroVAD.mlmodelc was not found in the main test-host bundle"
        )
        XCTAssertTrue(FileManager.default.fileExists(atPath: modelURL.path))

        let model = try SileroVadModel(bundle: .main, computeUnits: .cpuOnly)
        var framer = StreamingVadFramer()
        let silentFrame = [Float](repeating: 0, count: 320)

        // 10 x 320 = 3200 samples (200 ms) => 6 complete 512-sample Silero chunks.
        var silenceProbabilities: [Float] = []
        for _ in 0..<10 {
            silenceProbabilities.append(
                contentsOf: framer.push(samples: silentFrame, generation: 1, model: model)
            )
        }
        XCTAssertGreaterThanOrEqual(framer.evaluatedChunkCount, 5)
        XCTAssertFalse(silenceProbabilities.isEmpty)
        for probability in silenceProbabilities {
            XCTAssertTrue(probability.isFinite)
            XCTAssertGreaterThanOrEqual(probability, 0.0)
            XCTAssertLessThanOrEqual(probability, 1.0)
        }
        let finalSilenceProbability = framer.currentProbability() ?? framer.latestProbability
        XCTAssertLessThan(finalSilenceProbability, 0.25)
        let chunkCountAfterSilence = framer.evaluatedChunkCount

        // 15 x 320 = 4800 samples (300 ms) of a synthetic voiced harmonic complex.
        let sampleRate = 16_000.0
        let harmonics: [(frequency: Double, amplitude: Double)] = [
            (150, 0.40),
            (300, 0.30),
            (450, 0.20),
            (900, 0.15),
            (1500, 0.12),
        ]
        let normalization = harmonics.reduce(0.0) { $0 + $1.amplitude }
        var voicedProbabilities: [Float] = []
        for frameIndex in 0..<15 {
            var frame = [Float](repeating: 0, count: 320)
            for sampleIndex in 0..<320 {
                let t = Double(frameIndex * 320 + sampleIndex) / sampleRate
                var sample = 0.0
                for harmonic in harmonics {
                    sample += harmonic.amplitude
                        * sin(2.0 * Double.pi * harmonic.frequency * t)
                }
                frame[sampleIndex] = Float(0.15 * sample / normalization)
            }
            voicedProbabilities.append(
                contentsOf: framer.push(samples: frame, generation: 1, model: model)
            )
        }

        XCTAssertGreaterThan(framer.evaluatedChunkCount, chunkCountAfterSilence)
        XCTAssertEqual(framer.consecutiveFailures, 0)
        XCTAssertFalse(voicedProbabilities.isEmpty)
        for probability in voicedProbabilities {
            XCTAssertTrue(probability.isFinite)
            XCTAssertGreaterThanOrEqual(probability, 0.0)
            XCTAssertLessThanOrEqual(probability, 1.0)
        }
        XCTAssertEqual(framer.hiddenState.count, StreamingVadFramer.lstmStateSize)
        XCTAssertEqual(framer.cellState.count, StreamingVadFramer.lstmStateSize)
        XCTAssertTrue(framer.hiddenState.allSatisfy(\.isFinite))
        XCTAssertTrue(framer.cellState.allSatisfy(\.isFinite))
        XCTAssertTrue(
            framer.hiddenState.contains { $0 != 0 },
            "LSTM hidden state should propagate non-zero values across inference steps"
        )
    }

    // MARK: - Stage E Tabletop Benchmark Recorder

    func testTabletopBenchmarkRecorderWritesStageEFilesAndDecodableJSONL() throws {
        let recorder = TabletopBenchmarkRecorder()
        let directoryURL = try XCTUnwrap(
            recorder.startSession(
                buildVersion: "test-build",
                stageLabel: "Stage E Benchmark",
                aecBackend: .vpioVideoChat,
                captureProfile: "videoChat",
                dspDelayMs: 12.5
            )
        )
        defer { try? FileManager.default.removeItem(at: directoryURL) }
        XCTAssertTrue(recorder.isRecording)

        // 320 samples @ 16 kHz (20 ms) raw + processed frame audio.
        let pcm16 = Data((0..<640).map { UInt8(truncatingIfNeeded: $0 & 0xFF) })
        let audioEvent = StageEAudioFrameEvent(
            seq: 1,
            tsMs: 20,
            rms: 0.05,
            medRms: 0.045,
            sileroProb: 0.75,
            levelerGainDb: 3.0,
            isPlaybackActive: true,
            isVpioConverged: true,
            isImpulseClamped: false
        )
        recorder.recordAudioFrame(
            postVpioRawPCM16: pcm16,
            processedPCM16: pcm16,
            event: audioEvent
        )
        // 480 samples @ 24 kHz (20 ms) TTS reference chunk.
        recorder.recordTtsAudioChunk(pcm16_24k: Data(count: 960))
        recorder.recordTtsPlayout(
            StageETtsPlayoutEvent(
                turnId: "turn-1",
                ttsText: "hello",
                startedAtMs: 0,
                endedAtMs: 20
            )
        )
        recorder.recordBargeInDuck(
            StageEBargeInDuckEvent(
                turnId: "turn-1",
                speechOnsetMs: 100,
                duckAppliedMs: 130,
                latencyMs: 30,
                tier: .A
            )
        )
        recorder.recordEchoShieldEvent(
            StageEEchoShieldEvent(
                tsMs: 150,
                turnId: "turn-1",
                halfDuplexFallbackEngaged: false,
                reason: "none"
            )
        )
        recorder.sampleSystemMetricsIfDue(tsMs: 200)

        let info = try XCTUnwrap(recorder.stopSession())
        XCTAssertFalse(recorder.isRecording)
        XCTAssertEqual(info.directoryURL.standardizedFileURL, directoryURL.standardizedFileURL)
        XCTAssertGreaterThan(info.frameCount, 0)

        let fm = FileManager.default
        for name in ["telemetry.jsonl", "processed.wav", "postVpioRaw.wav", "ttsReference.wav"] {
            let path = directoryURL.appendingPathComponent(name).path
            XCTAssertTrue(fm.fileExists(atPath: path), "Expected Stage E file \(name) on disk")
        }

        let telemetryText = try String(
            contentsOf: directoryURL.appendingPathComponent("telemetry.jsonl"),
            encoding: .utf8
        )
        let lines = telemetryText
            .split(separator: "\n", omittingEmptySubsequences: true)
            .map(String.init)
        XCTAssertGreaterThanOrEqual(lines.count, 5)
        var decodedTypes: Set<String> = []
        var firstAudioFrameTsMs: Double?
        for line in lines {
            let event = try StageETelemetryEvent.decodeJSONLine(line)
            switch event {
            case .sessionHeader:
                decodedTypes.insert("session_header")
            case .audioFrame(let frame):
                decodedTypes.insert("audio_frame")
                if firstAudioFrameTsMs == nil {
                    firstAudioFrameTsMs = frame.tsMs
                }
            case .ttsPlayout:
                decodedTypes.insert("tts_playout")
            case .bargeInDuck:
                decodedTypes.insert("barge_in_duck")
            case .echoShieldEvent:
                decodedTypes.insert("echo_shield_event")
            case .systemSample:
                decodedTypes.insert("system_sample")
            }
        }
        XCTAssertTrue(decodedTypes.contains("session_header"))
        XCTAssertTrue(decodedTypes.contains("audio_frame"))
        XCTAssertTrue(decodedTypes.contains("tts_playout"))
        XCTAssertTrue(decodedTypes.contains("barge_in_duck"))
        XCTAssertTrue(decodedTypes.contains("echo_shield_event"))
        XCTAssertTrue(decodedTypes.contains("system_sample"))

        let audioFrameTsMs = try XCTUnwrap(firstAudioFrameTsMs)
        XCTAssertGreaterThanOrEqual(audioFrameTsMs, 0)
        XCTAssertLessThan(
            audioFrameTsMs,
            1_000,
            "Stage E audio_frame timestamps must be session-relative (0..1000 ms), not uptime/wall-clock ms"
        )

        for wavName in ["processed.wav", "postVpioRaw.wav", "ttsReference.wav"] {
            let data = try Data(contentsOf: directoryURL.appendingPathComponent(wavName))
            XCTAssertGreaterThanOrEqual(data.count, 44, "\(wavName) shorter than a WAV header")
            XCTAssertEqual(String(data: data.prefix(4), encoding: .ascii), "RIFF")
            XCTAssertEqual(
                String(data: data.subdata(in: 8..<12), encoding: .ascii),
                "WAVE"
            )
        }
    }
}
