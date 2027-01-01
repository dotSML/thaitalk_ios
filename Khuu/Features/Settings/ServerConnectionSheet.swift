import KhuuCore
import SwiftUI
import UIKit
import Darwin

/// Cleartext HTTP/WS server URL policy (D5): only local/private-network hosts may use HTTP;
/// public cleartext endpoints are rejected in Server & Audio settings.
internal enum ServerCleartextPolicy {
    static let rejectionMessage = "Cleartext HTTP is only allowed for localhost, loopback, private LAN, link-local, or .local addresses. Use HTTPS for public servers."

    nonisolated static func normalizedURLAndComponents(
        for rawURL: String
    ) -> (url: String, components: URLComponents, scheme: String)? {
        guard let normalized = KhuuURLBuilder.normalizeBaseURLString(rawURL, allowBareHost: true),
              let components = URLComponents(string: normalized),
              let scheme = components.scheme?.lowercased() else {
            return nil
        }
        return (normalized, components, scheme)
    }

    nonisolated static func violation(for rawURL: String) -> String? {
        guard let normalized = normalizedURLAndComponents(for: rawURL) else {
            return nil
        }
        guard normalized.scheme == "http" || normalized.scheme == "ws" else { return nil }
        guard let host = normalized.components.host, isAllowedCleartextHost(host) else {
            return rejectionMessage
        }
        return nil
    }

    nonisolated static func isAllowedCleartextHost(_ rawHost: String) -> Bool {
        var host = rawHost.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        while host.hasSuffix(".") {
            host.removeLast()
        }
        guard !host.isEmpty else { return false }
        if host == "localhost" || host.hasSuffix(".localhost") {
            return true
        }
        if host.hasSuffix(".local") {
            return true
        }
        if let octets = parseIPv4(host) {
            return isAllowedPrivateOrLinkLocalIPv4(octets)
        }
        let ipv6 = host.hasPrefix("[") && host.hasSuffix("]")
            ? String(host.dropFirst().dropLast())
            : host
        if ipv6.contains(":") {
            return isAllowedPrivateOrLinkLocalIPv6(ipv6)
        }
        return false
    }

    nonisolated private static func parseIPv4(_ host: String) -> [UInt8]? {
        let parts = host.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 4 else { return nil }
        var octets: [UInt8] = []
        octets.reserveCapacity(4)
        for part in parts {
            guard !part.isEmpty,
                  part.count <= 3,
                  part.allSatisfy({ $0.isASCII && $0.isNumber }),
                  let value = UInt8(part) else {
                return nil
            }
            octets.append(value)
        }
        return octets
    }

    nonisolated private static func isAllowedPrivateOrLinkLocalIPv4(_ octets: [UInt8]) -> Bool {
        guard octets.count == 4 else { return false }
        switch (octets[0], octets[1]) {
        case (127, _):
            return true // loopback 127.0.0.0/8 (includes 127.0.0.1)
        case (10, _):
            return true // private 10.0.0.0/8
        case (172, 16...31):
            return true // private 172.16.0.0/12
        case (192, 168):
            return true // private 192.168.0.0/16
        case (169, 254):
            return true // link-local 169.254.0.0/16
        default:
            return false
        }
    }

    nonisolated private static func isAllowedPrivateOrLinkLocalIPv6(_ host: String) -> Bool {
        let withoutZone = host.split(separator: "%", maxSplits: 1).first.map(String.init) ?? host
        var address = in6_addr()
        guard inet_pton(AF_INET6, withoutZone, &address) == 1 else { return false }
        let bytes = withUnsafeBytes(of: address) { Array($0) }
        guard bytes.count == 16 else { return false }
        // ::1 loopback
        if bytes[0..<15].allSatisfy({ $0 == 0 }) && bytes[15] == 1 {
            return true
        }
        // fe80::/10 link-local
        if bytes[0] == 0xfe && (bytes[1] & 0xc0) == 0x80 {
            return true
        }
        // fc00::/7 unique local (ULA)
        if (bytes[0] & 0xfe) == 0xfc {
            return true
        }
        // IPv4-mapped ::ffff:a.b.c.d
        if bytes[0..<10].allSatisfy({ $0 == 0 }), bytes[10] == 0xff, bytes[11] == 0xff {
            return isAllowedPrivateOrLinkLocalIPv4(Array(bytes[12..<16]))
        }
        return false
    }
}

