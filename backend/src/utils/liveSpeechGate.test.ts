import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LiveSpeechGate,
  SPEECH_GATE_HANGOVER_MS,
  SPEECH_GATE_PLAYBACK_FRAMES_REQUIRED,
  SPEECH_GATE_PLAYBACK_HANGOVER_MS,
  SPEECH_GATE_PLAYBACK_ONSET_MS,
  SPEECH_GATE_PRE_ROLL_MS,
  SPEECH_GATE_SOFT_ONSET_MS,
  applyPcm16FadeOutBase64,
  coalescePcm16Base64Chunks,
} from './liveSpeechGate.ts';
import {
  decodeBase64ToBytes,
  float32ToInt16Base64,
  pcmBase64ToFloat32,
} from './audioCodec.ts';

test('LiveSpeechGate sends pure digital silence while idle and flushes bounded 400ms pre-roll on speech onset', () => {
  const gate = new LiveSpeechGate();

  // Feed 15 idle 40ms frames (600ms total > 400ms pre-roll cap)
  for (let i = 0; i < 15; i++) {
    const res = gate.evaluateFrame({
      pcmBase64: `raw-${i}`,
      silenceBase64: 'ZERO',
      samples16kLength: 640, // 40ms @ 16kHz
      frameRms: 0.003,
      noiseFloor: 0.003,
      isProcessorSpeech: false,
    });
    assert.deepEqual(res.framesToSend, ['ZERO']);
    assert.equal(res.gateOpen, false);
    assert.equal(res.hasSpeechInTurn, false);
  }

  // Frame 15 triggers speech -> flushes last ~400ms (10 frames: raw-5..raw-14) + current raw-15
  const onset = gate.evaluateFrame({
    pcmBase64: 'raw-15',
    silenceBase64: 'ZERO',
    samples16kLength: 640,
    frameRms: 0.04,
    noiseFloor: 0.003,
    isProcessorSpeech: true,
  });

  const expectedPreRollCount = Math.round(SPEECH_GATE_PRE_ROLL_MS / 40);
  assert.equal(onset.gateOpen, true);
  assert.equal(onset.hasSpeechInTurn, true);
  assert.equal(onset.framesToSend.length, expectedPreRollCount + 1);
  assert.equal(onset.framesToSend[0], 'raw-5');
  assert.equal(onset.framesToSend[onset.framesToSend.length - 1], 'raw-15');
});

test('LiveSpeechGate repays flushed pre-roll by skipping later idle silence so audio stays 1:1 with real time', () => {
  const gate = new LiveSpeechGate({ hangoverMs: 0, preRollMs: 200 });

  // 10 x 20ms idle frames (200ms pre-roll window); each sends silence while buffering raw audio.
  for (let i = 0; i < 10; i++) {
    const idle = gate.evaluateFrame({
      pcmBase64: `idle-${i}`,
      silenceBase64: 'ZERO',
      samples16kLength: 320,
      frameDurationMs: 20,
      frameRms: 0.001,
      noiseFloor: 0.001,
      isProcessorSpeech: false,
    });
    assert.deepEqual(idle.framesToSend, ['ZERO']);
  }

  // Onset flushes 10 pre-roll frames + current frame (11 frames = 220ms for a 20ms tick).
  const onset = gate.evaluateFrame({
    pcmBase64: 'speech',
    silenceBase64: 'ZERO',
    samples16kLength: 320,
    frameDurationMs: 20,
    frameRms: 0.05,
    noiseFloor: 0.001,
    isProcessorSpeech: true,
    applyBoundaryFade: false,
  });
  assert.equal(onset.gateOpen, true);
  assert.equal(onset.framesToSend.length, 11);

  // The next 10 closed frames must skip silence to repay the 200ms pre-roll debt,
  // then normal silence resumes on the 11th frame.
  for (let i = 0; i < 10; i++) {
    const repay = gate.evaluateFrame({
      pcmBase64: `idle-after-${i}`,
      silenceBase64: 'ZERO',
      samples16kLength: 320,
      frameDurationMs: 20,
      frameRms: 0.001,
      noiseFloor: 0.001,
      isProcessorSpeech: false,
      applyBoundaryFade: false,
    });
    assert.equal(repay.gateOpen, false);
    assert.deepEqual(repay.framesToSend, []);
  }
  const resumed = gate.evaluateFrame({
    pcmBase64: 'idle-resumed',
    silenceBase64: 'ZERO',
    samples16kLength: 320,
    frameDurationMs: 20,
    frameRms: 0.001,
    noiseFloor: 0.001,
    isProcessorSpeech: false,
    applyBoundaryFade: false,
  });
  assert.deepEqual(resumed.framesToSend, ['ZERO']);
});

