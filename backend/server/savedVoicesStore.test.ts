import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  SavedVoicesStore,
  sanitizeClonedVoiceId,
  type SavedVoiceRecord,
} from './savedVoicesStore.ts';

function makeTempStorePath(): { dir: string; filePath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khuu-saved-voices-'));
  return { dir, filePath: path.join(dir, 'nested', 'saved-voices.json') };
}

function makeRecord(
  overrides: Partial<SavedVoiceRecord> = {}
): SavedVoiceRecord {
  return {
    slot: 'partner',
    voiceId: 'voice_partner_123',
    name: 'khuu-saved-partner',
    createdAt: '2026-12-23T10:00:00.000Z',
    durationSec: 4.2,
    region: 'eu',
    ...overrides,
  };
}

test('SavedVoicesStore returns empty state for missing and corrupt JSON files without throwing', () => {
  const { dir, filePath } = makeTempStorePath();
  try {
    const missingStore = new SavedVoicesStore(filePath);
    assert.deepEqual(missingStore.getAll(), { partner: null, th: null });
    assert.equal(missingStore.get('partner'), null);

    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, '{ this is not valid json', 'utf8');
    const corruptStore = new SavedVoicesStore(filePath);
    assert.deepEqual(corruptStore.getAll(), { partner: null, th: null });

    fs.writeFileSync(filePath, JSON.stringify({ partner: { voiceId: 'bad id' } }), 'utf8');
    const malformedStore = new SavedVoicesStore(filePath);
    assert.deepEqual(malformedStore.getAll(), { partner: null, th: null });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SavedVoicesStore persists, reloads, replaces, and deletes records atomically', () => {
  const { dir, filePath } = makeTempStorePath();
  try {
    const store = new SavedVoicesStore(filePath);
    const partner = makeRecord();
    const afterSet = store.set(partner);
    assert.deepEqual(afterSet.partner, partner);
    assert.deepEqual(afterSet.th, null);
    assert.equal(fs.existsSync(filePath), true);

    // Atomic write leaves no temp files behind.
    const files = fs.readdirSync(path.dirname(filePath));
    assert.deepEqual(files, ['saved-voices.json']);

    // Reload from disk in a fresh instance.
    const reloaded = new SavedVoicesStore(filePath);
    assert.deepEqual(reloaded.get('partner'), partner);

    const th = makeRecord({
      slot: 'th',
      voiceId: 'voice_th_456',
      name: 'khuu-saved-th',
      durationSec: 3.1,
      region: 'global',
    });
    reloaded.set(th);
    assert.deepEqual(reloaded.get('th'), th);
    assert.deepEqual(reloaded.get('partner'), partner);

    // Replace partner record.
    const replacement = makeRecord({
      voiceId: 'voice_partner_999',
      name: 'khuu-saved-partner-new',
      createdAt: '2026-12-23T11:00:00.000Z',
    });
    reloaded.set(replacement);
    assert.deepEqual(reloaded.get('partner'), replacement);
    assert.deepEqual(reloaded.get('th'), th);

    const deleted = reloaded.delete('partner');
    assert.deepEqual(deleted.removed, replacement);
    assert.equal(deleted.state.partner, null);
    assert.deepEqual(deleted.state.th, th);

    const afterReload = new SavedVoicesStore(filePath);
    assert.equal(afterReload.get('partner'), null);
    assert.deepEqual(afterReload.get('th'), th);

    const deleteMissing = afterReload.delete('partner');
    assert.equal(deleteMissing.removed, null);

    // Returned state copies must not mutate internal state.
    const snapshot = afterReload.getAll();
    if (snapshot.th) snapshot.th.name = 'mutated';
    assert.equal(afterReload.get('th')?.name, 'khuu-saved-th');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sanitizeClonedVoiceId trims and validates cloned voice IDs', () => {
  assert.equal(sanitizeClonedVoiceId('  voice_abc-1.2:3  '), 'voice_abc-1.2:3');
  assert.equal(sanitizeClonedVoiceId('a'), 'a');
  assert.equal(sanitizeClonedVoiceId(''), undefined);
  assert.equal(sanitizeClonedVoiceId('   '), undefined);
  assert.equal(sanitizeClonedVoiceId('has space'), undefined);
  assert.equal(sanitizeClonedVoiceId('bad/slash'), undefined);
  assert.equal(sanitizeClonedVoiceId('emoji🙂'), undefined);
  assert.equal(sanitizeClonedVoiceId('a'.repeat(129)), undefined);
  assert.equal(sanitizeClonedVoiceId(null), undefined);
  assert.equal(sanitizeClonedVoiceId(123), undefined);
});

test('SavedVoicesStore.set rejects invalid slots and IDs before persisting', () => {
  const { dir, filePath } = makeTempStorePath();
  try {
    const store = new SavedVoicesStore(filePath);
    const invalidSlot = 'bogus' as unknown as SavedVoiceRecord['slot'];
    assert.throws(
      () => store.set(makeRecord({ slot: invalidSlot })),
      /Invalid saved voice slot\./
    );
    for (const voiceId of ['', '   ', 'bad id', 'bad/slash', 'a'.repeat(129)]) {
      assert.throws(
        () => store.set(makeRecord({ voiceId })),
        /Invalid saved voice id\./
      );
    }
    assert.deepEqual(store.getAll(), { partner: null, th: null });
    assert.equal(fs.existsSync(filePath), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SavedVoicesStore set accepts the exact 128-char ID boundary and preserves padded IDs until reload trims them', () => {
  const { dir, filePath } = makeTempStorePath();
  try {
    const store = new SavedVoicesStore(filePath);
    const maxId = 'a'.repeat(128);
    assert.equal(sanitizeClonedVoiceId(maxId), maxId);
    assert.equal(sanitizeClonedVoiceId('a'.repeat(129)), undefined);

    const exact = store.set(makeRecord({ voiceId: maxId }));
    assert.equal(exact.partner?.voiceId, maxId);

    const padded = store.set(makeRecord({ voiceId: '  voice_abc  ' }));
    assert.equal(padded.partner?.voiceId, '  voice_abc  ');
    assert.equal(store.get('partner')?.voiceId, '  voice_abc  ');
    assert.match(
      fs.readFileSync(filePath, 'utf8'),
      /"voiceId": "  voice_abc  "/
    );

    const reloaded = new SavedVoicesStore(filePath);
    assert.equal(reloaded.get('partner')?.voiceId, 'voice_abc');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SavedVoicesStore load-time sanitization filters duration/region and falls back for missing names/timestamps', () => {
  const { dir, filePath } = makeTempStorePath();
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const raw = {
      partner: {
        voiceId: '  v_partner  ',
        name: '  My Voice  ',
        createdAt: ' 2026-12-23T10:00:00.000Z ',
        durationSec: 0,
        region: 'eu',
      },
      th: {
        voiceId: 'v_th',
        name: '   ',
        createdAt: '   ',
        durationSec: -1,
        region: 'us',
      },
    };
    fs.writeFileSync(filePath, JSON.stringify(raw), 'utf8');
    const store = new SavedVoicesStore(filePath);
    const partner = store.get('partner');
    assert.equal(partner?.voiceId, 'v_partner');
    assert.equal(partner?.name, 'My Voice');
    assert.equal(partner?.createdAt, '2026-12-23T10:00:00.000Z');
    assert.equal(partner?.durationSec, 0);
    assert.equal(partner?.region, 'eu');

    const th = store.get('th');
    assert.equal(th?.voiceId, 'v_th');
    assert.equal(th?.name, 'khuu-saved-th');
    assert.ok(th?.createdAt && th.createdAt !== '   ');
    assert.ok(Number.isFinite(Date.parse(th?.createdAt ?? '')));
    assert.equal(th?.durationSec, undefined);
    assert.equal(th?.region, undefined);

    // Overlong names are trimmed to 128 chars; non-finite durations dropped.
    fs.writeFileSync(
      filePath,
      JSON.stringify({
        partner: {
          voiceId: 'v_long',
          name: `  ${'n'.repeat(200)}  `,
          durationSec: 1.5,
          region: 'global',
        },
        th: null,
      }),
      'utf8'
    );
    const longStore = new SavedVoicesStore(filePath);
    assert.equal(longStore.get('partner')?.name.length, 128);
    assert.equal(longStore.get('partner')?.durationSec, 1.5);
    assert.equal(longStore.get('partner')?.region, 'global');
    assert.equal(longStore.get('th'), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SavedVoicesStore treats non-object JSON roots as empty state', () => {
  const { dir, filePath } = makeTempStorePath();
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    for (const payload of ['[]', 'null', '"text"', '42', 'true']) {
      fs.writeFileSync(filePath, payload, 'utf8');
      const store = new SavedVoicesStore(filePath);
      assert.deepEqual(
        store.getAll(),
        { partner: null, th: null },
        `payload ${payload} should load empty`
      );
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SavedVoicesStore cleans up temp files and keeps prior state when atomic rename fails', () => {
  const { dir, filePath } = makeTempStorePath();
  try {
    const store = new SavedVoicesStore(filePath);
    const initial = makeRecord();
    store.set(initial);

    // Replace the target file with a directory so renameSync fails deterministically.
    fs.rmSync(filePath);
    fs.mkdirSync(filePath);

    assert.throws(
      () => store.set(makeRecord({ voiceId: 'voice_new' })),
      /EISDIR|ENOTEMPTY|EPERM|EACCES|rename/i
    );
    assert.deepEqual(store.get('partner'), initial);
    assert.equal(store.get('th'), null);
    assert.deepEqual(fs.readdirSync(path.dirname(filePath)), [
      'saved-voices.json',
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SavedVoicesStore cleans up a partially written temp file when writing fails', () => {
  const { dir, filePath } = makeTempStorePath();
  try {
    const store = new SavedVoicesStore(filePath);
    const initial = makeRecord();
    store.set(initial);

    const originalWriteFileSync = fs.writeFileSync;
    let attemptedTempPath = '';
    try {
      fs.writeFileSync = (
        file: fs.PathOrFileDescriptor,
        data: string | NodeJS.ArrayBufferView,
        options?: fs.WriteFileOptions
      ): void => {
        if (typeof file !== 'string') {
          throw new Error('Expected a temp file path string.');
        }
        attemptedTempPath = file;
        originalWriteFileSync.call(fs, file, data, options);
        throw new Error('simulated disk write failure');
      };

      assert.throws(
        () => store.set(makeRecord({ voiceId: 'voice_write_failure' })),
        /simulated disk write failure/
      );
    } finally {
      fs.writeFileSync = originalWriteFileSync;
    }

    assert.notEqual(attemptedTempPath, '');
    assert.equal(fs.existsSync(attemptedTempPath), false);
    assert.deepEqual(store.get('partner'), initial);
    assert.equal(store.get('th'), null);
    assert.deepEqual(fs.readdirSync(path.dirname(filePath)), [
      'saved-voices.json',
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
