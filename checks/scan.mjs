// Inspect Git objects, never working-tree files. Keep diagnostics free of paths and contents.
import '../src/runtime.mjs';
import { spawnSync } from 'node:child_process';
import { isUtf8 } from 'node:buffer';
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';

const limit = 1024 * 1024;
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const scope = process.argv[2] ?? '--staged';
const pending = new Map();
const templates = new Map();
const stop = (reason, id) => {
  const where = oid.test(id) ? ' (object ' + id.slice(0, 12) + ')' : '';
  console.error('Public repository scan blocked: ' + reason + where);
  process.exit(1);
};

function git(args, input) {
  const result = spawnSync('git', ['--no-replace-objects', ...args], {
    input, windowsHide: true, maxBuffer: 32 * limit,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' },
  });
  if (result.error || result.status !== 0) stop('cannot verify Git snapshot');
  return result.stdout;
}

const dirs = /^(?:\.git|\.ssh|\.aws|\.docker|\.gnupg|\.kube|\.?secrets?|\.?private|credentials?|node_modules|dist|build|coverage|artifacts?|logs?|backups?|dumps?|runtime|volumes?|mysql-data|uploads?|audit|receipts|sealed|outputs?|temp|tmp)$/i;
const names = /^(?:\.npmrc|\.netrc|\.pypirc|\.envrc|\.mysql_history|\.git-credentials|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?|(?:credentials?|secrets?|grants|auth|password|key)(?:\..*)?|(?:backup|dump)(?:[-_.].*)?\.sql)$/i;
const extensions = /\.(?:env|local(?:\..*)?|pem|key|p12|pfx|jks|der|kdbx|cnf|sqlite\w*|db(?:-wal|-shm)?|log|dump|bak|tmp|ndjson|jsonl|csv|tsv|zip|tar|gz|tgz|7z|rar|exe|dll|bin|pdf|docx?|xlsx?|pptx?|png|jpe?g|gif|webp)$/i;

function inspectTree(tree, strict = false) {
  const listing = tree
    ? git(['ls-tree', '--full-tree', '-r', '-z', tree])
    : git(['ls-files', '--stage', '--full-name', '-z', '--', ':/']);
  if (!isUtf8(listing)) stop('non-UTF-8 path');
  for (const entry of listing.toString().split('\0')) {
    if (!entry) continue;
    const tab = entry.indexOf('\t');
    const [mode, second, third] = entry.slice(0, tab).split(' ');
    const id = tree ? third : second;
    if (tab < 0 || !oid.test(id) || !['100644', '100755'].includes(mode) ||
        (tree ? second !== 'blob' : third !== '0')) stop('unsupported index entry or link');
    const path = entry.slice(tab + 1);
    const parts = path.split('/');
    const file = parts.at(-1);
    // Check every historical pathname before asking Git for any blob, even for duplicate IDs.
    if (/[\\\x00-\x1f]/.test(path) || parts.some(p => dirs.test(p) || /[ .]$/.test(p)) ||
        parts.some((p, n) => /^\.env/i.test(p) && !(n === parts.length - 1 && p === '.env.example')) ||
        names.test(file) || extensions.test(file)) stop('restricted path', id);
    if (file === '.env.example') templates.set(id, strict || templates.get(id) === true);
    const plain = !/\.(?:[cm]?[jt]sx?)$/i.test(file);
    pending.set(id, plain || pending.get(id) === true);
  }
}

