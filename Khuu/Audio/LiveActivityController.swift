import ActivityKit
import Foundation
import os
#if canImport(UIKit)
import UIKit
#endif

/// VAD `.listening ↔ .speaking ↔ .translating` flicker is a soft status change, never a
/// structural bypass; only `.muted`, `.connecting`, `.reconnecting`, etc. remain significant.
private func statusBucketForActiveFlow(_ status: KhuuActivityLiveStatus) -> KhuuActivityLiveStatus {
    switch status {
    case .speaking, .translating:
        return .listening
    default:
        return status
    }
}

/// Pure throttling & deduplication gate preventing ActivityKit update budget exhaustion
/// during rapid streaming partial transcripts while letting state/turn transitions flush immediately.
public struct LiveActivityUpdateGate: Sendable {
    public var minPartialIntervalMs: Double
    private var lastSentState: KhuuLiveActivityAttributes.ContentState?
    private var lastSentAtMs: Double = 0

    public enum Decision: Sendable, Equatable {
        case skipDuplicate
        case sendNow
        case deferTrailing(delayMs: Double)
    }

    private static let minimumTrailingFlushDelayMs: Double = 120
    private static let longIntervalCharDeltaThresholdMs: Double = 1_500
    private static let longIntervalMinCharDelta = 28
    private static let shortIntervalMinCharDelta = 16

    public init(minPartialIntervalMs: Double = 1_200) {
        self.minPartialIntervalMs = max(100, minPartialIntervalMs)
    }

    public mutating func evaluate(
        state: KhuuLiveActivityAttributes.ContentState,
        immediate: Bool,
        allowTrailingFlush: Bool = false,
        nowMs: Double
    ) -> Decision {
        if lastSentState == state {
            return .skipDuplicate
        }
        guard let prev = lastSentState else {
            recordSent(state: state, nowMs: nowMs)
            return .sendNow
        }
        if immediate {
            recordSent(state: state, nowMs: nowMs)
            return .sendNow
        }
        // Collapse soft active-flow status bounces and playback-only flips: if nothing
        // meaningful changed after normalization, never burn an Activity.update().
        var normalizedPrev = prev
        normalizedPrev.status = statusBucketForActiveFlow(prev.status)
        normalizedPrev.isPlayingAudio = false
        var normalizedState = state
        normalizedState.status = statusBucketForActiveFlow(state.status)
        normalizedState.isPlayingAudio = false
        if normalizedPrev == normalizedState {
            return .skipDuplicate
        }
        // Phonetic enrichment arrives asynchronously *after* the finalized turn has already
        // been pushed, so a phonetic-only change is deliberately NOT structural: it is
        // throttled/coalesced instead of burning a second immediate ActivityKit update.
        let isFinalCommitOrTextChange =
            (prev.isStreamingPartial && !state.isStreamingPartial) ||
            (!state.isStreamingPartial && (
                prev.translatedText != state.translatedText ||
                prev.originalText != state.originalText
            ))
        let isStructuralChange =
            statusBucketForActiveFlow(prev.status) != statusBucketForActiveFlow(state.status) ||
            prev.turnSequence != state.turnSequence ||
            isFinalCommitOrTextChange ||
            prev.sourceLangRaw != state.sourceLangRaw ||
            prev.targetLangRaw != state.targetLangRaw ||
            prev.isVoiceOutputEnabled != state.isVoiceOutputEnabled ||
            prev.toneRaw != state.toneRaw ||
            prev.isCarAudio != state.isCarAudio ||
            prev.isGathering != state.isGathering
        if isStructuralChange {
            recordSent(state: state, nowMs: nowMs)
            return .sendNow
        }
        let isPhoneticOnlyChange =
            prev.phoneticText != state.phoneticText &&
            prev.originalText == state.originalText &&
            prev.translatedText == state.translatedText &&
            prev.isStreamingPartial == state.isStreamingPartial
        if isPhoneticOnlyChange {
            let elapsed = nowMs - lastSentAtMs
            if elapsed >= minPartialIntervalMs {
                recordSent(state: state, nowMs: nowMs)
                return .sendNow
            }
            return .deferTrailing(
                delayMs: max(Self.minimumTrailingFlushDelayMs, minPartialIntervalMs - elapsed)
            )
        }
        let elapsed = nowMs - lastSentAtMs
        let firstTranslatedAppearance = prev.translatedText.isEmpty && !state.translatedText.isEmpty
        if firstTranslatedAppearance {
            recordSent(state: state, nowMs: nowMs)
            return .sendNow
        }
        let charDelta = abs(state.originalText.count - prev.originalText.count)
            + abs(state.translatedText.count - prev.translatedText.count)
        let minCharDelta = minPartialIntervalMs >= Self.longIntervalCharDeltaThresholdMs
            ? Self.longIntervalMinCharDelta
            : Self.shortIntervalMinCharDelta
        if elapsed >= minPartialIntervalMs && (allowTrailingFlush || charDelta >= minCharDelta) {
            recordSent(state: state, nowMs: nowMs)
            return .sendNow
        }
        return .deferTrailing(
            delayMs: max(Self.minimumTrailingFlushDelayMs, minPartialIntervalMs - elapsed)
        )
    }

