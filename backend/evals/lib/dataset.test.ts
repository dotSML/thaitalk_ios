import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  loadDataset,
  resolveEvalCase,
  validateEvalCase,
} from './dataset.ts';
import { makeResolvedCase } from './testSupport.ts';

function minimalCase(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: 'en-minimal',
    sourceLang: 'en',
    sourceText: 'Hello there',
    references: ['สวัสดี'],
    ...overrides,
  };
}

test('validateEvalCase accepts a minimal translated case and resolveEvalCase fills defaults', () => {
  const result = validateEvalCase(minimalCase());
  assert.deepEqual(result.errors, []);
  assert.ok(result.case);
  const resolved = resolveEvalCase(result.case);
  assert.equal(resolved.targetLang, 'th');
  assert.equal(resolved.partnerLanguage, 'en');
  assert.equal(resolved.tone, 'couple');
  assert.equal(resolved.speakerGender, 'neutral');
  assert.equal(resolved.enSpeakerGender, 'neutral');
  assert.equal(resolved.thSpeakerGender, 'neutral');
  assert.deepEqual(resolved.tags, []);
  assert.deepEqual(resolved.context, []);
  assert.deepEqual(resolved.requiredTerms, []);
});

test('validateEvalCase derives Estonian direction and rejects inconsistent target/partner settings', () => {
  const et = validateEvalCase(
    minimalCase({
      id: 'et-source',
      sourceLang: 'et',
      sourceText: 'Tere',
    })
  );
  assert.deepEqual(et.errors, []);
  const resolved = resolveEvalCase(et.case!);
  assert.equal(resolved.partnerLanguage, 'et');
  assert.equal(resolved.targetLang, 'th');

  const thToEt = validateEvalCase(
    minimalCase({
      id: 'th-to-et',
      sourceLang: 'th',
      sourceText: 'สวัสดี',
      partnerLanguage: 'et',
      references: ['Tere'],
    })
  );
  assert.deepEqual(thToEt.errors, []);
  assert.equal(resolveEvalCase(thToEt.case!).targetLang, 'et');

  const badPair = validateEvalCase(
    minimalCase({
      id: 'bad-pair',
      sourceText: 'Hello',
      partnerLanguage: 'et',
    })
  );
  assert.ok(badPair.errors.some((e) => e.includes('English source requires partnerLanguage "en"')));

  const badTarget = validateEvalCase(
    minimalCase({
      id: 'bad-target',
      sourceLang: 'th',
      sourceText: 'สวัสดี',
      targetLang: 'en',
      partnerLanguage: 'et',
      references: ['Tere'],
    })
  );
  assert.ok(badTarget.errors.some((e) => e.includes('targetLang')));
});

test('validateEvalCase rejects unknown fields, bad ids, missing references, and path traversal audio', () => {
  const unknown = validateEvalCase(
    minimalCase({
      id: 'en-unknown',
      sourceText: 'Hello',
      typoField: true,
    })
  );
  assert.ok(unknown.errors.some((e) => e.includes('unknown field "typoField"')));

  const badId = validateEvalCase(
    minimalCase({
      id: 'Bad ID!',
      sourceText: 'Hello',
    })
  );
  assert.ok(badId.errors.some((e) => e.includes('id:')));

  const noRefs = validateEvalCase(
    minimalCase({
      id: 'en-no-refs',
      sourceText: 'Hello',
      references: [],
    })
  );
  assert.ok(noRefs.errors.some((e) => e.includes('references')));

  const noop = validateEvalCase(
    minimalCase({
      id: 'noise-no-refs',
      sourceText: '...',
      references: undefined,
      expectedStatus: 'noop_noise',
    })
  );
  assert.deepEqual(noop.errors, []);
  assert.deepEqual(noop.case?.references, []);

  const traversal = validateEvalCase(
    minimalCase({
      id: 'en-audio',
      sourceText: 'Hello',
      audio: '../secret.wav',
    })
  );
  assert.ok(traversal.errors.some((e) => e.includes('audio:')));
});

