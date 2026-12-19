# ThaiTalk / Khuu — Exhaustive Codebase Audit Report & Phase 2 Implementation Plan

> **HISTORICAL DOCUMENT (superseded):** This is a snapshot of an earlier PWA/Live Companion
> audit. Many referenced files (`server/routes/liveCompanion.ts`, `server/services/geminiControlPlane.ts`,
> `server/sonioxLiveBridge.ts`, etc.) have since been removed or replaced. For current
> architecture, findings, and remediation tracking see `.kilo2/plans/1797624126657-technical-surgery.md`.
>
> **Audit Status (historical):** Phase 0 Complete · Phase 1 Complete (139 / 139 files read in full) · Phase 2 Plan Ready — **Paused at Review Gate awaiting user approval before editing code**
> **Constraints Confirmed by User:**
> - **Review gate:** Pause after Phase 2 for approval before editing code
> - **Git workflow:** Do not create git commits; leave all changes unstaged for review
> - **Off-limits / preserved contracts:** None — fix everything while preserving intended user-facing behavior

---

## Executive Summary

- **Coverage:** **139 / 139** in-scope text/source/config/test/doc files read **100% from line 1 to EOF** (0 sampled, 0 skipped), plus 4 binary PNG PWA icons verified via `file` (exact manifest dimensions) and 1 lockfile (`bun.lock`) / build output directories (`dist/`, `dev-dist/`) accounted for.
- **Deduplicated Findings Totals:**
  - **CRITICAL:** 6
  - **HIGH:** 43
  - **MEDIUM:** 58
  - **LOW:** 41
  - **Total verified findings:** **148** (every finding verified against exact file paths & line ranges; false positives eliminated during cross-module verification).
- **Live Runtime Verification (against `NODE_ENV=production node server.ts` on port 3199):**
  - Confirmed `GET /api/health` exposes `X-Powered-By: Express` and omits `X-Content-Type-Options` / security headers.
  - Confirmed `GET /api/does-not-exist` returns `200 text/html` (`index.html`) instead of `404 application/json`.
  - Confirmed `POST /api/translate` with `contextHistory: [null]` and `POST /api/live-companion/nuance` with `customQuestion: 123` pass route validation straight into prompt/Gemini execution.
  - Confirmed unauthenticated `POST /api/push/send` with `https://fcm.google\tapis.com/fcm/send/1234567890` bypasses `isAllowedPushEndpoint` (WHATWG `URL` strips `\t`), triggers `.vapid-keys.json` creation, and attempts outbound Web Push delivery (test-generated `.vapid-keys.json` was immediately cleaned up).
  - Confirmed `node server.ts` executes cleanly under Node v24.15.0 native type stripping (`NODE_24_DIRECT_IMPORT_OK`).
  - *Note on Browser Inspection:* `browser` subagent could not connect because Chrome remote debugging (`/home/stenml/.config/google-chrome/DevToolsActivePort`) is not enabled on this host. If enabled during Phase 3/4, full headless/live Chrome UI checks will be run after each UI batch.

---

## Phase 0: Baseline Verification Results

| Check | Command | Exit | Baseline Result |
| --- | --- | --- | --- |
| Typecheck (`lint`) | `npm run lint` (`tsc --noEmit`) | `0` | 0 errors (TS `7.0.2`; `strict` is NOT enabled in `tsconfig.json`) |
| Strict probe | `npx tsc -p tsconfig.json --noEmit --strict --noUnusedLocals --noUnusedParameters` | `0` | 0 errors |
| `noImplicitReturns` probe | `npx tsc -p tsconfig.json --noEmit --strict --noImplicitReturns` | `0` (TS7 emitted 2 diagnostics) | 2 diagnostics: `PartnerBottomDock.tsx:81`, `useAutoCalibration.ts:163` |
| `noUncheckedIndexedAccess` probe | `npx tsc -p tsconfig.json --noEmit --strict --noUncheckedIndexedAccess` | — | 284 diagnostics |
| Unit Tests | `npm test` | `0` | **245 / 245 passed** (`886ms`); 0 tests for hooks, UI, REST routes, `api.ts`, `storage.ts`, `pushNotifications.ts` |
| Production Build | `npm run build` | `0` | Built cleanly (`987ms` app + `72ms` SW); **warning:** main chunk `dist/assets/index-v0Ikxou8.js` is **1,155.59 kB** (`340 kB` gzip); Vite 8 `inlineDynamicImports` deprecation warning from `vite-plugin-pwa` |
| ESLint | `npx eslint .` | `1` | **FAILS: 20 errors, 8 warnings** in git-tracked `dev-dist/workbox-*.js`; ESLint only loads `@firebase/eslint-plugin-security-rules` (0 errors on `firestore.rules`) |
| Unused Dependencies | `grep` scan across `src/`, `server/`, root | — | `autoprefixer` (0 refs), `esbuild` (0 refs) |
| `npm audit` | `npm audit` | — | Blocked by missing `package-lock.json` (`bun.lock` used; `bun` CLI not installed) |

---

## Phase 1: Complete 139 / 139 File-by-File Audit Checklist

### Group A: Root Config, Firebase, PWA & Public (15 / 15)
- [x] `.env.example` (21 lines) — Audited (`AUD-112`)
- [x] `.gitignore` (10 lines) — Audited (`AUD-051`)
- [x] `eslint.config.js` (8 lines) — Audited (`AUD-051`)
- [x] `firebase-applet-config.json` (12 lines) — Verified clean (standard public Firebase web identifiers)
- [x] `firebase-blueprint.json` (331 lines) — Audited (`AUD-070`, `AUD-112`)
- [x] `firestore.rules` (498 lines) — Audited (`AUD-035`, `AUD-052`)
- [x] `index.html` (80 lines) — Audited (`AUD-112`)
- [x] `metadata.json` (6 lines) — Audited (`AUD-112`)
- [x] `package.json` (53 lines) — Audited (`AUD-051`, `AUD-113`)
- [x] `public/icon.svg` (28 lines) — Verified clean
- [x] `public/manifest.json` (32 lines) — Verified clean
- [x] `public/push-sw.js` (110 lines) — Audited (`AUD-007`, `AUD-068`, `AUD-116`)
- [x] `security_spec.md` (22 lines) — Verified clean (aligned with `firestore.rules`)
- [x] `tsconfig.json` (28 lines) — Audited (`AUD-051`)
- [x] `vite.config.ts` (108 lines) — Audited (`AUD-008`, `AUD-114`)

### Group B: Server Core, API Routes, Services & Live Bridges (11 / 11)
- [x] `server.ts` (95 lines) — Audited (`AUD-011`, `AUD-053`)
- [x] `server/apiRoutes.ts` (477 lines) — Audited (`AUD-010`, `AUD-011`)
- [x] `server/devViteShim.ts` (130 lines) — Audited (`AUD-011`, `AUD-053`)
- [x] `server/geminiClient.ts` (133 lines) — Audited (`AUD-011`, `AUD-054`)
- [x] `server/liveBridge.ts` (1,578 lines) — Audited (`AUD-020`, `AUD-055`, `AUD-115`)
- [x] `server/liveBridge.test.ts` (183 lines) — Audited (`AUD-147`)
- [x] `server/pushService.ts` (219 lines) — Audited (`AUD-010`, `AUD-056`)
- [x] `server/routes/liveCompanion.ts` (415 lines) — Audited (`AUD-009`, `AUD-011`, `AUD-090`)
- [x] `server/services/geminiControlPlane.ts` (869 lines) — Audited (`AUD-021`, `AUD-039`, `AUD-040`, `AUD-056`, `AUD-090`)
- [x] `server/sonioxLiveBridge.ts` (2,259 lines) — Audited (`AUD-019`, `AUD-057`)
- [x] `server/translationService.ts` (749 lines) — Audited (`AUD-022`, `AUD-058`)

### Group C: Frontend Entry, Types, Firebase, SW, CSS & Core UI Components (18 / 18)
- [x] `src/App.tsx` (252 lines) — Audited (`AUD-065`, `AUD-066`, `AUD-067`, `AUD-117`)
- [x] `src/firebase.ts` (148 lines) — Audited (`AUD-012`, `AUD-013`, `AUD-069`)
- [x] `src/index.css` (251 lines) — Audited (`AUD-014`, `AUD-118`)
- [x] `src/main.tsx` (13 lines) — Audited (`AUD-119`)
- [x] `src/sw.ts` (178 lines) — Audited (`AUD-007`, `AUD-008`, `AUD-068`, `AUD-116`)
- [x] `src/types/translator.ts` (82 lines) — Audited (`AUD-120`)
- [x] `src/types/walkie.ts` (71 lines) — Audited (`AUD-070`)
- [x] `src/vite-env.d.ts` (6 lines) — Audited (`AUD-121`)
- [x] `src/components/ErrorBoundary.tsx` (128 lines) — Audited (`AUD-071`, `AUD-122`)
- [x] `src/components/GlobalOverlays.tsx` (90 lines) — Audited (`AUD-073`)
- [x] `src/components/OfflineIndicator.tsx` (27 lines) — Verified clean
- [x] `src/components/UpdatePromptBanner.tsx` (115 lines) — Audited (`AUD-072`, `AUD-123`)
- [x] `src/components/ui/AlertBanner.tsx` (105 lines) — Audited (`AUD-074`, `AUD-124`)
- [x] `src/components/ui/ModalOverlay.tsx` (87 lines) — Audited (`AUD-075`, `AUD-076`)
- [x] `src/components/ui/ScreenHeader.tsx` (68 lines) — Audited (`AUD-077`, `AUD-125`)
- [x] `src/components/ui/SegmentedControl.tsx` (114 lines) — Audited (`AUD-078`, `AUD-126`)
- [x] `src/components/ui/ToastProvider.tsx` (231 lines) — Audited (`AUD-072`, `AUD-079`, `AUD-127`)
- [x] `src/components/ui/index.ts` (17 lines) — Verified clean (note unused re-exports in `AUD-127`)

### Group D: Face-to-Face & Walkie UI Components (14 / 14)
- [x] `src/components/FaceToFaceView.tsx` (362 lines) — Audited (`AUD-044`, `AUD-128`)
- [x] `src/components/faceToFace/AudioBars.tsx` (41 lines) — Verified clean
- [x] `src/components/faceToFace/CenterControlSpine.tsx` (384 lines) — Audited (`AUD-045`, `AUD-080`, `AUD-129`)
- [x] `src/components/faceToFace/PartnerBottomDock.tsx` (434 lines) — Audited (`AUD-046`, `AUD-047`, `AUD-081`)
- [x] `src/components/faceToFace/PartnerPane.tsx` (593 lines) — Audited (`AUD-048`, `AUD-082`, `AUD-083`, `AUD-084`, `AUD-085`, `AUD-130`)
- [x] `src/components/faceToFace/PartnerProfileCard.tsx` (502 lines) — Audited (`AUD-086`, `AUD-131`)
- [x] `src/components/faceToFace/PartnerStatusActions.tsx` (259 lines) — Audited (`AUD-087`)
- [x] `src/components/faceToFace/PartnerTurnStage.tsx` (296 lines) — Audited (`AUD-088`, `AUD-132`)
- [x] `src/components/faceToFace/paneCopy.ts` (298 lines) — Audited (`AUD-133`)
- [x] `src/components/walkie/WalkieComposerDock.tsx` (250 lines) — Audited (`AUD-049`, `AUD-089`, `AUD-090b`)
- [x] `src/components/walkie/WalkieMessageFeed.tsx` (254 lines) — Audited (`AUD-050`, `AUD-134`)
- [x] `src/components/walkie/WalkiePairingScreen.tsx` (381 lines) — Audited (`AUD-050b`, `AUD-091`, `AUD-135`)
- [x] `src/components/walkie/WalkieRoomScreen.tsx` (377 lines) — Audited (`AUD-050b`, `AUD-050c`, `AUD-050d`, `AUD-136`)
- [x] `src/components/walkie/WalkieShareModal.tsx` (520 lines) — Audited (`AUD-030`, `AUD-092`, `AUD-093`, `AUD-094`)

### Group E: Live Companion Feature Module (19 / 19)
- [x] `src/features/live-companion/LiveCompanionRoot.tsx` (324 lines) — Audited (`AUD-038`, `AUD-039`, `AUD-040`, `AUD-099`)
- [x] `src/features/live-companion/types.ts` (167 lines) — Audited (`AUD-104`, `AUD-137`)
- [x] `src/features/live-companion/audio/pcmWorklet.ts` (134 lines) — Audited (`AUD-003`, `AUD-043`, `AUD-137`)
- [x] `src/features/live-companion/audio/useAudioPipeline.ts` (611 lines) — Audited (`AUD-038`, `AUD-095`, `AUD-099`, `AUD-137`)
- [x] `src/features/live-companion/engines/geminiLiveClient.ts` (477 lines) — Audited (`AUD-006`, `AUD-036`, `AUD-041b`, `AUD-098`, `AUD-102`)
- [x] `src/features/live-companion/engines/hybridAsrAdapter.ts` (559 lines) — Audited (`AUD-036b`, `AUD-036c`, `AUD-096b`, `AUD-137`)
- [x] `src/features/live-companion/logic/calibrationLogic.ts` (285 lines) — Audited (`AUD-105`)
- [x] `src/features/live-companion/logic/calibrationLogic.test.ts` (201 lines) — Audited (`AUD-148`)
- [x] `src/features/live-companion/logic/companionLogic.ts` (693 lines) — Audited (`AUD-004`, `AUD-005`, `AUD-036`, `AUD-101`, `AUD-137`)
- [x] `src/features/live-companion/logic/companionLogic.test.ts` (331 lines) — Audited (`AUD-148`)
- [x] `src/features/live-companion/state/useAutoCalibration.ts` (338 lines) — Audited (`AUD-041`, `AUD-097`, `AUD-098`, `AUD-137`)
- [x] `src/features/live-companion/state/useLiveCompanionSession.ts` (614 lines) — Audited (`AUD-002`, `AUD-037`, `AUD-041b`, `AUD-042`, `AUD-042b`, `AUD-096`, `AUD-099`, `AUD-103`)
- [x] `src/features/live-companion/state/useRollingGist.ts` (415 lines) — Audited (`AUD-005`, `AUD-039`, `AUD-040`, `AUD-041c`, `AUD-096`, `AUD-096b`, `AUD-098`)
- [x] `src/features/live-companion/ui/CalibrationStatusPopover.tsx` (284 lines) — Audited (`AUD-097`, `AUD-138`)
- [x] `src/features/live-companion/ui/ContextDrawer.tsx` (357 lines) — Audited (`AUD-100b`)
- [x] `src/features/live-companion/ui/GlanceableGistCard.tsx` (286 lines) — Audited (`AUD-039`, `AUD-104`)
- [x] `src/features/live-companion/ui/PrivacyNoticeBanner.tsx` (114 lines) — Audited (`AUD-002`, `AUD-042`)
- [x] `src/features/live-companion/ui/QuickInterjectBar.tsx` (159 lines) — Audited (`AUD-002`, `AUD-139`)
- [x] `src/features/live-companion/ui/SplitTranscriptPane.tsx` (299 lines) — Audited (`AUD-099`, `AUD-100`)

### Group F: Hooks — Audio, App, Session & Walkie (16 / 16)
- [x] `src/hooks/audio/audioUtils.ts` (330 lines) — Audited (`AUD-106`)
- [x] `src/hooks/audio/micCaptureNode.ts` (166 lines) — Audited (`AUD-023`)
- [x] `src/hooks/audio/useAudioPlayback.ts` (315 lines) — Audited (`AUD-024`, `AUD-107`)
- [x] `src/hooks/audio/useLiveVoiceSession.ts` (3,722 lines) — Audited (`AUD-001`, `AUD-025`, `AUD-026`, `AUD-108`, `AUD-109`, `AUD-110`, `AUD-111`)
- [x] `src/hooks/audio/useTurnRecorder.ts` (286 lines) — Audited (`AUD-027`)
- [x] `src/hooks/useAppThemeAndViewport.ts` (66 lines) — Audited (`AUD-140`)
- [x] `src/hooks/useAppUpdater.ts` (338 lines) — Audited (`AUD-008`, `AUD-141`)
- [x] `src/hooks/useConversationSession.ts` (1,511 lines) — Audited (`AUD-028`, `AUD-029`, `AUD-111b`, `AUD-111c`)
- [x] `src/hooks/useOnlineStatus.ts` (22 lines) — Verified clean
- [x] `src/hooks/usePwaViewportHeight.ts` (95 lines) — Audited (`AUD-111d`)
- [x] `src/hooks/useVoiceRecorder.ts` (115 lines) — Audited (`AUD-067`, `AUD-027`)
- [x] `src/hooks/useWalkieRoom.ts` (1,596 lines) — Audited (`AUD-030`, `AUD-031`, `AUD-032`, `AUD-111e`, `AUD-111f`)
- [x] `src/hooks/walkie/useWalkiePush.ts` (282 lines) — Audited (`AUD-033`, `AUD-142`)
- [x] `src/hooks/walkie/useWalkieVoice.ts` (630 lines) — Audited (`AUD-030`, `AUD-034`, `AUD-143`)
- [x] `src/hooks/walkie/walkieFirestore.ts` (565 lines) — Audited (`AUD-034b`, `AUD-035`, `AUD-111g`)
- [x] `src/hooks/walkie/walkieStorage.ts` (132 lines) — Audited (`AUD-111h`, `AUD-147`)

