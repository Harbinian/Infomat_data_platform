import assert from 'node:assert/strict';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createPipeline } from '../backend/src/jobs/pipeline.mjs';
import { createReceiver, manifest } from '../backend/src/integration/receiver.mjs';

const at = (n) => new Date(1000 + n).toISOString();
const policy = {
  version: 'example-1', initial: 'open', completionStep: 'end', includeTransit: false,
  reporting: ['working'], inactive: ['done'], transitions: { open: ['working'], working: ['done'], done: [] },
};
const event = (seq, type, data) => ({ id: 'e' + seq, at: at(seq), seq, type, data });
const sample = [
  event(1, 'material', { code: 'kit', label: 'Sample kit' }),
  event(2, 'material', { code: 'part', label: 'Sample part' }),
  event(3, 'order', { orderId: 'A', code: 'kit', quantity: 2, dueAt: at(40) }),
  event(4, 'order', { orderId: 'B', code: 'kit', quantity: 2, dueAt: at(50) }),
  event(5, 'bom', { code: 'kit', lines: [{ code: 'part', units: 2 }] }),
  event(6, 'inventory', { code: 'part', quantity: 6 }),
  event(7, 'reservation', { code: 'part', allocations: [] }),
  event(8, 'transition', { orderId: 'A', state: 'working' }),
  event(9, 'operation-transfer', { orderId: 'A', from: null, to: 'end' }),
  event(10, 'report', { orderId: 'A', operation: 'end', good: 1, scrap: 0 }),
  event(11, 'quality-node', { nodeId: 'origin', code: 'part', kind: 'input' }),
  event(12, 'quality-node', { nodeId: 'stage', code: 'kit', kind: 'assembly' }),
  event(13, 'quality-node', { nodeId: 'target', code: 'kit', kind: 'output' }),
  event(14, 'quality-link', { from: 'stage', to: 'target', kind: 'uses' }),
  event(15, 'quality-link', { from: 'origin', to: 'stage', kind: 'uses' }),
];

test('five projections share a verified cut and replay the same state after a restart', async () => {
  using tmp = mkdtempDisposableSync(join(tmpdir(), 'topics-'));
  const options = { policy, scope: 'demo', directory: tmp.path };
  const source = {
    boundary: () => manifest('demo', 'sample', sample),
    changes({ after, limit, revision }) {
      const changes = sample.slice(after, after + limit);
      const next = after + changes.length;
      return { revision, next, changes, more: next < sample.length };
    },
  };
  const receiver = createReceiver({ ...options, source, limit: 4 });
  const { revision } = await receiver.poll();
  const restarted = createReceiver({ ...options, source, expectedHead: revision });
  const before = receiver.snapshot();
  const after = restarted.snapshot();
  assert.equal(after.position, sample.length);
  assert.equal(after.material('kit').label, 'Sample kit');
  assert.equal(after.order('A').actual, 1);
  assert.equal(after.order('A', { seq: 9 }).actual, 0);
  assert.equal(after.order('A', { at: at(2) }), null);
  assert.equal(after.executions('A')[0].good, 1);
  assert.equal(after.transfers('A')[0].to, 'end');
  const ready = after.readiness(['A', 'B']);
  assert.deepEqual(before.readiness(['A', 'B']), ready);
  assert.deepEqual(ready.map((x) => x.status), ['ready', 'ready']);
  assert.deepEqual(ready.map((x) => x.items[0].stock), [2, 4]);
  assert.throws(() => after.readiness(['B'], { minSeq: 16 }), { code: 'STALE' });
  const upstream = after.trace('target', { direction: 'upstream' });
  assert.deepEqual(upstream.nodes.map((n) => n.nodeId), ['origin', 'stage', 'target']);
  assert.deepEqual(upstream, before.trace('target', { direction: 'upstream' }));
  assert.equal(after.trace('target', { from: at(15) }).edges.length, 0);
  assert.throws(() => createReceiver({
    ...options, source, policy: { ...policy, includeTransit: true },
  }), { code: 'SCOPE' });
});

test('missing inputs remain unknown, stock is not counted twice and failed batches leave no mutation', () => {
  const pipeline = createPipeline({ policy });
  const append = (batch, events) => pipeline.commit({ batch, events });
  const statuses = (state) => state.readiness(['A', 'B']).map((row) => row.status);
  append('first', sample.slice(0, 6));
  assert.deepEqual(statuses(pipeline.snapshot()), ['unknown', 'unknown']);
  append('holds', [sample[6]]);
  const before = pipeline.snapshot();
  assert.deepEqual(statuses(before), ['ready', 'short']);
  assert.throws(() => append('gap', [sample[8]]), { code: 'GAP' });
  const invalid = event(9, 'transition', { orderId: 'A', state: 'open' });
  assert.throws(() => append('next', [sample[7], invalid]), { code: 'STATE' });
  assert.equal(pipeline.state().revision, before.revision);
  assert.equal(pipeline.snapshot().order('A').state, 'open');
  append('next', sample.slice(7).reverse());
  assert.deepEqual(statuses(pipeline.snapshot()), ['ready', 'ready']);
  assert.deepEqual(statuses(before), ['ready', 'short']);
  const cycle = event(16, 'quality-link', { from: 'target', to: 'origin', kind: 'loop' });
  assert.throws(() => append('cycle', [cycle]), { code: 'DAG' });
  assert.equal(pipeline.state().position, 15);
  append('clear', [event(16, 'invalidate', { code: 'part', kind: 'inventory' })]);
  assert.deepEqual(statuses(pipeline.snapshot()), ['unknown', 'unknown']);
});

test('a competing writer cannot make a partially evaluated projection visible', () => {
  using tmp = mkdtempDisposableSync(join(tmpdir(), 'compete-'));
  const options = { policy, directory: tmp.path };
  const owner = createPipeline(options);
  const stale = createPipeline(options);
  owner.commit({ batch: 'first', events: sample.slice(0, 7) });
  assert.throws(() => stale.commit({ batch: 'other', events: sample }), { code: 'STALE' });
  assert.equal(stale.snapshot().order('A'), null);
  assert.equal(stale.state().position, 0);
  assert.equal(createPipeline(options).state().position, 7);
});
