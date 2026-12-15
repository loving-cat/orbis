/** 独立评审的结论校验。模型文本解析和调度器注入的 reviewer 共用这条纯逻辑边界。 */

/** 单条缺陷的字数上限（进提示词与 `unmet`，都要有界）。 */
export const MAX_DEFECT_CHARS = 240;

/** 一次评审最多采信几条缺陷（再多执行者也修不过来，反而变成噪音）。 */
export const MAX_DEFECTS = 8;

/** 按字数硬截断（超了补省略号，绝不撑爆上下文）。 */
export function clampCriticText(text, maxChars) {
  const limit = Math.max(0, Number(maxChars) || 0);
  const value = String(text ?? '');
  if (!limit) return '';
  return value.length <= limit ? value : value.slice(0, Math.max(0, limit - 1)) + '…';
}

const nonBlank = value => typeof value === 'string' && value.trim().length > 0;

/** 整份清单必须有效。先检查所有项，不能让去重、截断或空白过滤掩盖错误。 */
export function normalizeDefects(list) {
  if (!Array.isArray(list)) return null;
  for (let i = 0; i < list.length; i += 1) {
    // 注入的 reviewer 也可能给出稀疏数组，Array.every 会跳过空位。
    if (!Object.hasOwn(list, i) || !nonBlank(list[i])) return null;
  }
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const text = raw.trim().replace(/\s+/g, ' ');
    const clipped = clampCriticText(text, MAX_DEFECT_CHARS);
    if (seen.has(clipped)) continue;
    seen.add(clipped);
    out.push(clipped);
    if (out.length >= MAX_DEFECTS) break;
  }
  return out;
}

function parseError(reason) {
  return { ok: false, verdict: 'parse_error', summary: '', defects: [], reason };
}

/** 只返回校验过的业务字段。调用方单独保留 reviewer 身份和使用量。 */
export function validateCriticVerdict(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return parseError('评审结论必须是 JSON 对象');
  }
  for (const key of ['verdict', 'summary', 'defects']) {
    if (!Object.hasOwn(value, key)) return parseError(`评审结论缺少 ${key}`);
  }
  const { verdict, summary, defects } = value;
  if (verdict !== 'passed' && verdict !== 'failed') {
    return parseError('verdict 必须是 passed 或 failed');
  }
  if (!nonBlank(summary)) return parseError('summary 必须是非空字符串');
  if (!Array.isArray(defects)) return parseError('defects 必须是数组');
  if (verdict === 'passed' && defects.length) return parseError('结论自相矛盾：判通过却列了缺陷');
  if (verdict === 'failed' && !defects.length) return parseError('判不通过却没给出可执行的缺陷描述');
  const normalized = normalizeDefects(defects);
  if (!normalized) return parseError('defects 中的每一项都必须是非空字符串');
  return {
    ok: true, verdict, summary: clampCriticText(summary.trim().replace(/\s+/g, ' '), 400), defects: normalized,
  };
}
