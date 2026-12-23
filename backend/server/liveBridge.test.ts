import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import type { AddressInfo } from 'net';
import { WebSocket } from 'ws';
import {
  MAX_CLIENT_WS_AUDIO_BUFFERED_BYTES,
  attachLiveTranslateWebSocket,
  parsePausePacing,
  parseScenePreset,
} from './liveBridge.ts';
import type {
  LiveDevConfigUpdateResult,
  SonioxLiveBridgeController,
} from './liveBridgeTypes.ts';
import type { ServerDevConfig } from './shared/utils/devSettings.ts';
import type { ContextMessage, PartnerProfile } from './shared/types/translator.ts';
import {
  LIVE_BINARY_AUDIO_HEADER_BYTES,
  LIVE_BINARY_AUDIO_MAGIC,
  LIVE_BINARY_AUDIO_TYPE_PCM16LE,
  LIVE_BINARY_AUDIO_VERSION,
  LIVE_BINARY_TTS_HEADER_BYTES,
  LIVE_BINARY_TTS_MAGIC,
  LIVE_BINARY_TTS_SAMPLE_RATE,
  parseLiveBinaryAudioFrame,
  parseLiveBinaryTtsFrame,
  wsRawDataToUtf8,
} from './httpSecurity.ts';
import { buildLiveSessionModelName } from './shared/utils/liveModels.ts';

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
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 3_000,
  label = 'condition'
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  if (predicate()) return;
  throw new Error(`Timed out waiting for ${label}`);
}

function createDeferredGateQueue(): {
  wait: () => Promise<void>;
  release: () => void;
} {
  const pending: Array<() => void> = [];
  let permits = 0;
  return {
    wait(): Promise<void> {
      if (permits > 0) {
        permits -= 1;
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        pending.push(resolve);
      });
    },
    release(): void {
      const resolve = pending.shift();
      if (resolve) {
        resolve();
      } else {
        permits += 1;
      }
    },
  };
}

function errorText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function createMockController(model: string): {
  controller: SonioxLiveBridgeController;
  events: string[];
} {
  const events: string[] = [];
  return {
    events,
    controller: {
      model,
      sendAudioBase64: (b64) => events.push(`audio:${b64.length}`),
      onActivityEnd: () => events.push('activityEnd'),
      onAudioStreamEnd: () => events.push('audioStreamEnd'),
      onToneUpdate: (t) => {
        events.push(`tone:${t}`);
      },
      onGenderUpdate: (en, th) => {
        events.push(`gender:${en}/${th}`);
      },
      onVoiceOutputUpdate: (muted) => events.push(`muted:${muted}`),
      onContextSeed: (turns) => events.push(`seed:${turns.length}`),
      onCancelPlayback: (id) => events.push(`cancel:${id ?? 'all'}`),
      onPlaybackState: (ev) => events.push(`playback:${ev.state}`),
      close: () => events.push('close'),
    },
  };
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
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/ws/live-translate${query ? `?${query}` : ''}`
    );
    ws.on('message', (raw) => {
      messages.push(JSON.parse(wsRawDataToUtf8(raw)) as Record<string, unknown>);
    });
    ws.on('close', (code, reason) => {
      resolve({ code, reason: reason.toString('utf8'), messages });
    });
    ws.on('error', reject);
  });
}

function openForReady(
  port: number,
  query: string
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/ws/live-translate${query ? `?${query}` : ''}`
    );
    ws.on('message', (raw) => {
      const parsed = JSON.parse(wsRawDataToUtf8(raw)) as Record<string, unknown>;
      if (parsed.type === 'ready') {
        ws.close(1000);
        resolve(parsed);
      }
    });
    ws.on('error', reject);
  });
}

test('liveBridge fails fast with fatal SONIOX_API_KEY error and 1008 when Soniox-coupled models lack that key', async () => {
  const server = http.createServer();
  let unifiedCalled = false;
  const cleanup = attachLiveTranslateWebSocket(server, {
    getSonioxApiKey: () => '',
    getGeminiApiKey: () => 'gm_test_valid',
    getAnthropicApiKey: () => 'sk-ant-valid',
    connectUnified: async () => {
      unifiedCalled = true;
      return createMockController('soniox-stt-rt-v6+gemini-4-live').controller;
    },
  });
  const port = await listenEphemeral(server);

  try {
    for (const query of [
      'direction=auto&turnMode=auto',
      'liveModel=soniox-direct&liveTts=soniox-tts-rt-v2',
      'liveModel=soniox_sts_v6&liveTts=soniox-tts-rt-v2',
    ]) {
      const res = await openForClose(port, query);
      assert.equal(res.code, 1008);
      assert.equal(res.messages.length, 1);
      assert.equal(res.messages[0]?.type, 'error');
      assert.equal(res.messages[0]?.fatal, true);
      assert.match(errorText(res.messages[0]?.error), /SONIOX_API_KEY/i);
    }
    assert.equal(unifiedCalled, false);
  } finally {
    cleanup();
    await closeServer(server);
  }
});

test('liveBridge maps Soniox 401 handshake errors truthfully to Soniox (never blaming Gemini)', async () => {
  const server = http.createServer();
  const cleanup = attachLiveTranslateWebSocket(server, {
    getSonioxApiKey: () => 'sk_test_bad',
    getGeminiApiKey: () => 'gm_test_valid',
    connectUnified: async () => {
      throw new Error('Unexpected server response: 401');
    },
  });
  const port = await listenEphemeral(server);

  try {
    const { messages } = await openForClose(port, 'direction=auto&turnMode=auto');
    assert.equal(messages.length, 1);
    assert.equal(messages[0]?.type, 'error');
    assert.equal(messages[0]?.fatal, true);
    const errText = errorText(messages[0]?.error);
    assert.match(errText, /Soniox API access was rejected/i);
    assert.doesNotMatch(errText, /Gemini/i);
  } finally {
    cleanup();
    await closeServer(server);
  }
});

test('liveBridge routes zero-drift default and canonical ?liveModel=&liveTts= through connectUnified, ignores dead PWA query aliases, and honors awaitInit sessionInit', async () => {
  const server = http.createServer();
  const captured: Array<{
    liveModel: string;
    liveTts: string;
    enName: string;
    thName: string;
    vocab: string[];
  }> = [];
  const regularMock = createMockController(
    'soniox-stt-rt-v6+soniox_gemini_polish+soniox-tts-rt-v2'
  );
  let triggerMockTurn: (() => void) | null = null;

  const cleanup = attachLiveTranslateWebSocket(server, {
    getSonioxApiKey: () => 'sk_test_valid',
    getGeminiApiKey: () => 'gm_test_valid',
    getAnthropicApiKey: () => 'sk-ant-valid',
    connectUnified: async (opts) => {
      captured.push({
        liveModel: opts.params.liveModel,
        liveTts: opts.params.liveTts,
        enName: opts.params.enSpeakerName,
        thName: opts.params.thSpeakerName,
        vocab: opts.params.speakerMemory.vocabulary,
      });
      if (captured.length === 1) {
        triggerMockTurn = () => {
          opts.onInputTranscript('Hello', 1, {
            sourceLang: 'en',
            targetLang: 'th',
          });
          opts.onOutputTranscript('สวัสดี', 1, {
            sourceLang: 'en',
            targetLang: 'th',
          });
          opts.onAudioChunk('AAAA', 1, 'th');
          opts.onTurnComplete(false, 1, { sourceLang: 'en', targetLang: 'th' });
        };
        return regularMock.controller;
      }
      return createMockController(
        buildLiveSessionModelName(
          opts.params.liveModel,
          Boolean(opts.params.textOnly),
          opts.params.liveTts
        )
      ).controller;
    },
  });
  const port = await listenEphemeral(server);

  try {
    // 1. Omitted liveModel/liveTts -> zero-drift default Soniox Gemini Polish, honors awaitInit sessionInit + control frames
    const regularFrames = await new Promise<Array<Record<string, unknown>>>(
      (resolve, reject) => {
        const frames: Array<Record<string, unknown>> = [];
        const ws = new WebSocket(
          `ws://127.0.0.1:${port}/ws/live-translate?direction=auto&turnMode=auto&awaitInit=1`
        );
        ws.on('open', () => {
          ws.send(
            JSON.stringify({
              type: 'sessionInit',
              enSpeakerName: 'Sten',
              thSpeakerName: 'Ploy',
              speakerMemory: { vocabulary: ['Kadriorg'], corrections: [] },
            })
          );
        });
        ws.on('message', (raw) => {
          const parsed = JSON.parse(wsRawDataToUtf8(raw)) as Record<
            string,
            unknown
          >;
          frames.push(parsed);
          if (parsed.type === 'ready') {
            ws.send(JSON.stringify({ type: 'toneUpdate', tone: 'polite' }));
            ws.send(JSON.stringify({ type: 'voiceOutputUpdate', muted: true }));
            ws.send(JSON.stringify({ type: 'ping' }));
          }
          if (parsed.type === 'pong') {
            triggerMockTurn?.();
          }
          if (parsed.type === 'turnComplete') {
            ws.close(1000);
          }
        });
        ws.on('close', () => resolve(frames));
        ws.on('error', reject);
      }
    );

    assert.equal(captured[0]?.liveModel, 'soniox_gemini_polish');
    assert.equal(captured[0]?.liveTts, 'soniox-tts-rt-v2');
    assert.equal(captured[0]?.enName, 'Sten');
    assert.equal(captured[0]?.thName, 'Ploy');
    assert.deepEqual(captured[0]?.vocab, ['Kadriorg']);
    const ready0 = regularFrames.find((f) => f.type === 'ready');
    assert.equal(
      ready0?.model,
      'soniox-stt-rt-v6+soniox_gemini_polish+soniox-tts-rt-v2'
    );
    assert.equal(ready0?.liveModel, 'soniox_gemini_polish');
    assert.equal(ready0?.liveTts, 'soniox-tts-rt-v2');
    assert.equal(ready0?.proModel, 'soniox_gemini_polish');
    assert.equal(ready0?.proTts, 'soniox-tts-rt-v2');
    assert.equal(ready0?.engineSubMode, 'register_polished');
    assert.ok(
      regularFrames.some(
        (f) => f.type === 'outputTranscript' && f.text === 'สวัสดี'
      )
    );
    assert.ok(
      regularFrames.some(
        (f) => f.type === 'audio' && f.audio === 'AAAA' && f.targetLang === 'th'
      )
    );
    assert.ok(regularMock.events.includes('tone:polite'));
    assert.ok(regularMock.events.includes('muted:true'));

    // 2. Canonical ?liveModel=soniox-direct&liveTts=gemini-3.8-tts
    const directGeminiReady = await openForReady(
      port,
      'liveModel=soniox-direct&liveTts=gemini-3.8-tts'
    );
    assert.equal(captured[1]?.liveModel, 'soniox-direct');
    assert.equal(captured[1]?.liveTts, 'gemini-3.8-tts');
    assert.equal(
      directGeminiReady.model,
      'soniox-stt-rt-v6+soniox-direct+gemini-3.8-tts'
    );

    // 3. Canonical params still accept value aliases (?liveModel=haiku&liveTts=soniox)
    const aliasReady = await openForReady(port, 'liveModel=haiku&liveTts=soniox');
    assert.equal(captured[2]?.liveModel, 'claude-haiku-5-5');
    assert.equal(captured[2]?.liveTts, 'soniox-tts-rt-v2');
    assert.equal(
      aliasReady.model,
      'soniox-stt-rt-v6+claude-haiku-5-5+soniox-tts-rt-v2'
    );

    // 4. Dead PWA query aliases are ignored and fall back to canonical defaults
    const legacyAliasReady = await openForReady(
      port,
      'engine=fast&model=haiku&proModel=gemini-4-helium&tts=gemini-3.8&proTts=soniox&stt=gemini'
    );
    assert.equal(captured[3]?.liveModel, 'soniox_gemini_polish');
    assert.equal(captured[3]?.liveTts, 'soniox-tts-rt-v2');
    assert.equal(legacyAliasReady.liveModel, 'soniox_gemini_polish');
    assert.equal(legacyAliasReady.liveTts, 'soniox-tts-rt-v2');
    assert.equal(legacyAliasReady.proModel, 'soniox_gemini_polish');
    assert.equal(legacyAliasReady.proTts, 'soniox-tts-rt-v2');
  } finally {
    cleanup();
    await closeServer(server);
  }
});
test('liveBridge enforces pre-flight 1008 key checks across zero-drift and canonical models', async () => {
  // Part A: Soniox-only server (NO Gemini key, NO Anthropic key)
  {
    const server = http.createServer();
    const accepted: Array<{ liveModel: string; liveTts: string }> = [];
    const cleanup = attachLiveTranslateWebSocket(server, {
      getSonioxApiKey: () => 'sk_test_valid',
      getGeminiApiKey: () => '',
      getAnthropicApiKey: () => '',
      connectUnified: async (opts) => {
        accepted.push({
          liveModel: opts.params.liveModel,
          liveTts: opts.params.liveTts,
        });
        return createMockController(
          buildLiveSessionModelName(
            opts.params.liveModel,
            Boolean(opts.params.textOnly),
            opts.params.liveTts
          )
        ).controller;
      },
    });
    const port = await listenEphemeral(server);

    try {
      // 1. soniox-direct + soniox-tts-rt-v2 succeeds without Gemini/Anthropic
      const directSoniox = await openForReady(
        port,
        'liveModel=soniox-direct&liveTts=soniox-tts-rt-v2'
      );
      assert.equal(directSoniox.liveModel, 'soniox-direct');
      assert.equal(directSoniox.liveTts, 'soniox-tts-rt-v2');

      // 2. soniox-direct + gemini-3.8-tts auto-downgrades TTS to soniox-tts-rt-v2 without 1008
      const directAutoDowngrade = await openForReady(
        port,
        'liveModel=soniox-direct&liveTts=gemini-3.8-tts'
      );
      assert.equal(directAutoDowngrade.liveModel, 'soniox-direct');
      assert.equal(directAutoDowngrade.liveTts, 'soniox-tts-rt-v2');
      assert.equal(directAutoDowngrade.proTts, 'soniox-tts-rt-v2');
      assert.equal(
        directAutoDowngrade.model,
        'soniox-stt-rt-v6+soniox-direct+soniox-tts-rt-v2'
      );

      // 3. Zero-drift Soniox engines succeed without Gemini key (polish is optional)
      const stsV6 = await openForReady(
        port,
        'liveModel=soniox_sts_v6&liveTts=soniox-tts-rt-v2'
      );
      assert.equal(stsV6.liveModel, 'soniox_sts_v6');
      assert.equal(stsV6.liveTts, 'soniox-tts-rt-v2');
      const polish = await openForReady(port, 'liveModel=soniox_gemini_polish');
      assert.equal(polish.liveModel, 'soniox_gemini_polish');
      assert.equal(polish.liveTts, 'soniox-tts-rt-v2');
      const defaultReady = await openForReady(
        port,
        'direction=auto&turnMode=auto'
      );
      assert.equal(defaultReady.liveModel, 'soniox_gemini_polish');
      assert.equal(defaultReady.liveTts, 'soniox-tts-rt-v2');
      // 4. Gemini-required engines fail fast with 1008 + GEMINI_API_KEY
      for (const query of [
        'liveModel=gemini_live_translate',
        'liveModel=gemini-4-live',
        'liveModel=gemini-4-helium',
        'liveModel=gemini-4-neon',
      ]) {
        const res = await openForClose(port, query);
        assert.equal(res.code, 1008, `Expected 1008 for ${query}`);
        assert.equal(res.messages[0]?.fatal, true);
        assert.match(errorText(res.messages[0]?.error), /GEMINI_API_KEY/i);
        assert.doesNotMatch(
          errorText(res.messages[0]?.error),
          /SONIOX_API_KEY/i
        );
      }

      // 5. claude-haiku-5-5 fails fast with 1008 + ANTHROPIC_API_KEY
      const haikuRes = await openForClose(port, 'liveModel=claude-haiku-5-5');
      assert.equal(haikuRes.code, 1008);
      assert.equal(haikuRes.messages[0]?.fatal, true);
      assert.match(
        errorText(haikuRes.messages[0]?.error),
        /ANTHROPIC_API_KEY/i
      );

      // 6. apple_offline is device-only and rejected clearly on the server
      const appleRes = await openForClose(port, 'liveModel=apple_offline');
      assert.equal(appleRes.code, 1008);
      assert.equal(appleRes.messages[0]?.fatal, true);
      assert.match(errorText(appleRes.messages[0]?.error), /on-device/i);

      assert.deepEqual(accepted, [
        { liveModel: 'soniox-direct', liveTts: 'soniox-tts-rt-v2' },
        { liveModel: 'soniox-direct', liveTts: 'soniox-tts-rt-v2' },
        { liveModel: 'soniox_sts_v6', liveTts: 'soniox-tts-rt-v2' },
        { liveModel: 'soniox_gemini_polish', liveTts: 'soniox-tts-rt-v2' },
        { liveModel: 'soniox_gemini_polish', liveTts: 'soniox-tts-rt-v2' },
      ]);
    } finally {
      cleanup();
      await closeServer(server);
    }
  }
});

