import Foundation
import KhuuCore
import WidgetKit
import os

// MARK: - Reload Gate

/// Pure, testable rate limiter for CarPlay widget timeline reloads.
/// Completely ignores VAD `.listening ↔ .speaking` flicker and `isPlayingAudio` flips,
/// and throttles streaming partial updates behind `minPartialReloadIntervalMs`.
public struct CarPlayWidgetReloadGate: Sendable {
    public var minPartialReloadIntervalMs: Double

    public enum Decision: Sendable, Equatable {
        case skipDuplicate
        case sendNow
        case deferTrailing(delayMs: Double)
    }

    private enum NormalizedStatus: Equatable, Sendable {
        case connecting
        case reconnecting
        case listening
        case muted

        init(_ status: KhuuActivityLiveStatus) {
            switch status {
            case .connecting:
                self = .connecting
            case .reconnecting:
                self = .reconnecting
            case .listening, .speaking, .translating:
                self = .listening
            case .muted:
                self = .muted
            }
        }
    }

    private struct NormalizedWidgetKey: Equatable, Sendable {
        let isSessionActive: Bool
        let status: NormalizedStatus
        let sourceLangRaw: String
        let targetLangRaw: String
        let partnerLangRaw: String
        let speakerName: String
        let originalText: String
        let translatedText: String
        let phoneticText: String
        let toneRaw: String
        let isGathering: Bool
        let isCarAudio: Bool
        let isVoiceOutputEnabled: Bool
        let isStreamingPartial: Bool
        let turnSequence: Int
        let previousTurnTranslated: String
        let previousTurnOriginal: String

        init(_ payload: KhuuSharedWidgetPayload) {
            let state = payload.state
            self.isSessionActive = payload.isSessionActive
            self.status = NormalizedStatus(state.status)
            self.sourceLangRaw = state.sourceLangRaw
            self.targetLangRaw = state.targetLangRaw
            self.partnerLangRaw = state.partnerLangRaw
            self.speakerName = state.speakerName
            self.originalText = state.originalText
            self.translatedText = state.translatedText
            self.phoneticText = state.phoneticText
            self.toneRaw = state.toneRaw
            self.isGathering = state.isGathering
            self.isCarAudio = state.isCarAudio
            self.isVoiceOutputEnabled = state.isVoiceOutputEnabled
            self.isStreamingPartial = state.isStreamingPartial
            self.turnSequence = state.turnSequence
            self.previousTurnTranslated = payload.previousTurnTranslated
            self.previousTurnOriginal = payload.previousTurnOriginal
            // `isPlayingAudio` is intentionally omitted so playback flips never churn widgets.
        }
    }

    private var lastSentKey: NormalizedWidgetKey?
    private var lastSentAtMs: Double?

    public init(minPartialReloadIntervalMs: Double = 2_000) {
        self.minPartialReloadIntervalMs = max(100, minPartialReloadIntervalMs)
    }

    public mutating func reset() {
        lastSentKey = nil
        lastSentAtMs = nil
    }

    /// Active-flow statuses (`.listening ↔ .speaking ↔ .translating`) collapse into a single
    /// `.listening` bucket in `NormalizedStatus`, so they never trigger structural reloads;
    /// `.muted`, `.connecting`, `.reconnecting`, etc. remain significant.
    func isNonCarSignificantChange(to payload: KhuuSharedWidgetPayload) -> Bool {
        let next = NormalizedWidgetKey(payload)
        guard let previous = lastSentKey else { return true }
        if previous.isSessionActive != next.isSessionActive { return true }
        if previous.status != next.status {
            return true
        }
        if !next.isStreamingPartial && (
            previous.isStreamingPartial
                || previous.turnSequence != next.turnSequence
                || previous.originalText != next.originalText
                || previous.translatedText != next.translatedText
                || previous.phoneticText != next.phoneticText
        ) {
            return true
        }
        if previous.sourceLangRaw != next.sourceLangRaw
            || previous.targetLangRaw != next.targetLangRaw
            || previous.partnerLangRaw != next.partnerLangRaw
            || previous.toneRaw != next.toneRaw
            || previous.isVoiceOutputEnabled != next.isVoiceOutputEnabled
            || previous.isGathering != next.isGathering
            || previous.isCarAudio != next.isCarAudio {
            return true
        }
        if previous.previousTurnTranslated != next.previousTurnTranslated
            || previous.previousTurnOriginal != next.previousTurnOriginal {
            return true
        }
        return false
    }

