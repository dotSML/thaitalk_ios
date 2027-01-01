import crypto from 'crypto';
import type http from 'http';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import {
  SlidingWindowRateLimiter,
  isAllowedWebSocketOrigin,
  resolveTrustedClientIp,
} from './shared/utils/requestResilience.ts';

const WALKIE_COOKIE_NAME = 'khuu_walkie_token';
const WALKIE_COOKIE_MAX_AGE_SEC = 60 * 60 * 24 * 30; // 30 days
const MAX_ORIGIN_HEADER_LENGTH = 2048;
const DEFAULT_MAX_HEADER_VALUE_LENGTH = 4096;
const MAX_WS_RATE_LIMIT_KEY_LENGTH = 128;
const DEFAULT_WS_RATE_LIMIT_MAX_KEYS = 1024;

export function isApiAuthConfigured(): boolean {
  const raw = process.env.KHUU_API_TOKEN;
  return typeof raw === 'string' && raw.trim().length > 0;
}

/**
 * In production a blank KHUU_API_TOKEN is a misconfiguration: protected API routes
 * return 503 and protected WebSocket upgrades are rejected (fail closed). Development
 * keeps the legacy unauthenticated behavior unless a token is configured.
 */
export function isProductionAuthMisconfigured(): boolean {
  return isServerProduction() && !isApiAuthConfigured();
}

const LEGACY_WALKIE_TOKEN_WARN_INTERVAL_MS = 60_000;
const lastLegacyWalkieWarnByContext = new Map<string, number>();

/**
 * Opt-in legacy rollout flag: when set to "1", Walkie member tokens are still
 * accepted on AI/live routes (with a throttled warning). Default is deny.
 */
export function isLegacyWalkieTokenForAiAllowed(): boolean {
  return process.env.ALLOW_WALKIE_TOKEN_FOR_AI === '1';
}

/**
 * Logs a throttled warning when the deprecated Walkie-token bridge is used so
 * operators can see remaining old clients before removing the flag.
 */
export function warnLegacyWalkieTokenUse(
  context: string,
  nowMs: number = Date.now()
): void {
  const key = context.slice(0, 64);
  const last = lastLegacyWalkieWarnByContext.get(key) ?? 0;
  if (nowMs - last < LEGACY_WALKIE_TOKEN_WARN_INTERVAL_MS) return;
  lastLegacyWalkieWarnByContext.set(key, nowMs);
  console.warn(
    `[Khuu Security] Walkie member token accepted on ${key} via deprecated ALLOW_WALKIE_TOKEN_FOR_AI=1. ` +
      'Migrate clients to send KHUU_API_TOKEN Bearer auth and unset the flag.'
  );
}

function sha256Buffer(value: string): Buffer {
  return crypto.createHash('sha256').update(value, 'utf8').digest();
}

export function verifyApiToken(candidate: string | null | undefined): boolean {
  const configured = process.env.KHUU_API_TOKEN?.trim();
  if (!configured) return !isServerProduction();
  if (typeof candidate !== 'string') return false;
  const trimmed = candidate.trim();
  if (!trimmed) return false;
  return crypto.timingSafeEqual(
    sha256Buffer(trimmed),
    sha256Buffer(configured)
  );
}

export function parseCookieHeader(
  cookieHeader: string | string[] | undefined
): Record<string, string> {
  const raw = Array.isArray(cookieHeader)
    ? cookieHeader.join('; ')
    : cookieHeader;
  if (typeof raw !== 'string' || !raw.trim()) return {};
  const out: Record<string, string> = {};
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (key) {
      out[key] = val;
    }
  }
  return out;
}

export function createWalkieTokenCookieHeader(
  memberToken: string,
  isProduction: boolean
): string {
  const parts = [
    `${WALKIE_COOKIE_NAME}=${memberToken.trim()}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${WALKIE_COOKIE_MAX_AGE_SEC}`,
  ];
  if (isProduction) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

export function extractBearerToken(
  req: Pick<http.IncomingMessage, 'headers'>
): string | null {
  const raw = req.headers.authorization;
  if (typeof raw !== 'string') return null;
  if (!raw.startsWith('Bearer ')) return null;
  const token = raw.slice('Bearer '.length).trim();
  return token.length > 0 ? token : null;
}

export function extractWalkieMemberToken(
  req: Pick<http.IncomingMessage, 'headers'>
): string | null {
  const headerVal = req.headers['x-walkie-token'];
  if (typeof headerVal === 'string' && headerVal.trim()) {
    return headerVal.trim();
  }
  const cookies = parseCookieHeader(req.headers.cookie);
  const cookieToken = cookies[WALKIE_COOKIE_NAME];
  if (cookieToken) {
    return cookieToken;
  }
  return extractBearerToken(req);
}

export function isAuthorizedApiRequest(
  req: Pick<http.IncomingMessage, 'headers'>
): boolean {
  if (!isApiAuthConfigured()) return !isServerProduction();
  const bearer = extractBearerToken(req);
  return Boolean(bearer && verifyApiToken(bearer));
}

export function requireApiAuth(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  if (isProductionAuthMisconfigured()) {
    res.status(503).json({
      error: 'Server auth not configured.',
      authRequired: true,
    });
    return;
  }
  if (isAuthorizedApiRequest(req)) {
    next();
    return;
  }
  res.status(401).json({
    error: 'Authentication required.',
    authRequired: true,
  });
}

export function isServerProduction(): boolean {
  return (
    process.env.NODE_ENV === 'production' ||
    (process.env.NODE_ENV !== 'development' &&
      process.env.npm_lifecycle_event === 'start')
  );
}

export function getTrustedClientIpFromRequest(
  req: Pick<http.IncomingMessage, 'headers' | 'socket'> & { ip?: string }
): string {
  const trustCloudflare = process.env.TRUST_CLOUDFLARE === '1';
  const trustProxy =
    process.env.TRUST_PROXY === '1' || Boolean(process.env.K_SERVICE)
      ? true
      : process.env.TRUST_PROXY === '0'
      ? false
      : undefined;

  return resolveTrustedClientIp({
    headers: req.headers,
    remoteAddress: req.socket?.remoteAddress || req.ip,
    trustCloudflare,
    trustProxy,
  });
}

export function createResponseAbortController(res: Response): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) {
      controller.abort(new Error('Client disconnected.'));
    }
  };
  res.on('close', onClose);
  return {
    signal: controller.signal,
    cleanup: () => {
      res.removeListener('close', onClose);
    },
  };
}

