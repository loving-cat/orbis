/**
 * 翻看会话的全部记录：先是日常列表，再接着读存档，调用方看不出分界。
 */
import { setImmediate as pause } from 'node:timers/promises';

import { withoutDeletedAttachments } from './attachments.js';
import { linesOf, linesWith } from './message-archive.js';

const DAY = 24 * 60 * 60 * 1000;
const EXCERPT = 100;

/** 开新会话时留在聊天里的那一行，用它认出从哪里重新开始 */
export const NEW_SESSION = 'new_session';
export const sinceNewSession = (messages) => messages.slice(messages.findLastIndex((m) => m.meta?.via === NEW_SESSION) + 1);

const recent = (store, roomId) => store.messages.get(roomId) ?? [];

/** 派活过程这类内部消息，界面上不显示，翻页和搜索也跳过 */
const shown = (m) => Boolean(m) && m.meta?.internal !== true;

/** 进度回执、压缩和开新会话的提示不是谁说的话，搜索不算 */
const spoken = (m) => shown(m) && m.meta?.progress !== true && m.kind !== 'compact' && m.meta?.via !== NEW_SESSION;

function* newestFirst(list) {
  for (let i = list.length - 1; i >= 0; i -= 1) yield list[i];
}

function* chain(...sources) {
  for (const source of sources) yield* source;
}

/** 这条消息，以及它两头的消息；没有这条返回 null。 */
function locate(store, roomId, id) {
  const { archive } = store;
  const list = recent(store, roomId);
  const i = list.findIndex((m) => m.id === id);
  if (i >= 0) {
    return {
      message: list[i],
      older: () => chain(newestFirst(list.slice(0, i)), archive.older(roomId)),
      newer: () => list.slice(i + 1),
    };
  }
  const at = archive.locate(roomId, id);
  return at < 0 ? null : {
    message: archive.find(roomId, id, at),
    older: () => archive.older(roomId, at),
    newer: () => chain(archive.newer(roomId, at), list),
  };
}

function take(source, limit) {
  const page = [];
  for (const msg of source) {
    if (!shown(msg)) continue;
    if (page.length === limit) return { page, more: true };
    page.push(msg);
  }
  return { page, more: false };
}

/**
 * 取一页，旧的在前，最多 limit 条。不给位置就是最近的；before / after / around 给消息 id，around 连它自己一起算。
 * 返回里的 older / newer 是接着往那头翻时要带的 id，null = 到头了。
 */
export function historyPage(store, roomId, { limit, before = null, after = null, around = null }) {
  const id = before || after || around;
  if (!id) {
    // 最近这页连内部消息一起给：App 靠它撤掉手上已经收走的过程
    const messages = store.listMessages(roomId, { limit });
    const more = messages.length < recent(store, roomId).length || store.archive.count(roomId) > 0;
    return { messages, older: more ? messages[0].id : null };
  }
  const spot = locate(store, roomId, id);
  if (!spot) return null;
  const up = after ? null : take(spot.older(), around ? Math.floor(limit / 2) : limit);
  const down = before ? null : take(spot.newer(), around ? limit - 1 - (up?.page.length ?? 0) : limit);
  const messages = [...(up?.page.reverse() ?? []), ...(around ? [spot.message] : []), ...(down?.page ?? [])];
  return {
    messages,
    ...(up && { older: up.more ? messages[0].id : null }),
    ...(down && { newer: down.more ? messages.at(-1).id : null }),
  };
}

/** 空格隔开的几个词都要出现，不分大小写。 */
const wordsOf = (query) => String(query ?? '').toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);

/** 搜的是正文和附件名。 */
const textOf = (m) => [m.text ?? '', ...(m.attachments ?? []).map((a) => a?.name ?? '')].join('\n');

const hasAll = (text, words) => words.every((word) => text.includes(word));

