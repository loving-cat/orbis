/**
 * 群聊「派活接力」的公共编排逻辑（不含单轮执行本身）。
 *
 * 为什么单独一个文件：`pi-runner.js`（行预算 850）和 `runner/group-orchestrator.js`
 * （1350）都已经贴着上限。波次复盘、升级/审批恢复后的 @ 接力、私聊回执这些放这里，
 * 编排器只留调用点。房间级串行（锁、排队、打断）在 `round-queue.js`。
 *
 * 约定：
 *   · 这里**不实现**一轮群聊怎么跑，只决定「什么时候再起一轮」；
 *   · 所有真正执行都经由 `runner.runRound` / `runner.run`，保持测试桩可拦截。
 */
import { planClosing, leftBehind } from '../group-round.js';
import { parseMentions } from '../mentions.js';
import { departmentOf, isStrictlyAfter, lastDoneIdOf } from '../group-prompt.js';
import { shouldRunLeadFollowUp } from '../group-mode.js';
import { mirrorProgress, MIRROR_SKIPPED_NO_DM } from '../dm.js';
import { sinceNewSession } from '../message-history.js';
import { log } from '../util.js';
import {
  decide as decidePoint, interpretShouldReply, shouldAskShouldReply, shouldUseJev,
} from '../decision-router.js';
import { dispatchLockedGroupRound } from './round-queue.js';

/**
 * 波次复盘：成员都交回这一波结果后，负责人还能不能再被叫一轮去派下一波。
 *
 * ★ 为什么不能直接走 closing（禁 @ 的收尾轮）：closing 轮里负责人被要求
 *   「不要再 @ 任何人」，于是第一波结束后流程必然收口 —— 需要三波才能做完的
 *   任务永远做不完。这里在收尾**之前**先给它一次「还能派就派」的机会，
 *   不 @ 任何人时 memberSpokeAfterLead 变 false，本轮自然结束（不多跑模型）。
 *
 * 纯判定：不管 aborting/stale（那两条由调用方在循环里判），也不算时间。
 */
export function planWaveLeadReentry({
  leadId,
  leadSpokeThisRound = false,
  memberSpokeAfterLead = false,
  runs = 0,
  maxRuns = 0,
  leadUsed = 0,
  leadTurns = 0,
}) {
  if (!leadId) return false;
  if (maxRuns > 0 && runs >= maxRuns) return false;
  if (leadTurns > 0 && leadUsed >= leadTurns) return false;
  return planClosing({ leadSpokeThisRound, memberSpokeAfterLead }).needed === true;
}

/**
 * 需要的话把「波次复盘」条目排进队列（编排器只留一行调用）。
 *
 * @returns {boolean} 是否真的排入了
 */
export function queueWaveReviewItem({
  runner, roomId, queue, leadId, runs, limits, used, roundStartMsgId, participants,
  broadcastOpening = false,
  leadDelegated = false,
}) {
  const leadDone = lastDoneIdOf(roomId, [leadId], runner.store);
  const leadSpokeThisRound = isStrictlyAfter(roomId, roundStartMsgId, leadDone, runner.store);
  const memberSpokeAfterLead = isStrictlyAfter(
    roomId, leadDone, lastDoneIdOf(roomId, participants, runner.store), runner.store,
  );
  // ★ 全员广播首波、负责人又没派活 → 不需要它出来做"波次复盘"（闲聊不该变汇报）
  if (!shouldRunLeadFollowUp({ broadcastOpening, leadDelegated, leadSpokeThisRound, memberSpokeAfterLead }).needed) {
    return false;
  }
  const ok = planWaveLeadReentry({
    leadId, runs, maxRuns: limits.maxRuns,
    leadUsed: used.get(leadId) ?? 0, leadTurns: limits.leadTurns,
    leadSpokeThisRound, memberSpokeAfterLead,
  });
  if (!ok) return false;
  queue.push({
    botId: leadId,
    fromId: null,
    fromName: '系统',
    fromText: '',
    sourceMessageId: null,
    waveReview: true,
    reason:
      '成员已交回这一波结果：核对整个目标里是否还有未覆盖的模块或未完成的步骤 —— 还有就立刻 @ 对应成员继续派下一波（不要停在阶段汇报）；只有全部无需授权的工作都已完成时，才给用户最终结论且不再 @ 任何人',
  });
  return true;
}

