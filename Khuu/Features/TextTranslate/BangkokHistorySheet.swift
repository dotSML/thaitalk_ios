import KhuuCore
import SwiftUI

/// Modal history sheet showing the latest 50 Bangkok translations (plus optimistic local entries).
public struct BangkokHistorySheet: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme

    @Bindable public var vm: BangkokTranslateViewModel
    public let copy: BangkokCopy
    public let onSelect: (BangkokHistoryItemDTO) -> Void

    public init(
        vm: BangkokTranslateViewModel,
        copy: BangkokCopy,
        onSelect: @escaping (BangkokHistoryItemDTO) -> Void
    ) {
        self.vm = vm
        self.copy = copy
        self.onSelect = onSelect
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                LazyVStack(spacing: 10) {
                    switch vm.historyState {
                    case .loading:
                        ProgressView(copy.historyLoading)
                            .foregroundStyle(KhuuTheme.mutedText(colorScheme))
                            .padding(.vertical, 48)
                    case .failed:
                        VStack(spacing: 12) {
                            Text(copy.historyLoadFailed)
                                .font(.subheadline)
                                .foregroundStyle(KhuuTheme.dangerText(colorScheme))
                            Button(copy.retry) {
                                Task { await vm.fetchHistory() }
                            }
                            .buttonStyle(BangkokSecondaryButtonStyle())
                        }
                        .padding(.vertical, 48)
                    default:
                        if vm.history.isEmpty {
                            VStack(spacing: 10) {
                                Image(systemName: "clock")
                                    .font(.system(size: 34, weight: .light))
                                    .foregroundStyle(KhuuTheme.mutedText(colorScheme).opacity(0.45))
                                Text(copy.historyEmpty)
                                    .font(.subheadline)
                                    .foregroundStyle(KhuuTheme.mutedText(colorScheme))
                            }
                            .padding(.vertical, 60)
                        } else {
                            ForEach(vm.history) { item in
                                historyRow(item)
                            }
                        }
                    }
                }
                .padding(16)
            }
            .background(KhuuTheme.canvasBackground(colorScheme).ignoresSafeArea())
            .navigationTitle(copy.historyTitle)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button(copy.closeLabel) { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
    }

    private func historyRow(_ item: BangkokHistoryItemDTO) -> some View {
        let dirLabel = item.direction == BangkokDirection.thToEn.rawValue ? "TH → EN" : "EN → TH"
        let modelLabel = BangkokTranslationModelCatalog.formatModelName(item.model)
        return Button {
            onSelect(item)
        } label: {
            VStack(alignment: .leading, spacing: 6) {
                HStack {
                    Text(dirLabel)
                        .font(.system(size: 10, weight: .bold))
                        .tracking(1.0)
                        .foregroundStyle(KhuuTheme.sunsetAccentText(colorScheme))
                    Spacer()
                    if let createdAt = item.createdAt {
                        Text(Self.formatTimestamp(createdAt))
                            .font(.system(size: 11))
                            .foregroundStyle(KhuuTheme.mutedText(colorScheme))
                    }
                }

                Text(item.sourceText)
                    .font(.system(size: 14, weight: .medium))
                    .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                    .lineLimit(2)
                    .thaiTextIfNeeded(item.sourceText, lineSpacing: 3, relativeTo: .subheadline)

                Text(item.translation)
                    .font(.system(size: 14))
                    .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                    .lineLimit(2)
                    .thaiTextIfNeeded(item.translation, lineSpacing: 3, relativeTo: .subheadline)

                HStack(alignment: .center, spacing: 8) {
                    if let back = item.backTranslation, !back.isEmpty {
                        Text(back)
                            .font(.system(size: 12))
                            .italic()
                            .foregroundStyle(KhuuTheme.mutedText(colorScheme))
                            .lineLimit(1)
                    }
                    Spacer()
                    if !modelLabel.isEmpty {
                        Text(modelLabel.uppercased())
                            .font(.system(size: 9.5, weight: .semibold))
                            .foregroundStyle(KhuuTheme.mutedText(colorScheme))
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(KhuuTheme.surfaceBackground(colorScheme), in: Capsule())
                            .overlay(Capsule().stroke(KhuuTheme.subtleBorder(colorScheme), lineWidth: 1))
                            .lineLimit(1)
                    }
                }
                .padding(.top, 2)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(14)
            .background(KhuuTheme.fieldBackground(colorScheme), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .stroke(KhuuTheme.subtleBorder(colorScheme), lineWidth: 1)
            )
        }
        .buttonStyle(.plain)
    }

    private static let isoWithFractions: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()

    private static let isoStandard = ISO8601DateFormatter()

    private static let displayFormatter: DateFormatter = {
        let f = DateFormatter()
        f.dateStyle = .short
        f.timeStyle = .short
        return f
    }()

    private static func formatTimestamp(_ raw: String) -> String {
        if let date = isoWithFractions.date(from: raw) ?? isoStandard.date(from: raw) {
            return displayFormatter.string(from: date)
        }
        return raw
    }
}
