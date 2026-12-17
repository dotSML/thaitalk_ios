import test from 'node:test';
import assert from 'node:assert/strict';
import {
  JUDGE_RESPONSE_SCHEMA,
  buildJudgePrompt,
  judgeTranslation,
  parseJudgeResponse,
} from './judge.ts';
import { makeResolvedCase } from './testSupport.ts';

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
    model: 'gemini-4-hydrogen',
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
  assert.equal(req.model, 'gemini-4-hydrogen');
  const config = req.config as Record<string, unknown>;
  assert.equal(config.responseMimeType, 'application/json');
  assert.equal(config.temperature, 0);
  assert.equal(typeof config.systemInstruction, 'string');
  assert.ok(config.responseSchema);
  assert.equal(result.model, 'gemini-4-hydrogen');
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
    model: 'gemini-4-hydrogen',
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
