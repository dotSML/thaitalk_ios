import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AdaptiveEchoShield,
  computeFrameRms,
  computePlaybackHardwareTailMs,
  ECHO_DECAY_MAX_MS,
  ECHO_DECAY_MIN_MS,
  ECHO_DECAY_QUIET_MS,
  isFullDuplexLiveSession,
} from './echoShieldLogic.ts';

test('computeFrameRms and computePlaybackHardwareTailMs return accurate bounds', () => {
  assert.equal(computeFrameRms(new Float32Array(0)), 0);
  assert.equal(computeFrameRms(new Float32Array(64)), 0);
  const half = new Float32Array(128).fill(0.5);
  assert.ok(Math.abs(computeFrameRms(half) - 0.5) < 1e-6);

  // Unreported mobile outputLatency still enforces 120ms hardware buffer minimum
  assert.equal(computePlaybackHardwareTailMs(0, 0), 120);
  assert.equal(computePlaybackHardwareTailMs(0.02, 0.22), 240);
  assert.equal(computePlaybackHardwareTailMs(0.1, 0.8), 480);
});

test('AdaptiveEchoShield skips shielding in Text-Only (voiceOutputMuted) mode when no external audio plays', () => {
  const shield = new AdaptiveEchoShield();
  const res = shield.evaluate({
    now: 1000,
    turnMode: 'auto',
    voiceOutputMuted: true,
    modelResponding: true,
    modelRespondingAt: 950,
    activeLiveSourcesCount: 0,
    isExternalPlaybackActive: false,
    playbackEndedAt: 0,
    forcedHoldUntil: 0,
    frameRms: 0.04,
    noiseFloor: 0.005,
  });
  assert.equal(res.shielded, false);
  assert.equal(res.reason, 'open');
  assert.equal(res.justReopened, false);
});

test('AdaptiveEchoShield reopens cleanly in a quiet room after 3 consecutive settled frames', () => {
  const shield = new AdaptiveEchoShield();
  const base = {
    turnMode: 'auto' as const,
    voiceOutputMuted: false,
    modelResponding: false,
    modelRespondingAt: 0,
    activeLiveSourcesCount: 0,
    isExternalPlaybackActive: false,
    playbackEndedAt: 2000,
    forcedHoldUntil: 0,
    noiseFloor: 0.005,
  };

  // While playback is active -> shielded
  const active = shield.evaluate({
    ...base,
    now: 1950,
    activeLiveSourcesCount: 1,
    playbackEndedAt: 0,
    frameRms: 0.08,
  });
  assert.equal(active.shielded, true);
  assert.equal(active.reason, 'active-playback');

  // Inside 360ms decay floor -> still shielded even if mic is silent
  const floor = shield.evaluate({
    ...base,
    now: 2000 + ECHO_DECAY_MIN_MS - 20,
    frameRms: 0.003,
  });
  assert.equal(floor.shielded, true);
  assert.equal(floor.reason, 'decay-tail');

  // First two quiet frames after floor -> still requires 3rd consecutive quiet frame
  const q1 = shield.evaluate({
    ...base,
    now: 2000 + ECHO_DECAY_MIN_MS + 10,
    frameRms: 0.004,
  });
  assert.equal(q1.shielded, true);

  const q2 = shield.evaluate({
    ...base,
    now: 2000 + ECHO_DECAY_MIN_MS + 30,
    frameRms: 0.004,
  });
  assert.equal(q2.shielded, true);

  // Third consecutive quiet frame -> reopens immediately and signals justReopened
  const q3 = shield.evaluate({
    ...base,
    now: 2000 + ECHO_DECAY_MIN_MS + 55,
    frameRms: 0.004,
  });
  assert.equal(q3.shielded, false);
  assert.equal(q3.reason, 'open');
  assert.equal(q3.justReopened, true);

  // Subsequent frame stays open with justReopened = false
  const next = shield.evaluate({
    ...base,
    now: 2000 + ECHO_DECAY_MIN_MS + 80,
    frameRms: 0.06,
  });
  assert.equal(next.shielded, false);
  assert.equal(next.justReopened, false);
});

