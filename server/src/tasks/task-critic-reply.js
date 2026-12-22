/**
 * 从评审员的回复里读出结论。
 *
 * ## 为什么单独一层
 *
 * 模型给出的结论几乎都是对的，写法却不固定：首字母大写、包一层代码块、
 * 后面补一句「共核验项数：3」。以前这些都算「读不懂」，整个评审重跑，
 * 三次之后任务停住等人。实测 25 种常见写法里有 11 种被误判。
 *
 * ## 规则
 *
 *   · 结论 = 回复里**最后一个**完整的 JSON 对象，后面的说明文字忽略；
 *   · 后面又出现别的结构、单独的值，或者跟结论相反的话 → 读不出来。
 *     执行器会追问一次，绝不能把草稿当成最终结论；
 *   · 只放宽写法，不放宽意思：类型不对、自相矛盾的照样由
 *     `validateCriticVerdict` 拒绝。调度器收到的结果也还要再过它一遍。
 */
import { validateCriticVerdict } from './task-critic-verdict.js';

/** 评审员要交的格式（首次提示与追问共用同一份）。 */
export const CRITIC_REPLY_SHAPE = '{"verdict":"passed"|"failed","summary":"一句话结论","defects":["具体缺陷（含文件路径与位置）"]}';

const VERDICTS = new Map([
  ['passed', 'passed'], ['pass', 'passed'], ['通过', 'passed'],
  ['failed', 'failed'], ['fail', 'failed'], ['不通过', 'failed'], ['未通过', 'failed'],
]);

/** 正文里明说的结论：「最终结论：未通过」「是否通过: true」。「判定是否达标」不算。 */
const STATED = String.raw`(?:(?:结论|判定|裁决|审核结果|评审结果|验收结果|verdict|result)[\s:：=*_"'“”是为]{0,8}(?![是否])|是否通过[\s:：=*_"'“”]{0,8})`
  + String.raw`(不通过|未通过|没通过|不合格|否|false|fail(?:ed)?|通过|是|true|pass(?:ed)?)`;
