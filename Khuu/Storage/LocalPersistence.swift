import Foundation

/// Persists non-secret Khuu user settings, speaker memory, dev settings, and recent conversation turns.
public final class LocalPersistence: @unchecked Sendable {
    private enum Keys {
        static let settings = "khuu_user_settings_v1"
        static let memory = "khuu_speaker_memory_v1"
        static let turns = "khuu_conversation_turns_v1"
        static let devSettings = "khuu_dev_settings_v1"
        static let savedWalkieRoom = "khuu_walkie_saved_room_v1"
        static let walkieMyLang = "khuu_walkie_my_lang_v1"
        static let walkieMyName = "khuu_walkie_my_name_v1"
        static let walkieMyGender = "khuu_walkie_my_gender_v1"
        static let walkieAutoPlay = "khuu_walkie_auto_play_v1"
        static let audioProfile = "khuu_audio_profile_v1"
        static let panesSwapped = "khuu_panes_swapped_v1"
        static let sideBySide = "khuu_side_by_side_v1"
        static let partnerProfile = "khuu_partner_profile_v1"
        static let politeParticle = "khuu_polite_particle_v1"
        static let speechRegister = "khuu_register_v1"
        static let customGlossary = "khuu_custom_glossary_v1"
    }

    public static let defaultServerURL = "https://khuu.sml.ee"

    private let defaults: UserDefaults

    public init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
    }

    public func loadSettings() -> UserSettings {
        readCodable(UserSettings.self, forKey: Keys.settings) ?? UserSettings()
    }

    public func saveSettings(_ settings: UserSettings) {
        writeCodable(settings, forKey: Keys.settings)
    }

    /// Structured Thai partner profile persisted with explicit politeParticle,
    /// register, and customGlossary fields.
    public func loadPartnerProfile() -> PartnerProfile {
        if let data = defaults.data(forKey: Keys.partnerProfile),
           let profile = try? JSONDecoder().decode(PartnerProfile.self, from: data) {
            return profile
        }
        let particle = defaults.string(forKey: Keys.politeParticle)
            .flatMap(ThaiPoliteParticle.init(rawValue:)) ?? .none
        let register = defaults.string(forKey: Keys.speechRegister)
            .flatMap(ThaiSpeechRegister.init(rawValue:)) ?? .casual
        let glossary = defaults.dictionary(forKey: Keys.customGlossary) as? [String: String] ?? [:]
        return PartnerProfile(politeParticle: particle, register: register, customGlossary: glossary)
    }

    public func savePartnerProfile(_ profile: PartnerProfile) {
        writeCodable(profile, forKey: Keys.partnerProfile)
        defaults.set(profile.politeParticle.rawValue, forKey: Keys.politeParticle)
        defaults.set(profile.register.rawValue, forKey: Keys.speechRegister)
        defaults.set(profile.customGlossary, forKey: Keys.customGlossary)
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
        defaults.string(forKey: Keys.savedWalkieRoom)
    }

    public func saveWalkieRoom(_ code: String?) {
        if let code, !code.isEmpty {
            defaults.set(code.uppercased(), forKey: Keys.savedWalkieRoom)
        } else {
            defaults.removeObject(forKey: Keys.savedWalkieRoom)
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
        guard let data = defaults.data(forKey: key) else { return nil }
        return try? JSONDecoder().decode(type, from: data)
    }

    private func writeCodable<T: Encodable>(_ value: T, forKey key: String) {
        if let data = try? JSONEncoder().encode(value) {
            defaults.set(data, forKey: key)
        }
    }
}
