import AppIntents
import Foundation

/// Deep-link bridge for AppIntents -> AppContainer without requiring separate Extension targets.
@MainActor
public final class AppIntentLaunchCoordinator {
    public static let shared = AppIntentLaunchCoordinator()

    public enum PendingAction: Sendable, Equatable {
        case startLive
        case startGathering
        case openWalkie
    }

    public var onAction: ((PendingAction) -> Void)?
    private var queuedAction: PendingAction?

    private init() {}

    public func trigger(_ action: PendingAction) {
        if let onAction {
            onAction(action)
        } else {
            queuedAction = action
        }
    }

    public func consumeQueuedAction() -> PendingAction? {
        defer { queuedAction = nil }
        return queuedAction
    }
}

public enum IntentTranslateDirection: String, AppEnum, Sendable {
    case auto
    case toThai
    case toEnglish
    case toEstonian

    public static let typeDisplayRepresentation = TypeDisplayRepresentation(name: "Translation Direction")

    public static let caseDisplayRepresentations: [IntentTranslateDirection: DisplayRepresentation] = [
        .auto: "Auto (Detect)",
        .toThai: "To Thai (ภาษาไทย)",
        .toEnglish: "To English",
        .toEstonian: "To Estonian",
    ]
}

public struct StartKhuuLiveIntent: AppIntent {
    public static let title: LocalizedStringResource = "Start Face-to-Face Live"
    public static let description = IntentDescription("Opens Khuu and starts hands-free Face-to-Face voice translation.")
    public static let openAppWhenRun: Bool = true

    public init() {}

    @MainActor
    public func perform() async throws -> some IntentResult {
        AppIntentLaunchCoordinator.shared.trigger(.startLive)
        return .result()
    }
}

public struct StartKhuuGatheringIntent: AppIntent {
    public static let title: LocalizedStringResource = "Start Gathering Mode"
    public static let description = IntentDescription("Opens Khuu in multi-speaker Gathering Mode and starts listening.")
    public static let openAppWhenRun: Bool = true

    public init() {}

    @MainActor
    public func perform() async throws -> some IntentResult {
        AppIntentLaunchCoordinator.shared.trigger(.startGathering)
        return .result()
    }
}

public struct OpenKhuuWalkieIntent: AppIntent {
    public static let title: LocalizedStringResource = "Open 2-Phone Walkie"
    public static let description = IntentDescription("Opens your paired 2-Phone Walkie-Talkie room in Khuu.")
    public static let openAppWhenRun: Bool = true

    public init() {}

    @MainActor
    public func perform() async throws -> some IntentResult {
        AppIntentLaunchCoordinator.shared.trigger(.openWalkie)
        return .result()
    }
}

public struct QuickTranslateTextIntent: AppIntent {
    public static let title: LocalizedStringResource = "Translate Phrase with Khuu"
    public static let description = IntentDescription("Translates a phrase between Thai and English/Estonian using your Khuu server.")
    public static let openAppWhenRun: Bool = false

    @Parameter(title: "Phrase")
    public var phrase: String

    @Parameter(title: "Direction", default: .auto)
    public var direction: IntentTranslateDirection

    public init() {}

    /// Picks speaker gender aligned with the source language (Thai vs partner language).
    public static func resolvedSpeakerGender(
        phrase: String,
        sourceLang: LanguageCode?,
        settings: UserSettings
    ) -> SpeakerGender {
        if let sourceLang {
            return sourceLang == .th ? settings.thSpeakerGender : settings.enSpeakerGender
        }
        let hasThai = phrase.unicodeScalars.contains { $0.value >= 0x0E00 && $0.value <= 0x0E7F }
        return hasThai ? settings.thSpeakerGender : settings.enSpeakerGender
    }

    public func perform() async throws -> some IntentResult & ReturnsValue<String> {
        let clean = phrase.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else {
            return .result(value: "")
        }

        let keychain = KeychainStore()
        let persistence = LocalPersistence()
        let settings = persistence.loadSettings()
        let memory = persistence.loadSpeakerMemory()
        // Scoped client whose private ephemeral URLSession is invalidated on deinit.
        let api = KhuuAPIClient(keychain: keychain)

        let sourceLang: LanguageCode?
        let targetLang: LanguageCode?
        switch direction {
        case .auto:
            sourceLang = nil
            targetLang = nil
        case .toThai:
            sourceLang = settings.partnerLanguage == .et ? .et : .en
            targetLang = .th
        case .toEnglish:
            sourceLang = .th
            targetLang = .en
        case .toEstonian:
            sourceLang = .th
            targetLang = .et
        }

        let speakerGender = Self.resolvedSpeakerGender(
            phrase: clean,
            sourceLang: sourceLang,
            settings: settings
        )

        let res = try await api.translateText(
            TranslateRequestDTO(
                text: clean,
                sourceLang: sourceLang,
                targetLang: targetLang,
                partnerLanguage: settings.partnerLanguage,
                tone: settings.defaultTone,
                speakerGender: speakerGender,
                contextHistory: [],
                speakerMemory: memory,
                proMode: true
            )
        )
        let fallbackSource = res.detectedSourceLang ?? sourceLang
        let resolvedTarget: LanguageCode
        if let explicitTarget = res.targetLang ?? targetLang {
            resolvedTarget = explicitTarget
        } else if fallbackSource == .th {
            resolvedTarget = settings.partnerLanguage == .et ? .et : .en
        } else {
            resolvedTarget = .th
        }
        guard TranslationGuardrail.evaluate(
            sourceText: clean,
            outputText: res.translation,
            targetLang: resolvedTarget
        ).ok else {
            return .result(value: "Translation withheld: safety validation failed.")
        }
        let spoken = res.phonetic.isEmpty ? res.translation : "\(res.translation) (\(res.phonetic))"
        return .result(value: spoken)
    }
}

public struct KhuuShortcutsProvider: AppShortcutsProvider {
    public static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: StartKhuuLiveIntent(),
            phrases: [
                "Start \(.applicationName) Live",
                "Translate face to face with \(.applicationName)",
            ],
            shortTitle: "Start Live",
            systemImageName: "dot.radiowaves.left.and.right"
        )
        AppShortcut(
            intent: StartKhuuGatheringIntent(),
            phrases: [
                "Start \(.applicationName) Gathering",
                "Translate group conversation with \(.applicationName)",
            ],
            shortTitle: "Gathering Mode",
            systemImageName: "person.3.fill"
        )
        AppShortcut(
            intent: OpenKhuuWalkieIntent(),
            phrases: [
                "Open \(.applicationName) Walkie",
                "Open walkie room in \(.applicationName)",
            ],
            shortTitle: "Open Walkie",
            systemImageName: "iphone.radiowaves.left.and.right"
        )
        AppShortcut(
            intent: QuickTranslateTextIntent(),
            phrases: [
                "Translate with \(.applicationName)",
            ],
            shortTitle: "Quick Translate",
            systemImageName: "character.bubble"
        )
    }
}
