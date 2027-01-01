import Foundation

// MARK: - Constants

public let bangkokAnyonePartnerId: Int = 0
public let bangkokMaxPartners: Int = 8
public let bangkokMaxPartnerNameLength: Int = 60
public let bangkokMaxPromptTemplateLength: Int = 20_000
public let bangkokHistoryLimit: Int = 50
public let bangkokRegisterPairAxis: String = "register_pair"

// MARK: - Enums

public enum BangkokDirection: String, CaseIterable, Identifiable, Sendable, Equatable, Codable {
    case enToTh = "en-th"
    case thToEn = "th-en"

    public var id: String { rawValue }

    public var toggled: BangkokDirection {
        self == .enToTh ? .thToEn : .enToTh
    }

    public var sourceLanguageLabel: String {
        self == .enToTh ? "English" : "ไทย"
    }

    public var targetLanguageLabel: String {
        self == .enToTh ? "ไทย" : "English"
    }

    public var speechLocaleIdentifier: String {
        self == .enToTh ? "en-US" : "th-TH"
    }

    public var ttsLanguageCode: String {
        self == .enToTh ? "th-TH" : "en-US"
    }
}

public enum BangkokMood: String, CaseIterable, Identifiable, Sendable, Equatable, Codable {
    case neutral
    case casual
    case flirty
    case formal
    case texting

    public var id: String { rawValue }
}

public enum BangkokRelationship: String, CaseIterable, Identifiable, Sendable, Equatable, Codable {
    case unknown
    case strangers
    case coworkers
    case friends
    case closeFriends = "close_friends"
    case dating
    case lovers
    case married
    case family

    public var id: String { rawValue }
}

public enum BangkokListenerAge: String, CaseIterable, Identifiable, Sendable, Equatable, Codable {
    case unknown
    case child
    case teenager
    case youngAdult = "young_adult"
    case adult
    case elderly

    public var id: String { rawValue }
}

public enum BangkokQuickModifier: String, CaseIterable, Identifiable, Sendable, Equatable, Codable {
    case sarcastic = "Sarcastic"
    case polite = "Polite"
    case short = "Short"
    case childish = "Childish"

    public var id: String { rawValue }
}

public enum BangkokStatsRange: String, CaseIterable, Identifiable, Sendable, Equatable, Codable {
    case day
    case week
    case month
    case all

    public var id: String { rawValue }
}

// MARK: - Model Catalog (mirrors bangkok-client/src/app/shared/translation-models.ts)

public enum BangkokReasoningMode: String, Sendable, Equatable, Codable {
    case effort
    case maxEffort = "max-effort"
    case onOff = "on-off"
    case none
}

public struct BangkokTranslationModelOption: Identifiable, Sendable, Equatable, Codable {
    public let id: String
    public let label: String
    public let reasoning: BangkokReasoningMode
    public let supportsMaxOutputTokens: Bool

    public init(
        id: String,
        label: String,
        reasoning: BangkokReasoningMode,
        supportsMaxOutputTokens: Bool = false
    ) {
        self.id = id
        self.label = label
        self.reasoning = reasoning
        self.supportsMaxOutputTokens = supportsMaxOutputTokens
    }
}

public enum BangkokTranslationModelCatalog {
    public static let maxOutputTokensMin: Int = 1
    public static let maxOutputTokensMax: Int = 8192

    public static let ollamaBowlingual12bV23Q5ModelId = "stenml/bowlingual:12b-v2.3-q5_k_m"
    public static let ollamaBowlingual12bV23Rc2Q8ModelId = "stenml/bowlingual:12b-v2.3-rc2-q8_0"
    public static let ollamaQwen3827bQ4TextModelId = "qwen3.8:27b-q4-text"
    public static let ollamaIndexTranslate35bA3bPreviewModelId =
        "hf.co/IndexTeam/Index-Translate-35B-A3B-preview-GGUF:Q4_K_M"
    public static let claudeOpus55ModelId = "claude-opus-5-5"
    public static let deepSeekFlash41ModelId = "deepseek-flash-4.1"
    public static let defaultModelId = ollamaBowlingual12bV23Q5ModelId
    public static let defaultBackTranslationModelId = "gpt-oss-120b"
    public static let reviewPipelineSeparator = "::review:"

