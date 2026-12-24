import type {
  AggregateSummary,
  BaselineComparison,
  CaseDelta,
  CaseOutcomeAggregate,
  CaseResult,
  RunReport,
  VariantAggregate,
  VariantComparison,
} from './types.ts';

export function meanOrNull(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  let sum = 0;
  for (const value of values) sum += value;
  return sum / values.length;
}

/** Nearest-rank percentile; null when the input is empty. */
export function percentile(
  values: readonly number[],
  p: number
): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const clamped = Math.max(0, Math.min(100, p));
  const rank = Math.max(1, Math.ceil((clamped / 100) * sorted.length));
  return sorted[rank - 1] ?? null;
}

function finiteValues(values: Array<number | null | undefined>): number[] {
  return values.filter(
    (value): value is number =>
      typeof value === 'number' && Number.isFinite(value)
  );
}

function emptySummary(): AggregateSummary {
  return {
    caseCount: 0,
    errorCount: 0,
    passedRate: 0,
    guardrailRejectRate: 0,
    requiredTermsRecall: null,
    glossaryRecall: null,
    forbiddenViolationCount: 0,
    exactMatchRate: 0,
    chrFMean: 0,
    judgeMeanAccuracy: null,
    judgeCriticalErrorRate: null,
    judgePassedRate: null,
    durationP50Ms: null,
    durationP95Ms: null,
    ttftP50Ms: null,
    asrWerMean: null,
    asrCerMean: null,
    emptyTurnRate: null,
    e2eP50Ms: null,
    e2eP95Ms: null,
    firstAudioLatencyP50Ms: null,
  };
}

export function summarizeResults(
  results: readonly CaseResult[]
): AggregateSummary {
  const caseCount = results.length;
  if (caseCount === 0) return emptySummary();
  const translated = results.filter(
    (result) => result.expectedStatus === 'translated'
  );

  const errorCount = results.filter((r) => Boolean(r.attempt.error)).length;
  const passedCount = results.filter(
    (r) => !r.attempt.error && r.score.passed
  ).length;
  const guardrailRejectCount = results.filter(
    (r) => !r.score.guardrail.ok
  ).length;

  let termsTotal = 0;
  let termsMatched = 0;
  let glossaryTotal = 0;
  let glossaryMatched = 0;
  for (const result of results) {
    termsTotal += result.score.requiredTerms.total;
    termsMatched += result.score.requiredTerms.matchedCount;
    glossaryTotal += result.score.glossaryTerms.total;
    glossaryMatched += result.score.glossaryTerms.matchedCount;
  }
  const forbiddenViolationCount = results.filter(
    (r) => r.score.forbiddenTerms.hits.length > 0
  ).length;

  const exactMatchRate =
    translated.length > 0
      ? translated.filter((r) => r.score.exactReferenceMatch).length /
        translated.length
      : 0;
  const chrFMean = meanOrNull(translated.map((r) => r.score.chrF)) ?? 0;

  const judged = results.filter((r) => Boolean(r.judge));
  const judgeMeanAccuracy = meanOrNull(
    judged.map((r) => r.judge!.accuracy)
  );
  const judgeCriticalErrorRate =
    judged.length > 0
      ? judged.filter((r) => r.judge!.criticalError).length / judged.length
      : null;
  const judgePassedRate =
    judged.length > 0
      ? judged.filter((r) => r.judge!.passed).length / judged.length
      : null;

  const durations = finiteValues(results.map((r) => r.attempt.durationMs));
  const ttfts = finiteValues(results.map((r) => r.attempt.ttftMs));

  const asrResults = results.filter((r) => Boolean(r.asr));
  const asrWerMean = meanOrNull(
    finiteValues(asrResults.map((r) => r.asr?.wer ?? null))
  );
  const asrCerMean = meanOrNull(
    finiteValues(asrResults.map((r) => r.asr?.cer ?? null))
  );

  const liveResults = results.filter((r) => Boolean(r.live));
  const emptyTurnRate =
    liveResults.length > 0
      ? liveResults.filter((r) => r.live?.turnCompleteEmpty === true).length /
        liveResults.length
      : null;
  const e2eValues = finiteValues(
    liveResults.map(
      (r) =>
        r.live?.telemetry?.e2eMs ??
        r.live?.wallClock?.endOfSpeechToCompleteMs ??
        null
    )
  );
  const firstAudioValues = finiteValues(
    liveResults.map(
      (r) =>
        r.live?.telemetry?.firstAudioLatencyMs ??
        r.live?.telemetry?.ttsFirstAudioMs ??
        r.live?.firstAudioChunkMs ??
        null
    )
  );

  return {
    caseCount,
    errorCount,
    passedRate: passedCount / caseCount,
    guardrailRejectRate: guardrailRejectCount / caseCount,
    requiredTermsRecall:
      termsTotal > 0 ? termsMatched / termsTotal : null,
    glossaryRecall:
      glossaryTotal > 0 ? glossaryMatched / glossaryTotal : null,
    forbiddenViolationCount,
    exactMatchRate,
    chrFMean,
    judgeMeanAccuracy,
    judgeCriticalErrorRate,
    judgePassedRate,
    durationP50Ms: percentile(durations, 50),
    durationP95Ms: percentile(durations, 95),
    ttftP50Ms: percentile(ttfts, 50),
    asrWerMean,
    asrCerMean,
    emptyTurnRate,
    e2eP50Ms: percentile(e2eValues, 50),
    e2eP95Ms: percentile(e2eValues, 95),
    firstAudioLatencyP50Ms: percentile(firstAudioValues, 50),
  };
}

