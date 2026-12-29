/**
 * 会话的旧消息存档：`rooms/<会话>.archive.jsonl`，一行一条，旧的在前，只往后加，写进去就不再改。
 *
 * 日常读写的是 `rooms/<会话>.json` 里最近那些，装不下的挪到这里，不删。
 * 只有往上翻、搜索、列文件时才来读。按块读，不把整份装进内存，也不留索引。
 * 数过的条数和后来点的表情记在 state.json 里，存档再大也不用为它们整份重读、重写。
 */
import fs from 'node:fs';
import path from 'node:path';

export const ARCHIVE_SUFFIX = '.archive.jsonl';

const CHUNK = 256 * 1024;
const NEWLINE = 10;

/** id 固定写在最前面，按 id 找时只认行首，不用逐行解析。 */
const lineOf = (msg) => `${JSON.stringify({ id: msg.id, ...msg })}\n`;

/** 把一块拆成一行行，新的在前。at 是这一行在文件里的起点。 */
export function* linesOf({ at, block }) {
  for (let stop = block.length; stop > 0;) {
    const start = stop < 2 ? 0 : block.lastIndexOf(NEWLINE, stop - 2) + 1;
    yield { at: at + start, raw: block.subarray(start, stop) };
    stop = start;
  }
}

/** 一块里含有这段原文的行，新的在前。整块地找，不含的行不拆出来。 */
export function* linesWith({ at, block }, bytes) {
  for (let i = block.lastIndexOf(bytes); i >= 0;) {
    const start = block.lastIndexOf(NEWLINE, i) + 1;
    yield { at: at + start, raw: block.subarray(start, block.indexOf(NEWLINE, i) + 1 || block.length) };
    i = start ? block.lastIndexOf(bytes, start - 1) : -1;
  }
}

export class MessageArchive {
  #dir;
  #notes;

  /**
   * @param {string|null} dir 会话目录；null（内存模式）时什么都不存
   * @param {Record<string, {size: number, lines: number, reactions: object}>} [notes]
   *   有存档的会话各一份：数到文件的哪里、到那里有几条、后来改过的表情。跟着 state.json 存盘
   */
  constructor(dir, notes = {}) {
    this.#dir = dir;
    this.#notes = notes;
  }

