/**
 * 群轮的房间级串行：锁、等待队列、排空、打断。
 *
 * 这里只决定「什么时候起下一轮」，一轮怎么跑在编排器里，都经由 `runner.runRound` 触发：
 *   · `roundLocks` 是房间唯一的锁；
 *   · `roundQueue` 放打断之后马上要接上的那一条；`pendingGroupDispatches` 放排着等锁的几条，
 *     其中带 `waits` 的是用户的新要求：不打断别人，等手上的做完再开始。
 */
import { planOpeningWave } from '../group-prompt.js';
import { log } from '../util.js';
import { cancelGroupRetries } from './group-retry.js';
import { sessionKey } from './runner-utils.js';
import { baseBotIdOfKey } from './session-lanes.js';
import { settleStoppedBubbles } from './stream-bubbles.js';

/** 这个房间里手上有活的成员名字（压缩、正在退出的不算），没有就是空串。 */
export function busyNames(runner, roomId) {
  const names = new Set();
  for (const [key, entry] of runner.sessions) {
    if (!key.startsWith(`${roomId}:`) || !entry.busy || entry.compactingOnly || entry.turnController?.signal?.aborted) continue;
    names.add(runner.store.getBot(baseBotIdOfKey(roomId, key))?.name ?? '有成员');
  }
  return [...names].join('、');
}

/** 按收到消息时的成员 ID 排队，改名后不能把旧名字当成没点名，转给别人。 */
function openingFor(runner, roomId, text) {
  const room = runner.store.getRoom(roomId);
  return room ? planOpeningWave(room, { text, store: runner.store }) : null;
}

/** 多人点名也只能从独立的新一轮开始。压缩中的会话由轮次自己等。 */
function targetsBusy(runner, roomId, opening) {
  return opening?.speakers.some((id) => runner.isBusy(roomId, id)
    && !runner.sessions.get(sessionKey(roomId, id))?.compactingOnly);
}

/** 用户的哪几条要求还排着。 */
export function waitingRounds(runner, roomId) {
  return (runner.pendingGroupDispatches?.get(roomId) ?? []).filter((one) => one.waits && one.messageId);
}

/** 排到后面去。「排着」记在那条消息上：App 会标出来，服务端重启后也能接着排。到点续派没有对应的消息，不发回执。 */
function waitBehind(runner, roomId, item) {
  runner.pendingGroupDispatches ??= new Map();
  runner.pendingGroupDispatches.set(roomId, [...(runner.pendingGroupDispatches.get(roomId) ?? []), { ...item, waits: true }]);
  const msg = item.messageId ? runner.store.getMessage(roomId, item.messageId) : null;
  if (!msg) return;
  runner.store.updateMessage(roomId, msg.id, { meta: {
    ...(msg.meta ?? {}), queued: 'followUp', waits: 'round', queuedOpening: item.opening,
  } });
  runner.store.appendMessage({
    roomId, authorType: 'system', authorName: '投递回执', status: 'done', meta: { via: 'round_queued', messageId: msg.id },
    text: `${busyNames(runner, roomId) || '大家'}手上的活还没做完，这条排在后面，做完就接着做。想现在就换成这件，说「停下，先做这个」。`,
  });
}

/** 轮到它了，或者被撤掉了：去掉「排着」的标记，重启后不会再跑一遍。 */
function stopWaiting(runner, roomId, item) {
  const msg = item.messageId ? runner.store.getMessage(roomId, item.messageId) : null;
  if (!msg?.meta?.waits) return item;
  const { queued, waits, queuedOpening, ...meta } = msg.meta;
  runner.store.updateMessage(roomId, msg.id, { meta });
  return item;
}

/**
 * 停下之后马上要做的那件：插到所有排着的前面，旧的那几段一退出就开始。
 * 它算「手上的活」：还没开始用户又叫停，就不开始了。
 *
 * @param {{text:string, files:string[], ready?:Promise}} item ready = 叫停的账记好；之前不开始，免得新的一轮看到旧的还「正在做」
 */
export function startNext(runner, roomId, item) {
  runner.pendingGroupDispatches ??= new Map();
  runner.pendingGroupDispatches.set(roomId, [{ ...item, waits: true }, ...(runner.pendingGroupDispatches.get(roomId) ?? [])]);
  drainNextGroupDispatch(runner, roomId);
}

/** 「停下，先做这个」：把最后排着的那条拿出来马上做；没有排着的就是 null。 */
export function takeLastWaiting(runner, roomId) {
  const last = waitingRounds(runner, roomId).at(-1);
  if (!last) return null;
  runner.pendingGroupDispatches.set(roomId, runner.pendingGroupDispatches.get(roomId).filter((one) => one !== last));
  return stopWaiting(runner, roomId, last);
}

/** 服务端重启：之前排着、还没轮到的要求接着排。 */
export function restoreWaitingRounds(runner) {
  for (const room of runner.store.listRooms()) {
    if (room.kind !== 'group') continue;
    // 聊天窗口以外也可能有待办。按消息身份去重，不按正文合并两次独立发送。
    const known = new Set(waitingRounds(runner, room.id).map((one) => one.messageId));
    const items = [];
    for (const msg of runner.store.listMessages(room.id, { limit: Infinity })) {
      if (msg.authorType !== 'user' || msg.meta?.waits !== 'round' || !msg.id || known.has(msg.id)) continue;
      known.add(msg.id);
      const saved = msg.meta.queuedOpening;
      const opening = Array.isArray(saved?.speakers) && saved.speakers.every((id) => typeof id === 'string')
        ? { speakers: [...new Set(saved.speakers)], broadcast: saved.broadcast === true, directMention: saved.directMention === true }
        : openingFor(runner, room.id, msg.text);
      items.push({ waits: true, text: msg.text, files: (msg.attachments ?? []).map((one) => one.id), messageId: msg.id, opening });
    }
    if (!items.length) continue;
    (runner.pendingGroupDispatches ??= new Map()).set(room.id, [...items, ...(runner.pendingGroupDispatches?.get(room.id) ?? [])]);
    drainNextGroupDispatch(runner, room.id);
  }
}

