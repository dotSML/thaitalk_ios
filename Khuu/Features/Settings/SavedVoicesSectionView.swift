import Foundation
import KhuuCore
import SwiftUI

/// Pure Saved Voices presentation/lock rules, kept testable outside SwiftUI layout.
enum SavedVoicesPresentation {
    static func isSlotActive(
        hasSavedVoice: Bool,
        cloningEnabled: Bool,
        slotEnabled: Bool
    ) -> Bool {
        hasSavedVoice && cloningEnabled && slotEnabled
    }

    static func badgeText(
        hasSavedVoice: Bool,
        cloningEnabled: Bool,
        slotEnabled: Bool,
        copy: PaneCopy
    ) -> String {
        isSlotActive(hasSavedVoice: hasSavedVoice, cloningEnabled: cloningEnabled, slotEnabled: slotEnabled)
            ? copy.savedVoices.savedBadge
            : copy.savedVoices.savedOffBadge
    }

    static func subtitle(
        slot: SavedVoiceSlot,
        hasSavedVoice: Bool,
        cloningEnabled: Bool,
        slotEnabled: Bool,
        voiceAutoMatchEnabled: Bool,
        copy: PaneCopy
    ) -> String {
        if hasSavedVoice {
            if !cloningEnabled {
                return slot == .partner
                    ? copy.savedVoices.partnerSubtitleCloningOff
                    : copy.savedVoices.thSubtitleCloningOff
            }
            if !slotEnabled {
                return slot == .partner
                    ? copy.savedVoices.partnerSubtitleOff
                    : copy.savedVoices.thSubtitleOff
            }
            return slot == .partner
                ? copy.savedVoices.partnerSubtitleOn
                : copy.savedVoices.thSubtitleOn
        }
        if slot == .partner {
            return voiceAutoMatchEnabled
                ? copy.savedVoices.partnerSubtitleNotEnrolledAuto
                : copy.savedVoices.partnerSubtitleNotEnrolledDefault
        }
        return copy.savedVoices.thSubtitleNotEnrolled
    }

    static func isSlotToggleDisabled(isLiveLocked: Bool, cloningEnabled: Bool) -> Bool {
        isLiveLocked || !cloningEnabled
    }

    static func isDeleteDisabled(isLiveLocked: Bool, recorderBusy: Bool) -> Bool {
        isLiveLocked || recorderBusy
    }

    static func isRerecordDisabled(isLiveLocked: Bool, recorderBusy: Bool) -> Bool {
        isLiveLocked || recorderBusy
    }
}

/// Settings section for persistent Soniox cloned voices ("Saved Voices").
/// Records a short 16 kHz WAV sample, previews the clone, toggles it on/off for live
/// translation, or deletes it. Recording is locked while a Live session owns the mic.
@MainActor
struct SavedVoicesSectionView: View {
    @Environment(\.colorScheme) private var colorScheme
    @Bindable var vm: ConversationViewModel
    let isLiveLocked: Bool

    @State private var recorder = VoiceCloneRecorder()
    @State private var activeRecordingSlot: SavedVoiceSlot? = nil
    @State private var pendingDeleteSlot: SavedVoiceSlot? = nil

    private var copy: PaneCopy {
        PaneCopy.make(pane: vm.partnerLangCode, partner: vm.settings.partnerLanguage)
    }

    private var sv: PaneCopy.SavedVoicesCopy { copy.savedVoices }

    init(vm: ConversationViewModel, isLiveLocked: Bool) {
        self.vm = vm
        self.isLiveLocked = isLiveLocked
    }