test('AdaptiveEchoShield holds until 920ms cap in an echoey room with lingering speaker reverb', () => {
  const shield = new AdaptiveEchoShield();
  const base = {
    turnMode: 'auto' as const,
    voiceOutputMuted: false,
    modelResponding: false,
    modelRespondingAt: 0,
    activeLiveSourcesCount: 0,
    isExternalPlaybackActive: false,
    playbackEndedAt: 5000,
    forcedHoldUntil: 0,
    noiseFloor: 0.006,
  };

  // Loud room reverb at 420ms and 760ms -> keeps shield locked
  assert.equal(
    shield.evaluate({ ...base, now: 5420, frameRms: 0.045 }).shielded,
    true
  );
  assert.equal(
    shield.evaluate({ ...base, now: 5760, frameRms: 0.032 }).shielded,
    true
  );

  // At 920ms hard cap -> unlocks cleanly so user is never stuck muted
  const unlocked = shield.evaluate({
    ...base,
    now: 5000 + ECHO_DECAY_MAX_MS,
    frameRms: 0.03,
  });
  assert.equal(unlocked.shielded, false);
  assert.equal(unlocked.justReopened, true);
});

test('AdaptiveEchoShield respects external playback and forced interruption hold', () => {
  const shield = new AdaptiveEchoShield();
  const ext = shield.evaluate({
    now: 1000,
    turnMode: 'auto',
    voiceOutputMuted: true,
    modelResponding: false,
    modelRespondingAt: 0,
    activeLiveSourcesCount: 0,
    isExternalPlaybackActive: true,
    playbackEndedAt: 0,
    forcedHoldUntil: 0,
    frameRms: 0.002,
    noiseFloor: 0.005,
  });
  assert.equal(ext.shielded, true);

  const forced = shield.evaluate({
    now: 1100,
    turnMode: 'auto',
    voiceOutputMuted: false,
    modelResponding: false,
    modelRespondingAt: 0,
    activeLiveSourcesCount: 0,
    isExternalPlaybackActive: false,
    playbackEndedAt: 0,
    forcedHoldUntil: 1250,
    frameRms: 0.001,
    noiseFloor: 0.005,
  });
  assert.equal(forced.shielded, true);
});

test('AdaptiveEchoShield never shields manual tap-to-speak even immediately after audio playback', () => {
  const shield = new AdaptiveEchoShield();
  const immediateAfterPlayback = shield.evaluate({
    now: 2050,
    turnMode: 'manual',
    voiceOutputMuted: false,
    modelResponding: true,
    modelRespondingAt: 2000,
    activeLiveSourcesCount: 1,
    isExternalPlaybackActive: true,
    playbackEndedAt: 2040,
    forcedHoldUntil: 2500,
    frameRms: 0.08,
    noiseFloor: 0.005,
  });
  assert.equal(immediateAfterPlayback.shielded, false);
  assert.equal(immediateAfterPlayback.reason, 'open');
});

test('AdaptiveEchoShield keeps the mic open during live playback in full-duplex Auto Live but still shields local external playback', () => {
  const shield = new AdaptiveEchoShield();
  const base = {
    turnMode: 'auto' as const,
    voiceOutputMuted: false,
    modelResponding: true,
    modelRespondingAt: 900,
    activeLiveSourcesCount: 2,
    isExternalPlaybackActive: false,
    playbackEndedAt: 950,
    forcedHoldUntil: 0,
    frameRms: 0.05,
    noiseFloor: 0.005,
    fullDuplex: true,
  };

  // Live translation playing + recent live playback end -> still open (server filters echo)
  const live = shield.evaluate({ ...base, now: 1000 });
  assert.equal(live.shielded, false);
  assert.equal(live.reason, 'open');

  // Local external replay (not known to the server) -> shielded
  const external = shield.evaluate({ ...base, now: 1010, isExternalPlaybackActive: true });
  assert.equal(external.shielded, true);
  assert.equal(external.reason, 'active-playback');

  // External replay just ended -> room-decay tail applies to it
  const tail = shield.evaluate({
    ...base,
    now: 1100,
    externalPlaybackEndedAt: 1050,
  });
  assert.equal(tail.shielded, true);
  assert.equal(tail.reason, 'decay-tail');

  // Same inputs without full duplex -> classic half-duplex shield
  const halfDuplex = new AdaptiveEchoShield().evaluate({ ...base, fullDuplex: false, now: 1000 });
  assert.equal(halfDuplex.shielded, true);
});

