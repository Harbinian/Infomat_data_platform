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
  assert.throws(() => next.commit({ batch: 'later', events: [row(4)] }), { code: 'BATCH_CONFLICT' });
  assert.throws(() => next.commit({ batch: 'bad', events: [{ ...row(2), id: 'other' }] }), { code: 'CONFLICT' });
  assert.throws(() => next.commit({ batch: 'bad', events: [{ ...row(4), id: row(1).id }] }), { code: 'CONFLICT' });
  assert.throws(() => next.commit({ batch: 'bad', events: [{ ...row(4), at: row(1).at }] }), { code: 'TIME' });
  assert.deepEqual(before, next.state());
});

test('a duplicate-only batch binds its content once, including across restart', () => {
  using tmp = scratch();
  const options = { directory: tmp.path };
  const pipeline = createPipeline(options);
  const first = pipeline.commit({ batch: 'first', events: [row(1)] });
  const retry = { batch: 'retry', events: [row(1)] };
  const receipt = pipeline.commit(retry);
  assert.equal(receipt.accepted, 0);
  assert.equal(receipt.duplicates, 1);
  assert.notEqual(receipt.revision, first.revision);
  const restored = createPipeline({ ...options, expectedHead: receipt.revision });
  for (const instance of [pipeline, restored]) {
    assert.deepEqual(instance.commit(retry), receipt);
    assert.throws(() => instance.commit({ batch: 'retry', events: [row(2)] }), { code: 'BATCH_CONFLICT' });
    assert.throws(() => instance.commit({ batch: 'empty', events: [] }), { code: 'PACKET' });
    assert.equal(instance.state().revision, receipt.revision);
    assert.deepEqual(instance.replay(), [row(1)]);
  }
});

function sampleSource(events, revision = 'sample-' + events.length) {
  return {
    boundary: () => manifest('sample', revision, events),
    changes({ after, limit }) {
      const changes = events.slice(after, after + limit);
      const next = after + changes.length;
      return { revision, changes, next, more: next < events.length };
    },
  };
}

test('a source revision with no new events binds the entire prefix once, even on an empty source', async () => {
  for (const events of [[], [row(1)]]) {
    using tmp = scratch();
    const options = { directory: tmp.path, scope: 'sample' };
    const source = sampleSource(events, 'first');
    const receiver = createReceiver({ ...options, source });
    const first = await receiver.poll();
    Object.assign(source, sampleSource(events, 'idle'));
    const idle = await receiver.poll();
    assert.equal(idle.accepted, 0);
    assert.equal(idle.position, events.length);
    assert.notEqual(idle.revision, first.revision);
    const restored = createReceiver({ ...options, source, expectedHead: idle.revision });
    assert.deepEqual(await restored.poll(), idle);
    const extended = [...events, row(events.length + 1)];
    Object.assign(source, sampleSource(extended, 'idle'));
    for (const instance of [receiver, restored]) {
      await assert.rejects(instance.poll(), { code: 'BATCH_CONFLICT' });
      assert.equal(instance.status().revision, idle.revision);
      assert.deepEqual(instance.replay(), events);
    }
    Object.assign(source, sampleSource(extended, 'new'));
    const latest = await restored.poll();
    assert.equal(latest.accepted, 1);
    assert.equal((await restored.poll()).revision, latest.revision);
    Object.assign(source, sampleSource(extended, 'idle'));
    await assert.rejects(restored.poll(), { code: 'BATCH_CONFLICT' });
    assert.equal(restored.status().revision, latest.revision);
  }
});

test('legacy receipts bind the original prefix when a receiver resumes', async () => {
  using tmp = scratch();
  const options = { directory: tmp.path, scope: 'sample' };
  const pipeline = createPipeline(options);
  const first = pipeline.commit({ batch: 'first', events: [row(1)] });
  const source = sampleSource([row(1)], 'first');
  const receiver = createReceiver({ ...options, expectedHead: first.revision, source });
  assert.equal((await receiver.poll()).revision, first.revision);
  Object.assign(source, sampleSource([row(1), row(2)], 'second'));
  const second = await receiver.poll();
  Object.assign(source, sampleSource([row(1), row(2)], 'first'));
  await assert.rejects(receiver.poll(), { code: 'BATCH_CONFLICT' });
  assert.equal(receiver.status().revision, second.revision);
});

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
