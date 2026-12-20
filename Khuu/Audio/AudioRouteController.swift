import AVFAudio
import AVFoundation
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

public enum AudioCaptureIntent: String, Sendable {
    case tabletopFarField
    case handheldDirectional
}

/// Hardware output channel layout used to split speaker and earbud buses under DualRoute.
public struct DualRouteChannelTopology: Sendable, Equatable {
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
        let stereoCapablePorts: Set<AVAudioSession.Port> = [
            .builtInSpeaker, .headphones, .bluetoothA2DP, .bluetoothLE, .carAudio, .airPlay, .usbAudio,
        ]

        var resolved = outputs.map { port, reported -> (AVAudioSession.Port, Int, Bool) in
            if let reported, reported > 0 {
                return (port, reported, true)
            }
            return (port, 1, false)
        }

        let currentTotal = resolved.reduce(0) { $0 + $1.1 }
        if totalOutputChannels > currentTotal {
            var remaining = totalOutputChannels - currentTotal

            // First pass: upgrade unknown stereo-capable ports up to 2 channels
            for idx in resolved.indices where remaining > 0 {
                if !resolved[idx].2 && stereoCapablePorts.contains(resolved[idx].0) && resolved[idx].1 < 2 {
                    let add = min(remaining, 2 - resolved[idx].1)
                    resolved[idx].1 += add
                    remaining -= add
                }
            }

            // Second pass: if a single output port exists with unknown channel count, assign any remainder
            if remaining > 0 && resolved.count == 1 && !resolved[0].2 {
                resolved[0].1 += remaining
                remaining = 0
            }

            // Third pass: assign any remaining channels to unknown ports in order
            if remaining > 0 {
                for idx in resolved.indices where remaining > 0 && !resolved[idx].2 {
                    resolved[idx].1 += 1
                    remaining -= 1
                }
            }
        }