export function securityHeadersMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Permissions-Policy', 'geolocation=(), payment=()');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self'; connect-src 'self' ws: wss: https:; frame-ancestors 'self'"
  );
  const forwardedProto = req.headers['x-forwarded-proto'];
  const proto = Array.isArray(forwardedProto) ? forwardedProto[0] : forwardedProto;
  if (req.secure || (typeof proto === 'string' && proto.split(',')[0]?.trim() === 'https')) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
}

export function asyncRoute(
  handler: (req: Request, res: Response) => Promise<unknown>
): RequestHandler {
  return (req, res, next) => {
    void handler(req, res).catch(next);
  };
}

export function wsRawDataToUtf8(raw: Buffer | ArrayBuffer | Buffer[]): string {
  if (Buffer.isBuffer(raw)) return raw.toString('utf8');
  if (Array.isArray(raw)) return Buffer.concat(raw).toString('utf8');
  return Buffer.from(raw).toString('utf8');
}

// MARK: - WebSocket framing, origin, upgrade, and connection hardening

/**
 * Soniox enforces a hard 2,097,144-byte WebSocket message/stream ceiling. The
 * live gateway caps inbound frames at 512 KiB and negotiated KPA1 binary audio
 * payloads at 256 KiB, so every accepted input stays far below that ceiling
 * both as raw bytes (262,144 <= 2,097,144, ~8x headroom) and if re-encoded as
 * base64 JSON (`ceil(262,144 / 3) * 4 = 349,528` base64 chars + envelope <=
 * 350,552 bytes, ~6x below 2,097,144 and below the 524,288 inbound frame cap).
 */
export const SONIOX_WS_HARD_MAX_PAYLOAD_BYTES = 2_097_144;
export const MAX_LIVE_WS_INBOUND_FRAME_BYTES = 512 * 1024;
export const MAX_LIVE_WS_BINARY_AUDIO_BYTES = 256 * 1024;

/**
 * KPA1 raw PCM16LE binary audio frame header (20 bytes, little-endian):
 *   0..3   magic "KPA1"
 *   4      version (1)
 *   5      frame type (1 = PCM16LE audio)
 *   6..7   flags / reserved (must be 0)
 *   8..11  sample rate in Hz (8000 or 16000)
 *   12..15 sequence number (client-defined monotonic metadata)
 *   16..19 payload byte length (must equal remaining bytes)
 *   20..   raw little-endian PCM16 payload (non-empty, even length)
 */
export const LIVE_BINARY_AUDIO_MAGIC = 'KPA1';
export const LIVE_BINARY_AUDIO_VERSION = 1;
export const LIVE_BINARY_AUDIO_V2_MAGIC = 'KPA2';
export const LIVE_BINARY_AUDIO_V2_VERSION = 2;
export const LIVE_BINARY_AUDIO_SUPPORTED_VERSIONS = [1, 2] as const;
export const LIVE_BINARY_AUDIO_TYPE_PCM16LE = 1;
export const KPA2_FLAG_PLAYBACK_ACTIVE = 1 << 0;
export const KPA2_FLAG_VPIO_CONVERGED = 1 << 1;
export const KPA2_FLAG_IMPULSE_CLAMPED = 1 << 2;
export const LIVE_BINARY_AUDIO_HEADER_BYTES = 20;
export const MAX_LIVE_BINARY_AUDIO_FRAME_BYTES =
  LIVE_BINARY_AUDIO_HEADER_BYTES + MAX_LIVE_WS_BINARY_AUDIO_BYTES;
export const LIVE_BINARY_AUDIO_SUPPORTED_SAMPLE_RATES: readonly number[] =
  Object.freeze([8_000, 16_000]);
export const MAX_LIVE_WS_BASE64_AUDIO_CHARS =
  4 * Math.ceil(MAX_LIVE_WS_BINARY_AUDIO_BYTES / 3);
export const MAX_LIVE_WS_BASE64_JSON_ENVELOPE_BYTES =
  MAX_LIVE_WS_BASE64_AUDIO_CHARS + 1024;

const STRICT_BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const WEBSOCKET_KEY_RE = /^[A-Za-z0-9+/]{16,128}={0,2}$/;
const BEARER_TOKEN_RE = /^Bearer [\x21-\x7E]+$/;

function positiveInteger(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1
    ? Math.floor(value)
    : fallback;
}

