import KhuuCore
import Foundation
import os

/// Persists non-secret Khuu user settings, speaker memory, dev settings, and recent conversation turns.
public final class LocalPersistence: @unchecked Sendable {
    private enum Keys {
        static let settings = "khuu_user_settings_v1"
        static let memory = "khuu_speaker_memory_v1"
        static let turns = "khuu_conversation_turns_v1"
        static let deviceId = "khuu_device_id_v1"
        static let devSettings = "khuu_dev_settings_v1"
        static let savedWalkieRoomsByServer = "khuu_walkie_saved_rooms_by_server_v2"
        static let walkieMyLang = "khuu_walkie_my_lang_v1"
        static let walkieMyName = "khuu_walkie_my_name_v1"
        static let walkieMyGender = "khuu_walkie_my_gender_v1"
        static let walkieAutoPlay = "khuu_walkie_auto_play_v1"
        static let audioProfile = "khuu_audio_profile_v1"
        static let panesSwapped = "khuu_panes_swapped_v1"
        static let sideBySide = AppOrientationPolicy.sideBySideDefaultsKey
    }

    private enum FileNames {
        static let turns = "conversation-turns.json"
        static let speakerMemory = "speaker-memory.json"
    }

    private struct Cache {
        var turns: [ConversationTurn]?
        var speakerMemory: SpeakerMemory?
    }

    private struct PendingTurnsState {
        var snapshot: [ConversationTurn]?
        var workItem: DispatchWorkItem?
        var generation: UInt64 = 0
    }

    public static let defaultServerURL = "https://khuu.sml.ee"
    internal static let quarantineRetentionLimit = 5
    private static let maxStoredTurns = 50
    private static let maxStoredSpeakerVocabulary = 200

    private static let logger = Logger(subsystem: "ee.personal.khuu", category: "LocalPersistence")
    private static let deviceIdLock = OSAllocatedUnfairLock<Void>(initialState: ())
    private static let preparedDirectoriesLock = OSAllocatedUnfairLock<Set<URL>>(initialState: [])

    private struct UncheckedSendableBox<Value>: @unchecked Sendable {
        let value: Value
    }

    private let defaults: UserDefaults
    private let storageDirectoryOverride: URL?
    private let turnsSaveDebounceMs: Int
    private let cacheLock = OSAllocatedUnfairLock(initialState: Cache())
    private let pendingTurnsLock = OSAllocatedUnfairLock(uncheckedState: PendingTurnsState())
    private let turnsDiskWriteCount = OSAllocatedUnfairLock(initialState: 0)
    private let storageQueue = DispatchQueue(label: "ee.personal.khuu.local-persistence.storage", qos: .utility)
    private let storageQueueKey = DispatchSpecificKey<Bool>()

    internal var turnsDiskWriteCountForTesting: Int {
        turnsDiskWriteCount.withLock { $0 }
    }

    public init(
        defaults: UserDefaults = .standard,
        storageDirectory: URL? = nil,
        turnsSaveDebounceMs: Int? = nil
    ) {
        self.defaults = defaults
        self.storageDirectoryOverride = storageDirectory
        if let turnsSaveDebounceMs {
            self.turnsSaveDebounceMs = max(0, turnsSaveDebounceMs)
        } else {
            // Production coalesces turnComplete + ~1s-later phonetic enrichment into one
            // disk write; isolated temp-directory tests stay instantaneous/deterministic.
            self.turnsSaveDebounceMs = storageDirectory == nil ? 1_500 : 0
        }
        storageQueue.setSpecific(key: storageQueueKey, value: true)
    }

    public func loadSettings() -> UserSettings {
        readCodable(UserSettings.self, forKey: Keys.settings) ?? UserSettings()
    }

    public func saveSettings(_ settings: UserSettings) {
        writeCodable(settings, forKey: Keys.settings)
    }

