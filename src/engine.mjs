import { isDeepStrictEqual } from 'node:util';
import { queryCatalog } from './database.mjs';

const lockName = 'migration:catalog_dev';
const journal = 'catalog_history_dev.migration_log';
const journalDefinition = [
  'CREATE TABLE `migration_log` (',
  '  `id` bigint unsigned NOT NULL AUTO_INCREMENT,',
  '  `version` int unsigned NOT NULL,',
  '  `name` varchar(160) COLLATE ascii_bin NOT NULL,',
  '  `checksum` char(64) COLLATE ascii_bin NOT NULL,',
  "  `operation` enum('up','down') COLLATE ascii_bin NOT NULL,",
  "  `state` enum('running','complete') COLLATE ascii_bin NOT NULL,",
  '  `portal_id` varchar(32) COLLATE ascii_bin NOT NULL,',
  '  `catalog_version` char(64) COLLATE ascii_bin NOT NULL,',
  '  `started_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),',
  '  `finished_at` datetime(6) DEFAULT NULL,',
  '  PRIMARY KEY (`id`)',
  ') ENGINE=InnoDB DEFAULT CHARSET=ascii COLLATE=ascii_bin',
].join('\n');

function requireState(value, reason) {
  if (!value) throw new Error(reason);
}

async function checkTarget(db, config) {
  const [[target]] = await db.query(`SELECT DATABASE() AS db, CURRENT_USER() AS principal,
    @@skip_networking AS isolated, @@version AS engine, @@lower_case_table_names AS folded,
    @@session.autocommit AS autocommit`);
  requireState(config.app === 'catalog_dev' && config.history === 'catalog_history_dev' &&
    target.db === config.app && target.principal === 'migrator@localhost' &&
    target.isolated === 1 && target.engine.startsWith('8.4.') && target.folded === 0, 'WRONG_TARGET');
  // DDL commits implicitly. The journal and registration writes must persist independently.
  requireState(target.autocommit === 1, 'AUTOCOMMIT_REQUIRED');
  const [schemas] = await db.execute(`SELECT SCHEMA_NAME FROM information_schema.SCHEMATA
    WHERE SCHEMA_NAME IN (?, ?) AND DEFAULT_CHARACTER_SET_NAME='utf8mb4'
    AND DEFAULT_COLLATION_NAME='utf8mb4_0900_ai_ci'`, [config.app, config.history]);
  requireState(schemas.length === 2, 'WRONG_SCHEMA_DEFAULTS');
}

async function objects(db, name) {
  const [list] = await db.execute(`SELECT TABLE_NAME AS name, TABLE_TYPE AS kind, ENGINE AS engine
    FROM information_schema.TABLES WHERE TABLE_SCHEMA=?`, [name]);
  requireState(list.every(row => row.kind === 'BASE TABLE'), 'UNSUPPORTED_OBJECT');
  requireState(list.every(row => row.engine === 'InnoDB'), 'UNSUPPORTED_ENGINE');
  return list.map(row => row.name).sort();
}

async function tableDefinition(db, name) {
  const [[row]] = await db.query('SHOW CREATE TABLE ??', [name]);
  // The next auto-increment value belongs to the data, not the table definition.
  return row['Create Table'].replace(/ ENGINE=InnoDB AUTO_INCREMENT=\d+ /, ' ENGINE=InnoDB ');
}

async function verifySchema(db, config, schema) {
  const expected = schema.tables;
  const actual = await objects(db, config.app);
  requireState(isDeepStrictEqual(actual, Object.keys(expected).sort()), 'TABLE_SET_DRIFT');
  for (const name of actual) {
    requireState(await tableDefinition(db, name) === expected[name], 'SCHEMA_DRIFT');
  }
  if (Object.hasOwn(expected, 'portal_catalog')) await queryCatalog(db, config);
}

async function currentVersion(db, config, migrations) {
  const names = await objects(db, config.history);
  if (!names.length) return { version: 0, initialized: false };
  requireState(isDeepStrictEqual(names, ['migration_log']), 'HISTORY_DRIFT');
  requireState(await tableDefinition(db, journal) === journalDefinition, 'HISTORY_DRIFT');
  const [events] = await db.query('SELECT * FROM ' + journal + ' ORDER BY id');
  let version = 0;
  for (const event of events) {
    // Keep old checksums binding even after a successful down migration.
    const file = migrations[event.version - 1];
    requireState(file && file.name === event.name && file.checksum === event.checksum, 'HISTORY_MISMATCH');
    requireState(event.state === 'complete' && event.finished_at, 'INCOMPLETE_MIGRATION');
    requireState(event.portal_id === config.portalId && event.catalog_version === config.catalogVersion,
      'REGISTRATION_CHANGED');
    const up = event.operation === 'up';
    requireState((up || event.operation === 'down') && event.version === version + Number(up),
      'HISTORY_ORDER');
    version += up ? 1 : -1;
  }
  return { version, initialized: true };
}

