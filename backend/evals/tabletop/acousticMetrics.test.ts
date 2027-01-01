import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computePcm16RmsAndDbfs,
  computeSingleTalkErle,
  computeTabletopMetricsSummary,
  enrichReplayWithErle,
  evaluateGatheringForSession,
  slicePcmByMs,
} from './acousticMetrics.ts';
import type {
  IngestedSessionMetadata,
  IngestedTabletopSession,
  IngestedTabletopTurn,
  Kpa2FrameTelemetry,
  StageEAudioFrameEvent,
  StageETtsPlayoutEvent,
  TabletopReplayResult,
  TurnReplayObservation,
} from './types.ts';

function makeMetadata(
  overrides: Partial<IngestedSessionMetadata> = {}
): IngestedSessionMetadata {
  return {
    sourceKind: 'stage_e_folder',
    sourcePath: '/tmp/tabletop-session',
    sessionId: 'sess-1',
    recordedAt: '2026-12-30T00:00:00.000Z',
    buildVersion: '1.9.134',
    stageLabel: 'Stage F',
    aecBackend: 'vpio_videoChat',
    sampleRateHz: 16000,
    ...overrides,
  };
}

function makeObservation(
  overrides: Partial<TurnReplayObservation> = {}
): TurnReplayObservation {
  return {
    turnId: 'turn-1',
    subcorpus: 'fleurs',
    lang: 'en',
    side: 'near',
    asymmetryDb: 0,
    ambientDba: 60,
    durationMs: 2000,
    overlapOffsetMs: null,
    isQuietRoomSingleTalk: false,
    referenceText: 'hello world',
    hypothesisText: 'hello world',
    provisionalTexts: [],
    outputText: 'hello world',
    inputConfidence: 0.9,
    sttLatencyMs: 300,
    e2eLatencyMs: 700,
    bargeInReceived: false,
    guardrailRejectCount: 0,
    echoLeakDetected: false,
    phantomTokens: [],
    healthCodes: [],
    ...overrides,
  };
}

function makeReplay(
  overrides: Partial<TabletopReplayResult> = {}
): TabletopReplayResult {
  return {
    metadata: makeMetadata(),
    replayMode: 'offline_jsonl',
    wireProtocol: 'kpa2',
    liveModelId: 'soniox_sts_v6',
    observations: [],
    voiceCloneHarvest6sMsBySpeaker: {},
    ttsPlayouts: [],
    bargeInDucks: [],
    echoShieldEvents: [],
    systemSamples: [],
    erleSamples: [],
    warnings: [],
    ...overrides,
  };
}

function makeTurn(
  overrides: Partial<IngestedTabletopTurn> = {}
): IngestedTabletopTurn {
  return {
    turnId: 'turn-1',
    subcorpus: 'fleurs',
    lang: 'en',
    partnerLang: 'en',
    side: 'near',
    asymmetryDb: 0,
    ambientDba: 60,
    startMs: 0,
    endMs: 1000,
    durationMs: 1000,
    referenceText: '',
    speakerId: 'spk-1',
    pcm16: Buffer.alloc(0),
    ...overrides,
  };
}

function makeSession(
  turns: IngestedTabletopTurn[],
  overrides: Partial<IngestedTabletopSession> = {}
): IngestedTabletopSession {
  return {
    metadata: makeMetadata(),
    turns,
    ttsPlayouts: [],
    bargeInDucks: [],
    echoShieldEvents: [],
    systemSamples: [],
    warnings: [],
    ...overrides,
  };
}

function makePlayout(
  overrides: Partial<StageETtsPlayoutEvent> = {}
): StageETtsPlayoutEvent {
  return {
    type: 'tts_playout',
    turnId: 'playout-1',
    ttsText: 'สวัสดีครับ',
    startedAtMs: 0,
    endedAtMs: 1000,
    ...overrides,
  };
}

function makeSinePcm16(options: {
  durationMs: number;
  freqHz: number;
  amplitude: number;
  sampleRate?: number;
}): Buffer {
  const sampleRate = options.sampleRate ?? 16000;
  const sampleCount = Math.round((sampleRate * options.durationMs) / 1000);
  const buffer = Buffer.alloc(sampleCount * 2);
  for (let i = 0; i < sampleCount; i += 1) {
    const value =
      Math.sin((2 * Math.PI * options.freqHz * i) / sampleRate) *
      options.amplitude;
    const clamped = Math.max(-1, Math.min(1, value));
    buffer.writeInt16LE(Math.round(clamped * 32767), i * 2);
  }
  return buffer;
}

function makeSilencePcm16(durationMs: number, sampleRate = 16000): Buffer {
  return Buffer.alloc(
    Math.round((sampleRate * durationMs) / 1000) * 2
  );
}

function makeTelemetry(
  frameCount: number,
  isActive: (index: number) => boolean
): Kpa2FrameTelemetry[] {
  const frames: Kpa2FrameTelemetry[] = [];
  for (let i = 0; i < frameCount; i += 1) {
    frames.push({
      sileroSpeechProb: 0.9,
      levelerGainDb: 0,
      isPlaybackActive: isActive(i),
      isVpioConverged: true,
      isImpulseClamped: false,
    });
  }
  return frames;
}

test('computePcm16RmsAndDbfs computes exact PCM16 RMS and dBFS', () => {
  assert.deepEqual(computePcm16RmsAndDbfs(Buffer.alloc(0)), {
    rms: 0,
    dbfs: null,
  });
  assert.deepEqual(computePcm16RmsAndDbfs(Buffer.alloc(10)), {
    rms: 0,
    dbfs: null,
  });

  const halfScale = Buffer.alloc(4 * 2);
  for (let i = 0; i < 4; i += 1) {
    halfScale.writeInt16LE(16384, i * 2);
  }
  const half = computePcm16RmsAndDbfs(halfScale);
  assert.ok(Math.abs(half.rms - 0.5) < 1e-9);
  assert.ok(
    half.dbfs !== null && Math.abs(half.dbfs - 20 * Math.log10(0.5)) < 1e-9
  );

  const mixed = Buffer.alloc(2 * 2);
  mixed.writeInt16LE(32767, 0);
  mixed.writeInt16LE(-32768, 2);
  const mixedResult = computePcm16RmsAndDbfs(mixed);
  assert.ok(mixedResult.rms > 0.99 && mixedResult.rms <= 1);
  assert.ok(mixedResult.dbfs !== null && mixedResult.dbfs < 0);
});

