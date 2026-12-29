/**
 * 会话记忆的接口：GET 看，PUT 用户改，POST /refresh 重新整理。
 *
 * 不是这里的接口返回 false，由 http.js 接着找。
 */
import { readBody } from './http-body.js';
import { currentMemory, MEMORY_WINDOW, reloadMemorySessions } from './memory-persistence.js';
import { MAX_MEMORY_SUMMARY_CHARS } from './memory-policy.js';

const MEMORY = /^\/api\/rooms\/([^/]+)\/memory(\/refresh)?$/;

const joined = (...parts) => parts.filter(Boolean).join('\n\n');

/**
 * 新 App 看 notes（手写的）和 auto（自动整理的）。
 * 旧 App 只认一整份：summary 是两段合在一起，manual 表示里面有手写的。
 */
function view(rec, botId) {
  const { notes = '', text = '', savedSummary, at = null, count = null, stale, error = null } = rec ?? {};
  return {
    botId, at, count, stale: stale === true, error,
    notes, auto: text, savedAuto: savedSummary,
    summary: joined(notes, text), savedSummary: savedSummary && joined(notes, savedSummary), manual: Boolean(notes),
  };
}

/** 请求里要改哪几段。旧 App 发来的整份都算手写的，自动整理从头记。 */
function editOf({ notes, auto, summary }) {
  if (notes === undefined && auto === undefined) return { notes: summary, text: '' };
  return { ...(notes !== undefined && { notes }), ...(auto !== undefined && { text: auto }) };
}

export async function memoryRoutes({ req, res, url, pathname, runner, store, send, fail }) {
  const [, roomId, refresh] = pathname.match(MEMORY) ?? [];
  if (!roomId || !(refresh ? ['POST'] : ['GET', 'PUT']).includes(req.method)) return false;
  const reply = (body) => { send(res, 200, body); return true; };
  const refuse = (status, code, text) => { fail(res, status, code, text); return true; };

  const room = store.getRoom(roomId);
  if (!room) return refuse(404, 'ROOM_NOT_FOUND', '会话不存在');
  const body = req.method === 'GET' ? { botId: url.searchParams.get('botId') } : await readBody(req);
  const requested = typeof body.botId === 'string' ? body.botId : '';
  const botId = requested || room.botIds?.[0] || null;
  if (!botId) return refuse(400, 'ROOM_HAS_NO_BOT', '会话里没有 bot');
  if (requested && !(room.botIds ?? []).includes(requested)) return refuse(400, 'BOT_NOT_IN_ROOM', '这个 bot 不在会话里');
  const limit = runner?.constructor?.MEMORY_WINDOW ?? MEMORY_WINDOW;

  if (req.method === 'GET') return reply(view(currentMemory(store, room, botId, limit), botId));

  if (refresh) {
    const incremental = body.incremental === true;
    return reply(view(await runner.summarizeMemory(roomId, botId, { force: !incremental, incremental }), botId));
  }

  const edit = editOf(body);
  for (const [part, value] of Object.entries(edit)) {
    if (typeof value !== 'string') return refuse(400, 'INVALID_SUMMARY', '记忆必须是字符串');
    edit[part] = value.trim();
    // 超限直接拒绝，不悄悄截断：存得进去的就要能完整进系统提示
    if (edit[part].length > MAX_MEMORY_SUMMARY_CHARS) {
      return refuse(400, 'SUMMARY_TOO_LONG', `记忆最多 ${MAX_MEMORY_SUMMARY_CHARS} 字（当前 ${edit[part].length} 字）`);
    }
  }
  if (!store.editMemory(roomId, botId, edit)) return refuse(500, 'MEMORY_SAVE_FAILED', '记忆未保存');
  // 系统提示是建会话时算好的，重建才用得上新的。重建期间也可能有下一次保存，按此刻存着的作答
  const version = store.memoryVersionFor(roomId, botId);
  try { await reloadMemorySessions(runner, room, botId); }
  catch (err) { if (version === store.memoryVersionFor(roomId, botId)) throw err; }
  return reply({ ok: true, ...view(currentMemory(store, room, botId, limit, { emptyStale: false }), botId) });
}
