import crypto from 'crypto';
import net from 'net';
import type http from 'http';
import {
  extractBearerToken,
  getTrustedClientIpFromRequest,
  isServerProduction,
} from './httpSecurity.ts';

export const METRIC_NAMES = {
  guardrailInterventionTotal: 'khuu_guardrail_intervention_total',
  liveTtftMs: 'khuu_live_ttft_ms',
  sonioxReconnectTotal: 'khuu_soniox_reconnect_total',
  turnTranslationDurationMs: 'khuu_turn_translation_duration_ms',
  walkieActiveRooms: 'khuu_walkie_active_rooms',
  wsActiveSessions: 'khuu_ws_active_sessions',
} as const;

export const DEFAULT_LIVE_TTFT_BUCKETS_MS: readonly number[] = [
  25, 50, 100, 200, 300, 500, 750, 1000, 1500, 2000, 3000, 5000,
];

export const DEFAULT_TURN_TRANSLATION_DURATION_BUCKETS_MS: readonly number[] = [
  50, 100, 250, 500, 1000, 1500, 2000, 3000, 5000, 8000, 10000, 15000, 30000,
];

const ALLOWED_PROVIDERS = new Set([
  'soniox',
  'gemini',
  'anthropic',
  'openrouter',
  'apple',
  'other',
]);

const ALLOWED_GUARDRAIL_REASONS = new Set([
  'empty_output',
  'length_ratio',
  'script_purity',
  'meta_commentary',
  'parenthetical_gloss',
  'repetition_loop',
  'echo',
  'stale_context_parrot',
  'invalid_live_output',
  'other',
]);

const ALLOWED_GUARDRAIL_ACTIONS = new Set([
  'rejected',
  'retried',
  'fallback',
  'replaced',
  'filtered',
  'suppressed',
  'rewritten',
  'other',
]);

const KNOWN_LANGUAGE_CODES = new Set(['en', 'th', 'et']);

function normalizeBoundedLabel(
  raw: unknown,
  allowed: ReadonlySet<string>,
  fallback = 'other'
): string {
  if (typeof raw !== 'string') return fallback;
  const normalized = raw.trim().toLowerCase();
  return allowed.has(normalized) ? normalized : fallback;
}

export function normalizeProviderLabel(raw: unknown): string {
  return normalizeBoundedLabel(raw, ALLOWED_PROVIDERS);
}

export function normalizeLanguagePairLabel(raw: unknown): string {
  if (typeof raw !== 'string') return 'other';
  const parts = raw
    .trim()
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter(Boolean);
  if (parts.length !== 2) return 'other';
  const first = parts[0]!;
  const second = parts[1]!;
  if (
    !KNOWN_LANGUAGE_CODES.has(first) ||
    !KNOWN_LANGUAGE_CODES.has(second) ||
    first === second
  ) {
    return 'other';
  }
  return first < second ? `${first}-${second}` : `${second}-${first}`;
}

export function metricsLanguagePair(
  sourceLang: unknown,
  targetLang: unknown
): string {
  const source = typeof sourceLang === 'string' ? sourceLang.trim() : '';
  const target = typeof targetLang === 'string' ? targetLang.trim() : '';
  if (!source || !target) return 'other';
  return normalizeLanguagePairLabel(`${source}-${target}`);
}

export function normalizeGuardrailReasonLabel(raw: unknown): string {
  return normalizeBoundedLabel(raw, ALLOWED_GUARDRAIL_REASONS);
}

export function normalizeGuardrailActionLabel(raw: unknown): string {
  return normalizeBoundedLabel(raw, ALLOWED_GUARDRAIL_ACTIONS);
}

function normalizeBuckets(
  input: unknown,
  fallback: readonly number[]
): number[] {
  if (!Array.isArray(input)) return [...fallback];
  const unique = new Set<number>();
  for (const value of input) {
    if (
      typeof value === 'number' &&
      Number.isFinite(value) &&
      value >= 0
    ) {
      unique.add(value);
    }
  }
  const sorted = Array.from(unique).sort((a, b) => a - b);
  return sorted.length > 0 ? sorted : [...fallback];
}

function toNonNegativeInteger(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  const truncated = Math.floor(value);
  return Math.min(truncated, Number.MAX_SAFE_INTEGER);
}

