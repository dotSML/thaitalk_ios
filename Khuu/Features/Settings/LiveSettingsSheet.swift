import SwiftUI

/// Live engine, preset, TTS, scene context, glossary, Gathering, and Developer settings sheet.
public struct LiveSettingsSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme
    @Bindable public var vm: ConversationViewModel

    @State private var showDevSettings: Bool = false

    public init(vm: ConversationViewModel) {
        self.vm = vm
    }

    private var copy: PaneCopy {
        PaneCopy.make(pane: vm.partnerLangCode, partner: vm.settings.partnerLanguage)
    }

    private var ls: PaneCopy.LiveSettingsCopy { copy.liveSettings }

    private var isLiveLocked: Bool { vm.liveState != .idle }

    private var matchingPreset: LivePresetId? {
        LivePresetId.allCases.first { preset in
            preset.liveModel == vm.settings.liveModel &&
            (preset.liveTts == nil || preset.liveTts == vm.settings.liveTts)
        }
    }

    private var modifiedDevCount: Int {
        DevSettingCatalog.modifiedCount(client: vm.devSettings.client, server: vm.devSettings.server)
    }

    private let gridColumns = [
        GridItem(.flexible(), spacing: 10),
        GridItem(.flexible(), spacing: 10),
    ]

    public var body: some View {
        NavigationStack {
            Form {
                Section {
                    KhuuSheetHeader(
                        icon: "slider.horizontal.3",
                        tint: Tw.violet600,
                        title: ls.title,
                        subtitle: ls.subtitle
                    )
                }

                // Alert banners (Soniox missing, mid-session lock, muted voice, gathering translator notice)
                if let caps = vm.capabilities, !caps.providers.soniox {
                    Section {
                        KhuuAlertBanner(tone: .error, message: ls.sonioxMissingBanner)
                    }
                    .listRowInsets(EdgeInsets())
                    .listRowBackground(Color.clear)
                }

                if isLiveLocked {
                    Section {
                        KhuuAlertBanner(tone: .warning, message: ls.midSessionLockNotice)
                    }
                    .listRowInsets(EdgeInsets())
                    .listRowBackground(Color.clear)
                }

                if !vm.settings.autoPlayAudio {
                    Section {
                        KhuuAlertBanner(tone: .info, icon: "speaker.slash.fill", message: ls.voiceMutedNotice)
                    }
                    .listRowInsets(EdgeInsets())
                    .listRowBackground(Color.clear)
                }

                if vm.settings.gatheringMode && vm.settings.liveModel == .sonioxDirect {
                    Section {
                        KhuuAlertBanner(
                            tone: .info,
                            message: ls.gatheringTranslatorNotice(LiveModelId.gemini4Hydrogen.shortLabel)
                        )
                    }
                    .listRowInsets(EdgeInsets())
                    .listRowBackground(Color.clear)
                }

                // Quick Presets + Custom badge
                Section {
                    LazyVGrid(columns: gridColumns, spacing: 10) {
                        ForEach(LivePresetId.allCases) { preset in
                            let selected = matchingPreset == preset
                            let available = isModelAvailable(preset.liveModel)
                            Button {
                                guard available && !isLiveLocked else { return }
                                applyPreset(preset)
                            } label: {
                                VStack(alignment: .leading, spacing: 4) {
                                    HStack {
                                        Text(ls.presets[preset] ?? preset.label)
                                            .font(.subheadline.weight(.bold))
                                        Spacer()
                                        if selected {
                                            Image(systemName: "checkmark.circle.fill")
                                                .font(.caption)
                                        }
                                    }
                                    Text(preset.subtitle)
                                        .font(.caption2)
                                        .opacity(selected ? 0.9 : 0.7)
                                    Text(preset.liveModel.shortLabel)
                                        .font(.caption2.weight(.semibold))
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 2)
                                        .background(
                                            selected ? Color.white.opacity(0.22) : KhuuTheme.elevatedSurface(colorScheme),
                                            in: Capsule()
                                        )
                                }
                                .padding(11)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .foregroundStyle(selected ? .white : KhuuTheme.primaryText(colorScheme))
                                .background(
                                    selected ? KhuuTheme.deepTeal : KhuuTheme.elevatedSurface(colorScheme).opacity(0.65),
                                    in: RoundedRectangle(cornerRadius: 14, style: .continuous)
                                )
                                .overlay(
                                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                                        .stroke(selected ? KhuuTheme.teal : KhuuTheme.subtleBorder(colorScheme), lineWidth: 1)
                                )
                                .opacity(available && !isLiveLocked ? 1.0 : 0.45)
                            }
                            .buttonStyle(.plain)
                            .disabled(!available || isLiveLocked)
                            .sensoryFeedback(.selection, trigger: vm.settings.liveModel)
                        }
                    }
                    .padding(.vertical, 4)
                } header: {
                    HStack {
                        Text(ls.quickPresetsLabel)
                        Spacer()
                        if matchingPreset == nil {
                            KhuuPill(
                                ls.customBadge,
                                foreground: Tw.violet600,
                                background: Tw.violet600.opacity(0.14)
                            )
                        }
                    }
                }

                // Translator Model Cards Grid
                Section {
                    LazyVGrid(columns: gridColumns, spacing: 10) {
                        ForEach(LiveModelId.allCases) { model in
                            let selected = vm.settings.liveModel == model
                            let available = isModelAvailable(model)
                            Button {
                                guard available && !isLiveLocked else { return }
                                vm.settings.liveModel = model
                                vm.persistSettings()
                            } label: {
                                VStack(alignment: .leading, spacing: 5) {
                                    HStack {
                                        Text(model.shortLabel)
                                            .font(.caption.weight(.bold))
                                            .lineLimit(1)
                                        Spacer()
                                        if selected {
                                            Image(systemName: "checkmark.circle.fill")
                                                .font(.caption2)
                                        }
                                    }

                                    Text(providerLabel(for: model))
                                        .font(.caption2)
                                        .opacity(selected ? 0.85 : 0.65)

                                    HStack(spacing: 4) {
                                        if !available {
                                            KhuuPill(ls.noKey, foreground: Tw.rose600, background: Tw.rose500.opacity(0.15))
                                        }
                                        if model == .sonioxDirect {
                                            KhuuPill(ls.gatheringTranslatorBadge, foreground: Tw.amber600, background: Tw.amber500.opacity(0.15))
                                        }
                                    }
                                }
                                .padding(10)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .foregroundStyle(selected ? .white : KhuuTheme.primaryText(colorScheme))
                                .background(
                                    selected ? KhuuTheme.deepSapphire : KhuuTheme.elevatedSurface(colorScheme).opacity(0.65),
                                    in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                                )
                                .overlay(
                                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                                        .stroke(selected ? KhuuTheme.sapphire : KhuuTheme.subtleBorder(colorScheme), lineWidth: 1)
                                )
                                .opacity(available && !isLiveLocked ? 1.0 : 0.45)
                            }
                            .buttonStyle(.plain)
                            .disabled(!available || isLiveLocked)
                            .accessibilityLabel(available ? model.fullLabel : ls.noKeyAria(model.fullLabel))
                        }
                    }
                    .padding(.vertical, 4)
                } header: {
                    Text(ls.translatorLabel)
                } footer: {
                    if let hint = ls.modelHints[vm.settings.liveModel] {
                        Text(hint).thaiText(lineSpacing: 3)
                    }
                }

                // Voice (TTS)
                Section {
                    if vm.settings.liveModel.supportsTtsSelection {
                        Picker(ls.voiceLabel, selection: $vm.settings.liveTts) {
                            ForEach(LiveTtsBackend.allCases) { tts in
                                Text(tts.label).tag(tts)
                            }
                        }
                        .pickerStyle(.segmented)
                        .disabled(isLiveLocked)
                        .onChange(of: vm.settings.liveTts) { _, _ in vm.persistSettings() }
                    } else {
                        LabeledContent(ls.voiceLabel, value: ls.voiceBuiltInLabel)
                    }
                } header: {
                    Text(ls.voiceLabel)
                } footer: {
                    if vm.settings.liveModel.supportsTtsSelection {
                        if let hint = ls.voiceHints[vm.settings.liveTts] {
                            Text(hint).thaiText(lineSpacing: 3)
                        }
                    } else {
                        Text(ls.voiceBuiltInHint).thaiText(lineSpacing: 3)
                    }
                }

                // Context & Glossary (400 char cap)
                Section(ls.contextSectionLabel) {
                    Picker(copy.scenePresetLabel, selection: $vm.settings.scenePreset) {
                        ForEach(LiveScenePreset.allCases) { scene in
                            Text(copy.scenePresets[scene] ?? scene.label).tag(scene)
                        }
                    }
                    .onChange(of: vm.settings.scenePreset) { _, _ in vm.persistSettings() }

                    Picker(copy.pausePacingLabel, selection: $vm.settings.pausePacing) {
                        Text(copy.pausePacingNormal).tag(LivePausePacing.normal)
                        Text(copy.pausePacingRelaxed).tag(LivePausePacing.relaxed)
                    }
                    .pickerStyle(.segmented)
                    .onChange(of: vm.settings.pausePacing) { _, _ in vm.persistSettings() }

                    VStack(alignment: .leading, spacing: 6) {
                        HStack {
                            Text(copy.sessionGlossaryLabel)
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(.secondary)
                            Spacer()
                            let termCount = vm.settings.sessionGlossary
                                .split(separator: ",")
                                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                                .filter { !$0.isEmpty }
                                .count
                            Text("\(copy.sessionGlossaryCount(termCount)) · \(vm.settings.sessionGlossary.count)/400")
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(.secondary)
                        }

                        TextField(copy.sessionGlossaryPlaceholder, text: $vm.settings.sessionGlossary, axis: .vertical)
                            .lineLimit(2...4)
                            .onChange(of: vm.settings.sessionGlossary) { _, newValue in
                                if newValue.count > 400 {
                                    vm.settings.sessionGlossary = String(newValue.prefix(400))
                                }
                                vm.persistSettings()
                            }
                    }
                }

                // Gathering
                Section(ls.gatheringSectionLabel) {
                    Toggle(copy.gathering.title, isOn: Binding(
                        get: { vm.settings.gatheringMode },
                        set: { enabled in
                            vm.setGatheringMode(enabled)
                            dismiss()
                        }
                    ))
                    Toggle(copy.gathering.autoMatchVoices, isOn: $vm.settings.gatheringAutoClone)
                        .onChange(of: vm.settings.gatheringAutoClone) { _, _ in vm.persistSettings() }
                }

                // iOS Native & CarPlay Experience
                Section {
                    Toggle("Haptic Voice Cues", isOn: $vm.settings.hapticsEnabled)
                        .onChange(of: vm.settings.hapticsEnabled) { _, _ in vm.persistSettings() }
                    Toggle("CarPlay & Lock Screen Now Playing", isOn: $vm.settings.nowPlayingEnabled)
                        .onChange(of: vm.settings.nowPlayingEnabled) { _, _ in vm.persistSettings() }
                    Toggle("CarPlay & Lock Screen Live Activity", isOn: $vm.settings.carPlayLiveActivityEnabled)
                        .onChange(of: vm.settings.carPlayLiveActivityEnabled) { _, _ in vm.persistSettings() }
                    Toggle("Auto-Switch to CarPlay Audio", isOn: $vm.settings.autoCarAudioProfile)
                        .onChange(of: vm.settings.autoCarAudioProfile) { _, _ in
                            vm.persistSettings()
                            vm.audioRoute.syncAutoCarAudioProfileIfNeeded()
                        }
                    Toggle("Offline EN ↔ TH Fallback", isOn: $vm.settings.offlineFallbackEnabled)
                        .onChange(of: vm.settings.offlineFallbackEnabled) { _, _ in vm.persistSettings() }
                } header: {
                    Text("iOS & CarPlay Experience")
                } footer: {
                    Text("In CarPlay, Khuu mirrors live translations onto the Dashboard Live Activity and Now Playing card. Steering wheel & Now Playing buttons: Play/Pause = Mute, Prev = Replay, Next = Commit/Interrupt, ★ = Tone.")
                }

                // Developer Diagnostics
                Section {
                    Toggle(ls.developerModeLabel, isOn: $vm.devSettings.enabled)
                        .onChange(of: vm.devSettings.enabled) { _, _ in vm.persistDevSettings() }

                    if vm.devSettings.enabled {
                        Toggle(ls.liveDiagnosticsHud, isOn: $vm.devSettings.showHud)
                            .onChange(of: vm.devSettings.showHud) { _, _ in vm.persistDevSettings() }

                        Button {
                            showDevSettings = true
                        } label: {
                            HStack {
                                Label(ls.openDeveloperSettings, systemImage: "wrench.and.screwdriver")
                                Spacer()
                                if modifiedDevCount > 0 {
                                    KhuuPill(
                                        ls.modifiedCount(modifiedDevCount),
                                        foreground: Tw.amber600,
                                        background: Tw.amber500.opacity(0.14)
                                    )
                                }
                                Image(systemName: "chevron.right")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(.secondary)
                            }
                        }
                    }
                } footer: {
                    if vm.capabilities?.devConfigEnabled == false {
                        Text(ls.serverDevConfigDisabledNote).thaiText(lineSpacing: 3)
                    }
                }
            }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button(copy.done) { dismiss() }
                        .fontWeight(.semibold)
                }
            }
            .sheet(isPresented: $showDevSettings) {
                DevSettingsSheet(vm: vm)
            }
        }
    }

    private func applyPreset(_ preset: LivePresetId) {
        vm.settings.liveModel = preset.liveModel
        if let tts = preset.liveTts {
            vm.settings.liveTts = tts
        }
        vm.persistSettings()
    }

    private func isModelAvailable(_ model: LiveModelId) -> Bool {
        guard let caps = vm.capabilities else { return true }
        return caps.models.first(where: { $0.id == model })?.available ?? true
    }

    private func providerLabel(for model: LiveModelId) -> String {
        switch model {
        case .sonioxDirect: return "Soniox"
        case .gemini4Live, .gemini4Hydrogen, .gemini4Neon: return "Google Gemini"
        case .claudeHaiku55: return "Anthropic"
        }
    }
}
