import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { AddressInfo } from 'net';
import { WebSocketServer, type WebSocket } from 'ws';
import { runLiveCase, startLiveEvalServer } from './liveAdapter.ts';
import { parseLiveVariant } from './index.ts';
import { buildTestWav, makeResolvedCase } from '../testSupport.ts';

interface ScriptedServer {
  baseWsUrl: string;
  queries: string[];
  close: () => Promise<void>;
}

async function startScriptedServer(
  onConnection: (ws: WebSocket, queries: string[]) => void
): Promise<ScriptedServer> {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((resolve, reject) => {
    wss.once('listening', () => resolve());
    wss.once('error', reject);
  });
  const address = wss.address() as AddressInfo;
  const queries: string[] = [];
  wss.on('connection', (ws, req) => {
    const query = req.url ?? '';
    queries.push(query);
    onConnection(ws, queries);
  });
  return {
    baseWsUrl: `ws://127.0.0.1:${address.port}`,
    queries,
    close: async () => {
      for (const client of wss.clients) {
        try {
          client.terminate();
        } catch {
          // ignore
        }
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    },
  };
}

function parseFrame(raw: unknown): Record<string, unknown> {
  const text = Buffer.isBuffer(raw)
    ? raw.toString('utf8')
    : Array.isArray(raw)
    ? Buffer.concat(raw as Buffer[]).toString('utf8')
    : raw instanceof ArrayBuffer
    ? Buffer.from(raw).toString('utf8')
    : '';
  return JSON.parse(text) as Record<string, unknown>;
}

function createDatasetDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khuu-eval-live-'));
  fs.mkdirSync(path.join(dir, 'audio'));
  fs.writeFileSync(path.join(dir, 'audio', 'test.wav'), buildTestWav({ samples: 320 }));
  return dir;
}

