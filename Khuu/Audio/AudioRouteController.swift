import AVFAudio
import AVFoundation
import Foundation
import Observation
import os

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

/// Hardware audio routing profiles for Khuu on iOS 26.2+.
public enum KhuuAudioProfile: String, CaseIterable, Codable, Sendable, Identifiable {
    case tabletopSpeakerphone
    case headsetEarbuds
    case dualRouteWhisper

    public var id: String { rawValue }

    public var displayName: String {
        switch self {
        case .tabletopSpeakerphone: return "Tabletop Speakerphone"
        case .headsetEarbuds: return "Headset / AirPods"
        case .dualRouteWhisper: return "DualRoute Whisper (iOS 26.2)"
        }
    }
}

/// Capture intent guiding polar pattern selection and far-field/handheld mic tuning.
public enum AudioCaptureIntent: String, Sendable, Equatable {
    case tabletopFarField
    case handheldDirectional
    case headset
}

/// Flattened Core Audio channel mapping for iOS 26.2 DualRoute speaker vs. earbud separation.
public struct DualRouteChannelTopology: Sendable, Equatable {
    public let totalOutputChannels: Int
    public let primarySpeakerChannels: [Int32]
    public let secondaryEarbudChannels: [Int32]

    public var supportsIndependentSplit: Bool {
        !primarySpeakerChannels.isEmpty && !secondaryEarbudChannels.isEmpty
    }

    public init(
        totalOutputChannels: Int = 0,
        primarySpeakerChannels: [Int32] = [],
        secondaryEarbudChannels: [Int32] = []
    ) {
        self.totalOutputChannels = totalOutputChannels
        self.primarySpeakerChannels = primarySpeakerChannels
        self.secondaryEarbudChannels = secondaryEarbudChannels
    }

    public static func compute(
        outputs: [(portType: AVAudioSession.Port, channelCount: Int)]
    ) -> DualRouteChannelTopology {
        let primaryPorts: Set<AVAudioSession.Port> = [.builtInSpeaker, .builtInReceiver]
        let secondaryPorts: Set<AVAudioSession.Port> = [
            .headphones, .bluetoothHFP, .bluetoothA2DP, .bluetoothLE, .usbAudio,
        ]

        var primary: [Int32] = []
        var secondary: [Int32] = []
        var cursor: Int32 = 0

        for out in outputs {
            let count = max(1, out.channelCount)
            for _ in 0..<count {
                if primaryPorts.contains(out.portType) {
                    primary.append(cursor)
                } else if secondaryPorts.contains(out.portType) {
                    secondary.append(cursor)
                }
                cursor += 1
            }
        }

        return DualRouteChannelTopology(
            totalOutputChannels: Int(cursor),
            primarySpeakerChannels: primary,
            secondaryEarbudChannels: secondary
        )
    }

    /// Maps engine stereo mixer channel 0 -> built-in speaker, channel 1 -> AirPods/headset.
    public static func buildSplitChannelMap(for topology: DualRouteChannelTopology) -> [Int32] {
        guard topology.totalOutputChannels > 0 else { return [] }
        var map = Array(repeating: Int32(-1), count: topology.totalOutputChannels)
        for idx in topology.primarySpeakerChannels where Int(idx) < map.count {
            map[Int(idx)] = 0
        }
        for idx in topology.secondaryEarbudChannels where Int(idx) < map.count {
            map[Int(idx)] = 1
        }
        return map
    }
}

/// Manages `AVAudioSession` across Tabletop Speakerphone, Bluetooth Headset, iOS 26.2 DualRoute,
/// AirPods stem mute sync, and system Voice Isolation microphone modes.
@MainActor
@Observable
public final class AudioRouteController {
    public private(set) var activeProfile: KhuuAudioProfile = .tabletopSpeakerphone
    public private(set) var effectiveProfile: KhuuAudioProfile = .tabletopSpeakerphone
    public private(set) var activeIntent: AudioCaptureIntent = .tabletopFarField
    public private(set) var currentInputPortName: String = "Built-In Mic"
    public private(set) var currentOutputPortSummary: String = "Speaker"
    public private(set) var isBluetoothRoute: Bool = false
    public private(set) var isDualRouteActive: Bool = false
    public private(set) var actualInputSampleRateHz: Int = 48_000
    public private(set) var isNarrowbandHardware: Bool = false
    public private(set) var dualRouteTopology: DualRouteChannelTopology = DualRouteChannelTopology()
    public private(set) var activeMicrophoneMode: AVCaptureDevice.MicrophoneMode = .standard
    public private(set) var isHardwareInputMuted: Bool = false
    public private(set) var outputLatencyMs: Int = 120
    public private(set) var fallbackNotice: String?
    public private(set) var lastError: String?

