import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import type { AddressInfo } from 'net';
import { connect as connectTcp, type Socket } from 'node:net';
import { WebSocket } from 'ws';
import {
  MAX_CLIENT_WS_AUDIO_BUFFERED_BYTES,
  attachLiveTranslateWebSocket,
  parseClientInstanceId,
  parsePausePacing,
  parseScenePreset,
} from './liveBridge.ts';
import type {
  ConnectUnifiedLiveBridgeOptions,
  LiveDevConfigUpdateResult,
  LiveGuardrailEvent,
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

function liveWsUrl(port: number, query = ''): string {
  return `ws://127.0.0.1:${port}/ws/live-translate${query ? `?${query}` : ''}`;
}

function parseWsJson<T = Record<string, unknown>>(raw: WebSocket.RawData): T {
  return JSON.parse(wsRawDataToUtf8(raw)) as T;
}

interface CollectWsFramesOptions {
  onOpen?: (ws: WebSocket) => void;
  onFrame?: (
    frame: Record<string, unknown>,
    ws: WebSocket,
    frames: Array<Record<string, unknown>>
  ) => void;
  onBinary?: (raw: WebSocket.RawData, ws: WebSocket) => void;
}

function collectWsFrames(
  port: number,
  query: string,
  options: CollectWsFramesOptions = {}
): Promise<Array<Record<string, unknown>>> {
  return new Promise((resolve, reject) => {
    const frames: Array<Record<string, unknown>> = [];
    const ws = new WebSocket(liveWsUrl(port, query));
    ws.on('open', () => options.onOpen?.(ws));
    ws.on('message', (raw, isBinary) => {
      if (isBinary && options.onBinary) {
        options.onBinary(raw, ws);
        return;
      }
      const parsed = parseWsJson(raw);
      frames.push(parsed);
      options.onFrame?.(parsed, ws, frames);
    });
    ws.on('close', () => resolve(frames));
    ws.on('error', reject);
  });
}

async function withBridgeServer(
  attachOptions: NonNullable<
    Parameters<typeof attachLiveTranslateWebSocket>[1]
  >,
  run: (port: number) => Promise<void>
): Promise<void> {
  const server = http.createServer();
  const cleanup = attachLiveTranslateWebSocket(server, attachOptions);
  const port = await listenEphemeral(server);
  try {
    await run(port);
  } finally {
    cleanup();
    await closeServer(server);
  }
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
    const ws = new WebSocket(liveWsUrl(port, query));
    ws.on('message', (raw) => {
      messages.push(parseWsJson(raw));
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
    const ws = new WebSocket(liveWsUrl(port, query));
    ws.on('message', (raw) => {
      const parsed = parseWsJson(raw);
      if (parsed.type === 'ready') {
        ws.close(1000);
        resolve(parsed);
      }
    });
    ws.on('error', reject);
  });
}

test('liveBridge fails fast with fatal SONIOX_API_KEY error and 1008 when Soniox-coupled models lack that key', async () => {
  let unifiedCalled = false;

  await withBridgeServer({
    getSonioxApiKey: () => '',
    getGeminiApiKey: () => 'gm_test_valid',
    getAnthropicApiKey: () => 'sk-ant-valid',
    connectUnified: async () => {
      unifiedCalled = true;
      return createMockController('soniox-stt-rt-v6+gemini-4-live').controller;
    },
  }, async (port) => {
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
  });
});

test('liveBridge maps Soniox 401 handshake errors truthfully to Soniox (never blaming Gemini)', async () => {

  await withBridgeServer({
    getSonioxApiKey: () => 'sk_test_bad',
    getGeminiApiKey: () => 'gm_test_valid',
    connectUnified: async () => {
      throw new Error('Unexpected server response: 401');
    },
  }, async (port) => {
    const { messages } = await openForClose(port, 'direction=auto&turnMode=auto');
    assert.equal(messages.length, 1);
    assert.equal(messages[0]?.type, 'error');
    assert.equal(messages[0]?.fatal, true);
    const errText = errorText(messages[0]?.error);
    assert.match(errText, /Soniox API access was rejected/i);
    assert.doesNotMatch(errText, /Gemini/i);
  });
});

test('liveBridge routes zero-drift default and canonical ?liveModel=&liveTts= through connectUnified, ignores dead PWA query aliases, and honors awaitInit sessionInit', async () => {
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


  await withBridgeServer({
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
  }, async (port) => {
    // 1. Omitted liveModel/liveTts -> zero-drift default Soniox Gemini Polish, honors awaitInit sessionInit + control frames
    const regularFrames = await collectWsFrames(port, 'direction=auto&turnMode=auto&awaitInit=1', {
      onOpen: (ws) => {
        ws.send(
          JSON.stringify({
            type: 'sessionInit',
            enSpeakerName: 'Sten',
            thSpeakerName: 'Ploy',
            speakerMemory: { vocabulary: ['Kadriorg'], corrections: [] },
          })
        );
      },
      onFrame: (parsed, ws) => {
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
      },
    });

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
  });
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
  let emitErr: ((msg: string) => void) | null = null;
  const mock = createMockController('soniox-stt-rt-v6+gemini-4-live');


  await withBridgeServer({
    getSonioxApiKey: () => 'sk_test_valid',
    getGeminiApiKey: () => 'gm_test_valid',
    connectUnified: async (opts) => {
      emitErr = opts.onRuntimeError;
      return mock.controller;
    },
  }, async (port) => {
    const errorMsg = await new Promise<Record<string, unknown>>(
      (resolve, reject) => {
        const ws = new WebSocket(
          `ws://127.0.0.1:${port}/ws/live-translate?direction=auto&turnMode=auto`
        );
        ws.on('message', (raw) => {
          const parsed = parseWsJson(raw);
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
  });
});

test('liveBridge routes canonical liveModel to connectUnified, honors sessionInit and control frames, and attributes Gemini vs Soniox 401 cleanly', async () => {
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


  await withBridgeServer({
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
  }, async (port) => {
    const proFrames = await collectWsFrames(port, 'liveModel=soniox_gemini_polish&direction=auto&turnMode=manual&awaitInit=1', {
      onOpen: (ws) => {
        ws.send(
          JSON.stringify({
            type: 'sessionInit',
            enSpeakerName: 'Sten',
            thSpeakerName: 'Ploy',
            speakerMemory: { vocabulary: ['Tartu'], corrections: [] },
          })
        );
      },
      onFrame: (parsed, ws) => {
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
      },
    });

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
  });
});

test('liveBridge sanitizes liveModel/proModel via allowlist, gates provider-specific 1008 keys, and attributes Anthropic vs Gemini vs Soniox errors', async () => {
  // Part A: Anthropic-only session (Haiku 5.5 WITHOUT GEMINI_API_KEY) succeeds, auto-downgrades TTS, and attributes errors cleanly
  {
    const receivedParams: Array<{ liveModel: string; liveTts: string }> = [];
    let emitRuntimeErr: ((msg: string) => void) | null = null;
    const haikuMock = createMockController(
      'soniox-stt-rt-v6+claude-haiku-5-5+soniox-tts-rt-v2'
    );


    await withBridgeServer({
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
    }, async (port) => {
      const frames = await collectWsFrames(port, 'liveModel=claude-haiku-5-5&direction=auto&turnMode=auto', {
        onFrame: (parsed, ws, frames) => {
          if (parsed.type === 'ready') {
            emitRuntimeErr?.('Anthropic API (529 overloaded_error): Overloaded');
            emitRuntimeErr?.(
              'Anthropic API (400 invalid_request_error): invalid value for max_tokens'
            );
            emitRuntimeErr?.(
              'Anthropic API (401 authentication_error): Invalid bearer token'
            );
          }
          if (frames.filter((f) => f.type === 'error').length === 3) {
            ws.close(1000);
          }
        },
      });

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
    });
  }

  // Part B: Haiku 5.5 without ANTHROPIC_API_KEY (or "unused") fails fast with 1008
  {
    let unifiedCalled = false;

    await withBridgeServer({
      getSonioxApiKey: () => 'sk_test_valid',
      getGeminiApiKey: () => 'gm_test_valid',
      getAnthropicApiKey: () => 'unused',
      connectUnified: async () => {
        unifiedCalled = true;
        return createMockController(
          'soniox-stt-rt-v6+claude-haiku-5-5+gemini-3.8-tts'
        ).controller;
      },
    }, async (port) => {
      const res = await openForClose(
        port,
        'liveModel=claude-haiku-5-5'
      );
      assert.equal(unifiedCalled, false);
      assert.equal(res.code, 1008);
      assert.equal(res.messages[0]?.fatal, true);
      assert.match(errorText(res.messages[0]?.error), /ANTHROPIC_API_KEY/);
    });
  }

  // Part C: Unknown liveModel falls back safely to the default engine (never forwarded raw),
  // and bare authentication_error attributes to Anthropic before Soniox 401 catch-all
  {
    const seenModels: string[] = [];
    const neonMock = createMockController(
      'soniox-stt-rt-v6+soniox_gemini_polish+soniox-tts-rt-v2'
    );

    await withBridgeServer({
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
    }, async (port) => {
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
    });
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
  assert.equal(parsePausePacing('fast'), 'fast');
  assert.equal(parsePausePacing(' FAST '), 'fast');
  assert.equal(parsePausePacing('normal'), 'normal');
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
    const frames = await collectWsFrames(port, 'liveModel=gemini-4-helium&inputSampleRate=8000&scene=travel&pausePacing=relaxed&awaitInit=1', {
      onOpen: (ws) => {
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
      },
      onFrame: (parsed, ws) => {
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
      },
    });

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
    const frames = await collectWsFrames(port, 'liveModel=gemini-4-helium', {
      onFrame: (parsed, ws) => {
        if (parsed.type === 'ready') {
          triggerBackpressureBurst?.();
        }
        if (parsed.type === 'turnComplete') {
          ws.close(1000);
        }
      },
    });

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
  const capturedAmbient: Array<boolean | undefined> = [];


  await withBridgeServer({
    getSonioxApiKey: () => 'sk_test_valid',
    getGeminiApiKey: () => 'gm_test_valid',
    connectUnified: async (opts) => {
      capturedAmbient.push(opts.params.ambientNoisy);
      return createMockController(
        'soniox-stt-rt-v6+gemini-4-helium+gemini-3.8-tts'
      ).controller;
    },
  }, async (port) => {
    await openForReady(port, 'liveModel=gemini-4-helium&ambientNoisy=1');
    await openForReady(port, 'liveModel=gemini-4-helium');
    assert.deepEqual(capturedAmbient, [true, false]);
  });
});

test('liveBridge parses ?simultaneous=1, applies sessionInit/memoryUpdate simultaneousSpeech, and emits simultaneous engineSubMode on supported Soniox models', async () => {
  const capturedParams: Array<Record<string, unknown>> = [];
  const memoryUpdates: Array<Record<string, unknown>> = [];
  await withBridgeServer({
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
  }, async (port) => {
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
        const parsed = parseWsJson(raw);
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
  });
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
    const frames = await collectWsFrames(port, 'liveModel=gemini-4-helium&direction=auto&partnerLang=et&gathering=1&awaitInit=1', {
      onOpen: (ws) => {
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
      },
      onFrame: (parsed, ws) => {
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
      },
    });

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
  let capturedDevConfig: Partial<ServerDevConfig> | undefined;
  let emitTelemetryTurns: (() => void) | null = null;


  await withBridgeServer({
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
  }, async (port) => {
    const frames = await collectWsFrames(port, 'liveModel=gemini-4-helium&direction=auto&awaitInit=1', {
      onOpen: (ws) => {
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
      },
      onFrame: (parsed, ws) => {
        if (parsed.type === 'ready') {
          emitTelemetryTurns?.();
        }
        if (parsed.type === 'turnComplete') {
          ws.close(1000);
        }
      },
    });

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
  });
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
          const parsed = parseWsJson(raw);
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
          const parsed = parseWsJson(raw);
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

  await withBridgeServer({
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
  }, async (port) => {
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
          const parsed = parseWsJson(raw);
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
  });
});

test('liveBridge buffers pre-ready control frames (toneUpdate, voiceOutputUpdate, contextSeed) and applies them after ready', async () => {
  let bridgeEvents: string[] = [];
  const unifiedGate = createDeferredGateQueue();

  await withBridgeServer({
    getSonioxApiKey: () => 'sk_test_valid',
    getGeminiApiKey: () => 'gm_test_valid',
    connectUnified: async () => {
      await unifiedGate.wait();
      const mock = createMockController('gemini-4-helium');
      bridgeEvents = mock.events;
      return mock.controller;
    },
  }, async (port) => {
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
          const parsed = parseWsJson(raw);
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
  });
});

test('liveBridge supports OpenRouter GPT 6 Luna Fast with pre-flight key gate, TTS downgrade, gathering upgrade, and error attribution', async () => {
  // Part A: OpenRouter missing -> GPT 6 Luna Fast fails fast with 1008 + OPENROUTER_API_KEY
  {
    let unifiedCalled = false;
    await withBridgeServer({
      getSonioxApiKey: () => 'sk_test_valid',
      getGeminiApiKey: () => '',
      getAnthropicApiKey: () => '',
      getOpenRouterApiKey: () => 'unused',
      connectUnified: async () => {
        unifiedCalled = true;
        return createMockController('unexpected').controller;
      },
    }, async (port) => {
      const res = await openForClose(port, 'liveModel=gpt-6-luna-fast');
      assert.equal(res.code, 1008);
      assert.equal(res.messages[0]?.fatal, true);
      const err = errorText(res.messages[0]?.error);
      assert.match(err, /OPENROUTER_API_KEY/);
      assert.doesNotMatch(err, /SONIOX_API_KEY|GEMINI_API_KEY|ANTHROPIC_API_KEY/);
      assert.equal(unifiedCalled, false);
    });
  }

  // Part B: OpenRouter-only LLM server connects, downgrades Gemini TTS, and upgrades Gathering
  {
    const connected: Array<{ liveModel: string; liveTts: string }> = [];
    await withBridgeServer({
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
    }, async (port) => {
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
    });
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
      const frames = await collectWsFrames(port, 'liveModel=gpt-6-luna-fast&direction=auto&turnMode=auto', {
        onFrame: (parsed, ws, frames) => {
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
          if (frames.filter((f) => f.type === 'error').length === 4) {
            ws.close(1000);
          }
        },
      });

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
  let capturedBinaryAudio: boolean | undefined;
  const receivedFrames: Buffer[] = [];

  await withBridgeServer({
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
  }, async (port) => {
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/ws/live-translate?liveModel=soniox_gemini_polish&binaryAudio=1`
    );
    const ready = await new Promise<Record<string, unknown>>((resolve, reject) => {
      ws.on('message', (raw) => {
        const parsed = parseWsJson(raw);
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
  });
});

test('liveBridge propagates late sessionInit received after bridge connect into active bridge hooks', async () => {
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


  await withBridgeServer({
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
  }, async (port) => {
    const collected: Array<Record<string, unknown>> = [];
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/ws/live-translate?liveModel=soniox_gemini_polish&direction=auto&turnMode=auto`
      );
      ws.on('error', reject);
      ws.on('message', (raw) => {
        const parsed = parseWsJson(raw);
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
  });
});

test('liveBridge negotiates binaryTts=1, echoes ready.binaryTts, and delivers KPT1 binary frames with JSON fallback for invalid chunks', async () => {
  let triggerAudio: (() => void) | null = null;

  await withBridgeServer({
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
  }, async (port) => {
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
        const parsed = parseWsJson(raw);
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
  });
});

test('liveBridge legacy clients without binaryTts=1 omit ready.binaryTts and receive JSON audio frames', async () => {
  let triggerAudio: (() => void) | null = null;

  await withBridgeServer({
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
  }, async (port) => {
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
        const parsed = parseWsJson(raw);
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
  });
});


test('liveBridge manual turnMode with binaryAudio=1 forwards binary audio into protocol guard so activityEnd triggers trailing silence and activityEnd without empty turnComplete', async () => {
  const events: string[] = [];
  const receivedBinaryFrames: Buffer[] = [];
  const serverFrames: Array<Record<string, unknown>> = [];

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

  await withBridgeServer({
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
  }, async (port) => {
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/ws/live-translate?liveModel=soniox_gemini_polish&direction=auto&turnMode=manual&binaryAudio=1`
    );
    let ready = false;
    ws.on('message', (raw, isBinary) => {
      if (isBinary) return;
      const parsed = parseWsJson(raw);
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
  });
});

test('liveBridge parses and sanitizes enVoiceId and thVoiceId query params into session params', async () => {
  const captured: Array<{ enVoiceId?: string; thVoiceId?: string }> = [];
  await withBridgeServer({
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
  }, async (port) => {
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
  });
});

test('liveBridge emits 8-hex ready.sid and treats Auto mode JSON activityEnd as audioStreamEnd', async () => {
  const events: string[] = [];
  await withBridgeServer({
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
  }, async (port) => {
    const { ready, completed } = await new Promise<{
      ready: Record<string, unknown>;
      completed: Promise<void>;
    }>((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/ws/live-translate?turnMode=auto&liveModel=soniox_gemini_polish`
      );
      let readyFrame: Record<string, unknown> | null = null;
      ws.on('message', (raw) => {
        const parsed = parseWsJson(raw);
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
          const parsed = parseWsJson(raw);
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
  });
});

test('liveBridge parses voiceMatch=1 opt-in and defaults voiceAutoMatch=false when absent', async () => {
  const captured: Array<boolean | undefined> = [];
  await withBridgeServer({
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
  }, async (port) => {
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
  });
});


const VALID_WS_HEADERS = [
  'Upgrade: websocket',
  'Connection: Upgrade',
  'Sec-WebSocket-Version: 13',
  'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
];

function rawUpgradeStatus(
  port: number,
  path: string,
  headers: string[]
): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connectTcp({ host: '127.0.0.1', port }, () => {
      socket.write(
        [
          `GET ${path} HTTP/1.1`,
          `Host: 127.0.0.1:${port}`,
          ...headers,
          '',
          '',
        ].join('\r\n')
      );
    });
    let data = '';
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(data.split('\r\n')[0] ?? '');
    };
    socket.on('data', (chunk) => {
      data += chunk.toString('utf8');
      if (data.includes('\r\n')) finish();
    });
    socket.on('close', finish);
    socket.on('error', (err) => {
      if (settled) return;
      if (data) {
        finish();
        return;
      }
      settled = true;
      reject(err);
    });
    socket.setTimeout(2_000, finish);
  });
}

function expectWsUpgradeHttpStatus(
  url: string,
  headers?: Record<string, string>
): Promise<number> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const ws = new WebSocket(url, headers ? { headers } : undefined);
    ws.on('open', () => {
      if (settled) return;
      settled = true;
      ws.close();
      reject(new Error('Expected upgrade rejection but socket opened'));
    });
    ws.on('unexpected-response', (_req, res) => {
      res.resume();
      if (settled) return;
      settled = true;
      const status = res.statusCode ?? 0;
      try {
        ws.terminate();
      } catch {
        // ignore
      }
      resolve(status);
    });
    ws.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

function rawUpgradeSocket(port: number, path: string): Promise<{
  socket: Socket;
  getText: () => string;
  closed: Promise<void>;
}> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
      },
    });
    req.on('upgrade', (_res, socket, head) => {
      let text = head.toString('utf8');
      socket.on('data', (chunk: Buffer) => {
        text += chunk.toString('utf8');
      });
      const closed = new Promise<void>((resolveClose) => {
        socket.on('close', () => resolveClose());
        socket.on('error', () => resolveClose());
      });
      resolve({
        socket,
        getText: () => text,
        closed,
      });
    });
    req.on('error', reject);
    req.end();
  });
}

