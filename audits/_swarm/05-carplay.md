# CarPlay UI Throttling, Audio Routing & Scene Lifecycle — Audit Shard 05 (`inv-carplay`)

- **Repo / base:** `/home/stenml/code/thaitalk_ios`, branch `audit/degradation-swarm` @ `bb5e96b` (v1.9.76)
- **Mode:** read-only static audit. No production/test edits, no builds/tests/runtime repro. Linux x86_64 host has no Xcode/iOS SDK/Simulator/CarPlay head unit/audio hardware; platform-level timing/thermal/ActivityKit/head-unit claims below are flagged where device instrumentation is required to quantify them (per `00-INVENTORY.md`).
- **Scope:** all `Khuu/CarPlay/*`, `Info.plist` scene config, app bootstrap/scene lifecycle, `ConversationViewModel` CarPlay/LiveActivity/NowPlaying surface sync, `AudioRouteController` CarPlay route/profile handling, `LiveActivityController`, `NowPlayingSessionController`, `NowPlayingCardRenderer`, `CarPlaySurfaceSnapshot`, and CarPlay-relevant shared models.

## Confirmed findings summary

| ID | Confidence | Symptoms | Primary file:line | One-line mechanism |
|---|---|---|---|---|
| F5-01 | Medium | S2-CarPlay, S1-Live | `Khuu/Features/Session/ConversationViewModel.swift:2812-2816`, `Khuu/CarPlay/KhuuCarPlayAppBridge.swift:67-69`, `Khuu/CarPlay/KhuuCarPlaySceneDelegate.swift:136` | Full persisted/accumulating `[ConversationTurn]` history is copied into the CarPlay bridge state and deep-compared on every streaming partial update and delivery, growing per-update main-actor work with committed turns (cap 50). |
| F5-02 | Medium | S2-CarPlay, S1-Live | `Khuu/CarPlay/KhuuCarPlayTemplateBuilder.swift:15-18,87-106`, `Khuu/CarPlay/KhuuCarPlaySceneDelegate.swift:125-132` | Every partial transcript delta rebuilds and reassigns the entire `CPInformationTemplate` items **and** fresh `CPTextButton` actions/closures (~6.7 Hz), and re-sanitizes the snapshot through `LiveActivityController.makeContentState` a second time, driving continuous main-actor + CarPlay template-update churn. |
| F5-03 | Medium | S2-CarPlay | `Khuu/Audio/LiveActivityController.swift:17-35,60,150-203,348-395` | Live Activity updates are produced at up to ~5.5 Hz indefinitely with a 180 ms gate and `immediate` bypass, with no session-level budget/backoff; sustained ActivityKit update pressure leads to system coalescing/throttling and stale CarPlay Dashboard state that only activity end/restart clears. |
| F5-04 | Medium | S2-CarPlay, S1-Live | `Khuu/Features/Session/ConversationViewModel.swift:2777-2782`, `Khuu/Audio/NowPlayingSessionController.swift:101-131,173-219`, `Khuu/Audio/NowPlayingCardRenderer.swift:320-336` | Every live surface sync drives continuous Now Playing metadata writes (~5.5 Hz) and 600×600 CoreGraphics artwork renders (~3.3 Hz) at `.userInitiated` priority for the entire session (defaults enabled even without a CarPlay scene), creating sustained CPU/GPU/main-actor contention that worsens under thermal/load pressure over minutes. |

---

## Detailed findings

### F5-01 — CarPlay bridge and scene delegate forward and deeply compare the full accumulated turn history on every streaming partial update

**Confidence:** Medium
**Symptoms:** S2-CarPlay (sluggish CarPlay updates), S1-Live (shared MainActor latency under live streaming)

**Evidence**

`Khuu/Features/Session/ConversationViewModel.swift:2809-2816`:
```swift
    private func syncCarPlayAppBridge(snapshot: CarPlaySurfaceSnapshot? = nil) {
        let active = isAutoLiveActive
        let resolvedSnapshot = snapshot ?? (active ? currentCarPlaySnapshot() : nil)
        KhuuCarPlayAppBridge.shared.update(
            snapshot: resolvedSnapshot,
            recentTurns: turns,
            isSessionActive: active
        )
    }
```

`Khuu/CarPlay/KhuuCarPlayAppBridge.swift:65-70`:
```swift
    private func scheduleDelivery(for next: KhuuCarPlayAppState) {
        let nowMs = ProcessInfo.processInfo.systemUptime * 1000.0
        let isStreamingPartial = next.isSessionActive
            && next.snapshot?.isStreamingPartial == true
            && next.recentTurns == lastDeliveredState.recentTurns
        if !isStreamingPartial || lastDeliveredAtMs == 0 || nowMs - lastDeliveredAtMs >= Self.minStreamingIntervalMs {
```

`Khuu/CarPlay/KhuuCarPlaySceneDelegate.swift:134-139`:
```swift
        // History only changes when a turn commits; avoid re-sanitizing the full recent
        // list on every streaming partial update while keeping the live card fast.
        let recentTurnsChanged = lastAppliedRecentTurns.map { $0 != state.recentTurns } ?? true
        if recentTurnsChanged {
            lastAppliedRecentTurns = state.recentTurns
            let summaries = KhuuCarPlayContentBuilder.historySummaries(from: state.recentTurns)
```

`Khuu/Features/Session/ConversationViewModel.swift:2481-2487` (history grows to the 50-turn cap):
```swift
        turns.append(turn)
        viewingTurnIndexFromEnd = 0
        if turns.count > 50 {
            turns.removeFirst(turns.count - 50)
        }
        persistence.saveTurns(turns)
        syncCarPlayAppBridge()
```

`ConversationTurn` carries multiple variable-length strings/arrays plus decoded metadata (`Packages/KhuuCore/Sources/KhuuCore/Core/KhuuModels.swift:764-784`), so synthesized `Equatable` compares IDs, `originalText`, `translatedText`, `phonetic`, `alternatives`, `uncertainSpans`, and the remaining fields for every element of the array.

**Mechanism (numbered)**

1. `appendTurn` appends every committed conversation turn to `turns` and caps the in-memory/persisted array at 50 (`ConversationViewModel.swift:2481-2486`; `LocalPersistence.loadTurns()/saveTurns` also bound to 50 at `Khuu/Storage/LocalPersistence.swift:93-120`). A user with existing history starts with up to 50 turns already loaded (`ConversationViewModel.swift:144`).
2. On every streaming partial transcript (`inputTranscript` at `ConversationViewModel.swift:1975-1978`, `outputTranscript` at `2018-2020`, debounced volatile flush at `2228-2231`), `syncCarPlaySurfaces(immediate: false)` throttles snapshot construction to 120 ms (`ConversationViewModel.swift:98,2784-2806`), i.e. up to ~8.33 syncs/s, and calls `syncCarPlayAppBridge` with the **entire** `turns` array (`2812-2816`).
3. `KhuuCarPlayAppBridge.scheduleDelivery` evaluates `next.recentTurns == lastDeliveredState.recentTurns` on **every** update input while `isStreamingPartial` is true (`KhuuCarPlayAppBridge.swift:67-69`). This is a synthesized array equality over up to 50 `ConversationTurn` values, comparing all string/array fields, even though only the active snapshot text changed and the history did not.
4. The bridge throttle caps deliveries at 150 ms (`Khuu/CarPlay/KhuuCarPlayAppBridge.swift:35,65-85`), so up to ~6.67 deliveries/s still reach `KhuuCarPlaySceneDelegate.apply`. `apply` performs a **second** full-array comparison `lastAppliedRecentTurns.map { $0 != state.recentTurns } ?? true` on every delivered partial (`Khuu/CarPlay/KhuuCarPlaySceneDelegate.swift:136`), and `lastAppliedRecentTurns` retains another reference to the 50-turn array (`:97,138`).
5. Therefore a single streaming partial can cause two full deep-history scans on the MainActor (one at sync input, one at delivery) in addition to snapshot construction, `liveContent`, `makeContentState` sanitization, and template apply. The amount of per-update scan work grows with the number of committed turns and their text size as the conversation runs; it is not constant from the first token.
6. All of this runs on the MainActor inside the same task chain that processes every WebSocket server frame (`ConversationViewModel.swift:1718-1723` wraps each frame in `Task { @MainActor in handleServerFrame(frame) }`), and the same main actor drives SwiftUI phone updates. Slower CarPlay/partial updates therefore directly delay server-frame processing and phone UI rendering.

**Why it worsens over minutes (not immediately)**

The `turns` array starts with the persisted history (0–50 entries) and gains one entry per committed turn, reaching the 50-turn cap after tens of turns (several minutes of continuous conversation). Every partial update performs two O(T × L) history comparisons (T = turns, L = average text/array fields per turn) at up to ~15 scans/s (8.33 bridge inputs + 6.67 deliveries). On a fresh conversation the cost starts near zero; it grows turn by turn and remains at the 50-turn ceiling for the rest of the session. Because `turns` is persisted across sessions and **not** cleared by stopping/starting live translation, this cost survives the user's manual OFF/ON cycle (explaining a persistent CarPlay/phone sluggishness component rather than a one-time startup glitch).

**Minimal root-cause fix sketch**

- Do not place the full `[ConversationTurn]` array in `KhuuCarPlayAppState`. Put a monotonically increasing `historyRevision: UInt64` (incremented in `appendTurn`, `clearConversation`, phonetic enrichment, edits) plus at most a pre-built bounded history payload (≤20 summaries) in the state; the bridge throttle can then compare `next.historyRevision == lastDeliveredState.historyRevision` in O(1).
- In `KhuuCarPlaySceneDelegate`, track the last applied history revision/count and only call `historySummaries` when the revision changes; keep a separate `liveContent`-revision or snapshot for partial updates.
- Have `ConversationViewModel.syncCarPlayAppBridge` pass a lightweight history token rather than `turns`, and only capture/sync history on commits (or when history actually mutates).

---

### F5-02 — Every partial transcript delta rebuilds the full CarPlay live template, including fresh actions/closures, and recomputes the Activity ContentState twice

**Confidence:** Medium
**Symptoms:** S2-CarPlay (head-unit sluggishness, lagging updates), S1-Live (main-actor contention with live frame handling)