function hasUnsafeHeaderCharacters(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export type LiveWsInboundFrameSizeResult =
  | { ok: true; maxBytes: number }
  | {
      ok: false;
      reason: 'empty' | 'oversized';
      maxBytes: number;
      actualBytes: number;
    };

export function validateLiveWsInboundFrameSize(
  byteLength: number,
  options?: { maxFrameBytes?: number }
): LiveWsInboundFrameSizeResult {
  const maxBytes = positiveInteger(
    options?.maxFrameBytes,
    MAX_LIVE_WS_INBOUND_FRAME_BYTES
  );
  const actualBytes = Number.isFinite(byteLength) ? Math.max(0, Math.floor(byteLength)) : 0;
  if (actualBytes <= 0) {
    return { ok: false, reason: 'empty', maxBytes, actualBytes };
  }
  if (actualBytes > maxBytes) {
    return { ok: false, reason: 'oversized', maxBytes, actualBytes };
  }
  return { ok: true, maxBytes };
}

export type LiveWsBase64AudioValidation =
  | { ok: true; decodedBytes: number; maxBytes: number }
  | {
      ok: false;
      reason: 'empty' | 'invalid_base64' | 'odd_pcm16' | 'oversized';
      maxBytes: number;
      decodedBytes?: number;
    };

export function validateLiveWsBase64Audio(
  base64: string,
  options?: { maxDecodedBytes?: number }
): LiveWsBase64AudioValidation {
  const maxBytes = positiveInteger(
    options?.maxDecodedBytes,
    MAX_LIVE_WS_BINARY_AUDIO_BYTES
  );
  const trimmed = base64.trim();
  if (!trimmed) return { ok: false, reason: 'empty', maxBytes };
  if (trimmed.length % 4 !== 0 || !STRICT_BASE64.test(trimmed)) {
    return { ok: false, reason: 'invalid_base64', maxBytes };
  }
  const padding = trimmed.endsWith('==')
    ? 2
    : trimmed.endsWith('=')
      ? 1
      : 0;
  const decodedBytes = (trimmed.length / 4) * 3 - padding;
  if (decodedBytes <= 0) {
    return { ok: false, reason: 'invalid_base64', maxBytes, decodedBytes: 0 };
  }
  if (decodedBytes > maxBytes) {
    return { ok: false, reason: 'oversized', maxBytes, decodedBytes };
  }
  if (decodedBytes % 2 !== 0) {
    return { ok: false, reason: 'odd_pcm16', maxBytes, decodedBytes };
  }
  return { ok: true, decodedBytes, maxBytes };
}

export type LiveBinaryAudioFrameInput =
  | Buffer
  | Uint8Array
  | ArrayBuffer
  | readonly Buffer[];

function toBufferView(input: LiveBinaryAudioFrameInput): Buffer | null {
  if (Buffer.isBuffer(input)) return input;
  if (Array.isArray(input)) return Buffer.concat(input);
  if (input instanceof ArrayBuffer) return Buffer.from(input);
  if (ArrayBuffer.isView(input)) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  return null;
}

export interface LiveBinaryAudioFrameTelemetry {
  sileroSpeechProb: number;
  levelerGainDb: number;
  isPlaybackActive: boolean;
  isVpioConverged: boolean;
  isImpulseClamped: boolean;
}

export type LiveBinaryAudioFrameParseRejectionReason =
  | 'invalid_input'
  | 'empty'
  | 'oversized_frame'
  | 'truncated_header'
  | 'invalid_magic'
  | 'unsupported_version'
  | 'unsupported_type'
  | 'unsupported_flags'
  | 'unsupported_sample_rate'
  | 'invalid_payload_length'
  | 'oversized_payload'
  | 'odd_pcm16_length'
  | 'payload_length_mismatch';

export type LiveBinaryAudioFrameParseResult =
  | {
      ok: true;
      version: 1 | 2;
      sampleRate: number;
      sequence: number;
      payloadBytes: number;
      totalBytes: number;
      pcm: Buffer;
      telemetry?: LiveBinaryAudioFrameTelemetry;
    }
  | {
      ok: false;
      reason: LiveBinaryAudioFrameParseRejectionReason;
      maxFrameBytes: number;
      maxPayloadBytes: number;
      actualBytes?: number;
    };

const KPA2_VALID_FLAGS_MASK =
  KPA2_FLAG_PLAYBACK_ACTIVE |
  KPA2_FLAG_VPIO_CONVERGED |
  KPA2_FLAG_IMPULSE_CLAMPED;
const KPA2_TYPE_SHIFT = 4;
const KPA2_MIN_LEVELER_GAIN_DB = -32;
const KPA2_MAX_LEVELER_GAIN_DB = 31.75;

function clampFinite(value: number, min: number, max: number): number {
  if (typeof value !== 'number' || Number.isNaN(value)) {
    return Math.min(Math.max(0, min), max);
  }
  if (value === Infinity) return max;
  if (value === -Infinity) return min;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

export function encodeLiveBinaryAudioFrameV2(params: {
  pcm: Buffer;
  sampleRate?: 8000 | 16000;
  sequence: number;
  telemetry: LiveBinaryAudioFrameTelemetry;
}): Buffer {
  const pcm = params.pcm;
  if (!Buffer.isBuffer(pcm)) {
    throw new TypeError('KPA pcm payload must be a Buffer.');
  }
  if (pcm.length <= 0) {
    throw new RangeError('KPA pcm payload must not be empty.');
  }
  if (pcm.length % 2 !== 0) {
    throw new RangeError('KPA pcm payload must have an even byte length.');
  }
  if (pcm.length > MAX_LIVE_WS_BINARY_AUDIO_BYTES) {
    throw new RangeError(
      `KPA pcm payload ${pcm.length} bytes exceeds ${MAX_LIVE_WS_BINARY_AUDIO_BYTES} bytes.`
    );
  }
  const sampleRate = params.sampleRate ?? 16_000;
  if (sampleRate !== 8000 && sampleRate !== 16000) {
    throw new RangeError(
      `Unsupported KPA sample rate ${String(sampleRate)}; expected 8000 or 16000.`
    );
  }
  const sequence = params.sequence;
  if (
    typeof sequence !== 'number' ||
    !Number.isInteger(sequence) ||
    sequence < 0 ||
    sequence > 0xffffffff
  ) {
    throw new RangeError(
      `Invalid KPA sequence ${String(sequence)}; expected uint32.`
    );
  }
  const telemetry = params.telemetry;
  const speechProbU8 = Math.round(
    clampFinite(telemetry.sileroSpeechProb, 0, 1) * 255
  );
  const gainQuarterDb = Math.round(
    clampFinite(
      telemetry.levelerGainDb,
      KPA2_MIN_LEVELER_GAIN_DB,
      KPA2_MAX_LEVELER_GAIN_DB
    ) * 4
  );
  let flags = 0;
  if (telemetry.isPlaybackActive) flags |= KPA2_FLAG_PLAYBACK_ACTIVE;
  if (telemetry.isVpioConverged) flags |= KPA2_FLAG_VPIO_CONVERGED;
  if (telemetry.isImpulseClamped) flags |= KPA2_FLAG_IMPULSE_CLAMPED;
  const frame = Buffer.allocUnsafe(LIVE_BINARY_AUDIO_HEADER_BYTES + pcm.length);
  frame.write(LIVE_BINARY_AUDIO_V2_MAGIC, 0, 'ascii');
  frame[4] = LIVE_BINARY_AUDIO_V2_VERSION;
  frame[5] = (LIVE_BINARY_AUDIO_TYPE_PCM16LE << KPA2_TYPE_SHIFT) | flags;
  frame[6] = speechProbU8;
  frame.writeInt8(gainQuarterDb, 7);
  frame.writeUInt32LE(sampleRate, 8);
  frame.writeUInt32LE(sequence, 12);
  frame.writeUInt32LE(pcm.length, 16);
  pcm.copy(frame, LIVE_BINARY_AUDIO_HEADER_BYTES);
  return frame;
}

export function parseLiveBinaryAudioFrame(
  input: LiveBinaryAudioFrameInput,
  options?: {
    maxFrameBytes?: number;
    maxPayloadBytes?: number;
    allowedSampleRates?: readonly number[];
  }
): LiveBinaryAudioFrameParseResult {
  const maxPayloadBytes = positiveInteger(
    options?.maxPayloadBytes,
    MAX_LIVE_WS_BINARY_AUDIO_BYTES
  );
  const maxFrameBytes =
    options?.maxFrameBytes !== undefined
      ? positiveInteger(options.maxFrameBytes, maxPayloadBytes + LIVE_BINARY_AUDIO_HEADER_BYTES)
      : maxPayloadBytes + LIVE_BINARY_AUDIO_HEADER_BYTES;
  const allowedSampleRates =
    options?.allowedSampleRates ?? LIVE_BINARY_AUDIO_SUPPORTED_SAMPLE_RATES;
  const fail = (
    reason: LiveBinaryAudioFrameParseRejectionReason,
    actualBytes?: number
  ): LiveBinaryAudioFrameParseResult => ({
    ok: false,
    reason,
    maxFrameBytes,
    maxPayloadBytes,
    ...(actualBytes !== undefined ? { actualBytes } : {}),
  });

  const buffer = toBufferView(input);
  if (!buffer) return fail('invalid_input');
  const actualBytes = buffer.length;
  if (actualBytes <= 0) return fail('empty', actualBytes);
  if (actualBytes > maxFrameBytes) return fail('oversized_frame', actualBytes);
  if (actualBytes < LIVE_BINARY_AUDIO_HEADER_BYTES) {
    return fail('truncated_header', actualBytes);
  }
  const magic = buffer.toString('ascii', 0, 4);
  if (
    magic !== LIVE_BINARY_AUDIO_MAGIC &&
    magic !== LIVE_BINARY_AUDIO_V2_MAGIC
  ) {
    return fail('invalid_magic', actualBytes);
  }
  const version: 1 | 2 = magic === LIVE_BINARY_AUDIO_V2_MAGIC ? 2 : 1;
  if (
    buffer[4] !==
    (version === 2 ? LIVE_BINARY_AUDIO_V2_VERSION : LIVE_BINARY_AUDIO_VERSION)
  ) {
    return fail('unsupported_version', actualBytes);
  }
  let telemetry: LiveBinaryAudioFrameTelemetry | undefined;
  if (version === 1) {
    if (buffer[5] !== LIVE_BINARY_AUDIO_TYPE_PCM16LE) {
      return fail('unsupported_type', actualBytes);
    }
    if (buffer.readUInt16LE(6) !== 0) {
      return fail('unsupported_flags', actualBytes);
    }
  } else {
    const headerByte = buffer[5] ?? 0;
    if ((headerByte >> KPA2_TYPE_SHIFT) !== LIVE_BINARY_AUDIO_TYPE_PCM16LE) {
      return fail('unsupported_type', actualBytes);
    }
    const flags = headerByte & 0x0f;
    if ((flags & ~KPA2_VALID_FLAGS_MASK) !== 0) {
      return fail('unsupported_flags', actualBytes);
    }
    telemetry = {
      sileroSpeechProb: (buffer[6] ?? 0) / 255,
      levelerGainDb: buffer.readInt8(7) / 4,
      isPlaybackActive: (flags & KPA2_FLAG_PLAYBACK_ACTIVE) !== 0,
      isVpioConverged: (flags & KPA2_FLAG_VPIO_CONVERGED) !== 0,
      isImpulseClamped: (flags & KPA2_FLAG_IMPULSE_CLAMPED) !== 0,
    };
  }
  const sampleRate = buffer.readUInt32LE(8);
  if (!allowedSampleRates.includes(sampleRate)) {
    return fail('unsupported_sample_rate', actualBytes);
  }
  const sequence = buffer.readUInt32LE(12);
  const payloadLength = buffer.readUInt32LE(16);
  if (payloadLength <= 0) return fail('invalid_payload_length', actualBytes);
  if (payloadLength > maxPayloadBytes) {
    return fail('oversized_payload', actualBytes);
  }
  if (payloadLength % 2 !== 0) {
    return fail('odd_pcm16_length', actualBytes);
  }
  const remainingBytes = actualBytes - LIVE_BINARY_AUDIO_HEADER_BYTES;
  if (payloadLength !== remainingBytes) {
    return fail('payload_length_mismatch', actualBytes);
  }
  return {
    ok: true,
    version,
    sampleRate,
    sequence,
    payloadBytes: payloadLength,
    totalBytes: actualBytes,
    ...(telemetry ? { telemetry } : {}),
    pcm: Buffer.from(
      buffer.subarray(
        LIVE_BINARY_AUDIO_HEADER_BYTES,
        LIVE_BINARY_AUDIO_HEADER_BYTES + payloadLength
      )
    ),
  };
}

/**
 * KPT1 raw PCM16LE 24 kHz binary TTS downlink frame header (20 bytes, little-endian):
 *   0..3   magic "KPT1"
 *   4      version (1)
 *   5      frame type (1 = PCM16LE audio)
 *   6      target language code (0 = none, 1 = en, 2 = th, 3 = et)
 *   7      flags / reserved (must be 0)
 *   8..11  sample rate in Hz (24000)
 *   12..15 turn id (unsigned integer)
 *   16..19 payload byte length (must equal remaining bytes)
 *   20..   raw little-endian PCM16 24 kHz payload (non-empty, even length)
 */
export const LIVE_BINARY_TTS_MAGIC = 'KPT1';
export const LIVE_BINARY_TTS_VERSION = 1;
export const LIVE_BINARY_TTS_TYPE_PCM16LE = 1;
export const LIVE_BINARY_TTS_HEADER_BYTES = 20;
export const LIVE_BINARY_TTS_SAMPLE_RATE = 24_000;
export const MAX_LIVE_BINARY_TTS_PAYLOAD_BYTES = 512 * 1024;
export const MAX_LIVE_BINARY_TTS_FRAME_BYTES =
  LIVE_BINARY_TTS_HEADER_BYTES + MAX_LIVE_BINARY_TTS_PAYLOAD_BYTES;

export type LiveBinaryTtsTargetLang = 'en' | 'th' | 'et';

const LIVE_BINARY_TTS_TARGET_LANG_TO_CODE: Readonly<
  Record<LiveBinaryTtsTargetLang, number>
> = Object.freeze({
  en: 1,
  th: 2,
  et: 3,
});

const LIVE_BINARY_TTS_CODE_TO_TARGET_LANG: Readonly<
  Record<number, LiveBinaryTtsTargetLang>
> = Object.freeze({
  1: 'en',
  2: 'th',
  3: 'et',
});

export type LiveBinaryTtsFrameParseRejectionReason =
  | 'invalid_input'
  | 'empty'
  | 'oversized_frame'
  | 'truncated_header'
  | 'invalid_magic'
  | 'unsupported_version'
  | 'unsupported_type'
  | 'unsupported_target_lang'
  | 'unsupported_flags'
  | 'unsupported_sample_rate'
  | 'invalid_payload_length'
  | 'oversized_payload'
  | 'odd_pcm16_length'
  | 'payload_length_mismatch';

export type LiveBinaryTtsFrameParseResult =
  | {
      ok: true;
      sampleRate: number;
      turnId: number;
      targetLang?: LiveBinaryTtsTargetLang;
      payloadBytes: number;
      totalBytes: number;
      pcm: Buffer;
    }
  | {
      ok: false;
      reason: LiveBinaryTtsFrameParseRejectionReason;
      maxFrameBytes: number;
      maxPayloadBytes: number;
      actualBytes?: number;
    };

export function encodeLiveBinaryTtsFrame(params: {
  pcm: Buffer;
  turnId: number;
  targetLang?: LiveBinaryTtsTargetLang;
  sampleRate?: number;
}): Buffer | null {
  if (!params || typeof params !== 'object') return null;
  const pcm = params.pcm;
  if (!Buffer.isBuffer(pcm) || pcm.length <= 0) return null;
  if (pcm.length % 2 !== 0) return null;
  if (pcm.length > MAX_LIVE_BINARY_TTS_PAYLOAD_BYTES) return null;
  if (
    typeof params.turnId !== 'number' ||
    !Number.isInteger(params.turnId) ||
    params.turnId < 0 ||
    params.turnId > 0xffffffff
  ) {
    return null;
  }
  const sampleRate = params.sampleRate ?? LIVE_BINARY_TTS_SAMPLE_RATE;
  if (sampleRate !== LIVE_BINARY_TTS_SAMPLE_RATE) return null;
  let targetLangCode = 0;
  if (params.targetLang !== undefined) {
    if (typeof params.targetLang !== 'string') return null;
    const mapped =
      LIVE_BINARY_TTS_TARGET_LANG_TO_CODE[params.targetLang];
    if (mapped === undefined) return null;
    targetLangCode = mapped;
  }
  const frame = Buffer.allocUnsafe(
    LIVE_BINARY_TTS_HEADER_BYTES + pcm.length
  );
  frame.write(LIVE_BINARY_TTS_MAGIC, 0, 'ascii');
  frame[4] = LIVE_BINARY_TTS_VERSION;
  frame[5] = LIVE_BINARY_TTS_TYPE_PCM16LE;
  frame[6] = targetLangCode;
  frame[7] = 0;
  frame.writeUInt32LE(LIVE_BINARY_TTS_SAMPLE_RATE, 8);
  frame.writeUInt32LE(params.turnId, 12);
  frame.writeUInt32LE(pcm.length, 16);
  pcm.copy(frame, LIVE_BINARY_TTS_HEADER_BYTES);
  return frame;
}

export function parseLiveBinaryTtsFrame(
  input: LiveBinaryAudioFrameInput,
  options?: {
    maxFrameBytes?: number;
    maxPayloadBytes?: number;
    allowedSampleRates?: readonly number[];
  }
): LiveBinaryTtsFrameParseResult {
  const maxPayloadBytes = positiveInteger(
    options?.maxPayloadBytes,
    MAX_LIVE_BINARY_TTS_PAYLOAD_BYTES
  );
  const maxFrameBytes =
    options?.maxFrameBytes !== undefined
      ? positiveInteger(
          options.maxFrameBytes,
          maxPayloadBytes + LIVE_BINARY_TTS_HEADER_BYTES
        )
      : maxPayloadBytes + LIVE_BINARY_TTS_HEADER_BYTES;
  const allowedSampleRates =
    options?.allowedSampleRates ?? [LIVE_BINARY_TTS_SAMPLE_RATE];
  const fail = (
    reason: LiveBinaryTtsFrameParseRejectionReason,
    actualBytes?: number
  ): LiveBinaryTtsFrameParseResult => ({
    ok: false,
    reason,
    maxFrameBytes,
    maxPayloadBytes,
    ...(actualBytes !== undefined ? { actualBytes } : {}),
  });

  const buffer = toBufferView(input);
  if (!buffer) return fail('invalid_input');
  const actualBytes = buffer.length;
  if (actualBytes <= 0) return fail('empty', actualBytes);
  if (actualBytes > maxFrameBytes) return fail('oversized_frame', actualBytes);
  if (actualBytes < LIVE_BINARY_TTS_HEADER_BYTES) {
    return fail('truncated_header', actualBytes);
  }
  if (buffer.toString('ascii', 0, 4) !== LIVE_BINARY_TTS_MAGIC) {
    return fail('invalid_magic', actualBytes);
  }
  if (buffer[4] !== LIVE_BINARY_TTS_VERSION) {
    return fail('unsupported_version', actualBytes);
  }
  if (buffer[5] !== LIVE_BINARY_TTS_TYPE_PCM16LE) {
    return fail('unsupported_type', actualBytes);
  }
  const targetLangCode = buffer[6] ?? 0;
  if (targetLangCode > 3) {
    return fail('unsupported_target_lang', actualBytes);
  }
  if (buffer[7] !== 0) {
    return fail('unsupported_flags', actualBytes);
  }
  const sampleRate = buffer.readUInt32LE(8);
  if (!allowedSampleRates.includes(sampleRate)) {
    return fail('unsupported_sample_rate', actualBytes);
  }
  const turnId = buffer.readUInt32LE(12);
  const payloadLength = buffer.readUInt32LE(16);
  if (payloadLength <= 0) return fail('invalid_payload_length', actualBytes);
  if (payloadLength > maxPayloadBytes) {
    return fail('oversized_payload', actualBytes);
  }
  if (payloadLength % 2 !== 0) {
    return fail('odd_pcm16_length', actualBytes);
  }
  const remainingBytes = actualBytes - LIVE_BINARY_TTS_HEADER_BYTES;
  if (payloadLength !== remainingBytes) {
    return fail('payload_length_mismatch', actualBytes);
  }
  const targetLang = LIVE_BINARY_TTS_CODE_TO_TARGET_LANG[targetLangCode];
  return {
    ok: true,
    sampleRate,
    turnId,
    ...(targetLang ? { targetLang } : {}),
    payloadBytes: payloadLength,
    totalBytes: actualBytes,
    pcm: Buffer.from(
      buffer.subarray(
        LIVE_BINARY_TTS_HEADER_BYTES,
        LIVE_BINARY_TTS_HEADER_BYTES + payloadLength
      )
    ),
  };
}

function readSingleHeader(
  headers: { [key: string]: string | string[] | undefined },
  name: string
): { present: boolean; value: string | null } {
  const raw = headers[name];
  if (raw === undefined) return { present: false, value: null };
  if (Array.isArray(raw)) {
    return { present: true, value: raw.length === 1 ? raw[0] ?? null : null };
  }
  return { present: true, value: raw };
}

export function normalizeAllowedWsOrigins(rawEnv: string | undefined): string[] {
  const origins: string[] = [];
  const seen = new Set<string>();
  for (const entry of (rawEnv ?? '').split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
      const normalized = parsed.origin.toLowerCase();
      if (normalized === 'null' || seen.has(normalized)) continue;
      seen.add(normalized);
      origins.push(normalized);
    } catch {
      // Ignore malformed allowlist entries
    }
  }
  return origins;
}

export type LiveWsOriginValidationResult =
  | { allowed: true; reason: 'ok'; normalizedOrigin: string | null }
  | {
      allowed: false;
      reason: 'missing_origin' | 'invalid_origin' | 'cross_origin';
      normalizedOrigin?: string;
    };

export function validateLiveWsUpgradeOrigin(params: {
  originHeader: string | string[] | undefined;
  hostHeader: string | string[] | undefined;
  allowedOriginsEnv?: string;
  isProduction?: boolean;
  /** Defaults to `!isProduction`: production requires an explicit Origin header. */
  allowMissingOrigin?: boolean;
}): LiveWsOriginValidationResult {
  const isProduction = Boolean(params.isProduction);
  const originRead = readSingleHeader(
    { origin: params.originHeader },
    'origin'
  );
  if (!originRead.present) {
    const allowMissing = params.allowMissingOrigin ?? !isProduction;
    return allowMissing
      ? { allowed: true, reason: 'ok', normalizedOrigin: null }
      : { allowed: false, reason: 'missing_origin' };
  }
  if (originRead.value === null) {
    return { allowed: false, reason: 'invalid_origin' };
  }
  const origin = originRead.value.trim();
  if (!origin || origin.length > MAX_ORIGIN_HEADER_LENGTH || hasUnsafeHeaderCharacters(origin)) {
    return { allowed: false, reason: 'invalid_origin' };
  }
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return { allowed: false, reason: 'invalid_origin' };
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    !parsed.hostname
  ) {
    return { allowed: false, reason: 'invalid_origin' };
  }
  const hostRead = readSingleHeader({ host: params.hostHeader }, 'host');
  if (hostRead.present && hostRead.value === null) {
    return { allowed: false, reason: 'invalid_origin' };
  }
  const normalizedOrigin = parsed.origin.toLowerCase();
  const normalizedEnv = normalizeAllowedWsOrigins(params.allowedOriginsEnv).join(
    ','
  );
  const allowed = isAllowedWebSocketOrigin({
    originHeader: origin,
    hostHeader: hostRead.value ?? undefined,
    allowedOriginsEnv: normalizedEnv,
    isProduction,
  });
  if (!allowed) {
    return { allowed: false, reason: 'cross_origin', normalizedOrigin };
  }
  return { allowed: true, reason: 'ok', normalizedOrigin };
}

