import test from 'node:test';
import assert from 'node:assert/strict';
import {
  aggregateResults,
  buildCaseOutcomes,
  compareWithBaseline,
  percentile,
  renderComparisonMarkdown,
  renderMarkdownReport,
  summarizeResults,
} from './report.ts';
import { makeCaseResult, makeResolvedCase } from './testSupport.ts';
import type { CaseResult, RunMetadata, RunReport } from './types.ts';

function makeReport(results: RunReport['results'], skipped: RunReport['skipped'] = []): RunReport {
  const metadata: RunMetadata = {
    harnessVersion: 'test',
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:00:01.000Z',
    durationMs: 1000,
    gitSha: 'abc123',
    gitDirty: false,
    tier: 'text',
    datasetDir: '/tmp/evals',
    datasetHash: 'a'.repeat(64),
    caseCount: results.length,
    variants: [
      {
        id: 'native:gemini-3.5-flash-lite',
        tier: 'text',
        kind: 'native',
        label: 'Native',
        stages: 'mt-native',
        requiresKeys: ['gemini'],
        apiModelId: 'gemini-3.5-flash-lite',
      },
    ],
    repeats: 1,
    judge: {
      enabled: true,
      model: 'judge-model',
      provider: 'gemini',
      promptVersion: 'v1',
    },
    live: null,
    flags: {},
    keyPresence: {
      gemini: true,
      soniox: false,
      anthropic: false,
      openrouter: false,
    },
  };
  return {
    metadata,
    results,
    skipped,
    aggregates: aggregateResults(results),
  };
}

test('percentile computes nearest-rank p50/p95 and handles empty input', () => {
  assert.equal(percentile([], 50), null);
  assert.equal(percentile([10], 50), 10);
  assert.equal(percentile([50, 100, 300], 50), 100);
  assert.equal(percentile([50, 100, 300], 95), 300);
  assert.equal(percentile([1, 2, 3, 4], 50), 2);
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95), 10);
});

test('summarizeResults aggregates deterministic, judge, latency, ASR, and live metrics', () => {
  const caseA = makeResolvedCase({
    id: 'case-a',
    tags: ['food', 'short'],
    references: ['สวัสดี'],
  });
  const caseB = makeResolvedCase({
    id: 'case-b',
    sourceLang: 'th',
    sourceText: 'ราคา 450 บาท',
    references: ['The price is 450 baht'],
    targetLang: 'en',
    requiredTerms: ['450'],
    tone: 'polite',
    tags: ['polite'],
  });
  const noise = makeResolvedCase({
    id: 'case-noise',
    expectedStatus: 'noop_noise',
    references: [],
    tags: ['noise'],
  });
  const results = [
    makeCaseResult({
      evalCase: caseA,
      outputText: 'สวัสดี',
      durationMs: 100,
      withJudge: true,
      judge: { accuracy: 5, criticalError: false, passed: true },
      asr: {
        referenceText: 'Hello',
        hypothesisText: 'Hello',
        normalizedExactMatch: true,
        wer: 0,
        cer: 0,
      },
      live: {
        telemetry: { e2eMs: 700, firstAudioLatencyMs: 500 },
        turnCompleteEmpty: false,
        wallClock: { endOfSpeechToCompleteMs: 710 },
      },
    }),
    makeCaseResult({
      evalCase: caseB,
      outputText: 'the price is high',
      status: 'translated',
      durationMs: 300,
      withJudge: true,
      judge: { accuracy: 3, criticalError: true, passed: false },
      asr: {
        referenceText: 'ราคา 450 บาท',
        hypothesisText: 'ราคา 450',
        normalizedExactMatch: false,
        wer: 0.2,
        cer: 0.1,
      },
      live: {
        telemetry: { e2eMs: 900, firstAudioLatencyMs: 700 },
        turnCompleteEmpty: false,
      },
    }),
    makeCaseResult({
      evalCase: noise,
      outputText: '',
      status: 'noop_noise',
      expectedStatus: 'noop_noise',
      durationMs: 50,
    }),
  ];
  const summary = summarizeResults(results);
  assert.equal(summary.caseCount, 3);
  assert.equal(summary.errorCount, 0);
  assert.ok(Math.abs(summary.passedRate - 2 / 3) < 1e-9);
  assert.equal(summary.guardrailRejectRate, 0);
  assert.equal(summary.requiredTermsRecall, 0);
  assert.equal(summary.forbiddenViolationCount, 0);
  assert.ok(Math.abs(summary.exactMatchRate - 0.5) < 1e-9);
  const expectedChrF = (1 + results[1]!.score.chrF) / 2;
  assert.ok(Math.abs(summary.chrFMean - expectedChrF) < 1e-9);
  assert.equal(summary.judgeMeanAccuracy, 4);
  assert.equal(summary.judgeCriticalErrorRate, 0.5);
  assert.equal(summary.judgePassedRate, 0.5);
  assert.equal(summary.durationP50Ms, 100);
  assert.equal(summary.durationP95Ms, 300);
  assert.equal(summary.asrWerMean, 0.1);
  assert.ok(Math.abs((summary.asrCerMean ?? 0) - 0.05) < 1e-9);
  assert.equal(summary.emptyTurnRate, 0);
  assert.equal(summary.e2eP50Ms, 700);
  assert.equal(summary.e2eP95Ms, 900);
  assert.equal(summary.firstAudioLatencyP50Ms, 500);

  const empty = summarizeResults([]);
  assert.equal(empty.caseCount, 0);
  assert.equal(empty.judgeMeanAccuracy, null);
  assert.equal(empty.durationP50Ms, null);
});

