import assert from 'node:assert/strict';
import test from 'node:test';
import { configuration, connect, queryCatalog, verifyReaderGrants } from '../src/database.mjs';
import { reportResult } from '../src/cli.mjs';
import demo from '../seeds/demo.json' with { type: 'json' };

const env = {
  APP_SCHEMA: 'catalog_dev',
  HISTORY_SCHEMA: 'catalog_history_dev',
  PORTAL_ID: demo.portalId,
  CATALOG_VERSION: demo.catalogVersion,
};
const expected = { app: env.APP_SCHEMA, history: env.HISTORY_SCHEMA, ...demo };

test('configuration accepts the local schemas and the fixed socket only', () => {
  assert.deepEqual(configuration(env), expected);
  assert.deepEqual(configuration({ ...env, MYSQL_SOCKET: '/run/mysqld/mysqld.sock' }), expected);
  for (const change of [
    { APP_SCHEMA: undefined }, { HISTORY_SCHEMA: undefined },
    { APP_SCHEMA: env.HISTORY_SCHEMA }, { HISTORY_SCHEMA: env.APP_SCHEMA },
    { APP_SCHEMA: 'catalog_other' }, { HISTORY_SCHEMA: 'history_other' },
    { MYSQL_SOCKET: '/tmp/other.sock' },
  ]) {
    assert.throws(() => configuration({ ...env, ...change }), { message: 'LOCAL_TARGET_REQUIRED' });
  }
});

test('configuration rejects each host, URL and port override even with the local socket', () => {
  for (const key of ['DB_HOST', 'MYSQL_HOST', 'DATABASE_URL', 'MYSQL_URL', 'DB_PORT']) {
    const input = { ...env, MYSQL_SOCKET: '/run/mysqld/mysqld.sock', [key]: 'external.invalid' };
    assert.throws(() => configuration(input), { message: 'LOCAL_TARGET_REQUIRED' }, key);
  }
});

test('portal IDs require 1 to 32 ASCII letters, digits, underscores or hyphens', () => {
  for (const id of ['a', 'A_9-'.repeat(8)]) {
    assert.equal(configuration({ ...env, PORTAL_ID: id }).portalId, id);
  }
  for (const id of [undefined, '', 'a'.repeat(33), 'a.b', ' a', 'a/b']) {
    assert.throws(() => configuration({ ...env, PORTAL_ID: id }), { message: 'INVALID_REGISTRATION' });
  }
});

test('catalog versions require exactly 64 lowercase hexadecimal characters', () => {
  const version = '0123456789abcdef'.repeat(4);
  assert.equal(configuration({ ...env, CATALOG_VERSION: version }).catalogVersion, version);
  for (const value of [undefined, '', version.slice(1), version + '0', version.toUpperCase(), 'g'.repeat(64)]) {
    assert.throws(() => configuration({ ...env, CATALOG_VERSION: value }), { message: 'INVALID_REGISTRATION' });
  }
});

test('connect rejects unknown roles before reading credentials', async () => {
  for (const role of [undefined, '', 'admin', 'READER', 'migrator ']) {
    await assert.rejects(connect(role, expected), { message: 'INVALID_ROLE' });
  }
});

const registration = { portal_id: demo.portalId, catalog_version: demo.catalogVersion };

function catalog(rows) {
  return {
    async query(sql) {
      assert.match(sql, /^SELECT portal_id, catalog_version FROM portal_catalog LIMIT 2$/i);
      return [rows];
    },
  };
}

test('queryCatalog reads one matching registration without modifying it', async () => {
  await queryCatalog(catalog([registration]), expected);
});

test('queryCatalog rejects missing, duplicate and mismatched registrations', async () => {
  for (const rows of [
    [], [registration, registration],
    [{ ...registration, portal_id: 'other-portal' }],
    [{ ...registration, catalog_version: 'b'.repeat(64) }],
  ]) {
    await assert.rejects(queryCatalog(catalog(rows), expected), { message: 'REGISTRATION_DRIFT' });
  }
});

test('queryCatalog preserves database failures', async () => {
  const failure = new Error('MOCK_QUERY_FAILED');
  const db = { async query() { throw failure; } };
  await assert.rejects(queryCatalog(db, expected), error => error === failure);
});

