import assert from 'node:assert/strict';
import { test } from 'node:test';
import { migrate } from '../src/engine.mjs';
import { loadMigrations } from '../src/manifest.mjs';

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
