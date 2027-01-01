import test from 'node:test';
import assert from 'node:assert/strict';
import {
  KPA_FRAME_BYTES_16K,
  decodeKpaFrame,
} from './kpaFrames.ts';
import { buildReplayUrl, runTabletopReplay } from './replayRunner.ts';
import type {
  IngestedTabletopSession,
  IngestedTabletopTurn,
  Kpa2FrameTelemetry,
  StageEBargeInDuckEvent,
  StageETtsPlayoutEvent,
} from './types.ts';
import {
  parseLiveBinaryAudioFrame,
  type LiveBinaryAudioFrameInput,
} from '../../server/httpSecurity.ts';
import type {
  LivePlaybackProgressEvent,
} from '../../server/liveBridgeTypes.ts';
import type {
  UnifiedLiveBridgeController,
  UnifiedLiveBridgeOptions,
} from '../../server/unifiedLiveBridge.ts';
import type { ClientPlaybackStateEvent } from '../../server/shared/utils/liveProtocolLogic.ts';

interface MockBehavior {
  onTurnEnd?: (
    turnOrdinal: number,
    opts: UnifiedLiveBridgeOptions
  ) => void;
  onPlaybackProgress?: (
    turnOrdinal: number,
    opts: UnifiedLiveBridgeOptions,
    event: LivePlaybackProgressEvent
  ) => void;
}

interface MockServerState {
  options: UnifiedLiveBridgeOptions[];
  binaryFrames: Buffer[];
  playbackStates: ClientPlaybackStateEvent[];
  playbackProgresses: LivePlaybackProgressEvent[];
  activityEnds: number;
  audioStreamEnds: number;
  endedTurns: number;
  closed: number;
  base64AudioChunks: number;
  behavior: MockBehavior;
}

function isReadonlyBufferArray(value: unknown): value is readonly Buffer[] {
  return Array.isArray(value);
}

function binaryInputToBuffer(frame: LiveBinaryAudioFrameInput): Buffer {
  if (Buffer.isBuffer(frame)) return Buffer.from(frame);
  if (isReadonlyBufferArray(frame)) return Buffer.concat([...frame]);
  if (frame instanceof ArrayBuffer) return Buffer.from(frame);
  return Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength);
}

function createMockState(behavior: MockBehavior = {}): MockServerState {
  return {
    options: [],
    binaryFrames: [],
    playbackStates: [],
    playbackProgresses: [],
    activityEnds: 0,
    audioStreamEnds: 0,
    endedTurns: 0,
    closed: 0,
    base64AudioChunks: 0,
    behavior,
  };
}

function mockConnectUnified(
  state: MockServerState
): (opts: UnifiedLiveBridgeOptions) => Promise<UnifiedLiveBridgeController> {
  return async (opts: UnifiedLiveBridgeOptions) => {
    state.options.push(opts);
    const emitTurnEnd = () => {
      state.endedTurns += 1;
      state.behavior.onTurnEnd?.(state.endedTurns, opts);
    };
    const controller: UnifiedLiveBridgeController = {
      model: 'mock-unified-model',
      binaryAudio: opts.binaryAudio === true,
      binaryAudioCapability: {
        protocol: 'kpa1',
        version: 1,
        negotiated: opts.binaryAudio === true,
        sampleRate: 16000,
        frameHeaderBytes: 20,
        maxFrameBytes: 262164,
        maxPayloadBytes: 262144,
        maxBase64Chars: 349528,
      },
      sendBinaryAudioFrame: (frame) => {
        const buffer = binaryInputToBuffer(frame);
        state.binaryFrames.push(buffer);
        const parsed = parseLiveBinaryAudioFrame(buffer);
        if (parsed.ok) {
          return {
            accepted: true,
            payloadBytes: parsed.payloadBytes,
            sampleRate: parsed.sampleRate,
            sequence: parsed.sequence,
          };
        }
        const decoded = decodeKpaFrame(buffer);
        if (decoded.ok) {
          return {
            accepted: true,
            payloadBytes: decoded.frame.payloadBytes,
            sampleRate: decoded.frame.sampleRate,
            sequence: decoded.frame.sequence,
          };
        }
        return { accepted: false, reason: parsed.reason };
      },
      sendAudioBase64: () => {
        state.base64AudioChunks += 1;
      },
      sendAudioPcm16: () => {
        // No-op: binary frames are captured in sendBinaryAudioFrame.
      },
      onActivityEnd: () => {
        state.activityEnds += 1;
        emitTurnEnd();
      },
      onAudioStreamEnd: () => {
        state.audioStreamEnds += 1;
        emitTurnEnd();
      },
      onToneUpdate: () => {
        // no-op
      },
      onGenderUpdate: () => {
        // no-op
      },
      onVoiceOutputUpdate: () => {
        // no-op
      },
      onContextSeed: () => {
        // no-op
      },
      onCancelPlayback: () => {
        // no-op
      },
      onPlaybackState: (event) => {
        state.playbackStates.push(event);
      },
      onPlaybackProgress: (event) => {
        state.playbackProgresses.push(event);
        state.behavior.onPlaybackProgress?.(
          state.endedTurns + 1,
          opts,
          event
        );
      },
      close: () => {
        state.closed += 1;
      },
    };
    return controller;
  };
}

function makeSession(
  turns: IngestedTabletopTurn[],
  overrides: {
    defaultLiveModel?: IngestedTabletopSession['metadata']['defaultLiveModel'];
    ttsPlayouts?: StageETtsPlayoutEvent[];
    bargeInDucks?: StageEBargeInDuckEvent[];
    warnings?: string[];
  } = {}
): IngestedTabletopSession {
  return {
    metadata: {
      sourceKind: 'scripted_manifest',
      sourcePath: '/tmp/tabletop-test.json',
      sessionId: 'tabletop-test-session',
      recordedAt: '2026-12-30T10:00:00.000Z',
      buildVersion: 'test-build',
      stageLabel: 'test-stage',
      aecBackend: 'vpio_videoChat',
      sampleRateHz: 16000,
      ...(overrides.defaultLiveModel
        ? { defaultLiveModel: overrides.defaultLiveModel }
        : {}),
    },
    turns,
    ttsPlayouts: overrides.ttsPlayouts ?? [],
    bargeInDucks: overrides.bargeInDucks ?? [],
    echoShieldEvents: [],
    systemSamples: [],
    warnings: overrides.warnings ?? [],
  };
}

