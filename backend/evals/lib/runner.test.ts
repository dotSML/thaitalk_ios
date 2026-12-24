import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { AddressInfo } from 'net';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  runEvaluations,
  type JudgeRunConfig,
} from './runner.ts';
import { parseTextVariant } from './adapters/textAdapters.ts';
import { resolveVariantSelection } from './adapters/index.ts';
import { buildTestWav, makeResolvedCase } from './testSupport.ts';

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

test('runEvaluations with concurrency > 1 runs parallel work while preserving task order', async () => {
  const variants = resolveVariantSelection('text', ['native']).variants;
  const cases = ['c1', 'c2', 'c3', 'c4'].map((id, index) =>
    makeResolvedCase({
      id,
      sourceText: `Hello ${index}`,
      references: ['สวัสดี'],
    })
  );
  let active = 0;
  let maxActive = 0;
  let calls = 0;
  const textDeps = {
    aiClient: {
      models: {
        generateContent: async (req: unknown) => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          calls += 1;
          const rawContents = (req as { contents?: unknown }).contents;
          const contents = typeof rawContents === 'string' ? rawContents : '';
          const match = /Hello (\d)/.exec(contents);
          const marker = match?.[1] ?? '?';
          await new Promise<void>((resolve) => setTimeout(resolve, 15));
          active -= 1;
          return {
            text: JSON.stringify({
              status: 'translated',
              source_lang: 'en',
              target_lang: 'th',
              translation: `สวัสดี ${marker}`,
            }),
          };
        },
        generateContentStream: async () => {
          throw new Error('unused');
        },
      },
    },
  };
  const output = await runEvaluations({
    tier: 'text',
    variants,
    cases,
    datasetDir: '/tmp/none',
    repeats: 1,
    concurrency: 2,
    textDeps,
  });
  assert.equal(calls, 4);
  assert.equal(maxActive, 2);
  assert.deepEqual(
    output.results.map((result) => result.caseId),
    ['c1', 'c2', 'c3', 'c4']
  );
  assert.ok(output.results.every((result) => result.attempt.error === undefined));
});

