import Foundation
import Testing
@testable import KhuuCore

private struct StageESampleFixtureNotFound: Error {}

private func stageESampleTelemetryURL() throws -> URL {
    var directory = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    let fileManager = FileManager.default
    while true {
        let candidate = directory
            .appendingPathComponent("backend")
            .appendingPathComponent("evals")
            .appendingPathComponent("tabletop")
            .appendingPathComponent("fixtures")
            .appendingPathComponent("stage-e-sample")
            .appendingPathComponent("telemetry.jsonl")
        if fileManager.fileExists(atPath: candidate.path) {
            return candidate
        }
        let parent = directory.deletingLastPathComponent()
        if parent.path == directory.path {
            throw StageESampleFixtureNotFound()
        }
        directory = parent
    }
}

private func stageESampleEvents() -> [StageETelemetryEvent] {
    [
        .sessionHeader(StageESessionHeader(
            sessionId: "stage-e-roundtrip",
            recordedAt: "2026-12-30T10:00:00.000Z",
            buildVersion: "1.9.134-stage-e",
            stageLabel: "Stage E Benchmark",
            deviceModel: "iPhone17,1",
            iosVersion: "26.2",
            aecBackend: .sessionEchoCancelledInput,
            captureProfile: "voiceChat",
            dspDelayMs: 12.5,
            files: StageESessionFiles(
                processedWav: "processed.wav",
                postVpioRawWav: "postVpioRaw.wav",
                measurementRawWav: "measurementRaw.wav",
                ttsReferenceWav: "ttsReference.wav"
            )
        )),
        .audioFrame(StageEAudioFrameEvent(
            seq: 7,
            tsMs: 120,
            rms: 0.125,
            medRms: 0.1,
            sileroProb: 0.75,
            levelerGainDb: -3.5,
            isPlaybackActive: true,
            isVpioConverged: true,
            isImpulseClamped: false
        )),
        .ttsPlayout(StageETtsPlayoutEvent(
            turnId: "turn-1",
            ttsText: "สวัสดีค่ะ",
            startedAtMs: 0,
            endedAtMs: 400,
            isQuietRoomSingleTalk: true,
            adaptationWindowMs: 120,
            measureWindowMs: 280,
            phantomSttTokens: ["ครับ"]
        )),
        .bargeInDuck(StageEBargeInDuckEvent(
            turnId: "turn-2",
            speechOnsetMs: 520,
            duckAppliedMs: 550,
            latencyMs: 30,
            tier: .B
        )),
        .echoShieldEvent(StageEEchoShieldEvent(
            tsMs: 720,
            turnId: "turn-2",
            halfDuplexFallbackEngaged: true,
            reason: "echo_leak"
        )),
        .systemSample(StageESystemSampleEvent(
            tsMs: 500,
            cpuPct: 18.75,
            thermalState: .serious
        )),
    ]
}

@Suite("Stage E Tabletop Benchmark Schema")
struct StageETabletopBenchmarkSchemaTests {
    @Test("Round-trips every Stage E telemetry event variant through JSONL")
    func roundTripsEveryVariant() throws {
        let events = stageESampleEvents()
        for event in events {
            let line = try event.encodeJSONLine()
            #expect(!line.contains("\n"))
            #expect(!line.contains("\r"))
            let decoded = try StageETelemetryEvent.decodeJSONLine(line)
            #expect(decoded == event)
            let reencoded = try decoded.encodeJSONLine()
            #expect(reencoded == line)
        }
    }

    @Test("Round-trips minimal events with omitted optional fields")
    func roundTripsMinimalEvents() throws {
        let events: [StageETelemetryEvent] = [
            .sessionHeader(StageESessionHeader(
                sessionId: "minimal",
                recordedAt: "2026-12-30T10:00:00.000Z",
                buildVersion: "b1",
                stageLabel: "Stage E",
                aecBackend: .none,
                files: StageESessionFiles(processedWav: "processed.wav")
            )),
            .audioFrame(StageEAudioFrameEvent(
                seq: 1,
                tsMs: 0,
                rms: 0.01,
                isPlaybackActive: false
            )),
            .ttsPlayout(StageETtsPlayoutEvent(
                turnId: "turn-1",
                ttsText: "hello",
                startedAtMs: 0,
                endedAtMs: 100
            )),
            .bargeInDuck(StageEBargeInDuckEvent(
                turnId: "turn-1",
                speechOnsetMs: 10,
                duckAppliedMs: 20,
                latencyMs: 10,
                tier: .A
            )),
            .echoShieldEvent(StageEEchoShieldEvent(
                tsMs: 100,
                halfDuplexFallbackEngaged: false
            )),
            .systemSample(StageESystemSampleEvent(
                tsMs: 100,
                cpuPct: 5,
                thermalState: .critical
            )),
        ]
        for event in events {
            let line = try event.encodeJSONLine()
            let decoded = try StageETelemetryEvent.decodeJSONLine(line)
            #expect(decoded == event)
        }
    }

