/**
 * TaskRun 传输 DTO（只做形状转换，不持状态机）。
 *
 * revision/sequence/storeVersion 原样保留；根预算统一在这里解析。
 */
import { remainingRuns } from './task-budget.js';
import {
  budgetTokensView, buildTaskWaterfall, projectBlackboard, telemetrySummaryOf,
} from './task-waterfall.js';
import { planStepBindings } from './task-dag.js';
import { scanIssueText } from './task-run-query.js';

const TRANSPORT_STATE_TEXT = Object.freeze({
  queued: '准备中', running: '执行中', verifying: '验收中',
  waiting_approval: '等待批准', waiting_input: '等待补充', waiting_dependency: '等待子任务',
  paused_user: '已暂停', paused_budget: '额度用尽', blocked: '受阻', completed: '已完成', cancelled: '已取消',
});

/** 用户可理解的状态。 */
export function userStateOf(taskRun) {
  if (!taskRun) return 'unknown';
  return taskRun.state ?? 'unknown';
}

// 一个成员可以同时负责多项。代表状态优先显示还在做的分工，避免依赖磁盘枚举顺序。
const MEMBER_STATES = [
  'running', 'verifying', 'queued', 'waiting_dependency', 'waiting_approval', 'waiting_input',
  'blocked', 'paused_budget', 'paused_user', 'cancelled', 'completed',
];
const compareId = (a, b) => a < b ? -1 : a > b ? 1 : 0;

/** 按任务统计完成量，按 Bot 汇总名单，名单截断不能影响任何统计。 */
export function summarizeChildren(children, { nameOf = null, limit = 8 } = {}) {
  if (!Array.isArray(children) || !children.length) return null;
  let done = 0, cancelled = 0, running = 0, waiting = 0;
  const byBot = new Map();
  for (const child of children) {
    const state = String(child?.state ?? '');
    if (state === 'completed') done++;
    else if (state === 'cancelled') cancelled++;
    else if (userPhaseOf(state) === USER_PHASE.active) running++;
    else waiting++;
    const botId = child?.owner?.leadBotId;
    if (!botId) continue;
    const member = byBot.get(botId) ?? { botId, state, total: 0, completed: 0, cancelled: 0 };
    member.total++;
    if (state === 'completed') member.completed++;
    if (state === 'cancelled') member.cancelled++;
    if (MEMBER_STATES.indexOf(state) < MEMBER_STATES.indexOf(member.state)) member.state = state;
    byBot.set(botId, member);
  }
  const participants = [...byBot.values()]
    .map((m) => ({ ...m, done: m.completed === m.total, following: m.completed + m.cancelled < m.total }))
    .sort((a, b) => Number(b.following) - Number(a.following) || compareId(a.botId, b.botId))
    .slice(0, Math.max(0, limit))
    .map((m) => ({ ...m, name: typeof nameOf === 'function' ? (nameOf(m.botId) ?? '') : '' }));
  return {
    total: children.length, done, cancelled, running, waiting, participants,
    participantsTruncated: byBot.size - participants.length, participantTotal: byBot.size,
  };
}

export const USER_PHASE = Object.freeze({
  active: 'active',
  needsUser: 'needs_user',
  paused: 'paused',
  done: 'done',
});

const PHASE_OF_STATE = Object.freeze({
  queued: USER_PHASE.active,
  running: USER_PHASE.active,
  verifying: USER_PHASE.active,
  waiting_dependency: USER_PHASE.active,
  waiting_approval: USER_PHASE.needsUser,
  waiting_input: USER_PHASE.needsUser,
  blocked: USER_PHASE.needsUser,
  paused_budget: USER_PHASE.needsUser,
  paused_user: USER_PHASE.paused,
  completed: USER_PHASE.done,
  cancelled: USER_PHASE.done,
});

export function userPhaseOf(state) {
  return PHASE_OF_STATE[state] ?? USER_PHASE.active;
}

