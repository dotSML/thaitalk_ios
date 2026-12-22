import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import type { AddressInfo } from 'net';
import { WebSocket, WebSocketServer } from 'ws';
import {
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
