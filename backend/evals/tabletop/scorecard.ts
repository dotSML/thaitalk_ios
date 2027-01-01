import type {
  ScorecardVerdict,
  ShipGateEvaluation,
  ShipGateStatus,
  TabletopComparisonReport,
  TabletopMetricsSummary,
  TabletopReplayResult,
  TabletopScorecard,
} from './types.ts';
import { computeTabletopMetricsSummary } from './acousticMetrics.ts';

export const SHIP_GATE_THRESHOLDS = {
  farSideRelativeErrorReductionMin: 0.35,
  thaiFinalParticleRecallMin: 0.92,
  estonianQ2Q3RelativeErrorReductionMin: 0.15,
  shortTurnDropRateMinus12Max: 0.02,
  shortTurnDropRateMinus18Max: 0.05,
  singleTalkErleMinDb: 32,
  erleGainMinDb: 6,
  quietRoomEchoLeakRateMax: 0.005,
  halfDuplexFallbackRateMax: 0,
  doubleTalkFirstWordSurvivalMin: 0.90,
  localTierADuckingLatencyMaxMs: 80,
  gatheringF0CoverageMin: 0.90,
  gatheringF0MaeMaxHz: 3.0,
  gatheringGenderAccuracyMin: 0.95,
  maxDspDelayMs: 2.0,
  maxClientCpuPct: 3.5,
} as const;

type GateFormat = 'rate' | 'db' | 'ms' | 'hz' | 'pct';

const GATE_FORMATS: Record<string, GateFormat> = {
  far_side_relative_error_reduction: 'rate',
  near_side_error_rate: 'rate',
  clean_speech_non_regression: 'rate',
  thai_final_particle_recall: 'rate',
  thai_voiced_stop_devoicing: 'rate',
  estonian_q2_q3_relative_error_reduction: 'rate',
  short_turn_drop_rate_minus12: 'rate',
  short_turn_drop_rate_minus18: 'rate',
  single_talk_erle: 'db',
  erle_gain: 'db',
  quiet_room_echo_leak_rate: 'rate',
  half_duplex_fallback_rate: 'rate',
  double_talk_first_word_survival: 'rate',
  local_tier_a_ducking_latency: 'ms',
  stt_latency_p95_regression: 'ms',
  gathering_f0_coverage: 'rate',
  gathering_f0_mae: 'hz',
  gathering_gender_accuracy: 'rate',
  dsp_delay: 'ms',
  client_cpu: 'pct',
};

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function diffOrNull(
  candidate: number | null,
  baseline: number | null
): number | null {
  if (!isFiniteNumber(candidate) || !isFiniteNumber(baseline)) return null;
  return candidate - baseline;
}

function relativeReduction(
  baseline: number | null,
  candidate: number | null
): number | null {
  if (!isFiniteNumber(baseline) || !isFiniteNumber(candidate)) return null;
  if (baseline <= 0) return null;
  return (baseline - candidate) / baseline;
}

function formatTrimmed(value: number, digits: number): string {
  const fixed = value.toFixed(digits);
  if (!fixed.includes('.')) return fixed;
  return fixed.replace(/0+$/, '').replace(/\.$/, '');
}

function formatSigned(value: number, digits: number): string {
  const normalized = Math.abs(value) < 1e-12 ? 0 : value;
  const sign = normalized >= 0 ? '+' : '-';
  return `${sign}${formatTrimmed(Math.abs(normalized), digits)}`;
}

function formatGateValue(format: GateFormat, value: number): string {
  switch (format) {
    case 'rate':
      return `${formatTrimmed(value * 100, 2)}%`;
    case 'db':
      return `${formatTrimmed(value, 1)} dB`;
    case 'ms':
      return `${formatTrimmed(value, 1)} ms`;
    case 'hz':
      return `${formatTrimmed(value, 2)} Hz`;
    case 'pct':
      return `${formatTrimmed(value, 2)}%`;
  }
}

function formatGateDelta(format: GateFormat, delta: number): string {
  switch (format) {
    case 'rate':
      return `${formatSigned(delta * 100, 2)} pp`;
    case 'db':
      return `${formatSigned(delta, 1)} dB`;
    case 'ms':
      return `${formatSigned(delta, 1)} ms`;
    case 'hz':
      return `${formatSigned(delta, 2)} Hz`;
    case 'pct':
      return `${formatSigned(delta, 2)}%`;
  }
}