test('validateEvalCase validates nested context, speakerMemory, and partnerProfile strictly', () => {
  const good = validateEvalCase(
    minimalCase({
      id: 'en-nested',
      sourceText: 'Hello',
      context: [
        {
          speaker: 'th',
          originalText: 'สวัสดี',
          translatedText: 'Hello',
        },
      ],
      speakerMemory: {
        vocabulary: ['Ploy'],
        corrections: [{ heard: 'ตัง', meant: 'ตังค์', lang: 'th' }],
      },
      partnerProfile: {
        politeParticle: 'kha',
        register: 'polite',
        customGlossary: { mom: 'แม่' },
      },
    })
  );
  assert.deepEqual(good.errors, []);
  assert.equal(good.case?.speakerMemory?.corrections[0]?.id, 'corr-1');
  assert.equal(good.case?.partnerProfile?.customGlossary.mom, 'แม่');

  const badContext = validateEvalCase(
    minimalCase({
      id: 'en-bad-context',
      sourceText: 'Hello',
      context: [
        { speaker: 'fr', originalText: '', translatedText: 'x', extra: 1 },
      ],
    })
  );
  assert.ok(badContext.errors.some((e) => e.includes('unknown field "extra"')));
  assert.ok(badContext.errors.some((e) => e.includes('context[0].speaker')));

  const badProfile = validateEvalCase(
    minimalCase({
      id: 'en-bad-profile',
      sourceText: 'Hello',
      partnerProfile: {
        politeParticle: 'wrong',
        register: 'casual',
        customGlossary: { a: 123 },
      },
    })
  );
  assert.ok(badProfile.errors.some((e) => e.includes('politeParticle')));
  assert.ok(badProfile.errors.some((e) => e.includes('customGlossary')));
});

