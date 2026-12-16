import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AUDIO_PIPELINE_STALL_MS,
  AUTO_RECONNECT_MAX_ATTEMPTS,
  HEARTBEAT_PONG_TIMEOUT_MS,
  INPUT_TRANSCRIPT_HANG_TIMEOUT_MS,
  LiveSessionHealthMonitor,
  MIC_CLIPPING_RATIO_THRESHOLD,
  MIC_LOW_PEAK_THRESHOLD,
  MIC_LOW_SUSTAINED_MS,
  PLAYBACK_ORPHAN_GRACE_MS,
  PROACTIVE_ROTATE_IDLE_MS,
  PROACTIVE_SESSION_ROTATE_MS,
  SPEAKING_FAST_COOLDOWN_MS,
  TELEMETRY_UNDERRUN_WINDOW_MS,
  computeAutoReconnectBackoffMs,
  shouldDropStrayAutoInputTranscript,
} from './liveHealthMonitor.ts';

const baseTick = {
  turnMode: 'auto' as const,
  liveReady: true,
  isMuted: false,
  isReconnecting: false,
  isDocumentVisible: true,
  isSpeechGateOpen: false,
  needsProactiveClientRotation: true,
  activeLiveSourcesCount: 0,
  modelResponding: false,
  hasPendingInputTranscript: false,
  hasPendingOutputTranscript: false,
};

test('LiveSessionHealthMonitor detects half-open WebSocket when consecutive pongs are missed', () => {
  const monitor = new LiveSessionHealthMonitor();
  monitor.resetSession(1_000);
  monitor.onAudioFrame(1_000, false);

  // Healthy ping/pong stays quiet
  monitor.onPingSent(16_000);
  monitor.onPongReceived(16_120);
  monitor.onAudioFrame(17_000, false);
  assert.equal(monitor.evaluateTick({ ...baseTick, now: 17_000 }).kind, 'none');

  // First missed ping -> still gives grace until second ping fails
  monitor.onPingSent(31_000);
  monitor.onAudioFrame(45_000, false);
  assert.equal(monitor.evaluateTick({ ...baseTick, now: 45_000 }).kind, 'none');

  // Second ping sent without prior pong -> triggers reconnect after grace
  monitor.onPingSent(46_000);
  monitor.onAudioFrame(46_000 + HEARTBEAT_PONG_TIMEOUT_MS, false);
  const action = monitor.evaluateTick({
    ...baseTick,
    now: 46_000 + HEARTBEAT_PONG_TIMEOUT_MS,
  });
  assert.equal(action.kind, 'reconnect-heartbeat-timeout');
});

test('LiveSessionHealthMonitor clears orphaned playback only when model is no longer responding', () => {
  const monitor = new LiveSessionHealthMonitor();
  monitor.resetSession(1_000);
  monitor.onPlaybackScheduled(2_000, 1_500); // expected end at 3_500

  // Still playing within grace -> no action
  assert.equal(
    monitor.evaluateTick({
      ...baseTick,
      now: 4_000,
      activeLiveSourcesCount: 1,
    }).kind,
    'none'
  );

  // Past grace but model is still streaming audio -> do NOT cut off mid-response
  assert.equal(
    monitor.evaluateTick({
      ...baseTick,
      now: 3_500 + PLAYBACK_ORPHAN_GRACE_MS + 100,
      activeLiveSourcesCount: 1,
      modelResponding: true,
    }).kind,
    'none'
  );

  // Past grace and model finished responding -> force clear orphaned sources
  const action = monitor.evaluateTick({
    ...baseTick,
    now: 3_500 + PLAYBACK_ORPHAN_GRACE_MS + 100,
    activeLiveSourcesCount: 1,
    modelResponding: false,
  });
  assert.equal(action.kind, 'clear-orphaned-playback');
});

