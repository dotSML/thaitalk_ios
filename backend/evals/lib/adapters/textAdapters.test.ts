import test from 'node:test';
import assert from 'node:assert/strict';
import { ThinkingLevel } from '@google/genai';
import {
  parseTextVariant,
  runTextVariant,
  type TextAdapterDeps,
  type TextVariantSpec,
} from './textAdapters.ts';
import { resolveVariantSelection } from './index.ts';
import { makeResolvedCase } from '../testSupport.ts';
import { buildLiveLlmTurnPrompts } from '../../../server/liveTranslators/liveTurnPrompts.ts';

function translationJson(translation: string): string {
  return JSON.stringify({
    status: 'translated',
    source_lang: 'en',
    target_lang: 'th',
    translation,
  });
}

function requestSystemInstruction(
  calls: Array<Record<string, unknown>>
): string {
  const request = calls[0];
  if (!request) throw new Error('expected a captured request');
  const config = request.config as Record<string, unknown>;
  return String(config.systemInstruction);
}

function assertPromptIncludesAll(
  prompt: string,
  terms: readonly string[],
  label: string
): void {
  for (const term of terms) {
    assert.ok(prompt.includes(term), `${label} missing ${term}`);
  }
}

function makeMockClient(options?: {
  translation?: string;
  streamDeltas?: string[];
}) {
  const generateContentCalls: Array<Record<string, unknown>> = [];
  const streamCalls: Array<Record<string, unknown>> = [];
  const translation = options?.translation ?? 'สวัสดีครับ';
  const deltas = options?.streamDeltas ?? ['สวัสดี', 'ครับ'];
  const client = {
    models: {
      generateContent: async (req: unknown) => {
        generateContentCalls.push(req as Record<string, unknown>);
        return { text: translationJson(translation) };
      },
      generateContentStream: async (req: unknown) => {
        streamCalls.push(req as Record<string, unknown>);
        return (async function* () {
          for (const delta of deltas) {
            yield { text: delta };
          }
        })();
      },
    },
  };
  const deps: TextAdapterDeps = { aiClient: client };
  return { client, deps, generateContentCalls, streamCalls };
}

test('parseTextVariant canonicalizes ids and rejects audio-only/unknown models', () => {
  const native = parseTextVariant('native');
  assert.equal(native.variant?.info.id, 'native:gemini-3.5-flash-lite');
  assert.deepEqual(native.variant?.info.requiresKeys, ['gemini']);

  const polish = parseTextVariant('polish:my-model');
  assert.equal(polish.variant?.info.id, 'polish:my-model');
  assert.equal(polish.variant?.apiModelId, 'my-model');

  const claude = parseTextVariant('llm-tts:claude-haiku-5-5');
  assert.equal(claude.variant?.info.id, 'llm-tts:claude-haiku-5-5');
  assert.deepEqual(claude.variant?.info.requiresKeys, ['anthropic']);

  const luna = parseTextVariant('llm-tts:gpt-6-luna-fast');
  assert.equal(luna.variant?.info.id, 'llm-tts:gpt-6-luna-fast');
  assert.deepEqual(luna.variant?.info.requiresKeys, ['openrouter']);
  assert.equal(luna.variant?.apiModelId, 'openai/gpt-6-luna');

  const audioOnly = parseTextVariant('llm-tts:soniox_sts_v6');
  assert.match(audioOnly.error ?? '', /--tier live/);
  const streamOnly = parseTextVariant('soniox_gemini_polish');
  assert.match(streamOnly.error ?? '', /--tier live/);
  const apple = parseTextVariant('apple_offline');
  assert.match(apple.error ?? '', /device-only/);
  const unknown = parseTextVariant('nonsense');
  assert.match(unknown.error ?? '', /unknown text variant/);
});