    public func loadSpeakerMemory() -> SpeakerMemory {
        if let cached = cacheLock.withLock({ $0.speakerMemory }) {
            return cached
        }
        if let disk = readProtectedCodable(SpeakerMemory.self, fileName: FileNames.speakerMemory) {
            let bounded = Self.boundedSpeakerMemory(disk)
            cacheLock.withLock { $0.speakerMemory = bounded }
            defaults.removeObject(forKey: Keys.memory)
            return bounded
        }
        if let legacyData = defaults.data(forKey: Keys.memory),
           let legacy = try? JSONDecoder().decode(SpeakerMemory.self, from: legacyData) {
            let bounded = Self.boundedSpeakerMemory(legacy)
            if persistCodableSync(bounded, fileName: FileNames.speakerMemory) {
                defaults.removeObject(forKey: Keys.memory)
            }
            cacheLock.withLock { $0.speakerMemory = bounded }
            return bounded
        }
        let empty = SpeakerMemory()
        cacheLock.withLock { $0.speakerMemory = empty }
        return empty
    }

    public func saveSpeakerMemory(_ memory: SpeakerMemory) {
        let bounded = Self.boundedSpeakerMemory(memory)
        cacheLock.withLock { $0.speakerMemory = bounded }
        persistCodableAsync(bounded, fileName: FileNames.speakerMemory)
    }

    public func loadTurns() -> [ConversationTurn] {
        if let cached = cacheLock.withLock({ $0.turns }) {
            return cached
        }
        if let disk = readProtectedCodable([ConversationTurn].self, fileName: FileNames.turns) {
            let bounded = Array(disk.suffix(Self.maxStoredTurns))
            cacheLock.withLock { $0.turns = bounded }
            defaults.removeObject(forKey: Keys.turns)
            return bounded
        }
        if let legacyData = defaults.data(forKey: Keys.turns),
           let legacy = try? JSONDecoder().decode([ConversationTurn].self, from: legacyData) {
            let bounded = Array(legacy.suffix(Self.maxStoredTurns))
            if persistCodableSync(bounded, fileName: FileNames.turns) {
                defaults.removeObject(forKey: Keys.turns)
            }
            cacheLock.withLock { $0.turns = bounded }
            return bounded
        }
        cacheLock.withLock { $0.turns = [] }
        return []
    }

    public func saveTurns(_ turns: [ConversationTurn]) {
        let bounded = Array(turns.suffix(Self.maxStoredTurns))
        cacheLock.withLock { $0.turns = bounded }
        guard let directory = storageDirectory else {
            clearPendingTurns()
            return
        }
        if turnsSaveDebounceMs <= 0 {
            clearPendingTurns()
            persistCodableAsync(bounded, fileName: FileNames.turns)
            return
        }
        let workItem: DispatchWorkItem = pendingTurnsLock.withLockUnchecked { state in
            state.workItem?.cancel()
            state.generation &+= 1
            let generation = state.generation
            state.snapshot = bounded
            let item = DispatchWorkItem { [weak self] in
                self?.commitPendingTurns(generation: generation, directory: directory)
            }
            state.workItem = item
            return item
        }
        storageQueue.asyncAfter(
            deadline: .now() + .milliseconds(turnsSaveDebounceMs),
            execute: workItem
        )
    }

    private func clearPendingTurns() {
        pendingTurnsLock.withLockUnchecked { state in
            state.workItem?.cancel()
            state.workItem = nil
            state.snapshot = nil
            state.generation &+= 1
        }
    }

    private func commitPendingTurns(generation: UInt64, directory: URL) {
        let snapshot: [ConversationTurn]? = pendingTurnsLock.withLockUnchecked { state in
            guard state.generation == generation, let pending = state.snapshot else { return nil }
            state.snapshot = nil
            state.workItem = nil
            return pending
        }
        guard let snapshot else { return }
        let url = turnsURL(in: directory)
        writeTurnsSync(snapshot, to: url, directory: directory)
    }

