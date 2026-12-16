import ActivityKit
import Foundation

/// Pure throttling & deduplication gate preventing ActivityKit update budget exhaustion
/// during rapid streaming partial transcripts while letting state/turn transitions flush immediately.
public struct LiveActivityUpdateGate: Sendable {
    public let minPartialIntervalMs: Double
    private var lastSentState: KhuuLiveActivityAttributes.ContentState?
    private var lastSentAtMs: Double = 0

    public enum Decision: Sendable, Equatable {
        case skipDuplicate
        case sendNow
        case deferTrailing(delayMs: Double)
    }

    public init(minPartialIntervalMs: Double = 450) {
        self.minPartialIntervalMs = max(100, minPartialIntervalMs)
    }

    public mutating func evaluate(
        state: KhuuLiveActivityAttributes.ContentState,
        immediate: Bool,
        nowMs: Double
    ) -> Decision {
        if lastSentState == state {
            return .skipDuplicate
        }
        let elapsed = nowMs - lastSentAtMs
        if immediate || !state.isStreamingPartial || lastSentState == nil || elapsed >= minPartialIntervalMs {
            lastSentState = state
            lastSentAtMs = nowMs
            return .sendNow
        }
        return .deferTrailing(delayMs: max(40, minPartialIntervalMs - elapsed))
    }

    public mutating func reset() {
        lastSentState = nil
        lastSentAtMs = 0
    }
}

/// Manages the ActivityKit Live Activity that mirrors Khuu onto the iOS 26 CarPlay Dashboard,
/// Lock Screen, StandBy, and Dynamic Island — without restricted CarPlay entitlements or App Groups.
@MainActor
public final class LiveActivityController {
    public var isEnabled: Bool = true

    private var activeActivityId: String?
    private var isStarting: Bool = false
    private var startGeneration: Int = 0
    private var pendingStartSnapshot: CarPlaySurfaceSnapshot?
    private var updateGate = LiveActivityUpdateGate(minPartialIntervalMs: 450)
    private var pendingTrailingState: KhuuLiveActivityAttributes.ContentState?
    private var trailingTask: Task<Void, Never>?

    public init() {}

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
            speakerName: snapshot.speakerName,
            originalText: snapshot.originalText,
            translatedText: snapshot.translatedText,
            phoneticText: snapshot.phoneticText,
            toneLabel: snapshot.toneDisplayLabel,
            toneRaw: snapshot.tone.rawValue,
            isGathering: snapshot.isGathering,
            isCarAudio: snapshot.isCarAudio,
            isVoiceOutputEnabled: snapshot.isVoiceOutputEnabled,
            isPlayingAudio: snapshot.isPlayingAudio,
            isStreamingPartial: snapshot.isStreamingPartial,
            turnSequence: snapshot.turnSequence
        )
    }

    public func cleanupOrphanedActivities() {
        Task {
            await Self.endAllActivitiesOnBackground(finalState: nil)
        }
    }

    public func start(snapshot: CarPlaySurfaceSnapshot) {
        guard isEnabled else { return }
        guard ActivityAuthorizationInfo().areActivitiesEnabled else { return }

        if isStarting {
            pendingStartSnapshot = snapshot
            return
        }

        trailingTask?.cancel()
        trailingTask = nil
        pendingTrailingState = nil
        pendingStartSnapshot = nil
        updateGate.reset()

        let initialState = Self.makeContentState(from: snapshot)
        let nowMs = Date().timeIntervalSince1970 * 1000
        _ = updateGate.evaluate(state: initialState, immediate: true, nowMs: nowMs)

        if let existingId = activeActivityId {
            Task {
                await Self.updateActivityById(existingId, state: initialState)
            }
            return
        }

        isStarting = true
        startGeneration += 1
        let expectedGen = startGeneration
        Task { @MainActor [weak self] in
            await Self.endAllActivitiesOnBackground(finalState: nil)
            guard let self, self.startGeneration == expectedGen, self.isEnabled else {
                self?.isStarting = false
                return
            }
            let requestedId = Self.requestActivitySync(initialState: initialState)
            self.isStarting = false
            guard self.startGeneration == expectedGen, self.isEnabled else {
                if let requestedId {
                    await Self.endActivityById(requestedId, finalState: nil)
                }
                return
            }
            self.activeActivityId = requestedId
            if let pending = self.pendingStartSnapshot {
                self.pendingStartSnapshot = nil
                self.update(snapshot: pending, immediate: true)
            }
        }
    }

    public func update(snapshot: CarPlaySurfaceSnapshot, immediate: Bool = false) {
        guard isEnabled else {
            if activeActivityId != nil || isStarting {
                end(finalSnapshot: snapshot)
            }
            return
        }
        guard ActivityAuthorizationInfo().areActivitiesEnabled else { return }

        if isStarting {
            pendingStartSnapshot = snapshot
            return
        }

        let nextState = Self.makeContentState(from: snapshot)
        guard let activityId = activeActivityId else {
            start(snapshot: snapshot)
            return
        }

        let nowMs = Date().timeIntervalSince1970 * 1000
        switch updateGate.evaluate(state: nextState, immediate: immediate, nowMs: nowMs) {
        case .skipDuplicate:
            return
        case .sendNow:
            trailingTask?.cancel()
            trailingTask = nil
            pendingTrailingState = nil
            Task {
                await Self.updateActivityById(activityId, state: nextState)
            }
        case .deferTrailing(let delayMs):
            pendingTrailingState = nextState
            guard trailingTask == nil else { return }
            trailingTask = Task { @MainActor [weak self] in
                try? await Task.sleep(for: .milliseconds(Int(delayMs)))
                guard !Task.isCancelled, let self else { return }
                self.trailingTask = nil
                guard let flushed = self.pendingTrailingState, let id = self.activeActivityId else { return }
                self.pendingTrailingState = nil
                let flushNow = Date().timeIntervalSince1970 * 1000
                _ = self.updateGate.evaluate(state: flushed, immediate: true, nowMs: flushNow)
                await Self.updateActivityById(id, state: flushed)
            }
        }
    }

    public func end(finalSnapshot: CarPlaySurfaceSnapshot? = nil) {
        startGeneration += 1
        isStarting = false
        pendingStartSnapshot = nil
        trailingTask?.cancel()
        trailingTask = nil
        pendingTrailingState = nil
        updateGate.reset()

        let finalState = finalSnapshot.map { Self.makeContentState(from: $0) }
        activeActivityId = nil
        Task {
            await Self.endAllActivitiesOnBackground(finalState: finalState)
        }
    }

    // MARK: - Swift 6 Isolation-Safe ActivityKit Helpers

    private nonisolated static func requestActivitySync(
        initialState: KhuuLiveActivityAttributes.ContentState
    ) -> String? {
        let attributes = KhuuLiveActivityAttributes()
        let content = ActivityContent(state: initialState, staleDate: nil)
        do {
            let activity = try Activity<KhuuLiveActivityAttributes>.request(
                attributes: attributes,
                content: content,
                pushType: nil
            )
            return activity.id
        } catch {
            return nil
        }
    }

    private nonisolated static func updateActivityById(
        _ id: String,
        state: KhuuLiveActivityAttributes.ContentState
    ) async {
        guard let activity = Activity<KhuuLiveActivityAttributes>.activities.first(where: { $0.id == id }) else {
            return
        }
        await activity.update(ActivityContent(state: state, staleDate: nil))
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
}
