import './runtime.mjs';
import { fileURLToPath } from 'node:url';
import { configuration, connect, queryCatalog, verifyReaderGrants } from './database.mjs';
import { developmentRelease, loadMigrations } from './manifest.mjs';
import { migrate } from './engine.mjs';

async function main() {
  const [command, version, ...rest] = process.argv.slice(2);
  if (rest.length || version !== undefined && (!['up', 'down'].includes(command) || !/^[1-9]\d{0,3}$/.test(version)))
    throw new Error('INVALID_ARGUMENTS');
  const config = configuration();
  const migrations = developmentRelease(loadMigrations(fileURLToPath(new URL('../migrations', import.meta.url))));
  const db = await connect('migrator', config);
  let result;
  try {
    result = await migrate(db, config, migrations, command, version ? Number(version) : undefined);
  } finally {
    await db.end();
  }
  return reportResult(result, config);
}

export async function reportResult(result, config, open = connect, output = console) {
  if (!result.current || !['up', 'verify'].includes(result.command)) {
    output.log(JSON.stringify(result));
    return 0;
  }

  // The migration has already finished. Never report a reader failure as a failed DDL step.
  let reader;
  let code = 'READER_CONNECT_FAILED';
  try {
    reader = await open('reader', config);
    code = 'READER_GRANTS_UNVERIFIED';
    await verifyReaderGrants(reader, config);
    code = 'READER_QUERY_FAILED';
    await queryCatalog(reader, config);
    code = null;
  } catch (error) {
    if (['READER_PRIVILEGE_DRIFT', 'REGISTRATION_DRIFT'].includes(error?.message)) code = error.message;
  } finally {
    try { await reader?.end(); } catch { code ??= 'READER_CLOSE_FAILED'; }
  }
  if (code) {
    const { command, previous, current, latest, changed } = result;
    output.error(JSON.stringify({
      command, previous, current, latest, changed, migration: changed ? 'completed' : 'unchanged',
      stage: 'reader', reader: 'failed', code,
      hint: '只读复核失败。请先运行 npm run status 核对当前版本，再排查只读连接、权限和登记数据。',
    }));
    return 1;
  }
  output.log(JSON.stringify({ ...result, reader: 'ok' }));
  return 0;
}

if (import.meta.main) {
  try {
    process.exitCode = await main();
  } catch (error) {
    // Never surface driver diagnostics, SQL text or connection options.
    const reason = error.code || error.message;
    console.error('Migration stopped:', /^[A-Z_0-9]{3,60}$/.test(reason) ? reason : 'CHECK_INPUTS');
    process.exitCode = 1;
  }
}
