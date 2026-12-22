import assert from 'node:assert/strict';
import test from 'node:test';
import { configuration, connect, queryCatalog } from '../src/database.mjs';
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
