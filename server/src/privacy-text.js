/**
 * 模型请求中的文本脱敏。只在原文上定位，不读配置、不做 IO、不保留用户数据。
 * 代号由调用方分配。密码只做遮盖，不还原；本模块不保存任何映射。
 */

import { createRequire } from 'node:module';

const FIELDS = new Map();
for (const [kind, names] of Object.entries({
  PASSWORD: ['password', 'passwd', 'pwd', 'passphrase', 'loginpassword', 'newpassword', 'oldpassword',
    'currentpassword', 'confirmpassword', 'userpassword', '密码', '登录密码', '口令'],
  API_KEY: ['apikey', 'xapikey', 'secret', 'clientsecret', 'secretkey', 'accesskey', 'accesskeyid',
    'secretaccesskey', 'appsecret', 'apisecret', '密钥', 'api密钥', '秘钥', 'api秘钥'],
  TOKEN: ['token', 'accesstoken', 'refreshtoken', 'authtoken', 'idtoken', 'apitoken', 'sessiontoken',
    'bottoken', 'authorization', 'proxyauthorization', '令牌', '访问令牌', '授权令牌'],
  PRIVATE_KEY: ['privatekey', '私钥'],
})) for (const name of names) FIELDS.set(name, kind);

const ENV_FIELD = /[_-](password|passwd|pwd|passphrase|api[_-]?key|secret[_-]?access[_-]?key|secret|private[_-]?key|token)$/i;
const normalize = (key) => key.toLowerCase().replace(/[-_ \t]/g, '');

/** 识别完整的字段名和带前缀的凭据环境变量。普通 key、用量统计字段保持原样。 */
export function privacyFieldKind(key) {
  if (typeof key !== 'string' || key.length > 120) return null;
  const name = key.trim();
  const kind = FIELDS.get(normalize(name));
  if (kind) return kind;
  if (/^(?:登录|登陆|账号|账户|用户|访问|数据库|支付|交易|管理员|新|旧|当前|初始|临时|确认)(?:密码|口令)$/.test(name)) {
    return 'PASSWORD';
  }
  const suffix = ENV_FIELD.exec(name);
  if (!suffix || /^(?:max|total|count|budget|input|output|prompt|completion)[_-]token$/i.test(name)) return null;
  return FIELDS.get(normalize(suffix[1])) ?? null;
}