function waitForRawReady(
  raw: { socket: Socket; getText: () => string }
): Promise<void> {
  return new Promise((resolve, reject) => {
    const check = () => {
      if (raw.getText().includes('"type":"ready"')) {
        cleanup();
        resolve();
      }
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for raw WS ready frame'));
    }, 2_000);
    const cleanup = () => {
      clearTimeout(timer);
      raw.socket.off('data', check);
    };
    raw.socket.on('data', check);
    check();
  });
}

function waitForWsReady(ws: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    const onMessage = (raw: WebSocket.RawData) => {
      try {
        const parsed = parseWsJson<{ type?: string }>(raw);
        if (parsed.type === 'ready') {
          ws.off('message', onMessage);
          resolve();
        }
      } catch {
        // ignore non-JSON frames
      }
    };
    ws.on('message', onMessage);
    ws.once('error', reject);
  });
}

function waitForWsClose(
  ws: WebSocket
): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) => {
    ws.once('close', (code, reason) =>
      resolve({ code, reason: reason.toString('utf8') })
    );
  });
}

test('liveBridge rejects invalid upgrade path, headers, auth, and origin before opening a session', async () => {
  let unifiedCalls = 0;
  await withBridgeServer({
    getSonioxApiKey: () => 'sk_test_valid',
    getGeminiApiKey: () => 'gm_test_valid',
    verifyAuth: (req) => req.headers['x-ws-auth'] === 'ok',
    connectUnified: async () => {
      unifiedCalls += 1;
      return createMockController('gemini-4-helium').controller;
    },
  }, async (port) => {
    const path = '/ws/live-translate?liveModel=gemini-4-helium';
    assert.equal(
      await rawUpgradeStatus(port, '/not-live', VALID_WS_HEADERS),
      'HTTP/1.1 404 Not Found'
    );
    assert.equal(
      await rawUpgradeStatus(
        port,
        path,
        VALID_WS_HEADERS.filter((h) => !h.startsWith('Sec-WebSocket-Key'))
      ),
      'HTTP/1.1 400 Bad Request'
    );
    assert.equal(
      await rawUpgradeStatus(
        port,
        path,
        VALID_WS_HEADERS.map((h) =>
          h.startsWith('Upgrade:') ? 'Upgrade: h2c' : h
        ).concat('X-Ws-Auth: ok')
      ),
      'HTTP/1.1 400 Bad Request'
    );
    assert.equal(
      await rawUpgradeStatus(
        port,
        path,
        VALID_WS_HEADERS.map((h) =>
          h.startsWith('Sec-WebSocket-Version:')
            ? 'Sec-WebSocket-Version: 12'
            : h
        ).concat('X-Ws-Auth: ok')
      ),
      'HTTP/1.1 426 Upgrade Required'
    );
    assert.equal(
      await rawUpgradeStatus(
        port,
        path,
        VALID_WS_HEADERS.map((h) =>
          h.startsWith('Sec-WebSocket-Key:')
            ? 'Sec-WebSocket-Key: short'
            : h
        ).concat('X-Ws-Auth: ok')
      ),
      'HTTP/1.1 400 Bad Request'
    );
    assert.equal(
      await rawUpgradeStatus(
        port,
        path,
        [...VALID_WS_HEADERS, 'Content-Type: text/plain', 'X-Ws-Auth: ok']
      ),
      'HTTP/1.1 415 Unsupported Media Type'
    );
    assert.equal(
      await rawUpgradeStatus(port, path, VALID_WS_HEADERS),
      'HTTP/1.1 401 Unauthorized'
    );
    assert.equal(
      await rawUpgradeStatus(port, path, [
        ...VALID_WS_HEADERS,
        'X-Ws-Auth: ok',
        'Origin: https://evil.example',
      ]),
      'HTTP/1.1 403 Forbidden'
    );
    assert.equal(
      await rawUpgradeStatus(port, path, [
        ...VALID_WS_HEADERS,
        'X-Ws-Auth: ok',
        'Origin: not a url',
      ]),
      'HTTP/1.1 403 Forbidden'
    );
    assert.match(
      await rawUpgradeStatus(port, path, [
        ...VALID_WS_HEADERS,
        'X-Ws-Auth: ok',
        `Origin: http://127.0.0.1:${port}`,
      ]),
      /^HTTP\/1\.1 101/
    );
    await waitForCondition(
      () => unifiedCalls >= 1,
      1_500,
      'accepted upgrade opened unified session'
    );
  });
});

