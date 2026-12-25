/**
 * 审批卡上的 MCP 参数摘要 —— 能看到"它要干什么"，但看不到凭据。
 *
 * ## 为什么不能直接把 input 塞进卡片
 *
 * 原来 MCP 调用建审批时传的是 `input: null`（policy-hook.js），
 * 卡片上只有"调用外部工具 mcp__xxx__yyy"这一句 —— 用户看不到参数，
 * 等于盲批。但反过来直接把原始参数显示出来同样不行：
 * 模型可能把 API key 当参数传（有些 MCP 工具就是要求显式传 key），
 * 那张卡就成了凭据泄漏面（审批记录会落盘、会推给客户端）。
 *
 * 所以：结构完整保留、值按"是否像凭据"打码。
 *
 * ## 打码判定
 *
 * 三层，任意一层命中就打码：
 *   1. 键名像凭据（api_key / token / secret / password / authorization …），
 *      分成 name/value 写的、--password 后面跟着的、夹在文字里的 KEY=值 也算
 *   2. 键名正好是那个 MCP server 已存的 env / header 键名
 *   3. 值本身像凭据（Bearer 前缀、长随机串、sk- 前缀等）
 *
 * 第 2 条是关键：即使用户把凭据存在 env `FOO` 里、模型又恰好在参数里
 * 传了同一个名字，也能遮掉 —— 光看键名 `FOO` 是判断不出来的。
 */

/** 键名像凭据 */
const SECRET_KEY = /(api[-_]?key|apikey|token|secret|password|passwd|pwd|credential|authorization|auth[-_]?key|private[-_]?key|access[-_]?key|session[-_]?id|cookie|^auth$)/i;

/** 值像凭据 */
const SECRET_VALUE = [
  /^Bearer\s+\S+/i,
  /^Basic\s+\S+/i,
  /^sk-[A-Za-z0-9_-]{12,}/,
  /^gh[pousr]_[A-Za-z0-9]{16,}/,
  /^xox[baprs]-[A-Za-z0-9-]{10,}/,
  /^AKIA[0-9A-Z]{16}$/,
  // 长随机串：24 位以上、无空格、字母数字混合
  /^[A-Za-z0-9_+/=-]{24,}$/,
];

/** 夹在文字里的 API_KEY=xxx、--token=xxx，还有网址里的 access_token=xxx */
const NAMED_VALUE = /(?<![\w-])([\w-]{1,64})=(?:"[^"]*"|'[^']*'|[^\s&"'<>,;\u0080-\uffff]+)/g;

const MASK = '[已隐藏]';
/** 一层最多列几项，再多只说有多少。 */
const MAX_ITEMS = 20;
/** 列表写不下时，列出来的每一项至少留这么多字，排不开的只说还有几项。 */
const ITEM_ROOM = 40;

function looksSecretValue(value) {
  if (typeof value !== 'string') return false;
  const text = value.trim();
  if (!text) return false;
  return SECRET_VALUE.some((re) => re.test(text));
}

/**
 * 造一份可安全展示的参数摘要。
 *
 * @param {object|null|undefined} input 工具调用入参
 * @param {object} [opts]
 * @param {string[]} [opts.secretKeys] 该 server 已存的 env/header 键名（大小写不敏感）
 * @param {number} [opts.maxLength] 摘要总长上限
 * @param {number} [opts.depth] 套着的对象和列表往里写几层，默认只说有几项
 * @returns {string} 人话摘要
 */
export function mcpApprovalSummary(input, opts = {}) {
  const { secretKeys = [], maxLength = 400, depth = 0 } = opts;
  const secretSet = new Set(secretKeys.map((k) => String(k).toLowerCase()));
  const rules = {
    secretSet,
    isSecret: (name) => secretSet.has(String(name).toLowerCase()) || SECRET_KEY.test(name),
    longest: depth ? maxLength : 120,
  };

  if (input == null) return '(无参数)';
  if (typeof input !== 'object' || Array.isArray(input)) return clip(maskScalar(input, rules), 120);
  if (!Object.keys(input).length) return '(无参数)';
  return clip(listOf(input, rules, depth, maxLength), maxLength);
}

const clip = (text, room) => (text.length > room ? text.slice(0, Math.max(0, room - 1)) + '…' : text);

function describe(value, rules, depth, room) {
  if (!value || typeof value !== 'object') return clip(maskScalar(value, rules), Math.min(room, rules.longest));
  if (!depth) return Array.isArray(value) ? `[${value.length} 项]` : '{…}';
  const [open, close] = Array.isArray(value) ? '[]' : '{}';
  return open + listOf(value, rules, depth - 1, room - 2) + close;
}

/** 把一层里的各项写进 room 个字：短的写全，长的平分剩下的地方，顺序不变。这样公开范围、立即发送不会被长正文挤掉。 */
function listOf(value, rules, depth, room) {
  const list = Array.isArray(value);
  const all = Object.entries(value);
  // 名字和值分开写的：{name, value} 一对，或者 --password 后面跟着值
  const pair = !list && [value.name, value.key].some((name) => rules.isSecret(name ?? ''));
  const flag = (item) => typeof item === 'string' && /^-[^\s=]+$/.test(item) && rules.isSecret(item);
  const write = ([key, item], space = Infinity) => {
    if (list) return flag(value[key - 1]) && !/^-/.test(item) ? MASK : describe(item, rules, depth, space);
    const secret = rules.isSecret(key) || (pair && key === 'value');
    return key + '=' + (secret ? MASK : describe(item, rules, depth, space - key.length - 1));
  };
  const rest = (shown) => (shown < all.length ? `, …(还有 ${all.length - shown} 项)` : '');

  const entries = all.slice(0, MAX_ITEMS);
  const parts = entries.map((entry) => write(entry));
  const whole = parts.join(', ') + rest(parts.length);
  if (whole.length <= room) return whole;

  const least = (n) => parts.slice(0, n).reduce((sum, part) => sum + Math.min(part.length, ITEM_ROOM) + 2, rest(n).length);
  let shown = parts.length;
  while (list && shown > 1 && least(shown) > room) shown -= 1;
  const spaces = share(parts.slice(0, shown).map((part) => part.length), room - 2 * (shown - 1) - rest(shown).length);
  return spaces.map((space, i) => (parts[i].length > space ? clip(write(entries[i], space), space) : parts[i])).join(', ') + rest(shown);
}

/** 把 room 分给各项：短的要多少给多少，剩下的由长的平分。 */
function share(lengths, room) {
  const out = [];
  let left = room;
  [...lengths.keys()].sort((a, b) => lengths[a] - lengths[b]).forEach((index, done) => {
    out[index] = Math.min(lengths[index], Math.floor(left / (lengths.length - done)));
    left -= out[index];
  });
  return out;
}

function maskScalar(value, rules) {
  if (value === null || value === undefined) return String(value);
  const text = (typeof value === 'string' ? value : JSON.stringify(value)).replace(/\s+/g, ' ');
  if (rules.secretSet.has(text.toLowerCase()) || looksSecretValue(text)) return MASK;
  return text.replace(NAMED_VALUE, (all, name) => (rules.isSecret(name) ? `${name}=${MASK}` : all));
}
