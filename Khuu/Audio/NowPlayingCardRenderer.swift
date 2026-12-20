import KhuuCore
import Foundation
import UIKit

/// Single immutable snapshot driving CarPlay Now Playing metadata, rendered artwork cards,
/// and iOS 26 CarPlay / Lock Screen Live Activities.
public struct CarPlaySurfaceSnapshot: Sendable, Equatable, Hashable {
    public let status: LiveStreamState
    public let isMuted: Bool
    public let isPlayingAudio: Bool
    public let sourceLang: LanguageCode
    public let targetLang: LanguageCode
    public let partnerLang: PartnerLanguage
    public let speakerName: String
    public let originalText: String
    public let translatedText: String
    public let phoneticText: String
    public let tone: ToneRegister
    public let isGathering: Bool
    public let isCarAudio: Bool
    public let carPortName: String?
    public let isVoiceOutputEnabled: Bool
    public let isStreamingPartial: Bool
    public let turnSequence: Int

    public init(
        status: LiveStreamState,
        isMuted: Bool,
        isPlayingAudio: Bool,
        sourceLang: LanguageCode,
        targetLang: LanguageCode,
        partnerLang: PartnerLanguage,
        speakerName: String,
        originalText: String,
        translatedText: String,
        phoneticText: String,
        tone: ToneRegister,
        isGathering: Bool,
        isCarAudio: Bool,
        carPortName: String?,
        isVoiceOutputEnabled: Bool,
        isStreamingPartial: Bool,
        turnSequence: Int
    ) {
        self.status = status
        self.isMuted = isMuted
        self.isPlayingAudio = isPlayingAudio
        self.sourceLang = sourceLang
        self.targetLang = targetLang
        self.partnerLang = partnerLang
        self.speakerName = speakerName
        self.originalText = originalText
        self.translatedText = translatedText
        self.phoneticText = phoneticText
        self.tone = tone
        self.isGathering = isGathering
        self.isCarAudio = isCarAudio
        self.carPortName = carPortName
        self.isVoiceOutputEnabled = isVoiceOutputEnabled
        self.isStreamingPartial = isStreamingPartial
        self.turnSequence = turnSequence
    }

    public var hasTranslationContent: Bool {
        !translatedText.isEmpty || !originalText.isEmpty
    }

    public var directionBadge: String {
        if hasTranslationContent {
            return "\(sourceLang.shortLabel) → \(targetLang.shortLabel)"
        }
        return "\(partnerLang.shortLabel) ↔ ไทย"
    }

    public var statusBadge: String {
        if isMuted || status == .muted {
            return "MUTED"
        }
        switch status {
        case .connecting:
            return "CONNECTING"
        case .reconnecting:
            return "RECONNECTING"
        case .speaking:
            return "HEARING"
        case .translating:
            return isPlayingAudio ? "SPEAKING" : "TRANSLATING"
        case .listening:
            return isPlayingAudio ? "SPEAKING" : "LISTENING"
        case .muted:
            return "MUTED"
        case .idle:
            return "READY"
        }
    }

    public var toneDisplayLabel: String {
        tone.label(for: partnerLang == .et ? .et : .en)
    }

    public var nowPlayingTitle: String {
        if isMuted || status == .muted {
            return "Khuu Muted — Tap Play to Listen"
        }
        if status == .reconnecting {
            return "Reconnecting Khuu Live…"
        }
        if status == .connecting {
            return "Connecting Khuu Live…"
        }
        if !translatedText.isEmpty {
            return translatedText
        }
        if !originalText.isEmpty {
            return originalText
        }
        return "Listening · \(partnerLang.shortLabel) ↔ ไทย"
    }

    public var nowPlayingArtist: String {
        if isMuted || status == .muted {
            if !translatedText.isEmpty {
                return translatedText
            }
            return "Microphone paused · \(directionBadge)"
        }
        var parts: [String] = []
        if !phoneticText.isEmpty {
            parts.append(phoneticText)
        }
        if !originalText.isEmpty && originalText != nowPlayingTitle {
            parts.append(originalText)
        }
        if !parts.isEmpty {
            return parts.joined(separator: " · ")
        }
        if isCarAudio {
            return "Just speak — CarPlay cabin interpreter ready"
        }
        return "Just speak — hands-free live interpreter"
    }

