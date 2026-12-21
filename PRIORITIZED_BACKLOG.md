# Prioritized Backlog — Verified Wrap-Up Triage

- **Current base verified:** `main` @ `91b14b4` (`chore(release): v1.9.74`)
- **Prior base:** `f04dfd2` (`v1.9.69`) — prior triage preserved under `audits/_collected/audit/triage/`
- **Re-verification evidence (read-only, current main):** `audits/_verification/current-main/{concurrency-lifecycle,error-api,security,build-ci,perf-deadcode-fuzz,ui-a11y}.md`
- **Source reports:** `audits/_collected/audit/*/worktree/audits/*.md`, `audits/_collected/perf/micro-benchmarks/audits/perf-baseline.md`, `audits/_collected/audit/deep-fuzz-soak/audits/fuzz-findings.md`, `audits/_collected/integration/audit-fixes/audits/MERGE_REPORT.md`, `audits/_collected/local/audits/HARVEST_REPORT.md`
- **Canonical IDs:** prior triage IDs are retained as canonical IDs (`C01`–`C27`, `CML-01`–`CML-32`, `A01`–`A12`, `SP-01`–`SP-13`, `SUP-01`–`SUP-09`, `SIG-01`–`SIG-04`, `BLD-01`, `CMP-02`, `REL-01`/`REL-03`, `SUI SP-01`–`SP-10`, `DC-*`, `V01`–`V20`, `BUG-*`, `CR-*`); each row lists source reports and current evidence.
- **Environment:** Linux Fedora x86_64, Swift 6.4.3, Node v24.15.0, Python 3.15.2; **no Xcode/iOS SDK/Simulator** (SwiftUI/iOS app & `KhuuTests` cannot compile/run here; `swiftc -parse` only). `backend/node_modules` absent; `shellcheck` absent. KhuuCore `swift test --package-path Packages/KhuuCore` runs (159 tests on main; 171 with DeepFuzz smoke). Backend pure-TS tests can run with `node --experimental-strip-types --test` where dependencies are not required; Python contract checks and `bash -n` run.

## Verification snapshot (current main)

| Domain | Still verified / partial open | Fixed on main | Rejected / no longer valid |
|---|---:|---|---|
| Concurrency/memory/lifecycle (44 IDs + fuzz) | 32 still + 6 partial (C01,C05,C11,CML-02,CML-06,CML-07) | CML-03, CML-09, CML-10, CML-13, CML-17; BUG-001/004/005/006 fixed contextually | SP-11 rejected (background trigger already cancelled; residual `.inactive` is CML-05); source C-04 unreachable |
| Error UX/API (38 IDs) | 33 still + 5 partial (C17,C22,C25,A02,A11) | none complete; fixed subclaims listed below | prior speculative claims remain rejected |
| Security/privacy/backend (17 IDs) | 12 still + 5 partial (SP-01,05,06,13,REL-01) | 0 complete | 0 |
| Build/CI/release (17 IDs) | 9 still + 3 partial (SUP-06,SUP-09,REL-01) + 3 human (REL-03,SIG-01,SIG-04) | SUP-03, SUP-07 | 0 canonical; earlier fix-proposal subclaims rejected |
| SwiftUI perf/dead-code/fuzz (22 IDs) | 10 perf still; 5 dead-code still + 1 partial (DC-BE-SRV-01; `deleteRoom` is used); BUG-002/003/007/008/009/010 still | none | SUI M4/M7, DC-REJ-01..13 stand; `deleteRoom` dead-code subclaim refuted |
| UI/a11y/l10n | V01–V20 all still verified | 0 | WLK-24, F2F-06 rejected |

**Net open actionable backlog:** ~117 canonical open items (including 6 new deep-fuzz bugs, 3 duplicates) + human-gated policy items. The prior review of all six initial `fix/*` branches returned `REVISE`; all six are stale/conflicting vs current `main` and are re-issued as `-v2` revision branches in `audits/FIX_WAVES.md`.

## Wave 1 — Fix Now (crash / race / leak / security / lifecycle / data loss)

