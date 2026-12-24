import test from 'node:test';
import assert from 'node:assert/strict';
import {
  JUDGE_RESPONSE_SCHEMA,
  buildJudgePrompt,
  judgeTranslation,
  parseJudgeResponse,
} from './judge.ts';
import { RequestTimeoutError } from '../../server/shared/utils/requestResilience.ts';
import { makeResolvedCase } from './testSupport.ts';

function validJudgePayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    accuracy: 5,
    naturalness: 4,
    toneFit: 5,
    meaningPreserved: true,
    criticalError: false,
    issues: [],
    rationale: 'Faithful and natural.',
    ...overrides,
  };
}

const VALID_JUDGE_JSON = JSON.stringify({
  accuracy: 5,
  naturalness: 4,
  toneFit: 5,
  meaningPreserved: true,
  criticalError: false,
  issues: [],
  rationale: 'Faithful and natural.',
});

test('buildJudgePrompt includes source, references, tone, profile, glossary, memory, context, and terms', () => {
  const evalCase = makeResolvedCase({
    sourceText: 'Send it on LINE.',
    references: ['ส่งมาใน LINE นะ'],
    tone: 'couple',
    partnerProfile: {
      politeParticle: 'none',
      register: 'casual',
      customGlossary: { LINE: 'LINE' },
    },
    speakerMemory: {
      vocabulary: ['Ploy'],
      corrections: [{ id: 'c1', heard: 'ตัง', meant: 'ตังค์', lang: 'th' }],
    },
    context: [
      { speaker: 'en', originalText: 'Are you free?', translatedText: 'ว่างไหม' },
    ],
    requiredTerms: ['LINE'],
    forbiddenTerms: ['โทร'],
  });
  const prompt = buildJudgePrompt(evalCase, 'ส่งมาใน LINE นะ');
  assert.match(prompt.systemInstruction, /criticalError/i);
  assert.match(prompt.userContent, /Send it on LINE\./);
  assert.match(prompt.userContent, /ส่งมาใน LINE นะ/);
  assert.match(prompt.userContent, /customGlossary="LINE" => "LINE"/);
  assert.match(prompt.userContent, /Ploy/);
  assert.match(prompt.userContent, /ตัง" -> "ตังค์/);
  assert.match(prompt.userContent, /Are you free\?/);
  assert.match(prompt.userContent, /REQUIRED TERMS.*LINE/);
  assert.match(prompt.userContent, /FORBIDDEN TERMS: โทร/);
  assert.equal(JUDGE_RESPONSE_SCHEMA.required.length, 7);
});

test('parseJudgeResponse accepts fenced JSON and rejects malformed or out-of-range payloads', () => {
  const fenced = `\`\`\`json\n${VALID_JUDGE_JSON}\n\`\`\``;
  const parsed = parseJudgeResponse(fenced);
  assert.equal(parsed.accuracy, 5);
  assert.equal(parsed.criticalError, false);
  assert.equal(parsed.issues.length, 0);

  const critical = parseJudgeResponse(
    JSON.stringify({
      accuracy: 2,
      naturalness: 4,
      toneFit: 3,
      meaningPreserved: false,
      criticalError: true,
      issues: [' wrong number ', ''],
      rationale: 'Number changed.',
    })
  );
  assert.equal(critical.criticalError, true);
  assert.deepEqual(critical.issues, ['wrong number']);

  assert.throws(() => parseJudgeResponse(''), /Empty judge response/);
  assert.throws(() => parseJudgeResponse('not json'), /not valid JSON/);
  assert.throws(
    () => parseJudgeResponse(JSON.stringify({ ...JSON.parse(VALID_JUDGE_JSON), accuracy: 6 })),
    /between 1 and 5/
  );
  const missingField = JSON.parse(VALID_JUDGE_JSON) as Record<string, unknown>;
  delete missingField.rationale;
  assert.throws(
    () => parseJudgeResponse(JSON.stringify(missingField)),
    /rationale/
  );
  assert.throws(
    () => parseJudgeResponse(JSON.stringify({ ...JSON.parse(VALID_JUDGE_JSON), issues: 'nope' })),
    /issues/
  );
});