function sanitizeDurationMs(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return value;
}

export function escapePrometheusLabelValue(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/\n/g, '\\n')
    .replace(/"/g, '\\"');
}

export function escapePrometheusHelp(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n');
}

export function formatPrometheusNumber(value: number): string {
  if (typeof value !== 'number' || Number.isNaN(value)) return 'NaN';
  if (value === Infinity) return '+Inf';
  if (value === -Infinity) return '-Inf';
  if (Object.is(value, -0)) return '0';
  return String(value);
}

export function formatPrometheusLabels(
  labels: Record<string, string>
): string {
  const names = Object.keys(labels).sort();
  if (names.length === 0) return '';
  const rendered = names.map((name) => {
    const value = labels[name] ?? '';
    return `${name}="${escapePrometheusLabelValue(value)}"`;
  });
  return `{${rendered.join(',')}}`;
}

function renderMetricHeader(
  name: string,
  help: string,
  type: 'counter' | 'gauge' | 'histogram'
): string[] {
  return [
    `# HELP ${name} ${escapePrometheusHelp(help)}`,
    `# TYPE ${name} ${type}`,
  ];
}

interface SeriesRecord {
  labels: Record<string, string>;
  value: number;
}

interface HistogramSeriesRecord {
  labels: Record<string, string>;
  bucketCounts: number[];
  sum: number;
  count: number;
}

function canonicalSeriesKey(
  labelNames: readonly string[],
  labels: Record<string, string>
): string {
  return labelNames
    .map((name) => `${name}=${labels[name] ?? ''}`)
    .join('\u0000');
}

