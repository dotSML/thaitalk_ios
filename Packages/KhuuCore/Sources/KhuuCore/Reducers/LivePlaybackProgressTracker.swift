import Foundation

/// Pure FIFO per-turn tracker for `/ws/live-translate` `playback_progress` frames.
///
/// The shared `LiveAudioEngine` reports aggregate playback (`isPlaying`) across lanes while the
/// client receives per-turn 24 kHz PCM chunks. Back-to-back or overlapping full-duplex /
/// DualRoute turns must each receive their own `playedMs`, `durationMs`, `text`, and terminal
/// `audioEnded: true` so the backend can pace and finish per-turn `agent_text` echo suppression.
public struct LivePlaybackProgressTracker: Sendable, Equatable {
    public struct Update: Sendable, Equatable {
        public let turnId: Int
        public let playedMs: Int
        public let durationMs: Int
        public let text: String?
        public let audioEnded: Bool

        public init(
            turnId: Int,
            playedMs: Int,
            durationMs: Int,
            audioEnded: Bool,
            text: String? = nil
        ) {
            self.turnId = turnId
            self.playedMs = playedMs
            self.durationMs = durationMs
            self.audioEnded = audioEnded
            self.text = text
        }
    }

    /// Bounded grace after `turnComplete` while gates/chunks were recorded but the audio
    /// engine never flipped `isPlaying`; after this the headless tracker finalizes with
    /// `audioEnded: true` instead of wedging the 250 ms loop forever.
    public static let streamCompletedPlaybackGraceMs: Double = 1_500.0

    private struct Entry: Sendable, Equatable {
        let turnId: Int
        var durationMs: Int
        var playedMs: Int
        var streamCompleted: Bool
        var finished: Bool
        var text: String
        var emittedStart: Bool = false
        var completedAtMs: Double?
    }

    private var entries: [Entry] = []
    private var isPlaying: Bool = false
    private var lastTickAtMs: Double?
    private var lastKnownNowMs: Double = 0

    public init() {}

    public var hasPendingTurns: Bool {
        entries.contains { !$0.finished }
    }

    public var activeTurnId: Int? {
        entries.first { !$0.finished }?.turnId
    }

    public var pendingTurnIds: [Int] {
        entries.filter { !$0.finished }.map(\.turnId)
    }

    /// Records a 24 kHz PCM chunk for `turnId`. Chunks for the same queued turn accumulate
    /// duration instead of overwriting the currently tracked turn.
    public mutating func recordChunk(
        turnId: Int,
        chunkMs: Int,
        nowMs: Double,
        text: String? = nil
    ) {
        guard turnId > 0 else { return }
        if nowMs.isFinite { lastKnownNowMs = nowMs }
        guard !entries.contains(where: { $0.turnId == turnId && $0.finished }) else { return }
        let hadPendingBeforeAppend = hasPendingTurns
        let ms = max(0, chunkMs)
        let cleanText = text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if let idx = entries.firstIndex(where: { $0.turnId == turnId && !$0.finished }) {
            entries[idx].durationMs += ms
            if !cleanText.isEmpty {
                entries[idx].text = cleanText
            }
        } else {
            entries.append(
                Entry(
                    turnId: turnId,
                    durationMs: ms,
                    playedMs: 0,
                    streamCompleted: false,
                    finished: false,
                    text: cleanText
                )
            )
        }
        // If the tracker is already playing but had no pending entries (its 250 ms loop broke
        // while idle), anchor the clock to when this new turn actually arrived. Otherwise the
        // first tick would charge the entire idle gap as audio played.
        if isPlaying && !hadPendingBeforeAppend {
            lastTickAtMs = nowMs
        }
    }

    /// Updates the accumulated output transcript for a pending turn so `playback_progress`
    /// frames carry the text needed for backend `agent_text` echo suppression.
    public mutating func updateText(turnId: Int, text: String) {
        guard turnId > 0 else { return }
        let cleanText = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanText.isEmpty,
              let idx = entries.firstIndex(where: { $0.turnId == turnId && !$0.finished }) else {
            return
        }
        entries[idx].text = cleanText
    }

    /// Marks that no more audio chunks will arrive for `turnId` (server `turnComplete`).
    ///
    /// In Simultaneous Speech a turn's stream can finish after its already-buffered clauses
    /// drained while playback was paused. In that case this returns the terminal
    /// `audioEnded: true` update immediately so the client can close `agent_text` on
    /// `turnComplete`. Before playback ever starts (or while chunks still remain to play)
    /// this only records `streamCompleted` and returns `nil`.
    @discardableResult
    public mutating func markStreamCompleted(turnId: Int, nowMs: Double? = nil) -> Update? {
        guard turnId > 0 else { return nil }
        guard let idx = entries.firstIndex(where: { $0.turnId == turnId && !$0.finished }) else { return nil }
        let resolvedNow = nowMs ?? lastKnownNowMs
        if resolvedNow.isFinite { lastKnownNowMs = resolvedNow }
        entries[idx].streamCompleted = true
        entries[idx].completedAtMs = resolvedNow.isFinite ? resolvedNow : lastKnownNowMs
        let entry = entries[idx]
        let drained = entry.playedMs >= entry.durationMs
        if isPlaying {
            let isHead = entries.firstIndex(where: { !$0.finished }) == idx
            guard drained && isHead else { return nil }
        } else {
            // Never finalize a turn that was marked complete before any playback began;
            // it must still play once the engine activates (or after the bounded grace).
            guard drained && entry.emittedStart else { return nil }
        }
        entries[idx].finished = true
        let update = Update(
            turnId: entry.turnId,
            playedMs: entry.durationMs,
            durationMs: entry.durationMs,
            audioEnded: true,
            text: entry.text.isEmpty ? nil : entry.text
        )
        while let first = entries.first, first.finished {
            entries.removeFirst()
        }
        return update
    }

