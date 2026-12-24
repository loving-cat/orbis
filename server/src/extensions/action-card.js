/** 把已持久化的动作投影到一条兼容旧 App 的系统消息。正文和事件都不含附件、载荷或预览。 */
import { actionNeedsUser, actionText as short, openAction } from './action-contract.js';

const STATUS = Object.freeze({
  pending: '待批准', denied: '已拒绝', approved: '已批准，等待执行', executing: '执行中',
  done: '已完成', failed: '执行失败', unknown: '结果不明，等待核对', cancelled: '已取消', expired: '已过期',
});

const line = value => value.replace(/[\r\n]+/g, ' ');

function description(meta) {
  const { status, summary, title, name, target, needsUser, message, url } = meta;
  const advice = needsUser ? '请用新版 App，或在电脑的扩展页处理' : '';
  return [
    (STATUS[status] ?? '等待确认') + '：' + line(summary || title),
    line(name) + ' · ' + line(target),
    [line(message || url), advice].filter(Boolean).join(' · '),
  ].filter(Boolean).join('\n');
}

/** 启动时只核对还没结束的卡片。台账已写、消息尚未落盘时，不能一直显示待批准。 */
export function openCards(store) {
  const pending = new Map();
  for (const messages of store.messages?.values() ?? []) {
    for (const { id, meta } of messages) {
      if (!meta?.extensionActionId || id !== 'ext_' + meta.extensionActionId || !openAction(meta.status)) continue;
      if (!pending.has(meta.extensionId)) pending.set(meta.extensionId, new Set());
      pending.get(meta.extensionId).add(meta.extensionActionId);
    }
  }
  return pending;
}

/** 会话只有两个合法落点。已发过的优先原地更新，隐藏群恢复显示也不搬回去。 */
export function actionMessage(store, action, manifest, now) {
  const { id, extensionId, status } = action;
  const key = 'ext_' + id;
  const needsUser = actionNeedsUser(action);
  const related = action.roomId ? store.getRoom?.(action.roomId) : null;
  const chief = store.mainBot?.();
  const dm = chief && store.findDm?.(chief.id);
  let room = [related, dm].find(r => r && store.getMessage(r.id, key));
  const current = room && store.getMessage(room.id, key);
  const name = current?.meta?.name || manifest?.name || extensionId;
  const summary = short(action.summary, 250), message = short(action.message, 300);
  const expiresAt = action.expiresAt ?? null;
  if (action.corrupt) {
    // 损坏后不能沿用卡片里旧的目标和摘要。记录里没有会话，逐个会话找出来撤掉，不改台账。
    for (const roomId of store.messages?.keys() ?? []) {
      if (store.deleteMessage(roomId, key)) room = store.getRoom(roomId);
    }
  } else if (current || needsUser) {
    room ??= related && !related.hidden ? related : (dm ?? (chief && store.ensureDm(chief.id)));
    if (room) {
      const meta = {
        extensionActionId: id, extensionId, name, status, needsUser, manual: action.manual === true,
        title: current?.meta?.title || manifest?.actions?.[action.type]?.title || action.type,
        target: short(action.target, 120), summary, message, url: action.url || '',
        runAt: action.runAt ?? null, expiresAt,
      };
      const patch = { text: description(meta), authorName: name, meta };
      if (!current) store.appendMessage({ id: key, roomId: room.id, authorType: 'system', ...patch });
      else if (current.text !== patch.text || current.authorName !== name || JSON.stringify(current.meta) !== JSON.stringify(meta)) {
        // 卡片不换编号。仅再次需要用户处理时跨过已读位，启动重放不能制造新未读。
        if (needsUser && !current.meta?.needsUser) patch.doneAt = Math.max(now, (room.lastReadAt || 0) + 1);
        store.updateMessage(room.id, key, patch);
      }
    }
  }
  const roomId = action.corrupt ? null : room?.id ?? null;
  return { row: { extensionId, id, name, roomId, summary, status, expiresAt }, needsUser, message, room };
}
