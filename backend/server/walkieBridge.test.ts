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
  run: (ctx: { baseUrl: string; wsUrl: string; store: WalkieStore }) => Promise<void>,
  hubOptions?: Parameters<typeof createWalkieHub>[1],
  storeOptions?: ConstructorParameters<typeof WalkieStore>[1]
): Promise<void> {
  const store = new WalkieStore(':memory:', storeOptions);
  const hub = createWalkieHub(store, hubOptions);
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

test('Walkie bridge ignores legacy push updates, requires current token for partner rotation, and deletes only for creator', async () => {
  const prevToken = process.env.KHUU_API_TOKEN;
  process.env.KHUU_API_TOKEN = 'walkie-bridge-hardening-token';
  try {
    await withWalkieServer(async ({ baseUrl, wsUrl }) => {
      const createRes = await fetch(`${baseUrl}/api/walkie/rooms`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer walkie-bridge-hardening-token',
        },
        body: JSON.stringify({
          deviceId: 'dev_bridgehst1',
          displayName: 'Alex',
          lang: 'en',
        }),
      });
      assert.equal(createRes.status, 201);
      const created = (await createRes.json()) as {
        room: { roomCode: string };
        memberToken: string;
      };
      const roomCode = created.room.roomCode;

      const joinRes = await fetch(`${baseUrl}/api/walkie/rooms/${roomCode}/join`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceId: 'dev_bridgeprt1',
          displayName: 'May',
          lang: 'th',
        }),
      });
      assert.equal(joinRes.status, 200);
      const joined = (await joinRes.json()) as { memberToken: string };

      const patchRes = await fetch(`${baseUrl}/api/walkie/rooms/${roomCode}/member`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'X-Walkie-Token': joined.memberToken,
        },
        body: JSON.stringify({
          displayName: 'May Updated',
          // Legacy PWA push fields must be ignored and never persisted/exposed.
          pushEnabled: true,
          pushEndpoint: 'https://fcm.googleapis.com/fcm/send/bridge-push-endpoint-123456',
          pushP256dh: 'bridge-secret-p256dh',
          pushAuth: 'bridge-secret-auth',
        }),
      });
      assert.equal(patchRes.status, 200);
      const patchRaw = await patchRes.text();
      assert.equal(patchRaw.includes('pushEndpoint'), false);
      assert.equal(patchRaw.includes('pushP256dh'), false);
      assert.equal(patchRaw.includes('pushAuth'), false);
      assert.equal(patchRaw.includes('bridge-secret-p256dh'), false);
      const patched = JSON.parse(patchRaw) as { member: { displayName?: string; pushEnabled?: boolean } };
      assert.equal(patched.member.displayName, 'May Updated');
      assert.equal(patched.member.pushEnabled, false);

      const pushTestRes = await fetch(`${baseUrl}/api/walkie/rooms/${roomCode}/push/test`, {
        method: 'POST',
        headers: { 'X-Walkie-Token': joined.memberToken },
      });
      assert.equal(pushTestRes.status, 404);

      const snapshotRes = await fetch(`${baseUrl}/api/walkie/rooms/${roomCode}`, {
        headers: { 'X-Walkie-Token': created.memberToken },
      });
      assert.equal(snapshotRes.status, 200);
      const snapshotRaw = await snapshotRes.text();
      assert.equal(snapshotRaw.includes('pushEndpoint'), false);
      assert.equal(snapshotRaw.includes('pushP256dh'), false);
      assert.equal(snapshotRaw.includes('pushAuth'), false);
      assert.equal(snapshotRaw.includes('bridge-secret-p256dh'), false);

      const snapshotEvent = await new Promise<Record<string, unknown>>((resolve, reject) => {
        const ws = new WebSocket(`${wsUrl}/ws/walkie?room=${roomCode}`, {
          headers: { 'X-Walkie-Token': joined.memberToken },
        });
        ws.on('message', (raw) => {
          const parsed = JSON.parse(wsRawDataToUtf8(raw)) as Record<string, unknown>;
          if (parsed.type === 'snapshot') {
            ws.close();
            resolve(parsed);
          }
        });
        ws.on('error', reject);
      });
      const wsMembers = snapshotEvent.members as Record<string, Record<string, unknown>>;
      for (const member of Object.values(wsMembers)) {
        assert.equal(member.pushEnabled, false);
        assert.equal('pushEndpoint' in member, false);
        assert.equal('pushP256dh' in member, false);
        assert.equal('pushAuth' in member, false);
      }

      // Rejoin with known deviceId but no token -> 409 (no rotation from deviceId alone).
      const rejoinNoToken = await fetch(`${baseUrl}/api/walkie/rooms/${roomCode}/join`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceId: 'dev_bridgeprt1',
          displayName: 'May',
          lang: 'th',
        }),
      });
      assert.equal(rejoinNoToken.status, 409);

      // Rejoin with valid current partner token resumes idempotently (same token).
      const rejoinWithToken = await fetch(`${baseUrl}/api/walkie/rooms/${roomCode}/join`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Walkie-Token': joined.memberToken,
        },
        body: JSON.stringify({
          deviceId: 'dev_bridgeprt1',
          displayName: 'May',
          lang: 'th',
        }),
      });
      assert.equal(rejoinWithToken.status, 200);
      const resumed = (await rejoinWithToken.json()) as { memberToken: string };
      assert.equal(resumed.memberToken, joined.memberToken);

      const partnerGet = await fetch(`${baseUrl}/api/walkie/rooms/${roomCode}`, {
        headers: { 'X-Walkie-Token': joined.memberToken },
      });
      assert.equal(partnerGet.status, 200);

      const partnerDelete = await fetch(`${baseUrl}/api/walkie/rooms/${roomCode}`, {
        method: 'DELETE',
        headers: { 'X-Walkie-Token': resumed.memberToken },
      });
      assert.equal(partnerDelete.status, 403);

      const creatorDelete = await fetch(`${baseUrl}/api/walkie/rooms/${roomCode}`, {
        method: 'DELETE',
        headers: { 'X-Walkie-Token': created.memberToken },
      });
      assert.equal(creatorDelete.status, 200);

      const afterDelete = await fetch(`${baseUrl}/api/walkie/rooms/${roomCode}`, {
        headers: { 'X-Walkie-Token': created.memberToken },
      });
      assert.equal(afterDelete.status, 401);
    });
  } finally {
    if (prevToken === undefined) delete process.env.KHUU_API_TOKEN;
    else process.env.KHUU_API_TOKEN = prevToken;
  }
});

