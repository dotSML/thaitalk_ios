import AVFAudio
import AVFoundation
import Dispatch
import Foundation
import Observation
import os
import UIKit

private final class RouteObserverTokenBag: @unchecked Sendable {
    private let lock = OSAllocatedUnfairLock(uncheckedState: [NSObjectProtocol]())

    func add(_ token: NSObjectProtocol) {
        lock.withLockUnchecked { $0.append(token) }
    }

    deinit {
        let tokens = lock.withLockUnchecked { list -> [NSObjectProtocol] in
            let copy = list
            list.removeAll()
            return copy
        }
        for token in tokens {
            NotificationCenter.default.removeObserver(token)
        }
    }
}

struct HardwareApplyOutcome: Sendable {
    let effectiveProfile: KhuuAudioProfile
    let isDualRouteActive: Bool
    let isDualRouteSessionConfigured: Bool
    let isSharedAirPodsSessionConfigured: Bool
    let isSharedAirPodsStereoReady: Bool?
    let fallbackNotice: String?
    let errorMessage: String?
    let cancelSharedAirPodsRechecks: Bool
    let scheduleSharedAirPodsRecheck: Bool
    let cancelDualRouteRechecks: Bool
    let scheduleDualRouteRecheck: Bool

    init(
        effectiveProfile: KhuuAudioProfile,
        isDualRouteActive: Bool,
        isDualRouteSessionConfigured: Bool = false,
        isSharedAirPodsSessionConfigured: Bool,
        isSharedAirPodsStereoReady: Bool?,
        fallbackNotice: String?,
        errorMessage: String?,
        cancelSharedAirPodsRechecks: Bool,
        scheduleSharedAirPodsRecheck: Bool,
        cancelDualRouteRechecks: Bool = false,
        scheduleDualRouteRecheck: Bool = false
    ) {
        self.effectiveProfile = effectiveProfile
        self.isDualRouteActive = isDualRouteActive
        self.isDualRouteSessionConfigured = isDualRouteSessionConfigured
        self.isSharedAirPodsSessionConfigured = isSharedAirPodsSessionConfigured
        self.isSharedAirPodsStereoReady = isSharedAirPodsStereoReady
        self.fallbackNotice = fallbackNotice
        self.errorMessage = errorMessage
        self.cancelSharedAirPodsRechecks = cancelSharedAirPodsRechecks
        self.scheduleSharedAirPodsRecheck = scheduleSharedAirPodsRecheck
        self.cancelDualRouteRechecks = cancelDualRouteRechecks
        self.scheduleDualRouteRecheck = scheduleDualRouteRecheck
    }
}

enum SessionActivationState: Equatable, Sendable {
    case inactive
    case activating
    case active
    case failed
}

private enum MicVerificationAction: Equatable, Sendable {
    case pinBuiltInMic
    case configureDualRouteDataSource
}

private final class WeakAudioSessionCoordinatorBox: @unchecked Sendable {
    weak var coordinator: AudioSessionCoordinator?
}

private struct AudioEngineSessionEnsureRequest: Sendable {
    let profile: KhuuAudioProfile
    let intent: AudioCaptureIntent
    let isDesired: Bool
}

struct RouteSignature: Equatable {
    let inputPortName: String
    let outputPortSummary: String
    let sampleRateHz: Int
    let isBluetooth: Bool
    let isCarRoute: Bool
    let isCarAvailable: Bool
    let isNarrowband: Bool
    let topology: DualRouteChannelTopology
    let effectiveProfile: KhuuAudioProfile
    let activeMicrophoneMode: AVCaptureDevice.MicrophoneMode
    let requiresEchoWidening: Bool
    let isSharedAirPodsStereoReady: Bool
    var inputPortUIDs: [String] = []
    var outputPortUIDs: [String] = []
    var selectedDataSourceID: NSNumber? = nil
}

/// Owns the `AVAudioSession` lifecycle: profile configuration, Bluetooth/A2DP route negotiation,
/// Shared AirPods / CarPlay handoff, hardware input mute, interruption/media-services recovery,
/// route snapshots, and microphone-mode probe orchestration.
@MainActor
@Observable
final class AudioSessionCoordinator {
    nonisolated private static let logger = Logger(subsystem: "ee.personal.khuu", category: "AudioSessionCoordinator")
    nonisolated private static let activeCoordinatorLock = OSAllocatedUnfairLock(
        uncheckedState: WeakAudioSessionCoordinatorBox()
    )
    nonisolated private static let engineEnsureRequestLock = OSAllocatedUnfairLock(
        initialState: AudioEngineSessionEnsureRequest(
            profile: .tabletopSpeakerphone,
            intent: .tabletopFarField,
            isDesired: false
        )
    )
    nonisolated private static let hardwareInputMuteHookLock = OSAllocatedUnfairLock<(@Sendable (Bool) -> Void)?>(
        initialState: nil
    )
    nonisolated private static let preferredHardwareSampleRate: Double = 48_000
    nonisolated private static let preferredHardwareIOBufferDuration: TimeInterval = 0.010
    nonisolated private static let microphoneModeProbeTimeoutSeconds: Int = 45
    nonisolated private static let microphoneModeProbeSettleDelayMs: Int = 150
    nonisolated private static let postStartMicVerifyDelayMs: Int = 150
    nonisolated private static let sessionDeactivateDelayMs: Int = 500
    nonisolated private static let routeMicRepinCooldownSeconds: TimeInterval = 0.50
    nonisolated private static let sharedAirPodsRecheckDelaysMs: [Int] = [200, 400, 700, 1100, 1600]
    nonisolated private static let dualRouteRecheckDelaysMs: [Int] = [150, 350, 700, 1200]
    nonisolated private static let bluetoothLatencyFloorMs = 260
    nonisolated private static let carAudioLatencyFloorMs = 240
    nonisolated private static let defaultLatencyFloorMs = 120
    nonisolated private static let maxOutputLatencyMs = 480
    nonisolated private static let selfApplySuppressionWindowSeconds: TimeInterval = 0.35
    nonisolated private static let selfMuteSuppressionWindowSeconds: TimeInterval = 0.35
    /// Serial FIFO queue for all blocking `AVAudioSession` configure/activate/deactivate calls
    /// so the main thread never stalls on CoreAudio XPC.
    nonisolated static let sessionIOQueue = DispatchQueue(
        label: "ee.personal.khuu.audio-session-io",
        qos: .userInitiated
    )

    /// Waits on the caller's background audio queue until any queued `AVAudioSession`
    /// configure/activate/deactivate work completes, preventing capture-tap races without
    /// ever blocking the main thread. Returns immediately if invoked on the main thread
    /// (for example via `audioQueue.sync` in unit tests).
    nonisolated static func waitForPendingSessionWorkOffMainThread() {
        guard !Thread.isMainThread else { return }
        sessionIOQueue.sync {}
    }

    /// Non-blocking bridge used by `LiveAudioEngine` on its background audio queue: asks the
    /// active MainActor coordinator to verify/re-activate the session when it is not `.active`.
    /// Never blocks the audio queue on the main thread (which could deadlock tests or teardown).
    nonisolated static func scheduleEnsureActiveFromAudioEngine() {
        let request = engineEnsureRequestLock.withLock { $0 }
        guard request.isDesired else { return }
        let coordinator = activeCoordinatorLock.withLock { $0.coordinator }
        guard let coordinator else { return }
        Task { @MainActor in
            _ = coordinator.ensureActive(profile: request.profile, intent: request.intent)
        }
    }

    /// Non-blocking bridge called by `LiveAudioEngine` right after `engine.start()` succeeds:
    /// schedules a 150 ms verification pass to re-pin `.builtInMic` and upward `.front`
    /// `.omnidirectional` if `AUVoiceIO` hardware initialization reset the capsule.
    nonisolated static func schedulePostEngineStartMicVerificationFromAudioEngine() {
        let coordinator = activeCoordinatorLock.withLock { $0.coordinator }
        guard let coordinator else { return }
        Task { @MainActor in
            coordinator.schedulePostEngineStartMicVerification()
        }
    }

    nonisolated private static func updateEngineEnsureRequest(
        profile: KhuuAudioProfile,
        intent: AudioCaptureIntent,
        isDesired: Bool
    ) {
        engineEnsureRequestLock.withLock {
            $0 = AudioEngineSessionEnsureRequest(
                profile: profile,
                intent: intent,
                isDesired: isDesired
            )
        }
    }

    /// Enqueues a hardware input mute/unmute op strictly onto `sessionIOQueue` so it always executes
    /// after any queued `setCategory`/`setActive` work from `apply()`.
    nonisolated static func enqueueHardwareInputMute(_ muted: Bool) {
        guard #available(iOS 17.0, *) else { return }
        sessionIOQueue.async {
            if let hook = hardwareInputMuteHookLock.withLock({ $0 }) {
                hook(muted)
                return
            }
            do {
                try AVAudioApplication.shared.setInputMuted(muted)
            } catch {
                logger.error(
                    "Hardware input mute(\(muted, privacy: .public)) failed: \(error.localizedDescription, privacy: .public)"
                )
            }
        }
    }

    nonisolated static func setHardwareInputMuteHookForTesting(_ hook: (@Sendable (Bool) -> Void)?) {
        hardwareInputMuteHookLock.withLock { $0 = hook }
    }
    var activeProfile: KhuuAudioProfile = .tabletopSpeakerphone
    var effectiveProfile: KhuuAudioProfile = .tabletopSpeakerphone
    var activeCaptureIntent: AudioCaptureIntent = .tabletopFarField
    var currentInputPortName: String = "Built-In Mic"
    var currentOutputPortSummary: String = "Speaker"
    var isBluetoothRoute: Bool = false
    var isCarAudioRoute: Bool = false
    var isCarAudioAvailable: Bool = false
    var carPortName: String? = nil
    var autoSwitchForCarAudio: Bool = true
    /// Tabletop speakerphone `AVAudioSession.Mode` key (`"videoChat"` default, `"voiceChat"` for Stage A A/B).
    var tabletopSessionMode: String = "videoChat"
    var isDualRouteActive: Bool = false
    /// True while DualRoute `.multiRoute` session configuration is active or settling HFP output channels.
    var isDualRouteSessionConfigured: Bool = false
    /// True while Shared AirPods session configuration is active or awaiting A2DP negotiation.
    private(set) var isSharedAirPodsSessionConfigured: Bool = false
    var dualRouteTopology: DualRouteChannelTopology = DualRouteChannelTopology()
    /// Channel count of the active hardware output route (2 for stereo A2DP / headphones).
    var outputChannelCount: Int = 0
    /// True when the current output route is stereo earbud/headphone hardware (A2DP or wired)
    /// that can carry independent left/right program channels.
    var isSharedAirPodsStereoReady: Bool = false
    var isNarrowbandHardware: Bool = false
    var actualInputSampleRateHz: Int = 48_000
    var activeMicrophoneMode: AVCaptureDevice.MicrophoneMode = .standard
    var preferredMicrophoneMode: AVCaptureDevice.MicrophoneMode = .standard
    var isPreparingMicrophoneMode: Bool = false
    var outputLatencyMs: Int = 120
    var fallbackNotice: String?
    var lastError: String?
    /// Explicit activation state (`inactive` / `activating` / `active` / `failed`).
    private(set) var sessionState: SessionActivationState = .inactive
    /// True only after this coordinator has successfully configured and activated `AVAudioSession`.
    var isSessionActive: Bool { sessionState == .active }
    /// True for external/wireless output routes where hardware AEC can lose its reference signal.
    var isExternalPlaybackRoute: Bool = false
    /// When true, AdaptiveEchoShield automatically widens its post-playback capture gate.
    var requiresEchoWidening: Bool = false
    /// True when an active audio flow wants the session active; false while idle or after failure/deactivate.
    var isSessionDesiredActive: Bool = false

    var onRouteDidChange: (@MainActor () -> Void)?
    var onAutoCarProfileChanged: (@MainActor (_ connected: Bool, _ portName: String?) -> Void)?
    var onHardwareMuteChanged: (@MainActor (_ muted: Bool) -> Void)?
    var onInterruptionChanged: (@MainActor (_ began: Bool, _ shouldResume: Bool) -> Void)?
    var onMediaServicesReset: (@MainActor () -> Void)?
    /// Test seam so unit tests on headless CI Simulators can deterministically control
    /// whether `apply(profile:intent:)` succeeds or fails without depending on host audio hardware.
    var sessionActivationOverrideForTesting: ((KhuuAudioProfile, AudioCaptureIntent) -> Bool)? = nil
    /// Test seams for deterministic route-state and clock control on headless CI Simulators.
    var sharedAirPodsRouteStateOverrideForTesting: (() -> AudioRouteController.SharedAirPodsRouteState)? = nil
    var sharedAirPodsRecheckDelaysMsForTesting: [Int]? = nil
    var dualRouteRecheckDelaysMsForTesting: [Int]? = nil
    var eligibleSecondaryDeviceOverrideForTesting: (() -> Bool)? = nil
    var uptimeProviderForTesting: (() -> TimeInterval)? = nil
    /// Deterministic seams for exercising the async `sessionIOQueue` path without CoreAudio hardware.
    var hardwareApplyOverrideForTesting: (@Sendable (KhuuAudioProfile, AudioCaptureIntent) -> HardwareApplyOutcome)? = nil
    var hardwareDeactivateOverrideForTesting: (@Sendable () -> Void)? = nil
    var postStartMicVerifyDelayMsForTesting: Int? = nil
    var postStartMicVerifyHookForTesting: (@Sendable (AudioCaptureIntent) -> Bool)? = nil
    var sessionDeactivateDelayMsForTesting: Int? = nil