    private mutating func recordSent(
        state: KhuuLiveActivityAttributes.ContentState,
        nowMs: Double
    ) {
        lastSentState = state
        lastSentAtMs = nowMs
    }

    public mutating func reset() {
        lastSentState = nil
        lastSentAtMs = 0
    }
}

/// Capability/degraded-mode snapshot for local ActivityKit Live Activity cues.
///
/// Khuu only performs local ActivityKit updates (`pushType: nil`) and ships no
/// paid APNs/remote-push entitlement, so sideloaded/free-account builds stay in
/// `.localOnly` mode. When Live Activities are disabled by the system/user the
/// status degrades so callers can rely on foreground/background audio session
/// cues instead of issuing failing ActivityKit updates.
public struct LiveActivityCapabilityStatus: Sendable, Equatable {
    public enum DeliveryMode: String, Sendable, Equatable {
        case localOnly
        case unavailable
    }

    public let deliveryMode: DeliveryMode
    public let activitiesEnabled: Bool
    public let frequentPushesEnabled: Bool
    public let remotePushSupported: Bool
    public let isDegraded: Bool
    public let usesAudioSessionFallbackCues: Bool

    public init(
        deliveryMode: DeliveryMode,
        activitiesEnabled: Bool,
        frequentPushesEnabled: Bool,
        remotePushSupported: Bool = false,
        isDegraded: Bool,
        usesAudioSessionFallbackCues: Bool
    ) {
        self.deliveryMode = deliveryMode
        self.activitiesEnabled = activitiesEnabled
        self.frequentPushesEnabled = frequentPushesEnabled
        self.remotePushSupported = remotePushSupported
        self.isDegraded = isDegraded
        self.usesAudioSessionFallbackCues = usesAudioSessionFallbackCues
    }
}

/// Manages the ActivityKit Live Activity that mirrors Khuu onto the iOS 26 CarPlay Dashboard,
/// Lock Screen, StandBy, and Dynamic Island — without restricted CarPlay entitlements or App Groups.
@MainActor
public final class LiveActivityController {
    nonisolated public static let staleIntervalSeconds: TimeInterval = 240
    nonisolated public static let mutedStaleIntervalSeconds: TimeInterval = 600
    /// Remote ActivityKit push is intentionally unsupported (`pushType: nil`).
    nonisolated public static let supportsRemotePushUpdates: Bool = false
    nonisolated private static let heartbeatIntervalSeconds: TimeInterval = 120
    nonisolated private static let carOrBackgroundUpdateCadenceMs: TimeInterval = 1_800
    nonisolated private static let foregroundNonCarUpdateCadenceMs: TimeInterval = 2_000
    nonisolated private static let speakerNameMaxBytes = 64
    nonisolated private static let originalTextMaxBytes = 600
    nonisolated private static let translatedTextMaxBytes = 900
    nonisolated private static let phoneticTextMaxBytes = 420
    nonisolated private static let toneLabelMaxBytes = 32
    nonisolated private static let logger = Logger(subsystem: "ee.personal.khuu", category: "LiveActivityController")

    public var isEnabled: Bool = true

