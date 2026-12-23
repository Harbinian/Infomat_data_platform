import '../src/runtime.mjs';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { CatalogError } from './src/catalog/index.mjs';
import { demoCatalog } from './src/adapters/demo.mjs';

const assets = [
  'index.html', 'src/app.js', 'src/catalog.js', 'src/catalog.css',
  'src/shared/ui.js', 'src/shared/tokens.css', 'src/shared/components.css',
];
const types = { html: 'text/html', js: 'text/javascript', css: 'text/css' };
const actions = new Map(['catalog', 'lineage', 'quality', 'query'].map(key => ['/api/' + key, key]));
const host = '127.0.0.1';

// This listener has no database, user identity, credential or external adapter options.
export function previewServer() {
  const catalog = demoCatalog();
  const files = new Map(assets.map(name => ['/' + name, {
    body: readFileSync(new URL('../frontend/' + name, import.meta.url)), type: types[name.split('.').pop()],
  }]));
  files.set('/', files.get('/index.html'));
  return createServer(async (req, res) => {
    const send = (status, body, type = 'application/json') => {
      res.writeHead(status, {
        'Content-Type': type + '; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
        'X-Content-Type-Options': 'nosniff',
        'Cross-Origin-Resource-Policy': 'same-origin',
        'Referrer-Policy': 'no-referrer',
      });
      res.end(Buffer.isBuffer(body) ? body : JSON.stringify(body));
    };
    const fail = (status, code, message) => send(status, { error: { code, message } });
    const invalid = () => fail(400, 'INVALID_REQUEST', '请核对请求参数。');
    try {
      const authority = host + ':' + req.socket.localPort;
      const origin = 'http://' + authority;
      if (req.headers.host !== authority || (req.headers.origin && req.headers.origin !== origin) ||
          !req.url.startsWith('/') || req.url.startsWith('//') || req.url.includes('\\')) return invalid();
      if (req.method !== 'GET') {
        res.setHeader('Allow', 'GET');
        return fail(405, 'METHOD_NOT_ALLOWED', '只支持读取。');
      }
      if (req.headers['transfer-encoding'] || Number(req.headers['content-length'] ?? 0) !== 0) return invalid();
      const { pathname, searchParams } = new URL(req.url, origin);
      const asset = files.get(pathname);
      if (asset) return send(200, asset.body, asset.type);
      const action = actions.get(pathname);
      if (!action) return fail(404, 'NOT_FOUND', '未找到该资源。');
      const params = Object.fromEntries(searchParams);
      if (Object.keys(params).length !== searchParams.size || (action === 'catalog' && searchParams.size))
        return invalid();
      const result = await catalog[action](null, params);
      send(200, result);
    } catch (error) {
      if (error instanceof CatalogError) return fail(error.status, error.code, error.message);
      fail(500, 'INTERNAL', '读取失败。');
    }
  });
}

if (import.meta.main) {
  const server = previewServer();
  server.listen(0, host, () => console.log('合成数据预览 http://' + host + ':' + server.address().port + '/'));
}
