import { WebSocket } from 'ws';
import type { LiveHealthEvent } from './shared/types/translator.ts';
import {
  SONIOX_EU_WS_URL,
  SONIOX_GLOBAL_WS_URL,
  type SonioxLiveStartPayload,
  type SonioxStreamMessage,
  type SonioxStreamToken,
} from './shared/utils/sonioxLiveLogic.ts';
import { wsRawDataToUtf8 } from './httpSecurity.ts';
import { decodedBase64ByteLength } from './liveOutputGate.ts';
import { defaultMetricsRegistry } from './metrics.ts';
import type { LiveSttSession, SonioxWebSocketFactory } from './liveBridgeTypes.ts';
import { terminateSocketQuietly, type SonioxRegion } from './sonioxTtsClient.ts';

const SONIOX_STT_CONNECT_TIMEOUT_MS = 4_500;
const SONIOX_STT_CONFIG_VERIFY_MS = 350;
const SONIOX_STT_HEDGE_DELAY_MS = 750;
/** JSON `{"type":"ping"}` keepalive cadence while the STT stream stays open. */
export const SONIOX_STT_KEEPALIVE_INTERVAL_MS = 5_000;
const SONIOX_STT_STALE_SILENCE_TIMEOUT_MS = 40_000;
export const SONIOX_STT_ASR_STALL_TIMEOUT_MS = 12_000;
export const SONIOX_STT_MAX_PROCESSING_LAG_MS = 3_500;
const SONIOX_STT_LAG_RECYCLE_TICKS = 2;
const MAX_AUDIO_PCM16_BYTES = 262_144; // 256 KiB raw PCM ceiling (mirrors KPA1 max payload)
const MAX_AUDIO_BASE64_LENGTH = Math.ceil(MAX_AUDIO_PCM16_BYTES / 3) * 4; // 349_528 chars, mirrors MAX_LIVE_WS_BASE64_AUDIO_CHARS
export const MAX_SONIOX_WS_BUFFERED_BYTES = 96_000;
const SONIOX_AUDIO_DROP_HEALTH_THROTTLE_MS = 5_000;
const SONIOX_AMBIENT_NOISY_RMS_THRESHOLD = 0.0025;
const SONIOX_QUIET_RMS_THRESHOLD = 0.0012;
const SONIOX_AGENT_TEXT_MAX_CHARS = 2000;
const STT_REFRESH_IDLE_DELAY_MS = 1_200;
const STT_REFRESH_POLL_MS = 250;
const STT_REFRESH_MAX_WAIT_MS = 15_000;
const SONIOX_STT_MAX_SESSION_MS = 90 * 1000;
const SONIOX_STT_SOFT_ROTATE_AFTER_MS = 3 * 60 * 1000;
export const SONIOX_STT_HARD_ROTATE_AFTER_MS = 5 * 60 * 1000;
export const SONIOX_STT_IDLE_DECODER_RESET_MS = 20_000;
export const SONIOX_STT_FORCED_FRESH_ROTATION_MAX_WAIT_MS = 12_000;
const SONIOX_STT_PERIODIC_ROTATE_QUIET_MS = 700;
const SONIOX_STT_SOFT_ROTATE_QUIET_MS = 400;
export const SONIOX_LOUD_SPEECH_RMS_THRESHOLD = 0.015;
export const SONIOX_SPEECH_RMS_THRESHOLD = 0.008;
const SONIOX_NOISY_SPEECH_RMS_THRESHOLD = 0.012;
export const SONIOX_STT_SPEECH_RMS_THRESHOLD = SONIOX_SPEECH_RMS_THRESHOLD;
const SONIOX_AMBIENT_FLOOR_MIN_SAMPLE_RMS = 0.0005;
const SONIOX_AMBIENT_FLOOR_MAX_SAMPLE_RMS = 0.018;
const SONIOX_AMBIENT_FLOOR_CAP_RMS = 0.014;
const SONIOX_AMBIENT_FLOOR_WARMUP_MS = 1_500;
const SONIOX_AMBIENT_FLOOR_SPEECH_MULTIPLIER = 1.65;
const SONIOX_ADAPTIVE_SPEECH_RMS_CEILING = 0.023;
export const SONIOX_STT_ZERO_TOKEN_SPEECH_STALL_MS = 18_000;
export const SONIOX_STT_NO_ACCEPTED_TOKEN_STALL_MS = 6_000;
export const SONIOX_STT_NO_ACCEPTED_TOKEN_STALL_TIMEOUT_MS =
  SONIOX_STT_NO_ACCEPTED_TOKEN_STALL_MS;
export const SONIOX_STT_VOICE_QUIET_GAP_MS = 1_500;
export const SONIOX_STT_DEFAULT_PLAYBACK_GRACE_MS = 1_500;
export type SonioxSttReconnectCause =
  | 'deaf_asr_no_accepted_tokens'
  | 'deaf_asr_stray_noise_only'
  | 'proc_lag_stall'
  | 'socket_close'
  | 'loop_recovery';
const SONIOX_STT_TEARDOWN_TIMEOUT_MS = 300;
const SONIOX_STT_RECONNECT_TOKEN_MAX_CHARS = 4096;
const SONIOX_STT_RECONNECT_URL_MAX_CHARS = 4096;
const SONIOX_STT_RECONNECT_BUFFER_MAX_FRAMES = 512;
const SONIOX_STT_RECONNECT_BUFFER_MAX_BYTES = 2 * 1024 * 1024;
const SONIOX_STT_ALLOWED_RECONNECT_HOSTS = new Set([
  'stt-rt.soniox.com',
  'stt-rt.eu.soniox.com',
]);

type SonioxRecoveryStreamMessage = SonioxStreamMessage & {
  seq?: unknown;
  last_seq?: unknown;
  reconnect_url?: unknown;
  reconnect_failed?: unknown;
  error_type?: unknown;
};

interface BufferedOutboundFrame {
  seq: number;
  payload: string | Buffer;
  bytes: number;
}

function isFiniteNonNegativeInt(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 0 &&
    Math.floor(value) === value
  );
}

function readPositiveSequence(value: unknown): number | undefined {
  return typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 1 &&
    Math.floor(value) === value
    ? value
    : undefined;
}

function hasSameWebSocketOrigin(allowedRaw: string, parsed: URL): boolean {
  try {
    const allowed = new URL(allowedRaw);
    return (
      allowed.protocol === parsed.protocol &&
      allowed.host.toLowerCase() === parsed.host.toLowerCase()
    );
  } catch {
    return false;
  }
}

function defaultIsAcceptedSpeechToken(token: SonioxStreamToken): boolean {
  return (
    typeof token.text === 'string' &&
    /[\p{L}\p{N}]/u.test(token.text) &&
    token.text !== '<end>' &&
    token.text !== '<fin>' &&
    token.translation_status !== 'translation'
  );
}

function createSonioxConfigRejectedError(
  msg: SonioxStreamMessage
): Error {
  return new Error(
    `Soniox Live rejected config (${msg.error_code ?? 'error'}): ${
      msg.error_message || 'unknown error'
    }`
  );
}

function readEnvSonioxRegion(): SonioxRegion | undefined {
  const envRegion = process.env.SONIOX_REGION?.trim().toLowerCase();
  if (envRegion === 'global') return 'global';
  if (envRegion === 'eu') return 'eu';
  return undefined;
}

function buildAgentTextPayloads(
  text: string,
  endOfSegment: boolean
): string[] {
  const chunks: string[] = [];
  if (text.length === 0) {
    chunks.push('');
  } else {
    for (
      let offset = 0;
      offset < text.length;
      offset += SONIOX_AGENT_TEXT_MAX_CHARS
    ) {
      chunks.push(
        text.slice(offset, offset + SONIOX_AGENT_TEXT_MAX_CHARS)
      );
    }
  }
  return chunks.map((chunk, index) =>
    JSON.stringify({
      type: 'agent_text',
      text: chunk,
      end_of_segment: Boolean(endOfSegment) && index === chunks.length - 1,
    })
  );
}

function sanitizeSonioxStartConfig(
  config: SonioxLiveStartPayload
): SonioxLiveStartPayload {
  const record = { ...(config as unknown as Record<string, unknown>) };
  delete record.api_key;
  delete record.apiKey;
  delete record.Authorization;
  delete record.authorization;
  return record as unknown as SonioxLiveStartPayload;
}

/**
 * Validates a server-supplied reconnect_url before sending any Authorization
 * header to it. Only ws/wss URLs on a configured candidate origin (or the
 * built-in Soniox regional hosts when no custom candidate/env override exists)
 * are accepted.
 */
function resolveValidatedReconnectUrl(
  candidate: unknown,
  configuredCandidateUrls?: string[]
): string | null {
  if (typeof candidate !== 'string') return null;
  const trimmed = candidate.trim();
  if (!trimmed || trimmed.length > SONIOX_STT_RECONNECT_URL_MAX_CHARS) {
    return null;
  }
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return null;
  if (parsed.username || parsed.password) return null;
  if (!parsed.hostname) return null;

  const configured = (configuredCandidateUrls ?? []).filter(Boolean);
  if (configured.length > 0) {
    for (const allowedRaw of configured) {
      if (hasSameWebSocketOrigin(allowedRaw, parsed)) {
        return trimmed;
      }
    }
    return null;
  }

  const envCustom = process.env.SONIOX_WS_URL?.trim();
  if (envCustom) {
    if (hasSameWebSocketOrigin(envCustom, parsed)) {
      return trimmed;
    }
    // Malformed or mismatched env override is rejected; do not fall through
    // to the strict regional allowlist.
    return null;
  }

  if (
    parsed.protocol === 'wss:' &&
    (parsed.port === '' || parsed.port === '443') &&
    SONIOX_STT_ALLOWED_RECONNECT_HOSTS.has(parsed.hostname.toLowerCase())
  ) {
    return trimmed;
  }
  return null;
}

function resolveDefaultSonioxRegionFromEnv(): SonioxRegion {
  return readEnvSonioxRegion() === 'global' ? 'global' : 'eu';
}

let preferredSonioxRegion: SonioxRegion = resolveDefaultSonioxRegionFromEnv();

export function resetSonioxSttRegionPreferenceForTests(): void {
  preferredSonioxRegion = resolveDefaultSonioxRegionFromEnv();
}

function resolveAutoSonioxRegion(): SonioxRegion {
  const envRegion = readEnvSonioxRegion();
  if (envRegion === 'global') return 'global';
  if (envRegion === 'eu') return 'eu';
  return preferredSonioxRegion;
}

function isSonioxAuthError(err: Error): boolean {
  return /API_KEY_INVALID|PERMISSION_DENIED|\b401\b|\b403\b|unauthorized|invalid api key/i.test(
    err.message
  );
}

function resolveSonioxCandidateUrls(
  overrideUrls?: string[],
  regionPreference?: 'auto' | 'eu' | 'global'
): string[] {
  if (overrideUrls && overrideUrls.length > 0) {
    return overrideUrls.filter(Boolean);
  }
  const custom = process.env.SONIOX_WS_URL?.trim();
  if (custom && /^wss:\/\/[a-z0-9.-]+(?:\/[^\s]*)?$/i.test(custom)) {
    return [custom];
  }
  if (regionPreference === 'eu') {
    return [SONIOX_EU_WS_URL];
  }
  if (regionPreference === 'global') {
    return [SONIOX_GLOBAL_WS_URL];
  }
  const envRegion = readEnvSonioxRegion();
  // An explicit SONIOX_REGION deployment key is region-scoped: never hedge/probe
  // the mismatched region (avoids wasted 401 probes on Global-scoped pods).
  if (envRegion === 'global') {
    return [SONIOX_GLOBAL_WS_URL];
  }
  if (envRegion === 'eu') {
    return [SONIOX_EU_WS_URL];
  }
  return resolveAutoSonioxRegion() === 'global'
    ? [SONIOX_GLOBAL_WS_URL, SONIOX_EU_WS_URL]
    : [SONIOX_EU_WS_URL, SONIOX_GLOBAL_WS_URL];
}

function inferSonioxRegionFromUrl(wsUrl: string): SonioxRegion {
  return /stt-rt\.soniox\.com/i.test(wsUrl) ? 'global' : 'eu';
}

function computePcm16Rms(pcm: Buffer): number {
  const sampleCount = pcm.length >> 1;
  if (sampleCount === 0) return 0;
  const step = sampleCount > 64 ? 4 : 1;
  let sumSq = 0;
  let counted = 0;
  for (let i = 0; i + 1 < pcm.length; i += step * 2) {
    const sample = pcm.readInt16LE(i) / 32768;
    sumSq += sample * sample;
    counted += 1;
  }
  if (counted === 0) return 0;
  return Math.sqrt(sumSq / counted);
}

interface VerifiedSttConnection {
  ws: WebSocket;
  region: SonioxRegion;
  earlyMessages: SonioxStreamMessage[];
  getPostHandshakeError: () => Error | null;
  getPostHandshakeClose: () => { code: number; reason: string } | null;
  detachEarlyListeners: () => void;
}

function defaultWebSocketFactory(
  url: string,
  options: { headers: Record<string, string> }
): WebSocket {
  return new WebSocket(url, options);
}

