import { createPipeline } from '../jobs/pipeline.mjs';
import { check, quantity, shape, symbol } from '../processing/cdm.mjs';
import { hash, jsonCopy } from '../processing/journal.mjs';

export function manifest(scope, revision, events) {
  check(symbol(scope) && symbol(revision) && Array.isArray(events), 'BOUNDARY');
  return { scope, revision, position: events.length, digest: hash(events) };
}

// The supplied reader owns the source. One round publishes the entire verified
// prefix or nothing, so a failed page can be retried from the previous receipt.
export function createReceiver({ source, limit = 50, scope = 'demo', capacity = 4096, ...options }) {
  check(typeof source?.boundary === 'function' && typeof source?.changes === 'function', 'CONFIG');
  check(quantity(limit) && limit > 0 && limit <= 100, 'CONFIG');
  const pipeline = createPipeline({ scope, capacity, ...options });
  check(pipeline.state().pending === 0, 'GAP');
  let phase = 'idle';
  let attempts = 0;

  async function poll() {
    check(phase !== 'running', 'BUSY');
    phase = 'running';
    attempts++;
    try {
      const cut = jsonCopy(await source.boundary());
      shape(cut, ['scope', 'revision', 'position', 'digest']);
      const { revision, position } = cut;
      check(cut.scope === scope && symbol(revision), 'SCOPE');
      let after = pipeline.state().position;
      check(quantity(position) && position >= after, 'POSITION');
      check(position - after <= capacity, 'BACKPRESSURE');
      const events = [];
      while (after < position) {
        const page = jsonCopy(await source.changes({ after, limit, revision }));
        check(page.revision === revision, 'CROSS_VERSION');
        check(Array.isArray(page.changes) && page.changes.length && page.changes.length <= limit, 'CURSOR');
        for (const event of page.changes) {
          check(event?.seq === after + 1 && event.seq <= position, 'GAP');
          events.push(event);
          after = event.seq;
        }
        check(page.next === after && page.more === (after < position), 'CURSOR');
      }
      check(cut.digest === hash([...pipeline.replay(), ...events]), 'SOURCE_CONFLICT');
      check(hash(jsonCopy(await source.boundary())) === hash(cut), 'CROSS_VERSION');
      const result = events.length
        ? pipeline.commit({ batch: revision, events })
        : { ...pipeline.state(), accepted: 0, duplicates: 0 };
      phase = 'succeeded';
      return result;
    } catch (error) {
      phase = 'failed';
      throw error;
    }
  }

  return {
    poll,
    status: () => ({ ...pipeline.state(), phase, attempts }),
    replay: pipeline.replay,
    rows: pipeline.rows,
    snapshot: pipeline.snapshot,
  };
}