    private let tokenBag = RouteObserverTokenBag()
    private let hardwareOpGeneration = OSAllocatedUnfairLock<UInt64>(initialState: 0)
    private var isSessionConfiguredForEffectiveProfile = false
    private var configuredTabletopSessionMode: String = "videoChat"
    private var isMicModeProbeActive = false
    private var micModeProbeActivatedSession = false
    private var micModeProbeGeneration: UInt64 = 0
    private var stopMicModeProbeHandler: (@MainActor () -> Void)?
    private var micModeProbeCleanupTask: Task<Void, Never>?
    private var postStartMicVerifyTask: Task<Void, Never>?
    private var postStartMicVerifyGeneration: UInt64 = 0
    private var pendingDeactivateTask: Task<Void, Never>?
    private var lastRouteMicRepinUptime: TimeInterval = 0
    private var didResignActiveDuringMicModeProbe = false
    private var savedPreCarProfile: KhuuAudioProfile?
    private var userOverrodeInCarSession = false
    private var isApplyingAutoCarSwitch = false
    private var lastSelfApplyUptime: TimeInterval = 0
    private var lastSelfMuteSet: (muted: Bool, uptime: TimeInterval)? = nil
    private var sharedAirPodsRecheckTask: Task<Void, Never>?
    private var sharedAirPodsRecheckGeneration: UInt64 = 0
    private var dualRouteRecheckTask: Task<Void, Never>?
    private var dualRouteRecheckGeneration: UInt64 = 0
    private var sharedAirPodsFallbackExhausted = false
    private var lastDualRouteEligibilitySnapshot: Bool?
    private var inputPortUIDs: [String] = []
    private var outputPortUIDs: [String] = []
    private var selectedDataSourceID: NSNumber?
    private var activeActivityTokens: Set<UInt64> = []
    private var nextActivityTokenId: UInt64 = 0

    private func currentUptime() -> TimeInterval {
        if let provider = uptimeProviderForTesting {
            return provider()
        }
        return ProcessInfo.processInfo.systemUptime
    }

    var sharedAirPodsRecheckTaskForTesting: Task<Void, Never>? { sharedAirPodsRecheckTask }
    var dualRouteRecheckTaskForTesting: Task<Void, Never>? { dualRouteRecheckTask }
    var micModeProbeCleanupTaskForTesting: Task<Void, Never>? { micModeProbeCleanupTask }
    var postStartMicVerifyTaskForTesting: Task<Void, Never>? { postStartMicVerifyTask }
    var isSessionConfiguredForEffectiveProfileForTesting: Bool { isSessionConfiguredForEffectiveProfile }
    var sessionStateForTesting: SessionActivationState { sessionState }

    init() {
        refreshRouteSnapshot()
        installNotificationObservers()
        Self.activeCoordinatorLock.withLock { $0.coordinator = self }
    }

    /// True only for genuine 8 kHz narrowband HFP CVSD / car hands-free links.
    /// 16 kHz Bluetooth HFP (AirPods mSBC wideband) is NOT narrowband and must stay at 16 kHz STT.
    nonisolated static func isNarrowbandSampleRate(
        _ sampleRateHz: Int,
        isBluetoothRoute: Bool,
        isCarAudioRoute: Bool
    ) -> Bool {
        (isBluetoothRoute || isCarAudioRoute) && sampleRateHz > 0 && sampleRateHz <= 8_000
    }

    /// True when the output route terminates in a stereo earbud/headphone port capable of carrying
    /// independent left/right program channels (A2DP / wired headphones). Mono HFP and the built-in
    /// speaker or receiver do not qualify, because HFP collapses playback and defeats the L/R split.
    nonisolated static func hasStereoEarbudOutput(
        outputs: [(AVAudioSession.Port, Int?)],
        totalOutputChannels: Int
    ) -> Bool {
        let reconciled = DualRouteChannelTopology.reconcileOutputChannelCounts(
            outputs: outputs,
            totalOutputChannels: totalOutputChannels
        )
        return hasStereoEarbudOutput(reconciledOutputs: reconciled)
    }

    private nonisolated static func hasStereoEarbudOutput(
        reconciledOutputs: [(AVAudioSession.Port, Int)]
    ) -> Bool {
        let stereoEarbudPorts: Set<AVAudioSession.Port> = [
            .headphones, .bluetoothA2DP, .bluetoothLE, .usbAudio,
        ]
        let earbudChannels = reconciledOutputs
            .filter { stereoEarbudPorts.contains($0.0) }
            .reduce(0) { $0 + max(0, $1.1) }
        return earbudChannels >= 2
    }

    nonisolated static func sharedAirPodsRouteState(
        outputs: [(AVAudioSession.Port, Int?)],
        totalOutputChannels: Int
    ) -> AudioRouteController.SharedAirPodsRouteState {
        if hasStereoEarbudOutput(outputs: outputs, totalOutputChannels: totalOutputChannels) {
            return .stereoReady
        }
        let headphonePorts: Set<AVAudioSession.Port> = [
            .headphones, .bluetoothA2DP, .bluetoothHFP, .bluetoothLE, .usbAudio,
        ]
        return outputs.contains(where: { headphonePorts.contains($0.0) })
            ? .headphoneConnectedWaitingForStereo
            : .noHeadphoneOutput
    }

    var echoProtectionAdvice: String? {
        guard requiresEchoWidening else { return nil }
        return "External audio route detected — echo protection widened. Use headphones or push-to-talk for the cleanest translation."
    }

    /// Best representation of the user's selected iOS Microphone Mode even while capture is idle.
    var effectiveMicrophoneMode: AVCaptureDevice.MicrophoneMode {
        activeMicrophoneMode != .standard ? activeMicrophoneMode : preferredMicrophoneMode
    }

    /// Voice Isolation aggressively suppresses far-field voices and can mute the person across
    /// the table on speakerphone/car routes, so surface a warning for those profiles.
    var isVoiceIsolationWarningActive: Bool {
        effectiveMicrophoneMode == .voiceIsolation
            && (effectiveProfile == .tabletopSpeakerphone || effectiveProfile == .carAudio)
    }

    var microphoneModeLabel: String {
        switch effectiveMicrophoneMode {
        case .voiceIsolation: return "Voice Isolation"
        case .wideSpectrum: return "Wide Spectrum"
        case .standard: return "Standard"
        @unknown default: return "Standard"
        }
    }

    /// True while any caller-held activity token or the mic-mode probe is active.
    var hasActiveAudioActivity: Bool {
        !activeActivityTokens.isEmpty || isMicModeProbeActive
    }

    /// Number of active caller-held activity tokens (useful for diagnostics/tests).
    var activeAudioActivityCount: Int {
        activeActivityTokens.count
    }

    /// Registers an active audio activity (capture, PTT, replay). Callers should call
    /// `ensureActive(profile:intent:)` when starting capture/playback and release the token
    /// via `endAudioActivity(_:)` when done so an idle session can be deactivated.
    @discardableResult
    func beginAudioActivity() -> AudioRouteActivityToken {
        nextActivityTokenId &+= 1
        let token = AudioRouteActivityToken(id: nextActivityTokenId)
        activeActivityTokens.insert(token.id)
        return token
    }

    /// Ends a previously begun activity. Idempotent: ending an unknown/already-ended token is a no-op.
    /// When `deactivateIfIdle` is true (default) and no activities remain, deactivates the session.
    func endAudioActivity(
        _ token: AudioRouteActivityToken,
        deactivateIfIdle: Bool = true
    ) {
        guard activeActivityTokens.remove(token.id) != nil else { return }
        if deactivateIfIdle && activeActivityTokens.isEmpty && !isMicModeProbeActive && !isPreparingMicrophoneMode {
            deactivate()
        }
    }

    /// Deactivates the session only when no explicit activity or mic-mode probe is active.
    func releaseActivityIfIdle() {
        guard activeActivityTokens.isEmpty, !isMicModeProbeActive, !isPreparingMicrophoneMode else { return }
        deactivate()
    }

    /// Updates the user's preferred profile without activating `AVAudioSession` when idle.
    /// If audio is currently active (or a session is desired active), re-applies immediately.
    func setPreferredProfile(_ profile: KhuuAudioProfile, intent: AudioCaptureIntent = .tabletopFarField) {
        if isSessionDesiredActive || isSessionActive || !activeActivityTokens.isEmpty || isMicModeProbeActive {
            ensureActive(profile: profile, intent: intent)
            return
        }
        guard activeProfile != profile || activeCaptureIntent != intent else { return }
        if !isApplyingAutoCarSwitch {
            if isCarAudioAvailable && profile != .carAudio {
                userOverrodeInCarSession = true
                savedPreCarProfile = nil
            } else if profile == .carAudio {
                userOverrodeInCarSession = false
            }
        }
        cancelDualRouteRechecks()
        if profile != .dualRouteWhisper {
            isDualRouteSessionConfigured = false
        }
        activeProfile = profile
        activeCaptureIntent = intent
        effectiveProfile = profile
        fallbackNotice = nil
        lastError = nil
        if profile == .dualRouteWhisper {
            lastDualRouteEligibilitySnapshot = hasEligibleSecondaryDevice(session: AVAudioSession.sharedInstance())
        } else {
            lastDualRouteEligibilitySnapshot = nil
        }
        Self.updateEngineEnsureRequest(profile: profile, intent: intent, isDesired: false)
        refreshRouteSnapshot()
        onRouteDidChange?()
    }

    /// Ensures the requested audio profile is active without redundantly reconfiguring
    /// `AVAudioSession` (which blocks the main thread and triggers `AVAudioEngineConfigurationChange`).
    @discardableResult
    func ensureActive(profile: KhuuAudioProfile, intent: AudioCaptureIntent = .tabletopFarField) -> Bool {
        let tabletopModeMatches = profile != .tabletopSpeakerphone || configuredTabletopSessionMode == tabletopSessionMode
        if sessionState == .active,
           isSessionConfiguredForEffectiveProfile,
           activeProfile == profile,
           activeCaptureIntent == intent,
           tabletopModeMatches,
           !isMicModeProbeActive,
           effectiveProfile == profile
               || (profile == .sharedAirPods && isSharedAirPodsSessionConfigured)
               || (profile == .dualRouteWhisper && isDualRouteSessionConfigured) {
            return true
        }
        // A matching activation is already in flight on `sessionIOQueue`; do not stack a second
        // hardware apply. Callers may proceed because `startCapture`/engine prepare waits for the
        // session IO queue to drain before touching AVAudioEngine.
        if sessionState == .activating,
           activeProfile == profile,
           activeCaptureIntent == intent,
           tabletopModeMatches,
           !isMicModeProbeActive {
            return true
        }
        apply(profile: profile, intent: intent)
        return sessionState == .active || sessionState == .activating
    }

    private func bumpHardwareOpGeneration() -> UInt64 {
        hardwareOpGeneration.withLock { generation -> UInt64 in
            generation &+= 1
            return generation
        }
    }