test('LiveSpeechGate keeps streaming raw audio through hangover so soft Thai endings are preserved, then returns to silence', () => {
  const gate = new LiveSpeechGate();

  gate.evaluateFrame({
    pcmBase64: 'speech-1',
    silenceBase64: 'ZERO',
    samples16kLength: 640, // 40ms
    frameRms: 0.05,
    noiseFloor: 0.004,
    isProcessorSpeech: true,
  });

  const hangoverFrames = Math.floor(SPEECH_GATE_HANGOVER_MS / 40) - 1;
  for (let i = 0; i < hangoverFrames; i++) {
    const tail = gate.evaluateFrame({
      pcmBase64: `tail-${i}`,
      silenceBase64: 'ZERO',
      samples16kLength: 640,
      frameRms: 0.003,
      noiseFloor: 0.004,
      isProcessorSpeech: false,
    });
    assert.deepEqual(tail.framesToSend, [`tail-${i}`]);
    assert.equal(tail.gateOpen, true);
  }

  // Once hangover expires, gate closes cleanly and resumes sending digital silence
  let closed = false;
  for (let i = 0; i < 4; i++) {
    const after = gate.evaluateFrame({
      pcmBase64: `idle-${i}`,
      silenceBase64: 'ZERO',
      samples16kLength: 640,
      frameRms: 0.003,
      noiseFloor: 0.004,
      isProcessorSpeech: false,
    });
    if (!after.gateOpen) {
      assert.deepEqual(after.framesToSend, ['ZERO']);
      closed = true;
      break;
    }
  }
  assert.equal(closed, true);
  // hasSpeechInTurn remains true until turnComplete arrives
  assert.equal(gate.hasSentSpeechSinceTurnReset(), true);

  gate.onTurnCompleted();
  assert.equal(gate.hasSentSpeechSinceTurnReset(), false);
});

test('LiveSpeechGate wipes pre-roll on echo shield so speaker playback tails never flush into next speech turn', () => {
  const gate = new LiveSpeechGate();

  gate.evaluateFrame({
    pcmBase64: 'echo-leak-1',
    silenceBase64: 'ZERO',
    samples16kLength: 640,
    frameRms: 0.004,
    noiseFloor: 0.004,
    isProcessorSpeech: false,
  });

  // Echo shield activates -> clears pre-roll
  gate.onShielded();

  const freshSpeech = gate.evaluateFrame({
    pcmBase64: 'real-user-word',
    silenceBase64: 'ZERO',
    samples16kLength: 640,
    frameRms: 0.05,
    noiseFloor: 0.004,
    isProcessorSpeech: true,
  });

  assert.deepEqual(freshSpeech.framesToSend, ['real-user-word']);
});

test('LiveSpeechGate opens on soft 2-frame murmurs even before main processor VAD triggers', () => {
  const gate = new LiveSpeechGate();

  const f1 = gate.evaluateFrame({
    pcmBase64: 'soft-1',
    silenceBase64: 'ZERO',
    samples16kLength: 640,
    frameRms: 0.008,
    noiseFloor: 0.003,
    isProcessorSpeech: false,
  });
  assert.equal(f1.gateOpen, false);

  const f2 = gate.evaluateFrame({
    pcmBase64: 'soft-2',
    silenceBase64: 'ZERO',
    samples16kLength: 640,
    frameRms: 0.0085,
    noiseFloor: 0.003,
    isProcessorSpeech: false,
  });
  assert.equal(f2.gateOpen, true);
  assert.deepEqual(f2.framesToSend, ['soft-1', 'soft-2']);
});

test('LiveSpeechGate.hasRecentSpeechActivity preserves recent speech window across onTurnCompleted and expires after silence', () => {
  const gate = new LiveSpeechGate();
  assert.equal(gate.hasRecentSpeechActivity(1_000, 5_000), false);

  gate.evaluateFrame({
    pcmBase64: 'speech-1',
    silenceBase64: 'ZERO',
    samples16kLength: 640,
    frameRms: 0.05,
    noiseFloor: 0.004,
    isProcessorSpeech: true,
    now: 10_000,
  });

  // Echo shield + turnComplete closes gate & clears hasSpeechInTurn, but recent window stays open
  gate.onShielded();
  gate.onTurnCompleted();
  assert.equal(gate.hasSentSpeechSinceTurnReset(), false);
  assert.equal(gate.hasRecentSpeechActivity(13_500, 5_000), true);
  assert.equal(gate.hasRecentSpeechActivity(16_000, 5_000), false);
});

