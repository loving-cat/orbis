/**
 * 把一件事派给另一个 Bot：在它的私聊里跑一次，忙就排队，跑成了把结果交还给派活人。
 *
 * `message_bot`（等结果）和 `dispatch_bot`（后台跑）共用。从 `tools.js` 搬出：
 * 那边只留工具的入参、文案和汇总登记。
 */
import { deliverDelegated, keepUndelivered, runIdentity } from './delegated-delivery.js';
import { log, newId, planDispatchRetry } from './util.js';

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
    const turnKey = turnEntry()?.originTurnKey ?? null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      attemptsTried = attempt;
      result = await runner.runBotOnce({
        roomId: dm.id,
        botId: target.id,
        prompt: task,
        timeoutMs: timeoutMs ?? 300_000,
        meta: { via, from: botId, attempt, progress: true, dispatchId },
        // 等着要结果的，成员写的文件算派活人这一轮的；后台派的另行送达，可能还没写完
        parentWrites: via === 'message_bot' ? turnEntry()?.writes : null,
      });
      if (result.ok) break;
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
      keepUndelivered({ store, workerRoomId: dm.id, dispatchId });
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
    const caller = turnEntry();
    const delivered = deliverDelegated({
      store,
      mirror,
      callerRoomId: roomId,
      workerRoomId: dm.id,
      worker: target,
      callerId: botId,
      dispatchId,
      identity: turnKey && caller?.originTurnKey === turnKey ? runIdentity(store, roomId, caller) : {},
      finalText: result.text,
    });
    return { ok: true, result, ...delivered };
  };
}
