import Foundation

/// Health snapshot for the pre-ready manual/auto handshake buffer.
public struct ManualHandshakeHealth: Sendable, Equatable {
    public let mode: String?
    public let isReady: Bool
    public let handshakeInProgress: Bool
    public let bufferedFrames: Int
    public let bufferedBytes: Int
    public let maxBufferedFrames: Int
    public let maxBufferedBytes: Int
    public let droppedFrames: Int
    public let droppedBytes: Int
    public let malformedFramesDropped: Int
    public let coalescedChunksSent: Int

    public init(
        mode: String? = nil,
        isReady: Bool = false,
        handshakeInProgress: Bool = false,
        bufferedFrames: Int = 0,
        bufferedBytes: Int = 0,
        maxBufferedFrames: Int = 0,
        maxBufferedBytes: Int = 0,
        droppedFrames: Int = 0,
        droppedBytes: Int = 0,
        malformedFramesDropped: Int = 0,
        coalescedChunksSent: Int = 0
    ) {
        self.mode = mode
        self.isReady = isReady
        self.handshakeInProgress = handshakeInProgress
        self.bufferedFrames = max(0, bufferedFrames)
        self.bufferedBytes = max(0, bufferedBytes)
        self.maxBufferedFrames = max(0, maxBufferedFrames)
        self.maxBufferedBytes = max(0, maxBufferedBytes)
        self.droppedFrames = max(0, droppedFrames)
        self.droppedBytes = max(0, droppedBytes)
        self.malformedFramesDropped = max(0, malformedFramesDropped)
        self.coalescedChunksSent = max(0, coalescedChunksSent)
    }
}

/// Thread-safe bridge coordinating manual/auto turn audio buffering before WebSocket `ready`.
public final class ManualHandshakeBuffer: @unchecked Sendable {
    private enum BufferedPCMFrame: Sendable {
        case base64(String)
        case raw(Data)
    }

    private struct State {
        var mode: String?
        var isReady: Bool = false
        var handshakeInProgress: Bool = false
        var generation: UInt64 = 0
        var bufferedFrames: [BufferedPCMFrame] = []
        var bufferedBytes: Int = 0
        var droppedFrames: Int = 0
        var droppedBytes: Int = 0
        var malformedFramesDropped: Int = 0
        var coalescedChunksSent: Int = 0
    }

    private static let autoMaxBufferedFrames = 200
    private static let autoReconnectMaxBufferedFrames = 75
    private static let manualMaxBufferedFrames = 250
    private static let autoMaxBufferedBytes = 180_000
    private static let autoReconnectMaxBufferedBytes = 54_000
    private static let manualMaxBufferedBytes = 640_000
    private static let coalesceMaxBytes = 6_400

    private let lock = KhuuStateLock(initialState: State())

    public init() {}

    private static func maxBufferedFrames(for mode: String?) -> Int {
        switch mode {
        case "auto": return autoMaxBufferedFrames
        case "auto-reconnect": return autoReconnectMaxBufferedFrames
        default: return manualMaxBufferedFrames
        }
    }

    private static func maxBufferedBytes(for mode: String?) -> Int {
        switch mode {
        case "auto": return autoMaxBufferedBytes
        case "auto-reconnect": return autoReconnectMaxBufferedBytes
        default: return manualMaxBufferedBytes
        }
    }

    /// Estimates decoded PCM byte length without allocating a full Data buffer.
    private static func estimatedDecodedBytes(_ base64: String) -> Int {
        ManualTurnResilience.estimateBase64DecodedByteCount(base64)
    }

    private struct CoalesceResult {
        var chunks: [String]
        var malformedFrames: Int
        var trimmedBytes: Int
    }

    private struct RawCoalesceResult {
        var chunks: [Data]
        var malformedFrames: Int
        var trimmedBytes: Int
    }

    private struct AlignedCoalesceSlices {
        var slices: [Data]
        var trimmedBytes: Int
    }

    private enum DrainBatch {
        case base64([String])
        case raw([Data])
    }

