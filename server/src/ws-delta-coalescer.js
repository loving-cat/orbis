/**
 * WS 流式增量合并器（v2.1.4 手机端省流）。
 *
 * 问题：一个 token 一条 `msg.delta`，长回答几千帧；手机在 4G / 弱网下这是最大的一股流量，
 * 而屏幕每秒最多刷新 60 次，多出来的帧用户根本看不见。
 *
 * 做法：**只对远程客户端**，每个客户端、每个 msgId 只保留最新一帧 delta 与最新一帧 steps，
 * 每 `intervalMs`（默认 250ms）发一次。合并本质上就是「丢中间态、留最新态」——
 * delta 是**全量文本**（不是增量拼接），所以丢中间帧不会丢字。
 *
 * 四条防翻车规则：
 *   1. 同一 msgId 的**任何其它 msg.*** 事件（done / error / updated / deleted / moved）到达时，
 *      先丢掉这个 msgId 尚未发出的流式帧，再投递该事件 —— 否则迟到的 delta 会把
 *      已经完成的轨迹翻回 streaming；
 *   2. 客户端 presence 变化时，清理它不再满足投递条件的待发帧；
 *   3. 客户端断开、或 wss 关闭时，清掉它的全部待发帧与定时器；
 *   4. 定时器 `unref()`：不能因为一个待发帧把测试进程 / 服务端吊住。
 *
 * 定时器与发送动作全部注入，测试用假时钟推进（真 sleep 会慢 10 倍且抖）。
 */

/**
 * @param {object} options
 * @param {number} [options.intervalMs] 合并窗口（默认 250ms）
 * @param {Function} [options.send] 真正发一帧：`(client, payload) => void`
 * @param {Function} [options.stringify] 序列化（默认 JSON.stringify）
 * @param {Function} [options.setTimer] 定时器工厂（默认 setInterval，测试注入假时钟）
 * @param {Function} [options.clearTimer] 清定时器（默认 clearInterval）
 * @returns {object} push / drop / resweep / dropClient / close
 */
export function createDeltaCoalescer({
  intervalMs = 250,
  send = (client, payload) => client.send(payload),
  stringify = (event) => JSON.stringify(event),
  setTimer = (fn, ms) => setInterval(fn, ms),
  clearTimer = (handle) => clearInterval(handle),
} = {}) {
  const windowMs = Math.max(16, Number(intervalMs) || 250);
  /** client -> Map<msgId, { delta?: event, steps?: event }> */
  const pending = new Map();
  let timer = null;

  const flushClient = (client, byMsg) => {
    // 连接已断：整条清掉，别对着死 socket 写
    if (!client || client.readyState !== 1) {
      pending.delete(client);
      return;
    }
    for (const [msgId, slot] of byMsg) {
      for (const event of [slot.delta, slot.steps]) {
        if (!event) continue;
        try {
          send(client, stringify(event));
        } catch {
          // 单个客户端写失败不该影响别人；它的帧一起丢，等下一次 push 重建
          pending.delete(client);
          return;
        }
      }
      byMsg.delete(msgId);
    }
    // ★ 发完就把它从 pending 里摘掉：留一个空 Map 在 pending 里，
    //   `flush()` 的 `pending.size === 0` 永远不成立 → 定时器每 250ms 空转一次
    //   （一窗发完之后还在跑，直到这个客户端断开）。
    if (byMsg.size === 0) pending.delete(client);
  };

  const flush = () => {
    for (const [client, byMsg] of [...pending]) flushClient(client, byMsg);
    if (pending.size === 0) stop();
  };

  const stop = () => {
    if (timer) clearTimer(timer);
    timer = null;
  };

  const ensureTimer = () => {
    if (timer) return;
    timer = setTimer(flush, windowMs);
    // 不能吊住进程（服务端退出、测试结束都靠这个）
    if (timer && typeof timer.unref === 'function') timer.unref();
  };

  return {
    /** 收下一帧流式事件：同 (client, msgId, 类型) 只留最新一条。 */
    push(client, event) {
      if (!client || !event?.msgId) return false;
      let byMsg = pending.get(client);
      if (!byMsg) pending.set(client, (byMsg = new Map()));
      let slot = byMsg.get(event.msgId);
      if (!slot) byMsg.set(event.msgId, (slot = {}));
      if (event.t === 'msg.steps') slot.steps = event;
      else slot.delta = event;
      ensureTimer();
      return true;
    },

    /** 丢掉某客户端某个 msgId 的待发流式帧（非流式事件到达时先调这个）。 */
    drop(client, msgId) {
      const byMsg = pending.get(client);
      if (!byMsg || !msgId) return false;
      const hit = byMsg.delete(msgId);
      if (byMsg.size === 0) pending.delete(client);
      // 最后一帧也被丢掉了：没有待发帧就别让定时器空转
      if (pending.size === 0) stop();
      return hit;
    },

    /**
     * presence 变化后重扫：`stillAllowed(event) === false` 的待发帧直接丢。
     * @param {object} client
     * @param {(event:object)=>boolean} stillAllowed
     */
    resweep(client, stillAllowed) {
      const byMsg = pending.get(client);
      if (!byMsg || typeof stillAllowed !== 'function') return 0;
      let dropped = 0;
      for (const [msgId, slot] of [...byMsg]) {
        if (slot.delta && !stillAllowed(slot.delta)) { delete slot.delta; dropped++; }
        if (slot.steps && !stillAllowed(slot.steps)) { delete slot.steps; dropped++; }
        if (!slot.delta && !slot.steps) byMsg.delete(msgId);
      }
      if (byMsg.size === 0) pending.delete(client);
      if (pending.size === 0) stop();
      return dropped;
    },

    /** 客户端断开：清掉它的全部待发帧。 */
    dropClient(client) {
      const hit = pending.delete(client);
      if (pending.size === 0) stop();
      return hit;
    },

    /** 立即发完并停表（测试与优雅退出用）。 */
    flushNow() {
      flush();
    },

    /** 关掉定时器与所有待发帧。 */
    close() {
      stop();
      pending.clear();
    },

    /** 仅供测试/诊断：当前待发帧的数量。 */
    size() {
      let n = 0;
      for (const byMsg of pending.values()) {
        for (const slot of byMsg.values()) n += (slot.delta ? 1 : 0) + (slot.steps ? 1 : 0);
      }
      return n;
    },
  };
}
