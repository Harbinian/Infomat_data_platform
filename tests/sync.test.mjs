import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempDisposableSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

function fixture(t) {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'git-sync-'));
  t.after(() => temp.remove());
  const remote = join(temp.path, 'source');
  const local = join(temp.path, 'clone');
  // Never inherit repository paths from a parent hook or contact a network remote.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(temp.path, 'unused-config'), GIT_ALLOW_PROTOCOL: 'file',
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  });
  function run(cwd, program, args, expected = 0) {
    const result = spawnSync(program, args, { cwd, env, encoding: 'utf8', windowsHide: true });
    assert.ifError(result.error);
    assert.equal(result.status, expected, result.stdout + result.stderr);
    return result.stdout.trim();
  }
  const git = (...args) => run(local, 'git', args);
  const source = (...args) => run(remote, 'git', args);
  const syncAt = (cwd, status, ...args) => run(cwd, process.execPath, ['tools/sync.mjs', ...args], status);
  const sync = (status, ...args) => syncAt(local, status, ...args);
  function advance(value) {
    writeFileSync(join(remote, 'version.txt'), value);
    source('add', '.');
    source('commit', '-qm', value);
    return source('rev-parse', 'HEAD');
  }
  mkdirSync(remote);
  source('init', '-q', '--initial-branch=main', '--template=');
  for (const file of ['tools/sync.mjs', 'src/runtime.mjs']) {
    mkdirSync(join(remote, file.split('/')[0]));
    copyFileSync(new URL('../' + file, import.meta.url), join(remote, file));
  }
  writeFileSync(join(remote, '.gitignore'), 'cache.txt\n');
  const initial = advance('initial');
  source('clone', '-q', '--template=', '--no-local', '.', local);
  return { local, remote, source, git, sync, syncAt, advance, initial };
}

test('check fetches main without changing files, then sync fast-forwards exactly to the fetched commit', t => {
  const { local, git, sync, advance, initial } = fixture(t);
  const latest = advance('updated');
  sync(2, '--check');
  assert.equal(git('rev-parse', 'origin/main'), latest);
  assert.equal(git('rev-parse', 'HEAD'), initial);
  assert.equal(readFileSync(join(local, 'version.txt'), 'utf8'), 'initial');
  sync(0);
  assert.equal(git('rev-parse', 'HEAD'), latest);
  assert.equal(readFileSync(join(local, 'version.txt'), 'utf8'), 'updated');
  sync(0, '--check');
});

test('untracked, staged and unstaged changes prevent even a non-conflicting fast-forward', t => {
  const { local, git, sync, advance, initial } = fixture(t);
  advance('updated');
  git('config', 'status.showUntrackedFiles', 'no');
  const draft = join(local, 'draft.txt');
  writeFileSync(draft, 'draft');
  sync(2);
  assert.equal(git('rev-parse', 'HEAD'), initial);
  assert.equal(readFileSync(draft, 'utf8'), 'draft');
  git('add', 'draft.txt');
  sync(2);
  assert.equal(git('show', ':draft.txt'), 'draft');
  assert.equal(git('rev-parse', 'HEAD'), initial);
  git('restore', '--staged', 'draft.txt');
  unlinkSync(draft);
  writeFileSync(join(local, '.gitignore'), 'local');
  sync(2);
  assert.equal(git('rev-parse', 'HEAD'), initial);
  assert.equal(readFileSync(join(local, '.gitignore'), 'utf8'), 'local');
});

test('fast-forward refuses to overwrite an ignored file newly tracked upstream', t => {
  const { local, remote, source, git, sync, advance, initial } = fixture(t);
  writeFileSync(join(local, 'cache.txt'), 'local');
  writeFileSync(join(remote, 'cache.txt'), 'upstream');
  source('add', '--force', 'cache.txt');
  advance('updated');
  sync(1);
  assert.equal(git('rev-parse', 'HEAD'), initial);
  assert.equal(readFileSync(join(local, 'cache.txt'), 'utf8'), 'local');
  assert.equal(readFileSync(join(local, 'version.txt'), 'utf8'), 'initial');
});

test('sync never switches or advances feature branches, detached HEAD or main without its upstream', t => {
  const { git, sync, advance, initial } = fixture(t);
  git('switch', '-c', 'feature');
  git('commit', '--allow-empty', '-qm', 'feature change');
  const feature = git('rev-parse', 'HEAD');
  sync(0);
  advance('updated');
  sync(2);
  assert.equal(git('branch', '--show-current'), 'feature');
  assert.equal(git('rev-parse', 'HEAD'), feature);
  git('switch', '--detach', initial);
  sync(2);
  assert.equal(git('branch', '--show-current'), '');
  assert.equal(git('rev-parse', 'HEAD'), initial);
  git('switch', 'main');
  git('branch', '--unset-upstream');
  sync(2);
  assert.equal(git('rev-parse', 'main'), initial);
});

test('an unfinished Git operation prevents a fast-forward in a clean linked worktree', t => {
  const { local, git, syncAt, advance, initial } = fixture(t);
  const linked = join(local, '..', 'linked');
  git('switch', '-c', 'feature');
  git('worktree', 'add', '-q', linked, 'main');
  const marker = join(git('-C', linked, 'rev-parse', '--absolute-git-dir'), 'CHERRY_PICK_HEAD');
  writeFileSync(marker, initial + '\n');
  const latest = advance('updated');
  syncAt(linked, 2);
  assert.equal(git('-C', linked, 'status', '--porcelain'), '');
  assert.equal(git('-C', linked, 'rev-parse', 'HEAD'), initial);
  assert.equal(readFileSync(marker, 'utf8').trim(), initial);
  unlinkSync(marker);
  syncAt(linked, 0);
  assert.equal(git('-C', linked, 'rev-parse', 'HEAD'), latest);
  assert.equal(git('rev-parse', 'HEAD'), initial);
});

test('ahead and diverged main keep local commits and never create a merge', t => {
  const { git, sync, advance } = fixture(t);
  git('commit', '--allow-empty', '-qm', 'local');
  const head = git('rev-parse', 'HEAD');
  sync(2);
  assert.equal(git('rev-parse', 'HEAD'), head);
  advance('updated');
  sync(2);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('status', '--porcelain'), '');
});

test('invalid options and fetch failure cannot report a stale main as current', t => {
  const { git, sync, initial } = fixture(t);
  sync(1, '--unknown');
  git('remote', 'set-url', 'origin', '../missing.git');
  sync(1);
  assert.equal(git('rev-parse', 'HEAD'), initial);
  assert.equal(git('rev-parse', 'origin/main'), initial);
});
