import AVFAudio
import AVFoundation
import Foundation
import Observation

public enum AudioCaptureIntent: String, Sendable {
    case tabletopFarField
    case handheldDirectional
}

/// Hardware output channel layout used to split speaker and earbud buses under DualRoute.
public struct DualRouteChannelTopology: Sendable, Equatable {
    private struct OutputChannelResolution {
        let port: AVAudioSession.Port
        var channels: Int
        let hasReportedChannelCount: Bool
    }

    private static let stereoCapablePorts: Set<AVAudioSession.Port> = [
        .builtInSpeaker, .headphones, .bluetoothA2DP, .bluetoothLE, .carAudio, .airPlay, .usbAudio,
    ]
    private static let earbudPorts: Set<AVAudioSession.Port> = [
        .headphones, .bluetoothHFP, .bluetoothLE,
    ]
    private static let speakerPorts: Set<AVAudioSession.Port> = [.builtInSpeaker, .builtInReceiver]

    public let primarySpeakerChannels: [Int]
    public let secondaryEarbudChannels: [Int]
    public let totalOutputChannels: Int

    public var supportsIndependentSplit: Bool {
        !primarySpeakerChannels.isEmpty && !secondaryEarbudChannels.isEmpty
    }

    public init(
        primarySpeakerChannels: [Int] = [],
        secondaryEarbudChannels: [Int] = [],
        totalOutputChannels: Int = 0
    ) {
        self.primarySpeakerChannels = primarySpeakerChannels
        self.secondaryEarbudChannels = secondaryEarbudChannels
        self.totalOutputChannels = totalOutputChannels
    }

    /// Reconciles per-port channel counts against `AVAudioSession.outputNumberOfChannels` when iOS
    /// omits `AVAudioSessionPortDescription.channels` (commonly nil on built-in stereo speakers).
    public static func reconcileOutputChannelCounts(
        outputs: [(AVAudioSession.Port, Int?)],
        totalOutputChannels: Int
    ) -> [(AVAudioSession.Port, Int)] {
        guard !outputs.isEmpty else { return [] }

        var resolved = outputs.map { port, reported -> OutputChannelResolution in
            if let reported, reported > 0 {
                return OutputChannelResolution(
                    port: port,
                    channels: reported,
                    hasReportedChannelCount: true
                )
            }
            return OutputChannelResolution(port: port, channels: 1, hasReportedChannelCount: false)
        }

        let currentTotal = resolved.reduce(0) { $0 + $1.channels }
        if totalOutputChannels > 0 && totalOutputChannels > currentTotal {
            var remaining = totalOutputChannels - currentTotal

            // First pass: upgrade unknown stereo-capable ports up to 2 channels
            for idx in resolved.indices where remaining > 0 {
                if !resolved[idx].hasReportedChannelCount
                    && Self.stereoCapablePorts.contains(resolved[idx].port)
                    && resolved[idx].channels < 2 {
                    let add = min(remaining, 2 - resolved[idx].channels)
                    resolved[idx].channels += add
                    remaining -= add
                }
            }

            // Second pass: if a single output port exists with unknown channel count, assign any remainder
            if remaining > 0 && resolved.count == 1 && !resolved[0].hasReportedChannelCount {
                resolved[0].channels += remaining
                remaining = 0
            }

            // Third pass: assign any remaining channels to unknown ports in order
            if remaining > 0 {
                for idx in resolved.indices where remaining > 0 && !resolved[idx].hasReportedChannelCount {
                    resolved[idx].channels += 1
                    remaining -= 1
                }
            }

            // Final pass: if all ports reported counts whose sum is still below the hardware
            // total, add the remainder to the trailing output port so the sum matches exactly.
            if remaining > 0 {
                resolved[resolved.count - 1].channels += remaining
            }
        } else if totalOutputChannels > 0,
                  currentTotal > totalOutputChannels,
                  totalOutputChannels >= resolved.count {
            // Clamp excess channels from trailing ports (minimum 1 channel per port) so the
            // reconciled sum matches the hardware total exactly.
            var excess = currentTotal - totalOutputChannels
            for idx in resolved.indices.reversed() where excess > 0 {
                let reducible = max(0, resolved[idx].channels - 1)
                let reduction = min(excess, reducible)
                resolved[idx].channels -= reduction
                excess -= reduction
            }
        }

        return resolved.map { ($0.port, $0.channels) }
    }