    private static func byteCount(of frame: BufferedPCMFrame) -> Int {
        switch frame {
        case .base64(let value): return estimatedDecodedBytes(value)
        case .raw(let data): return data.count
        }
    }

    private static func alignedCoalesceSlices(
        _ combined: Data,
        maxBytes: Int
    ) -> AlignedCoalesceSlices {
        let evenCount = combined.count - (combined.count % 2)
        let trimmedBytes = combined.count - evenCount
        guard evenCount > 0 else {
            return AlignedCoalesceSlices(slices: [], trimmedBytes: combined.count)
        }
        let alignedMax = max(2, maxBytes - (maxBytes % 2))
        var slices: [Data] = []
        var offset = 0
        while offset < evenCount {
            let end = min(evenCount, offset + alignedMax)
            slices.append(combined.subdata(in: offset..<end))
            offset = end
        }
        return AlignedCoalesceSlices(slices: slices, trimmedBytes: trimmedBytes)
    }

    private static func coalesceFrames(
        _ frames: [String],
        maxBytes: Int = ManualHandshakeBuffer.coalesceMaxBytes
    ) -> CoalesceResult {
        guard !frames.isEmpty else {
            return CoalesceResult(chunks: [], malformedFrames: 0, trimmedBytes: 0)
        }
        var combined = Data()
        var malformedFrames = 0
        for frame in frames {
            if let data = Data(base64Encoded: frame), !data.isEmpty {
                combined.append(data)
            } else {
                malformedFrames += 1
            }
        }
        let aligned = alignedCoalesceSlices(combined, maxBytes: maxBytes)
        return CoalesceResult(
            chunks: aligned.slices.map { $0.base64EncodedString() },
            malformedFrames: malformedFrames,
            trimmedBytes: aligned.trimmedBytes
        )
    }

    private static func coalesceRawFrames(
        _ frames: [Data],
        maxBytes: Int = ManualHandshakeBuffer.coalesceMaxBytes
    ) -> RawCoalesceResult {
        guard !frames.isEmpty else {
            return RawCoalesceResult(chunks: [], malformedFrames: 0, trimmedBytes: 0)
        }
        var combined = Data()
        var malformedFrames = 0
        for frame in frames {
            if !frame.isEmpty {
                combined.append(frame)
            } else {
                malformedFrames += 1
            }
        }
        let aligned = alignedCoalesceSlices(combined, maxBytes: maxBytes)
        return RawCoalesceResult(
            chunks: aligned.slices,
            malformedFrames: malformedFrames,
            trimmedBytes: aligned.trimmedBytes
        )
    }

    public func reset(mode: String?) {
        lock.withLock { state in
            state.generation &+= 1
            state.mode = mode
            state.isReady = false
            state.handshakeInProgress = false
            state.bufferedFrames.removeAll(keepingCapacity: false)
            state.bufferedBytes = 0
            state.droppedFrames = 0
            state.droppedBytes = 0
            state.malformedFramesDropped = 0
            state.coalescedChunksSent = 0
        }
    }

    public func isReady() -> Bool {
        lock.withLock { $0.isReady }
    }

    public func health() -> ManualHandshakeHealth {
        lock.withLock { state in
            ManualHandshakeHealth(
                mode: state.mode,
                isReady: state.isReady,
                handshakeInProgress: state.handshakeInProgress,
                bufferedFrames: state.bufferedFrames.count,
                bufferedBytes: state.bufferedBytes,
                maxBufferedFrames: Self.maxBufferedFrames(for: state.mode),
                maxBufferedBytes: Self.maxBufferedBytes(for: state.mode),
                droppedFrames: state.droppedFrames,
                droppedBytes: state.droppedBytes,
                malformedFramesDropped: state.malformedFramesDropped,
                coalescedChunksSent: state.coalescedChunksSent
            )
        }
    }

    private static func acceptsPreReadyAudioMode(_ mode: String?) -> Bool {
        mode == "manual" || mode == "auto" || mode == "auto-reconnect"
    }