function languagePairOf(result: CaseResult): string {
  return [result.sourceLang, result.targetLang].sort().join('-');
}

export function aggregateResults(
  results: readonly CaseResult[]
): Record<string, VariantAggregate> {
  const byVariant = new Map<string, CaseResult[]>();
  for (const result of results) {
    const list = byVariant.get(result.variantId) ?? [];
    list.push(result);
    byVariant.set(result.variantId, list);
  }
  const out: Record<string, VariantAggregate> = {};
  for (const [variantId, variantResults] of byVariant) {
    const summary = summarizeResults(variantResults);
    const errorCategories: Record<string, number> = {};
    for (const result of variantResults) {
      const category = result.attempt.error?.category;
      if (category) {
        errorCategories[category] = (errorCategories[category] ?? 0) + 1;
      }
    }
    const pairGroups = new Map<string, CaseResult[]>();
    const directionGroups = new Map<string, CaseResult[]>();
    const toneGroups = new Map<string, CaseResult[]>();
    const tagGroups = new Map<string, CaseResult[]>();
    const addTo = (
      map: Map<string, CaseResult[]>,
      key: string,
      result: CaseResult
    ) => {
      const list = map.get(key) ?? [];
      list.push(result);
      map.set(key, list);
    };
    for (const result of variantResults) {
      addTo(pairGroups, languagePairOf(result), result);
      addTo(directionGroups, result.direction, result);
      addTo(toneGroups, result.tone, result);
      for (const tag of result.tags) addTo(tagGroups, tag, result);
    }
    const summarizeGroups = (
      groups: Map<string, CaseResult[]>
    ): Record<string, AggregateSummary> => {
      const slices: Record<string, AggregateSummary> = {};
      for (const key of [...groups.keys()].sort()) {
        slices[key] = summarizeResults(groups.get(key) ?? []);
      }
      return slices;
    };
    out[variantId] = {
      ...summary,
      variantId,
      errorCategories,
      judgeCount: variantResults.filter((r) => Boolean(r.judge)).length,
      judgeErrorCount: variantResults.filter((r) => Boolean(r.judgeError))
        .length,
      latencySampleCount: finiteValues(
        variantResults.map((r) => r.attempt.durationMs)
      ).length,
      asrSampleCount: variantResults.filter((r) => Boolean(r.asr)).length,
      liveSampleCount: variantResults.filter((r) => Boolean(r.live)).length,
      slices: {
        languagePair: summarizeGroups(pairGroups),
        direction: summarizeGroups(directionGroups),
        tone: summarizeGroups(toneGroups),
        tag: summarizeGroups(tagGroups),
      },
    };
  }
  return out;
}