test('liveBridge maps mid-session GEMINI_API_KEY runtime auth errors to fatal Gemini message (never blaming Soniox)', async () => {
  const server = http.createServer();
  let emitErr: ((msg: string) => void) | null = null;
  const mock = createMockController('soniox-stt-rt-v6+gemini-4-live');

  const cleanup = attachLiveTranslateWebSocket(server, {
    getSonioxApiKey: () => 'sk_test_valid',
    getGeminiApiKey: () => 'gm_test_valid',
    connectUnified: async (opts) => {
      emitErr = opts.onRuntimeError;
      return mock.controller;
    },
  });
  const port = await listenEphemeral(server);

  try {
    const errorMsg = await new Promise<Record<string, unknown>>(
      (resolve, reject) => {
        const ws = new WebSocket(
          `ws://127.0.0.1:${port}/ws/live-translate?direction=auto&turnMode=auto`
        );
        ws.on('message', (raw) => {
          const parsed = JSON.parse(wsRawDataToUtf8(raw)) as Record<
            string,
            unknown
          >;
          if (parsed.type === 'ready') {
            emitErr?.(
              'Gemini API access was rejected. Please verify GEMINI_API_KEY in Settings > Secrets.'
            );
          }
          if (parsed.type === 'error') {
            ws.close(1000);
            resolve(parsed);
          }
        });
        ws.on('error', reject);
      }
    );

    assert.equal(errorMsg.fatal, true);
    const errText = errorText(errorMsg.error);
    assert.match(errText, /GEMINI_API_KEY/);
    assert.doesNotMatch(errText, /SONIOX_API_KEY/);
  } finally {
    cleanup();
    await closeServer(server);
  }
});

test('liveBridge routes canonical liveModel to connectUnified, honors sessionInit and control frames, and attributes Gemini vs Soniox 401 cleanly', async () => {
  const server = http.createServer();
  const capturedPro: Array<{
    enName: string;
    thName: string;
    vocab: string[];
    turnMode: 'auto' | 'manual';
  }> = [];
  const proMock = createMockController(
    'soniox-stt-rt-v6+soniox_gemini_polish+soniox-tts-rt-v2'
  );
  let emitProRuntimeError: ((msg: string) => void) | null = null;
  let triggerProTurn: (() => void) | null = null;

  const cleanup = attachLiveTranslateWebSocket(server, {
    getSonioxApiKey: () => 'sk_test_valid',
    getGeminiApiKey: () => 'gm_test_valid',
    connectUnified: async (opts) => {
      capturedPro.push({
        enName: opts.params.enSpeakerName,
        thName: opts.params.thSpeakerName,
        vocab: opts.params.speakerMemory.vocabulary,
        turnMode: opts.params.turnMode,
      });
      emitProRuntimeError = opts.onRuntimeError;
      triggerProTurn = () => {
        opts.onInputTranscript('Good evening', 1, {
          sourceLang: 'en',
          targetLang: 'th',
        });
        opts.onOutputTranscript('สวัสดีตอนเย็นนะ', 1, {
          sourceLang: 'en',
          targetLang: 'th',
        });
        opts.onAudioChunk('BBBB', 1);
        opts.onTurnComplete(false, 1, { sourceLang: 'en', targetLang: 'th' });
      };
      return proMock.controller;
    },
  });
  const port = await listenEphemeral(server);

  try {
    const proFrames = await new Promise<Array<Record<string, unknown>>>(
      (resolve, reject) => {
        const frames: Array<Record<string, unknown>> = [];
        const ws = new WebSocket(
          `ws://127.0.0.1:${port}/ws/live-translate?liveModel=soniox_gemini_polish&direction=auto&turnMode=manual&awaitInit=1`
        );
        ws.on('open', () => {
          ws.send(
            JSON.stringify({
              type: 'sessionInit',
              enSpeakerName: 'Sten',
              thSpeakerName: 'Ploy',
              speakerMemory: { vocabulary: ['Tartu'], corrections: [] },
            })
          );
        });
        ws.on('message', (raw) => {
          const parsed = JSON.parse(wsRawDataToUtf8(raw)) as Record<
            string,
            unknown
          >;
          frames.push(parsed);
          if (parsed.type === 'ready') {
            ws.send(JSON.stringify({ type: 'toneUpdate', tone: 'casual' }));
            ws.send(
              JSON.stringify({
                type: 'genderUpdate',
                enSpeakerGender: 'male',
                thSpeakerGender: 'female',
              })
            );
            ws.send(JSON.stringify({ type: 'ping' }));
          }
          if (parsed.type === 'pong') {
            triggerProTurn?.();
          }
          if (parsed.type === 'turnComplete') {
            emitProRuntimeError?.(
              'Gemini API access was rejected. Please verify GEMINI_API_KEY in Settings > Secrets.'
            );
          }
          if (parsed.type === 'error') {
            ws.close(1000);
          }
        });
        ws.on('close', () => resolve(frames));
        ws.on('error', reject);
      }
    );

    assert.equal(capturedPro.length, 1);
    assert.equal(capturedPro[0]?.enName, 'Sten');
    assert.equal(capturedPro[0]?.thName, 'Ploy');
    assert.deepEqual(capturedPro[0]?.vocab, ['Tartu']);
    assert.equal(capturedPro[0]?.turnMode, 'manual');
    assert.ok(
      proFrames.some(
        (f) =>
          f.type === 'ready' &&
          f.model === 'soniox-stt-rt-v6+soniox_gemini_polish+soniox-tts-rt-v2'
      )
    );
    assert.ok(
      proFrames.some(
        (f) => f.type === 'outputTranscript' && f.text === 'สวัสดีตอนเย็นนะ'
      )
    );
    assert.ok(proFrames.some((f) => f.type === 'audio' && f.audio === 'BBBB'));
    assert.ok(proMock.events.includes('tone:casual'));
    assert.ok(proMock.events.includes('gender:male/female'));
    const errFrame = proFrames.find((f) => f.type === 'error');
    assert.equal(errFrame?.fatal, true);
    const proErrText = errorText(errFrame?.error);
    assert.match(proErrText, /GEMINI_API_KEY/);
    assert.doesNotMatch(proErrText, /SONIOX_API_KEY/);
  } finally {
    cleanup();
    await closeServer(server);
  }
});

test('liveBridge sanitizes liveModel/proModel via allowlist, gates provider-specific 1008 keys, and attributes Anthropic vs Gemini vs Soniox errors', async () => {
  // Part A: Anthropic-only session (Haiku 5.5 WITHOUT GEMINI_API_KEY) succeeds, auto-downgrades TTS, and attributes errors cleanly
  {
    const server = http.createServer();
    const receivedParams: Array<{ liveModel: string; liveTts: string }> = [];
    let emitRuntimeErr: ((msg: string) => void) | null = null;
    const haikuMock = createMockController(
      'soniox-stt-rt-v6+claude-haiku-5-5+soniox-tts-rt-v2'
    );

    const cleanup = attachLiveTranslateWebSocket(server, {
      getSonioxApiKey: () => 'sk_test_valid',
      getGeminiApiKey: () => '',
      getAnthropicApiKey: () => 'sk-ant-valid',
      connectUnified: async (opts) => {
        receivedParams.push({
          liveModel: opts.params.liveModel,
          liveTts: opts.params.liveTts,
        });
        emitRuntimeErr = opts.onRuntimeError;
        return haikuMock.controller;
      },
    });
    const port = await listenEphemeral(server);

    try {
      const frames = await new Promise<Array<Record<string, unknown>>>(
        (resolve, reject) => {
          const collected: Array<Record<string, unknown>> = [];
          const ws = new WebSocket(
            `ws://127.0.0.1:${port}/ws/live-translate?liveModel=claude-haiku-5-5&direction=auto&turnMode=auto`
          );
          ws.on('message', (raw) => {
            const parsed = JSON.parse(wsRawDataToUtf8(raw)) as Record<
              string,
              unknown
            >;
            collected.push(parsed);
            if (parsed.type === 'ready') {
              emitRuntimeErr?.('Anthropic API (529 overloaded_error): Overloaded');
              emitRuntimeErr?.(
                'Anthropic API (400 invalid_request_error): invalid value for max_tokens'
              );
              emitRuntimeErr?.(
                'Anthropic API (401 authentication_error): Invalid bearer token'
              );
            }
            if (collected.filter((f) => f.type === 'error').length === 3) {
              ws.close(1000);
            }
          });
          ws.on('close', () => resolve(collected));
          ws.on('error', reject);
        }
      );

      assert.deepEqual(receivedParams, [
        { liveModel: 'claude-haiku-5-5', liveTts: 'soniox-tts-rt-v2' },
      ]);
      const ready = frames.find((f) => f.type === 'ready');
      assert.equal(ready?.liveModel, 'claude-haiku-5-5');
      assert.equal(ready?.liveTts, 'soniox-tts-rt-v2');
      assert.equal(ready?.proModel, 'claude-haiku-5-5');
      assert.equal(ready?.proTts, 'soniox-tts-rt-v2');
      assert.equal(
        ready?.model,
        'soniox-stt-rt-v6+claude-haiku-5-5+soniox-tts-rt-v2'
      );

      const errorFrames = frames.filter((f) => f.type === 'error');
      assert.equal(errorFrames.length, 3);
      assert.equal(errorFrames[0]?.fatal, undefined);
      assert.match(errorText(errorFrames[0]?.error), /momentarily busy/i);
      assert.equal(errorFrames[1]?.fatal, undefined);
      assert.doesNotMatch(
        errorText(errorFrames[1]?.error),
        /ANTHROPIC_API_KEY|GEMINI_API_KEY|SONIOX_API_KEY/
      );
      assert.equal(errorFrames[2]?.fatal, true);
      assert.match(errorText(errorFrames[2]?.error), /ANTHROPIC_API_KEY/);
      assert.doesNotMatch(
        errorText(errorFrames[2]?.error),
        /SONIOX_API_KEY|GEMINI_API_KEY/
      );
    } finally {
      cleanup();
      await closeServer(server);
    }
  }

  // Part B: Haiku 5.5 without ANTHROPIC_API_KEY (or "unused") fails fast with 1008
  {
    const server = http.createServer();
    let unifiedCalled = false;
    const cleanup = attachLiveTranslateWebSocket(server, {
      getSonioxApiKey: () => 'sk_test_valid',
      getGeminiApiKey: () => 'gm_test_valid',
      getAnthropicApiKey: () => 'unused',
      connectUnified: async () => {
        unifiedCalled = true;
        return createMockController(
          'soniox-stt-rt-v6+claude-haiku-5-5+gemini-3.8-tts'
        ).controller;
      },
    });
    const port = await listenEphemeral(server);

    try {
      const res = await openForClose(
        port,
        'liveModel=claude-haiku-5-5'
      );
      assert.equal(unifiedCalled, false);
      assert.equal(res.code, 1008);
      assert.equal(res.messages[0]?.fatal, true);
      assert.match(errorText(res.messages[0]?.error), /ANTHROPIC_API_KEY/);
    } finally {
      cleanup();
      await closeServer(server);
    }
  }

  // Part C: Unknown liveModel falls back safely to the default engine (never forwarded raw),
  // and bare authentication_error attributes to Anthropic before Soniox 401 catch-all
  {
    const server = http.createServer();
    const seenModels: string[] = [];
    const neonMock = createMockController(
      'soniox-stt-rt-v6+soniox_gemini_polish+soniox-tts-rt-v2'
    );
    const cleanup = attachLiveTranslateWebSocket(server, {
      getSonioxApiKey: () => 'sk_test_valid',
      getGeminiApiKey: () => 'gm_test_valid',
      getAnthropicApiKey: () => '',
      connectUnified: async (opts) => {
        seenModels.push(opts.params.liveModel);
        if (seenModels.length === 2) {
          throw new Error('authentication_error: invalid x-api-key');
        }
        return neonMock.controller;
      },
    });
    const port = await listenEphemeral(server);

    try {
      const ready = await openForReady(
        port,
        'liveModel=claude-opus-99/../../evil'
      );
      assert.equal(seenModels[0], 'soniox_gemini_polish');
      assert.equal(ready.liveModel, 'soniox_gemini_polish');
      assert.equal(ready.proModel, 'soniox_gemini_polish');

      const { messages: authErrMessages } = await openForClose(
        port,
        'liveModel=gemini-4-neon'
      );
      assert.equal(seenModels[1], 'gemini-4-neon');
      assert.equal(authErrMessages[0]?.fatal, true);
      const bareAuthErr = errorText(authErrMessages[0]?.error);
      assert.match(bareAuthErr, /ANTHROPIC_API_KEY/);
      assert.doesNotMatch(bareAuthErr, /SONIOX_API_KEY/);
    } finally {
      cleanup();
      await closeServer(server);
    }
  }
});

