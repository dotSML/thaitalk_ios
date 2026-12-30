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
  SONIOX_STT_FORCED_FRESH_ROTATION_MAX_WAIT_MS,
  SONIOX_STT_HARD_ROTATE_AFTER_MS,
  SONIOX_STT_IDLE_DECODER_RESET_MS,
  SONIOX_STT_KEEPALIVE_INTERVAL_MS,
  SONIOX_STT_MAX_PROCESSING_LAG_MS,
  SONIOX_STT_NO_ACCEPTED_TOKEN_STALL_MS,
  SONIOX_STT_ZERO_TOKEN_SPEECH_STALL_MS,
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

interface TestSttSocketServer {
  port: number;
  sockets: WebSocket[];
  close: () => Promise<void>;
}

async function listenTestServer(server: http.Server): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve((server.address() as AddressInfo).port);
    });
  });
}

async function startTestWebSocketServer(
  onConnection: (
    ws: WebSocket,
    req: http.IncomingMessage,
    socketNumber: number
  ) => void,
  onUpgrade?: (req: http.IncomingMessage) => void
): Promise<TestSttSocketServer> {
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const sockets: WebSocket[] = [];
  server.on('upgrade', (req, socket, head) => {
    onUpgrade?.(req);
    wss.handleUpgrade(req, socket, head, (ws) => {
      sockets.push(ws);
      onConnection(ws, req, sockets.length);
    });
  });
  const port = await listenTestServer(server);
  return {
    port,
    sockets,
    close: async () => {
      for (const ws of sockets) {
        try {
          ws.terminate();
        } catch {
          // ignore
        }
      }
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function teardownTestSttServer(
  closeable: { close: () => void } | null | undefined,
  server: TestSttSocketServer,
  beforeServerClose?: () => void
): Promise<void> {
  closeable?.close();
  beforeServerClose?.();
  await server.close();
}

function makeSttStartConfig(
  overrides: Partial<Parameters<typeof buildSonioxLiveStartConfig>[0]> = {}
) {
  return buildSonioxLiveStartConfig({
    direction: 'auto',
    partnerLang: 'en',
    turnMode: 'auto',
    tone: 'couple',
    enSpeakerName: 'Sten',
    thSpeakerName: 'Ploy',
    recentContext: [],
    speakerMemory: { vocabulary: [], corrections: [] },
    ...overrides,
  });
}

function makeBasicSttHandlers(overrides: Partial<{
  onMessage: (msg: unknown) => void;
  onHealthEvent: (event: unknown) => void;
  onRuntimeError: (message: string) => void;
  onRuntimeClose: (code: number, reason: string) => void;
  onKeepaliveTick: () => void;
  isRouterIdle: () => boolean;
  isPlaybackOrAgentTextActive: () => boolean;
  onBeforeAsrStallSwap: () => void;
  onBeforeSocketCommit: (
    reason: 'asr_stall' | 'memory_refresh' | 'session_rotation' | 'periodic-session-refresh'
  ) => void;
  onSessionRotated: () => void;
  onSttReconnect: () => void;
}> = {}) {
  return {
    onMessage: () => {},
    onHealthEvent: () => {},
    onRuntimeError: () => {},
    onRuntimeClose: () => {},
    onKeepaliveTick: () => {},
    isRouterIdle: () => true,
    isPlaybackOrAgentTextActive: () => false,
    onBeforeAsrStallSwap: () => {},
    onBeforeSocketCommit: () => {},
    ...overrides,
  };
}

function connectTestSttSession(
  port: number,
  overrides: Partial<Parameters<typeof SonioxSttSession.connect>[0]> = {}
): Promise<SonioxSttSession> {
  return SonioxSttSession.connect({
    apiKey: 'sk_test_session',
    inputSampleRate: 16000,
    ambientNoisy: false,
    isAborted: () => false,
    buildStartConfig: makeSttStartConfig,
    candidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
    connectTimeoutMs: 500,
    verifyTimeoutMs: 20,
    hedgeDelayMs: 10,
    ...overrides,
  });
}

test('SonioxSttSession recycles a fresh stream when total processed audio falls persistently behind sent audio', async () => {
  const startPayloads: Array<Record<string, unknown>> = [];
  const healthEvents: Array<Record<string, unknown>> = [];

  const server = await startTestWebSocketServer((ws, _req, socketIndex) => {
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
  const { port, sockets } = server;

  let session: SonioxSttSession | null = null;
  try {
    session = await connectTestSttSession(port, {
      apiKey: 'sk_test_lag',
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
    await teardownTestSttServer(session, server);
  }
});

test('SonioxSttSession sends agent_text and resets stale reconnect metadata on a fresh memory refresh stream', async () => {
  const startPayloads: Array<Record<string, unknown>> = [];
  const agentTextFrames: Array<Record<string, unknown>> = [];

  const server = await startTestWebSocketServer((ws, _req, socketNumber) => {
    const isFirstSocket = socketNumber === 1;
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
  const { port, sockets } = server;

  const messages: Array<Record<string, unknown>> = [];
  let session: SonioxSttSession | null = null;
  try {
    session = await connectTestSttSession(port, {
      apiKey: 'sk_test_session',
      pingIntervalMs: 5_000,
      staleTimeoutMs: 10_000,
      asrStallTimeoutMs: 10_000,
      refreshIdleDelayMs: 1,
      maxBufferedBytes: 512_000,
    });

    session.start(
      makeBasicSttHandlers({
        onMessage: (msg) =>
          messages.push(msg as Record<string, unknown>),
      })
    );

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
    await teardownTestSttServer(session, server);
  }
});

test('SonioxSttSession periodically rotates fresh stream only during idle quiet boundaries', async () => {
  const startPayloads: Array<Record<string, unknown>> = [];

  const server = await startTestWebSocketServer((ws, _req, socketIndex) => {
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
  const { port, sockets } = server;
  let session: SonioxSttSession | null = null;
  try {
    let routerIdle = false;
    session = await connectTestSttSession(port, {
      apiKey: 'sk_test_periodic',
      pingIntervalMs: 15,
      staleTimeoutMs: 10_000,
      asrStallTimeoutMs: 10_000,
      refreshIdleDelayMs: 1,
      maxSessionMs: 60,
      maxBufferedBytes: 512_000,
    });

    session.start(
      makeBasicSttHandlers({
        isRouterIdle: () => routerIdle,
      })
    );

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
    await teardownTestSttServer(session, server);
  }
});

function rawDataToBuffer(raw: unknown): Buffer {
  if (Buffer.isBuffer(raw)) return raw;
  if (Array.isArray(raw)) return Buffer.concat(raw as Buffer[]);
  if (raw instanceof ArrayBuffer) return Buffer.from(raw);
  return Buffer.from(String(raw));
}

test('Soniox STT handshake authenticates with Bearer header and strips api_key from JSON start payload', async () => {
  const upgradeAuth: string[] = [];
  const startPayloads: Array<Record<string, unknown>> = [];
  const factoryCalls: Array<{
    url: string;
    options: { headers: Record<string, string> };
  }> = [];

  const server = await startTestWebSocketServer(
    (ws) => {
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
    },
    (req) => {
      upgradeAuth.push(String(req.headers.authorization ?? ''));
    }
  );
  const { port } = server;

  let session: SonioxSttSession | null = null;
  try {
    const baseConfig = makeSttStartConfig();
    session = await connectTestSttSession(port, {
      apiKey: 'sk_test_stt_auth',
      buildStartConfig: () =>
        ({
          ...baseConfig,
          api_key: 'sk_must_never_leak',
          apiKey: 'sk_must_never_leak',
        } as unknown as typeof baseConfig),
      webSocketFactory: (url, options) => {
        factoryCalls.push({ url, options });
        return new WebSocket(url, options);
      },
      pingIntervalMs: 5_000,
      staleTimeoutMs: 10_000,
      teardownTimeoutMs: 20,
    });
    session.start(makeBasicSttHandlers());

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
    await teardownTestSttServer(session, server);
  }
});

test('Soniox TTS handshake authenticates with Bearer header and sanitizes config frame', async () => {
  const upgradeAuth: string[] = [];
  const configFrames: Array<Record<string, unknown>> = [];
  const factoryCalls: Array<{
    url: string;
    options: { headers: Record<string, string> };
  }> = [];

  const server = await startTestWebSocketServer(
    (ws) => {
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        if (msg.model) configFrames.push(msg);
      });
    },
    (req) => {
      upgradeAuth.push(String(req.headers.authorization ?? ''));
    }
  );
  const { port } = server;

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
    await teardownTestSttServer(client, server);
  }
});

test('SonioxSttSession reconnects mid-utterance via reconnect_url with recovery handshake, replays only missed frames, rotates token, and suppresses duplicate tokens', async () => {
  const connections: Array<{
    path: string;
    auth: string;
    ws: WebSocket;
    messages: Array<{ text: string; isBinary: boolean; data: Buffer }>;
  }> = [];
  let nextReconnectToken = 'tok-2';
  let nextLastRequest = 1;
  let port = 0;

  const server = await startTestWebSocketServer((ws, req) => {
    const path = new URL(req.url ?? '/', 'ws://127.0.0.1').pathname;
    const auth = String(req.headers.authorization ?? '');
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
  port = server.port;

  const messages: Array<Record<string, unknown>> = [];
  let runtimeCloseCode: number | null = null;
  let session: SonioxSttSession | null = null;
  try {
    session = await connectTestSttSession(port, {
      apiKey: 'sk_test_reconnect',
      buildStartConfig: () => makeSttStartConfig({ direction: 'en-to-th' }),
      pingIntervalMs: 10_000,
      staleTimeoutMs: 10_000,
      asrStallTimeoutMs: 10_000,
      teardownTimeoutMs: 30,
    });
    session.start(
      makeBasicSttHandlers({
        onMessage: (msg) =>
          messages.push(msg as Record<string, unknown>),
        onRuntimeClose: (code) => {
          runtimeCloseCode = code;
        },
      })
    );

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
    await teardownTestSttServer(session, server);
  }
});

test('SonioxSttSession falls back to a fresh start stream when reconnect handshake is rejected', async () => {
  const connections: Array<{
    path: string;
    auth: string;
    ws: WebSocket;
    messages: Array<Record<string, unknown>>;
  }> = [];
  let reconnectAttempts = 0;
  let port = 0;

  const server = await startTestWebSocketServer((ws, req) => {
    const path = new URL(req.url ?? '/', 'ws://127.0.0.1').pathname;
    const auth = String(req.headers.authorization ?? '');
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
  port = server.port;

  let session: SonioxSttSession | null = null;
  let runtimeClosed = false;
  try {
    session = await connectTestSttSession(port, {
      apiKey: 'sk_test_reconnect_fallback',
      buildStartConfig: () => makeSttStartConfig({ direction: 'en-to-th' }),
      pingIntervalMs: 10_000,
      staleTimeoutMs: 10_000,
      teardownTimeoutMs: 30,
    });
    session.start(
      makeBasicSttHandlers({
        onRuntimeClose: () => {
          runtimeClosed = true;
        },
      })
    );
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
    await teardownTestSttServer(session, server);
  }
});

test('SonioxSttSession rejects an unsafe cross-origin reconnect_url and never leaks auth to it', async () => {
  let evilUpgrades = 0;
  const evilServer = await startTestWebSocketServer(
    (ws) => {
      ws.on('error', () => {});
      ws.terminate();
    },
    () => {
      evilUpgrades += 1;
    }
  );
  const evilPort = evilServer.port;

  const connections: Array<{
    path: string;
    ws: WebSocket;
    messages: Array<Record<string, unknown>>;
  }> = [];
  let port = 0;
  const server = await startTestWebSocketServer((ws, req) => {
    const path = new URL(req.url ?? '/', 'ws://127.0.0.1').pathname;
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
  port = server.port;

  let session: SonioxSttSession | null = null;
  try {
    session = await connectTestSttSession(port, {
      apiKey: 'sk_test_unsafe_url',
      buildStartConfig: () => makeSttStartConfig({ direction: 'en-to-th' }),
      pingIntervalMs: 10_000,
      staleTimeoutMs: 10_000,
      teardownTimeoutMs: 30,
    });
    session.start(makeBasicSttHandlers());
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
    await teardownTestSttServer(session, server);
    await evilServer.close();
  }
});

test('SonioxSttSession close sends an empty text frame and drains until finished before closing', async () => {
  const messages: Array<Record<string, unknown>> = [];
  let emptyFrameIsBinary: boolean | null = null;
  let emptyFrameLength = -1;
  let finishedSentAt = 0;
  let serverClosed = false;

  const server = await startTestWebSocketServer((ws) => {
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
  const { port, sockets } = server;

  let session: SonioxSttSession | null = null;
  try {
    session = await connectTestSttSession(port, {
      apiKey: 'sk_test_graceful_close',
      buildStartConfig: () => makeSttStartConfig({ direction: 'en-to-th' }),
      pingIntervalMs: 10_000,
      staleTimeoutMs: 10_000,
      teardownTimeoutMs: 1_000,
    });
    session.start(
      makeBasicSttHandlers({
        onMessage: (msg) =>
          messages.push(msg as Record<string, unknown>),
      })
    );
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
    await teardownTestSttServer(session, server);
  }
});

test('SonioxSttSession close timeout falls back to terminating when finished never arrives', async () => {
  let emptyTextFrame = false;
  let serverClosed = false;

  const server = await startTestWebSocketServer((ws) => {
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
  const { port, sockets } = server;

  let session: SonioxSttSession | null = null;
  try {
    session = await connectTestSttSession(port, {
      apiKey: 'sk_test_close_timeout',
      buildStartConfig: () => makeSttStartConfig({ direction: 'en-to-th' }),
      pingIntervalMs: 10_000,
      staleTimeoutMs: 10_000,
      teardownTimeoutMs: 80,
    });
    session.start(makeBasicSttHandlers());
    await waitForCondition(() => sockets.length >= 1, 1_000, 'STT socket open');

    const closedAt = Date.now();
    session.close();
    await waitForCondition(() => emptyTextFrame, 500, 'empty text frame');
    await waitForCondition(() => serverClosed, 600, 'timeout fallback close');
    assert.ok(Date.now() - closedAt < 600, 'close fallback should be bounded');
    assert.equal(sockets[0]!.readyState === WebSocket.OPEN, false);
  } finally {
    await teardownTestSttServer(session, server);
  }
});

test('SonioxSttSession sendAudioPcm16 streams raw PCM buffers without base64 round-trip and preserves truncation/callback parity', async () => {
  const receivedBinary: Buffer[] = [];

  const server = await startTestWebSocketServer((ws) => {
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
  const { port, sockets } = server;

  let session: SonioxSttSession | null = null;
  try {
    session = await connectTestSttSession(port, {
      apiKey: 'sk_test_pcm16',
      buildStartConfig: () => makeSttStartConfig({ direction: 'en-to-th' }),
      pingIntervalMs: 10_000,
      staleTimeoutMs: 10_000,
      asrStallTimeoutMs: 10_000,
      teardownTimeoutMs: 50,
      maxBufferedBytes: 512_000,
    });
    session.start(makeBasicSttHandlers());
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
    await teardownTestSttServer(session, server);
  }
});

test('SonioxSttSession sendAudioPcm16 preserves upstream backpressure guard and throttled queue_busy health event', async () => {
  let receivedBinaryFrames = 0;
  const healthEvents: Array<Record<string, unknown>> = [];
  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };

  const server = await startTestWebSocketServer((ws) => {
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
  const { port, sockets } = server;

  let session: SonioxSttSession | null = null;
  try {
    session = await connectTestSttSession(port, {
      apiKey: 'sk_test_pcm16_backpressure',
      buildStartConfig: () => makeSttStartConfig({ direction: 'en-to-th' }),
      pingIntervalMs: 10_000,
      staleTimeoutMs: 10_000,
      asrStallTimeoutMs: 10_000,
      teardownTimeoutMs: 50,
      maxBufferedBytes: 1,
    });
    session.start(
      makeBasicSttHandlers({
        onHealthEvent: (event) =>
          healthEvents.push(event as Record<string, unknown>),
      })
    );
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
    await teardownTestSttServer(session, server);
  }
});

test('SonioxSttSession buffers and replays only PCM frames (not finalize) across an asr_stall fresh recycle handshake', async () => {
  const startPayloads: Array<Record<string, unknown>> = [];
  const receivedBySocket: Array<
    Array<{ isBinary: boolean; data: Buffer; text: string }>
  > = [];
  const secondHandshakeGate = { release: () => {} };
  const secondHandshakeReady = new Promise<void>((resolve) => {
    secondHandshakeGate.release = resolve;
  });

  const server = await startTestWebSocketServer((ws, _req, socketNumber) => {
    const idx = socketNumber - 1;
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
  const { port, sockets } = server;

  let session: SonioxSttSession | null = null;
  try {
    session = await connectTestSttSession(port, {
      apiKey: 'sk_test_asr_stall_replay',
      buildStartConfig: () => makeSttStartConfig({ direction: 'en-to-th' }),
      verifyTimeoutMs: 500,
      pingIntervalMs: 20,
      staleTimeoutMs: 10_000,
      asrStallTimeoutMs: 10_000,
      maxProcessingLagMs: 50,
      refreshIdleDelayMs: 1,
      maxRecoveryBufferFrames: 3,
      maxBufferedBytes: 512_000,
    });
    session.start(makeBasicSttHandlers());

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
    // Only PCM audio frames may be replayed onto the brand-new fresh socket.
    const queuedFrames = [0x41, 0x42, 0x43, 0x44, 0x45].map((fill) =>
      Buffer.alloc(640, fill)
    );
    for (const frame of queuedFrames) {
      session.sendAudioPcm16(frame);
    }
    assert.equal(session.sendFinalize(), true);

    secondHandshakeGate.release();
    await waitForCondition(
      () => receivedBySocket[1]!.filter((m) => m.isBinary).length >= 2,
      2_000,
      'replacement socket received replayed PCM frames'
    );
    await new Promise((resolve) => setTimeout(resolve, 30));

    const replayedBinary = receivedBySocket[1]!
      .filter((m) => m.isBinary)
      .map((m) => m.data);
    // Bounded by maxRecoveryBufferFrames=3: only the last 2 PCM frames survive.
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
    assert.equal(
      replayedFinalize.length,
      0,
      'queued control frames must never be replayed onto a fresh socket'
    );
    assert.equal(startPayloads[1]?.reconnect_token, undefined);
  } finally {
    await teardownTestSttServer(session, server);
  }
});

test('SonioxSttSession preserves and replays frames queued during drop recovery into the fresh fallback stream', async () => {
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

  const server = await startTestWebSocketServer((ws, req) => {
    const path = new URL(req.url ?? '/', 'ws://127.0.0.1').pathname;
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
  port = server.port;
  const { sockets } = server;

  let session: SonioxSttSession | null = null;
  try {
    session = await connectTestSttSession(port, {
      apiKey: 'sk_test_drop_replay',
      buildStartConfig: () => makeSttStartConfig({ direction: 'en-to-th' }),
      verifyTimeoutMs: 500,
      pingIntervalMs: 10_000,
      staleTimeoutMs: 10_000,
      teardownTimeoutMs: 30,
    });
    session.start(makeBasicSttHandlers());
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
    await teardownTestSttServer(session, server);
  }
});

test('SonioxSttSession ignores malformed non-JSON frames for liveness so a stalled socket still times out', async () => {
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

  const server = await startTestWebSocketServer((ws) => {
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
  const { port, sockets } = server;

  let session: SonioxSttSession | null = null;
  const messages: Array<Record<string, unknown>> = [];
  const runtimeCloses: Array<{ code: number; reason: string }> = [];
  try {
    session = await connectTestSttSession(port, {
      apiKey: 'sk_test_malformed_liveness',
      buildStartConfig: () => makeSttStartConfig({ direction: 'en-to-th' }),
      pingIntervalMs: 20,
      staleTimeoutMs: 100,
      asrStallTimeoutMs: 10_000,
      teardownTimeoutMs: 30,
    });
    session.start(
      makeBasicSttHandlers({
        onMessage: (msg) =>
          messages.push(msg as Record<string, unknown>),
        onRuntimeClose: (code, reason) =>
          runtimeCloses.push({ code, reason }),
      })
    );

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
    await teardownTestSttServer(session, server);
  }
});


test('SonioxSttSession honors SONIOX_REGION=global with zero EU attempts and defaults to EU when unset', async () => {
  const server = await startTestWebSocketServer((ws) => {
    ws.on('message', (raw) => {
      const text = wsRawDataToUtf8(raw);
      if (!text.startsWith('{')) return;
      const msg = JSON.parse(text) as Record<string, unknown>;
      if (msg.model || msg.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong' }));
      }
    });
  });
  const { port } = server;

  const prevRegion = process.env.SONIOX_REGION;
  const prevWsUrl = process.env.SONIOX_WS_URL;
  delete process.env.SONIOX_WS_URL;

  let globalSession: SonioxSttSession | null = null;
  let euSession: SonioxSttSession | null = null;
  try {
    process.env.SONIOX_REGION = 'global';
    resetSonioxSttRegionPreferenceForTests();
    const globalAttempts: string[] = [];
    globalSession = await connectTestSttSession(port, {
      apiKey: 'sk_test_region_global',
      candidateUrls: undefined,
      webSocketFactory: (url, options) => {
        globalAttempts.push(url);
        return new WebSocket(
          `ws://127.0.0.1:${port}/transcribe-websocket`,
          options
        );
      },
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
    euSession = await connectTestSttSession(port, {
      apiKey: 'sk_test_region_eu_default',
      candidateUrls: undefined,
      webSocketFactory: (url, options) => {
        euAttempts.push(url);
        return new WebSocket(
          `ws://127.0.0.1:${port}/transcribe-websocket`,
          options
        );
      },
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
    await server.close();
  }
});

test('Soniox TTS auto region starts Global when SONIOX_REGION=global and no explicit initialRegion', async () => {
  const server = await startTestWebSocketServer(() => {});
  const { port, sockets } = server;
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
    await server.close();
  }
});

test('SonioxSttSession treats soft far-field PCM (rms ~0.002) as active non-silent speech', async () => {
  const server = await startTestWebSocketServer((ws) => {
    ws.on('message', (raw) => {
      const text = wsRawDataToUtf8(raw);
      if (!text.startsWith('{')) return;
      const msg = JSON.parse(text) as Record<string, unknown>;
      if (msg.model || msg.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong' }));
      }
    });
  });
  const { port } = server;
  let session: SonioxSttSession | null = null;
  try {
    session = await connectTestSttSession(port, {
      apiKey: 'sk_test_soft_speech',
      pingIntervalMs: 10_000,
      staleTimeoutMs: 10_000,
      asrStallTimeoutMs: 10_000,
    });
    session.start(makeBasicSttHandlers());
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
    await teardownTestSttServer(session, server);
  }
});

test('SonioxSttSession defaults to 5s JSON ping keepalives and low-RMS comfort-floor PCM does not trigger deaf-ASR stall', async () => {
  assert.equal(SONIOX_STT_KEEPALIVE_INTERVAL_MS, 5_000);
  const receivedJsonFrames: Array<Record<string, unknown>> = [];
  const healthEvents: Array<Record<string, unknown>> = [];
  const server = await startTestWebSocketServer((ws) => {
    ws.on('message', (raw, isBinary) => {
      if (isBinary) return;
      const text = wsRawDataToUtf8(raw);
      if (!text.startsWith('{')) return;
      const msg = JSON.parse(text) as Record<string, unknown>;
      receivedJsonFrames.push(msg);
      if (msg.model || msg.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong' }));
      }
    });
  });
  const { port, sockets } = server;
  let session: SonioxSttSession | null = null;
  try {
    session = await connectTestSttSession(port, {
      apiKey: 'sk_test_default_keepalive_comfort',
      staleTimeoutMs: 60_000,
      asrStallTimeoutMs: 10_000,
      zeroTokenSpeechStallTimeoutMs: 0,
      noAcceptedTokenStallTimeoutMs: 80,
      maxSessionMs: 60_000,
      refreshIdleDelayMs: 5,
      maxBufferedBytes: 512_000,
    });
    assert.equal(
      (session as unknown as { pingIntervalMs: number }).pingIntervalMs,
      5_000
    );
    session.start(
      makeBasicSttHandlers({
        onHealthEvent: (event) =>
          healthEvents.push(event as Record<string, unknown>),
      })
    );
    await waitForCondition(
      () =>
        sockets.length >= 1 &&
        receivedJsonFrames.some((frame) => frame.type === 'ping'),
      1_000,
      'default keepalive ping frame'
    );
    const pingFrame = receivedJsonFrames.find(
      (frame) => frame.type === 'ping'
    );
    assert.deepEqual(pingFrame, { type: 'ping' });

    // Quiet comfort-floor floor (RMS ~0.0045, below the 0.008 speech RMS gate)
    // must never arm the sustained-voice deaf-ASR stall timer.
    const lowRmsPcm = Buffer.alloc(320);
    for (let i = 0; i < 160; i++) {
      lowRmsPcm.writeInt16LE(i % 2 === 0 ? 147 : -147, i * 2);
    }
    session.sendAudioPcm16(lowRmsPcm);
    await new Promise((resolve) => setTimeout(resolve, 120));
    (
      session as unknown as { runKeepaliveTick: () => void }
    ).runKeepaliveTick();
    assert.equal(
      healthEvents.some((event) => event.code === 'asr_stall'),
      false,
      'low-RMS comfort-floor PCM must not trigger a deaf-ASR stall'
    );
    assert.equal(sockets.length, 1, 'comfort-floor PCM must keep the stream open');
  } finally {
    await teardownTestSttServer(session, server);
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
  const server = await startTestWebSocketServer((ws) => {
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
  const { port, sockets } = server;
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
    await teardownTestSttServer(client, server, clearWarmSonioxTtsPoolForTests);
  }
});

test('Soniox TTS warm pool reuses one parked socket across clients and evicts it on idle TTL', async () => {
  clearWarmSonioxTtsPoolForTests();
  assert.equal(SONIOX_TTS_WARM_POOL_IDLE_TTL_MS, 25_000);
  const receivedBySocket: Array<Array<Record<string, unknown>>> = [];
  const closedSockets = new Set<number>();
  let upgradeCount = 0;

  const server = await startTestWebSocketServer((ws, _req, socketNumber) => {
    const socketIndex = socketNumber - 1;
    upgradeCount += 1;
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
  const { port, sockets } = server;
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
    await teardownTestSttServer(null, server, clearWarmSonioxTtsPoolForTests);
  }
});

test('Soniox TTS warm pool stays disabled for custom transports unless opted in and never parks dirty or active sockets', async () => {
  clearWarmSonioxTtsPoolForTests();
  const receivedBySocket: Array<Array<Record<string, unknown>>> = [];
  let upgradeCount = 0;

  const server = await startTestWebSocketServer((ws, _req, socketNumber) => {
    const socketIndex = socketNumber - 1;
    upgradeCount += 1;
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
  const { port, sockets } = server;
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
    await teardownTestSttServer(null, server, clearWarmSonioxTtsPoolForTests);
  }
});

test('SonioxSttSession notifyTurnIdle rotates a due fresh stream immediately without waiting for keepalive', async () => {
  assert.equal(SONIOX_STT_MAX_PROCESSING_LAG_MS, 3_500);
  const startPayloads: Array<Record<string, unknown>> = [];

  const server = await startTestWebSocketServer((ws) => {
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
  const { port, sockets } = server;

  let session: SonioxSttSession | null = null;
  try {
    session = await connectTestSttSession(port, {
      apiKey: 'sk_test_notify_idle',
      pingIntervalMs: 60_000,
      staleTimeoutMs: 10_000,
      asrStallTimeoutMs: 10_000,
      refreshIdleDelayMs: 1,
      maxSessionMs: 70,
      maxBufferedBytes: 512_000,
    });
    session.start(makeBasicSttHandlers());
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
    await teardownTestSttServer(session, server);
  }
});

test('SonioxTtsWebSocketClient recycles dirty or aged idle sockets and prewarms clean replacement without disturbing active streams', async () => {
  clearWarmSonioxTtsPoolForTests();
  const closedIndices = new Set<number>();
  const configsBySocket: Array<Array<string>> = [];
  const heldByStreamId = new Map<string, string>();

  const server = await startTestWebSocketServer((ws, _req, socketNumber) => {
    const socketIndex = socketNumber - 1;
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
  const { port, sockets } = server;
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
    await teardownTestSttServer(client, server, clearWarmSonioxTtsPoolForTests);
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
  const startPayloads: Array<Record<string, unknown>> = [];

  const server = await startTestWebSocketServer((ws) => {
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
  const { port, sockets } = server;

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
    session = await connectTestSttSession(port, {
      apiKey: 'sk_test_router_rotation',
      pingIntervalMs: 15,
      staleTimeoutMs: 10_000,
      asrStallTimeoutMs: 10_000,
      refreshIdleDelayMs: 1,
      maxSessionMs: 60,
      maxBufferedBytes: 512_000,
    });

    session.start(
      makeBasicSttHandlers({
        isRouterIdle: () =>
          !router.hasPendingHold() && !router.hasPendingText(),
        onBeforeAsrStallSwap: () => {
          router.flushBeforeSocketSwap();
        },
        onBeforeSocketCommit: (reason) => {
          if (reason === 'periodic-session-refresh' || reason === 'asr_stall') {
            router.flushBeforeSocketSwap();
          }
        },
        onSessionRotated: () => {},
      })
    );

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
    await teardownTestSttServer(session, server, () => router.dispose());
  }
});


test('SonioxSttSession hedged connect succeeds on the delayed backup region and aborts the slow primary', async () => {
  const serverA = http.createServer();
  const serverB = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const aSockets: Array<{ destroy: () => void }> = [];
  const bSockets: WebSocket[] = [];
  const bStarts: Array<Record<string, unknown>> = [];
  const createdByUrl = new Map<string, WebSocket>();

  serverA.on('upgrade', (_req, socket) => {
    aSockets.push(socket);
    // Deliberately never complete the WebSocket handshake on candidate 0.
  });
  serverB.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      bSockets.push(ws);
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        if (msg.model) {
          bStarts.push(msg);
          ws.send(JSON.stringify({ type: 'pong' }));
        } else if (msg.type === 'ping') {
          ws.send(JSON.stringify({ type: 'pong' }));
        }
      });
    });
  });

  const [portA, portB] = await Promise.all([
    new Promise<number>((resolve, reject) => {
      serverA.once('error', reject);
      serverA.listen(0, '127.0.0.1', () => {
        serverA.removeListener('error', reject);
        resolve((serverA.address() as AddressInfo).port);
      });
    }),
    new Promise<number>((resolve, reject) => {
      serverB.once('error', reject);
      serverB.listen(0, '127.0.0.1', () => {
        serverB.removeListener('error', reject);
        resolve((serverB.address() as AddressInfo).port);
      });
    }),
  ]);

  let session: SonioxSttSession | null = null;
  try {
    const candidateUrls = [
      `ws://127.0.0.1:${portA}/transcribe-websocket`,
      `ws://127.0.0.1:${portB}/transcribe-websocket`,
    ];
    const startedAt = Date.now();
    session = await SonioxSttSession.connect({
      apiKey: 'sk_test_hedge_success',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => false,
      buildStartConfig: makeSttStartConfig,
      candidateUrls,
      webSocketFactory: (url, options) => {
        const ws = new WebSocket(url, options);
        createdByUrl.set(url, ws);
        return ws;
      },
      connectTimeoutMs: 500,
      verifyTimeoutMs: 20,
      hedgeDelayMs: 30,
      pingIntervalMs: 5_000,
      staleTimeoutMs: 10_000,
    });
    assert.ok(Date.now() - startedAt >= 20, 'expected hedge delay before backup dial');
    assert.equal(bStarts.length, 1);
    assert.equal(session.region, 'eu');
    assert.ok(aSockets.length >= 1);
    const primaryWs = createdByUrl.get(candidateUrls[0]!);
    assert.ok(primaryWs);
    await waitForCondition(
      () =>
        primaryWs.readyState !== WebSocket.OPEN &&
        primaryWs.readyState !== WebSocket.CONNECTING,
      1_000,
      'losing primary socket terminated'
    );
  } finally {
    session?.close();
    for (const socket of aSockets) {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    }
    for (const ws of bSockets) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    wss.close();
    await Promise.all([
      new Promise<void>((resolve) => serverA.close(() => resolve())),
      new Promise<void>((resolve) => serverB.close(() => resolve())),
    ]);
  }
});

test('SonioxSttSession fails over immediately on primary error and picks non-auth errors over mixed auth failures', async () => {
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const sockets: WebSocket[] = [];
  const starts: Array<Record<string, unknown>> = [];
  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      sockets.push(ws);
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        if (msg.model) {
          starts.push(msg);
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

  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };
  let session: SonioxSttSession | null = null;
  try {
    const attempts: string[] = [];
    const startedAt = Date.now();
    session = await SonioxSttSession.connect({
      apiKey: 'sk_test_immediate_failover',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => false,
      buildStartConfig: makeSttStartConfig,
      candidateUrls: ['ws://primary.invalid/ws', 'ws://backup.invalid/ws'],
      webSocketFactory: (url, options) => {
        attempts.push(url);
        if (url === 'ws://primary.invalid/ws') {
          throw new Error('401 API_KEY_INVALID');
        }
        return new WebSocket(
          `ws://127.0.0.1:${port}/transcribe-websocket`,
          options
        );
      },
      connectTimeoutMs: 300,
      verifyTimeoutMs: 20,
      hedgeDelayMs: 500,
      pingIntervalMs: 5_000,
      staleTimeoutMs: 10_000,
    });
    assert.deepEqual(attempts, [
      'ws://primary.invalid/ws',
      'ws://backup.invalid/ws',
    ]);
    assert.ok(Date.now() - startedAt < 300, 'backup must dial without hedge delay');
    assert.equal(starts.length, 1);
    assert.ok(
      warnings.some((line) => /trying backup region/i.test(line)),
      'expected backup failover warning'
    );
    session.close();
    session = null;

    const runFailure = async (first: string, second: string): Promise<string> => {
      const urls = ['ws://fail-a.invalid/ws', 'ws://fail-b.invalid/ws'];
      const tried: string[] = [];
      try {
        await SonioxSttSession.connect({
          apiKey: 'sk_test_fail_matrix',
          inputSampleRate: 16000,
          ambientNoisy: false,
          isAborted: () => false,
          buildStartConfig: makeSttStartConfig,
          candidateUrls: urls,
          webSocketFactory: (url) => {
            tried.push(url);
            if (url === urls[0]) throw new Error(first);
            if (url === urls[1]) throw new Error(second);
            throw new Error('unexpected url');
          },
          connectTimeoutMs: 300,
          verifyTimeoutMs: 20,
          hedgeDelayMs: 200,
          pingIntervalMs: 5_000,
          staleTimeoutMs: 10_000,
        });
        throw new Error('expected connect to fail');
      } catch (err) {
        assert.deepEqual(tried, urls);
        return err instanceof Error ? err.message : String(err);
      }
    };

    // A non-auth transient failure always wins over an auth failure regardless of order.
    assert.equal(
      await runFailure('401 API_KEY_INVALID', 'ETIMEDOUT network timeout'),
      'ETIMEDOUT network timeout'
    );
    assert.equal(
      await runFailure('ETIMEDOUT network timeout', '403 PERMISSION_DENIED'),
      'ETIMEDOUT network timeout'
    );
    // When every candidate fails auth, the last candidate error is surfaced.
    assert.equal(
      await runFailure('401 API_KEY_INVALID', '403 PERMISSION_DENIED'),
      '403 PERMISSION_DENIED'
    );
  } finally {
    console.warn = originalWarn;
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

test('SonioxSttSession rejects immediately when aborted before candidate dial or during hedge wait', async () => {
  let factoryCalls = 0;
  const factory = () => {
    factoryCalls += 1;
    throw new Error('factory must not run');
  };

  for (const candidateUrls of [
    ['ws://127.0.0.1:1/a'],
    ['ws://127.0.0.1:1/a', 'ws://127.0.0.1:1/b'],
  ]) {
    factoryCalls = 0;
    await assert.rejects(
      () =>
        SonioxSttSession.connect({
          apiKey: 'sk_test_abort_before_launch',
          inputSampleRate: 16000,
          ambientNoisy: false,
          isAborted: () => true,
          buildStartConfig: makeSttStartConfig,
          candidateUrls,
          webSocketFactory: factory,
          connectTimeoutMs: 100,
          verifyTimeoutMs: 20,
          hedgeDelayMs: 10,
        }),
      /Client disconnected\./
    );
    assert.equal(factoryCalls, 0);
  }

  // Trigger the real hedge timer abort branch deterministically.
  const held: Array<{ destroy: () => void }> = [];
  const server2 = http.createServer();
  server2.on('upgrade', (_req, socket) => {
    held.push(socket);
  });
  const port2 = await new Promise<number>((resolve, reject) => {
    server2.once('error', reject);
    server2.listen(0, '127.0.0.1', () => {
      server2.removeListener('error', reject);
      resolve((server2.address() as AddressInfo).port);
    });
  });
  try {
    let aborted = false;
    let calls = 0;
    const pending = SonioxSttSession.connect({
      apiKey: 'sk_test_abort_in_launch_timer',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => aborted,
      buildStartConfig: makeSttStartConfig,
      candidateUrls: [
        `ws://127.0.0.1:${port2}/candidate-0`,
        'ws://127.0.0.1:2/candidate-1',
      ],
      webSocketFactory: (url, options) => {
        calls += 1;
        return new WebSocket(url, options);
      },
      connectTimeoutMs: 500,
      verifyTimeoutMs: 20,
      hedgeDelayMs: 30,
    });
    await waitForCondition(() => held.length === 1, 1_000, 'candidate 0 upgrade');
    aborted = true;
    await assert.rejects(() => pending, /Client disconnected\./);
    assert.equal(calls, 1);
  } finally {
    for (const socket of held) {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    }
    await new Promise<void>((resolve) => server2.close(() => resolve()));
  }
});

test('SonioxSttSession reconnect_url validation enforces regional allowlist, trims, rejects control chars/credentials/length limits', async () => {
  const prevRegion = process.env.SONIOX_REGION;
  const prevWsUrl = process.env.SONIOX_WS_URL;
  process.env.SONIOX_REGION = 'eu';
  delete process.env.SONIOX_WS_URL;
  resetSonioxSttRegionPreferenceForTests();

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

  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };
  let session: SonioxSttSession | null = null;
  let seq = 0;
  const sendReconnectMeta = async (
    reconnectUrl: unknown,
    token: unknown = 'tok-valid'
  ) => {
    seq += 1;
    sockets[0]!.send(
      JSON.stringify({
        type: 'reconnect',
        reconnect_token: token,
        reconnect_url: reconnectUrl,
        seq,
      })
    );
    await waitForCondition(
      () => Number(session?.['lastSeq'] ?? 0) >= seq,
      1_000,
      `metadata seq ${seq}`
    );
  };

  try {
    const requestedUrls: string[] = [];
    session = await SonioxSttSession.connect({
      apiKey: 'sk_test_reconnect_url_rules',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => false,
      buildStartConfig: makeSttStartConfig,
      webSocketFactory: (url, options) => {
        requestedUrls.push(url);
        return new WebSocket(
          `ws://127.0.0.1:${port}/transcribe-websocket`,
          options
        );
      },
      connectTimeoutMs: 300,
      verifyTimeoutMs: 20,
      hedgeDelayMs: 10,
      pingIntervalMs: 5_000,
      staleTimeoutMs: 10_000,
    });
    assert.deepEqual(requestedUrls, [SONIOX_EU_WS_URL]);
    session.start(makeBasicSttHandlers());
    await waitForCondition(() => sockets.length === 1, 1_000, 'initial socket');

    for (const accepted of [
      'wss://stt-rt.soniox.com/transcribe-websocket',
      'wss://stt-rt.eu.soniox.com:443/ws',
      '  wss://stt-rt.eu.soniox.com/trimmed  ',
    ]) {
      await sendReconnectMeta(accepted);
      assert.equal(
        session['reconnectUrl'],
        typeof accepted === 'string' ? accepted.trim() : accepted
      );
    }

    const base = 'wss://stt-rt.soniox.com/';
    const exactLengthUrl = `${base}${'a'.repeat(4096 - base.length)}`;
    assert.equal(exactLengthUrl.length, 4096);
    await sendReconnectMeta(exactLengthUrl);
    assert.equal(session['reconnectUrl'], exactLengthUrl);

    const rejectedUrls: unknown[] = [
      'wss://stt-rt.soniox.com:8443/ws',
      'ws://stt-rt.soniox.com/ws',
      'wss://evil.soniox.com/ws',
      'wss://stt-rt.soniox.com/has space',
      'wss://stt-rt.soniox.com/has\u0001control',
      'wss://stt-rt.soniox.com/has\u007fdel',
      'wss://user:pass@stt-rt.soniox.com/ws',
      'wss://user@stt-rt.soniox.com/ws',
      `${base}${'a'.repeat(4096 - base.length + 1)}`,
      'http://stt-rt.soniox.com/ws',
      'not a url',
      '',
      42,
    ];
    for (const rejected of rejectedUrls) {
      await sendReconnectMeta(rejected);
      assert.equal(
        session['reconnectUrl'],
        undefined,
        `expected reconnect_url rejected: ${String(rejected)}`
      );
    }
    assert.ok(
      warnings.filter((line) => /Rejected unsafe Soniox reconnect_url/.test(line))
        .length >= rejectedUrls.length
    );

    // Reconnect token length ceiling: 4096 accepted, 4097 ignored (keeps previous token).
    await sendReconnectMeta('wss://stt-rt.eu.soniox.com/ws', 'a'.repeat(4096));
    assert.equal(String(session['reconnectToken']), 'a'.repeat(4096));
    const prevToken = session['reconnectToken'];
    await sendReconnectMeta('wss://stt-rt.eu.soniox.com/ws', 'b'.repeat(4097));
    assert.equal(session['reconnectToken'], prevToken);
    await sendReconnectMeta('wss://stt-rt.eu.soniox.com/ws', 123);
    assert.equal(session['reconnectToken'], prevToken);
  } finally {
    console.warn = originalWarn;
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
    if (prevRegion === undefined) delete process.env.SONIOX_REGION;
    else process.env.SONIOX_REGION = prevRegion;
    if (prevWsUrl === undefined) delete process.env.SONIOX_WS_URL;
    else process.env.SONIOX_WS_URL = prevWsUrl;
    resetSonioxSttRegionPreferenceForTests();
  }
});

test('SonioxSttSession reconnect_url validation honors custom candidate origins and SONIOX_WS_URL overrides', async () => {
  const prevWsUrl = process.env.SONIOX_WS_URL;
  const prevRegion = process.env.SONIOX_REGION;
  resetSonioxSttRegionPreferenceForTests();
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
  const originalWarn = console.warn;
  const warnings: string[] = [];
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };

  try {
    // Candidate override mode: same protocol+host (including port) only.
    let seq = 0;
    const candidateSession = await SonioxSttSession.connect({
      apiKey: 'sk_test_candidate_origin',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => false,
      buildStartConfig: makeSttStartConfig,
      candidateUrls: [
        `ws://127.0.0.1:${port}/transcribe-websocket`,
        'not-a-valid-url',
      ],
      connectTimeoutMs: 300,
      verifyTimeoutMs: 20,
      hedgeDelayMs: 10,
      pingIntervalMs: 5_000,
      staleTimeoutMs: 10_000,
    });
    candidateSession.start(makeBasicSttHandlers());
    await waitForCondition(() => sockets.length === 1, 1_000, 'candidate socket');
    const sendCandidateMeta = async (url: unknown) => {
      seq += 1;
      sockets[0]!.send(
        JSON.stringify({
          type: 'reconnect',
          reconnect_token: 'tok-c',
          reconnect_url: url,
          seq,
        })
      );
      await waitForCondition(
        () => Number(candidateSession['lastSeq'] ?? 0) >= seq,
        1_000,
        'candidate metadata'
      );
    };
    await sendCandidateMeta(`ws://127.0.0.1:${port}/other-path`);
    assert.equal(
      candidateSession['reconnectUrl'],
      `ws://127.0.0.1:${port}/other-path`
    );
    await sendCandidateMeta(`wss://127.0.0.1:${port}/other-path`);
    assert.equal(candidateSession['reconnectUrl'], undefined);
    await sendCandidateMeta(`ws://127.0.0.1:${port + 1}/other-path`);
    assert.equal(candidateSession['reconnectUrl'], undefined);
    candidateSession.close();

    // Valid custom env override: exact origin match accepted, other origins rejected.
    process.env.SONIOX_WS_URL = 'wss://custom.example.test/ws';
    const envSession = await SonioxSttSession.connect({
      apiKey: 'sk_test_env_origin',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => false,
      buildStartConfig: makeSttStartConfig,
      webSocketFactory: (_url, options) =>
        new WebSocket(`ws://127.0.0.1:${port}/env-socket`, options),
      connectTimeoutMs: 300,
      verifyTimeoutMs: 20,
      hedgeDelayMs: 10,
      pingIntervalMs: 5_000,
      staleTimeoutMs: 10_000,
    });
    envSession.start(makeBasicSttHandlers());
    await waitForCondition(() => sockets.length === 2, 1_000, 'env socket');
    let envSeq = 0;
    const sendEnvMeta = async (url: unknown) => {
      envSeq += 1;
      sockets[1]!.send(
        JSON.stringify({
          type: 'reconnect',
          reconnect_token: 'tok-e',
          reconnect_url: url,
          seq: envSeq,
        })
      );
      await waitForCondition(
        () => Number(envSession['lastSeq'] ?? 0) >= envSeq,
        1_000,
        'env metadata'
      );
    };
    await sendEnvMeta('wss://custom.example.test/other');
    assert.equal(envSession['reconnectUrl'], 'wss://custom.example.test/other');
    await sendEnvMeta('ws://custom.example.test/other');
    assert.equal(envSession['reconnectUrl'], undefined);
    await sendEnvMeta('wss://other.example.test/other');
    assert.equal(envSession['reconnectUrl'], undefined);
    envSession.close();

    // Invalid env override disables even the strict regional allowlist.
    process.env.SONIOX_WS_URL = 'not a url';
    delete process.env.SONIOX_REGION;
    resetSonioxSttRegionPreferenceForTests();
    const invalidEnvSession = await SonioxSttSession.connect({
      apiKey: 'sk_test_invalid_env_origin',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => false,
      buildStartConfig: makeSttStartConfig,
      webSocketFactory: (_url, options) =>
        new WebSocket(`ws://127.0.0.1:${port}/invalid-env-socket`, options),
      connectTimeoutMs: 300,
      verifyTimeoutMs: 20,
      hedgeDelayMs: 10,
      pingIntervalMs: 5_000,
      staleTimeoutMs: 10_000,
    });
    invalidEnvSession.start(makeBasicSttHandlers());
    await waitForCondition(() => sockets.length === 3, 1_000, 'invalid-env socket');
    sockets[2]!.send(
      JSON.stringify({
        type: 'reconnect',
        reconnect_token: 'tok-i',
        reconnect_url: 'wss://stt-rt.eu.soniox.com/ws',
        seq: 1,
      })
    );
    await waitForCondition(
      () => Number(invalidEnvSession['lastSeq'] ?? 0) >= 1,
      1_000,
      'invalid-env metadata'
    );
    assert.equal(invalidEnvSession['reconnectUrl'], undefined);
    assert.ok(
      warnings.some((line) => /Rejected unsafe Soniox reconnect_url/.test(line))
    );
    invalidEnvSession.close();
    candidateSession.close();
  } finally {
    console.warn = originalWarn;
    if (prevWsUrl === undefined) delete process.env.SONIOX_WS_URL;
    else process.env.SONIOX_WS_URL = prevWsUrl;
    if (prevRegion === undefined) delete process.env.SONIOX_REGION;
    else process.env.SONIOX_REGION = prevRegion;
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

test('SonioxSttSession handshake rejects server config errors, closes, errors, and connect timeouts with exact messages', async () => {
  const makeServer = async (
    onStart: (ws: WebSocket, msg: Record<string, unknown>) => void
  ) => {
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
          if (msg.model) onStart(ws, msg);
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
    return {
      port,
      close: async () => {
        for (const ws of sockets) {
          try {
            ws.terminate();
          } catch {
            // ignore
          }
        }
        wss.close();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      },
    };
  };

  const connectOpts = (port: number, extra: Partial<Parameters<typeof SonioxSttSession.connect>[0]> = {}) => ({
    apiKey: 'sk_test_handshake_errors',
    inputSampleRate: 16000 as const,
    ambientNoisy: false,
    isAborted: () => false,
    buildStartConfig: makeSttStartConfig,
    candidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
    connectTimeoutMs: 400,
    verifyTimeoutMs: 200,
    hedgeDelayMs: 10,
    pingIntervalMs: 5_000,
    staleTimeoutMs: 10_000,
    ...extra,
  });

  // error_code + error_message
  let srv = await makeServer((ws) => {
    ws.send(JSON.stringify({ error_code: 400, error_message: 'bad model' }));
  });
  try {
    await assert.rejects(
      () => SonioxSttSession.connect(connectOpts(srv.port)),
      { message: 'Soniox Live rejected config (400): bad model' }
    );
  } finally {
    await srv.close();
  }

  // error_message without numeric code
  srv = await makeServer((ws) => {
    ws.send(JSON.stringify({ error_message: 'oops' }));
  });
  try {
    await assert.rejects(
      () => SonioxSttSession.connect(connectOpts(srv.port)),
      { message: 'Soniox Live rejected config (error): oops' }
    );
  } finally {
    await srv.close();
  }

  // error_code without message
  srv = await makeServer((ws) => {
    ws.send(JSON.stringify({ error_code: 401 }));
  });
  try {
    await assert.rejects(
      () => SonioxSttSession.connect(connectOpts(srv.port)),
      { message: 'Soniox Live rejected config (401): unknown error' }
    );
  } finally {
    await srv.close();
  }

  // Close during handshake with reason
  srv = await makeServer((ws) => {
    ws.close(4002, 'bad-greeting');
  });
  try {
    await assert.rejects(
      () => SonioxSttSession.connect(connectOpts(srv.port)),
      { message: 'Soniox Live STT closed during handshake (bad-greeting).' }
    );
  } finally {
    await srv.close();
  }

  // Close during handshake without reason falls back to code label
  srv = await makeServer((ws) => {
    ws.close(4003);
  });
  try {
    await assert.rejects(
      () => SonioxSttSession.connect(connectOpts(srv.port)),
      { message: 'Soniox Live STT closed during handshake (code 4003).' }
    );
  } finally {
    await srv.close();
  }

  // Verify timer resolves even without a pong when the socket remains OPEN
  srv = await makeServer(() => {});
  try {
    const startedAt = Date.now();
    const session = await SonioxSttSession.connect(
      connectOpts(srv.port, { verifyTimeoutMs: 30 })
    );
    assert.ok(Date.now() - startedAt >= 20);
    assert.equal(session.region, 'eu');
    session.close();
  } finally {
    await srv.close();
  }

  // Connect timeout: server never completes the WebSocket upgrade.
  const stalledServer = http.createServer();
  const stalledSockets: Array<{ destroy: () => void }> = [];
  stalledServer.on('upgrade', (_req, socket) => {
    stalledSockets.push(socket);
  });
  const stalledPort = await new Promise<number>((resolve, reject) => {
    stalledServer.once('error', reject);
    stalledServer.listen(0, '127.0.0.1', () => {
      stalledServer.removeListener('error', reject);
      resolve((stalledServer.address() as AddressInfo).port);
    });
  });
  try {
    await assert.rejects(
      () => SonioxSttSession.connect(connectOpts(stalledPort, { connectTimeoutMs: 30 })),
      {
        message: `Soniox Live STT connection timed out (ws://127.0.0.1:${stalledPort}/transcribe-websocket).`,
      }
    );
  } finally {
    for (const socket of stalledSockets) {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    }
    await new Promise<void>((resolve) => stalledServer.close(() => resolve()));
  }

  // Error event before handshake resolution rejects with the error message.
  srv = await makeServer(() => {});
  try {
    let created: WebSocket | null = null;
    const connectPromise = SonioxSttSession.connect({
      ...connectOpts(srv.port, { verifyTimeoutMs: 500 }),
      webSocketFactory: (url, options) => {
        created = new WebSocket(url, options);
        return created;
      },
    });
    await waitForCondition(() => created !== null, 1_000, 'client socket created');
    setTimeout(() => {
      created?.emit('error', new Error('handshake-boom'));
    }, 15);
    await assert.rejects(() => connectPromise, { message: 'handshake-boom' });
  } finally {
    await srv.close();
  }

  // Throw while sending the start config rejects with that error.
  srv = await makeServer(() => {});
  try {
    await assert.rejects(
      () =>
        SonioxSttSession.connect({
          ...connectOpts(srv.port, { verifyTimeoutMs: 500 }),
          webSocketFactory: (url, options) => {
            const ws = new WebSocket(url, options);
            ws.once('open', () => {
              ws.send = () => {
                throw new Error('send-boom');
              };
            });
            return ws;
          },
        }),
      { message: 'send-boom' }
    );
  } finally {
    await srv.close();
  }
});

test('SonioxSttSession replays early handshake messages on start and stops on close/abort', async () => {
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
              seq: 1,
              tokens: [{ text: 'early-1', is_final: true }],
            })
          );
          ws.send(
            JSON.stringify({
              seq: 2,
              tokens: [{ text: 'early-2', is_final: true }],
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

  const connectOpts = (): Parameters<typeof SonioxSttSession.connect>[0] => ({
    apiKey: 'sk_test_early_replay',
    inputSampleRate: 16000,
    ambientNoisy: false,
    isAborted: () => false,
    buildStartConfig: makeSttStartConfig,
    candidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
    connectTimeoutMs: 400,
    verifyTimeoutMs: 200,
    hedgeDelayMs: 10,
    pingIntervalMs: 5_000,
    staleTimeoutMs: 10_000,
  });

  let session: SonioxSttSession | null = null;
  try {
    // Full replay in FIFO order.
    session = await SonioxSttSession.connect(connectOpts());
    await new Promise((resolve) => setTimeout(resolve, 15));
    const delivered: Array<Record<string, unknown>> = [];
    session.start(
      makeBasicSttHandlers({
        onMessage: (msg) => delivered.push(msg as Record<string, unknown>),
      })
    );
    assert.deepEqual(
      delivered.map((msg) => msg.seq),
      [1, 2]
    );
    session.close();
    session = null;

    // Closing inside the first replayed message breaks the replay loop.
    session = await SonioxSttSession.connect(connectOpts());
    await new Promise((resolve) => setTimeout(resolve, 15));
    const closedDuringReplay: unknown[] = [];
    const closingSession = session;
    closingSession.start(
      makeBasicSttHandlers({
        onMessage: (msg) => {
          closedDuringReplay.push(msg);
          closingSession.close();
        },
      })
    );
    assert.equal(closedDuringReplay.length, 1);
    session = null;

    // isAborted becoming true before start prevents any replayed delivery.
    let aborted = false;
    session = await SonioxSttSession.connect({
      ...connectOpts(),
      isAborted: () => aborted,
    });
    await new Promise((resolve) => setTimeout(resolve, 15));
    aborted = true;
    const abortedDelivered: unknown[] = [];
    session.start(
      makeBasicSttHandlers({
        onMessage: (msg) => abortedDelivered.push(msg),
      })
    );
    assert.equal(abortedDelivered.length, 0);
    session.close();
    session = null;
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

test('SonioxSttSession assertPostHandshakeHealthy rejects post-handshake error, setup close, and late abort', async () => {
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

  const connectOpts = (
    extra: Partial<Parameters<typeof SonioxSttSession.connect>[0]> = {}
  ): Parameters<typeof SonioxSttSession.connect>[0] => ({
    apiKey: 'sk_test_post_handshake',
    inputSampleRate: 16000,
    ambientNoisy: false,
    isAborted: () => false,
    buildStartConfig: makeSttStartConfig,
    candidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
    connectTimeoutMs: 400,
    verifyTimeoutMs: 20,
    hedgeDelayMs: 10,
    pingIntervalMs: 5_000,
    staleTimeoutMs: 10_000,
    ...extra,
  });

  try {
    // Post-handshake error emitted before start()
    let capturedWs: WebSocket | null = null;
    const errSession = await SonioxSttSession.connect({
      ...connectOpts(),
      webSocketFactory: (url, options) => {
        capturedWs = new WebSocket(url, options);
        return capturedWs;
      },
    });
    capturedWs!.emit('error', new Error('post-boom'));
    assert.throws(
      () => errSession.assertPostHandshakeHealthy(),
      { message: 'post-boom' }
    );
    assert.equal(errSession['closed'], true);

    // Post-handshake close before start()
    const closeSession = await SonioxSttSession.connect(connectOpts());
    const serverSocket = sockets[sockets.length - 1]!;
    serverSocket.close(4100, 'setup-close');
    await waitForCondition(
      () => closeSession['initialConn']?.getPostHandshakeClose() != null,
      1_000,
      'post-handshake close captured'
    );
    assert.throws(
      () => closeSession.assertPostHandshakeHealthy(),
      {
        message:
          'Soniox Live STT socket closed during setup (code=4100: setup-close).',
      }
    );
    assert.equal(closeSession['closed'], true);

    // Late external abort before start()
    let aborted = false;
    const abortSession = await SonioxSttSession.connect({
      ...connectOpts(),
      isAborted: () => aborted,
    });
    aborted = true;
    assert.throws(
      () => abortSession.assertPostHandshakeHealthy(),
      { message: 'Client disconnected during Soniox Live setup.' }
    );
    assert.equal(abortSession['closed'], true);
  } finally {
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

interface SttScenarioRecord {
  path: string;
  ws: WebSocket;
  messages: Array<Record<string, unknown>>;
  binaryFrames: Buffer[];
}

async function createSttScenarioServer(options: {
  onReconnect?: (ws: WebSocket, msg: Record<string, unknown>) => void;
  onFreshStart?: (
    ws: WebSocket,
    msg: Record<string, unknown>,
    freshIndex: number
  ) => void;
  onFirstStart?: (ws: WebSocket, msg: Record<string, unknown>) => void;
  onPing?: (ws: WebSocket, msg: Record<string, unknown>) => void;
} = {}): Promise<{
  port: number;
  records: SttScenarioRecord[];
  startPayloads: Array<Record<string, unknown>>;
  reconnectCommands: Array<Record<string, unknown>>;
  close: () => Promise<void>;
}> {
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const records: SttScenarioRecord[] = [];
  const startPayloads: Array<Record<string, unknown>> = [];
  const reconnectCommands: Array<Record<string, unknown>> = [];
  let port = 0;
  let freshCount = 0;
  let firstSeen = false;

  server.on('upgrade', (req, socket, head) => {
    const path = new URL(req.url ?? '/', 'ws://127.0.0.1').pathname;
    wss.handleUpgrade(req, socket, head, (ws) => {
      const record: SttScenarioRecord = {
        path,
        ws,
        messages: [],
        binaryFrames: [],
      };
      records.push(record);
      ws.on('message', (raw, isBinary) => {
        const data = rawDataToBuffer(raw);
        if (isBinary) {
          record.binaryFrames.push(data);
          return;
        }
        const text = data.toString('utf8');
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        record.messages.push(msg);
        if (path === '/reconnect' && msg.type === 'reconnect') {
          reconnectCommands.push(msg);
          if (options.onReconnect) {
            options.onReconnect(ws, msg);
          } else {
            ws.send(
              JSON.stringify({
                type: 'reconnected',
                reconnect_token: 'tok-default-next',
                last_request: 0,
              })
            );
          }
          return;
        }
        if (msg.model) {
          startPayloads.push(msg);
          if (!firstSeen) {
            firstSeen = true;
            if (options.onFirstStart) {
              options.onFirstStart(ws, msg);
            } else if (path !== '/reconnect') {
              ws.send(
                JSON.stringify({
                  type: 'reconnect',
                  reconnect_token: 'tok-1',
                  reconnect_url: `ws://127.0.0.1:${port}/reconnect?r=1`,
                })
              );
            }
          } else if (path !== '/reconnect') {
            freshCount += 1;
            if (options.onFreshStart) {
              options.onFreshStart(ws, msg, freshCount);
            } else {
              ws.send(JSON.stringify({ type: 'pong' }));
            }
          }
          return;
        }
        if (msg.type === 'ping') {
          if (path !== '/reconnect') {
            if (options.onPing) {
              options.onPing(ws, msg);
            } else {
              ws.send(JSON.stringify({ type: 'pong' }));
            }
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

  return {
    port,
    records,
    startPayloads,
    reconnectCommands,
    close: async () => {
      for (const record of records) {
        try {
          record.ws.terminate();
        } catch {
          // ignore
        }
      }
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test('SonioxSttSession reconnect handshake timeout falls back to a fresh stream and fires commit hooks', async () => {
  const scenario = await createSttScenarioServer({
    onReconnect: () => {
      // Deliberately never send reconnected.
    },
  });
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };
  let session: SonioxSttSession | null = null;
  try {
    const commits: string[] = [];
    let asrSwaps = 0;
    let sttReconnects = 0;
    const runtimeCloses: Array<{ code: number; reason: string }> = [];
    session = await SonioxSttSession.connect({
      apiKey: 'sk_test_reconnect_timeout',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => false,
      buildStartConfig: makeSttStartConfig,
      candidateUrls: [`ws://127.0.0.1:${scenario.port}/transcribe-websocket`],
      connectTimeoutMs: 400,
      verifyTimeoutMs: 20,
      hedgeDelayMs: 10,
      pingIntervalMs: 10_000,
      staleTimeoutMs: 10_000,
      reconnectHandshakeTimeoutMs: 35,
    });
    session.start(
      makeBasicSttHandlers({
        onBeforeSocketCommit: (reason) => commits.push(reason),
        onBeforeAsrStallSwap: () => {
          asrSwaps += 1;
        },
        onSttReconnect: () => {
          sttReconnects += 1;
        },
        onRuntimeClose: (code, reason) => runtimeCloses.push({ code, reason }),
      })
    );
    await waitForCondition(
      () => scenario.startPayloads.length === 1,
      1_000,
      'initial start'
    );
    scenario.records[0]!.ws.terminate();
    await waitForCondition(
      () =>
        scenario.startPayloads.length >= 2 &&
        scenario.records.some((r) => r.path === '/transcribe-websocket' && r !== scenario.records[0]),
      2_000,
      'fresh fallback after reconnect timeout'
    );
    assert.ok(
      warnings.some((line) =>
        line.includes('Soniox reconnect handshake timed out')
      )
    );
    assert.ok(
      warnings.some((line) =>
        line.includes('Native Soniox reconnect failed; falling back to a fresh stream')
      )
    );
    assert.deepEqual(commits, ['asr_stall']);
    assert.equal(asrSwaps, 1);
    assert.equal(sttReconnects, 1);
    assert.deepEqual(runtimeCloses, []);
    const freshStart = scenario.startPayloads[1]!;
    assert.equal(freshStart.reconnect_token, undefined);
    assert.equal(freshStart.last_request, undefined);
  } finally {
    console.warn = originalWarn;
    session?.close();
    await scenario.close();
  }
});

test('SonioxSttSession rejects invalid reconnect token/last_request responses and reconnect error frames with exact warnings', async () => {
  const cases: Array<{
    name: string;
    response: Record<string, unknown>;
    warningPattern: RegExp;
  }> = [
    {
      name: 'missing token',
      response: { type: 'reconnected', last_request: 0 },
      warningPattern: /invalid reconnect_token/,
    },
    {
      name: 'empty token',
      response: { type: 'reconnected', reconnect_token: '', last_request: 0 },
      warningPattern: /invalid reconnect_token/,
    },
    {
      name: 'overlong token',
      response: {
        type: 'reconnected',
        reconnect_token: 'a'.repeat(4097),
        last_request: 0,
      },
      warningPattern: /invalid reconnect_token/,
    },
    {
      name: 'non-string token',
      response: { type: 'reconnected', reconnect_token: 42, last_request: 0 },
      warningPattern: /invalid reconnect_token/,
    },
    {
      name: 'missing last_request',
      response: { type: 'reconnected', reconnect_token: 'tok-2' },
      warningPattern: /invalid last_request/,
    },
    {
      name: 'negative last_request',
      response: {
        type: 'reconnected',
        reconnect_token: 'tok-2',
        last_request: -1,
      },
      warningPattern: /invalid last_request/,
    },
    {
      name: 'fractional last_request',
      response: {
        type: 'reconnected',
        reconnect_token: 'tok-2',
        last_request: 1.5,
      },
      warningPattern: /invalid last_request/,
    },
    {
      name: 'string last_request',
      response: {
        type: 'reconnected',
        reconnect_token: 'tok-2',
        last_request: '0',
      },
      warningPattern: /invalid last_request/,
    },
    {
      name: 'rejected error payload',
      response: {
        error_code: 400,
        error_type: 'reconnect_failed',
        error_message: 'expired token',
      },
      warningPattern: /Soniox reconnect rejected \(400\): expired token/,
    },
    {
      name: 'rejected type with error_type',
      response: { error_type: 'reconnect_failed' },
      warningPattern: /Soniox reconnect rejected \(reconnect_failed\): reconnect failed/,
    },
    {
      name: 'rejected type only',
      response: { type: 'reconnect_failed' },
      warningPattern: /Soniox reconnect rejected \(error\): reconnect failed/,
    },
    {
      name: 'rejected code only',
      response: { error_code: 404 },
      warningPattern: /Soniox reconnect rejected \(404\): reconnect failed/,
    },
  ];

  const originalWarn = console.warn;
  const warnings: string[] = [];
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };

  try {
    for (const testCase of cases) {
      warnings.length = 0;
      const scenario = await createSttScenarioServer({
        onReconnect: (ws, msg) => {
          if (msg.type === 'reconnect') {
            ws.send(JSON.stringify(testCase.response));
          }
        },
      });
      let session: SonioxSttSession | null = null;
      try {
        session = await SonioxSttSession.connect({
          apiKey: 'sk_test_invalid_reconnect_response',
          inputSampleRate: 16000,
          ambientNoisy: false,
          isAborted: () => false,
          buildStartConfig: makeSttStartConfig,
          candidateUrls: [`ws://127.0.0.1:${scenario.port}/transcribe-websocket`],
          connectTimeoutMs: 400,
          verifyTimeoutMs: 20,
          hedgeDelayMs: 10,
          pingIntervalMs: 10_000,
          staleTimeoutMs: 10_000,
          reconnectHandshakeTimeoutMs: 400,
        });
        session.start(makeBasicSttHandlers());
        await waitForCondition(
          () => scenario.startPayloads.length === 1,
          1_000,
          `${testCase.name} initial start`
        );
        scenario.records[0]!.ws.terminate();
        await waitForCondition(
          () => scenario.startPayloads.length >= 2,
          2_000,
          `${testCase.name} fresh fallback`
        );
        assert.ok(
          warnings.some((line) => testCase.warningPattern.test(line)),
          `${testCase.name}: expected ${testCase.warningPattern} in ${warnings.join(' | ')}`
        );
      } finally {
        session?.close();
        await scenario.close();
      }
    }
  } finally {
    console.warn = originalWarn;
  }
});

test('SonioxSttSession rejects reconnect connections with post-handshake errors before commit and falls back fresh', async () => {
  const scenario = await createSttScenarioServer({
    onReconnect: (ws, msg) => {
      if (msg.type !== 'reconnect') return;
      ws.send(
        JSON.stringify({
          type: 'reconnected',
          reconnect_token: 'tok-2',
          last_request: 0,
        })
      );
      ws.send(
        JSON.stringify({
          error_code: 500,
          error_message: 'post-reconnect-boom',
        })
      );
    },
  });
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };
  let session: SonioxSttSession | null = null;
  try {
    session = await SonioxSttSession.connect({
      apiKey: 'sk_test_reconnect_post_error',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => false,
      buildStartConfig: makeSttStartConfig,
      candidateUrls: [`ws://127.0.0.1:${scenario.port}/transcribe-websocket`],
      connectTimeoutMs: 400,
      verifyTimeoutMs: 20,
      hedgeDelayMs: 10,
      pingIntervalMs: 10_000,
      staleTimeoutMs: 10_000,
      reconnectHandshakeTimeoutMs: 300,
    });
    session.start(makeBasicSttHandlers());
    await waitForCondition(
      () => scenario.startPayloads.length === 1,
      1_000,
      'initial start'
    );
    scenario.records[0]!.ws.terminate();
    await waitForCondition(
      () => scenario.startPayloads.length >= 2,
      2_000,
      'fresh fallback after post-handshake error'
    );
    assert.ok(
      warnings.some((line) =>
        line.includes('post-reconnect-boom')
      ),
      `expected post-handshake reconnect error warning, got ${warnings.join(' | ')}`
    );
  } finally {
    console.warn = originalWarn;
    session?.close();
    await scenario.close();
  }
});

test('SonioxSttSession reconnect replays early messages, updates reconnect metadata, and validates rotated reconnect_url', async () => {
  let updatedUrl = '';
  const scenario = await createSttScenarioServer({
    onReconnect: (ws, msg) => {
      if (msg.type !== 'reconnect') return;
      ws.send(
        JSON.stringify({
          seq: 7,
          tokens: [{ text: 'replayed-connected', is_final: true }],
        })
      );
      ws.send(
        JSON.stringify({
          type: 'reconnected',
          reconnect_token: 'tok-2',
          last_request: 0,
          reconnect_url: updatedUrl,
        })
      );
    },
  });
  updatedUrl = `ws://127.0.0.1:${scenario.port}/reconnect-v2`;
  const originalWarn = console.warn;
  const warnings: string[] = [];
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };
  let session: SonioxSttSession | null = null;
  try {
    const messages: Array<Record<string, unknown>> = [];
    session = await SonioxSttSession.connect({
      apiKey: 'sk_test_reconnect_early',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => false,
      buildStartConfig: makeSttStartConfig,
      candidateUrls: [`ws://127.0.0.1:${scenario.port}/transcribe-websocket`],
      connectTimeoutMs: 400,
      verifyTimeoutMs: 20,
      hedgeDelayMs: 10,
      pingIntervalMs: 10_000,
      staleTimeoutMs: 10_000,
      reconnectHandshakeTimeoutMs: 300,
    });
    session.start(
      makeBasicSttHandlers({
        onMessage: (msg) => messages.push(msg as Record<string, unknown>),
      })
    );
    await waitForCondition(
      () => scenario.startPayloads.length === 1,
      1_000,
      'initial start'
    );
    scenario.records[0]!.ws.terminate();
    await waitForCondition(
      () =>
        messages.some(
          (m) =>
            Array.isArray(m.tokens) &&
            m.tokens.some(
              (token) =>
                typeof token === 'object' &&
                token !== null &&
                (token as Record<string, unknown>).text === 'replayed-connected'
            )
        ),
      2_000,
      'early reconnect message replay'
    );
    assert.equal(session['reconnectToken'], 'tok-2');
    assert.equal(session['reconnectUrl'], updatedUrl);
    assert.equal(session['lastSeq'], 7);
    assert.equal(scenario.reconnectCommands.length, 1);
    assert.equal(
      warnings.some((line) => /Rejected unsafe Soniox reconnect_url/.test(line)),
      false
    );
    assert.equal(scenario.startPayloads.length, 1, 'reconnect must not open a fresh stream');
  } finally {
    console.warn = originalWarn;
    session?.close();
    await scenario.close();
  }
});

test('SonioxSttSession recovery buffer enforces frame/byte caps and sendAudioBase64 length ceiling', async () => {
  const scenario = await createSttScenarioServer({
    onFirstStart: (ws) => ws.send(JSON.stringify({ type: 'pong' })),
  });
  let session: SonioxSttSession | null = null;
  try {
    session = await SonioxSttSession.connect({
      apiKey: 'sk_test_recovery_caps',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => false,
      buildStartConfig: makeSttStartConfig,
      candidateUrls: [`ws://127.0.0.1:${scenario.port}/transcribe-websocket`],
      connectTimeoutMs: 400,
      verifyTimeoutMs: 20,
      hedgeDelayMs: 10,
      pingIntervalMs: 100_000,
      staleTimeoutMs: 10_000,
      maxRecoveryBufferFrames: 2,
      maxRecoveryBufferBytes: 100,
    });
    for (const fill of [1, 2, 3]) {
      session.sendAudioPcm16(Buffer.alloc(8, fill));
    }
    const frames = session['outboundBuffer'] as Array<{
      seq: number;
      bytes: number;
    }>;
    assert.deepEqual(
      frames.map((frame) => frame.seq),
      [2, 3]
    );
    assert.equal(session['outboundBufferBytes'], 16);
    session.close();
    session = null;

    session = await SonioxSttSession.connect({
      apiKey: 'sk_test_recovery_bytes_cap',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => false,
      buildStartConfig: makeSttStartConfig,
      candidateUrls: [`ws://127.0.0.1:${scenario.port}/transcribe-websocket`],
      connectTimeoutMs: 400,
      verifyTimeoutMs: 20,
      hedgeDelayMs: 10,
      pingIntervalMs: 100_000,
      staleTimeoutMs: 10_000,
      maxRecoveryBufferFrames: 10,
      maxRecoveryBufferBytes: 12,
    });
    for (const fill of [1, 2, 3]) {
      session.sendAudioPcm16(Buffer.alloc(8, fill));
    }
    const byteCapped = session['outboundBuffer'] as Array<{ seq: number }>;
    assert.deepEqual(
      byteCapped.map((frame) => frame.seq),
      [3]
    );
    assert.equal(session['outboundBufferBytes'], 8);

    // sendAudioBase64 ceiling: empty/oversized ignored; aligned 349528-char base64
    // frames (262144 raw bytes with '==' padding) are accepted.
    const callbacks: number[] = [];
    session.sendAudioBase64('', (pcm) => callbacks.push(pcm.length));
    session.sendAudioBase64('!!!!', (pcm) => callbacks.push(pcm.length));
    session.sendAudioBase64('A'.repeat(349_529), (pcm) =>
      callbacks.push(pcm.length)
    );
    assert.equal(callbacks.length, 0);
    session.sendAudioBase64('AAAA', (pcm) => callbacks.push(pcm.length));
    assert.deepEqual(callbacks, [2]);
    const maxFrameBase64 = Buffer.alloc(262_144, 0x41).toString('base64');
    assert.equal(maxFrameBase64.length, 349_528);
    session.sendAudioBase64(maxFrameBase64, (pcm) =>
      callbacks.push(pcm.length)
    );
    assert.deepEqual(callbacks, [2, 262_144]);
    // Unpadded 349,528-char base64 decodes to 262,146 bytes (> 262,144 ceiling)
    // and MUST be rejected despite matching the base64 character-length cap.
    const unpaddedOversize = 'A'.repeat(349_528);
    session.sendAudioBase64(unpaddedOversize, (pcm) =>
      callbacks.push(pcm.length)
    );
    const oneByteOverPadding = Buffer.alloc(262_145, 0x41).toString('base64');
    assert.equal(oneByteOverPadding.length, 349_528);
    session.sendAudioBase64(oneByteOverPadding, (pcm) =>
      callbacks.push(pcm.length)
    );
    assert.deepEqual(callbacks, [2, 262_144]);
    await waitForCondition(
      () =>
        scenario.records[1]!.binaryFrames.some(
          (frame) => frame.length === 262_144
        ),
      1_000,
      'boundary-sized base64 frame sent'
    );
  } finally {
    session?.close();
    await scenario.close();
  }
});

test('SonioxSttSession drops queued agent_text and finalize but replays PCM audio onto a fresh recycle socket', async () => {
  let releaseFreshHandshake: () => void = () => {};
  const freshHandshakeGate = new Promise<void>((resolve) => {
    releaseFreshHandshake = resolve;
  });
  let freshSocket: WebSocket | null = null;
  const scenario = await createSttScenarioServer({
    onFirstStart: (ws) => ws.send(JSON.stringify({ type: 'pong' })),
    onPing: (ws) => {
      if (ws === freshSocket) return;
      ws.send(JSON.stringify({ type: 'pong' }));
    },
    onFreshStart: (ws) => {
      freshSocket = ws;
      void freshHandshakeGate.then(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'pong' }));
        }
      });
    },
  });
  let session: SonioxSttSession | null = null;
  try {
    session = await SonioxSttSession.connect({
      apiKey: 'sk_test_queue_agent_text',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => false,
      buildStartConfig: makeSttStartConfig,
      candidateUrls: [`ws://127.0.0.1:${scenario.port}/transcribe-websocket`],
      connectTimeoutMs: 400,
      verifyTimeoutMs: 300,
      hedgeDelayMs: 10,
      pingIntervalMs: 100_000,
      staleTimeoutMs: 10_000,
      maxRecoveryBufferFrames: 32,
    });
    const commits: string[] = [];
    session.start(
      makeBasicSttHandlers({
        onBeforeSocketCommit: (reason) => commits.push(reason),
      })
    );
    await waitForCondition(
      () => scenario.startPayloads.length === 1,
      1_000,
      'initial start'
    );
    const recycle = (
      session as unknown as {
        recycleSocket: (
          reason: string,
          options?: { freshStream?: boolean }
        ) => Promise<void>;
      }
    ).recycleSocket('asr_stall', { freshStream: true });
    await waitForCondition(
      () => scenario.startPayloads.length >= 2,
      2_000,
      'replacement start sent'
    );
    const queuedPcm = Buffer.alloc(640, 0x33);
    session.sendAudioPcm16(queuedPcm);
    assert.equal(session.sendAgentText('queued-agent', true), true);
    assert.equal(session.sendAgentText('', false), true);
    assert.equal(session.sendFinalize(), true);
    releaseFreshHandshake();
    await recycle;
    await waitForCondition(
      () => commits.includes('asr_stall'),
      2_000,
      'replacement committed'
    );
    const freshRecord = scenario.records.find(
      (record) =>
        record !== scenario.records[0] &&
        record.path === '/transcribe-websocket'
    );
    assert.ok(freshRecord);
    await waitForCondition(
      () => freshRecord.binaryFrames.length >= 1,
      1_000,
      'queued PCM audio replayed on replacement socket'
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(freshRecord.binaryFrames.length, 1);
    assert.equal(freshRecord.binaryFrames[0]!.equals(queuedPcm), true);
    assert.deepEqual(
      freshRecord.messages.filter((msg) => msg.type === 'agent_text'),
      [],
      'queued agent_text must never be replayed onto a fresh socket'
    );
    assert.equal(
      freshRecord.messages.some((msg) => msg.type === 'finalize'),
      false,
      'queued finalize must never be replayed onto a fresh socket'
    );
  } finally {
    releaseFreshHandshake();
    session?.close();
    await scenario.close();
  }
});

test('SonioxSttSession scheduleMemoryRefresh polls busy audio, honors max-wait allowBusyAudio, and defers while recycle is in flight', async () => {
  let delayFreshPong = false;
  let delayedPongWs: WebSocket | null = null;
  const scenario = await createSttScenarioServer({
    onFirstStart: (ws) => ws.send(JSON.stringify({ type: 'pong' })),
    onPing: (ws) => {
      if (ws === delayedPongWs) return;
      ws.send(JSON.stringify({ type: 'pong' }));
    },
    onFreshStart: (ws, _msg, freshIndex) => {
      if (freshIndex === 2 && delayFreshPong) {
        delayedPongWs = ws;
        setTimeout(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'pong' }));
          }
        }, 80);
      } else {
        ws.send(JSON.stringify({ type: 'pong' }));
      }
    },
  });
  let session: SonioxSttSession | null = null;
  try {
    const commits: string[] = [];
    session = await SonioxSttSession.connect({
      apiKey: 'sk_test_memory_refresh_busy',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => false,
      buildStartConfig: makeSttStartConfig,
      candidateUrls: [`ws://127.0.0.1:${scenario.port}/transcribe-websocket`],
      connectTimeoutMs: 400,
      verifyTimeoutMs: 300,
      hedgeDelayMs: 10,
      pingIntervalMs: 100_000,
      staleTimeoutMs: 10_000,
      refreshIdleDelayMs: 20,
      maxRecoveryBufferFrames: 128,
    });
    session.start(
      makeBasicSttHandlers({
        onBeforeSocketCommit: (reason) => commits.push(reason),
      })
    );
    await waitForCondition(
      () => scenario.startPayloads.length === 1,
      1_000,
      'initial start'
    );
    const activeSession = session;
    const loudPcm = Buffer.alloc(640, 0);
    for (let i = 0; i + 1 < loudPcm.length; i += 2) {
      loudPcm.writeInt16LE(12_000, i);
    }
    activeSession.sendAudioPcm16(loudPcm);
    assert.ok(Number(activeSession['lastNonSilentAudioSentAt']) > 0);

    activeSession.scheduleMemoryRefresh();
    const busyTimer = setInterval(() => {
      activeSession.sendAudioPcm16(loudPcm);
    }, 5);
    await new Promise((resolve) => setTimeout(resolve, 80));
    clearInterval(busyTimer);
    assert.equal(
      scenario.startPayloads.length,
      1,
      'busy audio must defer refresh until quiet'
    );

    // Aging the last non-silent audio past refreshIdleDelayMs allows the refresh.
    activeSession['lastNonSilentAudioSentAt'] = Date.now() - 100;
    await waitForCondition(
      () => scenario.startPayloads.length >= 2 && commits.length === 1,
      2_000,
      'quiet memory refresh'
    );
    assert.deepEqual(commits, ['memory_refresh']);
    assert.equal(scenario.startPayloads[1]?.reconnect_token, undefined);

    // Max-wait elapsed while busy audio is active forces allowBusyAudio commit
    // even though more non-silent audio arrives during the replacement handshake.
    delayFreshPong = true;
    activeSession.sendAudioPcm16(loudPcm);
    activeSession['memoryRefreshRequestedAt'] = Date.now() - 16_000;
    activeSession.scheduleMemoryRefresh();
    await waitForCondition(
      () => scenario.startPayloads.length >= 3,
      2_000,
      'busy max-wait replacement start'
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    activeSession.sendAudioPcm16(loudPcm);
    await waitForCondition(
      () => commits.length >= 2,
      2_000,
      'busy max-wait memory refresh commit'
    );
    assert.deepEqual(commits, ['memory_refresh', 'memory_refresh']);

    // recycleInFlight defers the next refresh until the current recycle unwinds.
    delayFreshPong = false;
    activeSession['recycleInFlight'] = true;
    activeSession.scheduleMemoryRefresh();
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(scenario.startPayloads.length, 3);
    activeSession['recycleInFlight'] = false;
    await waitForCondition(
      () => scenario.startPayloads.length >= 4 && commits.length >= 3,
      2_000,
      'deferred refresh after recycleInFlight clears'
    );
    assert.deepEqual(commits, [
      'memory_refresh',
      'memory_refresh',
      'memory_refresh',
    ]);
  } finally {
    session?.close();
    await scenario.close();
  }
});

test('SonioxSttSession memory_refresh aborts the replacement when speech starts during handshake (without allowBusyAudio)', async () => {
  let delayedPongWs: WebSocket | null = null;
  const scenario = await createSttScenarioServer({
    onFirstStart: (ws) => ws.send(JSON.stringify({ type: 'pong' })),
    onPing: (ws) => {
      if (ws === delayedPongWs) return;
      ws.send(JSON.stringify({ type: 'pong' }));
    },
    onFreshStart: (ws) => {
      delayedPongWs = ws;
      setTimeout(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'pong' }));
        }
      }, 70);
    },
  });
  let session: SonioxSttSession | null = null;
  try {
    const commits: string[] = [];
    session = await SonioxSttSession.connect({
      apiKey: 'sk_test_memory_refresh_speech_start',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => false,
      buildStartConfig: makeSttStartConfig,
      candidateUrls: [`ws://127.0.0.1:${scenario.port}/transcribe-websocket`],
      connectTimeoutMs: 400,
      verifyTimeoutMs: 300,
      hedgeDelayMs: 10,
      pingIntervalMs: 100_000,
      staleTimeoutMs: 10_000,
      refreshIdleDelayMs: 100,
      maxRecoveryBufferFrames: 64,
    });
    session.start(
      makeBasicSttHandlers({
        onBeforeSocketCommit: (reason) => commits.push(reason),
      })
    );
    await waitForCondition(
      () => scenario.startPayloads.length === 1,
      1_000,
      'initial start'
    );
    session.scheduleMemoryRefresh();
    await waitForCondition(
      () => scenario.startPayloads.length >= 2,
      2_000,
      'replacement handshake started'
    );
    const loudPcm = Buffer.alloc(640, 0);
    for (let i = 0; i + 1 < loudPcm.length; i += 2) {
      loudPcm.writeInt16LE(12_000, i);
    }
    session.sendAudioPcm16(loudPcm);
    await waitForCondition(
      () =>
        session?.['pendingMemoryRefresh'] === true &&
        session?.['recycleInFlight'] === false,
      2_000,
      'replacement rejected due to speech during handshake'
    );
    assert.deepEqual(commits, []);
    assert.equal(scenario.startPayloads.length, 2);
    const replacement = scenario.records.find(
      (record) => record !== scenario.records[0]
    );
    assert.ok(replacement);
    await waitForCondition(
      () => replacement.ws.readyState !== WebSocket.OPEN,
      1_000,
      'replacement socket terminated'
    );
    assert.equal(session['activeWs'].readyState, WebSocket.OPEN);
  } finally {
    session?.close();
    await scenario.close();
  }
});

test('SonioxSttSession notifyTurnIdle delays periodic rotation for quiet gap and defers for playback/router state', async () => {
  const scenario = await createSttScenarioServer({
    onFirstStart: (ws) => ws.send(JSON.stringify({ type: 'pong' })),
  });
  let session: SonioxSttSession | null = null;
  try {
    const commits: string[] = [];
    let rotated = 0;
    session = await SonioxSttSession.connect({
      apiKey: 'sk_test_periodic_delayed',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => false,
      buildStartConfig: makeSttStartConfig,
      candidateUrls: [`ws://127.0.0.1:${scenario.port}/transcribe-websocket`],
      connectTimeoutMs: 400,
      verifyTimeoutMs: 20,
      hedgeDelayMs: 10,
      pingIntervalMs: 100_000,
      staleTimeoutMs: 10_000,
      refreshIdleDelayMs: 50,
      maxSessionMs: 40,
    });
    session.start(
      makeBasicSttHandlers({
        onBeforeSocketCommit: (reason) => commits.push(reason),
        onSessionRotated: () => {
          rotated += 1;
        },
      })
    );
    await waitForCondition(
      () => scenario.startPayloads.length === 1,
      1_000,
      'initial start'
    );
    const loudPcm = Buffer.alloc(640, 0);
    for (let i = 0; i + 1 < loudPcm.length; i += 2) {
      loudPcm.writeInt16LE(12_000, i);
    }
    session.sendAudioPcm16(loudPcm);
    session['streamOpenedAt'] = Date.now() - 100;

    session.notifyTurnIdle();
    assert.equal(
      scenario.startPayloads.length,
      1,
      'recent speech must delay periodic rotation'
    );
    assert.notEqual(session['periodicRotateTimer'], null);
    await waitForCondition(
      () => scenario.startPayloads.length >= 2 && rotated === 1,
      2_000,
      'delayed periodic fresh rotation'
    );
    assert.deepEqual(commits, ['periodic-session-refresh']);
  } finally {
    session?.close();
    await scenario.close();
  }

  const playbackScenario = await createSttScenarioServer({
    onFirstStart: (ws) => ws.send(JSON.stringify({ type: 'pong' })),
  });
  let second: SonioxSttSession | null = null;
  try {
    const commits: string[] = [];
    let playbackActive = true;
    let routerIdle = true;
    second = await SonioxSttSession.connect({
      apiKey: 'sk_test_periodic_playback_defer',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => false,
      buildStartConfig: makeSttStartConfig,
      candidateUrls: [
        `ws://127.0.0.1:${playbackScenario.port}/transcribe-websocket`,
      ],
      connectTimeoutMs: 400,
      verifyTimeoutMs: 20,
      hedgeDelayMs: 10,
      pingIntervalMs: 100_000,
      staleTimeoutMs: 10_000,
      refreshIdleDelayMs: 5,
      maxSessionMs: 30,
    });
    second.start(
      makeBasicSttHandlers({
        isRouterIdle: () => routerIdle,
        isPlaybackOrAgentTextActive: () => playbackActive,
        onBeforeSocketCommit: (reason) => commits.push(reason),
      })
    );
    await waitForCondition(
      () => playbackScenario.startPayloads.length === 1,
      1_000,
      'second initial start'
    );
    second['streamOpenedAt'] = Date.now() - 100;
    second.notifyTurnIdle();
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(playbackScenario.startPayloads.length, 1);
    assert.equal(second['pendingPeriodicFreshRotation'], true);

    playbackActive = false;
    routerIdle = false;
    second.notifyTurnIdle();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(playbackScenario.startPayloads.length, 1);

    routerIdle = true;
    second.notifyTurnIdle();
    await waitForCondition(
      () => playbackScenario.startPayloads.length >= 2 && commits.length === 1,
      2_000,
      'periodic rotation after playback and router clear'
    );
    assert.deepEqual(commits, ['periodic-session-refresh']);
  } finally {
    second?.close();
    await playbackScenario.close();
  }
});

test('SonioxSttSession periodic replacement failure closes runtime with 1011 and memory refresh config change uses fresh stream', async () => {
  const failScenario = await createSttScenarioServer({
    onFirstStart: (ws) => ws.send(JSON.stringify({ type: 'pong' })),
    onFreshStart: (ws) => {
      ws.close(4000, 'fresh-fail');
    },
  });
  let failingSession: SonioxSttSession | null = null;
  try {
    const runtimeCloses: Array<{ code: number; reason: string }> = [];
    const commits: string[] = [];
    failingSession = await SonioxSttSession.connect({
      apiKey: 'sk_test_periodic_fail',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => false,
      buildStartConfig: makeSttStartConfig,
      candidateUrls: [`ws://127.0.0.1:${failScenario.port}/transcribe-websocket`],
      connectTimeoutMs: 400,
      verifyTimeoutMs: 300,
      hedgeDelayMs: 10,
      pingIntervalMs: 100_000,
      staleTimeoutMs: 10_000,
      refreshIdleDelayMs: 5,
      maxSessionMs: 30,
    });
    failingSession.start(
      makeBasicSttHandlers({
        onRuntimeClose: (code, reason) => runtimeCloses.push({ code, reason }),
        onBeforeSocketCommit: (reason) => commits.push(reason),
      })
    );
    await waitForCondition(
      () => failScenario.startPayloads.length === 1,
      1_000,
      'failing scenario initial start'
    );
    failingSession['streamOpenedAt'] = Date.now() - 100;
    failingSession.notifyTurnIdle();
    await waitForCondition(
      () => runtimeCloses.length === 1,
      2_000,
      'periodic replacement failure runtime close'
    );
    assert.equal(runtimeCloses[0]?.code, 1011);
    assert.match(runtimeCloses[0]?.reason ?? '', /fresh-fail/);
    assert.deepEqual(commits, []);
    assert.equal(failingSession['closed'], true);
  } finally {
    failingSession?.close();
    await failScenario.close();
  }

  const scenario = await createSttScenarioServer({
    onFirstStart: (ws) => ws.send(JSON.stringify({ type: 'pong' })),
  });
  let session: SonioxSttSession | null = null;
  try {
    let speakerName = 'Sten';
    const commits: string[] = [];
    session = await SonioxSttSession.connect({
      apiKey: 'sk_test_memory_config_change',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => false,
      buildStartConfig: () =>
        buildSonioxLiveStartConfig({
          direction: 'auto',
          partnerLang: 'en',
          turnMode: 'auto',
          tone: 'couple',
          enSpeakerName: speakerName,
          thSpeakerName: 'Ploy',
          recentContext: [],
          speakerMemory: { vocabulary: [], corrections: [] },
        }),
      candidateUrls: [`ws://127.0.0.1:${scenario.port}/transcribe-websocket`],
      connectTimeoutMs: 400,
      verifyTimeoutMs: 20,
      hedgeDelayMs: 10,
      pingIntervalMs: 100_000,
      staleTimeoutMs: 10_000,
      refreshIdleDelayMs: 5,
    });
    session.start(
      makeBasicSttHandlers({
        onBeforeSocketCommit: (reason) => commits.push(reason),
      })
    );
    await waitForCondition(
      () => scenario.startPayloads.length === 1,
      1_000,
      'config change initial start'
    );
    speakerName = 'ChangedName';
    session.scheduleMemoryRefresh();
    await waitForCondition(
      () => scenario.startPayloads.length >= 2 && commits.length === 1,
      2_000,
      'config-change memory refresh'
    );
    assert.deepEqual(commits, ['memory_refresh']);
    assert.notDeepEqual(
      scenario.startPayloads[0]?.context,
      scenario.startPayloads[1]?.context
    );
    assert.match(
      JSON.stringify(scenario.startPayloads[1]?.context ?? ''),
      /ChangedName/
    );
  } finally {
    session?.close();
    await scenario.close();
  }
});

test('SonioxSttSession memory refresh with unchanged config and reconnect metadata uses native recovery with memory_refresh commit reason', async () => {
  const scenario = await createSttScenarioServer();
  let session: SonioxSttSession | null = null;
  try {
    const commits: string[] = [];
    let sessionRotated = 0;
    session = await SonioxSttSession.connect({
      apiKey: 'sk_test_memory_native_recovery',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => false,
      buildStartConfig: makeSttStartConfig,
      candidateUrls: [`ws://127.0.0.1:${scenario.port}/transcribe-websocket`],
      connectTimeoutMs: 400,
      verifyTimeoutMs: 20,
      hedgeDelayMs: 10,
      pingIntervalMs: 100_000,
      staleTimeoutMs: 10_000,
      refreshIdleDelayMs: 5,
    });
    session.start(
      makeBasicSttHandlers({
        onBeforeSocketCommit: (reason) => commits.push(reason),
        onSessionRotated: () => {
          sessionRotated += 1;
        },
      })
    );
    await waitForCondition(
      () =>
        scenario.records[0]?.messages.some(
          (msg) => typeof msg.type === 'string'
        ) === true,
      1_000,
      'initial start'
    );
    await new Promise((resolve) => setTimeout(resolve, 15));
    session.scheduleMemoryRefresh();
    await waitForCondition(
      () => commits.length === 1,
      2_000,
      'native recovery memory refresh commit'
    );
    assert.deepEqual(commits, ['memory_refresh']);
    assert.equal(sessionRotated, 0);
    assert.equal(scenario.reconnectCommands.length, 1);
    assert.equal(scenario.startPayloads.length, 1);
    assert.equal(session['reconnectToken'], 'tok-default-next');
  } finally {
    session?.close();
    await scenario.close();
  }
});

test('SonioxSttSession asr_stall recycle fires swap and commit hooks with asr_stall reason', async () => {
  const scenario = await createSttScenarioServer({
    onFirstStart: (ws) => ws.send(JSON.stringify({ type: 'pong' })),
  });
  let session: SonioxSttSession | null = null;
  try {
    let swaps = 0;
    const commits: string[] = [];
    session = await SonioxSttSession.connect({
      apiKey: 'sk_test_asr_stall_hooks',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => false,
      buildStartConfig: makeSttStartConfig,
      candidateUrls: [`ws://127.0.0.1:${scenario.port}/transcribe-websocket`],
      connectTimeoutMs: 400,
      verifyTimeoutMs: 20,
      hedgeDelayMs: 10,
      pingIntervalMs: 100_000,
      staleTimeoutMs: 10_000,
      maxRecoveryBufferFrames: 64,
    });
    session.start(
      makeBasicSttHandlers({
        onBeforeAsrStallSwap: () => {
          swaps += 1;
        },
        onBeforeSocketCommit: (reason) => commits.push(reason),
      })
    );
    await waitForCondition(
      () => scenario.startPayloads.length === 1,
      1_000,
      'asr stall initial start'
    );
    const recycle = (
      session as unknown as {
        recycleSocket: (
          reason: string,
          options?: { freshStream?: boolean }
        ) => Promise<void>;
      }
    ).recycleSocket('asr_stall', { freshStream: true });
    await recycle;
    assert.equal(swaps, 1);
    assert.deepEqual(commits, ['asr_stall']);
    assert.equal(scenario.startPayloads.length, 2);
    assert.equal(scenario.startPayloads[1]?.reconnect_token, undefined);
  } finally {
    session?.close();
    await scenario.close();
  }
});

test('SonioxSttSession periodic recycle aborts replacement when speech starts during handshake', async () => {
  let delayedPongWs: WebSocket | null = null;
  const scenario = await createSttScenarioServer({
    onFirstStart: (ws) => ws.send(JSON.stringify({ type: 'pong' })),
    onPing: (ws) => {
      if (ws === delayedPongWs) return;
      ws.send(JSON.stringify({ type: 'pong' }));
    },
    onFreshStart: (ws) => {
      delayedPongWs = ws;
      setTimeout(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'pong' }));
        }
      }, 70);
    },
  });
  let session: SonioxSttSession | null = null;
  try {
    const commits: string[] = [];
    session = await SonioxSttSession.connect({
      apiKey: 'sk_test_periodic_speech_start',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => false,
      buildStartConfig: makeSttStartConfig,
      candidateUrls: [`ws://127.0.0.1:${scenario.port}/transcribe-websocket`],
      connectTimeoutMs: 400,
      verifyTimeoutMs: 300,
      hedgeDelayMs: 10,
      pingIntervalMs: 100_000,
      staleTimeoutMs: 10_000,
      refreshIdleDelayMs: 5,
      maxSessionMs: 30,
      maxRecoveryBufferFrames: 64,
    });
    session.start(
      makeBasicSttHandlers({
        onBeforeSocketCommit: (reason) => commits.push(reason),
      })
    );
    await waitForCondition(
      () => scenario.startPayloads.length === 1,
      1_000,
      'periodic speech initial start'
    );
    session['streamOpenedAt'] = Date.now() - 100;
    session.notifyTurnIdle();
    await waitForCondition(
      () => scenario.startPayloads.length >= 2,
      1_000,
      'periodic replacement handshake started'
    );
    const loudPcm = Buffer.alloc(640, 0);
    for (let i = 0; i + 1 < loudPcm.length; i += 2) {
      loudPcm.writeInt16LE(12_000, i);
    }
    session.sendAudioPcm16(loudPcm);
    await waitForCondition(
      () =>
        session?.['pendingPeriodicFreshRotation'] === true &&
        session?.['recycleInFlight'] === false,
      2_000,
      'periodic replacement rejected due to speech'
    );
    assert.deepEqual(commits, []);
    assert.equal(scenario.startPayloads.length, 2);
    const replacement = scenario.records.find(
      (record) => record !== scenario.records[0]
    );
    assert.ok(replacement);
    await waitForCondition(
      () => replacement.ws.readyState !== WebSocket.OPEN,
      1_000,
      'periodic replacement terminated'
    );
    assert.equal(session['activeWs'].readyState, WebSocket.OPEN);
  } finally {
    session?.close();
    await scenario.close();
  }
});

test('SonioxSttSession falls back to a fresh stream when reconnect replay buffer is incomplete', async () => {
  const scenario = await createSttScenarioServer();
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };
  let session: SonioxSttSession | null = null;
  try {
    const commits: string[] = [];
    session = await SonioxSttSession.connect({
      apiKey: 'sk_test_incomplete_replay',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => false,
      buildStartConfig: makeSttStartConfig,
      candidateUrls: [`ws://127.0.0.1:${scenario.port}/transcribe-websocket`],
      connectTimeoutMs: 400,
      verifyTimeoutMs: 20,
      hedgeDelayMs: 10,
      pingIntervalMs: 100_000,
      staleTimeoutMs: 10_000,
      maxRecoveryBufferFrames: 1,
      maxRecoveryBufferBytes: 1_000_000,
      teardownTimeoutMs: 30,
    });
    session.start(
      makeBasicSttHandlers({
        onBeforeSocketCommit: (reason) => commits.push(reason),
      })
    );
    await waitForCondition(
      () =>
        scenario.records[0]?.messages.some((msg) => typeof msg.type === 'string') ===
        true,
      1_000,
      'initial start and reconnect metadata'
    );
    await new Promise((resolve) => setTimeout(resolve, 15));
    // Two outbound frames with maxRecoveryBufferFrames=1 evicts seq 1, so
    // last_request=0 cannot replay contiguously from seq 1.
    session.sendAudioPcm16(Buffer.alloc(640, 0x11));
    session.sendAudioPcm16(Buffer.alloc(640, 0x22));
    scenario.records[0]!.ws.terminate();
    await waitForCondition(
      () =>
        scenario.startPayloads.length >= 2 &&
        scenario.reconnectCommands.length === 1,
      2_000,
      'native reconnect attempted then fresh fallback'
    );
    assert.ok(
      warnings.some((line) =>
        line.includes('Soniox reconnect replay buffer is incomplete.')
      ),
      `expected incomplete replay warning, got ${warnings.join(' | ')}`
    );
    assert.deepEqual(commits, ['asr_stall']);
    assert.equal(scenario.startPayloads[1]?.reconnect_token, undefined);
  } finally {
    console.warn = originalWarn;
    session?.close();
    await scenario.close();
  }
});

test('SonioxSttSession sends agent_text queued during native reconnect handshake onto the recovered socket', async () => {
  let releaseReconnect: () => void = () => {};
  const reconnectGate = new Promise<void>((resolve) => {
    releaseReconnect = resolve;
  });
  const scenario = await createSttScenarioServer({
    onReconnect: (ws, msg) => {
      if (msg.type !== 'reconnect') return;
      void reconnectGate.then(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              type: 'reconnected',
              reconnect_token: 'tok-2',
              last_request: 0,
            })
          );
        }
      });
    },
  });
  let session: SonioxSttSession | null = null;
  try {
    const commits: string[] = [];
    session = await SonioxSttSession.connect({
      apiKey: 'sk_test_native_queue_agent_text',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => false,
      buildStartConfig: makeSttStartConfig,
      candidateUrls: [`ws://127.0.0.1:${scenario.port}/transcribe-websocket`],
      connectTimeoutMs: 400,
      verifyTimeoutMs: 20,
      hedgeDelayMs: 10,
      pingIntervalMs: 100_000,
      staleTimeoutMs: 10_000,
      reconnectHandshakeTimeoutMs: 400,
      maxRecoveryBufferFrames: 64,
    });
    session.start(
      makeBasicSttHandlers({
        onBeforeSocketCommit: (reason) => commits.push(reason),
      })
    );
    await waitForCondition(
      () =>
        scenario.records[0]?.messages.some((msg) => typeof msg.type === 'string') ===
        true,
      1_000,
      'initial start'
    );
    await new Promise((resolve) => setTimeout(resolve, 15));
    scenario.records[0]!.ws.terminate();
    await waitForCondition(
      () => scenario.reconnectCommands.length === 1,
      1_000,
      'reconnect handshake opened'
    );
    const connector = scenario.records.find((record) => record.path === '/reconnect');
    assert.ok(connector);
    assert.equal(
      session.sendAgentText('native-queued', true),
      true,
      'sendAgentText should queue while native recovery handshake is in flight'
    );
    releaseReconnect();
    await waitForCondition(
      () =>
        connector.messages.some(
          (msg) => msg.type === 'agent_text' && msg.text === 'native-queued'
        ),
      2_000,
      'queued agent_text replayed onto native recovered socket'
    );
    assert.deepEqual(commits, []);
    assert.equal(scenario.startPayloads.length, 1);
  } finally {
    releaseReconnect();
    session?.close();
    await scenario.close();
  }
});

test('SonioxSttSession preserves native recovery metadata when periodic rotation aborts for speech during handshake', async () => {
  let delayedPongWs: WebSocket | null = null;
  const scenario = await createSttScenarioServer({
    onPing: (ws) => {
      if (ws === delayedPongWs) return;
      ws.send(JSON.stringify({ type: 'pong' }));
    },
    onFreshStart: (ws) => {
      delayedPongWs = ws;
      setTimeout(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'pong' }));
        }
      }, 60);
    },
  });
  let session: SonioxSttSession | null = null;
  try {
    const commits: string[] = [];
    session = await SonioxSttSession.connect({
      apiKey: 'sk_test_periodic_abort_metadata',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => false,
      buildStartConfig: makeSttStartConfig,
      candidateUrls: [`ws://127.0.0.1:${scenario.port}/transcribe-websocket`],
      connectTimeoutMs: 400,
      verifyTimeoutMs: 300,
      hedgeDelayMs: 10,
      pingIntervalMs: 100_000,
      staleTimeoutMs: 10_000,
      refreshIdleDelayMs: 5,
      maxSessionMs: 30,
      maxRecoveryBufferFrames: 64,
    });
    session.start(
      makeBasicSttHandlers({
        onBeforeSocketCommit: (reason) => commits.push(reason),
      })
    );
    await waitForCondition(
      () =>
        scenario.startPayloads.length === 1 &&
        session?.['reconnectToken'] === 'tok-1',
      1_000,
      'initial reconnect metadata captured'
    );
    const initialReconnectUrl = session['reconnectUrl'];
    assert.equal(
      initialReconnectUrl,
      `ws://127.0.0.1:${scenario.port}/reconnect?r=1`
    );
    session['streamOpenedAt'] = Date.now() - 100;
    session.notifyTurnIdle();
    await waitForCondition(
      () => scenario.startPayloads.length >= 2,
      1_000,
      'periodic replacement handshake started'
    );
    const loudPcm = Buffer.alloc(640, 0);
    for (let i = 0; i + 1 < loudPcm.length; i += 2) {
      loudPcm.writeInt16LE(12_000, i);
    }
    session.sendAudioPcm16(loudPcm);
    await waitForCondition(
      () =>
        session?.['pendingPeriodicFreshRotation'] === true &&
        session?.['recycleInFlight'] === false,
      2_000,
      'periodic replacement rejected due to speech'
    );
    assert.deepEqual(commits, []);
    assert.equal(session['reconnectToken'], 'tok-1');
    assert.equal(session['reconnectUrl'], initialReconnectUrl);

    // The still-active old socket retained usable native recovery metadata.
    scenario.records[0]!.ws.terminate();
    await waitForCondition(
      () => scenario.reconnectCommands.length === 1,
      2_000,
      'native reconnect uses preserved metadata'
    );
    assert.equal(scenario.reconnectCommands[0]?.reconnect_token, 'tok-1');
  } finally {
    session?.close();
    await scenario.close();
  }
});

test('SonioxSttSession preserves native recovery metadata when config-change memory refresh aborts for speech during handshake', async () => {
  let delayedPongWs: WebSocket | null = null;
  const scenario = await createSttScenarioServer({
    onPing: (ws) => {
      if (ws === delayedPongWs) return;
      ws.send(JSON.stringify({ type: 'pong' }));
    },
    onFreshStart: (ws) => {
      delayedPongWs = ws;
      setTimeout(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'pong' }));
        }
      }, 60);
    },
  });
  let session: SonioxSttSession | null = null;
  try {
    let speakerName = 'Sten';
    const commits: string[] = [];
    session = await SonioxSttSession.connect({
      apiKey: 'sk_test_memory_abort_metadata',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => false,
      buildStartConfig: () =>
        buildSonioxLiveStartConfig({
          direction: 'auto',
          partnerLang: 'en',
          turnMode: 'auto',
          tone: 'couple',
          enSpeakerName: speakerName,
          thSpeakerName: 'Ploy',
          recentContext: [],
          speakerMemory: { vocabulary: [], corrections: [] },
        }),
      candidateUrls: [`ws://127.0.0.1:${scenario.port}/transcribe-websocket`],
      connectTimeoutMs: 400,
      verifyTimeoutMs: 300,
      hedgeDelayMs: 10,
      pingIntervalMs: 100_000,
      staleTimeoutMs: 10_000,
      refreshIdleDelayMs: 60,
      maxSessionMs: 60_000,
      maxRecoveryBufferFrames: 64,
    });
    session.start(
      makeBasicSttHandlers({
        onBeforeSocketCommit: (reason) => commits.push(reason),
      })
    );
    await waitForCondition(
      () =>
        scenario.startPayloads.length === 1 &&
        session?.['reconnectToken'] === 'tok-1',
      1_000,
      'initial reconnect metadata captured'
    );
    const initialReconnectUrl = session['reconnectUrl'];
    speakerName = 'ChangedName';
    session.scheduleMemoryRefresh();
    await waitForCondition(
      () => scenario.startPayloads.length >= 2,
      2_000,
      'config-change replacement handshake started'
    );
    assert.match(
      JSON.stringify(scenario.startPayloads[1]?.context ?? ''),
      /ChangedName/
    );
    assert.equal(scenario.startPayloads[1]?.reconnect_token, undefined);
    const loudPcm = Buffer.alloc(640, 0);
    for (let i = 0; i + 1 < loudPcm.length; i += 2) {
      loudPcm.writeInt16LE(12_000, i);
    }
    session.sendAudioPcm16(loudPcm);
    await waitForCondition(
      () =>
        session?.['pendingMemoryRefresh'] === true &&
        session?.['recycleInFlight'] === false,
      2_000,
      'config-change memory refresh rejected due to speech'
    );
    assert.deepEqual(commits, []);
    assert.equal(session['reconnectToken'], 'tok-1');
    assert.equal(session['reconnectUrl'], initialReconnectUrl);
  } finally {
    session?.close();
    await scenario.close();
  }
});

test('SonioxSttSession hard-rotates a busy stream after hardRotateAfterMs despite continuous loud speech', async () => {
  assert.equal(SONIOX_STT_HARD_ROTATE_AFTER_MS, 5 * 60 * 1000);
  let delayedPongWs: WebSocket | null = null;
  const scenario = await createSttScenarioServer({
    onFirstStart: (ws) => ws.send(JSON.stringify({ type: 'pong' })),
    onPing: (ws) => {
      if (ws === delayedPongWs) return;
      ws.send(JSON.stringify({ type: 'pong' }));
    },
    onFreshStart: (ws) => {
      delayedPongWs = ws;
      setTimeout(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'pong' }));
        }
      }, 50);
    },
  });
  let session: SonioxSttSession | null = null;
  let audioTimer: ReturnType<typeof setInterval> | null = null;
  try {
    const commits: string[] = [];
    session = await SonioxSttSession.connect({
      apiKey: 'sk_test_hard_rotate',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => false,
      buildStartConfig: makeSttStartConfig,
      candidateUrls: [`ws://127.0.0.1:${scenario.port}/transcribe-websocket`],
      connectTimeoutMs: 400,
      verifyTimeoutMs: 300,
      hedgeDelayMs: 10,
      pingIntervalMs: 15,
      staleTimeoutMs: 10_000,
      asrStallTimeoutMs: 10_000,
      refreshIdleDelayMs: 500,
      maxSessionMs: 30,
      hardRotateAfterMs: 120,
      maxRecoveryBufferFrames: 128,
      maxBufferedBytes: 512_000,
    });
    session.start(
      makeBasicSttHandlers({
        onBeforeSocketCommit: (reason) => commits.push(reason),
      })
    );
    await waitForCondition(
      () => scenario.startPayloads.length === 1,
      1_000,
      'hard rotate initial start'
    );
    const loudPcm = Buffer.alloc(640, 0);
    for (let i = 0; i + 1 < loudPcm.length; i += 2) {
      loudPcm.writeInt16LE(12_000, i);
    }
    audioTimer = setInterval(() => {
      session?.sendAudioPcm16(loudPcm);
    }, 10);
    session.sendAudioPcm16(loudPcm);
    // Past maxSessionMs but below hardRotateAfterMs: continuous room chatter
    // has no quiet gap, so periodic rotation must still wait.
    session['streamOpenedAt'] = Date.now() - 35;
    await new Promise((resolve) => setTimeout(resolve, 35));
    assert.equal(
      scenario.startPayloads.length,
      1,
      'quiet-gated periodic rotation must wait below hardRotateAfterMs'
    );
    assert.equal(commits.length, 0);
    await waitForCondition(
      () =>
        scenario.startPayloads.length >= 2 &&
        commits.includes('periodic-session-refresh'),
      2_000,
      'hard periodic rotation under continuous speech'
    );
    assert.deepEqual(commits, ['periodic-session-refresh']);
    assert.equal(scenario.startPayloads[1]?.reconnect_token, undefined);
    assert.equal(scenario.startPayloads[1]?.last_request, undefined);
  } finally {
    if (audioTimer) clearInterval(audioTimer);
    session?.close();
    await scenario.close();
  }
});

test('SonioxSttSession recycles sustained loud speech with advancing total_audio_proc_ms and zero tokens', async () => {
  assert.equal(SONIOX_STT_ZERO_TOKEN_SPEECH_STALL_MS, 18_000);
  const startPayloads: Array<Record<string, unknown>> = [];
  const healthEvents: Array<Record<string, unknown>> = [];
  let latestWs: WebSocket | null = null;
  let procMessagesSent = 0;

  const server = await startTestWebSocketServer((ws) => {
    latestWs = ws;
    ws.on('message', (raw, isBinary) => {
      if (isBinary) return;
      const text = wsRawDataToUtf8(raw);
      if (!text.startsWith('{')) return;
      const msg = JSON.parse(text) as Record<string, unknown>;
      if (msg.model) {
        startPayloads.push(msg);
        ws.send(JSON.stringify({ type: 'pong' }));
        return;
      }
      if (msg.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong' }));
      }
    });
  });
  const { port, sockets } = server;
  let session: SonioxSttSession | null = null;
  let audioTimer: ReturnType<typeof setInterval> | null = null;
  let procTimer: ReturnType<typeof setInterval> | null = null;
  try {
    session = await connectTestSttSession(port, {
      apiKey: 'sk_test_zero_token_stall',
      pingIntervalMs: 15,
      staleTimeoutMs: 10_000,
      asrStallTimeoutMs: 10_000,
      zeroTokenSpeechStallTimeoutMs: 120,
      maxSessionMs: 60_000,
      refreshIdleDelayMs: 5,
      maxBufferedBytes: 512_000,
    });
    session.start(
      makeBasicSttHandlers({
        onHealthEvent: (event) =>
          healthEvents.push(event as Record<string, unknown>),
      })
    );
    await waitForCondition(
      () => startPayloads.length >= 1,
      1_000,
      'zero-token initial start'
    );
    const loudPcm = Buffer.alloc(640, 0);
    for (let i = 0; i + 1 < loudPcm.length; i += 2) {
      loudPcm.writeInt16LE(12_000, i);
    }
    let procMs = 0;
    procTimer = setInterval(() => {
      procMs += 20;
      procMessagesSent += 1;
      if (latestWs?.readyState === WebSocket.OPEN) {
        latestWs.send(
          JSON.stringify({ tokens: [], total_audio_proc_ms: procMs })
        );
      }
    }, 15);
    audioTimer = setInterval(() => {
      session?.sendAudioPcm16(loudPcm);
    }, 15);
    await waitForCondition(
      () =>
        sockets.length >= 2 &&
        startPayloads.length >= 2 &&
        healthEvents.some(
          (event) =>
            event.code === 'asr_stall' &&
            typeof event.message === 'string' &&
            event.message.includes('stopped producing text')
        ),
      2_000,
      'zero-token loud speech stall recycle'
    );
    assert.ok(
      procMessagesSent >= 5,
      'total_audio_proc_ms must have advanced while loud speech produced zero tokens'
    );
    const zeroTokenStall = healthEvents.find(
      (event) =>
        event.code === 'asr_stall' &&
        typeof event.message === 'string' &&
        event.message.includes('stopped producing text')
    );
    assert.equal(zeroTokenStall?.severity, 'warn');
    assert.equal(
      zeroTokenStall?.message,
      'Speech recognition stopped producing text — reconnecting microphone stream.'
    );
    assert.match(
      typeof zeroTokenStall?.detail === 'string'
        ? zeroTokenStall.detail
        : '',
      /^loudSpeechRunMs=\d+ sinceLastAcceptedTokenMs=\d+$/
    );
    assert.equal(
      healthEvents.some(
        (event) =>
          typeof event.detail === 'string' &&
          event.detail.includes('silentProcGapMs=')
      ),
      false,
      'advancing total_audio_proc_ms must keep the 12s asr_stall path quiet'
    );
    assert.equal(startPayloads[1]?.reconnect_token, undefined);
  } finally {
    if (procTimer) clearInterval(procTimer);
    if (audioTimer) clearInterval(audioTimer);
    session?.close();
    await server.close();
  }
});

test('SonioxSttSession ignores <end>/<fin>/whitespace/translation tokens so loud-speech stall still fires', async () => {
  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };
  const healthEvents: Array<Record<string, unknown>> = [];
  const messages: Array<Record<string, unknown>> = [];
  const startPayloads: Array<Record<string, unknown>> = [];
  let latestWs: WebSocket | null = null;

  const server = await startTestWebSocketServer((ws) => {
    latestWs = ws;
    ws.on('message', (raw, isBinary) => {
      if (isBinary) return;
      const text = wsRawDataToUtf8(raw);
      if (!text.startsWith('{')) return;
      const msg = JSON.parse(text) as Record<string, unknown>;
      if (msg.model) {
        startPayloads.push(msg);
        ws.send(JSON.stringify({ type: 'pong' }));
        return;
      }
      if (msg.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong' }));
      }
    });
  });
  const { port, sockets } = server;
  let session: SonioxSttSession | null = null;
  try {
    session = await connectTestSttSession(port, {
      apiKey: 'sk_test_accepted_tokens_noise',
      pingIntervalMs: 15,
      staleTimeoutMs: 10_000,
      asrStallTimeoutMs: 10_000,
      zeroTokenSpeechStallTimeoutMs: 200,
      maxSessionMs: 60_000,
      refreshIdleDelayMs: 5,
      maxBufferedBytes: 512_000,
    });
    session.start(
      makeBasicSttHandlers({
        onMessage: (msg) =>
          messages.push(msg as Record<string, unknown>),
        onHealthEvent: (event) =>
          healthEvents.push(event as Record<string, unknown>),
      })
    );
    await waitForCondition(
      () => startPayloads.length >= 1 && latestWs !== null,
      1_000,
      'noise-token initial start'
    );
    const loudPcm = Buffer.alloc(640, 0);
    for (let i = 0; i + 1 < loudPcm.length; i += 2) {
      loudPcm.writeInt16LE(12_000, i);
    }
    session.sendAudioPcm16(loudPcm);
    const loudStartedAt = session['loudSpeechStreamStartedAt'];
    const lastTokenAtBefore = session['lastTokenAt'];
    assert.ok(Number(loudStartedAt) > 0);

    latestWs!.send(
      JSON.stringify({
        seq: 1,
        tokens: [
          { text: '<end>', is_final: true },
          { text: '<fin>', is_final: true },
          { text: '   ', is_final: true },
          {
            text: 'translated-only',
            is_final: true,
            translation_status: 'translation',
          },
        ],
      })
    );
    await waitForCondition(
      () => messages.length >= 1,
      1_000,
      'noise/control tokens delivered'
    );
    assert.equal(
      session['lastTokenAt'],
      lastTokenAtBefore,
      'discarded control/noise tokens must not reset lastTokenAt'
    );
    assert.equal(
      session['loudSpeechStreamStartedAt'],
      loudStartedAt,
      'discarded control/noise tokens must not disarm loud-speech stall detection'
    );

    await waitForCondition(
      () =>
        healthEvents.some(
          (event) =>
            event.code === 'asr_stall' &&
            typeof event.detail === 'string' &&
            event.detail.includes('loudSpeechRunMs=')
        ),
      2_000,
      'loud-speech asr_stall after discarded tokens'
    );
    const stall = healthEvents.find(
      (event) =>
        event.code === 'asr_stall' &&
        typeof event.detail === 'string' &&
        event.detail.includes('loudSpeechRunMs=')
    );
    assert.equal(stall?.severity, 'warn');
    assert.match(
      typeof stall?.detail === 'string' ? stall.detail : '',
      /^loudSpeechRunMs=\d+ sinceLastAcceptedTokenMs=\d+$/
    );
    assert.ok(
      warnings.some(
        (line) =>
          line.includes('loudSpeechRunMs=') &&
          line.includes('sinceLastAcceptedTokenMs=')
      ),
      `expected loud-speech stall warning with both durations, got ${warnings.join(' | ')}`
    );
    await waitForCondition(
      () => sockets.length >= 2,
      1_000,
      'stalled socket recycled'
    );
    assert.equal(sockets.length >= 2, true, 'stalled socket must be recycled');
  } finally {
    console.warn = origWarn;
    session?.close();
    await server.close();
  }
});

test('SonioxSttSession custom isAcceptedSpeechToken rejection does not reset loud-speech stall tracking', async () => {
  const healthEvents: Array<Record<string, unknown>> = [];
  const messages: Array<Record<string, unknown>> = [];
  const startPayloads: Array<Record<string, unknown>> = [];
  let latestWs: WebSocket | null = null;
  let predicateCalls = 0;

  const server = await startTestWebSocketServer((ws) => {
    latestWs = ws;
    ws.on('message', (raw, isBinary) => {
      if (isBinary) return;
      const text = wsRawDataToUtf8(raw);
      if (!text.startsWith('{')) return;
      const msg = JSON.parse(text) as Record<string, unknown>;
      if (msg.model) {
        startPayloads.push(msg);
        ws.send(JSON.stringify({ type: 'pong' }));
        return;
      }
      if (msg.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong' }));
      }
    });
  });
  const { port } = server;
  let session: SonioxSttSession | null = null;
  try {
    session = await connectTestSttSession(port, {
      apiKey: 'sk_test_custom_accepted_token',
      pingIntervalMs: 15,
      staleTimeoutMs: 10_000,
      asrStallTimeoutMs: 10_000,
      zeroTokenSpeechStallTimeoutMs: 200,
      maxSessionMs: 60_000,
      refreshIdleDelayMs: 5,
      maxBufferedBytes: 512_000,
      isAcceptedSpeechToken: (token) => {
        predicateCalls += 1;
        return token.text === 'ACCEPTED_SPEECH';
      },
    });
    session.start(
      makeBasicSttHandlers({
        onMessage: (msg) =>
          messages.push(msg as Record<string, unknown>),
        onHealthEvent: (event) =>
          healthEvents.push(event as Record<string, unknown>),
      })
    );
    await waitForCondition(
      () => startPayloads.length >= 1 && latestWs !== null,
      1_000,
      'custom-predicate initial start'
    );
    const loudPcm = Buffer.alloc(640, 0);
    for (let i = 0; i + 1 < loudPcm.length; i += 2) {
      loudPcm.writeInt16LE(12_000, i);
    }
    session.sendAudioPcm16(loudPcm);
    const loudStartedAt = session['loudSpeechStreamStartedAt'];
    const lastTokenAtBefore = session['lastTokenAt'];
    assert.ok(Number(loudStartedAt) > 0);

    // Default predicate would accept this ordinary token; the custom predicate rejects it.
    latestWs!.send(
      JSON.stringify({
        seq: 1,
        tokens: [
          { text: 'ordinary speech', is_final: true, translation_status: 'original' },
        ],
      })
    );
    await waitForCondition(
      () => messages.length >= 1,
      1_000,
      'custom-rejected token delivered'
    );
    assert.ok(predicateCalls >= 1);
    assert.equal(
      session['lastTokenAt'],
      lastTokenAtBefore,
      'custom-rejected token must not reset lastTokenAt'
    );
    assert.equal(
      session['loudSpeechStreamStartedAt'],
      loudStartedAt,
      'custom-rejected token must not disarm loud-speech stall detection'
    );
    await waitForCondition(
      () =>
        healthEvents.some(
          (event) =>
            event.code === 'asr_stall' &&
            typeof event.detail === 'string' &&
            event.detail.includes('sinceLastAcceptedTokenMs=')
        ),
      2_000,
      'loud-speech asr_stall after custom-rejected token'
    );
  } finally {
    session?.close();
    await server.close();
  }
});

test('SonioxSttSession suppresses loud-speech stall accumulation while playback or agent_text is active', async () => {
  let playbackActive = true;
  const healthEvents: Array<Record<string, unknown>> = [];
  const server = await startTestWebSocketServer((ws) => {
    ws.on('message', (raw) => {
      const text = wsRawDataToUtf8(raw);
      if (!text.startsWith('{')) return;
      const msg = JSON.parse(text) as Record<string, unknown>;
      if (msg.model || msg.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong' }));
      }
    });
  });
  const { port, sockets } = server;
  let session: SonioxSttSession | null = null;
  try {
    session = await connectTestSttSession(port, {
      apiKey: 'sk_test_loud_playback_suppress',
      pingIntervalMs: 15,
      staleTimeoutMs: 10_000,
      asrStallTimeoutMs: 10_000,
      zeroTokenSpeechStallTimeoutMs: 150,
      maxSessionMs: 60_000,
      maxBufferedBytes: 512_000,
    });
    session.start(
      makeBasicSttHandlers({
        isPlaybackOrAgentTextActive: () => playbackActive,
        onHealthEvent: (event) =>
          healthEvents.push(event as Record<string, unknown>),
      })
    );
    await waitForCondition(() => sockets.length >= 1, 1_000, 'playback initial socket');
    const loudPcm = Buffer.alloc(640, 0);
    for (let i = 0; i + 1 < loudPcm.length; i += 2) {
      loudPcm.writeInt16LE(12_000, i);
    }

    // While playback/agent_text is active, loud audio must not start loud-speech tracking.
    session.sendAudioPcm16(loudPcm);
    assert.equal(session['loudSpeechStreamStartedAt'], null);
    assert.equal(session['lastLoudSpeechAudioSentAt'], 0);
    await new Promise((resolve) => setTimeout(resolve, 180));
    session.sendAudioPcm16(loudPcm);
    assert.equal(session['loudSpeechStreamStartedAt'], null);
    assert.equal(session['lastLoudSpeechAudioSentAt'], 0);
    assert.equal(
      healthEvents.some((event) => event.code === 'asr_stall'),
      false
    );
    assert.equal(sockets.length, 1);

    // Starting loud speech while inactive, then activating playback before the threshold,
    // must still suppress the keepalive-tick stall check.
    playbackActive = false;
    session.sendAudioPcm16(loudPcm);
    assert.ok(Number(session['loudSpeechStreamStartedAt']) > 0);
    assert.ok(Number(session['lastLoudSpeechAudioSentAt']) > 0);
    playbackActive = true;
    await new Promise((resolve) => setTimeout(resolve, 180));
    assert.equal(
      healthEvents.some((event) => event.code === 'asr_stall'),
      false
    );
    assert.equal(sockets.length, 1);

    // Once playback ends and loud speech continues, the stall detector fires.
    playbackActive = false;
    session.sendAudioPcm16(loudPcm);
    await waitForCondition(
      () =>
        healthEvents.some(
          (event) =>
            event.code === 'asr_stall' &&
            typeof event.detail === 'string' &&
            event.detail.startsWith('loudSpeechRunMs=')
        ),
      2_000,
      'loud-speech stall after playback becomes inactive'
    );
  } finally {
    session?.close();
    await server.close();
  }
});

test('SonioxSttSession soft periodic rotation aborts when playback or agent_text becomes active during handshake', async () => {
  let delayedPongWs: WebSocket | null = null;
  const scenario = await createSttScenarioServer({
    onFirstStart: (ws) => ws.send(JSON.stringify({ type: 'pong' })),
    onPing: (ws) => {
      if (ws === delayedPongWs) return;
      ws.send(JSON.stringify({ type: 'pong' }));
    },
    onFreshStart: (ws) => {
      delayedPongWs = ws;
      setTimeout(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'pong' }));
        }
      }, 70);
    },
  });
  let session: SonioxSttSession | null = null;
  try {
    let playbackActive = false;
    const commits: string[] = [];
    session = await SonioxSttSession.connect({
      apiKey: 'sk_test_periodic_playback_abort',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => false,
      buildStartConfig: makeSttStartConfig,
      candidateUrls: [`ws://127.0.0.1:${scenario.port}/transcribe-websocket`],
      connectTimeoutMs: 400,
      verifyTimeoutMs: 300,
      hedgeDelayMs: 10,
      pingIntervalMs: 100_000,
      staleTimeoutMs: 10_000,
      refreshIdleDelayMs: 5,
      maxSessionMs: 30,
      maxRecoveryBufferFrames: 64,
    });
    session.start(
      makeBasicSttHandlers({
        isPlaybackOrAgentTextActive: () => playbackActive,
        onBeforeSocketCommit: (reason) => commits.push(reason),
      })
    );
    await waitForCondition(
      () => scenario.startPayloads.length === 1,
      1_000,
      'soft periodic playback initial start'
    );
    session['streamOpenedAt'] = Date.now() - 100;
    session.notifyTurnIdle();
    await waitForCondition(
      () => scenario.startPayloads.length >= 2,
      1_000,
      'soft periodic playback replacement handshake started'
    );
    assert.notEqual(
      session['freshReplayFromSeq'],
      null,
      'soft periodic rotation must capture replay frames during handshake'
    );
    playbackActive = true;
    await waitForCondition(
      () =>
        session?.['pendingPeriodicFreshRotation'] === true &&
        session?.['recycleInFlight'] === false,
      2_000,
      'soft periodic replacement aborted for active playback'
    );
    assert.equal(commits.length, 0);
    assert.equal(session['freshReplayFromSeq'], null);
    assert.equal(scenario.startPayloads.length, 2);
    const replacement = scenario.records.find(
      (record) => record !== scenario.records[0]
    );
    assert.ok(replacement);
    await waitForCondition(
      () => replacement.ws.readyState !== WebSocket.OPEN,
      1_000,
      'aborted soft periodic replacement socket closed'
    );
    assert.equal(session['activeWs'].readyState, WebSocket.OPEN);

    // Once playback ends, the re-armed soft periodic rotation commits cleanly.
    playbackActive = false;
    session.notifyTurnIdle();
    await waitForCondition(
      () =>
        scenario.startPayloads.length >= 3 &&
        commits.includes('periodic-session-refresh'),
      2_000,
      're-armed soft periodic rotation commit'
    );
    assert.deepEqual(commits, ['periodic-session-refresh']);
  } finally {
    session?.close();
    await scenario.close();
  }
});

test('SonioxSttSession finishRuntimeClose terminates the still-open previous active socket when periodic replacement fails', async () => {
  const scenario = await createSttScenarioServer({
    onFirstStart: (ws) => ws.send(JSON.stringify({ type: 'pong' })),
    onFreshStart: (ws) => {
      ws.close(4000, 'fresh-fail');
    },
  });
  let session: SonioxSttSession | null = null;
  try {
    const runtimeCloses: Array<{ code: number; reason: string }> = [];
    session = await SonioxSttSession.connect({
      apiKey: 'sk_test_periodic_leak',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => false,
      buildStartConfig: makeSttStartConfig,
      candidateUrls: [`ws://127.0.0.1:${scenario.port}/transcribe-websocket`],
      connectTimeoutMs: 400,
      verifyTimeoutMs: 300,
      hedgeDelayMs: 10,
      pingIntervalMs: 100_000,
      staleTimeoutMs: 10_000,
      refreshIdleDelayMs: 5,
      maxSessionMs: 30,
    });
    session.start(
      makeBasicSttHandlers({
        onRuntimeClose: (code, reason) => runtimeCloses.push({ code, reason }),
      })
    );
    await waitForCondition(
      () => scenario.startPayloads.length === 1,
      1_000,
      'periodic leak initial start'
    );
    const oldWs = session['activeWs'];
    assert.equal(oldWs.readyState, WebSocket.OPEN);
    session['streamOpenedAt'] = Date.now() - 100;
    session.notifyTurnIdle();
    await waitForCondition(
      () => runtimeCloses.length === 1,
      2_000,
      'periodic replacement failure runtime close'
    );
    assert.equal(runtimeCloses[0]?.code, 1011);
    assert.equal(session['closed'], true);
    await waitForCondition(
      () => oldWs.readyState !== WebSocket.OPEN,
      1_000,
      'previous active socket terminated on runtime close'
    );
    await waitForCondition(
      () => scenario.records[0]!.ws.readyState !== WebSocket.OPEN,
      1_000,
      'server observes previous active socket closed'
    );
  } finally {
    session?.close();
    await scenario.close();
  }
});

test('SonioxSttSession reconnects sustained voice when only stray-noise tokens and advancing total_audio_proc_ms arrive', async () => {
  assert.equal(SONIOX_STT_NO_ACCEPTED_TOKEN_STALL_MS, 6_000);
  const startPayloads: Array<Record<string, unknown>> = [];
  const healthEvents: Array<Record<string, unknown>> = [];
  const infoLogs: string[] = [];
  const origInfo = console.info;
  console.info = (...args: unknown[]) => {
    infoLogs.push(args.map(String).join(' '));
  };
  let latestWs: WebSocket | null = null;
  const server = await startTestWebSocketServer((ws) => {
    latestWs = ws;
    ws.on('message', (raw, isBinary) => {
      if (isBinary) return;
      const text = wsRawDataToUtf8(raw);
      if (!text.startsWith('{')) return;
      const msg = JSON.parse(text) as Record<string, unknown>;
      if (msg.model) {
        startPayloads.push(msg);
        ws.send(JSON.stringify({ type: 'pong' }));
        return;
      }
      if (msg.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong' }));
      }
    });
  });
  const { port, sockets } = server;
  let session: SonioxSttSession | null = null;
  let audioTimer: ReturnType<typeof setInterval> | null = null;
  let procTimer: ReturnType<typeof setInterval> | null = null;
  try {
    session = await connectTestSttSession(port, {
      apiKey: 'sk_test_stray_noise_stall',
      pingIntervalMs: 15,
      staleTimeoutMs: 10_000,
      asrStallTimeoutMs: 10_000,
      zeroTokenSpeechStallTimeoutMs: 10_000,
      noAcceptedTokenStallTimeoutMs: 300,
      maxSessionMs: 60_000,
      refreshIdleDelayMs: 5,
      maxBufferedBytes: 512_000,
      isAcceptedSpeechToken: (token) =>
        typeof token.text === 'string' &&
        token.text.trim().length > 0 &&
        token.text !== '<end>' &&
        token.text !== '<fin>' &&
        token.translation_status !== 'translation' &&
        token.language !== 'vi',
    });
    let reconnects = 0;
    session.start(
      makeBasicSttHandlers({
        onHealthEvent: (event) =>
          healthEvents.push(event as Record<string, unknown>),
        onSttReconnect: () => {
          reconnects += 1;
        },
      })
    );
    await waitForCondition(
      () => startPayloads.length >= 1 && latestWs !== null,
      1_000,
      'stray-noise stall initial start'
    );
    const loudPcm = Buffer.alloc(640, 0);
    for (let i = 0; i + 1 < loudPcm.length; i += 2) {
      loudPcm.writeInt16LE(12_000, i);
    }
    const acceptedAtBefore = session['lastAcceptedSpeechTokenAt'];
    session.sendAudioPcm16(loudPcm);
    const activeVoiceStartedAt = session['activeVoiceWithoutAcceptedSince'];
    assert.notEqual(activeVoiceStartedAt, null);
    audioTimer = setInterval(() => {
      session?.sendAudioPcm16(loudPcm);
    }, 15);
    let procMs = 0;
    let strayFramesSent = 0;
    procTimer = setInterval(() => {
      procMs += 20;
      strayFramesSent += 1;
      if (latestWs?.readyState === WebSocket.OPEN) {
        latestWs.send(
          JSON.stringify({
            tokens: [
              { text: 'xin chào', is_final: true, language: 'vi' },
            ],
            total_audio_proc_ms: procMs,
          })
        );
      }
    }, 15);
    await waitForCondition(
      () => strayFramesSent >= 5,
      1_000,
      'stray-only proc frames sent before stall timeout'
    );
    assert.equal(
      session['activeVoiceWithoutAcceptedSince'],
      activeVoiceStartedAt,
      'stray-only tokens + proc advances must not reset the active-voice-without-accepted timer'
    );
    assert.equal(
      session['lastAcceptedSpeechTokenAt'],
      acceptedAtBefore,
      'stray-only tokens must not update accepted speech token progress'
    );
    assert.ok(
      Number(session['lastProcAdvanceAt']) > acceptedAtBefore,
      'raw proc progress is still tracked separately'
    );
    await waitForCondition(
      () =>
        sockets.length >= 2 &&
        startPayloads.length >= 2 &&
        reconnects >= 1 &&
        healthEvents.some(
          (event) =>
            event.code === 'asr_stall' &&
            typeof event.detail === 'string' &&
            event.detail.includes('deaf_asr_stray_noise_only')
        ),
      2_500,
      'stray-only sustained voice STT reconnect'
    );
    assert.ok(strayFramesSent >= 5, 'stray-only frames advanced while audio streamed');
    assert.equal(session.getLastSttReconnectCause(), 'deaf_asr_stray_noise_only');
    assert.ok(
      infoLogs.some(
        (line) =>
          line.includes('"event":"stt_reconnect"') &&
          line.includes('"cause":"deaf_asr_stray_noise_only"')
      ),
      `expected structured zero-PII stt_reconnect log, got ${infoLogs.join(' | ')}`
    );
    assert.equal(startPayloads[1]?.reconnect_token, undefined);
  } finally {
    console.info = origInfo;
    if (procTimer) clearInterval(procTimer);
    if (audioTimer) clearInterval(audioTimer);
    session?.close();
    await server.close();
  }
});

test('SonioxSttSession bounded playback/agent_text grace cannot permanently suppress sustained-voice recovery', async () => {
  const healthEvents: Array<Record<string, unknown>> = [];
  const server = await startTestWebSocketServer((ws) => {
    ws.on('message', (raw, isBinary) => {
      if (isBinary) return;
      const text = wsRawDataToUtf8(raw);
      if (!text.startsWith('{')) return;
      const msg = JSON.parse(text) as Record<string, unknown>;
      if (msg.model || msg.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong' }));
      }
    });
  });
  const { port, sockets } = server;
  let session: SonioxSttSession | null = null;
  let audioTimer: ReturnType<typeof setInterval> | null = null;
  try {
    session = await connectTestSttSession(port, {
      apiKey: 'sk_test_playback_grace_stall',
      pingIntervalMs: 15,
      staleTimeoutMs: 10_000,
      asrStallTimeoutMs: 10_000,
      zeroTokenSpeechStallTimeoutMs: 10_000,
      noAcceptedTokenStallTimeoutMs: 150,
      noAcceptedTokenPlaybackGraceMs: 60,
      maxSessionMs: 60_000,
      refreshIdleDelayMs: 5,
      maxBufferedBytes: 512_000,
    });
    let reconnects = 0;
    session.start(
      makeBasicSttHandlers({
        isPlaybackOrAgentTextActive: () => true,
        onHealthEvent: (event) =>
          healthEvents.push(event as Record<string, unknown>),
        onSttReconnect: () => {
          reconnects += 1;
        },
      })
    );
    await waitForCondition(() => sockets.length >= 1, 1_000, 'grace initial socket');
    const loudPcm = Buffer.alloc(640, 0);
    for (let i = 0; i + 1 < loudPcm.length; i += 2) {
      loudPcm.writeInt16LE(12_000, i);
    }
    session.sendAudioPcm16(loudPcm);
    audioTimer = setInterval(() => {
      session?.sendAudioPcm16(loudPcm);
    }, 15);
    await waitForCondition(
      () =>
        sockets.length >= 2 &&
        reconnects >= 1 &&
        healthEvents.some(
          (event) =>
            event.code === 'asr_stall' &&
            typeof event.detail === 'string' &&
            event.detail.includes('deaf_asr_no_accepted_tokens')
        ),
      2_500,
      'bounded playback grace voice-stall reconnect'
    );
  } finally {
    if (audioTimer) clearInterval(audioTimer);
    session?.close();
    await server.close();
  }
});

test('SonioxSttSession clears active voice/stall anchors across quiet gaps and on accepted speech tokens', async () => {
  const healthEvents: Array<Record<string, unknown>> = [];
  let latestWs: WebSocket | null = null;
  const server = await startTestWebSocketServer((ws) => {
    latestWs = ws;
    ws.on('message', (raw, isBinary) => {
      if (isBinary) return;
      const text = wsRawDataToUtf8(raw);
      if (!text.startsWith('{')) return;
      const msg = JSON.parse(text) as Record<string, unknown>;
      if (msg.model || msg.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong' }));
      }
    });
  });
  const { port, sockets } = server;
  let session: SonioxSttSession | null = null;
  try {
    session = await connectTestSttSession(port, {
      apiKey: 'sk_test_quiet_gap_reset',
      pingIntervalMs: 10_000,
      staleTimeoutMs: 60_000,
      asrStallTimeoutMs: 100,
      zeroTokenSpeechStallTimeoutMs: 0,
      noAcceptedTokenStallTimeoutMs: 100,
      maxSessionMs: 60_000,
      refreshIdleDelayMs: 5,
      maxBufferedBytes: 512_000,
    });
    session.start(
      makeBasicSttHandlers({
        onHealthEvent: (event) =>
          healthEvents.push(event as Record<string, unknown>),
      })
    );
    await waitForCondition(
      () => sockets.length >= 1 && latestWs !== null,
      1_000,
      'quiet-gap initial socket'
    );
    const loudPcm = Buffer.alloc(640, 0);
    for (let i = 0; i + 1 < loudPcm.length; i += 2) {
      loudPcm.writeInt16LE(12_000, i);
    }
    session.sendAudioPcm16(loudPcm);
    assert.notEqual(session['activeVoiceWithoutAcceptedSince'], null);
    assert.notEqual(session['activeAudioStreamStartedAt'], null);

    const oldAt = Date.now() - 5_000;
    session['lastNonSilentAudioSentAt'] = oldAt;
    session['lastVoiceActivityAt'] = oldAt;
    session['activeAudioStreamStartedAt'] = oldAt;
    session['activeVoiceWithoutAcceptedSince'] = oldAt;
    (
      session as unknown as { runKeepaliveTick: () => void }
    ).runKeepaliveTick();
    assert.equal(session['activeAudioStreamStartedAt'], null);
    assert.equal(session['activeVoiceWithoutAcceptedSince'], null);
    assert.equal(
      healthEvents.some((event) => event.code === 'asr_stall'),
      false,
      'quiet gap must clear stall anchors without false asr_stall'
    );

    const resumedAt = Date.now();
    session.sendAudioPcm16(loudPcm);
    assert.ok(Number(session['activeAudioStreamStartedAt']) >= resumedAt);
    assert.ok(Number(session['activeVoiceWithoutAcceptedSince']) >= resumedAt);

    latestWs!.send(
      JSON.stringify({
        tokens: [{ text: 'hello', is_final: true, language: 'en' }],
      })
    );
    await waitForCondition(
      () =>
        Number(session?.['lastAcceptedSpeechTokenAt']) >= resumedAt &&
        session?.['activeVoiceWithoutAcceptedSince'] === null &&
        session?.['loudSpeechStreamStartedAt'] === null,
      1_000,
      'accepted speech token clears voice-without-accepted anchor'
    );
  } finally {
    session?.close();
    await server.close();
  }
});

test('SonioxSttSession requestFreshRotation rotates a fresh stream immediately when idle and reports loop_recovery', async () => {
  const startPayloads: Array<Record<string, unknown>> = [];
  const server = await startTestWebSocketServer((ws) => {
    ws.on('message', (raw) => {
      const text = wsRawDataToUtf8(raw);
      if (!text.startsWith('{')) return;
      const msg = JSON.parse(text) as Record<string, unknown>;
      if (msg.model) {
        startPayloads.push(msg);
        return;
      }
      if (msg.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong', id: msg.id ?? 0 }));
      }
    });
  });
  let session: SonioxSttSession | null = null;
  try {
    session = await connectTestSttSession(server.port, {
      apiKey: 'sk_test_loop_recovery',
      pingIntervalMs: 60_000,
      staleTimeoutMs: 10_000,
      asrStallTimeoutMs: 10_000,
      refreshIdleDelayMs: 1,
      maxSessionMs: 60_000,
      maxBufferedBytes: 512_000,
    });
    const commits: string[] = [];
    let reconnectCalls = 0;
    let rotatedCalls = 0;
    session.start(
      makeBasicSttHandlers({
        isRouterIdle: () => true,
        isPlaybackOrAgentTextActive: () => false,
        onBeforeSocketCommit: (reason) => commits.push(reason),
        onSessionRotated: () => {
          rotatedCalls += 1;
        },
        onSttReconnect: () => {
          reconnectCalls += 1;
        },
      })
    );
    await waitForCondition(
      () => startPayloads.length >= 1,
      1_000,
      'initial loop_recovery stream connected'
    );
    assert.equal(server.sockets.length, 1);

    session.requestFreshRotation('loop_recovery');
    await waitForCondition(
      () => server.sockets.length >= 2 && startPayloads.length >= 2,
      2_000,
      'loop_recovery fresh stream rotation'
    );
    const rotated = startPayloads[1]!;
    assert.equal(rotated.reconnect_token, undefined);
    assert.equal(rotated.last_request, undefined);
    assert.deepEqual(commits, ['periodic-session-refresh']);
    assert.equal(rotatedCalls, 1);
    assert.equal(reconnectCalls, 1);
    assert.equal(session.getLastSttReconnectCause(), 'loop_recovery');
  } finally {
    await teardownTestSttServer(session, server);
  }
});

test('SonioxSttSession requestFreshRotation defers while router busy or playback active and fires on keepalive once safe', async () => {
  const startPayloads: Array<Record<string, unknown>> = [];
  const server = await startTestWebSocketServer((ws) => {
    ws.on('message', (raw) => {
      const text = wsRawDataToUtf8(raw);
      if (!text.startsWith('{')) return;
      const msg = JSON.parse(text) as Record<string, unknown>;
      if (msg.model) {
        startPayloads.push(msg);
        return;
      }
      if (msg.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong', id: msg.id ?? 0 }));
      }
    });
  });
  let session: SonioxSttSession | null = null;
  let routerIdle = false;
  let playbackActive = false;
  try {
    session = await connectTestSttSession(server.port, {
      apiKey: 'sk_test_loop_recovery_defer',
      pingIntervalMs: 25,
      staleTimeoutMs: 10_000,
      asrStallTimeoutMs: 10_000,
      refreshIdleDelayMs: 1,
      maxSessionMs: 60_000,
      maxBufferedBytes: 512_000,
    });
    const commits: string[] = [];
    session.start(
      makeBasicSttHandlers({
        isRouterIdle: () => routerIdle,
        isPlaybackOrAgentTextActive: () => playbackActive,
        onBeforeSocketCommit: (reason) => commits.push(reason),
      })
    );
    await waitForCondition(
      () => startPayloads.length >= 1,
      1_000,
      'initial deferred stream connected'
    );

    session.requestFreshRotation('loop_recovery');
    await new Promise((resolve) => setTimeout(resolve, 90));
    assert.equal(server.sockets.length, 1, 'busy router must defer rotation');

    routerIdle = true;
    playbackActive = true;
    await new Promise((resolve) => setTimeout(resolve, 90));
    assert.equal(
      server.sockets.length,
      1,
      'active playback/agent_text must defer rotation even when router is idle'
    );

    playbackActive = false;
    await waitForCondition(
      () => server.sockets.length >= 2 && startPayloads.length >= 2,
      2_000,
      'deferred loop_recovery rotation triggered by keepalive'
    );
    assert.deepEqual(commits, ['periodic-session-refresh']);
    assert.equal(session.getLastSttReconnectCause(), 'loop_recovery');
  } finally {
    await teardownTestSttServer(session, server);
  }
});

test('SonioxSttSession adapts ambient floor on steady Tier 1.5 room ambience to avoid false asr_stall while catching louder deaf speech', async () => {
  const healthEvents: Array<Record<string, unknown>> = [];
  let latestWs: WebSocket | null = null;
  const server = await startTestWebSocketServer((ws) => {
    latestWs = ws;
    ws.on('message', (raw, isBinary) => {
      if (isBinary) return;
      const text = wsRawDataToUtf8(raw);
      if (!text.startsWith('{')) return;
      const msg = JSON.parse(text) as Record<string, unknown>;
      if (msg.model || msg.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong' }));
      }
    });
  });
  let session: SonioxSttSession | null = null;
  try {
    session = await connectTestSttSession(server.port, {
      apiKey: 'sk_test_tier15_ambient_floor',
      pingIntervalMs: 10_000,
      staleTimeoutMs: 60_000,
      asrStallTimeoutMs: 12_000,
      zeroTokenSpeechStallTimeoutMs: 0,
      noAcceptedTokenStallTimeoutMs: 250,
      maxSessionMs: 60_000,
      refreshIdleDelayMs: 5,
      maxBufferedBytes: 512_000,
    });
    session.start(
      makeBasicSttHandlers({
        onHealthEvent: (event) =>
          healthEvents.push(event as Record<string, unknown>),
      })
    );
    await waitForCondition(
      () => server.sockets.length >= 1 && latestWs !== null,
      1_000,
      'ambient floor test initial socket'
    );

    // Steady 0.010 RMS room hum (above static 0.008 speech threshold, below 0.018 ambient cap).
    const roomHumPcm = Buffer.alloc(640);
    for (let i = 0; i < 320; i++) {
      roomHumPcm.writeInt16LE(i % 2 === 0 ? 330 : -330, i * 2);
    }
    session.sendAudioPcm16(roomHumPcm);
    assert.notEqual(session['activeVoiceWithoutAcceptedSince'], null);

    // Simulate >1.5s steady ambient warmup + >1.5s quiet voice gap while room hum continues.
    const pastWarmup = Date.now() - 2_000;
    session['steadyAmbientSinceAt'] = pastWarmup;
    session['ambientFloorRms'] = 0.01;
    session['lastAmbientFloorSampleAt'] = Date.now() - 20;
    session['lastVoiceActivityAt'] = pastWarmup;
    session['activeVoiceWithoutAcceptedSince'] = pastWarmup;

    session.sendAudioPcm16(roomHumPcm);
    assert.equal(
      session['activeVoiceWithoutAcceptedSince'],
      null,
      'adapted ambient floor must clear voice-without-token tracking on steady room hum'
    );

    (
      session as unknown as { runKeepaliveTick: () => void }
    ).runKeepaliveTick();
    assert.equal(
      healthEvents.some((event) => event.code === 'asr_stall'),
      false,
      'steady Tier 1.5 room ambience must not trigger false asr_stall'
    );

    // Genuine louder human speech (~0.061 RMS, well above adaptive ceiling) must still arm and trip asr_stall.
    const speechPcm = Buffer.alloc(640);
    for (let i = 0; i < 320; i++) {
      speechPcm.writeInt16LE(i % 2 === 0 ? 2_000 : -2_000, i * 2);
    }
    session.sendAudioPcm16(speechPcm);
    assert.notEqual(
      session['activeVoiceWithoutAcceptedSince'],
      null,
      'real speech above ambient floor must still arm deaf-ASR stall tracking'
    );
    session['activeVoiceWithoutAcceptedSince'] = Date.now() - 500;
    (
      session as unknown as { runKeepaliveTick: () => void }
    ).runKeepaliveTick();
    await waitForCondition(
      () =>
        healthEvents.some((event) => event.code === 'asr_stall') &&
        server.sockets.length >= 2,
      2_000,
      'louder deaf speech still trips asr_stall recycle'
    );
  } finally {
    await teardownTestSttServer(session, server);
  }
});

test('SonioxSttSession soft-aged periodic refresh rotates cleanly during Tier 1.5 comfort-floor ambience without starving to hardRotateAfterMs', async () => {
  const startPayloads: Array<Record<string, unknown>> = [];
  const server = await startTestWebSocketServer((ws) => {
    ws.on('message', (raw, isBinary) => {
      if (isBinary) return;
      const text = wsRawDataToUtf8(raw);
      if (!text.startsWith('{')) return;
      const msg = JSON.parse(text) as Record<string, unknown>;
      if (msg.model) {
        startPayloads.push(msg);
        ws.send(JSON.stringify({ type: 'pong' }));
        return;
      }
      if (msg.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong' }));
      }
    });
  });
  let session: SonioxSttSession | null = null;
  let comfortTimer: ReturnType<typeof setInterval> | null = null;
  try {
    session = await connectTestSttSession(server.port, {
      apiKey: 'sk_test_soft_aged_comfort_floor_rotate',
      pingIntervalMs: 30,
      staleTimeoutMs: 60_000,
      asrStallTimeoutMs: 60_000,
      maxSessionMs: 60_000,
      hardRotateAfterMs: 10 * 60 * 1000,
      refreshIdleDelayMs: 5,
      maxBufferedBytes: 512_000,
    });
    const commits: string[] = [];
    let rotatedCount = 0;
    session.start(
      makeBasicSttHandlers({
        isRouterIdle: () => true,
        isPlaybackOrAgentTextActive: () => false,
        onBeforeSocketCommit: (reason) => commits.push(reason),
        onSessionRotated: () => {
          rotatedCount += 1;
        },
      })
    );
    await waitForCondition(
      () => startPayloads.length >= 1,
      1_000,
      'soft-aged comfort-floor initial socket'
    );

    // Continuous -20 dB comfort-floor ambience (RMS ~0.0020: above 0.0012 quiet floor, below 0.008 speech).
    const comfortPcm = Buffer.alloc(640);
    for (let i = 0; i < 320; i++) {
      comfortPcm.writeInt16LE(i % 2 === 0 ? 66 : -66, i * 2);
    }
    session['streamOpenedAt'] = Date.now() - 6.5 * 60 * 1000;
    session['lastVoiceActivityAt'] = Date.now() - 3_000;
    session.sendAudioPcm16(comfortPcm);
    comfortTimer = setInterval(() => {
      session?.sendAudioPcm16(comfortPcm);
    }, 20);

    await waitForCondition(
      () =>
        server.sockets.length >= 2 &&
        startPayloads.length >= 2 &&
        rotatedCount >= 1,
      2_500,
      'soft-aged periodic refresh rotates during comfort floor'
    );
    assert.deepEqual(commits, ['periodic-session-refresh']);
  } finally {
    if (comfortTimer) clearInterval(comfortTimer);
    await teardownTestSttServer(session, server);
  }
});

test('SonioxSttSession scheduleMemoryRefresh({ forceFresh: true }) forces a fresh stream even when start config is unchanged and reconnect metadata exists', async () => {
  const scenario = await createSttScenarioServer();
  let session: SonioxSttSession | null = null;
  try {
    const commits: string[] = [];
    session = await SonioxSttSession.connect({
      apiKey: 'sk_test_memory_force_fresh',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => false,
      buildStartConfig: makeSttStartConfig,
      candidateUrls: [`ws://127.0.0.1:${scenario.port}/transcribe-websocket`],
      connectTimeoutMs: 400,
      verifyTimeoutMs: 20,
      hedgeDelayMs: 10,
      pingIntervalMs: 100_000,
      staleTimeoutMs: 10_000,
      refreshIdleDelayMs: 5,
    });
    session.start(
      makeBasicSttHandlers({
        onBeforeSocketCommit: (reason) => commits.push(reason),
      })
    );
    await waitForCondition(
      () =>
        scenario.startPayloads.length === 1 &&
        session?.['reconnectToken'] === 'tok-1',
      1_000,
      'forceFresh initial reconnect metadata'
    );
    session.scheduleMemoryRefresh({ forceFresh: true });
    await waitForCondition(
      () => scenario.startPayloads.length >= 2 && commits.length === 1,
      2_000,
      'forceFresh replacement stream'
    );
    assert.deepEqual(commits, ['memory_refresh']);
    assert.equal(
      scenario.reconnectCommands.length,
      0,
      'forceFresh must not use native recovery even when start config is unchanged'
    );
    assert.equal(scenario.startPayloads[1]?.reconnect_token, undefined);
    assert.equal(scenario.startPayloads[1]?.last_request, undefined);
  } finally {
    session?.close();
    await scenario.close();
  }
});

test('SonioxSttSession scheduleMemoryRefresh completes promptly under continuous low-RMS comfort-floor ambience', async () => {
  let delayedPongWs: WebSocket | null = null;
  const scenario = await createSttScenarioServer({
    onFirstStart: (ws) => ws.send(JSON.stringify({ type: 'pong' })),
    onPing: (ws) => {
      if (ws === delayedPongWs) return;
      ws.send(JSON.stringify({ type: 'pong' }));
    },
    onFreshStart: (ws) => {
      delayedPongWs = ws;
      setTimeout(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'pong' }));
        }
      }, 80);
    },
  });
  let session: SonioxSttSession | null = null;
  let comfortTimer: ReturnType<typeof setInterval> | null = null;
  try {
    const commits: string[] = [];
    session = await SonioxSttSession.connect({
      apiKey: 'sk_test_memory_comfort_floor',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => false,
      buildStartConfig: makeSttStartConfig,
      candidateUrls: [`ws://127.0.0.1:${scenario.port}/transcribe-websocket`],
      connectTimeoutMs: 400,
      verifyTimeoutMs: 300,
      hedgeDelayMs: 10,
      pingIntervalMs: 100_000,
      staleTimeoutMs: 10_000,
      refreshIdleDelayMs: 20,
      maxRecoveryBufferFrames: 64,
    });
    session.start(
      makeBasicSttHandlers({
        onBeforeSocketCommit: (reason) => commits.push(reason),
      })
    );
    await waitForCondition(
      () => scenario.startPayloads.length === 1,
      1_000,
      'comfort-floor initial start'
    );
    const comfortPcm = Buffer.alloc(640);
    for (let i = 0; i < 320; i++) {
      comfortPcm.writeInt16LE(i % 2 === 0 ? 66 : -66, i * 2);
    }
    session.sendAudioPcm16(comfortPcm);
    session['lastVoiceActivityAt'] = Date.now() - 3_000;
    comfortTimer = setInterval(() => {
      session?.sendAudioPcm16(comfortPcm);
    }, 10);
    const startedAt = Date.now();
    session.scheduleMemoryRefresh();
    await waitForCondition(
      () => scenario.startPayloads.length >= 2 && commits.length === 1,
      2_000,
      'comfort-floor memory refresh completion'
    );
    assert.ok(
      Date.now() - startedAt < 3_500,
      'memory refresh must not stall to STT_REFRESH_MAX_WAIT_MS under comfort-floor ambience'
    );
    assert.deepEqual(commits, ['memory_refresh']);
    assert.equal(scenario.startPayloads[1]?.reconnect_token, undefined);
  } finally {
    if (comfortTimer) clearInterval(comfortTimer);
    session?.close();
    await scenario.close();
  }
});

