import AppIntents
import Foundation
import Security
import os

// MARK: - Dynamic App Group Resolution

/// Dynamic App Group + shared Keychain access-group resolution for the big CarPlay widget.
/// 100% `APPLICATION_EXTENSION_API_ONLY` safe (compiled into both `Khuu` and `KhuuWidgets`).
public enum KhuuAppGroupConfig: Sendable {
    public static let defaultGroupID = "group.ee.personal.khuu"
    public static let widgetKind = "KhuuCarPlayLiveWidget"
    public static let payloadFileName = "khuu_carplay_widget_v1.json"
    public static let keychainService = "ee.personal.khuu.carplay-widget"
    public static let keychainAccount = "live-snapshot-v1"
    public static let keychainGroupSuffix = "ee.personal.khuu.shared-widget"
    /// Single-source-of-truth stale window for `KhuuCarPlayLiveWidget` so quiet drives do not
    /// prematurely flip the widget to `ENDED` while Live is still active.
    public static let widgetActiveStaleIntervalSeconds: TimeInterval = 1_800
    public static let widgetMutedStaleIntervalSeconds: TimeInterval = 3_600

    /// Derives the host app's bundle identifier from either the main `.app` bundle or `KhuuWidgets.appex`.
    /// Under `iloader` (`isideload`), `ee.personal.khuu` -> `ee.personal.khuu.<TEAM>` and
    /// `ee.personal.khuu.widgets` -> `ee.personal.khuu.<TEAM>.widgets`.
    public static func hostBundleIdentifier(
        bundleIdentifier: String?,
        bundleURL: URL,
        parentBundleIdentifier: String? = nil
    ) -> String? {
        if bundleURL.pathExtension == "appex" {
            if let parentBundleIdentifier, !parentBundleIdentifier.isEmpty {
                return parentBundleIdentifier
            }
            let parentURL = bundleURL
                .deletingLastPathComponent() // PlugIns/
                .deletingLastPathComponent() // Khuu.app/
            if let parentID = Bundle(url: parentURL)?.bundleIdentifier, !parentID.isEmpty {
                return parentID
            }
            if let bundleIdentifier, let stripped = widgetsStrippedBundleID(bundleIdentifier) {
                return stripped
            }
        }
        if let bundleIdentifier, !bundleIdentifier.isEmpty {
            if let stripped = widgetsStrippedBundleID(bundleIdentifier) {
                return stripped
            }
            return bundleIdentifier
        }
        return nil
    }

    private static func widgetsStrippedBundleID(_ bundleIdentifier: String) -> String? {
        guard bundleIdentifier.hasSuffix(".widgets") else { return nil }
        let stripped = String(bundleIdentifier.dropLast(".widgets".count))
        return stripped.isEmpty ? nil : stripped
    }

    /// Ordered, deduplicated App Group candidates:
    /// 1) SideStore/AltStore `ALTAppGroups` Info.plist entries
    /// 2) Dynamic `"group.<hostBundleID>"` (resolves `group.ee.personal.khuu.<TEAM>` under `iloader`!)
    /// 3) Default `"group.ee.personal.khuu"` (paid Xcode / Simulator)
    public static func candidateGroupIDs(
        altAppGroups: [String]?,
        bundleIdentifier: String?,
        bundleURL: URL,
        parentBundleIdentifier: String? = nil
    ) -> [String] {
        var ordered: [String] = []
        func appendUnique(_ raw: String?) {
            guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !trimmed.isEmpty,
                  !ordered.contains(trimmed) else { return }
            ordered.append(trimmed)
        }
        for entry in altAppGroups ?? [] {
            appendUnique(entry)
        }
        if let hostID = hostBundleIdentifier(
            bundleIdentifier: bundleIdentifier,
            bundleURL: bundleURL,
            parentBundleIdentifier: parentBundleIdentifier
        ) {
            appendUnique("group.\(hostID)")
        }
        appendUnique(defaultGroupID)
        return ordered
    }

    public static func candidateGroupIDs(bundle: Bundle = .main) -> [String] {
        candidateGroupIDs(
            altAppGroups: bundle.object(forInfoDictionaryKey: "ALTAppGroups") as? [String],
            bundleIdentifier: bundle.bundleIdentifier,
            bundleURL: bundle.bundleURL
        )
    }

