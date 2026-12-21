import AVFAudio
import CoreHaptics
import Foundation
import UIKit
import os

public enum KhuuHapticCue: Sendable, Hashable {
    case speechGateOpened
    case translationReceived
    case bargeInInterrupt
    case walkiePTTDown
    case walkiePTTUp
    case micMuted
    case micUnmuted
    case connectionWarning
}

/// Tracks which CoreHaptics engine is currently running by identity so stopped/reset
/// callbacks from a stale engine can never clear a newer engine's running state.
internal final class HapticEngineRunningTracker: @unchecked Sendable {
    private let runningIdLock = OSAllocatedUnfairLock<ObjectIdentifier?>(initialState: nil)

    func markRunning(_ engine: AnyObject) {
        let id = ObjectIdentifier(engine)
        runningIdLock.withLock { $0 = id }
    }

    func markStopped(_ engine: AnyObject) {
        markStopped(id: ObjectIdentifier(engine))
    }

    func markStopped(id: ObjectIdentifier) {
        runningIdLock.withLock { current in
            if current == id {
                current = nil
            }
        }
    }

    func isRunning(_ engine: AnyObject) -> Bool {
        let id = ObjectIdentifier(engine)
        return runningIdLock.withLock { $0 == id }
    }

    func reset() {
        runningIdLock.withLock { $0 = nil }
    }
}

/// CoreHaptics engine with tactile voice-lifecycle cues and UIKit fallback.
/// Defers engine startup until first cue or explicit foreground resume.
@MainActor
public final class HapticsController {
    public var isEnabled: Bool = true
    private var engine: CHHapticEngine?
    private let runningTracker = HapticEngineRunningTracker()
    private let supportsHaptics: Bool
    private var lastPlayedAtMs: [KhuuHapticCue: Double] = [:]

    private static func minimumIntervalMs(for cue: KhuuHapticCue) -> Double {
        switch cue {
        case .speechGateOpened: return 1_500
        case .translationReceived: return 500
        case .bargeInInterrupt: return 250
        case .walkiePTTDown, .walkiePTTUp: return 150
        case .micMuted, .micUnmuted: return 150
        case .connectionWarning: return 3_000
        }
    }

    public init() {
        self.supportsHaptics = CHHapticEngine.capabilitiesForHardware().supportsHaptics
    }

    public func restartEngineIfNeeded() {
        guard isEnabled, supportsHaptics else { return }
        if engine == nil {
            createEngineIfNeeded()
        }
        guard let engine, !runningTracker.isRunning(engine) else { return }
        do {
            try engine.start()
            runningTracker.markRunning(engine)
        } catch {
            runningTracker.markStopped(engine)
            self.engine = nil
        }
    }

    /// Clears cached CoreHaptics engine state without any synchronous XPC.
    /// `play(_:)` lazily creates and starts a fresh engine on the next cue.
    public func invalidateEngine() {
        runningTracker.reset()
        engine = nil
    }

    public func play(_ cue: KhuuHapticCue) {
        guard isEnabled else { return }
        let nowMs = ProcessInfo.processInfo.systemUptime * 1000.0
        if let last = lastPlayedAtMs[cue], nowMs - last < Self.minimumIntervalMs(for: cue) {
            return
        }
        lastPlayedAtMs[cue] = nowMs
        guard supportsHaptics else {
            playFallbackUIKit(cue)
            return
        }

        if engine == nil {
            createEngineIfNeeded()
        }
        guard let engine else {
            playFallbackUIKit(cue)
            return
        }

        do {
            if !runningTracker.isRunning(engine) {
                try engine.start()
                runningTracker.markRunning(engine)
            }
            let pattern = try buildPattern(for: cue)
            let player = try engine.makePlayer(with: pattern)
            try player.start(atTime: CHHapticTimeImmediate)
        } catch {
            // Recreate cleanly on next cue after CoreHaptics / mediaserverd failure.
            runningTracker.markStopped(engine)
            self.engine = nil
            playFallbackUIKit(cue)
        }
    }

    private func createEngineIfNeeded() {
        guard supportsHaptics else { return }
        do {
            let eng = try CHHapticEngine(audioSession: AVAudioSession.sharedInstance())
            let engId = ObjectIdentifier(eng)
            let tracker = runningTracker
            eng.playsHapticsOnly = true
            eng.isAutoShutdownEnabled = true
            // Update the running identity synchronously on the CoreHaptics callback queue so a
            // synchronous PTT-down haptic never observes a stale `true` before the MainActor hops,
            // and a stale engine callback can never clear a newer engine's running state.
            eng.stoppedHandler = { [weak self] reason in
                tracker.markStopped(id: engId)
                Task { @MainActor [weak self] in
                    guard let self, let current = self.engine, ObjectIdentifier(current) == engId else { return }
                    if reason != .idleTimeout {
                        self.engine = nil
                    }
                }
            }
            eng.resetHandler = { [weak self] in
                tracker.markStopped(id: engId)
                Task { @MainActor [weak self] in
                    guard let self, let current = self.engine, ObjectIdentifier(current) == engId else { return }
                    self.engine = nil
                }
            }
            self.engine = eng
            tracker.reset()
        } catch {
            self.engine = nil
            runningTracker.reset()
        }
    }