test('liveBridge parses canonical liveTts IDs, value aliases, and unknown values safely and emits ready.liveTts/proTts', async () => {
  const server = http.createServer();
  const capturedParams: Array<{ liveModel: string; liveTts: string }> = [];

  const cleanup = attachLiveTranslateWebSocket(server, {
    getSonioxApiKey: () => 'sk_test_valid',
    getGeminiApiKey: () => 'gm_test_valid',
    getAnthropicApiKey: () => 'sk-ant-valid',
    connectUnified: async (opts) => {
      capturedParams.push({
        liveModel: opts.params.liveModel,
        liveTts: opts.params.liveTts,
      });
      return createMockController(
        buildLiveSessionModelName(
          opts.params.liveModel,
          Boolean(opts.params.textOnly),
          opts.params.liveTts
        )
      ).controller;
    },
  });
  const port = await listenEphemeral(server);

  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };

  try {
    // 1. Canonical soniox-tts-rt-v2
    const sonioxCanonical = await openForReady(
      port,
      'liveModel=gemini-4-helium&liveTts=soniox-tts-rt-v2'
    );
    assert.equal(sonioxCanonical.liveTts, 'soniox-tts-rt-v2');
    assert.equal(sonioxCanonical.proTts, 'soniox-tts-rt-v2');
    assert.equal(
      sonioxCanonical.model,
      'soniox-stt-rt-v6+gemini-4-helium+soniox-tts-rt-v2'
    );
    assert.equal(capturedParams[0]?.liveTts, 'soniox-tts-rt-v2');

    // 2. Canonical param with value alias ?liveTts=SONIOX -> no unknown warning
    const sonioxAlias = await openForReady(
      port,
      'liveModel=gemini-4-helium&liveTts=SONIOX'
    );
    assert.equal(sonioxAlias.liveTts, 'soniox-tts-rt-v2');
    assert.equal(capturedParams[1]?.liveTts, 'soniox-tts-rt-v2');

    // 3. Canonical param with value alias ?liveTts=gemini-3.8 -> no unknown warning
    const geminiAlias = await openForReady(
      port,
      'liveModel=gemini-4-helium&liveTts=gemini-3.8'
    );
    assert.equal(geminiAlias.liveTts, 'gemini-3.8-tts');
    assert.equal(capturedParams[2]?.liveTts, 'gemini-3.8-tts');
    assert.equal(warnings.length, 0);

    // 4. Unknown value -> bounded warning + safe fallback to default soniox-tts-rt-v2
    const unknownVal = 'elevenlabs/../../' + 'x'.repeat(80);
    const unknownReady = await openForReady(
      port,
      `liveModel=gemini-4-helium&liveTts=${encodeURIComponent(unknownVal)}`
    );
    assert.equal(unknownReady.liveTts, 'soniox-tts-rt-v2');
    assert.equal(capturedParams[3]?.liveTts, 'soniox-tts-rt-v2');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /Unknown liveTts/);
    assert.ok(
      !warnings[0]!.includes('x'.repeat(60)),
      'Expected unknown liveTts warning to be bounded'
    );

    // 5. Dead legacy aliases (?engine=fast&proTts=soniox) are ignored and keep defaults
    const legacyIgnoredReady = await openForReady(
      port,
      'engine=fast&proTts=soniox'
    );
    assert.equal(legacyIgnoredReady.liveModel, 'soniox_gemini_polish');
    assert.equal(legacyIgnoredReady.liveTts, 'soniox-tts-rt-v2');
    assert.equal(legacyIgnoredReady.proModel, 'soniox_gemini_polish');
    assert.equal(legacyIgnoredReady.proTts, 'soniox-tts-rt-v2');
  } finally {
    console.warn = origWarn;
    cleanup();
    await closeServer(server);
  }
});

test('liveBridge parses inputSampleRate/scene/pausePacing, forwards sessionInit/memoryUpdate/ambientUpdate & diarization env, and relays extended inputTranscript/turnComplete/bargeIn/health frames', async () => {
  assert.equal(MAX_CLIENT_WS_AUDIO_BUFFERED_BYTES, 288_000);
  assert.equal(parseScenePreset('medical'), 'medical');
  assert.equal(parseScenePreset('unknown'), 'everyday');
  assert.equal(parsePausePacing('relaxed'), 'relaxed');
  assert.equal(parsePausePacing('invalid'), 'normal');

  const prevDiarization = process.env.SONIOX_ENABLE_SPEAKER_DIARIZATION;
  process.env.SONIOX_ENABLE_SPEAKER_DIARIZATION = '1';

  const server = http.createServer();
  const capturedParams: Array<Record<string, unknown>> = [];
  const memoryUpdates: Array<Record<string, unknown>> = [];
  const ambientUpdates: Array<Record<string, unknown>> = [];
  let emitDownstreamFrames: (() => void) | null = null;

  const baseMock = createMockController(
    'soniox-stt-rt-v6+gemini-4-helium+gemini-3.8-tts'
  );
  const controller: SonioxLiveBridgeController = {
    ...baseMock.controller,
    updateMemory: (u) => {
      memoryUpdates.push(u as Record<string, unknown>);
    },
    updateAmbient: (u) => ambientUpdates.push(u as Record<string, unknown>),
  };

  const cleanup = attachLiveTranslateWebSocket(server, {
    getSonioxApiKey: () => 'sk_test_valid',
    getGeminiApiKey: () => 'gm_test_valid',
    connectUnified: async (opts) => {
      capturedParams.push({
        inputSampleRate: opts.params.inputSampleRate,
        scenePreset: opts.params.scenePreset,
        sessionGlossary: opts.params.sessionGlossary,
        pausePacing: opts.params.pausePacing,
        enableSpeakerDiarization: opts.params.enableSpeakerDiarization,
      });
      emitDownstreamFrames = () => {
        opts.onInputTranscript('Taking 500', 7, {
          sourceLang: 'en',
          targetLang: 'th',
          provisional: true,
        });
        opts.onInputTranscript('Taking 500 mg Atorvastatin', 7, {
          sourceLang: 'en',
          targetLang: 'th',
          avgConfidence: 0.84,
          uncertainSpans: [
            {
              start: 14,
              end: 26,
              text: 'Atorvastatin',
              confidence: 0.62,
              isEntityOrNumber: true,
            },
          ],
          speakingRateWpm: 142,
          echoFiltered: true,
        });
        opts.onBargeIn?.({
          turnId: 7,
          sourceLang: 'en',
          text: 'Taking 500 mg',
        });
        opts.onHealthEvent?.({
          code: 'rtf_shedding',
          severity: 'info',
          message: 'Switching to faster translation mode.',
          detail: 'medianRtf=1.25',
        });
        opts.onTurnComplete(false, 7, {
          sourceLang: 'en',
          targetLang: 'th',
          avgConfidence: 0.84,
          uncertainSpans: [
            {
              start: 14,
              end: 26,
              text: 'Atorvastatin',
              confidence: 0.62,
              isEntityOrNumber: true,
            },
          ],
          speakingRateWpm: 142,
        });
      };
      return controller;
    },
  });
  const port = await listenEphemeral(server);

  try {
    const frames = await new Promise<Array<Record<string, unknown>>>(
      (resolve, reject) => {
        const collected: Array<Record<string, unknown>> = [];
        const ws = new WebSocket(
          `ws://127.0.0.1:${port}/ws/live-translate?liveModel=gemini-4-helium&inputSampleRate=8000&scene=travel&pausePacing=relaxed&awaitInit=1`
        );
        ws.on('open', () => {
          ws.send(
            JSON.stringify({
              type: 'sessionInit',
              enSpeakerName: 'Sten',
              thSpeakerName: 'Ploy',
              scenePreset: 'medical',
              sessionGlossary: 'Atorvastatin, Ibuprofen',
              pausePacing: 'relaxed',
            })
          );
        });
        ws.on('message', (raw) => {
          const parsed = JSON.parse(wsRawDataToUtf8(raw)) as Record<
            string,
            unknown
          >;
          collected.push(parsed);
          if (parsed.type === 'ready') {
            ws.send(
              JSON.stringify({
                type: 'memoryUpdate',
                scenePreset: 'dining',
                sessionGlossary: 'Somtam, Pad Thai',
                pausePacing: 'normal',
                speakerMemory: { vocabulary: ['Ploy'], corrections: [] },
              })
            );
            ws.send(
              JSON.stringify({
                type: 'ambientUpdate',
                ambientNoisy: true,
                aecActive: false,
              })
            );
            ws.send(JSON.stringify({ type: 'ping' }));
          }
          if (parsed.type === 'pong') {
            emitDownstreamFrames?.();
          }
          if (parsed.type === 'turnComplete') {
            ws.close(1000);
          }
        });
        ws.on('close', () => resolve(collected));
        ws.on('error', reject);
      }
    );

    assert.equal(capturedParams.length, 1);
    assert.equal(capturedParams[0]?.inputSampleRate, 8000);
    assert.equal(capturedParams[0]?.scenePreset, 'medical');
    assert.equal(capturedParams[0]?.sessionGlossary, 'Atorvastatin, Ibuprofen');
    assert.equal(capturedParams[0]?.pausePacing, 'relaxed');
    assert.equal(capturedParams[0]?.enableSpeakerDiarization, true);

    assert.equal(memoryUpdates.length, 1);
    assert.equal(memoryUpdates[0]?.scenePreset, 'dining');
    assert.equal(memoryUpdates[0]?.sessionGlossary, 'Somtam, Pad Thai');
    assert.equal(memoryUpdates[0]?.pausePacing, 'normal');

    assert.equal(ambientUpdates.length, 1);
    assert.equal(ambientUpdates[0]?.ambientNoisy, true);
    assert.equal(ambientUpdates[0]?.aecActive, false);

    const provisionalFrame = frames.find(
      (f) => f.type === 'inputTranscript' && f.provisional === true
    );
    assert.ok(provisionalFrame, 'Expected provisional inputTranscript frame');
    assert.equal(provisionalFrame.text, 'Taking 500');

    const finalInputFrame = frames.find(
      (f) => f.type === 'inputTranscript' && f.provisional === undefined
    );
    assert.ok(
      finalInputFrame,
      'Expected final inputTranscript metadata frame'
    );
    assert.equal(finalInputFrame.avgConfidence, 0.84);
    assert.equal(finalInputFrame.speakingRateWpm, 142);
    assert.equal(finalInputFrame.echoFiltered, true);
    assert.equal((finalInputFrame.uncertainSpans as unknown[])?.length, 1);

    const bargeInFrame = frames.find((f) => f.type === 'bargeIn');
    assert.ok(bargeInFrame, 'Expected bargeIn frame');
    assert.equal(bargeInFrame.turnId, 7);
    assert.equal(bargeInFrame.sourceLang, 'en');
    assert.equal(bargeInFrame.text, 'Taking 500 mg');

    const healthFrame = frames.find((f) => f.type === 'health');
    assert.ok(healthFrame, 'Expected health frame');
    assert.equal(healthFrame.code, 'rtf_shedding');
    assert.equal(healthFrame.severity, 'info');

    const completeFrame = frames.find((f) => f.type === 'turnComplete');
    assert.ok(completeFrame, 'Expected turnComplete frame');
    assert.equal(completeFrame.avgConfidence, 0.84);
    assert.equal(completeFrame.speakingRateWpm, 142);
    assert.equal((completeFrame.uncertainSpans as unknown[])?.length, 1);
  } finally {
    if (prevDiarization === undefined) {
      delete process.env.SONIOX_ENABLE_SPEAKER_DIARIZATION;
    } else {
      process.env.SONIOX_ENABLE_SPEAKER_DIARIZATION = prevDiarization;
    }
    cleanup();
    await closeServer(server);
  }
});

