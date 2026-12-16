import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compareSemver,
  formatBuildLabel,
  formatVersionLabel,
  isUpdateAvailable,
} from './appVersion.ts';

test('compareSemver orders major, minor, and patch versions accurately', () => {
  assert.equal(compareSemver('1.4.0', '1.4.0'), 0);
  assert.equal(compareSemver('v1.4.0', '1.4.0'), 0);
  assert.equal(compareSemver('1.4.1', '1.4.0'), 1);
  assert.equal(compareSemver('1.5.0', '1.4.9'), 1);
  assert.equal(compareSemver('2.0.0', '1.9.9'), 1);
  assert.equal(compareSemver('1.3.9', '1.4.0'), -1);
});

test('isUpdateAvailable detects higher semver versions', () => {
  assert.equal(
    isUpdateAvailable(
      { version: '1.4.0', buildId: '20261130.0500' },
      { version: '1.5.0', buildId: '20261130.0600' }
    ),
    true
  );
  assert.equal(
    isUpdateAvailable(
      { version: '1.4.0', buildId: 'dev' },
      { version: '1.4.1', buildId: 'dev' }
    ),
    true
  );
});

test('isUpdateAvailable detects new production build IDs even on same semver', () => {
  assert.equal(
    isUpdateAvailable(
      { version: '1.4.0', buildId: '20261130.0510' },
      { version: '1.4.0', buildId: '20261130.0525' }
    ),
    true
  );
  assert.equal(
    isUpdateAvailable(
      { version: '1.4.0', buildId: '20261130.0510' },
      { version: '1.4.0', buildId: '20261130.0510' }
    ),
    false
  );
});

test('isUpdateAvailable avoids false positives in dev mode or on missing/older remote', () => {
  assert.equal(
    isUpdateAvailable(
      { version: '1.4.0', buildId: 'dev' },
      { version: '1.4.0', buildId: 'dev' }
    ),
    false
  );
  assert.equal(
    isUpdateAvailable(
      { version: '1.4.0', buildId: '20261130.0510' },
      { version: '1.3.9', buildId: '20261129.0100' }
    ),
    false
  );
  assert.equal(
    isUpdateAvailable({ version: '1.4.0', buildId: '20261130.0510' }, null),
    false
  );
  // Placeholder fallback 'prod' and older rolling-deploy buildIds must never prompt backwards/infinite reloads
  assert.equal(
    isUpdateAvailable(
      { version: '1.9.4', buildId: '20261212.094510' },
      { version: '1.9.4', buildId: 'prod' }
    ),
    false
  );
  assert.equal(
    isUpdateAvailable(
      { version: '1.9.4', buildId: '20261212.100000' },
      { version: '1.9.4', buildId: '20261212.094510' }
    ),
    false
  );
  assert.equal(compareSemver('1.5.0-beta.1', '1.5.0'), -1);
  assert.equal(compareSemver('1.5.0', '1.5.0-beta.1'), 1);
});

test('formatVersionLabel and formatBuildLabel produce clean UI strings', () => {
  assert.equal(formatVersionLabel('1.4.0'), 'v1.4.0');
  assert.equal(formatVersionLabel('v2.1.3'), 'v2.1.3');
  assert.equal(formatBuildLabel('dev'), 'Development build');
  assert.equal(formatBuildLabel('20261130.0515'), 'Build 20261130.0515');
});