    public var nowPlayingAlbum: String {
        let mode = isGathering ? "Gathering" : "Live"
        let routeSuffix: String
        if isCarAudio {
            if let port = carPortName?.trimmingCharacters(in: .whitespacesAndNewlines), !port.isEmpty {
                routeSuffix = " · \(port)"
            } else {
                routeSuffix = " · CarPlay"
            }
        } else {
            routeSuffix = ""
        }
        return "Khuu · \(mode) · \(toneDisplayLabel)\(routeSuffix)"
    }

    /// Builds a sanitized, UTF-8 byte-bounded snapshot from current ConversationViewModel state
    /// so encoded ActivityKit payloads always remain safely under Apple's 4,096-byte limit.
    public static func build(
        liveState: LiveStreamState,
        isMicMuted: Bool,
        isPlayingLiveAudio: Bool,
        settings: UserSettings,
        activeTurns: [LiveTurnSnapshot],
        turns: [ConversationTurn],
        committedTurnCount: Int? = nil,
        isCarAudio: Bool,
        carPortName: String?
    ) -> CarPlaySurfaceSnapshot {
        let partnerCode: LanguageCode = settings.partnerLanguage == .et ? .et : .en
        let baseTurnCount = max(turns.count, committedTurnCount ?? turns.count)

        // Prefer active streaming turn when it already carries recognized or translated text.
        let resolvedActive = activeTurns
            .map { LiveTurnLanguageResolver.resolve($0, partnerLang: partnerCode, activeManualSpeaker: nil) }
            .last {
                let combinedInput = ($0.input + ($0.provisionalInput ?? "")).trimmingCharacters(in: .whitespacesAndNewlines)
                return !$0.output.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !combinedInput.isEmpty
            }

        let effectiveStatus: LiveStreamState = isMicMuted ? .muted : liveState

        if let active = resolvedActive {
            let cleanIn = sanitize(active.input + (active.provisionalInput ?? ""), maxLength: 140, maxUTF8Bytes: 600)
            let cleanOut = sanitize(active.output, maxLength: 180, maxUTF8Bytes: 900)
            let src = active.sourceLang ?? partnerCode
            let tgt = active.targetLang ?? (src == .th ? partnerCode : .th)
            let speaker = resolveSpeakerName(
                sourceLang: src,
                speakerLabel: active.speakerLabel,
                settings: settings
            )
            return CarPlaySurfaceSnapshot(
                status: effectiveStatus,
                isMuted: isMicMuted,
                isPlayingAudio: isPlayingLiveAudio,
                sourceLang: src,
                targetLang: tgt,
                partnerLang: settings.partnerLanguage,
                speakerName: speaker,
                originalText: cleanIn,
                translatedText: cleanOut,
                phoneticText: "",
                tone: settings.defaultTone,
                isGathering: settings.gatheringMode,
                isCarAudio: isCarAudio,
                carPortName: carPortName,
                isVoiceOutputEnabled: settings.autoPlayAudio,
                isStreamingPartial: true,
                turnSequence: baseTurnCount + 1
            )
        }

        if let latest = turns.last {
            let speaker = resolveSpeakerName(
                sourceLang: latest.sourceLang,
                speakerLabel: latest.speakerLabel,
                settings: settings
            )
            return CarPlaySurfaceSnapshot(
                status: effectiveStatus,
                isMuted: isMicMuted,
                isPlayingAudio: isPlayingLiveAudio,
                sourceLang: latest.sourceLang,
                targetLang: latest.targetLang,
                partnerLang: settings.partnerLanguage,
                speakerName: speaker,
                originalText: sanitize(latest.originalText, maxLength: 140, maxUTF8Bytes: 600),
                translatedText: sanitize(latest.translatedText, maxLength: 180, maxUTF8Bytes: 900),
                phoneticText: settings.showPhonetics ? sanitize(latest.phonetic, maxLength: 140, maxUTF8Bytes: 420) : "",
                tone: settings.defaultTone,
                isGathering: settings.gatheringMode,
                isCarAudio: isCarAudio,
                carPortName: carPortName,
                isVoiceOutputEnabled: settings.autoPlayAudio,
                isStreamingPartial: false,
                turnSequence: baseTurnCount
            )
        }

        return CarPlaySurfaceSnapshot(
            status: effectiveStatus,
            isMuted: isMicMuted,
            isPlayingAudio: isPlayingLiveAudio,
            sourceLang: partnerCode,
            targetLang: .th,
            partnerLang: settings.partnerLanguage,
            speakerName: sanitize(settings.enSpeakerName, maxLength: 32, maxUTF8Bytes: 96),
            originalText: "",
            translatedText: "",
            phoneticText: "",
            tone: settings.defaultTone,
            isGathering: settings.gatheringMode,
            isCarAudio: isCarAudio,
            carPortName: carPortName,
            isVoiceOutputEnabled: settings.autoPlayAudio,
            isStreamingPartial: false,
            turnSequence: 0
        )
    }

