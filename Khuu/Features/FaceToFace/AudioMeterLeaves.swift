import KhuuCore
import SwiftUI

/// Leaf audio bar view reading only `AudioMeterStore` so 20–60 Hz level updates
/// never invalidate parent pane / spine / gathering bodies.
public struct AudioMeterBarsLeaf: View {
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

/// Leaf reader that isolates `AudioMeterStore.isVoiceDetected` observation.
/// Parent bodies only pass the store reference (and an optional static fallback for
/// callers that still drive the legacy bool API); the high-frequency read happens here.
public struct VoiceDetectedReader<Content: View>: View {
    public let meter: AudioMeterStore?
    public let fallback: Bool
    private let content: (Bool) -> Content

    public init(
        meter: AudioMeterStore?,
        fallback: Bool = false,
        @ViewBuilder content: @escaping (Bool) -> Content
    ) {
        self.meter = meter
        self.fallback = fallback
        self.content = content
    }

    public var body: some View {
        content(meter?.isVoiceDetected ?? fallback)
    }
}
