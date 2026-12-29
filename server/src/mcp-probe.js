/**
 * 「验证连接」：照 Bot 真用时那样连一次，列出工具就断开，不调用任何工具。
 * 起哪个程序、带哪些环境变量、等多久、认哪些协议版本都和会话里一样，这里通过了 Bot 就用得上。
 */
import { pathToFileURL } from 'node:url';
import {
  McpClient, McpConnectionClosedError, McpError, McpHttpError, McpInitializeRejectedError, McpTimeoutError, STATELESS_PROTOCOL_VERSION,
} from '@earendil-works/pi-mcp';

import { config } from './config.js';
import { linkError, McpLinkError } from './mcp-errors.js';
import { openMcpTransport } from './mcp-transport.js';

const LIMIT_SECONDS = 60;

/** 客户端报的错归成用户看得懂的几种。 */
function reasonOf(error) {
  if (error instanceof McpLinkError) return error;
  if (error instanceof McpTimeoutError) return linkError('timeout');
  if (error instanceof McpConnectionClosedError) return linkError('process_exit');
  if (error instanceof McpHttpError) return linkError(error.status === 403 ? 'auth_required' : 'http_error');
  if (error instanceof McpError || error instanceof McpInitializeRejectedError) return linkError('rpc_error');
  if (error?.syscall?.startsWith('spawn')) return linkError('command_missing');
  return linkError(error instanceof TypeError ? 'network' : 'protocol_error');
}

/** 连一次，返回它有哪些工具。没说自己有工具的服务不用问。 */
async function toolsOf(server, timeoutMs, limit, protocol = 'auto') {
  const client = new McpClient({
    name: 'orbis', version: '1.0', protocol, requestTimeoutMs: timeoutMs, roots: [{ uri: pathToFileURL(config.workspace).href }],
  });
  const stop = () => { void client.close().catch(() => {}); };
  limit.addEventListener('abort', stop, { once: true });
  try {
    await client.connect(openMcpTransport(server));
    return client.serverCapabilities?.tools ? await client.listTools() : [];
  } finally {
    limit.removeEventListener('abort', stop);
    await client.close().catch(() => {});
  }
}

/** @param {object} server 凭据已经解开的一条配置 */
export async function testMcpServer(server, { timeoutMs = Math.min(server.timeout || LIMIT_SECONDS, LIMIT_SECONDS) * 1000 } = {}) {
  const startedAt = Date.now();
  const limit = AbortSignal.timeout(timeoutMs);
  let result;
  try {
    const tools = await toolsOf(server, timeoutMs, limit).catch((error) => {
      // 只会新版协议的本地服务，用旧办法打招呼它会直接退出，换新版再起一次
      const newOnly = !server.url && error instanceof McpInitializeRejectedError && !(error.discoverError instanceof McpTimeoutError);
      if (!newOnly) throw error;
      return toolsOf(server, timeoutMs, limit, STATELESS_PROTOCOL_VERSION);
    });
    result = { ok: true, tools, detail: `MCP 初始化及工具发现完成（${tools.length} 个工具）` };
  } catch (error) {
    const { code, message } = limit.aborted ? linkError('timeout') : reasonOf(error);
    result = { ok: false, state: code === 'auth_required' ? code : 'error', errorCode: code, error: message };
  }
  return { ...result, via: server.url ? 'http' : 'stdio', ms: Date.now() - startedAt, checkedAt: Date.now() };
}