/// Server URLs (Khuu Live + Bangkok Text), shared Keychain Bearer API token ("Khuu Access"), iOS 26.2 audio route profile, and live provider status badges.
public struct ServerConnectionSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme
    @Bindable public var vm: ConversationViewModel
    public var offlineService: OfflineTranslationService?
    public var bangkokAPI: (any BangkokAPIProviding)?
    public var onBangkokCredentialsSaved: (() -> Void)?

    @State private var baseURLDraft: String = ""
    @State private var bangkokURLDraft: String = ""
    @State private var tokenDraft: String = ""
    @State private var showToken: Bool = false
    @State private var isTesting: Bool = false
    @State private var isPreparingOffline: Bool = false
    @State private var statusMessage: String? = nil
    @State private var statusSuccess: Bool = false
    @State private var bangkokStatusMessage: String? = nil
    @State private var bangkokStatusSuccess: Bool = false
    @State private var testTask: Task<Void, Never>?
    @State private var showUnsavedConfirm: Bool = false
    @State private var dismissAfterSave: Bool = false

    public init(
        vm: ConversationViewModel,
        offlineService: OfflineTranslationService? = nil,
        bangkokAPI: (any BangkokAPIProviding)? = nil,
        onBangkokCredentialsSaved: (() -> Void)? = nil
    ) {
        self.vm = vm
        self.offlineService = offlineService
        self.bangkokAPI = bangkokAPI
        self.onBangkokCredentialsSaved = onBangkokCredentialsSaved
    }

    nonisolated public static func formatSampleRate(_ hz: Int) -> String {
        guard hz > 0 else { return "—" }
        if hz % 1000 == 0 {
            return "\(hz / 1000) kHz"
        }
        return String(format: "%.1f kHz", Double(hz) / 1000.0)
    }

    private var cleartextPolicyMessage: String? {
        ServerCleartextPolicy.violation(for: baseURLDraft)
            ?? (bangkokAPI != nil ? ServerCleartextPolicy.violation(for: bangkokURLDraft) : nil)
    }

    private var isCleartextDraft: Bool {
        ServerCleartextPolicy.normalizedURLAndComponents(for: baseURLDraft)?.scheme == "http"
            || (bangkokAPI != nil && ServerCleartextPolicy.normalizedURLAndComponents(for: bangkokURLDraft)?.scheme == "http")
    }

    private var isCleartextTokenTransmission: Bool {
        let token = tokenDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        return !token.isEmpty && isCleartextDraft && cleartextPolicyMessage == nil
    }

    private var hasUnsavedCredentialDrafts: Bool {
        let savedURL = vm.api.currentBaseURLString()
        let savedToken = vm.api.currentAPIToken().trimmingCharacters(in: .whitespacesAndNewlines)
        let draftURL = KhuuURLBuilder.normalizeBaseURLString(baseURLDraft, allowBareHost: true) ?? baseURLDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        let draftToken = tokenDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        var changed = draftURL != savedURL || draftToken != savedToken
        if let bangkokAPI {
            let savedBangkokURL = bangkokAPI.currentBaseURLString()
            let draftBangkokURL = KhuuURLBuilder.normalizeBaseURLString(bangkokURLDraft, allowBareHost: true) ?? bangkokURLDraft.trimmingCharacters(in: .whitespacesAndNewlines)
            changed = changed || draftBangkokURL != savedBangkokURL
        }
        return changed
    }

    private var sharedAirPodsSplitStatus: String {
        guard vm.audioRoute.activeProfile == .sharedAirPods else {
            return "Waiting for stereo AirPods"
        }
        guard vm.audioRoute.isSharedAirPodsStereoReady,
              vm.audioRoute.effectiveProfile == .sharedAirPods else {
            return vm.audioRoute.effectiveProfile == .sharedAirPods
                ? "Waiting for A2DP stereo (\(vm.audioRoute.outputChannelCount) ch)…"
                : "Waiting for stereo AirPods"
        }
        let partnerLabel = vm.settings.partnerLanguage.fullLabel
        if vm.settings.dualRouteWearer == .thai {
            return "Active (Left: Thai · Right: \(partnerLabel))"
        }
        return "Active (Left: \(partnerLabel) · Right: Thai)"
    }

    public var body: some View {
        sheetContent
    }

    private var sheetContent: some View {
        NavigationStack {
            Form {
                headerSection
                providersSection
                backendServerSection
                audioRoutingSection
                offlineFallbackSection
            }
            .navigationTitle("Server & Audio")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button(vm.sessionConnection.capabilities != nil ? "Done" : "Close") {
                        if hasUnsavedCredentialDrafts {
                            showUnsavedConfirm = true
                        } else {
                            dismiss()
                        }
                    }
                    .fontWeight(.semibold)
                }
            }
            .confirmationDialog("Unsaved server changes", isPresented: $showUnsavedConfirm, titleVisibility: .visible) {
                Button("Save & Test") {
                    dismissAfterSave = true
                    testTask?.cancel()
                    testTask = Task { await testAndSaveConnection() }
                }
                Button("Discard Changes", role: .destructive) {
                    dismiss()
                }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text("Save and verify the new server URL and token before closing?")
            }
            .onAppear {
                baseURLDraft = vm.api.currentBaseURLString()
                bangkokURLDraft = bangkokAPI?.currentBaseURLString() ?? BangkokAPIClient.defaultBaseURL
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

    private var headerSection: some View {
        Section {
            KhuuSheetHeader(
                icon: "lock.shield.fill",
                tint: KhuuTheme.sunsetAccent(colorScheme),
                title: "Khuu Access",
                subtitle: "One shared token unlocks Khuu Live and Bangkok Text"
            )
        }
    }

    @ViewBuilder
    private var providersSection: some View {
        if let caps = vm.sessionConnection.capabilities {
            Section("Connected Providers") {
                LazyVGrid(
                    columns: [GridItem(.flexible(), spacing: 8), GridItem(.flexible(), spacing: 8)],
                    spacing: 8
                ) {
                    providerBadge("Soniox", ready: caps.providers.soniox)
                    providerBadge("Gemini", ready: caps.providers.gemini)
                    providerBadge("Anthropic", ready: caps.providers.anthropic)
                    providerBadge("OpenRouter", ready: caps.providers.openrouter)
                }
                .padding(.vertical, 4)
            }
        }
    }

    private var backendServerSection: some View {
        Section("Backends & Shared Auth") {
            if let policyMessage = cleartextPolicyMessage {
                KhuuAlertBanner(
                    tone: .error,
                    icon: "lock.slash.fill",
                    message: policyMessage
                )
                .listRowInsets(EdgeInsets())
                .listRowBackground(Color.clear)
            } else if isCleartextDraft {
                KhuuAlertBanner(
                    tone: .warning,
                    icon: "lock.open.fill",
                    message: isCleartextTokenTransmission
                        ? "Local cleartext HTTP: the Bearer token will be sent unencrypted. Use HTTPS unless this is a trusted local network."
                        : "Local cleartext HTTP: traffic is not encrypted. Use HTTPS when possible."
                )
                .listRowInsets(EdgeInsets())
                .listRowBackground(Color.clear)
            }

            VStack(alignment: .leading, spacing: 4) {
                Text("Khuu Live Server")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                TextField("https://khuu.sml.ee", text: $baseURLDraft)
                    .keyboardType(.URL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .disabled(isTesting)
            }

            if bangkokAPI != nil {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Bangkok Text Server")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.secondary)
                    TextField("https://bangkok-api.sml.ee", text: $bangkokURLDraft)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .disabled(isTesting)
                }
            }

            HStack(spacing: 8) {
                Group {
                    if showToken {
                        TextField("Shared API Token (KHUU_API_TOKEN)", text: $tokenDraft)
                    } else {
                        SecureField("Shared API Token (KHUU_API_TOKEN)", text: $tokenDraft)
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
                            .frame(minWidth: 44, minHeight: 44)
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
                        .frame(minWidth: 44, minHeight: 44)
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
                        ProgressView().controlSize(.small).tint(KhuuTheme.sunsetAccentInk(colorScheme))
                        Text("Testing & Unlocking…")
                            .fontWeight(.semibold)
                    } else {
                        Label("Save & Test Connection", systemImage: "checkmark.shield.fill")
                            .fontWeight(.bold)
                    }
                    Spacer()
                }
                .foregroundStyle(KhuuTheme.sunsetAccentInk(colorScheme))
                .padding(.vertical, 4)
            }
            .buttonStyle(.borderedProminent)
            .tint(KhuuTheme.sunsetAccent(colorScheme))
            .disabled(isTesting)

            if let statusMessage {
                KhuuAlertBanner(
                    tone: statusSuccess ? .success : .error,
                    message: statusMessage
                )
            }

            if let bangkokStatusMessage {
                KhuuAlertBanner(
                    tone: bangkokStatusSuccess ? .success : .warning,
                    message: bangkokStatusMessage
                )
            }
        }
    }

    private var audioRoutingSection: some View {
        Section("Audio Routing Profile (iOS 26.2)") {
            Picker("Profile", selection: Binding(
                get: { vm.sessionConnection.selectedAudioProfile },
                set: { vm.applyAudioProfile($0) }
            )) {
                ForEach(KhuuAudioProfile.allCases) { profile in
                    Text(profile.displayName).tag(profile)
                }
            }

            if vm.sessionConnection.selectedAudioProfile == .carAudio || vm.audioRoute.isCarAudioAvailable {
                LabeledContent("CarPlay Audio") {
                    if vm.audioRoute.isCarAudioRoute {
                        Text(vm.audioRoute.carPortName ?? "Connected")
                            .foregroundStyle(KhuuTheme.successText(colorScheme))
                            .fontWeight(.semibold)
                    } else if vm.audioRoute.isCarAudioAvailable {
                        Text("Detected")
                            .foregroundStyle(KhuuTheme.accentText(for: .th, colorScheme))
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

            if vm.sessionConnection.selectedAudioProfile == .dualRouteWhisper {
                Picker("Whisper Output", selection: $vm.settings.dualRouteOutputPolicy) {
                    ForEach(DualRouteOutputPolicy.allCases) { policy in
                        Text(policy.displayName).tag(policy)
                    }
                }
                .onChange(of: vm.settings.dualRouteOutputPolicy) { _, _ in
                    vm.persistSettings()
                }

                if vm.settings.dualRouteOutputPolicy == .splitByLanguage {
                    dualRouteWearerPicker(title: "AirPods Wearer")
                }

                LabeledContent(
                    "DualRoute Split",
                    value: vm.audioRoute.dualRouteTopology.supportsIndependentSplit
                        ? "Active (Speaker + Earbuds)"
                        : "Waiting for earbuds"
                )
            }

            if vm.sessionConnection.selectedAudioProfile == .sharedAirPods {
                dualRouteWearerPicker(title: "Left AirPod Wearer")

                LabeledContent("Shared AirPods Split", value: sharedAirPodsSplitStatus)

                if vm.audioRoute.effectiveProfile == .sharedAirPods,
                   !vm.audioRoute.isSharedAirPodsStereoReady {
                    Text("AirPods aren't on stereo A2DP yet. If this persists, disconnect and reconnect the AirPods (in mono call audio/HFP, left and right collapse).")
                        .font(.caption)
                        .foregroundStyle(KhuuTheme.warningText(colorScheme))
                }

                if UIAccessibility.isMonoAudioEnabled {
                    Text("Mono Audio is enabled in Accessibility — it merges left and right into both AirPods. Turn it off to split channels.")
                        .font(.caption)
                        .foregroundStyle(KhuuTheme.dangerText(colorScheme))
                }

                Text("Both AirPods must be out of the case and in ears. Turn off Mono Audio and Spatial Audio for clean left/right separation.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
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

            if vm.audioRoute.isVoiceIsolationWarningActive {
                HStack(alignment: .top, spacing: 6) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .accessibilityHidden(true)
                    Text("Voice Isolation can mute the person across the table. Wide Spectrum or Standard is recommended for tabletop and Gathering conversations.")
                }
                .font(.caption)
                .foregroundStyle(KhuuTheme.warningText(colorScheme))
            }

            LabeledContent("Input", value: vm.audioRoute.currentInputPortName)
            LabeledContent("Output", value: "\(vm.audioRoute.currentOutputPortSummary) · \(vm.audioRoute.outputChannelCount) ch")
            LabeledContent("Sample Rate", value: Self.formatSampleRate(vm.audioRoute.actualInputSampleRateHz))
            LabeledContent("Hardware Tail", value: "\(vm.audioRoute.outputLatencyMs) ms")

            if let notice = vm.audioRoute.fallbackNotice {
                Text(notice)
                    .font(.caption)
                    .foregroundStyle(KhuuTheme.warningText(colorScheme))
            }
            if let routeErr = vm.audioRoute.lastError {
                Text(routeErr)
                    .font(.caption)
                    .foregroundStyle(KhuuTheme.dangerText(colorScheme))
            }
        }
    }

    private func dualRouteWearerPicker(title: String) -> some View {
        Picker(title, selection: $vm.settings.dualRouteWearer) {
            Text("\(vm.settings.partnerLanguage.fullLabel) Speaker").tag(DualRouteEarbudWearer.partner)
            Text("Thai Speaker").tag(DualRouteEarbudWearer.thai)
        }
        .pickerStyle(.segmented)
        .onChange(of: vm.settings.dualRouteWearer) { _, _ in
            vm.persistSettings()
        }
    }

    @ViewBuilder
    private var offlineFallbackSection: some View {
        if let offlineService {
            Section("Offline Fallback (EN ↔ TH On-Device)") {
                LabeledContent("Apple Translation Pack") {
                    switch offlineService.packStatus {
                    case .installed:
                        Text("Installed").foregroundStyle(KhuuTheme.successText(colorScheme)).fontWeight(.semibold)
                    case .downloadable:
                        Text("Available to download").foregroundStyle(KhuuTheme.warningText(colorScheme))
                    case .unsupported:
                        Text("Unavailable on device").foregroundStyle(.secondary)
                    case .unknown:
                        Text("Checking…").foregroundStyle(.secondary)
                    }
                }

                LabeledContent("On-Device Speech Models") {
                    Text(offlineService.speechAssetsInstalled ? "Installed" : "Not Downloaded")
                        .foregroundStyle(offlineService.speechAssetsInstalled ? KhuuTheme.successText(colorScheme) : .secondary)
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

    private func providerBadge(_ name: String, ready: Bool) -> some View {
        HStack(spacing: 5) {
            Circle()
                .fill(ready ? Tw.emerald600 : Color.secondary.opacity(0.4))
                .frame(width: 7, height: 7)
                .accessibilityHidden(true)
            Text(name)
                .font(.caption.weight(.bold))
        }
        .foregroundStyle(ready ? KhuuTheme.successText(colorScheme) : .secondary)
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .frame(maxWidth: .infinity)
        .background(
            (ready ? Tw.emerald500 : Color.secondary).opacity(0.12),
            in: RoundedRectangle(cornerRadius: 10, style: .continuous)
        )
    }

    private func verifyKhuuConnection(
        baseURL: String,
        token: String
    ) async throws -> (HealthResponseDTO, LiveCapabilities) {
        let health = try await vm.api.checkHealth(baseURLOverride: baseURL)
        guard health.ok else {
            throw KhuuAPIError.httpStatus(503, "Khuu health check returned ok=false.")
        }
        let caps = try await vm.api.fetchLiveCapabilities(
            baseURLOverride: baseURL,
            tokenOverride: token
        )
        return (health, caps)
    }

    private func verifyBangkokConnection(
        baseURL: String?,
        token: String
    ) async -> Result<BangkokAuthStatusDTO, Error>? {
        guard let bangkokAPI, let baseURL else { return nil }
        do {
            _ = try await bangkokAPI.ping(baseURLOverride: baseURL)
            let auth = try await bangkokAPI.fetchAuthStatus(
                baseURLOverride: baseURL,
                tokenOverride: token
            )
            return .success(auth)
        } catch {
            return .failure(error)
        }
    }

    /// Validates and tests connectivity BEFORE persisting to Keychain so broken inputs never overwrite working credentials.
    private func testAndSaveConnection() async {
        statusMessage = nil
        bangkokStatusMessage = nil
        guard let normalizedURL = KhuuURLBuilder.normalizeBaseURLString(baseURLDraft, allowBareHost: true) else {
            statusSuccess = false
            statusMessage = KhuuAPIError.invalidBaseURL.localizedDescription
            return
        }
        if let policyMessage = ServerCleartextPolicy.violation(for: normalizedURL) {
            statusSuccess = false
            statusMessage = policyMessage
            return
        }

        var normalizedBangkokURL: String? = nil
        if bangkokAPI != nil {
            guard let bkkURL = KhuuURLBuilder.normalizeBaseURLString(bangkokURLDraft, allowBareHost: true) else {
                bangkokStatusSuccess = false
                bangkokStatusMessage = BangkokAPIError.invalidBaseURL.localizedDescription
                return
            }
            if let policyMessage = ServerCleartextPolicy.violation(for: bkkURL) {
                bangkokStatusSuccess = false
                bangkokStatusMessage = policyMessage
                return
            }
            normalizedBangkokURL = bkkURL
        }

        let tokenToCheck = tokenDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !tokenToCheck.isEmpty else {
            statusSuccess = false
            statusMessage = "Enter the shared API access token (KHUU_API_TOKEN) to continue."
            return
        }

        isTesting = true
        defer { isTesting = false }

        do {
            async let khuuCheck = verifyKhuuConnection(baseURL: normalizedURL, token: tokenToCheck)
            async let bangkokCheck = verifyBangkokConnection(baseURL: normalizedBangkokURL, token: tokenToCheck)

            let (_, caps) = try await khuuCheck
            let bangkokResult = await bangkokCheck
            guard !Task.isCancelled else { return }

            let prevURL = vm.api.currentBaseURLString()
            let prevBangkokURL = bangkokAPI?.currentBaseURLString()
            let prevToken = vm.api.currentAPIToken()
            let prevRawSavedURL = vm.keychain.readString(for: .serverBaseURL)
            let prevRawSavedBangkokURL = vm.keychain.readString(for: .bangkokBaseURL)
            let prevRawSavedToken = vm.keychain.readString(for: .backendAPIToken)

            // Persist verified credentials only after health + capabilities succeed; surface Keychain errors.
            do {
                try vm.keychain.saveString(normalizedURL, for: .serverBaseURL)
                try vm.keychain.saveString(tokenToCheck, for: .backendAPIToken)
                if let normalizedBangkokURL {
                    try vm.keychain.saveString(normalizedBangkokURL, for: .bangkokBaseURL)
                }
            } catch {
                if let prevRawSavedURL {
                    try? vm.keychain.saveString(prevRawSavedURL, for: .serverBaseURL)
                } else {
                    vm.keychain.delete(for: .serverBaseURL)
                }
                if let prevRawSavedBangkokURL {
                    try? vm.keychain.saveString(prevRawSavedBangkokURL, for: .bangkokBaseURL)
                } else {
                    vm.keychain.delete(for: .bangkokBaseURL)
                }
                if let prevRawSavedToken {
                    try? vm.keychain.saveString(prevRawSavedToken, for: .backendAPIToken)
                } else {
                    vm.keychain.delete(for: .backendAPIToken)
                }
                dismissAfterSave = false
                statusSuccess = false
                statusMessage = "Could not save credentials securely: \(error.localizedDescription)"
                return
            }
            baseURLDraft = normalizedURL
            if let normalizedBangkokURL {
                bangkokURLDraft = normalizedBangkokURL
            }
            tokenDraft = tokenToCheck

            vm.applyCapabilities(caps)
            if prevURL != normalizedURL || prevToken != tokenToCheck {
                vm.handleServerSettingsChanged()
            }
            if prevBangkokURL != normalizedBangkokURL || prevToken != tokenToCheck {
                onBangkokCredentialsSaved?()
            }

            let activeCount = caps.models.filter(\.available).count
            statusSuccess = true
            statusMessage = "Khuu Live: Connected! \(activeCount) live models ready."

            if let bangkokResult {
                switch bangkokResult {
                case .success(let auth):
                    let roleLabel = auth.isAdmin ? "Admin" : "User"
                    let userLabel = auth.username ?? "account"
                    bangkokStatusSuccess = true
                    bangkokStatusMessage = "Bangkok Text: Connected as \(userLabel) (\(roleLabel))."
                case .failure(let error):
                    bangkokStatusSuccess = false
                    bangkokStatusMessage = "Bangkok Text: \(error.localizedDescription)"
                }
            }

            if dismissAfterSave {
                dismissAfterSave = false
                dismiss()
            }
        } catch is CancellationError {
            return
        } catch {
            statusSuccess = false
            statusMessage = "Khuu Live: \(error.localizedDescription)"
        }
    }
}
