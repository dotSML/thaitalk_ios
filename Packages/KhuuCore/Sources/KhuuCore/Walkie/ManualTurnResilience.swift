import Foundation

public struct WrappedError: Sendable, Equatable {
    public var name: String
    public var message: String

    public init(name: String = "", message: String = "") {
        self.name = name
        self.message = message
    }
}

public struct AudioTrackHealthLike: Sendable, Equatable {
    public var readyState: String
    public var enabled: Bool?
    public var muted: Bool?

    public init(readyState: String, enabled: Bool? = nil, muted: Bool? = nil) {
        self.readyState = readyState
        self.enabled = enabled
        self.muted = muted
    }
}

public enum ManualReadyAction: String, Sendable, Equatable {
    case deferUntilDrain = "defer-until-drain"
    case finishEmpty = "finish-empty"
    case finishNow = "finish-now"
    case streamLive = "stream-live"
}

/// Mirrors `backend/server/shared/utils/` manual turn resilience logic.
public enum ManualTurnResilience {
    public static let getUserMediaTimeoutMs = 6000.0
    public static let getUserMediaRetryDelayMs = 250.0
    public static let micCaptureLivenessMs = 850.0
    public static let micWorkletAttachTimeoutMs = 1500.0
    public static let manualMinRescueWavMs = 60.0
    public static let manualPreReadyMaxMs = 30_000.0
    public static let manualRescueMaxMs = 60_000.0
    public static let minNonSilentMicRms = 0.00005
    /// Bounds for the transient-reconnect outbound PCM/manual-boundary ring buffer.
    public static let reconnectAudioMaxDurationMs = 10_000.0
    public static let reconnectAudioMaxFrames = 512
    public static let reconnectAudioMaxBytes = 512_000

    private enum Base64ByteConstants {
        static let padding: UInt8 = 61
        static let plus: UInt8 = 43
        static let slash: UInt8 = 47
        static let digitLower: UInt8 = 48
        static let digitUpper: UInt8 = 57
        static let uppercaseLower: UInt8 = 65
        static let uppercaseUpper: UInt8 = 90
        static let lowercaseLower: UInt8 = 97
        static let lowercaseUpper: UInt8 = 122
        static let trailingPaddingSlots = 2
        static let maxPaddingCount = 2
    }

    private enum Base64ByteClass {
        case padding
        case data
        case invalid
    }

    private static func classifyBase64Byte(_ byte: UInt8) -> Base64ByteClass {
        if byte == Base64ByteConstants.padding {
            return .padding
        }
        if (byte >= Base64ByteConstants.uppercaseLower && byte <= Base64ByteConstants.uppercaseUpper)
            || (byte >= Base64ByteConstants.lowercaseLower && byte <= Base64ByteConstants.lowercaseUpper)
            || (byte >= Base64ByteConstants.digitLower && byte <= Base64ByteConstants.digitUpper)
            || byte == Base64ByteConstants.plus
            || byte == Base64ByteConstants.slash {
            return .data
        }
        return .invalid
    }

    private static let permissionDeniedMessage = try! NSRegularExpression(
        pattern: "permission denied|not allowed",
        options: [.caseInsensitive]
    )

    public static func isMicPermissionDeniedError(_ err: WrappedError?) -> Bool {
        guard let err else { return false }
        if err.name == "NotAllowedError" || err.name == "PermissionDeniedError" || err.name == "SecurityError" {
            return true
        }
        return permissionDeniedMessage.firstMatch(
            in: err.message,
            range: NSRange(location: 0, length: (err.message as NSString).length)
        ) != nil
    }

    public static func shouldRetryGetUserMediaError(_ err: WrappedError?) -> Bool {
        if isMicPermissionDeniedError(err) { return false }
        guard let err else { return true }
        if err.name == "NotFoundError" || err.name == "DevicesNotFoundError" { return false }
        return err.name == "NotReadableError" ||
            err.name == "AbortError" ||
            err.name == "TrackStartError" ||
            err.name == "RequestTimeoutError" ||
            err.name == "OverconstrainedError" ||
            err.name.isEmpty
    }

    public static func formatMicStartErrorMessage(_ err: WrappedError?) -> String {
        if isMicPermissionDeniedError(err) {
            return "Microphone access is needed for voice translation. Please allow microphone permissions."
        }
        let name = err?.name ?? ""
        if name == "NotFoundError" || name == "DevicesNotFoundError" {
            return "No microphone was found on this device."
        }
        if name == "RequestTimeoutError" {
            return "Microphone took too long to start. Please tap again."
        }
        return "Microphone was momentarily busy. Please tap again."
    }

    public static func shouldSwitchManualTurnToLocalCapture(
        turnMode: String,
        manualStop: Bool,
        finishingTurn: Bool,
        micPipelineActive: Bool
    ) -> Bool {
        turnMode == "manual" && !manualStop && !finishingTurn && micPipelineActive
    }

    public static func computePcm16FrameDurationMs(
        sampleCount: Double,
        sampleRate: Double = 16000
    ) -> Double {
        if !sampleCount.isFinite || sampleCount <= 0 || !sampleRate.isFinite || sampleRate <= 0 {
            return 0
        }
        return (sampleCount / sampleRate) * 1000
    }