    /// Collapses whitespace and truncates cleanly on grapheme boundaries respecting both character count
    /// and an optional UTF-8 byte budget (important for multi-byte stacked Thai combining marks).
    public static func sanitize(_ text: String, maxLength: Int, maxUTF8Bytes: Int? = nil) -> String {
        let collapsed = text
            .replacingOccurrences(of: "\n", with: " ")
            .replacingOccurrences(of: "\r", with: " ")
            .split(whereSeparator: { $0.isWhitespace })
            .joined(separator: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)

        let byteBudget = maxUTF8Bytes ?? Int.max
        let needsTruncation = (maxLength > 1 && collapsed.count > maxLength) || collapsed.utf8.count > byteBudget
        guard needsTruncation else {
            return collapsed
        }

        let ellipsis = "…"
        let ellipsisBytes = ellipsis.utf8.count // 3 bytes
        let maxCharsBeforeEllipsis = max(0, maxLength - 1)
        let maxBytesBeforeEllipsis = max(0, byteBudget - ellipsisBytes)

        var result = ""
        result.reserveCapacity(min(collapsed.utf8.count, byteBudget))
        var charCount = 0
        var byteCount = 0

        for ch in collapsed {
            let chBytes = ch.utf8.count
            if charCount + 1 > maxCharsBeforeEllipsis || byteCount + chBytes > maxBytesBeforeEllipsis {
                break
            }
            result.append(ch)
            charCount += 1
            byteCount += chBytes
        }

        if byteBudget >= ellipsisBytes {
            return result + ellipsis
        }
        return result
    }

    private static func resolveSpeakerName(
        sourceLang: LanguageCode,
        speakerLabel: String?,
        settings: UserSettings
    ) -> String {
        if let label = speakerLabel?.trimmingCharacters(in: .whitespacesAndNewlines), !label.isEmpty {
            return sanitize(label, maxLength: 32, maxUTF8Bytes: 96)
        }
        let fallback = sourceLang == .th ? settings.thSpeakerName : settings.enSpeakerName
        return sanitize(fallback, maxLength: 32, maxUTF8Bytes: 96)
    }
}

/// Renders a high-contrast, glanceable carified Khuu UI card as a square `UIImage` for
/// CarPlay Now Playing artwork (works on all CarPlay head units with zero restricted entitlements).
/// Thread-safe (`nonisolated`) so artwork rendering can run off the MainActor.
public enum NowPlayingCardRenderer {
    public static let defaultSize = CGSize(width: 600, height: 600)
    nonisolated(unsafe) private static let rgbColorSpace = CGColorSpaceCreateDeviceRGB()
    nonisolated(unsafe) private static let backgroundGradient: CGGradient? = {
        let colors = [
            UIColor(red: 0.043, green: 0.067, blue: 0.090, alpha: 1.0).cgColor, // #0B1117
            UIColor(red: 0.075, green: 0.114, blue: 0.161, alpha: 1.0).cgColor, // #131D29
        ] as CFArray
        return CGGradient(
            colorsSpace: rgbColorSpace,
            colors: colors,
            locations: [0.0, 1.0]
        )
    }()
    nonisolated(unsafe) private static let fontCache: NSCache<NSString, UIFont> = {
        let cache = NSCache<NSString, UIFont>()
        cache.countLimit = 64
        return cache
    }()
    nonisolated(unsafe) private static let legendCache: NSCache<NSNumber, NSAttributedString> = {
        let cache = NSCache<NSNumber, NSAttributedString>()
        cache.countLimit = 24
        return cache
    }()

