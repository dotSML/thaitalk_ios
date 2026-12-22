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
  const payload = {
    ts: new Date().toISOString(),
    event,
    ...cleanTelemetryFields(fields),
  };
  const line = `[KhuuTelemetry] ${JSON.stringify(payload)}`;
  const write = sink ?? ((entry: string) => console.info(entry));
  write(line);
  return line;
}
