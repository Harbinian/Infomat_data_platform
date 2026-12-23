export class CatalogError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

export function identifier(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(value) &&
    !['__proto__', 'constructor', 'prototype'].includes(value);
}

export function request(condition) {
  if (!condition) throw new CatalogError(400, 'INVALID_REQUEST', '请核对查询条件、列名和分页范围。');
}

export function permitted(condition) {
  if (!condition) throw new CatalogError(403, 'FORBIDDEN', '无权读取所请求的数据。');
}

export function matchVersion(version, expected) {
  if (expected !== undefined && version !== expected)
    throw new CatalogError(409, 'VERSION_CHANGED', '数据版本已变化，请刷新目录。');
}

function check(condition) {
  if (!condition) throw new TypeError('Invalid catalog snapshot');
}

function shape(value, names) {
  check(record(value) && names.every(name => Object.hasOwn(value, name)) &&
    Object.keys(value).length === names.length);
}

const text = value => typeof value === 'string' && value.trim().length > 0;
const scalar = value => value === null || typeof value === 'boolean' || typeof value === 'string' ||
  (Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)));

// Copy projected scalars so neither the caller nor a row predicate can mutate a release.
export function indexDatasets(version, datasets) {
  check(text(version) && Array.isArray(datasets) && datasets.length > 0);
  const index = new Map();
  for (const item of datasets) {
    shape(item, ['id', 'label', 'description', 'fields', 'rows']);
    const { id, label, description, fields, rows } = item;
    check(identifier(id) && !index.has(id) && text(label) && typeof description === 'string');
    check(Array.isArray(fields) && fields.length > 0 && Array.isArray(rows));
    const names = new Set();
    for (const field of fields) {
      shape(field, ['name', 'label', 'required']);
      check(identifier(field.name) && !names.has(field.name) && text(field.label) &&
        typeof field.required === 'boolean');
      names.add(field.name);
    }
    const records = [];
    for (const row of rows) {
      check(record(row) && Object.keys(row).every(key => names.has(key) && scalar(row[key])));
      records.push(Object.freeze(Object.fromEntries(fields.map(({ name }) =>
        [name, Object.hasOwn(row, name) ? row[name] : null]))));
    }
    index.set(id, { id, label, description, names, fields: fields.map(field => ({ ...field })), rows: records });
  }
  return index;
}

export function validateEdges(index, edges) {
  check(Array.isArray(edges));
  const unique = new Map();
  for (const edge of edges) {
    shape(edge, ['from', 'to']);
    const { from, to } = edge;
    check(index.has(from) && index.has(to));
    unique.set(JSON.stringify([from, to]), { from, to });
  }
  return [...unique.values()];
}