function formatGateValueById(
  gateId: string,
  value: number | string | null
): string {
  if (value === null) return '—';
  if (typeof value === 'string') return escapeMarkdownCell(value);
  const format = GATE_FORMATS[gateId];
  if (!format || !Number.isFinite(value)) return String(value);
  return formatGateValue(format, value);
}

interface MetricGateParams {
  id: string;
  category: string;
  label: string;
  targetDescription: string;
  candidateValue: number | null;
  baselineValue: number | null;
  comparison: 'min' | 'max' | 'strictMax';
  threshold: number;
}

function evaluateMetricGate(params: MetricGateParams): ShipGateEvaluation {
  const { id, candidateValue, baselineValue } = params;
  const format = GATE_FORMATS[id] ?? 'rate';
  const delta = diffOrNull(candidateValue, baselineValue);
  const deltaFormatted =
    delta === null ? '—' : formatGateDelta(format, delta);
  let status: ShipGateStatus = 'NA';
  let reason: string | undefined;
  if (!isFiniteNumber(candidateValue)) {
    reason = 'No candidate data';
  } else if (params.comparison === 'min') {
    status =
      candidateValue >= params.threshold ? 'PASS' : 'FAIL';
  } else if (params.comparison === 'max') {
    status =
      candidateValue <= params.threshold ? 'PASS' : 'FAIL';
  } else {
    status =
      candidateValue < params.threshold ? 'PASS' : 'FAIL';
  }
  return {
    id,
    category: params.category,
    label: params.label,
    targetDescription: params.targetDescription,
    baselineValue,
    candidateValue,
    deltaFormatted,
    status,
    ...(reason ? { reason } : {}),
  };
}

interface RelativeGateParams {
  id: string;
  category: string;
  label: string;
  targetDescription: string;
  baselineValue: number | null;
  candidateValue: number | null;
  minReduction: number;
}

function evaluateRelativeGate(params: RelativeGateParams): ShipGateEvaluation {
  const { id, baselineValue, candidateValue } = params;
  const format = GATE_FORMATS[id] ?? 'rate';
  const reduction = relativeReduction(baselineValue, candidateValue);
  const delta = diffOrNull(candidateValue, baselineValue);
  let deltaFormatted = '—';
  if (
    isFiniteNumber(baselineValue) &&
    baselineValue === 0 &&
    isFiniteNumber(candidateValue)
  ) {
    deltaFormatted =
      candidateValue === 0
        ? '0.0% (baseline 0%)'
        : `${formatGateDelta(format, candidateValue - baselineValue)} (baseline 0%)`;
  } else if (delta !== null) {
    const baseDelta = formatGateDelta(format, delta);
    deltaFormatted =
      reduction === null
        ? baseDelta
        : `${baseDelta} (rel ${formatSigned(reduction * 100, 2)}%)`;
  }
  let status: ShipGateStatus = 'NA';
  let reason: string | undefined;
  if (!isFiniteNumber(candidateValue)) {
    reason = 'No candidate data';
  } else if (!isFiniteNumber(baselineValue)) {
    reason = 'Baseline scorecard required';
  } else if (baselineValue === 0) {
    status = candidateValue <= 0 ? 'PASS' : 'FAIL';
    if (status === 'FAIL') {
      reason = 'Regression from zero baseline';
    }
  } else if (reduction === null) {
    reason = 'Baseline error rate is zero';
  } else {
    status = reduction >= params.minReduction ? 'PASS' : 'FAIL';
  }
  return {
    id,
    category: params.category,
    label: params.label,
    targetDescription: params.targetDescription,
    baselineValue,
    candidateValue,
    deltaFormatted,
    status,
    ...(reason ? { reason } : {}),
  };
}

interface NonRegressionGateParams {
  id: string;
  category: string;
  label: string;
  targetDescription: string;
  candidateValue: number | null;
  baselineValue: number | null;
}

