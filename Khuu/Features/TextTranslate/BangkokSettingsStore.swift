import Foundation
import KhuuCore
import Observation

/// Manages Bangkok account auth status, server ping polling, and serialized settings sync (`GET/PUT /api/auth/settings`).
/// Preserves unknown web-only keys in `preservedExtraFields` and never blind-PUTs after a failed GET.
@MainActor
@Observable
public final class BangkokSettingsStore {
    public enum HydrationState: String, Sendable, Equatable {
        case idle
        case loading
        case loaded
        case failed
    }

    public private(set) var settings: BangkokAccountSettings = .default
    public private(set) var hydrationState: HydrationState = .idle
    public private(set) var persistenceWarning: Bool = false
    public private(set) var authStatus: BangkokAuthStatusDTO? = nil
    public private(set) var authUnauthorized: Bool = false
    public private(set) var serverOnline: Bool? = nil
    public private(set) var serverVersion: String? = nil

    public var isAdmin: Bool { authStatus?.isAdmin ?? false }
    public var remoteLoaded: Bool { hydrationState == .loaded }

    public var onUnauthorized: (() -> Void)?

    private static let defaultsKey = "khuu_bangkok_account_settings_v1"
    private static let saveDebounceDuration: Duration = .milliseconds(400)
    private static let pingIntervalDuration: Duration = .seconds(30)

    private let api: any BangkokAPIProviding
    private let defaults: UserDefaults
    private var lastSyncedRemoteJSON: String = ""
    private var settingsRevision: UInt64 = 0
    private var hydrationGeneration: UInt64 = 0
    private var saveTask: Task<Void, Never>?
    private var inFlightSave: Bool = false
    private var pendingFollowUpSave: Bool = false
    private var pingLoopTask: Task<Void, Never>?

    public init(api: any BangkokAPIProviding, defaults: UserDefaults = .standard) {
        self.api = api
        self.defaults = defaults
        self.settings = Self.readLocalCache(from: defaults)
    }

    // MARK: - Typed Mutators

    public func update(_ mutate: (inout BangkokAccountSettings) -> Void) {
        var next = settings
        mutate(&next)
        guard next != settings else { return }
        settings = next
        persistLocalCache(next)
        scheduleRemoteSaveIfHydrated()
    }

    public func setDirection(_ direction: BangkokDirection) {
        update { $0.direction = direction }
    }

    public func setModel(_ modelId: String) {
        let resolved = BangkokTranslationModelCatalog.findOption(modelId)?.id
            ?? BangkokTranslationModelCatalog.defaultModelId
        update { $0.model = resolved }
    }

    public func setBackTranslationModel(_ modelId: String) {
        let resolved = BangkokTranslationModelCatalog.findOption(modelId)?.id
            ?? BangkokTranslationModelCatalog.defaultBackTranslationModelId
        update { $0.backTranslationModel = resolved }
    }

    public func setReasoningEffort(_ effort: String) {
        let normalized = BangkokTranslationModelCatalog.normalizeReasoningEffort(
            for: settings.model,
            effort: effort
        )
        update { $0.reasoningEffort = normalized }
    }

    public func setMaxOutputTokens(_ value: Int?) {
        update { $0.maxOutputTokens = BangkokTranslationModelCatalog.normalizeMaxOutputTokens(value) }
    }

    public func setActivePartnerId(_ partnerId: Int?) {
        update { $0.activePartnerId = partnerId }
    }

    public func setExpandModifiers(_ expanded: Bool) {
        update { $0.expandModifiers = expanded }
    }

    public func setLocale(_ locale: String) {
        let normalized = (locale == "th") ? "th" : "en"
        update { $0.locale = normalized }
    }

    public func saveAdHocDefaults(_ options: BangkokMessageOptions) {
        update {
            $0.mood = options.mood
            $0.listenerAge = options.listenerAge
            $0.relationship = options.relationship
            $0.context = options.context
            $0.modifiers = options.modifiers
        }
    }

    // MARK: - Hydration & Auth

