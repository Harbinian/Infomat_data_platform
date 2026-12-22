import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { configuration } from '../src/database.mjs';
import demo from '../seeds/demo.json' with { type: 'json' };

const [action, ...args] = process.argv.slice(2);
const root = fileURLToPath(new URL('../', import.meta.url));
const test = action === 'test';
const project = test ? 'catalog-test-' + randomUUID() : 'catalog-dev';
const compose = ['compose', '-p', project, '--env-file', '.env.example', '-f', 'docker-compose.yml'];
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

function main() {
  if (!['up', 'verify', 'status', 'down', 'test', 'stop'].includes(action) ||
      args.length > 1 || args.length && !['up', 'down'].includes(action) ||
      action === 'down' && !args.length || args.length && !/^[1-9]\d{0,3}$/.test(args[0]))
    throw Error('Expected up [version], down <current version>, status, verify, test or stop');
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
  const command = test ? ['--test', 'tests/mysql.integration.mjs'] : ['src/cli.mjs', action, ...args];
  try {
    docker([...compose, 'up', '--no-build', '--wait', '--wait-timeout', '100', 'db']);
    const testEnv = test ? ['-e', 'DISPOSABLE_PROJECT=' + project] : [];
    docker([...compose, 'run', '--no-deps', '--rm', '-T', ...testEnv, 'runner', ...command]);
  } finally {
    // Only disposable test projects have a fresh, process-owned UUID. Keep development data.
    if (test) docker([...compose, 'down', '--volumes']);
  }
}

try { main(); } catch (error) {
  console.error(error.status ? 'Local Docker operation failed' : error.message);
  process.exitCode = 1;
}
