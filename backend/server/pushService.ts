import { withAbortableTimeout, RequestTimeoutError } from './shared/utils/requestResilience.ts';
import type { LanguageCode } from './shared/types/translator.ts';
import type { WalkieMemberSlot } from './shared/types/walkie.ts';
import {
  clampString,
  isValidRoomCode,
  normalizeRoomCode,
} from './shared/utils/walkieLogic.ts';

/**
 * Capability-gated Walkie notification policy.
 *
 * Default (ENABLE_APNS unset/false): no external push delivery at all. Walkie
 * relies on real-time WebSocket presence/broadcast, foreground/background audio
 * session cues, and local ActivityKit Live Activity updates, which are safe on
 * sideloaded/free-account builds without paid APNs certificates.
 *
 * Opt-in (ENABLE_APNS=true): a minimal APNs-style webhook stub posts a small,
 * sanitized, bounded payload to APNS_WEBHOOK_URL with APNS_BEARER_TOKEN. This is
 * not Web Push/VAPID and exposes no HTTP routes or persistent push credentials.
 */

export type PushEnv = Record<string, string | undefined>;

export const DEFAULT_APNS_WEBHOOK_TIMEOUT_MS = 5_000;
const MIN_APNS_WEBHOOK_TIMEOUT_MS = 10;
const MAX_APNS_WEBHOOK_TIMEOUT_MS = 30_000;
const MAX_WEBHOOK_URL_LENGTH = 2048;
const MAX_BEARER_TOKEN_LENGTH = 4096;
const MAX_RESPONSE_TEXT_LENGTH = 16_384;
const MAX_NOTIFICATION_PREVIEW_CHARS = 240;
const MAX_SENDER_NAME_CHARS = 60;
const MAX_IDEMPOTENCY_KEY_LENGTH = 128;
const MESSAGE_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;

function containsControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function containsWhitespaceOrControlChar(value: string): boolean {
  return /\s/.test(value) || containsControlChar(value);
}

export interface ApnsWebhookConfig {
  /** True only when ENABLE_APNS=true (feature flag). */
  enabled: boolean;
  /** True only when enabled and both a safe HTTPS webhook URL and bearer token are valid. */
  configured: boolean;
  webhookUrl: string | null;
  bearerToken: string | null;
  timeoutMs: number;
}

export interface NotificationPolicy {
  /** `realtime-only` is the default and makes zero outbound notification requests. */
  mode: 'realtime-only' | 'apns-webhook';
  apnsEnabled: boolean;
  apnsConfigured: boolean;
  provider: 'none' | 'apns-webhook';
  reason: 'disabled' | 'unconfigured' | 'configured';
  timeoutMs: number;
}

export interface WalkieNotificationInput {
  roomCode: string;
  senderSlot: WalkieMemberSlot;
  recipientSlot: WalkieMemberSlot;
  senderName: string;
  messageId?: string;
  sourceLang?: LanguageCode;
  targetLang?: LanguageCode;
  translatedText: string;
  createdAtMs?: number;
}

export interface WalkieNotificationOptions {
  env?: PushEnv;
  fetchImpl?: typeof fetch;
  nowMs?: number;
}

export type WalkieNotificationFailureReason =
  | 'disabled'
  | 'unconfigured'
  | 'invalid_input'
  | 'timeout'
  | 'network_error'
  | 'http_error'
  | 'malformed_response'
  | 'provider_rejected';

export type WalkieNotificationResult =
  | {
      delivered: true;
      provider: 'apns-webhook';
      status: number;
    }
  | {
      delivered: false;
      reason: WalkieNotificationFailureReason;
      status?: number;
    };

function parseBoundedTimeout(raw: string | undefined): number {
  if (typeof raw !== 'string') return DEFAULT_APNS_WEBHOOK_TIMEOUT_MS;
  const trimmed = raw.trim();
  if (!trimmed) return DEFAULT_APNS_WEBHOOK_TIMEOUT_MS;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return DEFAULT_APNS_WEBHOOK_TIMEOUT_MS;
  return Math.max(
    MIN_APNS_WEBHOOK_TIMEOUT_MS,
    Math.min(MAX_APNS_WEBHOOK_TIMEOUT_MS, Math.floor(parsed))
  );
}

function isApnsFlagEnabled(raw: string | undefined): boolean {
  return typeof raw === 'string' && raw.trim().toLowerCase() === 'true';
}

function isPrivateOrLocalHostname(rawHostname: string): boolean {
  const host = rawHostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local')
  ) {
    return true;
  }
  if (host === '0.0.0.0') return true;
  if (host.includes(':')) {
    if (host === '::1' || host === '::') return true;
    if (
      host.startsWith('fe80:') ||
      host.startsWith('fc') ||
      host.startsWith('fd')
    ) {
      return true;
    }
  }
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const octets = ipv4.slice(1).map((part) => Number(part));
    if (octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
      return true;
    }
    const [a, b] = octets;
    if (a === undefined || b === undefined) return true;
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    ) {
      return true;
    }
  }
  return false;
}

function normalizeWebhookUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_WEBHOOK_URL_LENGTH) return null;
  // Reject whitespace/control characters before URL parsing (prevents parser
  // differentials where embedded tabs/newlines get silently stripped).
  if (containsWhitespaceOrControlChar(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (!parsed.hostname || parsed.username || parsed.password) return null;
  if (parsed.hash) return null;
  if (isPrivateOrLocalHostname(parsed.hostname)) return null;
  return parsed.href;
}

function normalizeBearerToken(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_BEARER_TOKEN_LENGTH) return null;
  if (containsWhitespaceOrControlChar(trimmed)) return null;
  return trimmed;
}

/**
 * Pure, idempotent config resolution for the capability-gated notification
 * provider. Reads the supplied env (defaults to process.env) without caching
 * secrets so tests and runtime toggles always see a consistent policy.
 */
export function resolveApnsConfig(env: PushEnv = process.env): ApnsWebhookConfig {
  const enabled = isApnsFlagEnabled(env.ENABLE_APNS);
  const timeoutMs = parseBoundedTimeout(env.APNS_WEBHOOK_TIMEOUT_MS);
  if (!enabled) {
    return {
      enabled: false,
      configured: false,
      webhookUrl: null,
      bearerToken: null,
      timeoutMs,
    };
  }
  const webhookUrl = normalizeWebhookUrl(env.APNS_WEBHOOK_URL);
  const bearerToken = normalizeBearerToken(env.APNS_BEARER_TOKEN);
  const configured = Boolean(webhookUrl && bearerToken);
  return {
    enabled: true,
    configured,
    webhookUrl: configured ? webhookUrl : null,
    bearerToken: configured ? bearerToken : null,
    timeoutMs,
  };
}

export function isApnsEnabled(env: PushEnv = process.env): boolean {
  return resolveApnsConfig(env).enabled;
}

export function isApnsConfigured(env: PushEnv = process.env): boolean {
  return resolveApnsConfig(env).configured;
}

/**
 * Serializable capability/policy result (never includes webhook URL/token).
 */
export function getNotificationPolicy(
  env: PushEnv = process.env
): NotificationPolicy {
  const config = resolveApnsConfig(env);
  if (!config.enabled) {
    return {
      mode: 'realtime-only',
      apnsEnabled: false,
      apnsConfigured: false,
      provider: 'none',
      reason: 'disabled',
      timeoutMs: config.timeoutMs,
    };
  }
  if (!config.configured) {
    return {
      mode: 'realtime-only',
      apnsEnabled: true,
      apnsConfigured: false,
      provider: 'none',
      reason: 'unconfigured',
      timeoutMs: config.timeoutMs,
    };
  }
  return {
    mode: 'apns-webhook',
    apnsEnabled: true,
    apnsConfigured: true,
    provider: 'apns-webhook',
    reason: 'configured',
    timeoutMs: config.timeoutMs,
  };
}

function sanitizeSlot(value: unknown): WalkieMemberSlot | null {
  return value === 'creator' || value === 'partner' ? value : null;
}

function sanitizeLang(value: unknown): LanguageCode | null {
  return value === 'en' || value === 'et' || value === 'th' ? value : null;
}

function sanitizeNotificationText(raw: unknown, maxChars: number): string {
  if (typeof raw !== 'string') return '';
  let cleaned = '';
  for (const ch of raw) {
    const code = ch.codePointAt(0) ?? 0;
    cleaned += code < 0x20 || code === 0x7f ? ' ' : ch;
  }
  const collapsed = cleaned.replace(/\s+/g, ' ').trim();
  return clampString(collapsed, maxChars);
}

function sanitizeMessageId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!MESSAGE_ID_PATTERN.test(trimmed)) return null;
  return trimmed;
}

interface NormalizedNotificationInput {
  roomCode: string;
  senderSlot: WalkieMemberSlot;
  recipientSlot: WalkieMemberSlot;
  messageId: string | null;
  senderName: string;
  preview: string;
  sourceLang: LanguageCode | null;
  targetLang: LanguageCode | null;
}

