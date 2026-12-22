import { readFile } from 'node:fs/promises';
import mysql from 'mysql2/promise';

const socketPath = '/run/mysqld/mysqld.sock';

export function configuration(env = process.env) {
  // Only the isolated Compose target is enabled in this distribution.
  if (env.APP_SCHEMA !== 'catalog_dev' || env.HISTORY_SCHEMA !== 'catalog_history_dev' ||
      (env.MYSQL_SOCKET && env.MYSQL_SOCKET !== socketPath) ||
      ['DB_HOST', 'MYSQL_HOST', 'DATABASE_URL', 'MYSQL_URL', 'DB_PORT'].some(k => env[k]))
    throw new Error('LOCAL_TARGET_REQUIRED');
  if (!/^[a-zA-Z0-9_-]{1,32}$/.test(env.PORTAL_ID ?? '') || !/^[0-9a-f]{64}$/.test(env.CATALOG_VERSION ?? ''))
    throw new Error('INVALID_REGISTRATION');
  return { app: env.APP_SCHEMA, history: env.HISTORY_SCHEMA,
    portalId: env.PORTAL_ID, catalogVersion: env.CATALOG_VERSION };
}

export async function connect(user, config) {
  if (!['migrator', 'reader'].includes(user)) throw new Error('INVALID_ROLE');
  const password = (await readFile('/run/dev-auth/' + user, 'utf8')).trim();
  if (!/^[0-9a-f]{64}$/.test(password)) throw new Error('INVALID_CREDENTIAL_FILE');
  return mysql.createConnection({ socketPath, database: config.app, user, password,
    namedPlaceholders: true, multipleStatements: false, connectTimeout: 5000,
    charset: 'utf8mb4', supportBigNumbers: true, timezone: 'Z', flags: '-LOCAL_FILES' });
}

export async function queryCatalog(db, config) {
  const [rows] = await db.query('SELECT portal_id, catalog_version FROM portal_catalog LIMIT 2');
  if (rows.length !== 1 || rows[0].portal_id !== config.portalId ||
      rows[0].catalog_version !== config.catalogVersion) throw new Error('REGISTRATION_DRIFT');
}
