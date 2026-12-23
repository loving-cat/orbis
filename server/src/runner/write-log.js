/**
 * 谁在什么时候动过工作目录。
 *
 * 几个 Bot 共用一个目录同时干活，收尾时靠"开跑前后目录对比"收附件、列改动，
 * 别人在这段时间写的也会对比出来：挂错人，自己的还会被挤出名额。
 * 这里记下每个 Bot 会写文件的工具什么时候在跑，收尾时拿文件时间一对，就知道是谁写的。
 *
 * ★ 普通聊天里说不清的留着（漏带一份用户就拿不到了），排在自己的后面。受管回合另查写入回执。
 */
import fs from 'node:fs';
import { createHash } from 'node:crypto';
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
// 只把明确的输出位置当作命令提示。普通参数可能是输入，甚至只是 echo 打印的一段文字。
const passive = /^(?:cat|echo|printf|sleep|true|false|head|tail|wc|ls|pwd|stat|type|grep|rg|get-content|write-output|start-sleep)$/i;
const tokens = /"[^"]*"|'[^']*'|>>?|;|[^\s"';>]+/g;
function shellHints(command) {
  // 这些线索仅用于普通聊天排序。脚本的实际读写不能从一段命令文字证明。
  if (/[|&<$\x60()\r\n]/.test(command)) return {};
  let simple = true, first = true, reads = false;
  const outputs = [];
  const words = command.match(tokens) ?? [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (word === ';') { first = true; continue; }
    if (first) {
      reads = passive.test(word);
      if (!reads) simple = false;
      first = false;
    }
    // 只看重定向或输出选项紧跟的一个值。后续位置参数可能是另一个目录的输入。
    const redirect = word === '>' || word === '>>';
    if (!redirect && (reads || (word !== '-o' && word !== '--output'))) continue;
    const target = words[i + 1];
    if (target && target !== ';') outputs.push(target.replace(/^["']|["']$/g, ''));
  }
  return { simple, outputs };
}

// 只接受同一普通文件的同一版本。路径相同不代表仍是写入结束时的内容。
function version(file) {
  try {
    const st = fs.lstatSync(file, { bigint: true });
    if (st.isFile()) return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join('/');
  } catch { /* 文件已删除或路径不可用，不能确认归属 */ }
  return null;
}
function inChain(turn, predicate) {
  for (let t = turn; t; t = t.parent) if (predicate(t)) return true;
  return false;
}

/** 这次调用写哪儿：参数里给了目标的是相对路径（可能是目录），否则 null；text 留着看它点没点过某个文件名 */
function aim(tool, args, root) {
  const target = Object.hasOwn(TOOL_SPECS, tool) ? TOOL_SPECS[tool].target : null;
  const to = target?.kind === 'path' ? target.fields.map((k) => args?.[k]).find((v) => v && typeof v === 'string') : null;
  const targetPath = to && (tool === 'write' || tool === 'edit') ? path.resolve(root, to) : null;
  const rel = targetPath && path.relative(root, targetPath);
  const file = rel && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep) ? targetPath : null;
  const text = fold(String(to ?? args?.command ?? '').slice(0, MAX_TEXT));
  const hints = ['bash', 'powershell', 'run_background'].includes(tool) ? shellHints(text) : {};
  if (hints.outputs) hints.outputs = new Set(hints.outputs.map(out => fold(path.relative(root, path.resolve(root, out)))));
  return { path: to ? fold(path.relative(root, path.resolve(root, to))) : null, text, ...hints,
    file, before: file && version(file) };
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
 * @param {boolean} [p.strict] 文件要交到 Orbis 外面：只收核对得上的，替它干活的人也一样
 */
export function openWrites(runner, { root, lane, parent = null, strict = false, managed = false }) {
  if (!logs.has(runner)) logs.set(runner, { rows: [], horizon: 0 });
  const log = logs.get(runner);
  // 临时换模型（#fb）还是同一个人在干同一件事
  const turn = { owner: sessionLaneKey(parseLaneKey(lane)), root, parent, strict, managed };
  const restricted = inChain(turn, t => t.strict);
  const confirmed = new Map();
  const open = [];
  const isMine = (row) => {
    if (row.turn.owner === turn.owner) return true;
    // 只认正等着它的那一轮：派活人取消后新开的一轮，不能接手上一单的文件
    for (let t = row.turn.parent; t; t = t.parent) if (t === turn) return true;
    return false;
  };

  function remember(row) {
    log.rows.push(row);
    const oldest = log.rows.length > MAX_ROWS ? log.rows.findIndex(r => r.end !== null) : -1;
    if (oldest >= 0) log.horizon = Math.max(log.horizon, log.rows.splice(oldest, 1)[0].end);
  }

  // 父轮已经取消时也要立刻登记，不能等到成员这一轮收尾才排除迟到附件。
  const sent = new Map();
  turn.noteSent = (file) => {
    const rel = fold(path.relative(root, file));
    const stamp = version(file);
    if (sent.get(rel) === stamp) return;
    sent.set(rel, stamp);
    const now = Date.now();
    remember({ turn, sent: rel, stamp, start: now, end: now });
  };

  return {
    /** 交给下一手当 `parent` */
    turn, restricted, taskBound: inChain(turn, t => t.managed),
    confirms(rel, sha256) {
      const file = path.resolve(root, rel);
      const proof = confirmed.get(file);
      return !!proof && version(file) === proof.stamp && (!sha256 || !proof.hash || proof.hash === sha256);
    },

    /** 会话事件原样喂进来，只看工具的开始和结束 */
    note({ type, toolName, toolCallId = null, args, isError, result }) {
      if (type === 'tool_execution_start' && mayWrite(toolName)) {
        const row = { turn, tool: toolName, id: toolCallId, late: landsLate(toolName), start: Date.now(), end: null, ...aim(toolName, args, root) };
        if (restricted && row.file && toolName === 'write' && typeof args?.content === 'string') {
          row.hash = createHash('sha256').update(args.content).digest('hex');
        }
        open.push(row);
        remember(row);
      } else if (type === 'tool_execution_end') {
        const same = open.filter((r) => r.id === toolCallId && r.tool === toolName);
        const row = same.at(-1);
        if (!row) return;
        row.end = Date.now();
        open.splice(open.indexOf(row), 1);
        // ★ 只有写文件的工具失败才等于没写。命令报错退出前往往已经写出了文件（生成完，后面的检查没过）
        row.failed = Boolean(row.file) && (isError === true || result?.isError === true);
        if (row.file && !row.failed) {
          const stamp = version(row.file);
          // 同一时钟刻度内等长覆盖可能不改变时间。write 仍须与提交的正文哈希吻合。
          // edit 没有完整的预期正文。同一路径的另一轮有交叠写入时，不能把最后的字节算给晚回执。
          const overlap = !row.hash && restricted && log.rows.some(other =>
            other.turn !== turn && !other.failed && other.file === row.file && (other.end ?? row.end) >= row.start);
          if (!overlap && stamp && (row.hash || stamp !== row.before)) confirmed.set(row.file, { stamp, hash: row.hash });
        }
      }
    },

    /** 这一轮结束：被中止时没等到结束事件的，到这里为止 */
    close(sentFiles) {
      for (const row of open.splice(0)) row.end = Date.now();
      // 主动发送可能没有 write 事件。失败时也不能让父轮的目录扫描把该图重新带走。
      if (parent && sentFiles?.size) for (const file of sentFiles) {
        if (!sent.has(fold(path.relative(root, file)))) turn.noteSent(file);
      }
    },

    /**
     * `since` 之后有没有别人动过手；没有就返回 null，调用方什么都不用筛。
     *
     * @param {number} since 开跑前那份快照是什么时候拍的
     */
    judge(since) {
      const now = Date.now();
      const skipped = new Map();
      const rows = log.rows.filter((r) => {
        if (r.turn.root !== root || (r.end ?? now) < since - SLACK_MS) return false;
        // 别的一轮单独发出去的图已经有去处（跟着它那条消息走），替我干活的人发的也一样
        if (r.sent && r.turn !== turn) skipped.set(r.sent, r.stamp);
        return !r.sent && !r.failed;
      });
      const mine = new Set(rows.filter(isMine));
      if (!skipped.size && mine.size === rows.length) return null;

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

      /** 写入工具优先，其次是明确输出参数。只读命令不能因为恰好提到了同名文件而胜出。 */
      const at = (t, file) => {
        if (t <= log.horizon) return 'unsure';
        const named = (r) => r.outputs?.has(file) || (!r.simple && mentions(r.text, file));
        const near = rows.filter((r) => active(r, t) && reaches(r, file));
        const writers = near.filter(r => !r.simple);
        const explicit = near.filter(r => r.outputs?.has(file));
        const exact = near.filter(r => r.file && r.path === file);
        if (!exact.length && !explicit.length && writers.some(r => r.path && mine.has(r))) {
          // 写文件工具的路径可能有不同表示，只用同名保护本轮，不排除其他目录的真实作者。
          return writers.some(r => !mine.has(r) && named(r)) ? 'unsure' : 'mine';
        }
        const who = [exact, explicit, writers].find(l => l.length) ?? [];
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
          if (skipped.has(fold(rel)) && skipped.get(fold(rel)) === version(path.resolve(root, rel))) return 'theirs';
          const says = [mtime, ctime].filter((t) => t >= since - SLACK_MS && t <= now + SLACK_MS).map((t) => at(t, fold(rel)));
          return says.length && says.every((s) => s === says[0]) ? says[0] : 'unsure';
        },
      };
    },
  };
}
