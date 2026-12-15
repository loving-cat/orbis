/** 会话泳道的释放和退订。旧入口继续转导出键工具，避免调用方各自拼接分身后缀。 */
import { sessionLaneKey } from './session-keys.js';
export {
  CLONE_INFIX, FALLBACK_SUFFIX, sessionLaneKey, parseLaneKey, isCloneLane, baseBotIdOfKey,
} from './session-keys.js';

/**
 * 释放一个泳道会话：摘掉、退订、dispose。
 *
 * ★ 三步缺一不可：内存会话不落盘，但订阅与工具回调会一直挂着，
 *   分身又是「同时开好几个」，漏一个就是稳定的内存/监听器泄漏。
 *
 * @param {object} runner
 * @param {string} key
 * @returns {Promise<void>}
 */
export async function releaseLaneSession(runner, key) {
  try {
    const entry = runner?.sessions?.get?.(key) ?? null;
    runner?.sessions?.delete?.(key);
    try { entry?.unsubscribe?.(); } catch {}
    try { await entry?.session?.dispose?.(); } catch {}
  } catch {
    // 已经没了就不管：释放路径不能反过来把执行搞挂
  }
}

/**
 * 一轮执行结束时收拾自己的泳道。
 *
 * 主会话：什么都不用做（持久化会话留在池里，带记忆）。
 * `#fb`：只清临时模型会话（既有行为）。
 * 分身：整条泳道用完即焚。
 */
export function releaseTurnLane(runner, { roomId, botId, cloneId = null, modelOverride = null, entry = null } = {}) {
  if (cloneId) {
    return releaseLaneSession(runner, sessionLaneKey({ roomId, botId, cloneId, modelOverride }));
  }
  if (modelOverride) {
    return releaseLaneSession(runner, sessionLaneKey({ roomId, botId, modelOverride }));
  }
  void entry;
  return Promise.resolve();
}
