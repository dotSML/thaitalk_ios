import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import type { AddressInfo } from 'net';
import { WebSocket, WebSocketServer } from 'ws';
import { buildSonioxLiveStartConfig } from './shared/utils/sonioxLiveLogic.ts';
import { SonioxSttSession } from './sonioxSttSession.ts';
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

test('SonioxSttSession sends agent_text and preserves reconnect_token/last_request across memory refresh recycle', async () => {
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

    assert.equal(startPayloads.length, 1);
    assert.equal(startPayloads[0]?.reconnect_token, undefined);
    assert.equal(startPayloads[0]?.enable_agent_text_input, true);
    assert.equal(startPayloads[0]?.enable_reconnect, true);

    session.scheduleMemoryRefresh();
    await waitForCondition(
      () => sockets.length >= 2 && startPayloads.length >= 2,
      2_000,
      'memory refresh recycled socket'
    );
    const recycled = startPayloads[1]!;
    assert.equal(recycled.reconnect_token, 'reconnect-token-123');
    assert.deepEqual(recycled.last_request, { request_id: 42, offset: 7 });
    assert.equal(recycled.enable_agent_text_input, true);
    assert.equal(recycled.enable_reconnect, true);
    assert.equal(recycled.model, 'stt-rt-v6');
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
