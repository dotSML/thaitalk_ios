import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import test from 'node:test';
import express from 'express';
import { WebSocket, type RawData } from 'ws';
import { wsRawDataToUtf8 } from './httpSecurity.ts';
import { createWalkieHub } from './walkieBridge.ts';
import { WalkieStore } from './walkieStore.ts';

async function withWalkieServer(
  run: (ctx: {
    baseUrl: string;
    wsUrl: string;
    store: WalkieStore;
    hub: ReturnType<typeof createWalkieHub>;
  }) => Promise<void>,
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
      hub,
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

function parseWsMessage(raw: RawData): Record<string, unknown> {
  return JSON.parse(wsRawDataToUtf8(raw)) as Record<string, unknown>;
}

function waitForWsMessage(
  ws: WebSocket,
  predicate: (event: Record<string, unknown>) => boolean,
  timeoutMs = 2_000
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for WebSocket message.'));
    }, timeoutMs);
    const onMessage = (raw: RawData) => {
      let parsed: Record<string, unknown>;
      try {
        parsed = parseWsMessage(raw);
      } catch {
        return;
      }
      if (predicate(parsed)) {
        cleanup();
        resolve(parsed);
      }
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      clearTimeout(timer);
      ws.off('message', onMessage);
      ws.off('error', onError);
    };
    ws.on('message', onMessage);
    ws.on('error', onError);
  });
}

function waitForWsClose(
  ws: WebSocket,
  timeoutMs = 2_000
): Promise<{ code: number; reason: string }> {
  return new Promise((resolve, reject) => {
    if (ws.readyState === WebSocket.CLOSED) {
      resolve({ code: 1000, reason: '' });
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for WebSocket close.'));
    }, timeoutMs);
    const onClose = (code: number, reason: Buffer) => {
      cleanup();
      resolve({ code, reason: reason.toString('utf8') });
    };
    const onError = (err: Error) => {
      if (ws.readyState === WebSocket.CLOSED) return;
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      clearTimeout(timer);
      ws.off('close', onClose);
      ws.off('error', onError);
    };
    ws.on('close', onClose);
    ws.on('error', onError);
  });
}

function waitForWsSnapshot(
  ws: WebSocket,
  timeoutMs = 2_000
): Promise<Record<string, unknown>> {
  return waitForWsMessage(
    ws,
    (event) => event.type === 'snapshot',
    timeoutMs
  );
}

function rawUpgradeRequest(
  wsUrl: string,
  pathWithQuery: string,
  headers: Record<string, string>
): Promise<string> {
  const url = new URL(wsUrl);
  return new Promise((resolve, reject) => {
    const socket = net.connect(
      Number(url.port),
      url.hostname,
      () => {
        const lines = [
          `GET ${pathWithQuery} HTTP/1.1`,
          ...Object.entries(headers).map(([key, value]) => `${key}: ${value}`),
          '',
          '',
        ];
        socket.write(lines.join('\r\n'));
      }
    );
    let data = '';
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve(data);
      socket.destroy();
    };
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      data += chunk;
      if (data.includes('\r\n\r\n')) finish();
    });
    socket.on('close', finish);
    socket.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