    private var activeActivityId: String?
    private var isStarting: Bool = false
    private var startGeneration: Int = 0
    private var pendingStartSnapshot: CarPlaySurfaceSnapshot?
    private var lastSubmittedState: KhuuLiveActivityAttributes.ContentState?
    private var lastSubmittedAtMs: Double = 0
    private var updateGate = LiveActivityUpdateGate(minPartialIntervalMs: 1_200)
    private var pendingTrailingState: KhuuLiveActivityAttributes.ContentState?
    private var trailingTask: Task<Void, Never>?
    private var pendingUpdate: (activityId: String, state: KhuuLiveActivityAttributes.ContentState, staleDate: Date)?
    private var isUpdatePumpScheduled: Bool = false
    private var heartbeatTask: Task<Void, Never>?
    private var stateObserverTask: Task<Void, Never>?
    private var commandQueueTask: Task<Void, Never>?
    private var suppressedByUserDismissal: Bool = false
    private var needsForegroundStartRetry: Bool = false
    private var cachedActivitiesEnabled: Bool?
    private var updatesSentForCurrentActivity: Int = 0

    // MARK: - Headless CI Test Seams

    internal var activitiesEnabledProviderForTesting: (@Sendable () -> Bool)?
    internal var frequentPushesEnabledProviderForTesting: (@Sendable () -> Bool)?
    internal var isAppInForegroundProviderForTesting: (@Sendable () -> Bool)?
    internal var onUpdateSentForTesting: (@MainActor (KhuuLiveActivityAttributes.ContentState, Date) -> Void)?

    internal var hasPendingTrailingFlushForTesting: Bool {
        trailingTask != nil || pendingTrailingState != nil
    }

    internal var hasActiveHeartbeatForTesting: Bool {
        heartbeatTask != nil
    }

    internal var currentMinPartialIntervalMsForTesting: Double {
        updateGate.minPartialIntervalMs
    }

    internal static let foregroundRotationUpdateThreshold = 180

    internal var updatesSentForCurrentActivityForTesting: Int {
        updatesSentForCurrentActivity
    }

    internal func seedActiveActivityForTesting(
        id: String,
        initialState: KhuuLiveActivityAttributes.ContentState,
        nowMs: Double = ProcessInfo.processInfo.systemUptime * 1000.0
    ) {
        resetCapabilityCache()
        activeActivityId = id
        lastSubmittedState = initialState
        lastSubmittedAtMs = nowMs
        updatesSentForCurrentActivity = 0
        updateGate.reset()
        _ = updateGate.evaluate(state: initialState, immediate: true, nowMs: nowMs)
    }

    public init() {
        KhuuLiveActivityActionBus.shared.onUnhandledAction = { [weak self] _ in
            guard let self else {
                await KhuuLiveActivityActionBus.endOrphanedActivities()
                return
            }
            await self.handleUnhandledIntentCleanup()
        }
    }

    nonisolated public static func staleInterval(for state: KhuuLiveActivityAttributes.ContentState) -> TimeInterval {
        state.status == .muted ? mutedStaleIntervalSeconds : staleIntervalSeconds
    }

    private func activitiesEnabled() -> Bool {
        activitiesEnabledProviderForTesting?() ?? ActivityAuthorizationInfo().areActivitiesEnabled
    }

    private func frequentPushesEnabled() -> Bool {
        frequentPushesEnabledProviderForTesting?() ?? ActivityAuthorizationInfo().frequentPushesEnabled
    }

    private func resetCapabilityCache() {
        cachedActivitiesEnabled = nil
    }

    /// Uses test providers directly; for production, caches the system capability query
    /// for the active session instead of hitting ActivityAuthorizationInfo on every update.
    private func resolvedActivitiesEnabled() -> Bool {
        if let provider = activitiesEnabledProviderForTesting { return provider() }
        if let cached = cachedActivitiesEnabled { return cached }
        let value = activitiesEnabled()
        cachedActivitiesEnabled = value
        return value
    }

    /// Current capability/degraded-mode status for local Live Activity cues.
    public var capabilityStatus: LiveActivityCapabilityStatus {
        let activities = activitiesEnabled()
        let frequent = frequentPushesEnabled()
        return LiveActivityCapabilityStatus(
            deliveryMode: activities ? .localOnly : .unavailable,
            activitiesEnabled: activities,
            frequentPushesEnabled: frequent,
            remotePushSupported: Self.supportsRemotePushUpdates,
            isDegraded: !activities,
            usesAudioSessionFallbackCues: !activities
        )
    }

    /// True when Live Activities cannot be presented (e.g. disabled by the
    /// system/user); callers should keep foreground/background audio session
    /// cues working without expecting ActivityKit updates.
    public var isDegradedMode: Bool {
        !activitiesEnabled()
    }