| ID(s) | Sev | Current main status | Title / trigger (current evidence) | Sources / current verification | Fix group |
|---|---|---|---|---|---|
| C01, CML-07 | Critical/High | PARTIAL | Manual turn missing `.turnComplete`: main adds 24 s hard deadline + visible Cancel, but `isStreamStalled` still shows false `Reconnecting…` overlay during manual translation and watchdog only remediates `liveMode == "auto"`. `ConversationViewModel.swift:137,851-918,966-1020,1982-1985`; `LiveStreamWatchdog.swift:56-96` | `concurrency-lifecycle.md`; prior `C01/CML-07` | W1-IOS-v2 |
| C02 | Critical | STILL_VERIFIED | Live/Walkie WS handshake can hang forever in Connecting; malformed frames update `lastFrameReceivedUptime` before decode and count as liveness. `LiveWebSocketClient.swift:526-674,758`; `WalkieWebSocketClient.swift:424-461` | `concurrency-lifecycle.md`; lifecycle report | W1-IOS-v2 |
| C03 | High | STILL_VERIFIED | First-use mic permission alert auto-starts capture after finger lifted (manual + Walkie PTT). `ConversationViewModel.swift:743-849`; `WalkieViewModel.swift:557-632`; docks | `concurrency-lifecycle.md` | W1-IOS-v2 |
| C04 | High | STILL_VERIFIED | Audio-engine failure leaves active dead-mic UI, raw toast, silent Walkie replay/nil WAV. `LiveAudioEngine.swift:629-642,1343,1763`; `ConversationViewModel.swift:1663-1667`; `WalkieViewModel.swift:606-611,670-709,1085-1105` | `concurrency-lifecycle.md` | W1-IOS-v2 |
| C05 | High | PARTIAL | Main teardown fixes cross-room upload/isSending, but deep link/join still replaces active room without guard and does not cancel active capture before join request. `AppContainer.swift:199-253`; `WalkieViewModel.swift:284-367,407-464,490-504` | `concurrency-lifecycle.md` (CML-09 fixed subclaim) | W1-IOS-v2 |
| C06, CML-11 | Medium-High | STILL_VERIFIED | `clearConversation()` does not bump text/session generations or cancel fallback/replay; Gathering offers Clear during Auto Live. `ConversationViewModel.swift:441-456,1244-1365,1459-1609`; `GatheringScreen.swift:218-227` | `concurrency-lifecycle.md` | W1-IOS-v2 |
| C07 | Medium-High | STILL_VERIFIED | ServerConnectionSheet Save & Test reentrancy/stale dismiss/status/zero-model; swipe loses drafts. `ServerConnectionSheet.swift:279-280,493-497,540-620` | `concurrency-lifecycle.md` | W1-IOS-v2 |
| C08 | Medium | STILL_VERIFIED | Double-tapping Stop Live stops then immediately restarts Auto Live (no transition/cooldown guard). `ConversationViewModel.swift:597-603,945-1011` | `concurrency-lifecycle.md` | W1-IOS-v2 |
| C09 | Medium | STILL_VERIFIED | Replay/Listen reentrancy and stale catch/auth; active Listen doesn't stop; Check Meaning silently returns nil; Walkie Stop shown while loading. `ConversationViewModel.swift:1166-1174,1459-1609`; `WalkieViewModel.swift:778-842` | `concurrency-lifecycle.md` | W1-IOS-v2 |
| C10, C12 | Medium | STILL_VERIFIED | Untracked fix-save Tasks clobber newer edits/unmute; malformed glossary erased; chip deletes irreversible. `PartnerPaneView.swift:449-477`; `FaceToFacePaneState.swift:21-25`; `GatheringFeedView.swift:522-553` | `concurrency-lifecycle.md`; perf report | W1-IOS-v2 |
| C11 | Medium | PARTIAL | Main hardened atomic Keychain/protection retries/logging, but `loadTurns` still returns empty on corrupt history with no notice, raw OSStatus still escapes, sheet rollback uses `try?`. `LocalPersistence.swift:55-121,268-312`; `KeychainStore.swift:80-124`; `ServerConnectionSheet.swift:585-601` | `concurrency-lifecycle.md` | W1-IOS-v2 |
| CML-01 | High | STILL_VERIFIED | Walkie 60 s cap Task cancels the task performing its own upload; upload silently dropped. `WalkieViewModel.swift:625-631,670-709,713-765` | `concurrency-lifecycle.md` | W1-IOS-v2 |
| CML-02 | High | PARTIAL | Main moved listener into lease; remaining playback/error/muted/ambient callback `Task`s and capture callback lack captured lease/session token across handoff. `LiveAudioEngine.swift:599-639,1141-1154`; `ConversationViewModel.swift:1624-1696,1821-1866` | `concurrency-lifecycle.md` | W1-IOS-v2 |
| CML-04 | High | STILL_VERIFIED | Mic Mode picker generation race aborts first-use probe; probe-owned session never deactivated. `AudioRouteController.swift:469-470,596-726` | `concurrency-lifecycle.md` | W1-IOS-v2 |
| CML-05 | High | STILL_VERIFIED | Manual/Walkie PTT survives `.inactive` and gesture cancellation submits instead of cancels. `KhuuApp.swift:104-116`; `AppContainer.swift:274-281`; `PartnerBottomDockView.swift:175-179,443-456`; `WalkieComposerDockView.swift:135-265` (SP-11 rejected; residual is here) | `concurrency-lifecycle.md` | W1-IOS-v2 |
| CML-06 | High | PARTIAL | Interruption `.began/.ended` still does not stop replay/offline speech and loses desired mute intent. `ConversationViewModel.swift:529-577,610-632,2021` | `concurrency-lifecycle.md` | W1-IOS-v2 |
| CML-08 | High | STILL_VERIFIED | Stale-generation WS callbacks cross room/session/reconnect because callback invocation lacks consumer epoch. `WalkieViewModel.swift:1266-1290`; `ConversationViewModel.swift:1716-1772,2304-2336`; WS clients | `concurrency-lifecycle.md` | W1-IOS-v2 |
| CML-14, CML-15, CML-16, CML-18, CML-19 | Medium | STILL_VERIFIED | Double restart on sample-rate change; config-change recovery starts engine without consumer/stale `isCapturing`; settled AirPods fallback re-enters teardown; late capabilities overwrite new server; wall-clock `Date` in watchdog/turn prune. Citations in `concurrency-lifecycle.md` | `concurrency-lifecycle.md` | W1-IOS-v2 |
| SP-03 | Medium | STILL_VERIFIED | PWA persists raw Walkie member token in `localStorage` and never clears/revokes on leave/sign-out; main changed `walkieBridge`/`httpSecurity`. `backend/src/hooks/walkie/walkieServerClient.ts`, `useServerWalkieRoom.ts`, `backend/server/walkieBridge.ts`, `httpSecurity.ts` | `security.md`; prior SP-03 verification | W1-BESEC-v2 |
| SUP-01, SUP-02 | Blocker/High | STILL_VERIFIED | `workflow_dispatch` from any branch can publish Release/Pages (`ios-ci.yml:26-32,108-124,312-450`); synthetic tag not pinned to built commit and reruns `--clobber` assets (`ios-ci.yml:108-116,393-399`). Preserve main's `verify-linux`/main-push build-only policy | `build-ci.md` | W1-CI-v2 |
| SUP-06 | High | PARTIAL | Backend image hardening mostly landed (tests/smoke/path filters/`latest` on tags), but arbitrary-branch dispatch can still push `:latest` (`backend-image.yml:36-49,115-124`) | `build-ci.md` | W1-CI-v2 |
| REL-01 | High | PARTIAL | K8s `DISABLE_CLIENT_DEV_CONFIG=1` landed, but `backend/Dockerfile:36-40` still defaults dev overrides enabled and app Developer Diagnostics/runtime overrides ship unconditionally in Release (`LiveSettingsSheet.swift:445-499`, `KhuuApp.swift:157,165,278`, etc.) | `build-ci.md`; `security.md` | W1-BECFG-v2 (backend Docker) + serialized W1-CONFIG (app files) |

