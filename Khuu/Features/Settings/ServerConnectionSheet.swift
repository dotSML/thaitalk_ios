import SwiftUI

/// Server URL, Keychain Bearer API token, iOS 26.2 audio route profile, and live connection check.
public struct ServerConnectionSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Bindable public var vm: ConversationViewModel

    @State private var baseURLDraft: String = ""
    @State private var tokenDraft: String = ""
    @State private var isTesting: Bool = false
    @State private var statusMessage: String? = nil
    @State private var statusSuccess: Bool = false

    public init(vm: ConversationViewModel) {
        self.vm = vm
    }

    public var body: some View {
        NavigationStack {
            Form {
                Section("Khuu Backend Server") {
                    TextField("https://khuu.sml.ee", text: $baseURLDraft)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()

                    SecureField("API Access Token (KHUU_API_TOKEN)", text: $tokenDraft)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()

                    Button {
                        Task { await saveAndTestConnection() }
                    } label: {
                        HStack {
                            if isTesting {
                                ProgressView().controlSize(.small)
                                Text("Testing Connection…")
                            } else {
                                Label("Save & Test Connection", systemImage: "checkmark.shield.fill")
                                    .fontWeight(.semibold)
                            }
                        }
                    }
                    .tint(KhuuTheme.teal)
                    .disabled(isTesting)

                    if let statusMessage {
                        HStack(spacing: 8) {
                            Image(systemName: statusSuccess ? "checkmark.circle.fill" : "xmark.octagon.fill")
                                .foregroundStyle(statusSuccess ? KhuuTheme.emerald : KhuuTheme.dangerRed)
                            Text(statusMessage)
                                .font(.footnote)
                        }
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

                    LabeledContent("Input", value: vm.audioRoute.currentInputPortName)
                    LabeledContent("Output", value: vm.audioRoute.currentOutputPortSummary)
                    LabeledContent("Est. Hardware Tail", value: "\(vm.audioRoute.outputLatencyMs) ms")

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

                if let caps = vm.capabilities {
                    Section("Server Providers") {
                        LabeledContent("Soniox", value: caps.providers.soniox ? "Ready" : "Unavailable")
                        LabeledContent("Gemini", value: caps.providers.gemini ? "Ready" : "Unavailable")
                        LabeledContent("Anthropic", value: caps.providers.anthropic ? "Ready" : "Unavailable")
                    }
                }
            }
            .navigationTitle("Server & Audio")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") {
                        saveFieldsOnly()
                        dismiss()
                    }
                }
            }
            .onAppear {
                baseURLDraft = vm.api.currentBaseURLString()
                tokenDraft = vm.api.currentAPIToken()
            }
        }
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
            statusMessage = "Connected! \(activeCount) live models ready (default: \(caps.defaultModel.fullLabel))."
        } catch {
            statusSuccess = false
            statusMessage = error.localizedDescription
        }
    }
}
