import Foundation

public enum SpeechGateStreamState: String, Sendable, Equatable {
    case unitySpeech
    case unityPlaybackOpen
    case unityConversationalHold
    case comfortCrossfade
    case comfortFloor
    case closedSilence
}

public struct LiveSpeechGateConfig: Sendable, Equatable {
    public var idleRmsMin: Double?
    public var idleFloorMult: Double?
    public var playbackRmsMin: Double?
    public var hangoverMs: Double?
    public var playbackHangoverMs: Double?
    public var preRollMs: Double?
    public var minOnsetMs: Double?
    public var openStreamDuringAecPlayback: Bool?
    public var postPlaybackOpenWindowMs: Double?
    public var conversationalHoldMs: Double?
    public var comfortFloorGain: Double?
    public var comfortFloorCrossfadeMs: Double?

    public init(
        idleRmsMin: Double? = nil,
        idleFloorMult: Double? = nil,
        playbackRmsMin: Double? = nil,
        hangoverMs: Double? = nil,
        playbackHangoverMs: Double? = nil,
        preRollMs: Double? = nil,
        minOnsetMs: Double? = nil,
        openStreamDuringAecPlayback: Bool? = nil,
        postPlaybackOpenWindowMs: Double? = nil,
        conversationalHoldMs: Double? = nil,
        comfortFloorGain: Double? = nil,
        comfortFloorCrossfadeMs: Double? = nil
    ) {
        self.idleRmsMin = idleRmsMin
        self.idleFloorMult = idleFloorMult
        self.playbackRmsMin = playbackRmsMin
        self.hangoverMs = hangoverMs
        self.playbackHangoverMs = playbackHangoverMs
        self.preRollMs = preRollMs
        self.minOnsetMs = minOnsetMs
        self.openStreamDuringAecPlayback = openStreamDuringAecPlayback
        self.postPlaybackOpenWindowMs = postPlaybackOpenWindowMs
        self.conversationalHoldMs = conversationalHoldMs
        self.comfortFloorGain = comfortFloorGain
        self.comfortFloorCrossfadeMs = comfortFloorCrossfadeMs
    }
}

public struct SpeechGateFrameInput: Sendable {
    public let pcmBase64: String
    public let silenceBase64: String
    public let samplesLength: Int
    public let frameRms: Double
    public let noiseFloor: Double
    public let isProcessorSpeech: Bool
    public let isRejectedNoise: Bool
    public let playbackActive: Bool
    /// Simultaneous Speech mode: when playback becomes active mid-utterance, keep an open
    /// gate alive on its clamped playback hangover instead of slamming it shut on a
    /// transient inter-syllable dip.
    public let simultaneousMode: Bool
    public let nowMs: Double
    public let frameDurationMs: Double?
    public let sampleRate: Double
    public let whisperSafe: Bool
    public let aecConfirmedOn: Bool
    public let coalescePreRoll: Bool
    public let applyBoundaryFade: Bool
    public let config: LiveSpeechGateConfig?
    /// Full-duplex live sessions with confirmed hardware AEC: speaker playback is acoustically
    /// cancelled, so it must never close an open gate or raise barge-in thresholds.
    public let fullDuplexAec: Bool

    public init(
        pcmBase64: String,
        silenceBase64: String,
        samplesLength: Int,
        frameRms: Double,
        noiseFloor: Double,
        isProcessorSpeech: Bool = false,
        isRejectedNoise: Bool = false,
        playbackActive: Bool = false,
        simultaneousMode: Bool = false,
        nowMs: Double = ProcessInfo.processInfo.systemUptime * 1000,
        frameDurationMs: Double? = nil,
        sampleRate: Double = 16_000,
        whisperSafe: Bool = false,
        aecConfirmedOn: Bool = true,
        coalescePreRoll: Bool = true,
        applyBoundaryFade: Bool = true,
        config: LiveSpeechGateConfig? = nil,
        fullDuplexAec: Bool = false
    ) {
        self.pcmBase64 = pcmBase64
        self.silenceBase64 = silenceBase64
        self.samplesLength = samplesLength
        self.frameRms = frameRms
        self.noiseFloor = noiseFloor
        self.isProcessorSpeech = isProcessorSpeech
        self.isRejectedNoise = isRejectedNoise
        self.playbackActive = playbackActive
        self.simultaneousMode = simultaneousMode
        self.nowMs = nowMs
        self.frameDurationMs = frameDurationMs
        self.sampleRate = sampleRate
        self.whisperSafe = whisperSafe
        self.aecConfirmedOn = aecConfirmedOn
        self.coalescePreRoll = coalescePreRoll
        self.applyBoundaryFade = applyBoundaryFade
        self.config = config
        self.fullDuplexAec = fullDuplexAec
    }
}

/// Raw PCM16LE input for the zero-copy capture hot path (no Base64 encode/decode).
public struct SpeechGateRawFrameInput: Sendable {
    public let pcm16: Data
    public let silencePCM16: Data
    public let samplesLength: Int
    public let frameRms: Double
    public let noiseFloor: Double
    public let isProcessorSpeech: Bool
    public let isRejectedNoise: Bool
    public let playbackActive: Bool
    public let simultaneousMode: Bool
    public let nowMs: Double
    public let frameDurationMs: Double?
    public let sampleRate: Double
    public let whisperSafe: Bool
    public let aecConfirmedOn: Bool
    public let coalescePreRoll: Bool
    public let applyBoundaryFade: Bool
    public let config: LiveSpeechGateConfig?
    /// True when idle-silence pause is suppressing these frames upstream, so buffered
    /// pre-roll frames were never sent as silence and must not create clock debt on onset.
    public let upstreamSilenceSuppressed: Bool
    /// Full-duplex live sessions with confirmed AEC: treat playback as acoustically cancelled
    /// so an open gate is never slammed shut when speaker playback starts mid-sentence.
    public let fullDuplexAec: Bool

    public init(
        pcm16: Data,
        silencePCM16: Data,
        samplesLength: Int,
        frameRms: Double,
        noiseFloor: Double,
        isProcessorSpeech: Bool = false,
        isRejectedNoise: Bool = false,
        playbackActive: Bool = false,
        simultaneousMode: Bool = false,
        nowMs: Double = ProcessInfo.processInfo.systemUptime * 1000,
        frameDurationMs: Double? = nil,
        sampleRate: Double = 16_000,
        whisperSafe: Bool = false,
        aecConfirmedOn: Bool = true,
        coalescePreRoll: Bool = true,
        applyBoundaryFade: Bool = true,
        config: LiveSpeechGateConfig? = nil,
        upstreamSilenceSuppressed: Bool = false,
        fullDuplexAec: Bool = false
    ) {
        self.pcm16 = pcm16
        self.silencePCM16 = silencePCM16
        self.samplesLength = samplesLength
        self.frameRms = frameRms
        self.noiseFloor = noiseFloor
        self.isProcessorSpeech = isProcessorSpeech
        self.isRejectedNoise = isRejectedNoise
        self.playbackActive = playbackActive
        self.simultaneousMode = simultaneousMode
        self.nowMs = nowMs
        self.frameDurationMs = frameDurationMs
        self.sampleRate = sampleRate
        self.whisperSafe = whisperSafe
        self.aecConfirmedOn = aecConfirmedOn
        self.coalescePreRoll = coalescePreRoll
        self.applyBoundaryFade = applyBoundaryFade
        self.config = config
        self.upstreamSilenceSuppressed = upstreamSilenceSuppressed
        self.fullDuplexAec = fullDuplexAec
    }
}

