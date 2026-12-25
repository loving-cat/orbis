/** 有响应上限的短时 MCP HTTP 探测。地址检查和代理规则在 mcp-fetch.js。 */
import { StringDecoder } from 'node:string_decoder';
import { createMcpFetch, mcpHeaders } from './mcp-fetch.js';
import { assertActive, parseMessage, probeError, PROBE_LIMITS, rpcResult } from './mcp-probe-protocol.js';

/** 只读取当前请求对应的响应，SSE 收到结果后立即取消流。 */
async function readResult(response, id, signal) {
  const contentType = String(response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  if (contentType !== 'application/json' && contentType !== 'text/event-stream') throw probeError('protocol_error');
  if (!response.body) throw probeError('protocol_error');
  const decoder = new StringDecoder('utf8');
  let bytes = 0;
  let buffer = '';
  let data = [];
  let messages = 0;
  for await (const chunk of response.body) {
    assertActive(signal);
    bytes += chunk.byteLength;
    if (bytes > PROBE_LIMITS.bytes) throw probeError('response_limit');
    buffer += decoder.write(Buffer.from(chunk));
    if (contentType === 'application/json') continue;
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end).replace(/\r$/, '');
      buffer = buffer.slice(end + 1);
      if (!line) {
        if (!data.length) continue;
        if (++messages > PROBE_LIMITS.messages) throw probeError('response_limit');
        const parsed = rpcResult(parseMessage(data.join('\n')), id);
        data = [];
        if (!parsed.notification) return parsed.result;
      } else if (line.startsWith('data:')) {
        data.push(line.slice(5).replace(/^ /, ''));
      }
    }
  }
  assertActive(signal);
  if (contentType === 'text/event-stream') throw probeError('protocol_error');
  buffer += decoder.end();
  const parsed = rpcResult(parseMessage(buffer), id);
  if (parsed.notification) throw probeError('protocol_error');
  return parsed.result;
}

export function createHttpProbe(server, signal, deps = {}) {
  const link = createMcpFetch(server.url, deps);
  const headers = mcpHeaders(server.headers);
  let sessionId = '';
  let version = '';
  let closed = false;

  const dispatch = (message, callSignal, method = 'POST') => {
    assertActive(callSignal);
    return link.send({
      method,
      body: message ? JSON.stringify(message) : undefined,
      headers: {
        ...headers,
        'accept': 'application/json, text/event-stream',
        'accept-encoding': 'identity',
        'content-type': 'application/json',
        ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
        ...(version ? { 'mcp-protocol-version': version } : {}),
      },
      signal: callSignal,
    });
  };
  const discard = (response) => response?.body?.cancel().catch(() => {});

  const perform = async (message) => {
    assertActive(signal);
    if (closed) throw probeError('cancelled');
    const response = await dispatch(message, signal);
    try {
      if (response.status === 401 || response.status === 403) throw probeError('auth_required');
      if (response.status >= 300 && response.status < 400) throw probeError('redirect');
      if (response.status < 200 || response.status >= 300) throw probeError('http_error');
      const session = response.headers.get('mcp-session-id');
      if (session != null) {
        if (typeof session !== 'string' || !/^[\x21-\x7e]{1,256}$/.test(session)) throw probeError('protocol_error');
        if (sessionId && sessionId !== session) throw probeError('protocol_error');
        sessionId = session;
      }
      if (!Object.hasOwn(message, 'id')) {
        if (response.status !== 202 && response.status !== 204) throw probeError('protocol_error');
        return;
      }
      return await readResult(response, message.id, signal);
    } finally {
      void discard(response);
    }
  };
  return {
    request: perform,
    notify: perform,
    setVersion(value) { version = value; },
    async close() {
      if (closed) return;
      closed = true;
      if (sessionId) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 300);
        try { await discard(await dispatch(null, controller.signal, 'DELETE')); }
        catch { /* 会话终止失败不改变已取得的验证结果。 */ }
        finally { clearTimeout(timer); }
      }
      await link.close();
    },
  };
}