function makeTurn(
  overrides: Partial<IngestedTabletopTurn> & {
    turnId: string;
    pcm16: Buffer;
  }
): IngestedTabletopTurn {
  const durationMs =
    overrides.durationMs ?? overrides.pcm16.length / 32;
  return {
    subcorpus: 'fleurs',
    lang: 'en',
    partnerLang: 'en',
    side: 'near',
    asymmetryDb: 0,
    ambientDba: 30,
    startMs: 0,
    endMs: durationMs,
    durationMs,
    referenceText: 'Test reference',
    speakerId: 'near-speaker',
    ...overrides,
  };
}

function constPcm(sampleCount: number, value: number): Buffer {
  const buf = Buffer.alloc(sampleCount * 2);
  for (let i = 0; i < sampleCount; i += 1) {
    buf.writeInt16LE(value, i * 2);
  }
  return buf;
}

function synthSinePcm16(
  freqHz: number,
  durationMs: number,
  rmsDbfs: number,
  sampleRate = 16000
): Buffer {
  const sampleCount = Math.round((durationMs / 1000) * sampleRate);
  const buf = Buffer.alloc(sampleCount * 2);
  const amplitude = Math.SQRT2 * Math.pow(10, rmsDbfs / 20);
  for (let i = 0; i < sampleCount; i += 1) {
    const t = i / sampleRate;
    const value = Math.max(
      -1,
      Math.min(1, amplitude * Math.sin(2 * Math.PI * freqHz * t))
    );
    buf.writeInt16LE(Math.round(value * 32767), i * 2);
  }
  return buf;
}

function makeKpa2Telemetry(
  overrides: Partial<Kpa2FrameTelemetry> = {}
): Kpa2FrameTelemetry {
  return {
    sileroSpeechProb: 0.42,
    levelerGainDb: 12,
    isPlaybackActive: false,
    isVpioConverged: true,
    isImpulseClamped: false,
    ...overrides,
  };
}

test('offline_jsonl replay uses recorded hypotheses, phantom tokens, ERLE windows, and real gathering F0/harvest', async () => {
  const malePcm = synthSinePcm16(120, 6000, -46);
  const quietPcm = constPcm(16000, 0);
  const turn1 = makeTurn({
    turnId: 'offline-male',
    subcorpus: 'gathering_f0',
    lang: 'en',
    side: 'far',
    startMs: 0,
    endMs: 6000,
    durationMs: 6000,
    referenceText: 'Male voice sample',
    recordedHypothesisText: 'male voice sample',
    recordedSttLatencyMs: 110,
    recordedE2eLatencyMs: 340,
    speakerId: 'far_male',
    groundTruthF0Hz: 120,
    expectedSpeakerGender: 'male',
    expectedDbfs: -46,
    pcm16: malePcm,
  });
  const turn2 = makeTurn({
    turnId: 'offline-quiet',
    subcorpus: 'erle_single_talk',
    lang: 'th',
    partnerLang: 'en',
    side: 'far',
    asymmetryDb: -12,
    startMs: 6000,
    endMs: 7000,
    durationMs: 1000,
    referenceText: 'สวัสดี',
    recordedHypothesisText: '',
    speakerId: 'quiet_speaker',
    isQuietRoomSingleTalk: true,
    adaptationWindowMs: 200,
    measureWindowMs: 500,
    pcm16: quietPcm,
    measurementRawPcm16: constPcm(16000, 1000),
    postVpioRawPcm16: constPcm(16000, 100),
  });
  const playout: StageETtsPlayoutEvent = {
    type: 'tts_playout',
    turnId: 'offline-quiet',
    ttsText: 'สวัสดี',
    startedAtMs: 6000,
    endedAtMs: 7000,
    isQuietRoomSingleTalk: true,
    adaptationWindowMs: 200,
    measureWindowMs: 500,
    phantomSttTokens: ['ครับ'],
  };
  const bargeDuck: StageEBargeInDuckEvent = {
    type: 'barge_in_duck',
    turnId: 'offline-male',
    speechOnsetMs: 100,
    duckAppliedMs: 120,
    latencyMs: 20,
    tier: 'A',
  };
  const session = makeSession([turn1, turn2], {
    defaultLiveModel: 'soniox_gemini_polish',
    ttsPlayouts: [playout],
    bargeInDucks: [bargeDuck],
    warnings: ['fixture warning'],
  });

  const result = await runTabletopReplay(session, {
    mode: 'offline_jsonl',
    wireProtocol: 'kpa2',
    liveModelId: 'soniox-direct',
  });
  assert.equal(result.replayMode, 'offline_jsonl');
  assert.equal(result.wireProtocol, 'kpa2');
  assert.equal(result.liveModelId, 'soniox-direct');
  assert.deepEqual(result.warnings, ['fixture warning']);
  assert.equal(result.observations.length, 2);
  assert.equal(result.ttsPlayouts.length, 1);
  assert.deepEqual(result.ttsPlayouts[0]?.phantomSttTokens, ['ครับ']);
  assert.equal(result.bargeInDucks.length, 1);
  assert.equal(result.bargeInDucks[0]?.tier, 'A');

  const obs1 = result.observations[0];
  assert.ok(obs1);
  assert.equal(obs1.turnId, 'offline-male');
  assert.equal(obs1.hypothesisText, 'male voice sample');
  assert.equal(obs1.provisionalTexts.length, 0);
  assert.equal(obs1.outputText, '');
  assert.equal(obs1.sttLatencyMs, 110);
  assert.equal(obs1.e2eLatencyMs, 340);
  assert.equal(obs1.expectedDbfs, -46);
  assert.equal(obs1.bargeInReceived, true);
  assert.equal(obs1.echoLeakDetected, false);
  assert.equal(obs1.guardrailRejectCount, 0);
  assert.ok(obs1.gathering);
  assert.ok(
    obs1.gathering.estimatedF0Hz !== null &&
      Math.abs(obs1.gathering.estimatedF0Hz - 120) < 3,
    `expected ~120 Hz, got ${obs1.gathering.estimatedF0Hz}`
  );
  assert.equal(obs1.gathering.inferredGender, 'male');
  assert.equal(obs1.gathering.expectedGender, 'male');
  assert.equal(obs1.gathering.genderCorrect, true);
  assert.equal(obs1.gathering.cleanDurationMs, 6000);
  assert.ok(
    obs1.gathering.rmsDbfs !== null &&
      Math.abs(obs1.gathering.rmsDbfs - -46) < 1
  );
  assert.ok(
    obs1.gathering.f0AbsErrorHz !== null &&
      obs1.gathering.f0AbsErrorHz < 3
  );

  const obs2 = result.observations[1];
  assert.ok(obs2);
  assert.equal(obs2.turnId, 'offline-quiet');
  assert.equal(obs2.expectedDbfs, undefined);
  assert.equal(obs2.isQuietRoomSingleTalk, true);
  assert.deepEqual(obs2.phantomTokens, ['ครับ']);
  assert.equal(obs2.echoLeakDetected, true);
  assert.ok(obs2.gathering);
  assert.equal(obs2.gathering.cleanDurationMs, 0);
  assert.equal(obs2.gathering.estimatedF0Hz, null);

  assert.equal(result.voiceCloneHarvest6sMsBySpeaker.far_male, 6000);
  assert.equal(result.voiceCloneHarvest6sMsBySpeaker.quiet_speaker, null);

  assert.equal(result.erleSamples.length, 1);
  const erle = result.erleSamples[0];
  assert.ok(erle);
  assert.equal(erle.turnId, 'offline-quiet');
  assert.ok(Math.abs(erle.erleDb - 20) < 0.1, `ERLE=${erle.erleDb}`);
  assert.equal(erle.activeFrames, 25);
  assert.equal(erle.adaptationWindowMs, 200);
  assert.equal(erle.measureWindowMs, 500);
});

