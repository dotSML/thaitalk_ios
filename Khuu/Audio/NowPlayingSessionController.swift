import Foundation
import MediaPlayer
import UIKit
import os

private final class RemoteCommandTargetBag: @unchecked Sendable {
    private struct Entry {
        let command: MPRemoteCommand
        let target: Any
    }

    private let lock = OSAllocatedUnfairLock(uncheckedState: [Entry]())

    func add(command: MPRemoteCommand, target: Any) {
        lock.withLockUnchecked { $0.append(Entry(command: command, target: target)) }
    }

    func removeAllAndDisable() {
        let entries = lock.withLockUnchecked { list -> [Entry] in
            let copy = list
            list.removeAll()
            return copy
        }
        for entry in entries {
            entry.command.removeTarget(entry.target)
            entry.command.isEnabled = false
        }
    }

    deinit {
        removeAllAndDisable()
    }
}

private struct SendableImageBox: @unchecked Sendable {
    let image: UIImage
}

/// Publishes active Khuu live translation status and dynamically rendered carified bilingual artwork
/// to CarPlay Now Playing / Lock Screen / Control Center / Apple Watch, and maps steering-wheel /
/// CarPlay / AirPods media commands to mute, interrupt/commit, replay, slow replay, stop, and tone cycle.
@MainActor
public final class NowPlayingSessionController {
    public var isEnabled: Bool = true
    public var onToggleMute: (() -> Void)?
    public var onSetMuted: ((Bool) -> Void)?
    public var onInterruptOrCommit: (() -> Void)?
    public var onReplayLast: (() -> Void)?
    public var onSlowReplayLast: (() -> Void)?
    public var onCycleTone: (() -> Void)?
    public var onStopSession: (() -> Void)?

    private var isActive = false
    private var lastPublishedSnapshot: CarPlaySurfaceSnapshot?
    private var lastRenderedSnapshot: CarPlaySurfaceSnapshot?
    private var cachedArtwork: MPMediaItemArtwork?
    private var lastArtworkRenderedAtMs: Double = 0
    private let minPartialArtworkIntervalMs: Double = 400
    private var artworkRenderGeneration: UInt64 = 0
    private var artworkRenderTask: Task<Void, Never>?
    private var trailingArtworkTask: Task<Void, Never>?
    private var pendingTrailingSnapshot: CarPlaySurfaceSnapshot?
    private let targetBag = RemoteCommandTargetBag()

    public init() {}

    deinit {
        targetBag.removeAllAndDisable()
    }

    public func activate(snapshot: CarPlaySurfaceSnapshot) {
        guard isEnabled else { return }
        if !isActive {
            registerCommands()
            isActive = true
        }
        update(snapshot: snapshot)
    }

    public func update(snapshot: CarPlaySurfaceSnapshot) {
        guard isEnabled, isActive else { return }
        if snapshot == lastPublishedSnapshot {
            return
        }
        lastPublishedSnapshot = snapshot

        let nowMs = ProcessInfo.processInfo.systemUptime * 1000.0
        let needsArtworkRedraw: Bool
        if cachedArtwork == nil {
            needsArtworkRedraw = true
        } else if snapshot == lastRenderedSnapshot {
            needsArtworkRedraw = false
        } else if snapshot.isStreamingPartial && (nowMs - lastArtworkRenderedAtMs) < minPartialArtworkIntervalMs {
            needsArtworkRedraw = false
            scheduleTrailingArtworkRedraw(for: snapshot, delayMs: max(40, minPartialArtworkIntervalMs - (nowMs - lastArtworkRenderedAtMs)))
        } else {
            needsArtworkRedraw = true
        }

        // Publish metadata immediately (reusing cached MPMediaItemArtwork while a fresh card renders off-MainActor).
        publishNowPlayingInfo(for: snapshot, artwork: cachedArtwork)
        updateFeedbackCommandLabels(for: snapshot)

        if needsArtworkRedraw {
            trailingArtworkTask?.cancel()
            trailingArtworkTask = nil
            pendingTrailingSnapshot = nil
            renderArtworkAsync(for: snapshot)
        }
    }

    public func deactivate() {
        guard isActive else { return }
        isActive = false
        artworkRenderGeneration &+= 1
        artworkRenderTask?.cancel()
        artworkRenderTask = nil
        trailingArtworkTask?.cancel()
        trailingArtworkTask = nil
        pendingTrailingSnapshot = nil
        lastPublishedSnapshot = nil
        lastRenderedSnapshot = nil
        cachedArtwork = nil
        lastArtworkRenderedAtMs = 0
        targetBag.removeAllAndDisable()
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
        MPNowPlayingInfoCenter.default().playbackState = .stopped
    }