    public static let reasoningEffortValues: [String] = [
        "default", "none", "minimal", "low", "medium", "high", "xhigh",
    ]
    public static let maxReasoningEffortValues: [String] = [
        "default", "none", "low", "medium", "high", "xhigh", "max",
    ]
    public static let gptOssReasoningEffortValues: [String] = [
        "default", "low", "medium", "high",
    ]
    public static let deepSeekReasoningEffortValues: [String] = [
        "none", "low", "high", "max",
    ]
    public static let onOffReasoningValues: [String] = ["on", "off"]

    public static let legacyAliases: [String: String] = [
        "claude-sonnet-4-6": claudeOpus55ModelId,
        "claude-sonnet-5": claudeOpus55ModelId,
        "claude-opus-5": claudeOpus55ModelId,
        "claude-opus-4-8": claudeOpus55ModelId,
        "claude-fable-5": claudeOpus55ModelId,
        "gemma4:e4b": ollamaBowlingual12bV23Q5ModelId,
        "bowlingual-e4b-q8:latest": ollamaBowlingual12bV23Q5ModelId,
        "bowlingual:12b": ollamaBowlingual12bV23Q5ModelId,
        "BowLingual-12b-v1:latest": ollamaBowlingual12bV23Q5ModelId,
        "gemma4-12b-qat-q4:latest": ollamaBowlingual12bV23Q5ModelId,
        "hf.co/unsloth/gemma-4-12b-it-GGUF:UD-Q3_K_XL": ollamaBowlingual12bV23Q5ModelId,
        "deepseek-flash": deepSeekFlash41ModelId,
        "gemini-4-hydrogen": "gemini-4-helium",
        "cheaperinference-gemini-4-hydrogen": "cheaperinference-gemini-4-helium",
    ]

    public static let retiredLabels: [String: String] = [
        "claude-sonnet-4-6": "Claude Sonnet 4.6",
        "claude-sonnet-5": "Claude Sonnet 5",
        "claude-opus-5": "Claude Opus 5",
        "claude-opus-4-8": "Claude Opus 4.8",
        "claude-fable-5": "Claude Fable 5",
        "gemini-4-hydrogen": "Gemini 4 Hydrogen",
        "cheaperinference-gemini-4-hydrogen": "CheaperInference Gemini 4 Hydrogen",
    ]

