import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import type { AddressInfo } from 'net';
import { WebSocket } from 'ws';
import { attachLiveTranslateWebSocket } from './liveBridge.ts';
import type { SonioxLiveBridgeController } from './liveBridgeTypes.ts';
import { wsRawDataToUtf8 } from './httpSecurity.ts';
import { buildLiveSessionModelName } from './shared/utils/liveModels.ts';
import { buildSonioxLiveStartConfig } from './shared/utils/sonioxLiveLogic.ts';
import type {
  ConnectUnifiedLiveBridgeOptions,
  SonioxLiveSessionParams,
} from './liveBridgeTypes.ts';
import { GeminiTranscribeSttSession } from './geminiTranscribeSttSession.ts';
import {
  connectLiveSttSession,
  resolveGeminiTranscribeLanguageCodes,
} from './liveSttSession.ts';
import { SonioxSttSession } from './sonioxSttSession.ts';

async function listenEphemeral(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve((server.address() as AddressInfo).port);
    });
  });
}

async function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

function openLiveSocket(
  port: number,
  query: string,
  onMessage: (parsed: Record<string, unknown>, ws: WebSocket) => void,
  onError: (error: Error) => void
): WebSocket {
  const ws = new WebSocket(
    `ws://127.0.0.1:${port}/ws/live-translate${query ? `?${query}` : ''}`
  );
  ws.on('message', (raw) => {
    const parsed = JSON.parse(wsRawDataToUtf8(raw)) as Record<string, unknown>;
    onMessage(parsed, ws);
  });
  ws.on('error', onError);
  return ws;
}

function openForReady(
  port: number,
  query: string
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    openLiveSocket(
      port,
      query,
      (parsed, ws) => {
        if (parsed.type === 'ready') {
          ws.close(1000);
          resolve(parsed);
        }
      },
      reject
    );
  });
}

function errorText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function openForClose(
  port: number,
  query: string
): Promise<{
  code: number;
  reason: string;
  messages: Array<Record<string, unknown>>;
}> {
  return new Promise((resolve, reject) => {
    const messages: Array<Record<string, unknown>> = [];
    const ws = openLiveSocket(
      port,
      query,
      (parsed) => {
        messages.push(parsed);
      },
      reject
    );
    ws.on('close', (code, reason) => {
      resolve({ code, reason: reason.toString('utf8'), messages });
    });
  });
}

async function expectCloseError(
  closePromise: Promise<{
    code: number;
    reason: string;
    messages: Array<Record<string, unknown>>;
  }>,
  code: number,
  pattern: RegExp
): Promise<void> {
  const result = await closePromise;
  assert.equal(result.code, code);
  assert.match(errorText(result.messages[0]?.error), pattern);
}

function mockController(model: string): SonioxLiveBridgeController {
  return {
    model,
    sendAudioBase64: () => {},
    onActivityEnd: () => {},
    onAudioStreamEnd: () => {},
    onToneUpdate: () => {},
    onGenderUpdate: () => {},
    onVoiceOutputUpdate: () => {},
    onContextSeed: () => {},
    onCancelPlayback: () => {},
    onPlaybackState: () => {},
    close: () => {},
  };
}

test('resolveGeminiTranscribeLanguageCodes sends Estonian + Thai hints in auto and locks directional sessions to source language', () => {
  assert.deepEqual(resolveGeminiTranscribeLanguageCodes('auto', 'et'), [
    'et-EE',
    'th-TH',
  ]);
  assert.deepEqual(resolveGeminiTranscribeLanguageCodes('auto', 'en'), [
    'en-US',
    'th-TH',
  ]);
  assert.deepEqual(resolveGeminiTranscribeLanguageCodes('et-to-th', 'et'), [
    'et-EE',
  ]);
  assert.deepEqual(resolveGeminiTranscribeLanguageCodes('en-to-th', 'en'), [
    'en-US',
  ]);
  assert.deepEqual(resolveGeminiTranscribeLanguageCodes('th-to-en', 'en'), [
    'th-TH',
  ]);
  assert.deepEqual(resolveGeminiTranscribeLanguageCodes('th-to-et', 'et'), [
    'th-TH',
  ]);
});

