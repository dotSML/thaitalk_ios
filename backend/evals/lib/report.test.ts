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
import type { RunMetadata, RunReport } from './types.ts';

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
