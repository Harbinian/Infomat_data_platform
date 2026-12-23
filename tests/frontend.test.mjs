import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createReader, filterCatalog, queryPath, queryTable } from '../frontend/src/catalog.js';

const fields = [{ name: 'title', label: '名称' }, { name: 'group', label: '分组' }];
const items = [
  { id: 'sampleA', label: '样本甲', description: '数据表', fields },
  { id: 'sampleB', label: '样本乙', fields: [] },
];
const request = { id: 'sample&A', columns: ['title'], page: 2, q: '新+旧 & #1', version: 'v1' };

test('catalog searches identifiers, descriptions and fields without changing the source', () => {
  for (const term of ['  SAMPLEA ', '甲', '数据表', 'group', '名称']) {
    assert.deepEqual(filterCatalog(items, term), [items[0]]);
  }
  assert.deepEqual(filterCatalog(items, '  '), items);
  assert.deepEqual(filterCatalog(items, 'missing'), []);
  assert.equal(items.length, 2);
});

test('query parameters are encoded individually and empty selections cannot request all fields', () => {
  const url = new URL(queryPath(request), 'https://example.invalid');
  assert.equal(url.pathname, '/api/query');
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    id: request.id, columns: 'title', page: '2', size: '20', q: request.q, version: 'v1',
  });
  assert.throws(() => queryPath({ ...request, version: undefined }));
  for (const columns of [[], [''], ['title,group']]) {
    assert.throws(() => queryPath({ ...request, columns }));
  }
});

test('only matching page and catalog fields are shown, preserving false and zero', () => {
  const data = {
    columns: ['title'], rows: [{ title: 0, group: 'extra' }, { title: false }],
    total: 22, page: 2, size: 20,
  };
  assert.deepEqual(queryTable(data, request, fields), {
    columns: [{ key: 'title', label: '名称' }], rows: [{ title: 0 }, { title: false }],
  });
  for (const invalid of [{ columns: ['group'] }, { columns: ['title', 'title'] }, { page: 1 }, { total: -1 }]) {
    assert.throws(() => queryTable({ ...data, ...invalid }, request, fields));
  }
  assert.throws(() => queryTable(data, request, []));
});

test('stale or cancelled reads cannot override a new selection or an access denial', async t => {
  const pending = [];
  const seen = [];
  t.mock.method(globalThis, 'fetch', (path, options) => new Promise(resolve => {
    pending.push({ path, options, resolve });
  }));
  const reader = createReader();
  const read = path => reader.read(path, data => seen.push(data), error => seen.push(error));
  const old = read('/api/lineage');
  const current = read('/api/query');
  assert.ok(pending[0].options.signal.aborted);
  assert.equal(pending[1].options.cache, 'no-store');
  assert.equal(pending[1].options.mode, 'same-origin');
  assert.equal(pending[1].options.credentials, 'omit');
  pending[1].resolve(Response.json({ error: { message: '无权查询' } }, { status: 403 }));
  await current;
  pending[0].resolve(Response.json({ edges: [] }));
  await old;
  const hidden = read('/api/quality');
  reader.cancel();
  pending[2].resolve(Response.json({ checks: [] }));
  await hidden;
  assert.deepEqual(seen, ['无权查询']);
});

test('page references local assets and renders API values without HTML interpolation', () => {
  const read = path => readFileSync(new URL('../frontend' + path, import.meta.url), 'utf8');
  const html = read('/index.html');
  const paths = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map(match => match[1]);
  assert.equal(paths.length, 4);
  for (const path of paths) {
    assert.match(path, /^\/src\/[\w./-]+$/);
    assert.ok(read(path).length > 0);
  }
  for (const path of ['/src/app.js', '/src/shared/ui.js', '/src/catalog.js']) {
    assert.doesNotMatch(read(path), /innerHTML|insertAdjacentHTML|document\.write|localStorage|sessionStorage/);
  }
});