async function openAndVerifySttSocket(params: {
  wsUrl: string;
  apiKey: string;
  startConfig: SonioxLiveStartPayload;
  isAborted: () => boolean;
  abortSignal: AbortSignal;
  connectTimeoutMs: number;
  verifyTimeoutMs: number;
  webSocketFactory: SonioxWebSocketFactory;
}): Promise<VerifiedSttConnection> {
  return new Promise((resolve, reject) => {
    if (params.abortSignal.aborted || params.isAborted()) {
      reject(new Error('Client disconnected during Soniox Live handshake.'));
      return;
    }

    let settled = false;
    let resolved = false;
    let verifyTimer: ReturnType<typeof setTimeout> | null = null;
    const earlyMessages: SonioxStreamMessage[] = [];
    let postHandshakeError: Error | null = null;
    let postHandshakeClose: { code: number; reason: string } | null = null;

    const ws = params.webSocketFactory(params.wsUrl, {
      headers: {
        Authorization: `Bearer ${params.apiKey}`,
      },
    });

    const clearTimers = () => {
      if (verifyTimer) {
        clearTimeout(verifyTimer);
        verifyTimer = null;
      }
      clearTimeout(connectTimer);
    };

    const detachAll = () => {
      params.abortSignal.removeEventListener('abort', onAbort);
      ws.removeListener('open', onOpen);
      ws.removeListener('message', onEarlyMessage);
      ws.removeListener('error', onError);
      ws.removeListener('close', onClose);
      clearTimers();
    };

    const finishResolve = () => {
      if (settled) return;
      if (params.abortSignal.aborted || params.isAborted()) {
        finishReject(
          new Error('Client disconnected during Soniox Live handshake.')
        );
        return;
      }
      settled = true;
      resolved = true;
      // Keep error/close/message listeners attached until runtime listeners bind
      // so a Soniox TCP error can NEVER throw an unhandled 'error' event.
      params.abortSignal.removeEventListener('abort', onAbort);
      ws.removeListener('open', onOpen);
      clearTimers();
      resolve({
        ws,
        region: inferSonioxRegionFromUrl(params.wsUrl),
        earlyMessages,
        getPostHandshakeError: () => postHandshakeError,
        getPostHandshakeClose: () => postHandshakeClose,
        detachEarlyListeners: detachAll,
      });
    };

    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      detachAll();
      terminateSocketQuietly(ws);
      reject(err);
    };

    const onAbort = () => {
      finishReject(new Error('Soniox Live STT handshake aborted.'));
    };

    const connectTimer = setTimeout(() => {
      finishReject(
        new Error(`Soniox Live STT connection timed out (${params.wsUrl}).`)
      );
    }, params.connectTimeoutMs);

    const onOpen = () => {
      clearTimeout(connectTimer);
      if (params.abortSignal.aborted || params.isAborted()) {
        finishReject(
          new Error('Client disconnected during Soniox Live handshake.')
        );
        return;
      }
      try {
        ws.send(JSON.stringify(sanitizeSonioxStartConfig(params.startConfig)));
        ws.send(JSON.stringify({ type: 'ping' }));
      } catch (err) {
        finishReject(
          err instanceof Error
            ? err
            : new Error('Failed to send Soniox Live start config.')
        );
        return;
      }
      verifyTimer = setTimeout(() => {
        if (ws.readyState === WebSocket.OPEN) {
          finishResolve();
        } else {
          finishReject(
            new Error('Soniox Live STT socket closed before verification.')
          );
        }
      }, params.verifyTimeoutMs);
    };

    const onEarlyMessage = (raw: WebSocket.RawData) => {
      try {
        const msg = JSON.parse(wsRawDataToUtf8(raw)) as SonioxStreamMessage;
        if (!resolved) {
          if (msg.error_message || typeof msg.error_code === 'number') {
            finishReject(createSonioxConfigRejectedError(msg));
            return;
          }
          if (msg.type === 'pong') {
            finishResolve();
            return;
          }
          earlyMessages.push(msg);
          finishResolve();
          return;
        }
        if (msg.type === 'pong') {
          return;
        }
        if (msg.error_message || typeof msg.error_code === 'number') {
          postHandshakeError = createSonioxConfigRejectedError(msg);
          try {
            ws.terminate();
          } catch {
            // Ignore terminate race
          }
          return;
        }
        earlyMessages.push(msg);
      } catch {
        // Ignore malformed frame
      }
    };

    const onError = (err: Error) => {
      const normalized =
        err instanceof Error
          ? err
          : new Error('Soniox Live STT handshake failed.');
      if (!resolved) {
        finishReject(normalized);
        return;
      }
      postHandshakeError = normalized;
      try {
        ws.terminate();
      } catch {
        // Ignore terminate race
      }
    };

    const onClose = (code: number, reasonBuf: Buffer) => {
      const reason = reasonBuf ? reasonBuf.toString('utf8') : '';
      if (!resolved) {
        finishReject(
          new Error(
            `Soniox Live STT closed during handshake (${reason || `code ${code}`}).`
          )
        );
        return;
      }
      postHandshakeClose = { code, reason };
    };

    params.abortSignal.addEventListener('abort', onAbort, { once: true });
    ws.on('open', onOpen);
    ws.on('message', onEarlyMessage);
    ws.on('error', onError);
    ws.on('close', onClose);
  });
}

interface VerifiedReconnectConnection {
  ws: WebSocket;
  wsUrl: string;
  earlyMessages: SonioxStreamMessage[];
  reconnectToken: string;
  reconnectUrl?: string;
  lastRequest: number;
  getPostHandshakeError: () => Error | null;
  getPostHandshakeClose: () => { code: number; reason: string } | null;
  detachEarlyListeners: () => void;
}

async function openAndVerifyReconnectSocket(params: {
  wsUrl: string;
  apiKey: string;
  reconnectToken: string;
  lastSeq: number;
  isAborted: () => boolean;
  abortSignal: AbortSignal;
  connectTimeoutMs: number;
  handshakeTimeoutMs: number;
  webSocketFactory: SonioxWebSocketFactory;
}): Promise<VerifiedReconnectConnection> {
  return new Promise((resolve, reject) => {
    if (params.abortSignal.aborted || params.isAborted()) {
      reject(new Error('Client disconnected during Soniox reconnect handshake.'));
      return;
    }

    let settled = false;
    let resolved = false;
    let connectTimer: ReturnType<typeof setTimeout> | null = null;
    let handshakeTimer: ReturnType<typeof setTimeout> | null = null;
    const earlyMessages: SonioxStreamMessage[] = [];
    let postHandshakeError: Error | null = null;
    let postHandshakeClose: { code: number; reason: string } | null = null;
    let reconnectedToken = '';
    let reconnectedUrl: string | undefined;
    let reconnectedLastRequest = 0;

    const ws = params.webSocketFactory(params.wsUrl, {
      headers: {
        Authorization: `Bearer ${params.apiKey}`,
      },
    });

    const clearTimers = () => {
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      if (handshakeTimer) {
        clearTimeout(handshakeTimer);
        handshakeTimer = null;
      }
    };

    const detachAll = () => {
      params.abortSignal.removeEventListener('abort', onAbort);
      ws.removeListener('open', onOpen);
      ws.removeListener('message', onMessage);
      ws.removeListener('error', onError);
      ws.removeListener('close', onClose);
      clearTimers();
    };

    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      detachAll();
      terminateSocketQuietly(ws);
      reject(err);
    };

    const finishResolve = () => {
      if (settled) return;
      if (params.abortSignal.aborted || params.isAborted()) {
        finishReject(new Error('Client disconnected during Soniox reconnect handshake.'));
        return;
      }
      settled = true;
      resolved = true;
      params.abortSignal.removeEventListener('abort', onAbort);
      ws.removeListener('open', onOpen);
      clearTimers();
      resolve({
        ws,
        wsUrl: params.wsUrl,
        earlyMessages,
        reconnectToken: reconnectedToken,
        ...(reconnectedUrl ? { reconnectUrl: reconnectedUrl } : {}),
        lastRequest: reconnectedLastRequest,
        getPostHandshakeError: () => postHandshakeError,
        getPostHandshakeClose: () => postHandshakeClose,
        detachEarlyListeners: detachAll,
      });
    };

    const onAbort = () => {
      finishReject(new Error('Soniox reconnect handshake aborted.'));
    };

    const onOpen = () => {
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      if (params.abortSignal.aborted || params.isAborted()) {
        finishReject(new Error('Client disconnected during Soniox reconnect handshake.'));
        return;
      }
      try {
        // A reconnect connection must send exactly this control frame first;
        // never a start request, api_key, or ping until reconnected arrives.
        ws.send(
          JSON.stringify({
            type: 'reconnect',
            reconnect_token: params.reconnectToken,
            last_seq: params.lastSeq,
          })
        );
      } catch (err) {
        finishReject(
          err instanceof Error
            ? err
            : new Error('Failed to send Soniox reconnect handshake.')
        );
        return;
      }
      handshakeTimer = setTimeout(() => {
        if (!resolved) {
          finishReject(
            new Error(
              `Soniox reconnect handshake timed out (${params.wsUrl}).`
            )
          );
        }
      }, params.handshakeTimeoutMs);
    };

    const onMessage = (raw: WebSocket.RawData) => {
      let msg: SonioxRecoveryStreamMessage;
      try {
        msg = JSON.parse(wsRawDataToUtf8(raw)) as SonioxRecoveryStreamMessage;
      } catch {
        return;
      }
      if (!resolved) {
        if (
          msg.error_message ||
          typeof msg.error_code === 'number' ||
          msg.error_type === 'reconnect_failed' ||
          msg.type === 'reconnect_failed'
        ) {
          const errorLabel =
            typeof msg.error_code === 'number'
              ? String(msg.error_code)
              : typeof msg.error_type === 'string'
              ? msg.error_type
              : 'error';
          finishReject(
            new Error(
              `Soniox reconnect rejected (${errorLabel}): ${
                msg.error_message || 'reconnect failed'
              }`
            )
          );
          return;
        }
        if (msg.type === 'reconnected') {
          const token = msg.reconnect_token;
          const lastRequest = msg.last_request;
          if (
            typeof token !== 'string' ||
            !token ||
            token.length > SONIOX_STT_RECONNECT_TOKEN_MAX_CHARS
          ) {
            finishReject(
              new Error('Soniox reconnect response contained an invalid reconnect_token.')
            );
            return;
          }
          if (!isFiniteNonNegativeInt(lastRequest)) {
            finishReject(
              new Error('Soniox reconnect response contained an invalid last_request.')
            );
            return;
          }
          reconnectedToken = token;
          reconnectedLastRequest = lastRequest;
          if (typeof msg.reconnect_url === 'string' && msg.reconnect_url) {
            reconnectedUrl = msg.reconnect_url;
          }
          finishResolve();
          return;
        }
        earlyMessages.push(msg);
        return;
      }
      if (msg.type === 'reconnected') return;
      if (msg.error_message || typeof msg.error_code === 'number') {
        const errorLabel =
          typeof msg.error_code === 'number'
            ? String(msg.error_code)
            : 'error';
        postHandshakeError = new Error(
          `Soniox reconnect failed (${errorLabel}): ${
            msg.error_message || 'unknown error'
          }`
        );
        try {
          ws.terminate();
        } catch {
          // Ignore terminate race
        }
        return;
      }
      earlyMessages.push(msg);
    };

    const onError = (err: Error) => {
      const normalized =
        err instanceof Error
          ? err
          : new Error('Soniox reconnect handshake failed.');
      if (!resolved) {
        finishReject(normalized);
        return;
      }
      postHandshakeError = normalized;
      try {
        ws.terminate();
      } catch {
        // Ignore terminate race
      }
    };

    const onClose = (code: number, reasonBuf: Buffer) => {
      const reason = reasonBuf ? reasonBuf.toString('utf8') : '';
      if (!resolved) {
        finishReject(
          new Error(
            `Soniox reconnect closed during handshake (${reason || `code ${code}`}).`
          )
        );
        return;
      }
      postHandshakeClose = { code, reason };
    };

    connectTimer = setTimeout(() => {
      finishReject(
        new Error(`Soniox reconnect connection timed out (${params.wsUrl}).`)
      );
    }, params.connectTimeoutMs);

    params.abortSignal.addEventListener('abort', onAbort, { once: true });
    ws.on('open', onOpen);
    ws.on('message', onMessage);
    ws.on('error', onError);
    ws.on('close', onClose);
  });
}

async function openSonioxSttWithFallback(params: {
  apiKey: string;
  startConfig: SonioxLiveStartPayload;
  isAborted: () => boolean;
  candidateUrls?: string[];
  regionPreference?: 'auto' | 'eu' | 'global';
  connectTimeoutMs: number;
  verifyTimeoutMs: number;
  hedgeDelayMs: number;
  webSocketFactory: SonioxWebSocketFactory;
}): Promise<VerifiedSttConnection> {
  const candidates = resolveSonioxCandidateUrls(
    params.candidateUrls,
    params.regionPreference
  );
  const canUpdateGlobalRegionPref =
    (!params.regionPreference || params.regionPreference === 'auto') &&
    !params.candidateUrls &&
    !process.env.SONIOX_WS_URL?.trim();
  if (candidates.length === 0) {
    throw new Error('Could not connect to Soniox Live STT.');
  }

  if (candidates.length === 1) {
    const singleUrl = candidates[0]!;
    if (params.isAborted()) {
      throw new Error('Client disconnected.');
    }
    const ac = new AbortController();
    const conn = await openAndVerifySttSocket({
      wsUrl: singleUrl,
      apiKey: params.apiKey,
      startConfig: params.startConfig,
      isAborted: params.isAborted,
      abortSignal: ac.signal,
      connectTimeoutMs: params.connectTimeoutMs,
      verifyTimeoutMs: params.verifyTimeoutMs,
      webSocketFactory: params.webSocketFactory,
    });
    if (canUpdateGlobalRegionPref) {
      preferredSonioxRegion = conn.region;
    }
    return conn;
  }

  // Happy Eyeballs staggered regional hedging (750ms): dial preferred region immediately,
  // launch backup region on immediate failure (e.g. region-scoped HTTP 401) or after hedgeDelayMs.
  return new Promise<VerifiedSttConnection>((resolve, reject) => {
    const controllers = candidates.map(() => new AbortController());
    let settled = false;
    let startedCount = 0;
    let failedCount = 0;
    let hedgeTimer: ReturnType<typeof setTimeout> | null = null;
    const errors: Error[] = [];

    const clearHedgeTimer = () => {
      if (hedgeTimer) {
        clearTimeout(hedgeTimer);
        hedgeTimer = null;
      }
    };

    const abortLosers = (winnerIdx: number) => {
      for (let i = 0; i < controllers.length; i++) {
        if (i !== winnerIdx) {
          controllers[i]?.abort();
        }
      }
    };

    const pickBestFailureError = (): Error => {
      if (errors.length === 0) {
        return new Error('Could not connect to Soniox Live STT.');
      }
      // Only treat as fatal auth error if EVERY regional candidate rejected with 401/403;
      // otherwise prefer a transient network/timeout error so a wrong-region 401 never
      // triggers a false fatal API key error.
      const nonAuth = errors.find((e) => !isSonioxAuthError(e));
      return nonAuth ?? errors[errors.length - 1]!;
    };

    const launchCandidate = (index: number) => {
      if (settled || index >= candidates.length) return;
      if (params.isAborted()) {
        settled = true;
        clearHedgeTimer();
        abortLosers(-1);
        reject(new Error('Client disconnected.'));
        return;
      }
      const wsUrl = candidates[index];
      const ac = controllers[index];
      if (!wsUrl || !ac) return;
      startedCount += 1;

      openAndVerifySttSocket({
        wsUrl,
        apiKey: params.apiKey,
        startConfig: params.startConfig,
        isAborted: params.isAborted,
        abortSignal: ac.signal,
        connectTimeoutMs: params.connectTimeoutMs,
        verifyTimeoutMs: params.verifyTimeoutMs,
        webSocketFactory: params.webSocketFactory,
      }).then(
        (conn) => {
          if (settled || params.isAborted()) {
            conn.detachEarlyListeners();
            terminateSocketQuietly(conn.ws);
            return;
          }
          settled = true;
          clearHedgeTimer();
          abortLosers(index);
          if (canUpdateGlobalRegionPref) {
            preferredSonioxRegion = conn.region;
          }
          resolve(conn);
        },
        (err) => {
          const normalized =
            err instanceof Error ? err : new Error(String(err));
          errors.push(normalized);
          failedCount += 1;
          if (settled) return;
          if (params.isAborted()) {
            settled = true;
            clearHedgeTimer();
            abortLosers(-1);
            reject(new Error('Client disconnected.'));
            return;
          }
          if (startedCount < candidates.length) {
            console.warn(
              `[SonioxLive] STT endpoint ${wsUrl} failed (${normalized.message}); trying backup region.`
            );
            clearHedgeTimer();
            launchCandidate(startedCount);
            return;
          }
          if (failedCount >= candidates.length) {
            settled = true;
            clearHedgeTimer();
            reject(pickBestFailureError());
          }
        }
      );
    };

    launchCandidate(0);
    hedgeTimer = setTimeout(() => {
      hedgeTimer = null;
      if (!settled && startedCount < candidates.length) {
        launchCandidate(startedCount);
      }
    }, params.hedgeDelayMs);
  });
}