    /// Non-mutating structural-change probe used by the controller to decide whether a
    /// streaming partial carries a lifecycle/config transition that must still reach WidgetKit.
    func isStructuralChange(to payload: KhuuSharedWidgetPayload) -> Bool {
        let next = NormalizedWidgetKey(payload)
        guard let previous = lastSentKey else { return true }
        return Self.isStructuralChange(from: previous, to: next)
    }

    public mutating func evaluate(
        payload: KhuuSharedWidgetPayload,
        immediate: Bool,
        allowTrailingFlush: Bool = false,
        nowMs: Double
    ) -> Decision {
        let next = NormalizedWidgetKey(payload)

        guard let previous = lastSentKey else {
            lastSentKey = next
            lastSentAtMs = nowMs
            return .sendNow
        }

        if previous == next {
            return .skipDuplicate
        }

        if immediate || Self.isStructuralChange(from: previous, to: next) {
            lastSentKey = next
            lastSentAtMs = nowMs
            return .sendNow
        }

        let firstTranslatedAppearance = previous.translatedText.isEmpty && !next.translatedText.isEmpty
        if firstTranslatedAppearance {
            lastSentKey = next
            lastSentAtMs = nowMs
            return .sendNow
        }

        let elapsed = max(0, nowMs - (lastSentAtMs ?? nowMs))
        let charDelta = abs(next.originalText.count - previous.originalText.count)
            + abs(next.translatedText.count - previous.translatedText.count)

        if elapsed >= minPartialReloadIntervalMs,
           allowTrailingFlush || charDelta >= 20 {
            lastSentKey = next
            lastSentAtMs = nowMs
            return .sendNow
        }

        return .deferTrailing(delayMs: max(120, minPartialReloadIntervalMs - elapsed))
    }

    private static func isStructuralChange(
        from previous: NormalizedWidgetKey,
        to next: NormalizedWidgetKey
    ) -> Bool {
        if previous.isSessionActive != next.isSessionActive { return true }
        if previous.status != next.status { return true }
        if !next.isStreamingPartial {
            if previous.isStreamingPartial { return true }
            if previous.turnSequence != next.turnSequence
                || previous.originalText != next.originalText
                || previous.translatedText != next.translatedText
                || previous.phoneticText != next.phoneticText {
                return true
            }
        }
        if previous.sourceLangRaw != next.sourceLangRaw
            || previous.targetLangRaw != next.targetLangRaw
            || previous.partnerLangRaw != next.partnerLangRaw
            || previous.toneRaw != next.toneRaw
            || previous.isVoiceOutputEnabled != next.isVoiceOutputEnabled
            || previous.isGathering != next.isGathering
            || previous.isCarAudio != next.isCarAudio {
            return true
        }
        if previous.previousTurnTranslated != next.previousTurnTranslated
            || previous.previousTurnOriginal != next.previousTurnOriginal {
            return true
        }
        return false
    }
}

// MARK: - Controller

/// Serialized, generation-fenced writer for `KhuuSharedWidgetStore` + `WidgetCenter` reloads.
/// Runs all disk/Keychain I/O and WidgetKit reload IPC on a utility background queue and keeps
/// the active widget fresh during quiet driving with a low-frequency heartbeat.
@MainActor
public final class CarPlayWidgetSyncController {
    private static let activeHeartbeatIntervalSeconds: TimeInterval = 900
    private static let mutedHeartbeatIntervalSeconds: TimeInterval = 1_800
    private static let previousTurnLimit = 200
    private static let defaultNonCarFinalizedMinIntervalMs: Double = 15_000
    private static let defaultCarFinalizedMinIntervalMs: Double = 5_000

    private let isStoreAvailableProvider: @Sendable () -> Bool
    private let usesDefaultStoreAvailableProvider: Bool
    private var cachedStoreAvailable: Bool?
    private let writeHandler: @Sendable (KhuuSharedWidgetPayload) -> Bool
    private let readHandler: @Sendable () -> KhuuSharedWidgetPayload?
    private let reloadHandler: @Sendable () -> Void
    private let nonCarFinalizedMinIntervalMs: Double
    private let carFinalizedMinIntervalMs: Double

    private let syncQueue = DispatchQueue(
        label: "ee.personal.khuu.widget-sync",
        qos: .utility
    )
    private let writeGeneration = OSAllocatedUnfairLock<UInt64>(initialState: 0)

