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

test('validateEvalCase accepts a minimal translated case and resolveEvalCase fills defaults', () => {
  const result = validateEvalCase({
    id: 'en-minimal',
    sourceLang: 'en',
    sourceText: 'Hello there',
    references: ['สวัสดี'],
  });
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
  const et = validateEvalCase({
    id: 'et-source',
    sourceLang: 'et',
    sourceText: 'Tere',
    references: ['สวัสดี'],
  });
  assert.deepEqual(et.errors, []);
  const resolved = resolveEvalCase(et.case!);
  assert.equal(resolved.partnerLanguage, 'et');
  assert.equal(resolved.targetLang, 'th');

  const thToEt = validateEvalCase({
    id: 'th-to-et',
    sourceLang: 'th',
    sourceText: 'สวัสดี',
    partnerLanguage: 'et',
    references: ['Tere'],
  });
  assert.deepEqual(thToEt.errors, []);
  assert.equal(resolveEvalCase(thToEt.case!).targetLang, 'et');

  const badPair = validateEvalCase({
    id: 'bad-pair',
    sourceLang: 'en',
    sourceText: 'Hello',
    partnerLanguage: 'et',
    references: ['สวัสดี'],
  });
  assert.ok(badPair.errors.some((e) => e.includes('English source requires partnerLanguage "en"')));

  const badTarget = validateEvalCase({
    id: 'bad-target',
    sourceLang: 'th',
    sourceText: 'สวัสดี',
    targetLang: 'en',
    partnerLanguage: 'et',
    references: ['Tere'],
  });
  assert.ok(badTarget.errors.some((e) => e.includes('targetLang')));
});

test('validateEvalCase rejects unknown fields, bad ids, missing references, and path traversal audio', () => {
  const unknown = validateEvalCase({
    id: 'en-unknown',
    sourceLang: 'en',
    sourceText: 'Hello',
    references: ['สวัสดี'],
    typoField: true,
  });
  assert.ok(unknown.errors.some((e) => e.includes('unknown field "typoField"')));

  const badId = validateEvalCase({
    id: 'Bad ID!',
    sourceLang: 'en',
    sourceText: 'Hello',
    references: ['สวัสดี'],
  });
  assert.ok(badId.errors.some((e) => e.includes('id:')));

  const noRefs = validateEvalCase({
    id: 'en-no-refs',
    sourceLang: 'en',
    sourceText: 'Hello',
    references: [],
  });
  assert.ok(noRefs.errors.some((e) => e.includes('references')));

  const noop = validateEvalCase({
    id: 'noise-no-refs',
    sourceLang: 'en',
    sourceText: '...',
    expectedStatus: 'noop_noise',
  });
  assert.deepEqual(noop.errors, []);
  assert.deepEqual(noop.case?.references, []);

  const traversal = validateEvalCase({
    id: 'en-audio',
    sourceLang: 'en',
    sourceText: 'Hello',
    references: ['สวัสดี'],
    audio: '../secret.wav',
  });
  assert.ok(traversal.errors.some((e) => e.includes('audio:')));
});

test('validateEvalCase validates nested context, speakerMemory, and partnerProfile strictly', () => {
  const good = validateEvalCase({
    id: 'en-nested',
    sourceLang: 'en',
    sourceText: 'Hello',
    references: ['สวัสดี'],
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
  });
  assert.deepEqual(good.errors, []);
  assert.equal(good.case?.speakerMemory?.corrections[0]?.id, 'corr-1');
  assert.equal(good.case?.partnerProfile?.customGlossary.mom, 'แม่');

  const badContext = validateEvalCase({
    id: 'en-bad-context',
    sourceLang: 'en',
    sourceText: 'Hello',
    references: ['สวัสดี'],
    context: [{ speaker: 'fr', originalText: '', translatedText: 'x', extra: 1 }],
  });
  assert.ok(badContext.errors.some((e) => e.includes('unknown field "extra"')));
  assert.ok(badContext.errors.some((e) => e.includes('context[0].speaker')));

  const badProfile = validateEvalCase({
    id: 'en-bad-profile',
    sourceLang: 'en',
    sourceText: 'Hello',
    references: ['สวัสดี'],
    partnerProfile: {
      politeParticle: 'wrong',
      register: 'casual',
      customGlossary: { a: 123 },
    },
  });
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
