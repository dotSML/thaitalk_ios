import SwiftUI

/// In-pane localized speaker configuration overlay matching the PWA's PartnerProfileCard (rotates with its pane).
public struct PartnerProfileCardView: View {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.horizontalSizeClass) private var hSizeClass

    public let lang: LanguageCode
    public let copy: PaneCopy
    public let isBottomPane: Bool
    public let sideBySide: Bool
    public let partnerLanguage: PartnerLanguage
    @Binding public var speakerName: String
    @Binding public var speakerGender: SpeakerGender
    @Binding public var autoPlayAudio: Bool
    @Binding public var appearance: AppearancePref
    @Binding public var speakerMemory: SpeakerMemory

    public let onChangePartnerLanguage: (PartnerLanguage) -> Void
    public let onSwapGenders: () -> Void
    public let onSwapSides: () -> Void
    public let onOpenLiveSettings: () -> Void
    public let onPersistSettings: () -> Void
    public let onPersistMemory: () -> Void
    public let onClose: () -> Void

    @State private var newWordDraft: String = ""
    @State private var confirmResetMemory: Bool = false

    public init(
        lang: LanguageCode,
        copy: PaneCopy,
        isBottomPane: Bool,
        sideBySide: Bool,
        partnerLanguage: PartnerLanguage,
        speakerName: Binding<String>,
        speakerGender: Binding<SpeakerGender>,
        autoPlayAudio: Binding<Bool>,
        appearance: Binding<AppearancePref>,
        speakerMemory: Binding<SpeakerMemory>,
        onChangePartnerLanguage: @escaping (PartnerLanguage) -> Void,
        onSwapGenders: @escaping () -> Void,
        onSwapSides: @escaping () -> Void,
        onOpenLiveSettings: @escaping () -> Void,
        onPersistSettings: @escaping () -> Void,
        onPersistMemory: @escaping () -> Void,
        onClose: @escaping () -> Void
    ) {
        self.lang = lang
        self.copy = copy
        self.isBottomPane = isBottomPane
        self.sideBySide = sideBySide
        self.partnerLanguage = partnerLanguage
        self._speakerName = speakerName
        self._speakerGender = speakerGender
        self._autoPlayAudio = autoPlayAudio
        self._appearance = appearance
        self._speakerMemory = speakerMemory
        self.onChangePartnerLanguage = onChangePartnerLanguage
        self.onSwapGenders = onSwapGenders
        self.onSwapSides = onSwapSides
        self.onOpenLiveSettings = onOpenLiveSettings
        self.onPersistSettings = onPersistSettings
        self.onPersistMemory = onPersistMemory
        self.onClose = onClose
    }

    private var accentText: Color { KhuuTheme.accentText(for: lang, colorScheme) }
    private var accentFill: Color { KhuuTheme.accentFill(for: lang, colorScheme) }

    public var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                // Header
                HStack {
                    HStack(spacing: 8) {
                        Circle()
                            .fill(accentFill)
                            .frame(width: 10, height: 10)
                        Text(copy.langFull)
                            .font(.subheadline.weight(.bold))
                            .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                            .thaiText(lineSpacing: 3)
                    }
                    Spacer()
                    Button(action: onClose) {
                        Text(copy.done)
                            .font(.caption.weight(.bold))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 6)
                            .background(accentFill, in: Capsule())
                    }
                    .buttonStyle(.plain)
                }

                // Name
                VStack(alignment: .leading, spacing: 5) {
                    Text(copy.nameLabel)
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                        .thaiText(lineSpacing: 2)
                    TextField(copy.namePlaceholder, text: $speakerName)
                        .font(.subheadline.weight(.medium))
                        .padding(.horizontal, 12)
                        .padding(.vertical, 9)
                        .background(KhuuTheme.elevatedSurface(colorScheme), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .onChange(of: speakerName) { _, _ in onPersistSettings() }
                }

                // Gender + Swap Genders
                VStack(alignment: .leading, spacing: 6) {
                    HStack {
                        Text(copy.genderLabel)
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                            .thaiText(lineSpacing: 2)
                        Spacer()
                        Button(copy.swapGenders, action: onSwapGenders)
                            .font(.caption2.weight(.bold))
                            .foregroundStyle(accentText)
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

                // Partner Language (for non-Thai pane)
                if lang != .th {
                    Picker("Language", selection: Binding(
                        get: { partnerLanguage },
                        set: { onChangePartnerLanguage($0) }
                    )) {
                        Text("English").tag(PartnerLanguage.en)
                        Text("Eesti").tag(PartnerLanguage.et)
                    }
                    .pickerStyle(.segmented)
                }

                // Quick Toggles Row: Move/Swap Sides, Voice On/Text Only, Appearance
                FlowLayout(spacing: 8) {
                    Button(action: onSwapSides) {
                        Label(
                            sideBySide && hSizeClass == .regular
                                ? copy.swapSidesHorizontal
                                : (!isBottomPane ? copy.moveToBottom : copy.swapSides),
                            systemImage: sideBySide && hSizeClass == .regular ? "arrow.left.arrow.right" : "arrow.up.arrow.down"
                        )
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                        .padding(.horizontal, 10)
                        .padding(.vertical, 7)
                        .background(KhuuTheme.elevatedSurface(colorScheme), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    }
                    .buttonStyle(.plain)

                    Button {
                        autoPlayAudio.toggle()
                        onPersistSettings()
                    } label: {
                        Label(
                            autoPlayAudio ? copy.voiceOn : copy.textOnly,
                            systemImage: autoPlayAudio ? "speaker.wave.2.fill" : "speaker.slash.fill"
                        )
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(autoPlayAudio ? accentText : KhuuTheme.secondaryText(colorScheme))
                        .padding(.horizontal, 10)
                        .padding(.vertical, 7)
                        .background(
                            autoPlayAudio ? accentFill.opacity(0.14) : KhuuTheme.elevatedSurface(colorScheme),
                            in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                        )
                    }
                    .buttonStyle(.plain)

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
                        .padding(.vertical, 7)
                        .background(KhuuTheme.elevatedSurface(colorScheme), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(colorScheme == .dark ? copy.themeToLightAria : copy.themeToDarkAria)

                    Button {
                        onClose()
                        onOpenLiveSettings()
                    } label: {
                        Label(copy.liveSettings.shortcutLabel, systemImage: "slider.horizontal.3")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(accentText)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 7)
                            .background(accentFill.opacity(0.12), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    }
                    .buttonStyle(.plain)
                }

                // Learned Memory
                VStack(alignment: .leading, spacing: 8) {
                    HStack {
                        Text(copy.learnedTitle)
                            .font(.caption.weight(.bold))
                            .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                            .thaiText(lineSpacing: 2)
                        Spacer()
                        let total = speakerMemory.vocabulary.count + speakerMemory.corrections.count
                        if total > 0 {
                            Text(copy.learnedCount(total))
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                            Button {
                                if confirmResetMemory {
                                    speakerMemory = SpeakerMemory()
                                    onPersistMemory()
                                    confirmResetMemory = false
                                } else {
                                    confirmResetMemory = true
                                    Task {
                                        try? await Task.sleep(for: .seconds(3))
                                        confirmResetMemory = false
                                    }
                                }
                            } label: {
                                Text(confirmResetMemory ? copy.resetMemoryConfirm : copy.resetMemory)
                                    .font(.caption2.weight(.bold))
                                    .foregroundStyle(Tw.rose600)
                            }
                            .buttonStyle(.plain)
                        }
                    }

                    HStack(spacing: 8) {
                        TextField(copy.addWordPlaceholder, text: $newWordDraft)
                            .font(.caption)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 7)
                            .background(KhuuTheme.elevatedSurface(colorScheme), in: RoundedRectangle(cornerRadius: 10, style: .continuous))

                        Button(copy.addWordBtn) {
                            let clean = newWordDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                            guard !clean.isEmpty else { return }
                            if !speakerMemory.vocabulary.contains(clean) {
                                speakerMemory.vocabulary.append(clean)
                                onPersistMemory()
                            }
                            newWordDraft = ""
                        }
                        .font(.caption.weight(.bold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 7)
                        .background(accentFill, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                        .disabled(newWordDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }

                    if speakerMemory.vocabulary.isEmpty && speakerMemory.corrections.isEmpty {
                        Text(copy.learnedEmpty)
                            .font(.caption2)
                            .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                    } else {
                        FlowLayout(spacing: 6) {
                            ForEach(speakerMemory.vocabulary, id: \.self) { word in
                                HStack(spacing: 4) {
                                    Text(word)
                                        .font(.caption2.weight(.medium))
                                    Button {
                                        speakerMemory.vocabulary.removeAll { $0 == word }
                                        onPersistMemory()
                                    } label: {
                                        Image(systemName: "xmark")
                                            .font(.system(size: 9, weight: .bold))
                                    }
                                    .buttonStyle(.plain)
                                    .accessibilityLabel(copy.removeItemAria(word))
                                }
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4)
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
                                            .font(.system(size: 9, weight: .bold))
                                    }
                                    .buttonStyle(.plain)
                                    .accessibilityLabel(copy.removeItemAria(corr.meant))
                                }
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4)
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
    }
}