    private struct CachedContainer: Sendable {
        let groupID: String
        let url: URL
    }

    private static let cachedContainer = OSAllocatedUnfairLock<CachedContainer?>(initialState: nil)

    public static func resolvedContainer(
        fileManager: FileManager = .default,
        bundle: Bundle = .main
    ) -> (groupID: String, url: URL)? {
        let isDefaultContext = (fileManager === FileManager.default) && (bundle === Bundle.main)
        if isDefaultContext, let cached = cachedContainer.withLock({ $0 }) {
            return (groupID: cached.groupID, url: cached.url)
        }
        for groupID in candidateGroupIDs(bundle: bundle) {
            if let url = fileManager.containerURL(forSecurityApplicationGroupIdentifier: groupID) {
                if isDefaultContext {
                    cachedContainer.withLock { $0 = CachedContainer(groupID: groupID, url: url) }
                }
                return (groupID, url)
            }
        }
        return nil
    }
}

// MARK: - Shared Payload

public struct KhuuSharedWidgetPayload: Codable, Equatable, Sendable {
    public var updatedAt: Date
    public var isSessionActive: Bool
    public var state: KhuuLiveActivityAttributes.ContentState
    public var previousTurnTranslated: String
    public var previousTurnOriginal: String

    public init(
        updatedAt: Date = Date(),
        isSessionActive: Bool,
        state: KhuuLiveActivityAttributes.ContentState,
        previousTurnTranslated: String = "",
        previousTurnOriginal: String = ""
    ) {
        self.updatedAt = updatedAt
        self.isSessionActive = isSessionActive
        self.state = state
        self.previousTurnTranslated = previousTurnTranslated
        self.previousTurnOriginal = previousTurnOriginal
    }
}

// MARK: - Shared Store (App Group JSON Primary + Keychain Access Group Fallback)

public enum KhuuSharedWidgetStore {
    private enum TeamPrefixProbeState: Sendable {
        case unknown
        case unavailable
        case resolved(String)
    }

    private static let teamPrefixState = OSAllocatedUnfairLock<TeamPrefixProbeState>(initialState: .unknown)
    private static let probeService = "ee.personal.khuu.team-prefix-probe"
    private static let probeAccount = "probe"
    private static let invalidProbeStatus = OSStatus(-1)

    // MARK: Public API

    @discardableResult
    public static func write(
        _ payload: KhuuSharedWidgetPayload,
        directoryOverride: URL? = nil,
        containerURLProvider: () -> URL? = { KhuuAppGroupConfig.resolvedContainer()?.url },
        allowKeychainFallback: Bool = true
    ) -> Bool {
        guard let encoded = try? JSONEncoder().encode(payload) else { return false }

        if let directory = directoryOverride ?? containerURLProvider() {
            do {
                try FileManager.default.createDirectory(
                    at: directory,
                    withIntermediateDirectories: true
                )
                let fileURL = directory.appendingPathComponent(
                    KhuuAppGroupConfig.payloadFileName,
                    isDirectory: false
                )
                try encoded.write(
                    to: fileURL,
                    options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication]
                )
                return true
            } catch {
                return false
            }
        }