    public static func compute(outputs: [(AVAudioSession.Port, Int)]) -> DualRouteChannelTopology {
        var speakerChannels: [Int] = []
        var earbudChannels: [Int] = []
        var cursor = 0

        for (port, count) in outputs {
            let safeCount = max(0, count)
            guard safeCount > 0 else { continue }
            let indices = Array(cursor..<(cursor + safeCount))
            cursor += safeCount
            if Self.speakerPorts.contains(port) {
                speakerChannels.append(contentsOf: indices)
            } else if Self.earbudPorts.contains(port) {
                earbudChannels.append(contentsOf: indices)
            }
        }
        return DualRouteChannelTopology(
            primarySpeakerChannels: speakerChannels,
            secondaryEarbudChannels: earbudChannels,
            totalOutputChannels: cursor
        )
    }

    /// Maps stereo engine bus channels (0 = speaker lane, 1 = earbud lane) onto physical output channels.
    public static func buildSplitChannelMap(for topology: DualRouteChannelTopology) -> [Int32] {
        guard topology.supportsIndependentSplit, topology.totalOutputChannels > 0 else { return [] }
        var map = Array(repeating: Int32(-1), count: topology.totalOutputChannels)
        for ch in topology.primarySpeakerChannels where ch >= 0 && ch < map.count {
            map[ch] = 0
        }
        for ch in topology.secondaryEarbudChannels where ch >= 0 && ch < map.count {
            map[ch] = 1
        }
        return map
    }
}

/// Hardware audio routing profiles for Khuu on iOS 26.2+.
public enum KhuuAudioProfile: String, CaseIterable, Codable, Sendable, Identifiable {
    case tabletopSpeakerphone
    case headsetEarbuds
    case carAudio
    case dualRouteWhisper
    case sharedAirPods

    public var id: String { rawValue }

    public var displayName: String {
        switch self {
        case .tabletopSpeakerphone: return "Tabletop Speakerphone"
        case .headsetEarbuds: return "Headset / AirPods"
        case .carAudio: return "CarPlay / Car Audio"
        case .dualRouteWhisper: return "DualRoute Whisper (iOS 26.2)"
        case .sharedAirPods: return "Shared AirPods (One Each)"
        }
    }
}

/// Pure, unit-testable snapshot of whether CarPlay / vehicle audio hardware is connected.
public struct CarAudioRouteDetection: Sendable, Equatable {
    public let isCarRouteActive: Bool
    public let isCarAudioAvailable: Bool
    public let carPortName: String?
    /// True when a CarPlay/vehicle microphone input itself is available (not output-only).
    public let hasCarInput: Bool

    public init(
        isCarRouteActive: Bool = false,
        isCarAudioAvailable: Bool = false,
        carPortName: String? = nil,
        hasCarInput: Bool = false
    ) {
        self.isCarRouteActive = isCarRouteActive
        self.isCarAudioAvailable = isCarAudioAvailable
        self.carPortName = carPortName
        self.hasCarInput = hasCarInput
    }

