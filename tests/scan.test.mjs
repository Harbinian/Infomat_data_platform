import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempDisposableSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const scanner = fileURLToPath(new URL('../checks/scan.mjs', import.meta.url));
const marker = 'invalid-fixture-' + 'z'.repeat(21);

function fixture(t) {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'git-scan-'));
  t.after(() => temp.remove());
  const cwd = temp.path;
  // A parent hook may export the real repository's GIT_DIR or GIT_INDEX_FILE.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
  Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(cwd, 'unused-config'),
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
  return { cwd, git, write, check };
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
  write('.env.example', 'DB_PASSWORD=<replace-me>\nDB_HOST=127.0.0.1\n');
  write('app.mjs', 'const password = process.env.DB_PASSWORD;\n');
  check(null);
  check('invalid arguments', '--unknown');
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
  check('literal credential');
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
