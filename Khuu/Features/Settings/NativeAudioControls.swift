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
    public let title: String
    public let modeLabel: String
    public let isVoiceIsolation: Bool
    public let isPreparing: Bool
    public let subtitleOverride: String?
    public let action: () -> Void

    public init(
        title: String = "iOS Mic Mode",
        modeLabel: String,
        isVoiceIsolation: Bool,
        isPreparing: Bool = false,
        subtitleOverride: String? = nil,
        action: @escaping () -> Void
    ) {
        self.title = title
        self.modeLabel = modeLabel
        self.isVoiceIsolation = isVoiceIsolation
        self.isPreparing = isPreparing
        self.subtitleOverride = subtitleOverride
        self.action = action
    }

    private var subtitleText: String {
        if let subtitleOverride { return subtitleOverride }
        if isVoiceIsolation {
            return "Voice Isolation on — may mute the person across the table · Tap to change"
        }
        return "Current: \(modeLabel) · Wide Spectrum or Standard recommended for tabletop"
    }

    private var iconTint: Color {
        isVoiceIsolation ? KhuuTheme.warningText(colorScheme) : KhuuTheme.deepTeal
    }

    private var subtitleTint: Color {
        isVoiceIsolation ? KhuuTheme.warningText(colorScheme) : KhuuTheme.secondaryText(colorScheme)
    }

    public var body: some View {
        Button(action: action) {
            HStack(spacing: 8) {
                Image(systemName: isVoiceIsolation ? "waveform.badge.mic" : "mic.circle")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(iconTint)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                    Text(subtitleText)
                        .font(.caption2)
                        .foregroundStyle(subtitleTint)
                }
                Spacer()
                if isPreparing {
                    ProgressView()
                        .controlSize(.small)
                } else {
                    Image(systemName: "chevron.up.chevron.down")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.secondary)
                        .accessibilityHidden(true)
                }
            }
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(isPreparing)
        .opacity(isPreparing ? 0.6 : 1.0)
        .accessibilityLabel("\(title): \(modeLabel)")
    }
}
