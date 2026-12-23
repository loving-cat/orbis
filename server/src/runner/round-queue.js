/**
 * 群轮的房间级串行：锁、等待队列、排空、打断。
 *
 * 这里只决定「什么时候起下一轮」，一轮怎么跑在编排器里，都经由 `runner.runRound` 触发：
 *   · `roundLocks` 是房间唯一的锁；
 *   · `roundQueue` 放打断之后马上要接上的那一条；`pendingGroupDispatches` 放排着等锁的几条。
 */
import { log } from '../util.js';
import { cancelGroupRetries } from './group-retry.js';
import { baseBotIdOfKey } from './session-lanes.js';
import { settleStoppedBubbles } from './stream-bubbles.js';

export async function dispatchGroupRound(
  runner,
  roomId,
  text,
  files,
  { fromUpstreamRetry = false } = {},
) {
  const roomName = runner.store.getRoom(roomId)?.name ?? roomId;
  // 来了新消息（或本函数自己就是续派）：先把旧的挂起续派撤掉，一轮只留一个。
  // ★ 续派自己进来时**不能清退避累计** —— 清了就等于每轮都从第一档重来，
  //   持续限流时永远走不到上限，也没有真正的退避。
  cancelGroupRetries(runner, roomId, '本轮重新开始', { resetBackoff: !fromUpstreamRetry });
  // ★ 只有「已经有 drainGroupRounds 在跑」才允许入队。
  //
  //   以前条件是 `roundLocks.has || isRoomBusy`，而 `isRoomBusy` 可能是真的忙、
  //   却没有 drain 循环在消费队列（受管 TaskRun 在跑、或上一轮 awaitPending 5s
  //   超时放锁后残留的忙会话）。那种情况下把消息塞进 `roundQueue` 再返回，
  //   等于扔进黑洞：用户 @ 完 bot 直接"断开"、连一条错误气泡都没有
  //   （Mac 实机 UX-3 根因 1）。
  if (runner.roundLocks.has(roomId)) {
    log(`【${roomName}】用户插话 → 打断进行中的一轮，按新要求重来`);
    interruptRoundForUser(runner, roomId);
    runner.roundQueue.delete(roomId);
    runner.mergeQueue.drop(roomId);
    runner.roundQueue.set(roomId, { text, files: [...files] });
    return;
  }

  // ★ 先加锁、再做任何 `await`。
  //
  //   以前是"检查忙 → await 一下 → 才加锁"：两个并发调用都能在加锁前通过上面的
  //   `roundLocks.has` 检查，各自起一轮 drain —— 双锁并发、消息互相 steer。
  runner.roundLocks.add(roomId);
  let handedOff = false;
  try {
    if (runner.isRoomBusy(roomId)) {
      // 忙，但没有 drain 循环：打断旧会话后**自己持锁起一轮**，绝不入队。
      log(`【${roomName}】房间里还有会话在忙（没有 drain 循环）→ 打断它并直接开新的一轮`);
      interruptRoundForUser(runner, roomId);
      runner.roundQueue.delete(roomId);
      runner.mergeQueue.drop(roomId);
      // 有界短轮询等旧会话真的退出（最多 1.5s，每 25ms 看一次）：
      //   只 `setTimeout(0)` 不够 —— 旧轮可能还在收尾，新轮会和它抢同一个 entry
      //   （被当成"插话"steer 进去，用户看到新消息没被单独回）。
      const deadline = Date.now() + 1500;
      while (runner.isRoomBusy(roomId) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    }
    handedOff = true;
    await drainGroupRounds(runner, roomId, { text, files });
  } finally {
    // ★ handedOff 之后锁归 drainGroupRounds 管：它可能已经把新一波接力加锁了，
    //   外层再 delete 一次会把那一波刚上的锁反手删掉（并发缝隙）。
    if (!handedOff) runner.roundLocks.delete(roomId);
  }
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

  settleStoppedBubbles(runner, roomId, botIds);
  for (const id of botIds) {
    runner.bus.emit('event', { t: 'typing', roomId, botId: id, active: false });
  }

  if (n) log(`已打断 ${n} 个正在跑的会话（用户插话，旧轮作废）`);
}
