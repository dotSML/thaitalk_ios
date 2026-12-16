import SwiftUI

/// Smooth animated 4-bar voice level indicator matching the PWA's AudioBars (2pt wide, 2pt gap, 16pt tall).
public struct AudioBarsView: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    public let level: Double
    public let color: Color
    public let active: Bool
    public let voiceDetected: Bool
    public let barHeight: CGFloat

    private let weights: [Double] = [0.55, 1.0, 0.75, 0.90]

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
        HStack(spacing: 2) {
            ForEach(0..<weights.count, id: \.self) { idx in
                let effectiveLevel = (active && voiceDetected) ? level : (active ? min(level, 0.14) : 0)
                let raw: Double = active
                    ? max(0.18, min(1.0, effectiveLevel * weights[idx] + (voiceDetected ? 0.16 : 0.08)))
                    : 0.20
                Capsule(style: .continuous)
                    .fill(color.opacity(active ? (voiceDetected ? 0.95 : 0.65) : 0.38))
                    .frame(width: 2, height: barHeight * raw)
                    .animation(reduceMotion ? nil : .spring(response: 0.14, dampingFraction: 0.75), value: raw)
            }
        }
        .frame(height: barHeight)
    }
}
