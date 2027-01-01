import Darwin
import Foundation
import KhuuCore
import os

public struct TabletopBenchmarkSessionInfo: Sendable, Equatable {
    public let sessionId: String
    public let directoryURL: URL
    public let frameCount: Int
    public let durationMs: Double

    public init(sessionId: String, directoryURL: URL, frameCount: Int, durationMs: Double) {
        self.sessionId = sessionId
        self.directoryURL = directoryURL
        self.frameCount = frameCount
        self.durationMs = durationMs
    }
}

/// On-device Stage E Tabletop Benchmark recorder.
///
/// Captures synchronized 16 kHz mono PCM16 WAV streams (`processed.wav`, `postVpioRaw.wav`,
/// `ttsReference.wav`) plus `telemetry.jsonl` under `Documents/TabletopBenchmarks/<sessionId>/`.
/// Audio callback threads only enqueue immutable values on a serial utility I/O queue; all
/// JSONL encoding, WAV resampling, and disk writes happen asynchronously on that queue.
public final class TabletopBenchmarkRecorder: Sendable {
    private static let logger = Logger(
        subsystem: "ee.personal.khuu",
        category: "TabletopBenchmarkRecorder"
    )
    private static let sampleRateHz = 16_000
    private static let maxRecordingDurationMs: Double = 45.0 * 60.0 * 1_000.0
    private static let maxRecordingAudioBytes = Int(
        (maxRecordingDurationMs / 1_000.0) * Double(sampleRateHz) * 2.0
    )
    private static let systemSampleIntervalMs: Double = 1_000.0
    private static let minimumAbsoluteMonotonicTimestampMs: Double = 10_000.0
    private static let absoluteTimestampSlackMs: Double = 1_000.0

    private struct RecorderState: Sendable {
        var activeSession: BenchmarkSession?
        var isStopping: Bool = false
        var latestCompletedSessionURL: URL?
    }

    public static var benchmarksRootURL: URL {
        if let documentsURL = FileManager.default.urls(
            for: .documentDirectory,
            in: .userDomainMask
        ).first {
            return documentsURL.appendingPathComponent("TabletopBenchmarks", isDirectory: true)
        }
        return FileManager.default.temporaryDirectory
            .appendingPathComponent("TabletopBenchmarks", isDirectory: true)
    }

    private let lock = OSAllocatedUnfairLock<RecorderState>(initialState: RecorderState())
    private let ioQueue = DispatchQueue(
        label: "ee.personal.khuu.tabletop-benchmark.io",
        qos: .utility
    )

    public init() {}

    public var isRecording: Bool {
        lock.withLock { state in
            state.activeSession != nil && !state.isStopping
        }
    }

    public var latestCompletedSessionURL: URL? {
        lock.withLock { $0.latestCompletedSessionURL }
    }

    /// Converts an absolute monotonic clock timestamp (ms since boot) into a session-relative
    /// timestamp starting at 0 ms for the active recording session. Returns 0 when not recording.
    public func relativeTimestampMs(fromMonotonicMs monotonicMs: Double) -> Double {
        guard monotonicMs.isFinite else { return 0 }
        return lock.withLock { state -> Double in
            guard !state.isStopping, let session = state.activeSession else { return 0 }
            return max(0, monotonicMs - session.sessionStartMonotonicMs)
        }
    }

