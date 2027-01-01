import KhuuCore
import SwiftUI

/// Primary Bangkok-first Text Translate hub screen (mirrors bangkok-client/src/app/translate).
public struct TextTranslateScreen: View {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @Bindable public var vm: BangkokTranslateViewModel
    public let appearance: AppearancePref
    public let onToggleAppearance: () -> Void
    public let onOpenServerSettings: () -> Void
    public let onOpenLiveSettings: () -> Void
    public var toastCenter: ToastCenter?

    @State private var showHistory: Bool = false
    @State private var showSettings: Bool = false
    @State private var showProfiles: Bool = false
    @State private var showStats: Bool = false
    @FocusState private var isComposerFocused: Bool

    public init(
        vm: BangkokTranslateViewModel,
        appearance: AppearancePref,
        onToggleAppearance: @escaping () -> Void,
        onOpenServerSettings: @escaping () -> Void,
        onOpenLiveSettings: @escaping () -> Void,
        toastCenter: ToastCenter? = nil
    ) {
        self.vm = vm
        self.appearance = appearance
        self.onToggleAppearance = onToggleAppearance
        self.onOpenServerSettings = onOpenServerSettings
        self.onOpenLiveSettings = onOpenLiveSettings
        self.toastCenter = toastCenter
    }

    private var copy: BangkokCopy {
        BangkokCopy.make(locale: vm.settingsStore.settings.locale)
    }

    private var isThaiInput: Bool {
        vm.direction == .thToEn
    }

    private var isThaiOutput: Bool {
        (vm.resultContext?.direction ?? vm.direction) == .enToTh
    }

    private var resultRecipientText: String {
        guard let ctx = vm.resultContext else { return "" }
        if ctx.partnerId == nil {
            return copy.translatedWithoutProfile
        }
        if !ctx.partnerName.isEmpty {
            return "\(copy.translatedForPrefix) \(ctx.partnerName)"
        }
        return copy.translatedForPreviousProfile
    }

    private var activeProfileSaveStatus: BangkokPersonalizationStore.PartnerSaveStatus {
        guard let partner = vm.activePartner else { return .idle }
        return vm.personalizationStore.partnerSaveStatus(for: partner.id)
    }