    public static let options: [BangkokTranslationModelOption] = [
        .init(id: ollamaBowlingual12bV23Q5ModelId, label: "BowLingual 12B v2.3 Q5", reasoning: .none),
        .init(id: ollamaBowlingual12bV23Rc2Q8ModelId, label: "BowLingual 12B v2.3 RC2 Q8", reasoning: .none),
        .init(id: ollamaQwen3827bQ4TextModelId, label: "Qwen 3.8 27B Q4 Text", reasoning: .none),
        .init(id: ollamaIndexTranslate35bA3bPreviewModelId, label: "Index Translate 35B A3B Preview Q4_K_M", reasoning: .none),
        .init(id: claudeOpus55ModelId, label: "Claude Opus 5.5", reasoning: .none),
        .init(id: "gpt-4o", label: "GPT 4o", reasoning: .none),
        .init(id: "gpt-5.4", label: "GPT 5.4", reasoning: .effort),
        .init(id: "gpt-5.4-mini", label: "GPT 5.4 mini", reasoning: .effort),
        .init(id: "gpt-5.6-sol", label: "GPT 5.6 Sol", reasoning: .maxEffort),
        .init(id: "cheaperinference-gpt-5.6-sol", label: "CheaperInference GPT 5.6 Sol", reasoning: .maxEffort),
        .init(id: "gpt-5.6-terra", label: "GPT 5.6 Terra", reasoning: .maxEffort),
        .init(id: "gpt-5.6-luna", label: "GPT 5.6 Luna", reasoning: .maxEffort),
        .init(id: "gpt-6-sol", label: "GPT 6 Sol", reasoning: .maxEffort),
        .init(id: "gpt-6-luna", label: "GPT 6 Luna", reasoning: .maxEffort),
        .init(id: "gpt-oss-120b", label: "Cerebras GPT-OSS 120B", reasoning: .effort, supportsMaxOutputTokens: true),
        .init(id: "typhoon-v2.5-30b-a3b-instruct", label: "OpenTyphoon 2.5 30B A3B", reasoning: .none),
        .init(id: "qwen-sea-lion-v4.5-27b", label: "Qwen SEA-LION v4.5 27B", reasoning: .none),
        .init(id: "gemma-sea-lion-v4-27b", label: "Gemma SEA-LION v4 27B", reasoning: .none),
        .init(id: "qwen-sea-lion-v4-32b", label: "Qwen SEA-LION v4 32B", reasoning: .none),
        .init(id: "gemini-3.5-flash", label: "Gemini 3.5 Flash", reasoning: .none, supportsMaxOutputTokens: true),
        .init(id: "gemini-3.6-flash", label: "Gemini 3.6 Flash", reasoning: .none, supportsMaxOutputTokens: true),
        .init(id: "gemini-3.7-flash", label: "Gemini 3.7 Flash", reasoning: .none, supportsMaxOutputTokens: true),
        .init(id: "gemini-3.8-flash", label: "Gemini 3.8 Flash", reasoning: .none, supportsMaxOutputTokens: true),
        .init(id: "gemini-4-argon", label: "Gemini 4 Argon", reasoning: .none, supportsMaxOutputTokens: true),
        .init(id: "gemini-4-carbon", label: "Gemini 4 Carbon", reasoning: .none, supportsMaxOutputTokens: true),
        .init(id: "gemini-4-helium", label: "Gemini 4 Helium", reasoning: .none, supportsMaxOutputTokens: true),
        .init(id: "cheaperinference-gemini-3.7-flash", label: "CheaperInference Gemini 3.7 Flash", reasoning: .none, supportsMaxOutputTokens: true),
        .init(id: "cheaperinference-gemini-3.8-flash", label: "CheaperInference Gemini 3.8 Flash", reasoning: .none, supportsMaxOutputTokens: true),
        .init(id: "cheaperinference-gemini-4-argon", label: "CheaperInference Gemini 4 Argon", reasoning: .none, supportsMaxOutputTokens: true),
        .init(id: "cheaperinference-gemini-4-carbon", label: "CheaperInference Gemini 4 Carbon", reasoning: .none, supportsMaxOutputTokens: true),
        .init(id: "cheaperinference-gemini-4-helium", label: "CheaperInference Gemini 4 Helium", reasoning: .none, supportsMaxOutputTokens: true),
        .init(id: "google-gemma-4-31b-it", label: "Google Gemma 4 31B", reasoning: .none, supportsMaxOutputTokens: true),
        .init(id: "gemma-4-31b-it", label: "Cerebras Gemma 4 31B", reasoning: .none, supportsMaxOutputTokens: true),
        .init(id: "deepinfra-gemma-4-31b-it", label: "Deepinfra Gemma 4 31B", reasoning: .none, supportsMaxOutputTokens: true),
        .init(id: "deepinfra-qwen-3.5-122b", label: "Deepinfra Qwen 3.5 122B", reasoning: .none, supportsMaxOutputTokens: true),
        .init(id: "qwencloud-qwen-3.7-max", label: "QwenCloud Qwen 3.7 Max", reasoning: .none, supportsMaxOutputTokens: true),
        .init(id: "qwencloud-qwen-3.8-max", label: "QwenCloud Qwen 3.8 Max", reasoning: .none, supportsMaxOutputTokens: true),
        .init(id: deepSeekFlash41ModelId, label: "DeepSeek Flash 4.1", reasoning: .effort, supportsMaxOutputTokens: true),
    ]