    /// Force-finalizes one pending turn with terminal `audioEnded: true` (e.g. when
    /// `turnComplete` arrives and no playback is active or queued in the engine).
    @discardableResult
    public mutating func forceFinalize(turnId: Int) -> Update? {
        guard turnId > 0,
              let idx = entries.firstIndex(where: { $0.turnId == turnId && !$0.finished }) else {
            return nil
        }
        return finalizeEntry(at: idx)
    }

    /// Finalizes every still-pending turn in FIFO order with terminal `audioEnded: true`
    /// so stopping a session never leaves backend `agent_text` segments open.
    public mutating func drainAllAsEnded() -> [Update] {
        var updates: [Update] = []
        for idx in entries.indices where !entries[idx].finished {
            let entry = entries[idx]
            updates.append(
                Update(
                    turnId: entry.turnId,
                    playedMs: min(max(0, entry.playedMs), entry.durationMs),
                    durationMs: entry.durationMs,
                    audioEnded: true,
                    text: entry.text.isEmpty ? nil : entry.text
                )
            )
            entries[idx].finished = true
        }
        entries.removeAll(keepingCapacity: false)
        return updates
    }

    private mutating func finalizeEntry(at idx: Int) -> Update? {
        guard idx >= 0, idx < entries.count, !entries[idx].finished else { return nil }
        let entry = entries[idx]
        entries[idx].finished = true
        let update = Update(
            turnId: entry.turnId,
            playedMs: min(max(0, entry.playedMs), entry.durationMs),
            durationMs: entry.durationMs,
            audioEnded: true,
            text: entry.text.isEmpty ? nil : entry.text
        )
        while let first = entries.first, first.finished {
            entries.removeFirst()
        }
        return update
    }

    /// Removes a cancelled/rejected/pruned turn from the FIFO queue. If the turn had
    /// already begun emitting playback progress, returns a terminal `audioEnded: true`
    /// update so the backend closes its open `agent_text` segment and newer turns are
    /// not wedged behind an unfinished head-of-line entry.
    public mutating func cancelTurn(turnId: Int?) -> Update? {
        if let turnId {
            guard let idx = entries.firstIndex(where: { $0.turnId == turnId && !$0.finished }) else {
                return nil
            }
            let entry = entries.remove(at: idx)
            while let first = entries.first, first.finished {
                entries.removeFirst()
            }
            guard entry.emittedStart || entry.playedMs > 0 else { return nil }
            return Update(
                turnId: entry.turnId,
                playedMs: min(entry.playedMs, entry.durationMs),
                durationMs: entry.durationMs,
                audioEnded: true,
                text: entry.text.isEmpty ? nil : entry.text
            )
        }

        let front = entries.first { !$0.finished }
        entries.removeAll(keepingCapacity: false)
        guard let front, front.emittedStart || front.playedMs > 0 else { return nil }
        return Update(
            turnId: front.turnId,
            playedMs: min(front.playedMs, front.durationMs),
            durationMs: front.durationMs,
            audioEnded: true,
            text: front.text.isEmpty ? nil : front.text
        )
    }

    /// Transitions aggregate playback state. When playback stops:
    /// - turns whose server stream has completed (`streamCompleted == true`) are
    ///   finalized FIFO with `audioEnded: true`;
    /// - still-open simultaneous turns (`streamCompleted == false`) may receive further
    ///   clause chunks before `turnComplete`, so they are marked fully played
    ///   (`playedMs = durationMs`) but retained with `audioEnded: false`.
    public mutating func setPlaybackActive(_ active: Bool, nowMs: Double) -> [Update] {
        if nowMs.isFinite { lastKnownNowMs = nowMs }
        if active {
            if !isPlaying {
                // Anchor at the audible-playback start instead of the chunk-arrival timestamp.
                isPlaying = true
                lastTickAtMs = nowMs
                return []
            }
            return tick(nowMs: nowMs)
        }
        isPlaying = false
        lastTickAtMs = nil
        var updates: [Update] = []
        var remaining: [Entry] = []
        for var entry in entries {
            if entry.finished {
                remaining.append(entry)
                continue
            }
            let text = entry.text.isEmpty ? nil : entry.text
            if entry.streamCompleted {
                entry.finished = true
                remaining.append(entry)
                updates.append(
                    Update(
                        turnId: entry.turnId,
                        playedMs: entry.durationMs,
                        durationMs: entry.durationMs,
                        audioEnded: true,
                        text: text
                    )
                )
            } else {
                // Keep an open simultaneous turn buffered for further clauses; mark it
                // drained without terminating the backend `agent_text` segment.
                entry.playedMs = entry.durationMs
                entry.emittedStart = true
                remaining.append(entry)
                if entry.durationMs > 0 {
                    updates.append(
                        Update(
                            turnId: entry.turnId,
                            playedMs: entry.durationMs,
                            durationMs: entry.durationMs,
                            audioEnded: false,
                            text: text
                        )
                    )
                }
            }
        }
        entries = remaining
        while let first = entries.first, first.finished {
            entries.removeFirst()
        }
        return updates
    }

