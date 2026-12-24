/** 等待清单是动作台账的内存投影。首次读取在后台进行，旧快照不能覆盖期间已处理的动作。 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { isExtensionId } from './manifest.js';
import { actionStorage } from './action-storage.js';
import { actionMessage, openCards } from './action-card.js';

const expired = (item, now) => item.status === 'pending' && item.expiresAt != null && item.expiresAt <= now;

export function createActionWaiting({ store, manifestOf, reread, offline, clock }) {
  const pending = new Map();
  const changed = new Set();
  // 原台账保留自动核对进度。只有停用或启动失败时，详情才临时改由用户核对。
  const checking = new Map();
  let loading, loaded = false, closed = false;

  function update(action, restoring = false) {
    if (closed) return;
    const { id, extensionId } = action;
    if (restoring && changed.has(id)) return;
    if (!restoring && !loaded) changed.add(id);
    const now = clock();
    // 扫描期间的新执行会被 changed 跳过。遗留的 executing 先按中断显示，恢复核对后以新事件为准。
    let view = action;
    if (restoring && action.status === 'executing') view = { ...action, status: 'unknown', manual: true };
    if (action.status === 'unknown' && !action.manual && !action.corrupt) {
      const { roomId, type, summary, target, message, createdAt, expiresAt, runAt } = action;
      checking.set(id, { id, extensionId, roomId, type, summary, target, message, createdAt, expiresAt, runAt, status: 'unknown' });
      if (offline(extensionId)) view = { ...action, manual: true };
    } else checking.delete(id);
    if (expired(action, now)) view = { ...action, status: 'expired' };
    const { row, needsUser, message, room } = actionMessage(store, view, manifestOf(extensionId), now);
    if (needsUser) pending.set(id, { row, time: action.createdAt ?? 0, corrupt: action.corrupt === true });
    else pending.delete(id);
    if (!restoring) {
      const event = { t: 'extension.action', ...row, needsUser, message };
      // 撤掉卡片的会话也要报，App 只认服务端给的未读数。
      if (room && store.roomSummary) Object.assign(event, { roomId: room.id, unreadCount: store.roomSummary(room).unreadCount });
      store.bus?.emit('event', event);
    }
  }

  async function restore() {
    const parent = path.join(store.dataDir, 'extension-actions');
    let stat;
    try { stat = await fs.lstat(parent); }
    catch (err) { if (err.code === 'ENOENT') return; throw err; }
    if (!stat.isDirectory()) throw Error('动作目录不可读');
    const folders = await fs.readdir(parent, { withFileTypes: true });
    const cards = openCards(store);
    for (const entry of folders) {
      if (closed) return;
      const extensionId = entry.name;
      if (!isExtensionId(extensionId)) continue;
      if (!entry.isDirectory()) throw Error('动作目录不可读');
      // 不依赖安装记录或扩展进程，卸载后仍可能有无法判断是否已发出的动作。
      const storage = actionStorage({ dataDir: store.dataDir, extensionId });
      await storage.ready();
      if (closed) return;
      storage.recheck();
      const previous = cards.get(extensionId);
      for (const item of storage.records(true)) {
        update(item, true);
        previous?.delete(item.id);
      }
      // 仅补齐断电前已结案、但卡片状态还没写盘的尾差，避免遍历历史消息的正文。
      for (const id of previous ?? []) {
        const current = storage.read(id);
        if (current) update(current, true);
      }
    }
  }

  function ready() {
    if (!loading) loading = restore().then(() => {
      loaded = true;
      changed.clear();
    }).catch(() => { loading = null; }); // 读取失败时不给出不完整的清单，下一次刷新再试。
    return loading;
  }

  async function current() {
    await ready();
    if (!loaded) return undefined;
    const now = clock();
    // 停用中到期、记录刚才被别的程序占用、卡片所在的会话被删，台账都不会再发变化。
    // 只重读这几种，按现在的记录更新卡片和未读。
    for (const entry of [...pending.values()]) {
      const { row, corrupt } = entry;
      if (!corrupt && !expired(row, now) && (!row.roomId || store.getRoom(row.roomId))) continue;
      try {
        const action = reread(row);
        if (!action.corrupt && pending.get(row.id) === entry) update(action);
      } catch { /* 盘上暂不可用，仍不把过期记录列为待批准 */ }
    }
    return [...pending.values()].filter(({ row }) => !expired(row, now));
  }

  // 清单只给最新 100 条。空间角标取同一份投影的全量，不能用分页后的明细数。
  async function count() {
    return (await current())?.length;
  }

  async function list() {
    return (await current())?.sort((a, b) => b.time - a.time || b.row.id.localeCompare(a.row.id))
      .slice(0, 100).map(({ row }) => ({ ...row }));
  }

  function refresh(extensionId) {
    for (const action of checking.values()) {
      if (action.extensionId === extensionId && offline(extensionId) !== pending.has(action.id)) update(action);
    }
  }

  function removed(extensionId) {
    // 已有卡片保留署名。损坏记录没有卡片，重启后也只能按原扩展编号定位。
    for (const { row } of pending.values()) {
      if (row.extensionId === extensionId && !row.roomId) row.name = extensionId;
    }
  }

  return { update, ready, list, count, refresh, removed, close() { closed = true; } };
}

/** 状态刷新覆盖没有加载消息的会话。先等卡片恢复，再读取会话摘要中的权威未读数。 */
export async function pendingState(store, extensions) {
  const extensionActions = await extensions?.waiting?.();
  return {
    pendingApprovalIds: store.listApprovals({ status: 'pending', limit: 200 }).map(a => a.id),
    pendingConfirmationIds: store.pendingConfirmationIds(),
    ...(extensionActions && { extensionActions }),
  };
}