test('live_ws replay streams KPA1 frames, dispatches playback sync frames, collects telemetry/events, and flags quiet-room echo leaks', async () => {
  let quietLeakEmitted = false;
  const state = createMockState({
    onTurnEnd: (turnOrdinal, opts) => {
      if (turnOrdinal === 1) {
        opts.onInputTranscript('Hel', 1, { provisional: true });
        opts.onInputTranscript('Hello', 1, {
          sourceLang: 'en',
          targetLang: 'th',
          avgConfidence: 0.94,
        });
        opts.onOutputTranscript('สวัสดี', 1, {
          sourceLang: 'en',
          targetLang: 'th',
        });
        opts.onTurnComplete(false, 1, {
          sourceLang: 'en',
          targetLang: 'th',
          avgConfidence: 0.91,
          telemetry: {
            turnId: 1,
            sttLagMs: 120,
            e2eMs: 480,
            guardrailRejectCount: 0,
          },
        });
        return;
      }
      if (turnOrdinal === 2) {
        opts.onBargeIn?.({ turnId: 2, text: 'wait' });
        opts.onInputTranscript('wait', 2, {
          sourceLang: 'en',
          targetLang: 'th',
        });
        opts.onOutputTranscript('รอ', 2, {
          sourceLang: 'en',
          targetLang: 'th',
        });
        opts.onGuardrailEvent?.({
          turnId: 2,
          reason: 'meta_commentary',
          action: 'rejected',
        });
        opts.onHealthEvent?.({
          code: 'echo_leak',
          severity: 'warn',
          message: 'echo leak',
        });
        opts.onTurnComplete(false, 2, {
          sourceLang: 'en',
          targetLang: 'th',
          avgConfidence: 0.8,
          telemetry: {
            turnId: 2,
            sttLagMs: 180,
            e2eMs: 720,
            guardrailRejectCount: 1,
          },
        });
        return;
      }
      opts.onOutputTranscript('เงียบ', turnOrdinal, {
        sourceLang: 'en',
        targetLang: 'th',
      });
      opts.onTurnComplete(false, turnOrdinal, {
        sourceLang: 'en',
        targetLang: 'th',
        telemetry: { turnId: turnOrdinal, sttLagMs: 150, e2eMs: 600 },
      });
    },
    onPlaybackProgress: (turnOrdinal, opts) => {
      if (turnOrdinal === 3 && !quietLeakEmitted) {
        quietLeakEmitted = true;
        opts.onInputTranscript('ครับ', 3, { provisional: true });
      }
    },
  });

  const pcm1 = Buffer.alloc(1280, 1);
  const pcm2 = Buffer.alloc(1280, 2);
  const pcm3 = Buffer.alloc(1280, 3);
  const turns: IngestedTabletopTurn[] = [
    makeTurn({
      turnId: 'live-turn-1',
      lang: 'en',
      partnerLang: 'en',
      startMs: 0,
      endMs: 40,
      durationMs: 40,
      referenceText: 'Hello',
      speakerId: 'near-1',
      pcm16: pcm1,
    }),
    makeTurn({
      turnId: 'live-turn-2',
      subcorpus: 'barge_in_double_talk',
      lang: 'en',
      partnerLang: 'en',
      side: 'far',
      asymmetryDb: -12,
      startMs: 40,
      endMs: 80,
      durationMs: 40,
      referenceText: 'Wait',
      ttsText: 'TTS two',
      overlapOffsetMs: -250,
      speakerId: 'far-2',
      pcm16: pcm2,
    }),
    makeTurn({
      turnId: 'live-turn-3',
      subcorpus: 'erle_single_talk',
      lang: 'en',
      partnerLang: 'en',
      startMs: 80,
      endMs: 120,
      durationMs: 40,
      referenceText: 'Quiet text',
      ttsText: 'Quiet text',
      isQuietRoomSingleTalk: true,
      adaptationWindowMs: 20,
      measureWindowMs: 20,
      speakerId: 'near-1',
      pcm16: pcm3,
    }),
  ];
  const session = makeSession(turns, {
    ttsPlayouts: [
      {
        type: 'tts_playout',
        turnId: 'live-turn-2',
        ttsText: 'TTS two',
        startedAtMs: 40,
        endedAtMs: 80,
      },
      {
        type: 'tts_playout',
        turnId: 'live-turn-3',
        ttsText: 'Quiet text',
        startedAtMs: 80,
        endedAtMs: 120,
        isQuietRoomSingleTalk: true,
        adaptationWindowMs: 20,
        measureWindowMs: 20,
      },
    ],
  });

  const result = await runTabletopReplay(session, {
    mode: 'live_ws',
    chunkIntervalMs: 0,
    readyTimeoutMs: 3000,
    turnTimeoutMs: 3000,
    sonioxApiKey: 'test-soniox-key',
    geminiApiKey: 'test-gemini-key',
    connectUnified: mockConnectUnified(state),
  });

  assert.equal(state.options.length, 1);
  const captured = state.options[0];
  assert.ok(captured);
  assert.equal(captured.binaryAudio, true);
  assert.equal(captured.params.liveModel, 'soniox_gemini_polish');
  assert.equal(captured.params.partnerLang, 'en');
  assert.equal(captured.params.direction, 'en-to-th');
  assert.equal(captured.params.turnMode, 'auto');
  assert.equal(captured.params.textOnly, true);
  assert.equal(captured.params.gatheringMode, false);
  assert.equal(captured.params.devConfig?.emitTurnTelemetry, true);
  assert.equal(state.audioStreamEnds, 3);
  assert.equal(state.activityEnds, 0);

  assert.equal(state.binaryFrames.length, 6);
  state.binaryFrames.forEach((frame, index) => {
    const parsed = parseLiveBinaryAudioFrame(frame);
    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;
    assert.equal(parsed.sampleRate, 16000);
    assert.equal(parsed.sequence, index + 1);
    assert.equal(parsed.payloadBytes, KPA_FRAME_BYTES_16K);
    assert.equal(parsed.totalBytes, 20 + KPA_FRAME_BYTES_16K);
  });

  assert.equal(result.replayMode, 'live_ws');
  assert.equal(result.wireProtocol, 'kpa1');
  assert.equal(result.liveModelId, 'soniox_gemini_polish');
  assert.equal(result.observations.length, 3);

  const obs1 = result.observations[0];
  assert.ok(obs1);
  assert.equal(obs1.turnId, 'live-turn-1');
  assert.equal(obs1.hypothesisText, 'Hello');
  assert.deepEqual(obs1.provisionalTexts, ['Hel']);
  assert.equal(obs1.outputText, 'สวัสดี');
  assert.equal(obs1.inputConfidence, 0.94);
  assert.equal(obs1.sttLatencyMs, 120);
  assert.equal(obs1.e2eLatencyMs, 480);
  assert.equal(obs1.bargeInReceived, false);
  assert.equal(obs1.guardrailRejectCount, 0);
  assert.equal(obs1.echoLeakDetected, false);
  assert.deepEqual(obs1.healthCodes, []);
  assert.equal(obs1.error, undefined);
  assert.ok(obs1.gathering);

  const obs2 = result.observations[1];
  assert.ok(obs2);
  assert.equal(obs2.turnId, 'live-turn-2');
  assert.equal(obs2.hypothesisText, 'wait');
  assert.equal(obs2.outputText, 'รอ');
  assert.equal(obs2.bargeInReceived, true);
  assert.equal(obs2.guardrailRejectCount, 1);
  assert.equal(obs2.echoLeakDetected, false);
  assert.ok(obs2.healthCodes.includes('echo_leak'));
  assert.equal(obs2.sttLatencyMs, 180);
  assert.equal(obs2.e2eLatencyMs, 720);

  const obs3 = result.observations[2];
  assert.ok(obs3);
  assert.equal(obs3.turnId, 'live-turn-3');
  assert.equal(obs3.isQuietRoomSingleTalk, true);
  assert.equal(obs3.echoLeakDetected, true);
  assert.ok(obs3.phantomTokens.includes('ครับ'));
  assert.deepEqual(obs3.provisionalTexts, ['ครับ']);
  assert.equal(obs3.hypothesisText, '');

  // playbackState started/ended for turns 2 and 3.
  const startedStates = state.playbackStates.filter(
    (event) => event.state === 'started'
  );
  const endedStates = state.playbackStates.filter(
    (event) => event.state === 'ended'
  );
  assert.ok(startedStates.some((event) => event.turnId === 2));
  assert.ok(startedStates.some((event) => event.turnId === 3));
  assert.ok(endedStates.some((event) => event.turnId === 2));
  assert.ok(endedStates.some((event) => event.turnId === 3));

  const ttsTwoProgress = state.playbackProgresses.filter(
    (event) => event.turnId === 2
  );
  assert.ok(ttsTwoProgress.length > 0);
  assert.equal(ttsTwoProgress[0]?.text, 'TTS two');
  assert.ok((ttsTwoProgress[0]?.durationMs ?? 0) > 0);
  assert.equal(
    ttsTwoProgress.some((event) => event.audioEnded === true),
    true
  );
  assert.ok(
    ttsTwoProgress.some(
      (event) =>
        typeof event.playedMs === 'number' &&
        event.playedMs >= 0 &&
        typeof event.characterIndex === 'number'
    )
  );
  const quietProgress = state.playbackProgresses.filter(
    (event) => event.turnId === 3
  );
  assert.ok(quietProgress.length > 0);
  assert.equal(quietProgress.at(-1)?.audioEnded, true);
});

