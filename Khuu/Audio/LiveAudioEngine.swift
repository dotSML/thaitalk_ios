import KhuuCore
import AVFAudio
import Foundation
import os

public enum AudioOutputBus: String, Sendable, Equatable {
    case defaultBus
    case speakerOnly
    case earbudsOnly
}

/// Pure bus routing for Shared AirPods (one bud each). The left-pod wearer's own language goes to
/// the `.earbudsOnly` bus (earbud lane, panned hard left); the other language goes to the
/// `.speakerOnly` bus (speaker lane, panned hard right).
public enum SharedAirPodsSplitRouting {
    public static func outputBus(
        forTargetLanguage targetLang: LanguageCode?,
        leftEarbudWearer: DualRouteEarbudWearer,
        partnerLanguage: LanguageCode
    ) -> AudioOutputBus {
        guard let targetLang else { return .earbudsOnly }
        let leftWearerLang: LanguageCode = leftEarbudWearer == .thai ? .th : partnerLanguage
        return targetLang == leftWearerLang ? .earbudsOnly : .speakerOnly
    }
}

public struct CaptureFrameEvent: Sendable {
    public let framesBase64: [String]
    /// Raw PCM16LE capture frames populated on the zero-copy hot path (`framesBase64` stays empty).
    public let framesPCM16: [Data]
    public let sampleRate: Int
    public let frameRms: Double
    public let noiseFloor: Double
    public let gateOpen: Bool
    /// True only when active speech was detected on this frame (excludes hangover tails).
    public let isActiveSpeech: Bool
    public let shielded: Bool
    public let shieldReason: EchoShieldReason
    public let peak: Float
    public let clippedSamples: Int
    public let clippingRatio: Double
    public let levelNormalized: Double
    public let speechConfidence: Double
    public let rejectedNoiseConfidence: Double
    public let isAmbientNoisy: Bool
    public let shouldUpdateUI: Bool
    /// Per-emitted-frame telemetry sidecar aligned 1-to-1 with `framesPCM16` (for KPA2 & Stage E).
    public let frameTelemetry: [CaptureFrameTelemetry]
    /// Latest Silero VAD speech probability in `[0, 1]` when Silero is active (`nil` on fallback).
    public let sileroSpeechProb: Double?

    public init(
        framesBase64: [String],
        sampleRate: Int,
        frameRms: Double,
        noiseFloor: Double,
        gateOpen: Bool,
        shielded: Bool,
        shieldReason: EchoShieldReason,
        peak: Float,
        clippedSamples: Int,
        clippingRatio: Double,
        levelNormalized: Double,
        speechConfidence: Double,
        rejectedNoiseConfidence: Double,
        isAmbientNoisy: Bool,
        shouldUpdateUI: Bool = true,
        framesPCM16: [Data] = [],
        isActiveSpeech: Bool? = nil,
        frameTelemetry: [CaptureFrameTelemetry] = [],
        sileroSpeechProb: Double? = nil
    ) {
        self.framesBase64 = framesBase64
        self.framesPCM16 = framesPCM16
        self.sampleRate = sampleRate
        self.frameRms = frameRms
        self.noiseFloor = noiseFloor
        self.gateOpen = gateOpen
        self.isActiveSpeech = isActiveSpeech ?? gateOpen
        self.shielded = shielded
        self.shieldReason = shieldReason
        self.peak = peak
        self.clippedSamples = clippedSamples
        self.clippingRatio = clippingRatio
        self.levelNormalized = levelNormalized
        self.speechConfidence = speechConfidence
        self.rejectedNoiseConfidence = rejectedNoiseConfidence
        self.isAmbientNoisy = isAmbientNoisy
        self.shouldUpdateUI = shouldUpdateUI
        self.frameTelemetry = frameTelemetry
        self.sileroSpeechProb = sileroSpeechProb
    }
}

public struct PlaybackStateEvent: Sendable {
    public let isPlaying: Bool
    public let isSpeakerAudible: Bool
    public let remainingMs: Int
    public let hardwareTailMs: Int
    public let underrunCount: Int

    public init(
        isPlaying: Bool,
        isSpeakerAudible: Bool,
        remainingMs: Int,
        hardwareTailMs: Int,
        underrunCount: Int = 0
    ) {
        self.isPlaying = isPlaying
        self.isSpeakerAudible = isSpeakerAudible
        self.remainingMs = remainingMs
        self.hardwareTailMs = hardwareTailMs
        self.underrunCount = underrunCount
    }
}

public struct AudioCaptureConfig: Sendable {
    public var turnMode: String = "auto" // "auto" or "manual"
    public var fullDuplex: Bool = false
    public var voiceOutputMuted: Bool = false
    public var whisperSafe: Bool = true
    public var aecConfirmedOn: Bool = true
    public var voiceProcessingAGC: Bool = false
    public var vpioAdvancedDucking: Bool = false
    public var neuralVadEnabled: Bool = true
    public var ambientSoundAnalysisEnabled: Bool = true
    public var highPassCutoffHz: Double = 75.0
    public var outputBusGain: Double = 0.88
    public var allowOverUnityOutputGain: Bool = false
    public var playbackHighPassCutoffHz: Double = 160.0
    public var playbackPeakLimiterEnabled: Bool = true
    public var ttsOnsetRampMs: Double = 20.0
    public var vpioColdStartOnsetRampMs: Double = 200.0
    public var playbackFirstBurstCushionMs: Double = 55.0
    public var speechGateConfig: LiveSpeechGateConfig = LiveSpeechGateConfig()
    public var echoShieldConfig: AdaptiveEchoShieldConfig = AdaptiveEchoShieldConfig()
    public var echoPostPlaybackGateMs: Double = AdaptiveEchoShield.postPlaybackGateDefaultMs
    public var bargeInFadeOutMs: Double = 25.0
    public var narrowbandMode: Bool = false
    public var hardwareTailMs: Int = 120
    public var dualRouteSplitActive: Bool = false
    public var stereoEarbudSplitActive: Bool = false
    public var dualRouteTopology: DualRouteChannelTopology = DualRouteChannelTopology()
    /// True when output is isolated in earbuds/headphones (Shared AirPods, Headset / AirPods,
    /// or DualRoute earbuds-only) and can never acoustically bleed into the microphone.
    public var headsetOutputIsolated: Bool = false
    /// Simultaneous Speech: stream translated clauses mid-utterance with Soniox real-time voice.
    public var simultaneousSpeech: Bool = false
    /// Speakerphone output ducking target gain while simultaneous playback overlaps local speech.
    public var simultaneousSpeakerDuckGain: Double = 0.62
    /// Stop streaming uplink audio frames only after deep idle silence (`> 8 s` default).
    /// `0` disables idle pausing. Local VAD/speech gate keeps running at full 50 Hz.
    public var idleSilencePauseMs: Double = 8_000
    /// True in Auto mode when the active engine is Soniox STT-backed and keeps the
    /// socket alive via JSON ping/pong rather than requiring continuous audio frames.
    public var isSonioxIdlePauseEligible: Bool = false
    /// Tier 2 / T3.1 / Stage E tabletop DSP & benchmark toggles (all default ON for tabletop/Gathering).
    public var sileroVadEnabled: Bool = true
    /// CoreML compute units for Silero VAD: "cpuOnly" (default) or "cpuAndNeuralEngine".
    public var sileroComputeUnits: String = "cpuOnly"
    /// Upgrade capture HPF from 65 Hz 2nd-order to 75 Hz 4th-order Butterworth cascade.
    public var captureHpfOrder4: Bool = true
    /// VAD-gated, turn-aware slow upward leveler (+12 dB max, unity >= -27 dBFS).
    public var upwardLevelerEnabled: Bool = true
    /// 1 ms sub-frame median outlier meter + isolated mechanical impulse clamp (<= 3 ms).
    public var impulseClampEnabled: Bool = true
    /// Two-tier barge-in controller (Tier A reversible duck 0.5x, Tier B sustained/token stop).
    public var twoTierBargeInEnabled: Bool = true
    /// Emit KPA2 frames with embedded VAD/leveler/status telemetry when server negotiates v2.
    public var kpa2Enabled: Bool = true
    /// Record on-device Stage E tabletop benchmark JSONL + WAVs under Documents/TabletopBenchmarks.
    public var benchmarkRecordingEnabled: Bool = false

    public init() {}
}

/// Per-20ms-frame telemetry sidecar aligned with emitted PCM16 capture frames for KPA2 & Stage E logging.
public struct CaptureFrameTelemetry: Sendable, Equatable {
    public let sequence: UInt32
    public let timestampMs: Double
    public let frameRms: Double
    public let medRms: Double
    public let sileroSpeechProb: Double
    public let levelerGainDb: Double
    public let isPlaybackActive: Bool
    public let isVpioConverged: Bool
    public let isImpulseClamped: Bool

    public init(
        sequence: UInt32,
        timestampMs: Double,
        frameRms: Double,
        medRms: Double,
        sileroSpeechProb: Double,
        levelerGainDb: Double,
        isPlaybackActive: Bool,
        isVpioConverged: Bool,
        isImpulseClamped: Bool
    ) {
        self.sequence = sequence
        self.timestampMs = timestampMs
        self.frameRms = frameRms
        self.medRms = medRms
        self.sileroSpeechProb = sileroSpeechProb
        self.levelerGainDb = levelerGainDb
        self.isPlaybackActive = isPlaybackActive
        self.isVpioConverged = isVpioConverged
        self.isImpulseClamped = isImpulseClamped
    }
}

/// Logical owner of the shared audio engine's single-slot callbacks.
public enum AudioEngineCallbackOwner: String, Sendable, Equatable {
    case conversation
    case walkie
    case textTranslateDictation
}

/// Lease proving a ViewModel currently owns the engine's callback slots.
public struct AudioEngineOwnershipLease: Sendable, Equatable {
    public let owner: AudioEngineCallbackOwner
    public let generation: UInt64

    public init(owner: AudioEngineCallbackOwner, generation: UInt64) {
        self.owner = owner
        self.generation = generation
    }
}

public struct AudioEngineCallbacks: Sendable {
    public var onCaptureFrame: (@Sendable (CaptureFrameEvent) -> Void)?
    public var onCaptureFrameTelemetry: (@Sendable ([CaptureFrameTelemetry]) -> Void)?
    public var onBargeInStopRequested: (@Sendable () -> Void)?
    public var onPlaybackStateChanged: (@Sendable (PlaybackStateEvent) -> Void)?
    public var onEngineError: (@Sendable (String) -> Void)?
    public var onMutedSpeechDetected: (@Sendable () -> Void)?
    public var onAmbientNoisyChanged: (@Sendable (Bool) -> Void)?
    /// Lease-scoped state-change listener. Replaced by `acquireOwnership` and cleared by
    /// `releaseOwnership` atomically with the other callback slots.
    public var onStateChanged: (@Sendable () -> Void)?

    public init(
        onCaptureFrame: (@Sendable (CaptureFrameEvent) -> Void)? = nil,
        onCaptureFrameTelemetry: (@Sendable ([CaptureFrameTelemetry]) -> Void)? = nil,
        onBargeInStopRequested: (@Sendable () -> Void)? = nil,
        onPlaybackStateChanged: (@Sendable (PlaybackStateEvent) -> Void)? = nil,
        onEngineError: (@Sendable (String) -> Void)? = nil,
        onMutedSpeechDetected: (@Sendable () -> Void)? = nil,
        onAmbientNoisyChanged: (@Sendable (Bool) -> Void)? = nil,
        onStateChanged: (@Sendable () -> Void)? = nil
    ) {
        self.onCaptureFrame = onCaptureFrame
        self.onCaptureFrameTelemetry = onCaptureFrameTelemetry
        self.onBargeInStopRequested = onBargeInStopRequested
        self.onPlaybackStateChanged = onPlaybackStateChanged
        self.onEngineError = onEngineError
        self.onMutedSpeechDetected = onMutedSpeechDetected
        self.onAmbientNoisyChanged = onAmbientNoisyChanged
        self.onStateChanged = onStateChanged
    }
}

/// Protocol seam allowing deterministic unit testing of ViewModels without booting CoreAudio.
public protocol LiveAudioEngineProviding: AnyObject, Sendable {
    func notifyTurnCompleted(turnId: Int)
    func cancelLivePlayback(turnId: Int)
    func setModelResponding(_ responding: Bool, turnId: Int)
    var onCaptureFrame: (@Sendable (CaptureFrameEvent) -> Void)? { get set }
    var onPlaybackStateChanged: (@Sendable (PlaybackStateEvent) -> Void)? { get set }
    var onEngineError: (@Sendable (String) -> Void)? { get set }
    var onMutedSpeechDetected: (@Sendable () -> Void)? { get set }
    var onAmbientNoisyChanged: (@Sendable (Bool) -> Void)? { get set }
    var isVoiceProcessingActive: Bool { get }
    var isCapturing: Bool { get }
    var isCaptureRequestedOrActive: Bool { get }
    var isDualRouteChannelMapApplied: Bool { get }
    var hasPendingLivePlayback: Bool { get }

    func updateConfig(_ config: AudioCaptureConfig)
    func setMuted(_ muted: Bool)
    func setModelResponding(_ responding: Bool)
    func noteModelProgress()
    func setForcedHold(ms: Double)
    func notifyTurnCompleted()
    func hasRecentSpeechActivity(windowMs: Double) -> Bool
    func clearManualCaptureBuffer()
    func exportManualCaptureWavBase64() -> String?
    func stopCaptureAndExportManualWavBase64() async -> String?
    func takeCapturedTurnPCM24k(turnId: Int) -> Data?
    func startCapture(clearManualBuffer: Bool)
    func stopCapture()
    func stopAll()
    func startMicModeProbe() async throws
    func stopMicModeProbe()
    func enqueueLivePCM24k(base64: String, turnId: Int, bus: AudioOutputBus)
    func enqueueLivePCM24k(pcm16LE: Data, turnId: Int, bus: AudioOutputBus)
    func clearCapturedTurnAudio()
    func setStateChangeListener(_ listener: (@Sendable () -> Void)?)
    func flushLivePlayback()
    func playWavData(_ wavData: Data, playbackRate: Float, bus: AudioOutputBus, onComplete: (@Sendable () -> Void)?)
    func playWavData(
        _ wavData: Data,
        playbackRate: Float,
        bus: AudioOutputBus,
        isStandaloneHistoryReplay: Bool,
        onComplete: (@Sendable () -> Void)?
    )
    func stopReplay()
    @discardableResult
    func acquireOwnership(_ owner: AudioEngineCallbackOwner, callbacks: AudioEngineCallbacks) -> AudioEngineOwnershipLease
    func releaseOwnership(_ lease: AudioEngineOwnershipLease)
    func setExternalSpeechActive(_ active: Bool)
    func notifyAudioRouteChanged()
    func setBackgroundSuspended(_ suspended: Bool)
    func notifyProvisionalUserSpeechFromServer()
    var isBenchmarkRecording: Bool { get }
    var latestBenchmarkSessionDirectoryURL: URL? { get }
    @discardableResult
    func stopBenchmarkRecording() -> URL?
    func recordBenchmarkTtsPlayout(turnId: String, ttsText: String, startedAtMs: Double, endedAtMs: Double)
}

public extension LiveAudioEngineProviding {
    var isCapturing: Bool { true }
    var isCaptureRequestedOrActive: Bool { isCapturing }
    var hasPendingLivePlayback: Bool { false }
    var isBenchmarkRecording: Bool { false }
    var latestBenchmarkSessionDirectoryURL: URL? { nil }

    func notifyProvisionalUserSpeechFromServer() {}

    @discardableResult
    func stopBenchmarkRecording() -> URL? { nil }

    func recordBenchmarkTtsPlayout(turnId: String, ttsText: String, startedAtMs: Double, endedAtMs: Double) {}

    @discardableResult
    func acquireOwnership(_ owner: AudioEngineCallbackOwner, callbacks: AudioEngineCallbacks) -> AudioEngineOwnershipLease {
        onCaptureFrame = callbacks.onCaptureFrame
        onPlaybackStateChanged = callbacks.onPlaybackStateChanged
        onEngineError = callbacks.onEngineError
        onMutedSpeechDetected = callbacks.onMutedSpeechDetected
        onAmbientNoisyChanged = callbacks.onAmbientNoisyChanged
        setStateChangeListener(callbacks.onStateChanged)
        return AudioEngineOwnershipLease(owner: owner, generation: 0)
    }

    func releaseOwnership(_ lease: AudioEngineOwnershipLease) {
        onCaptureFrame = nil
        onPlaybackStateChanged = nil
        onEngineError = nil
        onMutedSpeechDetected = nil
        onAmbientNoisyChanged = nil
        setStateChangeListener(nil)
    }

    func setExternalSpeechActive(_ active: Bool) {}

    func notifyAudioRouteChanged() {}

    func setBackgroundSuspended(_ suspended: Bool) {}

    func notifyTurnCompleted(turnId: Int) { notifyTurnCompleted() }
    func cancelLivePlayback(turnId: Int) { flushLivePlayback() }
    func setModelResponding(_ responding: Bool, turnId: Int) { setModelResponding(responding) }

    func noteModelProgress() {}

    func hasRecentSpeechActivity() -> Bool {
        hasRecentSpeechActivity(windowMs: 5000)
    }

    func startCapture() {
        startCapture(clearManualBuffer: true)
    }

    func enqueueLivePCM24k(base64: String) {
        enqueueLivePCM24k(base64: base64, turnId: 0, bus: .defaultBus)
    }

    /// Default raw-PCM enqueue: converts to Base64 once and delegates to the legacy method.
    func enqueueLivePCM24k(pcm16LE: Data, turnId: Int, bus: AudioOutputBus) {
        guard let base64 = PCMCodec.base64PCM16(fromPCM16Data: pcm16LE) else { return }
        enqueueLivePCM24k(base64: base64, turnId: turnId, bus: bus)
    }

    func clearCapturedTurnAudio() {}
    func setStateChangeListener(_ listener: (@Sendable () -> Void)?) {}

    func playWavData(
        _ wavData: Data,
        playbackRate: Float,
        onComplete: (@Sendable () -> Void)?
    ) {
        playWavData(wavData, playbackRate: playbackRate, bus: .defaultBus, onComplete: onComplete)
    }

    /// Default standalone-history-replay overload keeps existing mocks compiling while
    /// treating their replay as non-standalone (false).
    func playWavData(
        _ wavData: Data,
        playbackRate: Float,
        bus: AudioOutputBus,
        isStandaloneHistoryReplay: Bool,
        onComplete: (@Sendable () -> Void)?
    ) {
        playWavData(wavData, playbackRate: playbackRate, bus: bus, onComplete: onComplete)
    }
}

// MARK: - Shared Engine State (cross-domain coordination)

enum PlaybackLaneKind: Sendable, Hashable {
    case speaker
    case earbud
    case both
}

struct PlaybackLaneState {
    var generation: UInt64 = 0
    var pendingChunks: [Data] = []
    var pendingSamples: Int = 0
    var oddByteRemainder: UInt8? = nil
    /// Parallel metadata for `pendingChunks`; missing entries are treated as untagged (`-1`).
    var pendingChunkTurnIds: [Int] = []
    /// Parallel metadata for `pendingChunks`; missing entries default to `.defaultBus`.
    var pendingChunkBuses: [AudioOutputBus] = []
    /// FIFO metadata for scheduled buffers matching `activeBuffers`.
    var activeChunkTurnIds: [Int] = []
    var oddByteRemainderTurnId: Int = -1
    /// Monotonic ms timestamp when pending chunks first awaited scheduling (stale-chunk guard).
    var pendingChunksSinceMs: Double = 0
    var turnActive: Bool = false
    /// True while a drained lane is waiting for more streamed PCM during the same turn.
    var awaitingStreamContinuation: Bool = false
    var rampSamplesApplied: Int = 0
    var activeTurnRampTotalSamples: Int = 0
    var activeBuffers: Int = 0
    var drainToken: UInt64 = 0
    var flushRetryAttempts: Int = 0
    /// Cumulative scheduled buffer duration not yet played out, used to size the lane watchdog.
    var remainingScheduledAudioMs: Double = 0
    /// Monotonic ms timestamp when `remainingScheduledAudioMs` was last decayed/extended.
    var scheduledAudioUpdatedAtMs: Double = 0

    mutating func resetForFlush() {
        generation &+= 1
        pendingChunks.removeAll(keepingCapacity: false)
        pendingSamples = 0
        oddByteRemainder = nil
        pendingChunkTurnIds.removeAll(keepingCapacity: false)
        pendingChunkBuses.removeAll(keepingCapacity: false)
        activeChunkTurnIds.removeAll(keepingCapacity: false)
        oddByteRemainderTurnId = -1
        pendingChunksSinceMs = 0
        turnActive = false
        awaitingStreamContinuation = false
        rampSamplesApplied = 0
        activeTurnRampTotalSamples = 0
        activeBuffers = 0
        drainToken &+= 1
        flushRetryAttempts = 0
        remainingScheduledAudioMs = 0
        scheduledAudioUpdatedAtMs = 0
    }

    var isActive: Bool {
        activeBuffers > 0 || !pendingChunks.isEmpty || turnActive
    }
}

enum EngineGraphLifecycleStep: String, Sendable, Equatable {
    case enableVPIO
    case validateOutputFormat
    case attachAndConnectPlayback
    case configureVPIOProperties
    case prepareAndStart
}

enum EngineTeardownStep: String, Sendable, Equatable {
    case removeTap
    case stopPlayers
    case disableVPIO
    case stopEngine
    case disableVPIOFallback
    case disconnectOutput
    case resetEngine
}

struct EngineState {
    var config = AudioCaptureConfig()
    var isRunning = false
    var isCapturing = false
    var isMicModeProbeActive = false
    var isVoiceProcessingActive = false
    var isVpioConvergedOnCurrentRoute = false
    /// Absolute monotonic ms timestamp when the cold-start VPIO convergence ramp completes
    /// on the current route; 0 until the first speaker-audible buffer starts.
    var vpioColdStartConvergesAtMs: Double = 0
    var didPrimeInputNodeBeforeStart = false
    var dualRouteChannelMapApplied = false
    var isMuted = false
    var captureGeneration: UInt64 = 0
    var dspInFlight: Int = 0
    var modelResponding = false
    /// Active turn-scoped responding turns for simultaneous streaming.
    var respondingTurnIds: Set<Int> = []
    /// True when the legacy untagged `setModelResponding(true)` path owns `modelResponding`.
    var untaggedModelResponding = false
    var modelRespondingAtMs: Double = 0
    var modelRespondingFirstSetAtMs: Double? = nil
    var modelRespondingDeadlineMs: Double = 0
    var modelRespondingDeadlineGeneration: UInt64 = 0
    var modelRespondingDeadlineScheduledAtMs: Double = 0
    var modelRespondingDeadlineWorkItem: DispatchWorkItem? = nil
    var modelRespondingTimeoutCount: Int = 0
    var ownershipHandoffCount: Int = 0
    var queuedReleaseStopSkippedCount: Int = 0
    var queuedReleaseStopAppliedCount: Int = 0
    var tapDropCount: Int = 0
    var tapBufferPoolFallbackAllocationCount: Int = 0
    var speakerLane = PlaybackLaneState()
    var earbudLane = PlaybackLaneState()
    var bothLane = PlaybackLaneState()
    var playbackUnderrunCount: Int = 0
    var replayGeneration: UInt64 = 0
    var pendingReplayCompletion: (@Sendable () -> Void)? = nil
    var isExternalPlaying = false
    var externalPlaybackDeadlineMs: Double = 0
    var externalPlaybackDeadlineGeneration: UInt64 = 0
    var externalPlaybackDeadlineWorkItem: DispatchWorkItem? = nil
    /// True only for explicit standalone history replay (`playWavData` with
    /// `isStandaloneHistoryReplay: true`), which must not count as pending live playback.
    var isStandaloneHistoryReplay = false
    var playbackEndedAtMs: Double = 0
    var externalPlaybackEndedAtMs: Double = 0
    /// Monotonic ms timestamp when the current audible speaker playback episode started.
    var speakerPlaybackStartedAtMs: Double = 0
    var forcedHoldUntilMs: Double = 0
    /// Monotonic deadline guarded by the state store (same lock as playback lanes).
    var postPlaybackGateUntilMs: Double = 0
    var captureSampleRate: Int = 16_000
    var captureStartedAtMs: Double = 0
    var lastCaptureTapAtMs: Double = 0
    var lastConvertedCaptureFrameAtMs: Double = 0
    var captureStallRecoveryAttempts: Int = 0
    var lastCaptureStallRecoveryConvertedFrameAtMs: Double = 0
    /// Exact all-zero PCM duration (hardware-muted frames still advance `lastConvertedCaptureFrameAtMs`).
    var consecutiveAllZeroCaptureMs: Double = 0
    var allZeroHardwareUnmuteAttempted: Bool = false
    var allZeroRecoveryAttempts: Int = 0
    var pendingCaptureSamples = AudioCaptureRingBuffer()
    /// Pre-HPF / post-VPIO Float32 capture samples kept alongside `pendingCaptureSamples`
    /// while Stage E benchmark recording is enabled (for `postVpioRaw.wav`).
    var pendingRawPostVpioCaptureSamples = AudioCaptureRingBuffer()
    var manualCapturePCM = Data()
    var ownershipLease: AudioEngineOwnershipLease? = nil
    var ownershipCallbackGeneration: UInt64 = 0

    var onCaptureFrame: (@Sendable (CaptureFrameEvent) -> Void)? = nil
    var onCaptureFrameTelemetry: (@Sendable ([CaptureFrameTelemetry]) -> Void)? = nil
    var onBargeInStopRequested: (@Sendable () -> Void)? = nil
    var onPlaybackStateChanged: (@Sendable (PlaybackStateEvent) -> Void)? = nil
    var onEngineError: (@Sendable (String) -> Void)? = nil
    var onMutedSpeechDetected: (@Sendable () -> Void)? = nil
    var onAmbientNoisyChanged: (@Sendable (Bool) -> Void)? = nil
    var onStateChanged: (@Sendable () -> Void)? = nil
    var vpioEnableHookForTesting: (@Sendable () throws -> Void)? = nil
    var sessionFormatValidatorForTesting: (@Sendable () -> Bool)? = nil
    var buildGraphAttemptObserverForTesting: (@Sendable (Bool) -> Void)? = nil
    var graphBuildStepObserverForTesting: (@Sendable (EngineGraphLifecycleStep) -> Void)? = nil
}