    @discardableResult
    public func startSession(
        buildVersion: String,
        stageLabel: String,
        aecBackend: TabletopAecBackend,
        captureProfile: String,
        dspDelayMs: Double,
        sessionStartMonotonicMs: Double? = nil
    ) -> URL? {
        let now = Date()
        let sessionId = Self.makeSessionId(for: now)
        let directoryURL = Self.benchmarksRootURL
            .appendingPathComponent(sessionId, isDirectory: true)
        let resolvedSessionStartMonotonicMs = sessionStartMonotonicMs
            .flatMap { $0.isFinite ? $0 : nil }
            ?? (ProcessInfo.processInfo.systemUptime * 1000.0)
        let header = StageESessionHeader(
            schemaVersion: 1,
            sessionId: sessionId,
            recordedAt: Self.makeISO8601Timestamp(for: now),
            buildVersion: buildVersion,
            stageLabel: stageLabel,
            deviceModel: Self.deviceModelIdentifier(),
            iosVersion: Self.iosVersionString(),
            aecBackend: aecBackend,
            captureProfile: captureProfile,
            sampleRateHz: Self.sampleRateHz,
            dspDelayMs: dspDelayMs.isFinite ? dspDelayMs : nil,
            files: StageESessionFiles(
                processedWav: "processed.wav",
                postVpioRawWav: "postVpioRaw.wav",
                measurementRawWav: nil,
                ttsReferenceWav: "ttsReference.wav"
            )
        )
        let headerLine: String
        do {
            headerLine = try StageETelemetryEvent.sessionHeader(header).encodeJSONLine()
        } catch {
            Self.logger.error(
                "Failed to encode Stage E session header: \(String(describing: error), privacy: .public)"
            )
            return nil
        }

        return lock.withLock { state -> URL? in
            guard state.activeSession == nil, !state.isStopping else {
                Self.logger.notice("Tabletop benchmark recording is already active; ignoring start")
                return nil
            }
            let fileManager = FileManager.default
            do {
                try fileManager.createDirectory(
                    at: directoryURL,
                    withIntermediateDirectories: true
                )
            } catch {
                Self.logger.error(
                    "Failed to create Stage E session directory: \(String(describing: error), privacy: .public)"
                )
                return nil
            }

            let telemetryURL = directoryURL.appendingPathComponent("telemetry.jsonl")
            let headerData = Data((headerLine + "\n").utf8)
            guard fileManager.createFile(atPath: telemetryURL.path, contents: headerData),
                  let telemetryHandle = try? FileHandle(forWritingTo: telemetryURL) else {
                try? fileManager.removeItem(at: directoryURL)
                return nil
            }
            do {
                _ = try telemetryHandle.seekToEnd()
            } catch {
                try? telemetryHandle.close()
                try? fileManager.removeItem(at: directoryURL)
                return nil
            }

            var createdWriters: [StreamingWavWriter] = []
            func abortStart() -> URL? {
                for writer in createdWriters {
                    writer.cancel()
                }
                try? telemetryHandle.close()
                try? fileManager.removeItem(at: directoryURL)
                return nil
            }

            guard let processedWriter = StreamingWavWriter(
                url: directoryURL.appendingPathComponent("processed.wav"),
                sampleRate: Self.sampleRateHz,
                maxDataBytes: Self.maxRecordingAudioBytes
            ) else {
                return abortStart()
            }
            createdWriters.append(processedWriter)

            guard let postVpioRawWriter = StreamingWavWriter(
                url: directoryURL.appendingPathComponent("postVpioRaw.wav"),
                sampleRate: Self.sampleRateHz,
                maxDataBytes: Self.maxRecordingAudioBytes
            ) else {
                return abortStart()
            }
            createdWriters.append(postVpioRawWriter)

            guard let ttsReferenceWriter = StreamingWavWriter(
                url: directoryURL.appendingPathComponent("ttsReference.wav"),
                sampleRate: Self.sampleRateHz,
                maxDataBytes: Self.maxRecordingAudioBytes
            ) else {
                return abortStart()
            }
            createdWriters.append(ttsReferenceWriter)

            state.activeSession = BenchmarkSession(
                sessionId: sessionId,
                directoryURL: directoryURL,
                telemetryHandle: telemetryHandle,
                processedWav: processedWriter,
                postVpioRawWav: postVpioRawWriter,
                ttsReferenceWav: ttsReferenceWriter,
                sessionStartMonotonicMs: resolvedSessionStartMonotonicMs
            )
            return directoryURL
        }
    }

    @discardableResult
    public func stopSession() -> TabletopBenchmarkSessionInfo? {
        let sessionToStop: BenchmarkSession? = lock.withLock { state -> BenchmarkSession? in
            guard let activeSession = state.activeSession, !state.isStopping else { return nil }
            state.isStopping = true
            return activeSession
        }
        guard let session = sessionToStop else { return nil }
        var finalizedInfo: TabletopBenchmarkSessionInfo?
        ioQueue.sync {
            finalizedInfo = self.finalizeSessionOnIOQueue(session)
        }
        return finalizedInfo
    }