test('LiveSpeechGate does not open via soft-frame bypass when AudioSpeechProcessor rejected the frame as click or stationary noise', () => {
  const gate = new LiveSpeechGate();

  for (let i = 0; i < 4; i++) {
    const res = gate.evaluateFrame({
      pcmBase64: `noise-${i}`,
      silenceBase64: 'ZERO',
      samples16kLength: 640,
      frameRms: 0.012,
      noiseFloor: 0.003,
      isProcessorSpeech: false,
      isRejectedNoise: true,
    });
    assert.equal(res.gateOpen, false);
    assert.deepEqual(res.framesToSend, ['ZERO']);
  }

  // Genuine quiet whisper (isRejectedNoise: false) still opens cleanly on 2 soft frames
  const w1 = gate.evaluateFrame({
    pcmBase64: 'whisper-1',
    silenceBase64: 'ZERO',
    samples16kLength: 640,
    frameRms: 0.008,
    noiseFloor: 0.003,
    isProcessorSpeech: false,
    isRejectedNoise: false,
  });
  assert.equal(w1.gateOpen, false);

  const w2 = gate.evaluateFrame({
    pcmBase64: 'whisper-2',
    silenceBase64: 'ZERO',
    samples16kLength: 640,
    frameRms: 0.0085,
    noiseFloor: 0.003,
    isProcessorSpeech: false,
    isRejectedNoise: false,
  });
  assert.equal(w2.gateOpen, true);
});

test('LiveSpeechGate raises trigger threshold and caps pre-roll during active playback to block AEC echo loops while allowing real barge-in', () => {
  const gate = new LiveSpeechGate();

  // Feed 6 frames of faint AEC echo bleed during playback (rms=0.015 would open idle gate,
  // even if processor VAD fired on frozen quiet noise floor) -> must stay CLOSED
  for (let i = 0; i < 6; i++) {
    const res = gate.evaluateFrame({
      pcmBase64: `echo-${i}`,
      silenceBase64: 'ZERO',
      samples16kLength: 640, // 40ms
      frameRms: 0.015,
      noiseFloor: 0.003,
      isProcessorSpeech: true,
      playbackActive: true,
    });
    assert.equal(res.gateOpen, false);
    assert.deepEqual(res.framesToSend, ['ZERO']);
  }

  // Real human barge-in (rms=0.055) opens on 4th sustained frame (~80-160ms) and caps
  // pre-roll to <= 100ms instead of flushing 400ms of prior speaker echo
  const b1 = gate.evaluateFrame({
    pcmBase64: 'barge-1',
    silenceBase64: 'ZERO',
    samples16kLength: 640,
    frameRms: 0.055,
    noiseFloor: 0.003,
    isProcessorSpeech: true,
    playbackActive: true,
  });
  assert.equal(b1.gateOpen, false);

  const b2 = gate.evaluateFrame({
    pcmBase64: 'barge-2',
    silenceBase64: 'ZERO',
    samples16kLength: 640,
    frameRms: 0.055,
    noiseFloor: 0.003,
    isProcessorSpeech: true,
    playbackActive: true,
  });
  assert.equal(b2.gateOpen, false);

  const b3 = gate.evaluateFrame({
    pcmBase64: 'barge-3',
    silenceBase64: 'ZERO',
    samples16kLength: 640,
    frameRms: 0.055,
    noiseFloor: 0.003,
    isProcessorSpeech: true,
    playbackActive: true,
  });
  assert.equal(b3.gateOpen, false);

  const b4 = gate.evaluateFrame({
    pcmBase64: 'barge-4',
    silenceBase64: 'ZERO',
    samples16kLength: 640,
    frameRms: 0.055,
    noiseFloor: 0.003,
    isProcessorSpeech: true,
    playbackActive: true,
  });
  assert.equal(SPEECH_GATE_PLAYBACK_FRAMES_REQUIRED, 4);
  assert.equal(b4.gateOpen, true);
  assert.ok(b4.framesToSend.length <= 4);
  assert.equal(b4.framesToSend[b4.framesToSend.length - 1], 'barge-4');
});

test('LiveSpeechGate resets consecutiveSoftFrames on playback onset so pre-playback noise cannot prematurely trigger barge-in', () => {
  const gate = new LiveSpeechGate();

  // 1 pre-playback soft frame (does not open gate yet)
  gate.evaluateFrame({
    pcmBase64: 'pre-1',
    silenceBase64: 'ZERO',
    samples16kLength: 640,
    frameRms: 0.01,
    noiseFloor: 0.003,
    isProcessorSpeech: false,
    playbackActive: false,
  });

  // Playback begins: first 3 loud frames must NOT open gate (needs 4 full post-onset frames)
  const p1 = gate.evaluateFrame({
    pcmBase64: 'pb-1',
    silenceBase64: 'ZERO',
    samples16kLength: 640,
    frameRms: 0.05,
    noiseFloor: 0.003,
    isProcessorSpeech: true,
    playbackActive: true,
  });
  const p2 = gate.evaluateFrame({
    pcmBase64: 'pb-2',
    silenceBase64: 'ZERO',
    samples16kLength: 640,
    frameRms: 0.05,
    noiseFloor: 0.003,
    isProcessorSpeech: true,
    playbackActive: true,
  });
  const p3 = gate.evaluateFrame({
    pcmBase64: 'pb-3',
    silenceBase64: 'ZERO',
    samples16kLength: 640,
    frameRms: 0.05,
    noiseFloor: 0.003,
    isProcessorSpeech: true,
    playbackActive: true,
  });
  const p4 = gate.evaluateFrame({
    pcmBase64: 'pb-4',
    silenceBase64: 'ZERO',
    samples16kLength: 640,
    frameRms: 0.05,
    noiseFloor: 0.003,
    isProcessorSpeech: true,
    playbackActive: true,
  });
  assert.equal(p1.gateOpen, false);
  assert.equal(p2.gateOpen, false);
  assert.equal(p3.gateOpen, false);
  assert.equal(p4.gateOpen, true);
});

