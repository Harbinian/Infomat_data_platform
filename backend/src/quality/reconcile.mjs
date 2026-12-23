import { isDeepStrictEqual } from 'node:util';

// Compare stable source identities. Never merge duplicates or coerce business keys.
function index(rows, key) {
  const groups = new Map();
  let missing = 0;
  for (const row of rows) {
    const id = key(row);
    if (id == null || id === '') { missing++; continue; }
    if (typeof id !== 'string' && !Number.isSafeInteger(id)) throw new TypeError('Invalid source identity');
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(row);
  }
  return { groups, missing };
}

export function reconcile(before, after, key) {
  const left = index(before, key);
  const right = index(after, key);
  const counts = { unkeyed: left.missing + right.missing, duplicate: 0, removed: 0, added: 0, changed: 0, matched: 0 };
  for (const id of new Set([...left.groups.keys(), ...right.groups.keys()])) {
    const a = left.groups.get(id) ?? [];
    const b = right.groups.get(id) ?? [];
    if (a.length > 1 || b.length > 1) counts.duplicate++;
    else if (!a.length) counts.added++;
    else if (!b.length) counts.removed++;
    else if (isDeepStrictEqual(a[0], b[0])) counts.matched++;
    else counts.changed++;
  }
  const { unkeyed, duplicate, added, removed, changed } = counts;
  return { ...counts, equal: unkeyed + duplicate + added + removed + changed === 0 };
}