        return resolved.map { ($0.0, $0.1) }
    }

    public static func compute(outputs: [(AVAudioSession.Port, Int)]) -> DualRouteChannelTopology {
        var speakerChannels: [Int] = []
        var earbudChannels: [Int] = []
        var cursor = 0
        let earbudPorts: Set<AVAudioSession.Port> = [.headphones, .bluetoothHFP, .bluetoothA2DP, .bluetoothLE]
        let speakerPorts: Set<AVAudioSession.Port> = [.builtInSpeaker, .builtInReceiver]

        for (port, count) in outputs {
            let safeCount = max(0, count)
            guard safeCount > 0 else { continue }
            let indices = Array(cursor..<(cursor + safeCount))
            cursor += safeCount
            if speakerPorts.contains(port) {
                speakerChannels.append(contentsOf: indices)
            } else if earbudPorts.contains(port) {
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

    public init(isCarRouteActive: Bool = false, isCarAudioAvailable: Bool = false, carPortName: String? = nil) {
        self.isCarRouteActive = isCarRouteActive
        self.isCarAudioAvailable = isCarAudioAvailable
        self.carPortName = carPortName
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
            carPortName: portName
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

/// Manages `AVAudioSession` across Tabletop Speakerphone, Bluetooth Headset, CarPlay / Car Audio, and iOS 26.2 DualRoute.
@MainActor
@Observable
public final class AudioRouteController {
    private static let logger = Logger(subsystem: "ee.personal.khuu", category: "AudioRouteController")
    private static let hardwareMuteQueue = DispatchQueue(
        label: "ee.personal.khuu.audio-session-control",
        qos: .userInitiated
    )
    private struct RouteSignature: Equatable {
        let inputPortName: String
        let outputPortSummary: String
        let sampleRateHz: Int
        let isBluetooth: Bool
        let isCarRoute: Bool
        let isCarAvailable: Bool
        let isNarrowband: Bool
        let topology: DualRouteChannelTopology
    }

    public private(set) var activeProfile: KhuuAudioProfile = .tabletopSpeakerphone
    public private(set) var effectiveProfile: KhuuAudioProfile = .tabletopSpeakerphone
    public private(set) var activeCaptureIntent: AudioCaptureIntent = .tabletopFarField
    public private(set) var currentInputPortName: String = "Built-In Mic"
    public private(set) var currentOutputPortSummary: String = "Speaker"
    public private(set) var isBluetoothRoute: Bool = false
    public private(set) var isCarAudioRoute: Bool = false
    public private(set) var isCarAudioAvailable: Bool = false
    public private(set) var carPortName: String? = nil
    public var autoSwitchForCarAudio: Bool = true
    public private(set) var isDualRouteActive: Bool = false
    public private(set) var dualRouteTopology: DualRouteChannelTopology = DualRouteChannelTopology()
    /// Channel count of the active hardware output route (2 for stereo A2DP / headphones).
    public private(set) var outputChannelCount: Int = 0
    /// True when the current output route is stereo earbud/headphone hardware (A2DP or wired)
    /// that can carry independent left/right program channels.
    public private(set) var isSharedAirPodsStereoReady: Bool = false
    public private(set) var isNarrowbandHardware: Bool = false
    public private(set) var actualInputSampleRateHz: Int = 48_000
    public private(set) var activeMicrophoneMode: AVCaptureDevice.MicrophoneMode = .standard
    public private(set) var preferredMicrophoneMode: AVCaptureDevice.MicrophoneMode = .standard
    public private(set) var isPreparingMicrophoneMode: Bool = false
    public private(set) var outputLatencyMs: Int = 120
    public private(set) var fallbackNotice: String?
    public private(set) var lastError: String?
    /// True while this controller has successfully configured and activated `AVAudioSession`.
    public private(set) var isSessionActive: Bool = false
    /// True for external/wireless output routes where hardware AEC can lose its reference signal.
    public private(set) var isExternalPlaybackRoute: Bool = false
    /// When true, AdaptiveEchoShield automatically widens its post-playback capture gate.
    public private(set) var requiresEchoWidening: Bool = false
    public var echoProtectionAdvice: String? {
        guard requiresEchoWidening else { return nil }
        return "External audio route detected — echo protection widened. Use headphones or push-to-talk for the cleanest translation."
    }

    /// Best representation of the user's selected iOS Microphone Mode even while capture is idle.
    public var effectiveMicrophoneMode: AVCaptureDevice.MicrophoneMode {
        activeMicrophoneMode != .standard ? activeMicrophoneMode : preferredMicrophoneMode
    }

    public var microphoneModeLabel: String {
        switch effectiveMicrophoneMode {
        case .voiceIsolation: return "Voice Isolation"
        case .wideSpectrum: return "Wide Spectrum"
        case .standard: return "Standard"
        @unknown default: return "Standard"
        }
    }

    public var onRouteDidChange: (@MainActor () -> Void)?
    public var onAutoCarProfileChanged: (@MainActor (_ connected: Bool, _ portName: String?) -> Void)?
    public var onHardwareMuteChanged: (@MainActor (_ muted: Bool) -> Void)?
    public var onInterruptionChanged: (@MainActor (_ began: Bool, _ shouldResume: Bool) -> Void)?
    public var onMediaServicesReset: (@MainActor () -> Void)?
    /// Test seam so unit tests on headless CI Simulators can deterministically control
    /// whether `apply(profile:intent:)` succeeds or fails without depending on host audio hardware.
    internal var sessionActivationOverrideForTesting: ((KhuuAudioProfile, AudioCaptureIntent) -> Bool)? = nil

    private let tokenBag = RouteObserverTokenBag()
    private var isSessionConfiguredForEffectiveProfile = false
    /// True when an active audio flow wants the session active; false while idle or after failure/deactivate.
    public private(set) var isSessionDesiredActive = false
    private var isMicModeProbeActive = false
    private var micModeProbeGeneration: UInt64 = 0
    private var stopMicModeProbeHandler: (@MainActor () -> Void)?
    private var micModeProbeCleanupTask: Task<Void, Never>?
    private var didResignActiveDuringMicModeProbe = false
    private var savedPreCarProfile: KhuuAudioProfile?
    private var userOverrodeInCarSession = false
    private var isApplyingAutoCarSwitch = false
    private var lastSelfApplyUptime: TimeInterval = 0
    private var lastSelfMuteSet: (muted: Bool, uptime: TimeInterval)? = nil
    private var sharedAirPodsRecheckTask: Task<Void, Never>?
    private var sharedAirPodsRecheckGeneration: UInt64 = 0
    private var isSharedAirPodsSessionConfigured = false
    private var activeActivityTokens: Set<UInt64> = []
    private var nextActivityTokenId: UInt64 = 0

    public init() {
        refreshRouteSnapshot()
        installNotificationObservers()
    }

    /// True only for genuine 8 kHz narrowband HFP CVSD / car hands-free links.
    /// 16 kHz Bluetooth HFP (AirPods mSBC wideband) is NOT narrowband and must stay at 16 kHz STT.
    public static func isNarrowbandSampleRate(
        _ sampleRateHz: Int,
        isBluetoothRoute: Bool,
        isCarAudioRoute: Bool
    ) -> Bool {
        (isBluetoothRoute || isCarAudioRoute) && sampleRateHz > 0 && sampleRateHz <= 8_000
    }

    /// True when the output route terminates in a stereo earbud/headphone port capable of carrying
    /// independent left/right program channels (A2DP / wired headphones). Mono HFP and the built-in
    /// speaker or receiver do not qualify, because HFP collapses playback and defeats the L/R split.
    public static func hasStereoEarbudOutput(
        outputs: [(AVAudioSession.Port, Int?)],
        totalOutputChannels: Int
    ) -> Bool {
        let stereoEarbudPorts: Set<AVAudioSession.Port> = [
            .headphones, .bluetoothA2DP, .bluetoothLE, .usbAudio,
        ]
        let reconciled = DualRouteChannelTopology.reconcileOutputChannelCounts(
            outputs: outputs,
            totalOutputChannels: totalOutputChannels
        )
        let earbudChannels = reconciled
            .filter { stereoEarbudPorts.contains($0.0) }
            .reduce(0) { $0 + max(0, $1.1) }
        return earbudChannels >= 2
    }

    public enum SharedAirPodsRouteState: Sendable, Equatable {
        /// Stereo earbud/headphone output is active and ready for left/right panning.
        case stereoReady
        /// Headphone-class hardware is present, but iOS is still on mono HFP / has not finished
        /// renegotiating the Bluetooth link to A2DP yet.
        case headphoneConnectedWaitingForStereo
        /// No headphone-class output is connected (only the built-in speaker/receiver).
        case noHeadphoneOutput
    }

    public static func sharedAirPodsRouteState(
        outputs: [(AVAudioSession.Port, Int?)],
        totalOutputChannels: Int
    ) -> SharedAirPodsRouteState {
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

    /// True while any caller-held activity token or the mic-mode probe is active.
    public var hasActiveAudioActivity: Bool {
        !activeActivityTokens.isEmpty || isMicModeProbeActive
    }

    /// Number of active caller-held activity tokens (useful for diagnostics/tests).
    public var activeAudioActivityCount: Int {
        activeActivityTokens.count
    }

    /// Registers an active audio activity (capture, PTT, replay). Callers should call
    /// `ensureActive(profile:intent:)` when starting capture/playback and release the token
    /// via `endAudioActivity(_:)` when done so an idle session can be deactivated.
    @discardableResult
    public func beginAudioActivity() -> AudioRouteActivityToken {
        nextActivityTokenId &+= 1
        let token = AudioRouteActivityToken(id: nextActivityTokenId)
        activeActivityTokens.insert(token.id)
        return token
    }

    /// Ends a previously begun activity. Idempotent: ending an unknown/already-ended token is a no-op.
    /// When `deactivateIfIdle` is true (default) and no activities remain, deactivates the session.
    public func endAudioActivity(
        _ token: AudioRouteActivityToken,
        deactivateIfIdle: Bool = true
    ) {
        guard activeActivityTokens.remove(token.id) != nil else { return }
        if deactivateIfIdle && activeActivityTokens.isEmpty && !isMicModeProbeActive && !isPreparingMicrophoneMode {
            deactivate()
        }
    }

    /// Deactivates the session only when no explicit activity or mic-mode probe is active.
    public func releaseActivityIfIdle() {
        guard activeActivityTokens.isEmpty, !isMicModeProbeActive, !isPreparingMicrophoneMode else { return }
        deactivate()
    }

    /// Updates the user's preferred profile without activating `AVAudioSession` when idle.
    /// If audio is currently active (or a session is desired active), re-applies immediately.
    public func setPreferredProfile(_ profile: KhuuAudioProfile, intent: AudioCaptureIntent = .tabletopFarField) {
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
        activeProfile = profile
        activeCaptureIntent = intent
        effectiveProfile = profile
        fallbackNotice = nil
        lastError = nil
        refreshRouteSnapshot()
        onRouteDidChange?()
    }

    /// Ensures the requested audio profile is active without redundantly reconfiguring
    /// `AVAudioSession` (which blocks the main thread and triggers `AVAudioEngineConfigurationChange`).
    @discardableResult
    public func ensureActive(profile: KhuuAudioProfile, intent: AudioCaptureIntent = .tabletopFarField) -> Bool {
        if isSessionConfiguredForEffectiveProfile,
           isSessionActive,
           activeProfile == profile,
           activeCaptureIntent == intent,
           !isMicModeProbeActive,
           effectiveProfile == profile || (profile == .sharedAirPods && isSharedAirPodsSessionConfigured) {
            return true
        }
        apply(profile: profile, intent: intent)
        return isSessionActive
    }

    public func apply(profile: KhuuAudioProfile, intent: AudioCaptureIntent = .tabletopFarField) {
        stopMicrophoneModeProbe()
        if profile != .sharedAirPods {
            cancelSharedAirPodsRechecks()
            isSharedAirPodsSessionConfigured = false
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
        isSessionActive = false
        isSessionDesiredActive = true
        activeProfile = profile
        activeCaptureIntent = intent
        fallbackNotice = nil
        lastError = nil

        if let override = sessionActivationOverrideForTesting {
            let ok = override(profile, intent)
            if ok {
                effectiveProfile = profile
                isDualRouteActive = (profile == .dualRouteWhisper)
                isSessionConfiguredForEffectiveProfile = true
                isSessionActive = true
                isSessionDesiredActive = true
            } else {
                isDualRouteActive = false
                isSessionDesiredActive = false
                isSessionConfiguredForEffectiveProfile = false
                isSessionActive = false
                if lastError == nil {
                    lastError = "Audio session unavailable."
                }
            }
            lastSelfApplyUptime = ProcessInfo.processInfo.systemUptime
            onRouteDidChange?()
            return
        }

        lastSelfApplyUptime = ProcessInfo.processInfo.systemUptime

        let session = AVAudioSession.sharedInstance()
        do {
            switch profile {
            case .tabletopSpeakerphone:
                try configureTabletopSpeakerphone(session: session, intent: intent)
                effectiveProfile = .tabletopSpeakerphone
                isDualRouteActive = false

            case .headsetEarbuds:
                try session.setCategory(
                    .playAndRecord,
                    mode: .voiceChat,
                    options: [.allowBluetoothHFP]
                )
                try? session.setPreferredInput(nil)
                try session.setPreferredSampleRate(48_000)
                try session.setPreferredIOBufferDuration(0.010)
                try? session.setAllowHapticsAndSystemSoundsDuringRecording(true)
                try session.setActive(true, options: [])
                effectiveProfile = .headsetEarbuds
                isDualRouteActive = false

            case .carAudio:
                try configureCarAudio(session: session)
                effectiveProfile = .carAudio
                isDualRouteActive = false

            case .dualRouteWhisper:
                if hasEligibleSecondaryDevice(session: session) {
                    do {
                        try session.setCategory(
                            .multiRoute,
                            mode: .dualRoute,
                            options: [.allowBluetoothHFP, .farFieldInput]
                        )
                        try session.setPreferredSampleRate(48_000)
                        try session.setPreferredIOBufferDuration(0.010)
                        try? session.setAllowHapticsAndSystemSoundsDuringRecording(true)
                        try? configureBuiltInMicPolarPattern(session: session, intent: intent)
                        try session.setActive(true, options: [])
                        if session.currentRoute.inputs.first?.portType != .builtInMic {
                            try? configureBuiltInMicPolarPattern(session: session, intent: intent)
                        }
                        effectiveProfile = .dualRouteWhisper
                        isDualRouteActive = true
                    } catch {
                        fallbackNotice = "DualRoute unavailable; using Tabletop Speakerphone."
                        try configureTabletopSpeakerphone(session: session, intent: intent)
                        effectiveProfile = .tabletopSpeakerphone
                        isDualRouteActive = false
                    }
                } else {
                    fallbackNotice = "Connect earbuds for DualRoute Whisper; using Speakerphone."
                    try configureTabletopSpeakerphone(session: session, intent: intent)
                    effectiveProfile = .tabletopSpeakerphone
                    isDualRouteActive = false
                }

            case .sharedAirPods:
                let routeState = try configureSharedAirPods(session: session, intent: intent)
                isSharedAirPodsSessionConfigured = true
                isDualRouteActive = false
                switch routeState {
                case .stereoReady:
                    effectiveProfile = .sharedAirPods
                    isSharedAirPodsStereoReady = true
                    cancelSharedAirPodsRechecks()
                case .headphoneConnectedWaitingForStereo:
                    // iOS can take a moment to renegotiate an HFP call-mode link into stereo
                    // A2DP after the category change. Keep the shared profile active and wait
                    // for the route to settle instead of immediately falling back to HFP.
                    effectiveProfile = .sharedAirPods
                    isSharedAirPodsStereoReady = false
                    fallbackNotice = "Switching AirPods to stereo (A2DP)…"
                    scheduleSharedAirPodsRecheck()
                case .noHeadphoneOutput:
                    // The route may still be settling right after activation. Keep the
                    // A2DP-capable session alive and watch briefly for AirPods to attach
                    // rather than immediately reconfiguring to an HFP-capable session.
                    effectiveProfile = .tabletopSpeakerphone
                    isSharedAirPodsStereoReady = false
                    fallbackNotice = "Connect stereo AirPods or headphones for Shared AirPods; using Speakerphone."
                    scheduleSharedAirPodsRecheck()
                }
            }
            isSessionConfiguredForEffectiveProfile = true
            isSessionActive = true
        } catch {
            lastError = "Audio session error: \(error.localizedDescription)"
            // Do not leave stale desired-active state behind: a failed apply must not cause
            // later route/active notifications to auto-reapply or keep an idle session alive.
            cancelSharedAirPodsRechecks()
            isSharedAirPodsSessionConfigured = false
            isDualRouteActive = false
            isSessionDesiredActive = false
            isSessionConfiguredForEffectiveProfile = false
            isSessionActive = false
            attemptSessionDeactivation(session: session, context: "apply failure")
        }

        lastSelfApplyUptime = ProcessInfo.processInfo.systemUptime
        refreshRouteSnapshot()
        onRouteDidChange?()
    }

    /// Robust, idempotent teardown: cancels mic-mode probe and Shared AirPods recheck tasks,
    /// resets desired/configured session state, and deactivates the hardware session if it was active.
    public func deactivate() {
        stopMicrophoneModeProbe()
        cancelSharedAirPodsRechecks()
        activeActivityTokens.removeAll(keepingCapacity: false)
        let shouldDeactivateHardware = isSessionActive
            || isSessionDesiredActive
            || isSessionConfiguredForEffectiveProfile
        isSharedAirPodsSessionConfigured = false
        isDualRouteActive = false
        isSharedAirPodsStereoReady = false
        isSessionDesiredActive = false
        isSessionConfiguredForEffectiveProfile = false
        isSessionActive = false
        isApplyingAutoCarSwitch = false
        fallbackNotice = nil
        lastError = nil
        if shouldDeactivateHardware {
            attemptSessionDeactivation(session: AVAudioSession.sharedInstance(), context: "deactivate")
        }
        refreshRouteSnapshot()
    }

    private func attemptSessionDeactivation(session: AVAudioSession, context: String) {
        do {
            try session.setActive(false, options: [.notifyOthersOnDeactivation])
        } catch {
            // Passing `false`/already-inactive sessions can throw; log for diagnostics instead of swallowing.
            Self.logger.debug(
                "Audio session deactivation during \(context, privacy: .public) skipped/failed: \(error.localizedDescription, privacy: .public)"
            )
        }
    }

    public func setHardwareInputMuted(_ muted: Bool) {
        if #available(iOS 17.0, *) {
            lastSelfMuteSet = (muted, ProcessInfo.processInfo.systemUptime)
            Self.hardwareMuteQueue.async {
                try? AVAudioApplication.shared.setInputMuted(muted)
            }
        }
    }

    /// Presents the iOS system Microphone Mode picker (Voice Isolation / Standard / Wide Spectrum).
    ///
    /// iOS silently ignores `AVCaptureDevice.showSystemUserInterface(.microphoneModes)` unless
    /// microphone permission is granted and an active VPIO audio capture engine is running.
    /// When no live session is active, this activates the audio session and delegates to the shared
    /// non-MainActor `LiveAudioEngine` probe tap, then tears it down once the system sheet closes.
    public func presentSystemMicrophoneModes(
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

        stopMicrophoneModeProbe()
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
            ensureActive(profile: activeProfile, intent: activeCaptureIntent)
            if let startProbe {
                try await startProbe()
                guard micModeProbeGeneration == expectedGen else {
                    stopProbe?()
                    return
                }
                isMicModeProbeActive = true
                stopMicModeProbeHandler = stopProbe
                didResignActiveDuringMicModeProbe = false
                // Safety cap so the temporary mic probe never stays running indefinitely (e.g. Simulator).
                micModeProbeCleanupTask = Task { @MainActor [weak self] in
                    try? await Task.sleep(for: .seconds(45))
                    guard let self, !Task.isCancelled, self.micModeProbeGeneration == expectedGen else { return }
                    self.refreshRouteSnapshot()
                    self.stopMicrophoneModeProbe()
                }
                // Give mediaserverd a brief beat to register the active VPIO input client before presenting.
                try? await Task.sleep(for: .milliseconds(150))
                guard isMicModeProbeActive, micModeProbeGeneration == expectedGen else { return }
            }
            AVCaptureDevice.showSystemUserInterface(.microphoneModes)
        } catch {
            if micModeProbeGeneration == expectedGen {
                stopMicrophoneModeProbe()
                lastError = "Unable to open iOS Mic Mode picker: \(error.localizedDescription)"
            }
        }
    }

    /// Stops any temporary microphone-mode probe tap started from Settings.
    public func stopMicrophoneModeProbe() {
        micModeProbeGeneration &+= 1
        micModeProbeCleanupTask?.cancel()
        micModeProbeCleanupTask = nil
        didResignActiveDuringMicModeProbe = false
        if isMicModeProbeActive {
            isMicModeProbeActive = false
            let handler = stopMicModeProbeHandler
            stopMicModeProbeHandler = nil
            handler?()
        } else {
            stopMicModeProbeHandler = nil
        }
    }

    private func configureTabletopSpeakerphone(session: AVAudioSession, intent: AudioCaptureIntent) throws {
        try session.setCategory(
            .playAndRecord,
            mode: .voiceChat,
            options: [.defaultToSpeaker, .allowBluetoothHFP]
        )
        try? session.setPreferredInput(nil)
        try session.setPreferredSampleRate(48_000)
        try session.setPreferredIOBufferDuration(0.010)
        try? session.setAllowHapticsAndSystemSoundsDuringRecording(true)
        if session.availableInputs?.contains(where: { $0.portType == .builtInMic }) == true {
            try? configureBuiltInMicPolarPattern(session: session, intent: intent)
        }
        try session.setActive(true, options: [])
        if session.currentRoute.inputs.first?.portType != .builtInMic {
            try? configureBuiltInMicPolarPattern(session: session, intent: intent)
        }
    }

    /// Configures A2DP stereo headphone output while capturing from the built-in mic.
    /// `.allowBluetoothA2DP` (without `.allowBluetoothHFP`) keeps AirPods in stereo media mode so
    /// independent left/right channel panning reaches each earbud; HFP would collapse playback to mono.
    private func configureSharedAirPods(
        session: AVAudioSession,
        intent: AudioCaptureIntent
    ) throws -> SharedAirPodsRouteState {
        // Deactivate first so an existing HFP (call-mode) Bluetooth link is torn down and iOS
        // renegotiates the AirPods as A2DP instead of reusing the HFP route.
        try? session.setActive(false, options: [.notifyOthersOnDeactivation])

        try session.setCategory(
            .playAndRecord,
            mode: .default,
            options: [.defaultToSpeaker, .allowBluetoothA2DP]
        )
        // Ask for stereo output explicitly; A2DP is stereo, but playAndRecord can otherwise
        // settle on a mono output format on some routes.
        try? session.setPreferredOutputNumberOfChannels(2)
        try? session.setPreferredInput(nil)
        try session.setPreferredSampleRate(48_000)
        try session.setPreferredIOBufferDuration(0.010)
        try? session.setAllowHapticsAndSystemSoundsDuringRecording(true)
        // Pin the built-in mic before activation so output can negotiate A2DP with phone-mic input.
        try? configureBuiltInMicPolarPattern(session: session, intent: intent)
        if let builtInMic = session.availableInputs?.first(where: { $0.portType == .builtInMic }) {
            try? session.setPreferredInput(builtInMic)
        }
        try session.setActive(true, options: [])
        if session.currentRoute.inputs.first?.portType != .builtInMic {
            try? configureBuiltInMicPolarPattern(session: session, intent: intent)
        }

        return Self.sharedAirPodsRouteState(
            outputs: session.currentRoute.outputs.map { ($0.portType, $0.channels?.count) },
            totalOutputChannels: session.outputNumberOfChannels
        )
    }

    private func liveSharedAirPodsRouteState() -> SharedAirPodsRouteState {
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
        sharedAirPodsRecheckTask = Task { @MainActor [weak self] in
            let delaysMs: [Int] = [200, 400, 700, 1100, 1600]
            for (index, delayMs) in delaysMs.enumerated() {
                try? await Task.sleep(for: .milliseconds(delayMs))
                guard let self, !Task.isCancelled,
                      self.sharedAirPodsRecheckGeneration == generation,
                      self.activeProfile == .sharedAirPods,
                      self.isSessionDesiredActive else { return }

                let session = AVAudioSession.sharedInstance()
                var routeState = self.liveSharedAirPodsRouteState()
                if routeState == .headphoneConnectedWaitingForStereo, index == 1 {
                    // One extra negotiation pass for a slow HFP -> A2DP switch.
                    if let nudged = try? self.configureSharedAirPods(session: session, intent: self.activeCaptureIntent) {
                        routeState = nudged
                    }
                }
                switch routeState {
                case .stereoReady:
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
                    self.fallbackNotice = "Connect stereo AirPods or headphones for Shared AirPods; using Speakerphone."
                    if index == delaysMs.count - 1 {
                        // No AirPods appeared during the grace window: hand back to the full
                        // tabletop speakerphone configuration.
                        self.isSharedAirPodsSessionConfigured = false
                        try? self.configureTabletopSpeakerphone(session: session, intent: self.activeCaptureIntent)
                        self.sharedAirPodsRecheckTask = nil
                        self.refreshRouteSnapshot()
                        self.onRouteDidChange?()
                    }
                case .headphoneConnectedWaitingForStereo:
                    if index == delaysMs.count - 1 {
                        self.fallbackNotice = "AirPods are on mono call audio (HFP). Stereo split needs A2DP — disconnect and reconnect the AirPods."
                        self.isSharedAirPodsStereoReady = false
                        self.sharedAirPodsRecheckTask = nil
                        self.refreshRouteSnapshot()
                        self.onRouteDidChange?()
                    }
                }
            }
        }
    }

    /// Configures cabin-tuned CarPlay / Car Audio routing.
    /// Avoids `.mixWithOthers` so Khuu pauses other car media during live sessions, and prefers the
    /// vehicle's `.carAudio` cabin microphone (hardware AEC) before activation.
    private func configureCarAudio(session: AVAudioSession) throws {
        try session.setCategory(
            .playAndRecord,
            mode: .voiceChat,
            options: [.allowBluetoothHFP, .defaultToSpeaker]
        )
        try session.setPreferredSampleRate(48_000)
        try session.setPreferredIOBufferDuration(0.010)
        try? session.setAllowHapticsAndSystemSoundsDuringRecording(true)
        if let carInput = session.availableInputs?.first(where: { $0.portType == .carAudio }) {
            try? session.setPreferredInput(carInput)
        } else {
            try? session.setPreferredInput(nil)
        }
        try session.setActive(true, options: [])
        // Re-apply only if activation failed to select the cabin mic (avoids churning an already-settled route).
        if session.currentRoute.inputs.first?.portType != .carAudio,
           let carInput = session.availableInputs?.first(where: { $0.portType == .carAudio }) {
            try? session.setPreferredInput(carInput)
        }
    }

    private func configureBuiltInMicPolarPattern(session: AVAudioSession, intent: AudioCaptureIntent) throws {
        guard let builtInMic = session.availableInputs?.first(where: { $0.portType == .builtInMic }),
              let dataSources = builtInMic.dataSources else { return }

        let desiredPatterns: [AVAudioSession.PolarPattern]
        switch intent {
        case .tabletopFarField:
            desiredPatterns = [.omnidirectional]
        case .handheldDirectional:
            desiredPatterns = [.cardioid, .subcardioid, .omnidirectional]
        }

        for pattern in desiredPatterns {
            for source in dataSources {
                if let supported = source.supportedPolarPatterns, supported.contains(pattern) {
                    try source.setPreferredPolarPattern(pattern)
                    try builtInMic.setPreferredDataSource(source)
                    try session.setPreferredInput(builtInMic)
                    return
                }
            }
        }
    }

    private func hasEligibleSecondaryDevice(session: AVAudioSession) -> Bool {
        let inputPorts: Set<AVAudioSession.Port> = [.headsetMic, .bluetoothHFP, .bluetoothLE, .usbAudio]
        let outputPorts: Set<AVAudioSession.Port> = [.headphones, .bluetoothHFP, .bluetoothA2DP, .bluetoothLE, .usbAudio]
        let hasInput = session.availableInputs?.contains(where: { inputPorts.contains($0.portType) }) ?? false
        let hasOutput = session.currentRoute.outputs.contains(where: { outputPorts.contains($0.portType) })
        return hasInput || hasOutput
    }

    private func currentRouteSignature() -> RouteSignature {
        RouteSignature(
            inputPortName: currentInputPortName,
            outputPortSummary: currentOutputPortSummary,
            sampleRateHz: actualInputSampleRateHz,
            isBluetooth: isBluetoothRoute,
            isCarRoute: isCarAudioRoute,
            isCarAvailable: isCarAudioAvailable,
            isNarrowband: isNarrowbandHardware,
            topology: dualRouteTopology
        )
    }

    public func refreshRouteSnapshot() {
        let session = AVAudioSession.sharedInstance()
        let inputs = session.currentRoute.inputs
        let outputs = session.currentRoute.outputs

        currentInputPortName = inputs.isEmpty ? "None" : inputs.map(\.portName).joined(separator: " + ")
        currentOutputPortSummary = outputs.isEmpty ? "None" : outputs.map(\.portName).joined(separator: " + ")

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
        outputChannelCount = max(0, session.outputNumberOfChannels)
        isSharedAirPodsStereoReady = Self.hasStereoEarbudOutput(
            outputs: rawOutputPairs,
            totalOutputChannels: session.outputNumberOfChannels
        )
        let reconciledOutputs = DualRouteChannelTopology.reconcileOutputChannelCounts(
            outputs: rawOutputPairs,
            totalOutputChannels: session.outputNumberOfChannels
        )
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
        let floorMs = isBluetoothRoute ? 260 : (isCarAudioRoute ? 240 : 120)
        outputLatencyMs = min(480, max(floorMs, reported))
    }

    /// Evaluates whether CarPlay / `.carAudio` connected or disconnected and auto-switches profile when enabled.
    /// Returns `true` if `apply(profile:)` was invoked as a result of an auto-switch.
    @discardableResult
    public func syncAutoCarAudioProfileIfNeeded() -> Bool {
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
            activeProfile = target
            effectiveProfile = target
            fallbackNotice = nil
            lastError = nil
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
                    self.isSessionActive = false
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
                        let eligible = self.hasEligibleSecondaryDevice(session: AVAudioSession.sharedInstance())
                        if eligible != self.isDualRouteActive {
                            self.apply(profile: .dualRouteWhisper, intent: self.activeCaptureIntent)
                        }
                    }
                    if self.isSessionDesiredActive,
                       self.activeProfile == .sharedAirPods {
                        switch self.liveSharedAirPodsRouteState() {
                        case .stereoReady:
                            if self.effectiveProfile != .sharedAirPods {
                                self.apply(profile: .sharedAirPods, intent: self.activeCaptureIntent)
                            } else if self.fallbackNotice != nil {
                                self.isSharedAirPodsStereoReady = true
                                self.fallbackNotice = nil
                                self.onRouteDidChange?()
                            }
                        case .headphoneConnectedWaitingForStereo:
                            if self.effectiveProfile != .sharedAirPods {
                                self.apply(profile: .sharedAirPods, intent: self.activeCaptureIntent)
                            }
                        case .noHeadphoneOutput:
                            if self.effectiveProfile == .sharedAirPods {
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

    private func handleRouteChangeNotification(reasonRaw: UInt?) {
        let reason = reasonRaw.flatMap(AVAudioSession.RouteChangeReason.init(rawValue:))
        let prevSig = currentRouteSignature()
        refreshRouteSnapshot()
        let nextSig = currentRouteSignature()

        // Suppress duplicate self-triggered bursts right after apply() when hardware route did not change
        if let reason, (reason == .categoryChange || reason == .override) {
            let elapsed = ProcessInfo.processInfo.systemUptime - lastSelfApplyUptime
            if elapsed < 0.35 && prevSig == nextSig {
                return
            }
        }

        // Re-evaluate DualRoute Whisper when secondary earbuds connect or disconnect
        if activeProfile == .dualRouteWhisper,
           isSessionDesiredActive,
           let reason,
           (reason == .newDeviceAvailable || reason == .oldDeviceUnavailable) {
            let eligible = hasEligibleSecondaryDevice(session: AVAudioSession.sharedInstance())
            if eligible != isDualRouteActive {
                apply(profile: .dualRouteWhisper, intent: activeCaptureIntent)
                return
            }
        }

        // Keep Shared AirPods (one bud each) in sync with any route change: A2DP arriving
        // asynchronously after an HFP -> A2DP switch, AirPods appearing, or disconnecting.
        if activeProfile == .sharedAirPods, isSessionDesiredActive {
            let routeState = liveSharedAirPodsRouteState()
            let justConnected = reason == .newDeviceAvailable
            switch routeState {
            case .stereoReady:
                if effectiveProfile != .sharedAirPods {
                    apply(profile: .sharedAirPods, intent: activeCaptureIntent)
                    return
                }
                if !isSharedAirPodsStereoReady || fallbackNotice != nil {
                    isSharedAirPodsStereoReady = true
                    fallbackNotice = nil
                    onRouteDidChange?()
                    return
                }
            case .headphoneConnectedWaitingForStereo:
                if effectiveProfile != .sharedAirPods || justConnected {
                    apply(profile: .sharedAirPods, intent: activeCaptureIntent)
                    return
                }
            case .noHeadphoneOutput:
                if effectiveProfile == .sharedAirPods {
                    apply(profile: .sharedAirPods, intent: activeCaptureIntent)
                    return
                }
            }
        }

        let didAutoSwitch = isSessionDesiredActive ? syncAutoCarAudioProfileIfNeeded() : false
        if !didAutoSwitch {
            onRouteDidChange?()
        }
    }

    private func handleHardwareMuteNotification(_ muted: Bool) {
        if let last = lastSelfMuteSet,
           last.muted == muted,
           (ProcessInfo.processInfo.systemUptime - last.uptime) < 0.35 {
            lastSelfMuteSet = nil
            return
        }
        lastSelfMuteSet = nil
        onHardwareMuteChanged?(muted)
    }

    private func handleInterruption(typeRaw: UInt?, optionsRaw: UInt) {
        guard let typeRaw, let type = AVAudioSession.InterruptionType(rawValue: typeRaw) else { return }
        switch type {
        case .began:
            isSessionConfiguredForEffectiveProfile = false
            isSessionActive = false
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