    func apply(profile: KhuuAudioProfile, intent: AudioCaptureIntent = .tabletopFarField) {
        stopMicrophoneModeProbe(releaseIfIdle: false)
        cancelPostStartMicVerification()
        cancelPendingDeactivation()
        cancelDualRouteRechecks()
        isDualRouteSessionConfigured = false
        if profile != .sharedAirPods {
            cancelSharedAirPodsRechecks()
            isSharedAirPodsSessionConfigured = false
            sharedAirPodsFallbackExhausted = false
        } else {
            sharedAirPodsFallbackExhausted = false
        }
        if !isApplyingAutoCarSwitch {
            if isCarAudioAvailable && profile != .carAudio {
                userOverrodeInCarSession = true
                savedPreCarProfile = nil
            } else if profile == .carAudio {
                userOverrodeInCarSession = false
            }
        }
        isSessionConfiguredForEffectiveProfile = false
        configuredTabletopSessionMode = tabletopSessionMode
        sessionState = .activating
        isSessionDesiredActive = true
        activeProfile = profile
        activeCaptureIntent = intent
        fallbackNotice = nil
        lastError = nil
        if profile == .dualRouteWhisper {
            lastDualRouteEligibilitySnapshot = hasEligibleSecondaryDevice(session: AVAudioSession.sharedInstance())
        } else {
            lastDualRouteEligibilitySnapshot = nil
        }
        Self.updateEngineEnsureRequest(profile: profile, intent: intent, isDesired: true)

        let expectedGen = bumpHardwareOpGeneration()
        let previousEffectiveProfile = effectiveProfile
        let requestedTabletopMode = Self.resolvedTabletopSessionMode(tabletopSessionMode)

        if let override = sessionActivationOverrideForTesting {
            let ok = override(profile, intent)
            if ok {
                effectiveProfile = profile
                isDualRouteActive = (profile == .dualRouteWhisper)
                isDualRouteSessionConfigured = (profile == .dualRouteWhisper)
                isSharedAirPodsSessionConfigured = (profile == .sharedAirPods)
                isSessionConfiguredForEffectiveProfile = true
                sessionState = .active
                isSessionDesiredActive = true
                lastError = nil
            } else {
                effectiveProfile = previousEffectiveProfile
                isDualRouteActive = false
                isDualRouteSessionConfigured = false
                isSharedAirPodsSessionConfigured = false
                isSessionDesiredActive = false
                isSessionConfiguredForEffectiveProfile = false
                sessionState = .failed
                Self.updateEngineEnsureRequest(profile: profile, intent: intent, isDesired: false)
                if lastError == nil {
                    lastError = "Audio session unavailable."
                }
            }
            lastSelfApplyUptime = currentUptime()
            onRouteDidChange?()
            return
        }

        // Hardware configuration runs FIFO on `sessionIOQueue` and never blocks the main thread
        // on AVAudioSession XPC. State stays `.activating` (not active/configured) until
        // `setCategory` + `setActive(true)` actually succeed in `finishHardwareApply`.
        isDualRouteActive = false
        isSharedAirPodsSessionConfigured = false
        lastSelfApplyUptime = currentUptime()

        let generationLock = hardwareOpGeneration
        let applyOverride = hardwareApplyOverrideForTesting
        Self.sessionIOQueue.async { [weak self] in
            guard generationLock.withLock({ $0 }) == expectedGen else { return }
            let outcome: HardwareApplyOutcome
            if let applyOverride {
                outcome = applyOverride(profile, intent)
            } else {
                outcome = Self.performHardwareApplyOnSessionIOQueue(
                    profile: profile,
                    intent: intent,
                    tabletopSessionMode: requestedTabletopMode,
                    previousEffectiveProfile: previousEffectiveProfile
                )
            }
            guard let self else { return }
            Task { @MainActor in
                guard self.hardwareOpGeneration.withLock({ $0 }) == expectedGen else { return }
                self.finishHardwareApply(outcome: outcome)
            }
        }
    }

    private func finishHardwareApply(outcome: HardwareApplyOutcome) {
        if let error = outcome.errorMessage {
            lastError = error
            cancelSharedAirPodsRechecks()
            cancelDualRouteRechecks()
            isSharedAirPodsSessionConfigured = false
            isDualRouteActive = false
            isDualRouteSessionConfigured = false
            isSessionDesiredActive = false
            isSessionConfiguredForEffectiveProfile = false
            sessionState = .failed
            effectiveProfile = outcome.effectiveProfile
            Self.updateEngineEnsureRequest(
                profile: activeProfile,
                intent: activeCaptureIntent,
                isDesired: false
            )
        } else {
            lastError = nil
            effectiveProfile = outcome.effectiveProfile
            isDualRouteActive = outcome.isDualRouteActive
            isDualRouteSessionConfigured = outcome.isDualRouteSessionConfigured
                || (outcome.effectiveProfile == .dualRouteWhisper
                    && (outcome.isDualRouteActive || outcome.scheduleDualRouteRecheck))
            isSharedAirPodsSessionConfigured = outcome.isSharedAirPodsSessionConfigured
            if let stereoReady = outcome.isSharedAirPodsStereoReady {
                isSharedAirPodsStereoReady = stereoReady
            }
            if outcome.cancelSharedAirPodsRechecks {
                cancelSharedAirPodsRechecks()
            }
            if outcome.scheduleSharedAirPodsRecheck {
                scheduleSharedAirPodsRecheck()
            }
            if outcome.cancelDualRouteRechecks {
                cancelDualRouteRechecks()
            }
            if outcome.scheduleDualRouteRecheck {
                scheduleDualRouteRecheck()
            }
            isSessionConfiguredForEffectiveProfile = true
            sessionState = .active
            isSessionDesiredActive = true
            Self.updateEngineEnsureRequest(
                profile: activeProfile,
                intent: activeCaptureIntent,
                isDesired: true
            )
        }
        fallbackNotice = outcome.fallbackNotice
        lastSelfApplyUptime = currentUptime()
        refreshRouteSnapshot()
        onRouteDidChange?()
    }

    private func cancelPendingDeactivation() {
        pendingDeactivateTask?.cancel()
        pendingDeactivateTask = nil
    }

    private nonisolated static func enqueueHardwareDeactivateOnSessionIOQueue(
        expectedGen: UInt64,
        generationLock: OSAllocatedUnfairLock<UInt64>,
        deactivateOverride: (@Sendable () -> Void)?
    ) {
        sessionIOQueue.async {
            guard generationLock.withLock({ $0 }) == expectedGen else { return }
            if let deactivateOverride {
                deactivateOverride()
            } else {
                attemptSessionDeactivation(
                    session: AVAudioSession.sharedInstance(),
                    context: "deactivate"
                )
            }
        }
    }

    /// Robust, idempotent teardown: cancels mic-mode probe, post-start mic verification, and
    /// Shared AirPods recheck tasks, resets desired/configured session state, and schedules a
    /// generation-fenced ~500 ms delayed hardware deactivation (iOS 18+ safety margin after playback
    /// drains) so rapid stop/start transitions never deactivate a newly active session.
    func deactivate() {
        stopMicrophoneModeProbe(releaseIfIdle: false)
        cancelPostStartMicVerification()
        cancelSharedAirPodsRechecks()
        cancelDualRouteRechecks()
        let hadPendingDeactivation = pendingDeactivateTask != nil
        cancelPendingDeactivation()
        activeActivityTokens.removeAll(keepingCapacity: false)
        let shouldDeactivateHardware = isSessionActive
            || sessionState == .activating
            || isSessionDesiredActive
            || isSessionConfiguredForEffectiveProfile
            || hadPendingDeactivation
        isSharedAirPodsSessionConfigured = false
        sharedAirPodsFallbackExhausted = false
        lastDualRouteEligibilitySnapshot = nil
        isDualRouteActive = false
        isDualRouteSessionConfigured = false
        isSharedAirPodsStereoReady = false
        isSessionDesiredActive = false
        isSessionConfiguredForEffectiveProfile = false
        sessionState = .inactive
        isApplyingAutoCarSwitch = false
        fallbackNotice = nil
        lastError = nil
        Self.updateEngineEnsureRequest(
            profile: activeProfile,
            intent: activeCaptureIntent,
            isDesired: false
        )
        let expectedGen = bumpHardwareOpGeneration()
        if shouldDeactivateHardware {
            if sessionActivationOverrideForTesting != nil {
                // Preserve the exact synchronous test path when activation is overridden.
                Self.attemptSessionDeactivation(
                    session: AVAudioSession.sharedInstance(),
                    context: "deactivate"
                )
            } else {
                let generationLock = hardwareOpGeneration
                let deactivateOverride = hardwareDeactivateOverrideForTesting
                let delayMs = max(0, sessionDeactivateDelayMsForTesting ?? Self.sessionDeactivateDelayMs)
                if delayMs == 0 {
                    Self.enqueueHardwareDeactivateOnSessionIOQueue(
                        expectedGen: expectedGen,
                        generationLock: generationLock,
                        deactivateOverride: deactivateOverride
                    )
                } else {
                    pendingDeactivateTask = Task { @MainActor [weak self] in
                        try? await Task.sleep(for: .milliseconds(delayMs))
                        guard let self,
                              !Task.isCancelled,
                              self.hardwareOpGeneration.withLock({ $0 }) == expectedGen else {
                            return
                        }
                        self.pendingDeactivateTask = nil
                        Self.enqueueHardwareDeactivateOnSessionIOQueue(
                            expectedGen: expectedGen,
                            generationLock: generationLock,
                            deactivateOverride: deactivateOverride
                        )
                    }
                }
            }
        }
        refreshRouteSnapshot()
    }

    private nonisolated static func performHardwareApplyOnSessionIOQueue(
        profile: KhuuAudioProfile,
        intent: AudioCaptureIntent,
        tabletopSessionMode: AVAudioSession.Mode = .videoChat,
        previousEffectiveProfile: KhuuAudioProfile
    ) -> HardwareApplyOutcome {
        let session = AVAudioSession.sharedInstance()
        do {
            switch profile {
            case .tabletopSpeakerphone:
                let tabletopNotice = try configureTabletopSpeakerphone(
                    session: session,
                    intent: intent,
                    sessionMode: tabletopSessionMode
                )
                return makeHardwareApplyOutcome(
                    effectiveProfile: .tabletopSpeakerphone,
                    fallbackNotice: tabletopNotice
                )

            case .headsetEarbuds:
                try session.setCategory(
                    .playAndRecord,
                    mode: .voiceChat,
                    options: [.allowBluetoothHFP]
                )
                try? session.setPreferredInput(nil)
                try applyPreferred48kIOConfiguration(session: session)
                try session.setActive(true, options: [])
                return makeHardwareApplyOutcome(effectiveProfile: .headsetEarbuds)

            case .carAudio:
                try configureCarAudio(session: session)
                return makeHardwareApplyOutcome(effectiveProfile: .carAudio)

            case .dualRouteWhisper:
                if hasEligibleSecondaryDeviceOnSessionIOQueue(session: session) {
                    do {
                        try session.setCategory(
                            .multiRoute,
                            mode: .dualRoute,
                            options: [.allowBluetoothHFP]
                        )
                        try applyPreferred48kIOConfiguration(session: session)
                        try session.setActive(true, options: [])
                        configureBuiltInMicDataSourceWithoutPinningInput(session: session, intent: intent)

                        let rawOutputs: [(AVAudioSession.Port, Int?)] = session.currentRoute.outputs.map { desc in
                            let count = desc.channels?.count
                            return (desc.portType, (count ?? 0) > 0 ? count : nil)
                        }
                        let reconciled = DualRouteChannelTopology.reconcileOutputChannelCounts(
                            outputs: rawOutputs,
                            totalOutputChannels: session.outputNumberOfChannels
                        )
                        let topology = DualRouteChannelTopology.compute(outputs: reconciled)
                        if topology.supportsIndependentSplit {
                            return makeHardwareApplyOutcome(
                                effectiveProfile: .dualRouteWhisper,
                                isDualRouteActive: true,
                                isDualRouteSessionConfigured: true,
                                cancelDualRouteRechecks: true
                            )
                        }
                        return makeHardwareApplyOutcome(
                            effectiveProfile: .dualRouteWhisper,
                            isDualRouteActive: false,
                            isDualRouteSessionConfigured: true,
                            fallbackNotice: "Connecting earbuds for DualRoute Whisper…",
                            scheduleDualRouteRecheck: true
                        )
                    } catch {
                        let tabletopNotice = try configureTabletopSpeakerphone(
                            session: session,
                            intent: intent,
                            sessionMode: tabletopSessionMode
                        )
                        return makeHardwareApplyOutcome(
                            effectiveProfile: .tabletopSpeakerphone,
                            isDualRouteSessionConfigured: false,
                            fallbackNotice: tabletopNotice.map { "DualRoute unavailable; using Tabletop Speakerphone. \($0)" }
                                ?? "DualRoute unavailable; using Tabletop Speakerphone.",
                            cancelDualRouteRechecks: true
                        )
                    }
                } else {
                    let tabletopNotice = try configureTabletopSpeakerphone(
                        session: session,
                        intent: intent,
                        sessionMode: tabletopSessionMode
                    )
                    return makeHardwareApplyOutcome(
                        effectiveProfile: .tabletopSpeakerphone,
                        isDualRouteSessionConfigured: false,
                        fallbackNotice: tabletopNotice.map { "Connect earbuds for DualRoute Whisper; using Speakerphone. \($0)" }
                            ?? "Connect earbuds for DualRoute Whisper; using Speakerphone.",
                        cancelDualRouteRechecks: true
                    )
                }

            case .sharedAirPods:
                do {
                    let routeState = try configureSharedAirPods(session: session, intent: intent)
                    switch routeState {
                    case .stereoReady:
                        return makeHardwareApplyOutcome(
                            effectiveProfile: .sharedAirPods,
                            isSharedAirPodsSessionConfigured: true,
                            isSharedAirPodsStereoReady: true,
                            cancelSharedAirPodsRechecks: true
                        )
                    case .headphoneConnectedWaitingForStereo:
                        return makeHardwareApplyOutcome(
                            effectiveProfile: .sharedAirPods,
                            isSharedAirPodsSessionConfigured: true,
                            isSharedAirPodsStereoReady: false,
                            fallbackNotice: "Switching AirPods to stereo (A2DP)…",
                            scheduleSharedAirPodsRecheck: true
                        )
                    case .noHeadphoneOutput:
                        return makeHardwareApplyOutcome(
                            effectiveProfile: .tabletopSpeakerphone,
                            isSharedAirPodsSessionConfigured: true,
                            isSharedAirPodsStereoReady: false,
                            fallbackNotice: "Connect stereo AirPods or headphones for Shared AirPods; using Speakerphone.",
                            scheduleSharedAirPodsRecheck: true
                        )
                    }
                } catch {
                    Self.logger.warning(
                        "Shared AirPods configuration failed (\(error.localizedDescription, privacy: .public)); falling back to Tabletop Speakerphone"
                    )
                    let tabletopNotice = try configureTabletopSpeakerphone(
                        session: session,
                        intent: intent,
                        sessionMode: tabletopSessionMode
                    )
                    return makeHardwareApplyOutcome(
                        effectiveProfile: .tabletopSpeakerphone,
                        isSharedAirPodsSessionConfigured: false,
                        isSharedAirPodsStereoReady: false,
                        fallbackNotice: tabletopNotice.map { "Shared AirPods unavailable; using Tabletop Speakerphone. \($0)" }
                            ?? "Shared AirPods unavailable; using Tabletop Speakerphone."
                    )
                }
            }
        } catch {
            attemptSessionDeactivation(session: session, context: "apply failure")
            return makeHardwareApplyErrorOutcome(
                effectiveProfile: previousEffectiveProfile,
                error: error
            )
        }
    }

