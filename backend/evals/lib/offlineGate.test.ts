import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import test from 'node:test';
import {
  formatOfflineEvalGateResult,
  runOfflineEvalGate,
} from './offlineGate.ts';
import type { DatasetLoadResult } from './dataset.ts';
import { scoreDeterministic } from './scorers.ts';
import { buildTestWav, makeResolvedCase } from './testSupport.ts';
import type { ResolvedEvalCase } from './types.ts';
import { evaluateTranslationGuardrail } from '../../server/shared/utils/translationGuardrail.ts';

const EVALS_DIR = path.resolve(import.meta.dirname, '..');
const REQUIRED_FILES = ['en-th.jsonl', 'et-th.jsonl', 'personal.jsonl'] as const;

function copyDatasetToTemp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khuu-offline-gate-'));
  fs.mkdirSync(path.join(dir, 'cases'));
  for (const file of REQUIRED_FILES) {
    fs.copyFileSync(
      path.join(EVALS_DIR, 'cases', file),
      path.join(dir, 'cases', file)
    );
  }
  return dir;
}

function rewriteFirstCase(
  filePath: string,
  mutate: (record: Record<string, unknown>) => void
): void {
  const lines = fs.readFileSync(filePath, 'utf8').split('\n');
  const first = lines.find((line) => line.trim().length > 0);
  assert.ok(first, 'fixture copy has no first case line');
  const record = JSON.parse(first) as Record<string, unknown>;
  mutate(record);
  fs.writeFileSync(
    filePath,
    [JSON.stringify(record), ...lines.filter((line) => line !== first)].join('\n')
  );
}

test('offline gate passes deterministically on all three seed datasets', () => {
  const first = runOfflineEvalGate(EVALS_DIR);
  assert.equal(first.ok, true, first.errors.join('\n'));
  assert.deepEqual(first.errors, []);
  assert.deepEqual(first.files, [...REQUIRED_FILES]);
  assert.ok(first.caseCount >= 60);
  assert.ok(first.referenceCount >= first.caseCount);
  assert.ok((first.pairCounts['en-th'] ?? 0) > 0);
  assert.ok((first.pairCounts['et-th'] ?? 0) > 0);
  assert.match(first.datasetHash, /^[0-9a-f]{64}$/);
  assert.equal(first.checks.length, 7);
  assert.ok(first.checks.every((check) => check.ok));

  const second = runOfflineEvalGate(EVALS_DIR);
  assert.deepEqual(second, first);
  assert.equal(
    formatOfflineEvalGateResult(first),
    formatOfflineEvalGateResult(second)
  );
  assert.match(formatOfflineEvalGateResult(first), /^Offline eval gate PASS:/m);
});

test('offline gate fails on schema drift, missing dataset files, and duplicate ids in fixture copies', () => {
  const schemaDir = copyDatasetToTemp();
  try {
    rewriteFirstCase(path.join(schemaDir, 'cases', 'en-th.jsonl'), (record) => {
      record.unexpectedDriftField = true;
    });
    const schemaResult = runOfflineEvalGate(schemaDir);
    assert.equal(schemaResult.ok, false);
    assert.ok(
      schemaResult.errors.some(
        (error) =>
          error.startsWith('[dataset-schema]') &&
          error.includes('unknown field "unexpectedDriftField"')
      ),
      schemaResult.errors.join('\n')
    );
    assert.ok(schemaResult.checks.some((check) => check.name === 'dataset-schema' && !check.ok));
    assert.equal(schemaResult.checks.length, 1);
    assert.match(formatOfflineEvalGateResult(schemaResult), /Offline eval gate FAILED/);
  } finally {
    fs.rmSync(schemaDir, { recursive: true, force: true });
  }

  const missingDir = copyDatasetToTemp();
  try {
    fs.rmSync(path.join(missingDir, 'cases', 'personal.jsonl'));
    const missingResult = runOfflineEvalGate(missingDir);
    assert.equal(missingResult.ok, false);
    assert.ok(
      missingResult.errors.some((error) =>
        error.includes('missing required dataset file cases/personal.jsonl')
      ),
      missingResult.errors.join('\n')
    );
  } finally {
    fs.rmSync(missingDir, { recursive: true, force: true });
  }

  const duplicateDir = copyDatasetToTemp();
  try {
    const filePath = path.join(duplicateDir, 'cases', 'en-th.jsonl');
    const content = fs.readFileSync(filePath, 'utf8');
    const firstLine = content.split('\n').find((line) => line.trim().length > 0)!;
    fs.appendFileSync(filePath, `\n${firstLine}\n`);
    const duplicateResult = runOfflineEvalGate(duplicateDir);
    assert.equal(duplicateResult.ok, false);
    assert.ok(
      duplicateResult.errors.some((error) =>
        /duplicate case id/i.test(error)
      ),
      duplicateResult.errors.join('\n')
    );
  } finally {
    fs.rmSync(duplicateDir, { recursive: true, force: true });
  }
});