function normalizeNotificationInput(
  input: WalkieNotificationInput
): NormalizedNotificationInput | null {
  if (!input || typeof input !== 'object') return null;
  if (typeof input.roomCode !== 'string') return null;
  const roomCode = normalizeRoomCode(input.roomCode);
  if (!isValidRoomCode(roomCode)) return null;
  const senderSlot = sanitizeSlot(input.senderSlot);
  const recipientSlot = sanitizeSlot(input.recipientSlot);
  if (!senderSlot || !recipientSlot || senderSlot === recipientSlot) return null;
  if (typeof input.translatedText !== 'string') return null;
  const preview = sanitizeNotificationText(
    input.translatedText,
    MAX_NOTIFICATION_PREVIEW_CHARS
  );
  if (!preview) return null;
  return {
    roomCode,
    senderSlot,
    recipientSlot,
    messageId: sanitizeMessageId(input.messageId),
    senderName:
      sanitizeNotificationText(input.senderName, MAX_SENDER_NAME_CHARS) ||
      'Khuu',
    preview,
    sourceLang: sanitizeLang(input.sourceLang),
    targetLang: sanitizeLang(input.targetLang),
  };
}

function buildSanitizedPayload(
  input: NormalizedNotificationInput,
  nowMs: number
): Record<string, unknown> {
  const {
    roomCode,
    senderSlot,
    recipientSlot,
    messageId,
    senderName,
    preview,
    sourceLang,
    targetLang,
  } = input;
  return {
    type: 'walkie.message',
    roomCode,
    ...(messageId ? { messageId } : {}),
    senderSlot,
    recipientSlot,
    senderName,
    preview,
    ...(sourceLang ? { sourceLang } : {}),
    ...(targetLang ? { targetLang } : {}),
    createdAtMs: nowMs,
    deepLink: `khuu://walkie?room=${roomCode}`,
  };
}

async function readBoundedResponseText(response: Response): Promise<string> {
  if (!response || typeof response.text !== 'function') return '';
  const text = await response.text();
  if (typeof text !== 'string') return '';
  if (text.length > MAX_RESPONSE_TEXT_LENGTH) {
    return text.slice(0, MAX_RESPONSE_TEXT_LENGTH);
  }
  return text;
}

/**
 * Sends a sanitized Walkie message notification through the optional
 * capability-gated provider. Never throws; returns a structured result.
 *
 * Default env returns `{ delivered: false, reason: 'disabled' }` without
 * performing any network call.
 */
export async function sendWalkieNotification(
  input: WalkieNotificationInput,
  options: WalkieNotificationOptions = {}
): Promise<WalkieNotificationResult> {
  const env = options.env ?? process.env;
  const config = resolveApnsConfig(env);
  if (!config.enabled) {
    return { delivered: false, reason: 'disabled' };
  }
  if (!config.configured || !config.webhookUrl || !config.bearerToken) {
    return { delivered: false, reason: 'unconfigured' };
  }
  const normalized = normalizeNotificationInput(input);
  if (!normalized) {
    return { delivered: false, reason: 'invalid_input' };
  }

  const fetchCandidate = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchCandidate !== 'function') {
    return { delivered: false, reason: 'network_error' };
  }

  const webhookUrl = config.webhookUrl;
  const bearerToken = config.bearerToken;
  const timeoutMs = config.timeoutMs;
  const roomCode = normalized.roomCode;
  const messageId = normalized.messageId;
  const nowRaw = options.nowMs ?? input.createdAtMs ?? Date.now();
  const nowMs = Number.isFinite(nowRaw) ? Math.floor(nowRaw) : Date.now();
  const payload = buildSanitizedPayload(normalized, nowMs);

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    Authorization: `Bearer ${bearerToken}`,
    'User-Agent': 'KhuuNotificationBridge/1',
  };
  if (messageId) {
    headers['Idempotency-Key'] = `walkie:${roomCode}:${normalized.recipientSlot}:${messageId}`.slice(
      0,
      MAX_IDEMPOTENCY_KEY_LENGTH
    );
  }

  try {
    const { status, text } = await withAbortableTimeout(
      async (signal) => {
        const response = await fetchCandidate(webhookUrl, {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
          signal,
        });
        const responseText = await readBoundedResponseText(response);
        return {
          status: Number.isInteger(response.status) ? response.status : 0,
          text: responseText,
        };
      },
      timeoutMs,
      'Walkie notification webhook timed out.'
    );

    if (status < 200 || status >= 300) {
      return { delivered: false, reason: 'http_error', status };
    }

    const trimmed = text.trim();
    if (trimmed) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return { delivered: false, reason: 'malformed_response', status };
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { delivered: false, reason: 'malformed_response', status };
      }
      const body = parsed as Record<string, unknown>;
      if (body.delivered !== undefined && typeof body.delivered !== 'boolean') {
        return { delivered: false, reason: 'malformed_response', status };
      }
      if (body.ok !== undefined && typeof body.ok !== 'boolean') {
        return { delivered: false, reason: 'malformed_response', status };
      }
      if (body.delivered === false || body.ok === false) {
        return { delivered: false, reason: 'provider_rejected', status };
      }
    }

    return { delivered: true, provider: 'apns-webhook', status };
  } catch (err) {
    if (err instanceof RequestTimeoutError) {
      return { delivered: false, reason: 'timeout' };
    }
    return { delivered: false, reason: 'network_error' };
  }
}
