/**
 * 后台压缩：房间真正安静下来之后，在空闲时把超过预算的会话压回预算以内。
 *
 * 为什么不在回合前压：回合前的同步压缩挡在用户前面（64.9 万上下文要 30～60 s）。
 * 这里只在 `run.settled`（房间没有 bot 在跑、没有排队）之后再等一段空闲才出手；
 * 回合前那次检查仍按原阈值（窗口 × compactAtPercent）兜底，两者各管一段。
 *
 * ★ 与下一轮零竞态，四步缺一不可：
 *   1. 先拿后台槽位（拿槽可能要等）；
 *   2. 拿到槽后**原子**占锁（reserveSession）—— 会话已忙 / 在建 / 待重建、房间有排队请求
 *      或在派发、用户正在终止，任何一条成立就直接放弃（等下一次安静）；
 *   3. 占到锁后**同步**置 `compactingOnly`：群聊编排、全双工路由都按它把这段 busy 当成压缩；
 *   4. 结束时先清 `compactingOnly` 再放 `busy`，然后排空请求队列。
 * ★ 没占到会话就绝不调用 `session.abort()`（compactIfNeeded 的 finally 只在我们持锁时跑到，且只调 abortCompaction）。
 * ★ 让路：用户在压缩期间发来消息（`msg.new` 且是用户本人，或私聊投递入口主动让路）→ `abortCompaction()`，
 *   不进冷却、不发「压缩失败」—— 压缩只是优化，人在等就先让人。
 */
import { log } from '../util.js';
import { reserveSession } from '../session-refresh.js';
import { latestPromptTokens } from '../context-budget.js';
import { compactIfNeeded } from './memory-compactor.js';
import { emitContext, sessionKey } from './runner-utils.js';
import { parseLaneKey } from './session-lanes.js';

/** `run.settled` 之后再等这么久的空闲才尝试（用户常在回复后一小会儿接着发）。 */
export const IDLE_COMPACT_DELAY_MS = 30_000;
/** 真实用量到预算的这个比例就压（留出下一轮的增长空间）。 */
export const IDLE_COMPACT_FRACTION = 0.85;

const timersByRunner = new WeakMap();

function timersOf(runner) {
  let map = timersByRunner.get(runner);
  if (!map) {
    map = new Map();
    timersByRunner.set(runner, map);
  }
  return map;
}

/**
 * 这个会话该不该后台压（纯判定，给单测用）。
 *
 * @param {{promptTokens:number|null, budget:number, fraction?:number}} p
 */
export function idleCompactionDue({ promptTokens, budget, fraction = IDLE_COMPACT_FRACTION }) {
  const b = Number(budget);
  const t = Number(promptTokens);
  if (!Number.isFinite(b) || b <= 0 || !Number.isFinite(t) || t <= 0) return false;
  return t >= b * fraction;
}

/** 这个房间 / 会话此刻能不能让后台压缩占用（任何一条不满足就放弃）。 */
export function idleCompactionBlocked(runner, roomId, key, entry) {
  if (!entry?.session) return '没有会话';
  if (entry.busy || entry.pending) return '会话正忙';
  if (entry.reloadPending) return '会话待重建';
  if (entry.session.isCompacting) return '已在压缩';
  if (runner.aborting?.has?.(roomId)) return '房间正在终止';
  if (runner.dispatching?.has?.(key)) return '正在派发';
  if ((runner.requestQueues?.get?.(roomId)?.length ?? 0) > 0) return '有排队请求';
  if (runner.roundQueue?.has?.(roomId) || runner.pendingGroupDispatches?.has?.(roomId)) return '有排队群轮';
  if (runner.mergeQueue?.hasPending?.(roomId)) return '合并窗里有新消息';
  if (Number(entry.compactRetryAfter ?? 0) > Date.now()) return '上次压缩失败，冷却中';
  return null;
}

/** 若该私聊会话正在做后台空闲压缩，立即请它让路并返回 true（避免被误路由进忙碌全双工分支）。 */
export function yieldDmCompactionIfActive(runner, roomId, botId) {
  const entry = runner?.sessions?.get?.(sessionKey(roomId, botId));
  if (!entry?.compactingOnly || typeof entry.yieldCompaction !== 'function') return false;
  entry.yieldCompaction?.();
  return true;
}