test('resolveVariantSelection expands default/all, deduplicates, and reports invalid variants', () => {
  const textDefault = resolveVariantSelection('text', ['default']);
  assert.deepEqual(textDefault.errors, []);
  assert.deepEqual(
    textDefault.variants.map((v) => v.info.id),
    ['polish:gemini-3.5-flash-lite', 'native:gemini-3.5-flash-lite', 'llm-tts:gemini-4-helium']
  );
  const textAll = resolveVariantSelection('text', ['all', 'native']);
  assert.equal(textAll.errors.length, 0);
  const ids = textAll.variants.map((v) => v.info.id);
  assert.ok(ids.includes('llm-tts:gemini-4-neon'));
  assert.ok(ids.includes('llm-tts:claude-haiku-5-5'));
  assert.ok(ids.includes('llm-tts:gpt-6-luna-fast'));
  assert.equal(new Set(ids).size, ids.length);

  const liveDefault = resolveVariantSelection('live', ['default']);
  assert.deepEqual(liveDefault.errors, []);
  assert.equal(liveDefault.variants[0]?.info.id, 'soniox_gemini_polish');
  assert.deepEqual(liveDefault.variants[0]?.info.requiresKeys, ['soniox']);

  const liveBad = resolveVariantSelection('live', ['apple_offline', 'nope']);
  assert.ok(liveBad.errors.some((e) => e.includes('apple_offline')));
  assert.ok(liveBad.errors.some((e) => e.includes('unknown live model')));
});

test('runTextVariant native forwards case context, profile, memory, and explicit model override', async () => {
  const prevEnv = process.env.KHUU_TRANSLATION_MODEL;
  process.env.KHUU_TRANSLATION_MODEL = 'env-model-should-not-win';
  try {
    const { deps, generateContentCalls } = makeMockClient({
      translation: 'สวัสดีครับ',
    });
    const variant = parseTextVariant('native:custom-model').variant!;
    const evalCase = makeResolvedCase({
      sourceText: 'Hello mom, send it on LINE.',
      speakerMemory: {
        vocabulary: ['Ploy'],
        corrections: [{ id: 'c1', heard: 'ตัง', meant: 'ตังค์', lang: 'th' }],
      },
      partnerProfile: {
        politeParticle: 'kha',
        register: 'polite',
        customGlossary: { mom: 'แม่' },
      },
      context: [
        { speaker: 'th', originalText: 'สวัสดี', translatedText: 'Hello' },
      ],
    });
    const attempt = await runTextVariant({ variant, evalCase, deps });
    assert.equal(attempt.error, undefined);
    assert.equal(attempt.outputText, 'สวัสดีครับ');
    assert.equal(attempt.status, 'translated');
    assert.equal(attempt.modelUsed, 'custom-model');
    assert.ok(typeof attempt.durationMs === 'number' && attempt.durationMs >= 0);
    assert.equal(generateContentCalls.length, 1);
    const req = generateContentCalls[0]!;
    assert.equal(req.model, 'custom-model');
    const config = req.config as Record<string, unknown>;
    assert.equal(config.responseMimeType, 'application/json');
    const systemInstruction = requestSystemInstruction(generateContentCalls);
    assert.match(systemInstruction, /Preferred glossary/i);
    assert.match(systemInstruction, /Ploy/);
    assert.match(String(req.contents), /<readonly_context>/);
    assert.match(String(req.contents), /Hello mom/);
  } finally {
    if (prevEnv === undefined) delete process.env.KHUU_TRANSLATION_MODEL;
    else process.env.KHUU_TRANSLATION_MODEL = prevEnv;
  }
});

test('runTextVariant captures guardrail rejection as a structured attempt error', async () => {
  const { deps, generateContentCalls } = makeMockClient({
    translation: 'Here is the translation: Hello',
  });
  const variant = parseTextVariant('native:custom-model').variant!;
  const attempt = await runTextVariant({
    variant,
    evalCase: makeResolvedCase({
      sourceLang: 'th',
      sourceText: 'สวัสดี',
      targetLang: 'en',
      references: ['Hello'],
    }),
    deps,
  });
  assert.equal(attempt.outputText, '');
  assert.equal(attempt.error?.category, 'guardrail');
  assert.equal(attempt.guardrailRejection?.reason, 'meta_commentary');
  assert.ok(generateContentCalls.length >= 2);
});

test('runTextVariant polish reports the explicit model and translation', async () => {
  const { deps } = makeMockClient({ translation: 'สวัสดีครับ' });
  const variant = parseTextVariant('polish:my-polish-model').variant!;
  const attempt = await runTextVariant({
    variant,
    evalCase: makeResolvedCase(),
    deps,
  });
  assert.equal(attempt.error, undefined);
  assert.equal(attempt.outputText, 'สวัสดีครับ');
  assert.equal(attempt.modelUsed, 'my-polish-model');
  assert.equal(attempt.status, 'translated');
});