test('live_ws replay supports KPA2 binary framing and manual activityEnd', async () => {
  const state = createMockState({
    onTurnEnd: (turnOrdinal, opts) => {
      opts.onInputTranscript('Bonjour', turnOrdinal, {
        sourceLang: 'en',
        targetLang: 'th',
      });
      opts.onOutputTranscript('สวัสดี', turnOrdinal, {
        sourceLang: 'en',
        targetLang: 'th',
      });
      opts.onTurnComplete(false, turnOrdinal, {
        sourceLang: 'en',
        targetLang: 'th',
        telemetry: { turnId: turnOrdinal, sttLagMs: 90, e2eMs: 250 },
      });
    },
  });
  const pcm = Buffer.alloc(1280, 9);
  const session = makeSession([
    makeTurn({
      turnId: 'kpa2-turn',
      lang: 'en',
      partnerLang: 'en',
      durationMs: 40,
      pcm16: pcm,
      frameTelemetry: [
        {
          sileroSpeechProb: 0.5,
          levelerGainDb: 3.3,
          isPlaybackActive: true,
          isVpioConverged: true,
          isImpulseClamped: false,
        },
        {
          sileroSpeechProb: 0.25,
          levelerGainDb: -4.1,
          isPlaybackActive: false,
          isVpioConverged: false,
          isImpulseClamped: true,
        },
      ],
    }),
  ]);

  const result = await runTabletopReplay(session, {
    mode: 'live_ws',
    wireProtocol: 'kpa2',
    turnMode: 'manual',
    chunkIntervalMs: 0,
    readyTimeoutMs: 3000,
    turnTimeoutMs: 3000,
    sonioxApiKey: 'test-soniox-key',
    geminiApiKey: 'test-gemini-key',
    connectUnified: mockConnectUnified(state),
  });
  assert.equal(state.audioStreamEnds, 0);
  assert.equal(state.activityEnds, 1);
  assert.equal(state.binaryFrames.length, 2);
  const frame0 = state.binaryFrames[0];
  const frame1 = state.binaryFrames[1];
  assert.ok(frame0);
  assert.ok(frame1);
  assert.equal(frame0.toString('ascii', 0, 4), 'KPA2');
  const decoded0 = decodeKpaFrame(frame0);
  assert.equal(decoded0.ok, true);
  if (!decoded0.ok) return;
  assert.equal(decoded0.frame.protocol, 'kpa2');
  assert.equal(decoded0.frame.version, 2);
  assert.equal(decoded0.frame.sequence, 1);
  assert.equal(decoded0.frame.payloadBytes, 640);
  assert.deepEqual(decoded0.frame.pcm, pcm.subarray(0, 640));
  assert.ok(decoded0.frame.telemetry);
  if (decoded0.frame.telemetry) {
    assert.ok(
      Math.abs(decoded0.frame.telemetry.sileroSpeechProb - 128 / 255) < 1e-9
    );
    assert.equal(decoded0.frame.telemetry.levelerGainDb, 3.25);
    assert.equal(decoded0.frame.telemetry.isPlaybackActive, true);
    assert.equal(decoded0.frame.telemetry.isVpioConverged, true);
    assert.equal(decoded0.frame.telemetry.isImpulseClamped, false);
  }
  const decoded1 = decodeKpaFrame(frame1);
  assert.equal(decoded1.ok, true);
  if (!decoded1.ok) return;
  assert.equal(decoded1.frame.sequence, 2);
  assert.ok(decoded1.frame.telemetry);
  if (decoded1.frame.telemetry) {
    assert.equal(decoded1.frame.telemetry.levelerGainDb, -4);
    assert.equal(decoded1.frame.telemetry.isImpulseClamped, true);
    assert.equal(decoded1.frame.telemetry.isPlaybackActive, false);
  }
  assert.equal(result.wireProtocol, 'kpa2');
  assert.equal(result.observations[0]?.hypothesisText, 'Bonjour');
  assert.equal(result.observations[0]?.sttLatencyMs, 90);
  assert.equal(result.observations[0]?.e2eLatencyMs, 250);
});

