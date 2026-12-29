/**
 * Bot 的会话怎么连外部 MCP 服务：本地命令怎么启动，远端地址怎么请求。
 *
 * 不用 pi 自带的那套：它会执行配置里 `!` 开头的命令，把 `$名字` 换成环境变量。
 * 用户填的是什么，这里就原样交出去。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StdioTransport, StreamableHttpTransport } from '@earendil-works/pi-mcp';

import { CHILD_ENV_MARKER, childEnv, childEnvScrubInstalled } from './child-env.js';
import { linkError } from './mcp-errors.js';
import { createMcpFetch, mcpHeaders } from './mcp-fetch.js';

const WIN = process.platform === 'win32';

/**
 * 在 PATH 里按 PATHEXT 查找命令（纯 Windows 语义，任何主机上都能测）。
 *
 * @param {string} command 用户填的命令（`npx` / `npx.cmd` / `C:\x\y.exe`）
 * @param {Record<string,string>} [env] 一般是 process.env
 * @returns {string|null} 找到的真实文件绝对路径
 */
export function whichOnWindows(command, env = process.env) {
  const raw = String(command ?? '').trim();
  if (!raw) return null;

  const pathext = (env.PATHEXT || '.com;.exe;.bat;.cmd')
    .split(';')
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);
  // 带点的不一定是写了扩展名（python3.11），原样找不到就再补着找
  const exts = path.win32.extname(raw) ? ['', ...pathext] : pathext;

  const candidates = [];
  if (/[\\/]/.test(raw)) {
    // 已经带了路径：只按原样（或补扩展名）检查
    for (const ext of exts) candidates.push(raw + ext);
  } else {
    const dirs = String(env.PATH || '').split(';').map((dir) => dir.replace(/^"(.*)"$/, '$1')).filter(Boolean);
    for (const dir of dirs) {
      // 按目录自己的分隔符拼：Windows 的 PATH 里也可能出现 `/c/...` 这种
      // Git Bash / MSYS 风格路径，一律 path.win32.join 会拼成 `\c\...`，找不到。
      const sep = dir.includes('/') && !dir.includes('\\') ? '/' : '\\';
      const base = dir.endsWith(sep) ? dir : dir + sep;
      for (const ext of exts) candidates.push(base + raw + ext);
    }
  }
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // 不存在就继续
    }
  }
  return null;
}

/** 按子进程看到的 PATH 找到真正的程序。Windows 自己找的话，会先用当前目录里同名的。 */
function programOf(command, env, cwd) {
  if (!WIN) return command;
  const valueOf = (name) => env[Object.keys(env).filter((key) => key.toUpperCase() === name).sort()[0]];
  const found = whichOnWindows(/[\\/]/.test(command) ? path.resolve(cwd, command) : command, { PATH: valueOf('PATH'), PATHEXT: valueOf('PATHEXT') });
  if (!found) throw linkError('command_missing');
  return found;
}

function startLocal(config) {
  // 批处理里再起程序时也别先看当前目录，所以这一项要交给子进程
  const env = childEnv(process.env, { ...config.env, ...(WIN && { NoDefaultCurrentDirectoryInExePath: '1' }) });
  if (!childEnvScrubInstalled) delete env[CHILD_ENV_MARKER];
  // 没填时不用 Bot 的工作目录：npx、python -m 会先用当前目录里的东西，而那里的文件可能是从别处拿来的
  const cwd = config.cwd || os.homedir();
  return new StdioTransport({ command: programOf(config.command, env, cwd), args: config.args, cwd, env, inheritEnv: false, stderr: 'pipe' });
}

function reachRemote(config) {
  const link = createMcpFetch(config.url);
  const transport = new StreamableHttpTransport({
    url: config.url,
    headers: mcpHeaders(config.headers),
    async fetch(_url, init) {
      let response;
      try {
        response = await link.send(init);
      } catch (error) {
        // 网络不通是 TypeError，pi 靠它判断要不要再试，所以只换说法
        throw error instanceof TypeError ? new TypeError(linkError('network').message, { cause: error }) : error;
      }
      const { status } = response;
      if (status !== 401 && (status < 300 || status >= 400)) return response;
      await response.body?.cancel();
      throw linkError(status === 401 ? 'auth_required' : 'redirect');
    },
  });
  transport.onClose(() => { void link.close(); });
  return transport;
}

/** @param {object} config `toMcpServersConfig` 给出的一条 */
export const openMcpTransport = (config) => (config.url ? reachRemote(config) : startLocal(config));