test('SonioxSttSession rotates a dirty decoder stream after idle decoder reset while an unused clean stream does not prematurely rotate', async () => {
  const startPayloads: Array<Record<string, unknown>> = [];
  let latestWs: WebSocket | null = null;
  const server = await startTestWebSocketServer((ws) => {
    latestWs = ws;
    ws.on('message', (raw, isBinary) => {
      if (isBinary) return;
      const text = wsRawDataToUtf8(raw);
      if (!text.startsWith('{')) return;
      const msg = JSON.parse(text) as Record<string, unknown>;
      if (msg.model) {
        startPayloads.push(msg);
        ws.send(JSON.stringify({ type: 'pong' }));
        return;
      }
      if (msg.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong' }));
      }
    });
  });
  let session: SonioxSttSession | null = null;
  try {
    const commits: string[] = [];
    session = await connectTestSttSession(server.port, {
      apiKey: 'sk_test_idle_decoder_reset',
      pingIntervalMs: 100_000,
      staleTimeoutMs: 60_000,
      asrStallTimeoutMs: 60_000,
      maxSessionMs: 60_000,
      refreshIdleDelayMs: 20,
      maxBufferedBytes: 512_000,
    });
    session.start(
      makeBasicSttHandlers({
        onBeforeSocketCommit: (reason) => commits.push(reason),
      })
    );
    await waitForCondition(
      () => startPayloads.length >= 1 && latestWs !== null,
      1_000,
      'decoder reset initial stream'
    );

    // Unused clean stream: even past the idle-reset window with low-RMS
    // comfort-floor ambience, it must not rotate before maxSessionMs.
    const cleanNow = Date.now();
    session['streamOpenedAt'] =
      cleanNow - SONIOX_STT_IDLE_DECODER_RESET_MS - 500;
    session['lastAcceptedSpeechTokenAt'] =
      cleanNow - SONIOX_STT_IDLE_DECODER_RESET_MS - 500;
    session['lastVoiceActivityAt'] =
      cleanNow - SONIOX_STT_IDLE_DECODER_RESET_MS - 500;
    session['lastNonSilentAudioSentAt'] = cleanNow - 50;
    assert.equal(session['streamHasDecoderHistory'], false);
    (
      session as unknown as { runKeepaliveTick: () => void }
    ).runKeepaliveTick();
    await new Promise((resolve) => setTimeout(resolve, 90));
    assert.equal(
      startPayloads.length,
      1,
      'clean unused stream must not rotate at the idle decoder reset window'
    );
    assert.equal(commits.length, 0);

    // Mark the stream dirty with genuine accepted speech, then let it go idle.
    latestWs!.send(
      JSON.stringify({
        tokens: [{ text: 'hello', is_final: true, language: 'en' }],
      })
    );
    await waitForCondition(
      () => session?.['streamHasDecoderHistory'] === true,
      1_000,
      'accepted token marks decoder history'
    );
    const idleNow = Date.now();
    session['streamOpenedAt'] =
      idleNow - SONIOX_STT_IDLE_DECODER_RESET_MS - 500;
    session['lastAcceptedSpeechTokenAt'] =
      idleNow - SONIOX_STT_IDLE_DECODER_RESET_MS - 500;
    session['lastVoiceActivityAt'] =
      idleNow - SONIOX_STT_IDLE_DECODER_RESET_MS - 500;
    session['lastNonSilentAudioSentAt'] = idleNow - 50;
    const comfortPcm = Buffer.alloc(640);
    for (let i = 0; i < 320; i++) {
      comfortPcm.writeInt16LE(i % 2 === 0 ? 66 : -66, i * 2);
    }
    session.sendAudioPcm16(comfortPcm);
    session['lastVoiceActivityAt'] =
      idleNow - SONIOX_STT_IDLE_DECODER_RESET_MS - 500;
    (
      session as unknown as { runKeepaliveTick: () => void }
    ).runKeepaliveTick();
    await waitForCondition(
      () => startPayloads.length >= 2 && commits.length === 1,
      2_000,
      'dirty decoder idle reset rotation'
    );
    assert.deepEqual(commits, ['periodic-session-refresh']);
    assert.equal(startPayloads[1]?.reconnect_token, undefined);
    assert.equal(session['streamHasDecoderHistory'], false);
    (
      session as unknown as { runKeepaliveTick: () => void }
    ).runKeepaliveTick();
    assert.equal(startPayloads.length, 2);
  } finally {
    session?.close();
    await server.close();
  }
});