test('liveBridge resolves Gemini STT, Live 1 legacy alias, and Duplex without requiring Soniox', async () => {
  const prevDisable = process.env.DISABLE_GEMINI_LIVE_DUPLEX;
  delete process.env.DISABLE_GEMINI_LIVE_DUPLEX;
  const server = http.createServer();
  const captured: Array<{
    liveModel: string;
    liveTts: string;
    liveStt?: string;
    sonioxKey: string;
    geminiKey?: string;
  }> = [];
  const cleanup = attachLiveTranslateWebSocket(server, {
    getSonioxApiKey: () => '',
    getGeminiApiKey: () => 'gm_test_valid',
    getAnthropicApiKey: () => '',
    getOpenRouterApiKey: () => '',
    connectUnified: async (opts) => {
      captured.push({
        liveModel: opts.params.liveModel,
        liveTts: opts.params.liveTts,
        liveStt: opts.params.liveStt,
        sonioxKey: opts.apiKey,
        geminiKey: opts.geminiApiKey,
      });
      return mockController(
        buildLiveSessionModelName(
          opts.params.liveModel,
          Boolean(opts.params.textOnly),
          opts.params.liveTts,
          opts.params.liveStt
        )
      );
    },
  });
  const port = await listenEphemeral(server);

  try {
    const geminiLlm = await openForReady(
      port,
      'liveModel=gemini-4-helium&liveStt=gemini&liveTts=gemini-3.8-tts'
    );
    assert.equal(geminiLlm.liveModel, 'gemini-4-helium');
    assert.equal(geminiLlm.liveTts, 'gemini-3.8-tts');
    assert.equal(geminiLlm.liveStt, 'gemini-transcribe-live-1');
    assert.equal(
      geminiLlm.model,
      'gemini-transcribe-live-1+gemini-4-helium+gemini-3.8-tts'
    );

    // Missing Soniox STT falls back to Gemini STT and TTS.
    const fallback = await openForReady(
      port,
      'liveModel=gemini-4-helium&liveStt=soniox&liveTts=soniox-tts-rt-v2'
    );
    assert.equal(fallback.liveStt, 'gemini-transcribe-live-1');
    assert.equal(fallback.liveTts, 'gemini-3.8-tts');

    const liveOne = await openForReady(
      port,
      'liveModel=gemini-4-live&liveStt=gemini'
    );
    assert.equal(liveOne.liveModel, 'gemini-live-1');
    assert.equal(liveOne.liveStt, 'gemini-transcribe-live-1');
    assert.equal(liveOne.model, 'gemini-transcribe-live-1+gemini-live-1');

    const liveFull = await openForReady(
      port,
      'liveModel=gemini-live-1-full&turnMode=manual'
    );
    assert.equal(liveFull.liveModel, 'gemini-live-1-full');
    assert.equal(liveFull.model, 'gemini-live-1-full');
    assert.equal(liveFull.liveStt, undefined);

    const duplex = await openForReady(port, 'liveModel=gemini-live-duplex-1');
    assert.equal(duplex.liveModel, 'gemini-live-duplex-1');
    assert.equal(duplex.engineSubMode, 'full_duplex_beta');
    assert.equal(duplex.liveStt, undefined);
    assert.equal(duplex.model, 'gemini-live-duplex-1');

    await expectCloseError(
      openForClose(port, 'liveModel=gemini-live-duplex-1&turnMode=manual'),
      1008,
      /Auto mode/i
    );

    await expectCloseError(
      openForClose(port, 'liveModel=gemini-4-helium&gathering=1&liveStt=gemini'),
      1008,
      /Gathering Mode requires Soniox/i
    );

    process.env.DISABLE_GEMINI_LIVE_DUPLEX = '1';
    await expectCloseError(
      openForClose(port, 'liveModel=gemini-live-duplex-1'),
      1008,
      /disabled/i
    );

    assert.equal(captured.length, 5);
    assert.ok(captured.every((entry) => entry.sonioxKey === ''));
    assert.ok(captured.every((entry) => entry.geminiKey === 'gm_test_valid'));
    assert.equal(captured[0]?.liveStt, 'gemini-transcribe-live-1');
    assert.equal(captured[1]?.liveStt, 'gemini-transcribe-live-1');
    assert.equal(captured[2]?.liveStt, 'gemini-transcribe-live-1');
    assert.equal(captured[3]?.liveStt, undefined);
    assert.equal(captured[4]?.liveStt, undefined);
  } finally {
    if (prevDisable === undefined) delete process.env.DISABLE_GEMINI_LIVE_DUPLEX;
    else process.env.DISABLE_GEMINI_LIVE_DUPLEX = prevDisable;
    cleanup();
    await closeServer(server);
  }
});

