import assert from 'node:assert/strict';
import { test } from 'node:test';
import { migrate } from '../src/engine.mjs';
import { loadMigrations } from '../src/manifest.mjs';

test('reject sessions without autocommit before acquiring a lock or writing history', async () => {
  const files = loadMigrations('migrations');
  const config = { app: 'catalog_dev', history: 'catalog_history_dev' };
  for (const command of ['up', 'down', 'status', 'verify']) {
    const db = {
      async query(sql) {
        assert.match(sql, /@@session\.autocommit/i);
        return [[{ db: config.app, principal: 'migrator@localhost', isolated: 1,
          engine: '8.4.0', folded: 0, autocommit: 0 }]];
      },
      execute() { assert.fail('must stop before accessing either schema'); },
    };
    await assert.rejects(migrate(db, config, files, command), /AUTOCOMMIT_REQUIRED/);
  }
});

test('reject unsupported snapshot engines before starting the first migration', async () => {
  const files = loadMigrations('migrations');
  const db = { query() { throw new Error('TARGET_CHECK'); } };
  await assert.rejects(migrate(db, {}, files, 'up'), /TARGET_CHECK/);
  const table = 'CREATE TABLE `probe` (\n  `id` int NOT NULL\n)';
  for (const options of ['', ' ENGINE=MyISAM', ' ENGINE=InnoDB_other', " ENGINE=MEMORY COMMENT='ENGINE=InnoDB'"]) {
    const probe = {
      version: files.length + 1, name: 'probe', checksum: 'e'.repeat(64),
      up: 'SELECT 1;', down: 'SELECT 1;',
      schema: { tables: { ...files.at(-1).schema.tables, probe: table + options } },
    };
    await assert.rejects(migrate(db, {}, [...files, probe], 'up'), /UNSUPPORTED_ENGINE/);
  }
});
