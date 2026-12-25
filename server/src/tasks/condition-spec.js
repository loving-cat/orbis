/**
 * 验收条件写得够不够让机器去查。
 *
 * 查不了的不能直接放行，也不是执行者能改好的事：和没有自动入口的测试一样，交给独立复核按描述核对。
 */
import { VERIFY_KIND } from './task-contract.js';

/** 支持的声明格式。未知格式必须明确不支持，不能猜。 */
export const SUPPORTED_FORMATS = Object.freeze(['json', 'markdown', 'text']);

const COUNTED = new Set([VERIFY_KIND.artifact, VERIFY_KIND.count, VERIFY_KIND.receipt]);
const texts = (list) => (Array.isArray(list) ? list.filter((s) => typeof s === 'string' && s) : []);

/** 「格式」条件里机器能查的那几样。 */
export function formatSpecOf(spec = {}) {
  return {
    mustContain: texts(spec?.mustContain),
    requiredFields: texts(spec?.requiredFields),
    format: spec?.format ?? null,
  };
}

/**
 * @param {string} kind
 * @param {object} [spec]
 * @returns {string|null} 机器查不了的原因；查得了返回 null
 */
export function looseSpec(kind, spec = {}) {
  if (COUNTED.has(kind) && spec?.count != null && !(Number.isInteger(spec.count) && spec.count > 0)) {
    return `数量写成了 ${JSON.stringify(spec.count)}，机器没法数`;
  }
  if (kind !== VERIFY_KIND.format) return null;
  const { mustContain, requiredFields, format } = formatSpecOf(spec);
  if (format !== null && !SUPPORTED_FORMATS.includes(format)) return `机器不会查 ${String(format).slice(0, 40)} 格式`;
  return mustContain.length || requiredFields.length || format !== null ? null : '没写具体查什么';
}