/** 记下「这个会话当前属于哪个群轮 epoch」（首跑前 session 可能还不存在）。 */
export function markGroupEpoch(runner, key, epoch) {
  if (!runner.activeGroupEpochs) runner.activeGroupEpochs = new Map();
  runner.activeGroupEpochs.set(key, epoch);
  const entry = runner.sessions.get(key);
  if (entry) entry.groupRoundEpoch = epoch;
}

/** 这一轮结束：只清掉**自己那个** epoch，别误删后来者的标记。 */
export function clearGroupEpoch(runner, key, epoch) {
  if (runner.activeGroupEpochs?.get(key) === epoch) runner.activeGroupEpochs.delete(key);
  const entry = runner.sessions.get(key);
  if (entry?.groupRoundEpoch === epoch) entry.groupRoundEpoch = null;
}

/**
 * 这个忙会话是不是**已作废旧轮**留下的？
 *
 * ★ 为什么要 Map + entry 双读：首跑时 entry 还不存在（runner.run 内部才建），
 *   只读 entry 会把「同一个 epoch 刚起的一轮」误判成旧轮；而单测里又会直接
 *    mock entry.groupRoundEpoch —— 两个来源都认，`null` 一律当「没记过」保持旧语义。
 */
export function isStaleGroupSession(runner, key, entry, epoch) {
  // 已经被叫停、正在退出的也一样：受管执行不记代数，只能看它自己的中止信号
  if (entry?.turnController?.signal?.aborted) return true;
  const recorded = runner.activeGroupEpochs?.get(key) ?? entry?.groupRoundEpoch ?? null;
  return recorded != null && recorded !== epoch;
}

/**
 * 本轮因上限/终止停下时的群内留痕：绝不静默丢掉刚 @ 出来的成员。
 *
 * @param {{runner:object, roomId:string, roomName:string, why:string, queue:Array, voided:boolean}} p
 */
export function notifyRoundCapStop({ runner, roomId, roomName, why, queue, voided }) {
  if (!queue.length) return;
  const nameOf = (id) => runner.store.getBot(id)?.name ?? id;
  const left = leftBehind(queue, nameOf).join('、');
  log(
    voided
      ? `【${roomName}】⏹ ${why}，剩下的 ${queue.length} 个人不再派`
      : `【${roomName}】⚠️ ${why}，还有 ${queue.length} 个人没轮到：${left}`,
  );
  if (voided) return;
  const pendingWork = queue.some((q) => Number(q.continuation) > 0);
  runner.store.appendMessage({
    roomId,
    authorType: 'system',
    authorName: '调度提示',
    status: 'done',
    meta: { via: 'round_cap_stop' },
    text: pendingWork
      ? `${why}，${left} 还没完全收尾。回一句「继续」可接着做，或在「部门预算」里调高单次消息运行上限。`
      : `${why}，还有 ${left} 这一波被 @ 出来的活没轮到派发。回一句「继续」可接着做，或在「部门预算」里调高单次消息运行上限。`,
  });
}

/** 部门回执同步到负责人私聊（搬自编排器，逻辑未变）。 */
export function mirrorGroupProgress(runner, progress) {
  try {
    const result = mirrorProgress({ store: runner.store, ...progress });
    if (result === MIRROR_SKIPPED_NO_DM) {
      log(
        `私聊回执跳过：${progress.bot?.name ?? '某个 bot'} 还没和用户开过私聊 — ` +
          '在侧边栏点开它一次，之后的部门回执才会同步到这里',
      );
    }
  } catch (err) {
    log('私聊进度回执失败：', err?.message || err);
  }
}

