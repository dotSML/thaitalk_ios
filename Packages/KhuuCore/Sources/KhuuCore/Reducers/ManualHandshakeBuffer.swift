import Foundation

/// Thread-safe bridge coordinating manual/auto turn audio buffering before WebSocket `ready`.
public final class ManualHandshakeBuffer: @unchecked Sendable {
    private struct State {
        var mode: String?
        var isReady: Bool = false
        var bufferedFrames: [String] = []
    }

    private let lock = KhuuStateLock(initialState: State())

    public init() {}

    private static func maxBufferedFrames(for mode: String?) -> Int {
        mode == "auto" ? 75 : 250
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
            state.bufferedFrames.removeAll(keepingCapacity: false)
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
            let cap = Self.maxBufferedFrames(for: state.mode)
            for frame in frames where state.bufferedFrames.count < cap {
                state.bufferedFrames.append(frame)
            }
            return []
        }
    }

    /// Delivers control + coalesced pre-ready audio while holding the lock so live frames
    /// cannot overtake the handshake queue; only then flips `isReady = true`.
    public func markReadyAndDrain(
        deliverControl: () -> Void,
        sendAudio: ([String]) -> Void
    ) {
        lock.withLock { state in
            guard !state.isReady else { return }
            deliverControl()
            let chunks = Self.coalesceFrames(state.bufferedFrames)
            state.bufferedFrames.removeAll(keepingCapacity: false)
            sendAudio(chunks)
            state.isReady = true
        }
    }
}
