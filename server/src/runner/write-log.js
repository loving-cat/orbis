/**
 * 谁在什么时候动过工作目录。
 *
 * 几个 Bot 共用一个目录同时干活，收尾时靠"开跑前后目录对比"收附件、列改动，
 * 别人在这段时间写的也会对比出来：挂错人，自己的还会被挤出名额。
 * 这里记下每个 Bot 会写文件的工具什么时候在跑，收尾时拿文件时间一对，就知道是谁写的。
 *
 * ★ 说不清的留着（漏带一份用户就拿不到了），但排在确定是自己的后面：附件有上限，不能反过来挤掉自己的。
 */
import path from 'node:path';
import { TOOL_SPECS } from '../capabilities.js';
import { ACTION } from '../grants.js';
import { shells } from '../shells.js';
import { parseLaneKey, sessionKey, sessionLaneKey } from './session-keys.js';

/** 文件时间和本进程时钟对不齐的余量 */
const SLACK_MS = 50;
const MAX_ROWS = 4000;
const MAX_TEXT = 8000;

/** 每个 runner 一份：rows 按开始先后排；horizon 之前结束的已经清掉，那时候的事说不清 */
const logs = new WeakMap();

/** 没登记的工具（外部的、以后新加的）按会写算：漏记自己的一笔，自己的文件就会被当成别人的 */
const mayWrite = (tool) => !Object.hasOwn(TOOL_SPECS, tool) || TOOL_SPECS[tool].mutating === true;

/** 调用返回之后文件才落盘的：浏览器下载、桌面软件导出、外部工具转去后台做 */
const landsLate = (tool) => (Object.hasOwn(TOOL_SPECS, tool)
  ? [ACTION.netFetch, ACTION.desktopInput].includes(TOOL_SPECS[tool].action) : /^(mcp|ext)__/.test(tool));

const fold = (text) => String(text).replace(/\\ /g, ' ').replace(/\\/g, '/').toLowerCase();
const baseName = (file) => file.slice(file.lastIndexOf('/') + 1);
const words = (value, depth = 0) => {
  if (typeof value === 'string') return [value];
  return value && typeof value === 'object' && depth < 4 ? Object.values(value).flatMap((v) => words(v, depth + 1)) : [];
};

/** 这次调用写哪儿：参数里给了目标的是相对路径（可能是目录），否则 null；text 留着看它点没点过某个文件名 */
function aim(tool, args, root) {
  const target = Object.hasOwn(TOOL_SPECS, tool) ? TOOL_SPECS[tool].target : null;
  const to = target?.kind === 'path' ? target.fields.map((k) => args?.[k]).find((v) => v && typeof v === 'string') : null;
  return {
    path: to ? fold(path.relative(root, path.resolve(root, to))) : null,
    text: fold((to ?? words(args).join('\n')).slice(0, MAX_TEXT)),
  };
}

/** 话里有没有提到这个文件名（`大数据.md`、`数据.md.bak` 都不算提到 `数据.md`） */
function mentions(text, file) {
  const name = baseName(file);
  for (let i = text.indexOf(name); i >= 0; i = text.indexOf(name, i + 1)) {
    const rest = text.slice(i + name.length, i + name.length + 2);
    if (!/[\p{L}\p{N}_.-]/u.test(text[i - 1] ?? ' ') && !/^(?:[\p{L}\p{N}_-]|\.[\p{L}\p{N}])/u.test(rest)) return true;
  }
  return false;
}

/**
 * 开一轮的记录。
 *
 * @param {object} runner
 * @param {object} p
 * @param {string} p.root 这一轮的工作目录；不同目录（子任务副本）互不相干
 * @param {string} p.lane 泳道键
 * @param {object|null} [p.parent] 等着这一轮要结果的那一轮（同步派活）：这一轮写的也算它的
 */
