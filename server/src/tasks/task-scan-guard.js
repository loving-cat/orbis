/**
 * 有文件读不出来的任务：停住它自己，文件恢复后自动接着跑。
 *
 * ## 为什么需要
 *
 * 任务目录里有一个坏文件时，推进器以前把「没读全」当成所有任务都不能动：
 * 一个坏文件停掉全部任务。现在按任务树判断（`taskQuery(..., { of })`），
 * 这里只管被停下的那几棵：
 *
 *   · 定时复查，间隔从 5 秒翻倍到 30 秒；
 *   · 复查一次仍读不出来，才把原因写到根任务上（杀毒软件短暂占用不打扰用户）；
 *   · 原因只是一个标记，任务自己的状态不变：恢复后原来该干什么还干什么。
 *
 * 恢复后只叫醒两种：本来就要动、被拦下来的；和坏掉的子任务自己（父任务这期间
 * 可能已经取消，它要跟着收口）。不把整棵树都叫醒：只建不派的任务会被误启动。
 *
 * 该不该跑、怎么取消，都由推进器决定；这里不改状态，也不碰坏文件。
 */
import { STATE } from './task-contract.js';
import { rootOf, taskQuery } from './task-run-query.js';

const MAX_WAIT_MS = 30_000;
/** 目录本身列不出来：谁都不能动。 */
const EVERYTHING = '*';
/** 启动时就读不全的树没有谁来得及动过，恢复后按重启的口径接着跑（`recover`）。 */
const RESTART = Symbol('restart');

/** 嵌入宿主只恢复自己的任务树，子任务必须能沿已存父链回到相同的根。 */
export function recoveryScope(ownsRoot) {
  if (!ownsRoot) return () => true;
  return (run, view) => {
    const rootId = run?.rootTaskId ?? run?.id;
    const seen = new Set();
    let current = run;
    while (current?.parentTaskId) {
      if (seen.has(current.id) || current.rootTaskId !== rootId) return false;
      seen.add(current.id);
      current = view.byId.get(current.parentTaskId);
    }
    return Boolean(current && current.id === rootId && ownsRoot(current));
  };
}

export function createScanGuard({ taskRuns, waitMs, patch, notify, recover, clock, log, canRecover = () => true }) {
  /** 停下的任务树：根任务 id → 恢复后要叫醒谁。 */
  const stopped = new Map();
  let timer = null;
  let delay = waitMs;

  function arm(ms) {
    delay = ms;
    clearTimeout(timer);
    timer = setTimeout(() => check().catch((err) => {
      log('任务文件复查失败，稍后再试', err?.message);
      arm(delay);
    }), ms);
    timer.unref?.();
  }

  /** 停住一棵树，记下恢复后要叫醒谁。 */
  function hold(root, ...wake) {
    if (!stopped.has(root)) {
      stopped.set(root, new Set());
      arm(waitMs);
    }
    const tree = taskQuery(taskRuns, { of: { id: root }, reuse: true });
    const damaged = tree.problems.map((issue) => issue.id).filter((id) => id && id !== root);
    for (const id of [...wake, ...damaged]) stopped.get(root).add(id);
  }

  /** 停住这个任务所在的树。返回值就是这一步推进的结果。 */
  function stop(run) {
    hold(run.rootTaskId ?? run.id, run.id);
    return { status: 'retry_scheduled', code: 'scan_incomplete', why: '部分任务记录不可读，稍后重试' };
  }

  /** 把原因写到根任务上，或者擦掉。只在变化时写，复查不会反复改写任务。 */
  async function setIssue(run, issue = null) {
    if (!run || run.state === STATE.completed || run.state === STATE.cancelled) return;
    const file = issue?.id ? issue.id + '.json' : null;
    if ((run.scanIssue?.file ?? null) !== file) await patch(run.id, { scanIssue: file && { file, at: clock() } });
  }

  async function check() {
    timer = null;
    const view = taskQuery(taskRuns);
    if (view.listed && stopped.delete(EVERYTHING)) await recover();
    for (const [root, wake] of view.listed ? stopped : []) {
      const owner = view.byId.get(root);
      if (owner && !canRecover(owner, view)) { stopped.delete(root); continue; }
      const tree = view.within({ id: root });
      await setIssue(view.byId.get(root), tree.problems[0]);
      if (!tree.complete) continue;
      stopped.delete(root);
      if (wake.delete(RESTART)) await recover(root);
      for (const id of wake) if (canRecover(view.byId.get(id), view)) notify(id);
    }
    // 上面的写入可能又停下了别的树并排了期；没有排期才按翻倍的间隔继续等
    if (stopped.size && !timer) arm(Math.min(delay * 2, MAX_WAIT_MS));
  }

  return {
    stop,
    /** 要推进的任务自己读不出来：文件还在就等它恢复，已经没了才算不存在。 */
    lost(id) {
      const view = taskQuery(taskRuns);
      const issue = view.listed ? view.problems.find((p) => p.id === id) : { id };
      return issue ? stop({ id, rootTaskId: rootOf(issue) }) : { status: 'missing' };
    },
    /** 读全了：擦掉上次留下的原因。 */
    clear: (run) => setIssue(run),
    /**
     * 启动时登记所有读不全的树：根已经取消、只剩坏掉的子任务时，也要等到它收口。
     * 停机期间修好的也登记一次，复查时擦掉上次留下的原因。
     */
    watch(view) {
      if (!view.listed) return hold(EVERYTHING);
      for (const issue of view.problems) {
        const root = rootOf(issue);
        if (!view.byId.has(root) || canRecover(view.byId.get(root), view)) hold(root, RESTART);
      }
      for (const run of view.taskRuns) if (run.scanIssue && canRecover(run, view)) hold(run.id, RESTART);
    },
    dispose() { clearTimeout(timer); stopped.clear(); },
  };
}