test('slicePcmByMs resolves integer-millisecond boundaries without float drift', () => {
  const sampleRate = 16000;
  const totalSamples = 48000;
  const pcm = Buffer.alloc(totalSamples * 2);
  for (let i = 0; i < totalSamples; i += 1) {
    pcm.writeInt16LE((i % 30000) - 15000, i * 2);
  }
  const sliced = slicePcmByMs(pcm, 1001, 2007, sampleRate);
  const expectedStartSample = Math.floor((1001 * sampleRate) / 1000);
  const expectedEndSample = Math.ceil((2007 * sampleRate) / 1000);
  assert.equal(expectedStartSample, 16016);
  assert.equal(expectedEndSample, 32112);
  assert.equal(
    sliced.byteLength,
    (expectedEndSample - expectedStartSample) * 2
  );
  assert.equal(sliced.byteLength, 32192);
  assert.ok(
    sliced.equals(
      pcm.subarray(expectedStartSample * 2, expectedEndSample * 2)
    )
  );
});

test('computeSingleTalkErle skips adaptation/silence frames and computes dB ratio', () => {
  const raw = makeSinePcm16({
    durationMs: 2000,
    freqHz: 440,
    amplitude: 0.5,
  });
  const aec = makeSinePcm16({
    durationMs: 2000,
    freqHz: 440,
    amplitude: 0.05,
  });
  const result = computeSingleTalkErle({
    rawPcm16: raw,
    aecPcm16: aec,
    adaptationWindowMs: 500,
    measureWindowMs: 1000,
  });
  assert.equal(result.adaptationWindowMs, 500);
  assert.equal(result.measureWindowMs, 1000);
  assert.equal(result.activeFrames, 50);
  assert.ok(
    result.erleDb !== null && Math.abs(result.erleDb - 20) < 0.2,
    `expected ~20 dB, got ${String(result.erleDb)}`
  );

  const silentRaw = makeSilencePcm16(1500);
  const silentAec = makeSilencePcm16(1500);
  const silent = computeSingleTalkErle({
    rawPcm16: silentRaw,
    aecPcm16: silentAec,
    adaptationWindowMs: 500,
    measureWindowMs: 1000,
  });
  assert.equal(silent.activeFrames, 0);
  assert.equal(silent.erleDb, null);

  const mixedRaw = Buffer.concat([
    makeSilencePcm16(200),
    makeSinePcm16({ durationMs: 200, freqHz: 300, amplitude: 0.4 }),
  ]);
  const mixedAec = Buffer.concat([
    makeSilencePcm16(200),
    makeSinePcm16({ durationMs: 200, freqHz: 300, amplitude: 0.04 }),
  ]);
  const mixed = computeSingleTalkErle({
    rawPcm16: mixedRaw,
    aecPcm16: mixedAec,
    adaptationWindowMs: 0,
    measureWindowMs: 400,
  });
  assert.equal(mixed.activeFrames, 10);
  assert.ok(mixed.erleDb !== null && Math.abs(mixed.erleDb - 20) < 0.2);

  const clamped = computeSingleTalkErle({
    rawPcm16: makeSinePcm16({
      durationMs: 1000,
      freqHz: 300,
      amplitude: 0.5,
    }),
    aecPcm16: makeSinePcm16({
      durationMs: 600,
      freqHz: 300,
      amplitude: 0.05,
    }),
    adaptationWindowMs: 200,
    measureWindowMs: 1000,
  });
  assert.equal(clamped.activeFrames, 20);

  const quietRaw = makeSinePcm16({
    durationMs: 500,
    freqHz: 300,
    amplitude: 0.0005,
  });
  const quietAec = makeSinePcm16({
    durationMs: 500,
    freqHz: 300,
    amplitude: 0.00005,
  });
  const skipped = computeSingleTalkErle({
    rawPcm16: quietRaw,
    aecPcm16: quietAec,
    adaptationWindowMs: 0,
    measureWindowMs: 500,
  });
  assert.equal(skipped.activeFrames, 0);
  assert.equal(skipped.erleDb, null);
  const included = computeSingleTalkErle({
    rawPcm16: quietRaw,
    aecPcm16: quietAec,
    adaptationWindowMs: 0,
    measureWindowMs: 500,
    minRawDbfs: -80,
  });
  assert.equal(included.activeFrames, 25);
  assert.ok(included.erleDb !== null && included.erleDb > 15);
});