function makeLiveParams(
  overrides: Partial<SonioxLiveSessionParams> = {}
): SonioxLiveSessionParams {
  return {
    direction: 'auto',
    partnerLang: 'en',
    turnMode: 'auto',
    tone: 'couple',
    liveModel: 'gemini-4-helium',
    liveTts: 'gemini-3.8-tts',
    enSpeakerGender: 'male',
    thSpeakerGender: 'female',
    enSpeakerName: 'Sten',
    thSpeakerName: 'Ploy',
    recentContext: [],
    speakerMemory: { vocabulary: [], corrections: [] },
    ...overrides,
  };
}

function makeLiveOptions(
  overrides: Partial<ConnectUnifiedLiveBridgeOptions> = {}
): ConnectUnifiedLiveBridgeOptions {
  return {
    apiKey: 'sx_live_key',
    params: makeLiveParams(),
    isAborted: () => false,
    onInputTranscript: () => {},
    onOutputTranscript: () => {},
    onAudioChunk: () => undefined,
    onTurnComplete: () => {},
    onRuntimeError: () => {},
    onRuntimeClose: () => {},
    ...overrides,
  };
}

function makeConnectParams(
  overrides: Partial<
    Parameters<typeof connectLiveSttSession>[0]
  > = {}
): Parameters<typeof connectLiveSttSession>[0] {
  const buildStartConfig = () =>
    buildSonioxLiveStartConfig({
      direction: 'auto',
      partnerLang: 'en',
      turnMode: 'auto',
      tone: 'couple',
      enSpeakerName: 'Sten',
      thSpeakerName: 'Ploy',
      recentContext: [],
      speakerMemory: { vocabulary: [], corrections: [] },
    });
  return {
    backend: 'soniox-stt-rt-v6',
    options: makeLiveOptions(),
    isAborted: () => false,
    buildSonioxStartConfig: buildStartConfig,
    buildGeminiSessionHints: () => ({
      languageCodes: ['en'],
      customVocabulary: ['Khuu'],
    }),
    getAsrStallTimeoutMs: () => 12_000,
    ...overrides,
  };
}

test('connectLiveSttSession throws the exact missing GEMINI_API_KEY error when option and env keys are blank', async () => {
  const prevGeminiKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  try {
    for (const geminiApiKey of [undefined, '', '   ', '\t\n']) {
      await assert.rejects(
        () =>
          connectLiveSttSession(
            makeConnectParams({
              backend: 'gemini-transcribe-live-1',
              options: makeLiveOptions({ geminiApiKey }),
            })
          ),
        {
          message:
            'GEMINI_API_KEY is not configured. Please check your Secrets settings.',
        }
      );
    }

    process.env.GEMINI_API_KEY = '   ';
    await assert.rejects(
      () =>
        connectLiveSttSession(
          makeConnectParams({
            backend: 'gemini-transcribe-live-1',
            options: makeLiveOptions({ geminiApiKey: '  ' }),
          })
        ),
      /GEMINI_API_KEY is not configured/
    );
  } finally {
    if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGeminiKey;
  }
});

