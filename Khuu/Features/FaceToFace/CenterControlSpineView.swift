import KhuuCore
import SwiftUI

/// Center control bar between the two Face-to-Face panes (horizontal across-the-table or vertical 82pt side-by-side).
public struct CenterControlSpineView: View {
    public static let verticalWidth: CGFloat = 82
    private static let compactLayoutMaxHeight: CGFloat = 540
    private static let controlCornerRadius: CGFloat = 12
    private static let controlStrokeWidth: CGFloat = 1

    public static func usesCompactVerticalLayout(forHeight height: CGFloat) -> Bool {
        height < compactLayoutMaxHeight
    }

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.horizontalSizeClass) private var hSizeClass
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    public let mainLang: LanguageCode
    public let partnerLang: PartnerLanguage
    public let tone: ToneRegister
    public let autoPlayAudio: Bool
    public let engineSummary: String
    public let liveState: LiveStreamState
    public let isAutoLiveActive: Bool
    public let isManualBusy: Bool
    public let isMicMuted: Bool
    public let audioLevel: Double
    public let isVoiceDetected: Bool
    public let audioMeterVM: ConversationViewModel?
    public let audioMeter: AudioMeterStore?
    public let sideBySide: Bool
    public let isVertical: Bool
    public let gatheringMode: Bool
    public let walkieRoomPaired: Bool
    public let hasTurns: Bool
    public let hapticsEnabled: Bool
    public let keepScreenAwake: Bool
    public let supportsToneAndMemory: Bool
    private let copy: SpineCopy

    public let onCycleTone: () -> Void
    public let onToggleVoiceOutput: () -> Void
    public let onOpenLiveSettings: () -> Void
    public let onToggleAutoLive: () -> Void
    public let onToggleMute: () -> Void
    public let onSwapSides: () -> Void
    public let onToggleLayout: () -> Void
    public let onToggleGathering: () -> Void
    public let onOpenWalkie: () -> Void
    public let onOpenTranslate: () -> Void
    public let onOpenServerSettings: () -> Void
    public let onClearTurns: () -> Void
    public let onToggleKeepScreenAwake: () -> Void

    public init(
        mainLang: LanguageCode,
        partnerLang: PartnerLanguage,
        tone: ToneRegister,
        autoPlayAudio: Bool,
        engineSummary: String,
        liveState: LiveStreamState,
        isAutoLiveActive: Bool,
        isManualBusy: Bool,
        isMicMuted: Bool,
        audioLevel: Double = 0,
        isVoiceDetected: Bool = false,
        audioMeterVM: ConversationViewModel? = nil,
        audioMeter: AudioMeterStore? = nil,
        sideBySide: Bool,
        isVertical: Bool = false,
        gatheringMode: Bool,
        walkieRoomPaired: Bool,
        hasTurns: Bool,
        hapticsEnabled: Bool = true,
        onCycleTone: @escaping () -> Void,
        onToggleVoiceOutput: @escaping () -> Void,
        onOpenLiveSettings: @escaping () -> Void,
        onToggleAutoLive: @escaping () -> Void,
        onToggleMute: @escaping () -> Void,
        onSwapSides: @escaping () -> Void,
        onToggleLayout: @escaping () -> Void,
        onToggleGathering: @escaping () -> Void,
        onOpenWalkie: @escaping () -> Void,
        onOpenTranslate: @escaping () -> Void = {},
        onOpenServerSettings: @escaping () -> Void,
        onClearTurns: @escaping () -> Void,
        keepScreenAwake: Bool = false,
        onToggleKeepScreenAwake: @escaping () -> Void = {},
        supportsToneAndMemory: Bool = true
    ) {
        self.mainLang = mainLang
        self.partnerLang = partnerLang
        self.tone = tone
        self.autoPlayAudio = autoPlayAudio
        self.engineSummary = engineSummary
        self.liveState = liveState
        self.isAutoLiveActive = isAutoLiveActive
        self.isManualBusy = isManualBusy
        self.isMicMuted = isMicMuted
        self.audioLevel = audioLevel
        self.isVoiceDetected = isVoiceDetected
        self.audioMeterVM = audioMeterVM
        self.audioMeter = audioMeter
        self.sideBySide = sideBySide
        self.isVertical = isVertical
        self.gatheringMode = gatheringMode
        self.walkieRoomPaired = walkieRoomPaired
        self.hasTurns = hasTurns
        self.hapticsEnabled = hapticsEnabled
        self.keepScreenAwake = keepScreenAwake
        self.supportsToneAndMemory = supportsToneAndMemory
        self.copy = SpineCopy.make(
            mainLang: mainLang,
            tone: tone,
            engineSummary: engineSummary,
            isAutoLiveActive: isAutoLiveActive,
            isLiveMuted: isMicMuted,
            voiceEnabled: autoPlayAudio,
            isHorizontalSplit: isVertical
        )
        self.onCycleTone = onCycleTone
        self.onToggleVoiceOutput = onToggleVoiceOutput
        self.onOpenLiveSettings = onOpenLiveSettings
        self.onToggleAutoLive = onToggleAutoLive
        self.onToggleMute = onToggleMute
        self.onSwapSides = onSwapSides
        self.onToggleLayout = onToggleLayout
        self.onToggleGathering = onToggleGathering
        self.onOpenWalkie = onOpenWalkie
        self.onOpenTranslate = onOpenTranslate
        self.onOpenServerSettings = onOpenServerSettings
        self.onClearTurns = onClearTurns
        self.onToggleKeepScreenAwake = onToggleKeepScreenAwake
    }

    private var isConnectionPending: Bool {
        liveState == .connecting || liveState == .reconnecting
    }

    private var showsLiveMuteButton: Bool {
        isAutoLiveActive && !isConnectionPending
    }

    private var isLiveButtonDisabled: Bool {
        isManualBusy && !isAutoLiveActive
    }

    private var autoLiveValue: String {
        if !isAutoLiveActive { return copy.a11yValueInactive }
        if isConnectionPending {
            return copy.autoLiveConnecting
        }
        return copy.a11yValueActive
    }

    private func toggleAutoLiveIfEnabled() {
        guard !(isManualBusy && !isAutoLiveActive) else { return }
        onToggleAutoLive()
    }

    @ViewBuilder
    private func liveMeterBars() -> some View {
        if let meter = audioMeter {
            AudioMeterBarsLeaf(meter: meter, color: .white, active: !isMicMuted, barHeight: 14)
        } else if let vm = audioMeterVM {
            LiveAudioBarsView(vm: vm, color: .white, active: !isMicMuted, barHeight: 14)
        } else {
            AudioBarsView(
                level: audioLevel,
                color: .white,
                active: !isMicMuted,
                voiceDetected: isVoiceDetected,
                barHeight: 14
            )
        }
    }

    public var body: some View {
        Group {
            if isVertical {
                verticalBody
            } else {
                horizontalBody
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(copy.toolbarAria)
        .accessibilityAction(named: Text(copy.autoLiveAria)) { toggleAutoLiveIfEnabled() }
        .accessibilityAction(named: Text(copy.swapSidesAria)) { onSwapSides() }
        .if(isAutoLiveActive) {
            $0.accessibilityAction(named: Text(copy.muteLiveAria)) { onToggleMute() }
        }
        .if(hasTurns && !isAutoLiveActive) {
            $0.accessibilityAction(named: Text(copy.clearAria)) { onClearTurns() }
        }
        .animation(reduceMotion ? nil : .easeInOut(duration: 0.18), value: isAutoLiveActive)
        .dynamicTypeSize(...DynamicTypeSize.accessibility2)
    }

    // MARK: - Horizontal (Across-the-table / Portrait)

    private var horizontalBody: some View {
        HStack(spacing: 6) {
            leftCluster
                .frame(maxWidth: .infinity, alignment: .leading)

            liveHeroGroup
                .fixedSize()

            rightCluster
                .frame(maxWidth: .infinity, alignment: .trailing)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(KhuuTheme.surfaceBackground(colorScheme))
        .overlay(alignment: .top) {
            Rectangle().fill(KhuuTheme.subtleBorder(colorScheme)).frame(height: 1)
        }
        .overlay(alignment: .bottom) {
            Rectangle().fill(KhuuTheme.subtleBorder(colorScheme)).frame(height: 1)
        }
    }

    // MARK: - Vertical (Side-by-Side 82pt Scrollable Spine)

    private var verticalBody: some View {
        GeometryReader { geo in
            ScrollView(.vertical, showsIndicators: false) {
                if Self.usesCompactVerticalLayout(forHeight: geo.size.height) {
                    compactVerticalContent
                } else {
                    fullVerticalContent
                }
            }
            .scrollBounceBehavior(.basedOnSize)
        }
        .frame(width: Self.verticalWidth)
        .frame(maxHeight: .infinity)
        .background(KhuuTheme.surfaceBackground(colorScheme))
        .overlay(alignment: .leading) {
            Rectangle().fill(KhuuTheme.subtleBorder(colorScheme)).frame(width: 1)
        }
        .overlay(alignment: .trailing) {
            Rectangle().fill(KhuuTheme.subtleBorder(colorScheme)).frame(width: 1)
        }
    }

    private var fullVerticalContent: some View {
        VStack(spacing: 8) {
            translateButton(width: 44)
            toneButton(compact: false, vertical: true)
            voiceButton(width: 44)
            liveSettingsButton(width: 44)

            liveHeroGroupVertical
                .padding(.vertical, 6)

            if hasTurns && !isAutoLiveActive {
                clearButton(width: 44)
            }
            swapButton(width: 44)
            walkieButton(showLabel: true, width: 44)
            gatheringButton(showLabel: true, width: 44)
            moreMenuButton(width: 44)
        }
        .padding(.vertical, 12)
        .padding(.horizontal, 6)
        .frame(maxWidth: .infinity)
    }

    /// Two-up rows keep every spine control reachable without scrolling on short landscape phones.
    private var compactVerticalContent: some View {
        let buttonWidth: CGFloat = 36
        return VStack(spacing: 6) {
            toneButton(compact: false, vertical: true)

            HStack(spacing: 4) {
                translateButton(width: buttonWidth)
                voiceButton(width: buttonWidth)
            }
            liveSettingsButton(width: Self.verticalWidth - 6)

            liveHeroGroupVertical
                .padding(.vertical, 2)

            HStack(spacing: 4) {
                swapButton(width: buttonWidth)
                if hasTurns && !isAutoLiveActive {
                    clearButton(width: buttonWidth)
                } else {
                    moreMenuButton(width: buttonWidth)
                }
            }

            HStack(spacing: 4) {
                walkieButton(showLabel: false, width: buttonWidth)
                gatheringButton(showLabel: false, width: buttonWidth)
            }

            if hasTurns && !isAutoLiveActive {
                moreMenuButton(width: Self.verticalWidth - 6)
            }
        }
        .padding(.vertical, 8)
        .padding(.horizontal, 3)
        .frame(maxWidth: .infinity)
    }

    // MARK: - Clusters

    private var leftCluster: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 5) {
                translateButton(width: 44)
                toneButton(compact: hSizeClass != .regular, vertical: false)
                voiceButton(width: 44)
                liveSettingsButton(width: 44)
                if hasTurns && !isAutoLiveActive {
                    clearButton(width: 44)
                }
            }
            HStack(spacing: 3) {
                translateButton(width: 34)
                toneButton(compact: true, vertical: false)
                voiceButton(width: 33)
                liveSettingsButton(width: 33)
                if hasTurns && !isAutoLiveActive {
                    clearButton(width: 32)
                }
            }
            HStack(spacing: 3) {
                translateButton(width: 34)
                toneButton(compact: true, vertical: false)
                voiceButton(width: 32)
                liveSettingsButton(width: 32)
            }
            HStack(spacing: 3) {
                translateButton(width: 34)
                toneButton(compact: true, vertical: false)
                voiceButton(width: 32)
            }
        }
    }

    private var rightCluster: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 6) {
                swapButton(width: 44)
                walkieButton(showLabel: hSizeClass == .regular, width: 44)
                gatheringButton(showLabel: hSizeClass == .regular, width: 44)
                moreMenuButton(width: 44)
            }
            HStack(spacing: 4) {
                swapButton(width: 34)
                walkieButton(showLabel: false, width: 34)
                gatheringButton(showLabel: false, width: 34)
                moreMenuButton(width: 34)
            }
            HStack(spacing: 3) {
                swapButton(width: 32)
                walkieButton(showLabel: false, width: 32)
                gatheringButton(showLabel: false, width: 32)
                moreMenuButton(width: 32)
            }
            HStack(spacing: 4) {
                swapButton(width: 34)
                moreMenuButton(width: 34, includeShortcuts: true)
            }
        }
    }

    // MARK: - Controls

    private func toneButton(compact: Bool, vertical: Bool) -> some View {
        let fg = KhuuTheme.toneText(tone, colorScheme)
        let bg = KhuuTheme.toneFill(tone, colorScheme)
        let border = KhuuTheme.toneBorder(tone, colorScheme)

        return Button(action: onCycleTone) {
            Group {
                if vertical {
                    VStack(spacing: 3) {
                        Image(systemName: KhuuTheme.toneIconName(tone))
                            .font(.caption.weight(.bold))
                        Text(copy.tonePrimary)
                            .font(.caption2.weight(.bold))
                            .lineLimit(1)
                            .minimumScaleFactor(0.75)
                    }
                    .frame(maxWidth: .infinity, minHeight: 44)
                } else {
                    HStack(spacing: 5) {
                        Image(systemName: KhuuTheme.toneIconName(tone))
                            .font(.caption.weight(.bold))
                        if !compact {
                            Text(copy.tonePrimary)
                                .font(.caption.weight(.bold))
                                .lineLimit(1)
                                .minimumScaleFactor(0.75)
                        }
                    }
                    .padding(.horizontal, compact ? 9 : 11)
                    .frame(minWidth: 44, minHeight: 44)
                }
            }
            .foregroundStyle(fg)
            .background(bg, in: RoundedRectangle(cornerRadius: Self.controlCornerRadius, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: Self.controlCornerRadius, style: .continuous)
                    .stroke(border, lineWidth: Self.controlStrokeWidth)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!supportsToneAndMemory)
        .opacity(supportsToneAndMemory ? 1.0 : 0.45)
        .sensoryFeedback(.selection, trigger: tone) { _, _ in hapticsEnabled && supportsToneAndMemory }
        .accessibilityLabel(copy.toneAria)
        .accessibilityValue(
            supportsToneAndMemory
                ? ""
                : PaneCopy.make(pane: mainLang, partner: partnerLang).toneAndMemoryUnsupportedNotice
        )
    }

    private func controlChrome<Content: View>(
        _ content: Content,
        width: CGFloat,
        fill: Color,
        stroke: Color
    ) -> some View {
        content
            .frame(width: width)
            .frame(minHeight: 44)
            .background(fill, in: RoundedRectangle(cornerRadius: Self.controlCornerRadius, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: Self.controlCornerRadius, style: .continuous)
                    .stroke(stroke, lineWidth: Self.controlStrokeWidth)
            )
            .contentShape(Rectangle())
    }

    private func iconLabelControl(
        symbol: String,
        label: String,
        showLabel: Bool,
        width: CGFloat
    ) -> some View {
        Group {
            if isVertical && showLabel {
                VStack(spacing: 3) {
                    Image(systemName: symbol)
                        .font(.caption.weight(.semibold))
                    Text(label)
                        .font(.caption2.weight(.bold))
                        .lineLimit(1)
                        .minimumScaleFactor(0.75)
                }
                .frame(maxWidth: .infinity, minHeight: 44)
            } else if showLabel {
                HStack(spacing: 5) {
                    Image(systemName: symbol)
                        .font(.caption.weight(.semibold))
                    Text(label)
                        .font(.caption.weight(.semibold))
                        .lineLimit(1)
                        .minimumScaleFactor(0.75)
                }
                .padding(.horizontal, 10)
                .frame(minHeight: 44)
            } else {
                Image(systemName: symbol)
                    .font(.caption.weight(.semibold))
                    .frame(width: width).frame(minHeight: 44)
            }
        }
    }

    private func voiceButton(width: CGFloat = 36) -> some View {
        Button(action: onToggleVoiceOutput) {
            controlChrome(
                Image(systemName: autoPlayAudio ? "speaker.wave.2.fill" : "speaker.slash.fill")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(autoPlayAudio ? KhuuTheme.primaryText(colorScheme) : KhuuTheme.secondaryText(colorScheme)),
                width: width,
                fill: autoPlayAudio ? KhuuTheme.elevatedSurface(colorScheme) : KhuuTheme.surfaceBackground(colorScheme),
                stroke: KhuuTheme.subtleBorder(colorScheme)
            )
        }
        .buttonStyle(.plain)
        .sensoryFeedback(.selection, trigger: autoPlayAudio) { _, _ in hapticsEnabled }
        .accessibilityLabel(copy.voiceAria)
        .accessibilityAddTraits(autoPlayAudio ? .isSelected : [])
    }

    private func liveSettingsButton(width: CGFloat = 36) -> some View {
        Button(action: onOpenLiveSettings) {
            controlChrome(
                Image(systemName: "slider.horizontal.3")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(KhuuTheme.primaryText(colorScheme)),
                width: width,
                fill: KhuuTheme.elevatedSurface(colorScheme),
                stroke: KhuuTheme.subtleBorder(colorScheme)
            )
        }
        .buttonStyle(.plain)
        .accessibilityLabel(copy.liveSettingsAria)
    }

    private func clearButton(width: CGFloat = 36) -> some View {
        Button(action: onClearTurns) {
            controlChrome(
                Image(systemName: "arrow.counterclockwise")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(KhuuTheme.secondaryText(colorScheme)),
                width: width,
                fill: KhuuTheme.elevatedSurface(colorScheme),
                stroke: KhuuTheme.subtleBorder(colorScheme)
            )
        }
        .buttonStyle(.plain)
        .accessibilityLabel(copy.clearAria)
    }

    private func swapButton(width: CGFloat = 36) -> some View {
        Button(action: onSwapSides) {
            controlChrome(
                Image(systemName: isVertical ? "arrow.left.arrow.right" : "arrow.up.arrow.down")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(KhuuTheme.primaryText(colorScheme)),
                width: width,
                fill: KhuuTheme.elevatedSurface(colorScheme),
                stroke: KhuuTheme.subtleBorder(colorScheme)
            )
        }
        .buttonStyle(.plain)
        .sensoryFeedback(.impact(weight: .light), trigger: mainLang) { _, _ in hapticsEnabled }
        .accessibilityLabel(copy.swapSidesAria)
    }

    private func walkieButton(showLabel: Bool, width: CGFloat = 36) -> some View {
        Button(action: onOpenWalkie) {
            ZStack(alignment: .topTrailing) {
                iconLabelControl(
                    symbol: "iphone.radiowaves.left.and.right",
                    label: copy.walkieLabel,
                    showLabel: showLabel,
                    width: width
                )
                .foregroundStyle(walkieRoomPaired ? KhuuTheme.accentText(for: .th, colorScheme) : KhuuTheme.primaryText(colorScheme))
                .background(
                    walkieRoomPaired ? Tw.teal600.opacity(0.14) : KhuuTheme.elevatedSurface(colorScheme),
                    in: RoundedRectangle(cornerRadius: Self.controlCornerRadius, style: .continuous)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: Self.controlCornerRadius, style: .continuous)
                        .stroke(walkieRoomPaired ? Tw.teal500.opacity(0.45) : KhuuTheme.subtleBorder(colorScheme), lineWidth: Self.controlStrokeWidth)
                )

                if walkieRoomPaired {
                    Circle()
                        .fill(Tw.emerald500)
                        .frame(width: 7, height: 7)
                        .offset(x: -4, y: 4)
                        .accessibilityHidden(true)
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(copy.walkieAria)
        .accessibilityValue(walkieRoomPaired ? copy.a11yValuePaired : copy.a11yValueUnpaired)
        .accessibilityHint(copy.a11yWalkieHint)
    }

    private func gatheringButton(showLabel: Bool, width: CGFloat = 36) -> some View {
        let fg: Color = gatheringMode ? .white : (colorScheme == .dark ? Tw.violet200 : Tw.violet800)
        return Button(action: onToggleGathering) {
            iconLabelControl(
                symbol: "person.3.fill",
                label: copy.gatheringLabel,
                showLabel: showLabel,
                width: width
            )
            .foregroundStyle(fg)
            .background(
                gatheringMode
                    ? Tw.violet600
                    : (colorScheme == .dark ? Color(hex: 0x2E1065).opacity(0.45) : Tw.violet50),
                in: RoundedRectangle(cornerRadius: Self.controlCornerRadius, style: .continuous)
            )
            .overlay(
                RoundedRectangle(cornerRadius: Self.controlCornerRadius, style: .continuous)
                    .stroke(
                        gatheringMode
                            ? Tw.violet500
                            : (colorScheme == .dark ? Tw.violet800.opacity(0.8) : Tw.violet200),
                        lineWidth: Self.controlStrokeWidth
                    )
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(copy.gatheringAria)
        .accessibilityValue(gatheringMode ? copy.a11yValueActive : copy.a11yValueInactive)
        .accessibilityHint(copy.a11yGatheringHint)
        .accessibilityAddTraits(gatheringMode ? .isSelected : [])
    }

    private func translateButton(width: CGFloat = 36) -> some View {
        Button(action: onOpenTranslate) {
            controlChrome(
                Image(systemName: "character.bubble")
                    .font(.caption.weight(.bold))
                    .foregroundStyle(KhuuTheme.sunsetAccentText(colorScheme)),
                width: width,
                fill: KhuuTheme.sunsetAccentGlow(colorScheme),
                stroke: KhuuTheme.sunsetAccent(colorScheme).opacity(0.38)
            )
        }
        .buttonStyle(.plain)
        .accessibilityLabel(mainLang == .th ? "กลับไปแปลข้อความ" : (mainLang == .et ? "Tekstitõlge" : "Text Translate"))
    }

    private func moreMenuButton(width: CGFloat = 34, includeShortcuts: Bool = false) -> some View {
        Menu {
            Button(action: onOpenTranslate) {
                Label(mainLang == .th ? "แปลข้อความ" : (mainLang == .et ? "Tekstitõlge" : "Text Translate"), systemImage: "character.bubble")
            }
            if includeShortcuts {
                Button(action: onOpenWalkie) {
                    Label(copy.walkieLabel, systemImage: "iphone.radiowaves.left.and.right")
                }
                Button(action: onToggleGathering) {
                    Label(copy.gatheringLabel, systemImage: "person.3.fill")
                }
            }
            Section(engineSummary) {
                Button(action: onOpenLiveSettings) {
                    Label(copy.liveSettingsAria, systemImage: "cpu")
                }
                Button(action: onOpenServerSettings) {
                    Label(copy.serverAudioLabel, systemImage: "server.rack")
                }
            }
            Button(action: onToggleLayout) {
                Label(
                    sideBySide ? copy.layoutAcrossTableLabel : copy.layoutSideBySideLabel,
                    systemImage: sideBySide ? "rectangle.split.1x2" : "rectangle.split.2x1"
                )
            }
            Toggle(isOn: Binding(get: { keepScreenAwake }, set: { _ in onToggleKeepScreenAwake() })) {
                Label(copy.keepScreenAwakeLabel, systemImage: keepScreenAwake ? "sun.max.fill" : "sun.max")
            }
            if hasTurns && !isAutoLiveActive {
                Divider()
                Button(role: .destructive, action: onClearTurns) {
                    Label(copy.clearAria, systemImage: "arrow.counterclockwise")
                }
            }
        } label: {
            controlChrome(
                Image(systemName: "ellipsis")
                    .font(.caption.weight(.bold))
                    .foregroundStyle(KhuuTheme.secondaryText(colorScheme)),
                width: width,
                fill: KhuuTheme.elevatedSurface(colorScheme),
                stroke: KhuuTheme.subtleBorder(colorScheme)
            )
        }
        .accessibilityLabel(copy.moreLabel)
        .accessibilityHint(copy.a11yMoreHint)
    }

    // MARK: - Dead-Center Live Hero

    private var liveHeroGroup: some View {
        HStack(spacing: 6) {
            liveButton(vertical: false)
            if showsLiveMuteButton {
                muteButton()
            }
        }
    }

    private var liveHeroGroupVertical: some View {
        VStack(spacing: 6) {
            liveButton(vertical: true)
            if showsLiveMuteButton {
                muteButton(width: 44)
            }
        }
    }

    @ViewBuilder
    private var verticalLiveButtonContent: some View {
        VStack(spacing: 5) {
            if isAutoLiveActive {
                if isConnectionPending {
                    PulsingDot(color: .white, size: 7)
                    Text(copy.autoLiveConnecting)
                        .font(.caption2.weight(.bold))
                        .minimumScaleFactor(0.75)
                } else {
                    liveMeterBars()
                    Text(copy.autoLiveStop)
                        .font(.caption2.weight(.bold))
                        .minimumScaleFactor(0.75)
                }
            } else {
                Image(systemName: "dot.radiowaves.left.and.right")
                    .font(.subheadline.weight(.bold))
                Text(copy.autoLiveIdle)
                    .font(.caption2.weight(.bold))
                    .minimumScaleFactor(0.75)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 12)
    }

    @ViewBuilder
    private var horizontalLiveButtonContent: some View {
        HStack(spacing: 7) {
            if isAutoLiveActive {
                if isConnectionPending {
                    PulsingDot(color: .white, size: 7)
                    Text(copy.autoLiveConnecting)
                        .font(.subheadline.weight(.bold))
                        .atomicLabel()
                } else {
                    liveMeterBars()
                    Text(copy.autoLiveStop)
                        .font(.subheadline.weight(.bold))
                        .atomicLabel()
                }
            } else {
                Image(systemName: "dot.radiowaves.left.and.right")
                    .font(.subheadline.weight(.bold))
                Text(copy.autoLiveIdle)
                    .font(.subheadline.weight(.bold))
                    .atomicLabel()
            }
        }
        .padding(.horizontal, 14)
        .frame(minHeight: 44)
    }

    private func liveButton(vertical: Bool) -> some View {
        let radius: CGFloat = hSizeClass == .regular ? 16 : 12
        let disabled = isLiveButtonDisabled

        return Button(action: onToggleAutoLive) {
            Group {
                if vertical {
                    verticalLiveButtonContent
                } else {
                    horizontalLiveButtonContent
                }
            }
            .foregroundStyle(isAutoLiveActive ? .white : (colorScheme == .dark ? Tw.slate900 : .white))
            .background(
                isAutoLiveActive ? KhuuTheme.dangerFill(colorScheme) : (colorScheme == .dark ? Color.white : Tw.slate900),
                in: RoundedRectangle(cornerRadius: radius, style: .continuous)
            )
            .overlay(
                RoundedRectangle(cornerRadius: radius + 2, style: .continuous)
                    .stroke(isAutoLiveActive ? Tw.rose500.opacity(0.25) : Color.clear, lineWidth: 4)
                    .padding(-2)
            )
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .opacity(disabled ? 0.45 : 1.0)
        .sensoryFeedback(.impact(weight: .medium), trigger: isAutoLiveActive) { _, _ in hapticsEnabled }
        .accessibilityLabel(copy.autoLiveAria)
        .accessibilityValue(autoLiveValue)
        .accessibilityHint(copy.a11yAutoLiveHint)
        .accessibilityAddTraits(isAutoLiveActive ? .isSelected : [])
    }

    private func muteButton(width: CGFloat = 36) -> some View {
        Button(action: onToggleMute) {
            controlChrome(
                Image(systemName: isMicMuted ? "mic.slash.fill" : "mic.fill")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(isMicMuted ? KhuuTheme.warningText(colorScheme) : KhuuTheme.primaryText(colorScheme)),
                width: width,
                fill: isMicMuted ? Tw.amber500.opacity(0.16) : KhuuTheme.elevatedSurface(colorScheme),
                stroke: isMicMuted ? Tw.amber500.opacity(0.4) : KhuuTheme.subtleBorder(colorScheme)
            )
        }
        .buttonStyle(.plain)
        .sensoryFeedback(.selection, trigger: isMicMuted) { _, _ in hapticsEnabled }
        .accessibilityLabel(copy.muteLiveAria)
        .accessibilityValue(isMicMuted ? copy.a11yValueMuted : copy.a11yValueUnmuted)
        .accessibilityHint(copy.a11yMuteHint)
        .accessibilityAddTraits(isMicMuted ? .isSelected : [])
    }
}
