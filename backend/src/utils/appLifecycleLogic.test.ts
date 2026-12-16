import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isAutoReconnectDeadlocked,
  resolveVoiceBackgroundAction,
  shouldAttachMicOnLiveReady,
  shouldForceReacquireMicOnWake,
  shouldIgnoreMuteClickAfterUnlock,
  shouldPauseAutoReconnectInBackground,
  shouldProbeSocketInsteadOfReconnectOnWake,
  shouldRecoverFirestoreOnResume,
  shouldRecoverOnPageShow,
  shouldTriggerForegroundRecovery,
} from './appLifecycleLogic.ts';

test('resolveVoiceBackgroundAction aborts manual turns even when finishingTurn or isStartingMic is true', () => {
  assert.equal(
    resolveVoiceBackgroundAction({
      isStreamingLive: false,
      turnMode: 'manual',
      finishingTurn: false,
      isStartingMic: false,
    }),
    'close-idle-audio'
  );

  // Mid-recording manual turn
  assert.equal(
    resolveVoiceBackgroundAction({
      isStreamingLive: true,
      turnMode: 'manual',
      finishingTurn: false,
      isStartingMic: false,
    }),
    'abort-manual-turn'
  );

  // Critical regression case: backgrounded while translating/speaking (finishingTurn === true)
  // Previously left liveState stuck at 'translating' forever after returning to app.
  assert.equal(
    resolveVoiceBackgroundAction({
      isStreamingLive: true,
      turnMode: 'manual',
      finishingTurn: true,
      isStartingMic: false,
    }),
    'abort-manual-turn'
  );

  // Backgrounded while mic startup is still in flight
  assert.equal(
    resolveVoiceBackgroundAction({
      isStreamingLive: true,
      turnMode: 'manual',
      finishingTurn: false,
      isStartingMic: true,
    }),
    'abort-manual-turn'
  );

  // Auto Live suspends cleanly instead of discarding the entire session
  assert.equal(
    resolveVoiceBackgroundAction({
      isStreamingLive: true,
      turnMode: 'auto',
      finishingTurn: false,
      isStartingMic: false,
    }),
    'suspend-auto-live'
  );
});

test('shouldAttachMicOnLiveReady blocks premature Auto Live mic attach while awaiting tap unlock or suspended', () => {
  assert.equal(
    shouldAttachMicOnLiveReady({
      turnMode: 'auto',
      awaitingTapUnlock: true,
      audioContextState: 'running',
    }),
    false
  );

  assert.equal(
    shouldAttachMicOnLiveReady({
      turnMode: 'auto',
      awaitingTapUnlock: false,
      audioContextState: 'suspended',
    }),
    false
  );

  assert.equal(
    shouldAttachMicOnLiveReady({
      turnMode: 'auto',
      awaitingTapUnlock: false,
      audioContextState: 'interrupted',
    }),
    false
  );

  assert.equal(
    shouldAttachMicOnLiveReady({
      turnMode: 'auto',
      awaitingTapUnlock: false,
      audioContextState: 'running',
    }),
    true
  );

  assert.equal(
    shouldAttachMicOnLiveReady({
      turnMode: 'manual',
      awaitingTapUnlock: true,
      audioContextState: 'suspended',
    }),
    true
  );
});

test('shouldPauseAutoReconnectInBackground pauses reconnect churn only when hidden', () => {
  assert.equal(shouldPauseAutoReconnectInBackground('hidden'), true);
  assert.equal(shouldPauseAutoReconnectInBackground('visible'), false);
  assert.equal(shouldPauseAutoReconnectInBackground(undefined), false);
});

test('shouldTriggerForegroundRecovery deduplicates rapid wake events while allowing genuine resumes', () => {
  assert.equal(
    shouldTriggerForegroundRecovery({
      wasHidden: false,
      lastRecoveryAtMs: 0,
      nowMs: 10_000,
    }),
    false
  );

  assert.equal(
    shouldTriggerForegroundRecovery({
      wasHidden: true,
      lastRecoveryAtMs: 0,
      nowMs: 10_000,
    }),
    true
  );

  // Back-to-back pageshow + focus + visibilitychange within 1500ms is deduped
  assert.equal(
    shouldTriggerForegroundRecovery({
      wasHidden: true,
      lastRecoveryAtMs: 10_000,
      nowMs: 10_400,
    }),
    false
  );

  // Subsequent resume after cooldown succeeds
  assert.equal(
    shouldTriggerForegroundRecovery({
      wasHidden: true,
      lastRecoveryAtMs: 10_000,
      nowMs: 12_000,
    }),
    true
  );
});