    private static let optionsById: [String: BangkokTranslationModelOption] = {
        var map: [String: BangkokTranslationModelOption] = [:]
        map.reserveCapacity(options.count)
        for option in options {
            map[option.id] = option
        }
        return map
    }()

    public static func resolveModelId(_ modelId: String?) -> String {
        guard let modelId, !modelId.isEmpty else { return "" }
        return legacyAliases[modelId] ?? modelId
    }

    public static func findOption(_ modelId: String?) -> BangkokTranslationModelOption? {
        let resolved = resolveModelId(modelId)
        return optionsById[resolved]
    }

    public static func formatModelName(_ modelId: String?) -> String {
        guard let modelId, !modelId.isEmpty else { return "" }
        if let range = modelId.range(of: reviewPipelineSeparator) {
            let first = String(modelId[..<range.lowerBound])
            let review = String(modelId[range.upperBound...])
            return "\(formatModelName(first)) + \(formatModelName(review)) review"
        }
        if let retired = retiredLabels[modelId] {
            return retired
        }
        if let option = findOption(modelId) {
            return option.label
        }
        return modelId
            .split(separator: "-")
            .map { part in
                guard let first = part.first else { return "" }
                return first.uppercased() + part.dropFirst()
            }
            .joined(separator: " ")
    }

    public static func formatStatsModelLabel(_ modelId: String?) -> String {
        let formatted = formatModelName(modelId)
        return formatted.isEmpty ? "Unknown" : formatted
    }

    public static func isReasoningModel(_ modelId: String?) -> Bool {
        (findOption(modelId)?.reasoning ?? .none) != .none
    }

    public static func usesOnOffReasoning(_ modelId: String?) -> Bool {
        findOption(modelId)?.reasoning == .onOff
    }

    public static func supportsMaxOutputTokens(_ modelId: String?) -> Bool {
        findOption(modelId)?.supportsMaxOutputTokens ?? false
    }

    public static func normalizeMaxOutputTokens(_ value: Int?) -> Int? {
        guard let value else { return nil }
        return min(maxOutputTokensMax, max(maxOutputTokensMin, value))
    }

    public static func normalizeMaxOutputTokens(fromString raw: String) -> Int? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let parsed = Double(trimmed), parsed.isFinite else {
            return nil
        }
        let truncated = Int(parsed)
        return min(maxOutputTokensMax, max(maxOutputTokensMin, truncated))
    }

    public static func reasoningEffortValues(for modelId: String?) -> [String] {
        let resolved = resolveModelId(modelId)
        if resolved == "gpt-oss-120b" {
            return gptOssReasoningEffortValues
        }
        if resolved == deepSeekFlash41ModelId {
            return deepSeekReasoningEffortValues
        }
        if findOption(resolved)?.reasoning == .maxEffort {
            return maxReasoningEffortValues
        }
        return reasoningEffortValues
    }

    public static func defaultReasoningEffort(for modelId: String?) -> String {
        resolveModelId(modelId) == deepSeekFlash41ModelId ? "none" : "default"
    }

    public static func normalizeReasoningEffort(for modelId: String?, effort: String) -> String {
        if usesOnOffReasoning(modelId) {
            return (effort == "on" || effort == "off") ? effort : "on"
        }
        if effort == "on" || effort == "off" {
            return defaultReasoningEffort(for: modelId)
        }
        let allowed = reasoningEffortValues(for: modelId)
        return allowed.contains(effort) ? effort : defaultReasoningEffort(for: modelId)
    }
}

// MARK: - Wire DTOs

public struct BangkokPingDTO: Codable, Sendable, Equatable {
    public let status: String
    public let version: String?

    public init(status: String, version: String? = nil) {
        self.status = status
        self.version = version
    }

    public var isOk: Bool {
        status.lowercased() == "ok"
    }
}

public struct BangkokAuthStatusDTO: Codable, Sendable, Equatable {
    public let authenticated: Bool
    public let username: String?
    public let role: String?

