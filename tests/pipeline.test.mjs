import assert from 'node:assert/strict';
import { mkdtempDisposableSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createJournal } from '../backend/src/processing/journal.mjs';
import { createPipeline } from '../backend/src/jobs/pipeline.mjs';
import { createReceiver, manifest } from '../backend/src/integration/receiver.mjs';

const scratch = () => mkdtempDisposableSync(join(tmpdir(), 'pipeline-'));
const row = (seq) => ({ id: 'row-' + seq, seq, at: new Date(seq).toISOString(), data: { n: seq } });

test('journal isolates callers, rejects lossy input and detects a missing suffix with the retained head', () => {
  using tmp = scratch();
  const opts = { directory: tmp.path, scope: 'trial' };
  const log = createJournal(opts);
  const stale = createJournal(opts);
  const item = { action: 'read', meta: { count: 2 } };
  assert.equal(log.append(item), true);
  item.meta.count = 999;
  const snapshot = log.read();
  snapshot[0].meta.count = -1;
  assert.equal(log.read()[0].meta.count, 2);
  assert.throws(() => stale.append(item), { code: 'STALE' });
  assert.throws(() => log.append({ invalid: undefined }), { code: 'JSON' });
  assert.throws(() => log.append({ invalid: NaN }), { code: 'JSON' });
  assert.throws(() => log.append({}), { code: 'RECORD' });
  log.append({ action: 'retry' });
  const expectedHead = log.head();
  assert.throws(() => createJournal({ ...opts, scope: 'other' }), { code: 'SCOPE' });
  assert.deepEqual(createJournal({ ...opts, expectedHead }).read(), log.read());
  unlinkSync(join(tmp.path, '000000000002.json'));
  assert.throws(() => createJournal({ ...opts, expectedHead }), { code: 'INTEGRITY' });
});

test('a modified record blocks both replay and further writes', () => {
  using tmp = scratch();
  const options = { directory: tmp.path };
  const journal = createJournal(options);
  journal.append({ event: 'query' });
  const path = join(tmp.path, '000000000001.json');
  writeFileSync(path, readFileSync(path, 'utf8').replace('query', 'other'));
  assert.throws(() => createJournal(options), { code: 'INTEGRITY' });
  assert.throws(() => journal.append({ event: 'test' }), { code: 'INTEGRITY' });
});

test('a gap survives restart and can be filled once without consuming the reserved slot', () => {
  using tmp = scratch();
  const opts = { directory: tmp.path, capacity: 3 };
  const first = createPipeline(opts);
  const later = { batch: 'later', events: [row(3), row(2)] };
  assert.equal(first.commit(later).accepted, 0);
  assert.equal(first.state().pending, 2);
  assert.deepEqual(first.rows(), []);
  assert.throws(() => first.commit({ batch: 'too-many', events: [row(4)] }), { code: 'BACKPRESSURE' });
  const next = createPipeline({ ...opts, expectedHead: first.state().revision });
  assert.equal(next.commit({ batch: 'first', events: [row(1)] }).accepted, 3);
  assert.deepEqual(next.rows(), [{ n: 1 }, { n: 2 }, { n: 3 }]);
  assert.deepEqual(next.replay({ from: 2, to: 3 }), [row(2), row(3)]);
  assert.throws(() => next.replay({ from: 2, to: 5 }), { code: 'REPLAY' });
  const before = next.state();
  assert.equal(next.commit(later).duplicates, 2);
  assert.equal(next.commit({ ...later, batch: 'again' }).duplicates, 2);
  assert.throws(() => next.commit({ batch: 'later', events: [row(4)] }), { code: 'BATCH_CONFLICT' });
  assert.throws(() => next.commit({ batch: 'bad', events: [{ ...row(2), id: 'other' }] }), { code: 'CONFLICT' });
  assert.throws(() => next.commit({ batch: 'bad', events: [{ ...row(4), id: row(1).id }] }), { code: 'CONFLICT' });
  assert.throws(() => next.commit({ batch: 'bad', events: [{ ...row(4), at: row(1).at }] }), { code: 'TIME' });
  assert.deepEqual(before, next.state());
});

function sampleSource(events) {
  const revision = 'sample-' + events.length;
  return {
    boundary: () => manifest('sample', revision, events),
    changes({ after, limit }) {
      const changes = events.slice(after, after + limit);
      const next = after + changes.length;
      return { revision, changes, next, more: next < events.length };
    },
  };
}

test('a failed page does not publish a partial receipt or advance the cursor', async () => {
  using tmp = scratch();
  const options = { directory: tmp.path, scope: 'sample', limit: 1 };
  const initial = createReceiver({ ...options, source: sampleSource([row(1)]) });
  const { revision } = await initial.poll();
  const source = sampleSource([row(1), row(2), row(3)]);
  const receiver = createReceiver({ ...options, expectedHead: revision, source });
  const changes = source.changes;
  const positions = [];
  source.changes = async (params) => {
    positions.push(params.after);
    if (positions.length === 2) throw new Error('Interrupted');
    return changes(params);
  };
  await assert.rejects(receiver.poll(), /Interrupted/);
  assert.equal(receiver.status().phase, 'failed');
  assert.equal(receiver.status().revision, revision);
  assert.deepEqual(receiver.rows(), [{ n: 1 }]);
  const retry = receiver.poll();
  await assert.rejects(receiver.poll(), { code: 'BUSY' });
  assert.equal((await retry).accepted, 2);
  assert.deepEqual(positions, [1, 2, 1, 2]);
  assert.equal(receiver.status().attempts, 2);
  assert.equal(receiver.status().phase, 'succeeded');
  assert.equal((await receiver.poll()).accepted, 0);
  assert.deepEqual(createReceiver({ ...options, source }).replay(), [row(1), row(2), row(3)]);
});

test('cursor, source and revision drift abort before publication', async () => {
  const sample = sampleSource([row(1)]);
  for (const [code, change] of [
    ['CURSOR', { next: 0 }],
    ['GAP', { changes: [row(2)] }],
    ['SOURCE_CONFLICT', { changes: [{ ...row(1), id: 'changed' }] }],
    ['CROSS_VERSION', { revision: 'other' }],
  ]) {
    const source = { ...sample, changes: (query) => ({ ...sample.changes(query), ...change }) };
    const receiver = createReceiver({ source, scope: 'sample' });
    await assert.rejects(receiver.poll(), { code });
    assert.equal(receiver.status().position, 0);
  }
  let calls = 0;
  const boundary = () => (++calls === 1 ? sample.boundary() : sampleSource([row(1), row(2)]).boundary());
  const receiver = createReceiver({ source: { ...sample, boundary }, scope: 'sample' });
  await assert.rejects(receiver.poll(), { code: 'CROSS_VERSION' });
  assert.equal(receiver.status().position, 0);
});
