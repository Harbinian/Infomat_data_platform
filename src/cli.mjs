import { fileURLToPath } from 'node:url';
import { configuration, connect, queryCatalog } from './database.mjs';
import { loadMigrations } from './manifest.mjs';
import { migrate } from './engine.mjs';

async function main() {
  const [command, version, ...rest] = process.argv.slice(2);
  if (rest.length || version !== undefined && (!['up', 'down'].includes(command) || !/^[1-9]\d{0,3}$/.test(version)))
    throw new Error('INVALID_ARGUMENTS');
  const config = configuration();
  const migrations = loadMigrations(fileURLToPath(new URL('../migrations', import.meta.url)));
  const db = await connect('migrator', config);
  let result;
  try {
    result = await migrate(db, config, migrations, command, version ? Number(version) : undefined);
  } finally {
    await db.end();
  }
  if (result.current && ['up', 'verify'].includes(command)) {
    const reader = await connect('reader', config);
    try {
      await queryCatalog(reader, config);
      result.reader = 'ok';
    } finally {
      await reader.end();
    }
  }
  console.log(JSON.stringify(result));
}

try {
  await main();
} catch (error) {
  // Never surface driver diagnostics, SQL text or connection options.
  const reason = error.code || error.message;
  console.error('Migration stopped:', /^[A-Z_0-9]{3,60}$/.test(reason) ? reason : 'CHECK_INPUTS');
  process.exitCode = 1;
}