test('judgeTranslation calls Gemini with strict JSON schema config and builds pass/fail result', async () => {
  const captured: Array<Record<string, unknown>> = [];
  const evalCase = makeResolvedCase();
  let nextText = VALID_JUDGE_JSON;
  const result = await judgeTranslation({
    evalCase,
    candidateText: 'สวัสดี',
    provider: 'gemini',
    model: 'gemini-4-helium',
    deps: {
      aiClient: {
        models: {
          generateContent: async (req: unknown) => {
            captured.push(req as Record<string, unknown>);
            return { text: nextText };
          },
        },
      },
    },
  });
  assert.equal(captured.length, 1);
  const req = captured[0]!;
  assert.equal(req.model, 'gemini-4-helium');
  const config = req.config as Record<string, unknown>;
  assert.equal(config.responseMimeType, 'application/json');
  assert.equal(config.temperature, 0);
  assert.equal(typeof config.systemInstruction, 'string');
  assert.ok(config.responseSchema);
  assert.equal(result.model, 'gemini-4-helium');
  assert.equal(result.passed, true);

  nextText = JSON.stringify({
    accuracy: 2,
    naturalness: 4,
    toneFit: 4,
    meaningPreserved: false,
    criticalError: true,
    issues: ['wrong meaning'],
    rationale: 'Changed meaning.',
  });
  const critical = await judgeTranslation({
    evalCase,
    candidateText: 'ผิด',
    provider: 'gemini',
    model: 'gemini-4-helium',
    deps: {
      aiClient: {
        models: {
          generateContent: async () => ({ text: nextText }),
        },
      },
    },
  });
  assert.equal(critical.criticalError, true);
  assert.equal(critical.passed, false);
});

test('judgeTranslation supports Anthropic stream opener injection', async () => {
  let capturedParams: Record<string, unknown> | null = null;
  const result = await judgeTranslation({
    evalCase: makeResolvedCase(),
    candidateText: 'สวัสดี',
    provider: 'anthropic',
    model: 'claude-haiku-5-5',
    deps: {
      anthropicStreamOpener: async (params) => {
        capturedParams = params as unknown as Record<string, unknown>;
        return (async function* () {
          yield '{"accuracy":4,';
          yield '"naturalness":4,"toneFit":4,"meaningPreserved":true,';
          yield '"criticalError":false,"issues":[],"rationale":"ok"}';
        })();
      },
    },
  });
  assert.equal(result.model, 'claude-haiku-5-5');
  assert.equal(result.passed, true);
  assert.ok(capturedParams);
  assert.equal((capturedParams as Record<string, unknown>).model, 'claude-haiku-5-5');
  assert.equal((capturedParams as Record<string, unknown>).maxTokens, 1024);
});

test('parseJudgeResponse trims and slices issues and rejects non-string/non-finite fields', () => {
  const manyIssues = [
    '  one  ',
    '',
    '   ',
    ...Array.from({ length: 14 }, (_, i) => `  issue ${i}  `),
  ];
  const parsed = parseJudgeResponse(
    JSON.stringify(validJudgePayload({ issues: manyIssues }))
  );
  assert.equal(parsed.issues.length, 12);
  assert.deepEqual(parsed.issues.slice(0, 3), ['one', 'issue 0', 'issue 1']);
  assert.ok(parsed.issues.every((issue) => issue === issue.trim() && issue.length > 0));

  for (const [needle, payload] of [
    ['"issues" must be an array of strings', validJudgePayload({ issues: [1] })],
    ['"issues" must be an array of strings', validJudgePayload({ issues: ['ok', null] })],
    ['"accuracy" must be a number', validJudgePayload({ accuracy: Number.NaN })],
    ['"accuracy" must be a number', validJudgePayload({ accuracy: '5' })],
    ['"accuracy" must be a number', validJudgePayload({ accuracy: undefined })],
    ['"naturalness" must be between 1 and 5', validJudgePayload({ naturalness: 0.99 })],
    ['"toneFit" must be between 1 and 5', validJudgePayload({ toneFit: 5.01 })],
    ['"meaningPreserved" must be a boolean', validJudgePayload({ meaningPreserved: 'true' })],
    ['"criticalError" must be a boolean', validJudgePayload({ criticalError: 1 })],
    ['"rationale" must be a string', validJudgePayload({ rationale: null })],
  ] as const) {
    assert.throws(() => parseJudgeResponse(JSON.stringify(payload)), (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.ok(err.message.includes(needle), `${err.message} should include ${needle}`);
      return true;
    });
  }
});

test('judgeTranslation rejects Anthropic streams over 32k chars and enforces pass threshold', async () => {
  await assert.rejects(
    () =>
      judgeTranslation({
        evalCase: makeResolvedCase(),
        candidateText: 'สวัสดี',
        provider: 'anthropic',
        model: 'claude-haiku-5-5',
        deps: {
          anthropicStreamOpener: async () =>
            (async function* () {
              yield 'a'.repeat(32_001);
            })(),
        },
      }),
    /Judge response exceeded maximum length/
  );

  const evalCase = makeResolvedCase();
  let payload = validJudgePayload({ accuracy: 3, criticalError: false });
  const pass = await judgeTranslation({
    evalCase,
    candidateText: 'สวัสดี',
    provider: 'gemini',
    model: 'gemini-4-helium',
    deps: {
      aiClient: {
        models: {
          generateContent: async () => ({ text: JSON.stringify(payload) }),
        },
      },
    },
  });
  assert.equal(pass.passed, false);
  assert.equal(pass.accuracy, 3);

  payload = validJudgePayload({ accuracy: 4, criticalError: false });
  const threshold = await judgeTranslation({
    evalCase,
    candidateText: 'สวัสดี',
    provider: 'gemini',
    model: 'gemini-4-helium',
    deps: {
      aiClient: {
        models: {
          generateContent: async () => ({ text: JSON.stringify(payload) }),
        },
      },
    },
  });
  assert.equal(threshold.passed, true);

  payload = validJudgePayload({ accuracy: 5, criticalError: true });
  const critical = await judgeTranslation({
    evalCase,
    candidateText: 'สวัสดี',
    provider: 'gemini',
    model: 'gemini-4-helium',
    deps: {
      aiClient: {
        models: {
          generateContent: async () => ({ text: JSON.stringify(payload) }),
        },
      },
    },
  });
  assert.equal(critical.passed, false);
});

