/** 消息和扩展工具使用相同的中日韩文字、全角字符及其余文本估算规则。 */
export function estimateTextTokens(text) {
  const cjk = (text.match(/[㐀-鿿豈-﫿＀-￯　-〿]/g) ?? []).length;
  return Math.ceil(cjk + (text.length - cjk) / 4);
}
