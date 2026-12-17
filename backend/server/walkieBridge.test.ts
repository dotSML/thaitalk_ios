import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import test from 'node:test';
import express from 'express';
import { WebSocket } from 'ws';
import { wsRawDataToUtf8 } from './httpSecurity.ts';
import { createWalkieHub } from './walkieBridge.ts';
import { WalkieStore } from './walkieStore.ts';

async function withWalkieServer(
  run: (ctx: { baseUrl: string; wsUrl: string; store: WalkieStore }) => Promise<void>
): Promise<void> {
  const store = new WalkieStore(':memory:');
  const hub = createWalkieHub(store);
  const app = express();
  app.use(express.json({ limit: '512kb' }));
  hub.registerRoutes(app);

  const server = http.createServer(app);
  server.on('upgrade', (req, socket, head) => {
    if (!hub.handleUpgrade(req, socket, head)) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
    }
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    hub.close();
    store.close();
    server.close();
    throw new Error('Failed to bind ephemeral port.');
  }

  try {
    await run({
      baseUrl: `http://127.0.0.1:${address.port}`,
      wsUrl: `ws://127.0.0.1:${address.port}`,
      store,
    });
  } finally {
    hub.close();
    store.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('Walkie REST + /ws/walkie supports host auth, partner QR join without global token, and real-time broadcast', async () => {
  const prevToken = process.env.KHUU_API_TOKEN;
  process.env.KHUU_API_TOKEN = 'super-secret-khuu-token';
  try {
    await withWalkieServer(async ({ baseUrl, wsUrl }) => {
      // Creating a room without KHUU_API_TOKEN is rejected
      const unauthCreate = await fetch(`${baseUrl}/api/walkie/rooms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ displayName: 'Alex' }),
      });
      assert.equal(unauthCreate.status, 401);

      // Host creates room with Bearer token
      const createRes = await fetch(`${baseUrl}/api/walkie/rooms`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer super-secret-khuu-token',
        },
        body: JSON.stringify({
          deviceId: 'dev_host123456',
          displayName: 'Alex',
          lang: 'en',
        }),
      });
      assert.equal(createRes.status, 201);
      const created = (await createRes.json()) as {
        room: { roomCode: string };
        slot: string;
        memberToken: string;
      };
      assert.equal(created.slot, 'creator');

      // Connecting without a valid ?room= query is rejected at upgrade time.
      const parsedBase = new URL(baseUrl);
      const rawUpgradeResponse = await new Promise<string>((resolve, reject) => {
        const socket = net.connect(Number(parsedBase.port), parsedBase.hostname, () => {
          socket.write(
            `GET /ws/walkie HTTP/1.1\r\nHost: ${parsedBase.host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nX-Walkie-Token: ${created.memberToken}\r\n\r\n`
          );
        });
        let data = '';
        socket.setEncoding('utf8');
        socket.on('data', (chunk) => {
          data += chunk;
        });
        socket.on('close', () => resolve(data));
        socket.on('error', reject);
      });
      assert.match(rawUpgradeResponse, /^HTTP\/1\.1 400/);

      const wrongRoom = await new Promise<{ code: number; messages: Array<Record<string, unknown>> }>((resolve, reject) => {
        const messages: Array<Record<string, unknown>> = [];
        const wsWrong = new WebSocket(`${wsUrl}/ws/walkie?room=ZZZZZZ`, {
          headers: { 'X-Walkie-Token': created.memberToken },
        });
        wsWrong.on('message', (raw) => {
          messages.push(JSON.parse(wsRawDataToUtf8(raw)) as Record<string, unknown>);
        });
        wsWrong.on('close', (code) => resolve({ code, messages }));
        wsWrong.on('error', reject);
      });
      assert.equal(wrongRoom.code, 1008);
      const wrongRoomError = wrongRoom.messages[0]?.error;
      assert.equal(typeof wrongRoomError, 'string');
      assert.match(wrongRoomError as string, /Room code does not match/);

      // Connect creator over /ws/walkie with header token
      const receivedEvents: Array<Record<string, unknown>> = [];
      const ws = new WebSocket(`${wsUrl}/ws/walkie?room=${created.room.roomCode}`, {
        headers: { 'X-Walkie-Token': created.memberToken },
      });

      await new Promise<void>((resolve, reject) => {
        ws.once('error', reject);
        ws.on('message', (raw) => {
          const parsed = JSON.parse(wsRawDataToUtf8(raw)) as Record<string, unknown>;
          receivedEvents.push(parsed);
          if (parsed.type === 'snapshot') resolve();
        });
      });

      // Partner joins WITHOUT global KHUU_API_TOKEN
      const joinRes = await fetch(
        `${baseUrl}/api/walkie/rooms/${created.room.roomCode}/join`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            deviceId: 'dev_part123456',
            displayName: 'May',
            lang: 'th',
          }),
        }
      );
      assert.equal(joinRes.status, 200);
      const joined = (await joinRes.json()) as {
        slot: string;
        memberToken: string;
      };
      assert.equal(joined.slot, 'partner');

      // Partner sends a translated message -> creator receives real-time WS messageCreated
      const msgBroadcast = new Promise<Record<string, unknown>>((resolve) => {
        ws.on('message', (raw) => {
          const parsed = JSON.parse(wsRawDataToUtf8(raw)) as Record<string, unknown>;
          if (parsed.type === 'messageCreated') resolve(parsed);
        });
      });

      const sendRes = await fetch(
        `${baseUrl}/api/walkie/rooms/${created.room.roomCode}/messages`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Walkie-Token': joined.memberToken,
          },
          body: JSON.stringify({
            sourceLang: 'th',
            targetLang: 'en',
            originalText: 'กินข้าวหรือยัง',
            translatedText: 'Have you eaten yet?',
            inputMode: 'voice',
          }),
        }
      );
      assert.equal(sendRes.status, 201);

      const broadcastEvent = await msgBroadcast;
      const msg = broadcastEvent.message as { translatedText?: string };
      assert.equal(msg.translatedText, 'Have you eaten yet?');
      assert.ok(receivedEvents.some((e) => e.type === 'snapshot'));

      ws.close();
    });
  } finally {
    if (prevToken === undefined) delete process.env.KHUU_API_TOKEN;
    else process.env.KHUU_API_TOKEN = prevToken;
  }
});