test('runTextVariant llm-tts streams production prompts with partnerProfile, context/memory/glossary, and returns telemetry fields', async () => {
  const { deps, streamCalls } = makeMockClient({ streamDeltas: ['สวัสดี', 'ครับ'] });
  const variant = parseTextVariant('llm-tts:gemini-4-helium').variant!;
  const evalCase = makeResolvedCase({
    sourceText: 'Send it on LINE.',
    speakerMemory: {
      vocabulary: ['Ploy'],
      corrections: [{ id: 'c1', heard: 'ตัง', meant: 'ตังค์', lang: 'th' }],
    },
    sessionGlossary: 'Suvarnabhumi',
    partnerProfile: {
      politeParticle: 'kha',
      register: 'polite',
      customGlossary: { mom: 'แม่' },
    },
    scenePreset: 'dining',
    context: [
      { speaker: 'en', originalText: 'Are you free?', translatedText: 'ว่างไหม' },
    ],
  });
  const attempt = await runTextVariant({ variant, evalCase, deps });
  assert.equal(attempt.error, undefined);
  assert.equal(attempt.outputText, 'สวัสดีครับ');
  assert.equal(attempt.status, 'translated');
  assert.equal(attempt.modelUsed, 'gemini-4-helium');
  assert.equal(attempt.usedFallback, false);
  assert.ok(typeof attempt.ttftMs === 'number');
  assert.equal(streamCalls.length, 1);
  const req = streamCalls[0]!;
  assert.equal(req.model, 'gemini-4-helium');
  const systemInstruction = requestSystemInstruction(streamCalls);
  assert.match(systemInstruction, /Ploy/);
  assert.match(systemInstruction, /Suvarnabhumi/);
  assert.match(systemInstruction, /ตังค์/);
  assert.match(systemInstruction, /Register: polite\./);
  assert.match(systemInstruction, /Polite particle: ค่ะ\./);
  assert.match(systemInstruction, /Preferred glossary: "mom" -> "แม่"\./);
  assert.match(systemInstruction, /Restaurant dining/);
  const contents = String(req.contents);
  assert.match(contents, /Send it on LINE/);
  assert.match(contents, /Are you free\?/);
});

test('runTextVariant passes sessionGlossary consistently to native, polish, and llm-tts prompts without mutating the case', async () => {
  const partnerProfile = {
    politeParticle: 'khrap' as const,
    register: 'polite' as const,
    customGlossary: { mom: 'แม่' },
  };
  const evalCase = makeResolvedCase({
    sourceLang: 'en',
    sourceText: 'We are landing at Suvarnabhumi at 9.',
    references: ['เราจะลงที่สุวรรณภูมิตอน 9 โมง'],
    targetLang: 'th',
    tone: 'polite',
    speakerGender: 'male',
    enSpeakerGender: 'male',
    thSpeakerGender: 'neutral',
    speakerMemory: { vocabulary: ['Ploy'], corrections: [] },
    partnerProfile,
    sessionGlossary: 'Suvarnabhumi, สุวรรณภูมิ',
  });
  const profileSnapshot = JSON.stringify(evalCase.partnerProfile);

  const nativeMock = makeMockClient({ translation: 'เราจะลงที่สุวรรณภูมิตอน 9 โมง' });
  const nativeAttempt = await runTextVariant({
    variant: parseTextVariant('native:gemini-3.5-flash-lite').variant!,
    evalCase,
    deps: nativeMock.deps,
  });
  assert.equal(nativeAttempt.error, undefined);
  const nativeSystem = requestSystemInstruction(
    nativeMock.generateContentCalls
  );
  assertPromptIncludesAll(
    nativeSystem,
    [
      'Ploy',
      'Suvarnabhumi',
      'สุวรรณภูมิ',
      'Register: polite.',
      'statements end with ครับ',
      'Preferred glossary: "mom" -> "แม่".',
    ],
    'native prompt'
  );

  const polishMock = makeMockClient({ translation: 'เราจะลงที่สุวรรณภูมิตอน 9 โมง' });
  const polishAttempt = await runTextVariant({
    variant: parseTextVariant('polish:gemini-3.5-flash-lite').variant!,
    evalCase,
    deps: polishMock.deps,
  });
  assert.equal(polishAttempt.error, undefined);
  const polishSystem = requestSystemInstruction(
    polishMock.generateContentCalls
  );
  assertPromptIncludesAll(
    polishSystem,
    [
      'Suvarnabhumi',
      'สุวรรณภูมิ',
      'Register: polite.',
      'statements end with ครับ',
      'Preferred glossary:',
    ],
    'polish prompt'
  );
  assert.match(polishSystem, /"mom" -> "แม่"/);
  assert.match(polishSystem, /"Suvarnabhumi" -> "Suvarnabhumi"/);

  const llmMock = makeMockClient({ streamDeltas: ['เราจะลงที่สุวรรณภูมิ', 'ตอน 9 โมง'] });
  const llmAttempt = await runTextVariant({
    variant: parseTextVariant('llm-tts:gemini-4-helium').variant!,
    evalCase,
    deps: llmMock.deps,
  });
  assert.equal(llmAttempt.error, undefined);
  const llmSystem = requestSystemInstruction(llmMock.streamCalls);
  assertPromptIncludesAll(
    llmSystem,
    [
      'Ploy',
      'Suvarnabhumi',
      'สุวรรณภูมิ',
      'Register: polite.',
      'Polite particle: ครับ.',
      'Preferred glossary: "mom" -> "แม่".',
    ],
    'llm-tts prompt'
  );

  assert.equal(
    JSON.stringify(evalCase.partnerProfile),
    profileSnapshot,
    'adapter must not mutate evalCase.partnerProfile'
  );
});

