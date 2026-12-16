import assert from 'node:assert/strict';
import test from 'node:test';
import {
  detectDeviceUiLocale,
  timestampToMs,
} from './walkieStorage.ts';

function withMockNavigator(
  nav: { language?: string; languages?: string[] } | undefined,
  run: () => void
): void {
  const prevDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    value: nav,
    configurable: true,
    writable: true,
  });
  try {
    run();
  } finally {
    if (prevDescriptor) {
      Object.defineProperty(globalThis, 'navigator', prevDescriptor);
    } else {
      delete (globalThis as { navigator?: unknown }).navigator;
    }
  }
}

test('timestampToMs handles Firestore Timestamps, numbers, and returns 0 on missing/invalid inputs', () => {
  assert.equal(timestampToMs({ toMillis: () => 1700000000123 }), 1700000000123);
  assert.equal(timestampToMs({ toMillis: () => Number.NaN }), 0);
  assert.equal(timestampToMs({ toMillis: 'not-a-fn' }), 0);
  assert.equal(timestampToMs(1700000000000), 1700000000000);
  assert.equal(timestampToMs(Number.NaN), 0);
  assert.equal(timestampToMs(null), 0);
  assert.equal(timestampToMs(undefined), 0);
});

test('detectDeviceUiLocale matches th/et/en accurately and scans past unsupported primary languages', () => {
  withMockNavigator({ languages: ['th-TH', 'en-US'] }, () => {
    assert.equal(detectDeviceUiLocale('en'), 'th');
  });

  withMockNavigator({ languages: ['fi-FI', 'et-EE', 'en-US'] }, () => {
    assert.equal(detectDeviceUiLocale('en'), 'et');
  });

  withMockNavigator({ languages: ['fr-FR', 'de-DE'] }, () => {
    assert.equal(detectDeviceUiLocale('et'), 'et');
    assert.equal(detectDeviceUiLocale('en'), 'en');
  });

  withMockNavigator({ languages: ['en-GB', 'th-TH'] }, () => {
    assert.equal(detectDeviceUiLocale('et'), 'en');
  });
});