export interface LiveWsUpgradeHeaderValidationOptions {
  requireUpgradeHeader?: boolean;
  requireConnectionUpgrade?: boolean;
  requireWebSocketVersion?: boolean;
  requireWebSocketKey?: boolean;
  requireAuthorization?: boolean;
  requireAuthToken?: boolean;
  allowedContentTypes?: readonly string[];
  maxHeaderValueLength?: number;
}

export type LiveWsUpgradeHeaderValidationResult =
  | { ok: true }
  | {
      ok: false;
      statusCode: 400 | 401 | 415 | 426;
      reason:
        | 'missing_upgrade_header'
        | 'invalid_upgrade_header'
        | 'missing_connection_header'
        | 'invalid_connection_header'
        | 'missing_websocket_version'
        | 'invalid_websocket_version'
        | 'unsupported_websocket_version'
        | 'missing_websocket_key'
        | 'invalid_websocket_key'
        | 'invalid_content_type'
        | 'unsupported_content_type'
        | 'missing_authorization'
        | 'invalid_authorization'
        | 'invalid_auth_token'
        | 'missing_auth_token';
    };

const DEFAULT_UPGRADE_CONTENT_TYPES: readonly string[] = Object.freeze([
  'application/json',
  'application/octet-stream',
  'audio/pcm',
]);

