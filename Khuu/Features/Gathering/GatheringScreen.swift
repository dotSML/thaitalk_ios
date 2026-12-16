import SwiftUI

/// Multi-speaker Gathering Mode UI with 6-color speaker pills, voice-clone indicators, and live feed.
public struct GatheringScreen: View {
    @Environment(\.colorScheme) private var colorScheme
    @Bindable public var vm: ConversationViewModel

    public let onExitGathering: () -> Void
    public let onOpenLiveSettings: () -> Void
    public let onOpenServerSettings: () -> Void

    @State private var editingSpeaker: GatheringSpeakerProfile? = nil
    @State private var draftSpeakerName: String = ""
    @State private var draftSpeakerGender: SpeakerGender = .neutral

    public init(
        vm: ConversationViewModel,
        onExitGathering: @escaping () -> Void,
        onOpenLiveSettings: @escaping () -> Void,
        onOpenServerSettings: @escaping () -> Void
    ) {
        self.vm = vm
        self.onExitGathering = onExitGathering
        self.onOpenLiveSettings = onOpenLiveSettings
        self.onOpenServerSettings = onOpenServerSettings
    }

    public var body: some View {
        VStack(spacing: 0) {
            topHeader
            speakerRail
            feedArea
            bottomLiveBar
        }
        .background(KhuuTheme.canvasBackground(colorScheme))
        .sheet(item: $editingSpeaker) { speaker in
            NavigationStack {
                Form {
                    Section("Speaker Identity") {
                        TextField("Custom Name", text: $draftSpeakerName)
                        Picker("Gender / Thai Particle", selection: $draftSpeakerGender) {
                            ForEach(SpeakerGender.allCases) { g in
                                Text(g.shortLabel(for: .en)).tag(g)
                            }
                        }
                    }
                    Section("Voice Profile") {
                        LabeledContent("Status", value: speaker.voiceStatus.rawValue.capitalized)
                        LabeledContent("Gemini Voice", value: speaker.geminiVoiceName)
                        LabeledContent("Soniox Voice", value: speaker.sonioxVoiceName)
                    }
                }
                .navigationTitle("Edit \(speaker.displayName)")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Cancel") { editingSpeaker = nil }
                    }
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Save") {
                            vm.updateGatheringSpeaker(
                                speakerId: speaker.speakerId,
                                customName: draftSpeakerName,
                                gender: draftSpeakerGender
                            )
                            editingSpeaker = nil
                        }
                    }
                }
            }
            .presentationDetents([.medium])
        }
    }

    private var topHeader: some View {
        HStack(spacing: 10) {
            Button(action: onExitGathering) {
                Label("Face-to-Face", systemImage: "chevron.left")
                    .font(.subheadline.weight(.semibold))
            }
            .buttonStyle(.plain)
            .foregroundStyle(KhuuTheme.teal)

            Spacer()

            VStack(spacing: 1) {
                Text("Gathering Mode")
                    .font(.headline)
                Text(vm.settings.engineSummary())
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }

            Spacer()

            Button(action: onOpenLiveSettings) {
                Image(systemName: "slider.horizontal.3")
                    .font(.body)
            }
            .buttonStyle(.plain)
            .foregroundStyle(KhuuTheme.secondaryText(colorScheme))

            Button(action: onOpenServerSettings) {
                Image(systemName: "server.rack")
                    .font(.body)
            }
            .buttonStyle(.plain)
            .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(KhuuTheme.surfaceBackground(colorScheme))
        .overlay(alignment: .bottom) {
            Rectangle().fill(KhuuTheme.subtleBorder(colorScheme)).frame(height: 1)
        }
    }

    private var speakerRail: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("Detected Speakers (\(vm.gatheringSpeakers.count))")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                Spacer()
                Toggle("Auto-Clone Voices", isOn: $vm.settings.gatheringAutoClone)
                    .labelsHidden()
                    .scaleEffect(0.8)
                    .onChange(of: vm.settings.gatheringAutoClone) { _, _ in
                        vm.persistSettings()
                    }
                Text("Voice Clone")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }

            if vm.gatheringSpeakers.isEmpty {
                Text("Start Auto Live — speakers are automatically diarized and color-coded as they talk.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            } else {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(vm.gatheringSpeakers) { speaker in
                            let color = KhuuTheme.speakerColor(index: speaker.colorIndex)
                            Button {
                                draftSpeakerName = speaker.customName ?? ""
                                draftSpeakerGender = speaker.gender
                                editingSpeaker = speaker
                            } label: {
                                HStack(spacing: 6) {
                                    Circle()
                                        .fill(voiceDotColor(for: speaker.voiceStatus, fallback: color))
                                        .frame(width: 8, height: 8)
                                    Text(speaker.displayName)
                                        .font(.caption.weight(.semibold))
                                    Text(speaker.gender.symbol)
                                        .font(.caption2)
                                        .opacity(0.8)
                                }
                                .foregroundStyle(color)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 6)
                                .background(color.opacity(0.14), in: Capsule())
                                .overlay(Capsule().stroke(color.opacity(0.35), lineWidth: 1))
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(KhuuTheme.surfaceBackground(colorScheme))
        .overlay(alignment: .bottom) {
            Rectangle().fill(KhuuTheme.subtleBorder(colorScheme)).frame(height: 1)
        }
    }

    private var feedArea: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 10) {
                    if let banner = vm.activeHealthBanner {
                        HealthBannerView(event: banner, onDismiss: { vm.dismissHealthBanner() })
                    }

                    ForEach(vm.turns) { turn in
                        gatheringTurnCard(turn)
                            .id(turn.id)
                    }

                    ForEach(vm.activeTurns) { live in
                        liveActiveCard(live)
                            .id("live-\(live.turnId)")
                    }
                }
                .padding(14)
            }
            .onChange(of: vm.turns.count) { _, _ in
                if let lastId = vm.turns.last?.id {
                    withAnimation { proxy.scrollTo(lastId, anchor: .bottom) }
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func gatheringTurnCard(_ turn: ConversationTurn) -> some View {
        let color = KhuuTheme.speakerColor(index: turn.speakerColorIndex ?? (turn.sourceLang == .th ? 1 : 0))
        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Circle().fill(color).frame(width: 8, height: 8)
                Text(turn.speakerLabel ?? (turn.sourceLang == .th ? vm.settings.thSpeakerName : vm.settings.enSpeakerName))
                    .font(.caption.weight(.bold))
                    .foregroundStyle(color)
                Text("\(turn.sourceLang.shortLabel) → \(turn.targetLang.shortLabel)")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                Spacer()
                Button {
                    Task { await vm.replayTurn(turn, slow: false) }
                } label: {
                    Image(systemName: vm.replayingTurnId == turn.id ? "speaker.wave.3.fill" : "speaker.wave.2")
                        .font(.caption)
                        .foregroundStyle(color)
                }
                .buttonStyle(.plain)
            }

            Text(turn.translatedText)
                .font(.headline)
                .foregroundStyle(KhuuTheme.primaryText(colorScheme))

            if vm.settings.showPhonetics && !turn.phonetic.isEmpty {
                Text(turn.phonetic)
                    .font(.caption)
                    .foregroundStyle(color)
            }

            UncertainTextView(
                text: turn.originalText,
                spans: turn.uncertainSpans,
                font: .footnote,
                primaryColor: KhuuTheme.secondaryText(colorScheme),
                secondaryColor: KhuuTheme.secondaryText(colorScheme)
            )
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(KhuuTheme.surfaceBackground(colorScheme), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(color.opacity(0.25), lineWidth: 1)
        )
    }

    private func liveActiveCard(_ live: LiveTurnSnapshot) -> some View {
        let color = KhuuTheme.speakerColor(index: live.speakerColorIndex ?? 0)
        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                ProgressView().controlSize(.mini)
                Text(live.speakerLabel ?? "Listening...")
                    .font(.caption.weight(.bold))
                    .foregroundStyle(color)
            }
            if !live.output.isEmpty {
                Text(live.output)
                    .font(.headline)
            }
            UncertainTextView(
                text: live.input,
                provisionalText: live.provisionalInput,
                spans: live.uncertainSpans,
                font: .footnote,
                primaryColor: KhuuTheme.secondaryText(colorScheme),
                secondaryColor: KhuuTheme.secondaryText(colorScheme)
            )
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(color.opacity(0.08), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    }

    private var bottomLiveBar: some View {
        HStack(spacing: 12) {
            Button {
                vm.toggleVoiceOutput()
            } label: {
                Image(systemName: vm.settings.autoPlayAudio ? "speaker.wave.2.fill" : "speaker.slash.fill")
                    .font(.title3)
                    .foregroundStyle(vm.settings.autoPlayAudio ? KhuuTheme.teal : .secondary)
                    .frame(width: 44, height: 44)
                    .background(KhuuTheme.elevatedSurface(colorScheme), in: Circle())
            }
            .buttonStyle(.plain)

            Button {
                vm.toggleAutoLive()
            } label: {
                HStack(spacing: 8) {
                    if vm.isAutoLiveActive {
                        AudioBarsView(level: vm.audioLevel, color: .white, active: !vm.isMicMuted)
                    } else {
                        Image(systemName: "waveform")
                    }
                    Text(vm.isAutoLiveActive ? "Stop Gathering Live" : "Start Gathering Live")
                        .font(.headline)
                }
                .foregroundStyle(.white)
                .frame(maxWidth: .infinity)
                .frame(height: 48)
                .background(vm.isAutoLiveActive ? KhuuTheme.dangerRed : KhuuTheme.teal, in: Capsule())
            }
            .buttonStyle(.plain)

            if vm.isAutoLiveActive {
                Button {
                    vm.toggleMute()
                } label: {
                    Image(systemName: vm.isMicMuted ? "mic.slash.fill" : "mic.fill")
                        .font(.title3)
                        .foregroundStyle(vm.isMicMuted ? .white : KhuuTheme.teal)
                        .frame(width: 44, height: 44)
                        .background(vm.isMicMuted ? KhuuTheme.dangerRed : KhuuTheme.teal.opacity(0.16), in: Circle())
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(KhuuTheme.surfaceBackground(colorScheme))
        .overlay(alignment: .top) {
            Rectangle().fill(KhuuTheme.subtleBorder(colorScheme)).frame(height: 1)
        }
    }

    private func voiceDotColor(for status: GatheringSpeakerVoiceStatus, fallback: Color) -> Color {
        switch status {
        case .cloned: return KhuuTheme.emerald
        case .cloning: return KhuuTheme.amber
        case .failed: return KhuuTheme.dangerRed
        case .preset: return fallback
        }
    }
}
