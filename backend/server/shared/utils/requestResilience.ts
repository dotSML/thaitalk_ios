export class RequestTimeoutError extends Error {
  readonly timeoutMs: number;

  constructor(message: string, timeoutMs: number) {
    super(message);
    this.name = 'RequestTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

const MAX_TIMEOUT_MS = 2_147_483_647;
const MILLISECONDS_PER_SECOND = 1000;
const LIVE_PLAYBACK_WATCHDOG_DEFAULT_MIN_MS = 2000;
const LIVE_PLAYBACK_WATCHDOG_DEFAULT_MAX_MS = 180000;
const LIVE_PLAYBACK_WATCHDOG_BASE_BUFFER_MS = 2200;
const LIVE_STREAMING_OUTPUT_TIMEOUT_MS = 8500;
const MANUAL_FINISH_PENDING_TRANSCRIPT_TIMEOUT_MS = 13000;
const MANUAL_FINISH_DEFAULT_TIMEOUT_MS = 11000;
const MIN_ACTIVITY_BOUNDED_TIMEOUT_MS = 1000;
const MIN_ACTIVITY_BOUNDED_TIMEOUT_FLOOR_MS = 250;
const SONIOX_GEMINI_TURN_BASE_TIMEOUT_MS = 10000;
const SONIOX_GEMINI_TURN_CHARS_PER_STEP = 60;
const SONIOX_GEMINI_TURN_MAX_TIMEOUT_MS = 20000;
const TTS_TIMEOUT_BASE_MS = 12000;
const TTS_TIMEOUT_CHARS_PER_STEP = 80;
const TTS_TIMEOUT_STEP_MS = 1500;
const TTS_TIMEOUT_MAX_MS = 35000;
const PLAYBACK_DRAIN_TAIL_MIN_MS = 220;
const PLAYBACK_DRAIN_TAIL_MAX_MS = 550;
const DEFAULT_LRU_MAX_ENTRIES = 64;
const WS_OPEN_READY_STATE = 1;
const DEFAULT_RATE_LIMIT_MAX_REQUESTS = 60;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;
const MIN_RATE_LIMIT_WINDOW_MS = 1000;
const DEFAULT_RATE_LIMIT_MAX_KEYS = 1024;
const MIN_RATE_LIMIT_MAX_KEYS = 32;
const MIN_RATE_LIMIT_RETRY_AFTER_MS = 1000;
const MAX_RATE_LIMIT_KEY_CHARS = 128;

function clampTimeoutMs(timeoutMs: number, fallbackMs = 10_000): number {
  if (!Number.isFinite(timeoutMs)) return fallbackMs;
  return Math.max(1, Math.min(MAX_TIMEOUT_MS, Math.floor(timeoutMs)));
}

/**
 * Races an async operation against a bounded timeout, always clearing the timer
 * on settlement so no dangling timers remain open.
 */
export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  timeoutMessage = 'Request timed out. Please try again.'
): Promise<T> {
  const safeMs = clampTimeoutMs(timeoutMs);
  let timer: ReturnType<typeof setTimeout> | null = null;

  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timer = null;
      reject(new RequestTimeoutError(timeoutMessage, safeMs));
    }, safeMs);
  });

  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }
}

/**
 * Returns true when a primary translation model failure should automatically fall back
 * to the secondary model: transient capacity/rate/network outages, timeouts, deprecated/
 * unavailable models (404/NOT_FOUND/INVALID_ARGUMENT), or malformed JSON model responses.
 * Never falls back on auth/permission/billing/bad-request rejections (401/403/invalid_request_error).
 */