test('LiveSessionHealthMonitor detects stalled mic pipeline only when visible and unmuted', () => {
  const monitor = new LiveSessionHealthMonitor();
  monitor.resetSession(1_000);
  monitor.onAudioFrame(2_000, false);

  // Muted -> no audio recovery
  assert.equal(
    monitor.evaluateTick({
      ...baseTick,
      now: 2_000 + AUDIO_PIPELINE_STALL_MS + 500,
      isMuted: true,
    }).kind,
    'none'
  );

  // Hidden tab -> no audio recovery until visible
  assert.equal(
    monitor.evaluateTick({
      ...baseTick,
      now: 2_000 + AUDIO_PIPELINE_STALL_MS + 500,
      isDocumentVisible: false,
    }).kind,
    'none'
  );

  // Visible + unmuted + stalled -> triggers recovery
  const action = monitor.evaluateTick({
    ...baseTick,
    now: 2_000 + AUDIO_PIPELINE_STALL_MS + 500,
  });
  assert.equal(action.kind, 'recover-audio-pipeline');

  // Cooldown prevents thrashing on immediate next tick
  assert.equal(
    monitor.evaluateTick({
      ...baseTick,
      now: 2_000 + AUDIO_PIPELINE_STALL_MS + 1_500,
    }).kind,
    'none'
  );
});

test('LiveSessionHealthMonitor never falsely reconnects on noise bursts or long spoken sentences, and only reconnects genuinely hung turns after silence', () => {
  const monitor = new LiveSessionHealthMonitor();
  monitor.resetSession(1_000);

  // Multiple ambient noise bursts (e.g. laughs, coughs, clinks opening speech gate) must NEVER trigger reconnect
  for (let i = 0; i < 5; i++) {
    const start = 2_000 + i * 10_000;
    monitor.onAudioFrame(start, true);
    monitor.onAudioFrame(start + 1_100, true);
    monitor.onAudioFrame(start + 1_200, false);
    monitor.onAudioFrame(start + 8_500, false);
    assert.equal(
      monitor.evaluateTick({ ...baseTick, now: start + 8_500 }).kind,
      'none'
    );
  }

  // Long 22-second spoken sentence streaming inputTranscript words must NEVER reconnect mid-sentence
  monitor.resetSession(60_000);
  monitor.onAudioFrame(61_000, true);
  monitor.onServerInputTranscript(62_000);
  monitor.onAudioFrame(70_000, true);
  monitor.onServerInputTranscript(70_000);
  monitor.onAudioFrame(79_000, true);
  monitor.onServerInputTranscript(79_000);
  assert.equal(
    monitor.evaluateTick({
      ...baseTick,
      now: 82_000,
      isSpeechGateOpen: true,
      hasPendingInputTranscript: true,
      hasPendingOutputTranscript: false,
    }).kind,
    'none'
  );

  // Even 17s after first word, if speech gate is still open, do NOT cut off the user
  monitor.onAudioFrame(96_000, true);
  assert.equal(
    monitor.evaluateTick({
      ...baseTick,
      now: 96_000,
      isSpeechGateOpen: true,
      hasPendingInputTranscript: true,
      hasPendingOutputTranscript: false,
    }).kind,
    'none'
  );

  // User finishes speaking (gate closes) and zero words/output/turnComplete arrive for 16s -> genuinely hung
  const hungTime = 79_000 + INPUT_TRANSCRIPT_HANG_TIMEOUT_MS + 500;
  monitor.onAudioFrame(hungTime, false);
  const hungAction = monitor.evaluateTick({
    ...baseTick,
    now: hungTime,
    isSpeechGateOpen: false,
    hasPendingInputTranscript: true,
    hasPendingOutputTranscript: false,
  });
  assert.equal(hungAction.kind, 'reconnect-upstream-stall');
});

