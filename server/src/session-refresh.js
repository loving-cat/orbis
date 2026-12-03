/** 按配置变化标记会话；下次取用前重载，历史文件与已经发出的轮次保持原样。 */
import { releaseEntry } from './session-pool.js';

/** 同步预留已取用条目，防止 await 返回前被下一轮释放或重复取用。 */
export function reserveSession(entry) {
  if (entry.busy) {
    const error = new Error('会话正在忙');
    error.code = 'SESSION_BUSY';
    throw error;
  }
  entry.busy = true;
  return entry;
}

export function invalidateSessions(sessions, predicate) {
  let count = 0;
  for (const [key, entry] of sessions) {
    if (!predicate(key, entry)) continue;
    count++;
    entry.reloadPending = true;
  }
  return count;
}

export function retireStaleSession(sessions, key) {
  const entry = sessions.get(key);
  if (entry?.configurationCurrent && !entry.configurationCurrent()) {
    entry.reloadPending = true;
  }
  if (!entry?.reloadPending || entry.busy || entry.pending) return false;
  releaseEntry(entry);
  sessions.delete(key);
  return true;
}

/**
 * 给任意 promise 加一层「超时就放弃」。
 *
 * 为什么需要：会话初始化、旁路问答、截断续答这些都是**外部**动作（SDK / 模型接口），
 * 底层一旦假死，`await` 就永远不返回 —— 调用方的 entry.busy 也随之永远挂着。
 * 这类挂死不会报错，只会让用户看到"它一直在想"，日志里什么都没有。
 *
 * 三个细节：
 *   · `ms <= 0` 表示不限时，原样返回（不要把 `0` 当成"立刻超时"）；
 *   · 原 promise 先 settle 就立刻清 timer（否则进程会因悬空句柄晚退）；
 *   · 超时时先调 `onTimeout`（用来 abort 底层会话 / 清理资源）再 reject，
 *     reject 的错误带 `code: 'TIMEOUT'`，调用方可以据此给一句人话。
 *
 * @param {Promise<any>} promise
 * @param {number} ms
 * @param {string} message
 * @param {{onTimeout?: () => void}} [opts]
 * @returns {Promise<any>}
 */
export function withTimeout(promise, ms, message, { onTimeout } = {}) {
  const limit = Number(ms);
  if (!(limit > 0)) return promise;
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timer = null;
      try { onTimeout?.(); } catch { /* 清理失败不要盖住超时本身 */ }
      reject(Object.assign(new Error(message || '等待超时'), { code: 'TIMEOUT' }));
    }, limit);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
    timer = null;
  });
}

/**
 * 把「中止信号」变成一条会自己兑现的 promise：中止后给主流程 graceMs 自己退出，
 * 宽限期满还没退（底层流 / 工具假死）就强退，并 reject 中止原因。
 *
 * 为什么不能只 `await runPromise`：`turnController.abort()` 只是**请求**中止，
 * 底层流不理会就永远不 settle —— 用户看到"已终止"，可 entry.busy 还是 true，
 * 于是这个 bot 再也接不了下一轮（真机：终止后要重启服务端）。
 *
 * 用法：`const race = createAbortRace(signal, {...}); await Promise.race([run, race.promise])`；
 * 正常收尾务必 `race.cancel()`（清监听器与定时器，绝不泄漏）。
 *
 * @param {AbortSignal} signal
 * @param {{graceMs?: number, onForceExit?: () => void}} [opts]
 */
export function createAbortRace(signal, { graceMs = 3000, onForceExit } = {}) {
  let timer = null;
  let settled = false;
  let onAbort = null;
  const cleanup = () => {
    settled = true;
    if (timer) clearTimeout(timer);
    timer = null;
    try { signal?.removeEventListener?.('abort', onAbort); } catch { /* 老实现没有也算 */ }
  };
  const promise = new Promise((_, reject) => {
    onAbort = () => {
      const fail = () => {
        if (settled) return;
        cleanup();
        try { onForceExit?.(); } catch { /* 强退清理失败不要把原因吞掉 */ }
        reject(signal?.reason ?? Object.assign(new Error('已终止'), { name: 'AbortError' }));
      };
      const wait = Math.max(0, Number(graceMs) || 0);
      if (wait === 0) { fail(); return; }
      timer = setTimeout(fail, wait);
      // 不 unref：测试要能等到这一枪；正式环境由 cancel() 收尾
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener?.('abort', onAbort, { once: true });
  });
  return {
    promise,
    // ★ 只清理，不 reject：这个 promise 可能还没被挂进 Promise.race（甚至这一轮根本
    //   没走到 race）。reject 一个没人监听的 promise 会直接变成
    //   UnhandledPromiseRejection 把 Node 崩掉；正常收尾也不需要再造一个带堆栈的 Error。
    cancel() {
      if (settled) return;
      cleanup();
    },
  };
}