/// Class wrapper around the shared lock so components reference the same state store by
/// reference (never copying lock structs).
final class AudioEngineStateStore: @unchecked Sendable {
    private let lock = OSAllocatedUnfairLock(uncheckedState: EngineState())

    func withLockUnchecked<T>(_ body: (inout EngineState) -> T) -> T {
        lock.withLockUnchecked(body)
    }
}

/// Single shared `AVAudioEngine` combining VPIO hardware AEC/AGC/ducking capture,
/// DSP preprocessing, SoundAnalysis neural VAD, DualRoute bus splitting,
/// and `AVAudioUnitTimePitch` zero-disk replay.
///
/// Owns ownership/lease coordination, the model-responding deadline, graph lifecycle, and the
/// speech-gate / echo-shield reducer loop; capture, playback, and telemetry mechanics live in
/// `AudioCapturePipeline`, `AudioPlaybackPipeline`, and `AudioTelemetryPublisher`.
public final class LiveAudioEngine: LiveAudioEngineProviding, @unchecked Sendable {
    private static let logger = Logger(subsystem: "ee.personal.khuu", category: "LiveAudioEngine")
    private static let defaultModelRespondingTimeoutMs: Double = 2_500.0
    private static let modelRespondingRecheckMs: Double = 200.0
    private static let modelRespondingDeadlineThrottleMs: Double = 400.0
    /// Absolute lifetime cap so sliding `noteModelProgress` ticks cannot hold `modelResponding`
    /// true indefinitely when no playback buffers remain pending.
    static let modelRespondingMaxLifetimeMs: Double = 15_000.0
    /// Safety cap for external on-device speech whose completion callback was lost.
    static let externalSpeechSafetyTimeoutMs: Double = 30_000.0
    private static let routeNotReadyErrorCode = 3
    private static let minCaptureTapFrames = 256
    private static let maxCaptureTapFrames = 4096
    private static let captureTapWindowSeconds = 0.02
    /// Bounded route-not-ready capture retry ladder (ms) so slow Bluetooth HFP/A2DP and
    /// Shared AirPods ~1.6 s negotiations can settle before rolling back a dead tap.
    static let captureRouteNotReadyRetryDelaysMs: [Int] = [150, 400, 900, 1800]
    private static let inputFormatUnavailableErrorCode = 2
    private static let silencePCM16CacheCapacity = 8
    private static let manualCaptureBufferSeconds = 60
    private static let defaultCaptureLivenessCheckIntervalMs: Double = 2_500
    private static let defaultCaptureLivenessStallThresholdMs: Double = 4_500
    private static let defaultCaptureAllZeroUnmuteThresholdMs: Double = 2_800
    private static let defaultCaptureAllZeroRecoveryThresholdMs: Double = 5_000
    private static let maxCaptureAllZeroRecoveryAttempts = 2
    private static let defaultStalePendingChunksMaxAgeMs: Double = 5_000
    private static let maxCaptureStallRecoveryAttempts = 3
    private static let maxCaptureRebuildRetryAttempts = 3
    private static let resamplerInitErrorCode = 4
    private static let captureRebuildRetryDelaysMs: [Int] = [150, 300, 600]
    private static let defaultVpioRecoveryDelayMs: Double = 600
    private static let defaultVpioRecoveryDeferredRetryDelayMs: Double = 1_500
    private static let maxVpioSelfHealDeferredRetries = 3

    private struct CaptureFrameExtraction {
        let frameCount: Int
        let sampleRate: Int
        let config: AudioCaptureConfig
        let isVoiceProcessingActive: Bool
        let isVpioConvergedOnCurrentRoute: Bool
        let vpioColdStartConvergesAtMs: Double
        let speakerPlaybackStartedAtMs: Double
        let modelResponding: Bool
        let modelRespondingAtMs: Double
        let speakerAudibleBuffers: Int
        let earbudAudibleBuffers: Int
        let isExternalPlaying: Bool
        let playbackEndedAtMs: Double
        let externalPlaybackEndedAtMs: Double
        let forcedHoldUntilMs: Double
        let postPlaybackGateUntilMs: Double
    }

    private struct PlaybackResetOutcome {
        let wasCapturing: Bool
        let wasProbeActive: Bool
        let wasPlaying: Bool
        let displacedReplay: (@Sendable () -> Void)?
        let tailMs: Int
        let underruns: Int
    }

    private struct EngineGraphNodes {
        let mixer: AVAudioMixerNode
        let speaker: AVAudioPlayerNode
        let earbud: AVAudioPlayerNode
        let both: AVAudioPlayerNode
        let replay: AVAudioPlayerNode
        let pitch: AVAudioUnitTimePitch
    }

    private let stateStore: AudioEngineStateStore
    private let audioQueue: DispatchQueue
    private let audioQueueKey = DispatchSpecificKey<UInt8>()
    private let dspQueue: DispatchQueue
    private let modelRespondingDeadlineQueue = DispatchQueue(
        label: "ee.personal.khuu.audio-engine-deadline",
        qos: .utility
    )
    let modelRespondingTimeoutMs: Double
    private let modelRespondingNowMs: @Sendable () -> Double
    private let speechGate: LiveSpeechGate
    private let echoShield: AdaptiveEchoShield
    private let telemetry: AudioTelemetryPublisher
    private let playback: AudioPlaybackPipeline
    private let capture: AudioCapturePipeline
    private let benchmarkRecorder = TabletopBenchmarkRecorder()
    private struct BenchmarkControlState {
        var currentSessionURL: URL? = nil
        var lastCompletedSessionURL: URL? = nil
        var lastShielded: Bool = false
    }
    private let benchmarkControlLock = OSAllocatedUnfairLock(
        uncheckedState: BenchmarkControlState()
    )
    /// Synchronous start/stop fence so a quick-cancel `stopCapture()`/`stopAll()` invalidates
    /// a queued `startCapture()` before it waits on `sessionIOQueue` or boots VPIO.
    private let captureGeneration = OSAllocatedUnfairLock<UInt64>(initialState: 0)
    private let captureRequested = OSAllocatedUnfairLock<Bool>(initialState: false)

    // Owned exclusively by audioQueue
    private var engine: AVAudioEngine?
    private var configChangeToken: NSObjectProtocol?
    private var configReconfigureWorkItem: DispatchWorkItem?
    private var configuredAecIntent: Bool?
    private var captureRetryWorkItem: DispatchWorkItem?
    private var captureRouteNotReadyRetryAttempt = 0
    private var captureRebuildRetryWorkItem: DispatchWorkItem?
    private(set) var captureLivenessWatchdogWorkItem: DispatchWorkItem?
    private var captureLivenessWatchdogToken: UInt64 = 0
    private var vpioRecoveryWorkItem: DispatchWorkItem?
    private var vpioRecoveryAttemptedForCurrentRoute = false
    private var vpioRecoveryToken: UInt64 = 0
    /// Test-only override for the bounded VPIO self-heal delay (defaults to 600 ms).
    internal var vpioRecoveryDelayMsForTesting: Double = 600
    /// Test-only override for deferred VPIO self-heal retry delay (defaults to 1_500 ms).
    internal var vpioRecoveryDeferredRetryDelayMsForTesting: Double = 1_500
    /// Test-only overrides so capture liveness watchdog tests run quickly.
    internal var captureLivenessCheckIntervalMsForTesting: Double = 2_500
    internal var captureLivenessStallThresholdMsForTesting: Double = 4_500
    internal var captureAllZeroUnmuteThresholdMsForTesting: Double = 2_800
    internal var captureAllZeroRecoveryThresholdMsForTesting: Double = 5_000
    internal var captureLivenessEngineRunningOverrideForTesting: Bool? = nil
    /// Test-only override for ignoring stale unschedulable pending chunks.
    internal var stalePendingChunksMaxAgeMsForTesting: Double?
    /// Test-only override for the route-not-ready capture retry ladder.
    internal var captureRouteNotReadyRetryDelaysMsForTesting: [Int]? = nil

    // Owned exclusively by dspQueue
    private var cachedSilencePCM16Data: [Int: Data] = [:]
    private var captureFrameScratch: [Float] = []
    private var captureRawFrameScratch: [Float] = []
    private var frameTelemetrySequence: UInt32 = 0
    private var benchmarkFrameSequence: Int = 0
    private var benchmarkRecordingActiveOnDspQueue: Bool = false
    private var dspTelemetryGeneration: UInt64 = 0

    public var onCaptureFrame: (@Sendable (CaptureFrameEvent) -> Void)? {
        get { stateStore.withLockUnchecked { $0.onCaptureFrame } }
        set { stateStore.withLockUnchecked { $0.onCaptureFrame = newValue } }
    }

    public var onPlaybackStateChanged: (@Sendable (PlaybackStateEvent) -> Void)? {
        get { stateStore.withLockUnchecked { $0.onPlaybackStateChanged } }
        set { stateStore.withLockUnchecked { $0.onPlaybackStateChanged = newValue } }
    }

    public var onEngineError: (@Sendable (String) -> Void)? {
        get { stateStore.withLockUnchecked { $0.onEngineError } }
        set { stateStore.withLockUnchecked { $0.onEngineError = newValue } }
    }

    public var onMutedSpeechDetected: (@Sendable () -> Void)? {
        get { stateStore.withLockUnchecked { $0.onMutedSpeechDetected } }
        set { stateStore.withLockUnchecked { $0.onMutedSpeechDetected = newValue } }
    }

    public var onAmbientNoisyChanged: (@Sendable (Bool) -> Void)? {
        get { stateStore.withLockUnchecked { $0.onAmbientNoisyChanged } }
        set { stateStore.withLockUnchecked { $0.onAmbientNoisyChanged = newValue } }
    }

    public var onCaptureFrameTelemetry: (@Sendable ([CaptureFrameTelemetry]) -> Void)? {
        get { stateStore.withLockUnchecked { $0.onCaptureFrameTelemetry } }
        set { stateStore.withLockUnchecked { $0.onCaptureFrameTelemetry = newValue } }
    }

    public var onBargeInStopRequested: (@Sendable () -> Void)? {
        get { stateStore.withLockUnchecked { $0.onBargeInStopRequested } }
        set { stateStore.withLockUnchecked { $0.onBargeInStopRequested = newValue } }
    }

    /// Real hardware VPIO activation state (may differ from requested `config.aecConfirmedOn` on Simulator/non-VPIO routes).
    public var isVoiceProcessingActive: Bool {
        stateStore.withLockUnchecked { $0.isVoiceProcessingActive }
    }

    /// True once capture has started and the input tap / VPIO graph is installed.
    public var isCapturing: Bool {
        stateStore.withLockUnchecked { $0.isCapturing }
    }

    /// True while capture is actively running or a `startCapture()` request is already in flight
    /// on `audioQueue` (prevents route/ready heal paths from queuing duplicate tap installs).
    public var isCaptureRequestedOrActive: Bool {
        isCapturing || captureRequested.withLock { $0 }
    }

    public func setBackgroundSuspended(_ suspended: Bool) {
        telemetry.setAmbientBackgroundSuspended(suspended)
    }

    /// Latest Stage E benchmark session directory (active session if recording, otherwise the
    /// most recently completed session).
    public var latestBenchmarkSessionDirectoryURL: URL? {
        benchmarkControlLock.withLockUnchecked { state in
            if let current = state.currentSessionURL {
                return current
            }
            return state.lastCompletedSessionURL
                ?? benchmarkRecorder.latestCompletedSessionURL
        }
    }

    public var isBenchmarkRecording: Bool {
        benchmarkRecorder.isRecording
    }

    /// Stops any active Stage E benchmark session and returns its directory URL.
    @discardableResult
    public func stopBenchmarkRecording() -> URL? {
        benchmarkControlLock.withLockUnchecked { state in
            if benchmarkRecorder.isRecording {
                let info = benchmarkRecorder.stopSession()
                let directoryURL = info?.directoryURL
                    ?? state.currentSessionURL
                    ?? benchmarkRecorder.latestCompletedSessionURL
                if let directoryURL {
                    state.lastCompletedSessionURL = directoryURL
                }
                state.currentSessionURL = nil
                state.lastShielded = false
                return directoryURL
            }
            let lastActiveURL = state.currentSessionURL
            if let lastActiveURL {
                state.lastCompletedSessionURL = lastActiveURL
            }
            state.currentSessionURL = nil
            state.lastShielded = false
            return lastActiveURL
        }
    }

    /// Appends a Stage E `tts_playout` event to the active benchmark session.
    public func recordBenchmarkTtsPlayout(
        turnId: String,
        ttsText: String,
        startedAtMs: Double,
        endedAtMs: Double
    ) {
        guard benchmarkRecorder.isRecording else { return }
        let relativeStartedAtMs = benchmarkRecorder.relativeTimestampMs(
            fromMonotonicMs: startedAtMs
        )
        let relativeEndedAtMs = max(
            relativeStartedAtMs,
            benchmarkRecorder.relativeTimestampMs(fromMonotonicMs: endedAtMs)
        )
        benchmarkRecorder.recordTtsPlayout(
            StageETtsPlayoutEvent(
                turnId: turnId,
                ttsText: ttsText,
                startedAtMs: relativeStartedAtMs,
                endedAtMs: relativeEndedAtMs
            )
        )
    }

    /// Tier B barge-in from server-confirmed non-echo provisional user tokens (already scrubbed
    /// of TTS echo by `agent_text`).
    public func notifyProvisionalUserSpeechFromServer() {
        dspQueue.async { [weak self] in
            guard let self else { return }
            let nowMs = self.currentMonotonicNowMs()
            let snapshot = self.stateStore.withLockUnchecked { state -> (
                config: AudioCaptureConfig,
                isSpeakerPlaybackActive: Bool,
                isVpioConverged: Bool
            ) in
                let playbackNowMs = self.currentMonotonicNowMs()
                self.pruneStalePendingChunksLocked(&state.speakerLane, nowMs: playbackNowMs)
                self.pruneStalePendingChunksLocked(&state.bothLane, nowMs: playbackNowMs)
                self.pruneStalePendingChunksLocked(&state.earbudLane, nowMs: playbackNowMs)
                let speakerHasPendingChunks = self.hasFreshPendingChunks(
                    state.speakerLane,
                    nowMs: playbackNowMs
                ) || self.hasFreshPendingChunks(state.bothLane, nowMs: playbackNowMs)
                let speakerAudibleBuffers = max(
                    state.speakerLane.activeBuffers + state.bothLane.activeBuffers,
                    speakerHasPendingChunks ? 1 : 0
                )
                let earbudHasPendingChunks = self.hasFreshPendingChunks(
                    state.earbudLane,
                    nowMs: playbackNowMs
                )
                let earbudAudibleBuffers = max(
                    state.earbudLane.activeBuffers,
                    earbudHasPendingChunks ? 1 : 0
                )
                let resolvedSpeakerBuffers: Int
                let resolvedEarbudBuffers: Int
                if state.config.stereoEarbudSplitActive || state.config.headsetOutputIsolated {
                    resolvedSpeakerBuffers = 0
                    resolvedEarbudBuffers = max(speakerAudibleBuffers, earbudAudibleBuffers)
                } else {
                    resolvedSpeakerBuffers = speakerAudibleBuffers
                    resolvedEarbudBuffers = earbudAudibleBuffers
                }
                let earbudOnlyMode = Self.isEarbudOnlyPlaybackMode(
                    config: state.config,
                    activeSpeakerAudibleBuffers: resolvedSpeakerBuffers,
                    activeEarbudBuffers: resolvedEarbudBuffers
                )
                let outputIsolated = earbudOnlyMode || state.config.headsetOutputIsolated
                let isSpeakerPlaybackActive = !outputIsolated
                    && (resolvedSpeakerBuffers > 0 || state.isExternalPlaying)
                return (
                    state.config,
                    isSpeakerPlaybackActive,
                    state.isVpioConvergedOnCurrentRoute
                )
            }
            guard snapshot.config.twoTierBargeInEnabled else { return }
            let update = self.capture.twoTierBargeIn.onNonEchoProvisionalUserTokens(
                nowMs: nowMs,
                isSpeakerPlaybackActive: snapshot.isSpeakerPlaybackActive,
                simultaneousMode: snapshot.config.simultaneousSpeech,
                turnMode: snapshot.config.turnMode
            )
            guard update.shouldStopPlayback else { return }
            self.flushLivePlayback()
            self.emitBargeInStopRequested()
            self.recordBenchmarkBargeInEvent(
                tier: .B,
                speechOnsetMs: update.speechOnsetMs,
                appliedAtMs: nowMs
            )
        }
    }

    private static var appBuildVersion: String {
        let info = Bundle.main.infoDictionary
        let shortVersion = (info?["CFBundleShortVersionString"] as? String) ?? "dev"
        let buildNumber = (info?["CFBundleVersion"] as? String) ?? "0"
        return "\(shortVersion) (\(buildNumber))"
    }

    private static func tabletopAecBackend(vpioActive: Bool) -> TabletopAecBackend {
        guard vpioActive else { return .none }
        let sessionMode = AVAudioSession.sharedInstance().mode
        return sessionMode == .voiceChat ? .vpioVoiceChat : .vpioVideoChat
    }

    private func startBenchmarkSessionIfNeeded(
        config: AudioCaptureConfig,
        vpioActive: Bool
    ) -> URL? {
        benchmarkControlLock.withLockUnchecked { state in
            if benchmarkRecorder.isRecording {
                return state.currentSessionURL
            }
            let backend = Self.tabletopAecBackend(vpioActive: vpioActive)
            let captureProfile: String
            if config.narrowbandMode {
                captureProfile = "narrowband_8k"
            } else if config.fullDuplex {
                captureProfile = "full_duplex"
            } else {
                captureProfile = "tabletop"
            }
            let url = benchmarkRecorder.startSession(
                buildVersion: Self.appBuildVersion,
                stageLabel: "Stage E Benchmark",
                aecBackend: backend,
                captureProfile: captureProfile,
                dspDelayMs: config.impulseClampEnabled ? 1.0 : 0.0
            )
            state.currentSessionURL = url
            if let url {
                state.lastCompletedSessionURL = url
            }
            state.lastShielded = false
            return url
        }
    }

    public var isDualRouteChannelMapApplied: Bool {
        stateStore.withLockUnchecked { $0.dualRouteChannelMapApplied }
    }

    /// True when any playback lane still has active or queued buffers, including un-flushed
    /// live TTS waiting behind the first-burst cushion before `isPlaying` flips true.
    /// Explicit standalone history replay (`isStandaloneHistoryReplay`) is not live TTS
    /// and must not suppress live `.playbackState` frames.
    public var hasPendingLivePlayback: Bool {
        stateStore.withLockUnchecked { state in
            Self.resolveHasPendingLivePlayback(
                speakerLaneActive: state.speakerLane.isActive,
                earbudLaneActive: state.earbudLane.isActive,
                bothLaneActive: state.bothLane.isActive,
                isExternalPlaying: state.isExternalPlaying,
                isStandaloneHistoryReplay: state.isStandaloneHistoryReplay
            )
        }
    }

    nonisolated static func resolveHasPendingLivePlayback(
        speakerLaneActive: Bool,
        earbudLaneActive: Bool,
        bothLaneActive: Bool,
        isExternalPlaying: Bool,
        isStandaloneHistoryReplay: Bool
    ) -> Bool {
        let isExternalSpeechPlaying = isExternalPlaying && !isStandaloneHistoryReplay
        return speakerLaneActive
            || earbudLaneActive
            || bothLaneActive
            || isExternalSpeechPlaying
    }

    /// Current engine-level model-responding flag (deadline-bounded).
    public var isModelResponding: Bool {
        stateStore.withLockUnchecked { $0.modelResponding }
    }

    /// Number of times the model-responding deadline expired and cleared stuck state.
    public var modelRespondingTimeoutCount: Int {
        stateStore.withLockUnchecked { $0.modelRespondingTimeoutCount }
    }

    /// Number of ownership acquisitions that displaced a different owner (handoff drain queued).
    public var ownershipHandoffCount: Int {
        stateStore.withLockUnchecked { $0.ownershipHandoffCount }
    }

    /// Number of queued `releaseOwnership` stops skipped because a newer lease was active.
    public var queuedReleaseStopSkippedCount: Int {
        stateStore.withLockUnchecked { $0.queuedReleaseStopSkippedCount }
    }

    /// Number of queued `releaseOwnership` stops executed (last owner released).
    public var queuedReleaseStopAppliedCount: Int {
        stateStore.withLockUnchecked { $0.queuedReleaseStopAppliedCount }
    }

    /// Number of tap callbacks dropped because the DSP in-flight cap was reached.
    public var tapDropCount: Int {
        stateStore.withLockUnchecked { $0.tapDropCount }
    }

    /// Number of tap callbacks that could not use a preallocated buffer and allocated off-pool.
    public var tapBufferPoolFallbackAllocationCount: Int {
        stateStore.withLockUnchecked { $0.tapBufferPoolFallbackAllocationCount }
    }

    /// Cumulative zero-PII capture-pipeline counters, available regardless of HUD visibility.
    public func captureHealthSnapshot(reset: Bool = false) -> AudioCaptureHealthSnapshot {
        telemetry.captureHealthSnapshot(reset: reset)
    }

    /// Resets cumulative capture-pipeline health counters.
    public func resetCaptureHealthCounters() {
        telemetry.resetCaptureHealthCounters()
    }

    internal var vpioEnableHookForTesting: (@Sendable () throws -> Void)? {
        get { stateStore.withLockUnchecked { $0.vpioEnableHookForTesting } }
        set { stateStore.withLockUnchecked { $0.vpioEnableHookForTesting = newValue } }
    }

    internal var sessionFormatValidatorForTesting: (@Sendable () -> Bool)? {
        get { stateStore.withLockUnchecked { $0.sessionFormatValidatorForTesting } }
        set { stateStore.withLockUnchecked { $0.sessionFormatValidatorForTesting = newValue } }
    }

    internal var buildGraphAttemptObserverForTesting: (@Sendable (Bool) -> Void)? {
        get { stateStore.withLockUnchecked { $0.buildGraphAttemptObserverForTesting } }
        set { stateStore.withLockUnchecked { $0.buildGraphAttemptObserverForTesting = newValue } }
    }

    internal var graphBuildStepObserverForTesting: (@Sendable (EngineGraphLifecycleStep) -> Void)? {
        get { stateStore.withLockUnchecked { $0.graphBuildStepObserverForTesting } }
        set { stateStore.withLockUnchecked { $0.graphBuildStepObserverForTesting = newValue } }
    }

    internal var inputNodePrimedBeforeStartForTesting: Bool {
        stateStore.withLockUnchecked { $0.didPrimeInputNodeBeforeStart }
    }

    internal var didPrimeInputNodeBeforeStartForTesting: Bool {
        stateStore.withLockUnchecked { $0.didPrimeInputNodeBeforeStart }
    }

    /// Synchronous test trigger for exercising engine preparation on `audioQueue`.
    @discardableResult
    internal func prepareEngineForTesting() throws -> Bool {
        try audioQueue.sync {
            let eng = try ensureEnginePreparedOnQueue()
            return eng.inputNode.isVoiceProcessingEnabled
        }
    }

    internal var captureGenerationForTesting: UInt64 {
        captureGeneration.withLock { $0 }
    }

    /// Test seam: whether the route-not-ready retry ladder is at a given rung (read on `audioQueue`).
    internal var captureRouteNotReadyRetryAttemptForTesting: Int {
        captureRouteNotReadyRetryAttempt
    }

    internal var isCapturingForTesting: Bool {
        stateStore.withLockUnchecked { $0.isCapturing }
    }

    internal var isExternalPlayingForTesting: Bool {
        stateStore.withLockUnchecked { $0.isExternalPlaying }
    }

    internal var noiseFloorForTesting: Double {
        telemetry.noiseFloor
    }

    @discardableResult
    internal func updateMeterForTesting(
        frameRms: Double,
        sampleCount: Int,
        clippedSamples: Int = 0,
        freezeNoiseFloor: Bool = false
    ) -> Double {
        telemetry.updateMeter(
            frameRms: frameRms,
            sampleCount: sampleCount,
            clippedSamples: clippedSamples,
            freezeNoiseFloor: freezeNoiseFloor
        ).noiseFloor
    }

    /// Test seam: seeds an active capture epoch without booting CoreAudio hardware.
    @discardableResult
    internal func seedActiveCaptureStateForTesting() -> UInt64 {
        captureRequested.withLock { $0 = true }
        let gen = captureGeneration.withLock { $0 }
        let nowMs = currentMonotonicNowMs()
        stateStore.withLockUnchecked { state in
            state.isCapturing = true
            state.isMuted = false
            state.captureGeneration = gen
            state.captureStartedAtMs = nowMs
            state.lastCaptureTapAtMs = 0
            state.lastConvertedCaptureFrameAtMs = 0
            state.captureStallRecoveryAttempts = 0
            state.lastCaptureStallRecoveryConvertedFrameAtMs = 0
            state.consecutiveAllZeroCaptureMs = 0
            state.allZeroHardwareUnmuteAttempted = false
            state.allZeroRecoveryAttempts = 0
        }
        return gen
    }

    /// Test seam: runs the internal rebuild on `audioQueue`.
    internal func triggerInternalRebuildForTesting() {
        audioQueue.sync {
            rebuildEnginePreservingStateOnQueue()
        }
    }

    /// Test seam: arms the liveness watchdog on `audioQueue`.
    internal func armCaptureLivenessWatchdogForTesting() {
        audioQueue.sync {
            armCaptureLivenessWatchdogOnQueue()
        }
    }

    /// Test seam: seeds the all-zero capture-liveness counters on an active capture epoch.
    internal func seedAllZeroCaptureStateForTesting(
        consecutiveMs: Double,
        recoveryAttempts: Int = 0,
        hardwareUnmuteAttempted: Bool = false
    ) {
        let nowMs = currentMonotonicNowMs()
        stateStore.withLockUnchecked { state in
            state.isCapturing = true
            state.isMuted = false
            state.captureStartedAtMs = nowMs
            state.lastConvertedCaptureFrameAtMs = nowMs
            state.consecutiveAllZeroCaptureMs = consecutiveMs
            state.allZeroRecoveryAttempts = recoveryAttempts
            state.allZeroHardwareUnmuteAttempted = hardwareUnmuteAttempted
        }
    }

