import Foundation

/// Pure version-clock merge rules matching bangkok-client's PersonalizationService.
public enum BangkokPersonalizationLogic {
    public static func mergeLoadedPartners(
        remote: [BangkokPartnerProfileDTO],
        current: [BangkokPartnerProfileDTO],
        queuedIds: Set<Int>,
        deletedIds: Set<Int>,
        partnerVersions: [Int: Int],
        snapshotVersion: Int
    ) -> [BangkokPartnerProfileDTO] {
        let currentById = Dictionary(uniqueKeysWithValues: current.map { ($0.id, $0) })
        func shouldKeepLocal(_ id: Int) -> Bool {
            queuedIds.contains(id) || (partnerVersions[id] ?? 0) > snapshotVersion
        }

        var next: [Int: BangkokPartnerProfileDTO] = [:]
        for item in remote where !deletedIds.contains(item.id) {
            next[item.id] = shouldKeepLocal(item.id) ? (currentById[item.id] ?? item) : item
        }
        for item in current where shouldKeepLocal(item.id) && !deletedIds.contains(item.id) {
            next[item.id] = item
        }
        return next.values.sorted { lhs, rhs in
            if lhs.position != rhs.position { return lhs.position < rhs.position }
            return lhs.id < rhs.id
        }
    }

    public static func mergeCreatedPartners(
        remote: [BangkokPartnerProfileDTO],
        current: [BangkokPartnerProfileDTO],
        knownIdsBeforeCreate: Set<Int>,
        deletedIds: Set<Int>
    ) -> (merged: [BangkokPartnerProfileDTO], addedIds: [Int]) {
        let currentIds = Set(current.map(\.id))
        let additions = remote.filter {
            !knownIdsBeforeCreate.contains($0.id)
                && !currentIds.contains($0.id)
                && !deletedIds.contains($0.id)
        }
        let merged = (current + additions).sorted { lhs, rhs in
            if lhs.position != rhs.position { return lhs.position < rhs.position }
            return lhs.id < rhs.id
        }
        return (merged, additions.map(\.id))
    }

    public static func mergeLoadedGlossary(
        remote: [BangkokGlossaryTermDTO],
        current: [BangkokGlossaryTermDTO],
        pendingRemovalIds: Set<Int>,
        deletedGlossaryIds: Set<Int>,
        deletedPartnerIds: Set<Int>,
        glossaryVersions: [Int: Int],
        snapshotVersion: Int
    ) -> [BangkokGlossaryTermDTO] {
        let currentById = Dictionary(uniqueKeysWithValues: current.map { ($0.id, $0) })
        func shouldKeepLocal(_ id: Int) -> Bool {
            pendingRemovalIds.contains(id) || (glossaryVersions[id] ?? 0) > snapshotVersion
        }
        func isVisible(_ term: BangkokGlossaryTermDTO) -> Bool {
            !deletedGlossaryIds.contains(term.id) && !deletedPartnerIds.contains(term.partnerId)
        }

        var next: [Int: BangkokGlossaryTermDTO] = [:]
        for term in remote where isVisible(term) {
            next[term.id] = shouldKeepLocal(term.id) ? (currentById[term.id] ?? term) : term
        }
        for term in current where isVisible(term) && shouldKeepLocal(term.id) {
            next[term.id] = term
        }
        return next.values.sorted { $0.id < $1.id }
    }

    public static func matchingGlossaryAdditions(
        response: [BangkokGlossaryTermDTO],
        knownIds: Set<Int>,
        request: BangkokGlossaryCreateRequestDTO,
        deletedGlossaryIds: Set<Int>,
        deletedPartnerIds: Set<Int>
    ) -> [BangkokGlossaryTermDTO] {
        let termEn = request.termEn.trimmingCharacters(in: .whitespacesAndNewlines)
        let termTh = request.termTh.trimmingCharacters(in: .whitespacesAndNewlines)
        let type = request.type.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedDir = request.direction.trimmingCharacters(in: .whitespacesAndNewlines)
        let direction = trimmedDir.isEmpty ? "both" : trimmedDir

        return response.filter { item in
            !knownIds.contains(item.id)
                && !deletedGlossaryIds.contains(item.id)
                && !deletedPartnerIds.contains(item.partnerId)
                && item.partnerId == request.partnerId
                && item.termEn == termEn
                && item.termTh == termTh
                && item.type == type
                && item.direction == direction
        }
    }
}
