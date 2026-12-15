/**
 * 会话键的构造和解析集中在一个无状态模块，避免会话释放和运行器工具互相导入。
 *
 * `sessions`、报告收集器、受管上下文、`dispatching` 和 `managedInflight`
 * 都用同一个键。主会话为 `${room}:${bot}`，分身追加 `#clone_<cloneId>`，
 * 临时切模型再追加 `#fb`。两个后缀可以叠加，房间级中止时须还原真实 botId。
 */
export const CLONE_INFIX = '#clone_';
export const FALLBACK_SUFFIX = '#fb';

export function sessionKey(roomId, botId) {
  return `${roomId}:${botId}`;
}

/** @param {{roomId:string, botId:string, cloneId?:string|null, modelOverride?:boolean|string|null}} p */
export function sessionLaneKey({ roomId, botId, cloneId = null, modelOverride = null } = {}) {
  const base = sessionKey(roomId, botId);
  const clone = cloneId ? CLONE_INFIX + String(cloneId) : '';
  return base + clone + (modelOverride ? FALLBACK_SUFFIX : '');
}

/** @returns {{roomId:string, botId:string, cloneId:string|null, fallback:boolean}} */
export function parseLaneKey(key) {
  const text = String(key ?? '');
  const fallback = text.endsWith(FALLBACK_SUFFIX);
  const body = fallback ? text.slice(0, -FALLBACK_SUFFIX.length) : text;
  const at = body.lastIndexOf(CLONE_INFIX);
  const head = at >= 0 ? body.slice(0, at) : body;
  const cloneId = at >= 0 ? body.slice(at + CLONE_INFIX.length) || null : null;
  const sep = head.indexOf(':');
  return {
    roomId: sep >= 0 ? head.slice(0, sep) : head,
    botId: sep >= 0 ? head.slice(sep + 1) : '',
    cloneId,
    fallback,
  };
}

export function isCloneLane(key) {
  return parseLaneKey(key).cloneId !== null;
}

/** 已知房间时按完整前缀剥离，兼容带冒号的房间标识。 */
export function baseBotIdOfKey(roomId, key) {
  const text = String(key ?? '');
  const prefix = String(roomId ?? '') + ':';
  const rest = text.startsWith(prefix) ? text.slice(prefix.length) : text;
  const at = rest.indexOf('#');
  return at >= 0 ? rest.slice(0, at) : rest;
}