test('isFullDuplexLiveSession recognizes Regular, Fast, and Pro Soniox-backed auto sessions', () => {
  // Regular Live (Soniox STT + Gemini 4 Live)
  assert.equal(
    isFullDuplexLiveSession('auto', 'soniox-stt-rt-v6+gemini-4-live'),
    true
  );
  // Fast Live (Soniox STT + Soniox TTS / direct text)
  assert.equal(
    isFullDuplexLiveSession('auto', 'soniox-stt-rt-v6+soniox-tts-rt-v2'),
    true
  );
  assert.equal(
    isFullDuplexLiveSession('auto', 'soniox-stt-rt-v6+soniox-direct-text'),
    true
  );
  // Pro Live (Soniox STT + Gemini 4 Hydrogen/Neon & Claude Haiku 5.5 + Gemini 3.8 TTS / Soniox fallback / text)
  assert.equal(
    isFullDuplexLiveSession(
      'auto',
      'soniox-stt-rt-v6+gemini-4-hydrogen+gemini-3.8-tts'
    ),
    true
  );
  assert.equal(
    isFullDuplexLiveSession('auto', 'soniox-stt-rt-v6+gemini-4-hydrogen-text'),
    true
  );
  assert.equal(
    isFullDuplexLiveSession(
      'auto',
      'soniox-stt-rt-v6+gemini-4-neon+gemini-3.8-tts'
    ),
    true
  );
  assert.equal(
    isFullDuplexLiveSession('auto', 'soniox-stt-rt-v6+gemini-4-neon-text'),
    true
  );
  assert.equal(
    isFullDuplexLiveSession(
      'auto',
      'soniox-stt-rt-v6+claude-haiku-5-5+gemini-3.8-tts'
    ),
    true
  );
  assert.equal(
    isFullDuplexLiveSession(
      'auto',
      'soniox-stt-rt-v6+claude-haiku-5-5+soniox-tts-rt-v2'
    ),
    true
  );
  assert.equal(
    isFullDuplexLiveSession('auto', 'soniox-stt-rt-v6+claude-haiku-5-5-text'),
    true
  );

  // Manual turns and non-Soniox sessions do not enable full-duplex Auto Live
  assert.equal(
    isFullDuplexLiveSession(
      'manual',
      'soniox-stt-rt-v6+gemini-4-hydrogen+gemini-3.8-tts'
    ),
    false
  );
  assert.equal(
    isFullDuplexLiveSession(
      'manual',
      'soniox-stt-rt-v6+claude-haiku-5-5+gemini-3.8-tts'
    ),
    false
  );
  assert.equal(isFullDuplexLiveSession('auto', 'gemini-4-live'), false);
  assert.equal(isFullDuplexLiveSession('auto', ''), false);
});

test('isFullDuplexLiveSession disables full-duplex when AEC is confirmed off or runtime echo leak is detected', () => {
  const model = 'soniox-stt-rt-v6+gemini-4-hydrogen+gemini-3.8-tts';
  assert.equal(isFullDuplexLiveSession('auto', model, { aecStatus: 'on' }), true);
  assert.equal(
    isFullDuplexLiveSession('auto', model, { aecStatus: 'unknown' }),
    true
  );
  assert.equal(
    isFullDuplexLiveSession('auto', model, { aecStatus: 'off' }),
    false
  );
  assert.equal(
    isFullDuplexLiveSession('auto', model, {
      aecStatus: 'on',
      runtimeEchoLeak: true,
    }),
    false
  );
  assert.equal(
    isFullDuplexLiveSession('auto', model, { runtimeEchoLeak: true }),
    false
  );
});

