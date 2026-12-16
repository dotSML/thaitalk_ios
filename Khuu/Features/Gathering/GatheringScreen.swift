import SwiftUI

/// Multi-speaker Gathering Mode UI with 6-color speaker pills, voice-clone badges, and polished live feed.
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
        ZStack(alignment: .top) {
            VStack(spacing: 0) {
                topHeader
                speakerRail
                feedArea
                bottomLiveBar
            }
            .background(KhuuTheme.canvasBackground(colorScheme))

            if let error = vm.errorMessage {
                HStack(spacing: 10) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.subheadline)
                        .foregroundStyle(KhuuTheme.dangerRed)
                    Text(error)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                        .lineLimit(2)
                    Spacer(minLength: 4)
                    Button {
                        vm.dismissError()
                    } label: {
                        Image(systemName: "xmark")
                            .font(.caption2.weight(.bold))
                            .foregroundStyle(.secondary)
                            .padding(6)
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .stroke(KhuuTheme.dangerRed.opacity(0.35), lineWidth: 1)
                )
                .shadow(color: .black.opacity(0.12), radius: 10, x: 0, y: 4)
                .padding(.horizontal, 14)
                .padding(.top, 8)
                .transition(.move(edge: .top).combined(with: .opacity))
            }
        }
        .animation(.spring(response: 0.28, dampingFraction: 0.85), value: vm.errorMessage)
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
                HStack(spacing: 5) {
                    Image(systemName: "chevron.left")
                        .font(.subheadline.weight(.bold))
                    Text("Back")
                        .font(.subheadline.weight(.semibold))
                }
                .foregroundStyle(KhuuTheme.deepTeal)
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .background(KhuuTheme.teal.opacity(0.12), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            }
            .buttonStyle(.plain)

            Spacer()

            VStack(spacing: 2) {
                HStack(spacing: 5) {
                    Image(systemName: "person.3.fill")
                        .font(.caption.weight(.bold))
                        .foregroundStyle(KhuuTheme.proViolet)
                    Text("Gathering")
                        .font(.headline.weight(.bold))
                }
                Text(vm.settings.engineSummary())
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
            }

            Spacer()

            HStack(spacing: 6) {
                Button(action: onOpenLiveSettings) {
                    Image(systemName: "slider.horizontal.3")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                        .frame(width: 34, height: 34)
                        .background(KhuuTheme.elevatedSurface(colorScheme), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                }
                .buttonStyle(.plain)

                Button(action: onOpenServerSettings) {
                    Image(systemName: "server.rack")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                        .frame(width: 34, height: 34)
                        .background(KhuuTheme.elevatedSurface(colorScheme), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                }
                .buttonStyle(.plain)
            }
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
                HStack(spacing: 6) {
                    Text("Speakers")
                        .font(.caption.weight(.bold))
                        .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                    Text("\(vm.gatheringSpeakers.count)")
                        .font(.caption2.monospacedDigit().weight(.bold))
                        .foregroundStyle(KhuuTheme.proViolet)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(KhuuTheme.proViolet.opacity(0.14), in: Capsule())
                }
                Spacer()
                Button {
                    vm.settings.gatheringAutoClone.toggle()
                    vm.persistSettings()
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: vm.settings.gatheringAutoClone ? "waveform.badge.mic" : "waveform")
                            .font(.caption2.weight(.bold))
                        Text(vm.settings.gatheringAutoClone ? "Auto-Clone On" : "Auto-Clone Off")
                            .font(.caption2.weight(.semibold))
                    }
                    .foregroundStyle(vm.settings.gatheringAutoClone ? KhuuTheme.emerald : KhuuTheme.secondaryText(colorScheme))
                    .padding(.horizontal, 9)
                    .padding(.vertical, 5)
                    .background(
                        vm.settings.gatheringAutoClone ? KhuuTheme.emerald.opacity(0.14) : KhuuTheme.elevatedSurface(colorScheme),
                        in: Capsule()
                    )
                }
                .buttonStyle(.plain)
            }

            if vm.gatheringSpeakers.isEmpty {
                Text("Start Live below — each speaker is diarized, color-coded, and translated automatically.")
                    .font(.caption)
                    .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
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
                                        .font(.caption.weight(.bold))
                                    Text(speaker.gender.symbol)
                                        .font(.caption2)
                                        .opacity(0.8)
                                    if speaker.voiceStatus == .cloned {
                                        Image(systemName: "checkmark.seal.fill")
                                            .font(.caption2)
                                            .foregroundStyle(KhuuTheme.emerald)
                                    }
                                }
                                .foregroundStyle(color)
                                .padding(.horizontal, 11)
                                .padding(.vertical, 7)
                                .background(color.opacity(colorScheme == .dark ? 0.20 : 0.12), in: Capsule())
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

                    if vm.turns.isEmpty && vm.activeTurns.isEmpty {
                        VStack(spacing: 10) {
                            Image(systemName: "person.3.sequence.fill")
                                .font(.system(size: 38))
                                .foregroundStyle(KhuuTheme.proViolet.opacity(0.65))
                            Text("Ready for group conversation")
                                .font(.title3.weight(.bold))
                                .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                            Text("Tap Start Gathering Live and place your phone on the table.")
                                .font(.footnote)
                                .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                                .multilineTextAlignment(.center)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.top, 72)
                        .padding(.horizontal, 24)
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
        let isPlaying = vm.replayingTurnId == turn.id

        return HStack(spacing: 0) {
            RoundedRectangle(cornerRadius: 2)
                .fill(color)
                .frame(width: 4)
                .padding(.vertical, 10)
                .padding(.leading, 8)

            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 6) {
                    Text(turn.speakerLabel ?? (turn.sourceLang == .th ? vm.settings.thSpeakerName : vm.settings.enSpeakerName))
                        .font(.caption.weight(.bold))
                        .foregroundStyle(color)
                    Text("\(turn.sourceLang.shortLabel) → \(turn.targetLang.shortLabel)")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(KhuuTheme.elevatedSurface(colorScheme), in: Capsule())
                    Spacer()
                    Button {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        Task { await vm.replayTurn(turn, slow: false) }
                    } label: {
                        Image(systemName: isPlaying ? "speaker.wave.3.fill" : "speaker.wave.2.fill")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(isPlaying ? .white : color)
                            .frame(width: 30, height: 28)
                            .background(isPlaying ? color : color.opacity(0.14), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    }
                    .buttonStyle(.plain)
                }

                Text(turn.translatedText)
                    .font(.title3.weight(.bold))
                    .lineSpacing(turn.targetLang == .th ? 5 : 2)
                    .foregroundStyle(KhuuTheme.primaryText(colorScheme))

                if vm.settings.showPhonetics && !turn.phonetic.isEmpty {
                    Text(turn.phonetic)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(KhuuTheme.teal)
                }

                UncertainTextView(
                    text: turn.originalText,
                    spans: turn.uncertainSpans,
                    font: .footnote,
                    primaryColor: KhuuTheme.secondaryText(colorScheme),
                    secondaryColor: KhuuTheme.secondaryText(colorScheme)
                )
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 12)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(KhuuTheme.surfaceBackground(colorScheme), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .stroke(KhuuTheme.subtleBorder(colorScheme), lineWidth: 1)
        )
    }

    private func liveActiveCard(_ live: LiveTurnSnapshot) -> some View {
        let color = KhuuTheme.speakerColor(index: live.speakerColorIndex ?? 0)
        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                ProgressView().controlSize(.mini).tint(color)
                Text(live.speakerLabel ?? "Listening...")
                    .font(.caption.weight(.bold))
                    .foregroundStyle(color)
            }
            if !live.output.isEmpty {
                Text(live.output)
                    .font(.title3.weight(.bold))
                    .foregroundStyle(KhuuTheme.primaryText(colorScheme))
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
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(color.opacity(colorScheme == .dark ? 0.16 : 0.09), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .stroke(color.opacity(0.35), lineWidth: 1.5)
        )
    }

    private var bottomLiveBar: some View {
        HStack(spacing: 10) {
            Button {
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                vm.toggleVoiceOutput()
            } label: {
                Image(systemName: vm.settings.autoPlayAudio ? "speaker.wave.2.fill" : "speaker.slash.fill")
                    .font(.body.weight(.semibold))
                    .foregroundStyle(vm.settings.autoPlayAudio ? KhuuTheme.primaryText(colorScheme) : KhuuTheme.amber)
                    .frame(width: 54, height: 54)
                    .background(
                        vm.settings.autoPlayAudio ? KhuuTheme.elevatedSurface(colorScheme) : KhuuTheme.amber.opacity(0.16),
                        in: RoundedRectangle(cornerRadius: 18, style: .continuous)
                    )
            }
            .buttonStyle(.plain)

            Button {
                UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                vm.toggleAutoLive()
            } label: {
                HStack(spacing: 10) {
                    if vm.isAutoLiveActive {
                        AudioBarsView(level: vm.audioLevel, color: .white, active: !vm.isMicMuted)
                        Text("Stop Gathering Live")
                            .font(.body.weight(.bold))
                    } else {
                        Image(systemName: "dot.radiowaves.left.and.right")
                            .font(.body.weight(.bold))
                        Text("Start Gathering Live")
                            .font(.body.weight(.bold))
                    }
                }
                .foregroundStyle(.white)
                .frame(maxWidth: .infinity)
                .frame(height: 54)
                .background(
                    vm.isAutoLiveActive ? KhuuTheme.coupleRose : KhuuTheme.proViolet,
                    in: RoundedRectangle(cornerRadius: 18, style: .continuous)
                )
            }
            .buttonStyle(.plain)

            if vm.isAutoLiveActive {
                Button {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    vm.toggleMute()
                } label: {
                    Image(systemName: vm.isMicMuted ? "mic.slash.fill" : "mic.fill")
                        .font(.body.weight(.semibold))
                        .foregroundStyle(vm.isMicMuted ? KhuuTheme.amber : KhuuTheme.primaryText(colorScheme))
                        .frame(width: 54, height: 54)
                        .background(
                            vm.isMicMuted ? KhuuTheme.amber.opacity(0.16) : KhuuTheme.elevatedSurface(colorScheme),
                            in: RoundedRectangle(cornerRadius: 18, style: .continuous)
                        )
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 14)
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
