import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { mkdirSync, linkSync, lstatSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { check, shape, symbol } from './cdm.mjs';

const genesis = '0'.repeat(64);
const filename = (seq) => String(seq).padStart(12, '0') + '.json';

function canonical(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonical);
  return Object.fromEntries(Object.keys(value).sort().map((k) => [k, canonical(value[k])]));
}

export function hash(value) {
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}

// Reject silent changes from JSON coercion before handing data to a projection.
export function jsonCopy(value) {
  let copy;
  try {
    copy = JSON.parse(JSON.stringify(value));
  } catch {
    check(false, 'JSON');
  }
  check(isDeepStrictEqual(value, copy), 'JSON');
  return copy;
}

function checkRecord(record) {
  check(record && typeof record === 'object' && !Array.isArray(record) && Object.keys(record).length, 'RECORD');
}

// A trusted directory is dedicated to one local rehearsal writer. The caller
// retains its last acknowledged head separately to detect a missing tail.
function load(directory, scope) {
  const entries = [];
  let head = genesis;
  const names = readdirSync(directory).filter((name) => !name.endsWith('.pending')).sort();
  for (const name of names) {
    const file = join(directory, name);
    check(name === filename(entries.length + 1) && lstatSync(file).isFile(), 'INTEGRITY');
    const entry = JSON.parse(readFileSync(file, 'utf8'));
    shape(entry, ['scope', 'seq', 'previous', 'record', 'checksum']);
    const { checksum, ...body } = entry;
    check(body.scope === scope, 'SCOPE');
    check(body.seq === entries.length + 1 && body.previous === head && hash(body) === checksum, 'INTEGRITY');
    checkRecord(body.record);
    entries.push(body.record);
    head = checksum;
  }
  return { entries, head };
}

function publish(directory, entry) {
  const stage = join(directory, randomUUID() + '.pending');
  writeFileSync(stage, JSON.stringify(entry), { mode: 0o600, flag: 'wx', flush: true });
  try {
    // The link publishes a complete record without replacing a competing commit.
    linkSync(stage, join(directory, filename(entry.seq)));
  } finally {
    try {
      unlinkSync(stage);
    } catch {
      // Recovery ignores unpublished staging files.
    }
  }
}

export function createJournal({ scope = 'demo', directory, expectedHead } = {}) {
  check(symbol(scope), 'SCOPE');
  const persistent = directory !== undefined;
  if (persistent) {
    check(typeof directory === 'string' && directory.trim(), 'CONFIG');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    check(lstatSync(directory).isDirectory(), 'CONFIG');
  }
  let { entries, head } = persistent ? load(directory, scope) : { entries: [], head: genesis };
  check(expectedHead === undefined || expectedHead === head, 'INTEGRITY');

  function verify() {
    if (persistent) check(load(directory, scope).head === head, 'STALE');
  }
  function append(input) {
    const record = jsonCopy(input);
    checkRecord(record);
    const body = { scope, seq: entries.length + 1, previous: head, record };
    const checksum = hash(body);
    verify();
    if (persistent) publish(directory, { ...body, checksum });
    entries.push(record);
    head = checksum;
    return true;
  }
  return {
    append,
    head: () => head,
    read() {
      verify();
      return structuredClone(entries);
    },
  };
}
