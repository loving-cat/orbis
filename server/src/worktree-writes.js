/**
 * 跟踪 Git 把子任务文件写回主目录的过程。合入由宿主执行，普通工具写入记录看不到它。
 * 文件扫描和合入可以交错。开合并之前先声明可能写入的路径，成功后只保留实际写回的版本。
 */
import fs from 'node:fs';
import path from 'node:path';

/** Git -z 输出的相对路径列表，保留路径中的空格和换行。 */
export function splitZ(text) {
  return String(text ?? '').split('\0').filter(Boolean);
}

/** 两个提交之间变了哪些文件（`-z`：文件名里有空格/引号/中文也不会被转义坏）。 */
export async function changedFiles(git, dir, from, to, { excludeDeleted = false } = {}) {
  const res = await git(dir, ['diff', '--name-only', '-z', ...(excludeDeleted ? ['--diff-filter=d'] : []), from, to]);
  // 查不到与确认没有改动不同。归属要覆盖完整清单，只在提交给面板时截断。
  return res.ok ? splitZ(res.stdout) : null;
}

const active = new Set();
const baselines = new WeakMap();
// 每个快照只看从拍摄时起的合入事件。全局只留空尾节点，不持有已结束的轮次或其文件清单。
let tail = {};

function canonical(root) {
  try { return fs.realpathSync.native(root); }
  catch { return path.resolve(root); }
}

function keyOf(root, rel) {
  const file = path.resolve(root, rel);
  return process.platform === 'win32' || process.platform === 'darwin'
    ? file.normalize('NFC').toLowerCase() : file;
}

/**
 * 快照被下一段沿用时，合入记录也从原快照算起，包括两段之间的写入。
 * @param {string} root 正在扫描的工作目录，可能是仓库的上级目录
 * @param {string|null} rootTaskId 当前任务的根编号，普通会话为空
 * @param {object} [inherited] 上一段持有的观察器
 */
export function trackWorktreeWrites(root, rootTaskId = null, inherited) {
  const baseline = baselines.get(inherited) ?? { start: tail, pending: [...active] };
  let base;
  function ownership(rel, info, confirm = false) {
    if (!baseline.pending.length && !baseline.start.next) return null;
    base ??= canonical(root);
    const file = keyOf(base, rel);
    let latest = null;
    for (const record of baseline.pending) if (record.files.has(file)) latest = record;
    for (let node = baseline.start; node.next; node = node.next) {
      if (node.record.files.has(file)) latest = node.record;
    }
    if (!latest) return null;
    const version = latest.files.get(file);
    // 合入或回滚尚未结束时，没有可交付的最终版本。完成后不影响别人随后重写的同名文件。
    if (!version) return 'theirs';
    if (version.ctime !== info.ctime || version.mtime !== info.mtime) return null;
    if (!latest.applied || !rootTaskId || latest.owner !== rootTaskId) return 'theirs';
    if (confirm) {
      // 自动交付前重新对照文件身份，不能凭快照把合入后同路径替换的新文件交出去。
      try {
        const st = fs.lstatSync(path.resolve(base, rel));
        if (!st.isFile() || st.dev !== version.dev || st.ino !== version.ino || st.size !== version.size
            || st.mtimeMs !== version.mtime || st.ctimeMs !== version.ctime) return null;
      } catch { return null; }
    }
    return 'mine';
  }
  const observer = {
    foreign: (rel, info) => ownership(rel, info) === 'theirs',
    owns: (rel, info) => ownership(rel, info, true) === 'mine',
  };
  baselines.set(observer, baseline);
  return observer;
}

/** 只记录版本，不读取文件内容，也不在合入时同时占用数千个文件句柄。 */
async function capture(root, files) {
  const versions = new Map();
  for (let i = 0; i < files.length; i += 32) {
    await Promise.all(files.slice(i, i + 32).map(async rel => {
      const key = keyOf(root, rel);
      try {
        const st = await fs.promises.lstat(path.resolve(root, rel));
        if (st.isFile()) versions.set(key, {
          dev: st.dev, ino: st.ino, size: st.size, ctime: st.ctimeMs, mtime: st.mtimeMs,
        });
      } catch (err) {
        if (err.code !== 'ENOENT') versions.set(key, null); // 无法核对，保守排除到当前轮结束。
      }
    }));
  }
  return versions;
}

/** 必须在主仓写锁内调用，覆盖 merge、冲突检测、abort 和前后 HEAD 核对。 */
export async function observeWorktreeMerge(repo, taskRun, incoming, apply) {
  const root = canonical(repo);
  const record = {
    owner: taskRun.rootTaskId ?? taskRun.parentTaskId,
    files: new Map(incoming.map(file => [keyOf(root, file), null])),
    applied: false,
  };
  active.add(record);
  tail.record = record;
  tail.next = {};
  tail = tail.next;
  let result;
  try {
    result = await apply();
    return result;
  } finally {
    try {
      // 冲突回滚也会刷新文件时间，此时即便原负责人也不能把冲突内容当成成功交付。
      const applied = result?.status === 'merged' && Array.isArray(result.files);
      // 两个分支也可能提交了完全相同的结果。第二次空差异不能认领先合进来的文件。
      const actual = applied ? result.files : incoming;
      record.files = await capture(root, actual);
      record.applied = applied;
    } finally {
      active.delete(record);
    }
  }
}
