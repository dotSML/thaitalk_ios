import Foundation

/// Persists non-secret Khuu user settings, speaker memory, dev settings, and recent conversation turns.
public final class LocalPersistence: Sendable {
    private enum Keys {
        static let settings = "khuu_user_settings_v1"
        static let memory = "khuu_speaker_memory_v1"
        static let turns = "khuu_conversation_turns_v1"
        static let devSettings = "khuu_dev_settings_v1"
        static let savedWalkieRoom = "khuu_walkie_saved_room_v1"
        static let walkieMyLang = "khuu_walkie_my_lang_v1"
        static let walkieMyName = "khuu_walkie_my_name_v1"
        static let walkieAutoPlay = "khuu_walkie_auto_play_v1"
        static let audioProfile = "khuu_audio_profile_v1"
        static let panesSwapped = "khuu_panes_swapped_v1"
        static let sideBySide = "khuu_side_by_side_v1"
    }

    public static let defaultServerURL = "https://khuu.sml.ee"

    public init() {}

    public func loadSettings() -> UserSettings {
        readCodable(UserSettings.self, forKey: Keys.settings) ?? UserSettings()
    }

    public func saveSettings(_ settings: UserSettings) {
        writeCodable(settings, forKey: Keys.settings)
    }

    public func loadSpeakerMemory() -> SpeakerMemory {
        readCodable(SpeakerMemory.self, forKey: Keys.memory) ?? SpeakerMemory()
    }

    public func saveSpeakerMemory(_ memory: SpeakerMemory) {
        writeCodable(memory, forKey: Keys.memory)
    }

    public func loadTurns() -> [ConversationTurn] {
        readCodable([ConversationTurn].self, forKey: Keys.turns) ?? []
    }

    public func saveTurns(_ turns: [ConversationTurn]) {
        let bounded = Array(turns.suffix(50))
        writeCodable(bounded, forKey: Keys.turns)
    }

    public func loadDevSettings() -> DevSettingsState {
        readCodable(DevSettingsState.self, forKey: Keys.devSettings) ?? DevSettingsState()
    }

    public func saveDevSettings(_ state: DevSettingsState) {
        writeCodable(state, forKey: Keys.devSettings)
    }

    public func loadSavedWalkieRoom() -> String? {
        UserDefaults.standard.string(forKey: Keys.savedWalkieRoom)
    }

    public func saveWalkieRoom(_ code: String?) {
        if let code, !code.isEmpty {
            UserDefaults.standard.set(code.uppercased(), forKey: Keys.savedWalkieRoom)
        } else {
            UserDefaults.standard.removeObject(forKey: Keys.savedWalkieRoom)
        }
    }

    public func loadWalkieMyLang() -> LanguageCode {
        guard let raw = UserDefaults.standard.string(forKey: Keys.walkieMyLang),
              let lang = LanguageCode(rawValue: raw) else {
            return .en
        }
        return lang
    }

    public func saveWalkieMyLang(_ lang: LanguageCode) {
        UserDefaults.standard.set(lang.rawValue, forKey: Keys.walkieMyLang)
    }

    public func loadWalkieMyName() -> String {
        UserDefaults.standard.string(forKey: Keys.walkieMyName) ?? "You"
    }

    public func saveWalkieMyName(_ name: String) {
        UserDefaults.standard.set(name, forKey: Keys.walkieMyName)
    }

    public func loadWalkieAutoPlay() -> Bool {
        UserDefaults.standard.bool(forKey: Keys.walkieAutoPlay)
    }

    public func saveWalkieAutoPlay(_ enabled: Bool) {
        UserDefaults.standard.set(enabled, forKey: Keys.walkieAutoPlay)
    }

    public func loadPanesSwapped() -> Bool {
        UserDefaults.standard.bool(forKey: Keys.panesSwapped)
    }

    public func savePanesSwapped(_ swapped: Bool) {
        UserDefaults.standard.set(swapped, forKey: Keys.panesSwapped)
    }

    public func loadSideBySide() -> Bool {
        UserDefaults.standard.bool(forKey: Keys.sideBySide)
    }

    public func saveSideBySide(_ sideBySide: Bool) {
        UserDefaults.standard.set(sideBySide, forKey: Keys.sideBySide)
    }

    public func loadAudioProfileRaw() -> String? {
        UserDefaults.standard.string(forKey: Keys.audioProfile)
    }

    public func saveAudioProfileRaw(_ raw: String) {
        UserDefaults.standard.set(raw, forKey: Keys.audioProfile)
    }

    public func loadOrCreateDeviceId(keychain: KeychainStore) -> String {
        if let existing = keychain.readString(for: .deviceId),
           existing.hasPrefix("dev_"),
           existing.count == 14 {
            return existing
        }
        let alphabet = Array("abcdefghjkmnpqrstuvwxyz23456789")
        var suffix = ""
        for _ in 0..<10 {
            let idx = Int.random(in: 0..<alphabet.count)
            suffix.append(alphabet[idx])
        }
        let generated = "dev_\(suffix)"
        try? keychain.saveString(generated, for: .deviceId)
        return generated
    }

    private func readCodable<T: Decodable>(_ type: T.Type, forKey key: String) -> T? {
        guard let data = UserDefaults.standard.data(forKey: key) else { return nil }
        return try? JSONDecoder().decode(type, from: data)
    }

    private func writeCodable<T: Encodable>(_ value: T, forKey key: String) {
        if let data = try? JSONEncoder().encode(value) {
            UserDefaults.standard.set(data, forKey: key)
        }
    }
}
