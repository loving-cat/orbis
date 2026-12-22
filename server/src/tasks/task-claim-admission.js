/** 任务文件准入。把同进程的检查与登记放在一个同步步骤内，覆盖写账本前的异步空档。 */
import path from 'node:path';
import { STATE } from './task-contract.js';
import { claimsOverlap, defaultCaseInsensitive, fileClaimList, pickBlockingClaim } from './task-file-claims.js';
import { shouldUseWorktree } from './task-worktree-policy.js';

// 排队、暂停和受阻不算账本持有。执行器尚未退出时，内存令牌仍独立保护原声明。
const HOLDING = new Set([
  STATE.running, STATE.verifying, STATE.waiting_approval, STATE.waiting_input, STATE.waiting_dependency,
]);
const PREPARING = Symbol('preparing');
// 同一工作区可能装配多个监督器。只保留有在途写入的工作区，释放最后一份令牌时删除。
const active = new Map();
// 等待者也可能是在持久状态接管占用后才到达，订阅目标用任务 ID，超时或退出时注销。
const waiting = new Map();

function directoryKey(dir) {
  const absolute = path.resolve(dir).replaceAll('\\', '/');
  return defaultCaseInsensitive() ? absolute.toLowerCase() : absolute;
}

function filesOf(run) {
  return run?.fileClaims?.length ? fileClaimList(run.fileClaims).files : [];
}

// 允许两棵树并行准备。准备完成后两个执行目录必须都已落盘且不同。
function separate(a, b) {
  return a && b && (a === PREPARING || b === PREPARING || a !== b);
}

export function createClaimAdmission({ scope, worktreeActive, worktreeSetting, read, nameOfBot = () => '' }) {
  const key = typeof scope === 'string' ? directoryKey(scope) : scope;
  const subscriptions = new Map();

  function isActive(id) {
    return active.get(key)?.has(id) === true;
  }

  function wantsWorktree(taskRun) {
    return worktreeActive && shouldUseWorktree({ taskRun, mode: worktreeSetting });
  }

  function treeOf(run, preparing = false) {
    if (!worktreeActive) return null;
    const tree = run.worktree;
    if (tree?.status === 'active' && tree.worktreePath) return directoryKey(tree.worktreePath);
    return preparing && wantsWorktree(run) ? PREPARING : null;
  }

  /** 选批只是预筛，最后一关始终是 tryAcquire。 */
  function addToBatch(run, claims) {
    const files = filesOf(run);
    if (!files.length) return true;
    const tree = treeOf(run, true);
    for (const other of claims) {
      if (!separate(tree, other.tree) && claimsOverlap(files, other.files)) return false;
    }
    claims.push({ tree, files });
    return true;
  }

  /**
   * 首次调用取得唯一令牌。异步准备后用原令牌复核最新声明，成功时原地更新。
   * 持有者逐对检查，首个持有者可豁免并不代表后面的也能豁免。
   */
  function tryAcquire(run, view, token = null) {
    if (!view?.complete) return { ok: false, code: 'scan_incomplete' };
    const owners = active.get(key);
    if (token && (owners?.get(run.id) !== token || token.revision !== run.revision)) {
      return { ok: false, code: 'stale_claim' };
    }
    if (!token && owners?.has(run.id)) return { ok: false, code: 'already_running' };
    const files = filesOf(run);
    const tree = treeOf(run, !token);
    const self = { id: run.id, revision: run.revision, files, tree };
    if (files.length) {
      const entries = [];
      for (const owner of owners?.values() ?? []) {
        if (owner === token || separate(tree, owner.tree)) continue;
        entries.push({ id: owner.id, state: STATE.running, files: owner.files, botId: owner.botId });
      }
      // 即使已有令牌，仍须检查重启前留下的持有记录和派工后追加的声明。
      // 别的任务文件坏了不影响本任务，除非它读坏之前正占着同样的文件（view.lost）。
      for (const other of [...(view.claimants?.values() ?? view.taskRuns), ...(view.lost ?? [])]) {
        if (other.id === run.id || !HOLDING.has(other.state) || separate(tree, treeOf(other))) continue;
        entries.push({ id: other.id, files: filesOf(other), state: other.state, botId: other.owner?.leadBotId });
      }
      const blocker = pickBlockingClaim({ self, runs: entries, byId: view.byId, holdingStates: HOLDING });
      if (blocker) {
        const entry = entries.find((it) => it.id === blocker.taskRunId);
        blocker.who = nameOfBot(entry.botId);
        if (blocker.who) blocker.why += `（${blocker.who} 正在改）`;
        return { ok: false, code: 'file_busy', blocker };
      }
    }
    if (!token) {
      unsubscribe(run.id);
      token = {};
      if (!owners) active.set(key, new Map());
      active.get(key).set(run.id, token);
    }
    Object.assign(token, self, { botId: run.owner?.leadBotId });
    return { ok: true, token };
  }

  function unsubscribe(id) {
    const sub = subscriptions.get(id);
    if (!sub) return;
    subscriptions.delete(id);
    const group = waiting.get(key);
    const listeners = group?.get(sub.holderId);
    listeners?.delete(sub.wake);
    if (!listeners?.size) group?.delete(sub.holderId);
    if (!group?.size) waiting.delete(key);
  }

  function occupied(id) {
    return isActive(id) || HOLDING.has(read?.(id)?.state);
  }

  // 等待落盘时持有者可能已经退出。此时补一次唤醒，避免丢失释放事件。
  function onRelease(holderId, id, callback) {
    unsubscribe(id);
    if (!occupied(holderId)) return callback();
    const group = waiting.get(key) ?? new Map();
    const listeners = group.get(holderId) ?? new Set();
    const wake = () => {
      unsubscribe(id);
      return callback();
    };
    subscriptions.set(id, { holderId, wake });
    listeners.add(wake);
    group.set(holderId, listeners);
    waiting.set(key, group);
  }

  // 释放临时令牌时，账本可能仍在验收或等审批，等真正离开持有状态后再唤醒。
  function wakeWaiters(id) {
    const listeners = waiting.get(key)?.get(id);
    if (!listeners?.size || occupied(id)) return;
    return Promise.allSettled([...listeners].map((wake) => wake()));
  }

  function release(token) {
    const owners = active.get(key);
    if (owners?.get(token.id) !== token) return;
    owners.delete(token.id);
    if (!owners.size) active.delete(key);
    return wakeWaiters(token.id);
  }

  function dispose() {
    for (const id of subscriptions.keys()) unsubscribe(id);
  }

  return { isActive, wantsWorktree, addToBatch, tryAcquire, release, onRelease, wakeWaiters, unsubscribe, dispose };
}
