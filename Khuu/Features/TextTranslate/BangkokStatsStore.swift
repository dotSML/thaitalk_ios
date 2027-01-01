import Foundation
import KhuuCore
import Observation

/// Usage & latency stats store (`GET /api/stats/models?range=...`).
@MainActor
@Observable
public final class BangkokStatsStore {
    public var selectedRange: BangkokStatsRange = .week
    public private(set) var stats: [BangkokModelStatsDTO] = []
    public private(set) var loading: Bool = false
    public private(set) var loadFailed: Bool = false
    public private(set) var stale: Bool = false
    public private(set) var lastUpdated: Date? = nil

    public var totalRequests: Int {
        stats.reduce(0) { $0 + $1.count }
    }

    public var totalTimedRequests: Int {
        stats.reduce(0) { $0 + $1.timedCount }
    }

    public var weightedAverageResponseTimeMs: Double? {
        var totalWeighted: Double = 0
        var timedCount = 0
        for row in stats {
            guard let avg = row.averageResponseTimeMs, row.timedCount > 0 else { continue }
            totalWeighted += avg * Double(row.timedCount)
            timedCount += row.timedCount
        }
        guard timedCount > 0 else { return nil }
        return totalWeighted / Double(timedCount)
    }

    public var topModel: BangkokModelStatsDTO? {
        stats.max { $0.count < $1.count }
    }

    public func sharePercent(for item: BangkokModelStatsDTO) -> Double {
        let total = totalRequests
        guard total > 0 else { return 0 }
        return (Double(item.count) / Double(total)) * 100.0
    }

    private let api: any BangkokAPIProviding
    private var latestRequestId: UInt64 = 0

    public init(api: any BangkokAPIProviding) {
        self.api = api
    }

    public func selectRange(_ range: BangkokStatsRange) async {
        guard range != selectedRange else { return }
        selectedRange = range
        await load(background: false)
    }

    public func load(background: Bool = false) async {
        latestRequestId &+= 1
        let reqId = latestRequestId
        let range = selectedRange

        if !background {
            loading = true
            loadFailed = false
        }

        do {
            let result = try await api.fetchModelStats(range: range)
            guard reqId == latestRequestId else { return }
            stats = result
            loading = false
            loadFailed = false
            stale = false
            lastUpdated = Date()
        } catch is CancellationError {
            return
        } catch {
            guard reqId == latestRequestId else { return }
            if !background {
                loadFailed = true
            } else if !stats.isEmpty {
                stale = true
            }
            loading = false
        }
    }
}