test('liveBridge drops downstream audio under backpressure and emits throttled queue_busy health frame', async () => {
  const server = http.createServer();
  let triggerBackpressureBurst: (() => void) | null = null;
  const warnings: string[] = [];
  const telemetryLines: string[] = [];
  const origWarn = console.warn;
  const origInfo = console.info;
  const prevTelemetry = process.env.KHUU_TELEMETRY_LOGS;
  process.env.KHUU_TELEMETRY_LOGS = '1';
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };
  console.info = (...args: unknown[]) => {
    const line = args.map(String).join(' ');
    if (line.startsWith('[KhuuTelemetry] ')) {
      telemetryLines.push(line);
    }
  };

  const cleanup = attachLiveTranslateWebSocket(server, {
    getSonioxApiKey: () => 'sk_test_valid',
    getGeminiApiKey: () => 'gm_test_valid',
    maxClientAudioBufferedBytes: 1,
    clientAudioDropHealthThrottleMs: 5_000,
    connectUnified: async (opts) => {
      triggerBackpressureBurst = () => {
        const bigChunk = 'A'.repeat(65_536);
        for (let i = 0; i < 48; i++) {
          opts.onAudioChunk(bigChunk, 1);
        }
        opts.onTurnComplete(false, 1, { sourceLang: 'en', targetLang: 'th' });
      };
      return createMockController(
        'soniox-stt-rt-v6+gemini-4-helium+gemini-3.8-tts'
      ).controller;
    },
  });
  const port = await listenEphemeral(server);

  try {
    const frames = await new Promise<Array<Record<string, unknown>>>(
      (resolve, reject) => {
        const collected: Array<Record<string, unknown>> = [];
        const ws = new WebSocket(
          `ws://127.0.0.1:${port}/ws/live-translate?liveModel=gemini-4-helium`
        );
        ws.on('message', (raw) => {
          const parsed = JSON.parse(wsRawDataToUtf8(raw)) as Record<
            string,
            unknown
          >;
          collected.push(parsed);
          if (parsed.type === 'ready') {
            triggerBackpressureBurst?.();
          }
          if (parsed.type === 'turnComplete') {
            ws.close(1000);
          }
        });
        ws.on('close', () => resolve(collected));
        ws.on('error', reject);
      }
    );

    const audioFrames = frames.filter((f) => f.type === 'audio');
    const queueBusyFrames = frames.filter(
      (f) =>
        f.type === 'health' && f.code === 'queue_busy' && f.severity === 'warn'
    );
    assert.ok(
      audioFrames.length < 48,
      `Expected backpressure to drop queued audio frames, got ${audioFrames.length}/48`
    );
    assert.equal(
      queueBusyFrames.length,
      1,
      'Expected throttled single queue_busy health frame across burst'
    );
    assert.ok(
      warnings.some((w) => /Dropping downstream audio chunk/i.test(w)),
      'Expected backpressure warning log'
    );
    const readyFrame = frames.find((f) => f.type === 'ready');
    assert.equal(typeof readyFrame?.sid, 'string');
    assert.match(readyFrame?.sid as string, /^[0-9a-f]{8}$/);
    await waitForCondition(
      () => telemetryLines.some((line) => line.includes('"session_end"')),
      1_500,
      'session_end telemetry'
    );
    const sessionEndLine = telemetryLines.find((line) =>
      line.includes('"session_end"')
    );
    const sessionEnd = JSON.parse(
      sessionEndLine!.slice('[KhuuTelemetry] '.length)
    ) as Record<string, unknown>;
    assert.equal(sessionEnd.event, 'session_end');
    assert.equal(sessionEnd.sid, readyFrame?.sid);
    assert.equal(typeof sessionEnd.clientAudioDropChunks, 'number');
    assert.ok((sessionEnd.clientAudioDropChunks as number) > 0);
  } finally {
    console.warn = origWarn;
    console.info = origInfo;
    if (prevTelemetry === undefined) delete process.env.KHUU_TELEMETRY_LOGS;
    else process.env.KHUU_TELEMETRY_LOGS = prevTelemetry;
    cleanup();
    await closeServer(server);
  }
});

test('liveBridge parses ?ambientNoisy=1 into SonioxLiveSessionParams and defaults to false when absent', async () => {
  const server = http.createServer();
  const capturedAmbient: Array<boolean | undefined> = [];

  const cleanup = attachLiveTranslateWebSocket(server, {
    getSonioxApiKey: () => 'sk_test_valid',
    getGeminiApiKey: () => 'gm_test_valid',
    connectUnified: async (opts) => {
      capturedAmbient.push(opts.params.ambientNoisy);
      return createMockController(
        'soniox-stt-rt-v6+gemini-4-helium+gemini-3.8-tts'
      ).controller;
    },
  });
  const port = await listenEphemeral(server);

  try {
    await openForReady(port, 'liveModel=gemini-4-helium&ambientNoisy=1');
    await openForReady(port, 'liveModel=gemini-4-helium');
    assert.deepEqual(capturedAmbient, [true, false]);
  } finally {
    cleanup();
    await closeServer(server);
  }
});

test('liveBridge parses ?simultaneous=1, applies sessionInit/memoryUpdate simultaneousSpeech, and emits simultaneous engineSubMode on supported Soniox models', async () => {
  const server = http.createServer();
  const capturedParams: Array<Record<string, unknown>> = [];
  const memoryUpdates: Array<Record<string, unknown>> = [];
  const cleanup = attachLiveTranslateWebSocket(server, {
    getSonioxApiKey: () => 'sk_test_valid',
    getGeminiApiKey: () => 'gm_test_valid',
    connectUnified: async (opts) => {
      capturedParams.push({
        liveModel: opts.params.liveModel,
        simultaneousSpeech: opts.params.simultaneousSpeech,
        outputIsolated: opts.params.outputIsolated,
      });
      const baseMock = createMockController(
        'soniox-stt-rt-v6+soniox_gemini_polish'
      );
      return {
        ...baseMock.controller,
        updateMemory: (u) => {
          memoryUpdates.push(u as Record<string, unknown>);
        },
      };
    },
  });
  const port = await listenEphemeral(server);
  try {
    // ?simultaneous=1 on soniox_gemini_polish -> simultaneous ready sub-mode
    const readySim = await openForReady(
      port,
      'liveModel=soniox_gemini_polish&simultaneous=1'
    );
    assert.equal(readySim.engine, 'soniox_gemini_polish');
    assert.equal(readySim.engineSubMode, 'simultaneous');
    assert.equal(capturedParams.at(-1)?.simultaneousSpeech, true);
    assert.equal(capturedParams.at(-1)?.outputIsolated, false);

    // Default non-simultaneous polish preserves register_polished contract default
    const readyDefault = await openForReady(
      port,
      'liveModel=soniox_gemini_polish'
    );
    assert.equal(readyDefault.engineSubMode, 'register_polished');
    assert.equal(capturedParams.at(-1)?.simultaneousSpeech, false);

    // soniox_sts_v6 + ?simultaneous=1 -> simultaneous sub-mode
    const readyFast = await openForReady(
      port,
      'liveModel=soniox_sts_v6&simultaneous=1'
    );
    assert.equal(readyFast.engineSubMode, 'simultaneous');

    // sessionInit simultaneousSpeech applies before bridge creation, and a
    // pre-ready memoryUpdate with ONLY simultaneousSpeech is buffered + replayed.
    const preReadyFrames: Array<Record<string, unknown>> = [];
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/ws/live-translate?liveModel=soniox_gemini_polish&awaitInit=1`
      );
      ws.on('open', () => {
        ws.send(
          JSON.stringify({
            type: 'sessionInit',
            simultaneousSpeech: true,
          })
        );
        ws.send(
          JSON.stringify({
            type: 'memoryUpdate',
            simultaneousSpeech: false,
          })
        );
      });
      ws.on('message', (raw) => {
        const parsed = JSON.parse(wsRawDataToUtf8(raw)) as Record<
          string,
          unknown
        >;
        preReadyFrames.push(parsed);
        if (parsed.type === 'ready') {
          // Close only after the buffered pre-ready memoryUpdate has been replayed.
          void waitForCondition(
            () => memoryUpdates.some((u) => u.simultaneousSpeech === false),
            1_500,
            'pre-ready memoryUpdate replay'
          ).then(
            () => {
              if (ws.readyState === WebSocket.OPEN) ws.close(1000);
            },
            (err) => {
              reject(err);
              ws.terminate();
            }
          );
        }
      });
      ws.on('close', () => resolve());
      ws.on('error', reject);
    });
    assert.equal(capturedParams.at(-1)?.simultaneousSpeech, true);
    const readyFrame = preReadyFrames.find((f) => f.type === 'ready');
    assert.equal(readyFrame?.engineSubMode, 'simultaneous');
    assert.ok(
      memoryUpdates.some((u) => u.simultaneousSpeech === false),
      'Pre-ready memoryUpdate with only simultaneousSpeech must not be dropped'
    );
  } finally {
    cleanup();
    await closeServer(server);
  }
});

test('liveBridge parses gathering=1 & autoClone=0|1, enables diarization uniformly, and auto-upgrades non-Gathering models to available LLM', async () => {
  const prevDiar = process.env.SONIOX_ENABLE_SPEAKER_DIARIZATION;
  delete process.env.SONIOX_ENABLE_SPEAKER_DIARIZATION;

  // Part A: All keys available -> soniox-direct & gemini-4-live auto-upgrade to gemini-4-helium
  const server = http.createServer();
  const captured: Array<{
    liveModel: string;
    liveTts: string;
    gatheringMode?: boolean;
    gatheringAutoClone?: boolean;
    enableSpeakerDiarization?: boolean;
  }> = [];

  const cleanup = attachLiveTranslateWebSocket(server, {
    getSonioxApiKey: () => 'sk_test_valid',
    getGeminiApiKey: () => 'gm_test_valid',
    getAnthropicApiKey: () => 'sk-ant-test-valid',
    connectUnified: async (opts) => {
      captured.push({
        liveModel: opts.params.liveModel,
        liveTts: opts.params.liveTts,
        gatheringMode: opts.params.gatheringMode,
        gatheringAutoClone: opts.params.gatheringAutoClone,
        enableSpeakerDiarization: opts.params.enableSpeakerDiarization,
      });
      return createMockController(
        buildLiveSessionModelName(
          opts.params.liveModel,
          false,
          opts.params.liveTts
        )
      ).controller;
    },
  });
  const port = await listenEphemeral(server);

  try {
    await openForReady(
      port,
      'liveModel=gemini-4-helium&liveTts=gemini-3.8-tts&gathering=1'
    );
    await openForReady(
      port,
      'liveModel=gemini-4-neon&liveTts=soniox-tts-rt-v2&gathering=1&autoClone=0'
    );
    await openForReady(
      port,
      'liveModel=claude-haiku-5-5&liveTts=gemini-3.8-tts&gathering=1&autoClone=1'
    );
    const directUpgraded = await openForReady(
      port,
      'liveModel=soniox-direct&liveTts=soniox-tts-rt-v2&gathering=1'
    );
    const nativeUpgraded = await openForReady(
      port,
      'liveModel=gemini-4-live&gathering=1'
    );
    await openForReady(port, 'liveModel=gemini-4-helium');

    assert.equal(captured.length, 6);
    assert.deepEqual(captured[0], {
      liveModel: 'gemini-4-helium',
      liveTts: 'gemini-3.8-tts',
      gatheringMode: true,
      gatheringAutoClone: false,
      enableSpeakerDiarization: true,
    });
    assert.deepEqual(captured[1], {
      liveModel: 'gemini-4-neon',
      liveTts: 'soniox-tts-rt-v2',
      gatheringMode: true,
      gatheringAutoClone: false,
      enableSpeakerDiarization: true,
    });
    assert.deepEqual(captured[2], {
      liveModel: 'claude-haiku-5-5',
      liveTts: 'gemini-3.8-tts',
      gatheringMode: true,
      gatheringAutoClone: true,
      enableSpeakerDiarization: true,
    });
    assert.deepEqual(captured[3], {
      liveModel: 'gemini-4-helium',
      liveTts: 'soniox-tts-rt-v2',
      gatheringMode: true,
      gatheringAutoClone: false,
      enableSpeakerDiarization: true,
    });
    assert.equal(directUpgraded.liveModel, 'gemini-4-helium');
    assert.deepEqual(captured[4], {
      liveModel: 'gemini-4-helium',
      liveTts: 'soniox-tts-rt-v2',
      gatheringMode: true,
      gatheringAutoClone: false,
      enableSpeakerDiarization: true,
    });
    assert.equal(nativeUpgraded.liveModel, 'gemini-4-helium');
    assert.deepEqual(captured[5], {
      liveModel: 'gemini-4-helium',
      liveTts: 'soniox-tts-rt-v2',
      gatheringMode: false,
      gatheringAutoClone: false,
      enableSpeakerDiarization: false,
    });
  } finally {
    cleanup();
    await closeServer(server);
  }

  // Part B: Anthropic-only server -> gathering=1 on soniox-direct auto-upgrades to claude-haiku-5-5 & soniox-tts-rt-v2
  const antServer = http.createServer();
  const antCaptured: Array<{
    liveModel: string;
    liveTts: string;
    enableSpeakerDiarization?: boolean;
  }> = [];
  const cleanupAnt = attachLiveTranslateWebSocket(antServer, {
    getSonioxApiKey: () => 'sk_test_valid',
    getGeminiApiKey: () => '',
    getAnthropicApiKey: () => 'sk-ant-valid',
    connectUnified: async (opts) => {
      antCaptured.push({
        liveModel: opts.params.liveModel,
        liveTts: opts.params.liveTts,
        enableSpeakerDiarization: opts.params.enableSpeakerDiarization,
      });
      return createMockController(
        buildLiveSessionModelName(
          opts.params.liveModel,
          false,
          opts.params.liveTts
        )
      ).controller;
    },
  });
  const antPort = await listenEphemeral(antServer);

  try {
    const ready = await openForReady(
      antPort,
      'liveModel=soniox-direct&liveTts=gemini-3.8-tts&gathering=1'
    );
    assert.equal(ready.liveModel, 'claude-haiku-5-5');
    assert.equal(ready.liveTts, 'soniox-tts-rt-v2');
    assert.deepEqual(antCaptured, [
      {
        liveModel: 'claude-haiku-5-5',
        liveTts: 'soniox-tts-rt-v2',
        enableSpeakerDiarization: true,
      },
    ]);
  } finally {
    cleanupAnt();
    await closeServer(antServer);
    if (prevDiar !== undefined) {
      process.env.SONIOX_ENABLE_SPEAKER_DIARIZATION = prevDiar;
    }
  }
});

test('liveBridge buffers pre-connect gatheringSpeakerUpdate before ready, routes live updates, and relays gatheringSpeaker + speaker metadata frames', async () => {
  const server = http.createServer();
  const speakerUpdates: Array<{
    speakerId: string;
    customName?: string;
    gender?: string;
  }> = [];
  let emitGatheringFrames: (() => void) | null = null;

  const baseMock = createMockController(
    'soniox-stt-rt-v6+gemini-4-helium+gemini-3.8-tts'
  );
  const cleanup = attachLiveTranslateWebSocket(server, {
    getSonioxApiKey: () => 'sk_test_valid',
    getGeminiApiKey: () => 'gm_test_valid',
    connectUnified: async (opts) => {
      const controller: SonioxLiveBridgeController = {
        ...baseMock.controller,
        updateGatheringSpeaker: (u) => {
          speakerUpdates.push(u);
          opts.onGatheringSpeaker?.({
            speakerId: u.speakerId,
            label: u.customName || `Speaker ${u.speakerId}`,
            ...(u.customName ? { customName: u.customName } : {}),
            gender: u.gender ?? 'neutral',
            geminiVoiceName: u.gender === 'female' ? 'Kore' : 'Puck',
            sonioxVoiceName: u.gender === 'female' ? 'Emma' : 'Adrian',
            voiceStatus: 'preset',
            colorIndex: u.speakerId === '2' ? 1 : 0,
            speechDurationMs: 0,
          });
        },
      };
      emitGatheringFrames = () => {
        opts.onGatheringSpeaker?.({
          speakerId: '1',
          label: 'Mati',
          customName: 'Mati',
          gender: 'male',
          estimatedPitchHz: 122,
          geminiVoiceName: 'Puck',
          sonioxVoiceName: 'Adrian',
          clonedVoiceId: 'voice_cloned_1',
          voiceStatus: 'cloned',
          colorIndex: 0,
          speechDurationMs: 5200,
        });
        opts.onInputTranscript('Tere kõigile!', 11, {
          sourceLang: 'et',
          targetLang: 'th',
          speakerId: '1',
          speakerLabel: 'Mati',
          speakerColorIndex: 0,
          speakerVoiceStatus: 'cloned',
        });
        opts.onOutputTranscript('สวัสดีทุกคนครับ', 11, {
          sourceLang: 'et',
          targetLang: 'th',
        });
        opts.onTurnComplete(false, 11, {
          sourceLang: 'et',
          targetLang: 'th',
          speakerId: '1',
          speakerLabel: 'Mati',
          speakerColorIndex: 0,
          speakerVoiceStatus: 'cloned',
        });
      };
      return controller;
    },
  });
  const port = await listenEphemeral(server);

  try {
    const frames = await new Promise<Array<Record<string, unknown>>>(
      (resolve, reject) => {
        const collected: Array<Record<string, unknown>> = [];
        const ws = new WebSocket(
          `ws://127.0.0.1:${port}/ws/live-translate?liveModel=gemini-4-helium&direction=auto&partnerLang=et&gathering=1&awaitInit=1`
        );
        ws.on('open', () => {
          ws.send(
            JSON.stringify({
              type: 'gatheringSpeakerUpdate',
              speakerId: '1',
              customName: 'Mati',
            })
          );
          ws.send(
            JSON.stringify({
              type: 'gatheringSpeakerUpdate',
              speakerId: '1',
              gender: 'male',
            })
          );
          ws.send(
            JSON.stringify({
              type: 'sessionInit',
              enSpeakerName: 'Sten',
              thSpeakerName: 'Ploy',
            })
          );
        });
        ws.on('message', (raw) => {
          const parsed = JSON.parse(wsRawDataToUtf8(raw)) as Record<
            string,
            unknown
          >;
          collected.push(parsed);
          if (parsed.type === 'ready') {
            ws.send(
              JSON.stringify({
                type: 'gatheringSpeakerUpdate',
                speakerId: '2',
                customName: 'Kati',
                gender: 'female',
              })
            );
            ws.send(JSON.stringify({ type: 'ping' }));
          }
          if (parsed.type === 'pong') {
            emitGatheringFrames?.();
          }
          if (parsed.type === 'turnComplete') {
            ws.close(1000);
          }
        });
        ws.on('close', () => resolve(collected));
        ws.on('error', reject);
      }
    );

    assert.equal(
      frames[0]?.type,
      'ready',
      'ready must be the very first server frame'
    );
    assert.deepEqual(speakerUpdates, [
      { speakerId: '1', customName: 'Mati', gender: 'male' },
      { speakerId: '2', customName: 'Kati', gender: 'female' },
    ]);

    const gatheringFrames = frames.filter((f) => f.type === 'gatheringSpeaker');
    assert.equal(gatheringFrames.length, 3);
    const clonedSpeakerFrame = gatheringFrames.find(
      (f) => (f.speaker as Record<string, unknown>)?.voiceStatus === 'cloned'
    );
    assert.ok(clonedSpeakerFrame, 'Expected cloned gatheringSpeaker frame');
    assert.equal(
      (clonedSpeakerFrame.speaker as Record<string, unknown>).clonedVoiceId,
      'voice_cloned_1'
    );

    const inputFrame = frames.find(
      (f) => f.type === 'inputTranscript' && f.turnId === 11
    );
    assert.ok(inputFrame, 'Expected inputTranscript with speaker metadata');
    assert.equal(inputFrame.speakerId, '1');
    assert.equal(inputFrame.speakerLabel, 'Mati');
    assert.equal(inputFrame.speakerColorIndex, 0);
    assert.equal(inputFrame.speakerVoiceStatus, 'cloned');

    const completeFrame = frames.find(
      (f) => f.type === 'turnComplete' && f.turnId === 11
    );
    assert.ok(completeFrame, 'Expected turnComplete with speaker metadata');
    assert.equal(completeFrame.speakerId, '1');
    assert.equal(completeFrame.speakerLabel, 'Mati');
    assert.equal(completeFrame.speakerColorIndex, 0);
    assert.equal(completeFrame.speakerVoiceStatus, 'cloned');
  } finally {
    cleanup();
    await closeServer(server);
  }
});

