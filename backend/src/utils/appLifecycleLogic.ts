/**
 * Pure app background / close / foreground-resume decision logic shared across
 * Face-to-Face (manual + Auto Live + Gathering), Audio Playback, and
 * Walkie-Talkie (Firestore) so mobile PWAs (iOS Safari / Standalone / Android
 * Chrome) recover cleanly without requiring a force-quit and reopen.
 */

export type VoiceBackgroundAction =
  | 'close-idle-audio'
  | 'abort-manual-turn'
  | 'suspend-auto-live';

export interface VoiceBackgroundState {
  isStreamingLive: boolean;
  turnMode: 'auto' | 'manual';
  finishingTurn: boolean;
  isStartingMic: boolean;
}

/**
 * Decides how the live voice session must react when the OS backgrounds, locks,
 * hides, or freezes the app (`visibilitychange: hidden`, `pagehide`, `freeze`).
 *
 * - Idle: close any stale AudioContext so AVAudioSession is released before sleep.
 * - Manual turn (even if `finishingTurn` or `isStartingMic` is true): abort and
 *   release mic/WS/AudioContext cleanly so `liveState === 'translating'` or Walkie
 *   `isSending` can never stay permanently wedged when the user returns.
 * - Auto Live: suspend background reconnect churn & mark backgrounded so the next
 *   foreground resume performs a clean WS + AudioContext + mic recovery.
 */
export function resolveVoiceBackgroundAction(
  state: VoiceBackgroundState
): VoiceBackgroundAction {
  if (!state.isStreamingLive) {
    return 'close-idle-audio';
  }
  if (state.turnMode === 'manual') {
    return 'abort-manual-turn';
  }
  return 'suspend-auto-live';
}

export interface LiveReadyMicAttachState {
  turnMode: 'auto' | 'manual';
  awaitingTapUnlock: boolean;
  audioContextState: AudioContextState | 'interrupted' | null;
}

/**
 * Prevents `ws.onmessage('ready')` in Auto Live from attaching a capture node to
 * a suspended/interrupted AudioContext while waiting for a user tap unlock on wake.
 * Attaching prematurely sets `micPipelineActiveRef = true` on a dead context and
 * prevents the tap-unlock handler from restarting mic capture.
 */
export function shouldAttachMicOnLiveReady(
  state: LiveReadyMicAttachState
): boolean {
  if (state.turnMode !== 'auto') {
    return true;
  }
  if (state.awaitingTapUnlock) {
    return false;
  }
  if (state.audioContextState !== null && state.audioContextState !== 'running') {
    return false;
  }
  return true;
}

/**
 * When the browser hides/suspends the tab or PWA, Auto Live should pause reconnect
 * attempts rather than burning through its retry budget against a suspended network
 * stack and killing the session before the user returns.
 */
export function shouldPauseAutoReconnectInBackground(
  visibilityState: string | undefined
): boolean {
  return visibilityState === 'hidden';
}

export interface ForegroundRecoveryCheck {
  wasHidden: boolean;
  lastRecoveryAtMs: number;
  nowMs: number;
  minIntervalMs?: number;
}

/**
 * Deduplicates rapid back-to-back resume signals (`visibilitychange`, `pageshow`,
 * `resume`, `focus`) while ensuring a real return from background triggers recovery.
 */
export function shouldTriggerForegroundRecovery(
  params: ForegroundRecoveryCheck
): boolean {
  if (!params.wasHidden) {
    return false;
  }
  const minIntervalMs = params.minIntervalMs ?? 1_500;
  if (
    params.lastRecoveryAtMs > 0 &&
    params.nowMs - params.lastRecoveryAtMs < minIntervalMs
  ) {
    return false;
  }
  return true;
}

export interface FirestoreResumeRecoveryCheck {
  hiddenDurationMs: number;
  lastNetworkRecoveryAtMs: number;
  nowMs: number;
  hadListenerError: boolean;
  minHiddenMs?: number;
  cooldownMs?: number;
}

