import KhuuCore
import SwiftUI

/// Multi-speaker Gathering Live mode with diarized speaker pills, two-sided feed, and Tap-to-Speak fallback.
public struct GatheringScreen: View {
    private static let maxSpeakerNameLength = 32

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @Bindable public var vm: ConversationViewModel
    public let onExitGathering: () -> Void
    public let onOpenTranslate: () -> Void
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
        onOpenTranslate: @escaping () -> Void = {},
        onOpenLiveSettings: @escaping () -> Void,
        onOpenServerSettings: @escaping () -> Void,
        onOpenDevSettings: @escaping () -> Void = {}
    ) {
        self.vm = vm
        self.onExitGathering = onExitGathering
        self.onOpenTranslate = onOpenTranslate
        self.onOpenLiveSettings = onOpenLiveSettings
        self.onOpenServerSettings = onOpenServerSettings
        self.onOpenDevSettings = onOpenDevSettings
    }

    /// Show the orange Reconnecting banner only during actual socket reconnects.
    /// Brief turn stalls (`isStreamStalled`) while the WebSocket is still connected must not show it.
    internal static func shouldShowReconnectingBanner(liveState: LiveStreamState, isStreamStalled: Bool) -> Bool {
        liveState == .reconnecting
    }

    private var uiLang: LanguageCode {
        vm.panesSwapped ? .th : vm.partnerLangCode
    }

    private var copy: PaneCopy {
        PaneCopy.make(pane: uiLang, partner: vm.settings.partnerLanguage)
    }

    private var engineSummary: String {
        vm.settings.engineSummary(capabilities: vm.sessionConnection.capabilities)
    }

    private var spineCopy: SpineCopy {
        SpineCopy.make(
            mainLang: uiLang,
            tone: vm.settings.defaultTone,
            engineSummary: engineSummary,
            isAutoLiveActive: vm.sessionConnection.isAutoLiveActive,
            isLiveMuted: vm.sessionConnection.isMicMuted,
            voiceEnabled: vm.settings.autoPlayAudio
        )
    }

    private var hasClearableHistory: Bool {
        !vm.transcriptStage.turns.isEmpty || !vm.transcriptStage.gatheringSpeakers.isEmpty
    }

    public var body: some View {
        VStack(spacing: 0) {
            topHeader

            if Self.shouldShowReconnectingBanner(liveState: vm.sessionConnection.liveState, isStreamStalled: vm.sessionConnection.isStreamStalled) {
                Text(copy.reconnecting)
                    .font(.caption.weight(.bold))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 7)
                    .background(KhuuTheme.warningFill(colorScheme), in: Capsule())
                    .padding(.top, 8)
            }

            if vm.sessionConnection.devSettings.enabled && vm.sessionConnection.devSettings.showHud {
                LiveDiagnosticsHudView(
                    vm: vm,
                    onOpenDevSettings: onOpenDevSettings
                )
                .frame(maxWidth: 720)
                .padding(.horizontal, 14)
                .padding(.top, 8)
            }

            GatheringSpeakerRail(
                speakers: vm.transcriptStage.gatheringSpeakers,
                isAutoLiveActive: vm.sessionConnection.isAutoLiveActive,
                copy: copy,
                selectedSpeakerId: editingSpeaker?.speakerId,
                onSelectSpeaker: { speaker in
                    editingSpeaker = speaker
                    draftSpeakerName = speaker.customName ?? ""
                    draftSpeakerGender = speaker.gender
                },
                isVoiceOutputEnabled: vm.settings.autoPlayAudio
            )

            GatheringFeedView(
                vm: vm,
                copy: copy,
                onRequestClearConversation: { showClearConfirm = true }
            )

            GatheringFooterView(vm: vm, copy: copy, spineCopy: spineCopy)
        }
        .background(KhuuTheme.canvasBackground(colorScheme))
        .confirmationDialog(copy.gathering.clearHistoryAria, isPresented: $showClearConfirm, titleVisibility: .visible) {
            Button(copy.gathering.clearHistoryAria, role: .destructive) {
                vm.clearConversation()
            }
        }
        .sheet(item: $editingSpeaker) { speaker in
            speakerEditorSheet(speaker)
        }
    }

    // MARK: - Adaptive Header

    private var topHeader: some View {
        let isRegularWidth = horizontalSizeClass == .regular
        return headerContent(
            showTitleBadge: isRegularWidth,
            showDirectionSuffix: isRegularWidth,
            showEngineText: isRegularWidth,
            showBackLabel: true
        )
        .dynamicTypeSize(...DynamicTypeSize.accessibility2)
        .frame(maxWidth: 720)
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .background(KhuuTheme.surfaceBackground(colorScheme))
        .overlay(alignment: .bottom) {
            Rectangle().fill(KhuuTheme.subtleBorder(colorScheme)).frame(height: 1)
        }
    }

    private func headerContent(
        showTitleBadge: Bool,
        showDirectionSuffix: Bool,
        showEngineText: Bool,
        showBackLabel: Bool = true
    ) -> some View {
        HStack(spacing: 8) {
            backButton(showLabel: showBackLabel)

            if showTitleBadge {
                titleBadge
            }

            Spacer(minLength: 4)

            languagePicker(showDirectionSuffix: showDirectionSuffix)

            engineButton(showEngineText: showEngineText)

            overflowMenu
        }
    }

    private func backButton(showLabel: Bool) -> some View {
        Button(action: onExitGathering) {
            HStack(spacing: 4) {
                Image(systemName: "chevron.left")
                    .font(.caption.weight(.bold))
                if showLabel {
                    Text(copy.gathering.backToTwoPerson)
                        .font(.caption.weight(.bold))
                        .truncatingLabel(minimumScale: 0.85)
                }
            }
            .foregroundStyle(KhuuTheme.accentText(for: .th, colorScheme))
            .padding(.horizontal, 10)
            .frame(minHeight: 44)
            .background(Tw.teal600.opacity(colorScheme == .dark ? 0.20 : 0.12), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityLabel(copy.gathering.backToTwoPersonAria)
    }

    private var titleBadge: some View {
        HStack(spacing: 5) {
            Image(systemName: "person.3.fill")
                .font(.caption2.weight(.bold))
            Text(copy.gathering.title)
                .font(.caption.weight(.bold))
                .atomicLabel()
        }
        .foregroundStyle(colorScheme == .dark ? Tw.violet200 : Tw.violet800)
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(Tw.violet600.opacity(colorScheme == .dark ? 0.24 : 0.12), in: Capsule())
        .overlay(Capsule().stroke(Tw.violet500.opacity(0.3), lineWidth: 1))
    }

    private func languagePicker(showDirectionSuffix: Bool) -> some View {
        HStack(spacing: 4) {
            Picker(copy.langFull, selection: Binding(
                get: { vm.settings.partnerLanguage },
                set: { vm.setPartnerLanguage($0) }
            )) {
                Text(PartnerLanguage.en.shortLabel).tag(PartnerLanguage.en)
                Text(PartnerLanguage.et.shortLabel).tag(PartnerLanguage.et)
            }
            .pickerStyle(.segmented)
            .frame(minWidth: 78)

            if showDirectionSuffix {
                Text(copy.gathering.directionSuffix)
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                    .atomicLabel()
                    .accessibilityLabel(copy.gathering.thaiSpeakerFallback)
            }
        }
    }

    private func engineButton(showEngineText: Bool) -> some View {
        Button(action: onOpenLiveSettings) {
            Group {
                if showEngineText {
                    Text(engineSummary)
                        .font(.caption2.weight(.semibold))
                        .atomicLabel()
                        .padding(.horizontal, 9)
                } else {
                    Image(systemName: "slider.horizontal.3")
                        .font(.caption.weight(.semibold))
                        .frame(width: 40)
                }
            }
            .foregroundStyle(KhuuTheme.primaryText(colorScheme))
            .frame(minHeight: 44)
            .background(KhuuTheme.elevatedSurface(colorScheme), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(KhuuTheme.subtleBorder(colorScheme), lineWidth: 1))
        }
        .buttonStyle(.plain)
        .accessibilityLabel(copy.gathering.backendPickerAria)
        .accessibilityValue(engineSummary)
        .accessibilityHint(copy.a11yOpenSettingsHint)
    }

    private var overflowMenu: some View {
        Menu {
            Button(action: onOpenTranslate) {
                Label(uiLang == .th ? "แปลข้อความ" : (uiLang == .et ? "Tekstitõlge" : "Text Translate"), systemImage: "character.bubble")
            }
            Button(action: onOpenServerSettings) {
                Label(spineCopy.serverAudioLabel, systemImage: "server.rack")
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
            Toggle(isOn: Binding(get: { vm.settings.keepScreenAwake }, set: { _ in vm.toggleKeepScreenAwake() })) {
                Label(spineCopy.keepScreenAwakeLabel, systemImage: vm.settings.keepScreenAwake ? "sun.max.fill" : "sun.max")
            }
            if hasClearableHistory {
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
                .frame(width: 44, height: 44)
                .background(KhuuTheme.elevatedSurface(colorScheme), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
        .accessibilityLabel(spineCopy.moreLabel)
        .accessibilityHint(spineCopy.a11yMoreHint)
        .if(hasClearableHistory) { view in
            view.accessibilityAction(named: Text(copy.gathering.clearHistoryAria)) {
                showClearConfirm = true
            }
        }
    }

    // MARK: - Speaker Editor Sheet

    private func speakerEditorSheet(_ speaker: GatheringSpeakerProfile) -> some View {
        NavigationStack {
            Form {
                Section(copy.gathering.renameSpeaker) {
                    TextField(copy.gathering.renamePlaceholder, text: $draftSpeakerName)
                        .focused($isSpeakerNameFocused)
                        .accessibilityLabel(copy.gathering.renameSpeaker)
                        .onAppear { isSpeakerNameFocused = true }
                        .onChange(of: draftSpeakerName) { _, newValue in
                            if newValue.count > Self.maxSpeakerNameLength {
                                draftSpeakerName = String(newValue.prefix(Self.maxSpeakerNameLength))
                            }
                        }

                    // Commit gender exclusively on Save so tapping Cancel reverts cleanly.
                    Picker(copy.gathering.speakerGender, selection: $draftSpeakerGender) {
                        ForEach(SpeakerGender.allCases) { gender in
                            Text(gender.symbol)
                                .accessibilityLabel(gender.shortLabel(for: uiLang))
                                .tag(gender)
                        }
                    }
                    .pickerStyle(.segmented)
                }

                if vm.sessionConnection.devSettings.enabled {
                    Section(copy.gathering.voiceProfileSection) {
                        LabeledContent(
                            copy.gathering.voiceStatusLabel,
                            value: copy.gathering.localizedVoiceStatus(speaker.voiceStatus)
                        )
                        LabeledContent(copy.gathering.geminiVoiceLabel, value: speaker.geminiVoiceName)
                        LabeledContent(copy.gathering.sonioxVoiceLabel, value: speaker.sonioxVoiceName)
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
                            .accessibilityHidden(true)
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
        .presentationDetents([.medium, .large])
    }
}
