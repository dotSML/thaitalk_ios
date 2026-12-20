import KhuuCore
import AVFAudio
import AudioToolbox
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
    public let sampleRate: Int
    public let frameRms: Double
    public let noiseFloor: Double
    public let gateOpen: Bool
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
        shouldUpdateUI: Bool = true
    ) {
        self.framesBase64 = framesBase64
        self.sampleRate = sampleRate
        self.frameRms = frameRms
        self.noiseFloor = noiseFloor
        self.gateOpen = gateOpen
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
    public var voiceProcessingAGC: Bool = true
    public var neuralVadEnabled: Bool = true
    public var ambientSoundAnalysisEnabled: Bool = true
    public var highPassCutoffHz: Double = 65.0
    public var outputBusGain: Double = 1.1
    public var ttsOnsetRampMs: Double = 200.0
    public var playbackFirstBurstCushionMs: Double = 110.0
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
    /// Stop streaming redundant zero-PCM frames after this much closed-gate silence.
    /// `0` disables idle pausing. Local VAD/speech gate keeps running at full 50 Hz.
    public var idleSilencePauseMs: Double = 15_000
    /// True in Auto mode when the active engine is Soniox STT-backed and keeps the
    /// socket alive via JSON ping/pong rather than requiring continuous audio frames.
    public var isSonioxIdlePauseEligible: Bool = false

    public init() {}
}

private struct SendableAudioBox<T>: @unchecked Sendable {
    let value: T
}

/// Logical owner of the shared audio engine's single-slot callbacks.
public enum AudioEngineCallbackOwner: String, Sendable, Equatable {
    case conversation
    case walkie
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
    public var onPlaybackStateChanged: (@Sendable (PlaybackStateEvent) -> Void)?
    public var onEngineError: (@Sendable (String) -> Void)?
    public var onMutedSpeechDetected: (@Sendable () -> Void)?
    public var onAmbientNoisyChanged: (@Sendable (Bool) -> Void)?
    /// Lease-scoped state-change listener. Replaced by `acquireOwnership` and cleared by
    /// `releaseOwnership` atomically with the other callback slots.
    public var onStateChanged: (@Sendable () -> Void)?

    public init(
        onCaptureFrame: (@Sendable (CaptureFrameEvent) -> Void)? = nil,
        onPlaybackStateChanged: (@Sendable (PlaybackStateEvent) -> Void)? = nil,
        onEngineError: (@Sendable (String) -> Void)? = nil,
        onMutedSpeechDetected: (@Sendable () -> Void)? = nil,
        onAmbientNoisyChanged: (@Sendable (Bool) -> Void)? = nil,
        onStateChanged: (@Sendable () -> Void)? = nil
    ) {
        self.onCaptureFrame = onCaptureFrame
        self.onPlaybackStateChanged = onPlaybackStateChanged
        self.onEngineError = onEngineError
        self.onMutedSpeechDetected = onMutedSpeechDetected
        self.onAmbientNoisyChanged = onAmbientNoisyChanged
        self.onStateChanged = onStateChanged
    }
}

/// Protocol seam allowing deterministic unit testing of ViewModels without booting CoreAudio.
public protocol LiveAudioEngineProviding: AnyObject, Sendable {
    var onCaptureFrame: (@Sendable (CaptureFrameEvent) -> Void)? { get set }
    var onPlaybackStateChanged: (@Sendable (PlaybackStateEvent) -> Void)? { get set }
    var onEngineError: (@Sendable (String) -> Void)? { get set }
    var onMutedSpeechDetected: (@Sendable () -> Void)? { get set }
    var onAmbientNoisyChanged: (@Sendable (Bool) -> Void)? { get set }
    var isVoiceProcessingActive: Bool { get }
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
    func clearCapturedTurnAudio()
    func setStateChangeListener(_ listener: (@Sendable () -> Void)?)
    func flushLivePlayback()
    func playWavData(_ wavData: Data, playbackRate: Float, bus: AudioOutputBus, onComplete: (@Sendable () -> Void)?)
    func stopReplay()
    @discardableResult
    func acquireOwnership(_ owner: AudioEngineCallbackOwner, callbacks: AudioEngineCallbacks) -> AudioEngineOwnershipLease
    func releaseOwnership(_ lease: AudioEngineOwnershipLease)
    func setExternalSpeechActive(_ active: Bool)
}

public extension LiveAudioEngineProviding {
    var hasPendingLivePlayback: Bool { false }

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

    func clearCapturedTurnAudio() {}
    func setStateChangeListener(_ listener: (@Sendable () -> Void)?) {}

    func playWavData(
        _ wavData: Data,
        playbackRate: Float,
        onComplete: (@Sendable () -> Void)?
    ) {
        playWavData(wavData, playbackRate: playbackRate, bus: .defaultBus, onComplete: onComplete)
    }
}

/// Single shared `AVAudioEngine` combining VPIO hardware AEC/AGC/ducking capture,
/// DSP preprocessing, SoundAnalysis neural VAD, DualRoute bus splitting,
/// and `AVAudioUnitTimePitch` zero-disk replay.
public final class LiveAudioEngine: LiveAudioEngineProviding, @unchecked Sendable {
    private static let logger = Logger(subsystem: "ee.personal.khuu", category: "LiveAudioEngine")
    private static let maxDspInFlight = 12
    private static let uiMeterMinIntervalMs: Double = 50.0 // ~20 Hz
    private static let defaultModelRespondingTimeoutMs: Double = 2_500.0
    private static let modelRespondingRecheckMs: Double = 200.0

    private enum PlaybackLaneKind: Sendable, Equatable {
        case speaker
        case earbud
        case both
    }

    private struct PlaybackLaneState {
        var generation: UInt64 = 0
        var pendingChunks: [Data] = []
        var pendingSamples: Int = 0
        var oddByteRemainder: UInt8? = nil
        var turnActive: Bool = false
        var rampSamplesApplied: Int = 0
        var activeBuffers: Int = 0
        var drainToken: UInt64 = 0

        mutating func resetForFlush() {
            generation &+= 1
            pendingChunks.removeAll(keepingCapacity: false)
            pendingSamples = 0
            oddByteRemainder = nil
            turnActive = false
            rampSamplesApplied = 0
            activeBuffers = 0
            drainToken &+= 1
        }

        var isActive: Bool {
            activeBuffers > 0 || !pendingChunks.isEmpty || turnActive
        }
    }

    private struct BufferCompletionOutcome {
        let laneEnded: Bool
        let deferredDrain: Bool
        let drainToken: UInt64
        let anyPlaying: Bool
        let speakerStillPlaying: Bool
        let tailMs: Int
        let underruns: Int
        let expiredModelResponding: Bool
    }

    private struct EngineState {
        var config = AudioCaptureConfig()
        var isRunning = false
        var isCapturing = false
        var isMicModeProbeActive = false
        var isVoiceProcessingActive = false
        var dualRouteChannelMapApplied = false
        var isMuted = false
        var captureGeneration: UInt64 = 0
        var dspInFlight: Int = 0
        var audioMeter = LiveAudioMeterState(noiseFloor: 0.005)
        var modelResponding = false
        var modelRespondingAtMs: Double = 0
        var modelRespondingDeadlineMs: Double = 0
        var modelRespondingDeadlineGeneration: UInt64 = 0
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
        var playbackEndedAtMs: Double = 0
        var externalPlaybackEndedAtMs: Double = 0
        var forcedHoldUntilMs: Double = 0
        /// Monotonic deadline guarded by `stateLock` (same lock as playback lanes).
        var postPlaybackGateUntilMs: Double = 0
        var captureSampleRate: Int = 16_000
        var pendingCaptureSamples: [Float] = []
        var manualCapturePCM = Data()
        var capturedTurnPCM24k: [Int: Data] = [:]
        var capturedTurnOrder: [Int] = []
        var ownershipLease: AudioEngineOwnershipLease? = nil
        var ownershipCallbackGeneration: UInt64 = 0

        var onCaptureFrame: (@Sendable (CaptureFrameEvent) -> Void)? = nil
        var onPlaybackStateChanged: (@Sendable (PlaybackStateEvent) -> Void)? = nil
        var onEngineError: (@Sendable (String) -> Void)? = nil
        var onMutedSpeechDetected: (@Sendable () -> Void)? = nil
        var onAmbientNoisyChanged: (@Sendable (Bool) -> Void)? = nil
        var onStateChanged: (@Sendable () -> Void)? = nil
        var vpioEnableHookForTesting: (@Sendable () throws -> Void)? = nil
        var sessionFormatValidatorForTesting: (@Sendable () -> Bool)? = nil
        var buildGraphAttemptObserverForTesting: (@Sendable (Bool) -> Void)? = nil
    }

    private static let maxCapturedTurnPCMBytesPerTurn = 2_400_000
    private static let maxCapturedTurnCount = 8
    private static let maxCapturedTurnTotalBytes = 4_800_000

    private let stateLock = OSAllocatedUnfairLock(uncheckedState: EngineState())
    private let audioQueue: DispatchQueue
    private let audioQueueKey = DispatchSpecificKey<UInt8>()
    private let dspQueue: DispatchQueue
    private let modelRespondingDeadlineQueue = DispatchQueue(
        label: "ee.personal.khuu.audio-engine-deadline",
        qos: .utility
    )
    private let modelRespondingTimeoutMs: Double
    private let modelRespondingNowMs: @Sendable () -> Double
    private let speechGate = LiveSpeechGate()
    private let echoShield = AdaptiveEchoShield()
    private let ambientAnalyzer = AmbientSoundAnalyzer()

    // Owned exclusively by audioQueue
    private var engine: AVAudioEngine?
    private var stereoSplitMixer: AVAudioMixerNode?
    private var speakerPlayerNode: AVAudioPlayerNode?
    private var earbudPlayerNode: AVAudioPlayerNode?
    private var bothPlayerNode: AVAudioPlayerNode?
    private var replayPlayerNode: AVAudioPlayerNode?
    private var replayTimePitchNode: AVAudioUnitTimePitch?
    private var livePlaybackFormat: AVAudioFormat?
    private var speakerFlushWorkItem: DispatchWorkItem?
    private var earbudFlushWorkItem: DispatchWorkItem?
    private var bothFlushWorkItem: DispatchWorkItem?
    private var pendingBargeFlushWorkItem: DispatchWorkItem?
    private var pendingBargeFlushMixer: AVAudioMixerNode?
    private var pendingBargeFlushRestoreVolume: Float?
    private var bargeFlushGeneration: UInt64 = 0
    private var lastAppliedPlayerDuck: Float = 1.0
    private var configChangeToken: NSObjectProtocol?
    private var configReconfigureWorkItem: DispatchWorkItem?
    private var configuredAecIntent: Bool?
    private var captureRetryWorkItem: DispatchWorkItem?
    private static let routeNotReadyErrorCode = 3
    // Owned exclusively by dspQueue
    private var continuousClosedGateSilenceMs: Double = 0
    private var isIdleSilencePaused: Bool = false
    private var duckEnvelope = SimultaneousDuckingEnvelope()

    private struct TapBufferPoolFormatKey: Hashable {
        let sampleRate: Double
        let channelCount: UInt32
        let commonFormatRawValue: UInt
        let isInterleaved: Bool

        init(format: AVAudioFormat) {
            self.sampleRate = format.sampleRate
            self.channelCount = format.channelCount
            self.commonFormatRawValue = format.commonFormat.rawValue
            self.isInterleaved = format.isInterleaved
        }
    }

    private struct TapBufferPoolState {
        var pools: [TapBufferPoolFormatKey: [AVAudioPCMBuffer]] = [:]
        var pooledCount: Int = 0
    }
    private let tapBufferPool = OSAllocatedUnfairLock(uncheckedState: TapBufferPoolState())

    // Owned exclusively by dspQueue
    private var captureConverter: AVAudioConverter?
    private var captureTargetFormat: AVAudioFormat?
    private var captureHighPassFilter = ButterworthHighPassFilter(cutoffHz: 65, sampleRate: 16_000)
    private var activeDspGeneration: UInt64 = 0
    private var silenceBase64Cache: [Int: String] = [:]
    private var meterThrottle = LiveAudioMeterThrottle(minIntervalMs: LiveAudioEngine.uiMeterMinIntervalMs)

    public var onCaptureFrame: (@Sendable (CaptureFrameEvent) -> Void)? {
        get { stateLock.withLockUnchecked { $0.onCaptureFrame } }
        set { stateLock.withLockUnchecked { $0.onCaptureFrame = newValue } }
    }

    public var onPlaybackStateChanged: (@Sendable (PlaybackStateEvent) -> Void)? {
        get { stateLock.withLockUnchecked { $0.onPlaybackStateChanged } }
        set { stateLock.withLockUnchecked { $0.onPlaybackStateChanged = newValue } }
    }

    public var onEngineError: (@Sendable (String) -> Void)? {
        get { stateLock.withLockUnchecked { $0.onEngineError } }
        set { stateLock.withLockUnchecked { $0.onEngineError = newValue } }
    }

    public var onMutedSpeechDetected: (@Sendable () -> Void)? {
        get { stateLock.withLockUnchecked { $0.onMutedSpeechDetected } }
        set { stateLock.withLockUnchecked { $0.onMutedSpeechDetected = newValue } }
    }

    public var onAmbientNoisyChanged: (@Sendable (Bool) -> Void)? {
        get { stateLock.withLockUnchecked { $0.onAmbientNoisyChanged } }
        set { stateLock.withLockUnchecked { $0.onAmbientNoisyChanged = newValue } }
    }

    /// Real hardware VPIO activation state (may differ from requested `config.aecConfirmedOn` on Simulator/non-VPIO routes).
    public var isVoiceProcessingActive: Bool {
        stateLock.withLockUnchecked { $0.isVoiceProcessingActive }
    }

    public var isDualRouteChannelMapApplied: Bool {
        stateLock.withLockUnchecked { $0.dualRouteChannelMapApplied }
    }

    /// True when any playback lane still has active or queued buffers, including un-flushed
    /// live TTS waiting behind the first-burst cushion before `isPlaying` flips true.
    public var hasPendingLivePlayback: Bool {
        stateLock.withLockUnchecked { state in
            state.speakerLane.isActive
                || state.earbudLane.isActive
                || state.bothLane.isActive
                || state.isExternalPlaying
        }
    }

    /// Current engine-level model-responding flag (deadline-bounded).
    public var isModelResponding: Bool {
        stateLock.withLockUnchecked { $0.modelResponding }
    }

    /// Number of times the model-responding deadline expired and cleared stuck state.
    public var modelRespondingTimeoutCount: Int {
        stateLock.withLockUnchecked { $0.modelRespondingTimeoutCount }
    }

    /// Number of ownership acquisitions that displaced a different owner (handoff drain queued).
    public var ownershipHandoffCount: Int {
        stateLock.withLockUnchecked { $0.ownershipHandoffCount }
    }

    /// Number of queued `releaseOwnership` stops skipped because a newer lease was active.
    public var queuedReleaseStopSkippedCount: Int {
        stateLock.withLockUnchecked { $0.queuedReleaseStopSkippedCount }
    }

    /// Number of queued `releaseOwnership` stops executed (last owner released).
    public var queuedReleaseStopAppliedCount: Int {
        stateLock.withLockUnchecked { $0.queuedReleaseStopAppliedCount }
    }

    /// Number of tap callbacks dropped because the DSP in-flight cap was reached.
    public var tapDropCount: Int {
        stateLock.withLockUnchecked { $0.tapDropCount }
    }