export function projectTaskRun(taskRun, {
  root = null, children = null, childrenComplete = true, nameOf = null,
  /** 详情接口传 true：额外投影 waterfall / telemetry / blackboard（列表接口不要带）。 */
  includeDetail = false,
  /** 估算费用（可选）：`({model,botId,inputTokens,outputTokens}) => number|null` */
  costOf = null,
  now = Date.now(),
} = {}) {
  if (!taskRun) return null;
  // 未查询、读坏文件和权威空集必须可区分。旧记录未写 parentRevision 时沿用查询层的回退。
  const complete = childrenComplete === true && Array.isArray(children) && children.complete !== false;
  children = complete ? children.filter((child) => {
    const revision = child.parentRevision ?? child.revision;
    return (!child.parentTaskId || child.parentTaskId === taskRun.id)
      && (revision == null || revision === taskRun.revision);
  }) : null;
  // 父记录未改写时，子项仍会各自推进。传所有分量，不能取最大值或只传名单内的任务。
  const childrenVersion = children?.map((child) => [child.id, child.storeVersion ?? 0, child.state])
    .sort(([a], [b]) => compareId(a, b)) ?? null;
  const childrenSummary = summarizeChildren(children, { nameOf });
  const leadBotId = taskRun.owner?.leadBotId ?? null;
  const leadBotName = leadBotId && typeof nameOf === 'function' ? (nameOf(leadBotId) ?? '') : '';
  const budgetRoot = root ?? (taskRun.rootTaskId === taskRun.id || !taskRun.rootTaskId ? taskRun : null);
  const budget = taskRun.budget ?? {};
  const remaining = budgetRoot?.budget
    ? remainingRuns(budgetRoot.budget)
    : (Number.isFinite(budget.maxRuns) ? Math.max(0, budget.maxRuns - Number(budget.usedRuns ?? 0)) : null);
  const gate = (taskRun.openGates ?? [])[0] ?? null;
  // 计划条目 → 已派出的子任务（与调度同一份认领规则）；没传子任务（列表接口）时为 null
  const planSteps = Array.isArray(taskRun.plan?.steps) ? taskRun.plan.steps : [];
  const planBound = planSteps.length && Array.isArray(children) ? planStepBindings(planSteps, children) : null;
  // 停在读不出来的文件上：任务自己的状态没变，但界面要显示受阻并说清原因（见 task-scan-guard.js）
  const issue = userPhaseOf(taskRun.state) === USER_PHASE.active ? taskRun.scanIssue ?? null : null;
  const state = issue ? 'blocked' : userStateOf(taskRun);
  return {
    id: taskRun.id,
    ...(taskRun.source?.kind === 'extension' && typeof taskRun.source.id === 'string'
      && typeof taskRun.source.name === 'string'
      ? { source: { kind: 'extension', id: taskRun.source.id, name: taskRun.source.name } } : {}),
    roomId: taskRun.origin?.roomId ?? taskRun.request?.roomId ?? null,
    // ★ 执行部门：任务可能在 mainbot 私聊里发起、由某个部门群执行。
    //   客户端据此在部门群的任务栏里也看得到它（并在卡片上标出归属部门）。
    departmentId: taskRun.owner?.departmentId ?? null,
    rootTaskId: taskRun.rootTaskId ?? taskRun.id,
    parentTaskId: taskRun.parentTaskId ?? null,
    revision: taskRun.revision,
    sequence: taskRun.sequence,
    storeVersion: taskRun.storeVersion ?? 0,
    state,
    // 对外四类阶段：客户端用它决定显示什么、给哪些按钮。
    phase: userPhaseOf(state),
    stateText: TRANSPORT_STATE_TEXT[state] ?? taskRun.state,
    title: taskRun.goal?.requirement ?? '',
    scope: taskRun.goal?.scope ?? '',
    deliverables: (taskRun.goal?.deliverables ?? []).slice(0, 20),
    verificationCount: (taskRun.goal?.verification ?? []).length,
    unmet: (taskRun.progress?.unmet ?? []).slice(0, 20),
    // 受阻原因要给人看：用户得知道为什么停了、能不能解除。
    blockedReason: issue ? scanIssueText(issue.file) : state === 'blocked' ? String(taskRun.flags?.blockedReason ?? '') : '',
    waiting: gate ? { kind: gate.kind, ref: gate.ref, describe: gate.describe ?? '' } : null,
    // 自主推进（做完为止、不停下来问）：以根任务为准，任务卡上的开关读它
    autonomous: ((root ?? (taskRun.rootTaskId && taskRun.rootTaskId !== taskRun.id ? null : taskRun)) ?? taskRun)
      ?.flags?.autonomous === true,
    autonomyReason: String(((root ?? taskRun)?.flags?.autonomyReason) ?? '').slice(0, 120),
    budget: {
      maxRuns: budgetRoot?.budget?.maxRuns ?? null,
      usedRuns: budgetRoot?.budget?.usedRuns ?? null,
      extraRuns: budgetRoot?.budget?.extraRuns ?? 0,
      remaining,
      // ★ C5：Token 维度也要投影 —— 只给次数的话 App 的「追加额度」
      //   根本不知道还有 token 这一维（旧版只支持 extraRuns）。
      ...budgetTokensView(budgetRoot?.budget ?? null),
    },
    // ★ C5：列表也要的一个极小摘要（几个标量，不拖慢列表接口）
    telemetrySummary: telemetrySummaryOf(budgetRoot ?? taskRun, children ?? []),
    // 结果已准备 = 服务端验收通过并有交付摘要；送达确认由客户端回执另行处理
    result: taskRun.delivery
      ? { prepared: true, delivered: false, summary: String(taskRun.delivery.summary ?? '').slice(0, 500), at: taskRun.delivery.at ?? null }
      : { prepared: false, delivered: false },
    admission: taskRun.admission
      ? { status: taskRun.admission.status ?? null, outcome: taskRun.admission.outcome ?? null }
      : null,
    // 谁在负责这个任务（负责人 Bot）。
    leadBotId,
    leadBotName,
    // 历史对话片段标记（W5c）：服务端打过就直接告诉客户端，
    //   前端不再只靠猜标题。
    legacyNote: taskRun.flags?.legacyNote === true,
    childrenComplete: complete,
    childrenVersion,
    childrenSummary,
    // ★ 负责人列的分工计划。
    //
    //   计划一直存在 taskRun.plan.steps 里，但从来没投影出去 ——
    //   用户根本看不出「模型到底有没有先列计划」，这一项等于不可验证。
    //   带上 steps 与生成时间，界面才能把它显示出来。
    plan: Array.isArray(taskRun.plan?.steps) && taskRun.plan.steps.length
      ? {
          steps: taskRun.plan.steps.slice(0, 20).map((s, i) => {
            // ★ 派出状态按调度同一份认领规则算（`planStepBindings`）：
            //   以前读的 `s.status` 从来没人写，每一条恒为 pending。
            //   没传子任务（列表接口）时无从判断，保持旧值。
            const bound = planBound ? planBound.get(i + 1) : undefined;
            const status = planBound
              ? (!bound ? 'pending' : (bound.state === 'completed' ? 'completed' : 'dispatched'))
              : String(s?.status ?? 'pending');
            const rawOwner = String(s?.memberName ?? s?.owner ?? s?.botName ?? '').trim();
            const ownerBotId = String(s?.memberBotId ?? s?.ownerBotId ?? '').trim();
            // ★ 名字要按 id 现查，不能只信落盘的那一列：
            //   历史任务的 memberName 可能就是 botId（normalizePlan 以前存的是 id），
            //   所以按「id → 名字」「名字恰好是 id → 名字」两层翻译后再退回原值。
            const resolved = typeof nameOf === 'function'
              ? (nameOf(ownerBotId) || nameOf(rawOwner) || '')
              : '';
            return {
              index: i + 1,
              // ★ 字段名必须和 normalizePlan 存的保持一致。
              //
              //   存储层（task-plan-tool.js 的 normalizePlan）写的是
              //   { task, memberName, memberBotId, deliverable }，
              //   而这里原来读的是 title/text、owner/botName —— 全都读不到，
              //   于是退回整个对象，String(对象) 就成了 "[object Object]"。
              //
              //   保留 title/text/owner 作为兼容读法：老数据可能用过别的写法。
              title: String(s?.task ?? s?.title ?? s?.text ?? '').slice(0, 200),
              owner: String(resolved || rawOwner).slice(0, 80),
              // 前端按 id 再解析一次：服务端不认识这个 bot（已删）时也能兜底显示原值。
              ownerBotId,
              status,
              // 计划里写的依赖与把关（步骤号）：界面据此画出「谁等谁」
              dependsOn: (Array.isArray(s?.dependsOn) ? s.dependsOn : [])
                .map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0).slice(0, 12),
              checkpoint: s?.checkpoint === true,
            };
          }),
          at: taskRun.plan.at ?? null,
          revision: taskRun.plan.revision ?? null,
        }
      : null,
    updatedAt: taskRun.updatedAt ?? null,
    // ★ C5 详情：完整瀑布流 + 遥测 + 黑板（列表接口不投影，避免每次列表都算一遍）
    ...(includeDetail
      ? (() => {
          const waterfall = buildTaskWaterfall({
            rootRun: budgetRoot ?? taskRun, children: children ?? [], nameOf, costOf, now,
          });
          return {
            waterfall: {
              originAt: waterfall.originAt,
              endAt: waterfall.endAt,
              durationMs: waterfall.durationMs,
              items: waterfall.items,
              total: waterfall.total,
              truncated: waterfall.truncated,
            },
            telemetry: waterfall.telemetry,
            blackboard: projectBlackboard((budgetRoot ?? taskRun)?.blackboard ?? null, { limit: 10 }),
          };
        })()
      : {}),
  };
}

/** 列表投影：默认只列未终态 + 最近完成的（避免旧清单淹没）。 */
export function projectTaskRunList(
  taskRuns,
  { includeDone = true, limit = 50, rootOf = null, childrenOf = null, childrenComplete = true, nameOf = null } = {},
) {
  const list = taskRuns
    .map((run) => projectTaskRun(run, {
      root: typeof rootOf === 'function' ? rootOf(run) : null,
      children: typeof childrenOf === 'function' ? childrenOf(run) : null,
      childrenComplete: typeof childrenComplete === 'function' ? childrenComplete(run) : childrenComplete, nameOf,
    }))
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  const visible = includeDone ? list : list.filter((t) => t.state !== 'completed' && t.state !== 'cancelled');
  return visible.slice(0, limit);
}