test('LiveSpeechGate closes stale silent hangover immediately on playback onset while keeping active loud barge-in open with tighter 700ms hangover', () => {
  // Case 1: Gate is open in silent 1,900ms hangover -> playback onset closes immediately (no echo leak)
  const silentTailGate = new LiveSpeechGate();
  silentTailGate.evaluateFrame({
    pcmBase64: 'speech-1',
    silenceBase64: 'ZERO',
    samples16kLength: 640,
    frameRms: 0.05,
    noiseFloor: 0.003,
    isProcessorSpeech: true,
    playbackActive: false,
  });
  // Enter silent hangover (stays open past 1,700ms Soniox endpoint ceiling)
  const midPause = silentTailGate.evaluateFrame({
    pcmBase64: 'pause-1',
    silenceBase64: 'ZERO',
    samples16kLength: 640,
    frameRms: 0.003,
    noiseFloor: 0.003,
    isProcessorSpeech: false,
    playbackActive: false,
  });
  assert.equal(midPause.gateOpen, true);

  // Speaker playback starts with low/moderate AEC residual (0.015 < 0.022) -> closes immediately
  const playbackOnset = silentTailGate.evaluateFrame({
    pcmBase64: 'speaker-onset',
    silenceBase64: 'ZERO',
    samples16kLength: 640,
    frameRms: 0.015,
    noiseFloor: 0.003,
    isProcessorSpeech: false,
    playbackActive: true,
  });
  assert.equal(playbackOnset.gateOpen, false);
  assert.deepEqual(playbackOnset.framesToSend, ['ZERO']);

  // Case 2: User is actively speaking loudly when playback begins -> stays open, clamped to 700ms hangover
  const bargeInGate = new LiveSpeechGate();
  bargeInGate.evaluateFrame({
    pcmBase64: 'user-1',
    silenceBase64: 'ZERO',
    samples16kLength: 640,
    frameRms: 0.06,
    noiseFloor: 0.003,
    isProcessorSpeech: true,
    playbackActive: false,
  });
  const activeOnset = bargeInGate.evaluateFrame({
    pcmBase64: 'user-2',
    silenceBase64: 'ZERO',
    samples16kLength: 640,
    frameRms: 0.06,
    noiseFloor: 0.003,
    isProcessorSpeech: true,
    playbackActive: true,
  });
  assert.equal(activeOnset.gateOpen, true);

  // Should close right after SPEECH_GATE_PLAYBACK_HANGOVER_MS (700ms), NOT 1,900ms
  let openTailFrames = 0;
  for (let i = 0; i < 30; i++) {
    const res = bargeInGate.evaluateFrame({
      pcmBase64: `pb-tail-${i}`,
      silenceBase64: 'ZERO',
      samples16kLength: 640, // 40ms
      frameRms: 0.005,
      noiseFloor: 0.003,
      isProcessorSpeech: false,
      playbackActive: true,
    });
    if (res.gateOpen) openTailFrames += 1;
    else break;
  }
  const expectedMaxTailFrames = Math.ceil(SPEECH_GATE_PLAYBACK_HANGOVER_MS / 40);
  assert.ok(
    openTailFrames > 0 && openTailFrames <= expectedMaxTailFrames,
    `Expected playback hangover <= ${expectedMaxTailFrames} frames, got ${openTailFrames}`
  );
});

