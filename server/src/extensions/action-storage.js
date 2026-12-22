/**
 * 一个动作一个不可复用的目录。只把 snapshots 子目录授给扩展只读访问。
 * 先建目录，再写副本和带完整性校验的记录。中途断电时残留目录也不能当成新动作。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { renameWithRetry } from '../util.js';
import { sha256File } from '../claimed-archive.js';
import { canonicalActionJson, rejectAction } from './action-contract.js';

const ID = /^xa_[0-9a-f]{64}$/;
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
  return { real, meta: { name, size: stat.size, sha256: sha256File(real) } };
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
  const parent = path.join(dataDir, 'extension-actions');
  const base = path.join(parent, extensionId);
  const snapshots = path.join(base, 'snapshots');
  function scopedDir(item, create = false) {
    plainDir(snapshots);
    // registry 授权的子目录以 grantRevision 命名，旧安装的副本只允许核心读取。
    const segment = /^[0-9a-f]{64}$/.test(item.revision) ? item.revision : digest(item.revision);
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

  function prepare(action, raw) {
    const sources = action.files.map(f => authorizedFile(f, roots, authorizeFile));
    const files = sources.map(s => s.meta);
    // 默认时间由首次提交决定，不参与后续同号请求的指纹。
    const fingerprint = digest({ ...action, files, runAt: raw.runAt ?? null, expiresAt: raw.expiresAt ?? null });
    return { files, fingerprint, sources };
  }

  function write(item) {
    const dir = plainDir(pathOf(item.id));
    const tmp = path.join(dir, 'tmp-' + randomUUID());
    const record = { version: 1, item, checksum: digest(item) };
    fs.writeFileSync(tmp, JSON.stringify(record), { flag: 'wx', mode: 0o600, flush: true });
    renameWithRetry(tmp, path.join(dir, 'record.json'));
    syncDir(dir);
  }

  function reserve(item, sources) {
    ensureDirs();
    const dir = pathOf(item.id);
    try { fs.mkdirSync(dir, { mode: 0o700 }); }
    catch (err) {
      if (err.code === 'EEXIST') return false;
      throw err;
    }
    syncDir(base);
    if (sources.length) {
      const scope = scopedDir(item, true);
      const copyRoot = path.join(scope, item.id);
      fs.mkdirSync(copyRoot, { mode: 0o700 });
      syncDir(scope);
      for (const [i, { real, meta }] of sources.entries()) {
        const dest = path.join(copyRoot, String(i), meta.name);
        const sub = path.dirname(dest);
        fs.mkdirSync(sub, { mode: 0o700 });
        fs.copyFileSync(real, dest, fs.constants.COPYFILE_EXCL);
        if (sha256File(dest) !== meta.sha256) rejectAction('E_INTERNAL', '提交期间附件内容已变化');
        const fd = fs.openSync(dest, 'r+');
        try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
        syncDir(sub);
      }
      syncDir(copyRoot);
    }
    write(item);
    return true;
  }

  function file(item, i) {
    const meta = item.files?.[i];
    if (!Number.isInteger(i) || i < 0 || !meta || path.basename(meta.name) !== meta.name) {
      rejectAction('E_NOT_FOUND', '找不到附件');
    }
    const dir = plainDir(path.join(scopedDir(item), item.id));
    const p = path.join(plainDir(path.join(dir, String(i))), meta.name);
    const stat = fs.lstatSync(p);
    if (!stat.isFile() || stat.size !== meta.size || sha256File(p) !== meta.sha256) {
      rejectAction('E_STATE', '动作附件与提交时的副本不一致');
    }
    return p;
  }

  function read(id) {
    const dir = pathOf(id);
    try { fs.lstatSync(dir); } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
    try {
      const p = path.join(plainDir(dir), 'record.json');
      if (!fs.lstatSync(p).isFile()) throw Error('record');
      const { version, item, checksum } = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (version === 1 && item.id === id && item.extensionId === extensionId
          && actionId(extensionId, item.key) === id && checksum === digest(item)) return item;
    } catch { /* 不能靠坏文件重建批准和载荷 */ }
    return { id, extensionId, status: 'unknown', manual: true, corrupt: true,
      message: '动作记录无法核验，请检查平台记录并恢复副本' };
  }

  function records() {
    try { return fs.readdirSync(base).filter(name => ID.test(name)).map(read).filter(Boolean); }
    catch (err) { if (err.code === 'ENOENT') return []; throw err; }
  }
  return { prepare, reserve, read, records, file, write };
}
