/** 安装与数据备份由核心自己的工作线程执行。只传路径和版本，不载入扩展入口或传递宿主凭据。 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { parentPort, workerData, Worker } from 'node:worker_threads';
import { contains, copyDirectory, plainPath, stagePackage } from './install.js';
import { rejectExtension } from './manifest.js';
import { renameWithRetry } from '../util.js';

const JOB = 'orbis-package-io-v1';
const SAFE_ENV = ['SYSTEMROOT', 'WINDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'LC_CTYPE'];

// 此文件也会被宿主导入，只有本模块启动的专用线程才处理任务。
if (parentPort && workerData?.job === JOB && workerData.module === import.meta.url) {
  const { type, args } = workerData;
  try {
    const value = type === 'stage' ? stagePackage(...args) : copyDirectory(...args);
    parentPort.postMessage({ ok: true, value });
  } catch (err) {
    const known = Number.isInteger(err?.status) && String(err?.code).startsWith('E_');
    parentPort.postMessage(known
      ? { ok: false, code: err.code, message: err.message, status: err.status, retryable: err.retryable }
      : { ok: false });
  }
}

function background(type, args) {
  return new Promise((resolve, reject) => {
    const env = {};
    for (const name of SAFE_ENV) if (process.env[name]) env[name] = process.env[name];
    const worker = new Worker(new URL(import.meta.url), {
      execArgv: [], env, workerData: { job: JOB, module: import.meta.url, type, args },
    });
    let result;
    worker.once('message', message => { result = message; });
    worker.once('error', reject);
    worker.once('exit', code => {
      if (code === 0 && result?.ok === true) resolve(result.value);
      else if (result?.code) reject(Object.assign(Error(result.message), {
        code: result.code, status: result.status, retryable: result.retryable,
      }));
      else reject(Error('扩展包文件操作失败'));
    });
  });
}

export function stageAsync(home, source, version) {
  if (typeof source !== 'string' || !source.trim()) rejectExtension('请选择本地扩展包');
  return background('stage', [home, source, version]);
}

export function backupAsync(source, target) {
  return background('backup', [source, target]);
}

/** 先把目录换成不再引用的唯一名称，再异步删除。重装同一个版本也不会碰到新安装的目录。 */
export function retireTree(parent, target) {
  if (!contains(parent, target) || path.resolve(parent) === path.resolve(target)) rejectExtension('目录越界');
  if (!fs.lstatSync(target, { throwIfNoEntry: false })) return Promise.resolve();
  if (!contains(fs.realpathSync.native(parent), plainPath(target))) rejectExtension('目录越界');
  const dest = path.join(parent, '.cleanup-' + randomUUID());
  renameWithRetry(target, dest);
  return fs.promises.rm(dest, { force: true, recursive: true, maxRetries: 3 }).catch(() => {});
}