test('LiveSessionHealthMonitor proactively rotates direct Gemini sessions when idle, and skips rotation for Soniox-backed sessions', () => {
  const monitor = new LiveSessionHealthMonitor();
  monitor.resetSession(1_000);
  const pastThreshold = 1_000 + PROACTIVE_SESSION_ROTATE_MS + 5_000;

  // User currently speaking -> do NOT rotate mid-sentence
  monitor.onAudioFrame(pastThreshold - 200, true);
  assert.equal(
    monitor.evaluateTick({
      ...baseTick,
      now: pastThreshold,
      isSpeechGateOpen: true,
    }).kind,
    'none'
  );

  // Idle past threshold, but Soniox-backed session handles Gemini rotation on server -> no client reconnect
  monitor.onAudioFrame(pastThreshold, false);
  monitor.onServerTurnEnded(pastThreshold);
  const idleTime = pastThreshold + PROACTIVE_ROTATE_IDLE_MS + 100;
  monitor.onAudioFrame(idleTime, false);
  assert.equal(
    monitor.evaluateTick({
      ...baseTick,
      now: idleTime,
      needsProactiveClientRotation: false,
    }).kind,
    'none'
  );

  // Direct Gemini Live session idle past threshold -> rotate cleanly
  const rotateAction = monitor.evaluateTick({
    ...baseTick,
    now: idleTime,
    needsProactiveClientRotation: true,
  });
  assert.equal(rotateAction.kind, 'proactive-rotate');
});

test('computeAutoReconnectBackoffMs scales smoothly and caps without giving up prematurely', () => {
  assert.ok(AUTO_RECONNECT_MAX_ATTEMPTS >= 10);
  const d0 = computeAutoReconnectBackoffMs(0);
  const d3 = computeAutoReconnectBackoffMs(3);
  const d10 = computeAutoReconnectBackoffMs(10);
  assert.ok(d0 >= 300 && d0 <= 500);
  assert.ok(d3 > d0);
  assert.ok(d10 <= 10_000);
});

test('shouldDropStrayAutoInputTranscript drops phantom auto transcripts without affecting manual mode', () => {
  assert.equal(
    shouldDropStrayAutoInputTranscript({
      turnMode: 'auto',
      hasSentSpeechSinceTurnReset: false,
      activeLiveSourcesCount: 0,
      modelResponding: false,
    }),
    true
  );
  assert.equal(
    shouldDropStrayAutoInputTranscript({
      turnMode: 'auto',
      hasSentSpeechSinceTurnReset: true,
      activeLiveSourcesCount: 0,
      modelResponding: false,
    }),
    false
  );
  assert.equal(
    shouldDropStrayAutoInputTranscript({
      turnMode: 'manual',
      hasSentSpeechSinceTurnReset: false,
      activeLiveSourcesCount: 0,
      modelResponding: false,
    }),
    false
  );
});

test('LiveSessionHealthMonitor tracks pending input per turnId and refreshes deadline on server turnProgress', () => {
  const monitor = new LiveSessionHealthMonitor();
  monitor.resetSession(1_000);

  // Turn 1 receives input at t=2_000; Turn 2 runs and completes at t=5_000
  monitor.onAudioFrame(2_000, false);
  monitor.onServerInputTranscript(2_000, 1);
  monitor.onServerInputTranscript(3_000, 2);
  monitor.onServerOutputOrAudio(4_000, 2);
  monitor.onServerTurnEnded(5_000, 2);

  // Server sends turnProgress for Turn 1 at t=15_000 (e.g. retrying on fresh Gemini session)
  monitor.onAudioFrame(15_000, false);
  monitor.onServerTurnProgress(15_000, 1);

  // At t=2_000 + INPUT_TRANSCRIPT_HANG_TIMEOUT_MS + 500, Turn 1 must NOT be killed because
  // turnProgress refreshed its deadline at t=15_000
  const postProgressCheck = 2_000 + INPUT_TRANSCRIPT_HANG_TIMEOUT_MS + 500;
  monitor.onAudioFrame(postProgressCheck, false);
  assert.equal(
    monitor.evaluateTick({
      ...baseTick,
      now: postProgressCheck,
      hasPendingInputTranscript: true,
      hasPendingOutputTranscript: false,
    }).kind,
    'none'
  );

  // If Turn 1 truly stalls past INPUT_TRANSCRIPT_HANG_TIMEOUT_MS after t=15_000, Turn 2's
  // earlier completion must NOT have blinded stall detection for Turn 1
  const trueStallTime = 15_000 + INPUT_TRANSCRIPT_HANG_TIMEOUT_MS + 500;
  monitor.onAudioFrame(trueStallTime, false);
  const action = monitor.evaluateTick({
    ...baseTick,
    now: trueStallTime,
    hasPendingInputTranscript: true,
    hasPendingOutputTranscript: false,
  });
  assert.equal(action.kind, 'reconnect-upstream-stall');
});