test('enrichReplayWithErle adds per-turn and session-sliced ERLE without duplicates', () => {
  const sessionRaw = makeSinePcm16({
    durationMs: 5000,
    freqHz: 440,
    amplitude: 0.5,
  });
  const sessionAec = makeSinePcm16({
    durationMs: 5000,
    freqHz: 440,
    amplitude: 0.05,
  });
  const existing = {
    turnId: 'turn-existing',
    erleDb: 12,
    activeFrames: 1,
    adaptationWindowMs: 0,
    measureWindowMs: 20,
  };
  const replay = makeReplay({
    erleSamples: [existing],
    ttsPlayouts: [
      makePlayout({
        turnId: 'playout-quiet',
        startedAtMs: 1000,
        endedAtMs: 2500,
        isQuietRoomSingleTalk: true,
        adaptationWindowMs: 500,
        measureWindowMs: 1000,
      }),
      makePlayout({
        turnId: 'playout-not-quiet',
        startedAtMs: 0,
        endedAtMs: 1500,
        isQuietRoomSingleTalk: false,
      }),
    ],
  });
  const session = makeSession(
    [
      makeTurn({
        turnId: 'turn-existing',
        subcorpus: 'erle_single_talk',
        isQuietRoomSingleTalk: true,
        startMs: 0,
        endMs: 2000,
        measurementRawPcm16: sessionRaw.subarray(0, 16000 * 2),
        postVpioRawPcm16: sessionAec.subarray(0, 16000 * 2),
      }),
      makeTurn({
        turnId: 'turn-per-turn',
        subcorpus: 'erle_single_talk',
        isQuietRoomSingleTalk: true,
        startMs: 2000,
        endMs: 4000,
        adaptationWindowMs: 500,
        measureWindowMs: 1000,
        measurementRawPcm16: makeSinePcm16({
          durationMs: 1500,
          freqHz: 440,
          amplitude: 0.5,
        }),
        pcm16: makeSinePcm16({
          durationMs: 1500,
          freqHz: 440,
          amplitude: 0.05,
        }),
      }),
      makeTurn({
        turnId: 'turn-session-slice',
        subcorpus: 'erle_single_talk',
        startMs: 3000,
        endMs: 4500,
        adaptationWindowMs: 500,
        measureWindowMs: 1000,
      }),
      makeTurn({
        turnId: 'turn-non-quiet',
        subcorpus: 'fleurs',
        isQuietRoomSingleTalk: false,
        startMs: 0,
        endMs: 2000,
        measurementRawPcm16: sessionRaw.subarray(0, 16000 * 2),
        postVpioRawPcm16: sessionAec.subarray(0, 16000 * 2),
      }),
    ],
    {
      sessionMeasurementRawPcm16: sessionRaw,
      sessionPostVpioRawPcm16: sessionAec,
    }
  );

  const enriched = enrichReplayWithErle(replay, session);
  assert.equal(replay.erleSamples.length, 1);
  assert.equal(enriched.erleSamples.length, 4);
  const ids = enriched.erleSamples.map((sample) => sample.turnId);
  assert.deepEqual(ids, [
    'turn-existing',
    'turn-per-turn',
    'turn-session-slice',
    'playout-quiet',
  ]);
  const perTurn = enriched.erleSamples.find(
    (sample) => sample.turnId === 'turn-per-turn'
  );
  assert.ok(perTurn !== undefined);
  assert.equal(perTurn.activeFrames, 50);
  assert.equal(perTurn.adaptationWindowMs, 500);
  assert.equal(perTurn.measureWindowMs, 1000);
  assert.ok(Math.abs(perTurn.erleDb - 20) < 0.2);
  const playoutSample = enriched.erleSamples.find(
    (sample) => sample.turnId === 'playout-quiet'
  );
  assert.ok(playoutSample !== undefined);
  assert.equal(playoutSample.activeFrames, 50);
  assert.ok(Math.abs(playoutSample.erleDb - 20) < 0.2);
});

test('enrichReplayWithErle ignores playouts without explicit quiet-room indication', () => {
  const sessionRaw = makeSinePcm16({
    durationMs: 4000,
    freqHz: 440,
    amplitude: 0.5,
  });
  const sessionAec = makeSinePcm16({
    durationMs: 4000,
    freqHz: 440,
    amplitude: 0.05,
  });
  const replay = makeReplay({
    ttsPlayouts: [
      makePlayout({
        turnId: 'playout-undefined-flag',
        startedAtMs: 0,
        endedAtMs: 1000,
        adaptationWindowMs: 0,
        measureWindowMs: 1000,
      }),
    ],
  });
  const nonQuietSession = makeSession(
    [
      makeTurn({
        turnId: 'playout-undefined-flag',
        subcorpus: 'fleurs',
        isQuietRoomSingleTalk: false,
        startMs: 0,
        endMs: 1000,
      }),
    ],
    {
      sessionMeasurementRawPcm16: sessionRaw,
      sessionPostVpioRawPcm16: sessionAec,
    }
  );
  const ignored = enrichReplayWithErle(replay, nonQuietSession);
  assert.equal(ignored.erleSamples.length, 0);

  const noMatchingTurnSession = makeSession([], {
    sessionMeasurementRawPcm16: sessionRaw,
    sessionPostVpioRawPcm16: sessionAec,
  });
  const ignoredNoTurn = enrichReplayWithErle(replay, noMatchingTurnSession);
  assert.equal(ignoredNoTurn.erleSamples.length, 0);
});

