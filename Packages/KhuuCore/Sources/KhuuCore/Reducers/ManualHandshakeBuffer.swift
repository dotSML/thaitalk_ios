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
    private struct State {
        var mode: String?
        var isReady: Bool = false
        var handshakeInProgress: Bool = false
        var bufferedFrames: [String] = []
        var bufferedBytes: Int = 0
        var droppedFrames: Int = 0
        var droppedBytes: Int = 0
        var malformedFramesDropped: Int = 0
        var coalescedChunksSent: Int = 0
    }

    private let lock = KhuuStateLock(initialState: State())

    public init() {}

    private static func maxBufferedFrames(for mode: String?) -> Int {
        mode == "auto" ? 75 : 250
    }

    private static func maxBufferedBytes(for mode: String?) -> Int {
        mode == "auto" ? 180_000 : 640_000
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

    private static func coalesceFrames(_ frames: [String], maxBytes: Int = 6_400) -> CoalesceResult {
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
        let evenCount = combined.count - (combined.count % 2)
        let trimmedBytes = combined.count - evenCount
        guard evenCount > 0 else {
            return CoalesceResult(
                chunks: [],
                malformedFrames: malformedFrames,
                trimmedBytes: combined.count
            )
        }
        let alignedMax = max(2, maxBytes - (maxBytes % 2))
        var output: [String] = []
        var offset = 0
        while offset < evenCount {
            let end = min(evenCount, offset + alignedMax)
            output.append(combined.subdata(in: offset..<end).base64EncodedString())
            offset = end
        }
        return CoalesceResult(
            chunks: output,
            malformedFrames: malformedFrames,
            trimmedBytes: trimmedBytes
        )
    }

    public func reset(mode: String?) {
        lock.withLock { state in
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

    /// Returns frames that should be sent immediately over WS (empty when buffered pre-ready).
    public func acceptCapturedFrames(_ frames: [String]) -> [String] {
        lock.withLock { state in
            guard (state.mode == "manual" || state.mode == "auto"), !state.isReady else {
                return frames
            }
            let frameCap = Self.maxBufferedFrames(for: state.mode)
            let byteCap = Self.maxBufferedBytes(for: state.mode)
            for frame in frames where !frame.isEmpty {
                let frameBytes = Self.estimatedDecodedBytes(frame)
                state.bufferedFrames.append(frame)
                state.bufferedBytes += frameBytes
                // Keep the newest pre-ready audio (evict oldest) so a slow ready/reconnect
                // never clips the current utterance while replaying stale opening audio.
                while state.bufferedFrames.count > frameCap
                    || (state.bufferedBytes > byteCap && state.bufferedFrames.count > 1) {
                    let removed = state.bufferedFrames.removeFirst()
                    let removedBytes = Self.estimatedDecodedBytes(removed)
                    state.bufferedBytes = max(0, state.bufferedBytes - removedBytes)
                    state.droppedFrames += 1
                    state.droppedBytes += removedBytes
                }
            }
            return []
        }
    }

    /// Delivers control + coalesced pre-ready audio while preventing live frames from
    /// overtaking the handshake queue. Callbacks run outside the lock; any frames accepted
    /// reentrantly/concurrently during callbacks are buffered and drained before ready.
    public func markReadyAndDrain(
        deliverControl: () -> Void,
        sendAudio: ([String]) -> Void
    ) {
        var initialChunks: [String]?
        lock.withLock { state in
            guard !state.isReady, !state.handshakeInProgress else { return }
            state.handshakeInProgress = true
            let result = Self.coalesceFrames(state.bufferedFrames)
            state.bufferedFrames.removeAll(keepingCapacity: false)
            state.bufferedBytes = 0
            state.malformedFramesDropped += result.malformedFrames
            state.droppedBytes += result.trimmedBytes
            state.coalescedChunksSent += result.chunks.count
            initialChunks = result.chunks
        }
        guard let initialChunks else { return }

        deliverControl()
        sendAudio(initialChunks)

        while true {
            var nextChunks: [String]?
            lock.withLock { state in
                guard state.handshakeInProgress else { return }
                if state.bufferedFrames.isEmpty {
                    state.handshakeInProgress = false
                    state.isReady = true
                    return
                }
                let result = Self.coalesceFrames(state.bufferedFrames)
                state.bufferedFrames.removeAll(keepingCapacity: false)
                state.bufferedBytes = 0
                state.malformedFramesDropped += result.malformedFrames
                state.droppedBytes += result.trimmedBytes
                state.coalescedChunksSent += result.chunks.count
                nextChunks = result.chunks
            }
            guard let nextChunks else { break }
            sendAudio(nextChunks)
        }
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
/// frames are evicted oldest-first (control/turn-boundary frames stay ordered and are only
/// dropped when the total frame cap itself is exceeded).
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

    /// Drains all buffered frames in FIFO order. Cumulative drop counters are retained for
    /// health reporting until `reset()` starts a brand-new session.
    public mutating func drain() -> [BufferedOutboundFrame] {
        guard head < storage.count else {
            storage.removeAll(keepingCapacity: false)
            head = 0
            bufferedBytes = 0
            bufferedDurationMs = 0
            return []
        }
        let out = Array(storage[head...])
        storage.removeAll(keepingCapacity: false)
        head = 0
        bufferedBytes = 0
        bufferedDurationMs = 0
        return out
    }

    /// Releases queued memory while preserving cumulative health/drop counters.
    public mutating func clearQueue() {
        storage.removeAll(keepingCapacity: false)
        head = 0
        bufferedBytes = 0
        bufferedDurationMs = 0
    }

    /// Clears queued frames and cumulative counters for a new session.
    public mutating func reset() {
        storage.removeAll(keepingCapacity: false)
        head = 0
        bufferedBytes = 0
        bufferedDurationMs = 0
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

    private mutating func recordDrop(_ frame: BufferedOutboundFrame) {
        droppedFrames += 1
        droppedBytes += frame.byteCount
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
