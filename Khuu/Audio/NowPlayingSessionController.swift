import Foundation
import MediaPlayer
import UIKit

/// Publishes active Khuu live translation status and dynamically rendered carified bilingual artwork
/// to CarPlay Now Playing / Lock Screen / Control Center / Apple Watch, and maps steering-wheel /
/// CarPlay / AirPods media commands to mute, interrupt/commit, replay, slow replay, and tone cycle.
@MainActor
public final class NowPlayingSessionController {
    public var isEnabled: Bool = true
    public var onToggleMute: (() -> Void)?
    public var onSetMuted: ((Bool) -> Void)?
    public var onInterruptOrCommit: (() -> Void)?
    public var onReplayLast: (() -> Void)?
    public var onSlowReplayLast: (() -> Void)?
    public var onCycleTone: (() -> Void)?

    private var isActive = false
    private var lastRenderedSnapshot: CarPlaySurfaceSnapshot?
    private var cachedArtworkImage: UIImage?
    private var lastArtworkRenderedAtMs: Double = 0
    private let minPartialArtworkIntervalMs: Double = 400
    private var toggleTarget: Any?
    private var playTarget: Any?
    private var pauseTarget: Any?
    private var nextTarget: Any?
    private var prevTarget: Any?
    private var likeTarget: Any?
    private var bookmarkTarget: Any?

    public init() {}

    public func activate(snapshot: CarPlaySurfaceSnapshot) {
        guard isEnabled else { return }
        if !isActive {
            registerCommands()
            isActive = true
        }
        update(snapshot: snapshot)
    }

    /// Backwards-compatible overload for simple status updates.
    public func activate(title: String, subtitle: String, isMuted: Bool) {
        guard isEnabled else { return }
        if !isActive {
            registerCommands()
            isActive = true
        }
        updateMetadata(title: title, subtitle: subtitle, isMuted: isMuted)
    }

    public func update(snapshot: CarPlaySurfaceSnapshot) {
        guard isEnabled, isActive else { return }

        let nowMs = Date().timeIntervalSince1970 * 1000
        let shouldReuseCached: Bool
        if let cached = cachedArtworkImage {
            if snapshot == lastRenderedSnapshot {
                shouldReuseCached = true
            } else if snapshot.isStreamingPartial && (nowMs - lastArtworkRenderedAtMs) < minPartialArtworkIntervalMs {
                shouldReuseCached = true
            } else {
                shouldReuseCached = false
            }
            _ = cached
        } else {
            shouldReuseCached = false
        }

        let image: UIImage
        if shouldReuseCached, let cached = cachedArtworkImage {
            image = cached
        } else {
            let rendered = NowPlayingCardRenderer.renderCardImage(for: snapshot)
            lastRenderedSnapshot = snapshot
            cachedArtworkImage = rendered
            lastArtworkRenderedAtMs = nowMs
            image = rendered
        }

        let artwork = Self.makeArtwork(image: image)
        let info: [String: Any] = [
            MPMediaItemPropertyTitle: snapshot.nowPlayingTitle,
            MPMediaItemPropertyArtist: snapshot.nowPlayingArtist,
            MPMediaItemPropertyAlbumTitle: snapshot.nowPlayingAlbum,
            MPNowPlayingInfoPropertyIsLiveStream: true,
            MPNowPlayingInfoPropertyPlaybackRate: snapshot.isMuted ? 0.0 : 1.0,
            MPMediaItemPropertyArtwork: artwork,
        ]
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
        MPNowPlayingInfoCenter.default().playbackState = snapshot.isMuted ? .paused : .playing

        updateFeedbackCommandLabels(for: snapshot)
    }

