/**
 * 一个动作一个不可复用的目录。只把 snapshots 子目录授给扩展只读访问。
 * 副本和带完整性校验的记录先在旁边写好，再整体改名到位。目录在就说明提交成功过，
 * 读不出内容时不能当成新动作；没改名成功的不占用编号，可以用同一编号重试。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { renameWithRetry } from '../util.js';
import { actionIndex, hashFile, stageCopies } from './action-io.js';
import { sha256File } from '../claimed-archive.js';
import { canonicalActionJson, rejectAction } from './action-contract.js';

const RETAIN_MS = 7 * 86_400_000;
const TERMINAL = new Set(['done', 'failed', 'denied', 'cancelled', 'expired']);
const ID = /^xa_[0-9a-f]{64}$/;
const SCOPE = /^[0-9a-f]{64}$/;
const digest = value => createHash('sha256').update(canonicalActionJson(value)).digest('hex');
const inside = (file, dir) => {
  const rel = path.relative(dir, file);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
};

export function actionId(extensionId, key) {
  return 'xa_' + digest([extensionId, key]);
}

function syncDir(dir) {
  if (process.platform === 'win32') return;
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function plainDir(dir, create = false) {
  if (create) {
    try { fs.mkdirSync(dir, { mode: 0o700 }); syncDir(path.dirname(dir)); }
    catch (err) { if (err.code !== 'EEXIST') throw err; }
  }
  if (!fs.lstatSync(dir).isDirectory()) rejectAction('E_INTERNAL', '动作目录不可用');
  return dir;
}

function accessDenied() {
  rejectAction('E_PERMISSION', '附件不在当前扩展可读取的目录内');
}

function authorizedFile(file, roots, authorizeFile) {
  if (!path.isAbsolute(file) || file.includes('\0')) accessDenied();
  // 同时核对声明路径和真实路径，拒绝把授权目录下的链接当成包外读取入口。
  const full = path.resolve(file);
  const matching = roots.filter(root => root === '*' || inside(full, root.declared));
  if (authorizeFile ? authorizeFile(full) !== true : !matching.length) accessDenied();
  let real;
  try {
    real = fs.realpathSync.native(full);
    if (authorizeFile ? authorizeFile(real) !== true
      : !matching.some(root => root === '*' || inside(real, root.actual))) accessDenied();
  } catch { accessDenied(); }
  const stat = fs.statSync(real);
  const name = path.basename(full);
  if (!stat.isFile() || /[\\/:\r\n]/.test(name)) rejectAction('E_INVALID', '动作附件必须是普通文件');
  return { real, meta: { name, size: stat.size } };
}

export function actionStorage({ dataDir, extensionId, readRoots = [], authorizeFile }) {
  if (typeof extensionId !== 'string' || !/^[a-z][a-z\d-]{1,23}$/.test(extensionId)) {
    rejectAction('E_INVALID', '扩展 ID 无效');
  }
  // 授权生效时固定真实路径。授权目录稍后被替换为符号链接或 junction，不能顺带给新目标授权。
  const roots = readRoots.map(dir => {
    if (dir === '*') return dir;
    if (!path.isAbsolute(dir)) accessDenied();
    const declared = path.resolve(dir);
    try { return { declared, actual: fs.realpathSync.native(dir) }; }
    catch { return { declared, actual: declared }; }
  });
  // 附件副本由扩展自己打开，而它的读取权限按真实路径放行。数据目录可能写成短路径、大小写不同或经过系统别名。
  let home = dataDir;
  try { home = fs.realpathSync.native(dataDir); } catch { /* 目录还没有，提交时才建。 */ }
  const parent = path.join(home, 'extension-actions');
  const base = path.join(parent, extensionId);
  const snapshots = path.join(base, 'snapshots');
  function scopedDir(item, create = false) {
    plainDir(snapshots);
    // 目录名和 registry 授给扩展的一致，每次安装一个。之前安装留下的副本只允许核心读取。
    const segment = SCOPE.test(item.scope) ? item.scope : digest(item.scope ?? '');
    return plainDir(path.join(snapshots, segment), create);
  }

  function ensureDirs() {
    fs.mkdirSync(dataDir, { recursive: true });
    plainDir(parent, true);
    plainDir(base, true);
    plainDir(snapshots, true);
  }

  function pathOf(id) {
    if (typeof id !== 'string' || !ID.test(id)) rejectAction('E_NOT_FOUND', '找不到动作');
    return path.join(base, id);
  }

  function metadata(action, raw, sources) {
    const files = sources.map(s => s.meta);
    // 默认时间由首次提交决定，不参与后续同号请求的指纹。
    const fingerprint = digest({ ...action, files, runAt: raw.runAt ?? null, expiresAt: raw.expiresAt ?? null });
    return { files, fingerprint, sources };
  }

  const index = actionIndex({ base, valid: name => ID.test(name), decode, damaged });
  function prepare(action, raw) {
    const sources = action.files.map(f => authorizedFile(f, roots, authorizeFile));
    for (const source of sources) source.meta.sha256 = sha256File(source.real);
    return metadata(action, raw, sources);
  }

  async function prepareAsync(action, raw, check) {
    const sources = [];
    for (const file of action.files) {
      check();
      const { real, meta } = authorizedFile(file, roots, authorizeFile);
      meta.sha256 = await hashFile(real, meta.size, check);
      sources.push({ origin: file, real, meta });
    }
    revalidate(sources);
    return metadata(action, raw, sources);
  }

  // 复制期间目录可能被替换为链接。即便内容未变也不承认新目标的访问权。
  function revalidate(sources) {
    for (const { real, origin, meta } of sources) {
      const current = authorizedFile(origin, roots, authorizeFile);
      if (current.real !== real || current.meta.size !== meta.size) accessDenied();
    }
  }

  async function stage(sources, check) {
    if (!sources.length) return null;
    ensureDirs();
    return stageCopies(base, sources, check);
  }

  function write(item, dir = null) {
    const direct = !dir;
    if (direct) dir = plainDir(pathOf(item.id));
    const tmp = path.join(dir, 'tmp-' + randomUUID());
    const record = { version: 1, item, checksum: digest(item) };
    fs.writeFileSync(tmp, JSON.stringify(record), { flag: 'wx', mode: 0o600, flush: true });
    renameWithRetry(tmp, path.join(dir, 'record.json'));
    syncDir(dir);
    if (direct) index.update(item.id, item);
  }

  function copyFiles(copyRoot, sources) {
    fs.mkdirSync(copyRoot, { mode: 0o700 });
    syncDir(path.dirname(copyRoot));
    for (const [i, { real, meta }] of sources.entries()) {
      const dest = path.join(copyRoot, String(i), meta.name);
      const sub = path.dirname(dest);
      fs.mkdirSync(sub, { mode: 0o700 });
      fs.copyFileSync(real, dest, fs.constants.COPYFILE_EXCL);
      // 复制会带上原件的只读属性，不去掉就无法落盘，以后也清理不掉。
      fs.chmodSync(dest, 0o600);
      if (sha256File(dest) !== meta.sha256) rejectAction('E_INTERNAL', '提交期间附件内容已变化');
      const fd = fs.openSync(dest, 'r+');
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      syncDir(sub);
    }
    syncDir(copyRoot);
  }

  function reserve(item, sources, staged) {
    if (staged) revalidate(sources);
    ensureDirs();
    const dir = pathOf(item.id);
    if (fs.lstatSync(dir, { throwIfNoEntry: false })) return false;
    const draft = path.join(base, 'tmp-' + randomUUID());
    const copyRoot = sources.length ? path.join(scopedDir(item, true), item.id) : null;
    const discard = target => fs.rmSync(target, { recursive: true, force: true, maxRetries: 3 });
    try {
      if (copyRoot) {
        // 记录还不存在，说明这个编号从未提交成功。上次中断留下的副本可以重做。
        discard(copyRoot);
        if (staged) {
          renameWithRetry(staged.dir, copyRoot);
          syncDir(path.dirname(copyRoot));
        } else copyFiles(copyRoot, sources);
      }
      fs.mkdirSync(draft, { mode: 0o700 });
      write(item, draft);
      renameWithRetry(draft, dir);
    } catch (err) {
      discard(draft);
      if (copyRoot) discard(copyRoot);
      throw err;
    }
    syncDir(base);
    index.update(item.id, item);
    return true;
  }

  /** 损坏的记录由用户据实结案。原文件改名留在旁边备查，编号继续占用。 */
  function close(item) {
    const dir = plainDir(pathOf(item.id));
    const file = path.join(dir, 'record.json');
    if (fs.lstatSync(file, { throwIfNoEntry: false })) renameWithRetry(file, path.join(dir, 'damaged-' + randomUUID()));
    write(item, dir);
    index.update(item.id, item);
  }

  function snapshot(item, i) {
    const meta = item.files?.[i];
    if (!Number.isInteger(i) || i < 0 || !meta || path.basename(meta.name) !== meta.name) {
      rejectAction('E_NOT_FOUND', '找不到附件');
    }
    try {
      const dir = plainDir(path.join(scopedDir(item), item.id));
      const p = path.join(plainDir(path.join(dir, String(i))), meta.name);
      const stat = fs.lstatSync(p);
      if (!stat.isFile() || stat.size !== meta.size) rejectAction('E_STATE', '动作附件与提交时的副本不一致');
      return { p, meta };
    } catch (err) {
      if (err.code === 'ENOENT' && TERMINAL.has(item.status)) rejectAction('E_NOT_FOUND', '动作附件已过保留期或已删除');
      throw err;
    }
  }

  function file(item, i) {
    const { p, meta } = snapshot(item, i);
    if (sha256File(p) !== meta.sha256) {
      rejectAction('E_STATE', '动作附件与提交时的副本不一致');
    }
    return p;
  }

  async function fileAsync(item, i, check) {
    const { p, meta } = snapshot(item, i);
    if (await hashFile(p, meta.size, check) !== meta.sha256) {
      rejectAction('E_STATE', '动作附件与提交时的副本不一致');
    }
    // 大文件核验期间其他人可能已经替换了目录。
    snapshot(item, i);
    return p;
  }

  function damaged(id) {
    return { id, extensionId, status: 'unknown', manual: true, corrupt: true,
      message: '动作记录已损坏，请到平台确认后选择是否已经发出' };
  }

  function decode(id, raw) {
    const { version, item, checksum } = JSON.parse(raw);
    const sound = version === 1 && item.id === id && item.extensionId === extensionId && checksum === digest(item);
    // 用户结案的损坏记录没有留下原来的编号，不用再核对。
    return sound && (item.corrupt === true || actionId(extensionId, item.key) === id) ? item : damaged(id);
  }

  function read(id) {
    const dir = pathOf(id);
    try { fs.lstatSync(dir); } catch (err) {
      if (err.code === 'ENOENT') return index.update(id, null);
      throw err;
    }
    try {
      const p = path.join(plainDir(dir), 'record.json');
      if (!fs.lstatSync(p).isFile()) throw Error('record');
      return index.update(id, decode(id, fs.readFileSync(p, 'utf8')));
    } catch { return index.update(id, damaged(id)); } // 不能靠坏文件重建批准和载荷。
  }

  /** 被别的程序占用时也会先当成损坏。再读一次，能读了就恢复原状。 */
  function recheck() {
    for (const item of index.entries(read, true)) if (item.corrupt) read(item.id);
  }

  function mayRemove(item, cutoff) {
    return item && !item.corrupt && TERMINAL.has(item.status) && Number.isSafeInteger(item.updatedAt)
      && item.updatedAt <= cutoff && item.files?.length;
  }

  /** 只按可信记录删除对应快照的已知文件，不递归遍历授权根，也不清空意外出现的内容。 */
  async function removeSnapshot(item, cutoff) {
    const dir = path.join(scopedDir(item), item.id);
    if (!fs.lstatSync(dir, { throwIfNoEntry: false })) return false;
    const fresh = read(item.id);
    if (!mayRemove(fresh, cutoff) || fresh.scope !== item.scope || fresh.sequence !== item.sequence) return false;
    plainDir(dir);
    for (const [i, { name }] of fresh.files.entries()) {
      if (!name || /[\\/:\0]/.test(name) || name === '.' || name === '..') rejectAction('E_STATE', '附件名称无效');
      const slot = path.join(dir, String(i));
      if (!fs.lstatSync(slot, { throwIfNoEntry: false })) continue;
      plainDir(slot);
      const file = path.join(slot, name);
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (stat && !stat.isFile()) rejectAction('E_STATE', '附件类型已改变');
      if (stat) await fs.promises.unlink(file);
      await fs.promises.rmdir(slot);
    }
    await fs.promises.rmdir(dir);
    return true;
  }

  let sweep;
  /** 单次运行只安排一个回收过程。清理失败留待下次处理，不影响正常任务。 */
  function pruneSnapshots(now) {
    if (sweep) return sweep;
    sweep = (async () => {
      await index.ready();
      const cutoff = now - RETAIN_MS;
      const result = { removed: 0, failed: 0 };
      let n = 0;
      for (const item of index.entries(read, false)) {
        if (!mayRemove(item, cutoff)) continue;
        if (++n % 32 === 0) await new Promise(resolve => setImmediate(resolve));
        try {
          plainDir(parent);
          plainDir(base);
          if (await removeSnapshot(item, cutoff)) result.removed++;
        } catch { result.failed++; }
      }
      return result;
    })().finally(() => { sweep = null; });
    return sweep;
  }

  return { prepare, prepareAsync, stage, reserve, read, recheck, write, close, file, fileAsync, pruneSnapshots,
    ready: index.ready, records: (open = false) => index.entries(read, open) };
}