    /// Number of tap callbacks that could not use a preallocated buffer and allocated off-pool.
    public var tapBufferPoolFallbackAllocationCount: Int {
        stateLock.withLockUnchecked { $0.tapBufferPoolFallbackAllocationCount }
    }

    internal var vpioEnableHookForTesting: (@Sendable () throws -> Void)? {
        get { stateLock.withLockUnchecked { $0.vpioEnableHookForTesting } }
        set { stateLock.withLockUnchecked { $0.vpioEnableHookForTesting = newValue } }
    }

    internal var sessionFormatValidatorForTesting: (@Sendable () -> Bool)? {
        get { stateLock.withLockUnchecked { $0.sessionFormatValidatorForTesting } }
        set { stateLock.withLockUnchecked { $0.sessionFormatValidatorForTesting = newValue } }
    }

    internal var buildGraphAttemptObserverForTesting: (@Sendable (Bool) -> Void)? {
        get { stateLock.withLockUnchecked { $0.buildGraphAttemptObserverForTesting } }
        set { stateLock.withLockUnchecked { $0.buildGraphAttemptObserverForTesting = newValue } }
    }

    /// Synchronous test trigger for exercising engine preparation on `audioQueue`.
    @discardableResult
    internal func prepareEngineForTesting() throws -> Bool {
        try audioQueue.sync {
            let eng = try ensureEnginePreparedOnQueue()
            return eng.inputNode.isVoiceProcessingEnabled
        }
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
        self.modelRespondingTimeoutMs = max(0, modelRespondingTimeoutMs)
        self.modelRespondingNowMs = modelRespondingNowMs
        self.audioQueue = DispatchQueue(label: "ee.personal.khuu.audio-engine", qos: .userInteractive)
        self.dspQueue = DispatchQueue(label: "ee.personal.khuu.audio-dsp", qos: .userInteractive)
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
        self.modelRespondingTimeoutMs = max(0, modelRespondingTimeoutMs)
        self.modelRespondingNowMs = modelRespondingNowMs
        self.audioQueue = audioQueue
        self.dspQueue = dspQueue
        configureAfterInit()
    }

    private func configureAfterInit() {
        audioQueue.setSpecific(key: audioQueueKey, value: 1)
        ambientAnalyzer.onAmbientNoisyChanged = { [weak self] isNoisy in
            self?.emitAmbientNoisyChanged(isNoisy)
        }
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
        stateLock.withLockUnchecked { state in
            state.modelRespondingDeadlineWorkItem?.cancel()
            state.modelRespondingDeadlineWorkItem = nil
            state.modelRespondingDeadlineGeneration &+= 1
        }
        configReconfigureWorkItem?.cancel()
        configReconfigureWorkItem = nil
        captureRetryWorkItem?.cancel()
        captureRetryWorkItem = nil
        cancelPendingBargeFlushOnQueue(restoreVolume: true)
        speakerFlushWorkItem?.cancel()
        speakerFlushWorkItem = nil
        earbudFlushWorkItem?.cancel()
        earbudFlushWorkItem = nil
        bothFlushWorkItem?.cancel()
        bothFlushWorkItem = nil
        if let token = configChangeToken {
            NotificationCenter.default.removeObserver(token)
            configChangeToken = nil
        }
        Self.safeStopAndTeardownEngine(
            engine,
            players: [speakerPlayerNode, earbudPlayerNode, bothPlayerNode, replayPlayerNode]
        )
        engine = nil
        configuredAecIntent = nil
    }

