import Foundation
import KhuuCore
import Observation

/// Manages Bangkok partner profiles, axis schema, and per-profile glossaries with
/// 600 ms debounced queued PUTs, version-clock merge safety, and optimistic delete rollback.
@MainActor
@Observable
public final class BangkokPersonalizationStore {
    public enum LoadState: String, Sendable, Equatable {
        case idle
        case loading
        case loaded
        case error
    }

    public enum PartnerSaveStatus: String, Sendable, Equatable {
        case idle
        case saving
        case saved
        case failed
    }

    public private(set) var status: BangkokPersonalizationStatusDTO? = nil
    public private(set) var schema: BangkokPersonalizationSchemaDTO? = nil
    public private(set) var partners: [BangkokPartnerProfileDTO] = []
    public private(set) var glossary: [BangkokGlossaryTermDTO] = []

    public private(set) var partnersLoadState: LoadState = .idle
    public private(set) var schemaLoadState: LoadState = .idle
    public private(set) var glossaryLoadState: LoadState = .idle
    public private(set) var partnerSaveStatuses: [Int: PartnerSaveStatus] = [:]
    public private(set) var saving: Bool = false
    public private(set) var lastError: String? = nil

    public var onUnauthorized: (() -> Void)?

    public var registerPairs: [BangkokRegisterPairDTO] {
        schema?.registerPairs ?? []
    }

    private struct QueuedPartnerSave {
        var partner: BangkokPartnerProfileDTO
        var revision: Int
        var timerTask: Task<Void, Never>?
    }

    private let api: any BangkokAPIProviding
    private let saveDebounceDuration: Duration
    private var queuedPartnerSaves: [Int: QueuedPartnerSave] = [:]
    private var inFlightPartnerSaves: [Int: Int] = [:]
    private var partnerSaveWaiters: [Int: [CheckedContinuation<Bool, Never>]] = [:]
    private var deletedPartnerIds: Set<Int> = []
    private var deletedGlossaryIds: Set<Int> = []
    private var pendingGlossaryRemovalIds: Set<Int> = []
    private var partnerVersions: [Int: Int] = [:]
    private var glossaryVersions: [Int: Int] = [:]
    private var partnerVersion: Int = 0
    private var glossaryVersion: Int = 0
    private var partnersLoadRequest: Int = 0
    private var glossaryLoadRequest: Int = 0
    private var activeMutations: Int = 0
    private var generation: Int = 0

    public init(
        api: any BangkokAPIProviding,
        saveDebounceDuration: Duration = .milliseconds(600)
    ) {
        self.api = api
        self.saveDebounceDuration = saveDebounceDuration
    }

    public func reset() {
        generation &+= 1
        for queued in queuedPartnerSaves.values {
            queued.timerTask?.cancel()
        }
        queuedPartnerSaves.removeAll()
        inFlightPartnerSaves.removeAll()
        for id in Array(partnerSaveWaiters.keys) {
            resolveWaiters(for: id, saved: false)
        }
        deletedPartnerIds.removeAll()
        deletedGlossaryIds.removeAll()
        pendingGlossaryRemovalIds.removeAll()
        partnerVersions.removeAll()
        glossaryVersions.removeAll()
        partnerVersion = 0
        glossaryVersion = 0
        activeMutations = 0
        status = nil
        schema = nil
        partners = []
        glossary = []
        partnersLoadState = .idle
        schemaLoadState = .idle
        glossaryLoadState = .idle
        partnerSaveStatuses = [:]
        saving = false
        lastError = nil
    }

    public func partnerSaveStatus(for partnerId: Int) -> PartnerSaveStatus {
        partnerSaveStatuses[partnerId] ?? .idle
    }

    // MARK: - Loading

    public func refreshAll() async {
        async let s: Void = refreshStatus()
        async let sch: Void = loadSchema()
        async let p: Void = loadPartners()
        async let g: Void = loadGlossary()
        _ = await (s, sch, p, g)
    }

