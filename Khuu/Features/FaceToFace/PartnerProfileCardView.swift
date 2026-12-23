import KhuuCore
import SwiftUI

/// In-pane localized speaker configuration overlay (rotates with its pane).
public struct PartnerProfileCardView: View {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.scenePhase) private var scenePhase

    public let lang: LanguageCode
    public let copy: PaneCopy
    public let isBottomPane: Bool
    public let isHorizontalSplit: Bool
    public let partnerLanguage: PartnerLanguage
    @Binding public var speakerName: String
    @Binding public var speakerGender: SpeakerGender
    @Binding public var autoPlayAudio: Bool
    @Binding public var appearance: AppearancePref
    @Binding public var speakerMemory: SpeakerMemory
    @Binding public var partnerProfile: PartnerProfile
    public let supportsToneAndMemory: Bool

    public let onChangePartnerLanguage: (PartnerLanguage) -> Void
    public let onSwapGenders: () -> Void
    public let onSwapSides: () -> Void
    public let onOpenLiveSettings: () -> Void
    /// Preferred voice-output toggle path (ConversationViewModel.toggleVoiceOutput) so turning
    /// voice off flushes live playback and stops any active replay. Falls back to the binding +
    /// persistence callback when the owner has not wired this hook yet.
    public let onToggleVoiceOutput: (() -> Void)?
    public let onPersistSettings: () -> Void
    public let onPersistMemory: () -> Void
    public let onClose: () -> Void

    @State private var newWordDraft: String = ""
    @State private var customGlossaryDraft: String = ""
    @State private var confirmResetMemory: Bool = false
    @State private var namePersistTask: Task<Void, Never>?
    @State private var resetConfirmTask: Task<Void, Never>?
    @State private var hasUnpersistedNameChange: Bool = false
    @FocusState private var isGlossaryFocused: Bool

    public init(
        lang: LanguageCode,
        copy: PaneCopy,
        isBottomPane: Bool,
        isHorizontalSplit: Bool,
        partnerLanguage: PartnerLanguage,
        speakerName: Binding<String>,
        speakerGender: Binding<SpeakerGender>,
        autoPlayAudio: Binding<Bool>,
        appearance: Binding<AppearancePref>,
        speakerMemory: Binding<SpeakerMemory>,
        partnerProfile: Binding<PartnerProfile>,
        onChangePartnerLanguage: @escaping (PartnerLanguage) -> Void,
        onSwapGenders: @escaping () -> Void,
        onSwapSides: @escaping () -> Void,
        onOpenLiveSettings: @escaping () -> Void,
        onToggleVoiceOutput: (() -> Void)? = nil,
        onPersistSettings: @escaping () -> Void,
        onPersistMemory: @escaping () -> Void,
        onClose: @escaping () -> Void,
        supportsToneAndMemory: Bool = true
    ) {
        self.lang = lang
        self.copy = copy
        self.isBottomPane = isBottomPane
        self.isHorizontalSplit = isHorizontalSplit
        self.partnerLanguage = partnerLanguage
        self._speakerName = speakerName
        self._speakerGender = speakerGender
        self._autoPlayAudio = autoPlayAudio
        self._appearance = appearance
        self._speakerMemory = speakerMemory
        self._partnerProfile = partnerProfile
        self.onChangePartnerLanguage = onChangePartnerLanguage
        self.onSwapGenders = onSwapGenders
        self.onSwapSides = onSwapSides
        self.onOpenLiveSettings = onOpenLiveSettings
        self.onToggleVoiceOutput = onToggleVoiceOutput
        self.onPersistSettings = onPersistSettings
        self.onPersistMemory = onPersistMemory
        self.onClose = onClose
        self.supportsToneAndMemory = supportsToneAndMemory
    }

    private var accentText: Color { KhuuTheme.accentText(for: lang, colorScheme) }
    private var accentFill: Color { KhuuTheme.accentFill(for: lang, colorScheme) }

    private func languageName(_ code: LanguageCode) -> String {
        PaneCopy.make(pane: code, partner: partnerLanguage).langFull
    }

    public var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                // Header
                HStack {
                    HStack(spacing: 8) {
                        Circle()
                            .fill(accentFill)
                            .frame(width: 10, height: 10)
                            .accessibilityHidden(true)
                        Text(copy.langFull)
                            .font(.subheadline.weight(.bold))
                            .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                            .thaiText(for: lang, lineSpacing: 3, relativeTo: .subheadline)
                    }
                    Spacer()
                    Button {
                        flushPendingNamePersist()
                        commitGlossaryDraft(forcePersist: true)
                        onClose()
                    } label: {
                        Text(copy.done)
                            .font(.caption.weight(.bold))
                            .foregroundStyle(.white)
                            .lineLimit(1)
                            .minimumScaleFactor(0.8)
                            .padding(.horizontal, 14)
                            .frame(minHeight: 44)
                            .background(accentFill, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(copy.done)
                }

                if !supportsToneAndMemory {
                    Text(copy.toneAndMemoryUnsupportedNotice)
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(KhuuTheme.warningText(colorScheme))
                        .fixedSize(horizontal: false, vertical: true)
                        .thaiText(for: lang, lineSpacing: 2, relativeTo: .caption2)
                }

                // Name (debounced persistence so typing never spams UserDefaults/WebSocket)
                VStack(alignment: .leading, spacing: 5) {
                    Text(copy.nameLabel)
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                        .thaiText(for: lang, lineSpacing: 2, relativeTo: .caption2)
                    TextField(copy.namePlaceholder, text: $speakerName)
                        .font(.subheadline.weight(.medium))
                        .accessibilityLabel(copy.nameLabel)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 9)
                        .background(KhuuTheme.elevatedSurface(colorScheme), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .onChange(of: speakerName) { _, _ in
                            scheduleDebouncedNamePersist()
                        }
                }

                // Gender + Swap Genders
                VStack(alignment: .leading, spacing: 6) {
                    HStack {
                        Text(copy.genderLabel)
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                            .thaiText(for: lang, lineSpacing: 2, relativeTo: .caption2)
                        Spacer()
                        Button(copy.swapGenders, action: onSwapGenders)
                            .font(.caption2.weight(.bold))
                            .foregroundStyle(accentText)
                            .frame(minHeight: 44)
                            .contentShape(Rectangle())
                            .buttonStyle(.plain)
                    }

                    Picker(copy.genderLabel, selection: $speakerGender) {
                        ForEach(SpeakerGender.allCases) { g in
                            Text(g.shortLabel(for: lang)).tag(g)
                        }
                    }
                    .pickerStyle(.segmented)
                    .onChange(of: speakerGender) { _, _ in onPersistSettings() }
                }

                // Structured Thai register/particle profile (persisted in LocalPersistence)
                if lang == .th {
                    VStack(alignment: .leading, spacing: 6) {
                        Text(copy.thaiSpeechProfileTitle)
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                            .thaiText(for: lang, lineSpacing: 2, relativeTo: .caption2)
                        relationshipPresetSection
                            .disabled(!supportsToneAndMemory)
                            .opacity(supportsToneAndMemory ? 1.0 : 0.55)
                        Picker(copy.registerLabel, selection: $partnerProfile.register) {
                            Text(copy.registerPolite).tag(ThaiSpeechRegister.polite)
                            Text(copy.registerCasual).tag(ThaiSpeechRegister.casual)
                            Text(copy.registerFormal).tag(ThaiSpeechRegister.formal)
                        }
                        .pickerStyle(.segmented)
                        .disabled(!supportsToneAndMemory)
                        .opacity(supportsToneAndMemory ? 1.0 : 0.55)
                        .onChange(of: partnerProfile.register) { _, _ in onPersistSettings() }

                        Picker(copy.politeParticleLabel, selection: $partnerProfile.politeParticle) {
                            Text(ThaiPoliteParticle.khrap.thaiParticle).tag(ThaiPoliteParticle.khrap)
                            Text(ThaiPoliteParticle.kha.thaiParticle).tag(ThaiPoliteParticle.kha)
                            Text(copy.politeParticleNone).tag(ThaiPoliteParticle.none)
                        }
                        .pickerStyle(.segmented)
                        .disabled(!supportsToneAndMemory)
                        .opacity(supportsToneAndMemory ? 1.0 : 0.55)
                        .onChange(of: partnerProfile.politeParticle) { _, _ in onPersistSettings() }

                        TextField(copy.customGlossaryPlaceholder, text: $customGlossaryDraft)
                            .font(.caption)
                            .accessibilityLabel(copy.customGlossaryPlaceholder)
                            .focused($isGlossaryFocused)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .disabled(!supportsToneAndMemory)
                            .opacity(supportsToneAndMemory ? 1.0 : 0.55)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 8)
                            .background(KhuuTheme.elevatedSurface(colorScheme), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                            .onSubmit { commitGlossaryDraft(forcePersist: true) }
                    }
                }

                // Partner Language (for non-Thai pane)
                if lang != .th {
                    Picker(copy.langFull, selection: Binding(
                        get: { partnerLanguage },
                        set: { onChangePartnerLanguage($0) }
                    )) {
                        Text(languageName(.en)).tag(PartnerLanguage.en)
                        Text(languageName(.et)).tag(PartnerLanguage.et)
                    }
                    .pickerStyle(.segmented)
                }

                // Quick Toggles Row: Move/Swap Sides, Voice On/Text Only, Appearance
                FlowLayout(spacing: 8, alignment: .leading) {
                    Button(action: onSwapSides) {
                        Label(
                            isHorizontalSplit
                                ? copy.swapSidesHorizontal
                                : (!isBottomPane ? copy.moveToBottom : copy.swapSides),
                            systemImage: isHorizontalSplit ? "arrow.left.arrow.right" : "arrow.up.arrow.down"
                        )
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                        .padding(.horizontal, 10)
                        .frame(minHeight: 44)
                        .background(KhuuTheme.elevatedSurface(colorScheme), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .accessibilityHint(copy.a11ySwapSidesHint)

                    Button {
                        if let onToggleVoiceOutput {
                            onToggleVoiceOutput()
                        } else {
                            autoPlayAudio.toggle()
                            onPersistSettings()
                        }
                    } label: {
                        Label(
                            autoPlayAudio ? copy.voiceOn : copy.textOnly,
                            systemImage: autoPlayAudio ? "speaker.wave.2.fill" : "speaker.slash.fill"
                        )
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(autoPlayAudio ? accentText : KhuuTheme.secondaryText(colorScheme))
                        .padding(.horizontal, 10)
                        .frame(minHeight: 44)
                        .background(
                            autoPlayAudio ? accentFill.opacity(0.14) : KhuuTheme.elevatedSurface(colorScheme),
                            in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                        )
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(autoPlayAudio ? copy.voiceOn : copy.textOnly)
                    .accessibilityAddTraits(autoPlayAudio ? .isSelected : [])

                    Button {
                        let next: AppearancePref = colorScheme == .dark ? .light : .dark
                        appearance = next
                        onPersistSettings()
                    } label: {
                        Label(
                            colorScheme == .dark ? copy.light : copy.dark,
                            systemImage: colorScheme == .dark ? "sun.max.fill" : "moon.fill"
                        )
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                        .padding(.horizontal, 10)
                        .frame(minHeight: 44)
                        .background(KhuuTheme.elevatedSurface(colorScheme), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(colorScheme == .dark ? copy.themeToLightAria : copy.themeToDarkAria)

                    Button {
                        flushPendingNamePersist()
                        commitGlossaryDraft(forcePersist: true)
                        onClose()
                        onOpenLiveSettings()
                    } label: {
                        Label(copy.liveSettings.shortcutLabel, systemImage: "slider.horizontal.3")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(accentText)
                            .padding(.horizontal, 10)
                            .frame(minHeight: 44)
                            .background(accentFill.opacity(0.12), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(copy.liveSettings.shortcutLabel)
                    .accessibilityHint(copy.a11yOpenSettingsHint)
                }

                // Learned Memory
                VStack(alignment: .leading, spacing: 8) {
                    HStack {
                        Text(copy.learnedTitle)
                            .font(.caption.weight(.bold))
                            .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                            .thaiText(for: lang, lineSpacing: 2, relativeTo: .caption)
                        Spacer()
                        Button(copy.saveProfile) {
                            flushPendingNamePersist()
                            commitGlossaryDraft(forcePersist: true)
                        }
                            .font(.caption2.weight(.bold))
                            .foregroundStyle(accentText)
                            .frame(minHeight: 44)
                            .contentShape(Rectangle())
                            .buttonStyle(.plain)
                        let total = speakerMemory.vocabulary.count + speakerMemory.corrections.count
                        if total > 0 {
                            Text(copy.learnedCount(total))
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                            Button {
                                if confirmResetMemory {
                                    resetConfirmTask?.cancel()
                                    resetConfirmTask = nil
                                    speakerMemory = SpeakerMemory()
                                    onPersistMemory()
                                    confirmResetMemory = false
                                } else {
                                    confirmResetMemory = true
                                    resetConfirmTask?.cancel()
                                    resetConfirmTask = Task {
                                        try? await Task.sleep(for: .seconds(3))
                                        guard !Task.isCancelled else { return }
                                        confirmResetMemory = false
                                    }
                                }
                            } label: {
                                Text(confirmResetMemory ? copy.resetMemoryConfirm : copy.resetMemory)
                                    .font(.caption2.weight(.bold))
                                    .foregroundStyle(KhuuTheme.dangerText(colorScheme))
                                    .frame(minHeight: 44)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                        }
                    }

                    HStack(spacing: 8) {
                        TextField(copy.addWordPlaceholder, text: $newWordDraft)
                            .font(.caption)
                            .accessibilityLabel(copy.addWordPlaceholder)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 8)
                            .background(KhuuTheme.elevatedSurface(colorScheme), in: RoundedRectangle(cornerRadius: 10, style: .continuous))

                        let canAdd = !newWordDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                        Button {
                            let clean = newWordDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                            guard !clean.isEmpty else { return }
                            if !speakerMemory.vocabulary.contains(clean) {
                                speakerMemory.vocabulary.append(clean)
                                onPersistMemory()
                            }
                            newWordDraft = ""
                        } label: {
                            Text(copy.addWordBtn)
                                .font(.caption.weight(.bold))
                                .foregroundStyle(.white)
                                .padding(.horizontal, 12)
                                .frame(minHeight: 44)
                                .background(accentFill, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                                .opacity(canAdd ? 1.0 : 0.45)
                        }
                        .buttonStyle(.plain)
                        .disabled(!canAdd)
                    }

                    if speakerMemory.vocabulary.isEmpty && speakerMemory.corrections.isEmpty {
                        Text(copy.learnedEmpty)
                            .font(.caption2)
                            .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                    } else {
                        FlowLayout(spacing: 6, alignment: .leading) {
                            ForEach(speakerMemory.vocabulary, id: \.self) { word in
                                HStack(spacing: 4) {
                                    Text(word)
                                        .font(.caption2.weight(.medium))
                                    Button {
                                        speakerMemory.vocabulary.removeAll { $0 == word }
                                        onPersistMemory()
                                    } label: {
                                        Image(systemName: "xmark")
                                            .font(.caption2.weight(.bold))
                                            .frame(minWidth: 44, minHeight: 44)
                                            .contentShape(Rectangle())
                                    }
                                    .buttonStyle(.plain)
                                    .accessibilityLabel(copy.removeItemAria(word))
                                }
                                .padding(.leading, 8)
                                .background(KhuuTheme.elevatedSurface(colorScheme), in: Capsule())
                            }
                            ForEach(speakerMemory.corrections) { corr in
                                HStack(spacing: 4) {
                                    Text("\(corr.heard) → \(corr.meant)")
                                        .font(.caption2.weight(.medium))
                                    Button {
                                        speakerMemory.corrections.removeAll { $0.id == corr.id }
                                        onPersistMemory()
                                    } label: {
                                        Image(systemName: "xmark")
                                            .font(.caption2.weight(.bold))
                                            .frame(minWidth: 44, minHeight: 44)
                                            .contentShape(Rectangle())
                                    }
                                    .buttonStyle(.plain)
                                    .accessibilityLabel(copy.removeItemAria(corr.meant))
                                }
                                .padding(.leading, 8)
                                .background(KhuuTheme.elevatedSurface(colorScheme), in: Capsule())
                            }
                        }
                    }
                }
            }
            .padding(14)
        }
        .background(KhuuTheme.surfaceBackground(colorScheme), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .stroke(KhuuTheme.subtleBorder(colorScheme), lineWidth: 1)
        )
        .shadow(color: .black.opacity(0.14), radius: 14, x: 0, y: 6)
        .dynamicTypeSize(...DynamicTypeSize.accessibility2)
        .accessibilityAddTraits(.isModal)
        .onAppear {
            customGlossaryDraft = formatGlossary(partnerProfile.customGlossary)
        }
        .onChange(of: partnerProfile.customGlossary) { _, newValue in
            if !isGlossaryFocused {
                customGlossaryDraft = formatGlossary(newValue)
            }
        }
        .onDisappear {
            resetConfirmTask?.cancel()
            resetConfirmTask = nil
            flushPendingNamePersist()
            commitGlossaryDraft(forcePersist: false)
        }
        .onChange(of: scenePhase) { _, newPhase in
            guard newPhase == .background else { return }
            flushPendingNamePersist()
            commitGlossaryDraft(forcePersist: false)
        }
    }

    @ViewBuilder
    private var relationshipPresetSection: some View {
        HStack(spacing: 8) {
            Text(copy.relationshipPresetLabel)
                .font(.caption2.weight(.semibold))
                .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                .thaiText(for: lang, lineSpacing: 2, relativeTo: .caption2)
            Spacer(minLength: 8)
            Menu {
                ForEach(RelationshipPreset.allCases) { preset in
                    Button {
                        partnerProfile.relationshipPreset = preset
                        partnerProfile.register = preset.defaultThaiRegister
                        if let particle = preset.defaultPoliteParticle(for: speakerGender) {
                            partnerProfile.politeParticle = particle
                        }
                        onPersistSettings()
                    } label: {
                        if partnerProfile.relationshipPreset == preset {
                            Label(copy.relationshipPresets[preset] ?? "", systemImage: "checkmark")
                        } else {
                            Text(copy.relationshipPresets[preset] ?? "")
                        }
                    }
                }
                if partnerProfile.relationshipPreset != nil {
                    Divider()
                    Button(role: .destructive) {
                        partnerProfile.relationshipPreset = nil
                        onPersistSettings()
                    } label: {
                        Text(copy.relationshipPresetClear)
                    }
                }
            } label: {
                HStack(spacing: 4) {
                    Text(relationshipPresetDisplayName)
                        .font(.caption.weight(.semibold))
                    Image(systemName: "chevron.up.chevron.down")
                        .font(.caption2.weight(.bold))
                }
                .foregroundStyle(accentText)
                .padding(.horizontal, 10)
                .frame(minHeight: 44)
                .background(
                    KhuuTheme.elevatedSurface(colorScheme),
                    in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                )
            }
            .accessibilityLabel(copy.relationshipPresetAria)
            .accessibilityValue(relationshipPresetDisplayName)
        }
        if let preset = partnerProfile.relationshipPreset {
            Text(copy.relationshipPresetHints[preset] ?? "")
                .font(.caption2)
                .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                .thaiText(for: lang, lineSpacing: 2, relativeTo: .caption2)
        }
    }

    private var relationshipPresetDisplayName: String {
        guard let preset = partnerProfile.relationshipPreset else {
            return copy.relationshipPresetUnset
        }
        return copy.relationshipPresets[preset] ?? ""
    }

    private func formatGlossary(_ glossary: [String: String]) -> String {
        glossary
            .map { "\($0.key)=\($0.value)" }
            .sorted()
            .joined(separator: ", ")
    }

    private func parseGlossary(_ raw: String) -> [String: String] {
        var parsed: [String: String] = [:]
        for pair in raw.split(separator: ",") {
            let parts = pair.split(separator: "=", maxSplits: 1).map {
                $0.trimmingCharacters(in: .whitespacesAndNewlines)
            }
            if parts.count == 2, !parts[0].isEmpty, !parts[1].isEmpty {
                parsed[parts[0]] = parts[1]
            }
        }
        return parsed
    }

    private func commitGlossaryDraft(forcePersist: Bool) {
        let parsed = parseGlossary(customGlossaryDraft)
        let changed = parsed != partnerProfile.customGlossary
        if changed {
            partnerProfile.customGlossary = parsed
        }
        if changed || forcePersist {
            onPersistSettings()
        }
        customGlossaryDraft = formatGlossary(parsed)
    }

    private func scheduleDebouncedNamePersist() {
        hasUnpersistedNameChange = true
        namePersistTask?.cancel()
        namePersistTask = Task {
            try? await Task.sleep(for: .milliseconds(400))
            guard !Task.isCancelled else { return }
            hasUnpersistedNameChange = false
            onPersistSettings()
        }
    }

    private func flushPendingNamePersist() {
        namePersistTask?.cancel()
        namePersistTask = nil
        if hasUnpersistedNameChange {
            hasUnpersistedNameChange = false
            onPersistSettings()
        }
    }
}