export interface SonioxSttSessionOptions {
  apiKey: string;
  inputSampleRate: 8000 | 16000;
  ambientNoisy: boolean;
  isAborted: () => boolean;
  buildStartConfig: () => SonioxLiveStartPayload;
  candidateUrls?: string[];
  regionPreference?: 'auto' | 'eu' | 'global';
  webSocketFactory?: SonioxWebSocketFactory;
  connectTimeoutMs?: number;
  verifyTimeoutMs?: number;
  hedgeDelayMs?: number;
  pingIntervalMs?: number;
  staleTimeoutMs?: number;
  asrStallTimeoutMs?: number;
  getAsrStallTimeoutMs?: () => number;
  maxProcessingLagMs?: number;
  refreshIdleDelayMs?: number;
  maxBufferedBytes?: number;
  logPrefix?: string;
  maxSessionMs?: number;
  hardRotateAfterMs?: number;
  zeroTokenSpeechStallTimeoutMs?: number;
  /** Sustained voice without any accepted speech token before reconnecting (default 6s). */
  noAcceptedTokenStallTimeoutMs?: number;
  /** Backward-compatible aliases for `noAcceptedTokenStallTimeoutMs`. */
  voiceWithoutAcceptedStallTimeoutMs?: number;
  deafAsrStallTimeoutMs?: number;
  /** Bounded grace to suppress voice-stall detection while playback/agent_text is active. */
  noAcceptedTokenPlaybackGraceMs?: number;
  teardownTimeoutMs?: number;
  reconnectHandshakeTimeoutMs?: number;
  maxRecoveryBufferFrames?: number;
  maxRecoveryBufferBytes?: number;
  isAcceptedSpeechToken?: (token: SonioxStreamToken) => boolean;
}

export interface SonioxSttSessionHandlers {
  onMessage: (msg: SonioxStreamMessage) => void;
  onHealthEvent: (event: LiveHealthEvent) => void;
  onRuntimeError: (message: string) => void;
  onRuntimeClose: (code: number, reason: string) => void;
  onKeepaliveTick: () => void;
  isRouterIdle: () => boolean;
  isPlaybackOrAgentTextActive?: () => boolean;
  /** True only when actual spoken audio playback is active (not merely a stuck agent_text map). */
  isPlaybackAudioActive?: () => boolean;
  onBeforeAsrStallSwap: () => void;
  onBeforeSocketCommit: (
    reason:
      | 'asr_stall'
      | 'memory_refresh'
      | 'session_rotation'
      | 'periodic-session-refresh'
  ) => void;
  onSessionRotated?: () => void;
  /** Called when an unexpected drop triggers native/fresh STT reconnect recovery. */
  onSttReconnect?: () => void;
}

/**
 * Shared Soniox `stt-rt-v6` WebSocket transport consolidating:
 * - EU/Global 750ms Happy Eyeballs hedging & `SONIOX_WS_URL` override
 * - 4s JSON ping keepalive & 40s stale-silence socket close
 * - 12s deaf-ASR output-gap stall detection & transparent auto-recycle (`asr_stall`)
 * - Silence-gated `memoryUpdate` hot-refresh without wiping live speech
 * - 96 KB upstream audio backpressure guard with throttled `queue_busy` health telemetry
 */
export class SonioxSttSession implements LiveSttSession {
  readonly backend = 'soniox-stt-rt-v6' as const;
  private readonly apiKey: string;
  private readonly bytesPerMs: number;
  private readonly isAborted: () => boolean;
  private readonly buildStartConfig: () => SonioxLiveStartPayload;
  private readonly candidateUrls?: string[];
  private readonly regionPreference?: 'auto' | 'eu' | 'global';
  private readonly webSocketFactory: SonioxWebSocketFactory;
  private readonly connectTimeoutMs: number;
  private readonly verifyTimeoutMs: number;
  private readonly hedgeDelayMs: number;
  private readonly pingIntervalMs: number;
  private readonly staleTimeoutMs: number;
  private readonly getAsrStallTimeoutMs: () => number;
  private readonly maxProcessingLagMs: number;
  private readonly refreshIdleDelayMs: number;
  private readonly maxBufferedBytes: number;
  private readonly logPrefix: string;
  private readonly maxSessionMs: number;
  private readonly hardRotateAfterMs: number;
  private readonly zeroTokenSpeechStallTimeoutMs: number;
  private readonly noAcceptedTokenStallTimeoutMs: number;
  private readonly noAcceptedTokenPlaybackGraceMs: number;
  private readonly teardownTimeoutMs: number;
  private readonly reconnectHandshakeTimeoutMs: number;
  private readonly maxRecoveryBufferFrames: number;
  private readonly maxRecoveryBufferBytes: number;
  private readonly isAcceptedSpeechToken: (token: SonioxStreamToken) => boolean;

  private initialConn: VerifiedSttConnection | null;
  private activeWs: WebSocket;
  private activeRegion: SonioxRegion;
  private handlers: SonioxSttSessionHandlers | null = null;
  private closed = false;
  private started = false;
  private currentAmbientNoisy: boolean;

  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private memoryRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private periodicRotateTimer: ReturnType<typeof setTimeout> | null = null;
  private pingSeq = 0;
  private reconnectToken: string | undefined;
  private reconnectUrl: string | undefined;
  private lastSeq = 0;
  private outboundSeq = 0;
  private outboundBuffer: BufferedOutboundFrame[] = [];
  private outboundBufferBytes = 0;
  private freshReplayFromSeq: number | null = null;
  private pendingPingAcks: number[] = [];
  private receivedFinished = false;
  private nativeRecoveryInFlight = false;
  private lastStartConfigJson = '';

  private audioSentBytes = 0;
  private lastFinalAudioProcMs = 0;
  private lastTotalAudioProcMs = 0;
  private lastMessageAt: number;
  private lastAnyMessageAt: number;
  private lastSpeechOrProcAt: number;
  private lastProcAdvanceAt: number;
  private lastAcceptedSpeechTokenAt: number;
  private lastTokenAt: number;
  private activeAudioStreamStartedAt: number | null = null;
  private activeVoiceWithoutAcceptedSince: number | null = null;
  private lastVoiceActivityAt = 0;
  private sawNonAcceptedSpeechTokensWithoutAccepted = false;
  private lastSttReconnectCause: SonioxSttReconnectCause | null = null;
  private lastNonSilentAudioSentAt = 0;
  private loudSpeechStreamStartedAt: number | null = null;
  private lastLoudSpeechAudioSentAt = 0;
  private ambientFloorRms = 0;
  private steadyAmbientSinceAt: number | null = null;
  private lastAmbientFloorSampleAt = 0;
  private nonSilentAudioFrameSeq = 0;
  private recycleInFlight = false;
  private highProcessingLagTicks = 0;
  private pendingMemoryRefresh = false;
  private pendingMemoryRefreshForceFresh = false;
  private memoryRefreshRequestedAt = 0;
  private streamOpenedAt = Date.now();
  private streamHasDecoderHistory = false;
  private pendingPeriodicFreshRotation = false;
  private pendingLoopFreshRotation = false;
  private pendingLoopFreshRotationSinceAt = 0;

  private droppedUpstreamAudioFrames = 0;
  private lastUpstreamDropHealthAt = 0;

  private constructor(
    options: SonioxSttSessionOptions,
    verified: VerifiedSttConnection,
    initialStartConfigJson: string
  ) {
    this.apiKey = options.apiKey;
    this.bytesPerMs = (options.inputSampleRate * 2) / 1000;
    this.isAborted = options.isAborted;
    this.buildStartConfig = options.buildStartConfig;
    this.candidateUrls = options.candidateUrls;
    this.regionPreference = options.regionPreference;
    this.webSocketFactory =
      options.webSocketFactory ?? defaultWebSocketFactory;
    this.connectTimeoutMs =
      options.connectTimeoutMs ?? SONIOX_STT_CONNECT_TIMEOUT_MS;
    this.verifyTimeoutMs =
      options.verifyTimeoutMs ?? SONIOX_STT_CONFIG_VERIFY_MS;
    this.hedgeDelayMs = options.hedgeDelayMs ?? SONIOX_STT_HEDGE_DELAY_MS;
    this.pingIntervalMs =
      options.pingIntervalMs ?? SONIOX_STT_KEEPALIVE_INTERVAL_MS;
    this.staleTimeoutMs =
      options.staleTimeoutMs ?? SONIOX_STT_STALE_SILENCE_TIMEOUT_MS;
    const staticAsrStallTimeoutMs =
      options.asrStallTimeoutMs ?? SONIOX_STT_ASR_STALL_TIMEOUT_MS;
    this.getAsrStallTimeoutMs =
      options.getAsrStallTimeoutMs ?? (() => staticAsrStallTimeoutMs);
    this.maxProcessingLagMs =
      typeof options.maxProcessingLagMs === 'number' &&
      Number.isFinite(options.maxProcessingLagMs) &&
      options.maxProcessingLagMs > 0
        ? options.maxProcessingLagMs
        : SONIOX_STT_MAX_PROCESSING_LAG_MS;
    this.refreshIdleDelayMs =
      options.refreshIdleDelayMs ?? STT_REFRESH_IDLE_DELAY_MS;
    this.maxBufferedBytes =
      options.maxBufferedBytes ?? MAX_SONIOX_WS_BUFFERED_BYTES;
    this.logPrefix = options.logPrefix ?? '[UnifiedLiveBridge]';
    this.maxSessionMs =
      typeof options.maxSessionMs === 'number' &&
      Number.isFinite(options.maxSessionMs) &&
      options.maxSessionMs > 0
        ? options.maxSessionMs
        : SONIOX_STT_MAX_SESSION_MS;
    this.hardRotateAfterMs =
      typeof options.hardRotateAfterMs === 'number' &&
      Number.isFinite(options.hardRotateAfterMs) &&
      options.hardRotateAfterMs > 0
        ? Math.max(this.maxSessionMs, Math.round(options.hardRotateAfterMs))
        : Math.max(this.maxSessionMs, SONIOX_STT_HARD_ROTATE_AFTER_MS);
    this.zeroTokenSpeechStallTimeoutMs =
      typeof options.zeroTokenSpeechStallTimeoutMs === 'number' &&
      Number.isFinite(options.zeroTokenSpeechStallTimeoutMs)
        ? options.zeroTokenSpeechStallTimeoutMs <= 0
          ? 0
          : Math.max(
              1,
              Math.round(options.zeroTokenSpeechStallTimeoutMs)
            )
        : SONIOX_STT_ZERO_TOKEN_SPEECH_STALL_MS;
    const configuredNoAcceptedTimeout =
      options.noAcceptedTokenStallTimeoutMs ??
      options.voiceWithoutAcceptedStallTimeoutMs ??
      options.deafAsrStallTimeoutMs;
    this.noAcceptedTokenStallTimeoutMs =
      typeof configuredNoAcceptedTimeout === 'number' &&
      Number.isFinite(configuredNoAcceptedTimeout)
        ? configuredNoAcceptedTimeout <= 0
          ? 0
          : Math.max(1, Math.round(configuredNoAcceptedTimeout))
        : SONIOX_STT_NO_ACCEPTED_TOKEN_STALL_MS;
    this.noAcceptedTokenPlaybackGraceMs =
      typeof options.noAcceptedTokenPlaybackGraceMs === 'number' &&
      Number.isFinite(options.noAcceptedTokenPlaybackGraceMs) &&
      options.noAcceptedTokenPlaybackGraceMs >= 0
        ? Math.round(options.noAcceptedTokenPlaybackGraceMs)
        : SONIOX_STT_DEFAULT_PLAYBACK_GRACE_MS;
    this.teardownTimeoutMs =
      typeof options.teardownTimeoutMs === 'number' &&
      Number.isFinite(options.teardownTimeoutMs) &&
      options.teardownTimeoutMs > 0
        ? Math.round(options.teardownTimeoutMs)
        : SONIOX_STT_TEARDOWN_TIMEOUT_MS;
    this.reconnectHandshakeTimeoutMs =
      typeof options.reconnectHandshakeTimeoutMs === 'number' &&
      Number.isFinite(options.reconnectHandshakeTimeoutMs) &&
      options.reconnectHandshakeTimeoutMs > 0
        ? Math.round(options.reconnectHandshakeTimeoutMs)
        : this.connectTimeoutMs;
    this.maxRecoveryBufferFrames =
      typeof options.maxRecoveryBufferFrames === 'number' &&
      Number.isFinite(options.maxRecoveryBufferFrames) &&
      options.maxRecoveryBufferFrames > 0
        ? Math.floor(options.maxRecoveryBufferFrames)
        : SONIOX_STT_RECONNECT_BUFFER_MAX_FRAMES;
    this.maxRecoveryBufferBytes =
      typeof options.maxRecoveryBufferBytes === 'number' &&
      Number.isFinite(options.maxRecoveryBufferBytes) &&
      options.maxRecoveryBufferBytes > 0
        ? Math.floor(options.maxRecoveryBufferBytes)
        : SONIOX_STT_RECONNECT_BUFFER_MAX_BYTES;
    this.currentAmbientNoisy = Boolean(options.ambientNoisy);
    this.isAcceptedSpeechToken =
      options.isAcceptedSpeechToken ?? defaultIsAcceptedSpeechToken;
    this.lastStartConfigJson = initialStartConfigJson;

    this.initialConn = verified;
    this.activeWs = verified.ws;
    this.activeRegion = verified.region;
    const now = Date.now();
    this.lastMessageAt = now;
    this.lastAnyMessageAt = now;
    this.lastSpeechOrProcAt = now;
    this.lastProcAdvanceAt = now;
    this.lastAcceptedSpeechTokenAt = now;
    this.lastTokenAt = now;
    this.streamOpenedAt = now;
  }