public struct SpeechGateFrameResult: Sendable, Equatable {
    public let framesToSend: [String]
    /// Raw PCM16LE frames populated by `evaluateRawFrame(_:)` (no Base64 round-trip).
    public let framesPCM16: [Data]
    public let gateOpen: Bool
    public let hasSpeechInTurn: Bool
    /// True only when active speech was detected on this frame, excluding the post-speech
    /// hangover tail where `gateOpen` stays true while the gate drains.
    public let isActiveSpeech: Bool
    public let streamState: SpeechGateStreamState

    public init(
        framesToSend: [String],
        framesPCM16: [Data] = [],
        gateOpen: Bool,
        hasSpeechInTurn: Bool,
        isActiveSpeech: Bool = false,
        streamState: SpeechGateStreamState = .closedSilence
    ) {
        self.framesToSend = framesToSend
        self.framesPCM16 = framesPCM16
        self.gateOpen = gateOpen
        self.hasSpeechInTurn = hasSpeechInTurn
        self.isActiveSpeech = isActiveSpeech
        self.streamState = streamState
    }
}

/// Lossless pre-roll speech gate for hands-free Auto Live, matching `src/utils/liveSpeechGate.ts`.
public final class LiveSpeechGate: Sendable {
    public static let preRollMs: Double = 400
    public static let playbackPreRollMs: Double = 100
    public static let hangoverMs: Double = 1900
    public static let playbackHangoverMs: Double = 700
    public static let softOnsetMs: Double = 40
    public static let playbackOnsetMs: Double = 60
    public static let boundaryFadeMs: Double = 15
    public static let coalesceSingleMaxBytes: Int = 6400
    public static let defaultPostPlaybackOpenWindowMs: Double = 1_500
    public static let defaultConversationalHoldMs: Double = 13_500
    public static let defaultComfortFloorGain: Double = 0.10
    public static let defaultComfortFloorCrossfadeMs: Double = 30

    private struct FramePayload: Sendable, Equatable {
        let pcm16: Data
        let originalBase64: String?
        let isDecodableBase64: Bool

        static func raw(_ data: Data) -> FramePayload {
            FramePayload(pcm16: data, originalBase64: nil, isDecodableBase64: true)
        }

        static func legacy(_ base64: String) -> FramePayload {
            guard let decoded = Data(base64Encoded: base64) else {
                return FramePayload(pcm16: Data(), originalBase64: base64, isDecodableBase64: false)
            }
            let canonical = decoded.base64EncodedString()
            return FramePayload(
                pcm16: decoded,
                originalBase64: canonical == base64 ? nil : base64,
                isDecodableBase64: true
            )
        }

        var base64Representation: String {
            originalBase64 ?? pcm16.base64EncodedString()
        }
    }

    private struct PreRollEntry: Sendable {
        let payload: FramePayload
        let samples: Int
        /// True when an idle silence frame was already sent upstream for this captured audio.
        let sentAsSilence: Bool
    }

    private enum GatePhase: Equatable, Sendable {
        case idle
        case open(hangoverRemainingMs: Double)
        case closedAfterSpeech

        var isOpen: Bool {
            if case .open = self { return true }
            return false
        }

        var hasSpeechInTurn: Bool {
            switch self {
            case .idle: return false
            case .open, .closedAfterSpeech: return true
            }
        }
    }

    private enum StreamingMode: Equatable, Sendable {
        case legacy
        case playbackOpen
        case conversationalHold(remainingMs: Double)
        case comfortCrossfade(offsetSamples: Int)
        case comfortFloor
    }

    private struct State: Sendable {
        var config = LiveSpeechGateConfig()
        var preRoll: [PreRollEntry] = []
        var preRollSamples: Int = 0
        /// Samples of pre-roll audio already sent on speech onset ahead of wall-clock time.
        /// Repaid by suppressing an equal amount of subsequent idle silence so the upstream
        /// audio clock never drifts ahead of real time (which would accumulate STT lag).
        var pendingSilenceSkipSamples: Int = 0
        var phase: GatePhase = .idle
        var consecutiveSoftMs: Double = 0
        var lastGateOpenAtMs: Double = 0
        var wasPlaybackActive: Bool = false
        var streamingMode: StreamingMode = .legacy
        var postPlaybackOpenUntilMs: Double = 0
    }

    private static let referenceSampleRate = 16_000.0
    private static let minimumFrameSamples = 80
    private static let defaultFrameSamples = 320
    private static let whisperSafeFloorMinimum = 0.0002
    private static let defaultFloorMinimum = 0.0015
    private static let defaultNoiseFloorFallback = 0.004
    private static let whisperAecPlaybackRmsMin = 0.0030
    private static let defaultPlaybackRmsMin = 0.022
    private static let fullDuplexAecPlaybackRmsMin = 0.0065
    private static let whisperAecPlaybackFloorMult = 1.65
    private static let defaultPlaybackFloorMult = 3.5
    private static let fullDuplexAecPlaybackFloorMult = 2.0
    private static let whisperSafeIdleRmsMin = 0.0010
    private static let defaultIdleRmsMin = 0.0055
    private static let whisperSafeIdleFloorMult = 1.35
    private static let defaultIdleFloorMult = 1.65
    /// Upper bound for the whisper-safe floor-derived idle threshold. A noisy-room meter can
    /// ratchet `noiseFloor` up to 0.045; without this cap the resulting 0.060+ threshold locks
    /// out normal tabletop / across-the-table speech. Explicit higher minimums bypass the cap.
    private static let whisperSafeIdleRmsCeiling = 0.018
    /// Upper bound for the non-whisper floor-derived idle threshold. Uncapped
    /// `0.045 * 1.65 = 0.07425` locks out normal speech when ambient noise drifts the floor.
    private static let nonWhisperIdleRmsCeiling = 0.026
    /// Upper bound for the AEC-aware full-duplex playback barge-in threshold (uncapped
    /// `noiseFloor * 2.0` reaches 0.090 in a noisy room). Explicit higher minimums bypass the cap.
    private static let fullDuplexAecPlaybackRmsCeiling = 0.028
    /// Upper bound for the whisper-safe AEC half-duplex playback barge-in threshold
    /// (uncapped `noiseFloor * 1.65` reaches 0.074 at a 0.045 drifted floor).
    private static let whisperAecPlaybackRmsCeiling = 0.028
    /// Upper bound for the non-whisper half-duplex playback barge-in threshold
    /// (uncapped `noiseFloor * 3.5` reaches 0.1575 at a 0.045 drifted floor).
    private static let defaultPlaybackRmsCeiling = 0.055
    private static let rejectedNoisePenaltyMs = 20.0
    private static let maximumConsecutiveSoftMs = 500.0