test('liveBridge sanitizes sessionInit.devConfig, echoes ready.sttRegion & ready.appliedDevConfig, and relays turnComplete.telemetry + devTelemetry', async () => {
  const server = http.createServer();
  let capturedDevConfig: Partial<ServerDevConfig> | undefined;
  let emitTelemetryTurns: (() => void) | null = null;

  const cleanup = attachLiveTranslateWebSocket(server, {
    getSonioxApiKey: () => 'sk_test_valid',
    getGeminiApiKey: () => 'gm_test_valid',
    connectUnified: async (opts) => {
      capturedDevConfig = opts.params.devConfig;
      const mock = createMockController(
        'soniox-stt-rt-v6+gemini-4-helium+gemini-3.8-tts'
      );
      emitTelemetryTurns = () => {
        opts.onTurnTelemetry?.({
          turnId: 1,
          sttRegion: 'global',
          dropReason: 'phantom',
          rawAvgConfidence: 0.42,
          calibratedConfidence: 0.48,
          turnDurationMs: 650,
          timestamp: 123456,
        });
        opts.onTurnComplete(false, 2, {
          sourceLang: 'en',
          targetLang: 'th',
          telemetry: {
            turnId: 2,
            sttRegion: 'global',
            sttLagMs: 35,
            mtModel: 'gemini-4-helium',
            mtTtftMs: 44,
            mtDurationMs: 120,
            e2eMs: 210,
            rtf: 0.21,
            timestamp: 123457,
          },
        });
      };
      return {
        ...mock.controller,
        getSttRegion: () => 'global',
        getAppliedDevConfig: () => ({ ...(opts.params.devConfig ?? {}) }),
      };
    },
  });
  const port = await listenEphemeral(server);

  try {
    const frames = await new Promise<Array<Record<string, unknown>>>(
      (resolve, reject) => {
        const collected: Array<Record<string, unknown>> = [];
        const ws = new WebSocket(
          `ws://127.0.0.1:${port}/ws/live-translate?liveModel=gemini-4-helium&direction=auto&awaitInit=1`
        );
        ws.on('open', () => {
          ws.send(
            JSON.stringify({
              type: 'sessionInit',
              enSpeakerName: 'Sten',
              devConfig: {
                maxEndpointDelayMs: 99999,
                geminiThinkingLevel: 'high',
                emitTurnTelemetry: true,
                unknownBadKey: 'evil',
              },
            })
          );
        });
        ws.on('message', (raw) => {
          const parsed = JSON.parse(wsRawDataToUtf8(raw)) as Record<
            string,
            unknown
          >;
          collected.push(parsed);
          if (parsed.type === 'ready') {
            emitTelemetryTurns?.();
          }
          if (parsed.type === 'turnComplete') {
            ws.close(1000);
          }
        });
        ws.on('close', () => resolve(collected));
        ws.on('error', reject);
      }
    );

    assert.deepEqual(capturedDevConfig, {
      maxEndpointDelayMs: 3000,
      geminiThinkingLevel: 'high',
      emitTurnTelemetry: true,
    });
    const ready = frames.find((f) => f.type === 'ready');
    assert.equal(ready?.sttRegion, 'global');
    assert.deepEqual(ready?.appliedDevConfig, {
      maxEndpointDelayMs: 3000,
      geminiThinkingLevel: 'high',
      emitTurnTelemetry: true,
    });

    const devTelemetryFrame = frames.find((f) => f.type === 'devTelemetry');
    assert.ok(devTelemetryFrame, 'Expected devTelemetry frame for dropped turn');
    assert.equal(
      (devTelemetryFrame.telemetry as Record<string, unknown>)?.dropReason,
      'phantom'
    );
    assert.equal(
      (devTelemetryFrame.telemetry as Record<string, unknown>)
        ?.calibratedConfidence,
      0.48
    );

    const completeFrame = frames.find((f) => f.type === 'turnComplete');
    assert.ok(completeFrame, 'Expected turnComplete frame');
    const completeTelemetry = completeFrame.telemetry as Record<string, unknown>;
    assert.equal(completeTelemetry?.mtTtftMs, 44);
    assert.equal(completeTelemetry?.mtModel, 'gemini-4-helium');
    assert.equal(completeTelemetry?.e2eMs, 210);
  } finally {
    cleanup();
    await closeServer(server);
  }
});

test('liveBridge buffers pre-ready devConfigUpdate, hot-updates post-ready with devConfigAck & pendingRestartKeys, and respects DISABLE_CLIENT_DEV_CONFIG=1', async () => {
  const prevDisableEnv = process.env.DISABLE_CLIENT_DEV_CONFIG;
  const server = http.createServer();
  const receivedUpdates: Array<Partial<ServerDevConfig>> = [];
  let capturedInitDevConfig: Partial<ServerDevConfig> | undefined;
  const unifiedGate = createDeferredGateQueue();

  const cleanup = attachLiveTranslateWebSocket(server, {
    getSonioxApiKey: () => 'sk_test_valid',
    getGeminiApiKey: () => 'gm_test_valid',
    connectUnified: async (opts) => {
      capturedInitDevConfig = opts.params.devConfig;
      await unifiedGate.wait();
      const mock = createMockController(
        'soniox-stt-rt-v6+gemini-4-helium+gemini-3.8-tts'
      );
      return {
        ...mock.controller,
        getSttRegion: () => 'eu',
        getAppliedDevConfig: () => ({ ...(opts.params.devConfig ?? {}) }),
        updateDevConfig: (
          overrides: Partial<ServerDevConfig>
        ): LiveDevConfigUpdateResult => {
          receivedUpdates.push(overrides);
          const pendingRestartKeys: string[] = [];
          const applied: Partial<ServerDevConfig> = { ...overrides };
          if (overrides.sonioxRegion && overrides.sonioxRegion !== 'auto') {
            pendingRestartKeys.push('sonioxRegion');
            delete applied.sonioxRegion;
          }
          if (
            overrides.maxClonedSpeakers !== undefined &&
            overrides.maxClonedSpeakers !== 6
          ) {
            pendingRestartKeys.push('maxClonedSpeakers');
            delete applied.maxClonedSpeakers;
          }
          return { appliedDevConfig: applied, pendingRestartKeys };
        },
      };
    },
  });
  const port = await listenEphemeral(server);

  try {
    // Part A: Enabled (default) — pre-ready buffered update + post-ready clamped update + null reset
    delete process.env.DISABLE_CLIENT_DEV_CONFIG;
    const frames = await new Promise<Array<Record<string, unknown>>>(
      (resolve, reject) => {
        const collected: Array<Record<string, unknown>> = [];
        let ackCount = 0;
        let gateReleased = false;
        const ws = new WebSocket(
          `ws://127.0.0.1:${port}/ws/live-translate?liveModel=gemini-4-helium&direction=auto&awaitInit=1`
        );
        ws.on('open', () => {
          ws.send(JSON.stringify({ type: 'sessionInit', enSpeakerName: 'Sten' }));
          // Sent before ready -> must be buffered and flushed right after ready
          ws.send(
            JSON.stringify({
              type: 'devConfigUpdate',
              devConfig: { echoGuardEnabled: false },
            })
          );
          // Ping/pong is an ordered server-receipt barrier for the frames above.
          ws.send(JSON.stringify({ type: 'ping' }));
        });
        ws.on('message', (raw) => {
          const parsed = JSON.parse(wsRawDataToUtf8(raw)) as Record<
            string,
            unknown
          >;
          collected.push(parsed);
          if (parsed.type === 'pong' && !gateReleased) {
            gateReleased = true;
            unifiedGate.release();
          }
          if (parsed.type === 'devConfigAck') {
            ackCount += 1;
            if (ackCount === 1) {
              ws.send(
                JSON.stringify({
                  type: 'devConfigUpdate',
                  devConfig: {
                    maxEndpointDelayMs: 50,
                    sonioxRegion: 'global',
                    maxClonedSpeakers: 2,
                  },
                })
              );
            } else if (ackCount === 2) {
              ws.send(
                JSON.stringify({
                  type: 'devConfigUpdate',
                  devConfig: null,
                })
              );
            } else if (ackCount === 3) {
              ws.close(1000);
            }
          }
        });
        ws.on('close', () => resolve(collected));
        ws.on('error', reject);
      }
    );

    const acks = frames.filter((f) => f.type === 'devConfigAck');
    assert.equal(acks.length, 3);
    assert.deepEqual(acks[0]?.appliedDevConfig, { echoGuardEnabled: false });
    assert.deepEqual(acks[0]?.pendingRestartKeys, []);

    assert.deepEqual(acks[1]?.appliedDevConfig, { maxEndpointDelayMs: 500 });
    assert.deepEqual(acks[1]?.pendingRestartKeys, [
      'sonioxRegion',
      'maxClonedSpeakers',
    ]);

    assert.deepEqual(acks[2]?.appliedDevConfig, {});
    assert.deepEqual(acks[2]?.pendingRestartKeys, []);
    assert.equal(receivedUpdates.length, 3);

    // Part B: DISABLE_CLIENT_DEV_CONFIG=1 ignores sessionInit.devConfig & devConfigUpdate
    process.env.DISABLE_CLIENT_DEV_CONFIG = '1';
    receivedUpdates.length = 0;
    capturedInitDevConfig = { emitTurnTelemetry: true };

    const disabledFrames = await new Promise<Array<Record<string, unknown>>>(
      (resolve, reject) => {
        const collected: Array<Record<string, unknown>> = [];
        let gateReleased = false;
        const ws = new WebSocket(
          `ws://127.0.0.1:${port}/ws/live-translate?liveModel=gemini-4-helium&direction=auto&awaitInit=1`
        );
        ws.on('open', () => {
          ws.send(
            JSON.stringify({
              type: 'sessionInit',
              devConfig: {
                geminiThinkingLevel: 'high',
                emitTurnTelemetry: true,
              },
            })
          );
          ws.send(JSON.stringify({ type: 'ping' }));
        });
        ws.on('message', (raw) => {
          const parsed = JSON.parse(wsRawDataToUtf8(raw)) as Record<
            string,
            unknown
          >;
          collected.push(parsed);
          if (parsed.type === 'pong' && !gateReleased) {
            gateReleased = true;
            unifiedGate.release();
          }
          if (parsed.type === 'ready') {
            ws.send(
              JSON.stringify({
                type: 'devConfigUpdate',
                devConfig: { echoGuardEnabled: false },
              })
            );
          }
          if (parsed.type === 'devConfigAck') {
            ws.close(1000);
          }
        });
        ws.on('close', () => resolve(collected));
        ws.on('error', reject);
      }
    );

    assert.equal(capturedInitDevConfig, undefined);
    const disabledReady = disabledFrames.find((f) => f.type === 'ready');
    assert.equal(disabledReady?.appliedDevConfig, undefined);
    const disabledAck = disabledFrames.find((f) => f.type === 'devConfigAck');
    assert.deepEqual(disabledAck?.appliedDevConfig, {});
    assert.deepEqual(disabledAck?.pendingRestartKeys, []);
    assert.equal(receivedUpdates.length, 0);
  } finally {
    if (prevDisableEnv === undefined) {
      delete process.env.DISABLE_CLIENT_DEV_CONFIG;
    } else {
      process.env.DISABLE_CLIENT_DEV_CONFIG = prevDisableEnv;
    }
    cleanup();
    await closeServer(server);
  }
});


