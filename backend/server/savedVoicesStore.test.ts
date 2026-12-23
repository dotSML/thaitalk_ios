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