## Wave 2 — Fix Next (contracts, resilience, error UX, perf/battery, core correctness)

| ID(s) | Sev | Status | Title / current evidence | Fix group |
|---|---|---|---|---|
| BUG-007 | Medium | STILL_VERIFIED | `WalkieLogic.isValidRoomCode`/`isValidDeviceId` ICU `$` accepts trailing line terminators vs JS regex (`WalkieLogic.swift:62-63,77-79,172-174`) | W2-CORE-v2 |
| BUG-008 | Low/Medium | STILL_VERIFIED | `WalkieMessageStore` comparator/upsert misorders finite timestamps when NaN present (`WalkieMessageStore.swift:7-13,23`) | W2-CORE-v2 |
| BUG-009 / CR-03 | Medium/Low | STILL_VERIFIED (same bug) | `sortedMessages(maxCount: negative)` traps via `Array.suffix` fatal error (`WalkieMessageStore.swift:13`) | W2-CORE-v2 |
| BUG-010 | Low | STILL_VERIFIED | `makeClientMessageId` filters nonce at grapheme/Character granularity, dropping ASCII scalars joined to combining marks (`WalkieLogic.swift:228-235`) | W2-CORE-v2 |
| CR-02, CR-04 | Low | STILL_VERIFIED | `PCMCodec` extreme sampleRate/size overflow trap; `silenceBase64` huge allocation/overflow (`Packages/KhuuCore/Sources/KhuuCore/Core/PCMCodec.swift`) | W2-CORE-v2 |
| BUG-002, BUG-003 | Low-Med | STILL_VERIFIED | `LiveTurnBuffer.completeTurnOrDrain`: multi-turn subtracts leading trim after clamp; single-turn skips span normalization (`LiveTurnBuffer.swift:366-452`; disabled repros) | W1-IOS-v2 (owns `LiveTurnBuffer.swift`) |
| C12–C27, CML-20–24,26–31 | High/Medium | STILL_VERIFIED (C17/C22/C25 partial) | Walkie fatal WS dead-end, Live WS auth dead-end, permission recovery, offline voice/Check Meaning silent, offline pack failure, raw error leakage/toast layering, Walkie prefs/room rejoin, audio route failure, offline banner, CarPlay/Live Activity, nearby/QR, Gathering rename/capabilities, destructive draft loss, silent deep-link, 20 Hz meter/diagnostics, streaming invalidation, background Now Playing/Live Activity cadence, control-frame backlog, MainActor AVAudioSession, retry-budget death, foreground half-open sockets, wall-clock presence, inactive notification handling, CarPlay Start Live ignored, offline fallback; see `error-api.md` & `concurrency-lifecycle.md` | W2-IOS-RECOVERY (after W1-IOS-v2) |
| A01 | High | STILL_VERIFIED | Client HTTP timeouts shorter than backend worst-case budgets: translate 19 s vs 26 s, voice 42 s vs transcribe+translate+TTS, TTS 30 s vs 35 s (`KhuuAPIClient.swift:227,270-294`; `translationService.ts:260-291`; `requestResilience.ts:245-248`) | W2-API-TIMEOUT (disjoint) |
| A07 | High | STILL_VERIFIED | Live `sessionInit` 1.5 s silent wait, no ack in `ready`, late frames ignored (`LiveWebSocketClient.swift:483-609`; `liveBridge.ts:78,1342-1359,1619-1636`) | W2-IOS-RECOVERY |
| A08 | High | STILL_VERIFIED | Walkie connect doesn't validate room/token; misleading invalid-URL error; presence wait non-cancellable (`WalkieWebSocketClient.swift:113-170,304-349`) | W2-IOS-RECOVERY |
| A02 | High | PARTIAL | Duplicate ID now returns 409 instead of 500, but true idempotent retry/reconciliation unimplemented (`walkieStore.ts:988-998,1052-1061`; `WalkieLogic.swift:214-236`) — needs contract/human decision | W2-BACKEND-RESILIENCE (human/contract) |
| A03, A04, A05, A09, A10 | Medium | STILL_VERIFIED | POST drops authoritative `room`; transport errors stringified/cancel swallowed/Retry-After integer-only; TTS base64 permissive/mimeType discarded; ready/devConfig/guardrail fields discarded by VM; Walkie `memberUpdated` before `snapshot` (`error-api.md`) | W2-IOS-RECOVERY + W2-BACKEND-RESILIENCE |
| A11, A12 | Medium | PARTIAL/STILL_VERIFIED | Backend checker provider parity fixed; root `/api/ready` omission and substring checks remain; fixtures missing wrappers/errors/auth/presence/ordering (`error-api.md`) | W3-CONTRACT |
| SUP-08 | Medium | STILL_VERIFIED | Release helper `git add -A` stages/commits/pushes all changes; docs advertise it (`.agents/skills/build-and-download-ipa/scripts/build_and_download_ipa.sh:218,238,246`; `SKILL.md:17,43-45,74`) | W2-SCRIPTS-v2 |
| SUP-09 | Medium | PARTIAL | Versions synced on main; tag-vs-`project.yml` guard still missing in `ios-ci.yml:99-113`; shared `v*` namespace remains | W1-CI-v2 / W2-RELEASE-TOOLING |
| SUP-04, SUP-05 | High/Medium | STILL_VERIFIED | Actions floating tags; Xcode/XcodeGen/PyYAML/ShellCheck/container tags unpinned; full SHAs/digests require upstream/human confirmation | W2-RELEASE-TOOLING / human external resolution |
| CMP-02 | Medium | STILL_VERIFIED | No warnings-as-errors policy in project/package/CI (`project.yml:19-32`; `Package.swift`; `ios-ci.yml:90-91`); macOS validation required | W3-CONFIG-SERIALIZED |
| SP-09, SP-12, SP-13 | Low | STILL_VERIFIED | XFF trust/Docker proxy; `/ws/walkie` upgrade no rate-limit/connection caps; `/api/auth/session` login limiter added but static non-expiring cookie remains | W2-BACKEND-RESILIENCE (session format human) |
| SP-10 | Low | STILL_VERIFIED | PWA lacks app-switcher privacy shield (`backend/src/components/GlobalOverlays.tsx`) | W2-PWA-PRIVACY (disjoint) |
| SIG-02, SIG-03 | Store blocker/High | STILL_VERIFIED | Missing `PrivacyInfo.xcprivacy` with required-reason API declarations (UserDefaults/SystemBootTime/FileTimestamp found); missing `ITSAppUsesNonExemptEncryption` in `Info.plist` — collected-data/export answers need human compliance confirmation | W3-CONFIG-SERIALIZED |
| BLD-01 | Medium | STILL_VERIFIED | Deployment-target/min-OS constants duplicated across `Package.swift`, `project.yml`, generator, CI, docs | W3-CONFIG-SERIALIZED |