test('liveBridge sends devConfigAck for control updates whose bridge returns pendingRestartKeys', async () => {
  const server = http.createServer();
  const cleanup = attachLiveTranslateWebSocket(server, {
    getSonioxApiKey: () => 'sk_test_valid',
    getGeminiApiKey: () => 'gm_test_valid',
    connectUnified: async () => {
      const mock = createMockController('gemini-live-1-full');
      const pending: string[] = [];
      return {
        ...mock.controller,
        onToneUpdate: (tone) => {
          mock.events.push(`tone:${tone}`);
          pending.push('tone');
          return {
            appliedDevConfig: {},
            pendingRestartKeys: [...pending],
          };
        },
        onGenderUpdate: (en, th) => {
          mock.events.push(`gender:${en}/${th}`);
          pending.push('gender');
          return {
            appliedDevConfig: {},
            pendingRestartKeys: [...pending],
          };
        },
        updatePartnerProfile: (profile) => {
          mock.events.push(`profile:${profile ? 'set' : 'clear'}`);
          pending.push('partnerProfile');
          return {
            appliedDevConfig: {},
            pendingRestartKeys: [...pending],
          };
        },
        updateMemory: (update) => {
          mock.events.push(`memory:${update.sessionGlossary ?? ''}`);
          pending.push('memory');
          return {
            appliedDevConfig: {},
            pendingRestartKeys: [...pending],
          };
        },
      };
    },
  });
  const port = await listenEphemeral(server);

  try {
    const frames = await new Promise<Array<Record<string, unknown>>>(
      (resolve, reject) => {
        const collected: Array<Record<string, unknown>> = [];
        const acks: Array<Record<string, unknown>> = [];
        const ws = new WebSocket(
          `ws://127.0.0.1:${port}/ws/live-translate?liveModel=gemini-live-1-full&direction=en-to-th&turnMode=auto`
        );
        ws.on('open', () => {
          ws.send(JSON.stringify({ type: 'sessionInit', enSpeakerName: 'Sten' }));
        });
        ws.on('message', (raw) => {
          const parsed = JSON.parse(wsRawDataToUtf8(raw)) as Record<
            string,
            unknown
          >;
          collected.push(parsed);
          if (parsed.type === 'ready') {
            ws.send(JSON.stringify({ type: 'toneUpdate', tone: 'polite' }));
            ws.send(JSON.stringify({ type: 'genderUpdate', enSpeakerGender: 'female', thSpeakerGender: 'male' }));
            ws.send(JSON.stringify({ type: 'partner_profile', partnerProfile: { politeParticle: 'khrap', register: 'formal', customGlossary: {} } }));
            ws.send(JSON.stringify({ type: 'memoryUpdate', sessionGlossary: 'Siam' }));
          }
          if (parsed.type === 'devConfigAck') {
            acks.push(parsed);
            if (acks.length === 4) {
              ws.close(1000);
            }
          }
        });
        ws.on('close', () => resolve(collected));
        ws.on('error', reject);
      }
    );
    const acks = frames.filter((f) => f.type === 'devConfigAck');
    assert.equal(acks.length, 4);
    assert.deepEqual(acks[0]?.pendingRestartKeys, ['tone']);
    assert.deepEqual(acks[1]?.pendingRestartKeys, ['tone', 'gender']);
    assert.deepEqual(acks[2]?.pendingRestartKeys, [
      'tone',
      'gender',
      'partnerProfile',
    ]);
    assert.deepEqual(acks[3]?.pendingRestartKeys, [
      'tone',
      'gender',
      'partnerProfile',
      'memory',
    ]);
    for (const ack of acks) {
      assert.deepEqual(ack.appliedDevConfig, {});
    }
  } finally {
    cleanup();
    await closeServer(server);
  }
});

test('liveBridge buffers pre-ready control frames (toneUpdate, voiceOutputUpdate, contextSeed) and applies them after ready', async () => {
  const server = http.createServer();
  let bridgeEvents: string[] = [];
  const unifiedGate = createDeferredGateQueue();
  const cleanup = attachLiveTranslateWebSocket(server, {
    getSonioxApiKey: () => 'sk_test_valid',
    getGeminiApiKey: () => 'gm_test_valid',
    connectUnified: async () => {
      await unifiedGate.wait();
      const mock = createMockController('gemini-4-helium');
      bridgeEvents = mock.events;
      return mock.controller;
    },
  });
  const port = await listenEphemeral(server);

  try {
    const frames = await new Promise<Array<Record<string, unknown>>>(
      (resolve, reject) => {
        const collected: Array<Record<string, unknown>> = [];
        let gateReleased = false;
        const ws = new WebSocket(
          `ws://127.0.0.1:${port}/ws/live-translate?liveModel=gemini-4-helium&direction=auto&awaitInit=1`
        );
        ws.on('open', () => {
          ws.send(JSON.stringify({ type: 'sessionInit', enSpeakerName: 'Sten' }));
          // Sent while handshake is still pending (before ready) -> must be buffered, not blackholed.
          ws.send(JSON.stringify({ type: 'toneUpdate', tone: 'polite' }));
          ws.send(JSON.stringify({ type: 'voiceOutputUpdate', muted: true }));
          ws.send(JSON.stringify({ type: 'contextSeed', turns: [{ speaker: 'en', originalText: 'Hi', translatedText: 'สวัสดี' }] }));
          ws.send(JSON.stringify({ type: 'ping' }));
        });
        ws.on('message', (raw) => {
          const parsed = JSON.parse(wsRawDataToUtf8(raw)) as Record<string, unknown>;
          collected.push(parsed);
          if (parsed.type === 'pong' && !gateReleased) {
            gateReleased = true;
            unifiedGate.release();
          }
          if (parsed.type === 'ready') {
            void waitForCondition(
              () =>
                bridgeEvents.includes('tone:polite') &&
                bridgeEvents.includes('muted:true') &&
                bridgeEvents.some((e) => e.startsWith('seed:')),
              1_500,
              'pre-ready controls applied'
            ).then(
              () => {
                if (ws.readyState === WebSocket.OPEN) ws.close(1000);
              },
              (err) => {
                reject(err);
                ws.terminate();
              }
            );
          }
        });
        ws.on('close', () => resolve(collected));
        ws.on('error', reject);
      }
    );

    assert.ok(frames.some((f) => f.type === 'ready'));
    assert.ok(bridgeEvents.includes('tone:polite'), `Expected buffered toneUpdate applied, got ${bridgeEvents.join(',')}`);
    assert.ok(bridgeEvents.includes('muted:true'), `Expected buffered voiceOutputUpdate applied, got ${bridgeEvents.join(',')}`);
    assert.ok(bridgeEvents.some((e) => e.startsWith('seed:')), `Expected buffered contextSeed applied, got ${bridgeEvents.join(',')}`);
  } finally {
    cleanup();
    await closeServer(server);
  }
});

test('liveBridge supports OpenRouter GPT 6 Luna Fast with pre-flight key gate, TTS downgrade, gathering upgrade, and error attribution', async () => {
  // Part A: OpenRouter missing -> GPT 6 Luna Fast fails fast with 1008 + OPENROUTER_API_KEY
  {
    const server = http.createServer();
    let unifiedCalled = false;
    const cleanup = attachLiveTranslateWebSocket(server, {
      getSonioxApiKey: () => 'sk_test_valid',
      getGeminiApiKey: () => '',
      getAnthropicApiKey: () => '',
      getOpenRouterApiKey: () => 'unused',
      connectUnified: async () => {
        unifiedCalled = true;
        return createMockController('unexpected').controller;
      },
    });
    const port = await listenEphemeral(server);
    try {
      const res = await openForClose(port, 'liveModel=gpt-6-luna-fast');
      assert.equal(res.code, 1008);
      assert.equal(res.messages[0]?.fatal, true);
      const err = errorText(res.messages[0]?.error);
      assert.match(err, /OPENROUTER_API_KEY/);
      assert.doesNotMatch(err, /SONIOX_API_KEY|GEMINI_API_KEY|ANTHROPIC_API_KEY/);
      assert.equal(unifiedCalled, false);
    } finally {
      cleanup();
      await closeServer(server);
    }
  }

  // Part B: OpenRouter-only LLM server connects, downgrades Gemini TTS, and upgrades Gathering
  {
    const server = http.createServer();
    const connected: Array<{ liveModel: string; liveTts: string }> = [];
    const cleanup = attachLiveTranslateWebSocket(server, {
      getSonioxApiKey: () => 'sk_test_valid',
      getGeminiApiKey: () => '',
      getAnthropicApiKey: () => '',
      getOpenRouterApiKey: () => 'sk-or-valid',
      connectUnified: async (opts) => {
        connected.push({
          liveModel: opts.params.liveModel,
          liveTts: opts.params.liveTts,
        });
        return createMockController(
          buildLiveSessionModelName(
            opts.params.liveModel,
            Boolean(opts.params.textOnly),
            opts.params.liveTts
          )
        ).controller;
      },
    });
    const port = await listenEphemeral(server);
    try {
      const ready = await openForReady(
        port,
        'liveModel=gpt-6-luna-fast&liveTts=gemini-3.8-tts'
      );
      assert.equal(ready.liveModel, 'gpt-6-luna-fast');
      assert.equal(ready.liveTts, 'soniox-tts-rt-v2');
      assert.equal(
        ready.model,
        'soniox-stt-rt-v6+gpt-6-luna-fast+soniox-tts-rt-v2'
      );

      const aliasReady = await openForReady(port, 'liveModel=luna-fast');
      assert.equal(aliasReady.liveModel, 'gpt-6-luna-fast');
      assert.equal(aliasReady.liveTts, 'soniox-tts-rt-v2');

      const gatheringReady = await openForReady(
        port,
        'liveModel=soniox-direct&liveTts=soniox-tts-rt-v2&gathering=1'
      );
      assert.equal(gatheringReady.liveModel, 'gpt-6-luna-fast');
      assert.equal(gatheringReady.liveTts, 'soniox-tts-rt-v2');

      assert.deepEqual(connected, [
        { liveModel: 'gpt-6-luna-fast', liveTts: 'soniox-tts-rt-v2' },
        { liveModel: 'gpt-6-luna-fast', liveTts: 'soniox-tts-rt-v2' },
        { liveModel: 'gpt-6-luna-fast', liveTts: 'soniox-tts-rt-v2' },
      ]);
    } finally {
      cleanup();
      await closeServer(server);
    }
  }

  // Part C: OpenRouter runtime errors map to truthful OpenRouter messages
  {
    const server = http.createServer();
    let emitRuntimeErr: ((msg: string) => void) | null = null;
    const mock = createMockController(
      'soniox-stt-rt-v6+gpt-6-luna-fast+soniox-tts-rt-v2'
    );
    const origConsoleError = console.error;
    console.error = () => {};
    const cleanup = attachLiveTranslateWebSocket(server, {
      getSonioxApiKey: () => 'sk_test_valid',
      getGeminiApiKey: () => '',
      getAnthropicApiKey: () => '',
      getOpenRouterApiKey: () => 'sk-or-valid',
      connectUnified: async (opts) => {
        emitRuntimeErr = opts.onRuntimeError;
        return mock.controller;
      },
    });
    const port = await listenEphemeral(server);
    try {
      const frames = await new Promise<Array<Record<string, unknown>>>(
        (resolve, reject) => {
          const collected: Array<Record<string, unknown>> = [];
          const ws = new WebSocket(
            `ws://127.0.0.1:${port}/ws/live-translate?liveModel=gpt-6-luna-fast&direction=auto&turnMode=auto`
          );
          ws.on('message', (raw) => {
            const parsed = JSON.parse(wsRawDataToUtf8(raw)) as Record<
              string,
              unknown
            >;
            collected.push(parsed);
            if (parsed.type === 'ready') {
              emitRuntimeErr?.(
                'Translation service is not configured on this server (missing OPENROUTER_API_KEY).'
              );
              emitRuntimeErr?.(
                'OpenRouter API credit balance or spend limit reached. Please check your OpenRouter billing settings.'
              );
              emitRuntimeErr?.(
                'OpenRouter API access was rejected. Please verify OPENROUTER_API_KEY in Settings > Secrets.'
              );
              emitRuntimeErr?.('OpenRouter API (429): Rate limit exceeded');
            }
            if (collected.filter((f) => f.type === 'error').length === 4) {
              ws.close(1000);
            }
          });
          ws.on('close', () => resolve(collected));
          ws.on('error', reject);
        }
      );

      const errors = frames.filter((f) => f.type === 'error');
      assert.equal(errors.length, 4);
      assert.equal(errors[0]?.fatal, true);
      assert.match(errorText(errors[0]?.error), /missing OPENROUTER_API_KEY/);
      assert.doesNotMatch(errorText(errors[0]?.error), /SONIOX_API_KEY/);
      assert.equal(errors[1]?.fatal, true);
      assert.match(errorText(errors[1]?.error), /OpenRouter.*billing/i);
      assert.equal(errors[2]?.fatal, true);
      assert.match(errorText(errors[2]?.error), /OPENROUTER_API_KEY/);
      assert.doesNotMatch(errorText(errors[2]?.error), /SONIOX_API_KEY/);
      assert.equal(errors[3]?.fatal, undefined);
      assert.match(errorText(errors[3]?.error), /rate limit/i);
    } finally {
      console.error = origConsoleError;
      cleanup();
      await closeServer(server);
    }
  }
});

