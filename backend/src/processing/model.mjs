import { check, envelope } from './cdm.mjs';
import { applyOrder, snapshotAt, history } from './orders.mjs';
import { applySupply, supplyState, refreshOrder, materialize, readiness } from './readiness.mjs';
import { applyQuality, qualityState, trace } from './trace.mjs';

export function initialState() {
  return {
    ...qualityState(),
    ...supplyState(),
    materials: new Map(),
    orders: new Map(),
    history: new Map(),
    executions: new Map(),
    transfers: new Map(),
    at: null,
    seq: 0,
  };
}

function apply(state, event, policy) {
  envelope(event);
  check(event.seq === state.seq + 1, 'GAP');
  check(!state.at || event.at >= state.at, 'TIME');
  if (!applySupply(state, event) && !applyQuality(state, event)) {
    applyOrder(state, event, policy);
    if (event.type !== 'material' && event.type !== 'operation-transfer')
      refreshOrder(state, event.data.orderId);
  }
  state.seq = event.seq;
  state.at = event.at;
}

// Publish a batch only after all five projections validate and allocation succeeds.
export function stage(state, events, policy) {
  const candidate = structuredClone(state);
  for (const event of events) apply(candidate, event, policy);
  materialize(candidate, policy);
  return candidate;
}

export function view(state) {
  return {
    material: (code) => structuredClone(state.materials.get(code) ?? null),
    order: (id, options) => snapshotAt(state.history.get(id), options),
    readiness: (ids, options) => readiness(state, ids, options),
    executions: (id, options) => history(state.executions.get(id), options),
    transfers: (id, options) => history(state.transfers.get(id), options),
    trace: (id, options) => trace(state, id, options),
  };
}