    private var reloadGate = CarPlayWidgetReloadGate()
    private var trailingTask: Task<Void, Never>?
    private var pendingTrailingPayload: KhuuSharedWidgetPayload?
    private var heartbeatTask: Task<Void, Never>?
    private var lastWrittenPayload: KhuuSharedWidgetPayload?
    private var lastDeliveredContentKey: KhuuSharedWidgetPayload?
    private var lastEndedPayload: KhuuSharedWidgetPayload?
    private var lastReloadAtMs: Double = 0

    public init(
        isStoreAvailableProvider: (@Sendable () -> Bool)? = nil,
        writeHandler: (@Sendable (KhuuSharedWidgetPayload) -> Bool)? = nil,
        readHandler: (@Sendable () -> KhuuSharedWidgetPayload?)? = nil,
        reloadHandler: (@Sendable () -> Void)? = nil,
        nonCarFinalizedMinIntervalMs: Double? = nil,
        carFinalizedMinIntervalMs: Double? = nil
    ) {
        if let isStoreAvailableProvider {
            self.isStoreAvailableProvider = isStoreAvailableProvider
            self.usesDefaultStoreAvailableProvider = false
        } else if writeHandler != nil {
            self.isStoreAvailableProvider = { true }
            self.usesDefaultStoreAvailableProvider = false
        } else {
            self.isStoreAvailableProvider = { KhuuSharedWidgetStore.isAvailable() }
            self.usesDefaultStoreAvailableProvider = true
        }
        self.writeHandler = writeHandler ?? { KhuuSharedWidgetStore.write($0) }
        self.readHandler = readHandler ?? { KhuuSharedWidgetStore.read() }
        self.reloadHandler = reloadHandler ?? {
            WidgetCenter.shared.reloadTimelines(ofKind: KhuuAppGroupConfig.widgetKind)
        }
        if let nonCarFinalizedMinIntervalMs {
            self.nonCarFinalizedMinIntervalMs = max(0, nonCarFinalizedMinIntervalMs)
        } else {
            // Production (system WidgetCenter) protects the daily chronod reload budget
            // outside CarPlay; test seams injecting a reload handler opt out unless set.
            self.nonCarFinalizedMinIntervalMs = reloadHandler == nil
                ? Self.defaultNonCarFinalizedMinIntervalMs
                : 0
        }
        if let carFinalizedMinIntervalMs {
            self.carFinalizedMinIntervalMs = max(0, carFinalizedMinIntervalMs)
        } else {
            // Production CarPlay finalized-turn floor: 5s instead of 1,203 reloads/5h.
            self.carFinalizedMinIntervalMs = reloadHandler == nil
                ? Self.defaultCarFinalizedMinIntervalMs
                : 0
        }
    }

    // MARK: Public API

    /// Test seams supply their own provider directly; production caches a successful
    /// App Group availability check for the lifetime of the active session.
    private func resolvedStoreAvailable() -> Bool {
        if !usesDefaultStoreAvailableProvider { return isStoreAvailableProvider() }
        if let cached = cachedStoreAvailable { return cached }
        let value = isStoreAvailableProvider()
        if value { cachedStoreAvailable = true }
        return value
    }

    public func sync(
        snapshot: CarPlaySurfaceSnapshot,
        previousTurn: ConversationTurn?,
        isSessionActive: Bool,
        immediate: Bool = false,
        contentState: KhuuLiveActivityAttributes.ContentState? = nil
    ) {
        guard resolvedStoreAvailable() else { return }

        let resolvedContentState = contentState ?? LiveActivityController.makeContentState(from: snapshot)
        let previous = Self.sanitizedPreviousTurnFields(
            previousTurn: previousTurn,
            currentState: resolvedContentState
        )
        let payload = KhuuSharedWidgetPayload(
            updatedAt: Date(),
            isSessionActive: isSessionActive,
            state: resolvedContentState,
            previousTurnTranslated: previous.translated,
            previousTurnOriginal: previous.original
        )
        // Streaming partials (CarPlay or not) are handled by the Live Activity; WidgetKit
        // reloadTimelines is reserved for finalized turns and structural lifecycle changes.
        if !immediate,
           payload.state.isStreamingPartial,
           !reloadGate.isStructuralChange(to: payload) {
            cancelTrailingTask()
            return
        }
        // Outside CarPlay, active-flow status bounces only churn WidgetKit/chronod without
        // the user seeing the widget. Skip them unless this is a significant transition
        // (session, mute/reconnect, finalized turn, config) or immediate.
        if !payload.state.isCarAudio,
           !immediate,
           !reloadGate.isNonCarSignificantChange(to: payload) {
            cancelTrailingTask()
            return
        }

        let nowMs = Self.currentUptimeMs()

        switch reloadGate.evaluate(payload: payload, immediate: immediate, nowMs: nowMs) {
        case .skipDuplicate:
            cancelTrailingTask()
        case .sendNow:
            cancelTrailingTask()
            deliver(payload: payload, nowMs: nowMs, isSessionActive: isSessionActive)
        case .deferTrailing(let delayMs):
            scheduleTrailingFlush(payload: payload, delayMs: delayMs)
        }
    }