function sortSeriesByLabels<T extends { labels: Record<string, string> }>(
  values: T[]
): T[] {
  return values.sort((left, right) => {
    const a = formatPrometheusLabels(left.labels);
    const b = formatPrometheusLabels(right.labels);
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

function buildLabels(
  labelNames: readonly string[],
  labels: Record<string, string>
): Record<string, string> {
  const normalized: Record<string, string> = {};
  for (const name of labelNames) {
    normalized[name] = labels[name] ?? 'other';
  }
  return normalized;
}

class CounterFamily {
  private readonly series = new Map<string, SeriesRecord>();
  readonly name: string;
  readonly help: string;
  private readonly labelNames: readonly string[];

  constructor(
    name: string,
    help: string,
    labelNames: readonly string[],
    initializeUnlabeled = false
  ) {
    this.name = name;
    this.help = help;
    this.labelNames = labelNames;
    if (initializeUnlabeled && labelNames.length === 0) {
      this.series.set('', { labels: {}, value: 0 });
    }
  }

  inc(labels: Record<string, string>, amount = 1): void {
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) {
      return;
    }
    const normalized = buildLabels(this.labelNames, labels);
    const key = canonicalSeriesKey(this.labelNames, normalized);
    const existing = this.series.get(key);
    if (existing) {
      existing.value += amount;
      return;
    }
    this.series.set(key, { labels: normalized, value: amount });
  }

  reset(): void {
    this.series.clear();
    if (this.labelNames.length === 0) {
      this.series.set('', { labels: {}, value: 0 });
    }
  }

  render(): string[] {
    const lines = renderMetricHeader(this.name, this.help, 'counter');
    const sorted = sortSeriesByLabels(Array.from(this.series.values()));
    for (const record of sorted) {
      lines.push(
        `${this.name}${formatPrometheusLabels(record.labels)} ${formatPrometheusNumber(record.value)}`
      );
    }
    return lines;
  }
}

class GaugeFamily {
  private readonly series = new Map<string, SeriesRecord>();
  readonly name: string;
  readonly help: string;
  private readonly labelNames: readonly string[];

  constructor(
    name: string,
    help: string,
    labelNames: readonly string[],
    initializeUnlabeled = false
  ) {
    this.name = name;
    this.help = help;
    this.labelNames = labelNames;
    if (initializeUnlabeled && labelNames.length === 0) {
      this.series.set('', { labels: {}, value: 0 });
    }
  }

  set(labels: Record<string, string>, value: number): void {
    const normalized = buildLabels(this.labelNames, labels);
    const key = canonicalSeriesKey(this.labelNames, normalized);
    this.series.set(key, { labels: normalized, value });
  }

  reset(): void {
    this.series.clear();
    if (this.labelNames.length === 0) {
      this.series.set('', { labels: {}, value: 0 });
    }
  }

  render(): string[] {
    const lines = renderMetricHeader(this.name, this.help, 'gauge');
    const sorted = sortSeriesByLabels(Array.from(this.series.values()));
    for (const record of sorted) {
      lines.push(
        `${this.name}${formatPrometheusLabels(record.labels)} ${formatPrometheusNumber(record.value)}`
      );
    }
    return lines;
  }
}

class HistogramFamily {
  private readonly series = new Map<string, HistogramSeriesRecord>();
  readonly name: string;
  readonly help: string;
  private readonly labelNames: readonly string[];
  readonly buckets: readonly number[];

  constructor(
    name: string,
    help: string,
    labelNames: readonly string[],
    buckets: readonly number[]
  ) {
    this.name = name;
    this.help = help;
    this.labelNames = labelNames;
    this.buckets = buckets;
  }

  observe(labels: Record<string, string>, rawValue: number): void {
    const value = sanitizeDurationMs(rawValue);
    if (value === null) return;
    const normalized = buildLabels(this.labelNames, labels);
    const key = canonicalSeriesKey(this.labelNames, normalized);
    let record = this.series.get(key);
    if (!record) {
      record = {
        labels: normalized,
        bucketCounts: new Array<number>(this.buckets.length + 1).fill(0),
        sum: 0,
        count: 0,
      };
      this.series.set(key, record);
    }
    record.count += 1;
    record.sum += value;
    let bucketIndex = this.buckets.length;
    for (let i = 0; i < this.buckets.length; i += 1) {
      const upperBound = this.buckets[i]!;
      if (value <= upperBound) {
        bucketIndex = i;
        break;
      }
    }
    for (let i = bucketIndex; i < record.bucketCounts.length; i += 1) {
      record.bucketCounts[i] = (record.bucketCounts[i] ?? 0) + 1;
    }
  }

  reset(): void {
    this.series.clear();
  }

  render(): string[] {
    const lines = renderMetricHeader(this.name, this.help, 'histogram');
    const sorted = sortSeriesByLabels(Array.from(this.series.values()));
    for (const record of sorted) {
      for (let i = 0; i < this.buckets.length; i += 1) {
        const upperBound = this.buckets[i]!;
        const bucketLabels = {
          ...record.labels,
          le: formatPrometheusNumber(upperBound),
        };
        lines.push(
          `${this.name}_bucket${formatPrometheusLabels(bucketLabels)} ${record.bucketCounts[i] ?? 0}`
        );
      }
      const infLabels = { ...record.labels, le: '+Inf' };
      lines.push(
        `${this.name}_bucket${formatPrometheusLabels(infLabels)} ${record.bucketCounts[this.buckets.length] ?? 0}`
      );
      lines.push(
        `${this.name}_sum${formatPrometheusLabels(record.labels)} ${formatPrometheusNumber(record.sum)}`
      );
      lines.push(
        `${this.name}_count${formatPrometheusLabels(record.labels)} ${record.count}`
      );
    }
    return lines;
  }
}

export interface MetricsRegistryOptions {
  liveTtftBucketsMs?: readonly number[];
  turnTranslationDurationBucketsMs?: readonly number[];
}

export interface LiveTtftObservation {
  provider: string;
  languagePair: string;
  ttftMs: number;
}

export interface TurnTranslationDurationObservation {
  provider: string;
  languagePair: string;
  durationMs: number;
}

export interface GuardrailInterventionObservation {
  provider: string;
  reason: string;
  action?: string;
  amount?: number;
}

export class MetricsRegistry {
  private readonly guardrailIntervention: CounterFamily;
  private readonly sonioxReconnect: CounterFamily;
  private readonly wsActiveSessions: GaugeFamily;
  private readonly walkieActiveRooms: GaugeFamily;
  private readonly liveTtft: HistogramFamily;
  private readonly turnTranslationDuration: HistogramFamily;

  constructor(options: MetricsRegistryOptions = {}) {
    const ttftBuckets = normalizeBuckets(
      options.liveTtftBucketsMs,
      DEFAULT_LIVE_TTFT_BUCKETS_MS
    );
    const turnBuckets = normalizeBuckets(
      options.turnTranslationDurationBucketsMs,
      DEFAULT_TURN_TRANSLATION_DURATION_BUCKETS_MS
    );
    this.guardrailIntervention = new CounterFamily(
      METRIC_NAMES.guardrailInterventionTotal,
      'Total deterministic translation guardrail interventions.',
      ['provider', 'reason', 'action']
    );
    this.sonioxReconnect = new CounterFamily(
      METRIC_NAMES.sonioxReconnectTotal,
      'Total Soniox streaming reconnect attempts.',
      [],
      true
    );
    this.wsActiveSessions = new GaugeFamily(
      METRIC_NAMES.wsActiveSessions,
      'Current number of active WebSocket sessions.',
      [],
      true
    );
    this.walkieActiveRooms = new GaugeFamily(
      METRIC_NAMES.walkieActiveRooms,
      'Current number of active Walkie-Talkie rooms.',
      [],
      true
    );
    this.liveTtft = new HistogramFamily(
      METRIC_NAMES.liveTtftMs,
      'Live translation time to first token/audio response in milliseconds.',
      ['provider', 'language_pair'],
      ttftBuckets
    );
    this.turnTranslationDuration = new HistogramFamily(
      METRIC_NAMES.turnTranslationDurationMs,
      'Translation turn duration in milliseconds.',
      ['provider', 'language_pair'],
      turnBuckets
    );
  }

  observeLiveTtft(provider: string, languagePair: string, ttftMs: number): void;
  observeLiveTtft(params: LiveTtftObservation): void;
  observeLiveTtft(
    providerOrParams: string | LiveTtftObservation,
    languagePair?: string,
    ttftMs?: number
  ): void {
    const parsed =
      typeof providerOrParams === 'string'
        ? {
            provider: providerOrParams,
            languagePair: languagePair ?? '',
            value: ttftMs,
          }
        : {
            provider: providerOrParams.provider,
            languagePair: providerOrParams.languagePair,
            value: providerOrParams.ttftMs,
          };
    if (parsed.value === undefined) return;
    this.liveTtft.observe(
      {
        provider: normalizeProviderLabel(parsed.provider),
        language_pair: normalizeLanguagePairLabel(parsed.languagePair),
      },
      parsed.value
    );
  }

  observeTurnTranslationDuration(
    provider: string,
    languagePair: string,
    durationMs: number
  ): void;
  observeTurnTranslationDuration(
    params: TurnTranslationDurationObservation
  ): void;
  observeTurnTranslationDuration(
    providerOrParams: string | TurnTranslationDurationObservation,
    languagePair?: string,
    durationMs?: number
  ): void {
    const parsed =
      typeof providerOrParams === 'string'
        ? {
            provider: providerOrParams,
            languagePair: languagePair ?? '',
            value: durationMs,
          }
        : {
            provider: providerOrParams.provider,
            languagePair: providerOrParams.languagePair,
            value: providerOrParams.durationMs,
          };
    if (parsed.value === undefined) return;
    this.turnTranslationDuration.observe(
      {
        provider: normalizeProviderLabel(parsed.provider),
        language_pair: normalizeLanguagePairLabel(parsed.languagePair),
      },
      parsed.value
    );
  }

  setWsActiveSessions(count: number): void {
    this.wsActiveSessions.set({}, toNonNegativeInteger(count));
  }

  incSonioxReconnect(amount = 1): void {
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) {
      return;
    }
    this.sonioxReconnect.inc({}, amount);
  }

  incGuardrailIntervention(
    provider: string,
    reason: string,
    action?: string
  ): void;
  incGuardrailIntervention(params: GuardrailInterventionObservation): void;
  incGuardrailIntervention(
    providerOrParams: string | GuardrailInterventionObservation,
    reason?: string,
    action?: string
  ): void {
    const parsed =
      typeof providerOrParams === 'string'
        ? {
            provider: providerOrParams,
            reason: reason ?? '',
            action: action ?? 'rejected',
            amount: 1,
          }
        : {
            provider: providerOrParams.provider,
            reason: providerOrParams.reason,
            action: providerOrParams.action ?? 'rejected',
            amount: providerOrParams.amount ?? 1,
          };
    if (
      typeof parsed.amount !== 'number' ||
      !Number.isFinite(parsed.amount) ||
      parsed.amount <= 0
    ) {
      return;
    }
    this.guardrailIntervention.inc(
      {
        provider: normalizeProviderLabel(parsed.provider),
        reason: normalizeGuardrailReasonLabel(parsed.reason),
        action: normalizeGuardrailActionLabel(parsed.action),
      },
      parsed.amount
    );
  }

  setWalkieActiveRooms(count: number): void {
    this.walkieActiveRooms.set({}, toNonNegativeInteger(count));
  }

  reset(): void {
    this.guardrailIntervention.reset();
    this.sonioxReconnect.reset();
    this.wsActiveSessions.reset();
    this.walkieActiveRooms.reset();
    this.liveTtft.reset();
    this.turnTranslationDuration.reset();
  }

  render(): string {
    const lines = [
      ...this.guardrailIntervention.render(),
      ...this.liveTtft.render(),
      ...this.sonioxReconnect.render(),
      ...this.turnTranslationDuration.render(),
      ...this.walkieActiveRooms.render(),
      ...this.wsActiveSessions.render(),
    ];
    return `${lines.join('\n')}\n`;
  }
}

export function createMetricsRegistry(
  options: MetricsRegistryOptions = {}
): MetricsRegistry {
  return new MetricsRegistry(options);
}

export const defaultMetricsRegistry = createMetricsRegistry();
export const metricsRegistry = defaultMetricsRegistry;

export function resetDefaultMetrics(): void {
  defaultMetricsRegistry.reset();
}

export function resolveMetricsToken(
  env: NodeJS.ProcessEnv = process.env
): string {
  const preferred = env.METRICS_TOKEN;
  if (typeof preferred === 'string' && preferred.trim().length > 0) {
    return preferred.trim();
  }
  const fallback = env.KHUU_METRICS_TOKEN;
  if (typeof fallback === 'string' && fallback.trim().length > 0) {
    return fallback.trim();
  }
  return '';
}

function timingSafeTokenEqual(candidate: string, configured: string): boolean {
  const candidateHash = crypto
    .createHash('sha256')
    .update(candidate, 'utf8')
    .digest();
  const configuredHash = crypto
    .createHash('sha256')
    .update(configured, 'utf8')
    .digest();
  return crypto.timingSafeEqual(candidateHash, configuredHash);
}

export function verifyMetricsToken(
  candidate: string | null | undefined,
  configured: string
): boolean {
  const expected = typeof configured === 'string' ? configured.trim() : '';
  if (!expected) return false;
  if (typeof candidate !== 'string') return false;
  const provided = candidate.trim();
  if (!provided) return false;
  return timingSafeTokenEqual(provided, expected);
}

function parseIPv4(address: string): number[] | null {
  if (!net.isIPv4(address)) return null;
  const parts = address.split('.').map((part) => Number(part));
  if (
    parts.length !== 4 ||
    parts.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)
  ) {
    return null;
  }
  return parts;
}