export function validateLiveWsUpgradeHeaders(
  headers: http.IncomingHttpHeaders,
  options?: LiveWsUpgradeHeaderValidationOptions
): LiveWsUpgradeHeaderValidationResult {
  const requireUpgradeHeader = options?.requireUpgradeHeader ?? true;
  const requireConnectionUpgrade = options?.requireConnectionUpgrade ?? true;
  const requireWebSocketVersion = options?.requireWebSocketVersion ?? true;
  const requireWebSocketKey = options?.requireWebSocketKey ?? true;
  const requireAuthorization = options?.requireAuthorization ?? false;
  const requireAuthToken = options?.requireAuthToken ?? false;
  const allowedContentTypes =
    options?.allowedContentTypes ?? DEFAULT_UPGRADE_CONTENT_TYPES;
  const maxHeaderValueLength = positiveInteger(
    options?.maxHeaderValueLength,
    DEFAULT_MAX_HEADER_VALUE_LENGTH
  );
  const safeValue = (value: string | null): value is string =>
    value !== null &&
    value.length > 0 &&
    value.length <= maxHeaderValueLength &&
    !hasUnsafeHeaderCharacters(value);

  const upgrade = readSingleHeader(headers, 'upgrade');
  if (!upgrade.present) {
    if (requireUpgradeHeader) {
      return { ok: false, statusCode: 400, reason: 'missing_upgrade_header' };
    }
  } else if (
    !safeValue(upgrade.value) ||
    upgrade.value.trim().toLowerCase() !== 'websocket'
  ) {
    return { ok: false, statusCode: 400, reason: 'invalid_upgrade_header' };
  }

  const connection = readSingleHeader(headers, 'connection');
  if (!connection.present) {
    if (requireConnectionUpgrade) {
      return {
        ok: false,
        statusCode: 400,
        reason: 'missing_connection_header',
      };
    }
  } else {
    if (!safeValue(connection.value)) {
      return {
        ok: false,
        statusCode: 400,
        reason: 'invalid_connection_header',
      };
    }
    const connectionTokens = connection.value
      .split(',')
      .map((token) => token.trim().toLowerCase())
      .filter(Boolean);
    if (!connectionTokens.includes('upgrade')) {
      return {
        ok: false,
        statusCode: 400,
        reason: 'invalid_connection_header',
      };
    }
  }

  const version = readSingleHeader(headers, 'sec-websocket-version');
  if (!version.present) {
    if (requireWebSocketVersion) {
      return {
        ok: false,
        statusCode: 426,
        reason: 'missing_websocket_version',
      };
    }
  } else if (!safeValue(version.value)) {
    return {
      ok: false,
      statusCode: 400,
      reason: 'invalid_websocket_version',
    };
  } else if (version.value.trim() !== '13') {
    return {
      ok: false,
      statusCode: 426,
      reason: 'unsupported_websocket_version',
    };
  }

  const key = readSingleHeader(headers, 'sec-websocket-key');
  if (!key.present) {
    if (requireWebSocketKey) {
      return {
        ok: false,
        statusCode: 400,
        reason: 'missing_websocket_key',
      };
    }
  } else if (
    !safeValue(key.value) ||
    !WEBSOCKET_KEY_RE.test(key.value.trim())
  ) {
    return { ok: false, statusCode: 400, reason: 'invalid_websocket_key' };
  }

  const contentType = readSingleHeader(headers, 'content-type');
  if (contentType.present) {
    if (!safeValue(contentType.value)) {
      return { ok: false, statusCode: 415, reason: 'invalid_content_type' };
    }
    const baseType = contentType.value
      .split(';')[0]
      ?.trim()
      .toLowerCase();
    if (!baseType || !allowedContentTypes.includes(baseType)) {
      return { ok: false, statusCode: 415, reason: 'unsupported_content_type' };
    }
  }

  const authorization = readSingleHeader(headers, 'authorization');
  if (authorization.present) {
    if (
      !safeValue(authorization.value) ||
      !BEARER_TOKEN_RE.test(authorization.value.trim())
    ) {
      return { ok: false, statusCode: 401, reason: 'invalid_authorization' };
    }
  } else if (requireAuthorization) {
    return { ok: false, statusCode: 401, reason: 'missing_authorization' };
  }

  const walkieToken = readSingleHeader(headers, 'x-walkie-token');
  if (walkieToken.present) {
    if (
      !safeValue(walkieToken.value) ||
      !walkieToken.value.trim()
    ) {
      return { ok: false, statusCode: 401, reason: 'invalid_auth_token' };
    }
  }

  if (requireAuthToken) {
    const hasBearer = authorization.present;
    const hasWalkie = walkieToken.present;
    const cookies = parseCookieHeader(headers.cookie);
    const cookieToken = cookies[WALKIE_COOKIE_NAME]?.trim();
    const hasCookie =
      typeof cookieToken === 'string' &&
      cookieToken.length > 0 &&
      cookieToken.length <= maxHeaderValueLength &&
      !hasUnsafeHeaderCharacters(cookieToken);
    if (!hasBearer && !hasWalkie && !hasCookie) {
      return { ok: false, statusCode: 401, reason: 'missing_auth_token' };
    }
  }

  return { ok: true };
}