    @Test("Encodes and decodes enum raw values matching the TypeScript contract")
    func enumeratesRawValues() throws {
        #expect(TabletopAecBackend.vpioVideoChat.rawValue == "vpio_videoChat")
        #expect(TabletopAecBackend.sessionEchoCancelledInput.rawValue == "session_echoCancelledInput")
        #expect(TabletopAecBackend.vpioVoiceChat.rawValue == "vpio_voiceChat")
        #expect(TabletopAecBackend.none.rawValue == "none")
        #expect(TabletopThermalState.nominal.rawValue == "nominal")
        #expect(TabletopThermalState.fair.rawValue == "fair")
        #expect(TabletopThermalState.serious.rawValue == "serious")
        #expect(TabletopThermalState.critical.rawValue == "critical")
        #expect(TabletopBargeInTier.A.rawValue == "A")
        #expect(TabletopBargeInTier.B.rawValue == "B")
    }

    @Test("Golden Stage E sample telemetry matches Swift encodeJSONLine line-for-line")
    func goldenFixtureMatchesLineForLine() throws {
        let fixtureURL = try stageESampleTelemetryURL()
        let raw = try String(contentsOf: fixtureURL, encoding: .utf8)
        let lines = raw
            .split(separator: "\n", omittingEmptySubsequences: true)
            .map(String.init)
        #expect(lines.count == 56)

        var seenTypes: Set<String> = []
        for line in lines {
            let decoded = try StageETelemetryEvent.decodeJSONLine(line)
            let reencoded = try decoded.encodeJSONLine()
            #expect(reencoded == line)
            switch decoded {
            case .sessionHeader:
                seenTypes.insert("session_header")
            case .audioFrame:
                seenTypes.insert("audio_frame")
            case .ttsPlayout:
                seenTypes.insert("tts_playout")
            case .bargeInDuck:
                seenTypes.insert("barge_in_duck")
            case .echoShieldEvent:
                seenTypes.insert("echo_shield_event")
            case .systemSample:
                seenTypes.insert("system_sample")
            }
        }
        #expect(seenTypes == [
            "session_header",
            "audio_frame",
            "tts_playout",
            "barge_in_duck",
            "echo_shield_event",
            "system_sample",
        ])
        #expect(!raw.contains("\"turn_marker\""))
    }

    @Test("Rejects non-finite numbers before JSON encoding")
    func rejectsNonFiniteNumbers() {
        let nanRms = StageETelemetryEvent.audioFrame(StageEAudioFrameEvent(
            seq: 1,
            tsMs: 0,
            rms: .nan,
            isPlaybackActive: false
        ))
        #expect(throws: StageETelemetrySchemaError.nonFiniteNumber(field: "rms")) {
            _ = try nanRms.encodeJSONLine()
        }

        let infiniteCpu = StageETelemetryEvent.systemSample(StageESystemSampleEvent(
            tsMs: 0,
            cpuPct: .infinity,
            thermalState: .nominal
        ))
        #expect(throws: StageETelemetrySchemaError.nonFiniteNumber(field: "cpuPct")) {
            _ = try infiniteCpu.encodeJSONLine()
        }

        let negativeInfiniteDelay = StageETelemetryEvent.sessionHeader(StageESessionHeader(
            sessionId: "non-finite",
            recordedAt: "2026-12-30T10:00:00.000Z",
            buildVersion: "b1",
            stageLabel: "Stage E",
            aecBackend: .none,
            dspDelayMs: -.infinity,
            files: StageESessionFiles(processedWav: "processed.wav")
        ))
        #expect(throws: StageETelemetrySchemaError.nonFiniteNumber(field: "dspDelayMs")) {
            _ = try negativeInfiniteDelay.encodeJSONLine()
        }
    }

    @Test("Rejects unknown event types and unsupported header versions")
    func rejectsInvalidTelemetry() {
        #expect(throws: StageETelemetrySchemaError.unknownEventType("turn_marker")) {
            _ = try StageETelemetryEvent.decodeJSONLine("{\"type\":\"turn_marker\"}")
        }
        #expect(throws: StageETelemetrySchemaError.invalidSchemaVersion(2)) {
            _ = try StageETelemetryEvent.decodeJSONLine(
                "{\"aecBackend\":\"none\",\"buildVersion\":\"b1\",\"files\":{\"processedWav\":\"p.wav\"},\"recordedAt\":\"2026-12-30T10:00:00.000Z\",\"sampleRateHz\":16000,\"schemaVersion\":2,\"sessionId\":\"s\",\"stageLabel\":\"l\",\"type\":\"session_header\"}"
            )
        }
        #expect(throws: StageETelemetrySchemaError.invalidSampleRate(8000)) {
            _ = try StageETelemetryEvent.decodeJSONLine(
                "{\"aecBackend\":\"none\",\"buildVersion\":\"b1\",\"files\":{\"processedWav\":\"p.wav\"},\"recordedAt\":\"2026-12-30T10:00:00.000Z\",\"sampleRateHz\":8000,\"schemaVersion\":1,\"sessionId\":\"s\",\"stageLabel\":\"l\",\"type\":\"session_header\"}"
            )
        }
    }
}