    private nonisolated static func makeHardwareApplyOutcome(
        effectiveProfile: KhuuAudioProfile,
        isDualRouteActive: Bool = false,
        isDualRouteSessionConfigured: Bool = false,
        isSharedAirPodsSessionConfigured: Bool = false,
        isSharedAirPodsStereoReady: Bool? = nil,
        fallbackNotice: String? = nil,
        errorMessage: String? = nil,
        cancelSharedAirPodsRechecks: Bool = false,
        scheduleSharedAirPodsRecheck: Bool = false,
        cancelDualRouteRechecks: Bool = false,
        scheduleDualRouteRecheck: Bool = false
    ) -> HardwareApplyOutcome {
        HardwareApplyOutcome(
            effectiveProfile: effectiveProfile,
            isDualRouteActive: isDualRouteActive,
            isDualRouteSessionConfigured: isDualRouteSessionConfigured,
            isSharedAirPodsSessionConfigured: isSharedAirPodsSessionConfigured,
            isSharedAirPodsStereoReady: isSharedAirPodsStereoReady,
            fallbackNotice: fallbackNotice,
            errorMessage: errorMessage,
            cancelSharedAirPodsRechecks: cancelSharedAirPodsRechecks,
            scheduleSharedAirPodsRecheck: scheduleSharedAirPodsRecheck,
            cancelDualRouteRechecks: cancelDualRouteRechecks,
            scheduleDualRouteRecheck: scheduleDualRouteRecheck
        )
    }

    private nonisolated static func makeHardwareApplyErrorOutcome(
        effectiveProfile: KhuuAudioProfile,
        error: Error
    ) -> HardwareApplyOutcome {
        makeHardwareApplyOutcome(
            effectiveProfile: effectiveProfile,
            errorMessage: "Audio session error: \(error.localizedDescription)"
        )
    }

    private nonisolated static func applyPreferred48kIOConfiguration(session: AVAudioSession) throws {
        try session.setPreferredSampleRate(Self.preferredHardwareSampleRate)
        try session.setPreferredIOBufferDuration(Self.preferredHardwareIOBufferDuration)
        try? session.setAllowHapticsAndSystemSoundsDuringRecording(true)
    }

    private nonisolated static func attemptSessionDeactivation(session: AVAudioSession, context: String) {
        do {
            try session.setActive(false, options: [.notifyOthersOnDeactivation])
        } catch {
            // Passing `false`/already-inactive sessions can throw; log for diagnostics instead of swallowing.
            Self.logger.debug(
                "Audio session deactivation during \(context, privacy: .public) skipped/failed: \(error.localizedDescription, privacy: .public)"
            )
        }
    }