export function shouldFallbackTranslationError(err: unknown): boolean {
  if (err instanceof RequestTimeoutError) {
    return true;
  }
  const msg = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  if (
    /API_KEY_INVALID|PERMISSION_DENIED|\b401\b|\b403\b|authentication_error|permission_error|invalid.*api.?key|invalid.*bearer|invalid_request_error|credit balance|insufficient.?credits|spend limit|ANTHROPIC_API_KEY is not configured|OPENROUTER_API_KEY is not configured|GEMINI_API_KEY is not configured/i.test(
      msg
    )
  ) {
    return false;
  }
  return /\b500\b|\b502\b|\b503\b|\b504\b|\b529\b|UNAVAILABLE|OVERLOADED|overloaded_error|api_error|high demand|\b429\b|RESOURCE_EXHAUSTED|rate_limit_error|DEADLINE_EXCEEDED|timeout|timed out|ECONNRESET|ETIMEDOUT|fetch failed|network|\b404\b|NOT_FOUND|not_found_error|not found|INVALID_ARGUMENT|unsupported|Empty translation response|Invalid JSON translation response|Translation response must be a JSON object|missing the translation field/i.test(
    msg
  );
}

/**
 * Guards against the Gemini 3.8 TTS language trap across BOTH Face-to-Face/Walkie
 * and Live Companion: `gemini-3.8-flash-lite-tts` omits Thai, so Thai must route
 * to `gemini-3.8-flash-tts`.
 */
export function resolveNativeTtsModel(
  targetLang: 'th' | 'en' | 'et'
): 'gemini-3.8-flash-tts' | 'gemini-3.8-flash-lite-tts' {
  return targetLang === 'th'
    ? 'gemini-3.8-flash-tts'
    : 'gemini-3.8-flash-lite-tts';
}

/**
 * Races an abort-aware async operation against a bounded timeout (and optional external
 * AbortSignal), actively aborting the upstream request when the timeout or caller aborts.
 */
export async function withAbortableTimeout<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  timeoutMessage = 'Request timed out. Please try again.',
  externalSignal?: AbortSignal
): Promise<T> {
  const safeMs = clampTimeoutMs(timeoutMs);
  const controller = new AbortController();

  if (externalSignal?.aborted) {
    controller.abort(externalSignal.reason);
  }
  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason);
  };
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timer = null;
      timedOut = true;
      const err = new RequestTimeoutError(timeoutMessage, safeMs);
      controller.abort(err);
      reject(err);
    }, safeMs);
  });

  let externalAbortPromise: Promise<never> | null = null;
  let onExternalAbortReject: (() => void) | null = null;
  if (externalSignal) {
    externalAbortPromise = new Promise<never>((_, reject) => {
      const rejectWithAbort = () => {
        const reason = externalSignal.reason;
        if (reason instanceof Error) {
          reject(reason);
        } else {
          const abortErr = new Error(
            typeof reason === 'string' && reason
              ? reason
              : 'The operation was aborted.'
          );
          abortErr.name = 'AbortError';
          reject(abortErr);
        }
      };
      if (externalSignal.aborted) {
        rejectWithAbort();
      } else {
        onExternalAbortReject = rejectWithAbort;
        externalSignal.addEventListener('abort', rejectWithAbort, { once: true });
      }
    });
  }

  try {
    const racers: Promise<T>[] = [operation(controller.signal), timeoutPromise];
    if (externalAbortPromise) {
      racers.push(externalAbortPromise);
    }
    return await Promise.race(racers);
  } catch (err) {
    if (timedOut) {
      throw new RequestTimeoutError(timeoutMessage, safeMs);
    }
    throw err;
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    externalSignal?.removeEventListener('abort', onExternalAbort);
    if (onExternalAbortReject) {
      externalSignal?.removeEventListener('abort', onExternalAbortReject);
    }
  }
}

export const LIVE_TURN_MAX_TOTAL_MS = 120000;

/**
 * Computes a bounded watchdog duration (in ms) for scheduled Web Audio playback chunks
 * after a Live turn completes, guaranteeing recovery even if iOS/iPadOS Safari suspends
 * the AudioContext and `AudioBufferSourceNode.onended` never fires—without cutting off
 * long translations that have >20s of queued audio remaining.
 */