    public func markSessionEnded(
        lastSnapshot: CarPlaySurfaceSnapshot?,
        previousTurn: ConversationTurn?
    ) {
        cancelTrailingTask()
        cancelHeartbeatTask()
        reloadGate.reset()

        let priorPayload = lastWrittenPayload
        lastWrittenPayload = nil
        lastDeliveredContentKey = nil
        cachedStoreAvailable = nil
        guard resolvedStoreAvailable() else {
            lastEndedPayload = nil
            return
        }

        let endedPayload = makeEndedPayload(
            lastSnapshot: lastSnapshot,
            previousTurn: previousTurn,
            priorPayload: priorPayload
        )
        lastEndedPayload = endedPayload
        dispatchWrite(endedPayload)
    }

    /// Must run synchronously on the main actor before process exit. Bumps the write generation
    /// first so any queued active payload on `syncQueue` is invalidated, then writes the ended
    /// payload directly.
    public func markSessionEndedForAppTermination() {
        cancelTrailingTask()
        cancelHeartbeatTask()
        reloadGate.reset()
        bumpWriteGeneration()

        guard resolvedStoreAvailable() else {
            lastWrittenPayload = nil
            lastDeliveredContentKey = nil
            lastEndedPayload = nil
            return
        }
        guard var endedPayload = lastWrittenPayload ?? lastEndedPayload else { return }
        endedPayload.isSessionActive = false
        endedPayload.updatedAt = Date()
        lastWrittenPayload = nil
        lastEndedPayload = endedPayload
        lastDeliveredContentKey = nil

        if writeHandler(endedPayload) {
            reloadHandler()
        }
    }

    public func markSessionEndedIfIdle() {
        guard resolvedStoreAvailable() else { return }
        let reader = readHandler
        let writer = writeHandler
        let reloader = reloadHandler
        syncQueue.async {
            guard let existing = reader(), existing.isSessionActive else { return }
            var ended = existing
            ended.isSessionActive = false
            ended.updatedAt = Date()
            guard writer(ended) else { return }
            reloader()
        }
    }

    internal var hasPendingTrailingFlushForTesting: Bool {
        trailingTask != nil || pendingTrailingPayload != nil
    }

    internal var hasActiveHeartbeatForTesting: Bool {
        heartbeatTask != nil
    }

    // MARK: Delivery & Generation Fence

    /// Collapses active-flow statuses (`.listening`, `.speaking`, `.translating`) so routine
    /// non-CarPlay finalized turns cannot bypass `nonCarFinalizedMinIntervalMs` on state flicker.
    private static func reloadStatusBucket(_ status: KhuuActivityLiveStatus) -> KhuuActivityLiveStatus {
        switch status {
        case .speaking, .translating:
            return .listening
        default:
            return status
        }
    }

    private func deliver(
        payload: KhuuSharedWidgetPayload,
        nowMs: Double,
        isSessionActive: Bool
    ) {
        let previous = lastWrittenPayload
        let statusChangedStructurally: Bool = {
            guard let previous else { return true }
            return Self.reloadStatusBucket(previous.state.status) != Self.reloadStatusBucket(payload.state.status)
        }()
        let alwaysReload =
            !isSessionActive
            || previous == nil
            || previous?.isSessionActive != isSessionActive
            || statusChangedStructurally
            || previous?.state.isCarAudio != payload.state.isCarAudio
        let finalizedMinIntervalMs = payload.state.isCarAudio
            ? carFinalizedMinIntervalMs
            : nonCarFinalizedMinIntervalMs
        let finalizedFloorSatisfied = finalizedMinIntervalMs <= 0
            || payload.state.isStreamingPartial
            || (nowMs - lastReloadAtMs) >= finalizedMinIntervalMs
        let shouldReload = alwaysReload || finalizedFloorSatisfied

        lastWrittenPayload = payload
        lastDeliveredContentKey = Self.contentKey(for: payload)
        lastEndedPayload = nil
        if shouldReload {
            lastReloadAtMs = nowMs
        }
        if isSessionActive {
            ensureHeartbeatRunning()
        } else {
            cancelHeartbeatTask()
        }
        dispatchWrite(payload, shouldReload: shouldReload)
    }

