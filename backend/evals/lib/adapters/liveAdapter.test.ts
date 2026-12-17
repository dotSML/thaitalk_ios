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

function variantInfo(id = 'soniox_gemini_polish') {
  const parsed = parseLiveVariant(id).variant!;
  return parsed.info;
}

test('runLiveCase drives sessionInit/audio/activityEnd, captures transcripts + telemetry, and passes query params', async () => {
  const dir = createDatasetDir();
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
              mtModel: 'gemini-4-hydrogen',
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
    assert.equal(result.attempt.modelUsed, 'gemini-4-hydrogen');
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
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runLiveCase auto mode streams trailing silence then audioStreamEnd and records TTS audio latency', async () => {
  const dir = createDatasetDir();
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
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runLiveCase reports timeout when turnComplete never arrives', async () => {
  const dir = createDatasetDir();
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
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runLiveCase reports timeout when ready frame never arrives', async () => {
  const dir = createDatasetDir();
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
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runLiveCase classifies fatal config error frames from the server', async () => {
  const dir = createDatasetDir();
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
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runLiveCase returns missing_audio / invalid-audio config errors before connecting', async () => {
  const dir = createDatasetDir();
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
  fs.rmSync(dir, { recursive: true, force: true });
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
