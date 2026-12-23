const isDigest = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

function check(ok, code = 'JOB_CONTRACT') {
  if (!ok) throw Object.assign(new Error(code), { code });
}

function record(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  );
}

function shape(object, keys) {
  check(
    record(object) &&
      Object.keys(object).length === keys.length &&
      keys.every((key) => Object.hasOwn(object, key))
  );
}

function nameIsValid(value) {
  return (
    typeof value === 'string' &&
    /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(value) &&
    value !== 'prototype' &&
    !Object.hasOwn(Object.prototype, value)
  );
}

function list(value) {
  return Array.isArray(value) && value.length > 0;
}

function compileJoins(tables, joins) {
  check(joins.length === tables.length - 1, 'JOB_JOIN');
  const available = new Map([[tables[0].id, tables[0]]]);
  return joins.map((join, i) => {
    shape(join, ['input', 'on']);
    const right = tables[i + 1];
    check(join.input === right.id && list(join.on) && join.on.length === right.key.length, 'JOB_JOIN');
    const used = new Set();
    const on = join.on.map((pair, j) => {
      shape(pair, ['left', 'right']);
      const key = right.key[j];
      check(
        pair.right === right.id + '.' + key &&
          typeof pair.left === 'string' &&
          pair.left.split('.').length === 2 &&
          !used.has(pair.left),
        'JOB_JOIN'
      );
      used.add(pair.left);
      const [input, alias] = pair.left.split('.');
      const leftField = available.get(input)?.fields.get(alias);
      const rightField = right.fields.get(key);
      check(leftField?.type === rightField.type, 'JOB_JOIN');
      return { input, alias, leftFieldId: leftField.id, rightFieldId: rightField.id };
    });
    available.set(right.id, right);
    return { input: right.id, on };
  });
}

function compile({ catalog, contract, inputs }) {
  shape(contract, ['id', 'version', 'inputs', 'joins', 'columns']);
  check(isDigest(catalog?.version) && contract.version === catalog.version, 'JOB_VERSION');
  check(
    nameIsValid(contract.id) &&
      list(contract.inputs) &&
      list(contract.columns) &&
      Array.isArray(contract.joins)
  );
  check(Array.isArray(catalog.nodes), 'JOB_FIELD');
  const nodes = new Map();
  for (const node of catalog.nodes) {
    if (node && typeof node.id === 'string') nodes.set(node.id, nodes.has(node.id) ? null : node);
  }
  check(record(inputs) && Object.keys(inputs).length === contract.inputs.length, 'JOB_INPUT');
  const byId = new Map();
  for (const input of contract.inputs) {
    shape(input, ['id', 'key', 'fields']);
    const { id, key } = input;
    check(
      nameIsValid(id) && !byId.has(id) && list(input.fields) && list(key) && key.length === new Set(key).size
    );
    check(Object.hasOwn(inputs, id) && Array.isArray(inputs[id]), 'JOB_INPUT');
    const fields = new Map();
    const bound = new Set();
    let owner;
    for (const field of input.fields) {
      shape(field, ['id', 'as', 'type', 'required']);
      check(nameIsValid(field.as) && !fields.has(field.as) && !bound.has(field.id));
      check(
        typeof field.required === 'boolean' &&
          ['string', 'number', 'integer', 'boolean', 'date'].includes(field.type)
      );
      const node = nodes.get(field.id);
      check(
        node?.layer === 'physical' &&
          node.excluded === false &&
          !['all_empty', 'default_only'].includes(node.usage) &&
          [node.id, node.system, node.table, node.name, node.sourceId].every(
            (v) => typeof v === 'string' && v.trim()
          ),
        'JOB_FIELD'
      );
      owner ??= node;
      check(
        node.system === owner.system && node.table === owner.table && node.sourceId === owner.sourceId,
        'JOB_FIELD'
      );
      fields.set(field.as, field);
      bound.add(field.id);
    }
    check(key.every((alias) => fields.get(alias)?.required));
    byId.set(id, { id, key, fields });
  }
  const tables = [...byId.values()];
  const joins = compileJoins(tables, contract.joins);
  const projected = new Set();
  const names = new Set();
  const columns = contract.columns.map((column) => {
    shape(column, ['name', 'from']);
    const { name, from } = column;
    check(nameIsValid(name) && !names.has(name) && typeof from === 'string' && from.split('.').length === 2);
    const [input, alias] = from.split('.');
    const field = byId.get(input)?.fields.get(alias);
    check(field && !projected.has(field.id));
    projected.add(field.id);
    names.add(name);
    return { name, input, alias, field };
  });
  return { tables, joins, columns };
}