    public func refreshStatus() async {
        let gen = generation
        do {
            let result = try await api.fetchPersonalizationStatus()
            guard gen == generation else { return }
            status = result
        } catch let error as BangkokAPIError {
            handleAuthIfNeeded(error)
        } catch {}
    }

    public func loadSchema() async {
        guard schema == nil, schemaLoadState != .loading else { return }
        let gen = generation
        schemaLoadState = .loading
        do {
            let result = try await api.fetchPersonalizationSchema()
            guard gen == generation else { return }
            schema = result
            schemaLoadState = .loaded
        } catch let error as BangkokAPIError {
            guard gen == generation else { return }
            schemaLoadState = .error
            lastError = error.localizedDescription
            handleAuthIfNeeded(error)
        } catch {
            guard gen == generation else { return }
            schemaLoadState = .error
            lastError = error.localizedDescription
        }
    }

    public func loadPartners() async {
        let gen = generation
        partnersLoadRequest &+= 1
        let requestId = partnersLoadRequest
        let snapshotVersion = partnerVersion
        partnersLoadState = .loading

        do {
            let remote = try await api.fetchPartners()
            guard gen == generation, requestId == partnersLoadRequest else { return }
            partners = BangkokPersonalizationLogic.mergeLoadedPartners(
                remote: remote,
                current: partners,
                queuedIds: Set(queuedPartnerSaves.keys),
                deletedIds: deletedPartnerIds,
                partnerVersions: partnerVersions,
                snapshotVersion: snapshotVersion
            )
            partnersLoadState = .loaded
            clearLastErrorIfHealthy()
        } catch is CancellationError {
            return
        } catch let error as BangkokAPIError {
            guard gen == generation, requestId == partnersLoadRequest else { return }
            partnersLoadState = .error
            lastError = error.localizedDescription
            handleAuthIfNeeded(error)
        } catch {
            guard gen == generation, requestId == partnersLoadRequest else { return }
            partnersLoadState = .error
            lastError = error.localizedDescription
        }
    }

    public func loadGlossary() async {
        let gen = generation
        glossaryLoadRequest &+= 1
        let requestId = glossaryLoadRequest
        let snapshotVersion = glossaryVersion
        glossaryLoadState = .loading

        do {
            let remote = try await api.fetchGlossary()
            guard gen == generation, requestId == glossaryLoadRequest else { return }
            glossary = BangkokPersonalizationLogic.mergeLoadedGlossary(
                remote: remote,
                current: glossary,
                pendingRemovalIds: pendingGlossaryRemovalIds,
                deletedGlossaryIds: deletedGlossaryIds,
                deletedPartnerIds: deletedPartnerIds,
                glossaryVersions: glossaryVersions,
                snapshotVersion: snapshotVersion
            )
            glossaryLoadState = .loaded
            clearLastErrorIfHealthy()
        } catch is CancellationError {
            return
        } catch let error as BangkokAPIError {
            guard gen == generation, requestId == glossaryLoadRequest else { return }
            glossaryLoadState = .error
            lastError = error.localizedDescription
            handleAuthIfNeeded(error)
        } catch {
            guard gen == generation, requestId == glossaryLoadRequest else { return }
            glossaryLoadState = .error
            lastError = error.localizedDescription
        }
    }

    // MARK: - Partner CRUD

    @discardableResult
    public func createPartner(name: String, relationship: String = "unknown") async -> BangkokPartnerProfileDTO? {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, partners.count < bangkokMaxPartners else { return nil }
        let gen = generation
        let knownIds = Set(partners.map(\.id))
        beginMutation()
        defer { finishMutation(expectedGen: gen) }

        do {
            let remote = try await api.createPartner(name: trimmed, relationship: relationship)
            guard gen == generation else { return nil }
            let (merged, addedIds) = BangkokPersonalizationLogic.mergeCreatedPartners(
                remote: remote,
                current: partners,
                knownIdsBeforeCreate: knownIds,
                deletedIds: deletedPartnerIds
            )
            for id in addedIds { touchPartner(id) }
            partners = merged
            Task { await refreshStatus() }
            return merged.last { addedIds.contains($0.id) }
        } catch let error as BangkokAPIError {
            guard gen == generation else { return nil }
            lastError = error.localizedDescription
            handleAuthIfNeeded(error)
            return nil
        } catch {
            guard gen == generation else { return nil }
            lastError = error.localizedDescription
            return nil
        }
    }