test('liveBridge enforces per-IP 429 and global 503 WebSocket connection limits', async () => {
  const server = http.createServer();
  const cleanup = attachLiveTranslateWebSocket(server, {
    getSonioxApiKey: () => 'sk_test_valid',
    getGeminiApiKey: () => 'gm_test_valid',
    connectUnified: async () =>
      createMockController('gemini-4-helium').controller,
  });
  const port = await listenEphemeral(server);
  const clients: WebSocket[] = [];
  const openClient = (ip: string): Promise<WebSocket> =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/ws/live-translate?liveModel=gemini-4-helium`,
        { headers: { 'x-forwarded-for': ip } }
      );
      const timer = setTimeout(() => {
        ws.terminate();
        reject(new Error(`Timed out opening WS for ${ip}`));
      }, 5_000);
      ws.once('open', () => {
        clearTimeout(timer);
        clients.push(ws);
        resolve(ws);
      });
      ws.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  try {
    for (let i = 0; i < 8; i += 1) {
      await openClient('10.20.0.1');
    }
    const perIpStatus = await expectWsUpgradeHttpStatus(
      `ws://127.0.0.1:${port}/ws/live-translate?liveModel=gemini-4-helium`,
      { 'x-forwarded-for': '10.20.0.1' }
    );
    assert.equal(perIpStatus, 429);

    const remaining = 100 - clients.length;
    await Promise.all(
      Array.from({ length: remaining }, (_, index) => {
        const group = Math.floor(index / 8) + 2;
        return openClient(`10.20.${group}.1`);
      })
    );
    assert.equal(clients.length, 100);
    const globalStatus = await expectWsUpgradeHttpStatus(
      `ws://127.0.0.1:${port}/ws/live-translate?liveModel=gemini-4-helium`,
      { 'x-forwarded-for': '10.99.99.99' }
    );
    assert.equal(globalStatus, 503);
  } finally {
    for (const ws of clients) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    cleanup();
    await closeServer(server);
  }
});

