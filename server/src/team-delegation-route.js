/**
 * 团队成员派活路由与校验（从 `tools.js` 拆出：共享校验 + 主控汇总登记 + 团队群直达）。
 *
 * 背景：mainbot（在主控私聊里）用 `message_bot` / `dispatch_bot` 给属于某个团队群的成员派活时，
 * 改成在对应团队群里发一条 `@成员` 消息推进：用户看得见谁领了什么活，同步调用也不再把主会话卡死，
 * 同时并入主控统一汇总。`reply_bot` 只问一句、不开工，照旧私信（那条记录标 progress，不挂红点）。
 *
 * 与 `dispatch_to_department` 守同一组规矩：接单理解轮不起群轮（报错里给出能走的路），
 * 主控在受管执行里也不起无任务的旧群轮（调用方照旧私信）。
 */
import { log, newId } from './util.js';

function escapeRe(s) {
  return String(s ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 当前调用是不是「主控在自己的主私聊里」。 */
export function isChiefInMainDm({ store, roomId, botId } = {}) {
  try {
    const chief = store?.mainBot?.();
    if (!chief || botId !== chief.id) return false;
    const dm = store?.ensureDm?.(chief.id);
    return Boolean(dm?.id) && roomId === dm.id;
  } catch {
    return false;
  }
}

/** 校验 `message_bot` / `dispatch_bot` 目标合法性、任务长度与同部门禁用规则。 */
export function validateDelegationTarget({ store, roomId, botId, targetId, task, maxTaskChars = 4000 }) {
  const target = store.getBot(targetId);
  if (!target) return { error: `找不到 bot ${targetId}` };
  if (target.id === botId) return { error: '不能给自己发私信' };
  const here = roomId ? store.getRoom(roomId) : null;
  if (here?.kind === 'group' && (here.botIds ?? []).includes(target.id)) {
    return {
      error:
        `${target.name} 就在这个部门里：直接在群里写「@${target.name}」把活派给它，` +
        '用户要看得见谁领了什么活。跨部门派活请找别的部门的人。',
    };
  }
  if (task.length > maxTaskChars) {
    return {
      error:
        `任务描述太长（${task.length} 字，上限 ${maxTaskChars} 字）。` +
        '请压成一份自包含的工作说明书：做什么、要交回什么、有哪些约束。' +
        '不要靠截断 —— 分两次派也行。',
    };
  }
  const dm = store.ensureDm(target.id);
  if (!dm) return { error: '开不了私信会话' };
  return { target, dm };
}

/**
 * 若发起方是主控 DM、且目标 bot 属于某个团队群（优先选有未终态受管任务的团队群），
 * 返回该群；否则返回 null，按常规私信路径执行。
 */
export function findTargetTeamGroup({ store, callerRoomId, targetBotId, isChiefInMainDm = false } = {}) {
  if (!isChiefInMainDm || !store || !targetBotId) return null;
  const target = store.getBot?.(targetBotId);
  if (!target || target.role === 'main') return null;
  const rawRooms = typeof store.listRooms === 'function'
    ? store.listRooms()
    : Object.values(store.state?.rooms ?? {});
  const groups = (Array.isArray(rawRooms) ? rawRooms : []).filter(
    (r) => r && r.kind === 'group' && !r.hidden && r.id !== callerRoomId
      && Array.isArray(r.botIds) && r.botIds.includes(targetBotId),
  );
  if (!groups.length) return null;

  const byId = new Map(groups.map((g) => [g.id, g]));
  try {
    const scan = store.taskRuns?.listAll?.();
    const runs = Array.isArray(scan) ? scan : (scan?.taskRuns ?? []);
    let bestGroup = null;
    let bestAt = -1;
    for (const run of runs) {
      if (!run || run.state === 'completed' || run.state === 'cancelled') continue;
      const deptId = run.owner?.departmentId ?? null;
      const grp = deptId ? byId.get(deptId) : null;
      if (!grp) continue;
      const updated = Number(run.updatedAt) || Number(run.createdAt) || 0;
      if (updated >= bestAt) { bestAt = updated; bestGroup = grp; }
    }
    if (bestGroup) return bestGroup;
  } catch {}

  groups.sort((a, b) =>
    (Number(b.lastMessageAt) || Number(b.createdAt) || 0) - (Number(a.lastMessageAt) || Number(a.createdAt) || 0));
  return groups[0];
}

/** 为发往团队群的正文补齐 `@成员名` 前缀，避免重复叠加。 */
export function formatGroupMentionText(targetName, text) {
  const name = String(targetName ?? '').trim();
  const clean = String(text ?? '').trim();
  if (!name) return clean;
  if (!clean) return `@${name}`;
  const already = new RegExp(`^@${escapeRe(name)}(?:\\s|[，,:：]|$)`);
  return already.test(clean) ? clean : `@${name} ${clean}`;
}

/** 主控在自己私聊里向团队群派活时登记汇总批次，返回 `{ summary, summaryTarget }`。 */
export function registerChiefGroupSummaryTarget({
  store, runner, roomId, botId, group, taskTitle, isChiefInMainDm = false,
} = {}) {
  if (!isChiefInMainDm || !group?.id || typeof store?.ensureChiefSummaryBatch !== 'function') {
    return { summary: null, summaryTarget: null };
  }
  try {
    const turnKey = runner?.currentTurnKey?.(roomId, botId) || `room:${roomId}:${group.id}`;
    const targetKey = `group:${group.id}:${newId('dsp_')}`;
    const summaryTarget = {
      key: targetKey,
      departmentId: group.id,
      departmentName: group.name,
      kind: 'group',
      status: 'running',
    };
    const reg = store.ensureChiefSummaryBatch({
      turnKey,
      originRoomId: roomId,
      taskTitle,
      target: summaryTarget,
    });
    const summary = reg?.batch ? { batchId: reg.batch.id, targetKey } : null;
    return { summary, summaryTarget };
  } catch (err) {
    log('登记主控汇总失败（不影响派活）：', err?.message || err);
    return { summary: null, summaryTarget: null };
  }
}

/** 派发失败时回收已登记的 `running` 汇总目标，防止批次卡死。 */
export function failChiefGroupSummaryTarget({ store, summary, summaryTarget, error = '下达失败' } = {}) {
  if (!summary?.batchId || !summaryTarget) return;
  try {
    store.noteChiefSummaryTarget(
      summary.batchId,
      { ...summaryTarget, status: 'failed', error: String(error || '下达失败') },
      { mainBusy: false },
    );
  } catch (err) {
    log('回收失败的汇总结算项失败：', err?.message || err);
  }
}

/** 把主控对团队成员的私信/派活直接投递到团队群并 `@成员`。 */
export async function redirectToTeamGroup({
  store, runner, roomId, botId, target, teamGroup, text,
  isChiefInMainDm = false, isSummaryTurn = false, summaryTurnBlockMessage = '',
} = {}) {
  if (isSummaryTurn) {
    return { error: summaryTurnBlockMessage || '汇总交卷轮不允许再派活。' };
  }
  // ★ 接单理解轮：和 dispatch_to_department 一样不起旧群轮（会和随后的受管执行抢同一个会话）。
  //   用户在主私聊里发的每句话都是理解轮 —— 只说「不行」主控就无路可走，所以把能走的路写全。
  if (typeof runner?.currentRequestScope === 'function' && runner.currentRequestScope(roomId, botId)) {
    return {
      error:
        `「${target?.name ?? '对方'}」是团队「${teamGroup?.name ?? ''}」的成员，本轮是接单理解轮：不私信团队成员，也不直接起群轮。` +
        `看团队进度用 read_department（groupId=${teamGroup?.id ?? ''}）；` +
        `要团队接着干，用 accept_task（routing.type=existing，departmentId=${teamGroup?.id ?? ''}）；` +
        '只想问它一句，用 reply_bot。',
    };
  }
  const body = formatGroupMentionText(target?.name, text);
  const { summary, summaryTarget } = registerChiefGroupSummaryTarget({
    store, runner, roomId, botId, group: teamGroup, taskTitle: text, isChiefInMainDm,
  });
  const res = await runner.dispatchToGroup({
    roomId: teamGroup.id,
    text: body,
    fromBotId: botId,
    summary,
  });
  if (!res?.ok) {
    failChiefGroupSummaryTarget({ store, summary, summaryTarget, error: res?.error ?? '团队群派发失败' });
    return { error: res?.error ?? '团队群派发失败' };
  }
  return {
    ok: true,
    roomId: teamGroup.id,
    messageId: res.messageId ?? null,
    summaryBatchId: summary?.batchId ?? null,
  };
}