    public func queuePartnerPatch(partnerId: Int, _ patch: BangkokPartnerPatch) {
        guard !deletedPartnerIds.contains(partnerId) else { return }
        guard let base = queuedPartnerSaves[partnerId]?.partner ?? partners.first(where: { $0.id == partnerId }) else {
            return
        }
        let updated = patch.applying(to: base)
        queuePartner(updated)
    }

    public func retryPartnerSave(partnerId: Int) {
        guard var queued = queuedPartnerSaves[partnerId] else { return }
        queued.timerTask?.cancel()
        queued.timerTask = nil
        queuedPartnerSaves[partnerId] = queued
        partnerSaveStatuses[partnerId] = .saving
        let revision = queued.revision
        let gen = generation
        Task { @MainActor [weak self] in
            await self?.dispatchPartnerSave(partnerId: partnerId, revision: revision, expectedGen: gen)
        }
    }

    public func flushPartnerSave(partnerId: Int) async -> Bool {
        guard !deletedPartnerIds.contains(partnerId),
              partners.contains(where: { $0.id == partnerId }) else {
            return false
        }
        if queuedPartnerSaves[partnerId] == nil {
            return inFlightPartnerSaves[partnerId] == nil
        }
        return await withCheckedContinuation { continuation in
            partnerSaveWaiters[partnerId, default: []].append(continuation)
            retryPartnerSave(partnerId: partnerId)
        }
    }

    public func flushAllPendingSaves() async {
        let ids = Array(queuedPartnerSaves.keys)
        for id in ids {
            _ = await flushPartnerSave(partnerId: id)
        }
    }

    @discardableResult
    public func deletePartner(partnerId: Int) async -> Bool {
        let gen = generation
        let originalPartner = partners.first { $0.id == partnerId }
        let originalGlossary = glossary.filter { $0.partnerId == partnerId }
        let existingDraft = queuedPartnerSaves[partnerId]

        discardDraft(for: partnerId)
        deletedPartnerIds.insert(partnerId)
        touchPartner(partnerId)
        beginMutation()
        defer { finishMutation(expectedGen: gen) }

        do {
            _ = try await api.deletePartner(id: partnerId)
            guard gen == generation else { return false }
            partners.removeAll { $0.id == partnerId }
            glossary.removeAll { $0.partnerId == partnerId }
            touchPartner(partnerId)
            Task { await refreshStatus() }
            return true
        } catch let error as BangkokAPIError {
            guard gen == generation else { return false }
            restoreAfterFailedDelete(
                partnerId: partnerId,
                originalPartner: originalPartner,
                originalGlossary: originalGlossary,
                draft: existingDraft
            )
            lastError = error.localizedDescription
            handleAuthIfNeeded(error)
            return false
        } catch {
            guard gen == generation else { return false }
            restoreAfterFailedDelete(
                partnerId: partnerId,
                originalPartner: originalPartner,
                originalGlossary: originalGlossary,
                draft: existingDraft
            )
            lastError = error.localizedDescription
            return false
        }
    }

    // MARK: - Glossary CRUD

    @discardableResult
    public func addGlossaryTerm(_ request: BangkokGlossaryCreateRequestDTO) async -> Bool {
        let gen = generation
        let knownIds = Set(glossary.map(\.id))
        do {
            let remote = try await api.addGlossaryTerm(request)
            guard gen == generation else { return false }
            let additions = BangkokPersonalizationLogic.matchingGlossaryAdditions(
                response: remote,
                knownIds: knownIds,
                request: request,
                deletedGlossaryIds: deletedGlossaryIds,
                deletedPartnerIds: deletedPartnerIds
            )
            addGlossaryRows(additions)
            return true
        } catch let error as BangkokAPIError {
            guard gen == generation else { return false }
            lastError = error.localizedDescription
            handleAuthIfNeeded(error)
            return false
        } catch {
            guard gen == generation else { return false }
            lastError = error.localizedDescription
            return false
        }
    }

