import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempDisposableSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { developmentProject, runStack, verifyVolumes } from '../tools/local.mjs';
import metadata from '../package.json' with { type: 'json' };
import lock from '../package-lock.json' with { type: 'json' };

test('resolved volumes must belong to this checkout or the allocated test project', () => {
  const developer = developmentProject('.');
  const temporary = 'catalog-test-627fbb96-2173-42a3-b759-331f65ab33d3';
  const config = name => ({
    name, volumes: Object.fromEntries(['db-data', 'db-socket', 'db-private', 'dev-auth']
      .map(key => [key, { name: name + '_' + key }])),
  });
  for (const project of [developer, temporary]) {
    const resolved = config(project);
    verifyVolumes(resolved, project);
    assert.throws(() => verifyVolumes(config('catalog-dev'), project), /volume mapping/);
    for (const key of Object.keys(resolved.volumes)) {
      for (const change of [{ name: 'catalog-dev_' + key }, { external: true }, { driver_opts: {} }]) {
        const altered = config(project);
        Object.assign(altered.volumes[key], change);
        assert.throws(() => verifyVolumes(altered, project), /volume mapping/);
      }
    }
  }
  assert.throws(() => verifyVolumes(config('catalog-dev'), 'catalog-dev'), /volume mapping/);
  assert.throws(() => verifyVolumes(config(developer), temporary), /volume mapping/);
});

test('status works with an unhealthy reader without weakening startup or verify', () => {
  for (const [action, running, expected] of [
    ['status', 'existing', ['ps', 'run']], ['status', '', ['ps', 'up', 'run']],
    ['up', 'existing', ['up', 'run']], ['verify', 'existing', ['up', 'run']],
  ]) {
    const calls = [];
    runStack(['compose'], ['src/cli.mjs', action], [], args => {
      calls.push(args[1]);
      if (args[1] === 'ps') return running;
      if (args[1] === 'run') assert.ok(args.includes('--no-deps'));
      if (args[1] === 'up') assert.ok(args.includes('--wait'));
    });
    assert.deepEqual(calls, expected);
  }
});

function node(args) {
  const result = spawnSync(process.execPath, args, { encoding: 'utf8', windowsHide: true });
  assert.ifError(result.error);
  return result;
}

test('reject an unsupported runtime before dispatching a migration check', () => {
  assert.equal(metadata.engines.node, '>=24.4.0');
  assert.deepEqual(lock.packages[''].engines, metadata.engines);
  const check = ['src/manifest.mjs', 'check'];
  // Change only the reported version in an isolated process, never the host runtime.
  for (const version of ['23.11.0', '24.0.0', '24.1.0', '24.3.0']) {
    const setup = "Object.defineProperty(process.versions, 'node', {value: '" + version + "'})";
    const result = node(['--import', 'data:text/javascript,' + encodeURIComponent(setup), ...check]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Node\.js >=24\.4\.0 is required/);
    assert.equal(result.stdout, '');
  }
  const supported = node(check);
  assert.equal(supported.status, 0, supported.stderr);
  assert.match(supported.stdout, /Validated migrations: [1-9]/);
});

test('worktrees with identical names have distinct stable projects and aliases reuse the same project', t => {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'local-project-'));
  t.after(() => temp.remove());
  const one = join(temp.path, 'one', 'repo');
  const two = join(temp.path, 'two', 'repo');
  const alias = join(temp.path, 'alias');
  for (const path of [one, two]) mkdirSync(path, { recursive: true });
  symlinkSync(one, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const project = developmentProject(one);
  assert.match(project, /^catalog-dev-[a-f0-9]{16}$/);
  assert.equal(developmentProject(alias), project);
  assert.notEqual(developmentProject(two), project);
  const info = node(['tools/local.mjs', 'project']);
  assert.equal(info.status, 0, info.stderr);
  assert.equal(info.stdout.trim(), developmentProject('.'));
  assert.notEqual(node(['tools/local.mjs', 'project', 'catalog-dev']).status, 0);
});