export function computeLivePlaybackWatchdogMs(
  remainingAudioSec: number,
  minMs = LIVE_PLAYBACK_WATCHDOG_DEFAULT_MIN_MS,
  maxMs = LIVE_PLAYBACK_WATCHDOG_DEFAULT_MAX_MS
): number {
  const safeRemainingSec =
    typeof remainingAudioSec === 'number' && Number.isFinite(remainingAudioSec)
      ? Math.max(0, remainingAudioSec)
      : 0;
  const computed =
    Math.ceil(safeRemainingSec * MILLISECONDS_PER_SECOND) +
    LIVE_PLAYBACK_WATCHDOG_BASE_BUFFER_MS;
  return Math.max(minMs, Math.min(maxMs, computed));
}

/**
 * Resolves the inactivity stall timeout (in ms) after tapping Done in manual
 * turn-by-turn mode. Refreshed on every incoming transcript or audio chunk so
 * long spoken translations stream all the way to `turnComplete` without being
 * cut off mid-sentence.
 */
export function resolveManualFinishFailsafeMs(
  hasPendingTranscript: boolean,
  hasStreamingOutput = false
): number {
  if (hasStreamingOutput) {
    return LIVE_STREAMING_OUTPUT_TIMEOUT_MS;
  }
  return hasPendingTranscript
    ? MANUAL_FINISH_PENDING_TRANSCRIPT_TIMEOUT_MS
    : MANUAL_FINISH_DEFAULT_TIMEOUT_MS;
}

/**
 * Computes the next timeout delay for an activity-refreshed stall timer while
 * respecting an absolute turn ceiling so a genuinely wedged upstream stream
 * still settles cleanly.
 */
export function computeActivityBoundedTimeoutMs(params: {
  idleTimeoutMs: number;
  elapsedMs: number;
  maxTotalMs?: number;
}): number {
  const maxTotal = Math.max(
    MIN_ACTIVITY_BOUNDED_TIMEOUT_MS,
    params.maxTotalMs ?? LIVE_TURN_MAX_TOTAL_MS
  );
  const safeElapsed = Number.isFinite(params.elapsedMs)
    ? Math.max(0, params.elapsedMs)
    : 0;
  const remainingCeiling = Math.max(
    MIN_ACTIVITY_BOUNDED_TIMEOUT_FLOOR_MS,
    maxTotal - safeElapsed
  );
  const safeIdle = Math.max(
    MIN_ACTIVITY_BOUNDED_TIMEOUT_FLOOR_MS,
    params.idleTimeoutMs
  );
  return Math.min(safeIdle, remainingCeiling);
}

/**
 * Resolves the inactivity timeout for a Soniox -> Gemini Live translation turn.
 * Initial wait scales with utterance length; once Gemini begins streaming output
 * or audio chunks, each chunk refreshes the idle stall window.
 */
export function resolveSonioxGeminiTurnTimeoutMs(params: {
  hasProducedOutput: boolean;
  sourceCharCount: number;
}): number {
  if (params.hasProducedOutput) {
    return LIVE_STREAMING_OUTPUT_TIMEOUT_MS;
  }
  const safeChars = Number.isFinite(params.sourceCharCount)
    ? Math.max(0, params.sourceCharCount)
    : 0;
  const scaled =
    SONIOX_GEMINI_TURN_BASE_TIMEOUT_MS +
    Math.ceil(safeChars / SONIOX_GEMINI_TURN_CHARS_PER_STEP) *
      MILLISECONDS_PER_SECOND;
  return Math.max(
    SONIOX_GEMINI_TURN_BASE_TIMEOUT_MS,
    Math.min(SONIOX_GEMINI_TURN_MAX_TIMEOUT_MS, scaled)
  );
}

/**
 * Scales REST `/api/tts` synthesis timeout with text length so long Thai,
 * English, or Estonian translations finish synthesizing without aborting early.
 */
