/**
 * 一轮执行的「受管尝试」适配层：把执行结果翻译成推进器认识的 attempt 事件。
 *
 * 执行器只提供本轮事实（ok/超时/步数上限/空回复/产物/用量）。
 * 适配层核对等待状态，补登记完成申请里点名的文件，
 * 输出是 `{ stop, managed.context, attemptEvent }`。执行器只保留一个 `withAttempt(...)`
 * 调用点，不关心事件该怎么拼。
 *
 * 三条不变量：
 *   1. 非受管轮次**原样返回**：这些字段只有推进器会读，私聊回合不该多出键；
 *   2. 已申请完成 / 等审批 / 等输入 / 等依赖都从 report collector 的**最新一条**
 *      报告里取，不猜；
 *   3. `stop` 一律用 `adaptRunOutcome` 的判定结果 —— 那是推进器与执行器之间
 *      唯一的状态真源，两边各算一份就会出现「执行器说完成、推进器说失败」。
 */
import { MANAGED, adaptRunOutcome, planAttemptEvent } from '../tasks/task-progress.js';
import { registerClaimedArtifacts } from './claimed-artifacts.js';
import { handedOverTo } from './runner-utils.js';

/**
 * 取本轮新出现的第一条待审批 id（老审批不算「这一轮在等」）。
 *
 * @param {object} p
 * @param {object} p.runner
 * @param {string} p.roomId
 * @param {string} p.botId
 * @param {Set<string>} p.approvalsAtStart 这一轮开跑时已存在的待审批 id
 * @returns {string|null}
 */
export function firstNewApproval({ runner, roomId, botId, approvalsAtStart }) {
  const pending = (runner.store.state.approvals ?? []).filter(
    (a) =>
      a.status === 'pending' &&
      !approvalsAtStart.has(a.id) &&
      a.roomId === roomId &&
      (a.botId === null || a.botId === undefined || a.botId === botId),
  );
  return pending.length ? pending[0].id : null;
}

/**
 * 从报告收集器里取某一类「合法等待」的目标 id。
 *
 * @param {object|null} reports 报告收集器
 * @param {'need_approval'|'need_input'|'waiting_dependency'} kind
 * @returns {string|null}
 */
export function reportWaiting(reports, kind) {
  const latest = reports?.latest();
  if (!latest || latest.kind !== kind) return null;
  const field = {
    need_approval: 'approvalId',
    need_input: 'inputKey',
    waiting_dependency: 'dependencyTaskId',
  }[kind];
  const ref = latest.waitFor?.[field];
  return typeof ref === 'string' && ref.trim() ? ref.trim() : null;
}

/**
 * 造一个「把一个执行结果包成受管尝试」的函数（非受管时是恒等函数）。
 *
 * @param {object} p
 * @param {object} p.runner
 * @param {object} p.managed `resolveManagedContext` 的结果
 * @param {object|null} p.reports 报告收集器
 * @param {string} p.roomId
 * @param {string} p.botId
 * @param {Set<string>} p.approvalsAtStart
 * @param {string|null} [p.workDir] 本次执行的工作目录
 * @param {() => number} p.now 时间戳（注入时钟，便于单测）
 * @param {() => boolean} [p.isDelivered] 这一轮的提示是否已交给会话（受管群轮据此推进群聊游标）
 * @returns {(payload:object, facts?:object)=>object}
 */
export function createAttemptBuilder({ runner, managed, reports, roomId, botId, workDir = null, approvalsAtStart, now = Date.now, isDelivered = null }) {
  const isManaged = managed.kind === MANAGED.managed;
  const waitingOf = (kind) => reportWaiting(reports, kind);
  const newApproval = () => firstNewApproval({ runner, roomId, botId, approvalsAtStart });

  return (payload, facts = {}) => {
    if (!isManaged) return payload;
    // 先申请了完成、后来又把整件事交给别的部门：那条申请不算数
    const claimed = reports?.appliedCompletion() === true;
    const dropped = claimed && Boolean(handedOverTo(runner, roomId, managed.context));
    const adapted = adaptRunOutcome({
      ok: payload.ok === true,
      cancelled: facts.cancelled === true,
      aborted: facts.aborted === true,
      timedOut: facts.timedOut === true,
      stepCapHit: facts.stepCapHit === true,
      empty: facts.empty === true,
      usage: facts.usage ?? null,
      artifacts: facts.artifacts ?? [],
      appliedCompletion: facts.appliedCompletion ?? (claimed && !dropped),
      needsApproval: facts.needsApproval ?? waitingOf('need_approval') ?? newApproval(),
      needsInput: facts.needsInput ?? waitingOf('need_input'),
      waitingDependency: facts.waitingDependency ?? waitingOf('waiting_dependency'),
      report: dropped ? null : reports?.latest() ?? null,
    });

    registerClaimedArtifacts({ runner, context: managed.context, roomId, botId, workDir, mode: facts.execMode, adapted });
    const plan = planAttemptEvent({
      text: payload.text,
      stop: adapted.stop,
      context: managed.context,
      revision: managed.context.revision,
      attemptId: managed.context.attemptId,
      botId: managed.context.botId,
      at: now(),
      usage: adapted.usage,
      artifacts: adapted.artifacts,
      phase: adapted.phase,
      waiting: adapted.waiting,
      reason: payload.error,
    });

    return {
      ...payload,
      stop: adapted.stop,
      managed: { context: managed.context },
      ...(plan.emit ? { attemptEvent: plan.event } : {}),
      ...(plan.emit ? {} : { attemptEventSkipped: plan.reason }),
      ...(plan.waiting ? { waiting: plan.waiting } : {}),
      ...(isDelivered?.() === true ? { delivered: true } : {}),
    };
  };
}

/**
 * 创建会话可能要等模型、磁盘或已有的构建。先把这次尝试登记给叫停入口。
 * 恢复会清掉房间级 abort 标记，但旧尝试捕获的工作代数不能恢复。
 */
export function trackTurnStart(runner, managed, { key, roomId, botId, cloneId }) {
  const epoch = runner.roundEpochs?.get(roomId);
  const ctx = managed.kind === MANAGED.managed ? managed.context : null;
  const pending = { key, roomId, botId, cloneId, session: null, attemptId: ctx?.attemptId ?? null, rootTaskId: ctx?.rootTaskId };
  if (ctx) runner.managedInflight.set(ctx.taskRunId, pending);
  return {
    stopped() {
      const replaced = ctx && runner.managedInflight.get(ctx.taskRunId) !== pending;
      if (!pending.stopped && !replaced && epoch === runner.roundEpochs?.get(roomId)) return false;
      if (ctx) (runner.stoppedAttempts ??= new Set()).add(ctx.attemptId);
      return true;
    },
    attach(entry) {
      pending.session = entry.session;
      pending.entry = entry;
    },
    release() {
      if (ctx && runner.managedInflight.get(ctx.taskRunId) === pending) runner.managedInflight.delete(ctx.taskRunId);
    },
  };
}
