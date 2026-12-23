import Foundation
import KhuuCore
import SwiftUI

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
                Text("Saved Voices")
                if vm.isRefreshingSavedVoices {
                    ProgressView()
                        .controlSize(.mini)
                }
            }
        } footer: {
            VStack(alignment: .leading, spacing: 4) {
                Text("Saved voices speak from turn #1 in Live, Manual, and Replay, and survive app reinstalls. Turn Partner's saved voice off when talking to someone else to auto-clone or match their voice instead.")
                    .thaiTextIfNeeded("Saved voices speak from turn #1 in Live, Manual, and Replay, and survive app reinstalls. Turn Partner's saved voice off when talking to someone else to auto-clone or match their voice instead.", lineSpacing: 3)
                if !vm.sonioxVoiceCloningAvailable {
                    Text("Voice cloning is not configured on the server right now.")
                        .foregroundStyle(KhuuTheme.warningText(colorScheme))
                }
                if isLiveLocked {
                    Text("Stop Live session to record a new voice sample.")
                        .foregroundStyle(KhuuTheme.warningText(colorScheme))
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
            deleteDialogTitle,
            isPresented: Binding(
                get: { pendingDeleteSlot != nil },
                set: { if !$0 { pendingDeleteSlot = nil } }
            ),
            titleVisibility: .visible
        ) {
            Button("Delete Saved Voice", role: .destructive) {
                guard let slot = pendingDeleteSlot else {
                    pendingDeleteSlot = nil
                    return
                }
                pendingDeleteSlot = nil
                Task { _ = await vm.deleteSavedVoice(slot: slot) }
            }
            Button("Cancel", role: .cancel) {
                pendingDeleteSlot = nil
            }
        } message: {
            if let slot = pendingDeleteSlot {
                Text(deleteDialogMessage(for: slot))
            }
        }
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
                    VStack(alignment: .trailing, spacing: 6) {
                        KhuuPill(
                            "Saved",
                            foreground: KhuuTheme.successText(colorScheme),
                            background: KhuuTheme.successFill(colorScheme)
                        )
                        Toggle("", isOn: savedVoiceEnabledBinding(for: slot))
                            .labelsHidden()
                            .tint(KhuuTheme.teal)
                            .accessibilityLabel("Use saved voice for \(title(for: slot))")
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
                title: "Preview",
                icon: "speaker.wave.2.fill",
                tint: KhuuTheme.deepTeal,
                showsProgress: vm.previewingVoiceSlot == slot,
                disabled: isLiveLocked || isRecorderBusy || vm.previewingVoiceSlot == slot
            ) {
                Task { await vm.previewSavedVoice(slot: slot) }
            }

            actionButton(
                title: "Re-record",
                icon: "mic.fill",
                tint: KhuuTheme.sapphire,
                disabled: isLiveLocked || isRecorderBusy
            ) {
                startRecording(for: slot)
            }

            actionButton(
                title: "Delete",
                icon: "trash",
                tint: KhuuTheme.dangerRed,
                showsProgress: vm.deletingVoiceSlot == slot,
                disabled: isRecorderBusy
            ) {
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
                Text("Record 6s Sample")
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
        .accessibilityLabel("Record 6 second voice sample for \(title(for: slot))")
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
                Text(minMet ? "Ready to save" : "Keep speaking...")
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
                        Text("Stop & Save")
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
                    Text("Cancel")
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
            Text("Cloning voice with Soniox...")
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

    private func title(for slot: SavedVoiceSlot) -> String {
        switch slot {
        case .partner:
            return "\(speakerName(for: slot)) (speaks Thai)"
        case .th:
            let langLabel = vm.settings.partnerLanguage == .et ? "Estonian" : "English"
            return "\(speakerName(for: slot)) (speaks \(langLabel))"
        }
    }

    private func subtitle(for slot: SavedVoiceSlot) -> String {
        switch slot {
        case .partner:
            return hasSavedVoice(for: slot)
                ? "Uses your voice from turn #1"
                : "Not enrolled — uses auto-match after ~5s"
        case .th:
            return "Turn off when talking to someone else"
        }
    }

    private func readingPrompt(for slot: SavedVoiceSlot) -> String {
        switch slot {
        case .partner:
            if vm.settings.partnerLanguage == .et {
                return "Loe loomulikult 6–8 sekundit: \"Tere! Salvestan oma hääle Khuu jaoks, et minu tai keele tõlked kõlaksid kohe esimesest sõnast minu moodi.\""
            }
            return "Read aloud naturally for 6–8 seconds: \"Hey! I'm recording my voice for Khuu so my Thai translations sound just like me from the very first word.\""
        case .th:
            if vm.settings.thSpeakerGender == .male {
                return "พูดตามธรรมชาติ 6–8 วินาที: \"สวัสดีครับ กำลังบันทึกเสียงไว้ใน Khuu เพื่อให้คำแปลฟังดูเป็นธรรมชาติเหมือนเสียงตัวเองตั้งแต่คำแรกเลย\""
            }
            return "พูดตามธรรมชาติ 6–8 วินาที: \"สวัสดีค่ะ กำลังบันทึกเสียงไว้ใน Khuu เพื่อให้คำแปลฟังดูเป็นธรรมชาติเหมือนเสียงตัวเองตั้งแต่คำแรกเลย\""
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

    private var deleteDialogTitle: String {
        "Delete saved voice?"
    }

    private func deleteDialogMessage(for slot: SavedVoiceSlot) -> String {
        switch slot {
        case .partner:
            return "This removes your cloned voice from the server. You can record a new sample anytime."
        case .th:
            return "This removes your partner's cloned voice from the server. You can record a new sample anytime."
        }
    }
}
