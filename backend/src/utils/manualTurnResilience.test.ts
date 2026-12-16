import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BoundedManualPcmBuffer,
  MANUAL_PRE_READY_MAX_MS,
  MANUAL_RESCUE_MAX_MS,
  MIN_NON_SILENT_MIC_RMS,
  canRescueManualTurnWithAudio,
  computePcm16FrameDurationMs,
  formatMicStartErrorMessage,
  hasLiveUnmutedAudioTrack,
  isMicPermissionDeniedError,
  resolveManualReadyAction,
  shouldFallbackToScriptProcessor,
  shouldKeepManualAudioFrame,
  shouldMarkAudioContextSuspectOnTurnEnd,
  shouldRecreateAudioContext,
  shouldRecreateAudioContextPostMic,
  shouldRetryGetUserMediaError,
  shouldSwitchManualTurnToLocalCapture,
} from './manualTurnResilience.ts';
import { RequestTimeoutError } from './requestResilience.ts';

test('getUserMedia error classification distinguishes permission denials from transient OS audio busy errors', () => {
  const denied = Object.assign(new Error('Permission denied'), {
    name: 'NotAllowedError',
  });
  const busy = Object.assign(new Error('Could not start audio source'), {
    name: 'NotReadableError',
  });
  const timedOut = new RequestTimeoutError('Mic timed out', 6000);
  const missing = Object.assign(new Error('No device'), {
    name: 'NotFoundError',
  });

  assert.equal(isMicPermissionDeniedError(denied), true);
  assert.equal(shouldRetryGetUserMediaError(denied), false);
  assert.match(formatMicStartErrorMessage(denied), /permission/i);

  assert.equal(isMicPermissionDeniedError(busy), false);
  assert.equal(shouldRetryGetUserMediaError(busy), true);
  assert.match(formatMicStartErrorMessage(busy), /busy|tap again/i);

  assert.equal(shouldRetryGetUserMediaError(timedOut), true);
  assert.match(formatMicStartErrorMessage(timedOut), /too long|tap again/i);

  assert.equal(shouldRetryGetUserMediaError(missing), false);
  assert.match(formatMicStartErrorMessage(missing), /no microphone/i);
});

test('shouldSwitchManualTurnToLocalCapture keeps mic recording on WS failure only during active manual capture', () => {
  assert.equal(
    shouldSwitchManualTurnToLocalCapture({
      turnMode: 'manual',
      manualStop: false,
      finishingTurn: false,
      micPipelineActive: true,
    }),
    true
  );

  // Auto live uses WS reconnect, not manual WAV fallback
  assert.equal(
    shouldSwitchManualTurnToLocalCapture({
      turnMode: 'auto',
      manualStop: false,
      finishingTurn: false,
      micPipelineActive: true,
    }),
    false
  );

  // Already tapped Done -> fall through to immediate audio rescue
  assert.equal(
    shouldSwitchManualTurnToLocalCapture({
      turnMode: 'manual',
      manualStop: false,
      finishingTurn: true,
      micPipelineActive: false,
    }),
    false
  );

  // Mic never started -> cannot capture locally
  assert.equal(
    shouldSwitchManualTurnToLocalCapture({
      turnMode: 'manual',
      manualStop: false,
      finishingTurn: false,
      micPipelineActive: false,
    }),
    false
  );
});

test('canRescueManualTurnWithAudio enables /api/voice-turn fallback for manual turns with captured WAV only', () => {
  const validWav = 'UklGR' + 'A'.repeat(120);
  assert.equal(
    canRescueManualTurnWithAudio({ speaker: 'en', inputAudioBase64: validWav }),
    true
  );
  assert.equal(
    canRescueManualTurnWithAudio({ speaker: 'th', inputAudioBase64: validWav }),
    true
  );
  assert.equal(
    canRescueManualTurnWithAudio({ speaker: 'auto', inputAudioBase64: validWav }),
    false
  );
  assert.equal(
    canRescueManualTurnWithAudio({ speaker: 'en', inputAudioBase64: '' }),
    false
  );
});

