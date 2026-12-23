import './runtime.mjs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const parts = ['up.sql', 'down.sql', 'schema.json'];
const filename = /^V([0-9]{4})__([a-z][a-z0-9]*(?:_[a-z0-9]+)*)\.(up\.sql|down\.sql|schema\.json)$/;

function parseSchema(text, name) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error('Invalid schema JSON for ' + name);
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Expected a schema object for ' + name);
  return value;
}

function readManifest(dir) {
  if (!lstatSync(dir).isDirectory()) throw new Error('Expected a regular migrations directory');
  const files = new Map();
  const groups = new Map();
  const names = new Set();
  for (const file of readdirSync(dir).sort()) {
    const match = filename.exec(file);
    if (!match) throw new Error('Unexpected migration filename');
    const [, number, name, part] = match;
    const version = Number(number);
    if (!groups.has(version)) {
      if (version !== groups.size + 1) throw new Error('Expected consecutive versions starting at V0001');
      if (names.has(name)) throw new Error('Duplicate migration name: ' + name);
      names.add(name);
      groups.set(version, { version, name, entries: new Map() });
    }
    const group = groups.get(version);
    if (group.name !== name || group.entries.has(part)) throw new Error('Duplicate version V' + number);
    const path = join(dir, file);
    if (!lstatSync(path).isFile()) throw new Error('Expected a regular file: ' + file);
    const bytes = readFileSync(path);
    const text = bytes.toString('utf8');
    if (!bytes.equals(Buffer.from(text)) || /[\r\0]|^\uFEFF/.test(text) || !text.trim())
      throw new Error('Expected non-empty UTF-8 text without BOM, NUL or CR: ' + file);
    files.set(file, bytes);
    group.entries.set(part, { file, text });
  }
  if (!groups.size) throw new Error('No migrations found');
  const migrations = Array.from(groups.values(), ({ version, name, entries }) => {
    const hash = createHash('sha256');
    // Fixed part order and NUL delimiters make filenames and exact bytes unambiguous.
    const [up, down, schema] = parts.map((part) => {
      const entry = entries.get(part);
      if (!entry) throw new Error('Missing ' + part + ' for ' + name);
      hash.update(entry.file).update('\0').update(files.get(entry.file)).update('\0');
      return entry.text;
    });
    return { version, name, up, down, schema: parseSchema(schema, name), checksum: hash.digest('hex') };
  });
  return { files, migrations };
}

export function loadMigrations(dir) {
  return readManifest(dir).migrations;
}

// This distribution has one approved schema. A later allocation must be
// reconciled with the full release sequence before it can run here.
export function developmentRelease(migrations) {
  if (migrations.length !== 1 || migrations[0].version !== 1 ||
      migrations[0].checksum !== 'b76e75630d76fe5194ae90144b633fac51f1cbbed560fa904a33026d7cb2117a')
    throw new Error('UNAPPROVED_MIGRATION_SEQUENCE');
  return migrations;
}

function git(...args) {
  try {
    return execFileSync('git', ['--no-replace-objects', ...args], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
    });
  } catch {
    throw new Error('Cannot read the local Git baseline');
  }
}

function checkBaseline(base, files) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(base))
    throw new Error('Expected a full Git commit SHA');
  if (git('rev-parse', '--show-prefix').trim() ||
      git('rev-parse', '--verify', '--end-of-options', base + '^{commit}').trim() !== base.toLowerCase())
    throw new Error('Expected the repository root and a full Git commit SHA');

  // Compare raw Git blob IDs, unaffected by text filters, the index or checkout settings.
  const entries = git('ls-tree', '-rz', '--full-tree', base, '--', 'migrations').split('\0').filter(Boolean);
  if (entries.length % parts.length) throw new Error('Incomplete baseline migration');
  const current = [...files.keys()];
  for (const [index, entry] of entries.entries()) {
    const match = /^100(?:644|755) blob ([0-9a-f]+)\tmigrations\/(.+)$/.exec(entry);
    if (!match || match[2] !== current[index]) throw new Error('Baseline migration deleted or renamed');
    const bytes = files.get(match[2]);
    const id = createHash(base.length === 40 ? 'sha1' : 'sha256')
      .update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
    if (id !== match[1]) throw new Error('Baseline migration modified: ' + match[2]);
  }
}

if (import.meta.main) {
  try {
    const [command, base, ...extra] = process.argv.slice(2);
    if (command !== 'check' || extra.length) throw new Error('Usage: node src/manifest.mjs check [git-base-sha]');
    const { files, migrations } = readManifest('migrations');
    if (base !== undefined) checkBaseline(base, files);
    if (realpathSync('.') === realpathSync(fileURLToPath(new URL('../', import.meta.url))))
      developmentRelease(migrations);
    console.log('Validated migrations: ' + migrations.length);
  } catch (error) {
    console.error(error.code ? 'Cannot read migration inputs' : error.message);
    process.exitCode = 1;
  }
}
