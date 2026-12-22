/** 点名交付的分块核验与存档。独立 SDK 数据目录使用同格式的本地附件索引。 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { writeJsonAtomic } from './util.js';

/** 按固定大小的缓冲区读取。评审和登记都用这份指纹，避免大文件整份进入内存。 */
export function sha256File(file) {
  const hash = crypto.createHash('sha256');
  const data = Buffer.allocUnsafe(128 * 1024);
  const fd = fs.openSync(file, 'r');
  try {
    let read;
    while ((read = fs.readSync(fd, data, 0, data.length, null)) > 0) hash.update(data.subarray(0, read));
    return hash.digest('hex');
  } finally { fs.closeSync(fd); }
}

/** 只登记实际复制成功、大小和指纹都没变的交付副本。原文件留给用户。 */
function copyClaim(source, { relPath, size, sha256 }, { dir, store, describe }) {
  fs.mkdirSync(dir, { recursive: true });
  const name = path.basename(relPath);
  const { mime, kind, ext } = describe(name);
  const id = crypto.randomBytes(9).toString('hex');
  const target = path.join(dir, id + ext);
  fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
  try {
    if (fs.statSync(target).size !== size || sha256File(target) !== sha256) {
      throw new Error('交付文件在复制时已改变');
    }
    const meta = {
      id, name: name.slice(0, 200), mime, kind, size, ext, createdAt: Date.now(),
      relPath: relPath.slice(0, 400), sha256,
    };
    store(meta);
    return meta;
  } catch (err) {
    try { fs.unlinkSync(target); } catch {}
    throw err;
  }
}

/** 独立实例的索引只在当前事务读取，损坏时不以空索引覆盖。 */
function readIndex(file) {
  let index;
  try { index = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (err) {
    if (err.code === 'ENOENT') return Object.create(null);
    throw err;
  }
  if (!index || typeof index !== 'object' || Array.isArray(index)) throw new Error('附件索引格式不正确');
  return index;
}

/** 已有聊天附件仍由聊天存储读取。独立实例的新点名交付只写入自己的数据根。 */
export function createClaimedArchive({ dataDir, shared, describe }) {
  const dir = path.join(dataDir, 'uploads');
  const indexFile = path.join(dataDir, 'uploads.json');
  const store = shared.store ?? (meta => {
    const index = readIndex(indexFile);
    index[meta.id] = meta;
    writeJsonAtomic(indexFile, index);
  });
  const saveClaimedFile = (source, props) => copyClaim(source, props, { dir, store, describe });
  if (shared.store) return { metaFor: shared.metaFor, pathFor: shared.pathFor, saveClaimedFile };

  function lookup(id) {
    try {
      const index = readIndex(indexFile);
      if (!Object.hasOwn(index, id)) return undefined;
      const meta = index[id];
      if (meta?.deletedAt || meta?.id !== id || !/^[a-f0-9]{18}$/.test(id)
          || typeof meta.ext !== 'string' || /[\\/:\0]/.test(meta.ext)) return null;
      return meta;
    } catch { return null; }
  }
  return {
    saveClaimedFile,
    metaFor(id) {
      const meta = lookup(id);
      return meta === undefined ? shared.metaFor(id) : meta;
    },
    pathFor(id) {
      const meta = lookup(id);
      if (meta === undefined) return shared.pathFor(id);
      if (!meta) return null;
      const file = path.join(dir, id + meta.ext);
      return fs.existsSync(file) ? file : null;
    },
  };
}