    public var onRouteDidChange: (@MainActor () -> Void)?
    public var onInterruptionChanged: (@MainActor (_ began: Bool, _ shouldResume: Bool) -> Void)?
    public var onMediaServicesReset: (@MainActor () -> Void)?
    public var onHardwareMuteChanged: (@MainActor (Bool) -> Void)?

    private let tokenBag = RouteObserverTokenBag()
    private var isUpdatingHardwareMuteFromSystem = false

    public init() {
        refreshRouteSnapshot()
        installNotificationObservers()
        installHardwareMuteHandler()
    }

    public func apply(profile: KhuuAudioProfile, intent: AudioCaptureIntent = .tabletopFarField) {
        activeProfile = profile
        activeIntent = intent
        fallbackNotice = nil
        lastError = nil

        let session = AVAudioSession.sharedInstance()
        do {
            switch profile {
            case .tabletopSpeakerphone:
                try configureTabletopSpeakerphone(session: session, intent: intent)
                effectiveProfile = .tabletopSpeakerphone
                isDualRouteActive = false

            case .headsetEarbuds:
                try configureHeadsetEarbuds(session: session)
                effectiveProfile = .headsetEarbuds
                isDualRouteActive = false

            case .dualRouteWhisper:
                if hasEligibleSecondaryDevice(session: session) {
                    do {
                        try configureDualRouteWhisper(session: session)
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
            }
            try? session.setPrefersNoInterruptionsFromSystemAlerts(true)
        } catch {
            lastError = "Audio session error: \(error.localizedDescription)"
        }

        refreshRouteSnapshot()
        onRouteDidChange?()
    }

    public func deactivate() {
        let session = AVAudioSession.sharedInstance()
        try? session.setPrefersNoInterruptionsFromSystemAlerts(false)
        try? session.setActive(false, options: [.notifyOthersOnDeactivation])
    }

    public func setHardwareInputMuted(_ muted: Bool) {
        guard !isUpdatingHardwareMuteFromSystem else { return }
        isHardwareInputMuted = muted
        do {
            try AVAudioApplication.shared.setInputMuted(muted)
        } catch {
            // Best-effort sync; software mute in LiveAudioEngine remains authoritative.
        }
    }

    public func presentSystemMicrophoneModes() {
        guard AVCaptureDevice.authorizationStatus(for: .audio) == .authorized else { return }
        AVCaptureDevice.showSystemUserInterface(.microphoneModes)
    }

    public var microphoneModeLabel: String {
        switch activeMicrophoneMode {
        case .standard: return "Standard"
        case .wideSpectrum: return "Wide Spectrum"
        case .voiceIsolation: return "Voice Isolation"
        @unknown default: return "Standard"
        }
    }

    private func configureTabletopSpeakerphone(session: AVAudioSession, intent: AudioCaptureIntent) throws {
        let preferredOptions: AVAudioSession.CategoryOptions = intent == .tabletopFarField
            ? [.defaultToSpeaker, .allowBluetoothHFP, .farFieldInput]
            : [.defaultToSpeaker, .allowBluetoothHFP]

        do {
            try session.setCategory(.playAndRecord, mode: .voiceChat, options: preferredOptions)
        } catch {
            try session.setCategory(
                .playAndRecord,
                mode: .voiceChat,
                options: [.defaultToSpeaker, .allowBluetoothHFP]
            )
        }
        try? session.setPreferredInput(nil)
        try session.setPreferredSampleRate(48_000)
        try session.setPreferredIOBufferDuration(0.010)
        try session.setActive(true, options: [])

        let targetPolar: AVAudioSession.PolarPattern = intent == .handheldDirectional
            ? .cardioid
            : .omnidirectional
        try? configureBuiltInMicPolarPattern(session: session, preferred: targetPolar)
    }

    private func configureHeadsetEarbuds(session: AVAudioSession) throws {
        do {
            try session.setCategory(
                .playAndRecord,
                mode: .voiceChat,
                options: [.allowBluetoothHFP, .allowBluetoothA2DP, .bluetoothHighQualityRecording]
            )
        } catch {
            try session.setCategory(
                .playAndRecord,
                mode: .voiceChat,
                options: [.allowBluetoothHFP, .allowBluetoothA2DP]
            )
        }
        try? session.setPreferredInput(nil)
        try session.setPreferredSampleRate(48_000)
        try session.setPreferredIOBufferDuration(0.010)
        try session.setActive(true, options: [])
    }

    private func configureDualRouteWhisper(session: AVAudioSession) throws {
        let optionCandidates: [AVAudioSession.CategoryOptions] = [
            [.allowBluetoothHFP, .bluetoothHighQualityRecording, .farFieldInput],
            [.allowBluetoothHFP, .farFieldInput],
            [.allowBluetoothHFP],
        ]
        var configured = false
        var lastCatError: Error?
        for opts in optionCandidates {
            do {
                try session.setCategory(.multiRoute, mode: .dualRoute, options: opts)
                configured = true
                break
            } catch {
                lastCatError = error
            }
        }
        if !configured, let lastCatError {
            throw lastCatError
        }

        try session.setPreferredSampleRate(48_000)
        try session.setPreferredIOBufferDuration(0.010)
        try session.setActive(true, options: [])
        try? configureBuiltInMicPolarPattern(session: session, preferred: .omnidirectional)
    }

    private func configureBuiltInMicPolarPattern(
        session: AVAudioSession,
        preferred: AVAudioSession.PolarPattern
    ) throws {
        guard let builtInMic = session.availableInputs?.first(where: { $0.portType == .builtInMic }),
              let dataSources = builtInMic.dataSources else { return }

        let fallbackChain: [AVAudioSession.PolarPattern] = preferred == .cardioid
            ? [.cardioid, .subcardioid, .omnidirectional]
            : [.omnidirectional]

        for pattern in fallbackChain {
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
        let inputPorts: Set<AVAudioSession.Port> = [.headsetMic, .bluetoothHFP, .bluetoothLE]
        let outputPorts: Set<AVAudioSession.Port> = [.headphones, .bluetoothHFP, .bluetoothA2DP, .bluetoothLE, .usbAudio]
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

        let sr = Int(round(session.sampleRate))
        actualInputSampleRateHz = sr > 0 ? sr : 48_000
        isNarrowbandHardware = sr > 0 && sr <= 10_000

        let outputDescriptors = outputs.map { ($0.portType, max(1, $0.channels?.count ?? 1)) }
        dualRouteTopology = DualRouteChannelTopology.compute(outputs: outputDescriptors)
        activeMicrophoneMode = AVCaptureDevice.activeMicrophoneMode
        isHardwareInputMuted = AVAudioApplication.shared.isInputMuted

        let reported = Int(round((session.ioBufferDuration + session.outputLatency) * 1000.0))
        let floorMs = isBluetoothRoute ? 260 : 120
        outputLatencyMs = min(480, max(floorMs, reported))
    }

    private func installHardwareMuteHandler() {
        try? AVAudioApplication.shared.setInputMuteStateChangeHandler { [weak self] muted in
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.isUpdatingHardwareMuteFromSystem = true
                self.isHardwareInputMuted = muted
                self.onHardwareMuteChanged?(muted)
                self.isUpdatingHardwareMuteFromSystem = false
            }
            return true
        }
    }

    private func installNotificationObservers() {
        let center = NotificationCenter.default

        tokenBag.add(
            center.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main) { [weak self] _ in
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    if self.activeProfile == .dualRouteWhisper && !self.hasEligibleSecondaryDevice(session: AVAudioSession.sharedInstance()) {
                        self.isDualRouteActive = false
                    }
                    self.refreshRouteSnapshot()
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
                    self.apply(profile: self.activeProfile, intent: self.activeIntent)
                    self.onMediaServicesReset?()
                }
            }
        )

        tokenBag.add(
            center.addObserver(forName: AVAudioApplication.inputMuteStateChangeNotification, object: nil, queue: .main) { [weak self] note in
                let muted = note.userInfo?[AVAudioApplication.inputMuteStateKey] as? Bool
                Task { @MainActor [weak self] in
                    guard let self, let muted else { return }
                    self.isUpdatingHardwareMuteFromSystem = true
                    self.isHardwareInputMuted = muted
                    self.onHardwareMuteChanged?(muted)
                    self.isUpdatingHardwareMuteFromSystem = false
                }
            }
        )
    }

    private func handleInterruption(typeRaw: UInt?, optionsRaw: UInt) {
        guard let typeRaw, let type = AVAudioSession.InterruptionType(rawValue: typeRaw) else { return }
        switch type {
        case .began:
            onInterruptionChanged?(true, false)
        case .ended:
            let opts = AVAudioSession.InterruptionOptions(rawValue: optionsRaw)
            let shouldResume = opts.contains(.shouldResume)
            if shouldResume {
                apply(profile: activeProfile, intent: activeIntent)
            }
            onInterruptionChanged?(false, shouldResume)
        @unknown default:
            break
        }
    }
}
