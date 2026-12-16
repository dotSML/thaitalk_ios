import SwiftUI

/// Server URL, Keychain Bearer API token ("Khuu Access"), iOS 26.2 audio route profile, and live provider status badges.
public struct ServerConnectionSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Bindable public var vm: ConversationViewModel
    public var offlineService: OfflineTranslationService?

    @State private var baseURLDraft: String = ""
    @State private var tokenDraft: String = ""
    @State private var showToken: Bool = false
    @State private var isTesting: Bool = false
    @State private var isPreparingOffline: Bool = false
    @State private var statusMessage: String? = nil
    @State private var statusSuccess: Bool = false
    @State private var testTask: Task<Void, Never>?

    public init(vm: ConversationViewModel, offlineService: OfflineTranslationService? = nil) {
        self.vm = vm
        self.offlineService = offlineService
    }

    nonisolated public static func formatSampleRate(_ hz: Int) -> String {
        guard hz > 0 else { return "—" }
        if hz % 1000 == 0 {
            return "\(hz / 1000) kHz"
        }
        return String(format: "%.1f kHz", Double(hz) / 1000.0)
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
                        .disabled(isTesting)

                    HStack(spacing: 8) {
                        Group {
                            if showToken {
                                TextField("API Access Token (KHUU_API_TOKEN)", text: $tokenDraft)
                            } else {
                                SecureField("API Access Token (KHUU_API_TOKEN)", text: $tokenDraft)
                            }
                        }
                        .textContentType(.password)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .disabled(isTesting)

                        if !tokenDraft.isEmpty {
                            Button {
                                tokenDraft = ""
                            } label: {
                                Image(systemName: "xmark.circle.fill")
                                    .foregroundStyle(.secondary)
                                    .frame(minWidth: 32, minHeight: 32)
                            }
                            .buttonStyle(.plain)
                            .disabled(isTesting)
                            .accessibilityLabel("Clear API token")
                        }

                        Button {
                            showToken.toggle()
                        } label: {
                            Image(systemName: showToken ? "eye.slash.fill" : "eye.fill")
                                .foregroundStyle(.secondary)
                                .frame(minWidth: 32, minHeight: 32)
                        }
                        .buttonStyle(.plain)
                        .disabled(isTesting)
                        .accessibilityLabel(showToken ? "Hide API token" : "Reveal API token")
                    }

                    Button {
                        testTask?.cancel()
                        testTask = Task { await testAndSaveConnection() }
                    } label: {
                        HStack {
                            Spacer()
                            if isTesting {
                                ProgressView().controlSize(.small).tint(.white)
                                Text("Testing & Unlocking…")
                                    .fontWeight(.semibold)
                            } else {
                                Label("Save & Test Connection", systemImage: "checkmark.shield.fill")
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
                            .frame(width: 44, height: 44)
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
                    LabeledContent("Sample Rate", value: Self.formatSampleRate(vm.audioRoute.actualInputSampleRateHz))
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

                        LabeledContent("On-Device Speech Models") {
                            Text(offlineService.speechAssetsInstalled ? "Installed" : "Not Downloaded")
                                .foregroundStyle(offlineService.speechAssetsInstalled ? Tw.emerald600 : .secondary)
                                .fontWeight(offlineService.speechAssetsInstalled ? .semibold : .regular)
                        }

                        if (!offlineService.isFullyReadyOffline) && offlineService.packStatus != .unsupported {
                            Button {
                                isPreparingOffline = true
                                Task {
                                    _ = await offlineService.prepareOfflineLanguagePack()
                                    isPreparingOffline = false
                                }
                            } label: {
                                HStack {
                                    Label(
                                        isPreparingOffline ? "Preparing Offline Packs…" : "Download EN ↔ TH Offline Packs",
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
                ToolbarItem(placement: .confirmationAction) {
                    Button(vm.capabilities != nil ? "Done" : "Close") {
                        dismiss()
                    }
                    .fontWeight(.semibold)
                }
            }
            .onAppear {
                baseURLDraft = vm.api.currentBaseURLString()
                tokenDraft = vm.api.currentAPIToken()
                vm.audioRoute.refreshRouteSnapshot()
            }
            .onDisappear {
                testTask?.cancel()
                testTask = nil
                vm.stopMicrophoneModeProbe()
            }
        }
    }

    private func providerBadge(_ name: String, ready: Bool) -> some View {
        HStack(spacing: 5) {
            Circle()
                .fill(ready ? Tw.emerald600 : Color.secondary.opacity(0.4))
                .frame(width: 7, height: 7)
                .accessibilityHidden(true)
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

    /// Validates and tests connectivity BEFORE persisting to Keychain so broken inputs never overwrite working credentials.
    private func testAndSaveConnection() async {
        statusMessage = nil
        guard let normalizedURL = KhuuURLBuilder.normalizeBaseURLString(baseURLDraft, allowBareHost: true) else {
            statusSuccess = false
            statusMessage = KhuuAPIError.invalidBaseURL.localizedDescription
            return
        }
        let tokenToCheck = tokenDraft.trimmingCharacters(in: .whitespacesAndNewlines)

        isTesting = true
        defer { isTesting = false }

        do {
            let health = try await vm.api.checkHealth(baseURLOverride: normalizedURL)
            guard !Task.isCancelled else { return }
            guard health.ok else {
                statusSuccess = false
                statusMessage = "Server health check returned ok=false."
                return
            }
            let caps = try await vm.api.fetchLiveCapabilities(
                baseURLOverride: normalizedURL,
                tokenOverride: tokenToCheck
            )
            guard !Task.isCancelled else { return }

            let prevURL = vm.api.currentBaseURLString()
            let prevToken = vm.api.currentAPIToken()

            // Persist verified credentials only after health + capabilities succeed.
            try? vm.keychain.saveString(normalizedURL, for: .serverBaseURL)
            if tokenToCheck.isEmpty {
                vm.keychain.delete(for: .backendAPIToken)
            } else {
                try? vm.keychain.saveString(tokenToCheck, for: .backendAPIToken)
            }
            baseURLDraft = normalizedURL

            // Reuse fetched capabilities directly (no duplicate network round-trip).
            vm.applyCapabilities(caps)
            if prevURL != normalizedURL || prevToken != tokenToCheck {
                vm.handleServerSettingsChanged()
            }

            let activeCount = caps.models.filter(\.available).count
            statusSuccess = true
            statusMessage = "Connected! \(activeCount) live models ready."
        } catch is CancellationError {
            return
        } catch {
            statusSuccess = false
            statusMessage = error.localizedDescription
        }
    }
}
