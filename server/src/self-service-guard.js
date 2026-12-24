/**
 * 防自杀守卫：禁止模型用 shell 杀掉/重启**正在服务它的 Orbis 服务端**。
 *
 * ## 只拦三种"一定会弄死本服务"的命令
 *
 * 1. 杀进程命中当前精确 PID（`kill -9 <pid>` / `taskkill /PID <pid>` /
 *    `Stop-Process -Id <pid>`）；
 * 2. 无差别全杀 node：`killall node`、`taskkill /IM node.exe`、`pkill node` /
 *    `pkill -x node` —— 注意 `pkill -f "node my-app.js"` 是杀用户自己的脚本，放行；
 * 3. 命令明确指向 Orbis **真实绝对入口**（`server/src/index.js` 的绝对路径）或
 *    直接执行 `orbis-server`。
 *
 * 在空间里，主服务退了空间也跟着退，所以主服务的 PID 和空间自己的入口 `space-main.js` 也算。
 *
 * ★ 刻意**不做**相对路径推导：桌面端拉起服务端时 `process.cwd()` 就是 `server/`，
 *   按 cwd 解析会把用户项目的 `node src/index.js` 误判成 Orbis 入口 —— 误杀比漏杀更糟。
 *
 * 纯函数、无 IO：单测直接喂命令字符串。
 */
import path from 'node:path';

import { spaceContext } from './spaces/context.js';

/** 当前 Orbis 服务端的真实入口（`server/src/index.js`）。 */
const ORBIS_ENTRY = path.resolve(import.meta.dirname, 'index.js');
const SPACE_ENTRY = path.resolve(import.meta.dirname, 'space-main.js');

/** 命令行里表示「杀进程」的词。 */
const KILL_WORD = /\b(kill|killall|pkill|taskkill|stop-process)\b/i;

/** 按段切分：`a && b; c | d` —— 杀进程/启动的判定只看命中那一段。 */
function segments(command) {
  return String(command ?? '').split(/[;&|\n]+/);
}

function norm(p) {
  return String(p ?? '').trim().replace(/^["']|["']$/g, '').replace(/\\/g, '/');
}

function deny(why) {
  return {
    block: true,
    reason: '⛔ ' + why + '\n'
      + '模型组与端口/凭据配置都支持**热更新**：改完保存即可生效，'
      + '禁止 Bot 自行通过 shell/bash 停止、杀死或重启 Orbis 服务端进程（server/src/index.js）。'
      + '如果你是照用户要求重启，请让用户自己操作（或点界面上的「重新启动服务端」）。',
  };
}

/**
 * 这条 shell 命令会不会弄死/顶掉当前 Orbis 服务端。
 *
 * @param {string} command
 * @param {{pid?:number, serverEntry?:string}} [opts]
 *   `serverEntry` 可覆盖真实入口路径（默认取本模块同目录的 index.js）。
 * @returns {{block:boolean, reason?:string}}
 */
export function checkSelfServiceCommand(command, { pid = process.pid, serverEntry = null } = {}) {
  const raw = String(command ?? '');
  if (!raw.trim()) return { block: false };
  const inSpace = Boolean(spaceContext());
  const entries = [serverEntry ? path.resolve(serverEntry) : ORBIS_ENTRY, ...(inSpace ? [SPACE_ENTRY] : [])];
  const pids = [pid, ...(inSpace ? [process.ppid] : [])].map(String);

  // ---- 1) 杀进程 ----
  for (const seg of segments(raw)) {
    if (!KILL_WORD.test(seg)) continue;
    // ★ 先剥掉 `-9` / `-15` 这类信号标志，否则 pid=9 时 `kill -9 12345` 会被误判
    const noFlags = seg.replace(/(^|\s)-\d+(?=\s|$)/g, ' ');
    const numbers = noFlags.match(/\b\d+\b/g) ?? [];
    const hit = pids.find((text) => numbers.includes(text));
    if (hit) return deny('这条命令要杀的 PID ' + hit + ' 就是当前 Orbis 服务端进程。');
    // 无差别全杀 node（会连服务端一起杀掉）
    if (/\bkillall\b/i.test(seg) && /\bnode(\.exe)?\b/i.test(seg)) {
      return deny('按名字杀 node 进程会连 Orbis 服务端一起杀掉。');
    }
    if (/taskkill\b/i.test(seg) && /\/im\s+node(\.exe)?\b/i.test(seg)) {
      return deny('taskkill /IM node.exe 会连 Orbis 服务端一起杀掉。');
    }
    const pkill = seg.match(/^\s*pkill\b(.*)$/i);
    if (pkill) {
      const rest = pkill[1];
      const hasF = /(^|\s)-[A-Za-z]*f[A-Za-z]*\b/.test(rest);
      // 去掉所有选项（-f / -9 / -x …），剩下的就是匹配模式（可能带引号）
      const pattern = rest
        .replace(/(^|\s)-[A-Za-z0-9]+/g, ' ')
        .trim()
        .replace(/^["']|["']$/g, '')
        .trim()
        .toLowerCase();
      const allNode = pattern === '' || pattern === 'node' || pattern === 'node.exe' || pattern === 'node*';
      // 不带 -f 直接杀 node / 带 -f 但模式就是 node（没有任何脚本限定）→ 全杀
      if (allNode && (!hasF || pattern === 'node' || pattern === 'node.exe' || pattern === '')) {
        return deny('pkill node 会连 Orbis 服务端一起杀掉。');
      }
    }
  }

  // ---- 2) 命令明确指向真实绝对入口 / orbis-server ----
  const fold = (text) => (process.platform === 'win32' ? norm(text).toLowerCase() : norm(text));
  const hitEntry = entries.find((entry) => fold(raw).includes(fold(entry)));
  if (hitEntry) {
    return deny('这条命令要直接启动 Orbis 服务端入口（' + hitEntry + '），会和正在运行的实例抢端口。');
  }
  if (/(?:^|[;&|\s"'])orbis-server(?=["'\s;&|]|$)/i.test(raw)) {
    return deny('这条命令要启动 orbis-server，会和正在运行的实例抢端口。');
  }
  return { block: false };
}