    public init(authenticated: Bool, username: String? = nil, role: String? = nil) {
        self.authenticated = authenticated
        self.username = username
        self.role = role
    }

    public var isAdmin: Bool {
        role?.uppercased() == "ADMIN"
    }
}

public struct BangkokTranslateRequestDTO: Codable, Sendable, Equatable {
    public let text: String
    public let direction: String
    public let mood: String
    public let listenerAge: String
    public let relationship: String
    public let model: String
    public let context: String
    public let modifiers: String
    public let reasoningEffort: String?
    public let maxOutputTokens: Int?
    public let partnerId: Int?
    public let backTranslationModel: String?

    public init(
        text: String,
        direction: String,
        mood: String,
        listenerAge: String,
        relationship: String,
        model: String,
        context: String,
        modifiers: String,
        reasoningEffort: String? = nil,
        maxOutputTokens: Int? = nil,
        partnerId: Int? = nil,
        backTranslationModel: String? = nil
    ) {
        self.text = text
        self.direction = direction
        self.mood = mood
        self.listenerAge = listenerAge
        self.relationship = relationship
        self.model = model
        self.context = context
        self.modifiers = modifiers
        self.reasoningEffort = reasoningEffort
        self.maxOutputTokens = maxOutputTokens
        self.partnerId = partnerId
        self.backTranslationModel = backTranslationModel
    }
}

public struct BangkokTranslateResponseDTO: Codable, Sendable, Equatable {
    public let translation: String
    public let pronunciation: String?
    public let backTranslation: String?
    public let model: String?

    public init(
        translation: String,
        pronunciation: String? = nil,
        backTranslation: String? = nil,
        model: String? = nil
    ) {
        self.translation = translation
        self.pronunciation = pronunciation
        self.backTranslation = backTranslation
        self.model = model
    }
}

public struct BangkokPronunciationRequestDTO: Codable, Sendable, Equatable {
    public let translation: String
    public let direction: String

    public init(translation: String, direction: String) {
        self.translation = translation
        self.direction = direction
    }
}

public struct BangkokPronunciationResponseDTO: Codable, Sendable, Equatable {
    public let pronunciation: String

    public init(pronunciation: String) {
        self.pronunciation = pronunciation
    }
}

public struct BangkokHistoryItemDTO: Identifiable, Codable, Sendable, Equatable {
    public let id: Int
    public let sourceText: String
    public let translation: String
    public let pronunciation: String?
    public let backTranslation: String?
    public let direction: String?
    public let model: String?
    public let createdAt: String?
    public let partnerId: Int?

    public init(
        id: Int,
        sourceText: String,
        translation: String,
        pronunciation: String? = nil,
        backTranslation: String? = nil,
        direction: String? = nil,
        model: String? = nil,
        createdAt: String? = nil,
        partnerId: Int? = nil
    ) {
        self.id = id
        self.sourceText = sourceText
        self.translation = translation
        self.pronunciation = pronunciation
        self.backTranslation = backTranslation
        self.direction = direction
        self.model = model
        self.createdAt = createdAt
        self.partnerId = partnerId
    }
}

public struct BangkokPersonalizationStatusDTO: Codable, Sendable, Equatable {
    public let profileCount: Int

    public init(profileCount: Int) {
        self.profileCount = profileCount
    }
}

public struct BangkokProfileAxisDTO: Identifiable, Codable, Sendable, Equatable {
    public let axis: String
    public let category: String
    public let allowedValues: [String]

    public var id: String { axis }

    public init(axis: String, category: String, allowedValues: [String]) {
        self.axis = axis
        self.category = category
        self.allowedValues = allowedValues
    }
}

public struct BangkokRegisterPairDTO: Identifiable, Codable, Sendable, Equatable {
    public let id: String
    public let pronounSelf: String
    public let pronounPartner: String

    public init(id: String, pronounSelf: String, pronounPartner: String) {
        self.id = id
        self.pronounSelf = pronounSelf
        self.pronounPartner = pronounPartner
    }
}