### Group G: Utils — API, Storage, Audio, Playback, Echo, Filter, Prompts, Translation, Push, Walkie (25 / 25)
- [x] `src/utils/api.ts` (213 lines) — Audited (`AUD-015`, `AUD-144`, `AUD-147`)
- [x] `src/utils/appVersion.ts` (84 lines) — Audited (`AUD-008`, `AUD-145`)
- [x] `src/utils/appVersion.test.ts` (79 lines) — Audited (`AUD-147`)
- [x] `src/utils/audioCodec.ts` (592 lines) — Audited (`AUD-017`, `AUD-059`, `AUD-060`, `AUD-145`)
- [x] `src/utils/audioCodec.test.ts` (216 lines) — Audited (`AUD-147`)
- [x] `src/utils/audioFilterLogic.ts` (419 lines) — Audited (`AUD-018`, `AUD-061`, `AUD-145`)
- [x] `src/utils/audioFilterLogic.test.ts` (303 lines) — Audited (`AUD-147`)
- [x] `src/utils/audioPlaybackLogic.ts` (97 lines) — Audited (`AUD-017`)
- [x] `src/utils/audioPlaybackLogic.test.ts` (90 lines) — Audited (`AUD-147`)
- [x] `src/utils/echoShieldLogic.ts` (191 lines) — Audited (`AUD-145`)
- [x] `src/utils/echoShieldLogic.test.ts` (236 lines) — Audited (`AUD-147`)
- [x] `src/utils/faceToFaceLogic.ts` (732 lines) — Audited (`AUD-062`, `AUD-062b`, `AUD-062c`, `AUD-145`)
- [x] `src/utils/faceToFaceLogic.test.ts` (616 lines) — Audited (`AUD-147`)
- [x] `src/utils/pushNotifications.ts` (400 lines) — Audited (`AUD-033b`, `AUD-033c`, `AUD-063`, `AUD-063b`, `AUD-063c`, `AUD-147`)
- [x] `src/utils/storage.ts` (137 lines) — Audited (`AUD-016`, `AUD-147`)
- [x] `src/utils/toastLogic.ts` (61 lines) — Audited (`AUD-064`, `AUD-145`)
- [x] `src/utils/toastLogic.test.ts` (70 lines) — Audited (`AUD-147`)
- [x] `src/utils/translationLogic.ts` (32 lines) — Audited (`AUD-145`)
- [x] `src/utils/translationLogic.test.ts` (737 lines) — Audited (`AUD-147`)
- [x] `src/utils/translationPrompts.ts` (324 lines) — Audited (`AUD-011`, `AUD-145`)
- [x] `src/utils/viewportLayout.ts` (192 lines) — Audited (`AUD-064b`)
- [x] `src/utils/viewportLayout.test.ts` (190 lines) — Audited (`AUD-147`)
- [x] `src/utils/walkieLocalization.ts` (333 lines) — Audited (`AUD-145`)
- [x] `src/utils/walkieLogic.ts` (555 lines) — Audited (`AUD-010`, `AUD-035`, `AUD-064c`, `AUD-064d`, `AUD-064e`, `AUD-145`)
- [x] `src/utils/walkieLogic.test.ts` (375 lines) — Audited (`AUD-147`)

### Group H: Utils — Live, Soniox, Resilience, Speaker Memory (21 / 21)
- [x] `src/utils/liveHealthMonitor.ts` (317 lines) — Audited (`AUD-025`, `AUD-058b`)
- [x] `src/utils/liveHealthMonitor.test.ts` (333 lines) — Audited (`AUD-148`)
- [x] `src/utils/liveProtocolLogic.ts` (420 lines) — Audited (`AUD-058c`, `AUD-058d`, `AUD-146`)
- [x] `src/utils/liveProtocolLogic.test.ts` (366 lines) — Audited (`AUD-148`)
- [x] `src/utils/liveSpeechGate.ts` (217 lines) — Audited (`AUD-146`)
- [x] `src/utils/liveSpeechGate.test.ts` (266 lines) — Verified clean
- [x] `src/utils/liveTranscriptLogic.ts` (579 lines) — Audited (`AUD-058e`, `AUD-058f`, `AUD-148`)
- [x] `src/utils/liveTranslateRouter.ts` (393 lines) — Audited (`AUD-115`)
- [x] `src/utils/liveTranslateRouter.test.ts` (183 lines) — Audited (`AUD-148`)
- [x] `src/utils/liveTurnBuffer.ts` (359 lines) — Audited (`AUD-058g`, `AUD-146`)
- [x] `src/utils/liveTurnBuffer.test.ts` (153 lines) — Audited (`AUD-148`)
- [x] `src/utils/manualTurnResilience.ts` (306 lines) — Audited (`AUD-146`)
- [x] `src/utils/manualTurnResilience.test.ts` (346 lines) — Verified clean
- [x] `src/utils/requestResilience.ts` (504 lines) — Audited (`AUD-009`, `AUD-058h`, `AUD-058i`, `AUD-146`)
- [x] `src/utils/requestResilience.test.ts` (352 lines) — Audited (`AUD-148`)
- [x] `src/utils/sonioxDuplexLogic.ts` (1,530 lines) — Audited (`AUD-019c`, `AUD-058j`, `AUD-146`)
- [x] `src/utils/sonioxDuplexLogic.test.ts` (933 lines) — Audited (`AUD-148`)
- [x] `src/utils/sonioxLiveLogic.ts` (1,823 lines) — Audited (`AUD-019b`, `AUD-019c`, `AUD-058f`, `AUD-058k`, `AUD-146`)
- [x] `src/utils/sonioxLiveLogic.test.ts` (1,464 lines) — Audited (`AUD-148`)
- [x] `src/utils/speakerMemoryLogic.ts` (683 lines) — Audited (`AUD-146`)
- [x] `src/utils/speakerMemoryLogic.test.ts` (248 lines) — Verified clean

---

## Consolidated Findings Catalog (Deduplicated & Verified)

### CRITICAL Severity (6 Findings)

#### `AUD-001` [CRITICAL] — Duplicate `turnComplete` & Duplicate `/api/voice-turn` Rescue When Manual Finish Stall Timer Fires During Playback
- **Category:** Correctness & Logic Bugs (WebSocket Live Session State Machine)
- **Location:** `src/hooks/audio/useLiveVoiceSession.ts:779-810` (`armFinishStallTimer`), `src/hooks/audio/useLiveVoiceSession.ts:2848-2868` (`ws.onmessage` `'turnComplete'`)
- **Root Cause & Concrete Failure Scenario:** When `finishSafetyTimerRef` fires while Web Audio chunks are still playing (`activeLiveSourcesRef.current.size > 0`), it sets `finishTurnDoneRef.current = true` and emits `turnComplete: true` with `inputAudioBase64` **without** closing `wsRef.current` or clearing `manualInputPcmBufferRef`. When the server's real `turnComplete` arrives moments later, L2849 checks only `if (turnMode === 'manual' && !finishingTurnRef.current) return;` — omitting `|| finishTurnDoneRef.current`. It fires a *second* `turnComplete` after `liveTurnBufferRef` was already drained, triggering `useConversationSession`'s `rescueDroppedLiveTurn('', '', ..., inputAudioBase64)` which sends a duplicate `/api/voice-turn`, appends a duplicate turn card, and plays overlapping TTS.
- **Proposed Fix & Blast Radius:** Guard L2849 with `if (turnMode === 'manual' && (!finishingTurnRef.current || finishTurnDoneRef.current)) return;`, and detach/close `wsRef.current` + clear `manualInputPcmBufferRef` inside `armFinishStallTimer`'s `else` branch. Blast radius: `useLiveVoiceSession.ts` (Batch 1B).

#### `AUD-002` [CRITICAL] — Live Companion Microphone & AudioPipeline Stay Live Invisibly After Terminal WebSocket Failure
- **Category:** Async, Concurrency & Resource Safety / Security & Privacy
- **Location:** `src/features/live-companion/state/useLiveCompanionSession.ts:310-314, 332-336` (`startSession` `onStatusChange`), `ui/PrivacyNoticeBanner.tsx:24`, `ui/QuickInterjectBar.tsx:34-35`
- **Root Cause & Concrete Failure Scenario:** When `GeminiLiveClient` exhausts reconnects or `SonioxAdapter` closes permanently, `onStatusChange` transitions `status` to `'error'`, `'paused'`, or `'idle'`, but `useLiveCompanionSession` never calls `stopAudioCapture()`. `PrivacyNoticeBanner` hides the red "Live Listening" banner and `QuickInterjectBar` reverts to "Start", while the hardware microphone `MediaStreamTrack`, `AudioContext`, `AudioWorklet`, Wake Lock, and keepalive timer continue capturing room audio invisibly.
- **Proposed Fix & Blast Radius:** When `nextStatus` enters `'idle' | 'paused' | 'error'` from an active session, invoke `void stopAudioCapture()` and clear `liveClientRef`/`asrAdapterRef`. Blast radius: `useLiveCompanionSession.ts` (Batch 1B).

#### `AUD-003` [CRITICAL] — Live Companion AudioWorklet Custom Denoiser Adapts Noise Floor Onto Speech & Clamps Voice by -13 dB After ~1.1s
- **Category:** Correctness & Logic Bugs (Audio DSP)
- **Location:** `src/features/live-companion/audio/pcmWorklet.ts:46-60` (`LiveCompanionPcmProcessor.process`)
- **Root Cause & Concrete Failure Scenario:** At 48 kHz (375 render quanta/s), L54 updates `this.noiseFloor = this.noiseFloor * 0.998 + frameRms * 0.002` unconditionally during speech. For steady speech (`rms = 0.08`), `noiseFloor` crosses `0.0485` in 1.10s, engaging `gateAttenuation = 0.22` (-13 dB) mid-sentence; at 1.54s it enters the fast `0.96/0.04` branch, locking onto speech, collapsing output PCM by 78%, and falsely tripping VAD silence (`audioStreamEnd`). Also `frameRms` is measured *before* high-pass filtering, so HVAC rumble holds the gate open.
- **Proposed Fix & Blast Radius:** Apply high-pass *before* RMS/noise-floor calculation, freeze/cap upward noise-floor tracking during speech (`frameRms >= vadThreshold`) with a slow time constant, and smooth attenuation envelope instead of hard `0.22`/`1.0` steps. Blast radius: `pcmWorklet.ts` (Batch 1B).

#### `AUD-004` [CRITICAL] — `groupSonioxTokensBySpeaker` Emits Provisional Soniox Translation Tokens as `isFinal: true`, Duplicating Translations
- **Category:** Correctness & Logic Bugs
- **Location:** `src/features/live-companion/logic/companionLogic.ts:556-586` (`groupSonioxTokensBySpeaker`)
- **Root Cause & Concrete Failure Scenario:** L566 checks `if (tok.translation_status === 'translation')` without checking `tok.is_final` (unlike `src/utils/sonioxLiveLogic.ts:581-588`), permanently appending every provisional translation revision into `translatedText` (`"สวัส"` + `"สวัสดี"` + `"สวัสดีครับ"` → `"สวัสสวัสดีสวัสดีครับ"`). Also does not skip Soniox `<end>`/`<fin>` control tokens, which would render verbatim.
- **Proposed Fix & Blast Radius:** Filter `<end>`/`<fin>` tokens and check `tok.is_final` for translation tokens, routing non-final translations to a provisional buffer. Blast radius: `companionLogic.ts` + tests (Batch 1B).

#### `AUD-005` [CRITICAL] — Unthrottled `/api/live-companion/gate` + `/gist` Request Stampede & Out-of-Order Overwrite Once `pendingWords >= 40`
- **Category:** Async, Concurrency & Performance / Scalability
- **Location:** `src/features/live-companion/state/useRollingGist.ts:110-209, 235-241` + `logic/companionLogic.ts:63, 322-329, 348`
- **Root Cause & Concrete Failure Scenario:** `shouldTriggerGateCheck` fires unconditionally on every finalized chunk once `pendingWordCount >= 40`, whereas `evaluateGateThresholds` only forces refresh at `>= 45`, and neither `runAdaptiveGate` nor `refreshGistNow` has an in-flight guard (`pendingWordsRef` only resets after `/gist` finishes up to 20s later). Every incoming chunk fires parallel `/gate` → parallel `/gist` requests, exhausting API quota/rate limits, letting stale `/gist` responses overwrite newer state, and zeroing words spoken mid-request.
- **Proposed Fix & Blast Radius:** Add `gateInFlightRef`, `gistInFlightRef`, per-request sequence IDs, gate check cooldown/word delta tracking, align thresholds, and subtract only the snapshotted word count on completion. Blast radius: `useRollingGist.ts`, `companionLogic.ts` (Batch 1B).

#### `AUD-006` [CRITICAL] — `GeminiLiveClient.performRollover` Overwrites `this.ws` Early & Omits Active-Socket Guard, Leaking Zombie WebSockets
- **Category:** Async, Concurrency & Resource Safety
- **Location:** `src/features/live-companion/engines/geminiLiveClient.ts:202-304, 413-475` (`openSocket`, `performRollover`)
- **Root Cause & Concrete Failure Scenario:** `openSocket` assigns `this.ws = ws` immediately at L209 before `setupComplete`. If rollover `openSocket` fails, `prevWs` (only in a local var at L421) is never closed in `catch`, `close()` cannot reach it, and `ws.onmessage` has no `if (this.ws !== ws) return;` guard — so orphaned `prevWs` keeps delivering duplicate transcripts, 24kHz audio, and `goAway` events indefinitely. `ws.onerror` also rejects without closing `ws`, and `close()` leaves `setupTimeout` dangling for 9s.
- **Proposed Fix & Blast Radius:** Return the connected `WebSocket` from `openSocket`, assign `this.ws = nextWs` only on `setupComplete`, track `pendingWs`/`setupTimeout` for immediate abort on `close()`, guard `ws.onmessage` with `if (this.ws !== ws) return;`, and close `prevWs` cleanly on rollover failure/teardown. Blast radius: `geminiLiveClient.ts` (Batch 1B).

---

### HIGH Severity (43 Findings)

#### Security, Service Workers, Server & Boundary Contracts (`AUD-007` – `AUD-018`)
- **`AUD-007` [HIGH] Open Redirect via Protocol-Relative URL (`//evil.com`) & Uncaught Sync Push JSON Crash (`src/sw.ts:78-95,144-175`; `public/push-sw.js:10-28,77-109`):** `url.startsWith('/')` allows `//evil.com/phish` into `clients.openWindow()`; `event.data.json()` returning `null`/primitive throws synchronously outside `event.waitUntil()` (risking WebKit 3-strike push revocation). **Fix:** Same-origin URL resolver (`new URL(raw, self.location.origin)` checking `.origin === self.location.origin`), safe object parsing inside `waitUntil`. *(Batch 1A)*
- **`AUD-008` [HIGH] Unsolicited Mid-Conversation Hard Page Reloads & `'prod'` Build-ID Infinite Update Loop (`src/sw.ts:18-19`; `vite.config.ts:35`; `src/hooks/useAppUpdater.ts:70-84,191-294`; `src/utils/appVersion.ts:58-65`):** Top-level `self.skipWaiting(); clientsClaim()` + `registerType: 'autoUpdate'` + `controllerchange -> window.location.reload()` force-reloads users mid-call on every 5-min/focus poll, bypassing `UpdatePromptBanner`. Separately, `isUpdateAvailable` uses `curBuild !== remBuild` without rejecting `'prod'` fallback or checking monotonicity (`remBuild > curBuild`), causing infinite reload loops if `dist/version.json` is missing or during rolling deploys; dismissed banner also resets on every poll. **Fix:** Remove top-level `skipWaiting()`, switch `registerType: 'prompt'`, gate `controllerchange` reload on user-initiated update, track `dismissedBuildKey`, and require monotonic timestamp comparison rejecting `'dev'`/`'prod'` in `isUpdateAvailable`. *(Batch 1A)*
- **`AUD-009` [HIGH] IP Spoofing Rate-Limit Bypass on `/api/live-companion/*` (`server/routes/liveCompanion.ts:44-54`; `src/utils/requestResilience.ts:430-453,481-499`):** `getCompanionClientIp` blindly trusts client-forgeable `cf-connecting-ip`, `x-real-ip`, and left-most `x-forwarded-for`, allowing complete bypass of token/AI rate limiters. Combined with `SlidingWindowRateLimiter` not refreshing LRU order on blocked hits (`H-11`) and `resolveTrustedClientIp` trusting `x-forwarded-for` without `trustProxy` opt-in (`H-12`). **Fix:** Share `resolveTrustedClientIp` with explicit `trustProxy` across all server routes and fix LRU refresh + expired-entry pruning in `SlidingWindowRateLimiter`. *(Batch 1A)*
- **`AUD-010` [HIGH] Unauthenticated, Un-Rate-Limited Web Push Relay & SSRF Parser Differential (`server/apiRoutes.ts:120-167`; `server/pushService.ts:146-219`; `src/utils/walkieLogic.ts:10-23,315-349`):** `POST /api/push/send` has zero rate limiting and zero authentication; WHATWG `new URL()` strips embedded `\t\r\n` so `https://fcm.google\tapis.com/...` passes `isAllowedPushEndpoint` while `pushService.ts` forwards the raw un-normalized `input.endpoint` string (and permits Mozilla `stage`/`dev` hosts). **Fix:** Add strict per-IP + per-endpoint rate limiter (and optional/enforced Firebase Auth JWT verification — see Review Gate Decisions), reject control/whitespace chars & `..` labels & non-prod Mozilla hosts, and pass normalized `parsed.href`. *(Batch 1A)*
- **`AUD-011` [HIGH] Server Express Hardening, `/api/*` SPA Swallow, Unvalidated `contextHistory` / `previousState` / `audioBase64` / `customQuestion` (`server.ts:21-61`; `server/devViteShim.ts:126-129`; `server/apiRoutes.ts:170-476`; `server/geminiClient.ts:129-132`; `server/routes/liveCompanion.ts:188-415`; `src/utils/translationPrompts.ts:66-81,250-266`):**
  1. Missing `app.disable('x-powered-by')` and baseline security headers; error handler registered *before* `attachFrontendMiddleware`; raw 500 `err.message` leaked in `server.ts:48` and `geminiClient.ts:131`.
  2. Production `app.get('*')` swallows unknown `/api/*` returning `200 text/html`.
  3. Global `15mb` JSON limit applies to all routes instead of scoping large payload limit to `/api/voice-turn`; `/api/voice-turn` omits max `audioBase64` cap and `mimeType` allowlist.
  4. `contextHistory` passed raw into `translationPrompts.ts` crashes on `[null]` and allows prompt injection/megabyte prompts; `/api/live-companion/gist` & `/nuance` forward unbounded unvalidated `previousState`/`structuredState` into `JSON.stringify`; `customQuestion: 123` bypasses validation; `/api/live-companion/*` omits client abort propagation.
  **Fix:** Harden middleware order, security headers, `/api/*` 404 JSON fallback, scoped body limits, strict input sanitizers for `contextHistory`, `previousState`, `structuredState`, `mimeType`, `audioBase64`, `customQuestion`, safe 500 error mapping, and `createResponseAbortController` on Live Companion routes. *(Batch 1A)*