    func setHardwareInputMuted(_ muted: Bool) {
        if #available(iOS 17.0, *) {
            lastSelfMuteSet = (muted, currentUptime())
            Self.enqueueHardwareInputMute(muted)
        }
    }

    /// Presents the iOS system Microphone Mode picker (Voice Isolation / Standard / Wide Spectrum).
    ///
    /// iOS silently ignores `AVCaptureDevice.showSystemUserInterface(.microphoneModes)` unless
    /// microphone permission is granted and an active VPIO audio capture engine is running.
    /// When no live session is active, this activates the audio session and delegates to the shared
    /// non-MainActor `LiveAudioEngine` probe tap, then tears it down once the system sheet closes.
    func presentSystemMicrophoneModes(
        isCaptureAlreadyActive: Bool = false,
        startProbe: (@Sendable () async throws -> Void)? = nil,
        stopProbe: (@MainActor () -> Void)? = nil
    ) async {
        guard !isPreparingMicrophoneMode else { return }
        fallbackNotice = nil
        lastError = nil

        if isCaptureAlreadyActive {
            AVCaptureDevice.showSystemUserInterface(.microphoneModes)
            return
        }

        isPreparingMicrophoneMode = true
        defer { isPreparingMicrophoneMode = false }

        stopMicrophoneModeProbe(releaseIfIdle: false)
        micModeProbeGeneration &+= 1
        let expectedGen = micModeProbeGeneration

        switch AVAudioApplication.shared.recordPermission {
        case .denied:
            fallbackNotice = "Allow Microphone access in iOS Settings to choose an iOS Mic Mode."
            return
        case .undetermined:
            let granted = await AVAudioApplication.requestRecordPermission()
            guard micModeProbeGeneration == expectedGen else { return }
            guard granted else {
                fallbackNotice = "Allow Microphone access in iOS Settings to choose an iOS Mic Mode."
                return
            }
        case .granted:
            break
        @unknown default:
            break
        }

        do {
            guard micModeProbeGeneration == expectedGen else { return }
            let hadActiveSession = isSessionActive
                || sessionState == .activating
                || isSessionDesiredActive
                || !activeActivityTokens.isEmpty
            ensureActive(profile: activeProfile, intent: activeCaptureIntent)
            micModeProbeActivatedSession = !hadActiveSession && (isSessionActive || sessionState == .activating)
            if let startProbe {
                try await startProbe()
                guard micModeProbeGeneration == expectedGen else {
                    stopProbe?()
                    cleanupTemporaryMicModeActivation()
                    return
                }
                isMicModeProbeActive = true
                stopMicModeProbeHandler = stopProbe
                didResignActiveDuringMicModeProbe = false
                // Safety cap so the temporary mic probe never stays running indefinitely (e.g. Simulator).
                micModeProbeCleanupTask = Task { @MainActor [weak self] in
                    try? await Task.sleep(for: .seconds(Self.microphoneModeProbeTimeoutSeconds))
                    guard let self, !Task.isCancelled, self.micModeProbeGeneration == expectedGen else { return }
                    self.refreshRouteSnapshot()
                    self.stopMicrophoneModeProbe()
                }
                // Give mediaserverd a brief beat to register the active VPIO input client before presenting.
                try? await Task.sleep(for: .milliseconds(Self.microphoneModeProbeSettleDelayMs))
                guard isMicModeProbeActive, micModeProbeGeneration == expectedGen else {
                    cleanupTemporaryMicModeActivation()
                    return
                }
            }
            AVCaptureDevice.showSystemUserInterface(.microphoneModes)
        } catch {
            if micModeProbeGeneration == expectedGen {
                let activatedForProbe = micModeProbeActivatedSession
                stopMicrophoneModeProbe(releaseIfIdle: false)
                lastError = "Unable to open iOS Mic Mode picker: \(error.localizedDescription)"
                // Release the temporary activation instead of leaking an active AVAudioSession.
                cleanupTemporaryMicModeActivation(wasActivated: activatedForProbe)
            }
        }
    }

    /// Clears the temporary probe activation when it was created solely for the system mic-mode picker.
    private func cleanupTemporaryMicModeActivation(wasActivated: Bool? = nil) {
        let activated = wasActivated ?? micModeProbeActivatedSession
        guard activated else { return }
        micModeProbeActivatedSession = false
        isPreparingMicrophoneMode = false
        releaseActivityIfIdle()
    }

    /// Stops any temporary microphone-mode probe tap started from Settings and releases a
    /// session that was activated solely for the probe when no other audio activity is running.
    func stopMicrophoneModeProbe(releaseIfIdle: Bool = true) {
        micModeProbeGeneration &+= 1
        micModeProbeCleanupTask?.cancel()
        micModeProbeCleanupTask = nil
        didResignActiveDuringMicModeProbe = false
        let wasProbeActive = isMicModeProbeActive
        if wasProbeActive {
            isMicModeProbeActive = false
            let handler = stopMicModeProbeHandler
            stopMicModeProbeHandler = nil
            handler?()
        } else {
            stopMicModeProbeHandler = nil
        }
        let activatedSession = micModeProbeActivatedSession
        if releaseIfIdle, activatedSession, activeActivityTokens.isEmpty {
            // Preparation is still in flight; keep the flag so the generation-mismatch /
            // catch cleanup path releases the temporary activation for us.
            guard !isPreparingMicrophoneMode else { return }
            micModeProbeActivatedSession = false
            releaseActivityIfIdle()
        } else {
            micModeProbeActivatedSession = false
        }
    }

    /// Resolves the `AVAudioSession.Mode` for tabletop speakerphone.
    /// Defaults to `.videoChat` (hands-free speakerphone conferencing, preserved by `AUVoiceIO`);
    /// `"voiceChat"` is retained solely as a DevSettings A/B comparison override.
    nonisolated static func resolvedTabletopSessionMode(_ modeKey: String) -> AVAudioSession.Mode {
        modeKey == "voiceChat" ? .voiceChat : .videoChat
    }

    /// Category options for the tabletop speakerphone profile.
    /// Strictly omits `.farFieldInput` (an iOS 26.2 Bluetooth HFP accessory option that triggers
    /// CoreAudio `'!pri'` errors without `.allowBluetoothHFP`) and omits `.allowBluetoothHFP` so
    /// pocketed AirPods cannot hijack tabletop speakerphone audio.
    nonisolated static func tabletopSpeakerphoneOptions(
        for _: AudioCaptureIntent
    ) -> AVAudioSession.CategoryOptions {
        [.defaultToSpeaker]
    }

    /// Deterministic tabletop speakerphone activation sequence:
    /// 1. Configure `.playAndRecord` + `.videoChat` (default) + `[.defaultToSpeaker]` and 48 kHz / 10 ms IO.
    /// 2. Call `setActive(true)`.
    /// 3. Immediately pin `.builtInMic` via `setPreferredInput` (since `.videoChat` implicitly enables
    ///    `.allowBluetoothHFP` inside CoreAudio).
    /// 4. Select `.front` -> `.top`/`.upper` `.omnidirectional` (explicitly disqualifying `.back`).
    @discardableResult
    private nonisolated static func configureTabletopSpeakerphone(
        session: AVAudioSession,
        intent: AudioCaptureIntent,
        sessionMode: AVAudioSession.Mode = .videoChat
    ) throws -> String? {
        try session.setCategory(
            .playAndRecord,
            mode: sessionMode,
            options: tabletopSpeakerphoneOptions(for: intent)
        )
        try applyPreferred48kIOConfiguration(session: session)
        try session.setActive(true, options: [])
        _ = verifyAndRepinTabletopBuiltInMic(session: session, intent: intent, forcePin: true)
        if session.currentRoute.outputs.contains(where: { $0.portType == .bluetoothHFP }) {
            // `.videoChat` implicitly enables HFP; force output back to the speaker so tabletop
            // fallback never plays out of AirPods.
            try? session.overrideOutputAudioPort(.speaker)
        }
        return nil
    }

    /// Verifies `.builtInMic` and upward `.front` -> `.top`/`.upper` `.omnidirectional` selection
    /// and re-applies when drifted (e.g., 150 ms after `engine.start()` or on route change).
    /// Returns `true` if a hardware session write was performed.
    @discardableResult
    nonisolated static func verifyAndRepinTabletopBuiltInMic(
        session: AVAudioSession,
        intent: AudioCaptureIntent,
        forcePin: Bool = false
    ) -> Bool {
        guard let builtInMic = session.availableInputs?.first(where: { $0.portType == .builtInMic }) else {
            if forcePin {
                try? session.setPreferredInput(nil)
            }
            return false
        }
        let currentInputPorts = session.currentRoute.inputs.map(\.portType)
        let isBuiltInActive = currentInputPorts.first == .builtInMic
        let dataSources = builtInMic.dataSources ?? []
        let desiredPatterns = desiredPolarPatterns(for: intent)
        let orderedSources = intent == .tabletopFarField
            ? prioritizedFarFieldDataSources(dataSources)
            : dataSources
        let bestCandidate: (source: AVAudioSessionDataSourceDescription, pattern: AVAudioSession.PolarPattern)? = {
            for pattern in desiredPatterns {
                for source in orderedSources {
                    if let supported = source.supportedPolarPatterns, supported.contains(pattern) {
                        return (source, pattern)
                    }
                }
            }
            return nil
        }()

        let selectedSource = builtInMic.selectedDataSource
        let selectedPattern = selectedSource?.selectedPolarPattern
        let needsRepin = forcePin || needsBuiltInMicRepin(
            currentInputPorts: currentInputPorts,
            selectedOrientation: selectedSource?.orientation,
            selectedLocation: selectedSource?.location,
            selectedPolarPattern: selectedPattern,
            desiredOrientation: bestCandidate?.source.orientation,
            desiredLocation: bestCandidate?.source.location,
            desiredPolarPattern: bestCandidate?.pattern
        )
        guard needsRepin else { return false }

        if forcePin || !isBuiltInActive {
            try? session.setPreferredInput(builtInMic)
        }
        try? configureBuiltInMicPolarPattern(session: session, intent: intent)
        return true
    }

    /// Pure, unit-testable drift predicate for post-start / route-change tabletop mic verification.
    nonisolated static func needsBuiltInMicRepin(
        currentInputPorts: [AVAudioSession.Port],
        selectedOrientation: AVAudioSession.Orientation?,
        selectedLocation: AVAudioSession.Location?,
        selectedPolarPattern: AVAudioSession.PolarPattern?,
        desiredOrientation: AVAudioSession.Orientation?,
        desiredLocation: AVAudioSession.Location?,
        desiredPolarPattern: AVAudioSession.PolarPattern?
    ) -> Bool {
        if currentInputPorts.first != .builtInMic {
            return true
        }
        if selectedOrientation == .back {
            return true
        }
        if let desiredPolarPattern, selectedPolarPattern != desiredPolarPattern {
            return true
        }
        if let desiredOrientation, selectedOrientation != desiredOrientation {
            return true
        }
        if desiredOrientation == nil, let desiredLocation, selectedLocation != desiredLocation {
            return true
        }
        return false
    }

    private func cancelPostStartMicVerification() {
        postStartMicVerifyGeneration &+= 1
        postStartMicVerifyTask?.cancel()
        postStartMicVerifyTask = nil
    }

    private func currentMicVerificationAction() -> MicVerificationAction? {
        if effectiveProfile == .dualRouteWhisper || isDualRouteSessionConfigured {
            return .configureDualRouteDataSource
        }
        if effectiveProfile == .sharedAirPods || isSharedAirPodsSessionConfigured {
            return .pinBuiltInMic
        }
        if effectiveProfile == .tabletopSpeakerphone, activeCaptureIntent == .tabletopFarField {
            return .pinBuiltInMic
        }
        return nil
    }

    private nonisolated static func performMicVerificationOnSessionIOQueue(
        action: MicVerificationAction,
        intent: AudioCaptureIntent,
        testHook: (@Sendable (AudioCaptureIntent) -> Bool)?
    ) -> Bool {
        if let testHook {
            return testHook(intent)
        }
        switch action {
        case .pinBuiltInMic:
            return verifyAndRepinTabletopBuiltInMic(
                session: AVAudioSession.sharedInstance(),
                intent: intent,
                forcePin: false
            )
        case .configureDualRouteDataSource:
            let session = AVAudioSession.sharedInstance()
            guard dualRouteBuiltInMicDataSourceNeedsRefresh(session: session, intent: intent) else {
                return false
            }
            configureBuiltInMicDataSourceWithoutPinningInput(session: session, intent: intent)
            return true
        }
    }

    /// Schedules a 150 ms post-`engine.start()` verification pass that inspects `.builtInMic` and
    /// upward `.front` `.omnidirectional` selection and re-applies if `AUVoiceIO` reset them.
    func schedulePostEngineStartMicVerification() {
        guard isSessionDesiredActive,
              let action = currentMicVerificationAction() else {
            return
        }
        cancelPostStartMicVerification()
        let verifyGen = postStartMicVerifyGeneration
        let expectedHwGen = hardwareOpGeneration.withLock { $0 }
        let intent = activeCaptureIntent
        let delayMs = max(0, postStartMicVerifyDelayMsForTesting ?? Self.postStartMicVerifyDelayMs)
        let generationLock = hardwareOpGeneration
        let testHook = postStartMicVerifyHookForTesting

        postStartMicVerifyTask = Task { @MainActor [weak self] in
            if delayMs > 0 {
                try? await Task.sleep(for: .milliseconds(delayMs))
            }
            guard let self,
                  !Task.isCancelled,
                  self.postStartMicVerifyGeneration == verifyGen,
                  self.isSessionActive,
                  self.isSessionDesiredActive,
                  self.currentMicVerificationAction() == action else {
                return
            }
            self.postStartMicVerifyTask = nil
            Self.sessionIOQueue.async { [weak self] in
                guard generationLock.withLock({ $0 }) == expectedHwGen else { return }
                let didWrite = Self.performMicVerificationOnSessionIOQueue(
                    action: action,
                    intent: intent,
                    testHook: testHook
                )
                guard didWrite, let self else { return }
                Task { @MainActor in
                    guard self.hardwareOpGeneration.withLock({ $0 }) == expectedHwGen else { return }
                    self.lastSelfApplyUptime = self.currentUptime()
                    self.refreshRouteSnapshot()
                }
            }
        }
    }

    private func enqueueRouteChangeTabletopMicVerificationIfNeeded() {
        guard isSessionDesiredActive,
              isSessionActive,
              let action = currentMicVerificationAction() else {
            return
        }
        let now = currentUptime()
        guard (now - lastRouteMicRepinUptime) >= Self.routeMicRepinCooldownSeconds else {
            return
        }
        lastRouteMicRepinUptime = now
        let expectedHwGen = hardwareOpGeneration.withLock { $0 }
        let intent = activeCaptureIntent
        let generationLock = hardwareOpGeneration
        let testHook = postStartMicVerifyHookForTesting
        Self.sessionIOQueue.async { [weak self] in
            guard generationLock.withLock({ $0 }) == expectedHwGen else { return }
            let didWrite = Self.performMicVerificationOnSessionIOQueue(
                action: action,
                intent: intent,
                testHook: testHook
            )
            guard didWrite, let self else { return }
            Task { @MainActor in
                guard self.hardwareOpGeneration.withLock({ $0 }) == expectedHwGen else { return }
                self.lastSelfApplyUptime = self.currentUptime()
                self.refreshRouteSnapshot()
            }
        }
    }

    /// Configures A2DP stereo headphone output while capturing from the built-in mic.
    /// `.allowBluetoothA2DP` (without `.allowBluetoothHFP`) keeps AirPods in stereo media mode so
    /// independent left/right channel panning reaches each earbud; HFP would collapse playback to mono.
    private nonisolated static func configureSharedAirPods(
        session: AVAudioSession,
        intent: AudioCaptureIntent,
        allowHfpDeactivate: Bool = true
    ) throws -> AudioRouteController.SharedAirPodsRouteState {
        // Deactivate only an existing HFP (call-mode) Bluetooth link so iOS renegotiates the
        // AirPods as A2DP. Never tear down an already-non-HFP session (e.g. mid-capture recheck).
        let hasHfpRoute = session.currentRoute.outputs.contains(where: { $0.portType == .bluetoothHFP })
            || session.currentRoute.inputs.contains(where: { $0.portType == .bluetoothHFP })
        if allowHfpDeactivate && hasHfpRoute {
            try? session.setActive(false, options: [.notifyOthersOnDeactivation])
        }

        try session.setCategory(
            .playAndRecord,
            mode: .default,
            options: [.allowBluetoothA2DP]
        )
        // Ask for stereo output explicitly; A2DP is stereo, but playAndRecord can otherwise
        // settle on a mono output format on some routes.
        try? session.setPreferredOutputNumberOfChannels(2)
        try applyPreferred48kIOConfiguration(session: session)
        try session.setActive(true, options: [])
        // Always pin the built-in mic after activation so capture uses the phone array with A2DP output.
        _ = verifyAndRepinTabletopBuiltInMic(session: session, intent: intent, forcePin: true)

        return Self.sharedAirPodsRouteState(
            outputs: session.currentRoute.outputs.map { ($0.portType, $0.channels?.count) },
            totalOutputChannels: session.outputNumberOfChannels
        )
    }

    /// Runs the one-shot Shared AirPods negotiation pass on `sessionIOQueue` so the main
    /// thread never blocks on `AVAudioSession` XPC. Returns nil when a newer hardware
    /// operation superseded this recheck before it could touch the session.
    private nonisolated static func configureSharedAirPodsOnSessionIOQueue(
        intent: AudioCaptureIntent,
        allowHfpDeactivate: Bool = true,
        generationLock: OSAllocatedUnfairLock<UInt64>,
        expectedGeneration: UInt64
    ) async -> AudioRouteController.SharedAirPodsRouteState? {
        await withCheckedContinuation { continuation in
            sessionIOQueue.async {
                guard generationLock.withLock({ $0 }) == expectedGeneration else {
                    continuation.resume(returning: nil)
                    return
                }
                let state = try? configureSharedAirPods(
                    session: AVAudioSession.sharedInstance(),
                    intent: intent,
                    allowHfpDeactivate: allowHfpDeactivate
                )
                continuation.resume(returning: state)
            }
        }
    }

    private func liveSharedAirPodsRouteState() -> AudioRouteController.SharedAirPodsRouteState {
        if let override = sharedAirPodsRouteStateOverrideForTesting {
            return override()
        }
        let session = AVAudioSession.sharedInstance()
        return Self.sharedAirPodsRouteState(
            outputs: session.currentRoute.outputs.map { ($0.portType, $0.channels?.count) },
            totalOutputChannels: session.outputNumberOfChannels
        )
    }

    private func cancelSharedAirPodsRechecks() {
        sharedAirPodsRecheckGeneration &+= 1
        sharedAirPodsRecheckTask?.cancel()
        sharedAirPodsRecheckTask = nil
    }

    /// Waits for iOS to finish switching AirPods from mono HFP to stereo A2DP, nudging the
    /// Bluetooth negotiation once, then either confirms stereo or reports the mono/HFP state.
    private func scheduleSharedAirPodsRecheck() {
        cancelSharedAirPodsRechecks()
        let generation = sharedAirPodsRecheckGeneration
        let configuredDelays = sharedAirPodsRecheckDelaysMsForTesting ?? Self.sharedAirPodsRecheckDelaysMs
        let delaysMs = configuredDelays.isEmpty ? Self.sharedAirPodsRecheckDelaysMs : configuredDelays
        sharedAirPodsRecheckTask = Task { @MainActor [weak self] in
            for (index, delayMs) in delaysMs.enumerated() {
                try? await Task.sleep(for: .milliseconds(delayMs))
                guard let self, !Task.isCancelled,
                      self.sharedAirPodsRecheckGeneration == generation,
                      self.activeProfile == .sharedAirPods,
                      self.isSessionDesiredActive else { return }

                let routeState = self.liveSharedAirPodsRouteState()
                guard let resolvedRouteState = await self.nudgedSharedAirPodsRouteState(
                    from: routeState,
                    generation: generation,
                    index: index
                ) else { return }
                switch resolvedRouteState {
                case .stereoReady:
                    self.sharedAirPodsFallbackExhausted = false
                    self.isSharedAirPodsStereoReady = true
                    self.isSharedAirPodsSessionConfigured = true
                    self.effectiveProfile = .sharedAirPods
                    self.fallbackNotice = nil
                    self.sharedAirPodsRecheckTask = nil
                    self.refreshRouteSnapshot()
                    self.onRouteDidChange?()
                    return
                case .noHeadphoneOutput:
                    self.effectiveProfile = .tabletopSpeakerphone
                    self.isSharedAirPodsStereoReady = false
                    let notice = "Connect stereo AirPods or headphones for Shared AirPods; using Speakerphone."
                    self.fallbackNotice = notice
                    if index == delaysMs.count - 1 {
                        // No AirPods appeared during the grace window: hand back to the full
                        // tabletop speakerphone configuration and latch the fallback so route
                        // notifications cannot loop apply() forever.
                        self.sharedAirPodsFallbackExhausted = true
                        self.isSharedAirPodsSessionConfigured = false
                        self.sharedAirPodsRecheckTask = nil
                        self.reconfigureHardwareAfterSharedAirPodsFallback(
                            profile: .tabletopSpeakerphone,
                            fallbackNotice: notice
                        )
                        self.refreshRouteSnapshot()
                        self.onRouteDidChange?()
                    }
                case .headphoneConnectedWaitingForStereo:
                    if index == delaysMs.count - 1 {
                        let fallbackProfile = Self.sharedAirPodsExhaustionFallbackProfile(
                            for: resolvedRouteState
                        )
                        let notice = fallbackProfile == .headsetEarbuds
                            ? "AirPods are on mono call audio (HFP). Stereo split needs A2DP — disconnect and reconnect the AirPods."
                            : "AirPods are on mono call audio (HFP). Connect stereo AirPods or headphones for Shared AirPods; using Speakerphone."
                        self.sharedAirPodsFallbackExhausted = true
                        self.effectiveProfile = fallbackProfile
                        self.fallbackNotice = notice
                        self.isSharedAirPodsStereoReady = false
                        self.isSharedAirPodsSessionConfigured = false
                        self.sharedAirPodsRecheckTask = nil
                        self.reconfigureHardwareAfterSharedAirPodsFallback(
                            profile: fallbackProfile,
                            fallbackNotice: notice
                        )
                        self.refreshRouteSnapshot()
                        self.onRouteDidChange?()
                    }
                }
            }
        }
    }

    /// Resolves the safe fallback profile when the Shared AirPods A2DP recheck ladder exhausts.
    /// Mono HFP still has a headset output, so use the isolated headset path; no headset output
    /// falls all the way back to the tabletop speakerphone.
    nonisolated static func sharedAirPodsExhaustionFallbackProfile(
        for routeState: AudioRouteController.SharedAirPodsRouteState
    ) -> KhuuAudioProfile {
        switch routeState {
        case .noHeadphoneOutput:
            return .tabletopSpeakerphone
        case .headphoneConnectedWaitingForStereo, .stereoReady:
            return .headsetEarbuds
        }
    }

    private func nudgedSharedAirPodsRouteState(
        from routeState: AudioRouteController.SharedAirPodsRouteState,
        generation: UInt64,
        index: Int
    ) async -> AudioRouteController.SharedAirPodsRouteState? {
        guard routeState == .headphoneConnectedWaitingForStereo, index == 1 else {
            return routeState
        }
        // Route-state test overrides must stay deterministic and never touch real hardware.
        guard sharedAirPodsRouteStateOverrideForTesting == nil else {
            return routeState
        }
        // One extra negotiation pass for a slow HFP -> A2DP switch.
        if sessionActivationOverrideForTesting != nil {
            // Preserve the deterministic synchronous test path when activation is overridden.
            if let nudged = try? Self.configureSharedAirPods(
                session: AVAudioSession.sharedInstance(),
                intent: activeCaptureIntent,
                allowHfpDeactivate: false
            ) {
                return nudged
            }
            return routeState
        }
        let intent = activeCaptureIntent
        let expectedGen = hardwareOpGeneration.withLock { $0 }
        let nudged = await Self.configureSharedAirPodsOnSessionIOQueue(
            intent: intent,
            allowHfpDeactivate: false,
            generationLock: hardwareOpGeneration,
            expectedGeneration: expectedGen
        )
        guard !Task.isCancelled,
              sharedAirPodsRecheckGeneration == generation,
              activeProfile == .sharedAirPods,
              isSessionDesiredActive,
              hardwareOpGeneration.withLock({ $0 }) == expectedGen else { return nil }
        return nudged ?? routeState
    }

    /// Reconfigures hardware to a safe fallback after Shared AirPods negotiation exhausts.
    /// Bounded to one extra tabletop retry if the preferred fallback fails, and never leaves the
    /// coordinator claiming `.active` while the hardware reconfigure failed.
    private func reconfigureHardwareAfterSharedAirPodsFallback(
        profile: KhuuAudioProfile,
        fallbackNotice: String
    ) {
        // Route-state test overrides must stay deterministic and never touch real hardware.
        guard sharedAirPodsRouteStateOverrideForTesting == nil else { return }
        let intent = activeCaptureIntent

        // Preserve the deterministic synchronous test path when activation is overridden.
        if sessionActivationOverrideForTesting != nil {
            var outcome = Self.performHardwareApplyOnSessionIOQueue(
                profile: profile,
                intent: intent,
                previousEffectiveProfile: profile
            )
            if outcome.errorMessage != nil, profile != .tabletopSpeakerphone {
                outcome = Self.performHardwareApplyOnSessionIOQueue(
                    profile: .tabletopSpeakerphone,
                    intent: intent,
                    previousEffectiveProfile: profile
                )
            }
            if let error = outcome.errorMessage {
                lastError = error
                isSessionConfiguredForEffectiveProfile = false
                isSessionDesiredActive = false
                sessionState = .failed
                Self.updateEngineEnsureRequest(profile: activeProfile, intent: intent, isDesired: false)
            } else {
                lastError = nil
                effectiveProfile = outcome.effectiveProfile
                isSessionConfiguredForEffectiveProfile = true
                isSessionDesiredActive = true
                sessionState = .active
                Self.updateEngineEnsureRequest(profile: activeProfile, intent: intent, isDesired: true)
            }
            self.fallbackNotice = fallbackNotice
            refreshRouteSnapshot()
            return
        }

        let generationLock = hardwareOpGeneration
        let expectedGen = hardwareOpGeneration.withLock { $0 }
        let previousEffective = effectiveProfile
        sessionState = .activating
        isSessionConfiguredForEffectiveProfile = false
        Self.sessionIOQueue.async { [weak self] in
            guard generationLock.withLock({ $0 }) == expectedGen else { return }
            var outcome = Self.performHardwareApplyOnSessionIOQueue(
                profile: profile,
                intent: intent,
                previousEffectiveProfile: previousEffective
            )
            if outcome.errorMessage != nil, profile != .tabletopSpeakerphone {
                let retry = Self.performHardwareApplyOnSessionIOQueue(
                    profile: .tabletopSpeakerphone,
                    intent: intent,
                    previousEffectiveProfile: profile
                )
                if retry.errorMessage == nil {
                    outcome = Self.makeHardwareApplyOutcome(
                        effectiveProfile: retry.effectiveProfile,
                        isDualRouteActive: retry.isDualRouteActive,
                        isSharedAirPodsSessionConfigured: false,
                        isSharedAirPodsStereoReady: retry.isSharedAirPodsStereoReady,
                        fallbackNotice: retry.fallbackNotice,
                        cancelSharedAirPodsRechecks: true
                    )
                } else {
                    outcome = retry
                }
            }
            guard let self else { return }
            let resolvedOutcome = outcome
            Task { @MainActor in
                guard self.hardwareOpGeneration.withLock({ $0 }) == expectedGen else { return }
                self.finishHardwareApply(outcome: resolvedOutcome)
                self.fallbackNotice = fallbackNotice
                self.sharedAirPodsRecheckTask = nil
                self.onRouteDidChange?()
            }
        }
    }

    private func cancelDualRouteRechecks() {
        dualRouteRecheckGeneration &+= 1
        dualRouteRecheckTask?.cancel()
        dualRouteRecheckTask = nil
    }

    /// Bounded, generation-fenced ladder that waits for HFP SCO / secondary output channels to
    /// appear after `.multiRoute` + `.dualRoute` activation without ever calling `setActive(false)`.
    private func scheduleDualRouteRecheck() {
        cancelDualRouteRechecks()
        let generation = dualRouteRecheckGeneration
        let configuredDelays = dualRouteRecheckDelaysMsForTesting ?? Self.dualRouteRecheckDelaysMs
        let delaysMs = configuredDelays.isEmpty ? Self.dualRouteRecheckDelaysMs : configuredDelays
        dualRouteRecheckTask = Task { @MainActor [weak self] in
            for (index, delayMs) in delaysMs.enumerated() {
                try? await Task.sleep(for: .milliseconds(delayMs))
                guard let self, !Task.isCancelled,
                      self.dualRouteRecheckGeneration == generation,
                      self.activeProfile == .dualRouteWhisper,
                      self.isSessionDesiredActive,
                      self.isDualRouteSessionConfigured else { return }

                self.refreshRouteSnapshot()
                if self.dualRouteTopology.supportsIndependentSplit {
                    self.isDualRouteActive = true
                    self.isDualRouteSessionConfigured = true
                    self.effectiveProfile = .dualRouteWhisper
                    self.fallbackNotice = nil
                    self.cancelDualRouteRechecks()
                    self.refreshRouteSnapshot()
                    self.onRouteDidChange?()
                    return
                }
                if index == delaysMs.count - 1 {
                    self.dualRouteRecheckTask = nil
                    self.isDualRouteActive = false
                    self.isDualRouteSessionConfigured = false
                    self.reconfigureHardwareAfterDualRouteRecheckExhausted()
                    return
                }
            }
        }
    }

    private func reconfigureHardwareAfterDualRouteRecheckExhausted() {
        let notice = "DualRoute split unavailable; using Tabletop Speakerphone."
        isDualRouteActive = false
        isDualRouteSessionConfigured = false
        let intent = activeCaptureIntent
        let previousEffective = effectiveProfile
        effectiveProfile = .tabletopSpeakerphone
        fallbackNotice = notice

        // Preserve the deterministic synchronous test path when activation is overridden.
        if sessionActivationOverrideForTesting != nil {
            let outcome = Self.performHardwareApplyOnSessionIOQueue(
                profile: .tabletopSpeakerphone,
                intent: intent,
                previousEffectiveProfile: previousEffective
            )
            if let error = outcome.errorMessage {
                lastError = error
                isSessionConfiguredForEffectiveProfile = false
                isSessionDesiredActive = false
                sessionState = .failed
                Self.updateEngineEnsureRequest(profile: activeProfile, intent: intent, isDesired: false)
            } else {
                lastError = nil
                effectiveProfile = outcome.effectiveProfile
                isSessionConfiguredForEffectiveProfile = true
                isSessionDesiredActive = true
                sessionState = .active
                Self.updateEngineEnsureRequest(profile: activeProfile, intent: intent, isDesired: true)
            }
            cancelDualRouteRechecks()
            isDualRouteActive = false
            isDualRouteSessionConfigured = false
            fallbackNotice = notice
            lastSelfApplyUptime = currentUptime()
            refreshRouteSnapshot()
            onRouteDidChange?()
            return
        }

        let generationLock = hardwareOpGeneration
        let expectedGen = hardwareOpGeneration.withLock { $0 }
        let applyOverride = hardwareApplyOverrideForTesting
        sessionState = .activating
        isSessionConfiguredForEffectiveProfile = false
        Self.sessionIOQueue.async { [weak self] in
            guard generationLock.withLock({ $0 }) == expectedGen else { return }
            let outcome: HardwareApplyOutcome
            if let applyOverride {
                outcome = applyOverride(.tabletopSpeakerphone, intent)
            } else {
                outcome = Self.performHardwareApplyOnSessionIOQueue(
                    profile: .tabletopSpeakerphone,
                    intent: intent,
                    previousEffectiveProfile: previousEffective
                )
            }
            guard let self else { return }
            Task { @MainActor in
                guard self.hardwareOpGeneration.withLock({ $0 }) == expectedGen else { return }
                self.finishHardwareApply(outcome: outcome)
                self.cancelDualRouteRechecks()
                self.isDualRouteActive = false
                self.isDualRouteSessionConfigured = false
                self.fallbackNotice = notice
                self.refreshRouteSnapshot()
                self.onRouteDidChange?()
            }
        }
    }

    private func reapplyDualRouteIfEligibilityChanged() -> Bool {
        guard activeProfile == .dualRouteWhisper, isSessionDesiredActive else { return false }
        let eligible = hasEligibleSecondaryDevice(session: AVAudioSession.sharedInstance())
        let previous = lastDualRouteEligibilitySnapshot
        let eligibilityChanged = previous != eligible
        let mismatch = eligible != isDualRouteActive
        let isActivatingDual = sessionState == .activating && activeProfile == .dualRouteWhisper
        let isSettlingDual = isDualRouteSessionConfigured && !isDualRouteActive
        let shouldReapply = mismatch
            && !isActivatingDual
            && !isSettlingDual
            && (eligibilityChanged || previous == nil)
        lastDualRouteEligibilitySnapshot = eligible
        guard shouldReapply else { return false }
        apply(profile: .dualRouteWhisper, intent: activeCaptureIntent)
        return true
    }

    /// Configures cabin-tuned CarPlay / Car Audio routing.
    /// Avoids `.mixWithOthers` so Khuu pauses other car media during live sessions, and prefers the
    /// vehicle's `.carAudio` cabin microphone (hardware AEC) before activation. Output-only car
    /// audio (no `.carAudio` input) cleanly falls back to a far-field built-in mic capture.
    private nonisolated static func configureCarAudio(session: AVAudioSession) throws {
        let carInput = session.availableInputs?.first(where: { $0.portType == .carAudio })
        var options: AVAudioSession.CategoryOptions = [.defaultToSpeaker]
        if carInput != nil {
            options.insert(.allowBluetoothHFP)
        }
        try session.setCategory(
            .playAndRecord,
            mode: .voiceChat,
            options: options
        )
        try applyPreferred48kIOConfiguration(session: session)
        if let carInput {
            try? session.setPreferredInput(carInput)
        } else if let builtInMic = session.availableInputs?.first(where: { $0.portType == .builtInMic }) {
            // Output-only CarPlay: pin the phone's built-in mic instead of letting activation
            // drift onto a narrowband Bluetooth HFP input.
            try? session.setPreferredInput(builtInMic)
        } else {
            try? session.setPreferredInput(nil)
        }
        try session.setActive(true, options: [])
        // Re-apply the cabin mic only if activation failed to select it (avoids churning a settled route).
        if session.currentRoute.inputs.first?.portType != .carAudio,
           let carInput = session.availableInputs?.first(where: { $0.portType == .carAudio }) {
            try? session.setPreferredInput(carInput)
        }
    }

    /// Polar patterns the built-in mic may try for an intent, in preference order.
    /// Tabletop far-field capture is strictly omnidirectional: a directional capsule pointed
    /// upward at the top speaker actively suppresses the softer Thai partner across the table.
    nonisolated static func desiredPolarPatterns(
        for intent: AudioCaptureIntent
    ) -> [AVAudioSession.PolarPattern] {
        switch intent {
        case .tabletopFarField:
            return [.omnidirectional]
        case .handheldDirectional:
            return [.cardioid, .subcardioid, .omnidirectional]
        }
    }

    private nonisolated static func configureBuiltInMicPolarPattern(session: AVAudioSession, intent: AudioCaptureIntent) throws {
        guard let builtInMic = session.availableInputs?.first(where: { $0.portType == .builtInMic }) else {
            return
        }
        let dataSources = builtInMic.dataSources ?? []
        let desiredPatterns = desiredPolarPatterns(for: intent)
        let orderedSources: [AVAudioSessionDataSourceDescription]
        switch intent {
        case .tabletopFarField:
            // Prefer omnidirectional only; never fall back to a directional capsule.
            orderedSources = prioritizedFarFieldDataSources(dataSources)
        case .handheldDirectional:
            orderedSources = dataSources
        }

        for pattern in desiredPatterns {
            for source in orderedSources {
                guard let supported = source.supportedPolarPatterns, supported.contains(pattern) else {
                    continue
                }
                do {
                    try source.setPreferredPolarPattern(pattern)
                    try builtInMic.setPreferredDataSource(source)
                    try session.setPreferredInput(builtInMic)
                    return
                } catch {
                    // One failing candidate must not abort trying the remaining sources/patterns.
                    Self.logger.debug(
                        "Polar pattern fallback for source \(source.dataSourceName, privacy: .public): \(error.localizedDescription, privacy: .public)"
                    )
                }
            }
        }

        if intent == .tabletopFarField {
            // No valid non-back data source accepted omnidirectional. Clear any pinned capsule so
            // iOS keeps built-in speakerphone capture unpinned rather than selecting `.back`.
            try? builtInMic.setPreferredDataSource(nil)
            try? session.setPreferredInput(builtInMic)
        }
    }

    /// Selects the prioritized far-field / directional built-in mic data source and polar pattern
    /// WITHOUT calling `setPreferredInput(builtInMic)`. Under `.multiRoute` + `.dualRoute`,
    /// pinning a single preferred input overrides dual-device simultaneous primary+secondary routing.
    private nonisolated static func configureBuiltInMicDataSourceWithoutPinningInput(
        session: AVAudioSession,
        intent: AudioCaptureIntent
    ) {
        guard let builtInMic = session.availableInputs?.first(where: { $0.portType == .builtInMic }) else {
            return
        }
        let dataSources = builtInMic.dataSources ?? []
        let desiredPatterns = desiredPolarPatterns(for: intent)
        let orderedSources: [AVAudioSessionDataSourceDescription]
        switch intent {
        case .tabletopFarField:
            orderedSources = prioritizedFarFieldDataSources(dataSources)
        case .handheldDirectional:
            orderedSources = dataSources
        }

        for pattern in desiredPatterns {
            for source in orderedSources {
                guard let supported = source.supportedPolarPatterns, supported.contains(pattern) else {
                    continue
                }
                do {
                    try source.setPreferredPolarPattern(pattern)
                    try builtInMic.setPreferredDataSource(source)
                    return
                } catch {
                    Self.logger.debug(
                        "DataSource fallback for source \(source.dataSourceName, privacy: .public): \(error.localizedDescription, privacy: .public)"
                    )
                }
            }
        }

        if intent == .tabletopFarField {
            // Never pin the input port here; only clear a preferred data source if no candidate worked.
            try? builtInMic.setPreferredDataSource(nil)
        }
    }

    private nonisolated static func dualRouteBuiltInMicDataSourceNeedsRefresh(
        session: AVAudioSession,
        intent: AudioCaptureIntent
    ) -> Bool {
        guard let builtInMic = session.availableInputs?.first(where: { $0.portType == .builtInMic }) else {
            return false
        }
        let dataSources = builtInMic.dataSources ?? []
        let desiredPatterns = desiredPolarPatterns(for: intent)
        let orderedSources: [AVAudioSessionDataSourceDescription]
        switch intent {
        case .tabletopFarField:
            orderedSources = prioritizedFarFieldDataSources(dataSources)
        case .handheldDirectional:
            orderedSources = dataSources
        }
        var bestCandidate: (source: AVAudioSessionDataSourceDescription, pattern: AVAudioSession.PolarPattern)?
        for pattern in desiredPatterns {
            for source in orderedSources where source.supportedPolarPatterns?.contains(pattern) == true {
                bestCandidate = (source, pattern)
                break
            }
            if bestCandidate != nil { break }
        }
        guard let selectedSource = builtInMic.selectedDataSource else {
            return bestCandidate != nil
        }
        if selectedSource.orientation == .back {
            return true
        }
        guard let bestCandidate else { return false }
        if selectedSource.dataSourceID != bestCandidate.source.dataSourceID {
            return true
        }
        if selectedSource.selectedPolarPattern != bestCandidate.pattern {
            return true
        }
        return false
    }

    /// Prefers built-in mic data sources facing straight upward from the table (Front),
    /// then Top/Upper, over Bottom — and explicitly disqualifies `.back` (which points straight
    /// down into the table cavity under the camera bump when lying flat face-up).
    /// Preserves the system ordering as the stable tie-breaker.
    nonisolated static func prioritizedFarFieldDataSources(
        _ dataSources: [AVAudioSessionDataSourceDescription]
    ) -> [AVAudioSessionDataSourceDescription] {
        prioritizedFarFieldOrder(dataSources) { ($0.orientation, $0.location) }
    }

    nonisolated static func prioritizedFarFieldOrder<T>(
        _ items: [T],
        attributes: (T) -> (orientation: AVAudioSession.Orientation?, location: AVAudioSession.Location?)
    ) -> [T] {
        items.enumerated()
            .filter { attributes($0.element).orientation != .back }
            .sorted { lhs, rhs in
                let lhsAttr = attributes(lhs.element)
                let rhsAttr = attributes(rhs.element)
                let lhsPriority = farFieldDataSourcePriority(
                    orientation: lhsAttr.orientation,
                    location: lhsAttr.location
                )
                let rhsPriority = farFieldDataSourcePriority(
                    orientation: rhsAttr.orientation,
                    location: rhsAttr.location
                )
                if lhsPriority != rhsPriority { return lhsPriority < rhsPriority }
                return lhs.offset < rhs.offset
            }
            .map(\.element)
    }

    private nonisolated static func farFieldDataSourcePriority(
        orientation: AVAudioSession.Orientation?,
        location: AVAudioSession.Location?
    ) -> Int {
        // Front points straight upward from a flat tabletop and is equidistant to both sides.
        if orientation == .front {
            return 0
        }
        // Top/Upper still face forward or upward; Bottom/nil point away from the far partner.
        if orientation == .top || location == .upper {
            return 1
        }
        return 2
    }

    private func hasEligibleSecondaryDevice(session: AVAudioSession) -> Bool {
        if let override = eligibleSecondaryDeviceOverrideForTesting {
            return override()
        }
        return Self.hasEligibleSecondaryDeviceOnSessionIOQueue(session: session)
    }

    /// Pure, unit-testable DualRoute accessory discovery. Checks both available inputs (which can
    /// expose Bluetooth HFP while tabletop has explicitly excluded Bluetooth from current outputs)
    /// and current outputs (where idle `.soloAmbient` exposes AirPods as Bluetooth A2DP).
    nonisolated static func hasEligibleDualRouteAccessory(
        availableInputPorts: [AVAudioSession.Port],
        currentOutputPorts: [AVAudioSession.Port]
    ) -> Bool {
        let eligibleInputPorts: Set<AVAudioSession.Port> = [.headsetMic, .bluetoothHFP, .bluetoothLE]
        let eligibleOutputPorts: Set<AVAudioSession.Port> = [
            .headphones, .bluetoothHFP, .bluetoothA2DP, .bluetoothLE,
        ]
        return availableInputPorts.contains(where: { eligibleInputPorts.contains($0) })
            || currentOutputPorts.contains(where: { eligibleOutputPorts.contains($0) })
    }

    private nonisolated static func hasEligibleSecondaryDeviceOnSessionIOQueue(session: AVAudioSession) -> Bool {
        hasEligibleDualRouteAccessory(
            availableInputPorts: (session.availableInputs ?? []).map(\.portType),
            currentOutputPorts: session.currentRoute.outputs.map(\.portType)
        )
    }

    func currentRouteSignature() -> RouteSignature {
        RouteSignature(
            inputPortName: currentInputPortName,
            outputPortSummary: currentOutputPortSummary,
            sampleRateHz: actualInputSampleRateHz,
            isBluetooth: isBluetoothRoute,
            isCarRoute: isCarAudioRoute,
            isCarAvailable: isCarAudioAvailable,
            isNarrowband: isNarrowbandHardware,
            topology: dualRouteTopology,
            effectiveProfile: effectiveProfile,
            activeMicrophoneMode: activeMicrophoneMode,
            requiresEchoWidening: requiresEchoWidening,
            isSharedAirPodsStereoReady: isSharedAirPodsStereoReady,
            inputPortUIDs: inputPortUIDs,
            outputPortUIDs: outputPortUIDs,
            selectedDataSourceID: selectedDataSourceID
        )
    }

    func refreshRouteSnapshot() {
        let session = AVAudioSession.sharedInstance()
        let inputs = session.currentRoute.inputs
        let outputs = session.currentRoute.outputs

        currentInputPortName = inputs.isEmpty ? "None" : inputs.map(\.portName).joined(separator: " + ")
        currentOutputPortSummary = outputs.isEmpty ? "None" : outputs.map(\.portName).joined(separator: " + ")
        inputPortUIDs = inputs.map(\.uid)
        outputPortUIDs = outputs.map(\.uid)
        selectedDataSourceID = inputs.first(where: { $0.portType == .builtInMic })?.selectedDataSource?.dataSourceID

        let btPorts: Set<AVAudioSession.Port> = [.bluetoothHFP, .bluetoothA2DP, .bluetoothLE]
        isBluetoothRoute = inputs.contains(where: { btPorts.contains($0.portType) })
            || outputs.contains(where: { btPorts.contains($0.portType) })

        let externalPlaybackPorts: Set<AVAudioSession.Port> = [
            .airPlay, .bluetoothA2DP, .usbAudio, .carAudio, .lineOut,
        ]
        isExternalPlaybackRoute = outputs.contains(where: { externalPlaybackPorts.contains($0.portType) })
        requiresEchoWidening = isExternalPlaybackRoute || isBluetoothRoute

        let carDetection = CarAudioRouteDetection.detect(
            inputs: inputs.map { ($0.portType, $0.portName) },
            outputs: outputs.map { ($0.portType, $0.portName) },
            availableInputs: (session.availableInputs ?? []).map { ($0.portType, $0.portName) }
        )
        isCarAudioRoute = carDetection.isCarRouteActive
        isCarAudioAvailable = carDetection.isCarAudioAvailable
        carPortName = carDetection.carPortName
        if !isCarAudioAvailable {
            userOverrodeInCarSession = false
        }

        let rawOutputPairs: [(AVAudioSession.Port, Int?)] = outputs.map { desc in
            let count = desc.channels?.count
            return (desc.portType, (count ?? 0) > 0 ? count : nil)
        }
        let totalOutputChannels = session.outputNumberOfChannels
        outputChannelCount = max(0, totalOutputChannels)
        let reconciledOutputs = DualRouteChannelTopology.reconcileOutputChannelCounts(
            outputs: rawOutputPairs,
            totalOutputChannels: totalOutputChannels
        )
        isSharedAirPodsStereoReady = Self.hasStereoEarbudOutput(reconciledOutputs: reconciledOutputs)
        dualRouteTopology = DualRouteChannelTopology.compute(outputs: reconciledOutputs)

        let rate = Int(round(session.sampleRate))
        actualInputSampleRateHz = rate > 0 ? rate : 48_000
        isNarrowbandHardware = Self.isNarrowbandSampleRate(
            actualInputSampleRateHz,
            isBluetoothRoute: isBluetoothRoute,
            isCarAudioRoute: isCarAudioRoute
        )
        activeMicrophoneMode = AVCaptureDevice.activeMicrophoneMode
        preferredMicrophoneMode = AVCaptureDevice.preferredMicrophoneMode

        let reported = Int(round((session.ioBufferDuration + session.outputLatency) * 1000.0))
        let floorMs = isBluetoothRoute
            ? Self.bluetoothLatencyFloorMs
            : (isCarAudioRoute ? Self.carAudioLatencyFloorMs : Self.defaultLatencyFloorMs)
        outputLatencyMs = min(Self.maxOutputLatencyMs, max(floorMs, reported))
    }

    /// Evaluates whether CarPlay / `.carAudio` connected or disconnected and auto-switches profile when enabled.
    /// Returns `true` if `apply(profile:)` was invoked as a result of an auto-switch.
    @discardableResult
    func syncAutoCarAudioProfileIfNeeded() -> Bool {
        guard !isApplyingAutoCarSwitch else { return false }
        let transition = CarAudioAutoSwitchTransition.resolve(
            activeProfile: activeProfile,
            savedPreCarProfile: savedPreCarProfile,
            isCarConnected: isCarAudioAvailable,
            autoSwitchEnabled: autoSwitchForCarAudio,
            userOverrodeInCar: userOverrodeInCarSession
        )
        savedPreCarProfile = transition.savedPreCarProfile
        guard let target = transition.targetProfile else {
            return false
        }
        let switchedToCar = target == .carAudio
        let portLabel = carPortName
        let isAudioActive = isSessionDesiredActive
            || isSessionActive
            || !activeActivityTokens.isEmpty
            || isMicModeProbeActive
        isApplyingAutoCarSwitch = true
        if isAudioActive {
            apply(profile: target, intent: activeCaptureIntent)
        } else {
            // Update the preferred profile without activating AVAudioSession while idle.
            if target != .dualRouteWhisper {
                cancelDualRouteRechecks()
                isDualRouteSessionConfigured = false
            }
            activeProfile = target
            effectiveProfile = target
            fallbackNotice = nil
            lastError = nil
            Self.updateEngineEnsureRequest(
                profile: target,
                intent: activeCaptureIntent,
                isDesired: false
            )
            refreshRouteSnapshot()
            onRouteDidChange?()
        }
        isApplyingAutoCarSwitch = false
        onAutoCarProfileChanged?(switchedToCar, portLabel)
        return true
    }

    private func installNotificationObservers() {
        let center = NotificationCenter.default

        tokenBag.add(
            center.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main) { [weak self] note in
                let reasonRaw = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt
                Task { @MainActor [weak self] in
                    self?.handleRouteChangeNotification(reasonRaw: reasonRaw)
                }
            }
        )

        if #available(iOS 17.0, *) {
            tokenBag.add(
                center.addObserver(
                    forName: AVAudioApplication.inputMuteStateChangeNotification,
                    object: nil,
                    queue: .main
                ) { [weak self] note in
                    guard let muted = note.userInfo?[AVAudioApplication.muteStateKey] as? Bool else { return }
                    Task { @MainActor [weak self] in
                        self?.handleHardwareMuteNotification(muted)
                    }
                }
            )
        }

        tokenBag.add(
            center.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] note in
                let typeRaw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
                let optsRaw = note.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
                Task { @MainActor [weak self] in
                    self?.handleInterruption(typeRaw: typeRaw, optionsRaw: optsRaw)
                }
            }
        )

        tokenBag.add(
            center.addObserver(forName: AVAudioSession.mediaServicesWereResetNotification, object: nil, queue: .main) { [weak self] _ in
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    self.isSessionConfiguredForEffectiveProfile = false
                    self.isDualRouteSessionConfigured = false
                    self.cancelDualRouteRechecks()
                    self.sessionState = .inactive
                    if self.isSessionDesiredActive {
                        self.apply(profile: self.activeProfile, intent: self.activeCaptureIntent)
                    } else {
                        self.refreshRouteSnapshot()
                    }
                    self.onMediaServicesReset?()
                }
            }
        )

        tokenBag.add(
            center.addObserver(forName: UIApplication.willResignActiveNotification, object: nil, queue: .main) { [weak self] _ in
                Task { @MainActor [weak self] in
                    guard let self, self.isMicModeProbeActive else { return }
                    self.didResignActiveDuringMicModeProbe = true
                }
            }
        )

        tokenBag.add(
            center.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    self.refreshRouteSnapshot()
                    if self.isSessionDesiredActive {
                        self.syncAutoCarAudioProfileIfNeeded()
                    }
                    if self.isSessionDesiredActive,
                       self.activeProfile == .dualRouteWhisper {
                        _ = self.reapplyDualRouteIfEligibilityChanged()
                    }
                    if self.isSessionDesiredActive,
                       self.activeProfile == .sharedAirPods {
                        let activatingShared = self.sessionState == .activating
                            && self.activeProfile == .sharedAirPods
                        switch self.liveSharedAirPodsRouteState() {
                        case .stereoReady:
                            self.sharedAirPodsFallbackExhausted = false
                            if self.effectiveProfile != .sharedAirPods {
                                if !activatingShared {
                                    self.apply(profile: .sharedAirPods, intent: self.activeCaptureIntent)
                                }
                            } else if self.fallbackNotice != nil {
                                self.isSharedAirPodsStereoReady = true
                                self.fallbackNotice = nil
                                self.onRouteDidChange?()
                            }
                        case .headphoneConnectedWaitingForStereo:
                            if !self.sharedAirPodsFallbackExhausted,
                               self.effectiveProfile != .sharedAirPods,
                               !activatingShared {
                                self.apply(profile: .sharedAirPods, intent: self.activeCaptureIntent)
                            }
                        case .noHeadphoneOutput:
                            if !self.sharedAirPodsFallbackExhausted,
                               self.effectiveProfile == .sharedAirPods,
                               !activatingShared {
                                self.apply(profile: .sharedAirPods, intent: self.activeCaptureIntent)
                            }
                        }
                    }
                    if self.isMicModeProbeActive && self.didResignActiveDuringMicModeProbe {
                        self.stopMicrophoneModeProbe()
                    }
                }
            }
        )
    }

    func handleRouteChangeNotification(reasonRaw: UInt?) {
        let reason = reasonRaw.flatMap(AVAudioSession.RouteChangeReason.init(rawValue:))
        let prevSig = currentRouteSignature()
        refreshRouteSnapshot()
        let nextSig = currentRouteSignature()

        // Suppress duplicate self-triggered bursts right after apply() when the hardware route
        // signature did not actually change, but ONLY for configuration/category changes.
        // Real device/override/wake events (.newDeviceAvailable, .oldDeviceUnavailable,
        // .override, .wakeFromSleep) must never be dropped by the self-apply window.
        if let reason,
           reason == .routeConfigurationChange || reason == .categoryChange {
            let elapsed = currentUptime() - lastSelfApplyUptime
            if elapsed < Self.selfApplySuppressionWindowSeconds && prevSig == nextSig {
                return
            }
        }

        // Re-evaluate DualRoute Whisper whenever the eligible secondary hardware no longer
        // matches the configured dual-route state, regardless of the route-change reason.
        // Latch the observed eligibility so a persistent fallback never loops apply() forever.
        if activeProfile == .dualRouteWhisper, isSessionDesiredActive {
            if reapplyDualRouteIfEligibilityChanged() {
                return
            }
        }

        // Keep Shared AirPods (one bud each) in sync with any route change: A2DP arriving
        // asynchronously after an HFP -> A2DP switch, AirPods appearing, or disconnecting.
        if activeProfile == .sharedAirPods, isSessionDesiredActive {
            let routeState = liveSharedAirPodsRouteState()
            let justConnected = reason == .newDeviceAvailable
            let activatingShared = sessionState == .activating && activeProfile == .sharedAirPods
            switch routeState {
            case .stereoReady:
                sharedAirPodsFallbackExhausted = false
                cancelSharedAirPodsRechecks()
                if effectiveProfile != .sharedAirPods {
                    if !activatingShared {
                        apply(profile: .sharedAirPods, intent: activeCaptureIntent)
                        return
                    }
                } else if !isSharedAirPodsStereoReady || fallbackNotice != nil {
                    isSharedAirPodsStereoReady = true
                    fallbackNotice = nil
                    enqueueRouteChangeTabletopMicVerificationIfNeeded()
                    onRouteDidChange?()
                    return
                }
            case .headphoneConnectedWaitingForStereo:
                if sharedAirPodsFallbackExhausted {
                    break
                }
                if effectiveProfile != .sharedAirPods || (justConnected && sharedAirPodsRecheckTask == nil) {
                    if !activatingShared {
                        apply(profile: .sharedAirPods, intent: activeCaptureIntent)
                        return
                    }
                }
                if sharedAirPodsRecheckTask == nil && !activatingShared {
                    isSharedAirPodsStereoReady = false
                    fallbackNotice = "Switching AirPods to stereo (A2DP)…"
                    // Session is already configured for Shared AirPods; watch the HFP -> A2DP
                    // negotiation instead of re-running apply() on every route notification.
                    scheduleSharedAirPodsRecheck()
                    enqueueRouteChangeTabletopMicVerificationIfNeeded()
                    onRouteDidChange?()
                    return
                }
            case .noHeadphoneOutput:
                if sharedAirPodsFallbackExhausted {
                    break
                }
                if effectiveProfile == .sharedAirPods {
                    if !activatingShared {
                        apply(profile: .sharedAirPods, intent: activeCaptureIntent)
                        return
                    }
                } else if sharedAirPodsRecheckTask == nil && isSharedAirPodsSessionConfigured {
                    scheduleSharedAirPodsRecheck()
                }
            }
        }

        let didAutoSwitch = isSessionDesiredActive ? syncAutoCarAudioProfileIfNeeded() : false
        if !didAutoSwitch {
            enqueueRouteChangeTabletopMicVerificationIfNeeded()
            onRouteDidChange?()
        }
    }

    private func handleHardwareMuteNotification(_ muted: Bool) {
        if let last = lastSelfMuteSet,
           last.muted == muted,
           (currentUptime() - last.uptime) < Self.selfMuteSuppressionWindowSeconds {
            lastSelfMuteSet = nil
            return
        }
        lastSelfMuteSet = nil
        onHardwareMuteChanged?(muted)
    }

    func handleInterruption(typeRaw: UInt?, optionsRaw: UInt) {
        guard let typeRaw, let type = AVAudioSession.InterruptionType(rawValue: typeRaw) else { return }
        switch type {
        case .began:
            // Invalidate any in-flight sessionIOQueue hardware apply so it cannot complete
            // after interruption began and falsely mark the session active/configured again.
            _ = bumpHardwareOpGeneration()
            cancelPostStartMicVerification()
            cancelPendingDeactivation()
            cancelSharedAirPodsRechecks()
            cancelDualRouteRechecks()
            isDualRouteSessionConfigured = false
            isSessionConfiguredForEffectiveProfile = false
            sessionState = .inactive
            onInterruptionChanged?(true, false)
        case .ended:
            let opts = AVAudioSession.InterruptionOptions(rawValue: optionsRaw)
            let shouldResume = opts.contains(.shouldResume)
            if shouldResume && isSessionDesiredActive {
                apply(profile: activeProfile, intent: activeCaptureIntent)
            }
            onInterruptionChanged?(false, shouldResume)
        @unknown default:
            break
        }
    }
}