    /// Local ActivityKit updates (`pushType: nil`) are not governed by APNs
    /// `frequentPushesEnabled`, so sideloaded builds keep the local CarPlay cadence.
    private func refreshUpdateGateCadence(isCarAudio: Bool, isForeground: Bool) {
        updateGate.minPartialIntervalMs = (isCarAudio || !isForeground)
            ? Self.carOrBackgroundUpdateCadenceMs
            : Self.foregroundNonCarUpdateCadenceMs
    }

    private func isAppInForeground() -> Bool {
        if let provider = isAppInForegroundProviderForTesting {
            return provider()
        }
        #if canImport(UIKit)
        return UIApplication.shared.applicationState == .active
        #else
        return false
        #endif
    }

    /// Read-only foreground significance probe. While the user is looking at the Khuu app
    /// in the foreground outside CarPlay, the Lock Screen/Dynamic Island is not visible, so
    /// skip active-flow status bounces, `isPlayingAudio` flips, streaming partial jitter, and
    /// routine finalized-turn text churn. Only structural lifecycle/config changes
    /// (mute/reconnect/error status, language/tone/voice/car/gathering) trigger immediate
    /// foreground ActivityKit IPC; background and CarPlay updates still flow, and
    /// `flushForBackground(snapshot:)` pushes the latest turn when the app leaves foreground.
    private func isForegroundNonCarSignificantChange(
        to state: KhuuLiveActivityAttributes.ContentState
    ) -> Bool {
        guard let prev = lastSubmittedState else { return true }
        if statusBucketForActiveFlow(prev.status) != statusBucketForActiveFlow(state.status) {
            return true
        }
        if prev.sourceLangRaw != state.sourceLangRaw
            || prev.targetLangRaw != state.targetLangRaw
            || prev.isVoiceOutputEnabled != state.isVoiceOutputEnabled
            || prev.toneRaw != state.toneRaw
            || prev.isCarAudio != state.isCarAudio
            || prev.isGathering != state.isGathering {
            return true
        }
        return false
    }

    nonisolated private static func sanitizeActivityText(_ raw: String, maxBytes: Int) -> String {
        guard maxBytes > 0 else { return "" }
        var cleaned = ""
        cleaned.reserveCapacity(min(raw.count, maxBytes))
        for scalar in raw.unicodeScalars {
            let v = scalar.value
            if v < 0x20 || v == 0x7F || (v >= 0x80 && v <= 0x9F) {
                if !cleaned.hasSuffix(" ") { cleaned.append(" ") }
            } else {
                cleaned.unicodeScalars.append(scalar)
            }
        }
        let collapsed = cleaned.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
        guard collapsed.utf8.count > maxBytes else { return collapsed }
        var out = ""
        var used = 0
        for ch in collapsed {
            let len = ch.utf8.count
            if used + len > maxBytes { break }
            out.append(ch)
            used += len
        }
        return out
    }

    nonisolated public static func makeContentState(from snapshot: CarPlaySurfaceSnapshot) -> KhuuLiveActivityAttributes.ContentState {
        let mappedStatus: KhuuActivityLiveStatus
        if snapshot.isMuted {
            mappedStatus = .muted
        } else {
            switch snapshot.status {
            case .connecting: mappedStatus = .connecting
            case .reconnecting: mappedStatus = .reconnecting
            case .speaking: mappedStatus = .speaking
            case .translating: mappedStatus = .translating
            case .muted: mappedStatus = .muted
            case .listening, .idle: mappedStatus = .listening
            }
        }

        return KhuuLiveActivityAttributes.ContentState(
            status: mappedStatus,
            sourceLangRaw: snapshot.sourceLang.rawValue,
            targetLangRaw: snapshot.targetLang.rawValue,
            partnerLangRaw: snapshot.partnerLang.rawValue,
            speakerName: Self.sanitizeActivityText(snapshot.speakerName, maxBytes: Self.speakerNameMaxBytes),
            originalText: Self.sanitizeActivityText(snapshot.originalText, maxBytes: Self.originalTextMaxBytes),
            translatedText: Self.sanitizeActivityText(
                snapshot.translatedText,
                maxBytes: Self.translatedTextMaxBytes
            ),
            phoneticText: Self.sanitizeActivityText(snapshot.phoneticText, maxBytes: Self.phoneticTextMaxBytes),
            toneLabel: Self.sanitizeActivityText(snapshot.toneDisplayLabel, maxBytes: Self.toneLabelMaxBytes),
            toneRaw: snapshot.tone.rawValue,
            isGathering: snapshot.isGathering,
            isCarAudio: snapshot.isCarAudio,
            isVoiceOutputEnabled: snapshot.isVoiceOutputEnabled,
            isPlayingAudio: snapshot.isPlayingAudio,
            isStreamingPartial: snapshot.isStreamingPartial,
            turnSequence: snapshot.turnSequence
        )
    }