function statements(sql) {
  const list = sql.split(/^-- migrate:split[ \t]*$/m).map(s => s.trim());
  requireState(list.every(s => s.length > 0), 'EMPTY_STATEMENT');
  return list;
}

export async function migrate(db, config, migrations, command, target) {
  requireState(['up', 'down', 'status', 'verify'].includes(command), 'UNKNOWN_COMMAND');
  requireState(migrations.length > 0, 'MISSING_MIGRATIONS');
  for (const [i, file] of migrations.entries()) {
    const tables = file.schema?.tables;
    requireState(file.version === i + 1 && /^[a-f0-9]{64}$/.test(file.checksum) &&
      file.name.length <= 160 && tables && typeof tables === 'object' && !Array.isArray(tables) &&
      Object.entries(tables).every(([n, ddl]) => /^[a-z][a-z0-9_]*$/.test(n) &&
        typeof ddl === 'string' && ddl.startsWith('CREATE TABLE ')), 'INVALID_MANIFEST');
    // Match the table options in SHOW CREATE TABLE, not a column comment.
    requireState(Object.values(tables).every(ddl => /\n\) ENGINE=InnoDB(?: |$)/.test(ddl)),
      'UNSUPPORTED_ENGINE');
    statements(file.up);
    statements(file.down);
  }
  await checkTarget(db, config);
  const [[locked]] = await db.execute('SELECT GET_LOCK(?, 0) AS acquired', [lockName]);
  requireState(locked.acquired === 1, 'MIGRATION_BUSY');
  try {
    await db.query('SET SESSION lock_wait_timeout=10, SESSION innodb_lock_wait_timeout=10');
    const { version, initialized } = await currentVersion(db, config, migrations);
    const schemaAt = n => n ? migrations[n - 1].schema : { tables: {} };
    await verifySchema(db, config, schemaAt(version));
    const latest = migrations.length;
    let end = version;
    if (command === 'verify') requireState(version === latest, 'MIGRATIONS_PENDING');
    if (command === 'up') {
      end = target ?? latest;
      requireState(Number.isInteger(end) && end >= version && end <= latest, 'INVALID_UP_TARGET');
    }
    if (command === 'down') {
      requireState(version > 0 && target === version, 'EXPLICIT_CURRENT_VERSION_REQUIRED');
      end = version - 1;
    }
    if (!initialized && end > 0) {
      // Inherit column collations from the table. MySQL renders explicit overrides differently.
      const create = journalDefinition.replace('`migration_log`', '??').replaceAll(' COLLATE ascii_bin ', ' ');
      await db.query(create, [journal]);
      requireState(await tableDefinition(db, journal) === journalDefinition, 'HISTORY_DRIFT');
    }
    for (let n = version; n !== end;) {
      const up = command === 'up';
      const file = migrations[up ? n : n - 1];
      // MySQL DDL commits implicitly. Persist intent before DDL and block retries on partial work.
      const [pending] = await db.execute(`INSERT INTO ${journal}
        (version,name,checksum,operation,state,portal_id,catalog_version) VALUES (?,?,?,?,'running',?,?)`,
        [file.version, file.name, file.checksum, command, config.portalId, config.catalogVersion]);
      const params = { portalId: config.portalId, catalogVersion: config.catalogVersion };
      for (const sql of statements(file[command])) await db.execute(sql, params);
      n += up ? 1 : -1;
      await verifySchema(db, config, schemaAt(n));
      const [done] = await db.execute(`UPDATE ${journal} SET state='complete',finished_at=UTC_TIMESTAMP(6)
        WHERE id=? AND state='running'`, [pending.insertId]);
      requireState(done.affectedRows === 1, 'HISTORY_UPDATE_FAILED');
    }
    return { command, previous: version, current: end, latest, changed: end !== version };
  } finally {
    await db.execute('SELECT RELEASE_LOCK(?)', [lockName]);
  }
}