    public static func detect(
        inputs: [(AVAudioSession.Port, String)],
        outputs: [(AVAudioSession.Port, String)],
        availableInputs: [(AVAudioSession.Port, String)]
    ) -> CarAudioRouteDetection {
        let activeCarInput = inputs.first(where: { $0.0 == .carAudio })
        let activeCarOutput = outputs.first(where: { $0.0 == .carAudio })
        let availableCarInput = availableInputs.first(where: { $0.0 == .carAudio })
        let isActive = activeCarInput != nil || activeCarOutput != nil
        let isAvailable = isActive || availableCarInput != nil
        let portName = activeCarOutput?.1 ?? activeCarInput?.1 ?? availableCarInput?.1
        return CarAudioRouteDetection(
            isCarRouteActive: isActive,
            isCarAudioAvailable: isAvailable,
            carPortName: portName,
            hasCarInput: activeCarInput != nil || availableCarInput != nil
        )
    }
}

/// Pure transition decision for automatically entering/exiting `.carAudio` on CarPlay connect/disconnect.
public struct CarAudioAutoSwitchTransition: Sendable, Equatable {
    public let targetProfile: KhuuAudioProfile?
    public let savedPreCarProfile: KhuuAudioProfile?

    public init(targetProfile: KhuuAudioProfile?, savedPreCarProfile: KhuuAudioProfile?) {
        self.targetProfile = targetProfile
        self.savedPreCarProfile = savedPreCarProfile
    }

    public static func resolve(
        activeProfile: KhuuAudioProfile,
        savedPreCarProfile: KhuuAudioProfile?,
        isCarConnected: Bool,
        autoSwitchEnabled: Bool,
        userOverrodeInCar: Bool
    ) -> CarAudioAutoSwitchTransition {
        guard autoSwitchEnabled else {
            return CarAudioAutoSwitchTransition(targetProfile: nil, savedPreCarProfile: savedPreCarProfile)
        }
        if isCarConnected {
            guard !userOverrodeInCar else {
                return CarAudioAutoSwitchTransition(targetProfile: nil, savedPreCarProfile: nil)
            }
            if activeProfile != .carAudio {
                return CarAudioAutoSwitchTransition(targetProfile: .carAudio, savedPreCarProfile: activeProfile)
            }
            return CarAudioAutoSwitchTransition(targetProfile: nil, savedPreCarProfile: savedPreCarProfile)
        } else {
            if activeProfile == .carAudio, let restore = savedPreCarProfile {
                return CarAudioAutoSwitchTransition(targetProfile: restore, savedPreCarProfile: nil)
            }
            return CarAudioAutoSwitchTransition(targetProfile: nil, savedPreCarProfile: nil)
        }
    }
}

/// Opaque token proving an audio activity (capture, playback, PTT, replay) is still active.
/// Callers that begin an activity must end it so the controller can deactivate an idle session.
public struct AudioRouteActivityToken: Hashable, Sendable {
    public let id: UInt64

    public init(id: UInt64) {
        self.id = id
    }
}

/// Thin public facade over `AudioSessionCoordinator` preserving the observable route surface
/// consumed by ViewModels, AppContainer, diagnostics UI, and tests.
@MainActor
@Observable
public final class AudioRouteController {
    private let coordinator: AudioSessionCoordinator

    public enum SharedAirPodsRouteState: Sendable, Equatable {
        /// Stereo earbud/headphone output is active and ready for left/right panning.
        case stereoReady
        /// Headphone-class hardware is present, but iOS is still on mono HFP / has not finished
        /// renegotiating the Bluetooth link to A2DP yet.
        case headphoneConnectedWaitingForStereo
        /// No headphone-class output is connected (only the built-in speaker/receiver).
        case noHeadphoneOutput
    }

