/**
 * 对外动作的输入、回执与时序。纯逻辑，时间始终由宿主给出。
 * 只有明确确认未发出才允许再次执行，超时和乱输出均需重新核验。
 */

const HTTP = {
  E_INVALID: 400, E_PERMISSION: 403, E_NOT_FOUND: 404,
  E_KEY_CONFLICT: 409, E_STATE: 409, E_LIMIT: 429, E_INTERNAL: 500,
};
const KEY = /^[a-zA-Z0-9_-]{1,80}$/;
const HOUR = 3600000;
const RECHECK = [60000, 600000, HOUR];
const RETRY = [1000, 5000, 30000];
const record = value => value && typeof value === 'object' && !Array.isArray(value);
const time = n => Number.isSafeInteger(n) && n >= 0;
const text = s => typeof s === 'string' && !!s.trim();

export const openAction = status => ['pending', 'approved', 'executing', 'unknown'].includes(status);

/** 与列表共用。按字符截断，不把 emoji 截成半个，也不遍历整段载荷。 */
export const actionText = (value, limit) => Array.from(String(value ?? '').slice(0, limit * 2)).slice(0, limit).join('');

/** 卡片、事件、等待清单使用同一次判定。损坏记录人工结案后不再提示。 */
export function actionNeedsUser(action) {
  return action?.status === 'pending'
    || (action?.status === 'unknown' && (action.manual === true || action.corrupt === true));
}

export function rejectAction(code, message) {
  throw Object.assign(new Error(message), {
    actionError: true, code, status: HTTP[code], retryable: ['E_INTERNAL', 'E_LIMIT'].includes(code),
  });
}

/** 按字段名排序后生成稳定的 JSON。数组顺序有业务含义，不能排序。 */
export function canonicalActionJson(value) {
  const visit = (item, depth) => {
    if (depth > 100) rejectAction('E_INVALID', '动作内容嵌套过深');
    if (Array.isArray(item)) return '[' + Array.from(item, x => visit(x, depth + 1)).join(',') + ']';
    if (record(item)) {
      if (Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null) {
        rejectAction('E_INVALID', '动作内容必须可用 JSON 表示');
      }
      const props = Object.keys(item).sort().map(key => JSON.stringify(key) + ':' + visit(item[key], depth + 1));
      return '{' + props.join(',') + '}';
    }
    if (item === null || typeof item === 'boolean' || typeof item === 'string' || Number.isFinite(item)) {
      return JSON.stringify(item);
    }
    rejectAction('E_INVALID', '动作内容包含无法存储的值');
  };
  return visit(value, 0);
}

export function actionInput(input, now) {
  if (!record(input) || !text(input.key) || !KEY.test(input.key)) {
    rejectAction('E_INVALID', '动作编号需要 1–80 个字母、数字、短横线或下划线');
  }
  const { key, type, target, summary, payload, preview = '', files = [], runAt = now } = input;
  if (![type, target, summary].every(text) || !record(payload) || typeof preview !== 'string'
      || !Array.isArray(files) || !Array.from(files).every(text)) {
    rejectAction('E_INVALID', '请检查动作类型、目标、说明、内容和附件');
  }
  const expiresAt = input.expiresAt === undefined
    ? runAt + (input.runAt === undefined ? 7 * 24 * HOUR : HOUR) : input.expiresAt;
  if (!time(runAt) || !time(expiresAt) || (input.runAt !== undefined && expiresAt <= runAt)) {
    rejectAction('E_INVALID', '动作时间应为毫秒时间戳，且截止时间应晚于排期');
  }
  return { key, type, target, summary, preview, payload: JSON.parse(canonicalActionJson(payload)),
    files: [...files], runAt, expiresAt };
}

function safeUrl(value) {
  try {
    const url = new URL(value);
    if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) return value;
  } catch { /* 不能用不安全的链接推翻“已发出”的事实 */ }
  return null;
}

/** 仅使用校验后的字段。文字都要打码，格式不对的回执不能当作确定结果。 */
export function actionOutcome(raw, mode, redact = s => s) {
  if (mode === 'check' && typeof raw === 'string') raw = { status: raw };
  const unknown = { status: 'unknown' };
  if (!record(raw)) return unknown;
  if (raw.status === 'done') {
    if (raw.url !== undefined && typeof raw.url !== 'string') return unknown;
    const url = raw.url && redact(raw.url) === raw.url ? safeUrl(raw.url) : null;
    return url ? { status: 'done', url } : { status: 'done' };
  }
  if (mode === 'check') return raw.status === 'not_done' ? { status: 'not_done' } : unknown;
  if (raw.status !== 'failed'
      || (raw.retryable !== undefined && typeof raw.retryable !== 'boolean')
      || (raw.message !== undefined && typeof raw.message !== 'string')) return unknown;
  return { status: 'failed', retryable: raw.retryable === true, message: redact(raw.message ?? '').slice(0, 500) };
}

export function applyOutcome(run, outcome, now) {
  const base = { ...run, nextAt: null, manual: false, message: '', updatedAt: now };
  if (outcome.status === 'done') return { ...base, status: 'done', url: outcome.url ?? '' };
  if (outcome.status === 'unknown') {
    const checks = run.status === 'executing' ? 0 : run.checks + 1;
    const delay = checks === 0 ? 0 : RECHECK[checks - 1];
    return { ...base, status: 'unknown', message: outcome.message || run.message || '', checks,
      manual: delay == null, nextAt: delay == null ? null : now + delay };
  }
  // 已明确未发出。这里的“可重试”不是通用网络重试，错误回执必须明确给出这条保证。
  const retry = outcome.status === 'not_done' || outcome.retryable === true;
  if (retry && now >= run.expiresAt) return { ...base, status: 'expired' };
  const delay = RETRY[run.attempts - 1];
  if (retry && delay != null) {
    return { ...base, status: 'approved', nextAt: now + delay, message: outcome.message ?? '' };
  }
  return { ...base, status: 'failed', message: outcome.message || (retry ? '已达自动重试上限' : '未能完成') };
}