    private struct GateParameters {
        let effectiveHangoverMs: Double
        let effectivePlaybackHangoverMs: Double
        let effectiveMinOnsetMs: Double
        let safeNowMs: Double
        let frameRms: Double
        let safeSampleRate: Double
        let safeSamples: Int
        let frameStepMs: Double
        let effectivePlaybackActive: Bool
        let fullDuplexAecPlaybackActive: Bool
        let effectiveActiveThreshold: Double
        let maxIdlePreRollSamples: Int
        let maxPlaybackPreRollSamples: Int
        let effectiveOpenStreamDuringAecPlayback: Bool
        let effectivePostPlaybackOpenWindowMs: Double
        let effectiveConversationalHoldMs: Double
        let effectiveComfortFloorGain: Double
        let effectiveComfortFloorCrossfadeMs: Double
    }

    private let maxPlaybackPreRollSamples16k = Int(round((referenceSampleRate * playbackPreRollMs) / 1000.0))
    private let lock = KhuuStateLock(initialState: State())

    private static func pickNonNegative(_ a: Double?, _ b: Double?) -> Double? {
        if let a, a.isFinite, a >= 0 { return a }
        if let b, b.isFinite, b >= 0 { return b }
        return nil
    }

    private static func pickPositive(_ a: Double?, _ b: Double?) -> Double? {
        if let a, a.isFinite, a > 0 { return a }
        if let b, b.isFinite, b > 0 { return b }
        return nil
    }

    private static func resolveParameters(
        input: SpeechGateRawFrameInput,
        config: LiveSpeechGateConfig,
        maxPlaybackPreRollSamples16k: Int
    ) -> GateParameters {
        let overrideIdleRmsMin = Self.pickNonNegative(input.config?.idleRmsMin, config.idleRmsMin)
        let overrideIdleFloorMult = Self.pickPositive(input.config?.idleFloorMult, config.idleFloorMult)
        let overridePlaybackRmsMin = Self.pickNonNegative(input.config?.playbackRmsMin, config.playbackRmsMin)
        let effectiveHangoverMs = Self.pickNonNegative(input.config?.hangoverMs, config.hangoverMs) ?? Self.hangoverMs
        let effectivePlaybackHangoverMs =
            Self.pickNonNegative(input.config?.playbackHangoverMs, config.playbackHangoverMs) ?? Self.playbackHangoverMs
        let effectivePreRollMs = Self.pickNonNegative(input.config?.preRollMs, config.preRollMs) ?? Self.preRollMs
        let effectiveMinOnsetMs = Self.pickNonNegative(input.config?.minOnsetMs, config.minOnsetMs) ?? Self.softOnsetMs
        let effectiveOpenStreamDuringAecPlayback =
            input.config?.openStreamDuringAecPlayback
            ?? config.openStreamDuringAecPlayback
            ?? false
        let effectivePostPlaybackOpenWindowMs =
            Self.pickNonNegative(
                input.config?.postPlaybackOpenWindowMs,
                config.postPlaybackOpenWindowMs
            ) ?? Self.defaultPostPlaybackOpenWindowMs
        let effectiveComfortFloorGain = min(
            1.0,
            Self.pickNonNegative(input.config?.comfortFloorGain, config.comfortFloorGain) ?? 0.0
        )
        let effectiveComfortFloorCrossfadeMs =
            Self.pickNonNegative(
                input.config?.comfortFloorCrossfadeMs,
                config.comfortFloorCrossfadeMs
            ) ?? Self.defaultComfortFloorCrossfadeMs
        let explicitConversationalHoldMs =
            Self.pickNonNegative(input.config?.conversationalHoldMs, config.conversationalHoldMs)
        let effectiveConversationalHoldMs = explicitConversationalHoldMs
            ?? (effectiveComfortFloorGain > 0 ? Self.defaultConversationalHoldMs : 0.0)

        let safeNowMs = input.nowMs.isFinite ? input.nowMs : KhuuTiming.monotonicNowMs
        let frameRms = input.frameRms.isFinite ? input.frameRms : 0.0
        let safeSampleRate = (input.sampleRate.isFinite && input.sampleRate > 0)
            ? input.sampleRate
            : Self.referenceSampleRate
        let safeSamples = max(
            Self.minimumFrameSamples,
            input.samplesLength > 0 ? input.samplesLength : Self.defaultFrameSamples
        )
        let hasExplicitDuration = input.frameDurationMs.map { $0.isFinite && $0 > 0 } ?? false
        // Derive the fallback step from the actual frame sample span so non-16k
        // capture (8k narrowband BT / 24k) accumulates onset and hangover time
        // with the same real-time duration as explicit frame durations.
        let computedFrameDurationMs = (Double(safeSamples) / safeSampleRate) * 1000.0
        let frameStepMs = hasExplicitDuration
            ? (input.frameDurationMs ?? computedFrameDurationMs)
            : computedFrameDurationMs

        let minFloor = (input.whisperSafe || overrideIdleRmsMin != nil)
            ? Self.whisperSafeFloorMinimum
            : Self.defaultFloorMinimum
        let safeFloor = input.noiseFloor.isFinite ? max(minFloor, input.noiseFloor) : Self.defaultNoiseFloorFallback

        let playbackRmsMin = overridePlaybackRmsMin
            ?? (input.whisperSafe && input.aecConfirmedOn ? Self.whisperAecPlaybackRmsMin : Self.defaultPlaybackRmsMin)
        let playbackFloorMult = (input.whisperSafe && input.aecConfirmedOn)
            ? Self.whisperAecPlaybackFloorMult
            : Self.defaultPlaybackFloorMult
        let idleRmsMin = overrideIdleRmsMin
            ?? (input.whisperSafe ? Self.whisperSafeIdleRmsMin : Self.defaultIdleRmsMin)
        let idleFloorMult = overrideIdleFloorMult
            ?? (input.whisperSafe ? Self.whisperSafeIdleFloorMult : Self.defaultIdleFloorMult)

        // Full-duplex live sessions with confirmed hardware AEC acoustically cancel speaker
        // playback, but VPIO residual echo can still reach the mic. Keep an already-open gate
        // open; for a closed gate use a moderate AEC-aware barge-in threshold instead of the
        // hair-trigger idle floor (which leaks residual echo) or the harsh non-AEC 0.022 floor.
        let effectivePlaybackActive = input.playbackActive && !input.fullDuplexAec
        let fullDuplexAecPlaybackActive = input.playbackActive && input.fullDuplexAec
        let effectiveActiveThreshold: Double
        if effectivePlaybackActive {
            let ceiling = (input.whisperSafe && input.aecConfirmedOn)
                ? Self.whisperAecPlaybackRmsCeiling
                : Self.defaultPlaybackRmsCeiling
            let floorDerived = safeFloor * playbackFloorMult
            if let overridePlaybackRmsMin,
               overridePlaybackRmsMin > ceiling {
                effectiveActiveThreshold = max(overridePlaybackRmsMin, floorDerived)
            } else {
                effectiveActiveThreshold = max(
                    playbackRmsMin,
                    min(floorDerived, ceiling)
                )
            }
        } else if fullDuplexAecPlaybackActive {
            let aecPlaybackRmsMin = overridePlaybackRmsMin ?? Self.fullDuplexAecPlaybackRmsMin
            let floorDerived = safeFloor * Self.fullDuplexAecPlaybackFloorMult
            if let overridePlaybackRmsMin,
               overridePlaybackRmsMin > Self.fullDuplexAecPlaybackRmsCeiling {
                effectiveActiveThreshold = max(overridePlaybackRmsMin, floorDerived)
            } else {
                effectiveActiveThreshold = max(
                    aecPlaybackRmsMin,
                    min(floorDerived, Self.fullDuplexAecPlaybackRmsCeiling)
                )
            }
        } else {
            let ceiling = input.whisperSafe
                ? Self.whisperSafeIdleRmsCeiling
                : Self.nonWhisperIdleRmsCeiling
            let floorDerived = safeFloor * idleFloorMult
            if let overrideIdleRmsMin, overrideIdleRmsMin > ceiling {
                effectiveActiveThreshold = max(overrideIdleRmsMin, floorDerived)
            } else {
                effectiveActiveThreshold = max(
                    idleRmsMin,
                    min(floorDerived, ceiling)
                )
            }
        }

        let preRollScale = safeSampleRate / Self.referenceSampleRate
        let maxIdlePreRollSamples = Int(
            round(((Self.referenceSampleRate * effectivePreRollMs) / 1000.0) * preRollScale)
        )
        let maxPlaybackPreRollSamples = min(
            maxIdlePreRollSamples,
            Int(round(Double(maxPlaybackPreRollSamples16k) * preRollScale))
        )

        return GateParameters(
            effectiveHangoverMs: effectiveHangoverMs,
            effectivePlaybackHangoverMs: effectivePlaybackHangoverMs,
            effectiveMinOnsetMs: effectiveMinOnsetMs,
            safeNowMs: safeNowMs,
            frameRms: frameRms,
            safeSampleRate: safeSampleRate,
            safeSamples: safeSamples,
            frameStepMs: frameStepMs,
            effectivePlaybackActive: effectivePlaybackActive,
            fullDuplexAecPlaybackActive: fullDuplexAecPlaybackActive,
            effectiveActiveThreshold: effectiveActiveThreshold,
            maxIdlePreRollSamples: maxIdlePreRollSamples,
            maxPlaybackPreRollSamples: maxPlaybackPreRollSamples,
            effectiveOpenStreamDuringAecPlayback: effectiveOpenStreamDuringAecPlayback,
            effectivePostPlaybackOpenWindowMs: effectivePostPlaybackOpenWindowMs,
            effectiveConversationalHoldMs: effectiveConversationalHoldMs,
            effectiveComfortFloorGain: effectiveComfortFloorGain,
            effectiveComfortFloorCrossfadeMs: effectiveComfortFloorCrossfadeMs
        )
    }

