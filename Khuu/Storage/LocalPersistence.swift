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

    public static let defaultServerURL = "https://khuu.sml.ee"

    private static let logger = Logger(subsystem: "ee.personal.khuu", category: "LocalPersistence")
    private static let deviceIdLock = OSAllocatedUnfairLock<Void>(initialState: ())

    private let defaults: UserDefaults
    private let storageDirectoryOverride: URL?
    private let cacheLock = OSAllocatedUnfairLock(initialState: Cache())
    private let storageQueue = DispatchQueue(label: "ee.personal.khuu.local-persistence.storage", qos: .utility)

    public init(defaults: UserDefaults = .standard, storageDirectory: URL? = nil) {
        self.defaults = defaults
        self.storageDirectoryOverride = storageDirectory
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
            let bounded = Array(disk.suffix(50))
            cacheLock.withLock { $0.turns = bounded }
            defaults.removeObject(forKey: Keys.turns)
            return bounded
        }
        if let legacyData = defaults.data(forKey: Keys.turns),
           let legacy = try? JSONDecoder().decode([ConversationTurn].self, from: legacyData) {
            let bounded = Array(legacy.suffix(50))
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
        let bounded = Array(turns.suffix(50))
        cacheLock.withLock { $0.turns = bounded }
        persistCodableAsync(bounded, fileName: FileNames.turns)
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
        guard memory.vocabulary.count > 200 else { return memory }
        var bounded = memory
        bounded.vocabulary = Array(memory.vocabulary.suffix(200))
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
        guard let data = try? Data(contentsOf: url) else { return nil }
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
            try? fm.setAttributes(
                [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
                ofItemAtPath: backup.path
            )
        } catch {
            Self.logger.error(
                "Failed to quarantine \(url.lastPathComponent, privacy: .public): \(error.localizedDescription, privacy: .public)"
            )
        }
    }

    private func persistCodableSync<T: Encodable>(_ value: T, fileName: String) -> Bool {
        guard let directory = storageDirectory,
              let data = try? JSONEncoder().encode(value) else {
            return false
        }
        let url = directory.appendingPathComponent(fileName)
        return Self.writeProtectedAtomically(data, to: url, directory: directory)
    }

    private func persistCodableAsync<T: Encodable>(_ value: T, fileName: String) {
        guard let directory = storageDirectory,
              let data = try? JSONEncoder().encode(value) else {
            return
        }
        let url = directory.appendingPathComponent(fileName)
        storageQueue.async {
            _ = Self.writeProtectedAtomically(data, to: url, directory: directory)
        }
    }

    /// Blocks until every queued async persistence write has completed.
    /// Call on background/termination from the main actor only.
    public func flushPendingWrites() {
        storageQueue.sync {}
    }

    @discardableResult
    private static func writeProtectedAtomically(_ data: Data, to url: URL, directory: URL) -> Bool {
        let fm = FileManager.default
        do {
            try fm.createDirectory(
                at: directory,
                withIntermediateDirectories: true,
                attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication]
            )
            try data.write(to: url, options: [.atomic])
            try? fm.setAttributes(
                [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
                ofItemAtPath: url.path
            )
            try? fm.setAttributes(
                [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
                ofItemAtPath: directory.path
            )
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            var directoryURL = directory
            try? directoryURL.setResourceValues(values)
            var fileURL = url
            try? fileURL.setResourceValues(values)
            return true
        } catch {
            logger.error("Failed to persist \(url.lastPathComponent, privacy: .public): \(error.localizedDescription, privacy: .public)")
            return false
        }
    }

    private func readCodable<T: Decodable>(_ type: T.Type, forKey key: String) -> T? {
        guard let data = defaults.data(forKey: key) else { return nil }
        return try? JSONDecoder().decode(type, from: data)
    }

    private func writeCodable<T: Encodable>(_ value: T, forKey key: String) {
        if let data = try? JSONEncoder().encode(value) {
            defaults.set(data, forKey: key)
        }
    }
}
