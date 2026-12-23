import KhuuCore
import SwiftUI

/// Live engine, preset, TTS, scene context, glossary, Gathering, and Developer settings sheet.
public struct LiveSettingsSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.scenePhase) private var scenePhase
    @Bindable public var vm: ConversationViewModel
    public var offlineService: OfflineTranslationService?

    @State private var showDevSettings: Bool = false
    @State private var glossaryPersistTask: Task<Void, Never>?
    @State private var hasPendingGlossarySave: Bool = false

    public init(vm: ConversationViewModel, offlineService: OfflineTranslationService? = nil) {
        self.vm = vm
        self.offlineService = offlineService
    }

    private var copy: PaneCopy {
        PaneCopy.make(pane: vm.partnerLangCode, partner: vm.settings.partnerLanguage)
    }

    private var ls: PaneCopy.LiveSettingsCopy { copy.liveSettings }

    private var isLiveLocked: Bool { vm.sessionConnection.liveState != .idle }

    /// Actual translator model for the next session, including Gathering-mode
    /// forced LLM translator and server-capability availability fallback.
    private var effectiveModel: LiveModelId {
        vm.settings.effectiveLiveModel(capabilities: vm.sessionConnection.capabilities)
    }

    private var supportsToneAndMemory: Bool {
        effectiveModel.supportsToneAndMemory
    }

    private var supportsTtsSelection: Bool {
        effectiveModel.supportsTtsSelection
    }

    private var matchingPreset: LivePresetId? {
        LivePresetId.allCases.first { preset in
            preset.liveModel == vm.settings.liveModel &&
            (preset.liveTts == nil || preset.liveTts == vm.settings.liveTts)
        }
    }

    private var hasAnySavedVoice: Bool {
        [vm.settings.savedEnVoiceId, vm.settings.savedThVoiceId].contains { raw in
            !(raw?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "").isEmpty
        }
    }

    private var voiceModeHint: String {
        guard supportsTtsSelection else { return "" }
        let autoMatchApplies = vm.settings.voiceAutoMatch && vm.settings.liveTts != .gemini38Tts
        if vm.settings.voiceCloningEnabled && autoMatchApplies {
            return ls.voiceModeCloningAndMatchHint
        }
        if vm.settings.voiceCloningEnabled { return ls.voiceModeCloningHint }
        if autoMatchApplies { return ls.voiceModePresetMatchHint }
        if vm.settings.liveTts == .gemini38Tts { return "" }
        return ls.voiceModeAmericanDefaultHint
    }

    private var modifiedDevCount: Int {
        DevSettingCatalog.modifiedCount(client: vm.sessionConnection.devSettings.client, server: vm.sessionConnection.devSettings.server)
    }

    private let gridColumns = [
        GridItem(.flexible(), spacing: 10),
        GridItem(.flexible(), spacing: 10),
    ]

    public var body: some View {
        sheetContent
    }

    private var sheetContent: some View {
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

                // Alert banners
                if let caps = vm.sessionConnection.capabilities, !caps.providers.soniox, sonioxRequiredForCurrentSettings {
                    Section {
                        KhuuAlertBanner(tone: .error, message: ls.sonioxMissingBanner)
                    }
                    .listRowInsets(EdgeInsets())
                    .listRowBackground(Color.clear)
                }

                if vm.settings.partnerLanguage == .et
                    && (vm.settings.offlineFallbackEnabled || vm.settings.liveModel == .appleOffline) {
                    Section {
                        KhuuAlertBanner(
                            tone: .info,
                            icon: "globe",
                            message: copy.offlineEnThOnlyNotice
                        )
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

                if vm.settings.gatheringMode && !vm.settings.liveModel.supportsGathering {
                    Section {
                        KhuuAlertBanner(
                            tone: .info,
                            message: ls.gatheringTranslatorNotice(effectiveModel.shortLabel)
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
                                && (preset.liveTts.map {
                                    isTtsAvailable($0) || isTtsAvailable(vm.sessionConnection.capabilities?.defaultTts ?? .sonioxTtsRtV2)
                                } ?? true)
                            Button {
                                guard available && !isLiveLocked else { return }
                                applyPreset(preset)
                            } label: {
                                VStack(alignment: .leading, spacing: 4) {
                                    HStack(spacing: 4) {
                                        Text(ls.presets[preset] ?? preset.label)
                                            .font(.subheadline.weight(.bold))
                                            .lineLimit(1)
                                        if preset.isRecommended {
                                            Text(ls.recommendedBadge)
                                                .font(.caption2.weight(.bold))
                                                .lineLimit(1)
                                                .minimumScaleFactor(0.75)
                                                .padding(.horizontal, 5)
                                                .padding(.vertical, 2)
                                                .background(
                                                    (selected ? Color.white.opacity(0.22) : Tw.violet600.opacity(0.14)),
                                                    in: Capsule()
                                                )
                                        }
                                        Spacer()
                                        if selected {
                                            Image(systemName: "checkmark.circle.fill")
                                                .font(.caption)
                                        }
                                    }
                                    Text(ls.presetSubtitles[preset] ?? preset.subtitle)
                                        .font(.caption2)
                                        .opacity(selected ? 0.9 : 0.78)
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
                        }
                    }
                    .padding(.vertical, 4)
                    .sensoryFeedback(.selection, trigger: vm.settings.liveModel) { _, _ in vm.settings.hapticsEnabled }
                } header: {
                    HStack {
                        Text(ls.quickPresetsLabel)
                        Spacer()
                        if matchingPreset == nil {
                            KhuuPill(
                                ls.customBadge,
                                foreground: KhuuTheme.violetText(colorScheme),
                                background: Tw.violet600.opacity(0.14)
                            )
                        }
                    }
                }

                // Translator Model Cards Grid
                Section {
                    LazyVGrid(columns: gridColumns, spacing: 10) {
                        ForEach(LiveModelId.allCases.filter { $0 != .gemini4Live }) { model in
                            let selected = vm.settings.liveModel == model
                            let manualDuplexUnsupported = model == .geminiLiveDuplex1 && isManualTurnMode
                            let available = isModelAvailable(model) && !manualDuplexUnsupported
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
                                        .opacity(selected ? 0.85 : 0.72)

                                    HStack(spacing: 4) {
                                        if model == .sonioxGeminiPolish {
                                            KhuuPill(ls.recommendedBadge, foreground: KhuuTheme.violetText(colorScheme), background: Tw.violet600.opacity(0.14))
                                        }
                                        if model.isExperimental {
                                            KhuuPill(ls.experimentalBadge, foreground: KhuuTheme.warningText(colorScheme), background: Tw.amber500.opacity(0.15))
                                        }
                                        if !isModelAvailable(model) && !manualDuplexUnsupported {
                                            KhuuPill(ls.noKey, foreground: KhuuTheme.dangerText(colorScheme), background: Tw.rose500.opacity(0.15))
                                        }
                                        if !model.supportsGathering {
                                            KhuuPill(ls.gatheringTranslatorBadge, foreground: KhuuTheme.warningText(colorScheme), background: Tw.amber500.opacity(0.15))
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
                        Text(hint).thaiTextIfNeeded(hint, lineSpacing: 3)
                    }
                }

                // Speech recognition (STT)
                Section {
                    if vm.settings.liveModel.supportsSttSelection {
                        if isGatheringForcedStt {
                            Text(ls.sttGatheringForcedNotice)
                                .font(.caption)
                                .foregroundStyle(KhuuTheme.warningText(colorScheme))
                        }
                        HStack(spacing: 8) {
                            ForEach(LiveSttBackend.allCases) { stt in
                                let selected = effectiveStt == stt
                                let available = isSttAvailable(stt)
                                Button {
                                    guard available && !isLiveLocked else { return }
                                    vm.settings.liveStt = stt
                                    vm.persistSettings()
                                } label: {
                                    HStack(spacing: 6) {
                                        Text(stt.label)
                                            .font(.caption.weight(.semibold))
                                            .lineLimit(1)
                                            .minimumScaleFactor(0.8)
                                        if !available {
                                            KhuuPill(ls.noKey, foreground: KhuuTheme.dangerText(colorScheme), background: Tw.rose500.opacity(0.15))
                                        }
                                    }
                                    .frame(maxWidth: .infinity)
                                    .frame(minHeight: 40)
                                    .foregroundStyle(selected ? .white : KhuuTheme.primaryText(colorScheme))
                                    .background(
                                        selected ? KhuuTheme.deepTeal : KhuuTheme.elevatedSurface(colorScheme),
                                        in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                                    )
                                    .opacity(available && !isLiveLocked ? 1.0 : 0.45)
                                }
                                .buttonStyle(.plain)
                                .disabled(!available || isLiveLocked)
                                .accessibilityAddTraits(selected ? .isSelected : [])
                            }
                        }
                        .padding(.vertical, 2)
                    } else {
                        LabeledContent(ls.sttLabel, value: sttBuiltInValue)
                    }
                } header: {
                    Text(ls.sttLabel)
                } footer: {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(sttHintText).thaiTextIfNeeded(sttHintText, lineSpacing: 3)
                        if isSavedSttFallback {
                            Text(ls.sttFallbackNotice(
                                (vm.settings.liveStt).label,
                                effectiveStt.label
                            ))
                            .font(.caption2)
                            .foregroundStyle(KhuuTheme.warningText(colorScheme))
                        }
                        if vm.settings.liveModel == .geminiLiveDuplex1 {
                            Text(ls.duplexBetaNotice)
                                .font(.caption2)
                                .foregroundStyle(KhuuTheme.warningText(colorScheme))
                                .thaiTextIfNeeded(ls.duplexBetaNotice, lineSpacing: 3)
                        }
                    }
                }

                // Voice (TTS) with capability availability check
                Section {
                    if supportsTtsSelection {
                        HStack(spacing: 8) {
                            ForEach(LiveTtsBackend.allCases) { tts in
                                let selected = vm.settings.liveTts == tts
                                let available = isTtsAvailable(tts)
                                Button {
                                    guard available && !isLiveLocked else { return }
                                    vm.settings.liveTts = tts
                                    vm.persistSettings()
                                } label: {
                                    HStack(spacing: 6) {
                                        Text(tts.label)
                                            .font(.subheadline.weight(.semibold))
                                        if !available {
                                            KhuuPill(ls.noKey, foreground: KhuuTheme.dangerText(colorScheme), background: Tw.rose500.opacity(0.15))
                                        }
                                    }
                                    .frame(maxWidth: .infinity)
                                    .frame(minHeight: 40)
                                    .foregroundStyle(selected ? .white : KhuuTheme.primaryText(colorScheme))
                                    .background(
                                        selected ? KhuuTheme.deepTeal : KhuuTheme.elevatedSurface(colorScheme),
                                        in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                                    )
                                    .opacity(available && !isLiveLocked ? 1.0 : 0.45)
                                }
                                .buttonStyle(.plain)
                                .disabled(!available || isLiveLocked)
                                .accessibilityAddTraits(selected ? .isSelected : [])
                            }
                        }
                        .padding(.vertical, 2)

                        Toggle(isOn: $vm.settings.voiceAutoMatch) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(copy.gathering.autoMatchVoices)
                                let autoMatchHint = vm.settings.liveTts == .gemini38Tts
                                    ? ls.voiceAutoMatchGeminiHint
                                    : ls.voiceAutoMatchSubtitle
                                Text(autoMatchHint)
                                    .font(.caption)
                                    .foregroundStyle(vm.settings.liveTts == .gemini38Tts ? KhuuTheme.warningText(colorScheme) : .secondary)
                                    .fixedSize(horizontal: false, vertical: true)
                                    .thaiTextIfNeeded(autoMatchHint, lineSpacing: 3)
                            }
                        }
                        .disabled(isLiveLocked || !vm.settings.autoPlayAudio || vm.settings.liveTts == .gemini38Tts)
                        .onChange(of: vm.settings.voiceAutoMatch) { _, _ in vm.persistSettings() }

                        Toggle(isOn: $vm.settings.voiceCloningEnabled) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(ls.voiceCloningLabel)
                                Text(ls.voiceCloningSubtitle)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .fixedSize(horizontal: false, vertical: true)
                                    .thaiTextIfNeeded(ls.voiceCloningSubtitle, lineSpacing: 3)
                            }
                        }
                        .disabled(isLiveLocked || !vm.settings.autoPlayAudio)
                        .onChange(of: vm.settings.voiceCloningEnabled) { _, _ in vm.persistSettings() }

                        if vm.settings.voiceCloningEnabled && vm.settings.liveTts == .gemini38Tts {
                            Text(ls.voiceCloningSonioxTtsNotice)
                                .font(.caption)
                                .foregroundStyle(KhuuTheme.warningText(colorScheme))
                                .fixedSize(horizontal: false, vertical: true)
                                .thaiTextIfNeeded(ls.voiceCloningSonioxTtsNotice, lineSpacing: 3)
                        }
                    } else {
                        LabeledContent(ls.voiceLabel, value: builtInVoiceLabel)
                        Text(ls.voiceBuiltInNoMatchNotice)
                            .font(.caption)
                            .foregroundStyle(KhuuTheme.warningText(colorScheme))
                            .fixedSize(horizontal: false, vertical: true)
                            .thaiTextIfNeeded(ls.voiceBuiltInNoMatchNotice, lineSpacing: 3)
                    }
                } header: {
                    Text(ls.voiceLabel)
                } footer: {
                    VStack(alignment: .leading, spacing: 4) {
                        if supportsTtsSelection {
                            if let hint = ls.voiceHints[vm.settings.liveTts] {
                                Text(hint).thaiTextIfNeeded(hint, lineSpacing: 3)
                            }
                            if !voiceModeHint.isEmpty {
                                Text(voiceModeHint).thaiTextIfNeeded(voiceModeHint, lineSpacing: 3)
                            }
                        } else {
                            Text(builtInVoiceHint).thaiTextIfNeeded(builtInVoiceHint, lineSpacing: 3)
                        }
                    }
                }

                // Saved Voices (persistent Soniox voice cloning)
                if supportsTtsSelection && (vm.settings.voiceCloningEnabled || hasAnySavedVoice) {
                    SavedVoicesSectionView(vm: vm, isLiveLocked: isLiveLocked)
                }

                // Context & Glossary (400 char cap, debounced persistence)
                Section {
                    Picker(copy.scenePresetLabel, selection: $vm.settings.scenePreset) {
                        ForEach(LiveScenePreset.allCases) { scene in
                            Text(copy.scenePresets[scene] ?? scene.label).tag(scene)
                        }
                    }
                    .disabled(!supportsToneAndMemory)
                    .opacity(supportsToneAndMemory ? 1.0 : 0.55)
                    .onChange(of: vm.settings.scenePreset) { _, _ in vm.persistSettings() }

                    Picker(copy.pausePacingLabel, selection: $vm.settings.pausePacing) {
                        Text(copy.pausePacingNormal).tag(LivePausePacing.normal)
                        Text(copy.pausePacingRelaxed).tag(LivePausePacing.relaxed)
                    }
                    .pickerStyle(.segmented)
                    .onChange(of: vm.settings.pausePacing) { _, _ in vm.persistSettings() }

                    Toggle(ls.simultaneousSpeechLabel, isOn: $vm.settings.simultaneousSpeech)
                        .disabled(!canUseSimultaneousSpeech)
                        .onChange(of: vm.settings.simultaneousSpeech) { _, _ in vm.persistSettings() }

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
                                scheduleGlossaryPersist()
                            }
                    }
                    .disabled(!supportsToneAndMemory)
                    .opacity(supportsToneAndMemory ? 1.0 : 0.55)
                } header: {
                    Text(ls.contextSectionLabel)
                } footer: {
                    VStack(alignment: .leading, spacing: 4) {
                        if !supportsToneAndMemory {
                            Text(copy.toneAndMemoryUnsupportedNotice)
                                .foregroundStyle(KhuuTheme.warningText(colorScheme))
                                .fixedSize(horizontal: false, vertical: true)
                                .thaiTextIfNeeded(copy.toneAndMemoryUnsupportedNotice, lineSpacing: 3)
                        }
                        Text(ls.simultaneousSpeechHint)
                            .thaiTextIfNeeded(ls.simultaneousSpeechHint, lineSpacing: 3)
                        if !effectiveModel.supportsSimultaneousSpeech {
                            Text(ls.simultaneousSonioxOnlyNotice)
                                .foregroundStyle(KhuuTheme.warningText(colorScheme))
                                .thaiTextIfNeeded(ls.simultaneousSonioxOnlyNotice, lineSpacing: 3)
                        } else if !vm.settings.autoPlayAudio {
                            Text(ls.voiceMutedNotice)
                                .foregroundStyle(KhuuTheme.warningText(colorScheme))
                                .thaiTextIfNeeded(ls.voiceMutedNotice, lineSpacing: 3)
                        }
                        if showsSimultaneousPolishNotice {
                            Text(ls.simultaneousPolishNotice)
                                .thaiTextIfNeeded(ls.simultaneousPolishNotice, lineSpacing: 3)
                        }
                    }
                }

                // Gathering (no surprise dismiss when toggling)
                Section(ls.gatheringSectionLabel) {
                    Toggle(copy.gathering.title, isOn: Binding(
                        get: { vm.settings.gatheringMode },
                        set: { enabled in
                            vm.setGatheringMode(enabled)
                        }
                    ))
                }

                // iOS Native & CarPlay Experience
                Section {
                    Picker(copy.appearanceLabel, selection: $vm.settings.appearance) {
                        ForEach(AppearancePref.allCases) { pref in
                            Text(appearanceLabel(pref)).tag(pref)
                        }
                    }
                    .pickerStyle(.segmented)
                    .onChange(of: vm.settings.appearance) { _, _ in vm.persistSettings() }

                    Toggle(ls.hapticCuesLabel, isOn: $vm.settings.hapticsEnabled)
                        .onChange(of: vm.settings.hapticsEnabled) { _, _ in vm.persistSettings() }
                    Toggle(isOn: $vm.settings.keepScreenAwake) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(ls.keepScreenAwakeLabel)
                            Text(ls.keepScreenAwakeHint)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .fixedSize(horizontal: false, vertical: true)
                                .thaiTextIfNeeded(ls.keepScreenAwakeHint, lineSpacing: 3)
                        }
                    }
                    .onChange(of: vm.settings.keepScreenAwake) { _, _ in vm.persistSettings() }
                    Toggle(ls.liveActivityLabel, isOn: $vm.settings.carPlayLiveActivityEnabled)
                        .onChange(of: vm.settings.carPlayLiveActivityEnabled) { _, _ in vm.persistSettings() }
                    Toggle(ls.autoCarProfileLabel, isOn: $vm.settings.autoCarAudioProfile)
                        .onChange(of: vm.settings.autoCarAudioProfile) { _, _ in
                            vm.persistSettings()
                            vm.audioRoute.syncAutoCarAudioProfileIfNeeded()
                        }
                    Toggle(ls.offlineFallbackLabel, isOn: $vm.settings.offlineFallbackEnabled)
                        .onChange(of: vm.settings.offlineFallbackEnabled) { _, _ in vm.persistSettings() }
                } header: {
                    Text(ls.iosSectionLabel)
                } footer: {
                    Text(ls.iosSectionFooter).thaiTextIfNeeded(ls.iosSectionFooter, lineSpacing: 3)
                }

                // Developer Diagnostics
                Section {
                    Toggle(ls.developerModeLabel, isOn: $vm.devSettings.enabled)
                        .onChange(of: vm.sessionConnection.devSettings.enabled) { _, _ in vm.persistDevSettings() }

                    if vm.sessionConnection.devSettings.enabled {
                        Toggle(ls.liveDiagnosticsHud, isOn: $vm.devSettings.showHud)
                            .onChange(of: vm.sessionConnection.devSettings.showHud) { _, _ in vm.persistDevSettings() }

                        Button {
                            showDevSettings = true
                        } label: {
                            HStack {
                                Label(ls.openDeveloperSettings, systemImage: "wrench.and.screwdriver")
                                Spacer()
                                if modifiedDevCount > 0 {
                                    KhuuPill(
                                        ls.modifiedCount(modifiedDevCount),
                                        foreground: KhuuTheme.warningText(colorScheme),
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
                    if vm.sessionConnection.capabilities?.devConfigEnabled == false {
                        Text(ls.serverDevConfigDisabledNote).thaiTextIfNeeded(ls.serverDevConfigDisabledNote, lineSpacing: 3)
                    }
                }
            }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button(copy.done) {
                        flushGlossaryPersist()
                        dismiss()
                    }
                    .fontWeight(.semibold)
                }
            }
            .onDisappear {
                flushGlossaryPersist()
            }
            .onChange(of: scenePhase) { _, newPhase in
                if newPhase == .background {
                    flushGlossaryPersist()
                }
            }
            .sheet(isPresented: $showDevSettings) {
                DevSettingsSheet(vm: vm)
            }
        }
    }

    private func scheduleGlossaryPersist() {
        hasPendingGlossarySave = true
        glossaryPersistTask?.cancel()
        glossaryPersistTask = Task {
            try? await Task.sleep(for: .milliseconds(500))
            guard !Task.isCancelled else { return }
            hasPendingGlossarySave = false
            vm.persistSettings()
        }
    }

    private func flushGlossaryPersist() {
        glossaryPersistTask?.cancel()
        glossaryPersistTask = nil
        if hasPendingGlossarySave {
            hasPendingGlossarySave = false
            vm.persistSettings()
        }
    }

    private func applyPreset(_ preset: LivePresetId) {
        vm.settings.liveModel = preset.liveModel
        if let tts = preset.liveTts {
            if isTtsAvailable(tts) {
                vm.settings.liveTts = tts
            } else {
                let fallback = vm.sessionConnection.capabilities?.defaultTts ?? .sonioxTtsRtV2
                if isTtsAvailable(fallback) {
                    vm.settings.liveTts = fallback
                }
            }
        }
        vm.persistSettings()
    }

    private var isManualTurnMode: Bool { vm.sessionConnection.liveMode == "manual" }

    private var canUseSimultaneousSpeech: Bool {
        effectiveModel.supportsSimultaneousSpeech && vm.settings.autoPlayAudio
    }

    private var showsSimultaneousPolishNotice: Bool {
        vm.settings.simultaneousSpeech
            && canUseSimultaneousSpeech
            && (effectiveModel == .sonioxGeminiPolish || vm.settings.liveTts == .gemini38Tts)
    }

    private var effectiveStt: LiveSttBackend {
        guard vm.settings.liveModel.supportsSttSelection else { return vm.settings.liveStt }
        if vm.settings.gatheringMode { return .sonioxSttRtV6 }
        guard let caps = vm.sessionConnection.capabilities, !caps.sttBackends.isEmpty else { return vm.settings.liveStt }
        if let current = caps.sttBackends.first(where: { $0.id == vm.settings.liveStt }), current.available {
            return vm.settings.liveStt
        }
        if let preferred = caps.sttBackends.first(where: { $0.id == caps.defaultStt && $0.available }) {
            return preferred.id
        }
        return caps.sttBackends.first(where: { $0.available })?.id ?? vm.settings.liveStt
    }

    private var isGatheringForcedStt: Bool {
        vm.settings.liveModel.supportsSttSelection && vm.settings.gatheringMode
    }

    private var isSavedSttFallback: Bool {
        guard vm.settings.liveModel.supportsSttSelection, !vm.settings.gatheringMode else { return false }
        return effectiveStt != vm.settings.liveStt
    }

    private var sttBuiltInValue: String {
        switch vm.settings.liveModel.providerForDisplay {
        case .soniox:
            return LiveSttBackend.sonioxSttRtV6.label
        default:
            return ls.sttBuiltInLabel
        }
    }

    private var sttHintText: String {
        if vm.settings.liveModel.supportsSttSelection {
            return ls.sttHints[effectiveStt] ?? ls.sttBuiltInHint
        }
        return ls.sttBuiltInHint
    }

    private var sonioxRequiredForCurrentSettings: Bool {
        let model = effectiveModel
        if model.providerForDisplay == .soniox { return true }
        if model.supportsSttSelection && effectiveStt == .sonioxSttRtV6 { return true }
        if model.supportsTtsSelection && vm.settings.liveTts == .sonioxTtsRtV2 { return true }
        return false
    }

    private func isSttAvailable(_ stt: LiveSttBackend) -> Bool {
        guard let caps = vm.sessionConnection.capabilities, !caps.sttBackends.isEmpty else { return true }
        return caps.sttBackends.first(where: { $0.id == stt })?.available ?? false
    }

    private func isModelAvailable(_ model: LiveModelId) -> Bool {
        if model == .appleOffline { return vm.settings.partnerLanguage != .et }
        guard let caps = vm.sessionConnection.capabilities, !caps.models.isEmpty else { return true }
        return caps.models.first(where: { $0.id == model })?.available ?? false
    }

    private var builtInVoiceLabel: String {
        switch vm.settings.liveModel {
        case .appleOffline:
            return ls.voiceAppleOfflineLabel
        case .geminiLiveTranslate:
            return ls.voiceGeminiLiveTranslateLabel
        case .geminiLive1, .geminiLive1Full, .geminiLiveDuplex1, .gemini4Live:
            return ls.voiceBuiltInLabel
        default:
            return ls.voiceBuiltInLabel
        }
    }

    private var builtInVoiceHint: String {
        switch vm.settings.liveModel {
        case .appleOffline:
            return ls.voiceAppleOfflineHint
        case .geminiLiveTranslate:
            return ls.voiceGeminiLiveTranslateHint
        case .geminiLive1, .geminiLive1Full, .geminiLiveDuplex1, .gemini4Live:
            return ls.voiceBuiltInHint
        default:
            return ls.voiceBuiltInHint
        }
    }

    private func appearanceLabel(_ pref: AppearancePref) -> String {
        switch pref {
        case .system: return copy.appearanceSystem
        case .light: return copy.light
        case .dark: return copy.dark
        }
    }

    private func isTtsAvailable(_ tts: LiveTtsBackend) -> Bool {
        guard let caps = vm.sessionConnection.capabilities, !caps.ttsBackends.isEmpty else { return true }
        return caps.ttsBackends.first(where: { $0.id == tts })?.available ?? false
    }

    private func providerLabel(for model: LiveModelId) -> String {
        switch model {
        case .sonioxStsV6, .sonioxGeminiPolish, .sonioxDirect: return "Soniox"
        case .geminiLiveTranslate, .geminiLive1, .geminiLive1Full, .geminiLiveDuplex1, .gemini4Live, .gemini4Helium, .gemini4Neon: return "Google Gemini"
        case .appleOffline: return "Apple On-Device"
        case .claudeHaiku55: return "Anthropic"
        case .gpt6LunaFast: return "OpenRouter"
        }
    }
}