export function resolveTtsTimeoutMs(textLength: number): number {
  const safeLen = Number.isFinite(textLength) ? Math.max(0, textLength) : 0;
  const scaled =
    TTS_TIMEOUT_BASE_MS +
    Math.ceil(safeLen / TTS_TIMEOUT_CHARS_PER_STEP) * TTS_TIMEOUT_STEP_MS;
  return Math.max(
    TTS_TIMEOUT_BASE_MS,
    Math.min(TTS_TIMEOUT_MAX_MS, scaled)
  );
}

/**
 * Computes how long to keep the AudioContext open after the final scheduled
 * Web Audio buffer fires `onended`, preventing OS/Bluetooth DAC output buffers
 * from clipping the final syllable.
 */
export function computePlaybackDrainTailMs(hardwareTailMs: number): number {
  const safeTail =
    typeof hardwareTailMs === 'number' && Number.isFinite(hardwareTailMs)
      ? Math.max(0, hardwareTailMs)
      : 0;
  return Math.max(
    PLAYBACK_DRAIN_TAIL_MIN_MS,
    Math.min(PLAYBACK_DRAIN_TAIL_MAX_MS, Math.ceil(safeTail))
  );
}

function tryParseJsonObject<T extends object>(
  candidate: string
): Partial<T> | null {
  try {
    const parsed: unknown = JSON.parse(candidate);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Safely parses a JSON object from model or network text, stripping optional
 * markdown code fences and returning a shallow fallback object instead of
 * throwing SyntaxError on malformed responses.
 */
export function safeParseJsonObject<T extends object = Record<string, unknown>>(
  raw: string | null | undefined,
  fallback: Partial<T> = {}
): Partial<T> {
  if (typeof raw !== 'string') {
    return { ...fallback };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ...fallback };
  }

  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  const direct = tryParseJsonObject<T>(unfenced);
  if (direct) return direct;

  const firstBrace = unfenced.indexOf('{');
  const lastBrace = unfenced.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    const sliced = tryParseJsonObject<T>(
      unfenced.slice(firstBrace, lastBrace + 1)
    );
    if (sliced) return sliced;
  }

  return { ...fallback };
}

/**
 * Bounded LRU cache backed by Map insertion order so audio data URLs and
 * session caches cannot grow unbounded during long conversations.
 */
export class BoundedLruCache<K, V> {
  private readonly maxEntries: number;
  private readonly map = new Map<K, V>();

  constructor(maxEntries: number) {
    this.maxEntries = Number.isFinite(maxEntries)
      ? Math.max(1, Math.floor(maxEntries))
      : DEFAULT_LRU_MAX_ENTRIES;
  }

  get size(): number {
    return this.map.size;
  }

  has(key: K): boolean {
    return this.map.has(key);
  }

  get(key: K): V | undefined {
    if (!this.map.has(key)) return undefined;
    const value = this.map.get(key) as V;
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }

  set(key: K, value: V): void {
    if (this.map.has(key)) {
      this.map.delete(key);
    }
    this.map.set(key, value);
    while (this.map.size > this.maxEntries) {
      const first = this.map.keys().next();
      if (first.done) break;
      this.map.delete(first.value);
    }
  }

  delete(key: K): boolean {
    return this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
  }
}

export interface SendableWebSocketLike {
  readyState: number;
  send(data: unknown): void;
}

/**
 * Safely sends a payload over a browser or Node WebSocket, returning false
 * instead of throwing if the socket is closing, closed, or enters InvalidStateError.
 */
export function safeWsSend(
  ws: SendableWebSocketLike | null | undefined,
  payload: unknown
): boolean {
  if (!ws || ws.readyState !== WS_OPEN_READY_STATE) return false;
  try {
    ws.send(payload);
    return true;
  } catch {
    return false;
  }
}

/**
 * Performs a fetch with a bounded timeout while honoring an optional caller
 * AbortSignal, always cleaning up timers and event listeners on settlement.
 */