public struct BangkokPersonalizationSchemaDTO: Codable, Sendable, Equatable {
    public let axes: [BangkokProfileAxisDTO]
    public let registerPairs: [BangkokRegisterPairDTO]

    public init(axes: [BangkokProfileAxisDTO], registerPairs: [BangkokRegisterPairDTO]) {
        self.axes = axes
        self.registerPairs = registerPairs
    }
}

public struct BangkokPartnerProfileDTO: Identifiable, Codable, Sendable, Equatable {
    public let id: Int
    public var name: String
    public var position: Int
    public var relationship: String
    public var listenerAge: String
    public var mood: String
    public var context: String
    public var modifiers: String
    public var values: [String: String]
    public var effectiveRegisterPair: String?
    public var registerSource: String?

    public init(
        id: Int,
        name: String,
        position: Int = 0,
        relationship: String = "unknown",
        listenerAge: String = "unknown",
        mood: String = "neutral",
        context: String = "",
        modifiers: String = "",
        values: [String: String] = [:],
        effectiveRegisterPair: String? = nil,
        registerSource: String? = nil
    ) {
        self.id = id
        self.name = name
        self.position = position
        self.relationship = relationship
        self.listenerAge = listenerAge
        self.mood = mood
        self.context = context
        self.modifiers = modifiers
        self.values = values
        self.effectiveRegisterPair = effectiveRegisterPair
        self.registerSource = registerSource
    }

    public func toUpdateRequest() -> BangkokPartnerUpdateRequestDTO {
        BangkokPartnerUpdateRequestDTO(
            name: name,
            relationship: relationship,
            listenerAge: listenerAge,
            mood: mood,
            context: context,
            modifiers: modifiers,
            values: values
        )
    }
}

public struct BangkokPartnerPatch: Sendable, Equatable {
    public var name: String?
    public var relationship: String?
    public var listenerAge: String?
    public var mood: String?
    public var context: String?
    public var modifiers: String?
    public var values: [String: String]?

    public init(
        name: String? = nil,
        relationship: String? = nil,
        listenerAge: String? = nil,
        mood: String? = nil,
        context: String? = nil,
        modifiers: String? = nil,
        values: [String: String]? = nil
    ) {
        self.name = name
        self.relationship = relationship
        self.listenerAge = listenerAge
        self.mood = mood
        self.context = context
        self.modifiers = modifiers
        self.values = values
    }

    public func applying(to profile: BangkokPartnerProfileDTO) -> BangkokPartnerProfileDTO {
        var next = profile
        if let name { next.name = name }
        if let relationship { next.relationship = relationship }
        if let listenerAge { next.listenerAge = listenerAge }
        if let mood { next.mood = mood }
        if let context { next.context = context }
        if let modifiers { next.modifiers = modifiers }
        if let values {
            for (k, v) in values {
                next.values[k] = v
            }
        }
        return next
    }
}

public struct BangkokPartnerCreateRequestDTO: Codable, Sendable, Equatable {
    public let name: String
    public let relationship: String

    public init(name: String, relationship: String = "unknown") {
        self.name = name
        self.relationship = relationship
    }
}

public struct BangkokPartnerUpdateRequestDTO: Codable, Sendable, Equatable {
    public let name: String
    public let relationship: String
    public let listenerAge: String
    public let mood: String
    public let context: String
    public let modifiers: String
    public let values: [String: String]

    public init(
        name: String,
        relationship: String,
        listenerAge: String,
        mood: String,
        context: String,
        modifiers: String,
        values: [String: String]
    ) {
        self.name = name
        self.relationship = relationship
        self.listenerAge = listenerAge
        self.mood = mood
        self.context = context
        self.modifiers = modifiers
        self.values = values
    }
}

public struct BangkokGlossaryTermDTO: Identifiable, Codable, Sendable, Equatable {
    public let id: Int
    public let termEn: String
    public let termTh: String
    public let type: String
    public let direction: String
    public let partnerId: Int

