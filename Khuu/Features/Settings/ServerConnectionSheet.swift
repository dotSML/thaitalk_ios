import SwiftUI

/// Server URL, Keychain Bearer API token ("Khuu Access"), iOS 26.2 audio route profile, and live provider status badges.
public struct ServerConnectionSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Bindable public var vm: ConversationViewModel
    public var offlineService: OfflineTranslationService?

    @State private var baseURLDraft: String = ""
    @State private var tokenDraft: String = ""
    @State private var isTesting: Bool = false
    @State private var isPreparingOffline: Bool = false
    @State private var statusMessage: String? = nil
    @State private var statusSuccess: Bool = false

    public init(vm: ConversationViewModel, offlineService: OfflineTranslationService? = nil) {
        self.vm = vm
        self.offlineService = offlineService
    }

    public var body: some View {
        NavigationStack {
            Form {
                Section {
                    KhuuSheetHeader(
                        icon: "lock.shield.fill",
                        tint: KhuuTheme.deepTeal,
                        title: "Khuu Access",
                        subtitle: "Connect to your self-hosted Khuu translation server"
                    )
                }

                if let caps = vm.capabilities {
                    Section("Connected Providers") {
                        HStack(spacing: 8) {
                            providerBadge("Soniox", ready: caps.providers.soniox)
                            providerBadge("Gemini", ready: caps.providers.gemini)
                            providerBadge("Anthropic", ready: caps.providers.anthropic)
                        }
                        .padding(.vertical, 4)
                    }
                }

                Section("Khuu Backend Server") {
                    TextField("https://khuu.sml.ee", text: $baseURLDraft)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()

                    SecureField("API Access Token (KHUU_API_TOKEN)", text: $tokenDraft)
                        .textContentType(.password)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()

                    Button {
                        Task { await saveAndTestConnection() }
                    } label: {
                        HStack {
                            Spacer()
                            if isTesting {
                                ProgressView().controlSize(.small).tint(.white)
                                Text("Unlocking…")
                                    .fontWeight(.semibold)
                            } else {
                                Label("Unlock Khuu", systemImage: "checkmark.shield.fill")
                                    .fontWeight(.bold)
                            }
                            Spacer()
                        }
                        .padding(.vertical, 4)
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(KhuuTheme.deepTeal)
                    .disabled(isTesting)

                    if let statusMessage {
                        KhuuAlertBanner(
                            tone: statusSuccess ? .success : .error,
                            message: statusMessage
                        )
                    }
                }

                Section("Audio Routing Profile (iOS 26.2)") {
                    Picker("Profile", selection: Binding(
                        get: { vm.audioRoute.activeProfile },
                        set: { vm.applyAudioProfile($0) }
                    )) {
                        ForEach(KhuuAudioProfile.allCases) { profile in
                            Text(profile.displayName).tag(profile)
                        }
                    }

                    if vm.audioRoute.activeProfile == .carAudio || vm.audioRoute.isCarAudioAvailable {
                        LabeledContent("CarPlay Audio") {
                            if vm.audioRoute.isCarAudioRoute {
                                Text(vm.audioRoute.carPortName ?? "Connected")
                                    .foregroundStyle(Tw.emerald600)
                                    .fontWeight(.semibold)
                            } else if vm.audioRoute.isCarAudioAvailable {
                                Text("Detected")
                                    .foregroundStyle(KhuuTheme.deepTeal)
                                    .fontWeight(.semibold)
                            } else {
                                Text("Standby (uses Car / Bluetooth)")
                                    .foregroundStyle(.secondary)
                            }
                        }
                    }

                    Toggle("Auto-Switch on CarPlay", isOn: $vm.settings.autoCarAudioProfile)
                        .onChange(of: vm.settings.autoCarAudioProfile) { _, _ in
                            vm.persistSettings()
                            vm.audioRoute.syncAutoCarAudioProfileIfNeeded()
                        }

                    if vm.audioRoute.activeProfile == .dualRouteWhisper {
                        Picker("Whisper Output", selection: $vm.settings.dualRouteOutputPolicy) {
                            ForEach(DualRouteOutputPolicy.allCases) { policy in
                                Text(policy.displayName).tag(policy)
                            }
                        }
                        .onChange(of: vm.settings.dualRouteOutputPolicy) { _, _ in
                            vm.persistSettings()
                        }

                        if vm.settings.dualRouteOutputPolicy == .splitByLanguage {
                            Picker("AirPods Wearer", selection: $vm.settings.dualRouteWearer) {
                                Text("\(vm.settings.partnerLanguage.fullLabel) Speaker").tag(DualRouteEarbudWearer.partner)
                                Text("Thai Speaker").tag(DualRouteEarbudWearer.thai)
                            }
                            .pickerStyle(.segmented)
                            .onChange(of: vm.settings.dualRouteWearer) { _, _ in
                                vm.persistSettings()
                            }
                        }

                        LabeledContent(
                            "DualRoute Split",
                            value: vm.audioRoute.dualRouteTopology.supportsIndependentSplit
                                ? "Active (Speaker + Earbuds)"
                                : "Waiting for earbuds"
                        )
                    }

                    HStack {
                        Text("Output Route Picker")
                        Spacer()
                        SystemAudioRoutePickerButton()
                            .frame(width: 34, height: 34)
                    }

                    MicModePickerButton(
                        modeLabel: vm.audioRoute.microphoneModeLabel,
                        isVoiceIsolation: vm.audioRoute.effectiveMicrophoneMode == .voiceIsolation,
                        isPreparing: vm.audioRoute.isPreparingMicrophoneMode
                    ) {
                        Task {
                            await vm.presentSystemMicrophoneModes()
                        }
                    }

                    LabeledContent("Input", value: vm.audioRoute.currentInputPortName)
                    LabeledContent("Output", value: vm.audioRoute.currentOutputPortSummary)
                    LabeledContent("Sample Rate", value: "\(vm.audioRoute.actualInputSampleRateHz / 1000) kHz")
                    LabeledContent("Hardware Tail", value: "\(vm.audioRoute.outputLatencyMs) ms")

                    if let notice = vm.audioRoute.fallbackNotice {
                        Text(notice)
                            .font(.caption)
                            .foregroundStyle(KhuuTheme.amber)
                    }
                    if let routeErr = vm.audioRoute.lastError {
                        Text(routeErr)
                            .font(.caption)
                            .foregroundStyle(KhuuTheme.dangerRed)
                    }
                }

                if let offlineService {
                    Section("Offline Fallback (EN ↔ TH On-Device)") {
                        LabeledContent("Apple Translation Pack") {
                            switch offlineService.packStatus {
                            case .installed:
                                Text("Installed").foregroundStyle(Tw.emerald600).fontWeight(.semibold)
                            case .downloadable:
                                Text("Available to download").foregroundStyle(Tw.amber600)
                            case .unsupported:
                                Text("Unavailable on device").foregroundStyle(.secondary)
                            case .unknown:
                                Text("Checking…").foregroundStyle(.secondary)
                            }
                        }

                        if offlineService.packStatus != .installed && offlineService.packStatus != .unsupported {
                            Button {
                                isPreparingOffline = true
                                Task {
                                    _ = await offlineService.prepareOfflineLanguagePack()
                                    isPreparingOffline = false
                                }
                            } label: {
                                HStack {
                                    Label(
                                        isPreparingOffline ? "Preparing Offline Pack…" : "Download EN ↔ TH Offline Pack",
                                        systemImage: "arrow.down.circle"
                                    )
                                    if isPreparingOffline {
                                        Spacer()
                                        ProgressView().controlSize(.small)
                                    }
                                }
                            }
                            .disabled(isPreparingOffline)
                        }
                    }
                }
            }
            .navigationTitle("Server & Audio")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if vm.capabilities != nil {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Done") {
                            saveFieldsOnly()
                            dismiss()
                        }
                        .fontWeight(.semibold)
                    }
                }
            }
            .interactiveDismissDisabled(vm.capabilities == nil)
            .onAppear {
                baseURLDraft = vm.api.currentBaseURLString()
                tokenDraft = vm.api.currentAPIToken()
                vm.audioRoute.refreshRouteSnapshot()
            }
            .onDisappear {
                vm.stopMicrophoneModeProbe()
            }
        }
    }

    private func providerBadge(_ name: String, ready: Bool) -> some View {
        HStack(spacing: 5) {
            Circle()
                .fill(ready ? Tw.emerald600 : Color.secondary.opacity(0.4))
                .frame(width: 7, height: 7)
            Text(name)
                .font(.caption.weight(.bold))
        }
        .foregroundStyle(ready ? Tw.emerald600 : .secondary)
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .frame(maxWidth: .infinity)
        .background(
            (ready ? Tw.emerald500 : Color.secondary).opacity(0.12),
            in: RoundedRectangle(cornerRadius: 10, style: .continuous)
        )
    }

    private func saveFieldsOnly() {
        let cleanURL = baseURLDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        if !cleanURL.isEmpty {
            try? vm.keychain.saveString(cleanURL, for: .serverBaseURL)
        }
        let cleanToken = tokenDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        if cleanToken.isEmpty {
            vm.keychain.delete(for: .backendAPIToken)
        } else {
            try? vm.keychain.saveString(cleanToken, for: .backendAPIToken)
        }
    }

    private func saveAndTestConnection() async {
        saveFieldsOnly()
        isTesting = true
        statusMessage = nil
        defer { isTesting = false }

        let urlToCheck = baseURLDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        let tokenToCheck = tokenDraft.trimmingCharacters(in: .whitespacesAndNewlines)

        do {
            let health = try await vm.api.checkHealth(baseURLOverride: urlToCheck)
            guard health.ok else {
                statusSuccess = false
                statusMessage = "Server health check returned ok=false."
                return
            }
            let caps = try await vm.api.fetchLiveCapabilities(
                baseURLOverride: urlToCheck,
                tokenOverride: tokenToCheck
            )
            await vm.refreshCapabilities()
            let activeCount = caps.models.filter(\.available).count
            statusSuccess = true
            statusMessage = "Connected! \(activeCount) live models ready."
        } catch {
            statusSuccess = false
            statusMessage = error.localizedDescription
        }
    }
}
