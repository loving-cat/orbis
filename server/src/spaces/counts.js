/**
 * 一个空间的未读数和待处理数。
 *
 * App 同时只连一个空间，别的空间有事靠这两个数字提醒。有变化才报，不带会话名和正文。
 */
import { computeRoomUnread } from '../unread.js';

/** 会影响这两个数的事件。流式增量每秒很多条，不看。 */
const RELEVANT = /^(msg\.(?!delta|steps)|room\.|approval\.|confirmation\.|extension\.)/;
const SETTLE_MS = 1000;
/** 审批和确认到期不发事件，隔一会儿自己数一次。 */
const RECHECK_MS = 60_000;

export async function countWaiting({ store, extensions }) {
  // 读台账投影时可能补写或更新卡片，等它结束再数未读。历史审批也不能被明细接口截到 200 条。
  const actions = await extensions?.waitingCount?.() ?? 0;
  const approvals = Array.isArray(store.state.approvals) ? store.state.approvals.filter(a => a?.status === 'pending').length : 0;
  const unread = Object.values(store.state.rooms).filter((room) => !room.hidden)
    .reduce((sum, room) => sum + computeRoomUnread(room, store.messages.get(room.id)), 0);
  return { unread, pending: approvals + store.pendingConfirmationIds().length + actions };
}

/** @returns {() => void} 停止 */
export function watchCounts(runner, report) {
  let last = '';
  let timer = null;
  const count = async () => {
    timer = null;
    const counts = await countWaiting(runner);
    const key = `${counts.unread}/${counts.pending}`;
    if (key !== last) report(counts);
    last = key;
  };
  const soon = (event) => {
    if (!timer && RELEVANT.test(event?.t)) timer = setTimeout(count, SETTLE_MS).unref();
  };
  runner.bus.on('event', soon);
  const recheck = setInterval(count, RECHECK_MS).unref();
  void count();
  return () => {
    runner.bus.off('event', soon);
    clearInterval(recheck);
    clearTimeout(timer);
  };
}