    @discardableResult
    public func acquireOwnership(_ owner: AudioEngineCallbackOwner, callbacks: AudioEngineCallbacks) -> AudioEngineOwnershipLease {
        let (lease, requiresHandoff) = stateLock.withLockUnchecked { state -> (AudioEngineOwnershipLease, Bool) in
            let previousOwner = state.ownershipLease?.owner
            let requiresHandoff = previousOwner != nil && previousOwner != owner
            state.ownershipCallbackGeneration &+= 1
            let lease = AudioEngineOwnershipLease(owner: owner, generation: state.ownershipCallbackGeneration)
            state.ownershipLease = lease
            state.onCaptureFrame = callbacks.onCaptureFrame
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
        let released = stateLock.withLockUnchecked { state -> Bool in
            guard state.ownershipLease == lease else { return false }
            state.ownershipLease = nil
            state.onCaptureFrame = nil
            state.onPlaybackStateChanged = nil
            state.onEngineError = nil
            state.onMutedSpeechDetected = nil
            state.onAmbientNoisyChanged = nil
            state.onStateChanged = nil
            _ = self.clearModelRespondingLocked(&state)
            state.captureGeneration &+= 1
            state.pendingCaptureSamples.removeAll(keepingCapacity: false)
            return true
        }
        guard released else { return }
        audioQueue.async { [weak self] in
            guard let self else { return }
            // Read the latest lease at the top of the queued block: a newer owner may have
            // acquired between `releaseOwnership` returning and this block running.
            let shouldStop = self.stateLock.withLockUnchecked { state -> Bool in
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
            self.stateLock.withLockUnchecked { $0.queuedReleaseStopAppliedCount += 1 }
            self.stopCaptureOnQueue()
            self.stopReplayOnQueue()
        }
    }

    private func drainForOwnershipHandoffOnQueue(expectedLease: AudioEngineOwnershipLease) {
        // Drain if this lease is still current, or if the incoming owner released before the
        // queued drain ran. A newer handoff enqueues its own drain after this one.
        let shouldDrain = stateLock.withLockUnchecked { state -> Bool in
            state.ownershipLease == expectedLease || state.ownershipLease == nil
        }
        guard shouldDrain else { return }
        cancelPendingBargeFlushOnQueue(restoreVolume: true)
        cancelPendingFlushWorkItemsOnQueue()
        captureRetryWorkItem?.cancel()
        captureRetryWorkItem = nil
        clearTapBufferPool()
        ambientAnalyzer.reset()
        echoShield.reset()
        speechGate.reset()
        resetSimultaneousDuckingOnQueue()
        _ = try? KhuuObjCException.perform {
            self.engine?.inputNode.removeTap(onBus: 0)
        }
        let players: [AVAudioPlayerNode?] = [
            speakerPlayerNode,
            earbudPlayerNode,
            bothPlayerNode,
            replayPlayerNode,
        ]
        for player in players {
            _ = try? KhuuObjCException.perform {
                player?.stop()
            }
        }
        let displacedReplay = stateLock.withLockUnchecked { state -> (@Sendable () -> Void)? in
            state.isCapturing = false
            state.isMicModeProbeActive = false
            state.captureGeneration &+= 1
            state.pendingCaptureSamples.removeAll(keepingCapacity: false)
            state.speakerLane.resetForFlush()
            state.earbudLane.resetForFlush()
            state.bothLane.resetForFlush()
            state.replayGeneration &+= 1
            state.isExternalPlaying = false
            state.playbackEndedAtMs = 0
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

    /// Marks external on-device speech (e.g. `AVSpeechSynthesizer`) as audible so the echo shield
    /// protects the microphone until the utterance ends and its decay tail elapses.
    public func setExternalSpeechActive(_ active: Bool) {
        let nowMs = Self.monotonicNowMs()
        stateLock.withLockUnchecked { state in
            if active {
                state.isExternalPlaying = true
            } else if state.isExternalPlaying {
                state.isExternalPlaying = false
                state.externalPlaybackEndedAtMs = nowMs + Double(state.config.hardwareTailMs)
            }
        }
        if active {
            echoShield.disarmPostPlaybackGate(playbackEndedAtMs: nil)
        }
    }

    private static func monotonicNowMs() -> Double {
        ProcessInfo.processInfo.systemUptime * 1000.0
    }

    private func emitCaptureFrame(_ event: CaptureFrameEvent, generation: UInt64) {
        let cb = stateLock.withLockUnchecked { state -> (@Sendable (CaptureFrameEvent) -> Void)? in
            guard state.isCapturing, state.captureGeneration == generation else { return nil }
            return state.onCaptureFrame
        }
        cb?(event)
    }

    private func emitPlaybackState(_ event: PlaybackStateEvent) {
        let cb = stateLock.withLockUnchecked { $0.onPlaybackStateChanged }
        cb?(event)
    }

    private func emitEngineError(_ message: String) {
        let cb = stateLock.withLockUnchecked { $0.onEngineError }
        cb?(message)
    }

    private func emitMutedSpeechDetected() {
        let cb = stateLock.withLockUnchecked { $0.onMutedSpeechDetected }
        cb?()
    }

    private func emitAmbientNoisyChanged(_ isNoisy: Bool) {
        let cb = stateLock.withLockUnchecked { $0.onAmbientNoisyChanged }
        cb?(isNoisy)
    }

    func emitEngineStateChanged() {
        let cb = stateLock.withLockUnchecked { $0.onStateChanged }
        cb?()
    }

    /// Sniffs common audio container magic bytes so `AVAudioFile` gets an accurate format hint.
    public static func sniffAudioFileExtension(for data: Data) -> String {
        guard data.count >= 4 else { return "wav" }
        return data.withUnsafeBytes { buf in
            let b0 = buf[0], b1 = buf[1], b2 = buf[2], b3 = buf[3]
            if b0 == 0x52 && b1 == 0x49 && b2 == 0x46 && b3 == 0x46 { // RIFF
                return "wav"
            }
            if b0 == 0x49 && b1 == 0x44 && b2 == 0x33 { // ID3
                return "mp3"
            }
            if b0 == 0x63 && b1 == 0x61 && b2 == 0x66 && b3 == 0x66 { // caff
                return "caf"
            }
            if b0 == 0x4F && b1 == 0x67 && b2 == 0x67 && b3 == 0x53 { // OggS
                return "ogg"
            }
            if b0 == 0x66 && b1 == 0x4C && b2 == 0x61 && b3 == 0x43 { // fLaC
                return "flac"
            }
            if buf.count >= 8 && buf[4] == 0x66 && buf[5] == 0x74 && buf[6] == 0x79 && buf[7] == 0x70 { // ftyp
                return "m4a"
            }
            if b0 == 0xFF && (b1 & 0xF6) == 0xF0 { // ADTS AAC sync
                return "aac"
            }
            if b0 == 0xFF && (b1 & 0xE0) == 0xE0 { // MPEG frame sync
                return "mp3"
            }
            return "mp3"
        }
    }

    public func updateConfig(_ config: AudioCaptureConfig) {
        let (splitChanged, agcChanged, aecChanged, cutoffChanged, captureRate) = stateLock.withLockUnchecked {
            state -> (Bool, Bool, Bool, Bool, Int) in
            let cutoff = abs(state.config.highPassCutoffHz - config.highPassCutoffHz) > 0.1
            let split = state.config.dualRouteSplitActive != config.dualRouteSplitActive
                || state.config.dualRouteTopology != config.dualRouteTopology
                || state.config.stereoEarbudSplitActive != config.stereoEarbudSplitActive
            let agc = state.config.voiceProcessingAGC != config.voiceProcessingAGC
            let aec = state.config.aecConfirmedOn != config.aecConfirmedOn
            let sampleRate = state.captureSampleRate
            state.config = config
            return (split, agc, aec, cutoff, sampleRate)
        }
        if cutoffChanged {
            let cutoffHz = config.highPassCutoffHz
            let sampleRate = Double(captureRate)
            dspQueue.async { [weak self] in
                self?.captureHighPassFilter.configure(cutoffHz: cutoffHz, sampleRate: sampleRate)
            }
        }
        speechGate.updateConfig(config.speechGateConfig)
        echoShield.updateConfig(config.echoShieldConfig)
        ambientAnalyzer.setEnabled(config.ambientSoundAnalysisEnabled)

        audioQueue.async { [weak self] in
            guard let self, let engine = self.engine else { return }
            _ = try? KhuuObjCException.perform {
                engine.mainMixerNode.outputVolume = Float(max(0.2, min(1.5, config.outputBusGain)))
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
            if splitChanged {
                self.applyRoutingAndChannelMapOnQueue()
            }
        }
    }

    public func setMuted(_ muted: Bool) {
        stateLock.withLockUnchecked { state in
            state.isMuted = muted
            if muted {
                state.pendingCaptureSamples.removeAll(keepingCapacity: false)
            }
        }
        if muted {
            speechGate.onShielded()
            ambientAnalyzer.resetTracking()
            dspQueue.async { [weak self] in
                self?.captureHighPassFilter.reset()
            }
        }
        audioQueue.async { [weak self] in
            guard let self, let engine = self.engine else { return }
            _ = try? KhuuObjCException.perform {
                if engine.inputNode.isVoiceProcessingEnabled {
                    engine.inputNode.isVoiceProcessingInputMuted = muted
                }
            }
        }
    }

    public func setModelResponding(_ responding: Bool) {
        let nowMs = currentMonotonicNowMs()
        var schedule: (generation: UInt64, delayMs: Double)?
        stateLock.withLockUnchecked { state in
            if responding {
                state.modelResponding = true
                state.modelRespondingAtMs = nowMs
                state.modelRespondingDeadlineMs = nowMs + self.modelRespondingTimeoutMs
                state.modelRespondingDeadlineGeneration &+= 1
                schedule = (state.modelRespondingDeadlineGeneration, self.modelRespondingTimeoutMs)
            } else {
                _ = self.clearModelRespondingLocked(&state)
            }
        }
        if let schedule {
            scheduleModelRespondingDeadlineCheck(generation: schedule.generation, delayMs: schedule.delayMs)
        }
    }

    /// Refreshes the model-responding deadline on turn progress without flipping the flag on.
    /// Safe no-op when the model is not currently responding.
    public func noteModelProgress() {
        let nowMs = currentMonotonicNowMs()
        var schedule: (generation: UInt64, delayMs: Double)?
        stateLock.withLockUnchecked { state in
            guard state.modelResponding else { return }
            state.modelRespondingAtMs = nowMs
            state.modelRespondingDeadlineMs = nowMs + self.modelRespondingTimeoutMs
            state.modelRespondingDeadlineGeneration &+= 1
            schedule = (state.modelRespondingDeadlineGeneration, self.modelRespondingTimeoutMs)
        }
        if let schedule {
            scheduleModelRespondingDeadlineCheck(generation: schedule.generation, delayMs: schedule.delayMs)
        }
    }

    public func setForcedHold(ms: Double) {
        let until = Self.monotonicNowMs() + max(0, ms)
        stateLock.withLockUnchecked { $0.forcedHoldUntilMs = max($0.forcedHoldUntilMs, until) }
    }

    public func notifyTurnCompleted() {
        speechGate.onTurnCompleted()
        stateLock.withLockUnchecked { state in
            _ = self.clearModelRespondingLocked(&state)
        }
    }

    private func currentMonotonicNowMs() -> Double {
        let now = modelRespondingNowMs()
        return now.isFinite ? now : Self.monotonicNowMs()
    }

    @discardableResult
    private func clearModelRespondingLocked(_ state: inout EngineState) -> Bool {
        let wasResponding = state.modelResponding
        state.modelResponding = false
        state.modelRespondingAtMs = 0
        state.modelRespondingDeadlineMs = 0
        state.modelRespondingDeadlineWorkItem?.cancel()
        state.modelRespondingDeadlineWorkItem = nil
        state.modelRespondingDeadlineGeneration &+= 1
        return wasResponding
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

    private func expireModelRespondingIfDeadlineElapsedLocked(
        _ state: inout EngineState,
        nowMs: Double,
        ignoring kind: PlaybackLaneKind? = nil
    ) -> Bool {
        guard state.modelResponding,
              state.modelRespondingDeadlineMs > 0,
              nowMs >= state.modelRespondingDeadlineMs,
              !hasPendingPlaybackBuffers(state, ignoring: kind) else {
            return false
        }
        return expireModelRespondingLocked(&state)
    }

    private func scheduleModelRespondingDeadlineCheck(generation: UInt64, delayMs: Double) {
        let clampedMs = max(1.0, delayMs.isFinite ? delayMs : Self.defaultModelRespondingTimeoutMs)
        let item = DispatchWorkItem { [weak self] in
            self?.modelRespondingDeadlineFired(generation: generation)
        }
        let shouldSchedule = stateLock.withLockUnchecked { state -> Bool in
            guard state.modelResponding,
                  state.modelRespondingDeadlineGeneration == generation else {
                return false
            }
            state.modelRespondingDeadlineWorkItem?.cancel()
            state.modelRespondingDeadlineWorkItem = item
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
        let outcome: (expired: Bool, rescheduleMs: Double?) = stateLock.withLockUnchecked { state in
            guard state.modelResponding,
                  state.modelRespondingDeadlineGeneration == generation else {
                return (false, nil)
            }
            if state.modelRespondingDeadlineMs > 0, nowMs < state.modelRespondingDeadlineMs {
                return (false, state.modelRespondingDeadlineMs - nowMs)
            }
            if self.hasPendingPlaybackBuffers(state) {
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
            Self.logger.info("modelResponding deadline expired; clearing stuck responding state")
            emitEngineStateChanged()
        }
    }

    /// Internal test seam: evaluates the deadline against the injected clock without waiting
    /// for the scheduled work item.
    func evaluateModelRespondingDeadlineForTesting() {
        let generation = stateLock.withLockUnchecked { $0.modelRespondingDeadlineGeneration }
        modelRespondingDeadlineFired(generation: generation)
    }

    public func hasRecentSpeechActivity(windowMs: Double) -> Bool {
        speechGate.hasRecentSpeechActivity(nowMs: Self.monotonicNowMs(), windowMs: windowMs)
    }

    public func clearManualCaptureBuffer() {
        stateLock.withLockUnchecked { $0.manualCapturePCM.removeAll(keepingCapacity: false) }
    }

    public func exportManualCaptureWavBase64() -> String? {
        let (pcm, rate) = stateLock.withLockUnchecked { ($0.manualCapturePCM, $0.captureSampleRate) }
        guard pcm.count >= 640 else { return nil }
        return PCMCodec.wrapRawPCM16AsWavData(pcm: pcm, sampleRate: rate).base64EncodedString()
    }

    /// Stops capture tap on `audioQueue` and drains any in-flight `dspQueue` tap buffers before exporting WAV.
    public func stopCaptureAndExportManualWavBase64() async -> String? {
        await withCheckedContinuation { (continuation: CheckedContinuation<String?, Never>) in
            audioQueue.async { [weak self] in
                guard let self else {
                    continuation.resume(returning: nil)
                    return
                }
                self.captureRetryWorkItem?.cancel()
                self.captureRetryWorkItem = nil
                _ = try? KhuuObjCException.perform {
                    self.engine?.inputNode.removeTap(onBus: 0)
                }
                self.ambientAnalyzer.reset()
                self.clearTapBufferPool()
                let drainingGen = self.stateLock.withLockUnchecked { $0.captureGeneration }
                self.dspQueue.async { [weak self] in
                    guard let self else {
                        continuation.resume(returning: nil)
                        return
                    }
                    let snapshot: (pcm: Data, rate: Int)? = self.stateLock.withLockUnchecked { state in
                        // stopAll()/stopCapture() advances captureGeneration while leaving isCapturing false;
                        // still export the drained WAV unless a new capture started in the meantime.
                        guard state.captureGeneration == drainingGen || !state.isCapturing else { return nil }
                        state.isCapturing = false
                        state.isMicModeProbeActive = false
                        state.captureGeneration &+= 1
                        state.pendingCaptureSamples.removeAll(keepingCapacity: false)
                        return (state.manualCapturePCM, state.captureSampleRate)
                    }
                    guard let snapshot else {
                        // A concurrent startCapture() advanced the generation; never clobber it.
                        continuation.resume(returning: nil)
                        return
                    }
                    self.captureConverter = nil
                    self.captureTargetFormat = nil
                    guard snapshot.pcm.count >= 640 else {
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
        stateLock.withLockUnchecked { state in
            state.capturedTurnOrder.removeAll { $0 == turnId }
            return state.capturedTurnPCM24k.removeValue(forKey: turnId)
        }
    }

    /// Starts the shared `AVAudioEngine` with VPIO hardware AEC and begins microphone capture.
    public func startCapture(clearManualBuffer: Bool) {
        audioQueue.async { [weak self] in
            self?.startCaptureOnQueue(clearManualBuffer: clearManualBuffer)
        }
    }

    /// Stops microphone capture tap while keeping playback capable.
    public func stopCapture() {
        audioQueue.async { [weak self] in
            self?.stopCaptureOnQueue()
        }
    }

    /// Stops the entire engine (capture + playback) and resets buffered turn audio.
    public func stopAll() {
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
        speechGate.reset()
        echoShield.reset()
        dspQueue.async { [weak self] in
            self?.continuousClosedGateSilenceMs = 0
            self?.isIdleSilencePaused = false
        }
        let wasResponding = stateLock.withLockUnchecked { state -> Bool in
            let wasResponding = self.clearModelRespondingLocked(&state)
            state.capturedTurnPCM24k.removeAll(keepingCapacity: false)
            state.capturedTurnOrder.removeAll(keepingCapacity: false)
            return wasResponding
        }
        if wasResponding {
            emitEngineStateChanged()
        }
    }

    /// Registers a lightweight listener invoked when engine/capture/VPIO readiness changes.
    public func setStateChangeListener(_ listener: (@Sendable () -> Void)?) {
        stateLock.withLockUnchecked { $0.onStateChanged = listener }
    }

    /// Enqueues a 24 kHz Int16 mono PCM base64 chunk onto either speaker, earbuds, or default bus.
    public func enqueueLivePCM24k(base64: String, turnId: Int, bus: AudioOutputBus) {
        audioQueue.async { [weak self] in
            guard let self, let raw = Data(base64Encoded: base64), !raw.isEmpty else { return }
            self.enqueueLivePCM24kOnQueue(raw, turnId: turnId, bus: bus)
        }
    }

    /// Flushes in-flight live streaming playback immediately (barge-in / mute / turn cancel).
    public func flushLivePlayback() {
        audioQueue.async { [weak self] in
            self?.flushLivePlaybackOnQueue()
        }
    }

    /// Plays a one-shot WAV buffer (replay / slow mode / Walkie message) in memory with optional pitch-preserved speed.
    public func playWavData(
        _ wavData: Data,
        playbackRate: Float,
        bus: AudioOutputBus,
        onComplete: (@Sendable () -> Void)?
    ) {
        audioQueue.async { [weak self] in
            self?.playWavDataOnQueue(wavData, playbackRate: playbackRate, bus: bus, onComplete: onComplete)
        }
    }

    public func stopReplay() {
        audioQueue.async { [weak self] in
            self?.stopReplayOnQueue()
        }
    }

    // MARK: - Internal Queue Implementation

    private func cancelPendingFlushWorkItemsOnQueue() {
        speakerFlushWorkItem?.cancel()
        speakerFlushWorkItem = nil
        earbudFlushWorkItem?.cancel()
        earbudFlushWorkItem = nil
        bothFlushWorkItem?.cancel()
        bothFlushWorkItem = nil
    }

    private func cancelPendingBargeFlushOnQueue(restoreVolume: Bool) {
        bargeFlushGeneration &+= 1
        pendingBargeFlushWorkItem?.cancel()
        pendingBargeFlushWorkItem = nil
        if restoreVolume, let mixer = pendingBargeFlushMixer, let volume = pendingBargeFlushRestoreVolume {
            _ = try? KhuuObjCException.perform {
                mixer.outputVolume = volume
            }
        }
        pendingBargeFlushMixer = nil
        pendingBargeFlushRestoreVolume = nil
    }

    private func finishPendingBargeFlushOnQueue() {
        guard pendingBargeFlushWorkItem != nil || pendingBargeFlushMixer != nil else { return }
        let mixer = pendingBargeFlushMixer
        let restoreVolume = pendingBargeFlushRestoreVolume
        cancelPendingBargeFlushOnQueue(restoreVolume: false)
        performLivePlaybackFlushStopOnQueue(mixer: mixer, restoringVolume: restoreVolume)
    }

    private func prepareTapBufferPool(format: AVAudioFormat, frameCapacity: AVAudioFrameCount) {
        let key = TapBufferPoolFormatKey(format: format)
        let buffers = (0..<Self.maxDspInFlight).compactMap { _ in
            AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frameCapacity)
        }
        tapBufferPool.withLockUnchecked { state in
            state.pools = [key: buffers]
            state.pooledCount = buffers.count
        }
    }

    private func acquireTapBuffer(for inputBuffer: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
        let key = TapBufferPoolFormatKey(format: inputBuffer.format)
        let requiredFrames = inputBuffer.frameLength
        return tapBufferPool.withLockUnchecked { state -> AVAudioPCMBuffer? in
            guard var buffers = state.pools[key],
                  let index = buffers.lastIndex(where: { $0.frameCapacity >= requiredFrames }) else {
                return nil
            }
            let buffer = buffers.remove(at: index)
            if buffers.isEmpty {
                state.pools.removeValue(forKey: key)
            } else {
                state.pools[key] = buffers
            }
            state.pooledCount = max(0, state.pooledCount - 1)
            return buffer
        }
    }

    private func recycleTapBuffer(_ buffer: AVAudioPCMBuffer) {
        let key = TapBufferPoolFormatKey(format: buffer.format)
        tapBufferPool.withLockUnchecked { state in
            guard state.pooledCount < Self.maxDspInFlight else { return }
            state.pools[key, default: []].append(buffer)
            state.pooledCount += 1
        }
    }

    private func clearTapBufferPool() {
        tapBufferPool.withLockUnchecked { state in
            state.pools.removeAll(keepingCapacity: false)
            state.pooledCount = 0
        }
    }

    /// Safely tears down an `AVAudioEngine` in Apple's required stopped-engine order:
    /// remove tap -> stop players -> stop engine -> disconnect outputNode inputs -> reset graph ->
    /// disable VPIO (only while stopped and disconnected), with every AVFAudio call guarded against
    /// Objective-C `NSException`.
    internal static func safeStopAndTeardownEngine(
        _ engine: AVAudioEngine?,
        players: [AVAudioPlayerNode?]
    ) {
        guard let engine else { return }
        _ = try? KhuuObjCException.perform {
            engine.inputNode.removeTap(onBus: 0)
        }
        for player in players {
            _ = try? KhuuObjCException.perform {
                player?.stop()
            }
        }
        _ = try? KhuuObjCException.perform {
            if engine.isRunning {
                engine.stop()
            }
        }
        _ = try? KhuuObjCException.perform {
            engine.disconnectNodeInput(engine.outputNode)
        }
        _ = try? KhuuObjCException.perform {
            engine.reset()
        }
        _ = try? KhuuObjCException.perform {
            if engine.inputNode.isVoiceProcessingEnabled {
                try? engine.inputNode.setVoiceProcessingEnabled(false)
            }
        }
    }

    private func teardownEngineGraphOnQueue(preserveTurnAudio: Bool) {
        configReconfigureWorkItem?.cancel()
        configReconfigureWorkItem = nil
        captureRetryWorkItem?.cancel()
        captureRetryWorkItem = nil
        cancelPendingBargeFlushOnQueue(restoreVolume: true)
        cancelPendingFlushWorkItemsOnQueue()
        clearTapBufferPool()
        resetSimultaneousDuckingOnQueue()
        if let token = configChangeToken {
            NotificationCenter.default.removeObserver(token)
            configChangeToken = nil
        }
        configuredAecIntent = nil

        Self.safeStopAndTeardownEngine(
            engine,
            players: [speakerPlayerNode, earbudPlayerNode, bothPlayerNode, replayPlayerNode]
        )

        engine = nil
        stereoSplitMixer = nil
        speakerPlayerNode = nil
        earbudPlayerNode = nil
        bothPlayerNode = nil
        replayPlayerNode = nil
        replayTimePitchNode = nil
        livePlaybackFormat = nil

        let (displacedReplay, wasPlaying, tailMs, underruns) = stateLock.withLockUnchecked {
            state -> ((@Sendable () -> Void)?, Bool, Int, Int) in
            let playing = state.speakerLane.isActive || state.earbudLane.isActive || state.bothLane.isActive
            state.isRunning = false
            state.isVoiceProcessingActive = false
            state.dualRouteChannelMapApplied = false
            state.speakerLane.resetForFlush()
            state.earbudLane.resetForFlush()
            state.bothLane.resetForFlush()
            state.replayGeneration &+= 1
            state.isExternalPlaying = false
            state.postPlaybackGateUntilMs = 0
            let displaced = state.pendingReplayCompletion
            state.pendingReplayCompletion = nil
            if !preserveTurnAudio {
                state.capturedTurnPCM24k.removeAll(keepingCapacity: false)
                state.capturedTurnOrder.removeAll(keepingCapacity: false)
            }
            return (displaced, playing, state.config.hardwareTailMs, state.playbackUnderrunCount)
        }
        displacedReplay?()
        if wasPlaying {
            emitPlaybackState(
                PlaybackStateEvent(
                    isPlaying: false,
                    isSpeakerAudible: false,
                    remainingMs: 0,
                    hardwareTailMs: tailMs,
                    underrunCount: underruns
                )
            )
        }
        emitEngineStateChanged()
    }

    private func rebuildEnginePreservingStateOnQueue() {
        let (wasCapturing, wasProbe) = stateLock.withLockUnchecked { ($0.isCapturing, $0.isMicModeProbeActive) }
        teardownEngineGraphOnQueue(preserveTurnAudio: true)
        do {
            _ = try ensureEnginePreparedOnQueue()
            if wasCapturing {
                startCaptureOnQueue(clearManualBuffer: false)
            } else if wasProbe {
                try startMicModeProbeOnQueue()
            }
        } catch {
            emitEngineError("Audio engine reconfigure failed: \(error.localizedDescription)")
        }
    }

    private func ensureEnginePreparedOnQueue() throws -> AVAudioEngine {
        let (desiredAec, agcEnabled, isMuted) = stateLock.withLockUnchecked { state in
            (state.config.aecConfirmedOn, state.config.voiceProcessingAGC, state.isMuted)
        }

        if let existing = engine {
            if configuredAecIntent != desiredAec {
                // Rebuild only when the requested AEC intent differs from what this graph was
                // built with. A hardware/multiRoute route that silently declines VPIO must not
                // trigger an infinite teardown loop on every enqueued playback chunk.
                rebuildEnginePreservingStateOnQueue()
                if let rebuilt = engine {
                    return rebuilt
                }
            } else {
                if existing.isRunning {
                    return existing
                }
                do {
                    try KhuuObjCException.perform {
                        try existing.start()
                    }
                    if configChangeToken == nil {
                        installConfigChangeObserver(for: existing)
                    }
                    let existingVPIO = (try? KhuuObjCException.perform {
                        existing.inputNode.isVoiceProcessingEnabled
                    }) ?? false
                    stateLock.withLockUnchecked { state in
                        state.isRunning = true
                        state.isVoiceProcessingActive = existingVPIO
                    }
                    applyRoutingAndChannelMapOnQueue()
                    emitEngineStateChanged()
                    return existing
                } catch {
                    Self.logger.warning(
                        "Existing audio engine restart failed (\(error.localizedDescription, privacy: .public)); rebuilding fresh engine"
                    )
                    teardownEngineGraphOnQueue(preserveTurnAudio: true)
                    // Fall through to build a fresh engine cleanly.
                }
            }
        }

        // Pre-flight hardware format validation before allocating or touching VPIO.
        let formatValidator = stateLock.withLockUnchecked { $0.sessionFormatValidatorForTesting }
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
            throw NSError(domain: "KhuuAudio", code: 1, userInfo: [NSLocalizedDescriptionKey: "Failed to build 24 kHz audio formats"])
        }

        let gain = stateLock.withLockUnchecked { $0.config.outputBusGain }
        let newEngine: AVAudioEngine
        if desiredAec {
            do {
                newEngine = try buildAndStartEngineGraphOnQueue(
                    enableVPIO: true,
                    agcEnabled: agcEnabled,
                    isMuted: isMuted,
                    liveMono24k: liveMono24k,
                    stereo24k: stereo24k,
                    gain: gain
                )
            } catch {
                let nsError = error as NSError
                let isRouteNotReady =
                    nsError.domain == "KhuuAudio" && nsError.code == Self.routeNotReadyErrorCode
                guard !isRouteNotReady else { throw error }
                Self.logger.warning(
                    "VPIO enable/start failed (\(error.localizedDescription, privacy: .public)); falling back to clean non-VPIO engine"
                )
                newEngine = try buildAndStartEngineGraphOnQueue(
                    enableVPIO: false,
                    agcEnabled: agcEnabled,
                    isMuted: isMuted,
                    liveMono24k: liveMono24k,
                    stereo24k: stereo24k,
                    gain: gain
                )
            }
        } else {
            newEngine = try buildAndStartEngineGraphOnQueue(
                enableVPIO: false,
                agcEnabled: agcEnabled,
                isMuted: isMuted,
                liveMono24k: liveMono24k,
                stereo24k: stereo24k,
                gain: gain
            )
        }

        configuredAecIntent = desiredAec
        let vpioActiveNow = (try? KhuuObjCException.perform {
            newEngine.inputNode.isVoiceProcessingEnabled
        }) ?? false
        stateLock.withLockUnchecked { state in
            state.isRunning = true
            state.isVoiceProcessingActive = vpioActiveNow
        }

        // Apply CoreAudio output channel map AFTER prepare()/start() so the output AudioUnit is initialized.
        applyRoutingAndChannelMapOnQueue()
        emitEngineStateChanged()
        return newEngine
    }

    /// Builds and starts a fresh audio engine graph on `audioQueue`.
    /// Enables VPIO BEFORE touching `mainMixerNode`/`outputNode` so `AVAudioEngine` has no
    /// existing connections to replay when `AURemoteIO` swaps to `AUVoiceIO`.
    private func buildAndStartEngineGraphOnQueue(
        enableVPIO: Bool,
        agcEnabled: Bool,
        isMuted: Bool,
        liveMono24k: AVAudioFormat,
        stereo24k: AVAudioFormat,
        gain: Double
    ) throws -> AVAudioEngine {
        let attemptObserver = stateLock.withLockUnchecked { $0.buildGraphAttemptObserverForTesting }
        attemptObserver?(enableVPIO)

        let newEngine = AVAudioEngine()
        var spkNode: AVAudioPlayerNode? = nil
        var earNode: AVAudioPlayerNode? = nil
        var bothNode: AVAudioPlayerNode? = nil
        var repNode: AVAudioPlayerNode? = nil

        do {
            // 1. Enable VPIO FIRST, before accessing mainMixerNode or making any connect() calls.
            var vpioActive = false
            if enableVPIO {
                let vpioHook = stateLock.withLockUnchecked { $0.vpioEnableHookForTesting }
                try KhuuObjCException.perform {
                    if let vpioHook {
                        try vpioHook()
                    }
                    let inputNode = newEngine.inputNode
                    try inputNode.setVoiceProcessingEnabled(true)
                    vpioActive = inputNode.isVoiceProcessingEnabled
                }
            }

            // 2. Validate the hardware output format before attaching/connecting anything.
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

            // 3. Create/attach nodes and connect the playback graph inside ObjC exception protection.
            let mixer = AVAudioMixerNode()
            let spk = AVAudioPlayerNode()
            let ear = AVAudioPlayerNode()
            let both = AVAudioPlayerNode()
            let rep = AVAudioPlayerNode()
            let pitch = AVAudioUnitTimePitch()
            spkNode = spk
            earNode = ear
            bothNode = both
            repNode = rep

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
                mainMixer.outputVolume = Float(max(0.2, min(1.5, gain)))
            }

            // 4. Configure VPIO properties once voice processing is active.
            if vpioActive {
                try KhuuObjCException.perform {
                    let inputNode = newEngine.inputNode
                    inputNode.isVoiceProcessingAGCEnabled = agcEnabled
                    inputNode.isVoiceProcessingInputMuted = isMuted
                    let ducking = AVAudioVoiceProcessingOtherAudioDuckingConfiguration(
                        enableAdvancedDucking: true,
                        duckingLevel: .default
                    )
                    inputNode.voiceProcessingOtherAudioDuckingConfiguration = ducking
                    _ = inputNode.setMutedSpeechActivityEventListener { [weak self] event in
                        if event == .started {
                            self?.emitMutedSpeechDetected()
                        }
                    }
                }
            }

            // 5. Register the configuration-change observer before starting: VPIO can reconfigure
            // the I/O unit right after start, and a missed notification leaves a stopped engine silent.
            installConfigChangeObserver(for: newEngine)
            try KhuuObjCException.perform {
                newEngine.prepare()
                try newEngine.start()
            }

            engine = newEngine
            stereoSplitMixer = mixer
            speakerPlayerNode = spk
            earbudPlayerNode = ear
            bothPlayerNode = both
            replayPlayerNode = rep
            replayTimePitchNode = pitch
            livePlaybackFormat = liveMono24k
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

    private func applyRoutingAndChannelMapOnQueue() {
        guard let eng = engine,
              let spkNode = speakerPlayerNode,
              let earNode = earbudPlayerNode,
              let bothNode = bothPlayerNode,
              let repNode = replayPlayerNode else { return }

        let (splitActive, topology, stereoEarbudSplit) = stateLock.withLockUnchecked {
            ($0.config.dualRouteSplitActive, $0.config.dualRouteTopology, $0.config.stereoEarbudSplitActive)
        }

        bothNode.pan = 0.0
        repNode.pan = 0.0

        if !stereoEarbudSplit && splitActive && topology.supportsIndependentSplit {
            var mapApplied = false
            if let audioUnit = eng.outputNode.audioUnit {
                var channelMap = DualRouteChannelTopology.buildSplitChannelMap(for: topology)
                if !channelMap.isEmpty {
                    let mapSize = UInt32(channelMap.count * MemoryLayout<Int32>.size)
                    var propertySize: UInt32 = 0
                    var writable: DarwinBoolean = false
                    let infoStatus = AudioUnitGetPropertyInfo(
                        audioUnit,
                        kAudioOutputUnitProperty_ChannelMap,
                        kAudioUnitScope_Output,
                        0,
                        &propertySize,
                        &writable
                    )
                    if infoStatus == noErr, propertySize >= mapSize {
                        let status = AudioUnitSetProperty(
                            audioUnit,
                            kAudioOutputUnitProperty_ChannelMap,
                            kAudioUnitScope_Output,
                            0,
                            &channelMap,
                            mapSize
                        )
                        if status == noErr {
                            mapApplied = true
                        } else {
                            Self.logger.warning("DualRoute ChannelMap rejected by output AudioUnit (OSStatus=\(status))")
                        }
                    } else {
                        Self.logger.warning("DualRoute ChannelMap property unavailable (OSStatus=\(infoStatus), size=\(propertySize))")
                    }
                }
            }
            if mapApplied {
                spkNode.pan = -1.0 // Ch 0 -> built-in speaker
                earNode.pan = 1.0  // Ch 1 -> earbuds
            } else {
                spkNode.pan = 0.0
                earNode.pan = 0.0
            }
            stateLock.withLockUnchecked { $0.dualRouteChannelMapApplied = mapApplied }
        } else {
            // Shared AirPods pans the legacy speaker lane to the right pod and the earbud lane to
            // the left pod; all other non-split routes center both lanes.
            spkNode.pan = stereoEarbudSplit ? 1.0 : 0.0
            earNode.pan = stereoEarbudSplit ? -1.0 : 0.0
            let wasApplied = stateLock.withLockUnchecked { state -> Bool in
                let prev = state.dualRouteChannelMapApplied
                state.dualRouteChannelMapApplied = false
                return prev
            }
            if wasApplied, let audioUnit = eng.outputNode.audioUnit {
                // Reset to the hardware's default identity channel map (nil/0 bytes); a hand-built
                // map with -1 for channels >= 2 permanently muted multichannel outputs.
                var propertySize: UInt32 = 0
                var writable: DarwinBoolean = false
                let infoStatus = AudioUnitGetPropertyInfo(
                    audioUnit,
                    kAudioOutputUnitProperty_ChannelMap,
                    kAudioUnitScope_Output,
                    0,
                    &propertySize,
                    &writable
                )
                if infoStatus == noErr {
                    let status = AudioUnitSetProperty(
                        audioUnit,
                        kAudioOutputUnitProperty_ChannelMap,
                        kAudioUnitScope_Output,
                        0,
                        nil,
                        0
                    )
                    if status != noErr {
                        Self.logger.debug("ChannelMap restore returned OSStatus=\(status)")
                    }
                } else {
                    Self.logger.debug("ChannelMap property unavailable on restore (OSStatus=\(infoStatus))")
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
            // Cancel pending flush work items immediately so none can fire during the 80 ms debounce
            // after CoreAudio stops the engine on route change/interruption.
            self.cancelPendingFlushWorkItemsOnQueue()
            let item = DispatchWorkItem { [weak self] in
                self?.recoverAfterConfigurationChangeOnQueue()
            }
            self.configReconfigureWorkItem = item
            self.audioQueue.asyncAfter(deadline: .now() + .milliseconds(80), execute: item)
        }
    }

    private func recoverAfterConfigurationChangeOnQueue() {
        guard let eng = engine else { return }

        // Remove any stale tap BEFORE starting the engine after a hardware format change.
        cancelPendingBargeFlushOnQueue(restoreVolume: true)
        captureRetryWorkItem?.cancel()
        captureRetryWorkItem = nil
        _ = try? KhuuObjCException.perform {
            eng.inputNode.removeTap(onBus: 0)
        }
        cancelPendingFlushWorkItemsOnQueue()
        let players: [AVAudioPlayerNode?] = [
            speakerPlayerNode,
            earbudPlayerNode,
            bothPlayerNode,
            replayPlayerNode,
        ]
        for player in players {
            _ = try? KhuuObjCException.perform {
                player?.stop()
            }
        }

        let (wasCapturing, wasProbe, wasPlaying, displacedReplay, tailMs, underruns) = stateLock.withLockUnchecked {
            state -> (Bool, Bool, Bool, (@Sendable () -> Void)?, Int, Int) in
            let playing = state.speakerLane.isActive || state.earbudLane.isActive || state.bothLane.isActive
            state.speakerLane.resetForFlush()
            state.earbudLane.resetForFlush()
            state.bothLane.resetForFlush()
            state.replayGeneration &+= 1
            state.isExternalPlaying = false
            state.postPlaybackGateUntilMs = 0
            let displaced = state.pendingReplayCompletion
            state.pendingReplayCompletion = nil
            return (
                state.isCapturing,
                state.isMicModeProbeActive,
                playing,
                displaced,
                state.config.hardwareTailMs,
                state.playbackUnderrunCount
            )
        }
        displacedReplay?()
        if wasPlaying {
            emitPlaybackState(
                PlaybackStateEvent(
                    isPlaying: false,
                    isSpeakerAudible: false,
                    remainingMs: 0,
                    hardwareTailMs: tailMs,
                    underrunCount: underruns
                )
            )
        }

        do {
            if !eng.isRunning {
                try KhuuObjCException.perform {
                    try eng.start()
                }
            }
            if configChangeToken == nil {
                installConfigChangeObserver(for: eng)
            }
            if configuredAecIntent == nil {
                configuredAecIntent = stateLock.withLockUnchecked { $0.config.aecConfirmedOn }
            }
            stateLock.withLockUnchecked { state in
                state.isRunning = eng.isRunning
                state.isVoiceProcessingActive = eng.inputNode.isVoiceProcessingEnabled
            }
            applyRoutingAndChannelMapOnQueue()
            emitEngineStateChanged()
            if wasCapturing {
                startCaptureOnQueue(clearManualBuffer: false)
            } else if wasProbe {
                try startMicModeProbeOnQueue()
            }
        } catch {
            stateLock.withLockUnchecked { state in
                state.isRunning = false
            }
            emitEngineError("Audio recovery failed: \(error.localizedDescription)")
            teardownEngineGraphOnQueue(preserveTurnAudio: true)
            rebuildEnginePreservingStateOnQueue()
        }
    }

    private func startCaptureOnQueue(clearManualBuffer: Bool, retryAttempt: Int = 0) {
        captureRetryWorkItem?.cancel()
        captureRetryWorkItem = nil

        do {
            let eng = try ensureEnginePreparedOnQueue()
            let inputNode = eng.inputNode
            _ = try? KhuuObjCException.perform {
                inputNode.removeTap(onBus: 0)
            }

            let hwFormat = try KhuuObjCException.perform {
                inputNode.outputFormat(forBus: 0)
            }
            guard hwFormat.sampleRate > 0, hwFormat.channelCount > 0 else {
                if retryAttempt == 0 {
                    scheduleCaptureRetryOnQueue(clearManualBuffer: clearManualBuffer)
                    return
                }
                emitEngineError("Microphone input format unavailable")
                return
            }

            let targetRate: Double = stateLock.withLockUnchecked { $0.config.narrowbandMode ? 8_000.0 : 16_000.0 }
            guard let targetFormat = AVAudioFormat(
                commonFormat: .pcmFormatFloat32,
                sampleRate: targetRate,
                channels: 1,
                interleaved: false
            ), let converter = Self.makeAudioConverter(from: hwFormat, to: targetFormat) else {
                emitEngineError("Unable to initialize PCM resampler")
                return
            }

            speechGate.reset()
            echoShield.reset()
            ambientAnalyzer.reset()
            ambientAnalyzer.configure(format: targetFormat)

            let (nextGeneration, cutoffHz) = stateLock.withLockUnchecked { state -> (UInt64, Double) in
                state.captureGeneration &+= 1
                state.isCapturing = true
                state.isMicModeProbeActive = false
                state.captureSampleRate = Int(targetRate)
                state.pendingCaptureSamples.removeAll(keepingCapacity: true)
                state.audioMeter.totalSamplesWindow = 0
                state.audioMeter.clippedSamplesWindow = 0
                state.playbackUnderrunCount = 0
                if clearManualBuffer {
                    state.manualCapturePCM.removeAll(keepingCapacity: false)
                }
                return (state.captureGeneration, state.config.highPassCutoffHz)
            }

            // Enqueue converter handoff onto serial dspQueue BEFORE installing tap so it strictly precedes any tap buffer.
            let converterBox = SendableAudioBox(value: converter)
            let targetFormatBox = SendableAudioBox(value: targetFormat)
            dspQueue.async { [weak self] in
                guard let self else { return }
                self.activeDspGeneration = nextGeneration
                self.captureConverter = converterBox.value
                self.captureTargetFormat = targetFormatBox.value
                self.captureHighPassFilter.configure(cutoffHz: cutoffHz, sampleRate: targetRate)
                self.captureHighPassFilter.reset()
                self.meterThrottle = LiveAudioMeterThrottle(minIntervalMs: LiveAudioEngine.uiMeterMinIntervalMs)
                self.continuousClosedGateSilenceMs = 0
                self.isIdleSilencePaused = false
            }

            let tapFrames = AVAudioFrameCount(max(256, min(4096, Int(hwFormat.sampleRate * 0.02))))
            // Tap bufferSize is advisory; preallocate headroom so VPIO buffers sized by the
            // hardware IO quantum never fall back to per-callback allocation.
            let poolCapacity = max(tapFrames, AVAudioFrameCount(4096))
            prepareTapBufferPool(format: hwFormat, frameCapacity: poolCapacity)
            // Install with format: nil so a mid-call Bluetooth SCO sample-rate change never trips
            // AVAudioEngine's explicit-hwFormat tap assertion; the DSP queue rebuilds the converter lazily.
            try KhuuObjCException.perform {
                inputNode.installTap(onBus: 0, bufferSize: tapFrames, format: nil) { [weak self] buffer, _ in
                    self?.handleInputTapBuffer(buffer, generation: nextGeneration)
                }
            }
            // Voice processing can reconfigure the I/O unit right after start and leave the engine
            // stopped; make sure the engine is pulling audio once the tap is attached.
            if !eng.isRunning {
                do {
                    try KhuuObjCException.perform {
                        try eng.start()
                    }
                } catch {
                    emitEngineError("Audio capture failed: \(error.localizedDescription)")
                }
            }
            Self.logger.info("Capture tap installed: \(hwFormat.sampleRate, privacy: .public) Hz / \(hwFormat.channelCount, privacy: .public) ch, tap=\(tapFrames, privacy: .public) frames, running=\(eng.isRunning, privacy: .public), vpio=\(eng.inputNode.isVoiceProcessingEnabled, privacy: .public)")
            emitEngineStateChanged()
        } catch {
            if retryAttempt == 0, Self.isRouteNotReadyError(error) {
                scheduleCaptureRetryOnQueue(clearManualBuffer: clearManualBuffer)
                return
            }
            emitEngineError("Audio capture failed: \(error.localizedDescription)")
        }
    }

    private static func isRouteNotReadyError(_ error: Error) -> Bool {
        let nsError = error as NSError
        return nsError.domain == "KhuuAudio" && nsError.code == routeNotReadyErrorCode
    }

    /// Schedules one bounded 150 ms retry on `audioQueue` for transient route settling.
    private func scheduleCaptureRetryOnQueue(clearManualBuffer: Bool) {
        let expectedGen = stateLock.withLockUnchecked { $0.captureGeneration }
        let item = DispatchWorkItem { [weak self] in
            guard let self else { return }
            guard let pending = self.captureRetryWorkItem, !pending.isCancelled else { return }
            self.captureRetryWorkItem = nil
            let stillCurrent = self.stateLock.withLockUnchecked { state -> Bool in
                state.captureGeneration == expectedGen
            }
            guard stillCurrent else { return }
            self.startCaptureOnQueue(clearManualBuffer: clearManualBuffer, retryAttempt: 1)
        }
        captureRetryWorkItem?.cancel()
        captureRetryWorkItem = item
        audioQueue.asyncAfter(deadline: .now() + .milliseconds(150), execute: item)
    }

    private func startMicModeProbeOnQueue() throws {
        let alreadyCapturing = stateLock.withLockUnchecked { $0.isCapturing }
        if alreadyCapturing { return }

        let eng = try ensureEnginePreparedOnQueue()
        let inputNode = eng.inputNode
        _ = try? KhuuObjCException.perform {
            inputNode.removeTap(onBus: 0)
        }

        let hwFormat = try KhuuObjCException.perform {
            inputNode.outputFormat(forBus: 0)
        }
        guard hwFormat.sampleRate > 0, hwFormat.channelCount > 0 else {
            throw NSError(
                domain: "KhuuAudio",
                code: 2,
                userInfo: [NSLocalizedDescriptionKey: "Microphone input format unavailable"]
            )
        }
        // Installed from non-MainActor LiveAudioEngine so Swift 6 does not assert MainActor on CoreAudio's IO thread.
        try KhuuObjCException.perform {
            inputNode.installTap(onBus: 0, bufferSize: 1024, format: nil) { _, _ in }
        }
        stateLock.withLockUnchecked { $0.isMicModeProbeActive = true }
    }

    private func stopMicModeProbeOnQueue() {
        let (shouldRemove, shouldTearDownEngine) = stateLock.withLockUnchecked { state -> (Bool, Bool) in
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
            _ = try? KhuuObjCException.perform {
                engine?.inputNode.removeTap(onBus: 0)
            }
        }
    }

    private func stopCaptureOnQueue() {
        captureRetryWorkItem?.cancel()
        captureRetryWorkItem = nil
        _ = try? KhuuObjCException.perform {
            engine?.inputNode.removeTap(onBus: 0)
        }
        ambientAnalyzer.reset()
        clearTapBufferPool()
        let nextGen = stateLock.withLockUnchecked { state -> UInt64 in
            state.isCapturing = false
            state.isMicModeProbeActive = false
            state.captureGeneration &+= 1
            state.pendingCaptureSamples.removeAll(keepingCapacity: false)
            return state.captureGeneration
        }
        resetSimultaneousDuckingOnQueue()
        dspQueue.async { [weak self] in
            guard let self else { return }
            self.continuousClosedGateSilenceMs = 0
            self.isIdleSilencePaused = false
            guard self.activeDspGeneration < nextGen else { return }
            self.captureConverter = nil
            self.captureTargetFormat = nil
        }
    }

    private func stopAllOnQueue() {
        ambientAnalyzer.reset()
        clearTapBufferPool()
        captureRetryWorkItem?.cancel()
        captureRetryWorkItem = nil
        let nextGen = stateLock.withLockUnchecked { state -> UInt64 in
            state.isCapturing = false
            state.isMicModeProbeActive = false
            _ = self.clearModelRespondingLocked(&state)
            state.captureGeneration &+= 1
            state.pendingCaptureSamples.removeAll(keepingCapacity: false)
            return state.captureGeneration
        }
        dspQueue.async { [weak self] in
            guard let self else { return }
            self.continuousClosedGateSilenceMs = 0
            self.isIdleSilencePaused = false
            guard self.activeDspGeneration < nextGen else { return }
            self.captureConverter = nil
            self.captureTargetFormat = nil
        }
        teardownEngineGraphOnQueue(preserveTurnAudio: false)
    }

    // MARK: - Capture Tap & Serial DSP Pipeline

    /// Runs on CoreAudio's real-time audio tap thread: bail out immediately if muted/stale,
    /// copy raw PCM bytes only, and offload all resampling/DSP/encoding/callbacks to `dspQueue`.
    private func handleInputTapBuffer(_ inputBuffer: AVAudioPCMBuffer, generation: UInt64) {
        guard inputBuffer.frameLength > 0 else { return }

        let accepted = stateLock.withLockUnchecked { state -> Bool in
            guard !state.isMuted,
                  state.isCapturing,
                  state.captureGeneration == generation else {
                return false
            }
            guard state.dspInFlight < Self.maxDspInFlight else {
                state.tapDropCount += 1
                return false
            }
            state.dspInFlight += 1
            return true
        }
        guard accepted else { return }

        // The format-keyed pool is the fast path: the tap's delivered format/size can differ from
        // the node's format sampled when the pool was prepared (VPIO renegotiation, advisory
        // bufferSize, route changes). Never drop audio on a mismatch — allocate a matching
        // buffer off-pool and recycle it into the format-keyed pool for subsequent callbacks.
        let pooled = acquireTapBuffer(for: inputBuffer)
        let copy: AVAudioPCMBuffer
        if let pooled {
            copy = pooled
        } else {
            stateLock.withLockUnchecked { $0.tapBufferPoolFallbackAllocationCount += 1 }
            guard let fresh = AVAudioPCMBuffer(
                pcmFormat: inputBuffer.format,
                frameCapacity: inputBuffer.frameLength
            ) else {
                stateLock.withLockUnchecked { $0.dspInFlight = max(0, $0.dspInFlight - 1) }
                return
            }
            copy = fresh
        }
        copy.frameLength = inputBuffer.frameLength
        let srcList = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: inputBuffer.audioBufferList))
        let dstList = UnsafeMutableAudioBufferListPointer(copy.mutableAudioBufferList)
        guard srcList.count == dstList.count else {
            recycleTapBuffer(copy)
            stateLock.withLockUnchecked { $0.dspInFlight = max(0, $0.dspInFlight - 1) }
            return
        }
        for i in 0..<srcList.count {
            guard let srcData = srcList[i].mData, let dstData = dstList[i].mData else { continue }
            let srcBytes = Int(srcList[i].mDataByteSize)
            // Pooled buffers may carry mDataByteSize metadata from a previous (shorter) frame;
            // derive bytes-per-frame from the delivered source and bound by frameCapacity instead.
            let bytesPerFrame = srcBytes / max(1, Int(inputBuffer.frameLength))
            let dstCapacityBytes = Int(copy.frameCapacity) * max(1, bytesPerFrame)
            let byteCount = min(srcBytes, dstCapacityBytes)
            if byteCount > 0 {
                memcpy(dstData, srcData, byteCount)
                dstList[i].mDataByteSize = UInt32(byteCount)
            }
        }

        let box = SendableAudioBox(value: copy)
        dspQueue.async { [weak self] in
            guard let self else { return }
            defer {
                self.stateLock.withLockUnchecked { $0.dspInFlight = max(0, $0.dspInFlight - 1) }
                self.recycleTapBuffer(box.value)
            }
            self.processCopiedInputBufferOnDspQueue(box.value, generation: generation)
        }
    }

    private func formatsMatch(_ a: AVAudioFormat, _ b: AVAudioFormat) -> Bool {
        a.sampleRate == b.sampleRate
            && a.channelCount == b.channelCount
            && a.commonFormat == b.commonFormat
            && a.isInterleaved == b.isInterleaved
    }

    /// Builds an `AVAudioConverter` that maps any multichannel voice-processing input down to
    /// the single processed-voice channel. Without an explicit channel map, VPIO's discrete
    /// multichannel layout can convert to silence without reporting an error.
    static func makeAudioConverter(from inputFormat: AVAudioFormat, to outputFormat: AVAudioFormat) -> AVAudioConverter? {
        guard let converter = AVAudioConverter(from: inputFormat, to: outputFormat) else { return nil }
        if inputFormat.channelCount > 1, outputFormat.channelCount == 1 {
            converter.channelMap = [0]
        }
        return converter
    }

    private func cachedSilenceBase64OnDspQueue(sampleCount: Int) -> String {
        if let cached = silenceBase64Cache[sampleCount] {
            return cached
        }
        let generated = PCMCodec.silenceBase64(sampleCount: sampleCount)
        if silenceBase64Cache.count > 8 {
            silenceBase64Cache.removeAll(keepingCapacity: true)
        }
        silenceBase64Cache[sampleCount] = generated
        return generated
    }

    private func shouldEmitUIUpdateOnDspQueue(
        nowMs: Double,
        gateOpen: Bool,
        shielded: Bool,
        shieldReason: EchoShieldReason,
        isAmbientNoisy: Bool
    ) -> Bool {
        meterThrottle.shouldEmit(
            nowMs: nowMs,
            gateOpen: gateOpen,
            shielded: shielded,
            shieldReason: shieldReason,
            isAmbientNoisy: isAmbientNoisy
        )
    }

    /// True when playback cannot acoustically leak into the microphone on this route:
    /// isolated earbuds/headphones, Shared AirPods stereo pan-split, or DualRoute with no
    /// speaker-lane playback. No active earbud buffer precondition: `modelResponding` can flip
    /// true from simultaneous `outputTranscript` streaming before the first PCM buffer arrives.
    internal static func isEarbudOnlyPlaybackMode(
        config: AudioCaptureConfig,
        activeSpeakerAudibleBuffers: Int,
        activeEarbudBuffers _: Int
    ) -> Bool {
        config.headsetOutputIsolated
            || config.stereoEarbudSplitActive
            || (config.dualRouteSplitActive && activeSpeakerAudibleBuffers == 0)
    }

    /// Advances the smooth speakerphone ducking envelope on dspQueue and applies the gain only
    /// to `speakerPlayerNode` / `bothPlayerNode` on audioQueue. Never touches mixer volumes.
    private func stepSimultaneousDuckingOnDspQueue(
        config: AudioCaptureConfig,
        shouldDuck: Bool
    ) {
        let nextDuck = duckEnvelope.step(
            shouldDuck: shouldDuck,
            targetDuckGain: config.simultaneousSpeakerDuckGain,
            frameMs: 20
        )
        let stereoEarbudSplit = config.stereoEarbudSplitActive
        let headsetOutputIsolated = config.headsetOutputIsolated
        audioQueue.async { [weak self] in
            guard let self else { return }
            guard abs(self.lastAppliedPlayerDuck - nextDuck) >= 0.015 else { return }
            self.lastAppliedPlayerDuck = nextDuck
            _ = try? KhuuObjCException.perform {
                self.speakerPlayerNode?.volume = nextDuck
                if !stereoEarbudSplit && !headsetOutputIsolated {
                    self.bothPlayerNode?.volume = nextDuck
                } else {
                    // Isolated earbud routes never duck; restore any gain left from speakerphone.
                    self.bothPlayerNode?.volume = 1.0
                }
            }
        }
    }

    /// Must run on audioQueue. Restores player-node volumes and resets the dsp-owned envelope.
    private func resetSimultaneousDuckingOnQueue() {
        lastAppliedPlayerDuck = 1.0
        _ = try? KhuuObjCException.perform {
            speakerPlayerNode?.volume = 1.0
            bothPlayerNode?.volume = 1.0
        }
        dspQueue.async { [weak self] in
            self?.duckEnvelope.reset()
        }
    }

    private func processCopiedInputBufferOnDspQueue(_ inputBuffer: AVAudioPCMBuffer, generation: UInt64) {
        guard generation == activeDspGeneration,
              let targetFormat = captureTargetFormat else {
            return
        }
        let converter: AVAudioConverter
        if let existing = captureConverter, formatsMatch(inputBuffer.format, existing.inputFormat) {
            converter = existing
        } else if let rebuilt = Self.makeAudioConverter(from: inputBuffer.format, to: targetFormat) {
            // Rebuild lazily when Bluetooth SCO / route changes alter the hardware rate mid-call.
            captureConverter = rebuilt
            converter = rebuilt
            Self.logger.info("Capture converter rebuilt for input format \(inputBuffer.format.sampleRate, privacy: .public) Hz / \(inputBuffer.format.channelCount, privacy: .public) ch")
        } else {
            return
        }

        let stillActive = stateLock.withLockUnchecked { state in
            !state.isMuted && state.isCapturing && state.captureGeneration == generation
        }
        guard stillActive else { return }

        let ratio = targetFormat.sampleRate / max(1.0, inputBuffer.format.sampleRate)
        let capacity = AVAudioFrameCount(max(64, Int(ceil(Double(inputBuffer.frameLength) * ratio)) + 32))
        guard let outputBuffer = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: capacity) else { return }

        let supplied = OSAllocatedUnfairLock(initialState: false)
        let inputBox = AudioBufferTransferBox(inputBuffer)
        var convertError: NSError?
        let status = converter.convert(to: outputBuffer, error: &convertError) { _, outStatus in
            let alreadySupplied = supplied.withLock { flag -> Bool in
                if flag { return true }
                flag = true
                return false
            }
            if alreadySupplied {
                outStatus.pointee = .noDataNow
                return nil
            }
            outStatus.pointee = .haveData
            return inputBox.buffer
        }

        guard status != .error, convertError == nil, outputBuffer.frameLength > 0,
              let channelPtr = outputBuffer.floatChannelData?[0] else { return }

        let count = Int(outputBuffer.frameLength)
        var samples = Array(UnsafeBufferPointer(start: channelPtr, count: count))
        // High-pass filtering runs on dspQueue outside stateLock; only the small append is locked.
        captureHighPassFilter.processInPlace(&samples)
        let (shouldProceed, soundAnalysisOn) = stateLock.withLockUnchecked { state -> (Bool, Bool) in
            guard !state.isMuted, state.isCapturing, state.captureGeneration == generation else {
                return (false, false)
            }
            state.pendingCaptureSamples.append(contentsOf: samples)
            return (true, state.config.ambientSoundAnalysisEnabled)
        }
        guard shouldProceed else { return }

        if soundAnalysisOn {
            ambientAnalyzer.submitBuffer(outputBuffer)
        }

        processQueuedCaptureFramesOnDspQueue(generation: generation)
    }

    private func processQueuedCaptureFramesOnDspQueue(generation: UInt64) {
        while true {
            let extracted: (
                [Float], Int, AudioCaptureConfig, Double, Bool, Double, Int, Int, Bool, Double, Double, Double, Double
            )? = stateLock.withLockUnchecked { state in
                guard !state.isMuted, state.isCapturing, state.captureGeneration == generation else { return nil }
                let frameSize = max(160, (state.captureSampleRate * 20) / 1000)
                guard state.pendingCaptureSamples.count >= frameSize else { return nil }
                let slice = Array(state.pendingCaptureSamples.prefix(frameSize))
                state.pendingCaptureSamples.removeFirst(frameSize)
                // Treat a lane that is holding a turn (including the short drain grace while TTS
                // chunks are still streaming) as audible, so jittery delivery does not flap the
                // echo shield / speech gate between chunks.
                let speakerAudibleBuffers = max(
                    state.speakerLane.activeBuffers + state.bothLane.activeBuffers,
                    (state.speakerLane.isActive || state.bothLane.isActive) ? 1 : 0
                )
                let earbudAudibleBuffers = max(
                    state.earbudLane.activeBuffers,
                    state.earbudLane.isActive ? 1 : 0
                )
                let resolvedSpeakerBuffers: Int
                let resolvedEarbudBuffers: Int
                if state.config.stereoEarbudSplitActive {
                    // Both pan-split lanes play into earbuds, never the built-in speaker.
                    resolvedSpeakerBuffers = 0
                    resolvedEarbudBuffers = max(speakerAudibleBuffers, earbudAudibleBuffers)
                } else {
                    resolvedSpeakerBuffers = speakerAudibleBuffers
                    resolvedEarbudBuffers = earbudAudibleBuffers
                }
                return (
                    slice,
                    state.captureSampleRate,
                    state.config,
                    state.audioMeter.noiseFloor,
                    state.modelResponding,
                    state.modelRespondingAtMs,
                    resolvedSpeakerBuffers,
                    resolvedEarbudBuffers,
                    state.isExternalPlaying,
                    state.playbackEndedAtMs,
                    state.externalPlaybackEndedAtMs,
                    state.forcedHoldUntilMs,
                    state.postPlaybackGateUntilMs
                )
            }

            guard let (
                frame,
                sampleRate,
                config,
                currentFloor,
                modelResponding,
                modelRespondingAtMs,
                activeSpeakerAudibleBuffers,
                activeEarbudBuffers,
                isExternalPlaying,
                playbackEndedAtMs,
                externalPlaybackEndedAtMs,
                forcedHoldUntilMs,
                postPlaybackGateUntilMs
            ) = extracted else {
                break
            }

            let nowMs = Self.monotonicNowMs()
            let postPlaybackHoldRemainingMs = !config.fullDuplex
                ? max(0, postPlaybackGateUntilMs - nowMs)
                : 0
            let effectiveForcedHoldUntilMs = max(
                forcedHoldUntilMs,
                postPlaybackHoldRemainingMs > 0 ? nowMs + postPlaybackHoldRemainingMs : 0
            )
            let encoded = PCMCodec.encodeFloat32ToInt16Base64WithMetrics(frame)
            let frameRms = Double(encoded.rms)
            let silence = cachedSilenceBase64OnDspQueue(sampleCount: frame.count)
            let levelNorm = LiveAudioLevel.normalizedLevel(rms: frameRms)
            let speakerAudioPlaying = activeSpeakerAudibleBuffers > 0
            let playbackActiveNow = speakerAudioPlaying || isExternalPlaying

            if config.turnMode == "manual" {
                stepSimultaneousDuckingOnDspQueue(config: config, shouldDuck: false)
                let (updatedFloor, clippingRatio) = stateLock.withLockUnchecked { state -> (Double, Double) in
                    let meter = state.audioMeter.update(
                        frameRms: frameRms,
                        sampleCount: frame.count,
                        clippedSamples: encoded.clippedSamples,
                        freezeNoiseFloor: playbackActiveNow
                    )
                    let maxBytes = sampleRate * 2 * 60
                    if state.manualCapturePCM.count + encoded.pcm16Data.count <= maxBytes {
                        state.manualCapturePCM.append(encoded.pcm16Data)
                    }
                    return meter
                }

                ambientAnalyzer.updateNoiseFloor(updatedFloor)
                let ambientSnap = config.ambientSoundAnalysisEnabled
                    ? ambientAnalyzer.currentSnapshot(nowMs: nowMs)
                    : .neutral
                let updateUI = shouldEmitUIUpdateOnDspQueue(
                    nowMs: nowMs,
                    gateOpen: true,
                    shielded: false,
                    shieldReason: .open,
                    isAmbientNoisy: ambientSnap.isAmbientNoisy
                )

                emitCaptureFrame(
                    CaptureFrameEvent(
                        framesBase64: [encoded.base64],
                        sampleRate: sampleRate,
                        frameRms: frameRms,
                        noiseFloor: updatedFloor,
                        gateOpen: true,
                        shielded: false,
                        shieldReason: .open,
                        peak: encoded.peak,
                        clippedSamples: encoded.clippedSamples,
                        clippingRatio: clippingRatio,
                        levelNormalized: levelNorm,
                        speechConfidence: ambientSnap.speechConfidence,
                        rejectedNoiseConfidence: ambientSnap.rejectedNoiseConfidence,
                        isAmbientNoisy: ambientSnap.isAmbientNoisy,
                        shouldUpdateUI: updateUI
                    ),
                    generation: generation
                )
                continue
            }

            // Evaluate Echo Shield BEFORE adapting noiseFloor so speaker playback cannot poison noiseFloor upward.
            // Isolated earbud routes (Shared AirPods, Headset / AirPods, DualRoute earbuds-only) never leak
            // into the built-in mic even when simultaneous `outputTranscript` flips modelResponding first.
            let earbudOnlyMode = Self.isEarbudOnlyPlaybackMode(
                config: config,
                activeSpeakerAudibleBuffers: activeSpeakerAudibleBuffers,
                activeEarbudBuffers: activeEarbudBuffers
            )
            let shieldDecision = echoShield.evaluate(
                EchoShieldInput(
                    nowMs: nowMs,
                    turnMode: config.turnMode,
                    voiceOutputMuted: config.voiceOutputMuted || earbudOnlyMode,
                    modelResponding: earbudOnlyMode ? false : modelResponding,
                    modelRespondingAtMs: modelRespondingAtMs,
                    activeLiveSourcesCount: activeSpeakerAudibleBuffers,
                    isExternalPlaybackActive: isExternalPlaying,
                    playbackEndedAtMs: playbackEndedAtMs,
                    forcedHoldUntilMs: effectiveForcedHoldUntilMs,
                    frameRms: frameRms,
                    noiseFloor: currentFloor,
                    frameDurationMs: 20,
                    fullDuplex: config.fullDuplex,
                    externalPlaybackEndedAtMs: externalPlaybackEndedAtMs
                )
            )

            let ambientSnap = config.ambientSoundAnalysisEnabled
                ? ambientAnalyzer.currentSnapshot(nowMs: nowMs)
                : .neutral
            let isLikelySpeech = speechGate.isGateOpen
                || (config.neuralVadEnabled && ambientSnap.isProcessorSpeech)
            let freezeNoiseFloor = shieldDecision.shielded || playbackActiveNow
            let (updatedFloor, clippingRatio) = stateLock.withLockUnchecked { state -> (Double, Double) in
                state.audioMeter.update(
                    frameRms: frameRms,
                    sampleCount: frame.count,
                    clippedSamples: encoded.clippedSamples,
                    freezeNoiseFloor: freezeNoiseFloor,
                    isSpeech: isLikelySpeech
                )
            }

            ambientAnalyzer.updateNoiseFloor(updatedFloor)

            if shieldDecision.shielded {
                speechGate.onShielded()
                stepSimultaneousDuckingOnDspQueue(config: config, shouldDuck: false)
                continuousClosedGateSilenceMs = 0
                isIdleSilencePaused = false
                let updateUI = shouldEmitUIUpdateOnDspQueue(
                    nowMs: nowMs,
                    gateOpen: false,
                    shielded: true,
                    shieldReason: shieldDecision.reason,
                    isAmbientNoisy: ambientSnap.isAmbientNoisy
                )
                emitCaptureFrame(
                    CaptureFrameEvent(
                        framesBase64: [silence],
                        sampleRate: sampleRate,
                        frameRms: frameRms,
                        noiseFloor: updatedFloor,
                        gateOpen: false,
                        shielded: true,
                        shieldReason: shieldDecision.reason,
                        peak: encoded.peak,
                        clippedSamples: encoded.clippedSamples,
                        clippingRatio: clippingRatio,
                        levelNormalized: 0,
                        speechConfidence: ambientSnap.speechConfidence,
                        rejectedNoiseConfidence: ambientSnap.rejectedNoiseConfidence,
                        isAmbientNoisy: ambientSnap.isAmbientNoisy,
                        shouldUpdateUI: updateUI
                    ),
                    generation: generation
                )
                continue
            }

            let gateResult = speechGate.evaluateFrame(
                SpeechGateFrameInput(
                    pcmBase64: encoded.base64,
                    silenceBase64: silence,
                    samplesLength: frame.count,
                    frameRms: frameRms,
                    noiseFloor: updatedFloor,
                    isProcessorSpeech: config.neuralVadEnabled ? ambientSnap.isProcessorSpeech : false,
                    isRejectedNoise: config.neuralVadEnabled ? ambientSnap.isRejectedNoise : false,
                    playbackActive: playbackActiveNow,
                    simultaneousMode: config.simultaneousSpeech,
                    nowMs: nowMs,
                    frameDurationMs: 20,
                    sampleRate: Double(sampleRate),
                    whisperSafe: config.whisperSafe,
                    aecConfirmedOn: config.aecConfirmedOn,
                    coalescePreRoll: true,
                    applyBoundaryFade: true,
                    config: config.speechGateConfig
                )
            )
            let shouldDuckSimultaneous = config.simultaneousSpeech
                && speakerAudioPlaying
                && gateResult.gateOpen
                && !earbudOnlyMode
            stepSimultaneousDuckingOnDspQueue(config: config, shouldDuck: shouldDuckSimultaneous)

            let modelOrPlaybackActive = modelResponding || playbackActiveNow
            if gateResult.gateOpen || modelOrPlaybackActive {
                continuousClosedGateSilenceMs = 0
                isIdleSilencePaused = false
            }

            let idlePauseEligible = config.turnMode == "auto"
                && config.isSonioxIdlePauseEligible
                && config.idleSilencePauseMs > 0
            var framesToSend = gateResult.framesToSend
            if !gateResult.gateOpen && !modelOrPlaybackActive {
                if idlePauseEligible {
                    continuousClosedGateSilenceMs += 20
                    if continuousClosedGateSilenceMs >= config.idleSilencePauseMs {
                        isIdleSilencePaused = true
                    }
                    if isIdleSilencePaused {
                        framesToSend = []
                    }
                } else {
                    continuousClosedGateSilenceMs = 0
                    isIdleSilencePaused = false
                }
            }

            let updateUI = shouldEmitUIUpdateOnDspQueue(
                nowMs: nowMs,
                gateOpen: gateResult.gateOpen,
                shielded: false,
                shieldReason: .open,
                isAmbientNoisy: ambientSnap.isAmbientNoisy
            )

            emitCaptureFrame(
                CaptureFrameEvent(
                    framesBase64: framesToSend,
                    sampleRate: sampleRate,
                    frameRms: frameRms,
                    noiseFloor: updatedFloor,
                    gateOpen: gateResult.gateOpen,
                    shielded: false,
                    shieldReason: .open,
                    peak: encoded.peak,
                    clippedSamples: encoded.clippedSamples,
                    clippingRatio: clippingRatio,
                    levelNormalized: LiveAudioLevel.gateLevel(rms: frameRms, gateOpen: gateResult.gateOpen),
                    speechConfidence: ambientSnap.speechConfidence,
                    rejectedNoiseConfidence: ambientSnap.rejectedNoiseConfidence,
                    isAmbientNoisy: ambientSnap.isAmbientNoisy,
                    shouldUpdateUI: updateUI
                ),
                generation: generation
            )
        }
    }

    // MARK: - Live 24 kHz Streaming Playback (Speaker, Earbud, and Center/Both Buses)

    private func laneState(in state: inout EngineState, for kind: PlaybackLaneKind) -> PlaybackLaneState {
        switch kind {
        case .speaker: return state.speakerLane
        case .earbud: return state.earbudLane
        case .both: return state.bothLane
        }
    }

    private func setLaneState(_ lane: PlaybackLaneState, in state: inout EngineState, for kind: PlaybackLaneKind) {
        switch kind {
        case .speaker: state.speakerLane = lane
        case .earbud: state.earbudLane = lane
        case .both: state.bothLane = lane
        }
    }

    private func playerNode(for kind: PlaybackLaneKind) -> AVAudioPlayerNode? {
        switch kind {
        case .speaker: return speakerPlayerNode
        case .earbud: return earbudPlayerNode
        case .both: return bothPlayerNode
        }
    }

    private func flushWorkItem(for kind: PlaybackLaneKind) -> DispatchWorkItem? {
        switch kind {
        case .speaker: return speakerFlushWorkItem
        case .earbud: return earbudFlushWorkItem
        case .both: return bothFlushWorkItem
        }
    }

    private func setFlushWorkItem(_ item: DispatchWorkItem?, for kind: PlaybackLaneKind) {
        switch kind {
        case .speaker: speakerFlushWorkItem = item
        case .earbud: earbudFlushWorkItem = item
        case .both: bothFlushWorkItem = item
        }
    }

    private static func enforceCapturedTurnPCMBounds(_ state: inout EngineState) {
        var totalBytes = state.capturedTurnPCM24k.values.reduce(0) { $0 + $1.count }
        while state.capturedTurnOrder.count > maxCapturedTurnCount || totalBytes > maxCapturedTurnTotalBytes {
            let oldest = state.capturedTurnOrder.removeFirst()
            totalBytes -= state.capturedTurnPCM24k.removeValue(forKey: oldest)?.count ?? 0
        }
    }

    private func enqueueLivePCM24kOnQueue(_ rawPCM16: Data, turnId: Int, bus: AudioOutputBus) {
        // Complete any in-flight barge-in fade before accepting fresh TTS audio so stale
        // playback cannot be stopped after the new turn has been scheduled.
        if pendingBargeFlushWorkItem != nil || pendingBargeFlushMixer != nil {
            finishPendingBargeFlushOnQueue()
        }
        // Fresh TTS audio arrives: immediately disarm any stale post-playback echo deadline
        // under the same lock that guards the playback ring/lane buffers. Also refresh the
        // model-responding deadline so streaming audio keeps the lane alive.
        let nowMs = currentMonotonicNowMs()
        let playbackEndedAtMs = stateLock.withLockUnchecked { state -> Double in
            let ended = state.playbackEndedAtMs
            state.postPlaybackGateUntilMs = 0
            if state.modelResponding {
                state.modelRespondingAtMs = nowMs
                state.modelRespondingDeadlineMs = nowMs + self.modelRespondingTimeoutMs
            }
            return ended
        }
        echoShield.disarmPostPlaybackGate(playbackEndedAtMs: playbackEndedAtMs)
        do {
            _ = try ensureEnginePreparedOnQueue()
        } catch {
            emitEngineError("Playback engine error: \(error.localizedDescription)")
            return
        }

        let (splitReady, targetKind): (Bool, PlaybackLaneKind) = stateLock.withLockUnchecked { state in
            let ready = state.config.stereoEarbudSplitActive
                || (state.config.dualRouteSplitActive
                    && state.config.dualRouteTopology.supportsIndependentSplit
                    && state.dualRouteChannelMapApplied)
            guard ready else {
                return (false, .speaker)
            }
            switch bus {
            case .speakerOnly: return (true, .speaker)
            case .earbudsOnly: return (true, .earbud)
            case .defaultBus: return (true, .both)
            }
        }
        _ = splitReady

        let samplesAdded = rawPCM16.count / 2
        let (shouldFlushNow, cushionMs) = stateLock.withLockUnchecked { state -> (Bool, Double) in
            // Record 24 kHz PCM in-place (avoiding O(N^2) COW copies) for instant local replay / slow mode.
            if turnId >= 0 {
                let currentLen = state.capturedTurnPCM24k[turnId]?.count ?? 0
                if currentLen + rawPCM16.count <= Self.maxCapturedTurnPCMBytesPerTurn {
                    state.capturedTurnPCM24k[turnId, default: Data()].append(rawPCM16)
                    // Move the most recently appended turn to the MRU end so eviction is true LRU.
                    if let existingIdx = state.capturedTurnOrder.firstIndex(of: turnId) {
                        state.capturedTurnOrder.remove(at: existingIdx)
                    }
                    state.capturedTurnOrder.append(turnId)
                    Self.enforceCapturedTurnPCMBounds(&state)
                }
            }

            var lane = self.laneState(in: &state, for: targetKind)
            lane.pendingChunks.append(rawPCM16)
            lane.pendingSamples += samplesAdded
            self.setLaneState(lane, in: &state, for: targetKind)

            let cushion = state.config.playbackFirstBurstCushionMs
            if lane.turnActive {
                return (true, cushion)
            }
            let minSamples = Int(round((cushion / 1000.0) * 24_000.0))
            return (lane.pendingSamples >= max(480, minSamples), cushion)
        }

        if shouldFlushNow {
            flushWorkItem(for: targetKind)?.cancel()
            setFlushWorkItem(nil, for: targetKind)
            schedulePendingLaneBuffersOnQueue(kind: targetKind)
        } else if flushWorkItem(for: targetKind) == nil {
            let item = DispatchWorkItem { [weak self] in
                self?.setFlushWorkItem(nil, for: targetKind)
                self?.schedulePendingLaneBuffersOnQueue(kind: targetKind)
            }
            setFlushWorkItem(item, for: targetKind)
            audioQueue.asyncAfter(deadline: .now() + .milliseconds(Int(max(60, cushionMs))), execute: item)
        }
    }

    private func schedulePendingLaneBuffersOnQueue(kind: PlaybackLaneKind) {
        do {
            let eng = try ensureEnginePreparedOnQueue()
            guard eng.isRunning else { return }
        } catch {
            emitEngineError("Playback engine error: \(error.localizedDescription)")
            return
        }
        guard let player = playerNode(for: kind),
              let format = livePlaybackFormat else { return }

        struct ExtractedBurst {
            let payload: Data
            let sampleCount: Int
            let rampTotalSamples: Int
            let appliedRampBefore: Int
            let wasAlreadyActive: Bool
            let hwTailMs: Int
            let underruns: Int
            let expectedGeneration: UInt64
        }

        let burst: ExtractedBurst? = stateLock.withLockUnchecked { state in
            var lane = self.laneState(in: &state, for: kind)
            guard !lane.pendingChunks.isEmpty else { return nil }

            let totalBytes = (lane.oddByteRemainder == nil ? 0 : 1) + lane.pendingChunks.reduce(0) { $0 + $1.count }
            guard totalBytes >= 2 else {
                // Only 1 odd byte available so far; preserve remainder without latching turnActive = true.
                if let chunk = lane.pendingChunks.first, let singleByte = chunk.first {
                    lane.oddByteRemainder = singleByte
                }
                lane.pendingChunks.removeAll(keepingCapacity: true)
                lane.pendingSamples = 0
                self.setLaneState(lane, in: &state, for: kind)
                return nil
            }

            var combined = Data(capacity: totalBytes)
            if let rem = lane.oddByteRemainder {
                combined.append(rem)
                lane.oddByteRemainder = nil
            }
            for chunk in lane.pendingChunks {
                combined.append(chunk)
            }
            lane.pendingChunks.removeAll(keepingCapacity: true)
            lane.pendingSamples = 0

            let evenBytes = combined.count - (combined.count % 2)
            if combined.count > evenBytes, let trailing = combined.last {
                lane.oddByteRemainder = trailing
                combined = combined.prefix(evenBytes)
            }

            let sampleCount = evenBytes / 2
            guard sampleCount > 0 else {
                self.setLaneState(lane, in: &state, for: kind)
                return nil
            }

            let wasActive = lane.turnActive
            let applied = lane.rampSamplesApplied
            lane.turnActive = true
            let gen = lane.generation
            self.setLaneState(lane, in: &state, for: kind)

            let rampTotal = Int(round((state.config.ttsOnsetRampMs / 1000.0) * 24_000.0))
            return ExtractedBurst(
                payload: combined,
                sampleCount: sampleCount,
                rampTotalSamples: max(0, rampTotal),
                appliedRampBefore: applied,
                wasAlreadyActive: wasActive,
                hwTailMs: state.config.hardwareTailMs,
                underruns: state.playbackUnderrunCount,
                expectedGeneration: gen
            )
        }

        let rollbackExtractedBurst: (UInt64, Bool) -> Void = { expectedGeneration, wasAlreadyActive in
            self.stateLock.withLockUnchecked { state in
                var lane = self.laneState(in: &state, for: kind)
                guard lane.generation == expectedGeneration else { return }
                lane.turnActive = wasAlreadyActive
                self.setLaneState(lane, in: &state, for: kind)
            }
        }

        guard let burst else { return }
        guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(burst.sampleCount)),
              let outPtr = buffer.floatChannelData?[0] else {
            // Extraction already consumed pendingChunks and set turnActive; roll back so a
            // transient allocation failure cannot wedge the lane/speaker echo shield forever.
            rollbackExtractedBurst(burst.expectedGeneration, burst.wasAlreadyActive)
            return
        }

        buffer.frameLength = AVAudioFrameCount(burst.sampleCount)
        var rampApplied = burst.appliedRampBefore
        let inv: Float = 1.0 / 32768.0

        burst.payload.withUnsafeBytes { rawBuf in
            for i in 0..<burst.sampleCount {
                let rawSample = rawBuf.loadUnaligned(fromByteOffset: i * 2, as: Int16.self)
                var sample = Float(Int16(littleEndian: rawSample)) * inv
                if burst.rampTotalSamples > 0 && rampApplied < burst.rampTotalSamples {
                    let progress = Double(rampApplied) / Double(burst.rampTotalSamples)
                    let gain = Float(0.5 * (1.0 - cos(Double.pi * progress)))
                    sample *= gain
                    rampApplied += 1
                }
                outPtr[i] = tanh(sample * 0.95)
            }
        }

        guard let runningEngine = engine, runningEngine.isRunning else {
            rollbackExtractedBurst(burst.expectedGeneration, burst.wasAlreadyActive)
            return
        }
        let (committed, speakerAudible): (Bool, Bool) = stateLock.withLockUnchecked { state -> (Bool, Bool) in
            var lane = self.laneState(in: &state, for: kind)
            guard lane.generation == burst.expectedGeneration else { return (false, false) }
            lane.rampSamplesApplied = rampApplied
            lane.activeBuffers += 1
            self.setLaneState(lane, in: &state, for: kind)
            // Shared AirPods routes both pan-split lanes to earbuds (no built-in speaker output).
            return (true, kind != .earbud && !state.config.stereoEarbudSplitActive)
        }
        guard committed else { return }

        if !burst.wasAlreadyActive {
            emitPlaybackState(
                PlaybackStateEvent(
                    isPlaying: true,
                    isSpeakerAudible: speakerAudible,
                    remainingMs: Int(round((Double(burst.sampleCount) / 24_000.0) * 1000.0)),
                    hardwareTailMs: burst.hwTailMs,
                    underrunCount: burst.underruns
                )
            )
        }

        if !player.isPlaying, let liveEngine = engine, liveEngine.isRunning {
            player.play()
        }

        let expectedGen = burst.expectedGeneration
        player.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
            guard let self else { return }
            let nowMs = Self.monotonicNowMs()
            let deadlineNowMs = self.currentMonotonicNowMs()
            let outcome: BufferCompletionOutcome? = self.stateLock.withLockUnchecked { state in
                var lane = self.laneState(in: &state, for: kind)
                guard lane.generation == expectedGen else { return nil }
                lane.activeBuffers = max(0, lane.activeBuffers - 1)
                let drained = lane.activeBuffers == 0 && lane.pendingChunks.isEmpty
                var laneEnded = false
                var deferredDrain = false
                var drainToken: UInt64 = 0
                var expiredModelResponding = false
                if drained {
                    // A stale modelResponding flag must not defer lane drain forever: expire it
                    // when the deadline elapsed and no other playback buffers remain pending.
                    expiredModelResponding = self.expireModelRespondingIfDeadlineElapsedLocked(
                        &state,
                        nowMs: deadlineNowMs,
                        ignoring: kind
                    )
                    if state.modelResponding {
                        // Keep the lane "active" for a short grace period after playback drains
                        // while the model is still streaming. Jittery network delivery otherwise
                        // flips playback state / echo shield / speech gate on every chunk gap.
                        state.playbackUnderrunCount += 1
                        lane.drainToken &+= 1
                        drainToken = lane.drainToken
                        deferredDrain = true
                    } else {
                        laneEnded = true
                        lane.turnActive = false
                        lane.rampSamplesApplied = 0
                        lane.oddByteRemainder = nil
                        if kind != .earbud && !state.config.stereoEarbudSplitActive {
                            // Let AdaptiveEchoShield's playbackEndedAt decay handle post-playback
                            // protection; arming a second postPlaybackGate on top double-stacked
                            // hardwareTailMs + gate + decayMax.
                            state.playbackEndedAtMs = nowMs + Double(state.config.hardwareTailMs)
                        }
                    }
                }
                self.setLaneState(lane, in: &state, for: kind)

                let speakerAudibleActive = !state.config.stereoEarbudSplitActive
                    && (state.speakerLane.activeBuffers > 0
                        || !state.speakerLane.pendingChunks.isEmpty
                        || state.speakerLane.turnActive
                        || state.bothLane.activeBuffers > 0
                        || !state.bothLane.pendingChunks.isEmpty
                        || state.bothLane.turnActive)
                let earbudActive = state.earbudLane.activeBuffers > 0
                    || !state.earbudLane.pendingChunks.isEmpty
                    || state.earbudLane.turnActive
                    || (state.config.stereoEarbudSplitActive
                        && (state.speakerLane.isActive || state.bothLane.isActive))
                return BufferCompletionOutcome(
                    laneEnded: laneEnded,
                    deferredDrain: deferredDrain,
                    drainToken: drainToken,
                    anyPlaying: speakerAudibleActive || earbudActive,
                    speakerStillPlaying: speakerAudibleActive,
                    tailMs: state.config.hardwareTailMs,
                    underruns: state.playbackUnderrunCount,
                    expiredModelResponding: expiredModelResponding
                )
            }
            guard let outcome else { return }
            if outcome.expiredModelResponding {
                self.emitEngineStateChanged()
            }
            if outcome.deferredDrain {
                self.scheduleLaneDrainGraceFinalize(
                    kind: kind,
                    expectedGeneration: expectedGen,
                    drainToken: outcome.drainToken
                )
            } else if outcome.laneEnded {
                self.emitPlaybackState(
                    PlaybackStateEvent(
                        isPlaying: outcome.anyPlaying,
                        isSpeakerAudible: outcome.speakerStillPlaying,
                        remainingMs: 0,
                        hardwareTailMs: outcome.tailMs,
                        underrunCount: outcome.underruns
                    )
                )
            }
        }
    }

    private static let playbackDrainGraceMs: Double = 220.0

    private func scheduleLaneDrainGraceFinalize(
        kind: PlaybackLaneKind,
        expectedGeneration: UInt64,
        drainToken: UInt64
    ) {
        audioQueue.asyncAfter(deadline: .now() + .milliseconds(Int(Self.playbackDrainGraceMs))) { [weak self] in
            self?.finalizeDrainedLaneIfIdleOnQueue(
                kind: kind,
                expectedGeneration: expectedGeneration,
                drainToken: drainToken
            )
        }
    }

    private func finalizeDrainedLaneIfIdleOnQueue(
        kind: PlaybackLaneKind,
        expectedGeneration: UInt64,
        drainToken: UInt64
    ) {
        let nowMs = Self.monotonicNowMs()
        let deadlineNowMs = currentMonotonicNowMs()
        let outcome: (event: PlaybackStateEvent?, rescheduleToken: UInt64?, expiredModelResponding: Bool) = stateLock.withLockUnchecked {
            state -> (PlaybackStateEvent?, UInt64?, Bool) in
            var lane = self.laneState(in: &state, for: kind)
            guard lane.generation == expectedGeneration,
                  lane.drainToken == drainToken,
                  lane.activeBuffers == 0,
                  lane.pendingChunks.isEmpty,
                  lane.turnActive else { return (nil, nil, false) }
            let expiredModelResponding = self.expireModelRespondingIfDeadlineElapsedLocked(
                &state,
                nowMs: deadlineNowMs,
                ignoring: kind
            )
            if state.modelResponding {
                // The turn is still streaming; keep the lane active instead of flapping
                // playback ended/started and prematurely clearing client progress.
                lane.drainToken &+= 1
                let nextToken = lane.drainToken
                self.setLaneState(lane, in: &state, for: kind)
                return (nil, nextToken, expiredModelResponding)
            }
            lane.turnActive = false
            lane.rampSamplesApplied = 0
            lane.oddByteRemainder = nil
            self.setLaneState(lane, in: &state, for: kind)
            if kind != .earbud && !state.config.stereoEarbudSplitActive {
                state.playbackEndedAtMs = nowMs + Double(state.config.hardwareTailMs)
            }
            let speakerAudibleActive = !state.config.stereoEarbudSplitActive
                && (state.speakerLane.activeBuffers > 0
                    || !state.speakerLane.pendingChunks.isEmpty
                    || state.speakerLane.turnActive
                    || state.bothLane.activeBuffers > 0
                    || !state.bothLane.pendingChunks.isEmpty
                    || state.bothLane.turnActive)
            let earbudActive = state.earbudLane.activeBuffers > 0
                || !state.earbudLane.pendingChunks.isEmpty
                || state.earbudLane.turnActive
                || (state.config.stereoEarbudSplitActive
                    && (state.speakerLane.isActive || state.bothLane.isActive))
            guard !(speakerAudibleActive || earbudActive) else { return (nil, nil, expiredModelResponding) }
            return (
                PlaybackStateEvent(
                    isPlaying: false,
                    isSpeakerAudible: false,
                    remainingMs: 0,
                    hardwareTailMs: state.config.hardwareTailMs,
                    underrunCount: state.playbackUnderrunCount
                ),
                nil,
                expiredModelResponding
            )
        }
        if let nextToken = outcome.rescheduleToken {
            if outcome.expiredModelResponding {
                emitEngineStateChanged()
            }
            scheduleLaneDrainGraceFinalize(
                kind: kind,
                expectedGeneration: expectedGeneration,
                drainToken: nextToken
            )
            return
        }
        if outcome.expiredModelResponding {
            emitEngineStateChanged()
        }
        if let event = outcome.event {
            emitPlaybackState(event)
        }
    }

    private func flushLivePlaybackOnQueue() {
        resetSimultaneousDuckingOnQueue()
        if pendingBargeFlushWorkItem != nil || pendingBargeFlushMixer != nil {
            finishPendingBargeFlushOnQueue()
            return
        }
        let (anyLaneActive, bargeFadeMs) = stateLock.withLockUnchecked { state -> (Bool, Double) in
            let active = state.speakerLane.isActive || state.earbudLane.isActive || state.bothLane.isActive
            let raw = state.config.bargeInFadeOutMs
            return (active, raw.isFinite ? max(0, min(300, raw)) : 25.0)
        }
        if anyLaneActive, bargeFadeMs >= 5, let mixer = engine?.mainMixerNode {
            beginBargeFadeFlushOnQueue(
                mixer: mixer,
                originalVolume: mixer.outputVolume,
                fadeMs: bargeFadeMs
            )
            return
        }
        performLivePlaybackFlushStopOnQueue(mixer: nil, restoringVolume: nil)
    }

    private func beginBargeFadeFlushOnQueue(
        mixer: AVAudioMixerNode,
        originalVolume: Float,
        fadeMs: Double
    ) {
        cancelPendingBargeFlushOnQueue(restoreVolume: false)
        bargeFlushGeneration &+= 1
        let generation = bargeFlushGeneration
        pendingBargeFlushMixer = mixer
        pendingBargeFlushRestoreVolume = originalVolume
        let steps = max(1, Int(ceil(fadeMs / 5.0)))
        let stepDuration = (fadeMs / 1000.0) / Double(steps)
        scheduleBargeFadeStepOnQueue(
            generation: generation,
            step: 1,
            steps: steps,
            stepDuration: stepDuration
        )
    }

    private func scheduleBargeFadeStepOnQueue(
        generation: UInt64,
        step: Int,
        steps: Int,
        stepDuration: TimeInterval
    ) {
        guard generation == bargeFlushGeneration,
              let mixer = pendingBargeFlushMixer,
              let originalVolume = pendingBargeFlushRestoreVolume else { return }
        let remaining = Float(steps - step) / Float(steps)
        mixer.outputVolume = originalVolume * remaining
        let work = DispatchWorkItem { [weak self] in
            self?.runBargeFadeStepCompletionOnQueue(
                generation: generation,
                step: step,
                steps: steps,
                stepDuration: stepDuration
            )
        }
        pendingBargeFlushWorkItem = work
        audioQueue.asyncAfter(deadline: .now() + stepDuration, execute: work)
    }

    private func runBargeFadeStepCompletionOnQueue(
        generation: UInt64,
        step: Int,
        steps: Int,
        stepDuration: TimeInterval
    ) {
        guard generation == bargeFlushGeneration else { return }
        if step < steps {
            scheduleBargeFadeStepOnQueue(
                generation: generation,
                step: step + 1,
                steps: steps,
                stepDuration: stepDuration
            )
            return
        }
        let mixer = pendingBargeFlushMixer
        let originalVolume = pendingBargeFlushRestoreVolume
        pendingBargeFlushWorkItem = nil
        pendingBargeFlushMixer = nil
        pendingBargeFlushRestoreVolume = nil
        bargeFlushGeneration &+= 1
        performLivePlaybackFlushStopOnQueue(mixer: mixer, restoringVolume: originalVolume)
    }

    private func performLivePlaybackFlushStopOnQueue(
        mixer: AVAudioMixerNode?,
        restoringVolume: Float?
    ) {
        cancelPendingFlushWorkItemsOnQueue()
        resetSimultaneousDuckingOnQueue()
        speakerPlayerNode?.stop()
        earbudPlayerNode?.stop()
        bothPlayerNode?.stop()
        if let mixer, let restoringVolume {
            mixer.outputVolume = restoringVolume
        }

        let nowMs = Self.monotonicNowMs()
        let (wasPlaying, tailMs, underruns) = stateLock.withLockUnchecked { state -> (Bool, Int, Int) in
            let speakerWasActive = state.speakerLane.isActive || state.bothLane.isActive
            let earbudWasActive = state.earbudLane.isActive
            state.speakerLane.resetForFlush()
            state.earbudLane.resetForFlush()
            state.bothLane.resetForFlush()
            // Clear modelResponding on explicit flush so manual interrupt never locks Echo Shield for 4s.
            _ = self.clearModelRespondingLocked(&state)
            if speakerWasActive {
                state.playbackEndedAtMs = nowMs + Double(state.config.hardwareTailMs)
                if !state.config.fullDuplex {
                    let gateMs = max(0, min(800, state.config.echoPostPlaybackGateMs))
                    if gateMs > 0 {
                        state.postPlaybackGateUntilMs = nowMs + gateMs
                    }
                }
            }
            return (speakerWasActive || earbudWasActive, state.config.hardwareTailMs, state.playbackUnderrunCount)
        }
        if wasPlaying {
            emitPlaybackState(
                PlaybackStateEvent(
                    isPlaying: false,
                    isSpeakerAudible: false,
                    remainingMs: 0,
                    hardwareTailMs: tailMs,
                    underrunCount: underruns
                )
            )
        }
    }

    // MARK: - In-Memory WAV Replay + AVAudioUnitTimePitch Slow Mode

    private func playWavDataOnQueue(
        _ wavData: Data,
        playbackRate: Float,
        bus: AudioOutputBus,
        onComplete: (@Sendable () -> Void)?
    ) {
        let displacedCompletion = stateLock.withLockUnchecked { state -> (@Sendable () -> Void)? in
            state.replayGeneration &+= 1
            let prev = state.pendingReplayCompletion
            state.pendingReplayCompletion = nil
            state.isExternalPlaying = false
            return prev
        }
        replayPlayerNode?.stop()
        displacedCompletion?()

        let expectedGen = stateLock.withLockUnchecked { $0.replayGeneration }

        do {
            let eng = try ensureEnginePreparedOnQueue()
            guard let node = replayPlayerNode,
                  let pitchNode = replayTimePitchNode,
                  let targetFormat = livePlaybackFormat else {
                onComplete?()
                return
            }

            let clampedRate = max(0.5, min(2.0, playbackRate))
            pitchNode.rate = clampedRate
            pitchNode.pitch = 0

            let (splitActive, stereoEarbudSplit) = stateLock.withLockUnchecked {
                (
                    $0.config.dualRouteSplitActive
                        && $0.config.dualRouteTopology.supportsIndependentSplit
                        && $0.dualRouteChannelMapApplied,
                    $0.config.stereoEarbudSplitActive
                )
            }
            if stereoEarbudSplit {
                switch bus {
                case .speakerOnly: node.pan = 1.0   // right AirPod
                case .earbudsOnly: node.pan = -1.0  // left AirPod
                case .defaultBus: node.pan = 0.0
                }
            } else if splitActive {
                switch bus {
                case .speakerOnly: node.pan = -1.0
                case .earbudsOnly: node.pan = 1.0
                case .defaultBus: node.pan = 0.0
                }
            } else {
                node.pan = 0.0
            }

            let sourceBuffer: AVAudioPCMBuffer
            if let decoded = PCMCodec.decodeWavToFloat32PCM(wavData),
               let srcFormat = AVAudioFormat(
                   commonFormat: .pcmFormatFloat32,
                   sampleRate: decoded.sampleRate,
                   channels: AVAudioChannelCount(max(1, decoded.channels)),
                   interleaved: false
               ),
               let buf = AVAudioPCMBuffer(
                   pcmFormat: srcFormat,
                   frameCapacity: AVAudioFrameCount(decoded.samples.count / max(1, decoded.channels))
               ) {
                let frameLen = decoded.samples.count / max(1, decoded.channels)
                buf.frameLength = AVAudioFrameCount(frameLen)
                if decoded.channels == 1, let ch0 = buf.floatChannelData?[0] {
                    decoded.samples.withUnsafeBufferPointer { srcPtr in
                        if let base = srcPtr.baseAddress {
                            ch0.update(from: base, count: frameLen)
                        }
                    }
                } else {
                    for ch in 0..<decoded.channels {
                        if let chPtr = buf.floatChannelData?[ch] {
                            for f in 0..<frameLen {
                                chPtr[f] = decoded.samples[f * decoded.channels + ch]
                            }
                        }
                    }
                }
                sourceBuffer = buf
            } else {
                // Fallback to AVAudioFile only for non-PCM containers (e.g., MP3/AAC/M4A) with sniffed extension.
                let ext = Self.sniffAudioFileExtension(for: wavData)
                let tempURL = FileManager.default.temporaryDirectory
                    .appendingPathComponent("khuu-replay-\(UUID().uuidString).\(ext)")
                defer { try? FileManager.default.removeItem(at: tempURL) }
                try wavData.write(to: tempURL, options: [.atomic])
                let file = try AVAudioFile(forReading: tempURL)
                guard file.length > 0, file.length <= Int64(AVAudioFrameCount.max) else {
                    onComplete?()
                    return
                }
                let frameCount = AVAudioFrameCount(file.length)
                guard let buf = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: frameCount) else {
                    onComplete?()
                    return
                }
                try file.read(into: buf)
                guard buf.frameLength > 0 else {
                    onComplete?()
                    return
                }
                sourceBuffer = buf
            }

            let playbackBuffer: AVAudioPCMBuffer
            if formatsMatch(sourceBuffer.format, targetFormat) {
                playbackBuffer = sourceBuffer
            } else {
                guard let converter = AVAudioConverter(from: sourceBuffer.format, to: targetFormat) else {
                    onComplete?()
                    return
                }
                let ratio = targetFormat.sampleRate / max(1.0, sourceBuffer.format.sampleRate)
                let estimatedFrames = max(64, Int(ceil(Double(sourceBuffer.frameLength) * ratio)) + 128)
                var accumulated: [Float] = []
                accumulated.reserveCapacity(estimatedFrames)
                let chunkCap: AVAudioFrameCount = 8192
                guard let chunkBuf = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: chunkCap) else {
                    onComplete?()
                    return
                }
                let supplied = OSAllocatedUnfairLock(initialState: false)
                let sourceBox = AudioBufferTransferBox(sourceBuffer)
                var convertErr: NSError?
                while true {
                    chunkBuf.frameLength = 0
                    let status = converter.convert(to: chunkBuf, error: &convertErr) { _, outStatus in
                        let already = supplied.withLock { flag -> Bool in
                            if flag { return true }
                            flag = true
                            return false
                        }
                        if already {
                            outStatus.pointee = .endOfStream
                            return nil
                        }
                        outStatus.pointee = .haveData
                        return sourceBox.buffer
                    }
                    if let convertErr {
                        throw convertErr
                    }
                    if chunkBuf.frameLength > 0, let ptr = chunkBuf.floatChannelData?[0] {
                        accumulated.append(contentsOf: UnsafeBufferPointer(start: ptr, count: Int(chunkBuf.frameLength)))
                    }
                    if status == .endOfStream || status == .error || (status == .inputRanDry && chunkBuf.frameLength == 0) {
                        break
                    }
                }
                guard !accumulated.isEmpty,
                      let converted = AVAudioPCMBuffer(
                          pcmFormat: targetFormat,
                          frameCapacity: AVAudioFrameCount(accumulated.count)
                      ),
                      let outPtr = converted.floatChannelData?[0] else {
                    onComplete?()
                    return
                }
                converted.frameLength = AVAudioFrameCount(accumulated.count)
                accumulated.withUnsafeBufferPointer { src in
                    if let base = src.baseAddress {
                        outPtr.update(from: base, count: accumulated.count)
                    }
                }
                playbackBuffer = converted
            }

            if !eng.isRunning {
                try KhuuObjCException.perform {
                    try eng.start()
                }
            }

            let stillCurrent = stateLock.withLockUnchecked { state -> Bool in
                guard state.replayGeneration == expectedGen else { return false }
                state.isExternalPlaying = true
                state.pendingReplayCompletion = onComplete
                return true
            }
            guard stillCurrent else {
                onComplete?()
                return
            }

            node.play()
            node.scheduleBuffer(playbackBuffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
                guard let self else { return }
                let nowMs = Self.monotonicNowMs()
                let completion = self.stateLock.withLockUnchecked { state -> (@Sendable () -> Void)? in
                    guard state.replayGeneration == expectedGen else { return nil }
                    // externalPlaybackEndedAtMs already drives AdaptiveEchoShield decay.
                    state.isExternalPlaying = false
                    state.externalPlaybackEndedAtMs = nowMs + Double(state.config.hardwareTailMs)
                    let cb = state.pendingReplayCompletion
                    state.pendingReplayCompletion = nil
                    return cb
                }
                completion?()
            }
        } catch {
            stateLock.withLockUnchecked { state in
                if state.replayGeneration == expectedGen {
                    state.isExternalPlaying = false
                    state.pendingReplayCompletion = nil
                }
            }
            emitEngineError("Replay failed: \(error.localizedDescription)")
            onComplete?()
        }
    }

    private func stopReplayOnQueue() {
        replayPlayerNode?.stop()
        let nowMs = Self.monotonicNowMs()
        let displaced = stateLock.withLockUnchecked { state -> (@Sendable () -> Void)? in
            state.replayGeneration &+= 1
            if state.isExternalPlaying {
                state.isExternalPlaying = false
                state.externalPlaybackEndedAtMs = nowMs + Double(state.config.hardwareTailMs)
                if !state.config.fullDuplex {
                    let gateMs = max(0, min(800, state.config.echoPostPlaybackGateMs))
                    if gateMs > 0 {
                        state.postPlaybackGateUntilMs = nowMs + gateMs
                    }
                }
            }
            let cb = state.pendingReplayCompletion
            state.pendingReplayCompletion = nil
            return cb
        }
        displaced?()
    }
}