test('judgeTranslation propagates timeout for both providers and external abort signals', async () => {
  let anthropicSignal: AbortSignal | undefined;
  await assert.rejects(
    () =>
      judgeTranslation({
        evalCase: makeResolvedCase(),
        candidateText: 'สวัสดี',
        provider: 'anthropic',
        model: 'claude-timeout',
        timeoutMs: 25,
        deps: {
          anthropicStreamOpener: async (params) => {
            anthropicSignal = params.signal;
            const fallback = params.signal;
            return {
              [Symbol.asyncIterator]() {
                return {
                  next: () =>
                    new Promise<IteratorResult<string>>((_resolve, reject) => {
                      fallback?.addEventListener(
                        'abort',
                        () => reject(fallback.reason ?? new Error('aborted')),
                        { once: true }
                      );
                    }),
                };
              },
            } as AsyncIterable<string>;
          },
        },
      }),
    (err: unknown) =>
      err instanceof RequestTimeoutError &&
      err.timeoutMs === 25 &&
      /Judge request \(claude-timeout\) timed out\./.test(err.message)
  );
  assert.equal(anthropicSignal?.aborted, true);

  let geminiSignal: AbortSignal | undefined;
  await assert.rejects(
    () =>
      judgeTranslation({
        evalCase: makeResolvedCase(),
        candidateText: 'สวัสดี',
        provider: 'gemini',
        model: 'gemini-timeout',
        timeoutMs: 25,
        deps: {
          aiClient: {
            models: {
              generateContent: (req: unknown) => {
                const config = (req as { config?: { abortSignal?: AbortSignal } }).config;
                geminiSignal = config?.abortSignal;
                return new Promise<{ text?: string }>((_resolve, reject) => {
                  config?.abortSignal?.addEventListener(
                    'abort',
                    () => reject(config.abortSignal?.reason ?? new Error('aborted')),
                    { once: true }
                  );
                });
              },
            },
          },
        },
      }),
    (err: unknown) =>
      err instanceof RequestTimeoutError &&
      /Judge request \(gemini-timeout\) timed out\./.test(err.message)
  );
  assert.equal(geminiSignal?.aborted, true);

  const controller = new AbortController();
  const reason = new Error('judge cancelled');
  let externalSignal: AbortSignal | undefined;
  await assert.rejects(
    () =>
      judgeTranslation({
        evalCase: makeResolvedCase(),
        candidateText: 'สวัสดี',
        provider: 'anthropic',
        model: 'claude-abort',
        timeoutMs: 1000,
        signal: controller.signal,
        deps: {
          anthropicStreamOpener: async (params) => {
            externalSignal = params.signal;
            const streamSignal = params.signal;
            setTimeout(() => controller.abort(reason), 10);
            return {
              [Symbol.asyncIterator]() {
                return {
                  next: () =>
                    new Promise<IteratorResult<string>>((_resolve, reject) => {
                      streamSignal?.addEventListener(
                        'abort',
                        () => reject(streamSignal.reason ?? new Error('aborted')),
                        { once: true }
                      );
                    }),
                };
              },
            } as AsyncIterable<string>;
          },
        },
      }),
    (err: unknown) => err === reason
  );
  assert.equal(externalSignal?.aborted, true);

  const preAborted = new AbortController();
  preAborted.abort('already stopped');
  await assert.rejects(
    () =>
      judgeTranslation({
        evalCase: makeResolvedCase(),
        candidateText: 'สวัสดี',
        provider: 'anthropic',
        model: 'claude-pre-abort',
        timeoutMs: 1000,
        signal: preAborted.signal,
        deps: {
          anthropicStreamOpener: async () => ({
            [Symbol.asyncIterator]() {
              return {
                next: () => new Promise<IteratorResult<string>>(() => {}),
              };
            },
          }) as AsyncIterable<string>,
        },
      }),
    (err: unknown) =>
      err instanceof Error &&
      err.name === 'AbortError' &&
      err.message === 'already stopped'
  );
});