const reasons = {
  INVALID_ROW: '输入行须为对象。',
  UNDECLARED_COLUMN: '该行包含任务未声明的列。',
  MISSING_KEY: '该行缺少唯一键的必填值。',
  MISSING_VALUE: '该行缺少必填字段值。',
  INVALID_TYPE: '字段值不符合声明类型或日期格式。',
  DUPLICATE_KEY: '唯一键重复，所有同键行均已隔离。',
  MISSING_JOIN_KEY: '关联条件缺少键值，未执行匹配。',
  NO_MATCH: '没有完整匹配的关联行。',
  AMBIGUOUS_MATCH: '关联键存在多条记录，无法唯一定位。',
  INVALID_MATCH: '关联行未通过字段检查。',
};

function reject(rejected, input, row, code) {
  rejected.push({ input, row, code, reason: reasons[code] });
}

export function isJobValue(value, type) {
  switch (type) {
    case 'number':
      return Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value));
    case 'integer':
      return Number.isSafeInteger(value);
    case 'string':
      return typeof value === 'string' && value.trim().length > 0;
    case 'boolean':
      return typeof value === 'boolean';
    case 'date': {
      if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000'))
        return false;
      const date = new Date(value + 'T00:00:00Z');
      return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
    }
    default:
      return false;
  }
}

function parseRow({ key, fields }, raw, row) {
  if (!record(raw)) return { row, error: 'INVALID_ROW' };
  let error = Object.keys(raw).some((alias) => !fields.has(alias)) ? 'UNDECLARED_COLUMN' : null;
  const value = Object.create(null);
  for (const [alias, field] of fields) {
    const item = Object.hasOwn(raw, alias) ? raw[alias] : undefined;
    if (item == null || (typeof item === 'string' && !item.trim())) {
      if (key.includes(alias)) return { row, error: 'MISSING_KEY' };
      if (field.required) error ??= 'MISSING_VALUE';
      value[alias] = null;
    } else if (!isJobValue(item, field.type)) {
      if (key.includes(alias)) return { row, error: 'INVALID_TYPE' };
      error ??= 'INVALID_TYPE';
    } else {
      value[alias] = item;
    }
  }
  return { row, error, value, key: JSON.stringify(key.map((alias) => value[alias])) };
}

function indexRows(table, raw, rejected) {
  const rows = Array.from(raw, (value, i) => parseRow(table, value, i + 1));
  const index = new Map();
  // Count every readable key before filtering invalid payloads. A broken duplicate
  // must never make another row look like the only possible match.
  for (const entry of rows) {
    if (entry.key !== undefined) index.set(entry.key, index.has(entry.key) ? null : entry);
  }
  for (const entry of rows) {
    if (index.get(entry.key) === null) entry.error = 'DUPLICATE_KEY';
    if (entry.error) reject(rejected, table.id, entry.row, entry.error);
  }
  return index;
}

function match(records, joins, indexes) {
  for (const { input, on } of joins) {
    const values = on.map((pair) => records.get(pair.input).value[pair.alias]);
    if (values.includes(null)) return 'MISSING_JOIN_KEY';
    const entry = indexes.get(input).get(JSON.stringify(values));
    if (entry === undefined) return 'NO_MATCH';
    if (entry === null) return 'AMBIGUOUS_MATCH';
    if (entry.error) return 'INVALID_MATCH';
    records.set(input, entry);
  }
}

export function runJob(job) {
  check(record(job));
  const { tables, joins, columns } = compile(job);
  const { catalog, contract, inputs } = job;
  const lineage = {
    inputs: tables.map(({ id, fields, key }) => ({
      id,
      fieldIds: Array.from(fields.values(), (field) => field.id),
      keyFieldIds: key.map((alias) => fields.get(alias).id),
    })),
    joins: joins.map(({ input, on }) => ({
      input,
      basis: 'contract_only',
      on: on.map(({ leftFieldId, rightFieldId }) => ({ leftFieldId, rightFieldId })),
    })),
    columns: columns.map(({ name, input, field }) => ({ name, input, fieldId: field.id })),
    rows: [],
  };
  const rows = [];
  const rejected = [];
  const root = tables[0].id;
  const inputRows = tables.reduce((sum, table) => sum + inputs[table.id].length, 0);
  const indexes = new Map(tables.map((table) => [table.id, indexRows(table, inputs[table.id], rejected)]));
  for (const entry of indexes.get(root).values()) {
    if (!entry || entry.error) continue;
    const records = new Map([[root, entry]]);
    const error = match(records, joins, indexes);
    if (error) {
      reject(rejected, root, entry.row, error);
      continue;
    }
    rows.push(
      Object.fromEntries(columns.map(({ name, input, alias }) => [name, records.get(input).value[alias]]))
    );
    lineage.rows.push({
      row: rows.length,
      sources: Object.fromEntries(Array.from(records, ([id, record]) => [id, record.row])),
    });
  }
  return {
    id: contract.id,
    version: catalog.version,
    summary: { inputRows, outputRows: rows.length, rejectedRows: rejected.length },
    columns: columns.map(({ name, field }) => ({
      name,
      type: field.type,
      nullable: !field.required,
      fieldId: field.id,
    })),
    rows,
    rejected,
    lineage,
  };
}