    private func turnsURL(in directory: URL) -> URL {
        directory.appendingPathComponent(FileNames.turns)
    }

    private func flushPendingTurnsOnStorageQueue() {
        let snapshot: [ConversationTurn]? = pendingTurnsLock.withLockUnchecked { state in
            state.workItem?.cancel()
            state.workItem = nil
            state.generation &+= 1
            let pending = state.snapshot
            state.snapshot = nil
            return pending
        }
        guard let snapshot, let directory = storageDirectory else { return }
        let url = turnsURL(in: directory)
        writeTurnsSync(snapshot, to: url, directory: directory)
    }

    private func writeTurnsSync(_ turns: [ConversationTurn], to url: URL, directory: URL) {
        let data: Data
        do {
            data = try JSONEncoder().encode(turns)
        } catch {
            Self.logger.error(
                "Failed to encode \(FileNames.turns, privacy: .public): \(error.localizedDescription, privacy: .public)"
            )
            return
        }
        if Self.writeProtectedAtomically(data, to: url, directory: directory) {
            turnsDiskWriteCount.withLock { $0 += 1 }
        } else {
            Self.logger.error("Failed to persist \(FileNames.turns, privacy: .public)")
        }
    }

    public func loadDevSettings() -> DevSettingsState {
        readCodable(DevSettingsState.self, forKey: Keys.devSettings) ?? DevSettingsState()
    }

    public func saveDevSettings(_ state: DevSettingsState) {
        writeCodable(state, forKey: Keys.devSettings)
    }

    public func loadSavedWalkieRoom(serverScope: String) -> String? {
        let map = defaults.dictionary(forKey: Keys.savedWalkieRoomsByServer) as? [String: String]
        return map?[serverScope]
    }

    public func saveWalkieRoom(_ code: String?, serverScope: String) {
        var map = (defaults.dictionary(forKey: Keys.savedWalkieRoomsByServer) as? [String: String]) ?? [:]
        if let code, !code.isEmpty {
            map[serverScope] = code.uppercased()
        } else {
            map.removeValue(forKey: serverScope)
        }
        if map.isEmpty {
            defaults.removeObject(forKey: Keys.savedWalkieRoomsByServer)
        } else {
            defaults.set(map, forKey: Keys.savedWalkieRoomsByServer)
        }
    }

    public func loadWalkieMyLang() -> LanguageCode {
        guard let raw = defaults.string(forKey: Keys.walkieMyLang),
              let lang = LanguageCode(rawValue: raw) else {
            return .en
        }
        return lang
    }

    public func saveWalkieMyLang(_ lang: LanguageCode) {
        defaults.set(lang.rawValue, forKey: Keys.walkieMyLang)
    }

    public func loadWalkieMyName() -> String {
        defaults.string(forKey: Keys.walkieMyName) ?? "You"
    }

    public func saveWalkieMyName(_ name: String) {
        defaults.set(name, forKey: Keys.walkieMyName)
    }

    public func loadWalkieMyGender() -> SpeakerGender {
        guard let raw = defaults.string(forKey: Keys.walkieMyGender),
              let gender = SpeakerGender(rawValue: raw) else {
            return .neutral
        }
        return gender
    }

    public func saveWalkieMyGender(_ gender: SpeakerGender) {
        defaults.set(gender.rawValue, forKey: Keys.walkieMyGender)
    }

    public func loadWalkieAutoPlay() -> Bool {
        defaults.bool(forKey: Keys.walkieAutoPlay)
    }

    public func saveWalkieAutoPlay(_ enabled: Bool) {
        defaults.set(enabled, forKey: Keys.walkieAutoPlay)
    }

    public func loadPanesSwapped() -> Bool {
        defaults.bool(forKey: Keys.panesSwapped)
    }

    public func savePanesSwapped(_ swapped: Bool) {
        defaults.set(swapped, forKey: Keys.panesSwapped)
    }

