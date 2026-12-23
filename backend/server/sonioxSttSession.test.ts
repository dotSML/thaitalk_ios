import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import type { AddressInfo } from 'net';
import { WebSocket, WebSocketServer } from 'ws';
import {
  SONIOX_EU_WS_URL,
  SONIOX_GLOBAL_WS_URL,
  buildSonioxLiveStartConfig,
} from './shared/utils/sonioxLiveLogic.ts';
import { SONIOX_TTS_EU_WS_URL, SONIOX_TTS_GLOBAL_WS_URL } from './shared/utils/sonioxFastLiveLogic.ts';
import { SonioxLanguageLaneRouter } from './shared/utils/sonioxDuplexLogic.ts';
import {
  SONIOX_STT_MAX_PROCESSING_LAG_MS,
  SonioxSttSession,
  resetSonioxSttRegionPreferenceForTests,
} from './sonioxSttSession.ts';
import {
  SONIOX_TTS_WARM_POOL_IDLE_TTL_MS,
  SonioxTtsWebSocketClient,
  clearWarmSonioxTtsPoolForTests,
  type SonioxTtsStreamResult,
} from './sonioxTtsClient.ts';
import { wsRawDataToUtf8 } from './httpSecurity.ts';

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 2_000,
  label = 'condition'
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test('SonioxSttSession recycles a fresh stream when total processed audio falls persistently behind sent audio', async () => {
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const startPayloads: Array<Record<string, unknown>> = [];
  const healthEvents: Array<Record<string, unknown>> = [];
  const sockets: WebSocket[] = [];

  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      sockets.push(ws);
      const socketIndex = sockets.length;
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        if (msg.model) {
          startPayloads.push(msg);
          ws.send(JSON.stringify({ type: 'pong' }));
          if (socketIndex === 1) {
            setTimeout(() => {
              ws.send(
                JSON.stringify({
                  tokens: [],
                  reconnect_token: 'stale-token',
                  last_request: 12,
                  total_audio_proc_ms: 1,
                })
              );
            }, 10);
          }
          return;
        }
        if (msg.type === 'ping') {
          ws.send(JSON.stringify({ type: 'pong' }));
        }
      });
    });
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve((server.address() as AddressInfo).port);
    });
  });

  let session: SonioxSttSession | null = null;
  try {
    session = await SonioxSttSession.connect({
      apiKey: 'sk_test_lag',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => false,
      buildStartConfig: () =>
        buildSonioxLiveStartConfig({
          direction: 'auto',
          partnerLang: 'en',
          turnMode: 'auto',
          tone: 'couple',
          enSpeakerName: 'Sten',
          thSpeakerName: 'Ploy',
          recentContext: [],
          speakerMemory: { vocabulary: [], corrections: [] },
        }),
      candidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      connectTimeoutMs: 500,
      verifyTimeoutMs: 20,
      hedgeDelayMs: 10,
      pingIntervalMs: 25,
      staleTimeoutMs: 10_000,
      asrStallTimeoutMs: 10_000,
      maxProcessingLagMs: 100,
      refreshIdleDelayMs: 1,
      maxBufferedBytes: 512_000,
    });

    session.start({
      onMessage: () => {},
      onHealthEvent: (event) => healthEvents.push(event as unknown as Record<string, unknown>),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      onKeepaliveTick: () => {},
      isRouterIdle: () => true,
      onBeforeAsrStallSwap: () => {},
      onBeforeSocketCommit: () => {},
    });

    await waitForCondition(
      () => sockets.length >= 1 && startPayloads.length >= 1,
      1_000,
      'first socket connected'
    );
    // Let the first socket deliver the initial (stale) reconnect metadata/proc watermark.
    await new Promise((r) => setTimeout(r, 40));

    // Stream 200ms of non-silent audio while the server keeps total_audio_proc_ms at 1ms.
    const pcm = Buffer.alloc(640);
    for (let i = 0; i + 1 < pcm.length; i += 2) pcm.writeInt16LE(12000, i);
    const frameBase64 = pcm.toString('base64');
    for (let i = 0; i < 10; i++) {
      session.sendAudioBase64(frameBase64);
    }

    await waitForCondition(
      () => sockets.length >= 2 && startPayloads.length >= 2,
      2_000,
      'lag-triggered fresh stream'
    );

    const recycled = startPayloads[1]!;
    assert.equal(recycled.reconnect_token, undefined, 'lag recycle must not resume stale stream');
    assert.equal(recycled.last_request, undefined, 'lag recycle must not resume stale stream');
    assert.equal(recycled.model, 'stt-rt-v6');
    assert.ok(
      healthEvents.some(
        (event) =>
          event.code === 'asr_stall' &&
          typeof event.detail === 'string' &&
          event.detail.includes('sttLagMs=')
      ),
      'expected sttLagMs asr_stall health event'
    );
  } finally {
    session?.close();
    for (const ws of sockets) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('SonioxSttSession sends agent_text and resets stale reconnect metadata on a fresh memory refresh stream', async () => {
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const startPayloads: Array<Record<string, unknown>> = [];
  const agentTextFrames: Array<Record<string, unknown>> = [];
  const sockets: WebSocket[] = [];

  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      sockets.push(ws);
      let isFirstSocket = sockets.length === 1;
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        if (msg.model) {
          startPayloads.push(msg);
          if (isFirstSocket) {
            ws.send(JSON.stringify({ type: 'pong' }));
            setTimeout(() => {
              ws.send(
                JSON.stringify({
                  tokens: [],
                  reconnect_token: 'reconnect-token-123',
                  last_request: { request_id: 42, offset: 7 },
                })
              );
            }, 25);
          } else {
            ws.send(JSON.stringify({ type: 'pong' }));
          }
          return;
        }
        if (msg.type === 'agent_text') {
          agentTextFrames.push(msg);
          return;
        }
        if (msg.type === 'ping') {
          ws.send(JSON.stringify({ type: 'pong' }));
        }
      });
    });
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve((server.address() as AddressInfo).port);
    });
  });

  const messages: Array<Record<string, unknown>> = [];
  let session: SonioxSttSession | null = null;
  try {
    session = await SonioxSttSession.connect({
      apiKey: 'sk_test_session',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => false,
      buildStartConfig: () =>
        buildSonioxLiveStartConfig({
          direction: 'auto',
          partnerLang: 'en',
          turnMode: 'auto',
          tone: 'couple',
          enSpeakerName: 'Sten',
          thSpeakerName: 'Ploy',
          recentContext: [],
          speakerMemory: { vocabulary: [], corrections: [] },
        }),
      candidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      connectTimeoutMs: 500,
      verifyTimeoutMs: 20,
      hedgeDelayMs: 10,
      pingIntervalMs: 5_000,
      staleTimeoutMs: 10_000,
      asrStallTimeoutMs: 10_000,
      refreshIdleDelayMs: 1,
      maxBufferedBytes: 512_000,
    });

    session.start({
      onMessage: (msg) => messages.push(msg as unknown as Record<string, unknown>),
      onHealthEvent: () => {},
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      onKeepaliveTick: () => {},
      isRouterIdle: () => true,
      onBeforeAsrStallSwap: () => {},
      onBeforeSocketCommit: () => {},
    });

    // Wait until the runtime listener captured reconnect metadata from the first socket.
    await waitForCondition(
      () => messages.some((m) => m.reconnect_token === 'reconnect-token-123'),
      1_000,
      'first socket reconnect_token'
    );

    assert.equal(session.sendAgentText('สวัสดีครับ', false), true);
    assert.equal(session.sendAgentText('', true), true);
    await waitForCondition(() => agentTextFrames.length === 2, 1_000, 'agent_text frames');
    assert.deepEqual(agentTextFrames[0], {
      type: 'agent_text',
      text: 'สวัสดีครับ',
      end_of_segment: false,
    });
    assert.deepEqual(agentTextFrames[1], {
      type: 'agent_text',
      text: '',
      end_of_segment: true,
    });

    // Long agent_text (>2000 chars) is chunked cleanly without truncation; the final
    // chunk carries end_of_segment=true.
    const longAgentText = 'ก'.repeat(4500);
    assert.equal(session.sendAgentText(longAgentText, true), true);
    await waitForCondition(
      () => agentTextFrames.length === 5,
      1_000,
      'chunked agent_text frames'
    );
    assert.deepEqual(agentTextFrames[2], {
      type: 'agent_text',
      text: 'ก'.repeat(2000),
      end_of_segment: false,
    });
    assert.deepEqual(agentTextFrames[3], {
      type: 'agent_text',
      text: 'ก'.repeat(2000),
      end_of_segment: false,
    });
    assert.deepEqual(agentTextFrames[4], {
      type: 'agent_text',
      text: 'ก'.repeat(500),
      end_of_segment: true,
    });

    assert.equal(startPayloads.length, 1);
    assert.equal(startPayloads[0]?.reconnect_token, undefined);
    assert.equal(startPayloads[0]?.api_key, undefined);
    assert.equal(startPayloads[0]?.enable_agent_text_input, true);
    assert.equal(startPayloads[0]?.enable_reconnect, true);

    session.scheduleMemoryRefresh();
    await waitForCondition(
      () => sockets.length >= 2 && startPayloads.length >= 2,
      2_000,
      'memory refresh fresh stream'
    );
    const refreshed = startPayloads[1]!;
    assert.equal(refreshed.reconnect_token, undefined);
    assert.equal(refreshed.last_request, undefined);
    assert.equal(refreshed.api_key, undefined);
    assert.equal(refreshed.enable_agent_text_input, true);
    assert.equal(refreshed.enable_reconnect, true);
    assert.equal(refreshed.model, 'stt-rt-v6');
  } finally {
    session?.close();
    for (const ws of sockets) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('SonioxSttSession periodically rotates fresh stream only during idle quiet boundaries', async () => {
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const startPayloads: Array<Record<string, unknown>> = [];
  const sockets: WebSocket[] = [];

  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      sockets.push(ws);
      const socketIndex = sockets.length;
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        if (msg.model) {
          startPayloads.push(msg);
          if (socketIndex === 1) {
            setTimeout(() => {
              ws.send(
                JSON.stringify({
                  tokens: [],
                  reconnect_token: 'periodic-stale-token',
                  last_request: { request_id: 9 },
                })
              );
            }, 10);
          }
          return;
        }
        if (msg.type === 'ping') {
          ws.send(JSON.stringify({ type: 'pong' }));
        }
      });
    });
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve((server.address() as AddressInfo).port);
    });
  });
  let session: SonioxSttSession | null = null;
  try {
    let routerIdle = false;
    session = await SonioxSttSession.connect({
      apiKey: 'sk_test_periodic',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => false,
      buildStartConfig: () =>
        buildSonioxLiveStartConfig({
          direction: 'auto',
          partnerLang: 'en',
          turnMode: 'auto',
          tone: 'couple',
          enSpeakerName: 'Sten',
          thSpeakerName: 'Ploy',
          recentContext: [],
          speakerMemory: { vocabulary: [], corrections: [] },
        }),
      candidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      connectTimeoutMs: 500,
      verifyTimeoutMs: 20,
      hedgeDelayMs: 10,
      pingIntervalMs: 15,
      staleTimeoutMs: 10_000,
      asrStallTimeoutMs: 10_000,
      refreshIdleDelayMs: 1,
      maxSessionMs: 60,
      maxBufferedBytes: 512_000,
    });

    session.start({
      onMessage: () => {},
      onHealthEvent: () => {},
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      onKeepaliveTick: () => {},
      isRouterIdle: () => routerIdle,
      isPlaybackOrAgentTextActive: () => false,
      onBeforeAsrStallSwap: () => {},
      onBeforeSocketCommit: () => {},
    });

    await waitForCondition(
      () => startPayloads.length >= 1,
      1_000,
      'first socket connected'
    );
    await new Promise((r) => setTimeout(r, 30));

    // Past maxSessionMs while router is busy: rotation must wait.
    await new Promise((r) => setTimeout(r, 140));
    assert.equal(sockets.length, 1, 'busy router must defer periodic rotation');

    // Once idle and quiet, rotate a fresh stream without resume metadata.
    routerIdle = true;
    await waitForCondition(
      () => sockets.length >= 2 && startPayloads.length >= 2,
      2_000,
      'periodic fresh stream rotation'
    );
    const rotated = startPayloads[1]!;
    assert.equal(rotated.reconnect_token, undefined);
    assert.equal(rotated.last_request, undefined);
    assert.equal(rotated.model, 'stt-rt-v6');
  } finally {
    session?.close();
    for (const ws of sockets) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

function rawDataToBuffer(raw: unknown): Buffer {
  if (Buffer.isBuffer(raw)) return raw;
  if (Array.isArray(raw)) return Buffer.concat(raw as Buffer[]);
  if (raw instanceof ArrayBuffer) return Buffer.from(raw);
  return Buffer.from(String(raw));
}

test('Soniox STT handshake authenticates with Bearer header and strips api_key from JSON start payload', async () => {
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const upgradeAuth: string[] = [];
  const startPayloads: Array<Record<string, unknown>> = [];
  const sockets: WebSocket[] = [];
  const factoryCalls: Array<{
    url: string;
    options: { headers: Record<string, string> };
  }> = [];

  server.on('upgrade', (req, socket, head) => {
    upgradeAuth.push(String(req.headers.authorization ?? ''));
    wss.handleUpgrade(req, socket, head, (ws) => {
      sockets.push(ws);
      ws.on('message', (raw, isBinary) => {
        const text = wsRawDataToUtf8(raw);
        if (isBinary || !text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        if (msg.model) {
          startPayloads.push(msg);
          ws.send(JSON.stringify({ type: 'pong' }));
        } else if (msg.type === 'ping') {
          ws.send(JSON.stringify({ type: 'pong' }));
        }
      });
    });
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve((server.address() as AddressInfo).port);
    });
  });

  let session: SonioxSttSession | null = null;
  try {
    const baseConfig = buildSonioxLiveStartConfig({
      direction: 'auto',
      partnerLang: 'en',
      turnMode: 'auto',
      tone: 'couple',
      enSpeakerName: 'Sten',
      thSpeakerName: 'Ploy',
      recentContext: [],
      speakerMemory: { vocabulary: [], corrections: [] },
    });
    session = await SonioxSttSession.connect({
      apiKey: 'sk_test_stt_auth',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => false,
      buildStartConfig: () =>
        ({
          ...baseConfig,
          api_key: 'sk_must_never_leak',
          apiKey: 'sk_must_never_leak',
        } as unknown as typeof baseConfig),
      candidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      webSocketFactory: (url, options) => {
        factoryCalls.push({ url, options });
        return new WebSocket(url, options);
      },
      connectTimeoutMs: 500,
      verifyTimeoutMs: 20,
      hedgeDelayMs: 10,
      pingIntervalMs: 5_000,
      staleTimeoutMs: 10_000,
      teardownTimeoutMs: 20,
    });
    session.start({
      onMessage: () => {},
      onHealthEvent: () => {},
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      onKeepaliveTick: () => {},
      isRouterIdle: () => true,
      onBeforeAsrStallSwap: () => {},
      onBeforeSocketCommit: () => {},
    });

    await waitForCondition(
      () => startPayloads.length >= 1,
      1_000,
      'STT start payload'
    );
    assert.equal(factoryCalls.length, 1);
    assert.equal(
      factoryCalls[0]?.options.headers.Authorization,
      'Bearer sk_test_stt_auth'
    );
    assert.equal(upgradeAuth[0], 'Bearer sk_test_stt_auth');
    const startPayload = startPayloads[0]!;
    assert.equal(startPayload.api_key, undefined);
    assert.equal(startPayload.apiKey, undefined);
    assert.equal(startPayload.model, 'stt-rt-v6');
    assert.equal(startPayload.enable_reconnect, true);
  } finally {
    session?.close();
    for (const ws of sockets) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Soniox TTS handshake authenticates with Bearer header and sanitizes config frame', async () => {
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const upgradeAuth: string[] = [];
  const configFrames: Array<Record<string, unknown>> = [];
  const sockets: WebSocket[] = [];
  const factoryCalls: Array<{
    url: string;
    options: { headers: Record<string, string> };
  }> = [];

  server.on('upgrade', (req, socket, head) => {
    upgradeAuth.push(String(req.headers.authorization ?? ''));
    wss.handleUpgrade(req, socket, head, (ws) => {
      sockets.push(ws);
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        if (msg.model) configFrames.push(msg);
      });
    });
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve((server.address() as AddressInfo).port);
    });
  });

  let client: SonioxTtsWebSocketClient | null = null;
  try {
    client = new SonioxTtsWebSocketClient({
      apiKey: 'sk_test_tts_auth',
      isClosed: () => false,
      candidateUrls: [`ws://127.0.0.1:${port}/tts-websocket`],
      webSocketFactory: (url, options) => {
        factoryCalls.push({ url, options });
        return new WebSocket(url, options);
      },
      connectTimeoutMs: 500,
      hedgeDelayMs: 10,
      pingIntervalMs: 5_000,
      streamIdleTimeoutMs: 5_000,
      logPrefix: '[TestTtsAuth]',
    });
    client.startStream({
      turnId: 1,
      targetLang: 'th',
      voice: 'Adrian',
      initialText: 'สวัสดี',
      textEnd: true,
      onAudio: () => {},
      onDone: () => {},
    });

    await waitForCondition(
      () => configFrames.length >= 1,
      1_000,
      'TTS config frame'
    );
    assert.equal(factoryCalls.length, 1);
    assert.equal(
      factoryCalls[0]?.options.headers.Authorization,
      'Bearer sk_test_tts_auth'
    );
    assert.equal(upgradeAuth[0], 'Bearer sk_test_tts_auth');
    const configFrame = configFrames[0]!;
    assert.equal(configFrame.api_key, undefined);
    assert.equal(configFrame.apiKey, undefined);
    assert.equal(configFrame.model, 'tts-rt-v2');
    assert.equal(configFrame.stream_id, 'fast-t1-1');
  } finally {
    client?.close();
    for (const ws of sockets) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('SonioxSttSession reconnects mid-utterance via reconnect_url with recovery handshake, replays only missed frames, rotates token, and suppresses duplicate tokens', async () => {
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const connections: Array<{
    path: string;
    auth: string;
    ws: WebSocket;
    messages: Array<{ text: string; isBinary: boolean; data: Buffer }>;
  }> = [];
  let nextReconnectToken = 'tok-2';
  let nextLastRequest = 1;
  let port = 0;

  server.on('upgrade', (req, socket, head) => {
    const path = new URL(req.url ?? '/', 'ws://127.0.0.1').pathname;
    const auth = String(req.headers.authorization ?? '');
    wss.handleUpgrade(req, socket, head, (ws) => {
      const record = {
        path,
        auth,
        ws,
        messages: [] as Array<{ text: string; isBinary: boolean; data: Buffer }>,
      };
      connections.push(record);
      ws.on('message', (raw, isBinary) => {
        const data = rawDataToBuffer(raw);
        const text = isBinary ? '' : data.toString('utf8');
        record.messages.push({ text, isBinary, data });
        if (isBinary || !text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        if (msg.model) {
          ws.send(
            JSON.stringify({
              type: 'reconnect',
              reconnect_token: 'tok-1',
              reconnect_url: `ws://127.0.0.1:${port}/reconnect?r=1`,
            })
          );
          return;
        }
        if (msg.type === 'ping') {
          ws.send(JSON.stringify({ type: 'pong' }));
          return;
        }
        if (msg.type === 'reconnect' && path === '/reconnect') {
          ws.send(
            JSON.stringify({
              type: 'reconnected',
              reconnect_token: nextReconnectToken,
              last_request: nextLastRequest,
            })
          );
        }
      });
    });
  });

  port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve((server.address() as AddressInfo).port);
    });
  });

  const messages: Array<Record<string, unknown>> = [];
  let runtimeCloseCode: number | null = null;
  let session: SonioxSttSession | null = null;
  try {
    session = await SonioxSttSession.connect({
      apiKey: 'sk_test_reconnect',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => false,
      buildStartConfig: () =>
        buildSonioxLiveStartConfig({
          direction: 'en-to-th',
          partnerLang: 'en',
          turnMode: 'auto',
          tone: 'couple',
          enSpeakerName: 'Sten',
          thSpeakerName: 'Ploy',
          recentContext: [],
          speakerMemory: { vocabulary: [], corrections: [] },
        }),
      candidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      connectTimeoutMs: 500,
      verifyTimeoutMs: 20,
      hedgeDelayMs: 10,
      pingIntervalMs: 10_000,
      staleTimeoutMs: 10_000,
      asrStallTimeoutMs: 10_000,
      teardownTimeoutMs: 30,
    });
    session.start({
      onMessage: (msg) => messages.push(msg as unknown as Record<string, unknown>),
      onHealthEvent: () => {},
      onRuntimeError: () => {},
      onRuntimeClose: (code) => {
        runtimeCloseCode = code;
      },
      onKeepaliveTick: () => {},
      isRouterIdle: () => true,
      onBeforeAsrStallSwap: () => {},
      onBeforeSocketCommit: () => {},
    });

    await waitForCondition(
      () =>
        connections.length >= 1 &&
        messages.some((m) => m.reconnect_token === 'tok-1'),
      1_000,
      'initial reconnect metadata'
    );
    connections[0]!.ws.send(
      JSON.stringify({
        seq: 1,
        tokens: [
          {
            text: 'Hello',
            is_final: true,
            language: 'en',
            translation_status: 'original',
          },
          { text: '<end>', is_final: true },
        ],
        total_audio_proc_ms: 100,
      })
    );
    await waitForCondition(
      () =>
        messages.some(
          (m) =>
            Array.isArray(m.tokens) &&
            m.tokens.some(
              (t) => (t as Record<string, unknown>).text === 'Hello'
            )
        ),
      1_000,
      'initial token response'
    );

    const audio1 = Buffer.alloc(640, 0x11);
    const audio2 = Buffer.alloc(640, 0x22);
    session.sendAudioBase64(audio1.toString('base64'));
    session.sendAudioBase64(audio2.toString('base64'));
    assert.equal(session.sendFinalize(), true);
    await waitForCondition(
      () =>
        connections[0]!.messages.filter(
          (m) => m.isBinary || m.text.includes('"finalize"')
        ).length >= 3,
      1_000,
      'initial outbound frames'
    );

    // Drop mid-utterance after server only received message 1 (audio1).
    nextReconnectToken = 'tok-2';
    nextLastRequest = 1;
    connections[0]!.ws.terminate();
    await waitForCondition(
      () =>
        connections.length >= 2 &&
        connections[1]!.path === '/reconnect' &&
        connections[1]!.messages.length >= 3,
      2_000,
      'native reconnect handshake and frame replay'
    );

    const reconnectConn = connections[1]!;
    assert.equal(reconnectConn.auth, 'Bearer sk_test_reconnect');
    assert.equal(reconnectConn.messages[0]!.isBinary, false);
    assert.deepEqual(JSON.parse(reconnectConn.messages[0]!.text), {
      type: 'reconnect',
      reconnect_token: 'tok-1',
      last_seq: 1,
    });
    assert.equal(reconnectConn.messages[0]!.text.includes('api_key'), false);

    const replayedBinary = reconnectConn.messages.filter((m) => m.isBinary);
    assert.equal(replayedBinary.length, 1, 'only unacked audio2 is resent');
    assert.equal(replayedBinary[0]!.data.equals(audio2), true);
    assert.equal(replayedBinary[0]!.data.equals(audio1), false);
    const replayedFinalize = reconnectConn.messages.filter(
      (m) => !m.isBinary && m.text.includes('"finalize"')
    );
    assert.equal(replayedFinalize.length, 1);
    assert.equal(replayedFinalize[0]!.text.includes('api_key'), false);

    // Duplicate seq replay (seq 1) must not re-emit tokens; missed seq 2 must.
    reconnectConn.ws.send(
      JSON.stringify({
        seq: 1,
        tokens: [
          {
            text: 'Dup',
            is_final: true,
            language: 'en',
            translation_status: 'original',
          },
        ],
      })
    );
    reconnectConn.ws.send(
      JSON.stringify({
        seq: 2,
        tokens: [
          {
            text: 'World',
            is_final: true,
            language: 'en',
            translation_status: 'original',
          },
          { text: '<end>', is_final: true },
        ],
        total_audio_proc_ms: 200,
      })
    );
    await waitForCondition(
      () =>
        messages.some(
          (m) =>
            Array.isArray(m.tokens) &&
            m.tokens.some(
              (t) => (t as Record<string, unknown>).text === 'World'
            )
        ),
      1_000,
      'missed token after reconnect'
    );
    const serializedMessages = JSON.stringify(messages);
    assert.equal(serializedMessages.includes('"Dup"'), false);
    assert.equal(
      messages.filter(
        (m) =>
          Array.isArray(m.tokens) &&
          m.tokens.some(
            (t) => (t as Record<string, unknown>).text === 'Hello'
          )
      ).length,
      1
    );

    // Second drop must use the rotated token and updated last_seq.
    const audio3 = Buffer.alloc(640, 0x33);
    session.sendAudioBase64(audio3.toString('base64'));
    await waitForCondition(
      () => reconnectConn.messages.some((m) => m.data.equals(audio3)),
      1_000,
      'post-reconnect audio frame'
    );
    nextReconnectToken = 'tok-3';
    nextLastRequest = 4;
    reconnectConn.ws.terminate();
    await waitForCondition(
      () => connections.length >= 3 && connections[2]!.messages.length >= 1,
      2_000,
      'second reconnect handshake'
    );
    const secondReconnect = connections[2]!;
    assert.equal(secondReconnect.auth, 'Bearer sk_test_reconnect');
    assert.deepEqual(JSON.parse(secondReconnect.messages[0]!.text), {
      type: 'reconnect',
      reconnect_token: 'tok-2',
      last_seq: 2,
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(
      secondReconnect.messages.length,
      1,
      'nothing to replay when last_request equals outbound count'
    );
    assert.equal(runtimeCloseCode, null);
  } finally {
    session?.close();
    for (const conn of connections) {
      try {
        conn.ws.terminate();
      } catch {
        // ignore
      }
    }
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('SonioxSttSession falls back to a fresh start stream when reconnect handshake is rejected', async () => {
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const connections: Array<{
    path: string;
    auth: string;
    ws: WebSocket;
    messages: Array<Record<string, unknown>>;
  }> = [];
  let reconnectAttempts = 0;
  let port = 0;

  server.on('upgrade', (req, socket, head) => {
    const path = new URL(req.url ?? '/', 'ws://127.0.0.1').pathname;
    const auth = String(req.headers.authorization ?? '');
    wss.handleUpgrade(req, socket, head, (ws) => {
      const record = {
        path,
        auth,
        ws,
        messages: [] as Array<Record<string, unknown>>,
      };
      connections.push(record);
      ws.on('message', (raw, isBinary) => {
        const text = wsRawDataToUtf8(raw);
        if (isBinary || !text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        record.messages.push(msg);
        if (path === '/reconnect' && msg.type === 'reconnect') {
          reconnectAttempts += 1;
          ws.send(
            JSON.stringify({
              error_code: 400,
              error_type: 'reconnect_failed',
              error_message: 'The reconnect token is invalid or expired. Start a new stream.',
            })
          );
          ws.close(1000);
          return;
        }
        if (msg.model) {
          if (connections.filter((c) => c.path === '/transcribe-websocket').length === 1) {
            ws.send(
              JSON.stringify({
                type: 'reconnect',
                reconnect_token: 'tok-expired',
                reconnect_url: `ws://127.0.0.1:${port}/reconnect?r=expired`,
              })
            );
          } else {
            ws.send(JSON.stringify({ type: 'pong' }));
          }
        } else if (msg.type === 'ping') {
          ws.send(JSON.stringify({ type: 'pong' }));
        }
      });
    });
  });

  port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve((server.address() as AddressInfo).port);
    });
  });

  let session: SonioxSttSession | null = null;
  let runtimeClosed = false;
  try {
    session = await SonioxSttSession.connect({
      apiKey: 'sk_test_reconnect_fallback',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => false,
      buildStartConfig: () =>
        buildSonioxLiveStartConfig({
          direction: 'en-to-th',
          partnerLang: 'en',
          turnMode: 'auto',
          tone: 'couple',
          enSpeakerName: 'Sten',
          thSpeakerName: 'Ploy',
          recentContext: [],
          speakerMemory: { vocabulary: [], corrections: [] },
        }),
      candidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      connectTimeoutMs: 500,
      verifyTimeoutMs: 20,
      hedgeDelayMs: 10,
      pingIntervalMs: 10_000,
      staleTimeoutMs: 10_000,
      teardownTimeoutMs: 30,
    });
    session.start({
      onMessage: () => {},
      onHealthEvent: () => {},
      onRuntimeError: () => {},
      onRuntimeClose: () => {
        runtimeClosed = true;
      },
      onKeepaliveTick: () => {},
      isRouterIdle: () => true,
      onBeforeAsrStallSwap: () => {},
      onBeforeSocketCommit: () => {},
    });
    await waitForCondition(
      () =>
        connections.length >= 1 &&
        connections[0]!.messages.some((m) => m.model === 'stt-rt-v6'),
      1_000,
      'initial start'
    );

    const beforeCount = connections.length;
    connections[0]!.ws.terminate();
    await waitForCondition(
      () =>
        reconnectAttempts === 1 &&
        connections.filter((c) => c.path === '/transcribe-websocket').length >= 2 &&
        connections
          .slice(beforeCount)
          .some(
            (c) =>
              c.path === '/transcribe-websocket' &&
              c.messages.some((m) => m.model === 'stt-rt-v6')
          ),
      2_000,
      'fresh fallback start'
    );
    const freshInitial = connections
      .slice(beforeCount)
      .find(
        (c) =>
          c.path === '/transcribe-websocket' &&
          c.messages.some((m) => m.model === 'stt-rt-v6')
      );
    assert.ok(freshInitial, 'expected fresh fallback connection');
    assert.equal(freshInitial.auth, 'Bearer sk_test_reconnect_fallback');
    const freshStart = freshInitial.messages.find((m) => m.model === 'stt-rt-v6');
    assert.ok(freshStart, 'expected fresh start payload');
    assert.equal(freshStart.api_key, undefined);
    assert.equal(freshStart.reconnect_token, undefined);
    assert.equal(freshStart.last_request, undefined);
    assert.equal(freshStart.enable_reconnect, true);
    assert.equal(runtimeClosed, false);
  } finally {
    session?.close();
    for (const conn of connections) {
      try {
        conn.ws.terminate();
      } catch {
        // ignore
      }
    }
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('SonioxSttSession rejects an unsafe cross-origin reconnect_url and never leaks auth to it', async () => {
  const evilServer = http.createServer();
  const evilWss = new WebSocketServer({ noServer: true });
  let evilUpgrades = 0;
  evilServer.on('upgrade', (_req, socket, head) => {
    evilUpgrades += 1;
    evilWss.handleUpgrade(_req, socket, head, (ws) => {
      ws.on('error', () => {});
      ws.terminate();
    });
  });
  const evilPort = await new Promise<number>((resolve, reject) => {
    evilServer.once('error', reject);
    evilServer.listen(0, '127.0.0.1', () => {
      evilServer.removeListener('error', reject);
      resolve((evilServer.address() as AddressInfo).port);
    });
  });

  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const connections: Array<{
    path: string;
    ws: WebSocket;
    messages: Array<Record<string, unknown>>;
  }> = [];
  let port = 0;
  server.on('upgrade', (req, socket, head) => {
    const path = new URL(req.url ?? '/', 'ws://127.0.0.1').pathname;
    wss.handleUpgrade(req, socket, head, (ws) => {
      const record = {
        path,
        ws,
        messages: [] as Array<Record<string, unknown>>,
      };
      connections.push(record);
      ws.on('message', (raw, isBinary) => {
        const text = wsRawDataToUtf8(raw);
        if (isBinary || !text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        record.messages.push(msg);
        if (msg.model) {
          if (connections.length === 1) {
            ws.send(
              JSON.stringify({
                type: 'reconnect',
                reconnect_token: 'tok-1',
                reconnect_url: `ws://127.0.0.1:${evilPort}/reconnect`,
              })
            );
          } else {
            ws.send(JSON.stringify({ type: 'pong' }));
          }
        } else if (msg.type === 'ping') {
          ws.send(JSON.stringify({ type: 'pong' }));
        }
      });
    });
  });
  port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve((server.address() as AddressInfo).port);
    });
  });

  let session: SonioxSttSession | null = null;
  try {
    session = await SonioxSttSession.connect({
      apiKey: 'sk_test_unsafe_url',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => false,
      buildStartConfig: () =>
        buildSonioxLiveStartConfig({
          direction: 'en-to-th',
          partnerLang: 'en',
          turnMode: 'auto',
          tone: 'couple',
          enSpeakerName: 'Sten',
          thSpeakerName: 'Ploy',
          recentContext: [],
          speakerMemory: { vocabulary: [], corrections: [] },
        }),
      candidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      connectTimeoutMs: 500,
      verifyTimeoutMs: 20,
      hedgeDelayMs: 10,
      pingIntervalMs: 10_000,
      staleTimeoutMs: 10_000,
      teardownTimeoutMs: 30,
    });
    session.start({
      onMessage: () => {},
      onHealthEvent: () => {},
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      onKeepaliveTick: () => {},
      isRouterIdle: () => true,
      onBeforeAsrStallSwap: () => {},
      onBeforeSocketCommit: () => {},
    });
    await waitForCondition(
      () => connections.length >= 1 && connections[0]!.messages.some((m) => m.model),
      1_000,
      'initial start with malicious reconnect url'
    );
    connections[0]!.ws.terminate();
    await waitForCondition(
      () =>
        connections.filter((c) => c.path === '/transcribe-websocket').length >= 2 &&
        connections.some((c, idx) => idx > 0 && c.messages.some((m) => m.model)),
      2_000,
      'fresh fallback after rejected unsafe URL'
    );
    assert.equal(evilUpgrades, 0, 'must never open cross-origin reconnect URL');
  } finally {
    session?.close();
    for (const conn of connections) {
      try {
        conn.ws.terminate();
      } catch {
        // ignore
      }
    }
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    evilWss.close();
    await new Promise<void>((resolve) => evilServer.close(() => resolve()));
  }
});