function isPrivateIPv4(octets: readonly number[]): boolean {
  const first = octets[0] ?? -1;
  const second = octets[1] ?? -1;
  if (first === 10) return true;
  if (first === 127) return true;
  if (first === 172 && second >= 16 && second <= 31) return true;
  if (first === 192 && second === 168) return true;
  if (first === 169 && second === 254) return true;
  return false;
}

function parseIPv6Bytes(address: string): number[] | null {
  let ip = address.trim().toLowerCase();
  const zoneIndex = ip.indexOf('%');
  if (zoneIndex >= 0) ip = ip.slice(0, zoneIndex);
  if (ip.startsWith('[') && ip.endsWith(']')) ip = ip.slice(1, -1);
  if (!ip) return null;

  const lastColon = ip.lastIndexOf(':');
  if (lastColon >= 0 && ip.slice(lastColon + 1).includes('.')) {
    const ipv4 = parseIPv4(ip.slice(lastColon + 1));
    if (!ipv4) return null;
    const high = ((ipv4[0]! << 8) | ipv4[1]!).toString(16);
    const low = ((ipv4[2]! << 8) | ipv4[3]!).toString(16);
    ip = `${ip.slice(0, lastColon + 1)}${high}:${low}`;
  }
  if (!net.isIPv6(ip)) return null;

  const segments = ip.split('::');
  if (segments.length > 2) return null;
  const head = segments[0] ? segments[0].split(':') : [];
  const tail = segments.length === 2 && segments[1] ? segments[1].split(':') : [];
  const explicitCount = head.length + tail.length;
  if (segments.length === 2) {
    if (explicitCount > 7) return null;
  } else if (explicitCount !== 8) {
    return null;
  }
  const groups =
    segments.length === 2
      ? [
          ...head,
          ...new Array<string>(8 - explicitCount).fill('0'),
          ...tail,
        ]
      : head;
  if (groups.length !== 8) return null;
  const bytes: number[] = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    const value = Number.parseInt(group, 16);
    bytes.push((value >> 8) & 0xff, value & 0xff);
  }
  return bytes;
}

