/**
 * 授权判定历史的写入、过期清理和落盘调度。
 * 只更新 grantAudit 和清理时间边界，实际授权由网关单独管理。
 */
import { auditWindow, AUDIT_RETENTION_MS, MAX_AUDIT, toMillis } from './audit-query.js';

export const MAX_ADMIN_AUDIT = 300;

export function createGrantAuditHistory(store) {
  let timer = null;
  let nextExpiry = 0;
  let tracked = null;

  function persist() {
    try {
      store.scheduleSave?.();
    } catch { /* 既有约定：调度落盘失败不能中断本次授权判定。 */ }
  }

  function noteRemoval(at, now) {
    const state = store.state;
    const previous = state.grantAuditPrunedThrough;
    const known = previous === undefined ? 0 : previous;
    state.grantAuditPrunedThrough = Math.max(
      Number.isSafeInteger(known) && known >= 0 ? known : now,
      Number.isSafeInteger(at) && at >= 0 ? at : now,
    );
  }

  function sweep(now) {
    const state = store.state;
    const damaged = state.grantAudit !== undefined && !Array.isArray(state.grantAudit);
    const list = Array.isArray(state.grantAudit) ? state.grantAudit : [];
    const { rows, prunedThrough, nextExpiry: due } = auditWindow(list, now);
    // 旧版满表可能已淘汰更早的记录，但未留下边界。第一次遇到时保守补记。
    const legacyFull = state.grantAuditPrunedThrough == null && list.length >= MAX_AUDIT;
    let boundary = damaged ? now : prunedThrough;
    if (legacyFull) {
      const oldest = list[0]?.at;
      const first = typeof oldest === 'string' || typeof oldest === 'number' ? toMillis(oldest) : null;
      boundary = Math.max(boundary, first ?? now);
    }
    const changed = boundary > 0 || rows.length !== list.length || rows.some((row, i) => row !== list[i]);
    if (changed) {
      state.grantAudit = rows;
      if (boundary > 0) noteRemoval(boundary, now);
    }
    nextExpiry = due;
    tracked = state.grantAudit;
    return changed;
  }

  function clean() {
    if (sweep(Date.now())) persist();
  }

  function append(entry) {
    const state = store.state;
    // 平常写入只比较下一个到期时刻，不为每次授权扫描整个数组。
    if (!Array.isArray(state.grantAudit) || tracked !== state.grantAudit ||
        entry.at >= nextExpiry || tracked.length > MAX_AUDIT) sweep(entry.at);
    const list = state.grantAudit ??= [];
    list.push(entry);
    nextExpiry = Math.min(nextExpiry, entry.at + AUDIT_RETENTION_MS);
    if (list.length > MAX_AUDIT) {
      const oldest = list.shift();
      noteRemoval(toMillis(oldest.at), entry.at);
    } else if (list.length === MAX_AUDIT) {
      // 新库刚好写到第 500 条时还没有裁剪，避免下次按旧库处理。
      if (state.grantAuditPrunedThrough === undefined) state.grantAuditPrunedThrough = 0;
    }
    persist();
    return entry;
  }

  function start() {
    if (timer != null) return;
    clean();
    timer = setInterval(clean, 60_000);
    timer.unref?.();
  }

  function stop() {
    clearInterval(timer);
    timer = null;
  }

  return { append, start, stop, visible: () => auditWindow(store.state.grantAudit, Date.now()).rows };
}