test('shouldRecreateAudioContext replaces closed, interrupted, or previously stalled contexts while reusing healthy ones', () => {
  assert.equal(
    shouldRecreateAudioContext({ state: null, previousTurnStalled: false }),
    true
  );
  assert.equal(
    shouldRecreateAudioContext({ state: 'closed', previousTurnStalled: false }),
    true
  );
  assert.equal(
    shouldRecreateAudioContext({ state: 'interrupted', previousTurnStalled: false }),
    true
  );
  assert.equal(
    shouldRecreateAudioContext({ state: 'running', previousTurnStalled: true }),
    true
  );
  assert.equal(
    shouldRecreateAudioContext({ state: 'running', previousTurnStalled: false }),
    false
  );
  assert.equal(
    shouldRecreateAudioContext({ state: 'suspended', previousTurnStalled: false }),
    false
  );
  // Returning from phone lock/background must always recreate cached AudioContexts
  // even if the browser still reports 'suspended' or 'running'
  assert.equal(
    shouldRecreateAudioContext({
      state: 'running',
      previousTurnStalled: false,
      wasBackgrounded: true,
    }),
    true
  );
  assert.equal(
    shouldRecreateAudioContext({
      state: 'suspended',
      previousTurnStalled: false,
      wasBackgrounded: true,
    }),
    true
  );
});

test('hasLiveUnmutedAudioTrack rejects OS-muted or ended post-lock tracks and MIN_NON_SILENT_MIC_RMS rejects biquad denormals', () => {
  assert.equal(hasLiveUnmutedAudioTrack([]), false);
  assert.equal(
    hasLiveUnmutedAudioTrack([{ readyState: 'live', enabled: true, muted: true }]),
    false
  );
  assert.equal(
    hasLiveUnmutedAudioTrack([{ readyState: 'ended', enabled: true, muted: false }]),
    false
  );
  assert.equal(
    hasLiveUnmutedAudioTrack([{ readyState: 'live', enabled: false, muted: false }]),
    false
  );
  assert.equal(
    hasLiveUnmutedAudioTrack([{ readyState: 'live', enabled: true, muted: false }]),
    true
  );
  assert.ok(1e-7 < MIN_NON_SILENT_MIC_RMS);
  assert.ok(0.0015 > MIN_NON_SILENT_MIC_RMS);
});

test('shouldRecreateAudioContextPostMic never destroys suspended/interrupted gesture-unlocked contexts after getUserMedia', () => {
  assert.equal(shouldRecreateAudioContextPostMic(null), true);
  assert.equal(shouldRecreateAudioContextPostMic('closed'), true);
  assert.equal(shouldRecreateAudioContextPostMic('interrupted'), false);
  assert.equal(shouldRecreateAudioContextPostMic('suspended'), false);
  assert.equal(shouldRecreateAudioContextPostMic('running'), false);
});

test('shouldFallbackToScriptProcessor triggers only when worklet delivers zero frames, never on quiet pauses', () => {
  assert.equal(
    shouldFallbackToScriptProcessor({ framesReceived: 0, isWorkletMode: true }),
    true
  );
  // Frames flowing (even with digital silence during a pause before speaking) -> keep AudioWorklet!
  assert.equal(
    shouldFallbackToScriptProcessor({ framesReceived: 12, isWorkletMode: true }),
    false
  );
  // Already on ScriptProcessor -> no further fallback
  assert.equal(
    shouldFallbackToScriptProcessor({ framesReceived: 0, isWorkletMode: false }),
    false
  );
});

test('shouldMarkAudioContextSuspectOnTurnEnd flags dead manual routes for gesture-time recreation on the next tap', () => {
  assert.equal(
    shouldMarkAudioContextSuspectOnTurnEnd({
      turnMode: 'manual',
      framesReceived: 0,
      nonZeroFrames: 0,
    }),
    true
  );
  // Brief quiet tap (<20 frames) does not falsely flag a healthy AudioContext
  assert.equal(
    shouldMarkAudioContextSuspectOnTurnEnd({
      turnMode: 'manual',
      framesReceived: 10,
      nonZeroFrames: 0,
    }),
    false
  );
  // Sustained pure digital zero across a full manual turn flags next-tap recreation
  assert.equal(
    shouldMarkAudioContextSuspectOnTurnEnd({
      turnMode: 'manual',
      framesReceived: 35,
      nonZeroFrames: 0,
    }),
    true
  );
  // Normal turn with live audio stays healthy
  assert.equal(
    shouldMarkAudioContextSuspectOnTurnEnd({
      turnMode: 'manual',
      framesReceived: 35,
      nonZeroFrames: 18,
    }),
    false
  );
  // Auto live never uses manual end-of-turn flagging
  assert.equal(
    shouldMarkAudioContextSuspectOnTurnEnd({
      turnMode: 'auto',
      framesReceived: 0,
      nonZeroFrames: 0,
    }),
    false
  );
});