test('connectLiveSttSession forwards Gemini options conditionally with sample-rate normalization and key precedence', async () => {
  const prevGeminiKey = process.env.GEMINI_API_KEY;
  const originalConnect = Object.getOwnPropertyDescriptor(
    GeminiTranscribeSttSession,
    'connect'
  );
  assert.ok(originalConnect, 'GeminiTranscribeSttSession.connect must exist');
  const captured: Array<Parameters<typeof GeminiTranscribeSttSession.connect>[0]> =
    [];
  const fakeSession = {} as unknown as GeminiTranscribeSttSession;
  GeminiTranscribeSttSession.connect = async (options) => {
    captured.push(options);
    return fakeSession;
  };
  const openSession = async () => ({
    sendRealtimeInput: () => {},
    close: () => {},
  });
  const hints = () => ({ languageCodes: ['th', 'en'], customVocabulary: ['x'] });
  const isAborted = () => false;
  try {
    process.env.GEMINI_API_KEY = '  env-key  ';
    const returned = await connectLiveSttSession(
      makeConnectParams({
        backend: 'gemini-transcribe-live-1',
        options: makeLiveOptions({
          geminiApiKey: '  opt-key  ',
          params: makeLiveParams({
            inputSampleRate: 8000,
            turnMode: 'manual',
          }),
          openGeminiTranscribeSession: openSession,
          sttConnectTimeoutMs: 1234,
          geminiSttMaxSessionMs: 5678,
          geminiSttRotationLeadMs: 90,
        }),
        buildGeminiSessionHints: hints,
        isAborted,
      })
    );
    assert.equal(returned, fakeSession);
    assert.equal(captured.length, 1);
    const first = captured[0]!;
    assert.equal(first.apiKey, 'opt-key');
    assert.equal(first.inputSampleRate, 8000);
    assert.equal(first.turnMode, 'manual');
    assert.equal(first.isAborted, isAborted);
    assert.equal(first.buildSessionHints, hints);
    assert.equal(first.logPrefix, '[UnifiedLiveBridge][GeminiSTT]');
    assert.equal(first.openSession, openSession);
    assert.equal(first.connectTimeoutMs, 1234);
    assert.equal(first.maxSessionMs, 5678);
    assert.equal(first.rotationLeadMs, 90);

    // Blank option key falls back to trimmed env; 16000 stays 16000; absent optionals are omitted.
    await connectLiveSttSession(
      makeConnectParams({
        backend: 'gemini-transcribe-live-1',
        options: makeLiveOptions({
          geminiApiKey: '   ',
          params: makeLiveParams({ inputSampleRate: 16000 }),
        }),
      })
    );
    const second = captured[1]!;
    assert.equal(second.apiKey, 'env-key');
    assert.equal(second.inputSampleRate, 16000);
    assert.equal('openSession' in second, false);
    assert.equal('connectTimeoutMs' in second, false);
    assert.equal('maxSessionMs' in second, false);
    assert.equal('rotationLeadMs' in second, false);

    // Any non-8000 runtime sample rate normalizes to 16000, and explicit 0 timeouts are forwarded.
    await connectLiveSttSession(
      makeConnectParams({
        backend: 'gemini-transcribe-live-1',
        options: makeLiveOptions({
          geminiApiKey: 'opt-key',
          params: {
            ...makeLiveParams(),
            inputSampleRate: 44_100,
          } as unknown as SonioxLiveSessionParams,
          sttConnectTimeoutMs: 0,
          geminiSttMaxSessionMs: 0,
          geminiSttRotationLeadMs: 0,
        }),
      })
    );
    const third = captured[2]!;
    assert.equal(third.inputSampleRate, 16000);
    assert.equal(third.connectTimeoutMs, 0);
    assert.equal(third.maxSessionMs, 0);
    assert.equal(third.rotationLeadMs, 0);
  } finally {
    Object.defineProperty(
      GeminiTranscribeSttSession,
      'connect',
      originalConnect
    );
    if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGeminiKey;
  }
});