    public var body: some View {
        VStack(spacing: 0) {
            stickyHeader

            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    directionToggleButton
                    composerCard
                    speechStatusRow
                    partnerChipRow
                    partnerAlerts
                    customizeHeaderRow
                    if vm.settingsStore.settings.expandModifiers {
                        customizeCard
                    }
                    translatePrimaryButton
                    if !vm.translation.isEmpty || vm.isBusy || vm.errorMessage != nil {
                        resultCard
                    }
                }
                .frame(maxWidth: 520)
                .frame(maxWidth: .infinity)
                .padding(.horizontal, 18)
                .padding(.top, 14)
                .padding(.bottom, BangkokMetrics.hubDockBottomClearance)
            }
            .scrollDismissesKeyboard(.interactively)
        }
        .background(KhuuTheme.canvasBackground(colorScheme).ignoresSafeArea())
        .onChange(of: vm.promptStore.saveSuccessCount) { _, count in
            guard count > 0 else { return }
            toastCenter?.show(.init(
                id: "bangkok-prompt-saved",
                message: copy.promptTemplateSaved,
                tone: .success,
                placement: .top
            ))
        }
        .sheet(isPresented: $showHistory) {
            BangkokHistorySheet(
                vm: vm,
                copy: copy,
                onSelect: { item in
                    vm.loadHistoryItem(item)
                    showHistory = false
                }
            )
        }
        .sheet(isPresented: $showSettings) {
            BangkokSettingsSheet(
                vm: vm,
                copy: copy,
                onOpenProfiles: {
                    showSettings = false
                    Task { @MainActor in
                        try? await Task.sleep(for: .milliseconds(150))
                        showProfiles = true
                    }
                },
                onOpenServerSettings: {
                    showSettings = false
                    Task { @MainActor in
                        try? await Task.sleep(for: .milliseconds(150))
                        onOpenServerSettings()
                    }
                },
                onOpenLiveSettings: {
                    showSettings = false
                    Task { @MainActor in
                        try? await Task.sleep(for: .milliseconds(150))
                        onOpenLiveSettings()
                    }
                }
            )
        }
        .sheet(isPresented: $showProfiles) {
            BangkokProfilesSheet(
                personalization: vm.personalizationStore,
                settingsStore: vm.settingsStore,
                copy: copy,
                onTryProfile: { partnerId in
                    vm.tryProfile(partnerId: partnerId)
                    showProfiles = false
                }
            )
        }
        .sheet(isPresented: $showStats) {
            BangkokStatsSheet(
                store: vm.statsStore,
                copy: copy
            )
        }
    }

    // MARK: - Sticky Header

    private var stickyHeader: some View {
        HStack(spacing: 10) {
            BangkokBrandMark(size: 28)

            Text(copy.appTitle)
                .font(.system(size: 21, weight: .bold))
                .tracking(-0.4)
                .foregroundStyle(KhuuTheme.primaryText(colorScheme))

            BangkokStatusDot(
                online: vm.settingsStore.serverOnline,
                label: vm.settingsStore.serverOnline == true
                    ? copy.serverOnline
                    : (vm.settingsStore.serverOnline == false ? copy.serverOffline : copy.checkingServer)
            )

            Spacer()

            HStack(spacing: 2) {
                headerIconButton(
                    systemName: colorScheme == .dark ? "sun.max.fill" : "moon.fill",
                    label: copy.toggleThemeLabel,
                    action: onToggleAppearance
                )
                headerIconButton(
                    systemName: "chart.pie",
                    label: copy.statsLabel,
                    isActive: showStats,
                    action: { showStats = true }
                )
                headerIconButton(
                    systemName: "clock.arrow.circlepath",
                    label: copy.historyLabel,
                    isActive: showHistory,
                    action: {
                        showHistory = true
                        Task { await vm.fetchHistory() }
                    }
                )
                headerIconButton(
                    systemName: "gearshape",
                    label: copy.settingsLabel,
                    isActive: showSettings,
                    action: { showSettings = true }
                )
            }
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 10)
        .background(.ultraThinMaterial)
        .background(KhuuTheme.canvasBackground(colorScheme).opacity(0.68))
        .overlay(alignment: .bottom) {
            Rectangle()
                .fill(KhuuTheme.subtleBorder(colorScheme))
                .frame(height: 1)
        }
    }

    private func headerIconButton(
        systemName: String,
        label: String,
        isActive: Bool = false,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            Image(systemName: systemName)
                .font(.system(size: 16, weight: .medium))
                .foregroundStyle(
                    isActive ? KhuuTheme.sunsetAccentText(colorScheme) : KhuuTheme.mutedText(colorScheme)
                )
                .frame(width: 38, height: 38)
                .background(
                    isActive ? KhuuTheme.sunsetAccentGlow(colorScheme) : .clear,
                    in: Circle()
                )
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .frame(minWidth: 40, minHeight: 40)
        .accessibilityLabel(label)
    }

    // MARK: - Direction Pill

    private var directionToggleButton: some View {
        Button {
            vm.toggleDirection()
        } label: {
            HStack(spacing: 6) {
                Text(vm.direction.sourceLanguageLabel)
                    .font(KhuuFont.body(isThaiInput ? .th : .en, size: 14, weight: .semibold, relativeTo: .subheadline))
                    .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 9)
                    .background(KhuuTheme.surfaceBackground(colorScheme), in: Capsule())
                    .shadow(color: Color.black.opacity(colorScheme == .dark ? 0.35 : 0.07), radius: 3, y: 1)

                Image(systemName: "arrow.left.arrow.right")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(KhuuTheme.mutedText(colorScheme))
                    .frame(width: 32, height: 32)
                    .rotationEffect(.degrees(vm.direction == .thToEn ? 180 : 0))
                    .animation(reduceMotion ? nil : .easeInOut(duration: 0.22), value: vm.direction)

                Text(vm.direction.targetLanguageLabel)
                    .font(KhuuFont.body(isThaiInput ? .en : .th, size: 14, weight: .semibold, relativeTo: .subheadline))
                    .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 9)
            }
            .padding(4)
            .background(KhuuTheme.elevatedSurface(colorScheme), in: Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(copy.switchDirectionLabel): \(vm.direction.sourceLanguageLabel) to \(vm.direction.targetLanguageLabel)")
    }

    // MARK: - Composer Card

    private var composerCard: some View {
        VStack(spacing: 0) {
            ZStack(alignment: .topLeading) {
                if vm.inputText.isEmpty {
                    Text(vm.direction == .enToTh ? copy.placeholderEn : copy.placeholderTh)
                        .font(KhuuFont.body(isThaiInput ? .th : .en, size: 17, relativeTo: .body))
                        .foregroundStyle(KhuuTheme.mutedText(colorScheme).opacity(0.65))
                        .padding(.horizontal, 16)
                        .padding(.top, 18)
                        .allowsHitTesting(false)
                }

                TextEditor(text: $vm.inputText)
                    .font(KhuuFont.body(isThaiInput ? .th : .en, size: 17, relativeTo: .body))
                    .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                    .scrollContentBackground(.hidden)
                    .focused($isComposerFocused)
                    .frame(minHeight: 140, maxHeight: 280)
                    .padding(.horizontal, 12)
                    .padding(.top, 10)
                    .padding(.bottom, 4)
                    .thaiText(for: isThaiInput ? .th : .en, relativeTo: .body)
            }

            // In-card bottom toolbar
            HStack(spacing: 8) {
                Button {
                    showSettings = true
                } label: {
                    HStack(spacing: 6) {
                        Circle()
                            .fill(KhuuTheme.sunsetAccent(colorScheme))
                            .frame(width: 6, height: 6)
                        Text(vm.activeModelLabel)
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(KhuuTheme.mutedText(colorScheme))
                            .lineLimit(1)
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(KhuuTheme.elevatedSurface(colorScheme).opacity(0.6), in: Capsule())
                }
                .buttonStyle(.plain)

                Spacer()

                Button {
                    vm.toggleDictation()
                } label: {
                    Image(systemName: vm.dictation.isListening ? "waveform" : "mic.fill")
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(
                            vm.dictation.isListening
                                ? KhuuTheme.dangerText(colorScheme)
                                : KhuuTheme.mutedText(colorScheme)
                        )
                        .frame(width: 36, height: 36)
                        .background(
                            vm.dictation.isListening ? KhuuTheme.dangerGlow(colorScheme) : .clear,
                            in: Circle()
                        )
                }
                .buttonStyle(.plain)
                .accessibilityLabel(vm.dictation.isListening ? copy.stopListening : copy.startListening)

                if !vm.inputText.isEmpty {
                    Button {
                        vm.clear()
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 15, weight: .semibold))
                            .foregroundStyle(KhuuTheme.mutedText(colorScheme))
                            .frame(width: 36, height: 36)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(copy.clearText)
                } else {
                    Button {
                        vm.pasteFromClipboard()
                    } label: {
                        Image(systemName: "doc.on.clipboard")
                            .font(.system(size: 15, weight: .medium))
                            .foregroundStyle(KhuuTheme.mutedText(colorScheme))
                            .frame(width: 36, height: 36)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(copy.pasteText)
                }
            }
            .padding(.horizontal, 10)
            .padding(.bottom, 10)
        }
        .bangkokCard(highlighted: isComposerFocused)
    }

    @ViewBuilder
    private var speechStatusRow: some View {
        if let err = vm.dictation.errorMessage {
            Text(err)
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(KhuuTheme.dangerText(colorScheme))
                .padding(.horizontal, 6)
        } else if vm.dictation.isListening {
            Text(copy.speechListening)
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(KhuuTheme.sunsetAccentText(colorScheme))
                .padding(.horizontal, 6)
        }
    }

    // MARK: - Partner Chip Bar

    private var partnerChipRow: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                BangkokChip(
                    copy.anyone,
                    isActive: vm.activePartnerId == nil || vm.activePartnerId == bangkokAnyonePartnerId
                ) {
                    vm.selectPartner(bangkokAnyonePartnerId)
                }

                ForEach(vm.personalizationStore.partners) { partner in
                    BangkokChip(
                        partner.name,
                        isActive: vm.activePartner?.id == partner.id
                    ) {
                        vm.selectPartner(partner.id)
                    }
                }

                BangkokChip(
                    vm.personalizationStore.partners.isEmpty ? copy.addPerson : "",
                    isActive: false,
                    leadingSystemImage: "plus"
                ) {
                    showProfiles = true
                }
                .accessibilityLabel(copy.manageProfiles)
            }
            .padding(.horizontal, 2)
        }
    }

    @ViewBuilder
    private var partnerAlerts: some View {
        if vm.personalizationStore.partnersLoadState == .loading {
            Text(copy.loadingProfiles)
                .font(.system(size: 12))
                .foregroundStyle(KhuuTheme.mutedText(colorScheme))
                .padding(.horizontal, 6)
        } else if vm.personalizationStore.partnersLoadState == .error || vm.profileUnavailable {
            KhuuAlertBanner(
                tone: .error,
                message: vm.profileUnavailable ? copy.profileUnavailable : copy.loadFailed,
                actions: [.init(copy.retry) {
                    Task { await vm.personalizationStore.loadPartners() }
                }]
            )
        }

        if activeProfileSaveStatus == .saving || activeProfileSaveStatus == .failed,
           let partner = vm.activePartner {
            HStack(spacing: 8) {
                Text(activeProfileSaveStatus == .failed ? copy.saveFailed : copy.saving)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(
                        activeProfileSaveStatus == .failed
                            ? KhuuTheme.dangerText(colorScheme)
                            : KhuuTheme.mutedText(colorScheme)
                    )
                if activeProfileSaveStatus == .failed {
                    Button(copy.retry) {
                        vm.personalizationStore.retryPartnerSave(partnerId: partner.id)
                    }
                    .buttonStyle(BangkokSecondaryButtonStyle())
                }
            }
            .padding(.horizontal, 6)
        }
    }

    // MARK: - Customize Drawer

    private var customizeHeaderRow: some View {
        let isExpanded = vm.settingsStore.settings.expandModifiers
        return HStack {
            Button {
                vm.settingsStore.setExpandModifiers(!isExpanded)
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "chevron.right")
                        .font(.system(size: 11, weight: .bold))
                        .rotationEffect(.degrees(isExpanded ? 90 : 0))
                    Text(copy.customizeLabel)
                        .font(.system(size: 13, weight: .medium))
                    if vm.hasTranslationOptions && !isExpanded {
                        Circle()
                            .fill(KhuuTheme.sunsetAccent(colorScheme))
                            .frame(width: 6, height: 6)
                    }
                }
                .foregroundStyle(
                    (isExpanded || vm.hasTranslationOptions)
                        ? KhuuTheme.sunsetAccentText(colorScheme)
                        : KhuuTheme.secondaryText(colorScheme)
                )
                .padding(.vertical, 6)
                .padding(.horizontal, 4)
            }
            .buttonStyle(.plain)

            Spacer()

            if !isExpanded && !vm.messageOptions.modifiers.isEmpty {
                HStack(spacing: 6) {
                    Text(vm.messageOptions.modifiers)
                        .font(.system(size: 12))
                        .foregroundStyle(KhuuTheme.sunsetAccentText(colorScheme).opacity(0.8))
                        .lineLimit(1)
                    Button {
                        vm.setModifiers("")
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(KhuuTheme.mutedText(colorScheme))
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(copy.clearText)
                }
            }
        }
    }

    private var customizeCard: some View {
        VStack(alignment: .leading, spacing: 14) {
            if vm.needsProfile {
                Button {
                    showProfiles = true
                } label: {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(copy.addProfileNudgeTitle)
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(KhuuTheme.sunsetAccentText(colorScheme))
                        Text(copy.addProfileNudgeBody)
                            .font(.system(size: 12))
                            .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(12)
                    .background(KhuuTheme.sunsetAccentGlow(colorScheme), in: RoundedRectangle(cornerRadius: 12))
                    .overlay(
                        RoundedRectangle(cornerRadius: 12)
                            .stroke(KhuuTheme.sunsetAccent(colorScheme).opacity(0.3), lineWidth: 1)
                    )
                }
                .buttonStyle(.plain)
            } else if vm.activePartner == nil {
                Text(copy.adHocNote)
                    .font(.system(size: 12))
                    .foregroundStyle(KhuuTheme.mutedText(colorScheme))
            }

            Text(copy.customizeMessageHint)
                .font(.system(size: 12))
                .foregroundStyle(KhuuTheme.secondaryText(colorScheme))

            if let partner = vm.activePartner {
                Button {
                    showProfiles = true
                } label: {
                    Text("\(copy.manageProfiles) · \(partner.name)")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(KhuuTheme.sunsetAccentText(colorScheme))
                }
                .buttonStyle(.plain)
            }

            LazyVGrid(columns: [GridItem(.flexible()), GridItem(.flexible())], spacing: 10) {
                labeledPicker(
                    copy.moodLabel,
                    selection: Binding(get: { vm.messageOptions.mood }, set: { vm.setMood($0) }),
                    options: BangkokMood.allCases.map { ($0.rawValue, copy.moodLabel($0)) }
                )

                if vm.activePartner == nil {
                    labeledPicker(
                        copy.relationshipLabel,
                        selection: Binding(get: { vm.messageOptions.relationship }, set: { vm.setRelationship($0) }),
                        options: BangkokRelationship.allCases.map { ($0.rawValue, copy.relationshipLabel($0)) }
                    )
                    labeledPicker(
                        copy.listenerAgeLabel,
                        selection: Binding(get: { vm.messageOptions.listenerAge }, set: { vm.setListenerAge($0) }),
                        options: BangkokListenerAge.allCases.map { ($0.rawValue, copy.ageLabel($0)) }
                    )
                }
            }

            VStack(alignment: .leading, spacing: 6) {
                Text(copy.contextLabel)
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                TextField(
                    copy.contextPlaceholder,
                    text: Binding(get: { vm.messageOptions.context }, set: { vm.setContext($0) })
                )
                .font(.system(size: 14))
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .bangkokField()
            }

            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Text(copy.modifiersLabel)
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                    Spacer()
                    if !vm.messageOptions.modifiers.isEmpty {
                        Button(copy.clearText) {
                            vm.setModifiers("")
                        }
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(KhuuTheme.mutedText(colorScheme))
                        .buttonStyle(.plain)
                    }
                }
                TextField(
                    copy.modifiersPlaceholder,
                    text: Binding(get: { vm.messageOptions.modifiers }, set: { vm.setModifiers($0) })
                )
                .font(.system(size: 14))
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .bangkokField()

                FlowLayout(spacing: 6, alignment: .leading) {
                    ForEach(BangkokQuickModifier.allCases) { mod in
                        BangkokChip(
                            copy.quickModifierLabel(mod),
                            isActive: vm.isQuickModifierActive(mod)
                        ) {
                            vm.toggleQuickModifier(mod)
                        }
                    }
                }
            }

            if vm.hasMessageOverrides {
                HStack(spacing: 8) {
                    Button {
                        Task { await vm.saveMessageDefaults() }
                    } label: {
                        Text(vm.savingMessageDefaults ? copy.saving : copy.saveMessageDefaults)
                    }
                    .buttonStyle(BangkokSecondaryButtonStyle())
                    .disabled(vm.savingMessageDefaults || vm.profileUnavailable)

                    Button(copy.resetMessageOptions) {
                        vm.resetMessageOptions()
                    }
                    .buttonStyle(BangkokSecondaryButtonStyle())
                }
                .padding(.top, 4)
            }

            if vm.activePartner == nil && vm.settingsStore.persistenceWarning {
                Text(copy.accountDefaultsSaveFailed)
                    .font(.system(size: 12))
                    .foregroundStyle(KhuuTheme.dangerText(colorScheme))
            }
            if vm.messageDefaultsSaved {
                Text(copy.savedMessageDefaults)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(KhuuTheme.successText(colorScheme))
            }
        }
        .padding(16)
        .bangkokCard()
    }

    private func labeledPicker(
        _ title: String,
        selection: Binding<String>,
        options: [(String, String)]
    ) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(title)
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
            Picker(title, selection: selection) {
                ForEach(options, id: \.0) { value, label in
                    Text(label).tag(value)
                }
            }
            .pickerStyle(.menu)
            .tint(KhuuTheme.primaryText(colorScheme))
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .bangkokField()
        }
    }

    // MARK: - Primary Translate CTA

    private var translatePrimaryButton: some View {
        let disabled = vm.inputText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || vm.profileUnavailable
            || vm.preparingTranslation

        return Button {
            isComposerFocused = false
            Task { await vm.performTranslation() }
        } label: {
            HStack(spacing: 8) {
                if vm.isBusy {
                    ProgressView()
                        .controlSize(.small)
                        .tint(KhuuTheme.sunsetAccentInk(colorScheme))
                    Text(vm.preparingTranslation ? copy.savingProfileBeforeTranslation : copy.translatingBtn)
                } else {
                    Image(systemName: "paperplane.fill")
                        .font(.system(size: 14, weight: .semibold))
                    Text(copy.translateBtn)
                }
            }
        }
        .buttonStyle(BangkokPrimaryButtonStyle())
        .disabled(disabled)
    }

    // MARK: - Result Card

    private var resultCard: some View {
        VStack(spacing: 0) {
            if vm.awaitingResult {
                BangkokIndeterminateProgressLine()
            }

            VStack(alignment: .leading, spacing: 10) {
                if vm.isBusy && vm.translation.isEmpty {
                    HStack(spacing: 8) {
                        PulsingDot(color: KhuuTheme.sunsetAccent(colorScheme), size: 8)
                        PulsingDot(color: KhuuTheme.sunsetAccent(colorScheme).opacity(0.75), size: 8)
                        PulsingDot(color: KhuuTheme.sunsetAccent(colorScheme).opacity(0.5), size: 8)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 28)
                } else if !vm.translation.isEmpty {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack(alignment: .top) {
                            VStack(alignment: .leading, spacing: 2) {
                                BangkokEyebrow((vm.resultContext?.direction ?? vm.direction).targetLanguageLabel)
                                Text(resultRecipientText)
                                    .font(.system(size: 12))
                                    .foregroundStyle(KhuuTheme.mutedText(colorScheme))
                                    .lineLimit(1)
                            }
                            Spacer()
                            HStack(spacing: 2) {
                                Button {
                                    vm.toggleSpeak()
                                } label: {
                                    Image(systemName: vm.speech.speaking ? "stop.fill" : "speaker.wave.2")
                                        .font(.system(size: 16, weight: .medium))
                                        .foregroundStyle(
                                            vm.speech.speaking
                                                ? KhuuTheme.sunsetAccentText(colorScheme)
                                                : KhuuTheme.mutedText(colorScheme)
                                        )
                                        .frame(width: 36, height: 36)
                                }
                                .buttonStyle(.plain)
                                .disabled(vm.isBusy)
                                .accessibilityLabel(vm.speech.speaking ? copy.stopSpeaking : copy.listenTranslation)

                                Button {
                                    vm.copyTranslation()
                                } label: {
                                    Image(systemName: vm.copied ? "checkmark" : "doc.on.doc")
                                        .font(.system(size: 16, weight: .medium))
                                        .foregroundStyle(
                                            vm.copied
                                                ? KhuuTheme.successText(colorScheme)
                                                : KhuuTheme.mutedText(colorScheme)
                                        )
                                        .frame(width: 36, height: 36)
                                }
                                .buttonStyle(.plain)
                                .disabled(vm.isBusy)
                                .accessibilityLabel(vm.copied ? copy.copied : copy.copy)
                            }
                        }

                        if vm.resultIsStale {
                            Text(copy.resultSettingsChanged)
                                .font(.system(size: 12))
                                .foregroundStyle(KhuuTheme.mutedText(colorScheme))
                        }

                        if let err = vm.errorMessage {
                            Text(err)
                                .font(.system(size: 13))
                                .foregroundStyle(KhuuTheme.dangerText(colorScheme))
                        }

                        Text(vm.translation)
                            .font(KhuuFont.body(isThaiOutput ? .th : .en, size: 22, weight: .semibold, relativeTo: .title2))
                            .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                            .textSelection(.enabled)
                            .thaiTextIfNeeded(vm.translation, lineSpacing: 8, relativeTo: .title2)

                        if !vm.pronunciation.isEmpty {
                            Text(vm.pronunciation)
                                .font(.system(size: 14, weight: .regular))
                                .italic()
                                .foregroundStyle(KhuuTheme.sunsetAccentText(colorScheme))
                                .textSelection(.enabled)
                        }

                        if !vm.backTranslation.isEmpty {
                            Divider()
                                .overlay(KhuuTheme.subtleBorder(colorScheme))
                                .padding(.top, 4)

                            VStack(alignment: .leading, spacing: 4) {
                                BangkokEyebrow(copy.backTranslation)
                                Text(vm.backTranslation)
                                    .font(.system(size: 14))
                                    .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                                    .textSelection(.enabled)
                                    .thaiTextIfNeeded(vm.backTranslation, lineSpacing: 4, relativeTo: .subheadline)
                            }
                        }

                        if !vm.usedModel.isEmpty {
                            HStack(spacing: 6) {
                                Circle()
                                    .fill(KhuuTheme.sunsetAccent(colorScheme))
                                    .frame(width: 6, height: 6)
                                Text(vm.usedModelLabel)
                                    .font(.system(size: 12))
                                    .foregroundStyle(KhuuTheme.mutedText(colorScheme))
                            }
                            .padding(.top, 4)
                        }
                    }
                    .opacity(vm.awaitingResult ? 0.5 : 1.0)
                    .animation(reduceMotion ? nil : .easeInOut(duration: 0.25), value: vm.awaitingResult)
                } else if let err = vm.errorMessage {
                    Text(err)
                        .font(.system(size: 14))
                        .foregroundStyle(KhuuTheme.dangerText(colorScheme))
                }
            }
            .padding(20)
        }
        .clipShape(RoundedRectangle(cornerRadius: BangkokMetrics.cardRadius, style: .continuous))
        .bangkokCard()
    }
}
