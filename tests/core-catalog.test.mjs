import assert from 'node:assert/strict';
import test from 'node:test';
import { CatalogError, createCatalog } from '../backend/src/catalog/index.mjs';

function fixture() {
  const fields = [
    { name: 'label', label: '名称', required: true },
    { name: 'value', label: '数值', required: true },
    { name: 'group', label: '分组', required: false },
  ];
  const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
  const datasets = ids.map(id => ({ id, label: id.toUpperCase(), description: '', fields, rows: [] }));
  datasets[0].rows.push(
    { label: 'Rose', value: 0, group: 'first' },
    { label: 'Rosebud', value: false, group: 'first' },
    { label: 'Rose', value: 1, group: 'second' },
    { label: ' ', value: null, group: 'first' },
    { group: 'first' },
  );
  const grants = Object.fromEntries(ids.map(id => [id, ['value', 'label']]));
  const events = [];
  const options = {
    version: 'sample-v1', datasets,
    edges: [['a', 'b'], ['b', 'c'], ['a', 'd'], ['c', 'e'], ['e', 'f'], ['c', 'e']]
      .map(([from, to]) => ({ from, to })),
    authorize: async () => ({ grants }),
    allowRow: (ctx, { row }) => row.group === ctx.group,
    audit: async (ctx, event) => { events.push(event); return true; },
  };
  return { options, grants, events, ctx: { group: 'first' } };
}

const denied = { status: 403, code: 'FORBIDDEN' };
const invalid = { status: 400, code: 'INVALID_REQUEST' };
const unavailable = { status: 503, code: 'AUDIT_UNAVAILABLE' };

test('catalog rejects malformed snapshots and mismatched release pins', () => {
  for (const edit of [
    o => { o.datasets = []; },
    o => { o.datasets[1].id = 'a'; },
    o => { o.datasets[0].fields[0].name = 'value'; },
    o => { o.datasets[0].fields[0].name = '__proto__'; },
    o => { o.datasets[0].fields[0].required = 'false'; },
    o => { o.datasets[0].rows[0].extra = 0; },
    o => { o.datasets[0].rows[0].value = { label: 'nested' }; },
    o => { o.datasets[0].rows[0].value = Infinity; },
    o => { o.edges[0].to = 'absent'; },
    o => { o.edges[0].direction = 'unknown'; },
    o => { delete o.authorize; },
    o => { delete o.audit; },
  ]) {
    const { options } = fixture();
    edit(options);
    assert.throws(() => createCatalog(options), TypeError);
  }
  const { options } = fixture();
  assert.throws(() => createCatalog({ ...options, expectedVersion: 'other' }),
    { status: 409, code: 'VERSION_CHANGED' });
});

test('catalog requires an explicit row policy even with valid column grants', async () => {
  const { options, ctx } = fixture();
  delete options.allowRow;
  assert.throws(() => createCatalog(options), TypeError);
  assert.throws(() => createCatalog({ ...options, allowRow: true }), TypeError);
  const service = createCatalog({ ...options, allowRow: async () => false });
  const result = await service.query(ctx, { id: 'a' });
  assert.equal(result.total, 0);
  assert.deepEqual(result.rows, []);
  const { checks } = await service.quality(ctx, { id: 'a' });
  assert.deepEqual(checks.map(check => check.total), [0, 0]);
});

test('catalog snapshots are isolated and respect live grants', async () => {
  const { options, grants, ctx } = fixture();
  const service = createCatalog(options);
  options.datasets[0].fields[0].label = 'changed';
  options.datasets[0].rows[0].value = 42;
  options.edges[0].to = 'f';
  const { version, items } = await service.catalog(ctx);
  assert.equal(version, 'sample-v1');
  assert.deepEqual(items[0].fields, [{ name: 'label', label: '名称' }, { name: 'value', label: '数值' }]);
  assert.equal(items[0].rows, undefined);
  items[0].fields.pop();
  grants.a = ['value'];
  delete grants.b;
  const changed = await service.catalog(ctx);
  assert.deepEqual(changed.items[0].fields, [{ name: 'value', label: '数值' }]);
  assert.equal(changed.items.some(item => item.id === 'b'), false);
  const result = await service.query(ctx, { id: 'a' });
  assert.deepEqual(result.rows[0], { value: 0 });
  result.rows[0].value = 55;
  assert.deepEqual((await service.query(ctx, { id: 'a' })).rows[0], { value: 0 });
});

test('lineage keeps direction, deduplicates, stops at hidden nodes and terminates on cycles', async () => {
  const { options, grants, ctx } = fixture();
  const service = createCatalog(options);
  const input = { id: 'b' };
  const { edges } = await service.lineage(ctx, input);
  assert.deepEqual(edges, [options.edges[0], options.edges[1], options.edges[3], options.edges[4]]);
  edges[0].from = 'changed';
  delete grants.c;
  assert.deepEqual((await service.lineage(ctx, input)).edges, [{ from: 'a', to: 'b' }]);
  options.edges.push({ from: 'b', to: 'a' });
  const cycle = await createCatalog(options).lineage(ctx, input);
  assert.equal(cycle.edges.length, 3);
});

