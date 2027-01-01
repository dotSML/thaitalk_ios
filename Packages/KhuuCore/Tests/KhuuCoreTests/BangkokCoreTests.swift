import Foundation
import Testing
@testable import KhuuCore

@Suite("Bangkok core domain logic")
struct BangkokCoreTests {
    @Test("model catalog matches all 38 Bangkok models and defaults")
    func modelCatalogParity() {
        #expect(BangkokTranslationModelCatalog.options.count == 38)
        #expect(BangkokTranslationModelCatalog.defaultModelId == "stenml/bowlingual:12b-v2.3-q5_k_m")
        #expect(BangkokTranslationModelCatalog.defaultBackTranslationModelId == "gpt-oss-120b")
        #expect(BangkokTranslationModelCatalog.resolveModelId("deepseek-flash") == "deepseek-flash-4.1")
        #expect(BangkokTranslationModelCatalog.resolveModelId("claude-sonnet-5") == "claude-opus-5-5")
        #expect(BangkokTranslationModelCatalog.resolveModelId("gemini-4-hydrogen") == "gemini-4-helium")
        #expect(BangkokTranslationModelCatalog.formatModelName("claude-sonnet-5") == "Claude Sonnet 5")
        #expect(
            BangkokTranslationModelCatalog.formatModelName("gpt-4o::review:gpt-6-luna")
                == "GPT 4o + GPT 6 Luna review"
        )
        #expect(BangkokTranslationModelCatalog.formatStatsModelLabel("") == "Unknown")
    }

    @Test("reasoning effort and maxOutputTokens normalization follow model rules")
    func reasoningAndTokensNormalization() {
        #expect(BangkokTranslationModelCatalog.isReasoningModel("gpt-6-luna"))
        #expect(!BangkokTranslationModelCatalog.isReasoningModel("gpt-4o"))
        #expect(BangkokTranslationModelCatalog.reasoningEffortValues(for: "gpt-oss-120b") == ["default", "low", "medium", "high"])
        #expect(BangkokTranslationModelCatalog.reasoningEffortValues(for: "deepseek-flash-4.1") == ["none", "low", "high", "max"])
        #expect(BangkokTranslationModelCatalog.defaultReasoningEffort(for: "deepseek-flash-4.1") == "none")
        #expect(BangkokTranslationModelCatalog.normalizeReasoningEffort(for: "gpt-oss-120b", effort: "xhigh") == "default")
        #expect(BangkokTranslationModelCatalog.normalizeReasoningEffort(for: "gpt-6-luna", effort: "max") == "max")
        #expect(BangkokTranslationModelCatalog.normalizeReasoningEffort(for: "gpt-6-luna", effort: "on") == "default")
        #expect(BangkokTranslationModelCatalog.normalizeMaxOutputTokens(fromString: "99999") == 8192)
        #expect(BangkokTranslationModelCatalog.normalizeMaxOutputTokens(fromString: "0") == 1)
        #expect(BangkokTranslationModelCatalog.normalizeMaxOutputTokens(fromString: " ") == nil)
        #expect(BangkokTranslationModelCatalog.supportsMaxOutputTokens("gemini-4-helium"))
        #expect(!BangkokTranslationModelCatalog.supportsMaxOutputTokens("gpt-6-luna"))
    }

    @Test("account settings preserve unknown web keys and distinguish null vs Anyone partner")
    func accountSettingsRoundTrip() {
        let raw: [String: BangkokJSONValue] = [
            "locale": .string("th"),
            "direction": .string("th-en"),
            "model": .string("deepseek-flash"),
            "activePartnerId": .number(0),
            "talkRoomName": .string("secret-garden"),
            "liveTranslationProvider": .string("realtime"),
            "maxOutputTokens": .number(12000),
        ]
        let normalized = BangkokAccountSettings.normalize(from: raw)
        #expect(normalized.locale == "th")
        #expect(normalized.direction == .thToEn)
        #expect(normalized.model == "deepseek-flash-4.1")
        #expect(normalized.activePartnerId == bangkokAnyonePartnerId)
        #expect(normalized.maxOutputTokens == 8192)

        let wire = normalized.toWireObject()
        #expect(wire["talkRoomName"] == .string("secret-garden"))
        #expect(wire["liveTranslationProvider"] == .string("realtime"))
        #expect(wire["activePartnerId"] == .number(0))

        var nullPartnerRaw = raw
        nullPartnerRaw["activePartnerId"] = .null
        let nullPartner = BangkokAccountSettings.normalize(from: nullPartnerRaw)
        #expect(nullPartner.activePartnerId == nil)
    }

    @Test("quick modifiers toggle case-insensitively and keep order")
    func quickModifiersToggle() {
        let added = BangkokMessageOptions.togglingQuickModifier("Polite", in: "short, funny")
        #expect(added == "short, funny, Polite")
        #expect(BangkokMessageOptions.isQuickModifierActive("polite", in: added))
        let removed = BangkokMessageOptions.togglingQuickModifier("Short", in: added)
        #expect(removed == "funny, Polite")
    }

    @Test("version-clock merges keep queued and newer local partners/glossary")
    func personalizationVersionClockMerge() {
        let localEdited = BangkokPartnerProfileDTO(id: 1, name: "Local Ploy", position: 0)
        let localQueued = BangkokPartnerProfileDTO(id: 2, name: "Queued Bow", position: 1)
        let remote1 = BangkokPartnerProfileDTO(id: 1, name: "Stale Ploy", position: 0)
        let remote2 = BangkokPartnerProfileDTO(id: 2, name: "Stale Bow", position: 1)
        let remote3 = BangkokPartnerProfileDTO(id: 3, name: "Deleted Friend", position: 2)
        let remote4 = BangkokPartnerProfileDTO(id: 4, name: "New Friend", position: 3)

        let merged = BangkokPersonalizationLogic.mergeLoadedPartners(
            remote: [remote1, remote2, remote3, remote4],
            current: [localEdited, localQueued],
            queuedIds: [2],
            deletedIds: [3],
            partnerVersions: [1: 5, 2: 2],
            snapshotVersion: 3
        )
        #expect(merged.map(\.name) == ["Local Ploy", "Queued Bow", "New Friend"])

        let gLocal = BangkokGlossaryTermDTO(id: 10, termEn: "babe", termTh: "ที่รัก", type: "petname", direction: "both", partnerId: 1)
        let gMerged = BangkokPersonalizationLogic.mergeLoadedGlossary(
            remote: [
                BangkokGlossaryTermDTO(id: 11, termEn: "deleted", termTh: "ลบ", type: "petname", direction: "both", partnerId: 1),
                BangkokGlossaryTermDTO(id: 12, termEn: "ghost", termTh: "ผี", type: "petname", direction: "both", partnerId: 3),
            ],
            current: [gLocal],
            pendingRemovalIds: [],
            deletedGlossaryIds: [11],
            deletedPartnerIds: [3],
            glossaryVersions: [10: 4],
            snapshotVersion: 2
        )
        #expect(gMerged == [gLocal])
    }

    @Test("history merge preserves negative optimistic IDs and caps at 50")
    func historyMergePreservesOptimistic() {
        let existing = [
            BangkokHistoryItemDTO(id: -1, sourceText: "New", translation: "ใหม่"),
        ]
        let remote = (1...52).map { i in
            BangkokHistoryItemDTO(id: i, sourceText: "S\(i)", translation: "T\(i)")
        }
        let merged = BangkokHistoryLogic.mergeLoadedHistory(remote: remote, existing: existing)
        #expect(merged.count == bangkokHistoryLimit)
        #expect(merged.first?.id == 1)
        #expect(merged.last?.id == 50)

        let smallRemote = [BangkokHistoryItemDTO(id: 10, sourceText: "R", translation: "อาร์")]
        let smallMerged = BangkokHistoryLogic.mergeLoadedHistory(remote: smallRemote, existing: existing)
        #expect(smallMerged.map(\.id) == [10, -1])
    }

    @Test("prompt catalog normalizes base keys, fallbacks, and clamps length")
    func promptCatalogNormalization() {
        let catalog = BangkokPromptCatalogDTO(
            promptKeys: ["customKey"],
            dynamicPromptEntries: [
                BangkokPromptCatalogEntryDTO(
                    promptKey: "customKey",
                    templateType: "modelSystem",
                    modelId: "gpt-6-luna",
                    direction: "en-th",
                    fallbackPromptKey: "structuredTranslationPrompt"
                )
            ]
        )
        let normalized = BangkokPromptLogic.normalizeCatalog(catalog)
        #expect(normalized.promptKeys.contains("customKey"))
        #expect(normalized.promptKeys.contains("structuredTranslationPrompt"))
        let templates = BangkokPromptLogic.normalizeTemplates(
            raw: ["structuredTranslationPrompt": "BASE PROMPT"],
            promptKeys: normalized.promptKeys,
            entriesByKey: normalized.entriesByKey
        )
        #expect(templates["customKey"] == "BASE PROMPT")
        #expect(BangkokPromptLogic.clampTemplate(String(repeating: "a", count: 25_000)).count == 20_000)
    }
}
