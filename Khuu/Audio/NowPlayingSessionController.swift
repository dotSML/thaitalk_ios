import Foundation
import MediaPlayer
import UIKit

/// Publishes active Khuu live translation status to Lock Screen / Control Center / Apple Watch
/// and maps AirPods / Lock Screen media commands to mute, interrupt/commit, and last-turn replay.
@MainActor
public final class NowPlayingSessionController {
    public var isEnabled: Bool = true
    public var onToggleMute: (() -> Void)?
    public var onInterruptOrCommit: (() -> Void)?
    public var onReplayLast: (() -> Void)?

    private var isActive = false
    private var toggleTarget: Any?
    private var playTarget: Any?
    private var pauseTarget: Any?
    private var nextTarget: Any?
    private var prevTarget: Any?

    public init() {}

    public func activate(title: String, subtitle: String, isMuted: Bool) {
        guard isEnabled else { return }
        if !isActive {
            registerCommands()
            isActive = true
        }
        updateMetadata(title: title, subtitle: subtitle, isMuted: isMuted)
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
            let artwork = MPMediaItemArtwork(boundsSize: appIcon.size) { _ in appIcon }
            info[MPMediaItemPropertyArtwork] = artwork
        }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
        MPNowPlayingInfoCenter.default().playbackState = isMuted ? .paused : .playing
    }

    public func deactivate() {
        guard isActive else { return }
        isActive = false
        unregisterCommands()
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
        MPNowPlayingInfoCenter.default().playbackState = .stopped
    }

    private func registerCommands() {
        let center = MPRemoteCommandCenter.shared()

        center.togglePlayPauseCommand.isEnabled = true
        toggleTarget = center.togglePlayPauseCommand.addTarget { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.onToggleMute?()
            }
            return .success
        }

        center.playCommand.isEnabled = true
        playTarget = center.playCommand.addTarget { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.onToggleMute?()
            }
            return .success
        }

        center.pauseCommand.isEnabled = true
        pauseTarget = center.pauseCommand.addTarget { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.onToggleMute?()
            }
            return .success
        }

        center.nextTrackCommand.isEnabled = true
        nextTarget = center.nextTrackCommand.addTarget { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.onInterruptOrCommit?()
            }
            return .success
        }

        center.previousTrackCommand.isEnabled = true
        prevTarget = center.previousTrackCommand.addTarget { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.onReplayLast?()
            }
            return .success
        }
    }

    private func unregisterCommands() {
        let center = MPRemoteCommandCenter.shared()
        if let t = toggleTarget { center.togglePlayPauseCommand.removeTarget(t) }
        if let t = playTarget { center.playCommand.removeTarget(t) }
        if let t = pauseTarget { center.pauseCommand.removeTarget(t) }
        if let t = nextTarget { center.nextTrackCommand.removeTarget(t) }
        if let t = prevTarget { center.previousTrackCommand.removeTarget(t) }
        center.togglePlayPauseCommand.isEnabled = false
        center.playCommand.isEnabled = false
        center.pauseCommand.isEnabled = false
        center.nextTrackCommand.isEnabled = false
        center.previousTrackCommand.isEnabled = false
        toggleTarget = nil
        playTarget = nil
        pauseTarget = nil
        nextTarget = nil
        prevTarget = nil
    }
}