test('evaluateGatheringForSession runs YIN F0, gender inference, and clean ring harvesting', () => {
  const malePcm = makeSinePcm16({
    durationMs: 4000,
    freqHz: 120,
    amplitude: 0.1,
  });
  const malePcm2 = makeSinePcm16({
    durationMs: 3000,
    freqHz: 120,
    amplitude: 0.1,
  });
  const femalePcm = makeSinePcm16({
    durationMs: 2000,
    freqHz: 220,
    amplitude: 0.1,
  });
  const softPcm = makeSinePcm16({
    durationMs: 2000,
    freqHz: 120,
    amplitude: 0.007,
  });
  const session = makeSession([
    makeTurn({
      turnId: 'g1',
      subcorpus: 'gathering_f0',
      speakerId: 's1',
      startMs: 0,
      endMs: 4000,
      durationMs: 4000,
      pcm16: malePcm,
      frameTelemetry: makeTelemetry(200, () => false),
      groundTruthF0Hz: 120,
      expectedSpeakerGender: 'male',
    }),
    makeTurn({
      turnId: 'g2',
      subcorpus: 'gathering_f0',
      speakerId: 's1',
      startMs: 4000,
      endMs: 7000,
      durationMs: 3000,
      pcm16: malePcm2,
      frameTelemetry: makeTelemetry(150, () => false),
      groundTruthF0Hz: 120,
      expectedSpeakerGender: 'male',
    }),
    makeTurn({
      turnId: 'g3',
      subcorpus: 'gathering_f0',
      speakerId: 's2',
      startMs: 7000,
      endMs: 9000,
      durationMs: 2000,
      pcm16: femalePcm,
      frameTelemetry: makeTelemetry(100, (index) => index < 50),
      groundTruthF0Hz: 220,
      expectedSpeakerGender: 'female',
    }),
    makeTurn({
      turnId: 'g4',
      subcorpus: 'gathering_f0',
      speakerId: 's2',
      startMs: 9000,
      endMs: 9000,
      durationMs: 0,
      pcm16: Buffer.alloc(0),
      groundTruthF0Hz: 220,
      expectedSpeakerGender: 'female',
    }),
    makeTurn({
      turnId: 'g5',
      subcorpus: 'gathering_f0',
      speakerId: 's3',
      startMs: 9000,
      endMs: 11000,
      durationMs: 2000,
      pcm16: softPcm,
      frameTelemetry: makeTelemetry(100, () => false),
      groundTruthF0Hz: 120,
      expectedSpeakerGender: 'male',
    }),
  ]);

  const result = evaluateGatheringForSession(session);
  assert.equal(result.observationsByTurnId.size, 5);

  const g1 = result.observationsByTurnId.get('g1');
  assert.ok(g1 !== undefined);
  assert.equal(g1.speakerId, 's1');
  assert.ok(
    g1.estimatedF0Hz !== null && Math.abs(g1.estimatedF0Hz - 120) < 2,
    `expected ~120 Hz, got ${String(g1.estimatedF0Hz)}`
  );
  assert.equal(g1.groundTruthF0Hz, 120);
  assert.ok(g1.f0AbsErrorHz !== null && g1.f0AbsErrorHz < 2);
  assert.equal(g1.inferredGender, 'male');
  assert.equal(g1.expectedGender, 'male');
  assert.equal(g1.genderCorrect, true);
  assert.ok(g1.rmsDbfs !== null && g1.rmsDbfs > -26 && g1.rmsDbfs < -20);
  assert.equal(g1.cleanDurationMs, 4000);

  const g2 = result.observationsByTurnId.get('g2');
  assert.ok(g2 !== undefined);
  assert.equal(g2.cleanDurationMs, 3000);

  const g3 = result.observationsByTurnId.get('g3');
  assert.ok(g3 !== undefined);
  assert.ok(
    g3.estimatedF0Hz !== null && Math.abs(g3.estimatedF0Hz - 220) < 2,
    `expected ~220 Hz, got ${String(g3.estimatedF0Hz)}`
  );
  assert.equal(g3.inferredGender, 'female');
  assert.equal(g3.genderCorrect, true);
  assert.equal(g3.cleanDurationMs, 1000);

  const g4 = result.observationsByTurnId.get('g4');
  assert.ok(g4 !== undefined);
  assert.equal(g4.estimatedF0Hz, null);
  assert.equal(g4.f0AbsErrorHz, null);
  assert.equal(g4.inferredGender, 'neutral');
  assert.equal(g4.genderCorrect, false);
  assert.equal(g4.rmsDbfs, null);
  assert.equal(g4.cleanDurationMs, 0);

  const g5 = result.observationsByTurnId.get('g5');
  assert.ok(g5 !== undefined);
  assert.ok(
    g5.estimatedF0Hz !== null && Math.abs(g5.estimatedF0Hz - 120) < 3,
    `expected soft YIN F0 near 120 Hz, got ${String(g5.estimatedF0Hz)}`
  );
  assert.ok(g5.rmsDbfs !== null && g5.rmsDbfs > -49 && g5.rmsDbfs < -44);
  assert.equal(g5.inferredGender, 'male');

  assert.equal(result.voiceCloneHarvest6sMsBySpeaker.s1, 6000);
  assert.equal(result.voiceCloneHarvest6sMsBySpeaker.s2, null);
  assert.equal(result.voiceCloneHarvest6sMsBySpeaker.s3, null);
});

test('evaluateGatheringForSession honors sessionAudioFrames playback activity', () => {
  const pcm = makeSinePcm16({
    durationMs: 1000,
    freqHz: 150,
    amplitude: 0.1,
  });
  const audioFrames: StageEAudioFrameEvent[] = [];
  for (let i = 0; i < 50; i += 1) {
    audioFrames.push({
      type: 'audio_frame',
      seq: i,
      tsMs: i * 20,
      rms: 0.05,
      isPlaybackActive: i < 25,
    });
  }
  const session = makeSession(
    [
      makeTurn({
        turnId: 'audio-frames',
        subcorpus: 'gathering_f0',
        speakerId: 's-audio',
        startMs: 0,
        endMs: 1000,
        durationMs: 1000,
        pcm16: pcm,
      }),
    ],
    { sessionAudioFrames: audioFrames }
  );
  const result = evaluateGatheringForSession(session);
  const observation = result.observationsByTurnId.get('audio-frames');
  assert.ok(observation !== undefined);
  assert.equal(observation.cleanDurationMs, 500);
  assert.equal(result.voiceCloneHarvest6sMsBySpeaker['s-audio'], null);
});

test('evaluateGatheringForSession estimates F0 only from clean PCM excluding playback echo', () => {
  const echoPcm = makeSinePcm16({
    durationMs: 3000,
    freqHz: 220,
    amplitude: 0.1,
  });
  const malePcm = makeSinePcm16({
    durationMs: 1000,
    freqHz: 120,
    amplitude: 0.1,
  });
  const session = makeSession([
    makeTurn({
      turnId: 'mixed-echo',
      subcorpus: 'gathering_f0',
      speakerId: 'spk-mixed',
      startMs: 0,
      endMs: 4000,
      durationMs: 4000,
      pcm16: Buffer.concat([echoPcm, malePcm]),
      frameTelemetry: makeTelemetry(200, (index) => index < 150),
      groundTruthF0Hz: 120,
      expectedSpeakerGender: 'male',
    }),
  ]);
  const result = evaluateGatheringForSession(session);
  const observation = result.observationsByTurnId.get('mixed-echo');
  assert.ok(observation !== undefined);
  assert.equal(observation.cleanDurationMs, 1000);
  assert.ok(
    observation.estimatedF0Hz !== null &&
      Math.abs(observation.estimatedF0Hz - 120) < 3,
    `expected ~120 Hz clean male speech, got ${String(observation.estimatedF0Hz)}`
  );
  assert.equal(observation.inferredGender, 'male');
  assert.ok(
    observation.f0AbsErrorHz !== null && observation.f0AbsErrorHz < 3
  );
  assert.ok(
    observation.rmsDbfs !== null &&
      Math.abs(observation.rmsDbfs + 23) < 3
  );
});

