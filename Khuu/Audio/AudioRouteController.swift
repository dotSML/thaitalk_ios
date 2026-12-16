import AVFAudio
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

/// Manages `AVAudioSession` across Tabletop Speakerphone, Bluetooth Headset, and iOS 26.2 DualRoute.
@MainActor
@Observable
public final class AudioRouteController {
    public private(set) var activeProfile: KhuuAudioProfile = .tabletopSpeakerphone
    public private(set) var effectiveProfile: KhuuAudioProfile = .tabletopSpeakerphone
    public private(set) var currentInputPortName: String = "Built-In Mic"
    public private(set) var currentOutputPortSummary: String = "Speaker"
    public private(set) var isBluetoothRoute: Bool = false
    public private(set) var isDualRouteActive: Bool = false
    public private(set) var outputLatencyMs: Int = 120
    public private(set) var fallbackNotice: String?
    public private(set) var lastError: String?

    public var onRouteDidChange: (@MainActor () -> Void)?
    public var onInterruptionChanged: (@MainActor (_ began: Bool, _ shouldResume: Bool) -> Void)?
    public var onMediaServicesReset: (@MainActor () -> Void)?

    private let tokenBag = RouteObserverTokenBag()

    public init() {
        refreshRouteSnapshot()
        installNotificationObservers()
    }

    public func apply(profile: KhuuAudioProfile) {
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
        } catch {
            lastError = "Audio session error: \(error.localizedDescription)"
        }

        refreshRouteSnapshot()
        onRouteDidChange?()
    }

    public func deactivate() {
        try? AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation])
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

        let reported = Int(round((session.ioBufferDuration + session.outputLatency) * 1000.0))
        let floorMs = isBluetoothRoute ? 260 : 120
        outputLatencyMs = min(480, max(floorMs, reported))
    }

    private func installNotificationObservers() {
        let center = NotificationCenter.default

        tokenBag.add(
            center.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main) { [weak self] _ in
                Task { @MainActor [weak self] in
                    self?.refreshRouteSnapshot()
                    self?.onRouteDidChange?()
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
                apply(profile: activeProfile)
            }
            onInterruptionChanged?(false, shouldResume)
        @unknown default:
            break
        }
    }
}
