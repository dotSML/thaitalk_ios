import SwiftUI

/// Multi-speaker Gathering Live mode with diarized speaker pills, two-sided feed, and Tap-to-Speak fallback.
public struct GatheringScreen: View {
    @Environment(\.colorScheme) private var colorScheme
    @Bindable public var vm: ConversationViewModel
    public let onExitGathering: () -> Void
    public let onOpenLiveSettings: () -> Void
    public let onOpenServerSettings: () -> Void
    public let onOpenDevSettings: () -> Void

    @State private var editingSpeaker: GatheringSpeakerProfile? = nil
    @State private var draftSpeakerName: String = ""
    @State private var draftSpeakerGender: SpeakerGender = .neutral
    @State private var showClearConfirm: Bool = false
    @FocusState private var isSpeakerNameFocused: Bool

    public init(
        vm: ConversationViewModel,
        onExitGathering: @escaping () -> Void,
        onOpenLiveSettings: @escaping () -> Void,
        onOpenServerSettings: @escaping () -> Void,
        onOpenDevSettings: @escaping () -> Void = {}
    ) {
        self.vm = vm
        self.onExitGathering = onExitGathering
        self.onOpenLiveSettings = onOpenLiveSettings
        self.onOpenServerSettings = onOpenServerSettings
        self.onOpenDevSettings = onOpenDevSettings
    }

    private var copy: PaneCopy {
        PaneCopy.make(pane: vm.partnerLangCode, partner: vm.settings.partnerLanguage)
    }

    public var body: some View {
        VStack(spacing: 0) {
            topHeader

            if vm.devSettings.enabled && vm.devSettings.showHud {
                LiveDiagnosticsHudView(
                    diagnostics: vm.diagnostics,
                    audioRoute: vm.audioRoute,
                    onOpenDevSettings: onOpenDevSettings
                )
                    .frame(maxWidth: 720)
                    .padding(.horizontal, 14)
                    .padding(.top, 8)
            }

            GatheringSpeakerRail(
                speakers: vm.gatheringSpeakers,
                isAutoLiveActive: vm.isAutoLiveActive,
                copy: copy,
                selectedSpeakerId: editingSpeaker?.speakerId,
                onSelectSpeaker: { speaker in
                    editingSpeaker = speaker
                    draftSpeakerName = speaker.customName ?? ""
                    draftSpeakerGender = speaker.gender
                    isSpeakerNameFocused = true
                }
            )

            GatheringFeedView(vm: vm, copy: copy)

            GatheringFooterView(vm: vm, copy: copy)
        }
        .background(KhuuTheme.canvasBackground(colorScheme))
        .sheet(item: $editingSpeaker) { speaker in
            speakerEditorSheet(speaker)
        }
    }

    // MARK: - Header

