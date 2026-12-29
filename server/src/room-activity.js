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

/** 还没派出去的用户消息、还在写的气泡：后面还要改，不能离开日常列表。 */
const inUse = (m) => (m?.authorType === 'user' && m.meta?.waits === 'round') || m?.status === 'streaming' || m?.status === 'retrying';

/**
 * 日常列表只留最近 limit 条，更早的先交给 archive 存好再移走。存不下就抛，列表保持原样。
 * 在原列表里删，不换掉其他调用方持有的数组。返回侧栏预览是否可能受影响。
 */
export function trimRoomMessages(list, limit, archive) {
  const excess = list.length - Math.max(1, Math.trunc(limit) || list.length);
  if (excess <= 0) return false;
  const front = list.slice(0, excess);
  const gone = front.filter((m) => m && !inUse(m));
  archive(gone);
  list.splice(0, excess, ...front.filter(inUse));
  return gone.some((m) => m.meta?.progress !== true);
}