    internal var captureAllZeroStateForTesting: (
        consecutiveMs: Double,
        hardwareUnmuteAttempted: Bool,
        recoveryAttempts: Int
    ) {
        stateStore.withLockUnchecked { state in
            (
                state.consecutiveAllZeroCaptureMs,
                state.allZeroHardwareUnmuteAttempted,
                state.allZeroRecoveryAttempts
            )
        }
    }

    /// Test seam: drains queued capture frames synchronously on `dspQueue`.
    internal func processQueuedCaptureFramesForTesting(generation: UInt64) {
        dspQueue.sync {
            processQueuedCaptureFramesOnDspQueue(generation: generation)
        }
    }

    /// Test seam: synchronously runs the generation fence on `audioQueue` for `expectedGeneration`.
    internal func attemptCaptureStartForTesting(expectedGeneration: UInt64) {
        audioQueue.sync {
            startCaptureOnQueue(
                clearManualBuffer: false,
                expectedGeneration: expectedGeneration
            )
        }
    }

    private static func makeDependencies(
        audioQueue: DispatchQueue,
        dspQueue: DispatchQueue
    ) -> (
        stateStore: AudioEngineStateStore,
        speechGate: LiveSpeechGate,
        echoShield: AdaptiveEchoShield,
        telemetry: AudioTelemetryPublisher,
        playback: AudioPlaybackPipeline,
        capture: AudioCapturePipeline
    ) {
        let store = AudioEngineStateStore()
        let speechGate = LiveSpeechGate()
        let echoShield = AdaptiveEchoShield()
        let telemetry = AudioTelemetryPublisher()
        let playback = AudioPlaybackPipeline(
            stateStore: store,
            audioQueue: audioQueue,
            dspQueue: dspQueue,
            echoShield: echoShield
        )
        let capture = AudioCapturePipeline(
            stateStore: store,
            dspQueue: dspQueue,
            telemetry: telemetry
        )
        return (store, speechGate, echoShield, telemetry, playback, capture)
    }

    /// - Parameters:
    ///   - modelRespondingTimeoutMs: Deadline after the last model progress after which a
    ///     stuck `modelResponding` flag is cleared once no playback buffers remain pending.
    ///   - modelRespondingNowMs: Injectable monotonic clock in milliseconds for deterministic tests.
    public init(
        modelRespondingTimeoutMs: Double = 2_500.0,
        modelRespondingNowMs: @escaping @Sendable () -> Double = {
            ProcessInfo.processInfo.systemUptime * 1000.0
        }
    ) {
        let audioQueue = DispatchQueue(label: "ee.personal.khuu.audio-engine", qos: .userInteractive)
        let dspQueue = DispatchQueue(label: "ee.personal.khuu.audio-dsp", qos: .userInteractive)
        let dependencies = Self.makeDependencies(audioQueue: audioQueue, dspQueue: dspQueue)
        self.modelRespondingTimeoutMs = max(0, modelRespondingTimeoutMs)
        self.modelRespondingNowMs = modelRespondingNowMs
        self.audioQueue = audioQueue
        self.dspQueue = dspQueue
        self.stateStore = dependencies.stateStore
        self.speechGate = dependencies.speechGate
        self.echoShield = dependencies.echoShield
        self.telemetry = dependencies.telemetry
        self.playback = dependencies.playback
        self.capture = dependencies.capture
        configureAfterInit()
    }

    /// Test seam: injects queues so ownership/handoff races can be exercised deterministically.
    init(
        audioQueue: DispatchQueue,
        dspQueue: DispatchQueue,
        modelRespondingTimeoutMs: Double = 2_500.0,
        modelRespondingNowMs: @escaping @Sendable () -> Double = {
            ProcessInfo.processInfo.systemUptime * 1000.0
        }
    ) {
        let dependencies = Self.makeDependencies(audioQueue: audioQueue, dspQueue: dspQueue)
        self.modelRespondingTimeoutMs = max(0, modelRespondingTimeoutMs)
        self.modelRespondingNowMs = modelRespondingNowMs
        self.audioQueue = audioQueue
        self.dspQueue = dspQueue
        self.stateStore = dependencies.stateStore
        self.speechGate = dependencies.speechGate
        self.echoShield = dependencies.echoShield
        self.telemetry = dependencies.telemetry
        self.playback = dependencies.playback
        self.capture = dependencies.capture
        configureAfterInit()
    }

    private func configureAfterInit() {
        audioQueue.setSpecific(key: audioQueueKey, value: 1)
        telemetry.onAmbientNoisyChanged = { [weak self] isNoisy in
            self?.emitAmbientNoisyChanged(isNoisy)
        }
        playback.attachHost(self)
        capture.attachHost(self)
        playback.attachBenchmarkRecorder(benchmarkRecorder)
    }

    deinit {
        // `audioQueue.sync` would deadlock if the last reference dropped on the audio queue itself.
        if DispatchQueue.getSpecific(key: audioQueueKey) != nil {
            performDeinitTeardownOnQueue()
        } else {
            audioQueue.sync {
                performDeinitTeardownOnQueue()
            }
        }
    }

    private func performDeinitTeardownOnQueue() {
        _ = stopBenchmarkRecording()
        stateStore.withLockUnchecked { state in
            state.modelRespondingDeadlineWorkItem?.cancel()
            state.modelRespondingDeadlineWorkItem = nil
            state.modelRespondingDeadlineGeneration &+= 1
            self.clearExternalPlaybackDeadlineLocked(&state)
        }
        configReconfigureWorkItem?.cancel()
        configReconfigureWorkItem = nil
        captureRetryWorkItem?.cancel()
        captureRetryWorkItem = nil
        captureRouteNotReadyRetryAttempt = 0
        captureRebuildRetryWorkItem?.cancel()
        captureRebuildRetryWorkItem = nil
        cancelCaptureLivenessWatchdogOnQueue()
        cancelVpioRecoveryOnQueue()
        playback.cancelPendingBargeFlushOnQueue(restoreVolume: true)
        playback.cancelPendingFlushWorkItemsOnQueue()
        if let token = configChangeToken {
            NotificationCenter.default.removeObserver(token)
            configChangeToken = nil
        }
        Self.safeStopAndTeardownEngine(
            engine,
            players: playback.playerNodesOnQueue()
        )
        engine = nil
        playback.clearGraphOnQueue()
        configuredAecIntent = nil
    }

    // MARK: - Ownership / Lease Coordination

    @discardableResult
    public func acquireOwnership(_ owner: AudioEngineCallbackOwner, callbacks: AudioEngineCallbacks) -> AudioEngineOwnershipLease {
        let (lease, requiresHandoff) = stateStore.withLockUnchecked { state -> (AudioEngineOwnershipLease, Bool) in
            let previousOwner = state.ownershipLease?.owner
            let requiresHandoff = previousOwner != nil && previousOwner != owner
            state.ownershipCallbackGeneration &+= 1
            let lease = AudioEngineOwnershipLease(owner: owner, generation: state.ownershipCallbackGeneration)
            state.ownershipLease = lease
            state.onCaptureFrame = callbacks.onCaptureFrame
            state.onCaptureFrameTelemetry = callbacks.onCaptureFrameTelemetry
            state.onBargeInStopRequested = callbacks.onBargeInStopRequested
            state.onPlaybackStateChanged = callbacks.onPlaybackStateChanged
            state.onEngineError = callbacks.onEngineError
            state.onMutedSpeechDetected = callbacks.onMutedSpeechDetected
            state.onAmbientNoisyChanged = callbacks.onAmbientNoisyChanged
            // The state-change listener is owned by the lease: acquiring replaces any previous listener.
            state.onStateChanged = callbacks.onStateChanged
            if requiresHandoff {
                state.ownershipHandoffCount += 1
                // Atomically invalidate in-flight DSP frames from the outgoing owner with the callback swap.
                state.captureGeneration &+= 1
                state.pendingCaptureSamples.removeAll(keepingCapacity: false)
                state.pendingRawPostVpioCaptureSamples.removeAll(keepingCapacity: false)
            }
            return (lease, requiresHandoff)
        }
        if requiresHandoff {
            audioQueue.async { [weak self] in
                self?.drainForOwnershipHandoffOnQueue(expectedLease: lease)
            }
        }
        return lease
    }

    public func releaseOwnership(_ lease: AudioEngineOwnershipLease) {
        let released = stateStore.withLockUnchecked { state -> Bool in
            guard state.ownershipLease == lease else { return false }
            state.ownershipLease = nil
            state.onCaptureFrame = nil
            state.onCaptureFrameTelemetry = nil
            state.onBargeInStopRequested = nil
            state.onPlaybackStateChanged = nil
            state.onEngineError = nil
            state.onMutedSpeechDetected = nil
            state.onAmbientNoisyChanged = nil
            state.onStateChanged = nil
            _ = self.clearModelRespondingLocked(&state)
            state.captureGeneration &+= 1
            state.pendingCaptureSamples.removeAll(keepingCapacity: false)
            state.pendingRawPostVpioCaptureSamples.removeAll(keepingCapacity: false)
            return true
        }
        guard released else { return }
        audioQueue.async { [weak self] in
            guard let self else { return }
            // Read the latest lease at the top of the queued block: a newer owner may have
            // acquired between `releaseOwnership` returning and this block running.
            let shouldStop = self.stateStore.withLockUnchecked { state -> Bool in
                if let currentLease = state.ownershipLease {
                    if currentLease == lease {
                        return true
                    }
                    state.queuedReleaseStopSkippedCount += 1
                    return false
                }
                // Last owner released: still stop capture/replay.
                return true
            }
            guard shouldStop else {
                Self.logger.debug(
                    "Skipped queued release stop for lease gen \(lease.generation, privacy: .public); newer lease active"
                )
                return
            }
            self.stateStore.withLockUnchecked { $0.queuedReleaseStopAppliedCount += 1 }
            self.stopCaptureOnQueue()
            self.playback.stopReplayOnQueue()
        }
    }

    private func drainForOwnershipHandoffOnQueue(expectedLease: AudioEngineOwnershipLease) {
        // Drain if this lease is still current, or if the incoming owner released before the
        // queued drain ran. A newer handoff enqueues its own drain after this one.
        let shouldDrain = stateStore.withLockUnchecked { state -> Bool in
            state.ownershipLease == expectedLease || state.ownershipLease == nil
        }
        guard shouldDrain else { return }
        _ = stopBenchmarkRecording()
        playback.cancelPendingBargeFlushOnQueue(restoreVolume: true)
        playback.cancelPendingFlushWorkItemsOnQueue()
        captureRetryWorkItem?.cancel()
        captureRetryWorkItem = nil
        captureRouteNotReadyRetryAttempt = 0
        captureRebuildRetryWorkItem?.cancel()
        captureRebuildRetryWorkItem = nil
        cancelCaptureLivenessWatchdogOnQueue()
        capture.clearTapBufferPool()
        telemetry.resetAmbientAnalyzer()
        playback.resetSimultaneousDuckingOnQueue()
        capture.removeTap(from: engine)
        playback.stopAllPlayersOnQueue()
        playback.cancelReplayCompletionWatchdogOnQueue()
        let displacedReplay = stateStore.withLockUnchecked { state -> (@Sendable () -> Void)? in
            state.isCapturing = false
            state.isMicModeProbeActive = false
            state.captureStallRecoveryAttempts = 0
            state.lastCaptureStallRecoveryConvertedFrameAtMs = 0
            state.consecutiveAllZeroCaptureMs = 0
            state.allZeroHardwareUnmuteAttempted = false
            state.allZeroRecoveryAttempts = 0
            self.echoShield.reset()
            self.speechGate.reset()
            state.captureGeneration &+= 1
            state.pendingCaptureSamples.removeAll(keepingCapacity: false)
            state.pendingRawPostVpioCaptureSamples.removeAll(keepingCapacity: false)
            state.speakerLane.resetForFlush()
            state.earbudLane.resetForFlush()
            state.bothLane.resetForFlush()
            state.replayGeneration &+= 1
            state.isExternalPlaying = false
            state.isStandaloneHistoryReplay = false
            self.clearExternalPlaybackDeadlineLocked(&state)
            state.playbackEndedAtMs = 0
            state.speakerPlaybackStartedAtMs = 0
            state.externalPlaybackEndedAtMs = 0
            state.postPlaybackGateUntilMs = 0
            state.forcedHoldUntilMs = 0
            _ = self.clearModelRespondingLocked(&state)
            let pending = state.pendingReplayCompletion
            state.pendingReplayCompletion = nil
            return pending
        }
        displacedReplay?()
    }

    /// Clears the external-speech safety deadline and invalidates any in-flight deadline item.
    func clearExternalPlaybackDeadlineLocked(_ state: inout EngineState) {
        state.externalPlaybackDeadlineMs = 0
        state.externalPlaybackDeadlineGeneration &+= 1
        state.externalPlaybackDeadlineWorkItem?.cancel()
        state.externalPlaybackDeadlineWorkItem = nil
    }

    /// Marks external on-device speech (e.g. `AVSpeechSynthesizer`) as audible so the echo shield
    /// protects the microphone until the utterance ends and its decay tail elapses.
    public func setExternalSpeechActive(_ active: Bool) {
        let nowMs = currentMonotonicNowMs()
        var safetyDeadline: (item: DispatchWorkItem, delayMs: Double)?
        stateStore.withLockUnchecked { state in
            if active {
                state.isExternalPlaying = true
                state.isStandaloneHistoryReplay = false
                self.clearExternalPlaybackDeadlineLocked(&state)
                let generation = state.externalPlaybackDeadlineGeneration
                state.externalPlaybackDeadlineMs = nowMs + Self.externalSpeechSafetyTimeoutMs
                let item = DispatchWorkItem { [weak self] in
                    self?.externalPlaybackDeadlineFired(generation: generation)
                }
                state.externalPlaybackDeadlineWorkItem = item
                safetyDeadline = (item, Self.externalSpeechSafetyTimeoutMs)
            } else {
                if state.isExternalPlaying {
                    state.isExternalPlaying = false
                    state.externalPlaybackEndedAtMs = nowMs + Double(state.config.hardwareTailMs)
                }
                self.clearExternalPlaybackDeadlineLocked(&state)
            }
        }
        if let safetyDeadline {
            let delayMs = max(1.0, safetyDeadline.delayMs.isFinite
                ? safetyDeadline.delayMs
                : Self.externalSpeechSafetyTimeoutMs)
            modelRespondingDeadlineQueue.asyncAfter(
                deadline: .now() + .milliseconds(Int(ceil(delayMs))),
                execute: safetyDeadline.item
            )
        }
        if active {
            echoShield.disarmPostPlaybackGate(playbackEndedAtMs: nil)
        }
    }

    private func externalPlaybackDeadlineFired(generation: UInt64) {
        let nowMs = currentMonotonicNowMs()
        let cleared = stateStore.withLockUnchecked { state -> Bool in
            guard state.isExternalPlaying,
                  state.externalPlaybackDeadlineGeneration == generation else {
                return false
            }
            if state.externalPlaybackDeadlineMs > 0, nowMs < state.externalPlaybackDeadlineMs {
                return false
            }
            state.isExternalPlaying = false
            state.externalPlaybackEndedAtMs = nowMs + Double(state.config.hardwareTailMs)
            self.clearExternalPlaybackDeadlineLocked(&state)
            return true
        }
        if cleared {
            Self.logger.notice("External playback safety deadline expired; clearing stuck external playback state")
            emitEngineStateChanged()
        }
    }

    /// Internal test seam: evaluates the external-speech safety deadline against the injected clock.
    func evaluateExternalPlaybackDeadlineForTesting() {
        let generation = stateStore.withLockUnchecked { $0.externalPlaybackDeadlineGeneration }
        externalPlaybackDeadlineFired(generation: generation)
    }

    private static func monotonicNowMs() -> Double {
        ProcessInfo.processInfo.systemUptime * 1000.0
    }

    private func emitCaptureFrame(_ event: CaptureFrameEvent, generation: UInt64) {
        let cb = stateStore.withLockUnchecked { state -> (@Sendable (CaptureFrameEvent) -> Void)? in
            guard state.isCapturing, state.captureGeneration == generation else { return nil }
            return state.onCaptureFrame
        }
        cb?(event)
    }

    func emitPlaybackState(_ event: PlaybackStateEvent) {
        let cb = stateStore.withLockUnchecked { $0.onPlaybackStateChanged }
        cb?(event)
    }

    func emitEngineError(_ message: String) {
        let cb = stateStore.withLockUnchecked { $0.onEngineError }
        cb?(message)
    }

    private func emitMutedSpeechDetected() {
        let cb = stateStore.withLockUnchecked { $0.onMutedSpeechDetected }
        cb?()
    }

    private func emitAmbientNoisyChanged(_ isNoisy: Bool) {
        let cb = stateStore.withLockUnchecked { $0.onAmbientNoisyChanged }
        cb?(isNoisy)
    }

    private func emitCaptureFrameTelemetry(
        _ telemetry: [CaptureFrameTelemetry],
        generation: UInt64
    ) {
        let cb = stateStore.withLockUnchecked { state -> (@Sendable ([CaptureFrameTelemetry]) -> Void)? in
            guard state.isCapturing, state.captureGeneration == generation else { return nil }
            return state.onCaptureFrameTelemetry
        }
        cb?(telemetry)
    }

    private func emitBargeInStopRequested() {
        let cb = stateStore.withLockUnchecked { $0.onBargeInStopRequested }
        cb?()
    }

    func emitEngineStateChanged() {
        let cb = stateStore.withLockUnchecked { $0.onStateChanged }
        cb?()
    }

    /// Sniffs common audio container magic bytes so `AVAudioFile` gets an accurate format hint.
    public static func sniffAudioFileExtension(for data: Data) -> String {
        AudioPlaybackPipeline.sniffAudioFileExtension(for: data)
    }

    public func notifyAudioRouteChanged() {
        stateStore.withLockUnchecked { state in
            state.isVpioConvergedOnCurrentRoute = false
            state.vpioColdStartConvergesAtMs = 0
        }
    }

    internal static func clampedOutputVolume(
        for gain: Double,
        allowOverUnity: Bool
    ) -> Float {
        let upper = allowOverUnity ? 1.15 : 1.0
        let safe = gain.isFinite ? gain : 0.88
        return Float(max(0.2, min(upper, safe)))
    }

    public func updateConfig(_ config: AudioCaptureConfig) {
        let (
            splitChanged,
            agcChanged,
            duckingChanged,
            aecChanged,
            cutoffChanged,
            captureRate,
            benchmarkWasEnabled,
            vpioActiveNow,
            isCapturingNow
        ) = stateStore.withLockUnchecked {
            state -> (Bool, Bool, Bool, Bool, Bool, Int, Bool, Bool, Bool) in
            let cutoff = abs(state.config.highPassCutoffHz - config.highPassCutoffHz) > 0.1
                || state.config.captureHpfOrder4 != config.captureHpfOrder4
            let split = state.config.dualRouteSplitActive != config.dualRouteSplitActive
                || state.config.dualRouteTopology != config.dualRouteTopology
                || state.config.stereoEarbudSplitActive != config.stereoEarbudSplitActive
            let agc = state.config.voiceProcessingAGC != config.voiceProcessingAGC
            let ducking = state.config.vpioAdvancedDucking != config.vpioAdvancedDucking
            let aec = state.config.aecConfirmedOn != config.aecConfirmedOn
            let sampleRate = state.captureSampleRate
            let benchmarkWasEnabled = state.config.benchmarkRecordingEnabled
            let vpioActiveNow = state.isVoiceProcessingActive
            let isCapturingNow = state.isCapturing
            state.config = config
            return (
                split,
                agc,
                ducking,
                aec,
                cutoff,
                sampleRate,
                benchmarkWasEnabled,
                vpioActiveNow,
                isCapturingNow
            )
        }
        if cutoffChanged {
            let cutoffHz = config.highPassCutoffHz
            let sampleRate = Double(captureRate)
            capture.updateHighPassCutoffOnDspQueue(cutoffHz: cutoffHz, sampleRate: sampleRate)
        }
        let prewarmConfig = config
        dspQueue.async { [weak self] in
            self?.capture.prewarmSileroModelOnDspQueue(config: prewarmConfig)
        }
        if config.benchmarkRecordingEnabled && !benchmarkWasEnabled {
            if isCapturingNow {
                _ = startBenchmarkSessionIfNeeded(config: config, vpioActive: vpioActiveNow)
            }
        } else if !config.benchmarkRecordingEnabled
            && (benchmarkWasEnabled || benchmarkRecorder.isRecording) {
            _ = stopBenchmarkRecording()
        }
        speechGate.updateConfig(config.speechGateConfig)
        echoShield.updateConfig(config.echoShieldConfig)
        telemetry.setAmbientAnalysisEnabled(config.ambientSoundAnalysisEnabled)

        audioQueue.async { [weak self] in
            guard let self, let engine = self.engine else { return }
            _ = try? KhuuObjCException.perform {
                engine.mainMixerNode.outputVolume = Self.clampedOutputVolume(
                    for: config.outputBusGain,
                    allowOverUnity: config.allowOverUnityOutputGain
                )
            }
            if aecChanged && self.configuredAecIntent != config.aecConfirmedOn {
                self.rebuildEnginePreservingStateOnQueue()
                return
            }
            if agcChanged {
                _ = try? KhuuObjCException.perform {
                    if engine.inputNode.isVoiceProcessingEnabled {
                        engine.inputNode.isVoiceProcessingAGCEnabled = config.voiceProcessingAGC
                    }
                }
            }
            if duckingChanged {
                _ = try? KhuuObjCException.perform {
                    if engine.inputNode.isVoiceProcessingEnabled {
                        engine.inputNode.voiceProcessingOtherAudioDuckingConfiguration =
                            Self.makeOtherAudioDuckingConfiguration(
                                advancedDuckingEnabled: config.vpioAdvancedDucking
                            )
                    }
                }
            }
            if splitChanged {
                self.playback.applyRoutingAndChannelMapOnQueue()
            }
        }
    }

    public func setMuted(_ muted: Bool) {
        stateStore.withLockUnchecked { state in
            let wasMuted = state.isMuted
            state.isMuted = muted
            if muted {
                state.pendingCaptureSamples.removeAll(keepingCapacity: false)
                state.pendingRawPostVpioCaptureSamples.removeAll(keepingCapacity: false)
            }
            if wasMuted != muted {
                state.consecutiveAllZeroCaptureMs = 0
                state.allZeroHardwareUnmuteAttempted = false
                state.allZeroRecoveryAttempts = 0
            }
        }
        if muted {
            speechGate.onShielded()
            telemetry.resetAmbientTracking()
            capture.resetHighPassOnDspQueue()
        }
        audioQueue.async { [weak self] in
            guard let self else { return }
            if muted {
                self.cancelCaptureLivenessWatchdogOnQueue()
            } else if self.stateStore.withLockUnchecked({ $0.isCapturing }) {
                self.armCaptureLivenessWatchdogOnQueue()
            }
            guard let engine = self.engine else { return }
            _ = try? KhuuObjCException.perform {
                if engine.inputNode.isVoiceProcessingEnabled {
                    engine.inputNode.isVoiceProcessingInputMuted = muted
                }
            }
        }
    }

    // MARK: - Model-Responding Deadline

    public func setModelResponding(_ responding: Bool) {
        let nowMs = currentMonotonicNowMs()
        var schedule: (generation: UInt64, delayMs: Double)?
        stateStore.withLockUnchecked { state in
            if responding {
                state.untaggedModelResponding = true
                if !state.modelResponding || state.modelRespondingFirstSetAtMs == nil {
                    state.modelRespondingFirstSetAtMs = nowMs
                }
                state.modelResponding = true
                state.modelRespondingAtMs = nowMs
                state.modelRespondingDeadlineMs = nowMs + self.modelRespondingTimeoutMs
                schedule = self.armModelRespondingDeadlineIfNeededLocked(&state, nowMs: nowMs)
            } else {
                _ = self.clearModelRespondingLocked(&state)
            }
        }
        if let schedule {
            scheduleModelRespondingDeadlineCheck(generation: schedule.generation, delayMs: schedule.delayMs)
        }
    }

    /// Turn-scoped responding tracking so completing/cancelling one simultaneous turn cannot
    /// clear `modelResponding` while sibling turns are still streaming.
    public func setModelResponding(_ responding: Bool, turnId: Int) {
        let nowMs = currentMonotonicNowMs()
        var schedule: (generation: UInt64, delayMs: Double)?
        stateStore.withLockUnchecked { state in
            if responding {
                state.respondingTurnIds.insert(turnId)
                if !state.modelResponding || state.modelRespondingFirstSetAtMs == nil {
                    state.modelRespondingFirstSetAtMs = nowMs
                }
                state.modelResponding = true
                state.modelRespondingAtMs = nowMs
                state.modelRespondingDeadlineMs = nowMs + self.modelRespondingTimeoutMs
                schedule = self.armModelRespondingDeadlineIfNeededLocked(&state, nowMs: nowMs)
            } else {
                state.respondingTurnIds.remove(turnId)
                if state.respondingTurnIds.isEmpty, !state.untaggedModelResponding {
                    _ = self.clearModelRespondingLocked(&state)
                } else if state.modelResponding {
                    state.modelRespondingAtMs = nowMs
                    state.modelRespondingDeadlineMs = nowMs + self.modelRespondingTimeoutMs
                    schedule = self.armModelRespondingDeadlineIfNeededLocked(&state, nowMs: nowMs)
                }
            }
        }
        if let schedule {
            scheduleModelRespondingDeadlineCheck(generation: schedule.generation, delayMs: schedule.delayMs)
        }
    }

    public func notifyTurnCompleted(turnId: Int) {
        let stillResponding = stateStore.withLockUnchecked { state -> Bool in
            state.respondingTurnIds.remove(turnId)
            let remaining = !state.respondingTurnIds.isEmpty || state.untaggedModelResponding
            guard !remaining else { return true }
            _ = self.clearModelRespondingLocked(&state)
            return false
        }
        if !stillResponding {
            speechGate.onTurnCompleted()
        }
    }

    public func cancelLivePlayback(turnId: Int) {
        audioQueue.async { [weak self] in
            guard let self else { return }
            self.playback.cancelLivePlaybackOnQueue(turnId: turnId)
        }
    }

