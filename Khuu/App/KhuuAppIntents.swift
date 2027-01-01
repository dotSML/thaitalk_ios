import KhuuCore
import AppIntents
import Foundation

/// Deep-link bridge for AppIntents -> AppContainer without requiring separate Extension targets.
@MainActor
public final class AppIntentLaunchCoordinator {
    public static let shared = AppIntentLaunchCoordinator()

    public enum PendingAction: Sendable, Equatable {
        case openTranslate(prefillText: String?)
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

public struct OpenKhuuTextTranslateIntent: AppIntent {
    public static let title: LocalizedStringResource = "Open Text Translate"
    public static let description = IntentDescription("Opens Khuu Text Translate powered by Bangkok.")
    public static let openAppWhenRun: Bool = true

    @Parameter(title: "Text to Translate")
    public var text: String?

    public init() {}

    @MainActor
    public func perform() async throws -> some IntentResult {
        AppIntentLaunchCoordinator.shared.trigger(.openTranslate(prefillText: text))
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

    /// Localized notice explaining that Apple's on-device translation pack only supports EN <-> TH.
    private static func offlineUnsupportedNotice(settings: UserSettings) -> String? {
        guard settings.partnerLanguage == .et else { return nil }
        let preferred = Locale.preferredLanguages.first?.lowercased() ?? ""
        let pane: LanguageCode
        if preferred.hasPrefix("th") {
            pane = .th
        } else if preferred.hasPrefix("et") {
            pane = .et
        } else {
            pane = .en
        }
        return PaneCopy.make(pane: pane, partner: .et).offlineEnThOnlyNotice
    }

    private static func containsThaiScalar(_ text: String) -> Bool {
        text.unicodeScalars.contains { $0.value >= 0x0E00 && $0.value <= 0x0E7F }
    }

    private static func requestedDirection(
        _ direction: IntentTranslateDirection,
        settings: UserSettings
    ) -> (source: LanguageCode?, target: LanguageCode?) {
        switch direction {
        case .auto:
            return (nil, nil)
        case .toThai:
            return (settings.partnerLanguage == .et ? .et : .en, .th)
        case .toEnglish:
            return (.th, .en)
        case .toEstonian:
            return (.th, .et)
        }
    }

    private static func resolvedOfflineDirection(
        clean: String,
        sourceLang: LanguageCode?,
        targetLang: LanguageCode?,
        settings: UserSettings
    ) -> (source: LanguageCode?, target: LanguageCode?) {
        var offlineSource = sourceLang
        var offlineTarget = targetLang
        guard offlineSource == nil || offlineTarget == nil else {
            return (offlineSource, offlineTarget)
        }
        let detected = TranslationGuardrail.constrainedLanguage(of: clean)
        if offlineSource == nil {
            offlineSource = detected ?? (Self.containsThaiScalar(clean) ? .th : (settings.partnerLanguage == .et ? .et : .en))
        }
        if offlineTarget == nil {
            if offlineSource == .th {
                offlineTarget = settings.partnerLanguage == .et ? .et : .en
            } else {
                offlineTarget = .th
            }
        }
        return (offlineSource, offlineTarget)
    }

    /// Picks speaker gender aligned with the source language (Thai vs partner language).
    public static func resolvedSpeakerGender(
        phrase: String,
        sourceLang: LanguageCode?,
        settings: UserSettings
    ) -> SpeakerGender {
        if let sourceLang {
            return sourceLang == .th ? settings.thSpeakerGender : settings.enSpeakerGender
        }
        let hasThai = Self.containsThaiScalar(phrase)
        return hasThai ? settings.thSpeakerGender : settings.enSpeakerGender
    }

    @MainActor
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

        let requested = Self.requestedDirection(direction, settings: settings)
        let sourceLang = requested.source
        let targetLang = requested.target

        let speakerGender = Self.resolvedSpeakerGender(
            phrase: clean,
            sourceLang: sourceLang,
            settings: settings
        )

        let offline = Self.resolvedOfflineDirection(
            clean: clean,
            sourceLang: sourceLang,
            targetLang: targetLang,
            settings: settings
        )
        let resolvedOfflineSource = offline.source
        let resolvedOfflineTarget = offline.target

        func translateOffline() async -> String? {
            guard settings.partnerLanguage != .et,
                  let source = resolvedOfflineSource, let target = resolvedOfflineTarget,
                  OfflineTranslationService.supportsPair(source: source, target: target) else {
                return nil
            }
            let service = OfflineTranslationService()
            await service.refreshPackStatus()
            guard service.packStatus == .installed else { return nil }
            guard let translated = try? await service.translateText(clean, sourceLang: source, targetLang: target),
                  !translated.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                return nil
            }
            return translated
        }

        var translation = ""
        var phonetic = ""
        var resolvedSource: LanguageCode? = sourceLang
        var resolvedTarget: LanguageCode? = targetLang

        if settings.liveModel == .appleOffline {
            guard let offline = await translateOffline() else {
                if let notice = Self.offlineUnsupportedNotice(settings: settings) {
                    return .result(value: notice)
                }
                return .result(value: "Offline translation unavailable.")
            }
            translation = offline
            resolvedSource = resolvedOfflineSource
            resolvedTarget = resolvedOfflineTarget
        } else {
            do {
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
                        proMode: true,
                        partnerProfile: settings.partnerProfile
                    )
                )
                if res.isNoop {
                    return .result(value: res.isNoopSameLanguage ? clean : "")
                }
                translation = res.translation
                phonetic = res.phonetic
                resolvedSource = res.detectedSourceLang ?? sourceLang
                resolvedTarget = res.targetLang ?? targetLang
            } catch {
                guard settings.offlineFallbackEnabled,
                      let offline = await translateOffline() else {
                    if settings.offlineFallbackEnabled,
                       let notice = Self.offlineUnsupportedNotice(settings: settings) {
                        return .result(value: notice)
                    }
                    throw error
                }
                translation = offline
                resolvedSource = resolvedOfflineSource
                resolvedTarget = resolvedOfflineTarget
            }
        }

        let fallbackSource = resolvedSource
        let effectiveTarget: LanguageCode
        if let resolvedTarget {
            effectiveTarget = resolvedTarget
        } else if fallbackSource == .th {
            effectiveTarget = settings.partnerLanguage == .et ? .et : .en
        } else {
            effectiveTarget = .th
        }
        guard TranslationGuardrail.evaluate(
            sourceText: clean,
            outputText: translation,
            targetLang: effectiveTarget
        ).ok else {
            return .result(value: "Translation withheld: safety validation failed.")
        }
        let spoken = phonetic.isEmpty ? translation : "\(translation) (\(phonetic))"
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
