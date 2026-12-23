import assert from 'node:assert/strict';
import { test } from 'node:test';
import { configuration, connect, queryCatalog, verifyReaderGrants } from '../src/database.mjs';
import { migrate } from '../src/engine.mjs';
import { loadMigrations } from '../src/manifest.mjs';

const denied = error => [1044, 1142].includes(error.errno);
const log = 'catalog_history_dev.migration_log';

test('migration lifecycle on a disposable MySQL server', async t => {
  assert.match(process.env.DISPOSABLE_PROJECT ?? '', /^catalog-test-[a-f0-9-]{36}$/);
  const config = configuration();
  const files = loadMigrations('migrations');
  const latest = files.length;
  const db = await connect('migrator', config);
  t.after(() => db.end());
  const run = (command, target) => migrate(db, config, files, command, target);
  const events = async () => (await db.query('SELECT * FROM ' + log + ' ORDER BY id'))[0];

  // Fail before exercising destructive test cases if this is not a fresh project.
  assert.equal((await run('status')).current, 0);
  assert.deepEqual((await db.query('SHOW TABLES FROM catalog_history_dev'))[0], []);
  if (process.env.MIGRATION_TEST_SCENARIO === 'rollback-interruption') {
    // Leave the failed journal intact. The next project rebuilds the last good release from scratch.
    return t.test('a partial rollback blocks retries even after the table is gone', async () => {
      const probe = {
        version: latest + 1, name: 'rollback_probe', checksum: 'e'.repeat(64),
        up: 'CREATE TABLE rollback_probe (id INT NOT NULL) ENGINE=InnoDB;',
        down: 'DROP TABLE rollback_probe;\n-- migrate:split\nINSERT INTO rollback_probe VALUES (1);',
        schema: { tables: {
          ...files.at(-1).schema.tables,
          rollback_probe: 'CREATE TABLE `rollback_probe` (\n  `id` int NOT NULL\n)' +
            ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci',
        } },
      };
      const attempt = command => migrate(db, config, [...files, probe], command, probe.version);
      assert.equal((await run('up')).current, latest);
      assert.equal((await attempt('up')).current, probe.version);
      await assert.rejects(attempt('down'), error => error.errno === 1146);
      await assert.rejects(db.query('SELECT id FROM rollback_probe'), error => error.errno === 1146);
      const interrupted = await events();
      const last = interrupted.at(-1);
      assert.equal(last.version, probe.version);
      assert.equal(last.operation, 'down');
      assert.equal(last.state, 'running');
      assert.equal(last.finished_at, null);
      for (const command of ['up', 'down', 'status', 'verify'])
        await assert.rejects(attempt(command), /INCOMPLETE_MIGRATION/);
      assert.deepEqual(await events(), interrupted);
    });
  }
  await assert.rejects(run('verify'), /MIGRATIONS_PENDING/);
  await t.test('disabled autocommit refuses migration without leaving tables or history', async () => {
    const other = await connect('migrator', config);
    try {
      await other.query('SET SESSION autocommit=0');
      await assert.rejects(migrate(other, config, files, 'up'), /AUTOCOMMIT_REQUIRED/);
    } finally {
      await other.end();
    }
    for (const name of [config.app, config.history]) {
      assert.deepEqual((await db.query('SHOW TABLES FROM ??', [name]))[0], []);
    }
  });
  await assert.rejects(run('up', latest + 1), /INVALID_UP_TARGET/);
  await assert.rejects(migrate(db, { ...config, app: 'other' }, files, 'up'), /WRONG_TARGET/);
  await db.query('CREATE TABLE unmanaged (id INT PRIMARY KEY)');
  await assert.rejects(run('up'), /TABLE_SET_DRIFT/);
  await db.query('ALTER TABLE unmanaged ENGINE=MyISAM');
  await assert.rejects(run('up'), /UNSUPPORTED_ENGINE/);
  assert.deepEqual((await db.query('SHOW TABLES FROM catalog_history_dev'))[0], []);
  await db.query('DROP TABLE unmanaged');

  await t.test('a second connection cannot start a concurrent migration', async () => {
    const other = await connect('migrator', config);
    try {
      await other.query("SELECT GET_LOCK('migration:catalog_dev', 0)");
      await assert.rejects(run('up'), /MIGRATION_BUSY/);
    } finally {
      await other.end();
    }
  });

  assert.equal((await run('up')).current, latest);
  const initial = await events();
  assert.equal(initial.length, latest);
  await assert.rejects(db.query('DELETE FROM ' + log + ' WHERE FALSE'), denied);
  assert.equal((await run('up')).changed, false);
  assert.deepEqual(await events(), initial);
  assert.equal((await run('verify')).current, latest);

  await t.test('reader can read but cannot write, create or inspect the journal', async () => {
    const reader = await connect('reader', config);
    try {
      await verifyReaderGrants(reader, config);
      await assert.rejects(verifyReaderGrants(db, config), /READER_PRIVILEGE_DRIFT/);
      await queryCatalog(reader, config);
      await assert.rejects(migrate(reader, config, files, 'up'), /WRONG_TARGET/);
      await assert.rejects(reader.query('UPDATE portal_catalog SET portal_id=portal_id WHERE FALSE'), denied);
      await assert.rejects(reader.query('CREATE TABLE forbidden (id INT)'), denied);
      await assert.rejects(reader.query('SELECT * FROM ' + log), denied);
    } finally {
      await reader.end();
    }
  });

  await t.test('reject changed migration bytes and different registration inputs', async () => {
    const modified = structuredClone(files);
    modified[0].checksum = '0'.repeat(64);
    await assert.rejects(migrate(db, config, modified, 'up'), /HISTORY_MISMATCH/);
    await assert.rejects(migrate(db, { ...config, portalId: 'other' }, files, 'up'), /REGISTRATION_CHANGED/);
    await assert.rejects(run('down'), /EXPLICIT_CURRENT_VERSION_REQUIRED/);
    await assert.rejects(run('down', latest + 1), /EXPLICIT_CURRENT_VERSION_REQUIRED/);
  });

  for (let n = latest; n > 1; n--) assert.equal((await run('down', n)).current, n - 1);
  await t.test('V0001 rollback refuses unexpected schema or data', async () => {
    await db.query('ALTER TABLE portal_catalog ADD COLUMN unexpected INT');
    await assert.rejects(run('down', 1), /SCHEMA_DRIFT/);
    await db.query('ALTER TABLE portal_catalog DROP COLUMN unexpected');
    // MySQL may rewrite the CHECK expression's character set when rebuilding a table.
    await db.query('ALTER TABLE portal_catalog DROP CHECK valid_digest');
    await db.query("ALTER TABLE portal_catalog ADD CONSTRAINT valid_digest CHECK (catalog_version REGEXP '^[0-9a-f]{64}$')");
    await db.execute('INSERT INTO portal_catalog VALUES (?,?)', ['extra', config.catalogVersion]);
    await assert.rejects(run('down', 1), /REGISTRATION_DRIFT/);
    await db.query("DELETE FROM portal_catalog WHERE portal_id='extra'");
    await db.execute('UPDATE portal_catalog SET catalog_version=?', ['b'.repeat(64)]);
    await assert.rejects(run('down', 1), /REGISTRATION_DRIFT/);
    await db.execute('UPDATE portal_catalog SET catalog_version=?', [config.catalogVersion]);
    assert.equal((await events()).length, latest * 2 - 1);
  });
  assert.equal((await run('down', 1)).current, 0);
  assert.equal((await run('status')).current, 0);
  const last = (await events()).at(-1);
  assert.equal(last.operation, 'down');
  assert.equal(last.state, 'complete');
  assert.equal(last.portal_id, config.portalId);
  assert.equal(last.catalog_version, config.catalogVersion);
  const changed = structuredClone(files);
  changed[0].checksum = '1'.repeat(64);
  await assert.rejects(migrate(db, config, changed, 'up'), /HISTORY_MISMATCH/);

  await t.test('upgrade from the previous version and recheck the full snapshot', async () => {
    assert.equal((await run('up', latest - 1)).current, latest - 1);
    const result = await run('up');
    assert.equal(result.previous, latest - 1);
    assert.equal(result.current, latest);
    assert.equal((await run('verify')).current, latest);
    assert.equal((await events()).length, latest * 3);
  });

  await t.test('persist evidence of partial DDL and refuse further changes', async () => {
    const probe = { version: latest + 1, name: 'interrupted', checksum: 'f'.repeat(64),
      up: 'CREATE TABLE partial_probe (id INT);\n-- migrate:split\nINSERT INTO missing_probe VALUES (1);',
      down: 'DROP TABLE partial_probe;', schema: files.at(-1).schema };
    const attempt = command => migrate(db, config, [...files, probe], command, latest + 1);
    await assert.rejects(attempt('up'), error => error.errno === 1146);
    assert.equal((await db.query('SELECT COUNT(*) AS total FROM partial_probe'))[0][0].total, 0);
    assert.equal((await events()).at(-1).state, 'running');
    await assert.rejects(attempt('up'), /INCOMPLETE_MIGRATION/);
    await assert.rejects(attempt('down'), /INCOMPLETE_MIGRATION/);
  });
});