test('SonioxSttSession close sends an empty text frame and drains until finished before closing', async () => {
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const sockets: WebSocket[] = [];
  const messages: Array<Record<string, unknown>> = [];
  let emptyFrameIsBinary: boolean | null = null;
  let emptyFrameLength = -1;
  let finishedSentAt = 0;
  let serverClosed = false;

  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      sockets.push(ws);
      ws.on('close', () => {
        serverClosed = true;
      });
      ws.on('message', (raw, isBinary) => {
        const data = rawDataToBuffer(raw);
        const text = data.toString('utf8');
        if (!isBinary && text === '') {
          emptyFrameIsBinary = isBinary;
          emptyFrameLength = data.length;
          setTimeout(() => {
            if (ws.readyState === WebSocket.OPEN) {
              finishedSentAt = Date.now();
              ws.send(
                JSON.stringify({
                  seq: 1,
                  tokens: [
                    {
                      text: 'Last',
                      is_final: true,
                      language: 'en',
                      translation_status: 'original',
                    },
                  ],
                  finished: true,
                })
              );
            }
          }, 40);
          return;
        }
        if (!isBinary && text.startsWith('{')) {
          const msg = JSON.parse(text) as Record<string, unknown>;
          if (msg.type === 'ping') ws.send(JSON.stringify({ type: 'pong' }));
        }
      });
    });
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve((server.address() as AddressInfo).port);
    });
  });

  let session: SonioxSttSession | null = null;
  try {
    session = await SonioxSttSession.connect({
      apiKey: 'sk_test_graceful_close',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => false,
      buildStartConfig: () =>
        buildSonioxLiveStartConfig({
          direction: 'en-to-th',
          partnerLang: 'en',
          turnMode: 'auto',
          tone: 'couple',
          enSpeakerName: 'Sten',
          thSpeakerName: 'Ploy',
          recentContext: [],
          speakerMemory: { vocabulary: [], corrections: [] },
        }),
      candidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      connectTimeoutMs: 500,
      verifyTimeoutMs: 20,
      hedgeDelayMs: 10,
      pingIntervalMs: 10_000,
      staleTimeoutMs: 10_000,
      teardownTimeoutMs: 1_000,
    });
    session.start({
      onMessage: (msg) => messages.push(msg as unknown as Record<string, unknown>),
      onHealthEvent: () => {},
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      onKeepaliveTick: () => {},
      isRouterIdle: () => true,
      onBeforeAsrStallSwap: () => {},
      onBeforeSocketCommit: () => {},
    });
    await waitForCondition(() => sockets.length >= 1, 1_000, 'STT socket open');

    session.close();
    await waitForCondition(() => emptyFrameIsBinary !== null, 1_000, 'empty text frame');
    assert.equal(emptyFrameIsBinary, false);
    assert.equal(emptyFrameLength, 0);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(serverClosed, false, 'socket must stay open while draining');
    await waitForCondition(
      () => finishedSentAt > 0 && messages.some((m) => m.finished === true),
      1_000,
      'finished response drained'
    );
    await waitForCondition(() => serverClosed, 1_000, 'socket closes after finished');
  } finally {
    session?.close();
    for (const ws of sockets) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('SonioxSttSession close timeout falls back to terminating when finished never arrives', async () => {
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const sockets: WebSocket[] = [];
  let emptyTextFrame = false;
  let serverClosed = false;

  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      sockets.push(ws);
      ws.on('close', () => {
        serverClosed = true;
      });
      ws.on('message', (raw, isBinary) => {
        const text = wsRawDataToUtf8(raw);
        if (!isBinary && text === '') {
          emptyTextFrame = true;
          return;
        }
        if (!isBinary && text.startsWith('{')) {
          const msg = JSON.parse(text) as Record<string, unknown>;
          if (msg.type === 'ping') ws.send(JSON.stringify({ type: 'pong' }));
        }
      });
    });
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve((server.address() as AddressInfo).port);
    });
  });

  let session: SonioxSttSession | null = null;
  try {
    session = await SonioxSttSession.connect({
      apiKey: 'sk_test_close_timeout',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => false,
      buildStartConfig: () =>
        buildSonioxLiveStartConfig({
          direction: 'en-to-th',
          partnerLang: 'en',
          turnMode: 'auto',
          tone: 'couple',
          enSpeakerName: 'Sten',
          thSpeakerName: 'Ploy',
          recentContext: [],
          speakerMemory: { vocabulary: [], corrections: [] },
        }),
      candidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      connectTimeoutMs: 500,
      verifyTimeoutMs: 20,
      hedgeDelayMs: 10,
      pingIntervalMs: 10_000,
      staleTimeoutMs: 10_000,
      teardownTimeoutMs: 80,
    });
    session.start({
      onMessage: () => {},
      onHealthEvent: () => {},
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      onKeepaliveTick: () => {},
      isRouterIdle: () => true,
      onBeforeAsrStallSwap: () => {},
      onBeforeSocketCommit: () => {},
    });
    await waitForCondition(() => sockets.length >= 1, 1_000, 'STT socket open');

    const closedAt = Date.now();
    session.close();
    await waitForCondition(() => emptyTextFrame, 500, 'empty text frame');
    await waitForCondition(() => serverClosed, 600, 'timeout fallback close');
    assert.ok(Date.now() - closedAt < 600, 'close fallback should be bounded');
    assert.equal(sockets[0]!.readyState === WebSocket.OPEN, false);
  } finally {
    session?.close();
    for (const ws of sockets) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('SonioxSttSession sendAudioPcm16 streams raw PCM buffers without base64 round-trip and preserves truncation/callback parity', async () => {
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const sockets: WebSocket[] = [];
  const receivedBinary: Buffer[] = [];

  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      sockets.push(ws);
      ws.on('message', (raw, isBinary) => {
        if (isBinary) {
          receivedBinary.push(rawDataToBuffer(raw));
          return;
        }
        const text = wsRawDataToUtf8(raw);
        if (text.startsWith('{')) {
          const msg = JSON.parse(text) as Record<string, unknown>;
          if (msg.type === 'ping') ws.send(JSON.stringify({ type: 'pong' }));
        }
      });
    });
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve((server.address() as AddressInfo).port);
    });
  });

  let session: SonioxSttSession | null = null;
  try {
    session = await SonioxSttSession.connect({
      apiKey: 'sk_test_pcm16',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => false,
      buildStartConfig: () =>
        buildSonioxLiveStartConfig({
          direction: 'en-to-th',
          partnerLang: 'en',
          turnMode: 'auto',
          tone: 'couple',
          enSpeakerName: 'Sten',
          thSpeakerName: 'Ploy',
          recentContext: [],
          speakerMemory: { vocabulary: [], corrections: [] },
        }),
      candidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      connectTimeoutMs: 500,
      verifyTimeoutMs: 20,
      hedgeDelayMs: 10,
      pingIntervalMs: 10_000,
      staleTimeoutMs: 10_000,
      asrStallTimeoutMs: 10_000,
      teardownTimeoutMs: 50,
      maxBufferedBytes: 512_000,
    });
    session.start({
      onMessage: () => {},
      onHealthEvent: () => {},
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      onKeepaliveTick: () => {},
      isRouterIdle: () => true,
      onBeforeAsrStallSwap: () => {},
      onBeforeSocketCommit: () => {},
    });
    await waitForCondition(() => sockets.length >= 1, 1_000, 'STT socket open');

    const sentCallbacks: Array<{ payload: Buffer; now: number }> = [];
    const onPcmSent = (payload: Buffer, now: number) => {
      sentCallbacks.push({ payload, now });
    };

    // Invalid/empty/odd-only/oversized PCM must not reach upstream or callbacks.
    session.sendAudioPcm16(Buffer.alloc(0), onPcmSent);
    session.sendAudioPcm16(Buffer.alloc(1, 0x7f), onPcmSent);
    session.sendAudioPcm16(Buffer.alloc(262_146, 0x7f), onPcmSent);
    assert.equal(sentCallbacks.length, 0);

    const pcmA = Buffer.from(
      Array.from({ length: 3200 }, (_, i) => (i * 11 + 3) & 0xff)
    );
    // 5 bytes -> trailing odd byte truncated to 4 bytes via zero-copy subarray.
    const pcmOdd = Buffer.from([0x10, 0x20, 0x30, 0x40, 0x55]);

    session.sendAudioPcm16(pcmA, onPcmSent);
    session.sendAudioPcm16(pcmOdd, onPcmSent);

    await waitForCondition(
      () => receivedBinary.length >= 2,
      1_000,
      'PCM16 binary frames reach upstream'
    );
    assert.equal(receivedBinary.length, 2);
    assert.equal(receivedBinary[0]!.equals(pcmA), true);
    assert.equal(receivedBinary[1]!.length, 4);
    assert.equal(receivedBinary[1]!.equals(pcmOdd.subarray(0, 4)), true);
    assert.equal(receivedBinary[1]!.equals(pcmOdd), false);

    assert.equal(sentCallbacks.length, 2);
    // Even-length payload is forwarded by identity: no base64 decode/re-encode copy.
    assert.strictEqual(sentCallbacks[0]!.payload, pcmA);
    assert.equal(sentCallbacks[0]!.now > 0, true);
    const truncated = sentCallbacks[1]!.payload;
    assert.equal(truncated.length, 4);
    assert.equal(truncated.buffer, pcmOdd.buffer);
    assert.equal(truncated.byteOffset, pcmOdd.byteOffset);
    assert.equal(truncated.equals(pcmOdd.subarray(0, 4)), true);
    assert.equal(sentCallbacks[1]!.now >= sentCallbacks[0]!.now, true);

    session.noteFinalAudioProcMs(10);
    const lag = session.getCurrentSttLagMs();
    // (3200 + 4) bytes / (16000 * 2 / 1000) bytes-per-ms = 100.125ms sent.
    assert.equal(Math.abs(lag - 90.125) < 0.001, true, `unexpected stt lag ${lag}`);
  } finally {
    session?.close();
    for (const ws of sockets) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('SonioxSttSession sendAudioPcm16 preserves upstream backpressure guard and throttled queue_busy health event', async () => {
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const sockets: WebSocket[] = [];
  let receivedBinaryFrames = 0;
  const healthEvents: Array<Record<string, unknown>> = [];
  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };

  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      sockets.push(ws);
      ws.on('message', (raw, isBinary) => {
        if (isBinary) {
          receivedBinaryFrames += 1;
          return;
        }
        const text = wsRawDataToUtf8(raw);
        if (text.startsWith('{')) {
          const msg = JSON.parse(text) as Record<string, unknown>;
          if (msg.type === 'ping') ws.send(JSON.stringify({ type: 'pong' }));
        }
      });
    });
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve((server.address() as AddressInfo).port);
    });
  });

  let session: SonioxSttSession | null = null;
  try {
    session = await SonioxSttSession.connect({
      apiKey: 'sk_test_pcm16_backpressure',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => false,
      buildStartConfig: () =>
        buildSonioxLiveStartConfig({
          direction: 'en-to-th',
          partnerLang: 'en',
          turnMode: 'auto',
          tone: 'couple',
          enSpeakerName: 'Sten',
          thSpeakerName: 'Ploy',
          recentContext: [],
          speakerMemory: { vocabulary: [], corrections: [] },
        }),
      candidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      connectTimeoutMs: 500,
      verifyTimeoutMs: 20,
      hedgeDelayMs: 10,
      pingIntervalMs: 10_000,
      staleTimeoutMs: 10_000,
      asrStallTimeoutMs: 10_000,
      teardownTimeoutMs: 50,
      maxBufferedBytes: 1,
    });
    session.start({
      onMessage: () => {},
      onHealthEvent: (event) =>
        healthEvents.push(event as unknown as Record<string, unknown>),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      onKeepaliveTick: () => {},
      isRouterIdle: () => true,
      onBeforeAsrStallSwap: () => {},
      onBeforeSocketCommit: () => {},
    });
    await waitForCondition(() => sockets.length >= 1, 1_000, 'STT socket open');

    const pcm = Buffer.alloc(65_536, 0x10);
    let callbackCount = 0;
    for (let i = 0; i < 64; i++) {
      session.sendAudioPcm16(pcm, () => {
        callbackCount += 1;
      });
    }
    await waitForCondition(
      () => callbackCount > 0 && receivedBinaryFrames === callbackCount,
      1_000,
      'accepted PCM16 frames delivered upstream'
    );

    const queueBusy = healthEvents.filter(
      (e) => e.code === 'queue_busy' && e.severity === 'warn'
    );
    assert.ok(
      receivedBinaryFrames < 64,
      `Expected PCM16 backpressure to drop frames, got ${receivedBinaryFrames}/64`
    );
    assert.equal(callbackCount, receivedBinaryFrames);
    assert.equal(queueBusy.length, 1, 'Expected throttled single queue_busy health event');
    assert.equal(
      queueBusy[0]!.message,
      'Upstream speech connection is busy — skipped queued audio to stay live.'
    );
    assert.ok(
      typeof queueBusy[0]!.detail === 'string' &&
        queueBusy[0]!.detail.includes('sonioxWsBufferedBytes=')
    );
    assert.ok(
      warnings.some((w) =>
        /Dropping upstream audio due to Soniox WS backpressure/i.test(w)
      )
    );
  } finally {
    console.warn = origWarn;
    session?.close();
    for (const ws of sockets) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('SonioxSttSession buffers and replays PCM and finalize frames across an asr_stall fresh recycle handshake', async () => {
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const sockets: WebSocket[] = [];
  const startPayloads: Array<Record<string, unknown>> = [];
  const receivedBySocket: Array<
    Array<{ isBinary: boolean; data: Buffer; text: string }>
  > = [];
  const secondHandshakeGate = { release: () => {} };
  const secondHandshakeReady = new Promise<void>((resolve) => {
    secondHandshakeGate.release = resolve;
  });

  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      const idx = sockets.length;
      sockets.push(ws);
      receivedBySocket.push([]);
      ws.on('message', (raw, isBinary) => {
        const data = rawDataToBuffer(raw);
        const text = isBinary ? '' : data.toString('utf8');
        receivedBySocket[idx]!.push({ isBinary, data, text });
        if (isBinary || !text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        if (msg.model) {
          startPayloads.push(msg);
          if (idx === 0) {
            ws.send(JSON.stringify({ type: 'pong' }));
            setTimeout(() => {
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(
                  JSON.stringify({
                    tokens: [],
                    total_audio_proc_ms: 1,
                  })
                );
              }
            }, 10);
          } else if (idx === 1) {
            void secondHandshakeReady.then(() => {
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ type: 'pong' }));
              }
            });
          } else {
            ws.send(JSON.stringify({ type: 'pong' }));
          }
          return;
        }
        if (msg.type === 'ping') {
          if (idx === 0) {
            ws.send(JSON.stringify({ type: 'pong' }));
          } else if (idx === 1) {
            void secondHandshakeReady.then(() => {
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ type: 'pong' }));
              }
            });
          } else {
            ws.send(JSON.stringify({ type: 'pong' }));
          }
        }
      });
    });
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve((server.address() as AddressInfo).port);
    });
  });

  let session: SonioxSttSession | null = null;
  try {
    session = await SonioxSttSession.connect({
      apiKey: 'sk_test_asr_stall_replay',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => false,
      buildStartConfig: () =>
        buildSonioxLiveStartConfig({
          direction: 'en-to-th',
          partnerLang: 'en',
          turnMode: 'auto',
          tone: 'couple',
          enSpeakerName: 'Sten',
          thSpeakerName: 'Ploy',
          recentContext: [],
          speakerMemory: { vocabulary: [], corrections: [] },
        }),
      candidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      connectTimeoutMs: 500,
      verifyTimeoutMs: 500,
      hedgeDelayMs: 10,
      pingIntervalMs: 20,
      staleTimeoutMs: 10_000,
      asrStallTimeoutMs: 10_000,
      maxProcessingLagMs: 50,
      refreshIdleDelayMs: 1,
      maxRecoveryBufferFrames: 3,
      maxBufferedBytes: 512_000,
    });
    session.start({
      onMessage: () => {},
      onHealthEvent: () => {},
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      onKeepaliveTick: () => {},
      isRouterIdle: () => true,
      onBeforeAsrStallSwap: () => {},
      onBeforeSocketCommit: () => {},
    });

    await waitForCondition(
      () => sockets.length >= 1 && startPayloads.length >= 1,
      1_000,
      'first socket connected'
    );
    await new Promise((resolve) => setTimeout(resolve, 40));

    // Pre-recycle frame on socket #1 (must NOT be replayed onto socket #2).
    const preRecycleFrame = Buffer.alloc(640, 0x10);
    session.sendAudioBase64(preRecycleFrame.toString('base64'));

    // Drive persistent processing lag -> asr_stall fresh recycle.
    const lagFrame = Buffer.alloc(640, 0x11);
    for (let i = 0; i < 12; i++) {
      session.sendAudioBase64(lagFrame.toString('base64'));
    }
    await waitForCondition(
      () => sockets.length >= 2 && startPayloads.length >= 2,
      2_000,
      'asr_stall replacement socket opened'
    );

    // Replacement handshake is held open: send 5 distinct PCM frames + finalize.
    const queuedFrames = [0x41, 0x42, 0x43, 0x44, 0x45].map((fill) =>
      Buffer.alloc(640, fill)
    );
    for (const frame of queuedFrames) {
      session.sendAudioPcm16(frame);
    }
    assert.equal(session.sendFinalize(), true);

    secondHandshakeGate.release();
    await waitForCondition(
      () =>
        receivedBySocket[1]!.filter((m) => m.isBinary).length >= 2 &&
        receivedBySocket[1]!.some(
          (m) => !m.isBinary && m.text.includes('"type":"finalize"')
        ),
      2_000,
      'replacement socket received replayed frames'
    );

    const replayedBinary = receivedBySocket[1]!
      .filter((m) => m.isBinary)
      .map((m) => m.data);
    // Bounded by maxRecoveryBufferFrames=3: only the last 2 PCM frames + finalize survive.
    assert.equal(replayedBinary.length, 2);
    assert.equal(replayedBinary[0]!.equals(queuedFrames[3]!), true);
    assert.equal(replayedBinary[1]!.equals(queuedFrames[4]!), true);
    assert.equal(
      replayedBinary.some((frame) => frame.equals(preRecycleFrame)),
      false,
      'pre-recycle audio must not be replayed'
    );
    const replayedFinalize = receivedBySocket[1]!.filter(
      (m) => !m.isBinary && m.text.includes('"type":"finalize"')
    );
    assert.equal(replayedFinalize.length, 1);
    assert.equal(startPayloads[1]?.reconnect_token, undefined);
  } finally {
    session?.close();
    for (const ws of sockets) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('SonioxSttSession preserves and replays frames queued during drop recovery into the fresh fallback stream', async () => {
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const sockets: WebSocket[] = [];
  const receivedByPath: Array<{
    path: string;
    messages: Array<{ isBinary: boolean; data: Buffer; text: string }>;
  }> = [];
  let port = 0;
  let reconnectAttempts = 0;
  let reconnectSocket: WebSocket | null = null;
  const reconnectRejectGate = { release: () => {} };
  const reconnectRejectReady = new Promise<void>((resolve) => {
    reconnectRejectGate.release = resolve;
  });
  const freshHandshakeGate = { release: () => {} };
  const freshHandshakeReady = new Promise<void>((resolve) => {
    freshHandshakeGate.release = resolve;
  });
  let freshSocketCount = 0;

  server.on('upgrade', (req, socket, head) => {
    const path = new URL(req.url ?? '/', 'ws://127.0.0.1').pathname;
    wss.handleUpgrade(req, socket, head, (ws) => {
      sockets.push(ws);
      const record = {
        path,
        messages: [] as Array<{ isBinary: boolean; data: Buffer; text: string }>,
      };
      receivedByPath.push(record);
      ws.on('message', (raw, isBinary) => {
        const data = rawDataToBuffer(raw);
        const text = isBinary ? '' : data.toString('utf8');
        record.messages.push({ isBinary, data, text });
        if (isBinary || !text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        if (path === '/reconnect' && msg.type === 'reconnect') {
          reconnectAttempts += 1;
          reconnectSocket = ws;
          void reconnectRejectReady.then(() => {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(
                JSON.stringify({
                  error_code: 400,
                  error_type: 'reconnect_failed',
                  error_message:
                    'The reconnect token is invalid or expired. Start a new stream.',
                })
              );
              ws.close(1000);
            }
          });
          return;
        }
        if (msg.model) {
          if (path === '/transcribe-websocket' && freshSocketCount === 0) {
            freshSocketCount += 1;
            ws.send(
              JSON.stringify({
                type: 'reconnect',
                reconnect_token: 'tok-expired',
                reconnect_url: `ws://127.0.0.1:${port}/reconnect?r=expired`,
              })
            );
          } else {
            void freshHandshakeReady.then(() => {
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ type: 'pong' }));
              }
            });
          }
          return;
        }
        if (msg.type === 'ping') {
          if (path === '/reconnect') return;
          if (freshSocketCount === 0) {
            ws.send(JSON.stringify({ type: 'pong' }));
          } else {
            void freshHandshakeReady.then(() => {
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ type: 'pong' }));
              }
            });
          }
        }
      });
    });
  });

  port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve((server.address() as AddressInfo).port);
    });
  });

  let session: SonioxSttSession | null = null;
  try {
    session = await SonioxSttSession.connect({
      apiKey: 'sk_test_drop_replay',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => false,
      buildStartConfig: () =>
        buildSonioxLiveStartConfig({
          direction: 'en-to-th',
          partnerLang: 'en',
          turnMode: 'auto',
          tone: 'couple',
          enSpeakerName: 'Sten',
          thSpeakerName: 'Ploy',
          recentContext: [],
          speakerMemory: { vocabulary: [], corrections: [] },
        }),
      candidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      connectTimeoutMs: 500,
      verifyTimeoutMs: 500,
      hedgeDelayMs: 10,
      pingIntervalMs: 10_000,
      staleTimeoutMs: 10_000,
      teardownTimeoutMs: 30,
    });
    session.start({
      onMessage: () => {},
      onHealthEvent: () => {},
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      onKeepaliveTick: () => {},
      isRouterIdle: () => true,
      onBeforeAsrStallSwap: () => {},
      onBeforeSocketCommit: () => {},
    });
    await waitForCondition(
      () =>
        sockets.length >= 1 &&
        receivedByPath[0]!.messages.some((m) => m.text.includes('"model"')),
      1_000,
      'initial start'
    );
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Drop the initial socket -> native reconnect attempt begins and is held open.
    sockets[0]!.terminate();
    await waitForCondition(() => reconnectAttempts === 1, 2_000, 'reconnect attempt');

    const duringRecovery = Buffer.alloc(640, 0x51);
    session.sendAudioPcm16(duringRecovery);

    // Reject native reconnect -> fresh fallback starts and its handshake is held.
    reconnectRejectGate.release();
    await waitForCondition(
      () =>
        receivedByPath.filter(
          (r) =>
            r.path === '/transcribe-websocket' &&
            r.messages.some((m) => m.text.includes('"model"'))
        ).length >= 2,
      2_000,
      'fresh fallback socket opened'
    );
    const freshRecord = receivedByPath.filter(
      (r) =>
        r.path === '/transcribe-websocket' &&
        r.messages.some((m) => m.text.includes('"model"'))
    )[1]!;

    const duringFreshHandshake = Buffer.alloc(640, 0x52);
    session.sendAudioPcm16(duringFreshHandshake);

    freshHandshakeGate.release();
    await waitForCondition(
      () => freshRecord.messages.filter((m) => m.isBinary).length >= 2,
      2_000,
      'fresh socket received both queued frames'
    );
    const freshBinary = freshRecord.messages
      .filter((m) => m.isBinary)
      .map((m) => m.data);
    assert.equal(freshBinary.length, 2);
    assert.equal(freshBinary[0]!.equals(duringRecovery), true);
    assert.equal(freshBinary[1]!.equals(duringFreshHandshake), true);
    assert.ok(reconnectSocket !== null);
  } finally {
    session?.close();
    for (const ws of sockets) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('SonioxSttSession ignores malformed non-JSON frames for liveness so a stalled socket still times out', async () => {
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const sockets: WebSocket[] = [];
  let malformedInterval: ReturnType<typeof setInterval> | null = null;
  let handshakeResponded = false;

  const startMalformedFlood = (ws: WebSocket) => {
    if (malformedInterval) return;
    malformedInterval = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send('<html>not-json-frame</html>');
      }
    }, 15);
    malformedInterval.unref?.();
  };

  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      sockets.push(ws);
      ws.on('message', (raw, isBinary) => {
        if (isBinary) return;
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        if (msg.model && !handshakeResponded) {
          handshakeResponded = true;
          ws.send(JSON.stringify({ type: 'pong' }));
          startMalformedFlood(ws);
        }
      });
      ws.on('close', () => {
        if (malformedInterval) {
          clearInterval(malformedInterval);
          malformedInterval = null;
        }
      });
    });
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve((server.address() as AddressInfo).port);
    });
  });

  let session: SonioxSttSession | null = null;
  const messages: Array<Record<string, unknown>> = [];
  const runtimeCloses: Array<{ code: number; reason: string }> = [];
  try {
    session = await SonioxSttSession.connect({
      apiKey: 'sk_test_malformed_liveness',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => false,
      buildStartConfig: () =>
        buildSonioxLiveStartConfig({
          direction: 'en-to-th',
          partnerLang: 'en',
          turnMode: 'auto',
          tone: 'couple',
          enSpeakerName: 'Sten',
          thSpeakerName: 'Ploy',
          recentContext: [],
          speakerMemory: { vocabulary: [], corrections: [] },
        }),
      candidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      connectTimeoutMs: 500,
      verifyTimeoutMs: 20,
      hedgeDelayMs: 10,
      pingIntervalMs: 20,
      staleTimeoutMs: 100,
      asrStallTimeoutMs: 10_000,
      teardownTimeoutMs: 30,
    });
    session.start({
      onMessage: (msg) => messages.push(msg as unknown as Record<string, unknown>),
      onHealthEvent: () => {},
      onRuntimeError: () => {},
      onRuntimeClose: (code, reason) => runtimeCloses.push({ code, reason }),
      onKeepaliveTick: () => {},
      isRouterIdle: () => true,
      onBeforeAsrStallSwap: () => {},
      onBeforeSocketCommit: () => {},
    });

    await waitForCondition(
      () => sockets.length >= 1 && handshakeResponded,
      1_000,
      'handshake completed and malformed frames started'
    );
    await waitForCondition(
      () => runtimeCloses.length >= 1,
      1_500,
      'stale socket closed despite malformed frames'
    );
    assert.equal(messages.length, 0, 'malformed frames must not reach onMessage');
    assert.equal(
      sockets[0]?.readyState === WebSocket.OPEN,
      false,
      'stalled socket must be terminated'
    );
  } finally {
    if (malformedInterval) clearInterval(malformedInterval);
    session?.close();
    for (const ws of sockets) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});


