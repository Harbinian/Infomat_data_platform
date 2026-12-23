import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempDisposableSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const scanner = fileURLToPath(new URL('../checks/scan.mjs', import.meta.url));
const marker = 'invalid-fixture-' + 'z'.repeat(21);

function fixture(t) {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'git-scan-'));
  t.after(() => temp.remove());
  const cwd = temp.path;
  // A parent hook may export the real repository's GIT_DIR or GIT_INDEX_FILE.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
  Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(cwd, 'unused-config'), GIT_ALLOW_PROTOCOL: 'file',
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  });
  function run(program, args) {
    const result = spawnSync(program, args, { cwd, env, windowsHide: true, encoding: 'utf8' });
    assert.ifError(result.error);
    return result;
  }
  function git(...args) {
    const result = run('git', args);
    assert.equal(result.status, 0, 'fixture Git command failed: ' + args[0]);
  }
  git('init', '-q', '--initial-branch=main', '--template=');
  function write(path, body, stage = true) {
    const full = join(cwd, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, body);
    if (stage) git('add', '--force', '--', path);
  }
  function check(reason, ...args) {
    const result = run(process.execPath, [scanner, ...args]);
    assert.equal(result.status, reason ? 1 : 0, result.stderr);
    if (reason) {
      assert.ok(result.stderr.includes('scan blocked: ' + reason), 'unexpected refusal: ' + result.stderr);
      assert.equal(result.stdout, '');
    }
    assert.ok(!(result.stdout + result.stderr).includes(marker), 'diagnostics must be redacted');
  }
  function installPushHook() {
    git('init', '--bare', '-q', '--template=', 'remote.git');
    git('config', 'core.hooksPath', '.githooks');
    write('.githooks/pre-push', readFileSync(new URL('../.githooks/pre-push', import.meta.url)), false);
    chmodSync(join(cwd, '.githooks/pre-push'), 0o755);
    write('checks/scan.mjs', 'import ' + JSON.stringify(pathToFileURL(scanner).href) + ';\n', false);
    return (reason, ...refs) => {
      const result = run('git', ['push', '--quiet', './remote.git', ...refs]);
      assert.equal(result.status === 0, !reason, 'unexpected push status');
      const output = result.stdout + result.stderr;
      assert.ok(output.includes(reason ? 'scan blocked: ' + reason : 'scan passed --pre-push'));
      assert.ok(!output.includes(marker), 'push diagnostics must be redacted');
    };
  }
  return { cwd, git, write, check, installPushHook };
}

test('default and --staged inspect index bytes and ignore untracked or unstaged replacements', t => {
  const { write, check } = fixture(t);
  const unsafe = JSON.stringify({ password: marker });
  write('config.json', unsafe);
  write('config.json', '{}', false);
  check('literal credential');
  check('literal credential', '--staged');
  write('config.json', '{}');
  write('config.json', unsafe, false);
  write('.env', unsafe, false);
  write('.env.example', '# 数据库配置\nDB_PASSWORD=\nDB_HOST=\n');
  write('app.mjs', 'const password = process.env.DB_PASSWORD;\n');
  check(null);
  check('invalid arguments', '--unknown');
});

test('staged templates allow only empty, unique variables and Chinese comments', t => {
  const { write, check } = fixture(t);
  const path = 'nested/.env.example';
  for (const value of ['DB_HOST=' + marker, 'DB_USER=demo', 'API_URL=https://example.invalid',
    'DB_PASSWORD=<replace-me>', 'DB_HOST=\nDB_HOST=', 'DB_HOST= # 地址', '# English only',
    'export DB_HOST=', 'not a variable', 'DB_HOST', '# 数据库\rDB_HOST=demo']) {
    write(path, value + '\n');
    write(path, 'DB_HOST=\n', false);
    check('invalid environment template');
  }
  write(path, '# 用友 U8 只读库\n\nDB_PASSWORD=\nDB_HOST=\n');
  write(path, 'DB_HOST=' + marker, false);
  check(null, '--staged');
  write(path, '# 只读库 ' + '10' + '.42.0.9\nDB_HOST=\n');
  check('network address');
});

test('reject sensitive paths before blob checks and never print sensitive path components', t => {
  const { git, write, check } = fixture(t);
  for (const path of ['.env', 'nested/.env.production', 'server.env', 'nested/.ENV', 'private/' + marker,
    'service.pem', 'access/grants.json', 'runtime/data.json', 'backups/archive.sql', 'events.ndjson']) {
    write(path, Buffer.from([0, 1, 2]));
    check('restricted path');
    git('rm', '-q', '--cached', '--', path);
  }
});