test('runTextVariant llm-tts converts guardrail-violating streamed output into guardrail error', async () => {
  const { deps } = makeMockClient({
    streamDeltas: ['Here is the translation: ', 'Hello'],
  });
  const variant = parseTextVariant('llm-tts:gemini-4-helium').variant!;
  const attempt = await runTextVariant({
    variant,
    evalCase: makeResolvedCase({
      sourceLang: 'th',
      sourceText: 'สวัสดี',
      targetLang: 'en',
      references: ['Hello'],
    }),
    deps,
  });
  assert.equal(attempt.outputText, '');
  assert.equal(attempt.error?.category, 'guardrail');
  assert.equal(attempt.guardrailRejection?.reason, 'meta_commentary');
});

test('buildLiveLlmTurnPrompts includes memory/glossary/context and respects direction lock', () => {
  const prompts = buildLiveLlmTurnPrompts({
    partnerLang: 'en',
    tone: 'polite',
    enSpeakerGender: 'male',
    thSpeakerGender: 'female',
    enSpeakerName: 'Sten',
    thSpeakerName: 'Ploy',
    speakerMemory: {
      vocabulary: ['Ploy'],
      corrections: [{ id: 'c1', heard: 'ตัง', meant: 'ตังค์', lang: 'th' }],
    },
    scenePreset: 'dining',
    directionLock: 'to-th',
    text: 'Hello',
    sourceLang: 'en',
    targetLang: 'th',
    speakerGender: 'male',
    recentContext: [{ speaker: 'th', originalText: 'หิวไหม', translatedText: 'Are you hungry?' }],
    maxContextTurns: 3,
  });
  assert.match(prompts.systemInstruction, /Ploy/);
  assert.match(prompts.systemInstruction, /ตังค์/);
  assert.match(prompts.turnPrompt, /Translate English -> Thai/);
  assert.match(prompts.turnPrompt, /Are you hungry\?/);
});

test('runTextVariant classifies config, timeout, and provider errors including non-Error strings', async () => {
  const variant = parseTextVariant('native:custom-model').variant!;
  const cases: Array<[unknown, string]> = [
    [new Error('authentication_error: invalid bearer'), 'config'],
    [new Error('permission_error: workspace denied'), 'config'],
    [new Error('API_KEY_INVALID'), 'config'],
    [new Error('provider is not configured'), 'config'],
    ['401 Unauthorized', 'config'],
    [new Error('timed out waiting for model'), 'timeout'],
    [new Error('upstream stalled'), 'timeout'],
    [new Error('random upstream explosion'), 'provider_error'],
    ['plain string failure', 'provider_error'],
  ];
  for (const [thrown, category] of cases) {
    const attempt = await runTextVariant({
      variant,
      evalCase: makeResolvedCase(),
      deps: {
        aiClient: {
          models: {
            generateContent: async () => {
              throw thrown;
            },
            generateContentStream: async () => {
              throw new Error('unused');
            },
          },
        },
      },
    });
    assert.equal(attempt.outputText, '');
    assert.equal(attempt.modelUsed, 'custom-model');
    assert.equal(attempt.error?.category, category, String(thrown));
    const expectedText = thrown instanceof Error ? thrown.message : String(thrown);
    assert.equal(attempt.error?.message, expectedText);
  }
});