export const DEFAULT_WS_MAX_TOTAL_CONNECTIONS = 100;
export const DEFAULT_WS_MAX_CONNECTIONS_PER_IP = 8;
export const DEFAULT_WS_UPGRADE_RATE_LIMIT_PER_IP = 180;
export const DEFAULT_WS_UPGRADE_RATE_LIMIT_TOTAL = 1_800;
export const DEFAULT_WS_UPGRADE_RATE_WINDOW_MS = 60_000;

export interface WebSocketConnectionGuardOptions {
  maxTotalConnections?: number;
  maxConnectionsPerIp?: number;
  upgradeRateLimitPerIp?: number;
  upgradeRateLimitTotal?: number;
  upgradeRateWindowMs?: number;
  maxRateKeys?: number;
}

export type WebSocketConnectionAcquireResult =
  | { allowed: true; release: () => void }
  | {
      allowed: false;
      reason:
        | 'per_ip_rate_limit'
        | 'global_rate_limit'
        | 'per_ip_connection_limit'
        | 'global_connection_limit';
      retryAfterMs?: number;
    };

/**
 * Tracks per-IP/global WebSocket upgrade rate limits and concurrent connection
 * slots. `acquire` returns an idempotent `release` callback for the caller to
 * hook to socket close/error.
 */