    public func recordAudioFrame(
        postVpioRawPCM16: Data,
        processedPCM16: Data,
        event: StageEAudioFrameEvent
    ) {
        guard let sessionId = activeSessionIdForRecording() else { return }
        ioQueue.async { [self] in
            guard let session = activeSessionOnIOQueue(matching: sessionId) else { return }
            session.processedWav.appendPCM16(processedPCM16)
            session.postVpioRawWav.appendPCM16(postVpioRawPCM16)
            session.frameCount += 1
            let normalized = Self.normalizedAudioFrameEvent(
                event,
                sessionStartMonotonicMs: session.sessionStartMonotonicMs
            )
            writeTelemetryOnIOQueue(.audioFrame(normalized), to: session)
        }
    }

    public func recordTtsAudioChunk(pcm16_24k: Data) {
        guard !pcm16_24k.isEmpty, let sessionId = activeSessionIdForRecording() else { return }
        ioQueue.async { [self] in
            guard let session = activeSessionOnIOQueue(matching: sessionId) else { return }
            let pcm16_16k = session.resampler.process(pcm16_24k)
            guard !pcm16_16k.isEmpty else { return }
            session.ttsReferenceWav.appendPCM16(pcm16_16k)
        }
    }

    public func recordTtsPlayout(_ event: StageETtsPlayoutEvent) {
        guard let sessionId = activeSessionIdForRecording() else { return }
        ioQueue.async { [self] in
            guard let session = activeSessionOnIOQueue(matching: sessionId) else { return }
            let normalized = Self.normalizedTtsPlayoutEvent(
                event,
                sessionStartMonotonicMs: session.sessionStartMonotonicMs
            )
            writeTelemetryOnIOQueue(.ttsPlayout(normalized), to: session)
        }
    }

    public func recordBargeInDuck(_ event: StageEBargeInDuckEvent) {
        guard let sessionId = activeSessionIdForRecording() else { return }
        ioQueue.async { [self] in
            guard let session = activeSessionOnIOQueue(matching: sessionId) else { return }
            let normalized = Self.normalizedBargeInDuckEvent(
                event,
                sessionStartMonotonicMs: session.sessionStartMonotonicMs
            )
            writeTelemetryOnIOQueue(.bargeInDuck(normalized), to: session)
        }
    }

    public func recordEchoShieldEvent(_ event: StageEEchoShieldEvent) {
        guard let sessionId = activeSessionIdForRecording() else { return }
        ioQueue.async { [self] in
            guard let session = activeSessionOnIOQueue(matching: sessionId) else { return }
            let normalized = Self.normalizedEchoShieldEvent(
                event,
                sessionStartMonotonicMs: session.sessionStartMonotonicMs
            )
            writeTelemetryOnIOQueue(.echoShieldEvent(normalized), to: session)
        }
    }

    public func sampleSystemMetricsIfDue(tsMs: Double) {
        guard tsMs.isFinite else { return }
        let dueSample: (sessionId: String, tsMs: Double)? = lock.withLock { state -> (String, Double)? in
            guard !state.isStopping, let session = state.activeSession else { return nil }
            let normalizedTsMs = Self.normalizedRelativeTimestampMs(
                tsMs,
                sessionStartMonotonicMs: session.sessionStartMonotonicMs
            )
            if let lastSampleTsMs = session.lastSystemSampleTsMs,
               normalizedTsMs - lastSampleTsMs < Self.systemSampleIntervalMs {
                return nil
            }
            session.lastSystemSampleTsMs = normalizedTsMs
            return (session.sessionId, normalizedTsMs)
        }
        guard let dueSample else { return }
        ioQueue.async { [self] in
            guard let session = activeSessionOnIOQueue(matching: dueSample.sessionId) else { return }
            let cpuPct = Self.currentProcessCPUPercent()
            let event = StageESystemSampleEvent(
                tsMs: dueSample.tsMs,
                cpuPct: cpuPct.isFinite ? max(0.0, cpuPct) : 0.0,
                thermalState: Self.currentThermalState()
            )
            writeTelemetryOnIOQueue(.systemSample(event), to: session)
        }
    }

    // MARK: - Timestamp Normalization

    private static func normalizedRelativeTimestampMs(
        _ tsMs: Double,
        sessionStartMonotonicMs: Double
    ) -> Double {
        guard tsMs.isFinite else { return 0 }
        if sessionStartMonotonicMs > Self.minimumAbsoluteMonotonicTimestampMs,
           tsMs >= sessionStartMonotonicMs - Self.absoluteTimestampSlackMs {
            return max(0, tsMs - sessionStartMonotonicMs)
        }
        // Relative test/legacy timestamps remain unchanged, and are clamped non-negative.
        return max(0, tsMs)
    }

