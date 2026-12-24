/**
 * 空间登记的提交点。两次独立改名中间进程可能退出，不能拿「最后看见的文件」猜用户是否停用了空间。
 * registry.commit.json 平时只记已提交内容的摘要。改主备前另存上一代，主备都成功后才原子切换代次。
 * 在此之前中断，下一次打开先恢复上一代。无法判明代次时不启动空间。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { renameWithRetry } from '../util.js';

const stamp = text => text == null ? null : crypto.createHash('sha256').update(text).digest('hex');
const isStamp = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function raw(file) {
  try { return fs.readFileSync(file, 'utf8'); }
  catch (err) { if (err.code === 'ENOENT') return null; throw err; }
}

function replace(file, contents) {
  const tmp = file + '.tmp-' + process.pid;
  const fd = fs.openSync(tmp, 'wx');
  try {
    try {
      fs.writeFileSync(fd, contents);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    renameWithRetry(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* 只清理这一次的临时文件。 */ }
    throw err;
  }
  // Windows 无法用 Node 打开目录句柄。支持的文件系统上把改名也同步到磁盘。
  if (process.platform !== 'win32') {
    try {
      const dir = fs.openSync(path.dirname(file), 'r');
      try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
    } catch { /* 改名已经完成，不能把已提交的操作报成未提交。 */ }
  }
}

export function registryStorage(home, parse) {
  const file = path.join(home, 'registry.json');
  const backup = path.join(home, 'registry.backup.json');
  const marker = path.join(home, 'registry.commit.json');
  const confirmed = digest => JSON.stringify({ version: 1, digest });
  let committed = null;

  /** 回滚可以重复。只替换属于这次未提交写入的文件，不覆盖未知内容。 */
  function rollback({ previous, digest, pending }) {
    for (const name of [file, backup]) {
      const current = raw(name);
      if (current === previous) continue;
      if (current !== null && stamp(current) !== pending) throw Error('登记表与提交记录不一致');
      if (previous === null) fs.unlinkSync(name);
      else replace(name, previous);
    }
    if (previous === null) fs.unlinkSync(marker);
    else replace(marker, confirmed(digest));
  }

  function recover() {
    const source = raw(marker);
    if (source === null) return null;
    let head;
    try { head = JSON.parse(source); } catch { return { problem: 'damaged' }; }
    if (head?.version > 1) return { problem: 'newer' };
    if (head?.version !== 1) return { problem: 'damaged' };
    if (!Object.hasOwn(head, 'pending') && !Object.hasOwn(head, 'previous')) {
      return isStamp(head.digest) ? head : { problem: 'damaged' };
    }
    const { previous } = head;
    if (!isStamp(head.pending) || (previous !== null && (typeof previous !== 'string' || !parse(previous).rows))
        || stamp(previous) !== head.digest) return { problem: 'damaged' };
    rollback(head);
    return previous === null ? null : { digest: head.digest };
  }

  function read(name) {
    try {
      const head = recover();
      if (head?.problem) return head;
      const text = raw(name);
      if (text === null) return { problem: 'missing' };
      const found = parse(text);
      if (found.problem) return found;
      // 旧 5A 文件没有代次，仍能读取；新版丢了确认记录绝不当成旧版。
      if (head ? stamp(text) !== head.digest : found.generation != null) return { problem: 'damaged' };
      return { text, rows: found.rows, legacy: !head };
    } catch { return { problem: 'locked' }; }
  }

  return {
    load() {
      const result = read(file);
      committed = result.text ?? null;
      return result;
    },
    backup: () => read(backup),
    save(text) {
      fs.mkdirSync(home, { recursive: true });
      const head = recover();
      const digest = stamp(committed);
      if (head?.problem || (head && head.digest !== digest) || raw(file) !== committed) {
        throw Error('登记表已改变，请重启后检查');
      }
      const pending = stamp(text);
      const journal = { version: 1, digest, previous: committed, pending };
      replace(marker, JSON.stringify(journal));
      try {
        replace(backup, text);
        replace(file, text);
        replace(marker, confirmed(pending));
      } catch (err) {
        try { rollback(journal); } catch { /* 保留回滚记录，故障排除后重试。 */ }
        throw err;
      }
      committed = text;
    },
    restore(text) {
      if (fs.existsSync(file)) renameWithRetry(file, path.join(home, 'registry.bad-' + Date.now() + '.json'));
      replace(file, text);
    },
  };
}
