import SwiftUI

/// Compact inline health/warning banner matching Khuu's live pipeline health alerts.
public struct HealthBannerView: View {
    public let event: LiveHealthEvent
    public let onDismiss: () -> Void

    public init(event: LiveHealthEvent, onDismiss: @escaping () -> Void) {
        self.event = event
        self.onDismiss = onDismiss
    }

    public var body: some View {
        let isError = event.severity == "error"
        let tint = isError ? KhuuTheme.dangerRed : KhuuTheme.amber

        HStack(spacing: 8) {
            Image(systemName: isError ? "exclamationmark.triangle.fill" : "waveform.badge.exclamationmark")
                .font(.caption.weight(.semibold))
                .foregroundStyle(tint)

            Text(displayMessage)
                .font(.caption.weight(.medium))
                .foregroundStyle(.primary)
                .lineLimit(2)

            Spacer(minLength: 4)

            Button(action: onDismiss) {
                Image(systemName: "xmark")
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(.secondary)
                    .padding(4)
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 7)
        .background(tint.opacity(0.14), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .stroke(tint.opacity(0.35), lineWidth: 1)
        )
    }

    private var displayMessage: String {
        if let msg = event.message, !msg.isEmpty { return msg }
        switch event.code {
        case .echoLeak: return "Speaker echo detected — switched to half-duplex shield."
        case .narrowbandBt: return "Bluetooth headset in narrowband HFP mode (8 kHz)."
        case .micClipping: return "Microphone clipping — move phone slightly further away."
        case .micLow: return "Very quiet microphone signal detected."
        case .speakingFast: return "Fast speech detected — pausing briefly helps accuracy."
        case .asrStall: return "Speech recognition paused momentarily — reconnecting."
        case .rtfShedding: return "Server shedding load to keep latency low."
        case .queueBusy: return "Translation queue busy — catching up."
        case .modelFallback: return "Switched to fallback translation model."
        case .ttsFallback: return "Switched to fallback speech voice."
        case .aecOff: return "Hardware echo cancellation inactive."
        case .entityMismatch: return "Double-check numbers or proper names in this turn."
        }
    }
}