  getLastSttReconnectCause(): SonioxSttReconnectCause | null {
    return this.lastSttReconnectCause;
  }

  static async connect(
    options: SonioxSttSessionOptions
  ): Promise<SonioxSttSession> {
    const initialStartConfig = sanitizeSonioxStartConfig(
      options.buildStartConfig()
    );
    const verified = await openSonioxSttWithFallback({
      apiKey: options.apiKey,
      startConfig: initialStartConfig,
      isAborted: options.isAborted,
      candidateUrls: options.candidateUrls,
      regionPreference: options.regionPreference,
      connectTimeoutMs:
        options.connectTimeoutMs ?? SONIOX_STT_CONNECT_TIMEOUT_MS,
      verifyTimeoutMs: options.verifyTimeoutMs ?? SONIOX_STT_CONFIG_VERIFY_MS,
      hedgeDelayMs: options.hedgeDelayMs ?? SONIOX_STT_HEDGE_DELAY_MS,
      webSocketFactory: options.webSocketFactory ?? defaultWebSocketFactory,
    });

    const session = new SonioxSttSession(
      options,
      verified,
      JSON.stringify(initialStartConfig)
    );
    session.assertPostHandshakeHealthy();
    return session;
  }

  get region(): SonioxRegion {
    return this.activeRegion;
  }

  assertPostHandshakeHealthy(): void {
    const conn = this.initialConn;
    if (!conn) return;
    const postErr = conn.getPostHandshakeError();
    const postClose = conn.getPostHandshakeClose();
    if (
      this.isAborted() ||
      postErr ||
      postClose ||
      conn.ws.readyState !== WebSocket.OPEN
    ) {
      this.abortBeforeStart();
      if (this.isAborted()) {
        throw new Error('Client disconnected during Soniox Live setup.');
      }
      throw (
        postErr ??
        new Error(
          `Soniox Live STT socket closed during setup (code=${
            postClose?.code ?? 'unknown'
          }${postClose?.reason ? `: ${postClose.reason}` : ''}).`
        )
      );
    }
  }

  abortBeforeStart(): void {
    if (this.closed) return;
    this.closed = true;
    this.resetRecoveryState();
    const conn = this.initialConn;
    this.initialConn = null;
    if (conn) {
      conn.detachEarlyListeners();
      terminateSocketQuietly(conn.ws);
    } else {
      terminateSocketQuietly(this.activeWs);
    }
  }

  start(handlers: SonioxSttSessionHandlers): void {
    if (this.closed || this.started) return;
    this.started = true;
    this.handlers = handlers;

    // Attach runtime listeners BEFORE detaching early handshake listeners so there is
    // never a window with zero 'error' listeners on activeWs.
    this.attachSocketListeners(this.activeWs);

    const conn = this.initialConn;
    this.initialConn = null;
    if (conn) {
      conn.detachEarlyListeners();
      for (const earlyMsg of conn.earlyMessages) {
        if (this.closed || this.isAborted()) break;
        this.handleInboundMessage(earlyMsg);
      }
    }

    this.keepaliveTimer = setInterval(() => {
      this.runKeepaliveTick();
    }, this.pingIntervalMs);
    this.keepaliveTimer.unref?.();
  }

  updateAmbientNoisy(noisy: boolean): void {
    this.currentAmbientNoisy = Boolean(noisy);
  }

  noteFinalAudioProcMs(finalAudioProcMs: number): void {
    if (
      Number.isFinite(finalAudioProcMs) &&
      finalAudioProcMs > this.lastFinalAudioProcMs
    ) {
      this.lastFinalAudioProcMs = finalAudioProcMs;
    }
  }

  private getLagMsAgainstProcMs(procMs: number): number {
    if (procMs <= 0 || this.audioSentBytes <= 0) return 0;
    const sentMs = this.audioSentBytes / this.bytesPerMs;
    return Math.max(0, sentMs - procMs);
  }

  getCurrentSttLagMs(): number {
    return this.getLagMsAgainstProcMs(this.lastFinalAudioProcMs);
  }

  /**
   * Audio-duration lead of the client stream over Soniox's total processed audio
   * (`total_audio_proc_ms`, final + non-final). Unlike `final_audio_proc_ms`, this
   * advances during continuous speech and exposes real processing backlog.
   */
  getCurrentProcessingLagMs(): number {
    return this.getLagMsAgainstProcMs(this.lastTotalAudioProcMs);
  }

  private resetRecoveryState(): void {
    this.reconnectToken = undefined;
    this.reconnectUrl = undefined;
    this.lastSeq = 0;
    this.outboundSeq = 0;
    this.outboundBuffer = [];
    this.outboundBufferBytes = 0;
    this.freshReplayFromSeq = null;
    this.pendingPingAcks = [];
    this.receivedFinished = false;
    this.nativeRecoveryInFlight = false;
  }

  private appendOutboundRecoveryFrame(payload: string | Buffer): number {
    const seq = ++this.outboundSeq;
    const bytes =
      typeof payload === 'string' ? Buffer.byteLength(payload, 'utf8') : payload.length;
    this.outboundBuffer.push({ seq, payload, bytes });
    this.outboundBufferBytes += bytes;
    while (
      this.outboundBuffer.length > this.maxRecoveryBufferFrames ||
      (this.outboundBufferBytes > this.maxRecoveryBufferBytes &&
        this.outboundBuffer.length > 1)
    ) {
      const dropped = this.outboundBuffer.shift();
      if (!dropped) break;
      this.outboundBufferBytes -= dropped.bytes;
    }
    return seq;
  }

  private beginFreshReplayCapture(): void {
    if (this.freshReplayFromSeq === null) {
      this.freshReplayFromSeq = this.outboundSeq + 1;
    }
  }

  private appendQueuedOutboundFrame(payload: string | Buffer): number {
    this.beginFreshReplayCapture();
    return this.appendOutboundRecoveryFrame(payload);
  }

  private takeFreshReplayFrames(): BufferedOutboundFrame[] {
    if (this.freshReplayFromSeq === null) return [];
    const minSeq = this.freshReplayFromSeq;
    // Cold fresh-socket replay is audio-only: never replay JSON control frames
    // (agent_text/finalize) that may have been queued while the old socket was
    // retiring after upstream cleared its echo-suppression maps.
    const frames = this.outboundBuffer.filter(
      (frame) => frame.seq >= minSeq && Buffer.isBuffer(frame.payload)
    );
    this.freshReplayFromSeq = null;
    return frames;
  }

  /**
   * Resets native-reconnect metadata while retaining frames that were accepted
   * while no STT socket was open (fresh recycle / drop-recovery fallback), so
   * `installFreshConnection` can replay them onto the replacement socket.
   */
  private resetRecoveryStatePreservingQueuedFrames(): void {
    const preserved = this.takeFreshReplayFrames();
    this.resetRecoveryState();
    if (preserved.length > 0) {
      this.freshReplayFromSeq = 1;
      for (const frame of preserved) {
        this.appendOutboundRecoveryFrame(frame.payload);
      }
    }
  }

  private canQueueDuringNativeRecovery(): boolean {
    return (
      this.nativeRecoveryInFlight &&
      !this.closed &&
      !this.isAborted() &&
      typeof this.reconnectToken === 'string' &&
      this.reconnectToken.length > 0
    );
  }

  private canQueueDuringReconnect(): boolean {
    if (this.closed || this.isAborted()) return false;
    if (this.canQueueDuringNativeRecovery()) return true;
    return (
      this.recycleInFlight && this.activeWs.readyState !== WebSocket.OPEN
    );
  }

  private recordUpstreamBackpressureDrop(): void {
    this.droppedUpstreamAudioFrames += 1;
    const now = Date.now();
    if (
      this.lastUpstreamDropHealthAt === 0 ||
      now - this.lastUpstreamDropHealthAt >=
        SONIOX_AUDIO_DROP_HEALTH_THROTTLE_MS
    ) {
      this.lastUpstreamDropHealthAt = now;
      console.warn(
        `${this.logPrefix} Dropping upstream audio due to Soniox WS backpressure (bufferedAmount=${this.activeWs.bufferedAmount}, limit=${this.maxBufferedBytes}, dropped=${this.droppedUpstreamAudioFrames}).`
      );
      this.handlers?.onHealthEvent({
        code: 'queue_busy',
        severity: 'warn',
        message:
          'Upstream speech connection is busy — skipped queued audio to stay live.',
        detail: `sonioxWsBufferedBytes=${this.activeWs.bufferedAmount} dropped=${this.droppedUpstreamAudioFrames}`,
      });
    }
  }

  private gateUpstreamAudioSend(): { accepted: boolean; wsOpen: boolean } {
    const wsOpen = this.activeWs.readyState === WebSocket.OPEN;
    if (!wsOpen && !this.canQueueDuringReconnect()) {
      return { accepted: false, wsOpen };
    }
    if (wsOpen && this.activeWs.bufferedAmount > this.maxBufferedBytes) {
      this.recordUpstreamBackpressureDrop();
      return { accepted: false, wsOpen };
    }
    return { accepted: true, wsOpen };
  }

  private sendValidatedPcm16(
    pcm: Buffer,
    wsOpen: boolean,
    onPcmSent?: (pcm: Buffer, now: number) => void
  ): void {
    // PCM16LE requires 2 bytes per sample; truncate any stray trailing odd byte
    // so Soniox never shifts sample alignment into permanent static.
    const evenByteLength = pcm.length & ~1;
    if (evenByteLength <= 0) return;

    const payload =
      evenByteLength === pcm.length ? pcm : pcm.subarray(0, evenByteLength);
    try {
      if (wsOpen) {
        this.activeWs.send(payload);
        this.appendOutboundRecoveryFrame(payload);
      } else {
        // Reconnect/recycle handshake is in flight: retain audio so it is
        // replayed either after `reconnected` or onto the fresh socket.
        this.appendQueuedOutboundFrame(payload);
      }
      this.audioSentBytes += evenByteLength;
      const now = Date.now();
      onPcmSent?.(payload, now);
      const frameRms = computePcm16Rms(payload);
      this.updateAmbientNoiseFloor(frameRms, now);
      const rmsThreshold = this.currentAmbientNoisy
        ? SONIOX_AMBIENT_NOISY_RMS_THRESHOLD
        : SONIOX_QUIET_RMS_THRESHOLD;
      if (frameRms >= rmsThreshold) {
        const hadAudioQuietGap =
          this.lastNonSilentAudioSentAt > 0 &&
          now - this.lastNonSilentAudioSentAt >=
            SONIOX_STT_VOICE_QUIET_GAP_MS;
        if (hadAudioQuietGap) {
          this.activeAudioStreamStartedAt = null;
          this.loudSpeechStreamStartedAt = null;
          this.lastLoudSpeechAudioSentAt = 0;
        }
        if (
          this.activeVoiceWithoutAcceptedSince !== null &&
          this.lastVoiceActivityAt > 0 &&
          now - this.lastVoiceActivityAt >= SONIOX_STT_VOICE_QUIET_GAP_MS
        ) {
          this.resetVoiceWithoutAcceptedTracking();
          this.loudSpeechStreamStartedAt = null;
          this.lastLoudSpeechAudioSentAt = 0;
        }
        this.lastNonSilentAudioSentAt = now;
        this.nonSilentAudioFrameSeq += 1;
        if (this.activeAudioStreamStartedAt === null) {
          this.activeAudioStreamStartedAt = now;
        }
        const speechRmsThreshold = this.getEffectiveSpeechRmsThreshold(now);
        if (frameRms >= speechRmsThreshold) {
          const hadVoiceQuietGap =
            this.lastVoiceActivityAt > 0 &&
            now - this.lastVoiceActivityAt >= SONIOX_STT_VOICE_QUIET_GAP_MS;
          if (hadVoiceQuietGap) {
            this.resetVoiceWithoutAcceptedTracking();
          }
          this.lastVoiceActivityAt = now;
          if (this.activeVoiceWithoutAcceptedSince === null) {
            this.activeVoiceWithoutAcceptedSince = now;
            this.sawNonAcceptedSpeechTokensWithoutAccepted = false;
          }
        } else if (
          this.activeVoiceWithoutAcceptedSince !== null &&
          this.lastVoiceActivityAt > 0 &&
          now - this.lastVoiceActivityAt >= SONIOX_STT_VOICE_QUIET_GAP_MS
        ) {
          this.resetVoiceWithoutAcceptedTracking();
        }
        if (
          !this.isPlaybackOrAgentTextActive() &&
          frameRms >= SONIOX_LOUD_SPEECH_RMS_THRESHOLD
        ) {
          if (
            this.loudSpeechStreamStartedAt !== null &&
            this.lastLoudSpeechAudioSentAt > 0 &&
            now - this.lastLoudSpeechAudioSentAt >
              Math.max(this.pingIntervalMs * 3, 10_000)
          ) {
            this.loudSpeechStreamStartedAt = now;
          }
          this.lastLoudSpeechAudioSentAt = now;
          if (this.loudSpeechStreamStartedAt === null) {
            this.loudSpeechStreamStartedAt = now;
          }
        }
      }
    } catch {
      // Ignore send race while socket is closing
    }
  }

  sendAudioPcm16(
    pcm: Buffer,
    onPcmSent?: (pcm: Buffer, now: number) => void
  ): void {
    if (this.closed || this.isAborted() || !Buffer.isBuffer(pcm)) return;
    if (pcm.length <= 0) return;
    if (pcm.length > MAX_AUDIO_PCM16_BYTES) return;
    const gate = this.gateUpstreamAudioSend();
    if (!gate.accepted) return;
    this.sendValidatedPcm16(pcm, gate.wsOpen, onPcmSent);
  }

