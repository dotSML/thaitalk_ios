/**
 * Lightweight, zero-PII single-user usage telemetry logs.
 *
 * Emits one-line JSON prefixed with `[KhuuTelemetry]` so production sessions can
 * be inspected with `kubectl logs` without any SaaS/Prometheus dependency.
 * Callers MUST only pass counts, enums, language codes, model names, booleans,
 * and millisecond timings — never transcript text, names, glossaries, or secrets.
 */

export type PolishOutcome =
  | 'polished'
  | 'skipped_trivial'
  | 'shed_lag'
  | 'direct_fallback'
  | 'rescued_invalid'
  | 'rescued_guardrail'
  | 'failed_polish'
  | 'off';

export interface UsageSessionStats {
  turns: number;
  emptyTurns: number;
  droppedTurns: number;
  rescuedTurns: number;
  polishedTurns: number;
  trivialSkips: number;
  sttRotations: number;
  sttReconnects: number;
  echoDrops: number;
  ttsFallbacks: number;
  aecFlips: number;
  clauseSeals: number;
  gatheringSpeakers: number;
  gatheringClones: number;
  gatheringCloneFails: number;
  voiceOutputToggles: number;
  /** Zero-PII per-session source-language turn histogram (e.g. `{ th: 3, en: 2 }`). */
  sttLangHist?: Record<string, number>;
  /** Zero-PII per-session drop-reason histogram (e.g. `{ echo: 1, phantom: 2 }`). */
  dropBreakdown?: Record<string, number>;
  /** Max observed STT processing lag in ms across the session. */
  sttProcLagMsMax?: number;
  /** Number of TTS socket reconnects/replacements during the session. */
  ttsReconnects?: number;
  /** Number of agent_text safety timers that fired to close an open segment. */
  agentTextSafetyFires?: number;
  /** Number of explicitly-tagged third-language STT noise tokens filtered out. */
  strayNoiseTokens?: number;
}

function formatHistogram(hist: Record<string, number> | undefined): string {
  if (!hist) return '';
  return Object.entries(hist)
    .filter(([, count]) => Number.isFinite(count) && count > 0)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, count]) => `${key}=${count}`)
    .join(',');
}

/**
 * Compacts the extra zero-PII per-session counters into scalar fields safe for
 * `emitUsageTelemetry` (never includes transcript text or identifiers).
 */
export function formatUsageCountersForTelemetry(
  stats: UsageSessionStats
): Record<string, string | number | boolean | null> {
  return {
    sttLangHist: formatHistogram(stats.sttLangHist),
    dropBreakdown: formatHistogram(stats.dropBreakdown),
    sttProcLagMsMax: Math.round(stats.sttProcLagMsMax ?? 0),
    ttsReconnects: Math.round(stats.ttsReconnects ?? 0),
    agentTextSafetyFires: Math.round(stats.agentTextSafetyFires ?? 0),
    strayNoiseTokens: Math.round(stats.strayNoiseTokens ?? 0),
  };
}

const MAX_PENDING_SESSION_COUNTERS = 64;
const pendingSessionCounters = new Map<string, UsageSessionStats>();

/**
 * Registers the latest zero-PII per-session counters for a telemetry `sid` so the
 * eventual `session_end` event emitted by the gateway automatically includes them.
 */
export function recordUsageSessionCounters(
  sid: string | undefined,
  stats: UsageSessionStats
): void {
  if (typeof sid !== 'string' || !sid) return;
  pendingSessionCounters.delete(sid);
  pendingSessionCounters.set(sid, {
    ...stats,
    ...(stats.sttLangHist ? { sttLangHist: { ...stats.sttLangHist } } : {}),
    ...(stats.dropBreakdown ? { dropBreakdown: { ...stats.dropBreakdown } } : {}),
  });
  while (pendingSessionCounters.size > MAX_PENDING_SESSION_COUNTERS) {
    const oldest = pendingSessionCounters.keys().next().value;
    if (oldest === undefined) break;
    pendingSessionCounters.delete(oldest);
  }
}

export function isUsageTelemetryEnabled(): boolean {
  const raw = process.env.KHUU_TELEMETRY_LOGS?.trim().toLowerCase();
  if (raw === '0' || raw === 'false') return false;
  if (raw === '1' || raw === 'true') return true;
  if (
    process.env.NODE_ENV === 'test' ||
    process.execArgv.some(
      (arg) => arg === '--test' || arg.startsWith('--test-')
    )
  ) {
    return false;
  }
  return true;
}

function cleanTelemetryFields(
  fields: Record<string, string | number | boolean | null | undefined>
): Record<string, string | number | boolean | null> {
  const clean: Record<string, string | number | boolean | null> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) continue;
      clean[key] = Number.isInteger(value)
        ? value
        : Math.round(value * 10) / 10;
    } else {
      clean[key] = value;
    }
  }
  return clean;
}

export function emitUsageTelemetry(
  event: string,
  fields: Record<string, string | number | boolean | null | undefined>,
  sink?: (line: string) => void
): string | null {
  if (!sink && !isUsageTelemetryEnabled()) return null;
  let enrichedFields = fields;
  if (event === 'session_end' && typeof fields.sid === 'string') {
    const snapshot = pendingSessionCounters.get(fields.sid);
    if (snapshot) {
      pendingSessionCounters.delete(fields.sid);
      enrichedFields = {
        ...formatUsageCountersForTelemetry(snapshot),
        ...fields,
      };
    }
  }
  const payload = {
    ts: new Date().toISOString(),
    event,
    ...cleanTelemetryFields(enrichedFields),
  };
  const line = `[KhuuTelemetry] ${JSON.stringify(payload)}`;
  const write = sink ?? ((entry: string) => console.info(entry));
  write(line);
  return line;
}