    public func loadSideBySide() -> Bool {
        defaults.bool(forKey: Keys.sideBySide)
    }

    public func saveSideBySide(_ sideBySide: Bool) {
        defaults.set(sideBySide, forKey: Keys.sideBySide)
    }

    public func loadAudioProfileRaw() -> String? {
        defaults.string(forKey: Keys.audioProfile)
    }

    public func saveAudioProfileRaw(_ raw: String) {
        defaults.set(raw, forKey: Keys.audioProfile)
    }

    public func loadOrCreateDeviceId(keychain: KeychainStore) -> String {
        Self.deviceIdLock.withLock {
            let isValid = { (id: String?) -> Bool in
                guard let id else { return false }
                return id.hasPrefix("dev_") && id.count == 14
            }
            if isValid(keychain.readString(for: .deviceId)),
               let existing = keychain.readString(for: .deviceId) {
                defaults.set(existing, forKey: Keys.deviceId)
                return existing
            }
            if let fallback = defaults.string(forKey: Keys.deviceId), isValid(fallback) {
                do {
                    try keychain.saveString(fallback, for: .deviceId)
                } catch {
                    Self.logger.error("Failed to mirror deviceId into Keychain: \(error.localizedDescription, privacy: .public)")
                }
                return fallback
            }
            let alphabet = Array("abcdefghjkmnpqrstuvwxyz23456789")
            var suffix = ""
            for _ in 0..<10 {
                let idx = Int.random(in: 0..<alphabet.count)
                suffix.append(alphabet[idx])
            }
            let generated = "dev_\(suffix)"
            do {
                try keychain.saveString(generated, for: .deviceId)
            } catch {
                Self.logger.error("Failed to save deviceId in Keychain: \(error.localizedDescription, privacy: .public)")
            }
            defaults.set(generated, forKey: Keys.deviceId)
            return generated
        }
    }

    private static func boundedSpeakerMemory(_ memory: SpeakerMemory) -> SpeakerMemory {
        guard memory.vocabulary.count > Self.maxStoredSpeakerVocabulary else { return memory }
        var bounded = memory
        bounded.vocabulary = Array(memory.vocabulary.suffix(Self.maxStoredSpeakerVocabulary))
        return bounded
    }

    // MARK: - Protected Application Support storage

    private var storageDirectory: URL? {
        if let storageDirectoryOverride {
            return storageDirectoryOverride
        }
        guard let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first else {
            return nil
        }
        return base.appendingPathComponent("Khuu", isDirectory: true)
    }

    private func readProtectedCodable<T: Decodable>(_ type: T.Type, fileName: String) -> T? {
        guard let directory = storageDirectory else { return nil }
        let url = directory.appendingPathComponent(fileName)
        pruneQuarantineFiles(for: url)
        guard FileManager.default.fileExists(atPath: url.path) else { return nil }
        let data: Data
        do {
            data = try Data(contentsOf: url)
        } catch {
            Self.logger.error(
                "Failed to read \(fileName, privacy: .public): \(error.localizedDescription, privacy: .public)"
            )
            return nil
        }
        do {
            return try JSONDecoder().decode(type, from: data)
        } catch {
            Self.logger.error(
                "Failed to decode \(fileName, privacy: .public): \(error.localizedDescription, privacy: .public)"
            )
            quarantineCorruptFile(at: url)
            return nil
        }
    }

    /// Moves an undecodable persistence file aside instead of silently overwriting it on the next save.
    private func quarantineCorruptFile(at url: URL) {
        let fm = FileManager.default
        guard fm.fileExists(atPath: url.path) else { return }
        let backup = url.deletingLastPathComponent()
            .appendingPathComponent("\(url.lastPathComponent).corrupt-\(UUID().uuidString)")
        do {
            try fm.moveItem(at: url, to: backup)
            if !Self.applyFileProtection(to: backup) {
                Self.logger.error(
                    "Quarantined \(url.lastPathComponent, privacy: .public) but failed to set file protection"
                )
            }
            pruneQuarantineFiles(for: url)
        } catch {
            Self.logger.error(
                "Failed to quarantine \(url.lastPathComponent, privacy: .public): \(error.localizedDescription, privacy: .public)"
            )
        }
    }