function evaluateNonRegressionGate(
  params: NonRegressionGateParams
): ShipGateEvaluation {
  const { id, candidateValue, baselineValue } = params;
  const format = GATE_FORMATS[id] ?? 'rate';
  const delta = diffOrNull(candidateValue, baselineValue);
  const deltaFormatted = delta === null ? '—' : formatGateDelta(format, delta);
  let status: ShipGateStatus = 'NA';
  let reason: string | undefined;
  if (!isFiniteNumber(candidateValue)) {
    reason = 'No candidate data';
  } else if (!isFiniteNumber(baselineValue)) {
    reason = 'Baseline scorecard required';
  } else {
    status = candidateValue <= baselineValue ? 'PASS' : 'FAIL';
  }
  return {
    id,
    category: params.category,
    label: params.label,
    targetDescription: params.targetDescription,
    baselineValue,
    candidateValue,
    deltaFormatted,
    status,
    ...(reason ? { reason } : {}),
  };
}

function evaluateThaiVoicedStopDevoicingGate(
  baselineValue: number | null,
  candidateValue: number | null
): ShipGateEvaluation {
  const id = 'thai_voiced_stop_devoicing';
  const format = GATE_FORMATS[id] ?? 'rate';
  const delta = diffOrNull(candidateValue, baselineValue);
  const deltaFormatted = delta === null ? '—' : formatGateDelta(format, delta);
  let status: ShipGateStatus = 'NA';
  let reason: string | undefined;
  if (!isFiniteNumber(candidateValue)) {
    reason = 'No candidate data';
  } else if (isFiniteNumber(baselineValue)) {
    status = candidateValue <= baselineValue ? 'PASS' : 'FAIL';
  } else {
    status = candidateValue === 0 ? 'PASS' : 'FAIL';
  }
  return {
    id,
    category: 'Thai Phonetics',
    label: 'Thai /b, d/ -> /p, t/ Devoicing Regression',
    targetDescription: '0% regression',
    baselineValue,
    candidateValue,
    deltaFormatted,
    status,
    ...(reason ? { reason } : {}),
  };
}

function evaluateThermalStateGate(
  candidate: TabletopMetricsSummary,
  baseline?: TabletopMetricsSummary
): ShipGateEvaluation {
  const baselineValue = baseline?.worstThermalState ?? null;
  const candidateValue = candidate.worstThermalState;
  let status: ShipGateStatus = 'NA';
  let reason: string | undefined;
  if (candidateValue === null) {
    reason = 'No candidate system samples';
  } else if (
    candidateValue === 'nominal' &&
    candidate.nominalThermalRate === 1
  ) {
    status = 'PASS';
  } else {
    status = 'FAIL';
    if (candidateValue !== 'nominal') {
      reason = `Worst thermal state was ${candidateValue}`;
    } else {
      reason =
        candidate.nominalThermalRate === null
          ? 'Nominal thermal rate unavailable'
          : `Nominal thermal rate was ${formatTrimmed(
              candidate.nominalThermalRate * 100,
              2
            )}%`;
    }
  }
  return {
    id: 'client_thermal_state',
    category: 'CPU, Power & Thermals',
    label: 'Client Thermal State',
    targetDescription: 'nominal (100% nominal samples)',
    baselineValue,
    candidateValue,
    deltaFormatted: '—',
    status,
    ...(reason ? { reason } : {}),
  };
}

function evaluateErleGainGate(
  baselineValue: number | null,
  candidateValue: number | null
): ShipGateEvaluation {
  const id = 'erle_gain';
  const gain = diffOrNull(candidateValue, baselineValue);
  const deltaFormatted =
    gain === null ? '—' : formatGateDelta('db', gain);
  let status: ShipGateStatus = 'NA';
  let reason: string | undefined;
  if (!isFiniteNumber(candidateValue)) {
    reason = 'No candidate data';
  } else if (!isFiniteNumber(baselineValue)) {
    reason = 'Baseline scorecard required';
  } else if (gain !== null) {
    status =
      gain >= SHIP_GATE_THRESHOLDS.erleGainMinDb ? 'PASS' : 'FAIL';
  }
  return {
    id,
    category: 'ERLE & Echo-Leak Health',
    label: 'ERLE Gain vs Baseline',
    targetDescription: '+6 to +10 dB',
    baselineValue,
    candidateValue,
    deltaFormatted,
    status,
    ...(reason ? { reason } : {}),
  };
}

