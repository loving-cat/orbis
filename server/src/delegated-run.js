/**
 * 把一件事派给另一个 Bot：在它的私聊里跑一次，忙就排队，跑成了把结果交还给派活人。
 *
 * `message_bot`（等结果）和 `dispatch_bot`（后台跑）共用。从 `tools.js` 搬出：
 * 那边只留工具的入参、文案和汇总登记。
 */
import { deliverDelegated, keepSummaryRemainder, keepUndelivered, runIdentity } from './delegated-delivery.js';
import { log, newId, planDispatchRetry } from './util.js';
import { borrowAttachments } from './runner/sent-attachments.js';

/** 第一段结束时执行器才知道要不要续段。整单等最后一段，排队让给用户不算交付。 */
async function completedRun(runner, options) {
  const { delegation } = options;
  let result = await runner.runBotOnce(options);
  while (result?.ok && result.continuation) {
    const pending = delegation.next;
    delegation.next = null;
    result = await pending;
    if (!result?.ok) return { ok: false, error: result?.error || '续段被打断，未完成交付' };
  }
  return result;
}

/**
 * @param {object} p
 * @param {object} p.runner
 * @param {object} p.store
 * @param {string} p.roomId 派活的房间
 * @param {string} p.botId 派活的人
 * @param {() => object|null} p.turnEntry 派活人此刻的会话条目
 * @param {(info:object)=>void} p.reportFailure 真没送出去时往上报（见 tools.js 的 reportDispatchFailure）
 */
export function createDelegatedRun({ runner, store, roomId, botId, turnEntry, reportFailure }) {
  return async function executeDelegatedRun({ target, dm, task, timeoutMs, via, dispatchId = newId('dsp_'), mirror = true }) {
    let result = null;
    let waitedMs = 0;
    let lastWhy = '';
    /** 实际跑了几次。回执里写的次数必须数真的，不能写死 3。 */
    let attemptsTried = 0;
    const caller = turnEntry();
    const turnKey = caller?.originTurnKey ?? null;
    const signal = caller?.turnController?.signal;
    const current = () => !signal?.aborted && turnEntry() === caller && (caller?.originTurnKey ?? null) === turnKey;
    const sync = via === 'message_bot';
    const parentWrites = sync && caller?.writes ? { parent: caller.writes, failed: false } : null;
    // 成员尚在执行时发起人也能取消。新一轮收尾可能早于成员收尾，必须马上撤掉写入归属。
    const revokeWrites = () => { if (parentWrites) parentWrites.failed = true; };
    const receipt = { dispatchId, messages: new Map(), current: () => !sync || current() };
    const recover = () => keepUndelivered({ store, workerRoomId: dm.id, dispatchId, receipt });
    const cancelled = () => {
      revokeWrites();
      recover();
      return { ok: false, reason: '发起派活的轮次已结束', lastWhy: '不再交给新的轮次', attempts: attemptsTried };
    };
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (sync && !current()) return cancelled();
      attemptsTried = attempt;
      if (parentWrites) signal?.addEventListener('abort', revokeWrites, { once: true });
      result = await completedRun(runner, {
        roomId: dm.id,
        botId: target.id,
        prompt: task,
        timeoutMs: timeoutMs ?? 300_000,
        meta: { via, from: botId, attempt, progress: true, dispatchId },
        // 等着要结果的，成员写的文件算派活人这一轮的；后台派的另行送达，可能还没写完
        parentWrites, delegation: receipt,
      }).catch((err) => {
        revokeWrites();
        recover();
        throw err;
      }).finally(() => signal?.removeEventListener('abort', revokeWrites));
      if (sync && !current()) return cancelled();
      if (result.ok || receipt.live) break;
      const plan = planDispatchRetry({
        attempt,
        error: result.error,
        waitedMs,
      });
      lastWhy = plan.why;
      if (!plan.retry) break;
      const deadline = Date.now() + plan.waitMs;
      log(`${target.name} 还在忙，等它空下来再派（第 ${attempt + 1} 次，最多等 ${Math.round(plan.waitMs / 1000)}s）`);
      while (runner.isBusy(dm.id, target.id) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 2000));
      }
      waitedMs += Date.now() - (deadline - plan.waitMs);
    }

    if (!result?.ok) {
      revokeWrites();
      recover();
      const reason = result?.error || '没跑成';
      reportFailure({
        targetName: target.name,
        task,
        reason,
        // ★ 以前写死 3：第 1 次就因超时/终止退出时，回执会自相矛盾地说
        //   「（试了 3 次，不是排队问题，重试没用）」。数实际跑过的次数。
        attempts: attemptsTried,
        why: lastWhy,
      });
      return { ok: false, reason, lastWhy, attempts: attemptsTried };
    }

    // 派活人自己也在替别人干活：结果跟着它那一单走。那一轮已经结束就是一条普通消息，不能混进它的下一单。
    const parent = turnKey && current() ? caller : null;
    const delivered = deliverDelegated({
      store,
      mirror,
      callerRoomId: roomId,
      workerRoomId: dm.id,
      worker: target,
      callerId: botId,
      dispatchId, receipt, parentReceipt: parent?.delegation,
      identity: parent ? runIdentity(store, roomId, parent) : {},
      finalText: result.text,
    });
    if (!sync && !mirror && delivered.artifacts?.attachments?.length) {
      delivered.completeSummary = (accepted) => {
        // 汇总账本已结算。成员处显示失败不能把已经完成的任务改写成失败。
        try { keepSummaryRemainder(store, dm.id, receipt, delivered.artifacts.attachments, accepted); }
        catch (err) { log('保留未汇总附件失败：', err?.message || err); }
      };
    }
    if (sync && !mirror && delivered.artifacts?.attachments?.length) {
      // 只借给发起时的这一轮。同一个房间里的下一轮即使复用 entry，也不是本单接收者。
      if (!caller || !current()) return cancelled();
      const { attachments } = delivered.artifacts;
      borrowAttachments(caller, attachments);
      (caller.borrowedReceipts ??= []).push({ attachments, recover });
    }
    return { ok: true, result, ...delivered };
  };
}
