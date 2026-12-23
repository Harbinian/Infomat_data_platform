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
  return ['compose', '-p', project, '--env-file', '.env.example', '-f', 'docker-compose.yml'];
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

function runDisposableTest(scenario) {
  // Only a project allocated here can reach the volume cleanup path.
  const project = 'catalog-test-' + randomUUID();
  const compose = composeArgs(project);
  const flags = ['-e', 'DISPOSABLE_PROJECT=' + project];
  if (scenario) flags.push('-e', 'MIGRATION_TEST_SCENARIO=' + scenario);
  try {
    runStack(compose, ['--test', 'tests/mysql.integration.mjs'], flags);
  } finally {
    docker([...compose, 'down', '--volumes']);
  }
}

function main() {
  const [action, ...args] = process.argv.slice(2);
  if (!['up', 'verify', 'status', 'down', 'test', 'stop', 'project'].includes(action) ||
      args.length > 1 || args.length && !['up', 'down'].includes(action) ||
      action === 'down' && !args.length || args.length && !/^[1-9]\d{0,3}$/.test(args[0]))
    throw Error('Expected up [version], down <current version>, status, verify, test, stop or project');
  const project = developmentProject(root);
  if (action === 'project') return console.log(project);
  const compose = composeArgs(project);
  if (process.env.DOCKER_HOST || !/^(npipe|unix):\/\//.test(docker(
    ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], true)))
    throw Error('Use a local Docker context without a DOCKER_HOST override');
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
    return runDisposableTest();
  }
  runStack(compose, ['src/cli.mjs', action, ...args]);
}

if (import.meta.main) {
  try { main(); } catch (error) {
    console.error(error.status ? 'Local Docker operation failed' : error.message);
    process.exitCode = 1;
  }
}
