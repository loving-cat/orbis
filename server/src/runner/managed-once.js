/**
 * 受管任务在部门群里的「单次执行」：只跑受管上下文指定的那一个 Bot。
 *
 * 从 `group-orchestrator.js` 原样搬出（编排器是零净增长的历史大文件）：
 * 受管执行与非受管群波次共用会话层（群规 / 花名册 / 未读记录的拼法），
 * 但不进波次调度 —— 推进器每次只给一个执行者，@ 派工由推进器解析成子任务。
 *
 * 约定与编排器一致：真正触发运行的只有 `runner.run(...)`，测试桩与原型拦截照常生效。
 */
import { log, newId } from '../util.js';
import { STOP } from '../tasks/task-contract.js';
import { composeGroupPrompt, departmentOf, isStrictlyAfter, transcriptFor } from '../group-prompt.js';
import { decorateGroupPrompt, takeBystanderCatchup } from './bystander-catchup.js';
import { sessionLaneKey } from './session-lanes.js';

export async function runManagedOnce(runner, {
  room,
  botId,
  managedContext,
  openerText = '',
  openerBotId = null,
  groupPeerTurn = false,
  openerName = '用户',
  attachments = [],
  attachmentContext = null,
  kickoff = false,
  cloneId = null,
  modelOverride = null,
  workDir = null,
} = {}) {
  const roomId = room.id;
  const bot = runner.store.getBot(botId);
  if (!bot) {
    return { ok: false, code: 'MANAGED_TARGET_MISSING', error: '受管目标 Bot 不存在', stop: STOP.failed };
  }

  const dept = departmentOf(room, runner.store);
  const fresh = transcriptFor(roomId, botId, undefined, { store: runner.store });
  // ★ 水位：这次真正送进提示的最后一条记录。跑完只推进到这里 —— 受管轮可能跑十几分钟，
  //   执行期间用户 / 队友新发进群的消息，下一轮还得读到（不能取跑完时的全群最新）。
  const seenAtStart = fresh.at(-1)?.id ?? null;
  const prompt = composeGroupPrompt(room, bot, fresh, {
    isLead: botId === (dept.leadId ?? null),
    managed: true,
    reason: kickoff ? '部门刚成立，先由你安排' : openerBotId ? openerName + ' 叫了你' : '用户发了新消息',
    members: dept.members,
    leadId: dept.leadId,
    order: { index: 1 },
  });

  const catchup = takeBystanderCatchup(runner, room, botId, runner.store.seenCursor(roomId, botId));
  const decorated = decorateGroupPrompt(prompt, { catchup });

  const taskPrompt = typeof openerText === 'string' && openerText.trim() ? openerText.trim() : '';
  const composed = [taskPrompt, decorated].filter(Boolean).join('\n\n');

  // ★ 泳道键：分身走自己的会话与自己的 dispatching 槽位，
  //   主会话的 busy/中止判定不受分身影响，分身之间也互不阻塞。
  const key = sessionLaneKey({ roomId, botId, cloneId, modelOverride });
  const managedTaskRun = managedContext?.taskRunId ?? null;
  runner.dispatching.add(key);
  if (managedTaskRun) {
    const entry = runner.sessions.get(key);
    runner.managedInflight.set(managedTaskRun, {
      key, botId, roomId, session: entry?.session ?? null, attemptId: managedContext?.attemptId ?? null,
    });
  }
  try {
    const res = await runner.run(roomId, botId, attachmentContext ? attachmentContext + '\n\n' + composed : composed, {
      groupTurn: true,
      groupPeerTurn: Boolean(groupPeerTurn || openerBotId),
      retryManaged: true,
      taskRunId: newId('run_'),
      attemptIndex: 1,
      attachments,
      managedContext,
      human: !openerBotId,
      cloneId,
      modelOverride,
      workDir,
    });
    // ★ 只有主泳道、且提示真的送达会话才推进：分身 / 备用模型 / worktree 跑的是内存会话，
    //   主会话没见过这些记录；没送达（会话忙、配置切换中）更不能推。以前这里从不推进，
    //   同一段记录每次受管尝试都整段重发（实测一个负责人会话里同一段 8k 记录重发了 48 次）。
    if (res?.delivered === true && !cloneId && !modelOverride && !workDir) {
      advanceCursorTo(runner.store, roomId, botId, seenAtStart);
    }
    return res;
  } catch (err) {
    log('【' + room.name + '】受管单次执行异常：', err?.message || err);
    return {
      ok: false,
      code: 'MANAGED_EXECUTION_FAILED',
      error: err?.message || String(err),
      reason: '执行失败：' + String(err?.message ?? err).slice(0, 200),
      stop: STOP.failed,
    };
  } finally {
    runner.dispatching.delete(key);
    if (managedTaskRun) runner.managedInflight.delete(managedTaskRun);
  }
}

/**
 * 把游标推进到 messageId —— 只进不退：游标已经在它或它之后（例如执行期间一轮普通群聊
 * 结束时把旁观者推到了最后），就不回拉，否则会把已读的消息再读一遍。
 */
export function advanceCursorTo(store, roomId, botId, messageId) {
  if (!messageId) return false;
  const current = store.seenCursor(roomId, botId);
  if (current === messageId) return false;
  if (current && !isStrictlyAfter(roomId, current, messageId, store)) return false;
  store.setCursor(roomId, botId, messageId);
  return true;
}