    var body: some View {
        Section {
            slotRow(.partner)
            slotRow(.th)

            if let message = errorMessage {
                HStack(alignment: .top, spacing: 6) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.caption)
                        .foregroundStyle(KhuuTheme.dangerText(colorScheme))
                    Text(message)
                        .font(.caption)
                        .foregroundStyle(KhuuTheme.dangerText(colorScheme))
                        .thaiTextIfNeeded(message, lineSpacing: 3)
                    Spacer(minLength: 0)
                }
            }
        } header: {
            HStack(spacing: 6) {
                Text(sv.title)
                if vm.isRefreshingSavedVoices {
                    ProgressView()
                        .controlSize(.mini)
                }
            }
        } footer: {
            VStack(alignment: .leading, spacing: 4) {
                let footerText = vm.settings.gatheringMode ? sv.footerGatheringIgnored : sv.footerAutoLiveReplay
                Text(footerText)
                    .thaiTextIfNeeded(footerText, lineSpacing: 3)
                if !vm.settings.voiceCloningEnabled && hasAnySavedVoice {
                    Text(sv.cloningOffNotice)
                        .foregroundStyle(KhuuTheme.warningText(colorScheme))
                        .thaiTextIfNeeded(sv.cloningOffNotice, lineSpacing: 3)
                }
                if !vm.sonioxVoiceCloningAvailable {
                    Text(sv.cloningUnavailableNotice)
                        .foregroundStyle(KhuuTheme.warningText(colorScheme))
                        .thaiTextIfNeeded(sv.cloningUnavailableNotice, lineSpacing: 3)
                }
                if isLiveLocked {
                    Text(sv.stopLiveToRecordNotice)
                        .foregroundStyle(KhuuTheme.warningText(colorScheme))
                        .thaiTextIfNeeded(sv.stopLiveToRecordNotice, lineSpacing: 3)
                }
            }
        }
        .task {
            await vm.refreshSavedVoices()
        }
        .onDisappear {
            recorder.cancelRecording()
            activeRecordingSlot = nil
            pendingDeleteSlot = nil
        }
        .confirmationDialog(
            sv.deleteDialogTitle,
            isPresented: Binding(
                get: { pendingDeleteSlot != nil },
                set: { if !$0 { pendingDeleteSlot = nil } }
            ),
            titleVisibility: .visible
        ) {
            Button(sv.deleteDialogConfirm, role: .destructive) {
                guard let slot = pendingDeleteSlot, !isLiveLocked else {
                    pendingDeleteSlot = nil
                    return
                }
                pendingDeleteSlot = nil
                Task { _ = await vm.deleteSavedVoice(slot: slot) }
            }
            .disabled(isLiveLocked)
            Button(sv.cancelAction, role: .cancel) {
                pendingDeleteSlot = nil
            }
        } message: {
            if let slot = pendingDeleteSlot {
                Text(deleteDialogMessage(for: slot))
            }
        }
    }

    private var hasAnySavedVoice: Bool {
        hasSavedVoice(for: .partner) || hasSavedVoice(for: .th)
    }

    // MARK: - Slot rows

    @ViewBuilder
    private func slotRow(_ slot: SavedVoiceSlot) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 8) {
                VStack(alignment: .leading, spacing: 3) {
                    Text(title(for: slot))
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                    Text(subtitle(for: slot))
                        .font(.caption)
                        .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                        .thaiTextIfNeeded(subtitle(for: slot), lineSpacing: 3)
                }
                Spacer(minLength: 8)
                if hasSavedVoice(for: slot) {
                    let isActive = isSlotActive(slot)
                    VStack(alignment: .trailing, spacing: 6) {
                        KhuuPill(
                            isActive ? sv.savedBadge : sv.savedOffBadge,
                            foreground: isActive
                                ? KhuuTheme.successText(colorScheme)
                                : KhuuTheme.secondaryText(colorScheme),
                            background: isActive
                                ? KhuuTheme.successFill(colorScheme)
                                : KhuuTheme.elevatedSurface(colorScheme)
                        )
                        Toggle("", isOn: savedVoiceEnabledBinding(for: slot))
                            .labelsHidden()
                            .tint(KhuuTheme.teal)
                            .disabled(SavedVoicesPresentation.isSlotToggleDisabled(
                                isLiveLocked: isLiveLocked,
                                cloningEnabled: vm.settings.voiceCloningEnabled
                            ))
                            .accessibilityLabel(sv.useSavedVoiceAria(title(for: slot)))
                    }
                }
            }

            if activeRecordingSlot == slot {
                recordingStudio(for: slot)
            } else if vm.enrollingVoiceSlot == slot {
                enrollingRow
            } else if hasSavedVoice(for: slot) {
                savedVoiceActions(for: slot)
            } else {
                recordButton(for: slot)
            }
        }
        .padding(.vertical, 2)
    }

    // MARK: - Saved voice actions

    private func savedVoiceActions(for slot: SavedVoiceSlot) -> some View {
        HStack(spacing: 8) {
            actionButton(
                title: sv.previewAction,
                icon: "speaker.wave.2.fill",
                tint: KhuuTheme.deepTeal,
                showsProgress: vm.previewingVoiceSlot == slot,
                disabled: isLiveLocked || isRecorderBusy || vm.previewingVoiceSlot == slot
            ) {
                Task { await vm.previewSavedVoice(slot: slot) }
            }

            actionButton(
                title: sv.rerecordAction,
                icon: "mic.fill",
                tint: KhuuTheme.sapphire,
                disabled: SavedVoicesPresentation.isRerecordDisabled(
                    isLiveLocked: isLiveLocked,
                    recorderBusy: isRecorderBusy
                )
            ) {
                startRecording(for: slot)
            }

            actionButton(
                title: sv.deleteAction,
                icon: "trash",
                tint: KhuuTheme.dangerRed,
                showsProgress: vm.deletingVoiceSlot == slot,
                disabled: SavedVoicesPresentation.isDeleteDisabled(
                    isLiveLocked: isLiveLocked,
                    recorderBusy: isRecorderBusy
                )
            ) {
                guard !isLiveLocked else { return }
                pendingDeleteSlot = slot
            }
        }
    }

    private func recordButton(for slot: SavedVoiceSlot) -> some View {
        let unavailable = isLiveLocked || !vm.sonioxVoiceCloningAvailable || isRecorderBusy
        return Button {
            startRecording(for: slot)
        } label: {
            HStack(spacing: 6) {
                Image(systemName: "mic.fill")
                    .font(.caption.weight(.semibold))
                Text(sv.recordSampleAction)
                    .font(.subheadline.weight(.semibold))
            }
            .frame(maxWidth: .infinity)
            .frame(minHeight: 44)
            .foregroundStyle(unavailable ? KhuuTheme.secondaryText(colorScheme) : Color.white)
            .background(
                unavailable ? KhuuTheme.elevatedSurface(colorScheme) : KhuuTheme.deepTeal,
                in: RoundedRectangle(cornerRadius: 12, style: .continuous)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .stroke(unavailable ? KhuuTheme.subtleBorder(colorScheme) : KhuuTheme.teal, lineWidth: 1)
            )
            .opacity(unavailable ? 0.6 : 1.0)
        }
        .buttonStyle(.plain)
        .disabled(unavailable)
        .accessibilityLabel(sv.recordSampleAria(title(for: slot)))
    }

    private func actionButton(
        title: String,
        icon: String,
        tint: Color,
        showsProgress: Bool = false,
        disabled: Bool,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 5) {
                if showsProgress {
                    ProgressView()
                        .controlSize(.mini)
                } else {
                    Image(systemName: icon)
                        .font(.caption.weight(.semibold))
                }
                Text(title)
                    .font(.caption.weight(.semibold))
                    .lineLimit(1)
                    .minimumScaleFactor(0.85)
            }
            .frame(maxWidth: .infinity)
            .frame(minHeight: 44)
            .foregroundStyle(disabled ? KhuuTheme.secondaryText(colorScheme) : tint)
            .background(
                tint.opacity(disabled ? 0.05 : 0.12),
                in: RoundedRectangle(cornerRadius: 12, style: .continuous)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .stroke(disabled ? KhuuTheme.subtleBorder(colorScheme) : tint.opacity(0.30), lineWidth: 1)
            )
            .opacity(disabled ? 0.55 : 1.0)
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .accessibilityLabel(title)
    }

    // MARK: - Recording studio

    private func recordingStudio(for slot: SavedVoiceSlot) -> some View {
        let elapsed = recorder.elapsedSeconds
        let minMet = elapsed >= VoiceCloneRecorder.minimumDurationSeconds
        let tint = minMet ? KhuuTheme.teal : Tw.amber500
        let prompt = readingPrompt(for: slot)
        return VStack(alignment: .leading, spacing: 10) {
            Text(prompt)
                .font(.footnote.weight(.medium))
                .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                .thaiTextIfNeeded(prompt, lineSpacing: 4)

            levelBar(tint: tint)

            HStack(spacing: 8) {
                Text("\(formatTime(elapsed)) / \(formatTime(VoiceCloneRecorder.maximumDurationSeconds))")
                    .font(.caption.monospacedDigit().weight(.semibold))
                    .foregroundStyle(tint)
                Text(minMet ? sv.readyToSave : sv.keepSpeaking)
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                Spacer(minLength: 0)
            }

            HStack(spacing: 8) {
                Button {
                    stopAndSave(slot: slot)
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: "stop.fill")
                            .font(.caption.weight(.semibold))
                        Text(sv.stopAndSave)
                            .font(.caption.weight(.semibold))
                    }
                    .frame(maxWidth: .infinity)
                    .frame(minHeight: 44)
                    .foregroundStyle(minMet ? Color.white : KhuuTheme.secondaryText(colorScheme))
                    .background(
                        minMet ? KhuuTheme.deepTeal : KhuuTheme.elevatedSurface(colorScheme),
                        in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .stroke(minMet ? KhuuTheme.teal : KhuuTheme.subtleBorder(colorScheme), lineWidth: 1)
                    )
                    .opacity(minMet ? 1.0 : 0.55)
                }
                .buttonStyle(.plain)
                .disabled(!minMet)

                Button {
                    cancelRecording()
                } label: {
                    Text(sv.cancelAction)
                        .font(.caption.weight(.semibold))
                        .frame(minWidth: 88, minHeight: 44)
                        .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                        .background(
                            KhuuTheme.elevatedSurface(colorScheme),
                            in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .stroke(KhuuTheme.subtleBorder(colorScheme), lineWidth: 1)
                        )
                }
                .buttonStyle(.plain)
            }
        }
        .padding(10)
        .background(
            KhuuTheme.elevatedSurface(colorScheme).opacity(colorScheme == .dark ? 0.9 : 0.6),
            in: RoundedRectangle(cornerRadius: 14, style: .continuous)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(tint.opacity(0.45), lineWidth: 1)
        )
    }

    private func levelBar(tint: Color) -> some View {
        let clampedLevel = CGFloat(min(max(recorder.normalizedLevel, 0), 1))
        return GeometryReader { geo in
            ZStack(alignment: .leading) {
                Capsule()
                    .fill(KhuuTheme.elevatedSurface(colorScheme))
                Capsule()
                    .fill(tint)
                    .frame(width: max(6, geo.size.width * clampedLevel))
                    .animation(.easeOut(duration: 0.1), value: recorder.normalizedLevel)
            }
            .overlay(
                Capsule()
                    .stroke(KhuuTheme.subtleBorder(colorScheme), lineWidth: 1)
            )
        }
        .frame(height: 10)
        .accessibilityHidden(true)
    }

    private var enrollingRow: some View {
        HStack(spacing: 8) {
            ProgressView()
                .controlSize(.small)
            Text(sv.cloningVoiceStatus)
                .font(.caption.weight(.medium))
                .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
            Spacer(minLength: 0)
        }
        .padding(.vertical, 6)
    }

    // MARK: - Actions

    private func startRecording(for slot: SavedVoiceSlot) {
        guard !isLiveLocked, !isRecorderBusy else { return }
        activeRecordingSlot = slot
        Task {
            let started = await recorder.startRecording { [slot] data in
                self.enroll(slot: slot, wavData: data)
            }
            if !started, activeRecordingSlot == slot {
                activeRecordingSlot = nil
            }
        }
    }

    private func stopAndSave(slot: SavedVoiceSlot) {
        guard let data = recorder.stopRecording() else {
            activeRecordingSlot = nil
            return
        }
        enroll(slot: slot, wavData: data)
    }

    private func enroll(slot: SavedVoiceSlot, wavData: Data) {
        activeRecordingSlot = nil
        let name = speakerName(for: slot)
        Task {
            _ = await vm.enrollSavedVoice(slot: slot, wavData: wavData, name: name)
        }
    }

    private func cancelRecording() {
        recorder.cancelRecording()
        activeRecordingSlot = nil
    }

    // MARK: - State helpers

    private var isRecorderBusy: Bool {
        activeRecordingSlot != nil
            || recorder.isRecording
            || vm.enrollingVoiceSlot != nil
            || vm.deletingVoiceSlot != nil
    }

    private var errorMessage: String? {
        let message = recorder.lastError ?? vm.savedVoiceErrorMessage
        guard let message, !message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return nil
        }
        return message
    }

    private func savedVoiceId(for slot: SavedVoiceSlot) -> String? {
        let raw: String?
        switch slot {
        case .partner:
            raw = vm.settings.savedEnVoiceId
        case .th:
            raw = vm.settings.savedThVoiceId
        }
        let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return trimmed.isEmpty ? nil : trimmed
    }

    private func hasSavedVoice(for slot: SavedVoiceSlot) -> Bool {
        savedVoiceId(for: slot) != nil
    }

    private func speakerName(for slot: SavedVoiceSlot) -> String {
        let raw: String
        switch slot {
        case .partner:
            raw = vm.settings.enSpeakerName
        case .th:
            raw = vm.settings.thSpeakerName
        }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { return trimmed }
        return slot == .partner ? "Your Voice" : "Partner's Voice"
    }

    private func isSlotActive(_ slot: SavedVoiceSlot) -> Bool {
        let slotEnabled: Bool
        switch slot {
        case .partner:
            slotEnabled = vm.settings.useSavedEnVoice
        case .th:
            slotEnabled = vm.settings.useSavedThVoice
        }
        return SavedVoicesPresentation.isSlotActive(
            hasSavedVoice: hasSavedVoice(for: slot),
            cloningEnabled: vm.settings.voiceCloningEnabled,
            slotEnabled: slotEnabled
        )
    }

    private func title(for slot: SavedVoiceSlot) -> String {
        switch slot {
        case .partner:
            return sv.partnerSlotTitle(speakerName(for: slot))
        case .th:
            let name = speakerName(for: slot)
            return vm.settings.partnerLanguage == .et
                ? sv.thSlotTitleEt(name)
                : sv.thSlotTitleEn(name)
        }
    }

    private func subtitle(for slot: SavedVoiceSlot) -> String {
        let slotEnabled: Bool
        switch slot {
        case .partner:
            slotEnabled = vm.settings.useSavedEnVoice
        case .th:
            slotEnabled = vm.settings.useSavedThVoice
        }
        return SavedVoicesPresentation.subtitle(
            slot: slot,
            hasSavedVoice: hasSavedVoice(for: slot),
            cloningEnabled: vm.settings.voiceCloningEnabled,
            slotEnabled: slotEnabled,
            voiceAutoMatchEnabled: vm.settings.voiceAutoMatch,
            copy: copy
        )
    }

    private func readingPrompt(for slot: SavedVoiceSlot) -> String {
        switch slot {
        case .partner:
            return vm.settings.partnerLanguage == .et
                ? sv.readingPromptPartnerEt
                : sv.readingPromptPartnerEn
        case .th:
            return vm.settings.thSpeakerGender == .male
                ? sv.readingPromptThaiMale
                : sv.readingPromptThaiFemale
        }
    }

    private func savedVoiceEnabledBinding(for slot: SavedVoiceSlot) -> Binding<Bool> {
        Binding(
            get: {
                switch slot {
                case .partner:
                    return vm.settings.useSavedEnVoice
                case .th:
                    return vm.settings.useSavedThVoice
                }
            },
            set: { newValue in
                guard !isLiveLocked, vm.settings.voiceCloningEnabled else { return }
                switch slot {
                case .partner:
                    vm.settings.useSavedEnVoice = newValue
                case .th:
                    vm.settings.useSavedThVoice = newValue
                }
                vm.persistSettings()
            }
        )
    }

    private func formatTime(_ seconds: Double) -> String {
        let total = max(0, Int(seconds.rounded(.down)))
        return String(format: "%d:%02d", total / 60, total % 60)
    }

    private func deleteDialogMessage(for slot: SavedVoiceSlot) -> String {
        switch slot {
        case .partner:
            return sv.deleteDialogMessagePartner
        case .th:
            return sv.deleteDialogMessageTh
        }
    }
}
