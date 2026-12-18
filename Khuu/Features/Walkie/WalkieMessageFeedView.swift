import KhuuCore
import SwiftUI

/// Walkie-Talkie message feed with day separators, PWA-styled bubbles, partner speaking pill, and localized empty state.
public struct WalkieMessageFeedView: View {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @Bindable public var walkieVM: WalkieViewModel
    public let copy: WalkieCopy
    public let showPhonetics: Bool
    public let hapticsEnabled: Bool
    public let onOpenShare: () -> Void
    public let onEditMessage: (WalkieMessage) -> Void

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

    private var hasPartner: Bool {
        walkieVM.partnerMember != nil || !(walkieVM.room?.partnerUid.isEmpty ?? true)
    }

    private var lastMyMessageId: String? {
        walkieVM.messages.last(where: { $0.senderSlot == walkieVM.mySlot })?.id
    }

    private var lastPartnerMessageId: String? {
        walkieVM.messages.last(where: { $0.senderSlot != walkieVM.mySlot })?.id
    }

    public var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(spacing: 12) {
                    if walkieVM.messages.isEmpty {
                        emptyStateCard
                    }

                    ForEach(Array(walkieVM.messages.enumerated()), id: \.element.id) { idx, msg in
                        if shouldShowDaySeparator(at: idx) {
                            daySeparator(ms: msg.clientCreatedAtMs)
                        }
                        messageBubble(msg)
                            .id(msg.id)
                            .transition(
                                reduceMotion
                                    ? .opacity
                                    : .asymmetric(
                                        insertion: .move(edge: .bottom).combined(with: .opacity),
                                        removal: .opacity
                                    )
                            )
                    }

                    TimelineView(.periodic(from: .now, by: 5)) { ctx in
                        if let partner = walkieVM.partnerMember,
                           walkieVM.partnerPresence(at: ctx.date) == .speaking ||
                           walkieVM.partnerPresence(at: ctx.date) == .translating {
                            partnerActivityPill(partner)
                                .id("partner-activity")
                        }
                    }
                }
                .frame(maxWidth: 720)
                .frame(maxWidth: .infinity)
                .padding(14)
            }
            .scrollDismissesKeyboard(.interactively)
            .defaultScrollAnchor(.bottom)
            .animation(reduceMotion ? nil : .snappy, value: walkieVM.messages.count)
            .onChange(of: walkieVM.messages.last?.id) { _, last in
                if let last {
                    withAnimation(reduceMotion ? nil : .easeOut(duration: 0.2)) {
                        proxy.scrollTo(last, anchor: .bottom)
                    }
                }
            }
            .onChange(of: walkieVM.partnerMember?.status) { _, status in
                if status == .speaking || status == .translating {
                    withAnimation(reduceMotion ? nil : .easeOut(duration: 0.2)) {
                        proxy.scrollTo("partner-activity", anchor: .bottom)
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .sensoryFeedback(.success, trigger: lastMyMessageId) { _, _ in hapticsEnabled }
        .sensoryFeedback(.impact(weight: .light), trigger: lastPartnerMessageId) { _, _ in hapticsEnabled }
    }

    // MARK: - Empty State

    private var emptyStateCard: some View {
        VStack(spacing: 12) {
            Image(systemName: "iphone.radiowaves.left.and.right")
                .font(.title2.weight(.bold))
                .foregroundStyle(.white)
                .frame(width: 52, height: 52)
                .background(KhuuTheme.accentFill(for: walkieVM.myLang, colorScheme), in: RoundedRectangle(cornerRadius: 15, style: .continuous))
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
                        .background(KhuuTheme.accentFill(for: walkieVM.myLang, colorScheme), in: Capsule())
                }
                .buttonStyle(.plain)
                .padding(.top, 4)
            }
        }
        .padding(.top, 48)
        .padding(.horizontal, 16)
    }

    // MARK: - Day Separator

    private func shouldShowDaySeparator(at index: Int) -> Bool {
        if index == 0 { return true }
        let prev = Date(timeIntervalSince1970: walkieVM.messages[index - 1].clientCreatedAtMs / 1000)
        let curr = Date(timeIntervalSince1970: walkieVM.messages[index].clientCreatedAtMs / 1000)
        return !Calendar.current.isDate(prev, inSameDayAs: curr)
    }

    private func daySeparator(ms: Double) -> some View {
        let date = Date(timeIntervalSince1970: ms / 1000)
        return Text(date, format: .dateTime.month(.abbreviated).day())
            .font(.caption2.weight(.bold))
            .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
            .padding(.horizontal, 10)
            .padding(.vertical, 4)
            .background(KhuuTheme.elevatedSurface(colorScheme), in: Capsule())
    }

    // MARK: - Bubble

    private func messageBubble(_ msg: WalkieMessage) -> some View {
        let isMine = msg.senderSlot == walkieVM.mySlot
        let bubbleFill = isMine
            ? KhuuTheme.accentFill(for: walkieVM.myLang, colorScheme)
            : KhuuTheme.walkieIncomingBubble(colorScheme)
        let primaryColor: Color = isMine ? .white : KhuuTheme.primaryText(colorScheme)
        let secondaryColor: Color = isMine ? .white.opacity(0.82) : KhuuTheme.secondaryText(colorScheme)
        let isPlaying = walkieVM.replayingMessageId == msg.id
        let isSlowPlaying = isPlaying && walkieVM.replayingSlow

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
                    Text(Date(timeIntervalSince1970: msg.clientCreatedAtMs / 1000), format: .dateTime.hour().minute())
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(secondaryColor.opacity(0.85))

                    Spacer()

                    Button {
                        if isPlaying && !isSlowPlaying {
                            walkieVM.stopReplay()
                        } else {
                            Task { await walkieVM.replayMessage(msg, slow: false) }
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
                            walkieVM.stopReplay()
                        } else {
                            Task { await walkieVM.replayMessage(msg, slow: true) }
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

private extension View {
    @ViewBuilder
    func `if`<Content: View>(_ condition: Bool, transform: (Self) -> Content) -> some View {
        if condition {
            transform(self)
        } else {
            self
        }
    }
}