test('aggregateResults builds slices by language pair, direction, tone, and tag', () => {
  const caseA = makeResolvedCase({
    id: 'case-a',
    tags: ['food', 'short'],
    references: ['สวัสดี'],
  });
  const caseB = makeResolvedCase({
    id: 'case-b',
    sourceLang: 'th',
    sourceText: 'ขอบคุณ',
    references: ['Thank you'],
    targetLang: 'en',
    tone: 'polite',
    tags: ['polite'],
  });
  const results = [
    makeCaseResult({ evalCase: caseA, outputText: 'สวัสดี' }),
    makeCaseResult({ evalCase: caseB, outputText: 'Thank you' }),
  ];
  const aggregates = aggregateResults(results);
  const agg = aggregates['native:gemini-3.5-flash-lite']!;
  assert.equal(agg.caseCount, 2);
  assert.equal(agg.slices.languagePair['en-th']?.caseCount, 2);
  assert.equal(agg.slices.languagePair['en-th']?.passedRate, 1);
  assert.equal(agg.slices.languagePair['en-th']?.chrFMean, 1);
  assert.equal(agg.slices.direction['en-to-th']?.caseCount, 1);
  assert.equal(agg.slices.direction['th-to-en']?.caseCount, 1);
  assert.equal(agg.slices.tone['couple']?.caseCount, 1);
  assert.equal(agg.slices.tone['polite']?.caseCount, 1);
  assert.equal(agg.slices.tag['food']?.caseCount, 1);
  assert.equal(agg.slices.tag['short']?.caseCount, 1);
  assert.equal(agg.slices.tag['polite']?.caseCount, 1);
  assert.equal(agg.judgeCount, 0);
  assert.equal(agg.judgeErrorCount, 0);
  assert.equal(agg.latencySampleCount, 2);
});

test('buildCaseOutcomes aggregates repeats and error categories per case', () => {
  const caseA = makeResolvedCase({ id: 'case-a', references: ['สวัสดี'] });
  const results = [
    makeCaseResult({ evalCase: caseA, outputText: 'สวัสดี', repeatIndex: 0 }),
    makeCaseResult({
      evalCase: caseA,
      outputText: '',
      repeatIndex: 1,
      error: { category: 'timeout', message: 'timed out' },
      status: undefined,
    }),
  ];
  const outcomes = buildCaseOutcomes(results);
  const outcome = outcomes.get('case-a')!;
  assert.equal(outcome.passed, false);
  assert.equal(outcome.anyError, true);
  assert.deepEqual(outcome.errorCategories, ['timeout']);
});