/**
 * 群聊里 @ 了同事 → 把这波 @ 作为新群轮接力派发（绝不吞掉）。
 *
 * @returns {boolean} 是否真的派了
 */
export function continueGroupMentions(runner, { roomId, botId, res }) {
  if (!res?.ok) return false;
  const room = runner.store.getRoom(roomId);
  if (!room || room.kind !== 'group') return false;
  const bot = runner.store.getBot(botId);
  const text = String(res.text ?? '');
  if (!bot || !text.trim()) return false;
  const { members } = departmentOf(room, runner.store);
  const { all, found } = parseMentions(text, members, { selfId: botId });
  if (!all && found.length === 0) return false;
  dispatchLockedGroupRound(runner, roomId, {
    openerText: text,
    openerBotId: botId,
    openerMessageId: res.messageId ?? null,
    openerName: bot.name,
  });
  log(`【${room.name}】${bot.name} 的 @ 已接力派发（${all ? '全体' : `${found.length} 位同事`}）`);
  return true;
}

/**
 * 失败升级 / 审批恢复用：群聊带 `groupTurn: true` 跑这一个人，
 * 跑完把它正文里的 @ 接力派出去；私聊保持原样。
 */
export async function runGroupEscalation(runner, roomId, botId, text, opts = {}) {
  const room = runner.store.getRoom(roomId);
  if (room?.kind !== 'group') return runner.run(roomId, botId, text, opts);
  const res = await runner.run(roomId, botId, text, { ...opts, groupTurn: true });
  try {
    continueGroupMentions(runner, { roomId, botId, res });
  } catch (err) {
    log('接力解析 @ 失败：', err?.message || err);
  }
  return res;
}

/** 审批恢复（`pi-runner.resumeAfterApproval` 的实现体，委派到这里省行数）。 */
export async function resumeApprovalInRunner(runner, approval) {
  const bot = runner.store.getBot(approval.botId);
  if (!bot) return { ok: false, error: 'bot 不存在' };
  const prompt =
    `用户已经批准了这次操作：${approval.tool} ${approval.summary}\n` +
    '请继续把刚才没做完的事做完（同样的事情直接执行，不用再问）。';
  runner.store.appendMessage({
    roomId: approval.roomId,
    authorType: 'system',
    authorName: '审批',
    text: `已批准：${approval.summary}`,
    status: 'done',
    meta: { approvalId: approval.id, decision: 'approved' },
  });
  return runGroupEscalation(runner, approval.roomId, approval.botId, prompt, {
    skipUserMessage: true,
    meta: { approvalResume: approval.id },
  });
}

/**
 * 「本轮预算用完」的调度提示文案（搬自编排器，纯字符串，无 IO）。
 *
 * ★ 两种情形必须分开说（真机现场）：
 *   · 自动续段撞上限：连跑 15 段全是静默中间态、气泡全被删掉，第 16 段弹一句
 *     「本轮已发言 15 次（上限 15 次），这条 @ 没有派发」—— 用户根本没发过 @，
 *     卡片也没有时间，看起来就像「新消息没重置预算」。所以续段要说清
 *     「连续自动续跑了 N 段」，并给两条出路（发新消息重置 / 调高部门预算）。
 *   · 用户真的 @ 了、或轮次里被点名但预算已满：才说「这条 @ 没有派发」。
 *
 * @param {{botName?:string, done?:number, budget?:number, isUser?:boolean, isContinuation?:boolean}} p
 * @returns {string} 落进群里的系统提示正文
 */
