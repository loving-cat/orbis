/** 房间侧栏使用聊天顺序选预览，使用实际创建时间排活动；插到旧气泡前的交付仍然算新活动。 */
export function roomActivity(room, messages, { afterDelete = false } = {}) {
  let lastMessage = null;
  let lastMessageAt = 0;
  for (const message of messages) {
    if (!message || message.meta?.progress === true) continue;
    lastMessage = message;
    lastMessageAt = Math.max(lastMessageAt, Number(message.createdAt) || 0);
  }
  if (!lastMessage) {
    // 自然空房可有独立业务时间。仅剩旧版 progress 或刚删光气泡时，旧消息时间已经失效。
    const emptyAt = !afterDelete && messages.length === 0 ? Number(room.lastMessageAt) : 0;
    lastMessageAt = emptyAt || Number(room.createdAt) || 0;
  }
  return { lastMessage, lastMessageAt };
}

/** 排序前对每个房间只投影一次，返回原房间或复用同一投影构造的摘要。 */
export function roomsByActivity(rooms, mainId, previewFor, summarize) {
  return rooms.map((room) => {
    const preview = previewFor(room);
    const isMain = room.kind === 'dm' && room.botIds[0] === mainId;
    const priority = (room.pinned ? 2 : 0) + (isMain ? 1 : 0);
    return { value: summarize ? summarize(room, preview) : room, at: preview.lastMessageAt, priority };
  }).sort((a, b) => {
    const order = b.priority - a.priority || b.at - a.at;
    if (order || a.value.id === b.value.id) return order;
    // 同毫秒时，各端的列表起始顺序可能不同。ID 按 UTF-16 码元排序，与 Dart compareTo 一致。
    return a.value.id < b.value.id ? -1 : 1;
  }).map(({ value }) => value);
}

/**
 * 房间记录按聊天顺序保留最近 limit 条，窗口之前尚未派送的用户消息也留到出队。
 * 在原列表里压紧前缀，避免换掉其他调用方持有的数组。返回侧栏预览是否可能受影响。
 */
export function trimRoomMessages(list, limit) {
  const excess = list.length - Math.max(1, Math.trunc(limit) || list.length);
  if (excess <= 0) return false;
  let kept = 0;
  let activityRemoved = false;
  for (let i = 0; i < excess; i++) {
    const m = list[i];
    if (m?.authorType === 'user' && m.meta?.waits === 'round') list[kept++] = m;
    else if (m && m.meta?.progress !== true) activityRemoved = true;
  }
  list.splice(kept, excess - kept);
  return activityRemoved;
}
