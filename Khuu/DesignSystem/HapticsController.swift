import CoreHaptics
import Foundation
import UIKit

public enum KhuuHapticCue: Sendable {
    case speechGateOpened
    case translationReceived
    case bargeInInterrupt
    case walkiePTTDown
    case walkiePTTUp
    case micMuted
    case micUnmuted
    case connectionWarning
}

/// CoreHaptics engine with tactile voice-lifecycle cues and UIKit fallback.
@MainActor
public final class HapticsController {
    public var isEnabled: Bool = true
    private var engine: CHHapticEngine?
    private let supportsHaptics: Bool

    public init() {
        self.supportsHaptics = CHHapticEngine.capabilitiesForHardware().supportsHaptics
        prepareEngineIfNeeded()
    }

    public func restartEngineIfNeeded() {
        guard isEnabled, supportsHaptics else { return }
        if engine == nil {
            prepareEngineIfNeeded()
        } else {
            try? engine?.start()
        }
    }

    public func play(_ cue: KhuuHapticCue) {
        guard isEnabled else { return }
        guard supportsHaptics else {
            playFallbackUIKit(cue)
            return
        }

        if engine == nil {
            prepareEngineIfNeeded()
        }
        guard let engine else {
            playFallbackUIKit(cue)
            return
        }

        do {
            try engine.start()
            let pattern = try buildPattern(for: cue)
            let player = try engine.makePlayer(with: pattern)
            try player.start(atTime: CHHapticTimeImmediate)
        } catch {
            playFallbackUIKit(cue)
        }
    }

    private func prepareEngineIfNeeded() {
        guard supportsHaptics else { return }
        do {
            let eng = try CHHapticEngine()
            eng.playsHapticsOnly = true
            eng.isAutoShutdownEnabled = true
            eng.stoppedHandler = { [weak self] _ in
                Task { @MainActor [weak self] in
                    self?.engine = nil
                }
            }
            eng.resetHandler = { [weak self] in
                Task { @MainActor [weak self] in
                    try? self?.engine?.start()
                }
            }
            try eng.start()
            self.engine = eng
        } catch {
            self.engine = nil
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