    public var activeProfile: KhuuAudioProfile { coordinator.activeProfile }
    public var effectiveProfile: KhuuAudioProfile { coordinator.effectiveProfile }
    public var activeCaptureIntent: AudioCaptureIntent { coordinator.activeCaptureIntent }
    public var currentInputPortName: String { coordinator.currentInputPortName }
    public var currentOutputPortSummary: String { coordinator.currentOutputPortSummary }
    public var isBluetoothRoute: Bool { coordinator.isBluetoothRoute }
    public var isCarAudioRoute: Bool { coordinator.isCarAudioRoute }
    public var isCarAudioAvailable: Bool { coordinator.isCarAudioAvailable }
    public var carPortName: String? { coordinator.carPortName }
    public var autoSwitchForCarAudio: Bool {
        get { coordinator.autoSwitchForCarAudio }
        set { coordinator.autoSwitchForCarAudio = newValue }
    }
    /// Tabletop speakerphone `AVAudioSession.Mode` override (`"videoChat"` default, `"voiceChat"` for Stage A A/B).
    public var tabletopSessionMode: String {
        get { coordinator.tabletopSessionMode }
        set { coordinator.tabletopSessionMode = newValue }
    }
    public var isDualRouteActive: Bool { coordinator.isDualRouteActive }
    /// True while DualRoute `.multiRoute` session configuration is active or settling HFP output channels.
    public var isDualRouteSessionConfigured: Bool { coordinator.isDualRouteSessionConfigured }
    public var dualRouteTopology: DualRouteChannelTopology { coordinator.dualRouteTopology }
    /// Channel count of the active hardware output route (2 for stereo A2DP / headphones).
    public var outputChannelCount: Int { coordinator.outputChannelCount }
    /// True when the current output route is stereo earbud/headphone hardware (A2DP or wired)
    /// that can carry independent left/right program channels.
    public var isSharedAirPodsStereoReady: Bool { coordinator.isSharedAirPodsStereoReady }
    public var isNarrowbandHardware: Bool { coordinator.isNarrowbandHardware }
    public var actualInputSampleRateHz: Int { coordinator.actualInputSampleRateHz }
    public var activeMicrophoneMode: AVCaptureDevice.MicrophoneMode { coordinator.activeMicrophoneMode }
    public var preferredMicrophoneMode: AVCaptureDevice.MicrophoneMode { coordinator.preferredMicrophoneMode }
    public var isPreparingMicrophoneMode: Bool { coordinator.isPreparingMicrophoneMode }
    public var outputLatencyMs: Int { coordinator.outputLatencyMs }
    public var fallbackNotice: String? { coordinator.fallbackNotice }
    public var lastError: String? { coordinator.lastError }
    /// True while this controller has successfully configured and activated `AVAudioSession`.
    public var isSessionActive: Bool { coordinator.isSessionActive }
    /// True while `AVAudioSession` is asynchronously activating a newly requested profile.
    public var isSessionActivating: Bool { coordinator.sessionState == .activating }
    /// True while Shared AirPods session configuration is active or awaiting A2DP negotiation.
    public var isSharedAirPodsSessionConfigured: Bool { coordinator.isSharedAirPodsSessionConfigured }
    /// True for external/wireless output routes where hardware AEC can lose its reference signal.
    public var isExternalPlaybackRoute: Bool { coordinator.isExternalPlaybackRoute }
    /// When true, AdaptiveEchoShield automatically widens its post-playback capture gate.
    public var requiresEchoWidening: Bool { coordinator.requiresEchoWidening }
    public var echoProtectionAdvice: String? { coordinator.echoProtectionAdvice }

    /// Best representation of the user's selected iOS Microphone Mode even while capture is idle.
    public var effectiveMicrophoneMode: AVCaptureDevice.MicrophoneMode {
        coordinator.effectiveMicrophoneMode
    }

    /// True when Voice Isolation is active on a speakerphone/car route where it can mute
    /// the far-field person across the table (drives Settings warning UI).
    public var isVoiceIsolationWarningActive: Bool {
        coordinator.isVoiceIsolationWarningActive
    }

    public var microphoneModeLabel: String { coordinator.microphoneModeLabel }

    private struct WeakRouteControllerBox {
        weak var controller: AudioRouteController?
    }

    @MainActor private static var registeredControllers: [WeakRouteControllerBox] = []

