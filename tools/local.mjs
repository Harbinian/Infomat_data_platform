import '../src/runtime.mjs';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { accessSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { configuration } from '../src/database.mjs';
import demo from '../seeds/demo.json' with { type: 'json' };

const root = fileURLToPath(new URL('../', import.meta.url));

// Resolve filesystem aliases but never attach a checkout to the legacy shared project.
export function developmentProject(directory) {
  const path = realpathSync.native(resolve(directory));
  return 'catalog-dev-' + createHash('sha256').update(path).digest('hex').slice(0, 16);
}

function composeArgs(project) {
  return ['compose', '-p', project, '--env-file', '.env.example', '-f', 'dev/compose.catalog.yml'];
}

const env = {
  ...process.env,
  APP_SCHEMA: 'catalog_dev',
  HISTORY_SCHEMA: 'catalog_history_dev',
  PORTAL_ID: demo.portalId,
  CATALOG_VERSION: demo.catalogVersion,
  COMPOSE_DISABLE_ENV_FILE: '1',
  COMPOSE_REMOVE_ORPHANS: '0',
};

function docker(argv, capture = false) {
  return execFileSync('docker', argv, {
    cwd: root, env, windowsHide: true, encoding: 'utf8', stdio: capture ? 'pipe' : 'inherit',
  })?.trim();
}

export function runStack(compose, command, extraEnv = [], run = docker) {
  // A failed reader makes the combined healthcheck fail. Diagnose the existing
  // database via the migrator without re-creating it or waiting on that reader.
  const status = command[0] === 'src/cli.mjs' && command[1] === 'status';
  if (!status || !run([...compose, 'ps', '--status', 'running', '-q', 'db'], true))
    run([...compose, 'up', '--no-build', '--wait', '--wait-timeout', '100', 'db']);
  run([...compose, 'run', '--no-deps', '--rm', '-T', ...extraEnv, 'runner', ...command]);
}

// Check Compose's resolved names before starting a database or entering a cleanup block.
function isolatedProject(project) {
  const compose = composeArgs(project);
  const config = JSON.parse(docker([...compose, 'config', '--format', 'json'], true));
  verifyVolumes(config, project);
  return compose;
}

export function verifyVolumes(config, project) {
  const names = ['db-data', 'db-socket', 'db-private', 'dev-auth'];
  if (!/^catalog-(?:dev-[0-9a-f]{16}|test-[0-9a-f-]{36})$/.test(project) ||
      config.name !== project || Object.keys(config.volumes).length !== names.length ||
      names.some(key => config.volumes[key]?.name !== project + '_' + key ||
        config.volumes[key].external || config.volumes[key].driver_opts))
    throw Error('Unexpected Compose project or volume mapping');
}

function runDisposableTest(scenario) {
  // Only a project allocated here can reach the volume cleanup path.
  const project = 'catalog-test-' + randomUUID();
  const compose = isolatedProject(project);
  const flags = ['-e', 'DISPOSABLE_PROJECT=' + project];
  if (scenario) flags.push('-e', 'MIGRATION_TEST_SCENARIO=' + scenario);
  try {
    if (scenario === 'reader-drift') {
      runStack(compose, ['src/cli.mjs', 'up']);
      return checkReaderRecovery(compose);
    }
    runStack(compose, ['--test', 'tests/mysql.integration.mjs'], flags);
  } finally {
    docker([...compose, 'down', '--volumes']);
  }
}

function checkReaderRecovery(compose) {
  // Only the disposable db container can read its generated administrator credential.
  const change = sql => docker([...compose, 'exec', '-T', 'db', 'bash', '-ec',
    'set +x; mysql --defaults-file=<(printf "[client]\\n%s=%s\\n" password "$(</run/dev-private/root)") ' +
    '--protocol=socket --socket=/run/mysqld/mysqld.sock --user=root --execute="$1"', 'bash', sql], true);
  const verify = () => docker([...compose, 'run', '--no-deps', '--rm', '-T',
    'runner', 'src/cli.mjs', 'verify'], true);
  change("GRANT UPDATE ON catalog_dev.portal_catalog TO 'reader'@'localhost'");
  try {
    let detected = false;
    try { verify(); } catch (error) {
      detected = error.status === 1 && error.stderr.split(/\r?\n/).some(line => {
        if (!line.startsWith('{')) return false;
        const result = JSON.parse(line);
        return result.stage === 'reader' && result.code === 'READER_PRIVILEGE_DRIFT' &&
          result.migration === 'unchanged' && result.current === 1;
      });
    }
    if (!detected) throw Error('Expected reader grant drift to be detected');
  } finally {
    change("REVOKE UPDATE ON catalog_dev.portal_catalog FROM 'reader'@'localhost'");
  }
  const result = JSON.parse(verify());
  if (result.reader !== 'ok' || result.current !== 1 || result.changed !== false)
    throw Error('Reader recovery verification failed');
  console.log('Reader grant drift detected and recovery verified');
}

function main() {
  const [action, ...args] = process.argv.slice(2);
  if (!['up', 'verify', 'status', 'down', 'test', 'stop', 'project'].includes(action) ||
      args.length > 1 || args.length && !['up', 'down'].includes(action) ||
      action === 'down' && !args.length || args.length && !/^[1-9]\d{0,3}$/.test(args[0]))
    throw Error('Expected up [version], down <current version>, status, verify, test, stop or project');
  const project = developmentProject(root);
  if (action === 'project') return console.log(project);
  if (process.env.DOCKER_HOST || !/^(npipe|unix):\/\//.test(docker(
    ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], true)))
    throw Error('Use a local Docker context without a DOCKER_HOST override');
  const compose = isolatedProject(project);
  if (action === 'stop') return docker([...compose, 'stop', 'db']);
  for (const key of ['APP_SCHEMA', 'HISTORY_SCHEMA', 'PORTAL_ID', 'CATALOG_VERSION']) {
    if (process.env[key] && process.env[key] !== env[key]) throw Error('Use the isolated demo values');
  }
  configuration(env);
  accessSync(root + 'node_modules/mysql2/package.json');
  for (const image of ['mysql:8.4', 'node:24.22.1-bookworm-slim']) {
    try { docker(['image', 'inspect', '--format', '{{.Id}}', image], true); }
    catch { docker(['pull', image]); }
  }
  if (action === 'test') {
    runDisposableTest('rollback-interruption');
    runDisposableTest();
    return runDisposableTest('reader-drift');
  }
  runStack(compose, ['src/cli.mjs', action, ...args]);
}

if (import.meta.main) {
  try { main(); } catch (error) {
    console.error(error.status ? 'Local Docker operation failed' : error.message);
    process.exitCode = 1;
  }
}