    public init(initialConfig: LiveSpeechGateConfig? = nil) {
        if let initialConfig {
            updateConfig(initialConfig)
        }
    }

    public func updateConfig(_ config: LiveSpeechGateConfig?) {
        var next = LiveSpeechGateConfig()
        if let config {
            if let v = config.idleRmsMin, v.isFinite, v >= 0 { next.idleRmsMin = v }
            if let v = config.idleFloorMult, v.isFinite, v > 0 { next.idleFloorMult = v }
            if let v = config.playbackRmsMin, v.isFinite, v >= 0 { next.playbackRmsMin = v }
            if let v = config.hangoverMs, v.isFinite, v >= 0 { next.hangoverMs = v }
            if let v = config.playbackHangoverMs, v.isFinite, v >= 0 { next.playbackHangoverMs = v }
            if let v = config.preRollMs, v.isFinite, v >= 0 { next.preRollMs = v }
            if let v = config.minOnsetMs, v.isFinite, v >= 0 { next.minOnsetMs = v }
            if let v = config.openStreamDuringAecPlayback { next.openStreamDuringAecPlayback = v }
            if let v = config.postPlaybackOpenWindowMs, v.isFinite, v >= 0 {
                next.postPlaybackOpenWindowMs = v
            }
            if let v = config.conversationalHoldMs, v.isFinite, v >= 0 {
                next.conversationalHoldMs = v
            }
            if let v = config.comfortFloorGain, v.isFinite, v >= 0 {
                next.comfortFloorGain = min(1.0, v)
            }
            if let v = config.comfortFloorCrossfadeMs, v.isFinite, v >= 0 {
                next.comfortFloorCrossfadeMs = v
            }
        }
        let resolved = next
        lock.withLock { state in
            state.config = resolved
            if resolved.preRollMs == 0 {
                state.preRoll.removeAll()
                state.preRollSamples = 0
            }
        }
    }

    private static func resetPreRollAndPhase(in state: inout State) {
        state.preRoll.removeAll()
        state.preRollSamples = 0
        state.consecutiveSoftMs = 0
        let hadSpeech = state.phase.hasSpeechInTurn
        state.phase = hadSpeech ? .closedAfterSpeech : .idle
        state.wasPlaybackActive = false
        state.streamingMode = .legacy
        state.postPlaybackOpenUntilMs = 0
    }

    public func reset() {
        lock.withLock { state in
            state.preRoll.removeAll()
            state.preRollSamples = 0
            state.pendingSilenceSkipSamples = 0
            state.phase = .idle
            state.consecutiveSoftMs = 0
            state.lastGateOpenAtMs = 0
            state.wasPlaybackActive = false
            state.streamingMode = .legacy
            state.postPlaybackOpenUntilMs = 0
        }
    }

    public func onShielded() {
        lock.withLock { state in
            // Debts from a flushed pre-roll must not skip silence frames after the
            // shield reset boundary (the upstream clock restarts cleanly here).
            state.pendingSilenceSkipSamples = 0
            Self.resetPreRollAndPhase(in: &state)
        }
    }

    /// Closes the gate and clears buffered pre-roll on a shielded frame while repaying any
    /// existing pre-roll audio-clock debt by suppressing an equal number of shielded silence
    /// frames. Returns `true` when the caller should skip emitting `[silence]` for this frame.
    public func consumeShieldedFrame(samples: Int) -> Bool {
        lock.withLock { state in
            Self.resetPreRollAndPhase(in: &state)
            if state.pendingSilenceSkipSamples > 0 {
                state.pendingSilenceSkipSamples = max(
                    0,
                    state.pendingSilenceSkipSamples - max(1, samples)
                )
                return true
            }
            return false
        }
    }