const STATED_ANYWHERE = new RegExp(STATED, 'gi');
const STATED_AT_END = new RegExp(STATED + String.raw`[\s*_。.!！]*$`, 'i');
const SAYS_FAILED = /改判|(?:不|未|没|没有|未能|不能|不予)通过|不合格|驳回|(?<!\b0\s)\bfail(?:ed|s)?\b|\bnot\s+pass|\breject/i;
// 仅识别明确的裁决或独立短句，不把“验收失败 0 项”或条件句当成否决。
const REJECTION = /(?:^|[。！？\n]|(?:结论|判定|裁决|审核结果|评审结果|验收结果)[是为]?)[\s:：=*_"'“”]*(?:(?:验收|审核|评审|复核|检查)失败|(?:未|不|未能)达标|拒绝(?:通过|验收|交付)?|否决|不予(?:验收|交付)|不能交付)(?=[\s*_"'“”]*(?:[，,。！!；;.]|$))/u;
const SAYS_PASSED = /改判[为成\s:：]{0,3}(?:通过|pass)|^[\s*_]*(?:通过|pass(?:ed)?)[\s*_。.!！]*$/i;

/** 「最终结论 42」「结论 ["passed"]」：结论被换成了一个不是对象的值。 */
const BARE_VALUE = /(?:结论|判定|裁决|verdict|result)[\s:：=*_]*(?:["[]|(?:null|true|false|-?\d[\d.eE+-]*)\s*(?:$|[\r\n。；;,，]))/i;
const MD_LINK = /\[[^\]\r\n]+\]\([^)\r\n]+\)/g;

const nonBlank = value => typeof value === 'string' && value.trim().length > 0;
const statedVerdict = word => (/^(?:通过|是|true|pass)/i.test(word) ? 'passed' : 'failed');

function isJson(text) {
  try { JSON.parse(text); return true; } catch { return false; }
}

/** 同一个字段写了两遍。`JSON.parse` 只留后一个，前面那个会被悄悄吞掉，所以要自己数。 */
function hasDuplicateKey(json) {
  const keys = new Set();
  let depth = 0;
  for (const [token, colon] of json.matchAll(/"[^"\\]*(?:\\.[^"\\]*)*"(\s*:)?|[{}[\]]/g)) {
    if (token === '{' || token === '[') depth += 1;
    else if (token === '}' || token === ']') depth -= 1;
    else if (colon && depth === 1) {
      const key = JSON.parse(token.slice(0, -colon.length));
      if (keys.has(key)) return true;
      keys.add(key);
    }
  }
  return false;
}

/** 以最后一个 `}` 收尾、最外层的完整对象。找不到说明没写完或者写坏了。 */
function lastObject(text) {
  const end = text.lastIndexOf('}') + 1;
  for (const { index } of text.slice(0, end).matchAll(/\{(?=\s*["}])/g)) {
    const json = text.slice(index, end);
    let value;
    try { value = JSON.parse(json); } catch { continue; }
    // 前面紧挨着 `"键":`、`[` 或 `},`：外面还有一层没写完，它不是结论本身
    if (hasDuplicateKey(json) || /(?:"\s*:|\[|[}\]]\s*,)\s*$/.test(text.slice(Math.max(0, index - 80), index))) return null;
    return { value, before: text.slice(0, index), after: text.slice(end) };
  }
  return null;
}

/** 后面是不是又给了别的结构或单独的值。成对的方括号（`defects[0]`）是说明文字。 */
function hasAnotherValue(tail) {
  if (/```|[{}]/.test(tail) || isJson(tail) || BARE_VALUE.test(tail)) return true;
  let rest = tail;
  for (let prev = ''; prev !== rest;) {
    prev = rest;
    rest = rest.replace(/\[[^[\]"]*\]/g, ' ');
  }
  return /[[\]]/.test(rest);
}

function contradicts(verdict, before, tail, summary) {
  // 结论前面只看紧挨着的那一行：更早的是推理过程，可以先否后肯
  const lastLine = before.replace(/```\w*\s*$/, '').trimEnd().split('\n').at(-1);
  if (verdict === 'passed' && (REJECTION.test(lastLine) || REJECTION.test(tail)
      || (typeof summary === 'string' && REJECTION.test(summary)))) return true;
  const lead = STATED_AT_END.exec(lastLine);
  const stated = [...tail.matchAll(STATED_ANYWHERE), ...(lead ? [lead] : [])];
  return stated.some(match => statedVerdict(match[1]) !== verdict)
    || (verdict === 'passed' ? SAYS_FAILED : SAYS_PASSED).test(tail);
}

/** 缺陷写成对象时拼成一句话；一个字都没有的照原样交给校验去拒绝。 */
function defectText(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item) || !Object.values(item).some(nonBlank)) return item;
  return Object.entries(item)
    .filter(([, value]) => value !== null && value !== '')
    .map(([key, value]) => `${key}: ${typeof value === 'string' ? value.trim() : JSON.stringify(value)}`)
    .join('；');
}

/** 统一写法。只补意思已经确定的字段，补不了的留给校验拒绝。 */
function normalize(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const out = { ...value };
  if (typeof out.verdict === 'string') out.verdict = VERDICTS.get(out.verdict.trim().toLowerCase()) ?? out.verdict;
  if (Array.isArray(out.defects)) out.defects = out.defects.map(defectText);
  if (out.verdict === 'passed') out.defects ??= [];
  if (out.verdict === 'failed' && !String(out.summary ?? '').trim() && nonBlank(out.defects?.[0])) out.summary = out.defects[0];
  return out;
}

/**
 * @param {string} rawText 评审员的原始输出
 * @returns {{ok:boolean, verdict:string, summary:string, defects:string[], reason?:string}}
 */
export function parseCriticVerdict(rawText) {
  const unreadable = reason => ({ ok: false, verdict: 'parse_error', summary: '', defects: [], reason });
  if (!nonBlank(rawText)) return unreadable('评审员没有输出有效文本');
  const found = lastObject(rawText);
  if (!found) return unreadable('输出里找不到完整的 JSON 结论');
  const tail = found.after.replace(MD_LINK, ' ').trim().replace(/^```(?:\s+|$)/, '');
  if (tail && hasAnotherValue(tail)) return unreadable('结论后面又出现了别的结构');
  const value = normalize(found.value);
  if (contradicts(value.verdict, found.before, tail, value.summary)) return unreadable('结论和正文的说法相反');
  return validateCriticVerdict(value);
}

/** 读不出结论时的追问。看过的不重看；还没看完就停下来的，让它先看完再答。 */
export function criticFollowUpPrompt(reason) {
  return [
    `刚才的回复读不出评审结论（${reason}）。看过的内容不用再核对，还没核对完的先核对完。`,
    '然后只输出一个 JSON 对象，前后不要有任何其它文字：',
    CRITIC_REPLY_SHAPE,
    '判 passed 时 defects 是空数组；判 failed 时至少写 1 条缺陷。',
  ].join('\n');
}