function evaluateGates(
  candidate: TabletopMetricsSummary,
  baseline?: TabletopMetricsSummary
): ShipGateEvaluation[] {
  const candidateDuckingLatency =
    candidate.localTierADuckingLatencyP95Ms ??
    candidate.localTierADuckingLatencyP50Ms;
  const baselineDuckingLatency =
    baseline?.localTierADuckingLatencyP95Ms ??
    baseline?.localTierADuckingLatencyP50Ms ??
    null;
  const candidateCpu = candidate.clientCpuMeanPct ?? candidate.clientCpuP95Pct;
  const baselineCpu =
    baseline?.clientCpuMeanPct ?? baseline?.clientCpuP95Pct ?? null;

  return [
    evaluateRelativeGate({
      id: 'far_side_relative_error_reduction',
      category: 'Far-Side Symmetry',
      label: 'Far-Side Error Rate at -18 dB',
      targetDescription: '>= 35% relative reduction',
      baselineValue: baseline?.farErrorRateAtMinus18Db ?? null,
      candidateValue: candidate.farErrorRateAtMinus18Db,
      minReduction: SHIP_GATE_THRESHOLDS.farSideRelativeErrorReductionMin,
    }),
    evaluateNonRegressionGate({
      id: 'near_side_error_rate',
      category: 'Near-Side Symmetry',
      label: 'Near-Side Error Rate at 0 dB',
      targetDescription: '<= baseline',
      candidateValue: candidate.nearErrorRateAt0Db,
      baselineValue: baseline?.nearErrorRateAt0Db ?? null,
    }),
    evaluateNonRegressionGate({
      id: 'clean_speech_non_regression',
      category: 'Near-Side Symmetry',
      label: 'Clean-Speech Error Rate',
      targetDescription: '<= baseline',
      candidateValue: candidate.cleanSpeechErrorRate,
      baselineValue: baseline?.cleanSpeechErrorRate ?? null,
    }),
    evaluateMetricGate({
      id: 'thai_final_particle_recall',
      category: 'Thai Phonetics',
      label: 'Thai Final-Particle Recall (-12 dB)',
      targetDescription: '>= 92%',
      candidateValue: candidate.thaiFinalParticleRecallAtMinus12Db,
      baselineValue: baseline?.thaiFinalParticleRecallAtMinus12Db ?? null,
      comparison: 'min',
      threshold: SHIP_GATE_THRESHOLDS.thaiFinalParticleRecallMin,
    }),
    evaluateThaiVoicedStopDevoicingGate(
      baseline?.thaiVoicedStopDevoicingRate ?? null,
      candidate.thaiVoicedStopDevoicingRate
    ),
    evaluateRelativeGate({
      id: 'estonian_q2_q3_relative_error_reduction',
      category: 'Estonian Quantity',
      label: 'Estonian Q2/Q3 Error Rate',
      targetDescription: '>= +15% relative reduction',
      baselineValue: baseline?.estonianQ2Q3ErrorRate ?? null,
      candidateValue: candidate.estonianQ2Q3ErrorRate,
      minReduction:
        SHIP_GATE_THRESHOLDS.estonianQ2Q3RelativeErrorReductionMin,
    }),
    evaluateMetricGate({
      id: 'short_turn_drop_rate_minus12',
      category: 'Onset & Utterance Survival',
      label: 'Short-Turn Drop Rate (-12 dB)',
      targetDescription: '< 2.0%',
      candidateValue: candidate.shortTurnDropRateAtMinus12Db,
      baselineValue: baseline?.shortTurnDropRateAtMinus12Db ?? null,
      comparison: 'strictMax',
      threshold: SHIP_GATE_THRESHOLDS.shortTurnDropRateMinus12Max,
    }),
    evaluateMetricGate({
      id: 'short_turn_drop_rate_minus18',
      category: 'Onset & Utterance Survival',
      label: 'Short-Turn Drop Rate (-18 dB)',
      targetDescription: '< 5.0%',
      candidateValue: candidate.shortTurnDropRateAtMinus18Db,
      baselineValue: baseline?.shortTurnDropRateAtMinus18Db ?? null,
      comparison: 'strictMax',
      threshold: SHIP_GATE_THRESHOLDS.shortTurnDropRateMinus18Max,
    }),
    evaluateMetricGate({
      id: 'single_talk_erle',
      category: 'ERLE & Echo-Leak Health',
      label: 'Single-Talk ERLE',
      targetDescription: '>= 32 dB',
      candidateValue: candidate.singleTalkErleDb,
      baselineValue: baseline?.singleTalkErleDb ?? null,
      comparison: 'min',
      threshold: SHIP_GATE_THRESHOLDS.singleTalkErleMinDb,
    }),
    evaluateErleGainGate(
      baseline?.singleTalkErleDb ?? null,
      candidate.singleTalkErleDb
    ),
    evaluateMetricGate({
      id: 'quiet_room_echo_leak_rate',
      category: 'ERLE & Echo-Leak Health',
      label: 'Quiet-Room Echo-Leak Rate',
      targetDescription: '< 0.5%',
      candidateValue: candidate.quietRoomEchoLeakRate,
      baselineValue: baseline?.quietRoomEchoLeakRate ?? null,
      comparison: 'strictMax',
      threshold: SHIP_GATE_THRESHOLDS.quietRoomEchoLeakRateMax,
    }),
    evaluateMetricGate({
      id: 'half_duplex_fallback_rate',
      category: 'ERLE & Echo-Leak Health',
      label: 'Half-Duplex Fallback Rate',
      targetDescription: '0%',
      candidateValue: candidate.halfDuplexFallbackRate,
      baselineValue: baseline?.halfDuplexFallbackRate ?? null,
      comparison: 'max',
      threshold: SHIP_GATE_THRESHOLDS.halfDuplexFallbackRateMax,
    }),
    evaluateMetricGate({
      id: 'double_talk_first_word_survival',
      category: 'Barge-In & Turn Latency',
      label: 'Double-Talk First-Word Survival',
      targetDescription: '>= 90%',
      candidateValue: candidate.doubleTalkFirstWordSurvival,
      baselineValue: baseline?.doubleTalkFirstWordSurvival ?? null,
      comparison: 'min',
      threshold: SHIP_GATE_THRESHOLDS.doubleTalkFirstWordSurvivalMin,
    }),
    evaluateMetricGate({
      id: 'local_tier_a_ducking_latency',
      category: 'Barge-In & Turn Latency',
      label: 'Local Tier-A Ducking Latency (p95)',
      targetDescription: '< 80 ms',
      candidateValue: candidateDuckingLatency,
      baselineValue: baselineDuckingLatency,
      comparison: 'strictMax',
      threshold: SHIP_GATE_THRESHOLDS.localTierADuckingLatencyMaxMs,
    }),
    evaluateNonRegressionGate({
      id: 'stt_latency_p95_regression',
      category: 'Barge-In & Turn Latency',
      label: 'STT p95 Latency',
      targetDescription: '<= baseline',
      candidateValue: candidate.sttLatencyP95Ms,
      baselineValue: baseline?.sttLatencyP95Ms ?? null,
    }),
    evaluateMetricGate({
      id: 'gathering_f0_coverage',
      category: 'Gathering F0 & Cloning',
      label: 'Gathering YIN F0 Valid Coverage',
      targetDescription: '>= 90%',
      candidateValue: candidate.gatheringF0ValidCoverage,
      baselineValue: baseline?.gatheringF0ValidCoverage ?? null,
      comparison: 'min',
      threshold: SHIP_GATE_THRESHOLDS.gatheringF0CoverageMin,
    }),
    evaluateMetricGate({
      id: 'gathering_f0_mae',
      category: 'Gathering F0 & Cloning',
      label: 'Gathering F0 MAE',
      targetDescription: '< 3 Hz',
      candidateValue: candidate.gatheringF0MaeHz,
      baselineValue: baseline?.gatheringF0MaeHz ?? null,
      comparison: 'strictMax',
      threshold: SHIP_GATE_THRESHOLDS.gatheringF0MaeMaxHz,
    }),
    evaluateMetricGate({
      id: 'gathering_gender_accuracy',
      category: 'Gathering F0 & Cloning',
      label: 'Gathering Gender Accuracy',
      targetDescription: '>= 95%',
      candidateValue: candidate.gatheringGenderAccuracy,
      baselineValue: baseline?.gatheringGenderAccuracy ?? null,
      comparison: 'min',
      threshold: SHIP_GATE_THRESHOLDS.gatheringGenderAccuracyMin,
    }),
    evaluateMetricGate({
      id: 'dsp_delay',
      category: 'CPU, Power & Thermals',
      label: 'Client DSP Algorithmic Delay',
      targetDescription: '<= 2 ms',
      candidateValue: candidate.dspDelayMs,
      baselineValue: baseline?.dspDelayMs ?? null,
      comparison: 'max',
      threshold: SHIP_GATE_THRESHOLDS.maxDspDelayMs,
    }),
    evaluateMetricGate({
      id: 'client_cpu',
      category: 'CPU, Power & Thermals',
      label: 'Client Audio+VAD CPU',
      targetDescription: '< 3.5%',
      candidateValue: candidateCpu,
      baselineValue: baselineCpu,
      comparison: 'strictMax',
      threshold: SHIP_GATE_THRESHOLDS.maxClientCpuPct,
    }),
    evaluateThermalStateGate(candidate, baseline),
  ];
}