test('connectLiveSttSession forwards Soniox options including region, factory, timeouts, and sample-rate normalization', async () => {
  const originalConnect = Object.getOwnPropertyDescriptor(
    SonioxSttSession,
    'connect'
  );
  assert.ok(originalConnect, 'SonioxSttSession.connect must exist');
  const captured: Array<Parameters<typeof SonioxSttSession.connect>[0]> = [];
  const fakeSession = {} as unknown as SonioxSttSession;
  SonioxSttSession.connect = async (options) => {
    captured.push(options);
    return fakeSession;
  };
  const factory = () => {
    throw new Error('not called');
  };
  const buildStartConfig = () =>
    buildSonioxLiveStartConfig({
      direction: 'auto',
      partnerLang: 'en',
      turnMode: 'auto',
      tone: 'couple',
      enSpeakerName: 'Sten',
      thSpeakerName: 'Ploy',
      recentContext: [],
      speakerMemory: { vocabulary: [], corrections: [] },
    });
  const getAsrStallTimeoutMs = () => 7_654;
  const isAborted = () => false;
  try {
    const candidateUrls = ['ws://127.0.0.1:1/a', 'ws://127.0.0.1:2/b'];
    const returned = await connectLiveSttSession(
      makeConnectParams({
        options: makeLiveOptions({
          apiKey: 'sx_raw_key',
          params: makeLiveParams({
            inputSampleRate: 8000,
            ambientNoisy: true,
            devConfig: { sonioxRegion: 'global' },
          }),
          sttCandidateUrls: candidateUrls,
          webSocketFactory: factory,
          sttConnectTimeoutMs: 11,
          sttVerifyTimeoutMs: 22,
          sttHedgeDelayMs: 33,
          sttPingIntervalMs: 44,
          sttStaleTimeoutMs: 55,
          sttAsrStallTimeoutMs: 66,
          sttRefreshIdleDelayMs: 77,
          sttMaxSessionMs: 88,
          maxSonioxWsBufferedBytes: 99,
        }),
        buildSonioxStartConfig: buildStartConfig,
        getAsrStallTimeoutMs,
        isAborted,
      })
    );
    assert.equal(returned, fakeSession);
    assert.equal(captured.length, 1);
    const full = captured[0]!;
    assert.equal(full.apiKey, 'sx_raw_key');
    assert.equal(full.inputSampleRate, 8000);
    assert.equal(full.ambientNoisy, true);
    assert.equal(full.isAborted, isAborted);
    assert.equal(full.buildStartConfig, buildStartConfig);
    assert.equal(full.getAsrStallTimeoutMs, getAsrStallTimeoutMs);
    assert.equal(full.candidateUrls, candidateUrls);
    assert.equal(full.regionPreference, 'global');
    assert.equal(full.webSocketFactory, factory);
    assert.equal(full.connectTimeoutMs, 11);
    assert.equal(full.verifyTimeoutMs, 22);
    assert.equal(full.hedgeDelayMs, 33);
    assert.equal(full.pingIntervalMs, 44);
    assert.equal(full.staleTimeoutMs, 55);
    assert.equal(full.asrStallTimeoutMs, 66);
    assert.equal(full.refreshIdleDelayMs, 77);
    assert.equal(full.maxSessionMs, 88);
    assert.equal(full.maxBufferedBytes, 99);
    assert.equal(full.logPrefix, '[UnifiedLiveBridge]');

    // Omitted optional maxSessionMs is not forwarded; ambientNoisy coerces truthy values; non-8000 normalizes.
    await connectLiveSttSession(
      makeConnectParams({
        options: makeLiveOptions({
          params: {
            ...makeLiveParams(),
            inputSampleRate: 16_000,
            ambientNoisy: 'yes',
            devConfig: { sonioxRegion: 'eu' },
          } as unknown as SonioxLiveSessionParams,
        }),
      })
    );
    const minimal = captured[1]!;
    assert.equal(minimal.inputSampleRate, 16000);
    assert.equal(minimal.ambientNoisy, true);
    assert.equal(minimal.regionPreference, 'eu');
    assert.equal('maxSessionMs' in minimal, false);

    await connectLiveSttSession(
      makeConnectParams({
        options: makeLiveOptions({
          params: makeLiveParams({ ambientNoisy: undefined }),
        }),
      })
    );
    const coerced = captured[2]!;
    assert.equal(coerced.ambientNoisy, false);
    assert.equal(coerced.regionPreference, undefined);
    assert.equal(coerced.inputSampleRate, 16000);
  } finally {
    Object.defineProperty(SonioxSttSession, 'connect', originalConnect);
  }
});
