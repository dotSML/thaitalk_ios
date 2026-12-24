import test from 'node:test';
import assert from 'node:assert/strict';
import {
  emitUsageTelemetry,
  formatUsageCountersForTelemetry,
  isUsageTelemetryEnabled,
  recordUsageSessionCounters,
  type UsageSessionStats,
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

test('usage telemetry formats per-session zero-PII counters compactly', () => {
  const stats: UsageSessionStats = {
    turns: 4,
    emptyTurns: 1,
    droppedTurns: 1,
    rescuedTurns: 0,
    polishedTurns: 1,
    trivialSkips: 1,
    sttRotations: 1,
    sttReconnects: 0,
    echoDrops: 1,
    ttsFallbacks: 0,
    aecFlips: 0,
    clauseSeals: 2,
    gatheringSpeakers: 0,
    gatheringClones: 0,
    gatheringCloneFails: 0,
    voiceOutputToggles: 0,
    sttLangHist: { th: 3, en: 1 },
    dropBreakdown: { echo: 1, phantom: 2 },
    sttProcLagMsMax: 420.6,
    ttsReconnects: 2,
    agentTextSafetyFires: 1,
    strayNoiseTokens: 5,
  };
  const fields = formatUsageCountersForTelemetry(stats);
  assert.equal(fields.sttLangHist, 'en=1,th=3');
  assert.equal(fields.dropBreakdown, 'echo=1,phantom=2');
  assert.equal(fields.sttProcLagMsMax, 421);
  assert.equal(fields.ttsReconnects, 2);
  assert.equal(fields.agentTextSafetyFires, 1);
  assert.equal(fields.strayNoiseTokens, 5);

  // Registered session counters are automatically merged into session_end telemetry.
  const lines: string[] = [];
  recordUsageSessionCounters('sid_abc', stats);
  const endLine = emitUsageTelemetry(
    'session_end',
    { sid: 'sid_abc', turns: 4, closeCode: 1000 },
    (entry) => lines.push(entry)
  );
  assert.ok(endLine);
  const parsed = JSON.parse(endLine.slice('[KhuuTelemetry] '.length)) as Record<
    string,
    unknown
  >;
  assert.equal(parsed.event, 'session_end');
  assert.equal(parsed.turns, 4);
  assert.equal(parsed.dropBreakdown, 'echo=1,phantom=2');
  assert.equal(parsed.sttProcLagMsMax, 421);
  assert.equal(parsed.ttsReconnects, 2);
  assert.equal(parsed.strayNoiseTokens, 5);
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

function makeStats(
  overrides: Partial<UsageSessionStats> = {}
): UsageSessionStats {
  return {
    turns: 0,
    emptyTurns: 0,
    droppedTurns: 0,
    rescuedTurns: 0,
    polishedTurns: 0,
    trivialSkips: 0,
    sttRotations: 0,
    sttReconnects: 0,
    echoDrops: 0,
    ttsFallbacks: 0,
    aecFlips: 0,
    clauseSeals: 0,
    gatheringSpeakers: 0,
    gatheringClones: 0,
    gatheringCloneFails: 0,
    voiceOutputToggles: 0,
    ...overrides,
  };
}

function parseTelemetryLine(line: string): Record<string, unknown> {
  return JSON.parse(line.slice('[KhuuTelemetry] '.length)) as Record<
    string,
    unknown
  >;
}

test('pending session counters evict oldest beyond 64, replace same sid, and clone histograms', () => {
  for (let i = 0; i < 65; i++) {
    recordUsageSessionCounters(
      `lru-${i}`,
      makeStats({ sttLangHist: { th: i + 1 } })
    );
  }
  const lines: string[] = [];
  const sink = (entry: string) => lines.push(entry);
  const evicted = emitUsageTelemetry('session_end', { sid: 'lru-0' }, sink);
  assert.ok(evicted);
  const evictedParsed = parseTelemetryLine(evicted);
  assert.equal('sttLangHist' in evictedParsed, false);
  const kept = emitUsageTelemetry('session_end', { sid: 'lru-64' }, sink);
  assert.ok(kept);
  assert.equal(parseTelemetryLine(kept).sttLangHist, 'th=65');

  const noSnapshot = emitUsageTelemetry(
    'session_end',
    { sid: 'never-registered-sid', turns: 2 },
    sink
  );
  assert.ok(noSnapshot);
  const noSnapshotParsed = parseTelemetryLine(noSnapshot);
  assert.equal(noSnapshotParsed.turns, 2);
  assert.equal('sttLangHist' in noSnapshotParsed, false);
  assert.equal('dropBreakdown' in noSnapshotParsed, false);

  recordUsageSessionCounters(undefined, makeStats());
  recordUsageSessionCounters('', makeStats());
  recordUsageSessionCounters(123 as unknown as string, makeStats());
  const emptySid = emitUsageTelemetry('session_end', { sid: '' }, sink);
  assert.ok(emptySid);
  assert.equal('sttLangHist' in parseTelemetryLine(emptySid), false);

  const stats = makeStats({
    sttLangHist: { th: 2 },
    dropBreakdown: { echo: 1 },
    sttProcLagMsMax: 12.6,
  });
  recordUsageSessionCounters('clone-sid', stats);
  stats.sttLangHist!.th = 99;
  stats.dropBreakdown!.echo = 99;
  stats.turns = 99;
  stats.sttProcLagMsMax = 999;
  const cloned = emitUsageTelemetry('session_end', { sid: 'clone-sid' }, sink);
  assert.ok(cloned);
  const clonedParsed = parseTelemetryLine(cloned);
  assert.equal(clonedParsed.sttLangHist, 'th=2');
  assert.equal(clonedParsed.dropBreakdown, 'echo=1');
  assert.equal(clonedParsed.sttProcLagMsMax, 13);
  const secondEmit = emitUsageTelemetry(
    'session_end',
    { sid: 'clone-sid' },
    sink
  );
  assert.ok(secondEmit);
  assert.equal('sttLangHist' in parseTelemetryLine(secondEmit), false);

  recordUsageSessionCounters(
    'replace-sid',
    makeStats({ sttLangHist: { th: 1 }, dropBreakdown: { echo: 1 } })
  );
  recordUsageSessionCounters(
    'replace-sid',
    makeStats({ sttLangHist: { en: 3 }, dropBreakdown: { phantom: 2 } })
  );
  const replacement = emitUsageTelemetry(
    'session_end',
    { sid: 'replace-sid' },
    sink
  );
  assert.ok(replacement);
  const replacementParsed = parseTelemetryLine(replacement);
  assert.equal(replacementParsed.sttLangHist, 'en=3');
  assert.equal(replacementParsed.dropBreakdown, 'phantom=2');
  assert.equal(lines.length, 7);
});

test('emitUsageTelemetry filters non-finite numbers, formats histograms, and lets sinks bypass env gates', () => {
  const fields = formatUsageCountersForTelemetry(
    makeStats({
      sttLangHist: {
        en: 2,
        th: 0,
        fr: Number.NaN,
        de: Number.POSITIVE_INFINITY,
        ja: -1,
      },
      dropBreakdown: undefined,
      sttProcLagMsMax: Number.NaN,
      ttsReconnects: Number.POSITIVE_INFINITY,
      agentTextSafetyFires: -1.2,
      strayNoiseTokens: 2.6,
    })
  );
  assert.equal(fields.sttLangHist, 'en=2');
  assert.equal(fields.dropBreakdown, '');
  assert.ok(Number.isNaN(fields.sttProcLagMsMax));
  assert.equal(fields.ttsReconnects, Number.POSITIVE_INFINITY);
  assert.equal(fields.agentTextSafetyFires, -1);
  assert.equal(fields.strayNoiseTokens, 3);

  recordUsageSessionCounters(
    'nonfinite-counters',
    makeStats({
      sttLangHist: { th: 1 },
      sttProcLagMsMax: Number.NaN,
      ttsReconnects: Number.POSITIVE_INFINITY,
      agentTextSafetyFires: 2,
      strayNoiseTokens: 3,
    })
  );
  const lines: string[] = [];
  const line = emitUsageTelemetry(
    'session_end',
    { sid: 'nonfinite-counters', turns: 4 },
    (entry) => lines.push(entry)
  );
  assert.ok(line);
  const parsed = parseTelemetryLine(line);
  assert.equal(parsed.sttLangHist, 'th=1');
  assert.equal(parsed.agentTextSafetyFires, 2);
  assert.equal(parsed.strayNoiseTokens, 3);
  assert.equal(parsed.turns, 4);
  assert.equal('sttProcLagMsMax' in parsed, false);
  assert.equal('ttsReconnects' in parsed, false);

  recordUsageSessionCounters(
    'override-counters',
    makeStats({ sttLangHist: { th: 1 }, sttProcLagMsMax: 10.6 })
  );
  const overrideLine = emitUsageTelemetry(
    'session_end',
    {
      sid: 'override-counters',
      sttLangHist: 'explicit',
      sttProcLagMsMax: 99,
    },
    (entry) => lines.push(entry)
  );
  assert.ok(overrideLine);
  const overrideParsed = parseTelemetryLine(overrideLine);
  assert.equal(overrideParsed.sttLangHist, 'explicit');
  assert.equal(overrideParsed.sttProcLagMsMax, 99);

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
    const sinkLines: string[] = [];
    const sinkLine = emitUsageTelemetry(
      'turn',
      {
        finite: 1.25,
        negative: -0.04,
        nanValue: Number.NaN,
        infValue: Number.POSITIVE_INFINITY,
        negInfValue: Number.NEGATIVE_INFINITY,
        bool: true,
        text: 'ok',
        nil: null,
        undef: undefined,
        zero: 0,
        big: -3,
      },
      (entry) => sinkLines.push(entry)
    );
    assert.ok(sinkLine);
    assert.deepEqual(sinkLines, [sinkLine]);
    assert.equal(logs.length, 0);
    const sanitized = parseTelemetryLine(sinkLine);
    assert.equal(sanitized.finite, 1.3);
    assert.equal(sanitized.negative, 0);
    assert.equal(sanitized.bool, true);
    assert.equal(sanitized.text, 'ok');
    assert.equal(sanitized.nil, null);
    assert.equal(sanitized.zero, 0);
    assert.equal(sanitized.big, -3);
    for (const dropped of ['nanValue', 'infValue', 'negInfValue', 'undef']) {
      assert.equal(dropped in sanitized, false);
    }
    assert.equal(emitUsageTelemetry('turn', { a: 1 }), null);
    assert.equal(logs.length, 0);

    process.env.KHUU_TELEMETRY_LOGS = ' TRUE ';
    assert.equal(isUsageTelemetryEnabled(), true);
    process.env.KHUU_TELEMETRY_LOGS = ' False ';
    assert.equal(isUsageTelemetryEnabled(), false);
  } finally {
    console.info = origInfo;
    if (prevTelemetry === undefined) delete process.env.KHUU_TELEMETRY_LOGS;
    else process.env.KHUU_TELEMETRY_LOGS = prevTelemetry;
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
  }
});