test('computeTabletopMetricsSummary computes cleanSpeechErrorRate over quiet near 0 dB turns', () => {
  const replay = makeReplay({
    observations: [
      makeObservation({
        turnId: 'clean-1',
        side: 'near',
        asymmetryDb: 0,
        ambientDba: 40,
        isQuietRoomSingleTalk: false,
        referenceText: 'hello world',
        hypothesisText: 'hello there',
      }),
      makeObservation({
        turnId: 'clean-2',
        side: 'near',
        asymmetryDb: 0,
        ambientDba: null,
        isQuietRoomSingleTalk: false,
        referenceText: 'hello world',
        hypothesisText: 'hello world',
      }),
      makeObservation({
        turnId: 'clean-3',
        side: 'near',
        asymmetryDb: 0,
        ambientDba: 45,
        isQuietRoomSingleTalk: false,
        referenceText: 'one two',
        hypothesisText: 'one',
      }),
      makeObservation({
        turnId: 'noisy',
        side: 'near',
        asymmetryDb: 0,
        ambientDba: 60,
        isQuietRoomSingleTalk: false,
        referenceText: 'hello world',
        hypothesisText: '',
      }),
      makeObservation({
        turnId: 'quiet-tts',
        side: 'near',
        asymmetryDb: 0,
        ambientDba: 40,
        isQuietRoomSingleTalk: true,
        referenceText: 'hello world',
        hypothesisText: '',
      }),
      makeObservation({
        turnId: 'far-side',
        side: 'far',
        asymmetryDb: 0,
        ambientDba: 40,
        isQuietRoomSingleTalk: false,
        referenceText: 'hello world',
        hypothesisText: '',
      }),
      makeObservation({
        turnId: 'non-zero-asym',
        side: 'near',
        asymmetryDb: -12,
        ambientDba: 40,
        isQuietRoomSingleTalk: false,
        referenceText: 'hello world',
        hypothesisText: '',
      }),
    ],
  });
  const summary = computeTabletopMetricsSummary(replay);
  // clean-1: 1 edit / 2 words; clean-2: 0 / 2; clean-3: 1 / 2 -> 2 / 6.
  assert.ok(
    summary.cleanSpeechErrorRate !== null &&
      Math.abs(summary.cleanSpeechErrorRate - 2 / 6) < 1e-9
  );
  const noneClean = computeTabletopMetricsSummary(
    makeReplay({
      observations: [makeObservation({ ambientDba: 60 })],
    })
  );
  assert.equal(noneClean.cleanSpeechErrorRate, null);
});

test('computeTabletopMetricsSummary uses typed expectedDbfs for Gathering F0 eligibility', () => {
  const gatheringBase = {
    speakerId: 'spk-1',
    estimatedF0Hz: 120,
    groundTruthF0Hz: 120,
    f0AbsErrorHz: 0,
    inferredGender: 'male' as const,
    expectedGender: 'male' as const,
    genderCorrect: true,
    rmsDbfs: null as number | null,
    cleanDurationMs: 1000,
  };
  const replay = makeReplay({
    observations: [
      makeObservation({
        turnId: 'expected-eligible',
        subcorpus: 'gathering_f0',
        expectedDbfs: -46,
        gathering: gatheringBase,
      }),
      makeObservation({
        turnId: 'expected-boundary',
        subcorpus: 'gathering_f0',
        expectedDbfs: -48,
        gathering: gatheringBase,
      }),
      makeObservation({
        turnId: 'expected-too-quiet',
        subcorpus: 'gathering_f0',
        expectedDbfs: -50,
        gathering: gatheringBase,
      }),
      makeObservation({
        turnId: 'rms-eligible',
        subcorpus: 'gathering_f0',
        gathering: { ...gatheringBase, rmsDbfs: -46 },
      }),
      makeObservation({
        turnId: 'neither-eligible',
        subcorpus: 'gathering_f0',
        gathering: { ...gatheringBase, rmsDbfs: -60 },
      }),
    ],
  });
  const summary = computeTabletopMetricsSummary(replay);
  assert.equal(summary.gatheringF0EligibleCount, 3);
  assert.equal(summary.gatheringF0ValidCoverage, 1);
  assert.equal(summary.gatheringF0MaeHz, 0);
  assert.equal(summary.gatheringGenderCount, 3);
});

test('computeTabletopMetricsSummary micro-averages language/side buckets and far-side delta', () => {
  const replay = makeReplay({
    observations: [
      makeObservation({
        turnId: 'en-near-1',
        referenceText: 'hello world',
        hypothesisText: 'hello world',
      }),
      makeObservation({
        turnId: 'en-near-2',
        referenceText: 'hello world',
        hypothesisText: 'hello there',
      }),
      makeObservation({
        turnId: 'et-near-1',
        lang: 'et',
        referenceText: 'tere maailm',
        hypothesisText: 'tere',
      }),
      makeObservation({
        turnId: 'th-far-12',
        lang: 'th',
        side: 'far',
        asymmetryDb: -12,
        referenceText: 'สวัสดีครับ',
        hypothesisText: 'สวัสดี',
      }),
      makeObservation({
        turnId: 'en-far-18',
        side: 'far',
        asymmetryDb: -18,
        referenceText: 'one two',
        hypothesisText: 'one',
      }),
    ],
  });
  const summary = computeTabletopMetricsSummary(replay);
  assert.equal(summary.perLangSide.length, 4);

  const enNear = summary.perLangSide.find(
    (bucket) => bucket.lang === 'en' && bucket.side === 'near'
  );
  assert.ok(enNear !== undefined);
  assert.equal(enNear.metric, 'wer');
  assert.equal(enNear.turnCount, 2);
  assert.equal(enNear.totalEdits, 1);
  assert.equal(enNear.totalUnits, 4);
  assert.equal(enNear.errorRate, 0.25);
  assert.equal(enNear.ambientDba, 60);

  const thFar = summary.perLangSide.find((bucket) => bucket.lang === 'th');
  assert.ok(thFar !== undefined);
  assert.equal(thFar.metric, 'cer');
  assert.equal(thFar.side, 'far');
  assert.equal(thFar.asymmetryDb, -12);
  assert.ok(thFar.totalUnits > 0);
  assert.equal(thFar.errorRate, thFar.totalEdits / thFar.totalUnits);

  // Near 0 dB totals: en (1 edit / 4 words) + et (1 edit / 2 words) = 2/6.
  assert.ok(
    summary.nearErrorRateAt0Db !== null &&
      Math.abs(summary.nearErrorRateAt0Db - 1 / 3) < 1e-9
  );
  assert.ok(
    summary.farErrorRateAtMinus12Db !== null &&
      thFar.errorRate !== null &&
      Math.abs(summary.farErrorRateAtMinus12Db - thFar.errorRate) < 1e-9
  );
  assert.equal(summary.farErrorRateAtMinus18Db, 0.5);
  assert.ok(
    summary.farSideAsymmetryDelta !== null &&
      Math.abs(summary.farSideAsymmetryDelta - (0.5 - 1 / 3)) < 1e-9
  );
});

