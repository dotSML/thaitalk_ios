import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import type { AddressInfo } from 'net';
import { WebSocket, WebSocketServer } from 'ws';
import {
  SonioxTtsWebSocketClient,
  clearWarmSonioxTtsPoolForTests,
  synthesizeSonioxTtsWavBase64,
  type SonioxTtsStreamResult,
  type SonioxTtsSynthesisClient,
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

async function createControllableTtsServer(): Promise<{
  port: number;
  sendAudio: (bytes: number, fill?: number) => void;
  getStreamId: () => string;
  hasSocket: () => boolean;
  close: () => Promise<void>;
}> {
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let activeWs: WebSocket | null = null;
  let activeStreamId = '';

  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      activeWs = ws;
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        if (
          typeof msg.stream_id === 'string' &&
          typeof msg.model === 'string'
        ) {
          activeStreamId = msg.stream_id;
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

  return {
    port,
    sendAudio: (bytes: number, fill = 0x33) => {
      if (
        !activeWs ||
        activeWs.readyState !== WebSocket.OPEN ||
        !activeStreamId
      ) {
        throw new Error('TTS socket/stream not ready');
      }
      activeWs.send(
        JSON.stringify({
          stream_id: activeStreamId,
          audio: Buffer.alloc(bytes, fill).toString('base64'),
        })
      );
    },
    getStreamId: () => activeStreamId,
    hasSocket: () => activeWs?.readyState === WebSocket.OPEN,
    close: async () => {
      for (const ws of wss.clients) {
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

test('SonioxTtsWebSocketClient retries request_timeout once on a fresh stream_id with zero audio and succeeds', async () => {
  clearWarmSonioxTtsPoolForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const sockets: WebSocket[] = [];
  const configFrames: Array<Record<string, unknown>> = [];
  const streamIds: string[] = [];
  let attempt = 0;

  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      sockets.push(ws);
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        if (typeof msg.stream_id !== 'string') return;
        if (typeof msg.model === 'string') {
          configFrames.push(msg);
          streamIds.push(msg.stream_id);
          return;
        }
        if (msg.text_end === true) {
          attempt += 1;
          if (attempt === 1) {
            ws.send(
              JSON.stringify({
                stream_id: msg.stream_id,
                error_code: 408,
                error_type: 'request_timeout',
                error_message: 'Request timeout',
              })
            );
            return;
          }
          ws.send(
            JSON.stringify({
              stream_id: msg.stream_id,
              audio: Buffer.alloc(4800, 0x31).toString('base64'),
              audio_end: true,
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
  const client = new SonioxTtsWebSocketClient({
    apiKey: 'sk_test_tts_timeout_retry',
    isClosed: () => false,
    candidateUrls: [`ws://127.0.0.1:${port}/tts-websocket`],
    connectTimeoutMs: 500,
    hedgeDelayMs: 10,
    pingIntervalMs: 5_000,
    streamIdleTimeoutMs: 5_000,
    logPrefix: '[TestTtsTimeoutRetry]',
  });

  try {
    let done: SonioxTtsStreamResult | null = null;
    const audioChunks: string[] = [];
    client.startStream({
      turnId: 1,
      targetLang: 'th',
      voice: 'Adrian',
      initialText: 'สวัสดีครับ',
      textEnd: false,
      onAudio: (chunk) => audioChunks.push(chunk),
      onDone: (result) => {
        done = result;
      },
    });
    client.finishText(1);
    await waitForCondition(() => done != null, 2_000, 'retried TTS stream done');
    assert.equal(done!.hadError, false);
    assert.equal(done!.receivedAudio, true);
    assert.equal(audioChunks.length, 1);
    assert.equal(configFrames.length, 2);
    assert.notEqual(streamIds[0], streamIds[1]);
    assert.equal(attempt, 2);
    assert.ok(configFrames[1]?.stream_id);
    assert.equal(
      configFrames[1]?.language,
      'th'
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

test('SonioxTtsWebSocketClient settles hadError after a second request_timeout on the retried stream', async () => {
  clearWarmSonioxTtsPoolForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const sockets: WebSocket[] = [];
  const configFrames: Array<Record<string, unknown>> = [];
  const streamIds: string[] = [];

  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      sockets.push(ws);
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        if (typeof msg.stream_id !== 'string') return;
        if (typeof msg.model === 'string') {
          configFrames.push(msg);
          streamIds.push(msg.stream_id);
          return;
        }
        if (msg.text_end === true) {
          ws.send(
            JSON.stringify({
              stream_id: msg.stream_id,
              error_code: 408,
              error_type: 'request_timeout',
              error_message: 'Request timeout',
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
  const client = new SonioxTtsWebSocketClient({
    apiKey: 'sk_test_tts_timeout_twice',
    isClosed: () => false,
    candidateUrls: [`ws://127.0.0.1:${port}/tts-websocket`],
    connectTimeoutMs: 500,
    hedgeDelayMs: 10,
    pingIntervalMs: 5_000,
    streamIdleTimeoutMs: 5_000,
    logPrefix: '[TestTtsTimeoutTwice]',
  });

  try {
    const results: SonioxTtsStreamResult[] = [];
    client.startStream({
      turnId: 2,
      targetLang: 'th',
      voice: 'Adrian',
      initialText: 'สวัสดีครับ',
      textEnd: true,
      onAudio: () => {},
      onDone: (result) => results.push(result),
    });
    await waitForCondition(
      () => results.length === 1,
      2_000,
      'second request_timeout settles stream'
    );
    assert.equal(results[0]?.hadError, true);
    assert.equal(results[0]?.receivedAudio, false);
    assert.equal(configFrames.length, 2);
    assert.notEqual(streamIds[0], streamIds[1]);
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

test('SonioxTtsWebSocketClient flushes a first PCM packet >= 1920 bytes immediately and keeps 4800-byte coalescing for subsequent packets', async () => {
  clearWarmSonioxTtsPoolForTests();
  const server = await createControllableTtsServer();
  const client = new SonioxTtsWebSocketClient({
    apiKey: 'sk_test_tts_first_emit',
    isClosed: () => false,
    candidateUrls: [`ws://127.0.0.1:${server.port}/tts-websocket`],
    connectTimeoutMs: 500,
    hedgeDelayMs: 10,
    pingIntervalMs: 5_000,
    streamIdleTimeoutMs: 5_000,
    pcmCoalesceMaxWaitMs: 1_500,
    logPrefix: '[TestTtsFirstEmit]',
  });

  try {
    const audioChunks: Buffer[] = [];
    client.startStream({
      turnId: 3,
      targetLang: 'th',
      voice: 'Adrian',
      initialText: 'สวัสดีครับ',
      textEnd: false,
      onAudio: (chunk) => audioChunks.push(Buffer.from(chunk, 'base64')),
      onDone: () => {},
    });
    await waitForCondition(
      () => server.getStreamId().length > 0 && server.hasSocket(),
      2_000,
      'TTS stream ready'
    );

    const firstStartedAt = Date.now();
    server.sendAudio(1_920, 0x11);
    await waitForCondition(
      () => audioChunks.length === 1,
      600,
      'first 1920-byte packet flush'
    );
    assert.equal(audioChunks[0]?.byteLength, 1_920);
    assert.ok(
      Date.now() - firstStartedAt < 600,
      'first 1920-byte packet must flush without waiting for pcmCoalesceMaxWaitMs'
    );

    // Subsequent 2400-byte packet is below the 4800-byte threshold and must wait
    server.sendAudio(2_400, 0x22);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(
      audioChunks.length,
      1,
      'subsequent packet below 4800 bytes must not flush early'
    );

    // Another 2400 bytes reaches 4800 and coalesces both packets immediately
    server.sendAudio(2_400, 0x33);
    await waitForCondition(
      () => audioChunks.length === 2,
      600,
      'subsequent 4800-byte coalesced flush'
    );
    assert.equal(audioChunks[1]?.byteLength, 4_800);
  } finally {
    client.close();
    clearWarmSonioxTtsPoolForTests();
    await server.close();
  }
});

test('SonioxTtsWebSocketClient flushes a tiny first PCM packet after at most min(pcmCoalesceMaxWaitMs, 20) ms', async () => {
  clearWarmSonioxTtsPoolForTests();
  const server = await createControllableTtsServer();
  const client = new SonioxTtsWebSocketClient({
    apiKey: 'sk_test_tts_tiny_first',
    isClosed: () => false,
    candidateUrls: [`ws://127.0.0.1:${server.port}/tts-websocket`],
    connectTimeoutMs: 500,
    hedgeDelayMs: 10,
    pingIntervalMs: 5_000,
    streamIdleTimeoutMs: 5_000,
    pcmCoalesceMaxWaitMs: 1_500,
    logPrefix: '[TestTtsTinyFirst]',
  });

  try {
    const audioChunks: Buffer[] = [];
    client.startStream({
      turnId: 4,
      targetLang: 'th',
      voice: 'Adrian',
      initialText: 'สวัสดีครับ',
      textEnd: false,
      onAudio: (chunk) => audioChunks.push(Buffer.from(chunk, 'base64')),
      onDone: () => {},
    });
    await waitForCondition(
      () => server.getStreamId().length > 0 && server.hasSocket(),
      2_000,
      'TTS stream ready'
    );

    const startedAt = Date.now();
    server.sendAudio(1_000, 0x44);
    await waitForCondition(
      () => audioChunks.length === 1,
      400,
      'tiny first packet coalesce flush'
    );
    assert.equal(audioChunks[0]?.byteLength, 1_000);
    assert.ok(
      Date.now() - startedAt < 400,
      'tiny first packet must flush after at most 20ms rather than pcmCoalesceMaxWaitMs'
    );
  } finally {
    client.close();
    clearWarmSonioxTtsPoolForTests();
    await server.close();
  }
});

test('synthesizeSonioxTtsWavBase64 collects streamed PCM chunks into a valid 24 kHz WAV and closes the client', async () => {
  const captured: {
    params: Parameters<SonioxTtsSynthesisClient['startStream']>[0] | null;
  } = { params: null };
  let closeCalls = 0;
  let factoryApiKey = '';
  let factoryRegion: string | undefined;

  const fakeClient: SonioxTtsSynthesisClient = {
    startStream: (params) => {
      captured.params = params;
      const first = Buffer.alloc(2400, 0x11);
      const second = Buffer.alloc(2400, 0x22);
      params.onAudio(first.toString('base64'));
      params.onAudio(second.toString('base64'));
      params.onDone({ hadError: false, receivedAudio: true });
    },
    close: () => {
      closeCalls += 1;
    },
  };

  const wavBase64 = await synthesizeSonioxTtsWavBase64({
    apiKey: '  sx_rest_key  ',
    voice: 'voice_partner_123',
    targetLang: 'th',
    text: '  สวัสดีครับ  ',
    region: 'eu',
    clientFactory: (context) => {
      factoryApiKey = context.apiKey;
      factoryRegion = context.region;
      return fakeClient;
    },
  });

  assert.equal(factoryApiKey, 'sx_rest_key');
  assert.equal(factoryRegion, 'eu');
  assert.equal(closeCalls, 1);
  assert.ok(captured.params);
  const capturedParams = captured.params;
  assert.equal(capturedParams.turnId, 1);
  assert.equal(capturedParams.targetLang, 'th');
  assert.equal(capturedParams.voice, 'voice_partner_123');
  assert.equal(capturedParams.initialText, 'สวัสดีครับ');
  assert.equal(capturedParams.textEnd, true);

  const wav = Buffer.from(wavBase64, 'base64');
  assert.equal(wav.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(wav.subarray(8, 12).toString('ascii'), 'WAVE');
  assert.equal(wav.readUInt32LE(24), 24_000);
  assert.equal(wav.readUInt32LE(40), 4_800);
  assert.equal(wav.byteLength, 44 + 4_800);
  assert.equal(wav[44], 0x11);
  assert.equal(wav[44 + 2400], 0x22);
});

test('synthesizeSonioxTtsWavBase64 rejects hadError, zero-audio, aborted, and timed-out streams and closes the client', async () => {
  let closeCalls = 0;
  const makeClient = (
    onStart: (params: Parameters<SonioxTtsSynthesisClient['startStream']>[0]) => void,
    cancelCalls?: { count: number }
  ): SonioxTtsSynthesisClient => ({
    startStream: (params) => {
      onStart(params);
    },
    close: () => {
      closeCalls += 1;
    },
    cancelTurn: () => {
      if (cancelCalls) cancelCalls.count += 1;
    },
  });

  const baseParams = {
    apiKey: 'sx_key',
    voice: 'voice_th',
    targetLang: 'th' as const,
    text: 'ทดสอบ',
  };

  await assert.rejects(
    () =>
      synthesizeSonioxTtsWavBase64({
        ...baseParams,
        clientFactory: () =>
          makeClient((params) => {
            params.onDone({ hadError: true, receivedAudio: false });
          }),
      }),
    /failed/i
  );

  await assert.rejects(
    () =>
      synthesizeSonioxTtsWavBase64({
        ...baseParams,
        clientFactory: () =>
          makeClient((params) => {
            params.onDone({ hadError: false, receivedAudio: false });
          }),
      }),
    /no audio/i
  );

  const cancelCalls = { count: 0 };
  const controller = new AbortController();
  const pendingAbort = synthesizeSonioxTtsWavBase64({
    ...baseParams,
    signal: controller.signal,
    clientFactory: () =>
      makeClient((params) => {
        params.onAudio(Buffer.alloc(8, 0x33).toString('base64'));
      }, cancelCalls),
  });
  controller.abort();
  await assert.rejects(() => pendingAbort, /aborted/i);
  assert.equal(cancelCalls.count, 1);

  const cancelCallsTimeout = { count: 0 };
  await assert.rejects(
    () =>
      synthesizeSonioxTtsWavBase64({
        ...baseParams,
        timeoutMs: 20,
        clientFactory: () =>
          makeClient((params) => {
            params.onAudio(Buffer.alloc(8, 0x44).toString('base64'));
          }, cancelCallsTimeout),
      }),
    /timed out/i
  );
  assert.equal(cancelCallsTimeout.count, 1);
  assert.equal(closeCalls, 4);
});
