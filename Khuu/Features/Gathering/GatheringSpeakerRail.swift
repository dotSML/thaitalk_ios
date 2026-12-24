import KhuuCore
import SwiftUI

/// Collapsible speaker rail for Gathering mode showing live diarized speaker pills + voice-cloning status.
public struct GatheringSpeakerRail: View {
    @Environment(\.colorScheme) private var colorScheme

    public let speakers: [GatheringSpeakerProfile]
    public let isAutoLiveActive: Bool
    public let copy: PaneCopy
    public let selectedSpeakerId: String?
    public let onSelectSpeaker: (GatheringSpeakerProfile) -> Void
    public let isVoiceOutputEnabled: Bool

    public init(
        speakers: [GatheringSpeakerProfile],
        isAutoLiveActive: Bool,
        copy: PaneCopy,
        selectedSpeakerId: String?,
        onSelectSpeaker: @escaping (GatheringSpeakerProfile) -> Void,
        isVoiceOutputEnabled: Bool = true
    ) {
        self.speakers = speakers
        self.isAutoLiveActive = isAutoLiveActive
        self.copy = copy
        self.selectedSpeakerId = selectedSpeakerId
        self.onSelectSpeaker = onSelectSpeaker
        self.isVoiceOutputEnabled = isVoiceOutputEnabled
    }

    public var body: some View {
        if !speakers.isEmpty || isAutoLiveActive {
            VStack(alignment: .leading, spacing: 8) {
                if speakers.isEmpty {
                    HStack(spacing: 8) {
                        PulsingDot(color: Tw.violet600, size: 8)
                        Text(copy.gathering.listeningForSpeakers)
                            .font(.caption.weight(.medium))
                            .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                            .fixedSize(horizontal: false, vertical: true)
                            .thaiTextIfNeeded(copy.gathering.listeningForSpeakers, lineSpacing: 2, relativeTo: .caption)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                } else {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            ForEach(speakers) { speaker in
                                speakerPill(speaker)
                            }
                        }
                    }
                }
            }
            .frame(maxWidth: 720, alignment: .leading)
            .frame(maxWidth: .infinity)
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(KhuuTheme.surfaceBackground(colorScheme).opacity(0.65))
            .overlay(alignment: .bottom) {
                Rectangle().fill(KhuuTheme.subtleBorder(colorScheme)).frame(height: 1)
            }
            .dynamicTypeSize(...DynamicTypeSize.accessibility2)
        }
    }

    private func voiceStatusPresentation(
        _ status: GatheringSpeakerVoiceStatus,
        baseColor: Color
    ) -> (label: String, statusColor: Color, dotColor: Color) {
        switch status {
        case .cloned:
            return (
                label: copy.gathering.voiceStatusCloned,
                statusColor: KhuuTheme.successText(colorScheme),
                dotColor: Tw.emerald500
            )
        case .cloning:
            return (
                label: copy.gathering.matchingVoice,
                statusColor: KhuuTheme.violetText(colorScheme),
                dotColor: Tw.violet600
            )
        case .preset:
            return (
                label: copy.gathering.distinctVoice,
                statusColor: baseColor,
                dotColor: baseColor
            )
        case .failed:
            return (
                label: copy.gathering.voiceFailed,
                statusColor: KhuuTheme.dangerText(colorScheme),
                dotColor: KhuuTheme.dangerText(colorScheme)
            )
        }
    }

    private func speakerPill(_ speaker: GatheringSpeakerProfile) -> some View {
        let baseColor = KhuuTheme.speakerColor(index: speaker.colorIndex)
        let inkColor = KhuuTheme.speakerInk(index: speaker.colorIndex, colorScheme)
        let isSelected = selectedSpeakerId == speaker.speakerId
        let presentation = voiceStatusPresentation(speaker.voiceStatus, baseColor: baseColor)
        let statusText = presentation.label
        let statusColor = presentation.statusColor
        let dotColor = presentation.dotColor

        return Button {
            onSelectSpeaker(speaker)
        } label: {
            HStack(spacing: 6) {
                if isVoiceOutputEnabled && speaker.voiceStatus == .cloning {
                    PulsingDot(color: Tw.violet600, size: 7)
                } else {
                    Circle()
                        .fill(isVoiceOutputEnabled ? dotColor : baseColor)
                        .frame(width: 8, height: 8)
                        .accessibilityHidden(true)
                }

                Text(speaker.displayName)
                    .font(.caption.weight(.bold))
                    .foregroundStyle(inkColor)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
                    .frame(maxWidth: 120, alignment: .leading)

                if isVoiceOutputEnabled {
                    Text(statusText)
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(statusColor)
                        .lineLimit(1)
                        .minimumScaleFactor(0.8)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(statusColor.opacity(0.12), in: Capsule())
                }
            }
            .padding(.horizontal, 10)
            .frame(minHeight: 44)
            .background(KhuuTheme.speakerTint(index: speaker.colorIndex, colorScheme), in: Capsule())
            .overlay(
                Capsule()
                    .stroke(isSelected ? baseColor : baseColor.opacity(0.32), lineWidth: isSelected ? 2 : 1)
            )
        }
        .buttonStyle(.plain)
        .accessibilityLabel(copy.gathering.editSpeakerAria(speaker.displayName))
        .if(isVoiceOutputEnabled) { view in
            view.accessibilityValue(statusText)
        }
        .accessibilityHint(copy.gathering.renameSpeaker)
        .accessibilityAddTraits(isSelected ? .isSelected : [])
    }
}
