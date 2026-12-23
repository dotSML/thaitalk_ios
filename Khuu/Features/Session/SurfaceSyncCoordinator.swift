import KhuuCore
import Foundation

/// Debounced state projection from the session stores into CarPlay / Live Activity
/// controllers and the in-process CarPlay app bridge. Keeps a revision-keyed history slice
/// so streaming partials never rebuild transcript history snapshots.
@MainActor
public final class SurfaceSyncCoordinator {
    private let liveActivity: LiveActivityController?
    private let carPlayWidgetSync: CarPlayWidgetSyncController?
    private let audioRoute: AudioRouteController
    private let sessionConnection: SessionConnectionStore
    private let transcriptStage: TranscriptStageStore

    private var settingsProvider: @MainActor () -> UserSettings = { UserSettings() }
    private var isPlayingLiveAudioProvider: @MainActor () -> Bool = { false }

    private var carPlaySyncTask: Task<Void, Never>?
    private var lastCarPlaySurfaceSyncMs: Double = 0
    private var cachedCarPlayHistorySlice: [ConversationTurn] = []
    private var cachedCarPlayHistoryRevision: UInt64 = .max
    /// Tracks the last resolved toggle value so turning surfaces off resets the widget once.
    private var lastKnownSurfaceSyncEnabled: Bool?
    /// Keep CarPlay/Live Activity mirroring within the phone screen's ~150 ms live-text cadence.
    private static let carPlaySurfaceSyncMinIntervalMs: Double = 120

    /// Single source of truth for the "CarPlay & Lock Screen Live Activity" toggle:
    /// it gates BOTH the Live Activity and the CarPlay widget sync.
    nonisolated static func shouldSyncCarPlaySurfaces(carPlayLiveActivityEnabled: Bool) -> Bool {
        carPlayLiveActivityEnabled
    }

    init(
        liveActivity: LiveActivityController? = nil,
        carPlayWidgetSync: CarPlayWidgetSyncController? = nil,
        audioRoute: AudioRouteController,
        sessionConnection: SessionConnectionStore,
        transcriptStage: TranscriptStageStore
    ) {
        self.liveActivity = liveActivity
        self.carPlayWidgetSync = carPlayWidgetSync
        self.audioRoute = audioRoute
        self.sessionConnection = sessionConnection
        self.transcriptStage = transcriptStage
    }

    func configure(
        settings: @escaping @MainActor () -> UserSettings,
        isPlayingLiveAudio: @escaping @MainActor () -> Bool
    ) {
        settingsProvider = settings
        isPlayingLiveAudioProvider = isPlayingLiveAudio
    }

    private var settings: UserSettings { settingsProvider() }

    // MARK: - Live Activity Enablement

    var isLiveActivityEnabled: Bool {
        liveActivity?.isEnabled ?? false
    }

    func configureLiveActivityEnabled(_ enabled: Bool) {
        lastKnownSurfaceSyncEnabled = enabled
        liveActivity?.isEnabled = enabled
    }

    func setLiveActivityEnabled(_ enabled: Bool) {
        let wasEnabled = lastKnownSurfaceSyncEnabled ?? liveActivity?.isEnabled ?? true
        lastKnownSurfaceSyncEnabled = enabled
        liveActivity?.isEnabled = enabled
        guard !enabled else { return }
        if wasEnabled {
            carPlaySyncTask?.cancel()
            carPlaySyncTask = nil
            liveActivity?.end()
            carPlayWidgetSync?.markSessionEnded(
                lastSnapshot: nil,
                previousTurn: transcriptStage.turns.last
            )
        }
    }

    func startLiveActivity() {
        liveActivity?.start(snapshot: currentSnapshot())
    }

    // MARK: - Snapshot Building & History Cache

    func carPlayHistoryTurns() -> [ConversationTurn] {
        let revision = transcriptStage.turnsRevision
        if cachedCarPlayHistoryRevision != revision {
            cachedCarPlayHistorySlice = Array(transcriptStage.turns.suffix(KhuuCarPlayContentBuilder.historyLimit))
            cachedCarPlayHistoryRevision = revision
        }
        return cachedCarPlayHistorySlice
    }

    func currentSnapshot() -> CarPlaySurfaceSnapshot {
        CarPlaySurfaceSnapshot.build(
            liveState: sessionConnection.liveState,
            isMicMuted: sessionConnection.isMicMuted,
            isPlayingLiveAudio: isPlayingLiveAudioProvider(),
            settings: settings,
            activeTurns: transcriptStage.activeTurns,
            turns: carPlayHistoryTurns(),
            committedTurnCount: transcriptStage.committedTurnCount,
            isCarAudio: audioRoute.isCarAudioRoute
                || audioRoute.isCarAudioAvailable
                || audioRoute.effectiveProfile == .carAudio,
            carPortName: audioRoute.carPortName
        )
    }

    func retryLiveActivityStartIfNeeded() {
        guard sessionConnection.isAutoLiveActive,
              Self.shouldSyncCarPlaySurfaces(carPlayLiveActivityEnabled: settings.carPlayLiveActivityEnabled) else { return }
        liveActivity?.retryStartIfNeeded(snapshot: currentSnapshot())
    }