export function buildCaseOutcomes(
  results: readonly CaseResult[]
): Map<string, CaseOutcomeAggregate> {
  const byCase = new Map<string, CaseResult[]>();
  for (const result of results) {
    const list = byCase.get(result.caseId) ?? [];
    list.push(result);
    byCase.set(result.caseId, list);
  }
  const outcomes = new Map<string, CaseOutcomeAggregate>();
  for (const [caseId, caseResults] of byCase) {
    const judges = caseResults.filter((r) => Boolean(r.judge));
    const missingTerms = new Set<string>();
    for (const result of caseResults) {
      for (const term of result.score.requiredTerms.missing) {
        missingTerms.add(term);
      }
    }
    const errorCategories = Array.from(
      new Set(
        caseResults
          .map((r): string | null => r.attempt.error?.category ?? null)
          .filter((c): c is string => c !== null)
      )
    );
    outcomes.set(caseId, {
      caseId,
      passed: caseResults.every(
        (r) => !r.attempt.error && r.score.passed
      ),
      anyError: errorCategories.length > 0,
      errorCategories,
      chrF: meanOrNull(caseResults.map((r) => r.score.chrF)) ?? 0,
      missingTerms: Array.from(missingTerms).sort(),
      judgeAccuracy: meanOrNull(judges.map((r) => r.judge!.accuracy)),
      judgeCritical: judges.some((r) => r.judge!.criticalError),
      hasJudge: judges.length > 0,
    });
  }
  return outcomes;
}

const METRIC_KEYS: Array<keyof AggregateSummary> = [
  'passedRate',
  'errorCount',
  'guardrailRejectRate',
  'requiredTermsRecall',
  'glossaryRecall',
  'chrFMean',
  'exactMatchRate',
  'judgeMeanAccuracy',
  'judgeCriticalErrorRate',
  'judgePassedRate',
  'durationP50Ms',
  'durationP95Ms',
  'asrWerMean',
  'asrCerMean',
  'emptyTurnRate',
];
const CHRF_DELTA = 0.03;
const JUDGE_DELTA = 1.0;
const MAX_DETAIL_ROWS = 50;

