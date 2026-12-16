import SwiftUI

/// Smooth animated 5-bar voice level indicator for mic & Auto Live status.
public struct AudioBarsView: View {
    public let level: Double
    public let color: Color
    public let active: Bool
    public let barHeight: CGFloat

    private let weights: [Double] = [0.42, 0.84, 1.0, 0.76, 0.48]

    public init(level: Double, color: Color, active: Bool = true, barHeight: CGFloat = 18) {
        self.level = level
        self.color = color
        self.active = active
        self.barHeight = barHeight
    }

    public var body: some View {
        HStack(spacing: 3) {
            ForEach(0..<weights.count, id: \.self) { idx in
                let raw = active ? max(0.22, min(1.0, level * weights[idx] + 0.18)) : 0.22
                Capsule(style: .continuous)
                    .fill(color.opacity(active ? 0.95 : 0.38))
                    .frame(width: 3, height: barHeight * raw)
                    .animation(.spring(response: 0.14, dampingFraction: 0.75), value: raw)
            }
        }
        .frame(height: barHeight)
    }
}