test('LiveSessionHealthMonitor recovers from 0-frame startup mic stall once markMicPipelineStarted is called', () => {
  const monitor = new LiveSessionHealthMonitor();
  monitor.resetAll(1_000);
  monitor.markMicPipelineStarted(1_500);

  // Before stall threshold -> no action
  assert.equal(
    monitor.evaluateTick({ ...baseTick, now: 1_500 + AUDIO_PIPELINE_STALL_MS - 500 }).kind,
    'none'
  );

  // Zero audio frames arrived past AUDIO_PIPELINE_STALL_MS -> triggers recovery
  assert.equal(
    monitor.evaluateTick({ ...baseTick, now: 1_500 + AUDIO_PIPELINE_STALL_MS + 100 }).kind,
    'recover-audio-pipeline'
  );
});

test('LiveSessionHealthMonitor preserves expectedPlaybackEndAt across resetSession and waits for post-speech grace before stall reconnect', () => {
  const monitor = new LiveSessionHealthMonitor();
  monitor.resetAll(1_000);
  monitor.onPlaybackScheduled(2_000, 3_000); // expectedPlaybackEndAt = 5_000

  // Reconnect resetSession must NOT wipe client-local expectedPlaybackEndAt
  monitor.resetSession(3_000);
  // Past expectedPlaybackEndAt + PLAYBACK_ORPHAN_GRACE_MS -> clears orphaned playback
  const orphanCheck = monitor.evaluateTick({
    ...baseTick,
    now: 5_000 + PLAYBACK_ORPHAN_GRACE_MS + 500,
    activeLiveSourcesCount: 1,
  });
  assert.equal(orphanCheck.kind, 'clear-orphaned-playback');

  // After a >=20s utterance, closing speech gate 1s ago must wait for >=3s post-speech silence grace
  monitor.resetAll(10_000);
  monitor.onServerInputTranscript(10_500, 1);
  monitor.onAudioFrame(32_000, true);
  monitor.onAudioFrame(33_000, false); // only 1s after last speech activity
  assert.equal(
    monitor.evaluateTick({
      ...baseTick,
      now: 33_000,
      isSpeechGateOpen: false,
      hasPendingInputTranscript: true,
    }).kind,
    'none'
  );

  // Once >=3s of silence elapsed past last speech AND >=20s past transcript -> reconnect
  monitor.onAudioFrame(35_500, false);
  assert.equal(
    monitor.evaluateTick({
      ...baseTick,
      now: 35_500,
      isSpeechGateOpen: false,
      hasPendingInputTranscript: true,
    }).kind,
    'reconnect-upstream-stall'
  );
});