    public static func renderCardImage(
        for snapshot: CarPlaySurfaceSnapshot,
        size: CGSize = defaultSize
    ) -> UIImage {
        let safeW = max(120, size.width)
        let safeH = max(120, size.height)
        let safeSize = CGSize(width: safeW, height: safeH)
        let s = min(safeW, safeH) / 600.0

        let format = UIGraphicsImageRendererFormat()
        format.scale = 1.0
        format.opaque = true

        let renderer = UIGraphicsImageRenderer(size: safeSize, format: format)
        return renderer.image { ctx in
            let cg = ctx.cgContext
            let bounds = CGRect(origin: .zero, size: safeSize)
            let accent = accentUIColor(for: snapshot)

            // 1. Deep automotive slate vertical gradient background
            if let gradient = backgroundGradient {
                cg.drawLinearGradient(
                    gradient,
                    start: CGPoint(x: 0, y: 0),
                    end: CGPoint(x: 0, y: safeSize.height),
                    options: []
                )
            } else {
                UIColor(red: 0.043, green: 0.067, blue: 0.090, alpha: 1.0).setFill()
                cg.fill(bounds)
            }

            // Subtle ambient top-left glow matching active Khuu language/status accent
            cg.saveGState()
            let glowColors = [
                accent.withAlphaComponent(0.24).cgColor,
                accent.withAlphaComponent(0.0).cgColor,
            ] as CFArray
            if let glow = CGGradient(
                colorsSpace: rgbColorSpace,
                colors: glowColors,
                locations: [0.0, 1.0]
            ) {
                cg.drawRadialGradient(
                    glow,
                    startCenter: CGPoint(x: safeSize.width * 0.22, y: safeSize.height * 0.14),
                    startRadius: 10 * s,
                    endCenter: CGPoint(x: safeSize.width * 0.22, y: safeSize.height * 0.14),
                    endRadius: safeSize.width * 0.65,
                    options: []
                )
            }
            cg.restoreGState()

            // Crisp outer border reflecting Khuu pane state
            let borderInset: CGFloat = 12 * s
            let borderPath = UIBezierPath(
                roundedRect: bounds.insetBy(dx: borderInset, dy: borderInset),
                cornerRadius: 36 * s
            )
            accent.withAlphaComponent(0.65).setStroke()
            borderPath.lineWidth = max(1.5, 4 * s)
            borderPath.stroke()

            let padX: CGFloat = 40 * s
            let contentWidth = safeSize.width - (padX * 2)

            // 2. Top status + direction/tone header bar
            let headerY: CGFloat = 40 * s
            let pillHeight: CGFloat = 44 * s

            // Status pill (left)
            let statusText = snapshot.statusBadge
            let statusFont = UIFont.systemFont(ofSize: 20 * s, weight: .heavy)
            let statusSize = (statusText as NSString).size(withAttributes: [.font: statusFont])
            let statusPillWidth = min(contentWidth * 0.55, statusSize.width + 52 * s)
            let statusRect = CGRect(x: padX, y: headerY, width: statusPillWidth, height: pillHeight)
            let statusBg = UIBezierPath(roundedRect: statusRect, cornerRadius: pillHeight / 2)
            accent.withAlphaComponent(0.22).setFill()
            statusBg.fill()
            accent.withAlphaComponent(0.55).setStroke()
            statusBg.lineWidth = max(1, 2 * s)
            statusBg.stroke()

            let dotSize: CGFloat = 12 * s
            let dotRect = CGRect(
                x: statusRect.minX + 16 * s,
                y: statusRect.midY - dotSize / 2,
                width: dotSize,
                height: dotSize
            )
            accent.setFill()
            UIBezierPath(ovalIn: dotRect).fill()

            (statusText as NSString).draw(
                at: CGPoint(x: statusRect.minX + 36 * s, y: statusRect.midY - statusSize.height / 2),
                withAttributes: [
                    .font: statusFont,
                    .foregroundColor: UIColor(red: 0.96, green: 0.98, blue: 1.0, alpha: 1.0),
                ]
            )

            // Direction + Tone pill (right)
            let dirText = "\(snapshot.directionBadge) · \(snapshot.toneDisplayLabel)"
            let dirFont = cardFont(size: 20 * s, weight: .bold, containsThai: containsThai(dirText))
            let dirSize = (dirText as NSString).size(withAttributes: [.font: dirFont])
            let dirPillWidth = max(44 * s, min(contentWidth - statusPillWidth - 14 * s, dirSize.width + 28 * s))
            let dirRect = CGRect(
                x: safeSize.width - padX - dirPillWidth,
                y: headerY,
                width: dirPillWidth,
                height: pillHeight
            )
            let dirBg = UIBezierPath(roundedRect: dirRect, cornerRadius: pillHeight / 2)
            UIColor.white.withAlphaComponent(0.09).setFill()
            dirBg.fill()

            let dirParagraph = NSMutableParagraphStyle()
            dirParagraph.alignment = .center
            dirParagraph.lineBreakMode = .byTruncatingTail
            (dirText as NSString).draw(
                in: CGRect(
                    x: dirRect.minX + 10 * s,
                    y: dirRect.midY - dirSize.height / 2,
                    width: max(8, dirRect.width - 20 * s),
                    height: dirSize.height + 4 * s
                ),
                withAttributes: [
                    .font: dirFont,
                    .foregroundColor: UIColor(red: 0.85, green: 0.91, blue: 0.97, alpha: 1.0),
                    .paragraphStyle: dirParagraph,
                ]
            )

            // 3. Center stage: Hero translated text + phonetics
            let stageTop: CGFloat = 112 * s
            let footerHeight: CGFloat = 78 * s
            let hintStripHeight: CGFloat = 34 * s
            let footerTop: CGFloat = safeSize.height - (26 * s) - hintStripHeight - (10 * s) - footerHeight - (14 * s)
            let stageHeight = max(60 * s, footerTop - stageTop - 16 * s)

            // Left accent stripe beside the hero translation
            let stripeRect = CGRect(x: padX, y: stageTop + 6 * s, width: max(3, 8 * s), height: max(20 * s, stageHeight - 12 * s))
            accent.setFill()
            UIBezierPath(roundedRect: stripeRect, cornerRadius: 4 * s).fill()

            let textX = padX + 24 * s
            let textWidth = max(40 * s, contentWidth - 24 * s)

            let primaryText: String
            let primaryColor: UIColor
            if snapshot.isMuted {
                primaryText = snapshot.translatedText.isEmpty ? "Microphone Paused" : snapshot.translatedText
                primaryColor = UIColor(red: 0.99, green: 0.88, blue: 0.65, alpha: 1.0)
            } else if !snapshot.translatedText.isEmpty {
                primaryText = snapshot.translatedText
                primaryColor = UIColor(red: 0.97, green: 0.98, blue: 1.0, alpha: 1.0)
            } else if !snapshot.originalText.isEmpty {
                primaryText = snapshot.originalText
                primaryColor = UIColor(red: 0.85, green: 0.93, blue: 1.0, alpha: 1.0)
            } else {
                primaryText = "Just Speak"
                primaryColor = UIColor(red: 0.97, green: 0.98, blue: 1.0, alpha: 1.0)
            }

            let hasThaiPrimary = containsThai(primaryText)
            let primaryFontSize = heroFontSize(for: primaryText) * s
            let primaryFont = cardFont(size: primaryFontSize, weight: .bold, containsThai: hasThaiPrimary)
            let primaryStyle = NSMutableParagraphStyle()
            primaryStyle.lineSpacing = (hasThaiPrimary ? 8 : 4) * s
            primaryStyle.lineBreakMode = .byTruncatingTail

            let primaryAttrs: [NSAttributedString.Key: Any] = [
                .font: primaryFont,
                .foregroundColor: primaryColor,
                .paragraphStyle: primaryStyle,
            ]

            let phoneticSpace: CGFloat = snapshot.phoneticText.isEmpty ? 0 : 72 * s
            let maxPrimaryHeight = max(36 * s, stageHeight - phoneticSpace)
            let primaryBounds = (primaryText as NSString).boundingRect(
                with: CGSize(width: textWidth, height: maxPrimaryHeight),
                options: [.usesLineFragmentOrigin, .usesFontLeading],
                attributes: primaryAttrs,
                context: nil
            )
            let drawnPrimaryHeight = min(ceil(primaryBounds.height), maxPrimaryHeight)
            let primaryDrawRect = CGRect(
                x: textX,
                y: stageTop + 4 * s,
                width: textWidth,
                height: drawnPrimaryHeight
            )
            (primaryText as NSString).draw(
                with: primaryDrawRect,
                options: [.usesLineFragmentOrigin, .usesFontLeading, .truncatesLastVisibleLine],
                attributes: primaryAttrs,
                context: nil
            )

            // Phonetics or idle subtitle right underneath the hero line
            if !snapshot.phoneticText.isEmpty {
                let phonFont = UIFont.systemFont(ofSize: 24 * s, weight: .semibold)
                let phonStyle = NSMutableParagraphStyle()
                phonStyle.lineSpacing = 3 * s
                phonStyle.lineBreakMode = .byTruncatingTail
                let phonRect = CGRect(
                    x: textX,
                    y: primaryDrawRect.maxY + 12 * s,
                    width: textWidth,
                    height: max(24 * s, footerTop - primaryDrawRect.maxY - 20 * s)
                )
                (snapshot.phoneticText as NSString).draw(
                    with: phonRect,
                    options: [.usesLineFragmentOrigin, .usesFontLeading, .truncatesLastVisibleLine],
                    attributes: [
                        .font: phonFont,
                        .foregroundColor: UIColor(red: 0.369, green: 0.918, blue: 0.831, alpha: 1.0), // Tw.teal300
                        .paragraphStyle: phonStyle,
                    ],
                    context: nil
                )
            } else if !snapshot.hasTranslationContent {
                let sub = snapshot.isMuted
                    ? "Press Play on steering wheel or CarPlay to resume"
                    : "Translating \(snapshot.partnerLang.fullLabel) ↔ Thai hands-free"
                let subFont = UIFont.systemFont(ofSize: 24 * s, weight: .medium)
                let subStyle = NSMutableParagraphStyle()
                subStyle.lineSpacing = 4 * s
                let subRect = CGRect(
                    x: textX,
                    y: primaryDrawRect.maxY + 14 * s,
                    width: textWidth,
                    height: max(36 * s, footerTop - primaryDrawRect.maxY - 22 * s)
                )
                (sub as NSString).draw(
                    with: subRect,
                    options: [.usesLineFragmentOrigin, .usesFontLeading, .truncatesLastVisibleLine],
                    attributes: [
                        .font: subFont,
                        .foregroundColor: UIColor(red: 0.580, green: 0.639, blue: 0.722, alpha: 1.0), // Tw.slate400
                        .paragraphStyle: subStyle,
                    ],
                    context: nil
                )
            }

            // 4. Divider + Original text (78pt scaled Thai-safe footer) + monochrome SF Symbol legend
            let dividerRect = CGRect(x: padX, y: footerTop, width: contentWidth, height: max(1, 2 * s))
            UIColor.white.withAlphaComponent(0.12).setFill()
            cg.fill(dividerRect)

            let footerText: String
            if !snapshot.originalText.isEmpty && !snapshot.translatedText.isEmpty {
                footerText = "\(snapshot.speakerName): \(snapshot.originalText)"
            } else if snapshot.isCarAudio {
                let port = snapshot.carPortName ?? "CarPlay Audio"
                footerText = "\(port) · \(snapshot.isVoiceOutputEnabled ? "Voice On" : "Text Only")"
            } else {
                footerText = snapshot.isVoiceOutputEnabled ? "Voice Output On · Hands-Free" : "Voice Output Muted · Text Only"
            }

            let hasThaiFooter = containsThai(footerText)
            let footerFont = cardFont(size: 21 * s, weight: .medium, containsThai: hasThaiFooter)
            let footerStyle = NSMutableParagraphStyle()
            footerStyle.lineSpacing = (hasThaiFooter ? 5 : 2) * s
            footerStyle.lineBreakMode = .byTruncatingTail

            let footerRect = CGRect(x: padX, y: footerTop + 12 * s, width: contentWidth, height: footerHeight)
            (footerText as NSString).draw(
                with: footerRect,
                options: [.usesLineFragmentOrigin, .usesFontLeading, .truncatesLastVisibleLine],
                attributes: [
                    .font: footerFont,
                    .foregroundColor: UIColor(red: 0.796, green: 0.835, blue: 0.882, alpha: 1.0), // Tw.slate300
                    .paragraphStyle: footerStyle,
                ],
                context: nil
            )

            // Bottom button hint strip with crisp monochrome SF Symbols (never colorful emoji glyphs)
            let legendColor = UIColor(red: 0.54, green: 0.62, blue: 0.72, alpha: 1.0)
            let legendAttr = makeMonochromeLegendString(scale: s, color: legendColor)
            let hintRect = CGRect(
                x: padX,
                y: safeSize.height - (26 * s) - hintStripHeight,
                width: contentWidth,
                height: hintStripHeight
            )
            legendAttr.draw(with: hintRect, options: [.usesLineFragmentOrigin, .usesFontLeading], context: nil)
        }
    }