test('liveBridge cleanup closes connected clients with 1001 and is idempotent', async () => {
  const server = http.createServer();
  const mock = createMockController('gemini-4-helium');
  const cleanup = attachLiveTranslateWebSocket(server, {
    getSonioxApiKey: () => 'sk_test_valid',
    getGeminiApiKey: () => 'gm_test_valid',
    connectUnified: async () => mock.controller,
  });
  const port = await listenEphemeral(server);
  try {
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/ws/live-translate?liveModel=gemini-4-helium`
    );
    const ready = waitForWsReady(ws);
    const closed = waitForWsClose(ws);
    await ready;
    cleanup();
    assert.deepEqual(await closed, { code: 1001, reason: 'Server restarting' });
    await waitForCondition(
      () => mock.events.includes('close'),
      1_000,
      'bridge close on cleanup'
    );
    assert.doesNotThrow(() => cleanup());
  } finally {
    cleanup();
    await closeServer(server);
  }
});

test('liveBridge relays guardrail_event frames and client playbackState/playback_progress frames', async () => {
  const guardrailHandlers: Array<(event: LiveGuardrailEvent) => void> = [];
  const playbackStates: unknown[] = [];
  const playbackProgresses: unknown[] = [];
  await withBridgeServer({
    getSonioxApiKey: () => 'sk_test_valid',
    getGeminiApiKey: () => 'gm_test_valid',
    connectUnified: async (opts) => {
      if (opts.onGuardrailEvent) guardrailHandlers.push(opts.onGuardrailEvent);
      const base = createMockController('gemini-4-helium');
      return {
        ...base.controller,
        onPlaybackState: (event) => playbackStates.push(event),
        onPlaybackProgress: (event) => playbackProgresses.push(event),
      };
    },
  }, async (port) => {
    const frames: Array<Record<string, unknown>> = [];
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/ws/live-translate?liveModel=gemini-4-helium`
    );
    const ready = new Promise<void>((resolve, reject) => {
      ws.on('message', (raw) => {
        const parsed = parseWsJson(raw);
        frames.push(parsed);
        if (parsed.type === 'ready') resolve();
      });
      ws.on('error', reject);
    });
    await ready;
    assert.equal(guardrailHandlers.length, 1);
    guardrailHandlers[0]!({
      turnId: 5,
      targetLang: 'th',
      reason: 'meta_commentary',
      detail: 'interpreter meta',
      action: 'rejected',
      atMs: 1234,
    });
    guardrailHandlers[0]!({ reason: 'echo', action: 'fallback' });
    ws.send(
      JSON.stringify({
        type: 'playbackState',
        state: 'started',
        turnId: 3,
        remainingMs: 1234.6,
        hardwareTailMs: 2500,
        startsInMs: 1700,
      })
    );
    ws.send(
      JSON.stringify({
        type: 'playbackState',
        state: 'ended',
        turnId: 0,
        remainingMs: -5,
        hardwareTailMs: 99999,
      })
    );
    ws.send(JSON.stringify({ type: 'playbackState', state: 'bogus' }));
    ws.send(
      JSON.stringify({
        type: 'playback_progress',
        turnId: 3,
        playedMs: 1500.4,
        durationMs: 999999,
        characterIndex: 5000,
        text: 'hello',
        audioEnded: true,
      })
    );
    ws.send(JSON.stringify({ type: 'playback_progress' }));

    await waitForCondition(
      () =>
        frames.filter((f) => f.type === 'guardrail_event').length === 2 &&
        playbackStates.length === 2 &&
        playbackProgresses.length === 1,
      1_500,
      'relay guardrail/playback events'
    );
    const guardrailFrames = frames.filter(
      (f) => f.type === 'guardrail_event'
    );
    assert.deepEqual(guardrailFrames[0], {
      type: 'guardrail_event',
      reason: 'meta_commentary',
      action: 'rejected',
      turnId: 5,
      targetLang: 'th',
      detail: 'interpreter meta',
      atMs: 1234,
    });
    assert.deepEqual(guardrailFrames[1]?.reason, 'echo');
    assert.deepEqual(guardrailFrames[1]?.action, 'fallback');
    assert.equal('turnId' in (guardrailFrames[1] ?? {}), false);
    assert.equal('targetLang' in (guardrailFrames[1] ?? {}), false);
    assert.equal('detail' in (guardrailFrames[1] ?? {}), false);
    assert.equal(typeof guardrailFrames[1]?.atMs, 'number');
    assert.deepEqual(playbackStates, [
      {
        state: 'started',
        turnId: 3,
        remainingMs: 1235,
        hardwareTailMs: 1200,
        startsInMs: 1700,
      },
      {
        state: 'ended',
        turnId: undefined,
        remainingMs: 0,
        hardwareTailMs: 1200,
      },
    ]);
    assert.deepEqual(playbackProgresses, [
      {
        turnId: 3,
        playedMs: 1500,
        durationMs: 120000,
        characterIndex: 4000,
        text: 'hello',
        audioEnded: true,
      },
    ]);
    await new Promise<void>((resolve) => {
      ws.once('close', () => resolve());
      ws.close(1000);
    });
  });
});

