import SwiftUI

/// Refined 3-zone center toolbar spine matching Khuu web's CenterControlSpine layout.
public struct CenterControlSpineView: View {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.horizontalSizeClass) private var hSizeClass

    public let tone: ToneRegister
    public let autoPlayAudio: Bool
    public let engineSummary: String
    public let liveState: LiveStreamState
    public let isAutoLiveActive: Bool
    public let isMicMuted: Bool
    public let audioLevel: Double
    public let sideBySide: Bool
    public let gatheringMode: Bool
    public let walkieRoomPaired: Bool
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
        audioLevel: Double,
        sideBySide: Bool,
        gatheringMode: Bool,
        walkieRoomPaired: Bool,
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
        self.audioLevel = audioLevel
        self.sideBySide = sideBySide
        self.gatheringMode = gatheringMode
        self.walkieRoomPaired = walkieRoomPaired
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
        ZStack {
            HStack(spacing: 0) {
                // Left Utility Cluster: Tone + Speaker + Engine Settings
                HStack(spacing: 6) {
                    Button {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        onCycleTone()
                    } label: {
                        Image(systemName: KhuuTheme.toneIconName(tone))
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(KhuuTheme.toneColor(tone))
                            .frame(width: 36, height: 38)
                            .background(
                                KhuuTheme.toneColor(tone).opacity(colorScheme == .dark ? 0.22 : 0.11),
                                in: RoundedRectangle(cornerRadius: 11, style: .continuous)
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: 11, style: .continuous)
                                    .stroke(KhuuTheme.toneColor(tone).opacity(0.30), lineWidth: 1)
                            )
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Tone: \(tone.label(for: .en))")

                    Button {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        onToggleVoiceOutput()
                    } label: {
                        Image(systemName: autoPlayAudio ? "speaker.wave.2.fill" : "speaker.slash.fill")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(autoPlayAudio ? KhuuTheme.primaryText(colorScheme) : KhuuTheme.amber)
                            .frame(width: 36, height: 38)
                            .background(
                                autoPlayAudio ? KhuuTheme.elevatedSurface(colorScheme) : KhuuTheme.amber.opacity(0.16),
                                in: RoundedRectangle(cornerRadius: 11, style: .continuous)
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: 11, style: .continuous)
                                    .stroke(autoPlayAudio ? KhuuTheme.subtleBorder(colorScheme) : KhuuTheme.amber.opacity(0.4), lineWidth: 1)
                            )
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(autoPlayAudio ? "Mute spoken translations" : "Enable spoken translations")

                    Button(action: onOpenLiveSettings) {
                        Image(systemName: "slider.horizontal.3")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                            .frame(width: 36, height: 38)
                            .background(KhuuTheme.elevatedSurface(colorScheme), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 11, style: .continuous)
                                    .stroke(KhuuTheme.subtleBorder(colorScheme), lineWidth: 1)
                            )
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Live settings: \(engineSummary)")
                }

                Spacer(minLength: 4)

                // Right Utility Cluster: Walkie + Gathering + Overflow Menu
                HStack(spacing: 6) {
                    Button(action: onOpenWalkie) {
                        ZStack(alignment: .topTrailing) {
                            Image(systemName: "iphone.radiowaves.left.and.right")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(walkieRoomPaired ? KhuuTheme.deepTeal : KhuuTheme.primaryText(colorScheme))
                                .frame(width: 36, height: 38)
                                .background(
                                    walkieRoomPaired ? KhuuTheme.teal.opacity(0.14) : KhuuTheme.elevatedSurface(colorScheme),
                                    in: RoundedRectangle(cornerRadius: 11, style: .continuous)
                                )
                                .overlay(
                                    RoundedRectangle(cornerRadius: 11, style: .continuous)
                                        .stroke(walkieRoomPaired ? KhuuTheme.teal.opacity(0.4) : KhuuTheme.subtleBorder(colorScheme), lineWidth: 1)
                                )
                            if walkieRoomPaired {
                                Circle()
                                    .fill(KhuuTheme.emerald)
                                    .frame(width: 7, height: 7)
                                    .offset(x: -5, y: 5)
                            }
                        }
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("2-Phone Walkie-Talkie")

                    Button(action: onToggleGathering) {
                        Image(systemName: "person.3.fill")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(gatheringMode ? .white : KhuuTheme.proViolet)
                            .frame(width: 36, height: 38)
                            .background(
                                gatheringMode ? KhuuTheme.proViolet : KhuuTheme.proViolet.opacity(colorScheme == .dark ? 0.22 : 0.11),
                                in: RoundedRectangle(cornerRadius: 11, style: .continuous)
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: 11, style: .continuous)
                                    .stroke(KhuuTheme.proViolet.opacity(0.35), lineWidth: 1)
                            )
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Gathering Multi-Speaker Mode")

                    Menu {
                        Section(engineSummary) {
                            Button(action: onOpenLiveSettings) {
                                Label("Live Engine & Presets", systemImage: "cpu")
                            }
                            Button(action: onOpenServerSettings) {
                                Label("Server & Audio Route", systemImage: "server.rack")
                            }
                        }
                        Section("Layout") {
                            Button(action: onSwapSides) {
                                Label("Swap Sides", systemImage: "arrow.up.arrow.down")
                            }
                            if hSizeClass == .regular {
                                Button(action: onToggleLayout) {
                                    Label(
                                        sideBySide ? "Across-the-Table (180°)" : "Side-by-Side Layout",
                                        systemImage: sideBySide ? "rectangle.split.1x2" : "rectangle.split.2x1"
                                    )
                                }
                            }
                        }
                        if hasTurns {
                            Divider()
                            Button(role: .destructive, action: onClearTurns) {
                                Label("Clear Conversation", systemImage: "trash")
                            }
                        }
                    } label: {
                        Image(systemName: "ellipsis")
                            .font(.subheadline.weight(.bold))
                            .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                            .frame(width: 34, height: 38)
                            .background(KhuuTheme.elevatedSurface(colorScheme), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 11, style: .continuous)
                                    .stroke(KhuuTheme.subtleBorder(colorScheme), lineWidth: 1)
                            )
                    }
                    .accessibilityLabel("More controls")
                }
            }

            // Dead-Center Hero: Auto Live Button + Inline Mute Toggle
            HStack(spacing: 6) {
                Button {
                    UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                    onToggleAutoLive()
                } label: {
                    HStack(spacing: 7) {
                        if isAutoLiveActive {
                            if liveState == .connecting || liveState == .reconnecting {
                                ProgressView().controlSize(.mini).tint(.white)
                                Text("Live...")
                                    .font(.subheadline.weight(.bold))
                            } else {
                                AudioBarsView(level: audioLevel, color: .white, active: !isMicMuted, barHeight: 14)
                                Text("Stop")
                                    .font(.subheadline.weight(.bold))
                            }
                        } else {
                            Image(systemName: "dot.radiowaves.left.and.right")
                                .font(.subheadline.weight(.bold))
                            Text("Live")
                                .font(.subheadline.weight(.bold))
                        }
                    }
                    .foregroundStyle(isAutoLiveActive ? .white : (colorScheme == .dark ? KhuuTheme.inkSlate : .white))
                    .padding(.horizontal, 16)
                    .frame(height: 40)
                    .background(
                        isAutoLiveActive ? KhuuTheme.coupleRose : (colorScheme == .dark ? Color.white : KhuuTheme.inkSlate),
                        in: RoundedRectangle(cornerRadius: 13, style: .continuous)
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 13, style: .continuous)
                            .stroke(isAutoLiveActive ? KhuuTheme.coupleRose.opacity(0.35) : Color.clear, lineWidth: 3)
                    )
                }
                .buttonStyle(.plain)

                if isAutoLiveActive && liveState != .connecting && liveState != .reconnecting {
                    Button {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        onToggleMute()
                    } label: {
                        Image(systemName: isMicMuted ? "mic.slash.fill" : "mic.fill")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(isMicMuted ? KhuuTheme.amber : KhuuTheme.primaryText(colorScheme))
                            .frame(width: 36, height: 38)
                            .background(
                                isMicMuted ? KhuuTheme.amber.opacity(0.16) : KhuuTheme.elevatedSurface(colorScheme),
                                in: RoundedRectangle(cornerRadius: 11, style: .continuous)
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: 11, style: .continuous)
                                    .stroke(isMicMuted ? KhuuTheme.amber.opacity(0.4) : KhuuTheme.subtleBorder(colorScheme), lineWidth: 1)
                            )
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(isMicMuted ? "Unmute mic" : "Mute mic")
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(KhuuTheme.surfaceBackground(colorScheme))
        .overlay(alignment: .top) {
            Rectangle().fill(KhuuTheme.subtleBorder(colorScheme)).frame(height: 1)
        }
        .overlay(alignment: .bottom) {
            Rectangle().fill(KhuuTheme.subtleBorder(colorScheme)).frame(height: 1)
        }
    }
}