export function openWrites(runner, { root, lane, parent = null }) {
  if (!logs.has(runner)) logs.set(runner, { rows: [], horizon: 0 });
  const log = logs.get(runner);
  // 临时换模型（#fb）还是同一个人在干同一件事
  const turn = { owner: sessionLaneKey(parseLaneKey(lane)), root, parent };
  const open = [];
  const isMine = (row) => {
    for (let t = row.turn; t; t = t.parent) if (t.owner === turn.owner) return true;
    return false;
  };

  return {
    /** 交给下一手当 `parent` */
    turn,

    /** 会话事件原样喂进来，只看工具的开始和结束 */
    note({ type, toolName, toolCallId = null, args }) {
      if (type === 'tool_execution_start' && mayWrite(toolName)) {
        const row = { turn, tool: toolName, id: toolCallId, late: landsLate(toolName), start: Date.now(), end: null, ...aim(toolName, args, root) };
        open.push(row);
        log.rows.push(row);
        const oldest = log.rows.length > MAX_ROWS ? log.rows.findIndex((r) => r.end !== null) : -1;
        if (oldest >= 0) log.horizon = Math.max(log.horizon, log.rows.splice(oldest, 1)[0].end);
      } else if (type === 'tool_execution_end') {
        const same = open.filter((r) => r.id === toolCallId && r.tool === toolName);
        const row = same.at(-1);
        if (row) { row.end = Date.now(); open.splice(open.indexOf(row), 1); }
      }
    },

    /** 这一轮结束：被中止时没等到结束事件的，到这里为止 */
    close() {
      for (const row of open.splice(0)) row.end = Date.now();
    },

    /**
     * `since` 之后有没有别人动过手；没有就返回 null，调用方什么都不用筛。
     *
     * @param {number} since 开跑前那份快照是什么时候拍的
     */
    judge(since) {
      const now = Date.now();
      const rows = log.rows.filter((r) => r.turn.root === root && (r.end ?? now) >= since - SLACK_MS);
      const mine = new Set(rows.filter(isMine));
      if (mine.size === rows.length) return null;

      // 自己（和替自己干活的人）放在后台跑的命令，活多久就算在写多久
      const lanes = new Set([turn, ...[...mine].map((r) => r.turn)].map(({ owner }) => {
        const { roomId, botId } = parseLaneKey(owner);
        return sessionKey(roomId, botId);
      }));
      for (const s of shells.shells.values()) {
        if (!lanes.has(sessionKey(s.roomId, s.botId))) continue;
        const row = { path: null, text: fold(s.command), start: s.startedAt, end: s.running ? null : (s.endedAt ?? null) };
        rows.push(row);
        mine.add(row);
      }

      const active = (r, t) => t >= r.start - SLACK_MS && t <= ((r.late && mine.has(r) ? null : r.end) ?? now) + SLACK_MS;
      /** 这次调用有没有可能写到这个文件。自己的放宽到同名就算，免得路径写法不同认不出来 */
      const reaches = (r, file) => !r.path || r.path === file || file.startsWith(`${r.path}/`)
        || (mine.has(r) && baseName(r.path) === baseName(file));

      /** 这个时刻落笔的是谁。证据分三档，听更硬的：写文件工具写的就是它 > 命令里点了名 > 当时在跑 */
      const at = (t, file) => {
        if (t <= log.horizon) return 'unsure';
        const named = (r) => mentions(r.text, file);
        const near = rows.filter((r) => active(r, t) && reaches(r, file));
        const who = [near.filter((r) => r.path === file), near.filter(named), near].find((l) => l.length) ?? [];
        const own = who.filter((r) => mine.has(r)).length;
        if (own) return own === who.length ? 'mine' : 'unsure';
        // 当时只有别人在跑，可他没提、我点名写过：批量格式化，或者我留下的活写完得晚
        return !who.length || (!who.some(named) && [...mine].some(named)) ? 'unsure' : 'theirs';
      };

      return {
        /** 自己用写文件的工具写过它（后来被别人改写也算改过） */
        wrote: (rel) => [...mine].some((r) => r.path === fold(rel)),

        /**
         * 这个文件是谁写的：`mine` / `theirs` / `unsure`。
         *
         * 改名、解压会留下旧的修改时间，所以还要看状态时间（ctime），两个都说是别人才算别人的。
         *
         * @param {string} rel 相对工作目录的路径
         * @param {{mtime:number, ctime:number}} info
         */
        whose(rel, { mtime, ctime }) {
          const says = [mtime, ctime].filter((t) => t >= since - SLACK_MS && t <= now + SLACK_MS).map((t) => at(t, fold(rel)));
          return says.length && says.every((s) => s === says[0]) ? says[0] : 'unsure';
        },
      };
    },
  };
}
