import SwiftUI

/// Smooth GPU-scaled 4-bar voice level indicator matching Khuu's AudioBars (2pt wide, 2pt gap, 16pt tall).
public struct AudioBarsView: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    public let level: Double
    public let color: Color
    public let active: Bool
    public let voiceDetected: Bool
    public let barHeight: CGFloat

    private static let weights: [Double] = [0.55, 1.0, 0.75, 0.90]
    private static let maxRestingLevel = 0.14
    private static let barWidth: CGFloat = 2
    private static let barSpacing: CGFloat = 2

    /// Clamps raw meter input into 0...1 and rejects non-finite values so bars never distort.
    nonisolated public static func clampedLevel(_ level: Double) -> Double {
        level.isFinite ? max(0.0, min(1.0, level)) : 0.0
    }

    /// Motion is only allowed when the meter is live, voice is detected, and Reduce Motion is off.
    nonisolated public static func shouldAnimate(
        active: Bool,
        voiceDetected: Bool,
        reduceMotion: Bool
    ) -> Bool {
        active && voiceDetected && !reduceMotion
    }

    public init(
        level: Double,
        color: Color,
        active: Bool = true,
        voiceDetected: Bool = true,
        barHeight: CGFloat = 16
    ) {
        self.level = level
        self.color = color
        self.active = active
        self.voiceDetected = voiceDetected
        self.barHeight = barHeight
    }

    public var body: some View {
        let safeLevel = Self.clampedLevel(level)
        let effectiveLevel = (active && voiceDetected) ? safeLevel : (active ? min(safeLevel, Self.maxRestingLevel) : 0.0)
        let animateBars = Self.shouldAnimate(
            active: active,
            voiceDetected: voiceDetected,
            reduceMotion: reduceMotion
        )
        // Without GPU/transaction animation, a non-animating meter holds a steady resting
        // height (e.g. Reduce Motion) instead of jittering at the raw meter rate.
        let restingLevel = min(effectiveLevel, Self.maxRestingLevel)
        let renderedLevel = animateBars ? effectiveLevel : restingLevel

        HStack(spacing: Self.barSpacing) {
            ForEach(0..<Self.weights.count, id: \.self) { idx in
                let raw: Double = active
                    ? max(0.18, min(1.0, renderedLevel * Self.weights[idx] + (voiceDetected ? 0.16 : 0.08)))
                    : 0.20
                Capsule(style: .continuous)
                    .fill(color.opacity(active ? (voiceDetected ? 0.95 : 0.65) : 0.38))
                    .frame(width: Self.barWidth, height: barHeight)
                    .scaleEffect(x: 1.0, y: raw, anchor: .center)
            }
        }
        .frame(height: barHeight)
        .accessibilityHidden(true)
    }
}

/// Leaf view isolating `AudioMeterStore` observation so 20–60 Hz microphone level
/// updates never trigger re-renders in parent Face-to-Face / Spine screens.
public struct LiveAudioBarsView: View {
    public let meter: AudioMeterStore
    public let color: Color
    public let active: Bool
    public let barHeight: CGFloat

    public init(
        meter: AudioMeterStore,
        color: Color,
        active: Bool = true,
        barHeight: CGFloat = 16
    ) {
        self.meter = meter
        self.color = color
        self.active = active
        self.barHeight = barHeight
    }

    /// Source-compatible initializer for callers that still hold the session facade.
    public init(
        vm: ConversationViewModel,
        color: Color,
        active: Bool = true,
        barHeight: CGFloat = 16
    ) {
        self.init(
            meter: vm.audioMeter,
            color: color,
            active: active,
            barHeight: barHeight
        )
    }

    public var body: some View {
        AudioBarsView(
            level: meter.audioLevel,
            color: color,
            active: active,
            voiceDetected: meter.isVoiceDetected,
            barHeight: barHeight
        )
    }
}