    public func onTurnCompleted() {
        lock.withLock { state in
            // turnComplete during an open gate or hangover preserves speech for the
            // ongoing turn; once the gate is fully closed, the next turn starts clean.
            if !state.phase.isOpen {
                state.phase = .idle
            }
        }
    }

    public var isGateOpen: Bool {
        lock.withLock { $0.phase.isOpen }
    }

    public var hasSentSpeechSinceTurnReset: Bool {
        lock.withLock { $0.phase.hasSpeechInTurn }
    }

    public func hasRecentSpeechActivity(nowMs: Double = ProcessInfo.processInfo.systemUptime * 1000, windowMs: Double = 5000) -> Bool {
        lock.withLock { state in
            if state.phase.hasSpeechInTurn { return true }
            guard state.lastGateOpenAtMs > 0 else { return false }
            return (nowMs - state.lastGateOpenAtMs) <= windowMs
        }
    }

    public static func coalescePcm16Base64Chunks(
        _ chunks: [String],
        maxSingleFrameBytes: Int = coalesceSingleMaxBytes
    ) -> [String] {
        guard chunks.count > 1 else { return chunks }
        var decoded: [Data] = []
        var totalBytes = 0

        for chunk in chunks where !chunk.isEmpty {
            guard let data = Data(base64Encoded: chunk) else { return chunks }
            let evenLen = data.count - (data.count % 2)
            if evenLen < 2 { return chunks }
            decoded.append(evenLen == data.count ? data : Data(data.prefix(evenLen)))
            totalBytes += evenLen
        }

        guard decoded.count > 1, totalBytes >= 2 else { return chunks }
        let coalesced = PCMCodec.coalescePCM16Chunks(decoded, maxChunkBytes: maxSingleFrameBytes)
        return coalesced.map { $0.base64EncodedString() }
    }

    private enum EvalAction {
        case direct(
            frames: [FramePayload],
            gateOpen: Bool,
            hasSpeechInTurn: Bool,
            isActiveSpeech: Bool,
            streamState: SpeechGateStreamState
        )
        case coalescePreRoll([FramePayload])
        case boundaryFade(payload: FramePayload, sampleRate: Double, hasSpeechInTurn: Bool)
    }

    private struct RawGateOutcome {
        let frames: [FramePayload]
        let gateOpen: Bool
        let hasSpeechInTurn: Bool
        let isActiveSpeech: Bool
        let streamState: SpeechGateStreamState
    }

    private static func appendPreRollEntry(
        state: inout State,
        payload: FramePayload,
        samples: Int,
        limitSamples: Int,
        sentAsSilence: Bool
    ) {
        guard limitSamples > 0 else {
            state.preRoll.removeAll()
            state.preRollSamples = 0
            return
        }
        state.preRoll.append(
            PreRollEntry(
                payload: payload,
                samples: samples,
                sentAsSilence: sentAsSilence
            )
        )
        state.preRollSamples += samples
        while state.preRoll.count > 1 {
            let oldest = state.preRoll[0]
            if state.preRollSamples - oldest.samples < limitSamples {
                break
            }
            let removed = state.preRoll.removeFirst()
            state.preRollSamples -= removed.samples
        }
    }

    private static func crossfadeTotalSamples(
        crossfadeMs: Double,
        sampleRate: Double
    ) -> Int {
        guard crossfadeMs.isFinite && crossfadeMs > 0 else { return 0 }
        let samples = (crossfadeMs / 1000.0) * sampleRate
        guard samples.isFinite && samples > 0 else { return 0 }
        return max(1, Int(jsRound(samples)))
    }

    private static func coalescePayloads(_ payloads: [FramePayload]) -> [FramePayload] {
        // Preserve legacy passthrough behavior for invalid/non-canonical Base64 inputs.
        if payloads.contains(where: { !$0.isDecodableBase64 }) {
            return payloads
        }
        let raw = payloads.map(\.pcm16)
        let coalesced = PCMCodec.coalescePCM16Chunks(raw, maxChunkBytes: Self.coalesceSingleMaxBytes)
        if coalesced.count == raw.count, zip(coalesced, raw).allSatisfy({ $0 == $1 }) {
            return payloads
        }
        return coalesced.map(FramePayload.raw)
    }

    private static func rawInput(
        from input: SpeechGateFrameInput,
        pcmPayload: FramePayload,
        silencePayload: FramePayload
    ) -> SpeechGateRawFrameInput {
        SpeechGateRawFrameInput(
            pcm16: pcmPayload.pcm16,
            silencePCM16: silencePayload.pcm16,
            samplesLength: input.samplesLength,
            frameRms: input.frameRms,
            noiseFloor: input.noiseFloor,
            isProcessorSpeech: input.isProcessorSpeech,
            isRejectedNoise: input.isRejectedNoise,
            playbackActive: input.playbackActive,
            simultaneousMode: input.simultaneousMode,
            nowMs: input.nowMs,
            frameDurationMs: input.frameDurationMs,
            sampleRate: input.sampleRate,
            whisperSafe: input.whisperSafe,
            aecConfirmedOn: input.aecConfirmedOn,
            coalescePreRoll: input.coalescePreRoll,
            applyBoundaryFade: input.applyBoundaryFade,
            config: input.config,
            fullDuplexAec: input.fullDuplexAec
        )
    }

    /// Base64 compatibility wrapper. Decodes once, evaluates on the raw PCM16 engine, and
    /// re-encodes outputs so existing callers/tests observe identical results.
    public func evaluateFrame(_ input: SpeechGateFrameInput) -> SpeechGateFrameResult {
        let pcmPayload = FramePayload.legacy(input.pcmBase64)
        let silencePayload = FramePayload.legacy(input.silenceBase64)
        let rawInput = Self.rawInput(
            from: input,
            pcmPayload: pcmPayload,
            silencePayload: silencePayload
        )
        let outcome = evaluatePayloads(
            rawInput,
            pcmPayload: pcmPayload,
            silencePayload: silencePayload
        )
        return SpeechGateFrameResult(
            framesToSend: outcome.frames.map(\.base64Representation),
            framesPCM16: [],
            gateOpen: outcome.gateOpen,
            hasSpeechInTurn: outcome.hasSpeechInTurn,
            isActiveSpeech: outcome.isActiveSpeech,
            streamState: outcome.streamState
        )
    }

    /// Zero-copy raw PCM16LE path: no Base64 decode/encode allocations.
    public func evaluateRawFrame(_ input: SpeechGateRawFrameInput) -> SpeechGateFrameResult {
        let outcome = evaluatePayloads(
            input,
            pcmPayload: .raw(input.pcm16),
            silencePayload: .raw(input.silencePCM16)
        )
        return SpeechGateFrameResult(
            framesToSend: [],
            framesPCM16: outcome.frames.map(\.pcm16),
            gateOpen: outcome.gateOpen,
            hasSpeechInTurn: outcome.hasSpeechInTurn,
            isActiveSpeech: outcome.isActiveSpeech,
            streamState: outcome.streamState
        )
    }

