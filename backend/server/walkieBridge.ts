import type http from 'http';
import type { Duplex } from 'stream';
import type { Express, Request, Response } from 'express';
import { WebSocket, WebSocketServer } from 'ws';
import type {
  LanguageCode,
  PartnerLanguage,
  SpeakerGender,
  ToneRegister,
} from './shared/types/translator.ts';
import type { WalkieMemberSlot, WalkieMemberStatus } from './shared/types/walkie.ts';
import {
  SlidingWindowRateLimiter,
  isAllowedWebSocketOrigin,
  safeWsSend,
} from './shared/utils/requestResilience.ts';
import {
  isValidRoomCode,
  normalizeRoomCode,
} from './shared/utils/walkieLogic.ts';
import {
  asyncRoute,
  createWalkieTokenCookieHeader,
  extractWalkieMemberToken,
  getTrustedClientIpFromRequest,
  isServerProduction,
  requireApiAuth,
  wsRawDataToUtf8,
} from './httpSecurity.ts';
import {
  WalkieStoreError,
  type WalkieMemberAuthContext,
  type WalkieStore,
} from './walkieStore.ts';
import {
  sendWalkieNotification,
  type WalkieNotificationOptions,
} from './pushService.ts';

const WALKIE_WS_MAX_PAYLOAD_BYTES = 64 * 1024;
const WALKIE_WS_MAX_BUFFERED_BYTES = 1024 * 1024;
const WALKIE_AUTH_TIMEOUT_MS = 5_000;
const WALKIE_PING_INTERVAL_MS = 25_000;
const DEFAULT_ROOM_CLEANUP_INTERVAL_MS = 60 * 60 * 1000;

interface ConnectedWalkieSocket {
  ws: WebSocket;
  roomCode: string;
  slot: WalkieMemberSlot;
  deviceId: string;
}

export interface WalkieHub {
  registerRoutes: (app: Express) => void;
  handleUpgrade: (
    request: http.IncomingMessage,
    socket: Duplex,
    head: Buffer
  ) => boolean;
  close: () => void;
}

function parseOptionalLang(value: unknown): LanguageCode | undefined {
  return value === 'en' || value === 'et' || value === 'th' ? value : undefined;
}

function parseOptionalPartnerLang(value: unknown): PartnerLanguage | undefined {
  return value === 'en' || value === 'et' ? value : undefined;
}

function parseOptionalTone(value: unknown): ToneRegister | undefined {
  return value === 'couple' || value === 'casual' || value === 'polite'
    ? value
    : undefined;
}

function parseOptionalGender(value: unknown): SpeakerGender | undefined {
  return value === 'male' || value === 'female' || value === 'neutral'
    ? value
    : undefined;
}

function parseOptionalStatus(value: unknown): WalkieMemberStatus | undefined {
  return value === 'online' ||
    value === 'speaking' ||
    value === 'translating' ||
    value === 'offline'
    ? value
    : undefined;
}

function safeParseUrl(req: http.IncomingMessage): URL {
  const host = req.headers.host || 'localhost';
  try {
    return new URL(req.url ?? '/', `http://${host}`);
  } catch {
    return new URL('/', 'http://localhost');
  }
}

function sendStoreError(res: Response, err: unknown): void {
  if (err instanceof WalkieStoreError) {
    res.status(err.status).json({ error: err.message });
    return;
  }
  console.error('[WalkieBridge] Unexpected error:', err);
  res.status(500).json({ error: 'Walkie service encountered an error.' });
}

export interface CreateWalkieHubOptions {
  /** Set to 0 to disable periodic abandoned-room cleanup. */
  roomCleanupIntervalMs?: number;
  /** Optional override for the store's room idle TTL (legacy option name). */
  roomMaxIdleMs?: number;
  /** Optional override for the store's hard max room lifetime. */
  roomMaxLifetimeMs?: number;
  /** Capability-gated notification runtime options (defaults to disabled/no-op). */
  notification?: WalkieNotificationOptions;
}