function summarizeGates(gates: readonly ShipGateEvaluation[]): {
  passed: number;
  failed: number;
  na: number;
} {
  let passed = 0;
  let failed = 0;
  let na = 0;
  for (const gate of gates) {
    if (gate.status === 'PASS') passed += 1;
    else if (gate.status === 'FAIL') failed += 1;
    else na += 1;
  }
  return { passed, failed, na };
}

/**
 * Verdict rule: any FAIL -> BLOCK; otherwise SHIP only when at least one gate
 * passed and no required gate is NA; otherwise INCOMPLETE.
 */
function resolveVerdict(counts: {
  passed: number;
  failed: number;
  na: number;
}): ScorecardVerdict {
  if (counts.failed > 0) return 'BLOCK';
  if (counts.passed > 0 && counts.na === 0) return 'SHIP';
  return 'INCOMPLETE';
}

export function buildTabletopScorecard(
  replay: TabletopReplayResult,
  baselineScorecard?: TabletopScorecard
): TabletopScorecard {
  const metrics = computeTabletopMetricsSummary(replay);
  const gates = evaluateGates(metrics, baselineScorecard?.metrics);
  const summaryCounts = summarizeGates(gates);
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    metadata: replay.metadata,
    replayMode: replay.replayMode,
    wireProtocol: replay.wireProtocol,
    liveModelId: replay.liveModelId,
    metrics,
    gates,
    verdict: resolveVerdict(summaryCounts),
    summaryCounts,
    warnings: [...replay.warnings],
  };
}