        guard allowKeychainFallback else { return false }
        return keychainWrite(encoded)
    }

    public static func read(
        directoryOverride: URL? = nil,
        containerURLProvider: () -> URL? = { KhuuAppGroupConfig.resolvedContainer()?.url },
        allowKeychainFallback: Bool = true
    ) -> KhuuSharedWidgetPayload? {
        if let directory = directoryOverride ?? containerURLProvider() {
            let fileURL = directory.appendingPathComponent(
                KhuuAppGroupConfig.payloadFileName,
                isDirectory: false
            )
            guard let data = try? Data(contentsOf: fileURL) else { return nil }
            return try? JSONDecoder().decode(KhuuSharedWidgetPayload.self, from: data)
        }

        guard allowKeychainFallback else { return nil }
        return keychainRead()
    }

    public static func clear(
        directoryOverride: URL? = nil,
        containerURLProvider: () -> URL? = { KhuuAppGroupConfig.resolvedContainer()?.url },
        allowKeychainFallback: Bool = true
    ) {
        if let directory = directoryOverride ?? containerURLProvider() {
            let fileURL = directory.appendingPathComponent(
                KhuuAppGroupConfig.payloadFileName,
                isDirectory: false
            )
            try? FileManager.default.removeItem(at: fileURL)
            return
        }

        guard allowKeychainFallback, let accessGroup = resolveKeychainAccessGroup() else { return }
        let query = keychainBaseQuery(accessGroup: accessGroup)
        _ = SecItemDelete(query as CFDictionary)
    }

    public static func isAvailable(
        directoryOverride: URL? = nil,
        containerURLProvider: () -> URL? = { KhuuAppGroupConfig.resolvedContainer()?.url },
        allowKeychainFallback: Bool = true
    ) -> Bool {
        if let directory = directoryOverride ?? containerURLProvider() {
            var isDirectory: ObjCBool = false
            if FileManager.default.fileExists(atPath: directory.path, isDirectory: &isDirectory) {
                return isDirectory.boolValue
            }
            return (try? FileManager.default.createDirectory(
                at: directory,
                withIntermediateDirectories: true
            )) != nil
        }

        guard allowKeychainFallback else { return false }
        return resolveKeychainAccessGroup() != nil
    }

    // MARK: Keychain Fallback

    private static func resolveKeychainAccessGroup() -> String? {
        let cached = teamPrefixState.withLock { $0 }
        switch cached {
        case .resolved(let prefix):
            return accessGroupString(prefix: prefix)
        case .unavailable:
            return nil
        case .unknown:
            break
        }

        let probed: TeamPrefixProbeState
        if let prefix = probeTeamPrefix() {
            probed = .resolved(prefix)
        } else {
            probed = .unavailable
        }

        let settled = teamPrefixState.withLock { current -> TeamPrefixProbeState in
            if case .unknown = current {
                current = probed
            }
            return current
        }

        if case .resolved(let prefix) = settled {
            return accessGroupString(prefix: prefix)
        }
        return nil
    }

    private static func accessGroupString(prefix: String) -> String {
        "\(prefix).\(KhuuAppGroupConfig.keychainGroupSuffix)"
    }

    private static func keychainBaseQuery(accessGroup: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: KhuuAppGroupConfig.keychainService,
            kSecAttrAccount as String: KhuuAppGroupConfig.keychainAccount,
            kSecAttrAccessGroup as String: accessGroup
        ]
    }

    /// Discovers the signing Team ID prefix without ever passing a wildcard `kSecAttrAccessGroup`.
    /// The result (including `.unavailable` on unsigned Simulators) is cached in `teamPrefixState`.
    private static func probeTeamPrefix() -> String? {
        let baseQuery: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: probeService,
            kSecAttrAccount as String: probeAccount
        ]

        let initial = copyProbeTeamPrefix(baseQuery: baseQuery)
        if initial.status == errSecSuccess, let prefix = initial.prefix {
            return prefix
        }
        guard initial.status == errSecItemNotFound else { return nil }

        let addQuery: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: probeService,
            kSecAttrAccount as String: probeAccount,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
            kSecValueData as String: Data("probe".utf8)
        ]
        let addStatus = SecItemAdd(addQuery as CFDictionary, nil)
        guard addStatus == errSecSuccess || addStatus == errSecDuplicateItem else { return nil }

        let retried = copyProbeTeamPrefix(baseQuery: baseQuery)
        guard retried.status == errSecSuccess else { return nil }
        return retried.prefix
    }

    private static func copyProbeTeamPrefix(
        baseQuery: [String: Any]
    ) -> (status: OSStatus, prefix: String?) {
        var query = baseQuery
        query[kSecReturnAttributes as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        guard status == errSecSuccess else {
            return (status, nil)
        }
        guard let attributes = result as? [String: Any],
              let accessGroup = attributes[kSecAttrAccessGroup as String] as? String,
              let dotIndex = accessGroup.firstIndex(of: ".") else {
            return (Self.invalidProbeStatus, nil)
        }
        let prefix = String(accessGroup[..<dotIndex])
        guard !prefix.isEmpty else { return (Self.invalidProbeStatus, nil) }
        return (status, prefix)
    }

    private static func updateKeychainItem(
        query: [String: Any],
        attributes: [String: Any]
    ) -> Bool {
        SecItemUpdate(query as CFDictionary, attributes as CFDictionary) == errSecSuccess
    }

    private static func keychainWrite(_ data: Data) -> Bool {
        guard let accessGroup = resolveKeychainAccessGroup() else { return false }
        let query = keychainBaseQuery(accessGroup: accessGroup)
        let updateAttributes: [String: Any] = [
            kSecValueData as String: data
        ]

        let updateStatus = SecItemUpdate(
            query as CFDictionary,
            updateAttributes as CFDictionary
        )
        if updateStatus == errSecSuccess {
            return true
        }
        if updateStatus == errSecDuplicateItem {
            return updateKeychainItem(query: query, attributes: updateAttributes)
        }
        guard updateStatus == errSecItemNotFound else { return false }

        var addQuery = query
        addQuery[kSecValueData as String] = data
        addQuery[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let addStatus = SecItemAdd(addQuery as CFDictionary, nil)
        if addStatus == errSecSuccess {
            return true
        }
        if addStatus == errSecDuplicateItem {
            return updateKeychainItem(query: query, attributes: updateAttributes)
        }
        return false
    }

    private static func keychainRead() -> KhuuSharedWidgetPayload? {
        guard let accessGroup = resolveKeychainAccessGroup() else { return nil }
        var query = keychainBaseQuery(accessGroup: accessGroup)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        guard status == errSecSuccess, let data = result as? Data else { return nil }
        return try? JSONDecoder().decode(KhuuSharedWidgetPayload.self, from: data)
    }
}

// MARK: - Dedicated AudioPlaybackIntents for the Big CarPlay Widget

public struct KhuuWidgetStartLiveIntent: AudioPlaybackIntent {
    public static let title: LocalizedStringResource = "Start Khuu Live"
    public static let description = IntentDescription("Starts the hands-free Khuu live interpreter from the big CarPlay widget.")
    public static let isDiscoverable: Bool = false
    public static let openAppWhenRun: Bool = false

    public init() {}

    @MainActor
    public func perform() async throws -> some IntentResult {
        await KhuuLiveActivityActionBus.shared.handleWidgetAudioAction(.startLive)
        return .result()
    }
}

public struct KhuuWidgetToggleMuteIntent: AudioPlaybackIntent {
    public static let title: LocalizedStringResource = "Toggle Khuu Widget Mute"
    public static let description = IntentDescription("Mutes or resumes the Khuu live interpreter from the big CarPlay widget.")
    public static let isDiscoverable: Bool = false
    public static let openAppWhenRun: Bool = false

    public init() {}

    @MainActor
    public func perform() async throws -> some IntentResult {
        await KhuuLiveActivityActionBus.shared.handleWidgetAudioAction(.toggleMute)
        return .result()
    }
}

public struct KhuuWidgetReplayLastIntent: AudioPlaybackIntent {
    public static let title: LocalizedStringResource = "Replay Last Khuu Translation"
    public static let description = IntentDescription("Replays the most recent translated phrase from the big CarPlay widget.")
    public static let isDiscoverable: Bool = false
    public static let openAppWhenRun: Bool = false

    public init() {}

    @MainActor
    public func perform() async throws -> some IntentResult {
        await KhuuLiveActivityActionBus.shared.handleWidgetAudioAction(.replayLast)
        return .result()
    }
}

public struct KhuuWidgetStopLiveIntent: AudioPlaybackIntent {
    public static let title: LocalizedStringResource = "Stop Khuu Live"
    public static let description = IntentDescription("Ends the active Khuu live interpreter session from the big CarPlay widget.")
    public static let isDiscoverable: Bool = false
    public static let openAppWhenRun: Bool = false

    public init() {}

    @MainActor
    public func perform() async throws -> some IntentResult {
        await KhuuLiveActivityActionBus.shared.handleWidgetAudioAction(.stopLive)
        return .result()
    }
}
