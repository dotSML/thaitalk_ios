import KhuuCore
import SwiftUI

/// Bangkok Text Translate settings: interface language, 38-model pickers, reasoning/tokens,
/// personalization link, admin prompt template editor + version history, and server link.
public struct BangkokSettingsSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme

    @Bindable public var vm: BangkokTranslateViewModel
    public let copy: BangkokCopy
    public let onOpenProfiles: () -> Void
    public let onOpenServerSettings: () -> Void
    public let onOpenLiveSettings: () -> Void

    @State private var showPrimaryModelPicker = false
    @State private var showBackModelPicker = false
    @State private var maxTokensDraft: String = ""

    public init(
        vm: BangkokTranslateViewModel,
        copy: BangkokCopy,
        onOpenProfiles: @escaping () -> Void,
        onOpenServerSettings: @escaping () -> Void,
        onOpenLiveSettings: @escaping () -> Void
    ) {
        self.vm = vm
        self.copy = copy
        self.onOpenProfiles = onOpenProfiles
        self.onOpenServerSettings = onOpenServerSettings
        self.onOpenLiveSettings = onOpenLiveSettings
    }

    private var appVersion: String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "—"
    }

    private var modelId: String { vm.settingsStore.settings.model }
    private var backModelId: String { vm.settingsStore.settings.backTranslationModel }

    public var body: some View {
        NavigationStack {
            Form {
                interfaceSection
                modelsSection
                personalizationSection
                if vm.settingsStore.isAdmin {
                    adminPromptsSection
                }
                connectionsSection
                versionFooterSection
            }
            .navigationTitle(copy.settingsLabel)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button(copy.closeLabel) { dismiss() }
                }
            }
            .onAppear {
                maxTokensDraft = vm.settingsStore.settings.maxOutputTokens.map(String.init) ?? ""
                if vm.settingsStore.isAdmin && !vm.promptStore.loaded && !vm.promptStore.loading {
                    Task { await vm.promptStore.load() }
                }
            }
            .sheet(isPresented: $showPrimaryModelPicker) {
                BangkokModelPickerSheet(
                    title: copy.primaryModelLabel,
                    searchPlaceholder: copy.searchModelsPlaceholder,
                    closeLabel: copy.closeLabel,
                    selectedId: modelId,
                    onSelect: { id in
                        vm.settingsStore.setModel(id)
                        showPrimaryModelPicker = false
                    }
                )
            }
            .sheet(isPresented: $showBackModelPicker) {
                BangkokModelPickerSheet(
                    title: copy.backTranslationModelLabel,
                    searchPlaceholder: copy.searchModelsPlaceholder,
                    closeLabel: copy.closeLabel,
                    selectedId: backModelId,
                    onSelect: { id in
                        vm.settingsStore.setBackTranslationModel(id)
                        showBackModelPicker = false
                    }
                )
            }
        }
    }

    private var interfaceSection: some View {
        Section(copy.interfaceLanguageLabel) {
            Picker(
                copy.interfaceLanguageLabel,
                selection: Binding(
                    get: { vm.settingsStore.settings.locale },
                    set: { vm.settingsStore.setLocale($0) }
                )
            ) {
                Text("English").tag("en")
                Text("ไทย (Thai)").tag("th")
            }
            .pickerStyle(.segmented)
        }
    }

    private var modelsSection: some View {
        Section(copy.primaryModelLabel) {
            Button {
                showPrimaryModelPicker = true
            } label: {
                HStack {
                    Text(BangkokTranslationModelCatalog.formatModelName(modelId))
                        .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                    Spacer()
                    Image(systemName: "chevron.right")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(KhuuTheme.mutedText(colorScheme))
                }
            }

            if BangkokTranslationModelCatalog.isReasoningModel(modelId) {
                let choices = BangkokTranslationModelCatalog.reasoningEffortValues(for: modelId)
                let current = BangkokTranslationModelCatalog.normalizeReasoningEffort(
                    for: modelId,
                    effort: vm.settingsStore.settings.reasoningEffort
                )
                Picker(
                    copy.reasoningEffortLabel,
                    selection: Binding(
                        get: { current },
                        set: { vm.settingsStore.setReasoningEffort($0) }
                    )
                ) {
                    ForEach(choices, id: \.self) { effort in
                        Text(copy.reasoningEffortLabel(effort)).tag(effort)
                    }
                }
            }

            if BangkokTranslationModelCatalog.supportsMaxOutputTokens(modelId) {
                VStack(alignment: .leading, spacing: 4) {
                    Text(copy.maxOutputTokensLabel)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                    TextField(copy.maxOutputTokensPlaceholder, text: $maxTokensDraft)
                        .keyboardType(.numberPad)
                        .onChange(of: maxTokensDraft) { _, newValue in
                            let parsed = BangkokTranslationModelCatalog.normalizeMaxOutputTokens(fromString: newValue)
                            vm.settingsStore.setMaxOutputTokens(parsed)
                        }
                    Text(copy.maxOutputTokensHint)
                        .font(.caption2)
                        .foregroundStyle(KhuuTheme.mutedText(colorScheme))
                }
            }

            Button {
                showBackModelPicker = true
            } label: {
                VStack(alignment: .leading, spacing: 3) {
                    Text(copy.backTranslationModelLabel)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                    HStack {
                        Text(BangkokTranslationModelCatalog.formatModelName(backModelId))
                            .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                        Spacer()
                        Image(systemName: "chevron.right")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(KhuuTheme.mutedText(colorScheme))
                    }
                }
            }
            Text(copy.backTranslationModelHint)
                .font(.caption2)
                .foregroundStyle(KhuuTheme.mutedText(colorScheme))
        }
    }

    private var personalizationSection: some View {
        Section(copy.personalizationEyebrow) {
            HStack {
                let count = vm.personalizationStore.partners.count
                Text(
                    vm.personalizationStore.partnersLoadState == .error
                        ? copy.loadFailed
                        : (count == 0
                            ? copy.personalizationStatusNone
                            : String(format: copy.personalizationStatusCount, count))
                )
                .font(.subheadline)
                .foregroundStyle(
                    vm.personalizationStore.partnersLoadState == .error
                        ? KhuuTheme.dangerText(colorScheme)
                        : KhuuTheme.primaryText(colorScheme)
                )
                Spacer()
                Button(copy.manageProfiles, action: onOpenProfiles)
                    .buttonStyle(.bordered)
                    .tint(KhuuTheme.sunsetAccent(colorScheme))
            }
        }
    }

    private var adminPromptsSection: some View {
        Section(copy.promptTemplateLabel) {
            Text(copy.promptTemplateHint)
                .font(.caption)
                .foregroundStyle(KhuuTheme.mutedText(colorScheme))

            if vm.promptStore.loading && !vm.promptStore.loaded {
                ProgressView(copy.promptTemplateLoading)
            } else if vm.promptStore.loadFailed && !vm.promptStore.loaded {
                Text(copy.promptTemplateLoadFailed)
                    .foregroundStyle(KhuuTheme.dangerText(colorScheme))
                Button(copy.retry) {
                    Task { await vm.promptStore.load() }
                }
            } else {
                Picker(
                    copy.promptTemplateLabel,
                    selection: Binding(
                        get: { vm.promptStore.selectedPromptKey },
                        set: { vm.promptStore.selectPromptKey($0) }
                    )
                ) {
                    ForEach(vm.promptStore.promptKeys, id: \.self) { key in
                        Text(copy.promptOptionLabel(key, entry: vm.promptStore.catalogEntry(for: key)))
                            .tag(key)
                    }
                }

                if vm.promptStore.versionsLoading {
                    Text(copy.promptTemplateVersionsLoading)
                        .font(.caption)
                        .foregroundStyle(KhuuTheme.mutedText(colorScheme))
                } else if vm.promptStore.versionsLoadFailed {
                    Text(copy.promptTemplateVersionsLoadFailed)
                        .font(.caption)
                        .foregroundStyle(KhuuTheme.dangerText(colorScheme))
                } else if !vm.promptStore.versions.isEmpty {
                    Menu(copy.promptTemplateLoadVersionLabel) {
                        ForEach(vm.promptStore.versions) { version in
                            Button("Version \(version.versionNumber) (\(version.createdAt.prefix(10)))") {
                                vm.promptStore.updateActiveTemplate(version.promptText)
                            }
                        }
                    }
                } else {
                    Text(copy.promptTemplateNoVersions)
                        .font(.caption)
                        .foregroundStyle(KhuuTheme.mutedText(colorScheme))
                }

                TextEditor(
                    text: Binding(
                        get: { vm.promptStore.activeTemplate },
                        set: { vm.promptStore.updateActiveTemplate($0) }
                    )
                )
                .font(.system(size: 13, design: .monospaced))
                .frame(minHeight: 160)

                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        let hash = vm.promptStore.versionHash.prefix(12)
                        Text("\(copy.promptTemplateVersion): \(hash.isEmpty ? "…" : String(hash))")
                            .font(.caption2)
                            .foregroundStyle(KhuuTheme.mutedText(colorScheme))
                        Text("\(vm.promptStore.activeTemplate.count)/\(bangkokMaxPromptTemplateLength)")
                            .font(.caption2)
                            .foregroundStyle(
                                vm.promptStore.activeTemplate.count > Int(Double(bangkokMaxPromptTemplateLength) * 0.9)
                                    ? KhuuTheme.dangerText(colorScheme)
                                    : KhuuTheme.mutedText(colorScheme)
                            )
                        if vm.promptStore.saveFailed {
                            Text(copy.promptTemplateSaveFailed)
                                .font(.caption2)
                                .foregroundStyle(KhuuTheme.dangerText(colorScheme))
                        } else if vm.promptStore.activeTemplateDirty {
                            Text(copy.promptTemplateUnsaved)
                                .font(.caption2)
                                .foregroundStyle(KhuuTheme.sunsetAccentText(colorScheme))
                        }
                    }
                    Spacer()
                    Button {
                        Task { _ = await vm.promptStore.saveActiveTemplate() }
                    } label: {
                        Text(vm.promptStore.saving ? copy.promptTemplateSaving : copy.promptTemplateSaveAction)
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(KhuuTheme.sunsetAccent(colorScheme))
                    .foregroundStyle(KhuuTheme.sunsetAccentInk(colorScheme))
                    .disabled(!vm.promptStore.activeTemplateDirty || vm.promptStore.saving)
                }
            }
        }
    }

    private var connectionsSection: some View {
        Section {
            Button(action: onOpenServerSettings) {
                Label(copy.serverAndAuthLabel, systemImage: "lock.shield")
            }
            Button(action: onOpenLiveSettings) {
                Label(copy.liveSettingsLabel, systemImage: "slider.horizontal.3")
            }
        }
    }

    private var versionFooterSection: some View {
        Section {
            HStack {
                Text("Khuu v\(appVersion)")
                Spacer()
                Text("Bangkok API v\(vm.settingsStore.serverVersion ?? "…")")
            }
            .font(.caption2)
            .foregroundStyle(KhuuTheme.mutedText(colorScheme))
        }
    }
}

