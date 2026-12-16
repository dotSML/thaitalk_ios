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

    /// Builds a sanitized, bounded snapshot from current ConversationViewModel state.
    public static func build(
        liveState: LiveStreamState,
        isMicMuted: Bool,
        isPlayingLiveAudio: Bool,
        settings: UserSettings,
        activeTurns: [LiveTurnSnapshot],
        turns: [ConversationTurn],
        isCarAudio: Bool,
        carPortName: String?
    ) -> CarPlaySurfaceSnapshot {
        let partnerCode: LanguageCode = settings.partnerLanguage == .et ? .et : .en

        // Prefer active streaming turn when it already carries recognized or translated text.
        let resolvedActive = activeTurns
            .map { LiveTurnLanguageResolver.resolve($0, partnerLang: partnerCode, activeManualSpeaker: nil) }
            .last {
                let combinedInput = ($0.input + ($0.provisionalInput ?? "")).trimmingCharacters(in: .whitespacesAndNewlines)
                return !$0.output.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !combinedInput.isEmpty
            }

        let effectiveStatus: LiveStreamState = isMicMuted ? .muted : liveState

        if let active = resolvedActive {
            let cleanIn = sanitize(active.input + (active.provisionalInput ?? ""), maxLength: 140)
            let cleanOut = sanitize(active.output, maxLength: 180)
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
                turnSequence: turns.count + 1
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
                originalText: sanitize(latest.originalText, maxLength: 140),
                translatedText: sanitize(latest.translatedText, maxLength: 180),
                phoneticText: settings.showPhonetics ? sanitize(latest.phonetic, maxLength: 140) : "",
                tone: settings.defaultTone,
                isGathering: settings.gatheringMode,
                isCarAudio: isCarAudio,
                carPortName: carPortName,
                isVoiceOutputEnabled: settings.autoPlayAudio,
                isStreamingPartial: false,
                turnSequence: turns.count
            )
        }

        return CarPlaySurfaceSnapshot(
            status: effectiveStatus,
            isMuted: isMicMuted,
            isPlayingAudio: isPlayingLiveAudio,
            sourceLang: partnerCode,
            targetLang: .th,
            partnerLang: settings.partnerLanguage,
            speakerName: sanitize(settings.enSpeakerName, maxLength: 32),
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

    public static func sanitize(_ text: String, maxLength: Int) -> String {
        let collapsed = text
            .replacingOccurrences(of: "\n", with: " ")
            .replacingOccurrences(of: "\r", with: " ")
            .split(whereSeparator: { $0.isWhitespace })
            .joined(separator: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard collapsed.count > maxLength, maxLength > 1 else {
            return collapsed
        }
        return String(collapsed.prefix(maxLength - 1)) + "…"
    }

    private static func resolveSpeakerName(
        sourceLang: LanguageCode,
        speakerLabel: String?,
        settings: UserSettings
    ) -> String {
        if let label = speakerLabel?.trimmingCharacters(in: .whitespacesAndNewlines), !label.isEmpty {
            return sanitize(label, maxLength: 32)
        }
        let fallback = sourceLang == .th ? settings.thSpeakerName : settings.enSpeakerName
        return sanitize(fallback, maxLength: 32)
    }
}

/// Renders a high-contrast, glanceable carified Khuu UI card as a square `UIImage` for
/// CarPlay Now Playing artwork (works on all CarPlay head units with zero restricted entitlements).
@MainActor
public enum NowPlayingCardRenderer {
    public static let defaultSize = CGSize(width: 600, height: 600)

    public static func renderCardImage(
        for snapshot: CarPlaySurfaceSnapshot,
        size: CGSize = defaultSize
    ) -> UIImage {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1.0
        format.opaque = true

        let renderer = UIGraphicsImageRenderer(size: size, format: format)
        return renderer.image { ctx in
            let cg = ctx.cgContext
            let bounds = CGRect(origin: .zero, size: size)
            let accent = accentUIColor(for: snapshot)

            // 1. Deep automotive slate vertical gradient background
            let colors = [
                UIColor(red: 0.043, green: 0.067, blue: 0.090, alpha: 1.0).cgColor, // #0B1117
                UIColor(red: 0.075, green: 0.114, blue: 0.161, alpha: 1.0).cgColor, // #131D29
            ] as CFArray
            if let gradient = CGGradient(
                colorsSpace: CGColorSpaceCreateDeviceRGB(),
                colors: colors,
                locations: [0.0, 1.0]
            ) {
                cg.drawLinearGradient(
                    gradient,
                    start: CGPoint(x: 0, y: 0),
                    end: CGPoint(x: 0, y: size.height),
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
                colorsSpace: CGColorSpaceCreateDeviceRGB(),
                colors: glowColors,
                locations: [0.0, 1.0]
            ) {
                cg.drawRadialGradient(
                    glow,
                    startCenter: CGPoint(x: size.width * 0.22, y: size.height * 0.14),
                    startRadius: 10,
                    endCenter: CGPoint(x: size.width * 0.22, y: size.height * 0.14),
                    endRadius: size.width * 0.65,
                    options: []
                )
            }
            cg.restoreGState()

            // Crisp outer border reflecting Khuu pane state
            let borderInset: CGFloat = 12
            let borderPath = UIBezierPath(
                roundedRect: bounds.insetBy(dx: borderInset, dy: borderInset),
                cornerRadius: 36
            )
            accent.withAlphaComponent(0.65).setStroke()
            borderPath.lineWidth = 4
            borderPath.stroke()

            let padX: CGFloat = 40
            let contentWidth = size.width - (padX * 2)

            // 2. Top status + direction/tone header bar
            let headerY: CGFloat = 40
            let pillHeight: CGFloat = 44

            // Status pill (left)
            let statusText = snapshot.statusBadge
            let statusFont = UIFont.systemFont(ofSize: 20, weight: .heavy)
            let statusSize = (statusText as NSString).size(withAttributes: [.font: statusFont])
            let statusPillWidth = statusSize.width + 52
            let statusRect = CGRect(x: padX, y: headerY, width: statusPillWidth, height: pillHeight)
            let statusBg = UIBezierPath(roundedRect: statusRect, cornerRadius: pillHeight / 2)
            accent.withAlphaComponent(0.22).setFill()
            statusBg.fill()
            accent.withAlphaComponent(0.55).setStroke()
            statusBg.lineWidth = 2
            statusBg.stroke()

            let dotRect = CGRect(x: statusRect.minX + 16, y: statusRect.midY - 6, width: 12, height: 12)
            accent.setFill()
            UIBezierPath(ovalIn: dotRect).fill()

            (statusText as NSString).draw(
                at: CGPoint(x: statusRect.minX + 36, y: statusRect.midY - statusSize.height / 2),
                withAttributes: [
                    .font: statusFont,
                    .foregroundColor: UIColor(red: 0.96, green: 0.98, blue: 1.0, alpha: 1.0),
                ]
            )

            // Direction + Tone pill (right)
            let dirText = "\(snapshot.directionBadge) · \(snapshot.toneDisplayLabel)"
            let dirFont = cardFont(size: 20, weight: .bold, containsThai: containsThai(dirText))
            let dirSize = (dirText as NSString).size(withAttributes: [.font: dirFont])
            let dirPillWidth = min(contentWidth - statusPillWidth - 14, dirSize.width + 28)
            let dirRect = CGRect(
                x: size.width - padX - dirPillWidth,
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
                    x: dirRect.minX + 10,
                    y: dirRect.midY - dirSize.height / 2,
                    width: dirRect.width - 20,
                    height: dirSize.height + 4
                ),
                withAttributes: [
                    .font: dirFont,
                    .foregroundColor: UIColor(red: 0.85, green: 0.91, blue: 0.97, alpha: 1.0),
                    .paragraphStyle: dirParagraph,
                ]
            )

            // 3. Center stage: Hero translated text + phonetics
            let stageTop: CGFloat = 114
            let footerTop: CGFloat = 436
            let stageHeight = footerTop - stageTop - 16

            // Left accent stripe beside the hero translation
            let stripeRect = CGRect(x: padX, y: stageTop + 6, width: 8, height: stageHeight - 12)
            accent.setFill()
            UIBezierPath(roundedRect: stripeRect, cornerRadius: 4).fill()

            let textX = padX + 24
            let textWidth = contentWidth - 24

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
            let primaryFontSize = heroFontSize(for: primaryText)
            let primaryFont = cardFont(size: primaryFontSize, weight: .bold, containsThai: hasThaiPrimary)
            let primaryStyle = NSMutableParagraphStyle()
            primaryStyle.lineSpacing = hasThaiPrimary ? 8 : 4
            primaryStyle.lineBreakMode = .byTruncatingTail

            let primaryAttrs: [NSAttributedString.Key: Any] = [
                .font: primaryFont,
                .foregroundColor: primaryColor,
                .paragraphStyle: primaryStyle,
            ]

            let phoneticSpace: CGFloat = snapshot.phoneticText.isEmpty ? 0 : 72
            let maxPrimaryHeight = stageHeight - phoneticSpace
            let primaryBounds = (primaryText as NSString).boundingRect(
                with: CGSize(width: textWidth, height: maxPrimaryHeight),
                options: [.usesLineFragmentOrigin, .usesFontLeading],
                attributes: primaryAttrs,
                context: nil
            )
            let drawnPrimaryHeight = min(ceil(primaryBounds.height), maxPrimaryHeight)
            let primaryDrawRect = CGRect(
                x: textX,
                y: stageTop + 4,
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
                let phonFont = UIFont.systemFont(ofSize: 24, weight: .semibold)
                let phonStyle = NSMutableParagraphStyle()
                phonStyle.lineSpacing = 3
                phonStyle.lineBreakMode = .byTruncatingTail
                let phonRect = CGRect(
                    x: textX,
                    y: primaryDrawRect.maxY + 12,
                    width: textWidth,
                    height: max(30, footerTop - primaryDrawRect.maxY - 22)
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
                let subFont = UIFont.systemFont(ofSize: 24, weight: .medium)
                let subStyle = NSMutableParagraphStyle()
                subStyle.lineSpacing = 4
                let subRect = CGRect(
                    x: textX,
                    y: primaryDrawRect.maxY + 14,
                    width: textWidth,
                    height: 84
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

            // 4. Divider + Original text + Car control legend footer
            let dividerRect = CGRect(x: padX, y: footerTop, width: contentWidth, height: 2)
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
            let footerFont = cardFont(size: 21, weight: .medium, containsThai: hasThaiFooter)
            let footerStyle = NSMutableParagraphStyle()
            footerStyle.lineSpacing = hasThaiFooter ? 4 : 2
            footerStyle.lineBreakMode = .byTruncatingTail

            let footerRect = CGRect(x: padX, y: footerTop + 14, width: contentWidth, height: 64)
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

            // Bottom button hint strip for steering wheel / CarPlay Now Playing controls
            let hintText = "⏯ Mute   ·   ⏮ Replay   ·   ⏭ Next   ·   ★ Tone"
            let hintFont = UIFont.systemFont(ofSize: 16, weight: .bold)
            let hintStyle = NSMutableParagraphStyle()
            hintStyle.alignment = .center
            let hintRect = CGRect(x: padX, y: size.height - 54, width: contentWidth, height: 26)
            (hintText as NSString).draw(
                in: hintRect,
                withAttributes: [
                    .font: hintFont,
                    .foregroundColor: UIColor(red: 0.455, green: 0.525, blue: 0.620, alpha: 1.0),
                    .paragraphStyle: hintStyle,
                ]
            )
        }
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
            if let thaiFont = UIFont(name: name, size: size) {
                return thaiFont
            }
        }
        return UIFont.systemFont(ofSize: size, weight: weight)
    }
}
