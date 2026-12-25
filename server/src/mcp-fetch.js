/**
 * 请求用户填的 MCP 地址。连接测试和 Bot 的会话都走这里，规矩一样：
 * 先查地址，只连查过的那个；有系统代理就走代理，代理不通也不改成直连；不跟着跳转走。
 */
import { currentProxy, isDirectHost } from './http-client.js';
import { probeError } from './mcp-probe-protocol.js';
import { assertPublicTarget, pinnedLookup } from './net-guard.js';

/** 只认 https，本机可以用 http；地址里不能带账号。 */
function endpointOf(raw) {
  let url;
  try { url = new URL(raw); } catch { throw probeError('invalid_config'); }
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.username || url.password || url.hash || !(url.protocol === 'https:' || (local && url.protocol === 'http:'))) {
    throw probeError('invalid_config');
  }
  return url;
}

/** 用户填的请求头，名字统一成小写。连接本身要用的那几个不能改。 */
export function mcpHeaders(raw) {
  const headers = {};
  for (const [name, value] of Object.entries(raw ?? {})) {
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || /[\r\n]/.test(String(value))
        || /^(host|content-length|transfer-encoding|connection|upgrade|proxy-authorization)$/i.test(name)) {
      throw probeError('invalid_config');
    }
    headers[name.toLowerCase()] = String(value);
  }
  return headers;
}

/**
 * 一个地址的请求器。`send` 的参数和返回值与 fetch 一样，只是地址固定；用完要 `close`。
 *
 * @param {string} rawUrl
 * @param {{lookup?: Function, currentProxy?: () => Promise<string>}} [deps]
 */
export function createMcpFetch(rawUrl, deps = {}) {
  const url = endpointOf(rawUrl);
  const agents = new Map();
  let addresses = [];
  return {
    async send(init = {}) {
      try { ({ addresses } = await assertPublicTarget(url, { scope: 'user-config', lookup: deps.lookup })); }
      catch { throw probeError('unsafe_target'); }
      const proxy = isDirectHost(url.hostname) ? '' : await (deps.currentProxy ?? currentProxy)();
      init.signal?.throwIfAborted();
      const { Agent, ProxyAgent, fetch } = await import('undici');
      if (!agents.has(proxy)) {
        agents.set(proxy, proxy ? new ProxyAgent(proxy)
          : new Agent({ connect: { lookup: (...args) => pinnedLookup(addresses)(...args) } }));
      }
      return fetch(url, { ...init, redirect: 'manual', dispatcher: agents.get(proxy) });
    },
    async close() {
      await Promise.allSettled([...agents.values()].map((agent) => agent.destroy()));
      agents.clear();
    },
  };
}