test('live_ws gathering replay estimates 120 Hz male and 210 Hz female at -46 dBFS and harvests 6 s clean audio', async () => {
  const state = createMockState({
    onTurnEnd: (turnOrdinal, opts) => {
      opts.onInputTranscript(
        turnOrdinal === 1 ? 'male sample' : 'female sample',
        turnOrdinal,
        { sourceLang: 'en', targetLang: 'th' }
      );
      opts.onOutputTranscript('out', turnOrdinal, {
        sourceLang: 'en',
        targetLang: 'th',
      });
      opts.onTurnComplete(false, turnOrdinal, {
        sourceLang: 'en',
        targetLang: 'th',
        telemetry: { turnId: turnOrdinal, sttLagMs: 100, e2eMs: 400 },
      });
    },
  });
  const malePcm = synthSinePcm16(120, 6000, -46);
  const femalePcm = synthSinePcm16(210, 6000, -46);
  const session = makeSession([
    makeTurn({
      turnId: 'gather-male',
      subcorpus: 'gathering_f0',
      lang: 'en',
      partnerLang: 'en',
      side: 'far',
      startMs: 0,
      endMs: 6000,
      durationMs: 6000,
      referenceText: 'Male gathering sample',
      speakerId: 'far_male_120hz',
      groundTruthF0Hz: 120,
      expectedSpeakerGender: 'male',
      expectedDbfs: -46,
      pcm16: malePcm,
    }),
    makeTurn({
      turnId: 'gather-female',
      subcorpus: 'gathering_f0',
      lang: 'et',
      partnerLang: 'et',
      side: 'far',
      startMs: 6000,
      endMs: 12000,
      durationMs: 6000,
      referenceText: 'Female gathering sample',
      speakerId: 'far_female_210hz',
      groundTruthF0Hz: 210,
      expectedSpeakerGender: 'female',
      expectedDbfs: -46,
      pcm16: femalePcm,
    }),
  ]);

  const result = await runTabletopReplay(session, {
    mode: 'live_ws',
    chunkIntervalMs: 0,
    readyTimeoutMs: 3000,
    turnTimeoutMs: 3000,
    sonioxApiKey: 'test-soniox-key',
    geminiApiKey: 'test-gemini-key',
    connectUnified: mockConnectUnified(state),
  });

  const captured = state.options[0];
  assert.ok(captured);
  assert.equal(captured.binaryAudio, true);
  assert.equal(captured.params.gatheringMode, true);
  assert.equal(captured.params.enableSpeakerDiarization, true);
  assert.equal(state.binaryFrames.length, 600);
  const firstFrame = state.binaryFrames[0];
  assert.ok(firstFrame);
  const parsedFirst = parseLiveBinaryAudioFrame(firstFrame);
  assert.equal(parsedFirst.ok, true);
  if (parsedFirst.ok) {
    assert.equal(parsedFirst.sequence, 1);
    assert.equal(parsedFirst.payloadBytes, 640);
  }
  const lastFrame = state.binaryFrames.at(-1);
  assert.ok(lastFrame);
  const parsedLast = parseLiveBinaryAudioFrame(lastFrame);
  assert.equal(parsedLast.ok, true);
  if (parsedLast.ok) assert.equal(parsedLast.sequence, 600);

  assert.equal(state.playbackStates.length, 0);
  assert.equal(state.playbackProgresses.length, 0);

  const maleObs = result.observations[0];
  const femaleObs = result.observations[1];
  assert.ok(maleObs);
  assert.ok(femaleObs);
  assert.equal(maleObs.expectedDbfs, -46);
  assert.equal(femaleObs.expectedDbfs, -46);
  assert.ok(maleObs.gathering);
  assert.ok(femaleObs.gathering);
  const maleGathering = maleObs.gathering;
  const femaleGathering = femaleObs.gathering;
  assert.ok(
    maleGathering.estimatedF0Hz !== null &&
      Math.abs(maleGathering.estimatedF0Hz - 120) < 3,
    `male F0=${maleGathering.estimatedF0Hz}`
  );
  assert.equal(maleGathering.inferredGender, 'male');
  assert.equal(maleGathering.expectedGender, 'male');
  assert.equal(maleGathering.genderCorrect, true);
  assert.ok(
    maleGathering.rmsDbfs !== null &&
      Math.abs(maleGathering.rmsDbfs - -46) < 1
  );
  assert.equal(maleGathering.cleanDurationMs, 6000);
  assert.ok(
    femaleGathering.estimatedF0Hz !== null &&
      Math.abs(femaleGathering.estimatedF0Hz - 210) < 4,
    `female F0=${femaleGathering.estimatedF0Hz}`
  );
  assert.equal(femaleGathering.inferredGender, 'female');
  assert.equal(femaleGathering.expectedGender, 'female');
  assert.equal(femaleGathering.genderCorrect, true);
  assert.ok(
    femaleGathering.rmsDbfs !== null &&
      Math.abs(femaleGathering.rmsDbfs - -46) < 1
  );
  assert.equal(femaleGathering.cleanDurationMs, 6000);
  assert.equal(result.voiceCloneHarvest6sMsBySpeaker.far_male_120hz, 6000);
  assert.equal(
    result.voiceCloneHarvest6sMsBySpeaker.far_female_210hz,
    12000
  );
});