**Evidence**

`Khuu/CarPlay/KhuuCarPlaySceneDelegate.swift:125-132`:
```swift
        let content = KhuuCarPlayContentBuilder.liveContent(
            snapshot: state.snapshot,
            isSessionActive: state.isSessionActive
        )
        if content != lastAppliedLiveContent {
            lastAppliedLiveContent = content
            KhuuCarPlayTemplateBuilder.apply(content, to: liveTemplate)
        }
```

`Khuu/CarPlay/KhuuCarPlayTemplateBuilder.swift:15-18`:
```swift
    static func apply(_ content: KhuuCarPlayLiveContent, to template: CPInformationTemplate) {
        template.items = makeItems(content.items)
        template.actions = makeActions(content.buttons)
    }
```

`Khuu/CarPlay/KhuuCarPlayTemplateBuilder.swift:87-106`:
```swift
    private static func makeItems(_ items: [KhuuCarPlayLiveItem]) -> [CPInformationItem] {
        items.map { CPInformationItem(title: $0.title, detail: $0.detail) }
    }

    private static func makeActions(_ buttons: [KhuuCarPlayButtonSpec]) -> [CPTextButton] {
        buttons.map { spec in
            let action = spec.action.liveActivityAction
            return CPTextButton(title: spec.title, textStyle: spec.style.textButtonStyle) { _ in
                if Thread.isMainThread {
                    MainActor.assumeIsolated {
                        _ = KhuuLiveActivityActionBus.shared.dispatch(action)
                    }
                } else {
                    Task { @MainActor in
                        _ = KhuuLiveActivityActionBus.shared.dispatch(action)
                    }
                }
            }
        }
    }
```

`Khuu/CarPlay/KhuuCarPlayContentBuilder.swift:80` (recomputed on every content comparison/build):
```swift
        let state = LiveActivityController.makeContentState(from: snapshot)
```

`Khuu/Audio/LiveActivityController.swift:105,125-129` (the `makeContentState` path re-sanitizes all fields):
```swift
    nonisolated public static func makeContentState(from snapshot: CarPlaySurfaceSnapshot) -> KhuuLiveActivityAttributes.ContentState {
...
            speakerName: Self.sanitizeActivityText(snapshot.speakerName, maxBytes: 64),
            originalText: Self.sanitizeActivityText(snapshot.originalText, maxBytes: 600),
            translatedText: Self.sanitizeActivityText(snapshot.translatedText, maxBytes: 900),
            phoneticText: Self.sanitizeActivityText(snapshot.phoneticText, maxBytes: 420),
            toneLabel: Self.sanitizeActivityText(snapshot.toneDisplayLabel, maxBytes: 32),
```

**Mechanism (numbered)**

1. A partial transcript change arrives on the MainActor, passes through `syncCarPlaySurfaces` (120 ms throttle), and reaches `performCarPlaySurfaceSync` (`ConversationViewModel.swift:2777-2782`). That function computes `CarPlaySurfaceSnapshot.build`, which already sanitizes the active input/output strings (`Khuu/Audio/NowPlayingCardRenderer.swift:183-184,227-229,263-301`).
2. The same sync calls `liveActivity?.update(snapshot:immediate:)`, which immediately calls `Self.makeContentState(from: snapshot)` and re-runs `sanitizeActivityText` on five fields (`LiveActivityController.swift:348-362,105-129`). It then calls `syncCarPlayAppBridge`.
3. When delivered to the scene delegate, `KhuuCarPlayContentBuilder.liveContent` calls `LiveActivityController.makeContentState(from: snapshot)` **again** (`KhuuCarPlayContentBuilder.swift:80`), repeating the Unicode scalar scan/split/truncate work for the same text. This happens even if the `KhuuCarPlayLiveContent` ends up equal (the comparison occurs only after building it).
4. If any content field changed — which is true for essentially every streamed token — `KhuuCarPlaySceneDelegate.apply` calls `KhuuCarPlayTemplateBuilder.apply`. `apply` allocates a brand-new `[CPInformationItem]` and a brand-new `[CPTextButton]` array with new closures and assigns **both** `template.items` and `template.actions` (`KhuuCarPlayTemplateBuilder.swift:15-18`). Even when only the item text changed and the button specs (`Mute/Replay/Stop`, same titles/styles) are identical, the actions array is rebuilt and reassigned, replacing button object identity/closures on every partial delta.
5. The live template update path therefore does 2–3 full text sanitizations, builds new template item/action model objects, and dispatches two CarPlay template property updates at up to ~6.67 Hz for the entire active speech stream. The action closure captures are replaced with each update, and CarPlay has no completion/acknowledgement handler here, so the template updates are issued at a fixed cadence independent of head-unit consumption.
6. The same MainActor executes the server-frame tasks (`ConversationViewModel.swift:1719-1722`) and the SwiftUI phone UI. `CPInformationTemplate` property assignments and `CPListTemplate.updateSections` are synchronous calls made from inside the bridge observer while handling a frame-driven sync; if a CarPlay adapter/head unit processes template updates slower than this cadence, updates sit behind the adapter's serialized processing while the main actor continues to generate them on every token.

**Why it worsens over minutes (not immediately)**

The update rate is sustained for as long as continuous speech/translation streams (partials arrive roughly 10–30 Hz; the two throttles cap at ~6.7 template updates/s). Each update replaces all items and all button closures rather than mutating the changed item, so there is no amortization: over minutes, thousands of `CPInformationItem`/`CPTextButton` allocations and template updates accumulate as continuous traffic. On a head unit whose template apply/layout takes longer than 150 ms, the fixed-rate producer outruns the consumer and perceived latency grows; the main actor also pays the profile/recompute cost on every update. Changing only the text does not reduce the action churn, and there is no head-unit backpressure or longer idle backoff. Each committed turn additionally sends a bridge delivery that rebuilds the entire 20-item history `CPListSection` with fresh `CPListItem` handlers (`KhuuCarPlaySceneDelegate.swift:139-146`, `KhuuCarPlayTemplateBuilder.swift:33-60`), adding more list-template traffic over the session.

**Minimal root-cause fix sketch**

- In `KhuuCarPlayTemplateBuilder.apply`, mutate only the changed items when the item count/layout is unchanged and only reassign `template.actions` when `content.buttons` differs from the previous content's buttons (or keep actions immutable and update only titles if needed).
- Avoid calling `LiveActivityController.makeContentState` from `KhuuCarPlayContentBuilder.liveContent`; map the snapshot fields needed by CarPlay directly (or pass an already-built `ContentState`/lightweight projection), and stop re-sanitizing text that `CarPlaySurfaceSnapshot.build` already bounded.
- Consider lowering the template update cadence or coalescing consecutive partials to the head unit's expected cadence, and skip rebuilding the history section unless a committed summary actually differs (already partly checked, but still rebuilds all 20 items).

---

### F5-03 — Live Activity update gate has no session-level budget/backoff; sustained ~5.5 Hz updates target CarPlay Dashboard/Lock Screen for the entire session

**Confidence:** Medium (platform throttle behavior requires device/ActivityKit instrumentation; code cadence is exact)
**Symptoms:** S2-CarPlay (CarPlay Dashboard Live Activity increasingly stale/slow; only ending/restarting the activity refreshes it)

**Evidence**

`Khuu/Audio/LiveActivityController.swift:17-35`:
```swift
    public init(minPartialIntervalMs: Double = 180) {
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
```

`Khuu/Audio/LiveActivityController.swift:60`:
```swift
    private var updateGate = LiveActivityUpdateGate(minPartialIntervalMs: 180)
```

`Khuu/Audio/LiveActivityController.swift:348-395`:
```swift
    public func update(snapshot: CarPlaySurfaceSnapshot, immediate: Bool = false) {
        guard isEnabled else {
            if activeActivityId != nil || isStarting {
                end(finalSnapshot: snapshot)
            }
            return
        }
        guard ActivityAuthorizationInfo().areActivitiesEnabled else { return }
...
        let nowMs = ProcessInfo.processInfo.systemUptime * 1000.0
...
        switch updateGate.evaluate(state: nextState, immediate: immediate, nowMs: nowMs) {
        case .skipDuplicate:
            return
        case .sendNow:
            trailingTask?.cancel()
            trailingTask = nil
            pendingTrailingState = nil
            sendStateNow(nextState, activityId: activityId, nowMs: nowMs)
        case .deferTrailing(let delayMs):
            scheduleTrailingStateFlush(state: nextState, activityId: activityId, delayMs: delayMs)
        }
    }
```

`Khuu/Audio/LiveActivityController.swift:150-165`:
```swift
    private func sendStateNow(
        _ state: KhuuLiveActivityAttributes.ContentState,
        activityId: String,
        nowMs: Double
    ) {
        lastSubmittedState = state
        lastSubmittedAtMs = nowMs
        let staleDate = Date().addingTimeInterval(Self.staleIntervalSeconds)
        pendingUpdate = (activityId: activityId, state: state, staleDate: staleDate)
        guard !isUpdatePumpScheduled else { return }
        isUpdatePumpScheduled = true
        enqueueActivityCommand { [weak self] in
            guard let self else { return }
            await self.runStateUpdatePump()
        }
    }
```

`Khuu/Features/Session/ConversationViewModel.swift:2784-2806` drives `liveActivity?.update(snapshot:immediate:)` from every CarPlay surface sync, including `immediate: true` calls on ready/turn-complete/route/interruption/playback-state events (`:1632,1909,2128,513,545,577,589,527,934`).

**Mechanism (numbered)**

