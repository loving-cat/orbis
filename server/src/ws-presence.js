/**
 * WS 投递策略：远程客户端「要不要这一帧」的纯判定（v2.1.4 手机端省流）。
 *
 * 为什么单独成模块：`ws.js` 是传输层，里面既有握手 / 心跳 / 命令分发，
 * 又要接一条新的「按客户端可见性过滤」的分支。判定逻辑一旦写进 for 循环，
 * 就只能靠起服务器 + 真连接来测了。这里全部是纯函数：
 *
 *   · `normalizePresence`：把客户端上报的 `{ t:'presence', visible, roomId }`
 *     归一成内部形状（**非法输入一律 null**，绝不让半截字段流进投递判断）；
 *   · `shouldDeliver`：流式事件只发给"前台、且正看着这个房间"的远程客户端。
 *
 * 三条兼容底线（改之前先看）：
 *   1. **本机回环客户端完全不受影响** —— 桌面端从来不上报 presence，行为必须与旧版逐字节相同；
 *   2. **没上报过 presence 的客户端（老 App / SDK）照旧全收** —— 不能因为升级服务端就让老客户端断流；
 *   3. 只有 `msg.delta` / `msg.steps` 两类算"流式增量"，其它事件（msg.new / msg.done /
 *      typing …）一条都不能少 —— 少一条界面就永远转圈。
 */

/** 算「流式增量」的事件类型：只有这两类会按可见性丢弃。 */
export const STREAM_EVENT_TYPES = Object.freeze(['msg.delta', 'msg.steps']);

const STREAM_SET = new Set(STREAM_EVENT_TYPES);

/** roomId 长度上限：客户端传来的字符串一律按这个收（防跑偏的超长 id 撑内存）。 */
export const PRESENCE_ROOM_ID_MAX = 128;

/**
 * 归一化客户端上报的 presence。
 *
 * @param {unknown} raw `{ visible?: boolean, roomId?: string|null }`
 * @returns {{visible:boolean, roomId:string|null}|null} 非法输入返回 null（调用方保留旧值）
 */
export function normalizePresence(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.visible !== 'boolean') return null;
  const { roomId } = raw;
  if (roomId === null || roomId === undefined) return { visible: raw.visible, roomId: null };
  if (typeof roomId !== 'string') return null;
  const trimmed = roomId.trim();
  if (!trimmed || trimmed.length > PRESENCE_ROOM_ID_MAX) return null;
  return { visible: raw.visible, roomId: trimmed };
}

/** 这条事件是不是「流式增量」（会被合并 / 按可见性丢弃的那两类）。 */
export function isStreamEvent(event) {
  return Boolean(event) && STREAM_SET.has(event.t);
}

/**
 * 这条事件该不该发给这个客户端。
 *
 * @param {object} event 服务端广播事件（含 `t` 与 `roomId`）
 * @param {{remote?:boolean, presence?:object|null}} target 客户端属性
 * @returns {boolean} true = 照发；false = 丢掉（只可能是流式增量）
 */
export function shouldDeliver(event, { remote = false, presence = null } = {}) {
  if (!isStreamEvent(event)) return true;
  // 本机桌面端：行为完全不变（它从不上报 presence，也不该被合并）
  if (!remote) return true;
  // 老 App / SDK：没上报过就照旧全收 —— 宁多勿缺
  if (!presence) return true;
  if (presence.visible !== true) return false;
  return presence.roomId === event.roomId;
}
