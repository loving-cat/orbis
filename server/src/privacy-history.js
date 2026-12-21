/**
 * 用户消息入库前的凭据保护。只有整条明确的登录指令才交给专用签发器。
 * 其他消息只在本次同步分流中保留替换表，写入聊天、队列和历史的是不可兑换的代号。
 */
import { randomBytes } from 'node:crypto';
import { admissionFingerprint } from './coordination/task-admission.js';
import { maskPrivacyText } from './privacy-text.js';

// 必须能解释完整指令，拒绝引语、否定、额外目标与未知操作。不从 URL 或其他会话猜测账号。
const INTENT = /登[录陆]|\b(?:log|sign)\s*in(?:to)?\b/i;
const LABEL = /登录密码|密码|口令|\b(?:password|passwd|pwd)\b/i;
const ACCOUNT = /账号|帐号|用户名|账户|邮箱|手机号|\b(?:account|user(?:name)?|e-?mail|phone)\b/i;
const VALUE = /(?:[ \t]*(?:[=：:]|是|为|\bis\b)[ \t]*|\s+)(?:"([^"\\\r\n]+)"|'([^'\\\r\n]+)'|“([^”\r\n]+)”|([^\s,;，。；、"'“”<>\\]+))/;
const PART = new RegExp([
  /(?<target>https:\/\/[a-z0-9._~:/-]+)(?=$|[\s，。；、,;])/.source,
  '(?<label>' + LABEL.source + '|' + ACCOUNT.source + ')' + VALUE.source,
  '(?<action>' + INTENT.source + ')',
  /[\s，。；、,;]+|请|帮我|麻烦|使用|用|到|和|以及|\b(?:please|to|with|and|using|use|into|at)\b/.source,
].join('|'), 'iy');
const REFERENCE = /^(?:\[|\{|\$|https?:\/\/|login_[a-f0-9]{32}|[•*]{3,})/i;

function loginInstruction(text) {
  if (text.length > 4096 || !INTENT.test(text)) return null;
  const fields = new Map();
  PART.lastIndex = 0;
  while (PART.lastIndex < text.length) {
    const part = PART.exec(text);
    if (!part) return null;
    const { target, label, action } = part.groups;
    if (target) {
      if (fields.has('url') || !/^https:\/\/[a-z0-9.-]+\.[a-z0-9-]+(?::\d+)?(?:\/|$)/i.test(target)) return null;
      fields.set('url', target);
    } else if (label) {
      const key = LABEL.test(label) ? 'password' : 'account';
      const value = part[3] ?? part[4] ?? part[5] ?? part[6];
      if (fields.has(key) || !value?.trim() || REFERENCE.test(value) || value.includes('://')) return null;
      fields.set(key, value);
    } else if (action) {
      if (fields.has('login')) return null;
      fields.set('login', true);
    }
  }
  if (fields.size !== 4 || fields.get('url').includes(fields.get('password'))) return null;
  return { url: fields.get('url'), account: fields.get('account'), password: fields.get('password') };
}

const LOGIN_PASSWORD = new RegExp('(?:' + LABEL.source + ')' + VALUE.source, 'gi');
const MARKER = /\[(?:API_KEY|TOKEN|PASSWORD|PRIVATE_KEY|EMAIL|PHONE)_[a-f0-9]{8}_\d+\]/;
function conceal(text, candidate) {
  const secrets = new Map();
  let suffix;
  function replace(kind, raw) {
    suffix ??= randomBytes(4).toString('hex');
    if (!secrets.has(raw)) secrets.set(raw, '[' + kind + '_' + suffix + '_' + (secrets.size + 1) + ']');
    return secrets.get(raw);
  }
  // 登录指令在群聊、忙碌、合并、附带文件或签发失败时降级，不在消息里保留账号。
  if (candidate) return '登录 ' + candidate.url + '，账号已隐藏，密码=' + replace('PASSWORD', candidate.password) + '。';
  // 登录场景也允许 “password value” 或含标点的口令。先整段遮盖，以免通用识别器只命中前缀。
  if (INTENT.test(text) && /https?:\/\//i.test(text)) {
    text = text.replace(LOGIN_PASSWORD, (match, a, b, c, d) => {
      const raw = a ?? b ?? c ?? d;
      if (!raw.trim() || MARKER.exec(raw)?.[0] === raw) return match;
      const end = match.length - (d ? 0 : 1);
      return match.slice(0, end - raw.length) + replace('PASSWORD', raw) + match.slice(end);
    });
  }
  const masked = maskPrivacyText(text, { personal: false, replace });
  if (!secrets.size) return masked;
  // 已标注的口令有时也出现在前面未标注的段落。同一条使用同一个代号，长值优先。
  const literals = [...secrets.keys()].sort((a, b) => b.length - a.length);
  if (literals.length > 512 || literals.reduce((n, s) => n + s.length, 0) > 64000) {
    throw new Error('凭据过多，请减少单条消息中的敏感信息。');
  }
  const escaped = literals.map((s) => s.replace(/[.*+?^$|{}()[\]\\]/g, '\\$&'));
  const repeated = new RegExp(MARKER.source + '|' + escaped.join('|'), 'g');
  return masked.replace(repeated, (v) => secrets.get(v) ?? v);
}

// 只有本模块根据已验证的原文生成的信封才可走双指纹校验。序列化或伪造字段不能授予此资格。
const projections = new WeakMap();
export const maskedGroupFingerprint = (scope) => projections.get(scope);

/** 原始作用域可能随理解轮排队。只在本地入口用原文，进入队列和异步路由前替换副本。 */
export function privateUserInput({
  runner, room, roomId, botId, text, files, flushMerge, request = null, groupScope = null, issue,
}) {
  const source = String(text ?? '');
  const store = runner.store;
  if (store.desktopSettings?.()?.privacyMasking !== true) return { text: source, request, groupScope };
  const command = loginInstruction(source.trim());
  let prompt;
  if (command && room.kind === 'dm' && !files.length && flushMerge && !groupScope &&
      !runner.isBusy(roomId, botId) && !runner.mergeQueue.hasPending(roomId)) {
    try { prompt = issue({ store, roomId, botId, ...command })?.prompt; }
    catch { /* 签发失败只保留不可兑换的脱敏文本，不回显异常和凭据。 */ }
  }
  const safe = typeof prompt === 'string' && prompt.trim() ? prompt : conceal(source, command);
  if (request?.scope && request.scope.text !== safe) {
    request = { ...request, scope: Object.freeze({ ...request.scope, text: safe }) };
  }
  if (groupScope && safe !== source) {
    if (groupScope.text !== source || groupScope.fingerprint !== admissionFingerprint(groupScope)) {
      throw Object.assign(new Error('补充要求与原始请求不一致'), { code: 'request_conflict' });
    }
    groupScope = Object.freeze({ ...groupScope, text: safe });
    // 附件元素可能由调用方持有，异步分流前必须固定指纹，不在投递时重读原引用。
    projections.set(groupScope, admissionFingerprint(groupScope));
  }
  return { text: safe, request, groupScope };
}