test('liveBridge ignores malformed JSON frames and binary frames before setup without dropping the session', async () => {
  const server = http.createServer();
  const gate = createDeferredGateQueue();
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };
  const cleanup = attachLiveTranslateWebSocket(server, {
    getSonioxApiKey: () => 'sk_test_valid',
    getGeminiApiKey: () => 'gm_test_valid',
    connectUnified: async () => {
      await gate.wait();
      return createMockController('gemini-4-helium').controller;
    },
  });
  const port = await listenEphemeral(server);
  try {
    const messages: Array<Record<string, unknown>> = [];
    let pongCount = 0;
    let gateReleased = false;
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/ws/live-translate?liveModel=gemini-4-helium&awaitInit=1`
    );
    const done = new Promise<void>((resolve, reject) => {
      ws.on('open', () => {
        ws.send(Buffer.from('KPA1'));
        ws.send(JSON.stringify({ type: 'sessionInit', enSpeakerName: 'Sten' }));
        ws.send(JSON.stringify({ type: 'ping' }));
      });
      ws.on('message', (raw) => {
        const parsed = parseWsJson(raw);
        messages.push(parsed);
        if (parsed.type === 'pong') {
          pongCount += 1;
          if (!gateReleased) {
            gateReleased = true;
            gate.release();
          } else if (pongCount >= 2) {
            resolve();
          }
        }
        if (parsed.type === 'ready') {
          ws.send('{bad json');
          ws.send('null');
          ws.send('[]');
          ws.send('"string"');
          ws.send('42');
          ws.send(Buffer.from('BADBINARY'));
          ws.send(JSON.stringify({ type: 'ping' }));
        }
      });
      ws.on('close', () => resolve());
      ws.on('error', reject);
    });
    await done;
    assert.ok(messages.some((m) => m.type === 'ready'));
    assert.ok(pongCount >= 2);
    assert.ok(
      warnings.some((line) =>
        /Dropped binary audio frame \(setup not complete\)/.test(line)
      ),
      `Expected setup-not-complete binary rejection log, got: ${warnings.join(' | ')}`
    );
    assert.ok(
      warnings.some((line) => /Ignored client frame error/.test(line)),
      `Expected malformed JSON warning, got: ${warnings.join(' | ')}`
    );
    ws.close(1000);
  } finally {
    console.warn = originalWarn;
    cleanup();
    await closeServer(server);
  }
});

test('liveBridge forwards valid binary audio frames and rejects malformed ones after negotiation', async () => {
  const server = http.createServer();
  const accepted: Buffer[] = [];
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };
  const cleanup = attachLiveTranslateWebSocket(server, {
    getSonioxApiKey: () => 'sk_test_valid',
    getGeminiApiKey: () => 'gm_test_valid',
    connectUnified: async () => {
      const base = createMockController('gemini-4-helium').controller;
      return {
        ...base,
        binaryAudio: true,
        sendBinaryAudioFrame: (frame) => {
          const buffer = Buffer.isBuffer(frame)
            ? frame
            : Array.isArray(frame)
              ? Buffer.concat(frame)
              : Buffer.from(frame as ArrayBuffer);
          if (buffer.toString('ascii') !== 'KPA1') {
            return { accepted: false, reason: 'invalid_magic' };
          }
          accepted.push(buffer);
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
      `ws://127.0.0.1:${port}/ws/live-translate?liveModel=gemini-4-helium&binaryAudio=1`
    );
    const done = new Promise<void>((resolve, reject) => {
      ws.on('message', (raw) => {
        const parsed = parseWsJson<{ type?: string }>(raw);
        if (parsed.type === 'ready') {
          ws.send(Buffer.from('NOPE'));
          ws.send(Buffer.from('KPA1'));
        }
      });
      ws.on('error', reject);
      const check = setInterval(() => {
        if (accepted.length > 0) {
          clearInterval(check);
          resolve();
        }
      }, 10);
      ws.on('close', () => {
        clearInterval(check);
        resolve();
      });
    });
    await done;
    assert.equal(accepted.length, 1);
    assert.equal(accepted[0]?.toString('ascii'), 'KPA1');
    assert.ok(
      warnings.some((line) =>
        /Dropped binary audio frame \(invalid_magic\)/.test(line)
      ),
      `Expected invalid binary warning, got: ${warnings.join(' | ')}`
    );
    ws.close(1000);
  } finally {
    console.warn = originalWarn;
    cleanup();
    await closeServer(server);
  }
});

test('liveBridge emits throttled queue_busy health frame on rate_limited binary audio drops', async () => {
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };
  let rejectedBinaryFrames = 0;
  try {
    await withBridgeServer({
      getSonioxApiKey: () => 'sk_test_valid',
      getGeminiApiKey: () => 'gm_test_valid',
      connectUnified: async () => {
        const base = createMockController('gemini-4-helium').controller;
        return {
          ...base,
          binaryAudio: true,
          sendBinaryAudioFrame: () => {
            rejectedBinaryFrames += 1;
            return {
              accepted: false,
              reason: 'rate_limited',
              retryAfterMs: 250,
            };
          },
        };
      },
    }, async (port) => {
      const frames = await collectWsFrames(
        port,
        'liveModel=gemini-4-helium&binaryAudio=1',
        {
          onFrame: (parsed, ws) => {
            if (parsed.type === 'ready') {
              ws.send(Buffer.from('KPA1'));
              ws.send(Buffer.from('KPA1'));
              ws.send(Buffer.from('KPA1'));
              ws.send(JSON.stringify({ type: 'ping' }));
            }
            if (parsed.type === 'pong') {
              ws.close(1000);
            }
          },
        }
      );

      const queueBusyFrames = frames.filter(
        (f) => f.type === 'health' && f.code === 'queue_busy'
      );
      assert.equal(rejectedBinaryFrames, 3);
      assert.equal(
        queueBusyFrames.length,
        1,
        'Expected throttled single queue_busy health frame across burst'
      );
      assert.deepEqual(queueBusyFrames[0], {
        type: 'health',
        code: 'queue_busy',
        severity: 'warn',
        message:
          'Audio burst exceeded live rate limit — resynchronizing stream.',
        detail: 'binaryAudio=rate_limited',
      });
      assert.ok(
        warnings.some((line) =>
          /Dropped binary audio frame \(rate_limited\)/.test(line)
        ),
        `Expected rate_limited warning, got: ${warnings.join(' | ')}`
      );
    });
  } finally {
    console.warn = originalWarn;
  }
});