## Wave 3 — Safe Polish (dead code, unambiguous a11y/l10n, low-risk config/tooling)

| ID(s) | Sev | Status | Summary | Fix group |
|---|---|---|---|---|
| V01–V20 (source IDs ledger in `ui-a11y.md`) | High/Medium | ALL STILL_VERIFIED | UI/a11y/l10n bundles: InfoPlist/Intents strings; Live Activity ContentState copy; dismiss labels/atomicLabel; contrast/tone/UncertainTextView; session error funnel; FaceToFace compact/AX/copy; Gathering header/footer/feed/rail; Server/Dev/LiveSettings/HUD; Walkie feed/composer/room/pairing/ViewModel; CarPlay/Now Playing; widgets/Dynamic Island; app shell/offline/privacy shield; HUD a11y. `AUD-03` and typed error/localization architecture items stay human. Clusters C1–C6 must be serialized after W1-IOS and W1-CONFIG ownership resolves. | W3-UI-C1..C6 (serialized after W1-IOS/W1-CONFIG) |
| SUI SP-06, SP-08, SP-09 | Medium | STILL_VERIFIED | Localization value-type copy churn; Walkie feed enumeration/scans/scroll animation; FlowLayout double measurement | W3-UI-C1/C5 |
| DC-APP-01 | Low | STILL_VERIFIED | Dead app symbols: `SendablePeerIDBox`/`peerBox`, `stopSessionImmediately`, unused `reduceMotion` (`NearbyWalkieDiscovery.swift:242-244,287`; `QRScannerSheet.swift:375-378`; `CenterControlSpineView.swift:15`) | W3-DEAD-APP |
| DC-CORE-01 | Low | STILL_VERIFIED | Dead KhuuCore symbols: `passesAA`, `thaiParticle`, `pruneStaleTurns` wrapper, `utf16Count`, 8 ManualTurnResilience constants | W3-DEAD-CORE (separate from LiveTurnBuffer owner) |
| DC-BE-EVAL-01, DC-BE-UTILS-01, DC-BE-SRV-01 (partial) | Low/Med | STILL_VERIFIED / PARTIAL | Unused TS exports in evals/backend (4 remaining server items; **do not remove `WalkieStore.deleteRoom` — used by `walkieBridge.ts:641`**) | W3-DEAD-BE-* |
| DC-BE-DEPS-01 | Low/Med | STILL_VERIFIED | Remove unused `motion` devDependency; declare direct `workbox-core` import; lockfile regeneration needs npm registry/human | W3-DEAD-BE-DEPS (human/network) |
| SP-08 | Low | STILL_VERIFIED | Legacy plaintext UserDefaults cleanup only on successful migration; file protection class change needs human | W2-PRIVACY-STORAGE (after W1-IOS) |