/**
 * 房间安静之后排一次后台压缩检查（同一房间后一个覆盖前一个）。
 * 只看主泳道会话（分身 / 备用模型 / worktree 是用完即放的内存会话）。
 */
export function scheduleIdleCompaction(runner, roomId, { delayMs = IDLE_COMPACT_DELAY_MS } = {}) {
  const budget = Number(runner?.config?.contextBudget ?? 0);
  if (!runner || !roomId || !(budget > 0) || runner.config?.autoCompact === false) return;
  const timers = timersOf(runner);
  const prev = timers.get(roomId);
  if (prev) clearTimeout(prev);
  const handle = setTimeout(() => {
    timers.delete(roomId);
    if (!runner?.sessions) return;
    for (const key of [...runner.sessions.keys()]) {
      const { roomId: rid, botId, cloneId, fallback } = parseLaneKey(key);
      if (rid !== roomId || cloneId || fallback) continue;
      void compactWhenIdle(runner, roomId, botId).catch((err) => log('后台压缩异常（忽略）：', err?.message || err));
    }
  }, Math.max(0, Number(delayMs) || 0));
  handle.unref?.();
  timers.set(roomId, handle);
}

/** 清掉待跑的后台压缩定时器（dispose / 测试隔离用）。 */
export function clearIdleCompactionTimers(runner) {
  const map = timersByRunner.get(runner);
  if (!map) return;
  for (const handle of map.values()) clearTimeout(handle);
  map.clear();
}

/**
 * 真正执行一次后台压缩。返回 `{ started, why, ... }`（单测与日志用）。
 */
export async function compactWhenIdle(runner, roomId, botId) {
  const key = sessionKey(roomId, botId);
  const entry = runner.sessions.get(key);
  const budget = Number(runner.config?.contextBudget ?? 0);
  const early = idleCompactionBlocked(runner, roomId, key, entry);
  if (early) return { started: false, why: early };
  const promptTokens = latestPromptTokens(entry.session);
  if (!idleCompactionDue({ promptTokens, budget })) return { started: false, why: '未到预算线' };
  const bot = entry.bot ?? runner.store.getBot(botId);
  if (!bot) return { started: false, why: 'bot 不存在' };

  const ticket = await runner.acquireBackgroundSlot({ name: `后台压缩 · ${bot.name}` });
  if (ticket && !ticket.ok) return { started: false, why: `没拿到后台槽位（${ticket.reason}）` };
  try {
    // ★ 拿槽可能等了一阵：这期间下一轮可能已经开跑 —— 二次检查 + 原子占锁，不行就放弃
    if (runner.sessions.get(key) !== entry) return { started: false, why: '会话已更换' };
    const late = idleCompactionBlocked(runner, roomId, key, entry);
    if (late) return { started: false, why: late };
    try {
      reserveSession(entry);
    } catch {
      return { started: false, why: '会话正忙' };
    }
    entry.compactingOnly = true;
    const controller = new AbortController();
    const yieldNow = () => {
      if (controller.signal.aborted) return;
      controller.abort(Object.assign(new Error('后台压缩让路给用户'), { name: 'AbortError' }));
      try { entry.session.abortCompaction?.(); } catch { /* 已结束 */ }
    };
    entry.yieldCompaction = yieldNow;
    const onEvent = (ev) => {
      if (ev?.t === 'msg.new' && ev.msg?.roomId === roomId && ev.msg?.authorType === 'user') yieldNow();
    };
    runner.bus?.on?.('event', onEvent);
    try {
      const res = await compactIfNeeded(runner, entry, bot, roomId, {
        signal: controller.signal,
        slotHeld: true,
        thresholdTokens: budget * IDLE_COMPACT_FRACTION,
        targetRecentTokens: budget * 0.4,
      });
      if (res?.compacted) log(`【${bot.name}】后台压缩完成（预算 ${budget}）`);
      return { started: true, ...res, yielded: Boolean(res?.yielded || controller.signal.aborted) };
    } finally {
      runner.bus?.off?.('event', onEvent);
      entry.yieldCompaction = null;
      entry.compactingOnly = false;
      entry.busy = false;
      emitContext(roomId, botId, entry.session, runner.bus);
      setTimeout(() => { void runner.drainRequestQueue?.(roomId, botId); }, 0);
    }
  } finally {
    ticket?.release?.();
  }
}