test('SonioxSttSession honors SONIOX_REGION=global with zero EU attempts and defaults to EU when unset', async () => {
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const sockets: WebSocket[] = [];
  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      sockets.push(ws);
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        if (msg.model || msg.type === 'ping') {
          ws.send(JSON.stringify({ type: 'pong' }));
        }
      });
    });
  });
  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve((server.address() as AddressInfo).port);
    });
  });

  const prevRegion = process.env.SONIOX_REGION;
  const prevWsUrl = process.env.SONIOX_WS_URL;
  delete process.env.SONIOX_WS_URL;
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

  let globalSession: SonioxSttSession | null = null;
  let euSession: SonioxSttSession | null = null;
  try {
    process.env.SONIOX_REGION = 'global';
    resetSonioxSttRegionPreferenceForTests();
    const globalAttempts: string[] = [];
    globalSession = await SonioxSttSession.connect({
      apiKey: 'sk_test_region_global',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => false,
      buildStartConfig,
      webSocketFactory: (url, options) => {
        globalAttempts.push(url);
        return new WebSocket(
          `ws://127.0.0.1:${port}/transcribe-websocket`,
          options
        );
      },
      connectTimeoutMs: 500,
      verifyTimeoutMs: 20,
      hedgeDelayMs: 5_000,
      pingIntervalMs: 10_000,
      staleTimeoutMs: 10_000,
      asrStallTimeoutMs: 10_000,
      teardownTimeoutMs: 20,
    });
    assert.equal(globalSession.region, 'global');
    assert.equal(globalAttempts.length, 1);
    assert.equal(globalAttempts[0], SONIOX_GLOBAL_WS_URL);
    assert.equal(globalAttempts.includes(SONIOX_EU_WS_URL), false);
    globalSession.close();
    globalSession = null;

    delete process.env.SONIOX_REGION;
    resetSonioxSttRegionPreferenceForTests();
    const euAttempts: string[] = [];
    euSession = await SonioxSttSession.connect({
      apiKey: 'sk_test_region_eu_default',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => false,
      buildStartConfig,
      webSocketFactory: (url, options) => {
        euAttempts.push(url);
        return new WebSocket(
          `ws://127.0.0.1:${port}/transcribe-websocket`,
          options
        );
      },
      connectTimeoutMs: 500,
      verifyTimeoutMs: 20,
      hedgeDelayMs: 5_000,
      pingIntervalMs: 10_000,
      staleTimeoutMs: 10_000,
      asrStallTimeoutMs: 10_000,
      teardownTimeoutMs: 20,
    });
    assert.equal(euSession.region, 'eu');
    assert.equal(euAttempts.length, 1);
    assert.equal(euAttempts[0], SONIOX_EU_WS_URL);
    assert.equal(euAttempts.includes(SONIOX_GLOBAL_WS_URL), false);
    euSession.close();
    euSession = null;
  } finally {
    globalSession?.close();
    euSession?.close();
    if (prevRegion === undefined) {
      delete process.env.SONIOX_REGION;
    } else {
      process.env.SONIOX_REGION = prevRegion;
    }
    if (prevWsUrl === undefined) {
      delete process.env.SONIOX_WS_URL;
    } else {
      process.env.SONIOX_WS_URL = prevWsUrl;
    }
    resetSonioxSttRegionPreferenceForTests();
    for (const ws of sockets) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Soniox TTS auto region starts Global when SONIOX_REGION=global and no explicit initialRegion', async () => {
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const sockets: WebSocket[] = [];
  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      sockets.push(ws);
    });
  });
  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve((server.address() as AddressInfo).port);
    });
  });
  const prevRegion = process.env.SONIOX_REGION;
  const requestedUrls: string[] = [];
  let client: SonioxTtsWebSocketClient | null = null;
  try {
    process.env.SONIOX_REGION = 'global';
    client = new SonioxTtsWebSocketClient({
      apiKey: 'sk_test_tts_region_env',
      isClosed: () => false,
      webSocketFactory: (url, options) => {
        requestedUrls.push(url);
        return new WebSocket(`ws://127.0.0.1:${port}/tts-websocket`, options);
      },
      connectTimeoutMs: 500,
      hedgeDelayMs: 5_000,
      pingIntervalMs: 5_000,
      streamIdleTimeoutMs: 5_000,
      logPrefix: '[TestTtsRegionEnv]',
    });
    client.startStream({
      turnId: 1,
      targetLang: 'th',
      voice: 'Adrian',
      initialText: 'สวัสดี',
      textEnd: true,
      onAudio: () => {},
      onDone: () => {},
    });
    await waitForCondition(
      () => requestedUrls.length >= 1 && sockets.length >= 1,
      1_000,
      'TTS region dial'
    );
    assert.equal(requestedUrls.length, 1);
    assert.equal(requestedUrls[0], SONIOX_TTS_GLOBAL_WS_URL);
  } finally {
    client?.close();
    if (prevRegion === undefined) {
      delete process.env.SONIOX_REGION;
    } else {
      process.env.SONIOX_REGION = prevRegion;
    }
    for (const ws of sockets) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('SonioxSttSession treats soft far-field PCM (rms ~0.002) as active non-silent speech', async () => {
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const sockets: WebSocket[] = [];
  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      sockets.push(ws);
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        if (msg.model || msg.type === 'ping') {
          ws.send(JSON.stringify({ type: 'pong' }));
        }
      });
    });
  });
  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve((server.address() as AddressInfo).port);
    });
  });
  let session: SonioxSttSession | null = null;
  try {
    session = await SonioxSttSession.connect({
      apiKey: 'sk_test_soft_speech',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => false,
      buildStartConfig: () =>
        buildSonioxLiveStartConfig({
          direction: 'auto',
          partnerLang: 'en',
          turnMode: 'auto',
          tone: 'couple',
          enSpeakerName: 'Sten',
          thSpeakerName: 'Ploy',
          recentContext: [],
          speakerMemory: { vocabulary: [], corrections: [] },
        }),
      candidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      connectTimeoutMs: 500,
      verifyTimeoutMs: 20,
      pingIntervalMs: 10_000,
      staleTimeoutMs: 10_000,
      asrStallTimeoutMs: 10_000,
    });
    session.start({
      onMessage: () => {},
      onHealthEvent: () => {},
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      onKeepaliveTick: () => {},
      isRouterIdle: () => true,
      onBeforeAsrStallSwap: () => {},
      onBeforeSocketCommit: () => {},
    });
    const softPcm = Buffer.alloc(320);
    for (let i = 0; i < 160; i++) {
      softPcm.writeInt16LE(i % 2 === 0 ? 90 : -90, i * 2);
    }
    session.sendAudioBase64(softPcm.toString('base64'));
    const internal = session as unknown as {
      lastNonSilentAudioSentAt: number;
      nonSilentAudioFrameSeq: number;
    };
    assert.ok(internal.lastNonSilentAudioSentAt > 0, 'soft rms~0.0027 audio must count as active speech');
    assert.equal(internal.nonSilentAudioFrameSeq, 1);
  } finally {
    session?.close();
    for (const ws of sockets) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('SonioxSttSession with explicit SONIOX_REGION=global never probes EU on failure', async () => {
  const prevRegion = process.env.SONIOX_REGION;
  const prevWsUrl = process.env.SONIOX_WS_URL;
  delete process.env.SONIOX_WS_URL;
  process.env.SONIOX_REGION = 'global';
  resetSonioxSttRegionPreferenceForTests();
  const attempts: string[] = [];
  try {
    await assert.rejects(() =>
      SonioxSttSession.connect({
        apiKey: 'sk_test_region_global_no_hedge',
        inputSampleRate: 16000,
        ambientNoisy: false,
        isAborted: () => false,
        buildStartConfig: () =>
          buildSonioxLiveStartConfig({
            direction: 'auto',
            partnerLang: 'en',
            turnMode: 'auto',
            tone: 'couple',
            enSpeakerName: 'Sten',
            thSpeakerName: 'Ploy',
            recentContext: [],
            speakerMemory: { vocabulary: [], corrections: [] },
          }),
        webSocketFactory: (url) => {
          attempts.push(url);
          throw new Error('401 API_KEY_INVALID');
        },
        connectTimeoutMs: 300,
        verifyTimeoutMs: 20,
        hedgeDelayMs: 10,
        pingIntervalMs: 10_000,
        staleTimeoutMs: 10_000,
        asrStallTimeoutMs: 10_000,
      })
    );
    assert.deepEqual(attempts, [SONIOX_GLOBAL_WS_URL]);
    assert.equal(attempts.includes(SONIOX_EU_WS_URL), false);
  } finally {
    if (prevRegion === undefined) delete process.env.SONIOX_REGION;
    else process.env.SONIOX_REGION = prevRegion;
    if (prevWsUrl === undefined) delete process.env.SONIOX_WS_URL;
    else process.env.SONIOX_WS_URL = prevWsUrl;
    resetSonioxSttRegionPreferenceForTests();
  }
});

test('Soniox TTS client with explicit SONIOX_REGION=global/eu never hedges to the mismatched region and reports reconnects', async () => {
  const prevRegion = process.env.SONIOX_REGION;
  try {
    process.env.SONIOX_REGION = 'global';
    const globalAttempts: string[] = [];
    const globalClient = new SonioxTtsWebSocketClient({
      apiKey: 'sk_test_tts_region_global_only',
      isClosed: () => false,
      webSocketFactory: (url) => {
        globalAttempts.push(url);
        throw new Error('401 API_KEY_INVALID');
      },
      connectTimeoutMs: 200,
      hedgeDelayMs: 5,
    });
    let done = false;
    globalClient.startStream({
      turnId: 1,
      targetLang: 'th',
      voice: 'Adrian',
      initialText: 'สวัสดี',
      textEnd: true,
      onAudio: () => {},
      onDone: () => {
        done = true;
      },
    });
    await waitForCondition(() => done, 1_000, 'global-only TTS failure');
    assert.deepEqual(globalAttempts, [SONIOX_TTS_GLOBAL_WS_URL]);
    assert.equal(globalAttempts.includes(SONIOX_TTS_EU_WS_URL), false);
    globalClient.close();

    process.env.SONIOX_REGION = 'eu';
    const euAttempts: string[] = [];
    const euClient = new SonioxTtsWebSocketClient({
      apiKey: 'sk_test_tts_region_eu_only',
      isClosed: () => false,
      webSocketFactory: (url) => {
        euAttempts.push(url);
        throw new Error('401 API_KEY_INVALID');
      },
      connectTimeoutMs: 200,
      hedgeDelayMs: 5,
    });
    let euDone = false;
    euClient.startStream({
      turnId: 1,
      targetLang: 'th',
      voice: 'Adrian',
      initialText: 'สวัสดี',
      textEnd: true,
      onAudio: () => {},
      onDone: () => {
        euDone = true;
      },
    });
    await waitForCondition(() => euDone, 1_000, 'eu-only TTS failure');
    assert.deepEqual(euAttempts, [SONIOX_TTS_EU_WS_URL]);
    assert.equal(euAttempts.includes(SONIOX_TTS_GLOBAL_WS_URL), false);
    euClient.close();
  } finally {
    if (prevRegion === undefined) delete process.env.SONIOX_REGION;
    else process.env.SONIOX_REGION = prevRegion;
  }
});

test('Soniox TTS client fires onReconnect when recycling to a fresh replacement socket', async () => {
  clearWarmSonioxTtsPoolForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const sockets: WebSocket[] = [];
  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      sockets.push(ws);
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        if (msg.model) {
          ws.send(
            JSON.stringify({
              stream_id: msg.stream_id,
              audio_end: true,
              terminated: true,
            })
          );
        }
      });
    });
  });
  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve((server.address() as AddressInfo).port);
    });
  });
  let reconnects = 0;
  const client = new SonioxTtsWebSocketClient({
    apiKey: 'sk_test_tts_reconnect_counter',
    isClosed: () => false,
    candidateUrls: [`ws://127.0.0.1:${port}/tts-websocket`],
    webSocketFactory: (url, options) => new WebSocket(url, options),
    warmPool: false,
    connectTimeoutMs: 500,
    pingIntervalMs: 5_000,
    streamIdleTimeoutMs: 5_000,
    onReconnect: () => {
      reconnects += 1;
    },
  });
  try {
    let done = false;
    client.startStream({
      turnId: 1,
      targetLang: 'th',
      voice: 'Adrian',
      initialText: 'สวัสดี',
      textEnd: true,
      onAudio: () => {},
      onDone: () => {
        done = true;
      },
    });
    await waitForCondition(() => done, 1_000, 'initial TTS stream done');
    assert.equal(reconnects, 0);
    await waitForCondition(() => sockets.length === 1, 500, 'first socket');
    // Simulate a dirty/aged idle socket reconnect opening a replacement socket.
    client['socketOpenedAt'] = Date.now() - 10 * 60 * 1000;
    assert.equal(client.recycleIfIdleAndDirtyOrAged(), true);
    await waitForCondition(() => sockets.length >= 2, 1_000, 'replacement socket');
    assert.equal(reconnects, 1);
  } finally {
    client.close();
    clearWarmSonioxTtsPoolForTests();
    for (const ws of sockets) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Soniox TTS warm pool reuses one parked socket across clients and evicts it on idle TTL', async () => {
  clearWarmSonioxTtsPoolForTests();
  assert.equal(SONIOX_TTS_WARM_POOL_IDLE_TTL_MS, 25_000);
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const sockets: WebSocket[] = [];
  const receivedBySocket: Array<Array<Record<string, unknown>>> = [];
  const closedSockets = new Set<number>();
  let upgradeCount = 0;

  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      const socketIndex = sockets.length;
      upgradeCount += 1;
      sockets.push(ws);
      const msgs: Array<Record<string, unknown>> = [];
      receivedBySocket.push(msgs);
      ws.on('close', () => {
        closedSockets.add(socketIndex);
      });
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        msgs.push(msg);
        if (msg.model) {
          const streamId =
            typeof msg.stream_id === 'string' ? msg.stream_id : '';
          ws.send(
            JSON.stringify({
              stream_id: streamId,
              audio_end: true,
              terminated: true,
            })
          );
        }
      });
    });
  });
  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve((server.address() as AddressInfo).port);
    });
  });
  const localUrl = `ws://127.0.0.1:${port}/tts-websocket`;

  const makeClient = (apiKey: string, extra?: { warmPool?: boolean }) => {
    const factoryUrls: string[] = [];
    const client = new SonioxTtsWebSocketClient({
      apiKey,
      isClosed: () => false,
      candidateUrls: [localUrl],
      webSocketFactory: (url, options) => {
        factoryUrls.push(url);
        return new WebSocket(url, options);
      },
      connectTimeoutMs: 500,
      hedgeDelayMs: 10,
      pingIntervalMs: 5_000,
      streamIdleTimeoutMs: 5_000,
      warmPoolIdleTtlMs: 80,
      logPrefix: '[TestWarmPool]',
      ...extra,
    });
    return { client, factoryUrls };
  };

  const a = makeClient('sk_test_warm_pool', { warmPool: true });
  const b = makeClient('sk_test_warm_pool', { warmPool: true });
  try {
    let doneA: SonioxTtsStreamResult | null = null;
    a.client.startStream({
      turnId: 1,
      targetLang: 'th',
      voice: 'Adrian',
      initialText: 'สวัสดี',
      textEnd: true,
      onAudio: () => {},
      onDone: (result) => {
        doneA = result;
      },
    });
    await waitForCondition(() => doneA != null, 1_000, 'client A done');
    assert.equal(doneA!.hadError, false);
    assert.equal(a.factoryUrls.length, 1);
    assert.equal(upgradeCount, 1);
    a.client.close();
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(sockets[0]?.readyState, WebSocket.OPEN);

    let doneB: SonioxTtsStreamResult | null = null;
    b.client.startStream({
      turnId: 2,
      targetLang: 'en',
      voice: 'Adrian',
      initialText: 'Hello',
      textEnd: true,
      onAudio: () => {},
      onDone: (result) => {
        doneB = result;
      },
    });
    await waitForCondition(() => doneB != null, 1_000, 'client B done');
    assert.equal(doneB!.hadError, false);
    assert.equal(b.factoryUrls.length, 0);
    assert.equal(upgradeCount, 1);
    const secondConfig = receivedBySocket[0]!.find(
      (msg) => msg.model && msg.stream_id === 'fast-t2-2'
    );
    assert.ok(secondConfig, 'reused warm socket must receive fresh stream config');
    b.client.close();

    await waitForCondition(
      () => closedSockets.has(0),
      1_000,
      'warm socket TTL eviction'
    );
  } finally {
    clearWarmSonioxTtsPoolForTests();
    for (const ws of sockets) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Soniox TTS warm pool stays disabled for custom transports unless opted in and never parks dirty or active sockets', async () => {
  clearWarmSonioxTtsPoolForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const sockets: WebSocket[] = [];
  const receivedBySocket: Array<Array<Record<string, unknown>>> = [];
  let upgradeCount = 0;

  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      const socketIndex = sockets.length;
      upgradeCount += 1;
      sockets.push(ws);
      const msgs: Array<Record<string, unknown>> = [];
      receivedBySocket.push(msgs);
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        msgs.push(msg);
        if (!msg.model) return;
        const streamId = typeof msg.stream_id === 'string' ? msg.stream_id : '';
        if (socketIndex === 2) {
          ws.send(
            JSON.stringify({
              stream_id: streamId,
              error_code: 500,
              error_message: 'fatal TTS failure',
            })
          );
          return;
        }
        if (socketIndex === 4) {
          // Keep the cancel-scenario stream active until the client cancels it.
          return;
        }
        ws.send(
          JSON.stringify({
            stream_id: streamId,
            audio_end: true,
            terminated: true,
          })
        );
      });
    });
  });
  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve((server.address() as AddressInfo).port);
    });
  });
  const localUrl = `ws://127.0.0.1:${port}/tts-websocket`;
  const makeClient = (apiKey: string, extra?: { warmPool?: boolean }) => {
    const factoryUrls: string[] = [];
    const client = new SonioxTtsWebSocketClient({
      apiKey,
      isClosed: () => false,
      candidateUrls: [localUrl],
      webSocketFactory: (url, options) => {
        factoryUrls.push(url);
        return new WebSocket(url, options);
      },
      connectTimeoutMs: 500,
      hedgeDelayMs: 10,
      pingIntervalMs: 5_000,
      streamIdleTimeoutMs: 5_000,
      warmPoolIdleTtlMs: 5_000,
      logPrefix: '[TestWarmPoolDisabled]',
      ...extra,
    });
    return { client, factoryUrls };
  };

  try {
    // Default-off with custom factory/candidateUrls: close must not park the socket.
    const plainA = makeClient('sk_test_warm_off');
    let plainADone: SonioxTtsStreamResult | null = null;
    plainA.client.startStream({
      turnId: 1,
      targetLang: 'th',
      voice: 'Adrian',
      initialText: 'One',
      textEnd: true,
      onAudio: () => {},
      onDone: (result) => {
        plainADone = result;
      },
    });
    await waitForCondition(() => plainADone != null, 1_000, 'plain A done');
    plainA.client.close();
    await new Promise((resolve) => setTimeout(resolve, 25));

    const plainB = makeClient('sk_test_warm_off');
    let plainBDone: SonioxTtsStreamResult | null = null;
    plainB.client.startStream({
      turnId: 2,
      targetLang: 'th',
      voice: 'Adrian',
      initialText: 'Two',
      textEnd: true,
      onAudio: () => {},
      onDone: (result) => {
        plainBDone = result;
      },
    });
    await waitForCondition(() => plainBDone != null, 1_000, 'plain B done');
    plainB.client.close();
    assert.equal(plainB.factoryUrls.length, 1);
    assert.equal(upgradeCount, 2);

    // Opted-in warm client: connection error marks socket dirty and must not park it.
    const dirtyClient = makeClient('sk_test_warm_dirty', { warmPool: true });
    let dirtyDone: SonioxTtsStreamResult | null = null;
    dirtyClient.client.startStream({
      turnId: 1,
      targetLang: 'th',
      voice: 'Adrian',
      initialText: 'Dirty',
      textEnd: true,
      onAudio: () => {},
      onDone: (result) => {
        dirtyDone = result;
      },
    });
    await waitForCondition(() => dirtyDone != null, 1_000, 'dirty done');
    assert.equal(dirtyDone!.hadError, true);
    dirtyClient.client.close();
    await new Promise((resolve) => setTimeout(resolve, 25));

    const afterDirty = makeClient('sk_test_warm_dirty', { warmPool: true });
    let afterDirtyDone: SonioxTtsStreamResult | null = null;
    afterDirty.client.startStream({
      turnId: 2,
      targetLang: 'th',
      voice: 'Adrian',
      initialText: 'After dirty',
      textEnd: true,
      onAudio: () => {},
      onDone: (result) => {
        afterDirtyDone = result;
      },
    });
    await waitForCondition(
      () => afterDirtyDone != null,
      1_000,
      'after dirty done'
    );
    afterDirty.client.close();
    // The dirty stream error auto-recycled and prewarmed a clean socket; afterDirty
    // claimed the clean prewarmed/parked socket without opening another connection.
    assert.equal(afterDirty.factoryUrls.length, 0);
    assert.equal(upgradeCount, 4);

    // Opted-in warm client cancelled mid-stream must not park its socket either.
    const cancelClient = makeClient('sk_test_warm_cancel', { warmPool: true });
    let cancelDone: SonioxTtsStreamResult | null = null;
    cancelClient.client.startStream({
      turnId: 1,
      targetLang: 'th',
      voice: 'Adrian',
      initialText: 'Cancel me',
      textEnd: false,
      onAudio: () => {},
      onDone: (result) => {
        cancelDone = result;
      },
    });
    await waitForCondition(
      () => receivedBySocket[4]?.some((msg) => msg.model) === true,
      1_000,
      'cancel stream config'
    );
    cancelClient.client.cancelTurn(1);
    assert.equal(cancelDone!.hadError, false);
    await waitForCondition(
      () => cancelClient.factoryUrls.length >= 2 && sockets.length >= 6,
      1_000,
      'cancel self-heal prewarmed replacement socket'
    );
    await new Promise((resolve) => setTimeout(resolve, 25));
    cancelClient.client.close();
    await new Promise((resolve) => setTimeout(resolve, 25));

    const afterCancel = makeClient('sk_test_warm_cancel', { warmPool: true });
    let afterCancelDone: SonioxTtsStreamResult | null = null;
    afterCancel.client.startStream({
      turnId: 2,
      targetLang: 'th',
      voice: 'Adrian',
      initialText: 'Fresh socket',
      textEnd: true,
      onAudio: () => {},
      onDone: (result) => {
        afterCancelDone = result;
      },
    });
    await waitForCondition(
      () => afterCancelDone != null,
      1_000,
      'after cancel done'
    );
    afterCancel.client.close();
    // Mid-stream cancel auto-recycled the dirty socket + prewarmed a clean one; afterCancel
    // reused that clean socket without another connection.
    assert.equal(afterCancel.factoryUrls.length, 0);
    assert.equal(upgradeCount, 6);
  } finally {
    clearWarmSonioxTtsPoolForTests();
    for (const ws of sockets) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('SonioxSttSession notifyTurnIdle rotates a due fresh stream immediately without waiting for keepalive', async () => {
  assert.equal(SONIOX_STT_MAX_PROCESSING_LAG_MS, 3_500);
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const startPayloads: Array<Record<string, unknown>> = [];
  const sockets: WebSocket[] = [];

  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      sockets.push(ws);
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        if (msg.model) {
          startPayloads.push(msg);
          return;
        }
        if (msg.type === 'ping') {
          ws.send(JSON.stringify({ type: 'pong' }));
        }
      });
    });
  });
  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve((server.address() as AddressInfo).port);
    });
  });

  let session: SonioxSttSession | null = null;
  try {
    session = await SonioxSttSession.connect({
      apiKey: 'sk_test_notify_idle',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => false,
      buildStartConfig: () =>
        buildSonioxLiveStartConfig({
          direction: 'auto',
          partnerLang: 'en',
          turnMode: 'auto',
          tone: 'couple',
          enSpeakerName: 'Sten',
          thSpeakerName: 'Ploy',
          recentContext: [],
          speakerMemory: { vocabulary: [], corrections: [] },
        }),
      candidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      connectTimeoutMs: 500,
      verifyTimeoutMs: 20,
      hedgeDelayMs: 10,
      pingIntervalMs: 60_000,
      staleTimeoutMs: 10_000,
      asrStallTimeoutMs: 10_000,
      refreshIdleDelayMs: 1,
      maxSessionMs: 70,
      maxBufferedBytes: 512_000,
    });
    session.start({
      onMessage: () => {},
      onHealthEvent: () => {},
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      onKeepaliveTick: () => {},
      isRouterIdle: () => true,
      isPlaybackOrAgentTextActive: () => false,
      onBeforeAsrStallSwap: () => {},
      onBeforeSocketCommit: () => {},
    });
    await waitForCondition(
      () => startPayloads.length >= 1,
      1_000,
      'initial STT stream connected'
    );
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(sockets.length, 1, 'keepalive interval is far away; no rotation yet');

    session.notifyTurnIdle();
    await waitForCondition(
      () => sockets.length >= 2 && startPayloads.length >= 2,
      1_500,
      'notifyTurnIdle periodic fresh rotation'
    );
    const rotated = startPayloads[1]!;
    assert.equal(rotated.reconnect_token, undefined);
    assert.equal(rotated.last_request, undefined);
    assert.equal(rotated.model, 'stt-rt-v6');
  } finally {
    session?.close();
    for (const ws of sockets) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('SonioxTtsWebSocketClient recycles dirty or aged idle sockets and prewarms clean replacement without disturbing active streams', async () => {
  clearWarmSonioxTtsPoolForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const sockets: WebSocket[] = [];
  const closedIndices = new Set<number>();
  const configsBySocket: Array<Array<string>> = [];
  const heldByStreamId = new Map<string, string>();

  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      const socketIndex = sockets.length;
      sockets.push(ws);
      configsBySocket.push([]);
      ws.on('close', () => {
        closedIndices.add(socketIndex);
      });
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        if (!msg.model || typeof msg.stream_id !== 'string') return;
        const streamId = msg.stream_id;
        configsBySocket[socketIndex]!.push(streamId);
        if (streamId.includes('-t1-') || streamId.includes('-t3-')) {
          heldByStreamId.set(streamId, 'held');
          return;
        }
        ws.send(
          JSON.stringify({
            stream_id: streamId,
            audio_end: true,
            terminated: true,
          })
        );
      });
    });
  });
  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve((server.address() as AddressInfo).port);
    });
  });
  const localUrl = `ws://127.0.0.1:${port}/tts-websocket`;
  const factoryUrls: string[] = [];
  const client = new SonioxTtsWebSocketClient({
    apiKey: 'sk_test_tts_self_heal',
    isClosed: () => false,
    candidateUrls: [localUrl],
    webSocketFactory: (url, options) => {
      factoryUrls.push(url);
      return new WebSocket(url, options);
    },
    warmPool: false,
    connectTimeoutMs: 500,
    hedgeDelayMs: 10,
    pingIntervalMs: 5_000,
    streamIdleTimeoutMs: 5_000,
    logPrefix: '[TestTtsSelfHeal]',
  });
  try {
    let done1: SonioxTtsStreamResult | null = null;
    client.startStream({
      turnId: 1,
      targetLang: 'th',
      voice: 'Adrian',
      initialText: 'طلب',
      textEnd: true,
      onAudio: () => {},
      onDone: (result) => {
        done1 = result;
      },
    });
    await waitForCondition(
      () => configsBySocket[0]?.some((id) => id.includes('-t1-')) === true,
      1_000,
      'turn 1 active config'
    );
    assert.equal(
      client.recycleIfIdleAndDirtyOrAged(0),
      false,
      'active stream must block recycle'
    );
    assert.equal(sockets[0]?.readyState, WebSocket.OPEN);
    const heldStreamId = configsBySocket[0]!.find((id) => id.includes('-t1-'))!;
    assert.equal(heldByStreamId.has(heldStreamId), true);
    sockets[0].send(
      JSON.stringify({
        stream_id: heldStreamId,
        audio_end: true,
        terminated: true,
      })
    );
    await waitForCondition(() => done1 != null, 1_000, 'turn 1 done');
    assert.equal(done1!.hadError, false);
    assert.equal(factoryUrls.length, 1);

    // Aged idle socket: detach + prewarm a spotless replacement immediately.
    assert.equal(client.recycleIfIdleAndDirtyOrAged(0), true);
    await waitForCondition(
      () => factoryUrls.length === 2 && sockets.length >= 2,
      1_000,
      'prewarmed replacement socket'
    );
    await waitForCondition(
      () => closedIndices.has(0),
      1_000,
      'aged socket closed'
    );

    let done2: SonioxTtsStreamResult | null = null;
    client.startStream({
      turnId: 2,
      targetLang: 'th',
      voice: 'Adrian',
      initialText: 'ใหม่',
      textEnd: true,
      onAudio: () => {},
      onDone: (result) => {
        done2 = result;
      },
    });
    await waitForCondition(() => done2 != null, 1_000, 'turn 2 done');
    assert.equal(done2!.hadError, false);
    assert.equal(factoryUrls.length, 2);
    assert.equal(
      configsBySocket[1]?.some((id) => id.includes('-t2-')),
      true
    );

    // Clean fresh socket below max age must stay untouched.
    assert.equal(client.recycleIfIdleAndDirtyOrAged(60_000), false);
    assert.equal(factoryUrls.length, 2);

    // Mid-stream cancel dirties the socket and auto-recycles + prewarms cleanly.
    let done3: SonioxTtsStreamResult | null = null;
    client.startStream({
      turnId: 3,
      targetLang: 'th',
      voice: 'Adrian',
      initialText: 'ยกเลิก',
      textEnd: false,
      onAudio: () => {},
      onDone: (result) => {
        done3 = result;
      },
    });
    await waitForCondition(
      () => configsBySocket[1]?.some((id) => id.includes('-t3-')) === true,
      1_000,
      'turn 3 active config'
    );
    client.cancelTurn(3);
    assert.equal(done3!.hadError, false);
    await waitForCondition(
      () => factoryUrls.length === 3 && sockets.length >= 3,
      1_000,
      'dirty cancel self-heal prewarm'
    );
    await waitForCondition(
      () => closedIndices.has(1),
      1_000,
      'dirty socket closed'
    );
  } finally {
    client.close();
    clearWarmSonioxTtsPoolForTests();
    for (const ws of sockets) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('SonioxSttSession connect does not try backup STT region or warn when client aborts during candidate 0 handshake', async () => {
  const attemptedUrls: string[] = [];
  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };
  let aborted = false;
  try {
    await assert.rejects(
      () =>
        SonioxSttSession.connect({
          apiKey: 'sk_test_aborted_handshake',
          inputSampleRate: 16000,
          ambientNoisy: false,
          isAborted: () => aborted,
          buildStartConfig: () =>
            buildSonioxLiveStartConfig({
              direction: 'auto',
              partnerLang: 'en',
              turnMode: 'auto',
              tone: 'couple',
              enSpeakerName: 'Sten',
              thSpeakerName: 'Ploy',
              recentContext: [],
              speakerMemory: { vocabulary: [], corrections: [] },
            }),
          candidateUrls: [
            'wss://stt-rt.eu.soniox.com/transcribe-websocket',
            'wss://stt-rt.soniox.com/transcribe-websocket',
          ],
          webSocketFactory: (url) => {
            attemptedUrls.push(url);
            if (attemptedUrls.length === 1) {
              aborted = true;
              throw new Error('Client disconnected during Soniox Live handshake.');
            }
            throw new Error('backup region must not be attempted after abort');
          },
          connectTimeoutMs: 500,
          verifyTimeoutMs: 20,
          hedgeDelayMs: 5_000,
        }),
      /Client disconnected/i
    );
  } finally {
    console.warn = origWarn;
  }
  assert.deepEqual(attemptedUrls, [
    'wss://stt-rt.eu.soniox.com/transcribe-websocket',
  ]);
  assert.equal(
    warnings.some((line) => /trying backup region/i.test(line)),
    false,
    `unexpected backup warning: ${warnings.join(' | ')}`
  );
});

