import Foundation
import KhuuCore
import Observation

/// Admin-only prompt template editor store (`GET/PUT /api/translation-prompts`).
@MainActor
@Observable
public final class BangkokPromptStore {
    public private(set) var promptKeys: [String] = BangkokPromptLogic.basePromptTemplateKeys
    public var selectedPromptKey: String = BangkokPromptLogic.defaultPromptKey
    public private(set) var templates: [String: String] = [:]
    private var persistedTemplates: [String: String] = [:]
    private var catalogEntriesByKey: [String: BangkokPromptCatalogEntryDTO] = [:]

    public private(set) var loading: Bool = false
    public private(set) var loaded: Bool = false
    public private(set) var saving: Bool = false
    public private(set) var loadFailed: Bool = false
    public private(set) var saveFailed: Bool = false
    public private(set) var versionHash: String = ""
    public private(set) var saveSuccessCount: Int = 0

    public private(set) var versions: [BangkokPromptVersionDTO] = []
    public private(set) var versionsLoading: Bool = false
    public private(set) var versionsLoadFailed: Bool = false

    public var activeTemplate: String {
        templates[selectedPromptKey] ?? ""
    }

    public var activeTemplateDirty: Bool {
        (templates[selectedPromptKey] ?? "") != (persistedTemplates[selectedPromptKey] ?? "")
    }

    public var onUnauthorized: (() -> Void)?

    private let api: any BangkokAPIProviding
    private var stateRevision: UInt64 = 0

    public init(api: any BangkokAPIProviding) {
        self.api = api
    }

    public func catalogEntry(for key: String) -> BangkokPromptCatalogEntryDTO? {
        catalogEntriesByKey[key]
    }

    public func load() async {
        guard !loading else { return }
        let revisionAtStart = stateRevision
        loading = true
        loadFailed = false
        defer { loading = false }

        do {
            let response = try await api.fetchPromptTemplates()
            guard revisionAtStart == stateRevision else { return }

            let normalized = BangkokPromptLogic.normalizeCatalog(response.catalog)
            promptKeys = normalized.promptKeys
            catalogEntriesByKey = normalized.entriesByKey
            selectedPromptKey = BangkokPromptLogic.resolvedSelectedKey(
                current: selectedPromptKey,
                available: normalized.promptKeys
            )
            let normalizedTemplates = BangkokPromptLogic.normalizeTemplates(
                raw: response.templates,
                promptKeys: normalized.promptKeys,
                entriesByKey: normalized.entriesByKey
            )
            templates = normalizedTemplates
            persistedTemplates = normalizedTemplates
            versionHash = response.versionHash ?? ""
            loaded = true
            await loadVersions(for: selectedPromptKey)
        } catch let error as BangkokAPIError {
            loadFailed = true
            if case .unauthorized = error { onUnauthorized?() }
        } catch {
            loadFailed = true
        }
    }

    public func selectPromptKey(_ key: String) {
        guard promptKeys.contains(key) else { return }
        selectedPromptKey = key
        saveFailed = false
        Task { await loadVersions(for: key) }
    }

    public func updateActiveTemplate(_ text: String) {
        let clamped = BangkokPromptLogic.clampTemplate(text)
        templates[selectedPromptKey] = clamped
        stateRevision &+= 1
        saveFailed = false
    }

    public func loadVersions(for key: String) async {
        versionsLoading = true
        versionsLoadFailed = false
        versions = []
        defer { versionsLoading = false }

        do {
            let loadedVersions = try await api.fetchPromptVersions(promptKey: key)
            guard selectedPromptKey == key else { return }
            versions = loadedVersions
        } catch {
            guard selectedPromptKey == key else { return }
            versionsLoadFailed = true
        }
    }

    public func saveActiveTemplate() async -> Bool {
        guard loaded, !saving else { return false }
        let key = selectedPromptKey
        let submitted = templates[key] ?? ""
        guard submitted != (persistedTemplates[key] ?? "") else { return false }

        saving = true
        saveFailed = false
        defer { saving = false }

        do {
            let response = try await api.updatePromptTemplate(promptKey: key, template: submitted)
            if (templates[key] ?? "") == submitted {
                templates[key] = response.template
            }
            persistedTemplates[key] = response.template
            if let hash = response.versionHash {
                versionHash = hash
            }
            stateRevision &+= 1
            saveSuccessCount += 1
            await loadVersions(for: key)
            return true
        } catch let error as BangkokAPIError {
            saveFailed = true
            if case .unauthorized = error { onUnauthorized?() }
            return false
        } catch {
            saveFailed = true
            return false
        }
    }
}