export function compareWithBaseline(
  current: RunReport,
  baseline: RunReport,
  baselinePath: string,
  currentPath: string
): BaselineComparison {
  const variants: VariantComparison[] = [];
  const currentVariantIds = Object.keys(current.aggregates);
  for (const variantId of currentVariantIds) {
    const currentAgg = current.aggregates[variantId]!;
    const baselineAgg = baseline.aggregates[variantId];
    const metricDeltas: Record<string, number | null> = {};
    for (const key of METRIC_KEYS) {
      const currentVal = currentAgg[key];
      const baselineVal = baselineAgg ? baselineAgg[key] : null;
      metricDeltas[key] =
        typeof currentVal === 'number' && typeof baselineVal === 'number'
          ? currentVal - baselineVal
          : null;
    }
    const currentResults = current.results.filter(
      (r) => r.variantId === variantId
    );
    const baselineResults = baseline.results.filter(
      (r) => r.variantId === variantId
    );
    const currentOutcomes = buildCaseOutcomes(currentResults);
    const baselineOutcomes = buildCaseOutcomes(baselineResults);
    const improved: CaseDelta[] = [];
    const regressed: CaseDelta[] = [];

    for (const [caseId, cur] of currentOutcomes) {
      const base = baselineOutcomes.get(caseId);
      if (!base) continue;
      const regressionReasons: string[] = [];
      const improvementReasons: string[] = [];

      if (base.passed && !cur.passed) {
        regressionReasons.push(
          cur.anyError
            ? `deterministic pass -> fail (error: ${cur.errorCategories.join(', ')})`
            : 'deterministic pass -> fail'
        );
      } else if (!base.passed && cur.passed) {
        improvementReasons.push('deterministic fail -> pass');
      }
      if (!base.anyError && cur.anyError) {
        regressionReasons.push(
          `attempt error: ${cur.errorCategories.join(', ')}`
        );
      } else if (base.anyError && !cur.anyError) {
        improvementReasons.push('attempt error resolved');
      }
      if (base.hasJudge && cur.hasJudge) {
        if (base.judgeAccuracy !== null && cur.judgeAccuracy !== null) {
          if (cur.judgeAccuracy <= base.judgeAccuracy - JUDGE_DELTA) {
            regressionReasons.push(
              `judge accuracy ${base.judgeAccuracy.toFixed(1)} -> ${cur.judgeAccuracy.toFixed(1)}`
            );
          } else if (cur.judgeAccuracy >= base.judgeAccuracy + JUDGE_DELTA) {
            improvementReasons.push(
              `judge accuracy ${base.judgeAccuracy.toFixed(1)} -> ${cur.judgeAccuracy.toFixed(1)}`
            );
          }
        }
        if (!base.judgeCritical && cur.judgeCritical) {
          regressionReasons.push('judge reported new critical error');
        } else if (base.judgeCritical && !cur.judgeCritical) {
          improvementReasons.push('judge critical error resolved');
        }
      }
      const chrFDiff = cur.chrF - base.chrF;
      if (chrFDiff <= -CHRF_DELTA) {
        regressionReasons.push(
          `chrF ${base.chrF.toFixed(3)} -> ${cur.chrF.toFixed(3)}`
        );
      } else if (chrFDiff >= CHRF_DELTA) {
        improvementReasons.push(
          `chrF ${base.chrF.toFixed(3)} -> ${cur.chrF.toFixed(3)}`
        );
      }
      const baseMissing = new Set(base.missingTerms);
      const curMissing = new Set(cur.missingTerms);
      for (const term of curMissing) {
        if (!baseMissing.has(term)) {
          regressionReasons.push(`missing required term "${term}"`);
        }
      }
      for (const term of baseMissing) {
        if (!curMissing.has(term)) {
          improvementReasons.push(`required term "${term}" restored`);
        }
      }
      if (regressionReasons.length > 0) {
        regressed.push({ caseId, reasons: regressionReasons });
      } else if (improvementReasons.length > 0) {
        improved.push({ caseId, reasons: improvementReasons });
      }
    }

    const addedCases = [...currentOutcomes.keys()]
      .filter((id) => !baselineOutcomes.has(id))
      .sort();
    const removedCases = [...baselineOutcomes.keys()]
      .filter((id) => !currentOutcomes.has(id))
      .sort();

    variants.push({
      variantId,
      baselineCaseCount: baselineAgg?.caseCount ?? 0,
      currentCaseCount: currentAgg.caseCount,
      metricDeltas,
      improved,
      regressed,
      addedCases,
      removedCases,
    });
  }
  return { baselinePath, currentReport: currentPath, variants };
}

function fmtPct(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return `${(value * 100).toFixed(1)}%`;
}

function fmtNum(value: number | null | undefined, digits = 2): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return value.toFixed(digits);
}

function fmtSignedPct(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  const sign = value > 0 ? '+' : '';
  return `${sign}${(value * 100).toFixed(1)}%`;
}

function fmtSigned(value: number | null | undefined, digits = 2): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  const sign = value > 0 ? '+' : '';
  return `${sign}${value.toFixed(digits)}`;
}

function truncate(text: string, max = 160): string {
  const singleLine = text.replace(/\s+/g, ' ').trim();
  if (singleLine.length <= max) return singleLine;
  return `${singleLine.slice(0, max - 1)}…`;
}

