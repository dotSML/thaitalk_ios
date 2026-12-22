import test from 'node:test';
import assert from 'node:assert/strict';
import {
  emitUsageTelemetry,
  isUsageTelemetryEnabled,
} from './usageTelemetry.ts';

test('usage telemetry formats single-line JSON, strips undefined, rounds numbers, and never requires raw-text fields', () => {
  const lines: string[] = [];
  const line = emitUsageTelemetry(
    'turn',
    {
      sid: 'abcd1234',
      turnId: 7,
      mode: 'manual',
      src: 'en',
      tgt: 'th',
      inChars: 12,
      outChars: 18,
      mtTtftMs: 123.456,
      empty: false,
      guardrail: null,
      omitted: undefined,
      nanValue: Number.NaN,
    },
    (entry) => lines.push(entry)
  );
  assert.ok(line);
  assert.equal(lines.length, 1);
  assert.equal(lines[0], line);
  assert.equal(line.includes('\n'), false);
  assert.ok(line.startsWith('[KhuuTelemetry] '));
  const parsed = JSON.parse(line.slice('[KhuuTelemetry] '.length)) as Record<
    string,
    unknown
  >;
  assert.equal(parsed.event, 'turn');
  assert.equal(typeof parsed.ts, 'string');
  assert.equal(Number.isNaN(Date.parse(String(parsed.ts))), false);
  assert.equal(parsed.sid, 'abcd1234');
  assert.equal(parsed.turnId, 7);
  assert.equal(parsed.inChars, 12);
  assert.equal(parsed.outChars, 18);
  assert.equal(parsed.mtTtftMs, 123.5);
  assert.equal(parsed.empty, false);
  assert.equal(parsed.guardrail, null);
  assert.equal('omitted' in parsed, false);
  assert.equal('nanValue' in parsed, false);
  assert.equal('transcript' in parsed, false);
  assert.equal('translatedText' in parsed, false);
  assert.equal('speakerName' in parsed, false);
  assert.equal('glossary' in parsed, false);
});

test('usage telemetry respects env overrides and stays silent by default in tests', () => {
  const prevTelemetry = process.env.KHUU_TELEMETRY_LOGS;
  const prevNodeEnv = process.env.NODE_ENV;
  const logs: string[] = [];
  const origInfo = console.info;
  console.info = (...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  };
  try {
    process.env.NODE_ENV = 'test';
    delete process.env.KHUU_TELEMETRY_LOGS;
    assert.equal(isUsageTelemetryEnabled(), false);
    assert.equal(emitUsageTelemetry('session_start', { sid: 's' }), null);
    assert.equal(logs.length, 0);

    process.env.KHUU_TELEMETRY_LOGS = '1';
    assert.equal(isUsageTelemetryEnabled(), true);
    const emitted = emitUsageTelemetry('session_start', { sid: 's', mode: 'auto' });
    assert.ok(emitted?.startsWith('[KhuuTelemetry] '));
    assert.equal(logs.length, 1);

    process.env.KHUU_TELEMETRY_LOGS = 'true';
    assert.equal(isUsageTelemetryEnabled(), true);

    process.env.KHUU_TELEMETRY_LOGS = '0';
    assert.equal(isUsageTelemetryEnabled(), false);
    process.env.KHUU_TELEMETRY_LOGS = 'false';
    assert.equal(isUsageTelemetryEnabled(), false);
  } finally {
    console.info = origInfo;
    if (prevTelemetry === undefined) delete process.env.KHUU_TELEMETRY_LOGS;
    else process.env.KHUU_TELEMETRY_LOGS = prevTelemetry;
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
  }
});