test('liveBridge negotiates binaryAudio=1, reports capability on ready, and routes raw binary frames', async () => {
  const server = http.createServer();
  let capturedBinaryAudio: boolean | undefined;
  const receivedFrames: Buffer[] = [];
  const cleanup = attachLiveTranslateWebSocket(server, {
    getSonioxApiKey: () => 'sk_test_valid',
    getGeminiApiKey: () => 'gm_test_valid',
    connectUnified: async (opts) => {
      capturedBinaryAudio = opts.binaryAudio;
      const base = createMockController(
        'soniox-stt-rt-v6+soniox_gemini_polish+soniox-tts-rt-v2'
      ).controller;
      return {
        ...base,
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
          const buffer = Buffer.isBuffer(frame)
            ? frame
            : Array.isArray(frame)
              ? Buffer.concat(frame)
              : Buffer.from(frame as ArrayBuffer);
          receivedFrames.push(buffer);
          return {
            accepted: true,
            payloadBytes: buffer.length,
            sampleRate: 16000,
            sequence: 1,
          };
        },
      };
    },
  });
  const port = await listenEphemeral(server);

  try {
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/ws/live-translate?liveModel=soniox_gemini_polish&binaryAudio=1`
    );
    const ready = await new Promise<Record<string, unknown>>((resolve, reject) => {
      ws.on('message', (raw) => {
        const parsed = JSON.parse(wsRawDataToUtf8(raw)) as Record<
          string,
          unknown
        >;
        if (parsed.type === 'ready') {
          resolve(parsed);
        }
      });
      ws.on('error', reject);
    });
    ws.send(Buffer.from('KPA1'));
    await waitForCondition(
      () => receivedFrames.length > 0,
      1_500,
      'binary frame forwarded'
    );

    assert.equal(capturedBinaryAudio, true);
    assert.equal(ready.binaryAudio, true);
    assert.equal(
      (ready.binaryAudioCapability as Record<string, unknown>)?.negotiated,
      true
    );
    assert.equal(receivedFrames.length, 1);
    assert.equal(receivedFrames[0]?.toString('ascii'), 'KPA1');
    await new Promise<void>((resolve) => {
      ws.once('close', () => resolve());
      ws.close(1000);
    });
  } finally {
    cleanup();
    await closeServer(server);
  }
});

test('liveBridge propagates late sessionInit received after bridge connect into active bridge hooks', async () => {
  const server = http.createServer();
  const capturedInitParams: Array<{
    vocabulary: string[];
    glossary: string;
    scenePreset: string;
    recentContext: ContextMessage[];
    partnerProfile?: PartnerProfile;
    devConfig?: Partial<ServerDevConfig>;
  }> = [];
  const memoryUpdates: Array<Record<string, unknown>> = [];
  const contextSeeds: ContextMessage[][] = [];
  const partnerProfileUpdates: Array<PartnerProfile | null | undefined> = [];
  const devConfigUpdates: Array<Partial<ServerDevConfig>> = [];

  const cleanup = attachLiveTranslateWebSocket(server, {
    getSonioxApiKey: () => 'sk_test_valid',
    getGeminiApiKey: () => 'gm_test_valid',
    connectUnified: async (opts) => {
      capturedInitParams.push({
        vocabulary: opts.params.speakerMemory.vocabulary,
        glossary: opts.params.sessionGlossary ?? '',
        scenePreset: opts.params.scenePreset ?? '',
        recentContext: opts.params.recentContext,
        partnerProfile: opts.params.partnerProfile,
        devConfig: opts.params.devConfig,
      });
      const mock = createMockController(
        'soniox-stt-rt-v6+soniox_gemini_polish+soniox-tts-rt-v2'
      );
      return {
        ...mock.controller,
        updateMemory: (update) => {
          memoryUpdates.push(update as Record<string, unknown>);
        },
        onContextSeed: (turns) => {
          contextSeeds.push(turns);
        },
        updatePartnerProfile: (profile) => {
          partnerProfileUpdates.push(profile);
        },
        updateDevConfig: (overrides) => {
          devConfigUpdates.push(overrides);
          return { appliedDevConfig: overrides, pendingRestartKeys: [] };
        },
      };
    },
  });
  const port = await listenEphemeral(server);

  try {
    const collected: Array<Record<string, unknown>> = [];
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/ws/live-translate?liveModel=soniox_gemini_polish&direction=auto&turnMode=auto`
      );
      ws.on('error', reject);
      ws.on('message', (raw) => {
        const parsed = JSON.parse(wsRawDataToUtf8(raw)) as Record<
          string,
          unknown
        >;
        collected.push(parsed);
        if (parsed.type === 'ready') {
          // Bridge is now connected and active: send sessionInit late.
          ws.send(
            JSON.stringify({
              type: 'sessionInit',
              speakerMemory: {
                vocabulary: ['Kadriorg', 'Tallinn'],
                corrections: [],
              },
              sessionGlossary: 'Atorvastatin, Ibuprofen',
              scenePreset: 'travel',
              pausePacing: 'relaxed',
              partnerProfile: {
                politeParticle: 'khrap',
                register: 'formal',
                customGlossary: { 'Krung Thep': 'Bangkok' },
              },
              recentContext: [
                {
                  speaker: 'en',
                  originalText: 'Where is the station?',
                  translatedText: 'สถานีอยู่ที่ไหน',
                },
              ],
              devConfig: {
                echoGuardEnabled: false,
                maxEndpointDelayMs: 900,
              },
            })
          );
        }
        if (parsed.type === 'devConfigAck') {
          ws.close(1000);
        }
      });
      ws.on('close', () => resolve());
    });

    // Pre-connect bridge params reflect only URL defaults; late sessionInit
    // must have been propagated via the active controller update hooks.
    assert.deepEqual(capturedInitParams[0]?.vocabulary, []);
    assert.equal(capturedInitParams[0]?.glossary, '');
    assert.equal(capturedInitParams[0]?.scenePreset, 'everyday');
    assert.deepEqual(capturedInitParams[0]?.recentContext, []);
    assert.equal(capturedInitParams[0]?.partnerProfile, undefined);
    assert.equal(capturedInitParams[0]?.devConfig, undefined);

    const memoryUpdate = memoryUpdates.at(-1);
    assert.ok(memoryUpdate, 'Expected late sessionInit to call updateMemory');
    assert.deepEqual(memoryUpdate?.speakerMemory, {
      vocabulary: ['Kadriorg', 'Tallinn'],
      corrections: [],
    });
    assert.equal(memoryUpdate?.sessionGlossary, 'Atorvastatin, Ibuprofen');
    assert.equal(memoryUpdate?.scenePreset, 'travel');
    assert.equal(memoryUpdate?.pausePacing, 'relaxed');

    assert.equal(contextSeeds.length, 1);
    assert.deepEqual(contextSeeds[0], [
      {
        speaker: 'en',
        originalText: 'Where is the station?',
        translatedText: 'สถานีอยู่ที่ไหน',
      },
    ]);

    assert.equal(partnerProfileUpdates.length, 1);
    assert.deepEqual(partnerProfileUpdates[0], {
      politeParticle: 'khrap',
      register: 'formal',
      customGlossary: { 'Krung Thep': 'Bangkok' },
    });

    assert.equal(devConfigUpdates.length, 1);
    assert.equal(devConfigUpdates[0]?.echoGuardEnabled, false);
    assert.equal(devConfigUpdates[0]?.maxEndpointDelayMs, 900);
    const ack = collected.find((frame) => frame.type === 'devConfigAck');
    assert.ok(ack, 'Expected devConfigAck for late sessionInit.devConfig');
    assert.deepEqual(ack?.appliedDevConfig, {
      echoGuardEnabled: false,
      maxEndpointDelayMs: 900,
    });
  } finally {
    cleanup();
    await closeServer(server);
  }
});

test('liveBridge negotiates binaryTts=1, echoes ready.binaryTts, and delivers KPT1 binary frames with JSON fallback for invalid chunks', async () => {
  const server = http.createServer();
  let triggerAudio: (() => void) | null = null;
  const cleanup = attachLiveTranslateWebSocket(server, {
    getSonioxApiKey: () => 'sk_test_valid',
    getGeminiApiKey: () => 'gm_test_valid',
    connectUnified: async (opts) => {
      triggerAudio = () => {
        opts.onAudioChunk(Buffer.from([0x01, 0x02, 0x03, 0x04, 0x05, 0x06]).toString('base64'), 9, 'th');
        opts.onAudioChunk(Buffer.from([0xaa, 0xbb]).toString('base64'), 10);
        opts.onAudioChunk(Buffer.from([0xcc, 0xdd]).toString('base64'), 11, 'et');
        opts.onAudioChunk(Buffer.from([0xee, 0xff]).toString('base64'), 12, 'en');
        // 3 decoded bytes (odd PCM16) -> encoder returns null -> legacy JSON fallback
        opts.onAudioChunk('AAAA', 13, 'th');
        opts.onTurnComplete(false, 9, { sourceLang: 'en', targetLang: 'th' });
      };
      return createMockController(
        'soniox-stt-rt-v6+gemini-4-helium+gemini-3.8-tts'
      ).controller;
    },
  });
  const port = await listenEphemeral(server);

  try {
    const result = await new Promise<{
      ready: Record<string, unknown>;
      binaryFrames: Buffer[];
      jsonFrames: Array<Record<string, unknown>>;
    }>((resolve, reject) => {
      const jsonFrames: Array<Record<string, unknown>> = [];
      const binaryFrames: Buffer[] = [];
      let readyFrame: Record<string, unknown> | null = null;
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/ws/live-translate?liveModel=gemini-4-helium&binaryTts=1`
      );
      ws.on('message', (raw, isBinary) => {
        if (isBinary) {
          binaryFrames.push(
            Array.isArray(raw)
              ? Buffer.concat(raw)
              : Buffer.isBuffer(raw)
                ? raw
                : Buffer.from(raw)
          );
          return;
        }
        const parsed = JSON.parse(wsRawDataToUtf8(raw)) as Record<string, unknown>;
        jsonFrames.push(parsed);
        if (parsed.type === 'ready') {
          readyFrame = parsed;
          triggerAudio?.();
        }
        if (parsed.type === 'turnComplete') {
          ws.close(1000);
          resolve({
            ready: readyFrame ?? {},
            binaryFrames,
            jsonFrames,
          });
        }
      });
      ws.on('error', reject);
    });

    assert.equal(result.ready.binaryTts, true);
    assert.equal(result.binaryFrames.length, 4);
    const expected = [
      { turnId: 9, targetLang: 'th' as const, pcm: Buffer.from([0x01, 0x02, 0x03, 0x04, 0x05, 0x06]) },
      { turnId: 10, targetLang: undefined, pcm: Buffer.from([0xaa, 0xbb]) },
      { turnId: 11, targetLang: 'et' as const, pcm: Buffer.from([0xcc, 0xdd]) },
      { turnId: 12, targetLang: 'en' as const, pcm: Buffer.from([0xee, 0xff]) },
    ];
    result.binaryFrames.forEach((frame, index) => {
      assert.equal(frame.toString('ascii', 0, 4), LIVE_BINARY_TTS_MAGIC);
      assert.equal(frame.length, LIVE_BINARY_TTS_HEADER_BYTES + expected[index]!.pcm.length);
      const parsed = parseLiveBinaryTtsFrame(frame);
      assert.equal(parsed.ok, true);
      if (!parsed.ok) return;
      assert.equal(parsed.turnId, expected[index]!.turnId);
      assert.equal(parsed.targetLang, expected[index]!.targetLang);
      assert.equal(parsed.sampleRate, LIVE_BINARY_TTS_SAMPLE_RATE);
      assert.deepEqual(parsed.pcm, expected[index]!.pcm);
    });
    const fallbackAudio = result.jsonFrames.find((frame) => frame.type === 'audio');
    assert.ok(fallbackAudio, 'odd-sized PCM chunk must fall back to JSON audio');
    assert.equal(fallbackAudio?.audio, 'AAAA');
    assert.equal(fallbackAudio?.turnId, 13);
    assert.equal(fallbackAudio?.targetLang, 'th');
  } finally {
    cleanup();
    await closeServer(server);
  }
});

test('liveBridge legacy clients without binaryTts=1 omit ready.binaryTts and receive JSON audio frames', async () => {
  const server = http.createServer();
  let triggerAudio: (() => void) | null = null;
  const cleanup = attachLiveTranslateWebSocket(server, {
    getSonioxApiKey: () => 'sk_test_valid',
    getGeminiApiKey: () => 'gm_test_valid',
    connectUnified: async (opts) => {
      triggerAudio = () => {
        opts.onAudioChunk('AQIDBA==', 4, 'th');
        opts.onTurnComplete(false, 4, { sourceLang: 'en', targetLang: 'th' });
      };
      return createMockController(
        'soniox-stt-rt-v6+gemini-4-helium+gemini-3.8-tts'
      ).controller;
    },
  });
  const port = await listenEphemeral(server);

  try {
    const result = await new Promise<{
      ready: Record<string, unknown>;
      jsonFrames: Array<Record<string, unknown>>;
      binaryCount: number;
    }>((resolve, reject) => {
      const jsonFrames: Array<Record<string, unknown>> = [];
      let binaryCount = 0;
      let readyFrame: Record<string, unknown> | null = null;
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/ws/live-translate?liveModel=gemini-4-helium`
      );
      ws.on('message', (raw, isBinary) => {
        if (isBinary) {
          binaryCount += 1;
          return;
        }
        const parsed = JSON.parse(wsRawDataToUtf8(raw)) as Record<string, unknown>;
        jsonFrames.push(parsed);
        if (parsed.type === 'ready') {
          readyFrame = parsed;
          triggerAudio?.();
        }
        if (parsed.type === 'turnComplete') {
          ws.close(1000);
          resolve({
            ready: readyFrame ?? {},
            jsonFrames,
            binaryCount,
          });
        }
      });
      ws.on('error', reject);
    });

    assert.equal('binaryTts' in result.ready, false);
    assert.equal(result.binaryCount, 0);
    const audio = result.jsonFrames.find((frame) => frame.type === 'audio');
    assert.deepEqual(audio, {
      type: 'audio',
      audio: 'AQIDBA==',
      turnId: 4,
      targetLang: 'th',
    });
  } finally {
    cleanup();
    await closeServer(server);
  }
});