export function isPrivateOrLoopbackIp(
  address: string | null | undefined
): boolean {
  if (typeof address !== 'string') return false;
  let raw = address.trim().toLowerCase();
  if (!raw) return false;
  const zoneIndex = raw.indexOf('%');
  if (zoneIndex >= 0) raw = raw.slice(0, zoneIndex);
  if (raw.startsWith('[') && raw.endsWith(']')) {
    raw = raw.slice(1, -1);
  }

  const ipv4 = parseIPv4(raw);
  if (ipv4) return isPrivateIPv4(ipv4);

  const ipv6 = parseIPv6Bytes(raw);
  if (!ipv6) return false;
  const isLoopbackV6 =
    ipv6.slice(0, 15).every((byte) => byte === 0) && ipv6[15] === 1;
  if (isLoopbackV6) return true;
  const isIpv4Mapped =
    ipv6.slice(0, 10).every((byte) => byte === 0) &&
    ipv6[10] === 0xff &&
    ipv6[11] === 0xff;
  if (isIpv4Mapped) {
    return isPrivateIPv4([
      ipv6[12] ?? -1,
      ipv6[13] ?? -1,
      ipv6[14] ?? -1,
      ipv6[15] ?? -1,
    ]);
  }
  const first = ipv6[0] ?? 0;
  const second = ipv6[1] ?? 0;
  if ((first & 0xfe) === 0xfc) return true; // Unique local fc00::/7
  if (first === 0xfe && (second & 0xc0) === 0x80) return true; // Link-local fe80::/10
  return false;
}