    private func bumpWriteGeneration() {
        writeGeneration.withLock { generation in
            generation &+= 1
        }
    }

    private func dispatchWrite(_ payload: KhuuSharedWidgetPayload, shouldReload: Bool = true) {
        let expectedGeneration = writeGeneration.withLock { generation -> UInt64 in
            generation &+= 1
            return generation
        }
        let writer = writeHandler
        let reloader = reloadHandler
        let generationLock = writeGeneration
        syncQueue.async {
            let isCurrent = generationLock.withLock { generation in
                generation == expectedGeneration
            }
            guard isCurrent else { return }
            let didWrite = writer(payload)
            let stillCurrent = generationLock.withLock { generation in
                generation == expectedGeneration
            }
            guard didWrite, stillCurrent else { return }
            if shouldReload {
                reloader()
            }
        }
    }

    // MARK: Trailing Coalescing

    private func scheduleTrailingFlush(payload: KhuuSharedWidgetPayload, delayMs: Double) {
        pendingTrailingPayload = payload
        trailingTask?.cancel()
        let delayMilliseconds = Int64(max(120, delayMs.rounded()))
        trailingTask = Task { @MainActor [weak self] in
            do {
                try await Task.sleep(for: .milliseconds(delayMilliseconds))
            } catch {
                return
            }
            guard !Task.isCancelled, let self else { return }
            self.flushPendingTrailingPayload()
        }
    }

    private func flushPendingTrailingPayload() {
        trailingTask = nil
        guard let pending = pendingTrailingPayload else { return }
        pendingTrailingPayload = nil
        guard resolvedStoreAvailable() else { return }

        var payload = pending
        payload.updatedAt = Date()
        if !payload.state.isCarAudio,
           !reloadGate.isNonCarSignificantChange(to: payload) {
            return
        }
        let nowMs = Self.currentUptimeMs()

        switch reloadGate.evaluate(
            payload: payload,
            immediate: false,
            allowTrailingFlush: true,
            nowMs: nowMs
        ) {
        case .skipDuplicate:
            return
        case .sendNow:
            deliver(payload: payload, nowMs: nowMs, isSessionActive: payload.isSessionActive)
        case .deferTrailing(let delayMs):
            scheduleTrailingFlush(payload: payload, delayMs: delayMs)
        }
    }

    private func cancelTrailingTask() {
        trailingTask?.cancel()
        trailingTask = nil
        pendingTrailingPayload = nil
    }

    // MARK: Quiet-Drive Heartbeat