    private static func normalizedAudioFrameEvent(
        _ event: StageEAudioFrameEvent,
        sessionStartMonotonicMs: Double
    ) -> StageEAudioFrameEvent {
        StageEAudioFrameEvent(
            type: event.type,
            seq: event.seq,
            tsMs: normalizedRelativeTimestampMs(
                event.tsMs,
                sessionStartMonotonicMs: sessionStartMonotonicMs
            ),
            rms: event.rms,
            medRms: event.medRms,
            sileroProb: event.sileroProb,
            levelerGainDb: event.levelerGainDb,
            isPlaybackActive: event.isPlaybackActive,
            isVpioConverged: event.isVpioConverged,
            isImpulseClamped: event.isImpulseClamped
        )
    }

    private static func normalizedTtsPlayoutEvent(
        _ event: StageETtsPlayoutEvent,
        sessionStartMonotonicMs: Double
    ) -> StageETtsPlayoutEvent {
        StageETtsPlayoutEvent(
            type: event.type,
            turnId: event.turnId,
            ttsText: event.ttsText,
            startedAtMs: normalizedRelativeTimestampMs(
                event.startedAtMs,
                sessionStartMonotonicMs: sessionStartMonotonicMs
            ),
            endedAtMs: normalizedRelativeTimestampMs(
                event.endedAtMs,
                sessionStartMonotonicMs: sessionStartMonotonicMs
            ),
            isQuietRoomSingleTalk: event.isQuietRoomSingleTalk,
            adaptationWindowMs: event.adaptationWindowMs,
            measureWindowMs: event.measureWindowMs,
            phantomSttTokens: event.phantomSttTokens
        )
    }

    private static func normalizedBargeInDuckEvent(
        _ event: StageEBargeInDuckEvent,
        sessionStartMonotonicMs: Double
    ) -> StageEBargeInDuckEvent {
        StageEBargeInDuckEvent(
            type: event.type,
            turnId: event.turnId,
            speechOnsetMs: normalizedRelativeTimestampMs(
                event.speechOnsetMs,
                sessionStartMonotonicMs: sessionStartMonotonicMs
            ),
            duckAppliedMs: normalizedRelativeTimestampMs(
                event.duckAppliedMs,
                sessionStartMonotonicMs: sessionStartMonotonicMs
            ),
            latencyMs: event.latencyMs,
            tier: event.tier
        )
    }

    private static func normalizedEchoShieldEvent(
        _ event: StageEEchoShieldEvent,
        sessionStartMonotonicMs: Double
    ) -> StageEEchoShieldEvent {
        StageEEchoShieldEvent(
            type: event.type,
            tsMs: normalizedRelativeTimestampMs(
                event.tsMs,
                sessionStartMonotonicMs: sessionStartMonotonicMs
            ),
            turnId: event.turnId,
            halfDuplexFallbackEngaged: event.halfDuplexFallbackEngaged,
            reason: event.reason
        )
    }

    // MARK: - Session Lifecycle Helpers

    private func finalizeSessionOnIOQueue(
        _ session: BenchmarkSession
    ) -> TabletopBenchmarkSessionInfo? {
        session.processedWav.finalize()
        session.postVpioRawWav.finalize()
        session.ttsReferenceWav.finalize()
        try? session.telemetryHandle.synchronize()
        try? session.telemetryHandle.close()

        let durationMs = Double(session.processedWav.byteCount)
            / (Double(Self.sampleRateHz) * 2.0)
            * 1_000.0
        let info = TabletopBenchmarkSessionInfo(
            sessionId: session.sessionId,
            directoryURL: session.directoryURL,
            frameCount: session.frameCount,
            durationMs: durationMs.isFinite ? max(0.0, durationMs) : 0.0
        )
        lock.withLock { state in
            state.isStopping = false
            state.latestCompletedSessionURL = session.directoryURL
            if state.activeSession === session {
                state.activeSession = nil
            }
        }
        return info
    }

    private func activeSessionIdForRecording() -> String? {
        lock.withLock { state -> String? in
            guard !state.isStopping, let session = state.activeSession else { return nil }
            return session.sessionId
        }
    }