export interface MetricsAccessDecision {
  allowed: boolean;
  status?: 401 | 403;
  error?: string;
  authRequired?: boolean;
}

type MetricsRequestLike = Pick<http.IncomingMessage, 'headers' | 'socket'> & {
  ip?: string;
};

/**
 * Access policy for GET /metrics:
 * 1. If METRICS_TOKEN or KHUU_METRICS_TOKEN is configured, require a matching
 *    `Authorization: Bearer <token>` (constant-time hash comparison). Valid
 *    tokens are accepted regardless of client IP.
 * 2. If no token is configured, allow development/test requests and in
 *    production allow only loopback/private (RFC1918, ULA, link-local) client
 *    IPs; public production requests fail closed with 403.
 */
export function evaluateMetricsAccess(
  req: MetricsRequestLike
): MetricsAccessDecision {
  const configuredToken = resolveMetricsToken();
  if (configuredToken) {
    const candidate = extractBearerToken(req);
    if (!verifyMetricsToken(candidate, configuredToken)) {
      return {
        allowed: false,
        status: 401,
        error: 'Authentication required.',
        authRequired: true,
      };
    }
    return { allowed: true };
  }

  if (!isServerProduction()) {
    return { allowed: true };
  }

  const clientIp = getTrustedClientIpFromRequest(req);
  if (isPrivateOrLoopbackIp(clientIp)) {
    return { allowed: true };
  }
  return {
    allowed: false,
    status: 403,
    error: 'Metrics endpoint is restricted to private or loopback clients.',
  };
}
