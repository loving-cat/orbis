/**
 * 群聊「派活接力」的公共编排逻辑（不含单轮执行本身）。
 *
 * 为什么单独一个文件：`pi-runner.js`（行预算 850）和 `runner/group-orchestrator.js`
 * （1350）都已经贴着上限。这一波加固要新加四类逻辑 —— 波次复盘、房间级串行锁、
 * 升级/审批恢复后的 @ 接力、以及从编排器搬出来的 drain / 私聊回执 —— 全部放这里，
 * 编排器只留调用点。
 *
 * 约定：
 *   · 这里**不实现**一轮群聊怎么跑，只决定「什么时候再起一轮」；
 *   · 所有真正执行都经由 `runner.runRound` / `runner.run`，保持测试桩可拦截；
 *   · 房间级串行：`roundLocks` 是唯一锁，`pendingGroupDispatches` 是这条锁的等待队列。
 */
import { planClosing, leftBehind } from '../group-round.js';
import { parseMentions } from '../mentions.js';
import { departmentOf, isStrictlyAfter, lastDoneIdOf } from '../group-prompt.js';
import { shouldRunLeadFollowUp } from '../group-mode.js';
import { mirrorProgress, MIRROR_SKIPPED_NO_DM } from '../dm.js';
import { log } from '../util.js';
import {
  decide as decidePoint, interpretShouldReply, shouldAskShouldReply, shouldUseJev,
} from '../decision-router.js';
import { cancelGroupRetries } from './group-retry.js';
import { baseBotIdOfKey } from './session-lanes.js';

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

/**
 * 房间级串行执行一轮群聊。
 *
 * 已在跑 → 排进 `pendingGroupDispatches`（**不覆盖**用户插话用的 `roundQueue`）；
 * 空闲 → 立刻加锁并**同步**发起 `runner.runRound`（进度流测试在返回前就能拿到 opener）。
 */
export function dispatchLockedGroupRound(runner, roomId, opts = {}) {
  if (!runner.pendingGroupDispatches) runner.pendingGroupDispatches = new Map();
  if (runner.roundLocks?.has(roomId)) {
    const list = runner.pendingGroupDispatches.get(roomId) ?? [];
    list.push(opts);
    runner.pendingGroupDispatches.set(roomId, list);
    log(`群轮进行中：这一波接力排进队列（第 ${list.length} 个）`);
    return { ok: true, queued: true };
  }
  return startLockedRound(runner, roomId, opts);
}

function startLockedRound(runner, roomId, opts) {
  runner.roundLocks.add(roomId);
  let promise;
  try {
    // ★ 同步调用：不能 await 之后再锁（两个并发调用会各起一轮）
    promise = Promise.resolve(runner.runRound(roomId, opts));
  } catch (err) {
    promise = Promise.reject(err);
  }
  promise
    .catch((err) => log('runRound 异常：', err?.stack || err))
    .finally(() => {
      // ★ 用户插话优先：roundQueue 里有新消息就**保持持锁**交给 drainGroupRounds，
      //   由它自己的 finally 放锁并继续排空 —— 中间不放锁，杜绝并发缝隙。
      const userNext = runner.roundQueue?.get(roomId) ?? null;
      if (userNext) {
        runner.roundQueue.delete(roomId);
        drainGroupRounds(runner, roomId, userNext).catch((err) =>
          log('drainGroupRounds 异常：', err?.stack || err),
        );
        return;
      }
      runner.roundLocks.delete(roomId);
      drainNextGroupDispatch(runner, roomId);
    });
  return { ok: true, queued: false };
}

/** 释放锁之后把排队的那一波接力起来（没有积压就直接返回）。 */
export function drainNextGroupDispatch(runner, roomId) {
  const list = runner.pendingGroupDispatches?.get(roomId);
  if (!list?.length) {
    runner.pendingGroupDispatches?.delete(roomId);
    return false;
  }
  const next = list.shift();
  if (!list.length) runner.pendingGroupDispatches.delete(roomId);
  startLockedRound(runner, roomId, next);
  return true;
}

/** 用户插话 / 终止时把排队的接力清掉（用户消息优先）。 */
export function clearPendingGroupDispatches(runner, roomId) {
  runner.pendingGroupDispatches?.delete(roomId);
}

/**
 * 用户消息轮次的串行 drain（从 group-orchestrator 搬过来的实现）。
 *
 * `runner.roundQueue` 只存「用户插话的那一条」，drain 完释放 `roundLocks`，
 * 然后继续排空接力队列。
 */