    /// Refreshes the model-responding deadline on turn progress without flipping the flag on.
    /// Safe no-op when the model is not currently responding.
    public func noteModelProgress() {
        let nowMs = currentMonotonicNowMs()
        var schedule: (generation: UInt64, delayMs: Double)?
        stateStore.withLockUnchecked { state in
            guard state.modelResponding else { return }
            state.modelRespondingAtMs = nowMs
            state.modelRespondingDeadlineMs = nowMs + self.modelRespondingTimeoutMs
            schedule = self.armModelRespondingDeadlineIfNeededLocked(&state, nowMs: nowMs)
        }
        if let schedule {
            scheduleModelRespondingDeadlineCheck(generation: schedule.generation, delayMs: schedule.delayMs)
        }
    }

    /// Re-arms the deadline WorkItem at most once per 400 ms per active generation so 10–25 Hz
    /// streaming TTS chunks never churn `DispatchWorkItem` allocations; the existing armed item
    /// observes the extended deadline when it fires and reschedules itself if needed.
    private func armModelRespondingDeadlineIfNeededLocked(
        _ state: inout EngineState,
        nowMs: Double
    ) -> (generation: UInt64, delayMs: Double)? {
        if state.modelRespondingDeadlineWorkItem != nil {
            let sinceLastArm = nowMs - state.modelRespondingDeadlineScheduledAtMs
            if sinceLastArm >= 0, sinceLastArm < Self.modelRespondingDeadlineThrottleMs {
                return nil
            }
        }
        state.modelRespondingDeadlineGeneration &+= 1
        state.modelRespondingDeadlineScheduledAtMs = nowMs
        let delayMs: Double
        if let effectiveDeadlineMs = Self.effectiveModelRespondingDeadlineMs(state) {
            delayMs = max(1.0, effectiveDeadlineMs - nowMs)
        } else {
            delayMs = self.modelRespondingTimeoutMs
        }
        return (state.modelRespondingDeadlineGeneration, delayMs)
    }

    public func setForcedHold(ms: Double) {
        let until = Self.monotonicNowMs() + max(0, ms)
        stateStore.withLockUnchecked { $0.forcedHoldUntilMs = max($0.forcedHoldUntilMs, until) }
    }

    public func notifyTurnCompleted() {
        speechGate.onTurnCompleted()
        stateStore.withLockUnchecked { state in
            _ = self.clearModelRespondingLocked(&state)
        }
    }

    func currentMonotonicNowMs() -> Double {
        let now = modelRespondingNowMs()
        return now.isFinite ? now : Self.monotonicNowMs()
    }

    @discardableResult
    func clearModelRespondingLocked(_ state: inout EngineState) -> Bool {
        let wasResponding = state.modelResponding
        state.modelResponding = false
        state.respondingTurnIds.removeAll(keepingCapacity: false)
        state.untaggedModelResponding = false
        state.modelRespondingAtMs = 0
        state.modelRespondingFirstSetAtMs = nil
        state.modelRespondingDeadlineMs = 0
        state.modelRespondingDeadlineScheduledAtMs = 0
        state.modelRespondingDeadlineWorkItem?.cancel()
        state.modelRespondingDeadlineWorkItem = nil
        state.modelRespondingDeadlineGeneration &+= 1
        return wasResponding
    }

    private static func modelRespondingAbsoluteCapElapsed(_ state: EngineState, nowMs: Double) -> Bool {
        guard let firstSetAtMs = state.modelRespondingFirstSetAtMs else { return false }
        return nowMs >= firstSetAtMs + Self.modelRespondingMaxLifetimeMs
    }

    /// Earlier of the sliding progress deadline and the absolute lifetime cap. Returns nil when
    /// neither is armed (for example state seeded directly in tests).
    private static func effectiveModelRespondingDeadlineMs(_ state: EngineState) -> Double? {
        var deadline: Double?
        if state.modelRespondingDeadlineMs > 0 {
            deadline = state.modelRespondingDeadlineMs
        }
        if let firstSetAtMs = state.modelRespondingFirstSetAtMs {
            let absoluteDeadlineMs = firstSetAtMs + Self.modelRespondingMaxLifetimeMs
            deadline = deadline.map { min($0, absoluteDeadlineMs) } ?? absoluteDeadlineMs
        }
        return deadline
    }

    @discardableResult
    private func expireModelRespondingLocked(_ state: inout EngineState) -> Bool {
        guard state.modelResponding else { return false }
        _ = clearModelRespondingLocked(&state)
        state.modelRespondingTimeoutCount += 1
        return true
    }

    /// True only when actual audio buffers/chunks still need flushing. A lane kept alive only
    /// by `turnActive` drain-grace does not count as pending playback.
    private func hasPendingPlaybackBuffers(
        _ state: EngineState,
        ignoring kind: PlaybackLaneKind? = nil
    ) -> Bool {
        func lanePending(_ lane: PlaybackLaneState, _ laneKind: PlaybackLaneKind) -> Bool {
            if kind == laneKind { return false }
            return lane.activeBuffers > 0 || !lane.pendingChunks.isEmpty
        }
        return lanePending(state.speakerLane, .speaker)
            || lanePending(state.earbudLane, .earbud)
            || lanePending(state.bothLane, .both)
            || state.isExternalPlaying
    }

    func expireModelRespondingIfDeadlineElapsedLocked(
        _ state: inout EngineState,
        nowMs: Double,
        ignoring kind: PlaybackLaneKind? = nil
    ) -> Bool {
        guard state.modelResponding,
              let effectiveDeadlineMs = Self.effectiveModelRespondingDeadlineMs(state),
              nowMs >= effectiveDeadlineMs else {
            return false
        }
        // The absolute lifetime cap is a hard bound: even stale unschedulable pendingChunks
        // must never keep `modelResponding` (and therefore echo shield/half-duplex) pinned.
        if !Self.modelRespondingAbsoluteCapElapsed(state, nowMs: nowMs),
           hasPendingPlaybackBuffers(state, ignoring: kind) {
            return false
        }
        return expireModelRespondingLocked(&state)
    }

    private func scheduleModelRespondingDeadlineCheck(generation: UInt64, delayMs: Double) {
        let clampedMs = max(1.0, delayMs.isFinite ? delayMs : Self.defaultModelRespondingTimeoutMs)
        let item = DispatchWorkItem { [weak self] in
            self?.modelRespondingDeadlineFired(generation: generation)
        }
        let armedAtMs = currentMonotonicNowMs()
        let shouldSchedule = stateStore.withLockUnchecked { state -> Bool in
            guard state.modelResponding,
                  state.modelRespondingDeadlineGeneration == generation else {
                return false
            }
            state.modelRespondingDeadlineWorkItem?.cancel()
            state.modelRespondingDeadlineWorkItem = item
            state.modelRespondingDeadlineScheduledAtMs = armedAtMs
            return true
        }
        guard shouldSchedule else { return }
        modelRespondingDeadlineQueue.asyncAfter(
            deadline: .now() + .milliseconds(Int(ceil(clampedMs))),
            execute: item
        )
    }

    private func modelRespondingDeadlineFired(generation: UInt64) {
        let nowMs = currentMonotonicNowMs()
        let outcome: (expired: Bool, rescheduleMs: Double?) = stateStore.withLockUnchecked { state in
            guard state.modelResponding,
                  state.modelRespondingDeadlineGeneration == generation else {
                return (false, nil)
            }
            if let effectiveDeadlineMs = Self.effectiveModelRespondingDeadlineMs(state),
               nowMs < effectiveDeadlineMs {
                return (false, effectiveDeadlineMs - nowMs)
            }
            if self.hasPendingPlaybackBuffers(state),
               !Self.modelRespondingAbsoluteCapElapsed(state, nowMs: nowMs) {
                // Wait for buffered TTS to finish before clearing; lane completion also
                // evaluates the elapsed deadline so a drained lane can end immediately.
                return (false, Self.modelRespondingRecheckMs)
            }
            _ = self.expireModelRespondingLocked(&state)
            return (true, nil)
        }
        if let rescheduleMs = outcome.rescheduleMs {
            scheduleModelRespondingDeadlineCheck(generation: generation, delayMs: rescheduleMs)
        } else if outcome.expired {
            Self.logger.notice("modelResponding deadline expired; clearing stuck responding state")
            emitEngineStateChanged()
        }
    }

    /// Internal test seam: evaluates the deadline against the injected clock without waiting
    /// for the scheduled work item.
    func evaluateModelRespondingDeadlineForTesting() {
        let generation = stateStore.withLockUnchecked { $0.modelRespondingDeadlineGeneration }
        modelRespondingDeadlineFired(generation: generation)
    }

    public func hasRecentSpeechActivity(windowMs: Double) -> Bool {
        speechGate.hasRecentSpeechActivity(nowMs: Self.monotonicNowMs(), windowMs: windowMs)
    }

    // MARK: - Manual Capture Export / Turn Replay Cache

    /// Minimum mono 16-bit PCM bytes for a manual capture export (200 ms floor, with an
    /// 8 kHz / 3,200-byte lower bound) so accidental quick taps do not export tiny doomed WAVs.
    nonisolated static func minimumManualExportPcmBytes(sampleRate: Int) -> Int {
        let resolvedRate = sampleRate > 0 ? sampleRate : 16_000
        return max(3_200, (resolvedRate * 2 * 200) / 1000)
    }

    public func clearManualCaptureBuffer() {
        stateStore.withLockUnchecked { $0.manualCapturePCM.removeAll(keepingCapacity: false) }
    }

    public func exportManualCaptureWavBase64() -> String? {
        let (pcm, rate) = stateStore.withLockUnchecked { ($0.manualCapturePCM, $0.captureSampleRate) }
        guard pcm.count >= Self.minimumManualExportPcmBytes(sampleRate: rate) else { return nil }
        return PCMCodec.wrapRawPCM16AsWavData(pcm: pcm, sampleRate: rate).base64EncodedString()
    }

    /// Stops capture tap on `audioQueue` and drains any in-flight `dspQueue` tap buffers before exporting WAV.
    public func stopCaptureAndExportManualWavBase64() async -> String? {
        captureRequested.withLock { $0 = false }
        captureGeneration.withLock { $0 &+= 1 }
        _ = stopBenchmarkRecording()
        return await withCheckedContinuation { (continuation: CheckedContinuation<String?, Never>) in
            audioQueue.async { [weak self] in
                guard let self else {
                    continuation.resume(returning: nil)
                    return
                }
                self.captureRetryWorkItem?.cancel()
                self.captureRetryWorkItem = nil
                self.captureRouteNotReadyRetryAttempt = 0
                self.captureRebuildRetryWorkItem?.cancel()
                self.captureRebuildRetryWorkItem = nil
                self.cancelCaptureLivenessWatchdogOnQueue()
                self.capture.removeTap(from: self.engine)
                self.telemetry.resetAmbientAnalyzer()
                self.capture.clearTapBufferPool()
                let drainingGen = self.stateStore.withLockUnchecked { $0.captureGeneration }
                self.dspQueue.async { [weak self] in
                    guard let self else {
                        continuation.resume(returning: nil)
                        return
                    }
                    let snapshot: (pcm: Data, rate: Int)? = self.stateStore.withLockUnchecked { state in
                        // stopAll()/stopCapture() advances captureGeneration while leaving isCapturing false;
                        // still export the drained WAV unless a new capture started in the meantime.
                        guard state.captureGeneration == drainingGen || !state.isCapturing else { return nil }
                        state.isCapturing = false
                        state.isMicModeProbeActive = false
                        state.captureGeneration &+= 1
                        state.pendingCaptureSamples.removeAll(keepingCapacity: false)
                        state.pendingRawPostVpioCaptureSamples.removeAll(keepingCapacity: false)
                        return (state.manualCapturePCM, state.captureSampleRate)
                    }
                    guard let snapshot else {
                        // A concurrent startCapture() advanced the generation; never clobber it.
                        continuation.resume(returning: nil)
                        return
                    }
                    self.capture.discardDspConverterOnDspQueue()
                    guard snapshot.pcm.count >= Self.minimumManualExportPcmBytes(sampleRate: snapshot.rate) else {
                        continuation.resume(returning: nil)
                        return
                    }
                    let wav = PCMCodec.wrapRawPCM16AsWavData(
                        pcm: snapshot.pcm,
                        sampleRate: snapshot.rate
                    ).base64EncodedString()
                    continuation.resume(returning: wav)
                }
            }
        }
    }

    /// Pops accumulated 24 kHz live TTS PCM16 bytes for instant zero-network local replay / slow mode.
    public func takeCapturedTurnPCM24k(turnId: Int) -> Data? {
        playback.takeCapturedTurnPCM24k(turnId: turnId)
    }

    // MARK: - Capture / Playback Public API (delegating)

    /// Starts the shared `AVAudioEngine` with VPIO hardware AEC and begins microphone capture.
    public func startCapture(clearManualBuffer: Bool) {
        captureRequested.withLock { $0 = true }
        stateStore.withLockUnchecked { state in
            state.captureStallRecoveryAttempts = 0
            state.lastCaptureStallRecoveryConvertedFrameAtMs = 0
        }
        let expectedGen = captureGeneration.withLock { generation -> UInt64 in
            generation &+= 1
            return generation
        }
        audioQueue.async { [weak self] in
            self?.startCaptureOnQueue(
                clearManualBuffer: clearManualBuffer,
                expectedGeneration: expectedGen
            )
        }
    }

    /// Stops microphone capture tap while keeping playback capable.
    public func stopCapture() {
        captureRequested.withLock { $0 = false }
        let expectedGeneration = captureGeneration.withLock { generation -> UInt64 in
            generation &+= 1
            return generation
        }
        // Clear VPIO state synchronously so an immediate restart's session_start telemetry
        // never reports a stale vpio=true while the engine is stopping or not capturing yet.
        stateStore.withLockUnchecked { $0.isVoiceProcessingActive = false }
        telemetry.setAmbientLowDutyMode(false)
        _ = stopBenchmarkRecording()
        audioQueue.async { [weak self] in
            self?.stopLiveCaptureOnQueue(expectedGeneration: expectedGeneration)
        }
    }

    /// Stops the entire engine (capture + playback) and resets buffered turn audio.
    public func stopAll() {
        captureRequested.withLock { $0 = false }
        captureGeneration.withLock { $0 &+= 1 }
        // Clear VPIO state synchronously so an immediate restart's session_start telemetry
        // never reports a stale vpio=true before the async teardown lands on audioQueue.
        stateStore.withLockUnchecked { state in
            state.isVoiceProcessingActive = false
            state.isRunning = false
        }
        telemetry.setAmbientLowDutyMode(false)
        _ = stopBenchmarkRecording()
        audioQueue.async { [weak self] in
            self?.stopAllOnQueue()
        }
    }