    /// True when any live Khuu route controller currently has an active/desired audio session.
    /// Used by standalone recorders before deactivating the shared global `AVAudioSession`.
    @MainActor public static var hasAnyActiveAudioSession: Bool {
        registeredControllers.removeAll { $0.controller == nil }
        return registeredControllers.contains { box in
            guard let route = box.controller else { return false }
            return route.isSessionActive || route.isSessionDesiredActive || route.hasActiveAudioActivity
        }
    }

    public var onRouteDidChange: (@MainActor () -> Void)? {
        get { coordinator.onRouteDidChange }
        set { coordinator.onRouteDidChange = newValue }
    }
    public var onAutoCarProfileChanged: (@MainActor (_ connected: Bool, _ portName: String?) -> Void)? {
        get { coordinator.onAutoCarProfileChanged }
        set { coordinator.onAutoCarProfileChanged = newValue }
    }
    public var onHardwareMuteChanged: (@MainActor (_ muted: Bool) -> Void)? {
        get { coordinator.onHardwareMuteChanged }
        set { coordinator.onHardwareMuteChanged = newValue }
    }
    public var onInterruptionChanged: (@MainActor (_ began: Bool, _ shouldResume: Bool) -> Void)? {
        get { coordinator.onInterruptionChanged }
        set { coordinator.onInterruptionChanged = newValue }
    }
    public var onMediaServicesReset: (@MainActor () -> Void)? {
        get { coordinator.onMediaServicesReset }
        set { coordinator.onMediaServicesReset = newValue }
    }
    /// Test seam so unit tests on headless CI Simulators can deterministically control
    /// whether `apply(profile:intent:)` succeeds or fails without depending on host audio hardware.
    internal var sessionActivationOverrideForTesting: ((KhuuAudioProfile, AudioCaptureIntent) -> Bool)? {
        get { coordinator.sessionActivationOverrideForTesting }
        set { coordinator.sessionActivationOverrideForTesting = newValue }
    }

    /// True while any caller-held activity token or the mic-mode probe is active.
    public var hasActiveAudioActivity: Bool { coordinator.hasActiveAudioActivity }

    /// Number of active caller-held activity tokens (useful for diagnostics/tests).
    public var activeAudioActivityCount: Int { coordinator.activeAudioActivityCount }

    /// True when an active audio flow wants the session active; false while idle or after failure/deactivate.
    public var isSessionDesiredActive: Bool { coordinator.isSessionDesiredActive }

    public init() {
        self.coordinator = AudioSessionCoordinator()
        Self.registeredControllers.append(WeakRouteControllerBox(controller: self))
    }

    /// True only for genuine 8 kHz narrowband HFP CVSD / car hands-free links.
    /// 16 kHz Bluetooth HFP (AirPods mSBC wideband) is NOT narrowband and must stay at 16 kHz STT.
    public static func isNarrowbandSampleRate(
        _ sampleRateHz: Int,
        isBluetoothRoute: Bool,
        isCarAudioRoute: Bool
    ) -> Bool {
        AudioSessionCoordinator.isNarrowbandSampleRate(
            sampleRateHz,
            isBluetoothRoute: isBluetoothRoute,
            isCarAudioRoute: isCarAudioRoute
        )
    }

    /// True when the output route terminates in a stereo earbud/headphone port capable of carrying
    /// independent left/right program channels (A2DP / wired headphones). Mono HFP and the built-in
    /// speaker or receiver do not qualify, because HFP collapses playback and defeats the L/R split.
    public static func hasStereoEarbudOutput(
        outputs: [(AVAudioSession.Port, Int?)],
        totalOutputChannels: Int
    ) -> Bool {
        AudioSessionCoordinator.hasStereoEarbudOutput(
            outputs: outputs,
            totalOutputChannels: totalOutputChannels
        )
    }

    public static func sharedAirPodsRouteState(
        outputs: [(AVAudioSession.Port, Int?)],
        totalOutputChannels: Int
    ) -> SharedAirPodsRouteState {
        AudioSessionCoordinator.sharedAirPodsRouteState(
            outputs: outputs,
            totalOutputChannels: totalOutputChannels
        )
    }

