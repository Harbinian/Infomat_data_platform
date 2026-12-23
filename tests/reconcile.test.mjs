import assert from 'node:assert/strict';
import test from 'node:test';
import { reconcile } from '../backend/src/quality/reconcile.mjs';
import { datasets } from '../seeds/catalog.mjs';

test('reconciliation isolates duplicate, missing and different records without echoing inputs', () => {
  const id = row => row.id;
  const before = [{ id: '1' }, { id: '2' }, { id: '2' }, { id: '3' }, { id: 4 }, { id: 0 }];
  const after = [{ id: 1 }, { id: '2' }, { id: '3', value: 9 }, { id: 0 }, {}];
  assert.deepEqual(reconcile(before, after, id), {
    unkeyed: 1, duplicate: 1, removed: 2, added: 1, changed: 1, matched: 1, equal: false,
  });
  const { rows } = datasets[0];
  assert.equal(reconcile(rows, rows.toReversed(), row => row.sample).equal, true);
  assert.equal(reconcile(rows, [], row => row.sample).equal, false);
  assert.throws(() => reconcile(rows, rows, () => ({})), /Invalid source/);
});