    private func scheduleTrailingArtworkRedraw(for snapshot: CarPlaySurfaceSnapshot, delayMs: Double) {
        pendingTrailingSnapshot = snapshot
        guard trailingArtworkTask == nil else { return }
        trailingArtworkTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(Int(delayMs)))
            guard !Task.isCancelled, let self, self.isActive, self.isEnabled else { return }
            self.trailingArtworkTask = nil
            guard let pending = self.pendingTrailingSnapshot else { return }
            self.pendingTrailingSnapshot = nil
            if pending != self.lastRenderedSnapshot {
                self.renderArtworkAsync(for: pending)
            }
        }
    }

    private func renderArtworkAsync(for snapshot: CarPlaySurfaceSnapshot) {
        artworkRenderGeneration &+= 1
        let expectedGen = artworkRenderGeneration
        artworkRenderTask?.cancel()
        artworkRenderTask = Task.detached(priority: .userInitiated) { [weak self] in
            guard !Task.isCancelled else { return }
            let image = NowPlayingCardRenderer.renderCardImage(for: snapshot)
            let box = SendableImageBox(image: image)
            await MainActor.run { [weak self] in
                guard let self,
                      self.isActive,
                      self.isEnabled,
                      self.artworkRenderGeneration == expectedGen else {
                    return
                }
                let artwork = Self.makeArtwork(image: box.image)
                self.cachedArtwork = artwork
                self.lastRenderedSnapshot = snapshot
                self.lastArtworkRenderedAtMs = ProcessInfo.processInfo.systemUptime * 1000.0
                if let current = self.lastPublishedSnapshot {
                    self.publishNowPlayingInfo(for: current, artwork: artwork)
                }
            }
        }
    }

    private func publishNowPlayingInfo(for snapshot: CarPlaySurfaceSnapshot, artwork: MPMediaItemArtwork?) {
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: snapshot.nowPlayingTitle,
            MPMediaItemPropertyArtist: snapshot.nowPlayingArtist,
            MPMediaItemPropertyAlbumTitle: snapshot.nowPlayingAlbum,
            MPNowPlayingInfoPropertyIsLiveStream: true,
            MPNowPlayingInfoPropertyPlaybackRate: snapshot.isMuted ? 0.0 : 1.0,
        ]
        if let artwork {
            info[MPMediaItemPropertyArtwork] = artwork
        }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
        MPNowPlayingInfoCenter.default().playbackState = snapshot.isMuted ? .paused : .playing
    }

    private func updateFeedbackCommandLabels(for snapshot: CarPlaySurfaceSnapshot) {
        let center = MPRemoteCommandCenter.shared()
        let toneName = snapshot.toneDisplayLabel
        center.likeCommand.localizedTitle = "Tone: \(toneName) (Tap to Cycle)"
        center.likeCommand.localizedShortTitle = "Tone: \(toneName)"
        center.likeCommand.isActive = (snapshot.tone == .couple)
        center.previousTrackCommand.isEnabled = snapshot.hasTranslationContent
        center.bookmarkCommand.isEnabled = snapshot.hasTranslationContent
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
        targetBag.removeAllAndDisable()
        let center = MPRemoteCommandCenter.shared()

        // Keep skip buttons disabled so CarPlay renders clean Previous (Replay) & Next (Commit/Interrupt).
        center.skipForwardCommand.isEnabled = false
        center.skipBackwardCommand.isEnabled = false

        center.togglePlayPauseCommand.isEnabled = true
        targetBag.add(
            command: center.togglePlayPauseCommand,
            target: Self.bindRemoteCommand(center.togglePlayPauseCommand) { [weak self] in
                Task { @MainActor [weak self] in
                    self?.onToggleMute?()
                }
            }
        )

        center.playCommand.isEnabled = true
        targetBag.add(
            command: center.playCommand,
            target: Self.bindRemoteCommand(center.playCommand) { [weak self] in
                Task { @MainActor [weak self] in
                    if let setMuted = self?.onSetMuted {
                        setMuted(false)
                    } else {
                        self?.onToggleMute?()
                    }
                }
            }
        )

        center.pauseCommand.isEnabled = true
        targetBag.add(
            command: center.pauseCommand,
            target: Self.bindRemoteCommand(center.pauseCommand) { [weak self] in
                Task { @MainActor [weak self] in
                    if let setMuted = self?.onSetMuted {
                        setMuted(true)
                    } else {
                        self?.onToggleMute?()
                    }
                }
            }
        )

        center.stopCommand.isEnabled = true
        targetBag.add(
            command: center.stopCommand,
            target: Self.bindRemoteCommand(center.stopCommand) { [weak self] in
                Task { @MainActor [weak self] in
                    if let onStop = self?.onStopSession {
                        onStop()
                    } else {
                        self?.onSetMuted?(true)
                    }
                }
            }
        )

        center.nextTrackCommand.isEnabled = true
        targetBag.add(
            command: center.nextTrackCommand,
            target: Self.bindRemoteCommand(center.nextTrackCommand) { [weak self] in
                Task { @MainActor [weak self] in
                    self?.onInterruptOrCommit?()
                }
            }
        )

        center.previousTrackCommand.isEnabled = false
        targetBag.add(
            command: center.previousTrackCommand,
            target: Self.bindRemoteCommand(center.previousTrackCommand) { [weak self] in
                Task { @MainActor [weak self] in
                    self?.onReplayLast?()
                }
            }
        )

        center.likeCommand.isEnabled = true
        center.likeCommand.localizedTitle = "Cycle Tone"
        center.likeCommand.localizedShortTitle = "Tone"
        targetBag.add(
            command: center.likeCommand,
            target: Self.bindRemoteCommand(center.likeCommand) { [weak self] in
                Task { @MainActor [weak self] in
                    self?.onCycleTone?()
                }
            }
        )

        center.bookmarkCommand.isEnabled = false
        center.bookmarkCommand.localizedTitle = "Slow Replay"
        center.bookmarkCommand.localizedShortTitle = "Slow"
        center.bookmarkCommand.isActive = false
        targetBag.add(
            command: center.bookmarkCommand,
            target: Self.bindRemoteCommand(center.bookmarkCommand) { [weak self] in
                Task { @MainActor [weak self] in
                    self?.onSlowReplayLast?()
                }
            }
        )
    }
}
