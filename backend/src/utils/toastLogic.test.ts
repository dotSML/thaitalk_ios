import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clearDismissibleToasts,
  removeToast,
  upsertToast,
  type ToastItem,
} from './toastLogic.ts';

const makeToast = (
  id: string,
  overrides: Partial<ToastItem> = {}
): ToastItem => ({
  id,
  message: `Message ${id}`,
  tone: 'error',
  placement: 'top',
  ...overrides,
});

test('upsertToast updates an existing toast in place by id without duplicating', () => {
  const first = upsertToast([], makeToast('f2f-error', { message: 'Old error' }));
  const second = upsertToast(
    first,
    makeToast('f2f-error', { message: 'Updated error' })
  );
  assert.equal(second.length, 1);
  assert.equal(second[0]?.message, 'Updated error');
});

test('upsertToast caps visible toasts per placement slot and drops oldest non-persistent toast', () => {
  let list: ToastItem[] = [];
  list = upsertToast(list, makeToast('a'), 2);
  list = upsertToast(list, makeToast('b'), 2);
  list = upsertToast(list, makeToast('c'), 2);

  assert.deepEqual(
    list.map((t) => t.id),
    ['b', 'c']
  );

  // Bottom placement slot is counted independently
  list = upsertToast(
    list,
    makeToast('offline', { placement: 'bottom', tone: 'warning', persistent: true }),
    2
  );
  assert.deepEqual(
    list.map((t) => t.id),
    ['b', 'c', 'offline']
  );
});

test('removeToast and clearDismissibleToasts respect persistent toasts', () => {
  let list: ToastItem[] = [];
  list = upsertToast(list, makeToast('err-1'));
  list = upsertToast(
    list,
    makeToast('offline', { placement: 'bottom', tone: 'warning', persistent: true })
  );

  const cleared = clearDismissibleToasts(list);
  assert.deepEqual(
    cleared.map((t) => t.id),
    ['offline']
  );

  const removed = removeToast(cleared, 'offline');
  assert.equal(removed.length, 0);
});

test('upsertToast never self-evicts a newly inserted non-persistent toast when slot is filled with persistent toasts', () => {
  let list: ToastItem[] = [];
  list = upsertToast(list, makeToast('p1', { persistent: true }), 2);
  list = upsertToast(list, makeToast('p2', { persistent: true }), 2);
  list = upsertToast(list, makeToast('transient-new', { persistent: false }), 2);

  assert.deepEqual(
    list.map((t) => t.id),
    ['p1', 'p2', 'transient-new']
  );
});
