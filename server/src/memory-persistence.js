/** 记忆读写共用同一个历史窗口和可见性。展示的当前决策只用于读响应，原摘要留给下次递归更新。 */
import { buildMemoryDigestResult, memoryProgress } from './memory-digest.js';
import { MAX_MEMORY_SUMMARY_CHARS } from './memory-policy.js';
import { sanitizeMemoryText } from './memory-sanitize.js';
import { invalidateSessions } from './session-refresh.js';

export const MEMORY_WINDOW = 400;

/** 群聊团队记忆的键后缀：一个群一份。 */
export const TEAM_MEMORY_SLOT = 'team';

/**
 * 记忆摘要的存储键：群聊一个群一份「团队记忆」，私聊仍按 (房间, bot)。
 *
 * ★ 为什么群一份：成员原来各存一份「团队记忆」，材料相同却各自总结 —— N 次模型调用、
 *   版本互相打架；界面只读写 `botIds[0]` 那一份，用户改的到不了其他成员
 *   （实测 5 个群里 2 个各有 4～5 份不一致的副本）。
 * ★ 房间不存在（已删除 / 部分单测只造了 bot）时回退到 per-bot 键，不猜。
 * ★ 第一次解析某个群的键时，把旧的 per-bot 记录一次性提升为团队记录：人工记录优先，
 *   没有就取最新的自动记录。提升过就在 state 里记一笔 —— 之后用户清空团队记忆，
 *   旧副本也不会被再次「复活」。旧键原地保留，便于回滚。
 *
 * @param {object|null} state Store 的 state（第一次解析某个群时会就地补上提升结果）
 * @param {string} roomId
 * @param {string} botId
 */
export function memoryKeyFor(state, roomId, botId) {
  if (state?.rooms?.[roomId]?.kind !== 'group') return `${roomId}:${botId}`;
  const key = `${roomId}:${TEAM_MEMORY_SLOT}`;
  promoteTeamMemory(state, roomId, key);
  return key;
}

function promoteTeamMemory(state, roomId, key) {
  const promoted = (state.teamMemoryPromoted ??= {});
  if (promoted[roomId]) return;
  promoted[roomId] = true;
  const all = state.memorySummaries;
  if (!all || all[key]) return;
  let best = null;
  for (const [k, rec] of Object.entries(all)) {
    if (!k.startsWith(`${roomId}:`) || k === key || !String(rec?.text ?? '').trim()) continue;
    const manual = rec.manual === true;
    const bestManual = best?.manual === true;
    if (!best || (manual && !bestManual) || (manual === bestManual && Number(rec.at ?? 0) > Number(best.at ?? 0))) best = rec;
  }
  if (best) all[key] = { ...best };
}

/**
 * 记忆改了之后，哪些会话要在下次取用时重建（系统提示里的记忆是建会话时拼进去的）。
 * 群：这个群里所有成员（含分身泳道）；私聊：这个 bot 的会话（原行为）。
 */
export function reloadMemorySessions(runner, room, botId) {
  if (room?.kind === 'group' && runner?.sessions) {
    return invalidateSessions(runner.sessions, (key) => key.startsWith(`${room.id}:`));
  }
  return runner?.reloadSessionForBot?.(botId) ?? 0;
}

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
