import { check, envelope, instant, policyFor, quantity, shape, symbol } from '../processing/cdm.mjs';
import { createJournal, hash, jsonCopy } from '../processing/journal.mjs';
import { initialState, stage, view } from '../processing/model.mjs';

export function createPipeline({ scope = 'demo', directory, expectedHead, capacity = 4096, policy } = {}) {
  check(symbol(scope) && quantity(capacity) && capacity > 0, 'CONFIG');
  const rules = policy === undefined ? null : policyFor(policy);
  const stamp = hash({ scope, rules });
  const journal = createJournal({ directory, expectedHead, scope: 'pipeline-' + stamp });
  const batches = new Map();
  const ids = new Set();
  const rows = new Map();
  let position = 0;
  let projections = rules ? initialState() : null;

  const state = () => ({ position, pending: rows.size - position, revision: journal.head() });

  function accept(packet, { persist = true, source = false } = {}) {
    shape(packet, source ? ['batch', 'events', 'digest'] : ['batch', 'events']);
    const { batch, events, digest } = packet;
    check(symbol(batch) && Array.isArray(events) && (source || events.length > 0), 'PACKET');
    if (source) {
      check(rows.size === position && events.every((event, i) => event?.seq === position + i + 1), 'GAP');
      check(digest === hash([...replay(), ...events]), 'SOURCE_CONFLICT');
    }
    const signature = hash(events);
    const previousBatch = batches.get(batch);
    if (previousBatch) {
      // Older source receipts have no digest. Their position identifies the immutable prefix.
      if (source) check(!events.length && previousBatch.position === position &&
        (previousBatch.digest === undefined || previousBatch.digest === digest), 'BATCH_CONFLICT');
      else check(signature === previousBatch.signature, 'BATCH_CONFLICT');
      return { ...state(), accepted: 0, duplicates: events.length };
    }
    function bind(end) {
      if (persist) journal.append(packet);
      batches.set(batch, { signature, position: end, digest });
    }
    const fresh = new Map();
    const newIds = new Set();
    for (const event of events) {
      if (rules) envelope(event);
      else {
        shape(event, ['id', 'seq', 'at', 'data']);
        check(symbol(event.id) && quantity(event.seq) && event.seq > 0, 'PACKET');
        instant(event.at);
      }
      const known = rows.get(event.seq) ?? fresh.get(event.seq);
      if (known) {
        check(hash(known) === hash(event), 'CONFLICT');
        continue;
      }
      check(!ids.has(event.id) && !newIds.has(event.id), 'CONFLICT');
      fresh.set(event.seq, event);
      newIds.add(event.id);
    }
    const duplicates = events.length - fresh.size;
    if (!fresh.size) {
      bind(position);
      return { ...state(), accepted: 0, duplicates };
    }
    const find = (n) => fresh.get(n) ?? rows.get(n);
    // Always leave room for the first missing event.
    const queued = rows.size - position + fresh.size;
    check(queued + Number(!find(position + 1)) <= capacity, 'BACKPRESSURE');
    const applied = [];
    for (let n = position + 1; find(n); n++) applied.push(find(n));
    // Unvalidated domain events must never poison a persisted reorder buffer.
    if (rules) check(applied.length === queued, 'GAP');
    let previous = rows.get(position)?.at;
    const waiting = [...rows.values(), ...fresh.values()].filter((row) => row.seq > position);
    for (const event of waiting.sort((a, b) => a.seq - b.seq)) {
      check(!previous || previous <= event.at, 'TIME');
      previous = event.at;
    }

    const candidate = rules ? stage(projections, applied, rules) : null;
    bind(position + applied.length);
    for (const [seq, event] of fresh) {
      rows.set(seq, event);
      ids.add(event.id);
    }
    projections = candidate;
    position += applied.length;
    return { ...state(), accepted: applied.length, duplicates };
  }

  for (const packet of journal.read()) accept(packet, { persist: false, source: Object.hasOwn(packet, 'digest') });

  function replay({ from = 1, to = position } = {}) {
    if (!position && from === 1 && to === 0) return [];
    check(quantity(from) && from > 0 && quantity(to) && from <= to && to <= position, 'REPLAY');
    return structuredClone(Array.from({ length: to - from + 1 }, (_, i) => rows.get(from + i)));
  }

  return {
    state, replay,
    commit: (packet) => accept(jsonCopy(packet)),
    commitSource: (packet) => accept(jsonCopy(packet), { source: true }),
    rows: () => replay().map(({ data }) => data),
    snapshot() {
      check(projections, 'POLICY');
      return { ...state(), ...view(projections) };
    },
  };
}