test('SonioxSttSession requestFreshRotation forces a fresh stream after bounded max wait despite busy router and playback', async () => {
  let delayedPongWs: WebSocket | null = null;
  const scenario = await createSttScenarioServer({
    onFirstStart: (ws) => ws.send(JSON.stringify({ type: 'pong' })),
    onPing: (ws) => {
      if (ws === delayedPongWs) return;
      ws.send(JSON.stringify({ type: 'pong' }));
    },
    onFreshStart: (ws) => {
      delayedPongWs = ws;
      setTimeout(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'pong' }));
        }
      }, 40);
    },
  });
  let session: SonioxSttSession | null = null;
  try {
    const commits: string[] = [];
    let swaps = 0;
    session = await SonioxSttSession.connect({
      apiKey: 'sk_test_forced_busy_fresh_rotation',
      inputSampleRate: 16000,
      ambientNoisy: false,
      isAborted: () => false,
      buildStartConfig: makeSttStartConfig,
      candidateUrls: [`ws://127.0.0.1:${scenario.port}/transcribe-websocket`],
      connectTimeoutMs: 400,
      verifyTimeoutMs: 300,
      hedgeDelayMs: 10,
      pingIntervalMs: 20,
      staleTimeoutMs: 10_000,
      refreshIdleDelayMs: 5,
      maxSessionMs: 60_000,
    });
    session.start(
      makeBasicSttHandlers({
        isRouterIdle: () => false,
        isPlaybackOrAgentTextActive: () => true,
        onBeforeAsrStallSwap: () => {
          swaps += 1;
        },
        onBeforeSocketCommit: (reason) => commits.push(reason),
      })
    );
    await waitForCondition(
      () => scenario.startPayloads.length >= 1,
      1_000,
      'forced busy rotation initial stream'
    );
    session.requestFreshRotation('loop_recovery');
    await new Promise((resolve) => setTimeout(resolve, 90));
    assert.equal(
      scenario.startPayloads.length,
      1,
      'short busy deferral must be preserved'
    );
    assert.equal(session['pendingLoopFreshRotation'], true);
    session['pendingLoopFreshRotationSinceAt'] =
      Date.now() - SONIOX_STT_FORCED_FRESH_ROTATION_MAX_WAIT_MS - 10;
    await waitForCondition(
      () =>
        scenario.startPayloads.length >= 2 &&
        commits.includes('periodic-session-refresh') &&
        swaps >= 1,
      2_000,
      'forced busy fresh rotation after max wait'
    );
    assert.deepEqual(commits, ['periodic-session-refresh']);
    assert.equal(scenario.startPayloads[1]?.reconnect_token, undefined);
    assert.equal(session.getLastSttReconnectCause(), 'loop_recovery');
    await waitForCondition(
      () => session?.['recycleInFlight'] === false,
      1_000,
      'forced rotation recycle settled'
    );

    // Absolute hard-age ceiling also forces the busy swap without another wait.
    session['streamOpenedAt'] =
      Date.now() -
      (Math.max(60_000, SONIOX_STT_HARD_ROTATE_AFTER_MS) + 30_000 + 100);
    const swapsBefore = swaps;
    session.requestFreshRotation('loop_recovery');
    await waitForCondition(
      () =>
        scenario.startPayloads.length >= 3 &&
        commits.length >= 2 &&
        swaps > swapsBefore,
      2_000,
      'absolute hard-age ceiling forced busy rotation'
    );
    assert.deepEqual(commits, [
      'periodic-session-refresh',
      'periodic-session-refresh',
    ]);
    assert.equal(scenario.startPayloads[2]?.reconnect_token, undefined);
  } finally {
    session?.close();
    await scenario.close();
  }
});