## Fixed on main (do not re-fix)

- `CML-03` idle audio teardown, `CML-09` Walkie room teardown/send tokens, `CML-10` server-change reconnect cooldown, `CML-13` sessionInit ordering, `CML-17` stale `modelResponding` drain (all in `850fe91` / v1.9.70); branch hunks for these are redundant/stale.
- `BUG-001` lifecycle drained turn id, `BUG-004` Walkie client ID huge timestamp/Unicode (main now ASCII; residual grapheme issue is BUG-010), `BUG-005`/`BUG-006` UncertainTextSegmenter span clipping (`UncertainTextSegmenter.swift:132-154`), `DC-DEPS-02` runtime dependency split (backend dependencies now 5 runtime packages).
- `SUP-03` publish gated by `verify-linux` (`ios-ci.yml:248-315`); `SUP-07` `install_local_ipa.sh` fail-closed exact-tag verification (`scripts/linux/install_local_ipa.sh:82-130`); `REL-01` k8s `DISABLE_CLIENT_DEV_CONFIG: "1"`.
- Partial fixed subclaims: `C17` server error sanitization/response caps (`KhuuAPIClient.swift:178-212,656-740`); `C22` Live Activity orphan intent cleanup; `C25` manual voice-detected status; `A02` 409 duplicate; `A11` backend checker parity; `SUP-06` path filters/tests/smoke; `SUP-09` version sync; `CML-02` lease-owned state listener; `CML-06` interrupted flag/playback cancel; `C11` atomic Keychain/file protection retries.