    private static func bufferPreReadyFrames<Element: Collection>(
        _ frames: [Element],
        state: inout State,
        frameCap: Int,
        byteCap: Int,
        makeFrame: (Element) -> BufferedPCMFrame,
        estimatedBytes: (Element) -> Int
    ) {
        for frame in frames where !frame.isEmpty {
            let frameBytes = estimatedBytes(frame)
            state.bufferedFrames.append(makeFrame(frame))
            state.bufferedBytes += frameBytes
            // Keep the newest pre-ready audio (evict oldest) so a slow ready/reconnect
            // never clips the current utterance while replaying stale opening audio.
            while state.bufferedFrames.count > frameCap
                || (state.bufferedBytes > byteCap && state.bufferedFrames.count > 1) {
                let removed = state.bufferedFrames.removeFirst()
                let removedBytes = Self.byteCount(of: removed)
                state.bufferedBytes = max(0, state.bufferedBytes - removedBytes)
                state.droppedFrames += 1
                state.droppedBytes += removedBytes
            }
        }
    }

    /// Returns frames that should be sent immediately over WS (empty when buffered pre-ready).
    public func acceptCapturedFrames(_ frames: [String]) -> [String] {
        lock.withLock { state in
            guard Self.acceptsPreReadyAudioMode(state.mode), !state.isReady else {
                return frames
            }
            Self.bufferPreReadyFrames(
                frames,
                state: &state,
                frameCap: Self.maxBufferedFrames(for: state.mode),
                byteCap: Self.maxBufferedBytes(for: state.mode),
                makeFrame: { .base64($0) },
                estimatedBytes: { Self.estimatedDecodedBytes($0) }
            )
            return []
        }
    }

    /// Raw PCM16LE pre-ready buffering: returns frames immediately once ready, otherwise
    /// retains them without Base64 encode/decode churn.
    public func acceptCapturedPCM16Frames(_ frames: [Data]) -> [Data] {
        lock.withLock { state in
            guard Self.acceptsPreReadyAudioMode(state.mode), !state.isReady else {
                return frames
            }
            Self.bufferPreReadyFrames(
                frames,
                state: &state,
                frameCap: Self.maxBufferedFrames(for: state.mode),
                byteCap: Self.maxBufferedBytes(for: state.mode),
                makeFrame: { .raw($0) },
                estimatedBytes: { $0.count }
            )
            return []
        }
    }

    /// Drains buffered frames into coalesced contiguous payload batches. Caller holds lock.
    private static func takeBatchesLocked(_ state: inout State) -> [DrainBatch] {
        guard !state.bufferedFrames.isEmpty else {
            state.bufferedBytes = 0
            return []
        }
        let entries = state.bufferedFrames
        state.bufferedFrames.removeAll(keepingCapacity: false)
        state.bufferedBytes = 0
        var batches: [DrainBatch] = []
        var index = 0
        while index < entries.count {
            switch entries[index] {
            case .base64(let first):
                var run: [String] = [first]
                index += 1
                while index < entries.count, case .base64(let next) = entries[index] {
                    run.append(next)
                    index += 1
                }
                let result = coalesceFrames(run)
                state.malformedFramesDropped += result.malformedFrames
                state.droppedBytes += result.trimmedBytes
                state.coalescedChunksSent += result.chunks.count
                batches.append(.base64(result.chunks))
            case .raw(let first):
                var run: [Data] = [first]
                index += 1
                while index < entries.count, case .raw(let next) = entries[index] {
                    run.append(next)
                    index += 1
                }
                let result = coalesceRawFrames(run)
                state.malformedFramesDropped += result.malformedFrames
                state.droppedBytes += result.trimmedBytes
                state.coalescedChunksSent += result.chunks.count
                batches.append(.raw(result.chunks))
            }
        }
        return batches
    }