test('Walkie REST PATCH room/message, DELETE messages, invalid rooms/tokens, and unexpected store errors', async () => {
  const prevToken = process.env.KHUU_API_TOKEN;
  process.env.KHUU_API_TOKEN = 'walkie-mutation-routes-token';
  const originalConsoleError = console.error;
  const errorLogs: string[] = [];
  console.error = (...args: unknown[]) => {
    errorLogs.push(args.map(String).join(' '));
  };
  try {
    await withWalkieServer(async ({ baseUrl, wsUrl, store }) => {
      const { roomCode, creatorToken, partnerToken } =
        await createAndJoinRoom(
          baseUrl,
          process.env.KHUU_API_TOKEN as string,
          'dev_mutation01',
          'dev_mutation02'
        );
      const ws = new WebSocket(`${wsUrl}/ws/walkie?room=${roomCode}`, {
        headers: { 'X-Walkie-Token': partnerToken },
      });
      await waitForWsSnapshot(ws);

      const invalidRoom = await fetch(`${baseUrl}/api/walkie/rooms/bad`, {
        headers: { 'X-Walkie-Token': creatorToken },
      });
      assert.equal(invalidRoom.status, 400);
      assert.deepEqual(await invalidRoom.json(), {
        error: 'Invalid 6-character room code.',
      });

      const missingAuth = await fetch(
        `${baseUrl}/api/walkie/rooms/${roomCode}`,
        { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: '{}' }
      );
      assert.equal(missingAuth.status, 401);
      assert.deepEqual(await missingAuth.json(), {
        error: 'Valid Walkie room member token required.',
      });

      const mismatchedRoom = await fetch(
        `${baseUrl}/api/walkie/rooms/ZZZZZZ`,
        { headers: { 'X-Walkie-Token': creatorToken } }
      );
      assert.equal(mismatchedRoom.status, 401);
      assert.deepEqual(await mismatchedRoom.json(), {
        error: 'Valid Walkie room member token required.',
      });

      const roomUpdatedPromise = waitForWsMessage(
        ws,
        (event) => event.type === 'roomUpdated'
      );
      const patchRoomRes = await fetch(
        `${baseUrl}/api/walkie/rooms/${roomCode}`,
        {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            'X-Walkie-Token': creatorToken,
          },
          body: JSON.stringify({
            name: '  Renamed Room  ',
            tone: 'casual',
            partnerLanguage: 'et',
          }),
        }
      );
      assert.equal(patchRoomRes.status, 200);
      const patchRoomBody = (await patchRoomRes.json()) as {
        room: { name: string; tone: string; partnerLanguage: string };
      };
      assert.equal(patchRoomBody.room.name, 'Renamed Room');
      assert.equal(patchRoomBody.room.tone, 'casual');
      assert.equal(patchRoomBody.room.partnerLanguage, 'et');
      const roomUpdated = await roomUpdatedPromise;
      assert.equal(
        (roomUpdated.room as { name?: string }).name,
        'Renamed Room'
      );

      const invalidMetaRes = await fetch(
        `${baseUrl}/api/walkie/rooms/${roomCode}`,
        {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            'X-Walkie-Token': creatorToken,
          },
          body: JSON.stringify({
            name: '   ',
            tone: 'invalid',
            partnerLanguage: 'fr',
          }),
        }
      );
      assert.equal(invalidMetaRes.status, 200);
      const invalidMetaBody = (await invalidMetaRes.json()) as {
        room: { name: string; tone: string; partnerLanguage: string };
      };
      assert.equal(invalidMetaBody.room.name, 'Renamed Room');
      assert.equal(invalidMetaBody.room.tone, 'casual');
      assert.equal(invalidMetaBody.room.partnerLanguage, 'et');

      const messageCreatedPromise = waitForWsMessage(
        ws,
        (event) => event.type === 'messageCreated'
      );
      const createMsgRes = await fetch(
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
            originalText: 'hello',
            translatedText: 'สวัสดี',
            inputMode: 'text',
            id: 'msg_bridge_mutate_1',
          }),
        }
      );
      assert.equal(createMsgRes.status, 201);
      await messageCreatedPromise;

      const partnerEditRes = await fetch(
        `${baseUrl}/api/walkie/rooms/${roomCode}/messages/msg_bridge_mutate_1`,
        {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            'X-Walkie-Token': partnerToken,
          },
          body: JSON.stringify({ originalText: 'spoof', translatedText: 'spoof' }),
        }
      );
      assert.equal(partnerEditRes.status, 403);
      assert.deepEqual(await partnerEditRes.json(), {
        error: 'Only the message author can correct it.',
      });

      const messageUpdatedPromise = waitForWsMessage(
        ws,
        (event) => event.type === 'messageUpdated'
      );
      const editRes = await fetch(
        `${baseUrl}/api/walkie/rooms/${roomCode}/messages/msg_bridge_mutate_1`,
        {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            'X-Walkie-Token': creatorToken,
          },
          body: JSON.stringify({
            originalText: '  corrected  ',
            translatedText: '  แก้ไข  ',
            phonetic: 'khor-rae',
          }),
        }
      );
      assert.equal(editRes.status, 200);
      const editBody = (await editRes.json()) as {
        message: { originalText: string; translatedText: string; phonetic: string };
      };
      assert.equal(editBody.message.originalText, 'corrected');
      assert.equal(editBody.message.translatedText, 'แก้ไข');
      assert.equal(editBody.message.phonetic, 'khor-rae');
      const updatedEvent = await messageUpdatedPromise;
      assert.equal(
        (updatedEvent.message as { translatedText?: string }).translatedText,
        'แก้ไข'
      );

      const missingMessageEdit = await fetch(
        `${baseUrl}/api/walkie/rooms/${roomCode}/messages/msg_missing`,
        {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            'X-Walkie-Token': creatorToken,
          },
          body: JSON.stringify({ originalText: 'a', translatedText: 'b' }),
        }
      );
      assert.equal(missingMessageEdit.status, 404);
      assert.deepEqual(await missingMessageEdit.json(), {
        error: 'Message not found.',
      });

      const emptyEdit = await fetch(
        `${baseUrl}/api/walkie/rooms/${roomCode}/messages/msg_bridge_mutate_1`,
        {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            'X-Walkie-Token': creatorToken,
          },
          body: JSON.stringify({ originalText: '   ', translatedText: 'x' }),
        }
      );
      assert.equal(emptyEdit.status, 400);
      assert.deepEqual(await emptyEdit.json(), {
        error: 'Corrected original and translated text are required.',
      });

      const clearedPromise = waitForWsMessage(
        ws,
        (event) => event.type === 'messagesCleared'
      );
      const clearRes = await fetch(
        `${baseUrl}/api/walkie/rooms/${roomCode}/messages`,
        {
          method: 'DELETE',
          headers: { 'X-Walkie-Token': partnerToken },
        }
      );
      assert.equal(clearRes.status, 200);
      assert.deepEqual(await clearRes.json(), { ok: true });
      await clearedPromise;
      assert.equal(
        store.getRoomSnapshot(roomCode)?.messages.length,
        0
      );

      const storeRecord = store as unknown as {
        upsertMember: typeof store.upsertMember;
      };
      const originalUpsert = storeRecord.upsertMember;
      storeRecord.upsertMember = () => {
        throw new Error('unexpected store failure');
      };
      try {
        const errorRes = await fetch(
          `${baseUrl}/api/walkie/rooms/${roomCode}/member`,
          {
            method: 'PATCH',
            headers: {
              'Content-Type': 'application/json',
              'X-Walkie-Token': creatorToken,
            },
            body: JSON.stringify({ displayName: 'Boom' }),
          }
        );
        assert.equal(errorRes.status, 500);
        assert.deepEqual(await errorRes.json(), {
          error: 'Walkie service encountered an error.',
        });
      } finally {
        storeRecord.upsertMember = originalUpsert;
      }
      assert.ok(
        errorLogs.some(
          (line) =>
            line.includes('[WalkieBridge] Unexpected error:') &&
            line.includes('unexpected store failure')
        )
      );
      ws.close();
    });
  } finally {
    console.error = originalConsoleError;
    if (prevToken === undefined) delete process.env.KHUU_API_TOKEN;
    else process.env.KHUU_API_TOKEN = prevToken;
  }
});