test('runTextVariant llm-tts rejects a manually built variant missing liveModelId', async () => {
  const parsed = parseTextVariant('llm-tts:gemini-4-helium').variant!;
  const missing: TextVariantSpec = {
    id: 'llm-tts:missing',
    kind: 'llm-tts',
    apiModelId: 'gemini-4-helium',
    info: { ...parsed.info, id: 'llm-tts:missing' },
  };
  const attempt = await runTextVariant({
    variant: missing,
    evalCase: makeResolvedCase(),
  });
  assert.equal(attempt.outputText, '');
  assert.equal(attempt.error?.category, 'config');
  assert.equal(attempt.error?.message, 'llm-tts variant is missing a liveModelId.');
});

test('runTextVariant merges session glossary with speaker memory and partner profile without duplicates', async () => {
  const nativeMock = makeMockClient({ translation: 'สวัสดี' });
  const nativeProfile = {
    politeParticle: 'none' as const,
    register: 'casual' as const,
    customGlossary: { Mom: 'แม่' },
  };
  const nativeCase = makeResolvedCase({
    sourceText: 'Say hello',
    speakerMemory: { vocabulary: ['ploy'], corrections: [] },
    partnerProfile: nativeProfile,
    sessionGlossary: ' mom , MOM , แม่ , Ploy , ploy , Suvarnabhumi ,   , Suvarnabhumi ',
  });
  const nativeAttempt = await runTextVariant({
    variant: parseTextVariant('native:gemini-3.5-flash-lite').variant!,
    evalCase: nativeCase,
    deps: nativeMock.deps,
  });
  assert.equal(nativeAttempt.error, undefined);
  const nativeSystem = requestSystemInstruction(
    nativeMock.generateContentCalls
  );
  assert.match(
    nativeSystem,
    /Known names, nicknames & favorite terms: ploy, mom, แม่, Suvarnabhumi/
  );
  assert.equal((nativeSystem.match(/Suvarnabhumi/g) ?? []).length, 1);
  assert.equal((nativeSystem.match(/\bploy\b/gi) ?? []).length, 1);
  assert.equal(JSON.stringify(nativeCase.partnerProfile), JSON.stringify(nativeProfile));

  const polishMock = makeMockClient({ translation: 'สวัสดี' });
  const polishAttempt = await runTextVariant({
    variant: parseTextVariant('polish:gemini-3.5-flash-lite').variant!,
    evalCase: nativeCase,
    deps: polishMock.deps,
  });
  assert.equal(polishAttempt.error, undefined);
  const polishSystem = requestSystemInstruction(
    polishMock.generateContentCalls
  );
  assert.match(polishSystem, /"Mom" -> "แม่"/);
  assert.match(polishSystem, /"Suvarnabhumi" -> "Suvarnabhumi"/);
  assert.equal((polishSystem.match(/"Suvarnabhumi"/g) ?? []).length, 2);
  assert.equal(/"[Mm][Oo][Mm]" -> "แม่"/.test(polishSystem), true);
  assert.equal(JSON.stringify(nativeCase.partnerProfile), JSON.stringify(nativeProfile));

  const noProfileMock = makeMockClient({ translation: 'สวัสดี' });
  const noProfileAttempt = await runTextVariant({
    variant: parseTextVariant('polish:gemini-3.5-flash-lite').variant!,
    evalCase: makeResolvedCase({
      sourceText: 'Say hello',
      sessionGlossary: 'Suvarnabhumi',
    }),
    deps: noProfileMock.deps,
  });
  assert.equal(noProfileAttempt.error, undefined);
  const noProfileSystem = requestSystemInstruction(
    noProfileMock.generateContentCalls
  );
  assert.match(noProfileSystem, /"Suvarnabhumi" -> "Suvarnabhumi"/);
});