test('LiveSpeechGate simultaneousMode preserves open hangover across playback onset while default mode closes immediately on a quiet frame', () => {
  const feedOpenSilentHangover = (gate: LiveSpeechGate) => {
    gate.evaluateFrame({
      pcmBase64: 'speech-1',
      silenceBase64: 'ZERO',
      samples16kLength: 640,
      frameRms: 0.05,
      noiseFloor: 0.003,
      isProcessorSpeech: true,
      playbackActive: false,
    });
    const pause = gate.evaluateFrame({
      pcmBase64: 'pause-1',
      silenceBase64: 'ZERO',
      samples16kLength: 640,
      frameRms: 0.003,
      noiseFloor: 0.003,
      isProcessorSpeech: false,
      playbackActive: false,
    });
    assert.equal(pause.gateOpen, true);
  };

  // Default (turn-end) mode: quiet playback onset slams gate shut -> sends silence
  const defaultGate = new LiveSpeechGate();
  feedOpenSilentHangover(defaultGate);
  const defaultOnset = defaultGate.evaluateFrame({
    pcmBase64: 'speaker-onset',
    silenceBase64: 'ZERO',
    samples16kLength: 640,
    frameRms: 0.015,
    noiseFloor: 0.003,
    isProcessorSpeech: false,
    playbackActive: true,
    simultaneousMode: false,
  });
  assert.equal(defaultOnset.gateOpen, false);
  assert.deepEqual(defaultOnset.framesToSend, ['ZERO']);

  // Simultaneous mode: same quiet onset clamps to playback hangover and stays open
  const simultaneousGate = new LiveSpeechGate();
  feedOpenSilentHangover(simultaneousGate);
  const simultaneousOnset = simultaneousGate.evaluateFrame({
    pcmBase64: 'speaker-onset',
    silenceBase64: 'ZERO',
    samples16kLength: 640,
    frameRms: 0.015,
    noiseFloor: 0.003,
    isProcessorSpeech: false,
    playbackActive: true,
    simultaneousMode: true,
  });
  assert.equal(simultaneousOnset.gateOpen, true);
  assert.deepEqual(simultaneousOnset.framesToSend, ['speaker-onset']);

  // Hangover is still bounded by effectivePlaybackHangoverMs (not 1,900ms)
  let openTailFrames = 0;
  for (let i = 0; i < 30; i++) {
    const res = simultaneousGate.evaluateFrame({
      pcmBase64: `sim-tail-${i}`,
      silenceBase64: 'ZERO',
      samples16kLength: 640,
      frameRms: 0.003,
      noiseFloor: 0.003,
      isProcessorSpeech: false,
      playbackActive: true,
      simultaneousMode: true,
    });
    if (res.gateOpen) openTailFrames += 1;
    else break;
  }
  const expectedMaxTailFrames = Math.ceil(SPEECH_GATE_PLAYBACK_HANGOVER_MS / 40);
  assert.ok(
    openTailFrames > 0 && openTailFrames <= expectedMaxTailFrames,
    `Expected simultaneous playback hangover <= ${expectedMaxTailFrames} frames, got ${openTailFrames}`
  );
});

test('LiveSpeechGate trims idle 400ms pre-roll down to <=100ms immediately on playback onset', () => {
  const gate = new LiveSpeechGate();

  // Fill 400ms pre-roll (10 x 40ms frames) while idle
  for (let i = 0; i < 12; i++) {
    gate.evaluateFrame({
      pcmBase64: `idle-${i}`,
      silenceBase64: 'ZERO',
      samples16kLength: 640, // 40ms = 640 samples
      frameRms: 0.003,
      noiseFloor: 0.003,
      isProcessorSpeech: false,
      playbackActive: false,
    });
  }

  // Playback begins and user immediately barges in for 4 consecutive frames
  let openedRes = null;
  for (let i = 0; i < SPEECH_GATE_PLAYBACK_FRAMES_REQUIRED; i++) {
    openedRes = gate.evaluateFrame({
      pcmBase64: `barge-${i}`,
      silenceBase64: 'ZERO',
      samples16kLength: 640,
      frameRms: 0.06,
      noiseFloor: 0.003,
      isProcessorSpeech: true,
      playbackActive: true,
    });
  }
  assert.ok(openedRes);
  assert.equal(openedRes.gateOpen, true);
  // Old idle pre-roll must have been trimmed to <=100ms (<=2x40ms frames) on playback onset,
  // so no ancient 400ms-old pre-playback frames flush alongside barge-in.
  assert.equal(openedRes.framesToSend.includes('idle-2'), false);
  assert.equal(openedRes.framesToSend.includes('idle-5'), false);
  assert.ok(openedRes.framesToSend.length <= 4);
});