test('liveBridge buffers pre-ready controls with 64 cap, merges gathering speaker updates with 32 key cap, and applies last pre-ready devConfig', async () => {
  const gate = createDeferredGateQueue();
  const tones: string[] = [];
  const gathering: Array<Record<string, unknown>> = [];
  const devUpdates: Array<Record<string, unknown>> = [];
  await withBridgeServer({
    getSonioxApiKey: () => 'sk_test_valid',
    getGeminiApiKey: () => 'gm_test_valid',
    connectUnified: async () => {
      await gate.wait();
      const base = createMockController('gemini-4-helium').controller;
      return {
        ...base,
        onToneUpdate: (tone) => {
          tones.push(tone);
        },
        updateGatheringSpeaker: (update) => {
          gathering.push(update as unknown as Record<string, unknown>);
        },
        updateDevConfig: (overrides) => {
          devUpdates.push(overrides);
          return { appliedDevConfig: overrides, pendingRestartKeys: [] };
        },
      };
    },
  }, async (port) => {
    const frames: Array<Record<string, unknown>> = [];
    let gateReleased = false;
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/ws/live-translate?liveModel=gemini-4-helium&direction=auto&awaitInit=1`
    );
    const done = new Promise<void>((resolve, reject) => {
      ws.on('open', () => {
        ws.send(JSON.stringify({ type: 'sessionInit', enSpeakerName: 'Sten' }));
        for (let i = 0; i < 70; i += 1) {
          ws.send(JSON.stringify({ type: 'toneUpdate', tone: 'polite' }));
        }
        ws.send(
          JSON.stringify({
            type: 'gatheringSpeakerUpdate',
            speakerId: 's1',
            customName: 'Alice',
          })
        );
        ws.send(
          JSON.stringify({
            type: 'gatheringSpeakerUpdate',
            speakerId: 's1',
            gender: 'female',
          })
        );
        ws.send(
          JSON.stringify({
            type: 'gatheringSpeakerUpdate',
            speakerId: 's1',
            customName: 'Alicia',
          })
        );
        for (let i = 2; i <= 35; i += 1) {
          ws.send(
            JSON.stringify({
              type: 'gatheringSpeakerUpdate',
              speakerId: `s${i}`,
              customName: `Name${i}`,
            })
          );
        }
        ws.send(
          JSON.stringify({
            type: 'devConfigUpdate',
            devConfig: { maxContextTurns: 2 },
          })
        );
        ws.send(
          JSON.stringify({
            type: 'devConfigUpdate',
            devConfig: { maxContextTurns: 4, echoGuardEnabled: false },
          })
        );
        ws.send(JSON.stringify({ type: 'ping' }));
      });
      ws.on('message', (raw) => {
        const parsed = parseWsJson(raw);
        frames.push(parsed);
        if (parsed.type === 'pong' && !gateReleased) {
          gateReleased = true;
          gate.release();
        }
        if (parsed.type === 'devConfigAck') resolve();
      });
      ws.on('close', () => resolve());
      ws.on('error', reject);
    });
    await done;
    await waitForCondition(
      () => tones.length > 0 && gathering.length > 0 && devUpdates.length > 0,
      1_500,
      'pre-ready buffered updates applied'
    );
    assert.equal(tones.length, 64, 'pre-ready control cap is 64 frames');
    assert.equal(tones.every((tone) => tone === 'polite'), true);
    assert.equal(gathering.length, 32, 'gathering speaker buffer caps at 32 keys');
    assert.deepEqual(gathering[0], {
      speakerId: 's1',
      customName: 'Alicia',
      gender: 'female',
    });
    assert.equal(
      gathering.some((entry) => entry.speakerId === 's33'),
      false
    );
    assert.deepEqual(devUpdates, [
      { maxContextTurns: 4, echoGuardEnabled: false },
    ]);
    const ack = frames.find((f) => f.type === 'devConfigAck');
    assert.deepEqual(ack, {
      type: 'devConfigAck',
      appliedDevConfig: { maxContextTurns: 4, echoGuardEnabled: false },
      pendingRestartKeys: [],
    });
    ws.close(1000);
  });
});

test('liveBridge setup failure while client is open closes with explicit 1011/1008 and logs upstream cause', async () => {
  const cases: Array<{ thrown: string; expectedCode: number }> = [
    {
      thrown: 'gemini_live_translate handshake failed: upstream websocket 503',
      expectedCode: 1011,
    },
    {
      thrown:
        'Translation service is not configured on this server (missing GEMINI_API_KEY).',
      expectedCode: 1008,
    },
  ];
  const errorLogs: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    errorLogs.push(args.map(String).join(' '));
  };
  try {
    for (const entry of cases) {
      errorLogs.length = 0;
      await withBridgeServer({
        getSonioxApiKey: () => 'sk_test_valid',
        getGeminiApiKey: () => 'gm_test_valid',
        connectUnified: async () => {
          throw new Error(entry.thrown);
        },
      }, async (port) => {
        const res = await openForClose(port, 'liveModel=gemini-4-helium');
        assert.equal(res.code, entry.expectedCode);
        assert.equal(res.messages.length, 1);
        assert.equal(res.messages[0]?.type, 'error');
        assert.ok(
          errorLogs.some(
            (line) =>
              line.includes('Session setup failed') &&
              line.includes(entry.thrown)
          ),
          `Expected setup failure error log with upstream cause, got: ${errorLogs.join(' | ')}`
        );
      });
    }
  } finally {
    console.error = originalError;
  }
});

test('liveBridge suppresses Session setup failed error log when client disconnects mid-setup', async () => {
  const errorLogs: string[] = [];
  const infoLogs: string[] = [];
  const originalError = console.error;
  const originalInfo = console.info;
  console.error = (...args: unknown[]) => {
    errorLogs.push(args.map(String).join(' '));
  };
  console.info = (...args: unknown[]) => {
    infoLogs.push(args.map(String).join(' '));
  };

  let rejectSetup: ((err: Error) => void) | null = null;
  let markConnectStarted: (() => void) | null = null;
  const connectStarted = new Promise<void>((resolve) => {
    markConnectStarted = resolve;
  });

  try {
    await withBridgeServer({
      getSonioxApiKey: () => 'sk_test_valid',
      getGeminiApiKey: () => 'gm_test_valid',
      connectUnified: async () => {
        markConnectStarted?.();
        return await new Promise<never>((_resolve, reject) => {
          rejectSetup = reject;
        });
      },
    }, async (port) => {
      const ws = new WebSocket(
        liveWsUrl(port, 'liveModel=gemini-4-helium')
      );
      const closed = waitForWsClose(ws);
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
      });
      await connectStarted;
      ws.close(1000);
      await closed;
      await new Promise((resolve) => setTimeout(resolve, 25));
      rejectSetup?.(new Error('gemini_live_translate aborted mid-handshake'));
      await waitForCondition(
        () => infoLogs.some((line) => line.includes('Session setup aborted')),
        1_000,
        'client-disconnected setup abort log'
      );
      assert.equal(
        errorLogs.some((line) => line.includes('Session setup failed')),
        false,
        `Expected no Session setup failed error log, got: ${errorLogs.join(' | ')}`
      );
    });
  } finally {
    console.error = originalError;
    console.info = originalInfo;
  }
});

test('liveBridge setup catch maps runtime rate-limit, timeout, and generic errors into error frames', async () => {
  const cases: Array<{
    thrown: string;
    expectedMessage: RegExp;
    expectedFatal: boolean | undefined;
  }> = [
    {
      thrown: '429 rate_limit_error',
      expectedMessage: /rate limit reached/i,
      expectedFatal: undefined,
    },
    {
      thrown: 'connection timed out',
      expectedMessage: /timed out/i,
      expectedFatal: undefined,
    },
    {
      thrown: 'unexpected provider failure',
      expectedMessage: /Could not connect to live voice service/i,
      expectedFatal: undefined,
    },
    {
      thrown:
        'Translation service is not configured on this server (missing GEMINI_API_KEY).',
      expectedMessage: /missing GEMINI_API_KEY/,
      expectedFatal: true,
    },
  ];
  const originalError = console.error;
  console.error = () => {};
  try {
    for (const entry of cases) {
      await withBridgeServer({
        getSonioxApiKey: () => 'sk_test_valid',
        getGeminiApiKey: () => 'gm_test_valid',
        connectUnified: async () => {
          throw new Error(entry.thrown);
        },
      }, async (port) => {
        const res = await openForClose(port, 'liveModel=gemini-4-helium');
        assert.equal(res.messages.length, 1);
        assert.equal(res.messages[0]?.type, 'error');
        assert.match(errorText(res.messages[0]?.error), entry.expectedMessage);
        assert.equal(res.messages[0]?.fatal, entry.expectedFatal);
      });
    }
  } finally {
    console.error = originalError;
  }
});


function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for ${label}`));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

test('liveBridge closes idle sessions after 15 minutes with mode-specific error and 1000 close', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 50_000_000 });
  const cases: Array<{ query: string; expectedError: string }> = [
    {
      query: 'liveModel=gemini-4-helium&turnMode=auto',
      expectedError:
        'Auto Live paused after 15 minutes of silence. Tap Live to resume.',
    },
    {
      query: 'liveModel=gemini-4-helium&turnMode=manual',
      expectedError: 'Live session paused after 15 minutes of inactivity.',
    },
  ];
  for (const entry of cases) {
    await withBridgeServer({
      getSonioxApiKey: () => 'sk_test_valid',
      getGeminiApiKey: () => 'gm_test_valid',
      connectUnified: async () =>
        createMockController('gemini-4-helium').controller,
    }, async (port) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/ws/live-translate?${entry.query}`
      );
      const frames: Array<Record<string, unknown>> = [];
      ws.on('message', (raw) => {
        frames.push(
          parseWsJson(raw)
        );
      });
      const closed = waitForWsClose(ws);
      await waitForWsReady(ws);
      for (let i = 0; i < 36; i += 1) {
        t.mock.timers.tick(25_000);
        await new Promise((resolve) => setImmediate(resolve));
        await new Promise((resolve) => setTimeout(resolve, 6));
      }
      const closeResult = await withTimeout(closed, 2_000, 'idle close');
      assert.equal(closeResult.code, 1000);
      assert.equal(closeResult.reason, 'Idle timeout');
      const errorFrame = frames.find((frame) => frame.type === 'error');
      assert.ok(errorFrame, 'Expected idle timeout error frame');
      assert.equal(errorFrame.error, entry.expectedError);
      assert.equal(errorFrame.fatal, true);
    });
  }
});

test('liveBridge max-session-age override kills at 60s with mode-specific error text and 1000 close', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 70_000_000 });
  const cases: Array<{
    mode: 'auto' | 'manual';
    envKey: 'AUTO_LIVE_MAX_SESSION_AGE_MS' | 'MANUAL_LIVE_MAX_SESSION_AGE_MS';
    query: string;
    expectedError: string;
  }> = [
    {
      mode: 'auto',
      envKey: 'AUTO_LIVE_MAX_SESSION_AGE_MS',
      query: 'liveModel=gemini-4-helium&turnMode=auto',
      expectedError:
        'Auto Live session reached the 90-minute limit. Tap Live to start a fresh session.',
    },
    {
      mode: 'manual',
      envKey: 'MANUAL_LIVE_MAX_SESSION_AGE_MS',
      query: 'liveModel=gemini-4-helium&turnMode=manual',
      expectedError:
        'Live session reached its time limit. Please tap again to continue.',
    },
  ];
  for (const entry of cases) {
    const previousEnv = process.env[entry.envKey];
    process.env[entry.envKey] = '60000';
    const server = http.createServer();
    const cleanup = attachLiveTranslateWebSocket(server, {
      getSonioxApiKey: () => 'sk_test_valid',
      getGeminiApiKey: () => 'gm_test_valid',
      connectUnified: async () =>
        createMockController('gemini-4-helium').controller,
    });
    const port = await listenEphemeral(server);
    try {
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/ws/live-translate?${entry.query}`
      );
      const frames: Array<Record<string, unknown>> = [];
      ws.on('message', (raw) => {
        frames.push(
          parseWsJson(raw)
        );
      });
      const closed = waitForWsClose(ws);
      await waitForWsReady(ws);
      for (let i = 0; i < 3; i += 1) {
        t.mock.timers.tick(25_000);
        await new Promise((resolve) => setImmediate(resolve));
        await new Promise((resolve) => setTimeout(resolve, 6));
      }
      const closeResult = await withTimeout(closed, 2_000, 'max-age close');
      assert.equal(closeResult.code, 1000);
      assert.equal(closeResult.reason, 'Max session age');
      const errorFrame = frames.find((frame) => frame.type === 'error');
      assert.ok(errorFrame, 'Expected max-age error frame');
      assert.equal(errorFrame.error, entry.expectedError);
      assert.equal(errorFrame.fatal, true);
    } finally {
      if (previousEnv === undefined) {
        delete process.env[entry.envKey];
      } else {
        process.env[entry.envKey] = previousEnv;
      }
      cleanup();
      await closeServer(server);
    }
  }
});