test('computeTabletopMetricsSummary aggregates Thai/Estonian phonetic fidelity', () => {
  const replay = makeReplay({
    observations: [
      makeObservation({
        turnId: 'tone-ok',
        lang: 'th',
        referenceText: 'ปา',
        hypothesisText: 'ปา',
        phoneticMeta: {
          thaiFiveTone: {
            setId: 'paa',
            targetWord: 'ปา',
            distractors: ['ป่า', 'ป้า'],
          },
        },
      }),
      makeObservation({
        turnId: 'tone-bad',
        lang: 'th',
        referenceText: 'ป่า',
        hypothesisText: 'ป้า',
        phoneticMeta: {
          thaiFiveTone: {
            setId: 'paa',
            targetWord: 'ป่า',
            distractors: ['ปา', 'ป้า'],
          },
        },
      }),
      makeObservation({
        turnId: 'stop-survive',
        lang: 'th',
        referenceText: 'บา',
        hypothesisText: 'บา',
        phoneticMeta: {
          thaiStopVoicing: {
            targetWord: 'บา',
            category: 'voiced',
            devoicedConfusable: 'ปา',
          },
        },
      }),
      makeObservation({
        turnId: 'stop-devoice',
        lang: 'th',
        referenceText: 'ใบ',
        hypothesisText: 'ไป',
        phoneticMeta: {
          thaiStopVoicing: {
            targetWord: 'ใบ',
            category: 'voiced',
            devoicedConfusable: 'ไป',
          },
        },
      }),
      makeObservation({
        turnId: 'stop-unvoiced',
        lang: 'th',
        referenceText: 'ปา',
        hypothesisText: 'ปา',
        phoneticMeta: {
          thaiStopVoicing: {
            targetWord: 'ปา',
            category: 'voiceless_unaspirated',
          },
        },
      }),
      makeObservation({
        turnId: 'particle-1',
        lang: 'th',
        side: 'far',
        asymmetryDb: -12,
        referenceText: 'ขอบคุณนะครับ',
        hypothesisText: 'ขอบคุณนะครับ',
      }),
      makeObservation({
        turnId: 'particle-2',
        lang: 'th',
        side: 'near',
        asymmetryDb: -12,
        referenceText: 'ไปนะคะ',
        hypothesisText: 'ไปนะ',
      }),
      makeObservation({
        turnId: 'particle-18',
        lang: 'th',
        side: 'far',
        asymmetryDb: -18,
        referenceText: 'ครับ',
        hypothesisText: 'ครับ',
      }),
      makeObservation({
        turnId: 'particle-none',
        lang: 'th',
        asymmetryDb: -12,
        referenceText: 'สวัสดี',
        hypothesisText: 'สวัสดี',
      }),
      makeObservation({
        turnId: 'et-q2-ok',
        lang: 'et',
        referenceText: 'kalla',
        hypothesisText: 'kalla',
        phoneticMeta: {
          estonianQuantity: {
            pairId: 'kala-kalla',
            expectedQuantity: 'Q2',
            targetForm: 'kalla',
            distractorForms: ['kala'],
          },
        },
      }),
      makeObservation({
        turnId: 'et-q3-bad',
        lang: 'et',
        referenceText: 'saada',
        hypothesisText: 'sada',
        phoneticMeta: {
          estonianQuantity: {
            pairId: 'saada',
            expectedQuantity: 'Q3',
            targetForm: 'saada',
            distractorForms: ['sada'],
          },
        },
      }),
      makeObservation({
        turnId: 'et-q1-ignored',
        lang: 'et',
        referenceText: 'kala',
        hypothesisText: 'kala',
        phoneticMeta: {
          estonianQuantity: {
            pairId: 'kala-kalla',
            expectedQuantity: 'Q1',
            targetForm: 'kala',
            distractorForms: ['kalla'],
          },
        },
      }),
    ],
  });
  const summary = computeTabletopMetricsSummary(replay);
  assert.equal(summary.thaiFiveToneCount, 2);
  assert.equal(summary.thaiFiveToneAccuracy, 0.5);
  assert.equal(summary.thaiVoicedStopCount, 2);
  assert.equal(summary.thaiVoicedStopSurvival, 0.5);
  assert.equal(summary.thaiVoicedStopDevoicingRate, 0.5);
  assert.equal(summary.thaiFinalParticleExpectedCount, 4);
  assert.equal(summary.thaiFinalParticleMatchedCount, 3);
  assert.equal(summary.thaiFinalParticleRecallAtMinus12Db, 0.75);
  assert.equal(summary.estonianQ2Q3Count, 2);
  assert.equal(summary.estonianQ2Q3Accuracy, 0.5);
  assert.equal(summary.estonianQ2Q3ErrorRate, 0.5);

  const onlyMinus18 = computeTabletopMetricsSummary(
    makeReplay({
      observations: [
        makeObservation({
          turnId: 'particle-18',
          lang: 'th',
          asymmetryDb: -18,
          referenceText: 'ครับ',
          hypothesisText: 'ครับ',
        }),
      ],
    })
  );
  assert.equal(onlyMinus18.thaiFinalParticleExpectedCount, 0);
  assert.equal(onlyMinus18.thaiFinalParticleMatchedCount, 0);
  assert.equal(onlyMinus18.thaiFinalParticleRecallAtMinus12Db, null);
});