    /// Estimates decoded byte length from a valid Base64 payload without allocating decoded
    /// Data. Malformed alphabet/padding inputs return 0 so health counters stay accurate.
    public static func estimateBase64DecodedByteCount(_ base64: String) -> Int {
        let trimmed = base64.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return 0 }
        let bytes = Array(trimmed.utf8)
        guard bytes.count % 4 == 0 else { return 0 }
        var padding = 0
        for (index, byte) in bytes.enumerated() {
            switch classifyBase64Byte(byte) {
            case .padding:
                guard index >= bytes.count - Base64ByteConstants.trailingPaddingSlots,
                      padding < Base64ByteConstants.maxPaddingCount else {
                    return 0
                }
                padding += 1
            case .data:
                guard padding == 0 else { return 0 }
            case .invalid:
                return 0
            }
        }
        return (bytes.count / 4) * 3 - padding
    }

    /// Estimates the decoded PCM16 duration of a Base64 audio frame at `sampleRate`.
    public static func estimatePcm16DurationMs(
        base64: String,
        sampleRate: Double = 16_000
    ) -> Double {
        let decodedBytes = estimateBase64DecodedByteCount(base64)
        guard decodedBytes >= 2 else { return 0 }
        return computePcm16FrameDurationMs(
            sampleCount: Double(decodedBytes / 2),
            sampleRate: sampleRate
        )
    }

    public static func resolveManualReadyAction(
        pendingFinishAfterReady: Bool,
        drainingOrStartingMic: Bool,
        queuedFramesCount: Int
    ) -> ManualReadyAction {
        if !pendingFinishAfterReady { return .streamLive }
        if drainingOrStartingMic { return .deferUntilDrain }
        if queuedFramesCount <= 0 { return .finishEmpty }
        return .finishNow
    }

    public static func hasLiveUnmutedAudioTrack(_ tracks: [AudioTrackHealthLike]?) -> Bool {
        guard let tracks, !tracks.isEmpty else { return false }
        return tracks.contains { track in
            track.readyState == "live" && track.enabled != false && track.muted != true
        }
    }

    public static func shouldRecreateAudioContext(
        state: String?,
        previousTurnStalled: Bool,
        wasBackgrounded: Bool = false
    ) -> Bool {
        guard let state, !state.isEmpty else { return true }
        if previousTurnStalled || wasBackgrounded { return true }
        return state == "closed" || state == "interrupted"
    }

    public static func shouldRecreateAudioContextPostMic(state: String?) -> Bool {
        guard let state, !state.isEmpty else { return true }
        return state == "closed"
    }

    public static func shouldFallbackToScriptProcessor(
        framesReceived: Int,
        isWorkletMode: Bool
    ) -> Bool {
        isWorkletMode && framesReceived <= 0
    }

    public static func shouldMarkAudioContextSuspectOnTurnEnd(
        turnMode: String,
        framesReceived: Int,
        nonZeroFrames: Int
    ) -> Bool {
        if turnMode != "manual" { return false }
        if framesReceived <= 0 { return true }
        return framesReceived >= 20 && nonZeroFrames <= 0
    }

    public static func shouldKeepManualAudioFrame(turnMode: String, manualStop: Bool) -> Bool {
        turnMode == "manual" && !manualStop
    }

    public static func canRescueManualTurnWithAudio(speaker: String, inputAudioBase64: String?) -> Bool {
        guard speaker != "auto", let inputAudioBase64 else { return false }
        return inputAudioBase64.utf16.count >= 64
    }
}

/// Mirrors `BoundedManualPcmBuffer` in `manualTurnResilience.ts`.
public final class BoundedManualPcmBuffer {
    private static let minDurationMs = 1_000.0
    private static let fallbackMaxDurationMs = 30_000.0

    public let maxDurationMs: Double
    private var chunks: [String] = []
    private var durationMs: Double = 0
    private var overflowed = false

    public init(maxDurationMs: Double) {
        let safeMax = maxDurationMs.isFinite ? maxDurationMs : Self.fallbackMaxDurationMs
        self.maxDurationMs = max(Self.minDurationMs, floor(safeMax))
    }

    public var length: Int { chunks.count }
    public var currentDurationMs: Double { durationMs }
    public var hasOverflowed: Bool { overflowed }

    public func push(base64: String, frameDurationMs: Double) -> (accepted: Bool, overflowed: Bool) {
        if base64.isEmpty || !frameDurationMs.isFinite || frameDurationMs <= 0 {
            return (false, overflowed)
        }
        if overflowed || durationMs + frameDurationMs > maxDurationMs {
            overflowed = true
            return (false, true)
        }
        chunks.append(base64)
        durationMs += frameDurationMs
        return (true, false)
    }

    public func drain() -> [String] {
        let out = chunks
        chunks = []
        durationMs = 0
        overflowed = false
        return out
    }

    public func snapshot() -> [String] { chunks }

    public func clear() {
        chunks = []
        durationMs = 0
        overflowed = false
    }
}
