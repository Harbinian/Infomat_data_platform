export function check(ok, code = 'INPUT') {
  if (!ok) throw Object.assign(new Error(code), { code });
}

export function shape(obj, keys) {
  check(
    obj &&
      typeof obj === 'object' &&
      !Array.isArray(obj) &&
      Object.keys(obj).length === keys.length &&
      keys.every((k) => Object.hasOwn(obj, k))
  );
}

export const symbol = (value) => typeof value === 'string' && /^[\p{L}\p{N}_.:-]{1,96}$/u.test(value);
export const quantity = (value) => Number.isSafeInteger(value) && value >= 0;
export const text = (value, limit) =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= limit &&
  value === value.trim() &&
  !/[\u0000-\u001f]/u.test(value);
export function instant(value) {
  check(
    typeof value === 'string' &&
      value.length === 24 &&
      Number.isFinite(Date.parse(value)) &&
      new Date(value).toISOString() === value,
    'TIME'
  );
  return value;
}

export function envelope(event) {
  shape(event, ['id', 'seq', 'at', 'type', 'data']);
  check(event.data && typeof event.data === 'object' && !Array.isArray(event.data));
  check(symbol(event.id) && symbol(event.type) && quantity(event.seq) && event.seq > 0);
  instant(event.at);
}

// Inject all workflow choices. A replay must never inherit a host-specific mapping.
export function policyFor(input) {
  check(input && typeof input === 'object', 'POLICY');
  const config = structuredClone(input);
  shape(config, [
    'version', 'initial', 'completionStep', 'includeTransit', 'reporting', 'inactive', 'transitions',
    ...(Object.hasOwn(config, 'mappings') ? ['mappings'] : []),
  ]);
  check(config.transitions && typeof config.transitions === 'object' && !Array.isArray(config.transitions), 'POLICY');
  const states = Object.keys(config.transitions);
  const valid = (list) => Array.isArray(list) && list.every((s) => states.includes(s));
  check(
    symbol(config.version) &&
      symbol(config.completionStep) &&
      typeof config.includeTransit === 'boolean' &&
      states.every(symbol) &&
      states.includes(config.initial) &&
      valid(config.reporting) &&
      valid(config.inactive) &&
      !config.reporting.some((s) => config.inactive.includes(s)) &&
      Object.values(config.transitions).every(valid),
    'POLICY'
  );
  if ('mappings' in config) {
    check(Array.isArray(config.mappings), 'POLICY');
    const seen = new Set();
    for (const mapping of config.mappings) {
      shape(mapping, ['source', 'status', 'state']);
      const { source, status, state } = mapping;
      const key = JSON.stringify([source, status]);
      check(symbol(source) && symbol(status) && states.includes(state) && !seen.has(key), 'POLICY');
      seen.add(key);
    }
  }
  return config;
}

export function windowBounds(from, to) {
  if (from !== undefined) instant(from);
  if (to !== undefined) instant(to);
  check(from === undefined || to === undefined || from < to, 'TIME');
  return (instantAt) => (from === undefined || instantAt >= from) && (to === undefined || instantAt < to);
}