test('LiveSpeechGate.onTurnCompleted clears hasSpeechInTurn during silent hangover so fast turns never latch forever', () => {
  const gate = new LiveSpeechGate();

  gate.evaluateFrame({
    pcmBase64: 'speech-1',
    silenceBase64: 'ZERO',
    samples16kLength: 640,
    frameRms: 0.05,
    noiseFloor: 0.003,
    isProcessorSpeech: true,
    now: 1_000,
  });
  // While actively speaking, onTurnCompleted preserves hasSpeechInTurn = true
  gate.onTurnCompleted();
  assert.equal(gate.hasSentSpeechSinceTurnReset(), true);

  // One silent hangover frame (gateOpen is still true, but lastFrameActiveSpeech is false)
  const tail = gate.evaluateFrame({
    pcmBase64: 'hangover-1',
    silenceBase64: 'ZERO',
    samples16kLength: 640,
    frameRms: 0.002,
    noiseFloor: 0.003,
    isProcessorSpeech: false,
    now: 1_040,
  });
  assert.equal(tail.gateOpen, true);

  // Fast turnComplete arriving during silent hangover must NOT leave hasSpeechInTurn latched forever
  gate.onTurnCompleted();
  assert.equal(gate.hasSentSpeechSinceTurnReset(), false);
  // Recent speech window still covers delayed finalized Soniox tokens cleanly
  assert.equal(gate.hasRecentSpeechActivity(2_000, 5_000), true);
});

test('LiveSpeechGate uses ms onset durations consistently across 20ms worklet and 42.7ms/128ms ScriptProcessor frames', () => {
  assert.equal(SPEECH_GATE_SOFT_ONSET_MS, 40);
  assert.equal(SPEECH_GATE_PLAYBACK_ONSET_MS, 80);

  // ScriptProcessorNode (42.7ms @ 48kHz): idle opens on 1st frame (>=40ms), playback opens on 2nd frame (>=80ms)
  const spGate = new LiveSpeechGate();
  const spIdle1 = spGate.evaluateFrame({
    pcmBase64: 'sp-1',
    silenceBase64: 'ZERO',
    samples16kLength: 682,
    frameDurationMs: 42.67,
    frameRms: 0.008,
    noiseFloor: 0.003,
    isProcessorSpeech: false,
  });
  assert.equal(spIdle1.gateOpen, true);

  const spPbGate = new LiveSpeechGate();
  const pb1 = spPbGate.evaluateFrame({
    pcmBase64: 'pb-1',
    silenceBase64: 'ZERO',
    samples16kLength: 682,
    frameDurationMs: 42.67,
    frameRms: 0.05,
    noiseFloor: 0.003,
    isProcessorSpeech: true,
    playbackActive: true,
  });
  assert.equal(pb1.gateOpen, false);
  const pb2 = spPbGate.evaluateFrame({
    pcmBase64: 'pb-2',
    silenceBase64: 'ZERO',
    samples16kLength: 682,
    frameDurationMs: 42.67,
    frameRms: 0.05,
    noiseFloor: 0.003,
    isProcessorSpeech: true,
    playbackActive: true,
  });
  assert.equal(pb2.gateOpen, true);

  // 128ms ScriptProcessor (16kHz): playback opens on 1st frame (128ms >= 80ms)
  const sp16Gate = new LiveSpeechGate();
  const sp16Pb = sp16Gate.evaluateFrame({
    pcmBase64: 'sp16-1',
    silenceBase64: 'ZERO',
    samples16kLength: 2048,
    frameDurationMs: 128,
    frameRms: 0.05,
    noiseFloor: 0.003,
    isProcessorSpeech: true,
    playbackActive: true,
  });
  assert.equal(sp16Pb.gateOpen, true);
});

test('LiveSpeechGate whisperSafe mode opens for AGC-off whispers and uses gentler playback threshold when AEC is confirmed on', () => {
  // Quiet AGC-off room: noiseFloor = 0.0004, whispered speech rms = 0.002
  const defaultGate = new LiveSpeechGate();
  const whisperGate = new LiveSpeechGate();
  for (let i = 0; i < 3; i++) {
    const defRes = defaultGate.evaluateFrame({
      pcmBase64: `w-${i}`,
      silenceBase64: 'ZERO',
      samples16kLength: 320,
      frameDurationMs: 20,
      frameRms: 0.002,
      noiseFloor: 0.0004,
      isProcessorSpeech: false,
    });
    const whRes = whisperGate.evaluateFrame({
      pcmBase64: `w-${i}`,
      silenceBase64: 'ZERO',
      samples16kLength: 320,
      frameDurationMs: 20,
      frameRms: 0.002,
      noiseFloor: 0.0004,
      isProcessorSpeech: false,
      whisperSafe: true,
    });
    assert.equal(defRes.gateOpen, false);
    assert.equal(whRes.gateOpen, i >= 1); // opens at 40ms (frame index 1)
  }

  // During playback with soft barge-in (rms=0.008 over floor=0.0005):
  // - aecConfirmedOn=true + whisperSafe=true -> opens after 80ms (threshold max(0.004, 0.0009) = 0.004)
  // - aecConfirmedOn=false -> stays closed (threshold 0.022)
  const aecOnGate = new LiveSpeechGate();
  const aecOffGate = new LiveSpeechGate();
  let aecOnOpened = false;
  let aecOffOpened = false;
  for (let i = 0; i < 4; i++) {
    const rOn = aecOnGate.evaluateFrame({
      pcmBase64: `b-${i}`,
      silenceBase64: 'ZERO',
      samples16kLength: 320,
      frameDurationMs: 20,
      frameRms: 0.008,
      noiseFloor: 0.0005,
      isProcessorSpeech: false,
      playbackActive: true,
      whisperSafe: true,
      aecConfirmedOn: true,
    });
    const rOff = aecOffGate.evaluateFrame({
      pcmBase64: `b-${i}`,
      silenceBase64: 'ZERO',
      samples16kLength: 320,
      frameDurationMs: 20,
      frameRms: 0.008,
      noiseFloor: 0.0005,
      isProcessorSpeech: false,
      playbackActive: true,
      whisperSafe: true,
      aecConfirmedOn: false,
    });
    if (rOn.gateOpen) aecOnOpened = true;
    if (rOff.gateOpen) aecOffOpened = true;
  }
  assert.equal(aecOnOpened, true);
  assert.equal(aecOffOpened, false);
});