    private func ensureHeartbeatRunning() {
        guard heartbeatTask == nil else { return }
        heartbeatTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                guard let self else { return }
                guard let payload = self.lastWrittenPayload, payload.isSessionActive else {
                    self.heartbeatTask = nil
                    return
                }
                let interval = self.currentHeartbeatIntervalSeconds()
                do {
                    try await Task.sleep(for: .milliseconds(Int64(interval * 1000)))
                } catch {
                    return
                }
                guard !Task.isCancelled else { return }
                self.heartbeatTick()
            }
        }
    }

    private func cancelHeartbeatTask() {
        heartbeatTask?.cancel()
        heartbeatTask = nil
    }

    private func currentHeartbeatIntervalSeconds() -> TimeInterval {
        let isMuted = lastWrittenPayload?.state.isMuted ?? false
        return isMuted ? Self.mutedHeartbeatIntervalSeconds : Self.activeHeartbeatIntervalSeconds
    }

    private static func contentKey(for payload: KhuuSharedWidgetPayload) -> KhuuSharedWidgetPayload {
        var key = payload
        key.updatedAt = Date(timeIntervalSince1970: 0)
        return key
    }

    private func heartbeatTick() {
        guard let payload = lastWrittenPayload, payload.isSessionActive else {
            heartbeatTask?.cancel()
            heartbeatTask = nil
            return
        }
        let interval = currentHeartbeatIntervalSeconds()
        let nowMs = Self.currentUptimeMs()
        guard nowMs - lastReloadAtMs >= interval * 1000 * 0.8 else { return }
        guard resolvedStoreAvailable() else { return }

        // Quiet-drive heartbeat refreshes `updatedAt` so the widget's stale window never
        // triggers mid-drive while Live is active, even with unchanged transcript content.
        var refreshed = payload
        refreshed.updatedAt = Date()
        lastWrittenPayload = refreshed
        lastDeliveredContentKey = Self.contentKey(for: refreshed)
        lastReloadAtMs = nowMs
        dispatchWrite(refreshed, shouldReload: true)
    }

    // MARK: Ended Payload Construction

    private static func currentUptimeMs() -> Double {
        ProcessInfo.processInfo.systemUptime * 1000
    }

    private static func sanitizedPreviousTurnFields(
        previousTurn: ConversationTurn?,
        currentState: KhuuLiveActivityAttributes.ContentState
    ) -> (translated: String, original: String) {
        guard let previousTurn else { return ("", "") }
        let translated = CarPlaySurfaceSnapshot.sanitize(
            previousTurn.translatedText,
            maxLength: previousTurnLimit,
            maxUTF8Bytes: previousTurnLimit
        )
        let original = CarPlaySurfaceSnapshot.sanitize(
            previousTurn.originalText,
            maxLength: previousTurnLimit,
            maxUTF8Bytes: previousTurnLimit
        )
        return (
            translated.isEmpty || translated == currentState.translatedText ? "" : translated,
            original.isEmpty || original == currentState.originalText ? "" : original
        )
    }

    private func makeEndedPayload(
        lastSnapshot: CarPlaySurfaceSnapshot?,
        previousTurn: ConversationTurn?,
        priorPayload: KhuuSharedWidgetPayload?
    ) -> KhuuSharedWidgetPayload {
        let state: KhuuLiveActivityAttributes.ContentState
        if let lastSnapshot {
            state = LiveActivityController.makeContentState(from: lastSnapshot)
        } else if let priorPayload {
            state = priorPayload.state
        } else {
            state = Self.makeFallbackEndedState(previousTurn: previousTurn)
        }
        let previous = Self.sanitizedPreviousTurnFields(
            previousTurn: previousTurn,
            currentState: state
        )
        return KhuuSharedWidgetPayload(
            updatedAt: Date(),
            isSessionActive: false,
            state: state,
            previousTurnTranslated: previous.translated,
            previousTurnOriginal: previous.original
        )
    }

    private static func makeFallbackEndedState(
        previousTurn: ConversationTurn?
    ) -> KhuuLiveActivityAttributes.ContentState {
        let original = previousTurn.map {
            CarPlaySurfaceSnapshot.sanitize($0.originalText, maxLength: 200, maxUTF8Bytes: 200)
        } ?? ""
        let translated = previousTurn.map {
            CarPlaySurfaceSnapshot.sanitize($0.translatedText, maxLength: 200, maxUTF8Bytes: 200)
        } ?? ""
        let sourceRaw = previousTurn?.sourceLang.rawValue ?? LanguageCode.en.rawValue
        let targetRaw = previousTurn?.targetLang.rawValue ?? LanguageCode.th.rawValue
        let partnerCandidate: LanguageCode = previousTurn.map {
            $0.sourceLang == .th ? $0.targetLang : $0.sourceLang
        } ?? .en
        let partnerRaw: String = partnerCandidate == .et
            ? PartnerLanguage.et.rawValue
            : PartnerLanguage.en.rawValue

        return KhuuLiveActivityAttributes.ContentState(
            status: .listening,
            sourceLangRaw: sourceRaw,
            targetLangRaw: targetRaw,
            partnerLangRaw: partnerRaw,
            speakerName: "",
            originalText: original,
            translatedText: translated,
            phoneticText: "",
            toneLabel: "",
            toneRaw: previousTurn?.tone.rawValue ?? ToneRegister.couple.rawValue,
            isGathering: false,
            isCarAudio: false,
            isVoiceOutputEnabled: false,
            isPlayingAudio: false,
            isStreamingPartial: false,
            turnSequence: previousTurn?.turnSeq ?? 0
        )
    }
}