    /// Advances the FIFO playback clock and returns per-turn updates in FIFO order.
    /// While playback has not started yet, completed streams older than
    /// `streamCompletedPlaybackGraceMs` are finalized so a headless 250 ms loop cannot
    /// wedge forever on recorded chunks the engine never played.
    public mutating func tick(nowMs: Double) -> [Update] {
        if nowMs.isFinite {
            lastKnownNowMs = nowMs
        }
        guard isPlaying else {
            guard nowMs.isFinite else { return [] }
            return finalizeStalledCompletedStreams(nowMs: nowMs)
        }
        let delta: Int
        if let last = lastTickAtMs, nowMs.isFinite, last.isFinite {
            delta = max(0, Int((nowMs - last).rounded()))
        } else {
            delta = 0
        }
        lastTickAtMs = nowMs
        guard !entries.isEmpty else { return [] }

        var remainingDelta = delta
        var updates: [Update] = []
        var idx = 0
        while idx < entries.count {
            var entry = entries[idx]
            if entry.finished {
                idx += 1
                continue
            }
            let text = entry.text.isEmpty ? nil : entry.text
            let remaining = max(0, entry.durationMs - entry.playedMs)
            if remaining == 0 {
                let hasQueuedNewerTurn = entries.count > 1
                if entry.streamCompleted || hasQueuedNewerTurn {
                    // A newer turn already has queued audio samples and the older entry's
                    // buffered audio has played out without `markStreamCompleted` (e.g.
                    // interrupted/aborted turn). Finalize and pop it instead of wedging
                    // the FIFO queue forever.
                    entry.finished = true
                    entries[idx] = entry
                    updates.append(
                        Update(
                            turnId: entry.turnId,
                            playedMs: entry.durationMs,
                            durationMs: entry.durationMs,
                            audioEnded: true,
                            text: text
                        )
                    )
                    idx += 1
                    continue
                }
                break
            }
            if remainingDelta >= remaining {
                remainingDelta -= remaining
                entry.playedMs = entry.durationMs
                if entry.streamCompleted {
                    entry.finished = true
                    entries[idx] = entry
                    updates.append(
                        Update(
                            turnId: entry.turnId,
                            playedMs: entry.durationMs,
                            durationMs: entry.durationMs,
                            audioEnded: true,
                            text: text
                        )
                    )
                    idx += 1
                    continue
                }
                entry.emittedStart = true
                entries[idx] = entry
                updates.append(
                    Update(
                        turnId: entry.turnId,
                        playedMs: entry.durationMs,
                        durationMs: entry.durationMs,
                        audioEnded: false,
                        text: text
                    )
                )
                break
            }
            entry.playedMs += remainingDelta
            remainingDelta = 0
            entry.emittedStart = true
            entries[idx] = entry
            updates.append(
                Update(
                    turnId: entry.turnId,
                    playedMs: entry.playedMs,
                    durationMs: entry.durationMs,
                    audioEnded: false,
                    text: text
                )
            )
            break
        }
        while let first = entries.first, first.finished {
            entries.removeFirst()
        }
        return updates
    }

    private mutating func finalizeStalledCompletedStreams(nowMs: Double) -> [Update] {
        guard nowMs.isFinite, !entries.isEmpty else { return [] }
        let stalledTurnIds = entries.compactMap { entry -> Int? in
            guard !entry.finished,
                  entry.streamCompleted,
                  let completedAt = entry.completedAtMs,
                  completedAt.isFinite,
                  nowMs - completedAt >= Self.streamCompletedPlaybackGraceMs else {
                return nil
            }
            return entry.turnId
        }
        var updates: [Update] = []
        for turnId in stalledTurnIds {
            if let idx = entries.firstIndex(where: { $0.turnId == turnId && !$0.finished }),
               let update = finalizeEntry(at: idx) {
                updates.append(update)
            }
        }
        return updates
    }

    public mutating func reset() {
        entries.removeAll(keepingCapacity: false)
        isPlaying = false
        lastTickAtMs = nil
        lastKnownNowMs = 0
    }
}