test('shouldKeepManualAudioFrame retains PCM capture throughout manual turns regardless of WS state', () => {
  assert.equal(
    shouldKeepManualAudioFrame({ turnMode: 'manual', manualStop: false }),
    true
  );
  assert.equal(
    shouldKeepManualAudioFrame({ turnMode: 'manual', manualStop: true }),
    false
  );
  assert.equal(
    shouldKeepManualAudioFrame({ turnMode: 'auto', manualStop: false }),
    false
  );
});

test('computePcm16FrameDurationMs calculates exact duration from 16kHz PCM16 sample counts', () => {
  // 16000 Hz => 320 samples = 20 ms, 1600 samples = 100 ms
  assert.equal(computePcm16FrameDurationMs(320, 16000), 20);
  assert.equal(computePcm16FrameDurationMs(1600, 16000), 100);
  assert.equal(computePcm16FrameDurationMs(0, 16000), 0);
  assert.equal(computePcm16FrameDurationMs(-10, 16000), 0);
});

test('BoundedManualPcmBuffer preserves opening syllables up to duration cap and signals overflow cleanly', () => {
  assert.equal(MANUAL_PRE_READY_MAX_MS, 30_000);
  assert.equal(MANUAL_RESCUE_MAX_MS, 60_000);

  const buf = new BoundedManualPcmBuffer(1000);
  assert.deepEqual(buf.push('frame1', 400), { accepted: true, overflowed: false });
  assert.deepEqual(buf.push('frame2', 400), { accepted: true, overflowed: false });
  assert.deepEqual(buf.push('frame3', 200), { accepted: true, overflowed: false });
  assert.equal(buf.getDurationMs(), 1000);
  assert.equal(buf.hasOverflowed(), false);

  // Exceeding cap signals overflow without shifting out frame1
  assert.deepEqual(buf.push('frame4', 200), { accepted: false, overflowed: true });
  assert.equal(buf.hasOverflowed(), true);
  assert.deepEqual(buf.snapshot(), ['frame1', 'frame2', 'frame3']);

  const drained = buf.drain();
  assert.deepEqual(drained, ['frame1', 'frame2', 'frame3']);
  assert.equal(buf.length, 0);
  assert.equal(buf.getDurationMs(), 0);
  assert.equal(buf.hasOverflowed(), false);
});

test('resolveManualReadyAction prevents premature empty finish during mic startup or drain', () => {
  // User released while getUserMedia is still starting or draining -> must wait for drain
  assert.equal(
    resolveManualReadyAction({
      pendingFinishAfterReady: true,
      drainingOrStartingMic: true,
      queuedFramesCount: 0,
    }),
    'defer-until-drain'
  );
  assert.equal(
    resolveManualReadyAction({
      pendingFinishAfterReady: true,
      drainingOrStartingMic: true,
      queuedFramesCount: 5,
    }),
    'defer-until-drain'
  );
  // Drain completed with captured audio -> flush and send activityEnd now
  assert.equal(
    resolveManualReadyAction({
      pendingFinishAfterReady: true,
      drainingOrStartingMic: false,
      queuedFramesCount: 4,
    }),
    'finish-now'
  );
  // Drain completed with 0 frames -> settle empty cleanly
  assert.equal(
    resolveManualReadyAction({
      pendingFinishAfterReady: true,
      drainingOrStartingMic: false,
      queuedFramesCount: 0,
    }),
    'finish-empty'
  );
  // Normal speaking turn still open -> stream live
  assert.equal(
    resolveManualReadyAction({
      pendingFinishAfterReady: false,
      drainingOrStartingMic: false,
      queuedFramesCount: 3,
    }),
    'stream-live'
  );
});

test('BoundedManualPcmBuffer rejects zero/NaN duration frames and clamps NaN maxDurationMs', () => {
  const buf = new BoundedManualPcmBuffer(Number.NaN);
  assert.equal(buf.push('AAAA', 0).accepted, false);
  assert.equal(buf.push('AAAA', -10).accepted, false);
  assert.equal(buf.push('AAAA', Number.NaN).accepted, false);
  assert.equal(buf.length, 0);
  assert.equal(buf.push('AAAA', 40).accepted, true);
  assert.equal(buf.length, 1);
});