    private var topHeader: some View {
        HStack(spacing: 8) {
            Button(action: onExitGathering) {
                HStack(spacing: 4) {
                    Image(systemName: "chevron.left")
                        .font(.caption.weight(.bold))
                    Text(copy.gathering.backToTwoPerson)
                        .font(.caption.weight(.bold))
                        .lineLimit(1)
                }
                .foregroundStyle(KhuuTheme.accentText(for: .th, colorScheme))
                .padding(.horizontal, 10)
                .frame(minHeight: 34)
                .background(Tw.teal600.opacity(colorScheme == .dark ? 0.20 : 0.12), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            }
            .buttonStyle(.plain)
            .accessibilityLabel(copy.gathering.backToTwoPersonAria)

            HStack(spacing: 5) {
                Image(systemName: "person.3.fill")
                    .font(.caption2.weight(.bold))
                Text(copy.gathering.title)
                    .font(.caption.weight(.bold))
                    .lineLimit(1)
            }
            .foregroundStyle(colorScheme == .dark ? Tw.violet200 : Tw.violet800)
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(Tw.violet600.opacity(colorScheme == .dark ? 0.24 : 0.12), in: Capsule())
            .overlay(Capsule().stroke(Tw.violet500.opacity(0.3), lineWidth: 1))

            Spacer(minLength: 4)

            HStack(spacing: 4) {
                Picker("Partner Language", selection: Binding(
                    get: { vm.settings.partnerLanguage },
                    set: { vm.setPartnerLanguage($0) }
                )) {
                    Text("EN").tag(PartnerLanguage.en)
                    Text("ET").tag(PartnerLanguage.et)
                }
                .pickerStyle(.segmented)
                .frame(width: 78)

                Text("↔ TH")
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
            }

            Button(action: onOpenLiveSettings) {
                Text(vm.settings.engineSummary())
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                    .lineLimit(1)
                    .padding(.horizontal, 9)
                    .frame(minHeight: 34)
                    .background(KhuuTheme.elevatedSurface(colorScheme), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(KhuuTheme.subtleBorder(colorScheme), lineWidth: 1))
            }
            .buttonStyle(.plain)
            .accessibilityLabel(copy.gathering.backendPickerAria)

            Menu {
                Button(action: onOpenServerSettings) {
                    Label("Server & Audio Route", systemImage: "server.rack")
                }
                Button {
                    vm.settings.appearance = colorScheme == .dark ? .light : .dark
                    vm.persistSettings()
                } label: {
                    Label(
                        colorScheme == .dark ? copy.light : copy.dark,
                        systemImage: colorScheme == .dark ? "sun.max.fill" : "moon.fill"
                    )
                }
                if !vm.turns.isEmpty || !vm.gatheringSpeakers.isEmpty {
                    Divider()
                    Button(role: .destructive) {
                        showClearConfirm = true
                    } label: {
                        Label(copy.gathering.clearHistoryAria, systemImage: "trash")
                    }
                }
            } label: {
                Image(systemName: "ellipsis")
                    .font(.subheadline.weight(.bold))
                    .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                    .frame(width: 34, height: 34)
                    .background(KhuuTheme.elevatedSurface(colorScheme), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            }
            .accessibilityLabel("More")
            .confirmationDialog(copy.gathering.clearHistoryAria, isPresented: $showClearConfirm, titleVisibility: .visible) {
                Button(copy.gathering.clearHistoryAria, role: .destructive) {
                    vm.clearConversation()
                }
            }
        }
        .frame(maxWidth: 720)
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(KhuuTheme.surfaceBackground(colorScheme))
        .overlay(alignment: .bottom) {
            Rectangle().fill(KhuuTheme.subtleBorder(colorScheme)).frame(height: 1)
        }
    }

    // MARK: - Speaker Editor Sheet

    private func speakerEditorSheet(_ speaker: GatheringSpeakerProfile) -> some View {
        NavigationStack {
            Form {
                Section(copy.gathering.renameSpeaker) {
                    TextField(speaker.label, text: $draftSpeakerName)
                        .focused($isSpeakerNameFocused)
                        .onChange(of: draftSpeakerName) { _, newValue in
                            if newValue.count > 32 {
                                draftSpeakerName = String(newValue.prefix(32))
                            }
                        }

                    Picker(copy.gathering.speakerGender, selection: $draftSpeakerGender) {
                        Text("♂").tag(SpeakerGender.male)
                        Text("♀").tag(SpeakerGender.female)
                        Text("○").tag(SpeakerGender.neutral)
                    }
                    .pickerStyle(.segmented)
                    .onChange(of: draftSpeakerGender) { _, newGender in
                        vm.updateGatheringSpeaker(
                            speakerId: speaker.speakerId,
                            customName: nil,
                            gender: newGender
                        )
                    }
                }

                if vm.devSettings.enabled {
                    Section("Voice Profile") {
                        LabeledContent("Status", value: speaker.voiceStatus.rawValue.capitalized)
                        LabeledContent("Gemini Voice", value: speaker.geminiVoiceName)
                        LabeledContent("Soniox Voice", value: speaker.sonioxVoiceName)
                    }
                }
            }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .principal) {
                    HStack(spacing: 6) {
                        Circle()
                            .fill(KhuuTheme.speakerColor(index: speaker.colorIndex))
                            .frame(width: 9, height: 9)
                        Text(speaker.displayName)
                            .font(.headline.weight(.bold))
                    }
                }
                ToolbarItem(placement: .cancellationAction) {
                    Button(copy.cancelFix) { editingSpeaker = nil }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(copy.gathering.saveSpeaker) {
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