/** 在整块原文里粗筛一个词：英文字母不分大小写，别的按字节比。é、я 的大小写从字节上看不出来，不筛。 */
function roughly(word) {
  const rest = word.replace(/[a-z]/g, '');
  if (rest !== rest.toUpperCase()) return [];
  return [new RegExp(Buffer.from(word).toString('latin1').replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'), 'i')];
}

/** 在一个会话里按词和时间找，新的在前，最多 limit 条。 */
export async function findMessages(store, roomId, { query = '', since = 0, until = Infinity, limit = 50 } = {}) {
  const words = wordsOf(query);
  // 存档先在原文里粗筛：一整块里没有就跳过，那一行里有才解析
  const escaped = words.map((word) => JSON.stringify(word).slice(1, -1));
  const rough = escaped.flatMap(roughly);
  const found = [];
  const keep = (m) => {
    if (!spoken(m) || m.createdAt < since || m.createdAt > until) return;
    const msg = withoutDeletedAttachments(m);
    if (hasAll(textOf(msg).toLowerCase(), words)) found.push(msg);
  };
  for (const msg of newestFirst(recent(store, roomId))) {
    if (found.length >= limit) return found;
    keep(msg);
  }
  for (const part of store.archive.blocks(roomId)) {
    if (found.length >= limit) break;
    await pause();
    const text = part.block.toString('latin1');
    if (!rough.every((word) => word.test(text))) continue;
    for (const { raw } of linesOf(part)) {
      if (found.length >= limit) break;
      if (words.length && !hasAll(raw.toString('utf8').toLowerCase(), escaped)) continue;
      const msg = store.archive.read(roomId, raw);
      // 个别消息会被挪动位置，多看一天再停
      if (msg?.createdAt < since - DAY) return found;
      keep(msg);
    }
  }
  return found;
}

/** 命中处前后的一小段，换行压成空格。 */
function excerpt(msg, words) {
  const text = textOf(msg).replace(/\s+/g, ' ').trim();
  const from = Math.max(0, text.toLowerCase().indexOf(words[0]) - 20);
  const to = from + EXCERPT;
  return `${from > 0 ? '…' : ''}${text.slice(from, to)}${to < text.length ? '…' : ''}`;
}

/** 在所有会话里找，新的在前。more = 更早的还有，加大 limit 再要。 */
export async function searchMessages(store, { query, limit }) {
  const words = wordsOf(query);
  if (!words.length) return { hits: [], more: false };
  const all = [];
  for (const room of store.listRooms()) {
    all.push(...await findMessages(store, room.id, { query, limit: limit + 1 }));
    // 找完一个会话就只留最新的这些，不全攒在内存里
    all.sort((a, b) => b.createdAt - a.createdAt).splice(limit + 1);
    await pause();
  }
  return {
    hits: all.slice(0, limit).map((m) => ({
      roomId: m.roomId,
      id: m.id,
      at: m.createdAt,
      authorType: m.authorType,
      authorId: m.authorId,
      authorName: m.authorName,
      text: excerpt(m, words),
    })),
    more: all.length > limit,
  };
}

/** 带附件的消息，存档的那一行里一定有这段 */
const FILES = Buffer.from('"attachments":[{');

/** 存档里带附件的消息，一块一批，新的在前。没带附件的不解析。 */
function* archivedWithFiles(store, roomId) {
  for (const part of store.archive.blocks(roomId)) {
    yield Array.from(linesWith(part, FILES), ({ raw }) => store.archive.read(roomId, raw));
  }
}

/** 会话里出现过的全部附件，新的在前。只给资料库用得到的几项，文件再多也传得快。 */
export async function roomFiles(store, roomId) {
  const files = [];
  const collect = (msg) => {
    if (!shown(msg)) return;
    for (const file of withoutDeletedAttachments(msg).attachments ?? []) {
      if (!file?.id) continue;
      const { id, name, mime, kind, size, relPath } = file;
      files.push({ id, name, mime, kind, size, relPath, fromUser: msg.authorType === 'user' });
    }
  };
  for (const msg of newestFirst(recent(store, roomId))) collect(msg);
  for (const messages of archivedWithFiles(store, roomId)) {
    messages.forEach(collect);
    await pause();
  }
  return files;
}

/** 全部会话里带附件的消息，一批批给。算附件引用用，读不出来就抛。 */
export function* messagesWithFiles(store) {
  yield* store.messages.values();
  for (const room of store.listRooms()) yield* archivedWithFiles(store, room.id);
}