/**
 * 起一轮群聊。
 *
 * @param {object} [p]
 * @param {boolean} [p.patient] 不打断正在干的活，轮到了再开始。到点续派也走这条：它不是用户在叫停
 * @param {string|null} [p.messageId] 真要排队时，在这条用户消息上记「排着」并告诉用户
 */
export async function dispatchGroupRound(
  runner,
  roomId,
  text,
  files,
  { fromUpstreamRetry = false, patient = fromUpstreamRetry, messageId = null } = {},
) {
  const opening = patient ? openingFor(runner, roomId, text) : null;
  if (patient && (runner.roundLocks.has(roomId) || targetsBusy(runner, roomId, opening))) {
    waitBehind(runner, roomId, { text, files: [...files], messageId, opening });
    return;
  }
  const roomName = runner.store.getRoom(roomId)?.name ?? roomId;
  // 打断重来 = 旧要求作废：先把挂起的续派撤掉，一轮只留一个。
  // ★ 不打断的不动它：答应过用户「稍后自动接着做」，随口一句话不能把它弄丢；
  //   到点续派自己进来时也一样 —— 撤了就少了兄弟成员那条，清了累计则永远从第一档重来。
  if (!patient) cancelGroupRetries(runner, roomId, '本轮重新开始');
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
    if (!patient && runner.isRoomBusy(roomId)) {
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
    await drainGroupRounds(runner, roomId, { text, files, patient, opening, messageId });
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

/** 首发后负责人再点名，并不代表新一轮能借用对方手上旧任务的报告通道。 */
export async function queueBusyHandoff(runner, roomId, item, entry, { patient, attachments, attachmentContext }) {
  const name = item.fromName || '同事';
  const text = `【${name} 找你】${name} 刚在群里说：\n${item.fromText || '（看群里的最新消息）'}\n\n` +
    '你手上那件做完之后再处理这条（不急，但也别忘了）。';
  if (!patient && !entry?.managedContext) return entry.session.followUp(text);
  dispatchLockedGroupRound(runner, roomId, {
    opening: { speakers: [item.botId], broadcast: false, directMention: !item.fromId },
    openerBotId: item.fromId, openerName: name, openerMessageId: item.sourceMessageId, openerText: item.fromText,
    patient: true, attachments, attachmentContext: [text, attachmentContext].filter(Boolean).join('\n\n'),
  });
}

/** 放锁之后、或者有人忙完了：把排着的下一条接起来（没有轮到的就直接返回）。 */
export function drainNextGroupDispatch(runner, roomId) {
  const list = runner.pendingGroupDispatches?.get(roomId);
  if (!list?.length) {
    runner.pendingGroupDispatches?.delete(roomId);
    return false;
  }
  if (runner.roundLocks.has(roomId)) return false;
  const at = list.findIndex((one) => {
    const opening = one.opening ?? (one.waits ? openingFor(runner, roomId, one.text) : null);
    return !targetsBusy(runner, roomId, opening);
  });
  if (at < 0) return false;
  const [next] = list.splice(at, 1);
  if (!list.length) runner.pendingGroupDispatches.delete(roomId);
  if (!next.waits) {
    startLockedRound(runner, roomId, next);
    return true;
  }
  runner.roundLocks.add(roomId);
  stopWaiting(runner, roomId, next);
  drainGroupRounds(runner, roomId, { ...next, patient: true }).catch((err) => log('drainGroupRounds 异常：', err?.stack || err));
  return true;
}

/**
 * 用户插话 / 终止时把排队的接力清掉（用户消息优先）。
 *
 * @param {object} [p]
 * @param {boolean} [p.keepWaiting] 用户自己排着的要求留下，只清接力
 * @returns {number} 撤掉了用户的几条要求
 */
export function clearPendingGroupDispatches(runner, roomId, { keepWaiting = false } = {}) {
  const waiting = waitingRounds(runner, roomId);
  if (keepWaiting && waiting.length) {
    runner.pendingGroupDispatches.set(roomId, waiting);
    return 0;
  }
  runner.pendingGroupDispatches?.delete(roomId);
  for (const one of waiting) stopWaiting(runner, roomId, one);
  return waiting.length;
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
        await next.ready;
        const { promptText } = await runner.buildInput(next.text, next.files, roomId);
        // 读取附件期间，受管任务可能先占用了目标。此时还没有派出任何成员，整轮重新等待。
        if (next.patient && targetsBusy(runner, roomId, next.opening)) {
          waitBehind(runner, roomId, next);
          return;
        }
        await runner.runRound(roomId, {
          openerText: next.text,
          opening: next.opening,
          openerMessageId: next.messageId ?? null,
          attachmentContext: promptText,
          attachments: next.files,
          patient: next.patient === true && busyNames(runner, roomId) !== '',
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
  // 排队的群轮接力也一起清掉：它们属于旧要求，插话后继续派就是幽灵派发。用户自己排着的要求留下
  clearPendingGroupDispatches(runner, roomId, { keepWaiting: true });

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