export async function fetchWithTimeout(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  timeoutMs: number
): Promise<Response> {
  const safeMs = clampTimeoutMs(timeoutMs);
  const controller = new AbortController();
  const externalSignal = init?.signal;

  if (externalSignal?.aborted) {
    controller.abort(externalSignal.reason);
  }

  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason);
  };
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new RequestTimeoutError('Request timed out.', safeMs));
  }, safeMs);

  try {
    return await fetch(input, {
      ...init,
      signal: controller.signal,
    });
  } catch (err) {
    if (timedOut) {
      throw new RequestTimeoutError('Request timed out.', safeMs);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}

function normalizeHostForProtocol(
  rawHost: string,
  protocol: 'http:' | 'https:'
): string {
  const clean = rawHost.trim().toLowerCase();
  if (!clean) return '';
  if (protocol === 'https:' && clean.endsWith(':443')) {
    return clean.slice(0, -4);
  }
  if (protocol === 'http:' && clean.endsWith(':80')) {
    return clean.slice(0, -3);
  }
  return clean;
}

function normalizeOriginAllowlist(rawEnv: string | undefined): Set<string> {
  const result = new Set<string>();
  for (const entry of (rawEnv ?? '').split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        result.add(parsed.origin.toLowerCase());
      }
    } catch {
      // Ignore malformed allowlist entries
    }
  }
  return result;
}

/**
 * Validates WebSocket `Origin` headers against the request `Host` (plus optional
 * `ALLOWED_WS_ORIGINS` allowlist and localhost in development) to block cross-site
 * WebSocket hijacking without breaking same-origin desktop/mobile/LAN usage.
 */
export function isAllowedWebSocketOrigin(params: {
  originHeader: string | undefined;
  hostHeader: string | undefined;
  allowedOriginsEnv?: string;
  isProduction?: boolean;
}): boolean {
  const rawOrigin = params.originHeader?.trim();
  if (!rawOrigin) return true;
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(rawOrigin);
  } catch {
    return false;
  }
  if (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') {
    return false;
  }

  const allowlist = normalizeOriginAllowlist(params.allowedOriginsEnv);
  if (allowlist.has(parsedOrigin.origin.toLowerCase())) {
    return true;
  }

  const host = normalizeHostForProtocol(
    params.hostHeader ?? '',
    parsedOrigin.protocol
  );
  const originHost = parsedOrigin.host.toLowerCase();
  const isLocalOrigin =
    parsedOrigin.hostname.toLowerCase() === 'localhost' ||
    parsedOrigin.hostname === '127.0.0.1' ||
    parsedOrigin.hostname === '[::1]';

  if (host && originHost === host) {
    // In production, disallow http:// downgrade for non-local hosts unless explicitly allowlisted
    if (params.isProduction && parsedOrigin.protocol === 'http:' && !isLocalOrigin) {
      return false;
    }
    return true;
  }

  if (!params.isProduction && isLocalOrigin) {
    return true;
  }
  return false;
}

function isPrivateOrLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  const clean = address.trim().toLowerCase().replace(/^::ffff:/, '');
  if (
    clean === '127.0.0.1' ||
    clean === '::1' ||
    clean.startsWith('10.') ||
    clean.startsWith('192.168.') ||
    clean.startsWith('169.254.') ||
    clean.startsWith('fc') ||
    clean.startsWith('fd') ||
    clean.startsWith('fe80:')
  ) {
    return true;
  }
  const m = /^172\.(\d{1,3})\./.exec(clean);
  if (m) {
    const secondOctet = Number(m[1]);
    return secondOctet >= 16 && secondOctet <= 31;
  }
  return false;
}

/**
 * Extracts a non-spoofable client IP from HTTP/WS upgrade headers.
 * Trusts `cf-connecting-ip` only when `trustCloudflare` is explicitly enabled;
 * trusts the right-most proxy-appended `x-forwarded-for` hop only when `trustProxy`
 * is true (or omitted and the direct peer is a private/loopback reverse proxy hop).
 */