function aggregateRow(label: string, summary: AggregateSummary): string {
  return `| ${label} | ${summary.caseCount} | ${summary.errorCount} | ${fmtPct(
    summary.passedRate
  )} | ${fmtPct(summary.guardrailRejectRate)} | ${fmtPct(
    summary.requiredTermsRecall
  )} | ${fmtPct(summary.glossaryRecall)} | ${fmtNum(
    summary.chrFMean,
    3
  )} | ${fmtNum(summary.judgeMeanAccuracy, 2)} | ${fmtPct(
    summary.judgeCriticalErrorRate
  )} | ${fmtNum(summary.durationP50Ms, 0)} | ${fmtNum(
    summary.durationP95Ms,
    0
  )} |`;
}

function renderVariantNotes(lines: string[], report: RunReport): void {
  for (const variantId of Object.keys(report.aggregates)) {
    const agg = report.aggregates[variantId]!;
    const notes: string[] = [];
    if (agg.judgeCount > 0 || agg.judgeErrorCount > 0) {
      notes.push(
        `judged=${agg.judgeCount}, judgeErrors=${agg.judgeErrorCount}`
      );
    }
    const errorEntries = Object.entries(agg.errorCategories);
    if (errorEntries.length > 0) {
      notes.push(
        `errors: ${errorEntries
          .map(([category, count]) => `${category}=${count}`)
          .join(', ')}`
      );
    }
    if (agg.ttftP50Ms !== null) {
      notes.push(`ttft p50=${fmtNum(agg.ttftP50Ms, 0)}ms`);
    }
    if (agg.asrSampleCount > 0) {
      notes.push(
        `ASR WER=${fmtNum(agg.asrWerMean, 3)} CER=${fmtNum(
          agg.asrCerMean,
          3
        )}`
      );
    }
    if (agg.liveSampleCount > 0) {
      notes.push(
        `empty turns=${fmtPct(agg.emptyTurnRate)}; e2e p50=${fmtNum(
          agg.e2eP50Ms,
          0
        )}ms p95=${fmtNum(agg.e2eP95Ms, 0)}ms; firstAudio p50=${fmtNum(
          agg.firstAudioLatencyP50Ms,
          0
        )}ms`
      );
    }
    if (notes.length > 0) {
      lines.push('');
      lines.push(`- **${variantId}**: ${notes.join(' · ')}`);
    }
  }
}

function renderSliceSections(lines: string[], report: RunReport): void {
  lines.push('');
  lines.push('### Slices');
  for (const variantId of Object.keys(report.aggregates)) {
    const agg = report.aggregates[variantId]!;
    const dimensions: Array<[string, Record<string, AggregateSummary>]> = [
      ['language pair', agg.slices.languagePair],
      ['direction', agg.slices.direction],
      ['tone', agg.slices.tone],
      ['tag', agg.slices.tag],
    ];
    lines.push('');
    lines.push(`#### ${variantId}`);
    for (const [dimension, slices] of dimensions) {
      const keys = Object.keys(slices);
      if (keys.length === 0) continue;
      lines.push('');
      lines.push(`**${dimension}**`);
      lines.push('');
      lines.push(
        '| Slice | Cases | Err | Pass% | Terms% | chrF | Judge acc | Crit% | p50 ms |'
      );
      lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|');
      for (const key of keys) {
        const slice = slices[key]!;
        lines.push(
          `| ${key} | ${slice.caseCount} | ${slice.errorCount} | ${fmtPct(
            slice.passedRate
          )} | ${fmtPct(slice.requiredTermsRecall)} | ${fmtNum(
            slice.chrFMean,
            3
          )} | ${fmtNum(slice.judgeMeanAccuracy, 2)} | ${fmtPct(
            slice.judgeCriticalErrorRate
          )} | ${fmtNum(slice.durationP50Ms, 0)} |`
        );
      }
    }
  }
}

