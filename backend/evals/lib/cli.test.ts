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

test('parseCliArgs handles -h, empty --, flag-like values, and empty inline values', () => {
  const parsed = parseCliArgs(
    ['-h', '--tier', 'live', '--variants=', '--tier=auto'],
    { booleans: ['help', 'judge'], values: ['tier', 'variants'] }
  );
  assert.deepEqual(parsed.errors, []);
  assert.equal(cliGetBool(parsed, 'help'), true);
  assert.deepEqual(cliGetAll(parsed, 'tier'), ['live', 'auto']);
  assert.equal(cliGetOne(parsed, 'tier'), 'auto');
  assert.deepEqual(cliGetAll(parsed, 'variants'), ['']);
  assert.equal(cliGetOne(parsed, 'variants'), '');
  assert.deepEqual(parsed.positionals, []);

  const emptyFlag = parseCliArgs(['--'], { booleans: [], values: [] });
  assert.deepEqual(emptyFlag.errors, ['invalid argument "--"']);
  assert.equal(emptyFlag.flags.size, 0);

  const flagLike = parseCliArgs(['--tier', '--judge', '--nope=1'], {
    booleans: ['judge'],
    values: ['tier'],
  });
  assert.deepEqual(flagLike.errors, [
    '--tier requires a value',
    'unknown flag --nope',
  ]);
  assert.equal(flagLike.flags.get('judge'), true);
});

test('cli accessors handle missing, boolean-only, empty-array, and comma tokens', () => {
  const parsed = parseCliArgs(['--flag', '--one', 'a', '--one', 'b'], {
    booleans: ['flag'],
    values: ['one'],
  });
  assert.equal(cliGetOne(parsed, 'missing'), undefined);
  assert.deepEqual(cliGetAll(parsed, 'missing'), []);
  assert.equal(cliGetOne(parsed, 'flag'), undefined);
  assert.deepEqual(cliGetAll(parsed, 'flag'), []);
  assert.equal(cliGetBool(parsed, 'flag'), true);
  assert.equal(cliGetBool(parsed, 'one'), false);
  assert.equal(cliGetOne(parsed, 'one'), 'b');

  const emptyArrayParsed = {
    flags: new Map<string, string[] | true>([['empty', []]]),
    positionals: [],
    errors: [],
  };
  assert.equal(cliGetOne(emptyArrayParsed, 'empty'), undefined);
  assert.deepEqual(cliGetAll(emptyArrayParsed, 'empty'), []);
  assert.deepEqual(splitCommaTokens([' a, ,b ', '', 'a']), ['a', 'b', 'a']);
});

test('parseIntFlag accepts exact bounds and rejects one-off or malformed integers', () => {
  const parse = (value: string) =>
    parseIntFlag(
      parseCliArgs(['--n', value], { booleans: [], values: ['n'] }),
      'n',
      { fallback: 5, min: -2, max: 10 }
    );
  assert.deepEqual(parse('-2'), { value: -2 });
  assert.deepEqual(parse('10'), { value: 10 });
  assert.deepEqual(parse(' 3 '), { value: 3 });
  assert.deepEqual(parse('007'), { value: 7 });
  assert.match(parse('-3').error ?? '', /between -2 and 10/);
  assert.equal(parse('-3').value, 5);
  assert.match(parse('11').error ?? '', /between -2 and 10/);
  assert.match(parse('+3').error ?? '', /must be an integer/);
  assert.match(parse('3.0').error ?? '', /must be an integer/);
  assert.match(parse('').error ?? '', /must be an integer/);
});