test('liveBridge terminates clients after two unanswered keepalive pings (50s) with no error frame', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 60_000_000 });
  const mock = createMockController('gemini-4-helium');
  await withBridgeServer({
    getSonioxApiKey: () => 'sk_test_valid',
    getGeminiApiKey: () => 'gm_test_valid',
    connectUnified: async () => mock.controller,
  }, async (port) => {
    const raw = await rawUpgradeSocket(
      port,
      '/ws/live-translate?liveModel=gemini-4-helium'
    );
    await waitForRawReady(raw);
    t.mock.timers.tick(25_000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(mock.events.includes('close'), false);
    t.mock.timers.tick(25_000);
    await withTimeout(raw.closed, 2_000, 'missed-pong terminate');
    await waitForCondition(
      () => mock.events.includes('close'),
      1_000,
      'bridge close on missed pong'
    );
    assert.equal(
      raw.getText().includes('"type":"error"'),
      false,
      'missed-pong terminate must not send an error frame'
    );
    raw.socket.destroy();
  });
});

test('liveBridge validates clientInstanceId and supersedes a prior socket with superseded closeOrigin', async () => {
  assert.equal(parseClientInstanceId('  abcdefgh  '), 'abcdefgh');
  assert.equal(parseClientInstanceId('abc.def-g_1'), 'abc.def-g_1');
  assert.equal(parseClientInstanceId('short'), undefined);
  assert.equal(parseClientInstanceId('abc defgh'), undefined);
  assert.equal(parseClientInstanceId('a'.repeat(65)), undefined);
  assert.equal(parseClientInstanceId(null), undefined);

  const telemetryLines: string[] = [];
  const origInfo = console.info;
  const prevTelemetry = process.env.KHUU_TELEMETRY_LOGS;
  process.env.KHUU_TELEMETRY_LOGS = '1';
  console.info = (...args: unknown[]) => {
    const line = args.map(String).join(' ');
    if (line.startsWith('[KhuuTelemetry] ')) telemetryLines.push(line);
  };
  const server = http.createServer();
  const cleanup = attachLiveTranslateWebSocket(server, {
    getSonioxApiKey: () => 'sk_test_valid',
    getGeminiApiKey: () => 'gm_test_valid',
    connectUnified: async () =>
      createMockController('gemini-4-helium').controller,
  });
  const port = await listenEphemeral(server);
  try {
    const instanceId = 'instance-12345678';
    const oldWs = new WebSocket(
      liveWsUrl(port, `liveModel=gemini-4-helium&clientInstanceId=${instanceId}`)
    );
    const oldFrames: Array<Record<string, unknown>> = [];
    oldWs.on('message', (raw) => oldFrames.push(parseWsJson(raw)));
    await waitForWsReady(oldWs);
    const oldReadySid = oldFrames.find((frame) => frame.type === 'ready')?.sid;
    const oldSid = typeof oldReadySid === 'string' ? oldReadySid : '';
    assert.match(oldSid, /^[0-9a-f]{8}$/);
    const oldClosed = waitForWsClose(oldWs);

    const newWs = new WebSocket(
      liveWsUrl(port, `liveModel=gemini-4-helium&clientInstanceId=${instanceId}`)
    );
    await waitForWsReady(newWs);
    const closeResult = await oldClosed;
    assert.equal(closeResult.code, 1000);
    assert.equal(closeResult.reason, 'superseded_by_reconnect');
    assert.equal(newWs.readyState, WebSocket.OPEN);

    await waitForCondition(
      () =>
        telemetryLines.some((line) => {
          try {
            const event = JSON.parse(
              line.slice('[KhuuTelemetry] '.length)
            ) as Record<string, unknown>;
            return (
              event.event === 'session_end' &&
              event.sid === oldSid &&
              event.closeOrigin === 'superseded'
            );
          } catch {
            return false;
          }
        }),
      1_500,
      'superseded session_end telemetry'
    );

    // Invalid clientInstanceId is ignored cleanly (connections coexist).
    const invalidA = new WebSocket(
      liveWsUrl(port, 'liveModel=gemini-4-helium&clientInstanceId=bad%20id')
    );
    const invalidB = new WebSocket(
      liveWsUrl(port, 'liveModel=gemini-4-helium&clientInstanceId=bad%20id')
    );
    await Promise.all([waitForWsReady(invalidA), waitForWsReady(invalidB)]);
    assert.equal(invalidA.readyState, WebSocket.OPEN);
    assert.equal(invalidB.readyState, WebSocket.OPEN);
    invalidA.close(1000);
    invalidB.close(1000);
    await new Promise<void>((resolve) => {
      newWs.once('close', () => resolve());
      newWs.close(1000);
    });
  } finally {
    console.info = origInfo;
    if (prevTelemetry === undefined) delete process.env.KHUU_TELEMETRY_LOGS;
    else process.env.KHUU_TELEMETRY_LOGS = prevTelemetry;
    cleanup();
    await closeServer(server);
  }
});

