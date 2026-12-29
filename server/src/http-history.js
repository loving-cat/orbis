/**
 * 翻看聊天记录的只读接口：一页消息、会话里的文件、按内容搜索。
 *
 * 不是这里的接口返回 false，由 http.js 接着找。
 */
import { withoutDeletedAttachments } from './attachments.js';
import { historyPage, roomFiles, searchMessages } from './message-history.js';
import { changedSince, liteMessages } from './message-payload.js';

const IN_ROOM = /^\/api\/rooms\/([^/]+)\/(messages|files)$/;

export async function historyRoutes({ req, res, url, pathname, store, config, send, fail }) {
  if (req.method !== 'GET') return false;
  const ask = (name) => url.searchParams.get(name);

  if (pathname === '/api/search') {
    const limit = Math.min(Math.max(Number(ask('limit')) || 50, 1), 1000);
    send(res, 200, await searchMessages(store, { query: ask('q'), limit }));
    return true;
  }

  const [, roomId, what] = pathname.match(IN_ROOM) ?? [];
  if (!roomId) return false;
  if (!store.getRoom(roomId)) {
    fail(res, 404, 'ROOM_NOT_FOUND', '会话不存在');
    return true;
  }
  if (what === 'files') {
    send(res, 200, { files: await roomFiles(store, roomId) });
    return true;
  }

  const page = historyPage(store, roomId, {
    limit: Math.min(Math.max(Number(ask('limit')) || 100, 1), config.maxMessagesPerRoom),
    before: ask('before'),
    after: ask('after'),
    around: ask('around'),
  });
  if (!page) {
    fail(res, 404, 'MESSAGE_NOT_FOUND', '消息不存在');
    return true;
  }
  const all = page.messages.map(withoutDeletedAttachments);
  // steps=lite：已完成的消息不带步骤，只留 stepCount
  const messages = ask('steps') === 'lite' ? liteMessages(all) : all;
  // since：上次那份回执里的 at，只回这之后变过的
  const since = Number(ask('since'));
  send(res, 200, { ...page, messages, ...(since > 0 && changedSince(messages, since)), at: Date.now() });
  return true;
}
