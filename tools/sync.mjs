import '../src/runtime.mjs';
import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

const root = realpathSync.native(join(import.meta.dirname, '..'));
const remoteRef = 'refs/remotes/origin/main';
const operations = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_START',
  'rebase-apply', 'rebase-merge', 'sequencer', 'index.lock'];

function git(args, failure = '无法检查 Git 状态，请核对仓库、分支和本地权限。') {
  const result = spawnSync('git', ['--no-replace-objects', '-c', 'credential.interactive=false', ...args], {
    cwd: root, windowsHide: true, encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never' },
  });
  // Git diagnostics can contain credential-bearing URLs and private file names.
  if (result.error || result.status !== 0) throw Error(failure);
  return result.stdout.trimEnd();
}

function snapshot(gitDir) {
  const records = git(['status', '--porcelain=v2', '--branch', '--no-ahead-behind', '-z',
    '--untracked-files=normal', '--ignore-submodules=none']).split('\0');
  const header = name => records.find(line => line.startsWith(name))?.slice(name.length);
  const branch = header('# branch.head ');
  const head = header('# branch.oid ');
  if (!branch || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head))
    throw Error('无法确认当前分支和提交，请核对仓库是否已初始化。');
  const dirty = records.some(line => line && !line.startsWith('# '));
  const busy = operations.some(name => existsSync(join(gitDir, name)));
  return { branch, head, dirty, busy };
}

function tracksMain() {
  const format = '%(upstream:remotename) %(upstream:remoteref) %(upstream)';
  return git(['for-each-ref', '--format=' + format, 'refs/heads/main']) ===
    'origin refs/heads/main ' + remoteRef;
}

function attention(message) {
  console.warn(message);
  return 2;
}

function main(args) {
  if (args.length > 1 || args.length && args[0] !== '--check')
    throw Error('用法为 npm run sync 或 npm run sync:check。');
  if (['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE'].some(key => process.env[key]) ||
      realpathSync.native(git(['rev-parse', '--show-toplevel'])) !== root)
    throw Error('无法确认脚本所在的工作树，请从本仓库运行并检查 Git 路径变量。');

  const gitDir = git(['rev-parse', '--absolute-git-dir']);
  const start = snapshot(gitDir);
  git(['fetch', '--no-tags', '--no-prune', '--no-recurse-submodules', '--no-write-fetch-head',
    '--refmap=', 'origin', 'refs/heads/main:' + remoteRef],
    '无法获取 origin/main，请检查网络、远程仓库和访问权限后重试。未使用缓存判断是否最新。');
  const target = git(['rev-parse', '--verify', remoteRef + '^{commit}']);
  const [ahead, behind] = git(['rev-list', '--left-right', '--count', start.head + '...' + target])
    .split(/\s+/).map(Number);
  const upstreamOk = start.branch !== 'main' || tracksMain();
  const { branch, head, dirty, busy } = snapshot(gitDir);
  if (start.branch !== branch || start.head !== head || start.busy || busy)
    return attention('分支、提交已变化或有 Git 操作尚未结束，请确认现场后重试。');
  console.log(`当前 ${branch}（${head.slice(0, 12)}），相对 origin/main（${target.slice(0, 12)}）领先 ${ahead}、落后 ${behind} 个提交。`);
  if (start.dirty || dirty)
    return attention('工作区有未提交或未跟踪的改动，已保留。请先核对 git status，再决定如何处理。');
  if (branch === '(detached)') return attention('当前为分离 HEAD，请核对目标分支。');
  if (!upstreamOk) return attention('本地 main 未跟踪 origin/main，请核对上游配置。');
  if (branch === 'main' && ahead) return attention('本地 main 存在独有提交，请先核对历史并保留本地工作。');
  if (!behind) {
    console.log('当前分支已包含最新 origin/main。');
    return 0;
  }
  if (branch !== 'main') return attention('请在当前开发分支核对并整合 origin/main，随后复查。');
  if (args[0] === '--check') return attention('本次仅检查。可运行 npm run sync 快进本地 main。');

  // Pin the inspected commit even if a background fetch moves origin/main.
  git(['merge', '--ff-only', '--no-squash', '--no-autostash', '--no-overwrite-ignore', target],
    '快进未完成，请核对 Git 状态和本地文件冲突（含被忽略的文件），不要强制覆盖。');
  const end = snapshot(gitDir);
  if (end.branch !== 'main' || end.head !== target || end.dirty || end.busy ||
      git(['rev-parse', '--verify', remoteRef]) !== target)
    return attention('快进后仓库状态已变化，请核对 git status 并重新检查。');
  console.log(`本地 main 已快进至 ${target.slice(0, 12)}，工作区干净。`);
  return 0;
}

if (import.meta.main) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
