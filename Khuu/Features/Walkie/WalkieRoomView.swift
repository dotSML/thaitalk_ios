import KhuuCore
import SwiftUI
import UIKit
import UserNotifications

private let presenceRefreshIntervalSeconds: TimeInterval = 30

private enum WalkieRoomViewSheet: Identifiable {
    case share
    case edit(WalkieMessage)

    var id: String {
        switch self {
        case .share: return "share"
        case .edit(let message): return "edit-\(message.id)"
        }
    }
}

/// Persistent 2-phone Walkie-Talkie room view with localized presence, WebSocket status strip, feed, and composer dock.
public struct WalkieRoomView: View {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.scenePhase) private var scenePhase
    @Bindable public var walkieVM: WalkieViewModel
    public var nearbyDiscovery: NearbyWalkieDiscovery?
    public let speakerMemory: SpeakerMemory
    public let showPhonetics: Bool
    public let hapticsEnabled: Bool
    public let onBack: () -> Void

    @State private var activeSheet: WalkieRoomViewSheet? = nil
    @State private var editDraft: String = ""
    @State private var isSavingEdit: Bool = false
    @State private var editSaveTask: Task<Void, Never>?
    @State private var notifStatus: UNAuthorizationStatus = .notDetermined

    public init(
        walkieVM: WalkieViewModel,
        nearbyDiscovery: NearbyWalkieDiscovery? = nil,
        speakerMemory: SpeakerMemory,
        showPhonetics: Bool,
        hapticsEnabled: Bool = true,
        onBack: @escaping () -> Void
    ) {
        self.walkieVM = walkieVM
        self.nearbyDiscovery = nearbyDiscovery
        self.speakerMemory = speakerMemory
        self.showPhonetics = showPhonetics
        self.hapticsEnabled = hapticsEnabled
        self.onBack = onBack
    }

    private var roomStore: WalkieRoomStore { walkieVM.roomStore }

    private var copy: WalkieCopy {
        WalkieCopy.make(locale: roomStore.myLang)
    }

    public var body: some View {
        VStack(spacing: 0) {
            roomHeader

            if roomStore.connectionState == .reconnecting || roomStore.connectionState == .disconnected {
                KhuuAlertBanner(
                    tone: .warning,
                    icon: "wifi.exclamationmark",
                    message: roomStore.connectionState == .reconnecting ? copy.reconnectingBanner : copy.offlineTitle,
                    actions: [.init(id: "reconnect-walkie", copy.reconnectBtn) { roomStore.reconnectNowIfNeeded() }]
                )
                .padding(.horizontal, 14)
                .padding(.vertical, 6)
            }

            WalkieMessageFeedView(
                walkieVM: walkieVM,
                copy: copy,
                showPhonetics: showPhonetics,
                hapticsEnabled: hapticsEnabled,
                onOpenShare: { activeSheet = .share },
                onEditMessage: { msg in
                    roomStore.dismissError()
                    activeSheet = .edit(msg)
                    editDraft = msg.originalText
                }
            )

            WalkieComposerDockView(
                walkieVM: walkieVM,
                speakerMemory: speakerMemory,
                copy: copy
            )
        }
        .background(KhuuTheme.canvasBackground(colorScheme))
        .accessibilityElement(children: .contain)
        .accessibilityLabel(copy.viewAria)
        .task {
            await refreshNotificationStatus()
        }
        .onChange(of: scenePhase) { _, newPhase in
            if newPhase == .active {
                Task { await refreshNotificationStatus() }
            }
        }
        .sheet(item: $activeSheet) { sheet in
            switch sheet {
            case .share:
                WalkieShareSheet(
                    walkieVM: walkieVM,
                    nearbyDiscovery: nearbyDiscovery,
                    hapticsEnabled: hapticsEnabled
                )
            case .edit(let msg):
                NavigationStack {
                    Form {
                        if let error = roomStore.errorMessage {
                            Section {
                                KhuuAlertBanner(tone: .error, message: error) {
                                    roomStore.dismissError()
                                }
                            }
                            .listRowInsets(EdgeInsets())
                            .listRowBackground(Color.clear)
                        }
                        TextField(copy.fixPlaceholder, text: $editDraft, axis: .vertical)
                            .lineLimit(3...6)
                    }
                    .navigationTitle(copy.fixBtn)
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button(copy.cancelBtn) { activeSheet = nil }
                        }
                        ToolbarItem(placement: .confirmationAction) {
                            Button {
                                guard !isSavingEdit else { return }
                                isSavingEdit = true
                                editSaveTask?.cancel()
                                editSaveTask = Task { @MainActor in
                                    let ok = await roomStore.correctMessage(msg, correctedOriginal: editDraft, speakerMemory: speakerMemory)
                                    guard !Task.isCancelled else { return }
                                    isSavingEdit = false
                                    if ok {
                                        activeSheet = nil
                                    }
                                }
                            } label: {
                                if isSavingEdit {
                                    ProgressView().controlSize(.mini)
                                } else {
                                    Text(copy.saveFixBtn)
                                }
                            }
                            .disabled(
                                isSavingEdit
                                || editDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                                || editDraft.trimmingCharacters(in: .whitespacesAndNewlines) == msg.originalText.trimmingCharacters(in: .whitespacesAndNewlines)
                            )
                        }
                    }
                }
                .presentationDetents([.medium, .large])
                .onDisappear {
                    editSaveTask?.cancel()
                    editSaveTask = nil
                    isSavingEdit = false
                }
            }
        }
    }

    private func refreshNotificationStatus() async {
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        notifStatus = settings.authorizationStatus
    }

    // MARK: - Header

    private var roomHeader: some View {
        ViewThatFits(in: .horizontal) {
            roomHeaderRow(showBackLabel: true, showPresence: true)
            roomHeaderRow(showBackLabel: false, showPresence: true)
            roomHeaderRow(showBackLabel: false, showPresence: false)
        }
        .dynamicTypeSize(...DynamicTypeSize.accessibility2)
        .frame(maxWidth: 720)
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .background(KhuuTheme.surfaceBackground(colorScheme))
        .overlay(alignment: .bottom) {
            Rectangle().fill(KhuuTheme.subtleBorder(colorScheme)).frame(height: 1)
        }
    }

    private func roomHeaderRow(showBackLabel: Bool, showPresence: Bool) -> some View {
        HStack(spacing: 8) {
            Button(action: onBack) {
                HStack(spacing: 4) {
                    Image(systemName: "chevron.left")
                        .font(.caption.weight(.bold))
                    if showBackLabel {
                        Text(copy.backToF2f)
                            .font(.caption.weight(.semibold))
                            .truncatingLabel(minimumScale: 0.85)
                    }
                }
                .foregroundStyle(KhuuTheme.accentText(for: .th, colorScheme))
                .padding(.horizontal, 10)
                .frame(minHeight: 44)
                .background(KhuuTheme.accentFill(for: .th, colorScheme).opacity(0.12), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            }
            .buttonStyle(.plain)
            .accessibilityLabel(copy.backAria)

            Spacer(minLength: 4)

            if showPresence {
                TimelineView(.periodic(from: .now, by: presenceRefreshIntervalSeconds)) { ctx in
                    presenceBadge(at: ctx.date)
                }
                Spacer(minLength: 4)
            }

            HStack(spacing: 6) {
                Menu {
                    Picker(copy.yourLanguageLabel, selection: Binding(
                        get: { roomStore.myLang },
                        set: { roomStore.setMyLang($0) }
                    )) {
                        Text(copy.myLangThai).tag(LanguageCode.th)
                        Text(copy.myLangEnglish).tag(LanguageCode.en)
                        Text(copy.myLangEstonian).tag(LanguageCode.et)
                    }
                } label: {
                    Text(roomStore.myLang.rawValue.uppercased())
                        .font(.caption2.weight(.bold))
                        .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                        .frame(minWidth: 44, minHeight: 44)
                        .background(KhuuTheme.elevatedSurface(colorScheme), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                }
                .accessibilityLabel(copy.yourLanguageLabel)

                Button {
                    switch notifStatus {
                    case .authorized:
                        break
                    case .denied:
                        if let url = URL(string: UIApplication.openSettingsURLString) {
                            UIApplication.shared.open(url)
                        }
                    default:
                        Task {
                            notifStatus = await roomStore.requestNotificationPermission()
                        }
                    }
                } label: {
                    Image(systemName: notifStatus == .authorized ? "bell.badge.fill" : (notifStatus == .denied ? "bell.slash.fill" : "bell.fill"))
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(
                            notifStatus == .authorized
                                ? KhuuTheme.successText(colorScheme)
                                : (notifStatus == .denied ? KhuuTheme.warningText(colorScheme) : KhuuTheme.secondaryText(colorScheme))
                        )
                        .frame(width: 44, height: 44)
                        .background(KhuuTheme.elevatedSurface(colorScheme), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                }
                .buttonStyle(.plain)
                .accessibilityLabel(notifStatus == .authorized ? copy.notifActive : (notifStatus == .denied ? copy.notifBlocked : copy.notifEnable))

                Button {
                    activeSheet = .share
                } label: {
                    Image(systemName: "qrcode")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                        .frame(width: 44, height: 44)
                        .background(KhuuTheme.elevatedSurface(colorScheme), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                }
                .buttonStyle(.plain)
                .accessibilityLabel(copy.roomSettingsTitle)
            }
        }
    }

    private func presenceBadge(at date: Date) -> some View {
        let presence = roomStore.partnerPresence(at: date)
        let partnerNameRaw = roomStore.partnerMember?.displayName.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let partnerName = partnerNameRaw.isEmpty ? copy.partnerFallback : partnerNameRaw

        let dotColor: Color = {
            switch presence {
            case .speaking, .translating: return Tw.rose500
            case .waiting: return Tw.amber500
            case .online: return Tw.emerald500
            case .offline: return Tw.slate400
            }
        }()

        let statusText: String = {
            switch presence {
            case .waiting: return copy.partnerWaiting
            case .speaking: return copy.partnerSpeaking(partnerName)
            case .translating: return copy.partnerTranslating(partnerName)
            case .online: return "\(partnerName) · \(copy.partnerOnline)"
            case .offline: return "\(partnerName) · \(copy.partnerOffline)"
            }
        }()

        let roomName = roomStore.room?.name ?? ""
        return VStack(spacing: 2) {
            Text(roomName.isEmpty ? copy.defaultRoomName : roomName)
                .font(.subheadline.weight(.bold))
                .lineLimit(1)

            HStack(spacing: 5) {
                if presence == .speaking || presence == .translating {
                    PulsingDot(color: dotColor, size: 7)
                } else {
                    Circle().fill(dotColor).frame(width: 7, height: 7)
                }
                Text(statusText)
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                    .lineLimit(1)
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityValue(statusText)
    }
}
