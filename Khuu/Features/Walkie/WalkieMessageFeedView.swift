import KhuuCore
import SwiftUI

/// Walkie-Talkie message feed with day separators, bubbles, partner speaking pill, and localized empty state.
public struct WalkieMessageFeedView: View {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @Bindable public var walkieVM: WalkieViewModel
    public let copy: WalkieCopy
    public let showPhonetics: Bool
    public let hapticsEnabled: Bool
    public let onOpenShare: () -> Void
    public let onEditMessage: (WalkieMessage) -> Void

    @State private var presenceRefreshToken: Int = 0

    private struct FeedRow: Identifiable {
        let id: String
        let message: WalkieMessage
        let isNewDay: Bool
        let timestamp: Date
    }

    private struct FeedSnapshot {
        let rows: [FeedRow]
        let lastMyMessageId: String?
        let lastPartnerMessageId: String?
    }

    public init(
        walkieVM: WalkieViewModel,
        copy: WalkieCopy,
        showPhonetics: Bool = true,
        hapticsEnabled: Bool = true,
        onOpenShare: @escaping () -> Void,
        onEditMessage: @escaping (WalkieMessage) -> Void
    ) {
        self.walkieVM = walkieVM
        self.copy = copy
        self.showPhonetics = showPhonetics
        self.hapticsEnabled = hapticsEnabled
        self.onOpenShare = onOpenShare
        self.onEditMessage = onEditMessage
    }

    private var roomStore: WalkieRoomStore { walkieVM.roomStore }
    private var voiceStore: WalkieVoiceStore { walkieVM.voiceStore }

    private var hasPartner: Bool {
        roomStore.partnerMember != nil || !(roomStore.room?.partnerUid.isEmpty ?? true)
    }

    private func makeFeedSnapshot() -> FeedSnapshot {
        let messages = roomStore.messages
        let mySlot = roomStore.mySlot
        let calendar = Calendar.current
        var rows: [FeedRow] = []
        rows.reserveCapacity(messages.count)
        var lastMine: String?
        var lastPartner: String?
        var previousTimestamp: Date?
        for message in messages {
            let timestamp = Date(timeIntervalSince1970: message.clientCreatedAtMs / 1000)
            let isNewDay: Bool
            if let previousTimestamp {
                isNewDay = !calendar.isDate(timestamp, inSameDayAs: previousTimestamp)
            } else {
                isNewDay = true
            }
            rows.append(
                FeedRow(
                    id: message.id,
                    message: message,
                    isNewDay: isNewDay,
                    timestamp: timestamp
                )
            )
            previousTimestamp = timestamp
            if message.senderSlot == mySlot {
                lastMine = message.id
            } else {
                lastPartner = message.id
            }
        }
        return FeedSnapshot(
            rows: rows,
            lastMyMessageId: lastMine,
            lastPartnerMessageId: lastPartner
        )
    }

    private func partnerActivityTaskKey(
        partner: WalkieRoomMember?,
        isActive: Bool
    ) -> String {
        guard let partner, isActive else { return "inactive-\(presenceRefreshToken)" }
        let latestMs = max(partner.lastSeenAtMs, partner.updatedAtMs)
        return "\(presenceRefreshToken)|\(partner.uid)|\(partner.status.rawValue)|\(latestMs)"
    }