    private func dispatchDrainBatches(
        _ batches: [DrainBatch],
        generation: UInt64,
        sendBase64: ([String]) -> Void,
        sendPCM16: ([Data]) -> Void
    ) -> Bool {
        for batch in batches {
            guard isDrainCurrent(generation) else { return false }
            switch batch {
            case .base64(let chunks): sendBase64(chunks)
            case .raw(let chunks): sendPCM16(chunks)
            }
        }
        return isDrainCurrent(generation)
    }

    private func isDrainCurrent(_ generation: UInt64) -> Bool {
        lock.withLock { state in
            state.generation == generation && state.handshakeInProgress
        }
    }

    private func drainReadyPayloads(
        deliverControl: () -> Void,
        sendBase64: ([String]) -> Void,
        sendPCM16: ([Data]) -> Void
    ) {
        var initialBatches: [DrainBatch]?
        var drainGeneration: UInt64 = 0
        lock.withLock { state in
            guard !state.isReady, !state.handshakeInProgress else { return }
            state.handshakeInProgress = true
            drainGeneration = state.generation
            initialBatches = Self.takeBatchesLocked(&state)
        }
        guard let initialBatches else { return }

        // A reentrant/concurrent reset starts a new generation and must prevent this
        // drain from delivering stale control/audio or marking the new generation ready.
        guard isDrainCurrent(drainGeneration) else { return }
        deliverControl()
        guard isDrainCurrent(drainGeneration) else { return }
        if initialBatches.isEmpty {
            sendBase64([])
        } else if !dispatchDrainBatches(
            initialBatches,
            generation: drainGeneration,
            sendBase64: sendBase64,
            sendPCM16: sendPCM16
        ) {
            return
        }

        while isDrainCurrent(drainGeneration) {
            var nextBatches: [DrainBatch]?
            var becameReady = false
            lock.withLock { state in
                guard state.generation == drainGeneration, state.handshakeInProgress else { return }
                if state.bufferedFrames.isEmpty {
                    state.handshakeInProgress = false
                    state.isReady = true
                    becameReady = true
                    return
                }
                nextBatches = Self.takeBatchesLocked(&state)
            }
            if becameReady { return }
            guard let nextBatches else { return }
            guard dispatchDrainBatches(
                nextBatches,
                generation: drainGeneration,
                sendBase64: sendBase64,
                sendPCM16: sendPCM16
            ) else {
                return
            }
        }
    }

    /// Delivers control + coalesced pre-ready audio while preventing live frames from
    /// overtaking the handshake queue. Callbacks run outside the lock; any frames accepted
    /// reentrantly/concurrently during callbacks are buffered and drained before ready.
    public func markReadyAndDrain(
        deliverControl: () -> Void,
        sendAudio: ([String]) -> Void
    ) {
        drainReadyPayloads(
            deliverControl: deliverControl,
            sendBase64: sendAudio,
            sendPCM16: { chunks in
                sendAudio(chunks.map { $0.base64EncodedString() })
            }
        )
    }

    /// Raw PCM16LE drain: coalesced raw chunks go straight to `sendAudio` (zero Base64 work
    /// when the pre-ready buffer only contains raw frames).
    public func markReadyAndDrainPCM16(
        deliverControl: () -> Void,
        sendAudio: ([Data]) -> Void
    ) {
        drainReadyPayloads(
            deliverControl: deliverControl,
            sendBase64: { chunks in
                sendAudio(chunks.compactMap { Data(base64Encoded: $0) })
            },
            sendPCM16: sendAudio
        )
    }

    /// Dual-payload drain preserving FIFO order across legacy Base64 and raw PCM16 buffers.
    public func markReadyAndDrainPayloads(
        deliverControl: () -> Void,
        sendAudioBase64: ([String]) -> Void,
        sendAudioPCM16: ([Data]) -> Void
    ) {
        drainReadyPayloads(
            deliverControl: deliverControl,
            sendBase64: sendAudioBase64,
            sendPCM16: sendAudioPCM16
        )
    }
}

/// Metadata for one outbound WebSocket frame buffered during a transient reconnect window.
public struct BufferedOutboundFrame: Sendable, Equatable {
    public let payload: String
    public let binaryPayload: Data?
    public let isAudio: Bool
    public let isTurnBoundary: Bool
    public let byteCount: Int
    public let durationMs: Double
    public let sequence: UInt64