    /// Pushes the exact latest snapshot to the Lock Screen / Dynamic Island when the app
    /// enters background, bypassing the foreground non-CarPlay ActivityKit IPC skip.
    func flushForBackground() {
        guard sessionConnection.isAutoLiveActive,
              Self.shouldSyncCarPlaySurfaces(carPlayLiveActivityEnabled: settings.carPlayLiveActivityEnabled) else { return }
        let snapshot = currentSnapshot()
        liveActivity?.flushForBackground(snapshot: snapshot)
    }

    private func previousCompletedTurn(excludingCurrent snapshot: CarPlaySurfaceSnapshot) -> ConversationTurn? {
        let turns = transcriptStage.turns
        if snapshot.isStreamingPartial {
            return turns.last
        }
        return turns.count >= 2 ? turns[turns.count - 2] : nil
    }

    // MARK: - Surface Activation & Debounced Sync

    func activateSurfaces() {
        carPlaySyncTask?.cancel()
        carPlaySyncTask = nil
        lastCarPlaySurfaceSyncMs = ProcessInfo.processInfo.systemUptime * 1000
        let snapshot = currentSnapshot()
        guard Self.shouldSyncCarPlaySurfaces(carPlayLiveActivityEnabled: settings.carPlayLiveActivityEnabled) else {
            syncAppBridge(snapshot: snapshot)
            return
        }
        let contentState = sharedContentState(for: snapshot)
        liveActivity?.start(snapshot: snapshot, contentState: contentState)
        carPlayWidgetSync?.sync(
            snapshot: snapshot,
            previousTurn: previousCompletedTurn(excludingCurrent: snapshot),
            isSessionActive: true,
            immediate: true,
            contentState: contentState
        )
        syncAppBridge(snapshot: snapshot)
    }

    private func performSurfaceSync(immediate: Bool) {
        let snapshot = currentSnapshot()
        guard Self.shouldSyncCarPlaySurfaces(carPlayLiveActivityEnabled: settings.carPlayLiveActivityEnabled) else {
            syncAppBridge(snapshot: snapshot)
            return
        }
        let contentState = sharedContentState(for: snapshot)
        liveActivity?.update(snapshot: snapshot, immediate: immediate, contentState: contentState)
        carPlayWidgetSync?.sync(
            snapshot: snapshot,
            previousTurn: previousCompletedTurn(excludingCurrent: snapshot),
            isSessionActive: true,
            immediate: immediate,
            contentState: contentState
        )
        syncAppBridge(snapshot: snapshot)
    }

    /// Builds the ActivityKit content state once per surface sync and shares it with
    /// both Live Activity and CarPlay Widget controllers (avoids duplicate sanitization).
    private func sharedContentState(
        for snapshot: CarPlaySurfaceSnapshot
    ) -> KhuuLiveActivityAttributes.ContentState? {
        guard Self.shouldSyncCarPlaySurfaces(carPlayLiveActivityEnabled: settings.carPlayLiveActivityEnabled),
              liveActivity != nil || carPlayWidgetSync != nil else { return nil }
        return LiveActivityController.makeContentState(from: snapshot)
    }

    func syncSurfaces(immediate: Bool) {
        guard sessionConnection.isAutoLiveActive else { return }
        let nowMs = ProcessInfo.processInfo.systemUptime * 1000
        if !immediate && nowMs - lastCarPlaySurfaceSyncMs < Self.carPlaySurfaceSyncMinIntervalMs {
            // Coalesce rapid streaming partial transcript updates so CarPlay/
            // LiveActivity snapshot construction cannot backlog the MainActor in long sessions,
            // while still tracking the phone screen text closely during a live turn.
            if carPlaySyncTask == nil {
                let delayMs = max(20, Int(Self.carPlaySurfaceSyncMinIntervalMs - (nowMs - lastCarPlaySurfaceSyncMs)))
                carPlaySyncTask = Task { @MainActor [weak self] in
                    try? await Task.sleep(for: .milliseconds(delayMs))
                    guard !Task.isCancelled, let self, self.sessionConnection.isAutoLiveActive else { return }
                    self.carPlaySyncTask = nil
                    self.lastCarPlaySurfaceSyncMs = ProcessInfo.processInfo.systemUptime * 1000
                    self.performSurfaceSync(immediate: false)
                }
            }
            return
        }
        carPlaySyncTask?.cancel()
        carPlaySyncTask = nil
        lastCarPlaySurfaceSyncMs = nowMs
        performSurfaceSync(immediate: immediate)
    }

    func syncAppBridge(snapshot: CarPlaySurfaceSnapshot? = nil) {
        let active = sessionConnection.isAutoLiveActive
        let resolvedSnapshot = snapshot ?? (active ? currentSnapshot() : nil)
        KhuuCarPlayAppBridge.shared.update(
            snapshot: resolvedSnapshot,
            recentTurns: carPlayHistoryTurns(),
            isSessionActive: active,
            turnsRevision: transcriptStage.turnsRevision
        )
    }

    func endSession(lastSnapshot: CarPlaySurfaceSnapshot, previousTurn: ConversationTurn?) {
        carPlaySyncTask?.cancel()
        carPlaySyncTask = nil
        liveActivity?.end()
        if Self.shouldSyncCarPlaySurfaces(carPlayLiveActivityEnabled: settings.carPlayLiveActivityEnabled) {
            carPlayWidgetSync?.markSessionEnded(
                lastSnapshot: lastSnapshot,
                previousTurn: previousTurn
            )
        }
    }
}