## Rejected / Duplicates / Needs Human Decision

### Rejected / unreachable (one-line reasons)
- `SP-11` — stated background/locked PTT trigger already cancelled by `isWalkieVisible` didSet; residual `.inactive`/gesture behavior is `CML-05` (rejected duplicate).
- Source `C-04` — stored receive/ping Tasks retain WS client but owner is app-lifetime singleton with no deinit/release path (unreachable).
- `SUI M4` — leaf audio meter views already isolated; per-bar springs are small GPU-leaf work (product/UX choice).
- `SUI M7` — COW array pass-through/micro-comparisons have no hot-path trigger.
- `DC-REJ-01` telemetry wire fields are emitted/asserted on both ends (human `DC-TELEMETRY-01`); `DC-REJ-02..07` are referenced by harvested mutation tests; `DC-REJ-08` parity modules exercised by 3,949-step/650-scenario replay; `DC-REJ-09` framework entry points required; `DC-REJ-10` test seams used by tests; `DC-REJ-11` `push-sw.js` registered/checked; `DC-REJ-12` assets referenced; `DC-REJ-13` property non-bugs intentional.
- `DC-BE-SRV-01 deleteRoom subclaim` — used by `DELETE /api/walkie/rooms/:code` at `walkieBridge.ts:641` and tested; keep.
- Earlier error-ux rejections (lost-utterance watchdog, toggle race, join omitted token, toast-host move, L7/L8 asymmetry, unexposed routes, 200 ok:false, loose request types) remain rejected.
- UI `WLK-24` — sole QR caller passes all localized strings; fallback unreachable. `F2F-06` — all 13 health codes covered/tested; fallback unreachable.
- Build/CI subclaims — exact XcodeGen equality, unconditional ATS removal, unverified action SHAs/digests, forced backend==iOS version equality, blanket release rerun ban remain rejected/corrected.
- Prior duplicates merged into canonical IDs: CML-07→C01, CML-09→C05/CML-09 fixed, CML-11→C06, CML-12→C10, SUI SP-01/SP-04↔CML-21, SUI SP-02↔CML-20, CML-25→C21, CML-30→C22, BUG-009≡CR-03, SP-02≡SIG-02, SP-11 tracked under CML-05, V source-ID ledger deduped per `ui-a11y.md`.