test('proactive STT rotation defers while a real SonioxLanguageLaneRouter holds a Thai clause, then flushes with zero dropped transcript', async () => {
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const startPayloads: Array<Record<string, unknown>> = [];
  const sockets: WebSocket[] = [];

  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      sockets.push(ws);
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        if (msg.model) {
          startPayloads.push(msg);
          return;
        }
        if (msg.type === 'ping') {
          ws.send(JSON.stringify({ type: 'pong' }));
        }
      });
    });
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve((server.address() as AddressInfo).port);
    });
  });

  const dispatched: Array<{ turnId: number; text: string; lane?: string }> = [];
  const transcripts: Array<{ turnId: number; text: string }> = [];
  const emptyCompleted: number[] = [];
  const router = new SonioxLanguageLaneRouter({
    direction: 'auto',
    partnerLang: 'en',
    turnMode: 'auto',
    callbacks: {
      onInputTranscript: (text, turnId) => transcripts.push({ turnId, text }),
      onDispatchTurn: (turn, turnId, lane) =>
        dispatched.push({ turnId, text: turn.text, lane }),
      onEmptyTurnComplete: (turnId) => emptyCompleted.push(turnId),
    },
  });
  let session: SonioxSttSession | null = null;
  try {
    session = await SonioxSttSession.connect({
      apiKey: 'sk_test_router_rotation',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => false,
      buildStartConfig: () =>
        buildSonioxLiveStartConfig({
          direction: 'auto',
          partnerLang: 'en',
          turnMode: 'auto',
          tone: 'couple',
          enSpeakerName: 'Sten',
          thSpeakerName: 'Ploy',
          recentContext: [],
          speakerMemory: { vocabulary: [], corrections: [] },
        }),
      candidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      connectTimeoutMs: 500,
      verifyTimeoutMs: 20,
      hedgeDelayMs: 10,
      pingIntervalMs: 15,
      staleTimeoutMs: 10_000,
      asrStallTimeoutMs: 10_000,
      refreshIdleDelayMs: 1,
      maxSessionMs: 60,
      maxBufferedBytes: 512_000,
    });

    session.start({
      onMessage: () => {},
      onHealthEvent: () => {},
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      onKeepaliveTick: () => {},
      isRouterIdle: () =>
        !router.hasPendingHold() && !router.hasPendingText(),
      isPlaybackOrAgentTextActive: () => false,
      onBeforeAsrStallSwap: () => {
        router.flushBeforeSocketSwap();
      },
      onBeforeSocketCommit: (reason) => {
        if (reason === 'periodic-session-refresh' || reason === 'asr_stall') {
          router.flushBeforeSocketSwap();
        }
      },
      onSessionRotated: () => {},
    });

    await waitForCondition(
      () => startPayloads.length >= 1,
      1_000,
      'first router rotation socket connected'
    );

    // A real Thai clause ending in a dangling connector enters the lane coalescer hold.
    router.pushMessage({
      tokens: [
        { text: 'ไปกินข้าวก็เลย', is_final: true, language: 'th' },
        { text: '<end>', is_final: true },
      ],
    });
    assert.equal(router.hasPendingHold(), true);
    assert.equal(dispatched.length, 0);
    assert.deepEqual(transcripts, [{ turnId: 1, text: 'ไปกินข้าวก็เลย' }]);

    // Past maxSessionMs while the router holds the Thai clause: rotation must defer
    // across several keepalive ticks instead of swapping the socket underneath it.
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(
      sockets.length,
      1,
      'proactive rotation must defer while hasPendingHold() is true'
    );
    assert.equal(dispatched.length, 0);

    // Flushing the hold dispatches the intact Thai transcript exactly once.
    router.flushPendingNow();
    assert.equal(router.hasPendingHold(), false);
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0]?.turnId, 1);
    assert.equal(dispatched[0]?.text, 'ไปกินข้าวก็เลย');
    assert.equal(dispatched[0]?.lane, 'th');
    assert.deepEqual(emptyCompleted, []);

    // Now idle: notifyTurnIdle rotates cleanly; the commit hook flushes nothing extra
    // and the held Thai transcript is never dropped or duplicated by the swap.
    session.notifyTurnIdle();
    await waitForCondition(
      () => sockets.length >= 2 && startPayloads.length >= 2,
      2_000,
      'fresh stream rotation after router flush'
    );
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0]?.text, 'ไปกินข้าวก็เลย');
    assert.deepEqual(transcripts, [{ turnId: 1, text: 'ไปกินข้าวก็เลย' }]);
    assert.deepEqual(emptyCompleted, []);
    const rotated = startPayloads[1]!;
    assert.equal(rotated.reconnect_token, undefined);
    assert.equal(rotated.last_request, undefined);
    assert.equal(rotated.model, 'stt-rt-v6');
  } finally {
    session?.close();
    router.dispose();
    for (const ws of sockets) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

