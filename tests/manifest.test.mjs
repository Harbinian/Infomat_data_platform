import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { developmentRelease, loadMigrations } from '../src/manifest.mjs';

test('the development adapter cannot take an unallocated migration or altered baseline', () => {
  const approved = developmentRelease(loadMigrations('migrations'));
  assert.equal(approved.length, 1);
  assert.throws(() => developmentRelease([...approved, { version: 2 }]), /UNAPPROVED/);
  assert.throws(() => developmentRelease([{ ...approved[0], checksum: '0'.repeat(64) }]), /UNAPPROVED/);
});

const cli = fileURLToPath(new URL('../src/manifest.mjs', import.meta.url));
const first = 'V0001__example';
const second = 'V0002__sample_two';
const contents = { 'up.sql': 'SELECT 1;\n', 'down.sql': 'SELECT 2;\n', 'schema.json': '{"id":1}\n' };

function fixture(t) {
  const parent = realpathSync(tmpdir());
  const root = mkdtempSync(join(parent, 'migration-manifest-'));
  t.after(() => {
    assert.equal(dirname(realpathSync(root)), parent);
    rmSync(root, { recursive: true, force: true });
  });
  const dir = join(root, 'migrations');
  mkdirSync(dir);
  function write(prefix, values = contents) {
    for (const [part, value] of Object.entries(values))
      writeFileSync(join(dir, prefix + '.' + part), value);
  }
  const options = {
    cwd: root, encoding: 'utf8',
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot ?? '', HOME: root,
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(root, 'no-global-config'),
    },
  };
  const git = (...args) => execFileSync('git', [
    '-c', 'core.autocrlf=false', '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args,
  ], options).trim();
  function commit() {
    git('add', '--', 'migrations');
    git('commit', '--allow-empty', '-qm', 'test baseline');
    return git('rev-parse', 'HEAD');
  }
  function check(args, expected, pattern) {
    const result = spawnSync(process.execPath, [cli, 'check', ...args], options);
    assert.equal(result.status, expected, result.stderr || String(result.error));
    if (pattern) assert.match(result.stderr, pattern);
  }
  return { dir, write, git, commit, check };
}

test('loads ordered migration triples and hashes names and exact UTF-8 bytes', (t) => {
  const { dir, write } = fixture(t);
  write(second);
  write(first);
  const [one, two] = loadMigrations(dir);
  const expected = createHash('sha256').update(
    'V0001__example.up.sql\0SELECT 1;\n\0V0001__example.down.sql\0SELECT 2;\n\0' +
    'V0001__example.schema.json\0{"id":1}\n\0'
  ).digest('hex');
  assert.deepEqual(one, {
    version: 1, name: 'example', up: 'SELECT 1;\n', down: 'SELECT 2;\n',
    schema: { id: 1 }, checksum: expected,
  });
  assert.equal(two.version, 2);
  assert.notEqual(two.checksum, expected);
  for (const [part, text] of Object.entries(contents)) {
    write(first, { ...contents, [part]: ' ' + text });
    assert.notEqual(loadMigrations(dir)[0].checksum, expected);
  }
});

test('rejects missing parts, gaps, duplicate names and duplicate versions', (t) => {
  const { dir, write } = fixture(t);
  assert.throws(() => loadMigrations(dir), /No migrations/);
  write(second);
  assert.throws(() => loadMigrations(dir), /consecutive/);
  write(first, { 'up.sql': 'SELECT 1;' });
  assert.throws(() => loadMigrations(dir), /Missing down/);
  write(first, { 'down.sql': 'SELECT 2;' });
  assert.throws(() => loadMigrations(dir), /Missing schema/);
  write(first);
  write('V0003__example');
  assert.throws(() => loadMigrations(dir), /Duplicate migration name/);
  write('V0001__different');
  assert.throws(() => loadMigrations(dir), /Duplicate version/);
});

test('rejects zero version, junk files, directories and links', (t) => {
  const { dir, write } = fixture(t);
  write('V0000__zero', { 'up.sql': 'SELECT 1;' });
  const invalid = join(dir, 'V0000__zero.up.sql');
  assert.throws(() => loadMigrations(dir), /consecutive/);
  rmSync(invalid);
  write(first);
  const extra = join(dir, 'other.sql');
  writeFileSync(extra, 'SELECT 1;');
  assert.throws(() => loadMigrations(dir), /filename/);
  rmSync(extra);
  mkdirSync(join(dir, second + '.up.sql'));
  assert.throws(() => loadMigrations(dir), /regular file/);
  const link = join(dirname(dir), 'linked');
  symlinkSync(dir, link, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => loadMigrations(link), /regular migrations directory/);
});

test('rejects empty or non-LF text, malformed UTF-8 and invalid schema values', (t) => {
  const { dir, write } = fixture(t);
  for (const value of ['', ' \n', 'x\r\n', 'x\r', 'x\0', '\uFEFFx', Buffer.from([255])]) {
    write(first, { ...contents, 'up.sql': value });
    assert.throws(() => loadMigrations(dir), /UTF-8 text/);
  }
  for (const value of ['{', '[]', 'null', 'true', '12', '"foo"']) {
    write(first, { ...contents, 'schema.json': value });
    assert.throws(() => loadMigrations(dir), /schema/);
  }
});

for (const format of ['sha1', 'sha256']) {
  test('checks an append-only migration history in a temporary ' + format + ' repository', (t) => {
    const { dir, write, git, commit, check } = fixture(t);
    git('init', '--quiet', '--object-format=' + format);
    const empty = commit();
    write(first);
    check([], 0);
    check([empty], 0);
    const base = commit();
    check([base], 0);
    write(second);
    check([base], 0);
    const latest = commit();
    for (const part of Object.keys(contents)) rmSync(join(dir, second + '.' + part));
    check([latest], 1, /deleted/);
    for (const part of Object.keys(contents))
      renameSync(join(dir, first + '.' + part), join(dir, 'V0001__renamed.' + part));
    check([base], 1, /renamed/);
    for (const part of Object.keys(contents))
      renameSync(join(dir, 'V0001__renamed.' + part), join(dir, first + '.' + part));
    for (const [part, text] of Object.entries(contents)) {
      write(first, { ...contents, [part]: ' ' + text });
      check([base], 1, /modified/);
    }
    commit();
    check([base], 1, /modified/);
  });
}

test('rejects unsafe arguments, abbreviated IDs, unknown commits and non-commit objects', (t) => {
  const { write, git, commit, check } = fixture(t);
  git('init', '--quiet');
  write(first);
  const base = commit();
  for (const arg of ['HEAD', '--help', '../path', base.slice(0, 12), base + ':migrations', base + '\n'])
    check([arg], 1, /full Git commit SHA/);
  check(['0'.repeat(40)], 1, /baseline/);
  check([git('rev-parse', 'HEAD^{tree}')], 1, /baseline/);
  check([base, 'extra'], 1, /Usage/);
});
