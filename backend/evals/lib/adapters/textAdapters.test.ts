import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseTextVariant,
  runTextVariant,
  type TextAdapterDeps,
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
    const systemInstruction = String(config.systemInstruction);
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
  const config = req.config as Record<string, unknown>;
  const systemInstruction = String(config.systemInstruction);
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
  const nativeSystem = String(
    (nativeMock.generateContentCalls[0]!.config as Record<string, unknown>)
      .systemInstruction
  );
  for (const term of ['Ploy', 'Suvarnabhumi', 'สุวรรณภูมิ', 'Register: polite.', 'statements end with ครับ', 'Preferred glossary: "mom" -> "แม่".']) {
    assert.ok(nativeSystem.includes(term), `native prompt missing ${term}`);
  }

  const polishMock = makeMockClient({ translation: 'เราจะลงที่สุวรรณภูมิตอน 9 โมง' });
  const polishAttempt = await runTextVariant({
    variant: parseTextVariant('polish:gemini-3.5-flash-lite').variant!,
    evalCase,
    deps: polishMock.deps,
  });
  assert.equal(polishAttempt.error, undefined);
  const polishSystem = String(
    (polishMock.generateContentCalls[0]!.config as Record<string, unknown>)
      .systemInstruction
  );
  for (const term of ['Suvarnabhumi', 'สุวรรณภูมิ', 'Register: polite.', 'statements end with ครับ', 'Preferred glossary:']) {
    assert.ok(polishSystem.includes(term), `polish prompt missing ${term}`);
  }
  assert.match(polishSystem, /"mom" -> "แม่"/);
  assert.match(polishSystem, /"Suvarnabhumi" -> "Suvarnabhumi"/);

  const llmMock = makeMockClient({ streamDeltas: ['เราจะลงที่สุวรรณภูมิ', 'ตอน 9 โมง'] });
  const llmAttempt = await runTextVariant({
    variant: parseTextVariant('llm-tts:gemini-4-helium').variant!,
    evalCase,
    deps: llmMock.deps,
  });
  assert.equal(llmAttempt.error, undefined);
  const llmSystem = String(
    (llmMock.streamCalls[0]!.config as Record<string, unknown>).systemInstruction
  );
  for (const term of ['Ploy', 'Suvarnabhumi', 'สุวรรณภูมิ', 'Register: polite.', 'Polite particle: ครับ.', 'Preferred glossary: "mom" -> "แม่".']) {
    assert.ok(llmSystem.includes(term), `llm-tts prompt missing ${term}`);
  }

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