test('LiveSpeechGate coalescePreRoll concatenates 20 pre-roll chunks into 1-2 lossless PCM frames', () => {
  const gate = new LiveSpeechGate();
  const rawChunks: string[] = [];
  const silence = float32ToInt16Base64(new Float32Array(320));

  // Feed 20 x 20ms idle frames (400ms pre-roll = 12,800 bytes)
  for (let i = 0; i < 20; i++) {
    const pcm = float32ToInt16Base64(new Float32Array(320).fill((i + 1) * 0.01));
    rawChunks.push(pcm);
    gate.evaluateFrame({
      pcmBase64: pcm,
      silenceBase64: silence,
      samples16kLength: 320,
      frameDurationMs: 20,
      frameRms: 0.0004,
      noiseFloor: 0.0004,
      isProcessorSpeech: false,
      whisperSafe: true,
      coalescePreRoll: true,
    });
  }

  const onsetChunk = float32ToInt16Base64(new Float32Array(320).fill(0.35));
  const onset = gate.evaluateFrame({
    pcmBase64: onsetChunk,
    silenceBase64: silence,
    samples16kLength: 320,
    frameDurationMs: 20,
    frameRms: 0.35,
    noiseFloor: 0.0004,
    isProcessorSpeech: true,
    whisperSafe: true,
    coalescePreRoll: true,
  });

  assert.equal(onset.gateOpen, true);
  assert.ok(
    onset.framesToSend.length >= 1 && onset.framesToSend.length <= 2,
    `Expected 1-2 coalesced frames, got ${onset.framesToSend.length}`
  );

  // Decoded byte length matches all 21 frames exactly (21 * 320 * 2 = 13,440 bytes)
  const totalBytes = onset.framesToSend.reduce(
    (sum, f) => sum + decodeBase64ToBytes(f).byteLength,
    0
  );
  assert.equal(totalBytes, 21 * 320 * 2);

  // Small helper check: <= 6400 bytes coalesces into 1 single frame
  const shortCoalesced = coalescePcm16Base64Chunks(rawChunks.slice(0, 4));
  assert.equal(shortCoalesced.length, 1);
  assert.equal(decodeBase64ToBytes(shortCoalesced[0]!).byteLength, 4 * 320 * 2);
});