    /// Starts a lightweight non-isolated VPIO input tap on the shared engine so iOS can present
    /// `AVCaptureDevice.showSystemUserInterface(.microphoneModes)` while no live session is active.
    public func startMicModeProbe() async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            audioQueue.async { [weak self] in
                guard let self else {
                    continuation.resume(returning: ())
                    return
                }
                do {
                    try self.startMicModeProbeOnQueue()
                    continuation.resume(returning: ())
                } catch {
                    continuation.resume(throwing: error)
                }
            }
        }
    }

    /// Removes the temporary mic-mode probe tap if no live capture is running.
    public func stopMicModeProbe() {
        audioQueue.async { [weak self] in
            self?.stopMicModeProbeOnQueue()
        }
    }

    /// Drops cached captured TTS PCM keyed by server turnId (called on reconnect where
    /// the new server session reuses low turn ids).
    public func clearCapturedTurnAudio() {
        telemetry.resetMeterWindowForNewCapture()
        capture.scheduleIdlePauseResetOnDspQueue()
        playback.clearCapturedTurnPCM()
        let wasResponding = stateStore.withLockUnchecked { state -> Bool in
            state.playbackEndedAtMs = 0
            state.speakerPlaybackStartedAtMs = 0
            state.externalPlaybackEndedAtMs = 0
            state.forcedHoldUntilMs = 0
            state.postPlaybackGateUntilMs = 0
            self.speechGate.reset()
            self.echoShield.reset()
            let wasResponding = self.clearModelRespondingLocked(&state)
            return wasResponding
        }
        if wasResponding {
            emitEngineStateChanged()
        }
    }

    /// Registers a lightweight listener invoked when engine/capture/VPIO readiness changes.
    public func setStateChangeListener(_ listener: (@Sendable () -> Void)?) {
        stateStore.withLockUnchecked { $0.onStateChanged = listener }
    }

    /// Enqueues a 24 kHz Int16 mono PCM base64 chunk onto either speaker, earbuds, or default bus.
    public func enqueueLivePCM24k(base64: String, turnId: Int, bus: AudioOutputBus) {
        audioQueue.async { [weak self] in
            guard let self, let raw = Data(base64Encoded: base64), !raw.isEmpty else { return }
            self.playback.enqueueLivePCM24kOnQueue(raw, turnId: turnId, bus: bus)
        }
    }

    /// Enqueues already-decoded raw 24 kHz Int16 mono PCM16LE without a Base64 round-trip.
    public func enqueueLivePCM24k(pcm16LE: Data, turnId: Int, bus: AudioOutputBus) {
        guard !pcm16LE.isEmpty else { return }
        audioQueue.async { [weak self] in
            guard let self else { return }
            self.playback.enqueueLivePCM24kOnQueue(pcm16LE, turnId: turnId, bus: bus)
        }
    }

    /// Flushes in-flight live streaming playback immediately (barge-in / mute / turn cancel).
    public func flushLivePlayback() {
        audioQueue.async { [weak self] in
            self?.playback.flushLivePlaybackOnQueue()
        }
    }

    /// Plays a one-shot WAV buffer (replay / slow mode / Walkie message) in memory with optional pitch-preserved speed.
    public func playWavData(
        _ wavData: Data,
        playbackRate: Float,
        bus: AudioOutputBus,
        onComplete: (@Sendable () -> Void)?
    ) {
        playWavData(
            wavData,
            playbackRate: playbackRate,
            bus: bus,
            isStandaloneHistoryReplay: false,
            onComplete: onComplete
        )
    }

    public func playWavData(
        _ wavData: Data,
        playbackRate: Float,
        bus: AudioOutputBus,
        isStandaloneHistoryReplay: Bool,
        onComplete: (@Sendable () -> Void)?
    ) {
        audioQueue.async { [weak self] in
            self?.playback.playWavDataOnQueue(
                wavData,
                playbackRate: playbackRate,
                bus: bus,
                isStandaloneHistoryReplay: isStandaloneHistoryReplay,
                onComplete: onComplete
            )
        }
    }

    public func stopReplay() {
        audioQueue.async { [weak self] in
            self?.playback.stopReplayOnQueue()
        }
    }

    // MARK: - Engine Graph Lifecycle (audioQueue)

    /// Safely tears down an `AVAudioEngine` in iOS 18+ safe order:
    /// remove tap -> stop players -> disable VPIO (before `engine.stop()` to avoid iOS 18+
    /// `AURemoteIO` teardown crashes) -> stop engine -> fallback VPIO disable if still active ->
    /// disconnect outputNode inputs -> reset graph, with every AVFAudio call guarded against
    /// Objective-C `NSException`.
    internal static func safeStopAndTeardownEngine(
        _ engine: AVAudioEngine?,
        players: [AVAudioPlayerNode?],
        stepObserver: (@Sendable (EngineTeardownStep) -> Void)? = nil
    ) {
        guard let engine else { return }
        stepObserver?(.removeTap)
        _ = try? KhuuObjCException.perform {
            engine.inputNode.removeTap(onBus: 0)
        }
        stepObserver?(.stopPlayers)
        for player in players {
            _ = try? KhuuObjCException.perform {
                player?.stop()
            }
        }
        stepObserver?(.disableVPIO)
        _ = try? KhuuObjCException.perform {
            if engine.inputNode.isVoiceProcessingEnabled {
                try? engine.inputNode.setVoiceProcessingEnabled(false)
            }
        }
        stepObserver?(.stopEngine)
        _ = try? KhuuObjCException.perform {
            if engine.isRunning {
                engine.stop()
            }
        }
        _ = try? KhuuObjCException.perform {
            if engine.inputNode.isVoiceProcessingEnabled {
                stepObserver?(.disableVPIOFallback)
                try? engine.inputNode.setVoiceProcessingEnabled(false)
            }
        }
        stepObserver?(.disconnectOutput)
        _ = try? KhuuObjCException.perform {
            engine.disconnectNodeInput(engine.outputNode)
        }
        stepObserver?(.resetEngine)
        _ = try? KhuuObjCException.perform {
            engine.reset()
        }
    }

    private func teardownEngineGraphOnQueue(preserveTurnAudio: Bool) {
        configReconfigureWorkItem?.cancel()
        configReconfigureWorkItem = nil
        cancelVpioRecoveryOnQueue()
        cancelCaptureLivenessWatchdogOnQueue()
        captureRebuildRetryWorkItem?.cancel()
        captureRebuildRetryWorkItem = nil
        captureRetryWorkItem?.cancel()
        captureRetryWorkItem = nil
        captureRouteNotReadyRetryAttempt = 0
        playback.cancelPendingBargeFlushOnQueue(restoreVolume: true)
        playback.cancelPendingFlushWorkItemsOnQueue()
        capture.clearTapBufferPool()
        playback.resetSimultaneousDuckingOnQueue()
        if let token = configChangeToken {
            NotificationCenter.default.removeObserver(token)
            configChangeToken = nil
        }
        configuredAecIntent = nil

        Self.safeStopAndTeardownEngine(
            engine,
            players: playback.playerNodesOnQueue()
        )

        engine = nil
        playback.clearGraphOnQueue()
        if !preserveTurnAudio {
            playback.clearCapturedTurnPCM()
        }

        resetPlaybackStateOnQueue(clearEngineState: true)
        emitEngineStateChanged()
    }

    @discardableResult
    private func resetPlaybackStateOnQueue(clearEngineState: Bool) -> PlaybackResetOutcome {
        playback.cancelReplayCompletionWatchdogOnQueue()
        let outcome = stateStore.withLockUnchecked { state -> PlaybackResetOutcome in
            let playing = state.speakerLane.isActive || state.earbudLane.isActive || state.bothLane.isActive
            if clearEngineState {
                state.isRunning = false
                state.isVoiceProcessingActive = false
                state.isVpioConvergedOnCurrentRoute = false
                state.vpioColdStartConvergesAtMs = 0
                state.dualRouteChannelMapApplied = false
            }
            state.speakerLane.resetForFlush()
            state.earbudLane.resetForFlush()
            state.bothLane.resetForFlush()
            state.replayGeneration &+= 1
            state.isExternalPlaying = false
            state.isStandaloneHistoryReplay = false
            self.clearExternalPlaybackDeadlineLocked(&state)
            _ = self.clearModelRespondingLocked(&state)
            state.postPlaybackGateUntilMs = 0
            state.speakerPlaybackStartedAtMs = 0
            let displaced = state.pendingReplayCompletion
            state.pendingReplayCompletion = nil
            return PlaybackResetOutcome(
                wasCapturing: state.isCapturing,
                wasProbeActive: state.isMicModeProbeActive,
                wasPlaying: playing,
                displacedReplay: displaced,
                tailMs: state.config.hardwareTailMs,
                underruns: state.playbackUnderrunCount
            )
        }
        outcome.displacedReplay?()
        if outcome.wasPlaying {
            emitPlaybackState(
                PlaybackStateEvent(
                    isPlaying: false,
                    isSpeakerAudible: false,
                    remainingMs: 0,
                    hardwareTailMs: outcome.tailMs,
                    underrunCount: outcome.underruns
                )
            )
        }
        return outcome
    }

    internal func rebuildEnginePreservingStateOnQueue(retryAttempt: Int = 0) {
        let (wasCapturing, wasProbe) = stateStore.withLockUnchecked { ($0.isCapturing, $0.isMicModeProbeActive) }
        let captureRestartGen = wasCapturing ? internalCaptureRestartGenerationOnQueue() : nil
        teardownEngineGraphOnQueue(preserveTurnAudio: true)
        do {
            _ = try ensureEnginePreparedOnQueue()
            if wasCapturing {
                if let captureRestartGen {
                    startCaptureOnQueue(
                        clearManualBuffer: false,
                        expectedGeneration: captureRestartGen
                    )
                }
            } else if wasProbe {
                try startMicModeProbeOnQueue()
            }
        } catch {
            if wasCapturing, let captureRestartGen {
                scheduleRebuildRetryOnQueue(
                    clearManualBuffer: false,
                    expectedGeneration: captureRestartGen,
                    retryAttempt: retryAttempt + 1,
                    lastError: error
                )
            } else {
                emitEngineError("Audio engine reconfigure failed: \(error.localizedDescription)")
            }
        }
    }

    private func scheduleRebuildRetryOnQueue(
        clearManualBuffer: Bool,
        expectedGeneration: UInt64,
        retryAttempt: Int,
        lastError: Error? = nil
    ) {
        guard retryAttempt <= Self.maxCaptureRebuildRetryAttempts else {
            rollbackFailedCaptureStartOnQueue(expectedSessionGeneration: expectedGeneration)
            let reason = lastError?.localizedDescription ?? "Audio hardware route is not ready yet"
            emitEngineError("Audio engine reconfigure failed: \(reason)")
            return
        }
        captureRebuildRetryWorkItem?.cancel()
        captureRebuildRetryWorkItem = nil
        let delayIndex = max(0, min(retryAttempt - 1, Self.captureRebuildRetryDelaysMs.count - 1))
        let delayMs = Self.captureRebuildRetryDelaysMs[delayIndex]
        let generationLock = captureGeneration
        let item = DispatchWorkItem { [weak self] in
            guard let self else { return }
            guard let pending = self.captureRebuildRetryWorkItem, !pending.isCancelled else { return }
            self.captureRebuildRetryWorkItem = nil
            guard generationLock.withLock({ $0 }) == expectedGeneration else { return }
            let stillCapturing = self.stateStore.withLockUnchecked { $0.isCapturing }
            guard stillCapturing else { return }
            do {
                _ = try self.ensureEnginePreparedOnQueue()
                guard generationLock.withLock({ $0 }) == expectedGeneration else { return }
                let stillCapturingAfterPrepare = self.stateStore.withLockUnchecked { $0.isCapturing }
                guard stillCapturingAfterPrepare else { return }
                self.startCaptureOnQueue(
                    clearManualBuffer: clearManualBuffer,
                    expectedGeneration: expectedGeneration
                )
            } catch {
                if retryAttempt < Self.maxCaptureRebuildRetryAttempts {
                    self.scheduleRebuildRetryOnQueue(
                        clearManualBuffer: clearManualBuffer,
                        expectedGeneration: expectedGeneration,
                        retryAttempt: retryAttempt + 1,
                        lastError: error
                    )
                } else {
                    self.rollbackFailedCaptureStartOnQueue(expectedSessionGeneration: expectedGeneration)
                    self.emitEngineError("Audio engine reconfigure failed: \(error.localizedDescription)")
                }
            }
        }
        captureRebuildRetryWorkItem = item
        audioQueue.asyncAfter(deadline: .now() + .milliseconds(delayMs), execute: item)
    }

    // MARK: - Capture Liveness Watchdog (audioQueue)

    private func armCaptureLivenessWatchdogOnQueue() {
        cancelCaptureLivenessWatchdogOnQueue()
        let token = captureLivenessWatchdogToken
        let rawInterval = captureLivenessCheckIntervalMsForTesting
        let intervalMs = rawInterval.isFinite
            ? max(1.0, rawInterval)
            : Self.defaultCaptureLivenessCheckIntervalMs
        let item = DispatchWorkItem { [weak self] in
            self?.captureLivenessWatchdogFiredOnQueue(token: token)
        }
        captureLivenessWatchdogWorkItem = item
        audioQueue.asyncAfter(deadline: .now() + .milliseconds(Int(ceil(intervalMs))), execute: item)
    }

    private func cancelCaptureLivenessWatchdogOnQueue() {
        captureLivenessWatchdogWorkItem?.cancel()
        captureLivenessWatchdogWorkItem = nil
        captureLivenessWatchdogToken &+= 1
    }

    private func captureLivenessWatchdogFiredOnQueue(token: UInt64) {
        guard token == captureLivenessWatchdogToken,
              let currentItem = captureLivenessWatchdogWorkItem,
              !currentItem.isCancelled else { return }
        captureLivenessWatchdogWorkItem = nil
        performCaptureLivenessWatchdogCheckOnQueue()
    }

    /// Test seam: runs the liveness check synchronously on `audioQueue`.
    internal func evaluateCaptureLivenessWatchdogForTesting() {
        audioQueue.sync {
            performCaptureLivenessWatchdogCheckOnQueue()
        }
    }

    /// Test seam: marks a pending configuration-change recovery item on `audioQueue` so unit
    /// tests can verify the liveness watchdog defers instead of racing with route recovery.
    internal func setPendingConfigReconfigureForTesting(_ active: Bool) {
        audioQueue.sync {
            configReconfigureWorkItem?.cancel()
            configReconfigureWorkItem = active ? DispatchWorkItem {} : nil
        }
    }

    private func performCaptureLivenessWatchdogCheckOnQueue() {
        let nowMs = currentMonotonicNowMs()
        let snapshot = stateStore.withLockUnchecked { state -> (
            isCapturing: Bool,
            isMuted: Bool,
            captureStartedAtMs: Double,
            lastConvertedCaptureFrameAtMs: Double,
            recoveryAttempts: Int,
            consecutiveAllZeroCaptureMs: Double,
            allZeroHardwareUnmuteAttempted: Bool,
            allZeroRecoveryAttempts: Int
        ) in
            let capturing = state.isCapturing
            let muted = state.isMuted
            if capturing, !muted, state.captureStallRecoveryAttempts > 0,
               state.lastConvertedCaptureFrameAtMs > state.lastCaptureStallRecoveryConvertedFrameAtMs {
                state.captureStallRecoveryAttempts = 0
                state.lastCaptureStallRecoveryConvertedFrameAtMs = state.lastConvertedCaptureFrameAtMs
            }
            return (
                capturing,
                muted,
                state.captureStartedAtMs,
                state.lastConvertedCaptureFrameAtMs,
                state.captureStallRecoveryAttempts,
                state.consecutiveAllZeroCaptureMs,
                state.allZeroHardwareUnmuteAttempted,
                state.allZeroRecoveryAttempts
            )
        }
        guard snapshot.isCapturing, !snapshot.isMuted else { return }
        if captureRetryWorkItem != nil
            || captureRebuildRetryWorkItem != nil
            || configReconfigureWorkItem != nil {
            armCaptureLivenessWatchdogOnQueue()
            return
        }

        let rawUnmuteThreshold = captureAllZeroUnmuteThresholdMsForTesting
        let unmuteThresholdMs = rawUnmuteThreshold.isFinite
            ? max(0.0, rawUnmuteThreshold)
            : Self.defaultCaptureAllZeroUnmuteThresholdMs
        if snapshot.consecutiveAllZeroCaptureMs >= unmuteThresholdMs {
            if !snapshot.allZeroHardwareUnmuteAttempted {
                let didMark = stateStore.withLockUnchecked { state -> Bool in
                    guard state.isCapturing, !state.isMuted, !state.allZeroHardwareUnmuteAttempted else {
                        return false
                    }
                    state.allZeroHardwareUnmuteAttempted = true
                    return true
                }
                if didMark {
                    Self.logger.warning(
                        "Capture liveness detected sustained exact all-zero frames; requesting hardware input unmute"
                    )
                    AudioSessionCoordinator.enqueueHardwareInputMute(false)
                }
            }

            let rawRecoveryThreshold = captureAllZeroRecoveryThresholdMsForTesting
            let recoveryThresholdMs = rawRecoveryThreshold.isFinite
                ? max(0.0, rawRecoveryThreshold)
                : Self.defaultCaptureAllZeroRecoveryThresholdMs
            let backoffFactor = Double(1 + snapshot.allZeroRecoveryAttempts)
            let effectiveRecoveryThresholdMs = recoveryThresholdMs * max(1.0, backoffFactor)
            if snapshot.allZeroRecoveryAttempts < Self.maxCaptureAllZeroRecoveryAttempts,
               snapshot.consecutiveAllZeroCaptureMs >= effectiveRecoveryThresholdMs {
                let nextAttempt = snapshot.allZeroRecoveryAttempts + 1
                let shouldRecover = stateStore.withLockUnchecked { state -> Bool in
                    guard state.isCapturing, !state.isMuted else { return false }
                    // Never tear down an actively playing TTS graph for digital silence.
                    let playbackActive =
                        state.speakerLane.activeBuffers > 0
                        || !state.speakerLane.pendingChunks.isEmpty
                        || state.earbudLane.activeBuffers > 0
                        || !state.earbudLane.pendingChunks.isEmpty
                        || state.bothLane.activeBuffers > 0
                        || !state.bothLane.pendingChunks.isEmpty
                        || state.isExternalPlaying
                    guard !playbackActive else { return false }
                    state.allZeroRecoveryAttempts = nextAttempt
                    state.consecutiveAllZeroCaptureMs = 0
                    return true
                }
                if shouldRecover {
                    Self.logger.warning(
                        "Capture liveness detected persistent all-zero frames; recovering capture graph (attempt \(nextAttempt, privacy: .public)/\(Self.maxCaptureAllZeroRecoveryAttempts, privacy: .public))"
                    )
                    rebuildEnginePreservingStateOnQueue()
                    let shouldRearm = stateStore.withLockUnchecked { $0.isCapturing && !$0.isMuted }
                    if shouldRearm, captureRebuildRetryWorkItem == nil {
                        armCaptureLivenessWatchdogOnQueue()
                    }
                    return
                }
            }
        }

        let rawThreshold = captureLivenessStallThresholdMsForTesting
        let stallThresholdMs = rawThreshold.isFinite
            ? max(0.0, rawThreshold)
            : Self.defaultCaptureLivenessStallThresholdMs
        let lastProgressMs = max(snapshot.captureStartedAtMs, snapshot.lastConvertedCaptureFrameAtMs)
        let engineHealthy = captureLivenessEngineRunningOverrideForTesting ?? (engine?.isRunning ?? false)
        let stalled = !engineHealthy || (nowMs - lastProgressMs) >= stallThresholdMs
        if !stalled {
            armCaptureLivenessWatchdogOnQueue()
            return
        }

        if snapshot.recoveryAttempts < Self.maxCaptureStallRecoveryAttempts {
            let nextAttempt = snapshot.recoveryAttempts + 1
            stateStore.withLockUnchecked { state in
                state.captureStallRecoveryAttempts = nextAttempt
                state.lastCaptureStallRecoveryConvertedFrameAtMs = state.lastConvertedCaptureFrameAtMs
            }
            Self.logger.warning(
                "Capture liveness stalled (engineRunning=\(engineHealthy, privacy: .public)); rebuilding engine graph (attempt \(nextAttempt, privacy: .public)/\(Self.maxCaptureStallRecoveryAttempts, privacy: .public))"
            )
            rebuildEnginePreservingStateOnQueue()
            let shouldRearm = stateStore.withLockUnchecked { $0.isCapturing && !$0.isMuted }
            if shouldRearm, captureRebuildRetryWorkItem == nil {
                armCaptureLivenessWatchdogOnQueue()
            }
        } else {
            Self.logger.warning("Capture liveness recovery attempts exhausted; rolling back capture state")
            rollbackFailedCaptureStartOnQueue()
            emitEngineError("Microphone capture stopped responding. Tap to restart.")
        }
    }

    /// Pure stale-pending-chunk activity check used by capture-frame gating and tests.
    static func isPendingChunkActivityFresh(
        pendingChunkCount: Int,
        pendingChunksSinceMs: Double,
        nowMs: Double,
        maxAgeMs: Double
    ) -> Bool {
        guard pendingChunkCount > 0 else { return false }
        guard pendingChunksSinceMs > 0, nowMs.isFinite else { return true }
        return nowMs - pendingChunksSinceMs < maxAgeMs
    }


    func ensureEnginePreparedOnQueue(restoreCaptureTapOnRebuild: Bool = true) throws -> AVAudioEngine {
        // Verify/re-activate the AVAudioSession profile state before touching AVAudioEngine, then
        // drain any queued configure/activate work so the graph observes the freshly configured
        // session (never blocks main).
        AudioSessionCoordinator.scheduleEnsureActiveFromAudioEngine()
        AudioSessionCoordinator.waitForPendingSessionWorkOffMainThread()
        let (desiredAec, agcEnabled, advancedDuckingEnabled, isMuted) = stateStore.withLockUnchecked { state in
            (
                state.config.aecConfirmedOn,
                state.config.voiceProcessingAGC,
                state.config.vpioAdvancedDucking,
                state.isMuted
            )
        }
        var pendingCaptureRestore: (sessionGeneration: UInt64, dspGeneration: UInt64)? = nil

        if let existing = engine {
            if configuredAecIntent != desiredAec {
                // Rebuild only when the requested AEC intent differs from what this graph was
                // built with. A hardware/multiRoute route that silently declines VPIO must not
                // trigger an infinite teardown loop on every enqueued playback chunk.
                if restoreCaptureTapOnRebuild {
                    rebuildEnginePreservingStateOnQueue()
                    if let rebuilt = engine {
                        return rebuilt
                    }
                } else {
                    // Caller (`startCaptureOnQueue`) is about to install the capture tap itself;
                    // tear down and fall through to build one fresh engine without double-tapping.
                    teardownEngineGraphOnQueue(preserveTurnAudio: true)
                }
            } else {
                if existing.isRunning {
                    return existing
                }
                do {
                    try KhuuObjCException.perform {
                        try existing.start()
                    }
                    AudioSessionCoordinator.schedulePostEngineStartMicVerificationFromAudioEngine()
                    if configChangeToken == nil {
                        installConfigChangeObserver(for: existing)
                    }
                    let existingVPIO = (try? KhuuObjCException.perform {
                        existing.inputNode.isVoiceProcessingEnabled
                    }) ?? false
                    stateStore.withLockUnchecked { state in
                        state.isRunning = true
                        state.isVoiceProcessingActive = existingVPIO
                        state.isVpioConvergedOnCurrentRoute = false
                        state.vpioColdStartConvergesAtMs = 0
                    }
                    if desiredAec && !existingVPIO {
                        scheduleVpioSelfHealIfNeededOnQueue()
                    }
                    playback.applyRoutingAndChannelMapOnQueue()
                    emitEngineStateChanged()
                    return existing
                } catch {
                    Self.logger.warning(
                        "Existing audio engine restart failed (\(error.localizedDescription, privacy: .public)); rebuilding fresh engine"
                    )
                    let captureSnapshot = stateStore.withLockUnchecked { state -> (isCapturing: Bool, dspGeneration: UInt64) in
                        (state.isCapturing, state.captureGeneration)
                    }
                    let sessionGeneration = captureGeneration.withLock { $0 }
                    if captureSnapshot.isCapturing {
                        if restoreCaptureTapOnRebuild, captureRequested.withLock({ $0 }) {
                            pendingCaptureRestore = (
                                sessionGeneration: sessionGeneration,
                                dspGeneration: captureSnapshot.dspGeneration
                            )
                        } else if !captureRequested.withLock({ $0 }) {
                            // A synchronous stop superseded this epoch while the graph was torn
                            // down; clear capture state so a dead tap is never reported active.
                            captureRequested.withLock { $0 = false }
                            cancelCaptureLivenessWatchdogOnQueue()
                            let nextGen = stateStore.withLockUnchecked { state -> UInt64 in
                                state.isCapturing = false
                                state.isMicModeProbeActive = false
                                state.captureStallRecoveryAttempts = 0
                                state.lastCaptureStallRecoveryConvertedFrameAtMs = 0
                                state.consecutiveAllZeroCaptureMs = 0
                                state.allZeroHardwareUnmuteAttempted = false
                                state.allZeroRecoveryAttempts = 0
                                self.speechGate.reset()
                                self.echoShield.reset()
                                state.captureGeneration &+= 1
                                state.pendingCaptureSamples.removeAll(keepingCapacity: false)
                                state.pendingRawPostVpioCaptureSamples.removeAll(keepingCapacity: false)
                                return state.captureGeneration
                            }
                            capture.scheduleDspResetAfterStop(nextGeneration: nextGen)
                        }
                    }
                    teardownEngineGraphOnQueue(preserveTurnAudio: true)
                    // Fall through to build a fresh engine cleanly, restoring the capture tap below.
                }
            }
        }

        do {
            // Pre-flight hardware format validation before allocating or touching VPIO.
            let formats = try makeValidatedCaptureFormatsOnQueue()
            let (gain, allowOverUnity) = stateStore.withLockUnchecked {
                ($0.config.outputBusGain, $0.config.allowOverUnityOutputGain)
            }
            let newEngine = try buildFreshEngineGraphOnQueue(
                desiredAec: desiredAec,
                agcEnabled: agcEnabled,
                advancedDuckingEnabled: advancedDuckingEnabled,
                isMuted: isMuted,
                liveMono24k: formats.liveMono24k,
                stereo24k: formats.stereo24k,
                gain: gain,
                allowOverUnity: allowOverUnity
            )

            configuredAecIntent = desiredAec
            let vpioActiveNow = (try? KhuuObjCException.perform {
                newEngine.inputNode.isVoiceProcessingEnabled
            }) ?? false
            stateStore.withLockUnchecked { state in
                state.isRunning = true
                state.isVoiceProcessingActive = vpioActiveNow
                state.isVpioConvergedOnCurrentRoute = false
                state.vpioColdStartConvergesAtMs = 0
            }
            if desiredAec && !vpioActiveNow {
                scheduleVpioSelfHealIfNeededOnQueue()
            }

            if let pendingCaptureRestore {
                restoreCaptureTapAfterEngineRebuildOnQueue(
                    engine: newEngine,
                    expectedSessionGeneration: pendingCaptureRestore.sessionGeneration,
                    expectedDspGeneration: pendingCaptureRestore.dspGeneration
                )
            }

            // Apply CoreAudio output channel map AFTER prepare()/start() so the output AudioUnit is initialized.
            playback.applyRoutingAndChannelMapOnQueue()
            emitEngineStateChanged()
            return newEngine
        } catch {
            if let pendingCaptureRestore,
               captureGeneration.withLock({ $0 }) == pendingCaptureRestore.sessionGeneration {
                // The old graph (and its capture tap) was torn down above and rebuilding failed:
                // never leave `isCapturing == true` without an installed tap.
                clearCaptureStateAfterFailedEngineRebuildOnQueue(
                    reason: error,
                    expectedSessionGeneration: pendingCaptureRestore.sessionGeneration
                )
            }
            throw error
        }
    }

    /// Reinstalls the capture tap immediately after `ensureEnginePreparedOnQueue` rebuilt a fresh
    /// engine while capture was active, and restarts the liveness watchdog. On failure capture
    /// state is cleared and upper layers are notified so they can re-heal capture.
    private func restoreCaptureTapAfterEngineRebuildOnQueue(
        engine eng: AVAudioEngine,
        expectedSessionGeneration: UInt64,
        expectedDspGeneration: UInt64
    ) {
        guard captureRequested.withLock({ $0 }),
              captureGeneration.withLock({ $0 }) == expectedSessionGeneration,
              stateStore.withLockUnchecked({ $0.isCapturing && $0.captureGeneration == expectedDspGeneration }) else {
            return
        }
        do {
            try installCaptureTapCoreOnQueue(eng, clearManualBuffer: false)
            Self.logger.notice("Capture tap restored after playback engine rebuild")
        } catch {
            guard captureGeneration.withLock({ $0 }) == expectedSessionGeneration else {
                // A synchronous stopCapture()/stopAll() superseded this capture epoch; the queued
                // stop will clear state, so do not invent an error or clobber a newer start.
                return
            }
            Self.logger.warning(
                "Capture tap restore after engine rebuild failed (\(error.localizedDescription, privacy: .public)); clearing capture state"
            )
            clearCaptureStateAfterFailedEngineRebuildOnQueue(
                reason: error,
                expectedSessionGeneration: expectedSessionGeneration
            )
        }
    }

    private func clearCaptureStateAfterFailedEngineRebuildOnQueue(
        reason: Error,
        expectedSessionGeneration: UInt64? = nil
    ) {
        if let expectedSessionGeneration {
            if captureGeneration.withLock({ $0 }) == expectedSessionGeneration {
                captureRequested.withLock { $0 = false }
            }
        } else {
            captureRequested.withLock { $0 = false }
        }
        captureRebuildRetryWorkItem?.cancel()
        captureRebuildRetryWorkItem = nil
        captureRetryWorkItem?.cancel()
        captureRetryWorkItem = nil
        captureRouteNotReadyRetryAttempt = 0
        cancelCaptureLivenessWatchdogOnQueue()
        capture.removeTap(from: engine)
        telemetry.resetAmbientAnalyzer()
        capture.clearTapBufferPool()
        playback.resetSimultaneousDuckingOnQueue()
        let nextGen = stateStore.withLockUnchecked { state -> UInt64 in
            state.isCapturing = false
            state.isMicModeProbeActive = false
            state.captureStallRecoveryAttempts = 0
            state.lastCaptureStallRecoveryConvertedFrameAtMs = 0
            state.consecutiveAllZeroCaptureMs = 0
            state.allZeroHardwareUnmuteAttempted = false
            state.allZeroRecoveryAttempts = 0
            self.speechGate.reset()
            self.echoShield.reset()
            state.captureGeneration &+= 1
            state.pendingCaptureSamples.removeAll(keepingCapacity: false)
            state.pendingRawPostVpioCaptureSamples.removeAll(keepingCapacity: false)
            return state.captureGeneration
        }
        capture.scheduleDspResetAfterStop(nextGeneration: nextGen)
        emitEngineStateChanged()
        emitEngineError("Audio capture failed after engine rebuild: \(reason.localizedDescription)")
    }

    private func makeValidatedCaptureFormatsOnQueue() throws -> (
        liveMono24k: AVAudioFormat,
        stereo24k: AVAudioFormat
    ) {
        let formatValidator = stateStore.withLockUnchecked { $0.sessionFormatValidatorForTesting }
        let isHardwareReady: Bool
        if let formatValidator {
            isHardwareReady = formatValidator()
        } else {
            let session = AVAudioSession.sharedInstance()
            isHardwareReady = session.sampleRate > 0 && session.outputNumberOfChannels > 0
        }
        guard isHardwareReady else {
            throw NSError(
                domain: "KhuuAudio",
                code: Self.routeNotReadyErrorCode,
                userInfo: [NSLocalizedDescriptionKey: "Audio hardware route is not ready yet"]
            )
        }

        guard let liveMono24k = AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: 24_000,
            channels: 1,
            interleaved: false
        ), let stereo24k = AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: 24_000,
            channels: 2,
            interleaved: false
        ) else {
            throw NSError(
                domain: "KhuuAudio",
                code: 1,
                userInfo: [NSLocalizedDescriptionKey: "Failed to build 24 kHz audio formats"]
            )
        }
        return (liveMono24k, stereo24k)
    }

    private func buildFreshEngineGraphOnQueue(
        desiredAec: Bool,
        agcEnabled: Bool,
        advancedDuckingEnabled: Bool,
        isMuted: Bool,
        liveMono24k: AVAudioFormat,
        stereo24k: AVAudioFormat,
        gain: Double,
        allowOverUnity: Bool
    ) throws -> AVAudioEngine {
        if desiredAec {
            do {
                return try buildAndStartEngineGraphOnQueue(
                    enableVPIO: true,
                    agcEnabled: agcEnabled,
                    advancedDuckingEnabled: advancedDuckingEnabled,
                    isMuted: isMuted,
                    liveMono24k: liveMono24k,
                    stereo24k: stereo24k,
                    gain: gain,
                    allowOverUnity: allowOverUnity
                )
            } catch {
                let nsError = error as NSError
                let isRouteNotReady =
                    nsError.domain == "KhuuAudio" && nsError.code == Self.routeNotReadyErrorCode
                guard !isRouteNotReady else { throw error }
                Self.logger.warning(
                    "VPIO enable/start failed (\(error.localizedDescription, privacy: .public)); falling back to clean non-VPIO engine"
                )
                return try buildAndStartEngineGraphOnQueue(
                    enableVPIO: false,
                    agcEnabled: agcEnabled,
                    advancedDuckingEnabled: advancedDuckingEnabled,
                    isMuted: isMuted,
                    liveMono24k: liveMono24k,
                    stereo24k: stereo24k,
                    gain: gain,
                    allowOverUnity: allowOverUnity
                )
            }
        }
        return try buildAndStartEngineGraphOnQueue(
            enableVPIO: false,
            agcEnabled: agcEnabled,
            advancedDuckingEnabled: advancedDuckingEnabled,
            isMuted: isMuted,
            liveMono24k: liveMono24k,
            stereo24k: stereo24k,
            gain: gain,
            allowOverUnity: allowOverUnity
        )
    }

    /// Builds and starts a fresh audio engine graph on `audioQueue`.
    /// Enables VPIO while stopped BEFORE touching `mainMixerNode`/`outputNode` so `AVAudioEngine`
    /// has no existing connections to replay when `AURemoteIO` swaps to `AUVoiceIO`.
    private func buildAndStartEngineGraphOnQueue(
        enableVPIO: Bool,
        agcEnabled: Bool,
        advancedDuckingEnabled: Bool,
        isMuted: Bool,
        liveMono24k: AVAudioFormat,
        stereo24k: AVAudioFormat,
        gain: Double,
        allowOverUnity: Bool
    ) throws -> AVAudioEngine {
        let (attemptObserver, stepObserver) = stateStore.withLockUnchecked {
            ($0.buildGraphAttemptObserverForTesting, $0.graphBuildStepObserverForTesting)
        }
        attemptObserver?(enableVPIO)

        let newEngine = AVAudioEngine()
        var spkNode: AVAudioPlayerNode? = nil
        var earNode: AVAudioPlayerNode? = nil
        var bothNode: AVAudioPlayerNode? = nil
        var repNode: AVAudioPlayerNode? = nil

        do {
            // 1. Enable VPIO FIRST while stopped, before accessing mainMixerNode or outputNode.
            // When VPIO is bypassed (Shared AirPods / DualRoute Whisper), explicitly access and
            // prime `newEngine.inputNode` while stopped so AURemoteIO initializes with Bus 1
            // input enabled instead of starting output-only (`EnableIO = 0`).
            var vpioActive = false
            var preStartNonVpioInputFormat: AVAudioFormat? = nil
            if enableVPIO {
                stepObserver?(.enableVPIO)
                let vpioHook = stateStore.withLockUnchecked { $0.vpioEnableHookForTesting }
                try KhuuObjCException.perform {
                    if let vpioHook {
                        try vpioHook()
                    }
                    let inputNode = newEngine.inputNode
                    try inputNode.setVoiceProcessingEnabled(true)
                    vpioActive = inputNode.isVoiceProcessingEnabled
                }
            } else {
                preStartNonVpioInputFormat = try KhuuObjCException.perform {
                    let inputNode = newEngine.inputNode
                    let inputFmt = inputNode.inputFormat(forBus: 0)
                    _ = inputNode.outputFormat(forBus: 0)
                    return inputFmt
                }
            }

            // 2. Validate the post-VPIO hardware output format before attaching/connecting anything.
            // On real hardware (not headless unit tests), never start an output-only engine when
            // capture is requested but the input route has not finished activating yet; throw
            // route-not-ready so the bounded capture retry ladder builds a fresh primed engine.
            if !enableVPIO,
               stateStore.withLockUnchecked({ $0.sessionFormatValidatorForTesting }) == nil,
               captureRequested.withLock({ $0 }),
               let preStartNonVpioInputFormat,
               preStartNonVpioInputFormat.sampleRate <= 0 || preStartNonVpioInputFormat.channelCount == 0 {
                throw NSError(
                    domain: "KhuuAudio",
                    code: Self.routeNotReadyErrorCode,
                    userInfo: [NSLocalizedDescriptionKey: "Audio hardware route is not ready yet"]
                )
            }
            if !newEngine.isRunning {
                stateStore.withLockUnchecked { $0.didPrimeInputNodeBeforeStart = true }
            }
            stepObserver?(.validateOutputFormat)
            let outputFormat = try KhuuObjCException.perform {
                newEngine.outputNode.outputFormat(forBus: 0)
            }
            guard outputFormat.sampleRate > 0, outputFormat.channelCount > 0 else {
                throw NSError(
                    domain: "KhuuAudio",
                    code: Self.routeNotReadyErrorCode,
                    userInfo: [NSLocalizedDescriptionKey: "Audio hardware route is not ready yet"]
                )
            }

            // 3. Create/attach nodes and connect playback graph using post-VPIO formats before start.
            stepObserver?(.attachAndConnectPlayback)
            let graph = try attachGraphNodesOnQueue(
                to: newEngine,
                enableVPIO: enableVPIO,
                hardwareOutputFormat: outputFormat,
                liveMono24k: liveMono24k,
                stereo24k: stereo24k,
                gain: gain,
                allowOverUnity: allowOverUnity,
                speakerNode: &spkNode,
                earbudNode: &earNode,
                bothNode: &bothNode,
                replayNode: &repNode
            )

            // 4. Configure VPIO properties once voice processing is active (before prepare/start).
            stepObserver?(.configureVPIOProperties)
            try configureVoiceProcessingPropertiesOnQueue(
                newEngine,
                vpioActive: vpioActive,
                agcEnabled: agcEnabled,
                advancedDuckingEnabled: advancedDuckingEnabled,
                isMuted: isMuted
            )

            // 5. Register the configuration-change observer before starting: VPIO can reconfigure
            // the I/O unit right after start, and a missed notification leaves a stopped engine silent.
            installConfigChangeObserver(for: newEngine)
            stepObserver?(.prepareAndStart)
            try KhuuObjCException.perform {
                newEngine.prepare()
                try newEngine.start()
            }
            AudioSessionCoordinator.schedulePostEngineStartMicVerificationFromAudioEngine()

            engine = newEngine
            playback.attachGraphOnQueue(
                engine: newEngine,
                mixer: graph.mixer,
                speaker: graph.speaker,
                earbud: graph.earbud,
                both: graph.both,
                replay: graph.replay,
                pitch: graph.pitch,
                format: liveMono24k
            )
            if vpioActive {
                cancelVpioRecoveryOnQueue()
                vpioRecoveryAttemptedForCurrentRoute = false
            }
            return newEngine
        } catch {
            if let token = configChangeToken {
                NotificationCenter.default.removeObserver(token)
                configChangeToken = nil
            }
            Self.safeStopAndTeardownEngine(
                newEngine,
                players: [spkNode, earNode, bothNode, repNode]
            )
            throw error
        }
    }

    private func attachGraphNodesOnQueue(
        to newEngine: AVAudioEngine,
        enableVPIO: Bool,
        hardwareOutputFormat: AVAudioFormat,
        liveMono24k: AVAudioFormat,
        stereo24k: AVAudioFormat,
        gain: Double,
        allowOverUnity: Bool,
        speakerNode: inout AVAudioPlayerNode?,
        earbudNode: inout AVAudioPlayerNode?,
        bothNode: inout AVAudioPlayerNode?,
        replayNode: inout AVAudioPlayerNode?
    ) throws -> EngineGraphNodes {
        let mixer = AVAudioMixerNode()
        let spk = AVAudioPlayerNode()
        let ear = AVAudioPlayerNode()
        let both = AVAudioPlayerNode()
        let rep = AVAudioPlayerNode()
        let pitch = AVAudioUnitTimePitch()
        speakerNode = spk
        earbudNode = ear
        bothNode = both
        replayNode = rep

        try KhuuObjCException.perform {
            newEngine.attach(mixer)
            newEngine.attach(spk)
            newEngine.attach(ear)
            newEngine.attach(both)
            newEngine.attach(rep)
            newEngine.attach(pitch)
            let mainMixer = newEngine.mainMixerNode
            newEngine.connect(spk, to: mixer, format: liveMono24k)
            newEngine.connect(ear, to: mixer, format: liveMono24k)
            newEngine.connect(both, to: mixer, format: liveMono24k)
            newEngine.connect(rep, to: pitch, format: liveMono24k)
            newEngine.connect(pitch, to: mixer, format: liveMono24k)
            newEngine.connect(mixer, to: mainMixer, format: stereo24k)
        }

        // Explicitly bind mainMixer -> outputNode using the post-VPIO format so VPIO Bus 0
        // always receives a live playback reference before prepare()/start(). On non-VPIO
        // multichannel routes (DualRoute .multiRoute), pin the outputNode client input stream
        // to 2-channel stereo so ChannelMap source channels 0 (speaker) and 1 (earbuds) exist
        // regardless of physical hardware channel count (e.g. 3-4 discrete channels).
        let explicitOutputClientFormat: AVAudioFormat? = {
            guard !enableVPIO,
                  hardwareOutputFormat.sampleRate > 0,
                  hardwareOutputFormat.channelCount >= 2 else {
                return nil
            }
            return AVAudioFormat(
                standardFormatWithSampleRate: hardwareOutputFormat.sampleRate,
                channels: 2
            )
        }()
        if let explicitOutputClientFormat {
            do {
                try KhuuObjCException.perform {
                    newEngine.connect(
                        newEngine.mainMixerNode,
                        to: newEngine.outputNode,
                        format: explicitOutputClientFormat
                    )
                }
            } catch {
                try KhuuObjCException.perform {
                    newEngine.connect(
                        newEngine.mainMixerNode,
                        to: newEngine.outputNode,
                        format: nil
                    )
                }
            }
        } else {
            try KhuuObjCException.perform {
                newEngine.connect(newEngine.mainMixerNode, to: newEngine.outputNode, format: nil)
            }
        }

        try KhuuObjCException.perform {
            newEngine.mainMixerNode.outputVolume = Self.clampedOutputVolume(
                for: gain,
                allowOverUnity: allowOverUnity
            )
        }
        return EngineGraphNodes(
            mixer: mixer,
            speaker: spk,
            earbud: ear,
            both: both,
            replay: rep,
            pitch: pitch
        )
    }

    internal static func makeOtherAudioDuckingConfiguration(
        advancedDuckingEnabled: Bool
    ) -> AVAudioVoiceProcessingOtherAudioDuckingConfiguration {
        AVAudioVoiceProcessingOtherAudioDuckingConfiguration(
            enableAdvancedDucking: ObjCBool(advancedDuckingEnabled),
            duckingLevel: advancedDuckingEnabled ? .default : .min
        )
    }

    private func configureVoiceProcessingPropertiesOnQueue(
        _ newEngine: AVAudioEngine,
        vpioActive: Bool,
        agcEnabled: Bool,
        advancedDuckingEnabled: Bool,
        isMuted: Bool
    ) throws {
        guard vpioActive else { return }
        try KhuuObjCException.perform {
            let inputNode = newEngine.inputNode
            inputNode.isVoiceProcessingAGCEnabled = agcEnabled
            inputNode.isVoiceProcessingInputMuted = isMuted
            inputNode.voiceProcessingOtherAudioDuckingConfiguration =
                Self.makeOtherAudioDuckingConfiguration(
                    advancedDuckingEnabled: advancedDuckingEnabled
                )
            _ = inputNode.setMutedSpeechActivityEventListener { [weak self] event in
                if event == .started {
                    self?.emitMutedSpeechDetected()
                }
            }
        }
    }

    private func installConfigChangeObserver(for eng: AVAudioEngine) {
        if let oldToken = configChangeToken {
            NotificationCenter.default.removeObserver(oldToken)
            configChangeToken = nil
        }
        configChangeToken = NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange,
            object: eng,
            queue: nil
        ) { [weak self] _ in
            self?.scheduleConfigRecovery()
        }
    }

    private func scheduleConfigRecovery() {
        audioQueue.async { [weak self] in
            guard let self else { return }
            self.configReconfigureWorkItem?.cancel()
            // Pause the capture liveness watchdog during the 80 ms CoreAudio route-settle
            // debounce so it cannot misdiagnose the stopped engine as a capture stall.
            self.cancelCaptureLivenessWatchdogOnQueue()
            // Cancel pending flush work items immediately so none can fire during the 80 ms debounce
            // after CoreAudio stops the engine on route change/interruption. Keep lane completion
            // watchdogs armed (and re-arm any missing ones) so flapping config changes cannot leave
            // active lanes without a safety net.
            self.playback.cancelPendingFlushWorkItemsOnQueue(cancelCompletionWatchdogs: false)
            self.playback.rearmActiveLaneCompletionWatchdogsOnQueue()
            let item = DispatchWorkItem { [weak self] in
                self?.recoverAfterConfigurationChangeOnQueue()
            }
            self.configReconfigureWorkItem = item
            self.audioQueue.asyncAfter(deadline: .now() + .milliseconds(80), execute: item)
        }
    }

    private func cancelVpioRecoveryOnQueue() {
        vpioRecoveryWorkItem?.cancel()
        vpioRecoveryWorkItem = nil
        vpioRecoveryToken &+= 1
    }

    /// Bounded, latched self-heal: if the current route silently declined VPIO while AEC was
    /// desired, retry a graph rebuild at most once (600 ms later) once capture is idle-safe.
    /// Active TTS playback defers the check up to 3 times instead of burning the one-shot latch.
    private func scheduleVpioSelfHealIfNeededOnQueue() {
        guard !vpioRecoveryAttemptedForCurrentRoute, vpioRecoveryWorkItem == nil else { return }
        vpioRecoveryAttemptedForCurrentRoute = true
        scheduleVpioSelfHealCheckOnQueue(deferredRetriesUsed: 0)
    }

    private func scheduleVpioSelfHealCheckOnQueue(deferredRetriesUsed: Int) {
        vpioRecoveryToken &+= 1
        let token = vpioRecoveryToken
        let delayMs = vpioSelfHealDelayMsOnQueue(forDeferredRetry: deferredRetriesUsed > 0)
        let item = DispatchWorkItem { [weak self] in
            guard let self, self.vpioRecoveryToken == token else { return }
            self.vpioRecoveryWorkItem = nil
            let desiredAec = self.stateStore.withLockUnchecked { $0.config.aecConfirmedOn }
            guard desiredAec else { return }
            let snapshot = self.stateStore.withLockUnchecked { state -> (
                isCapturing: Bool,
                isMuted: Bool,
                isVoiceProcessingActive: Bool,
                playbackActive: Bool
            ) in
                let anyLaneActive = state.speakerLane.isActive
                    || state.earbudLane.isActive
                    || state.bothLane.isActive
                return (
                    isCapturing: state.isCapturing,
                    isMuted: state.isMuted,
                    isVoiceProcessingActive: state.isVoiceProcessingActive,
                    playbackActive: state.isExternalPlaying || anyLaneActive
                )
            }
            guard snapshot.isCapturing,
                  !snapshot.isMuted,
                  !snapshot.isVoiceProcessingActive else { return }
            if snapshot.playbackActive {
                guard deferredRetriesUsed < Self.maxVpioSelfHealDeferredRetries else {
                    Self.logger.notice("VPIO self-heal giving up after deferred retries during active playback")
                    return
                }
                Self.logger.notice("VPIO self-heal deferred during active playback (retry \(deferredRetriesUsed + 1, privacy: .public)/\(Self.maxVpioSelfHealDeferredRetries, privacy: .public))")
                self.scheduleVpioSelfHealCheckOnQueue(deferredRetriesUsed: deferredRetriesUsed + 1)
                return
            }
            Self.logger.notice("VPIO self-heal rebuilding engine graph (desired AEC active, VPIO inactive)")
            self.rebuildEnginePreservingStateOnQueue()
        }
        vpioRecoveryWorkItem = item
        audioQueue.asyncAfter(deadline: .now() + .milliseconds(Int(delayMs)), execute: item)
    }

    private func vpioSelfHealDelayMsOnQueue(forDeferredRetry: Bool) -> Int {
        let rawPrimary = vpioRecoveryDelayMsForTesting
        let primary = rawPrimary.isFinite
            ? max(0.0, rawPrimary)
            : Self.defaultVpioRecoveryDelayMs
        if !forDeferredRetry {
            return Int(ceil(primary))
        }
        // A fast test override applies to deferred retries too so tests do not wait 1.5 s.
        if primary < Self.defaultVpioRecoveryDelayMs {
            return Int(ceil(primary))
        }
        let rawDeferred = vpioRecoveryDeferredRetryDelayMsForTesting
        let deferred = rawDeferred.isFinite
            ? max(0.0, rawDeferred)
            : Self.defaultVpioRecoveryDeferredRetryDelayMs
        return Int(ceil(deferred))
    }

    private func recoverAfterConfigurationChangeOnQueue() {
        guard let eng = engine else { return }
        // A new route/config epoch gets one clean VPIO self-heal retry.
        cancelVpioRecoveryOnQueue()
        vpioRecoveryAttemptedForCurrentRoute = false

        // Remove any stale tap BEFORE starting the engine after a hardware format change.
        playback.cancelPendingBargeFlushOnQueue(restoreVolume: true)
        cancelCaptureLivenessWatchdogOnQueue()
        captureRebuildRetryWorkItem?.cancel()
        captureRebuildRetryWorkItem = nil
        captureRetryWorkItem?.cancel()
        captureRetryWorkItem = nil
        captureRouteNotReadyRetryAttempt = 0
        capture.removeTap(from: eng)
        playback.cancelPendingFlushWorkItemsOnQueue()
        playback.stopAllPlayersOnQueue()

        let resetOutcome = resetPlaybackStateOnQueue(clearEngineState: false)
        let captureRestartGen = resetOutcome.wasCapturing ? internalCaptureRestartGenerationOnQueue() : nil
        // Verify/re-activate the AVAudioSession profile state, then drain queued session work
        // before restarting so CoreAudio observes the settled configuration.
        AudioSessionCoordinator.scheduleEnsureActiveFromAudioEngine()
        AudioSessionCoordinator.waitForPendingSessionWorkOffMainThread()

        do {
            if !eng.isRunning {
                try KhuuObjCException.perform {
                    try eng.start()
                }
                AudioSessionCoordinator.schedulePostEngineStartMicVerificationFromAudioEngine()
            }
            if configChangeToken == nil {
                installConfigChangeObserver(for: eng)
            }
            if configuredAecIntent == nil {
                configuredAecIntent = stateStore.withLockUnchecked { $0.config.aecConfirmedOn }
            }
            let vpioActiveNow = (try? KhuuObjCException.perform {
                eng.inputNode.isVoiceProcessingEnabled
            }) ?? false
            let desiredAec = stateStore.withLockUnchecked { $0.config.aecConfirmedOn }
            stateStore.withLockUnchecked { state in
                state.isRunning = eng.isRunning
                state.isVoiceProcessingActive = vpioActiveNow
                state.isVpioConvergedOnCurrentRoute = false
                state.vpioColdStartConvergesAtMs = 0
            }
            if desiredAec && !vpioActiveNow {
                scheduleVpioSelfHealIfNeededOnQueue()
            }
            playback.applyRoutingAndChannelMapOnQueue()
            emitEngineStateChanged()
            if resetOutcome.wasCapturing {
                if let captureRestartGen {
                    startCaptureOnQueue(
                        clearManualBuffer: false,
                        expectedGeneration: captureRestartGen
                    )
                }
            } else if resetOutcome.wasProbeActive {
                try startMicModeProbeOnQueue()
            }
        } catch {
            stateStore.withLockUnchecked { state in
                state.isRunning = false
            }
            emitEngineError("Audio recovery failed: \(error.localizedDescription)")
            teardownEngineGraphOnQueue(preserveTurnAudio: true)
            rebuildEnginePreservingStateOnQueue()
        }
    }

    // MARK: - Capture Lifecycle (audioQueue)

    private func startCaptureOnQueue(
        clearManualBuffer: Bool,
        expectedGeneration: UInt64,
        retryAttempt: Int = 0
    ) {
        let generationLock = captureGeneration
        guard generationLock.withLock({ $0 }) == expectedGeneration else { return }
        if retryAttempt == 0 {
            captureRouteNotReadyRetryAttempt = 0
        }
        // Ensure the audio session FIFO finished configuring before installing the capture tap.
        AudioSessionCoordinator.waitForPendingSessionWorkOffMainThread()
        guard generationLock.withLock({ $0 }) == expectedGeneration else { return }
        captureRetryWorkItem?.cancel()
        captureRetryWorkItem = nil

        do {
            let eng = try ensureEnginePreparedOnQueue(restoreCaptureTapOnRebuild: false)
            guard generationLock.withLock({ $0 }) == expectedGeneration else { return }
            try installCaptureTapCoreOnQueue(eng, clearManualBuffer: clearManualBuffer)
        } catch {
            if Self.isRouteNotReadyError(error) || Self.isInputFormatUnavailableError(error) {
                if self.engine != nil {
                    // Tear down the broken (possibly output-only/dead-tap) engine graph BEFORE
                    // scheduling the next retry rung so the retry builds a fresh AVAudioEngine
                    // with inputNode primed instead of returning the same dead running engine.
                    let preservedRetryAttempt = captureRouteNotReadyRetryAttempt
                    teardownEngineGraphOnQueue(preserveTurnAudio: true)
                    captureRouteNotReadyRetryAttempt = preservedRetryAttempt
                }
                if scheduleCaptureRetryOnQueue(
                    clearManualBuffer: clearManualBuffer,
                    expectedGeneration: expectedGeneration
                ) {
                    return
                }
                rollbackFailedCaptureStartOnQueue(expectedSessionGeneration: expectedGeneration)
                if Self.isInputFormatUnavailableError(error) {
                    emitEngineError("Microphone input format unavailable")
                } else {
                    emitEngineError("Audio capture failed: \(error.localizedDescription)")
                }
                return
            }
            if Self.isResamplerInitError(error) {
                rollbackFailedCaptureStartOnQueue(expectedSessionGeneration: expectedGeneration)
                emitEngineError("Unable to initialize PCM resampler")
                return
            }
            rollbackFailedCaptureStartOnQueue(expectedSessionGeneration: expectedGeneration)
            emitEngineError("Audio capture failed: \(error.localizedDescription)")
        }
    }

    /// Installs/restores the capture input tap + DSP configuration on an already prepared engine.
    /// Gate and echo-shield state are reset atomically inside the capture generation lock so stale
    /// tap/DSP callbacks from a previous epoch cannot re-poison the new session.
    private func installCaptureTapCoreOnQueue(
        _ eng: AVAudioEngine,
        clearManualBuffer: Bool
    ) throws {
        let inputNode = eng.inputNode
        capture.removeTap(from: eng)

        let hwFormat = try KhuuObjCException.perform {
            inputNode.outputFormat(forBus: 0)
        }
        guard Self.isValidInputFormat(hwFormat) else {
            throw NSError(
                domain: "KhuuAudio",
                code: Self.inputFormatUnavailableErrorCode,
                userInfo: [NSLocalizedDescriptionKey: "Microphone input format unavailable"]
            )
        }

        let targetRate: Double = stateStore.withLockUnchecked { $0.config.narrowbandMode ? 8_000.0 : 16_000.0 }
        guard let targetFormat = AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: targetRate,
            channels: 1,
            interleaved: false
        ), let converter = Self.makeAudioConverter(from: hwFormat, to: targetFormat) else {
            throw NSError(
                domain: "KhuuAudio",
                code: Self.resamplerInitErrorCode,
                userInfo: [NSLocalizedDescriptionKey: "Unable to initialize PCM resampler"]
            )
        }

        telemetry.resetAmbientAnalyzer()
        telemetry.configureAmbientAnalyzer(format: targetFormat)

        let (nextGeneration, cutoffHz) = stateStore.withLockUnchecked { state -> (UInt64, Double) in
            let wasAlreadyCapturing = state.isCapturing
            state.captureGeneration &+= 1
            state.isCapturing = true
            state.isMicModeProbeActive = false
            state.captureSampleRate = Int(targetRate)
            state.pendingCaptureSamples.removeAll(keepingCapacity: true)
            state.pendingRawPostVpioCaptureSamples.removeAll(keepingCapacity: true)
            state.playbackUnderrunCount = 0
            state.playbackEndedAtMs = 0
            state.speakerPlaybackStartedAtMs = 0
            state.externalPlaybackEndedAtMs = 0
            state.forcedHoldUntilMs = 0
            state.postPlaybackGateUntilMs = 0
            state.consecutiveAllZeroCaptureMs = 0
            if !wasAlreadyCapturing {
                state.captureStallRecoveryAttempts = 0
                state.lastCaptureStallRecoveryConvertedFrameAtMs = 0
                state.allZeroHardwareUnmuteAttempted = false
                state.allZeroRecoveryAttempts = 0
            }
            if clearManualBuffer {
                state.manualCapturePCM.removeAll(keepingCapacity: false)
            }
            self.speechGate.reset()
            self.echoShield.reset()
            return (state.captureGeneration, state.config.highPassCutoffHz)
        }
        telemetry.resetMeterWindowForNewCapture()

        // Enqueue converter handoff onto serial dspQueue BEFORE installing tap so it strictly precedes any tap buffer.
        capture.scheduleCaptureDspConfiguration(
            generation: nextGeneration,
            converter: converter,
            targetFormat: targetFormat,
            cutoffHz: cutoffHz,
            targetRate: targetRate
        )

        let tapFrames = AVAudioFrameCount(
            max(
                Self.minCaptureTapFrames,
                min(
                    Self.maxCaptureTapFrames,
                    Int(hwFormat.sampleRate * Self.captureTapWindowSeconds)
                )
            )
        )
        // Tap bufferSize is advisory; preallocate headroom so VPIO buffers sized by the
        // hardware IO quantum never fall back to per-callback allocation.
        let poolCapacity = max(tapFrames, AVAudioFrameCount(Self.maxCaptureTapFrames))
        try capture.installCaptureTap(
            on: inputNode,
            hardwareFormat: hwFormat,
            tapFrames: tapFrames,
            poolCapacity: poolCapacity,
            generation: nextGeneration
        )
        let captureStartedAtMs = currentMonotonicNowMs()
        stateStore.withLockUnchecked { state in
            state.captureStartedAtMs = captureStartedAtMs
            state.lastCaptureTapAtMs = 0
            state.lastConvertedCaptureFrameAtMs = 0
        }
        // Voice processing can reconfigure the I/O unit right after start and leave the engine
        // stopped; make sure the engine is pulling audio once the tap is attached.
        if !eng.isRunning {
            try KhuuObjCException.perform {
                try eng.start()
            }
        }
        let vpioActiveNow = (try? KhuuObjCException.perform {
            inputNode.isVoiceProcessingEnabled
        }) ?? false
        stateStore.withLockUnchecked { state in
            state.isRunning = eng.isRunning
            state.isVoiceProcessingActive = vpioActiveNow
        }
        let benchmarkSnapshot = stateStore.withLockUnchecked { state -> (Bool, AudioCaptureConfig) in
            (state.config.benchmarkRecordingEnabled, state.config)
        }
        if benchmarkSnapshot.0 {
            _ = startBenchmarkSessionIfNeeded(
                config: benchmarkSnapshot.1,
                vpioActive: vpioActiveNow
            )
        }
        let isMutedNow = stateStore.withLockUnchecked { $0.isMuted }
        if !isMutedNow {
            armCaptureLivenessWatchdogOnQueue()
        }
        // Clean start resets the route-not-ready retry ladder for the next capture epoch.
        captureRouteNotReadyRetryAttempt = 0
        Self.logger.notice("Capture tap installed: \(hwFormat.sampleRate, privacy: .public) Hz / \(hwFormat.channelCount, privacy: .public) ch, tap=\(tapFrames, privacy: .public) frames, running=\(eng.isRunning, privacy: .public), vpio=\(vpioActiveNow, privacy: .public)")
        // Always publish the freshly observed VPIO state so ConversationViewModel can
        // resync ambientUpdate(aecActive:) with the server after async tap installation.
        emitEngineStateChanged()
    }

    /// Rolls back a failed capture start so a dead mic never leaves `isCapturing == true`
    /// or a stale tap/DSP generation behind.
    private func rollbackFailedCaptureStartOnQueue(expectedSessionGeneration: UInt64? = nil) {
        if let expectedSessionGeneration {
            if captureGeneration.withLock({ $0 }) == expectedSessionGeneration {
                captureRequested.withLock { $0 = false }
            }
        } else {
            captureRequested.withLock { $0 = false }
        }
        captureRetryWorkItem?.cancel()
        captureRetryWorkItem = nil
        captureRouteNotReadyRetryAttempt = 0
        captureRebuildRetryWorkItem?.cancel()
        captureRebuildRetryWorkItem = nil
        cancelCaptureLivenessWatchdogOnQueue()
        capture.removeTap(from: engine)
        telemetry.resetAmbientAnalyzer()
        capture.clearTapBufferPool()
        let nextGen = stateStore.withLockUnchecked { state -> UInt64 in
            state.isCapturing = false
            state.isMicModeProbeActive = false
            state.captureStallRecoveryAttempts = 0
            state.lastCaptureStallRecoveryConvertedFrameAtMs = 0
            state.consecutiveAllZeroCaptureMs = 0
            state.allZeroHardwareUnmuteAttempted = false
            state.allZeroRecoveryAttempts = 0
            self.speechGate.reset()
            self.echoShield.reset()
            _ = self.clearModelRespondingLocked(&state)
            state.isExternalPlaying = false
            state.isStandaloneHistoryReplay = false
            self.clearExternalPlaybackDeadlineLocked(&state)
            state.captureGeneration &+= 1
            state.pendingCaptureSamples.removeAll(keepingCapacity: false)
            state.pendingRawPostVpioCaptureSamples.removeAll(keepingCapacity: false)
            return state.captureGeneration
        }
        playback.resetSimultaneousDuckingOnQueue()
        capture.scheduleDspResetAfterStop(nextGeneration: nextGen)
        emitEngineStateChanged()
    }

    /// Internal test seam: simulates a non-retryable capture-start failure on `audioQueue`
    /// and returns whether rollback cleared capture state and advanced the generation.
    internal func simulateCaptureStartFailureForTesting(
        errorMessage: String = "Audio capture failed"
    ) -> (isCapturing: Bool, generationAdvanced: Bool) {
        audioQueue.sync { () -> (isCapturing: Bool, generationAdvanced: Bool) in
            let before = stateStore.withLockUnchecked { state -> UInt64 in
                state.isCapturing = true
                state.captureGeneration &+= 1
                return state.captureGeneration
            }
            rollbackFailedCaptureStartOnQueue()
            emitEngineError(errorMessage)
            let after = stateStore.withLockUnchecked { state -> (Bool, UInt64) in
                (state.isCapturing, state.captureGeneration)
            }
            return (isCapturing: after.0, generationAdvanced: after.1 > before)
        }
    }

    private static func isRouteNotReadyError(_ error: Error) -> Bool {
        let nsError = error as NSError
        return nsError.domain == "KhuuAudio" && nsError.code == routeNotReadyErrorCode
    }

    private static func isInputFormatUnavailableError(_ error: Error) -> Bool {
        let nsError = error as NSError
        return nsError.domain == "KhuuAudio" && nsError.code == inputFormatUnavailableErrorCode
    }

    private static func isResamplerInitError(_ error: Error) -> Bool {
        let nsError = error as NSError
        return nsError.domain == "KhuuAudio" && nsError.code == resamplerInitErrorCode
    }

    private static func isValidInputFormat(_ format: AVAudioFormat) -> Bool {
        format.sampleRate > 0 && format.channelCount > 0
    }

    /// Schedules the next rung of the bounded route-not-ready capture retry ladder on `audioQueue`.
    /// Returns false once the ladder is exhausted so callers roll back a dead capture start.
    @discardableResult
    private func scheduleCaptureRetryOnQueue(
        clearManualBuffer: Bool,
        expectedGeneration: UInt64
    ) -> Bool {
        let retryDelaysMs = captureRouteNotReadyRetryDelaysMsForTesting
            ?? Self.captureRouteNotReadyRetryDelaysMs
        let attemptIndex = captureRouteNotReadyRetryAttempt
        guard attemptIndex >= 0, attemptIndex < retryDelaysMs.count else { return false }
        let delayMs = max(0, retryDelaysMs[attemptIndex])
        captureRouteNotReadyRetryAttempt = attemptIndex + 1
        let nextRetryAttempt = captureRouteNotReadyRetryAttempt
        let expectedGen = stateStore.withLockUnchecked { $0.captureGeneration }
        let generationLock = captureGeneration
        let item = DispatchWorkItem { [weak self] in
            guard let self else { return }
            guard let pending = self.captureRetryWorkItem, !pending.isCancelled else { return }
            self.captureRetryWorkItem = nil
            guard generationLock.withLock({ $0 }) == expectedGeneration else { return }
            let stillCurrent = self.stateStore.withLockUnchecked { state -> Bool in
                state.captureGeneration == expectedGen
            }
            guard stillCurrent else { return }
            self.startCaptureOnQueue(
                clearManualBuffer: clearManualBuffer,
                expectedGeneration: expectedGeneration,
                retryAttempt: nextRetryAttempt
            )
        }
        captureRetryWorkItem?.cancel()
        captureRetryWorkItem = item
        audioQueue.asyncAfter(
            deadline: .now() + .milliseconds(delayMs),
            execute: item
        )
        return true
    }

    /// Internal route/config/VPIO rebuilds continue the currently active capture epoch.
    /// Returns nil when a synchronous `stopCapture()`/`stopAll()` cancelled capture.
    private func internalCaptureRestartGenerationOnQueue() -> UInt64? {
        guard captureRequested.withLock({ $0 }) else { return nil }
        let gen = captureGeneration.withLock { $0 }
        guard captureRequested.withLock({ $0 }) else { return nil }
        return gen
    }

    private func startMicModeProbeOnQueue() throws {
        let alreadyCapturing = stateStore.withLockUnchecked { $0.isCapturing }
        if alreadyCapturing { return }

        let initialEng = try ensureEnginePreparedOnQueue()
        var inputNode = initialEng.inputNode
        capture.removeTap(from: initialEng)

        var hwFormat = try KhuuObjCException.perform {
            inputNode.outputFormat(forBus: 0)
        }
        if !Self.isValidInputFormat(hwFormat) {
            // A prior output-only/non-VPIO graph can expose an invalid input format on this
            // route. Tear it down once and rebuild a fresh primed engine before giving up.
            teardownEngineGraphOnQueue(preserveTurnAudio: true)
            let rebuilt = try ensureEnginePreparedOnQueue()
            inputNode = rebuilt.inputNode
            capture.removeTap(from: rebuilt)
            hwFormat = try KhuuObjCException.perform {
                inputNode.outputFormat(forBus: 0)
            }
        }
        guard Self.isValidInputFormat(hwFormat) else {
            throw NSError(
                domain: "KhuuAudio",
                code: Self.inputFormatUnavailableErrorCode,
                userInfo: [NSLocalizedDescriptionKey: "Microphone input format unavailable"]
            )
        }
        try capture.installMicModeProbeTap(on: inputNode)
        stateStore.withLockUnchecked { $0.isMicModeProbeActive = true }
    }

    private func stopMicModeProbeOnQueue() {
        let (shouldRemove, shouldTearDownEngine) = stateStore.withLockUnchecked { state -> (Bool, Bool) in
            guard state.isMicModeProbeActive else { return (false, false) }
            state.isMicModeProbeActive = false
            let anyPlayback = state.speakerLane.isActive
                || state.earbudLane.isActive
                || state.bothLane.isActive
                || state.isExternalPlaying
            return (!state.isCapturing, !state.isCapturing && !anyPlayback)
        }
        if shouldTearDownEngine {
            teardownEngineGraphOnQueue(preserveTurnAudio: true)
        } else if shouldRemove {
            capture.removeTap(from: engine)
        }
    }

    private func stopCaptureOnQueue() {
        stopLiveCaptureOnQueue(expectedGeneration: nil)
    }

    /// Generation-fenced capture stop: a stale stop queued during rapid off/on must never tear
    /// down a newer capture session whose `captureGeneration` advanced past this request.
    private func stopLiveCaptureOnQueue(expectedGeneration: UInt64?) {
        if let expectedGeneration,
           captureGeneration.withLock({ $0 }) != expectedGeneration {
            Self.logger.debug(
                "Skipping stale capture stop for generation \(expectedGeneration, privacy: .public); newer capture epoch is active"
            )
            return
        }
        _ = stopBenchmarkRecording()
        cancelVpioRecoveryOnQueue()
        cancelCaptureLivenessWatchdogOnQueue()
        captureRebuildRetryWorkItem?.cancel()
        captureRebuildRetryWorkItem = nil
        captureRetryWorkItem?.cancel()
        captureRetryWorkItem = nil
        captureRouteNotReadyRetryAttempt = 0
        capture.removeTap(from: engine)
        telemetry.resetAmbientAnalyzer()
        capture.clearTapBufferPool()
        let nextGen = stateStore.withLockUnchecked { state -> UInt64 in
            state.isCapturing = false
            state.isVoiceProcessingActive = false
            state.isMicModeProbeActive = false
            state.captureStallRecoveryAttempts = 0
            state.lastCaptureStallRecoveryConvertedFrameAtMs = 0
            state.consecutiveAllZeroCaptureMs = 0
            state.allZeroHardwareUnmuteAttempted = false
            state.allZeroRecoveryAttempts = 0
            self.speechGate.reset()
            self.echoShield.reset()
            state.captureGeneration &+= 1
            state.pendingCaptureSamples.removeAll(keepingCapacity: false)
            state.pendingRawPostVpioCaptureSamples.removeAll(keepingCapacity: false)
            return state.captureGeneration
        }
        playback.resetSimultaneousDuckingOnQueue()
        capture.scheduleDspResetAfterStop(nextGeneration: nextGen)
    }

    private func stopAllOnQueue() {
        _ = stopBenchmarkRecording()
        telemetry.resetMeterForNewSession()
        telemetry.resetAmbientAnalyzer()
        cancelVpioRecoveryOnQueue()
        cancelCaptureLivenessWatchdogOnQueue()
        captureRebuildRetryWorkItem?.cancel()
        captureRebuildRetryWorkItem = nil
        vpioRecoveryAttemptedForCurrentRoute = false
        capture.clearTapBufferPool()
        captureRetryWorkItem?.cancel()
        captureRetryWorkItem = nil
        captureRouteNotReadyRetryAttempt = 0
        let nextGen = stateStore.withLockUnchecked { state -> UInt64 in
            state.isCapturing = false
            state.isMicModeProbeActive = false
            state.captureStallRecoveryAttempts = 0
            state.lastCaptureStallRecoveryConvertedFrameAtMs = 0
            state.consecutiveAllZeroCaptureMs = 0
            state.allZeroHardwareUnmuteAttempted = false
            state.allZeroRecoveryAttempts = 0
            state.playbackEndedAtMs = 0
            state.speakerPlaybackStartedAtMs = 0
            state.externalPlaybackEndedAtMs = 0
            state.forcedHoldUntilMs = 0
            state.postPlaybackGateUntilMs = 0
            self.speechGate.reset()
            self.echoShield.reset()
            _ = self.clearModelRespondingLocked(&state)
            state.captureGeneration &+= 1
            state.pendingCaptureSamples.removeAll(keepingCapacity: false)
            state.pendingRawPostVpioCaptureSamples.removeAll(keepingCapacity: false)
            return state.captureGeneration
        }
        capture.scheduleDspResetAfterStop(nextGeneration: nextGen)
        teardownEngineGraphOnQueue(preserveTurnAudio: false)
    }

    // MARK: - Capture Frame Gating / Echo Shield Coordinator (dspQueue)

    /// Converts any multichannel voice-processing input down to the single processed-voice
    /// channel. Without an explicit channel map, VPIO's discrete multichannel layout can
    /// convert to silence without reporting an error.
    static func makeAudioConverter(from inputFormat: AVAudioFormat, to outputFormat: AVAudioFormat) -> AVAudioConverter? {
        AudioCapturePipeline.makeAudioConverter(from: inputFormat, to: outputFormat)
    }

    /// Combines config AEC intent with actual runtime VPIO state so half-duplex echo protection
    /// engages automatically if VPIO failed to activate on the current route.
    static func effectiveAecConfirmedOn(configIntent: Bool, runtimeVoiceProcessingActive: Bool) -> Bool {
        configIntent && runtimeVoiceProcessingActive
    }

    /// True when playback cannot acoustically leak into the microphone on this route:
    /// isolated earbuds/headphones, Shared AirPods stereo pan-split, or DualRoute with no
    /// speaker-lane playback. No active earbud buffer precondition: `modelResponding` can flip
    /// true from simultaneous `outputTranscript` streaming before the first PCM buffer arrives.
    internal static func isEarbudOnlyPlaybackMode(
        config: AudioCaptureConfig,
        activeSpeakerAudibleBuffers: Int,
        activeEarbudBuffers: Int
    ) -> Bool {
        AudioPlaybackPipeline.isEarbudOnlyPlaybackMode(
            config: config,
            activeSpeakerAudibleBuffers: activeSpeakerAudibleBuffers,
            activeEarbudBuffers: activeEarbudBuffers
        )
    }

    /// Raw silence cache owned by `dspQueue` (mirrors AudioCapturePipeline's Base64 cache
    /// without allocating Base64 strings on the live capture path).
    private func cachedSilencePCM16OnDspQueue(sampleCount: Int) -> Data {
        if let cached = cachedSilencePCM16Data[sampleCount] {
            return cached
        }
        let generated = PCMCodec.silencePCM16Data(frameCount: sampleCount)
        if cachedSilencePCM16Data.count > Self.silencePCM16CacheCapacity {
            cachedSilencePCM16Data.removeAll(keepingCapacity: true)
        }
        cachedSilencePCM16Data[sampleCount] = generated
        return generated
    }

    private var resolvedStalePendingChunksMaxAgeMs: Double {
        if let override = stalePendingChunksMaxAgeMsForTesting,
           override.isFinite {
            return max(0.0, override)
        }
        return Self.defaultStalePendingChunksMaxAgeMs
    }

    private func pruneStalePendingChunksLocked(_ lane: inout PlaybackLaneState, nowMs: Double) {
        guard !lane.pendingChunks.isEmpty else {
            lane.pendingChunksSinceMs = 0
            return
        }
        if lane.pendingChunksSinceMs <= 0 {
            lane.pendingChunksSinceMs = nowMs.isFinite ? max(nowMs, 0.001) : Self.monotonicNowMs()
            return
        }
        if lane.activeBuffers > 0 {
            // Pending sibling chunks held behind live active audio are schedulable later;
            // only chunks stranded with no active buffers are considered unschedulable.
            lane.pendingChunksSinceMs = nowMs.isFinite ? max(nowMs, 0.001) : Self.monotonicNowMs()
            return
        }
        let maxAgeMs = resolvedStalePendingChunksMaxAgeMs
        guard nowMs - lane.pendingChunksSinceMs >= maxAgeMs else { return }
        lane.resetForFlush()
    }

    private func hasFreshPendingChunks(_ lane: PlaybackLaneState, nowMs: Double) -> Bool {
        Self.isPendingChunkActivityFresh(
            pendingChunkCount: lane.pendingChunks.count,
            pendingChunksSinceMs: lane.pendingChunksSinceMs,
            nowMs: nowMs,
            maxAgeMs: resolvedStalePendingChunksMaxAgeMs
        )
    }

    private func currentPlaybackTurnIdString() -> String {
        stateStore.withLockUnchecked { state -> String in
            let activeIds = state.speakerLane.activeChunkTurnIds
                + state.bothLane.activeChunkTurnIds
                + state.earbudLane.activeChunkTurnIds
            if let turnId = activeIds.first(where: { $0 >= 0 }) {
                return String(turnId)
            }
            let pendingIds = state.speakerLane.pendingChunkTurnIds
                + state.bothLane.pendingChunkTurnIds
                + state.earbudLane.pendingChunkTurnIds
            if let turnId = pendingIds.first(where: { $0 >= 0 }) {
                return String(turnId)
            }
            return "live"
        }
    }

    private func recordBenchmarkBargeInEvent(
        tier: TabletopBargeInTier,
        speechOnsetMs: Double?,
        appliedAtMs: Double
    ) {
        guard benchmarkRecorder.isRecording else { return }
        let relativeApplied = benchmarkRecorder.relativeTimestampMs(
            fromMonotonicMs: appliedAtMs
        )
        let relativeOnset: Double
        if let speechOnsetMs, speechOnsetMs.isFinite {
            relativeOnset = benchmarkRecorder.relativeTimestampMs(
                fromMonotonicMs: speechOnsetMs
            )
        } else {
            relativeOnset = relativeApplied
        }
        let latency = max(0, relativeApplied - relativeOnset)
        benchmarkRecorder.recordBargeInDuck(
            StageEBargeInDuckEvent(
                turnId: currentPlaybackTurnIdString(),
                speechOnsetMs: relativeOnset,
                duckAppliedMs: relativeApplied,
                latencyMs: latency.isFinite ? latency : 0,
                tier: tier
            )
        )
    }

    private func recordBenchmarkEchoShieldTransitionIfNeeded(
        shielded: Bool,
        reason: EchoShieldReason,
        nowMs: Double
    ) {
        guard benchmarkRecorder.isRecording else { return }
        let changed = benchmarkControlLock.withLockUnchecked { state -> Bool in
            guard state.lastShielded != shielded else { return false }
            state.lastShielded = shielded
            return true
        }
        guard changed else { return }
        benchmarkRecorder.recordEchoShieldEvent(
            StageEEchoShieldEvent(
                tsMs: benchmarkRecorder.relativeTimestampMs(fromMonotonicMs: nowMs),
                turnId: currentPlaybackTurnIdString(),
                halfDuplexFallbackEngaged: shielded,
                reason: shielded ? reason.rawValue : "open"
            )
        )
    }

    private func recordBenchmarkAudioFrameIfRecording(
        rawPostVpioPCM16: Data?,
        processedPCM16: Data,
        frameRms: Double,
        medRms: Double,
        sileroProb: Double?,
        levelerGainDb: Double?,
        isPlaybackActive: Bool,
        isVpioConverged: Bool,
        isImpulseClamped: Bool,
        nowMs: Double
    ) {
        guard benchmarkRecorder.isRecording else { return }
        benchmarkFrameSequence += 1
        let finiteSileroProb = sileroProb.flatMap { $0.isFinite ? $0 : nil }
        let finiteLevelerGainDb = levelerGainDb.flatMap { $0.isFinite ? $0 : nil }
        benchmarkRecorder.recordAudioFrame(
            postVpioRawPCM16: rawPostVpioPCM16 ?? processedPCM16,
            processedPCM16: processedPCM16,
            event: StageEAudioFrameEvent(
                seq: benchmarkFrameSequence,
                tsMs: benchmarkRecorder.relativeTimestampMs(fromMonotonicMs: nowMs),
                rms: frameRms.isFinite ? frameRms : 0,
                medRms: medRms.isFinite ? medRms : 0,
                sileroProb: finiteSileroProb,
                levelerGainDb: finiteLevelerGainDb,
                isPlaybackActive: isPlaybackActive,
                isVpioConverged: isVpioConverged,
                isImpulseClamped: isImpulseClamped
            )
        )
    }

    func processQueuedCaptureFramesOnDspQueue(generation: UInt64) {
        while true {
            let extracted: CaptureFrameExtraction? = stateStore.withLockUnchecked { state -> CaptureFrameExtraction? in
                guard !state.isMuted, state.isCapturing, state.captureGeneration == generation else { return nil }
                let frameSize = max(160, (state.captureSampleRate * 20) / 1000)
                guard state.pendingCaptureSamples.popFirst(frameSize, into: &self.captureFrameScratch) else {
                    return nil
                }
                if state.pendingRawPostVpioCaptureSamples.count >= frameSize {
                    _ = state.pendingRawPostVpioCaptureSamples.popFirst(
                        frameSize,
                        into: &self.captureRawFrameScratch
                    )
                } else if state.config.benchmarkRecordingEnabled {
                    self.captureRawFrameScratch.removeAll(keepingCapacity: true)
                    self.captureRawFrameScratch.append(contentsOf: self.captureFrameScratch)
                } else {
                    self.captureRawFrameScratch.removeAll(keepingCapacity: true)
                }
                let playbackNowMs = self.currentMonotonicNowMs()
                self.pruneStalePendingChunksLocked(&state.speakerLane, nowMs: playbackNowMs)
                self.pruneStalePendingChunksLocked(&state.bothLane, nowMs: playbackNowMs)
                self.pruneStalePendingChunksLocked(&state.earbudLane, nowMs: playbackNowMs)
                // Real audible playback buffers / fresh pending chunks only. Do NOT treat `turnActive`
                // drain grace as audible here: echo shield and speech gate must release as soon
                // as playback physically drains (not be held up to 2.5 s by modelResponding grace).
                // Stale unschedulable pending chunks are ignored/pruned so they cannot pin
                // playbackActiveNow true forever.
                let speakerHasPendingChunks = self.hasFreshPendingChunks(state.speakerLane, nowMs: playbackNowMs)
                    || self.hasFreshPendingChunks(state.bothLane, nowMs: playbackNowMs)
                let speakerAudibleBuffers = max(
                    state.speakerLane.activeBuffers + state.bothLane.activeBuffers,
                    speakerHasPendingChunks ? 1 : 0
                )
                let earbudHasPendingChunks = self.hasFreshPendingChunks(state.earbudLane, nowMs: playbackNowMs)
                let earbudAudibleBuffers = max(
                    state.earbudLane.activeBuffers,
                    earbudHasPendingChunks ? 1 : 0
                )
                let resolvedSpeakerBuffers: Int
                let resolvedEarbudBuffers: Int
                if state.config.stereoEarbudSplitActive || state.config.headsetOutputIsolated {
                    // Shared AirPods pan-split lanes and isolated headset/earbud routes never
                    // feed the built-in speaker; treat their output as earbud-only buffers.
                    resolvedSpeakerBuffers = 0
                    resolvedEarbudBuffers = max(speakerAudibleBuffers, earbudAudibleBuffers)
                } else {
                    resolvedSpeakerBuffers = speakerAudibleBuffers
                    resolvedEarbudBuffers = earbudAudibleBuffers
                }
                let earbudOnlyMode = Self.isEarbudOnlyPlaybackMode(
                    config: state.config,
                    activeSpeakerAudibleBuffers: resolvedSpeakerBuffers,
                    activeEarbudBuffers: resolvedEarbudBuffers
                )
                let outputIsolated = earbudOnlyMode || state.config.headsetOutputIsolated
                let playbackAudibleNow = !outputIsolated
                    && (resolvedSpeakerBuffers > 0 || state.isExternalPlaying)
                if playbackAudibleNow {
                    if !(state.speakerPlaybackStartedAtMs > 0) {
                        state.speakerPlaybackStartedAtMs = playbackNowMs
                    }
                } else {
                    state.speakerPlaybackStartedAtMs = 0
                }
                return CaptureFrameExtraction(
                    frameCount: frameSize,
                    sampleRate: state.captureSampleRate,
                    config: state.config,
                    isVoiceProcessingActive: state.isVoiceProcessingActive,
                    isVpioConvergedOnCurrentRoute: state.isVpioConvergedOnCurrentRoute,
                    vpioColdStartConvergesAtMs: state.vpioColdStartConvergesAtMs,
                    speakerPlaybackStartedAtMs: state.speakerPlaybackStartedAtMs,
                    modelResponding: state.modelResponding,
                    modelRespondingAtMs: state.modelRespondingAtMs,
                    speakerAudibleBuffers: resolvedSpeakerBuffers,
                    earbudAudibleBuffers: resolvedEarbudBuffers,
                    isExternalPlaying: state.isExternalPlaying,
                    playbackEndedAtMs: state.playbackEndedAtMs,
                    externalPlaybackEndedAtMs: state.externalPlaybackEndedAtMs,
                    forcedHoldUntilMs: state.forcedHoldUntilMs,
                    postPlaybackGateUntilMs: state.postPlaybackGateUntilMs
                )
            }

            guard let extracted else {
                break
            }
            let frameCount = extracted.frameCount
            let sampleRate = extracted.sampleRate
            let config = extracted.config
            let runtimeAecConfirmedOn = Self.effectiveAecConfirmedOn(
                configIntent: config.aecConfirmedOn,
                runtimeVoiceProcessingActive: extracted.isVoiceProcessingActive
            )
            let modelResponding = extracted.modelResponding
            let modelRespondingAtMs = extracted.modelRespondingAtMs
            let activeSpeakerAudibleBuffers = extracted.speakerAudibleBuffers
            let activeEarbudBuffers = extracted.earbudAudibleBuffers
            let isExternalPlaying = extracted.isExternalPlaying
            let playbackEndedAtMs = extracted.playbackEndedAtMs
            let externalPlaybackEndedAtMs = extracted.externalPlaybackEndedAtMs
            let forcedHoldUntilMs = extracted.forcedHoldUntilMs
            let postPlaybackGateUntilMs = extracted.postPlaybackGateUntilMs
            let isVpioConvergedOnRoute = extracted.isVpioConvergedOnCurrentRoute
            let vpioColdStartConvergesAtMs = extracted.vpioColdStartConvergesAtMs

            capture.ensureDspChainStateForGenerationOnDspQueue(generation)
            if dspTelemetryGeneration != generation {
                dspTelemetryGeneration = generation
                frameTelemetrySequence = 0
                benchmarkFrameSequence = 0
            }
            let isBenchmarkRecordingNow = benchmarkRecorder.isRecording
            if isBenchmarkRecordingNow != benchmarkRecordingActiveOnDspQueue {
                benchmarkRecordingActiveOnDspQueue = isBenchmarkRecordingNow
                if isBenchmarkRecordingNow {
                    benchmarkFrameSequence = 0
                    // Reset both FIFOs together so postVpioRaw.wav and processed.wav start on
                    // the exact same sample boundary with zero offset.
                    stateStore.withLockUnchecked { state in
                        guard state.isCapturing, state.captureGeneration == generation else { return }
                        state.pendingCaptureSamples.removeAll(keepingCapacity: true)
                        state.pendingRawPostVpioCaptureSamples.removeAll(keepingCapacity: true)
                    }
                }
            }

            // 1. Snapshot raw post-VPIO Float32 -> PCM16 only while benchmark recording.
            let rawPostVpioPCM16: Data? = isBenchmarkRecordingNow
                ? PCMCodec.encodeFloat32ToInt16DataWithMetrics(captureRawFrameScratch).pcm16
                : nil

            // 2. Sub-frame impulse clamp on the Float32 frame before PCM16 encoding. The clamp
            // is fixed for 16 kHz 20 ms frames (1 ms sub-frames, 16-sample lookahead); bypass it
            // on narrowband 8 kHz capture so audio is never delayed/processed at 2x speed.
            let useImpulseClamp = config.impulseClampEnabled && sampleRate == 16_000
            var medRms: Double
            var isImpulseClamped = false
            if useImpulseClamp {
                let clampResult = capture.subFrameImpulseClamp.processInPlace(&captureFrameScratch)
                medRms = clampResult.medRms
                isImpulseClamped = clampResult.isImpulseClamped
            } else {
                medRms = 0
            }
            let encoded = PCMCodec.encodeFloat32ToInt16DataWithMetrics(captureFrameScratch)
            let frameRms = Double(encoded.rms)
            if !useImpulseClamp {
                medRms = frameRms
            }

            // 3. Advance Silero VAD framer on the post-clamp Float32 frame. Silero framing is
            // fixed at 16 kHz, so disable it on 8 kHz narrowband capture.
            let vadOutcome: (sileroProb: Double?, vadChunkAdvanced: Bool)
            if sampleRate == 16_000 {
                vadOutcome = capture.advanceSileroVadOnDspQueue(
                    samples: captureFrameScratch,
                    generation: generation,
                    config: config,
                    sampleRate: sampleRate
                )
            } else {
                vadOutcome = (nil, false)
            }
            let sileroProb = vadOutcome.sileroProb
            let vadChunkAdvanced = vadOutcome.vadChunkAdvanced
            telemetry.setAmbientLowDutyMode(sileroProb != nil)

            let currentFloor = telemetry.noiseFloor
            let nowMs = currentMonotonicNowMs()
            let runtimeVpioConverged = isVpioConvergedOnRoute
                && nowMs >= vpioColdStartConvergesAtMs
            let isVpioConverged = runtimeVpioConverged
            if benchmarkRecorder.isRecording {
                benchmarkRecorder.sampleSystemMetricsIfDue(
                    tsMs: benchmarkRecorder.relativeTimestampMs(fromMonotonicMs: nowMs)
                )
            }
            let postPlaybackHoldRemainingMs = !config.fullDuplex
                ? max(0, postPlaybackGateUntilMs - nowMs)
                : 0
            let effectiveForcedHoldUntilMs = max(
                forcedHoldUntilMs,
                postPlaybackHoldRemainingMs > 0 ? nowMs + postPlaybackHoldRemainingMs : 0
            )
            let silence = cachedSilencePCM16OnDspQueue(sampleCount: frameCount)
            let levelNorm = LiveAudioLevel.normalizedLevel(rms: frameRms)
            let frameDurationMs = sampleRate > 0
                ? (Double(frameCount) / Double(sampleRate)) * 1000.0
                : 20.0
            // Compute earbud-only isolation BEFORE flow-control flags: isolated earbuds/headphones
            // (Shared AirPods, Headset/AirPods, DualRoute earbuds) can never acoustically leak
            // speaker audio into the mic, so playback must not clamp the gate or engage the shield.
            let earbudOnlyMode = Self.isEarbudOnlyPlaybackMode(
                config: config,
                activeSpeakerAudibleBuffers: activeSpeakerAudibleBuffers,
                activeEarbudBuffers: activeEarbudBuffers
            )
            let outputIsolated = earbudOnlyMode || config.headsetOutputIsolated
            let effectiveSpeakerBuffers = outputIsolated ? 0 : activeSpeakerAudibleBuffers
            let speakerAudioPlaying = effectiveSpeakerBuffers > 0
            let playbackActiveNow = outputIsolated ? false : (speakerAudioPlaying || isExternalPlaying)
            let playbackElapsedMs: Double = extracted.speakerPlaybackStartedAtMs > 0
                ? max(0, nowMs - extracted.speakerPlaybackStartedAtMs)
                : 0

            if config.turnMode == "manual" {
                processManualCaptureFrameOnDspQueue(
                    frameCount: frameCount,
                    sampleRate: sampleRate,
                    config: config,
                    frameRms: frameRms,
                    medRms: medRms,
                    levelNormalized: levelNorm,
                    encoded: encoded,
                    sileroProb: sileroProb,
                    isVpioConverged: isVpioConverged,
                    isImpulseClamped: isImpulseClamped,
                    rawPostVpioPCM16: rawPostVpioPCM16,
                    playbackActiveNow: playbackActiveNow,
                    nowMs: nowMs,
                    generation: generation
                )
                continue
            }

            // Evaluate Echo Shield BEFORE adapting noiseFloor so speaker playback cannot poison noiseFloor upward.
            // Isolated earbud routes (Shared AirPods, Headset / AirPods, DualRoute earbuds-only) never leak
            // into the built-in mic even when simultaneous `outputTranscript` flips modelResponding first.
            guard let shieldDecision = evaluateEchoShieldForCurrentGeneration(
                EchoShieldInput(
                    nowMs: nowMs,
                    turnMode: config.turnMode,
                    voiceOutputMuted: config.voiceOutputMuted || outputIsolated,
                    modelResponding: outputIsolated ? false : modelResponding,
                    modelRespondingAtMs: modelRespondingAtMs,
                    activeLiveSourcesCount: effectiveSpeakerBuffers,
                    isExternalPlaybackActive: outputIsolated ? false : isExternalPlaying,
                    playbackEndedAtMs: playbackEndedAtMs,
                    forcedHoldUntilMs: effectiveForcedHoldUntilMs,
                    frameRms: frameRms,
                    noiseFloor: currentFloor,
                    frameDurationMs: frameDurationMs,
                    fullDuplex: config.fullDuplex,
                    externalPlaybackEndedAtMs: externalPlaybackEndedAtMs,
                    outputIsolated: outputIsolated,
                    aecConfirmedOn: runtimeAecConfirmedOn
                ),
                generation: generation
            ) else {
                return
            }
            recordBenchmarkEchoShieldTransitionIfNeeded(
                shielded: shieldDecision.shielded,
                reason: shieldDecision.reason,
                nowMs: nowMs
            )

            let ambientSnap = telemetry.currentAmbientSnapshot(
                nowMs: nowMs,
                enabled: config.ambientSoundAnalysisEnabled
            )
            let isLikelySpeech = speechGate.isGateOpen
                || (config.neuralVadEnabled && ambientSnap.isProcessorSpeech)
            let freezeNoiseFloor = shieldDecision.shielded || playbackActiveNow
            let (updatedFloor, clippingRatio) = telemetry.updateMeter(
                frameRms: medRms,
                sampleCount: frameCount,
                clippedSamples: encoded.clippedSamples,
                freezeNoiseFloor: freezeNoiseFloor,
                isSpeech: isLikelySpeech,
                freezeUpwardAdaptation: isLikelySpeech
            )

            telemetry.updateAmbientNoiseFloor(updatedFloor)

            if shieldDecision.shielded {
                processShieldedCaptureFrameOnDspQueue(
                    frameCount: frameCount,
                    sampleRate: sampleRate,
                    noiseFloor: updatedFloor,
                    config: config,
                    frameRms: frameRms,
                    medRms: medRms,
                    encoded: encoded,
                    clippingRatio: clippingRatio,
                    ambientSnap: ambientSnap,
                    shieldReason: shieldDecision.reason,
                    silence: silence,
                    sileroProb: sileroProb,
                    isVpioConverged: isVpioConverged,
                    isImpulseClamped: isImpulseClamped,
                    rawPostVpioPCM16: rawPostVpioPCM16,
                    playbackActiveNow: playbackActiveNow,
                    nowMs: nowMs,
                    generation: generation
                )
                continue
            }

            // Align upstream idle-silence suppression with the frames actually emitted: derive
            // pre-roll sentAsSilence tagging from the pre-gate pause state, then reconcile with
            // the post-gate state so zero phantom pendingSilenceSkipSamples debt is ever created.
            let modelOrPlaybackActive = modelResponding || playbackActiveNow
            let previousGateOpen = speechGate.isGateOpen
            let upstreamSilenceSuppressed = capture.beginIdleSilencePauseForFrameOnDspQueue(
                previousGateOpen: previousGateOpen,
                modelOrPlaybackActive: modelOrPlaybackActive,
                config: config,
                frameDurationMs: frameDurationMs
            )
            guard let gateResult = evaluateSpeechGateForCurrentGeneration(
                SpeechGateRawFrameInput(
                    pcm16: encoded.pcm16,
                    silencePCM16: silence,
                    samplesLength: frameCount,
                    frameRms: frameRms,
                    noiseFloor: updatedFloor,
                    isProcessorSpeech: config.neuralVadEnabled ? ambientSnap.isProcessorSpeech : false,
                    isRejectedNoise: config.neuralVadEnabled ? ambientSnap.isRejectedNoise : false,
                    playbackActive: playbackActiveNow,
                    simultaneousMode: config.simultaneousSpeech,
                    nowMs: nowMs,
                    frameDurationMs: frameDurationMs,
                    sampleRate: Double(sampleRate),
                    whisperSafe: config.whisperSafe,
                    aecConfirmedOn: runtimeAecConfirmedOn,
                    coalescePreRoll: !config.kpa2Enabled,
                    applyBoundaryFade: true,
                    config: config.speechGateConfig,
                    upstreamSilenceSuppressed: upstreamSilenceSuppressed,
                    fullDuplexAec: config.fullDuplex && runtimeAecConfirmedOn,
                    vadSpeechProbability: sileroProb,
                    vadChunkAdvanced: vadChunkAdvanced
                ),
                generation: generation
            ) else {
                return
            }
            let shouldDuckSimultaneous = config.simultaneousSpeech
                && speakerAudioPlaying
                && (gateResult.isActiveSpeech || gateResult.gateOpen)
                && !outputIsolated

            let isIdlePaused = capture.finishIdleSilencePauseForFrameOnDspQueue(
                previousGateOpen: previousGateOpen,
                gateOpen: gateResult.gateOpen,
                modelOrPlaybackActive: modelOrPlaybackActive,
                config: config,
                frameDurationMs: frameDurationMs,
                streamState: gateResult.streamState
            )
            var framesToSendPCM16 = gateResult.framesPCM16
            if isIdlePaused {
                framesToSendPCM16 = []
            }

            // 6. Post-gate VAD-gated turn-aware upward leveler with 400 ms pre-roll observation.
            let effectiveSileroProb = sileroProb ?? (gateResult.isActiveSpeech ? 0.8 : 0.05)
            let levelerObservation = LevelerFrameObservation(
                rms: medRms,
                sileroSpeechProb: effectiveSileroProb,
                noiseFloor: updatedFloor,
                isImpulseClamped: isImpulseClamped
            )
            var appliedGainDbs = [Double](repeating: 0.0, count: framesToSendPCM16.count)
            var postLevelerFrames: [Data]? = nil
            if gateResult.isNewTurnOnset {
                if config.upwardLevelerEnabled {
                    _ = capture.upwardLeveler.initializeTurnFromPreRoll(
                        capture.levelerObservationHistory,
                        isPlaybackActive: playbackActiveNow
                    )
                }
                // Pre-roll observations were consumed by this turn; never let them leak
                // into a later soft turn's initial-gain estimate.
                capture.levelerObservationHistory.removeAll(keepingCapacity: true)
            }
            if !gateResult.gateOpen, previousGateOpen {
                capture.levelerObservationHistory.removeAll(keepingCapacity: true)
            }
            if config.upwardLevelerEnabled {
                _ = capture.upwardLeveler.stepGain(
                    rms: medRms,
                    sileroSpeechProb: effectiveSileroProb,
                    noiseFloor: updatedFloor,
                    frameDurationMs: frameDurationMs,
                    isPlaybackActive: playbackActiveNow,
                    isImpulseClamped: isImpulseClamped
                )
                var processedFrames: [Data] = []
                processedFrames.reserveCapacity(framesToSendPCM16.count)
                for (index, frame) in framesToSendPCM16.enumerated() {
                    let applied = capture.upwardLeveler.applyToPCM16LE(frame)
                    processedFrames.append(applied.pcm16LE)
                    if index < appliedGainDbs.count {
                        appliedGainDbs[index] = applied.appliedGainDb
                    }
                }
                postLevelerFrames = processedFrames
                framesToSendPCM16 = processedFrames
            }
            let safeHistoryFrameDurationMs = (frameDurationMs.isFinite && frameDurationMs > 0)
                ? frameDurationMs
                : 20.0
            let observationHistoryCapacity = max(1, Int(ceil(400.0 / safeHistoryFrameDurationMs)))
            if !previousGateOpen, !gateResult.isNewTurnOnset, !gateResult.gateOpen {
                capture.levelerObservationHistory.append(levelerObservation)
                if capture.levelerObservationHistory.count > observationHistoryCapacity {
                    capture.levelerObservationHistory.removeFirst(
                        capture.levelerObservationHistory.count - observationHistoryCapacity
                    )
                }
            }

            // 7. Aligned per-frame telemetry sidecar.
            let fallbackTelemetrySileroProb = gateResult.isActiveSpeech ? 0.85 : 0.05
            var frameTelemetry: [CaptureFrameTelemetry] = []
            frameTelemetry.reserveCapacity(framesToSendPCM16.count)
            for index in framesToSendPCM16.indices {
                frameTelemetrySequence &+= 1
                let probability = (
                    index < gateResult.frameProbabilities.count
                        ? gateResult.frameProbabilities[index]
                        : nil
                ) ?? sileroProb ?? fallbackTelemetrySileroProb
                let gainDb = index < appliedGainDbs.count ? appliedGainDbs[index] : 0.0
                frameTelemetry.append(
                    CaptureFrameTelemetry(
                        sequence: frameTelemetrySequence,
                        timestampMs: nowMs,
                        frameRms: frameRms,
                        medRms: medRms,
                        sileroSpeechProb: probability,
                        levelerGainDb: gainDb,
                        isPlaybackActive: playbackActiveNow,
                        isVpioConverged: isVpioConverged,
                        isImpulseClamped: isImpulseClamped
                    )
                )
            }

            telemetry.recordCaptureFrame(
                sent: !framesToSendPCM16.isEmpty,
                gateClosed: !gateResult.gateOpen,
                shielded: false,
                rejectedNoise: config.neuralVadEnabled ? ambientSnap.isRejectedNoise : false,
                idlePaused: isIdlePaused
            )

            let updateUI = telemetry.shouldEmitUIUpdate(
                nowMs: nowMs,
                gateOpen: gateResult.gateOpen,
                shielded: false,
                shieldReason: .open,
                isAmbientNoisy: ambientSnap.isAmbientNoisy
            )

            emitCaptureFrame(
                makeCaptureFrameEvent(
                    sampleRate: sampleRate,
                    frameRms: frameRms,
                    noiseFloor: updatedFloor,
                    encoded: encoded,
                    clippingRatio: clippingRatio,
                    ambientSnap: ambientSnap,
                    gateOpen: gateResult.gateOpen,
                    shielded: false,
                    shieldReason: .open,
                    levelNormalized: LiveAudioLevel.gateLevel(rms: frameRms, gateOpen: gateResult.gateOpen),
                    shouldUpdateUI: updateUI,
                    framesPCM16: framesToSendPCM16,
                    isActiveSpeech: gateResult.isActiveSpeech,
                    frameTelemetry: frameTelemetry,
                    sileroSpeechProb: sileroProb
                ),
                generation: generation
            )
            if !frameTelemetry.isEmpty {
                emitCaptureFrameTelemetry(frameTelemetry, generation: generation)
            }

            // 10. Stage E benchmark per-frame audio + event logging (continuous processed stream).
            if benchmarkRecorder.isRecording {
                let processedBenchmarkPCM16: Data
                let benchmarkGainDb: Double
                if config.upwardLevelerEnabled,
                   let postLevelerFrames,
                   let lastIndex = postLevelerFrames.indices.last {
                    // Record the actual post-leveler frame(s) produced above; re-running a
                    // copied leveler after its ramp already advanced would double-apply gain.
                    processedBenchmarkPCM16 = postLevelerFrames[lastIndex]
                    benchmarkGainDb = lastIndex < appliedGainDbs.count
                        ? appliedGainDbs[lastIndex]
                        : 0.0
                } else {
                    processedBenchmarkPCM16 = encoded.pcm16
                    benchmarkGainDb = 0.0
                }
                recordBenchmarkAudioFrameIfRecording(
                    rawPostVpioPCM16: rawPostVpioPCM16,
                    processedPCM16: processedBenchmarkPCM16,
                    frameRms: frameRms,
                    medRms: medRms,
                    sileroProb: sileroProb,
                    levelerGainDb: benchmarkGainDb,
                    isPlaybackActive: playbackActiveNow,
                    isVpioConverged: isVpioConverged,
                    isImpulseClamped: isImpulseClamped,
                    nowMs: nowMs
                )
            }

            // 8. Two-tier barge-in evaluation (Tier A reversible duck, Tier B confirmed stop).
            if config.twoTierBargeInEnabled, sileroProb != nil, !outputIsolated {
                let bargeUpdate = capture.twoTierBargeIn.evaluate(
                    sileroSpeechProb: sileroProb,
                    vadChunkAdvanced: vadChunkAdvanced,
                    frameDurationMs: frameDurationMs,
                    nowMs: nowMs,
                    isSpeakerPlaybackActive: playbackActiveNow,
                    isVpioConverged: isVpioConverged,
                    playbackElapsedMs: playbackElapsedMs,
                    simultaneousMode: config.simultaneousSpeech,
                    turnMode: config.turnMode
                )
                playback.stepSpeakerDuckingOnDspQueue(
                    config: config,
                    simultaneousShouldDuck: shouldDuckSimultaneous,
                    tierATargetGain: bargeUpdate.targetDuckGain,
                    tierARampMs: bargeUpdate.rampMs
                )
                if bargeUpdate.tierADuckJustEngaged {
                    recordBenchmarkBargeInEvent(
                        tier: .A,
                        speechOnsetMs: bargeUpdate.speechOnsetMs,
                        appliedAtMs: nowMs
                    )
                }
                if bargeUpdate.shouldStopPlayback {
                    flushLivePlayback()
                    emitBargeInStopRequested()
                    recordBenchmarkBargeInEvent(
                        tier: .B,
                        speechOnsetMs: bargeUpdate.speechOnsetMs,
                        appliedAtMs: nowMs
                    )
                }
            } else {
                capture.twoTierBargeIn.reset()
                playback.stepSpeakerDuckingOnDspQueue(
                    config: config,
                    simultaneousShouldDuck: shouldDuckSimultaneous,
                    tierATargetGain: 1.0,
                    tierARampMs: 0
                )
            }
        }
    }

    private func processManualCaptureFrameOnDspQueue(
        frameCount: Int,
        sampleRate: Int,
        config: AudioCaptureConfig,
        frameRms: Double,
        medRms: Double,
        levelNormalized: Double,
        encoded: PCM16RawEncodeMetrics,
        sileroProb: Double?,
        isVpioConverged: Bool,
        isImpulseClamped: Bool,
        rawPostVpioPCM16: Data?,
        playbackActiveNow: Bool,
        nowMs: Double,
        generation: UInt64
    ) {
        playback.stepSpeakerDuckingOnDspQueue(
            config: config,
            simultaneousShouldDuck: false,
            tierATargetGain: 1.0,
            tierARampMs: 0
        )
        recordBenchmarkEchoShieldTransitionIfNeeded(
            shielded: false,
            reason: .open,
            nowMs: nowMs
        )
        let (updatedFloor, clippingRatio) = telemetry.updateMeter(
            frameRms: medRms,
            sampleCount: frameCount,
            clippedSamples: encoded.clippedSamples,
            freezeNoiseFloor: playbackActiveNow,
            isSpeech: true
        )
        stateStore.withLockUnchecked { state in
            let maxBytes = sampleRate * 2 * Self.manualCaptureBufferSeconds
            if state.manualCapturePCM.count + encoded.pcm16.count <= maxBytes {
                state.manualCapturePCM.append(encoded.pcm16)
            }
        }

        telemetry.updateAmbientNoiseFloor(updatedFloor)
        let ambientSnap = telemetry.currentAmbientSnapshot(
            nowMs: nowMs,
            enabled: config.ambientSoundAnalysisEnabled
        )
        let updateUI = telemetry.shouldEmitUIUpdate(
            nowMs: nowMs,
            gateOpen: true,
            shielded: false,
            shieldReason: .open,
            isAmbientNoisy: ambientSnap.isAmbientNoisy
        )

        telemetry.recordCaptureFrame(
            sent: true,
            gateClosed: false,
            shielded: false,
            rejectedNoise: config.neuralVadEnabled ? ambientSnap.isRejectedNoise : false,
            idlePaused: false
        )
        frameTelemetrySequence &+= 1
        let frameTelemetry = [
            CaptureFrameTelemetry(
                sequence: frameTelemetrySequence,
                timestampMs: nowMs,
                frameRms: frameRms,
                medRms: medRms,
                sileroSpeechProb: sileroProb ?? 0.85,
                levelerGainDb: 0.0,
                isPlaybackActive: playbackActiveNow,
                isVpioConverged: isVpioConverged,
                isImpulseClamped: isImpulseClamped
            )
        ]
        emitCaptureFrame(
            makeCaptureFrameEvent(
                sampleRate: sampleRate,
                frameRms: frameRms,
                noiseFloor: updatedFloor,
                encoded: encoded,
                clippingRatio: clippingRatio,
                ambientSnap: ambientSnap,
                gateOpen: true,
                shielded: false,
                shieldReason: .open,
                levelNormalized: levelNormalized,
                shouldUpdateUI: updateUI,
                framesPCM16: [encoded.pcm16],
                isActiveSpeech: true,
                frameTelemetry: frameTelemetry,
                sileroSpeechProb: sileroProb
            ),
            generation: generation
        )
        emitCaptureFrameTelemetry(frameTelemetry, generation: generation)
        recordBenchmarkAudioFrameIfRecording(
            rawPostVpioPCM16: rawPostVpioPCM16,
            processedPCM16: encoded.pcm16,
            frameRms: frameRms,
            medRms: medRms,
            sileroProb: sileroProb,
            levelerGainDb: 0.0,
            isPlaybackActive: playbackActiveNow,
            isVpioConverged: isVpioConverged,
            isImpulseClamped: isImpulseClamped,
            nowMs: nowMs
        )
    }

    private func evaluateEchoShieldForCurrentGeneration(
        _ input: EchoShieldInput,
        generation: UInt64
    ) -> EchoShieldDecision? {
        stateStore.withLockUnchecked { state in
            guard !state.isMuted, state.isCapturing, state.captureGeneration == generation else {
                return nil
            }
            return self.echoShield.evaluate(input)
        }
    }

    private func evaluateSpeechGateForCurrentGeneration(
        _ input: SpeechGateRawFrameInput,
        generation: UInt64
    ) -> SpeechGateFrameResult? {
        stateStore.withLockUnchecked { state in
            guard !state.isMuted, state.isCapturing, state.captureGeneration == generation else {
                return nil
            }
            return self.speechGate.evaluateRawFrame(input)
        }
    }

    private func consumeShieldedFrameForCurrentGeneration(
        samples: Int,
        generation: UInt64
    ) -> Bool? {
        stateStore.withLockUnchecked { state in
            guard !state.isMuted, state.isCapturing, state.captureGeneration == generation else {
                return nil
            }
            return self.speechGate.consumeShieldedFrame(samples: samples)
        }
    }

    private func processShieldedCaptureFrameOnDspQueue(
        frameCount: Int,
        sampleRate: Int,
        noiseFloor: Double,
        config: AudioCaptureConfig,
        frameRms: Double,
        medRms: Double,
        encoded: PCM16RawEncodeMetrics,
        clippingRatio: Double,
        ambientSnap: AmbientSoundSnapshot,
        shieldReason: EchoShieldReason,
        silence: Data,
        sileroProb: Double?,
        isVpioConverged: Bool,
        isImpulseClamped: Bool,
        rawPostVpioPCM16: Data?,
        playbackActiveNow: Bool,
        nowMs: Double,
        generation: UInt64
    ) {
        guard let skipShieldedSilence = consumeShieldedFrameForCurrentGeneration(
            samples: frameCount,
            generation: generation
        ) else { return }
        playback.stepSpeakerDuckingOnDspQueue(
            config: config,
            simultaneousShouldDuck: false,
            tierATargetGain: 1.0,
            tierARampMs: 0
        )
        capture.resetIdleSilencePauseOnDspQueue()
        telemetry.recordCaptureFrame(
            sent: !skipShieldedSilence,
            gateClosed: true,
            shielded: true,
            rejectedNoise: config.neuralVadEnabled ? ambientSnap.isRejectedNoise : false,
            idlePaused: false
        )
        let updateUI = telemetry.shouldEmitUIUpdate(
            nowMs: nowMs,
            gateOpen: false,
            shielded: true,
            shieldReason: shieldReason,
            isAmbientNoisy: ambientSnap.isAmbientNoisy
        )
        let emittedFrames = skipShieldedSilence ? [] : [silence]
        var frameTelemetry: [CaptureFrameTelemetry] = []
        if !emittedFrames.isEmpty {
            frameTelemetrySequence &+= 1
            frameTelemetry.append(
                CaptureFrameTelemetry(
                    sequence: frameTelemetrySequence,
                    timestampMs: nowMs,
                    frameRms: frameRms,
                    medRms: medRms,
                    sileroSpeechProb: sileroProb ?? 0.05,
                    levelerGainDb: 0.0,
                    isPlaybackActive: playbackActiveNow,
                    isVpioConverged: isVpioConverged,
                    isImpulseClamped: isImpulseClamped
                )
            )
        }
        emitCaptureFrame(
            makeCaptureFrameEvent(
                sampleRate: sampleRate,
                frameRms: frameRms,
                noiseFloor: noiseFloor,
                encoded: encoded,
                clippingRatio: clippingRatio,
                ambientSnap: ambientSnap,
                gateOpen: false,
                shielded: true,
                shieldReason: shieldReason,
                levelNormalized: 0,
                shouldUpdateUI: updateUI,
                framesPCM16: emittedFrames,
                isActiveSpeech: false,
                frameTelemetry: frameTelemetry,
                sileroSpeechProb: sileroProb
            ),
            generation: generation
        )
        if !frameTelemetry.isEmpty {
            emitCaptureFrameTelemetry(frameTelemetry, generation: generation)
        }
        let processedBenchmarkPCM16 = skipShieldedSilence
            ? Data(repeating: 0, count: encoded.pcm16.count)
            : silence
        recordBenchmarkAudioFrameIfRecording(
            rawPostVpioPCM16: rawPostVpioPCM16,
            processedPCM16: processedBenchmarkPCM16,
            frameRms: frameRms,
            medRms: medRms,
            sileroProb: sileroProb,
            levelerGainDb: 0.0,
            isPlaybackActive: playbackActiveNow,
            isVpioConverged: isVpioConverged,
            isImpulseClamped: isImpulseClamped,
            nowMs: nowMs
        )
    }

    private func makeCaptureFrameEvent(
        sampleRate: Int,
        frameRms: Double,
        noiseFloor: Double,
        encoded: PCM16RawEncodeMetrics,
        clippingRatio: Double,
        ambientSnap: AmbientSoundSnapshot,
        gateOpen: Bool,
        shielded: Bool,
        shieldReason: EchoShieldReason,
        levelNormalized: Double,
        shouldUpdateUI: Bool,
        framesPCM16: [Data],
        isActiveSpeech: Bool,
        frameTelemetry: [CaptureFrameTelemetry] = [],
        sileroSpeechProb: Double? = nil
    ) -> CaptureFrameEvent {
        CaptureFrameEvent(
            framesBase64: [],
            sampleRate: sampleRate,
            frameRms: frameRms,
            noiseFloor: noiseFloor,
            gateOpen: gateOpen,
            shielded: shielded,
            shieldReason: shieldReason,
            peak: encoded.peak,
            clippedSamples: encoded.clippedSamples,
            clippingRatio: clippingRatio,
            levelNormalized: levelNormalized,
            speechConfidence: ambientSnap.speechConfidence,
            rejectedNoiseConfidence: ambientSnap.rejectedNoiseConfidence,
            isAmbientNoisy: ambientSnap.isAmbientNoisy,
            shouldUpdateUI: shouldUpdateUI,
            framesPCM16: framesPCM16,
            isActiveSpeech: isActiveSpeech,
            frameTelemetry: frameTelemetry,
            sileroSpeechProb: sileroSpeechProb
        )
    }
}