test('runEvaluations reports config error for non-text variant in text tier and throws on missing live runtime', async () => {
  const liveVariants = resolveVariantSelection('live', ['soniox_gemini_polish']).variants;
  const textResult = await runEvaluations({
    tier: 'text',
    variants: liveVariants,
    cases: [makeResolvedCase({ id: 'non-text' })],
    datasetDir: '/tmp/none',
    repeats: 1,
  });
  assert.equal(textResult.results.length, 1);
  assert.equal(textResult.results[0]?.attempt.error?.category, 'config');
  assert.match(
    textResult.results[0]?.attempt.error?.message ?? '',
    /is not a text variant/
  );

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khuu-runner-live-missing-'));
  try {
    fs.mkdirSync(path.join(dir, 'audio'));
    fs.writeFileSync(path.join(dir, 'audio', 'test.wav'), buildTestWav({ samples: 320 }));
    await assert.rejects(
      runEvaluations({
        tier: 'live',
        variants: liveVariants,
        cases: [makeResolvedCase({ id: 'live-1', audio: 'audio/test.wav' })],
        datasetDir: dir,
        repeats: 1,
      }),
      /Live tier requires options\.live\.runtime\./
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runEvaluations skips judge for noop, empty, and guardrail-rejected text outputs', async () => {
  let judgeCalls = 0;
  const judgeConfig: JudgeRunConfig = {
    provider: 'gemini',
    model: 'judge-model',
    aiClient: {
      models: {
        generateContent: async () => {
          judgeCalls += 1;
          return {
            text: JSON.stringify({
              accuracy: 5,
              naturalness: 5,
              toneFit: 5,
              meaningPreserved: true,
              criticalError: false,
              issues: [],
              rationale: 'ok',
            }),
          };
        },
      },
    },
  };
  const nativeVariants = resolveVariantSelection('text', ['native']).variants;
  const caseOutputs: string[] = [];

  const noop = await runEvaluations({
    tier: 'text',
    variants: nativeVariants,
    cases: [
      makeResolvedCase({
        id: 'noop-case',
        expectedStatus: 'noop_noise',
        references: [],
      }),
    ],
    datasetDir: '/tmp/none',
    repeats: 1,
    judge: judgeConfig,
    textDeps: {
      aiClient: {
        models: {
          generateContent: async () => {
            caseOutputs.push('noop');
            return {
              text: JSON.stringify({
                status: 'translated',
                source_lang: 'en',
                target_lang: 'th',
                translation: 'สวัสดีครับ',
              }),
            };
          },
          generateContentStream: async () => {
            throw new Error('unused');
          },
        },
      },
    },
  });
  assert.equal(noop.results[0]?.attempt.outputText, 'สวัสดีครับ');
  assert.equal(noop.results[0]?.judge, undefined);

  const llmVariant = parseTextVariant('llm-tts:gemini-4-helium').variant!;
  const empty = await runEvaluations({
    tier: 'text',
    variants: [{ info: llmVariant.info, text: llmVariant }],
    cases: [makeResolvedCase({ id: 'empty-case' })],
    datasetDir: '/tmp/none',
    repeats: 1,
    judge: judgeConfig,
    textDeps: {
      aiClient: {
        models: {
          generateContent: async () => {
            throw new Error('unused');
          },
          generateContentStream: async () =>
            (async function* () {
              // produce no deltas
            })(),
        },
      },
    },
  });
  assert.equal(empty.results[0]?.attempt.outputText, '');
  assert.equal(empty.results[0]?.judge, undefined);

  const guardrail = await runEvaluations({
    tier: 'text',
    variants: nativeVariants,
    cases: [
      makeResolvedCase({
        id: 'guardrail-case',
        sourceLang: 'th',
        sourceText: 'สวัสดี',
        targetLang: 'en',
        references: ['Hello'],
      }),
    ],
    datasetDir: '/tmp/none',
    repeats: 1,
    judge: judgeConfig,
    textDeps: {
      aiClient: {
        models: {
          generateContent: async () => {
            caseOutputs.push('guardrail');
            return {
              text: JSON.stringify({
                status: 'translated',
                source_lang: 'th',
                target_lang: 'en',
                translation: 'Here is the translation: Hello',
              }),
            };
          },
          generateContentStream: async () => {
            throw new Error('unused');
          },
        },
      },
    },
  });
  assert.equal(guardrail.results[0]?.attempt.error?.category, 'guardrail');
  assert.equal(guardrail.results[0]?.judge, undefined);
  assert.equal(judgeCalls, 0);
  // Guardrail failures are retried once with clean zero-history context.
  assert.deepEqual(caseOutputs, ['noop', 'guardrail', 'guardrail']);
});

test('runEvaluations failFast aborts after partial progress on the first attempt error', async () => {
  const variants = resolveVariantSelection('text', ['native']).variants;
  const progress: string[] = [];
  let calls = 0;
  await assert.rejects(
    runEvaluations({
      tier: 'text',
      variants,
      cases: [
        makeResolvedCase({ id: 'c1' }),
        makeResolvedCase({ id: 'c2' }),
        makeResolvedCase({ id: 'c3' }),
      ],
      datasetDir: '/tmp/none',
      repeats: 1,
      failFast: true,
      progress: (message) => progress.push(message),
      textDeps: {
        aiClient: {
          models: {
            generateContent: async () => {
              calls += 1;
              if (calls === 1) {
                return {
                  text: JSON.stringify({
                    status: 'translated',
                    source_lang: 'en',
                    target_lang: 'th',
                    translation: 'สวัสดี',
                  }),
                };
              }
              throw new Error('timeout failure');
            },
            generateContentStream: async () => {
              throw new Error('unused');
            },
          },
        },
      },
    }),
    /Fail-fast: native:gemini-3\.5-flash-lite c2 failed with timeout: timeout failure/
  );
  assert.equal(progress.length, 2);
  assert.match(progress[0] ?? '', /\[1\/3\].* c1/);
  assert.match(progress[1] ?? '', /\[2\/3\].* c2 — error:timeout/);
  assert.equal(calls, 3);
});

function parseWsFrame(raw: unknown): Record<string, unknown> {
  const text = Buffer.isBuffer(raw)
    ? raw.toString('utf8')
    : Array.isArray(raw)
    ? Buffer.concat(raw as Buffer[]).toString('utf8')
    : raw instanceof ArrayBuffer
    ? Buffer.from(raw).toString('utf8')
    : String(raw);
  return JSON.parse(text) as Record<string, unknown>;
}

test('runEvaluations live tier drives a scripted local WebSocket and computes ASR score', async () => {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((resolve, reject) => {
    wss.once('listening', () => resolve());
    wss.once('error', reject);
  });
  const address = wss.address() as AddressInfo;
  wss.on('connection', (ws: WebSocket) => {
    ws.on('message', (raw) => {
      const frame = parseWsFrame(raw);
      if (frame.type === 'sessionInit') {
        ws.send(JSON.stringify({ type: 'ready' }));
        return;
      }
      if (frame.type === 'activityEnd') {
        ws.send(
          JSON.stringify({
            type: 'inputTranscript',
            turnId: 1,
            text: 'Hello',
          })
        );
        ws.send(
          JSON.stringify({
            type: 'outputTranscript',
            turnId: 1,
            text: 'สวัสดี',
          })
        );
        ws.send(
          JSON.stringify({
            type: 'audio',
            turnId: 1,
            audio: 'AAAA',
          })
        );
        ws.send(
          JSON.stringify({
            type: 'turnComplete',
            turnId: 1,
            sourceLang: 'en',
            targetLang: 'th',
            telemetry: {
              turnId: 1,
              mtModel: 'soniox_gemini_polish',
              mtTtftMs: 120,
              e2eMs: 300,
              mtUsedFallback: false,
            },
          })
        );
      }
    });
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khuu-runner-live-'));
  try {
    fs.mkdirSync(path.join(dir, 'audio'));
    fs.writeFileSync(path.join(dir, 'audio', 'test.wav'), buildTestWav({ samples: 320 }));
    const variants = resolveVariantSelection('live', ['soniox_gemini_polish']).variants;
    const output = await runEvaluations({
      tier: 'live',
      variants,
      cases: [
        makeResolvedCase({
          id: 'live-case',
          sourceText: 'Hello',
          references: ['สวัสดี'],
          audio: 'audio/test.wav',
        }),
      ],
      datasetDir: dir,
      repeats: 1,
      live: {
        runtime: {
          baseWsUrl: `ws://127.0.0.1:${address.port}`,
          close: async () => {},
        },
        options: {
          turnMode: 'manual',
          withTts: false,
          timeoutMs: 1000,
          readyTimeoutMs: 500,
          chunkIntervalMs: 5,
          trailingSilenceMs: 10,
        },
      },
    });
    assert.equal(output.results.length, 1);
    assert.equal(output.skipped.length, 0);
    const result = output.results[0]!;
    assert.equal(result.attempt.error, undefined);
    assert.equal(result.attempt.outputText, 'สวัสดี');
    assert.equal(result.attempt.status, 'translated');
    assert.equal(result.attempt.modelUsed, 'soniox_gemini_polish');
    assert.equal(result.attempt.ttftMs, 120);
    assert.equal(result.live?.inputTranscript, 'Hello');
    assert.equal(result.live?.turnMode, 'manual');
    assert.equal(result.asr?.normalizedExactMatch, true);
    assert.equal(result.asr?.wer, 0);
    assert.equal(result.asr?.cer, 0);
  } finally {
    for (const client of wss.clients) {
      try {
        client.terminate();
      } catch {
        // ignore
      }
    }
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function runEvalCli(args: string[], envOverrides: Record<string, string | undefined> = {}) {
  const evalsDir = path.resolve(import.meta.dirname, '..');
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const [key, value] of Object.entries(envOverrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return spawnSync(
    process.execPath,
    ['--import', 'tsx', path.join(evalsDir, 'run.ts'), ...args],
    {
      cwd: path.resolve(evalsDir, '..'),
      env,
      encoding: 'utf8',
      timeout: 30_000,
    }
  );
}

const RUN_EVALS_DIR = path.resolve(import.meta.dirname, '..');
const RUN_WITH_KEYS = {
  GEMINI_API_KEY: 'test-key',
  ANTHROPIC_API_KEY: undefined,
  OPENROUTER_API_KEY: undefined,
  SONIOX_API_KEY: undefined,
  KHUU_EVAL_DATA_DIR: undefined,
};
const RUN_NO_KEYS = {
  GEMINI_API_KEY: undefined,
  ANTHROPIC_API_KEY: undefined,
  OPENROUTER_API_KEY: undefined,
  SONIOX_API_KEY: undefined,
  KHUU_EVAL_DATA_DIR: undefined,
};

test('run.ts supports help and variant listing for text and live tiers', () => {
  const help = runEvalCli(['--help'], RUN_NO_KEYS);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /Khuu translation eval harness/);
  assert.match(help.stdout, /--tier text\|live/);

  const shortHelp = runEvalCli(['-h'], RUN_NO_KEYS);
  assert.equal(shortHelp.status, 0);
  assert.match(shortHelp.stdout, /Usage:/);

  const textList = runEvalCli(['--list-variants', '--tier', 'text'], RUN_NO_KEYS);
  assert.equal(textList.status, 0, textList.stderr);
  assert.match(textList.stdout, /Available text variants/);
  assert.match(textList.stdout, /native:gemini-3\.5-flash-lite/);
  assert.match(textList.stdout, /llm-tts:claude-haiku-5-5/);
  assert.match(textList.stdout, /Aliases: `default`/);

  const liveList = runEvalCli(['--list-variants', '--tier', 'live'], RUN_NO_KEYS);
  assert.equal(liveList.status, 0, liveList.stderr);
  assert.match(liveList.stdout, /Available live variants/);
  assert.match(liveList.stdout, /soniox_gemini_polish/);
  assert.match(liveList.stdout, /apple_offline is device-only/);
});

test('run.ts validates tier, positionals, flags, numeric bounds, and turn mode', () => {
  const badTier = runEvalCli(['--tier', 'nope'], RUN_NO_KEYS);
  assert.equal(badTier.status, 1);
  assert.match(badTier.stderr, /--tier must be "text" or "live" \(got "nope"\)/);

  const positional = runEvalCli(['extra'], RUN_NO_KEYS);
  assert.equal(positional.status, 1);
  assert.match(positional.stderr, /unexpected positional arguments: extra/);

  const unknown = runEvalCli(['--bogus'], RUN_NO_KEYS);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /error: unknown flag --bogus/);

  const numeric = runEvalCli(
    ['--dataset', RUN_EVALS_DIR, '--repeats', '0', '--concurrency', '17'],
    RUN_NO_KEYS
  );
  assert.equal(numeric.status, 1);
  assert.match(numeric.stderr, /--repeats must be between 1 and 10 \(got "0"\)/);
  assert.match(numeric.stderr, /--concurrency must be between 1 and 16 \(got "17"\)/);

  const turnMode = runEvalCli(
    ['--dataset', RUN_EVALS_DIR, '--turn-mode', 'sideways'],
    RUN_NO_KEYS
  );
  assert.equal(turnMode.status, 1);
  assert.match(turnMode.stderr, /--turn-mode must be "manual" or "auto" \(got "sideways"\)/);
});

test('run.ts validates judge provider keys, variant selection, filtering, and baseline requirements', () => {
  const badJudgeProvider = runEvalCli(
    ['--judge-provider', 'chicken'],
    RUN_NO_KEYS
  );
  assert.equal(badJudgeProvider.status, 1);
  assert.match(badJudgeProvider.stderr, /--judge-provider must be "gemini" or "anthropic"/);

  const missingJudgeKey = runEvalCli(['--judge'], RUN_NO_KEYS);
  assert.equal(missingJudgeKey.status, 1);
  assert.match(
    missingJudgeKey.stderr,
    /judge provider "gemini" requires GEMINI_API_KEY/
  );

  const missingAnthropicKey = runEvalCli(
    ['--judge-model', 'claude-haiku-5-5', '--judge-provider', 'anthropic'],
    RUN_NO_KEYS
  );
  assert.equal(missingAnthropicKey.status, 1);
  assert.match(
    missingAnthropicKey.stderr,
    /judge provider "anthropic" requires ANTHROPIC_API_KEY/
  );

  const missingVariantKey = runEvalCli(
    ['--dataset', RUN_EVALS_DIR, '--limit', '1'],
    RUN_NO_KEYS
  );
  assert.equal(missingVariantKey.status, 1);
  assert.match(missingVariantKey.stderr, /missing API key\(s\): gemini \(GEMINI_API_KEY\)/);

  const badVariant = runEvalCli(['--variants', 'nope'], RUN_NO_KEYS);
  assert.equal(badVariant.status, 1);
  assert.match(badVariant.stderr, /unknown text variant "nope"/);
  assert.match(badVariant.stderr, /Run with --list-variants --tier text/);

  const noMatch = runEvalCli(
    ['--dataset', RUN_EVALS_DIR, '--filter-id', 'zzzz-not-a-case'],
    RUN_WITH_KEYS
  );
  assert.equal(noMatch.status, 1);
  assert.match(noMatch.stderr, /no cases matched the selected filters/);

  const missingBaseline = runEvalCli(
    [
      '--dataset',
      RUN_EVALS_DIR,
      '--limit',
      '1',
      '--baseline',
      '/tmp/khuu-baseline-does-not-exist.json',
    ],
    RUN_WITH_KEYS
  );
  assert.equal(missingBaseline.status, 1);
  assert.match(missingBaseline.stderr, /baseline report not found:/);

  const failOnRegressionNoBaseline = runEvalCli(
    ['--dataset', RUN_EVALS_DIR, '--limit', '1', '--fail-on-regression'],
    RUN_WITH_KEYS
  );
  assert.equal(failOnRegressionNoBaseline.status, 1);
  assert.match(
    failOnRegressionNoBaseline.stderr,
    /--fail-on-regression requires --baseline <file\.json>\./
  );
});