### Needs human / product / external decision
- Security policy: `SP-01` dev fail-open on `0.0.0.0`; `SP-04` transcript previews on lock/Live Activity/CarPlay; `SP-05` Firestore-mode push architecture; `SP-06` LAN/self-hosted cleartext HTTP token policy; `SP-07` npm lockfile regeneration (network); `SP-08` file-protection class; `SP-13` session cookie expiry/revocation format.
- Store/release: `SIG-01` signed App Store/TestFlight path; `SIG-04` CarPlay entitlement/iOS 26.4-vs-26.2 policy; `REL-03` ATS local-networking policy; `SUP-04`/`SUP-05` full action SHAs/digests require upstream resolution; `SIG-02` collected-data answers + `SIG-03` export compliance confirmation; `DC-BE-DEPS-01` npm registry/lockfile; `CMP-02` warnings-as-errors validation on macOS.
- Product/architecture: `CML-32` APNs background Walkie notifications; `C19` mid-session language-change confirmation; `C10` chip undo vs confirm; `C05` room-switch confirmation UX; `C21` offline/Walkie copy/outbox semantics; `A06` strictness policy; `A02` idempotency contract; `PRT-01..09` typed localization/error architecture; `AUD-03`/`AUD-04`/`AUD-08..10`/`DS-09`/`GAT-13`/`GAT-27` UI/audio/typography decisions; `DC-PARITY-01`/`DC-TELEMETRY-01`/`DC-DUP-*` refactors.
- Platform blockers for verification: iOS app/widgets/SwiftUI/`KhuuTests` cannot compile/run on this Linux host; Xcode/XcodeGen/macOS simulator validation required on macOS CI.

## Post-Fix-Wave Status (after Phase 4 Round 2 Batch 1/2 execution on `integration/final`)

Verified in `integration/final` with current main baseline; merged branches and verified outcomes:

