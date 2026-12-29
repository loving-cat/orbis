/**
 * 旁观成员回归补课：没被叫到的成员游标在轮末会被推进，回来时按内存缺口补一次无模型摘要。
 *
 * 边界：
 *   · 缺口只存在内存里（WeakMap 按 runner 隔离），重启后退回现状；
 *   · 多轮缺席只保留**第一个**缺口，避免中间轮次被覆盖丢掉；
 *   · 摘要直接复用 `memory-digest.js` 的 `buildMemoryDigestResult`，不调模型、不泄成员内部讨论；
 *   · 同时收敛群聊提示词的前置装饰（`decorateGroupPrompt`），让编排器与受管单次执行共用且零净增行。
 */
import { buildMemoryDigestResult } from '../memory-digest.js';
import { sinceNewSession } from '../message-history.js';
import { continuationPrompt } from '../turn-continuation.js';

const GAP_START = '__START__';
const gapsByRunner = new WeakMap();

function gapMapOf(runner) {
  let map = gapsByRunner.get(runner);
  if (!map) {
    map = new Map();
    gapsByRunner.set(runner, map);
  }
  return map;
}

/** 待办要等实际出队才算可见。已交付的记录即便排在它后面，也不能把共同游标越过去。 */
export function groupReadCursor(store, roomId, through) {
  const messages = store.messages?.get?.(roomId) ?? store.listMessages(roomId, { limit: Infinity });
  const firstWaiting = messages.findIndex((m) => m.meta?.waits === 'round');
  if (firstWaiting < 0) return through ?? messages.at(-1)?.id ?? null;
  // 受管执行只推进到开始时送进提示的那条，不能跳到等待之前的更新消息。
  if (through && messages.findIndex((m) => m.id === through) < firstWaiting) return through;
  return messages[firstWaiting - 1]?.id ?? null;
}

/** 轮末推进旁观者游标前记录首个缺口（已记过就不覆盖）。 */
export function noteBystanderGap(runner, roomId, botId, prevCursor, nextCursor) {
  if (!runner || !roomId || !botId || !nextCursor || prevCursor === nextCursor) return false;
  const map = gapMapOf(runner);
  const key = `${roomId}:${botId}`;
  if (map.has(key)) return false;
  map.set(key, prevCursor || GAP_START);
  return true;
}

/** 取出并清空缺口，把 (gapStart, currentCursor] 里的主流程浓缩成一次无模型补课段落。 */
export function takeBystanderCatchup(runner, room, botId, currentCursor) {
  if (!runner || !room?.id || !botId) return '';
  const map = gapsByRunner.get(runner);
  const key = `${room.id}:${botId}`;
  const gap = map?.get(key);
  if (!gap) return '';
  map.delete(key);
  if (!currentCursor) return '';
  const messages = runner.store?.listMessages?.(room.id, { limit: 200 }) ?? [];
  const endIdx = messages.findIndex((m) => m.id === currentCursor);
  if (endIdx < 0) return '';
  let startIdx = 0;
  if (gap !== GAP_START) {
    const gapIdx = messages.findIndex((m) => m.id === gap);
    if (gapIdx < 0) return '';
    startIdx = gapIdx + 1;
  }
  if (startIdx > endIdx) return '';
  const missed = sinceNewSession(messages.slice(startIdx, endIdx + 1));
  const digest = buildMemoryDigestResult(missed, {
    roomKind: 'group',
    leadBotId: room.leadBotId ?? room.botIds?.[0] ?? null,
    maxChars: 1200,
    maxMessages: 12,
  });
  const text = String(digest?.text ?? '').trim();
  return text ? `【你没参与的那几轮：用户说了什么、交付了什么】\n${text}` : '';
}

/** 统一拼装群聊提示前缀；补课摘要插在「群里刚刚发生的事」之前（找不到标记就前置）。 */
export function decorateGroupPrompt(prompt, {
  attachmentContext = '', continuation = 0, hardCapPrompt = '', catchup = '',
} = {}) {
  let out = String(prompt ?? '');
  if (catchup) {
    const marker = '【群里刚刚发生的事';
    const at = out.indexOf(marker);
    out = at >= 0 ? `${out.slice(0, at)}${catchup}\n\n${out.slice(at)}` : `${catchup}\n\n${out}`;
  }
  if (attachmentContext) out = `${attachmentContext}\n\n${out}`;
  if (Number(continuation) > 0) out = `${continuationPrompt({ n: continuation })}\n\n${out}`;
  if (hardCapPrompt) out = `${hardCapPrompt}\n\n${out}`;
  return out;
}
