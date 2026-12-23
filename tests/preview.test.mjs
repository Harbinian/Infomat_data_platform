import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { previewServer } from '../backend/server.mjs';
import pkg from '../package.json' with { type: 'json' };
import lock from '../package-lock.json' with { type: 'json' };

test('a clean offline preview serves only synthetic projections and reviewed assets', async t => {
  const server = previewServer();
  t.after(() => { server.closeAllConnections(); server.close(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const read = (path, init) => fetch('http://127.0.0.1:' + server.address().port + path, init);
  const page = await read('/');
  assert.equal(page.status, 200);
  assert.ok((await page.text()).includes('>' + pkg.version + '<'));
  assert.equal(pkg.version, lock.version);
  assert.equal(pkg.version, lock.packages[''].version);
  assert.ok(readFileSync('contracts/catalog.openapi.yaml', 'utf8').includes(pkg.version));
  for (const name of ['src/app.js', 'src/catalog.js', 'src/catalog.css', 'src/shared/ui.js',
    'src/shared/components.css', 'src/shared/tokens.css']) {
    const response = await read('/' + name);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /^text\/(javascript|css)/);
  }
  const { items, version } = await (await read('/api/catalog')).json();
  assert.deepEqual(items.map(d => d.id), ['samples', 'valid', 'summary']);
  assert.equal((await (await read('/api/lineage?id=valid')).json()).edges.length, 2);
  const { checks } = await (await read('/api/quality?id=samples')).json();
  assert.equal(checks.find(c => c.name === 'value').failed, 3);
  const result = await (await read('/api/query?id=samples&columns=sample&page=2&version=' + version)).json();
  assert.equal(result.total, 36);
  assert.equal(result.rows.length, 16);
  assert.deepEqual(result.rows[0], { sample: 'S021' });
  const summary = await (await read('/api/query?id=summary')).json();
  assert.equal(summary.rows.reduce((n, row) => n + row.count, 0), 33);
  for (const [path, status] of [['/api/query?id=samples&id=valid', 400], ['/api/catalog?q=x', 400],
    ['/api/query?id=samples&version=old', 409], ['/api/query?id=samples&columns=hidden', 403],
    ['/api/lineage?id=bad', 403], ['/api/query', 400], ['/package.json', 404], ['/src/../seeds/demo.json', 404]]) {
    const response = await read(path);
    assert.equal(response.status, status, path);
    assert.deepEqual(Object.keys(await response.json()), ['error']);
  }
  assert.equal((await read('/api/catalog', { method: 'POST' })).status, 405);
  assert.equal((await read('/', { headers: { Origin: 'https://example.invalid' } })).status, 400);
});