    public func updateMetadata(title: String, subtitle: String, isMuted: Bool) {
        guard isEnabled, isActive else { return }
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: title,
            MPMediaItemPropertyArtist: subtitle,
            MPMediaItemPropertyAlbumTitle: "Khuu Live Interpreter",
            MPNowPlayingInfoPropertyIsLiveStream: true,
            MPNowPlayingInfoPropertyPlaybackRate: isMuted ? 0.0 : 1.0,
        ]
        if let appIcon = UIImage(named: "AppIcon") {
            info[MPMediaItemPropertyArtwork] = Self.makeArtwork(image: appIcon)
        }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
        MPNowPlayingInfoCenter.default().playbackState = isMuted ? .paused : .playing
    }

    public func deactivate() {
        guard isActive else { return }
        isActive = false
        lastRenderedSnapshot = nil
        cachedArtworkImage = nil
        lastArtworkRenderedAtMs = 0
        unregisterCommands()
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
        MPNowPlayingInfoCenter.default().playbackState = .stopped
    }

    private func updateFeedbackCommandLabels(for snapshot: CarPlaySurfaceSnapshot) {
        let center = MPRemoteCommandCenter.shared()
        let toneName = snapshot.toneDisplayLabel
        center.likeCommand.localizedTitle = "Tone: \(toneName) (Tap to Cycle)"
        center.likeCommand.localizedShortTitle = "Tone: \(toneName)"
        center.likeCommand.isActive = (snapshot.tone == .couple)
    }

    /// Builds `MPMediaItemArtwork` in a `nonisolated` context so Swift 6 does NOT wrap the Obj-C
    /// `requestHandler` block in a `@MainActor` executor check (`_swift_task_checkIsolatedSwift`),
    /// which would crash when `MPNowPlayingInfoCenter` reads artwork on its background `accessQueue`.
    nonisolated public static func makeArtwork(image: UIImage) -> MPMediaItemArtwork {
        MPMediaItemArtwork(boundsSize: image.size) { _ in image }
    }

    /// Registers an `MPRemoteCommand` target in a `nonisolated` context so MediaRemote callbacks
    /// arriving on background queues never trip Swift 6's `@MainActor` executor assertion.
    nonisolated private static func bindRemoteCommand(
        _ command: MPRemoteCommand,
        action: @escaping @Sendable () -> Void
    ) -> Any {
        command.addTarget { _ in
            action()
            return .success
        }
    }

    private func registerCommands() {
        let center = MPRemoteCommandCenter.shared()

        // Keep skip buttons disabled so CarPlay renders clean Previous (Replay) & Next (Commit/Interrupt).
        center.skipForwardCommand.isEnabled = false
        center.skipBackwardCommand.isEnabled = false

        center.togglePlayPauseCommand.isEnabled = true
        toggleTarget = Self.bindRemoteCommand(center.togglePlayPauseCommand) { [weak self] in
            Task { @MainActor [weak self] in
                self?.onToggleMute?()
            }
        }

        center.playCommand.isEnabled = true
        playTarget = Self.bindRemoteCommand(center.playCommand) { [weak self] in
            Task { @MainActor [weak self] in
                if let setMuted = self?.onSetMuted {
                    setMuted(false)
                } else {
                    self?.onToggleMute?()
                }
            }
        }

        center.pauseCommand.isEnabled = true
        pauseTarget = Self.bindRemoteCommand(center.pauseCommand) { [weak self] in
            Task { @MainActor [weak self] in
                if let setMuted = self?.onSetMuted {
                    setMuted(true)
                } else {
                    self?.onToggleMute?()
                }
            }
        }

        center.nextTrackCommand.isEnabled = true
        nextTarget = Self.bindRemoteCommand(center.nextTrackCommand) { [weak self] in
            Task { @MainActor [weak self] in
                self?.onInterruptOrCommit?()
            }
        }

        center.previousTrackCommand.isEnabled = true
        prevTarget = Self.bindRemoteCommand(center.previousTrackCommand) { [weak self] in
            Task { @MainActor [weak self] in
                self?.onReplayLast?()
            }
        }

        center.likeCommand.isEnabled = true
        center.likeCommand.localizedTitle = "Cycle Tone"
        center.likeCommand.localizedShortTitle = "Tone"
        likeTarget = Self.bindRemoteCommand(center.likeCommand) { [weak self] in
            Task { @MainActor [weak self] in
                self?.onCycleTone?()
            }
        }

        center.bookmarkCommand.isEnabled = true
        center.bookmarkCommand.localizedTitle = "Slow Replay"
        center.bookmarkCommand.localizedShortTitle = "Slow"
        center.bookmarkCommand.isActive = false
        bookmarkTarget = Self.bindRemoteCommand(center.bookmarkCommand) { [weak self] in
            Task { @MainActor [weak self] in
                self?.onSlowReplayLast?()
            }
        }
    }

    private func unregisterCommands() {
        let center = MPRemoteCommandCenter.shared()
        if let t = toggleTarget { center.togglePlayPauseCommand.removeTarget(t) }
        if let t = playTarget { center.playCommand.removeTarget(t) }
        if let t = pauseTarget { center.pauseCommand.removeTarget(t) }
        if let t = nextTarget { center.nextTrackCommand.removeTarget(t) }
        if let t = prevTarget { center.previousTrackCommand.removeTarget(t) }
        if let t = likeTarget { center.likeCommand.removeTarget(t) }
        if let t = bookmarkTarget { center.bookmarkCommand.removeTarget(t) }

        center.togglePlayPauseCommand.isEnabled = false
        center.playCommand.isEnabled = false
        center.pauseCommand.isEnabled = false
        center.nextTrackCommand.isEnabled = false
        center.previousTrackCommand.isEnabled = false
        center.likeCommand.isEnabled = false
        center.bookmarkCommand.isEnabled = false

        toggleTarget = nil
        playTarget = nil
        pauseTarget = nil
        nextTarget = nil
        prevTarget = nil
        likeTarget = nil
        bookmarkTarget = nil
    }
}