test('loadDataset reports line-addressable errors, detects duplicates, and hashes deterministically', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khuu-eval-ds-'));
  try {
    fs.mkdirSync(path.join(dir, 'cases'));
    const goodLine = JSON.stringify({
      id: 'en-good',
      sourceLang: 'en',
      sourceText: 'Hello',
      references: ['สวัสดี'],
    });
    fs.writeFileSync(
      path.join(dir, 'cases', 'a.jsonl'),
      `${goodLine}\n\n${JSON.stringify({
        id: 'en-good',
        sourceLang: 'en',
        sourceText: 'Again',
        references: ['อีก'],
      })}\n`
    );
    fs.writeFileSync(
      path.join(dir, 'cases', 'b.jsonl'),
      [
        '{not json',
        JSON.stringify({
          id: 'bad-case',
          sourceLang: 'en',
          sourceText: 'Hi',
          references: ['สวัสดี'],
          bogus: 1,
        }),
      ].join('\n')
    );
    const loaded = loadDataset(dir);
    assert.equal(loaded.cases.length, 1);
    assert.ok(loaded.errors.some((e) => e.startsWith('cases/a.jsonl:3: duplicate case id "en-good"')));
    assert.ok(loaded.errors.some((e) => e.startsWith('cases/b.jsonl:1: invalid JSON')));
    assert.ok(loaded.errors.some((e) => e.startsWith('cases/b.jsonl:2: unknown field "bogus"')));
    assert.match(loaded.hash, /^[0-9a-f]{64}$/);
    assert.equal(loadDataset(dir).hash, loaded.hash);

    const missingDir = loadDataset(path.join(dir, 'nope'));
    assert.ok(missingDir.errors[0]?.includes('cases directory not found'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('seed dataset in backend/evals loads with zero validation errors', () => {
  const evalsDir = path.resolve(import.meta.dirname, '..');
  const loaded = loadDataset(evalsDir);
  assert.deepEqual(loaded.errors, []);
  assert.ok(loaded.cases.length >= 60);
  const ids = new Set(loaded.cases.map((c) => c.id));
  assert.equal(ids.size, loaded.cases.length);
  assert.ok(loaded.cases.some((c) => c.sourceLang === 'th' && c.targetLang === 'et'));
  assert.ok(loaded.cases.some((c) => c.partnerProfile?.customGlossary && Object.keys(c.partnerProfile.customGlossary).length > 0));
  const sample = makeResolvedCase();
  assert.equal(sample.id, 'test-case');
});

test('validateEvalCase rejects invalid directions, fields, and optional speaker names beyond 24 chars', () => {
  const badDirections = [
    {
      sourceLang: 'th',
      partnerLanguage: 'et',
      targetLang: 'en',
      needle: 'Thai source with partnerLanguage "et" requires targetLang "et"',
    },
    {
      sourceLang: 'th',
      partnerLanguage: 'et',
      targetLang: 'th',
      needle: 'Thai source with partnerLanguage "et" requires targetLang "et"',
    },
    {
      sourceLang: 'th',
      targetLang: 'th',
      needle: 'Thai source with partnerLanguage "en" requires targetLang "en"',
    },
    {
      sourceLang: 'en',
      targetLang: 'en',
      needle: 'en source requires targetLang "th"',
    },
    {
      sourceLang: 'et',
      partnerLanguage: 'en',
      needle: 'Estonian source requires partnerLanguage "et"',
    },
    {
      sourceLang: 'en',
      partnerLanguage: 'et',
      needle: 'English source requires partnerLanguage "en"',
    },
  ];
  for (const [index, bad] of badDirections.entries()) {
    const result = validateEvalCase({
      id: `dir-${index}`,
      sourceLang: bad.sourceLang,
      sourceText: 'Hello',
      references: ['สวัสดี'],
      ...(bad.partnerLanguage ? { partnerLanguage: bad.partnerLanguage } : {}),
      ...(bad.targetLang ? { targetLang: bad.targetLang } : {}),
    });
    assert.ok(
      result.errors.some((error) => error.includes(bad.needle)),
      `${JSON.stringify(bad)} => ${result.errors.join(' | ')}`
    );
  }

  const invalidEnums = validateEvalCase({
    id: 'bad-enum',
    sourceLang: 'fr',
    sourceText: 'x'.repeat(4001),
    references: 'nope',
    partnerLanguage: 'th',
    targetLang: 'fr',
    tone: 'formal',
    speakerGender: 'robot',
    enSpeakerGender: 'robot',
    thSpeakerGender: 'robot',
    expectedStatus: 'unknown',
    scenePreset: 'space',
    sessionGlossary: 123,
    notes: 42,
    tags: ['ok', '   ', 7],
    requiredTerms: Array.from({ length: 65 }, (_, i) => `t${i}`),
    forbiddenTerms: ['x'.repeat(121)],
  });
  for (const needle of [
    'sourceLang: must be one of',
    'sourceText: exceeds 4000 characters',
    'references: expected an array of strings',
    'partnerLanguage: must be "en" or "et"',
    'targetLang: must be one of',
    'tone: must be one of',
    'speakerGender: must be one of',
    'enSpeakerGender: must be one of',
    'thSpeakerGender: must be one of',
    'expectedStatus: must be one of',
    'scenePreset: must be one of',
    'sessionGlossary: must be a string',
    'notes: must be a string',
    'tags[2]: expected a string',
    'requiredTerms: too many items (65 > 64)',
    'forbiddenTerms[0]: exceeds 120 characters',
  ]) {
    assert.ok(
      invalidEnums.errors.some((error) => error.includes(needle)),
      `missing ${needle}: ${invalidEnums.errors.join(' | ')}`
    );
  }

  const names = validateEvalCase({
    id: 'name-check',
    sourceLang: 'en',
    sourceText: 'Hello',
    references: ['สวัสดี'],
    enSpeakerName: '  ' + 'a'.repeat(25),
    thSpeakerName: 5,
  });
  assert.ok(names.errors.some((e) => e.includes('enSpeakerName: exceeds 24 characters')));
  assert.ok(names.errors.some((e) => e.includes('thSpeakerName: must be a string')));
  const maxName = validateEvalCase({
    id: 'name-max',
    sourceLang: 'en',
    sourceText: 'Hello',
    references: ['สวัสดี'],
    enSpeakerName: '  ' + 'a'.repeat(24) + '   ',
    thSpeakerName: '  Ploy  ',
  });
  assert.deepEqual(maxName.errors, []);
  assert.equal(maxName.case?.enSpeakerName, 'a'.repeat(24));
  assert.equal(maxName.case?.thSpeakerName, 'Ploy');
});

test('validateEvalCase enforces speaker memory, correction, and partner glossary bounds', () => {
  const vocabTooMany = validateEvalCase({
    id: 'vocab-many',
    sourceLang: 'en',
    sourceText: 'Hello',
    references: ['สวัสดี'],
    speakerMemory: {
      vocabulary: Array.from({ length: 201 }, (_, i) => `term${i}`),
      corrections: Array.from({ length: 201 }, (_, i) => ({
        id: `c${i}`,
        heard: `h${i}`,
        meant: `m${i}`,
        lang: 'th',
      })),
      extra: true,
    },
  });
  for (const needle of [
    'speakerMemory: unknown field "extra"',
    'speakerMemory.vocabulary: too many items (201 > 200)',
    'speakerMemory.corrections: too many entries (max 200)',
  ]) {
    assert.ok(
      vocabTooMany.errors.some((error) => error.includes(needle)),
      `missing ${needle}: ${vocabTooMany.errors.join(' | ')}`
    );
  }

  const badMemory = validateEvalCase({
    id: 'memory-bad',
    sourceLang: 'en',
    sourceText: 'Hello',
    references: ['สวัสดี'],
    speakerMemory: {
      vocabulary: [1, '', 'x'.repeat(81)],
      corrections: [
        'not-object',
        { id: 5, heard: 'a', meant: 'b', lang: 'th' },
        { heard: '', meant: 'b', lang: 'th' },
        { heard: 'a', meant: '   ', lang: 'th' },
        { heard: 'a', meant: 'b', lang: 'fr', bogus: 1 },
      ],
    },
  });
  for (const needle of [
    'speakerMemory.vocabulary[0]: expected a string',
    'speakerMemory.vocabulary[1]: must not be empty',
    'speakerMemory.vocabulary[2]: exceeds 80 characters',
    'speakerMemory.corrections[0]: expected an object',
    'speakerMemory.corrections[1].id: must be a string when provided',
    'speakerMemory.corrections[2].heard: must be a non-empty string',
    'speakerMemory.corrections[3].meant: must be a non-empty string',
    'speakerMemory.corrections[4]: unknown field "bogus"',
    'speakerMemory.corrections[4].lang: must be one of en, th, et',
  ]) {
    assert.ok(
      badMemory.errors.some((error) => error.includes(needle)),
      `missing ${needle}: ${badMemory.errors.join(' | ')}`
    );
  }

  const profileTooMany = validateEvalCase({
    id: 'profile-many',
    sourceLang: 'en',
    sourceText: 'Hello',
    references: ['สวัสดี'],
    partnerProfile: {
      politeParticle: 42,
      register: 42,
      customGlossary: Object.fromEntries(
        Array.from({ length: 25 }, (_, i) => [`k${i}`, `v${i}`])
      ),
      extra: true,
    },
  });
  for (const needle of [
    'partnerProfile: unknown field "extra"',
    'partnerProfile.politeParticle: must be khrap, kha, or none',
    'partnerProfile.register: must be polite, casual, or formal',
    'partnerProfile.customGlossary: at most 24 entries',
  ]) {
    assert.ok(
      profileTooMany.errors.some((error) => error.includes(needle)),
      `missing ${needle}: ${profileTooMany.errors.join(' | ')}`
    );
  }

  const badGlossary = validateEvalCase({
    id: 'profile-bad-glossary',
    sourceLang: 'en',
    sourceText: 'Hello',
    references: ['สวัสดี'],
    partnerProfile: {
      politeParticle: 'none',
      register: 'casual',
      customGlossary: {
        '  ': 'x',
        ['k'.repeat(49)]: 'v',
        ok: 7,
        trim: '   ',
        long: 'v'.repeat(81),
      },
    },
  });
  for (const needle of [
    'partnerProfile.customGlossary: keys must be 1-48 characters',
    'partnerProfile.customGlossary["ok"]: must be a string',
    'partnerProfile.customGlossary["long"]: values must be 1-80 characters',
    'partnerProfile.customGlossary["trim"]: values must be 1-80 characters',
  ]) {
    assert.ok(
      badGlossary.errors.some((error) => error.includes(needle)),
      `missing ${needle}: ${badGlossary.errors.join(' | ')}`
    );
  }
});

test('validateEvalCase enforces context turn caps, field types, and speakerLabel trimming', () => {
  const nineTurns = validateEvalCase({
    id: 'ctx-nine',
    sourceLang: 'en',
    sourceText: 'Hello',
    references: ['สวัสดี'],
    context: Array.from({ length: 9 }, () => ({
      speaker: 'en',
      originalText: 'Hi',
      translatedText: 'สวัสดี',
    })),
  });
  assert.ok(nineTurns.errors.includes('context: at most 8 recent turns are supported'));

  const notArray = validateEvalCase({
    id: 'ctx-object',
    sourceLang: 'en',
    sourceText: 'Hello',
    references: ['สวัสดี'],
    context: {},
  });
  assert.ok(notArray.errors.includes('context: expected an array of context turns'));

  const badTurns = validateEvalCase({
    id: 'ctx-bad',
    sourceLang: 'en',
    sourceText: 'Hello',
    references: ['สวัสดี'],
    context: [
      'nope',
      { speaker: 'fr', originalText: 'x', translatedText: 'y' },
      { speaker: 'en', originalText: '  ', translatedText: 'y' },
      { speaker: 'en', originalText: 'x', translatedText: '  ' },
      { speaker: 'en', originalText: 'x', translatedText: 'y', speakerLabel: 5 },
      { speaker: 'en', originalText: '  Hi  ', translatedText: '  สวัสดี  ', speakerLabel: '  A  ', extra: 1 },
    ],
  });
  for (const needle of [
    'context[0]: expected an object',
    'context[1].speaker: must be one of en, th, et',
    'context[2].originalText: must be a non-empty string',
    'context[3].translatedText: must be a non-empty string',
    'context[4].speakerLabel: must be a string',
    'context[5]: unknown field "extra"',
  ]) {
    assert.ok(
      badTurns.errors.some((error) => error.includes(needle)),
      `missing ${needle}: ${badTurns.errors.join(' | ')}`
    );
  }
  const trimmedTurn = validateEvalCase({
    id: 'ctx-trim',
    sourceLang: 'en',
    sourceText: 'Hello',
    references: ['สวัสดี'],
    context: [
      { speaker: 'th', originalText: '  สวัสดี  ', translatedText: ' Hello ', speakerLabel: '  Ploy ' },
      { speaker: 'en', originalText: 'Bye', translatedText: 'ลาก่อน', speakerLabel: '   ' },
    ],
  });
  assert.deepEqual(trimmedTurn.errors, []);
  assert.deepEqual(trimmedTurn.case?.context, [
    { speaker: 'th', originalText: 'สวัสดี', translatedText: 'Hello', speakerLabel: 'Ploy' },
    { speaker: 'en', originalText: 'Bye', translatedText: 'ลาก่อน' },
  ]);

  const badMisc = validateEvalCase({
    id: 'misc',
    sourceLang: 'en',
    sourceText: 'Hello',
    references: ['ok', '   ', 'x'.repeat(4001)],
    speakerMemory: 'nope',
    partnerProfile: [],
    sessionGlossary: 'g'.repeat(2001),
    audio: '/abs.wav',
    expectedStatus: 'noop_noise',
  });
  assert.ok(
    badMisc.errors.some((e) => e.includes('references[1]: must not be empty'))
  );
  assert.ok(
    badMisc.errors.some((e) => e.includes('references[2]: exceeds 4000 characters'))
  );
  assert.ok(badMisc.errors.some((e) => e.includes('speakerMemory: expected an object')));
  assert.ok(badMisc.errors.some((e) => e.includes('partnerProfile: expected an object')));
  assert.ok(badMisc.errors.some((e) => e.includes('sessionGlossary: exceeds 2000 characters')));
  assert.ok(badMisc.errors.some((e) => e.includes('audio: must be a relative .wav path')));
});

test('loadDataset handles CRLF, non-jsonl files, empty/missing case dirs, and cross-file duplicates', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khuu-eval-ds-edge-'));
  try {
    const missing = loadDataset(dir);
    assert.ok(missing.errors[0]?.includes('cases directory not found'));
    assert.equal(missing.hash, '');
    assert.deepEqual(missing.files, []);

    fs.writeFileSync(path.join(dir, 'cases'), 'not a directory');
    const notDir = loadDataset(dir);
    assert.ok(notDir.errors[0]?.includes('cases directory not found'));
    fs.rmSync(path.join(dir, 'cases'));

    fs.mkdirSync(path.join(dir, 'cases'));
    fs.writeFileSync(path.join(dir, 'cases', 'ignore.txt'), 'ignored');
    const empty = loadDataset(dir);
    assert.deepEqual(empty.files, []);
    assert.ok(empty.errors.some((e) => e.includes('no .jsonl case files found')));
    assert.match(empty.hash, /^[0-9a-f]{64}$/);

    const crlfCase = JSON.stringify({
      id: 'crlf-case',
      sourceLang: 'en',
      sourceText: 'Hello',
      references: ['สวัสดี'],
    });
    fs.writeFileSync(
      path.join(dir, 'cases', 'a.jsonl'),
      `${crlfCase}\r\n\r\n`
    );
    const crlf = loadDataset(dir);
    assert.deepEqual(crlf.errors, []);
    assert.equal(crlf.cases.length, 1);
    assert.equal(crlf.cases[0]?.id, 'crlf-case');

    fs.writeFileSync(
      path.join(dir, 'cases', 'b.jsonl'),
      JSON.stringify({
        id: 'crlf-case',
        sourceLang: 'en',
        sourceText: 'Duplicate',
        references: ['ซ้ำ'],
      })
    );
    const crossDuplicate = loadDataset(dir);
    assert.deepEqual(crossDuplicate.files, ['a.jsonl', 'b.jsonl']);
    assert.equal(crossDuplicate.cases.length, 1);
    assert.ok(
      crossDuplicate.errors.some(
        (e) =>
          e.startsWith('cases/b.jsonl:1: duplicate case id "crlf-case"') &&
          e.includes('cases/a.jsonl:1')
      ),
      crossDuplicate.errors.join('\n')
    );

    const resolved = resolveEvalCase({
      ...crlf.cases[0],
      sourceLang: 'th',
      targetLang: 'et',
      partnerLanguage: 'et',
    });
    assert.equal(resolved.targetLang, 'et');
    assert.equal(resolved.partnerLanguage, 'et');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