/**
 * Determines whether Firestore's WebChannel transport should be recycled
 * (`disableNetwork` -> `enableNetwork`) upon foreground return.
 * Avoids thrashing on brief notification-shade glimpses (< 2s) while reliably
 * reviving half-open iOS/Android PWA streams after app switch or screen lock.
 */
export function shouldRecoverFirestoreOnResume(
  params: FirestoreResumeRecoveryCheck
): boolean {
  const minHiddenMs = params.minHiddenMs ?? 2_000;
  const cooldownMs = params.cooldownMs ?? 5_000;

  if (
    params.lastNetworkRecoveryAtMs > 0 &&
    params.nowMs - params.lastNetworkRecoveryAtMs < cooldownMs
  ) {
    return false;
  }

  if (params.hadListenerError) {
    return true;
  }

  return params.hiddenDurationMs >= minHiddenMs;
}

/**
 * Decides whether an incoming `pageshow` event should trigger app recovery.
 * BFCache restores always set `persisted: true`, and iOS standalone PWAs can
 * also fire `pageshow` with `persisted: false` after a prior `pagehide`/`hidden`.
 */
export function shouldRecoverOnPageShow(
  persisted: boolean,
  wasHiddenOrBackgrounded: boolean
): boolean {
  return persisted || wasHiddenOrBackgrounded;
}

export interface WakeAudioTrackLike {
  readyState: string;
  enabled?: boolean;
  muted?: boolean;
}

/**
 * Foreground wake should only force MediaStream re-acquisition when no audio track is
 * live, enabled, and unmuted. Killing healthy live tracks forces a non-gesture
 * `getUserMedia()` call that frequently rejects on iOS Safari & Android standalone PWAs.
 */
export function shouldForceReacquireMicOnWake(
  tracks?: ReadonlyArray<WakeAudioTrackLike> | null
): boolean {
  if (!Array.isArray(tracks) || tracks.length === 0) {
    return true;
  }
  return !tracks.some(
    (t) => t.readyState === 'live' && t.enabled !== false && t.muted !== true
  );
}

export interface WakeSocketProbeCheck {
  hiddenDurationMs: number;
  wsOpen: boolean;
  liveReady: boolean;
  force?: boolean;
  maxBriefHideMs?: number;
}

/**
 * For brief background glimpses (< 4s, e.g. pulling down the notification shade) where
 * the WebSocket is still OPEN and ready, probe with an immediate `ping` instead of
 * tearing down the socket and dropping active turns or pre-warmed server slots.
 */
export function shouldProbeSocketInsteadOfReconnectOnWake(
  params: WakeSocketProbeCheck
): boolean {
  if (params.force || !params.wsOpen || !params.liveReady) {
    return false;
  }
  const maxBriefHideMs = params.maxBriefHideMs ?? 4_000;
  return (
    Number.isFinite(params.hiddenDurationMs) &&
    params.hiddenDurationMs >= 0 &&
    params.hiddenDurationMs < maxBriefHideMs
  );
}

export interface ReconnectDeadlockCheck {
  isDocumentVisible: boolean;
  isReconnecting: boolean;
  hasSocket: boolean;
  hasReconnectTimer: boolean;
}

/**
 * Detects the rapid double-background deadlock where `reconnectTimerRef` was cleared
 * or skipped while hidden, `wsRef` is detached, and `isReconnecting` stays true forever.
 */
export function isAutoReconnectDeadlocked(
  state: ReconnectDeadlockCheck
): boolean {
  return (
    state.isDocumentVisible &&
    state.isReconnecting &&
    !state.hasSocket &&
    !state.hasReconnectTimer
  );
}

/**
 * Ignores the follow-up `click` on the "Paused — tap to resume" button when the same
 * tap already fired capture-phase `pointerdown` audio unlock within 450ms, preventing
 * tap-to-unlock from flipping user mute to `true`.
 */
export function shouldIgnoreMuteClickAfterUnlock(
  lastUnlockGestureAtMs: number,
  nowMs: number,
  guardWindowMs = 450
): boolean {
  return (
    lastUnlockGestureAtMs > 0 &&
    nowMs >= lastUnlockGestureAtMs &&
    nowMs - lastUnlockGestureAtMs < guardWindowMs
  );
}