test('quality only counts granted required fields for visible rows, preserving false and zero', async () => {
  const { options, grants, ctx } = fixture();
  const service = createCatalog(options);
  assert.deepEqual((await service.quality(ctx, { id: 'a' })).checks, [
    { name: 'label', failed: 2, total: 4 },
    { name: 'value', failed: 2, total: 4 },
  ]);
  grants.a = ['group'];
  assert.deepEqual(await service.quality(ctx, { id: 'a' }), { checks: [] });
  assert.deepEqual((await service.quality(ctx, { id: 'b' })).checks[0], { name: 'label', failed: 0, total: 0 });
});

test('query searches only selected values after row authorization and counts before paging', async () => {
  const { options, ctx, events } = fixture();
  const service = createCatalog(options);
  assert.deepEqual(await service.query(ctx, { id: 'a', columns: 'label', q: 'ROS', page: '2', size: '1' }), {
    columns: ['label'], rows: [{ label: 'Rosebud' }], total: 2, page: 2, size: 1,
  });
  assert.equal((await service.query(ctx, { id: 'a', columns: ['value'], q: 'rose' })).total, 0);
  assert.equal((await service.query(ctx, { id: 'a', q: 'first' })).total, 0);
  const result = await service.query(ctx, { id: 'a', columns: ['value', 'label'], size: 100 });
  assert.deepEqual(result.rows.at(-1), { value: null, label: null });
  assert.equal(result.total, 4);
  assert.deepEqual((await service.query(ctx, { id: 'a', page: 2 })).rows, []);
  assert.equal(events[0].rows, 1);
  assert.doesNotMatch(JSON.stringify(events), /ROS|Rosebud|first/);
});

test('query validates version, fields, term and pagination before returning a page', async () => {
  const { options, ctx, events } = fixture();
  const service = createCatalog(options);
  for (const params of [
    { size: 0 }, { size: '101' }, { size: '1e1' }, { size: null }, { page: '-1' },
    { page: 1.5 }, { page: 0 }, { page: Number.MAX_SAFE_INTEGER }, { page: [] },
    { columns: [] }, { columns: '' }, { columns: 'label,label' }, { columns: ['label', null] },
    { q: '\n' }, { q: [] }, { q: 'a'.repeat(257) }, { extra: true },
  ]) await assert.rejects(service.query(ctx, { id: 'a', ...params }), invalid);
  await assert.rejects(service.query(ctx, { id: 'a', version: 'old' }), { status: 409, code: 'VERSION_CHANGED' });
  await assert.rejects(service.query(ctx, { id: 'a', columns: ['group'] }), denied);
  await assert.rejects(service.query(ctx, { id: 'a', columns: 'unknown' }), denied);
  assert.ok(events.every(event => !event.allowed && event.rows === 0));
});

test('authorization fails closed on missing, malformed, revoked or unavailable grants', async () => {
  const { options, ctx } = fixture();
  for (const grants of [null, {}, { a: [] }, { a: ['missing'] }, { a: ['label', 'label'] }]) {
    const service = createCatalog({ ...options, authorize: () => ({ grants }) });
    await assert.rejects(service.catalog(ctx), denied);
    await assert.rejects(service.query(ctx, { id: 'a', page: -1 }), denied);
  }
  const closed = createCatalog({ ...options, allowRow: () => 'yes' });
  await assert.rejects(closed.quality(ctx, { id: 'a' }), denied);
  const unsupported = createCatalog({
    ...options, authorize: () => ({ grants: { a: ['label'] }, unsupportedFilter: true }),
  });
  await assert.rejects(unsupported.query(ctx, { id: 'a' }), denied);
  const unavailableRows = createCatalog({ ...options, allowRow: async () => { throw new Error('provider'); } });
  await assert.rejects(unavailableRows.query(ctx, { id: 'a' }), { status: 503, code: 'AUTH_UNAVAILABLE' });
  const service = createCatalog({ ...options, authorize: () => { throw new Error('provider'); } });
  await assert.rejects(service.catalog(ctx), error =>
    error instanceof CatalogError && error.code === 'AUTH_UNAVAILABLE' && !error.message.includes('provider'));
});

test('audit outage withholds successful and denied results for every operation', async () => {
  const { options, ctx } = fixture();
  for (const audit of [() => undefined, async () => false, async () => { throw new Error('provider'); }]) {
    const service = createCatalog({ ...options, audit });
    for (const action of ['catalog', 'quality', 'lineage', 'query'])
      await assert.rejects(service[action](ctx, { id: 'a' }), unavailable);
    await assert.rejects(service.query(ctx, { id: 'missing' }), unavailable);
  }
});

test('recheck grants and row scope when authorization narrows during audit', async () => {
  for (const action of ['catalog', 'quality', 'lineage', 'query', 'scope']) {
    const { options, grants, ctx, events } = fixture();
    const audit = async (_, event) => {
      events.push(event);
      if (action === 'scope') ctx.group = 'second';
      else grants.a = ['label'];
      return true;
    };
    const service = createCatalog({ ...options, audit });
    await assert.rejects(service[action === 'scope' ? 'query' : action](ctx, { id: 'a' }), denied);
    assert.equal(events.length, 2);
    assert.equal(events[1].stage, 'withheld');
    assert.equal(events[1].rows, 0);
    assert.equal(events[1].allowed, false);
  }
});