    private func sendStateNow(
        _ state: KhuuLiveActivityAttributes.ContentState,
        activityId: String,
        nowMs: Double
    ) {
        updatesSentForCurrentActivity += 1
        lastSubmittedState = state
        lastSubmittedAtMs = nowMs
        let staleDate = Date().addingTimeInterval(Self.staleInterval(for: state))
        if let observer = onUpdateSentForTesting {
            observer(state, staleDate)
            return
        }
        pendingUpdate = (activityId: activityId, state: state, staleDate: staleDate)
        guard !isUpdatePumpScheduled else { return }
        isUpdatePumpScheduled = true
        enqueueActivityCommand { [weak self] in
            guard let self else { return }
            await self.runStateUpdatePump()
        }
    }

    /// Rotates to a fresh Activity before the current one approaches chronod's ~240-update
    /// per-Activity ceiling. Only ever runs in the foreground because ActivityKit rejects
    /// `Activity.request` from the background.
    @discardableResult
    private func rotateActivityForForegroundBudget(
        snapshot: CarPlaySurfaceSnapshot,
        state: KhuuLiveActivityAttributes.ContentState
    ) -> Bool {
        guard isEnabled,
              resolvedActivitiesEnabled(),
              isAppInForeground(),
              !state.isStreamingPartial,
              !isStarting,
              activeActivityId != nil,
              updatesSentForCurrentActivity >= Self.foregroundRotationUpdateThreshold else {
            return false
        }
        updatesSentForCurrentActivity = 0
        if onUpdateSentForTesting != nil {
            // Headless test seam: reset rotation bookkeeping without touching ActivityKit.
            lastSubmittedState = state
            lastSubmittedAtMs = ProcessInfo.processInfo.systemUptime * 1000.0
            return true
        }
        end(finalSnapshot: nil)
        start(snapshot: snapshot, contentState: state)
        return true
    }

    /// Drains only the newest pending state on the serialized ActivityKit command chain.
    /// If ActivityKit delivers updates more slowly than the phone updates text, intermediate
    /// transcript snapshots are dropped instead of queuing stale frames behind a slow update.
    private func runStateUpdatePump() async {
        while let next = takePendingUpdate() {
            await Self.updateActivityById(next.activityId, state: next.state, staleDate: next.staleDate)
        }
    }

    private func takePendingUpdate() -> (activityId: String, state: KhuuLiveActivityAttributes.ContentState, staleDate: Date)? {
        if let pending = pendingUpdate {
            pendingUpdate = nil
            return pending
        }
        isUpdatePumpScheduled = false
        return nil
    }