test('liveBridge session_end telemetry reports inbound audio counters and closeOrigin for JSON and binary frames', async () => {
  const telemetryLines: string[] = [];
  const origInfo = console.info;
  const prevTelemetry = process.env.KHUU_TELEMETRY_LOGS;
  process.env.KHUU_TELEMETRY_LOGS = '1';
  console.info = (...args: unknown[]) => {
    const line = args.map(String).join(' ');
    if (line.startsWith('[KhuuTelemetry] ')) telemetryLines.push(line);
  };
  const server = http.createServer();
  const receivedAudioBase64: string[] = [];
  const cleanup = attachLiveTranslateWebSocket(server, {
    getSonioxApiKey: () => 'sk_test_valid',
    getGeminiApiKey: () => 'gm_test_valid',
    connectUnified: async (opts) => {
      const base = createMockController('gemini-4-helium').controller;
      return {
        ...base,
        binaryAudio: opts.binaryAudio === true,
        sendAudioBase64: (b64: string) => {
          receivedAudioBase64.push(b64);
        },
        sendAudioPcm16: () => {},
        sendBinaryAudioFrame: (frame) => {
          const buf = Buffer.isBuffer(frame)
            ? frame
            : Array.isArray(frame)
              ? Buffer.concat(frame)
              : Buffer.from(frame as ArrayBuffer);
          return {
            accepted: true,
            payloadBytes: Math.max(0, buf.length - LIVE_BINARY_AUDIO_HEADER_BYTES),
            sampleRate: 16_000,
            sequence: 1,
          };
        },
      };
    },
  });
  const port = await listenEphemeral(server);
  try {
    const ws = new WebSocket(
      liveWsUrl(
        port,
        'liveModel=gemini-4-helium&binaryAudio=1&binaryTts=0'
      )
    );
    const frames: Array<Record<string, unknown>> = [];
    ws.on('message', (raw) => frames.push(parseWsJson(raw)));
    await waitForWsReady(ws);
    const readySidValue = frames.find((f) => f.type === 'ready')?.sid;
    const sid = typeof readySidValue === 'string' ? readySidValue : '';
    assert.match(sid, /^[0-9a-f]{8}$/);

    const silentPcm = Buffer.alloc(320, 0);
    const loudPcm = Buffer.alloc(320, 0);
    for (let i = 0; i + 1 < loudPcm.length; i += 2) {
      loudPcm.writeInt16LE(12_000, i);
    }
    ws.send(
      JSON.stringify({
        type: 'audio',
        audio: silentPcm.toString('base64'),
      })
    );
    ws.send(
      JSON.stringify({
        type: 'audio',
        audio: loudPcm.toString('base64'),
      })
    );
    const header = Buffer.alloc(LIVE_BINARY_AUDIO_HEADER_BYTES);
    header.write(LIVE_BINARY_AUDIO_MAGIC, 0, 'ascii');
    header[4] = LIVE_BINARY_AUDIO_VERSION;
    header[5] = LIVE_BINARY_AUDIO_TYPE_PCM16LE;
    header.writeUInt16LE(0, 6);
    header.writeUInt32LE(16_000, 8);
    header.writeUInt32LE(1, 12);
    header.writeUInt32LE(loudPcm.length, 16);
    ws.send(Buffer.concat([header, loudPcm]));

    await waitForCondition(
      () => receivedAudioBase64.length === 2,
      1_500,
      'JSON audio forwarded'
    );
    await new Promise<void>((resolve) => {
      ws.once('close', () => resolve());
      ws.close(1000);
    });
    await waitForCondition(
      () =>
        telemetryLines.some((line) => {
          try {
            const event = JSON.parse(
              line.slice('[KhuuTelemetry] '.length)
            ) as Record<string, unknown>;
            return event.event === 'session_end' && event.sid === sid;
          } catch {
            return false;
          }
        }),
      1_500,
      'session_end audio counters telemetry'
    );
    const sessionEnd = telemetryLines
      .map((line) =>
        JSON.parse(line.slice('[KhuuTelemetry] '.length)) as Record<
          string,
          unknown
        >
      )
      .find((event) => event.event === 'session_end' && event.sid === sid)!;
    assert.equal(sessionEnd.rxAudioFrames, 3);
    assert.equal(sessionEnd.rxNonSilentFrames, 2);
    assert.equal(sessionEnd.rxAudioBytes, 960);
    assert.equal(sessionEnd.closeOrigin, 'client');
  } finally {
    console.info = origInfo;
    if (prevTelemetry === undefined) delete process.env.KHUU_TELEMETRY_LOGS;
    else process.env.KHUU_TELEMETRY_LOGS = prevTelemetry;
    cleanup();
    await closeServer(server);
  }
});

test('liveBridge emits concise zero-PII rate-limited stdout logs for guardrail_event and asr_stall', async () => {
  const infoLogs: string[] = [];
  const origInfo = console.info;
  console.info = (...args: unknown[]) => {
    infoLogs.push(args.map(String).join(' '));
  };
  let capturedOpts: ConnectUnifiedLiveBridgeOptions | null = null;
  try {
    await withBridgeServer(
      {
        getSonioxApiKey: () => 'sk_test_valid',
        getGeminiApiKey: () => 'gm_test_valid',
        connectUnified: async (opts) => {
          capturedOpts = opts;
          return createMockController('gemini-4-helium').controller;
        },
      },
      async (port) => {
        const ws = new WebSocket(liveWsUrl(port, 'liveModel=gemini-4-helium'));
        await waitForWsReady(ws);
        capturedOpts?.onGuardrailEvent?.({
          turnId: 4,
          reason: 'meta_commentary',
          detail: 'DO_NOT_LOG_THIS_TRANSCRIPT',
          action: 'rejected',
        });
        capturedOpts?.onGuardrailEvent?.({
          turnId: 4,
          reason: 'meta_commentary',
          detail: 'DO_NOT_LOG_THIS_TRANSCRIPT',
          action: 'rejected',
        });
        capturedOpts?.onHealthEvent?.({
          code: 'asr_stall',
          severity: 'warn',
          message: 'stall',
          detail: 'cause=deaf_asr_stray_noise_only voiceWithoutAcceptedMs=6000',
        });
        capturedOpts?.onHealthEvent?.({
          code: 'asr_stall',
          severity: 'warn',
          message: 'stall',
          detail: 'cause=deaf_asr_stray_noise_only voiceWithoutAcceptedMs=7000',
        });
        await new Promise((resolve) => setTimeout(resolve, 30));
        const guardrailLogs = infoLogs.filter((line) =>
          line.includes('guardrail_event')
        );
        assert.equal(guardrailLogs.length, 1);
        assert.match(
          guardrailLogs[0]!,
          /sid=[0-9a-f]{8} turnId=4 reason=meta_commentary action=rejected/
        );
        assert.equal(
          infoLogs.some((line) => line.includes('DO_NOT_LOG_THIS_TRANSCRIPT')),
          false,
          'stdout logs must never contain transcript/detail text'
        );
        const stallLogs = infoLogs.filter((line) =>
          line.includes('asr_stall')
        );
        assert.equal(stallLogs.length, 1);
        assert.match(
          stallLogs[0]!,
          /sid=[0-9a-f]{8} cause=deaf_asr_stray_noise_only/
        );
        await new Promise<void>((resolve) => {
          ws.once('close', () => resolve());
          ws.close(1000);
        });
      }
    );
  } finally {
    console.info = origInfo;
  }
});
