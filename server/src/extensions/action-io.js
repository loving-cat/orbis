/** 队列的大文件通路和磁盘索引。副本先写到唯一的临时目录，提交前再核对当前权限与编号。 */
import fs from 'node:fs';
import path from 'node:path';
import { parentPort, Worker, workerData } from 'node:worker_threads';
import { createHash } from 'node:crypto';
import { rejectAction, openAction } from './action-contract.js';

const io = fs.promises;
const CHUNK = 256 * 1024;
const CHANGED = '动作附件内容已改变，不能继续';

async function syncDirectory(dir) {
  if (process.platform === 'win32') return;
  const handle = await io.open(dir, 'r');
  try { await handle.sync(); }
  finally { await handle.close(); }
}

/** 每次只读一块，复核文件身份与长度，取消后不再打开下一个文件。 */
export async function hashFile(file, size, check, durable = false) {
  check();
  const handle = await io.open(file, durable ? 'r+' : 'r');
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.size !== BigInt(size)) rejectAction('E_STATE', CHANGED);
    const block = Buffer.allocUnsafe(CHUNK);
    const hash = createHash('sha256');
    for (;;) {
      check();
      const { bytesRead } = await handle.read(block, 0, CHUNK, null);
      if (!bytesRead) break;
      hash.update(block.subarray(0, bytesRead));
    }
    const after = await io.lstat(file, { bigint: true });
    if (!after.isFile() || before.dev !== after.dev || before.ino !== after.ino
        || before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
      rejectAction('E_STATE', CHANGED);
    }
    if (durable) await handle.sync();
    check();
    return hash.digest('hex');
  } finally { await handle.close(); }
}

export async function stageCopies(base, sources, check) {
  if (!sources.length) return null;
  check();
  const dir = await io.mkdtemp(path.join(base, 'tmp-files-'));
  const discard = () => io.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  try {
    for (const [index, { real, meta }] of sources.entries()) {
      check();
      const slot = path.join(dir, String(index));
      const file = path.join(slot, meta.name);
      await io.mkdir(slot, { mode: 0o700 });
      await io.copyFile(real, file, fs.constants.COPYFILE_EXCL);
      await io.chmod(file, 0o600);
      if (await hashFile(file, meta.size, check, true) !== meta.sha256) rejectAction('E_STATE', CHANGED);
      await syncDirectory(slot);
    }
    await syncDirectory(dir);
    return { dir, discard };
  } catch (err) { await discard(); throw err; }
}

// Windows 不能替换打开的记录。后台读必须能独立关掉句柄，不能等正在同步改名的主线程。
const JOB = 'orbis-ledger-load-v1';
if (parentPort && workerData?.job === JOB && workerData.module === import.meta.url) {
  const { base, ids } = workerData;
  for (let i = 0; i < ids.length; i += 24) {
    const batch = ids.slice(i, i + 24).map(id => {
      const dir = path.join(base, id);
      const file = path.join(dir, 'record.json');
      try {
        if (fs.lstatSync(dir).isDirectory() && fs.lstatSync(file).isFile()) {
          return [id, fs.readFileSync(file, 'utf8')];
        }
      } catch { /* 单条损坏由主线程按未决记录处理 */ }
      return [id, null];
    });
    parentPort.postMessage(batch);
  }
}

function readRecords(base, ids, consume) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), {
      execArgv: [], env: {}, workerData: { job: JOB, module: import.meta.url, base, ids },
    });
    let received = 0;
    worker.on('message', batch => {
      for (const [id, raw] of batch) consume(id, raw);
      received += batch.length;
    });
    worker.once('error', reject);
    worker.once('exit', code => {
      if (!code && received === ids.length) resolve();
      else reject(Error('动作记录未读取完整'));
    });
  });
}

/**
 * 每次装配从目录重建一次。后续只有变化的单条记录更新索引。
 * 决定、执行、核对与主动查询仍直接读对应文件，不能凭缓存作出不可逆决定。
 */
export function actionIndex({ base, valid, decode, damaged }) {
  const all = new Map(), active = new Map();
  let loaded = false, pending;
  function update(id, item) {
    if (item) all.set(id, item);
    else all.delete(id);
    if (item && openAction(item.status)) active.set(id, item);
    else active.delete(id);
    return item;
  }
  async function load() {
    let ids;
    try { ids = (await io.readdir(base)).filter(valid); }
    catch (err) { if (err.code !== 'ENOENT') throw err; ids = []; }
    if (!loaded && ids.length) await readRecords(base, ids, (id, raw) => {
      // 预热期间已被本进程确认过的记录优先。
      if (loaded || all.has(id)) return;
      try { update(id, decode(id, raw)); }
      catch { update(id, damaged(id)); }
    });
    loaded = true;
  }
  function ready() {
    if (loaded) return Promise.resolve();
    if (!pending) pending = load().finally(() => { pending = null; });
    return pending;
  }
  function entries(read, open) {
    if (!loaded) {
      let ids;
      try { ids = fs.readdirSync(base).filter(valid); }
      catch (err) { if (err.code !== 'ENOENT') throw err; ids = []; }
      for (const id of ids) read(id);
      loaded = true;
    }
    return [...(open ? active : all).values()];
  }
  return { update, ready, entries };
}
