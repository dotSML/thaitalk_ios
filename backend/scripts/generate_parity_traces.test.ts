import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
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
];

test('golden parity fixtures cover every category with >=500 multi-turn scenarios', () => {
  const scenarioIds = new Set<string>();
  const scenarioSteps = new Map<string, number[]>();

  for (const category of CATEGORIES) {
    const file = path.join(FIXTURES_DIR, `${category}.jsonl`);
    assert.ok(fs.existsSync(file), `missing fixture file ${category}.jsonl`);
    const lines = fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter((line) => line.trim().length > 0);
    assert.ok(lines.length > 0, `${category}.jsonl is empty`);
    for (const line of lines) {
      const entry = JSON.parse(line);
      assert.equal(entry.version, 1);
      assert.equal(entry.category, category);
      assert.equal(typeof entry.scenarioId, 'string');
      assert.equal(typeof entry.seed, 'number');
      assert.equal(typeof entry.step, 'number');
      assert.ok(entry.inputEvent && typeof entry.inputEvent === 'object');
      assert.ok('expectedSnapshot' in entry);
      assert.ok(Array.isArray(entry.expectedEffects));
      scenarioIds.add(entry.scenarioId);
      const steps = scenarioSteps.get(entry.scenarioId) ?? [];
      steps.push(entry.step);
      scenarioSteps.set(entry.scenarioId, steps);
    }
  }

  assert.ok(scenarioIds.size >= 500, `expected >=500 scenarios, got ${scenarioIds.size}`);
  for (const [scenarioId, steps] of scenarioSteps) {
    assert.ok(steps.length >= 3, `${scenarioId} is not multi-turn (${steps.length} steps)`);
    const sorted = [...steps].sort((a, b) => a - b);
    for (let i = 0; i < sorted.length; i++) {
      assert.equal(sorted[i], i, `${scenarioId} has non-sequential steps`);
    }
  }
});
