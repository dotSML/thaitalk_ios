import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import test from 'node:test';
import {
  formatOfflineEvalGateResult,
  runOfflineEvalGate,
} from './offlineGate.ts';
import { scoreDeterministic } from './scorers.ts';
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