    public init(
        id: Int,
        termEn: String,
        termTh: String,
        type: String,
        direction: String,
        partnerId: Int
    ) {
        self.id = id
        self.termEn = termEn
        self.termTh = termTh
        self.type = type
        self.direction = direction
        self.partnerId = partnerId
    }
}

public struct BangkokGlossaryCreateRequestDTO: Codable, Sendable, Equatable {
    public let termEn: String
    public let termTh: String
    public let type: String
    public let direction: String
    public let partnerId: Int

    public init(
        termEn: String,
        termTh: String,
        type: String = "petname",
        direction: String = "both",
        partnerId: Int
    ) {
        self.termEn = termEn
        self.termTh = termTh
        self.type = type
        self.direction = direction
        self.partnerId = partnerId
    }
}

public struct BangkokPromptCatalogEntryDTO: Codable, Sendable, Equatable {
    public let promptKey: String
    public let templateType: String
    public let modelId: String?
    public let direction: String?
    public let fallbackPromptKey: String?

    public init(
        promptKey: String,
        templateType: String,
        modelId: String? = nil,
        direction: String? = nil,
        fallbackPromptKey: String? = nil
    ) {
        self.promptKey = promptKey
        self.templateType = templateType
        self.modelId = modelId
        self.direction = direction
        self.fallbackPromptKey = fallbackPromptKey
    }
}

public struct BangkokPromptCatalogDTO: Codable, Sendable, Equatable {
    public let promptKeys: [String]?
    public let dynamicPromptEntries: [BangkokPromptCatalogEntryDTO]?

    public init(
        promptKeys: [String]? = nil,
        dynamicPromptEntries: [BangkokPromptCatalogEntryDTO]? = nil
    ) {
        self.promptKeys = promptKeys
        self.dynamicPromptEntries = dynamicPromptEntries
    }
}

public struct BangkokPromptTemplatesResponseDTO: Codable, Sendable, Equatable {
    public let templates: [String: String]
    public let versionHash: String?
    public let catalog: BangkokPromptCatalogDTO?

    public init(
        templates: [String: String],
        versionHash: String? = nil,
        catalog: BangkokPromptCatalogDTO? = nil
    ) {
        self.templates = templates
        self.versionHash = versionHash
        self.catalog = catalog
    }
}

public struct BangkokPromptVersionDTO: Identifiable, Codable, Sendable, Equatable {
    public let versionNumber: Int
    public let promptText: String
    public let createdAt: String

    public var id: Int { versionNumber }

    public init(versionNumber: Int, promptText: String, createdAt: String) {
        self.versionNumber = versionNumber
        self.promptText = promptText
        self.createdAt = createdAt
    }
}

public struct BangkokPromptUpdateResponseDTO: Codable, Sendable, Equatable {
    public let promptKey: String?
    public let template: String
    public let templateVersion: Int?
    public let versionHash: String?

    public init(
        promptKey: String? = nil,
        template: String,
        templateVersion: Int? = nil,
        versionHash: String? = nil
    ) {
        self.promptKey = promptKey
        self.template = template
        self.templateVersion = templateVersion
        self.versionHash = versionHash
    }
}

public struct BangkokModelStatsDTO: Identifiable, Codable, Sendable, Equatable {
    public let model: String
    public let count: Int
    public let timedCount: Int
    public let averageResponseTimeMs: Double?
    public let minResponseTimeMs: Int?
    public let maxResponseTimeMs: Int?

    public var id: String { model }

    public init(
        model: String,
        count: Int,
        timedCount: Int,
        averageResponseTimeMs: Double? = nil,
        minResponseTimeMs: Int? = nil,
        maxResponseTimeMs: Int? = nil
    ) {
        self.model = model
        self.count = count
        self.timedCount = timedCount
        self.averageResponseTimeMs = averageResponseTimeMs
        self.minResponseTimeMs = minResponseTimeMs
        self.maxResponseTimeMs = maxResponseTimeMs
    }
}