    private func scheduleTrailingStateFlush(
        state: KhuuLiveActivityAttributes.ContentState,
        activityId: String,
        delayMs: Double
    ) {
        pendingTrailingState = state
        guard trailingTask == nil else { return }
        trailingTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(Int(delayMs)))
            guard !Task.isCancelled, let self else { return }
            self.trailingTask = nil
            guard let flushed = self.pendingTrailingState, self.activeActivityId == activityId else { return }
            self.pendingTrailingState = nil
            if self.isAppInForeground(),
               !flushed.isCarAudio,
               !self.isForegroundNonCarSignificantChange(to: flushed) {
                return
            }
            let flushNow = ProcessInfo.processInfo.systemUptime * 1000.0
            switch self.updateGate.evaluate(
                state: flushed,
                immediate: false,
                allowTrailingFlush: true,
                nowMs: flushNow
            ) {
            case .sendNow:
                self.sendStateNow(flushed, activityId: activityId, nowMs: flushNow)
            case .deferTrailing(let nextDelayMs):
                self.scheduleTrailingStateFlush(
                    state: flushed,
                    activityId: activityId,
                    delayMs: nextDelayMs
                )
            case .skipDuplicate:
                break
            }
        }
    }

    private func enqueueActivityCommand(_ operation: @escaping @Sendable () async -> Void) {
        let previous = commandQueueTask
        commandQueueTask = Task {
            await previous?.value
            guard !Task.isCancelled else { return }
            await operation()
        }
    }

    public func cleanupOrphanedActivities() {
        enqueueActivityCommand {
            await Self.endAllActivitiesOnBackground(finalState: nil)
        }
    }

    /// Runs on the serialized ActivityKit command chain so an orphan cleanup can never race
    /// a newly requested activity. Skips cleanup if the controller lifecycle advanced since
    /// the intent was dispatched, and always preserves the currently tracked activity.
    private func handleUnhandledIntentCleanup() async {
        let expectedGeneration = startGeneration
        enqueueActivityCommand { [weak self] in
            guard let self else { return }
            let snapshot: (shouldRun: Bool, keepId: String?) = await MainActor.run {
                guard self.startGeneration == expectedGeneration, !self.isStarting else {
                    return (false, nil)
                }
                return (true, self.activeActivityId)
            }
            guard snapshot.shouldRun else { return }
            await Self.endOrphanedActivities(keeping: snapshot.keepId)
        }
    }

    /// Best-effort synchronous-state cleanup for `UIApplication.willTerminateNotification`:
    /// clears local state immediately and launches a direct ActivityKit teardown without
    /// waiting behind prior queued commands.
    public func endForAppTermination() {
        resetEndedSessionState(cancelQueuedCommands: true)
        Task {
            await Self.endAllActivitiesOnBackground(finalState: nil)
        }
    }

    private func resetEndedSessionState(cancelQueuedCommands: Bool) {
        startGeneration += 1
        isStarting = false
        suppressedByUserDismissal = false
        needsForegroundStartRetry = false
        pendingStartSnapshot = nil
        lastSubmittedState = nil
        lastSubmittedAtMs = 0
        updatesSentForCurrentActivity = 0
        trailingTask?.cancel()
        trailingTask = nil
        pendingTrailingState = nil
        pendingUpdate = nil
        heartbeatTask?.cancel()
        heartbeatTask = nil
        stateObserverTask?.cancel()
        stateObserverTask = nil
        if cancelQueuedCommands {
            commandQueueTask?.cancel()
            commandQueueTask = nil
            isUpdatePumpScheduled = false
        }
        updateGate.reset()
        activeActivityId = nil
    }

    public func start(
        snapshot: CarPlaySurfaceSnapshot,
        contentState: KhuuLiveActivityAttributes.ContentState? = nil
    ) {
        guard isEnabled else { return }
        resetCapabilityCache()
        guard resolvedActivitiesEnabled() else {
            pendingStartSnapshot = nil
            needsForegroundStartRetry = false
            return
        }

        suppressedByUserDismissal = false
        needsForegroundStartRetry = false
        let initialState = contentState ?? Self.makeContentState(from: snapshot)
        refreshUpdateGateCadence(
            isCarAudio: initialState.isCarAudio,
            isForeground: isAppInForeground()
        )

        if isStarting {
            pendingStartSnapshot = snapshot
            return
        }

        trailingTask?.cancel()
        trailingTask = nil
        pendingTrailingState = nil
        pendingStartSnapshot = nil
        pendingUpdate = nil
        updatesSentForCurrentActivity = 0
        updateGate.reset()

        let nowMs = ProcessInfo.processInfo.systemUptime * 1000.0
        _ = updateGate.evaluate(state: initialState, immediate: true, nowMs: nowMs)
        lastSubmittedState = initialState
        lastSubmittedAtMs = nowMs

        if let existingId = activeActivityId {
            sendStateNow(initialState, activityId: existingId, nowMs: nowMs)
            startStaleHeartbeat(activityId: existingId)
            return
        }

        isStarting = true
        startGeneration += 1
        let expectedGen = startGeneration
        let staleDate = Date().addingTimeInterval(Self.staleInterval(for: initialState))

        enqueueActivityCommand { [weak self] in
            await Self.endAllActivitiesOnBackground(finalState: nil)
            let shouldRequest = await MainActor.run { [weak self] () -> Bool in
                guard let self else { return false }
                guard self.startGeneration == expectedGen else {
                    // A newer start/end owns `isStarting` now — never clobber it.
                    return false
                }
                guard self.isEnabled else {
                    self.isStarting = false
                    return false
                }
                return true
            }
            guard shouldRequest else { return }

            let requestedId = Self.requestActivitySync(initialState: initialState, staleDate: staleDate)
            let shouldEndImmediately = await MainActor.run { [weak self] () -> Bool in
                guard let self else { return requestedId != nil }
                guard self.startGeneration == expectedGen else {
                    // Superseded while Activity.request ran — do not touch newer `isStarting`, clean up requestedId.
                    return requestedId != nil
                }
                self.isStarting = false
                guard self.isEnabled else {
                    return requestedId != nil
                }
                if let requestedId {
                    self.activeActivityId = requestedId
                    self.startStateObserver(for: requestedId)
                    self.startStaleHeartbeat(activityId: requestedId)
                    if let pending = self.pendingStartSnapshot {
                        self.pendingStartSnapshot = nil
                        self.update(snapshot: pending, immediate: true, contentState: nil)
                    }
                } else {
                    // Prevent repeated Activity.request spam (e.g. if app is backgrounded).
                    self.needsForegroundStartRetry = true
                    self.pendingStartSnapshot = nil
                }
                return false
            }

            if shouldEndImmediately, let requestedId {
                await Self.endActivityById(requestedId, finalState: nil)
            }
        }
    }

    public func update(
        snapshot: CarPlaySurfaceSnapshot,
        immediate: Bool = false,
        contentState: KhuuLiveActivityAttributes.ContentState? = nil
    ) {
        guard isEnabled else {
            if activeActivityId != nil || isStarting {
                end(finalSnapshot: snapshot)
            }
            return
        }
        guard resolvedActivitiesEnabled() else {
            trailingTask?.cancel()
            trailingTask = nil
            pendingTrailingState = nil
            pendingStartSnapshot = nil
            return
        }

        if isStarting {
            pendingStartSnapshot = snapshot
            return
        }

        let nextState = contentState ?? Self.makeContentState(from: snapshot)
        refreshUpdateGateCadence(
            isCarAudio: nextState.isCarAudio,
            isForeground: isAppInForeground()
        )
        guard let activityId = activeActivityId else {
            if !suppressedByUserDismissal && !needsForegroundStartRetry {
                start(snapshot: snapshot, contentState: nextState)
            }
            return
        }

        // Foreground non-CarPlay active-flow flips, streaming partials, and routine finalized
        // turn text churn ActivityKit IPC (and watchdog errors) without the user seeing them;
        // skip unless the state is structurally significant (mute/reconnect/error, config) or
        // explicit immediate. Background and CarPlay updates are unaffected.
        if isAppInForeground(),
           !nextState.isCarAudio,
           !immediate,
           !isForegroundNonCarSignificantChange(to: nextState) {
            trailingTask?.cancel()
            trailingTask = nil
            pendingTrailingState = nil
            return
        }
        let nowMs = ProcessInfo.processInfo.systemUptime * 1000.0
        switch updateGate.evaluate(state: nextState, immediate: immediate, nowMs: nowMs) {
        case .skipDuplicate:
            trailingTask?.cancel()
            trailingTask = nil
            pendingTrailingState = nil
            return
        case .sendNow:
            trailingTask?.cancel()
            trailingTask = nil
            pendingTrailingState = nil
            if rotateActivityForForegroundBudget(snapshot: snapshot, state: nextState) {
                return
            }
            sendStateNow(nextState, activityId: activityId, nowMs: nowMs)
        case .deferTrailing(let delayMs):
            scheduleTrailingStateFlush(state: nextState, activityId: activityId, delayMs: delayMs)
        }
    }

    /// Immediately pushes the latest snapshot to the Lock Screen / Dynamic Island when the
    /// app leaves the foreground so the user sees the exact latest turn right away.
    public func flushForBackground(snapshot: CarPlaySurfaceSnapshot) {
        guard activeActivityId != nil, isEnabled else { return }
        update(snapshot: snapshot, immediate: true)
    }

    /// Re-attempts a background-blocked `Activity.request` once the app becomes active again.
    public func retryStartIfNeeded(snapshot: CarPlaySurfaceSnapshot) {
        resetCapabilityCache()
        guard isEnabled,
              resolvedActivitiesEnabled(),
              activeActivityId == nil,
              !isStarting,
              needsForegroundStartRetry,
              !suppressedByUserDismissal else { return }
        needsForegroundStartRetry = false
        start(snapshot: snapshot)
    }

    public func end(finalSnapshot: CarPlaySurfaceSnapshot? = nil) {
        resetEndedSessionState(cancelQueuedCommands: false)
        let finalState = finalSnapshot.map { Self.makeContentState(from: $0) }
        enqueueActivityCommand {
            await Self.endAllActivitiesOnBackground(finalState: finalState)
        }
    }

    // MARK: - Heartbeat & Lock Screen Dismissal Observation

    private func startStaleHeartbeat(activityId: String) {
        heartbeatTask?.cancel()
        heartbeatTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(Self.heartbeatIntervalSeconds))
                guard !Task.isCancelled, let self else { return }
                guard self.isEnabled,
                      self.resolvedActivitiesEnabled(),
                      self.activeActivityId == activityId,
                      let state = self.lastSubmittedState else {
                    return
                }
                guard !self.isUpdatePumpScheduled else { continue }
                let nowMs = ProcessInfo.processInfo.systemUptime * 1000.0
                guard nowMs - self.lastSubmittedAtMs >= Self.heartbeatIntervalSeconds * 1000.0 * 0.8 else {
                    continue
                }
                self.sendStateNow(state, activityId: activityId, nowMs: nowMs)
            }
        }
    }

    private func startStateObserver(for activityId: String) {
        stateObserverTask?.cancel()
        stateObserverTask = Task { [weak self] in
            await Self.observeActivityDismissal(id: activityId) { [weak self] in
                Task { @MainActor [weak self] in
                    guard let self, self.activeActivityId == activityId else { return }
                    self.activeActivityId = nil
                    self.suppressedByUserDismissal = true
                    self.needsForegroundStartRetry = false
                    self.updatesSentForCurrentActivity = 0
                    self.heartbeatTask?.cancel()
                    self.heartbeatTask = nil
                    self.trailingTask?.cancel()
                    self.trailingTask = nil
                    self.pendingTrailingState = nil
                }
            }
        }
    }

    // MARK: - Swift 6 Isolation-Safe ActivityKit Helpers

    private nonisolated static func requestActivitySync(
        initialState: KhuuLiveActivityAttributes.ContentState,
        staleDate: Date
    ) -> String? {
        let attributes = KhuuLiveActivityAttributes()
        let content = ActivityContent(state: initialState, staleDate: staleDate)
        do {
            // Local-only ActivityKit update stream; no remote push token is requested,
            // so no paid APNs capability is required for sideloaded/free-account builds.
            let activity = try Activity<KhuuLiveActivityAttributes>.request(
                attributes: attributes,
                content: content,
                pushType: nil
            )
            return activity.id
        } catch {
            logger.warning("Activity.request failed: \(error.localizedDescription, privacy: .public)")
            return nil
        }
    }

    private nonisolated static func updateActivityById(
        _ id: String,
        state: KhuuLiveActivityAttributes.ContentState,
        staleDate: Date
    ) async {
        guard let activity = Activity<KhuuLiveActivityAttributes>.activities.first(where: { $0.id == id }) else {
            return
        }
        await activity.update(ActivityContent(state: state, staleDate: staleDate))
    }

    private nonisolated static func endActivityById(
        _ id: String,
        finalState: KhuuLiveActivityAttributes.ContentState?
    ) async {
        guard let activity = Activity<KhuuLiveActivityAttributes>.activities.first(where: { $0.id == id }) else {
            return
        }
        let content = finalState.map { ActivityContent(state: $0, staleDate: nil) }
        await activity.end(content, dismissalPolicy: .immediate)
    }

    private nonisolated static func endAllActivitiesOnBackground(
        finalState: KhuuLiveActivityAttributes.ContentState?
    ) async {
        let activities = Activity<KhuuLiveActivityAttributes>.activities
        for activity in activities {
            let content = finalState.map { ActivityContent(state: $0, staleDate: nil) }
            await activity.end(content, dismissalPolicy: .immediate)
        }
    }

    private nonisolated static func endOrphanedActivities(keeping activityId: String?) async {
        for activity in Activity<KhuuLiveActivityAttributes>.activities where activity.id != activityId {
            await activity.end(nil, dismissalPolicy: .immediate)
        }
    }

    private nonisolated static func observeActivityDismissal(
        id: String,
        onEnded: @escaping @Sendable () -> Void
    ) async {
        guard let activity = Activity<KhuuLiveActivityAttributes>.activities.first(where: { $0.id == id }) else {
            return
        }
        for await state in activity.activityStateUpdates {
            if Task.isCancelled { return }
            switch state {
            case .dismissed, .ended:
                onEnded()
                return
            case .active, .stale, .pending:
                continue
            @unknown default:
                continue
            }
        }
    }
}