test('offline gate detects scorer regressions through injected scorers', () => {
  const brokenReferenceScore = runOfflineEvalGate(EVALS_DIR, {
    scoreDeterministic: (params) => ({
      ...scoreDeterministic(params),
      exactReferenceMatch: false,
    }),
  });
  assert.equal(brokenReferenceScore.ok, false);
  assert.ok(
    brokenReferenceScore.errors.some(
      (error) =>
        error.startsWith('[scorer-references]') &&
        error.includes('exactReferenceMatch=false')
    ),
    brokenReferenceScore.errors.join('\n')
  );

  const permissiveScorer = runOfflineEvalGate(EVALS_DIR, {
    scoreDeterministic: (params) => {
      const real = scoreDeterministic(params);
      if (params.outputText === 'ส่งข้อความมาหน่อยนะ') {
        return {
          ...real,
          passed: true,
          requiredTerms: {
            total: real.requiredTerms.total,
            matchedCount: real.requiredTerms.total,
            missing: [],
          },
          glossaryTerms: {
            total: real.glossaryTerms.total,
            matchedCount: real.glossaryTerms.total,
            missing: [],
          },
        };
      }
      return real;
    },
  });
  assert.equal(permissiveScorer.ok, false);
  assert.ok(
    permissiveScorer.errors.some(
      (error) =>
        error.startsWith('[scorer-invariants]') &&
        /missing required\/glossary terms must fail scoring/.test(error)
    ),
    permissiveScorer.errors.join('\n')
  );
});

test('offline gate detects guardrail false-positive and missed-rejection regressions', () => {
  const falsePositive = runOfflineEvalGate(EVALS_DIR, {
    evaluateTranslationGuardrail: (params) => {
      if (params.sourceText === 'Hi' && params.outputText === 'สวัสดีครับ') {
        return {
          ok: false,
          reason: 'meta_commentary',
          detail: 'mock false-positive regression',
        };
      }
      return evaluateTranslationGuardrail(params);
    },
  });
  assert.equal(falsePositive.ok, false);
  assert.ok(
    falsePositive.errors.some(
      (error) =>
        error.startsWith('[guardrail-false-positive]') &&
        error.includes('en-th-hi')
    ),
    falsePositive.errors.join('\n')
  );

  const missedRejection = runOfflineEvalGate(EVALS_DIR, {
    evaluateTranslationGuardrail: () => ({ ok: true }),
  });
  assert.equal(missedRejection.ok, false);
  assert.ok(
    missedRejection.errors.some(
      (error) =>
        error.startsWith('[guardrail-rejections]') &&
        error.includes('empty-output')
    ),
    missedRejection.errors.join('\n')
  );
  assert.ok(
    missedRejection.errors.some(
      (error) =>
        error.startsWith('[guardrail-rejections]') &&
        error.includes('meta-commentary-et')
    ),
    missedRejection.errors.join('\n')
  );
  const rejectionCheck = missedRejection.checks.find(
    (check) => check.name === 'guardrail-rejections'
  );
  assert.equal(rejectionCheck?.summary, 'checked=8');
});