export async function drainGroupRounds(runner, roomId, first) {
  let next = first;
  try {
    while (next) {
      try {
        const { promptText } = await runner.buildInput(next.text, next.files, roomId);
        await runner.runRound(roomId, {
          openerText: next.text,
          attachmentContext: promptText,
          attachments: next.files,
        });
      } catch (err) {
        log('runRound 异常：', err?.stack || err);
      }
      next = runner.roundQueue.get(roomId) ?? null;
      if (next) runner.roundQueue.delete(roomId);
    }
  } finally {
    runner.roundLocks.delete(roomId);
    drainNextGroupDispatch(runner, roomId);
  }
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

/**
 * 用户在群里插话：代数 +1，打断本轮在跑会话，当场把正在写消息标成 aborted。
 *
 * 搬到这里（编排器行预算贴着上限），语义与调用方完全不变：
 * `group-orchestrator` 仍原样导出它，外层与测试的导入路径不用改。
 */
export function interruptRoundForUser(runner, roomId) {
  runner.roundEpochs.set(roomId, (runner.roundEpochs.get(roomId) ?? 0) + 1);
  // 用户插话 = 旧要求作废：挂着的上游续派必须跟着取消，否则会发「幽灵续派」
  cancelGroupRetries(runner, roomId, '用户插话');
  // 排队的群轮接力也一起清掉：它们属于旧要求，插话后继续派就是幽灵派发
  clearPendingGroupDispatches(runner, roomId);

  let n = 0;
  const botIds = [];
  for (const [key, entry] of runner.sessions) {
    if (!key.startsWith(`${roomId}:`)) continue;
    if (!entry.session || !entry.busy) continue;
    // ★ 分身/临时模型的键带 `#clone_…` / `#fb` 后缀：直接用会得到不存在的 authorId
    const botId = baseBotIdOfKey(roomId, key);
    botIds.push(botId);
    if (entry.compactingOnly) {
      entry.turnController?.abort();
      n++;
      continue;
    }
    try {
      entry.turnController?.abort();
      entry.session.abort?.().catch(() => {});
      n++;
    } catch {}
  }

  if (botIds.length) {
    for (const msg of runner.store.listMessages(roomId, { limit: 200 })) {
      if (msg.status !== 'streaming') continue;
      if (!botIds.includes(msg.authorId)) continue;
      const steps = (msg.steps ?? []).map((s) =>
        s?.status === 'running' ? { ...s, status: 'error', error: '已终止' } : s,
      );
      // ★ 已经吐出来的正文不许跟着气泡一起消失（真机：用户插话后整条回复当场不见）。
      //   从会话拿 liveDraft：pushDelta 有 80ms 节流，最后几个字可能还没落库。
      // ★ 分身并发按 liveMsgId 精确匹配，绝不借用兄弟分身的 liveDraft（缺 liveMsgId 且仅一条会话时才兜底兼容旧单测）。
      const botLanes = [...runner.sessions].filter(([key]) =>
        key.startsWith(`${roomId}:`) && baseBotIdOfKey(roomId, key) === msg.authorId);
      const lane = botLanes.find(([, e]) => e?.liveMsgId === msg.id)?.[1]
        ?? (botLanes.length === 1 && !botLanes[0][1]?.liveMsgId ? botLanes[0][1] : null);
      const draft = typeof lane?.liveDraft === 'function' ? lane.liveDraft() : '';
      const savedText = String(draft || msg.text || '').trim();
      // ★ doneAt 必须回填成这条气泡自己的 createdAt：
      //   默认 doneAt=now() 会让「开跑很早、被打断时已是 now」的保留气泡看起来是
      //   刚说完的 → 用户在别的设备上看到红点，点进去却没有新内容（假未读）。
      //   用 createdAt 保证它的完成时刻不晚于用户刚发的插话消息。
      runner.store.updateMessage(roomId, msg.id, savedText
        ? { text: savedText, status: 'done', error: null, steps, doneAt: msg.createdAt, meta: { ...(msg.meta ?? {}), interrupted: true } }
        : { status: 'aborted', error: '已按你的要求终止', steps }, { silent: false });
    }
    for (const id of botIds) {
      runner.bus.emit('event', { t: 'typing', roomId, botId: id, active: false });
    }
  }

  if (n) log(`已打断 ${n} 个正在跑的会话（用户插话，旧轮作废）`);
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
      recent: runner.store.listMessages(roomId, { limit: 8 })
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
