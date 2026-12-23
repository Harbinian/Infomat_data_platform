export function filterCatalog(items, input) {
  const term = input.trim().toLowerCase();
  if (!term) return items;
  return items.filter(({ id, label, description, fields }) =>
    [id, label, description, ...fields.flatMap(field => [field.name, field.label])]
      .some(value => value?.toLowerCase().includes(term)));
}

export function queryPath({ id, columns, page, q, version }) {
  if (!version) throw new Error('请刷新目录后重试。');
  if (!columns.length || columns.some(name => !name || name.includes(','))) {
    throw new Error('请选择有效字段');
  }
  const params = new URLSearchParams({ id, columns: columns.join(','), page, size: 20, q, version });
  return '/api/query?' + params;
}

export function queryTable(result, request, fields) {
  const { columns, rows, total, size, page } = result;
  const labels = new Map(fields.map(({ name, label }) => [name, label]));
  if (!Array.isArray(columns) || !columns.length || columns.length !== new Set(columns).size ||
      columns.length !== request.columns.length ||
      columns.some((name, index) => request.columns[index] !== name || !labels.has(name)) ||
      !Number.isSafeInteger(total) || total < 0 || page !== request.page || size !== 20 ||
      !Array.isArray(rows) || rows.length > size) {
    throw new Error('查询结果与所选字段或页码不一致');
  }
  return {
    columns: columns.map(key => ({ key, label: labels.get(key) || key })),
    rows: rows.map(row => Object.fromEntries(columns.map(key => [key, Object.hasOwn(row, key) ? row[key] : '']))),
  };
}

// One active request per view. Never render a delayed result from a previous selection.
export function createReader() {
  let active;
  const cancel = () => active?.abort();
  async function read(path, render, fail) {
    cancel();
    active = new AbortController();
    const { signal } = active;
    try {
      const response = await fetch(path, {
        cache: 'no-store', credentials: 'omit', redirect: 'error', mode: 'same-origin', signal,
      });
      const body = await response.json();
      if (signal.aborted) return;
      if (!response.ok) {
        fail(body.error?.message || '无法读取数据，请重新选择或刷新目录。', response.status);
        return;
      }
      render(body);
    } catch {
      if (!signal.aborted) fail('读取失败，请检查服务或刷新目录后重试。');
    }
  }
  return { cancel, read };
}
