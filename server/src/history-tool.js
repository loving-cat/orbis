/**
 * 「看聊天记录」工具：读最近的，或者按词、按时间在全部记录里找。
 */
import { defineTool } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';

import { findMessages } from './message-history.js';

const MAX_MESSAGES = 120;
const MAX_CHARS = 700;

const reply = (text, extra = {}) => ({ content: [{ type: 'text', text }], details: {}, ...extra });
const two = (n) => String(n).padStart(2, '0');

/** 今天只写时分，跨天带日期，跨年再带年份：模型据此判断是哪天的事。 */
function stamp(at) {
  const d = new Date(Number(at) || 0);
  const today = new Date();
  const time = `${two(d.getHours())}:${two(d.getMinutes())}`;
  if (d.toDateString() === today.toDateString()) return `[${time}]`;
  const year = d.getFullYear() === today.getFullYear() ? '' : `${d.getFullYear()}-`;
  return `[${year}${two(d.getMonth() + 1)}-${two(d.getDate())} ${time}]`;
}

/**
 * 「2026-11-20」「11-20 14:00」「14:00」都认，按本机时间；认不出来返回 null。
 * 没写时分时，end 取那天的最后一刻。
 */
export function timeOf(text, { end = false, now = new Date() } = {}) {
  const m = /^(?:(?:(\d{4})[-/.])?(\d{1,2})[-/.](\d{1,2}))?[T\s]*(?:(\d{1,2}):(\d{2}))?$/.exec(String(text ?? '').trim());
  if (!m?.[0]) return null;
  const [, year, month, day, hour, minute] = m.map((part) => (part === undefined ? undefined : Number(part)));
  const at = new Date(
    year ?? now.getFullYear(), (month ?? now.getMonth() + 1) - 1, day ?? now.getDate(),
    hour ?? (end ? 23 : 0), minute ?? (end ? 59 : 0), end ? 59 : 0, end ? 999 : 0,
  );
  // 没写年份又落在以后，说的是去年
  if (month && !year && at.getTime() > now.getTime() + 24 * 60 * 60 * 1000) at.setFullYear(at.getFullYear() - 1);
  return at.getTime();
}

/** 太长只给一段；带着词来找的，给命中处附近那段。 */
function clip(text, word) {
  const body = String(text ?? '').trim();
  const at = word ? body.toLowerCase().indexOf(word) : 0;
  const from = at > MAX_CHARS / 2 ? at - MAX_CHARS / 2 : 0;
  const to = from + MAX_CHARS;
  return `${from ? '…' : ''}${body.slice(from, to)}${to < body.length ? '…' : ''}`;
}

function lineOf(msg, word) {
  const who = msg.authorType === 'user' ? '用户' : msg.authorName;
  const files = (msg.attachments ?? []).map((a) => a?.relPath || a?.name).filter(Boolean);
  return `${stamp(msg.createdAt)}${who}: ${clip(msg.text, word)}${files.length ? `〔附件：${files.join('、')}〕` : ''}`;
}

export function buildHistoryTool({ store, roomId }) {
  /** "here"、真实 id、部门名字都认：模型三种写法都用过 */
  const roomOf = (raw) => {
    if (['', 'here', '当前会话', '本会话'].includes(raw)) return roomId ? store.getRoom(roomId) : null;
    const name = raw.toLowerCase();
    return store.getRoom(raw) ?? store.listRooms().find((r) => String(r.name ?? '').trim().toLowerCase() === name) ?? null;
  };

  return defineTool({
    name: 'read_department',
    label: '看聊天记录',
    promptSnippet: '读某个部门或当前会话的聊天记录（带时间标签），给 query / since / until 就在全部历史里找。查本会话传 groupId="here"；用户问「今天聊了什么」「上个月那份文案」时直接用它，不要用 bash 翻磁盘。',
    description:
      '读某个部门（群）或当前会话（含私聊）的聊天记录（带时间标签）。\n'
      + '不带条件 = 最近的几十条。用户提到以前聊过的事、以前给过的文件，而你手上没有时，'
      + '用 query 在全部历史里找，正文和附件名都会搜；找到后想看前后文，再用 since / until 读那段时间。\n'
      + '不要用 bash 去翻磁盘上的会话文件 —— 那些文件模型看不到，还容易改坏。\n'
      + 'groupId 可以传：① "here"（当前会话，无论私聊还是群聊）；② 真实 roomId；'
      + '③ 部门/会话名称（按名字精确匹配，首尾空格忽略）。',
    parameters: Type.Object({
      groupId: Type.String({
        description: '部门/会话：传 "here" 表示当前会话；也可以给 roomId 或部门名称',
      }),
      query: Type.Optional(Type.String({ description: '要找的词，空格隔开的几个词都要出现。用一两个最特别的词，不要整句话' })),
      since: Type.Optional(Type.String({ description: '从什么时候起，如 2026-11-20 或 2026-11-20 14:00' })),
      until: Type.Optional(Type.String({ description: '到什么时候止，写法同上；只写日期就包含那一整天' })),
      limit: Type.Optional(Type.Number({ description: `最多多少条，默认 30（上限 ${MAX_MESSAGES}）` })),
    }),
    execute: async (_toolCallId, { groupId, query, since, until, limit }) => {
      const room = roomOf(String(groupId ?? '').trim());
      if (!room) {
        return reply(
          `找不到会话「${groupId}」。可以传 "here" 表示当前会话，或先用 list_departments 看部门名。`,
          { isError: true },
        );
      }
      const from = since ? timeOf(since) : 0;
      const to = until ? timeOf(until, { end: true }) : Infinity;
      if (from === null || to === null) {
        return reply(`看不懂时间「${from === null ? since : until}」，写成 2026-11-20 或 2026-11-20 14:00。`, { isError: true });
      }
      const cap = Math.min(Math.max(Number(limit) || 30, 1), MAX_MESSAGES);
      const wanted = String(query ?? '').trim();
      if (!wanted && !since && !until) {
        const recent = store.listMessages(room.id, { limit: cap });
        if (!recent.length) return reply(`「${room.name}」还没有消息`);
        return reply(`「${room.name}」最近 ${recent.length} 条：\n${recent.map((m) => lineOf(m)).join('\n')}`);
      }
      const found = await findMessages(store, room.id, { query: wanted, since: from, until: to, limit: cap });
      if (!found.length) return reply(`「${room.name}」里没有找到${wanted ? `「${wanted}」` : '这段时间的消息'}。换个词，或放宽时间再试。`);
      const word = wanted.toLowerCase().split(/\s+/)[0];
      const more = found.length === cap ? '，更早的还有，用 until 往前找' : '';
      return reply(`「${room.name}」里找到 ${found.length} 条（旧的在前${more}）：\n${found.reverse().map((m) => lineOf(m, word)).join('\n')}`);
    },
  });
}
