/** 一件事里每个人现在怎样：谁真的在跑、谁停了、为什么停。只读，以落盘状态和正在执行的会话为准。 */
import { STATE, STATE_TEXT } from '../tasks/task-contract.js';
import { taskQuery } from '../tasks/task-run-query.js';

const ENDED = new Set([STATE.completed, STATE.cancelled]);
const HALTED = new Set([STATE.paused_user, STATE.paused_budget, STATE.blocked, ...ENDED]);
const whyOf = (run) => (run.state === STATE.blocked ? String(run.flags?.blockedReason ?? '').slice(0, 120) : '');

/**
 * @param {object} p
 * @param {object} p.runner
 * @param {object} p.store
 * @param {object} p.run 要看的任务
 * @returns {{running:string[], moving:boolean, lines:string[]}}
 *   moving：还会不会自己往前走；全停住时是 false
 */
export function teamStatus({ runner, store, run }) {
  const nameOf = (one) => store.getBot?.(one.owner?.leadBotId)?.name ?? '成员';
  const kids = taskQuery(store.taskRuns).descendantsOf(run.id).filter((one) => one.state !== STATE.cancelled);
  const isRunning = (one) => runner.managedInflight?.has(one.id) === true;
  const all = [run, ...kids];
  const waitsForRetry = (one) => one.state === STATE.blocked && Number.isFinite(one.retryAt);
  return {
    running: [...new Set(all.filter(isRunning).map(nameOf))],
    moving: all.some((one) => isRunning(one) || waitsForRetry(one))
      || (!HALTED.has(run.state) && (!kids.length || kids.every((one) => ENDED.has(one.state)) || kids.some((one) => !HALTED.has(one.state)))),
    lines: kids.map((one) => {
      const why = whyOf(one);
      return `- ${nameOf(one)}：${isRunning(one) ? '正在跑' : STATE_TEXT[one.state] ?? one.state}`
        + `，做了 ${(one.attempts ?? []).length} 段${why ? `（${why}）` : ''}`;
    }),
  };
}
