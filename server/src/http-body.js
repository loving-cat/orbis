/**
 * 读完整的正文，超过上限就抛 `code`（http.js 据此回 413）。
 *
 * 超了也要把剩下的收完丢掉：App 发完正文才看回复，这边提前断开的话它只看到连接被重置。
 */
export async function readBytes(req, limit, code = 'BODY_TOO_LARGE', text = 'body too large') {
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) break;
    chunks.push(chunk);
  }
  if (size <= limit) return Buffer.concat(chunks);
  req.resume();
  throw Object.assign(new Error(text), { code });
}

/** 主服务的有界 JSON 输入，供旧接口和扩展管理路由共用。 */
export async function readBody(req, limit = 1024 * 1024) {
  const bytes = await readBytes(req, limit);
  if (!bytes.length) return {};
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    throw Object.assign(new Error('invalid json'), { code: 'INVALID_JSON' });
  }
}
