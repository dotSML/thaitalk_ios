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
    private var lastArtworkRenderStartedAtMs: Double = 0
    internal private(set) var artworkRenderLaunchCount: Int = 0
    private let minPartialArtworkIntervalMs: Double = 900
    private let minPartialMetadataIntervalMs: Double = 450
    private var lastNowPlayingInfoWriteAtMs: Double = 0
    private var artworkRenderGeneration: UInt64 = 0
    private var artworkRenderTask: Task<Void, Never>?
    private var trailingArtworkTask: Task<Void, Never>?
    private var pendingTrailingSnapshot: CarPlaySurfaceSnapshot?
    private var isRenderingArtwork: Bool = false
    private var queuedArtworkSnapshot: CarPlaySurfaceSnapshot?
    private var lastFeedbackToneRaw: String?
    private var lastFeedbackHasContent: Bool?
    private let targetBag = RemoteCommandTargetBag()

    public init() {}

    deinit {
        targetBag.removeAllAndDisable()
    }

    public func activate(snapshot: CarPlaySurfaceSnapshot, immediate: Bool = false) {
        guard isEnabled else { return }
        if !isActive {
            registerCommands()
            isActive = true
        }
        update(snapshot: snapshot, immediate: immediate)
    }

    public func update(snapshot: CarPlaySurfaceSnapshot, immediate: Bool = false) {
        guard isEnabled, isActive else { return }
        if snapshot == lastPublishedSnapshot {
            return
        }
        let previous = lastPublishedSnapshot
        lastPublishedSnapshot = snapshot

        let nowMs = ProcessInfo.processInfo.systemUptime * 1000.0
        let previousHasPrimary = previous.map { !$0.translatedText.isEmpty || !$0.originalText.isEmpty } ?? false
        let hasPrimary = !snapshot.translatedText.isEmpty || !snapshot.originalText.isEmpty
        let firstPrimaryAppearance = !previousHasPrimary && hasPrimary
        let structuralImmediate = previous == nil
            || previous?.status != snapshot.status
            || previous?.isMuted != snapshot.isMuted
            || previous?.sourceLang != snapshot.sourceLang
            || previous?.targetLang != snapshot.targetLang
            || previous?.tone != snapshot.tone
            || previous?.turnSequence != snapshot.turnSequence
            || firstPrimaryAppearance
        let publishImmediately = immediate || !snapshot.isStreamingPartial || cachedArtwork == nil || structuralImmediate
        let needsArtworkRedraw: Bool
        if cachedArtwork == nil {
            needsArtworkRedraw = true
        } else if snapshot == lastRenderedSnapshot {
            needsArtworkRedraw = false
        } else if !publishImmediately && snapshot.isStreamingPartial
                    && (nowMs - lastArtworkRenderStartedAtMs) < minPartialArtworkIntervalMs {
            needsArtworkRedraw = false
            scheduleTrailingArtworkRedraw(
                for: snapshot,
                delayMs: max(40, minPartialArtworkIntervalMs - (nowMs - lastArtworkRenderStartedAtMs))
            )
        } else {
            needsArtworkRedraw = true
        }

        // Publish metadata immediately on structural/final changes, but throttle non-stop
        // partial streaming writes to MediaRemote (~2 Hz max) to avoid head-unit IPC backlog.
        let shouldPublishMetadata: Bool
        if publishImmediately {
            shouldPublishMetadata = true
        } else {
            shouldPublishMetadata = (nowMs - lastNowPlayingInfoWriteAtMs) >= minPartialMetadataIntervalMs
        }
        if shouldPublishMetadata {
            lastNowPlayingInfoWriteAtMs = nowMs
            publishNowPlayingInfo(for: snapshot, artwork: cachedArtwork)
        }
        updateFeedbackCommandLabels(for: snapshot)

        if needsArtworkRedraw {
            trailingArtworkTask?.cancel()
            trailingArtworkTask = nil
            pendingTrailingSnapshot = nil
            requestArtworkRender(for: snapshot)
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
        queuedArtworkSnapshot = nil
        isRenderingArtwork = false
        lastPublishedSnapshot = nil
        lastRenderedSnapshot = nil
        cachedArtwork = nil
        lastArtworkRenderStartedAtMs = 0
        lastNowPlayingInfoWriteAtMs = 0
        lastFeedbackToneRaw = nil
        lastFeedbackHasContent = nil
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
                self.requestArtworkRender(for: pending)
            }
        }
    }

    private func requestArtworkRender(for snapshot: CarPlaySurfaceSnapshot) {
        if isRenderingArtwork {
            queuedArtworkSnapshot = snapshot
            return
        }
        isRenderingArtwork = true
        artworkRenderLaunchCount += 1
        artworkRenderGeneration &+= 1
        let expectedGen = artworkRenderGeneration
        // Stamp launch time immediately so rapid 20-40 ms token streams render at a
        // smooth ~3 Hz cadence without spawning parallel 600x600 CoreGraphics bitmap storms.
        lastArtworkRenderStartedAtMs = ProcessInfo.processInfo.systemUptime * 1000.0
        artworkRenderTask = Task.detached(priority: .userInitiated) { [weak self] in
            guard !Task.isCancelled else { return }
            let image = NowPlayingCardRenderer.renderCardImage(for: snapshot)
            let box = SendableImageBox(image: image)
            await MainActor.run { [weak self] in
                guard let self else { return }
                guard self.isActive,
                      self.isEnabled,
                      self.artworkRenderGeneration == expectedGen else {
                    return
                }
                self.isRenderingArtwork = false
                let artwork = Self.makeArtwork(image: box.image)
                let nowMs = ProcessInfo.processInfo.systemUptime * 1000.0
                self.cachedArtwork = artwork
                self.lastRenderedSnapshot = snapshot
                if let current = self.lastPublishedSnapshot {
                    self.lastNowPlayingInfoWriteAtMs = nowMs
                    self.publishNowPlayingInfo(for: current, artwork: artwork)
                }
                if let queued = self.queuedArtworkSnapshot {
                    self.queuedArtworkSnapshot = nil
                    guard queued != self.lastRenderedSnapshot else { return }
                    let elapsed = nowMs - self.lastArtworkRenderStartedAtMs
                    if queued.isStreamingPartial && elapsed < self.minPartialArtworkIntervalMs {
                        self.scheduleTrailingArtworkRedraw(
                            for: queued,
                            delayMs: max(40, self.minPartialArtworkIntervalMs - elapsed)
                        )
                    } else {
                        self.requestArtworkRender(for: queued)
                    }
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
        let hasContent = snapshot.hasTranslationContent
        let toneRaw = snapshot.tone.rawValue
        guard toneRaw != lastFeedbackToneRaw || hasContent != lastFeedbackHasContent else { return }
        lastFeedbackToneRaw = toneRaw
        lastFeedbackHasContent = hasContent
        let center = MPRemoteCommandCenter.shared()
        let toneName = snapshot.toneDisplayLabel
        center.likeCommand.localizedTitle = "Tone: \(toneName) (Tap to Cycle)"
        center.likeCommand.localizedShortTitle = "Tone: \(toneName)"
        center.likeCommand.isActive = (snapshot.tone == .couple)
        center.previousTrackCommand.isEnabled = hasContent
        center.bookmarkCommand.isEnabled = hasContent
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
