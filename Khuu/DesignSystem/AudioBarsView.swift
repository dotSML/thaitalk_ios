import SwiftUI

/// Compact animated 5-bar voice level indicator for mic & Auto Live status.
public struct AudioBarsView: View {
    public let level: Double
    public let color: Color
    public let active: Bool

    private let weights: [Double] = [0.45, 0.85, 1.0, 0.78, 0.5]

    public init(level: Double, color: Color, active: Bool = true) {
        self.level = level
        self.color = color
        self.active = active
    }

    public var body: some View {
        HStack(spacing: 3) {
            ForEach(0..<weights.count, id: \.self) { idx in
                let clamped = active ? max(0.18, min(1.0, level * weights[idx] + 0.16)) : 0.18
                Capsule(style: .continuous)
                    .fill(color.opacity(active ? 0.92 : 0.35))
                    .frame(width: 3.5, height: 18 * clamped)
                    .animation(.easeOut(duration: 0.08), value: clamped)
            }
        }
        .frame(height: 20)
    }
}