    private func evaluatePayloads(
        _ input: SpeechGateRawFrameInput,
        pcmPayload: FramePayload,
        silencePayload: FramePayload
    ) -> RawGateOutcome {
        let action: EvalAction = lock.withLock { state in
            let params = Self.resolveParameters(
                input: input,
                config: state.config,
                maxPlaybackPreRollSamples16k: maxPlaybackPreRollSamples16k
            )

            let wasOpenAtStart = state.phase.isOpen

            if params.effectivePlaybackActive && !state.wasPlaybackActive {
                state.consecutiveSoftMs = 0
                while !state.preRoll.isEmpty && state.preRollSamples > params.maxPlaybackPreRollSamples {
                    let removed = state.preRoll.removeFirst()
                    state.preRollSamples = max(0, state.preRollSamples - removed.samples)
                }
                if case .open(let hangoverRemainingMs) = state.phase {
                    if input.simultaneousMode {
                        // Mid-utterance simultaneous playback start: clamp hangover smoothly
                        // instead of closing on a transient inter-syllable dip.
                        state.phase = .open(
                            hangoverRemainingMs: min(hangoverRemainingMs, params.effectivePlaybackHangoverMs)
                        )
                    } else {
                        let isLoudBargeIn = params.frameRms >= params.effectiveActiveThreshold
                        if isLoudBargeIn {
                            state.phase = .open(
                                hangoverRemainingMs: min(hangoverRemainingMs, params.effectivePlaybackHangoverMs)
                            )
                        } else {
                            state.phase = .closedAfterSpeech
                        }
                    }
                }
            }
            state.wasPlaybackActive = params.effectivePlaybackActive

            let playbackStreamEligible =
                input.fullDuplexAec && params.effectiveOpenStreamDuringAecPlayback
            if playbackStreamEligible && input.playbackActive {
                let untilMs = params.safeNowMs + params.effectivePostPlaybackOpenWindowMs
                if !state.postPlaybackOpenUntilMs.isFinite || untilMs > state.postPlaybackOpenUntilMs {
                    state.postPlaybackOpenUntilMs = untilMs
                }
                state.streamingMode = .playbackOpen
                state.preRoll.removeAll()
                state.preRollSamples = 0
                state.pendingSilenceSkipSamples = 0
            }
            if !playbackStreamEligible {
                state.postPlaybackOpenUntilMs = 0
                if state.streamingMode == .playbackOpen {
                    state.streamingMode = .legacy
                }
            }
            let inPlaybackOpenWindow = playbackStreamEligible
                && (input.playbackActive || params.safeNowMs < state.postPlaybackOpenUntilMs)
            var didPlaybackWindowExpire = false
            if inPlaybackOpenWindow {
                state.streamingMode = .playbackOpen
                state.preRoll.removeAll()
                state.preRollSamples = 0
                state.pendingSilenceSkipSamples = 0
            } else if state.streamingMode == .playbackOpen {
                state.streamingMode = .legacy
                didPlaybackWindowExpire = true
            }

            // isRejectedNoise is advisory only: never hard-reset soft onset or veto speech between
            // 1.0x and 1.45x threshold. It only adds a small 20 ms onset cushion so real Thai speech
            // in a café/restaurant can never be permanently blocked.
            let rejectedNoiseOnsetPenaltyMs: Double = input.isRejectedNoise ? Self.rejectedNoisePenaltyMs : 0.0
            let isPlaybackOnsetActive = params.effectivePlaybackActive
                || params.fullDuplexAecPlaybackActive
            if params.frameRms >= params.effectiveActiveThreshold {
                // Strong VPIO-confirmed idle speech gets a 2x onset step, while ordinary loud
                // frames (including non-speech 20 ms clicks/pops) still require two sustained
                // frames (40 ms) before opening. Weak idle frames below threshold still decay
                // gently instead of resetting soft Thai consonant progress.
                let isProcessorConfirmedStrongIdle =
                    !isPlaybackOnsetActive
                    && input.isProcessorSpeech
                    && params.frameRms >= params.effectiveActiveThreshold * 1.8
                let onsetGain = isProcessorConfirmedStrongIdle
                    ? params.frameStepMs * 2.0
                    : params.frameStepMs
                state.consecutiveSoftMs = min(
                    Self.maximumConsecutiveSoftMs,
                    state.consecutiveSoftMs + onsetGain
                )
            } else if isPlaybackOnsetActive || state.phase.isOpen {
                // During playback onset/hangover keep the hard reset so transient residual echo
                // spikes can never accumulate into a false barge-in. Once the gate is already
                // open, onset progress must not keep re-arming it through weak inter-syllable
                // gaps; hangover owns closure instead.
                state.consecutiveSoftMs = 0
            } else {
                // Idle onset: decay gently across brief consonant dips instead of discarding
                // accumulated far-side/soft Thai speech progress on a single weak 20ms frame.
                state.consecutiveSoftMs = max(
                    0,
                    state.consecutiveSoftMs - params.frameStepMs * 0.5
                )
            }

            let activeSpeechDetected: Bool
            let frameIsActiveSpeech: Bool
            if params.fullDuplexAecPlaybackActive {
                if wasOpenAtStart {
                    if params.effectiveOpenStreamDuringAecPlayback {
                        // In conversational open-stream mode keep the gate/UI speech flags
                        // tied to actual speech energy during playback so residual echo or
                        // silence cannot hold the gate open or false-trigger ducking.
                        let frameHasSpeech = params.frameRms >= params.effectiveActiveThreshold
                        activeSpeechDetected = frameHasSpeech
                        frameIsActiveSpeech = frameHasSpeech
                    } else {
                        // Legacy full-duplex behavior: never slam an open gate shut during
                        // acoustically-cancelled playback, but only report `isActiveSpeech`
                        // when this frame actually contains processor speech or meets the
                        // active RMS threshold.
                        activeSpeechDetected = true
                        frameIsActiveSpeech = input.isProcessorSpeech
                            || params.frameRms >= params.effectiveActiveThreshold
                    }
                } else {
                    // Closed gate during full-duplex AEC playback: moderate 60 ms onset, but
                    // strong VPIO-confirmed partner replies above 1.6x threshold use a 40 ms
                    // (2-frame) onset so their leading syllable is not clipped. Weak or
                    // residual frames still need the full 60-80 ms sustained onset.
                    let playbackOnsetMs = Self.playbackOnsetMs + rejectedNoiseOnsetPenaltyMs
                    let isStrongProcessorReply = input.isProcessorSpeech
                        && params.frameRms >= params.effectiveActiveThreshold * 1.6
                    let effectiveOnsetMs = isStrongProcessorReply
                        ? Self.softOnsetMs
                        : playbackOnsetMs
                    activeSpeechDetected = state.consecutiveSoftMs >= effectiveOnsetMs
                    frameIsActiveSpeech = activeSpeechDetected
                }
            } else if params.effectivePlaybackActive {
                let playbackOnsetMs = Self.playbackOnsetMs + rejectedNoiseOnsetPenaltyMs
                activeSpeechDetected = state.phase.isOpen
                    ? (params.frameRms >= params.effectiveActiveThreshold)
                    : (state.consecutiveSoftMs >= playbackOnsetMs)
                frameIsActiveSpeech = activeSpeechDetected
            } else {
                let effectiveOnsetMs = params.effectiveMinOnsetMs + rejectedNoiseOnsetPenaltyMs
                activeSpeechDetected = input.isProcessorSpeech
                    || state.consecutiveSoftMs >= effectiveOnsetMs
                frameIsActiveSpeech = activeSpeechDetected
            }

            if activeSpeechDetected {
                let wasClosed = !state.phase.isOpen
                state.streamingMode = inPlaybackOpenWindow ? .playbackOpen : .legacy
                state.phase = .open(
                    hangoverRemainingMs: params.effectivePlaybackActive
                        ? params.effectivePlaybackHangoverMs
                        : params.effectiveHangoverMs
                )
                state.lastGateOpenAtMs = params.safeNowMs

                if wasClosed && !state.preRoll.isEmpty {
                    var flushed = state.preRoll.map(\.payload)
                    // Only frames whose time was already represented by upstream silence add to
                    // the audio-clock debt. Frames captured during debt repayment were never sent.
                    for entry in state.preRoll where entry.sentAsSilence {
                        state.pendingSilenceSkipSamples += entry.samples
                    }
                    // Defensively bound pre-roll debt to one pre-roll window so repeated
                    // rapid speech/shield transitions can never accumulate unbounded drift.
                    state.pendingSilenceSkipSamples = min(
                        state.pendingSilenceSkipSamples,
                        max(0, params.maxIdlePreRollSamples)
                    )
                    state.preRoll.removeAll()
                    state.preRollSamples = 0
                    flushed.append(pcmPayload)
                    if input.coalescePreRoll {
                        return .coalescePreRoll(flushed)
                    }
                    return .direct(
                        frames: flushed,
                        gateOpen: true,
                        hasSpeechInTurn: true,
                        isActiveSpeech: frameIsActiveSpeech,
                        streamState: .unitySpeech
                    )
                }

                return .direct(
                    frames: [pcmPayload],
                    gateOpen: true,
                    hasSpeechInTurn: true,
                    isActiveSpeech: frameIsActiveSpeech,
                    streamState: .unitySpeech
                )
            }

            if case .open(var hangoverRemainingMs) = state.phase, hangoverRemainingMs > 0 {
                hangoverRemainingMs = max(0, hangoverRemainingMs - params.frameStepMs)
                if hangoverRemainingMs > 0 {
                    state.phase = .open(hangoverRemainingMs: hangoverRemainingMs)
                    state.lastGateOpenAtMs = params.safeNowMs
                    return .direct(
                        frames: [pcmPayload],
                        gateOpen: true,
                        hasSpeechInTurn: state.phase.hasSpeechInTurn,
                        isActiveSpeech: false,
                        streamState: .unitySpeech
                    )
                }
            }

            // Only clear active-frame speech after hangover frames have been emitted:
            // a turnComplete arriving during hangover must preserve hasSpeechInTurn
            // instead of treating emitted hangover audio as silence.
            let preRollLimitSamples = params.effectivePlaybackActive
                ? params.maxPlaybackPreRollSamples
                : params.maxIdlePreRollSamples
            state.phase = state.phase.hasSpeechInTurn ? .closedAfterSpeech : .idle
            let closedHasSpeechInTurn = state.phase.hasSpeechInTurn

            if inPlaybackOpenWindow {
                state.streamingMode = .playbackOpen
                state.preRoll.removeAll()
                state.preRollSamples = 0
                state.pendingSilenceSkipSamples = 0
                return .direct(
                    frames: [pcmPayload],
                    gateOpen: false,
                    hasSpeechInTurn: closedHasSpeechInTurn,
                    isActiveSpeech: false,
                    streamState: .unityPlaybackOpen
                )
            }

            let effectiveFloorGain = params.effectiveComfortFloorGain
            let floorActive = effectiveFloorGain > 0
            let crossfadeTotal = Self.crossfadeTotalSamples(
                crossfadeMs: params.effectiveComfortFloorCrossfadeMs,
                sampleRate: params.safeSampleRate
            )
            let hangoverExpiredThisFrame = wasOpenAtStart
            var startHoldRemainingMs: Double?
            var shouldStartCrossfade = false
            var shouldEmitFloorDirectly = false

            switch state.streamingMode {
            case .playbackOpen:
                state.streamingMode = .legacy
                if hangoverExpiredThisFrame {
                    if params.effectiveConversationalHoldMs > 0 {
                        let remaining = max(
                            0,
                            params.effectiveConversationalHoldMs - params.effectiveHangoverMs
                        )
                        if remaining > 0 {
                            startHoldRemainingMs = remaining
                        } else if floorActive {
                            shouldStartCrossfade = true
                        }
                    } else if floorActive {
                        shouldStartCrossfade = true
                    }
                } else if didPlaybackWindowExpire {
                    if params.effectiveConversationalHoldMs > 0 {
                        startHoldRemainingMs = params.effectiveConversationalHoldMs
                    } else if floorActive {
                        shouldStartCrossfade = true
                    }
                } else if floorActive {
                    shouldEmitFloorDirectly = true
                }
            case .conversationalHold(let remaining):
                if remaining > 0 {
                    state.streamingMode = .conversationalHold(
                        remainingMs: max(0, remaining - params.frameStepMs)
                    )
                    state.preRoll.removeAll()
                    state.preRollSamples = 0
                    return .direct(
                        frames: [pcmPayload],
                        gateOpen: false,
                        hasSpeechInTurn: closedHasSpeechInTurn,
                        isActiveSpeech: false,
                        streamState: .unityConversationalHold
                    )
                }
                if floorActive {
                    shouldStartCrossfade = true
                } else {
                    state.streamingMode = .legacy
                }
            case .comfortCrossfade(let offset):
                if !floorActive {
                    state.streamingMode = .legacy
                } else if crossfadeTotal <= 0 || offset >= crossfadeTotal {
                    state.streamingMode = .comfortFloor
                    shouldEmitFloorDirectly = true
                } else {
                    let ramp = PCMCodec.applyGainRampPCM16(
                        pcmPayload.pcm16,
                        startGain: 1.0,
                        endGain: effectiveFloorGain,
                        rampTotalSamples: crossfadeTotal,
                        rampOffsetSamples: offset
                    )
                    let nextOffset = ramp.nextOffsetSamples
                    state.streamingMode = nextOffset >= crossfadeTotal
                        ? .comfortFloor
                        : .comfortCrossfade(offsetSamples: nextOffset)
                    return .direct(
                        frames: [FramePayload.raw(ramp.data)],
                        gateOpen: false,
                        hasSpeechInTurn: closedHasSpeechInTurn,
                        isActiveSpeech: false,
                        streamState: .comfortCrossfade
                    )
                }
            case .comfortFloor:
                if !floorActive {
                    state.streamingMode = .legacy
                } else {
                    shouldEmitFloorDirectly = true
                }
            case .legacy:
                if hangoverExpiredThisFrame {
                    if params.effectiveConversationalHoldMs > 0 {
                        let remaining = max(
                            0,
                            params.effectiveConversationalHoldMs - params.effectiveHangoverMs
                        )
                        if remaining > 0 {
                            startHoldRemainingMs = remaining
                        } else if floorActive {
                            shouldStartCrossfade = true
                        }
                    } else if floorActive {
                        shouldStartCrossfade = true
                    }
                } else if didPlaybackWindowExpire {
                    if params.effectiveConversationalHoldMs > 0 {
                        startHoldRemainingMs = params.effectiveConversationalHoldMs
                    } else if floorActive {
                        shouldStartCrossfade = true
                    }
                } else if floorActive {
                    shouldEmitFloorDirectly = true
                }
            }

            if let remaining = startHoldRemainingMs {
                state.streamingMode = .conversationalHold(
                    remainingMs: max(0, remaining - params.frameStepMs)
                )
                state.preRoll.removeAll()
                state.preRollSamples = 0
                return .direct(
                    frames: [pcmPayload],
                    gateOpen: false,
                    hasSpeechInTurn: closedHasSpeechInTurn,
                    isActiveSpeech: false,
                    streamState: .unityConversationalHold
                )
            }

            if shouldStartCrossfade {
                if crossfadeTotal <= 0 {
                    state.streamingMode = .comfortFloor
                    shouldEmitFloorDirectly = true
                } else {
                    let ramp = PCMCodec.applyGainRampPCM16(
                        pcmPayload.pcm16,
                        startGain: 1.0,
                        endGain: effectiveFloorGain,
                        rampTotalSamples: crossfadeTotal,
                        rampOffsetSamples: 0
                    )
                    let nextOffset = ramp.nextOffsetSamples
                    state.streamingMode = nextOffset >= crossfadeTotal
                        ? .comfortFloor
                        : .comfortCrossfade(offsetSamples: nextOffset)
                    return .direct(
                        frames: [FramePayload.raw(ramp.data)],
                        gateOpen: false,
                        hasSpeechInTurn: closedHasSpeechInTurn,
                        isActiveSpeech: false,
                        streamState: .comfortCrossfade
                    )
                }
            }

            if shouldEmitFloorDirectly {
                state.streamingMode = .comfortFloor
                let skipFrame = state.pendingSilenceSkipSamples > 0
                if skipFrame {
                    state.pendingSilenceSkipSamples = max(
                        0,
                        state.pendingSilenceSkipSamples - params.safeSamples
                    )
                }
                Self.appendPreRollEntry(
                    state: &state,
                    payload: pcmPayload,
                    samples: params.safeSamples,
                    limitSamples: params.maxIdlePreRollSamples,
                    sentAsSilence: !skipFrame && !input.upstreamSilenceSuppressed
                )
                if skipFrame {
                    return .direct(
                        frames: [],
                        gateOpen: false,
                        hasSpeechInTurn: closedHasSpeechInTurn,
                        isActiveSpeech: false,
                        streamState: .comfortFloor
                    )
                }
                let scaled = FramePayload.raw(
                    PCMCodec.scalePCM16(pcmPayload.pcm16, gain: effectiveFloorGain)
                )
                return .direct(
                    frames: [scaled],
                    gateOpen: false,
                    hasSpeechInTurn: closedHasSpeechInTurn,
                    isActiveSpeech: false,
                    streamState: .comfortFloor
                )
            }

            let willApplyBoundaryFade = wasOpenAtStart && input.applyBoundaryFade

            if willApplyBoundaryFade {
                return .boundaryFade(
                    payload: pcmPayload,
                    sampleRate: params.safeSampleRate,
                    hasSpeechInTurn: state.phase.hasSpeechInTurn
                )
            }

            // Repay pre-roll audio sent ahead of real time by skipping idle silence frames.
            // Skipping a whole frame can undershoot by at most one frame (<20 ms), which is safe.
            let skipIdleSilence = state.pendingSilenceSkipSamples > 0
            if skipIdleSilence {
                state.pendingSilenceSkipSamples = max(0, state.pendingSilenceSkipSamples - params.safeSamples)
            }

            if preRollLimitSamples <= 0 {
                state.preRoll.removeAll()
                state.preRollSamples = 0
            } else {
                state.preRoll.append(
                    PreRollEntry(
                        payload: pcmPayload,
                        samples: params.safeSamples,
                        sentAsSilence: !skipIdleSilence && !input.upstreamSilenceSuppressed
                    )
                )
                state.preRollSamples += params.safeSamples
                while state.preRoll.count > 1 {
                    let oldest = state.preRoll[0]
                    if state.preRollSamples - oldest.samples < preRollLimitSamples {
                        break
                    }
                    let removed = state.preRoll.removeFirst()
                    state.preRollSamples -= removed.samples
                }
            }

            if skipIdleSilence {
                return .direct(
                    frames: [],
                    gateOpen: false,
                    hasSpeechInTurn: state.phase.hasSpeechInTurn,
                    isActiveSpeech: false,
                    streamState: .closedSilence
                )
            }

            return .direct(
                frames: [silencePayload],
                gateOpen: false,
                hasSpeechInTurn: state.phase.hasSpeechInTurn,
                isActiveSpeech: false,
                streamState: .closedSilence
            )
        }

        switch action {
        case .direct(
            let frames,
            let gateOpen,
            let hasSpeechInTurn,
            let isActiveSpeech,
            let streamState
        ):
            return RawGateOutcome(
                frames: frames,
                gateOpen: gateOpen,
                hasSpeechInTurn: hasSpeechInTurn,
                isActiveSpeech: isActiveSpeech,
                streamState: streamState
            )
        case .coalescePreRoll(let flushed):
            return RawGateOutcome(
                frames: Self.coalescePayloads(flushed),
                gateOpen: true,
                hasSpeechInTurn: true,
                isActiveSpeech: true,
                streamState: .unitySpeech
            )
        case .boundaryFade(let payload, let sampleRate, let hasSpeechInTurn):
            let faded: FramePayload
            if payload.isDecodableBase64 {
                faded = .raw(
                    PCMCodec.applyFadeOutPCM16(
                        payload.pcm16,
                        fadeMs: Self.boundaryFadeMs,
                        sampleRate: sampleRate
                    )
                )
            } else {
                faded = payload
            }
            return RawGateOutcome(
                frames: [faded],
                gateOpen: false,
                hasSpeechInTurn: hasSpeechInTurn,
                isActiveSpeech: false,
                streamState: .closedSilence
            )
        }
    }
}