function inspectTemplate(text, id) {
  const keys = new Set();
  for (const line of text.split(/\r?\n/)) {
    if (/^[ \t]*$/.test(line) || /^[ \t]*#.*\p{Script=Han}.*$/u.test(line)) continue;
    const key = /^([A-Z_][A-Z0-9_]*)=$/.exec(line)?.[1];
    if (!key || keys.has(key)) stop('invalid environment template', id);
    keys.add(key);
  }
}

function checkAddress(text, id) {
  for (const [address] of text.matchAll(/(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/g)) {
    if (isIP(address) === 4 && !/^(?:127\.|0\.0\.0\.0$|192\.0\.2\.|198\.51\.100\.|203\.0\.113\.)/.test(address))
      stop('network address', id);
  }
  for (const [address] of text.matchAll(/(?<![\da-f:])[\da-f:]{2,39}(?![\da-f:])/gi)) {
    if (isIP(address) === 6 && !/^(?:::1?|2001:db8:.*)$/i.test(address)) stop('network address', id);
  }
}

const markers = [
  /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/,
  /\b(?:gh[pousr]_[a-zA-Z0-9]{20,}|github_pat_[\w]{20,}|glpat-[\w-]{16,}|xox[baprs]-[\w-]{10,}|sk-(?:proj-)?[\w-]{20,}|[rs]k_live_\w{16,}|AIza[\w-]{35}|(?:A[KS]IA)[A-Z0-9]{16})/,
  /\b(?:Bearer\s+[\w.+/=-]{12,}|eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,})/i,
  /\b(?:mysql2?|mariadb|postgres(?:ql)?|mssql|sqlserver|mongodb(?:\+srv)?|rediss?|amqps?):\/\/[^\s'"\x60]+/i,
  /\b[a-z][\w+.-]*:\/\/[^\s/@:]+:[^\s/@]+@/i,
  /\b(?:Server|Data Source)\s*=[^;\r\n]+;\s*(?:Database|Initial Catalog|User Id|UID|Password|Pwd)\s*=/i,
];
const identified = /\bIDENTIFIED\s+(?:WITH\s+\w+\s+)?BY\s+('[^\r\n']*'|"[^\r\n"]*")/gi;
const assignment = /(?:^|[^\w])(?:[\w.-]{0,100}(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|connection[_-]?string))['"]?\s*[:=]\s*(?:(['"\x60])([^\r\n]*?)\1|([^\s,;#'"\x60]+))/gim;
const placeholder = /^(?:<[^<>]+>|\$\{[^}]+\}|\$[a-z_]\w*|change[_-]?me|replace[_-]?me|your[_-][\w-]+[_-]here)$/i;

function inspectText(text, id, plain = true) {
  if (markers.some(rule => rule.test(text))) stop('credential or connection string', id);
  for (const [, value] of text.matchAll(identified)) {
    if (!/^'\$\(<\/run\/dev-auth\/(?:migrator|reader)\)'$/.test(value))
      stop('credential or connection string', id);
  }
  // An empty dotenv assignment must not consume the next line as its value.
  const assignments = templates.has(id) ? text.replace(/^[A-Z_][A-Z0-9_]*=$/gm, '') : text;
  for (const [, quote, literal, bare] of assignments.matchAll(assignment)) {
    if (!quote && ((!plain && !/^\d+$/.test(bare)) || bare.startsWith('$') || bare === '%s\\n')) continue;
    const value = (literal ?? bare).trim();
    if (value && !placeholder.test(value)) stop('literal credential', id);
  }
  checkAddress(text, id);
}

function inspectHistory(tips = []) {
  if (git(['rev-parse', '--is-shallow-repository']).toString().trim() !== 'false')
    stop('full history required');
  const trees = new Set();
  // Commit traversal alone omits annotated tag messages and non-commit refs.
  const format = '%(objecttype) %(objectname)';
  let refs = git(['for-each-ref', '--format=' + format]).toString();
  // A push can name an object that has no local branch or tag.
  if (tips.length) refs += git(['cat-file', '--batch-check=' + format], tips.join('\n') + '\n').toString();
  const tags = new Set();
  for (const ref of refs.split('\n').filter(Boolean)) {
    let [kind, id] = ref.split(' ');
    while (kind === 'tag' && !tags.has(id)) {
      if (!oid.test(id)) stop('invalid tag');
      tags.add(id);
      const tag = git(['cat-file', 'tag', id]);
      if (!isUtf8(tag)) stop('invalid tag text');
      const text = tag.toString();
      const target = /^object ([0-9a-f]+)\ntype (\w+)\n/.exec(text);
      if (!target || !oid.test(target[1])) stop('invalid tag target');
      inspectText(text.slice(text.indexOf('\n\n') + 2), id);
      [, id, kind] = target;
    }
    if (kind === 'tree') trees.add(id);
    else if (kind !== 'commit' && kind !== 'tag') stop('unverifiable ref target');
  }
  const log = git(['log', '--all', '--no-show-signature', '--format=%H%x00%T%x00%B%x00', ...tips]);
  if (!isUtf8(log)) stop('invalid commit text');
  const fields = log.toString().split('\0');
  if (fields.pop().trim() || fields.length % 3 !== 0) stop('invalid Git history');
  for (let i = 0; i < fields.length; i += 3) {
    const commit = fields[i].trim(), tree = fields[i + 1];
    if (!oid.test(commit) || !oid.test(tree)) stop('invalid commit or tree');
    inspectText(fields[i + 2], commit);
    trees.add(tree);
  }
  for (const tree of trees) inspectTree(tree);
}

