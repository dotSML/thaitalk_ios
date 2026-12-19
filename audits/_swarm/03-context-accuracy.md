# 03 — Context Bloat, Prompt Drift & Streaming-Provider Degradation

- **Investigator:** `inv-context-accuracy` (specialist #3)
- **Scope:** static read-only audit of all client/server payloads, prompts, provider configs, context trackers, memory/glossary propagation, and long-lived streaming provider sessions in `/home/stenml/code/thaitalk_ios` (branch `audit/degradation-swarm` @ `bb5e96b`).
- **Environment constraint:** Linux x86_64 only; no Xcode/iOS SDK/simulator/device/audio/CarPlay hardware. No builds, tests, or runtime repros were attempted.

## Summary

| ID | Confidence | Symptoms | Primary file:line | One-line mechanism |
|---|---|---|---|---|
| F3-01 | High | S1-Live, S2-CarPlay, S3-Network | `Khuu/Features/Session/ConversationViewModel.swift:1768-1773`, `Khuu/Protocol/LiveWebSocketClient.swift:216-222,882-884,924-936` | Auto-reconnect reuses the stale `sessionOptionsSnapshot` captured at session start; as a long session ages, the server is re-seeded with increasingly old `recentContext` instead of the current conversation; only manual OFF/ON rebuilds the snapshot. |
| F3-02 | Medium | S1-Live, S2-CarPlay | `backend/server/geminiLiveDuplexBridge.ts:98-115,993-998,1042-1055`, `backend/src/utils/geminiLiveDuplexLogic.ts:131-150` | Duplex creates one provider interaction and never rotates it; silence keepalive keeps it alive and every GoAway/error reconnect resumes the same `interactionId`, so provider context grows for the whole session. |
| F3-03 | Medium | S1-Live, S2-CarPlay | `backend/src/utils/geminiLiveTranslateLogic.ts:12-14,70-103`, `backend/server/geminiLiveTranslateBridge.ts:736-752,828-834` | Two continuous raw-audio Gemini Live Translate sessions have no `contextWindowCompression` and are only rotated after 50 minutes (or GoAway/115s idle), allowing provider-side audio/transcript context to grow across the session. |
| F3-04 | High | S1-Live, S2-CarPlay | `backend/server/geminiLiveTranslateBridge.ts:1026-1032`, `backend/server/geminiLiveNativeBridge.ts:899-905`, `backend/server/geminiLiveDuplexBridge.ts:1152-1158`, `Khuu/Features/Session/ConversationViewModel.swift:2162-2163` | Mid-session memory/glossary/scene/tone/gender updates are dropped or only recorded as `pendingRestartKeys`; the client never restarts the session, so the setup-time instruction stays stale for the rest of a long session. |
| F3-05 | Medium | S1-Live, S2-CarPlay | `backend/server/sonioxSttSession.ts:1066-1080,1111-1122`, `backend/server/unifiedLiveBridge.ts:2057-2089` | The Soniox STT stream has no proactive fresh-stream rotation, and `memory_refresh` deliberately resumes the old stream via `reconnect_token`/`last_request` (`reuseStreamContext`), retaining provider decoder/LID/endpointing context across minutes. |
| F3-06 | High | S1-Live, S2-CarPlay | `Khuu/Features/Session/ConversationViewModel.swift:1433-1441,335-347,1354-1355`, `backend/src/utils/sonioxLiveLogic.ts:3436-3437,3455-3470` | Correcting a turn updates local `turns` and sends `memoryUpdate`, never a context replacement; server rolling context is append-only and `contextSeed` is permanently rejected after the first live turn, so stale uncorrected text stays in later prompts until manual restart. |

---

## Confirmed Findings

### F3-01 — Stale `sessionOptionsSnapshot` re-seeds long-running sessions with old conversation context on automatic reconnect

**Evidence**

`Khuu/Protocol/LiveWebSocketClient.swift:216-222`
```swift
    public func updateOptions(_ options: LiveSessionStartOptions) {
        lock.withLock { state in
            if !state.isExplicitlyClosed {
                state.lastOptions = options
            }
        }
    }
```

`Khuu/Features/Session/ConversationViewModel.swift:1768-1773`
```swift
        ws.optionsProvider = { [sessionOptionsSnapshot] in
            sessionOptionsSnapshot.withLock { state in
                let snapshot = state
                return snapshot
            }
        }
```

`Khuu/Protocol/LiveWebSocketClient.swift:882-884`
```swift
            state.reconnectAttempt += 1
            let nextOpts = state.optionsProvider?() ?? fallbackOpts
            state.lastOptions = nextOpts
```

`Khuu/Protocol/LiveWebSocketClient.swift:924-936`
```swift
        let latestOptions: LiveSessionStartOptions? = lock.withLock { state in
            if state.activeGeneration == generation {
                state.reconnectSleepTask = nil
            }
            guard state.activeGeneration == generation, !state.isExplicitlyClosed else { return nil }
            let resolved = state.optionsProvider?() ?? state.lastOptions ?? decision.options
            if let resolved {
                state.lastOptions = resolved
            }
            return resolved
        }
        if let latestOptions {
            openSocket(options: latestOptions, generation: generation)
        }
```

`Khuu/Features/Session/ConversationViewModel.swift:2481-2488`
```swift
        turns.append(turn)
        viewingTurnIndexFromEnd = 0
        if turns.count > 50 {
            turns.removeFirst(turns.count - 50)
        }
        persistence.saveTurns(turns)
        syncCarPlayAppBridge()
        return true
```

`Khuu/Features/Session/ConversationViewModel.swift:733-734`
```swift
        let options = buildSessionStartOptions(direction: .auto, turnMode: "auto")
        ws.connect(options: options)
```

`Khuu/Features/Session/ConversationViewModel.swift:2204-2206`
```swift
        if decision.shouldForceReconnect {
            ws.forceReconnect(reason: .watchdog)
        }
```

`Khuu/Features/Session/ConversationViewModel.swift:2591-2634` builds `recentContextMessages(limit: 8)` into `LiveSessionStartOptions` and stores the copy in `sessionOptionsSnapshot` (`2633`). `appendTurn` updates `turns` but never calls `buildSessionStartOptions` or refreshes `sessionOptionsSnapshot`.

**Mechanism**

1. `startAutoLive()` builds `LiveSessionStartOptions` once (`ConversationViewModel.swift:733`) with `recentContext: recentContextMessages(limit: 8)` (`2591-2634`, `2503-2512`) and writes that value into `sessionOptionsSnapshot` (`2633`). `LiveWebSocketClient.connect` stores the same options in `state.lastOptions`.
2. Every committed live turn is appended to `turns` (`appendTurn`, `2481-2488`), and `persistence.saveTurns` updates the on-disk history, but neither `sessionOptionsSnapshot` nor `LiveWebSocketClient.lastOptions` is refreshed. Only settings/memory/ambient/route/network code paths happen to call `ws.updateOptions(buildSessionStartOptions(...))` (`265-354`, `506`, `638-647`, `1694`).
3. On an **unexpected** socket loss, `LiveWebSocketClient.handleSocketFailure` resolves reconnect options through `state.optionsProvider` (`883`, `929`), which returns the old `sessionOptionsSnapshot`. The watchdog path (`2204-2206`) also calls `forceReconnect` without refreshing options.
4. The new server WebSocket receives that stale snapshot in `sessionInit` (`LiveWebSocketClient.swift:578-588`). `liveBridge.ts:1095-1119` copies `sanitized.recentContext` into `params.recentContext`, and the new unified-bridge server session constructs `new SonioxSessionContextTracker(params.recentContext, 8)` (`unifiedLiveBridge.ts:385-388`). The context tracker is therefore seeded with turns from the start of the previous session rather than the turns immediately before the disconnect.
5. Every later auto-reconnect reuses the same old snapshot (or the last settings-triggered snapshot), so context regression compounds: the longer the session has been running, the older the re-seeded `recentContext` is relative to the live conversation. A user-visible restart (OFF/ON) calls `startAutoLive()` again and builds a fresh snapshot from current `turns` (`733`), which is why cycling fixes the context.

**Why it worsens over minutes, not immediately**

The defect is invisible initially because the start-of-session snapshot is current. After 10/30/60 minutes of conversation, the same snapshot is increasingly stale. Any automatic reconnect (socket drop, half-open timeout, watchdog `forceReconnect`) then feeds the new server session context that predates the last minutes/hours of conversation. Repeated reconnects keep reusing that same snapshot, so the gap between actual conversation and server rolling context only grows with session age.

**Minimal root-cause fix sketch**

- Replace the stored snapshot with an options provider that rebuilds from live state on demand (e.g., call `buildSessionStartOptions(direction: .auto, turnMode: "auto")` inside `optionsProvider` on the main actor / via a current-state snapshot refreshed on every committed turn), or refresh `sessionOptionsSnapshot` in `appendTurn`.
- Ensure `optionsProvider` also refreshes on watchdog/auto reconnect and that the server's `sessionInit` context is bounded to the newest turns.
- After reconnect, optionally send a fresh `contextSeed` once ready.

---

### F3-02 — Gemini Live Duplex never rotates its interaction and resumes the same interaction on every reconnect

**Evidence**

`backend/server/geminiLiveDuplexBridge.ts:102-115`
```ts
  let interactionId = params.interactionId;
  if (!interactionId) {
    const config = buildGeminiLiveDuplexInteractionConfig({
      instruction: params.instruction,
      inputSampleRate: params.inputSampleRate,
    });
    const interaction = await ai.interactions.create(config as never);
    interactionId = interaction.id;
  }
  const connection = await ai.interactions.connect(interactionId, {
    transport: 'websocket',
    api_version: 'v1beta',
  });
  return toDuplexSession(connection, interactionId);
```

`backend/server/geminiLiveDuplexBridge.ts:993-998`
```ts
          const next = await openSessionFn({
            apiKey,
            instruction: initialInstruction,
            inputSampleRate: GEMINI_LIVE_DUPLEX_INPUT_SAMPLE_RATE,
            interactionId,
          });
```

`backend/server/geminiLiveDuplexBridge.ts:1008-1013`
```ts
          interactionId = next.interactionId ?? interactionId;
          session = next;
          reconnecting = false;
          reconnectAttempt = 0;
          flushPendingAudioWhileReconnecting();
          startReceiveLoop(next);
```

`backend/server/geminiLiveDuplexBridge.ts:1042-1055`
```ts
  keepaliveTimer = setInterval(() => {
    if (closed || isAborted() || reconnecting || !session) return;
    if (Date.now() - lastClientAudioSentAt < GEMINI_LIVE_DUPLEX_KEEPALIVE_INTERVAL_MS) {
      return;
    }
    void Promise.resolve(
      session.send({
        event_type: 'input.audio.append',
        data: DUPLEX_SILENCE_KEEPALIVE_B64,
      })
    ).catch(() => {
      // Ignore keepalive send race during reconnect.
    });
  }, GEMINI_LIVE_DUPLEX_KEEPALIVE_INTERVAL_MS);
```

`backend/src/utils/geminiLiveDuplexLogic.ts:131-150`
```ts
export function buildGeminiLiveDuplexInteractionConfig(
  params: GeminiLiveDuplexInteractionConfigParams
): Record<string, unknown> {
  return {
    model: GEMINI_LIVE_DUPLEX_MODEL,
    store: false,
    system_instruction: params.instruction,
    generation_config: {
      thinking_level: 'low',
      speech_config: [
        {
          voice: params.voiceName?.trim() || GEMINI_LIVE_DUPLEX_DEFAULT_VOICE,
        },
      ],
      audio_config: {
        input_stream: `audio/pcm;rate=${GEMINI_LIVE_DUPLEX_INPUT_SAMPLE_RATE}`,
      },
    },
  };
}
```

**Mechanism**

1. `defaultOpenGeminiLiveDuplexSession` creates the provider interaction only when `params.interactionId` is absent (`102-110`). The bridge keeps that `interactionId` for the life of the WebSocket session (`183`, `1039`) and has no max-age/max-turn rotation timer (only the three reconnect delays `68`).
2. All live audio is sent as `input.audio.append` events to the same interaction (`1060-1094`). When no client audio arrives, the 400 ms keepalive sends 100 ms of silent PCM (`69-71`, `1042-1055`), so the interaction never idles out and never receives a fresh context boundary.
3. On `goAway`, `interaction.requires_reconnection`, receive-stream failure, or send failure, `scheduleReconnect` calls `openSessionFn` with the existing `interactionId` (`993-998`), and the default opener calls `ai.interactions.connect(interactionId)` (`111-114`) rather than `interactions.create`. Provider-side interaction history/context is therefore continued across reconnects, not reset.
4. Over 10/30/60 minutes the single interaction accumulates every audio chunk, transcript, and model turn. The provider must attend to an ever-growing context (and cannot use the deliberate sliding-window compression configured for native/slot Gemini sessions); latency/TTFT and translation accuracy progressively drift. A manual OFF/ON closes the bridge and starts a new session with `interactionId` undefined, creating a fresh interaction, which is why cycling clears it.

**Why it worsens over minutes, not immediately**

Nothing fails on the first chunk or first turn. The interaction accumulates state monotonically; keepalive prevents idle teardown; reconnect deliberately preserves the same `interactionId`. Thus degradation scales with session duration and survives network/GoAway reconnects, and only a full session restart creates a new interaction.

**Minimal root-cause fix sketch**

- Add a max-age / max-turn interaction rotation that calls `interactions.create` with a freshly built instruction and drops the old `interactionId` (with clean pending-turn handling).
- Do not pass the old `interactionId` after `goAway`/`requires_reconnection` if rotation is desired; alternatively add provider-supported context compression/bounding and cap interaction lifetime.
- Reset keepalive/rotation state on rotation; preserve only bounded recent context.

---

### F3-03 — Gemini Live Translate has no context-window compression and rotates only after 50 minutes

**Evidence**

`backend/src/utils/geminiLiveTranslateLogic.ts:12-16`
```ts
export const GEMINI_LIVE_TRANSLATE_IDLE_TEARDOWN_MS = 115_000;
export const GEMINI_LIVE_TRANSLATE_MAX_SESSION_MS = 50 * 60 * 1000;
export const GEMINI_LIVE_TRANSLATE_INACTIVITY_LIMIT_MS = 120_000;
export const GEMINI_LIVE_TRANSLATE_INPUT_SAMPLE_RATE = 16_000;
export const GEMINI_LIVE_TRANSLATE_OUTPUT_SAMPLE_RATE = 24_000;
```

`backend/src/utils/geminiLiveTranslateLogic.ts:70-103`
```ts
export function buildGeminiLiveTranslateConfig(
  params: GeminiLiveTranslateConfigParams
): Record<string, unknown> {
  const model = params.model ?? DEFAULT_GEMINI_LIVE_TRANSLATE_MODEL;
  const voiceName = params.voiceName?.trim() || 'Puck';
  const translationConfig = {
    targetLanguageCode: targetLanguageForTranslateSession(
      params.targetLanguageCode
    ),
    echoTargetLanguage: false,
  };
  const allowTemperature =
    model !== OPT_IN_GEMINI_LIVE_TRANSLATE_MODEL &&
    typeof params.devTemperature === 'number' &&
    Number.isFinite(params.devTemperature);

  return {
    responseModalities: ['AUDIO'],
    inputAudioTranscription: {},
    outputAudioTranscription: {},
    speechConfig: {
      voiceConfig: {
        prebuiltVoiceConfig: { voiceName },
      },
    },
    ...(params.systemInstruction
      ? { systemInstruction: params.systemInstruction }
      : {}),
    generationConfig: {
      translationConfig,
      ...(allowTemperature ? { temperature: params.devTemperature } : {}),
    },
    translationConfig,
  };
}
```

`backend/server/geminiLiveTranslateBridge.ts:736-752`
```ts
      const instruction = buildGeminiLiveTranslateInstruction({
        targetLanguageCode: slot.targetLang,
        tone: params.tone,
        ...(params.partnerProfile
          ? {
              register: params.partnerProfile.register,
              politeParticle: params.partnerProfile.politeParticle,
              glossary: params.partnerProfile.customGlossary,
            }
          : {}),
      });
      const config = buildGeminiLiveTranslateConfig({
        targetLanguageCode: slot.targetLang,
        systemInstruction: instruction,
        model,
        voiceName: slot.targetLang === 'th' ? 'Kore' : 'Puck',
      });
```

`backend/server/geminiLiveTranslateBridge.ts:828-834`
```ts
      if (slot.rotateTimer) clearTimeout(slot.rotateTimer);
      slot.rotateTimer = setTimeout(() => {
        if (!closed && !isAborted() && slot.active) {
          void rebindSlot(slot, 'rotate');
        }
      }, GEMINI_LIVE_TRANSLATE_MAX_SESSION_MS);
      slot.rotateTimer.unref?.();
```

For comparison, sibling Gemini sessions do set compression:
- `backend/server/geminiLiveNativeBridge.ts:251-257` sets `contextWindowCompression` with `LIVE_CONTEXT_WINDOW_COMPRESSION` (`2048 -> 1024`, `backend/src/utils/liveProtocolLogic.ts:602-607`).
- `backend/server/liveTranslators/geminiLiveSlotTranslator.ts:105-111` sets the same compression.

**Mechanism**

1. For Auto Live/direction auto, `resolveTargets()` creates **two** direction-locked Gemini Live Translate slots (`geminiLiveTranslateBridge.ts:222-264`), and `sendAudioBase64` sends every resampled PCM chunk to every active slot (`876-924`). The same happens for one directional slot in manual mode.
2. `buildGeminiLiveTranslateConfig` sets `responseModalities`, transcription, speech, instruction, and translationConfig, but **does not set `contextWindowCompression`** (`70-103`). The only clean context boundary is the `rotateTimer` at `GEMINI_LIVE_TRANSLATE_MAX_SESSION_MS = 50 minutes` (`logic:13`, `bridge:828-834`), plus GoAway (`533-536`) and the 115 s idle teardown (`logic:12`, `bridge:650-662`). Continuous live conversation never hits the idle path.
3. Each slot's per-turn strings are reset on `turnComplete` (`resetSlotTurnState`, `503-513`), but the provider session itself retains the full audio/translation conversation history. Over 10/30/50 minutes this grows continuously, increasing provider attention/context pressure and making TTFT and translation drift worse. Running two auto slots doubles the accumulated audio context and cost.
4. A manual OFF/ON closes the bridge (`geminiLiveTranslateBridge.ts:1035-1039`) and opens fresh sessions with a fresh instruction; that resets provider context and explains why cycling fixes it.

**Why it worsens over minutes, not immediately**

The session is explicitly continuous raw audio; there is no token/window bound in the request config. The first minutes stay within a comfortable provider context, while a long continuous session (especially with two slots) steadily adds audio/transcript history until the provider must attend to an ever-larger context; rotation is delayed to 50 minutes. The failure is gradual latency/quality drift, not an immediate error.

**Minimal root-cause fix sketch**

- Add `contextWindowCompression` (`triggerTokens`/`slidingWindow.targetTokens`) to `buildGeminiLiveTranslateConfig`, matching native/slot configs.
- Rotate slots on a much shorter max age (e.g., 8–10 minutes) or when idle/GoAway, and/or feed only bounded recent text context rather than unbounded raw history.
- Consider reducing the two-slot auto pipeline to one active slot per detected direction or pre-opening/rebinding on language changes.

---

### F3-04 — Mid-session memory/glossary/scene/tone/gender updates are silently ignored by direct Gemini bridges; `pendingRestartKeys` never triggers a restart

**Evidence**

`backend/server/geminiLiveTranslateBridge.ts:1016-1032`
```ts
    updatePartnerProfile: (profile) => {
      if (closed || isAborted()) return;
      // Setup-only systemInstruction: rotate sessions cleanly to apply changes.
      const nextProfile = profile ?? undefined;
      if (JSON.stringify(nextProfile) === JSON.stringify(params.partnerProfile)) return;
      params.partnerProfile = nextProfile;
      for (const slot of slots) {
        void rebindSlot(slot, 'rotate');
      }
    },
    updateMemory: () => {},
    updateAmbient: () => {},
    updateGatheringSpeaker: () => {},
    updateDevConfig: () => ({
      appliedDevConfig: {},
      pendingRestartKeys: [],
    }),
```

`backend/server/geminiLiveTranslateBridge.ts:736-746` passes only `tone` and `partnerProfile` to `buildGeminiLiveTranslateInstruction`; `speakerMemory`/`sessionGlossary`/`scenePreset` are never passed to the instruction builder (`backend/src/utils/geminiLiveTranslateLogic.ts:106-138` only supports target/tone/register/particle/partner glossary).

`backend/server/geminiLiveNativeBridge.ts:851-873`
```ts
    onToneUpdate: (nextTone: ToneRegister) => {
      if (nextTone !== currentTone) {
        currentTone = nextTone;
        pendingRestartKeys.add('tone');
      }
      return {
        appliedDevConfig: {},
        pendingRestartKeys: Array.from(pendingRestartKeys),
      };
    },
    onGenderUpdate: (
      nextEnGender: SpeakerGender,
      nextThGender: SpeakerGender
    ) => {
      if (nextEnGender !== currentEnGender || nextThGender !== currentThGender) {
        currentEnGender = nextEnGender;
        currentThGender = nextThGender;
        pendingRestartKeys.add('gender');
      }
      return {
        appliedDevConfig: {},
        pendingRestartKeys: Array.from(pendingRestartKeys),
      };
    },
```

`backend/server/geminiLiveNativeBridge.ts:879-881`
```ts
    onContextSeed: (_turns: ContextMessage[]) => {
      // System instruction is setup-only for Bidi Live 1 sessions.
    },
```

`backend/server/geminiLiveNativeBridge.ts:899-905`
```ts
    updateMemory: (_update: SanitizedMemoryUpdate) => {
      pendingRestartKeys.add('memory');
      return {
        appliedDevConfig: {},
        pendingRestartKeys: Array.from(pendingRestartKeys),
      };
    },
```

`backend/server/geminiLiveDuplexBridge.ts:1102-1125`
```ts
    onToneUpdate: (nextTone: ToneRegister) => {
      if (nextTone !== currentTone) {
        currentTone = nextTone;
        pendingRestartKeys.add('tone');
      }
      return {
        appliedDevConfig: {},
        pendingRestartKeys: Array.from(pendingRestartKeys),
      };
    },
    onGenderUpdate: (
      nextEnGender: SpeakerGender,
      nextThGender: SpeakerGender
    ) => {
      if (nextEnGender !== currentEnGender || nextThGender !== currentThGender) {
        currentEnGender = nextEnGender;
        currentThGender = nextThGender;
        pendingRestartKeys.add('gender');
      }
      return {
        appliedDevConfig: {},
        pendingRestartKeys: Array.from(pendingRestartKeys),
      };
    },
```

`backend/server/geminiLiveDuplexBridge.ts:1132-1134`
```ts
    onContextSeed: (_turns: ContextMessage[]) => {
      // Context seeding is setup-only on Live Interactions.
    },
```

`backend/server/geminiLiveDuplexBridge.ts:1152-1158`
```ts
    updateMemory: (_update: SanitizedMemoryUpdate) => {
      pendingRestartKeys.add('memory');
      return {
        appliedDevConfig: {},
        pendingRestartKeys: Array.from(pendingRestartKeys),
      };
    },
```

`Khuu/Features/Session/ConversationViewModel.swift:2162-2163`
```swift
        case .devConfigAck(let pendingKeys, _):
            diagnostics.pendingServerRestartKeys = pendingKeys
```

`Khuu/Features/Settings/LiveDiagnosticsHudView.swift:198-200` only displays those keys as `Restart pending: ...`; there is no reconnect/rebind action in `ConversationViewModel`.

**Mechanism**

1. During a long Auto Live/CarPlay session, the user fixes a misheard turn (`correctTurn` -> `recordLearnedCorrection` -> `persistSpeakerMemory`, `ConversationViewModel.swift:1371-1441`, `335-347`) or edits the session glossary/scene/pause pacing (`persistSettings`, `313-324`). The client sends `.memoryUpdate(...)` with the new memory/glossary/scene/pacing.
2. `liveBridge.ts:1220-1234` forwards `updateMemory` to the active bridge. For `gemini_live_translate`, `updateMemory` is a literal no-op (`geminiLiveTranslateBridge.ts:1026`); its setup instruction does not include `speakerMemory` or `sessionGlossary` in the first place, and `updateDevConfig` returns no pending keys. For `gemini-live-1-full` and `gemini-live-duplex-1`, `updateMemory` only adds `'memory'` to `pendingRestartKeys`; tone/gender/partnerProfile/contextSeed behave similarly (`native:851-905`, `duplex:1102-1158`).
3. The server returns `devConfigAck` with `pendingRestartKeys`; the iOS client stores the list in `diagnostics.pendingServerRestartKeys` (`2162-2163`) and the diagnostics HUD only prints it (`LiveDiagnosticsHudView.swift:198-200`). No reconnect, re-init, or rebind occurs; the bridge keeps its original `systemInstruction` and session config.
4. Therefore every correction/glossary/scene/tone/gender change made after session start is effectively discarded for the remainder of the session (up to the 90-minute server cap). The model continues using stale names, glossary terms, register, and gender; the number of silently ignored changes grows over a long session. Only a manual OFF/ON rebuilds the bridge/instruction from current settings.

**Why it worsens over minutes, not immediately**

A freshly started session uses the current setup values. Degradation appears as soon as the user makes in-session corrections or edits without cycling: each later turn still uses the original instruction, while the user's expected vocabulary/register/gender/glossary has moved on. Over tens of minutes of conversation, multiple corrections and edits accumulate unused, and the mismatch persists for the rest of the session; a manual cycle applies the accumulated values at once.

**Minimal root-cause fix sketch**

- For direct Gemini bridges, either rebind/rotate the provider session on `updateMemory`/`updateDevConfig`/tone/gender changes (as `geminiLiveTranslateBridge` already does for `partnerProfile`), or implement provider-supported instruction updates.
- Include `speakerMemory`, `sessionGlossary`, and `scenePreset` in `buildGeminiLiveTranslateInstruction` (and pass them on every rebind).
- Have the client force a controlled reconnect/rebuild when `pendingRestartKeys` is non-empty, rather than only surfacing the keys in diagnostics.

---

### F3-05 — Soniox STT has no proactive fresh-stream rotation and `memory_refresh` resumes the old stream context

**Evidence**

`backend/server/sonioxSttSession.ts:1066-1080`
```ts
  private async recycleSocket(
    reason: 'asr_stall' | 'memory_refresh',
    recycleOptions?: {
      allowBusyAudio?: boolean;
      requestedAt?: number;
      freshStream?: boolean;
    }
  ): Promise<void> {
    if (this.closed || this.isAborted() || this.recycleInFlight) return;
    this.recycleInFlight = true;
    if (recycleOptions?.freshStream) {
      // Never let an abandoned stream's resume metadata leak into a later recycle.
      this.reconnectToken = undefined;
      this.lastRequest = undefined;
    }
```

`backend/server/sonioxSttSession.ts:1111-1122`
```ts
      const reuseStreamContext = !recycleOptions?.freshStream;
      const nextConn = await openSonioxSttWithFallback({
        apiKey: this.apiKey,
        startConfig: {
          ...this.buildStartConfig(),
          ...(reuseStreamContext && this.reconnectToken
            ? { reconnect_token: this.reconnectToken }
            : {}),
          ...(reuseStreamContext && this.lastRequest !== undefined
            ? { last_request: this.lastRequest }
            : {}),
        },
```

`backend/server/sonioxSttSession.ts:1193-1196`
```ts
      // The cached resume metadata was consumed while opening this replacement;
      // the new socket will supply fresh metadata if Soniox sends it.
      this.reconnectToken = undefined;
      this.lastRequest = undefined;
```

`backend/server/unifiedLiveBridge.ts:2057-2089`
```ts
    updateMemory: (update: SanitizedMemoryUpdate) => {
      if (closed) return;
      let needsSttRefresh = false;
      let needsTranslatorUpdate = false;
      if (update.speakerMemory) {
        currentSpeakerMemory = update.speakerMemory;
        needsSttRefresh = true;
        needsTranslatorUpdate = true;
      }
      if (
        update.sessionGlossary !== undefined &&
        update.sessionGlossary !== currentSessionGlossary
      ) {
        currentSessionGlossary = update.sessionGlossary;
        needsSttRefresh = true;
        needsTranslatorUpdate = true;
      }
      if (update.scenePreset && update.scenePreset !== currentScenePreset) {
        currentScenePreset = update.scenePreset;
        needsSttRefresh = true;
        needsTranslatorUpdate = true;
      }
      if (update.pausePacing && update.pausePacing !== currentPausePacing) {
        currentPausePacing = update.pausePacing;
        laneRouter.setPausePacing(currentPausePacing);
        needsSttRefresh = true;
      }
      if (needsTranslatorUpdate) {
        translator.onMemoryUpdate?.(update);
      }
      if (needsSttRefresh) {
        sttSession.scheduleMemoryRefresh();
      }
    },
```

`backend/src/utils/sonioxLiveLogic.ts:507-510`
```ts
    enable_agent_text_input: params.enableAgentTextInput !== false,
    enable_reconnect: params.enableReconnect !== false,
    idle_timeout_ms: idleTimeoutMs,
    context,
```

`backend/server/unifiedLiveBridge.ts:1159-1161` hardcodes `enableAgentTextInput: true`, `enableReconnect: true`, `idleTimeoutMs: 15000`. `SonioxSttSession` has no max-session-age rotation timer in its fields (`sonioxSttSession.ts:519-536`): only keepalive, stale-silence, ASR-stall/lag, and memory-refresh paths exist. `liveBridge.ts:74-77` enforces only a 90-minute Auto Live / 30-minute manual WebSocket age cap, which tears down the entire session rather than rotating the STT stream.

**Mechanism**

1. The Soniox `stt-rt-v6` WebSocket is opened once at session start (`SonioxSttSession.connect`, `587-606`) and streams for the full WebSocket session. There is no periodic `session_rotation` path: `recycleSocket` accepts only `'asr_stall' | 'memory_refresh'` (`1066-1067`), and `runKeepaliveTick` only recycles on 12s deaf-ASR stall, sustained processing lag, or 40s stale liveness (`983-1064`).
2. When memory/glossary/scene/pacing changes arrive, `unifiedLiveBridge.updateMemory` sets `needsSttRefresh = true` and calls `sttSession.scheduleMemoryRefresh()` (`2057-2089`). The client's `memoryUpdate` always includes `speakerMemory` (`ConversationViewModel.swift:335-347`), so even unrelated memory updates trigger a recycle. `recycleSocket('memory_refresh')` is called without `freshStream` (`scheduleMemoryRefresh`, `849-856`), so `reuseStreamContext = true` and the replacement socket is opened with the old `reconnect_token` and `last_request` (`1111-1122`) — a continuation of the previous provider stream rather than a new ASR context. Only `asr_stall` uses `freshStream: true` (`1018`, `1039`), which clears resume metadata (`1076-1080`).
3. The new start config contains updated vocabulary/glossary terms, but the resumed provider stream retains decoder/LID/endpointing state from the old stream. Over a long session the provider-side state persists across memory refreshes; repeated memory edits cause socket swaps/latency while not resetting the ASR context. The `reconnect_token`/`last_request` are only consumed once (`1193-1196`), and no fresh replacement is forced afterward.
4. A manual OFF/ON closes the bridge/STT WebSocket and opens a fresh Soniox stream with no resume metadata, resetting provider decoder/context state; after an `asr_stall` a fresh stream also clears it. Long sessions without those events keep stale provider context.

**Why it worsens over minutes, not immediately**

The Soniox stream works normally on initial turns. Provider-side decoder/LID/endpointing context (and any misrecognition bias) persists and grows with the duration of the stream; memoryRefresh intentionally preserves it, so updates cannot clear it. The only periodic reset is an unrelated ASR stall or a full manual session restart, so the longer a continuous session runs, the more stale provider context accumulates and the more socket churn memory edits add without re-seeding the stream.

**Minimal root-cause fix sketch**

- Add a periodic fresh-stream rotation for `SonioxSttSession` (for example every 8–10 minutes or before provider duration/context limits) that recycles without `reconnect_token`/`last_request` and flushes/assembles pending turns first, like the `asr_stall` path.
- For glossary/memory updates, use a fresh stream (do not reuse resume metadata) or an explicit Soniox context update API if available; only require the idle/silence gate for turn safety, not context reuse.
- Avoid triggering `scheduleMemoryRefresh` when the received `speakerMemory`/glossary/scene/pacing is unchanged.

---

### F3-06 — User corrections and typed turns do not replace stale server rolling context; `contextSeed` is permanently refused after the first live turn

**Evidence**

`Khuu/Features/Session/ConversationViewModel.swift:1433-1441`
```swift
            guard let updatedIdx = turns.firstIndex(where: { $0.id == turnId }) else { return false }
            turns[updatedIdx].originalText = clean
            turns[updatedIdx].translatedText = res.translation
            turns[updatedIdx].phonetic = res.phonetic
            turns[updatedIdx].alternatives = res.alternatives
            turns[updatedIdx].uncertainSpans = nil
            persistence.saveTurns(turns)

            recordLearnedCorrection(heard: oldTurn.originalText, meant: clean, lang: oldTurn.sourceLang)
            return true
```

`Khuu/Features/Session/ConversationViewModel.swift:335-347`
```swift
    public func persistSpeakerMemory() {
        persistence.saveSpeakerMemory(speakerMemory)
        if isAutoLiveActive {
            ws.updateOptions(buildSessionStartOptions(direction: .auto, turnMode: "auto"))
            ws.send(
                .memoryUpdate(
                    speakerMemory: speakerMemory,
                    sessionGlossary: settings.sessionGlossary,
                    scenePreset: settings.scenePreset,
                    pausePacing: settings.pausePacing
                )
            )
        }
    }
```

`Khuu/Features/Session/ConversationViewModel.swift:1354-1355`
```swift
            if isAutoLiveActive {
                ws.send(.contextSeed(recentContextMessages(limit: 6)))
            }
```

`backend/server/unifiedLiveBridge.ts:1982-1987`
```ts
    onContextSeed: (turns: ContextMessage[]) => {
      if (closed) return;
      const hadContext = contextTracker.getRecent(1).length > 0;
      const seeded = contextTracker.seed(turns);
      translator.onContextSeed?.(turns, hadContext, seeded);
    },
```

`backend/src/utils/sonioxLiveLogic.ts:3436-3437`
```ts
  seed(turns: ContextMessage[]): boolean {
    if (this.hasLiveTurns || !Array.isArray(turns)) return false;
```

`backend/src/utils/sonioxLiveLogic.ts:3455-3470`
```ts
  push(turn: ContextMessage, speakerLabel?: string): boolean {
    if (!isUsableContextMessage(turn)) return false;
    this.hasLiveTurns = true;
    const resolvedSpeakerLabel = sanitizeSpeakerLabelForPrompt(
      speakerLabel ?? turn.speakerLabel
    );
    this.entries.push({
      speaker: turn.speaker,
      originalText: turn.originalText.trim().slice(0, 200),
      translatedText: turn.translatedText.trim().slice(0, 200),
      ...(resolvedSpeakerLabel ? { speakerLabel: resolvedSpeakerLabel } : {}),
    });
    while (this.entries.length > this.maxTurns) {
      this.entries.shift();
    }
    return true;
  }
```

**Mechanism**

1. On the first translated live turn, the server's shared `SonioxSessionContextTracker` receives `push()` from the active translator (`llmTurnTranslator.ts:855-863`, `geminiLiveSlotTranslator.ts:1235-1239/1279-1283/1568-1572`, `sonioxDirectTurnTranslator.ts:734-738/900-904/1196-1200`). `push()` sets `hasLiveTurns = true` (`3457`).
2. When the user corrects a committed turn, `ConversationViewModel.correctTurn` updates `turns` locally and calls `recordLearnedCorrection` (`1433-1441`), which persists memory and sends only `.memoryUpdate(...)` (`335-347`, `2491-2501`). It never sends a replacement `.contextSeed` for the corrected turn.
3. Even when a text turn does send `.contextSeed(recentContextMessages(limit: 6))` (`sendTextTurn`, `1354-1355`), `unifiedLiveBridge.onContextSeed` calls `contextTracker.seed(turns)` (`1982-1986`). `seed()` immediately returns `false` whenever `hasLiveTurns` is true (`3436-3437`), so all later context seeds are discarded.
4. The tracker is append-only until its `maxTurns = 8` ring evicts old entries (`385-388`, `3455-3470`). The uncorrected misheard original/translation therefore remains in the server rolling context passed to subsequent LLM/polish prompts (`llmTurnTranslator.ts:235-266`, `sonioxDirectTurnTranslator.ts:823-829`) and output gates (`liveOutputGate.ts:104-118`) until eight newer live turns displace it. Multiple corrections during a long session leave a stale, wrong-context window in active prompts; the server never learns the corrected context (only the small learned-correction memory block). A manual OFF/ON creates a new bridge and seeds `SonioxSessionContextTracker` from current corrected `turns` via `sessionInit`, which fixes the context.

**Why it worsens over minutes, not immediately**

The first turn works because context is empty/current and seeding succeeds. As the session accumulates live turns, `hasLiveTurns` latches true and no later correction can refresh the rolling context; corrections made over time remain stale in the active 8-entry window, so later translations continue to resolve pronouns/terms using known-wrong prior turns. The longer the conversation, the more stale uncorrected turns can occupy the rolling window; only a fresh session re-seeds from corrected local history.

**Minimal root-cause fix sketch**

- Allow a bounded context replacement/re-seed after corrections (e.g., a `contextCorrect`/`contextSeed` mode that replaces matching recent entries or replaces the tracker window once at a turn boundary), and send it from `correctTurn`/`persistSpeakerMemory`.
- Or update matching `ContextMessage` entries in the tracker on correction (key by turn id/sequence) rather than using an append-only ring.
- Keep the existing `maxTurns` and per-side character caps.

---

## Provider / Model Matrix

Sources: iOS enums/defaults `Packages/KhuuCore/Sources/KhuuCore/Core/KhuuModels.swift:129-257,898-925`; server model specs `backend/src/utils/liveModels.ts:71-350`; bridge implementations listed below.

| Live model / engine | STT provider / model | Translator / LLM provider / model | TTS provider / model | Session transport | Session-init fields (query + `sessionInit` frame) | Context sent per session / turn | Duration / rotation policy |
|---|---|---|---|---|---|---|---|
| `soniox_sts_v6` / `soniox-direct` (`soniox-direct` pipeline) | Soniox `stt-rt-v6` with built-in one-way/two-way translation (`sonioxFastLiveLogic.ts:84-115`; `sonioxLiveLogic.ts:335-511`) | Built-in Soniox translation (`sonioxLiveLogic.ts:454-464`; `sonioxDirectTurnTranslator.ts:80-121`); no LLM by default | Selected `liveTts`: Soniox `tts-rt-v2` (`sonioxTtsClient.ts:116`; default `KhuuModels.swift:909`) or Gemini 3.8 TTS (`translationService.ts:1067`) | Server WS -> Soniox STT WS + TTS WS/HTTP (`liveSttSession.ts:66-85`; `sonioxDirectTurnTranslator.ts:120-121,745-750`) | URL query `direction/partnerLang/turnMode/tone/liveModel/enGender/thGender/inputSampleRate/scene/pausePacing/awaitInit`, optional `liveTts/liveStt/ambientNoisy/gathering/autoClone/textOnly` (`LiveWebSocketClient.swift:479-517`); `sessionInit` frame names/memory/context/glossary/scene/pacing/devConfig/partnerProfile (`578-588`; `LiveWireFrames.swift:400-411`) | Soniox `context`: scene/tone/register/glossary terms (48 terms max, 7800-char JSON cap; no verbatim prior utterances, `sonioxLiveLogic.ts:320-321,344-451`); `SonioxSessionContextTracker` max 8×200 chars (`3424-3477`, constructed `unifiedLiveBridge.ts:385-388`) used by fallback/polish/output gate | No STT max-age rotation; `enable_reconnect:true`, `idle_timeout_ms:15000` (`sonioxLiveLogic.ts:508-509`; `unifiedLiveBridge.ts:1160-1161`); no fresh rotation; memory refresh resumes old stream (`sonioxSttSession.ts:1066-1122`); server WS max 90 min auto / 30 min manual (`liveBridge.ts:74-77,1026-1044`) |
| `soniox_gemini_polish` (`soniox-gemini-polish`) | Soniox `stt-rt-v6` with built-in translation (`buildSonioxFastStartConfig`, `unifiedLiveBridge.ts:1171-1174`) | Soniox direct translation + optional Gemini register polish via `generateNativeTranslation` (`sonioxDirectTurnTranslator.ts:636-753`; `translationService.ts:146-360`, model default `gemini-3.5-flash-lite`) | Same as above (`KhuuModels.swift:920-925`; `sonioxDirectTurnTranslator.ts:745-750`) | Same Soniox STT WS + HTTP Gemini polish + TTS | Same as above (sessionInit glossary/scene/memory) | Soniox context as above; polish `verifiedContext` last 3 (`sonioxDirectTurnTranslator.ts:685`, `342`), server prompt `contextHistory` last 3 ×200 chars (`translationPrompts.ts:36-58,146-162`); `speakerMemory` not passed to polish (`sonioxDirectTurnTranslator.ts:677-687`) | Same Soniox STT rotation limitation; polish is per-turn HTTP; server WS caps as above |
| `gemini_live_translate` (`gemini-live-translate`) | Gemini Live Translate (`gemini-3.5-live-translate-preview`; opt-in `gemini-4-live-translate`) input audio transcription (`geminiLiveTranslateLogic.ts:3-6,70-103`) | Same Gemini Live Translate S2S model + deterministic output gate (`geminiLiveTranslateBridge.ts:194-200,201-264`; `liveOutputGate.ts:59-139`) | Gemini native speech output, voices `Kore`/`Puck` (`geminiLiveTranslateBridge.ts:736-752`) | Two direction-locked Gemini Live API sessions in Auto (one in manual) (`bridge:222-264,876-924`) | URL query + sessionInit; only `tone`/`partnerProfile` affect instruction (`bridge:736-746`); `speakerMemory`/`sessionGlossary` only used by output-gate `knownTerms` (`349-371`) | System instruction target/tone/register/particle/partner glossary (`geminiLiveTranslateLogic.ts:106-138`); `recentContext` only in output gate from initial `params.recentContext`; no rolling prompt context; `onContextSeed`/`updateMemory` no-op (`bridge:959,1026`) | Max session 50 min (`logic:13`; timer `bridge:828-834`), GoAway rebind (`533-536,704-834`), 115s idle teardown (`logic:12`, `bridge:650-662`); **no `contextWindowCompression`** (`logic:70-103`) |
| `gemini-live-1-full` (`gemini-live-native-full`) | Gemini Bidi Live `gemini-live-1`, `inputAudioTranscription.languageCodes` (`geminiLiveNativeLogic.ts:10-12,111-118`; `geminiLiveNativeBridge.ts:236-265`) | Same Gemini Bidi Live S2S model + output gate (`geminiLiveNativeBridge.ts:318-387,643-675`) | Gemini prebuilt voice `Puck` (`geminiLiveNativeLogic.ts:12`; `bridge:236-242`) | Gemini Bidi Live WS (`geminiLiveNativeBridge.ts:777-815`) | URL query + sessionInit; instruction built once at setup from direction/tone/names/scene/glossary/memory/partnerProfile (`225-235`; `geminiLiveNativeLogic.ts:30-109`) | System instruction includes memory vocab ≤64/corrections last 32/glossary ≤64/profile glossary ≤24; `recentContext` only output gate (`357-371`); snapshots only `contextWindowCompression` 2048→1024 (`251-257`; `liveProtocolLogic.ts:602-607`) | No max-age timer; GoAway closes bridge -> client WS reconnect (`709-730`); tone/gender/memory/profile updates only `pendingRestartKeys` (`851-923`), never applied live; contextSeed no-op (`879-881`) |
| `gemini-live-duplex-1` (`gemini-live-duplex`) | Gemini Live Duplex `gemini-live-duplex-1` via Interactions API (`geminiLiveDuplexLogic.ts:12,131-150`; `geminiLiveDuplexBridge.ts:98-116`) | Same Duplex model + output gate (`geminiLiveDuplexBridge.ts:313-325,386-418`) | Gemini Duplex built-in voice `Fola` (`geminiLiveDuplexLogic.ts:15,138-144`) | Gemini Interactions WS, continuous audio (`geminiLiveDuplexBridge.ts:111-115,1060-1095`) | URL query + sessionInit; instruction built once from direction/tone/names/scene/glossary/memory/partnerProfile (`169-179`; `geminiLiveDuplexLogic.ts:54-123`) | System instruction includes memory vocab ≤64/corrections 32/glossary ≤64/profile glossary 24; `recentContext` only output gate (`313-325`); no compression config (`geminiLiveDuplexLogic.ts:131-150`) | No rotation timer; 400ms silence keepalive (`bridge:1042-1055`); GoAway/error reconnect resumes same `interactionId` (`bridge:993-1013`); reconnect exhausted after 3 delays (`68`, `960-968`); contextSeed/memory no-op/pending only (`1132-1158`) |
| `gemini-live-1` (`gemini-live-native`) | Selected STT: Soniox `stt-rt-v6` (default) or Gemini Transcribe Live `gemini-transcribe-live-1` (`liveSttModels.ts:17-44`; `liveSttSession.ts:22-63`; `unifiedLiveBridge.ts:328-335`) | Gemini Live slot `gemini-live-1` (fallback `gemini-4-live`, `gemini-3.8-live`) per direction sector (`geminiLiveSlotTranslator.ts:59-61,310-370`) | Built-in Gemini Live voice (`openGeminiLiveTranslator`, `geminiLiveSlotTranslator.ts:74-112`); fallback Gemini TTS (`1458-1562`) | Soniox/Gemini STT WS + 1–2 Gemini Live Bidi sessions (`slotTranslator:364-370,724-814`) | URL query + sessionInit; slot instruction from memory/scene/glossary/partnerProfile (`80-94`); memory/glossary changes rotate slots (`1830-1832`) | System instruction memory vocab ≤20/corrections 8/scene/glossary; `recentContext` seeded only manual (`752-772`) and used in text-only/fallback (`1201-1227`), not in live slot prompt (`1206-1214`); compression 2048→1024 (`105-111`) | Slot rotation at 4 turns / 8 min / GoAway / tone / memory / profile changes (`68-69,473-485,668-689,724-737,1779-1832`); prewarm slots; Gemini Transcribe STT rotates max 10 min with 60s lead when router idle (`geminiTranscribeSttSession.ts:24,613-707`) |
| `gemini-4-helium`, `gemini-4-neon`, `claude-haiku-5-5`, `gpt-6-luna-fast` (`llm-tts`) | Selected STT: Soniox `stt-rt-v6` or Gemini Transcribe Live `gemini-transcribe-live-1` (gathering forces Soniox; `liveSttModels.ts:17-44`; `unifiedLiveBridge.ts:328-335`) | Streaming HTTP translation via Gemini `generateContentStream` / Anthropic / OpenRouter (`llmTurnTranslator.ts:95-125,556-580`; `translationService.ts:513-896`; `anthropicClient.ts`, `openrouterClient.ts`, `geminiClient.ts`) | `gemini-3.8-tts` via `streamNativeSpeech` or Soniox `tts-rt-v2` (`llmTurnTranslator.ts:381-498,895-920`; `translationService.ts:1067`) | HTTP streaming per turn + STT WS + TTS WS/HTTP (`unifiedLiveBridge.ts:1822-1830`, `llmTurnTranslator.ts`) | URL query + sessionInit; LLM system instruction per turn from memory/scene/glossary/profile (`liveTurnPrompts.ts:101-138`; `llmTurnTranslator.ts:241-266`) | `recentContext` from tracker max default 3 (dev override clamped 0–8), 160 chars/side in user prompt (`llmTurnTranslator.ts:50-51,235-266,556-580`; `sonioxLiveLogic.ts:3626-3643`); systemInstruction cache-stable without dynamic context (`liveTurnPrompts.ts:95-120`); REST `contextHistory` sanitized 6×400 and prompt 3 (`apiRoutes.ts:95-118`; `translationPrompts.ts:146-162`) | No long-lived LLM session (per-turn HTTP); RTF shedding window 8/queue cap 3 (`llmTurnTranslator.ts:52-54,129-143,500-522,1144-1166`); Soniox STT caveat F3-05; Gemini Transcribe STT rotation above |
| `apple_offline` (`apple-offline`) | Apple on-device `SpeechTranscriber` / `SFSpeechRecognizer` (`OfflineTranslationService.swift:150-194,526-783`) | Apple on-device `TranslationSession` (`OfflineTranslationService.swift:374-456`) | `AVSpeechSynthesizer` (`OfflineTranslationService.swift:874-902`) | No server WebSocket; local only (`unifiedLiveBridge.ts:323-327`; `ConversationViewModel.swift:662-672`) | Local `UserSettings` only; no URL/sessionInit | No server context; local turns persist up to 50 (`LocalPersistence.swift:93-120`) | No provider session; Auto Live rejects Apple Offline (`ConversationViewModel.swift:662-672`) |

**Session-init/update behavior summary**

- URL query is built only in `LiveWebSocketClient.buildWebSocketURL` (`479-517`); `sessionInit` is sent once per socket open (`578-588`). Server processes only the first `sessionInit` (`liveBridge.ts:1095-1119`).
- `LiveWebSocketClient.updateOptions` only mutates local `lastOptions` (`216-222`); it does not send a frame to the server. Mid-session changes must use explicit control frames (`toneUpdate`, `genderUpdate`, `voiceOutputUpdate`, `memoryUpdate`, `contextSeed`, `ambientUpdate`, `partnerProfile`, `devConfigUpdate`; `LiveWireFrames.swift:254-300`; dispatch `liveBridge.ts:1185-1300`).
- `memoryUpdate` is sanitized to ≤40 vocabulary terms and ≤12 corrections (`speakerMemoryLogic.ts:10-12,80-118`), ≤400-char glossary/32 terms (`liveProtocolLogic.ts:21-23,279-314`); `contextSeed` trims to last 4 usable turns ×200 chars (`liveProtocolLogic.ts:167-220`). The server tracker is shared across all unified-bridge translator pipelines and constructed with `maxTurns = 8` (`unifiedLiveBridge.ts:385-388`).

---

## Context-Growth Analysis

### 1) Payloads and exact caps

| Payload / state | What is included | Exact cap / truncation | Where |
|---|---|---|---|
| Local turns | Full `ConversationTurn` history (original/translated/phonetic/alternatives) | 50 turns (`appendTurn` trims; persistence also saves last 50) | `ConversationViewModel.swift:2469-2488`; `LocalPersistence.swift:93-120` |
| `sessionInit.recentContext` | Last turns converted to `ContextMessage(speaker: sourceLang, originalText, translatedText, speakerLabel)` | Client sends 8 (`buildSessionStartOptions`/`recentContextMessages`); server `sanitizeSessionInitFrame` accepts last 4 usable ×200 chars | `ConversationViewModel.swift:2503-2512,2621`; `liveProtocolLogic.ts:167-220,438`; `liveBridge.ts:1102-1104` |
| `SessionInit.speakerMemory` | Vocabulary + learned corrections | Client persisted vocab ≤200 (file) / corrections ≤60 (`recordLearnedCorrection`); server sanitizes ≤40 vocab ×48 chars, ≤12 corrections ×40 chars | `ConversationViewModel.swift:2491-2501`; `LocalPersistence.swift:249-254`; `speakerMemoryLogic.ts:10-12,80-118` |
| `sessionGlossary` | User glossary string | Client UI caps 400 chars; server sanitizes 400 chars, parse ≤32 terms ×48 chars | `LiveSettingsSheet.swift:394-399`; `liveProtocolLogic.ts:21-23,279-314` |
| Server rolling `contextTracker` | Last guardrail-validated turns | Constructor `maxTurns=8`; each side ≤200 chars; append-only ring | `unifiedLiveBridge.ts:385-388`; `sonioxLiveLogic.ts:3424-3477` |
| LLM live turn prompt | System instruction (memory/scene/glossary/profile) + `recentContext` | `maxContextTurns` default 3 (dev max 8), `maxContextCharsPerSide` 160; system instruction omits dynamic context for cache stability | `llmTurnTranslator.ts:50-51,235-266,556-580`; `liveTurnPrompts.ts:95-138`; `sonioxLiveLogic.ts:3626-3643` |
| `gemini-live-1` slot live prompt | System instruction (setup time) + current utterance; no live `recentContext` | Prompt builder receives no recent context at `1206-1214`; manual slot seed uses up to 2 context entries ×80 (`754-772`) | `geminiLiveSlotTranslator.ts:752-772,1201-1214` |
| Gemini Live Translate instruction | Target/tone/register/particle/partnerProfile glossary only | No `speakerMemory`/`sessionGlossary`; context only used in output gate `slotKnownTerms` | `geminiLiveTranslateBridge.ts:349-371,736-746`; `geminiLiveTranslateLogic.ts:106-138` |
| Gemini native-full / Duplex instruction | Names, tone, scene, glossary ≤64, memory vocab ≤64 ×64, corrections last 32 ×64, partner glossary ≤24 ×48 | Setup-only; no rolling `recentContext` in prompt | `geminiLiveNativeLogic.ts:30-109`; `geminiLiveDuplexLogic.ts:54-123` |
| Soniox STT start `context` | general (domain/tone/scene/register/particle), `terms`, `translation_terms` | `SONIOX_CONTEXT_MAX_TERMS=48`, `SONIOX_CONTEXT_MAX_CHARS=7800`; terms ≤48 chars; translation terms ≤24 ×80; no verbatim prior turns | `sonioxLiveLogic.ts:320-321,335-451` |
| REST `/api/translate` / `/api/voice-turn` | `contextHistory` + `speakerMemory` | Request `contextHistory` last 6 ×400 chars; prompt uses last 3 ×200 chars; memory prompt slices 12 vocab/6 corrections | `apiRoutes.ts:95-118,517-532,617-663`; `translationPrompts.ts:36-58,119-162`; `speakerMemoryLogic.ts:195-208` |
| Offline fallback | No cloud prompt/context; local turn persistence only | 50 turns persisted | `OfflineTranslationService.swift`; `LocalPersistence.swift:93-120` |

**Where context accumulates / mutates**

- `ConversationViewModel.turns` is append-only until 50-turn eviction; `recentContextMessages(limit:)` reads the suffix at `sessionInit`/REST call time. `correctTurn` mutates an existing turn in place (`1433-1439`) but server rolling context does not see it (F3-06).
- `sessionOptionsSnapshot` freezes a copy of `recentContext`, `speakerMemory`, `scenePreset`, etc. at the last `buildSessionStartOptions` call; only some paths refresh it (F3-01).
- Server `SonioxSessionContextTracker` is append-only per translated live turn, bounded to 8 entries; `seed` is one-shot before first live turn (`3436-3437`).
- Soniox `stt-rt-v6` `context` is built at connect and on recycles from current memory/glossary; no verbatim prior utterances are injected (`sonioxLiveLogic.ts:411-414`).
- Long-lived provider contexts: Duplex interaction unbounded (F3-02); Gemini Live Translate no compression/50-min rotation (F3-03); Gemini native/slot bounded by compression 2048/1024 and slot 4-turn/8-min rotation; Soniox STT stream no fresh rotation and resumes context on memory refresh (F3-05).

### 2) 10 / 30 / 60-minute growth math (from code-defined quantities)

- **Client/session text context is bounded by design:** at most 8 local turns sent (server keeps 4 ×200 chars) and 8 tracker entries ×200 chars per side; LLM prompt uses 3 turns ×160 chars/side. This does **not** grow linearly with minutes once saturated; the bounded text components are not the source of continuous degradation. The continuous growth comes from long-lived provider sessions (F3-02/F3-03/F3-05) and from stale snapshots/corrections (F3-01/F3-06).
- **Raw audio forwarded to long-lived Gemini sessions:** input PCM16 mono is 16,000 samples/s × 2 bytes = 32,000 bytes/s. For one continuous session:
  - 10 min = 19.2 MB PCM per slot; 30 min = 57.6 MB; 60 min = 115.2 MB.
  - Auto Live Gemini Live Translate runs **two** slots, so provider input audio volume is 2× (38.4 MB / 115.2 MB / 230.4 MB over 10/30/60 min before API tokenization) and neither slot has a context compression config or rotation before 50 min (F3-03).
  - Duplex sends the same microphone audio to one interaction continuously plus a 100 ms silent PCM frame every 400 ms while idle (F3-02); the interaction has no message/context cap, so provider context grows monotonically over the full 90-minute server WS limit.
  - Gemini native-full has `triggerTokens: 2048` / `targetTokens: 1024` (`liveProtocolLogic.ts:602-607`), so its provider context is bounded but periodically slides; slot mode rotates at 4 turns/8 min. They do not exhibit the same linear provider-context growth.
- **Soniox STT stream:** audio is continuous at 32 KB/s; `context` terms are bounded (48/7800 chars), but the provider stream itself has no max-age rotation (`sonioxSttSession.ts:519-536,1066-1122`). Memory refreshes at 10/30/60 min reuse `reconnect_token`/`last_request`, so provider stream state age tracks session duration (F3-05). Server cuts the whole WS at 90 min auto / 30 min manual (`liveBridge.ts:74-77,1026-1044`), so manual sessions cannot exceed 30 min and auto sessions are forced to reconnect only at 90 min.
- **Payload size impact:** because client/session text context is capped at 4–8 turns, prompt token bloat is not driven by transcript count; accuracy drift over minutes is dominated by provider context growth and stale context/memory propagation (F3-02/03/05/06) rather than JSON growth. The only unbounded text/state risks found are provider-side interactions/streams and cross-shard control-frame queues (see handoffs).

---

## Accuracy-Drift Mechanism Chains

| Area | Verified behavior / mechanism chain | Outcome |
|---|---|---|
| Interim / partial / hallucinated text | Server assemblers bound provisional text (`PROVISIONAL_MAX_TOKENS=15`, `PROVISIONAL_MAX_CHARS=120`, `sonioxLiveLogic.ts:995-996,1153-1163`); rolling context pushes only finalized translated outputs through translators (`llmTurnTranslator.ts:855-863`, `sonioxDirectTurnTranslator.ts:1195-1201`, `geminiLiveSlotTranslator.ts:1565-1573`); native/duplex output gates validate before transcript/audio flush (`geminiLiveNativeBridge.ts:357-371,643-675`, `geminiLiveDuplexBridge.ts:313-325`). However `completeTurnOrDrain` exact-turn path returns existing snapshot without combining `provisionalInput` (`LiveTurnBuffer.swift:366-372`), and force-flush/finalize paths can include provisional tokens (`sonioxLiveLogic.ts:1716-1718`; `sonioxLiveTurnAssembler` `forceFlushNow`). No proven over-minutes accumulation in context; see Leads for the per-turn provisional drop. | Mostly bounded; no primary finding beyond F3-06 stale context. |
| Language-pair hints | `LiveTurnLanguageResolver` normalizes hints and falls back to script detection (`LiveTurnLanguageResolver.swift:29-64`); server `resolveLaneAwareTurnLanguages` cross-checks script (`sonioxLiveLogic.ts:557-593`); lane router routes Thai/Latin tokens with script override (`sonioxDuplexLogic.ts:1571-1836`). No accumulating hint mutation found in normal directional/auto paths. One possible edge: `SonioxLanguageLaneRouter.activeSpeakerLane` is sticky per speaker until lane idle/`<end>` (`1588-1589,1804-1815`) and `resolveSonioxTurnLanguages` maps any `en`/`et` hint to `partnerLang` (`531-540`), which can mislabel a code-switch; not proven to worsen monotonically. | No confirmed finding; edge in Leads. |
| VAD / endpointing / diarization | Soniox endpointing is configured at start (auto only) with bounded `max_endpoint_delay_ms` 1.2/2.1s (`sonioxLiveLogic.ts:318-319,464-505`); Gemini manual mode disables automatic activity detection (`geminiLiveNativeBridge.ts:258-264`; `geminiTranscribeSttSession.ts:458-464`); Gemini Transcribe rotation waits for `isRouterIdle() && !manualActivityOpen` (`geminiTranscribeSttSession.ts:626-656`) and will poll forever if router never idle. Gathering speaker registry caps cloned voices (6) but has no max ordinary speaker count; `resolveEffectiveSpeakerId` falls back to last speaker within 6 s or `"1"` (`gatheringLogic.ts:47,790-810`), so diarization misses can misattribute turns temporarily. | Rotation-stall lead; gathering-profile growth edge. |
| Echo / noise adaptive state | `LiveAudioMeterState` prevents speech from raising noise floor (`LiveAudioMeter.swift:19-27`), speech gate pre-roll debt bounded (`LiveSpeechGate.swift:351-357,409-445`), echo shield resets on route/start/ownership handoff (`LiveAudioEngine.swift:682-684,1716-1718`). Two cross-shard issues exist: `audioMeter.noiseFloor` is not reset in `startCaptureOnQueue` (`LiveAudioEngine.swift:1727-1728`), and server `echoLeak` latches `runtimeEchoLeak=true` until restart/route change (`ConversationViewModel.swift:2146-2151,2711-2721,707`). | Cross-shard handoffs (see below). |
| Error / timeout / empty frames | Server non-fatal runtime errors send `.error` without closing (`liveBridge.ts:1566-1586`); fatal errors stop client session (`LiveWebSocketClient.swift:695-704`; `ConversationViewModel.swift:2172-2176`); translators do not push context on failed/rejected turns (`llmTurnTranslator.ts:718-727,775-797`; `sonioxDirectTurnTranslator.ts:945-954`); empty `turnComplete` cleans turn buffers/maps (`ConversationViewModel.swift:2035-2059`; `unifiedLiveBridge.ts:926-974`). No context contamination from failed turns found; however direct bridge `pendingRestartKeys` and context seed rejection cause stale state (F3-04/F3-06), and reconnect options snapshot is stale (F3-01). | Cross-cutting in F3-01/04/06. |
| Session init vs updateOptions/contextSeed/memoryUpdate | `sessionInit` is first-frame-only server-side (`liveBridge.ts:1095-1119`); `updateOptions` is local-only (`LiveWebSocketClient.swift:216-222`); `contextSeed` is rejected after first live turn (`sonioxLiveLogic.ts:3436-3437`); `memoryUpdate` updates translator/STT only for unified bridge, direct Gemini bridges no-op/pending only (F3-04); `memory_refresh` resumes Soniox stream (F3-05). | F3-01, F3-04, F3-05, F3-06. |

---

## Leads Not Meeting Evidence Bar

1. **`gemini-live-1` slot live prompts omit rolling `recentContext`.** `geminiLiveSlotTranslator.ts:1201-1214` computes `recentContextSnapshot` but calls `buildSonioxToGeminiLiveTurnPrompt` without `recentContext`/`maxContextTurns`; only text-only/fallback paths and output gates use the snapshot. This is an accuracy gap for pronoun/context resolution, but it is constant per turn rather than demonstrating progressive degradation over minutes. Missing proof: a provider/runtime measurement showing degraded quality specifically from omitted context over time.
2. **`LiveTurnBuffer.completeTurnOrDrain` loses `provisionalInput` on exact turn completion.** `LiveTurnBuffer.swift:366-372` returns the existing snapshot as-is instead of merging `provisionalInput` (the drain branch does merge at `394-405`). Needs a per-turn input loss proof; not an over-minutes accumulation mechanism.
3. **Gemini Live Translate two-slot auto turn ID/transcript split.** `geminiLiveTranslateBridge.ts:222-264` creates two slots sharing `nextTurnId`; only `primarySlot` emits `onInputTranscript` (`546-555`) while the second slot can own output/audio turn IDs. Needs runtime/provider emission proof to confirm orphan/mismatched client turns; not enough static proof of a minute-scale degradation chain.
4. **`GeminiTranscribeSttSession` rotation can wait indefinitely when router is never idle.** `geminiTranscribeSttSession.ts:626-656` polls 250ms until `isRouterIdle() && !manualActivityOpen`; continuous speech or a stuck hold prevents the 10-min rotation. Missing proof that the provider then hits a hard limit/hang rather than emitting GoAway/close, and whether router idle always occurs in practice.
5. **Gemini native-full has no proactive max-age rotation.** `geminiLiveNativeBridge.ts:251-257` bounds context with sliding-window compression `2048→1024`; GoAway closes and forces client reconnect (`709-730`), but there is no age rotation like slot translator. Missing proof of degradation before provider GoAway.
6. **`LiveTurnBuffer`/client pending frames control-frame backlog.** `LiveWebSocketClient.swift:383-405` evicts only audio frames when pending; control frames (`playbackProgress` every 250ms, `playbackState`, memory controls) are never bounded. This is a memory/queue issue, not context/prompt accuracy; handed to queues/network specialists.
7. **`LiveTurnLanguageResolver` / server `resolveSonioxTurnLanguages` `en`/`et` hint edge.** `sonioxLiveLogic.ts:531-540` maps any `en`/`et` hint to `params.partnerLang`; in Estonian partner sessions English third-language tokens get `sourceLang: et`. Could cause wrong-language prompts for code-switching/hallucinated English, but no proof of progressive worsening over minutes.
8. **Gathering speaker profile count is unbounded.** `GatheringSpeakerRegistry.getOrCreateInternal` has no max ordinary speaker count (`gatheringLogic.ts:531-580`), and `ConversationViewModel.gatheringSpeakers` appends new IDs without cap (`2165-2170`). If Soniox diarization emits churning IDs from noise over a long meeting, per-turn `knownTerms`/UI work grows; missing proof that diarization ID churn occurs in practice.

---

## Cross-Shard Handoffs

- **Echo-leak latch permanently disables full duplex for the session (audio/echo or lifecycle shard):** `ConversationViewModel.swift:2146-2151` sets `runtimeEchoLeak = true` and `diagnostics.isFullDuplex = false` on any `health(echoLeak)` frame; `syncAudioConfig` reads `runtimeEchoLeak` (`2711-2721`) and only `handleAudioRouteDidChange` (`489`), `handleMediaServicesReset` (`583`), `startAutoLive` (`707`), and client reconnect (`1754`) clear it. After one echo-oscillation event the rest of the session uses half-duplex post-playback gating, which makes subsequent turns slower; only route change/restart restores full duplex. Relevant lines: `ConversationViewModel.swift:2146-2151,2669-2721,489,583,707,1754`; `AdaptiveEchoShield.swift:98-109`.
- **`LiveAudioMeter.noiseFloor` is not reset across sessions (audio shard):** `LiveAudioEngine.startCaptureOnQueue` resets `speechGate`, `echoShield`, `ambientAnalyzer`, and meter windows but not `state.audioMeter.noiseFloor` (`LiveAudioEngine.swift:1716-1733`); `stopAllOnQueue` resets ambient only (`1831-1848`). Adaptive floor can persist after noisy environments and raise later gate thresholds; see `LiveAudioMeter.swift:12-32`.
- **Unbounded control-frame pending queue (queues/network shard):** `LiveWebSocketClient.appendPendingFrameLocked` evicts only `isAudio` frames (`LiveWebSocketClient.swift:383-405`); non-audio frames such as `playbackProgress`/`playbackState`/memory/control are appended without a cap while `handshakePending` or backpressured. During slow networks this can accumulate JSON/control work and memory; relevant `ConversationViewModel.swift:2272-2303` send cadence.
- **Provisional input dropped on exact turn completion (queues/UI or transcript-model shard):** `LiveTurnBuffer.swift:366-372` returns existing turn without merging `provisionalInput`; `ConversationViewModel.swift:2053-2093` commits `completed.input` from that snapshot. Also server `forceFlushNow` includes provisional tokens (`sonioxLiveLogic.ts:1716-1718`), which can feed partial text into final turns on finalize/timeouts.
- **`liveBridge` session age/idle caps are fatal and manual-only restart (network/lifecycle shard):** Auto Live 90-min max age / 15-min idle sends `fatal: true` and closes the WS (`liveBridge.ts:74-77,1006-1044`); client stops session on fatal (`ConversationViewModel.swift:2172-2176`), requiring user tap to restart. Relevant to S3 reconnect/cleanup.
- **Server `liveBridge` only accepts first `sessionInit`; later `sessionInit` frames are ignored (network/lifecycle shard):** `liveBridge.ts:1095-1119` `if (!sessionInitReceived)`; client never resends anyway. If future reconnect/update logic expects sessionInit updates without new socket, they are dropped.
- **Server Soniox STT `memory_refresh` reuses resume metadata (overlaps F3-05/queues):** `sonioxSttSession.ts:849-856,1066-1122,1153-1179`; refresh can abort/retry when speech starts during handshake and defer up to 15s, adding user-visible latency after memory/glossary edits.

---

*End of investigator #3 report. All source reads were static; no production or test files were modified.*