private struct BangkokModelPickerSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme

    let title: String
    let searchPlaceholder: String
    let closeLabel: String
    let selectedId: String
    let onSelect: (String) -> Void

    @State private var query: String = ""

    private var filteredOptions: [BangkokTranslationModelOption] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !trimmed.isEmpty else { return BangkokTranslationModelCatalog.options }
        return BangkokTranslationModelCatalog.options.filter {
            $0.label.lowercased().contains(trimmed) || $0.id.lowercased().contains(trimmed)
        }
    }

    var body: some View {
        NavigationStack {
            List(filteredOptions) { option in
                Button {
                    onSelect(option.id)
                } label: {
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(option.label)
                                .font(.body.weight(option.id == selectedId ? .semibold : .regular))
                                .foregroundStyle(
                                    option.id == selectedId
                                        ? KhuuTheme.sunsetAccentText(colorScheme)
                                        : KhuuTheme.primaryText(colorScheme)
                                )
                            Text(option.id)
                                .font(.caption2.monospaced())
                                .foregroundStyle(KhuuTheme.mutedText(colorScheme))
                                .lineLimit(1)
                        }
                        Spacer()
                        if option.id == selectedId {
                            Image(systemName: "checkmark")
                                .font(.subheadline.weight(.bold))
                                .foregroundStyle(KhuuTheme.sunsetAccentText(colorScheme))
                        }
                    }
                }
            }
            .searchable(text: $query, prompt: searchPlaceholder)
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button(closeLabel) { dismiss() }
                }
            }
        }
    }
}