test('computeTabletopMetricsSummary tracks onset, short-turn, double-talk, and latency metrics', () => {
  const replay = makeReplay({
    observations: [
      makeObservation({
        turnId: 'onset-ok',
        referenceText: 'hello world',
        hypothesisText: 'hello there',
        durationMs: 1000,
        asymmetryDb: -12,
        overlapOffsetMs: null,
      }),
      makeObservation({
        turnId: 'onset-drop',
        referenceText: 'hello world',
        hypothesisText: 'world there hello',
        durationMs: 2000,
        asymmetryDb: -12,
        sttLatencyMs: 200,
        e2eLatencyMs: 600,
      }),
      makeObservation({
        turnId: 'short-drop-12',
        referenceText: 'hello world',
        hypothesisText: '',
        durationMs: 1000,
        asymmetryDb: -12,
        overlapOffsetMs: -250,
        sttLatencyMs: null,
        e2eLatencyMs: null,
        phoneticMeta: { expectedFirstWord: 'Wait' },
      }),
      makeObservation({
        turnId: 'short-long-12',
        referenceText: 'hello world',
        hypothesisText: '',
        durationMs: 2000,
        asymmetryDb: -12,
        sttLatencyMs: null,
        e2eLatencyMs: null,
      }),
      makeObservation({
        turnId: 'short-drop-18',
        referenceText: 'hello world',
        hypothesisText: '',
        durationMs: 1000,
        asymmetryDb: -18,
        sttLatencyMs: null,
        e2eLatencyMs: null,
      }),
      makeObservation({
        turnId: 'short-ok-18',
        referenceText: 'ใช่ค่ะ',
        hypothesisText: 'ใช่ค่ะ',
        durationMs: 1200,
        asymmetryDb: -18,
        overlapOffsetMs: -200,
        lang: 'th',
        sttLatencyMs: null,
        e2eLatencyMs: null,
        phoneticMeta: { expectedFirstWord: 'ใช่ค่ะ' },
      }),
      makeObservation({
        turnId: 'not-overlap',
        referenceText: 'Jah',
        hypothesisText: 'jah',
        lang: 'et',
        overlapOffsetMs: 0,
        sttLatencyMs: 100,
        e2eLatencyMs: 500,
      }),
    ],
    bargeInDucks: [
      {
        type: 'barge_in_duck',
        turnId: 'short-drop-12',
        speechOnsetMs: 0,
        duckAppliedMs: 20,
        latencyMs: 20,
        tier: 'A',
      },
      {
        type: 'barge_in_duck',
        turnId: 'short-drop-12',
        speechOnsetMs: 0,
        duckAppliedMs: 40,
        latencyMs: 40,
        tier: 'A',
      },
      {
        type: 'barge_in_duck',
        turnId: 'short-drop-12',
        speechOnsetMs: 0,
        duckAppliedMs: 60,
        latencyMs: 60,
        tier: 'A',
      },
      {
        type: 'barge_in_duck',
        turnId: 'short-drop-12',
        speechOnsetMs: 0,
        duckAppliedMs: 200,
        latencyMs: 200,
        tier: 'B',
      },
    ],
  });
  const summary = computeTabletopMetricsSummary(replay);
  assert.equal(summary.firstSyllableTurnCount, 7);
  assert.equal(summary.firstSyllableDeletionRate, 4 / 7);
  assert.equal(summary.shortTurnCountAtMinus12Db, 2);
  assert.equal(summary.shortTurnDropRateAtMinus12Db, 0.5);
  assert.equal(summary.shortTurnCountAtMinus18Db, 2);
  assert.equal(summary.shortTurnDropRateAtMinus18Db, 0.5);
  assert.equal(summary.doubleTalkTurnCount, 2);
  assert.equal(summary.doubleTalkFirstWordSurvival, 0.5);
  assert.equal(summary.localTierADuckingCount, 3);
  assert.equal(summary.localTierADuckingLatencyP50Ms, 40);
  assert.equal(summary.localTierADuckingLatencyP95Ms, 60);
  assert.equal(summary.sttLatencyP50Ms, 200);
  assert.equal(summary.sttLatencyP95Ms, 300);
  assert.equal(summary.e2eLatencyP50Ms, 600);
  assert.equal(summary.e2eLatencyP95Ms, 700);
});

test('computeTabletopMetricsSummary aggregates ERLE, echo leak, and half-duplex fallback', () => {
  const replay = makeReplay({
    observations: [
      makeObservation({
        turnId: 'playout-5',
        isQuietRoomSingleTalk: true,
        echoLeakDetected: true,
      }),
      makeObservation({
        turnId: 'obs-leak',
        isQuietRoomSingleTalk: true,
        phantomTokens: ['ลาก่อน'],
      }),
      makeObservation({
        turnId: 'obs-clean',
        isQuietRoomSingleTalk: true,
      }),
    ],
    ttsPlayouts: [
      makePlayout({
        turnId: 'playout-1',
        isQuietRoomSingleTalk: true,
        phantomSttTokens: ['phantom'],
      }),
      makePlayout({
        turnId: 'playout-2',
        isQuietRoomSingleTalk: true,
        phantomSttTokens: [],
      }),
      makePlayout({
        turnId: 'playout-3',
        isQuietRoomSingleTalk: true,
      }),
      makePlayout({
        turnId: 'playout-4',
        isQuietRoomSingleTalk: false,
        phantomSttTokens: ['ignored'],
      }),
      makePlayout({
        turnId: 'playout-5',
        isQuietRoomSingleTalk: true,
        phantomSttTokens: [],
      }),
    ],
    erleSamples: [
      {
        turnId: 'erle-1',
        erleDb: 30,
        activeFrames: 50,
        adaptationWindowMs: 5000,
        measureWindowMs: 12000,
      },
      {
        turnId: 'erle-2',
        erleDb: 34,
        activeFrames: 50,
        adaptationWindowMs: 5000,
        measureWindowMs: 12000,
      },
    ],
    echoShieldEvents: [
      {
        type: 'echo_shield_event',
        tsMs: 100,
        halfDuplexFallbackEngaged: false,
      },
      {
        type: 'echo_shield_event',
        tsMs: 200,
        halfDuplexFallbackEngaged: true,
      },
      {
        type: 'echo_shield_event',
        tsMs: 300,
        halfDuplexFallbackEngaged: false,
      },
    ],
  });
  const summary = computeTabletopMetricsSummary(replay);
  assert.equal(summary.singleTalkErleDb, 32);
  assert.equal(summary.erleIntervalCount, 2);
  assert.equal(summary.quietRoomTtsTurnCount, 6);
  assert.equal(summary.quietRoomEchoLeakCount, 3);
  assert.equal(summary.quietRoomEchoLeakRate, 0.5);
  assert.equal(summary.halfDuplexFallbackEventCount, 1);
  assert.ok(
    summary.halfDuplexFallbackRate !== null &&
      Math.abs(summary.halfDuplexFallbackRate - 1 / 3) < 1e-9
  );

  const zeroFallback = computeTabletopMetricsSummary(
    makeReplay({
      observations: [makeObservation()],
      echoShieldEvents: [
        {
          type: 'echo_shield_event',
          tsMs: 100,
          halfDuplexFallbackEngaged: false,
        },
      ],
    })
  );
  assert.equal(zeroFallback.halfDuplexFallbackEventCount, 0);
  assert.equal(zeroFallback.halfDuplexFallbackRate, 0);

  const turnsWithoutEvents = computeTabletopMetricsSummary(
    makeReplay({ observations: [makeObservation()] })
  );
  assert.equal(turnsWithoutEvents.halfDuplexFallbackRate, 0);
  assert.equal(turnsWithoutEvents.halfDuplexFallbackEventCount, 0);
});