test('liveBridge manual turnMode with binaryAudio=1 forwards binary audio into protocol guard so activityEnd triggers trailing silence and activityEnd without empty turnComplete', async () => {
  const server = http.createServer();
  const events: string[] = [];
  const receivedBinaryFrames: Buffer[] = [];
  const serverFrames: Array<Record<string, unknown>> = [];
  const cleanup = attachLiveTranslateWebSocket(server, {
    getSonioxApiKey: () => 'sk_test_valid',
    getGeminiApiKey: () => 'gm_test_valid',
    connectUnified: async (opts) => {
      const base = createMockController(
        'soniox-stt-rt-v6+soniox_gemini_polish+soniox-tts-rt-v2'
      );
      return {
        ...base.controller,
        binaryAudio: opts.binaryAudio === true,
        binaryAudioCapability: {
          protocol: 'kpa1',
          version: 1,
          negotiated: opts.binaryAudio === true,
          sampleRate: 16000,
          frameHeaderBytes: LIVE_BINARY_AUDIO_HEADER_BYTES,
          maxFrameBytes: LIVE_BINARY_AUDIO_HEADER_BYTES + 262144,
          maxPayloadBytes: 262144,
          maxBase64Chars: 349528,
        },
        sendBinaryAudioFrame: (frame) => {
          const buffer = Buffer.isBuffer(frame)
            ? frame
            : Array.isArray(frame)
              ? Buffer.concat(frame)
              : Buffer.from(frame as ArrayBuffer);
          receivedBinaryFrames.push(buffer);
          const parsed = parseLiveBinaryAudioFrame(buffer);
          if (!parsed.ok) {
            return { accepted: false, reason: parsed.reason };
          }
          return {
            accepted: true,
            payloadBytes: parsed.payloadBytes,
            sampleRate: parsed.sampleRate,
            sequence: parsed.sequence,
          };
        },
        onActivityEnd: () => {
          events.push('activityEnd');
        },
        sendAudioBase64: (b64) => {
          events.push(`audio:${b64.length}`);
        },
      };
    },
  });
  const port = await listenEphemeral(server);

  const buildKpa1Frame = (sequence: number, pcmBytes: number): Buffer => {
    const pcm = Buffer.alloc(pcmBytes, 0x21);
    const header = Buffer.alloc(LIVE_BINARY_AUDIO_HEADER_BYTES);
    header.write(LIVE_BINARY_AUDIO_MAGIC, 0, 'ascii');
    header[4] = LIVE_BINARY_AUDIO_VERSION;
    header[5] = LIVE_BINARY_AUDIO_TYPE_PCM16LE;
    header.writeUInt16LE(0, 6);
    header.writeUInt32LE(16000, 8);
    header.writeUInt32LE(sequence, 12);
    header.writeUInt32LE(pcm.length, 16);
    return Buffer.concat([header, pcm]);
  };

  try {
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/ws/live-translate?liveModel=soniox_gemini_polish&direction=auto&turnMode=manual&binaryAudio=1`
    );
    let ready = false;
    ws.on('message', (raw, isBinary) => {
      if (isBinary) return;
      const parsed = JSON.parse(wsRawDataToUtf8(raw)) as Record<string, unknown>;
      serverFrames.push(parsed);
      if (parsed.type === 'ready') {
        ready = true;
      }
    });
    await waitForCondition(() => ready, 1_500, 'manual binary ready');

    ws.send(buildKpa1Frame(1, 3200));
    ws.send(buildKpa1Frame(2, 3200));
    await waitForCondition(
      () => receivedBinaryFrames.length === 2,
      1_500,
      'binary KPA1 frames forwarded'
    );
    assert.equal(receivedBinaryFrames.length, 2);
    assert.equal(
      receivedBinaryFrames[0]?.toString('ascii', 0, 4),
      LIVE_BINARY_AUDIO_MAGIC
    );
    assert.equal(receivedBinaryFrames[0]?.length, LIVE_BINARY_AUDIO_HEADER_BYTES + 3200);

    ws.send(JSON.stringify({ type: 'activityEnd' }));
    await waitForCondition(
      () => events.includes('activityEnd'),
      1_500,
      'manual binary activityEnd forwarded'
    );
    const activityEndIdx = events.indexOf('activityEnd');
    const trailingSilenceIdx = events.findIndex(
      (event, index) =>
        index < activityEndIdx &&
        event.startsWith('audio:') &&
        Number(event.slice('audio:'.length)) > 0
    );
    assert.ok(
      trailingSilenceIdx >= 0,
      `expected trailing silence audio forwarded before activityEnd, got events=${JSON.stringify(events)}`
    );
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(
      serverFrames.some(
        (frame) => frame.type === 'turnComplete' && frame.empty === true
      ),
      false,
      'manual binary turn must not trigger immediate empty turnComplete'
    );
    await new Promise<void>((resolve) => {
      ws.once('close', () => resolve());
      ws.close(1000);
    });
  } finally {
    cleanup();
    await closeServer(server);
  }
});

test('liveBridge parses and sanitizes enVoiceId and thVoiceId query params into session params', async () => {
  const server = http.createServer();
  const captured: Array<{ enVoiceId?: string; thVoiceId?: string }> = [];
  const cleanup = attachLiveTranslateWebSocket(server, {
    getSonioxApiKey: () => 'sk_test_valid',
    getGeminiApiKey: () => 'gm_test_valid',
    connectUnified: async (opts) => {
      captured.push({
        ...(opts.params.enVoiceId
          ? { enVoiceId: opts.params.enVoiceId }
          : {}),
        ...(opts.params.thVoiceId
          ? { thVoiceId: opts.params.thVoiceId }
          : {}),
      });
      return createMockController(
        buildLiveSessionModelName(
          opts.params.liveModel,
          Boolean(opts.params.textOnly),
          opts.params.liveTts
        )
      ).controller;
    },
  });
  const port = await listenEphemeral(server);
  try {
    await openForReady(
      port,
      'liveModel=soniox-direct&liveTts=soniox-tts-rt-v2&enVoiceId=voice_en-1.2:3&thVoiceId=voice_th_456'
    );
    await openForReady(
      port,
      `liveModel=soniox-direct&liveTts=soniox-tts-rt-v2&enVoiceId=${encodeURIComponent(
        'bad voice id'
      )}&thVoiceId=${'a'.repeat(129)}`
    );
    assert.deepEqual(captured[0], {
      enVoiceId: 'voice_en-1.2:3',
      thVoiceId: 'voice_th_456',
    });
    assert.deepEqual(captured[1], {});
  } finally {
    cleanup();
    await closeServer(server);
  }
});

test('liveBridge emits 8-hex ready.sid and treats Auto mode JSON activityEnd as audioStreamEnd', async () => {
  const server = http.createServer();
  const events: string[] = [];
  const cleanup = attachLiveTranslateWebSocket(server, {
    getSonioxApiKey: () => 'sk_test_valid',
    getGeminiApiKey: () => 'gm_test_valid',
    connectUnified: async () => {
      const mock = createMockController(
        'soniox-stt-rt-v6+soniox_gemini_polish+soniox-tts-rt-v2'
      );
      events.push(...mock.events);
      const controller = mock.controller;
      return {
        ...controller,
        sendAudioBase64: (b64) => {
          events.push(`audio:${b64.length}`);
        },
        onAudioStreamEnd: () => {
          events.push('audioStreamEnd');
        },
        onActivityEnd: () => {
          events.push('activityEnd');
        },
      };
    },
  });
  const port = await listenEphemeral(server);
  try {
    const { ready, completed } = await new Promise<{
      ready: Record<string, unknown>;
      completed: Promise<void>;
    }>((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/ws/live-translate?turnMode=auto&liveModel=soniox_gemini_polish`
      );
      let readyFrame: Record<string, unknown> | null = null;
      ws.on('message', (raw) => {
        const parsed = JSON.parse(wsRawDataToUtf8(raw)) as Record<string, unknown>;
        if (parsed.type === 'ready' && !readyFrame) {
          readyFrame = parsed;
          resolve({
            ready: parsed,
            completed: new Promise<void>((resolveClose) => {
              ws.on('close', () => resolveClose());
              ws.close(1000);
            }),
          });
        }
      });
      ws.on('error', reject);
    });
    assert.equal(typeof ready.sid, 'string');
    assert.match(ready.sid as string, /^[0-9a-f]{8}$/);

    // Re-open a WS that stays open to forward audio + activityEnd in Auto mode.
    const forwarded = await new Promise<{ ready: Record<string, unknown>; events: string[] }>(
      (resolve, reject) => {
        const ws = new WebSocket(
          `ws://127.0.0.1:${port}/ws/live-translate?turnMode=auto&liveModel=soniox_gemini_polish`
        );
        ws.on('message', (raw) => {
          const parsed = JSON.parse(wsRawDataToUtf8(raw)) as Record<string, unknown>;
          if (parsed.type !== 'ready') return;
          ws.send(JSON.stringify({ audio: Buffer.alloc(1600).toString('base64') }));
          ws.send(JSON.stringify({ type: 'activityEnd' }));
          setTimeout(() => {
            ws.close(1000);
            resolve({ ready: parsed, events: [...events] });
          }, 80);
        });
        ws.on('error', reject);
      }
    );
    assert.equal(typeof forwarded.ready.sid, 'string');
    assert.match(forwarded.ready.sid as string, /^[0-9a-f]{8}$/);
    await completed;
    assert.ok(
      forwarded.events.some((event) => /^audio:\d+$/.test(event)),
      `Expected JSON audio forwarded, got ${JSON.stringify(forwarded.events)}`
    );
    assert.ok(
      forwarded.events.includes('audioStreamEnd'),
      `Expected activityEnd alias to emit audioStreamEnd, got ${JSON.stringify(forwarded.events)}`
    );
    assert.equal(forwarded.events.includes('activityEnd'), false);
  } finally {
    cleanup();
    await closeServer(server);
  }
});

test('liveBridge parses voiceMatch=1 opt-in and defaults voiceAutoMatch=false when absent', async () => {
  const server = http.createServer();
  const captured: Array<boolean | undefined> = [];
  const cleanup = attachLiveTranslateWebSocket(server, {
    getSonioxApiKey: () => 'sk_test_valid',
    getGeminiApiKey: () => 'gm_test_valid',
    connectUnified: async (opts) => {
      captured.push(opts.params.voiceAutoMatch);
      return createMockController(
        buildLiveSessionModelName(
          opts.params.liveModel,
          false,
          opts.params.liveTts
        )
      ).controller;
    },
  });
  const port = await listenEphemeral(server);
  try {
    await openForReady(
      port,
      'liveModel=soniox-direct&liveTts=soniox-tts-rt-v2&turnMode=auto'
    );
    await openForReady(
      port,
      'liveModel=soniox-direct&liveTts=soniox-tts-rt-v2&turnMode=auto&voiceMatch=0'
    );
    await openForReady(
      port,
      'liveModel=soniox-direct&liveTts=soniox-tts-rt-v2&turnMode=auto&voiceMatch=1'
    );
    await openForReady(
      port,
      'liveModel=soniox-direct&liveTts=soniox-tts-rt-v2&turnMode=auto&voiceMatch=1&autoClone=1'
    );
    assert.deepEqual(captured, [false, false, true, true]);
  } finally {
    cleanup();
    await closeServer(server);
  }
});