  #note(roomId) {
    return this.#notes[roomId] ??= { size: 0, lines: 0, reactions: {} };
  }

  /** 一行变成消息，表情以后来改过的为准。写到一半断电留下的半行读不出来，按没有处理。 */
  read(roomId, raw) {
    try {
      const msg = JSON.parse(raw.toString('utf8'));
      return { ...msg, ...this.#notes[roomId]?.reactions?.[msg.id] };
    } catch {
      return null;
    }
  }

  #file(roomId) {
    return path.join(this.#dir, `${roomId}${ARCHIVE_SUFFIX}`);
  }

  #size(roomId) {
    return this.#dir ? fs.statSync(this.#file(roomId), { throwIfNoEntry: false })?.size ?? 0 : 0;
  }

  /** 文件里 from 到 to 的这一段，后面接上 rest。 */
  #bytes(roomId, from, to, rest = Buffer.alloc(0)) {
    const fd = fs.openSync(this.#file(roomId), 'r');
    try {
      const buf = Buffer.allocUnsafe(to - from + rest.length);
      const got = fs.readSync(fd, buf, 0, to - from, from);
      return buf.subarray(0, got + rest.copy(buf, got));
    } finally {
      fs.closeSync(fd);
    }
  }

  /** 加到末尾。写不进去就抛，并退回原来的长度，调用方据此先不裁剪。 */
  append(roomId, messages) {
    if (!this.#dir || !messages.length) return;
    const file = this.#file(roomId);
    const size = this.#size(roomId);
    // 末尾是半行就先换行，别把新的一条接在它后面
    const torn = size > 0 && this.#bytes(roomId, size - 1, size)[0] !== NEWLINE;
    try {
      fs.appendFileSync(file, (torn ? '\n' : '') + messages.map(lineOf).join(''));
    } catch (err) {
      try { fs.truncateSync(file, size); } catch { /* 原来就没有这个文件 */ }
      throw err;
    }
    this.#note(roomId);
  }

  /** 从 end 往前一块块给，新的在前。每块都是完整的若干行，at 是它在文件里的起点。 */
  *blocks(roomId, end = this.#size(roomId)) {
    let rest = Buffer.alloc(0);
    for (let pos = end; pos > 0;) {
      const from = Math.max(0, pos - CHUNK);
      const buf = this.#bytes(roomId, from, pos, rest);
      // 开头不完整的那一行留给前一块
      const cut = from > 0 ? buf.indexOf(NEWLINE) + 1 : 0;
      if (cut < buf.length) yield { at: from + cut, block: buf.subarray(cut) };
      rest = buf.subarray(0, cut);
      pos = from;
    }
  }

  /** 从 start 往后逐行给，旧的在前。 */
  *forward(roomId, start = 0) {
    const size = this.#size(roomId);
    let rest = Buffer.alloc(0);
    for (let pos = start; pos < size;) {
      const next = Math.min(size, pos + CHUNK);
      const buf = Buffer.concat([rest, this.#bytes(roomId, pos, next)]);
      let from = 0;
      for (let nl = buf.indexOf(NEWLINE); nl >= 0; nl = buf.indexOf(NEWLINE, from)) {
        yield { at: pos - rest.length + from, raw: buf.subarray(from, nl + 1) };
        from = nl + 1;
      }
      rest = buf.subarray(from);
      pos = next;
    }
    if (rest.length) yield { at: size - rest.length, raw: rest };
  }

  /** 逐条给消息，新的在前；给了 at 就只给那一行之前的。 */
  *older(roomId, at) {
    for (const part of this.blocks(roomId, at)) {
      for (const { raw } of linesOf(part)) {
        const msg = this.read(roomId, raw);
        if (msg) yield msg;
      }
    }
  }

  /** at 那一行之后的消息，旧的在前。 */
  *newer(roomId, at) {
    for (const line of this.forward(roomId, at)) {
      const msg = line.at > at && this.read(roomId, line.raw);
      if (msg) yield msg;
    }
  }

  /** 这条消息那一行的起点，没有就是 -1。 */
  locate(roomId, id) {
    const head = Buffer.from(`{"id":${JSON.stringify(id)}`);
    for (const part of this.blocks(roomId)) {
      for (const { at, raw } of linesWith(part, head)) if (raw.indexOf(head) === 0) return at;
    }
    return -1;
  }

  /** 按 id 取一条。已经知道它那一行的起点，就把 at 也给上，不用再找。 */
  find(roomId, id, at = this.locate(roomId, id)) {
    return at < 0 ? null : this.read(roomId, this.forward(roomId, at).next().value.raw);
  }

  /** 一共多少条。只数上次之后加的；文件比记的短（换回了旧备份）就从头数。 */
  count(roomId) {
    const note = this.#notes[roomId];
    if (!note) return 0;
    try {
      const size = this.#size(roomId);
      let { size: from, lines } = size < note.size ? { size: 0, lines: 0 } : note;
      if (from < size) {
        for (const { raw } of this.forward(roomId, from)) if (raw.length > 1 && raw.at(-1) === NEWLINE) lines += 1;
      }
      Object.assign(note, { size, lines });
    } catch { /* 只拿来显示条数，读不出来不挡着列会话 */ }
    return note.lines;
  }

  /** 记下一条旧消息现在的表情。一个不剩时，存档那一行自己带着表情的才要记。 */
  react(roomId, { id, reactions, updatedAt }) {
    const later = this.#note(roomId).reactions;
    delete later[id];
    if (reactions || this.find(roomId, id).reactions) later[id] = { reactions: reactions ?? {}, updatedAt };
  }

  remove(roomId) {
    delete this.#notes[roomId];
    if (!this.#dir) return;
    try { fs.rmSync(this.#file(roomId), { force: true }); } catch { /* 正被占用：留给 orbis prune-orphans 收 */ }
  }

  /** 上次退出时写完存档、还没来得及写会话文件的话，两边会重复：从日常列表里去掉。 */
  settle(roomId, list) {
    const last = this.older(roomId).next().value;
    if (last) this.#note(roomId);
    const upto = last ? list.findIndex((m) => m?.id === last.id) + 1 : 0;
    if (!upto) return;
    const archived = new Set();
    for (const msg of this.older(roomId)) {
      if (archived.size >= upto) break;
      archived.add(msg.id);
    }
    list.splice(0, upto, ...list.slice(0, upto).filter((m) => !archived.has(m?.id)));
  }
}
