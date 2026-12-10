/** 记忆读写共用同一个历史窗口和可见性。展示的当前决策只用于读响应，原摘要留给下次递归更新。 */
import { buildMemoryDigestResult, memoryProgress } from './memory-digest.js';
import { MAX_MEMORY_SUMMARY_CHARS } from './memory-policy.js';
import { sanitizeMemoryText } from './memory-sanitize.js';

export const MEMORY_WINDOW = 400;

export function memoryInput(store, room, botId, limit = MEMORY_WINDOW) {
  const all = store.listMessages(room.id, { limit });
  const cached = store.memorySummaryFor(room.id, botId);
  let sourceMessages = all;
  let earlierMessages = [];
  if (room.kind === 'group' && all.length === limit) {
    const retained = store.listMessages(room.id, { limit: Infinity });
    // 已滑出材料窗口的原卡仍能在 Store 中决议，交由 memoryProgress 核对。
    earlierMessages = retained.slice(0, retained.length - all.length);
    const parents = new Set(all.map((message) => message.meta?.re).filter(Boolean));
    if (parents.size) sourceMessages = all.concat(earlierMessages.filter((message) => parents.has(message.id)));
  }
  const leadBotId = room.leadBotId ?? room.botIds?.[0] ?? null;
  const options = { roomKind: room.kind, leadBotId, sourceMessages, earlierMessages };
  return { all, cached, options, progress: memoryProgress(all, cached, options) };
}

export function currentMemory(store, room, botId, limit, { emptyStale = true, error = null } = {}) {
  const cached = store.memorySummaryFor(room.id, botId);
  let text = cached?.text ?? '';
  let stale = emptyStale;
  if (cached && room.kind === 'group') {
    const { options, progress } = memoryInput(store, room, botId, limit);
    stale = progress.newMessages.length > 0;
    if (!cached.manual && progress.changedDecisionIds.length) {
      // 旧自由文本里的待定句无法可靠逐句撤回。补算前展示当前卡片，保留落盘正文供模型合并。
      const changed = new Set(progress.changedDecisionIds);
      const cards = progress.newMessages.filter((m) => changed.has(m.id));
      const facts = buildMemoryDigestResult(cards, { ...options, maxChars: MAX_MEMORY_SUMMARY_CHARS });
      text = sanitizeMemoryText(facts.text);
    }
  } else if (cached) {
    const lastId = store.listMessages(room.id, { limit: 1 })[0]?.id ?? null;
    stale = cached.lastId !== lastId;
  }
  return {
    ...cached, text, at: cached?.at ?? null, count: cached?.count ?? null,
    ...(cached?.text && text !== cached.text ? { savedSummary: cached.text } : {}),
    manual: cached?.manual === true, stale: Boolean(error || stale), ...(error ? { error } : {}),
  };
}