test('LiveSpeechGate applyBoundaryFade fades out ~15ms on the closing frame before emitting idle zeros', () => {
  // Direct helper verification: 20ms frame (320 samples @ 16kHz), 15ms fade = last 240 samples
  const steadyFrame = float32ToInt16Base64(new Float32Array(320).fill(0.5));
  const fadedB64 = applyPcm16FadeOutBase64(steadyFrame, 15, 16000);
  const fadedFloats = pcmBase64ToFloat32(fadedB64);
  assert.equal(fadedFloats.length, 320);
  assert.ok(Math.abs((fadedFloats[0] ?? 0) - 0.5) < 0.002); // leading 5ms untouched
  assert.ok(Math.abs((fadedFloats[79] ?? 0) - 0.5) < 0.002);
  assert.ok((fadedFloats[200] ?? 1) < 0.3 && (fadedFloats[200] ?? 0) > 0.15); // smooth mid-ramp
  assert.equal(fadedFloats[319], 0); // ends at exact 0 before 0x0000 idle frame

  // End-to-end gate closing transition
  const gate = new LiveSpeechGate();
  const silence = float32ToInt16Base64(new Float32Array(320));
  const speech = float32ToInt16Base64(new Float32Array(320).fill(0.25));
  const roomTone = float32ToInt16Base64(new Float32Array(320).fill(0.05));

  gate.evaluateFrame({
    pcmBase64: speech,
    silenceBase64: silence,
    samples16kLength: 320,
    frameDurationMs: 20,
    frameRms: 0.25,
    noiseFloor: 0.001,
    isProcessorSpeech: true,
    applyBoundaryFade: true,
  });

  // Drain 1900ms hangover (95 x 20ms frames): frame 94 closes the gate with fade-out
  let closingRes = null;
  for (let i = 0; i < 96; i++) {
    const res = gate.evaluateFrame({
      pcmBase64: roomTone,
      silenceBase64: silence,
      samples16kLength: 320,
      frameDurationMs: 20,
      frameRms: 0.0005,
      noiseFloor: 0.001,
      isProcessorSpeech: false,
      applyBoundaryFade: true,
    });
    if (!res.gateOpen) {
      closingRes = res;
      break;
    }
  }
  assert.ok(closingRes);
  assert.equal(closingRes.gateOpen, false);
  assert.notEqual(closingRes.framesToSend[0], silence);
  const closingFloats = pcmBase64ToFloat32(closingRes.framesToSend[0]!);
  assert.equal(closingFloats[closingFloats.length - 1], 0);
  assert.ok((closingFloats[0] ?? 0) > 0.04);

  // Very next idle frame emits pure silenceBase64
  const nextIdle = gate.evaluateFrame({
    pcmBase64: roomTone,
    silenceBase64: silence,
    samples16kLength: 320,
    frameDurationMs: 20,
    frameRms: 0.0005,
    noiseFloor: 0.001,
    isProcessorSpeech: false,
    applyBoundaryFade: true,
  });
  assert.equal(nextIdle.gateOpen, false);
  assert.deepEqual(nextIdle.framesToSend, [silence]);
});

test('LiveSpeechGate updateConfig overrides thresholds, hangovers, and pre-roll live without breaking defaults', () => {
  const gate = new LiveSpeechGate();
  gate.updateConfig({
    idleRmsMin: 0.02,
    idleFloorMult: 2.5,
    playbackRmsMin: 0.05,
    hangoverMs: 120,
    playbackHangoverMs: 80,
    preRollMs: 80,
  });

  // Feed 6 idle 40ms frames (240ms > 80ms pre-roll cap) with rms=0.015 (below 0.02 override)
  for (let i = 0; i < 6; i++) {
    const res = gate.evaluateFrame({
      pcmBase64: `idle-${i}`,
      silenceBase64: 'ZERO',
      samples16kLength: 640, // 40ms
      frameRms: 0.015,
      noiseFloor: 0.003,
      isProcessorSpeech: false,
      whisperSafe: true,
    });
    assert.equal(res.gateOpen, false);
  }

  // Trigger speech -> flushes only 80ms pre-roll (2 frames: idle-4, idle-5) + onset
  const onset = gate.evaluateFrame({
    pcmBase64: 'speech-1',
    silenceBase64: 'ZERO',
    samples16kLength: 640,
    frameRms: 0.03,
    noiseFloor: 0.003,
    isProcessorSpeech: true,
    whisperSafe: true,
  });
  assert.equal(onset.gateOpen, true);
  assert.deepEqual(onset.framesToSend, ['idle-4', 'idle-5', 'speech-1']);

  // Hangover closes right after 120ms (2 x 40ms open, 3rd closes)
  assert.equal(
    gate.evaluateFrame({
      pcmBase64: 't1',
      silenceBase64: 'ZERO',
      samples16kLength: 640,
      frameRms: 0.002,
      noiseFloor: 0.003,
      isProcessorSpeech: false,
    }).gateOpen,
    true
  );
  assert.equal(
    gate.evaluateFrame({
      pcmBase64: 't2',
      silenceBase64: 'ZERO',
      samples16kLength: 640,
      frameRms: 0.002,
      noiseFloor: 0.003,
      isProcessorSpeech: false,
    }).gateOpen,
    true
  );
  assert.equal(
    gate.evaluateFrame({
      pcmBase64: 't3',
      silenceBase64: 'ZERO',
      samples16kLength: 640,
      frameRms: 0.002,
      noiseFloor: 0.003,
      isProcessorSpeech: false,
    }).gateOpen,
    false
  );

  // preRollMs = 0 disables pre-roll buffering cleanly
  gate.updateConfig({ preRollMs: 0 });
  gate.evaluateFrame({
    pcmBase64: 'no-preroll-idle',
    silenceBase64: 'ZERO',
    samples16kLength: 640,
    frameRms: 0.001,
    noiseFloor: 0.003,
    isProcessorSpeech: false,
  });
  const noPreRollOnset = gate.evaluateFrame({
    pcmBase64: 'no-preroll-speech',
    silenceBase64: 'ZERO',
    samples16kLength: 640,
    frameRms: 0.05,
    noiseFloor: 0.003,
    isProcessorSpeech: true,
  });
  assert.deepEqual(noPreRollOnset.framesToSend, ['no-preroll-speech']);
});
