/**
 * 房间未读数的**单一真源**（纯逻辑：无 IO、无时钟、不读 store）。
 *
 * ## 为什么单独一层
 *
 * 未读数有四个消费者：会话列表的数字胶囊、桌面任务栏/Dock 角标、手机前台
 * 提醒、以及跨端已读同步（`room.read`）。四处各算一遍必然对不上 ——
 * 最典型的历史 bug 是「老 state.json 没有已读位，升级后把 500 条历史
 * 全算成 99+」。这里把判定收成两个纯函数，服务端只负责存 lastReadAt。
 *
 * ## 什么算未读
 *
 * 认已经说完的 Bot 消息和明确等用户处理的系统卡片。用户自己的话、普通提示、还在 streaming、
 * 被中断的空壳、以及只回了 `[PASS]` 的静默轮都不算。
 */

/** `[PASS]` / `PASS`：群聊里"这轮不用我出手"的静默标记。 */
const PASS_ONLY = /^\[?PASS\]?$/i;

/**
 * 这条消息是不是"等用户拍板/回答"的决策请求？
 *
 * 团队协作里，成员之间的中间讨论/汇报不算未读气泡，
 * 但一旦遇到需要人拍板（审批 / 询问 / 确认 / 显式标 needsUser），必须算未读并提醒。
 *
 * @param {object} msg
 * @returns {boolean}
 */
export function isDecisionMessage(msg) {
  if (!msg) return false;
  return msg.kind === 'approval' || msg.kind === 'ask' || msg.kind === 'confirmation'
    || msg.meta?.needsUser === true;
}

/**
 * 判定群聊里刚结束的一轮是不是"团队内部中间协作"（不需要给用户冒未读/通知）。
 *
 * 只有需要人做决定（waitingUser）或整个团队做完向外汇报（groupClosing / 无交接的终点回复）
 * 才算给用户的有效消息；成员接同伴的活在群里回复、负责人中间派活给同事、
 * 或还要继续自动续段，都属于内部流转。
 *
 * @param {object} p
 * @returns {boolean}
 */
export function isGroupInternalReply({
  groupTurn = false,
  groupClosing = false,
  groupPeerTurn = false,
  hasLead = false,
  isLead = false,
  handedOff = false,
  continuing = false,
  waitingUser = false,
} = {}) {
  if (!groupTurn) return false;
  if (groupClosing || waitingUser) return false;
  if (handedOff || continuing) return true;
  if (groupPeerTurn && hasLead && !isLead) return true;
  return false;
}

/**
 * 这条消息该不该算一条未读？
 *
 * @param {object} msg
 * @returns {boolean}
 */
export function isCountableUnreadMessage(msg) {
  if (msg?.status !== 'done') return false;
  if (msg.authorType === 'system') return msg.meta?.needsUser === true;
  if (msg.authorType !== 'bot') return false;
  // 团队群镜像到成员私聊的「进展回执」（meta.progress）不算未读：
  // 那是过程播报，不是给用户的消息 —— 计入只会让每个成员私聊都挂着红点。
  if (msg.meta?.progress === true) return false;
  // 群内 bot 之间的中间协作消息不算未读：只有等用户决策或团队收尾汇报才算。
  if (msg.meta?.groupInternal === true && !isDecisionMessage(msg)) return false;
  const text = String(msg.text ?? '').trim();
  const hasText = text.length > 0 && !PASS_ONLY.test(text);
  const hasAttachments = Array.isArray(msg.attachments) && msg.attachments.length > 0;
  return hasText || hasAttachments;
}

/**
 * 一个房间当前有多少条未读。
 *
 * ★ 老房间没有 `lastReadAt`（升级前的 state.json）时**返回 0/1**，
 *   绝不按历史消息条数倒灌 —— 那是"升级后一夜之间 99+"的根因。
 *   手动标未读（`room.unread === true`）时至少算 1 条。
 *
 * @param {object} room
 * @param {Array<object>} messages
 * @returns {number}
 */
export function computeRoomUnread(room, messages = []) {
  const list = Array.isArray(messages) ? messages : [];
  const marker = Number(room?.lastReadAt);
  const manual = room?.unread === true;
  if (!Number.isFinite(marker) || marker <= 0) return manual ? 1 : 0;
  let count = 0;
  for (const msg of list) {
    if (!isCountableUnreadMessage(msg)) continue;
    // 按「说完的时刻」比：开跑早、跑完晚的长任务，不能因为中途看过一眼就漏计
    if ((Number(msg.doneAt) || Number(msg.createdAt) || 0) > marker) count += 1;
  }
  return manual ? Math.max(count, 1) : count;
}