test('LiveSessionHealthMonitor tracks rolling SNR, clipping ratio (>0.015), and sustained low-level mic alert (>2000ms)', () => {
  assert.equal(MIC_CLIPPING_RATIO_THRESHOLD, 0.015);
  assert.equal(MIC_LOW_PEAK_THRESHOLD, 0.008);
  assert.equal(MIC_LOW_SUSTAINED_MS, 2_000);

  const monitor = new LiveSessionHealthMonitor();
  monitor.resetAll(1_000);

  // Initial snapshot before any frames
  const initSnap = monitor.getTelemetrySnapshot(1_000);
  assert.equal(initSnap.snrDb, null);
  assert.equal(initSnap.clippingRatio, 0);
  assert.equal(initSnap.micClipping, false);
  assert.equal(initSnap.micLowWarning, false);

  // Active speech with healthy peak & 18 dB SNR, clipping ratio 0.02 (> 0.015)
  monitor.recordAudioFrameMetrics({
    rms: 0.08,
    noiseFloor: 0.01,
    snrDb: 18,
    peak: 0.99,
    clippedSamples: 10,
    sampleCount: 500,
    isSpeechActive: true,
    isManualActive: false,
    nowMs: 2_000,
  });
  const clipSnap = monitor.getTelemetrySnapshot(2_000);
  assert.ok(Math.abs((clipSnap.snrDb ?? 0) - 18) < 1e-6);
  assert.ok(Math.abs(clipSnap.clippingRatio - 0.02) < 1e-6);
  assert.equal(clipSnap.micClipping, true);
  assert.equal(clipSnap.micLowWarning, false);

  // After 5s rolling window passes with clean speech, clipping clears
  monitor.recordAudioFrameMetrics({
    rms: 0.05,
    noiseFloor: 0.005,
    snrDb: 20,
    peak: 0.25,
    clippedSamples: 0,
    sampleCount: 320,
    isSpeechActive: true,
    isManualActive: false,
    nowMs: 8_000,
  });
  const cleanSnap = monitor.getTelemetrySnapshot(8_000);
  assert.equal(cleanSnap.micClipping, false);
  assert.equal(cleanSnap.clippingRatio, 0);
  assert.ok(Math.abs((cleanSnap.snrDb ?? 0) - 20) < 1e-6);

  // Sustained low-level mic (peak < 0.008) during active manual PTT:
  // <= 2000ms does not trigger yet; > 2000ms triggers micLowWarning; healthy peak clears it
  monitor.recordAudioFrameMetrics({
    rms: 0.002,
    noiseFloor: 0.001,
    snrDb: 6,
    peak: 0.004,
    clippedSamples: 0,
    sampleCount: 320,
    isSpeechActive: false,
    isManualActive: true,
    nowMs: 10_000,
  });
  monitor.recordAudioFrameMetrics({
    rms: 0.002,
    noiseFloor: 0.001,
    snrDb: 6,
    peak: 0.004,
    clippedSamples: 0,
    sampleCount: 320,
    isSpeechActive: false,
    isManualActive: true,
    nowMs: 12_000, // exact 2000ms
  });
  assert.equal(monitor.getTelemetrySnapshot(12_000).micLowWarning, false);

  monitor.recordAudioFrameMetrics({
    rms: 0.002,
    noiseFloor: 0.001,
    snrDb: 6,
    peak: 0.004,
    clippedSamples: 0,
    sampleCount: 320,
    isSpeechActive: false,
    isManualActive: true,
    nowMs: 12_100, // 2100ms > 2000ms
  });
  assert.equal(monitor.getTelemetrySnapshot(12_100).micLowWarning, true);

  // Healthy peak clears micLowWarning immediately
  monitor.recordAudioFrameMetrics({
    rms: 0.05,
    noiseFloor: 0.001,
    snrDb: 30,
    peak: 0.12,
    clippedSamples: 0,
    sampleCount: 320,
    isSpeechActive: true,
    isManualActive: true,
    nowMs: 12_200,
  });
  assert.equal(monitor.getTelemetrySnapshot(12_200).micLowWarning, false);

  // Idle silence (<0.008 peak while neither speech nor PTT active) never triggers micLowWarning
  monitor.recordAudioFrameMetrics({
    rms: 0.0005,
    noiseFloor: 0.0005,
    snrDb: 0,
    peak: 0.001,
    clippedSamples: 0,
    sampleCount: 320,
    isSpeechActive: false,
    isManualActive: false,
    nowMs: 20_000,
  });
  monitor.recordAudioFrameMetrics({
    rms: 0.0005,
    noiseFloor: 0.0005,
    snrDb: 0,
    peak: 0.001,
    clippedSamples: 0,
    sampleCount: 320,
    isSpeechActive: false,
    isManualActive: false,
    nowMs: 25_000,
  });
  assert.equal(monitor.getTelemetrySnapshot(25_000).micLowWarning, false);
});

test('LiveSessionHealthMonitor counts playback underruns and gap ms over a rolling 60s window', () => {
  assert.equal(TELEMETRY_UNDERRUN_WINDOW_MS, 60_000);
  const monitor = new LiveSessionHealthMonitor();
  monitor.resetAll(1_000);

  monitor.recordPlaybackUnderrun(55, 10_000);
  monitor.recordPlaybackUnderrun(120, 35_000);
  monitor.recordPlaybackUnderrun(0, 36_000); // ignored

  const snap1 = monitor.getTelemetrySnapshot(40_000);
  assert.equal(snap1.playbackUnderrunCount, 2);
  assert.equal(snap1.playbackUnderrunGapMs, 175);

  // At t=75_000, first underrun (t=10_000) aged past 60s window; only second remains
  const snap2 = monitor.getTelemetrySnapshot(75_000);
  assert.equal(snap2.playbackUnderrunCount, 1);
  assert.equal(snap2.playbackUnderrunGapMs, 120);

  // At t=100_000, both aged out
  const snap3 = monitor.getTelemetrySnapshot(100_000);
  assert.equal(snap3.playbackUnderrunCount, 0);
  assert.equal(snap3.playbackUnderrunGapMs, 0);
});