export function compareScorecards(
  baseline: TabletopScorecard,
  candidate: TabletopScorecard
): TabletopComparisonReport {
  const gates = evaluateGates(candidate.metrics, baseline.metrics);
  const summaryCounts = summarizeGates(gates);
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    baseline: {
      stageLabel: baseline.metadata.stageLabel,
      buildVersion: baseline.metadata.buildVersion,
      aecBackend: baseline.metadata.aecBackend,
      sessionId: baseline.metadata.sessionId,
    },
    candidate: {
      stageLabel: candidate.metadata.stageLabel,
      buildVersion: candidate.metadata.buildVersion,
      aecBackend: candidate.metadata.aecBackend,
      sessionId: candidate.metadata.sessionId,
    },
    gates,
    verdict: resolveVerdict(summaryCounts),
    summaryCounts,
    farSideRelativeErrorReduction: relativeReduction(
      baseline.metrics.farErrorRateAtMinus18Db,
      candidate.metrics.farErrorRateAtMinus18Db
    ),
    estonianQ2Q3RelativeErrorReduction: relativeReduction(
      baseline.metrics.estonianQ2Q3ErrorRate,
      candidate.metrics.estonianQ2Q3ErrorRate
    ),
    erleGainDb: diffOrNull(
      candidate.metrics.singleTalkErleDb,
      baseline.metrics.singleTalkErleDb
    ),
  };
}

function escapeMarkdownCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function renderGateRows(gates: readonly ShipGateEvaluation[]): string[] {
  return gates.map((gate) => {
    const metric = escapeMarkdownCell(gate.label);
    const baseline = formatGateValueById(gate.id, gate.baselineValue);
    const candidate = formatGateValueById(gate.id, gate.candidateValue);
    const delta = escapeMarkdownCell(gate.deltaFormatted);
    const target = escapeMarkdownCell(gate.targetDescription);
    return `| ${metric} | ${baseline} | ${candidate} | ${delta} | ${target} | ${gate.status} |`;
  });
}

export function renderScorecardMarkdown(scorecard: TabletopScorecard): string {
  const lines: string[] = [
    '# Khuu Tabletop Audio Scorecard',
    '',
    `- **Stage Label (stageLabel):** ${escapeMarkdownCell(scorecard.metadata.stageLabel)}`,
    `- **Build Version (buildVersion):** ${escapeMarkdownCell(scorecard.metadata.buildVersion)}`,
    `- **AEC Backend (aecBackend):** ${escapeMarkdownCell(scorecard.metadata.aecBackend)}`,
    `- **Session ID (sessionId):** ${escapeMarkdownCell(scorecard.metadata.sessionId)}`,
    `- **Replay Mode:** ${scorecard.replayMode}`,
    `- **Wire Protocol:** ${scorecard.wireProtocol}`,
    `- **Live Model:** ${scorecard.liveModelId}`,
    `- **Generated At:** ${scorecard.generatedAt}`,
    '',
    `> **Verdict: ${scorecard.verdict}** — ${scorecard.summaryCounts.passed} passed, ${scorecard.summaryCounts.failed} failed, ${scorecard.summaryCounts.na} NA`,
    '',
    '| Metric | Baseline | Candidate | Delta | Ship Gate | Status |',
    '| :--- | :--- | :--- | :--- | :--- | :--- |',
    ...renderGateRows(scorecard.gates),
  ];
  if (scorecard.warnings.length > 0) {
    lines.push('', '## Warnings', '');
    for (const warning of scorecard.warnings) {
      lines.push(`- ${escapeMarkdownCell(warning)}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

export function renderComparisonMarkdown(
  report: TabletopComparisonReport
): string {
  const farReduction =
    report.farSideRelativeErrorReduction === null
      ? '—'
      : `${formatSigned(report.farSideRelativeErrorReduction * 100, 2)}%`;
  const estonianReduction =
    report.estonianQ2Q3RelativeErrorReduction === null
      ? '—'
      : `${formatSigned(
          report.estonianQ2Q3RelativeErrorReduction * 100,
          2
        )}%`;
  const erleGain =
    report.erleGainDb === null
      ? '—'
      : `${formatSigned(report.erleGainDb, 1)} dB`;

  const lines: string[] = [
    '# Khuu Tabletop A/B Scorecard Comparison',
    '',
    '| Field | Baseline | Candidate |',
    '| :--- | :--- | :--- |',
    `| Stage Label (stageLabel) | ${escapeMarkdownCell(report.baseline.stageLabel)} | ${escapeMarkdownCell(report.candidate.stageLabel)} |`,
    `| Build Version (buildVersion) | ${escapeMarkdownCell(report.baseline.buildVersion)} | ${escapeMarkdownCell(report.candidate.buildVersion)} |`,
    `| AEC Backend (aecBackend) | ${escapeMarkdownCell(report.baseline.aecBackend)} | ${escapeMarkdownCell(report.candidate.aecBackend)} |`,
    `| Session ID (sessionId) | ${escapeMarkdownCell(report.baseline.sessionId)} | ${escapeMarkdownCell(report.candidate.sessionId)} |`,
    '',
    `> **Verdict: ${report.verdict}** — ${report.summaryCounts.passed} passed, ${report.summaryCounts.failed} failed, ${report.summaryCounts.na} NA`,
    '',
    '## A/B Summary',
    '',
    `- **Far-Side Relative Error Reduction:** ${farReduction}`,
    `- **Estonian Q2/Q3 Relative Error Reduction:** ${estonianReduction}`,
    `- **ERLE Gain:** ${erleGain}`,
    '',
    '| Metric | Baseline | Candidate | Delta | Ship Gate | Status |',
    '| :--- | :--- | :--- | :--- | :--- | :--- |',
    ...renderGateRows(report.gates),
  ];
  return `${lines.join('\n')}\n`;
}
