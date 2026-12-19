# 07 — Live UI / Models / Render Cost / App-Scene Lifecycle Audit

- **Investigator:** `inv-ui-lifecycle` (#7)
- **Repo:** `/home/stenml/code/thaitalk_ios` (branch `audit/degradation-swarm`, base `bb5e96b` / v1.9.76)
- **Method:** read-only static source audit; every `file:line` verified with `nl -ba` / `grep -n`; no builds/tests/runtime repro (Linux host, no Xcode/iOS SDK).
- **Scope:** `Khuu/Features/FaceToFace/*`, `Khuu/Features/Gathering/*`, `Khuu/Features/Session/ConversationViewModel.swift`, `TurnTextFormatting.swift`, `Khuu/DesignSystem/*`, `Khuu/Features/Settings/*`, `Khuu/App/*`, `Khuu/Shared/KhuuLiveActivityAttributes.swift`, `KhuuWidgets/*`, `Khuu/Audio/LiveActivityController.swift`, `NowPlayingSessionController.swift`, `Khuu/Storage/LocalPersistence.swift`, `Packages/KhuuCore/Sources/KhuuCore/Core/{KhuuModels,LiveTurnBuffer,UncertainTextSegmenter,LiveTurnLanguageResolver}.swift`, and `Khuu/Features/Walkie/WalkieViewModel.swift` (visibility/scene interaction only).

## Accuracy disclaimer for this shard

Nothing in the SwiftUI transcript path feeds back into the STT/translation request. Capture audio is sent **on the audio/DSP thread** in `ConversationViewModel.handleCaptureFrameFromAudioThread(_:)` (`Khuu/Features/Session/ConversationViewModel.swift:1823-1827`) before any `@MainActor` task is spawned, and server frames are decoded off the main actor. The UI/lifecycle findings below therefore support **S1-Live / S2-CarPlay sluggishness, stutter, delayed playback start/barge-in, and MainActor starvation**, not translation-accuracy drift. The only model-state impacts are indirect (delayed `handleServerFrame(.audio)` enqueue → late TTS playback/underrun; delayed UI commit/interrupt actions). No concrete code chain from SwiftUI rendering cost to recognized/translated text accuracy was found.

---

## Summary table

| ID | Confidence | Symptoms | Primary file:line | One-line mechanism |
|---|---|---|---|---|
| F7-01 | High | S1-Live, S2-CarPlay | `Khuu/Features/Session/ConversationViewModel.swift:1975` | Every input-transcript frame (including provisional partials) reassigns `activeTurns` unthrottled; `FaceToFaceScreen`/`GatheringFeedView` bodies observe it and re-resolve/concatenate all active-turn strings twice per body. |
| F7-02 | High | S1-Live | `Khuu/DesignSystem/UncertainTextView.swift:35-46` | Every caption render (150 ms live flush, input tokens, visible committed rows) re-runs Unicode segmentation, `NSString` regex bridging, and piecewise `AttributedString` construction on MainActor; cost scales with live text length and uncertain-span count. |
| F7-03 | High | S1-Live | `Packages/KhuuCore/Sources/KhuuCore/Core/LiveTurnBuffer.swift:206-215` | Published `LiveTurnSnapshot` copies keep sharing String buffers with the buffer; the next token’s `+=` forces a full COW copy of the growing live input/output string (O(n) per token, quadratic per turn). |
| F7-04 | High | S1-Live | `Khuu/Features/Gathering/GatheringFeedView.swift:31-70` | Gathering rebuilds `speakerMap` and diffs up to 50 accumulated turns (never cleared by Live OFF/ON) on every `activeTurns` change, rescrolls on every flush, and re-segments visible cards; per-update cost grows over minutes and stays saturated. |
| F7-05 | Medium | S1-Live, S2-CarPlay | `Khuu/Features/Session/ConversationViewModel.swift:1719-1722` | Each decoded server frame / 20 Hz capture-UI frame spawns an independent, uncoalesced MainActor `Task`; once per-update render cost exceeds frame inter-arrival, the MainActor backlog grows monotonically until the session is stopped (OFF/ON drains it). |
| F7-06 | Medium | S2-CarPlay, S1-Live | `Khuu/App/AppContainer.swift:274-280` | Backgrounding the phone (typical CarPlay mode) does not suspend or coalesce any UI-model work: 20 Hz capture-UI tasks, 12 diagnostics writes, timers, and ≥120 ms snapshot builds from growing transcript state keep running on MainActor; background transition also blocks MainActor on `flushPendingWrites()`. |

---

## Confirmed findings

### F7-01 — Input-transcript frames bypass the caption throttle and republish `activeTurns` at raw server-token cadence, re-rendering entire transcript surfaces

**Symptoms:** S1-Live (phone sluggishness/degradation), S2-CarPlay (same main-actor starvation/backlog; CarPlay snapshot sync is scheduled from these frames)

**Evidence:**

`Khuu/Features/Session/ConversationViewModel.swift:1942-1956` (input buffer writes happen for every provisional/final input frame) and `:1971-1978` (unconditional republish):

```swift
            if turnSeq != nil || segmentId != nil {
                turnBuffer.setTurnIdentity(turnId: turnId, turnSeq: turnSeq, segmentId: segmentId)
            }
            if let wpm { diagnostics.speakingRateWpm = wpm }
            activeTurns = turnBuffer.getActiveTurns()
            if isAutoLiveActive {
                syncCarPlaySurfaces(immediate: false)
            }
```

Contrast with the output path, which explicitly throttles provisional tokens (`Khuu/Features/Session/ConversationViewModel.swift:2004-2008`, `:2222-2233`):

```swift
            if isFinalToken {
                activeTurns = turnBuffer.getActiveTurns()
            } else {
                scheduleVolatileCaptionFlush()
            }
```

The observer side — `activeTurns` is read during `FaceToFaceScreen.body` through `paneView`/`pickLivePreview`, for **both** panes on every body evaluation (`Khuu/Features/FaceToFace/FaceToFaceScreen.swift:228`, `:344-352`):

```swift
        let preview = pickLivePreview(for: lang)
```
```swift
    private func pickLivePreview(for lang: LanguageCode) -> LiveTurnSnapshot? {
        if vm.isHoldingFinalizedTurn, vm.activePlaybackTargetLang != lang { return nil }
        let resolved = vm.activeTurns.map {
            LiveTurnLanguageResolver.resolve(
                $0,
                partnerLang: vm.partnerLangCode,
                activeManualSpeaker: vm.liveMode == "manual" ? vm.activeManualSpeaker : nil
            )
        }
```

`LiveTurnLanguageResolver.resolve` eagerly concatenates the full live input and output strings even when language hints already resolve on the first branch (`Packages/KhuuCore/Sources/KhuuCore/Core/LiveTurnLanguageResolver.swift:14-23`):

```swift
        let partner: LanguageCode = partnerLang == .th ? .en : partnerLang
        var out = snapshot
        let langs = resolveLanguages(
            input: snapshot.input + (snapshot.provisionalInput ?? ""),
            output: snapshot.output,
            hintSource: snapshot.sourceLang,
            hintTarget: snapshot.targetLang,
            partner: partner,
            speaker: activeManualSpeaker
        )
```

`snapshot.output` itself is a computed concatenation (`Packages/KhuuCore/Sources/KhuuCore/Core/LiveTurnBuffer.swift:41-42`), and `getActiveTurns()` also builds/trims an `output` string for every buffered turn (`:562-572`). `GatheringFeedView` observes `vm.activeTurns` too (`Khuu/Features/Gathering/GatheringFeedView.swift:41-63`, `:104-108`).

**Mechanism:**
1. `LiveWebSocketClient.runReceiveLoop` decodes every server frame (including provisional input transcripts) and calls `onFrame`, which posts `Task { @MainActor in handleServerFrame(frame) }` (`Khuu/Features/Session/ConversationViewModel.swift:1719-1722`; `Khuu/Protocol/LiveWebSocketClient.swift:645-707`).
2. In `.inputTranscript`, the VM always calls `turnBuffer.setProvisionalInput`/`appendInput`, then unconditionally assigns `activeTurns = turnBuffer.getActiveTurns()` (`:1975`). There is no 150 ms coalescing comparable to `scheduleVolatileCaptionFlush()`.
3. Because `activeTurns` is an `@Observable` stored property, every assignment invalidates every view body that read it in its last evaluation: `FaceToFaceScreen` (both panes via `pickLivePreview`) and `GatheringFeedView` (top-level body, `ForEach(vm.activeTurns)`, `.onChange(of: vm.activeTurns)`).
4. Re-evaluating `FaceToFaceScreen` rebuilds the whole two-pane tree (pane bodies, `PartnerStatusActionsView` 5-candidate `ViewThatFits` at `Khuu/Features/FaceToFace/PartnerStatusActionsView.swift:150-157`, `CenterControlSpineView` with its two 4-candidate `ViewThatFits` clusters at `Khuu/Features/FaceToFace/CenterControlSpineView.swift:259-314`, and `PartnerTurnStageView` live caption render / `UncertainTextView`). Each `pickLivePreview` maps all active turns (up to `LiveTurnBuffer.maxBufferedTurns = 8`, `LiveTurnBuffer.swift:101,122-125`) and runs `LiveTurnLanguageResolver.resolve`, allocating full-length `input`/`output` strings; the subsequent `.last(where:)` checks allocate `snapshot.output` again (`FaceToFaceScreen.swift:353-364`). That is 2 panes × (up to 8 resolves + up to 16 more `output` concatenations) per frame, on MainActor.
5. The same assignment triggers `GatheringFeedView` body (speaker map + `ForEach` + live-card resolve + programmatic scroll) and `syncCarPlaySurfaces(immediate:false)` at up to 8.3 Hz (120 ms cap, `ConversationViewModel.swift:2784-2807`, `:2754-2765`), whose snapshot builder again resolves every active turn (`Khuu/Audio/NowPlayingCardRenderer.swift:173-178`).

**Why it worsens over minutes:**
- Each republish costs O(A·L) where A = active buffered turns (up to 8) and L = current live text length. During an utterance L grows per token; with concurrent/segmented turns (Gathering/full-duplex) A grows toward 8. So per-frame MainActor service time rises through an utterance and stays high across overlapping turns.
- The same `activeTurns` writes keep `GatheringFeedView` hot on every token; as `turns` grows from 0 to its cap of 50 over the first minutes (`ConversationViewModel.swift:2481-2485`), the feed body/ForEach/visible-card work and scroll churn grow with it (F7-04), so the MainActor budget shared with F7-05 tightens continuously.
- Unlike the output path’s 150 ms throttle, nothing coalesces these input updates; they continue at the server’s token cadence for the entire session. Stopping the session cancels capture/socket and empties `activeTurns` (`ConversationViewModel.swift:966-969`, `:1007-1008`), which is why OFF/ON clears the live churn/backlog.

**Minimal root-cause fix sketch:**
- Route `.inputTranscript` active-turn publication through the same coalescing gate as output partials (one 100–150 ms flush task, latest-state-wins), and skip `activeTurns` reassignment when the computed snapshot equals the previous array (only mutate on actual text/metadata change).
- Pre-resolve `sourceLang`/`targetLang` once in `LiveTurnBuffer` when appending, not in view bodies; cache resolved previews on the VM keyed by turn ids.
- Make `pickLivePreview` avoid `map`+`resolve` per body (derive the single preview once in VM on flush) and avoid `snapshot.output` computed concatenation in hot predicates.
- Split the live-preview observer into a leaf view so `FaceToFaceScreen`/`GatheringScreen` bodies do not depend on `activeTurns` at all.

---

### F7-02 — Caption rendering re-runs segmentation, `NSString` regex bridging, and piecewise `AttributedString` construction on every render

**Symptoms:** S1-Live (per-token/per-flush MainActor render latency)

**Evidence:**

`Khuu/Features/FaceToFace/PartnerTurnStageView.swift:176-185` (multiple trims/concats per body evaluation):

```swift
        let liveOutCommitted = live.committedText.trimmingCharacters(in: .whitespacesAndNewlines)
        let liveOutVolatile = live.volatileTailText.trimmingCharacters(in: .whitespacesAndNewlines)
        let liveOutCombined = (live.committedText + live.volatileTailText)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let committed = isIncoming ? liveOutCommitted : committedIn
        let provisional = isIncoming ? liveOutVolatile : provIn
        let primaryText = isIncoming ? liveOutCombined : combinedIn
        let rawSecondary = isIncoming ? combinedIn : liveOutCombined
        let secondaryText = rawSecondary == primaryText ? "" : rawSecondary
        let fullLen = max(maxLiveLen, committed.count + provisional.count)
```

`Khuu/DesignSystem/UncertainTextView.swift:35-46` and `:64-92`:

```swift
    public var body: some View {
        let joined = UncertainTextSegmenter.joinCommittedAndProvisional(
            committed: text,
            provisional: provisionalText
        )
        let segments = UncertainTextSegmenter.segment(
            text: joined.committed,
            spans: spans,
            confidenceThreshold: confidenceThreshold
        )

        Text(buildAttributedString(segments: segments, separator: joined.separator, provisional: joined.provisional))
```
```swift
        var result = AttributedString()
        for segment in segments {
            var part = AttributedString(segment.text)
            part.foregroundColor = primaryColor
            if segment.span != nil {
                part.underlineStyle = Text.LineStyle(
                    pattern: .dot,
                    color: Tw.amber500.opacity(0.9)
                )
                if onTapUncertain != nil {
                    part.link = URL(string: "khuu://fix")
                }
            }
            result.append(part)
        }
```

`Packages/KhuuCore/Sources/KhuuCore/Core/UncertainTextSegmenter.swift:25-27` (full-string `NSString` bridge for anchored regexes), `:41-47`, `:87-116`:

```swift
    private static func regexMatches(_ regex: NSRegularExpression, _ text: String) -> Bool {
        regex.firstMatch(in: text, range: NSRange(location: 0, length: (text as NSString).length)) != nil
    }
```
```swift
        let units = Array(text.utf16)
        let len = units.count
```
```swift
            } else {
                let driftAnchor = clampedStart
                let minStart = max(cursor, driftAnchor - maxDriftChars)
                let maxStart = min(len - needle.count, driftAnchor + maxDriftChars)
                if minStart <= maxStart {
                    var bestStart = -1
                    var bestDist = Int.max
                    var idx = minStart
                    while idx <= maxStart {
                        if matchesAt(idx, needle) {
                            let dist = abs(idx - driftAnchor)
                            if dist < bestDist {
                                bestDist = dist
                                bestStart = idx
                            }
                        }
                        idx += 1
                    }
```

And `joinCommittedAndProvisional` calls those regexes on every render (`UncertainTextSegmenter.swift:184-189`). Live input with uncertain spans feeds `UncertainTextView` on the source-language pane (`PartnerTurnStageView.swift:191-199`, `spans: isIncoming ? nil : live.uncertainSpans`) and on the Gathering live card (`GatheringFeedView.swift:396-405`); every committed Gathering row renders another `UncertainTextView` (`GatheringFeedView.swift:260-270`, `:319-331`). `PartnerTurnStageView` also evaluates `currentPaneLivePrimaryLength` (concat+trim, `:100-111`) in the body for three `.onChange(of:)` modifiers (`:146-156`).

**Mechanism:**
1. Every live flush (`scheduleVolatileCaptionFlush`, 150 ms) or input-token republish changes `livePreview`, re-evaluating `PartnerTurnStageView`/`GatheringFeedView` and their `UncertainTextView` bodies.
2. Each `UncertainTextView.body` calls `joinCommittedAndProvisional`, which bridges full `committed` and `provisional` Strings to `NSString` (`(text as NSString)`) up to 3 times to test anchored first/last-character conditions (`regexMatches` lines 25-27, 184-188) — O(L) allocation where O(1) scalar checks suffice.
3. If spans exist, `segment` allocates `Array(text.utf16)` (O(L)), filters/sorts spans, and for each drifted span scans up to 65 candidate start positions (`maxDriftChars = 32`, lines 100-116), each comparison O(span length). Then `buildAttributedString` appends one `AttributedString` per segment/span plus provisional/separator.
4. On the 150 ms flush and on every input-token-driven body evaluation (F7-01), this runs for the live card plus every visible committed card in `GatheringFeedView`; `PartnerTurnStageView` also allocates repeated trimmed/concat copies of committed and volatile text before rendering (`:166-185`).

**Why it worsens over minutes:**
- Within an utterance, L (live text) and the number of `uncertainSpans` grow; the drift scan cost is O(spans × 65 × spanLen) and the UTF-16/NSString/AttributedString rebuild is O(L) **per render**, so render time rises as the speaker keeps talking and only resets at turn commit.
- Over a multi-minute session the same renderer remains on the MainActor hot path for every 150 ms flush/token, and in Gathering it is multiplied across visible committed cards as the transcript fills toward 50 turns scrollable history (F7-04). This sustained load is what makes the uncoalesced per-frame task queue (F7-05) saturate; the transcript renderer itself never fails immediately, it just consumes more of the main-thread budget as text/history grow.

**Minimal root-cause fix sketch:**
- Replace the anchored regex checks in `joinCommittedAndProvisional` with first/last Unicode-scalar checks (no `NSString` bridging, O(1)).
- Cache segmented/attributed output by (committed text, provisional text, spans array/hash) — or precompute `AttributedString` in the buffer/model on token append and hand an immutable value to the view; avoid rebuilding when only unrelated shell state changes.
- Early-out when `spans` is nil/empty (render one `Text` / concatenated `Text`, no segmenter), and avoid `Array(text.utf16)` unless spans actually exist (already partially guarded) plus use `text.utf16.count`/String indices instead of UTF-16 array copy.
- Isolate live caption rendering in a leaf view keyed only on live text/flush state, and precompute the trimmed committed/volatile/combined strings once per flush (not per body) — remove repeated `trimmingCharacters` in `liveStageContent`.
- Throttle `UncertainTextView` re-segmentation for committed rows via `Equatable` inputs so rows are skipped when their text/spans did not change.

---

### F7-03 — Published live snapshots defeat `LiveTurnBuffer`’s in-place mutation: full-string COW copies on every token

**Symptoms:** S1-Live (main-actor per-token cost grows quadratically per turn; part of the backlog that F7-05 accumulates)

**Evidence:**

`Packages/KhuuCore/Sources/KhuuCore/Core/LiveTurnBuffer.swift:112-119` (the intended optimization):

```swift
    /// Removes the turn from the dictionary and returns the owned value so callers can
    /// mutate its Strings in place before reinserting. Leaving a copy in the dictionary
    /// during mutation forces Swift String COW to copy the entire growing text per token.
    private static func getOrCreate(in state: inout State, turnId: Int, nowMs: Double) -> LiveTurnSnapshot {
        if var existing = state.turns.removeValue(forKey: turnId) {
            existing.updatedAtMs = nowMs
            return existing
        }
```

But the buffer publishes those same String-backed snapshots to the UI, which retains them (`LiveTurnBuffer.swift:562-575`; `ConversationViewModel.swift:1975`, `:2005`, `:2228`, `:2058`; `FaceToFaceScreen.swift:346-366`; `GatheringFeedView.swift:45-63`). The next token then mutates them in place (`LiveTurnBuffer.swift:206-215`, `:138-142`):

```swift
            var entry = Self.getOrCreate(in: &state, turnId: turnId, nowMs: nowMs)
            if isFinal {
                // Lock finalized tokens permanently into the committed prefix; commit any
                // in-flight speculative tail before appending so mixed isFinal deltas never
                // drop already-rendered text.
                entry.committedText += entry.volatileTailText + text
                entry.volatileTailText = ""
            } else {
                entry.volatileTailText += text
            }
```
```swift
            var entry = Self.getOrCreate(in: &state, turnId: turnId, nowMs: nowMs)
            if !text.isEmpty {
                entry.input += text
                entry.provisionalInput = nil
            }
```

`getActiveTurns()` also computes `entry.output` (`committedText + volatileTailText`) and trims it for every buffered turn on every publish (`:562-572`).

**Mechanism:**
1. `getActiveTurns()` returns an array of `LiveTurnSnapshot` values whose `input`/`committedText`/`volatileTailText` Strings share copy-on-write storage with what the UI (`activeTurns`, SwiftUI child props, previews) now retains.
2. The next `appendInput` / `appendOutput` removes the dictionary entry (one reference released) but the previous published snapshots still reference the String buffers. `entry.input += text`, `entry.volatileTailText += text`, and `entry.committedText += ...` therefore see non-unique storage and allocate + copy the **entire** growing string before appending the delta.
3. Each published snapshot is also compared/copied by SwiftUI and by `GatheringFeedView`/`FaceToFaceScreen` equatable checks (`[LiveTurnSnapshot]` `Equatable` compares all strings), adding O(L) comparisons per update; `getActiveTurns` itself performs `entry.output` concatenation + `trimmingCharacters` per buffered turn (`:567-569`).
4. With A active turns (up to 8), each new token republish copies the mutated turn’s full strings and scans all A turns’ strings; per-turn work is O(tokens × text length) = quadratic in utterance length, all on MainActor in `handleServerFrame`.

**Why it worsens over minutes:**
- Per-token copy cost grows linearly with the current utterance’s accumulated text (both committed input and speculative output tail), so the MainActor cost per token rises monotonically through longer stretches of speech; successive turns reset only the length variable, not the structural pattern, and concurrent active turns multiply the per-publish scan.
- Because every token also drives the SwiftUI observation churn in F7-01, the copy cost is not paid once but alongside full-tree view evaluation; the combined per-token service time is what pushes the uncoalesced frame task queue (F7-05) past saturation in long sessions.

**Minimal root-cause fix sketch:**
- Stop mutating shared String storage per token: accumulate live text as a small chunk list (or `NSMutableString`/UTF-8 buffer owned by the buffer) and materialize immutable `String` snapshots only at the coalesced publish boundary (e.g., 150 ms flush / final token), so published snapshots and internal accumulation never alias.
- Alternatively keep published text immutable and represent `input`/`output` as immutable token arrays with a cheap joined/cached display value; compute `output` once on snapshot creation instead of as a computed property used in predicates.
- Remove `entry.output.trimmingCharacters` from `getActiveTurns()` by memoizing the joined output string on the snapshot.

---

### F7-04 — Gathering feed accumulates up to 50 turns (never cleared by Live OFF/ON) and re-diffs/rescrolls/re-segments on every active-turn change

**Symptoms:** S1-Live (Gathering mode progressively slower; phone sluggish. Persists across OFF/ON; only clearing history/app restart shrinks it.)

**Evidence:**

`Khuu/Features/Gathering/GatheringFeedView.swift:31-63` (rebuilt on every observed VM change, including input-token `activeTurns` writes):

```swift
    public var body: some View {
        // Build duplicate-safe speaker lookup once per body evaluation.
        let speakerMap = Dictionary(
            vm.gatheringSpeakers.map { ($0.speakerId, $0) },
            uniquingKeysWith: { _, latest in latest }
        )

        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(spacing: 12) {
                    if vm.turns.isEmpty && vm.activeTurns.isEmpty {
                        emptyStateCard
                    }

                    ForEach(vm.turns) { turn in
                        turnCard(turn, speakerMap: speakerMap)
                            .id(turn.id)
                            .transition(
                                reduceMotion
                                    ? .opacity
                                    : .opacity.combined(with: .move(edge: .bottom))
                            )
                    }

                    ForEach(vm.activeTurns) { live in
                        let resolved = LiveTurnLanguageResolver.resolve(
                            live,
                            partnerLang: vm.partnerLangCode,
                            activeManualSpeaker: vm.liveMode == "manual" ? vm.activeManualSpeaker : nil
                        )
                        liveTurnCard(resolved, speakerMap: speakerMap)
                            .id("live-\(live.id)")
                    }
```

`Khuu/Features/Gathering/GatheringFeedView.swift:79-108` (scroll/geometry churn + scroll per active-turn update):

```swift
            .onScrollGeometryChange(for: ScrollMetrics.self) { geo in
                let bottomExtent = geo.contentSize.height + geo.contentInsets.bottom
                let distance = bottomExtent - geo.visibleRect.maxY
                // Quantize metrics so sub-pixel scroll deltas do not trigger constant SwiftUI updates.
                return ScrollMetrics(
                    contentHeight: Int(geo.contentSize.height.rounded()),
                    isNearBottom: distance <= 100
                )
            } action: { oldMetrics, newMetrics in
                latestNearBottom = newMetrics.isNearBottom
                if newMetrics.isNearBottom {
                    isNearBottom = true
                } else if isUserScrolling {
                    isNearBottom = false
                }
                if !isUserScrolling && isNearBottom && newMetrics.contentHeight > oldMetrics.contentHeight {
                    scrollToBottom(proxy: proxy, animated: !reduceMotion)
                }
            }
            .animation(reduceMotion ? nil : .snappy, value: vm.turns.count)
            .onChange(of: vm.turns.last?.id) { _, _ in
                if !isUserScrolling && isNearBottom {
                    scrollToBottom(proxy: proxy, animated: !reduceMotion)
                }
            }
            .onChange(of: vm.activeTurns) { _, _ in
                if !isUserScrolling && isNearBottom {
                    scrollToBottom(proxy: proxy, animated: false)
                }
            }
```

Accumulation is capped at 50 but never cleared on session stop (`Khuu/Features/Session/ConversationViewModel.swift:2481-2486`, `:1007-1008`, `:443-458`):

```swift
        turns.append(turn)
        viewingTurnIndexFromEnd = 0
        if turns.count > 50 {
            turns.removeFirst(turns.count - 50)
        }
        persistence.saveTurns(turns)
        syncCarPlayAppBridge()
```

`stopLiveSession` clears `turnBuffer`/`activeTurns` but not `turns` (`ConversationViewModel.swift:1007-1008`); only `clearConversation()` calls `turns.removeAll()` (`:443-458`).

**Mechanism:**
1. `GatheringFeedView.body` observes `vm.turns`, `vm.activeTurns`, and `vm.gatheringSpeakers`; each committed turn appends to `turns` (up to 50), each input/output token republishes `activeTurns` (F7-01), and each gathering-speaker frame mutates `gatheringSpeakers` (`ConversationViewModel.swift:2165-2170`).
2. Every such invalidation re-enters the feed body: builds `speakerMap` (O(speakers)), rebuilds the `ForEach` closures for up to 50 committed turns plus active turns, and evaluates `LiveTurnLanguageResolver.resolve` for each active turn.
3. Visible committed `roomTurnCard`/`thaiTurnCard` rows each contain `UncertainTextView` over `originalText` with spans (`GatheringFeedView.swift:260-270`, `:319-331`) and `.textSelection(.enabled)`; on a parent body update SwiftUI re-evaluates non-equatable child rows, re-running F7-02 segmentation/AttributedString for on-screen cards. Live card renders two more `UncertainTextView`s including live input with spans (`:372-405`).
4. `.onChange(of: vm.activeTurns)` calls `scrollToBottom(proxy:animated:false)` on every active-turn republish; `onScrollGeometryChange` writes `latestNearBottom`/`isNearBottom` (state writes) and, when content height grows while pinned to bottom, calls animated `scrollToBottom` — so streaming text growth at ~6.7 Hz (or raw input-token cadence) repeatedly triggers scroll/layout passes over a growing lazy stack. `.onChange(of: vm.turns.first/last?.id)` performs `turns.contains(where:)` scans when checking fix state (`:131-140`).

**Why it worsens over minutes:**
- `turns` rises from 0 toward 50 during the first minutes of a session; `ForEach` diffing, body work, scroll-to-bottom distance, and the number of scrollable cards all grow with it. At the cap, every new turn deterministically evicts the oldest (`turns.removeFirst(turns.count - 50)`), so the feed remains at maximum size and per-flush cost stays maximal.
- Cycle OFF/ON (`stopLiveSession`/`startAutoLive`) does **not** reduce `turns`, so this portion of cost survives the manual cycle (only `clearConversation()` resets it) — an honest limitation of linking this finding to “only cycling fixes it”: it explains progressive Gathering sluggishness over minutes, while the part cleared by cycling is the live/active-turn backlog of F7-01/F7-05.

**Minimal root-cause fix sketch:**
- Decouple committed history rendering from live `activeTurns`: render committed cards in a child view that observes only `vm.turns`/`gatheringSpeakers`; render the live card in a separate leaf observing a single coalesced live preview; remove `.onChange(of: vm.activeTurns)` scroll (or only scroll on new turn commit / explicit user follow).
- Cache `speakerMap` (computed on `gatheringSpeakers` change only) and derive per-row speaker data instead of rebuilding per body.
- Make row views `Equatable` on the immutable `ConversationTurn`/speaker fields with `.equatable()` so unchanged rows skip body evaluation.
- Bound displayed/persisted history independently of session lifecycle or add pagination; consider clearing/reducing turns on user-visible session reset if UI cost is intentional.

---

### F7-05 — Uncoalesced MainActor `Task` per server frame and per 20 Hz capture-UI tick; backlog grows once per-update cost exceeds frame arrival

**Symptoms:** S1-Live, S2-CarPlay (progressively rising handling latency/backlog; cleared by OFF/ON)

**Evidence:**

`Khuu/Features/Session/ConversationViewModel.swift:1719-1722` (one MainActor Task per decoded server frame; called from `LiveWebSocketClient.runReceiveLoop` at `Khuu/Protocol/LiveWebSocketClient.swift:707`):

```swift
        ws.onFrame = { [weak self] frame in
            Task { @MainActor [weak self] in
                self?.handleServerFrame(frame)
            }
        }
```

`Khuu/Features/Session/ConversationViewModel.swift:1823-1832` (one MainActor Task per UI-flagged capture frame, throttled to ~20 Hz in `LiveAudioEngine.uiMeterMinIntervalMs` / `LiveAudioMeterThrottle`):

```swift
    private nonisolated func handleCaptureFrameFromAudioThread(_ event: CaptureFrameEvent) {
        let toSend = handshakeBuffer.acceptCapturedFrames(event.framesBase64)
        for chunk in toSend {
            ws.send(.audio(base64Pcm: chunk))
        }
        guard event.shouldUpdateUI else { return }
        Task { @MainActor [weak self] in
            guard let self, self.liveMode != nil else { return }
            self.updateAudioLevel(event.levelNormalized)
            self.updateVoiceDetected(event.gateOpen && !event.shielded)
```

Throttle source (`Khuu/Audio/LiveAudioEngine.swift:272`, `:1954-1968`; `Packages/KhuuCore/Sources/KhuuCore/Reducers/LiveAudioMeter.swift:36-70`): emits at ≥50 ms intervals or immediately on gate/shield/ambient change. Playback-state and RTT callbacks also hop via per-event `Task { @MainActor }` (`ConversationViewModel.swift:1626-1628`, `:1724-1728`).

**Mechanism:**
1. The socket receive loop runs independently and keeps decoding frames into `ServerLiveFrame` values; there is no server-frame sequence coalescing, “latest wins” slot, or drop policy before posting to MainActor.
2. Every frame enqueues a separate MainActor `Task` executing `handleServerFrame` in FIFO order; every ~50 ms capture frame enqueues another Task executing 12+ diagnostics mutations, gate/liveState transitions, and equality checks (`:1829-1868`). None checks how far behind the main actor is.
3. As per-update service time rises (live text/span growth in F7-02, COW copies in F7-03, gathering feed diff/scroll in F7-04, snapshot builds in `syncCarPlaySurfaces`), the arrival rate eventually exceeds the main actor’s service capacity. Queue depth then grows monotonically: each queued stale frame/event is still processed fully (state writes + SwiftUI invalidation + snapshot scheduling), so latency and main-thread CPU increase with session duration.
4. `handleCaptureFrameFromAudioThread` already runs the audio send on the capture thread before the MainActor hop (`:1824-1827`), so the backlog does not drop mic audio; it delays UI/diagnostics, TTS chunk enqueue (`:2022-2029`), playback-progress sends (`:2287-2304`), and CarPlay snapshot delivery (`:2784-2807`) — perceived sluggishness/stutter. Stopping/cycling the session (`stopLiveSession`, `:947-1024`) stops both producers and clears the backlog; hence OFF/ON temporarily restores responsiveness.

**Why it worsens over minutes:**
- Static proof is the unbounded, uncoalesced enqueue path; the saturation condition becomes true progressively as the per-update work grows with accumulated transcript/turns (F7-01/F7-02/F7-03/F7-04). Even before full saturation, tasks that were cheap early (short text, empty feed) get more expensive per frame as the session fills, so observed latency creeps upward rather than staying constant.
- Note: runtime profiling is needed to measure the exact crossover time; the code has no backpressure/coalescing mechanism that would prevent monotonic queue growth.

**Minimal root-cause fix sketch:**
- Coalesce server frames on the MainActor via a single “pending newest state” latch (one tick scheduled at a time, merging text deltas/metadata; drop superseded provisional frames) instead of spawning a Task per callback; or route `handleServerFrame` through a bounded `AsyncStream(bufferingNewest:)` consumer.
- Coalesce capture-UI updates similarly: atomically store the latest `CaptureFrameEvent` and schedule at most one MainActor render/update task per tick; skip diagnostics mutations when values are unchanged.
- Keep audio send already on capture thread; ensure `handleServerFrame` never schedules work faster than the consumer can drain (and cancel pending latches on session stop/generation changes).

---

### F7-06 — Backgrounding the phone (including CarPlay-active mode) leaves all UI-model work, timers, and growing snapshot builds running; background transition also blocks MainActor on persistence flush

**Symptoms:** S2-CarPlay (sustained main-thread contention/delayed CarPlay mirror updates), S1-Live (latency/energy on long backgrounded-then-foregrounded sessions)

**Evidence:**

`Khuu/App/AppContainer.swift:274-280` — the entire background treatment; it does not notify `ConversationViewModel` or pause/coalesce its UI tasks:

```swift
    public func handleSceneDidEnterBackground() {
        // Keep active background audio running, but allow display sleep while screen is off/backgrounded
        UIApplication.shared.isIdleTimerDisabled = false
        walkieVM.isWalkieVisible = false
        nearbyDiscovery.pauseForBackground()
        persistence.flushPendingWrites()
    }
```

Background audio is explicitly enabled (`Khuu/App/Info.plist:88-91`), and scene-phase wiring only calls these two handlers plus the privacy shield (`Khuu/App/KhuuApp.swift:104-116`). The VM’s per-frame UI path is gated only by `liveMode != nil` (`ConversationViewModel.swift:1829-1845`), not scene phase:

```swift
        Task { @MainActor [weak self] in
            guard let self, self.liveMode != nil else { return }
            self.updateAudioLevel(event.levelNormalized)
            self.updateVoiceDetected(event.gateOpen && !event.shielded)
            self.diagnostics.frameRms = event.frameRms
            self.diagnostics.noiseFloor = event.noiseFloor
            self.diagnostics.gateOpen = event.gateOpen
            self.diagnostics.shieldReason = event.shielded ? event.shieldReason.rawValue : "open"
            self.diagnostics.sampleRateHz = event.sampleRate
            self.diagnostics.clippingRatio = event.clippingRatio
            self.diagnostics.micLowWarning = event.gateOpen && event.frameRms < 0.0025
            self.diagnostics.speechConfidence = event.speechConfidence
            self.diagnostics.rejectedNoiseConfidence = event.rejectedNoiseConfidence
            self.diagnostics.isAmbientNoisy = event.isAmbientNoisy
            if event.shielded {
                self.diagnostics.echoGateSuppressedMs += 20
            }
```

Timers/tasks that continue off-screen while a session is live: stream watchdog 500 ms loop (`:2209-2220`), stale-prune 5 s loop (`:2876-2888`), playback-progress 250 ms loop (`:2287-2304`), and per-partial CarPlay/NowPlaying/LiveActivity snapshot sync (`:1976-1978`, `:2784-2807`, `:2754-2765`). `handleSceneDidEnterBackground` calls `persistence.flushPendingWrites()` which synchronously blocks the calling (MainActor) thread (`Khuu/Storage/LocalPersistence.swift:387-394`):

```swift
    /// Blocks until every queued async persistence write has completed.
    /// Call on background/termination from the main actor only. Safe if invoked on the storage queue itself.
    public func flushPendingWrites() {
        if DispatchQueue.getSpecific(key: storageQueueKey) == true {
            return
        }
        storageQueue.sync {}
    }
```

**Mechanism:**
1. With phone scene `.background` (or locked) while CarPlay is active and live translation continues, SwiftUI stops rendering the phone window, but `ConversationViewModel` is not told about scene phase. It still receives a MainActor `Task` per 20 Hz capture-UI event, performs 12 `diagnostics` struct mutations (each going through `@Observable` mutation tracking) plus gate/live-state updates, runs the 500 ms/250 ms/5 s loops, and builds/resolves/sanitizes CarPlay/NowPlaying/LiveActivity snapshots on each partial transcript (≥120 ms gate; `currentCarPlaySnapshot()` calls `CarPlaySurfaceSnapshot.build` which maps `activeTurns` through `LiveTurnLanguageResolver.resolve` and sanitizes text, `Khuu/Audio/NowPlayingCardRenderer.swift:160-259`).
2. None of that work is needed for phone UI while backgrounded; the diagnostics writes and `audioLevel`/`isVoiceDetected` assignment exist primarily for views. CarPlay only needs the snapshot/NowPlaying/LiveActivity outputs, which could be computed on the coherent flush tick rather than every raw event.
3. `performCarPlaySurfaceSync` also runs `NowPlayingSessionController.activate` and `LiveActivityController.update` on MainActor (`ConversationViewModel.swift:2777-2781`); partial streaming keeps their 180/300 ms throttled metadata/artwork paths busy (`Khuu/Audio/NowPlayingSessionController.swift:87-133`, `:173-219`; `Khuu/Audio/LiveActivityController.swift:348-395`). While phone UI is off-screen the main actor is still the shared serialization point for snapshot builds, attribute/sanitize work, ActivityKit submissions, and any delayed server-frame tasks (F7-05).
4. Entering background calls `flushPendingWrites()` synchronously from MainActor; `persistence.saveTurns` queues JSON encoding+atomic writes with file-protection/backup-exclusion helpers on `storageQueue` (`LocalPersistence.swift:116-120`, `:367-385`, `:397-452`). The longer the session/transcript (up to 50 turns), the larger each encode; a background transition waits for the whole queue with the main thread blocked. AppInit/CarPlay cold launch and phone-background transitions can repeatedly trigger this.

**Why it worsens over minutes:**
- While off-screen, per-session snapshot/sanitize/layout work grows with accumulated `turns` (0→50) and live-text length/active-turn count; the 20 Hz MainActor capture tasks and 120 ms snapshot tasks never back off with phone visibility, so main-thread utilization rises over the session while CarPlay mirror updates (which share MainActor) are delayed. Because the producers (capture/socket) are not coalesced or suspended, any MainActor service-time growth translates directly into CarPlay/audio-event latency.
- Each background transition waits synchronously for persistence writes whose size grows with the 50-turn transcript; repeated lock/background transitions later in a session cost more than at startup.
- (Thermal/energy impact is a plausible downstream amplifier, but the deterministic code mechanism above — unbounded MainActor work while off-screen and growing snapshot/persistence cost — is what is proven here; runtime profiling is required to quantify throttling.)

**Minimal root-cause fix sketch:**
- Thread `scenePhase`/visibility into `ConversationViewModel`: while phone scene is background and CarPlay is active, stop publishing phone-UI-only state (audioLevel/diagnostics/isVoiceDetected) and run only the coalesced CarPlay snapshot path on transcript flushes; when phone scene is foreground, resume UI updates.
- Gate capture-UI MainActor tasks on a `needsPhoneUI` flag; make diagnostics writes lazy/conditional instead of 12 unconditional mutations per 50 ms.
- Throttle snapshot building to the coalesced transcript flush cadence (it already has 120 ms min; add no-op suppression when active/visible text/status did not change) and move heavy sanitize/attributed work off MainActor or cache per active-turn.
- Replace `flushPendingWrites()` synchronous `storageQueue.sync {}` with a non-blocking flush marker/`perform` barrier or coalesced latest-state write (only newest turns snapshot needs persistence) and avoid encoding full 50-turn history on every turn.

---

## 1. UI data-flow map (high-frequency inputs → VM writes → view re-renders and per-update work)

| Input (source + measured/source-defined frequency) | Producer → VM write path (file:line) | Observed properties & re-rendered views (file:line) | Work per update |
|---|---|---|---|
| **Capture audio frame UI event** — DSP queue → `onCaptureFrame`; throttled by `LiveAudioMeterThrottle(minIntervalMs: 50)` (~20 Hz) plus immediate on gate/shield/ambient change (`Khuu/Audio/LiveAudioEngine.swift:272`, `:1954-1968`, `:2136-2163`, `:2210-2237`, `:2261-2288`; `Packages/KhuuCore/Sources/KhuuCore/Reducers/LiveAudioMeter.swift:36-70`) | `ConversationViewModel.handleCaptureFrameFromAudioThread` (`ConversationViewModel.swift:1823-1868`) → `Task { @MainActor }` (`:1829`) → `updateAudioLevel` (`:1831`, equality-guarded `:1097-1101`), `updateVoiceDetected` (`:1832`, guarded `:1091-1095`), 12 `diagnostics.*` writes (`:1833-1845`), gate hyst/edge state (`:1847-1867`), `updateLiveState` on gate edges (`:1859-1867`, guarded `:1085-1089`) | `LiveAudioBarsView.body` reads `vm.audioLevel` + `vm.isVoiceDetected` (`AudioBarsView.swift:74-81`) inside: `CenterControlSpineView.liveMeterBars` (`CenterControlSpineView.swift:122-135`), `PartnerBottomDockView.meterBars`/`autoLiveBar` (`PartnerBottomDockView.swift:136-143`, `:260`, `:334`), `GatheringFooterView` (`GatheringFooterView.swift:91-96`, `:225-228`). `LiveDiagnosticsHudView` reads `vm.diagnostics` (`LiveDiagnosticsHudView.swift:23`, shown when `vm.devSettings.showHud`, `FaceToFaceScreen.swift:106-124`, `GatheringScreen.swift:66-74`). `FaceToFaceScreen.body` reads `vm.isVoiceDetected` (`FaceToFaceScreen.swift:262`) and `vm.liveState` (`:181,253`) on every gate edge. `GatheringFooterView`/`GatheringScreen` read `vm.liveState`/`vm.isAutoLiveActive` (`GatheringFooterView.swift:19-25,51-53,87,155,181-188`; `GatheringScreen.swift:46,56-57,78`) | AudioBarsView: 4 capsules, each with an implicit `.spring(response:0.14,...)` retargeted at 20 Hz (`AudioBarsView.swift:32-47`) — 4–12 capsules across spine/docks (~20 Hz spring churn). Gate edges: whole `FaceToFaceScreen` body re-eval (both panes, headers, stage). Diagnostics writes are unguarded; the HUD (if enabled) re-renders at 20 Hz. |
| **Input transcript server frame** (provisional/final STT tokens, raw server cadence; no client throttle) — `LiveWebSocketClient.runReceiveLoop` → `onFrame` (`Khuu/Protocol/LiveWebSocketClient.swift:645-707`) | `ws.onFrame` → `Task { @MainActor }` (`ConversationViewModel.swift:1719-1722`) → `handleServerFrame` `.inputTranscript` (`:1924-1978`): `turnBuffer.setProvisionalInput`/`appendInput` (`:1942-1956`), `setInputMetadata` (`:1957-1970`), `setTurnIdentity` (`:1971-1973`), `diagnostics.speakingRateWpm` (`:1974`), **unconditional `activeTurns = turnBuffer.getActiveTurns()`** (`:1975`), `syncCarPlaySurfaces(immediate:false)` (`:1976-1978`) | `FaceToFaceScreen` body via `paneView` → `pickLivePreview` reads `vm.activeTurns`/`vm.isHoldingFinalizedTurn`/`vm.activePlaybackTargetLang`/`vm.liveMode` (`FaceToFaceScreen.swift:228`, `:344-366`) for **both** panes; `PartnerPaneView`/`PartnerTurnStageView`/`PartnerStatusActionsView` children re-created. `GatheringFeedView.body` reads `vm.activeTurns` (`GatheringFeedView.swift:41`, `:55-63`, `:104-108`, `:110`) | Per pane: `activeTurns.map { LiveTurnLanguageResolver.resolve(...) }` (`FaceToFaceScreen.swift:346-352`), each doing `input + provisional` and `committed + volatile` concatenations (`LiveTurnLanguageResolver.swift:16-18`; `LiveTurnBuffer.swift:41-42`), plus up to 2 `.last(where:)` output concatenations (`FaceToFaceScreen.swift:353-358`). `getActiveTurns` does `output` concat + trims for all buffered turns (`LiveTurnBuffer.swift:567-569`). Whole FaceToFace tree re-eval: 2× `PartnerStatusActionsView` 5-candidate `ViewThatFits` (`PartnerStatusActionsView.swift:150-157`), `CenterControlSpineView` 4-candidate × 2 clusters (`CenterControlSpineView.swift:259-314`) + `SpineCopy.make` per access (`:110-120`), `PartnerTurnStageView` trims/concat (`PartnerTurnStageView.swift:100-111`, `:166-185`), `UncertainTextView` segmentation (if spans). Gathering: `speakerMap` rebuild (`GatheringFeedView.swift:33-36`), ForEach diff up to 50 turns, live resolve, scroll + geometry state changes (`:72-108`). `syncCarPlaySurfaces` coalesced 120 ms (`ConversationViewModel.swift:2784-2807`). |
| **Output transcript server frame** (final token: immediate; provisional token: 150 ms throttle) | `handleServerFrame` `.outputTranscript` (`ConversationViewModel.swift:1980-2020`): `audioEngine.setModelResponding(true)` (`:1988`), `turnBuffer.appendOutput` (`:1994-2000`), `setTurnIdentity` (`:2001-2003`), final → `activeTurns = getActiveTurns()` (`:2004-2005`) else `scheduleVolatileCaptionFlush()` (`:2007` → `:2222-2233`, 150 ms, trailing throttle), `diagnostics.firstAudioLatencyMs` once (`:2009-2013`), `updateLiveState(.translating)` (`:2015-2016`), `syncCarPlaySurfaces(false)` (`:2018-2020`) | Same observers as input tokens; plus `PartnerTurnStageView.liveStageContent` rendering (`PartnerTurnStageView.swift:164-229`), `PartnerPaneView.borderState` + `.animation(value: borderState)` (`PartnerPaneView.swift:212-234`, `:258`), `PartnerStatusActionsView.autoLiveChip` (`PartnerStatusActionsView.swift:506-575`), `PartnerBottomDockView.autoLiveBar` (`PartnerBottomDockView.swift:235-278`), `GatheringFeedView.liveTurnCard` (`GatheringFeedView.swift:346-420`), `PulsingDot` `PhaseAnimator` (`KhuuComponents.swift:245-260`) | `currentPaneLivePrimaryLength` concat+trim evaluated via body/onChange (`PartnerTurnStageView.swift:100-111`, `:146-156`); `liveStageContent` ~6 trims/concats (`:166-185`); `UncertainTextView` join + segment + AttributedString (`UncertainTextView.swift:35-46`, `:59-94`; `UncertainTextSegmenter.swift:25-27`, `:41-47`, `:87-157`); `isHoldingFinalizedTurn` toggles 1.2 s later re-invalidating `FaceToFaceScreen` (`ConversationViewModel.swift:2235-2243`, `FaceToFaceScreen.swift:345`); CarPlay snapshot build (`NowPlayingCardRenderer.swift:160-259`). |
| **Server `.audio` TTS chunk** (per synthesized audio chunk) | `handleServerFrame` `.audio` (`ConversationViewModel.swift:2022-2029`): `noteLivePlaybackChunk` (`:2245-2270`) → `activePlaybackTargetLang` write (`:2248`), trim/utf8 count base64 (`:2251-2261`), `turnBuffer.getTurn(turnId)?.output` concat (`:2262`), `playbackProgressTracker.recordChunk` (`:2263-2268`), `startPlaybackProgressLoop()` (`:2269`); `audioEngine.enqueueLivePCM24k` (`:2028`) | `activePlaybackTargetLang` read by `FaceToFaceScreen.pickLivePreview` (`:345,353`), `PartnerPaneView` (`:255`, border `:218`), `PartnerBottomDockView.isActivePlaybackInThisPane` (`:130-134`); playback loop runs 250 ms (`ConversationViewModel.swift:2287-2304`) and sends `.playbackProgress` WS frames (`:2272-2284`) | Per chunk on MainActor: String `trimmingCharacters` over base64 payload (O(payload length)), base64-length parsing, `turnBuffer.getTurn` copy + `output` concat, tracker entry update. Every 250 ms playback loop `tick` + WS frame encodes full `text`. |
| **Playback state transitions** (buffer start/end/drain/finalize/flush; transition-only events) | Engine callbacks → `onPlaybackStateChanged` → `Task { @MainActor }` (`ConversationViewModel.swift:1626-1664`): unguarded `isPlayingLiveAudio = event.isPlaying` (`:1629`), `diagnostics.playbackUnderrunCount` (`:1630`), `syncCarPlaySurfaces(immediate:true)` (`:1631-1633`), `ws.send(.playbackState)` (`:1634-1646`), playback tracker ticks/sends (`:1648-1662`) | `isPlayingLiveAudio` read by `FaceToFaceScreen` (`:254`), `PartnerPaneView`/`PartnerBottomDockView` (`:218-228`, `:130-134`, `:156-161`), `PartnerStatusActionsView` (`:534`), `GatheringFooterView` (`:51-53`), `syncCarPlaySurfaces`; `diagnostics` HUD | On each start/stop: immediate (bypasses 120 ms throttle) CarPlay snapshot build + NowPlaying/LiveActivity/bridge update; full view tree re-eval when `isPlayingLiveAudio` flips. |
| **Turn completion** (per utterance) + **phonetic enrichment** (per turn) | `.turnComplete` (`ConversationViewModel.swift:2035-2129`): `takeCapturedTurnPCM24k` (`:2045`), `turnBuffer.completeTurnOrDrain` (`:2053-2056`), `activeTurns = getActiveTurns()` (`:2058`), `appendTurn` (`:2093` → `:2468-2489`: signature register, append, cap 50, `saveTurns` async, `syncCarPlayAppBridge()`), `holdFinalizedTurnBriefly` (`:2095`), `enqueueBackgroundPhoneticEnrich` (`:2096` → `:2428-2462`: after network await mutates `turns[idx].phonetic`, `saveTurns`, bridge sync), auto → `updateLiveState` + `syncCarPlaySurfaces(true)` (`:2126-2129`); manual → `stopLiveSession` (`:2124`) | `turns` read by `FaceToFaceScreen` (`:190,247`), both `PartnerPaneView` (`:145`, `turns.count/id` onChange `:420-434`), `PartnerStatusActionsView` (`:16,143-147,633`), `GatheringScreen` (`:218`), `GatheringFeedView` (`:41,45,98-103,131-140`), CarPlay bridge (`:2812-2816`); `isHoldingFinalizedTurn` toggled at `:2237`/`:2241` | `turns` array becomes a new value → all `turns` observers re-evaluate; `GatheringFeedView` handles new row + animation; `saveTurns` copies suffix(50) and enqueues JSON encode of up to 50 turns on `storageQueue` (`LocalPersistence.swift:116-120`, `:367-385`); CarPlay bridge compares new state (deep `[ConversationTurn]` equality if snapshot unchanged, `Khuu/CarPlay/KhuuCarPlayAppBridge.swift:39-52`). |
| **CarPlay / NowPlaying / LiveActivity surface sync** — coalesced to ≥120 ms (`ConversationViewModel.swift:98`, `:2784-2807`) + immediate on transitions | `syncCarPlaySurfaces` → `currentCarPlaySnapshot()` (`:2754-2765`) → `CarPlaySurfaceSnapshot.build` (`NowPlayingCardRenderer.swift:160-259`) → `nowPlaying?.activate` (`NowPlayingSessionController.swift:78-85`), `liveActivity?.update` (`LiveActivityController.swift:348-396`), `syncCarPlayAppBridge` (`ConversationViewModel.swift:2809-2817`) | CarPlay scene observers of `KhuuCarPlayAppBridge` (specialist 5), `MPNowPlayingInfoCenter`/`MPRemoteCommandCenter`, ActivityKit Live Activity widget (`KhuuLiveActivityWidget.swift`, static content state) | Snapshot build maps `activeTurns` through `LiveTurnLanguageResolver.resolve` + `sanitize` (`NowPlayingCardRenderer.swift:173-184`, `:227-229`, `:263-301`: replaces newlines, splits/joins whitespace, UTF-8 counting); `NowPlayingSessionController.update` compares snapshots, throttles partial metadata 180 ms, renders 600×600 artwork at ~300 ms cadence on a detached `.userInitiated` task (`:173-219`; renderer `NowPlayingCardRenderer.swift:322`); `LiveActivityController.makeContentState` sanitizes 4 strings with Unicode-scalar loops (`LiveActivityController.swift:80-137`), 180 ms gate + trailing flush; bridge 150 ms streaming delivery coalescing (`KhuuCarPlayAppBridge.swift:34-35`, `:65-84`). |
| **Diagnostics RTT / errors / health / speakers / dev** | `ws.onRttMeasured` (`ConversationViewModel.swift:1724-1728`); `.health` (`:2146-2157`), `.devTelemetry` (`:2159-2160`), `.gatheringSpeaker` (`:2165-2170`), `.error` (`:2172-2176`), `.bargeIn` (`:2131-2136`), `onAmbientNoisyChanged` (`:1686-1698`), `onStateChanged` (`:1699-1704`) | `diagnostics` readers (`LiveDiagnosticsHudView`), `activeHealthBanner` (`PartnerBottomDockView` `:147-154`, `GatheringFooterView` `:29-36`), `gatheringSpeakers` (`GatheringScreen` `:76-86`, `GatheringFeedView` `:33-36`), `gatheringSpeakers` rail (`GatheringSpeakerRail.swift:41-48` non-lazy HStack), `audioRoute` profile consumers | `onAmbientNoisyChanged` calls `syncAudioConfig()` + `ws.updateOptions(buildSessionStartOptions(...))` + `ws.send(.ambientUpdate)` on each edge (`:1690-1696`); `buildSessionStartOptions` maps up to 8 recent turns (`:2591-2635`, `:2503-2512`). Health banner re-renders dock/feed; speaker frames re-render GatheringScreen + feed (speakerMap). |
| **Timer ticks** | `startRecordingTimer` 1 Hz manual (`ConversationViewModel.swift:1122-1139`); `startStreamWatchdog` 500 ms auto (`:2209-2220`); `startStalePruneLoop` 5 s auto (`:2876-2888`); `startPlaybackProgressLoop` 250 ms while playback progress pending (`:2287-2304`); `schedulePendingDeactivateSafetyTimer` 20 s (`:1071-1083`); `holdFinalizedTurnBriefly` 1.2 s (`:2235-2243`); `readyFlashTask` 0.75 s (`PartnerBottomDockView.swift:164-173`) | `recordingElapsedSeconds` (`:1129`) → `FaceToFaceScreen` `:260` → `PartnerPaneView`/`PartnerStatusActionsView` (`PartnerStatusActionsView.swift:384-399`) and `PartnerBottomDockView`; `isHoldingFinalizedTurn` (`:2237/2241`) → `FaceToFaceScreen.pickLivePreview`; `stale pruned` → `activeTurns` reassign (`:2883-2885`) only if pruned | 1 Hz manual whole-screen re-render (timer text); watchdog does O(1) decision each 500 ms; stale prune scans up to 8 turns every 5 s; playback loop `tick` + WS send every 250 ms while pending. |
| **Scene lifecycle** | `KhuuApp` `.onChange(of: scenePhase)` (`KhuuApp.swift:104-116`) → `AppContainer.handleSceneDidBecomeActive` (`AppContainer.swift:256-272`) / `handleSceneDidEnterBackground` (`:274-280`) | `walkieVM.isWalkieVisible` (`WalkieViewModel.swift:23-42`), `pendingIntentAction`, `nearbyDiscovery`, persistence; `ConversationViewModel` not notified (`private` tasks keep running as long as session active) | Background: idle timer off, walkie visibility false (cancels recording/sends offline presence), `nearbyDiscovery.pauseForBackground`, `persistence.flushPendingWrites()` (MainActor blocks on `storageQueue.sync`, `LocalPersistence.swift:389-394`). Foreground: route snapshot refresh, auto-car profile sync, nearby resume, walkie visibility/reconnect, idle timer restore. |

---

## 2. Per-update cost inventory

Frequencies below are the ones encoded in source (not measured on device).

| Work item | File:line | Trigger / frequency | Growth variable | Complexity / notes |
|---|---|---|---|---|
| `ws.onFrame` → new MainActor `Task` per decoded frame | `ConversationViewModel.swift:1719-1722`; `LiveWebSocketClient.swift:645-707` | per server frame (STT partials can be many/sec), no coalescing | backlog depth | Unbounded Task queue if service time > arrival; stale frames still processed. |
| Capture UI event → new MainActor `Task` | `ConversationViewModel.swift:1823-1869`; `LiveAudioEngine.swift:272,1954-1968,2136-2163,2210-2237,2261-2288`; `LiveAudioMeter.swift:36-70` | ≥50 ms (~20 Hz) + immediate on state edge | backlog depth | 12 unguarded `diagnostics` writes + gate logic + optional liveState transition per event; never gated by scene phase. |
| `activeTurns = turnBuffer.getActiveTurns()` on input frames | `ConversationViewModel.swift:1975`; `LiveTurnBuffer.swift:562-575` | per input transcript frame (provisional + final) | A (≤8), L (live text length) | `getActiveTurns` concatenates `output` (`committedText + volatileTailText`) and trims input/provisional/output per buffered turn; array allocation each call. No equality short-circuit. |
| `pickLivePreview` × 2 panes in `FaceToFaceScreen` | `FaceToFaceScreen.swift:228`, `:344-367`; `LiveTurnLanguageResolver.swift:9-27`; `LiveTurnBuffer.swift:41-42` | each FaceToFaceScreen body eval (input-token rate via `activeTurns`, 150 ms output flush, gate/liveState edges) | A (≤8), L | `map` + resolve per active turn; eager `input + provisional` and `committed + volatile` concatenations; up to two more `output` scans per pane (`.last(where:)`), each `output` a fresh concat. |
| Full FaceToFace tree re-eval | `FaceToFaceScreen.swift:48-154`, `:217-342`; `PartnerPaneView.swift:236-435`; `PartnerStatusActionsView.swift:150-160`; `CenterControlSpineView.swift:139-314`; `PartnerTurnStageView.swift:113-160` | every `activeTurns` write (F7-01), `isVoiceDetected` edge, `liveState` edge, `turns` append, `recordingElapsedSeconds` 1 Hz manual | fixed cost × frequency; `turns` array passed by value (COW header) | `ViewThatFits` re-measures 5 header candidates per pane + 4×2 spine clusters; `SpineCopy.make` reconstructed on each `copy` access (`CenterControlSpineView.swift:110-120` — struct+interpolations); `PaneCopy.make` cached statics. |
| `PartnerTurnStageView` caption prep | `PartnerTurnStageView.swift:100-111`, `:146-156`, `:166-186`, `:191-199` | every `PartnerTurnStageView` body eval (same as live flush/token) | L | ~6 trims + concats per render in `liveStageContent`; `currentPaneLivePrimaryLength` recomputed for onChange checks (concat+trim) — called multiple times. |
| `UncertainTextView` render | `UncertainTextView.swift:35-94`; `UncertainTextSegmenter.swift:25-27`, `:41-47`, `:87-157`, `:171-190` | every live render (150 ms flush / input token) + visible Gather rows | L, spans K | `joinCommittedAndProvisional` does up to 3 `(text as NSString)` bridgings of full strings; `segment` allocates `Array(text.utf16)`, filters/sorts spans, up to 65 candidate scans per drifted span (O(K×65×spanLen)); `buildAttributedString` appends per segment. |
| `LiveTurnBuffer` token mutation COW | `LiveTurnBuffer.swift:115-127`, `:138-148`, `:206-222` | every committed input token / partial output token | L | Published snapshot holds previous String buffers → in-place `+=` copies entire growing string per token (O(L), quadratic per turn). |
| Gathering feed body | `GatheringFeedView.swift:31-108`, `:204-341`, `:346-420` | every `activeTurns` write (raw input rate + 150 ms output), `turns` append, `gatheringSpeakers` change | T (≤50), A, speakers | `speakerMap` O(S) per body; ForEach diff O(T+A); live resolve per A; visible rows re-render `UncertainTextView` with spans + `.textSelection`; `.onChange(activeTurns)` scrolls on every token; scroll-geometry state mutations. |
| `GatheringSpeakerRail` | `GatheringSpeakerRail.swift:28-59`, `:61-119`; `GatheringScreen.swift:76-86`, `:105-121` | `gatheringSpeakers` change/body re-eval (GatheringScreen also reads turns etc.) | S | Non-lazy `HStack`/`ForEach(speakers)` inside horizontal ScrollView; `GatheringScreen.topHeader` 4-candidate `ViewThatFits`. |
| `GatheringFooterView` | `GatheringFooterView.swift:15-179`, `:190-248`; `GatheringFeedView` reads vm | liveState / isPlayingLiveAudio / mute edges, 20 Hz via `LiveAudioBarsView` leaf only | — | Whole footer body re-renders on state/mute/playback edges; meter is leaf-isolated. |
| `AudioBarsView` | `AudioBarsView.swift:28-50`, `:56-82` | 20 Hz (`vm.audioLevel`) in each mounted meter | capsules ≤4 per meter; 1–3 meters visible | 4 implicit `.spring(response:0.14)` animations retargeted every 50 ms; continuous animation work while live. |
| `PulsingDot` `PhaseAnimator` | `KhuuComponents.swift:245-260`; used at `PartnerTurnStageView.swift:205`, `PartnerStatusActionsView.swift:386-387,548-549,556-557`, `GatheringFeedView.swift:360,384`, `GatheringSpeakerRail.swift:86-87`, `GatheringFooterView` (via status) | continuously while dot view is mounted (0.75 s ease loop) | mounted dots | Keeps a repeating SwiftUI animation transaction active; constant render-loop work while live/streaming. |
| Diagnostics mutation path | `ConversationViewModel.swift:1831-1845`; `LiveDiagnosticsHudView.swift:23-210` | 20 Hz UI events; HUD only reads when `devSettings.showHud` | — | 12 struct field writes per event (even when values equal); if HUD visible, its body re-evaluates each write and expanded `FlowLayout`s re-measure all pills (`KhuuComponents.swift:280-353`: `sizeThatFits` and `placeSubviews` each call `subview.sizeThatFits` for every item). |
| CarPlay snapshot/sync | `ConversationViewModel.swift:2754-2817`; `NowPlayingCardRenderer.swift:160-301`; `NowPlayingSessionController.swift:87-133,158-220`; `LiveActivityController.swift:80-137,348-396`; `KhuuCarPlayAppBridge.swift:39-93` | ≥120 ms coalesce (~8.3 Hz) on partial frames + immediate on playback/turn/health/route transitions | A, L, T | Snapshot build maps/resolves A active turns, sanitizes 2-3 strings (O(L)); LiveActivity sanitizes 4 more strings with Unicode-scalar loops (O(L)); NowPlaying 180 ms metadata writes + 300 ms detached 600×600 artwork render; ActivityKit gate 180 ms; bridge state equality over snapshot + `recentTurns` (up to 50 turns deep string compare when snapshot equal) and 150 ms delivery coalesce. |
| Persistence per turn / correction / phonetic | `ConversationViewModel.swift:2486`, `:1236`, `:1402`, `:1439`, `:2455`; `LocalPersistence.swift:116-120`, `:367-385`, `:397-452` | per committed turn, back-translation, correction, phonetic completion | T (≤50), text length | `saveTurns` copies suffix(50), `storageQueue.async` JSON-encodes full array, writes atomically, sets file protection/backup flags (multiple `FileManager.setAttributes`/`setResourceValues` per write). Background scene calls `flushPendingWrites()` sync on MainActor (`:389-394`). |
| Playback progress loop | `ConversationViewModel.swift:2245-2270`, `:2272-2284`, `:2287-2304` | per audio chunk on MainActor + 250 ms tick while pending | TTS text length | Per chunk base64 trim/byte-count, `getTurn()?.output` concat, tracker update; each tick sends WS `.playbackProgress` with full `text`; carried by `LivePlaybackProgressTracker.Update` (`Packages/KhuuCore/Sources/KhuuCore/Reducers/LivePlaybackProgressTracker.swift`). |
| Timers (watchdog/prune/recording) | `ConversationViewModel.swift:1122-1139`, `:2209-2220`, `:2876-2888` | 1 Hz manual, 500 ms auto, 5 s auto | tiny | Watchdog `evaluateStreamWatchdog` (`:2192-2207`) reads `activeTurns.count`/`isVoiceDetected`; no accumulation. |
| `ToastCenter` / `HapticsController` | `KhuuToast.swift:81-152`; `HapticsController.swift:52-159` | event-driven toasts/core haptics | bounded | Toast items bounded 3/placement (`KhuuToast.swift:84`, `:142-151`); dismiss tasks keyed by id; haptic throttle dictionary fixed cue set (`HapticsController.swift:58`). |

---

## 3. State growth & retention table

| Property / cache / persistence | Bound / reset (file:line) | Growth source | Reset on manual cycle (OFF/ON)? | Reset on soft reconnect (`onReconnecting`)? | UI visibility / rendering impact |
|---|---|---|---|---|---|
| `turns: [ConversationTurn]` (`ConversationViewModel.swift:13`) | Cap 50: append evicts oldest (`:2481-2485`); load also caps 50 (`LocalPersistence.swift:98`,`105`); cleared only by `clearConversation` (`ConversationViewModel.swift:443-458`) | One per committed turn (`:2093`), correction edits in place (`:1396-1439`), phonetic enrichment (`:2454`), back-translation (`:1235`) | **No** (stopLiveSession clears `turnBuffer`/`activeTurns` at `:1007-1008` but not `turns`) | **No** (`onReconnecting` does not touch `turns`, `:1730-1762`) | Read by both panes/feed; `GatheringFeedView` ForEach + `.animation(value: turns.count)` (`GatheringFeedView.swift:45-53`, `:98`); passed to CarPlay bridge `recentTurns` (`ConversationViewModel.swift:2812-2815`); `ForEach` diffing and history memory grow 0→50 then stay max. |
| `turns` persisted file + `cacheLock.turns` (`LocalPersistence.swift:10,23,28-31,93-120`) | 50 suffix on load/save (`:98`,`105`,`117`); file replaced atomically each save; not cleared on cycle | Every `saveTurns` call (turn/backtranslate/correct/phonetic) | No | No | Write path is `storageQueue.async`; each write encodes full up-to-50-turn JSON (`:367-385`); background scene blocks MainActor until drained (`:389-394`). No direct render. |
| `activeTurns: [LiveTurnSnapshot]` (`ConversationViewModel.swift:35`) | `LiveTurnBuffer.maxBufferedTurns = 8` (`LiveTurnBuffer.swift:101,122-125`); cleared at stop/start (`ConversationViewModel.swift:1008`, `:448`, `:1740`), pruned stale >25 s (`LiveTurnBuffer.swift:500-517`, loop `ConversationViewModel.swift:2876-2888`) | Assigned at `:1975` (every input frame), `:2005`, `:2058`, `:2136`, `:2143`, `:2228`, `:2884` | Yes — `stopLiveSession` sets `activeTurns = []` (`:1008`) and start resets session (`:716-723`); a cycle clears the array/backlog | Yes — `onReconnecting` clears `turnBuffer` and `activeTurns = []` (`:1739-1740`) | Drives `FaceToFaceScreen.pickLivePreview` / whole screen and `GatheringFeedView` live section + scroll; cost grows with A≤8 and live text length per mention. |
| `turnBuffer` internal `State.order`/`turns` (`LiveTurnBuffer.swift:103-127`) | Max 8 turns (`:101,122-125`); `clear()` (`:586-591`) on stop (`ConversationViewModel.swift:1007`), clear (`:447`), reconnect (`:1739`); stale prune (`:500-517`) | `appendInput`/`setProvisionalInput`/`appendOutput`/metadata/identity per server frame (`ConversationViewModel.swift:1942-2003`) | Yes (cleared at stop) | Yes (cleared on reconnect) | Fed into `activeTurns`; per-token COW cost F7-03; `getActiveTurns` O(A·L) per publish. |
| `diagnostics: LiveDiagnosticsState` (`KhuuModels.swift:680-719`; VM `:37`) | Reset at session start/stop via `resetTransientDiagnostics` (`ConversationViewModel.swift:1031-1069`; called in `startAutoLive` `:703`, manual start `:795`, and `stopLiveSession` `:1021`); individual counters not bounded within session: `echoGateSuppressedMs += 20` per shielded UI frame (`:1843-1845`), `wsReconnectCount += 1` per reconnect (`:1738`), `guardrailRejectCount += 1` (`:1155`, `:2139`), `reconnectAttempts = attempt` (`:1737`; reset on `.ready` `:1891`) | Every capture UI frame (12 fields, `:1833-1845`), playback state (`:1630`), RTT (`:1727`), health/telemetry (`:2147-2160`), config sync writes (`syncAudioConfig` `:2712-2726`) | Reset at stop and start (`:1021`, `:703`) | Partially: `reconnectAttempts`/`wsReconnectCount` updated/incremented (`:1737-1738`), `isStreamStalled` cleared (`:1736`); other counters/values persist until next full start/stop | Read by `LiveDiagnosticsHudView` only (`LiveDiagnosticsHudView.swift:23,41-210`), plus internal `syncAudioConfig` reads (`ConversationViewModel.swift:2664-2726`); growing counters don't re-render unless HUD visible; 12 unguarded writes per 20 Hz frame always execute. |
| `gatheringSpeakers: [GatheringSpeakerProfile]` (`ConversationViewModel.swift:36`) | No explicit cap on append (`:2169`); replaced by speakerId match (`:2166-2167`); cleared at clearConversation (`:446`), startAutoLive (`:717`), startManual (`:806`) | `.gatheringSpeaker` server frames (`:2165-2170`); user edits mutate in place (`:468-477`) | Cleared on new startAutoLive; stop alone does not clear | **No** — `onReconnecting` doesn't clear (`:1730-1762`) | `GatheringScreen` body reads it, `GatheringFeedView` builds speakerMap each body from it, `GatheringSpeakerRail` non-lazy ForEach; new/updated speakers re-render whole GatheringScreen. Stale profiles can display after soft reconnect (handoff note). |
| `speakerMemory` (`SpeakerMemory`: `KhuuModels.swift:754-761`; VM `:12`) | `corrections` bounded 60 (`ConversationViewModel.swift:2495-2498`); `vocabulary` bounded 200 only in persistence copy (`LocalPersistence.swift:88-90`, `:249-254`) — in-memory can append unbounded in profile card (`PartnerProfileCardView.swift:336-343`) | Learned correction per fix (`ConversationViewModel.swift:2491-2501`); manual vocabulary add in profile card | Not reset by cycle | Not reset on reconnect | Only rendered in profile card (`PartnerProfileCardView.swift:296-402` FlowLayout over all vocabulary/corrections); full object included in start options (`ConversationViewModel.swift:2620`) and `.memoryUpdate` (`:339-346`, `:478-480`); persisted async to speaker-memory file (`LocalPersistence.swift:87-91`). |
| `ttsCache: [String: Data]`, `ttsCacheOrder`, `ttsCacheBytes` (`ConversationViewModel.swift:62-65`) | 24 entries / 16 MiB (`:2848-2864`); cleared on clearConversation (`:451`) and memory warning (`:2872-2874`, `AppContainer.swift:393-403`); `deactivate`/stop does not clear | Captured turn WAV at turnComplete (`:2099-2104`), replay fetch (`:1502-1514`), alternative speak (`:1586`), manual fallback (`:2402-2413`) | **No** | No | No UI rendering; retains up to 16 MB audio Data across cycles/reconnects; LRU updates are O(24). |
| `TurnSignatureRegistry` (`TurnSignatureRegistry.swift`; VM `:101`) | `maxEntries = 256` (`TurnSignatureRegistry.swift:6-7`, evicts oldest `:20-26`); reset at clear (`:449`), start auto (`:716`), start manual (`:805`), reconnect (`:1741`) | `registerTurnSignature` per turn with seq/segmentId (`ConversationViewModel.swift:2464-2480`) | Reset on start/stop | Reset (`:1741`) | Not rendered; dictionary bounded. |
| `ToastCenter.items` / `dismissTasks` (`KhuuToast.swift:82-84`) | Max 3 per placement with eviction (`:84`, `:142-151`); transient dismiss task per id (`:112-127`); persistent items kept | Errors/status/network/live notices (`KhuuApp.swift:206-263`, `ConversationViewModel.swift` toast calls) | Not reset by cycle | Not reset | Toast host observes `center.items` (`KhuuToast.swift:159-215`); bounded. Persistent offline toast (`KhuuApp.swift:218-228`) is re-shown/cancelled on connectivity changes; no unbounded list. |
| `KhuuCarPlayAppBridge.state` / `lastDeliveredState` (`Khuu/CarPlay/KhuuCarPlayAppBridge.swift:29-35`) | Single struct holding snapshot + `recentTurns` array (up to 50); observer dictionary entries added/removed by CarPlay scene (specialist 5) | Every `syncCarPlayAppBridge` (`ConversationViewModel.swift:2809-2817`), `appendTurn` (`:2487`), `stopLiveSession` (`:1023`) | Snapshot nil on stop; `recentTurns` still passed as `turns` even when inactive (`:2812-2815`) | Snapshot refreshed via `syncCarPlaySurfaces(immediate:true)` in `onReconnecting` (`:1760`) with old `turns` preserved | Equality compares snapshot then `recentTurns`; observer delivery feeds CarPlay templates (specialist 5); memory bounded 50 turns. |
| `LiveActivityController` state (`lastSubmittedState`, `pendingUpdate`, `pendingTrailingState`, `cachedArtwork` in NowPlaying) | Single slots, overwritten/coalesced (`LiveActivityController.swift:57-67`, `:150-202`, `:348-396`); `end()`/`deactivate()` clear (`LiveActivityController.swift:398-420`; `NowPlayingSessionController.swift:135-156`) | Every snapshot update | Ended on stop (`ConversationViewModel.swift:1005-1006`) | Not cleared on reconnect until ready/start snapshot sync (`syncCarPlaySurfaces` in `onReconnecting` only if active) | ActivityKit/widget content updated throttled ≥180 ms; widget static per entry; no unbounded queue (newest-wins pump). |
| `FaceToFaceScreen` UI state (`composerDrafts`, `paneStates`, `showClearConfirm` `:16-18`; `PaneState` store `FaceToFacePaneState.swift:29-49`) | 2 language keys, dictionaries keyed by `LanguageCode`; drafts cleared on partner language change (`FaceToFaceScreen.swift:132-145`); `cleanUpPaneStatesOnDisappear` (`:151-153`, `:156-171`) | User edits/open overlays | Not affected by cycle (view-owned) | Not affected | Bounded; `paneState.showProfileCard`/editing flows. |
| `PartnerTurnStageView.maxLiveLen` (`PartnerTurnStageView.swift:40`) | Reset on `livePreview?.id` / `targetLang` change (`:146-151`), monotonic within a turn (`:152-156`) | Live text length per turn | Resets when preview changes/ends | — | Int only affects font sizing; bounded by turn length. |
| `LiveDiagnosticsHudView` state | `expanded`, `copiedSnapshot` (`LiveDiagnosticsHudView.swift:11-12`); one-shot 1.6 s task (`:297-300`) | User | — | — | Bounded; renders from `vm.diagnostics` at 20 Hz updates when visible. |

---

## 4. Lifecycle analysis

### App foreground / background
- `KhuuApp` observes `scenePhase` inside the phone `WindowGroup` content (`KhuuApp.swift:84`, `:104-116`):
  - `.active` → `PrivacyShield.setProtected(false)` + `AppContainer.handleSceneDidBecomeActive()` (`:107-108`), which restarts haptics, refreshes route snapshot + auto-car profile, resumes nearby discovery, sets `walkieVM.isWalkieVisible = (screenMode == .walkie)` and calls `walkieVM.reconnectNowIfNeeded()`, restores idle timer if a live/manual/walkie capture is active, and flushes any pending intent (`AppContainer.swift:256-272`). It does not touch `ConversationViewModel` timers/sync tasks (they are still active from session start).
  - `.background` → `PrivacyShield.setProtected(true)` + `handleSceneDidEnterBackground()` (`AppContainer.swift:274-280`): sets `isIdleTimerDisabled = false`, `walkieVM.isWalkieVisible = false` (didSet cancels voice recording and sends Walkie `.offline` presence, `WalkieViewModel.swift:23-42`), pauses nearby discovery, and calls `persistence.flushPendingWrites()` synchronously on MainActor (`LocalPersistence.swift:387-394`).
  - Background audio is enabled (`Info.plist:88-91`), so a live session intentionally continues while backgrounded; `ConversationViewModel` tasks are not scene-gated (see F7-06).
- `KhuuAppBootstrap.ensureAppLaunchStarted` is idempotent per process (`KhuuApp.swift:29-42`); `AppContainer.onAppLaunch` runs once (`:180-197`), cleans orphaned Live Activities (`:183`), refreshes route, awaits pack status + capabilities, maybe shows server sheet, dispatches pending app-intent action. `RootContentView.task` awaits this (`KhuuApp.swift:98-100`); repeated task calls are safe.

### CarPlay active while phone backgrounded
- CarPlay cold launch bootstraps via `KhuuAppDelegate.didFinishLaunching` → `KhuuAppBootstrap.containerIfNeeded()` (`KhuuAppDelegate.swift:8-15`), so the same `ConversationViewModel` exists even if the phone window scene never appears.
- Phone window scene entering background executes `handleSceneDidEnterBackground()` above; `screenMode` stays `.faceToFace`/`.gathering`, so `ConversationViewModel` stays live and its MainActor work continues (20 Hz capture-UI Tasks + timers + `syncCarPlaySurfaces` at ≥120 ms from partial output/input transcripts; see F7-06 and UI map row “CarPlay / NowPlaying / LiveActivity surface sync”).
- `walkieVM.isWalkieVisible` is forced false while backgrounded even if `screenMode == .walkie`; on foreground it is restored to `(screenMode == .walkie)` (`AppContainer.swift:261`). A Walkie recording active at background is cancelled (`WalkieViewModel.swift:33` via didSet). Live translation is intentionally not stopped by backgrounding.
- Phone UI body evaluations stop while the phone window is off-screen, but the VM still invalidates observed properties (`audioLevel`, `isVoiceDetected`, `liveState`, `diagnostics`, `activeTurns`, `isPlayingLiveAudio`, etc.), schedules `carPlaySyncTask` (120 ms coalesce) and builds `CarPlaySurfaceSnapshot` from active turns/turns, hands to NowPlaying/LiveActivity/CarPlay bridge. `handleSceneDidEnterBackground` does not pause or coalesce any of this.

### Walkie ↔ Live visibility / ownership
- Entering Walkie (`AppContainer.openWalkieMode`, `:199-205`): `conversationVM.cancelPendingTextWork()`, `conversationVM.stopLiveSession()`, `conversationVM.releaseAudioEngineOwnership()`, `sharedAudioEngine.stopAll()`, then `screenMode = .walkie` (didSet → `walkieVM.isWalkieVisible = true`). `stopLiveSession` cancels all VM tasks (`ConversationViewModel.swift:952-973`), disconnects WS, clears `activeTurns`/`turnBuffer`, ends NowPlaying/LiveActivity (`:1005-1008`). So no live UI tasks are left behind while in Walkie (except `turns`/persistence, see state table).
- Returning to Live (`AppContainer.returnToFaceToFace`, `:207-224`): cancels Walkie recording/replay, `sharedAudioEngine.stopAll()`, `conversationVM.bindAudioEngineCallbacks()` (re-acquires `.conversation` ownership; `LiveAudioEngine.acquireOwnership` replaces callbacks and lease without stacking, `LiveAudioEngine.swift:599-627`), clears/switches gathering mode, `syncAudioConfig()`. Live is not auto-restarted; user/intent starts a new session (`onAppLaunch`/`handleSceneDidBecomeActive` handle pending intents, `:180-197`, `:266-271`).
- `WalkieViewModel` callbacks are visibility-gated for recording (`WalkieViewModel.swift:579-616` guards `isWalkieVisible`/session) and auto-play is gated `isAppActive && isWalkieVisible` (`:1316-1321`); its audio-capture UI updates are limited to active voice recording (`:597-604`). No duplicate live-engine callback slots observed (`acquireOwnership` atomically swaps all callback slots, `LiveAudioEngine.swift:599-627`).
- Walkie UI state accumulation is out of this shard (`WalkieViewModel.messages` etc.); only noted that backgrounding cancels recording and marks presence offline.

### Tasks/timers continuing off-screen
| Task | Starts | Cancelled |
|---|---|---|
| `streamWatchdogTask` (500 ms loop) | `startAutoLive` (`:738-739` → `:2209-2220`), `startManualTurnWithGrantedPermission` (`:849`) | `stopLiveSession` (`:964-965`); `startStreamWatchdog` cancels prior (`:2210`) |
| `stalePruneTask` (5 s loop) | `startAutoLive` (`:738` → `:2876-2888`) | `stopLiveSession` (`:960-961`) |
| `recordingTimerTask` (1 Hz loop, manual only, auto-stops at 60 s via `finishManualTurn` `:1130-1133`) | `startManualTurn...` (`:830`, `:848` → `:1122-1139`) | `stopLiveSession` (`:958-959`); recreated on next start |
| `playbackProgressTask` (250 ms loop while pending turns) | `startPlaybackProgressLoop` (`:2287-2304`) from `noteLivePlaybackChunk` (`:2269`) / playback active (`:1653`) | `stopLiveSession` (`:970-971`); playback ended (`:1656-1657`); loop self-clears when no pending turns (`:2296-2298`) |
| `volatileDebounceTask` (150 ms one-shot, self-throttling latch) | `scheduleVolatileCaptionFlush` (`:2222-2233`) | `stopLiveSession` (`:966-967`) |
| `carPlaySyncTask` (≥120 ms one-shot) | `syncCarPlaySurfaces(immediate:false)` (`:2784-2807`) | `stopLiveSession` (`:968-969`), `activateCarPlaySurfaces` (`:2768-2769`), immediate sync (`:2803-2804`) |
| `finalizedHoldTask` (1.2 s) | `holdFinalizedTurnBriefly` (`:2235-2243`) | `stopLiveSession` (`:962-963`), next call (`:2236`) |
| `pendingDeactivateSafetyTask` (20 s) | `schedulePendingDeactivateSafetyTimer` (`:1071-1083`) | `stopLiveSession` (`:972-973`), start paths (`:714-715`, `:802-803`), `maybeDeactivateAfterTrailingPlayback` (`:1110-1111`) |
| `activeManualFallbackTask` / `manualCompletionDeadlineTask` | `finishManualTurn` (`:865-919`) | `stopLiveSession` (`:953-956`), completion/cancel paths |
| SwiftUI view tasks (`holdTimerTask` 350 ms `PartnerBottomDockView.swift:434-441`; `readyFlashTask` 750 ms `:164-173`; profile-card `namePersistTask` 400 ms / `resetConfirmTask` 3 s `PartnerProfileCardView.swift:467-485`, `:301-316`; mobile sheets' `glossaryPersistTask` 500 ms `LiveSettingsSheet.swift:503-521`; `testTask` `ServerConnectionSheet.swift:279-280`, `:511-513`) | User interaction / view appearance | `onDisappear`/`onChange` handlers where implemented; `LiveSettingsSheet` flushes on background (`.onChange(scenePhase)` `:492-496`); `PartnerProfileCardView` flushes name/glossary on background (`:428-432`). |
| `LiveActivityController` heartbeat (45 s), state observer, command chain | `start` (`LiveActivityController.swift:264-346`, `:424-459`) | `end` (`:398-420`), `endForAppTermination` (`:240-262`); observer task ends on activity dismissed/ended |
| `NowPlayingSessionController` artwork render task (detached, ~3 Hz throttled) | `requestArtworkRender` (`NowPlayingSessionController.swift:173-219`) | `deactivate` (`:135-156`) cancels tasks/clears state; generation guard drops stale completions |
| `AppContainer` lifecycle observers (`willTerminateNotification`, `didReceiveMemoryWarningNotification`) | `wireSystemIntegrations` (`AppContainer.swift:377-404`) | Stored in `lifecycleTokens` for container lifetime; memory warning trims caches (`ConversationViewModel.trimCachesForMemoryPressure`, `WalkieViewModel`). |

All session-scoped VM tasks are cancelled on `stopLiveSession`; there is no duplicate timer accumulation across manual cycles. However, none of them are paused by scene background or phone-off-screen/CarPlay state (F7-06).

---

## 5. Leads not meeting the evidence bar

1. **`LiveDiagnosticsHudView` expanded `FlowLayout` 20 Hz re-render cost** — `LiveDiagnosticsHudView.swift:23`, `:132-202`; `ConversationViewModel.swift:1833-1845`; `KhuuComponents.swift:280-353`. The cost is real when `devSettings.showHud` is enabled (20 Hz body re-eval of a large view; each `FlowLayout` measures every child twice per layout pass). Missing proof: this is a constant work rate, not an accumulating one, so it does not by itself explain progressive worsening over minutes; no runtime measurement available on this Linux host. (Still relevant as an amplifier when diagnosing S1/S2 with the HUD enabled.)
2. **`AudioBarsView` implicit spring retargeting at 20 Hz** — `AudioBarsView.swift:32-47`; up to 12 capsules animated across spine/docks with `.spring(response: 0.14)`. Constant animation churn during active capture; no accumulating state or measured GPU/CPU impact in static code, so not promoted to a confirmed finding.
3. **`PulsingDot` `PhaseAnimator` continuous animation** — `KhuuComponents.swift:245-260`; mounted in live stage/status pills/cards. Repeating 0.75 s animation while mounted; constant, not growing. Missing proof: measurable contribution to degradation versus SwiftUI render throttling.
4. **Thermal/energy throttling from off-screen 20 Hz MainActor wakeups + detached 600×600 artwork renders** — `ConversationViewModel.swift:1829-1845`; `NowPlayingSessionController.swift:173-219`; `AppContainer.swift:274-280`. Plausible downstream amplifier of F7-06, but requiring Instruments/device measurements; only the deterministic background-work mechanism is claimed in F7-06.
5. **`UncertainTextSegmenter` span-mapping correctness issues (`BUG-002`/`BUG-003` in `audits/HARVEST_REPORT.md`)** — not a UI cost finding; no time-dependent degradation. Not in scope here.
6. **`turns` re-render via `RootContentView` observing `conversationVM.settings`** — `KhuuApp.swift:195-205` (`.onChange(of: container.conversationVM.settings.gatheringMode)` reads the `settings` struct; `authUnauthorized`/`errorMessage` similarly). Any settings mutation invalidates the root view and swaps/re-renders the screen; however settings mutations are rare/user-driven, so no over-minutes degradation mechanism.
7. **`KhuuLiveActivityWidget` / `KhuuLiveActivityAttributes`** — inspected: static rendering from `ContentState` (`KhuuWidgets/KhuuLiveActivityWidget.swift:119+`, `:315+`; `Khuu/Shared/KhuuLiveActivityAttributes.swift:16-33`, `:180-274`), no timers/TimelineView/per-render accumulation. No finding.
8. **`NativeAudioControls`, `DevSettingsSheet`, `ServerConnectionSheet`** — no hot-path or leak issues observed; test/persist tasks are cancelled on disappear (`ServerConnectionSheet.swift:511-513`) and sheet settings saves are debounced/flushed (`LiveSettingsSheet.swift:489-521`, `PartnerProfileCardView.swift:467-485`).

---

## 6. Cross-shard handoffs

| Handoff to | File:line | Issue |
|---|---|---|
| **Specialist 1 (`inv-cycle-diff`)** | `ConversationViewModel.swift:943-1024`, `:1730-1762`, `:657-741`, `:443-458` | Manual cycle clears `turnBuffer`/`activeTurns`/timers/diagnostics, but survives differences: `turns` (cap 50, persists across OFF/ON and reconnect), `gatheringSpeakers` cleared at `startAutoLive`/`startManual`/`clearConversation` but **not** at `stopLiveSession` or `onReconnecting`; `speakerMemory` and `ttsCache` not cleared by cycle; soft reconnect clears `turnBuffer`/`activeTurns`/`turnSignatures` (`:1739-1741`), resets playback tracker, but not `turns`/`gatheringSpeakers`/`pendingDeactivateAfterPlayback`; `volatileDebounceTask` not cancelled in `onReconnecting` while `turnBuffer` is cleared (`:1748` vs `:1739`). |
| **Specialist 2 (`inv-queues-latency`)** | `ConversationViewModel.swift:2245-2304`, `:2022-2029`; `Packages/KhuuCore/Sources/KhuuCore/Reducers/LivePlaybackProgressTracker.swift` | Playback progress: each 250 ms tick sends `.playbackProgress` carrying full `text` (`sendPlaybackProgressUpdates` `:2272-2284`); `recordChunk` called per incoming TTS audio chunk on MainActor with base64 trim/utf8 count and `turnBuffer.getTurn()?.output` concat (`:2245-2270`); `LiveTurnBuffer` COW/string-copy cost (F7-03) also affects queue-side snapshot cost. |
| **Specialist 3 (`inv-context-accuracy`)** | `ConversationViewModel.swift:2620-2621`, `:339-346`, `:1354-1356`, `:2503-2512`; `PartnerProfileCardView.swift:336-343`; `LocalPersistence.swift:249-254` | Full `speakerMemory` (vocabulary can grow past the 200 cap in memory because persistence bounds only its copy) is embedded in session options and `.memoryUpdate`; `recentContextMessages(limit: 8)` built from `turns` on every options rebuild. Supplied here as UI/state retention; context-bloat analysis belongs to specialist 3. |
| **Specialist 5 (`inv-carplay`)** | `ConversationViewModel.swift:2767-2817`; `NowPlayingCardRenderer.swift:160-301`; `NowPlayingSessionController.swift:78-133`, `:158-220`; `LiveActivityController.swift:105-202`, `:348-396`; `Khuu/CarPlay/KhuuCarPlayAppBridge.swift:23-93` | CarPlay snapshot sync is coalesced at ≥120 ms and bridge streaming delivery at 150 ms, but each sync resolves/sanitizes active turns and hands to `NowPlaying`/`LiveActivity`/bridge on MainActor; `NowPlaying` renders 600×600 artwork every ~300 ms on a detached userInitiated task during partial streaming; `LiveActivity` sanitizes 4 strings per update and maintains serialized ActivityKit command chain. CarPlay scene template rebuild/observer cost not audited here (specialist 5). |
| **Specialist 5 + 1 (S3 dirty UI state)** | `ConversationViewModel.swift:1730-1762`, `:2165-2170`; `GatheringFeedView.swift:33-36`; `GatheringSpeakerRail.swift:41-48` | `onReconnecting` clears turns buffer/active turns but leaves `gatheringSpeakers` (speaker profiles/color/voiceStatus/cloned state) and `viewingTurnIndexFromEnd` untouched while new server sessions restart turn/speaker IDs; stale speaker pills/mappings can be shown after reconnect. |
| **Specialist 4 (`inv-audio-echo`)** | `ConversationViewModel.swift:1626-1664`, `:1823-1868`; `LiveAudioEngine.swift:272` | Playback state callback spawns MainActor Task per event and bypasses 120 ms CarPlay throttle with `immediate: true` (`:1631-1633`); capture UI Task at 20 Hz + `diagnostics.echoGateSuppressedMs` increments per shielded UI frame (`:1843-1845`) — engine-side echo/shield semantics remain specialist 4’s shard. |
| **Specialist 6 (`inv-network-recovery`)** | `ConversationViewModel.swift:1719-1722`, `:1724-1728`; `Khuu/App/NetworkMonitor.swift` | Server-frame handling is posted one MainActor Task per frame with no coalescing/drop and no sequence backpressure; reconnect handlers are UI-observed through `liveState`, `isStreamStalled`, `diagnostics.reconnectAttempts/wsReconnectCount` (reconnect state machine belongs to specialist 6). |
| **Specialist 1/5 (widget/Live Activity intent path)** | `Khuu/Shared/KhuuLiveActivityAttributes.swift:180-274`; `Khuu/Audio/LiveActivityController.swift:70-77`, `:221-235`; `AppContainer.swift:356-375` | Activity/intent action bus routes `startLive/toggleMute/replayLast/stopLive` into `ConversationViewModel` on MainActor; unhandled actions trigger Activity cleanup. No unbounded state found here; flagged for completeness with specialist 5. |
