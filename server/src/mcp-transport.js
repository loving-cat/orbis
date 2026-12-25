/**
 * Bot 的会话怎么连外部 MCP 服务：本地命令怎么启动，远端地址怎么请求。
 *
 * 不用 pi 自带的那套：它会执行配置里 `!` 开头的命令，把 `$名字` 换成环境变量。
 * 用户填的是什么，这里就原样交出去。
 */
import os from 'node:os';
import path from 'node:path';
import { StdioTransport, StreamableHttpTransport } from '@earendil-works/pi-mcp';

import { CHILD_ENV_MARKER, childEnv, childEnvScrubInstalled } from './child-env.js';
import { createMcpFetch, mcpHeaders } from './mcp-fetch.js';
import { probeError } from './mcp-probe-protocol.js';
import { whichOnWindows } from './spawn-command.js';

const WIN = process.platform === 'win32';

/** 按子进程看到的 PATH 找到真正的程序。Windows 自己找的话，会先用当前目录里同名的。 */
function programOf(command, env, cwd) {
  if (!WIN) return command;
  const valueOf = (name) => env[Object.keys(env).filter((key) => key.toUpperCase() === name).sort()[0]];
  const found = whichOnWindows(/[\\/]/.test(command) ? path.resolve(cwd, command) : command, { PATH: valueOf('PATH'), PATHEXT: valueOf('PATHEXT') });
  if (!found) throw probeError('command_missing');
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
        throw error instanceof TypeError ? new TypeError(probeError('network').message, { cause: error }) : error;
      }
      const { status } = response;
      if (status !== 401 && (status < 300 || status >= 400)) return response;
      await response.body?.cancel();
      throw probeError(status === 401 ? 'auth_required' : 'redirect');
    },
  });
  transport.onClose(() => { void link.close(); });
  return transport;
}

/** @param {object} config `toMcpServersConfig` 给出的一条 */
export const openMcpTransport = (config) => (config.url ? reachRemote(config) : startLocal(config));