    private func activeSessionOnIOQueue(matching sessionId: String) -> BenchmarkSession? {
        lock.withLock { state -> BenchmarkSession? in
            guard let session = state.activeSession, session.sessionId == sessionId else {
                return nil
            }
            return session
        }
    }

    private func writeTelemetryOnIOQueue(
        _ event: StageETelemetryEvent,
        to session: BenchmarkSession
    ) {
        let line: String
        do {
            line = try event.encodeJSONLine()
        } catch {
            Self.logger.error(
                "Dropping invalid Stage E telemetry event: \(String(describing: error), privacy: .public)"
            )
            return
        }
        guard let data = (line + "\n").data(using: .utf8) else { return }
        do {
            try session.telemetryHandle.write(contentsOf: data)
        } catch {
            Self.logger.error(
                "Stage E telemetry write failed: \(String(describing: error), privacy: .public)"
            )
        }
    }

    // MARK: - Environment Metadata

    private static func makeSessionId(for date: Date) -> String {
        let millis = Int64((date.timeIntervalSince1970 * 1_000.0).rounded())
        let suffix = UUID().uuidString
            .replacingOccurrences(of: "-", with: "")
            .prefix(8)
            .lowercased()
        return "session-\(millis)-\(suffix)"
    }

    private static func makeISO8601Timestamp(for date: Date) -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter.string(from: date)
    }

    private static func deviceModelIdentifier() -> String? {
        if let simulatorModel = ProcessInfo.processInfo.environment["SIMULATOR_MODEL_IDENTIFIER"],
           !simulatorModel.isEmpty {
            return simulatorModel
        }
        var size = 0
        guard sysctlbyname("hw.machine", nil, &size, nil, 0) == 0, size > 1 else {
            return nil
        }
        var buffer = [UInt8](repeating: 0, count: size)
        let result = buffer.withUnsafeMutableBytes { rawBuffer -> Int32 in
            sysctlbyname("hw.machine", rawBuffer.baseAddress, &size, nil, 0)
        }
        guard result == 0 else { return nil }
        let utf8Bytes = buffer.prefix { $0 != 0 }
        return String(decoding: utf8Bytes, as: UTF8.self)
    }

    private static func iosVersionString() -> String {
        let version = ProcessInfo.processInfo.operatingSystemVersion
        return "\(version.majorVersion).\(version.minorVersion).\(version.patchVersion)"
    }

    private static func currentThermalState() -> TabletopThermalState {
        switch ProcessInfo.processInfo.thermalState {
        case .nominal:
            return .nominal
        case .fair:
            return .fair
        case .serious:
            return .serious
        case .critical:
            return .critical
        @unknown default:
            return .nominal
        }
    }

    // MARK: - Mach Process CPU Sampling

    private static func currentProcessCPUPercent() -> Double {
        var threadList: thread_act_array_t?
        var threadCount: mach_msg_type_number_t = 0
        let task = mach_task_self_
        let result = task_threads(task, &threadList, &threadCount)
        guard result == KERN_SUCCESS, let threads = threadList else { return 0.0 }
        let threadListSize = vm_size_t(Int(threadCount) * MemoryLayout<thread_t>.stride)
        defer {
            _ = vm_deallocate(task, vm_address_t(bitPattern: threads), threadListSize)
        }

        let basicInfoCount = mach_msg_type_number_t(
            MemoryLayout<thread_basic_info_data_t>.size / MemoryLayout<natural_t>.size
        )
        var totalCPUUsage: Double = 0.0
        for index in 0..<Int(threadCount) {
            let thread = threads[index]
            var info = thread_basic_info_data_t()
            var count = basicInfoCount
            let infoResult = withUnsafeMutablePointer(to: &info) { infoPointer in
                infoPointer.withMemoryRebound(
                    to: integer_t.self,
                    capacity: Int(count)
                ) { intPointer in
                    thread_info(
                        thread,
                        thread_flavor_t(THREAD_BASIC_INFO),
                        intPointer,
                        &count
                    )
                }
            }
            if infoResult == KERN_SUCCESS {
                totalCPUUsage += Double(info.cpu_usage)
            }
            _ = mach_port_deallocate(task, thread)
        }
        guard TH_USAGE_SCALE > 0 else { return 0.0 }
        return (totalCPUUsage / Double(TH_USAGE_SCALE)) * 100.0
    }
}