    /// Keeps only the newest `quarantineRetentionLimit` quarantined copies for a file so repeated
    /// corruption cannot grow without bound in Application Support.
    private func pruneQuarantineFiles(
        for url: URL,
        keeping limit: Int = LocalPersistence.quarantineRetentionLimit
    ) {
        let fm = FileManager.default
        let directory = url.deletingLastPathComponent()
        let prefix = "\(url.lastPathComponent).corrupt-"
        let names: [String]
        do {
            names = try fm.contentsOfDirectory(atPath: directory.path).filter { $0.hasPrefix(prefix) }
        } catch {
            // Directory may not exist yet on first launch; nothing to prune.
            return
        }
        let keep = max(0, limit)
        guard names.count > keep else { return }
        let sorted = names.sorted { lhs, rhs in
            let lhsDate = (try? directory.appendingPathComponent(lhs)
                .resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
            let rhsDate = (try? directory.appendingPathComponent(rhs)
                .resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
            if lhsDate != rhsDate { return lhsDate > rhsDate }
            return lhs > rhs
        }
        for name in sorted.dropFirst(keep) {
            let stale = directory.appendingPathComponent(name)
            do {
                try fm.removeItem(at: stale)
            } catch {
                Self.logger.error(
                    "Failed to prune quarantine file \(name, privacy: .public): \(error.localizedDescription, privacy: .public)"
                )
            }
        }
    }

    private func persistCodableSync<T: Encodable>(_ value: T, fileName: String) -> Bool {
        guard let directory = storageDirectory else { return false }
        let data: Data
        do {
            data = try JSONEncoder().encode(value)
        } catch {
            Self.logger.error(
                "Failed to encode \(fileName, privacy: .public): \(error.localizedDescription, privacy: .public)"
            )
            return false
        }
        let url = directory.appendingPathComponent(fileName)
        return Self.writeProtectedAtomically(data, to: url, directory: directory)
    }

    private func persistCodableAsync<T: Encodable>(_ value: T, fileName: String) {
        guard let directory = storageDirectory else { return }
        let url = directory.appendingPathComponent(fileName)
        let boxed = UncheckedSendableBox(value: value)
        storageQueue.async {
            let data: Data
            do {
                data = try JSONEncoder().encode(boxed.value)
            } catch {
                Self.logger.error(
                    "Failed to encode \(fileName, privacy: .public): \(error.localizedDescription, privacy: .public)"
                )
                return
            }
            if !Self.writeProtectedAtomically(data, to: url, directory: directory) {
                Self.logger.error("Failed to persist \(fileName, privacy: .public) asynchronously")
            }
        }
    }

    /// Blocks until every queued async persistence write has completed.
    /// Also cancels any pending debounced turns write and flushes its snapshot synchronously
    /// so backgrounding/termination never loses a single turn.
    /// Call on background/termination from the main actor only. Safe if invoked on the storage queue itself.
    public func flushPendingWrites() {
        if DispatchQueue.getSpecific(key: storageQueueKey) == true {
            flushPendingTurnsOnStorageQueue()
            return
        }
        storageQueue.sync {
            flushPendingTurnsOnStorageQueue()
        }
    }

    @discardableResult
    private static func ensureProtectedDirectory(
        _ directory: URL,
        protection: FileProtectionType = .completeUntilFirstUserAuthentication
    ) -> Bool {
        let alreadyPrepared = preparedDirectoriesLock.withLock { $0.contains(directory) }
        if alreadyPrepared { return true }
        let fm = FileManager.default
        do {
            try fm.createDirectory(
                at: directory,
                withIntermediateDirectories: true,
                attributes: [.protectionKey: protection]
            )
        } catch {
            logger.error(
                "Failed to create storage directory \(directory.lastPathComponent, privacy: .public): \(error.localizedDescription, privacy: .public)"
            )
            return false
        }
        var finalized = true
        if !applyFileProtection(to: directory, protection: protection) { finalized = false }
        if !excludeFromBackup(directory) { finalized = false }
        if !finalized {
            logger.error("Failed to finalize protection/backup exclusion for storage directory \(directory.lastPathComponent, privacy: .public)")
        }
        preparedDirectoriesLock.withLock { _ = $0.insert(directory) }
        return finalized
    }

    @discardableResult
    private static func writeProtectedAtomically(_ data: Data, to url: URL, directory: URL) -> Bool {
        let protection = FileProtectionType.completeUntilFirstUserAuthentication
        guard ensureProtectedDirectory(directory, protection: protection) else { return false }
        do {
            try data.write(to: url, options: [.atomic])
        } catch {
            let nsError = error as NSError
            if nsError.domain == NSCocoaErrorDomain && nsError.code == NSFileNoSuchFileError {
                // Directory may have been removed externally (e.g. container recreation); re-prepare once.
                preparedDirectoriesLock.withLock { _ = $0.remove(directory) }
                guard ensureProtectedDirectory(directory, protection: protection) else { return false }
                do {
                    try data.write(to: url, options: [.atomic])
                } catch {
                    logger.error(
                        "Failed to persist \(url.lastPathComponent, privacy: .public) after re-preparing directory: \(error.localizedDescription, privacy: .public)"
                    )
                    return false
                }
            } else {
                logger.error(
                    "Failed to persist \(url.lastPathComponent, privacy: .public): \(error.localizedDescription, privacy: .public)"
                )
                return false
            }
        }
        var finalized = true
        if !applyFileProtection(to: url, protection: protection) { finalized = false }
        if !excludeFromBackup(url) { finalized = false }
        if !finalized {
            logger.error("Failed to finalize protection/backup exclusion for \(url.lastPathComponent, privacy: .public)")
        }
        return finalized
    }

    @discardableResult
    private static func applyFileProtection(
        to url: URL,
        protection: FileProtectionType = .completeUntilFirstUserAuthentication
    ) -> Bool {
        var lastError: Error?
        for _ in 0..<2 {
            do {
                try FileManager.default.setAttributes(
                    [.protectionKey: protection],
                    ofItemAtPath: url.path
                )
                return true
            } catch {
                lastError = error
            }
        }
        logger.error(
            "Failed to set file protection on \(url.lastPathComponent, privacy: .public): \(lastError?.localizedDescription ?? "unknown", privacy: .public)"
        )
        return false
    }

    @discardableResult
    private static func excludeFromBackup(_ url: URL) -> Bool {
        var lastError: Error?
        for _ in 0..<2 {
            do {
                var values = URLResourceValues()
                values.isExcludedFromBackup = true
                var mutableURL = url
                try mutableURL.setResourceValues(values)
                return true
            } catch {
                lastError = error
            }
        }
        logger.error(
            "Failed to exclude \(url.lastPathComponent, privacy: .public) from backup: \(lastError?.localizedDescription ?? "unknown", privacy: .public)"
        )
        return false
    }

    private func readCodable<T: Decodable>(_ type: T.Type, forKey key: String) -> T? {
        guard let data = defaults.data(forKey: key) else { return nil }
        return try? JSONDecoder().decode(type, from: data)
    }

    private func writeCodable<T: Encodable>(_ value: T, forKey key: String) {
        do {
            defaults.set(try JSONEncoder().encode(value), forKey: key)
        } catch {
            Self.logger.error(
                "Failed to encode defaults key \(key, privacy: .public): \(error.localizedDescription, privacy: .public)"
            )
        }
    }
}