- **`AUD-012` [HIGH] Plaintext User PII Logged & Embedded in Thrown Errors (`src/firebase.ts:123-148`):** `handleFirestoreError` logs and throws JSON containing `email`, `uid`, `tenantId`, and `providerData[].email` on every routine Firestore error. **Fix:** Strip all PII from logged/thrown payloads (`operationType`, `path`, `code`, `message`, `authenticated`). *(Batch 1A)*
- **`AUD-013` [HIGH] Eager Top-Level `testConnection()` Permanently Denied Firestore RPC on Every App Load (`src/firebase.ts:79-95`):** Runs `getDocFromServer(doc(db, 'test', 'connection'))` on every page load for all users, always hitting `firestore.rules`'s global default-deny. **Fix:** Remove `testConnection()`. *(Batch 1A)*
- **`AUD-014` [HIGH] Tailwind v4 `@layer base` Overridden by `@layer utilities` Breaking `.thai-text` Line-Height & Landscape Safe-Area (`src/index.css:4-241`; `src/components/ui/ScreenHeader.tsx:34-36`; `src/components/faceToFace/PartnerPane.tsx:276-279`):** `.thai-text { line-height: 1.65 }` and `.lc-header-safe` / `.f2f-pane-*` compile in `@layer base` and are silently overridden by Tailwind utilities (`text-*`, `px-*`, `pt-*`), clipping Thai vowels/tone marks and landscape iPhone notch padding. **Fix:** Move `.thai-text` to `@utility` (setting `--tw-leading: 1.65; line-height: 1.65;`) and safe-area helpers to `@layer utilities` / direct `ScreenHeader` classes. *(Batch 1C)*
- **`AUD-015` [HIGH] `api.ts` Swallows Non-JSON 200 Responses as `{}` & Returns Unvalidated `TranslateResponse`/`VoiceTurnResponse` (`src/utils/api.ts:74-78,111,130,188-212`):** Captive portal/HTML 200 responses resolve as `{}` (`ok: true`) and JSON `null` crashes `data.error`; unvalidated `translation`/`transcript` fields crash callers. **Fix:** Validate non-null plain JSON object (rejecting non-JSON on `response.ok`) and validate required response fields before returning. *(Batch 1A)*
- **`AUD-016` [HIGH] `loadUserSettings` Unvalidated Spread Crashes Non-Exhaustive Switches (`src/utils/storage.ts:108-123`; `src/utils/faceToFaceLogic.ts:33-157`):** Corrupted `localStorage` values for `defaultTone`/`enSpeakerGender`/`thSpeakerGender` make switch helpers return `undefined` and crash React; unknown/prototype keys are re-persisted. **Fix:** Allowlist & validate every `UserSettings` field in `loadUserSettings` + add `default` branches in `faceToFaceLogic.ts`. *(Batch 1A)*
- **`AUD-017` [HIGH] Node `Buffer` Base64 Fast Paths Are Unreachable Dead Code on Server Hot Paths (`src/utils/audioCodec.ts:15-39,98-182,275-321`; `src/utils/audioPlaybackLogic.ts:15-38`):** Checking `typeof btoa/atob === 'function'` before `typeof Buffer !== 'undefined'` makes all `Buffer` branches dead on Node 24, running slow JS char-by-char string concat and unguarded `atob()` throws on every live PCM frame. **Fix:** Extract shared `Buffer`-first `encodeBytesToBase64` / `decodeBase64ToBytes` helpers with safe browser chunking & try/catch. *(Batch 3 / 1B)*
- **`AUD-018` [HIGH] Stationary Broadband Noise `>= 0.032` RMS Permanently Latches VAD `isSpeech = true` (`src/utils/audioFilterLogic.ts:282-288,304-340`):** `isSteadyBroadbandNoise` caps at `rms < 0.032` while `noiseFloor` reaches `0.04`; steady loud street/transit/AC noise skips floor adaptation forever and pins VAD open. **Fix:** Align stationary-noise ceiling with `noiseFloor` and add slow minimum-statistics floor recovery for sustained unmodulated energy. *(Batch 1B)*

#### Server Bridges, Soniox, Translation & Audio Hooks (`AUD-019` – `AUD-029`)
- **`AUD-019` [HIGH] `server/sonioxLiveBridge.ts` PCM16 Odd-Byte Desync, Unaborted Fallback TTS on Disconnect, Handshake Timer/Abort Race & Unchecked Fallback Output (`server/sonioxLiveBridge.ts:206-265,1566-1580,1726-1736,1974-1990,2016-2035`):** Odd-byte PCM chunk permanently desyncs Soniox 16-bit samples into static; `sonioxWs.on('close')` forgets to abort `activeFallbackTtsControllers`; `openAndVerifySonioxSocket` leaves `connectTimer` running during `verifyTimer` and ignores `isAborted()` in `finishResolve`; Soniox `fallbackTranslation` skips `isInvalidLiveTranslationOutput`. **Fix:** Truncate PCM buffer to even byte length, abort fallback TTS on WS close, clear `connectTimer` on `open` + check `isAborted()` in `finishResolve`, validate fallback translation. *(Batch 1B)*
- **`AUD-019b` [HIGH] Leading Empty `<end>` Retroactively Slices Opening Words of Next Utterance (`src/utils/sonioxLiveLogic.ts:566-572,665-671`):** Post-loop fallback applies an earlier leading `<end>` to new tokens arriving later in the same frame, slicing the opening word in dual-lane Auto Live. **Fix:** Remove redundant post-loop completion at L665-671. *(Batch 1B)*
- **`AUD-019c` [HIGH] Leading Whitespace-Only Finalized Tokens Poison Echo-Gating & Unsettled Turns Leak `captions` Disabling Cross-Talk Protection (`src/utils/sonioxLiveLogic.ts:613-619,1245-1319`; `src/utils/sonioxDuplexLogic.ts:1059-1092,1431-1511`):** Whitespace-only token during playback binds a `turnId` to `held: true` that falsely drops a later real utterance 4s after playback ends; discarded turns without `onEmptyTurnComplete` leak `captions` entries and permanently disable `otherInUnconfirmedEchoRisk`. **Fix:** Suppress leading whitespace-only deltas until non-whitespace exists, and notify/prune `captions` whenever a turn is discarded. *(Batch 1B)*
- **`AUD-020` [HIGH] `server/liveBridge.ts` Ignores `voiceOutputMuted` in Direct Gemini Live, Drops Pre-Ready Control Frames, & Fails Fast Poorly (`server/liveBridge.ts:820-885,1087-1104,1527-1540`):** Direct Gemini Live streams 24kHz audio even when muted; `toneUpdate`/`genderUpdate`/`voiceOutput`/`contextSeed` sent before upstream ready are silently dropped; stale `resumeHandle` retries even on 401/403 auth errors; `dual-translate` (if kept) misses transient fallback. **Fix:** Track `voiceOutputMuted` and skip forwarding audio chunks when muted in direct Gemini mode, apply pre-ready control updates to `params`, skip `resumeHandle` retry on 401/403. *(Batch 1B)*
- **`AUD-021` [HIGH] `mintGeminiEphemeralToken` Downgrades Model on `v1beta` 404 Before Trying Primary Model on `v1alpha` (`server/services/geminiControlPlane.ts:190-220`):** On `v1beta` 404 in interpreter mode, immediately strips `systemInstruction` and downgrades to `gemini-3.5-live-translate-preview` before trying `gemini-4-live-translate` on `v1alpha`. **Fix:** Try `v1alpha` with primary model/config first when `v1beta` returns authToken endpoint 404, falling back to `gemini-3.5-live-translate-preview` only when the model/config itself is rejected. *(Batch 1B)*
- **`AUD-022` [HIGH] `translationService.ts` Drops `speakerMemory.corrections` & Routes Estonian to `gemini-3.5-transcribe` in `'auto'` Mode + Non-Immediate Stream Abort (`server/translationService.ts:216-238,469-471,539-542`):** `c.lang === params.sourceLang` is always empty when `sourceLang === 'auto'`; Estonian in `auto` mode hits `gemini-3.5-transcribe` first (wasting up to 10s + misidentifying as Urdu/Finnish); `streamLiveTextTranslation` waits up to 7.5s per chunk before noticing `isAborted()`. **Fix:** Include `th` + `partnerLang` corrections in `auto` mode, route `auto` + `et` to `gemini-4-hydrogen`, accept optional `AbortSignal` / abort timer in `streamLiveTextTranslation`. *(Batch 1B)*
- **`AUD-023` [HIGH] Permanent Module-Global `AudioNode` & Closure Memory Leak in `attachMicCaptureNode` (`src/hooks/audio/micCaptureNode.ts:58-166`):** Adds nodes to module-global `activeCaptureNodes` before `.connect()` succeeds and omits `ctx.state === 'closed'` check after `await loadPromise`, pinning nodes/closures forever on error/close. **Fix:** Check `ctx.state === 'closed'` after await, clean up failed worklet before fallback, add to `activeCaptureNodes` only after all connects succeed. *(Batch 1B)*
- **`AUD-024` [HIGH] Null-Dereference Race in `useAudioPlayback` When App Backgrounds Mid-Decode (`src/hooks/audio/useAudioPlayback.ts:55-66,173-279`):** Backgrounding while awaiting `ctx.resume()`/`decodeAudioData()` closes `ctx` and nulls `playbackBusRef.current` without bumping `playbackGenRef`, throwing `TypeError` and triggering HTML Audio playback while backgrounded. **Fix:** Increment `playbackGenRef` in `closePlaybackContextNow` and re-verify `ctx`/`playbackBusRef`/`playbackGenRef` after every `await`. *(Batch 1B)*
- **`AUD-025` [HIGH] Reconnect `ready` Wipes `expectedPlaybackEndAt`, Risking Permanent Echo-Shield Lock (`src/hooks/audio/useLiveVoiceSession.ts:2248-2272,2532`; `src/utils/liveHealthMonitor.ts:104-112`):** `resetSession` zeroes client-local `expectedPlaybackEndAt` on `ready` even when pre-reconnect `AudioBufferSourceNode`s are still playing, blinding `clear-orphaned-playback`. **Fix:** Preserve `expectedPlaybackEndAt` inside `LiveSessionHealthMonitor.resetSession` (clearing only in `resetAll`/`onPlaybackCleared`) and re-verify active sources on `ready`. *(Batch 1B)*
- **`AUD-026` [HIGH] `recoverAudioPipeline` Attaches Mic Pipeline on Suspended iOS `AudioContext`, Faking `'listening'` & Permanently Downgrading to `ScriptProcessorNode` (`src/hooks/audio/useLiveVoiceSession.ts:1856-1892,2063-2096`):** Non-gesture `new AudioContext()` stays `'suspended'`, yet `startMicPipeline()` runs anyway, shows `'listening'`, gets 0 callbacks for 850ms, and permanently latches `preferScriptProcessorRef = true`. **Fix:** Defer `startMicPipeline()` until `onUnlockGesture` resumes a suspended context and pause capture-liveness watchdog while `ctx.state !== 'running'`. *(Batch 1B)*
- **`AUD-027` [HIGH] Dead `useTurnRecorder` Leaks Mic/AudioContext on Error & Races `stop`/`start`/`cancel` (`src/hooks/audio/useTurnRecorder.ts:110-269`; `src/hooks/useVoiceRecorder.ts:31-35`):** Mounted on every session despite zero production callers for `startTurnRecording`/`stopTurnRecording`, with unguarded `MediaRecorder` setup leaking tracks and hanging stop promises. **Fix:** Remove dead `useTurnRecorder` completely (Batch 3, or fix if user prefers keeping — see Review Gate Decisions). *(Batch 3 / 1B)*
- **`AUD-028` [HIGH] Stale In-Flight Rescue or Text Turn Kills Newly Started Live Stream in `handleSpeakerMicPress` (`src/hooks/useConversationSession.ts:346-499,638-860,1212-1310`):** `handleSpeakerMicPress` never bumps `rescueGenRef` or aborts `textTurnAbortRef`, allowing a late rescue/text turn to call `stopLiveStream()` on the user's new live session and play old audio. **Fix:** Bump `rescueGenRef`, abort `textTurnAbortRef`, and reset `isTranslating` at top of `handleSpeakerMicPress`. *(Batch 1B)*
- **`AUD-029` [HIGH] Out-of-Order Edit Overwrite, Unmounted `setTurns`, & Stale `speakerMemory` Overwrite in `handleCorrectTurn` (`src/hooks/useConversationSession.ts:1324-1404`):** Rapid edits race without per-turn AbortController/sequence ID; missing `isMountedRef` before `setTurns`; non-functional `setSpeakerMemory` clobbers concurrent updates. **Fix:** Per-turn `AbortController` map + unmount/clear abort + `isMountedRef` guard + functional `setSpeakerMemory`. *(Batch 1B)*

