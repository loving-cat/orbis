/**
 * 独立工作树关着时（`ORBIS_TASK_WORKTREE=off`）用的管理器：不开新树，只给开着时留下的树收口。
 *
 * 成员可能已经在自己那棵树里写完，验收前服务端换成了关着的。当成不用合入的话，任务显示完成，代码却没进主仓。
 */
import path from 'node:path';

import { WORKTREE_DIR_NAME } from './task-worktree-policy.js';

/** 这些状态的树里没有等着合入的改动。 */
const SETTLED = new Set(['merged', 'noop', 'cleaned']);

export function createClosedWorktreeManager({ clock = () => Date.now() } = {}) {
  return {
    async mergeWorktree({ taskRun, taskRuns }) {
      const note = taskRun?.worktree;
      if (!note?.worktreePath || SETTLED.has(note.status)) return { ok: true, status: 'none' };
      // 换掉 active：自主任务会被收回，重新打开时的残留清理只删 active 的
      await taskRuns.mutate(taskRun.id, {
        mutate: (cur) => (cur ? { ...cur, worktree: { ...cur.worktree, status: 'preserved_off' }, updatedAt: clock() } : null),
      });
      // 负责人只看得到前 80 个字，位置写在最前面
      return {
        ok: false, status: 'preserved_off',
        text: `改动还在仓库的 ${WORKTREE_DIR_NAME}/${path.basename(note.worktreePath)} 里，没进主仓，因为独立工作树关了。`
          + '可以把文件抄过来；也可以重新打开（空间里是打开「允许运行命令」）再解除阻塞，会接着合入。',
      };
    },
  };
}
