/** 按日清理强制结束留下的临时目录，以及未运行扩展的过期动作副本。不启动代码或派发动作。 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { isExtensionId } from './manifest.js';
import { actionStorage } from './action-storage.js';

// 安装、更新、卸载、提交附件途中被强制结束就会留下，可能有几百 MB。.damaged- 是留给用户的，不清。
const PACKAGE_TEMP = /^\.(?:cleanup|install|uninstall|failed)-/;
const ACTION_TEMP = /^tmp-/;

/** 只列真正的子目录，链接不算。首次安装前没有这些目录。 */
async function folders(dir) {
  try {
    if (!(await fs.lstat(dir)).isDirectory()) return [];
    return (await fs.readdir(dir, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name);
  } catch { return []; }
}

async function removeLeftovers(dir, pattern) {
  for (const name of await folders(dir)) {
    if (!pattern.test(name)) continue;
    const target = path.join(dir, name);
    try {
      // 本次启动之后建的可能正在用。.cleanup- 已经确定要删，不看时间。
      if (!name.startsWith('.cleanup-') && (await fs.lstat(target)).mtimeMs >= performance.timeOrigin) continue;
      await fs.rm(target, { recursive: true, force: true, maxRetries: 3 });
    } catch { /* 被占用的留到下个周期 */ }
  }
}

export function maintainStorage(dataDir, running, clock) {
  const packages = path.join(dataDir, 'extensions'), actions = path.join(dataDir, 'extension-actions');
  let stopped = false, busy = false;
  async function sweep() {
    if (busy || stopped) return;
    busy = true;
    try {
      await removeLeftovers(packages, PACKAGE_TEMP);
      for (const id of (await folders(packages)).filter(isExtensionId)) await removeLeftovers(path.join(packages, id), PACKAGE_TEMP);
      for (const extensionId of (await folders(actions)).filter(isExtensionId)) {
        if (stopped) return;
        await removeLeftovers(path.join(actions, extensionId), ACTION_TEMP);
        if (running(extensionId)) continue; // 运行中的由它自己的台账回收过期副本。
        try { await actionStorage({ dataDir, extensionId }).pruneSnapshots(clock()); }
        catch { /* 单个扩展的目录不可用不影响其他记录 */ }
      }
    } finally { busy = false; }
  }
  void sweep();
  const timer = setInterval(sweep, 86_400_000);
  timer.unref?.();
  return () => { stopped = true; clearInterval(timer); };
}