    public init(
        payload: String,
        isAudio: Bool,
        isTurnBoundary: Bool = false,
        byteCount: Int? = nil,
        durationMs: Double = 0,
        sequence: UInt64 = 0,
        binaryPayload: Data? = nil
    ) {
        self.payload = payload
        self.binaryPayload = binaryPayload
        self.isAudio = isAudio
        self.isTurnBoundary = isTurnBoundary
        let defaultByteCount = binaryPayload?.count ?? payload.utf8.count
        self.byteCount = max(0, byteCount ?? defaultByteCount)
        self.durationMs = (durationMs.isFinite && durationMs > 0) ? durationMs : 0
        self.sequence = sequence
    }

    /// Label-order convenience matching `payload, binaryPayload, isAudio` call sites.
    public init(
        payload: String,
        binaryPayload: Data?,
        isAudio: Bool,
        isTurnBoundary: Bool = false,
        byteCount: Int? = nil,
        durationMs: Double = 0,
        sequence: UInt64 = 0
    ) {
        self.init(
            payload: payload,
            isAudio: isAudio,
            isTurnBoundary: isTurnBoundary,
            byteCount: byteCount,
            durationMs: durationMs,
            sequence: sequence,
            binaryPayload: binaryPayload
        )
    }
}

/// Health and cumulative drop counters for `BoundedOutboundRingBuffer`.
public struct OutboundBufferHealth: Sendable, Equatable {
    public let bufferedFrames: Int
    public let bufferedAudioFrames: Int
    public let bufferedControlFrames: Int
    public let bufferedBytes: Int
    public let bufferedDurationMs: Double
    public let maxFrames: Int
    public let maxBytes: Int
    public let maxDurationMs: Double
    public let droppedFrames: Int
    public let droppedBytes: Int
    public let droppedDurationMs: Double
    public let isOverflowed: Bool

    public static let empty = OutboundBufferHealth()

    public init(
        bufferedFrames: Int = 0,
        bufferedAudioFrames: Int = 0,
        bufferedControlFrames: Int = 0,
        bufferedBytes: Int = 0,
        bufferedDurationMs: Double = 0,
        maxFrames: Int = 0,
        maxBytes: Int = 0,
        maxDurationMs: Double = 0,
        droppedFrames: Int = 0,
        droppedBytes: Int = 0,
        droppedDurationMs: Double = 0,
        isOverflowed: Bool = false
    ) {
        self.bufferedFrames = max(0, bufferedFrames)
        self.bufferedAudioFrames = max(0, bufferedAudioFrames)
        self.bufferedControlFrames = max(0, bufferedControlFrames)
        self.bufferedBytes = max(0, bufferedBytes)
        self.bufferedDurationMs = bufferedDurationMs.isFinite ? max(0, bufferedDurationMs) : 0
        self.maxFrames = max(0, maxFrames)
        self.maxBytes = max(0, maxBytes)
        self.maxDurationMs = maxDurationMs.isFinite ? max(0, maxDurationMs) : 0
        self.droppedFrames = max(0, droppedFrames)
        self.droppedBytes = max(0, droppedBytes)
        self.droppedDurationMs = droppedDurationMs.isFinite ? max(0, droppedDurationMs) : 0
        self.isOverflowed = isOverflowed
    }
}

/// Strictly bounded FIFO buffer for in-flight PCM audio and manual turn boundaries while a
/// Live WebSocket reconnects. Capacity is capped by frames, bytes, and audio duration; audio
/// frames are evicted oldest-first, and control/turn-boundary frames stay ordered and are
/// only evicted when the total frame cap is exceeded or byte/duration pressure persists with
/// no audio frame left to evict.
public struct BoundedOutboundRingBuffer: Sendable, Equatable {
    public static let defaultMaxFrames = ManualTurnResilience.reconnectAudioMaxFrames
    public static let defaultMaxBytes = ManualTurnResilience.reconnectAudioMaxBytes
    public static let defaultMaxDurationMs = ManualTurnResilience.reconnectAudioMaxDurationMs