test('Walkie bridge rate limits join, room mutations, and messages with 429 responses', async () => {
  await withWalkieServer(async ({ baseUrl, store }) => {
    for (let attempt = 1; attempt <= 30; attempt += 1) {
      const res = await fetch(`${baseUrl}/api/walkie/rooms/ZZZZZZ/join`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(res.status, 404, `join attempt ${attempt}`);
    }
    const joinLimited = await fetch(
      `${baseUrl}/api/walkie/rooms/ZZZZZZ/join`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }
    );
    assert.equal(joinLimited.status, 429);
    assert.equal(joinLimited.headers.get('retry-after'), null);
    assert.deepEqual(await joinLimited.json(), {
      error: 'Too many join attempts. Please wait.',
    });

    const created = store.createRoom({
      deviceId: 'dev_rlimit0001',
      displayName: 'Alex',
      lang: 'en',
    });
    const roomCode = created.room.roomCode;

    for (let attempt = 1; attempt <= 60; attempt += 1) {
      const res = await fetch(`${baseUrl}/api/walkie/rooms/${roomCode}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'X-Walkie-Token': created.memberToken,
        },
        body: JSON.stringify({ name: `Room ${attempt}` }),
      });
      assert.equal(res.status, 200, `room patch ${attempt}`);
    }
    const mutationLimited = await fetch(
      `${baseUrl}/api/walkie/rooms/${roomCode}`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'X-Walkie-Token': created.memberToken,
        },
        body: JSON.stringify({ name: 'Blocked' }),
      }
    );
    assert.equal(mutationLimited.status, 429);
    const retryAfter = mutationLimited.headers.get('retry-after');
    assert.ok(retryAfter);
    assert.ok(Number(retryAfter) >= 1);
    assert.deepEqual(await mutationLimited.json(), {
      error: 'Too many room updates. Please slow down.',
    });

    for (let attempt = 1; attempt <= 120; attempt += 1) {
      const res = await fetch(
        `${baseUrl}/api/walkie/rooms/${roomCode}/messages`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Walkie-Token': created.memberToken,
          },
          body: JSON.stringify({ originalText: '', translatedText: '' }),
        }
      );
      assert.equal(res.status, 400, `message attempt ${attempt}`);
    }
    const messageLimited = await fetch(
      `${baseUrl}/api/walkie/rooms/${roomCode}/messages`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Walkie-Token': created.memberToken,
        },
        body: JSON.stringify({ originalText: '', translatedText: '' }),
      }
    );
    assert.equal(messageLimited.status, 429);
    assert.equal(messageLimited.headers.get('retry-after'), null);
    assert.deepEqual(await messageLimited.json(), {
      error: 'Too many messages. Please slow down.',
    });
  });
});

test('Walkie WS authenticates via message, rejects invalid tokens, handles pings/presence, and tracks multiple sockets per slot', async () => {
  await withWalkieServer(async ({ wsUrl, store }) => {
    const created = store.createRoom({
      deviceId: 'dev_wsflow0001',
      displayName: 'Alex',
      lang: 'en',
    });
    const joined = store.joinRoom({
      roomCode: created.room.roomCode,
      deviceId: 'dev_wsflow0002',
      displayName: 'May',
      lang: 'th',
    });
    const roomCode = created.room.roomCode;

    // Invalid token in an auth message closes immediately with 1008.
    const invalidWs = new WebSocket(`${wsUrl}/ws/walkie?room=${roomCode}`);
    const invalidClosePromise = waitForWsClose(invalidWs);
    const invalidErrors: Array<Record<string, unknown>> = [];
    invalidWs.on('message', (raw) => {
      invalidErrors.push(parseWsMessage(raw));
    });
    await new Promise<void>((resolve, reject) => {
      invalidWs.once('open', () => resolve());
      invalidWs.once('error', reject);
    });
    invalidWs.send(JSON.stringify({ type: 'ping' }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(invalidErrors.some((event) => event.type === 'pong'));
    invalidWs.send('not-json');
    invalidWs.send(JSON.stringify([]));
    invalidWs.send(JSON.stringify({ type: 'presence', status: 'speaking' }));
    invalidWs.send(JSON.stringify({ type: 'auth', memberToken: 'wrong-token' }));
    const invalidClose = await invalidClosePromise;
    assert.equal(invalidClose.code, 1008);
    assert.equal(invalidClose.reason, 'Invalid token');
    assert.ok(
      invalidErrors.some(
        (event) =>
          event.type === 'error' &&
          event.error === 'Invalid Walkie member token.'
      )
    );

    // Valid auth via message; presence updates broadcast; multiple sockets in
    // the same slot keep the member online until the last socket closes.
    const creator1 = new WebSocket(`${wsUrl}/ws/walkie?room=${roomCode}`, {
      headers: { 'X-Walkie-Token': created.memberToken },
    });
    await waitForWsSnapshot(creator1);
    const creator2 = new WebSocket(`${wsUrl}/ws/walkie?room=${roomCode}`, {
      headers: { 'X-Walkie-Token': created.memberToken },
    });
    await waitForWsSnapshot(creator2);

    const partner = new WebSocket(`${wsUrl}/ws/walkie?room=${roomCode}`);
    await new Promise<void>((resolve, reject) => {
      partner.once('open', () => resolve());
      partner.once('error', reject);
    });
    const partnerEvents: Array<Record<string, unknown>> = [];
    partner.on('message', (raw) => {
      partnerEvents.push(parseWsMessage(raw));
    });
    const partnerSnapshotPromise = waitForWsMessage(
      partner,
      (event) => event.type === 'snapshot'
    );
    partner.send(
      JSON.stringify({ type: 'auth', memberToken: joined.memberToken })
    );
    const partnerSnapshot = await partnerSnapshotPromise;
    assert.equal(partnerSnapshot.slot, 'partner');

    const presenceBroadcast = waitForWsMessage(
      partner,
      (event) =>
        event.type === 'memberUpdated' &&
        (event.member as { status?: string }).status === 'speaking'
    );
    partner.send(JSON.stringify({ type: 'presence', status: 'speaking' }));
    const presenceEvent = await presenceBroadcast;
    assert.equal(
      (presenceEvent.member as { slot?: string }).slot,
      'partner'
    );
    partner.send(
      JSON.stringify({ type: 'presence', status: 'not-a-status' })
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(
      store.getRoomSnapshot(roomCode)?.members.partner?.status,
      'speaking'
    );

    const creator1Closed = waitForWsClose(creator1);
    creator1.close();
    await creator1Closed;
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(
      store.getRoomSnapshot(roomCode)?.members.creator?.status,
      'online'
    );
    assert.equal(
      partnerEvents.some(
        (event) =>
          event.type === 'memberUpdated' &&
          (event.member as { slot?: string }).slot === 'creator' &&
          (event.member as { status?: string }).status === 'offline'
      ),
      false
    );

    const offlineBroadcast = waitForWsMessage(
      partner,
      (event) =>
        event.type === 'memberUpdated' &&
        (event.member as { slot?: string }).slot === 'creator' &&
        (event.member as { status?: string }).status === 'offline'
    );
    creator2.close();
    const offlineEvent = await offlineBroadcast;
    assert.equal(
      (offlineEvent.member as { status?: string }).status,
      'offline'
    );
    assert.equal(
      store.getRoomSnapshot(roomCode)?.members.creator?.status,
      'offline'
    );
    partner.close();
  });
});

function withRealTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('Timed out waiting for WebSocket event.'));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

test('Walkie WS auth timeout closes unauthenticated sockets with 1008 and protocol ping terminates missed pongs', async (t) => {
  await withWalkieServer(async ({ wsUrl, store }) => {
    const created = store.createRoom({
      deviceId: 'dev_wstime0001',
      displayName: 'Alex',
      lang: 'en',
    });
    const roomCode = created.room.roomCode;

    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    try {
      // Auth timeout with mocked timers.
      const unauthWs = new WebSocket(`${wsUrl}/ws/walkie?room=${roomCode}`);
      const errors: Array<Record<string, unknown>> = [];
      const closePromise = new Promise<{ code: number; reason: string }>(
        (resolve) => {
          unauthWs.on('close', (code, reason) => {
            resolve({ code, reason: reason.toString('utf8') });
          });
        }
      );
      unauthWs.on('message', (raw) => {
        errors.push(parseWsMessage(raw));
      });
      await new Promise<void>((resolve, reject) => {
        unauthWs.once('open', () => resolve());
        unauthWs.once('error', reject);
      });
      t.mock.timers.tick(5_000);
      const closeResult = await closePromise;
      assert.equal(closeResult.code, 1008);
      assert.equal(closeResult.reason, 'Authentication timeout');
      assert.ok(
        errors.some(
          (event) =>
            event.type === 'error' &&
            event.error === 'Walkie authentication timed out.'
        )
      );

      // Missed protocol pongs terminate the socket on the third ping interval.
      const pingWs = new WebSocket(`${wsUrl}/ws/walkie?room=${roomCode}`, {
        headers: { 'X-Walkie-Token': created.memberToken },
        autoPong: false,
      });
      const pingClosePromise = new Promise<{ code: number; reason: string }>(
        (resolve) => {
          pingWs.on('close', (code, reason) => {
            resolve({ code, reason: reason.toString('utf8') });
          });
        }
      );
      await waitForWsSnapshot(pingWs);
      t.mock.timers.tick(25_000);
      t.mock.timers.tick(25_000);
      t.mock.timers.tick(25_000);
      const pingCloseResult = await pingClosePromise;
      assert.equal(pingCloseResult.code, 1006);
    } finally {
      t.mock.timers.reset();
    }
  });
});

test('Walkie WS production origin rejection and ALLOWED_WS_ORIGINS allowlist', async () => {
  const prevNodeEnv = process.env.NODE_ENV;
  const prevAllowed = process.env.ALLOWED_WS_ORIGINS;
  try {
    await withWalkieServer(async ({ wsUrl, store }) => {
      const created = store.createRoom({
        deviceId: 'dev_origin00001',
        displayName: 'Alex',
        lang: 'en',
      });
      const roomCode = created.room.roomCode;
      const baseHeaders = {
        Host: 'api.khuu.example',
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
      };

      process.env.NODE_ENV = 'production';
      delete process.env.ALLOWED_WS_ORIGINS;
      const evil = await rawUpgradeRequest(
        wsUrl,
        `/ws/walkie?room=${roomCode}`,
        { ...baseHeaders, Origin: 'https://evil.example' }
      );
      assert.match(evil, /^HTTP\/1\.1 403 Forbidden/);
      const downgrade = await rawUpgradeRequest(
        wsUrl,
        `/ws/walkie?room=${roomCode}`,
        { ...baseHeaders, Origin: 'http://api.khuu.example' }
      );
      assert.match(downgrade, /^HTTP\/1\.1 403 Forbidden/);
      const sameOrigin = await rawUpgradeRequest(
        wsUrl,
        `/ws/walkie?room=${roomCode}`,
        { ...baseHeaders, Origin: 'https://api.khuu.example' }
      );
      assert.match(sameOrigin, /^HTTP\/1\.1 101 Switching Protocols/);

      process.env.ALLOWED_WS_ORIGINS =
        ' https://allowed.example/ , https://other.example ';
      const allowlisted = await rawUpgradeRequest(
        wsUrl,
        `/ws/walkie?room=${roomCode}`,
        { ...baseHeaders, Origin: 'https://allowed.example' }
      );
      assert.match(allowlisted, /^HTTP\/1\.1 101 Switching Protocols/);

      process.env.NODE_ENV = 'development';
      delete process.env.ALLOWED_WS_ORIGINS;
      const devEvil = await rawUpgradeRequest(
        wsUrl,
        `/ws/walkie?room=${roomCode}`,
        { ...baseHeaders, Origin: 'https://evil.example' }
      );
      assert.match(devEvil, /^HTTP\/1\.1 403 Forbidden/);
      const devLocalOrigin = await rawUpgradeRequest(
        wsUrl,
        `/ws/walkie?room=${roomCode}`,
        { ...baseHeaders, Origin: 'http://localhost:5173' }
      );
      assert.match(devLocalOrigin, /^HTTP\/1\.1 101 Switching Protocols/);

      const badRoom = await rawUpgradeRequest(wsUrl, '/ws/walkie?room=BAD', {
        ...baseHeaders,
        Origin: 'https://api.khuu.example',
      });
      assert.match(badRoom, /^HTTP\/1\.1 400 Bad Request/);
    });
  } finally {
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    if (prevAllowed === undefined) delete process.env.ALLOWED_WS_ORIGINS;
    else process.env.ALLOWED_WS_ORIGINS = prevAllowed;
  }
});

test('Walkie bridge periodic cleanup broadcasts presence expiry and room deletion/close', async () => {
  // Presence expiry branch: room survives, member transitions offline.
  await withWalkieServer(
    async ({ wsUrl, store }) => {
      const created = store.createRoom({
        deviceId: 'dev_cleanupbr1',
        displayName: 'Alex',
        lang: 'en',
      });
      const ws = new WebSocket(`${wsUrl}/ws/walkie?room=${created.room.roomCode}`, {
        headers: { 'X-Walkie-Token': created.memberToken },
      });
      await waitForWsSnapshot(ws);
      const offlineEvent = await withRealTimeout(
        waitForWsMessage(
          ws,
          (event) =>
            event.type === 'memberUpdated' &&
            (event.member as { status?: string }).status === 'offline',
          5_000
        ),
        5_000
      );
      assert.equal((offlineEvent.member as { slot?: string }).slot, 'creator');
      assert.ok(store.getRoomSnapshot(created.room.roomCode));
      ws.close();
    },
    { roomCleanupIntervalMs: 10, roomMaxIdleMs: 0, roomMaxLifetimeMs: 0 },
    {
      policy: {
        roomIdleTtlMs: 0,
        roomMaxLifetimeMs: 0,
        participantHeartbeatTimeoutMs: 1,
      },
    }
  );

  // Room idle deletion branch: broadcasts roomDeleted and closes sockets.
  await withWalkieServer(
    async ({ wsUrl, store }) => {
      const created = store.createRoom({
        deviceId: 'dev_cleanupbr2',
        displayName: 'Alex',
        lang: 'en',
      });
      const roomCode = created.room.roomCode;
      const ws = new WebSocket(`${wsUrl}/ws/walkie?room=${roomCode}`, {
        headers: { 'X-Walkie-Token': created.memberToken },
      });
      await waitForWsSnapshot(ws);
      const deletedPromise = waitForWsMessage(
        ws,
        (event) => event.type === 'roomDeleted' && event.roomCode === roomCode,
        5_000
      );
      const closePromise = waitForWsClose(ws, 5_000);
      const [deletedEvent, closeResult] = await withRealTimeout(
        Promise.all([deletedPromise, closePromise]),
        5_000
      );
      assert.equal(deletedEvent.roomCode, roomCode);
      assert.equal(closeResult.code, 1000);
      assert.equal(closeResult.reason, 'Room deleted');
      assert.equal(store.getRoomSnapshot(roomCode), null);
    },
    { roomCleanupIntervalMs: 10, roomMaxIdleMs: 5, roomMaxLifetimeMs: 0 },
    {
      policy: {
        roomIdleTtlMs: 5,
        roomMaxLifetimeMs: 0,
        participantHeartbeatTimeoutMs: 10,
      },
    }
  );
});

test('Walkie bridge warns on non-delivered notifications', async () => {
  const prevToken = process.env.KHUU_API_TOKEN;
  const prevWarn = console.warn;
  process.env.KHUU_API_TOKEN = 'walkie-notify-warning-token';
  const warnings: string[] = [];
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };
  try {
    const notifierFetch = (async (): Promise<Response> =>
      new Response('down', { status: 503 })) as typeof fetch;
    await withWalkieServer(
      async ({ baseUrl }) => {
        const { roomCode, creatorToken } = await createAndJoinRoom(
          baseUrl,
          process.env.KHUU_API_TOKEN as string,
          'dev_notifywarn1',
          'dev_notifywarn2'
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
              originalText: 'warn me',
              translatedText: 'warn me',
              inputMode: 'text',
              id: 'msg_notify_warning_1',
            }),
          }
        );
        assert.equal(sendRes.status, 201);
        const deadline = Date.now() + 2_000;
        while (
          !warnings.some((line) =>
            line.includes('Walkie notification not delivered (http_error)')
          ) &&
          Date.now() < deadline
        ) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        assert.ok(
          warnings.some((line) =>
            line.includes('Walkie notification not delivered (http_error)')
          ),
          warnings.join('\n')
        );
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

test('Walkie hub close() closes open clients with 1001 and is idempotent', async () => {
  await withWalkieServer(async ({ wsUrl, store, hub }) => {
    const created = store.createRoom({
      deviceId: 'dev_hubclose001',
      displayName: 'Alex',
      lang: 'en',
    });
    const ws = new WebSocket(`${wsUrl}/ws/walkie?room=${created.room.roomCode}`, {
      headers: { 'X-Walkie-Token': created.memberToken },
    });
    await waitForWsSnapshot(ws);
    const closePromise = waitForWsClose(ws, 2_000);
    hub.close();
    const closeResult = await closePromise;
    assert.equal(closeResult.code, 1001);
    assert.equal(closeResult.reason, 'Server restarting');
    hub.close();
  });
});