#### Walkie-Talkie Hooks, Firestore & Push (`AUD-030` – `AUD-035`)
- **`AUD-030` [HIGH] Cross-Room Message & Push Privacy Leak + Unsynchronized Text Sends (`src/hooks/useWalkieRoom.ts:1121-1291`; `src/hooks/walkie/useWalkieVoice.ts:114-272`):** Switching rooms while `translateText` or `submitVoiceTurn` is in flight writes Room A's message into Room B and pushes it to Room B's partner; rapid text sends race `isSending`/`upsertMyMember`. Also `useWalkieVoice:549` passes stale `handleWalkieStreamUpdate` closure. **Fix:** Pass `expectedRoomCode` into `commitWalkieMessage` and verify `roomRef.current?.roomCode === expectedRoomCode` after every await; guard concurrent `handleSendText`; route `handleWalkieStreamUpdate` through a ref. *(Batch 1C)*
- **`AUD-031` [HIGH] Stale `myMemberExistsRef` Breaks New/Joined Room Member Creation, `handleSignOut` Leaks Saved Room/Push State & Unhandled Rejection, `handleLeaveRoom` Races Presence (`src/hooks/useWalkieRoom.ts:580-592,879-1008,1431-1445`; `src/components/walkie/WalkieShareModal.tsx:503-515`):** Leaving Room A leaves `myMemberExistsRef = true`, making Room B run `updateDoc` on a non-existent member doc (`not-found`); `handleSignOut` lacks `try/catch` (unhandled rejection from `WalkieShareModal`) and leaves `savedRoomCode`/push/backfill refs populated; `handleLeaveRoom` fires `'online'` from `cancelWalkieVoice()` racing `'offline'`. **Fix:** Reset `myMemberExistsRef` on leave/signOut/create/join/null room; wrap `handleSignOut` in `try/catch` and clear all room/push/backfill state; support `{ skipOnlineStatus: true }` in `cancelWalkieVoice`. *(Batch 1C)*
- **`AUD-032` [HIGH] Wrong TTS Language Sent on Rescued Incoming Walkie Messages & Missing Cancellation Guard (`src/hooks/useWalkieRoom.ts:713-801`):** Rescued swapped-language messages keep `latestIncoming.targetLang` instead of `selection.targetLangForTranslation`, sending Thai text to `gemini-3.8-flash-lite-tts` (which doesn't support Thai); no cancellation/room check after `await translateText`. **Fix:** Initialize `effectiveTargetLang = selection.targetLangForTranslation`, check `cancelled` + room match, and recompute visibility after await. *(Batch 1C)*
- **`AUD-033` [HIGH] `useWalkiePush` Reports False "Enabled" Success on Firestore Failure & Lacks Error/Re-Entrancy/Room Guards (`src/hooks/walkie/useWalkiePush.ts:77-268`):** Swallowed `upsertMyMember` errors cause fake success toasts and inconsistent Firestore state on disable; missing `catch` blocks, re-entrancy ref guards, `isMountedRef`, and room-match guards. **Fix:** Return `Promise<boolean>` from `upsertMyMember`, surface persistence errors, add `try/catch/finally` + re-entrancy & mount/room guards. *(Batch 1C)*
- **`AUD-033b` [HIGH] Uncaught `Notification.requestPermission()` Rejection in `subscribeDeviceForPush` (`src/utils/pushNotifications.ts:193-196`):** Runs outside `try/catch`, escaping as unhandled promise rejection into `useWalkiePush`. **Fix:** Wrap in `try/catch` returning `'denied'`. *(Batch 1C)*
- **`AUD-033c` [HIGH] VAPID Key Rotation Undetected After `localStorage` Clear (`src/utils/pushNotifications.ts:240-259`):** Only compares against cached `localStorage` key; after ITP/clear, reuses stale subscription bound to old VAPID key forever (`VapidPkHashMismatch`). **Fix:** Compare `existingSub.options?.applicationServerKey` directly against `vapidInfo.publicKey`. *(Batch 1C)*
- **`AUD-034` [HIGH] `useWalkieVoice` Stuck in `isSending` After Mic Failure & Ignores `interrupted` / `turnProgress` (`src/hooks/walkie/useWalkieVoice.ts:377-468,551-605`):** Early release during `getUserMedia` failure leaves composer locked in `isSending` for 9s; `interrupted`/`streamStopped` and `turnProgress` are ignored; `isFinishingWalkieRef` not reset on empty error/close. **Fix:** Reset finish timer/ref/sending in `startWalkieVoice` catch and handle `turnProgress`, `interrupted`, and `streamStopped` in `handleWalkieStreamUpdate`. *(Batch 1C)*
- **`AUD-034b` [HIGH] `upsertWalkieMemberDoc` Silently Wipes Saved Push Subscription on Transient `updateDoc` Error (`src/hooks/walkie/walkieFirestore.ts:223-270`):** Wrapping `getDoc` and `updateDoc` in one `try/catch` that falls through to `setDoc` overwrites existing push credentials with empty `fallbackPush` on any transient network error. **Fix:** Separate `getDoc` from `updateDoc`; never fall through to `setDoc` once `existingSnap.exists()` is true. *(Batch 1C)*
- **`AUD-035` [HIGH] Firestore Rules / Client Mismatch Breaks "Room Full", Code Collision Retry, & Same-Account Re-Pairing (`src/hooks/walkie/walkieFirestore.ts:280-285,311-400`; `src/utils/walkieLogic.ts:492-512`; `firestore.rules:300-306`):** `get` on paired rooms throws `permission-denied`, making `status: 'full'` unreachable and aborting `createWalkieRoomDoc` on collision; same-account Phone B after localStorage clear hijacks `'creator'` slot (both in `resolveMyWalkieSlot` and `joinWalkieRoomTransaction` Case 3). **Fix:** Catch `permission-denied` as collision in `createWalkieRoomDoc` (and fail explicitly after retries), show clear "Room not found or already full" error on join `permission-denied`, and stop `resolveMyWalkieSlot` / Case 3 from blindly reassigning to `'creator'` when `creatorDeviceId` belongs to another device. *(Batch 1C)*

#### Live Companion Engines, Audio & State (`AUD-036` – `AUD-043`)
- **`AUD-036` [HIGH] `GeminiLiveClient` Unordered Async `Blob.text()` & 25m-vs-60s Standby Token Churn (`src/features/live-companion/engines/geminiLiveClient.ts:68-81,238-270,362-387`; `companionLogic.ts:65,413,462-478`):** Concurrent `await event.data.text()` reorders audio chunks and `turnComplete`; minting standby tokens at 25m when `newSessionExpireTime` is 60s wastes 3–4 token mints before 28:30 rollover and races with `setLearnedCalibration`. **Fix:** Set `ws.binaryType = 'arraybuffer'` + sync `TextDecoder` (or sequential queue); align standby mint lead time with rollover (~30s) and guard with calibration generation counter. *(Batch 1B)*
- **`AUD-036b` [HIGH] `SonioxAdapter` Drops `{ error_code, error_message }`, Wedges `'live'` on Failed Rebias, Leaks Start Frame on Cancel, & Carries Stale `lastSpeakerId` (`src/features/live-companion/engines/hybridAsrAdapter.ts:211-326,361-414,445-493`):** Server rejection JSON ignored (6 blind retries); failed rebias after `prevWs` closed leaves socket dead while UI says `'live'`; `stop()` during CONNECTING still sends start config; `lastSpeakerId` persists across reconnects. **Fix:** Surface Soniox errors (no retry on 4xx), track `pendingWs` + check `closedManually` in `onopen`, reconnect in rebias `catch` if `this.ws` closed, reset `lastSpeakerId` on swap/reconnect. *(Batch 1B)*
- **`AUD-036c` [HIGH] `GeminiTranscribeAdapter` Fragments Sentences Into Per-Chunk Cards & Both ASR Adapters Tag `languageCode` With Target Instead of Source (`src/features/live-companion/engines/hybridAsrAdapter.ts:51-98,290`; `geminiLiveClient.ts:334-339`):** Emits `isFinal: true` per streaming chunk with `'Room'` speaker creating dozens of partial cards; tags entries with `targetLanguageCode` (`'th'`) instead of `tok.language`/room language, poisoning `/calibrate`. **Fix:** Buffer provisional `inputTranscription` until `turnComplete`/`interrupted`; preserve Soniox `tok.language` / room language. *(Batch 1B)*
- **`AUD-037` [HIGH] Interpreter Mode Concatenates Progressive `interimInputTranscription` With `+=` (`src/features/live-companion/state/useLiveCompanionSession.ts:337-347`):** Appends progressive replacement hypotheses (`"HelHelloHello world"`). **Fix:** Distinguish interim replacement from finalized delta in `GeminiLiveCallbacks`. *(Batch 1C)*
- **`AUD-038` [HIGH] `useAudioPipeline` Concurrent `startCapture` Tears Down Newer Capture, Violates Single Noise Suppressor Rule on Live Toggle, Leaks WakeLock, & Unhandled Resume Rejection (`src/features/live-companion/audio/useAudioPipeline.ts:96-116,506-565`; `LiveCompanionRoot.tsx:138`):** Stale `startCapture` calls shared `teardownCaptureResources()` wiping newer capture; live denoiser toggle doesn't update `track.applyConstraints({ noiseSuppression: !useCustomDenoiser })`; WakeLock overwritten without releasing prior; `resumeFromMobilePause()` rethrows uncaught. **Fix:** Only tear down shared refs when `opId === captureOpIdRef.current`, apply track constraint on denoiser toggle, release prior WakeLock, catch errors inside `resumeFromMobilePause`. *(Batch 1C)*
- **`AUD-039` [HIGH] Quick-Reply TTS Speaks English/Estonian Replies Using Thai (`th-TH`) TTS When Room Language Is `Auto` (`LiveCompanionRoot.tsx:288-290`; `useRollingGist.ts:307-331`; `GlanceableGistCard.tsx:267`; `server/services/geminiControlPlane.ts:556-560`):** Passes `'auto'` to `/api/live-companion/tts`, which falls back to `'th'`. **Fix:** Return `suggestedReplyLanguageCode` on `NuanceActionResult` and pass it to `speakQuickReply`. *(Batch 1C)*
- **`AUD-040` [HIGH] Manual Target Register Override in `ContextDrawer` Ignored by Gist, Nuance, & Header After Auto-Calibration (`useRollingGist.ts:129,271`; `LiveCompanionRoot.tsx:84`; `server/services/geminiControlPlane.ts:446,561`):** All three prioritize `autoProfile?.register ?? config.register` over the user's explicit selection. **Fix:** Treat `config.register` / `params.register` as single source of truth. *(Batch 1C)*
- **`AUD-041` [HIGH] Stage 3 Auto-Calibration Stops Permanently at 150 Entries & Breaks Under Client/Server Clock Skew (`src/features/live-companion/state/useAutoCalibration.ts:78-83,123-131,234-283`):** `totalFinalizedWords` stops increasing once the 150-entry ring buffer saturates, and server `calibratedAtMs` is compared against client `Date.now()`. **Fix:** Track monotonic `cumulativeFinalizedWords` in `useRollingGist` and stamp `calibratedAtMs` with client `Date.now()` on receipt. *(Batch 1C)*
- **`AUD-041b` [HIGH] "Wipe Session" & "Wipe Calibration" Leak Wiped Personal Terms in `GeminiLiveClient`, `SonioxAdapter`, & In-Flight Buffers (`useLiveCompanionSession.ts:521-532`; `geminiLiveClient.ts:68-81`):** Learned names merged into `config.glossaryTerms` are never removed on wipe; adapter profiles & `pendingInputRef`/`pendingOutputRef` persist. **Fix:** Separate `baseGlossaryTerms` from `learnedTerms`, expose `clearLearnedCalibration()` on adapters, clear pending turn refs on wipe. *(Batch 1C)*
- **`AUD-041c` [HIGH] `speakQuickReply` Permanently Locks Play Button on `AbortError` (`src/features/live-companion/state/useRollingGist.ts:343-366`):** `isAbortLikeError(err)` returns early without resetting `setIsSpeakingTts(false)`. **Fix:** Track `ttsOpIdRef` and always reset `isSpeakingTts` for the active op on abort/error. *(Batch 1B)*
- **`AUD-042` [HIGH] Bystander Privacy Disclosure Silently Dismissed by Tapping Start (`useLiveCompanionSession.ts:291`; `ui/PrivacyNoticeBanner.tsx:83-111`):** `startSession()` sets `consentAcknowledged = true` automatically without explicit acknowledgement. **Fix:** Do not auto-dismiss `consentAcknowledged` inside `startSession` (keep the disclosure visible until the user taps "Understood", while still displaying the live indicator). *(Batch 1C)*
- **`AUD-042b` [HIGH] `handleUpdateConfig` / `handleToggleInterpreterSound` Miss `'connecting'`/`'reconnecting'`, Ignore Glossary/Denoiser, & Calibration Overwrites Manual `roomLanguageCode` (`useLiveCompanionSession.ts:148-170,421-487`):** Changes during connect/reconnect leave stale sessions running; `glossaryTerms` & `useCustomDenoiser` changes aren't applied live; missing `manualRoomLangOverrideRef`. **Fix:** Treat `'connecting' | 'reconnecting' | 'live'` as active, add `manualRoomLangOverrideRef`, apply/restart on glossary/denoiser changes. *(Batch 1C)*
- **`AUD-043` [HIGH] AudioWorklet Downsampler Performs Unfiltered Point-Decimation & 44.1 kHz Boundary Glitches (`src/features/live-companion/audio/pcmWorklet.ts:62-68,101-104`):** Aliases >8 kHz frequencies into speech band and repeats boundary samples at 44.1 kHz. **Fix:** Keep `prevSample` across quanta and apply lightweight anti-aliasing low-pass filter before decimation. *(Batch 1B)*

#### Face-to-Face & Walkie UI Components (`AUD-044` – `AUD-050d`)
- **`AUD-044` [HIGH] Unkeyed `<PartnerPane>` Corrupts Typing Draft, Fix Edit Form, & Profile Card on Side Swap (`src/components/FaceToFaceView.tsx:320-358`; `PartnerPane.tsx:182-186`; `PartnerBottomDock.tsx:71-72`):** Swapping sides mutates `paneLang` on preserved component instances, submitting English text as Thai or showing English fix form on Thai pane. **Fix:** Key `<PartnerPane>` by partner identity (`'th'` vs `'partner'`) and reset language-scoped drafts on `paneLang` change. *(Batch 1C)*
- **`AUD-045` [HIGH] `CenterControlSpine` Overflows Horizontally on 360–390px Phones & Clips Vertically in Short Side-by-Side (`src/components/faceToFace/CenterControlSpine.tsx:82-90,94-182,279-381`):** 6 fixed-width buttons + center pill exceed `351–366px` inner width on iPhone SE/14/15 and `360px` Android, clipping Live Companion button; vertical stack lacks `overflow-y-auto`. **Fix:** Tighten narrow-phone spacing/button sizing (`w-9`, `gap-1`, `px-3`) and add `md:overflow-y-auto`. *(Batch 1C)*
- **`AUD-046` [HIGH] Open Typing Form Shadows Auto Live Dock & Can Abort Partner's Active Voice Recording (`src/components/faceToFace/PartnerBottomDock.tsx:157-190,418-429`):** Submitting an already-open form calls `stopLiveStream()` while partner is speaking; Auto Live controls are hidden underneath. **Fix:** Close `typingOpen` when `isAutoActive || isThisMicActive || isPartnerRecording` starts (and disable submit during `isPartnerRecording`). *(Batch 1C)*
- **`AUD-047` [HIGH] Manual Mic Button Key-Repeat Double-Trigger, Missing `touch-none`/Context-Menu Guard, & No AT `onClick` Fallback (`src/components/faceToFace/PartnerBottomDock.tsx:107-143,309-320`):** Holding Space/Enter double-toggles mic; hold-to-talk ≥650ms triggers mobile OS callout/`pointercancel`; VoiceOver/Switch Control `click` has no handler. **Fix:** Guard `if (e.repeat) return`, add `touch-none select-none` + `onContextMenu`, add pointer-deduped `onClick` fallback. *(Batch 1C)*
- **`AUD-048` [HIGH] 180° Rotated Scroll Stage Shows End of Overflowing Content First & Inverts Scroll Direction (`src/components/faceToFace/PartnerPane.tsx:508-562`):** Rotating the inner child instead of the scroll container puts the last line at the top of the scrollport for the across-the-table partner. **Fix:** Rotate the scroll container itself (when not rendering a portaled modal) and remove redundant inner `flipClass`. *(Batch 1C)*
- **`AUD-049` [HIGH] Walkie PTT Button Unusable via Keyboard/AT + Missing Pointer Capture, Right-Click Start, Multi-Touch Clobber, & `onPointerCancel` Premature Send (`src/components/walkie/WalkieComposerDock.tsx:58-84,186-229`):** Zero `onKeyDown`/`onClick` handlers; thumb drift leaves mic stuck open; right-click starts mic; 2nd finger cuts off recording; OS `pointercancel` sends truncated audio. **Fix:** Add `onKeyDown` (Enter/Space, `!e.repeat`), pointer-deduped `onClick`, primary-button filter, `activePointerIdRef`, `setPointerCapture`, and safe `onPointerCancel` handling. *(Batch 1C)*
- **`AUD-050` [HIGH] `WalkieMessageFeed` Correction Form Missing `<form>` Enter/Escape, Premature Close Double-Submit Race, & Missing `maxLength`/`aria-label` (`src/components/walkie/WalkieMessageFeed.tsx:58-63,142-176`):** Uses `<div>` instead of `<form>` and closes editor *before* `await onCorrectMessage`, inviting overlapping saves. **Fix:** Wrap in `<form onSubmit>` with `Escape` cancel, track `savingMsgId` with disabled/spinner state, add `maxLength={2000}` and `aria-label`. *(Batch 1C)*
- **`AUD-050b` [HIGH] Walkie Pairing & Room Header Language Switcher Hides & Permanently Overwrites Estonian (`'et'`) (`src/components/walkie/WalkiePairingScreen.tsx:73-94`; `src/components/walkie/WalkieRoomScreen.tsx:200-222`):** Header only shows `[partnerNonThaiLang, 'th']`, highlighting `EN` when `et` is active and overwriting `'et'` → `'en'` on toggle with no way back inside the room. **Fix:** Support all 3 languages (or preserve `'et'` as the non-Thai option whenever `myLang === 'et' || uiLocale === 'et' || room.partnerLanguage === 'et'`). *(Batch 1C)*
- **`AUD-050c` [HIGH] `WalkieRoomScreen` Auto-Scroll Permanently Stops After 80 Messages (`src/components/walkie/WalkieRoomScreen.tsx:73-75`):** Effect depends on `messages.length`, which plateaus at `80` under Firestore `limit(80)`. **Fix:** Depend on `messages[messages.length - 1]?.id` and `partnerMember?.status === 'speaking'`. *(Batch 1C)*
- **`AUD-050d` [HIGH] `showShareModal` Suppresses Clear-Room Errors & Sticks `true` If Auth/Room Drops (`src/components/walkie/WalkieRoomScreen.tsx:37,87-131,354-374`):** Suppresses global error toast while `WalkieShareModal` never displays `errorMessage`, hiding clear-room failures; never resets `showShareModal` when `!user || !room`. **Fix:** Reset `showShareModal` when `!user || !room` and render `errorMessage` inside `WalkieShareModal` (or only suppress toast when already shown in `notifFeedback`). *(Batch 1C)*

---

### MEDIUM Severity (58 Findings — Grouped by Subsystem)

#### Tooling, Config & Server (`AUD-051` – `AUD-058`)
- **`AUD-051` [MEDIUM] Git-Tracked `dev-dist/` Breaks ESLint (20 errors) & Pollutes `tsc`; `tsconfig.json` Lacks `strict: true`; Narrow `npm test` Globs (`.gitignore`, `eslint.config.js`, `tsconfig.json`, `package.json`):** Add `dev-dist/` to `.gitignore`, `eslint.config.js` ignores, and `tsconfig.json` exclude; enable `strict: true` (+ fix 2 `noImplicitReturns` sites); generalize test script discovery. *(Batch 2A)*
- **`AUD-052` [MEDIUM] `firestore.rules` Minor Hardening (`firestore.rules:356-365,432-433,484-488`):** Action 2 allows partner to mutate `creatorDeviceId` (and vice versa) and lacks `lastMessageSenderUid` member check; `messages` update Action 2 calls `getParentRoom` before `exists(...)`; `messages` `allow list` omits `isValidRoomCode(roomId)`. *(Batch 2A — careful rule check via `npx eslint firestore.rules`)*
- **`AUD-053` [MEDIUM] Dev Vite Server Not Closed on Graceful Shutdown (`server.ts:61-85`; `server/devViteShim.ts:70-106`):** `SIGTERM`/`SIGINT` hangs 5s until `forceTimer` in dev mode because `vite.close()` is never invoked. *(Batch 2A)*
- **`AUD-054` [MEDIUM] Synchronous Disk Read on Every `GET /api/version` & Raw API Key in Cache Key (`server/geminiClient.ts:11-49,62`):** Cache release info in production (and async/mtime refresh); hash or track `lastApiKey` instead of storing raw `GEMINI_API_KEY` as Map key. *(Batch 2A)*
- **`AUD-055` [MEDIUM] `server/liveBridge.ts` Minor Upgrade Counter Race & Non-Object Frame Guard (`server/liveBridge.ts:605,798`):** Track `activeTotalConnections` across async upgrades; guard parsed JSON object before `protocolGuard.handleClientFrame`. *(Batch 2A)*
- **`AUD-056` [MEDIUM] `process.cwd()` Fragility & Unconsumed Error Response Bodies (`server/pushService.ts:21,52`; `server/services/geminiControlPlane.ts:71,303-305`):** Resolve `.vapid-keys.json` & `package.json` relative to module directory (atomic temp+rename write for `.vapid-keys.json`); cancel/drain `!resp.ok` bodies in `mintOptionalAsrToken`. *(Batch 2A)*
- **`AUD-057` [MEDIUM] `sonioxLiveBridge.ts` Stale `model` Snapshot & Uncleared Turn Maps on Close (`server/sonioxLiveBridge.ts:1974-1990,2013-2015,2230-2257`):** Clear `turnSourceLangById`/`turnTargetLangById`/`cancelledAudioTurnIds` on close and expose `get model()` getter. *(Batch 2A)*
- **`AUD-058` [MEDIUM] `translationService.ts` `synthesizeNativeSpeech` Minor Retry Edge & `streamLiveTextTranslation` Cleanup (`server/translationService.ts:213-238,380-407`):** Call `iterator.return?.()` on abort/timeout in `streamLiveTextTranslation`. *(Batch 2A)*

#### Live / Soniox / Resilience & Core Utils (`AUD-058b` – `AUD-064e`)
- **`AUD-058b` [MEDIUM] `LiveSessionHealthMonitor` Triggers Stall Watchdog Immediately After >=20s Speech (`src/utils/liveHealthMonitor.ts:272-288`):** Require minimum post-speech silence grace (`now - lastSpeechActivityAt >= 8_000`) before reconnecting. *(Batch 2A)*
- **`AUD-058c` [MEDIUM] `LiveSessionProtocolGuard.handleClientFrame` Throws `TypeError` on `null`/Primitive JSON (`src/utils/liveProtocolLogic.ts:241-248`):** Guard non-object/array frames cleanly. *(Batch 2A)*
- **`AUD-058d` [MEDIUM] `handleClientFrame` Forwards Unvalidated Non-Base64 `audio` & `sanitizeContextSeedTurns` Scans Unbounded Arrays (`src/utils/liveProtocolLogic.ts:71-106,369-390`):** Validate base64 charset/even length/chunk cap and tail-scan context seed. *(Batch 2A)*
- **`AUD-058e` [MEDIUM] `cleanLiveTranscript` Leaks Inner Text of `<thought>`/`<thinking>`/`<meta>` Blocks (`src/utils/liveTranscriptLogic.ts:270-275`):** Strip paired reasoning blocks before orphan tags. *(Batch 2A)*
- **`AUD-058f` [MEDIUM] Identical-Text Echo Checks Drop Valid Numeric/Time/Phone Utterances (`src/utils/liveTranscriptLogic.ts:541-546`; `src/utils/sonioxLiveLogic.ts:348-356`):** Require alphabetic letters before flagging `input === output` as echo. *(Batch 2A)*
- **`AUD-058g` [MEDIUM] `pushTurnAudioChunk` Leaves `chunksByTurn.size` Unbounded (`src/utils/liveTurnBuffer.ts:323-337`):** Evict oldest turns past `MAX_BUFFERED_TURNS`. *(Batch 2A)*
- **`AUD-058h` [MEDIUM] `SlidingWindowRateLimiter` LRU Eviction Order Bug (`src/utils/requestResilience.ts:481-499`):** Refresh LRU on blocked hits and prune expired keys first *(fixed alongside `AUD-009` in Batch 1A)*.
- **`AUD-058i` [MEDIUM] `isAllowedWebSocketOrigin` Default Ports (`:443`/`:80`), Prod `http:` Downgrade, & Trailing Slashes (`src/utils/requestResilience.ts:387-422`):** Normalize host default ports, reject `http:` in prod unless allowlisted, normalize `ALLOWED_WS_ORIGINS` via `new URL().origin` *(fixed alongside `AUD-009` in Batch 1A)*.
- **`AUD-058j` [MEDIUM] Thai Question-Reply Echo Protection Fails on `ไหมคะ`/`ไหมครับ`/`มั้ยนะ` (`src/utils/sonioxDuplexLogic.ts:228-229,629-644`):** Allow optional trailing Thai sentence-final particles after question words. *(Batch 2A)*
- **`AUD-058k` [MEDIUM] Multi-Boundary Burst Frames Silently Drop Second `<end>`/`<fin>` (`src/utils/sonioxLiveLogic.ts:562-579,673-684`):** Emit/iterate all completed turns in a single burst frame. *(Batch 2A)*
- **`AUD-059` [MEDIUM] Triple Base64 Pass in `assembleWavFromAudioParts` (`src/utils/audioCodec.ts:245-290`):** Share internal `pcmBytePartsToWavBase64` so multi-part TTS decodes once and encodes once. *(Batch 3)*
- **`AUD-060` [MEDIUM] WAV Parser Missing `fmt ` Validation, Out-of-Order `data` Chunk, & Corrupt Missing-`data` Fallback (`src/utils/audioCodec.ts:192-238`):** Scan all chunks for `fmt ` + `data`, validate mono 16-bit PCM, return empty if no `data` chunk. *(Batch 2A)*
- **`AUD-061` [MEDIUM] Unscaled Frame-Duration IIR Alphas in `AudioSpeechProcessor` (`src/utils/audioFilterLogic.ts:354-360,383-386`):** Scale AGC and expander gate alphas by `rateScale = frameDurationMs / 40`. *(Batch 2A)*
- **`AUD-062` [MEDIUM] `resolvePaneContent` Wrong `speakLang`, Strict `paneLang === sourceLang` (`en`/`et`), & `activeSpeaker === null` (`src/utils/faceToFaceLogic.ts:383-418`):** Fix `speakLang` alignment, collapse non-Thai partner comparison, handle `null` active speaker. *(Batch 2A)*
- **`AUD-062b` [MEDIUM] Non-Exhaustive `switch` Helpers Without `default` (`src/utils/faceToFaceLogic.ts:33-157`):** Add `default` fallbacks *(fixed alongside `AUD-016` in Batch 1A)*.
- **`AUD-062c` [MEDIUM] `getSpineLabels` Hardcodes English Tone Secondary Label for Estonian Partner (`src/utils/faceToFaceLogic.ts:598-625`):** Accept `partnerLang` and localize Estonian labels. *(Batch 2A)*
- **`AUD-063` [MEDIUM] Concurrent `ensurePushServiceWorkerRegistered` / `subscribeDeviceForPush` Race (`src/utils/pushNotifications.ts:127-296`):** Serialize/deduplicate concurrent registration and subscribe/unsubscribe calls. *(Batch 2A)*
- **`AUD-063b` [MEDIUM] `waitForReadyRegistration` Timer Leak, Unchecked SW Path, & Installing-SW `showNotification` Crash (`src/utils/pushNotifications.ts:113-158,371-385`):** Clear timeout timer, check `registrationMatchesExpectedSw`, require `reg?.active` before `reg.showNotification` so `new Notification` fallback runs. *(Batch 2A)*
- **`AUD-063c` [MEDIUM] `detectPushSupport` Omits `'PushManager' in window` & Older iPadOS UA Check (`src/utils/pushNotifications.ts:17-41`):** Check `'PushManager' in window` and reuse `isIPadDevice`. *(Batch 2A)*
- **`AUD-064` [MEDIUM] `upsertToast` Self-Evicts Newly Inserted Non-Persistent Toast When Slot Filled With Persistent Toasts (`src/utils/toastLogic.ts:31-44`):** Search only existing items (`samePlacement.slice(0, -1)`). *(Batch 2A)*
- **`AUD-064b` [MEDIUM] `resolveAppViewportHeight` Fails Landscape iPhone Keyboard (`vvH <= 200`) & `NaN` Dimensions (`src/utils/viewportLayout.ts:33-49`):** Add `Number.isFinite` guards and lower keyboard height threshold (`> 120`). *(Batch 2A)*
- **`AUD-064c` [MEDIUM] `parseWalkieDeepLink` Truncates Invalid Over-Long `?room=` Strings Into Valid 6-Char Codes (`src/utils/walkieLogic.ts:71-81`):** Require exact 6 alphanumeric characters before accepting. *(Batch 2A)*
- **`AUD-064d` [MEDIUM] `selectWalkieNotificationText` Delivers English to Estonian Recipients When `sourceLang === 'th'` (`src/utils/walkieLogic.ts:199-235`):** Remove overly broad `|| params.sourceLang === 'th'` clause. *(Batch 2A)*
- **`AUD-064e` [MEDIUM] `formatWalkieActionError` Leaks Raw JSON Without `.error` & Plain-Text Firestore Permission Messages (`src/utils/walkieLogic.ts:537-554`):** Always fall back cleanly on JSON without `.error` and mask plain permission strings. *(Batch 2A)*

#### Frontend Core, Overlays, UI & Accessibility (`AUD-065` – `AUD-094`)
- **`AUD-065` [MEDIUM] `handleBackToFaceToFace` Unconditionally Calls `cancelWalkieVoice()`, Falsely Marking `'online'` & Leaking TTS Audio (`src/App.tsx:141-144`):** Separate Walkie vs Live Companion exit handlers, skip `'online'` presence on exit, and stop active audio playback. *(Batch 2B)*
- **`AUD-066` [MEDIUM] `React.lazy` Permanently Caches Rejected Chunk Loads Breaking Live Companion Retry (`src/App.tsx:25-27,149-171`):** Make lazy loader retryable on ErrorBoundary retry. *(Batch 2B)*
- **`AUD-067` [MEDIUM] Volatile Hook Return Objects & 18Hz `audioLevel` Cascade Cause SW Listener Churn & Full-App Re-Renders (`src/App.tsx:53-56,113-144`; `src/hooks/useVoiceRecorder.ts:59-114`):** Destructure stable callbacks in `App.tsx` and decouple high-frequency `audioLevel` metering from command memo objects. *(Batch 3)*
- **`AUD-068` [MEDIUM] Service Worker iPadOS 13+/Safari Push Revocation, `gstatic-fonts-cache` `maxEntries: 10` Thrashing, & Uncaught `client.focus()` (`src/sw.ts:32-58,115-175`; `public/push-sw.js:49-109`):** Detect all WebKit/Safari engines (or always show notification), bump `gstatic-fonts-cache` to 35 + `StaleWhileRevalidate` for Google Fonts CSS, wrap `client.focus()` in `try/catch`. *(Batch 1A / 2B)*
- **`AUD-069` [MEDIUM] Unsafe Non-Null Firebase Casts (`as FirebaseApp/Firestore/Auth`) & Dev HMR Duplicate-App Crash (`src/firebase.ts:44-58`):** Check `getApps().length` and export nullable types / `requireDb()` guard *(Batch 1A / 3)*.
- **`AUD-070` [MEDIUM] `WalkieUserProfile.updatedAtMs` Type Drift vs Firestore `updatedAt` (`src/types/walkie.ts:11-19`; `src/hooks/walkie/walkieFirestore.ts:143-166`):** Parse `users/{uid}` snapshot with `parseWalkieUserProfileSnap` converting `updatedAt` via `timestampToMs`. *(Batch 2B)*
- **`AUD-071` [MEDIUM] `ErrorBoundary` Crashes on Non-`Error`/`null` Throws & Double-Crashes Subtree Before Reload (`src/components/ErrorBoundary.tsx:20-72`):** Accept `unknown`, guard empty `parsed.error`, and don't reset `hasError` before `window.location.reload()`. *(Batch 2B)*
- **`AUD-072` [MEDIUM] Fixed Overlay Z-Index & Mobile Bottom Viewport Collisions (`UpdatePromptBanner.tsx:46`; `ToastProvider.tsx:120`; `ModalOverlay.tsx:22-24`):** Establish clean z-index scale (`banners: z-40`, `modals: z-[60]` portaled, `toasts: z-[70]`) and avoid overlapping `OfflineIndicator` with `UpdatePromptBanner`. *(Batch 2B)*
- **`AUD-073` [MEDIUM] Incoming Walkie Banner Missing `thai-text`, Dark Contrast, Hit Area, & Dropped `roomCode` (`src/components/GlobalOverlays.tsx:8-11,59-73`; `src/App.tsx:237-240`):** Apply `thai-text`, improve dark dismiss contrast/hit area, forward `roomCode`. *(Batch 2B)*
- **`AUD-074` [MEDIUM] `AlertBanner` Hardcodes `<WifiOff />` for Generic `warning` & Fails WCAG AA Contrast on Success/Warning (`src/components/ui/AlertBanner.tsx:23-37`):** Default warning icon to `AlertTriangle`, pass custom `icon` for `OfflineIndicator`, darken success/warning backgrounds to AA contrast. *(Batch 2B)*
- **`AUD-075` [MEDIUM] `ModalOverlay` Missing Focus Trap/Restore, IME-Unsafe Escape, & Drag-Release Backdrop Close (`src/components/ui/ModalOverlay.tsx:50-80`):** Track `pointerDown` on backdrop, guard `!event.isComposing && !event.defaultPrevented`, implement initial focus + Tab trap + focus restoration. *(Batch 2B)*
- **`AUD-076` [MEDIUM] `ModalOverlay` `sheet` & `drawer-right` Ignore `--khuu-app-height` (iOS Keyboard Clipping) & `portal={false}` Stacking (`src/components/ui/ModalOverlay.tsx:18-44`):** Bind `sheet`/`drawer-right` to `h-[var(--khuu-app-height,100dvh)]` and default `portal = true`. *(Batch 2B)*
- **`AUD-077` [MEDIUM] `ScreenHeader` Missing Landscape Safe-Area Insets & Padding Class Collisions (`src/components/ui/ScreenHeader.tsx:34-36`):** Bake `env(safe-area-inset-left/right)` into `ScreenHeader` and eliminate conflicting utility classes. *(Batch 1C / 2B)*
- **`AUD-078` [MEDIUM] `SegmentedControl` Missing WAI-ARIA `tablist` Arrow-Key Navigation & Roving `tabIndex` (`src/components/ui/SegmentedControl.tsx:60-112`):** Add `ArrowLeft`/`ArrowRight`/`Home`/`End` navigation & roving `tabIndex`. *(Batch 2B)*
- **`AUD-079` [MEDIUM] `ToastProvider` / `useSyncedToast` Resurrection, Render-Time Ref Mutation, & Conditional Live Regions (`src/components/ui/ToastProvider.tsx:46-231`):** Move ref write to effect, keep live regions mounted, avoid resurrecting dismissed toasts or redundant state copies. *(Batch 2B)*
- **`AUD-080` [MEDIUM] Live Companion Spine Button Hardcoded in English (`CenterControlSpine.tsx:355-380`; `faceToFaceLogic.ts`):** Localize for Thai & Estonian. *(Batch 2B)*
- **`AUD-081` [MEDIUM] Face-to-Face Text Draft Cleared Before Translation Succeeds & Missing `maxLength={2000}` (`PartnerBottomDock.tsx:98-189`):** Preserve draft on error, add `maxLength={2000}`, add `aria-pressed`/`aria-hidden`. *(Batch 2B)*
- **`AUD-082` [MEDIUM] `PartnerTurnStage` Receives `isStreamingLive` Instead of `isLiveActive` (`PartnerPane.tsx:545`):** Pass `isLiveActive`. *(Batch 2B)*
- **`AUD-083` [MEDIUM] Controlled Speaker Name Input Strips Trailing Spaces & Retains Stale Empty Draft (`PartnerPane.tsx:163-167,251-273`):** Sync draft only on open/non-matching external update, commit on close, localize fallback names. *(Batch 2B)*
- **`AUD-084` [MEDIUM] Non-Thai Pane Header Crushes Speaker Name on 360–375px Phones When History Stepper Visible (`PartnerPane.tsx:362-505`):** Compact narrow-phone action strip / hide redundant header `[EN|ET]` toggle when stepper is visible on `< sm`. *(Batch 2B)*
- **`AUD-085` [MEDIUM] `handleSubmitFix` Lacks Double-Submit Guard & Can Clobber Newer Turn Edit State (`PartnerPane.tsx:182-186,299-314`):** Add `isSavingFix` guard, `fixReqIdRef`, and include `paneLang`/`isTurnBusyTranslating` in reset effect. *(Batch 2B)*
- **`AUD-086` [MEDIUM] `PartnerProfileCard` Hardcoded English Theme `aria-label` & Wrong Vertical Seat Label in Side-by-Side (`PartnerProfileCard.tsx:271-325`):** Localize theme ARIA and use horizontal swap label/icon when `isSideBySide`. *(Batch 2B)*
- **`AUD-087` [MEDIUM] `PartnerStatusActions` Non-Interactive `<span>` Shows `"Paused · Tap to resume"` (`PartnerStatusActions.tsx:121-128`):** Make clickable `<button onClick={onToggleLiveMute}>` or show non-actionable label. *(Batch 2B)*
- **`AUD-088` [MEDIUM] `PartnerTurnStage` `whitespace-nowrap` Clips Starter Buttons in Side-by-Side & Narrow Phones (`PartnerTurnStage.tsx:262-278`):** Switch to `max-w-full whitespace-normal text-center`. *(Batch 2B)*
- **`AUD-089` [MEDIUM] `WalkieComposerDock` Latched Tap-to-Talk Shows `"Release to send"` Instead of Unused `copy.tapToSend` (`WalkieComposerDock.tsx:212-222`):** Track `isPointerHeld` and render `copy.tapToSend` when latched. *(Batch 2B)*
- **`AUD-090b` [MEDIUM] `WalkieComposerDock` Text Composer Races Active Voice, Loses Draft on Error, & Omits `maxLength`/`aria-label` (`WalkieComposerDock.tsx:86-144,231-245`):** Disable/close text form while `isWalkieListening`, preserve draft on error, add `maxLength={2000}`, `aria-label`, `aria-expanded`. *(Batch 2B)*
- **`AUD-091` [MEDIUM] `WalkiePairingScreen` Ignores Late `pendingInviteCode` & `handleJoinSubmit` Lacks `isBusy` Guard (`WalkiePairingScreen.tsx:48-56`):** Sync `pendingInviteCode` via effect and guard `if (isBusy) return`. *(Batch 2B)*
- **`AUD-092` [MEDIUM] `WalkieShareModal` Stuck `"Copied"` State, Share Cancel Hijacks Clipboard, Silent Clipboard Fail, Missing Estonian Copy (`WalkieShareModal.tsx:85-175,259`):** Reset copied states on close, ignore `AbortError` in `navigator.share`, show feedback on clipboard failure, localize Estonian share text & QR `alt`. *(Batch 2B)*
- **`AUD-093` [MEDIUM] `WalkieShareModal` Stale QR Across Room Switches & Silent QR Generation Error (`WalkieShareModal.tsx:105-123`):** Reset `qrDataUrl` when closed/URL changes and surface fallback state on error. *(Batch 2B)*
- **`AUD-094` [MEDIUM] `WalkieShareModal` Missing Double-Submit Guards & Pending/Error States on Save Name, Tone Cycle, & Clear (`WalkieShareModal.tsx:177-202,420-488`; `useWalkieRoom.ts:1377-1408`):** Track pending states and surface errors inline. *(Batch 2B)*

#### Live Companion & Hooks (`AUD-090`, `AUD-095` – `AUD-111h`)
- **`AUD-090` [MEDIUM] `validateAutoProfile` Strips `translationTerms` & `calibrateRoomProfile` Hardcodes Thai Register (`server/routes/liveCompanion.ts:118-156`; `server/services/geminiControlPlane.ts:755,771-779`):** Preserve `translationTerms` in `validateAutoProfile` and accept `targetLanguageCode` in `/calibrate`. *(Batch 2B)*
- **`AUD-095` [MEDIUM] `useAudioPipeline` Mute Mid-Sentence Skips `onAudioStreamEnd` & `enqueuePcm24kAudio` Plays Stale Pre-Interruption Chunk (`useAudioPipeline.ts:148-203,391-401`):** Add `playbackEpochRef` and flush `onAudioStreamEnd` + clear `heldSpikeFrameRef` on mute. *(Batch 2B)*
- **`AUD-096` [MEDIUM] `useRollingGist` Runs `/gate`+`/gist` Continuously in Interpreter Mode & Omits Backend 12k/16k Char Caps (`useRollingGist.ts:97-241`; `useLiveCompanionSession.ts:113`):** Disable auto-gist in Interpreter mode and tail-cap transcript windows to `11_500`/`15_500` chars. *(Batch 2B)*
- **`AUD-096b` [MEDIUM] Unmount Cleanup Order Allows `GeminiTranscribeAdapter.stop()` to Fire Orphaned `/gate` (`useRollingGist.ts:211-244`):** Guard `ingestTranscriptEvent`/`runAdaptiveGate`/`refreshGistNow` with `if (!isMountedRef.current) return;`. *(Batch 2B)*
- **`AUD-097` [MEDIUM] `useAutoCalibration` Idle Spinner, 0-Sample Stage 1 Lock, Live Wipe Timer Bug, & Manual Recalibrate Profile Drop (`useAutoCalibration.ts:96-310`; `CalibrationStatusPopover.tsx:65-98`):** Reset idle stage, require `>= ACOUSTIC_MIN_SAMPLES`, add `calibrationEpoch` dep, merge on manual recalibrate. *(Batch 2B)*
- **`AUD-098` [MEDIUM] Unsafe Fetch Response Casts in Live Companion (`useAutoCalibration.ts:115-123`; `geminiLiveClient.ts:193-199`; `useRollingGist.ts:193,279-287`):** Validate/normalize JSON shapes at fetch boundaries. *(Batch 2B)*
- **`AUD-099` [MEDIUM] 16fps `audioLevel` Triggers Full Live Companion Re-Renders & ~2,400 `toLocaleTimeString()`/sec (`useLiveCompanionSession.ts`, `LiveCompanionRoot.tsx`, `SplitTranscriptPane.tsx`, `useAudioPipeline.ts`):** Memoize `SplitTranscriptPane`/`GlanceableGistCard`, reuse `Intl.DateTimeFormat`, isolate `audioLevel` updates. *(Batch 3)*
- **`AUD-100` [MEDIUM] `SplitTranscriptPane` Auto-Scroll Misses In-Place Merges & Hijacks User Scrollback (`SplitTranscriptPane.tsx:98-103`):** Track `isNearBottomRef` via `onScroll` and depend on last entry text fields. *(Batch 2B)*
- **`AUD-100b` [MEDIUM] `ContextDrawer` Stale `glossaryDraft` & Misleading Missing-Gemini Label (`ContextDrawer.tsx:35-57,271-291`):** Sync `glossaryDraft` on open/config change and clarify missing `GEMINI_API_KEY`. *(Batch 2B)*
- **`AUD-101` [MEDIUM] `companionLogic.ts` Edge Cases (`companionLogic.ts:210,388,509,631-691`):** Normalize `roomOption` before Estonian pragmatics check, preserve previous topic on empty `""`, fix unattributed translation attachment, fix `maxEntries === 1` (`slice(-0)`), handle contractions `'’`. *(Batch 2B)*
- **`AUD-102` [MEDIUM] `GeminiLiveClient` Edge Cases (`geminiLiveClient.ts:83,140,267-269,314-316,340-349,433`):** Skip `part.thought` & avoid duplicate `outputTranscription` + `part.text`, reset `isRollingOver` in all exit paths, route `goAway` through `resolveSessionRolloverAction`, log non-JSON callback errors. *(Batch 2B)*
- **`AUD-103` [MEDIUM] `/health` Auto-Soniox Race With Fast Start & English-Only Sample Data (`useLiveCompanionSession.ts:36-55,212-236,502-519`):** Only auto-select Soniox when `status === 'idle'` + `isMountedRef.current`; match sample translations to `targetLanguageCode`. *(Batch 2B)*
- **`AUD-104` [MEDIUM] `GlanceableGistCard` Drops `openQuestions[1..3]` & Never Renders `activeReferencesOrJokes` (`GlanceableGistCard.tsx:115-157`):** Render all `openQuestions` and conditional `activeReferencesOrJokes`. *(Batch 2B)*
- **`AUD-105` [MEDIUM] `calibrationLogic.ts` Low-Confidence (`0.50–0.64`) Speaker Injection, Trailing Colon, & `translationTerms` Dedup/Cap (`calibrationLogic.ts:154-195,259-269`):** Filter `speakerMap` by `>= 0.65`, omit colon on empty summary, deduplicate & cap `translationTerms` to 25. *(Batch 2B)*
- **`AUD-106` [MEDIUM] Unreleased Screen Wake Lock Leak on Replay/Text Turn & Missing Unmount Cleanup (`src/hooks/audio/audioUtils.ts:264-330`; `useVoiceRecorder.ts:84`; `useConversationSession.ts:294,367`):** Add unmount release in `useScreenWakeLock` and release Wake Lock when replay/text turn finishes. *(Batch 2B)*
- **`AUD-107` [MEDIUM] Unbounded Playback Hang & Missing `source.disconnect()` (`src/hooks/audio/useAudioPlayback.ts:203-248`):** Add duration-based playback watchdog and disconnect `source` on normal completion. *(Batch 2B)*
- **`AUD-108` [MEDIUM] `pendingGoAwayReconnectRef` in `turnComplete` Drops Overlapping Back-to-Back Turn (`src/hooks/audio/useLiveVoiceSession.ts:3061-3068`):** Guard with `!turnBufferRef.current.hasAnyContent() && !speechGateRef.current.isGateOpen()`. *(Batch 2B)*
- **`AUD-109` [MEDIUM] `setVoiceOutputMuted(true)` Engages Unnecessary 220ms `forcedHoldUntil` (`src/hooks/audio/useLiveVoiceSession.ts:1058-1062`):** Pass `0` in full-duplex or when no audio is playing. *(Batch 2B)*
- **`AUD-110` [MEDIUM] Unpruned `turnInputElapsedByIdRef` & `liveTurnAudioChunksRef` on Stale Turn Eviction (`src/hooks/audio/useLiveVoiceSession.ts:197,227,3515`; `liveTurnBuffer.ts`):** Return pruned `turnId[]` from `pruneStaleTurns` and delete matching keys. *(Batch 2B)*
- **`AUD-111` [MEDIUM] God Hook `useLiveVoiceSession.ts` (3,722 lines), Dead Speaker-Name Query Wiring, Redundant `contextSeed`, & Missing Dep (`useLiveVoiceSession.ts:137-3722,2291-2299,2567-2578,3624-3638`):** Remove dead name query wiring & duplicate `contextSeed`, fix dep array, and extract cohesive helpers in Batch 3. *(Batch 2B + 3)*
- **`AUD-111b` [MEDIUM] Duplicate Rescue Requests on `update.closed` in `useConversationSession` (`useConversationSession.ts:955-981`):** Merge drained manual turns before rescuing once (mirroring `update.error`). *(Batch 2B)*
- **`AUD-111c` [MEDIUM] Unbounded In-Memory `turns`, Redundant Mount `localStorage` Write, & God Hook (`useConversationSession.ts:87-1511`):** Cap in-memory `turns` (e.g. 200), skip initial-mount save, decouple persistence from `partnerLanguage`, and extract focused sub-hooks in Batch 3. *(Batch 2B + 3)*
- **`AUD-111d` [MEDIUM] Unguarded `window.matchMedia`, iPad Detection Drift, & Missing `visualViewport` `scroll` Listener (`usePwaViewportHeight.ts:19-26,78`):** Guard `window.matchMedia?.`, reuse `isIPadDevice`, listen to `visualViewport` `scroll`. *(Batch 2B)*
- **`AUD-111e` [MEDIUM] `useWalkieRoom` Initial Slot Race, Permanent Backfill Lockout, Presence Churn, & Stale Listener Closures (`useWalkieRoom.ts:465-822`):** Seed `mySlotRef` from saved slot / wait for resolved slot, mark backfill done only after `Promise.all` succeeds, split presence status from push/heartbeat effect, read `copy`/`uiLocale`/callbacks via refs. *(Batch 2B)*
- **`AUD-111f` [MEDIUM] God Hook `useWalkieRoom.ts` (1,596 lines):** Extract cohesive sub-hooks (`useWalkieAuthProfile`, `useWalkiePresence`, `useWalkieMessages`) in Batch 3. *(Batch 3)*
- **`AUD-111g` [MEDIUM] `clearWalkieRoomMessages` Capped at 100 Individual Deletes & `parseWalkieMessageSnap`/`MemberSnap` Edge Cases (`walkieFirestore.ts:45,139,486-503`):** Paginated `writeBatch` loop (`limit(400)`), `Number.isFinite` on `clientCreatedAtMs`, authoritative `fallbackSlot`, null-db guard. *(Batch 2B)*
- **`AUD-111h` [MEDIUM] `timestampToMs` Masks Missing as `Date.now()` & `detectDeviceUiLocale` Exits Early (`walkieStorage.ts:51-67,110-116`):** Return `0` on missing/invalid timestamp, check `typeof toMillis === 'function'`, fix `en` matching inside loop. *(Batch 2B)*

---

### LOW Severity (41 Findings — Summary Table)

| ID | File(s) | Issue & Fix Summary | Batch |
|---|---|---|---|
| `AUD-112` | `.env.example`, `index.html`, `metadata.json`, `firebase-blueprint.json` | Update stale copy mentioning removed "cultural nuance" / "offline phrasebook", clarify `SONIOX_API_KEY` comment (also used by Face-to-Face live bridge), check unused `camera` frame permission, null-safe `JSON.parse` in `index.html` inline script. | 2A |
| `AUD-113` | `package.json` | Rename boilerplate `"react-example"`, remove unused `autoprefixer` & `esbuild` devDeps, document/clean dep placement without breaking container builds. | 3 |
| `AUD-114` | `vite.config.ts` | Update fallback version `'1.4.0'` → `'1.9.4'`, add manual chunking (`firebase`, `vendor`) to resolve 1.15 MB chunk warning. | 3 |
| `AUD-115` | `src/utils/liveTranslateRouter.ts`, `server/liveBridge.ts:1360` | Unreachable `DualLiveTranslateCoordinator` / `dual-translate` dead code (with inverted echo check & unused `thSpeakerGender`), unanchored `404`/`1007` regexes. Remove dead code & anchor `\b404\b`/`\b1007\b`. | 3 |
| `AUD-116` | `src/sw.ts`, `public/push-sw.js` | Deduplicate ~100 lines of duplicated push/notificationclick logic (single tested helper/shared behavior). | 3 |
| `AUD-117` | `src/App.tsx` | Lazy-load `WalkieRoomScreen` (splitting `qrcode` from main chunk), render `khuu-top-edge-cap` in Live Companion too, fix rapid-click `handleCycleTone`. | 3 |
| `AUD-118` | `src/index.css` | Remove dead `--khuu-safe-bottom` and 5 unused classes (`.no-scrollbar`, `.pt-safe`, `.pb-safe`, `.ios-bottom-bar`, `.px-safe`). | 3 |
| `AUD-119` | `src/main.tsx` | Wrap in `<StrictMode>` and guard `document.getElementById('root')` before `createRoot`. | 2B |
| `AUD-120` | `src/types/translator.ts`, `src/utils/storage.ts` | Remove dead `VoiceEngineMode` type & unused `UserSettings.voiceMode` field (stripping legacy key on load). | 3 |
| `AUD-121` | `src/vite-env.d.ts` | Declare `ImportMetaEnv` for `VITE_ENABLE_LIVE_COMPANION`. | 3 |
| `AUD-122` | `src/components/ErrorBoundary.tsx` | Reset `hasError` in `handleExit` and add `role="alert"`. | 2B |
| `AUD-123` | `src/components/UpdatePromptBanner.tsx` | Use `compareSemver`, enlarge close touch target (`min-h-[36px] min-w-[36px]`), keep live region consistent. | 2B |
| `AUD-124` | `src/components/ui/AlertBanner.tsx` | Render `{message}` in `<div>` instead of `<p>` and enlarge icon dismiss target to `36×36px`. | 2B |
| `AUD-125` | `src/components/ui/ScreenHeader.tsx` | Omit conflicting `aria-label` when visible `backLabel` is present (WCAG 2.5.3 Label in Name). | 2B |
| `AUD-126` | `src/components/ui/SegmentedControl.tsx` | Ignore `onClick` when `selected === true` (prevents redundant Firestore writes / register override flags). | 2B |
| `AUD-127` | `src/components/ui/ToastProvider.tsx`, `src/components/ui/index.ts` | Remove dead `clearToasts`, invoke `onDismiss` on eviction, support `icon` option, prune unused barrel exports. | 3 |
| `AUD-128` | `src/components/FaceToFaceView.tsx` | Read `loadFaceToFacePrefs()` once on mount; key turn-reset effect on `turns[turns.length - 1]?.id`. | 2B |
| `AUD-129` | `src/components/faceToFace/CenterControlSpine.tsx` | Fix inverted `aria-pressed` on Voice toggle, add `aria-pressed` on live mute, remove dead `sm:inline md:hidden`. | 2B |
| `AUD-130` | `src/components/faceToFace/PartnerPane.tsx` | Hoist `isCompactViewport` via `matchMedia` (preventing keyboard-induced modal remount & duplicate resize listeners), hide raw `'(Spoken turn)'` in `previousText`. | 2B |
| `AUD-131` | `src/components/faceToFace/PartnerProfileCard.tsx` | Fix inverted `aria-pressed` on Voice toggle & add lightweight two-tap confirm for memory reset. | 2B |
| `AUD-132` | `src/components/faceToFace/PartnerTurnStage.tsx` | Add `maxLength={2000}` + `Escape` cancel on fix input, deduplicate alternative keys + `aria-label`, align `onSendTextTurn` async type. | 2B |
| `AUD-133` | `src/components/faceToFace/paneCopy.ts` | Localize hardcoded English `sectionAria` / `th.typeAria` and remove dead `langShort` / `interrupt` properties. | 2B |
| `AUD-134` | `src/components/walkie/WalkieMessageFeed.tsx` | Change `h-full` → `min-h-full`, guard `Number.isFinite(ms)` in `formatMsgTime`, add `role="status"` + `aria-hidden`. | 2B |
| `AUD-135` | `src/components/walkie/WalkiePairingScreen.tsx` | Localize `ariaLabel="Interface language"`, fix unassociated `<label>` + `aria-pressed`, add `role="status"` to auth loader, split `busyAction`. | 2B |
| `AUD-136` | `src/components/walkie/WalkieRoomScreen.tsx` | Add 30s online staleness tick while partner online, add `aria-hidden` / `aria-pressed`. | 2B |
| `AUD-137` | `src/features/live-companion/*` | Consolidate duplicated helpers (`resolveTtsModelForLanguage`, `isOptionalSecretConfigured`, `base64ToInt16Array`), prune unused state (`isVoiceDetected`, `nativeSampleRate`, `voiceActive`, `totalFinalizedWords`, unused response fields), lazily create `playbackCtx`, clear HTTPS error when `audioWorklet` unavailable, fix `useAutoCalibration.ts:163` `noImplicitReturns`. | 3 |
| `AUD-138` | `src/features/live-companion/ui/CalibrationStatusPopover.tsx` | Switch `mousedown` → `pointerdown` for iOS outside-tap dismiss and wire `onDismissCalibrationError`. | 2B |
| `AUD-139` | `src/features/live-companion/ui/QuickInterjectBar.tsx` | Distinguish `'reconnecting'` label, add `aria-label="Cancel connection"`, hide audio meter before `'live'`. | 2B |
| `AUD-140` | `src/hooks/useAppThemeAndViewport.ts` | Split `saveUserSettings` into `useEffect([settings])` skipping initial mount so mode switching doesn't write `localStorage`. | 2B |
| `AUD-141` | `src/hooks/useAppUpdater.ts` | Prune unused `checkForUpdates`/`isChecking`/`lastCheckedAt`/`checkError` state to eliminate unnecessary mount re-render. | 3 |
| `AUD-142` | `src/hooks/walkie/useWalkiePush.ts` | Report `retry.error` instead of stale pre-retry `sendResult.error`; remove unused `setNotifFeedback`. | 2B |
| `AUD-143` | `src/hooks/walkie/useWalkieVoice.ts` | Fall back to audio on `translateText` rescue error, pass `ambientNoisy`, add Estonian & granular mic error copy. | 2B |
| `AUD-144` | `src/utils/api.ts` | Add optional `signal?: AbortSignal` to `submitVoiceTurn`/`enrichLiveTurnPhonetics`/`extractSpeakerInsights` and validate audio `mimeType` pattern. | 2A |
| `AUD-145` | `src/utils/{appVersion,audioCodec,audioFilterLogic,echoShieldLogic,faceToFaceLogic,toastLogic,translationLogic,translationPrompts,walkieLocalization,walkieLogic}.ts` | SemVer prerelease precedence; `NaN` guards across audio/faceToFace/walkie helpers; sample-rate-scaled DC pole; remove dead exports (`formatBuildLabel`, `createSilencePcm16Base64`, `resampleFloat32`, redundant `modelRespondingCapMs` branch); `Array.isArray` check & Estonian polite cue in `translationPrompts`; fix misleading English `partnerOffline: 'App closed · Push ready'`; deterministic code-point sort & rejection sampling in `walkieLogic`. | 2A / 3 |
| `AUD-146` | `src/utils/{liveHealthMonitor,liveProtocolLogic,liveSpeechGate,liveTurnBuffer,manualTurnResilience,requestResilience,sonioxDuplexLogic,sonioxLiveLogic,speakerMemoryLogic}.ts` | Fix `createSilencePcmBase64` odd-byte & browser compat, fractional `turnId`, prompt-newline stripping in `sanitizeSessionInitFrame`, `LiveSpeechGate` `consecutiveSoftFrames` reset on playback onset, `SpokenOutputEchoTracker` reflow/prune & `Sequencer.advance` re-entrancy, `sonioxDuplexLogic` quoted-word/Estonian/post-`<end>` lane reset, dead `buildSonioxToneUpdateCue`/`THAI_TERMINAL_PARTICLE_RE`/query serializers, `LiveTurnBuffer` non-finite `turnId` & `interruptTurn`, `BoundedManualPcmBuffer` `NaN`/zero guards, `requestResilience` `timeoutMs` clamping / `AbortError` / `BoundedLruCache` / `unknown` type, `speakerMemoryLogic` `id` bounds & fresh-array factory & punctuation-only correction filter. | 2A / 3 |
| `AUD-147` | Test suites (Groups B, F, G) | Add missing unit/integration tests for server routes & bridges, `api.ts`, `storage.ts`, `pushNotifications.ts`, `walkieStorage.ts`, and hooks state machines; fix tautological assertions (`audioFilterLogic.test.ts:228`, `audioPlaybackLogic.test.ts:62`, `translationLogic.test.ts:547`). | 4 |
| `AUD-148` | Test suites (Groups E, H) | Add regression tests for all Group E & H bugs (`fetchWithTimeout`, `SlidingWindowRateLimiter` LRU, `isAllowedWebSocketOrigin`, `<thought>` block stripping, numeric utterances, leading `<end>`, whitespace echo poison, polite Thai questions, `groupSonioxTokensBySpeaker` non-final translations, `calibrationLogic`, `GeminiLiveClient`, `SonioxAdapter`, `useRollingGist`). | 4 |

---

## Phase 2: Dependency-Ordered Implementation Plan

Execution will proceed strictly batch-by-batch, with reproducing tests written before bug fixes where practical, and full verification (`npm run lint`, `npx eslint .`, `npm run build`, `npm test`, and runtime smoke checks) passing 100% green after EVERY sub-batch.

### Batch 1 — Critical & High Bugs + Security Fixes
1. **Batch 1A — Security, Service Worker, Server Hardening & Boundary Validation**
   - `AUD-007`, `AUD-008`, `AUD-068` (SW open redirect, null JSON, iPadOS/Safari push, `skipWaiting` prompt mode, `appVersion.ts` monotonic builds, `useAppUpdater` dismissed key & reload guard).
   - `AUD-009`, `AUD-058h`, `AUD-058i` (`resolveTrustedClientIp` with `trustProxy` shared across `apiRoutes.ts`, `liveBridge.ts`, `liveCompanion.ts`; `SlidingWindowRateLimiter` LRU fix; `isAllowedWebSocketOrigin` port/https/slash fixes).
   - `AUD-010` (`POST /api/push/send` rate-limiting + optional/enforced Firebase Auth JWT check, `isAllowedPushEndpoint` control-char/host hardening, normalized URL forwarding).
   - `AUD-011` (`server.ts`, `devViteShim.ts`, `apiRoutes.ts`, `geminiClient.ts`, `liveCompanion.ts`, `translationPrompts.ts` — security headers, middleware order, `/api/*` 404 JSON, scoped 15 MB body limit, input/state sanitizers, safe 500 errors, client abort propagation).
   - `AUD-012`, `AUD-013`, `AUD-015`, `AUD-016`, `AUD-062b` (`firebase.ts` PII strip & remove `testConnection()`, `api.ts` JSON/schema guards, `storage.ts` `loadUserSettings` schema validation + `faceToFaceLogic.ts` switch defaults).
2. **Batch 1B — Critical & High Live Voice, Audio DSP, Soniox & Translation Fixes**
   - `AUD-001` (`useLiveVoiceSession.ts` manual finish duplicate `turnComplete` / duplicate rescue).
   - `AUD-002`, `AUD-003`, `AUD-004`, `AUD-005`, `AUD-006`, `AUD-036`, `AUD-036b`, `AUD-036c`, `AUD-041c`, `AUD-043` (Live Companion critical mic-stop on terminal WS failure, AudioWorklet denoiser & anti-aliased resampler, Soniox non-final translation filtering, `/gate`+`/gist` stampede & `speakQuickReply` AbortError lock, `GeminiLiveClient` rollover/ordering/token churn, `SonioxAdapter` & `GeminiTranscribeAdapter` fixes).
   - `AUD-018`, `AUD-019`, `AUD-019b`, `AUD-019c`, `AUD-020`, `AUD-021`, `AUD-022`, `AUD-023`, `AUD-024`, `AUD-025`, `AUD-026`, `AUD-028`, `AUD-029` (VAD stationary-noise latch, `sonioxLiveBridge`/`sonioxLiveLogic`/`sonioxDuplexLogic` fixes, `liveBridge` mute/early-frame/auth-retry fixes, `geminiControlPlane` `v1alpha` fallback, `translationService` `auto` corrections/Estonian/abort, `micCaptureNode` leak, `useAudioPlayback` background race, `useLiveVoiceSession` reconnect watchdog & suspended iOS recovery, `useConversationSession` rescue/edit races).
3. **Batch 1C — High Walkie-Talkie, Live Companion State & Core UI Fixes**
   - `AUD-030`, `AUD-031`, `AUD-032`, `AUD-033`, `AUD-033b`, `AUD-033c`, `AUD-034`, `AUD-034b`, `AUD-035` (Walkie cross-room privacy leak, `myMemberExistsRef`/`handleSignOut`/`handleLeaveRoom`, rescued TTS lang, `useWalkiePush`/`pushNotifications` errors & VAPID rotation, `useWalkieVoice` state machine, `upsertWalkieMemberDoc` push wipe, Firestore rules collision/room-full/slot).
   - `AUD-037`, `AUD-038`, `AUD-039`, `AUD-040`, `AUD-041`, `AUD-041b`, `AUD-042`, `AUD-042b` (Live Companion interim transcription, `useAudioPipeline` races/Single Noise Suppressor/WakeLock, `'auto'` TTS trap, manual register override, Stage 3 150-entry/clock-skew, Wipe cleanup, consent notice, config/sound updates).
   - `AUD-014`, `AUD-044`, `AUD-045`, `AUD-046`, `AUD-047`, `AUD-048`, `AUD-049`, `AUD-050`, `AUD-050b`, `AUD-050c`, `AUD-050d` (Tailwind v4 `@layer` `.thai-text`/safe-area fix, keyed `<PartnerPane>`, `CenterControlSpine` mobile overflow, `PartnerBottomDock` typing/mic events, 180° rotated scroll container, `WalkieComposerDock` PTT a11y/pointer capture/cancel, `WalkieMessageFeed` `<form>`/double-submit, Walkie Estonian switcher, 80-message auto-scroll, `showShareModal` errors/reset).

### Batch 2 — Medium & Low Bugs, Edge Cases, Resource Leaks, Error Handling & A11y
1. **Batch 2A — Tooling Config, Server & Utility Edge Cases**
   - `AUD-051`–`AUD-058`, `AUD-058b`–`AUD-058k`, `AUD-060`–`AUD-064e`, `AUD-112`, `AUD-144`–`AUD-146` (`.gitignore`/`eslint.config.js`/`tsconfig.json`, `firestore.rules`, Vite shutdown, release cache, `process.cwd()` fixes, WAV parser, frame-scaled DSP alphas, `faceToFaceLogic`, `pushNotifications` concurrency/timers, `toastLogic` self-eviction, `viewportLayout` landscape keyboard, `walkieLogic` deep-link/Estonian/error formatting, live/soniox/resilience/speakerMemory edge cases).
2. **Batch 2B — Frontend Overlays, Hooks, Live Companion & UI Polish/A11y**
   - `AUD-065`, `AUD-066`, `AUD-070`–`AUD-098`, `AUD-100`–`AUD-111h`, `AUD-119`, `AUD-122`–`AUD-126`, `AUD-128`–`AUD-136`, `AUD-138`–`AUD-143` (overlays z-index/ModalOverlay focus trap & iOS keyboard height, `SegmentedControl` WAI-ARIA tablist & no-op click guard, `ToastProvider`, WakeLock cleanup, `useAudioPlayback` watchdog, `useLiveVoiceSession` `goAway`/mute/pruning, `useConversationSession` closed rescue/cap, `usePwaViewportHeight`, `useWalkieRoom` slot/backfill/presence/closures, `clearWalkieRoomMessages` batched pagination, `walkieStorage`, Live Companion medium/low fixes, Face-to-Face & Walkie UI medium/low polish & localization).

### Batch 3 — Type Hardening, Performance Fixes & Structural Refactoring
1. **Performance & Bundle Splitting:** `AUD-017`, `AUD-059` (`Buffer`-first shared base64 codec + single-pass WAV assembly), `AUD-067`, `AUD-099` (decouple high-frequency `audioLevel` from command memos + memoize `SplitTranscriptPane`/`GlanceableGistCard`), `AUD-114`, `AUD-117` (lazy-load `WalkieRoomScreen` + Vite chunk splitting to clear 1.15 MB chunk warning).
2. **Dead Code Removal & Deduplication:** `AUD-027` (`useTurnRecorder`), `AUD-113` (`autoprefixer`/`esbuild`), `AUD-115` (`DualLiveTranslateCoordinator`), `AUD-116` (SW push deduplication), `AUD-118`, `AUD-120`, `AUD-127`, `AUD-137`, `AUD-141`, shared Thai/TTS-model/server-IP helpers.
3. **Type Hardening & God-Hook Decomposition:** Enable `"strict": true` & `"noImplicitReturns": true` in `tsconfig.json`, fix `AUD-069` (`firebase.ts` nullable types) & `AUD-121` (`vite-env.d.ts`), and extract cohesive modules from `useLiveVoiceSession.ts`, `useWalkieRoom.ts`, and `useConversationSession.ts` (`AUD-111`, `AUD-111c`, `AUD-111f`).

### Batch 4 — Test Suite Strengthening
- `AUD-147`, `AUD-148`: Add comprehensive regression tests for every bug fixed in Batches 1–2, fix weak/tautological existing tests, and add integration/state-machine tests covering server Express routes, WebSocket bridges, `api.ts`, `storage.ts`, `pushNotifications.ts`, Live Companion engines/hooks, and Walkie/Conversation core state transitions.

---

## Decisions to Confirm Before Phase 3 (Optional Overrides)

1. **`POST /api/push/send` Authentication (`AUD-010`):** Plan adds strict per-IP + per-endpoint rate limiting + strict endpoint normalization **and** verifies the caller's Firebase Auth ID token (RS256 signature verified against Google's public SecureToken JWKS for `firebase-applet-config.json`'s `projectId`, requiring zero new env secrets — client sends `Authorization: Bearer <idToken>` from `auth.currentUser.getIdToken()`). Confirm this is desired, or prefer rate-limiting only.
2. **Dead Code Removal (`AUD-027` `useTurnRecorder.ts` & `AUD-115` `DualLiveTranslateCoordinator`):** Both are completely unreachable in production today (~900 lines). Plan removes them in Batch 3 unless you want either preserved for future re-enabling.
3. **Git-Tracked `dev-dist/` (`AUD-051`):** Plan adds `dev-dist/` to `.gitignore`, `eslint.config.js`, and `tsconfig.json` and removes the 3 stale generated files from the working tree (unstaged) so `npx eslint .` exits 0 cleanly.
4. **Live Companion Privacy Notice (`AUD-042`):** Plan keeps `Start` 1-tap while leaving the bystander privacy disclosure visible until explicitly acknowledged with "Understood" (rather than auto-dismissing it on Start). Let me know if you prefer blocking Start until "Understood" is clicked.


---

## Phase 3: Incremental Execution & Verification Log

### Batch 1A — Security, Service Worker, Server Hardening & Boundary Validation — COMPLETED & VERIFIED
- **Findings Resolved:** `AUD-007`, `AUD-008`, `AUD-009`, `AUD-010`, `AUD-011`, `AUD-012`, `AUD-013`, `AUD-015`, `AUD-016`, `AUD-021`, `AUD-034b`, `AUD-035` (Firestore layer), `AUD-053`, `AUD-054`, `AUD-056`, `AUD-058h`, `AUD-058i`, `AUD-062b`, `AUD-068`, `AUD-069`, `AUD-070`, `AUD-111g`, `AUD-144`.
- **Key Changes:** Added [httpSecurity.ts](file:///home/stenml/code/thaitalk/server/httpSecurity.ts) (RS256 Firebase ID token verification via SecureToken certs, shared trusted IP extraction, security headers middleware, abort-controller helper) + [httpSecurity.test.ts](file:///home/stenml/code/thaitalk/server/httpSecurity.test.ts); hardened `server.ts`, `apiRoutes.ts`, `liveBridge.ts`, `liveCompanion.ts`, `pushService.ts`, `geminiClient.ts`, `geminiControlPlane.ts`, `src/sw.ts`, `public/push-sw.js`, `vite.config.ts`, `useAppUpdater.ts`, `appVersion.ts`, `requestResilience.ts`, `walkieLogic.ts`, `translationPrompts.ts`, `storage.ts`, `faceToFaceLogic.ts`, `api.ts`, `firebase.ts`, and `walkieFirestore.ts`.
- **Verification Proof:** `npm run lint` (0 errors), `npx tsc -p tsconfig.json --noEmit --strict` (0 errors), `npm test` (248/248 passed), `npm run build` (clean), Node 24 direct TS import (`NODE_24_OK`).

### Batch 1B — Critical & High Live Voice, Audio DSP, Soniox & Translation Fixes — COMPLETED & VERIFIED
- **Findings Resolved:** `AUD-001`, `AUD-002`, `AUD-003`, `AUD-004`, `AUD-005`, `AUD-006`, `AUD-018`, `AUD-019`, `AUD-019b`, `AUD-019c`, `AUD-020`, `AUD-022`, `AUD-023`, `AUD-024`, `AUD-025`, `AUD-026`, `AUD-028`, `AUD-029`, `AUD-036`, `AUD-036b`, `AUD-036c`, `AUD-037`, `AUD-041c`, `AUD-043`, `AUD-055`, `AUD-057`, `AUD-058`, `AUD-058b`, `AUD-058f`, `AUD-058j`, `AUD-058k`, `AUD-061`, `AUD-096`, `AUD-096b`, `AUD-098` (`useRollingGist`/`GeminiLiveClient`), `AUD-101`, `AUD-102`, `AUD-107`, `AUD-108`, `AUD-109`.
- **Key Changes:** Fixed manual finish duplicate `turnComplete`/rescue (`useLiveVoiceSession.ts`), AudioWorklet HPF/noise-floor freeze & anti-aliased cross-quantum resampler (`pcmWorklet.ts`), Soniox non-final translation & `<end>`/`<fin>` filtering + source language preservation (`companionLogic.ts`), `/gate`+`/gist` stampede & `speakQuickReply` AbortError lock (`useRollingGist.ts`), `GeminiLiveClient` rollover socket ownership/sync ArrayBuffer decode/120s standby lead (`geminiLiveClient.ts`), `SonioxAdapter` & `GeminiTranscribeAdapter` error/rebias/buffering fixes (`hybridAsrAdapter.ts`), mic teardown on terminal WS failure (`useLiveCompanionSession.ts`), `sonioxLiveLogic.ts`/`sonioxDuplexLogic.ts`/`sonioxLiveBridge.ts`/`liveBridge.ts`/`translationService.ts`, `micCaptureNode.ts`, `useAudioPlayback.ts`, `audioFilterLogic.ts`, `liveHealthMonitor.ts`, and `useConversationSession.ts`.
- **Verification Proof:** `npm run lint` (0 errors), `npx tsc -p tsconfig.json --noEmit --strict` (0 errors), `npm test` (**256/256 passed**, +11 regression tests), `npm run build` (clean), Node 24 direct TS import (`NODE_24_OK`).

### Batch 1C — High Walkie-Talkie, Live Companion State & Core UI Fixes — COMPLETED & VERIFIED
- **Findings Resolved:** `AUD-014`, `AUD-030`, `AUD-031`, `AUD-032`, `AUD-033`, `AUD-033b`, `AUD-033c`, `AUD-034`, `AUD-035`, `AUD-038`, `AUD-039`, `AUD-040`, `AUD-041`, `AUD-041b`, `AUD-042`, `AUD-042b`, `AUD-044`, `AUD-045`, `AUD-046`, `AUD-047`, `AUD-048`, `AUD-049`, `AUD-050`, `AUD-050b`, `AUD-050c`, `AUD-050d`, `AUD-063`, `AUD-063b`, `AUD-063c`, `AUD-064c`, `AUD-064d`, `AUD-064e`, `AUD-077`, `AUD-081`, `AUD-082`, `AUD-085`, `AUD-089`, `AUD-090`, `AUD-090b`, `AUD-091`, `AUD-092`, `AUD-093`, `AUD-094`, `AUD-095`, `AUD-097`, `AUD-103`, `AUD-104`, `AUD-105`, `AUD-111e`, `AUD-118`, `AUD-125`, `AUD-128`, `AUD-129`, `AUD-134`, `AUD-135`, `AUD-136`, `AUD-142`, `AUD-143`.
- **Key Changes:** Fixed Walkie cross-room privacy leak, `myMemberExistsRef`/`handleSignOut`/`handleLeaveRoom`, rescued TTS language, `useWalkiePush`/`pushNotifications` error/re-entrancy/VAPID-rotation/concurrency, `useWalkieVoice` state machine, 3rd-device slot guard (`walkieLogic.ts`), `useAudioPipeline` concurrent capture & Single Noise Suppressor live toggle, `useAutoCalibration` Stage 1/3 & `noImplicitReturns`, `useLiveCompanionSession` non-blocking privacy banner & wipe cleanup, `GlanceableGistCard`/`geminiControlPlane` `suggestedReplyLanguageCode` & manual register priority, Tailwind v4 `@utility thai-text` & `@layer utilities` safe-area classes, keyed `<PartnerPane>`, 180° rotated scroll container, `CenterControlSpine` narrow-phone layout, `PartnerBottomDock` mic/typing a11y, `WalkieComposerDock` PTT pointer capture & keyboard/AT, `WalkieMessageFeed` `<form>`/saving guard, Walkie 3-language switcher, 80-message scroll, and `WalkieShareModal` inline errors/guards.
- **Verification Proof:** `npm run lint` (0 errors), `npx tsc -p tsconfig.json --noEmit --strict --noImplicitReturns` (0 errors), `npm test` (**258/258 passed**), `npm run build` (clean), Node 24 direct TS import (`NODE_24_OK`).


### Batch 2A — Tooling Config, Firestore Rules, Server & Utility Edge Cases — COMPLETED & VERIFIED
- **Findings Resolved:** `AUD-017`, `AUD-051`, `AUD-052`, `AUD-058c`, `AUD-058d`, `AUD-058e`, `AUD-058g`, `AUD-059`, `AUD-060`, `AUD-062`, `AUD-062c`, `AUD-064`, `AUD-064b`, `AUD-080`, `AUD-110`, `AUD-112`, `AUD-145` (edge cases), `AUD-146` (edge cases).
- **Key Changes:** Ignored & removed stale `dev-dist/` (`eslint.config.js`, `.gitignore`, `tsconfig.json`), enabled `"strict": true` and `"noImplicitReturns": true` in `tsconfig.json`, expanded `npm test` to run `server/**/*.test.ts`; hardened `firestore.rules` (member-owned deviceId/sender guards, `isValidRoomCode` on message list, `exists()` before `getParentRoom()`); updated `index.html`/`.env.example`/`metadata.json`; upgraded `audioCodec.ts` & `audioPlaybackLogic.ts` with `Buffer`-first base64 helpers, single-pass WAV assembly, and strict RIFF/fmt/data validation; hardened `liveProtocolLogic.ts`, `liveTranscriptLogic.ts` (`<thought>` block stripping & numeric utterance guard), `liveTurnBuffer.ts` + `useLiveVoiceSession.ts` (`pruneStaleTurnIds` cleanup & audio chunk map cap), `toastLogic.ts`, `viewportLayout.ts`, `faceToFaceLogic.ts` + `FaceToFaceView.tsx` + `CenterControlSpine.tsx` (Estonian spine secondary labels & localized Companion button), `walkieLocalization.ts`, `liveSpeechGate.ts`, `manualTurnResilience.ts`, `speakerMemoryLogic.ts`, `audioFilterLogic.ts` (sample-rate-scaled DC pole + single-pass metrics), `sonioxDuplexLogic.ts`, and `walkieLogic.ts` (rejection sampling & deterministic sort).
- **Verification Proof:** `npm run lint` (strict + noImplicitReturns: 0 errors), `npx eslint .` (0 errors, 0 warnings), `npm test` (**258/258 passed**), `npm run build` (clean), Node 24 direct TS import (`NODE_24_OK`).


### Batch 2B — Frontend Overlays, Hooks, Live Companion & UI Polish/A11y — COMPLETED & VERIFIED
- **Findings Resolved:** `AUD-065`, `AUD-066`, `AUD-071`, `AUD-072`, `AUD-073`, `AUD-074`, `AUD-075`, `AUD-076`, `AUD-078`, `AUD-079`, `AUD-084`, `AUD-086`, `AUD-087`, `AUD-088`, `AUD-100`, `AUD-100b`, `AUD-106`, `AUD-111b`, `AUD-111c` (cap & mount persistence), `AUD-111d`, `AUD-111h`, `AUD-119`, `AUD-122`, `AUD-123`, `AUD-124`, `AUD-126`, `AUD-127` (`ToastProvider`), `AUD-130`, `AUD-131`, `AUD-132`, `AUD-133`, `AUD-138`, `AUD-139`, `AUD-140`.
- **Key Changes:** Wrapped app root in `<StrictMode>` with `#root` guard (`main.tsx`); separated Walkie vs Live Companion back handlers with `{ skipOnlineStatus: true }` & audio stop, retryable `React.lazy`, top-edge cap, and ref-safe `handleCycleTone` (`App.tsx`); hardened `ErrorBoundary` (`unknown` errors, `onRetry`, no pre-reload state reset, `role="alert"`); standardized overlay z-index hierarchy (`banners z-40`, `modals z-[60]`, `toasts z-[70]`), focus trap/restoration + IME Escape + backdrop drag-guard + `--khuu-app-height` in `ModalOverlay`; added WAI-ARIA `tablist` roving `tabIndex`/arrow-key navigation & no-op click guard in `SegmentedControl`; fixed `AlertBanner` AA contrast & default `AlertTriangle` icon + custom `WifiOff` in `OfflineIndicator`; fixed `ToastProvider`/`useSyncedToast` persistent live regions, eviction callbacks, and resurrection guard; fixed Screen Wake Lock unmount & replay/text-turn release (`audioUtils.ts`, `useLiveVoiceSession.ts`, `useVoiceRecorder.ts`, `useConversationSession.ts`); merged drained manual turns on `update.closed`, capped in-memory turns at 200, and skipped mount `localStorage` writes; fixed `usePwaViewportHeight`, `useAppThemeAndViewport`, and `walkieStorage.ts`; polished Face-to-Face (`paneCopy`, `PartnerPane`, `PartnerProfileCard`, `PartnerStatusActions`, `PartnerTurnStage`) and Live Companion (`SplitTranscriptPane`, `ContextDrawer`, `CalibrationStatusPopover`, `QuickInterjectBar`).
- **Verification Proof:** `npm run lint` (strict + noImplicitReturns: 0 errors), `npx eslint .` (0 errors, 0 warnings), `npm test` (**258/258 passed**), `npm run build` (clean), Node 24 direct TS import (`NODE_24_OK`).


### Batch 3 — Performance, Bundle Splitting, Type Hardening & Dead Code Removal — COMPLETED & VERIFIED
- **Findings Resolved:** `AUD-027`, `AUD-067`, `AUD-099`, `AUD-111` (dead query wiring & duplicate `contextSeed`), `AUD-113`, `AUD-114`, `AUD-115`, `AUD-116`, `AUD-117`, `AUD-120`, `AUD-121`, `AUD-137`, `AUD-141`, `AUD-145` (redundant `echoShieldLogic` branch).
- **Key Changes:** Replaced `__dirname` with `import.meta.dirname` and added Rolldown chunk grouping in `vite.config.ts` (eliminated both the Vite native-config warning and the >500 kB chunk warning; main `index.js` dropped from **1,179.82 kB → 307.45 kB**); lazy-loaded `WalkieRoomScreen` with retryable `ErrorBoundary` and destructured stable callbacks in `App.tsx` so 18Hz `audioLevel` updates don't invalidate callbacks; wrapped `SplitTranscriptPane` and `GlanceableGistCard` in `React.memo` with shared `Intl.DateTimeFormat`; deleted dead `src/hooks/audio/useTurnRecorder.ts` and removed unreachable `DualLiveTranslateCoordinator` / `dual-translate` code (~450 lines removed across `liveTranslateRouter.ts` & `liveBridge.ts`) plus anchored `\b404\b`/`\b1007\b` regexes; removed dead `VoiceEngineMode`/`voiceMode` (`translator.ts`, `storage.ts`), unused `autoprefixer`/`esbuild` devDeps (`package.json`, renamed `"khuu"`), unused `useAppUpdater` polling state, dead `useAudioPipeline`/`useAutoCalibration` state (lazy `playbackCtx` + HTTPS `audioWorklet` guard), and redundant `contextSeed`/name-query wiring in `useLiveVoiceSession.ts`; declared `ImportMetaEnv` in `src/vite-env.d.ts`; deduplicated TTS model resolution (`companionLogic.ts` → `resolveNativeTtsModel`), base64 helpers (`pcmWorklet.ts` → `audioCodec.ts`), and extracted testable `src/utils/swPushLogic.ts` imported by `src/sw.ts`.
- **Verification Proof:** `npm run lint` (strict + noImplicitReturns: 0 errors), `npx eslint .` (0 errors, 0 warnings), `npm test` (**254/254 passed**; 4 obsolete `DualLiveTranslateCoordinator` tests removed), `npm run build` (**0 warnings**, largest app chunk 307 kB), Node 24 direct TS import (`NODE_24_OK`).


### Batch 4 — Test Suite Strengthening (COMPLETED & VERIFIED)
- **Tautological Test Fixes:**
  - `src/utils/audioFilterLogic.test.ts`: replaced weak/tautological assertions with deterministic speech-vs-noise/DC-offset/clipping verification.
  - `src/utils/audioPlaybackLogic.test.ts`: replaced loose checks with exact WAV header/RIFF validation, corrupt base64 rejection, and sample-accurate RMS checks.
  - `src/utils/translationLogic.test.ts`: replaced tautological checks with concrete prompt/sanitizer/fallback assertions.
- **5 New Test Suites Added:**
  - `server/apiRoutes.test.ts`: live Express integration tests covering security headers, `/api/health`, `/api/version`, JSON 404 on unknown `/api/*`, Firebase Bearer 401 enforcement on `POST /api/push/send`, input boundary 400s on `/api/translate`, `/api/tts`, `/api/voice-turn`, and Live Companion `/health`, `/gate`, `/gist`, `/nuance`, `/calibrate`, `/tts`, `/token/asr`.
  - `src/utils/swPushLogic.test.ts`: service worker push payload parsing, relative-URL normalization, open-redirect blocking, and room deep-link resolution.
  - `src/utils/storage.test.ts`: localStorage persistence, schema corruption fallback, quota-exceeded safety, and legacy field migration.
  - `src/hooks/walkie/walkieStorage.test.ts`: walkie room/device persistence, malformed JSON recovery, and multi-room isolation.
  - `src/utils/api.test.ts`: client API fetch wrapper schema validation, error mapping, AbortSignal propagation, and audio mime sanitization.
- **Expanded Regression Tests:**
  - `toastLogic.test.ts`, `viewportLayout.test.ts`, `audioCodec.test.ts`, `liveProtocolLogic.test.ts`, `liveTurnBuffer.test.ts`, `faceToFaceLogic.test.ts`, `liveSpeechGate.test.ts`, `manualTurnResilience.test.ts`, `speakerMemoryLogic.test.ts`, `sonioxDuplexLogic.test.ts` (including `SpokenAudioTurnSequencer` re-entrant `complete()` drain safety).
- **2 Real Bugs Surfaced & Fixed by Batch 4 Tests:**
  1. `src/utils/audioCodec.ts`: `decodeBase64ToBytes` now validates `/^[A-Za-z0-9+/]*={0,2}$/` and `length % 4 === 0` before calling Node `Buffer.from`, matching browser `atob` rejection of malformed base64.
  2. `src/firebase.ts`: guarded `import.meta.glob` with `typeof import.meta.glob === 'function'` so modules transitively importing `firebase.ts` can run cleanly under Node `tsx --test`.
- **Verification Proof:** `npm run lint` (strict + noImplicitReturns: 0 errors), `npx eslint .` (0 errors, 0 warnings), `npm test` (**279/279 passed**; +38 net new tests over baseline), `npm run build` (**0 chunk/config warnings**, main bundle `307.56 kB`), Node 24 direct TS import (`NODE_24_OK`).


---

## Phase 4: Adversarial Second Pass (Self-Audit)

### Adversarial Checks Executed
1. **Vite Production Bundle Transform Audit (`src/firebase.ts`):**
   - **CRITICAL Regression Caught & Fixed:** Inspected emitted `dist/assets/index-*.js` and discovered that `typeof import.meta.glob === 'function' ? import.meta.glob(...) : {}` left `typeof import.meta.glob === "function"` in the production bundle (which evaluates to `false` at runtime in browsers because `import.meta.glob` is a Vite compile-time macro, NOT a runtime function — silently disabling Firebase in production!).
   - **Fix:** Replaced with `try { configModules = import.meta.glob(...); } catch { configModules = {}; }`. Verified emitted `dist/assets/index-*.js` contains zero `import.meta.glob` references and resolves directly to `Object.assign({"../firebase-applet-config.json": ...})` while still falling back cleanly under Node `tsx --test`.
2. **Hygiene & Rule #4 Diff Scan (across all 130 changed files):**
   - Zero `@ts-ignore`, `@ts-expect-error`, `eslint-disable`, `: any`, or `as any` added in `src/` or `server/`.
   - Zero orphaned references to removed symbols (`useTurnRecorder`, `DualLiveTranslateCoordinator`, `dual-translate`, `VoiceEngineMode`, `voiceMode` except explicit legacy-field migration test in `src/utils/storage.test.ts`).
   - Zero temporary files or `.vapid-keys.json` in repo root.
   - All changes left unstaged (zero git commits created).
3. **Cross-Boundary Contract Review:**
   - Verified every Firestore write in `src/hooks/walkie/walkieFirestore.ts` against hardened `firestore.rules` (Action 1/Action 2 room updates, `creatorDeviceId`/`partnerDeviceId` ownership, `lastMessageSenderUid`, message correction fields, single-account two-device compatibility).
   - Verified `src/App.tsx` lazy-component retry boundary (`useState(() => lazy(...))` only swaps on explicit `ErrorBoundary` Retry click; no remounts during normal renders).
4. **Live Production Server End-to-End Runtime Probes (`NODE_ENV=production PORT=3198 node server.ts`):**
   - Verified 13 live HTTP + WebSocket probes against the running Node 24 production server:
     - `GET /api/health` → `200`, `{ ok: true }`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`, `Referrer-Policy: strict-origin-when-cross-origin`, no `X-Powered-By`.
     - `GET /api/version` → `200`, `Cache-Control` includes `no-store`, `version: "1.9.4"`, production `buildId`.
     - `GET /api/live-companion/health` → `200`, `{ ok: true }`.
     - `GET /api/does-not-exist` → `404` JSON `{ error: "API route not found." }`.
     - `POST /api/translate` malformed JSON → `400` JSON; >512 KB payload → `413` JSON.
     - `POST /api/push/send` without Bearer token → `401` JSON.
     - `GET /` & `GET /some/deep/path` → `200` SPA `index.html`.
     - `GET /sw.js` → `200` built Workbox SW with `no-cache`/`no-store` headers; `GET /manifest.json` → `200` valid JSON.
     - `WS /ws/live-translate` with cross-origin `Origin: https://evil.example.com` → `403 Forbidden`; with same-origin `Origin: http://127.0.0.1:3198` → `101 Switching Protocols` + clean teardown, zero server stderr errors.

### Final Verification Suite (Post-Phase 4)
- `npm run lint` (`tsc --noEmit` with `strict: true`, `noImplicitReturns: true`): **PASS (0 errors)**
- `npx eslint .`: **PASS (0 errors, 0 warnings)**
- `npm test` (`tsx --test "src/**/*.test.ts" "server/**/*.test.ts"`): **PASS (279/279 tests, 0 failures)**
- `npm run build` (`vite build` + Workbox `injectManifest` SW): **PASS (0 chunk/config warnings; main `index.js` 307.55 kB)**
- Node 24 direct TS server imports: **PASS (`NODE_24_OK`)**