test('live_ws replay records turn timeout errors without hanging and closes the server', async () => {
  const state = createMockState();
  const session = makeSession([
    makeTurn({
      turnId: 'timeout-turn',
      durationMs: 20,
      pcm16: Buffer.alloc(640, 5),
    }),
  ]);
  const startedAt = Date.now();
  const result = await runTabletopReplay(session, {
    mode: 'live_ws',
    chunkIntervalMs: 0,
    readyTimeoutMs: 3000,
    turnTimeoutMs: 60,
    sonioxApiKey: 'test-soniox-key',
    geminiApiKey: 'test-gemini-key',
    connectUnified: mockConnectUnified(state),
  });
  assert.ok(Date.now() - startedAt < 2500);
  assert.equal(result.observations.length, 1);
  assert.match(
    result.observations[0]?.error ?? '',
    /Timed out waiting for turnComplete/
  );
  assert.ok(
    result.warnings.some((warning) => /Timed out waiting for turnComplete/.test(warning))
  );
});

test('buildReplayUrl preserves secure wss for https/wss and maps http/ws to ws', () => {
  const session = makeSession([
    makeTurn({
      turnId: 'url-turn',
      pcm16: Buffer.alloc(64, 1),
    }),
  ]);
  const settings: Parameters<typeof buildReplayUrl>[2] = {
    mode: 'live_ws',
    wireProtocol: 'kpa1',
    liveModelId: 'soniox_gemini_polish',
    turnMode: 'auto',
    withTts: false,
    chunkIntervalMs: 20,
    readyTimeoutMs: 1000,
    turnTimeoutMs: 1000,
    trailingSilenceMs: 0,
  };
  const cases: Array<[string, string]> = [
    ['https://example.test', 'wss:'],
    ['wss://example.test', 'wss:'],
    ['http://example.test', 'ws:'],
    ['ws://example.test', 'ws:'],
  ];
  for (const [baseUrl, expectedProtocol] of cases) {
    const parsed = new URL(buildReplayUrl(baseUrl, session, settings));
    assert.equal(parsed.protocol, expectedProtocol, baseUrl);
    assert.equal(parsed.pathname, '/ws/live-translate');
    assert.equal(parsed.searchParams.get('binaryAudio'), '1');
  }
});

test('offline gathering observation computes F0 and RMS from clean PCM excluding playback-active chunks', async () => {
  const playbackNoise = synthSinePcm16(300, 1000, -6);
  const cleanVoice = synthSinePcm16(120, 1000, -46);
  const turn = makeTurn({
    turnId: 'clean-gather-turn',
    subcorpus: 'gathering_f0',
    lang: 'en',
    side: 'far',
    startMs: 0,
    endMs: 2000,
    durationMs: 2000,
    referenceText: 'Clean voice after playback',
    speakerId: 'clean_male_120hz',
    groundTruthF0Hz: 120,
    expectedSpeakerGender: 'male',
    expectedDbfs: -46,
    pcm16: Buffer.concat([playbackNoise, cleanVoice]),
  });
  const playout: StageETtsPlayoutEvent = {
    type: 'tts_playout',
    turnId: 'clean-gather-turn',
    ttsText: 'playback noise window',
    startedAtMs: 0,
    endedAtMs: 1000,
  };
  const session = makeSession([turn], { ttsPlayouts: [playout] });
  const result = await runTabletopReplay(session, {
    mode: 'offline_jsonl',
    wireProtocol: 'kpa1',
  });
  const obs = result.observations[0];
  assert.ok(obs);
  assert.equal(obs.expectedDbfs, -46);
  assert.ok(obs.gathering);
  const gathering = obs.gathering;
  assert.ok(gathering);
  assert.equal(gathering.cleanDurationMs, 1000);
  assert.ok(
    gathering.estimatedF0Hz !== null &&
      Math.abs(gathering.estimatedF0Hz - 120) < 3,
    `expected ~120 Hz from clean PCM, got ${gathering.estimatedF0Hz}`
  );
  assert.ok(
    gathering.rmsDbfs !== null && Math.abs(gathering.rmsDbfs - -46) < 1,
    `expected ~-46 dBFS from clean PCM, got ${gathering.rmsDbfs}`
  );
});

test('live_ws playback sync handles signed negative overlap and delayed positive start without stale startsInMs or premature audioEnded', async () => {
  const state = createMockState({
    onTurnEnd: (turnOrdinal, opts) => {
      opts.onTurnComplete(false, turnOrdinal, {
        sourceLang: 'en',
        targetLang: 'th',
        telemetry: { turnId: turnOrdinal, sttLagMs: 100, e2eMs: 300 },
      });
    },
  });
  const session = makeSession(
    [
      makeTurn({
        turnId: 'barge-negative-overlap',
        subcorpus: 'barge_in_double_talk',
        lang: 'en',
        side: 'far',
        asymmetryDb: -12,
        startMs: 1000,
        endMs: 2000,
        durationMs: 1000,
        referenceText: 'Wait',
        ttsText: 'TTS one',
        overlapOffsetMs: -250,
        pcm16: Buffer.alloc(32000, 1),
      }),
      makeTurn({
        turnId: 'delayed-positive-start',
        lang: 'en',
        startMs: 2000,
        endMs: 2200,
        durationMs: 200,
        referenceText: 'Delayed',
        ttsText: 'TTS two',
        pcm16: Buffer.alloc(6400, 2),
      }),
    ],
    {
      ttsPlayouts: [
        {
          type: 'tts_playout',
          turnId: 'barge-negative-overlap',
          ttsText: 'TTS one',
          startedAtMs: 750,
          endedAtMs: 1750,
        },
        {
          type: 'tts_playout',
          turnId: 'delayed-positive-start',
          ttsText: 'TTS two',
          startedAtMs: 2200,
          endedAtMs: 3200,
        },
      ],
    }
  );

  await runTabletopReplay(session, {
    mode: 'live_ws',
    chunkIntervalMs: 0,
    readyTimeoutMs: 3000,
    turnTimeoutMs: 3000,
    sonioxApiKey: 'test-soniox-key',
    geminiApiKey: 'test-gemini-key',
    connectUnified: mockConnectUnified(state),
  });

  const started1 = state.playbackStates.find(
    (event) => event.turnId === 1 && event.state === 'started'
  );
  assert.ok(started1);
  assert.equal(started1.remainingMs, 750);
  assert.equal('startsInMs' in started1, false);

  const progress1 = state.playbackProgresses.filter(
    (event) => event.turnId === 1
  );
  assert.ok(progress1.length > 0);
  assert.ok(
    progress1.some((event) => event.playedMs === 350),
    `expected signed overlap playedMs 350 at 100 ms elapsed, got ${JSON.stringify(
      progress1.map((event) => event.playedMs)
    )}`
  );
  const ended1 = state.playbackStates.find(
    (event) => event.turnId === 1 && event.state === 'ended'
  );
  assert.ok(ended1);
  assert.equal(progress1.at(-1)?.audioEnded, true);
  assert.equal(progress1.at(-1)?.playedMs, 1000);
  assert.equal(progress1.at(-1)?.durationMs, 1000);

  const started2 = state.playbackStates.find(
    (event) => event.turnId === 2 && event.state === 'started'
  );
  assert.ok(started2);
  assert.equal(started2.remainingMs, 1000);
  assert.equal('startsInMs' in started2, false);
  assert.equal(
    state.playbackStates.some(
      (event) => event.turnId === 2 && event.state === 'ended'
    ),
    false,
    'playout ending after turn end must not be force-ended'
  );
  const progress2 = state.playbackProgresses.filter(
    (event) => event.turnId === 2
  );
  assert.ok(progress2.length > 0);
  assert.ok(progress2.every((event) => event.audioEnded !== true));
});