    public let maxFrames: Int
    public let maxBytes: Int
    public let maxDurationMs: Double

    private var storage: [BufferedOutboundFrame] = []
    private var head: Int = 0
    private var bufferedBytes: Int = 0
    private var bufferedDurationMs: Double = 0
    private var droppedFrames: Int = 0
    private var droppedBytes: Int = 0
    private var droppedDurationMs: Double = 0
    private var overflowed: Bool = false

    public init(
        maxFrames: Int = BoundedOutboundRingBuffer.defaultMaxFrames,
        maxBytes: Int = BoundedOutboundRingBuffer.defaultMaxBytes,
        maxDurationMs: Double = BoundedOutboundRingBuffer.defaultMaxDurationMs
    ) {
        self.maxFrames = max(1, maxFrames)
        self.maxBytes = max(1, maxBytes)
        let safeDuration: Double
        if maxDurationMs.isFinite && maxDurationMs > 0 {
            safeDuration = maxDurationMs
        } else {
            safeDuration = BoundedOutboundRingBuffer.defaultMaxDurationMs
        }
        self.maxDurationMs = safeDuration
    }

    public var count: Int { storage.count - head }
    public var isEmpty: Bool { count == 0 }
    public var bufferedByteCount: Int { bufferedBytes }
    public var bufferedDuration: Double { bufferedDurationMs }

    public func health() -> OutboundBufferHealth {
        var audioFrames = 0
        var controlFrames = 0
        if head < storage.count {
            for frame in storage[head...] {
                if frame.isAudio {
                    audioFrames += 1
                } else {
                    controlFrames += 1
                }
            }
        }
        return OutboundBufferHealth(
            bufferedFrames: count,
            bufferedAudioFrames: audioFrames,
            bufferedControlFrames: controlFrames,
            bufferedBytes: bufferedBytes,
            bufferedDurationMs: bufferedDurationMs,
            maxFrames: maxFrames,
            maxBytes: maxBytes,
            maxDurationMs: maxDurationMs,
            droppedFrames: droppedFrames,
            droppedBytes: droppedBytes,
            droppedDurationMs: droppedDurationMs,
            isOverflowed: overflowed
        )
    }

    private static func hasContent(_ frame: BufferedOutboundFrame) -> Bool {
        !frame.payload.isEmpty || !(frame.binaryPayload?.isEmpty ?? true)
    }

    public mutating func append(_ frame: BufferedOutboundFrame) {
        guard Self.hasContent(frame) else { return }
        if frame.byteCount > maxBytes
            || (frame.isAudio && frame.durationMs > maxDurationMs) {
            recordDrop(frame)
            return
        }
        storage.append(frame)
        bufferedBytes += frame.byteCount
        bufferedDurationMs += frame.durationMs
        enforceCapacity()
        compactIfNeeded()
    }

    /// Prepends frames that were in flight on the failed socket ahead of newer queued frames.
    public mutating func prepend(contentsOf incoming: [BufferedOutboundFrame]) {
        guard !incoming.isEmpty else { return }
        var merged: [BufferedOutboundFrame] = []
        merged.reserveCapacity(incoming.count + count)
        merged.append(contentsOf: incoming.filter { Self.hasContent($0) })
        if head < storage.count {
            merged.append(contentsOf: storage[head...])
        }
        storage = []
        head = 0
        bufferedBytes = 0
        bufferedDurationMs = 0
        for frame in merged {
            append(frame)
        }
    }

    public mutating func popFirst() -> BufferedOutboundFrame? {
        guard head < storage.count else { return nil }
        let frame = storage[head]
        head += 1
        bufferedBytes = max(0, bufferedBytes - frame.byteCount)
        bufferedDurationMs = max(0, bufferedDurationMs - frame.durationMs)
        compactIfNeeded()
        return frame
    }