test('runTextVariant llm-tts maps Anthropic, OpenRouter, and Gemini provider/thinking/fallback params', async () => {
  const claudeVariant = parseTextVariant('llm-tts:claude-haiku-5-5').variant!;
  let anthropicParams: Record<string, unknown> | null = null;
  let claudeFallbackReq: Record<string, unknown> | null = null;
  const claudeAttempt = await runTextVariant({
    variant: claudeVariant,
    evalCase: makeResolvedCase({ sourceText: 'Hello', references: ['สวัสดี'] }),
    deps: {
      anthropicStreamOpener: async (params) => {
        anthropicParams = params as unknown as Record<string, unknown>;
        throw new Error('503 UNAVAILABLE');
      },
      aiClient: {
        models: {
          generateContent: async () => {
            throw new Error('unused');
          },
          generateContentStream: async (req) => {
            claudeFallbackReq = req as Record<string, unknown>;
            return (async function* () {
              yield { text: 'สวัสดี' };
            })();
          },
        },
      },
    },
  });
  assert.equal(claudeAttempt.error, undefined);
  assert.equal(claudeAttempt.outputText, 'สวัสดี');
  assert.equal(claudeAttempt.modelUsed, 'gemini-4-helium');
  assert.equal(claudeAttempt.usedFallback, true);
  assert.ok(anthropicParams);
  const anthropicCaptured = anthropicParams as Record<string, unknown>;
  assert.equal(anthropicCaptured.model, 'claude-haiku-5-5');
  assert.equal(anthropicCaptured.maxTokens, 1024);
  assert.equal(anthropicCaptured.thinkingMode, 'disabled');
  assert.ok(anthropicCaptured.signal instanceof AbortSignal);
  assert.match(String(anthropicCaptured.userPrompt), /Hello/);
  assert.ok(claudeFallbackReq);
  const claudeFallback = claudeFallbackReq as Record<string, unknown>;
  assert.equal(claudeFallback.model, 'gemini-4-helium');
  const claudeFallbackConfig = claudeFallback.config as {
    thinkingConfig?: { thinkingLevel?: string };
  };
  assert.equal(claudeFallbackConfig.thinkingConfig?.thinkingLevel, ThinkingLevel.LOW);

  const lunaVariant = parseTextVariant('llm-tts:gpt-6-luna-fast').variant!;
  let openrouterParams: Record<string, unknown> | null = null;
  let lunaFallbackReq: Record<string, unknown> | null = null;
  const lunaAttempt = await runTextVariant({
    variant: lunaVariant,
    evalCase: makeResolvedCase({ sourceText: 'Hello', references: ['สวัสดี'] }),
    deps: {
      openrouterStreamOpener: async (params) => {
        openrouterParams = params as unknown as Record<string, unknown>;
        throw new Error('500 api_error');
      },
      aiClient: {
        models: {
          generateContent: async () => {
            throw new Error('unused');
          },
          generateContentStream: async (req) => {
            lunaFallbackReq = req as Record<string, unknown>;
            return (async function* () {
              yield { text: 'สวัสดี' };
            })();
          },
        },
      },
    },
  });
  assert.equal(lunaAttempt.error, undefined);
  assert.equal(lunaAttempt.outputText, 'สวัสดี');
  assert.equal(lunaAttempt.modelUsed, 'gemini-4-helium');
  assert.equal(lunaAttempt.usedFallback, true);
  assert.ok(openrouterParams);
  const openrouterCaptured = openrouterParams as Record<string, unknown>;
  assert.equal(openrouterCaptured.model, 'openai/gpt-6-luna');
  assert.equal(openrouterCaptured.serviceTier, 'priority');
  assert.equal(openrouterCaptured.maxTokens, 1024);
  assert.ok(lunaFallbackReq);
  const lunaFallback = lunaFallbackReq as Record<string, unknown>;
  assert.equal(lunaFallback.model, 'gemini-4-helium');
  const lunaFallbackConfig = lunaFallback.config as {
    thinkingConfig?: { thinkingLevel?: string };
  };
  assert.equal(lunaFallbackConfig.thinkingConfig?.thinkingLevel, ThinkingLevel.LOW);

  const neonVariant = parseTextVariant('llm-tts:gemini-4-neon').variant!;
  const neonReqs: Array<Record<string, unknown>> = [];
  const neonAttempt = await runTextVariant({
    variant: neonVariant,
    evalCase: makeResolvedCase({ sourceText: 'Hello', references: ['สวัสดี'] }),
    deps: {
      aiClient: {
        models: {
          generateContent: async () => {
            throw new Error('unused');
          },
          generateContentStream: async (req) => {
            neonReqs.push(req as Record<string, unknown>);
            return (async function* () {
              yield { text: 'สวัสดี' };
            })();
          },
        },
      },
    },
  });
  assert.equal(neonAttempt.error, undefined);
  assert.equal(neonAttempt.modelUsed, 'gemini-4-neon');
  assert.equal(neonAttempt.usedFallback, false);
  assert.equal(neonReqs.length, 1);
  assert.equal(neonReqs[0]!.model, 'gemini-4-neon');
  const neonConfig = neonReqs[0]!.config as {
    thinkingConfig?: { thinkingLevel?: string };
  };
  assert.equal(neonConfig.thinkingConfig?.thinkingLevel, ThinkingLevel.LOW);
});
