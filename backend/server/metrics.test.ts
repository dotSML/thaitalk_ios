import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createMetricsRegistry,
  defaultMetricsRegistry,
  escapePrometheusHelp,
  escapePrometheusLabelValue,
  evaluateMetricsAccess,
  formatPrometheusLabels,
  formatPrometheusNumber,
  isPrivateOrLoopbackIp,
  metricsLanguagePair,
  metricsRegistry,
  normalizeLanguagePairLabel,
  normalizeProviderLabel,
  resetDefaultMetrics,
  resolveMetricsToken,
  verifyMetricsToken,
} from './metrics.ts';

test('metrics registry renders deterministic Prometheus text exposition with sorted families', () => {
  const registry = createMetricsRegistry();
  const output = registry.render();

  const helpNames = output
    .split('\n')
    .filter((line) => line.startsWith('# HELP '))
    .map((line) => line.split(' ')[2]);
  assert.deepEqual(helpNames, [
    'khuu_guardrail_intervention_total',
    'khuu_live_ttft_ms',
    'khuu_soniox_reconnect_total',
    'khuu_turn_translation_duration_ms',
    'khuu_walkie_active_rooms',
    'khuu_ws_active_sessions',
  ]);

  assert.match(
    output,
    /# TYPE khuu_guardrail_intervention_total counter/
  );
  assert.match(output, /# TYPE khuu_live_ttft_ms histogram/);
  assert.match(output, /# TYPE khuu_soniox_reconnect_total counter/);
  assert.match(output, /# TYPE khuu_turn_translation_duration_ms histogram/);
  assert.match(output, /# TYPE khuu_walkie_active_rooms gauge/);
  assert.match(output, /# TYPE khuu_ws_active_sessions gauge/);
  assert.match(output, /^khuu_soniox_reconnect_total 0$/m);
  assert.match(output, /^khuu_ws_active_sessions 0$/m);
  assert.match(output, /^khuu_walkie_active_rooms 0$/m);
  assert.ok(output.endsWith('\n'));
  assert.equal(output, registry.render());
});

test('gauges and counters sanitize values and reset cleanly', () => {
  const registry = createMetricsRegistry();
  registry.setWsActiveSessions(7.9);
  registry.setWalkieActiveRooms(4);
  registry.incSonioxReconnect();
  registry.incSonioxReconnect();
  registry.incSonioxReconnect(2);
  registry.incSonioxReconnect(Number.NaN);
  registry.incSonioxReconnect(-5);

  let output = registry.render();
  assert.match(output, /^khuu_ws_active_sessions 7$/m);
  assert.match(output, /^khuu_walkie_active_rooms 4$/m);
  assert.match(output, /^khuu_soniox_reconnect_total 4$/m);

  registry.setWsActiveSessions(-2);
  registry.setWalkieActiveRooms(Number.POSITIVE_INFINITY);
  output = registry.render();
  assert.match(output, /^khuu_ws_active_sessions 0$/m);
  assert.match(output, /^khuu_walkie_active_rooms 0$/m);

  registry.reset();
  assert.equal(registry.render(), createMetricsRegistry().render());
});

test('latency histograms render sorted cumulative buckets, sums, counts, and bounded labels', () => {
  const registry = createMetricsRegistry({
    liveTtftBucketsMs: [300, 100, 300, Number.POSITIVE_INFINITY, -1, Number.NaN],
    turnTranslationDurationBucketsMs: [200, 50],
  });

  registry.observeLiveTtft('gemini', 'en-th', 50);
  registry.observeLiveTtft({
    provider: 'gemini',
    languagePair: 'th-en',
    ttftMs: 250,
  });
  registry.observeLiveTtft('gemini', 'en-th', 500);
  registry.observeLiveTtft('openrouter', 'et-th', 100);
  // Invalid observations must not corrupt counts or sums.
  registry.observeLiveTtft('gemini', 'en-th', Number.NaN);
  registry.observeLiveTtft('gemini', 'en-th', -1);
  registry.observeLiveTtft('gemini', 'en-th', Number.POSITIVE_INFINITY);
  // Unknown label values collapse into the bounded `other` bucket.
  registry.observeLiveTtft('evil"\nprovider', 'xx-yy', 42);

  registry.observeTurnTranslationDuration('anthropic', 'et-th', 200);
  registry.observeTurnTranslationDuration({
    provider: 'gemini',
    languagePair: 'th-et',
    durationMs: 25,
  });

  const output = registry.render();

  assert.match(
    output,
    /^khuu_live_ttft_ms_bucket\{language_pair="en-th",le="100",provider="gemini"\} 1$/m
  );
  assert.match(
    output,
    /^khuu_live_ttft_ms_bucket\{language_pair="en-th",le="300",provider="gemini"\} 2$/m
  );
  assert.match(
    output,
    /^khuu_live_ttft_ms_bucket\{language_pair="en-th",le="\+Inf",provider="gemini"\} 3$/m
  );
  assert.match(
    output,
    /^khuu_live_ttft_ms_sum\{language_pair="en-th",provider="gemini"\} 800$/m
  );
  assert.match(
    output,
    /^khuu_live_ttft_ms_count\{language_pair="en-th",provider="gemini"\} 3$/m
  );
  assert.match(
    output,
    /^khuu_live_ttft_ms_bucket\{language_pair="et-th",le="100",provider="openrouter"\} 1$/m
  );
  assert.match(
    output,
    /^khuu_live_ttft_ms_count\{language_pair="other",provider="other"\} 1$/m
  );
  assert.doesNotMatch(output, /evil/);
  assert.doesNotMatch(output, /xx-yy/);

  assert.match(
    output,
    /^khuu_turn_translation_duration_ms_bucket\{language_pair="et-th",le="50",provider="anthropic"\} 0$/m
  );
  assert.match(
    output,
    /^khuu_turn_translation_duration_ms_bucket\{language_pair="et-th",le="200",provider="anthropic"\} 1$/m
  );
  assert.match(
    output,
    /^khuu_turn_translation_duration_ms_bucket\{language_pair="et-th",le="\+Inf",provider="anthropic"\} 1$/m
  );
  assert.match(
    output,
    /^khuu_turn_translation_duration_ms_sum\{language_pair="et-th",provider="anthropic"\} 200$/m
  );
  assert.match(
    output,
    /^khuu_turn_translation_duration_ms_count\{language_pair="et-th",provider="anthropic"\} 1$/m
  );
  assert.match(
    output,
    /^khuu_turn_translation_duration_ms_count\{language_pair="et-th",provider="gemini"\} 1$/m
  );
  // Default buckets are used when custom buckets are absent.
  const defaults = createMetricsRegistry().render();
  assert.match(defaults, /# TYPE khuu_live_ttft_ms histogram/);
});

test('guardrail interventions normalize labels and preserve bounded cardinality', () => {
  const registry = createMetricsRegistry();
  registry.incGuardrailIntervention('gemini', 'meta_commentary');
  registry.incGuardrailIntervention({
    provider: 'openrouter',
    reason: 'length_ratio',
    action: 'rejected',
    amount: 2,
  });
  registry.incGuardrailIntervention({
    provider: 'gemini',
    reason: 'not-a-real-reason',
    action: 'made-up-action',
  });
  registry.incGuardrailIntervention({
    provider: 'gemini',
    reason: 'meta_commentary',
    amount: Number.NaN,
  });

  const output = registry.render();
  assert.match(
    output,
    /^khuu_guardrail_intervention_total\{action="rejected",provider="gemini",reason="meta_commentary"\} 1$/m
  );
  assert.match(
    output,
    /^khuu_guardrail_intervention_total\{action="rejected",provider="openrouter",reason="length_ratio"\} 2$/m
  );
  assert.match(
    output,
    /^khuu_guardrail_intervention_total\{action="other",provider="gemini",reason="other"\} 1$/m
  );
  assert.equal(normalizeProviderLabel('GEMINI'), 'gemini');
  assert.equal(normalizeProviderLabel('unknown-provider'), 'other');
  assert.equal(normalizeLanguagePairLabel('th-en'), 'en-th');
  assert.equal(normalizeLanguagePairLabel('et_th'), 'et-th');
  assert.equal(normalizeLanguagePairLabel('en-to-th'), 'other');
});

test('exposition escapes labels/help and sanitizes non-finite numbers', () => {
  assert.equal(
    escapePrometheusLabelValue('a"b\\c\nd'),
    'a\\"b\\\\c\\nd'
  );
  assert.equal(escapePrometheusHelp('line1\nline2\\end'), 'line1\\nline2\\\\end');
  assert.equal(
    formatPrometheusLabels({ z: 'line\nquote"slash\\', a: 'x' }),
    '{a="x",z="line\\nquote\\"slash\\\\"}'
  );
  assert.equal(formatPrometheusNumber(Number.NaN), 'NaN');
  assert.equal(formatPrometheusNumber(Number.POSITIVE_INFINITY), '+Inf');
  assert.equal(formatPrometheusNumber(Number.NEGATIVE_INFINITY), '-Inf');
  assert.equal(formatPrometheusNumber(-0), '0');
  assert.equal(formatPrometheusNumber(12.5), '12.5');
  assert.equal(formatPrometheusNumber(42), '42');
});

test('metrics auth helpers enforce bearer token and private/loopback IP policy', () => {
  assert.equal(resolveMetricsToken({}), '');
  assert.equal(
    resolveMetricsToken({
      METRICS_TOKEN: '  primary-token  ',
      KHUU_METRICS_TOKEN: 'fallback-token',
    }),
    'primary-token'
  );
  assert.equal(
    resolveMetricsToken({
      METRICS_TOKEN: '   ',
      KHUU_METRICS_TOKEN: '  fallback-token  ',
    }),
    'fallback-token'
  );
  assert.equal(verifyMetricsToken('secret', 'secret'), true);
  assert.equal(verifyMetricsToken(' secret ', 'secret'), true);
  assert.equal(verifyMetricsToken('wrong', 'secret'), false);
  assert.equal(verifyMetricsToken(null, 'secret'), false);
  assert.equal(verifyMetricsToken('', 'secret'), false);
  assert.equal(verifyMetricsToken('secret', ''), false);

  const privateIps = [
    '127.0.0.1',
    '127.8.9.10',
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.254',
    '192.168.1.20',
    '169.254.10.20',
    '::1',
    '::ffff:127.0.0.1',
    '::ffff:10.0.0.5',
    'fd00::1',
    'fc00::1',
    'fe80::1',
  ];
  for (const ip of privateIps) {
    assert.equal(isPrivateOrLoopbackIp(ip), true, `${ip} should be private`);
  }
  const publicIps = [
    '8.8.8.8',
    '172.32.0.1',
    '203.0.113.10',
    '2001:db8::1',
    '2606:4700:4700::1111',
    'unknown',
    '',
    'not-an-ip',
  ];
  for (const ip of publicIps) {
    assert.equal(isPrivateOrLoopbackIp(ip), false, `${ip} should be public`);
  }
});

test('metricsLanguagePair rejects empty, non-string, unknown, and malformed pairs', () => {
  assert.equal(metricsLanguagePair('en', 'th'), 'en-th');
  assert.equal(metricsLanguagePair(' th ', ' en '), 'en-th');
  assert.equal(metricsLanguagePair('ET', 'en'), 'en-et');
  assert.equal(metricsLanguagePair('th', 'et'), 'et-th');
  assert.equal(metricsLanguagePair('th', 'th'), 'other');
  assert.equal(metricsLanguagePair('xx', 'th'), 'other');
  assert.equal(metricsLanguagePair('th', 'xx'), 'other');
  assert.equal(metricsLanguagePair('en-US', 'th'), 'other');
  assert.equal(metricsLanguagePair('en-to-th', 'th'), 'other');
  assert.equal(metricsLanguagePair('', 'th'), 'other');
  assert.equal(metricsLanguagePair('   ', 'th'), 'other');
  assert.equal(metricsLanguagePair('en', ''), 'other');
  assert.equal(metricsLanguagePair(undefined, 'th'), 'other');
  assert.equal(metricsLanguagePair('en', null), 'other');
  assert.equal(metricsLanguagePair(123, 456), 'other');
  assert.equal(normalizeLanguagePairLabel(' en__th '), 'en-th');
  assert.equal(normalizeLanguagePairLabel(''), 'other');
  assert.equal(normalizeLanguagePairLabel(null), 'other');
});

test('invalid or empty custom histogram buckets fall back to defaults while sorted unique valid buckets are kept', () => {
  for (const invalid of [
    [],
    [Number.NaN, -1, Number.POSITIVE_INFINITY],
    'not-an-array' as unknown as readonly number[],
    null as unknown as readonly number[],
  ]) {
    const registry = createMetricsRegistry({
      liveTtftBucketsMs: invalid,
      turnTranslationDurationBucketsMs: invalid,
    });
    registry.observeLiveTtft('other', 'xx-yy', 10);
    registry.observeTurnTranslationDuration('other', 'xx-yy', 10);
    const output = registry.render();
    assert.match(output, /khuu_live_ttft_ms_bucket\{language_pair="other",le="25",provider="other"\} 1/);
    assert.match(output, /khuu_turn_translation_duration_ms_bucket\{language_pair="other",le="50",provider="other"\} 1/);
  }

  const custom = createMetricsRegistry({
    liveTtftBucketsMs: [10, 0, 10, 5, -1],
    turnTranslationDurationBucketsMs: [20],
  });
  custom.observeLiveTtft('gemini', 'en-th', 0);
  custom.observeLiveTtft('gemini', 'en-th', 10);
  custom.observeLiveTtft('gemini', 'en-th', 10.5);
  const output = custom.render();
  assert.match(output, /^khuu_live_ttft_ms_bucket\{language_pair="en-th",le="0",provider="gemini"\} 1$/m);
  assert.match(output, /^khuu_live_ttft_ms_bucket\{language_pair="en-th",le="5",provider="gemini"\} 1$/m);
  assert.match(output, /^khuu_live_ttft_ms_bucket\{language_pair="en-th",le="10",provider="gemini"\} 2$/m);
  assert.match(output, /^khuu_live_ttft_ms_bucket\{language_pair="en-th",le="\+Inf",provider="gemini"\} 3$/m);
  assert.match(output, /^khuu_live_ttft_ms_sum\{language_pair="en-th",provider="gemini"\} 20\.5$/m);
  assert.match(output, /^khuu_live_ttft_ms_count\{language_pair="en-th",provider="gemini"\} 3$/m);
  assert.doesNotMatch(output, /le="-1"/);
});

test('histogram boundaries use <= equality at bucket upper bounds', () => {
  const registry = createMetricsRegistry({
    liveTtftBucketsMs: [10, 20, 30],
  });
  registry.observeLiveTtft({
    provider: 'gemini',
    languagePair: 'en-th',
    ttftMs: 10,
  });
  let output = registry.render();
  assert.match(output, /^khuu_live_ttft_ms_bucket\{language_pair="en-th",le="10",provider="gemini"\} 1$/m);
  assert.match(output, /^khuu_live_ttft_ms_bucket\{language_pair="en-th",le="20",provider="gemini"\} 1$/m);
  assert.match(output, /^khuu_live_ttft_ms_bucket\{language_pair="en-th",le="\+Inf",provider="gemini"\} 1$/m);

  registry.observeLiveTtft({
    provider: 'gemini',
    languagePair: 'en-th',
    ttftMs: 20,
  });
  output = registry.render();
  assert.match(output, /^khuu_live_ttft_ms_bucket\{language_pair="en-th",le="10",provider="gemini"\} 1$/m);
  assert.match(output, /^khuu_live_ttft_ms_bucket\{language_pair="en-th",le="20",provider="gemini"\} 2$/m);
  assert.match(output, /^khuu_live_ttft_ms_bucket\{language_pair="en-th",le="30",provider="gemini"\} 2$/m);
  assert.match(output, /^khuu_live_ttft_ms_bucket\{language_pair="en-th",le="\+Inf",provider="gemini"\} 2$/m);

  registry.observeLiveTtft({
    provider: 'gemini',
    languagePair: 'en-th',
    ttftMs: 20.5,
  });
  output = registry.render();
  assert.match(output, /^khuu_live_ttft_ms_bucket\{language_pair="en-th",le="20",provider="gemini"\} 2$/m);
  assert.match(output, /^khuu_live_ttft_ms_bucket\{language_pair="en-th",le="30",provider="gemini"\} 3$/m);
  assert.match(output, /^khuu_live_ttft_ms_bucket\{language_pair="en-th",le="\+Inf",provider="gemini"\} 3$/m);
  assert.match(output, /^khuu_live_ttft_ms_sum\{language_pair="en-th",provider="gemini"\} 50\.5$/m);
});

test('overload observation calls with omitted durations are ignored', () => {
  const registry = createMetricsRegistry();
  type LooseObserver = {
    observeLiveTtft: (
      provider: string,
      languagePair?: string,
      ttftMs?: number
    ) => void;
    observeTurnTranslationDuration: (
      provider: string,
      languagePair?: string,
      durationMs?: number
    ) => void;
  };
  const observer = registry as unknown as LooseObserver;
  observer.observeLiveTtft('gemini', 'en-th');
  observer.observeLiveTtft('gemini');
  observer.observeTurnTranslationDuration('gemini', 'en-th');
  observer.observeTurnTranslationDuration('gemini');
  const output = registry.render();
  assert.doesNotMatch(output, /^khuu_live_ttft_ms_count\{/m);
  assert.doesNotMatch(output, /^khuu_live_ttft_ms_bucket\{/m);
  assert.doesNotMatch(output, /^khuu_turn_translation_duration_ms_count\{/m);
  assert.doesNotMatch(output, /^khuu_turn_translation_duration_ms_bucket\{/m);
});

test('resetDefaultMetrics clears the shared default registry back to baseline', () => {
  assert.equal(metricsRegistry, defaultMetricsRegistry);
  resetDefaultMetrics();
  const baseline = createMetricsRegistry().render();
  assert.equal(defaultMetricsRegistry.render(), baseline);

  defaultMetricsRegistry.setWsActiveSessions(9);
  defaultMetricsRegistry.setWalkieActiveRooms(4);
  defaultMetricsRegistry.incSonioxReconnect(3);
  defaultMetricsRegistry.incGuardrailIntervention(
    'gemini',
    'meta_commentary'
  );
  defaultMetricsRegistry.observeLiveTtft('gemini', 'en-th', 100);
  defaultMetricsRegistry.observeTurnTranslationDuration('gemini', 'en-th', 100);
  assert.notEqual(defaultMetricsRegistry.render(), baseline);

  resetDefaultMetrics();
  assert.equal(defaultMetricsRegistry.render(), baseline);
});

function metricsRequest(
  headers: Record<string, string | string[] | undefined>,
  options: { remoteAddress?: string; ip?: string } = {}
): Parameters<typeof evaluateMetricsAccess>[0] {
  return {
    headers,
    socket:
      options.remoteAddress !== undefined
        ? { remoteAddress: options.remoteAddress }
        : undefined,
    ...(options.ip !== undefined ? { ip: options.ip } : {}),
  } as unknown as Parameters<typeof evaluateMetricsAccess>[0];
}

async function withMetricsEnv<T>(
  overrides: Record<string, string | undefined>,
  run: () => T
): Promise<T> {
  const keys = [
    'NODE_ENV',
    'npm_lifecycle_event',
    'METRICS_TOKEN',
    'KHUU_METRICS_TOKEN',
    'TRUST_PROXY',
    'TRUST_CLOUDFLARE',
    'K_SERVICE',
  ];
  const previous = new Map<string, string | undefined>();
  for (const key of keys) previous.set(key, process.env[key]);
  try {
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    return run();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('evaluateMetricsAccess enforces token auth, production private-IP policy, and req.ip fallback', async () => {
  await withMetricsEnv(
    {
      NODE_ENV: 'production',
      npm_lifecycle_event: undefined,
      METRICS_TOKEN: '  secret-token  ',
      KHUU_METRICS_TOKEN: undefined,
      TRUST_PROXY: undefined,
      TRUST_CLOUDFLARE: undefined,
      K_SERVICE: undefined,
    },
    () => {
      assert.deepEqual(evaluateMetricsAccess(metricsRequest({})), {
        allowed: false,
        status: 401,
        error: 'Authentication required.',
        authRequired: true,
      });
      assert.deepEqual(
        evaluateMetricsAccess(
          metricsRequest({ authorization: 'Bearer wrong' })
        ),
        {
          allowed: false,
          status: 401,
          error: 'Authentication required.',
          authRequired: true,
        }
      );
      assert.deepEqual(
        evaluateMetricsAccess(
          metricsRequest({ authorization: 'Bearer secret-token' })
        ),
        { allowed: true }
      );
      assert.deepEqual(
        evaluateMetricsAccess(
          metricsRequest({ authorization: 'Bearer   secret-token   ' })
        ),
        { allowed: true }
      );
      // Valid token bypasses public-IP restrictions.
      assert.deepEqual(
        evaluateMetricsAccess(
          metricsRequest(
            {
              authorization: 'Bearer secret-token',
              'x-forwarded-for': '203.0.113.10',
            },
            { remoteAddress: '203.0.113.10' }
          )
        ),
        { allowed: true }
      );
    }
  );

  await withMetricsEnv(
    {
      NODE_ENV: 'development',
      npm_lifecycle_event: undefined,
      METRICS_TOKEN: undefined,
      KHUU_METRICS_TOKEN: undefined,
      TRUST_PROXY: undefined,
      TRUST_CLOUDFLARE: undefined,
      K_SERVICE: undefined,
    },
    () => {
      assert.deepEqual(
        evaluateMetricsAccess(
          metricsRequest(
            { 'x-forwarded-for': '203.0.113.10' },
            { remoteAddress: '203.0.113.10' }
          )
        ),
        { allowed: true }
      );
    }
  );

  await withMetricsEnv(
    {
      NODE_ENV: 'production',
      npm_lifecycle_event: undefined,
      METRICS_TOKEN: undefined,
      KHUU_METRICS_TOKEN: undefined,
      TRUST_PROXY: '1',
      TRUST_CLOUDFLARE: undefined,
      K_SERVICE: undefined,
    },
    () => {
      assert.deepEqual(
        evaluateMetricsAccess(
          metricsRequest({}, { remoteAddress: '10.0.0.5' })
        ),
        { allowed: true }
      );
      assert.deepEqual(
        evaluateMetricsAccess(
          metricsRequest({}, { remoteAddress: '::1' })
        ),
        { allowed: true }
      );
      assert.deepEqual(
        evaluateMetricsAccess(
          metricsRequest(
            { 'x-forwarded-for': '198.51.100.1, 203.0.113.10' },
            { remoteAddress: '10.0.0.5' }
          )
        ),
        {
          allowed: false,
          status: 403,
          error: 'Metrics endpoint is restricted to private or loopback clients.',
        }
      );
      // req.ip fallback when no socket remoteAddress exists.
      assert.deepEqual(
        evaluateMetricsAccess(
          metricsRequest({}, { ip: '203.0.113.9' })
        ),
        {
          allowed: false,
          status: 403,
          error: 'Metrics endpoint is restricted to private or loopback clients.',
        }
      );
      assert.deepEqual(
        evaluateMetricsAccess(
          metricsRequest({}, { ip: '192.168.1.5' })
        ),
        { allowed: true }
      );
    }
  );
});