export function formatTurnBudgetSkipNotice({ botName, done, budget, isUser = false, isContinuation = false }) {
  const name = String(botName ?? '这个成员');
  const used = Number.isFinite(Number(done)) ? Math.max(0, Math.floor(Number(done))) : 0;
  const cap = Number.isFinite(Number(budget)) ? Math.max(0, Math.floor(Number(budget))) : 0;
  const tail = '发一条新消息可重置本轮预算，或在「部门预算」里调高每轮发言次数。';
  if (isContinuation) {
    return `${name} 本轮已连续自动续跑 ${used} 段（上限 ${cap} 段），先停在这里。`
      + `发一条新消息（如「继续」）可重置本轮预算接着做，或在「部门预算」里调高每轮发言次数。`;
  }
  return isUser
    ? `${name} 本轮已发言 ${used} 次（上限 ${cap} 次），这次没有派发。${tail}`
    : `${name} 本轮已发言 ${used} 次（上限 ${cap} 次），这条 @ 没有派发。${tail}`;
}

export async function awaitPendingGroupSettles(pending, stale, { graceMs = 5000, pollMs = 100 } = {}) {
  if (!pending.length) return;
  let settled = false;
  const all = Promise.allSettled(pending).then(() => {
    settled = true;
  });
  const watch = (async () => {
    while (!settled) {
      if (stale()) return true;
      await new Promise((r) => setTimeout(r, pollMs));
    }
    return false;
  })();
  const wentStale = await Promise.race([watch, all.then(() => false)]);
  if (!wentStale || settled) return;
  await Promise.race([all, new Promise((r) => setTimeout(r, graceMs))]);
  if (!settled) {
    log(`用户已插话/终止：旧轮还有 ${pending.length} 个会话没退出，先释放房间锁`);
  }
}

export function shouldBotReplySync(runner, { room, roomId, item, bot, isOpening = false }) {
  if (runner.aborting.has(roomId)) return false;
  // 波次复盘：成员刚交回结果，负责人必须说话（不走 Jev 过滤）
  if (Boolean(item?.waveReview)) return true;
  // 续段：它上一段自己说了还没做完，不需要再判「该不该发言」
  if (Boolean(item?.fromId) || isOpening || Number(item?.continuation) > 0) return true;

  const settings = (() => {
    try { return runner.store.decisionRoute(); } catch { return {}; }
  })();
  const gate = shouldUseJev('should-reply', settings);
  const throttleKey = `${roomId}:${bot.id}:${item?.sourceMessageId ?? ''}`;

  const { ask, why } = shouldAskShouldReply({
    addressed: false,
    enabled: gate.use,
    alreadyAsked: runner.shouldReplyAsked.has(throttleKey),
  });
  if (!ask) {
    const cached = runner.shouldReplyAsked.get(throttleKey);
    if (cached === false) {
      log(`【${room.name}】${bot.name} 不发言：${why}`);
      return false;
    }
    return true;
  }
  return null;
}

function rememberShouldReply(runner, key, value) {
  if (runner.shouldReplyAsked.size > 500) {
    const keys = [...runner.shouldReplyAsked.keys()].slice(0, 250);
    for (const k of keys) runner.shouldReplyAsked.delete(k);
  }
  runner.shouldReplyAsked.set(key, value);
}

export async function askShouldReply(runner, { room, roomId, item, bot }) {
  const throttleKey = `${roomId}:${bot.id}:${item?.sourceMessageId ?? ''}`;
  const settings = (() => {
    try { return runner.store.decisionRoute(); } catch { return {}; }
  })();

  let decision;
  try {
    decision = await decidePoint('should-reply', {
      message: String(item?.fromText || item?.reason || '').slice(0, 2000),
      recent: sinceNewSession(runner.store.listMessages(roomId, { limit: 8 }))
        .filter((m) => m.authorType !== 'system')
        .map((m) => `${m.authorName || '用户'}：${String(m.text ?? '').slice(0, 300)}`),
      botName: bot.name,
    }, settings, { timeoutMs: 4000 });
  } catch (err) {
    log(`【${room.name}】${bot.name} 的 should-reply 判断抛错：`, err?.message || err);
    rememberShouldReply(runner, throttleKey, false);
    return false;
  }

  const { run, why: verdict } = interpretShouldReply(decision);
  rememberShouldReply(runner, throttleKey, run);
  log(`【${room.name}】${bot.name} should-reply=${run}：${verdict}`);
  return run;
}
