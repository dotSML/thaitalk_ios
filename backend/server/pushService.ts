import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import * as webpush from 'web-push';
import { withTimeout } from './shared/utils/requestResilience.ts';
import {
  clampString,
  isValidRoomCode,
  normalizeAllowedPushEndpoint,
  normalizeRoomCode,
  sanitizeVapidKey,
  sanitizeVapidSubject,
} from './shared/utils/walkieLogic.ts';

interface VapidState {
  publicKey: string;
  privateKey: string;
  subject: string;
  persistent: boolean;
}

const SERVER_ROOT_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..'
);

function resolveVapidKeysFile(): string {
  const custom = process.env.VAPID_KEYS_PATH?.trim();
  if (custom) {
    return path.resolve(custom);
  }
  return path.resolve(SERVER_ROOT_DIR, '.vapid-keys.json');
}

let cachedVapid: VapidState | null = null;

function loadOrCreateDiskVapidKeys(): {
  publicKey: string;
  privateKey: string;
  persistent: boolean;
} {
  const vapidFile = resolveVapidKeysFile();
  try {
    if (fs.existsSync(vapidFile)) {
      const raw = JSON.parse(fs.readFileSync(vapidFile, 'utf8')) as {
        publicKey?: string;
        privateKey?: string;
      };
      const cleanPub = sanitizeVapidKey(raw.publicKey);
      const cleanPriv = sanitizeVapidKey(raw.privateKey);
      if (cleanPub && cleanPriv) {
        return {
          publicKey: cleanPub,
          privateKey: cleanPriv,
          persistent: true,
        };
      }
    }
  } catch {
    // Regenerate below if unreadable
  }

  const generated = webpush.generateVAPIDKeys();
  const tempFile = `${vapidFile}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(vapidFile), { recursive: true });
    fs.writeFileSync(
      tempFile,
      JSON.stringify(
        {
          publicKey: generated.publicKey,
          privateKey: generated.privateKey,
          createdAt: new Date().toISOString(),
        },
        null,
        2
      ),
      { encoding: 'utf8', mode: 0o600 }
    );
    fs.renameSync(tempFile, vapidFile);
    return {
      publicKey: generated.publicKey,
      privateKey: generated.privateKey,
      persistent: true,
    };
  } catch {
    try {
      fs.unlinkSync(tempFile);
    } catch {
      // Ignore cleanup error
    }
    return {
      publicKey: generated.publicKey,
      privateKey: generated.privateKey,
      persistent: false,
    };
  }
}

function ensureVapidKeys(): VapidState {
  if (cachedVapid) return cachedVapid;

  const envPublic = sanitizeVapidKey(process.env.VAPID_PUBLIC_KEY);
  const envPrivate = sanitizeVapidKey(process.env.VAPID_PRIVATE_KEY);
  const envSubject = sanitizeVapidSubject(process.env.VAPID_SUBJECT);

  if (envPublic && envPrivate) {
    try {
      webpush.setVapidDetails(envSubject, envPublic, envPrivate);
      cachedVapid = {
        publicKey: envPublic,
        privateKey: envPrivate,
        subject: envSubject,
        persistent: true,
      };
      return cachedVapid;
    } catch (err) {
      console.warn('Invalid env VAPID config, falling back to local VAPID keys:', err);
    }
  }

  const diskKeys = loadOrCreateDiskVapidKeys();
  try {
    webpush.setVapidDetails(envSubject, diskKeys.publicKey, diskKeys.privateKey);
    cachedVapid = {
      publicKey: diskKeys.publicKey,
      privateKey: diskKeys.privateKey,
      subject: envSubject,
      persistent: diskKeys.persistent,
    };
  } catch {
    const safeSubject = 'mailto:notifications@khuu.app';
    webpush.setVapidDetails(safeSubject, diskKeys.publicKey, diskKeys.privateKey);
    cachedVapid = {
      publicKey: diskKeys.publicKey,
      privateKey: diskKeys.privateKey,
      subject: safeSubject,
      persistent: diskKeys.persistent,
    };
  }
  return cachedVapid;
}

export function getVapidPublicKeyInfo(): {
  publicKey: string;
  persistent: boolean;
} {
  const state = ensureVapidKeys();
  return {
    publicKey: state.publicKey,
    persistent: state.persistent,
  };
}

export interface SendPushInput {
  endpoint: string;
  p256dh: string;
  auth: string;
  title: string;
  body: string;
  roomCode: string;
  lang: 'en' | 'et' | 'th';
  tag: string;
  forceShow?: boolean;
}

export async function sendWalkiePushNotification(
  input: SendPushInput
): Promise<{ ok: boolean; expired?: boolean; statusCode?: number; error?: string }> {
  const normalizedEndpoint = normalizeAllowedPushEndpoint(input.endpoint);
  if (!normalizedEndpoint) {
    return { ok: false, error: 'Push endpoint is not a recognized browser push service.' };
  }

  const cleanRoom = normalizeRoomCode(input.roomCode);
  if (!isValidRoomCode(cleanRoom)) {
    return { ok: false, error: 'Invalid room code.' };
  }

  const p256dh = clampString(input.p256dh, 256);
  const auth = clampString(input.auth, 128);
  if (!p256dh || !auth) {
    return { ok: false, error: 'Missing push encryption keys.' };
  }

  ensureVapidKeys();

  const payload = JSON.stringify({
    title: clampString(input.title, 120) || 'Khuu',
    body: clampString(input.body, 280) || 'New translated message',
    roomCode: cleanRoom,
    url: `/?mode=walkie&room=${encodeURIComponent(cleanRoom)}`,
    lang: input.lang,
    tag: clampString(input.tag, 64) || `khuu-${cleanRoom}`,
    forceShow: Boolean(input.forceShow),
  });

  try {
    await withTimeout(
      webpush.sendNotification(
        {
          endpoint: normalizedEndpoint,
          keys: { p256dh, auth },
        },
        payload,
        {
          TTL: 60 * 60 * 24,
          urgency: 'high',
        }
      ),
      12_000,
      'Push notification service timed out.'
    );
    return { ok: true };
  } catch (err: unknown) {
    const statusCode =
      typeof err === 'object' && err !== null && 'statusCode' in err
        ? Number((err as { statusCode?: number }).statusCode)
        : 0;
    if (statusCode === 404 || statusCode === 410) {
      return {
        ok: false,
        expired: true,
        statusCode,
        error: 'Push subscription expired. Re-enable alerts on this device.',
      };
    }
    const rawBody =
      typeof err === 'object' && err !== null && 'body' in err
        ? (err as { body?: unknown }).body
        : undefined;
    const detail = (typeof rawBody === 'string' ? rawBody : '').slice(0, 140);
    console.warn('Web Push delivery skipped:', statusCode || err, detail);
    return {
      ok: false,
      statusCode: statusCode || undefined,
      error: statusCode
        ? `Push service rejected delivery (${statusCode}). Try disabling and re-enabling alerts.`
        : 'Push notification could not be delivered.',
    };
  }
}