    private static func makeMonochromeLegendString(scale s: CGFloat, color: UIColor) -> NSAttributedString {
        let cacheKey = NSNumber(value: Int(round(s * 100)))
        if let cached = legendCache.object(forKey: cacheKey) {
            return cached
        }
        let font = UIFont.systemFont(ofSize: 15.5 * s, weight: .bold)
        let style = NSMutableParagraphStyle()
        style.alignment = .center
        let textAttrs: [NSAttributedString.Key: Any] = [
            .font: font,
            .foregroundColor: color,
            .paragraphStyle: style,
        ]
        let symbolConfig = UIImage.SymbolConfiguration(pointSize: 14.5 * s, weight: .bold)
        let items: [(symbol: String, fallback: String, label: String)] = [
            ("playpause.fill", "\u{23EF}\u{FE0E}", " Mute"),
            ("backward.end.fill", "\u{23EE}\u{FE0E}", " Replay"),
            ("forward.end.fill", "\u{23ED}\u{FE0E}", " Next"),
            ("star.fill", "\u{2605}\u{FE0E}", " Tone"),
        ]

        let result = NSMutableAttributedString()
        for (idx, item) in items.enumerated() {
            if idx > 0 {
                result.append(NSAttributedString(string: "   ·   ", attributes: textAttrs))
            }
            if let img = UIImage(systemName: item.symbol, withConfiguration: symbolConfig)?
                .withTintColor(color, renderingMode: .alwaysOriginal) {
                let attachment = NSTextAttachment()
                attachment.image = img
                let imgH = font.capHeight * 1.15
                let aspect = img.size.height > 0 ? (img.size.width / img.size.height) : 1.0
                attachment.bounds = CGRect(x: 0, y: (font.capHeight - imgH) / 2.0, width: imgH * aspect, height: imgH)
                result.append(NSAttributedString(attachment: attachment))
            } else {
                result.append(NSAttributedString(string: item.fallback, attributes: textAttrs))
            }
            result.append(NSAttributedString(string: item.label, attributes: textAttrs))
        }
        result.addAttribute(.paragraphStyle, value: style, range: NSRange(location: 0, length: result.length))
        legendCache.setObject(result, forKey: cacheKey)
        return result
    }

