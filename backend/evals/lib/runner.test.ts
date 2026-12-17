import test from 'node:test';
import assert from 'node:assert/strict';
import {
  runEvaluations,
  type JudgeRunConfig,
} from './runner.ts';
import { resolveVariantSelection } from './adapters/index.ts';
import { makeResolvedCase } from './testSupport.ts';

test('runEvaluations text tier runs repeats with mock client and judge', async () => {
  const variants = resolveVariantSelection('text', ['native']).variants;
  const cases = [
    makeResolvedCase({ id: 'c1', references: ['สวัสดี'] }),
    makeResolvedCase({ id: 'c2', references: ['สวัสดี'] }),
  ];
  const modelCalls: string[] = [];
  const progress: string[] = [];
  const textDeps = {
    aiClient: {
      models: {
        generateContent: async (req: unknown) => {
          const r = req as { model: string };
          modelCalls.push(r.model);
          return {
            text: JSON.stringify({
              status: 'translated',
              source_lang: 'en',
              target_lang: 'th',
              translation: 'สวัสดี',
            }),
          };
        },
        generateContentStream: async () => {
          throw new Error('not used in native variant');
        },
      },
    },
  };
  const judgeConfig: JudgeRunConfig = {
    provider: 'gemini',
    model: 'judge-model',
    aiClient: {
      models: {
        generateContent: async () => ({
          text: JSON.stringify({
            accuracy: 5,
            naturalness: 5,
            toneFit: 5,
            meaningPreserved: true,
            criticalError: false,
            issues: [],
            rationale: 'ok',
          }),
        }),
      },
    },
  };
  const output = await runEvaluations({
    tier: 'text',
    variants,
    cases,
    datasetDir: '/tmp/none',
    repeats: 2,
    judge: judgeConfig,
    textDeps,
    progress: (message) => progress.push(message),
  });
  assert.equal(output.results.length, 4);
  assert.equal(output.skipped.length, 0);
  assert.equal(modelCalls.length, 4);
  for (const result of output.results) {
    assert.equal(result.tier, 'text');
    assert.equal(result.variantId, 'native:gemini-3.5-flash-lite');
    assert.equal(result.score.passed, true);
    assert.equal(result.judge?.passed, true);
    assert.equal(result.judge?.model, 'judge-model');
    assert.equal(result.attempt.error, undefined);
  }
  const c1Repeats = output.results
    .filter((r) => r.caseId === 'c1')
    .map((r) => r.repeatIndex)
    .sort((a, b) => a - b);
  assert.deepEqual(c1Repeats, [0, 1]);
  assert.equal(progress.length, 4);
});

test('runEvaluations records judge errors without failing the case and skips judge when output is empty', async () => {
  const variants = resolveVariantSelection('text', ['native']).variants;
  const cases = [makeResolvedCase({ id: 'c1', references: ['สวัสดี'] })];
  const output = await runEvaluations({
    tier: 'text',
    variants,
    cases,
    datasetDir: '/tmp/none',
    repeats: 1,
    judge: {
      provider: 'gemini',
      model: 'judge-model',
      aiClient: {
        models: {
          generateContent: async () => ({ text: 'not json' }),
        },
      },
    },
    textDeps: {
      aiClient: {
        models: {
          generateContent: async () => ({
            text: JSON.stringify({
              status: 'translated',
              source_lang: 'en',
              target_lang: 'th',
              translation: 'สวัสดี',
            }),
          }),
          generateContentStream: async () => {
            throw new Error('unused');
          },
        },
      },
    },
  });
  assert.equal(output.results.length, 1);
  assert.equal(output.results[0]!.judge, undefined);
  assert.match(output.results[0]!.judgeError ?? '', /not valid JSON/);

  const failing = await runEvaluations({
    tier: 'text',
    variants,
    cases,
    datasetDir: '/tmp/none',
    repeats: 1,
    judge: {
      provider: 'gemini',
      model: 'judge-model',
      aiClient: {
        models: {
          generateContent: async () => ({ text: '{}' }),
        },
      },
    },
    textDeps: {
      aiClient: {
        models: {
          generateContent: async () => {
            throw new Error('401 permission denied');
          },
          generateContentStream: async () => {
            throw new Error('unused');
          },
        },
      },
    },
  });
  assert.equal(failing.results[0]!.attempt.error?.category, 'config');
  assert.equal(failing.results[0]!.judge, undefined);
  assert.equal(failing.results[0]!.judgeError, undefined);
});

test('runEvaluations failFast aborts on the first attempt error', async () => {
  const variants = resolveVariantSelection('text', ['native']).variants;
  await assert.rejects(
    runEvaluations({
      tier: 'text',
      variants,
      cases: [makeResolvedCase({ id: 'c1' })],
      datasetDir: '/tmp/none',
      repeats: 1,
      failFast: true,
      textDeps: {
        aiClient: {
          models: {
            generateContent: async () => {
              throw new Error('timeout boom');
            },
            generateContentStream: async () => {
              throw new Error('unused');
            },
          },
        },
      },
    }),
    /Fail-fast:/
  );
});

test('runEvaluations live tier skips cases without audio before touching runtime', async () => {
  const variants = resolveVariantSelection('live', ['soniox_gemini_polish']).variants;
  const cases = [
    makeResolvedCase({ id: 'n1' }),
    makeResolvedCase({ id: 'n2' }),
  ];
  const output = await runEvaluations({
    tier: 'live',
    variants,
    cases,
    datasetDir: '/tmp/none',
    repeats: 1,
    live: {
      runtime: { baseWsUrl: 'ws://127.0.0.1:1', close: async () => {} },
    },
  });
  assert.equal(output.results.length, 0);
  assert.equal(output.skipped.length, 2);
  assert.ok(output.skipped.every((s) => s.reason.includes('no audio file configured')));
});
