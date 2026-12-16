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

    public var id: String { rawValue }

    public var displayName: String {
        switch self {
        case .tabletopSpeakerphone: return "Tabletop Speakerphone"
        case .headsetEarbuds: return "Headset / AirPods"
        case .carAudio: return "CarPlay / Car Audio"
        case .dualRouteWhisper: return "DualRoute Whisper (iOS 26.2)"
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
            return CarAudioAutoSwitchTransition(targetProfile: nil, savedPreCarProfile: nil)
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

/// Manages `AVAudioSession` across Tabletop Speakerphone, Bluetooth Headset, CarPlay / Car Audio, and iOS 26.2 DualRoute.
@MainActor
@Observable
public final class AudioRouteController {
    public private(set) var activeProfile: KhuuAudioProfile = .tabletopSpeakerphone
    public private(set) var effectiveProfile: KhuuAudioProfile = .tabletopSpeakerphone
    public private(set) var currentInputPortName: String = "Built-In Mic"
    public private(set) var currentOutputPortSummary: String = "Speaker"
    public private(set) var isBluetoothRoute: Bool = false
    public private(set) var isCarAudioRoute: Bool = false
    public private(set) var isCarAudioAvailable: Bool = false
    public private(set) var carPortName: String? = nil
    public private(set) var isAutoCarProfileActive: Bool = false
    public var autoSwitchForCarAudio: Bool = true
    public private(set) var isDualRouteActive: Bool = false
    public private(set) var dualRouteTopology: DualRouteChannelTopology = DualRouteChannelTopology()
    public private(set) var isNarrowbandHardware: Bool = false
    public private(set) var actualInputSampleRateHz: Int = 48_000
    public private(set) var activeMicrophoneMode: AVCaptureDevice.MicrophoneMode = .standard
    public private(set) var preferredMicrophoneMode: AVCaptureDevice.MicrophoneMode = .standard
    public private(set) var isPreparingMicrophoneMode: Bool = false
    public private(set) var outputLatencyMs: Int = 120
    public private(set) var fallbackNotice: String?
    public private(set) var lastError: String?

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

    private let tokenBag = RouteObserverTokenBag()
    private var isSessionConfiguredForEffectiveProfile = false
    private var isMicModeProbeActive = false
    private var stopMicModeProbeHandler: (@MainActor () -> Void)?
    private var micModeProbeCleanupTask: Task<Void, Never>?
    private var didResignActiveDuringMicModeProbe = false
    private var savedPreCarProfile: KhuuAudioProfile?
    private var userOverrodeInCarSession = false
    private var isApplyingAutoCarSwitch = false

    public init() {
        refreshRouteSnapshot()
        installNotificationObservers()
    }

    /// Ensures the requested audio profile is active without redundantly reconfiguring
    /// `AVAudioSession` (which blocks the main thread and triggers `AVAudioEngineConfigurationChange`).
    public func ensureActive(profile: KhuuAudioProfile, intent: AudioCaptureIntent = .tabletopFarField) {
        if isSessionConfiguredForEffectiveProfile,
           activeProfile == profile,
           effectiveProfile == profile,
           !isMicModeProbeActive {
            return
        }
        apply(profile: profile, intent: intent)
    }

    public func apply(profile: KhuuAudioProfile, intent: AudioCaptureIntent = .tabletopFarField) {
        _ = intent
        stopMicrophoneModeProbe()
        if !isApplyingAutoCarSwitch {
            if isCarAudioAvailable && profile != .carAudio {
                userOverrodeInCarSession = true
                savedPreCarProfile = nil
                isAutoCarProfileActive = false
            } else if profile == .carAudio {
                userOverrodeInCarSession = false
            }
        }
        isSessionConfiguredForEffectiveProfile = false
        activeProfile = profile
        fallbackNotice = nil
        lastError = nil

        let session = AVAudioSession.sharedInstance()
        do {
            switch profile {
            case .tabletopSpeakerphone:
                try configureTabletopSpeakerphone(session: session)
                effectiveProfile = .tabletopSpeakerphone
                isDualRouteActive = false

            case .headsetEarbuds:
                try session.setCategory(
                    .playAndRecord,
                    mode: .voiceChat,
                    options: [.allowBluetoothHFP, .allowBluetoothA2DP]
                )
                try? session.setPreferredInput(nil)
                try session.setPreferredSampleRate(48_000)
                try session.setPreferredIOBufferDuration(0.010)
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
                        try session.setActive(true, options: [])
                        try? configureBuiltInMicOmnidirectional(session: session)
                        effectiveProfile = .dualRouteWhisper
                        isDualRouteActive = true
                    } catch {
                        fallbackNotice = "DualRoute unavailable; using Tabletop Speakerphone."
                        try configureTabletopSpeakerphone(session: session)
                        effectiveProfile = .tabletopSpeakerphone
                        isDualRouteActive = false
                    }
                } else {
                    fallbackNotice = "Connect earbuds for DualRoute Whisper; using Speakerphone."
                    try configureTabletopSpeakerphone(session: session)
                    effectiveProfile = .tabletopSpeakerphone
                    isDualRouteActive = false
                }
            }
            isSessionConfiguredForEffectiveProfile = true
        } catch {
            lastError = "Audio session error: \(error.localizedDescription)"
        }

        refreshRouteSnapshot()
        onRouteDidChange?()
    }

    public func deactivate() {
        stopMicrophoneModeProbe()
        isSessionConfiguredForEffectiveProfile = false
        try? AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation])
    }

    public func setHardwareInputMuted(_ muted: Bool) {
        if #available(iOS 17.0, *) {
            try? AVAudioApplication.shared.setInputMuted(muted)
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

        switch AVAudioApplication.shared.recordPermission {
        case .denied:
            fallbackNotice = "Allow Microphone access in iOS Settings to choose an iOS Mic Mode."
            return
        case .undetermined:
            let granted = await AVAudioApplication.requestRecordPermission()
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
            stopMicrophoneModeProbe()
            ensureActive(profile: activeProfile)
            if let startProbe {
                try await startProbe()
                isMicModeProbeActive = true
                stopMicModeProbeHandler = stopProbe
                didResignActiveDuringMicModeProbe = false
                // Safety cap so the temporary mic probe never stays running indefinitely (e.g. Simulator).
                micModeProbeCleanupTask = Task { @MainActor [weak self] in
                    try? await Task.sleep(for: .seconds(45))
                    guard !Task.isCancelled else { return }
                    self?.refreshRouteSnapshot()
                    self?.stopMicrophoneModeProbe()
                }
                // Give mediaserverd a brief beat to register the active VPIO input client before presenting.
                try? await Task.sleep(for: .milliseconds(150))
                guard isMicModeProbeActive else { return }
            }
            AVCaptureDevice.showSystemUserInterface(.microphoneModes)
        } catch {
            stopMicrophoneModeProbe()
            lastError = "Unable to open iOS Mic Mode picker: \(error.localizedDescription)"
        }
    }

    /// Stops any temporary microphone-mode probe tap started from Settings.
    public func stopMicrophoneModeProbe() {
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

    private func configureTabletopSpeakerphone(session: AVAudioSession) throws {
        try session.setCategory(
            .playAndRecord,
            mode: .voiceChat,
            options: [.defaultToSpeaker, .allowBluetoothHFP]
        )
        try? session.setPreferredInput(nil)
        try session.setPreferredSampleRate(48_000)
        try session.setPreferredIOBufferDuration(0.010)
        try session.setActive(true, options: [])
        try? configureBuiltInMicOmnidirectional(session: session)
    }

    /// Configures cabin-tuned CarPlay / Car Audio routing.
    /// Avoids `.mixWithOthers` so Khuu retains CarPlay Now Playing and steering-wheel controls,
    /// and prefers the vehicle's `.carAudio` cabin microphone (hardware automotive AEC) when available.
    private func configureCarAudio(session: AVAudioSession) throws {
        try session.setCategory(
            .playAndRecord,
            mode: .voiceChat,
            options: [.allowBluetoothHFP, .allowBluetoothA2DP, .defaultToSpeaker]
        )
        if let carInput = session.availableInputs?.first(where: { $0.portType == .carAudio }) {
            try? session.setPreferredInput(carInput)
        } else {
            try? session.setPreferredInput(nil)
        }
        try session.setPreferredSampleRate(48_000)
        try session.setPreferredIOBufferDuration(0.010)
        try session.setActive(true, options: [])
    }

    private func configureBuiltInMicOmnidirectional(session: AVAudioSession) throws {
        guard let builtInMic = session.availableInputs?.first(where: { $0.portType == .builtInMic }),
              let dataSources = builtInMic.dataSources else { return }
        for source in dataSources {
            if let supported = source.supportedPolarPatterns, supported.contains(.omnidirectional) {
                try source.setPreferredPolarPattern(.omnidirectional)
                try builtInMic.setPreferredDataSource(source)
                try session.setPreferredInput(builtInMic)
                return
            }
        }
    }

    private func hasEligibleSecondaryDevice(session: AVAudioSession) -> Bool {
        let inputPorts: Set<AVAudioSession.Port> = [.headsetMic, .bluetoothHFP, .bluetoothLE]
        let outputPorts: Set<AVAudioSession.Port> = [.headphones, .bluetoothHFP, .bluetoothLE]
        let hasInput = session.availableInputs?.contains(where: { inputPorts.contains($0.portType) }) ?? false
        let hasOutput = session.currentRoute.outputs.contains(where: { outputPorts.contains($0.portType) })
        return hasInput || hasOutput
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

        let outputPairs: [(AVAudioSession.Port, Int)] = outputs.map { desc in
            let count = max(1, desc.channels?.count ?? 1)
            return (desc.portType, count)
        }
        dualRouteTopology = DualRouteChannelTopology.compute(outputs: outputPairs)

        let rate = Int(round(session.sampleRate))
        actualInputSampleRateHz = rate > 0 ? rate : 48_000
        isNarrowbandHardware = (isBluetoothRoute && actualInputSampleRateHz <= 16_000)
            || (isCarAudioRoute && actualInputSampleRateHz <= 8_000)
        activeMicrophoneMode = AVCaptureDevice.activeMicrophoneMode
        preferredMicrophoneMode = AVCaptureDevice.preferredMicrophoneMode

        let reported = Int(round((session.ioBufferDuration + session.outputLatency) * 1000.0))
        let floorMs = isBluetoothRoute ? 260 : (isCarAudioRoute ? 240 : 120)
        outputLatencyMs = min(480, max(floorMs, reported))
    }

    /// Evaluates whether CarPlay / `.carAudio` connected or disconnected and auto-switches profile when enabled.
    public func syncAutoCarAudioProfileIfNeeded() {
        guard !isApplyingAutoCarSwitch else { return }
        let transition = CarAudioAutoSwitchTransition.resolve(
            activeProfile: activeProfile,
            savedPreCarProfile: savedPreCarProfile,
            isCarConnected: isCarAudioAvailable,
            autoSwitchEnabled: autoSwitchForCarAudio,
            userOverrodeInCar: userOverrodeInCarSession
        )
        savedPreCarProfile = transition.savedPreCarProfile
        guard let target = transition.targetProfile else {
            if !isCarAudioAvailable {
                isAutoCarProfileActive = false
            }
            return
        }
        let switchedToCar = target == .carAudio
        let portLabel = carPortName
        isApplyingAutoCarSwitch = true
        isAutoCarProfileActive = switchedToCar
        apply(profile: target)
        isApplyingAutoCarSwitch = false
        onAutoCarProfileChanged?(switchedToCar, portLabel)
    }

    private func installNotificationObservers() {
        let center = NotificationCenter.default

        tokenBag.add(
            center.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main) { [weak self] _ in
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    self.refreshRouteSnapshot()
                    self.syncAutoCarAudioProfileIfNeeded()
                    self.onRouteDidChange?()
                }
            }
        )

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
                    self.apply(profile: self.activeProfile)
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
                    self.syncAutoCarAudioProfileIfNeeded()
                    if self.isMicModeProbeActive && self.didResignActiveDuringMicModeProbe {
                        self.stopMicrophoneModeProbe()
                    }
                }
            }
        )
    }

    private func handleInterruption(typeRaw: UInt?, optionsRaw: UInt) {
        guard let typeRaw, let type = AVAudioSession.InterruptionType(rawValue: typeRaw) else { return }
        switch type {
        case .began:
            isSessionConfiguredForEffectiveProfile = false
            onInterruptionChanged?(true, false)
        case .ended:
            let opts = AVAudioSession.InterruptionOptions(rawValue: optionsRaw)
            let shouldResume = opts.contains(.shouldResume)
            if shouldResume {
                apply(profile: activeProfile)
            }
            onInterruptionChanged?(false, shouldResume)
        @unknown default:
            break
        }
    }
}