1. During an active session, partial input/output transcript frames trigger `syncCarPlaySurfaces` at up to ~8.33/s (120 ms throttle). Every sync calls `performCarPlaySurfaceSync` → `liveActivity?.update(snapshot: immediate:)` (`ConversationViewModel.swift:2777-2781`).
2. `LiveActivityController.update` builds a full `ContentState` (sanitizing five strings) and queries `ActivityAuthorizationInfo().areActivitiesEnabled` on the MainActor **before** deduplication/gating (`LiveActivityController.swift:355,362`).
3. For streaming partials the 180 ms `LiveActivityUpdateGate` allows a new request whenever 180 ms elapsed, i.e. up to ~5.55 `activity.update` requests/s (`:17-35,60`). Non-partial/immediate state changes bypass the interval entirely (`:30`), and the trailing flush explicitly calls `evaluate(... immediate: true)` and `sendStateNow` (`:185-200`). There is no session-level cap, exponential backoff, or slowdown as session duration grows.
4. `sendStateNow` records `lastSubmittedState`, `lastSubmittedAtMs`, and `pendingUpdate` at request time; the pump drains only the newest pending state and awaits the ActivityKit update (`:150-183`). If the system defers/coalesces/drops an update, the controller still records the state as sent (`lastSubmittedState`, gate `lastSentState`) and does not detect the system not applying it. The only periodic retry is the 45-second heartbeat (`:48-49,424-440`), which resends the last submitted state with a fresh stale date.
5. Over minutes of continuous translation, the controller issues thousands of high-frequency updates to one long-lived Live Activity. ActivityKit applies system update budgeting/throttling to sustained frequent updates (the reason `NSSupportsLiveActivitiesFrequentUpdates` and the gate exist at all in `Info.plist:58-61` and the file's own comments at `LiveActivityController.swift:4-5,167-169`), so the CarPlay Dashboard/Lock Screen representation progressively falls behind the latest `CarPlaySurfaceSnapshot`; local state still believes updates are being sent. Ending and re-creating the activity (`end()` resets gate at `:398-419`; `start()` resets gate/heartbeat at `:264-346`) is what cycling live translation OFF/ON does, matching symptom recovery.

**Why it worsens over minutes (not immediately)**

A single update works fine; the failure is cumulative system update-budget/coalescing pressure across a long-lived Activity. The code has only a per-180 ms interval and no duration-based rate reduction, so a session running for minutes consumes the budget continuously and the delivered-to-displayed lag grows; reset/restart (end + request new activity) clears the budget/state and the dashboard appears fresh again.

**Minimal root-cause fix sketch**

- Add a session-age/update-count budget: start at ~180 ms for the first N updates/seconds, then degrade to a slower cadence (e.g., 0.5–1 s) or only send on sentence/turn boundaries plus periodic heartbeat, reserving immediate sends for user-visible state transitions (mute/status/error).
- Track a separate "last system-confirmed/displayed" state or use `Activity.update` results/task completion plus a pending/dirty flag so a deferred/failed update is retried later instead of being considered sent.
- Avoid reconstructing/sanitizing `ContentState` and querying `ActivityAuthorizationInfo` when the snapshot has not changed; move the cheap revision/dedup check ahead of `makeContentState`.

---

### F5-04 — Now Playing metadata writes and 600×600 artwork renders run continuously on every partial for the whole session, even when no CarPlay scene is connected

**Confidence:** Medium (sustained CPU/GPU/thermal impact requires device profiling; code path and cadence are exact)
**Symptoms:** S2-CarPlay (progressively sluggish updates/layout once device load builds), S1-Live (shared main/DSP contention)

**Evidence**

`Khuu/Features/Session/ConversationViewModel.swift:2777-2782`:
```swift
    private func performCarPlaySurfaceSync(immediate: Bool) {
        let snapshot = currentCarPlaySnapshot()
        nowPlaying?.activate(snapshot: snapshot)
        liveActivity?.update(snapshot: snapshot, immediate: immediate)
        syncCarPlayAppBridge(snapshot: snapshot)
    }
```

`Khuu/Audio/NowPlayingSessionController.swift:101-131`:
```swift
        } else if snapshot.isStreamingPartial && (nowMs - lastArtworkRenderStartedAtMs) < minPartialArtworkIntervalMs {
            needsArtworkRedraw = false
            scheduleTrailingArtworkRedraw(
                for: snapshot,
                delayMs: max(40, minPartialArtworkIntervalMs - (nowMs - lastArtworkRenderStartedAtMs))
            )
        } else {
            needsArtworkRedraw = true
        }
...
        if shouldPublishMetadata {
            lastNowPlayingInfoWriteAtMs = nowMs
            publishNowPlayingInfo(for: snapshot, artwork: cachedArtwork)
        }
...
        if needsArtworkRedraw {
            trailingArtworkTask?.cancel()
            trailingArtworkTask = nil
            pendingTrailingSnapshot = nil
            requestArtworkRender(for: snapshot)
        }
```

`Khuu/Audio/NowPlayingSessionController.swift:173-189`:
```swift
    private func requestArtworkRender(for snapshot: CarPlaySurfaceSnapshot) {
        if isRenderingArtwork {
            queuedArtworkSnapshot = snapshot
            return
        }
        isRenderingArtwork = true
        artworkRenderLaunchCount += 1
        artworkRenderGeneration &+= 1
        let expectedGen = artworkRenderGeneration
        ...
        artworkRenderTask = Task.detached(priority: .userInitiated) { [weak self] in
            guard !Task.isCancelled else { return }
            let image = NowPlayingCardRenderer.renderCardImage(for: snapshot)
```

`Khuu/Audio/NowPlayingCardRenderer.swift:320-336`:
```swift
    public static let defaultSize = CGSize(width: 600, height: 600)

    public static func renderCardImage(
        for snapshot: CarPlaySurfaceSnapshot,
        size: CGSize = defaultSize
    ) -> UIImage {
        let safeW = max(120, size.width)
        let safeH = max(120, size.height)
        let safeSize = CGSize(width: safeW, height: safeH)
        let s = min(safeW, safeH) / 600.0

        let format = UIGraphicsImageRendererFormat()
        format.scale = 1.0
        format.opaque = true

        let renderer = UIGraphicsImageRenderer(size: safeSize, format: format)
```

Defaults (`Packages/KhuuCore/Sources/KhuuCore/Core/KhuuModels.swift:919-922`) enable both paths for every user:
```swift
    public var nowPlayingEnabled: Bool = true
    public var offlineFallbackEnabled: Bool = true
    public var autoCarAudioProfile: Bool = true
    public var carPlayLiveActivityEnabled: Bool = true
```

`NowPlayingSessionController` interval constants (`Khuu/Audio/NowPlayingSessionController.swift:59-60`): `minPartialArtworkIntervalMs = 300`, `minPartialMetadataIntervalMs = 180`.

**Mechanism (numbered)**

1. `performCarPlaySurfaceSync` calls `nowPlaying?.activate(snapshot:)` on **every** CarPlay surface sync, including streaming partials (`ConversationViewModel.swift:2779`). `activate` forwards to `update` whenever `isEnabled` is true (`NowPlayingSessionController.swift:78-84`). `nowPlayingEnabled` defaults true (`KhuuModels.swift:919`), regardless of whether a CarPlay scene/head unit is attached; the snapshot is driven by the live session.
2. For every changed partial snapshot, `update` publishes `MPNowPlayingInfoCenter.default().nowPlayingInfo` (including `MPMediaItemPropertyArtwork`) once its 180 ms metadata throttle allows (~5.5 writes/s) (`NowPlayingSessionController.swift:111-125,222-235`). This setter runs on the MainActor and crosses into the MediaRemote/Now Playing subsystem synchronously from the main thread.
3. `update` also schedules a 600×600 `UIGraphicsImageRenderer` card render every 300 ms (~3.3/s) for streaming partials (`:59,96-109,173-219`; renderer at `NowPlayingCardRenderer.swift:320-620` draws gradients, rounded paths, Thai/English font selection, `NSString` text layout/bounding rect, and SF Symbol attachments). The render runs in a detached `.userInitiated` task, then hops back to `MainActor.run` to build `MPMediaItemArtwork` and publish Now Playing info again (`:185-218`). The 600×600 opaque bitmap is ~1.44 MB per render; each render performs CoreText layout and symbol image generation.
4. The same partial cadence also drives the `LiveActivityController` path (F5-03) and the bridge/template path (F5-02), all invoked synchronously from `performCarPlaySurfaceSync` on the MainActor. There is no coupling to CarPlay connection state and no session-level decay/stop of artwork rendering while the app is merely streaming on the phone or in the car.
5. Continuous ~3.3 Hz 600×600 UI rasterization + ~5.5 Hz media-server writes + ~6.7 Hz CarPlay template updates for minutes keep the GPU/CPU and MainActor busy; on iOS, sustained work at `.userInitiated` priority competes with audio/DSP threads and, once the device throttles thermally after minutes, UI/template/audio latency rises and the CarPlay experience becomes more sluggish. (Device-side power/thermal measurement is required to quantify the contribution; the code has no rate reduction or visibility gate.)

**Why it worsens over minutes (not immediately)**

The work is constant-rate per session rather than a one-shot burst, so degradation is a sustained-load/thermal and system-throttling effect that accumulates over minutes of live translation. Because both `nowPlayingEnabled` and `carPlayLiveActivityEnabled` default true, this load occurs even when the user is not viewing CarPlay, and it does not reset until the live session ends (stop clears `nowPlaying`/`liveActivity` at `ConversationViewModel.swift:1005-1006`); OFF/ON cycling also clears the rendered artwork/command registration (`NowPlayingSessionController.deactivate`, `:135-156`).

**Minimal root-cause fix sketch**

- Gate Now Playing artwork rendering and metadata publication on: (a) CarPlay/Now Playing being actively connected/visible, and (b) a slower cadence for continuous streaming (e.g., render artwork only on committed turns/tone/status changes or at ≤0.5 Hz, and reuse the cached artwork for text-only partials).
- Avoid re-rendering the full 600×600 card for every partial token delta; update only the cheap now-playing text fields at a low rate, or render artwork off-main at utility priority with an explicit coalescing deadline rather than `.userInitiated`.
- Coordinate a single session-level surface-sync scheduler for Now Playing, ActivityKit, and CarPlay templates instead of three independent multi-Hz throttles firing from the same main-actor timer chain.

---

## Required Trace 1 — CarPlay scene/session lifecycle (cold launch, connect/disconnect/reconnect, background/foreground, observers, bridge, audio route)

### 1.1 Cold launch from CarPlay (phone scene may never appear)

1. iOS reads `Khuu/App/Info.plist:69-87`:
   - `UIApplicationSupportsMultipleScenes = true` (`:71-72`).
   - `UISceneConfigurations` has `CPTemplateApplicationSceneSessionRoleApplication` array with `UISceneClassName = CPTemplateApplicationScene`, `UISceneConfigurationName = "Khuu CarPlay"`, `UISceneDelegateClassName = $(PRODUCT_MODULE_NAME).KhuuCarPlaySceneDelegate` (`:74-86`).
   - `UIBackgroundModes = [audio]` (`:88-91`) keeps live audio alive in background.
2. `Khuu/App/KhuuAppDelegate.swift:8-15`: `application(_:didFinishLaunchingWithOptions:)` calls `KhuuAppBootstrap.containerIfNeeded()`. This creates the shared composition root if the SwiftUI `App` has not yet done so.
3. `Khuu/App/KhuuApp.swift:80-90`: `@main KhuuApp` has `@UIApplicationDelegateAdaptor(KhuuAppDelegate.self)` and initializes `@State container` from `KhuuAppBootstrap.containerIfNeeded()` in `init()`. `KhuuAppBootstrap` (`:10-43`) holds static `sharedContainer`/`launchTask`; `containerIfNeeded()` (`:19-25`) is idempotent and suppressed under XCTest; `ensureAppLaunchStarted()` (`:29-37`) starts `Task { @MainActor in await container.onAppLaunch() }` once; `awaitAppLaunch()` (`:39-42`) awaits it.
4. A CarPlay-only cold launch connects the `CPTemplateApplicationScene`. `Khuu/CarPlay/KhuuCarPlaySceneDelegate.swift:24-34` `scene(_:willConnectTo:options:)` calls `KhuuAppBootstrap.ensureAppLaunchStarted()` **before** casting the scene and assigning `scene.delegate = self`, so the container/launch task is wired even if the SwiftUI phone `WindowGroup` body never evaluates.
5. `Khuu/CarPlay/KhuuCarPlaySceneDelegate.swift:36-49` receives `templateApplicationScene(_:didConnect:)` / `didConnect:to window:` → both call `connect(interfaceController)` (`:68-105`). `connect` guards `self.interfaceController == nil` (`:69`), calls `ensureAppLaunchStarted()` again (`:70`), reads `KhuuCarPlayAppBridge.shared.state` (`:73`), builds initial live content/history summaries, creates `CPInformationTemplate` + `CPListTemplate` + `CPTabBarTemplate`, stores `lastApplied*` caches (`:95-97`), calls `setRootTemplate(tabBar, animated: true, completion: nil)` (`:99`), adds the bridge observer (`:101-103`), and applies the current bridge state (`:104`).
6. `AppContainer.onAppLaunch()` (`Khuu/App/AppContainer.swift:180-197`) runs: `liveActivity.cleanupOrphanedActivities()` (`:183`), `audioRoute.refreshRouteSnapshot()` (`:184`), `audioRoute.syncAutoCarAudioProfileIfNeeded()` (`:185`), `await offlineService.refreshPackStatus()` (`:186`), `await conversationVM.refreshCapabilities()` (`:187`), possible `showServerSetupSheet = true` (`:188-190`), sets `isAppLaunched = true` (`:191`), consumes queued app-intent action (`:192-196`).
7. `ConversationViewModel.init` (`Khuu/Features/Session/ConversationViewModel.swift:108-168`) has already wired socket/audio callbacks, loaded persisted settings/memory/turns (`:142-148`), restored preferred profile (`:150-154`), set `liveActivity/nowPlaying` enabled flags (`:156-160`), run `syncAudioConfig()` (`:166`), and pushed the initial bridge state `KhuuCarPlayAppBridge.shared.update(snapshot: nil, recentTurns: turns, isSessionActive: false)` (`:167`).
8. `AppContainer.init` (`Khuu/App/AppContainer.swift:106-178`) constructed services in order (`:107-122`), created `ConversationViewModel` with `wireAudioRouteCallbacks: false` (`:137-151`), `WalkieViewModel` (`:152-161`), then `wireSystemIntegrations()` (`:177`). `wireSystemIntegrations()` installs `audioRoute.onRouteDidChange/onAutoCarProfileChanged/onHardwareMuteChanged/onInterruptionChanged/onMediaServicesReset` forwarding to Walkie or Conversation (`:284-318`), network recovery hooks (`:321-331`), app-intent hooks (`:348-355`), and `KhuuLiveActivityActionBus.shared.onAction` (`:356-375`). The `willTerminate`/memory-warning observers are retained in `lifecycleTokens` (`:377-404`).
9. CarPlay button actions route through `KhuuCarPlayTemplateBuilder.makeActions` (`Khuu/CarPlay/KhuuCarPlayTemplateBuilder.swift:91-106`) → `KhuuLiveActivityActionBus.shared.dispatch(action)` → `AppContainer` closure (`:356-375`): `.startLive` schedules `Task { await conversationVM.startAutoLive() }` only when `!isAutoLiveActive`; `.toggleMute` requires `isAutoLiveActive` → `toggleMute`; `.replayLast` requires `liveMode != nil` → `replayLastIncomingTurn`; `.stopLive` requires `liveMode != nil` → `stopLiveSession`. `startAutoLive()` (`ConversationViewModel.swift:657-741`) creates the WebSocket, activates audio route/engine, sets idle timer, starts watchdog/prune tasks, and calls `activateCarPlaySurfaces()` (`:740`), which calls `nowPlaying.activate`, `liveActivity.start`, and `syncCarPlayAppBridge` (`:2767-2775`).

### 1.2 Connect / disconnect / reconnect

- Connect paths: two `didConnect` overloads both call `connect` (`KhuuCarPlaySceneDelegate.swift:36-49`). `guard self.interfaceController == nil` prevents duplicate bridge observers and duplicate root-template installation if both overloads fire (`:68-71`).
- Disconnect paths: both `didDisconnectInterfaceController` overloads call `disconnect()` (`:51-64`). `disconnect()` removes the bridge observer by ID (`:107-111`), clears `interfaceController`, `liveTemplate`, `historyTemplate`, and all `lastApplied*` caches (`:112-117`). The observer closure itself captures `[weak self]` (`:101`).
- Reconnect: `interfaceController` is nil after `disconnect`, so a subsequent `connect` builds fresh templates from the latest `KhuuCarPlayAppBridge.shared.state`, sets root, re-adds one observer ID, and applies the state (`:68-105`).
- Bridge state during scene absence: `KhuuCarPlayAppBridge.update` still runs from `ConversationViewModel` while no observer is attached; `state`/`lastDeliveredState` advance, and `deliver` iterates an empty observers dictionary (`KhuuCarPlayAppBridge.swift:39-52,87-93`). On reconnect, `connect` applies current `state` explicitly (`KhuuCarPlaySceneDelegate.swift:104`).
- History detail navigation: list item handler calls `pushHistoryDetail(summary)` (`KhuuCarPlaySceneDelegate.swift:143-144`), which pushes a new `CPInformationTemplate` on the current `interfaceController` (`:151-155`). No pop/stack-bound logic exists here; rapid repeated taps could push duplicates (not a time-dependent degradation mechanism).

### 1.3 Background / foreground

- The CarPlay scene delegate implements **no** `sceneDidBecomeActive`/`sceneDidEnterBackground`/phase handling. CarPlay template scene lifecycle is only connect/disconnect in this file (`KhuuCarPlaySceneDelegate.swift:22-64`).
- Foreground/background hooks are attached to the SwiftUI phone scene inside `RootContentView` (`Khuu/App/KhuuApp.swift:104-116`): on `.active` → `AppContainer.handleSceneDidBecomeActive()` (`AppContainer.swift:256-272`); on `.background` → `AppContainer.handleSceneDidEnterBackground()` (`:274-280`); `.inactive` ignored. On a cold CarPlay-only launch where the phone scene never becomes active, these phone-scene hooks may never fire; the only launch-time route refresh is `onAppLaunch()` (`:184-185`).
- `handleSceneDidBecomeActive()` refreshes route snapshot and auto-switches car audio (`:258-259`), resumes nearby discovery (`:260`), updates Walkie visibility/reconnect (`:261-262`), updates idle timer if auto live/manual/recording (`:263-265`), and handles queued app intents (`:266-271`).
- `handleSceneDidEnterBackground()` disables idle timer, hides Walkie, pauses nearby discovery, and flushes pending persistence (`:274-280`). It does **not** stop or throttle the live session, CarPlay surface sync, Now Playing, or ActivityKit; live audio continues in background via `UIBackgroundModes: audio` (`Info.plist:88-91`).
- `UIApplication.willTerminateNotification` terminates Live Activity/Now Playing (`AppContainer.swift:377-391`); memory warning trims TTS caches (`:393-404`).

### 1.4 Audio route activation on cold launch / CarPlay connect

- `AudioRouteController.init` refreshes route snapshot and installs `routeChange`, input-mute, interruption, media-services-reset, resign/become-active observers once into `RouteObserverTokenBag` (`Khuu/Audio/AudioRouteController.swift:331-334,1015-1119`).
- On launch/scene active, `syncAutoCarAudioProfileIfNeeded()` decides whether to switch profile (`:979-1012`) and invokes `apply(profile: .carAudio)` if audio is active, or updates preferred fields + `refreshRouteSnapshot()` + `onRouteDidChange?()` if idle; then invokes `onAutoCarProfileChanged?` (`:1011`). `AppContainer` forwards that to `ConversationViewModel.handleAutoCarProfileChanged` (`AppContainer.swift:292-294`, `ConversationViewModel.swift:517-529`), which shows a toast (id `"car-audio-route"`) and, if auto live is active, calls `syncCarPlaySurfaces(immediate: true)`.
- On session start (`startAutoLive`), `ConversationViewModel` calls `audioRoute.ensureActive(profile: desiredCaptureProfile, intent: .tabletopFarField)` (`:728`), then `setHardwareInputMuted(false)` (`:729`), computes `activeSessionSampleRateHz = audioRoute.isNarrowbandHardware ? 8_000 : 16_000` (`:730`), `syncAudioConfig()` (`:731`), then later `activateCarPlaySurfaces()` (`:740`). `desiredCaptureProfile` returns `audioRoute.activeProfile` when `isCarAudioRoute` is true, otherwise the user-preferred profile (`:408-411`).
- `AudioRouteController.ensureActive` short-circuits when already configured, active, same profile/intent, not probing, and effective profile matches (`:457-467`); otherwise `apply(profile:intent:)` (`:469-592`) tears down mic-mode probe/shared-AirPods state, sets `isSessionActive = false`, `isSessionDesiredActive = true`, resets `isSessionConfiguredForEffectiveProfile`, and configures `AVAudioSession` per profile. For `.carAudio`, `configureCarAudio` (`:854-869`) sets `.playAndRecord`/`.voiceChat` with `[.allowBluetoothHFP, .defaultToSpeaker]`, preferred 48 kHz/10 ms, activates the session, and prefers `.carAudio` input if present.
- After `apply`, it calls `refreshRouteSnapshot()` (`:590`) and `onRouteDidChange?()` (`:591`). `AppContainer` forwards route changes to `ConversationViewModel.handleAudioRouteDidChange()` (`AppContainer.swift:284-291`, `ConversationViewModel.swift:485-515`). That handler resets `runtimeEchoLeak = false` (`:489`), may update shared-AirPods warning (`:490-498`), computes desired 8 kHz/16 kHz rate (`:499`), and on mismatch sets `activeSessionSampleRateHz`, calls `syncAudioConfig()`, restarts capture (`audioEngine.startCapture(clearManualBuffer: false)`), updates WS options, calls `ws.forceReconnect(reason: .sampleRateChanged)`, calls `syncCarPlaySurfaces(immediate: true)`, and returns (`:500-509`). Otherwise it calls `syncAudioConfig()` and, if active, `syncCarPlaySurfaces(immediate: true)` (`:511-514`).
- Stopping live translation (`stopLiveSession(flushPlayback:deactivateAudioSession:)`, `ConversationViewModel.swift:943-1024`) cancels `carPlaySyncTask` (`:968-969`), cancels engine/tasks/watchdogs, disconnects socket, flushes/stops playback, optionally `audioRoute.deactivate()` (`:988-990`), then `nowPlaying?.deactivate()` (`:1005`), `liveActivity?.end()` (`:1006`), and pushes an idle bridge state `syncCarPlayAppBridge(snapshot: nil)` (`:1023`).

---

## Required Trace 2 — Update path from server/capture event to CarPlay template (all MainActor hops and recomputation)

### 2.1 Capture path

1. `ConversationViewModel.bindAudioEngineCallbacks()` (`ConversationViewModel.swift:1621-1707`) installs callbacks on the shared engine via `acquireOwnership(.conversation, callbacks:)` (`:1706`; engine ownership implementation `LiveAudioEngine.swift:599-627`). `onCaptureFrame` is nonisolated (`ConversationViewModel.swift:1623-1625`, implementation `:1823-1869`):
   - `handleCaptureFrameFromAudioThread` runs on the audio callback thread: feeds `handshakeBuffer.acceptCapturedFrames` and sends audio WS frames (`:1824-1827`).
   - If `event.shouldUpdateUI` (meter-throttled in engine; `LiveAudioEngine.swift:1960-1968,2110-2143`), it creates a `Task { @MainActor [weak self] ... }` (`ConversationViewModel.swift:1829-1868`) that updates `audioLevel`, `isVoiceDetected`, and ~10 `diagnostics` fields (`:1831-1845`), updates speech-gate haptics (`:1847-1854`), and may call `updateLiveState(.speaking/.listening)` (`:1857-1867`). **No CarPlay surface sync is called from this capture-frame handler**; the status change only reaches CarPlay on the next server transcript sync (or explicit immediate call).
   - Other engine callbacks: `onPlaybackStateChanged` hops via `Task { @MainActor }` (`:1626-1664`) and calls `syncCarPlaySurfaces(immediate: true)` whenever `isAutoLiveActive` (`:1631-1633`). `onEngineError` (`:1665-1669`), `onMutedSpeechDetected` (`:1670-1685`), `onAmbientNoisyChanged` (`:1686-1698`, also calls `syncAudioConfig()` and sends `ambientUpdate`), and `onStateChanged` (`:1699-1704`, calls `syncAudioConfig()`) also hop to MainActor.
2. `LiveWebSocketClient` frame delivery is wired as `ws.onFrame = { [weak self] frame in Task { @MainActor [weak self] in self?.handleServerFrame(frame) } }` (`ConversationViewModel.swift:1719-1723`). Every server frame creates a new MainActor task (audio frames included).

### 2.2 Server frame branches that update CarPlay

`handleServerFrame` (`ConversationViewModel.swift:1871-2181`) runs on the MainActor:

- `.ready` (`:1879-1922`): updates `diagnostics`, `syncAudioConfig()` (`:1897`); for auto mode calls `updateLiveState`, drains handshake (`:1898-1908`), then `syncCarPlaySurfaces(immediate: true)` (`:1909`).
- `.inputTranscript` (`:1924-1978`): mutates `turnBuffer` (provisional/append input, metadata, identity), copies `activeTurns = turnBuffer.getActiveTurns()` (`:1975`), then if active `syncCarPlaySurfaces(immediate: false)` (`:1976-1978`).
- `.outputTranscript` (`:1980-2020`): cancels manual fallback if needed; calls `audioEngine.setModelResponding(true)` (`:1988`, audio-shard note); appends output to `turnBuffer`; if final token sets `activeTurns = getActiveTurns()` else schedules `scheduleVolatileCaptionFlush()` (`:2004-2008`); updates diagnostics `firstAudioLatencyMs`, `updateLiveState(.translating)` (`:2009-2017`), then `syncCarPlaySurfaces(immediate: false)` if active (`:2018-2020`). `scheduleVolatileCaptionFlush` (`:2222-2233`) creates a 150 ms debounce `Task { @MainActor }` that reassigns `activeTurns` and calls `syncCarPlaySurfaces(immediate: false)`.
- `.audio` (`:2022-2029`): if auto play and not interrupted → `audioEngine.setModelResponding(true)`, resolve target bus, `noteLivePlaybackChunk` (`:2245-2270`, records progress and calls `startPlaybackProgressLoop()`), `audioEngine.enqueueLivePCM24k(...)`. No CarPlay sync here.
- `.turnProgress` (`:2031-2033`): `audioEngine.noteModelProgress()`, `turnBuffer.touchTurn`. No sync.
- `.turnComplete` (`:2035-2129`): cancels volatile debounce, takes captured PCM, completes/drains turn buffer, updates `activeTurns` (`:2053-2058`), builds `ConversationTurn`, calls `appendTurn(newTurn)` (`:2093`) → mutates/persists `turns` and calls `syncCarPlayAppBridge()` (`:2487`, which builds a fresh snapshot if active via `currentCarPlaySnapshot()` at `:2811`), may enqueue phonetic enrichment and play haptic; for auto mode calls `updateLiveState` and `syncCarPlaySurfaces(immediate: true)` (`:2126-2129`). Thus a turn commit can compute/apply surfaces twice (bridge sync in `appendTurn` + immediate sync later), though bridge dedups identical snapshots.
- `.onReconnecting` closure (`:1730-1761`): hops to MainActor, resets active turn/handshake/playback progress, then `syncCarPlaySurfaces(immediate: true)` (`:1760`). `.onDisconnected` (`:1763-1767`) → `handleSocketDisconnected` (`:2306-2338`).
- Other routes/network/mute/interruption handlers call `syncCarPlaySurfaces(immediate: true)` at `:508,513,527,545,577,589,633,641,934,1632,1760,1909,2128,2457`; `persistSettings` (`:332`), `clearConversation` (`:454`), phonetic enrichment (`:2457/2459`), `appendTurn` (`:2487`), `stopLiveSession` (`:1023`).

### 2.3 Snapshot construction (`currentCarPlaySnapshot` → `CarPlaySurfaceSnapshot.build`)

- `currentCarPlaySnapshot()` (`ConversationViewModel.swift:2754-2765`) passes `liveState`, `isMicMuted`, `isPlayingLiveAudio`, `settings`, `activeTurns`, `turns`, `isCarAudio: audioRoute.isCarAudioRoute || audioRoute.effectiveProfile == .carAudio`, `carPortName`.
- `CarPlaySurfaceSnapshot.build` (`Khuu/Audio/NowPlayingCardRenderer.swift:160-259`):
  - `partnerCode = settings.partnerLanguage == .et ? .et : .en` (`:170`).
  - Maps **all** `activeTurns` through `LiveTurnLanguageResolver.resolve` (`:173-174`); each `resolve` creates `snapshot.input + (snapshot.provisionalInput ?? "")` and `snapshot.output` (`committedText + volatileTailText` via computed getter in `LiveTurnBuffer.swift:41-46`) and may run regex language detection (`LiveTurnLanguageResolver.swift:16-64,87-109`). Then selects `.last` with non-empty output or combined input (`:175-178`). `activeTurns` is bounded by `LiveTurnBuffer.maxBufferedTurns = 8` (`LiveTurnBuffer.swift:100-127`) but can contain up to 8 buffered snapshots if older turns are not removed by matching `completeTurnOrDrain`.
  - Active branch sanitizes combined input (maxLength 140, maxUTF8Bytes 600) and output (180/900) (`:183-184`), resolves speaker name (also sanitized to 32/96, `:187-191,303-313`), returns snapshot with `isStreamingPartial: true`, `turnSequence: turns.count + 1` (`:192-210`).
  - Else latest committed turn branch sanitizes original/translated/phonetic (`:213-237`), `isStreamingPartial: false`, `turnSequence: turns.count`.
  - Else idle branch sanitizes speaker name (`:240-258`).
  - `sanitize` (`:263-301`) replaces newlines, splits on whitespace, joins, trims, then if over char/UTF-8 budget loops scalar-by-scalar (O(n) in text length); note sanitized outputs are re-sanitized later in `LiveActivityController.makeContentState` (`LiveActivityController.swift:105-138`).
- `CarPlaySurfaceSnapshot` fields (status, muted, playing, langs, partner lang, speakerName, original/translated/phonetic, tone, gathering, isCarAudio, carPortName, voiceOutputEnabled, isStreamingPartial, turnSequence) are immutable (`NowPlayingCardRenderer.swift:7-62`).

### 2.4 Coalescing/sync path

1. `syncCarPlaySurfaces(immediate:)` (`ConversationViewModel.swift:2784-2807`): `guard isAutoLiveActive` (`:2785`); reads monotonic ms (`:2786`); if `!immediate` and elapsed < `carPlaySurfaceSyncMinIntervalMs` (120 ms, `:98`), schedules at most one `carPlaySyncTask` (`Task { @MainActor }`) sleeping `max(20, 120 - elapsed)` (`:2791-2799`); the task then sets `carPlaySyncTask = nil`, updates `lastCarPlaySurfaceSyncMs`, and calls `performCarPlaySurfaceSync(immediate: false)`. If immediate or interval elapsed: cancels any pending task, clears it, stamps `lastCarPlaySurfaceSyncMs = nowMs`, calls `performCarPlaySurfaceSync(immediate:)` (`:2803-2806`).
2. `performCarPlaySurfaceSync(immediate:)` (`:2777-2782`): builds one `CarPlaySurfaceSnapshot`; calls `nowPlaying?.activate(snapshot:)`; `liveActivity?.update(snapshot: immediate:)`; `syncCarPlayAppBridge(snapshot:)`.
3. `syncCarPlayAppBridge` (`:2809-2816`): `active = isAutoLiveActive`; resolved snapshot = argument, or `currentCarPlaySnapshot()` if active; `KhuuCarPlayAppBridge.shared.update(snapshot:recentTurns: turns,isSessionActive: active)`.
4. `KhuuCarPlayAppBridge.update` (`KhuuCarPlayAppBridge.swift:39-52`): builds `KhuuCarPlayAppState(snapshot, recentTurns, isSessionActive)`, returns if `next == state` (`:49`), assigns `state = next` (`:50`), calls `scheduleDelivery(for:)` (`:51`).
5. `scheduleDelivery` (`:65-85`): computes `nowMs`; `isStreamingPartial = next.isSessionActive && next.snapshot?.isStreamingPartial == true && next.recentTurns == lastDeliveredState.recentTurns` (`:67-69`). If not streaming partial, first delivery, or elapsed ≥ 150 ms (`:70`): cancels trailing task, delivers `next` immediately (`:71-74`). Otherwise, if no trailing task, creates `trailingTask = Task { @MainActor ... }` sleeping `max(20, 150 - elapsed)` (`:76-84`); on wake sets `trailingTask = nil`, returns if `state == lastDeliveredState`, else delivers latest `self.state` (`:80-83`). `deliver` updates `lastDeliveredState`/`lastDeliveredAtMs` and synchronously invokes each observer (`:87-93`).
6. Observer in scene delegate (`KhuuCarPlaySceneDelegate.swift:101-103`) calls `apply(state)` on the MainActor:
   - Guard templates exist (`:121`); `liveContent` recomputes from snapshot (`:125-128`); compare `lastAppliedLiveContent` and call `KhuuCarPlayTemplateBuilder.apply` (`:129-132`), which reassigns `template.items` and `template.actions` (`KhuuCarPlayTemplateBuilder.swift:15-18`, items/actions built from content at `:87-106`).
   - Full-history compare `lastAppliedRecentTurns.map { $0 != state.recentTurns } ?? true` (`KhuuCarPlaySceneDelegate.swift:136`); if changed, compute `historySummaries(from: state.recentTurns)` (`:139`, implementation `KhuuCarPlayContentBuilder.swift:126-149`, limit 20 newest non-empty, 3 `sanitize` calls each), compare `lastAppliedHistorySummaries`, and if changed call `historyTemplate.updateSections([makeHistorySection(...)])` (`:142-146`, section builds up to `CPListTemplate.maximumItemCount` `CPListItem`s with handlers `KhuuCarPlayTemplateBuilder.swift:33-60`).
7. History detail selection pushes `CPInformationTemplate` via `interfaceController.pushTemplate` (`:151-155`).

### 2.5 Recomputation/main-actor hop inventory (with limits)

| Stage | Location | MainActor hop? | Work per update | Bound / growth |
|---|---|---|---|---|
| Server/capture frame arrival | `ConversationViewModel.swift:1719-1723`, `:1829-1868`, `:1627-1664` | New `Task { @MainActor }` per frame/event | Frame dispatch; diagnostics updates | Unbounded per-frame task queue (network/UI shards); capture UI `shouldUpdateUI` meter-throttled in engine |
| Snapshot build | `NowPlayingCardRenderer.swift:160-259`; `LiveTurnLanguageResolver.swift:9-65` | Already on MainActor (called from frame task / trailing task) | Map all `activeTurns` (≤8) through resolver with string copies; sanitize selected text O(L) | Active turns ≤8; per-text O(L) per sync (~8.33 Hz); ignores `turns` array beyond `.last` |
| VM surface throttle | `ConversationViewModel.swift:2784-2806` | Trailing `Task @MainActor` | Throttle 120 ms; cancellation/replacement | ≤~8.33 syncs/s |
| Now Playing update | `NowPlayingSessionController.swift:87-132,158-235` | Entry on MainActor; artwork detached `.userInitiated`, back via `MainActor.run` | Snapshot equality; metadata write ≤5.5 Hz; 600×600 render ≤3.3 Hz | Continuous while streaming; cached artwork/queued latest |
| Live Activity update | `LiveActivityController.swift:348-395,150-203` | Entry on MainActor; trailing task `@MainActor`; pump async | `makeContentState` sanitize 5 fields; `ActivityAuthorizationInfo` query; gate 180 ms; serialized pump keeps newest | ≤~5.55 updates/s; heartbeat 45 s; no session budget |
| Bridge update | `KhuuCarPlayAppBridge.swift:39-93` | MainActor; trailing `Task @MainActor` | State build + snapshot equality; full `recentTurns` equality per streaming input (F5-01); 150 ms throttle | ≤~6.67 deliveries/s; history compare O(T ≤50 × fields) |
| Scene apply | `KhuuCarPlaySceneDelegate.swift:120-149` | MainActor (synchronous observer) | `liveContent` (calls `makeContentState` again); template apply allocations/property sets; full `recentTurns` equality; on commit history rebuild (≤20 summaries, ≤20 items) | Live content ~6.67 Hz; history per commit |

---

## Required Trace 3 — CarPlay UI throttling / coalescing analysis

### 3.1 Coalescing correctness

- **VM throttle (`ConversationViewModel.swift:2784-2807`)**: leading edge immediate when interval elapsed or `immediate == true`; trailing edge at most one task with delay `max(20, 120 - elapsed)`; immediate call cancels trailing and performs now; stop cancels trailing (`:968-969`). Correctly collapses bursts to ≤~8.33/s and preserves the latest snapshot (trailing calls `performCarPlaySurfaceSync` which rebuilds from current VM state). Edge: if the trailing task wakes and `isAutoLiveActive` became false without `stopLiveSession`, it returns before clearing `carPlaySyncTask` (`:2795`) — session stop cancels it (`:968`), so only a nonstandard state change leaving `liveMode == "auto"` but idle would leave stale task reference; no observed path sets liveMode auto + idle except stop which cancels.
- **Bridge throttle (`KhuuCarPlayAppBridge.swift:65-85`)**: leading edge if not streaming partial / first / ≥150 ms; trailing task carries `self.state` latest; equal-delivery guard (`state != lastDeliveredState`); immediate delivery cancels trailing; non-streaming changes bypass coalescing. No starvation/dropped-latest bug observed; the main defect is that its `isStreamingPartial` check performs full `recentTurns` equality on every input update (F5-01).
- **Now Playing artwork (`NowPlayingSessionController.swift:96-132,158-219`)**: single-flight (`isRenderingArtwork`) + `queuedArtworkSnapshot` latest-only; trailing redraw task for 300 ms partial floor; `artworkRenderGeneration` guards stale completion; `deactivate()` resets generation/tasks (lines `:135-156`). One subtle path: `isRenderingArtwork = false` is only executed after the `guard self.isActive && self.isEnabled && generation == expectedGen` succeeds (`:189-196`); if `deactivate()` happens while a render is in flight, `deactivate` itself sets `isRenderingArtwork = false` (`:145`), so recovery is covered; if `isEnabled` is toggled false without deactivate while rendering, `update` guard returns and the render completion fails the guard leaving `isRenderingArtwork = true` until deactivate/activate — potential stuck-render edge if settings toggle `nowPlayingEnabled` off then on while an artwork render is in flight, but toggling calls `persistSettings` → `nowPlaying?.isEnabled = false` and only `deactivate()` when disabled? `persistSettings` at `ConversationViewModel.swift:279-283` calls `nowPlaying.deactivate()` if disabled, so recovery occurs. Note as minor edge, not confirmed degradation.
- **Live Activity (`LiveActivityController.swift:21-36,185-203,348-395`)**: gate dedups exact states and defers trailing; `pendingUpdate` latest-only pump avoids stale queue; `immediate` bypasses interval on state/turn/mute/etc. Correctness of local coalescing is good; defect is sustained budget usage (F5-03) and `lastSubmittedState`/gate treating requested state as sent even if system defers.
- **`scheduleVolatileCaptionFlush` (`ConversationViewModel.swift:2222-2233`)**: single debounce 150 ms task; does not cancel on final token (redundant late sync), not accumulating.

### 3.2 Template reload frequency and content/history cost

- Live `CPInformationTemplate`: updated whenever `liveContent` changes, which during streaming speech is every bridge delivery (≤6.67 Hz; bridge delivery max 150 ms and VM sync 120 ms). Each update replaces all items (2–3 `CPInformationItem`s) and actions (2–3 `CPTextButton`s) including new closures (`KhuuCarPlayTemplateBuilder.swift:15-18,87-106`), even when only item 0 title/detail changes; actions are rebuilt although `buttons` (`Mute/Unmute`, `Replay`, `Stop`) rarely change. This is F5-02.
- History `CPListTemplate`: `historyLimit = 20` (`KhuuCarPlayContentBuilder.swift:62`); `historySummaries` iterates `turns.reversed()` until 20 non-empty summaries, sanitizing each text (≤180/140/140 chars and 900/600/420 bytes) (`:126-149`). `makeHistorySection` additionally prefixes by `max(1, CPListTemplate.maximumItemCount)` (`KhuuCarPlayTemplateBuilder.swift:37`) and creates new `CPListItem`s + handlers on every history update (`:39-53`). History is only rebuilt when `recentTurnsChanged` and summaries differ (`KhuuCarPlaySceneDelegate.swift:136-147`), i.e., per committed turn / phonetic enrichment, not per partial — bounded by 20 items and 50 stored turns. However, the `recentTurnsChanged` check itself runs on every partial delivery (F5-01).
- Content recomputation: every sync builds `CarPlaySurfaceSnapshot` (O(activeTurns×text) + sanitize), then `LiveActivityController.makeContentState` sanitizes all fields (in VM liveActivity path), then scene delegate `liveContent` calls `makeContentState` again (second sanitize) + builds items/buttons. For streaming text lengths bounded ~600/900 UTF-8 bytes for active/previous snapshot; cost is throughput, not unbounded memory. `historySummaries` is cached behind `lastAppliedHistorySummaries`.

### 3.3 Phone UI overlap and background behavior

- The phone UI and CarPlay mirroring share the single `@MainActor ConversationViewModel` (`@Observable`, `ConversationViewModel.swift:7-10`) and the MainActor is also where every server frame task and every audio meter UI update (`:1829-1868`) execute. CarPlay sync/template/Now Playing/Activity work therefore directly delays phone frame processing and UI observation churn; long conversations add full-history comparisons in the CarPlay path (F5-01) on the same executor budget.
- Background: `UIBackgroundModes` includes `audio` (`Info.plist:88-91`); `handleSceneDidEnterBackground` (`AppContainer.swift:274-280`) does not pause live translation or any CarPlay mirroring work. In a CarPlay-only cold launch, the phone `RootContentView` may never appear, so the phone `scenePhase` `.onChange` handlers (`KhuuApp.swift:104-116`) may not drive `handleSceneDidBecomeActive/EnterBackground`; CarPlay connect itself is the only scene event that triggers `ensureAppLaunchStarted()` (`KhuuCarPlaySceneDelegate.swift:24-34,68-70`). Forwarding phone background state does not throttle `syncCarPlaySurfaces`, Now Playing, or Live Activity; the only background change is idle-timer disable, Walkie hidden, nearby discovery paused, and persistence flush.

---

## Required Trace 4 — CarPlay audio routing analysis

### 4.1 Route detection and snapshot

- `CarAudioRouteDetection.detect` checks `inputs.first(.carAudio)` / `outputs.first(.carAudio)` for active route and also `availableInputs.first(.carAudio)` for availability; car port name from active output/input or available input (`Khuu/Audio/AudioRouteController.swift:161-189`).
- `refreshRouteSnapshot()` queries `AVAudioSession.sharedInstance()` (`:916-974`): builds input/output summaries (`:918-922`), Bluetooth flags (`:924-926`), external playback flag (`:928-932`), car detection (`:934-941`), clears `userOverrodeInCarSession` whenever `!isCarAudioAvailable` (`:942-944`), reconciles output channels/topology (`:950-959`), computes actual input sample rate (`:961-962`), `isNarrowbandHardware = isNarrowbandSampleRate(actualInputSampleRateHz, isBluetoothRoute, isCarAudioRoute)` where narrowband requires `(isBluetooth || isCarAudio) && sampleRate > 0 && <= 8_000` (`:336-344,963-967`), mic mode and latency floor (`:968-973`).

### 4.2 Auto profile switch and activation/deactivation churn

- `CarAudioAutoSwitchTransition.resolve` (`:202-226`) logic: if auto switch disabled → no target, preserve `savedPreCarProfile`; if car connected and not user-overridden → if active profile already `.carAudio`, no target (preserve saved), else target `.carAudio` with saved = current profile; when disconnected → if active `.carAudio` and saved pre-car exists, restore saved and clear saved; else no target. This state is mutated in `syncAutoCarAudioProfileIfNeeded()` (`:979-1012`), which guards `isApplyingAutoCarSwitch`, computes transition, writes `savedPreCarProfile` before any apply (`:988`), and if a target exists:
  - `isAudioActive = isSessionDesiredActive || isSessionActive || !activeActivityTokens.isEmpty || isMicModeProbeActive` (`:994-997`).
  - If active: `apply(profile: target, intent: activeCaptureIntent)` (`:999-1000`) — full `AVAudioSession` reconfiguration/activation (and `onRouteDidChange` from within `apply`).
  - If idle: sets `activeProfile/effectiveProfile = target`, clears fallback/error, refreshes snapshot, calls `onRouteDidChange?()` (`:1001-1009`), without touching `AVAudioSession`.
  - Clears `isApplyingAutoCarSwitch`, then calls `onAutoCarProfileChanged?(switchedToCar, portLabel)` (`:1010-1011`).
- Call sites: `AppContainer.onAppLaunch` (`:184-185`), `AppContainer.handleSceneDidBecomeActive` (`:258-259`), `AudioRouteController.didBecomeActiveNotification` handler when `isSessionDesiredActive` (`:1077-1084`), and every `handleRouteChangeNotification` when `isSessionDesiredActive` (`:1121-1181`); also settings sheets (`ServerConnectionSheet.swift:338`, `LiveSettingsSheet.swift:435`).
- `apply(profile:intent:)` (`:469-592`): stops mic-mode probe, cancels shared-AirPods rechecks when profile != `.sharedAirPods`, resets `isSessionConfiguredForEffectiveProfile = false`, `isSessionActive = false`, `isSessionDesiredActive = true`, updates active profile/intent, clears fallback/error, stamps `lastSelfApplyUptime` (`:490`), then per-profile:
  - `.carAudio` calls `configureCarAudio(session:)` (`:854-869`): `setCategory(.playAndRecord, mode: .voiceChat, options: [.allowBluetoothHFP, .defaultToSpeaker])`, `setPreferredSampleRate(48_000)`, `setPreferredIOBufferDuration(0.010)`, `setAllowHapticsAndSystemSoundsDuringRecording(true)`, `setActive(true, options: [])`, then prefers `availableInputs.first(where: .carAudio)` via `setPreferredInput`, otherwise `setPreferredInput(nil)`. Does not use `.mixWithOthers` so CarPlay Now Playing/steering-wheel controls stay with Khuu (`:851-853`).
  - Success sets `isSessionConfiguredForEffectiveProfile = true`, `isSessionActive = true` (`:574-575`); failure clears desired/configured/active flags, cancels shared-AirPods rechecks, attempts deactivation (`:576-587`).
  - Always ends with `refreshRouteSnapshot()` and `onRouteDidChange?()` (`:589-591`).
- `ensureActive` (`:455-467`) returns early only if configured+active+same profile/intent+not probing+effective profile matches (or shared AirPods special case), avoiding redundant `AVAudioSession` calls. `deactivate()` (`:594-616`) stops probe/rechecks, clears activity tokens, resets all session flags, deactivates hardware only if any session flag active (`:600-614`), and refreshes snapshot (`:615`).
- `handleRouteChangeNotification` (`:1121-1181`): captures previous route signature (`currentRouteSignature`, `:903-914`), refreshes snapshot (`:1124`), computes next signature (`:1125`), suppresses `.categoryChange`/`.override` notifications within 0.35 s of `lastSelfApplyUptime` when signatures equal (`:1127-1133`), reevaluates DualRoute/Shared AirPods special cases (`:1135-1175`), then if `isSessionDesiredActive` runs `syncAutoCarAudioProfileIfNeeded()`; if it did not auto-switch, calls `onRouteDidChange?()` (`:1177-1180`).
- Interruption handling (`handleInterruption`, `:1194-1211`): on `.began` marks session configured/active false and calls `onInterruptionChanged?(true, false)`; on `.ended` computes `shouldResume`, and if `shouldResume && isSessionDesiredActive` calls `apply(profile: activeProfile, intent: activeCaptureIntent)` (`:1204-1206`), then `onInterruptionChanged?(false, shouldResume)`. In `ConversationViewModel.handleAudioInterruption` (`:531-580`), `.began` sends `cancelPlayback`, mutes/stops capture/flushes playback and syncs CarPlay immediately (`:533-545`); `.ended` with resume calls `audioRoute.ensureActive(profile: desiredCaptureProfile, intent: .tabletopFarField)` + `audioEngine.startCapture(clearManualBuffer: false)` (`:561-562`) and restores mute; without resume it leaves muted and syncs CarPlay (`:568-578`).
- Media services reset: observer resets configured/active, re-applies active profile if desired, refreshes otherwise, then calls `onMediaServicesReset?` (`:1052-1066`); `AppContainer` stops engine, restarts haptics, forwards to VM (`AppContainer.swift:309-318`); VM `handleMediaServicesReset` (`:582-595`) calls `audioRoute.ensureActive`, `syncAudioConfig`, `setMuted`, `startCapture`, and syncs CarPlay immediate.
- `handleAutoCarProfileChanged(connected:portName:)` (`ConversationViewModel.swift:517-529`) shows/queues the `"car-audio-route"` toast and calls `syncCarPlaySurfaces(immediate: true)` if active; it does not itself configure audio (configuration already happened in `apply` or idle field update). On disconnect, `refreshRouteSnapshot` clears `userOverrodeInCarSession` (`AudioRouteController.swift:942-944`), so a subsequent reconnect re-enables auto-switch unless the user selects a non-car profile while `isCarAudioAvailable` is true (`setPreferredProfile`, `:432-453`; `apply`, `:475-482`).

### 4.3 Routing interaction with CarPlay surface updates and observed risks

- A CarPlay connect/disconnect while active runs `apply(profile:)` → `refreshRouteSnapshot()` → `onRouteDidChange?()` → `ConversationViewModel.handleAudioRouteDidChange()` (`:485-515`). That handler resets `runtimeEchoLeak` (`:489`) and calls `syncAudioConfig()` (`:511`). If `activeSessionSampleRateHz` differs from the rate implied by `audioRoute.isNarrowbandHardware` (`:499-500`), it also calls `audioEngine.startCapture(clearManualBuffer: false)`, `ws.updateOptions`, `ws.forceReconnect(reason: .sampleRateChanged)`, `syncCarPlaySurfaces(immediate: true)` (`:503-508`). `onReconnecting` in VM clears active turn buffer/handshake/playback-progress state and syncs CarPlay immediately (`:1730-1760`).
- `handleAutoCarProfileChanged` fires after `syncAutoCarAudioProfileIfNeeded` finishes (`AudioRouteController.swift:1011`), so on a profile switch during active live the VM performs one immediate CarPlay sync from `apply`'s `onRouteDidChange` and another from `handleAutoCarProfileChanged` (`ConversationViewModel.swift:527`), doubling immediate snapshot/Now Playing/Activity sync work for that event (no accumulation; single extra update per switch).
- The route/sample-rate reconnect reset is a plausible S3/S1/S2 coupling when route notifications recur (see Leads), but the static code alone does not prove repeated oscillations on a CarPlay head unit; it is listed under Leads rather than as a confirmed progressive finding.

---

## Leads not meeting evidence bar

1. **CarPlay route-change / sample-rate reconnect churn (S1-Live/S2-CarPlay/S3-Network) — missing proof: hardware `AVAudioSession` route-change logs / actual CarPlay sample-rate sequence.**
   - Code path exists: `AudioRouteController.handleRouteChangeNotification` (`Khuu/Audio/AudioRouteController.swift:1121-1181`) calls `syncAutoCarAudioProfileIfNeeded` on every route change while desired-active; `ConversationViewModel.handleAudioRouteDidChange` (`ConversationViewModel.swift:499-509`) calls `audioEngine.startCapture(clearManualBuffer: false)` + `ws.forceReconnect(reason: .sampleRateChanged)` whenever `activeSessionSampleRateHz != desiredRate` computed from `audioRoute.isNarrowbandHardware`. Reconnect clears turn buffer/handshake/playback progress and syncing CarPlay immediate (`ConversationViewModel.swift:1730-1760`). If a head unit transiently reports an 8 kHz carAudio rate then settles to 48 kHz (or vice versa) across route notifications, each transition tears down capture and reconnects the server session, resetting transcript/echo/progress state and losing adaptive context; repeated over a drive this would look like progressive latency/accuracy degradation. Missing: actual device logs showing `isNarrowbandHardware` flapping or route notifications recurring; not statically provable from `AudioRouteController` alone.
2. **Auto-car override reset on transient `isCarAudioAvailable == false` (S2-CarPlay/S1-Live) — missing proof of transient availability flaps.**
   - `refreshRouteSnapshot` clears `userOverrodeInCarSession = false` whenever `!isCarAudioAvailable` (`AudioRouteController.swift:942-944`); `syncAutoCarAudioProfileIfNeeded` then restores `savedPreCarProfile` and clears it (`:979-1012`), and on next car-available notification switches back to `.carAudio` with full `apply` (`:999-1000`). If CarPlay audio route availability flickers during route settling/background transitions, this creates repeated profile re-applies and CarPlay surface syncs. Missing: observed dedicated `isCarAudioAvailable`/route-change trace on device.
3. **Bridge observer dictionary slot if scene disconnects via `sceneDidDisconnect` only (S2) — missing proof of UIKit lifecycle path.**
   - `KhuuCarPlaySceneDelegate` only removes `bridgeObserverId` in its two `templateApplicationScene(...didDisconnectInterfaceController...)` methods (`KhuuCarPlaySceneDelegate.swift:51-64,107-118`); it does not implement `UISceneDelegate.sceneDidDisconnect`. If iOS ever tears down a CarPlay scene via `sceneDidDisconnect` without a template-disconnect callback, the singleton bridge would retain an observer entry whose closure captures `[weak self]` (`:101-103`) — the delegate itself is not strongly retained, and the entry is one small closure per abandoned scene, so this is at most a minor dictionary leak, not a minutes-scale degradation mechanism. Missing: UIKit lifecycle observation on device/simulator.
4. **CarPlay template update head-unit backpressure/queueing (S2) — missing proof of actual head-unit/IPC serialization and update latency.**
   - The code has no acknowledgement/completion handling for `CPInformationTemplate.items/actions` setters (`KhuuCarPlayTemplateBuilder.swift:15-18`) and dispatches updates at ≤6.7 Hz (F5-02). Whether CarPlay framework/head unit queues or drops these and how latency grows requires a real CarPlay head unit/instrumentation; kept as part of F5-02 mechanism, not a separate quantified finding.
5. **Historical transcript equivalence: `LiveTurnBuffer.pruneStaleTurnIds` only prunes turns with empty output (`Packages/KhuuCore/Sources/KhuuCore/Core/LiveTurnBuffer.swift:500-517`); non-empty uncompleted turns remain until 8-turn eviction, and `getActiveTurns` feeds `CarPlaySurfaceSnapshot.build`/`LiveTurnLanguageResolver.resolve` for all retained turns (`Khuu/Audio/NowPlayingCardRenderer.swift:173-178`).** Missing: server trace proving `turnComplete` is missing/mismatched in normal operation (could otherwise be a bug only on abnormal paths); also belongs to shards 1/2. Handoff below.
6. **CarPlay cold-launch phone-scene-absent behavior for phone-only lifecycle hooks** — `KhuuApp` attaches `scenePhase` handlers only in the SwiftUI phone scene (`Khuu/App/KhuuApp.swift:92-127`); on CarPlay-only launch the phone scene may never run those handlers. This affects initial route refresh? `onAppLaunch` already calls route refresh and auto-car sync (`AppContainer.swift:184-185`), so no confirmed degradation; missing runtime proof of a phone-scene-absent path that actually needs those hooks.

---

## Cross-shard handoffs

- **To inv-cycle-diff / inv-queues-latency (shards 1/2):**
  - `LiveTurnBuffer.pruneStaleTurnIds` only drops turns whose output is empty (`Packages/KhuuCore/Sources/KhuuCore/Core/LiveTurnBuffer.swift:500-517`); turns with output persist until matching `completeTurnOrDrain` or 8-turn eviction (`:122-125,366-376`). `ConversationViewModel.handleServerFrame .turnComplete` passes server `turnId` and only drains when missing in manual mode (`ConversationViewModel.swift:2053-2056`). Stale non-empty active turns feed every CarPlay snapshot build (`NowPlayingCardRenderer.swift:173-178`) and may also feed UI/other reducers.
  - `ConversationViewModel.handleServerFrame` `.audio`/`.outputTranscript` call `audioEngine.setModelResponding(true)` per token (`ConversationViewModel.swift:1988,2024`); `LiveAudioEngine.setModelResponding` schedules a deadline work item per token (`LiveAudioEngine.swift:861-877,964-983`).
  - Playback progress loop every 250 ms (`ConversationViewModel.swift:2287-2304`) and WS sends; `LiveActivityController`/`NowPlaying` cadence in F5-03/F5-04 overlaps shard 2.
- **To inv-context-accuracy (shard 3):**
  - Route/sample-rate `ws.forceReconnect(reason: .sampleRateChanged)` (`ConversationViewModel.swift:500-509`) and network forceReconnect (`:640-648`) rebuild session options with only recent 8 turns context (`buildSessionStartOptions`; recentContextMessages limit 8 at `:2503-2511`); repeated reconnects can reset server context/adaptation, affecting S1/S3 accuracy.
- **To inv-audio-echo (shard 4):**
  - `AudioRouteController.configureCarAudio` category/mode/options (`AudioRouteController.swift:854-869`), `apply`/`deactivate` session lifecycle (`:469-616`), route-change suppression/rechecks (`:1121-1181`), interruption/mediaserver observers (`:1042-1066,1194-1211`), and `ConversationViewModel.handleAudioRouteDidChange` resetting `runtimeEchoLeak` + `syncAudioConfig` + capture restart/reconnect (`ConversationViewModel.swift:485-515`). Echo/route profile details belong to shard 4; CarPlay-specific surface amplification is documented here.
- **To inv-network-recovery (shard 6):**
  - `ws.onFrame` wraps every incoming frame in a new `Task { @MainActor }` (`ConversationViewModel.swift:1719-1723`), so server frame delivery has no coalescing/backpressure and shares the MainActor with CarPlay template/Now Playing/Activity work (F5-01..F5-04).
  - Reconnect triggers clear active turns/handshake/playback progress and immediately sync CarPlay (`ConversationViewModel.swift:1730-1760`); `handleNetworkBecameOnline/InterfaceChanged` force reconnect and sync (`:636-649`). `/ready` immediately syncs CarPlay (`:1909`). S3 connection hang/drop handling belongs to shard 6.
- **To inv-ui-lifecycle (shard 7):**
  - Every capture UI update spawns `Task { @MainActor }` mutating `audioLevel`, `isVoiceDetected`, and many diagnostics (`ConversationViewModel.swift:1823-1868`); every token updates `activeTurns` (`:1975,2004-2008,2058,2230`) and `turns` observable state. `@Observable AudioRouteController` mutates many observable fields in `refreshRouteSnapshot` (`AudioRouteController.swift:916-974`). These share the MainActor with CarPlay work and SwiftUI body evaluation.
  - Phone-scene-only `.onChange(of: scenePhase)` in `RootContentView`/`KhuuApp` (`KhuuApp.swift:92-127`); CarPlay-only launch does not drive `handleSceneDidBecomeActive/EnterBackground` from the CarPlay scene. `KhuuCarPlaySceneDelegate` has no `sceneDidBecomeActive`/`sceneDidEnterBackground` implementation (`KhuuCarPlaySceneDelegate.swift:22-64`).
- **To lead / synthesis:**
  - The CarPlay code itself has no unbounded array/dictionary growth or Task leak; all CarPlay-specific confirmed findings are per-update main-actor work, template/ActivityKit/Now Playing update pressure, and history-dependent recomputation. If the lead wants to attribute "more sluggish over minutes" primarily to CarPlay, F5-02/F5-03/F5-04 are the direct mechanisms; F5-01 adds a deterministic growing main-actor cost shared with phone UI, and the route-reconnect lead (L5-1) is the strongest candidate for "less accurate" in-car if hardware logs confirm repeated sample-rate route churn.