test('computePlaybackHardwareTailMs raises fallback floor to 260ms for Bluetooth when outputLatency is unreported', () => {
  // 2-arg form (outputLatencySec, options)
  assert.equal(computePlaybackHardwareTailMs(0, { isBluetooth: true }), 260);
  assert.equal(
    computePlaybackHardwareTailMs(undefined, { isBluetooth: true }),
    260
  );
  assert.equal(computePlaybackHardwareTailMs(0.32, { isBluetooth: true }), 320);

  // 3-arg form (baseLatencySec, outputLatencySec, options)
  assert.equal(
    computePlaybackHardwareTailMs(0.01, 0, { isBluetooth: true }),
    260
  );
  assert.equal(
    computePlaybackHardwareTailMs(0.01, undefined, { isBluetooth: true }),
    260
  );
  assert.equal(
    computePlaybackHardwareTailMs(0.02, 0.3, { isBluetooth: true }),
    320
  );
  assert.equal(
    computePlaybackHardwareTailMs(0.01, 0, { isBluetooth: false }),
    120
  );
});

test('AdaptiveEchoShield uses 60ms quiet settle duration across ScriptProcessor and worklet frame sizes', () => {
  assert.equal(ECHO_DECAY_QUIET_MS, 60);
  const shield = new AdaptiveEchoShield();
  const base = {
    turnMode: 'auto' as const,
    voiceOutputMuted: false,
    modelResponding: false,
    modelRespondingAt: 0,
    activeLiveSourcesCount: 0,
    isExternalPlaybackActive: false,
    playbackEndedAt: 2000,
    forcedHoldUntil: 0,
    noiseFloor: 0.005,
  };

  // Engage shield during active playback
  assert.equal(
    shield.evaluate({ ...base, now: 1950, activeLiveSourcesCount: 1, playbackEndedAt: 0, frameRms: 0.08 }).shielded,
    true
  );

  // With 42.7ms ScriptProcessor frames: 1st quiet frame (42.7ms < 60ms) stays shielded, 2nd (85.3ms >= 60ms) reopens
  const sp1 = shield.evaluate({
    ...base,
    now: 2000 + ECHO_DECAY_MIN_MS + 10,
    frameRms: 0.004,
    frameDurationMs: 42.67,
  });
  assert.equal(sp1.shielded, true);

  const sp2 = shield.evaluate({
    ...base,
    now: 2000 + ECHO_DECAY_MIN_MS + 53,
    frameRms: 0.004,
    frameDurationMs: 42.67,
  });
  assert.equal(sp2.shielded, false);
  assert.equal(sp2.justReopened, true);
});

test('AdaptiveEchoShield.updateConfig adjusts decayMinMs/decayMaxMs live and isFullDuplexLiveSession honors duplexMode override', () => {
  const shield = new AdaptiveEchoShield();
  shield.updateConfig({ decayMinMs: 120, decayMaxMs: 300 });
  const base = {
    turnMode: 'auto' as const,
    voiceOutputMuted: false,
    modelResponding: false,
    modelRespondingAt: 0,
    activeLiveSourcesCount: 0,
    isExternalPlaybackActive: false,
    playbackEndedAt: 2000,
    forcedHoldUntil: 0,
    noiseFloor: 0.005,
  };

  // Still shielded before 120ms min
  assert.equal(
    shield.evaluate({ ...base, now: 2100, frameRms: 0.002 }).shielded,
    true
  );
  // Loud room reverb held until 300ms custom max, then unlocks at 300ms (well before 920ms default)
  assert.equal(
    shield.evaluate({ ...base, now: 2260, frameRms: 0.05 }).shielded,
    true
  );
  const unlocked = shield.evaluate({ ...base, now: 2300, frameRms: 0.05 });
  assert.equal(unlocked.shielded, false);
  assert.equal(unlocked.justReopened, true);

  // Forced full-duplex / half-duplex overrides
  assert.equal(
    isFullDuplexLiveSession('auto', 'gemini-4-live', {
      aecStatus: 'off',
      duplexMode: 'full-duplex',
    }),
    true
  );
  assert.equal(
    isFullDuplexLiveSession('manual', 'soniox-stt-rt-v6', {
      duplexMode: 'full-duplex',
    }),
    false
  );
  assert.equal(
    isFullDuplexLiveSession('auto', 'soniox-stt-rt-v6+gemini-4-hydrogen', {
      aecStatus: 'on',
      duplexMode: 'half-duplex',
    }),
    false
  );
});
