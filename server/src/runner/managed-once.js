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
import { composeGroupPrompt, departmentOf, transcriptFor } from '../group-prompt.js';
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
  const prompt = composeGroupPrompt(room, bot, fresh, {
    isLead: botId === (dept.leadId ?? null),
    managed: true,
    reason: kickoff ? '部门刚成立，先由你安排' : openerBotId ? openerName + ' 叫了你' : '用户发了新消息',
    members: dept.members,
    leadId: dept.leadId,
    order: { index: 1 },
  });

  const taskPrompt = typeof openerText === 'string' && openerText.trim() ? openerText.trim() : '';
  const composed = [taskPrompt, prompt].filter(Boolean).join('\n\n');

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
