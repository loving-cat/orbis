/** 扩展调用前检查密钥，调用后只接受约定的回执，超时或异常交由台账核对。 */
import { actionOutcome } from './action-contract.js';

export function hasSecret(value, redact) {
  if (typeof value === 'string') return value !== redact(value);
  if (value && typeof value === 'object') {
    return Object.entries(value).some(([k, v]) => k !== redact(k) || hasSecret(v, redact));
  }
  return false;
}

// 关闭和超时都必须能结束本地等待。即使下游忽略 AbortSignal，迟到结果也不能改写状态。
export async function invoke(handler, input, controller, timeoutMs, mode, redact) {
  const { signal } = controller;
  const late = { status: 'unknown', message: '超过 ' + timeoutMs / 1000 + ' 秒没有收到结果' };
  let timer;
  try {
    const aborted = new Promise(resolve => signal.addEventListener('abort', () => resolve(late), { once: true }));
    timer = setTimeout(() => controller.abort(), timeoutMs);
    if (signal.aborted) return { status: 'unknown' };
    const response = await Promise.race([aborted, handler(input, { signal, timeoutMs })]);
    return response === late ? late : actionOutcome(response, mode, redact);
  } catch (err) {
    // 抛错只说明没有确定回执。原因要让用户看到，仍按不明处理。
    return { status: 'unknown', message: redact(String(err?.message ?? '')).slice(0, 300) };
  } finally { clearTimeout(timer); }
}