    private func buildPattern(for cue: KhuuHapticCue) throws -> CHHapticPattern {
        let events: [CHHapticEvent]
        switch cue {
        case .speechGateOpened:
            events = [
                CHHapticEvent(
                    eventType: .hapticTransient,
                    parameters: [
                        CHHapticEventParameter(parameterID: .hapticIntensity, value: 0.42),
                        CHHapticEventParameter(parameterID: .hapticSharpness, value: 0.65),
                    ],
                    relativeTime: 0
                ),
            ]
        case .translationReceived:
            events = [
                CHHapticEvent(
                    eventType: .hapticTransient,
                    parameters: [
                        CHHapticEventParameter(parameterID: .hapticIntensity, value: 0.45),
                        CHHapticEventParameter(parameterID: .hapticSharpness, value: 0.45),
                    ],
                    relativeTime: 0
                ),
                CHHapticEvent(
                    eventType: .hapticTransient,
                    parameters: [
                        CHHapticEventParameter(parameterID: .hapticIntensity, value: 0.65),
                        CHHapticEventParameter(parameterID: .hapticSharpness, value: 0.55),
                    ],
                    relativeTime: 0.075
                ),
            ]
        case .bargeInInterrupt:
            events = [
                CHHapticEvent(
                    eventType: .hapticTransient,
                    parameters: [
                        CHHapticEventParameter(parameterID: .hapticIntensity, value: 0.78),
                        CHHapticEventParameter(parameterID: .hapticSharpness, value: 0.88),
                    ],
                    relativeTime: 0
                ),
            ]
        case .walkiePTTDown:
            events = [
                CHHapticEvent(
                    eventType: .hapticTransient,
                    parameters: [
                        CHHapticEventParameter(parameterID: .hapticIntensity, value: 0.72),
                        CHHapticEventParameter(parameterID: .hapticSharpness, value: 0.85),
                    ],
                    relativeTime: 0
                ),
            ]
        case .walkiePTTUp:
            events = [
                CHHapticEvent(
                    eventType: .hapticTransient,
                    parameters: [
                        CHHapticEventParameter(parameterID: .hapticIntensity, value: 0.50),
                        CHHapticEventParameter(parameterID: .hapticSharpness, value: 0.50),
                    ],
                    relativeTime: 0
                ),
                CHHapticEvent(
                    eventType: .hapticContinuous,
                    parameters: [
                        CHHapticEventParameter(parameterID: .hapticIntensity, value: 0.35),
                        CHHapticEventParameter(parameterID: .hapticSharpness, value: 0.30),
                    ],
                    relativeTime: 0.03,
                    duration: 0.08
                ),
            ]
        case .micMuted:
            events = [
                CHHapticEvent(
                    eventType: .hapticTransient,
                    parameters: [
                        CHHapticEventParameter(parameterID: .hapticIntensity, value: 0.60),
                        CHHapticEventParameter(parameterID: .hapticSharpness, value: 0.65),
                    ],
                    relativeTime: 0
                ),
                CHHapticEvent(
                    eventType: .hapticTransient,
                    parameters: [
                        CHHapticEventParameter(parameterID: .hapticIntensity, value: 0.35),
                        CHHapticEventParameter(parameterID: .hapticSharpness, value: 0.30),
                    ],
                    relativeTime: 0.08
                ),
            ]
        case .micUnmuted:
            events = [
                CHHapticEvent(
                    eventType: .hapticTransient,
                    parameters: [
                        CHHapticEventParameter(parameterID: .hapticIntensity, value: 0.35),
                        CHHapticEventParameter(parameterID: .hapticSharpness, value: 0.45),
                    ],
                    relativeTime: 0
                ),
                CHHapticEvent(
                    eventType: .hapticTransient,
                    parameters: [
                        CHHapticEventParameter(parameterID: .hapticIntensity, value: 0.68),
                        CHHapticEventParameter(parameterID: .hapticSharpness, value: 0.78),
                    ],
                    relativeTime: 0.08
                ),
            ]
        case .connectionWarning:
            events = [
                CHHapticEvent(
                    eventType: .hapticTransient,
                    parameters: [
                        CHHapticEventParameter(parameterID: .hapticIntensity, value: 0.70),
                        CHHapticEventParameter(parameterID: .hapticSharpness, value: 0.25),
                    ],
                    relativeTime: 0
                ),
                CHHapticEvent(
                    eventType: .hapticTransient,
                    parameters: [
                        CHHapticEventParameter(parameterID: .hapticIntensity, value: 0.70),
                        CHHapticEventParameter(parameterID: .hapticSharpness, value: 0.25),
                    ],
                    relativeTime: 0.12
                ),
            ]
        }
        return try CHHapticPattern(events: events, parameters: [])
    }

    private func playFallbackUIKit(_ cue: KhuuHapticCue) {
        switch cue {
        case .speechGateOpened, .micMuted, .micUnmuted:
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
        case .bargeInInterrupt, .walkiePTTDown, .walkiePTTUp:
            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        case .translationReceived:
            UINotificationFeedbackGenerator().notificationOccurred(.success)
        case .connectionWarning:
            UINotificationFeedbackGenerator().notificationOccurred(.warning)
        }
    }
}