    @discardableResult
    public func removeGlossaryTerm(id termId: Int) async -> Bool {
        guard !pendingGlossaryRemovalIds.contains(termId) else { return false }
        let gen = generation
        let original = glossary.first { $0.id == termId }
        pendingGlossaryRemovalIds.insert(termId)
        defer {
            if gen == generation {
                pendingGlossaryRemovalIds.remove(termId)
            }
        }

        do {
            _ = try await api.removeGlossaryTerm(id: termId)
            guard gen == generation else { return false }
            deletedGlossaryIds.insert(termId)
            touchGlossary(termId)
            glossary.removeAll { $0.id == termId }
            return true
        } catch let error as BangkokAPIError {
            guard gen == generation else { return false }
            touchGlossary(termId)
            if let original { addGlossaryRows([original]) }
            lastError = error.localizedDescription
            handleAuthIfNeeded(error)
            return false
        } catch {
            guard gen == generation else { return false }
            touchGlossary(termId)
            if let original { addGlossaryRows([original]) }
            lastError = error.localizedDescription
            return false
        }
    }

    // MARK: - Private Queue Internals

    private func queuePartner(_ partner: BangkokPartnerProfileDTO) {
        queuedPartnerSaves[partner.id]?.timerTask?.cancel()
        let revision = touchPartner(partner.id)
        replacePartner(partner)
        partnerSaveStatuses[partner.id] = .saving

        let partnerId = partner.id
        let gen = generation
        if partnerSaveWaiters[partnerId] != nil {
            queuedPartnerSaves[partnerId] = QueuedPartnerSave(partner: partner, revision: revision, timerTask: nil)
            Task { @MainActor [weak self] in
                await self?.dispatchPartnerSave(partnerId: partnerId, revision: revision, expectedGen: gen)
            }
        } else {
            let delay = saveDebounceDuration
            let timerTask = Task { @MainActor [weak self] in
                do {
                    try await Task.sleep(for: delay)
                } catch {
                    return
                }
                await self?.dispatchPartnerSave(partnerId: partnerId, revision: revision, expectedGen: gen)
            }
            queuedPartnerSaves[partnerId] = QueuedPartnerSave(partner: partner, revision: revision, timerTask: timerTask)
        }
    }

    private func dispatchPartnerSave(partnerId: Int, revision: Int, expectedGen: Int) async {
        guard expectedGen == generation,
              var queued = queuedPartnerSaves[partnerId],
              queued.revision == revision else {
            return
        }
        queued.timerTask = nil
        queuedPartnerSaves[partnerId] = queued

        guard inFlightPartnerSaves[partnerId] == nil,
              !deletedPartnerIds.contains(partnerId) else {
            return
        }

        inFlightPartnerSaves[partnerId] = revision
        let body = queued.partner.toUpdateRequest()

        var remoteMatch: BangkokPartnerProfileDTO?
        do {
            let response = try await api.updatePartner(id: partnerId, body: body)
            guard expectedGen == generation else { return }
            remoteMatch = response.first { $0.id == partnerId }
        } catch let error as BangkokAPIError {
            guard expectedGen == generation else { return }
            lastError = error.localizedDescription
            handleAuthIfNeeded(error)
        } catch {
            guard expectedGen == generation else { return }
            lastError = error.localizedDescription
        }

        finishPartnerSave(partnerId: partnerId, revision: revision, remote: remoteMatch, expectedGen: expectedGen)
    }

