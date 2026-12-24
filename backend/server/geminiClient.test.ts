import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getGeminiAlphaClient,
  getGeminiBetaClient,
  getGeminiClient,
  isGeminiConfigured,
  mapGeminiError,
} from './geminiClient.ts';

async function withGeminiKey<T>(
  value: string | undefined,
  run: () => T
): Promise<T> {
  const previous = process.env.GEMINI_API_KEY;
  try {
    if (value === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = value;
    return run();
  } finally {
    if (previous === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = previous;
  }
}

test('isGeminiConfigured distinguishes explicit overrides from env fallback and rejects unused placeholders', async () => {
  assert.equal(isGeminiConfigured(undefined), false);
  assert.equal(isGeminiConfigured(null), false);
  assert.equal(isGeminiConfigured(''), false);
  assert.equal(isGeminiConfigured('   '), false);
  assert.equal(isGeminiConfigured('unused'), false);
  assert.equal(isGeminiConfigured('  UNUSED  '), false);
  assert.equal(isGeminiConfigured('gm_valid_key'), true);

  await withGeminiKey(undefined, () => {
    assert.equal(isGeminiConfigured(), false);
  });
  await withGeminiKey('', () => {
    assert.equal(isGeminiConfigured(), false);
  });
  await withGeminiKey('unused', () => {
    assert.equal(isGeminiConfigured(), false);
  });
  await withGeminiKey('  gm_env_key  ', () => {
    assert.equal(isGeminiConfigured(), true);
    // Explicit undefined/null must not fall back to process.env.
    assert.equal(isGeminiConfigured(undefined), false);
    assert.equal(isGeminiConfigured(null), false);
  });
});

test('Gemini clients throw a descriptive error when the key is missing, blank, or unused', async () => {
  for (const value of [undefined, '', '   ', 'unused']) {
    await withGeminiKey(value, () => {
      const expected = /GEMINI_API_KEY is not configured/;
      assert.throws(() => getGeminiClient(), expected);
      assert.throws(() => getGeminiBetaClient(), expected);
      assert.throws(() => getGeminiAlphaClient(), expected);
    });
  }
});

test('Gemini clients are cached per version and key, and cache clears after rotations exceed the bound', async () => {
  const base = `gm_cache_${Date.now()}`;
  await withGeminiKey(`${base}_0`, () => {
    const defaultClient = getGeminiClient();
    assert.equal(getGeminiClient(), defaultClient);
    const betaClient = getGeminiBetaClient();
    const alphaClient = getGeminiAlphaClient();
    assert.notEqual(betaClient, defaultClient);
    assert.notEqual(alphaClient, defaultClient);
    assert.notEqual(alphaClient, betaClient);
    assert.equal(getGeminiBetaClient(), betaClient);
    assert.equal(getGeminiAlphaClient(), alphaClient);
  });

  // Fill the bounded cache with 8 distinct rotated keys; the first key is
  // evicted when the cache is cleared, so returning to it creates a new client.
  let firstClient: ReturnType<typeof getGeminiClient> | undefined;
  await withGeminiKey(`${base}_rot_0`, () => {
    firstClient = getGeminiClient();
  });
  for (let index = 1; index < 8; index += 1) {
    await withGeminiKey(`${base}_rot_${index}`, () => {
      getGeminiClient();
    });
  }
  await withGeminiKey(`${base}_rot_0`, () => {
    const recreated = getGeminiClient();
    assert.notEqual(recreated, firstClient);
  });
});

test('mapGeminiError maps every documented regex/status/message branch', () => {
  assert.deepEqual(
    mapGeminiError(new Error('GEMINI_API_KEY is not configured.')),
    {
      status: 503,
      message: 'Translation service is not configured on this server.',
    }
  );
  assert.deepEqual(
    mapGeminiError(new Error('Request failed with API_KEY_INVALID')),
    {
      status: 403,
      message:
        'Gemini API access was rejected. Please verify your API key in Settings > Secrets.',
    }
  );
  assert.deepEqual(mapGeminiError(new Error('PERMISSION_DENIED on project')), {
    status: 403,
    message:
      'Gemini API access was rejected. Please verify your API key in Settings > Secrets.',
  });
  assert.deepEqual(mapGeminiError(new Error('upstream returned 401')), {
    status: 403,
    message:
      'Gemini API access was rejected. Please verify your API key in Settings > Secrets.',
  });
  assert.deepEqual(mapGeminiError(new Error('upstream returned 403')), {
    status: 403,
    message:
      'Gemini API access was rejected. Please verify your API key in Settings > Secrets.',
  });
  assert.deepEqual(mapGeminiError(new Error('RESOURCE_EXHAUSTED quota')), {
    status: 429,
    message: 'Translation rate limit reached. Please wait a moment and try again.',
  });
  assert.deepEqual(mapGeminiError('HTTP 429 rate limited'), {
    status: 429,
    message: 'Translation rate limit reached. Please wait a moment and try again.',
  });
  for (const raw of ['503 error', '529 overloaded', 'UNAVAILABLE', 'OVERLOADED', 'high demand']) {
    assert.deepEqual(mapGeminiError(new Error(raw)), {
      status: 503,
      message: 'Gemini is momentarily busy. Please try sending your message again.',
    });
  }
  for (const raw of ['PRECONDITION failed', 'FAILED_PRECONDITION']) {
    assert.deepEqual(mapGeminiError(new Error(raw)), {
      status: 400,
      message: 'Voice stream reset briefly — please tap and speak again.',
    });
  }
  for (const raw of ['timeout waiting', 'request timed out', 'DEADLINE_EXCEEDED', 'AbortError']) {
    assert.deepEqual(mapGeminiError(new Error(raw)), {
      status: 504,
      message: 'Translation took too long — please try again.',
    });
  }
});

test('mapGeminiError logs unmapped errors and returns a generic 500', () => {
  const previousError = console.error;
  const logged: string[] = [];
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(' '));
  };
  try {
    const result = mapGeminiError(new Error('unexpected socket weirdness'));
    assert.deepEqual(result, {
      status: 500,
      message:
        'Translation service encountered an unexpected error. Please try again.',
    });
    assert.equal(logged.length, 1);
    assert.match(logged[0] ?? '', /Unmapped upstream error/);
    assert.match(logged[0] ?? '', /unexpected socket weirdness/);
  } finally {
    console.error = previousError;
  }
});