test('offline gate rejects SEA third-language script references injected into a dataset copy', () => {
  const seaDir = copyDatasetToTemp();
  try {
    rewriteFirstCase(path.join(seaDir, 'cases', 'en-th.jsonl'), (record) => {
      record.references = ['ສະບາຍດີ'];
    });
    const result = runOfflineEvalGate(seaDir);
    assert.equal(result.ok, false);
    assert.ok(
      result.errors.some(
        (error) =>
          error.startsWith('[scorer-references]') &&
          /scriptOk=false|passed=false/.test(error)
      ),
      result.errors.join('\n')
    );
  } finally {
    fs.rmSync(seaDir, { recursive: true, force: true });
  }
});

test('offline gate catches permissive scorer overrides for wrong-script, Thai gender, and Finnish leakage invariants', () => {
  const permissive = runOfflineEvalGate(EVALS_DIR, {
    scoreDeterministic: (params) => {
      const real = scoreDeterministic(params);
      if (params.outputText === 'Send me the location on LINE please.') {
        return { ...real, scriptOk: true, passed: true };
      }
      if (params.outputText === 'ส่งโลเคชั่นมาใน LINE หน่อยได้ไหมค่ะ') {
        return {
          ...real,
          genderParticle: { ...real.genderParticle, ok: true, found: [] },
          passed: true,
        };
      }
      if (params.outputText === 'Minä en ole täällä.') {
        return {
          ...real,
          finnishLeakage: { ok: true, hits: [] },
          passed: true,
        };
      }
      return real;
    },
  });
  assert.equal(permissive.ok, false);
  for (const expected of [
    'wrong target script must fail scoring',
    'wrong target script did not set scriptOk=false',
    'male speaker with ค่ะ ending must fail genderParticle',
    'gender particle mismatch must fail scoring',
    'Finnish leakage was not detected in Estonian output',
    'Finnish leakage output must fail scoring',
  ]) {
    assert.ok(
      permissive.errors.some(
        (error) => error.startsWith('[scorer-invariants]') && error.includes(expected)
      ),
      `expected [scorer-invariants] error containing "${expected}" in:\n${permissive.errors.join('\n')}`
    );
  }
});

function makeDatasetResult(
  cases: ResolvedEvalCase[],
  overrides: Partial<DatasetLoadResult> = {}
): DatasetLoadResult {
  return {
    cases,
    errors: [],
    hash: 'a'.repeat(64),
    files: [...REQUIRED_FILES],
    ...overrides,
  };
}