export function resolveTrustedClientIp(params: {
  headers: Record<string, string | string[] | undefined>;
  remoteAddress?: string;
  trustCloudflare?: boolean;
  trustProxy?: boolean;
}): string {
  if (params.trustCloudflare) {
    const cfIp = params.headers['cf-connecting-ip'];
    if (typeof cfIp === 'string' && cfIp.trim()) {
      return cfIp.trim();
    }
  }
  const allowProxyHeader =
    params.trustProxy === true ||
    (params.trustProxy === undefined &&
      isPrivateOrLoopbackAddress(params.remoteAddress));
  if (allowProxyHeader) {
    const forwarded = params.headers['x-forwarded-for'];
    const rawForwarded = Array.isArray(forwarded) ? forwarded.join(',') : forwarded;
    if (typeof rawForwarded === 'string' && rawForwarded.trim()) {
      const hops = rawForwarded
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const lastHop = hops.at(-1);
      if (lastHop) {
        return lastHop;
      }
    }
  }
  return params.remoteAddress?.trim() || 'unknown';
}

/**
 * Lightweight bounded in-memory sliding-window rate limiter to protect
 * server AI & token-minting endpoints from accidental loops or quota abuse.
 */
export class SlidingWindowRateLimiter {
  private readonly maxRequests: number;
  private readonly windowMs: number;
  private readonly maxKeys: number;
  private readonly hits = new Map<string, number[]>();

  constructor(options: {
    maxRequests: number;
    windowMs: number;
    maxKeys?: number;
  }) {
    this.maxRequests = Number.isFinite(options.maxRequests)
      ? Math.max(1, Math.floor(options.maxRequests))
      : DEFAULT_RATE_LIMIT_MAX_REQUESTS;
    this.windowMs = Number.isFinite(options.windowMs)
      ? Math.max(MIN_RATE_LIMIT_WINDOW_MS, Math.floor(options.windowMs))
      : DEFAULT_RATE_LIMIT_WINDOW_MS;
    this.maxKeys = Number.isFinite(
      options.maxKeys ?? DEFAULT_RATE_LIMIT_MAX_KEYS
    )
      ? Math.max(
          MIN_RATE_LIMIT_MAX_KEYS,
          Math.floor(options.maxKeys ?? DEFAULT_RATE_LIMIT_MAX_KEYS)
        )
      : DEFAULT_RATE_LIMIT_MAX_KEYS;
  }

  private evictIfNeeded(cutoff: number): void {
    if (this.hits.size <= this.maxKeys) return;
    // First prune keys whose windows have completely expired so active rate-limited keys are preserved
    for (const [k, timestamps] of this.hits) {
      const newest = timestamps[timestamps.length - 1] ?? 0;
      if (newest <= cutoff) {
        this.hits.delete(k);
        if (this.hits.size <= this.maxKeys) return;
      }
    }
    while (this.hits.size > this.maxKeys) {
      const first = this.hits.keys().next();
      if (first.done) break;
      this.hits.delete(first.value);
    }
  }

  check(key: string, now = Date.now()): { allowed: boolean; retryAfterMs: number } {
    const cleanKey = (key || 'unknown').slice(0, MAX_RATE_LIMIT_KEY_CHARS);
    const cutoff = now - this.windowMs;
    const existing = this.hits.get(cleanKey);
    const recent = existing ? existing.filter((ts) => ts > cutoff) : [];

    if (recent.length >= this.maxRequests) {
      const oldestInWindow = recent[0] ?? now;
      const retryAfterMs = Math.max(
        MIN_RATE_LIMIT_RETRY_AFTER_MS,
        oldestInWindow + this.windowMs - now
      );
      // Refresh LRU order on blocked hits too so active attackers cannot force-evict themselves
      this.hits.delete(cleanKey);
      this.hits.set(cleanKey, recent);
      return { allowed: false, retryAfterMs };
    }

    recent.push(now);
    // Refresh insertion order for bounded LRU eviction
    if (this.hits.has(cleanKey)) {
      this.hits.delete(cleanKey);
    }
    this.hits.set(cleanKey, recent);
    this.evictIfNeeded(cutoff);

    return { allowed: true, retryAfterMs: 0 };
  }
}