export function createWalkieHub(
  store: WalkieStore,
  options?: CreateWalkieHubOptions
): WalkieHub {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: WALKIE_WS_MAX_PAYLOAD_BYTES,
  });
  const joinRateLimiter = new SlidingWindowRateLimiter({
    maxRequests: 30,
    windowMs: 60_000,
  });
  const roomRateLimiter = new SlidingWindowRateLimiter({
    maxRequests: 120,
    windowMs: 60_000,
  });
  const mutationRateLimiter = new SlidingWindowRateLimiter({
    maxRequests: 60,
    windowMs: 60_000,
  });

  const enforceLimiter = (
    limiter: SlidingWindowRateLimiter,
    key: string,
    res: Response,
    errorMessage: string
  ): boolean => {
    const verdict = limiter.check(key);
    if (!verdict.allowed) {
      res.set('Retry-After', String(Math.max(1, Math.ceil(verdict.retryAfterMs / 1000))));
      res.status(429).json({ error: errorMessage });
      return false;
    }
    return true;
  };

  const roomSockets = new Map<string, Set<ConnectedWalkieSocket>>();

  const addSocket = (entry: ConnectedWalkieSocket) => {
    let set = roomSockets.get(entry.roomCode);
    if (!set) {
      set = new Set();
      roomSockets.set(entry.roomCode, set);
    }
    set.add(entry);
  };

  const removeSocket = (entry: ConnectedWalkieSocket): boolean => {
    const set = roomSockets.get(entry.roomCode);
    if (!set) return false;
    set.delete(entry);
    let slotStillConnected = false;
    for (const peer of set) {
      if (peer.slot === entry.slot) {
        slotStillConnected = true;
        break;
      }
    }
    if (set.size === 0) {
      roomSockets.delete(entry.roomCode);
    }
    return slotStillConnected;
  };

  const safeBroadcastSend = (ws: WebSocket, raw: string): boolean => {
    if (ws.readyState !== WebSocket.OPEN) return false;
    if (ws.bufferedAmount > WALKIE_WS_MAX_BUFFERED_BYTES) {
      // Slow consumer: drop broadcast payloads instead of buffering unboundedly.
      if (ws.bufferedAmount > WALKIE_WS_MAX_BUFFERED_BYTES * 2) {
        try {
          ws.terminate();
        } catch {
          // Ignore terminate race
        }
      }
      return false;
    }
    return safeWsSend(ws, raw);
  };

  const broadcastToRoom = (
    roomCode: string,
    payload: Record<string, unknown>
  ) => {
    const set = roomSockets.get(roomCode);
    if (!set || set.size === 0) return;
    const raw = JSON.stringify(payload);
    for (const entry of set) {
      safeBroadcastSend(entry.ws, raw);
    }
  };

  const closeRoomSockets = (roomCode: string, reason = 'Room deleted') => {
    const set = roomSockets.get(roomCode);
    if (!set) return;
    roomSockets.delete(roomCode);
    for (const entry of set) {
      try {
        if (entry.ws.readyState === WebSocket.OPEN) {
          entry.ws.close(1000, reason);
        } else {
          entry.ws.terminate();
        }
      } catch {
        // Ignore close race
      }
    }
  };

  const hasActiveSocketForSlot = (
    roomCode: string,
    slot: WalkieMemberSlot
  ): boolean => {
    const set = roomSockets.get(roomCode);
    if (!set) return false;
    for (const entry of set) {
      if (entry.slot === slot && entry.ws.readyState === WebSocket.OPEN) {
        return true;
      }
    }
    return false;
  };

  const closeSocketsForSlot = (
    roomCode: string,
    slot: WalkieMemberSlot,
    reason = 'Token revoked'
  ) => {
    const set = roomSockets.get(roomCode);
    if (!set) return;
    for (const entry of [...set]) {
      if (entry.slot !== slot) continue;
      try {
        if (entry.ws.readyState === WebSocket.OPEN) {
          entry.ws.close(1000, reason);
        } else {
          entry.ws.terminate();
        }
      } catch {
        // Ignore close race
      }
    }
  };

  const touchMemberPresence = (entry: ConnectedWalkieSocket) => {
    try {
      store.touchMemberPresence(entry.roomCode, entry.slot);
    } catch {
      // Ignore heartbeat updates if the room/member vanished concurrently
    }
  };

  const notificationOptions = options?.notification;

  const dispatchWalkieNotification = (
    input: Parameters<typeof sendWalkieNotification>[0]
  ) => {
    // Fire-and-forget: notification failures must never block or reorder
    // real-time WS broadcasts or the HTTP response.
    void sendWalkieNotification(input, notificationOptions)
      .then((result) => {
        if (
          !result.delivered &&
          result.reason !== 'disabled' &&
          result.reason !== 'unconfigured'
        ) {
          console.warn(
            `[WalkieBridge] Walkie notification not delivered (${result.reason}).`
          );
        }
      })
      .catch((err: unknown) => {
        const detail = err instanceof Error ? err.message : 'unknown error';
        console.warn(`[WalkieBridge] Walkie notification dispatch failed: ${detail}`);
      });
  };

  const requireMemberAuth = (
    req: Request,
    res: Response
  ): WalkieMemberAuthContext | null => {
    const code = normalizeRoomCode(String(req.params.code ?? ''));
    if (!isValidRoomCode(code)) {
      res.status(400).json({ error: 'Invalid 6-character room code.' });
      return null;
    }
    const token = extractWalkieMemberToken(req);
    const verified = store.verifyMemberToken(token);
    if (!verified || verified.roomCode !== code) {
      res.status(401).json({ error: 'Valid Walkie room member token required.' });
      return null;
    }
    return verified;
  };

  const registerRoutes = (app: Express) => {
    // Host creates a new 2-device Walkie room (protected by KHUU_API_TOKEN when configured)
    app.post(
      '/api/walkie/rooms',
      requireApiAuth,
      asyncRoute(async (req, res) => {
        const ip = getTrustedClientIpFromRequest(req);
        const verdict = joinRateLimiter.check(ip);
        if (!verdict.allowed) {
          res.status(429).json({ error: 'Too many room requests. Please wait.' });
          return;
        }
        try {
          const body = (req.body ?? {}) as Record<string, unknown>;
          const created = store.createRoom({
            deviceId: typeof body.deviceId === 'string' ? body.deviceId : undefined,
            displayName:
              typeof body.displayName === 'string' ? body.displayName : undefined,
            roomName: typeof body.roomName === 'string' ? body.roomName : undefined,
            lang: parseOptionalLang(body.lang),
            uiLocale: parseOptionalLang(body.uiLocale),
            gender: parseOptionalGender(body.gender),
            tone: parseOptionalTone(body.tone),
            partnerLanguage: parseOptionalPartnerLang(body.partnerLanguage),
          });
          res.setHeader(
            'Set-Cookie',
            createWalkieTokenCookieHeader(created.memberToken, isServerProduction())
          );
          res.status(201).json(created);
        } catch (err) {
          sendStoreError(res, err);
        }
      })
    );

    // Partner joins an existing room by 6-char code (QR scan / invite link — no global token required)
    app.post(
      '/api/walkie/rooms/:code/join',
      asyncRoute(async (req, res) => {
        const ip = getTrustedClientIpFromRequest(req);
        const verdict = joinRateLimiter.check(ip);
        if (!verdict.allowed) {
          res.status(429).json({ error: 'Too many join attempts. Please wait.' });
          return;
        }
        try {
          const body = (req.body ?? {}) as Record<string, unknown>;
          const existingToken =
            typeof body.memberToken === 'string'
              ? body.memberToken
              : extractWalkieMemberToken(req) ?? undefined;
          const joined = store.joinRoom({
            roomCode: String(req.params.code ?? ''),
            deviceId: typeof body.deviceId === 'string' ? body.deviceId : undefined,
            memberToken: existingToken,
            displayName:
              typeof body.displayName === 'string' ? body.displayName : undefined,
            lang: parseOptionalLang(body.lang),
            uiLocale: parseOptionalLang(body.uiLocale),
            gender: parseOptionalGender(body.gender),
          });
          const partnerMember = joined.members[joined.slot];
          broadcastToRoom(joined.room.roomCode, {
            type: 'roomUpdated',
            room: joined.room,
          });
          if (partnerMember) {
            broadcastToRoom(joined.room.roomCode, {
              type: 'memberUpdated',
              member: partnerMember,
            });
          }
          res.setHeader(
            'Set-Cookie',
            createWalkieTokenCookieHeader(joined.memberToken, isServerProduction())
          );
          res.json(joined);
        } catch (err) {
          sendStoreError(res, err);
        }
      })
    );

    app.get(
      '/api/walkie/rooms/:code',
      asyncRoute(async (req, res) => {
        const member = requireMemberAuth(req, res);
        if (!member) return;
        const snapshot = store.getRoomSnapshot(member.roomCode);
        if (!snapshot) {
          res.status(404).json({ error: 'Room not found.' });
          return;
        }
        res.json({ ...snapshot, slot: member.slot });
      })
    );

    app.patch(
      '/api/walkie/rooms/:code',
      asyncRoute(async (req, res) => {
        const member = requireMemberAuth(req, res);
        if (!member) return;
        const ip = getTrustedClientIpFromRequest(req);
        if (
          !enforceLimiter(
            mutationRateLimiter,
            `${ip}:${member.roomCode}`,
            res,
            'Too many room updates. Please slow down.'
          )
        ) {
          return;
        }
        try {
          const body = (req.body ?? {}) as Record<string, unknown>;
          const room = store.updateRoomMeta(member.roomCode, {
            name: typeof body.name === 'string' ? body.name : undefined,
            tone: parseOptionalTone(body.tone),
            partnerLanguage: parseOptionalPartnerLang(body.partnerLanguage),
          });
          broadcastToRoom(member.roomCode, { type: 'roomUpdated', room });
          res.json({ room });
        } catch (err) {
          sendStoreError(res, err);
        }
      })
    );

    app.patch(
      '/api/walkie/rooms/:code/member',
      asyncRoute(async (req, res) => {
        const member = requireMemberAuth(req, res);
        if (!member) return;
        const ip = getTrustedClientIpFromRequest(req);
        if (
          !enforceLimiter(
            mutationRateLimiter,
            `${ip}:${member.roomCode}`,
            res,
            'Too many member updates. Please slow down.'
          )
        ) {
          return;
        }
        try {
          const body = (req.body ?? {}) as Record<string, unknown>;
          const updated = store.upsertMember({
            roomCode: member.roomCode,
            slot: member.slot,
            displayName:
              typeof body.displayName === 'string' ? body.displayName : undefined,
            lang: parseOptionalLang(body.lang),
            uiLocale: parseOptionalLang(body.uiLocale),
            gender: parseOptionalGender(body.gender),
            status: parseOptionalStatus(body.status),
            voiceAutoPlay:
              typeof body.voiceAutoPlay === 'boolean'
                ? body.voiceAutoPlay
                : undefined,
          });
          broadcastToRoom(member.roomCode, {
            type: 'memberUpdated',
            member: updated,
          });
          res.json({ member: updated });
        } catch (err) {
          sendStoreError(res, err);
        }
      })
    );

    app.post(
      '/api/walkie/rooms/:code/token/rotate',
      asyncRoute(async (req, res) => {
        const member = requireMemberAuth(req, res);
        if (!member) return;
        const ip = getTrustedClientIpFromRequest(req);
        if (
          !enforceLimiter(
            mutationRateLimiter,
            `${ip}:${member.roomCode}`,
            res,
            'Too many token rotation requests. Please slow down.'
          )
        ) {
          return;
        }
        try {
          const rotated = store.rotateMemberToken(member.roomCode, member.slot);
          res.setHeader(
            'Set-Cookie',
            createWalkieTokenCookieHeader(rotated.memberToken, isServerProduction())
          );
          res.json(rotated);
        } catch (err) {
          sendStoreError(res, err);
        }
      })
    );

    app.post(
      '/api/walkie/rooms/:code/token/revoke',
      asyncRoute(async (req, res) => {
        const member = requireMemberAuth(req, res);
        if (!member) return;
        const ip = getTrustedClientIpFromRequest(req);
        if (
          !enforceLimiter(
            mutationRateLimiter,
            `${ip}:${member.roomCode}`,
            res,
            'Too many token revocation requests. Please slow down.'
          )
        ) {
          return;
        }
        const body = (req.body ?? {}) as Record<string, unknown>;
        const requestedSlot =
          body.slot === 'creator' || body.slot === 'partner'
            ? body.slot
            : undefined;
        // Creator may revoke the partner token (kick); partners may only revoke
        // their own token. Creator tokens can be rotated, never revoked in place
        // (room deletion is the creator's explicit teardown path).
        if (requestedSlot === 'creator') {
          res.status(403).json({
            error: 'Only the room creator can revoke a partner token; rotate creator tokens instead.',
          });
          return;
        }
        const targetSlot: WalkieMemberSlot = 'partner';
        try {
          const revoked = store.revokeMemberToken(member.roomCode, targetSlot);
          broadcastToRoom(member.roomCode, {
            type: 'memberUpdated',
            member: revoked,
          });
          closeSocketsForSlot(member.roomCode, targetSlot, 'Token revoked');
          res.json({ ok: true, slot: targetSlot });
        } catch (err) {
          sendStoreError(res, err);
        }
      })
    );

    app.post(
      '/api/walkie/rooms/:code/messages',
      asyncRoute(async (req, res) => {
        const member = requireMemberAuth(req, res);
        if (!member) return;
        const ip = getTrustedClientIpFromRequest(req);
        if (!roomRateLimiter.check(`${ip}:${member.roomCode}`).allowed) {
          res.status(429).json({ error: 'Too many messages. Please slow down.' });
          return;
        }
        try {
          const body = (req.body ?? {}) as Record<string, unknown>;
          const snapshotBefore = store.getRoomSnapshot(member.roomCode);
          const myMember = snapshotBefore?.members[member.slot];
          const senderName =
            typeof body.senderName === 'string' && body.senderName.trim()
              ? body.senderName.trim()
              : myMember?.displayName || 'Khuu';

          const { message, room, replayed } = store.createMessage({
            roomCode: member.roomCode,
            senderSlot: member.slot,
            senderDeviceId: member.deviceId,
            senderName,
            sourceLang: parseOptionalLang(body.sourceLang) ?? myMember?.lang ?? 'en',
            targetLang: parseOptionalLang(body.targetLang) ?? 'th',
            originalText:
              typeof body.originalText === 'string' ? body.originalText : '',
            translatedText:
              typeof body.translatedText === 'string' ? body.translatedText : '',
            phonetic: typeof body.phonetic === 'string' ? body.phonetic : '',
            tone: parseOptionalTone(body.tone),
            inputMode: body.inputMode === 'text' ? 'text' : 'voice',
            id: typeof body.id === 'string' ? body.id : undefined,
            clientCreatedAtMs:
              typeof body.clientCreatedAtMs === 'number'
                ? body.clientCreatedAtMs
                : undefined,
          });

          if (replayed) {
            // Idempotent retry: the original request already broadcast and
            // dispatched notifications. Return the existing message without
            // replaying either side effect.
            res.status(200).json({ message, room, replayed: true });
            return;
          }

          broadcastToRoom(member.roomCode, {
            type: 'messageCreated',
            message,
            room,
          });

          const partnerSlot: WalkieMemberSlot =
            member.slot === 'creator' ? 'partner' : 'creator';
          const partnerMember = snapshotBefore?.members[partnerSlot];
          if (
            partnerMember &&
            !hasActiveSocketForSlot(member.roomCode, partnerSlot)
          ) {
            dispatchWalkieNotification({
              roomCode: member.roomCode,
              senderSlot: member.slot,
              recipientSlot: partnerSlot,
              senderName: message.senderName,
              messageId: message.id,
              sourceLang: message.sourceLang,
              targetLang: message.targetLang,
              translatedText: message.translatedText,
              createdAtMs:
                message.serverCreatedAtMs ?? message.clientCreatedAtMs,
            });
          }

          res.status(201).json({ message, room });
        } catch (err) {
          sendStoreError(res, err);
        }
      })
    );

    app.patch(
      '/api/walkie/rooms/:code/messages/:id',
      asyncRoute(async (req, res) => {
        const member = requireMemberAuth(req, res);
        if (!member) return;
        const ip = getTrustedClientIpFromRequest(req);
        if (
          !enforceLimiter(
            mutationRateLimiter,
            `${ip}:${member.roomCode}`,
            res,
            'Too many message edits. Please slow down.'
          )
        ) {
          return;
        }
        try {
          const body = (req.body ?? {}) as Record<string, unknown>;
          const message = store.correctMessage({
            roomCode: member.roomCode,
            messageId: String(req.params.id ?? ''),
            senderSlot: member.slot,
            originalText:
              typeof body.originalText === 'string' ? body.originalText : '',
            translatedText:
              typeof body.translatedText === 'string' ? body.translatedText : '',
            phonetic: typeof body.phonetic === 'string' ? body.phonetic : '',
          });
          broadcastToRoom(member.roomCode, { type: 'messageUpdated', message });
          res.json({ message });
        } catch (err) {
          sendStoreError(res, err);
        }
      })
    );

    app.delete(
      '/api/walkie/rooms/:code/messages',
      asyncRoute(async (req, res) => {
        const member = requireMemberAuth(req, res);
        if (!member) return;
        const ip = getTrustedClientIpFromRequest(req);
        if (
          !enforceLimiter(
            mutationRateLimiter,
            `${ip}:${member.roomCode}`,
            res,
            'Too many message clear requests. Please slow down.'
          )
        ) {
          return;
        }
        try {
          store.clearMessages(member.roomCode);
          broadcastToRoom(member.roomCode, { type: 'messagesCleared' });
          res.json({ ok: true });
        } catch (err) {
          sendStoreError(res, err);
        }
      })
    );

    app.delete(
      '/api/walkie/rooms/:code',
      asyncRoute(async (req, res) => {
        const member = requireMemberAuth(req, res);
        if (!member) return;
        const ip = getTrustedClientIpFromRequest(req);
        if (
          !enforceLimiter(
            mutationRateLimiter,
            `${ip}:${member.roomCode}`,
            res,
            'Too many room update requests. Please slow down.'
          )
        ) {
          return;
        }
        if (member.slot !== 'creator') {
          res.status(403).json({ error: 'Only the room creator can delete a room.' });
          return;
        }
        try {
          store.deleteRoom(member.roomCode, member.slot);
          broadcastToRoom(member.roomCode, {
            type: 'roomDeleted',
            roomCode: member.roomCode,
          });
          closeRoomSockets(member.roomCode);
          res.json({ ok: true });
        } catch (err) {
          sendStoreError(res, err);
        }
      })
    );

  };

  const roomCleanupIntervalMs =
    options?.roomCleanupIntervalMs ?? DEFAULT_ROOM_CLEANUP_INTERVAL_MS;
  const cleanupTimer =
    roomCleanupIntervalMs > 0
      ? setInterval(() => {
          try {
            const policy = store.getPolicy();
            const idleTtlMs = options?.roomMaxIdleMs ?? policy.roomIdleTtlMs;
            const maxLifetimeMs =
              options?.roomMaxLifetimeMs ?? policy.roomMaxLifetimeMs;
            const report = store.cleanupExpiredRooms({
              // Explicit 0 disables room deletion while still expiring stale presence.
              roomIdleTtlMs: idleTtlMs > 0 ? idleTtlMs : 0,
              roomMaxLifetimeMs: maxLifetimeMs > 0 ? maxLifetimeMs : 0,
            });
            for (const expired of report.expiredPresence) {
              broadcastToRoom(expired.roomCode, {
                type: 'memberUpdated',
                member: expired.member,
              });
            }
            for (const roomCode of report.deletedRoomCodes) {
              broadcastToRoom(roomCode, { type: 'roomDeleted', roomCode });
              closeRoomSockets(roomCode);
            }
          } catch (err) {
            console.warn('[WalkieBridge] Room session cleanup failed:', err);
          }
        }, roomCleanupIntervalMs)
      : null;
  cleanupTimer?.unref?.();

  wss.on('connection', (ws: WebSocket, req: http.IncomingMessage) => {
    let authed: ConnectedWalkieSocket | null = null;
    let missedPongs = 0;
    const reqUrl = safeParseUrl(req);
    const expectedRoomCode = normalizeRoomCode(
      String(reqUrl.searchParams.get('room') ?? '')
    );

    const completeAuth = (ctx: WalkieMemberAuthContext): boolean => {
      if (authed) return true;
      const snapshot = store.getRoomSnapshot(ctx.roomCode);
      if (!snapshot) {
        safeWsSend(ws, JSON.stringify({ type: 'error', error: 'Room not found.' }));
        ws.close(1008, 'Room not found');
        return false;
      }
      authed = {
        ws,
        roomCode: ctx.roomCode,
        slot: ctx.slot,
        deviceId: ctx.deviceId,
      };
      addSocket(authed);
      try {
        const member = store.upsertMember({
          roomCode: ctx.roomCode,
          slot: ctx.slot,
          status: 'online',
        });
        broadcastToRoom(ctx.roomCode, { type: 'memberUpdated', member });
      } catch {
        // Ignore if room vanished concurrently
      }
      const fresh = store.getRoomSnapshot(ctx.roomCode);
      if (fresh) {
        safeWsSend(
          ws,
          JSON.stringify({
            type: 'snapshot',
            room: fresh.room,
            slot: ctx.slot,
            members: fresh.members,
            messages: fresh.messages,
          })
        );
      }
      return true;
    };

    // Allow header-based auth immediately on connect (native iOS)
    const headerToken = extractWalkieMemberToken(req);
    if (headerToken) {
      const verified = store.verifyMemberToken(headerToken);
      if (verified && verified.roomCode === expectedRoomCode) {
        completeAuth(verified);
      } else if (verified) {
        safeWsSend(
          ws,
          JSON.stringify({ type: 'error', error: 'Room code does not match member token.' })
        );
        ws.close(1008, 'Room mismatch');
        return;
      }
    }

    const authTimer = setTimeout(() => {
      if (!authed && ws.readyState === WebSocket.OPEN) {
        safeWsSend(
          ws,
          JSON.stringify({ type: 'error', error: 'Walkie authentication timed out.' })
        );
        ws.close(1008, 'Authentication timeout');
      }
    }, WALKIE_AUTH_TIMEOUT_MS);
    authTimer.unref?.();

    const pingTimer = setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (missedPongs >= 2) {
        ws.terminate();
        return;
      }
      missedPongs += 1;
      try {
        ws.ping();
      } catch {
        // Ignore ping errors on closing socket
      }
    }, WALKIE_PING_INTERVAL_MS);
    pingTimer.unref?.();

    ws.on('pong', () => {
      missedPongs = 0;
      if (authed) touchMemberPresence(authed);
    });

    ws.on('message', (raw) => {
      missedPongs = 0;
      if (authed) touchMemberPresence(authed);
      let parsed: unknown;
      try {
        parsed = JSON.parse(wsRawDataToUtf8(raw));
      } catch {
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      const msg = parsed as Record<string, unknown>;

      if (msg.type === 'ping') {
        safeWsSend(ws, JSON.stringify({ type: 'pong' }));
        return;
      }

      if (msg.type === 'auth') {
        const token =
          typeof msg.memberToken === 'string' ? msg.memberToken.trim() : '';
        const verified = store.verifyMemberToken(token);
        if (!verified || verified.roomCode !== expectedRoomCode) {
          safeWsSend(
            ws,
            JSON.stringify({ type: 'error', error: 'Invalid Walkie member token.' })
          );
          ws.close(1008, 'Invalid token');
          return;
        }
        clearTimeout(authTimer);
        completeAuth(verified);
        return;
      }

      if (!authed) return;

      if (msg.type === 'presence') {
        const status = parseOptionalStatus(msg.status);
        if (!status) return;
        try {
          const member = store.upsertMember({
            roomCode: authed.roomCode,
            slot: authed.slot,
            status,
          });
          broadcastToRoom(authed.roomCode, { type: 'memberUpdated', member });
        } catch {
          // Ignore presence update error
        }
      }
    });

    const cleanup = () => {
      clearTimeout(authTimer);
      clearInterval(pingTimer);
      if (!authed) return;
      const entry = authed;
      authed = null;
      const stillConnected = removeSocket(entry);
      if (!stillConnected) {
        try {
          const member = store.upsertMember({
            roomCode: entry.roomCode,
            slot: entry.slot,
            status: 'offline',
          });
          broadcastToRoom(entry.roomCode, { type: 'memberUpdated', member });
        } catch {
          // Ignore if room deleted or store closed
        }
      }
    };

    ws.on('close', cleanup);
    ws.on('error', cleanup);
  });

  const handleUpgrade = (
    request: http.IncomingMessage,
    socket: Duplex,
    head: Buffer
  ): boolean => {
    const url = safeParseUrl(request);
    if (url.pathname !== '/ws/walkie') {
      return false;
    }
    const roomParam = normalizeRoomCode(
      String(url.searchParams.get('room') ?? '')
    );
    if (!isValidRoomCode(roomParam)) {
      try {
        socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
        socket.destroy();
      } catch {
        // Ignore socket destroy race
      }
      return true;
    }
    if (socket.destroyed) return true;

    const isProduction = isServerProduction();
    if (
      !isAllowedWebSocketOrigin({
        originHeader:
          typeof request.headers.origin === 'string'
            ? request.headers.origin
            : undefined,
        hostHeader:
          typeof request.headers.host === 'string'
            ? request.headers.host
            : undefined,
        allowedOriginsEnv: process.env.ALLOWED_WS_ORIGINS,
        isProduction,
      })
    ) {
      try {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        socket.destroy();
      } catch {
        // Ignore socket destroy race
      }
      return true;
    }

    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit('connection', ws, request);
    });
    return true;
  };

  const close = () => {
    if (cleanupTimer) {
      clearInterval(cleanupTimer);
    }
    for (const client of wss.clients) {
      try {
        if (client.readyState === WebSocket.OPEN) {
          client.close(1001, 'Server restarting');
        } else {
          client.terminate();
        }
      } catch {
        // Ignore close race
      }
    }
    roomSockets.clear();
    try {
      wss.close();
    } catch {
      // Ignore wss close race
    }
  };

  return { registerRoutes, handleUpgrade, close };
}