    public var body: some View {
        let partner = roomStore.partnerMember
        let presence: WalkiePresenceStatus = partner != nil ? roomStore.partnerPresence(at: Date()) : .waiting
        let isPartnerActive = presence == .speaking || presence == .translating
        let feed = makeFeedSnapshot()
        let presenceTaskKey = partnerActivityTaskKey(partner: partner, isActive: isPartnerActive)

        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(spacing: 12) {
                    if feed.rows.isEmpty {
                        emptyStateCard
                    }

                    ForEach(feed.rows) { row in
                        if row.isNewDay {
                            daySeparator(row.timestamp)
                        }
                        messageBubble(row.message, timestamp: row.timestamp)
                            .id(row.id)
                            .transition(
                                reduceMotion
                                    ? .opacity
                                    : .asymmetric(
                                        insertion: .move(edge: .bottom).combined(with: .opacity),
                                        removal: .opacity
                                    )
                            )
                    }

                    if let partner, isPartnerActive {
                        partnerActivityPill(partner)
                            .id("partner-activity")
                    }
                }
                .frame(maxWidth: 720)
                .frame(maxWidth: .infinity)
                .padding(14)
            }
            .scrollDismissesKeyboard(.interactively)
            .defaultScrollAnchor(.bottom)
            .animation(reduceMotion ? nil : .snappy, value: roomStore.messages.count)
            .onChange(of: roomStore.messages.last?.id) { _, last in
                if let last {
                    withAnimation(reduceMotion ? nil : .easeOut(duration: 0.2)) {
                        proxy.scrollTo(last, anchor: .bottom)
                    }
                }
            }
            .onChange(of: roomStore.partnerMember?.status) { _, status in
                if status == .speaking || status == .translating {
                    withAnimation(reduceMotion ? nil : .easeOut(duration: 0.2)) {
                        proxy.scrollTo("partner-activity", anchor: .bottom)
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .task(id: presenceTaskKey) {
            guard let partner, isPartnerActive else { return }
            let latestMs = max(partner.lastSeenAtMs, partner.updatedAtMs)
            // Presence staleness window is 150 s; wake just after it expires instead of
            // polling every 5 s for the lifetime of the feed.
            let expiry = Date(timeIntervalSince1970: latestMs / 1000.0 + 151.0)
            let remaining = expiry.timeIntervalSinceNow
            guard remaining > 0 else { return }
            do {
                try await Task.sleep(for: .seconds(remaining))
            } catch {
                return
            }
            presenceRefreshToken &+= 1
        }
        .sensoryFeedback(.success, trigger: feed.lastMyMessageId) { _, _ in hapticsEnabled }
        .sensoryFeedback(.impact(weight: .light), trigger: feed.lastPartnerMessageId) { _, _ in hapticsEnabled }
    }

    // MARK: - Empty State

    private var emptyStateCard: some View {
        VStack(spacing: 12) {
            Image(systemName: "iphone.radiowaves.left.and.right")
                .font(.title2.weight(.bold))
                .foregroundStyle(.white)
                .frame(width: 52, height: 52)
                .background(KhuuTheme.accentFill(for: roomStore.myLang, colorScheme), in: RoundedRectangle(cornerRadius: 15, style: .continuous))
                .accessibilityHidden(true)

            Text(copy.emptyRoomTitle)
                .font(.headline.weight(.bold))
                .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                .thaiText(lineSpacing: 3)

            Text(hasPartner ? copy.emptyRoomReadySub : copy.emptyRoomWaitingSub)
                .font(.caption)
                .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                .multilineTextAlignment(.center)
                .padding(.horizontal, 20)
                .thaiText(lineSpacing: 3)

            if !hasPartner {
                Button(action: onOpenShare) {
                    Label(copy.invitePartnerBtn, systemImage: "qrcode")
                        .font(.subheadline.weight(.bold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 16)
                        .padding(.vertical, 10)
                        .background(KhuuTheme.accentFill(for: roomStore.myLang, colorScheme), in: Capsule())
                }
                .buttonStyle(.plain)
                .padding(.top, 4)
            }
        }
        .padding(.top, 48)
        .padding(.horizontal, 16)
    }

    // MARK: - Day Separator

    private func daySeparator(_ date: Date) -> some View {
        Text(date, format: .dateTime.month(.abbreviated).day())
            .font(.caption2.weight(.bold))
            .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
            .padding(.horizontal, 10)
            .padding(.vertical, 4)
            .background(KhuuTheme.elevatedSurface(colorScheme), in: Capsule())
    }

    // MARK: - Bubble

    private func messageBubble(_ msg: WalkieMessage, timestamp: Date) -> some View {
        let isMine = msg.senderSlot == roomStore.mySlot
        let bubbleFill = isMine
            ? KhuuTheme.accentFill(for: roomStore.myLang, colorScheme)
            : KhuuTheme.walkieIncomingBubble(colorScheme)
        let primaryColor: Color = isMine ? .white : KhuuTheme.primaryText(colorScheme)
        let secondaryColor: Color = isMine ? .white.opacity(0.82) : KhuuTheme.secondaryText(colorScheme)
        let isPlaying = voiceStore.replayingMessageId == msg.id
        let isSlowPlaying = isPlaying && voiceStore.replayingSlow

        let shape = UnevenRoundedRectangle(
            topLeadingRadius: 22,
            bottomLeadingRadius: isMine ? 22 : 8,
            bottomTrailingRadius: isMine ? 8 : 22,
            topTrailingRadius: 22,
            style: .continuous
        )

        return HStack {
            if isMine { Spacer(minLength: 36) }

            VStack(alignment: .leading, spacing: 8) {
                // Primary: Translated Text
                Text(msg.translatedText)
                    .font(msg.targetLang == .th ? KhuuFont.body(.th, size: 19, weight: .semibold) : .title3.weight(.semibold))
                    .foregroundStyle(primaryColor)
                    .if(msg.targetLang == .th) { $0.thaiText(lineSpacing: 6) }
                    .textSelection(.enabled)

                if showPhonetics, msg.targetLang == .th, !msg.phonetic.isEmpty {
                    Text(msg.phonetic)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(isMine ? .white.opacity(0.85) : KhuuTheme.phoneticText(colorScheme))
                        .textSelection(.enabled)
                }

                Rectangle()
                    .fill(isMine ? Color.white.opacity(0.22) : KhuuTheme.subtleBorder(colorScheme))
                    .frame(height: 1)

                // Original Text
                Text(msg.originalText)
                    .font(.subheadline)
                    .foregroundStyle(secondaryColor)
                    .if(msg.sourceLang == .th) { $0.thaiText(lineSpacing: 4) }
                    .textSelection(.enabled)

                // Footer: timestamp + replay/slow/fix (individually focusable for VoiceOver via .contain)
                HStack(spacing: 8) {
                    Text(timestamp, format: .dateTime.hour().minute())
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(secondaryColor.opacity(0.85))

                    Spacer()

                    Button {
                        if isPlaying && !isSlowPlaying {
                            voiceStore.stopReplay()
                        } else {
                            Task { await voiceStore.replayMessage(msg, slow: false) }
                        }
                    } label: {
                        Label(
                            copy.listenBtn,
                            systemImage: isPlaying && !isSlowPlaying ? "stop.fill" : "speaker.wave.2.fill"
                        )
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(isMine ? .white : KhuuTheme.primaryText(colorScheme))
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(
                                isMine ? Color.white.opacity(0.18) : KhuuTheme.elevatedSurface(colorScheme),
                                in: Capsule()
                            )
                            .frame(minHeight: 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(copy.listenBtn)

                    Button {
                        if isSlowPlaying {
                            voiceStore.stopReplay()
                        } else {
                            Task { await voiceStore.replayMessage(msg, slow: true) }
                        }
                    } label: {
                        Image(systemName: isSlowPlaying ? "stop.fill" : "tortoise.fill")
                            .font(.caption2)
                            .foregroundStyle(isSlowPlaying ? Tw.violet500 : (isMine ? .white.opacity(0.9) : KhuuTheme.secondaryText(colorScheme)))
                            .padding(.horizontal, 9)
                            .padding(.vertical, 6)
                            .background(
                                (isSlowPlaying ? Tw.violet500.opacity(0.18) : (isMine ? Color.white.opacity(0.18) : KhuuTheme.elevatedSurface(colorScheme))),
                                in: Capsule()
                            )
                            .frame(minHeight: 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("\(copy.listenBtn) (Slow)")

                    if isMine {
                        Button {
                            onEditMessage(msg)
                        } label: {
                            Image(systemName: "pencil")
                                .font(.caption2.weight(.bold))
                                .foregroundStyle(.white.opacity(0.9))
                                .padding(.horizontal, 9)
                                .padding(.vertical, 6)
                                .background(Color.white.opacity(0.18), in: Capsule())
                                .frame(minHeight: 44)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(copy.fixBtn)
                    }
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 12)
            .background(bubbleFill, in: shape)
            .overlay {
                if !isMine {
                    shape.stroke(KhuuTheme.subtleBorder(colorScheme), lineWidth: 1)
                }
            }
            .containerRelativeFrame(.horizontal) { w, _ in min(w * 0.88, 560) }

            if !isMine { Spacer(minLength: 36) }
        }
        .accessibilityElement(children: .contain)
    }

    private func partnerActivityPill(_ partner: WalkieRoomMember) -> some View {
        let name = partner.displayName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? copy.partnerFallback
            : partner.displayName
        let text = partner.status == .translating
            ? copy.partnerTranslating(name)
            : copy.partnerSpeaking(name)

        return HStack {
            HStack(spacing: 6) {
                PulsingDot(color: Tw.rose500, size: 7)
                Text(text)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(colorScheme == .dark ? Tw.rose200 : Tw.rose800)
                    .thaiText(lineSpacing: 2)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .background(colorScheme == .dark ? Tw.rose950.opacity(0.6) : Tw.rose50, in: Capsule())
            .overlay(Capsule().stroke(colorScheme == .dark ? Tw.rose800 : Tw.rose200, lineWidth: 1))
            Spacer()
        }
    }
}
