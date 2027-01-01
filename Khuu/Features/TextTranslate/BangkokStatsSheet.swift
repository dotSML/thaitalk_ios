import Charts
import KhuuCore
import SwiftUI

/// Native Swift Charts usage & latency analytics sheet mirroring bangkok-client/src/app/stats.
public struct BangkokStatsSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme

    @Bindable public var store: BangkokStatsStore
    public let copy: BangkokCopy

    private static let lightSeries: [Color] = [
        Color(hex: 0x2A78D6), Color(hex: 0x1BAF7A), Color(hex: 0xEDA100), Color(hex: 0x008300),
        Color(hex: 0x4A3AA7), Color(hex: 0xE34948), Color(hex: 0xE87BA4), Color(hex: 0xEB6834),
    ]

    private static let darkSeries: [Color] = [
        Color(hex: 0x3987E5), Color(hex: 0x199E70), Color(hex: 0xC98500), Color(hex: 0x008300),
        Color(hex: 0x9085E9), Color(hex: 0xE66767), Color(hex: 0xD55181), Color(hex: 0xD95926),
    ]

    public init(store: BangkokStatsStore, copy: BangkokCopy) {
        self.store = store
        self.copy = copy
    }

    private func seriesColor(_ index: Int) -> Color {
        let palette = colorScheme == .dark ? Self.darkSeries : Self.lightSeries
        return palette[index % palette.count]
    }

    private func formatMs(_ ms: Double?) -> String {
        guard let ms else { return "N/A" }
        return "\(Int(ms.rounded())) ms"
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    rangePicker

                    if store.stale {
                        KhuuAlertBanner(tone: .warning, message: copy.statsStale)
                    }

                    if store.loading && store.stats.isEmpty {
                        ProgressView(copy.statsLoading)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 48)
                    } else if store.loadFailed && store.stats.isEmpty {
                        VStack(spacing: 12) {
                            Text(copy.statsLoadFailed)
                                .foregroundStyle(KhuuTheme.dangerText(colorScheme))
                            Button(copy.retry) {
                                Task { await store.load(background: false) }
                            }
                            .buttonStyle(BangkokSecondaryButtonStyle())
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 48)
                    } else {
                        kpiRow
                        chartCard
                        detailsCard
                    }
                }
                .padding(16)
            }
            .background(KhuuTheme.canvasBackground(colorScheme).ignoresSafeArea())
            .refreshable {
                await store.load(background: !store.stats.isEmpty)
            }
            .navigationTitle(copy.statsTitle)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button {
                        Task { await store.load(background: !store.stats.isEmpty) }
                    } label: {
                        Image(systemName: "arrow.clockwise")
                    }
                    .accessibilityLabel(copy.statsRefresh)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(copy.closeLabel) { dismiss() }
                }
            }
            .task {
                await store.load(background: !store.stats.isEmpty)
            }
        }
    }

    private var rangePicker: some View {
        Picker(
            copy.statsTitle,
            selection: Binding(
                get: { store.selectedRange },
                set: { next in Task { await store.selectRange(next) } }
            )
        ) {
            ForEach(BangkokStatsRange.allCases) { range in
                Text(copy.statsRangeLabel(range)).tag(range)
            }
        }
        .pickerStyle(.segmented)
    }

    private var kpiRow: some View {
        LazyVGrid(columns: [GridItem(.flexible()), GridItem(.flexible()), GridItem(.flexible())], spacing: 10) {
            kpiTile(title: copy.statsRequests, value: "\(store.totalRequests)")
            kpiTile(title: copy.statsAvgResponse, value: formatMs(store.weightedAverageResponseTimeMs))
            kpiTile(
                title: copy.statsTop,
                value: store.topModel.map { BangkokTranslationModelCatalog.formatStatsModelLabel($0.model) } ?? "—"
            )
        }
    }

    private func kpiTile(title: String, value: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            BangkokEyebrow(title)
            Text(value)
                .font(.system(size: 16, weight: .bold))
                .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                .lineLimit(1)
                .minimumScaleFactor(0.7)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(12)
        .bangkokCard(cornerRadius: 16)
    }

    private var chartCard: some View {
        VStack(alignment: .leading, spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text(copy.statsUsageSplitTitle)
                    .font(.headline)
                    .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                Text(copy.statsUsageSplitHint)
                    .font(.caption)
                    .foregroundStyle(KhuuTheme.mutedText(colorScheme))
            }

            if store.stats.isEmpty {
                Text(copy.statsEmptyChart)
                    .font(.subheadline)
                    .foregroundStyle(KhuuTheme.mutedText(colorScheme))
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 32)
            } else {
                Chart(Array(store.stats.enumerated()), id: \.element.id) { index, item in
                    SectorMark(
                        angle: .value("Requests", item.count),
                        innerRadius: .ratio(0.68),
                        angularInset: 1.5
                    )
                    .cornerRadius(4)
                    .foregroundStyle(seriesColor(index))
                }
                .frame(height: 220)

                FlowLayout(spacing: 8, alignment: .leading) {
                    ForEach(Array(store.stats.enumerated()), id: \.element.id) { index, item in
                        HStack(spacing: 5) {
                            Circle()
                                .fill(seriesColor(index))
                                .frame(width: 8, height: 8)
                            Text(BangkokTranslationModelCatalog.formatStatsModelLabel(item.model))
                                .font(.caption)
                                .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                                .lineLimit(1)
                        }
                    }
                }
            }
        }
        .padding(16)
        .bangkokCard()
    }

    private var detailsCard: some View {
        VStack(alignment: .leading, spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text(copy.statsUsageDetailsTitle)
                    .font(.headline)
                    .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                Text(copy.statsUsageDetailsHint)
                    .font(.caption)
                    .foregroundStyle(KhuuTheme.mutedText(colorScheme))
            }

            if store.stats.isEmpty {
                Text(copy.statsEmptyDetails)
                    .font(.subheadline)
                    .foregroundStyle(KhuuTheme.mutedText(colorScheme))
            } else {
                ForEach(Array(store.stats.enumerated()), id: \.element.id) { index, item in
                    let pct = store.sharePercent(for: item)
                    VStack(alignment: .leading, spacing: 6) {
                        HStack {
                            Circle()
                                .fill(seriesColor(index))
                                .frame(width: 8, height: 8)
                            Text(BangkokTranslationModelCatalog.formatStatsModelLabel(item.model))
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                                .lineLimit(1)
                            Spacer()
                            Text("\(item.count) (\(String(format: "%.0f", pct))%)")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                        }

                        GeometryReader { geo in
                            ZStack(alignment: .leading) {
                                Capsule()
                                    .fill(KhuuTheme.elevatedSurface(colorScheme))
                                Capsule()
                                    .fill(seriesColor(index))
                                    .frame(width: max(4, geo.size.width * CGFloat(pct / 100.0)))
                            }
                        }
                        .frame(height: 6)

                        if item.timedCount > 0 {
                            let minStr = item.minResponseTimeMs.map { "\($0) ms" } ?? "—"
                            let maxStr = item.maxResponseTimeMs.map { "\($0) ms" } ?? "—"
                            Text("\(formatMs(item.averageResponseTimeMs)) \(copy.statsAvgShort) · \(minStr) – \(maxStr)")
                                .font(.caption2)
                                .foregroundStyle(KhuuTheme.mutedText(colorScheme))
                        } else {
                            Text(copy.statsLatencyPending)
                                .font(.caption2)
                                .foregroundStyle(KhuuTheme.mutedText(colorScheme))
                        }
                    }
                    .padding(.vertical, 4)
                }

                Text("Response times are available for \(store.totalTimedRequests) of \(store.totalRequests) saved requests.")
                    .font(.caption2)
                    .foregroundStyle(KhuuTheme.mutedText(colorScheme))
                    .padding(.top, 4)
            }
        }
        .padding(16)
        .bangkokCard()
    }
}
