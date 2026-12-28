import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import { getEventListeners } from 'node:events';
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

interface MockTtsServer {
  port: number;
  sockets: WebSocket[];
  close: () => Promise<void>;
}

async function startMockTtsServer(
  onMessage: (
    ws: WebSocket,
    msg: Record<string, unknown>,
    text: string
  ) => void
): Promise<MockTtsServer> {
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
        onMessage(ws, msg, text);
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

function makeTestTtsClient(options: {
  port: number;
  apiKey: string;
  logPrefix: string;
  pcmCoalesceMaxWaitMs?: number;
}): SonioxTtsWebSocketClient {
  return new SonioxTtsWebSocketClient({
    apiKey: options.apiKey,
    isClosed: () => false,
    candidateUrls: [`ws://127.0.0.1:${options.port}/tts-websocket`],
    connectTimeoutMs: 500,
    hedgeDelayMs: 10,
    pingIntervalMs: 5_000,
    streamIdleTimeoutMs: 5_000,
    ...(options.pcmCoalesceMaxWaitMs !== undefined
      ? { pcmCoalesceMaxWaitMs: options.pcmCoalesceMaxWaitMs }
      : {}),
    logPrefix: options.logPrefix,
  });
}

async function teardownTtsTest(
  client: SonioxTtsWebSocketClient,
  closeServer: () => Promise<void>
): Promise<void> {
  client.close();
  clearWarmSonioxTtsPoolForTests();
  await closeServer();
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
  const configFrames: Array<Record<string, unknown>> = [];
  const streamIds: string[] = [];
  let attempt = 0;

  const mockServer = await startMockTtsServer((ws, msg) => {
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
  const client = makeTestTtsClient({
    port: mockServer.port,
    apiKey: 'sk_test_tts_timeout_retry',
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
    await teardownTtsTest(client, mockServer.close);
  }
});

test('SonioxTtsWebSocketClient settles hadError after a second request_timeout on the retried stream', async () => {
  clearWarmSonioxTtsPoolForTests();
  const configFrames: Array<Record<string, unknown>> = [];
  const streamIds: string[] = [];

  const mockServer = await startMockTtsServer((ws, msg) => {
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
  const client = makeTestTtsClient({
    port: mockServer.port,
    apiKey: 'sk_test_tts_timeout_twice',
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
    await teardownTtsTest(client, mockServer.close);
  }
});

test('SonioxTtsWebSocketClient flushes a first PCM packet >= 2880 bytes immediately and keeps 4800-byte coalescing for subsequent packets', async () => {
  clearWarmSonioxTtsPoolForTests();
  const server = await createControllableTtsServer();
  const client = makeTestTtsClient({
    port: server.port,
    apiKey: 'sk_test_tts_first_emit',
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
    server.sendAudio(2_880, 0x11);
    await waitForCondition(
      () => audioChunks.length === 1,
      600,
      'first 2880-byte packet flush'
    );
    assert.equal(audioChunks[0]?.byteLength, 2_880);
    assert.ok(
      Date.now() - firstStartedAt < 600,
      'first 2880-byte packet must flush without waiting for pcmCoalesceMaxWaitMs'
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
    await teardownTtsTest(client, server.close);
  }
});

test('SonioxTtsWebSocketClient flushes a tiny first PCM packet after at most min(pcmCoalesceMaxWaitMs, 25) ms', async () => {
  clearWarmSonioxTtsPoolForTests();
  const server = await createControllableTtsServer();
  const client = makeTestTtsClient({
    port: server.port,
    apiKey: 'sk_test_tts_tiny_first',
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
      'tiny first packet must flush after at most 25ms rather than pcmCoalesceMaxWaitMs'
    );
  } finally {
    await teardownTtsTest(client, server.close);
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

test('SonioxTtsWebSocketClient hedges to backup TTS region when primary stalls and fails over immediately on primary failure', async () => {
  clearWarmSonioxTtsPoolForTests();
  const primaryServer = http.createServer();
  const primaryUpgrades: Array<{ destroy: () => void }> = [];
  primaryServer.on('upgrade', (_req, socket) => {
    primaryUpgrades.push(socket);
  });

  const backupServer = http.createServer();
  const backupWss = new WebSocketServer({ noServer: true });
  const backupSockets: WebSocket[] = [];
  const backupConfigs: Array<Record<string, unknown>> = [];
  backupServer.on('upgrade', (_req, socket, head) => {
    backupWss.handleUpgrade(_req, socket, head, (ws) => {
      backupSockets.push(ws);
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        if (typeof msg.stream_id !== 'string') return;
        if (typeof msg.model === 'string') {
          backupConfigs.push(msg);
          return;
        }
        if (typeof msg.text === 'string') {
          ws.send(
            JSON.stringify({
              stream_id: msg.stream_id,
              audio: Buffer.alloc(4800, 0x21).toString('base64'),
              audio_end: true,
            })
          );
        }
      });
    });
  });

  const [primaryPort, backupPort] = await Promise.all([
    new Promise<number>((resolve, reject) => {
      primaryServer.once('error', reject);
      primaryServer.listen(0, '127.0.0.1', () => {
        primaryServer.removeListener('error', reject);
        resolve((primaryServer.address() as AddressInfo).port);
      });
    }),
    new Promise<number>((resolve, reject) => {
      backupServer.once('error', reject);
      backupServer.listen(0, '127.0.0.1', () => {
        backupServer.removeListener('error', reject);
        resolve((backupServer.address() as AddressInfo).port);
      });
    }),
  ]);

  let client: SonioxTtsWebSocketClient | null = null;
  const originalWarn = console.warn;
  try {
    const primaryUrl = `ws://127.0.0.1:${primaryPort}/tts`;
    const backupUrl = `ws://127.0.0.1:${backupPort}/tts`;
    const createdByUrl = new Map<string, WebSocket>();
    const attempts: string[] = [];
    const warnings: string[] = [];
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(' '));
    };
    try {
      client = new SonioxTtsWebSocketClient({
        apiKey: 'sk_test_tts_hedge_success',
        isClosed: () => false,
        candidateUrls: [primaryUrl, backupUrl],
        webSocketFactory: (url, options) => {
          attempts.push(url);
          const ws = new WebSocket(url, options);
          createdByUrl.set(url, ws);
          return ws;
        },
        connectTimeoutMs: 500,
        hedgeDelayMs: 25,
        pingIntervalMs: 100_000,
        streamIdleTimeoutMs: 5_000,
        streamMaxTimeoutMs: 5_000,
        logPrefix: '[TestTtsHedgeSuccess]',
      });
      const results: SonioxTtsStreamResult[] = [];
      const startedAt = Date.now();
      client.startStream({
        turnId: 1,
        targetLang: 'th',
        voice: 'Adrian',
        initialText: 'สวัสดี',
        textEnd: true,
        onAudio: () => {},
        onDone: (result) => results.push(result),
      });
      await waitForCondition(() => results.length === 1, 2_000, 'hedged TTS done');
      assert.ok(Date.now() - startedAt >= 15, 'backup should launch after hedge delay');
      assert.deepEqual(attempts, [primaryUrl, backupUrl]);
      assert.equal(backupConfigs.length, 1);
      assert.equal(results[0]?.hadError, false);
      assert.equal(results[0]?.receivedAudio, true);
      const primaryWs = createdByUrl.get(primaryUrl);
      assert.ok(primaryWs);
      await waitForCondition(
        () =>
          primaryWs.readyState !== WebSocket.OPEN &&
          primaryWs.readyState !== WebSocket.CONNECTING,
        1_000,
        'losing primary TTS socket terminated'
      );
    } finally {
      client?.close();
    }

    // Immediate failover and both-candidates-failed path.
    const failAttempts: string[] = [];
    const failResults: SonioxTtsStreamResult[] = [];
    const failStartedAt = Date.now();
    const failClient = new SonioxTtsWebSocketClient({
      apiKey: 'sk_test_tts_hedge_fail',
      isClosed: () => false,
      candidateUrls: ['ws://first.invalid/tts', 'ws://second.invalid/tts'],
      webSocketFactory: (url) => {
        failAttempts.push(url);
        throw new Error(url.includes('first') ? 'primary 401' : 'backup down');
      },
      connectTimeoutMs: 100,
      hedgeDelayMs: 500,
      pingIntervalMs: 5_000,
      streamIdleTimeoutMs: 5_000,
      logPrefix: '[TestTtsHedgeFail]',
    });
    try {
      failClient.startStream({
        turnId: 2,
        targetLang: 'th',
        voice: 'Adrian',
        initialText: 'สวัสดี',
        textEnd: true,
        onAudio: () => {},
        onDone: (result) => failResults.push(result),
      });
      await waitForCondition(
        () => failResults.length === 1,
        1_000,
        'both TTS candidates failed'
      );
      assert.deepEqual(failAttempts, [
        'ws://first.invalid/tts',
        'ws://second.invalid/tts',
      ]);
      assert.ok(
        Date.now() - failStartedAt < 300,
        'backup must fail over immediately without waiting hedge delay'
      );
      assert.equal(failResults[0]?.hadError, true);
      assert.equal(failResults[0]?.receivedAudio, false);
      assert.ok(
        warnings.some((line) => line.includes('trying backup region')),
        `expected backup warning, got ${warnings.join(' | ')}`
      );
      assert.ok(
        warnings.some((line) => line.includes('backup down')),
        `expected final unavailable warning, got ${warnings.join(' | ')}`
      );
    } finally {
      failClient.close();
    }
  } finally {
    for (const socket of primaryUpgrades) {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    }
    for (const ws of backupSockets) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    backupWss.close();
    await Promise.all([
      new Promise<void>((resolve) => primaryServer.close(() => resolve())),
      new Promise<void>((resolve) => backupServer.close(() => resolve())),
    ]);
    console.warn = originalWarn;
    clearWarmSonioxTtsPoolForTests();
  }
});

test('SonioxTtsWebSocketClient settles connectingPromise to null when closed before multi-candidate winner resolution', async () => {
  clearWarmSonioxTtsPoolForTests();
  const server = http.createServer();
  const held: Array<{
    req: http.IncomingMessage;
    socket: import('stream').Duplex;
    head: Buffer;
  }> = [];
  server.on('upgrade', (req, socket, head) => {
    held.push({
      req,
      socket,
      head,
    });
  });
  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve((server.address() as AddressInfo).port);
    });
  });
  const wss = new WebSocketServer({ noServer: true });
  const sockets: WebSocket[] = [];
  let closed = false;
  let firstWs: WebSocket | null = null;
  const client = new SonioxTtsWebSocketClient({
    apiKey: 'sk_test_tts_close_hang',
    isClosed: () => closed,
    candidateUrls: [
      `ws://127.0.0.1:${port}/tts`,
      'ws://backup.invalid/tts',
    ],
    webSocketFactory: (url, options) => {
      if (url.includes('backup.invalid')) {
        throw new Error('backup-fail');
      }
      const ws = new WebSocket(url, options);
      firstWs = ws;
      // Flip isClosed right after the client's open handler resolves, before its
      // success `.then` runs: the hedged open must still settle the connection.
      ws.on('open', () => {
        queueMicrotask(() => {
          closed = true;
        });
      });
      return ws;
    },
    connectTimeoutMs: 500,
    hedgeDelayMs: 10,
    pingIntervalMs: 100_000,
    streamIdleTimeoutMs: 5_000,
    logPrefix: '[TestTtsCloseHang]',
  });

  try {
    client.prewarm();
    const connecting = client['connectingPromise'];
    assert.notEqual(connecting, null, 'connectingPromise must be stored');
    await waitForCondition(() => held.length === 1, 1_000, 'primary upgrade held');
    await new Promise((resolve) => setTimeout(resolve, 30));
    // Now let candidate 0 finish opening while isClosed flips immediately after open.
    const firstHeld = held[0]!;
    wss.handleUpgrade(firstHeld.req, firstHeld.socket, firstHeld.head, (ws) => {
      sockets.push(ws);
    });
    await waitForCondition(
      () => firstWs !== null && firstWs.readyState !== WebSocket.CONNECTING,
      1_000,
      'candidate 0 opened'
    );
    const outcome = await Promise.race([
      connecting!.then((value) => ({ state: 'settled' as const, value })),
      new Promise<{ state: 'pending'; value: undefined }>((resolve) =>
        setTimeout(() => resolve({ state: 'pending', value: undefined }), 100)
      ),
    ]);
    assert.equal(outcome.state, 'settled');
    assert.equal(outcome.value, null);
    assert.equal(client['connectingPromise'], null);
    assert.equal(client['connectAbortController'], null);
  } finally {
    client.close();
    for (const ws of sockets) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    for (const item of held) {
      try {
        item.socket.destroy();
      } catch {
        // ignore
      }
    }
    clearWarmSonioxTtsPoolForTests();
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('SonioxTtsWebSocketClient close aborts in-flight hedged handshakes and cancels hedge timer', async () => {
  clearWarmSonioxTtsPoolForTests();
  const server = http.createServer();
  const held: Array<{ socket: import('stream').Duplex }> = [];
  server.on('upgrade', (_req, socket) => {
    held.push({ socket });
  });
  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve((server.address() as AddressInfo).port);
    });
  });
  let factoryCalls = 0;
  const client = new SonioxTtsWebSocketClient({
    apiKey: 'sk_test_tts_close_abort_hedge',
    isClosed: () => false,
    candidateUrls: [
      `ws://127.0.0.1:${port}/tts`,
      `ws://127.0.0.1:${port}/tts-backup`,
    ],
    webSocketFactory: (url, options) => {
      factoryCalls += 1;
      return new WebSocket(url, options);
    },
    connectTimeoutMs: 5_000,
    hedgeDelayMs: 40,
    pingIntervalMs: 100_000,
    streamIdleTimeoutMs: 5_000,
    logPrefix: '[TestTtsCloseAbortHedge]',
  });

  try {
    client.prewarm();
    const connecting = client['connectingPromise'];
    assert.notEqual(connecting, null);
    await waitForCondition(() => held.length === 1, 1_000, 'first upgrade held');
    const startedAt = Date.now();
    client.close();
    const outcome = await Promise.race([
      connecting!.then((value) => ({ state: 'settled' as const, value })),
      new Promise<{ state: 'pending'; value: undefined }>((resolve) =>
        setTimeout(() => resolve({ state: 'pending', value: undefined }), 200)
      ),
    ]);
    assert.equal(outcome.state, 'settled');
    assert.equal(outcome.value, null);
    assert.ok(
      Date.now() - startedAt < 200,
      'in-flight handshake must abort promptly on close instead of waiting for connect timeout'
    );
    assert.equal(client['connectAbortController'], null);
    await new Promise((resolve) => setTimeout(resolve, 70));
    assert.equal(
      factoryCalls,
      1,
      'hedge timer must be cancelled on close before launching backup'
    );
  } finally {
    client.close();
    for (const item of held) {
      try {
        item.socket.destroy();
      } catch {
        // ignore
      }
    }
    clearWarmSonioxTtsPoolForTests();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('SonioxTtsWebSocketClient ensures a single shared connection for concurrent prewarm/startStream calls', async () => {
  clearWarmSonioxTtsPoolForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const sockets: WebSocket[] = [];
  const configs: Array<Record<string, unknown>> = [];
  const texts: Array<Record<string, unknown>> = [];
  server.on('upgrade', (req, socket, head) => {
    setTimeout(() => {
      wss.handleUpgrade(req, socket, head, (ws) => {
        sockets.push(ws);
        ws.on('message', (raw) => {
          const text = wsRawDataToUtf8(raw);
          if (!text.startsWith('{')) return;
          const msg = JSON.parse(text) as Record<string, unknown>;
          if (typeof msg.stream_id !== 'string') return;
          if (typeof msg.model === 'string') {
            configs.push(msg);
            return;
          }
          if (typeof msg.text === 'string') {
            texts.push(msg);
            ws.send(
              JSON.stringify({
                stream_id: msg.stream_id,
                audio: Buffer.alloc(4800, 0x12).toString('base64'),
                audio_end: true,
              })
            );
          }
        });
      });
    }, 30);
  });
  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve((server.address() as AddressInfo).port);
    });
  });
  let factoryCalls = 0;
  const client = new SonioxTtsWebSocketClient({
    apiKey: 'sk_test_tts_concurrency',
    isClosed: () => false,
    candidateUrls: [`ws://127.0.0.1:${port}/tts`],
    webSocketFactory: (url, options) => {
      factoryCalls += 1;
      return new WebSocket(url, options);
    },
    connectTimeoutMs: 500,
    hedgeDelayMs: 10,
    pingIntervalMs: 100_000,
    streamIdleTimeoutMs: 5_000,
    logPrefix: '[TestTtsConcurrency]',
  });
  try {
    const results: SonioxTtsStreamResult[] = [];
    client.prewarm();
    client.startStream({
      turnId: 1,
      targetLang: 'th',
      voice: 'Adrian',
      initialText: 'หนึ่ง',
      textEnd: true,
      onAudio: () => {},
      onDone: (result) => results.push(result),
    });
    client.startStream({
      turnId: 2,
      targetLang: 'en',
      voice: 'Puck',
      initialText: 'Two',
      textEnd: true,
      onAudio: () => {},
      onDone: (result) => results.push(result),
    });
    await waitForCondition(
      () => results.length === 2,
      2_000,
      'both concurrent streams complete'
    );
    assert.equal(factoryCalls, 1);
    assert.equal(configs.length, 2);
    assert.equal(texts.length, 2);
    assert.ok(results.every((result) => result.hadError === false));
    assert.ok(results.every((result) => result.receivedAudio === true));
  } finally {
    client.close();
    for (const ws of sockets) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    clearWarmSonioxTtsPoolForTests();
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('SonioxTtsWebSocketClient cleans up single-socket timeout, error, abort, and close-during-open paths', async () => {
  clearWarmSonioxTtsPoolForTests();
  const originalWarn = console.warn;
  const warnings: string[] = [];
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };
  try {
    // 1. Connect timeout on a never-upgraded socket.
    const stalledServer = http.createServer();
    const stalledUpgrades: Array<{ destroy: () => void }> = [];
    stalledServer.on('upgrade', (_req, socket) => {
      stalledUpgrades.push(socket);
    });
    const stalledPort = await new Promise<number>((resolve, reject) => {
      stalledServer.once('error', reject);
      stalledServer.listen(0, '127.0.0.1', () => {
        stalledServer.removeListener('error', reject);
        resolve((stalledServer.address() as AddressInfo).port);
      });
    });
    try {
      const staleUrl = `ws://127.0.0.1:${stalledPort}/tts`;
      let created: WebSocket | null = null;
      const timeoutClient = new SonioxTtsWebSocketClient({
        apiKey: 'sk_test_tts_timeout',
        isClosed: () => false,
        candidateUrls: [staleUrl],
        webSocketFactory: (url, options) => {
          created = new WebSocket(url, options);
          return created;
        },
        connectTimeoutMs: 30,
        hedgeDelayMs: 10,
        pingIntervalMs: 5_000,
        streamIdleTimeoutMs: 5_000,
        logPrefix: '[TestTtsTimeout]',
      });
      const results: SonioxTtsStreamResult[] = [];
      timeoutClient.startStream({
        turnId: 1,
        targetLang: 'th',
        voice: 'Adrian',
        initialText: 'สวัสดี',
        textEnd: true,
        onAudio: () => {},
        onDone: (result) => results.push(result),
      });
      await waitForCondition(
        () => results.length === 1,
        1_000,
        'timeout stream settled'
      );
      assert.equal(results[0]?.hadError, true);
      assert.equal(results[0]?.receivedAudio, false);
      assert.ok(
        warnings.some((line) =>
          line.includes(`Soniox TTS connection timed out (${staleUrl}).`)
        ),
        `expected timeout warning, got ${warnings.join(' | ')}`
      );
      assert.ok(created !== null);
      timeoutClient.close();
    } finally {
      for (const socket of stalledUpgrades) {
        try {
          socket.destroy();
        } catch {
          // ignore
        }
      }
      await new Promise<void>((resolve) =>
        stalledServer.close(() => resolve())
      );
    }

    // 2. Socket error before open rejects and cleans up.
    const errorServer = http.createServer();
    const errorUpgrades: Array<{ destroy: () => void }> = [];
    errorServer.on('upgrade', (_req, socket) => {
      errorUpgrades.push(socket);
    });
    const errorPort = await new Promise<number>((resolve, reject) => {
      errorServer.once('error', reject);
      errorServer.listen(0, '127.0.0.1', () => {
        errorServer.removeListener('error', reject);
        resolve((errorServer.address() as AddressInfo).port);
      });
    });
    try {
      const errorClient = new SonioxTtsWebSocketClient({
        apiKey: 'sk_test_tts_error',
        isClosed: () => false,
        candidateUrls: [`ws://127.0.0.1:${errorPort}/tts`],
        webSocketFactory: (url, options) => {
          const ws = new WebSocket(url, options);
          setImmediate(() => {
            ws.emit('error', new Error('tts-socket-boom'));
          });
          return ws;
        },
        connectTimeoutMs: 500,
        hedgeDelayMs: 10,
        pingIntervalMs: 5_000,
        streamIdleTimeoutMs: 5_000,
        logPrefix: '[TestTtsError]',
      });
      const results: SonioxTtsStreamResult[] = [];
      errorClient.startStream({
        turnId: 2,
        targetLang: 'th',
        voice: 'Adrian',
        initialText: 'สวัสดี',
        textEnd: true,
        onAudio: () => {},
        onDone: (result) => results.push(result),
      });
      await waitForCondition(() => results.length === 1, 1_000, 'error stream settled');
      assert.equal(results[0]?.hadError, true);
      assert.ok(
        warnings.some((line) => line.includes('tts-socket-boom')),
        `expected socket error warning, got ${warnings.join(' | ')}`
      );
      errorClient.close();
    } finally {
      for (const socket of errorUpgrades) {
        try {
          socket.destroy();
        } catch {
          // ignore
        }
      }
      await new Promise<void>((resolve) => errorServer.close(() => resolve()));
    }

    // 3. Winner aborts the losing candidate controller and closes its socket.
    const winnerServer = http.createServer();
    const winnerWss = new WebSocketServer({ noServer: true });
    const winnerSockets: WebSocket[] = [];
    winnerServer.on('upgrade', (req, socket, head) => {
      setTimeout(() => {
        winnerWss.handleUpgrade(req, socket, head, (ws) => {
          winnerSockets.push(ws);
          ws.on('message', (raw) => {
            const text = wsRawDataToUtf8(raw);
            if (!text.startsWith('{')) return;
            const msg = JSON.parse(text) as Record<string, unknown>;
            if (
              typeof msg.stream_id === 'string' &&
              typeof msg.text === 'string'
            ) {
              ws.send(
                JSON.stringify({
                  stream_id: msg.stream_id,
                  audio: Buffer.alloc(4800, 0x44).toString('base64'),
                  audio_end: true,
                })
              );
            }
          });
        });
      }, 30);
    });
    const loserServer = http.createServer();
    const loserUpgrades: Array<{ destroy: () => void }> = [];
    loserServer.on('upgrade', (_req, socket) => {
      loserUpgrades.push(socket);
    });
    const [winnerPort, loserPort] = await Promise.all([
      new Promise<number>((resolve, reject) => {
        winnerServer.once('error', reject);
        winnerServer.listen(0, '127.0.0.1', () => {
          winnerServer.removeListener('error', reject);
          resolve((winnerServer.address() as AddressInfo).port);
        });
      }),
      new Promise<number>((resolve, reject) => {
        loserServer.once('error', reject);
        loserServer.listen(0, '127.0.0.1', () => {
          loserServer.removeListener('error', reject);
          resolve((loserServer.address() as AddressInfo).port);
        });
      }),
    ]);
    try {
      let loserWs: WebSocket | null = null;
      const abortClient = new SonioxTtsWebSocketClient({
        apiKey: 'sk_test_tts_abort_loser',
        isClosed: () => false,
        candidateUrls: [
          `ws://127.0.0.1:${winnerPort}/tts`,
          `ws://127.0.0.1:${loserPort}/tts`,
        ],
        webSocketFactory: (url, options) => {
          const ws = new WebSocket(url, options);
          if (url.includes(`:${loserPort}`)) loserWs = ws;
          return ws;
        },
        connectTimeoutMs: 500,
        hedgeDelayMs: 10,
        pingIntervalMs: 100_000,
        streamIdleTimeoutMs: 5_000,
        logPrefix: '[TestTtsAbortLoser]',
      });
      const results: SonioxTtsStreamResult[] = [];
      abortClient.startStream({
        turnId: 3,
        targetLang: 'th',
        voice: 'Adrian',
        initialText: 'สวัสดี',
        textEnd: true,
        onAudio: () => {},
        onDone: (result) => results.push(result),
      });
      await waitForCondition(
        () => results.length === 1,
        2_000,
        'winner stream completed'
      );
      assert.equal(results[0]?.hadError, false);
      assert.ok(loserWs !== null);
      await waitForCondition(
        () =>
          (loserWs as WebSocket).readyState !== WebSocket.OPEN &&
          (loserWs as WebSocket).readyState !== WebSocket.CONNECTING,
        1_000,
        'losing TTS socket aborted and closed'
      );
      abortClient.close();
    } finally {
      for (const ws of winnerSockets) {
        try {
          ws.terminate();
        } catch {
          // ignore
        }
      }
      for (const socket of loserUpgrades) {
        try {
          socket.destroy();
        } catch {
          // ignore
        }
      }
      winnerWss.close();
      await Promise.all([
        new Promise<void>((resolve) => winnerServer.close(() => resolve())),
        new Promise<void>((resolve) => loserServer.close(() => resolve())),
      ]);
    }

    // 4. Single-candidate open after client.close() rejects with closed-during-open.
    const closeServer = http.createServer();
    const closeHeld: Array<{
      req: http.IncomingMessage;
      socket: import('stream').Duplex;
      head: Buffer;
    }> = [];
    closeServer.on('upgrade', (req, socket, head) => {
      closeHeld.push({
        req,
        socket,
        head,
      });
    });
    const closePort = await new Promise<number>((resolve, reject) => {
      closeServer.once('error', reject);
      closeServer.listen(0, '127.0.0.1', () => {
        closeServer.removeListener('error', reject);
        resolve((closeServer.address() as AddressInfo).port);
      });
    });
    const closeWss = new WebSocketServer({ noServer: true });
    const closeSockets: WebSocket[] = [];
    try {
      const closeClient = new SonioxTtsWebSocketClient({
        apiKey: 'sk_test_tts_close_open',
        isClosed: () => false,
        candidateUrls: [`ws://127.0.0.1:${closePort}/tts`],
        connectTimeoutMs: 500,
        hedgeDelayMs: 10,
        pingIntervalMs: 5_000,
        streamIdleTimeoutMs: 5_000,
        logPrefix: '[TestTtsCloseOpen]',
      });
      closeClient.prewarm();
      await waitForCondition(() => closeHeld.length === 1, 1_000, 'close upgrade held');
      closeClient.close();
      const heldReq = closeHeld[0]!;
      closeWss.handleUpgrade(heldReq.req, heldReq.socket, heldReq.head, (ws) => {
        closeSockets.push(ws);
      });
      await waitForCondition(
        () => warnings.some((line) => line.includes('Session closed while opening Soniox TTS.')),
        1_000,
        'closed-during-open warning'
      );
    } finally {
      for (const ws of closeSockets) {
        try {
          ws.terminate();
        } catch {
          // ignore
        }
      }
      for (const item of closeHeld) {
        try {
          item.socket.destroy();
        } catch {
          // ignore
        }
      }
      closeWss.close();
      await new Promise<void>((resolve) => closeServer.close(() => resolve()));
    }

    // 5. Direct pre-aborted signal rejects before invoking the factory.
    let abortedFactoryCalls = 0;
    const abortedClient = new SonioxTtsWebSocketClient({
      apiKey: 'sk_test_tts_preaborted',
      isClosed: () => false,
      candidateUrls: ['ws://abort.invalid/tts'],
      webSocketFactory: () => {
        abortedFactoryCalls += 1;
        throw new Error('factory should not run');
      },
      connectTimeoutMs: 100,
      hedgeDelayMs: 10,
      pingIntervalMs: 5_000,
      streamIdleTimeoutMs: 5_000,
    });
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      () =>
        (
          abortedClient as unknown as {
            openSingleSocket: (
              url: string,
              signal: AbortSignal
            ) => Promise<unknown>;
          }
        ).openSingleSocket('ws://abort.invalid/tts', ac.signal),
      /Soniox TTS connection aborted\./
    );
    assert.equal(abortedFactoryCalls, 0);
    abortedClient.close();
  } finally {
    console.warn = originalWarn;
    clearWarmSonioxTtsPoolForTests();
  }
});

interface CapturingTtsServer {
  port: number;
  sockets: WebSocket[];
  frames: Array<Record<string, unknown>>;
  close: () => Promise<void>;
}

async function startCapturingTtsServer(options: {
  autoPong?: boolean;
  onFrame?: (
    ws: WebSocket,
    msg: Record<string, unknown>,
    socketIndex: number
  ) => void;
} = {}): Promise<CapturingTtsServer> {
  const server = http.createServer();
  const wss = new WebSocketServer({
    noServer: true,
    ...(options.autoPong === undefined ? {} : { autoPong: options.autoPong }),
  });
  const sockets: WebSocket[] = [];
  const frames: Array<Record<string, unknown>> = [];
  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      sockets.push(ws);
      const socketIndex = sockets.length - 1;
      ws.on('message', (raw, isBinary) => {
        if (isBinary) return;
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        frames.push(msg);
        options.onFrame?.(ws, msg, socketIndex);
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
    sockets,
    frames,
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

test('SonioxTtsWebSocketClient detaches a stale socket after missed pongs', async () => {
  clearWarmSonioxTtsPoolForTests();
  const server = await startCapturingTtsServer({ autoPong: false });
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };
  const client = new SonioxTtsWebSocketClient({
    apiKey: 'sk_test_tts_missed_pongs',
    isClosed: () => false,
    candidateUrls: [`ws://127.0.0.1:${server.port}/tts`],
    connectTimeoutMs: 400,
    hedgeDelayMs: 10,
    pingIntervalMs: 20,
    streamIdleTimeoutMs: 5_000,
    streamMaxTimeoutMs: 5_000,
    logPrefix: '[TestTtsMissedPongs]',
  });
  try {
    client.startStream({
      turnId: 1,
      targetLang: 'th',
      voice: 'Adrian',
      initialText: 'hello',
      textEnd: false,
      onAudio: () => {},
      onDone: () => {},
    });
    await waitForCondition(
      () =>
        warnings.some((line) =>
          line.includes('missed consecutive pongs; detaching stale socket')
        ),
      1_500,
      'missed pong detach warning'
    );
    await waitForCondition(
      () => server.sockets.length >= 1 && server.sockets[0]!.readyState !== WebSocket.OPEN,
      1_000,
      'stale TTS socket closed'
    );
  } finally {
    console.warn = originalWarn;
    client.close();
    await server.close();
    clearWarmSonioxTtsPoolForTests();
  }
});

test('SonioxTtsWebSocketClient enforces idle, rolling max, and absolute max stream timers with cancel frames', async () => {
  clearWarmSonioxTtsPoolForTests();
  const originalWarn = console.warn;
  const warnings: string[] = [];
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };

  // 1. Idle timeout sends cancel and settles hadError.
  const idleServer = await startCapturingTtsServer();
  const idleClient = new SonioxTtsWebSocketClient({
    apiKey: 'sk_test_tts_idle_timer',
    isClosed: () => false,
    candidateUrls: [`ws://127.0.0.1:${idleServer.port}/tts`],
    connectTimeoutMs: 400,
    hedgeDelayMs: 10,
    pingIntervalMs: 100_000,
    streamIdleTimeoutMs: 80,
    streamMaxTimeoutMs: 5_000,
    logPrefix: '[TestTtsIdle]',
  });
  try {
    const results: SonioxTtsStreamResult[] = [];
    idleClient.startStream({
      turnId: 1,
      targetLang: 'th',
      voice: 'Adrian',
      initialText: 'hello',
      textEnd: true,
      onAudio: () => {},
      onDone: (result) => results.push(result),
    });
    await waitForCondition(() => results.length === 1, 1_000, 'idle timeout settle');
    assert.equal(results[0]?.hadError, true);
    assert.equal(results[0]?.receivedAudio, false);
    await waitForCondition(
      () =>
        idleServer.frames.some(
          (msg) => msg.cancel === true && typeof msg.stream_id === 'string'
        ),
      1_000,
      'cancel frame sent on idle timeout'
    );
    assert.ok(
      warnings.some((line) => line.includes('timed out waiting for audio.'))
    );
  } finally {
    idleClient.close();
    await idleServer.close();
  }

  // 2. Rolling max timer is refreshed by appendText.
  const rollingServer = await startCapturingTtsServer();
  const rollingClient = new SonioxTtsWebSocketClient({
    apiKey: 'sk_test_tts_rolling_max',
    isClosed: () => false,
    candidateUrls: [`ws://127.0.0.1:${rollingServer.port}/tts`],
    connectTimeoutMs: 400,
    hedgeDelayMs: 10,
    pingIntervalMs: 100_000,
    streamIdleTimeoutMs: 5_000,
    streamMaxTimeoutMs: 45,
    streamAbsoluteMaxTimeoutMs: 500,
    logPrefix: '[TestTtsRollingMax]',
  });
  try {
    const results: SonioxTtsStreamResult[] = [];
    const startedAt = Date.now();
    rollingClient.startStream({
      turnId: 2,
      targetLang: 'th',
      voice: 'Adrian',
      initialText: 'hello',
      textEnd: false,
      onAudio: () => {},
      onDone: (result) => results.push(result),
    });
    await waitForCondition(
      () => rollingServer.frames.some((msg) => msg.text === 'hello'),
      1_000,
      'rolling initial text sent'
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    rollingClient.appendText(2, ' world');
    await waitForCondition(() => results.length === 1, 1_000, 'rolling max timeout');
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed >= 55, `max timer should reset after appendText, elapsed=${elapsed}`);
    assert.equal(results[0]?.hadError, true);
    await waitForCondition(
      () => rollingServer.frames.some((msg) => msg.cancel === true),
      1_000,
      'rolling cancel frame'
    );
  } finally {
    rollingClient.close();
    await rollingServer.close();
  }

  // 3. Absolute max timer caps repeated appendText refreshes.
  const absoluteServer = await startCapturingTtsServer();
  const absoluteClient = new SonioxTtsWebSocketClient({
    apiKey: 'sk_test_tts_absolute_max',
    isClosed: () => false,
    candidateUrls: [`ws://127.0.0.1:${absoluteServer.port}/tts`],
    connectTimeoutMs: 400,
    hedgeDelayMs: 10,
    pingIntervalMs: 100_000,
    streamIdleTimeoutMs: 5_000,
    streamMaxTimeoutMs: 80,
    streamAbsoluteMaxTimeoutMs: 150,
    logPrefix: '[TestTtsAbsoluteMax]',
  });
  try {
    const results: SonioxTtsStreamResult[] = [];
    const startedAt = Date.now();
    absoluteClient.startStream({
      turnId: 3,
      targetLang: 'th',
      voice: 'Adrian',
      initialText: 'hello',
      textEnd: false,
      onAudio: () => {},
      onDone: (result) => results.push(result),
    });
    await waitForCondition(
      () => absoluteServer.frames.some((msg) => msg.text === 'hello'),
      1_000,
      'absolute initial text sent'
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    absoluteClient.appendText(3, 'a');
    await new Promise((resolve) => setTimeout(resolve, 45));
    absoluteClient.appendText(3, 'b');
    await waitForCondition(() => results.length === 1, 1_000, 'absolute max timeout');
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed >= 120, `absolute ceiling should fire near 150ms, elapsed=${elapsed}`);
    assert.ok(elapsed < 400, `absolute ceiling should not keep sliding, elapsed=${elapsed}`);
    assert.equal(results[0]?.hadError, true);
  } finally {
    absoluteClient.close();
    await absoluteServer.close();
    console.warn = originalWarn;
    clearWarmSonioxTtsPoolForTests();
  }
});

test('SonioxTtsWebSocketClient handles connection-level errors without stream IDs and ignores non-error frames', async () => {
  clearWarmSonioxTtsPoolForTests();
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };
  const server = await startCapturingTtsServer({
    onFrame: (ws, msg) => {
      if (typeof msg.text === 'string' && msg.text.length > 0) {
        ws.send(JSON.stringify({ ignored_without_stream: true }));
        setTimeout(() => {
          if (ws.readyState !== WebSocket.OPEN) return;
          ws.send(
            JSON.stringify({
              error_code: 500,
              error_type: 'internal_error',
              error_message: 'connection exploded',
            })
          );
        }, 15);
      }
    },
  });
  const client = new SonioxTtsWebSocketClient({
    apiKey: 'sk_test_tts_connection_error',
    isClosed: () => false,
    candidateUrls: [`ws://127.0.0.1:${server.port}/tts`],
    connectTimeoutMs: 400,
    hedgeDelayMs: 10,
    pingIntervalMs: 100_000,
    streamIdleTimeoutMs: 5_000,
    streamMaxTimeoutMs: 5_000,
    logPrefix: '[TestTtsConnectionError]',
  });
  try {
    const results: SonioxTtsStreamResult[] = [];
    client.startStream({
      turnId: 1,
      targetLang: 'th',
      voice: 'Adrian',
      initialText: 'hello',
      textEnd: true,
      onAudio: () => {},
      onDone: (result) => results.push(result),
    });
    await waitForCondition(
      () => server.frames.some((msg) => msg.text === 'hello'),
      1_000,
      'initial text frame'
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(results.length, 0, 'non-error frame without stream_id must be ignored');
    await waitForCondition(
      () => results.length === 1,
      1_000,
      'connection-level error settles stream'
    );
    assert.equal(results[0]?.hadError, true);
    assert.equal(results[0]?.receivedAudio, false);
    assert.ok(
      warnings.some((line) => line.includes('connection exploded')),
      `expected connection error warning, got ${warnings.join(' | ')}`
    );
    assert.equal(client['ws'], null);
    assert.equal(server.sockets.length, 1);
  } finally {
    console.warn = originalWarn;
    client.close();
    await server.close();
    clearWarmSonioxTtsPoolForTests();
  }
});

test('SonioxTtsWebSocketClient replays a dropped stream once on a fresh socket and does not replay after audio', async () => {
  clearWarmSonioxTtsPoolForTests();
  const configs: Array<Record<string, unknown>> = [];
  const textFrames: Array<Record<string, unknown>> = [];
  let droppedOnce = false;
  const server = await startCapturingTtsServer({
    onFrame: (ws, msg, socketIndex) => {
      if (typeof msg.model === 'string') {
        configs.push(msg);
        return;
      }
      if (typeof msg.text === 'string' && msg.text.length > 0) {
        textFrames.push(msg);
        if (socketIndex === 0 && !droppedOnce) {
          droppedOnce = true;
          setTimeout(() => ws.terminate(), 10);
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
    },
  });
  let reconnects = 0;
  const client = new SonioxTtsWebSocketClient({
    apiKey: 'sk_test_tts_drop_replay',
    isClosed: () => false,
    candidateUrls: [`ws://127.0.0.1:${server.port}/tts`],
    connectTimeoutMs: 400,
    hedgeDelayMs: 10,
    pingIntervalMs: 100_000,
    streamIdleTimeoutMs: 5_000,
    streamMaxTimeoutMs: 5_000,
    onReconnect: () => {
      reconnects += 1;
    },
    logPrefix: '[TestTtsDropReplay]',
  });
  try {
    const results: SonioxTtsStreamResult[] = [];
    client.startStream({
      turnId: 1,
      targetLang: 'th',
      voice: 'Adrian',
      initialText: 'hello drop',
      textEnd: true,
      onAudio: () => {},
      onDone: (result) => results.push(result),
    });
    await waitForCondition(() => results.length === 1, 2_000, 'drop replay completes');
    assert.equal(results[0]?.hadError, false);
    assert.equal(results[0]?.receivedAudio, true);
    assert.equal(reconnects, 1);
    assert.equal(configs.length, 2);
    assert.notEqual(configs[0]?.stream_id, configs[1]?.stream_id);
    assert.equal(textFrames.length, 2);
    assert.equal(textFrames[1]?.text, 'hello drop');
    assert.equal(textFrames[1]?.text_end, true);
  } finally {
    client.close();
    await server.close();
  }

  // After audio was received the drop cannot be replayed and settles hadError.
  const noReplayConfigs: Array<Record<string, unknown>> = [];
  const noReplayServer = await startCapturingTtsServer({
    onFrame: (ws, msg, socketIndex) => {
      if (typeof msg.model === 'string') {
        noReplayConfigs.push(msg);
        return;
      }
      if (typeof msg.text === 'string' && msg.text.length > 0) {
        ws.send(
          JSON.stringify({
            stream_id: msg.stream_id,
            audio: Buffer.alloc(4800, 0x32).toString('base64'),
          })
        );
        if (socketIndex === 0) {
          setTimeout(() => ws.terminate(), 15);
        }
      }
    },
  });
  const noReplayClient = new SonioxTtsWebSocketClient({
    apiKey: 'sk_test_tts_drop_no_replay',
    isClosed: () => false,
    candidateUrls: [`ws://127.0.0.1:${noReplayServer.port}/tts`],
    connectTimeoutMs: 400,
    hedgeDelayMs: 10,
    pingIntervalMs: 100_000,
    streamIdleTimeoutMs: 5_000,
    streamMaxTimeoutMs: 5_000,
    logPrefix: '[TestTtsDropNoReplay]',
  });
  try {
    const results: SonioxTtsStreamResult[] = [];
    noReplayClient.startStream({
      turnId: 2,
      targetLang: 'th',
      voice: 'Adrian',
      initialText: 'has audio',
      textEnd: true,
      onAudio: () => {},
      onDone: (result) => results.push(result),
    });
    await waitForCondition(() => results.length === 1, 1_500, 'no replay settles');
    assert.equal(results[0]?.hadError, true);
    assert.equal(results[0]?.receivedAudio, true);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(noReplayConfigs.length, 1);
    assert.equal(noReplayServer.sockets.length, 1);
  } finally {
    noReplayClient.close();
    await noReplayServer.close();
    clearWarmSonioxTtsPoolForTests();
  }
});

test('SonioxTtsWebSocketClient request_timeout retry eligibility covers textEnded, audio, empty text, and type/code variants', async () => {
  clearWarmSonioxTtsPoolForTests();

  // 1. textEnded=false is not eligible for request_timeout retry.
  {
    const configs: Array<Record<string, unknown>> = [];
    const server = await startCapturingTtsServer({
      onFrame: (ws, msg) => {
        if (typeof msg.model === 'string') {
          configs.push(msg);
          return;
        }
        if (msg.text === 'no-end') {
          ws.send(
            JSON.stringify({
              stream_id: msg.stream_id,
              error_code: 408,
              error_type: 'request_timeout',
              error_message: 'timeout',
            })
          );
        }
      },
    });
    const client = new SonioxTtsWebSocketClient({
      apiKey: 'sk_test_tts_timeout_not_ended',
      isClosed: () => false,
      candidateUrls: [`ws://127.0.0.1:${server.port}/tts`],
      connectTimeoutMs: 400,
      hedgeDelayMs: 10,
      pingIntervalMs: 100_000,
      streamIdleTimeoutMs: 5_000,
      logPrefix: '[TestTtsTimeoutNotEnded]',
    });
    try {
      const results: SonioxTtsStreamResult[] = [];
      client.startStream({
        turnId: 1,
        targetLang: 'th',
        voice: 'Adrian',
        initialText: 'no-end',
        textEnd: false,
        onAudio: () => {},
        onDone: (result) => results.push(result),
      });
      await waitForCondition(() => results.length === 1, 1_500, 'no-end settles');
      assert.equal(results[0]?.hadError, true);
      assert.equal(results[0]?.receivedAudio, false);
      assert.equal(configs.length, 1);
    } finally {
      client.close();
      await server.close();
    }
  }

  // 2. receivedAudio=true is not eligible for request_timeout retry.
  {
    const configs: Array<Record<string, unknown>> = [];
    const server = await startCapturingTtsServer({
      onFrame: (ws, msg) => {
        if (typeof msg.model === 'string') {
          configs.push(msg);
          return;
        }
        if (msg.text === 'with-audio') {
          ws.send(
            JSON.stringify({
              stream_id: msg.stream_id,
              audio: Buffer.alloc(4800, 0x33).toString('base64'),
            })
          );
          ws.send(
            JSON.stringify({
              stream_id: msg.stream_id,
              error_code: 408,
              error_type: 'request_timeout',
              error_message: 'timeout after audio',
            })
          );
        }
      },
    });
    const client = new SonioxTtsWebSocketClient({
      apiKey: 'sk_test_tts_timeout_after_audio',
      isClosed: () => false,
      candidateUrls: [`ws://127.0.0.1:${server.port}/tts`],
      connectTimeoutMs: 400,
      hedgeDelayMs: 10,
      pingIntervalMs: 100_000,
      streamIdleTimeoutMs: 5_000,
      logPrefix: '[TestTtsTimeoutAudio]',
    });
    try {
      const results: SonioxTtsStreamResult[] = [];
      client.startStream({
        turnId: 2,
        targetLang: 'th',
        voice: 'Adrian',
        initialText: 'with-audio',
        textEnd: true,
        onAudio: () => {},
        onDone: (result) => results.push(result),
      });
      await waitForCondition(() => results.length === 1, 1_500, 'audio timeout settles');
      assert.equal(results[0]?.hadError, true);
      assert.equal(results[0]?.receivedAudio, true);
      assert.equal(configs.length, 1);
    } finally {
      client.close();
      await server.close();
    }
  }

  // 3. Whitespace-only accumulatedText is not eligible for retry.
  {
    const configs: Array<Record<string, unknown>> = [];
    const server = await startCapturingTtsServer({
      onFrame: (ws, msg) => {
        if (typeof msg.model === 'string') {
          configs.push(msg);
          return;
        }
        if (typeof msg.text === 'string') {
          ws.send(
            JSON.stringify({
              stream_id: msg.stream_id,
              error_code: 408,
              error_type: 'request_timeout',
            })
          );
        }
      },
    });
    const client = new SonioxTtsWebSocketClient({
      apiKey: 'sk_test_tts_timeout_whitespace',
      isClosed: () => false,
      candidateUrls: [`ws://127.0.0.1:${server.port}/tts`],
      connectTimeoutMs: 400,
      hedgeDelayMs: 10,
      pingIntervalMs: 100_000,
      streamIdleTimeoutMs: 5_000,
      logPrefix: '[TestTtsTimeoutWhitespace]',
    });
    try {
      const results: SonioxTtsStreamResult[] = [];
      client.startStream({
        turnId: 3,
        targetLang: 'th',
        voice: 'Adrian',
        initialText: '   ',
        textEnd: true,
        onAudio: () => {},
        onDone: (result) => results.push(result),
      });
      await waitForCondition(() => results.length === 1, 1_500, 'whitespace settles');
      assert.equal(results[0]?.hadError, true);
      assert.equal(results[0]?.receivedAudio, false);
      assert.equal(configs.length, 1);
    } finally {
      client.close();
      await server.close();
    }
  }

  // 4. error_type-only and error_code-408-only both trigger one fresh retry.
  for (const timeoutError of [
    { error_type: 'request_timeout', error_message: 'Request timeout' },
    { error_code: 408 },
  ]) {
    const configs: Array<Record<string, unknown>> = [];
    const server = await startCapturingTtsServer({
      onFrame: (ws, msg, socketIndex) => {
        if (typeof msg.model === 'string') {
          configs.push(msg);
          return;
        }
        if (typeof msg.text === 'string' && msg.text.length > 0) {
          if (socketIndex === 0) {
            ws.send(
              JSON.stringify({
                stream_id: msg.stream_id,
                ...timeoutError,
              })
            );
            return;
          }
          ws.send(
            JSON.stringify({
              stream_id: msg.stream_id,
              audio: Buffer.alloc(4800, 0x35).toString('base64'),
              audio_end: true,
            })
          );
        }
      },
    });
    const client = new SonioxTtsWebSocketClient({
      apiKey: 'sk_test_tts_timeout_variant_retry',
      isClosed: () => false,
      candidateUrls: [`ws://127.0.0.1:${server.port}/tts`],
      connectTimeoutMs: 400,
      hedgeDelayMs: 10,
      pingIntervalMs: 100_000,
      streamIdleTimeoutMs: 5_000,
      logPrefix: '[TestTtsTimeoutVariantRetry]',
    });
    try {
      const results: SonioxTtsStreamResult[] = [];
      client.startStream({
        turnId: 4,
        targetLang: 'th',
        voice: 'Adrian',
        initialText: 'retry me',
        textEnd: true,
        onAudio: () => {},
        onDone: (result) => results.push(result),
      });
      await waitForCondition(() => results.length === 1, 2_000, 'timeout variant retry');
      assert.equal(results[0]?.hadError, false);
      assert.equal(results[0]?.receivedAudio, true);
      assert.equal(configs.length, 2);
      assert.notEqual(configs[0]?.stream_id, configs[1]?.stream_id);
    } finally {
      client.close();
      await server.close();
    }
  }
  clearWarmSonioxTtsPoolForTests();
});

test('SonioxTtsWebSocketClient cancelAll and close cancel active streams with cancel frames only after config is sent', async () => {
  clearWarmSonioxTtsPoolForTests();
  const server = await startCapturingTtsServer();
  const client = new SonioxTtsWebSocketClient({
    apiKey: 'sk_test_tts_cancel_all',
    isClosed: () => false,
    candidateUrls: [`ws://127.0.0.1:${server.port}/tts`],
    connectTimeoutMs: 400,
    hedgeDelayMs: 10,
    pingIntervalMs: 100_000,
    streamIdleTimeoutMs: 5_000,
    logPrefix: '[TestTtsCancelAll]',
  });
  try {
    const results: SonioxTtsStreamResult[] = [];
    client.startStream({
      turnId: 1,
      targetLang: 'th',
      voice: 'Adrian',
      initialText: 'one',
      textEnd: true,
      onAudio: () => {},
      onDone: (result) => results.push(result),
    });
    client.startStream({
      turnId: 2,
      targetLang: 'en',
      voice: 'Puck',
      initialText: 'two',
      textEnd: true,
      onAudio: () => {},
      onDone: (result) => results.push(result),
    });
    await waitForCondition(
      () => server.frames.filter((msg) => typeof msg.model === 'string').length >= 2,
      1_000,
      'two configs sent'
    );
    client.cancelTurn(999);
    client.cancelAll();
    assert.equal(results.length, 2);
    assert.ok(results.every((result) => result.hadError === false));
    assert.ok(results.every((result) => result.receivedAudio === false));
    await waitForCondition(
      () => server.frames.filter((msg) => msg.cancel === true).length >= 2,
      1_000,
      'two cancel frames sent'
    );
    const configIds = server.frames
      .filter((msg) => typeof msg.model === 'string')
      .map((msg) => msg.stream_id);
    const cancelIds = server.frames
      .filter((msg) => msg.cancel === true)
      .map((msg) => msg.stream_id);
    assert.deepEqual(
      cancelIds.sort((a, b) => String(a).localeCompare(String(b))),
      configIds.sort((a, b) => String(a).localeCompare(String(b)))
    );
  } finally {
    client.close();
    await server.close();
  }

  const closeServer = await startCapturingTtsServer();
  const closeClient = new SonioxTtsWebSocketClient({
    apiKey: 'sk_test_tts_close_active',
    isClosed: () => false,
    candidateUrls: [`ws://127.0.0.1:${closeServer.port}/tts`],
    connectTimeoutMs: 400,
    hedgeDelayMs: 10,
    pingIntervalMs: 100_000,
    streamIdleTimeoutMs: 5_000,
    logPrefix: '[TestTtsCloseActive]',
  });
  try {
    const results: SonioxTtsStreamResult[] = [];
    closeClient.startStream({
      turnId: 3,
      targetLang: 'th',
      voice: 'Adrian',
      initialText: 'active',
      textEnd: false,
      onAudio: () => {},
      onDone: (result) => results.push(result),
    });
    await waitForCondition(
      () => closeServer.frames.some((msg) => msg.text === 'active'),
      1_000,
      'active config/text sent'
    );
    closeClient.close();
    closeClient.close();
    assert.equal(closeClient['closed'], true);
    assert.equal(results.length, 1);
    assert.equal(results[0]?.hadError, false);
    assert.equal(results[0]?.receivedAudio, false);
    await waitForCondition(
      () => closeServer.frames.some((msg) => msg.cancel === true),
      1_000,
      'close cancel frame sent'
    );
    closeClient.startStream({
      turnId: 4,
      targetLang: 'th',
      voice: 'Adrian',
      initialText: 'after close',
      textEnd: true,
      onAudio: () => {},
      onDone: (result) => results.push(result),
    });
    assert.equal(results.length, 1, 'refusal onDone must be deferred past startStream');
    assert.equal(closeClient['streamsById'].size, 0);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(results.length, 2);
    assert.equal(results[1]?.hadError, true);
    assert.equal(results[1]?.receivedAudio, false);
  } finally {
    closeClient.close();
    await closeServer.close();
    clearWarmSonioxTtsPoolForTests();
  }
});

test('SonioxTtsWebSocketClient request_timeout retry detaches the dirty socket even with another active stream', async () => {
  clearWarmSonioxTtsPoolForTests();
  const configs: Array<{ socketIndex: number; streamId: string }> = [];
  const server = await startCapturingTtsServer({
    onFrame: (ws, msg, socketIndex) => {
      if (typeof msg.model === 'string') {
        configs.push({
          socketIndex,
          streamId: String(msg.stream_id),
        });
        return;
      }
      if (msg.text === 'retry-me') {
        if (socketIndex === 0) {
          ws.send(
            JSON.stringify({
              stream_id: msg.stream_id,
              error_code: 408,
              error_type: 'request_timeout',
              error_message: 'timeout',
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
    },
  });
  let reconnects = 0;
  const client = new SonioxTtsWebSocketClient({
    apiKey: 'sk_test_tts_retry_fresh_socket',
    isClosed: () => false,
    candidateUrls: [`ws://127.0.0.1:${server.port}/tts`],
    connectTimeoutMs: 400,
    hedgeDelayMs: 10,
    pingIntervalMs: 100_000,
    streamIdleTimeoutMs: 5_000,
    onReconnect: () => {
      reconnects += 1;
    },
    logPrefix: '[TestTtsRetryFreshSocket]',
  });
  try {
    const retryResults: SonioxTtsStreamResult[] = [];
    client.startStream({
      turnId: 1,
      targetLang: 'th',
      voice: 'Adrian',
      initialText: 'retry-me',
      textEnd: true,
      onAudio: () => {},
      onDone: (result) => retryResults.push(result),
    });
    client.startStream({
      turnId: 2,
      targetLang: 'en',
      voice: 'Puck',
      initialText: 'stay',
      textEnd: false,
      onAudio: () => {},
      onDone: () => {},
    });
    await waitForCondition(
      () =>
        configs.filter((entry) => entry.socketIndex === 0).length === 2 &&
        server.frames.some((msg) => msg.text === 'stay'),
      1_000,
      'both initial streams on socket 0'
    );
    await waitForCondition(
      () => retryResults.length === 1,
      2_000,
      'retry stream completes on fresh socket'
    );
    assert.equal(retryResults[0]?.hadError, false);
    assert.equal(retryResults[0]?.receivedAudio, true);
    assert.equal(server.sockets.length, 2, 'retry must open a genuinely fresh socket');
    assert.equal(reconnects, 1);
    assert.equal(
      configs.filter((entry) => entry.socketIndex === 0).length,
      2,
      'retry must not flush onto the same dirty socket'
    );
    assert.ok(
      configs.some((entry) => entry.socketIndex === 1),
      'retry config must be sent on the fresh socket'
    );
    await waitForCondition(
      () => server.sockets[0]?.readyState !== WebSocket.OPEN,
      1_000,
      'old dirty socket closed'
    );
  } finally {
    client.close();
    await server.close();
    clearWarmSonioxTtsPoolForTests();
  }
});

test('SonioxTtsWebSocketClient enforces max 5 streams, replaces duplicate turns, and handles append/finish boundaries', async () => {
  clearWarmSonioxTtsPoolForTests();
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };
  const server = await startCapturingTtsServer();
  const client = new SonioxTtsWebSocketClient({
    apiKey: 'sk_test_tts_limits',
    isClosed: () => false,
    candidateUrls: [`ws://127.0.0.1:${server.port}/tts`],
    connectTimeoutMs: 400,
    hedgeDelayMs: 10,
    pingIntervalMs: 100_000,
    streamIdleTimeoutMs: 10_000,
    logPrefix: '[TestTtsLimits]',
  });
  try {
    const results: Array<{ turn: number; result: SonioxTtsStreamResult }> = [];
    const pushDone = (turn: number) => (result: SonioxTtsStreamResult) => {
      results.push({ turn, result });
    };
    client.startStream({
      turnId: 1,
      targetLang: 'th',
      voice: 'Adrian',
      initialText: 'one',
      textEnd: false,
      onAudio: () => {},
      onDone: pushDone(1),
    });
    await waitForCondition(
      () => server.frames.filter((msg) => typeof msg.model === 'string').length >= 1,
      1_000,
      'first config'
    );
    for (let turn = 2; turn <= 5; turn++) {
      client.startStream({
        turnId: turn,
        targetLang: turn % 2 === 0 ? 'en' : 'th',
        voice: turn % 2 === 0 ? 'Puck' : 'Adrian',
        initialText: `text-${turn}`,
        textEnd: false,
        onAudio: () => {},
        onDone: pushDone(turn),
      });
    }
    await waitForCondition(
      () => server.frames.filter((msg) => typeof msg.model === 'string').length >= 5,
      1_000,
      'five configs'
    );
    client.startStream({
      turnId: 6,
      targetLang: 'th',
      voice: 'Adrian',
      initialText: 'six',
      textEnd: true,
      onAudio: () => {},
      onDone: pushDone(6),
    });
    assert.equal(results.length, 0, 'busy refusal onDone must be deferred');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(results.length, 1);
    assert.equal(results[0]?.turn, 6);
    assert.equal(results[0]?.result.hadError, true);
    assert.equal(results[0]?.result.receivedAudio, false);
    assert.equal(client['streamsById'].size, 5);
    assert.ok(
      warnings.some((line) => line.includes('TTS max concurrent streams (5) reached'))
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(
      server.frames.filter((msg) => typeof msg.model === 'string').length,
      5
    );

    const configs = server.frames.filter((msg) => typeof msg.model === 'string');
    const oldTurn3Id = configs[2]?.stream_id;
    assert.equal(typeof oldTurn3Id, 'string');
    client.startStream({
      turnId: 3,
      targetLang: 'th',
      voice: 'Adrian',
      initialText: 'three-replaced',
      textEnd: false,
      onAudio: () => {},
      onDone: pushDone(3),
    });
    await waitForCondition(
      () =>
        server.frames.filter((msg) => msg.cancel === true).length >= 1 &&
        server.frames.filter((msg) => typeof msg.model === 'string').length >= 6,
      1_000,
      'duplicate turn cancels old and opens new'
    );
    const cancelForOld = server.frames.find(
      (msg) => msg.cancel === true && msg.stream_id === oldTurn3Id
    );
    assert.ok(cancelForOld);
    const replacedConfig = server.frames
      .filter((msg) => typeof msg.model === 'string')[5]!;
    assert.notEqual(replacedConfig.stream_id, oldTurn3Id);
    const cancelResult = results.find((entry) => entry.turn === 3);
    assert.equal(cancelResult?.result.hadError, false);
    assert.equal(
      warnings.filter((line) => line.includes('TTS max concurrent streams (5) reached'))
        .length,
      1
    );

    // appendText/finishText boundaries on a fresh client.
    const boundaryServer = await startCapturingTtsServer();
    const boundaryClient = new SonioxTtsWebSocketClient({
      apiKey: 'sk_test_tts_append_finish',
      isClosed: () => false,
      candidateUrls: [`ws://127.0.0.1:${boundaryServer.port}/tts`],
      connectTimeoutMs: 400,
      hedgeDelayMs: 10,
      pingIntervalMs: 100_000,
      streamIdleTimeoutMs: 10_000,
      logPrefix: '[TestTtsAppendFinish]',
    });
    try {
      boundaryClient.startStream({
        turnId: 1,
        targetLang: 'th',
        voice: 'Adrian',
        initialText: 'A',
        textEnd: false,
        onAudio: () => {},
        onDone: () => {},
      });
      await waitForCondition(
        () => boundaryServer.frames.some((msg) => msg.text === 'A'),
        1_000,
        'initial A'
      );
      const stream1Id = boundaryServer.frames.find(
        (msg) => typeof msg.model === 'string'
      )?.stream_id;
      boundaryClient.appendText(1, '');
      boundaryClient.appendText(999, 'ignored');
      boundaryClient.finishText(999);
      boundaryClient.appendText(1, 'B');
      await waitForCondition(
        () => boundaryServer.frames.some((msg) => msg.text === 'B'),
        1_000,
        'append B'
      );
      boundaryClient.finishText(1);
      await waitForCondition(
        () =>
          boundaryServer.frames.some(
            (msg) => msg.stream_id === stream1Id && msg.text_end === true
          ),
        1_000,
        'finish text end'
      );
      boundaryClient.appendText(1, 'C');
      boundaryClient.finishText(1);
      await new Promise((resolve) => setTimeout(resolve, 30));
      const turn1Texts = boundaryServer.frames.filter(
        (msg) => msg.stream_id === stream1Id && typeof msg.text === 'string'
      );
      assert.deepEqual(
        turn1Texts.map((msg) => ({ text: msg.text, text_end: msg.text_end })),
        [
          { text: 'A', text_end: false },
          { text: 'B', text_end: false },
          { text: '', text_end: true },
        ]
      );

      // textEnd:true startStream ignores later appendText and finishText.
      boundaryClient.startStream({
        turnId: 2,
        targetLang: 'th',
        voice: 'Adrian',
        initialText: 'Done',
        textEnd: true,
        onAudio: () => {},
        onDone: () => {},
      });
      await waitForCondition(
        () => boundaryServer.frames.some((msg) => msg.text === 'Done'),
        1_000,
        'initial Done'
      );
      const stream2Config = boundaryServer.frames
        .filter((msg) => typeof msg.model === 'string')
        .find((msg) => msg.stream_id !== stream1Id);
      assert.ok(stream2Config);
      boundaryClient.appendText(2, 'ignored');
      boundaryClient.finishText(2);
      await new Promise((resolve) => setTimeout(resolve, 30));
      const turn2Texts = boundaryServer.frames.filter(
        (msg) => msg.stream_id === stream2Config.stream_id && typeof msg.text === 'string'
      );
      assert.deepEqual(
        turn2Texts.map((msg) => ({ text: msg.text, text_end: msg.text_end })),
        [{ text: 'Done', text_end: true }]
      );
    } finally {
      boundaryClient.close();
      await boundaryServer.close();
    }
  } finally {
    console.warn = originalWarn;
    client.close();
    await server.close();
    clearWarmSonioxTtsPoolForTests();
  }
});

test('synthesizeSonioxTtsWavBase64 validates inputs, cleans up throws/aborts/timeouts, and handles empty audio branches', async () => {
  let factoryCalls = 0;
  const base = {
    apiKey: 'sx_key',
    voice: 'voice_th',
    targetLang: 'th' as const,
    text: 'ทดสอบ',
  };
  for (const apiKey of ['', '   ', 'unused', 'UNUSED']) {
    await assert.rejects(
      () =>
        synthesizeSonioxTtsWavBase64({
          ...base,
          apiKey,
          clientFactory: () => {
            factoryCalls += 1;
            throw new Error('should not construct');
          },
        }),
      /Soniox API key is required for cloned-voice TTS\./
    );
  }
  assert.equal(factoryCalls, 0);
  await assert.rejects(
    () => synthesizeSonioxTtsWavBase64({ ...base, voice: '   ' }),
    /Soniox voice id is required\./
  );
  await assert.rejects(
    () => synthesizeSonioxTtsWavBase64({ ...base, text: '  ' }),
    /Text is required for Soniox TTS synthesis\./
  );
  const preAborted = new AbortController();
  preAborted.abort(new Error('pre-stop'));
  await assert.rejects(
    () =>
      synthesizeSonioxTtsWavBase64({
        ...base,
        signal: preAborted.signal,
        clientFactory: () => {
          factoryCalls += 1;
          throw new Error('should not construct');
        },
      }),
    /Soniox TTS synthesis aborted\./
  );
  assert.equal(factoryCalls, 0);

  // clientFactory Error/string throws propagate without wrapping Error instances.
  await assert.rejects(
    () =>
      synthesizeSonioxTtsWavBase64({
        ...base,
        clientFactory: () => {
          throw new Error('factory boom');
        },
      }),
    /factory boom/
  );
  await assert.rejects(
    () =>
      synthesizeSonioxTtsWavBase64({
        ...base,
        clientFactory: () => {
          throw 'factory string';
        },
      }),
    /factory string/
  );

  // startStream throw closes client, does not cancelTurn, and aborts synchronously when
  // the signal becomes aborted inside clientFactory.
  let closeCalls = 0;
  let cancelCalls = 0;
  await assert.rejects(
    () =>
      synthesizeSonioxTtsWavBase64({
        ...base,
        clientFactory: () => ({
          startStream: () => {
            throw new Error('start boom');
          },
          close: () => {
            closeCalls += 1;
          },
          cancelTurn: () => {
            cancelCalls += 1;
          },
        }),
      }),
    /start boom/
  );
  assert.equal(closeCalls, 1);
  assert.equal(cancelCalls, 0);

  let insideAbortStarted = 0;
  let insideAbortClose = 0;
  let insideAbortCancel = 0;
  const insideAc = new AbortController();
  await assert.rejects(
    () =>
      synthesizeSonioxTtsWavBase64({
        ...base,
        signal: insideAc.signal,
        clientFactory: () => {
          insideAc.abort(new Error('inside-factory-stop'));
          return {
            startStream: () => {
              insideAbortStarted += 1;
            },
            close: () => {
              insideAbortClose += 1;
            },
            cancelTurn: () => {
              insideAbortCancel += 1;
            },
          };
        },
      }),
    /Soniox TTS synthesis aborted\./
  );
  assert.equal(insideAbortStarted, 0);
  assert.equal(insideAbortClose, 1);
  assert.equal(insideAbortCancel, 0);

  // Success with throwing close still resolves, and removes abort listener.
  let throwCloseCalls = 0;
  const successAc = new AbortController();
  const oddAudio = Buffer.from([0x7f]).toString('base64');
  const oddWavBase64 = await synthesizeSonioxTtsWavBase64({
    ...base,
    signal: successAc.signal,
    clientFactory: () => ({
      startStream: (params) => {
        params.onAudio('');
        params.onAudio(42 as unknown as string);
        params.onAudio('!!!!');
        params.onAudio(oddAudio);
        params.onDone({ hadError: false, receivedAudio: true });
      },
      close: () => {
        throwCloseCalls += 1;
        throw new Error('close boom');
      },
    }),
  });
  assert.equal(throwCloseCalls, 1);
  assert.equal(getEventListeners(successAc.signal, 'abort').length, 0);
  const oddWav = Buffer.from(oddWavBase64, 'base64');
  assert.equal(oddWav.length, 44);
  assert.equal(oddWav.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(oddWav.readUInt32LE(24), 24_000);
  assert.equal(oddWav.readUInt32LE(40), 0);

  // All-empty audio -> no audio error; close called.
  let emptyClose = 0;
  await assert.rejects(
    () =>
      synthesizeSonioxTtsWavBase64({
        ...base,
        clientFactory: () => ({
          startStream: (params) => {
            params.onAudio('');
            params.onAudio('!!!!');
            params.onDone({ hadError: false, receivedAudio: true });
          },
          close: () => {
            emptyClose += 1;
          },
        }),
      }),
    /Soniox TTS synthesis returned no audio\./
  );
  assert.equal(emptyClose, 1);

  // Abort during stream cancels turn, removes listener, and reports fixed abort message.
  const streamAc = new AbortController();
  let abortClose = 0;
  let abortCancel = 0;
  let abortStart!: () => void;
  const abortStarted = new Promise<void>((resolve) => {
    abortStart = resolve;
  });
  const abortPending = synthesizeSonioxTtsWavBase64({
    ...base,
    signal: streamAc.signal,
    clientFactory: () => ({
      startStream: () => {
        abortStart();
      },
      close: () => {
        abortClose += 1;
      },
      cancelTurn: () => {
        abortCancel += 1;
      },
    }),
  });
  await abortStarted;
  assert.equal(getEventListeners(streamAc.signal, 'abort').length, 1);
  streamAc.abort(new Error('user-stop'));
  await assert.rejects(() => abortPending, {
    message: 'Soniox TTS synthesis aborted.',
  });
  assert.equal(abortClose, 1);
  assert.equal(abortCancel, 1);
  assert.equal(getEventListeners(streamAc.signal, 'abort').length, 0);

  // Timeout cancels turn, closes client, and removes external abort listener.
  const timeoutAc = new AbortController();
  let timeoutClose = 0;
  let timeoutCancel = 0;
  await assert.rejects(
    () =>
      synthesizeSonioxTtsWavBase64({
        ...base,
        timeoutMs: 25,
        signal: timeoutAc.signal,
        clientFactory: () => ({
          startStream: () => {},
          close: () => {
            timeoutClose += 1;
          },
          cancelTurn: () => {
            timeoutCancel += 1;
          },
        }),
      }),
    { message: 'Soniox TTS synthesis timed out after 25ms.' }
  );
  assert.equal(timeoutClose, 1);
  assert.equal(timeoutCancel, 1);
  assert.equal(getEventListeners(timeoutAc.signal, 'abort').length, 0);
});
