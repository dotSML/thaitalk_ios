import Foundation

/// Thread-safe bridge coordinating manual/auto turn audio buffering before WebSocket `ready`.
public final class ManualHandshakeBuffer: @unchecked Sendable {
    private struct State {
        var mode: String?
        var isReady: Bool = false
        var handshakeInProgress: Bool = false
        var bufferedFrames: [String] = []
        var bufferedBytes: Int = 0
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
        let trimmed = base64.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return 0 }
        let padding: Int
        if trimmed.hasSuffix("==") {
            padding = 2
        } else if trimmed.hasSuffix("=") {
            padding = 1
        } else {
            padding = 0
        }
        return max(0, (trimmed.utf8.count / 4) * 3 - padding)
    }

    private static func coalesceFrames(_ frames: [String], maxBytes: Int = 6_400) -> [String] {
        guard !frames.isEmpty else { return [] }
        var combined = Data()
        for frame in frames {
            if let data = Data(base64Encoded: frame), !data.isEmpty {
                combined.append(data)
            }
        }
        let evenCount = combined.count - (combined.count % 2)
        guard evenCount > 0 else { return [] }
        let alignedMax = max(2, maxBytes - (maxBytes % 2))
        var output: [String] = []
        var offset = 0
        while offset < evenCount {
            let end = min(evenCount, offset + alignedMax)
            output.append(combined.subdata(in: offset..<end).base64EncodedString())
            offset = end
        }
        return output
    }

    public func reset(mode: String?) {
        lock.withLock { state in
            state.mode = mode
            state.isReady = false
            state.handshakeInProgress = false
            state.bufferedFrames.removeAll(keepingCapacity: false)
            state.bufferedBytes = 0
        }
    }

    public func isReady() -> Bool {
        lock.withLock { $0.isReady }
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
                    state.bufferedBytes = max(0, state.bufferedBytes - Self.estimatedDecodedBytes(removed))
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
            initialChunks = Self.coalesceFrames(state.bufferedFrames)
            state.bufferedFrames.removeAll(keepingCapacity: false)
            state.bufferedBytes = 0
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
                nextChunks = Self.coalesceFrames(state.bufferedFrames)
                state.bufferedFrames.removeAll(keepingCapacity: false)
                state.bufferedBytes = 0
            }
            guard let nextChunks else { break }
            sendAudio(nextChunks)
        }
    }
}
