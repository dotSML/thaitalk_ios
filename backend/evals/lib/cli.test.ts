import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cliGetAll,
  cliGetBool,
  cliGetOne,
  parseIntFlag,
  parseCliArgs,
  splitCommaTokens,
} from './cli.ts';

test('parseCliArgs parses booleans, repeated values, inline values, and reports errors', () => {
  const parsed = parseCliArgs(
    ['--tier', 'live', '--judge', '--variants=a,b', '--variants', 'c', 'extra'],
    { booleans: ['judge'], values: ['tier', 'variants'] }
  );
  assert.deepEqual(parsed.errors, []);
  assert.equal(cliGetOne(parsed, 'tier'), 'live');
  assert.equal(cliGetBool(parsed, 'judge'), true);
  assert.deepEqual(cliGetAll(parsed, 'variants'), ['a,b', 'c']);
  assert.deepEqual(splitCommaTokens(cliGetAll(parsed, 'variants')), ['a', 'b', 'c']);
  assert.deepEqual(parsed.positionals, ['extra']);

  const bad = parseCliArgs(['--judge=yes', '--tier', '--nope'], {
    booleans: ['judge'],
    values: ['tier'],
  });
  assert.ok(bad.errors.some((e) => e.includes('--judge does not take a value')));
  assert.ok(bad.errors.some((e) => e.includes('--tier requires a value')));
  assert.ok(bad.errors.some((e) => e.includes('unknown flag --nope')));
});

test('parseIntFlag validates integer bounds and fallbacks', () => {
  const parsed = parseCliArgs(['--repeats', '3'], {
    booleans: [],
    values: ['repeats'],
  });
  assert.equal(
    parseIntFlag(parsed, 'repeats', { fallback: 1, min: 1, max: 10 }).value,
    3
  );
  assert.equal(
    parseIntFlag(parsed, 'missing', { fallback: 5, min: 1, max: 10 }).value,
    5
  );
  const bad = parseCliArgs(['--repeats', '99'], {
    booleans: [],
    values: ['repeats'],
  });
  assert.match(
    parseIntFlag(bad, 'repeats', { fallback: 1, min: 1, max: 10 }).error ?? '',
    /between 1 and 10/
  );
  const notNumber = parseCliArgs(['--repeats', 'abc'], {
    booleans: [],
    values: ['repeats'],
  });
  assert.match(
    parseIntFlag(notNumber, 'repeats', { fallback: 1, min: 1, max: 10 }).error ?? '',
    /must be an integer/
  );
});

