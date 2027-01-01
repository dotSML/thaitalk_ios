import Foundation

/// Pure history merge logic preserving optimistic negative-ID rows alongside server entries.
public enum BangkokHistoryLogic {
    public static func mergeLoadedHistory(
        remote: [BangkokHistoryItemDTO],
        existing: [BangkokHistoryItemDTO],
        limit: Int = bangkokHistoryLimit
    ) -> [BangkokHistoryItemDTO] {
        let clampedLimit = max(0, limit)
        let temporary = existing.filter { $0.id < 0 }
        return Array((remote + temporary).prefix(clampedLimit))
    }

    public static func appendOptimistic(
        temporaryId: Int,
        sourceText: String,
        direction: BangkokDirection,
        partnerId: Int?,
        response: BangkokTranslateResponseDTO,
        resolvedModel: String,
        createdAtISO: String,
        existing: [BangkokHistoryItemDTO],
        limit: Int = bangkokHistoryLimit
    ) -> [BangkokHistoryItemDTO] {
        let clampedLimit = max(0, limit)
        let normalizedId = temporaryId < 0 ? temporaryId : -abs(max(1, temporaryId))
        let item = BangkokHistoryItemDTO(
            id: normalizedId,
            sourceText: sourceText,
            translation: response.translation,
            pronunciation: response.pronunciation ?? "",
            backTranslation: response.backTranslation ?? "",
            direction: direction.rawValue,
            model: resolvedModel,
            createdAt: createdAtISO,
            partnerId: partnerId
        )
        return Array(([item] + existing).prefix(clampedLimit))
    }
}