async function withDatasetDir<T>(
  run: (dir: string) => Promise<T>
): Promise<T> {
  const dir = createDatasetDir();
  try {
    return await run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function variantInfo(id = 'soniox_gemini_polish') {
  const parsed = parseLiveVariant(id).variant!;
  return parsed.info;
}

test('runLiveCase drives sessionInit/audio/activityEnd, captures transcripts + telemetry, and passes query params', async () => {
  await withDatasetDir(async (dir) => {
    const receivedFrames: Array<Record<string, unknown>> = [];
    let sessionInit: Record<string, unknown> | null = null;
    const server = await startScriptedServer((ws) => {
      ws.on('message', (raw) => {
        const frame = parseFrame(raw);
        receivedFrames.push(frame);
        if (frame.type === 'sessionInit') {
          sessionInit = frame;
          ws.send(JSON.stringify({ type: 'ready', liveModel: 'soniox_gemini_polish' }));
          return;
        }
        if (typeof frame.audio === 'string') return;
        if (frame.type === 'activityEnd') {
          ws.send(
            JSON.stringify({
              type: 'inputTranscript',
              turnId: 1,
              text: 'Hel',
              provisional: true,
            })
          );
          ws.send(
            JSON.stringify({
              type: 'inputTranscript',
              turnId: 1,
              text: 'Hello',
              avgConfidence: 0.94,
            })
          );
          ws.send(
            JSON.stringify({ type: 'outputTranscript', turnId: 1, text: 'สวัสดี' })
          );
          ws.send(
            JSON.stringify({ type: 'outputTranscript', turnId: 1, text: 'ครับ' })
          );
          ws.send(
            JSON.stringify({
              type: 'turnComplete',
              turnId: 1,
              sourceLang: 'en',
              targetLang: 'th',
              avgConfidence: 0.94,
              telemetry: {
                turnId: 1,
                sttLagMs: 180,
                mtModel: 'gemini-4-helium',
                mtTtftMs: 310,
                mtUsedFallback: false,
                e2eMs: 720,
                guardrailRejectCount: 0,
              },
            })
          );
        }
      });
  });
  try {
    const evalCase = makeResolvedCase({
      id: 'live-1',
      sourceText: 'Hello',
      references: ['สวัสดีครับ'],
      audio: 'audio/test.wav',
      context: [
        { speaker: 'th', originalText: 'สวัสดี', translatedText: 'Hello' },
      ],
      speakerMemory: {
        vocabulary: ['Ploy'],
        corrections: [{ id: 'c1', heard: 'ตัง', meant: 'ตังค์', lang: 'th' }],
      },
      partnerProfile: {
        politeParticle: 'kha',
        register: 'polite',
        customGlossary: { mom: 'แม่' },
      },
    });
    const result = await runLiveCase({
      variant: variantInfo(),
      evalCase,
      datasetDir: dir,
      runtime: { baseWsUrl: server.baseWsUrl, close: async () => {} },
      options: {
        turnMode: 'manual',
        withTts: false,
        timeoutMs: 1000,
        readyTimeoutMs: 500,
        chunkIntervalMs: 5,
      },
    });
    assert.equal(result.attempt.error, undefined);
    assert.equal(result.attempt.outputText, 'สวัสดีครับ');
    assert.equal(result.attempt.status, 'translated');
    assert.equal(result.attempt.modelUsed, 'gemini-4-helium');
    assert.equal(result.attempt.usedFallback, false);
    assert.equal(result.attempt.ttftMs, 310);
    assert.equal(result.inputTranscript, 'Hello');
    assert.equal(result.live.inputTranscript, 'Hello');
    assert.equal(result.live.outputTranscript, 'สวัสดีครับ');
    assert.equal(result.live.inputConfidence, 0.94);
    assert.equal(result.live.telemetry?.e2eMs, 720);
    assert.equal(result.live.telemetry?.sttLagMs, 180);
    assert.ok(result.live.wallClock?.endOfSpeechToCompleteMs !== null);
    assert.ok(result.live.wallClock?.endOfSpeechToCompleteMs !== undefined);
    assert.ok(result.live.audioChunksReceived === 0);

    const query = new URL(`http://local${server.queries[0]}`);
    assert.equal(query.pathname, '/ws/live-translate');
    assert.equal(query.searchParams.get('liveModel'), 'soniox_gemini_polish');
    assert.equal(query.searchParams.get('turnMode'), 'manual');
    assert.equal(query.searchParams.get('textOnly'), '1');
    assert.equal(query.searchParams.get('direction'), 'en-to-th');
    assert.equal(query.searchParams.get('partnerLang'), 'en');
    assert.equal(query.searchParams.get('tone'), 'couple');
    assert.equal(query.searchParams.get('enGender'), 'female');
    assert.ok(sessionInit);
    const init = sessionInit as Record<string, unknown>;
    assert.equal(init.type, 'sessionInit');
    assert.deepEqual(init.recentContext, evalCase.context);
    assert.deepEqual(init.partnerProfile, evalCase.partnerProfile);
    assert.deepEqual(init.speakerMemory, evalCase.speakerMemory);
    assert.deepEqual(init.devConfig, { emitTurnTelemetry: true });
    const frameTypes = receivedFrames.map((f) => f.type ?? 'audio');
    assert.ok(frameTypes.includes('sessionInit'));
    assert.ok(frameTypes.includes('activityEnd'));
    assert.ok(frameTypes.includes('audio'));
    assert.ok(!frameTypes.includes('audioStreamEnd'));
  } finally {
    await server.close();
  }
  });
});

test('runLiveCase auto mode streams trailing silence then audioStreamEnd and records TTS audio latency', async () => {
  await withDatasetDir(async (dir) => {
    const frameTypes: string[] = [];
    const server = await startScriptedServer((ws) => {
      ws.on('message', (raw) => {
        const frame = parseFrame(raw);
        const type =
          typeof frame.type === 'string'
            ? frame.type
            : typeof frame.audio === 'string'
            ? 'audio'
            : 'unknown';
        frameTypes.push(type);
        if (type === 'sessionInit') {
          ws.send(JSON.stringify({ type: 'ready' }));
          return;
        }
        if (type === 'audioStreamEnd') {
          ws.send(JSON.stringify({ type: 'outputTranscript', turnId: 3, text: 'สวัสดี' }));
          ws.send(
            JSON.stringify({
              type: 'audio',
              audio: 'AAAA',
              turnId: 3,
            })
          );
          ws.send(JSON.stringify({ type: 'turnComplete', turnId: 3 }));
        }
      });
  });
  try {
    const result = await runLiveCase({
      variant: variantInfo('soniox_sts_v6'),
      evalCase: makeResolvedCase({
        id: 'live-auto',
        audio: 'audio/test.wav',
        references: ['สวัสดี'],
      }),
      datasetDir: dir,
      runtime: { baseWsUrl: server.baseWsUrl, close: async () => {} },
      options: {
        turnMode: 'auto',
        withTts: true,
        trailingSilenceMs: 10,
        timeoutMs: 1000,
        readyTimeoutMs: 500,
        chunkIntervalMs: 5,
      },
    });
    assert.equal(result.attempt.error, undefined);
    assert.equal(result.attempt.outputText, 'สวัสดี');
    assert.equal(result.live.turnMode, 'auto');
    assert.equal(result.live.audioChunksReceived, 1);
    assert.ok(
      typeof result.live.firstAudioChunkMs === 'number' &&
        result.live.firstAudioChunkMs >= 0
    );
    assert.ok(frameTypes.includes('audioStreamEnd'));
    assert.ok(!frameTypes.includes('activityEnd'));
    const query = new URL(`http://local${server.queries[0]}`);
    assert.equal(query.searchParams.get('turnMode'), 'auto');
    assert.equal(query.searchParams.get('textOnly'), null);
  } finally {
    await server.close();
  }
  });
});

test('runLiveCase reports timeout when turnComplete never arrives', async () => {
  await withDatasetDir(async (dir) => {
    const server = await startScriptedServer((ws) => {
      ws.on('message', (raw) => {
        const frame = parseFrame(raw);
        if (frame.type === 'sessionInit') {
          ws.send(JSON.stringify({ type: 'ready' }));
        }
      });
  });
  try {
    const result = await runLiveCase({
      variant: variantInfo(),
      evalCase: makeResolvedCase({ audio: 'audio/test.wav' }),
      datasetDir: dir,
      runtime: { baseWsUrl: server.baseWsUrl, close: async () => {} },
      options: { timeoutMs: 80, readyTimeoutMs: 500, chunkIntervalMs: 5 },
    });
    assert.equal(result.attempt.error?.category, 'timeout');
    assert.match(result.attempt.error?.message ?? '', /Timed out waiting for turnComplete/);
  } finally {
    await server.close();
  }
  });
});

test('runLiveCase reports timeout when ready frame never arrives', async () => {
  await withDatasetDir(async (dir) => {
    const server = await startScriptedServer(() => {});
    try {
      const result = await runLiveCase({
        variant: variantInfo(),
        evalCase: makeResolvedCase({ audio: 'audio/test.wav' }),
        datasetDir: dir,
        runtime: { baseWsUrl: server.baseWsUrl, close: async () => {} },
        options: { timeoutMs: 500, readyTimeoutMs: 60, chunkIntervalMs: 5 },
      });
      assert.equal(result.attempt.error?.category, 'timeout');
      assert.match(result.attempt.error?.message ?? '', /ready frame/);
    } finally {
      await server.close();
    }
  });
});

test('runLiveCase classifies fatal config error frames from the server', async () => {
  await withDatasetDir(async (dir) => {
    const server = await startScriptedServer((ws) => {
      ws.on('message', (raw) => {
        const frame = parseFrame(raw);
        if (frame.type === 'sessionInit') {
          ws.send(
            JSON.stringify({
              type: 'error',
              error: 'Live voice translation is not configured on this server (missing SONIOX_API_KEY).',
              fatal: true,
            })
          );
        }
      });
  });
  try {
    const result = await runLiveCase({
      variant: variantInfo(),
      evalCase: makeResolvedCase({ audio: 'audio/test.wav' }),
      datasetDir: dir,
      runtime: { baseWsUrl: server.baseWsUrl, close: async () => {} },
      options: { timeoutMs: 500, readyTimeoutMs: 500, chunkIntervalMs: 5 },
    });
    assert.equal(result.attempt.error?.category, 'config');
    assert.ok((result.live.errorEvents ?? []).some((e) => e.fatal === true));
  } finally {
    await server.close();
  }
  });
});

test('runLiveCase returns missing_audio / invalid-audio config errors before connecting', async () => {
  await withDatasetDir(async (dir) => {
    fs.writeFileSync(
      path.join(dir, 'audio', 'bad.wav'),
      buildTestWav({ sampleRate: 44_100 })
    );
    const runtime = { baseWsUrl: 'ws://127.0.0.1:1', close: async () => {} };
    const missing = await runLiveCase({
      variant: variantInfo(),
      evalCase: makeResolvedCase({ audio: 'audio/nope.wav' }),
      datasetDir: dir,
      runtime,
      options: {},
  });
  assert.equal(missing.attempt.error?.category, 'missing_audio');

  const noAudio = await runLiveCase({
    variant: variantInfo(),
    evalCase: makeResolvedCase({ audio: undefined }),
    datasetDir: dir,
    runtime,
    options: {},
  });
  assert.equal(noAudio.attempt.error?.category, 'missing_audio');

  const bad = await runLiveCase({
    variant: variantInfo(),
    evalCase: makeResolvedCase({ audio: 'audio/bad.wav' }),
    datasetDir: dir,
    runtime,
    options: {},
  });
  assert.equal(bad.attempt.error?.category, 'config');
  assert.match(bad.attempt.error?.message ?? '', /ffmpeg -i input/);
  });
});

test('startLiveEvalServer binds an ephemeral local WebSocket endpoint and closes cleanly', async () => {
  const runtime = await startLiveEvalServer({
    sonioxApiKey: 'unused',
    geminiApiKey: 'unused',
    anthropicApiKey: 'unused',
    openrouterApiKey: 'unused',
  });
  try {
    assert.match(runtime.baseWsUrl, /^ws:\/\/127\.0\.0\.1:\d+$/);
  } finally {
    await runtime.close();
  }
});

test('runLiveCase rejects missing/invalid liveModelId, apple_offline, and escaping audio paths before connecting', async () => {
  const runtime = { baseWsUrl: 'ws://127.0.0.1:1', close: async () => {} };
  const missing = { ...variantInfo() };
  delete (missing as { liveModelId?: unknown }).liveModelId;
  const missingResult = await runLiveCase({
    variant: missing,
    evalCase: makeResolvedCase({ audio: 'audio/test.wav' }),
    datasetDir: '/tmp/never',
    runtime,
    options: {},
  });
  assert.equal(missingResult.attempt.error?.category, 'config');
  assert.match(
    missingResult.attempt.error?.message ?? '',
    /missing a valid liveModelId/
  );

  const invalid = {
    ...variantInfo(),
    liveModelId: 'not-a-model' as ReturnType<typeof variantInfo>['liveModelId'],
  };
  const invalidResult = await runLiveCase({
    variant: invalid,
    evalCase: makeResolvedCase({ audio: 'audio/test.wav' }),
    datasetDir: '/tmp/never',
    runtime,
    options: {},
  });
  assert.equal(invalidResult.attempt.error?.category, 'config');
  assert.match(
    invalidResult.attempt.error?.message ?? '',
    /missing a valid liveModelId/
  );

  const apple = {
    ...variantInfo(),
    liveModelId: 'apple_offline' as ReturnType<typeof variantInfo>['liveModelId'],
  };
  const appleResult = await runLiveCase({
    variant: apple,
    evalCase: makeResolvedCase({ audio: 'audio/test.wav' }),
    datasetDir: '/tmp/never',
    runtime,
    options: {},
  });
  assert.equal(appleResult.attempt.error?.category, 'config');
  assert.match(
    appleResult.attempt.error?.message ?? '',
    /apple_offline runs on-device in the app/
  );

  await withDatasetDir(async (dir) => {
    const escape = await runLiveCase({
      variant: variantInfo(),
      evalCase: makeResolvedCase({ audio: '../outside.wav' }),
      datasetDir: dir,
      runtime,
      options: {},
    });
    assert.equal(escape.attempt.error?.category, 'config');
    assert.match(escape.attempt.error?.message ?? '', /escapes the dataset directory/);
  });
});

test('runLiveCase ignores malformed frames and collects provisional, span, guardrail, health, and telemetry fields', async () => {
  await withDatasetDir(async (dir) => {
    const server = await startScriptedServer((ws) => {
      ws.on('message', (raw) => {
        const frame = parseFrame(raw);
        if (frame.type === 'sessionInit') {
          ws.send(JSON.stringify({ type: 'ready' }));
          return;
        }
        if (typeof frame.audio === 'string') return;
        if (frame.type === 'activityEnd') {
          for (const malformed of ['not json', '[]', 'null', '42', '{}']) {
            ws.send(malformed);
          }
          ws.send(
            JSON.stringify({
              type: 'inputTranscript',
              turnId: 1,
              text: 'Hel',
              provisional: true,
            })
          );
          ws.send(
            JSON.stringify({
              type: 'inputTranscript',
              turnId: 1,
              text: 'Hello',
              avgConfidence: 0.91,
              uncertainSpans: [{}, {}],
            })
          );
          ws.send(
            JSON.stringify({
              type: 'inputTranscript',
              turnId: 'bogus',
              text: 'ZeroTurn',
              avgConfidence: 'bad',
              uncertainSpans: 'bad',
            })
          );
          ws.send(
            JSON.stringify({
              type: 'outputTranscript',
              turnId: 1,
              text: '',
            })
          );
          ws.send(
            JSON.stringify({
              type: 'outputTranscript',
              turnId: 1,
              text: 'สวัสดี',
            })
          );
          ws.send(
            JSON.stringify({
              type: 'outputTranscript',
              turnId: 1,
              text: 123,
            })
          );
          ws.send(
            JSON.stringify({
              type: 'outputTranscript',
              turnId: 1,
              text: 'ครับ',
            })
          );
          ws.send(
            JSON.stringify({
              type: 'guardrail_event',
              reason: 'meta_commentary',
              detail: 'detail text',
              action: 'rejected',
              targetLang: 'th',
            })
          );
          ws.send(JSON.stringify({ type: 'guardrail_event' }));
          ws.send(
            JSON.stringify({
              type: 'health',
              code: 'stt_stall',
              severity: 'warning',
              message: 'lag',
              detail: 'more',
            })
          );
          ws.send(JSON.stringify({ type: 'health', code: 123 }));
          ws.send(
            JSON.stringify({
              type: 'error',
              error: 'transient blip',
            })
          );
          ws.send(JSON.stringify({ type: 'error', fatal: false }));
          ws.send(JSON.stringify({ type: 'error', error: 123, fatal: 'yes' }));
          ws.send(
            JSON.stringify({
              type: 'turnComplete',
              turnId: 1,
              sourceLang: 'fr',
              targetLang: 'th',
              avgConfidence: 0.5,
              uncertainSpans: [{}, {}, {}],
              telemetry: {
                turnId: 1,
                sttLagMs: '180',
                mtModel: 'gemini-4-helium',
                mtTtftMs: 310,
                mtUsedFallback: true,
                shedLoad: true,
                sttRegion: 'eu',
                dropReason: '',
                queueDepth: null,
                e2eMs: 720,
                guardrailRejectCount: 0,
                timestamp: 12345,
              },
            })
          );
        }
      });
  });
  try {
    const result = await runLiveCase({
      variant: variantInfo(),
      evalCase: makeResolvedCase({
        id: 'live-events',
        sourceText: 'Hello',
        references: ['สวัสดีครับ'],
        audio: 'audio/test.wav',
      }),
      datasetDir: dir,
      runtime: { baseWsUrl: server.baseWsUrl, close: async () => {} },
      options: {
        turnMode: 'manual',
        withTts: false,
        timeoutMs: 1000,
        readyTimeoutMs: 500,
        chunkIntervalMs: 5,
      },
    });
    assert.equal(result.attempt.error, undefined);
    assert.equal(result.attempt.outputText, 'สวัสดีครับ');
    assert.equal(result.attempt.status, 'translated');
    assert.equal(result.attempt.modelUsed, 'gemini-4-helium');
    assert.equal(result.attempt.usedFallback, true);
    assert.equal(result.attempt.ttftMs, 310);
    assert.equal(result.inputTranscript, 'Hello');
    assert.equal(result.live.inputTranscript, 'Hello');
    assert.equal(result.live.outputTranscript, 'สวัสดีครับ');
    assert.equal(result.live.inputConfidence, 0.91);
    assert.equal(result.live.uncertainSpanCount, 3);
    assert.equal(result.live.turnCompleteEmpty, false);
    assert.equal(result.live.telemetry?.turnId, 1);
    assert.equal(result.live.telemetry?.mtTtftMs, 310);
    assert.equal(result.live.telemetry?.e2eMs, 720);
    assert.equal(result.live.telemetry?.sttRegion, 'eu');
    assert.equal(result.live.telemetry?.dropReason, '');
    assert.equal(result.live.telemetry?.timestamp, 12345);
    assert.equal(result.live.telemetry?.mtUsedFallback, true);
    assert.equal(result.live.telemetry?.shedLoad, true);
    assert.equal('sttLagMs' in (result.live.telemetry ?? {}), false);
    assert.equal('queueDepth' in (result.live.telemetry ?? {}), false);
    assert.deepEqual(result.live.guardrailEvents, [
      {
        reason: 'meta_commentary',
        detail: 'detail text',
        action: 'rejected',
        targetLang: 'th',
      },
      {},
    ]);
    assert.deepEqual(result.live.healthEvents, [
      {
        code: 'stt_stall',
        severity: 'warning',
        message: 'lag',
        detail: 'more',
      },
      {},
    ]);
    assert.deepEqual(result.live.errorEvents, [
      { error: 'transient blip', fatal: false },
      { error: 'Live session error', fatal: false },
      { error: 'Live session error', fatal: false },
    ]);
    assert.ok(
      typeof result.live.wallClock?.endOfSpeechToFirstOutputMs === 'number' &&
        result.live.wallClock.endOfSpeechToFirstOutputMs >= 0
    );
    assert.ok(
      typeof result.live.wallClock?.endOfSpeechToCompleteMs === 'number' &&
        result.live.wallClock.endOfSpeechToCompleteMs >= 0
    );
  } finally {
    await server.close();
  }
  });
});

test('runLiveCase falls back to liveModelId metadata and omits optional sessionInit fields', async () => {
  await withDatasetDir(async (dir) => {
    let sessionInit: Record<string, unknown> | null = null;
    const server = await startScriptedServer((ws) => {
      ws.on('message', (raw) => {
        const frame = parseFrame(raw);
        if (frame.type === 'sessionInit') {
          sessionInit = frame;
          ws.send(JSON.stringify({ type: 'ready' }));
          return;
        }
        if (typeof frame.audio === 'string') return;
        if (frame.type === 'activityEnd') {
          ws.send(
            JSON.stringify({ type: 'outputTranscript', turnId: 1, text: 'สวัสดี' })
          );
          ws.send(
            JSON.stringify({
              type: 'turnComplete',
              turnId: 1,
              telemetry: { mtUsedFallback: true },
            })
          );
        }
      });
  });
  try {
    const result = await runLiveCase({
      variant: variantInfo(),
      evalCase: makeResolvedCase({
        id: 'live-minimal',
        audio: 'audio/test.wav',
        speakerMemory: undefined,
        scenePreset: undefined,
        sessionGlossary: undefined,
        partnerProfile: undefined,
      }),
      datasetDir: dir,
      runtime: { baseWsUrl: server.baseWsUrl, close: async () => {} },
      options: {
        turnMode: 'manual',
        withTts: false,
        timeoutMs: 1000,
        readyTimeoutMs: 500,
        chunkIntervalMs: 5,
      },
    });
    assert.equal(result.attempt.error, undefined);
    assert.equal(result.attempt.outputText, 'สวัสดี');
    assert.equal(result.attempt.modelUsed, 'soniox_gemini_polish');
    assert.equal(result.attempt.usedFallback, true);
    assert.equal(result.attempt.ttftMs, null);
    assert.equal(result.live.outputTranscript, 'สวัสดี');
    assert.equal(result.live.inputConfidence, null);
    assert.equal(result.live.uncertainSpanCount, 0);
    assert.equal(result.live.turnCompleteEmpty, false);
    assert.ok(
      typeof result.live.wallClock?.endOfSpeechToFirstOutputMs === 'number' &&
        typeof result.live.wallClock?.endOfSpeechToCompleteMs === 'number'
    );
    assert.ok(sessionInit);
    const init = sessionInit as Record<string, unknown>;
    for (const omitted of [
      'speakerMemory',
      'scenePreset',
      'sessionGlossary',
      'partnerProfile',
    ]) {
      assert.equal(omitted in init, false, `sessionInit should omit ${omitted}`);
    }
    assert.deepEqual(init.recentContext, []);
    assert.equal(init.enSpeakerName, 'Sten');
    assert.equal(init.thSpeakerName, 'Ploy');
  } finally {
    await server.close();
  }
  });
});

test('runLiveCase classifies WebSocket close, error, timeout, and fatal frames before turnComplete', async () => {
  await withDatasetDir(async (dir) => {
    const runtimeFor = (baseWsUrl: string) => ({ baseWsUrl, close: async () => {} });
      const closeServer = await startScriptedServer((ws) => {
        ws.close(1011, 'boom');
      });
      try {
        const closed = await runLiveCase({
          variant: variantInfo(),
          evalCase: makeResolvedCase({ audio: 'audio/test.wav' }),
          datasetDir: dir,
          runtime: runtimeFor(closeServer.baseWsUrl),
          options: { timeoutMs: 500, readyTimeoutMs: 500, chunkIntervalMs: 5 },
        });
        assert.equal(closed.attempt.error?.category, 'protocol_error');
        assert.match(
          closed.attempt.error?.message ?? '',
          /Live WebSocket closed before turnComplete \(code=1011\) \(boom\)/
        );
      } finally {
        await closeServer.close();
      }

      const refusedServer = await startScriptedServer(() => {});
      const refusedUrl = refusedServer.baseWsUrl;
      await refusedServer.close();
      const refused = await runLiveCase({
        variant: variantInfo(),
        evalCase: makeResolvedCase({ audio: 'audio/test.wav' }),
        datasetDir: dir,
        runtime: runtimeFor(refusedUrl),
        options: { timeoutMs: 500, readyTimeoutMs: 500, chunkIntervalMs: 5 },
      });
      assert.equal(refused.attempt.error?.category, 'protocol_error');
      assert.match(
        refused.attempt.error?.message ?? '',
        /Live WebSocket (error|closed before turnComplete)/
      );

      await assert.rejects(
        () =>
          runLiveCase({
            variant: variantInfo(),
            evalCase: makeResolvedCase({ audio: 'audio/test.wav' }),
            datasetDir: dir,
            runtime: runtimeFor('not a valid websocket url'),
            options: { timeoutMs: 100, readyTimeoutMs: 100, chunkIntervalMs: 5 },
          }),
        /Invalid URL/
      );

      const fatalServer = await startScriptedServer((ws) => {
        ws.on('message', (raw) => {
          const frame = parseFrame(raw);
          if (frame.type === 'sessionInit') {
            ws.send(
              JSON.stringify({
                type: 'error',
                error: 'upstream idle timeout detected',
                fatal: true,
              })
            );
          }
        });
      });
      try {
        const fatal = await runLiveCase({
          variant: variantInfo(),
          evalCase: makeResolvedCase({ audio: 'audio/test.wav' }),
          datasetDir: dir,
          runtime: runtimeFor(fatalServer.baseWsUrl),
          options: { timeoutMs: 500, readyTimeoutMs: 500, chunkIntervalMs: 5 },
        });
        assert.equal(fatal.attempt.error?.category, 'timeout');
        assert.equal(fatal.attempt.error?.message, 'upstream idle timeout detected');
        assert.deepEqual(fatal.live.errorEvents, [
          { error: 'upstream idle timeout detected', fatal: true },
        ]);
        assert.equal(fatal.live.wallClock, undefined);
      } finally {
        await fatalServer.close();
      }
  });
});

test('runLiveCase wallClock branches cover timeout after speech and output-before-timeout', async () => {
  await withDatasetDir(async (dir) => {
    const silentServer = await startScriptedServer((ws) => {
      ws.on('message', (raw) => {
        const frame = parseFrame(raw);
        if (frame.type === 'sessionInit') {
          ws.send(JSON.stringify({ type: 'ready' }));
        }
      });
    });
    try {
      const silent = await runLiveCase({
        variant: variantInfo(),
        evalCase: makeResolvedCase({ audio: 'audio/test.wav' }),
        datasetDir: dir,
        runtime: { baseWsUrl: silentServer.baseWsUrl, close: async () => {} },
        options: { timeoutMs: 60, readyTimeoutMs: 500, chunkIntervalMs: 5 },
      });
      assert.equal(silent.attempt.error?.category, 'timeout');
      assert.equal(silent.attempt.outputText, '');
      assert.deepEqual(silent.live.wallClock, {
        endOfSpeechToFirstOutputMs: null,
        endOfSpeechToCompleteMs: null,
      });
    } finally {
      await silentServer.close();
    }

    const lateServer = await startScriptedServer((ws) => {
      ws.on('message', (raw) => {
        const frame = parseFrame(raw);
        if (frame.type === 'sessionInit') {
          ws.send(JSON.stringify({ type: 'ready' }));
          return;
        }
        if (typeof frame.audio === 'string') return;
        if (frame.type === 'activityEnd') {
          ws.send(
            JSON.stringify({
              type: 'outputTranscript',
              turnId: 1,
              text: 'สวัสดี',
            })
          );
        }
      });
    });
    try {
      const late = await runLiveCase({
        variant: variantInfo(),
        evalCase: makeResolvedCase({ audio: 'audio/test.wav' }),
        datasetDir: dir,
        runtime: { baseWsUrl: lateServer.baseWsUrl, close: async () => {} },
        options: { timeoutMs: 60, readyTimeoutMs: 500, chunkIntervalMs: 5 },
      });
      assert.equal(late.attempt.error?.category, 'timeout');
      assert.equal(late.attempt.outputText, '');
      assert.equal(late.live.outputTranscript, '');
      assert.equal(late.live.wallClock?.endOfSpeechToCompleteMs, null);
      assert.ok(
        typeof late.live.wallClock?.endOfSpeechToFirstOutputMs === 'number' &&
          late.live.wallClock.endOfSpeechToFirstOutputMs >= 0
      );
    } finally {
      await lateServer.close();
    }
  });
});