test('refuse literal credentials, connection strings, non-local addresses and unsafe payloads', t => {
  const { write, check } = fixture(t);
  const sample = (body, reason) => {
    write('fixture.txt', body);
    check(reason);
  };
  sample('ghp_' + 'X'.repeat(36), 'credential or connection string');
  sample(['-----BEGIN', 'PRIVATE KEY-----'].join(' '), 'credential or connection string');
  sample('mysql' + '://fixture:' + marker + '@localhost/test', 'credential or connection string');
  const clause = ['IDENTIFIED', 'BY'].join(' ') + ' ';
  sample(clause + "'" + marker + "'", 'credential or connection string');
  sample(clause + "'$(</run/dev-auth/migrator)'", null);
  sample(clause + "'$(</run/dev-auth/reader)'", null);
  sample(clause + "'$(</run/dev-auth/other)'", 'credential or connection string');
  sample(clause + "'$(</run/dev-auth/reader)extra'", 'credential or connection string');
  sample('DB_PASSWORD' + '=' + marker, 'literal credential');
  sample('apiKey' + ': "' + marker + '"', 'literal credential');
  sample('10' + '.42.0.9', 'network address');
  sample('https://[' + 'fd12' + '::1]/', 'network address');
  sample(Buffer.from([0x61, 0x00, 0x62]), 'binary file');
  sample(Buffer.from([0xff]), 'binary file');
  sample(Buffer.alloc(1024 * 1024 + 1, 0x61), 'file exceeds');
  sample('localhost 127.0.0.1 [::1] 192.0.2.1 2001:db8::1\n', null);
  write('.env.example', 'API_TOKEN' + '=' + marker);
  check('invalid environment template');
});

test('history includes deleted contents and commits reachable only from a different branch', t => {
  const { git, write, check } = fixture(t);
  write('note.txt', 'public');
  git('commit', '-qm', 'initial');
  check(null, '--history');
  git('checkout', '-qb', 'side');
  write('note.txt', JSON.stringify({ secret: marker }));
  git('commit', '-qm', 'fixture');
  write('note.txt', 'public');
  git('commit', '-qm', 'replacement');
  git('checkout', '-q', 'main');
  check(null, '--staged');
  check('literal credential', '--history');
});

test('history retains restricted aliases of an otherwise innocuous blob', t => {
  const { git, write, check, cwd } = fixture(t);
  write('example.txt', 'public');
  write('.env.local', 'public');
  git('commit', '-qm', 'initial');
  unlinkSync(join(cwd, '.env.local'));
  git('add', '-u');
  git('commit', '-qm', 'remove alias');
  check(null);
  check('restricted path', '--history');
});

test('history checks commit messages without printing them', t => {
  const { git, write, check } = fixture(t);
  write('example.txt', 'public');
  git('commit', '-qm', 'DB_PASSWORD' + '=' + marker);
  check('literal credential', '--history');
});

test('history includes annotated tag messages', t => {
  const { git, write, check } = fixture(t);
  write('example.txt', 'public');
  git('commit', '-qm', 'initial');
  git('tag', '-a', 'v1', '-m', 'API_KEY' + '=' + marker);
  check('literal credential', '--history');
});

test('CI rejects a nonempty intermediate template even without local hooks', t => {
  const { git, write, check } = fixture(t);
  write('.env.example', 'DB_USER=\n');
  git('commit', '-qm', 'empty template');
  write('.env.example', 'DB_USER=' + marker);
  git('commit', '-qm', 'nonempty field');
  write('.env.example', 'DB_USER=\n');
  git('commit', '-qm', 'clear field');
  check(null, '--staged');
  check('invalid environment template', '--history');
});

test('pre-push checks intermediate commits on both new and existing refs', t => {
  const { git, write, check, installPushHook } = fixture(t);
  const push = installPushHook();
  write('.env.example', '# 演示库\nAPP_SCHEMA=\n');
  git('commit', '-qm', 'empty template');
  check(null, '--history');
  push(null, 'main');
  push(null, 'main:copy');
  push(null, ':copy');
  git('checkout', '-qb', 'side');
  write('.env.example', 'DB_USER=' + marker);
  git('commit', '-qm', 'nonempty field');
  git('checkout', '-q', 'main');
  check(null, '--staged');
  push('invalid environment template', 'main:copy', 'side');
  git('checkout', '-q', 'side');
  write('.env.example', 'DB_USER=\n');
  git('commit', '-qm', 'clear field');
  push('invalid environment template', 'side:new-branch');
  push('invalid environment template', 'side:main');
  push('invalid environment template', 'main:copy');
});

test('pre-push checks the complete reachable history before a local push', t => {
  const { git, write, installPushHook } = fixture(t);
  const push = installPushHook();
  write('note.txt', 'public');
  git('commit', '-qm', 'clean');
  git('checkout', '-qb', 'side');
  write('note.txt', 'updated');
  git('commit', '-qm', 'API_KEY' + '=' + marker);
  git('checkout', '-q', 'main');
  push('literal credential', 'main');
});