function renderErrorSection(lines: string[], report: RunReport): void {
  const errors = report.results.filter((r) => Boolean(r.attempt.error));
  if (errors.length === 0) return;
  lines.push('');
  lines.push(`## Errors (${errors.length})`);
  lines.push('');
  for (const result of errors.slice(0, MAX_DETAIL_ROWS)) {
    const error = result.attempt.error!;
    lines.push(
      `- [${result.variantId}] ${result.caseId}: **${error.category}** — ${truncate(
        error.message
      )}`
    );
  }
  if (errors.length > MAX_DETAIL_ROWS) {
    lines.push(
      `- …and ${errors.length - MAX_DETAIL_ROWS} more in the JSON report.`
    );
  }
}

function renderFailedChecksSection(lines: string[], report: RunReport): void {
  const failed = report.results.filter(
    (r) => !r.attempt.error && !r.score.passed
  );
  if (failed.length === 0) return;
  lines.push('');
  lines.push(`## Failed deterministic checks (${failed.length})`);
  lines.push('');
  for (const result of failed.slice(0, MAX_DETAIL_ROWS)) {
    const reasons: string[] = [];
    if (!result.score.guardrail.ok) {
      reasons.push(
        `guardrail=${result.score.guardrail.reason ?? 'rejected'}`
      );
    }
    if (!result.score.statusMatched) reasons.push('status mismatch');
    if (result.score.requiredTerms.missing.length > 0) {
      reasons.push(
        `missing=${result.score.requiredTerms.missing.join(', ')}`
      );
    }
    if (result.score.forbiddenTerms.hits.length > 0) {
      reasons.push(
        `forbidden=${result.score.forbiddenTerms.hits.join(', ')}`
      );
    }
    if (!result.score.scriptOk) reasons.push('wrong script');
    if (!result.score.genderParticle.ok) {
      reasons.push('gender particle mismatch');
    }
    if (!result.score.metaPhrase.ok) reasons.push('meta phrase');
    if (!result.score.finnishLeakage.ok) reasons.push('finnish leakage');
    lines.push(
      `- [${result.variantId}] ${result.caseId}: ${reasons.join('; ')}`
    );
  }
  if (failed.length > MAX_DETAIL_ROWS) {
    lines.push(
      `- …and ${failed.length - MAX_DETAIL_ROWS} more in the JSON report.`
    );
  }
}

function renderCriticalJudgeSection(lines: string[], report: RunReport): void {
  const critical = report.results.filter((r) => r.judge?.criticalError);
  if (critical.length === 0) return;
  lines.push('');
  lines.push(`## Judge critical errors (${critical.length})`);
  lines.push('');
  for (const result of critical.slice(0, MAX_DETAIL_ROWS)) {
    const judge = result.judge!;
    const issues =
      judge.issues.length > 0 ? ` (${judge.issues.join('; ')})` : '';
    lines.push(
      `- [${result.variantId}] ${result.caseId}: ${truncate(
        judge.rationale,
        120
      )}${truncate(issues, 120)}`
    );
  }
}

function renderSkippedSection(lines: string[], report: RunReport): void {
  if (report.skipped.length === 0) return;
  lines.push('');
  lines.push(`## Skipped (${report.skipped.length})`);
  lines.push('');
  for (const skipped of report.skipped) {
    lines.push(
      `- [${skipped.variantId}] ${skipped.caseId}: ${skipped.reason}`
    );
  }
}

