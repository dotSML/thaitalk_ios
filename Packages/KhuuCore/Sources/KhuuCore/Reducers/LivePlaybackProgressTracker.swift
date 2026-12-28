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
        var lastChunkAtMs: Double

        var textOrNil: String? {
            text.isEmpty ? nil : text
        }

        func makeUpdate(playedMs: Int, audioEnded: Bool) -> Update {
            Update(
                turnId: turnId,
                playedMs: playedMs,
                durationMs: durationMs,
                audioEnded: audioEnded,
                text: textOrNil
            )
        }
    }

    /// Bounded grace after the newest chunk of an already-drained open head turn before
    /// auto-finalizing it when newer turns are queued, so a lost `turnComplete` can never
    /// wedge the FIFO queue forever.
    public let openHeadStallFallbackMs: Double

    private var entries: [Entry] = []
    private var isPlaying: Bool = false
    private var lastTickAtMs: Double?
    private var lastKnownNowMs: Double = 0

    public init(openHeadStallFallbackMs: Double = 2_500) {
        self.openHeadStallFallbackMs = openHeadStallFallbackMs.isFinite && openHeadStallFallbackMs >= 0
            ? openHeadStallFallbackMs
            : 2_500
    }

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
        let resolvedNowMs = nowMs.isFinite ? nowMs : lastKnownNowMs
        guard !entries.contains(where: { $0.turnId == turnId && $0.finished }) else { return }
        let hadPendingBeforeAppend = hasPendingTurns
        let ms = max(0, chunkMs)
        let cleanText = text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if let idx = entries.firstIndex(where: { $0.turnId == turnId && !$0.finished }) {
            entries[idx].durationMs += ms
            entries[idx].lastChunkAtMs = resolvedNowMs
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
                    text: cleanText,
                    lastChunkAtMs: resolvedNowMs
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
        let update = entry.makeUpdate(playedMs: entry.durationMs, audioEnded: true)
        removeFinishedLeadingEntries()
        return update
    }

    private mutating func removeFinishedLeadingEntries() {
        while let first = entries.first, first.finished {
            entries.removeFirst()
        }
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
                entry.makeUpdate(
                    playedMs: min(max(0, entry.playedMs), entry.durationMs),
                    audioEnded: true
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
        let update = entry.makeUpdate(
            playedMs: min(max(0, entry.playedMs), entry.durationMs),
            audioEnded: true
        )
        removeFinishedLeadingEntries()
        return update
    }

    /// Clears every pending/unfinished entry and returns terminal `audioEnded: true`
    /// updates for every unfinished turn, including queued turns that have not emitted
    /// progress yet, so the backend closes every open/pre-seeded `agent_text` segment
    /// and clears queued turns. Also stops the playback clock.
    public mutating func cancelAllTurns() -> [Update] {
        var updates: [Update] = []
        for entry in entries where !entry.finished {
            guard entry.turnId > 0 else { continue }
            updates.append(
                entry.makeUpdate(
                    playedMs: min(max(0, entry.playedMs), entry.durationMs),
                    audioEnded: true
                )
            )
        }
        entries.removeAll(keepingCapacity: false)
        isPlaying = false
        lastTickAtMs = nil
        return updates
    }

    /// Removes a cancelled/rejected/pruned turn from the FIFO queue. If the turn had
    /// already begun emitting playback progress (or `includeUnstarted` is true), returns
    /// a terminal `audioEnded: true` update so the backend closes its open `agent_text`
    /// segment and newer turns are not wedged behind an unfinished head-of-line entry.
    public mutating func cancelTurn(turnId: Int?, includeUnstarted: Bool = false) -> Update? {
        if let turnId {
            guard let idx = entries.firstIndex(where: { $0.turnId == turnId && !$0.finished }) else {
                return nil
            }
            let entry = entries.remove(at: idx)
            removeFinishedLeadingEntries()
            guard includeUnstarted || entry.emittedStart || entry.playedMs > 0 else { return nil }
            return entry.makeUpdate(
                playedMs: min(max(0, entry.playedMs), entry.durationMs),
                audioEnded: true
            )
        }

        // Preserve the single-update legacy return contract while still clearing every
        // pending entry and stopping the playback clock.
        let started = entries.first { !$0.finished && ($0.emittedStart || $0.playedMs > 0) }
        entries.removeAll(keepingCapacity: false)
        isPlaying = false
        lastTickAtMs = nil
        guard let entry = started else { return nil }
        return entry.makeUpdate(
            playedMs: min(max(0, entry.playedMs), entry.durationMs),
            audioEnded: true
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
        let wasPlaying = isPlaying
        isPlaying = false
        lastTickAtMs = nil
        return drainForPlaybackStop(wasPlaying: wasPlaying)
    }

    private mutating func drainForPlaybackStop(wasPlaying: Bool) -> [Update] {
        var updates: [Update] = []
        var remaining: [Entry] = []
        remaining.reserveCapacity(entries.count)
        // Once an unfinished open/queued head is encountered, later turns are still queued
        // behind it and must never be marked finished/drained just because playback stopped.
        var leadingBlocked = false
        for var entry in entries {
            if entry.finished {
                remaining.append(entry)
                continue
            }
            if entry.streamCompleted {
                // Finalize only leading completed streams. Preserve the back-to-back
                // completed-stream stop contract, and never finalize unplayed completed
                // turns queued behind an open simultaneous head.
                let canFinalize = !leadingBlocked
                    && (entry.emittedStart || entry.playedMs > 0 || wasPlaying)
                if canFinalize {
                    entry.finished = true
                    entry.playedMs = entry.durationMs
                    remaining.append(entry)
                    updates.append(entry.makeUpdate(playedMs: entry.durationMs, audioEnded: true))
                } else {
                    // Leave queued unplayed turns untouched so later chunks and progress
                    // accounting are not locked out or falsely reported as fully played.
                    leadingBlocked = true
                    remaining.append(entry)
                }
            } else {
                // Keep an open simultaneous turn buffered for further clauses; preserve the
                // actual played progress without terminating the backend `agent_text` segment
                // or falsely reporting unplayed audio as drained.
                entry.playedMs = min(max(0, entry.playedMs), entry.durationMs)
                if entry.playedMs > 0 {
                    entry.emittedStart = true
                }
                // Never synthesize `emittedStart` for a turn that played zero audio.
                leadingBlocked = true
                remaining.append(entry)
                if entry.durationMs > 0 {
                    updates.append(entry.makeUpdate(playedMs: entry.playedMs, audioEnded: false))
                }
            }
        }
        entries = remaining
        removeFinishedLeadingEntries()
        return updates
    }

    private func hasQueuedNewerTurn(after index: Int) -> Bool {
        guard index + 1 < entries.count else { return false }
        return entries[(index + 1)...].contains { !$0.finished }
    }

    private func isOpenHeadStalled(_ entry: Entry, nowMs: Double) -> Bool {
        guard nowMs.isFinite, entry.lastChunkAtMs.isFinite else { return false }
        return nowMs - entry.lastChunkAtMs >= openHeadStallFallbackMs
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
            var updates: [Update] = []
            if let openHeadUpdate = finalizeStalledOpenHeadWhilePaused(nowMs: nowMs) {
                updates.append(openHeadUpdate)
            }
            updates.append(contentsOf: finalizeStalledCompletedStreams(nowMs: nowMs))
            return updates
        }
        let delta: Int
        if let last = lastTickAtMs, nowMs.isFinite, last.isFinite {
            let rawDelta = (nowMs - last).rounded()
            let clampedDelta = min(3_600_000.0, max(0.0, rawDelta))
            delta = Int(clampedDelta)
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
            let remaining = max(0, entry.durationMs - entry.playedMs)
            if remaining == 0 {
                if entry.streamCompleted {
                    entry.finished = true
                    entries[idx] = entry
                    updates.append(entry.makeUpdate(playedMs: entry.durationMs, audioEnded: true))
                    idx += 1
                    continue
                }
                // Open simultaneous turn waiting for further clauses. When newer turns are
                // queued behind it, bound the wait so a lost turnComplete cannot wedge FIFO.
                if hasQueuedNewerTurn(after: idx), isOpenHeadStalled(entry, nowMs: nowMs) {
                    entry.finished = true
                    entries[idx] = entry
                    updates.append(entry.makeUpdate(playedMs: entry.durationMs, audioEnded: true))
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
                    updates.append(entry.makeUpdate(playedMs: entry.durationMs, audioEnded: true))
                    idx += 1
                    continue
                }
                entry.emittedStart = true
                if hasQueuedNewerTurn(after: idx), isOpenHeadStalled(entry, nowMs: nowMs) {
                    entry.finished = true
                    entries[idx] = entry
                    updates.append(entry.makeUpdate(playedMs: entry.durationMs, audioEnded: true))
                    idx += 1
                    continue
                }
                entries[idx] = entry
                updates.append(entry.makeUpdate(playedMs: entry.durationMs, audioEnded: false))
                break
            }
            entry.playedMs += remainingDelta
            remainingDelta = 0
            entry.emittedStart = true
            entries[idx] = entry
            updates.append(entry.makeUpdate(playedMs: entry.playedMs, audioEnded: false))
            break
        }
        removeFinishedLeadingEntries()
        return updates
    }

    /// Bounded paused-playback fallback: an already-drained open simultaneous head that
    /// stopped receiving chunks while newer turns are queued behind it must not wedge FIFO
    /// progress forever when a `turnComplete` was dropped during a playback pause.
    private mutating func finalizeStalledOpenHeadWhilePaused(nowMs: Double) -> Update? {
        guard nowMs.isFinite,
              let idx = entries.firstIndex(where: { !$0.finished }) else {
            return nil
        }
        let entry = entries[idx]
        guard !entry.streamCompleted,
              entry.playedMs >= entry.durationMs,
              hasQueuedNewerTurn(after: idx),
              isOpenHeadStalled(entry, nowMs: nowMs) else {
            return nil
        }
        return finalizeEntry(at: idx)
    }

    private mutating func finalizeStalledCompletedStreams(nowMs: Double) -> [Update] {
        guard nowMs.isFinite, !entries.isEmpty else { return [] }
        // FIFO-aware: stop scanning at the first unfinished non-completed head turn so
        // queued subsequent turns are never prematurely finalized ahead of an open head.
        var stalledTurnIds: [Int] = []
        for entry in entries where !entry.finished {
            guard entry.streamCompleted else { break }
            guard let completedAt = entry.completedAtMs,
                  completedAt.isFinite,
                  nowMs - completedAt >= Self.streamCompletedPlaybackGraceMs else {
                break
            }
            stalledTurnIds.append(entry.turnId)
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