test('shouldRecoverFirestoreOnResume recovers after meaningful backgrounding or listener error with cooldown', () => {
  // Brief 300ms notification pull with no errors -> skip cycling
  assert.equal(
    shouldRecoverFirestoreOnResume({
      hiddenDurationMs: 300,
      lastNetworkRecoveryAtMs: 0,
      nowMs: 20_000,
      hadListenerError: false,
    }),
    false
  );

  // Brief pull BUT listener errored -> recover immediately
  assert.equal(
    shouldRecoverFirestoreOnResume({
      hiddenDurationMs: 300,
      lastNetworkRecoveryAtMs: 0,
      nowMs: 20_000,
      hadListenerError: true,
    }),
    true
  );

  // App backgrounded for 4s -> recover WebChannel
  assert.equal(
    shouldRecoverFirestoreOnResume({
      hiddenDurationMs: 4_000,
      lastNetworkRecoveryAtMs: 0,
      nowMs: 20_000,
      hadListenerError: false,
    }),
    true
  );

  // Cooldown prevents repeated cycling within 5s
  assert.equal(
    shouldRecoverFirestoreOnResume({
      hiddenDurationMs: 4_000,
      lastNetworkRecoveryAtMs: 18_000,
      nowMs: 20_000,
      hadListenerError: true,
    }),
    false
  );
});

test('shouldRecoverOnPageShow triggers on bfcache persisted or prior background transition', () => {
  assert.equal(shouldRecoverOnPageShow(true, false), true);
  assert.equal(shouldRecoverOnPageShow(false, true), true);
  assert.equal(shouldRecoverOnPageShow(false, false), false);
});

test('shouldForceReacquireMicOnWake preserves healthy live unmuted tracks and reacquires only when tracks died or muted', () => {
  assert.equal(shouldForceReacquireMicOnWake([]), true);
  assert.equal(shouldForceReacquireMicOnWake(null), true);
  assert.equal(
    shouldForceReacquireMicOnWake([{ readyState: 'ended', muted: false }]),
    true
  );
  assert.equal(
    shouldForceReacquireMicOnWake([{ readyState: 'live', muted: true }]),
    true
  );
  assert.equal(
    shouldForceReacquireMicOnWake([
      { readyState: 'live', enabled: false, muted: false },
    ]),
    true
  );
  assert.equal(
    shouldForceReacquireMicOnWake([
      { readyState: 'live', enabled: true, muted: false },
    ]),
    false
  );
});

test('shouldProbeSocketInsteadOfReconnectOnWake probes brief <4s hides on open ready sockets and reconnects otherwise', () => {
  assert.equal(
    shouldProbeSocketInsteadOfReconnectOnWake({
      hiddenDurationMs: 1_200,
      wsOpen: true,
      liveReady: true,
      force: false,
    }),
    true
  );
  assert.equal(
    shouldProbeSocketInsteadOfReconnectOnWake({
      hiddenDurationMs: 4_000,
      wsOpen: true,
      liveReady: true,
      force: false,
    }),
    false
  );
  assert.equal(
    shouldProbeSocketInsteadOfReconnectOnWake({
      hiddenDurationMs: 800,
      wsOpen: false,
      liveReady: true,
      force: false,
    }),
    false
  );
  assert.equal(
    shouldProbeSocketInsteadOfReconnectOnWake({
      hiddenDurationMs: 800,
      wsOpen: true,
      liveReady: false,
      force: false,
    }),
    false
  );
  assert.equal(
    shouldProbeSocketInsteadOfReconnectOnWake({
      hiddenDurationMs: 500,
      wsOpen: true,
      liveReady: true,
      force: true,
    }),
    false
  );
});

test('isAutoReconnectDeadlocked detects visible reconnecting session with detached socket and no pending timer', () => {
  assert.equal(
    isAutoReconnectDeadlocked({
      isDocumentVisible: true,
      isReconnecting: true,
      hasSocket: false,
      hasReconnectTimer: false,
    }),
    true
  );
  assert.equal(
    isAutoReconnectDeadlocked({
      isDocumentVisible: false,
      isReconnecting: true,
      hasSocket: false,
      hasReconnectTimer: false,
    }),
    false
  );
  assert.equal(
    isAutoReconnectDeadlocked({
      isDocumentVisible: true,
      isReconnecting: true,
      hasSocket: true,
      hasReconnectTimer: false,
    }),
    false
  );
  assert.equal(
    isAutoReconnectDeadlocked({
      isDocumentVisible: true,
      isReconnecting: true,
      hasSocket: false,
      hasReconnectTimer: true,
    }),
    false
  );
});

test('shouldIgnoreMuteClickAfterUnlock prevents follow-up click within 450ms of pointerdown unlock from muting user', () => {
  assert.equal(shouldIgnoreMuteClickAfterUnlock(0, 10_000), false);
  assert.equal(shouldIgnoreMuteClickAfterUnlock(10_000, 10_120), true);
  assert.equal(shouldIgnoreMuteClickAfterUnlock(10_000, 10_449), true);
  assert.equal(shouldIgnoreMuteClickAfterUnlock(10_000, 10_450), false);
  assert.equal(shouldIgnoreMuteClickAfterUnlock(10_000, 9_900), false);
});