export function renderMarkdownReport(report: RunReport): string {
  const lines: string[] = [];
  const meta = report.metadata;
  lines.push(`# Khuu Translation Eval — ${meta.tier} tier`);
  lines.push('');
  lines.push(
    `- Ran: ${meta.startedAt} → ${meta.finishedAt} (${fmtNum(
      meta.durationMs / 1000,
      1
    )}s)`
  );
  lines.push(
    `- Git: ${meta.gitSha ?? 'unknown'}${
      meta.gitDirty === true
        ? ' (dirty)'
        : meta.gitDirty === false
        ? ' (clean)'
        : ''
    }`
  );
  lines.push(
    `- Dataset: ${meta.caseCount} cases, hash ${meta.datasetHash.slice(0, 12)}`
  );
  lines.push(`- Variants: ${meta.variants.map((v) => v.id).join(', ')}`);
  lines.push(`- Repeats: ${meta.repeats}`);
  lines.push(
    `- Judge: ${
      meta.judge.enabled
        ? `${meta.judge.model} (${meta.judge.provider}, prompt ${meta.judge.promptVersion})`
        : 'disabled'
    }`
  );
  if (meta.live) {
    lines.push(
      `- Live replay: turnMode=${meta.live.turnMode}, withTts=${meta.live.withTts}, timeoutMs=${meta.live.timeoutMs}, trailingSilenceMs=${meta.live.trailingSilenceMs}`
    );
  }
  lines.push(
    `- Keys present: ${Object.entries(meta.keyPresence)
      .map(([key, present]) => `${key}=${present ? 'yes' : 'no'}`)
      .join(', ')}`
  );
  lines.push('');
  lines.push('## Aggregates');
  lines.push('');
  lines.push(
    '| Variant | Cases | Err | Pass% | Guardrail rej% | Terms% | Glossary% | chrF | Judge acc | Crit% | p50 ms | p95 ms |'
  );
  lines.push(
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|'
  );
  for (const variantId of Object.keys(report.aggregates)) {
    lines.push(aggregateRow(variantId, report.aggregates[variantId]!));
  }

  renderVariantNotes(lines, report);
  renderSliceSections(lines, report);
  renderErrorSection(lines, report);
  renderFailedChecksSection(lines, report);
  renderCriticalJudgeSection(lines, report);
  renderSkippedSection(lines, report);

  return lines.join('\n');
}

export function renderComparisonMarkdown(
  comparison: BaselineComparison
): string {
  const lines: string[] = [];
  lines.push('## Baseline comparison');
  lines.push('');
  lines.push(`- Baseline: ${comparison.baselinePath}`);
  lines.push(`- Current: ${comparison.currentReport}`);
  lines.push('');
  lines.push(
    '| Variant | Cases | Pass Δ | Guardrail Δ | chrF Δ | Judge acc Δ | Crit err Δ | p50 Δ ms |'
  );
  lines.push('|---|---:|---:|---:|---:|---:|---:|---:|');
  for (const variant of comparison.variants) {
    const d = variant.metricDeltas;
    lines.push(
      `| ${variant.variantId} | ${variant.currentCaseCount} | ${fmtSignedPct(
        d.passedRate
      )} | ${fmtSignedPct(d.guardrailRejectRate)} | ${fmtSigned(
        d.chrFMean,
        3
      )} | ${fmtSigned(d.judgeMeanAccuracy, 2)} | ${fmtSignedPct(
        d.judgeCriticalErrorRate
      )} | ${fmtSigned(d.durationP50Ms, 0)} |`
    );
  }
  for (const variant of comparison.variants) {
    lines.push('');
    lines.push(`### ${variant.variantId}`);
    lines.push('');
    if (variant.baselineCaseCount === 0) {
      lines.push('- No matching baseline variant found.');
    }
    lines.push(
      `- Regressions: ${variant.regressed.length} · Improvements: ${variant.improved.length} · Added cases: ${variant.addedCases.length} · Removed cases: ${variant.removedCases.length}`
    );
    for (const delta of variant.regressed) {
      lines.push(
        `- ❌ ${delta.caseId}: ${delta.reasons.join('; ')}`
      );
    }
    for (const delta of variant.improved) {
      lines.push(`- ✅ ${delta.caseId}: ${delta.reasons.join('; ')}`);
    }
  }
  return lines.join('\n');
}