test('compareWithBaseline detects improvements, regressions, and added/removed cases', () => {
  const caseA = makeResolvedCase({
    id: 'case-a',
    references: ['สวัสดีครับ'],
    tags: ['short'],
    speakerGender: 'male',
  });
  const caseB = makeResolvedCase({
    id: 'case-b',
    sourceLang: 'th',
    sourceText: 'ราคา 450 บาท',
    references: ['The price is 450 baht'],
    targetLang: 'en',
    requiredTerms: ['450'],
    tags: ['numbers'],
  });
  const caseC = makeResolvedCase({ id: 'case-c', references: ['ใหม่'] });
  const caseD = makeResolvedCase({ id: 'case-d', references: ['เก่า'] });

  const baselineResults = [
    makeCaseResult({
      evalCase: caseA,
      outputText: 'สวัสดี',
      withJudge: true,
      judge: { accuracy: 3, criticalError: true, passed: false },
    }),
    makeCaseResult({
      evalCase: caseB,
      outputText: 'The price is 450 baht',
    }),
    makeCaseResult({ evalCase: caseD, outputText: 'เก่า' }),
  ];
  const currentResults = [
    makeCaseResult({
      evalCase: caseA,
      outputText: 'สวัสดีครับ',
      withJudge: true,
      judge: { accuracy: 5, criticalError: false, passed: true },
    }),
    makeCaseResult({
      evalCase: caseB,
      outputText: 'The price is high',
    }),
    makeCaseResult({ evalCase: caseC, outputText: 'ใหม่' }),
  ];
  const baseline = makeReport(baselineResults);
  const current = makeReport(currentResults);
  const comparison = compareWithBaseline(
    current,
    baseline,
    '/tmp/baseline.json',
    '/tmp/current.json'
  );
  assert.equal(comparison.variants.length, 1);
  const variant = comparison.variants[0]!;
  assert.equal(variant.variantId, 'native:gemini-3.5-flash-lite');
  assert.equal(variant.baselineCaseCount, 3);
  assert.equal(variant.currentCaseCount, 3);
  assert.ok(variant.improved.some((d) => d.caseId === 'case-a'));
  const caseAImprovement = variant.improved.find((d) => d.caseId === 'case-a')!;
  assert.ok(caseAImprovement.reasons.some((r) => r.includes('judge accuracy')));
  assert.ok(caseAImprovement.reasons.some((r) => r.includes('chrF')));
  const caseBRegression = variant.regressed.find((d) => d.caseId === 'case-b')!;
  assert.ok(caseBRegression.reasons.some((r) => r.includes('pass -> fail')));
  assert.ok(caseBRegression.reasons.some((r) => r.includes('missing required term "450"')));
  assert.deepEqual(variant.addedCases, ['case-c']);
  assert.deepEqual(variant.removedCases, ['case-d']);
  assert.equal(typeof variant.metricDeltas.passedRate, 'number');

  const md = renderComparisonMarkdown(comparison);
  assert.match(md, /## Baseline comparison/);
  assert.match(md, /case-a/);
  assert.match(md, /Regressions: 1/);
  assert.match(md, /Improvements: 1/);
});

test('renderMarkdownReport includes aggregates, slices, errors, failed checks, critical judge errors, and skipped', () => {
  const evalCase = makeResolvedCase({
    id: 'case-x',
    references: ['สวัสดี'],
    tags: ['short'],
  });
  const results = [
    makeCaseResult({
      evalCase,
      outputText: 'สวัสดี',
      durationMs: 100,
      withJudge: true,
    }),
    makeCaseResult({
      evalCase: { ...evalCase, id: 'case-err' },
      outputText: '',
      status: undefined,
      error: { category: 'provider_error', message: 'boom' },
    }),
    makeCaseResult({
      evalCase: { ...evalCase, id: 'case-critical' },
      outputText: 'สวัสดี',
      withJudge: true,
      judge: { criticalError: true, accuracy: 2, passed: false, issues: ['bad'], rationale: 'Wrong meaning' },
    }),
    makeCaseResult({
      evalCase: { ...evalCase, id: 'case-fail', requiredTerms: ['999'] },
      outputText: 'สวัสดี',
    }),
  ];
  const report = makeReport(results, [
    { caseId: 'audio-case', variantId: 'native:gemini-3.5-flash-lite', reason: 'no audio file configured for live tier' },
  ]);
  const md = renderMarkdownReport(report);
  assert.match(md, /# Khuu Translation Eval — text tier/);
  assert.match(md, /\| Variant \| Cases \| Err \| Pass% \|/);
  assert.match(md, /native:gemini-3\.5-flash-lite/);
  assert.match(md, /### Slices/);
  assert.match(md, /\*\*language pair\*\*/);
  assert.match(md, /## Errors \(1\)/);
  assert.match(md, /case-err: \*\*provider_error\*\* — boom/);
  assert.match(md, /## Failed deterministic checks/);
  assert.match(md, /## Judge critical errors \(1\)/);
  assert.match(md, /case-critical: Wrong meaning/);
  assert.match(md, /## Skipped \(1\)/);
  assert.match(md, /audio-case/);
});

function judgeResult(
  accuracy: number,
  criticalError: boolean,
  rationale = 'ok'
): NonNullable<CaseResult['judge']> {
  return {
    model: 'judge-model',
    accuracy,
    naturalness: 5,
    toneFit: 5,
    meaningPreserved: true,
    criticalError,
    issues: [],
    rationale,
    passed: !criticalError && accuracy >= 4,
  };
}

function withScore(
  result: CaseResult,
  patch: Partial<CaseResult['score']>
): CaseResult {
  return { ...result, score: { ...result.score, ...patch } };
}

test('compareWithBaseline handles missing baseline variants and null metric deltas', () => {
  const currentCase = makeResolvedCase({ id: 'cur-only', references: ['สวัสดี'] });
  const current = makeReport([
    makeCaseResult({ evalCase: currentCase, outputText: 'สวัสดี' }),
  ]);
  const baseline = makeReport([
    makeCaseResult({
      variantId: 'other:model',
      evalCase: makeResolvedCase({ id: 'base-only', references: ['เก่า'] }),
      outputText: 'เก่า',
    }),
  ]);
  const comparison = compareWithBaseline(current, baseline, 'baseline.json', 'current.json');
  assert.equal(comparison.baselinePath, 'baseline.json');
  assert.equal(comparison.currentReport, 'current.json');
  assert.equal(comparison.variants.length, 1);
  const variant = comparison.variants[0]!;
  assert.equal(variant.variantId, 'native:gemini-3.5-flash-lite');
  assert.equal(variant.baselineCaseCount, 0);
  assert.equal(variant.currentCaseCount, 1);
  assert.deepEqual(variant.addedCases, ['cur-only']);
  assert.deepEqual(variant.removedCases, []);
  for (const key of [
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
  ]) {
    assert.equal(variant.metricDeltas[key], null, `metricDeltas.${key}`);
  }
  const md = renderComparisonMarkdown(comparison);
  assert.match(md, /No matching baseline variant found\./);
  assert.match(md, /\| native:gemini-3\.5-flash-lite \| 1 \| — \| — \|/);

  const sameVariantBase = makeReport([
    makeCaseResult({ evalCase: currentCase, outputText: 'สวัสดี' }),
  ]);
  const nullMetrics = compareWithBaseline(current, sameVariantBase, 'b', 'c');
  assert.equal(nullMetrics.variants[0]?.metricDeltas.passedRate, 0);
  assert.equal(nullMetrics.variants[0]?.metricDeltas.judgeMeanAccuracy, null);
  assert.equal(nullMetrics.variants[0]?.metricDeltas.judgeCriticalErrorRate, null);
  assert.equal(nullMetrics.variants[0]?.metricDeltas.judgePassedRate, null);
  assert.equal(nullMetrics.variants[0]?.metricDeltas.asrWerMean, null);
  assert.equal(nullMetrics.variants[0]?.metricDeltas.asrCerMean, null);
  assert.equal(nullMetrics.variants[0]?.metricDeltas.emptyTurnRate, null);
});

test('compareWithBaseline enforces chrF and judge threshold boundaries and error/term deltas', () => {
  // Explicit per-case base/current pairs are easier to express directly.
  const mk = (
    id: string,
    basePatch: Partial<CaseResult>,
    curPatch: Partial<CaseResult>
  ): { base: CaseResult; cur: CaseResult } => {
    const evalCase = makeResolvedCase({ id, references: ['สวัสดี'] });
    const baseRaw = makeCaseResult({ evalCase, outputText: 'สวัสดี' });
    const curRaw = makeCaseResult({ evalCase, outputText: 'สวัสดี' });
    return { base: { ...baseRaw, ...basePatch }, cur: { ...curRaw, ...curPatch } };
  };

  const chrfImprove = mk(
    'chrf-improve',
    withScore(makeCaseResult({ evalCase: makeResolvedCase({ id: 'chrf-improve' }), outputText: 'สวัสดี' }), { chrF: 0.5 }),
    withScore(makeCaseResult({ evalCase: makeResolvedCase({ id: 'chrf-improve' }), outputText: 'สวัสดี' }), { chrF: 0.53 })
  );
  const chrfRegress = mk(
    'chrf-regress',
    withScore(makeCaseResult({ evalCase: makeResolvedCase({ id: 'chrf-regress' }), outputText: 'สวัสดี' }), { chrF: 0.53 }),
    withScore(makeCaseResult({ evalCase: makeResolvedCase({ id: 'chrf-regress' }), outputText: 'สวัสดี' }), { chrF: 0.5 })
  );
  const chrfBelow = mk(
    'chrf-below',
    withScore(makeCaseResult({ evalCase: makeResolvedCase({ id: 'chrf-below' }), outputText: 'สวัสดี' }), { chrF: 0.5 }),
    withScore(makeCaseResult({ evalCase: makeResolvedCase({ id: 'chrf-below' }), outputText: 'สวัสดี' }), { chrF: 0.529 })
  );
  const judgeUp = mk(
    'judge-up',
    { judge: judgeResult(3, false) },
    { judge: judgeResult(4, false) }
  );
  const judgeDown = mk(
    'judge-down',
    { judge: judgeResult(3, false) },
    { judge: judgeResult(2, false) }
  );
  const judgeSmall = mk(
    'judge-small',
    { judge: judgeResult(3, false) },
    { judge: judgeResult(3.5, false) }
  );
  const critResolved = mk(
    'crit-resolved',
    { judge: judgeResult(4, true) },
    { judge: judgeResult(4, false) }
  );
  const critAdded = mk(
    'crit-added',
    { judge: judgeResult(4, false) },
    { judge: judgeResult(4, true) }
  );
  const termRestored = mk(
    'term-restored',
    {
      score: {
        ...makeCaseResult({ evalCase: makeResolvedCase(), outputText: 'สวัสดี' }).score,
        requiredTerms: { total: 1, matchedCount: 0, missing: ['A'] },
        passed: true,
      },
    },
    {
      score: {
        ...makeCaseResult({ evalCase: makeResolvedCase(), outputText: 'สวัสดี' }).score,
        requiredTerms: { total: 1, matchedCount: 1, missing: [] },
        passed: true,
      },
    }
  );
  const termMissing = mk(
    'term-missing',
    {
      score: {
        ...makeCaseResult({ evalCase: makeResolvedCase(), outputText: 'สวัสดี' }).score,
        requiredTerms: { total: 1, matchedCount: 1, missing: [] },
        passed: true,
      },
    },
    {
      score: {
        ...makeCaseResult({ evalCase: makeResolvedCase(), outputText: 'สวัสดี' }).score,
        requiredTerms: { total: 1, matchedCount: 0, missing: ['B'] },
        passed: true,
      },
    }
  );
  const errResolvedRaw = mk('err-resolved', {}, {});
  const errResolved = {
    base: {
      ...errResolvedRaw.base,
      attempt: { ...errResolvedRaw.base.attempt, error: { category: 'provider_error' as const, message: 'boom' } },
    },
    cur: errResolvedRaw.cur,
  };
  const errAddedRaw = mk('err-added', {}, {});
  const errAdded = {
    base: errAddedRaw.base,
    cur: {
      ...errAddedRaw.cur,
      attempt: { ...errAddedRaw.cur.attempt, error: { category: 'timeout' as const, message: 'late' } },
    },
  };

  const all = [
    chrfImprove,
    chrfRegress,
    chrfBelow,
    judgeUp,
    judgeDown,
    judgeSmall,
    critResolved,
    critAdded,
    termRestored,
    termMissing,
    errResolved,
    errAdded,
  ];
  const baseline = makeReport(all.map((pair) => pair.base));
  const current = makeReport(all.map((pair) => pair.cur));
  const comparison = compareWithBaseline(current, baseline, 'b.json', 'c.json');
  const variant = comparison.variants[0]!;
  const improved = new Map(variant.improved.map((delta) => [delta.caseId, delta.reasons]));
  const regressed = new Map(variant.regressed.map((delta) => [delta.caseId, delta.reasons]));

  assert.ok(improved.get('chrf-improve')?.some((reason) => reason.startsWith('chrF 0.500 -> 0.530')));
  assert.ok(regressed.get('chrf-regress')?.some((reason) => reason.startsWith('chrF 0.530 -> 0.500')));
  assert.equal(improved.has('chrf-below'), false);
  assert.equal(regressed.has('chrf-below'), false);
  assert.ok(improved.get('judge-up')?.some((reason) => reason.includes('judge accuracy 3.0 -> 4.0')));
  assert.ok(regressed.get('judge-down')?.some((reason) => reason.includes('judge accuracy 3.0 -> 2.0')));
  assert.equal(improved.has('judge-small'), false);
  assert.equal(regressed.has('judge-small'), false);
  assert.ok(improved.get('crit-resolved')?.includes('judge critical error resolved'));
  assert.ok(regressed.get('crit-added')?.includes('judge reported new critical error'));
  assert.ok(improved.get('term-restored')?.includes('required term "A" restored'));
  assert.ok(regressed.get('term-missing')?.includes('missing required term "B"'));
  assert.ok(improved.get('err-resolved')?.includes('attempt error resolved'));
  assert.ok(improved.get('err-resolved')?.includes('deterministic fail -> pass'));
  assert.ok(regressed.get('err-added')?.includes('attempt error: timeout'));
  assert.ok(
    regressed.get('err-added')?.some((reason) =>
      reason.includes('deterministic pass -> fail (error: timeout)')
    )
  );
  assert.equal(typeof variant.metricDeltas.passedRate, 'number');
  assert.equal(typeof variant.metricDeltas.errorCount, 'number');
  const md = renderComparisonMarkdown(comparison);
  assert.match(md, /- ❌ chrf-regress:/);
  assert.match(md, /- ✅ chrf-improve:/);
});

test('renderMarkdownReport omits empty sections and renders null/disabled metadata and notes', () => {
  const empty = makeReport([]);
  const emptyMd = renderMarkdownReport({
    ...empty,
    metadata: {
      ...empty.metadata,
      gitSha: null,
      gitDirty: null,
      variants: [],
      judge: { enabled: false, model: null, provider: null, promptVersion: 'v1' },
      live: { turnMode: 'auto', withTts: true, timeoutMs: 1234, trailingSilenceMs: 567 },
      keyPresence: { gemini: false, soniox: false, anthropic: false, openrouter: false },
    },
  });
  assert.match(emptyMd, /- Git: unknown\n/);
  assert.match(emptyMd, /- Judge: disabled/);
  assert.match(emptyMd, /- Live replay: turnMode=auto, withTts=true, timeoutMs=1234, trailingSilenceMs=567/);
  assert.match(emptyMd, /- Keys present: gemini=no, soniox=no, anthropic=no, openrouter=no/);
  assert.doesNotMatch(emptyMd, /## Errors/);
  assert.doesNotMatch(emptyMd, /## Failed deterministic checks/);
  assert.doesNotMatch(emptyMd, /## Judge critical errors/);
  assert.doesNotMatch(emptyMd, /## Skipped/);
  assert.doesNotMatch(emptyMd, /#### /);

  const caseA = makeResolvedCase({ id: 'notes-a', references: ['สวัสดี'] });
  const caseB = makeResolvedCase({ id: 'notes-b', references: ['สวัสดี'] });
  const r1 = {
    ...makeCaseResult({
      evalCase: caseA,
      outputText: 'สวัสดี',
      durationMs: 120,
      withJudge: true,
      judge: { accuracy: 5, criticalError: false, passed: true },
      asr: {
        referenceText: 'Hello',
        hypothesisText: 'Hello',
        normalizedExactMatch: true,
        wer: 0,
        cer: 0,
      },
      live: {
        turnMode: 'auto',
        telemetry: { e2eMs: 700, firstAudioLatencyMs: 500 },
        turnCompleteEmpty: false,
        wallClock: { endOfSpeechToCompleteMs: 710 },
      },
    }),
    judgeError: 'judge boom',
  };
  r1.attempt = { ...r1.attempt, ttftMs: 250 };
  const r2 = makeCaseResult({
    evalCase: caseB,
    outputText: '',
    error: { category: 'provider_error', message: 'fail' },
  });
  const report = makeReport([r1, r2]);
  const md = renderMarkdownReport(report);
  assert.match(md, /- Git: abc123 \(clean\)/);
  assert.match(
    md,
    /judged=1, judgeErrors=1 · errors: provider_error=1 · ttft p50=250ms · ASR WER=0\.000 CER=0\.000 · empty turns=0\.0%; e2e p50=700ms p95=700ms; firstAudio p50=500ms/
  );
});

test('renderMarkdownReport truncates >50 errors, failed checks, and critical errors with locked notes', () => {
  const results: CaseResult[] = [];
  for (let i = 0; i < 55; i++) {
    results.push(
      makeCaseResult({
        evalCase: makeResolvedCase({ id: `err-${i}`, references: ['สวัสดี'] }),
        outputText: '',
        error: {
          category: i === 0 ? 'timeout' : 'provider_error',
          message:
            i === 0
              ? `boom\nsecond line ${'x'.repeat(220)}`
              : `error message ${i}`,
        },
      })
    );
  }
  const sampleScore = makeCaseResult({
    evalCase: makeResolvedCase({ id: 'failed-template', references: ['สวัสดี'] }),
    outputText: 'สวัสดี',
  }).score;
  const failedScore: CaseResult['score'] = {
    ...sampleScore,
    guardrail: { ok: false, reason: 'meta_commentary', detail: 'meta' },
    statusMatched: false,
    requiredTerms: { total: 1, matchedCount: 0, missing: ['A'] },
    forbiddenTerms: { hits: ['B'] },
    scriptOk: false,
    genderParticle: { ok: false, expected: 'male', found: ['ค่ะ'] },
    metaPhrase: { ok: false, hits: ['tõlge:'] },
    finnishLeakage: { ok: false, hits: ['minä'] },
    passed: false,
  };
  for (let i = 0; i < 52; i++) {
    results.push({
      ...makeCaseResult({
        evalCase: makeResolvedCase({ id: `fail-${i}`, references: ['สวัสดี'] }),
        outputText: 'สวัสดี',
      }),
      score: failedScore,
    });
  }
  for (let i = 0; i < 51; i++) {
    results.push(
      makeCaseResult({
        evalCase: makeResolvedCase({ id: `crit-${i}`, references: ['สวัสดี'] }),
        outputText: 'สวัสดี',
        withJudge: true,
        judge: {
          accuracy: 2,
          criticalError: true,
          passed: false,
          issues: ['bad', 'worse'],
          rationale: `Long rationale\n${'r'.repeat(200)}`,
        },
      })
    );
  }
  const report = makeReport(results, [
    {
      caseId: 'skip-1',
      variantId: 'native:gemini-3.5-flash-lite',
      reason: 'no audio',
    },
  ]);
  const md = renderMarkdownReport(report);

  const errorsSection = md.split('## Errors (55)')[1]!.split('\n## ')[0]!;
  assert.equal(errorsSection.split('\n').filter((line) => line.startsWith('- [')).length, 50);
  assert.match(errorsSection, /- …and 5 more in the JSON report\./);
  assert.match(
    errorsSection,
    /- \[native:gemini-3\.5-flash-lite\] err-0: \*\*timeout\*\* — boom second line x+…/
  );

  const failedSection = md
    .split('## Failed deterministic checks (52)')[1]!
    .split('\n## ')[0]!;
  assert.equal(failedSection.split('\n').filter((line) => line.startsWith('- [')).length, 50);
  assert.match(failedSection, /- …and 2 more in the JSON report\./);
  assert.match(
    failedSection,
    /guardrail=meta_commentary; status mismatch; missing=A; forbidden=B; wrong script; gender particle mismatch; meta phrase; finnish leakage/
  );

  const criticalSection = md
    .split('## Judge critical errors (51)')[1]!
    .split('\n## ')[0]!;
  assert.equal(criticalSection.split('\n').filter((line) => line.startsWith('- [')).length, 50);
  assert.doesNotMatch(criticalSection, /more in the JSON report/);
  assert.match(
    criticalSection,
    /- \[native:gemini-3\.5-flash-lite\] crit-0: Long rationale r+…/
  );
  assert.match(criticalSection, /\(bad; worse\)/);
});
