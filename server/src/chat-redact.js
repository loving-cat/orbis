/**
 * 聊天消息中的明文凭据自动脱敏（纯函数、零 IO）。
 *
 * 使用场景：
 *   用户通过电脑/手机聊天框把 API Key 发给主控（Jarvis）让它配置模型组或路由时，
 *   系统把密钥加密落盘后，立即把聊天记录里对应消息的明文密钥原地打码并通过 WS 推给客户端，
 *   避免明文 Key 长期留在房间历史或记忆中。
 */

/** 按 key 长度打码：只留头尾字符，中间用省略号代替。 */
export function maskSecretValue(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (s.length <= 10) return `${s.slice(0, 2)}…`;
  return `${s.slice(0, 6)}…${s.slice(-4)}`;
}

const SECRET_SHAPE_PATTERNS = [
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}\b/g,
  /\bsk_[A-Za-z0-9]{24,}\b/g,
  /\bnvapi-[A-Za-z0-9_-]{10,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}\b/g,
];

const BEARER_PATTERN = /\bBearer\s+([A-Za-z0-9._~+/=-]{20,})\b/gi;

/**
 * 把文本里的明文密钥（显式传入值 + 常见高置信度 Token 形态）替换为掩码。
 *
 * @param {string} text
 * @param {string[]} [extraSecrets]
 * @returns {string}
 */
export function redactChatSecrets(text, extraSecrets = [], { minExtraLength = 8 } = {}) {
  let out = String(text ?? '');
  if (!out) return out;

  // ★ 阈值可调（#13）：默认 8 是为了不误伤 "files"/"token" 这类正常词；
  //   但站点口令这种**用户明确写进聊天**的值，6 位也必须打码 ——
  //   stage_site / commit_site 传入时就带 `minExtraLength: 6`。
  const minLen = Number.isFinite(Number(minExtraLength)) ? Math.max(1, Math.floor(Number(minExtraLength))) : 8;
  const extras = [...new Set(
    (Array.isArray(extraSecrets) ? extraSecrets : [])
      .map((v) => String(v ?? '').trim())
      .filter((v) => v.length >= minLen),
  )].sort((a, b) => b.length - a.length);

  for (const sec of extras) {
    if (out.includes(sec)) {
      out = out.split(sec).join(maskSecretValue(sec));
    }
  }

  for (const re of SECRET_SHAPE_PATTERNS) {
    out = out.replace(re, (m) => maskSecretValue(m));
  }

  out = out.replace(BEARER_PATTERN, (_m, tok) => `Bearer ${maskSecretValue(tok)}`);
  return out;
}

// 旧对话和工具历史也可能带有脱敏占位符，判定与当前开关、当前映射表无关。
const PRIVACY_PLACEHOLDER = /login_[a-f0-9]{32}|\[(?:EMAIL|PHONE|TOKEN|API_KEY|PASSWORD|PRIVATE_KEY)_[0-9a-f]{8}_[1-9][0-9]*\]/;

/** 检查原始工具参数的键和值。连续的字符串分片合并检查，各字段之间不拼接。 */
export function containsPrivacyPlaceholder(input) {
  const pending = [input];
  const seen = new WeakSet();
  while (pending.length) {
    const value = pending.pop();
    if (typeof value === 'string') {
      if (PRIVACY_PLACEHOLDER.test(value)) return true;
      continue;
    }
    if (!value || typeof value !== 'object' || seen.has(value)) continue;
    seen.add(value);
    if (Array.isArray(value)) {
      const chunks = [];
      for (const part of value) {
        if (typeof part === 'string') chunks.push(part);
        else {
          chunks.push('\0');
          pending.push(part);
        }
      }
      if (PRIVACY_PLACEHOLDER.test(chunks.join(''))) return true;
    } else {
      for (const key of Object.keys(value)) {
        if (PRIVACY_PLACEHOLDER.test(key)) return true;
        pending.push(value[key]);
      }
    }
  }
  return false;
}