const usage = 'GRANT USAGE ON *.* TO `reader`@`localhost`';
const select = 'GRANT SELECT ON `catalog\\_dev`.* TO `reader`@`localhost`';
const identity = { db: expected.app, principal: 'reader@localhost', active_roles: 'NONE' };

function readerConnection({ grants = [select, usage], user = identity, rows = [registration], fail } = {}) {
  const failure = Object.assign(new Error('mock diagnostics'), { code: 'MOCK_DRIVER_DETAIL' });
  return {
    closed: false,
    async query(sql) {
      if (sql.startsWith('SELECT DATABASE()')) return [[user]];
      if (sql === 'SHOW GRANTS') {
        if (fail === 'grants') throw failure;
        return [grants.map(grant => ({ 'Grants for reader@localhost': grant }))];
      }
      if (fail === 'query') throw failure;
      return catalog(rows).query(sql);
    },
    async end() {
      this.closed = true;
      if (fail === 'close') throw failure;
    },
  };
}

test('reader requires the local principal, expected schema and no active roles', async () => {
  await verifyReaderGrants(readerConnection(), expected);
  for (const change of [{ db: expected.history }, { principal: 'migrator@localhost' }, { active_roles: 'extra' }]) {
    const db = readerConnection({ user: { ...identity, ...change } });
    await assert.rejects(verifyReaderGrants(db, expected), /READER_PRIVILEGE_DRIFT/);
  }
});

test('reader rejects missing, wildcard, additional and role-based grants', async () => {
  for (const grants of [
    [], [usage], [usage, usage], [usage, select.replace('\\_', '_')],
    [usage, select.replace('SELECT', 'SELECT, UPDATE')], [usage, select + ' WITH GRANT OPTION'],
    [usage, select, select.replace('catalog', 'catalog\\_history')],
    [usage, select, 'GRANT `extra`@`%` TO `reader`@`localhost`'],
  ]) {
    await assert.rejects(verifyReaderGrants(readerConnection({ grants }), expected), /READER_PRIVILEGE_DRIFT/);
  }
});

const completed = { command: 'up', previous: 0, current: 1, latest: 1, changed: true };
const verified = { ...completed, command: 'verify', previous: 1, changed: false };

test('reader failures return a nonzero CLI status without masking migration results or printing diagnostics', async () => {
  for (const [options, code] of [
    [{ fail: 'connect' }, 'READER_CONNECT_FAILED'],
    [{ fail: 'grants' }, 'READER_GRANTS_UNVERIFIED'],
    [{ grants: [usage] }, 'READER_PRIVILEGE_DRIFT'],
    [{ fail: 'query' }, 'READER_QUERY_FAILED'],
    [{ rows: [], fail: 'close' }, 'REGISTRATION_DRIFT'],
    [{ fail: 'close' }, 'READER_CLOSE_FAILED'],
  ]) {
    for (const result of [completed, verified]) {
      const db = readerConnection(options);
      const open = async () => {
        if (options.fail === 'connect') throw new Error('mock diagnostics');
        return db;
      };
      const errors = [];
      const output = { log: assert.fail, error: line => errors.push(line) };
      assert.equal(await reportResult(result, expected, open, output), 1);
      assert.equal(db.closed, options.fail !== 'connect');
      assert.equal(errors.length, 1);
      assert.doesNotMatch(errors[0], /mock diagnostics|MOCK_DRIVER_DETAIL|GRANT /);
      const { hint, ...details } = JSON.parse(errors[0]);
      assert.match(hint, /npm run status/);
      assert.deepEqual(details, {
        ...result, migration: result.changed ? 'completed' : 'unchanged', stage: 'reader', reader: 'failed', code,
      });
    }
  }
});

test('CLI reports reader success only after verification and keeps status independent of the reader', async () => {
  const db = readerConnection();
  const logs = [];
  const output = { log: line => logs.push(JSON.parse(line)), error: assert.fail };
  assert.equal(await reportResult(completed, expected, () => db, output), 0);
  assert.equal(db.closed, true);
  const status = { ...verified, command: 'status' };
  assert.equal(await reportResult(status, expected, assert.fail, output), 0);
  assert.deepEqual(logs, [{ ...completed, reader: 'ok' }, status]);
});