  sendAudioBase64(
    base64Pcm: string,
    onPcmSent?: (pcm: Buffer, now: number) => void
  ): void {
    if (this.closed || this.isAborted() || !base64Pcm) return;
    if (base64Pcm.length > MAX_AUDIO_BASE64_LENGTH) return;
    if (base64Pcm.length % 4 === 1) return;
    if (decodedBase64ByteLength(base64Pcm) > MAX_AUDIO_PCM16_BYTES) return;
    // Preserve original order: reject on closed/backpressure BEFORE decoding.
    const gate = this.gateUpstreamAudioSend();
    if (!gate.accepted) return;
    const pcm = Buffer.from(base64Pcm, 'base64');
    if (pcm.length > MAX_AUDIO_PCM16_BYTES) return;
    this.sendValidatedPcm16(pcm, gate.wsOpen, onPcmSent);
  }

  sendFinalize(): boolean {
    if (this.closed || this.isAborted()) return false;
    const payload = JSON.stringify({ type: 'finalize' });
    if (this.activeWs.readyState !== WebSocket.OPEN) {
      if (this.canQueueDuringReconnect()) {
        this.appendQueuedOutboundFrame(payload);
        return true;
      }
      return false;
    }
    try {
      this.activeWs.send(payload);
      this.appendOutboundRecoveryFrame(payload);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Feeds the exact translated text that is playing through the iPhone speaker
   * into Soniox's closed-loop `agent_text` echo-suppression channel. Long text
   * is split into <=2000-char frames (closing the segment only on the final
   * frame) instead of silently truncating.
   */
  sendAgentText(text: string, endOfSegment: boolean): boolean {
    if (this.closed || this.isAborted()) return false;
    const raw = typeof text === 'string' ? text : '';
    const hasDecoderConditioning = raw.length > 0 || endOfSegment;
    const payloads = buildAgentTextPayloads(raw, endOfSegment);
    if (this.activeWs.readyState !== WebSocket.OPEN) {
      if (this.canQueueDuringReconnect()) {
        for (const payload of payloads) {
          this.appendQueuedOutboundFrame(payload);
        }
        if (hasDecoderConditioning) {
          this.streamHasDecoderHistory = true;
        }
        return true;
      }
      return false;
    }
    try {
      for (const payload of payloads) {
        this.activeWs.send(payload);
        this.appendOutboundRecoveryFrame(payload);
      }
      if (hasDecoderConditioning) {
        this.streamHasDecoderHistory = true;
      }
      return true;
    } catch {
      return false;
    }
  }

  terminateActiveSocket(): void {
    try {
      this.activeWs.terminate();
    } catch {
      // Ignore terminate race
    }
  }

  scheduleMemoryRefresh(options?: { forceFresh?: boolean }): void {
    if (this.closed || this.isAborted()) return;
    if (options?.forceFresh) {
      this.pendingMemoryRefreshForceFresh = true;
    }
    this.pendingMemoryRefresh = true;
    if (this.memoryRefreshRequestedAt === 0) {
      this.memoryRefreshRequestedAt = Date.now();
    }
    this.clearMemoryRefreshTimer();

    const checkAndRefresh = () => {
      this.memoryRefreshTimer = null;
      if (this.closed || this.isAborted() || !this.pendingMemoryRefresh) return;
      if (this.recycleInFlight) {
        this.memoryRefreshTimer = setTimeout(
          checkAndRefresh,
          STT_REFRESH_POLL_MS
        );
        this.memoryRefreshTimer.unref?.();
        return;
      }
      const now = Date.now();
      const isRouterIdle = this.isRouterIdle();
      const isAudioQuiet =
        this.lastNonSilentAudioSentAt === 0 ||
        now - this.lastNonSilentAudioSentAt >= this.refreshIdleDelayMs ||
        this.lastVoiceActivityAt === 0 ||
        now - this.lastVoiceActivityAt >=
          Math.max(this.refreshIdleDelayMs, SONIOX_STT_VOICE_QUIET_GAP_MS);
      const exceededMaxWait =
        now - this.memoryRefreshRequestedAt >= STT_REFRESH_MAX_WAIT_MS;

      if (isRouterIdle && (isAudioQuiet || exceededMaxWait)) {
        const requestedAt = this.memoryRefreshRequestedAt;
        const forceFresh = this.pendingMemoryRefreshForceFresh;
        this.pendingMemoryRefresh = false;
        this.pendingMemoryRefreshForceFresh = false;
        this.memoryRefreshRequestedAt = 0;
        void this.recycleSocket('memory_refresh', {
          allowBusyAudio: exceededMaxWait,
          requestedAt,
          ...(forceFresh ? { freshStream: true } : {}),
        });
        return;
      }

      const pollDelay = Math.min(
        STT_REFRESH_POLL_MS,
        Math.max(20, this.refreshIdleDelayMs)
      );
      this.memoryRefreshTimer = setTimeout(checkAndRefresh, pollDelay);
      this.memoryRefreshTimer.unref?.();
    };

    this.memoryRefreshTimer = setTimeout(
      checkAndRefresh,
      Math.max(0, this.refreshIdleDelayMs)
    );
    this.memoryRefreshTimer.unref?.();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearTimers();
    const conn = this.initialConn;
    this.initialConn = null;
    if (conn) {
      conn.detachEarlyListeners();
    }
    const ws = this.activeWs;
    this.resetRecoveryState();
    ws.removeAllListeners();
    ws.on('error', () => {
      // Ignore late errors after close
    });
    if (ws.readyState === WebSocket.OPEN) {
      void this.drainSocketAfterEmptyFrame(ws, {
        reason: 'Client disconnected',
        forwardMessages: true,
        timeoutMs: this.teardownTimeoutMs,
      });
    } else {
      terminateSocketQuietly(ws);
    }
  }

  private drainSocketAfterEmptyFrame(
    ws: WebSocket,
    options: {
      reason: string;
      forwardMessages: boolean;
      timeoutMs: number;
    }
  ): Promise<void> {
    return new Promise((resolve) => {
      let finished = false;
      let timer: ReturnType<typeof setTimeout> | null = null;

      const cleanup = (
        outcome: 'finished' | 'closed' | 'timeout' | 'error'
      ) => {
        if (finished) return;
        finished = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        ws.removeListener('message', onMessage);
        ws.removeListener('close', onClose);
        ws.removeListener('error', onError);
        ws.on('error', () => {
          // Preserve a permanent no-op error sink after teardown listeners detach.
        });
        if (outcome === 'timeout' || outcome === 'error') {
          terminateSocketQuietly(ws);
        } else if (outcome === 'finished') {
          try {
            if (ws.readyState === WebSocket.OPEN) {
              ws.close(1000, options.reason);
            }
          } catch {
            terminateSocketQuietly(ws);
          }
        }
        resolve();
      };

      const onMessage = (raw: WebSocket.RawData) => {
        let parsed: SonioxStreamMessage | null = null;
        try {
          parsed = JSON.parse(wsRawDataToUtf8(raw)) as SonioxStreamMessage;
        } catch {
          parsed = null;
        }
        if (parsed && options.forwardMessages && parsed.type !== 'pong') {
          try {
            this.handlers?.onMessage(parsed);
          } catch {
            // Never let a teardown drain callback break socket cleanup
          }
        }
        if (parsed && parsed.finished === true) {
          cleanup('finished');
        }
      };
      const onClose = () => cleanup('closed');
      const onError = () => cleanup('error');

      ws.on('message', onMessage);
      ws.on('close', onClose);
      ws.on('error', onError);

      if (ws.readyState !== WebSocket.OPEN) {
        cleanup('closed');
        return;
      }
      try {
        // Empty *text* frame signals graceful Soniox STT stream end. An empty
        // binary frame would be treated as an empty audio packet instead.
        ws.send('');
      } catch {
        cleanup('error');
        return;
      }
      timer = setTimeout(() => cleanup('timeout'), options.timeoutMs);
      timer.unref?.();
    });
  }

  private clearMemoryRefreshTimer(): void {
    if (this.memoryRefreshTimer) {
      clearTimeout(this.memoryRefreshTimer);
      this.memoryRefreshTimer = null;
    }
  }

  private clearPeriodicRotateTimer(): void {
    if (this.periodicRotateTimer) {
      clearTimeout(this.periodicRotateTimer);
      this.periodicRotateTimer = null;
    }
  }

  private clearTimers(): void {
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
    this.clearMemoryRefreshTimer();
    this.clearPeriodicRotateTimer();
  }

  private captureReconnectMetadata(msg: SonioxStreamMessage): void {
    const recovery = msg as SonioxRecoveryStreamMessage;
    if (
      typeof recovery.reconnect_token === 'string' &&
      recovery.reconnect_token &&
      recovery.reconnect_token.length <= SONIOX_STT_RECONNECT_TOKEN_MAX_CHARS
    ) {
      this.reconnectToken = recovery.reconnect_token;
    }
    if (recovery.reconnect_url !== undefined) {
      const validated = resolveValidatedReconnectUrl(
        recovery.reconnect_url,
        this.candidateUrls
      );
      if (validated) {
        this.reconnectUrl = validated;
      } else {
        console.warn(
          `${this.logPrefix} Rejected unsafe Soniox reconnect_url.`
        );
        this.reconnectUrl = undefined;
      }
    }
    const seq = readPositiveSequence(recovery.seq);
    if (seq !== undefined) {
      this.lastSeq = Math.max(this.lastSeq, seq);
    }
    if (isFiniteNonNegativeInt(recovery.last_seq)) {
      this.lastSeq = Math.max(this.lastSeq, recovery.last_seq);
    }
  }

  private pruneRecoveryBufferThrough(seq: number): void {
    if (this.outboundBuffer.length === 0) return;
    const remaining: BufferedOutboundFrame[] = [];
    let bytes = 0;
    for (const frame of this.outboundBuffer) {
      if (frame.seq <= seq) continue;
      remaining.push(frame);
      bytes += frame.bytes;
    }
    this.outboundBuffer = remaining;
    this.outboundBufferBytes = bytes;
  }

  private acknowledgePong(): void {
    const snapshot = this.pendingPingAcks.shift();
    if (snapshot !== undefined) {
      this.pruneRecoveryBufferThrough(snapshot);
    }
  }

  private handleInboundMessage(msg: SonioxStreamMessage): void {
    const recovery = msg as SonioxRecoveryStreamMessage;
    const seq = readPositiveSequence(recovery.seq);
    if (seq !== undefined && seq <= this.lastSeq) {
      // Soniox replays responses after last_seq on reconnect; ignore any
      // duplicate seq that was already delivered to the turn pipeline.
      return;
    }
    this.captureReconnectMetadata(msg);

    const hasTokens = Array.isArray(msg.tokens) && msg.tokens.length > 0;
    const hasAcceptedSpeechTokens =
      Array.isArray(msg.tokens) &&
      msg.tokens.some((token) => this.isAcceptedSpeechToken(token));
    const procAdvanced =
      typeof msg.total_audio_proc_ms === 'number' &&
      Number.isFinite(msg.total_audio_proc_ms) &&
      msg.total_audio_proc_ms > this.lastTotalAudioProcMs;
    const now = Date.now();
    this.lastAnyMessageAt = now;
    if (procAdvanced) {
      this.lastTotalAudioProcMs = msg.total_audio_proc_ms!;
      this.lastProcAdvanceAt = now;
    }
    if (hasAcceptedSpeechTokens) {
      this.lastSpeechOrProcAt = now;
      this.activeAudioStreamStartedAt = null;
      this.streamHasDecoderHistory = true;
      this.lastAcceptedSpeechTokenAt = now;
      this.lastTokenAt = now;
      this.activeVoiceWithoutAcceptedSince = null;
      this.lastVoiceActivityAt = 0;
      this.sawNonAcceptedSpeechTokensWithoutAccepted = false;
      this.loudSpeechStreamStartedAt = null;
    } else if (procAdvanced) {
      // Raw processing progress keeps the legacy 12s output-gap detector quiet,
      // but NEVER resets the accepted-speech-only voice-without-token timer.
      this.lastSpeechOrProcAt = now;
      this.activeAudioStreamStartedAt = null;
    }
    if (hasTokens && !hasAcceptedSpeechTokens) {
      const hasSpeechLikeRejectedToken = msg.tokens!.some((token) => {
        const text = typeof token.text === 'string' ? token.text : '';
        return (
          text.trim().length > 0 &&
          text !== '<end>' &&
          text !== '<fin>' &&
          token.translation_status !== 'translation'
        );
      });
      if (
        hasSpeechLikeRejectedToken &&
        this.activeVoiceWithoutAcceptedSince !== null
      ) {
        this.sawNonAcceptedSpeechTokensWithoutAccepted = true;
      }
    }
    if (msg.finished === true) {
      this.receivedFinished = true;
    }
    this.handlers?.onMessage(msg);
  }

  private attachSocketListeners(ws: WebSocket): void {
    // WebSocket protocol pong only refreshes transport liveness (NEVER `lastSpeechOrProcAt`!)
    ws.on('pong', () => {
      if (ws !== this.activeWs) return;
      this.lastMessageAt = Date.now();
    });

    ws.on('message', (raw) => {
      if (this.closed || this.isAborted() || ws !== this.activeWs) return;
      try {
        const msg = JSON.parse(wsRawDataToUtf8(raw)) as SonioxStreamMessage;
        if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
        const msgNow = Date.now();
        this.lastMessageAt = msgNow;
        this.lastAnyMessageAt = msgNow;
        // Application JSON pong MUST NOT refresh `lastSpeechOrProcAt` so deaf-ASR
        // output-gap stalls are still detected even while keepalive pongs answer.
        if (msg.type === 'pong') {
          this.acknowledgePong();
          return;
        }
        this.handleInboundMessage(msg);
      } catch {
        // Ignore non-JSON frame (do NOT refresh liveness on malformed frames)
      }
    });

    ws.on('error', (err) => {
      if (this.closed || ws !== this.activeWs) return;
      if (this.canAttemptNativeRecovery()) {
        this.beginDropRecovery(ws, 1006, 'socket error');
        return;
      }
      this.handlers?.onRuntimeError(
        err instanceof Error ? err.message : 'Soniox Live socket error.'
      );
      try {
        ws.terminate();
      } catch {
        // Ignore terminate race
      }
    });

    ws.on('close', (code, reasonBuf) => {
      if (this.closed || ws !== this.activeWs) return;
      const reason = reasonBuf ? reasonBuf.toString('utf8') : '';
      if (this.canAttemptNativeRecovery()) {
        this.beginDropRecovery(ws, code, reason);
        return;
      }
      this.finishRuntimeClose(code, reason);
    });
  }

  private getPeriodicRotateRequiredQuietMs(now: number): number {
    return now - this.streamOpenedAt >= SONIOX_STT_SOFT_ROTATE_AFTER_MS
      ? SONIOX_STT_SOFT_ROTATE_QUIET_MS
      : Math.min(
          Math.max(this.refreshIdleDelayMs, 0),
          SONIOX_STT_PERIODIC_ROTATE_QUIET_MS
        );
  }

  private isRouterIdle(): boolean {
    return this.handlers ? this.handlers.isRouterIdle() : true;
  }

  private isPlaybackOrAgentTextActive(): boolean {
    return this.handlers?.isPlaybackOrAgentTextActive?.() === true;
  }

  private updateAmbientNoiseFloor(frameRms: number, now: number): void {
    if (this.sawNonAcceptedSpeechTokensWithoutAccepted) {
      return;
    }
    if (
      this.lastAmbientFloorSampleAt > 0 &&
      now - this.lastAmbientFloorSampleAt >= SONIOX_STT_VOICE_QUIET_GAP_MS
    ) {
      this.steadyAmbientSinceAt = null;
      this.ambientFloorRms = 0;
    }
    if (frameRms > SONIOX_AMBIENT_FLOOR_MAX_SAMPLE_RMS) {
      return;
    }
    this.lastAmbientFloorSampleAt = now;
    if (frameRms < SONIOX_AMBIENT_FLOOR_MIN_SAMPLE_RMS) {
      this.ambientFloorRms *= 0.7;
      this.steadyAmbientSinceAt = null;
      return;
    }
    if (this.steadyAmbientSinceAt === null) {
      this.steadyAmbientSinceAt = now;
      this.ambientFloorRms = Math.min(frameRms, SONIOX_AMBIENT_FLOOR_CAP_RMS);
      return;
    }
    const alpha = frameRms < this.ambientFloorRms ? 0.2 : 0.05;
    this.ambientFloorRms = Math.min(
      SONIOX_AMBIENT_FLOOR_CAP_RMS,
      this.ambientFloorRms * (1 - alpha) + frameRms * alpha
    );
  }

  private getEffectiveSpeechRmsThreshold(now: number): number {
    const base = this.currentAmbientNoisy
      ? SONIOX_NOISY_SPEECH_RMS_THRESHOLD
      : SONIOX_SPEECH_RMS_THRESHOLD;
    if (
      this.steadyAmbientSinceAt !== null &&
      now - this.steadyAmbientSinceAt >= SONIOX_AMBIENT_FLOOR_WARMUP_MS
    ) {
      return Math.max(
        base,
        Math.min(
          this.ambientFloorRms * SONIOX_AMBIENT_FLOOR_SPEECH_MULTIPLIER,
          SONIOX_ADAPTIVE_SPEECH_RMS_CEILING
        )
      );
    }
    return base;
  }

  private resetVoiceWithoutAcceptedTracking(): void {
    this.activeVoiceWithoutAcceptedSince = null;
    this.lastVoiceActivityAt = 0;
    this.sawNonAcceptedSpeechTokensWithoutAccepted = false;
  }

  private notifySttReconnect(
    cause: SonioxSttReconnectCause,
    extra: Record<string, string | number | boolean> = {}
  ): void {
    this.lastSttReconnectCause = cause;
    // Zero-PII structured stdout log: never include transcript/audio text.
    console.info(
      `${this.logPrefix} ${JSON.stringify({
        event: 'stt_reconnect',
        cause,
        ...extra,
      })}`
    );
    this.handlers?.onSttReconnect?.();
  }

  private getLastSilentGapMs(now: number): number {
    return this.lastNonSilentAudioSentAt === 0
      ? Number.POSITIVE_INFINITY
      : now - this.lastNonSilentAudioSentAt;
  }

  private isIdleDecoderResetDue(now: number): boolean {
    if (!this.streamHasDecoderHistory) return false;
    if (now - this.streamOpenedAt < SONIOX_STT_IDLE_DECODER_RESET_MS) {
      return false;
    }
    const speechQuietEnough =
      this.getLastSilentGapMs(now) >= SONIOX_STT_IDLE_DECODER_RESET_MS ||
      (this.lastVoiceActivityAt === 0
        ? true
        : now - this.lastVoiceActivityAt >=
          SONIOX_STT_IDLE_DECODER_RESET_MS);
    if (!speechQuietEnough) return false;
    return (
      now - this.lastAcceptedSpeechTokenAt >= SONIOX_STT_IDLE_DECODER_RESET_MS
    );
  }

  private maybeRequestIdleDecoderReset(now: number): boolean {
    if (this.closed || this.isAborted() || this.recycleInFlight) return false;
    if (!this.isIdleDecoderResetDue(now)) return false;
    if (!this.isRouterIdle()) return false;
    if (this.isPlaybackOrAgentTextActive()) return false;
    this.pendingPeriodicFreshRotation = true;
    return this.maybeRunPeriodicFreshRotation(now);
  }

  /**
   * Event-driven quiet-gap hook: called when a turn completes or client playback ends.
   * Immediately rotates when the due periodic fresh stream is already quiet, otherwise
   * schedules a single bounded unref'd timer to catch the natural pause between phrases.
   */
  notifyTurnIdle(): void {
    if (this.closed || this.isAborted() || this.recycleInFlight) return;
    const now = Date.now();
    if (this.maybeRunPendingFreshRotation(now)) return;
    if (this.maybeRequestIdleDecoderReset(now)) return;
    if (
      !this.pendingPeriodicFreshRotation &&
      now - this.streamOpenedAt < this.maxSessionMs
    ) {
      return;
    }
    if (this.maybeRunPeriodicFreshRotation(now)) return;
    if (this.closed || this.isAborted() || this.recycleInFlight) return;
    if (this.periodicRotateTimer) return;
    const routerIdle = this.isRouterIdle();
    if (!routerIdle) return;
    if (this.isPlaybackOrAgentTextActive()) return;
    const lastSilentGap = this.getLastSilentGapMs(now);
    const requiredQuietMs = this.getPeriodicRotateRequiredQuietMs(now);
    if (lastSilentGap >= requiredQuietMs) return;
    const delayMs = Math.max(50, requiredQuietMs - lastSilentGap + 25);
    const timer = setTimeout(() => {
      this.periodicRotateTimer = null;
      if (this.closed || this.isAborted() || this.recycleInFlight) return;
      this.maybeRunPeriodicFreshRotation(Date.now());
    }, delayMs);
    timer.unref?.();
    this.periodicRotateTimer = timer;
  }

  /**
   * Completes a loop-recovery fresh-stream rotation as soon as the router is
   * idle and client playback/agent-text activity is quiet. A bounded wait and
   * absolute hard-age ceiling force the swap even while busy so a continuous
   * hallucination spiral can never starve fresh-stream recovery forever.
   */
  private maybeRunPendingFreshRotation(
    now: number,
    cause: SonioxSttReconnectCause = 'loop_recovery'
  ): boolean {
    if (!this.pendingLoopFreshRotation) return false;
    if (this.closed || this.isAborted() || this.recycleInFlight) return false;
    const loopWaitExceeded =
      this.pendingLoopFreshRotationSinceAt > 0 &&
      now - this.pendingLoopFreshRotationSinceAt >=
        SONIOX_STT_FORCED_FRESH_ROTATION_MAX_WAIT_MS;
    const absoluteHardAgeExceeded =
      now - this.streamOpenedAt >= this.hardRotateAfterMs + 30_000;
    const forceBusySwap = loopWaitExceeded || absoluteHardAgeExceeded;
    if (!forceBusySwap) {
      if (!this.isRouterIdle()) return false;
      if (this.isPlaybackOrAgentTextActive()) return false;
    }
    void this.recycleSocket('periodic-session-refresh', {
      freshStream: true,
      hardAged: true,
      cause,
      ...(forceBusySwap ? { forceBusySwap: true } : {}),
    });
    return true;
  }

  /**
   * Requests a fresh STT stream after an ASR repetition loop. Rotates
   * immediately when the router is idle, otherwise defers until safe.
   */
  requestFreshRotation(cause: 'loop_recovery' = 'loop_recovery'): void {
    if (this.closed || this.isAborted()) return;
    this.pendingLoopFreshRotation = true;
    if (this.pendingLoopFreshRotationSinceAt === 0) {
      this.pendingLoopFreshRotationSinceAt = Date.now();
    }
    this.maybeRunPendingFreshRotation(Date.now(), cause);
  }

  private maybeRunPeriodicFreshRotation(now: number): boolean {
    if (this.closed || this.isAborted() || this.recycleInFlight) return false;
    if (now - this.streamOpenedAt >= this.maxSessionMs) {
      this.pendingPeriodicFreshRotation = true;
    }
    if (!this.pendingPeriodicFreshRotation) return false;
    const routerIdle = this.isRouterIdle();
    const playbackOrAgentTextActive = this.isPlaybackOrAgentTextActive();
    const hardAged =
      now - this.streamOpenedAt >= this.hardRotateAfterMs;
    const absoluteHardAgeExceeded =
      now - this.streamOpenedAt >= this.hardRotateAfterMs + 30_000;
    const forceBusySwap = absoluteHardAgeExceeded;
    if (!forceBusySwap && (!routerIdle || playbackOrAgentTextActive)) {
      return false;
    }
    const softAged =
      now - this.streamOpenedAt >= SONIOX_STT_SOFT_ROTATE_AFTER_MS;
    const lastSilentGap = this.getLastSilentGapMs(now);
    const requiredQuietMs = hardAged
      ? 0
      : this.getPeriodicRotateRequiredQuietMs(now);
    const voiceQuietGap =
      this.lastVoiceActivityAt === 0
        ? Number.POSITIVE_INFINITY
        : now - this.lastVoiceActivityAt;
    const idleDecoderResetEligible =
      this.streamHasDecoderHistory &&
      now - this.streamOpenedAt >= SONIOX_STT_IDLE_DECODER_RESET_MS &&
      now - this.lastAcceptedSpeechTokenAt >=
        SONIOX_STT_IDLE_DECODER_RESET_MS &&
      voiceQuietGap >= SONIOX_STT_IDLE_DECODER_RESET_MS;
    const quietEnough =
      forceBusySwap ||
      lastSilentGap >= requiredQuietMs ||
      (softAged && voiceQuietGap >= SONIOX_STT_VOICE_QUIET_GAP_MS) ||
      idleDecoderResetEligible;
    if (!quietEnough) return false;
    this.pendingPeriodicFreshRotation = false;
    this.clearPeriodicRotateTimer();
    void this.recycleSocket('periodic-session-refresh', {
      freshStream: true,
      ...(forceBusySwap ? { forceBusySwap: true } : {}),
      ...(hardAged
        ? { hardAged: true }
        : softAged
          ? { softAged: true }
          : idleDecoderResetEligible
            ? { idleDecoderReset: true }
            : {}),
    });
    return true;
  }

  private runKeepaliveTick(): void {
    if (
      this.closed ||
      this.recycleInFlight ||
      this.activeWs.readyState !== WebSocket.OPEN
    ) {
      return;
    }
    const now = Date.now();
    if (this.maybeRunPendingFreshRotation(now)) {
      return;
    }
    if (this.maybeRequestIdleDecoderReset(now)) {
      return;
    }
    const loudSpeechFreshnessMs = Math.max(this.pingIntervalMs * 3, 10_000);
    if (
      this.loudSpeechStreamStartedAt !== null &&
      now - this.lastLoudSpeechAudioSentAt > loudSpeechFreshnessMs
    ) {
      this.loudSpeechStreamStartedAt = null;
    }
    if (
      this.activeVoiceWithoutAcceptedSince !== null &&
      this.lastVoiceActivityAt > 0 &&
      now - this.lastVoiceActivityAt >= SONIOX_STT_VOICE_QUIET_GAP_MS
    ) {
      this.resetVoiceWithoutAcceptedTracking();
    }
    if (
      this.activeAudioStreamStartedAt !== null &&
      this.lastNonSilentAudioSentAt > 0 &&
      now - this.lastNonSilentAudioSentAt >= SONIOX_STT_VOICE_QUIET_GAP_MS
    ) {
      this.activeAudioStreamStartedAt = null;
      this.loudSpeechStreamStartedAt = null;
      this.lastLoudSpeechAudioSentAt = 0;
    }

    // Sustained voice without any accepted speech token: raw proc progress and
    // stray/noise-only token frames must not mask a deaf ASR stream.
    const activeVoiceWithoutAcceptedSince = this.activeVoiceWithoutAcceptedSince;
    const noAcceptedStallTimeoutMs = this.noAcceptedTokenStallTimeoutMs;
    // When actual spoken TTS audio is actively playing (not merely a stuck
    // agent_text echo segment), pause/reset the voice-without-token anchor so
    // long TTS utterances (>7.5s) whose echo keeps mic RMS high never trigger
    // spurious mid-playback STT reconnects.
    if (this.handlers?.isPlaybackAudioActive?.() === true) {
      if (this.activeVoiceWithoutAcceptedSince !== null) {
        this.activeVoiceWithoutAcceptedSince = now;
      }
    } else if (
      noAcceptedStallTimeoutMs > 0 &&
      activeVoiceWithoutAcceptedSince !== null &&
      now - activeVoiceWithoutAcceptedSince >= noAcceptedStallTimeoutMs
    ) {
      const voiceElapsedMs = now - activeVoiceWithoutAcceptedSince;
      const agentTextOrFallbackActive = this.isPlaybackOrAgentTextActive();
      const playbackGraceMs = Math.min(
        Math.max(0, this.noAcceptedTokenPlaybackGraceMs),
        noAcceptedStallTimeoutMs
      );
      const playbackSuppressesStall =
        agentTextOrFallbackActive &&
        voiceElapsedMs < noAcceptedStallTimeoutMs + playbackGraceMs;
      if (!playbackSuppressesStall) {
        const cause: SonioxSttReconnectCause =
          this.sawNonAcceptedSpeechTokensWithoutAccepted
            ? 'deaf_asr_stray_noise_only'
            : 'deaf_asr_no_accepted_tokens';
        const sinceLastAcceptedTokenMs = now - this.lastAcceptedSpeechTokenAt;
        console.warn(
          `${this.logPrefix} Sustained voice produced zero accepted tokens (voiceWithoutAcceptedMs=${voiceElapsedMs} sinceLastAcceptedTokenMs=${sinceLastAcceptedTokenMs} cause=${cause}${agentTextOrFallbackActive ? ' playbackActiveDuringGrace=true' : ''}); recycling Soniox WebSocket.`
        );
        this.handlers?.onHealthEvent({
          code: 'asr_stall',
          severity: 'warn',
          message:
            'Speech recognition stopped producing accepted text — reconnecting microphone stream.',
          detail: `cause=${cause} voiceWithoutAcceptedMs=${voiceElapsedMs} sinceLastAcceptedTokenMs=${sinceLastAcceptedTokenMs}`,
        });
        this.resetVoiceWithoutAcceptedTracking();
        void this.recycleSocket('asr_stall', { freshStream: true, cause });
        return;
      }
    }

    // Deaf-ASR output-gap stall detection: active non-silent audio streaming > 12s with
    // zero token or `total_audio_proc_ms` progress (even if `pong` frames keep arriving).
    const activeAudioStreamStartedAt = this.activeAudioStreamStartedAt;
    const isActivelyStreamingAudio =
      activeAudioStreamStartedAt !== null &&
      now - this.lastNonSilentAudioSentAt <=
        Math.max(this.pingIntervalMs * 3, 10_000);
    const asrStallTimeoutMs = this.getAsrStallTimeoutMs();
    if (
      isActivelyStreamingAudio &&
      activeAudioStreamStartedAt !== null &&
      now - activeAudioStreamStartedAt >= asrStallTimeoutMs &&
      now - this.lastSpeechOrProcAt >= asrStallTimeoutMs
    ) {
      const cause: SonioxSttReconnectCause =
        this.sawNonAcceptedSpeechTokensWithoutAccepted
          ? 'deaf_asr_stray_noise_only'
          : 'deaf_asr_no_accepted_tokens';
      console.warn(
        `${this.logPrefix} Deaf ASR stall detected: active audio streamed for ${
          now - activeAudioStreamStartedAt
        }ms with zero token/proc progress (silentProcGapMs=${
          now - this.lastSpeechOrProcAt
        } cause=${cause}); recycling Soniox WebSocket.`
      );
      this.handlers?.onHealthEvent({
        code: 'asr_stall',
        severity: 'warn',
        message: 'Speech recognition stalled — reconnecting microphone stream.',
        detail: `silentProcGapMs=${now - this.lastSpeechOrProcAt} cause=${cause}`,
      });
      this.resetVoiceWithoutAcceptedTracking();
      void this.recycleSocket('asr_stall', { freshStream: true, cause });
      return;
    }

    // Sustained loud-speech zero-token stall detection: `total_audio_proc_ms`
    // keeps advancing (so the 12s check above stays quiet), yet Soniox never
    // emits any tokens for continuous loud speech. Use a higher threshold and
    // require recent loud audio so intermittent noise does not accumulate.
    const zeroTokenStallTimeoutMs = this.zeroTokenSpeechStallTimeoutMs;
    if (
      zeroTokenStallTimeoutMs > 0 &&
      !this.isPlaybackOrAgentTextActive() &&
      this.loudSpeechStreamStartedAt !== null &&
      now - this.lastLoudSpeechAudioSentAt <= loudSpeechFreshnessMs &&
      now - this.loudSpeechStreamStartedAt >= zeroTokenStallTimeoutMs &&
      now - this.lastTokenAt >= zeroTokenStallTimeoutMs
    ) {
      const loudSpeechRunMs = now - this.loudSpeechStreamStartedAt;
      const sinceLastAcceptedTokenMs = now - this.lastTokenAt;
      const cause: SonioxSttReconnectCause =
        this.sawNonAcceptedSpeechTokensWithoutAccepted
          ? 'deaf_asr_stray_noise_only'
          : 'deaf_asr_no_accepted_tokens';
      console.warn(
        `${this.logPrefix} Sustained loud speech produced zero accepted tokens (loudSpeechRunMs=${loudSpeechRunMs} sinceLastAcceptedTokenMs=${sinceLastAcceptedTokenMs} cause=${cause}); recycling Soniox WebSocket.`
      );
      this.handlers?.onHealthEvent({
        code: 'asr_stall',
        severity: 'warn',
        message:
          'Speech recognition stopped producing text — reconnecting microphone stream.',
        detail: `loudSpeechRunMs=${loudSpeechRunMs} sinceLastAcceptedTokenMs=${sinceLastAcceptedTokenMs}`,
      });
      this.resetVoiceWithoutAcceptedTracking();
      void this.recycleSocket('asr_stall', { freshStream: true, cause });
      return;
    }

    // Processing backlog guard: if Soniox is falling behind live audio (or the client sent
    // more audio duration than wall time), transcripts become stale. Require sustained lag
    // across keepalive ticks to avoid reacting to a one-off burst or network jitter.
    const processingLagMs = this.getCurrentProcessingLagMs();
    if (isActivelyStreamingAudio && processingLagMs >= this.maxProcessingLagMs) {
      this.highProcessingLagTicks += 1;
      if (this.highProcessingLagTicks >= SONIOX_STT_LAG_RECYCLE_TICKS) {
        console.warn(
          `${this.logPrefix} STT processing lag reached ${Math.round(processingLagMs)}ms (limit=${this.maxProcessingLagMs}ms cause=proc_lag_stall); recycling Soniox WebSocket.`
        );
        this.handlers?.onHealthEvent({
          code: 'asr_stall',
          severity: 'warn',
          message: 'Speech recognition fell behind — reconnecting microphone stream.',
          detail: `sttLagMs=${Math.round(processingLagMs)} cause=proc_lag_stall`,
        });
        this.highProcessingLagTicks = 0;
        void this.recycleSocket('asr_stall', {
          freshStream: true,
          cause: 'proc_lag_stall',
        });
        return;
      }
    } else {
      this.highProcessingLagTicks = 0;
    }

    if (this.maybeRunPeriodicFreshRotation(now)) {
      return;
    }

    if (now - this.lastMessageAt >= this.staleTimeoutMs) {
      console.warn(
        `${this.logPrefix} Soniox STT socket silent past liveness ceiling; recycling connection.`
      );
      this.terminateActiveSocket();
      return;
    }

    try {
      this.activeWs.send(JSON.stringify({ type: 'ping' }));
      this.pendingPingAcks.push(this.outboundSeq);
      if (this.pendingPingAcks.length > 16) {
        this.pendingPingAcks.shift();
      }
    } catch {
      this.terminateActiveSocket();
      return;
    }

    if (!this.closed && !this.isAborted()) {
      this.handlers?.onKeepaliveTick();
    }
  }

  private canAttemptNativeRecovery(): boolean {
    return (
      this.started &&
      this.handlers !== null &&
      !this.closed &&
      !this.isAborted() &&
      !this.receivedFinished &&
      !this.recycleInFlight &&
      typeof this.reconnectToken === 'string' &&
      this.reconnectToken.length > 0
    );
  }

  private beginDropRecovery(
    ws: WebSocket,
    code: number,
    reason: string
  ): void {
    if (
      this.closed ||
      this.isAborted() ||
      ws !== this.activeWs ||
      this.recycleInFlight
    ) {
      return;
    }
    ws.removeAllListeners();
    ws.on('error', () => {
      // Ignore late errors from the failed socket
    });
    try {
      if (
        ws.readyState === WebSocket.OPEN ||
        ws.readyState === WebSocket.CONNECTING
      ) {
        // Never close a dropped stream with 1000; it would end the Soniox
        // stream before the native reconnect handshake can continue it.
        ws.terminate();
      }
    } catch {
      // Ignore terminate race
    }
    this.recycleInFlight = true;
    void this.runDropRecovery(code, reason).finally(() => {
      this.recycleInFlight = false;
      if (!this.closed && !this.isAborted() && this.pendingMemoryRefresh) {
        this.scheduleMemoryRefresh();
      }
    });
  }

  private finishRuntimeClose(code: number, reason: string): void {
    if (this.closed) return;
    // A failed replacement must never leak a still-open previous socket.
    this.retireOldSocket(this.activeWs, false);
    this.closed = true;
    this.clearTimers();
    this.resetRecoveryState();
    this.handlers?.onRuntimeClose(code, reason);
  }

  private async openNativeRecoveryConnection(): Promise<VerifiedReconnectConnection> {
    const token = this.reconnectToken;
    const rawUrl = this.reconnectUrl;
    if (!token || !rawUrl) {
      throw new Error('Soniox reconnect metadata is unavailable.');
    }
    const validatedUrl = resolveValidatedReconnectUrl(
      rawUrl,
      this.candidateUrls
    );
    if (!validatedUrl) {
      throw new Error('Soniox reconnect_url was rejected by URL safety checks.');
    }
    const ac = new AbortController();
    const conn = await openAndVerifyReconnectSocket({
      wsUrl: validatedUrl,
      apiKey: this.apiKey,
      reconnectToken: token,
      lastSeq: this.lastSeq,
      isAborted: () => this.closed || this.isAborted(),
      abortSignal: ac.signal,
      connectTimeoutMs: this.connectTimeoutMs,
      handshakeTimeoutMs: this.reconnectHandshakeTimeoutMs,
      webSocketFactory: this.webSocketFactory,
    });
    this.validatePostHandshakeConnection(
      conn,
      'Soniox reconnect socket closed before commit'
    );
    return conn;
  }

  private validatePostHandshakeConnection(
    conn: {
      ws: WebSocket;
      getPostHandshakeError: () => Error | null;
      getPostHandshakeClose: () => { code: number; reason: string } | null;
      detachEarlyListeners: () => void;
    },
    closedMessagePrefix: string
  ): void {
    const postErr = conn.getPostHandshakeError();
    const postClose = conn.getPostHandshakeClose();
    if (
      this.closed ||
      this.isAborted() ||
      postErr ||
      postClose ||
      conn.ws.readyState !== WebSocket.OPEN
    ) {
      conn.detachEarlyListeners();
      terminateSocketQuietly(conn.ws);
      throw (
        postErr ??
        new Error(
          `${closedMessagePrefix} (code=${postClose?.code ?? 'unknown'}).`
        )
      );
    }
  }

  private openFreshConnection(
    freshConfig: SonioxLiveStartPayload
  ): Promise<VerifiedSttConnection> {
    return openSonioxSttWithFallback({
      apiKey: this.apiKey,
      startConfig: freshConfig,
      isAborted: () => this.closed || this.isAborted(),
      candidateUrls: this.candidateUrls,
      regionPreference: this.regionPreference,
      connectTimeoutMs: this.connectTimeoutMs,
      verifyTimeoutMs: this.verifyTimeoutMs,
      hedgeDelayMs: this.hedgeDelayMs,
      webSocketFactory: this.webSocketFactory,
    });
  }

  private canReplayRecoveryFramesFrom(lastRequest: number): boolean {
    if (
      !isFiniteNonNegativeInt(lastRequest) ||
      lastRequest > this.outboundSeq
    ) {
      return false;
    }
    if (lastRequest === this.outboundSeq) return true;
    let expected = lastRequest + 1;
    let foundStart = false;
    for (const frame of this.outboundBuffer) {
      if (!foundStart) {
        if (frame.seq < expected) continue;
        if (frame.seq !== expected) return false;
        foundStart = true;
      } else if (frame.seq !== expected) {
        return false;
      }
      expected += 1;
    }
    return foundStart && expected - 1 === this.outboundSeq;
  }

  private resendRecoveryFramesFrom(
    ws: WebSocket,
    lastRequest: number
  ): boolean {
    if (!this.canReplayRecoveryFramesFrom(lastRequest)) return false;
    if (lastRequest < this.outboundSeq) {
      const startSeq = lastRequest + 1;
      const startIdx = this.outboundBuffer.findIndex(
        (frame) => frame.seq === startSeq
      );
      if (startIdx < 0) return false;
      for (let i = startIdx; i < this.outboundBuffer.length; i++) {
        const frame = this.outboundBuffer[i]!;
        try {
          ws.send(frame.payload);
        } catch {
          return false;
        }
      }
    }
    this.pruneRecoveryBufferThrough(lastRequest);
    return true;
  }

  private retirePreviousSocketAfterReconnect(previousWs: WebSocket): void {
    previousWs.removeAllListeners();
    previousWs.on('error', () => {
      // Ignore late errors from the replaced connection
    });
    try {
      if (previousWs.readyState === WebSocket.OPEN) {
        // A non-1000 close is safe; 1000 would terminate the stream server-side.
        previousWs.close(4000, 'Soniox stream reconnected');
      } else if (previousWs.readyState === WebSocket.CONNECTING) {
        previousWs.terminate();
      }
    } catch {
      try {
        previousWs.terminate();
      } catch {
        // Ignore terminate race
      }
    }
  }

  private async recoverActiveStreamViaReconnect(
    notifyCommit: boolean,
    previousWs: WebSocket | null
  ): Promise<boolean> {
    if (!this.reconnectToken || !this.reconnectUrl) return false;
    defaultMetricsRegistry.incSonioxReconnect();
    this.nativeRecoveryInFlight = true;
    let conn: VerifiedReconnectConnection | null = null;
    try {
      conn = await this.openNativeRecoveryConnection();
      if (this.closed || this.isAborted()) {
        conn.detachEarlyListeners();
        terminateSocketQuietly(conn.ws);
        this.nativeRecoveryInFlight = false;
        return false;
      }
      if (!this.resendRecoveryFramesFrom(conn.ws, conn.lastRequest)) {
        conn.detachEarlyListeners();
        terminateSocketQuietly(conn.ws);
        throw new Error('Soniox reconnect replay buffer is incomplete.');
      }
      if (notifyCommit) {
        this.handlers?.onBeforeSocketCommit('memory_refresh');
      }
      if (conn.reconnectUrl) {
        const validated = resolveValidatedReconnectUrl(
          conn.reconnectUrl,
          this.candidateUrls
        );
        if (validated) this.reconnectUrl = validated;
      }
      this.reconnectToken = conn.reconnectToken;
      this.activeWs = conn.ws;
      this.activeRegion = inferSonioxRegionFromUrl(
        this.reconnectUrl ?? conn.wsUrl
      );
      const now = Date.now();
      this.lastMessageAt = now;
      this.lastAnyMessageAt = now;
      this.lastSpeechOrProcAt = Math.max(this.lastSpeechOrProcAt, now);
      if (this.activeVoiceWithoutAcceptedSince !== null) {
        this.activeVoiceWithoutAcceptedSince = now;
      }
      this.sawNonAcceptedSpeechTokensWithoutAccepted = false;
      this.pendingPingAcks = [];
      this.receivedFinished = false;
      this.nativeRecoveryInFlight = false;
      this.freshReplayFromSeq = null;
      this.attachSocketListeners(conn.ws);
      conn.detachEarlyListeners();
      for (const earlyMsg of conn.earlyMessages) {
        if (this.closed || this.isAborted()) break;
        this.handleInboundMessage(earlyMsg);
      }
      if (previousWs && previousWs !== conn.ws) {
        this.retirePreviousSocketAfterReconnect(previousWs);
      }
      return true;
    } catch (err) {
      this.nativeRecoveryInFlight = false;
      if (conn) {
        conn.detachEarlyListeners();
        terminateSocketQuietly(conn.ws);
      }
      console.warn(
        `${this.logPrefix} Native Soniox reconnect failed; falling back to a fresh stream:`,
        err instanceof Error ? err.message : err
      );
      return false;
    }
  }

  private installFreshConnection(
    nextConn: VerifiedSttConnection,
    startConfigJson: string
  ): void {
    // Frames accepted while no STT socket was open (fresh recycle / drop-recovery
    // fallback) must be replayed onto the replacement socket before resetting.
    const replayFrames = this.takeFreshReplayFrames();
    this.activeWs = nextConn.ws;
    this.activeRegion = nextConn.region;
    this.resetRecoveryState();
    this.lastStartConfigJson = startConfigJson;
    const now = Date.now();
    this.audioSentBytes = 0;
    this.lastFinalAudioProcMs = 0;
    this.lastTotalAudioProcMs = 0;
    this.lastMessageAt = now;
    this.lastAnyMessageAt = now;
    this.lastSpeechOrProcAt = now;
    this.lastProcAdvanceAt = now;
    this.lastAcceptedSpeechTokenAt = now;
    this.lastTokenAt = now;
    this.activeAudioStreamStartedAt = null;
    this.resetVoiceWithoutAcceptedTracking();
    this.loudSpeechStreamStartedAt = null;
    this.lastLoudSpeechAudioSentAt = 0;
    this.ambientFloorRms = 0;
    this.steadyAmbientSinceAt = null;
    this.lastAmbientFloorSampleAt = 0;
    this.highProcessingLagTicks = 0;
    this.streamOpenedAt = now;
    this.streamHasDecoderHistory = false;
    this.pendingMemoryRefreshForceFresh = false;
    this.pendingPeriodicFreshRotation = false;
    this.pendingLoopFreshRotation = false;
    this.pendingLoopFreshRotationSinceAt = 0;
    this.clearPeriodicRotateTimer();

    this.attachSocketListeners(nextConn.ws);
    nextConn.detachEarlyListeners();
    for (const earlyMsg of nextConn.earlyMessages) {
      if (this.closed || this.isAborted()) break;
      this.handleInboundMessage(earlyMsg);
    }
    for (const frame of replayFrames) {
      if (this.closed || this.isAborted()) break;
      if (!Buffer.isBuffer(frame.payload)) continue;
      try {
        nextConn.ws.send(frame.payload);
        this.appendOutboundRecoveryFrame(frame.payload);
        this.audioSentBytes += frame.payload.length;
      } catch {
        break;
      }
    }
  }

  private async runDropRecovery(code: number, reason: string): Promise<void> {
    this.notifySttReconnect('socket_close', { code });
    try {
      let recovered = false;
      if (this.reconnectToken && this.reconnectUrl) {
        recovered = await this.recoverActiveStreamViaReconnect(false, null);
      }
      if (recovered) return;
      if (this.closed || this.isAborted()) return;

      // No usable reconnect metadata, or reconnect was rejected/timed out:
      // fall back to the normal fresh start handshake (without reconnect fields).
      this.resetRecoveryStatePreservingQueuedFrames();
      defaultMetricsRegistry.incSonioxReconnect();
      const freshConfig = sanitizeSonioxStartConfig(this.buildStartConfig());
      const freshJson = JSON.stringify(freshConfig);
      this.handlers?.onBeforeAsrStallSwap();
      const nextConn = await this.openFreshConnection(freshConfig);
      this.validatePostHandshakeConnection(
        nextConn,
        'Soniox fresh fallback socket closed after drop'
      );
      this.handlers?.onBeforeSocketCommit('asr_stall');
      this.installFreshConnection(nextConn, freshJson);
    } catch (err) {
      if (!this.closed && !this.isAborted()) {
        console.error(
          `${this.logPrefix} Failed to recover Soniox STT socket after drop (code=${code}${
            reason ? `, reason=${reason}` : ''
          }):`,
          err instanceof Error ? err.message : err
        );
        this.finishRuntimeClose(
          1011,
          err instanceof Error
            ? err.message
            : 'Soniox stream reconnect failed'
        );
      }
    }
  }

  private prepareRecycleRecoveryState(freshRequested: boolean): {
    allowNativeRecovery: boolean;
    freshCandidateConfig: SonioxLiveStartPayload | null;
  } {
    let freshCandidateConfig: SonioxLiveStartPayload | null = null;
    let allowNativeRecovery = !freshRequested;

    if (allowNativeRecovery) {
      // Memory refresh preserves the stream only when the start config is
      // unchanged (context changes require a fresh start request).
      freshCandidateConfig = sanitizeSonioxStartConfig(this.buildStartConfig());
      const sameStartConfig =
        JSON.stringify(freshCandidateConfig) === this.lastStartConfigJson;
      if (
        !sameStartConfig ||
        !this.reconnectToken ||
        !this.reconnectUrl
      ) {
        allowNativeRecovery = false;
      }
    }
    // Do NOT wipe oldWs recovery metadata here: fresh-stream rotation could
    // still abort during its handshake (speech started / router became busy),
    // and the still-live old socket must retain its native reconnect metadata
    // until `installFreshConnection` actually commits the replacement stream.

    return { allowNativeRecovery, freshCandidateConfig };
  }

  private retireOldSocket(oldWs: WebSocket, graceful: boolean): void {
    oldWs.removeAllListeners();
    oldWs.on('error', () => {
      // Ignore late errors on retired STT socket
    });
    if (graceful && oldWs.readyState === WebSocket.OPEN) {
      void this.drainSocketAfterEmptyFrame(oldWs, {
        reason: 'Soniox Live config refreshed',
        forwardMessages: false,
        timeoutMs: this.teardownTimeoutMs,
      });
    } else {
      try {
        oldWs.terminate();
      } catch {
        // Ignore close/terminate race
      }
    }
  }

  private hasSpeechStartedDuringHandshake(
    nonSilentSeqAtStart: number,
    lastNonSilentAtStart: number,
    quietMs: number
  ): boolean {
    return (
      this.nonSilentAudioFrameSeq !== nonSilentSeqAtStart ||
      this.lastNonSilentAudioSentAt > lastNonSilentAtStart ||
      (this.lastNonSilentAudioSentAt > 0 &&
        Date.now() - this.lastNonSilentAudioSentAt < quietMs)
    );
  }

  private async recycleSocket(
    reason: 'asr_stall' | 'memory_refresh' | 'periodic-session-refresh',
    recycleOptions?: {
      allowBusyAudio?: boolean;
      requestedAt?: number;
      freshStream?: boolean;
      hardAged?: boolean;
      softAged?: boolean;
      idleDecoderReset?: boolean;
      forceBusySwap?: boolean;
      cause?: SonioxSttReconnectCause;
    }
  ): Promise<void> {
    if (this.closed || this.isAborted() || this.recycleInFlight) return;
    this.recycleInFlight = true;
    if (reason === 'asr_stall') {
      this.notifySttReconnect(
        recycleOptions?.cause ?? 'deaf_asr_no_accepted_tokens',
        { freshStream: Boolean(recycleOptions?.freshStream) }
      );
    }
    const freshRequested = Boolean(recycleOptions?.freshStream);
    const hardAged = Boolean(recycleOptions?.hardAged);
    const softAged = Boolean(recycleOptions?.softAged);
    const forceBusySwap = Boolean(recycleOptions?.forceBusySwap);
    const recoveryState = this.prepareRecycleRecoveryState(freshRequested);
    const allowNativeRecovery = recoveryState.allowNativeRecovery;
    let freshCandidateConfig = recoveryState.freshCandidateConfig;

    const oldWs = this.activeWs;
    const nonSilentSeqAtStart = this.nonSilentAudioFrameSeq;
    const lastNonSilentAtStart = this.lastNonSilentAudioSentAt;
    const lastVoiceAtStart = this.lastVoiceActivityAt;

    try {
      if (reason === 'periodic-session-refresh') {
        // Periodic rotation keeps oldWs live while the replacement handshake
        // runs; capture audio sent in the meantime so a committed fresh stream
        // can replay it without a microphone gap (soft and hardAged alike).
        this.beginFreshReplayCapture();
      }

      if (reason === 'asr_stall') {
        this.activeAudioStreamStartedAt = null;
        this.loudSpeechStreamStartedAt = null;
        this.resetVoiceWithoutAcceptedTracking();
        this.retireOldSocket(oldWs, false);
        // Queue microphone audio during the replacement handshake instead of
        // dropping it; `installFreshConnection` replays buffered frames.
        this.beginFreshReplayCapture();
        // Flush partial tokens/held turns from `oldWs` BEFORE resetting `pcmRingBuffer`
        // so old stream timestamps extract against `oldWs`'s audio timeline.
        this.handlers?.onBeforeAsrStallSwap();
      }

      if (allowNativeRecovery) {
        const recovered = await this.recoverActiveStreamViaReconnect(
          true,
          oldWs
        );
        if (recovered) {
          if (reason === 'periodic-session-refresh') {
            this.handlers?.onSessionRotated?.();
            console.info(
              `${this.logPrefix} Proactively rotated Soniox STT session via native recovery (${reason}).`
            );
          }
          return;
        }
        if (this.closed || this.isAborted()) return;
        // A recovery handshake rejected/timed out: fall back to a normal fresh stream.
        // Keep oldWs recovery metadata until the fresh fallback actually commits
        // (an aborted/failed fresh handshake must leave oldWs able to reconnect).
        freshCandidateConfig = sanitizeSonioxStartConfig(this.buildStartConfig());
      }

      const freshConfig =
        freshCandidateConfig ?? sanitizeSonioxStartConfig(this.buildStartConfig());
      const freshConfigJson = JSON.stringify(freshConfig);
      defaultMetricsRegistry.incSonioxReconnect();
      const nextConn = await this.openFreshConnection(freshConfig);
      this.validatePostHandshakeConnection(
        nextConn,
        'Soniox STT replacement socket closed during recycle'
      );

      if (reason === 'memory_refresh') {
        const isRouterStillIdle = this.isRouterIdle();
        const lastNonSilentWasAmbientFloor =
          lastNonSilentAtStart === 0
            ? lastVoiceAtStart === 0
            : lastVoiceAtStart < lastNonSilentAtStart;
        const speechStartedDuringHandshake = lastNonSilentWasAmbientFloor
          ? this.lastVoiceActivityAt > lastVoiceAtStart ||
            (this.lastVoiceActivityAt > 0 &&
              Date.now() - this.lastVoiceActivityAt < this.refreshIdleDelayMs)
          : this.hasSpeechStartedDuringHandshake(
              nonSilentSeqAtStart,
              lastNonSilentAtStart,
              this.refreshIdleDelayMs
            );
        if (
          !isRouterStillIdle ||
          (!recycleOptions?.allowBusyAudio && speechStartedDuringHandshake)
        ) {
          nextConn.detachEarlyListeners();
          terminateSocketQuietly(nextConn.ws);
          this.pendingMemoryRefresh = true;
          if (
            this.memoryRefreshRequestedAt === 0 &&
            typeof recycleOptions?.requestedAt === 'number' &&
            recycleOptions.requestedAt > 0
          ) {
            this.memoryRefreshRequestedAt = recycleOptions.requestedAt;
          }
          return;
        }
      }

      if (reason === 'periodic-session-refresh') {
        if (hardAged) {
          if (
            !forceBusySwap &&
            (!this.isRouterIdle() || this.isPlaybackOrAgentTextActive())
          ) {
            nextConn.detachEarlyListeners();
            terminateSocketQuietly(nextConn.ws);
            this.freshReplayFromSeq = null;
            if (recycleOptions?.cause === 'loop_recovery') {
              this.pendingLoopFreshRotation = true;
            } else {
              this.pendingPeriodicFreshRotation = true;
            }
            return;
          }
        } else {
          const requiredQuietMs = this.getPeriodicRotateRequiredQuietMs(
            Date.now()
          );
          const speechStartedDuringHandshake =
            softAged || recycleOptions?.idleDecoderReset
              ? this.lastVoiceActivityAt > lastVoiceAtStart ||
                (this.lastVoiceActivityAt > 0 &&
                  Date.now() - this.lastVoiceActivityAt < requiredQuietMs)
              : this.hasSpeechStartedDuringHandshake(
                  nonSilentSeqAtStart,
                  lastNonSilentAtStart,
                  requiredQuietMs
                );
          if (
            (!forceBusySwap &&
              (!this.isRouterIdle() || this.isPlaybackOrAgentTextActive())) ||
            speechStartedDuringHandshake
          ) {
            nextConn.detachEarlyListeners();
            terminateSocketQuietly(nextConn.ws);
            this.freshReplayFromSeq = null;
            this.pendingPeriodicFreshRotation = true;
            return;
          }
        }
      }

      if (
        reason === 'periodic-session-refresh' &&
        recycleOptions?.cause === 'loop_recovery'
      ) {
        this.notifySttReconnect('loop_recovery', { freshStream: true });
      }
      this.handlers?.onBeforeSocketCommit(reason);
      if (forceBusySwap && !this.isRouterIdle()) {
        this.handlers?.onBeforeAsrStallSwap?.();
      }
      this.installFreshConnection(nextConn, freshConfigJson);
      if (reason === 'memory_refresh' || reason === 'periodic-session-refresh') {
        this.retireOldSocket(oldWs, true);
      }
      if (reason === 'periodic-session-refresh') {
        this.handlers?.onSessionRotated?.();
        console.info(
          `${this.logPrefix} Proactively rotated Soniox STT session (${reason}).`
        );
      }
    } catch (err) {
      this.nativeRecoveryInFlight = false;
      if (reason === 'memory_refresh') {
        console.warn(
          `${this.logPrefix} Clean Soniox STT refresh failed; keeping current socket:`,
          err instanceof Error ? err.message : err
        );
      } else if (!this.closed && !this.isAborted()) {
        console.error(
          `${this.logPrefix} Failed to recycle stalled Soniox STT socket:`,
          err instanceof Error ? err.message : err
        );
        this.finishRuntimeClose(
          1011,
          err instanceof Error
            ? err.message
            : 'Soniox ASR stall reconnect failed'
        );
      }
    } finally {
      this.freshReplayFromSeq = null;
      this.recycleInFlight = false;
      if (!this.closed && !this.isAborted() && this.pendingMemoryRefresh) {
        this.scheduleMemoryRefresh();
      }
    }
  }
}