// MARK: - Internal Session State

private final class BenchmarkSession: @unchecked Sendable {
    let sessionId: String
    let directoryURL: URL
    let telemetryHandle: FileHandle
    let processedWav: StreamingWavWriter
    let postVpioRawWav: StreamingWavWriter
    let ttsReferenceWav: StreamingWavWriter
    let sessionStartMonotonicMs: Double
    var frameCount: Int = 0
    var lastSystemSampleTsMs: Double?
    var resampler = Linear24kTo16kResampler()

    init(
        sessionId: String,
        directoryURL: URL,
        telemetryHandle: FileHandle,
        processedWav: StreamingWavWriter,
        postVpioRawWav: StreamingWavWriter,
        ttsReferenceWav: StreamingWavWriter,
        sessionStartMonotonicMs: Double
    ) {
        self.sessionId = sessionId
        self.directoryURL = directoryURL
        self.telemetryHandle = telemetryHandle
        self.processedWav = processedWav
        self.postVpioRawWav = postVpioRawWav
        self.ttsReferenceWav = ttsReferenceWav
        self.sessionStartMonotonicMs = sessionStartMonotonicMs
    }
}

private struct Linear24kTo16kResampler: Sendable {
    private var pendingSamples: [Int16] = []
    private var nextOutputHalfSampleOffset: Int = 0

    mutating func process(_ pcm16_24k: Data) -> Data {
        let sampleCount = pcm16_24k.count / 2
        guard sampleCount > 0 else { return Data() }

        var buffer = pendingSamples
        buffer.reserveCapacity(pendingSamples.count + sampleCount)
        pcm16_24k.withUnsafeBytes { rawBuffer in
            for index in 0..<sampleCount {
                let rawSample = rawBuffer.loadUnaligned(
                    fromByteOffset: index * 2,
                    as: Int16.self
                )
                buffer.append(Int16(littleEndian: rawSample))
            }
        }

        var outputSamples: [Int16] = []
        outputSamples.reserveCapacity((sampleCount * 2) / 3 + 1)
        var halfOffset = nextOutputHalfSampleOffset
        while true {
            let index = halfOffset / 2
            if halfOffset % 2 == 0 {
                guard index < buffer.count else { break }
                outputSamples.append(buffer[index])
            } else {
                guard index + 1 < buffer.count else { break }
                let averaged = (Int32(buffer[index]) + Int32(buffer[index + 1])) / 2
                outputSamples.append(Int16(clamping: averaged))
            }
            halfOffset += 3
        }

        let consumed = min(buffer.count, halfOffset / 2)
        if consumed > 0 {
            buffer.removeFirst(consumed)
        }
        nextOutputHalfSampleOffset = halfOffset % 2
        pendingSamples = buffer

        var outputData = Data(capacity: outputSamples.count * 2)
        for sample in outputSamples {
            var littleEndian = sample.littleEndian
            withUnsafeBytes(of: &littleEndian) { bytes in
                outputData.append(contentsOf: bytes)
            }
        }
        return outputData
    }
}

private final class StreamingWavWriter: @unchecked Sendable {
    private static let logger = Logger(
        subsystem: "ee.personal.khuu",
        category: "TabletopBenchmarkRecorder.WAV"
    )
    private static let headerByteCount = 44

    private let url: URL
    private let sampleRate: Int
    private let maxDataBytes: Int
    private var handle: FileHandle?
    private var dataByteCount: Int = 0
    private var isFinalized: Bool = false
    private var didLogCapReached: Bool = false

    var byteCount: Int { dataByteCount }

    init?(url: URL, sampleRate: Int, maxDataBytes: Int) {
        self.url = url
        self.sampleRate = sampleRate
        self.maxDataBytes = max(0, maxDataBytes - (maxDataBytes % 2))
        let header = Self.makeHeader(
            dataByteCount: 0,
            sampleRate: sampleRate,
            channels: 1
        )
        guard FileManager.default.createFile(atPath: url.path, contents: header) else {
            return nil
        }
        guard let handle = try? FileHandle(forWritingTo: url) else {
            try? FileManager.default.removeItem(at: url)
            return nil
        }
        do {
            _ = try handle.seekToEnd()
        } catch {
            try? handle.close()
            try? FileManager.default.removeItem(at: url)
            return nil
        }
        self.handle = handle
    }