    private static func accentUIColor(for snapshot: CarPlaySurfaceSnapshot) -> UIColor {
        if snapshot.isMuted || snapshot.status == .muted {
            return UIColor(red: 0.961, green: 0.620, blue: 0.043, alpha: 1.0) // Tw.amber500
        }
        if snapshot.status == .reconnecting {
            return UIColor(red: 0.957, green: 0.247, blue: 0.369, alpha: 1.0) // Tw.rose500
        }
        if snapshot.isPlayingAudio {
            return UIColor(red: 0.063, green: 0.725, blue: 0.506, alpha: 1.0) // Tw.emerald500
        }
        if snapshot.hasTranslationContent {
            if snapshot.targetLang == .th {
                return UIColor(red: 0.078, green: 0.722, blue: 0.651, alpha: 1.0) // Tw.teal500
            }
            return UIColor(red: 0.231, green: 0.510, blue: 0.965, alpha: 1.0) // Tw.blue500
        }
        return UIColor(red: 0.078, green: 0.722, blue: 0.651, alpha: 1.0) // Khuu teal
    }

    private static func heroFontSize(for text: String) -> CGFloat {
        switch text.count {
        case 0...20: return 46
        case 21...48: return 38
        case 49...90: return 32
        default: return 27
        }
    }

    private static func containsThai(_ text: String) -> Bool {
        text.unicodeScalars.contains { $0.value >= 0x0E00 && $0.value <= 0x0E7F }
    }

    private static func cardFont(size: CGFloat, weight: UIFont.Weight, containsThai: Bool) -> UIFont {
        if containsThai {
            let name: String
            switch weight {
            case .bold, .heavy, .black: name = "NotoSansThai-Bold"
            case .semibold: name = "NotoSansThai-SemiBold"
            case .medium: name = "NotoSansThai-Medium"
            default: name = "NotoSansThai-Regular"
            }
            let key = "\(name)-\(Int(round(size * 2)))" as NSString
            if let cached = fontCache.object(forKey: key) {
                return cached
            }
            if let thaiFont = UIFont(name: name, size: size) {
                fontCache.setObject(thaiFont, forKey: key)
                return thaiFont
            }
        }
        return UIFont.systemFont(ofSize: size, weight: weight)
    }
}