| Merged group / branch | Outcome |
|---|---|
| `fix/ios-session-lifecycle-v2` (`46c12c1`) | W1 iOS lifecycle/audio/WS fixes ported onto main preserving v1.9.70 fixes: C01–C11, CML-01/02/04/05/06/07/08/11/12/14/15/16/18/19; BUG-002/003 span normalization with enabled regressions (parity no-input metadata spans intentionally preserved). Added KhuuCore tests/regressions; KhuuTests updated but macOS-only. |
| `fix/core-walkie-hardening-v2` (`0b4fc1c`) | BUG-007, BUG-008, BUG-009≡CR-03, BUG-010, CR-02, CR-04 fixed with enabled regression tests (5 tests; KhuuCore 164/22 pass on branch). |
| `fix/backend-walkie-token-storage-v2` (`6959e1f`) | SP-03 fixed (no localStorage token persistence, legacy migration/cookie endpoint `/api/walkie/session/cookie` with Origin+rate-limit, 1008 clears persisted room state, fixed `/leave` limiter bucket); pure node tests 14/14 pass; `walkieBridge.test.ts` requires `express`/`ws` (node_modules absent). |
| `fix/ci-release-workflows-v2` (`1b97955`) | SUP-01, SUP-02, SUP-06, SUP-09 tag guard fixed while preserving `verify-linux`, main-push build-only policy, PR trigger, backend build/smoke/path filters; YAML valid. |
| `fix/release-scripts-safety-v2` (`fabce9b`) | SUP-08 fixed (explicit staging allowlist project.yml + backend version files, porcelain guard/renames, docs updated) while retaining SUP-07 fail-closed verification and main release flow; shell tests 15+19 pass. |
| `fix/backend-release-config-v2` (`0852165`) | REL-01 backend runtime `DISABLE_CLIENT_DEV_CONFIG=1` + SP-09 `TRUST_PROXY=0` Dockerfile default; k8s BE-3 preserved; 8 new Python tests pass. App dev-gating remains in W1-CONFIG (human/macOS gated). |
| `fix/api-timeout-budget` (`c0b1fb7`) | A01 fixed: client budgets align with backend worst cases (translate 32, voice 72, TTS 85, phonetic 10, resource 120s); KhuuTests updated (macOS-only, parse-checked). |
| `fix/contract-fixture-gaps` (`c47b1be`) | A11/A12 fixed: root/backend checker parity `/api/ready` + structural schema validation, realistic createRoom/join fixtures, optional/conditional fields aligned with real emitters, roomDeleted coverage; root 23 + backend 15 Python tests pass; fixtures/checker blocks synced. |
| `fix/pwa-privacy-shield` (`1165510`) | SP-10 fixed: always-mounted synchronous DOM privacy shield at App root/auth gate/ErrorBoundary, inert/aria-hidden/focus trap cleanup, en/th/et labels; pure helper tests 15/15 pass. |
| `fix/dead-core-symbols` (`2e57cf6`) | DC-CORE-01 fixed for the four owned KhuuCore files (removed passesAA/thaiParticle/utf16Count/8 ManualTurnResilience constants); `pruneStaleTurns` wrapper in LiveTurnBuffer remains deferred (file ownership); KhuuCore 159/21 pass. |
| `fix/backend-dead-code` (`db452af`) | DC-BE-EVAL-01, DC-BE-UTILS-01, DC-BE-SRV-01 remaining 4 fixed; `WalkieStore.deleteRoom` preserved (used route/test); 20 symbols removed with zero refs; contract checks/TS check/eval tests pass (npm lint/test blocked without node_modules). |
| Integration hotfix `1d78a63` | Restored `pruneStaleTurnIds(maxAgeMs: 0)` semantics found by 25k deep-fuzz soak; full soak now passes with zero unexpected failures (known BUG-002/003 pattern hits remain classified in DeepFuzz harness; enabled regression tests pass). |

**Still open / deferred after this wrap-up:** W2-IOS-RECOVERY (C12–C27, CML-20–24/26–31, A03–A10; overlaps W1-IOS files and needs a follow-up batch), W2-BACKEND-RESILIENCE (A02 idempotency, A10, SP-12, SP-13 rate-limit/cookie model), W1-CONFIG/W3-CONFIG-SERIALIZED (app `#if DEBUG` dev gating, `PrivacyInfo.xcprivacy`, `ITSAppUsesNonExemptEncryption`, BLD-01, CMP-02, InfoPlist strings; human compliance/macOS validation), W3-UI-C1..C6 (V01–V20 + SUI polish, serialized after W1-IOS/config ownership), W3-DEAD-APP, W3-DEAD-BE-DEPS (npm registry), SP-04/05/06/07/08/13 policy/human items, and all Apple-platform build/test validation.