    private mutating func clearBufferedStorage() {
        storage.removeAll(keepingCapacity: false)
        head = 0
        bufferedBytes = 0
        bufferedDurationMs = 0
    }

    /// Drains all buffered frames in FIFO order. Cumulative drop counters are retained for
    /// health reporting until `reset()` starts a brand-new session.
    public mutating func drain() -> [BufferedOutboundFrame] {
        guard head < storage.count else {
            clearBufferedStorage()
            return []
        }
        let out = Array(storage[head...])
        clearBufferedStorage()
        return out
    }

    /// Releases queued memory while preserving cumulative health/drop counters.
    public mutating func clearQueue() {
        clearBufferedStorage()
    }

    /// Clears queued frames and cumulative counters for a new session.
    public mutating func reset() {
        clearBufferedStorage()
        droppedFrames = 0
        droppedBytes = 0
        droppedDurationMs = 0
        overflowed = false
    }

    public static func estimatedPcmDurationMs(
        base64: String,
        sampleRate: Double
    ) -> Double {
        ManualTurnResilience.estimatePcm16DurationMs(
            base64: base64,
            sampleRate: sampleRate
        )
    }

    private var isOverCapacity: Bool {
        count > maxFrames
            || bufferedBytes > maxBytes
            || bufferedDurationMs > maxDurationMs
    }

    private mutating func enforceCapacity() {
        while isOverCapacity && head < storage.count {
            if let audioIndex = storage[head...].firstIndex(where: { $0.isAudio }) {
                remove(at: audioIndex)
            } else {
                remove(at: head)
            }
        }
    }

    private mutating func remove(at index: Int) {
        guard index >= head, index < storage.count else { return }
        let removed = storage.remove(at: index)
        recordDrop(removed)
        bufferedBytes = max(0, bufferedBytes - removed.byteCount)
        bufferedDurationMs = max(0, bufferedDurationMs - removed.durationMs)
    }

    private static func saturatingAdd(_ lhs: Int, _ rhs: Int) -> Int {
        let (sum, overflow) = lhs.addingReportingOverflow(rhs)
        guard overflow else { return sum }
        return rhs >= 0 ? Int.max : Int.min
    }

    private mutating func recordDrop(_ frame: BufferedOutboundFrame) {
        droppedFrames = Self.saturatingAdd(droppedFrames, 1)
        droppedBytes = Self.saturatingAdd(droppedBytes, frame.byteCount)
        droppedDurationMs += frame.durationMs
        overflowed = true
    }

    private mutating func compactIfNeeded() {
        if head >= storage.count {
            storage.removeAll(keepingCapacity: true)
            head = 0
        } else if head >= 64 && head * 2 >= storage.count {
            storage.removeFirst(head)
            head = 0
        }
    }
}

/// Bounded turn sequence/signature guard used to make duplicated/replayed terminal frames
/// idempotent within a server connection while preserving turn ordering. Clients reset it
/// whenever a new connection/session starts (turn ids restart per server bridge).
public struct TurnReplayGuard: Sendable, Equatable {
    private var registry: TurnSignatureRegistry

    public init(maxEntries: Int = 512) {
        self.registry = TurnSignatureRegistry(maxEntries: maxEntries)
    }

    public static func key(turnId: Int, turnSeq: Int?, segmentId: String?) -> String {
        if let turnSeq {
            return "seq:\(turnSeq)"
        }
        if let segmentId = segmentId?.trimmingCharacters(in: .whitespacesAndNewlines),
           !segmentId.isEmpty {
            return "seg:\(segmentId)"
        }
        return "turn:\(turnId)"
    }

    /// Returns true when this turn identity/signature is new (or changed) and may be committed.
    public mutating func accept(
        turnId: Int,
        turnSeq: Int?,
        segmentId: String?,
        signature: String
    ) -> Bool {
        registry.register(
            key: Self.key(turnId: turnId, turnSeq: turnSeq, segmentId: segmentId),
            signature: signature
        )
    }

    public mutating func reset() {
        registry.reset()
    }
}