async function createAndJoinRoom(
  baseUrl: string,
  apiToken: string,
  creatorDeviceId: string,
  partnerDeviceId: string
): Promise<{ roomCode: string; creatorToken: string; partnerToken: string }> {
  const createRes = await fetch(`${baseUrl}/api/walkie/rooms`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiToken}`,
    },
    body: JSON.stringify({
      deviceId: creatorDeviceId,
      displayName: 'Alex',
      lang: 'en',
    }),
  });
  assert.equal(createRes.status, 201);
  const created = (await createRes.json()) as {
    room: { roomCode: string };
    memberToken: string;
  };
  const joinRes = await fetch(
    `${baseUrl}/api/walkie/rooms/${created.room.roomCode}/join`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: partnerDeviceId,
        displayName: 'May',
        lang: 'th',
      }),
    }
  );
  assert.equal(joinRes.status, 200);
  const joined = (await joinRes.json()) as { memberToken: string };
  return {
    roomCode: created.room.roomCode,
    creatorToken: created.memberToken,
    partnerToken: joined.memberToken,
  };
}

test('Walkie bridge defaults to realtime-only notifications with no external delivery', async () => {
  const prevToken = process.env.KHUU_API_TOKEN;
  process.env.KHUU_API_TOKEN = 'walkie-notify-default-token';
  try {
    const externalCalls: Array<{ url: string; init?: RequestInit }> = [];
    const notifierFetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit
    ): Promise<Response> => {
      const inputUrl =
        typeof input === 'string'
          ? input
          : input instanceof URL
          ? input.href
          : input.url;
      externalCalls.push({ url: inputUrl, init });
      return new Response(JSON.stringify({ delivered: true }), { status: 200 });
    }) as typeof fetch;

    await withWalkieServer(
      async ({ baseUrl }) => {
        const { roomCode, creatorToken } = await createAndJoinRoom(
          baseUrl,
          process.env.KHUU_API_TOKEN as string,
          'dev_notifydef1',
          'dev_notifydef2'
        );
        const sendRes = await fetch(
          `${baseUrl}/api/walkie/rooms/${roomCode}/messages`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Walkie-Token': creatorToken,
            },
            body: JSON.stringify({
              sourceLang: 'en',
              targetLang: 'th',
              originalText: 'See you soon',
              translatedText: 'See you soon',
              inputMode: 'text',
              id: 'msg_notify_default_1',
            }),
          }
        );
        assert.equal(sendRes.status, 201);
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(externalCalls.length, 0);
      },
      { notification: { env: {}, fetchImpl: notifierFetch } }
    );
  } finally {
    if (prevToken === undefined) delete process.env.KHUU_API_TOKEN;
    else process.env.KHUU_API_TOKEN = prevToken;
  }
});

test('Walkie bridge delivers gated webhook notifications when partner is offline/not actively connected', async () => {
  const prevToken = process.env.KHUU_API_TOKEN;
  process.env.KHUU_API_TOKEN = 'walkie-notify-gated-token';
  try {
    let resolveDelivery!: () => void;
    const delivery = new Promise<void>((resolve) => {
      resolveDelivery = resolve;
    });
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const notifierFetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit
    ): Promise<Response> => {
      const inputUrl =
        typeof input === 'string'
          ? input
          : input instanceof URL
          ? input.href
          : input.url;
      calls.push({ url: inputUrl, init });
      resolveDelivery();
      return new Response(JSON.stringify({ delivered: true }), {
        status: 202,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    await withWalkieServer(
      async ({ baseUrl }) => {
        const { roomCode, creatorToken } = await createAndJoinRoom(
          baseUrl,
          process.env.KHUU_API_TOKEN as string,
          'dev_notifygate1',
          'dev_notifygate2'
        );
        const sendRes = await fetch(
          `${baseUrl}/api/walkie/rooms/${roomCode}/messages`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Walkie-Token': creatorToken,
            },
            body: JSON.stringify({
              sourceLang: 'en',
              targetLang: 'th',
              originalText: 'See you at seven',
              translatedText: 'See you at seven',
              inputMode: 'text',
              id: 'msg_notify_gated_1',
            }),
          }
        );
        assert.equal(sendRes.status, 201);
        await delivery;
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(calls.length, 1);
        const call = calls[0];
        assert.ok(call);
        assert.equal(call.url, 'https://hooks.example.test/khuu/walkie');
        assert.equal(call.init?.method, 'POST');
        const headers = call.init?.headers as Record<string, string>;
        assert.equal(headers.Authorization, 'Bearer bridge-secret-token');
        assert.equal(headers['Content-Type'], 'application/json');
        assert.equal(
          headers['Idempotency-Key'],
          `walkie:${roomCode}:partner:msg_notify_gated_1`
        );
        const rawBody =
          typeof call.init?.body === 'string' ? call.init.body : '';
        const payload = JSON.parse(rawBody) as Record<string, unknown>;
        assert.equal(payload.type, 'walkie.message');
        assert.equal(payload.roomCode, roomCode);
        assert.equal(payload.senderSlot, 'creator');
        assert.equal(payload.recipientSlot, 'partner');
        assert.equal(payload.senderName, 'Alex');
        assert.equal(payload.preview, 'See you at seven');
        assert.equal(payload.messageId, 'msg_notify_gated_1');
        assert.equal('memberToken' in payload, false);
      },
      {
        notification: {
          env: {
            ENABLE_APNS: 'true',
            APNS_WEBHOOK_URL: 'https://hooks.example.test/khuu/walkie',
            APNS_BEARER_TOKEN: 'bridge-secret-token',
          },
          fetchImpl: notifierFetch,
        },
      }
    );
  } finally {
    if (prevToken === undefined) delete process.env.KHUU_API_TOKEN;
    else process.env.KHUU_API_TOKEN = prevToken;
  }
});

test('Walkie bridge skips external notifications while partner has an active WS and preserves broadcast order', async () => {
  const prevToken = process.env.KHUU_API_TOKEN;
  process.env.KHUU_API_TOKEN = 'walkie-notify-active-token';
  try {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const notifierFetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit
    ): Promise<Response> => {
      const inputUrl =
        typeof input === 'string'
          ? input
          : input instanceof URL
          ? input.href
          : input.url;
      calls.push({ url: inputUrl, init });
      return new Response(JSON.stringify({ delivered: true }), { status: 200 });
    }) as typeof fetch;

    await withWalkieServer(
      async ({ baseUrl, wsUrl }) => {
        const { roomCode, creatorToken, partnerToken } =
          await createAndJoinRoom(
            baseUrl,
            process.env.KHUU_API_TOKEN as string,
            'dev_notifyact1',
            'dev_notifyact2'
          );
        const ws = new WebSocket(`${wsUrl}/ws/walkie?room=${roomCode}`, {
          headers: { 'X-Walkie-Token': partnerToken },
        });
        await new Promise<void>((resolve, reject) => {
          ws.on('error', reject);
          ws.on('message', (raw) => {
            const parsed = JSON.parse(wsRawDataToUtf8(raw)) as Record<
              string,
              unknown
            >;
            if (parsed.type === 'snapshot') resolve();
          });
        });
        const broadcastPromise = new Promise<Record<string, unknown>>(
          (resolve, reject) => {
            ws.on('error', reject);
            ws.on('message', (raw) => {
              const parsed = JSON.parse(wsRawDataToUtf8(raw)) as Record<
                string,
                unknown
              >;
              if (parsed.type === 'messageCreated') resolve(parsed);
            });
          }
        );
        const sendRes = await fetch(
          `${baseUrl}/api/walkie/rooms/${roomCode}/messages`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Walkie-Token': creatorToken,
            },
            body: JSON.stringify({
              sourceLang: 'en',
              targetLang: 'th',
              originalText: 'Ping partner',
              translatedText: 'Ping partner',
              inputMode: 'text',
              id: 'msg_notify_active_1',
            }),
          }
        );
        assert.equal(sendRes.status, 201);
        const broadcast = await broadcastPromise;
        assert.equal(
          (broadcast.message as { id?: string }).id,
          'msg_notify_active_1'
        );
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(calls.length, 0);
        ws.close();
      },
      {
        notification: {
          env: {
            ENABLE_APNS: 'true',
            APNS_WEBHOOK_URL: 'https://hooks.example.test/khuu/walkie',
            APNS_BEARER_TOKEN: 'bridge-secret-token',
          },
          fetchImpl: notifierFetch,
        },
      }
    );
  } finally {
    if (prevToken === undefined) delete process.env.KHUU_API_TOKEN;
    else process.env.KHUU_API_TOKEN = prevToken;
  }
});

test('Walkie bridge notification failures never block message creation', async () => {
  const prevToken = process.env.KHUU_API_TOKEN;
  const prevWarn = console.warn;
  process.env.KHUU_API_TOKEN = 'walkie-notify-fail-token';
  console.warn = () => {};
  try {
    let attempted = 0;
    const notifierFetch = (async (): Promise<Response> => {
      attempted += 1;
      throw new Error('webhook unavailable');
    }) as typeof fetch;

    await withWalkieServer(
      async ({ baseUrl }) => {
        const { roomCode, creatorToken } = await createAndJoinRoom(
          baseUrl,
          process.env.KHUU_API_TOKEN as string,
          'dev_notifyfail1',
          'dev_notifyfail2'
        );
        const sendRes = await fetch(
          `${baseUrl}/api/walkie/rooms/${roomCode}/messages`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Walkie-Token': creatorToken,
            },
            body: JSON.stringify({
              sourceLang: 'en',
              targetLang: 'th',
              originalText: 'Still saved',
              translatedText: 'Still saved',
              inputMode: 'text',
              id: 'msg_notify_fail_1',
            }),
          }
        );
        assert.equal(sendRes.status, 201);
        const sendJson = (await sendRes.json()) as {
          message: { id?: string };
        };
        assert.equal(sendJson.message.id, 'msg_notify_fail_1');
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(attempted, 1);
        const snapshotRes = await fetch(
          `${baseUrl}/api/walkie/rooms/${roomCode}`,
          { headers: { 'X-Walkie-Token': creatorToken } }
        );
        assert.equal(snapshotRes.status, 200);
        const snapshot = (await snapshotRes.json()) as {
          messages: Array<{ id: string }>;
        };
        assert.ok(snapshot.messages.some((m) => m.id === 'msg_notify_fail_1'));
      },
      {
        notification: {
          env: {
            ENABLE_APNS: 'true',
            APNS_WEBHOOK_URL: 'https://hooks.example.test/khuu/walkie',
            APNS_BEARER_TOKEN: 'bridge-secret-token',
          },
          fetchImpl: notifierFetch,
        },
      }
    );
  } finally {
    console.warn = prevWarn;
    if (prevToken === undefined) delete process.env.KHUU_API_TOKEN;
    else process.env.KHUU_API_TOKEN = prevToken;
  }
});

test('Walkie bridge token rotation/revocation invalidates old tokens and enforces creator rules', async () => {
  const prevToken = process.env.KHUU_API_TOKEN;
  process.env.KHUU_API_TOKEN = 'walkie-token-route-token';
  try {
    await withWalkieServer(async ({ baseUrl }) => {
      const { roomCode, creatorToken, partnerToken } =
        await createAndJoinRoom(
          baseUrl,
          process.env.KHUU_API_TOKEN as string,
          'dev_tokroute01',
          'dev_tokroute02'
        );

      const rotateRes = await fetch(
        `${baseUrl}/api/walkie/rooms/${roomCode}/token/rotate`,
        {
          method: 'POST',
          headers: { 'X-Walkie-Token': creatorToken },
        }
      );
      assert.equal(rotateRes.status, 200);
      const rotated = (await rotateRes.json()) as { memberToken: string };
      assert.notEqual(rotated.memberToken, creatorToken);

      const oldCreatorGet = await fetch(
        `${baseUrl}/api/walkie/rooms/${roomCode}`,
        { headers: { 'X-Walkie-Token': creatorToken } }
      );
      assert.equal(oldCreatorGet.status, 401);
      const newCreatorGet = await fetch(
        `${baseUrl}/api/walkie/rooms/${roomCode}`,
        { headers: { 'X-Walkie-Token': rotated.memberToken } }
      );
      assert.equal(newCreatorGet.status, 200);

      // Partner cannot revoke the creator token.
      const partnerRevokeCreator = await fetch(
        `${baseUrl}/api/walkie/rooms/${roomCode}/token/revoke`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Walkie-Token': partnerToken,
          },
          body: JSON.stringify({ slot: 'creator' }),
        }
      );
      assert.equal(partnerRevokeCreator.status, 403);

      // Creator cannot revoke creator token in place (rotate/delete instead).
      const creatorRevokeSelf = await fetch(
        `${baseUrl}/api/walkie/rooms/${roomCode}/token/revoke`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Walkie-Token': rotated.memberToken,
          },
          body: JSON.stringify({ slot: 'creator' }),
        }
      );
      assert.equal(creatorRevokeSelf.status, 403);

      const revokePartnerRes = await fetch(
        `${baseUrl}/api/walkie/rooms/${roomCode}/token/revoke`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Walkie-Token': rotated.memberToken,
          },
          body: JSON.stringify({ slot: 'partner' }),
        }
      );
      assert.equal(revokePartnerRes.status, 200);

      const revokedPartnerGet = await fetch(
        `${baseUrl}/api/walkie/rooms/${roomCode}`,
        { headers: { 'X-Walkie-Token': partnerToken } }
      );
      assert.equal(revokedPartnerGet.status, 401);

      // Revoked partner is unpaired and can rejoin cleanly instead of hitting a permanent 409.
      const rejoin = await fetch(
        `${baseUrl}/api/walkie/rooms/${roomCode}/join`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Walkie-Token': partnerToken,
          },
          body: JSON.stringify({
            deviceId: 'dev_tokroute02',
            displayName: 'May',
            lang: 'th',
          }),
        }
      );
      assert.equal(rejoin.status, 200);
      const rejoined = (await rejoin.json()) as {
        memberToken: string;
        room: { memberCount: number; partnerDeviceId: string };
      };
      assert.notEqual(rejoined.memberToken, partnerToken);
      assert.equal(rejoined.room.memberCount, 2);
      assert.equal(rejoined.room.partnerDeviceId, 'dev_tokroute02');

      const oldRevokedPartnerGet = await fetch(
        `${baseUrl}/api/walkie/rooms/${roomCode}`,
        { headers: { 'X-Walkie-Token': partnerToken } }
      );
      assert.equal(oldRevokedPartnerGet.status, 401);

      const newPartnerGet = await fetch(
        `${baseUrl}/api/walkie/rooms/${roomCode}`,
        { headers: { 'X-Walkie-Token': rejoined.memberToken } }
      );
      assert.equal(newPartnerGet.status, 200);

      const creatorStillValid = await fetch(
        `${baseUrl}/api/walkie/rooms/${roomCode}`,
        { headers: { 'X-Walkie-Token': rotated.memberToken } }
      );
      assert.equal(creatorStillValid.status, 200);
    });
  } finally {
    if (prevToken === undefined) delete process.env.KHUU_API_TOKEN;
    else process.env.KHUU_API_TOKEN = prevToken;
  }
});

test('Walkie bridge replays same-sender duplicate IDs with 200 and no duplicate broadcast/notification, while cross-sender and cross-room collisions return 409', async () => {
  const prevToken = process.env.KHUU_API_TOKEN;
  process.env.KHUU_API_TOKEN = 'walkie-replay-idempotency-token';
  try {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    let resolveFirstDelivery!: () => void;
    const firstDelivery = new Promise<void>((resolve) => {
      resolveFirstDelivery = resolve;
    });
    const notifierFetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit
    ): Promise<Response> => {
      const inputUrl =
        typeof input === 'string'
          ? input
          : input instanceof URL
          ? input.href
          : input.url;
      calls.push({ url: inputUrl, init });
      if (calls.length === 1) resolveFirstDelivery();
      return new Response(JSON.stringify({ delivered: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    await withWalkieServer(
      async ({ baseUrl, wsUrl }) => {
        const { roomCode, creatorToken, partnerToken } =
          await createAndJoinRoom(
            baseUrl,
            process.env.KHUU_API_TOKEN as string,
            'dev_replaybr1',
            'dev_replaybr2'
          );

        const ws = new WebSocket(`${wsUrl}/ws/walkie?room=${roomCode}`, {
          headers: { 'X-Walkie-Token': creatorToken },
        });
        const messageCreatedEvents: Array<Record<string, unknown>> = [];
        await new Promise<void>((resolve, reject) => {
          ws.on('error', reject);
          ws.on('message', (raw) => {
            const parsed = JSON.parse(wsRawDataToUtf8(raw)) as Record<
              string,
              unknown
            >;
            if (parsed.type === 'snapshot') resolve();
            if (parsed.type === 'messageCreated') {
              messageCreatedEvents.push(parsed);
            }
          });
        });

        const firstBroadcast = new Promise<Record<string, unknown>>(
          (resolve, reject) => {
            ws.on('error', reject);
            ws.on('message', (raw) => {
              const parsed = JSON.parse(wsRawDataToUtf8(raw)) as Record<
                string,
                unknown
              >;
              if (parsed.type === 'messageCreated') resolve(parsed);
            });
          }
        );

        const body = {
          sourceLang: 'en',
          targetLang: 'th',
          originalText: 'Replay me',
          translatedText: 'เล่นซ้ำนะ',
          inputMode: 'text',
          id: 'msg_bridge_replay_1',
        };
        const sendRes = await fetch(
          `${baseUrl}/api/walkie/rooms/${roomCode}/messages`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Walkie-Token': creatorToken,
            },
            body: JSON.stringify(body),
          }
        );
        assert.equal(sendRes.status, 201);
        const sendJson = (await sendRes.json()) as {
          message: { id: string };
          replayed?: boolean;
        };
        assert.equal(sendJson.message.id, 'msg_bridge_replay_1');
        assert.equal(sendJson.replayed, undefined);
        const firstEvent = await firstBroadcast;
        assert.equal(
          (firstEvent.message as { id?: string }).id,
          'msg_bridge_replay_1'
        );
        await firstDelivery;
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(messageCreatedEvents.length, 1);
        assert.equal(calls.length, 1);

        // Same room, same sender/device -> idempotent replay: HTTP 200, existing
        // message, no extra row, no duplicate WS broadcast, no push dispatch.
        const replayRes = await fetch(
          `${baseUrl}/api/walkie/rooms/${roomCode}/messages`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Walkie-Token': creatorToken,
            },
            body: JSON.stringify({ ...body, originalText: 'Replay me again' }),
          }
        );
        assert.equal(replayRes.status, 200);
        const replayJson = (await replayRes.json()) as {
          message: { id: string; originalText: string };
          room: { roomCode: string };
          replayed?: boolean;
        };
        assert.equal(replayJson.replayed, true);
        assert.equal(replayJson.room.roomCode, roomCode);
        assert.equal(replayJson.message.id, 'msg_bridge_replay_1');
        assert.equal(replayJson.message.originalText, 'Replay me');
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(
          messageCreatedEvents.length,
          1,
          'Replay must not rebroadcast messageCreated'
        );
        assert.equal(
          calls.length,
          1,
          'Replay must not dispatch a duplicate push notification'
        );

        const snapshotRes = await fetch(
          `${baseUrl}/api/walkie/rooms/${roomCode}`,
          { headers: { 'X-Walkie-Token': creatorToken } }
        );
        assert.equal(snapshotRes.status, 200);
        const snapshot = (await snapshotRes.json()) as {
          messages: Array<{ id: string }>;
        };
        assert.equal(snapshot.messages.length, 1);
        assert.equal(snapshot.messages[0]?.id, 'msg_bridge_replay_1');

        // Different sender in the same room collides -> 409.
        const crossSenderRes = await fetch(
          `${baseUrl}/api/walkie/rooms/${roomCode}/messages`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Walkie-Token': partnerToken,
            },
            body: JSON.stringify(body),
          }
        );
        assert.equal(crossSenderRes.status, 409);

        // Same senderSlot/deviceId in a different room collides -> 409.
        const second = await createAndJoinRoom(
          baseUrl,
          process.env.KHUU_API_TOKEN as string,
          'dev_replaybr1',
          'dev_replaybr3'
        );
        // Creating a second room with the same deviceId is allowed, but the
        // message ID remains globally unique across rooms.
        const crossRoomRes = await fetch(
          `${baseUrl}/api/walkie/rooms/${second.roomCode}/messages`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Walkie-Token': second.creatorToken,
            },
            body: JSON.stringify(body),
          }
        );
        assert.equal(crossRoomRes.status, 409);
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(messageCreatedEvents.length, 1);
        assert.equal(calls.length, 1);
        ws.close();
      },
      {
        notification: {
          env: {
            ENABLE_APNS: 'true',
            APNS_WEBHOOK_URL: 'https://hooks.example.test/khuu/walkie',
            APNS_BEARER_TOKEN: 'bridge-secret-token',
          },
          fetchImpl: notifierFetch,
        },
      }
    );
  } finally {
    if (prevToken === undefined) delete process.env.KHUU_API_TOKEN;
    else process.env.KHUU_API_TOKEN = prevToken;
  }
});

test('Walkie bridge periodic cleanup skips room deletion when TTLs are 0/disabled', async () => {
  await withWalkieServer(
    async ({ store }) => {
      const created = store.createRoom({
        deviceId: 'dev_keepalive01',
        displayName: 'Owner',
        lang: 'en',
      });
      await new Promise((resolve) => setTimeout(resolve, 80));
      assert.ok(
        store.getRoomSnapshot(created.room.roomCode),
        'Room must survive periodic cleanup when both TTLs are disabled'
      );
    },
    { roomCleanupIntervalMs: 15, roomMaxIdleMs: 0, roomMaxLifetimeMs: 0 },
    {
      policy: {
        roomIdleTtlMs: 1,
        roomMaxLifetimeMs: 1,
        participantHeartbeatTimeoutMs: 100_000,
      },
    }
  );
});