function inspectPush() {
  const tips = new Set();
  const trees = new Set();
  for (const line of readFileSync(0, 'utf8').split(/\r?\n/)) {
    if (!line) continue;
    const [source, local, target, remote, extra] = line.split(' ');
    if (!source || !target || extra !== undefined || !oid.test(local) || !oid.test(remote) ||
        local.length !== remote.length) stop('invalid push input');
    if (/^0+$/.test(local)) continue;
    tips.add(local);
    // A new ref may expose intermediate commits even when its tip is clean.
    const fromStart = /^0+$/.test(remote);
    const range = git(['log', '--no-show-signature', '--format=%H %T', fromStart ? local : remote + '..' + local]);
    for (const pair of range.toString().split('\n').filter(Boolean)) {
      const [commit, tree] = pair.split(' ');
      if (!oid.test(commit) || !oid.test(tree)) stop('invalid push range');
      // Only the original, immutable synthetic bootstrap commit predates empty templates.
      if (commit !== 'a3dcc54182109ade52e6906f87703fcad92b79a5') trees.add(tree);
    }
  }
  for (const tip of tips) inspectTree(tip, true);
  for (const tree of trees) inspectTree(tree, true);
  inspectHistory([...tips]);
}

// Batch small objects to keep the hook responsive on Windows. Refuse oversized blobs first.
function inspectBlobs(ids) {
  if (!ids.length) return;
  const input = ids.join('\n') + '\n';
  const sizes = git(['cat-file', '--batch-check'], input).toString().trim().split('\n');
  const batch = [];
  let total = 0;
  function flush() {
    if (!batch.length) return;
    const bytes = git(['cat-file', '--batch'], batch.map(b => b.id).join('\n') + '\n');
    let offset = 0;
    for (const { id, size } of batch) {
      const header = id + ' blob ' + size + '\n';
      if (bytes.toString('ascii', offset, offset + header.length) !== header) stop('unexpected Git object');
      offset += header.length;
      const data = bytes.subarray(offset, offset + size);
      offset += size;
      if (bytes[offset++] !== 10) stop('incomplete Git object');
      if (!isUtf8(data) || /[\x00-\x08\x0b\x0e-\x1f]/.test(data.toString())) stop('binary file', id);
      const text = data.toString();
      if (templates.get(id)) inspectTemplate(text, id);
      inspectText(text, id, pending.get(id));
    }
    batch.length = 0;
    total = 0;
  }
  for (const [n, id] of ids.entries()) {
    const [actual, kind, count] = (sizes[n] ?? '').split(' ');
    if (actual !== id || kind !== 'blob' || !/^\d+$/.test(count)) stop('unavailable Git blob');
    const size = Number(count);
    if (size > limit) stop('file exceeds 1 MiB', id);
    if (total + size > 4 * limit || batch.length >= 512) flush();
    total += size;
    batch.push({ id, size });
  }
  flush();
}

if (process.argv.length > 3 || !['--staged', '--history', '--pre-push'].includes(scope)) stop('invalid arguments');
if (scope === '--history') inspectHistory();
else if (scope === '--pre-push') inspectPush();
else inspectTree(undefined, true);
inspectBlobs([...pending.keys()]);
console.log('Public repository scan passed ' + scope + ' (' + pending.size + ' distinct blobs)');
