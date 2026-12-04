/**
 * 打开房间时的消息**瘦身**（v2.1.4 手机端省流 · 提交 7）。
 *
 * 为什么需要：`GET /api/rooms/:id/messages` 会把每条消息的 `steps` 全带上 ——
 * 一个跑了 60 步的群聊回合，光步骤就占整条响应的一半以上，而手机打开房间时
 * 真正要画的只是"这条消息是什么状态、正文是什么"。步骤详情等用户点开再看。
 *
 * 三条纪律：
 *   1. **正在跑的消息原样返回**（streaming / retrying）—— 那正是用户盯着看的东西，
 *      步骤少了会看起来像卡住；
 *   2. 其它状态的 `steps` 清空，但**保留 `stepCount`**：界面上"跑了 37 步"这个
 *      数字不能丢，否则和详情对不上；
 *   3. 正文 / 附件 / 时间戳一个字都不许改 —— 这里只做减法，不做归一。
 */

/** 这些状态的消息要保留完整 steps（用户正在看它跑）。 */
export const LIVE_STATUSES = Object.freeze(['streaming', 'retrying']);

const LIVE_SET = new Set(LIVE_STATUSES);

/**
 * 把一条消息瘦身：活跃消息原样返回，其余清空 steps 并带上 stepCount。
 *
 * @param {object} msg 服务端消息对象
 * @returns {object} 原对象（活跃时）或浅拷贝（其余）
 */
export function liteMessage(msg) {
  if (!msg || typeof msg !== 'object') return msg;
  if (LIVE_SET.has(msg.status)) return msg;
  const steps = Array.isArray(msg.steps) ? msg.steps : [];
  return { ...msg, steps: [], stepCount: Number(msg.stepCount ?? steps.length) || 0 };
}

/**
 * 批量瘦身（保持原顺序；非数组按空数组处理）。
 *
 * @param {Array<object>} list
 * @returns {Array<object>}
 */
export function liteMessages(list) {
  if (!Array.isArray(list)) return [];
  return list.map(liteMessage);
}