export class WebSocketConnectionGuard {
  private readonly maxTotalConnections: number;
  private readonly maxConnectionsPerIp: number;
  private readonly perIpLimiter: SlidingWindowRateLimiter;
  private readonly globalLimiter: SlidingWindowRateLimiter;
  private readonly activeByIp = new Map<string, number>();
  private activeTotal = 0;

  constructor(options: WebSocketConnectionGuardOptions = {}) {
    this.maxTotalConnections = positiveInteger(
      options.maxTotalConnections,
      DEFAULT_WS_MAX_TOTAL_CONNECTIONS
    );
    this.maxConnectionsPerIp = positiveInteger(
      options.maxConnectionsPerIp,
      DEFAULT_WS_MAX_CONNECTIONS_PER_IP
    );
    const windowMs = positiveInteger(
      options.upgradeRateWindowMs,
      DEFAULT_WS_UPGRADE_RATE_WINDOW_MS
    );
    const maxKeys = positiveInteger(
      options.maxRateKeys,
      DEFAULT_WS_RATE_LIMIT_MAX_KEYS
    );
    this.perIpLimiter = new SlidingWindowRateLimiter({
      maxRequests: positiveInteger(
        options.upgradeRateLimitPerIp,
        DEFAULT_WS_UPGRADE_RATE_LIMIT_PER_IP
      ),
      windowMs,
      maxKeys,
    });
    this.globalLimiter = new SlidingWindowRateLimiter({
      maxRequests: positiveInteger(
        options.upgradeRateLimitTotal,
        DEFAULT_WS_UPGRADE_RATE_LIMIT_TOTAL
      ),
      windowMs,
      maxKeys,
    });
  }