test('LiveSessionHealthMonitor rate-limits speakingFast advisory (<=1 per 120s) only when wpm > 180 and avgConfidence < 0.78', () => {
  assert.equal(SPEAKING_FAST_COOLDOWN_MS, 120_000);
  const monitor = new LiveSessionHealthMonitor();
  monitor.resetAll(1_000);

  // Fast but high confidence (>= 0.78) -> no advisory
  assert.equal(
    monitor.recordSpeakingRate({ wpm: 205, avgConfidence: 0.85, nowMs: 5_000 }),
    false
  );
  assert.equal(monitor.getTelemetrySnapshot(5_000).speakingRateWpm, 205);
  assert.equal(monitor.getTelemetrySnapshot(5_000).speakingFastAdvisory, false);

  // Low confidence but normal speed (<= 180) -> no advisory
  assert.equal(
    monitor.recordSpeakingRate({ wpm: 180, avgConfidence: 0.62, nowMs: 8_000 }),
    false
  );
  assert.equal(monitor.getTelemetrySnapshot(8_000).speakingFastAdvisory, false);

  // Fast (> 180) AND low confidence (< 0.78) -> fires advisory
  assert.equal(
    monitor.recordSpeakingRate({ wpm: 198, avgConfidence: 0.68, nowMs: 10_000 }),
    true
  );
  assert.equal(monitor.getTelemetrySnapshot(10_000).speakingFastAdvisory, true);

  // Repeated fast+low-conf within 120s cooldown -> suppressed
  assert.equal(
    monitor.recordSpeakingRate({ wpm: 215, avgConfidence: 0.55, nowMs: 70_000 }),
    false
  );
  assert.equal(monitor.getTelemetrySnapshot(70_000).speakingFastAdvisory, false);

  // Once 120s cooldown passes (with omitted avgConfidence defaulting to 0 < 0.78) -> fires again
  assert.equal(
    monitor.recordSpeakingRate({ wpm: 195, nowMs: 130_000 }),
    true
  );
  assert.equal(monitor.getTelemetrySnapshot(130_000).speakingFastAdvisory, true);
});

test('LiveSessionHealthMonitor.updateConfig adjusts micStallTimeoutMs and inputHangTimeoutMs live', () => {
  const monitor = new LiveSessionHealthMonitor();
  monitor.resetAll(1_000);
  monitor.updateConfig({
    micStallTimeoutMs: 2_500,
    inputHangTimeoutMs: 7_000,
  });

  monitor.onAudioFrame(2_000, false);
  // Before custom 2500ms stall -> none
  assert.equal(
    monitor.evaluateTick({ ...baseTick, now: 4_400 }).kind,
    'none'
  );
  // At 2500ms stall (well below default 6000ms) -> recovers audio pipeline
  assert.equal(
    monitor.evaluateTick({ ...baseTick, now: 4_500 }).kind,
    'recover-audio-pipeline'
  );

  // Custom 7000ms input hang timeout
  monitor.resetAll(10_000);
  monitor.onServerInputTranscript(11_000, 1);
  monitor.onAudioFrame(12_000, true);
  monitor.onAudioFrame(17_900, false);
  assert.equal(
    monitor.evaluateTick({
      ...baseTick,
      now: 17_900,
      hasPendingInputTranscript: true,
    }).kind,
    'none'
  );
  monitor.onAudioFrame(18_100, false);
  assert.equal(
    monitor.evaluateTick({
      ...baseTick,
      now: 18_100,
      hasPendingInputTranscript: true,
    }).kind,
    'reconnect-upstream-stall'
  );
});
