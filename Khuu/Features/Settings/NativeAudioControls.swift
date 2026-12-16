import AVKit
import SwiftUI

/// Native iOS AirPlay / Bluetooth audio output route picker (`AVRoutePickerView`).
public struct SystemAudioRoutePickerButton: UIViewRepresentable {
    public var tintColor: UIColor
    public var activeTintColor: UIColor

    public init(
        tintColor: UIColor = .label,
        activeTintColor: UIColor = UIColor(red: 0.05, green: 0.58, blue: 0.53, alpha: 1.0)
    ) {
        self.tintColor = tintColor
        self.activeTintColor = activeTintColor
    }

    public func makeUIView(context: Context) -> AVRoutePickerView {
        let picker = AVRoutePickerView()
        picker.prioritizesVideoDevices = false
        picker.tintColor = tintColor
        picker.activeTintColor = activeTintColor
        return picker
    }

    public func updateUIView(_ uiView: AVRoutePickerView, context: Context) {
        uiView.tintColor = tintColor
        uiView.activeTintColor = activeTintColor
    }
}

/// Native iOS system Microphone Mode selector (Voice Isolation / Standard / Wide Spectrum).
public struct MicModePickerButton: View {
    @Environment(\.colorScheme) private var colorScheme
    public let modeLabel: String
    public let isVoiceIsolation: Bool
    public let isPreparing: Bool
    public let action: () -> Void

    public init(
        modeLabel: String,
        isVoiceIsolation: Bool,
        isPreparing: Bool = false,
        action: @escaping () -> Void
    ) {
        self.modeLabel = modeLabel
        self.isVoiceIsolation = isVoiceIsolation
        self.isPreparing = isPreparing
        self.action = action
    }

    public var body: some View {
        Button(action: action) {
            HStack(spacing: 8) {
                Image(systemName: isVoiceIsolation ? "waveform.badge.mic" : "mic.circle")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(isVoiceIsolation ? KhuuTheme.emerald : KhuuTheme.deepTeal)
                VStack(alignment: .leading, spacing: 1) {
                    Text("iOS Mic Mode")
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                    Text("Current: \(modeLabel) (tap to open Voice Isolation)")
                        .font(.caption2)
                        .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                }
                Spacer()
                if isPreparing {
                    ProgressView()
                        .controlSize(.small)
                } else {
                    Image(systemName: "chevron.up.chevron.down")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.secondary)
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(isPreparing)
    }
}