  acquire(ip: string, now: number = Date.now()): WebSocketConnectionAcquireResult {
    const key = (ip.trim() || 'unknown').slice(0, MAX_WS_RATE_LIMIT_KEY_LENGTH);
    const ipVerdict = this.perIpLimiter.check(key, now);
    if (!ipVerdict.allowed) {
      return {
        allowed: false,
        reason: 'per_ip_rate_limit',
        retryAfterMs: ipVerdict.retryAfterMs,
      };
    }
    const globalVerdict = this.globalLimiter.check('global', now);
    if (!globalVerdict.allowed) {
      return {
        allowed: false,
        reason: 'global_rate_limit',
        retryAfterMs: globalVerdict.retryAfterMs,
      };
    }
    if (this.activeTotal >= this.maxTotalConnections) {
      return { allowed: false, reason: 'global_connection_limit' };
    }
    const currentIpCount = this.activeByIp.get(key) ?? 0;
    if (currentIpCount >= this.maxConnectionsPerIp) {
      return { allowed: false, reason: 'per_ip_connection_limit' };
    }
    this.activeTotal += 1;
    this.activeByIp.set(key, currentIpCount + 1);
    let released = false;
    return {
      allowed: true,
      release: () => {
        if (released) return;
        released = true;
        this.activeTotal = Math.max(0, this.activeTotal - 1);
        const next = (this.activeByIp.get(key) ?? 1) - 1;
        if (next <= 0) {
          this.activeByIp.delete(key);
        } else {
          this.activeByIp.set(key, next);
        }
      },
    };
  }

  getStats(): {
    activeTotalConnections: number;
    activeConnectionsByIp: Record<string, number>;
  } {
    return {
      activeTotalConnections: this.activeTotal,
      activeConnectionsByIp: Object.fromEntries(this.activeByIp),
    };
  }
}
