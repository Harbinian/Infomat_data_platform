import { check, shape, symbol, text, quantity, instant, windowBounds } from './cdm.mjs';

export function applyOrder(state, event, policy) {
  const { type, data, seq, at } = event;
  if (type === 'material') {
    shape(data, ['code', 'label']);
    check(text(data.code, 128) && text(data.label, 255));
    state.materials.set(data.code, { ...data, seq, at });
    return;
  }
  check(symbol(data?.orderId));
  const { orderId } = data;
  const prior = state.orders.get(orderId);
  let row;
  if (type === 'order') {
    shape(data, ['orderId', 'code', 'quantity', 'dueAt']);
    check(!prior && state.materials.has(data.code) && quantity(data.quantity) && data.quantity > 0);
    row = {
      orderId,
      code: data.code,
      state: policy.initial,
      planned: data.quantity,
      dueAt: instant(data.dueAt),
      actual: 0,
      scrap: 0,
    };
    state.history.set(orderId, []);
    state.executions.set(orderId, []);
    state.transfers.set(orderId, []);
  } else {
    check(prior, 'ORDER');
    row = { ...prior };
    if (type === 'plan') {
      shape(data, ['orderId', 'quantity', 'dueAt']);
      check(!policy.inactive.includes(prior.state), 'STATE');
      check(quantity(data.quantity) && data.quantity > 0);
      row.planned = data.quantity;
      row.dueAt = instant(data.dueAt);
    } else if (type === 'transition' || type === 'source-state') {
      let next;
      if (type === 'source-state') {
        shape(data, ['orderId', 'source', 'status']);
        const { source, status } = data;
        const mapping = policy.mappings?.find((m) => m.source === source && m.status === status);
        check(mapping, 'MAPPING');
        next = mapping.state;
        row.sourceState = { source, status };
      } else {
        shape(data, ['orderId', 'state']);
        next = data.state;
        delete row.sourceState;
      }
      check(policy.transitions[prior.state].includes(next), 'STATE');
      row.state = next;
    } else if (type === 'operation-transfer') {
      shape(data, ['orderId', 'from', 'to']);
      check(policy.reporting.includes(prior.state), 'STATE');
      check(
        data.from === (prior.operation ?? null) &&
          data.from !== data.to &&
          (data.to === null || symbol(data.to)),
        'OPERATION'
      );
      row.operation = data.to;
      state.transfers.get(orderId).push({ ...data, seq, at, id: event.id });
    } else {
      check(type === 'report');
      shape(data, ['orderId', 'operation', 'good', 'scrap']);
      check(policy.reporting.includes(prior.state), 'STATE');
      check(
        symbol(data.operation) && quantity(data.good) && quantity(data.scrap) && (data.good || data.scrap)
      );
      check(!Object.hasOwn(prior, 'operation') || prior.operation === data.operation, 'OPERATION');
      state.executions.get(orderId).push({ ...data, id: event.id, seq, at });
      if (data.operation === policy.completionStep) {
        row.actual += data.good;
        row.scrap += data.scrap;
        check(quantity(row.actual) && quantity(row.scrap), 'OVERFLOW');
      }
    }
  }
  Object.assign(row, {
    seq,
    at,
    variance: row.actual - row.planned,
    remaining: Math.max(0, row.planned - row.actual),
  });
  state.orders.set(orderId, row);
  state.history.get(orderId).push(row);
}

export function snapshotAt(timeline = [], { at, seq } = {}) {
  if (at !== undefined) instant(at);
  if (seq !== undefined) check(quantity(seq));
  let lo = 0,
    hi = timeline.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const row = timeline[mid];
    if ((at === undefined || row.at <= at) && (seq === undefined || row.seq <= seq)) lo = mid + 1;
    else hi = mid;
  }
  return lo === 0 ? null : structuredClone(timeline[lo - 1]);
}

export function history(timeline = [], { from, to } = {}) {
  const contains = windowBounds(from, to);
  return timeline.filter((row) => contains(row.at)).map((row) => ({ ...row }));
}