test('live_ws replay propagates fatal errors between turns without streaming later turns', async () => {
  const state = createMockState({
    onTurnEnd: (turnOrdinal, opts) => {
      if (turnOrdinal === 1) {
        opts.onRuntimeError('SONIOX_API_KEY is not configured');
      }
    },
  });
  const session = makeSession([
    makeTurn({
      turnId: 'fatal-turn-1',
      durationMs: 40,
      pcm16: Buffer.alloc(1280, 1),
    }),
    makeTurn({
      turnId: 'fatal-turn-2',
      durationMs: 40,
      pcm16: Buffer.alloc(1280, 2),
    }),
    makeTurn({
      turnId: 'fatal-turn-3',
      durationMs: 40,
      pcm16: Buffer.alloc(1280, 3),
    }),
  ]);
  const result = await runTabletopReplay(session, {
    mode: 'live_ws',
    chunkIntervalMs: 0,
    readyTimeoutMs: 3000,
    turnTimeoutMs: 3000,
    sonioxApiKey: 'test-soniox-key',
    geminiApiKey: 'test-gemini-key',
    connectUnified: mockConnectUnified(state),
  });
  assert.equal(result.observations.length, 3);
  // Only turn 1's 2 frames should be streamed; turns 2 and 3 emit error observations immediately.
  assert.equal(state.binaryFrames.length, 2);
  assert.match(
    result.observations[1]?.error ?? '',
    /not configured|Live voice translation/i
  );
  assert.match(
    result.observations[2]?.error ?? '',
    /not configured|Live voice translation/i
  );
  assert.equal(result.observations[1]?.hypothesisText, '');
  assert.equal(result.observations[2]?.hypothesisText, '');
});

test('live_ws replay expires timed-out server turnIds and ignores stale or mismatched turn-scoped frames', async () => {
  const state = createMockState({
    onTurnEnd: (turnOrdinal, opts) => {
      if (turnOrdinal === 1) {
        opts.onInputTranscript('first-partial', 1, {
          sourceLang: 'en',
          targetLang: 'th',
        });
        return;
      }
      if (turnOrdinal === 2) {
        opts.onInputTranscript('stale-expired', 1, {
          sourceLang: 'en',
          targetLang: 'th',
        });
        opts.onOutputTranscript('stale-output', 1, {
          sourceLang: 'en',
          targetLang: 'th',
        });
        opts.onTurnComplete(false, 1, {
          sourceLang: 'en',
          targetLang: 'th',
          avgConfidence: 0.11,
          telemetry: { turnId: 1, sttLagMs: 999, e2eMs: 999 },
        });
        opts.onBargeIn?.({ turnId: 1, text: 'stale barge' });
        opts.onGuardrailEvent?.({
          turnId: 1,
          reason: 'stale',
          action: 'rejected',
        });

        opts.onInputTranscript('fresh', 2, {
          sourceLang: 'en',
          targetLang: 'th',
        });
        opts.onOutputTranscript('fresh-output', 2, {
          sourceLang: 'en',
          targetLang: 'th',
        });
        opts.onInputTranscript('mismatch', 3, {
          sourceLang: 'en',
          targetLang: 'th',
        });
        opts.onBargeIn?.({ turnId: 3, text: 'mismatch barge' });
        opts.onGuardrailEvent?.({
          turnId: 3,
          reason: 'mismatch',
          action: 'rejected',
        });
        opts.onTurnComplete(false, 3, {
          sourceLang: 'en',
          targetLang: 'th',
          avgConfidence: 0.12,
          telemetry: { turnId: 3, sttLagMs: 888, e2eMs: 888 },
        });
        opts.onTurnComplete(false, 2, {
          sourceLang: 'en',
          targetLang: 'th',
          avgConfidence: 0.88,
          telemetry: { turnId: 2, sttLagMs: 77, e2eMs: 222 },
        });
      }
    },
  });
  const session = makeSession([
    makeTurn({
      turnId: 'expired-turn',
      durationMs: 40,
      pcm16: Buffer.alloc(1280, 1),
    }),
    makeTurn({
      turnId: 'fresh-turn',
      durationMs: 40,
      pcm16: Buffer.alloc(1280, 2),
    }),
  ]);
  const result = await runTabletopReplay(session, {
    mode: 'live_ws',
    chunkIntervalMs: 0,
    readyTimeoutMs: 3000,
    turnTimeoutMs: 250,
    sonioxApiKey: 'test-soniox-key',
    geminiApiKey: 'test-gemini-key',
    connectUnified: mockConnectUnified(state),
  });
  assert.equal(result.observations.length, 2);
  assert.match(
    result.observations[0]?.error ?? '',
    /Timed out waiting for turnComplete/
  );
  const fresh = result.observations[1];
  assert.ok(fresh);
  assert.equal(fresh.error, undefined);
  assert.equal(fresh.hypothesisText, 'fresh');
  assert.equal(fresh.outputText, 'fresh-output');
  assert.equal(fresh.bargeInReceived, false);
  assert.equal(fresh.guardrailRejectCount, 0);
  assert.equal(fresh.inputConfidence, 0.88);
  assert.equal(fresh.sttLatencyMs, 77);
  assert.equal(fresh.e2eLatencyMs, 222);
});

