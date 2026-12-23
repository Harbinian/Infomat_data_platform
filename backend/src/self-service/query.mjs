import { identifier, permitted, request } from '../contracts/catalog.mjs';

function pageNumber(value) {
  if (typeof value === 'string' && /^[1-9]\d*$/.test(value)) value = Number(value);
  request(Number.isSafeInteger(value) && value > 0);
  return value;
}

export function selectRows(rows, fields, input) {
  const allowed = fields.map(field => field.name);
  const { columns = allowed, q = '' } = input;
  const selected = typeof columns === 'string' ? columns.split(',') : columns;
  request(Array.isArray(selected) && selected.length && new Set(selected).size === selected.length);
  for (const name of selected) {
    request(identifier(name));
    permitted(allowed.includes(name));
  }
  const page = pageNumber(input.page === undefined ? 1 : input.page);
  const size = pageNumber(input.size === undefined ? 20 : input.size);
  const offset = (page - 1) * size;
  request(size <= 100 && Number.isSafeInteger(offset));
  request(typeof q === 'string' && q.length <= 256 && !/[\x00-\x1f\x7f]/.test(q));
  const term = q.trim().toLowerCase();
  const result = { columns: [...selected], rows: [], total: 0, page, size };
  // Filter and count only within the authorized projection, in snapshot order.
  for (const row of rows) {
    if (term && !selected.some(name => String(row[name] ?? '').toLowerCase().includes(term))) continue;
    result.total++;
    if (result.total <= offset || result.rows.length === size) continue;
    result.rows.push(Object.fromEntries(selected.map(name => [name, row[name]])));
  }
  return result;
}
