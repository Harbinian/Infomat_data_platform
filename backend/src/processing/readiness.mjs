import { check, shape, quantity, instant } from './cdm.mjs';

const sources = ['bom', 'inventory', 'transit', 'reservation'];
const supply = new Set([...sources, 'invalidate']);

export function supplyState() {
  return {
    supply: new Map(sources.map((name) => [name, new Map()])),
    byProduct: new Map(),
    ordersToRefresh: new Set(),
    materialsToRefresh: new Set(),
    components: new Map(),
    demand: new Map(),
    allocations: new Map(),
    readiness: new Map(),
  };
}

function sum(a, b) {
  check(quantity(a + b), 'OVERFLOW');
  return a + b;
}

export function applySupply(state, event) {
  const { type, data, seq, at } = event;
  if (!supply.has(type)) return false;
  const { code } = data ?? {};
  check(state.materials.has(code), 'UNKNOWN_CODE');
  const key = type === 'invalidate' ? data.kind : type;
  const table = state.supply.get(key);
  check(table);
  if (type === 'invalidate') {
    shape(data, ['code', 'kind']);
    table.delete(code);
  } else if (type === 'inventory') {
    shape(data, ['code', 'quantity']);
    check(quantity(data.quantity));
    table.set(code, { seq, at, count: data.quantity });
  } else if (type === 'bom') {
    shape(data, ['code', 'lines']);
    check(Array.isArray(data.lines) && data.lines.length);
    const lines = new Map();
    for (const line of data.lines) {
      shape(line, ['code', 'units']);
      check(state.materials.has(line.code) && line.code !== code && !lines.has(line.code));
      check(quantity(line.units) && line.units > 0);
      lines.set(line.code, line.units);
    }
    table.set(code, { seq, lines });
  } else if (type === 'transit') {
    shape(data, ['code', 'inbound']);
    check(Array.isArray(data.inbound));
    const inbound = data.inbound.map((row) => {
      shape(row, ['quantity', 'eta']);
      check(quantity(row.quantity));
      return { quantity: row.quantity, eta: instant(row.eta) };
    });
    inbound.sort((a, b) => (a.eta < b.eta ? -1 : a.eta > b.eta ? 1 : 0));
    table.set(code, { seq, at, inbound });
  } else {
    shape(data, ['code', 'allocations']);
    check(Array.isArray(data.allocations));
    const holds = new Map();
    let total = 0;
    for (const row of data.allocations) {
      shape(row, ['orderId', 'quantity']);
      check(state.orders.has(row.orderId) && !holds.has(row.orderId) && quantity(row.quantity));
      total = sum(total, row.quantity);
      holds.set(row.orderId, row.quantity);
    }
    table.set(code, { seq, at, holds, total });
  }
  if (key === 'bom') {
    for (const id of state.byProduct.get(code) ?? []) state.ordersToRefresh.add(id);
  } else state.materialsToRefresh.add(code);
  return true;
}

export function refreshOrder(state, id) {
  const { code } = state.orders.get(id);
  if (!state.byProduct.has(code)) state.byProduct.set(code, new Set());
  state.byProduct.get(code).add(id);
  state.ordersToRefresh.add(id);
}

function refreshDemand(state, id, policy) {
  for (const code of state.components.get(id) ?? []) {
    state.demand.get(code).delete(id);
    state.materialsToRefresh.add(code);
  }
  const order = state.orders.get(id);
  const lines = state.supply.get('bom').get(order.code)?.lines;
  const active = !policy.inactive.includes(order.state) && order.remaining > 0;
  const components = [];
  if (active && lines) {
    for (const [code, units] of lines) {
      const required = order.remaining * units;
      check(quantity(required), 'OVERFLOW');
      if (!state.demand.has(code)) state.demand.set(code, new Map());
      state.demand.get(code).set(id, required);
      components.push(code);
      state.materialsToRefresh.add(code);
    }
  }
  state.components.set(id, components);
}

