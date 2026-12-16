import SwiftUI

/// Central divider control spine separating the two partner panes in Face-to-Face mode.
public struct CenterControlSpineView: View {
    @Environment(\.colorScheme) private var colorScheme

    public let tone: ToneRegister
    public let autoPlayAudio: Bool
    public let engineSummary: String
    public let liveState: LiveStreamState
    public let isAutoLiveActive: Bool
    public let isMicMuted: Bool
    public let sideBySide: Bool
    public let gatheringMode: Bool
    public let hasTurns: Bool

    public let onCycleTone: () -> Void
    public let onToggleVoiceOutput: () -> Void
    public let onOpenLiveSettings: () -> Void
    public let onToggleAutoLive: () -> Void
    public let onToggleMute: () -> Void
    public let onSwapSides: () -> Void
    public let onToggleLayout: () -> Void
    public let onToggleGathering: () -> Void
    public let onOpenWalkie: () -> Void
    public let onOpenServerSettings: () -> Void
    public let onClearTurns: () -> Void

    public init(
        tone: ToneRegister,
        autoPlayAudio: Bool,
        engineSummary: String,
        liveState: LiveStreamState,
        isAutoLiveActive: Bool,
        isMicMuted: Bool,
        sideBySide: Bool,
        gatheringMode: Bool,
        hasTurns: Bool,
        onCycleTone: @escaping () -> Void,
        onToggleVoiceOutput: @escaping () -> Void,
        onOpenLiveSettings: @escaping () -> Void,
        onToggleAutoLive: @escaping () -> Void,
        onToggleMute: @escaping () -> Void,
        onSwapSides: @escaping () -> Void,
        onToggleLayout: @escaping () -> Void,
        onToggleGathering: @escaping () -> Void,
        onOpenWalkie: @escaping () -> Void,
        onOpenServerSettings: @escaping () -> Void,
        onClearTurns: @escaping () -> Void
    ) {
        self.tone = tone
        self.autoPlayAudio = autoPlayAudio
        self.engineSummary = engineSummary
        self.liveState = liveState
        self.isAutoLiveActive = isAutoLiveActive
        self.isMicMuted = isMicMuted
        self.sideBySide = sideBySide
        self.gatheringMode = gatheringMode
        self.hasTurns = hasTurns
        self.onCycleTone = onCycleTone
        self.onToggleVoiceOutput = onToggleVoiceOutput
        self.onOpenLiveSettings = onOpenLiveSettings
        self.onToggleAutoLive = onToggleAutoLive
        self.onToggleMute = onToggleMute
        self.onSwapSides = onSwapSides
        self.onToggleLayout = onToggleLayout
        self.onToggleGathering = onToggleGathering
        self.onOpenWalkie = onOpenWalkie
        self.onOpenServerSettings = onOpenServerSettings
        self.onClearTurns = onClearTurns
    }

    public var body: some View {
        HStack(spacing: 8) {
            // Left cluster: Tone + Voice Output + Engine Picker
            Button(action: onCycleTone) {
                Text(tone.label(for: .en))
                    .font(.caption.weight(.bold))
                    .foregroundStyle(KhuuTheme.toneColor(tone))
                    .padding(.horizontal, 9)
                    .padding(.vertical, 6)
                    .background(KhuuTheme.toneColor(tone).opacity(0.14), in: Capsule())
            }
            .buttonStyle(.plain)

            Button(action: onToggleVoiceOutput) {
                Image(systemName: autoPlayAudio ? "speaker.wave.2.fill" : "speaker.slash.fill")
                    .font(.subheadline)
                    .foregroundStyle(autoPlayAudio ? KhuuTheme.teal : .secondary)
                    .frame(width: 32, height: 32)
                    .background(KhuuTheme.elevatedSurface(colorScheme), in: Circle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(autoPlayAudio ? "Mute spoken translations" : "Unmute spoken translations")

            Spacer(minLength: 2)

            // Center hero: Auto Live toggle + Mute button when active
            HStack(spacing: 6) {
                Button(action: onToggleAutoLive) {
                    HStack(spacing: 6) {
                        Circle()
                            .fill(liveDotColor)
                            .frame(width: 8, height: 8)
                        Text(liveButtonLabel)
                            .font(.subheadline.weight(.bold))
                    }
                    .foregroundStyle(isAutoLiveActive ? .white : KhuuTheme.primaryText(colorScheme))
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                    .background(
                        isAutoLiveActive ? KhuuTheme.teal : KhuuTheme.elevatedSurface(colorScheme),
                        in: Capsule()
                    )
                }
                .buttonStyle(.plain)

                if isAutoLiveActive {
                    Button(action: onToggleMute) {
                        Image(systemName: isMicMuted ? "mic.slash.fill" : "mic.fill")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(isMicMuted ? .white : KhuuTheme.teal)
                            .frame(width: 34, height: 34)
                            .background(
                                isMicMuted ? KhuuTheme.dangerRed : KhuuTheme.teal.opacity(0.16),
                                in: Circle()
                            )
                    }
                    .buttonStyle(.plain)
                }
            }

            Spacer(minLength: 2)

            // Right cluster: Walkie + Overflow Menu
            Button(action: onOpenWalkie) {
                Image(systemName: "antenna.radiowaves.left.and.right")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(KhuuTheme.sapphire)
                    .frame(width: 32, height: 32)
                    .background(KhuuTheme.sapphire.opacity(0.14), in: Circle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Walkie-Talkie mode")

            Menu {
                Button(action: onOpenLiveSettings) {
                    Label("Engine: \(engineSummary)", systemImage: "cpu")
                }
                Button(action: onToggleGathering) {
                    Label(
                        gatheringMode ? "Exit Gathering Mode" : "Gathering Mode (Multi-Speaker)",
                        systemImage: "person.3.fill"
                    )
                }
                Button(action: onSwapSides) {
                    Label("Swap Sides", systemImage: "arrow.up.arrow.down")
                }
                Button(action: onToggleLayout) {
                    Label(
                        sideBySide ? "Across-the-Table (180°)" : "Side-by-Side Layout",
                        systemImage: sideBySide ? "rectangle.split.1x2" : "rectangle.split.2x1"
                    )
                }
                Divider()
                Button(action: onOpenServerSettings) {
                    Label("Server & Audio Route", systemImage: "server.rack")
                }
                if hasTurns {
                    Button(role: .destructive, action: onClearTurns) {
                        Label("Clear Conversation", systemImage: "trash")
                    }
                }
            } label: {
                Image(systemName: "ellipsis.circle.fill")
                    .font(.title3)
                    .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                    .frame(width: 32, height: 32)
            }
            .accessibilityLabel("More controls")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(KhuuTheme.canvasBackground(colorScheme))
        .overlay(alignment: .top) {
            Rectangle().fill(KhuuTheme.subtleBorder(colorScheme)).frame(height: 1)
        }
        .overlay(alignment: .bottom) {
            Rectangle().fill(KhuuTheme.subtleBorder(colorScheme)).frame(height: 1)
        }
    }

    private var liveButtonLabel: String {
        switch liveState {
        case .idle: return "Live"
        case .connecting: return "Connecting"
        case .reconnecting: return "Reconnecting"
        case .muted: return "Muted"
        case .speaking: return "Listening"
        case .translating: return "Translating"
        case .listening: return "Live On"
        }
    }

    private var liveDotColor: Color {
        switch liveState {
        case .idle: return KhuuTheme.teal
        case .connecting, .reconnecting: return KhuuTheme.amber
        case .muted: return .white.opacity(0.6)
        case .listening, .speaking, .translating: return .white
        }
    }
}
