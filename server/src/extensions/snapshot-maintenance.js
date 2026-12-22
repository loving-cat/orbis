/** 未运行的扩展也要回收过期的动作副本。只读取台账，不启动代码或派发动作。 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { isExtensionId } from './manifest.js';
import { actionStorage } from './action-storage.js';

export function maintainInactiveSnapshots(dataDir, running, clock) {
  const dir = path.join(dataDir, 'extension-actions');
  let stopped = false, busy = false;
  async function sweep() {
    if (busy || stopped) return;
    busy = true;
    try {
      if (!(await fs.lstat(dir)).isDirectory()) return;
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        if (stopped) return;
        const extensionId = entry.name;
        if (!entry.isDirectory() || !isExtensionId(extensionId) || running(extensionId)) continue;
        try { await actionStorage({ dataDir, extensionId }).pruneSnapshots(clock()); }
        catch { /* 单个扩展的目录不可用不影响其他记录 */ }
      }
    } catch { /* 首次安装没有台账，下个周期再检查 */ }
    finally { busy = false; }
  }
  void sweep();
  const timer = setInterval(sweep, 86_400_000);
  timer.unref?.();
  return () => { stopped = true; clearInterval(timer); };
}