    private func finishPartnerSave(
        partnerId: Int,
        revision: Int,
        remote: BangkokPartnerProfileDTO?,
        expectedGen: Int
    ) {
        inFlightPartnerSaves.removeValue(forKey: partnerId)
        guard !deletedPartnerIds.contains(partnerId),
              let latest = queuedPartnerSaves[partnerId] else {
            return
        }
        if remote != nil {
            touchPartner(partnerId)
        }
        if latest.revision != revision {
            if latest.timerTask == nil {
                Task { @MainActor [weak self] in
                    await self?.dispatchPartnerSave(
                        partnerId: partnerId,
                        revision: latest.revision,
                        expectedGen: expectedGen
                    )
                }
            }
            return
        }
        guard let remote else {
            partnerSaveStatuses[partnerId] = .failed
            resolveWaiters(for: partnerId, saved: false)
            return
        }
        replacePartner(remote)
        queuedPartnerSaves.removeValue(forKey: partnerId)
        partnerSaveStatuses[partnerId] = .saved
        resolveWaiters(for: partnerId, saved: true)
    }

    private func restoreAfterFailedDelete(
        partnerId: Int,
        originalPartner: BangkokPartnerProfileDTO?,
        originalGlossary: [BangkokGlossaryTermDTO],
        draft: QueuedPartnerSave?
    ) {
        deletedPartnerIds.remove(partnerId)
        addGlossaryRows(originalGlossary)
        if let draft {
            let rev = touchPartner(partnerId)
            queuedPartnerSaves[partnerId] = QueuedPartnerSave(partner: draft.partner, revision: rev, timerTask: nil)
            replacePartner(draft.partner)
            partnerSaveStatuses[partnerId] = .failed
        } else if let originalPartner {
            touchPartner(partnerId)
            replacePartner(originalPartner)
        }
    }

    private func discardDraft(for partnerId: Int) {
        queuedPartnerSaves[partnerId]?.timerTask?.cancel()
        queuedPartnerSaves.removeValue(forKey: partnerId)
        resolveWaiters(for: partnerId, saved: false)
        partnerSaveStatuses.removeValue(forKey: partnerId)
    }

    private func resolveWaiters(for partnerId: Int, saved: Bool) {
        guard let waiters = partnerSaveWaiters.removeValue(forKey: partnerId) else { return }
        for waiter in waiters {
            waiter.resume(returning: saved)
        }
    }

    private func replacePartner(_ partner: BangkokPartnerProfileDTO) {
        if let idx = partners.firstIndex(where: { $0.id == partner.id }) {
            partners[idx] = partner
        } else {
            partners.append(partner)
            partners.sort { lhs, rhs in
                if lhs.position != rhs.position { return lhs.position < rhs.position }
                return lhs.id < rhs.id
            }
        }
    }

    private func addGlossaryRows(_ rows: [BangkokGlossaryTermDTO]) {
        let currentIds = Set(glossary.map(\.id))
        let additions = rows.filter {
            !currentIds.contains($0.id)
                && !deletedGlossaryIds.contains($0.id)
                && !deletedPartnerIds.contains($0.partnerId)
        }
        for term in additions { touchGlossary(term.id) }
        if !additions.isEmpty {
            glossary = (glossary + additions).sorted { $0.id < $1.id }
        }
    }

    @discardableResult
    private func touchPartner(_ id: Int) -> Int {
        partnerVersion &+= 1
        partnerVersions[id] = partnerVersion
        return partnerVersion
    }

    private func touchGlossary(_ id: Int) {
        glossaryVersion &+= 1
        glossaryVersions[id] = glossaryVersion
    }

    private func beginMutation() {
        activeMutations += 1
        saving = true
    }

    private func finishMutation(expectedGen: Int) {
        guard expectedGen == generation else { return }
        activeMutations = max(0, activeMutations - 1)
        saving = activeMutations > 0
    }

    private func clearLastErrorIfHealthy() {
        if partnersLoadState != .error && schemaLoadState != .error && glossaryLoadState != .error {
            lastError = nil
        }
    }

    private func handleAuthIfNeeded(_ error: BangkokAPIError) {
        if case .unauthorized = error {
            onUnauthorized?()
        }
    }
}