test('computeTabletopMetricsSummary aggregates gathering and client system metrics', () => {
  const g4 = makeObservation({
    turnId: 'g4',
    subcorpus: 'gathering_f0',
    expectedDbfs: -46,
    gathering: {
      speakerId: 'spk-b',
      estimatedF0Hz: 180,
      groundTruthF0Hz: 181,
      f0AbsErrorHz: 1,
      inferredGender: 'female',
      expectedGender: 'female',
      genderCorrect: true,
      rmsDbfs: null,
      cleanDurationMs: 6000,
    },
  });
  const replay = makeReplay({
    observations: [
      makeObservation({
        turnId: 'g1',
        subcorpus: 'gathering_f0',
        gathering: {
          speakerId: 'spk-a',
          estimatedF0Hz: 120,
          groundTruthF0Hz: 120,
          f0AbsErrorHz: 0,
          inferredGender: 'male',
          expectedGender: 'male',
          genderCorrect: true,
          rmsDbfs: -46,
          cleanDurationMs: 6000,
        },
      }),
      makeObservation({
        turnId: 'g2',
        subcorpus: 'gathering_f0',
        gathering: {
          speakerId: 'spk-b',
          estimatedF0Hz: null,
          groundTruthF0Hz: 200,
          f0AbsErrorHz: null,
          inferredGender: 'neutral',
          expectedGender: 'female',
          genderCorrect: false,
          rmsDbfs: -48,
          cleanDurationMs: 3000,
        },
      }),
      makeObservation({
        turnId: 'g3',
        subcorpus: 'gathering_f0',
        gathering: {
          speakerId: 'spk-c',
          estimatedF0Hz: 300,
          groundTruthF0Hz: 100,
          f0AbsErrorHz: 200,
          inferredGender: 'female',
          expectedGender: 'male',
          genderCorrect: false,
          rmsDbfs: -60,
          cleanDurationMs: 1000,
        },
      }),
      g4,
    ],
    voiceCloneHarvest6sMsBySpeaker: {
      'spk-a': 5000,
      'spk-b': 7000,
      'spk-c': null,
    },
    systemSamples: [
      {
        type: 'system_sample',
        tsMs: 0,
        cpuPct: 2,
        thermalState: 'nominal',
      },
      {
        type: 'system_sample',
        tsMs: 1000,
        cpuPct: 4,
        thermalState: 'fair',
      },
      {
        type: 'system_sample',
        tsMs: 2000,
        cpuPct: 3,
        thermalState: 'fair',
      },
      {
        type: 'system_sample',
        tsMs: 3000,
        cpuPct: 6,
        thermalState: 'serious',
      },
    ],
  });
  replay.metadata.dspDelayMs = 1.5;
  const summary = computeTabletopMetricsSummary(replay);
  assert.equal(summary.gatheringF0EligibleCount, 3);
  assert.equal(summary.gatheringF0ValidCoverage, 2 / 3);
  assert.equal(summary.gatheringF0MaeHz, 0.5);
  assert.equal(summary.gatheringGenderCount, 3);
  assert.equal(summary.gatheringGenderAccuracy, 2 / 3);
  assert.equal(summary.voiceCloneHarvest6sMedianMs, 6000);
  assert.equal(summary.systemSampleCount, 4);
  assert.equal(summary.clientCpuMeanPct, 3.75);
  assert.equal(summary.clientCpuP95Pct, 6);
  assert.equal(summary.worstThermalState, 'serious');
  assert.equal(summary.nominalThermalRate, 0.25);
  assert.equal(summary.dspDelayMs, 1.5);
});

test('computeTabletopMetricsSummary returns nulls for an empty replay', () => {
  const summary = computeTabletopMetricsSummary(makeReplay());
  assert.deepEqual(summary.perLangSide, []);
  assert.equal(summary.nearErrorRateAt0Db, null);
  assert.equal(summary.cleanSpeechErrorRate, null);
  assert.equal(summary.farSideAsymmetryDelta, null);
  assert.equal(summary.thaiFiveToneAccuracy, null);
  assert.equal(summary.thaiFiveToneCount, 0);
  assert.equal(summary.thaiFinalParticleRecallAtMinus12Db, null);
  assert.equal(summary.estonianQ2Q3Accuracy, null);
  assert.equal(summary.firstSyllableDeletionRate, null);
  assert.equal(summary.shortTurnDropRateAtMinus12Db, null);
  assert.equal(summary.singleTalkErleDb, null);
  assert.equal(summary.erleIntervalCount, 0);
  assert.equal(summary.quietRoomEchoLeakRate, null);
  assert.equal(summary.halfDuplexFallbackRate, null);
  assert.equal(summary.doubleTalkFirstWordSurvival, null);
  assert.equal(summary.sttLatencyP50Ms, null);
  assert.equal(summary.gatheringF0ValidCoverage, null);
  assert.equal(summary.voiceCloneHarvest6sMedianMs, null);
  assert.equal(summary.dspDelayMs, null);
  assert.equal(summary.clientCpuMeanPct, null);
  assert.equal(summary.worstThermalState, null);
  assert.equal(summary.nominalThermalRate, null);
  assert.equal(summary.systemSampleCount, 0);
});