function allocate(state, code, policy, affected) {
  const demand = state.demand.get(code) ?? new Map();
  const ids = [...demand.keys()].sort((a, b) => {
    const left = state.orders.get(a).dueAt,
      right = state.orders.get(b).dueAt;
    return left === right ? (a < b ? -1 : a === b ? 0 : 1) : left < right ? -1 : 1;
  });
  const balance = state.supply.get('inventory').get(code);
  const holds = state.supply.get('reservation').get(code);
  const transit = state.supply.get('transit').get(code);
  const reasons = [];
  if (!balance) reasons.push('inventory');
  if (!holds) reasons.push('reservation');
  if (!transit && policy.includeTransit) reasons.push('transit');
  if (balance && holds && holds.total > balance.count) reasons.push('over_reserved');
  const available = new Map();
  state.allocations.set(code, available);
  let free = reasons.length ? 0 : balance.count - holds.total;
  const incoming = policy.includeTransit ? (transit?.inbound ?? []) : [];
  const oldestSupplyAt = reasons.length
    ? null
    : [balance.at, holds.at, ...(policy.includeTransit ? [transit.at] : [])].sort()[0];
  let cursor = 0,
    due = 0;
  for (const id of ids) {
    affected.add(id);
    const required = demand.get(id);
    if (reasons.length) {
      available.set(id, { code, required, reasons, short: null });
      continue;
    }
    while (cursor < incoming.length && incoming[cursor].eta <= state.orders.get(id).dueAt) {
      due = sum(due, incoming[cursor++].quantity);
    }
    const reserved = Math.min(required, holds.holds.get(id) ?? 0);
    const stock = Math.min(required - reserved, free);
    const inbound = Math.min(required - reserved - stock, due);
    free -= stock;
    due -= inbound;
    available.set(id, {
      code,
      required,
      reserved,
      stock,
      inbound,
      short: required - reserved - stock - inbound,
      oldestSupplyAt,
      sources: {
        inventory: balance.seq,
        reservation: holds.seq,
        transit: policy.includeTransit ? transit.seq : null,
      },
    });
  }
}

// A single stock edit can affect all orders competing for that component. Rebuild
// each such pool once after the whole batch, including removed BOM demand.
export function materialize(state, policy) {
  const affected = new Set(state.ordersToRefresh);
  for (const id of state.ordersToRefresh) refreshDemand(state, id, policy);
  for (const code of state.materialsToRefresh) allocate(state, code, policy, affected);
  for (const orderId of affected) {
    const order = state.orders.get(orderId);
    const bom = state.supply.get('bom').get(order.code);
    const items = state.components.get(orderId).map((code) => state.allocations.get(code).get(orderId));
    const status = policy.inactive.includes(order.state)
      ? 'inactive'
      : !order.remaining
        ? 'fulfilled'
        : !bom || items.some((item) => item.short === null)
          ? 'unknown'
          : items.some((item) => item.short > 0)
            ? 'short'
            : 'ready';
    state.readiness.set(orderId, {
      orderId,
      code: order.code,
      orderSeq: order.seq,
      bomSeq: bom?.seq ?? null,
      status,
      items,
    });
  }
  state.ordersToRefresh.clear();
  state.materialsToRefresh.clear();
}

export function readiness(state, ids, { minSeq = 0, now, maxAgeMs, maxSupplyAgeMs } = {}) {
  check(Array.isArray(ids) && quantity(minSeq));
  check(state.seq >= minSeq, 'STALE');
  let time;
  if (maxAgeMs !== undefined || maxSupplyAgeMs !== undefined) {
    time = Date.parse(instant(now));
    check(state.at && time >= Date.parse(state.at), 'TIME');
    if (maxAgeMs !== undefined) check(quantity(maxAgeMs) && time - Date.parse(state.at) < maxAgeMs, 'STALE');
    if (maxSupplyAgeMs !== undefined) check(quantity(maxSupplyAgeMs), 'TIME');
  }
  return structuredClone(
    ids.map((id) => {
      const row = state.readiness.get(id);
      if (row && maxSupplyAgeMs !== undefined) {
        check(
          row.items.every(
            (item) => !item.oldestSupplyAt || time - Date.parse(item.oldestSupplyAt) < maxSupplyAgeMs
          ),
          'STALE_SUPPLY'
        );
      }
      return row ? { ...row, orderSeq: state.orders.get(id).seq, seq: state.seq, at: state.at } : null;
    })
  );
}