test('offline gate returns a single failed schema check when loadDataset throws', () => {
  const result = runOfflineEvalGate('/tmp/never-read', {
    loadDataset: () => {
      throw new Error('boom dataset read');
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.datasetHash, '');
  assert.deepEqual(result.files, []);
  assert.equal(result.caseCount, 0);
  assert.equal(result.referenceCount, 0);
  assert.deepEqual(result.pairCounts, {});
  assert.equal(result.checks.length, 1);
  assert.equal(result.checks[0]?.name, 'dataset-schema');
  assert.deepEqual(result.checks[0]?.errors, [
    'dataset load threw: boom dataset read',
  ]);
  assert.deepEqual(result.errors, [
    '[dataset-schema] dataset load threw: boom dataset read',
  ]);
  const formatted = formatOfflineEvalGateResult(result);
  assert.match(formatted, /Offline eval gate FAILED/);
  assert.match(formatted, /Check dataset-schema: FAIL/);
  assert.match(formatted, /Errors:\n  - \[dataset-schema\] dataset load threw/);
});

test('offline gate detects reload hash/count drift and a non-hex dataset hash', () => {
  const validCases = [
    makeResolvedCase({ id: 'en-to-th', sourceLang: 'en', targetLang: 'th', partnerLanguage: 'en' }),
    makeResolvedCase({ id: 'th-to-en', sourceLang: 'th', targetLang: 'en', partnerLanguage: 'en' }),
    makeResolvedCase({ id: 'et-to-th', sourceLang: 'et', targetLang: 'th', partnerLanguage: 'et' }),
    makeResolvedCase({ id: 'th-to-et', sourceLang: 'th', targetLang: 'et', partnerLanguage: 'et' }),
  ];
  const first = makeDatasetResult(validCases);
  const second = makeDatasetResult(validCases.slice(0, 2), {
    hash: 'b'.repeat(64),
  });
  let calls = 0;
  const drift = runOfflineEvalGate('/tmp/drift', {
    loadDataset: () => (calls++ === 0 ? first : second),
  });
  assert.equal(drift.ok, false);
  assert.equal(drift.caseCount, 4);
  assert.equal(drift.datasetHash, 'a'.repeat(64));
  assert.equal(drift.checks.length, 1);
  assert.equal(drift.pairCounts['en-th'], 2);
  assert.equal(drift.pairCounts['et-th'], 2);
  assert.ok(drift.errors.includes('[dataset-schema] dataset hash is not deterministic across reloads'));
  assert.ok(drift.errors.includes('[dataset-schema] dataset case count changed across reloads'));

  const badHash = runOfflineEvalGate('/tmp/hash', {
    loadDataset: () => makeDatasetResult(validCases, { hash: 'not-a-hash' }),
  });
  assert.equal(badHash.ok, false);
  assert.ok(
    badHash.errors.includes(
      '[dataset-schema] dataset hash is not a 64-character SHA-256 hex digest'
    )
  );
});

test('offline gate reports zero-case, missing-file, invalid pair/status/id/reference errors', () => {
  const empty = runOfflineEvalGate('/tmp/empty', {
    loadDataset: () => makeDatasetResult([], { hash: 'c'.repeat(64), files: [] }),
  });
  assert.equal(empty.ok, false);
  for (const needle of [
    'missing required dataset file cases/en-th.jsonl',
    'missing required dataset file cases/et-th.jsonl',
    'missing required dataset file cases/personal.jsonl',
    'dataset contains no cases',
    'dataset pair en-th: no cases loaded',
    'dataset pair et-th: no cases loaded',
    'dataset direction en-to-th: no cases loaded',
    'dataset direction th-to-en: no cases loaded',
    'dataset direction et-to-th: no cases loaded',
    'dataset direction th-to-et: no cases loaded',
    'dataset has no translated cases',
  ]) {
    assert.ok(
      empty.errors.some((error) => error.includes(needle)),
      `missing ${needle} in:\n${empty.errors.join('\n')}`
    );
  }

  const base = makeResolvedCase({ id: 'dup' });
  const badCases: ResolvedEvalCase[] = [
    {
      ...base,
      id: 'dup',
      sourceLang: 'en',
      targetLang: 'et',
      partnerLanguage: 'et',
      references: 'not-an-array' as unknown as string[],
    },
    {
      ...base,
      id: 'dup',
      expectedStatus: 'bogus' as ResolvedEvalCase['expectedStatus'],
      references: ['', 'ok'],
    },
    {
      ...base,
      id: 'many-refs',
      sourceLang: 'et',
      targetLang: 'th',
      partnerLanguage: 'et',
      references: ['a', 'b', 'c', 'd', 'e', 'f'],
    },
    {
      ...base,
      id: 'no-refs',
      references: [],
    },
  ];
  const malformed = runOfflineEvalGate('/tmp/bad', {
    loadDataset: () => makeDatasetResult(badCases),
  });
  assert.equal(malformed.ok, false);
  for (const needle of [
    'duplicate case id "dup" at index 1 (first at index 0)',
    'case dup: unsupported language pair en-et',
    'case dup: unsupported expectedStatus bogus',
    'case dup: references must be an array',
    'case dup: reference[0] must be a non-empty string',
    'case no-refs: translated case has no references',
    'case many-refs: references exceed 5 entries',
  ]) {
    assert.ok(
      malformed.errors.some((error) => error.includes(needle)),
      `missing ${needle} in:\n${malformed.errors.join('\n')}`
    );
  }
});

test('offline gate reports wrong guardrail rejection reasons and empty rejection details', () => {
  const result = runOfflineEvalGate(EVALS_DIR, {
    evaluateTranslationGuardrail: (params) => {
      const real = evaluateTranslationGuardrail(params);
      if (!real.ok) {
        return (
          params.outputText.trim()
            ? { ok: false, reason: 'wrong_reason', detail: '   ' }
            : { ok: false, reason: 'empty_output', detail: '' }
        ) as unknown as ReturnType<typeof evaluateTranslationGuardrail>;
      }
      return real;
    },
  });
  assert.equal(result.ok, false);
  assert.ok(
    result.errors.some(
      (error) =>
        error.startsWith('[guardrail-rejections]') &&
        error.includes('expected reason') &&
        error.includes('got wrong_reason')
    ),
    result.errors.join('\n')
  );
  assert.ok(
    result.errors.some(
      (error) =>
        error.startsWith('[guardrail-rejections]') &&
        error.includes('rejection detail is empty')
    ),
    result.errors.join('\n')
  );
  assert.ok(
    result.errors.some(
      (error) =>
        error.startsWith('[guardrail-rejections]') &&
        error.includes('fixture empty-output') &&
        error.includes('expected rejection empty_output, got ok')
    ) === false,
    'empty_output branch still reports the expected reason when supplied'
  );
  assert.equal(result.checks.length, 7);
});

function runEvalScript(
  script: string,
  args: string[],
  envOverrides: Record<string, string | undefined> = {}
) {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const [key, value] of Object.entries(envOverrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return spawnSync(process.execPath, ['--import', 'tsx', script, ...args], {
    cwd: path.resolve(EVALS_DIR, '..'),
    env,
    encoding: 'utf8',
    timeout: 30_000,
  });
}

const VALIDATE_SCRIPT = path.join(EVALS_DIR, 'validate.ts');

test('validate.ts prints help and rejects unknown flags, positionals, and missing datasets', () => {
  const help = runEvalScript(VALIDATE_SCRIPT, ['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Khuu eval dataset validator/);
  assert.match(help.stdout, /--offline-gate/);

  const shortHelp = runEvalScript(VALIDATE_SCRIPT, ['-h']);
  assert.equal(shortHelp.status, 0);
  assert.match(shortHelp.stdout, /Usage:/);

  const unknown = runEvalScript(VALIDATE_SCRIPT, ['--bogus']);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /error: unknown flag --bogus/);

  const positional = runEvalScript(VALIDATE_SCRIPT, ['extra']);
  assert.equal(positional.status, 1);
  assert.match(positional.stderr, /unexpected positional arguments: extra/);

  const missing = runEvalScript(VALIDATE_SCRIPT, [
    '--dataset',
    path.join(EVALS_DIR, 'does-not-exist'),
  ]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Dataset validation FAILED/);
  assert.match(missing.stderr, /cases directory not found/);
});

test('validate.ts prints dataset summary and honors KHUU_EVAL_DATA_DIR', () => {
  const result = runEvalScript(VALIDATE_SCRIPT, [], {
    KHUU_EVAL_DATA_DIR: EVALS_DIR,
  });
  assert.equal(result.status, 0, result.stderr);
  for (const expected of [
    `Dataset OK: ${EVALS_DIR}`,
    'Files: en-th.jsonl, et-th.jsonl, personal.jsonl',
    'Cases: ',
    'Hash: ',
    'Language pairs: ',
    'Directions: ',
    'Tones: ',
    'Expected status: ',
    'Tags: ',
    'Audio cases: ',
    'Judge-able translated cases: ',
  ]) {
    assert.ok(
      result.stdout.includes(expected),
      `missing ${expected} in:\n${result.stdout}`
    );
  }
});

test('validate.ts --check-audio reports missing and invalid WAV files and passes valid audio', () => {
  const badDir = fs.mkdtempSync(path.join(os.tmpdir(), 'khuu-validate-audio-bad-'));
  const goodDir = fs.mkdtempSync(path.join(os.tmpdir(), 'khuu-validate-audio-good-'));
  try {
    fs.mkdirSync(path.join(badDir, 'cases'));
    fs.mkdirSync(path.join(badDir, 'audio'));
    fs.writeFileSync(
      path.join(badDir, 'audio', 'bad.wav'),
      buildTestWav({ sampleRate: 44_100 })
    );
    const badLines = [
      JSON.stringify({
        id: 'missing-audio',
        sourceLang: 'en',
        sourceText: 'Hello',
        references: ['สวัสดี'],
        audio: 'audio/missing.wav',
      }),
      JSON.stringify({
        id: 'bad-audio',
        sourceLang: 'en',
        sourceText: 'Hello',
        references: ['สวัสดี'],
        audio: 'audio/bad.wav',
      }),
    ];
    fs.writeFileSync(
      path.join(badDir, 'cases', 'test.jsonl'),
      badLines.join('\n')
    );
    const bad = runEvalScript(VALIDATE_SCRIPT, [
      '--dataset',
      badDir,
      '--check-audio',
    ]);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /Dataset validation FAILED/);
    assert.match(bad.stderr, /cases\/missing-audio: audio file not found: audio\/missing\.wav/);
    assert.match(bad.stderr, /cases\/bad-audio: invalid audio audio\/bad\.wav/);
    assert.match(bad.stderr, /ffmpeg -i input/);

    fs.mkdirSync(path.join(goodDir, 'cases'));
    fs.mkdirSync(path.join(goodDir, 'audio'));
    fs.writeFileSync(
      path.join(goodDir, 'audio', 'ok.wav'),
      buildTestWav({ samples: 320 })
    );
    fs.writeFileSync(
      path.join(goodDir, 'cases', 'test.jsonl'),
      JSON.stringify({
        id: 'good-audio',
        sourceLang: 'en',
        sourceText: 'Hello',
        references: ['สวัสดี'],
        audio: 'audio/ok.wav',
      })
    );
    const good = runEvalScript(VALIDATE_SCRIPT, [
      '--dataset',
      goodDir,
      '--check-audio',
    ]);
    assert.equal(good.status, 0, good.stderr);
    assert.match(good.stdout, /Dataset OK:/);
    assert.match(good.stdout, /Audio cases: 1/);
  } finally {
    fs.rmSync(badDir, { recursive: true, force: true });
    fs.rmSync(goodDir, { recursive: true, force: true });
  }
});

test('validate.ts --offline-gate passes the seed dataset and fails incomplete dataset copies', () => {
  const pass = runEvalScript(VALIDATE_SCRIPT, [
    '--dataset',
    EVALS_DIR,
    '--offline-gate',
  ]);
  assert.equal(pass.status, 0, pass.stderr);
  assert.match(pass.stdout, /Offline eval gate PASS:/);
  assert.match(pass.stdout, /Check dataset-schema: PASS/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khuu-validate-gate-'));
  try {
    fs.mkdirSync(path.join(dir, 'cases'));
    fs.writeFileSync(
      path.join(dir, 'cases', 'only.jsonl'),
      JSON.stringify({
        id: 'only-case',
        sourceLang: 'en',
        sourceText: 'Hello',
        references: ['สวัสดี'],
      })
    );
    const fail = runEvalScript(VALIDATE_SCRIPT, [
      '--dataset',
      dir,
      '--offline-gate',
    ]);
    assert.equal(fail.status, 1);
    assert.match(fail.stderr, /Offline eval gate FAILED:/);
    assert.match(fail.stderr, /missing required dataset file cases\/en-th\.jsonl/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

