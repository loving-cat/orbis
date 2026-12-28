/**
 * TaskRun 用户投影：客户端只看这个形状，不暴露内部字段与模型路由参数。
 *
 * 明确区分：
 *   · 结果已准备（服务端验收通过、有交付摘要）≠ 用户设备已收到；
 *   · revision（目标版本）／sequence（领域事件序号）／storeVersion（持久变化版本）
 *     各司其职，客户端不能只靠 sequence 过滤更新。
 */
import {
  STATE_TEXT,
  STATE,
  WAIT_KIND_OF_STATE,
  isTerminal,
  isWaiting,
} from './task-contract.js';
const WAIT_TEXT = Object.freeze({
  approval: '等待你批准一个操作',
  input: '等待你补充信息',
  dependency: '等待子任务完成',
});


/**
 * 任务状态卡要显示的最小信息。
 * @returns {object|null}
 */
export function projectForUser(run) {
  if (!run) return null;
  const waitingKind = WAIT_KIND_OF_STATE[run.state] ?? null;
  return {
    id: run.id,
    state: run.state,
    stateText: STATE_TEXT[run.state] ?? run.state,
    title: run.goal?.requirement ?? '',
    progressText: run.progress?.checkpoint || '',
    unmet: Array.isArray(run.progress?.unmet) ? [...run.progress.unmet] : [],
    // 等什么要用人话说，不说内部引用
    waitingForText: waitingKind ? (WAIT_TEXT[waitingKind] ?? '等待中') : '',
    reason: run.reason ?? '',
    terminal: isTerminal(run.state),
    canResume: run.state === STATE.paused_user || run.state === STATE.paused_budget,
    canCancel: !isTerminal(run.state),
    needsUserAttention: isWaiting(run.state) || run.state === STATE.blocked,
    updatedAt: run.updatedAt ?? 0,
  };
}

export { projectTaskRun, projectTaskRunList, userStateOf } from './task-transport.js';