// 键名只在明确赋值、命令行参数或自然语言说明时才匹配，不把 "token 预算" 当作凭据。
const FIELD = /(?<!\w)(?<field>(?:api|private|secret)[ \t]+key|(?:access|refresh|auth)[ \t]+token|[a-z_][\w-]{0,79})/;
const CHINESE = /(?<zh>(?:api[ \t]*)?[密秘]钥|密码|口令|令牌|私钥)/;
// 用句点或下标访问属性时只识别最后一段名字；允许 JSON 键值之间的换行。
const ASSIGN = /(?:\\?["'`](?:[ \t]*\])?)?\s*(?:[:：]|=(?![=>]))/;
const LABEL = new RegExp([
  /(?<!\w)(?<flag>--[\w-]{2,80})[ \t]+/.source,
  /\b(?:use|using|with|enter)[ \t]+(?:the[ \t]+)?(?<spoken>password|passwd|pwd|passphrase)[ \t]+(?!is\b)/.source,
  // 中文逗号口述只在后面明确要求登录时成立，不吞普通表头。
  /(?<dictated>密码|口令)[，,][ \t]*(?=[^\s，,]{1,256}[，,][ \t]*(?:请)?(?:帮我)?登[录陆])/.source,
  /(?<=用|输入)(?<adjacent>密码|口令)(?=[\w"'`“‘「『])/.source,
  FIELD.source + '(?:' + ASSIGN.source + '|' + /[ \t]+is[ \t]+|[ \t]*[是为][ \t]*[:：]?/.source + ')',
  CHINESE.source + '(?:' + ASSIGN.source + '|' + /[ \t]*[是为][ \t]*[:：]?|[ \t]+/.source + ')',
].join('|'), 'gi');
const QUOTES = new Map([['"', '"'], ["'", "'"], ['`', '`'], ['「', '」'], ['“', '”'], ['‘', '’'], ['『', '』']]);
const BARE = /(?:[^\s,;，。；、！？："'`“”‘’「」『』()[\]{}&]|&(?![\w-]{1,64}=)|\([^\s,;，。；"'`()]*\)?)+/y;
const QUERY = /[^\s#&"'`<>，。；！？)）\]}]+/y;
const AUTH = /(?:Bearer|Basic)[ \t]+/iy;
const PLACEHOLDER = /^(?:null|undefined|none|true|false|bool|boolean|integer|number|string|str|object|redacted|hidden|masked|secret|token|password|passwd|pwd|(?:your|insert|replace|example|dummy|test)[_-]?(?:api[_-]?)?(?:key|token|secret|password)(?:[_-]?here)?|(?:sk-(?:proj-|ant-)?)?[x*•.…_-]{3,}|已脱敏|已隐藏)$/i;
const REFERENCE = /^(?:\$[a-z_][\w.]*|%[\w.]+%|(?:process\.env|import\.meta\.env|os\.environ|env|secrets|config|settings|form|args|request|this)(?:\.[\w.]+)?|(?:apiKey|accessToken|refreshToken))$/i;

function skipValue(value, kind, { quoted, query, key, next }) {
  if (!value.trim() || PLACEHOLDER.test(value)) return true;
  // 引号里的符号通常是凭据本身。仅跳过完整的脱敏标记和明确的示例占位符。
  if (quoted) {
    return /^\[(?:(?:EMAIL|PHONE|PASSWORD|TOKEN|API_KEY|PRIVATE_KEY)_[0-9a-f]{8}_[1-9]\d*|已脱敏|已隐藏)\]$/.test(value) ||
      /^\$\{(?:PASSWORD|PASSWD|TOKEN|API_KEY|SECRET|PRIVATE_KEY)\}$/.test(value);
  }
  if (REFERENCE.test(value)) return true;
  if (value === '$' && (next === '{' || next === '(')) return true;
  if (/^(?:\$\{|\{\{|<[^>]*>|\[|https?:\/\/|\.{3})/.test(value) || value.endsWith('…')) return true;
  if (!query && /^(?:getenv|os\.getenv|process\.env|os\.environ)$/i.test(value)) return true;
  if (!query && /^(?:[\w$.]+\.)?(?:get|read|fetch|load|input|prompt|resolve)\w*\(/i.test(value)) return true;
  if (kind === 'TOKEN' && !query && key.toLowerCase() === 'token' &&
      /^(?:\d+(?:\.\d+)?[kmb]?|预算|用量|数量|上限)$/i.test(value)) return true;
  return false;
}

function valueAt(text, start, query) {
  // 工具日志可能用 JSON 字符串包含第二层 JSON。
  if (text.startsWith('\\"', start)) {
    start += 2;
    let end = start;
    while (end < text.length && text[end] !== '\n' && text[end] !== '\r') {
      if (text.startsWith('\\"', end)) break;
      end += text.startsWith('\\\\\\"', end) ? 4 : 1;
    }
    return { start, end, quoted: true };
  }
  const quote = QUOTES.get(text[start]);
  if (quote) {
    // 转义引号属于原值。在换行处停止，避免损坏的引号吞掉余下各行。
    let end = ++start;
    while (end < text.length && text[end] !== quote && text[end] !== '\n' && text[end] !== '\r') {
      if (text[end] === '\\' && end + 1 < text.length) end++;
      end++;
    }
    return { start, end, quoted: true };
  }
  const token = query ? QUERY : BARE;
  token.lastIndex = start;
  if (!token.test(text)) return null;
  let end = token.lastIndex;
  if (text[end - 1] === '.') end--;
  return { start, end, quoted: false };
}

function assignments(text, add) {
  const labels = new RegExp(LABEL);
  let match;
  while ((match = labels.exec(text))) {
    const { field, flag, zh, spoken, adjacent, dictated } = match.groups;
    const key = field ?? zh ?? spoken ?? adjacent ?? dictated ?? flag.slice(2);
    const query = /[?&#]/.test(text[match.index - 1] ?? '');
    const kind = query && /^key$/i.test(key) ? 'API_KEY'
      : query && /^auth$/i.test(key) ? 'TOKEN' : privacyFieldKind(key);
    if (!kind) continue;
    let offset = labels.lastIndex;
    while (/[ \t\r\n]/.test(text[offset] ?? '')) offset++;
    if (/^https?:\/\//i.test(text.slice(offset, offset + 8))) continue;
    if (flag && text.startsWith('--', offset)) continue;
    if (kind === 'TOKEN') {
      AUTH.lastIndex = offset;
      if (AUTH.test(text)) offset = AUTH.lastIndex;
    }
    const value = valueAt(text, offset, query);
    if (!value) continue;
    let { start, end, quoted } = value;
    if (kind === 'TOKEN' && quoted) {
      AUTH.lastIndex = start;
      if (AUTH.test(text)) start = AUTH.lastIndex;
    }
    // 用过的候选值不反复扫描，避免一行大量无分隔标签退化成平方级。
    labels.lastIndex = end;
    if (!quoted && !query) {
      const tail = text.slice(start, end).search(/(?:请|帮我|然后|来?登[录陆])/);
      if (tail > 0) end = start + tail;
    }
    const raw = text.slice(start, end);
    if (skipValue(raw, kind, { quoted, query, key, next: text[end] })) continue;
    if (spoken && !quoted && /^[a-z]+$/i.test(raw) && !/^\s+to\s+(?:log|sign|connect|unlock|authenticate)/i.test(text.slice(end, end + 32))) continue;
    // “密码是用户设置的”等叙述不能吞整句。明确引号、赋值符和“用密码 … 登录”可携带中文。
    if (!quoted && !/[=:：]/.test(match[0])) {
      if (/^(?:required|optional|a|an|the|invalid|missing|not)$/i.test(raw)) continue;
      if (/[\u3400-\u9fff]/.test(raw) && text[match.index - 1] !== '用' && !/\d/.test(raw)) continue;
    }
    if (raw.startsWith('-----BEGIN') && !quoted) continue;
    if (query && key.toLowerCase() === 'key' && raw.length < 12) continue;
    add(kind, start, end);
    labels.lastIndex = end;
  }
}

const BEGIN = /-----BEGIN ((?:(?:RSA|DSA|EC|OPENSSH|ENCRYPTED|PGP|ED25519) )?PRIVATE KEY(?: BLOCK)?)-----/g;
function privateKeys(text, add) {
  const pattern = new RegExp(BEGIN);
  // 同类头部反复出现、尾部缺失时，只搜索一次余下文本。
  const missing = new Set();
  let header;
  while ((header = pattern.exec(text))) {
    const label = header[1];
    if (missing.has(label)) continue;
    const tail = `-----END ${label}-----`;
    const end = text.indexOf(tail, pattern.lastIndex);
    if (end < 0) {
      missing.add(label);
      continue;
    }
    pattern.lastIndex = end + tail.length;
    add('PRIVATE_KEY', header.index, pattern.lastIndex);
  }
}

// 无上下文时只接受有明确提供方格式的密钥。没有前缀的长数串、UUID、哈希均不猜测。
const API_KEYS = /(?<![\w])(?:sk-[A-Za-z0-9_-]{16,}|(?:sk_(?:live_|test_)?|gsk_|xai-)[A-Za-z0-9_-]{20,}|nvapi-[A-Za-z0-9_-]{10,}|(?:AKIA|ASIA)[A-Z0-9]{16}(?!\w)|AIza[A-Za-z0-9_-]{30,})/g;
const TOKENS = /(?<![\w])(?:gh[pousr]_[A-Za-z0-9]{20,}|(?:github_pat_|glpat-|hf_|npm_)[A-Za-z0-9_-]{16,}|xox[abprs]-[A-Za-z0-9-]{10,}|eyJ[\w-]{6,}\.[\w-]{6,}\.[\w-]{6,})/g;
const BEARER = /\bBearer[ \t]+([a-z0-9_~+/=-][a-z0-9_.~+/=-]{6,}[a-z0-9_~+/=-])/gi;
const EMAIL = /(?<![\w.%+-])[\w.%+-]{1,64}@(?:[a-z0-9-]{1,63}\.)+[a-z]{2,63}(?![\w-])/gi;
const require = createRequire(import.meta.url);
let numberPlans;
/** 号码库很重，第一次要认号码时才加载。 */
const phoneRules = () => (numberPlans ??= loadPhoneRules());
// 各国的本地号没有统一长度，且部分地区（例如北美）手机和固话共用号段。
// 预编译号码库的移动号段与国内拨号前缀，避免每段长对话逐个国家试解析。
function loadPhoneRules() {
  const { Metadata, getCountries, isPossiblePhoneNumber } = require('libphonenumber-js/core');
  const metadata = require('libphonenumber-js/metadata.max.json');
  const meta = new Metadata(metadata);
  const patterns = new Set();
  for (const country of getCountries(metadata)) {
    meta.selectNumberingPlan(country);
    const plan = meta.numberingPlan;
    const mobile = plan.type('MOBILE')?.pattern();
    const pattern = mobile ?? plan.nationalNumberPattern();
    const body = pattern || plan.type('FIXED_LINE')?.pattern();
    if (!body) continue;
    const prefix = plan.nationalPrefix();
    patterns.add((prefix ? '(?:' + prefix + ')?' : '') + '(?:' + body + ')');
  }
  const mobile = new RegExp('^(?:' + [...patterns].join('|') + ')$');
  return { isMobile: (digits) => mobile.test(digits), isPossible: (number) => isPossiblePhoneNumber(number, metadata) };
}
// 大陆手机号按自己的写法认：11 位连写，或 3-4-4、3-8、7-4 分组，前面可以带 86。
// 不看旁边挨着什么数字，序号、年龄、时间都不影响。小数不算；跟在别国区号后面的，留给下面的通用规则。
const GAP = '(?: ?- ?|[ .])?';
const MAINLAND = new RegExp(String.raw`(?<![\w+]|[^\n\d]\d+\.|\b0\.|\+\d{1,3}[ .-]?)` +
  String.raw`(?:(?:(?:\+ ?|00)?86|\((?:\+|00)?86\))${GAP})?` +
  String.raw`(?:1[3-9]\d|\(1[3-9]\d\))${GAP}\d{4}${GAP}\d{4}(?!\w|\.\d)`, 'g');
// 括号只认成对的区号；「时:分:秒」里的两位数和「1. 」这样的序号不当作号码的开头。
const PHONE = /(?<![\w+])(?!(?<=\d:)\d\d(?!\d))(?:\(\+\d{1,3}\) ?|\+[ \t]*)?(?:\d|\(\d[\d-]{0,5}\))(?:[\d -]|\.(?! )|\(\d[\d-]{0,5}\)){2,48}\d(?!\w|[.-]\d)/g;
// 用横线连着、或带括号区号的本地写法，旁边有别的数字时单独认。
const JOINED = /(?<![\w.-])(?:\(\d{2,4}\) ?|\d{2,5}-)\d{2,8}(?:-\d{2,4}){0,3}(?![\w-]|\.\d)/g;
const CONTACT_LABEL = /(?:电话|手機|電話|手机|联系(?:方式)?|移动|号码|號碼|手机号码|联系电话|联系我|短信|致电|拨打|連絡先|携帯|連絡|전화|전화번호|휴대폰|هاتف|جوال|मोबाइल|телефон|мобильный|phone|mobile|cell(?:phone)?|call(?: me)?|tel(?:ephone)?|tél(?:éphone)?|handy|telefon[o]?|teléfono|celular|portable|móvil|whatsapp|sms|contact)(?:[ _-]*(?:no\.?|number))?["'’\s:=：#\-]*$/iu;
const NUMBER_LABEL = /(?:订单(?:号|编号)?|编号|版本|单号|时间戳|流水号|运单号|邮编|序列号|订单ID|金额|数量|预算|工单号|timestamp|createdAt|updatedAt|order|ticket|tracking|invoice|build|version|amount|tokens?|budget|bytes|\bid|[_-]id|zip|postal)(?:[ _-]*(?:id|no\.?|number))?["'\s:=：#\-]*$/i;
const DATE_OR_IP = /^(?:(?:19|20)\d{2}[-. ]\d{1,2}[-. ]\d{1,2}(?: \d{1,2})?|\d{1,2}[-. ]\d{1,2}[-. ](?:19|20)\d{2}|(?:\d{1,3}\.){3}\d{1,3})$/;
const COMPACT_DATE = /^(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/;
const isDate = (value) => DATE_OR_IP.test(value) || COMPACT_DATE.test(value);
const international = (value) => /^(?:\(?\+|00)/.test(value);

/** 结构化参数保留电话字段的语境，短号也能按当地格式识别。 */
export const isPhoneField = (key) => typeof key === 'string' && CONTACT_LABEL.test(key);

const DIGIT = /\p{Nd}/u;
// 各种文字的数字、全角括号和加号、特殊的空格和横线，都换成键盘上的那一个；JSON 里写成 \n 的当作换行。长度不变，位置就不变。
const plainText = (source) => source.replace(/\\[nrt]|(?![\d -])[\p{Nd}\p{Zs}\p{Pd}−（）＋]/gu, (char) => {
  if (char.length > 1) return char[0] === '\\' ? '\n\n' : char;
  if ('（）＋'.includes(char)) return '()+'['（）＋'.indexOf(char)];
  if (!DIGIT.test(char)) return /\p{Zs}/u.test(char) ? ' ' : '-';
  // Unicode 十进制数字按 0..9 连续编码。
  let first = char.charCodeAt(0);
  while (DIGIT.test(String.fromCharCode(first - 1))) first--;
  return String((char.charCodeAt(0) - first) % 10);
});

// 没写「电话」时，本地写法只认以 0 或括号区号开头的，和北美的 3-3-4。日期、版本号、表格里的数字不是这样写的。
function groupedPhone(value) {
  if (value.includes('.') && !/^\d+(?:\.\d+){2,}$/.test(value)) return false;
  if (/^[2-9]\d\d[ .-]\d{3}[ .-]\d{4}$/.test(value)) return true;
  const area = /^\(\d{2,4}\)/.test(value);
  if (!area && !value.startsWith('0')) return false;
  const parts = value.split(/\D+/).filter(Boolean);
  if (parts.length > 2) return parts.every((part) => part.length <= 6);
  return parts.length === 2 && (area || (/^\d{2,5}$/.test(parts[0]) && /^\d{6,8}$/.test(parts[1])));
}

function isPhone(value, local) {
  const digits = value.replace(/\D/g, '');
  if (international(value)) {
    const dial = value.startsWith('00') ? digits.slice(2) : digits;
    // 可拨长度即可，不要求已分配的具体号段，避免遗漏新发放和示例号码。
    return dial.length >= 5 && dial.length <= 15 && (phoneRules().isPossible('+' + dial) ||
      (/^\(?\+\d/.test(value) && dial.length >= 7));
  }
  return (local && digits.length >= 4 && digits.length <= 15) ||
    // 大陆手机号的其他分组，如 4-3-4、3-3-5。只有两段的和表格里的两列数字分不开，不算。
    (/^(?:86)?1[3-9]\d{9}$/.test(digits) && /^(?:86[ -]?)?1[3-9]\d{1,3}([ -])\d{2,5}(?:\1\d{2,5})+$/.test(value)) ||
    (digits.length >= 7 && digits.length <= 12 && groupedPhone(value) && phoneRules().isMobile(digits)) ||
    // 部分本地格式会额外插入运营商接入码，按分组形状识别。
    (digits.length >= 7 && digits.length <= 15 && /^(?:0\d{2,4} 15-|8 0\d{2} )/.test(value));
}

function phones(source, add) {
  let text = plainText(source);
  const label = (at) => {
    const before = text.slice(Math.max(0, at - 45), at);
    return CONTACT_LABEL.test(before) ? 'contact' : NUMBER_LABEL.test(before) ? 'number' : '';
  };
  // 认出来的换成竖线，不再和旁边的数字拼在一起。写明是订单号、数量的不算。
  text = text.replace(MAINLAND, (value, at) => {
    if (label(at) === 'number') return value;
    add('PHONE', at, at + value.length);
    return '|'.repeat(value.length);
  });

  // 单个候选的长度有限。先分离日期和 IP，再看整段；不拆分连续的 ID。
  function scan(value, start, local) {
    if (isDate(value) && !local) return;
    const gaps = [...value.matchAll(/ +/g)].map((gap) => [value.slice(0, gap.index), value.slice(gap.index + gap[0].length)]);
    const dated = gaps.find(([a]) => isDate(a));
    if (dated) return scan(dated[1], start + value.length - dated[1].length, false);
    // 后面是日期的从日期前切开；整段不是号码时，看是不是号码后面跟着别的数字。
    const [number, rest] = gaps.find(([a, b]) => isDate(b) && isPhone(a, local)) ??
      (isPhone(value, local) ? [value] : gaps.findLast(([a]) => isPhone(a, false))) ?? [];
    if (number) {
      add('PHONE', start, start + number.length);
      if (rest) scan(rest, start + value.length - rest.length, false);
      return;
    }
    for (const { 0: part, index } of value.matchAll(JOINED)) {
      if (!isDate(part) && isPhone(part, false)) add('PHONE', start + index, start + index + part.length);
    }
  }

  for (const { 0: value, index } of text.matchAll(PHONE)) {
    const kind = label(index);
    if (kind === 'contact' || value.startsWith('+')) scan(value, index, kind === 'contact');
    // 隔着两个以上空格的是表格的列，一列一列看。
    else if (kind !== 'number' || international(value)) {
      for (const column of value.matchAll(/\S+(?: \S+)*/g)) scan(column[0], index + column.index, false);
    }
  }
}

const USERINFO = /\b[a-z][\w+.-]{1,15}:\/\/[^:@\s/?#]*:([^@\s/?#]+)@/gi;

/** 找出要遮的片段，按位置排好，互不重叠。personal 仅控制普通邮箱和手机号。 */
export function findPrivacyText(source, personal = true) {
  const spans = [];
  const add = (kind, start, end) => spans.push({ kind, start, end });
  privateKeys(source, add);
  for (const match of source.matchAll(USERINFO)) {
    const end = match.index + match[0].length - 1;
    if (!skipValue(match[1], 'PASSWORD', { query: true })) add('PASSWORD', end - match[1].length, end);
  }
  assignments(source, add);
  for (const m of source.matchAll(BEARER)) {
    if (PLACEHOLDER.test(m[1]) || REFERENCE.test(m[1])) continue;
    const end = m.index + m[0].length;
    add('TOKEN', end - m[1].length, end);
  }
  function detect(pattern, kind) {
    for (const m of source.matchAll(pattern)) {
      if (!PLACEHOLDER.test(m[0])) add(kind, m.index, m.index + m[0].length);
    }
  }
  detect(API_KEYS, 'API_KEY');
  detect(TOKENS, 'TOKEN');
  if (personal) {
    detect(EMAIL, 'EMAIL');
    phones(source, add);
  }

  // 优先匹配完整块和完整赋值，避免私钥或密码内的邮箱等被重复替换。
  spans.sort((a, b) => a.start - b.start || Number(b.kind === 'PASSWORD') - Number(a.kind === 'PASSWORD') || b.end - a.end);
  let covered = 0;
  return spans.filter(({ start, end }) => {
    if (start < covered) return false;
    covered = end;
    return true;
  });
}

/** 保留上下文，只把敏感值传给 replace(kind, original)。调用方可以用 find 复用识别结果。 */
export function maskPrivacyText(text, { personal = true, replace, find = findPrivacyText } = {}) {
  const source = String(text ?? '');
  if (!source) return source;
  const out = [];
  let cursor = 0;
  for (const { kind, start, end } of find(source, personal)) {
    out.push(source.slice(cursor, start), replace(kind, source.slice(start, end)));
    cursor = end;
  }
  if (!cursor) return source;
  out.push(source.slice(cursor));
  return out.join('');
}