    /// Registers an active audio activity (capture, PTT, replay). Callers should call
    /// `ensureActive(profile:intent:)` when starting capture/playback and release the token
    /// via `endAudioActivity(_:)` when done so an idle session can be deactivated.
    @discardableResult
    public func beginAudioActivity() -> AudioRouteActivityToken {
        coordinator.beginAudioActivity()
    }

    /// Ends a previously begun activity. Idempotent: ending an unknown/already-ended token is a no-op.
    /// When `deactivateIfIdle` is true (default) and no activities remain, deactivates the session.
    public func endAudioActivity(
        _ token: AudioRouteActivityToken,
        deactivateIfIdle: Bool = true
    ) {
        coordinator.endAudioActivity(token, deactivateIfIdle: deactivateIfIdle)
    }

    /// Deactivates the session only when no explicit activity or mic-mode probe is active.
    public func releaseActivityIfIdle() {
        coordinator.releaseActivityIfIdle()
    }

    /// Updates the user's preferred profile without activating `AVAudioSession` when idle.
    /// If audio is currently active (or a session is desired active), re-applies immediately.
    public func setPreferredProfile(_ profile: KhuuAudioProfile, intent: AudioCaptureIntent = .tabletopFarField) {
        coordinator.setPreferredProfile(profile, intent: intent)
    }

    /// Ensures the requested audio profile is active without redundantly reconfiguring
    /// `AVAudioSession` (which blocks the main thread and triggers `AVAudioEngineConfigurationChange`).
    @discardableResult
    public func ensureActive(profile: KhuuAudioProfile, intent: AudioCaptureIntent = .tabletopFarField) -> Bool {
        coordinator.ensureActive(profile: profile, intent: intent)
    }

    public func apply(profile: KhuuAudioProfile, intent: AudioCaptureIntent = .tabletopFarField) {
        coordinator.apply(profile: profile, intent: intent)
    }

    /// Robust, idempotent teardown: cancels mic-mode probe and Shared AirPods recheck tasks,
    /// resets desired/configured session state, and deactivates the hardware session if it was active.
    public func deactivate() {
        coordinator.deactivate()
    }

    public func setHardwareInputMuted(_ muted: Bool) {
        coordinator.setHardwareInputMuted(muted)
    }

    /// Presents the iOS system Microphone Mode picker (Voice Isolation / Standard / Wide Spectrum).
    public func presentSystemMicrophoneModes(
        isCaptureAlreadyActive: Bool = false,
        startProbe: (@Sendable () async throws -> Void)? = nil,
        stopProbe: (@MainActor () -> Void)? = nil
    ) async {
        await coordinator.presentSystemMicrophoneModes(
            isCaptureAlreadyActive: isCaptureAlreadyActive,
            startProbe: startProbe,
            stopProbe: stopProbe
        )
    }

    /// Stops any temporary microphone-mode probe tap started from Settings.
    public func stopMicrophoneModeProbe() {
        coordinator.stopMicrophoneModeProbe()
    }

    /// Schedules a 150 ms post-`engine.start()` verification pass that re-pins `.builtInMic` +
    /// upward `.front`/`.top` `.omnidirectional` if `AUVoiceIO` hardware init reset the capsule.
    public func schedulePostEngineStartMicVerification() {
        coordinator.schedulePostEngineStartMicVerification()
    }

    public func refreshRouteSnapshot() {
        coordinator.refreshRouteSnapshot()
    }

    /// Evaluates whether CarPlay / `.carAudio` connected or disconnected and auto-switches profile when enabled.
    /// Returns `true` if `apply(profile:)` was invoked as a result of an auto-switch.
    @discardableResult
    public func syncAutoCarAudioProfileIfNeeded() -> Bool {
        coordinator.syncAutoCarAudioProfileIfNeeded()
    }
}