    public func refreshAuthAndSettings() async {
        hydrationGeneration &+= 1
        let gen = hydrationGeneration
        saveTask?.cancel()
        saveTask = nil

        await checkPing()
        guard gen == hydrationGeneration else { return }

        guard !api.currentAPIToken().isEmpty else {
            authStatus = nil
            hydrationState = .idle
            return
        }

        hydrationState = .loading
        let snapshotAtStart = settings.canonicalJSON()

        do {
            async let authCall = api.fetchAuthStatus()
            async let settingsCall = api.fetchAccountSettings()
            let (status, remoteRaw) = try await (authCall, settingsCall)
            guard gen == hydrationGeneration else { return }

            authStatus = status
            authUnauthorized = false

            let normalizedRemote = BangkokAccountSettings.normalize(from: remoteRaw, fallback: .default)
            lastSyncedRemoteJSON = normalizedRemote.canonicalJSON()

            if settings.canonicalJSON() == snapshotAtStart {
                settings = BangkokAccountSettings.normalize(from: remoteRaw, fallback: settings)
                persistLocalCache(settings)
            } else {
                // Preserve local edits made while GET was in flight; re-sync them now.
                var merged = settings
                for (key, val) in remoteRaw where !BangkokAccountSettings.knownKeys.contains(key) {
                    if merged.preservedExtraFields[key] == nil {
                        merged.preservedExtraFields[key] = val
                    }
                }
                settings = merged
                persistLocalCache(merged)
                scheduleRemoteSaveIfHydrated()
            }

            hydrationState = .loaded
            persistenceWarning = false
        } catch is CancellationError {
            return
        } catch let error as BangkokAPIError {
            guard gen == hydrationGeneration else { return }
            if case .unauthorized = error {
                authUnauthorized = true
                authStatus = nil
                hydrationState = .failed
                onUnauthorized?()
            } else {
                hydrationState = .failed
                persistenceWarning = true
            }
        } catch {
            guard gen == hydrationGeneration else { return }
            hydrationState = .failed
            persistenceWarning = true
        }
    }

    public func retryRemoteSettings() async {
        guard hydrationState != .loading else { return }
        await refreshAuthAndSettings()
    }

    public func handleCredentialsChanged() {
        hydrationGeneration &+= 1
        saveTask?.cancel()
        saveTask = nil
        lastSyncedRemoteJSON = ""
        authUnauthorized = false
        authStatus = nil
        hydrationState = .idle
        Task { await refreshAuthAndSettings() }
    }

    public func flushPendingSave() async {
        guard hydrationState == .loaded else { return }
        saveTask?.cancel()
        saveTask = nil
        await dispatchRemoteSave()
    }

    // MARK: - Server Ping Polling

    public func checkPing() async {
        do {
            let ping = try await api.ping()
            serverOnline = ping.isOk
            if let version = ping.version, !version.isEmpty {
                serverVersion = version
            }
        } catch is CancellationError {
            return
        } catch {
            serverOnline = false
        }
    }

    public func startPingPolling() {
        guard pingLoopTask == nil else { return }
        pingLoopTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                guard let self else { return }
                await self.checkPing()
                do {
                    try await Task.sleep(for: Self.pingIntervalDuration)
                } catch {
                    return
                }
            }
        }
    }

    public func stopPingPolling() {
        pingLoopTask?.cancel()
        pingLoopTask = nil
    }

    // MARK: - Private Sync

    private func scheduleRemoteSaveIfHydrated() {
        guard hydrationState == .loaded else { return }
        settingsRevision &+= 1
        let currentJSON = settings.canonicalJSON()
        guard currentJSON != lastSyncedRemoteJSON else { return }

        saveTask?.cancel()
        saveTask = Task { @MainActor [weak self] in
            do {
                try await Task.sleep(for: Self.saveDebounceDuration)
            } catch {
                return
            }
            guard let self else { return }
            self.saveTask = nil
            await self.dispatchRemoteSave()
        }
    }

    private func dispatchRemoteSave() async {
        guard hydrationState == .loaded else { return }
        if inFlightSave {
            pendingFollowUpSave = true
            return
        }

        let payload = settings.toWireObject()
        let payloadJSON = settings.canonicalJSON()
        guard payloadJSON != lastSyncedRemoteJSON else { return }

        let submittedRevision = settingsRevision
        let gen = hydrationGeneration
        inFlightSave = true
        defer {
            inFlightSave = false
            if pendingFollowUpSave {
                pendingFollowUpSave = false
                Task { @MainActor [weak self] in
                    await self?.dispatchRemoteSave()
                }
            }
        }

        do {
            _ = try await api.updateAccountSettings(payload)
            guard gen == hydrationGeneration else { return }
            if submittedRevision == settingsRevision && settings.canonicalJSON() == payloadJSON {
                lastSyncedRemoteJSON = payloadJSON
            }
            persistenceWarning = false
        } catch is CancellationError {
            return
        } catch let error as BangkokAPIError {
            guard gen == hydrationGeneration else { return }
            if case .unauthorized = error {
                authUnauthorized = true
                onUnauthorized?()
            } else {
                persistenceWarning = true
            }
        } catch {
            guard gen == hydrationGeneration else { return }
            persistenceWarning = true
        }
    }

    private func persistLocalCache(_ value: BangkokAccountSettings) {
        let data = try? JSONEncoder().encode(value.toWireObject())
        if let data, let str = String(data: data, encoding: .utf8) {
            defaults.set(str, forKey: Self.defaultsKey)
        }
    }

    private static func readLocalCache(from defaults: UserDefaults) -> BangkokAccountSettings {
        guard let str = defaults.string(forKey: defaultsKey),
              let data = str.data(using: .utf8),
              let raw = try? JSONDecoder().decode([String: BangkokJSONValue].self, from: data) else {
            return .default
        }
        return BangkokAccountSettings.normalize(from: raw, fallback: .default)
    }
}
