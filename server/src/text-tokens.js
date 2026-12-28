/** 一个 UTF-16 码元算多少 token：中日韩文字和全角字符按 1，其余 4 个算 1。 */
export function unitCost(code) {
  return (code >= 0x3400 && code <= 0x9fff) || (code >= 0xf900 && code <= 0xfaff)
    || (code >= 0xff00 && code <= 0xffef) || (code >= 0x3000 && code <= 0x303f) ? 1 : 0.25;
}

/** 消息、工具和压缩共用的 token 估算。每次请求都要跑，所以逐个累加、不建数组。 */
export function estimateTextTokens(text) {
  const s = String(text ?? '');
  let used = 0;
  for (let i = 0; i < s.length; i += 1) used += unitCost(s.charCodeAt(i));
  return Math.ceil(used);
}
