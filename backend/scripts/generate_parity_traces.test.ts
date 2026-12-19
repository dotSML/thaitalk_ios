import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BACKEND_DIR = path.join(ROOT, 'backend');
const FIXTURES_DIR = path.join(
  ROOT,
  'Packages',
  'KhuuCore',
  'Tests',
  'KhuuCoreTests',
  'Fixtures'
);

const CATEGORIES = [
  'soniox_assembler',
  'duplex_echo_sequencer',
  'session_lifecycle',
  'gathering_registry',
  'speaker_memory',
  'manual_resilience',
  'walkie_logic',
  'live_speech_gate',
  'echo_shield',
  'translation_guardrail',
  'uncertain_text',
  'live_turn_buffer',
  'live_turn_language',
] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

test('golden parity fixtures cover every category with valid schema and >=500 multi-turn scenarios', () => {
  const scenarioIds = new Set<string>();
  const scenarioSeeds = new Map<string, number>();
  const scenarioSteps = new Map<string, number[]>();
  let totalLines = 0;

  for (const category of CATEGORIES) {
    const file = path.join(FIXTURES_DIR, `${category}.jsonl`);
    assert.ok(fs.existsSync(file), `missing fixture file ${category}.jsonl`);
    const lines = fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter((line) => line.trim().length > 0);
    assert.ok(lines.length > 0, `${category}.jsonl is empty`);

    for (const [index, line] of lines.entries()) {
      const label = `${category}.jsonl:${index + 1}`;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch (error) {
        assert.fail(`${label} invalid JSON: ${String(error)}`);
      }
      assert.ok(isPlainObject(parsed), `${label} must be a JSON object`);
      const entry: Record<string, unknown> = parsed;
      assert.equal(entry.version, 1, `${label} version must be 1`);
      assert.equal(entry.category, category, `${label} category mismatch`);
      assert.equal(typeof entry.scenarioId, 'string', `${label} scenarioId must be a string`);
      const scenarioId = entry.scenarioId as string;
      assert.ok(scenarioId.length > 0, `${label} empty scenarioId`);
      assert.match(scenarioId, new RegExp(`^${category}_\\d{3}$`), `${label} scenarioId format`);
      assert.equal(typeof entry.seed, 'number', `${label} seed must be a number`);
      const seed = entry.seed as number;
      assert.ok(Number.isFinite(seed) && Number.isInteger(seed), `${label} seed must be a finite integer`);
      assert.equal(typeof entry.step, 'number', `${label} step must be a number`);
      const step = entry.step as number;
      assert.ok(
        Number.isFinite(step) && Number.isInteger(step) && step >= 0,
        `${label} step must be a nonnegative integer`
      );
      assert.ok(isPlainObject(entry.inputEvent), `${label} inputEvent must be an object`);
      assert.ok('expectedSnapshot' in entry, `${label} missing expectedSnapshot`);
      assert.ok(isPlainObject(entry.expectedSnapshot), `${label} expectedSnapshot must be an object`);
      assert.ok(Array.isArray(entry.expectedEffects), `${label} expectedEffects must be an array`);
      const expectedEffects = entry.expectedEffects as unknown[];
      assert.ok(
        expectedEffects.every((effect) => typeof effect === 'string'),
        `${label} expectedEffects entries must be strings`
      );

      if (!scenarioSeeds.has(scenarioId)) {
        assert.ok(!scenarioIds.has(scenarioId), `${label} duplicate scenarioId across categories`);
        scenarioSeeds.set(scenarioId, seed);
        scenarioIds.add(scenarioId);
      } else {
        assert.equal(scenarioSeeds.get(scenarioId), seed, `${label} scenario seed drifted between steps`);
      }
      const steps = scenarioSteps.get(scenarioId) ?? [];
      steps.push(step);
      scenarioSteps.set(scenarioId, steps);
      totalLines += 1;
    }
  }

  assert.ok(totalLines > 0, 'fixtures must contain steps');
  assert.ok(scenarioIds.size >= 500, `expected >=500 scenarios, got ${scenarioIds.size}`);
  for (const [scenarioId, steps] of scenarioSteps) {
    assert.ok(steps.length >= 3, `${scenarioId} is not multi-turn (${steps.length} steps)`);
    const sorted = [...steps].sort((a, b) => a - b);
    for (let i = 0; i < sorted.length; i += 1) {
      assert.equal(sorted[i], i, `${scenarioId} has non-sequential steps`);
    }
  }
});

test('generator runs under tsx and fixtures are drift-free', () => {
  const scriptPath = path.join(BACKEND_DIR, 'scripts', 'generate_parity_traces.ts');
  const tsxBin = path.join(
    BACKEND_DIR,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'tsx.cmd' : 'tsx'
  );
  const output = execFileSync(tsxBin, [scriptPath, '--check'], {
    cwd: BACKEND_DIR,
    encoding: 'utf8',
  });
  assert.match(output, /drift check passed/);
});
