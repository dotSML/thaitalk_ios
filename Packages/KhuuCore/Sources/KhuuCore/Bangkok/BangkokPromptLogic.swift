import Foundation

/// Pure prompt catalog normalization and validation matching bangkok-client's TranslationPromptService.
public enum BangkokPromptLogic {
    public static let defaultPromptKey = "structuredTranslationPrompt"

    public static let basePromptTemplateKeys: [String] = [
        "structuredTranslationPrompt",
        "personalizedTranslationBasePrompt",
        "structuredTranslationThaiRules",
        "structuredTranslationEnglishRules",
        "backTranslationPrompt",
    ]

    public struct NormalizedCatalog: Sendable, Equatable {
        public let promptKeys: [String]
        public let entriesByKey: [String: BangkokPromptCatalogEntryDTO]

        public init(promptKeys: [String], entriesByKey: [String: BangkokPromptCatalogEntryDTO]) {
            self.promptKeys = promptKeys
            self.entriesByKey = entriesByKey
        }
    }

    public static func normalizeCatalog(_ catalog: BangkokPromptCatalogDTO?) -> NormalizedCatalog {
        guard let catalog else {
            return NormalizedCatalog(promptKeys: basePromptTemplateKeys, entriesByKey: [:])
        }

        var keys: [String] = []
        var seen: Set<String> = []
        for rawKey in catalog.promptKeys ?? [] {
            guard !rawKey.isEmpty, seen.insert(rawKey).inserted else { continue }
            keys.append(rawKey)
        }
        for baseKey in basePromptTemplateKeys where seen.insert(baseKey).inserted {
            keys.append(baseKey)
        }

        var entriesByKey: [String: BangkokPromptCatalogEntryDTO] = [:]
        for entry in catalog.dynamicPromptEntries ?? [] {
            guard !entry.promptKey.isEmpty, seen.contains(entry.promptKey) else { continue }
            entriesByKey[entry.promptKey] = entry
        }

        return NormalizedCatalog(promptKeys: keys, entriesByKey: entriesByKey)
    }

    public static func normalizeTemplates(
        raw: [String: String],
        promptKeys: [String],
        entriesByKey: [String: BangkokPromptCatalogEntryDTO]
    ) -> [String: String] {
        var out: [String: String] = [:]
        out.reserveCapacity(promptKeys.count)
        for key in promptKeys {
            if let configured = raw[key], !configured.isEmpty {
                out[key] = configured
            } else if let fallbackKey = entriesByKey[key]?.fallbackPromptKey,
                      let fallback = raw[fallbackKey] {
                out[key] = fallback
            } else {
                out[key] = ""
            }
        }
        return out
    }

    public static func clampTemplate(_ text: String, maxLength: Int = bangkokMaxPromptTemplateLength) -> String {
        guard maxLength >= 0 else { return "" }
        if text.count <= maxLength { return text }
        return String(text.prefix(maxLength))
    }

    public static func resolvedSelectedKey(current: String, available: [String]) -> String {
        if available.contains(current) { return current }
        if available.contains(defaultPromptKey) { return defaultPromptKey }
        return available.first ?? defaultPromptKey
    }
}