    func appendPCM16(_ data: Data) {
        guard !isFinalized, let handle else { return }
        let evenInputByteCount = data.count - (data.count % 2)
        guard evenInputByteCount > 0 else { return }
        let availableBytes = max(0, maxDataBytes - dataByteCount)
        let writableByteCount = min(evenInputByteCount, availableBytes)
        guard writableByteCount > 0 else {
            logCapReachedIfNeeded()
            return
        }
        let payload = Data(data.prefix(writableByteCount))
        do {
            try handle.write(contentsOf: payload)
            dataByteCount += payload.count
            if writableByteCount < evenInputByteCount || dataByteCount >= maxDataBytes {
                logCapReachedIfNeeded()
            }
        } catch {
            Self.logger.error(
                "Stage E WAV write failed for \(self.url.lastPathComponent, privacy: .public): \(String(describing: error), privacy: .public)"
            )
        }
    }

    func finalize() {
        guard !isFinalized else { return }
        isFinalized = true
        guard let handle else { return }
        let header = Self.makeHeader(
            dataByteCount: dataByteCount,
            sampleRate: sampleRate,
            channels: 1
        )
        do {
            try handle.seek(toOffset: 0)
            try handle.write(contentsOf: header)
            try handle.synchronize()
            try handle.close()
        } catch {
            Self.logger.error(
                "Stage E WAV finalize failed for \(self.url.lastPathComponent, privacy: .public): \(String(describing: error), privacy: .public)"
            )
            try? handle.close()
        }
        self.handle = nil
    }

    func cancel() {
        guard !isFinalized else { return }
        isFinalized = true
        try? handle?.close()
        handle = nil
    }

    private func logCapReachedIfNeeded() {
        guard !didLogCapReached else { return }
        didLogCapReached = true
        Self.logger.warning(
            "Stage E WAV cap reached for \(self.url.lastPathComponent, privacy: .public) at \(self.dataByteCount) bytes; dropping further audio"
        )
    }

    private static func makeHeader(
        dataByteCount: Int,
        sampleRate: Int,
        channels: Int
    ) -> Data {
        var bytes = [UInt8](repeating: 0, count: headerByteCount)
        writeASCII("RIFF", at: 0, into: &bytes)
        writeUInt32LE(UInt32(36 + dataByteCount), at: 4, into: &bytes)
        writeASCII("WAVE", at: 8, into: &bytes)
        writeASCII("fmt ", at: 12, into: &bytes)
        writeUInt32LE(16, at: 16, into: &bytes)
        writeUInt16LE(1, at: 20, into: &bytes)
        writeUInt16LE(UInt16(channels), at: 22, into: &bytes)
        writeUInt32LE(UInt32(sampleRate), at: 24, into: &bytes)
        writeUInt32LE(UInt32(sampleRate * channels * 2), at: 28, into: &bytes)
        writeUInt16LE(UInt16(channels * 2), at: 32, into: &bytes)
        writeUInt16LE(16, at: 34, into: &bytes)
        writeASCII("data", at: 36, into: &bytes)
        writeUInt32LE(UInt32(dataByteCount), at: 40, into: &bytes)
        return Data(bytes)
    }

    private static func writeASCII(
        _ string: String,
        at offset: Int,
        into bytes: inout [UInt8]
    ) {
        for (index, byte) in string.utf8.enumerated() {
            bytes[offset + index] = byte
        }
    }

    private static func writeUInt32LE(
        _ value: UInt32,
        at offset: Int,
        into bytes: inout [UInt8]
    ) {
        bytes[offset] = UInt8(truncatingIfNeeded: value)
        bytes[offset + 1] = UInt8(truncatingIfNeeded: value >> 8)
        bytes[offset + 2] = UInt8(truncatingIfNeeded: value >> 16)
        bytes[offset + 3] = UInt8(truncatingIfNeeded: value >> 24)
    }

    private static func writeUInt16LE(
        _ value: UInt16,
        at offset: Int,
        into bytes: inout [UInt8]
    ) {
        bytes[offset] = UInt8(truncatingIfNeeded: value)
        bytes[offset + 1] = UInt8(truncatingIfNeeded: value >> 8)
    }
}
