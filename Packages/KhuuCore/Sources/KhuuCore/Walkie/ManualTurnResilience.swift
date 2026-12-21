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
    public let maxDurationMs: Double
    private var chunks: [String] = []
    private var durationMs: Double = 0
    private var overflowed = false

    public init(maxDurationMs: Double) {
        let safeMax = maxDurationMs.isFinite ? maxDurationMs : 30_000
        self.maxDurationMs = max(1000, floor(safeMax))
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