test('offline_jsonl gathering forwards KPA2 frame telemetry into ring filtering, gain inversion, and harvest predicate', async () => {
  const firstTurnTelemetry: Kpa2FrameTelemetry[] = [];
  for (let i = 0; i < 300; i += 1) {
    if (i < 50) {
      firstTurnTelemetry.push(
        makeKpa2Telemetry({ sileroSpeechProb: 0.2 })
      );
    } else if (i < 75) {
      firstTurnTelemetry.push(
        makeKpa2Telemetry({
          sileroSpeechProb: 0.9,
          isImpulseClamped: true,
        })
      );
    } else if (i < 100) {
      firstTurnTelemetry.push(
        makeKpa2Telemetry({
          sileroSpeechProb: 0.9,
          isPlaybackActive: true,
        })
      );
    } else {
      firstTurnTelemetry.push(makeKpa2Telemetry());
    }
  }
  const secondTurnTelemetry: Kpa2FrameTelemetry[] = Array.from(
    { length: 100 },
    () => makeKpa2Telemetry()
  );
  // -34 dBFS client-leveled signal inverts by -12 dB to -46 dBFS physical speech.
  const session = makeSession([
    makeTurn({
      turnId: 'telemetry-turn-1',
      subcorpus: 'gathering_f0',
      lang: 'en',
      side: 'far',
      startMs: 0,
      endMs: 6000,
      durationMs: 6000,
      referenceText: 'Telemetry filtered male voice sample',
      speakerId: 'far_telemetry',
      groundTruthF0Hz: 120,
      expectedSpeakerGender: 'male',
      expectedDbfs: -46,
      pcm16: synthSinePcm16(120, 6000, -34),
      frameTelemetry: firstTurnTelemetry,
    }),
    makeTurn({
      turnId: 'telemetry-turn-2',
      subcorpus: 'gathering_f0',
      lang: 'en',
      side: 'far',
      startMs: 6000,
      endMs: 8000,
      durationMs: 2000,
      referenceText: 'Telemetry filtered second sample',
      speakerId: 'far_telemetry',
      groundTruthF0Hz: 120,
      expectedSpeakerGender: 'male',
      expectedDbfs: -46,
      pcm16: synthSinePcm16(120, 2000, -34),
      frameTelemetry: secondTurnTelemetry,
    }),
  ]);

  const result = await runTabletopReplay(session, {
    mode: 'offline_jsonl',
    wireProtocol: 'kpa2',
  });

  const first = result.observations[0];
  assert.ok(first?.gathering);
  assert.equal(first.gathering.cleanDurationMs, 4000);
  assert.ok(
    first.gathering.estimatedF0Hz !== null &&
      Math.abs(first.gathering.estimatedF0Hz - 120) < 3,
    `expected ~120 Hz, got ${first.gathering.estimatedF0Hz}`
  );
  assert.ok(
    first.gathering.rmsDbfs !== null &&
      Math.abs(first.gathering.rmsDbfs - -46) < 1,
    `expected ~-46 dBFS after inversion, got ${first.gathering.rmsDbfs}`
  );
  assert.equal(result.observations[1]?.gathering?.cleanDurationMs, 2000);
  assert.equal(result.voiceCloneHarvest6sMsBySpeaker.far_telemetry, 8000);
});

test('live_ws KPA2 replay emits sensible default sileroSpeechProb when frameTelemetry is omitted', async () => {
  const state = createMockState({
    onTurnEnd: (turnOrdinal, opts) => {
      opts.onInputTranscript('hello', turnOrdinal, {
        sourceLang: 'en',
        targetLang: 'th',
      });
      opts.onTurnComplete(false, turnOrdinal, {
        sourceLang: 'en',
        targetLang: 'th',
        telemetry: { turnId: turnOrdinal },
      });
    },
  });
  const speechFrame = synthSinePcm16(120, 20, -46);
  const silenceFrame = Buffer.alloc(KPA_FRAME_BYTES_16K);
  const pcm = Buffer.concat([
    speechFrame,
    silenceFrame,
    synthSinePcm16(120, 20, -46),
  ]);
  const session = makeSession(
    [
      makeTurn({
        turnId: 'scripted-kpa2-turn',
        lang: 'en',
        partnerLang: 'en',
        startMs: 0,
        endMs: 60,
        durationMs: 60,
        referenceText: 'hello',
        pcm16: pcm,
      }),
    ],
    {
      ttsPlayouts: [
        {
          type: 'tts_playout',
          turnId: 'scripted-kpa2-turn',
          ttsText: 'hello',
          startedAtMs: 40,
          endedAtMs: 60,
        },
      ],
    }
  );

  await runTabletopReplay(session, {
    mode: 'live_ws',
    wireProtocol: 'kpa2',
    chunkIntervalMs: 0,
    readyTimeoutMs: 3000,
    turnTimeoutMs: 3000,
    sonioxApiKey: 'test-soniox-key',
    geminiApiKey: 'test-gemini-key',
    connectUnified: mockConnectUnified(state),
  });

  assert.equal(state.binaryFrames.length, 3);
  const frames = state.binaryFrames.map((frame) => {
    const decoded = decodeKpaFrame(frame);
    if (!decoded.ok) {
      throw new Error(`failed to decode KPA frame: ${decoded.reason}`);
    }
    return decoded.frame;
  });
  const telemetry0 = frames[0]?.telemetry;
  const telemetry1 = frames[1]?.telemetry;
  const telemetry2 = frames[2]?.telemetry;
  assert.ok(telemetry0);
  assert.ok(telemetry1);
  assert.ok(telemetry2);
  const quantized = (prob: number) => Math.round(prob * 255) / 255;
  assert.ok(
    Math.abs(telemetry0.sileroSpeechProb - quantized(0.85)) < 1e-9,
    `expected speech default 0.85, got ${telemetry0.sileroSpeechProb}`
  );
  assert.ok(
    Math.abs(telemetry1.sileroSpeechProb - quantized(0.1)) < 1e-9,
    `expected silence default 0.10, got ${telemetry1.sileroSpeechProb}`
  );
  assert.ok(
    Math.abs(telemetry2.sileroSpeechProb - quantized(0.05)) < 1e-9,
    `expected playback default 0.05, got ${telemetry2.sileroSpeechProb}`
  );
  assert.equal(telemetry2.isPlaybackActive, true);
});
