/**
 * 上下文构成报告：会话里到底塞了什么（纯逻辑，不读盘、不碰 store / config）。
 *
 * `tools/perf-report.mjs` 负责读 JSONL，这里只吃解析好的 entry 数组、吐聚合数：
 *   · 每次模型调用的真实提示 token（usage 的 input + cacheRead）与缓存命中；
 *   · 当前上下文（叶子链 + 最新压缩点 + context_edit）按来源分的构成；
 *   · user 侧「前面已经出现过的行」占比 —— 每轮重复注入的那部分；
 *   · 工具重复执行率（同一会话里同工具、同参数）；
 *   · 回放的思考计不计费：相邻两次调用的真实增量，对「新增思考 / 新增其他」做回归。
 *
 * ★ 只出聚合数：不回传正文、路径、模型全名或供应商 —— 这份报告要能直接贴进 issue。
 *   模型只给序号和「族」（deepseek / gpt / claude / other）。
 * ★ token 用保守估算（中文 1 字 1 token、其余 4 字符 1 token），只用来算比例和回归；
 *   真实总量一律以 usage 为准。
 * ★ 时钟不在这里读：`since` 由调用方给（毫秒时间戳，0 = 不限）。
 */

/** 与 context-budget 同一口径：CJK / 全角按 1 token/字，其余按 4 字符/token。 */
const CJK_RE = /[㐀-鿿豈-﫿＀-￯　-〿]/g;

/** 图片块按固定开销记（只用于构成比例，不参与真实总量）。 */
const IMAGE_TOKENS = 1000;

/** 回归至少要这么多样本才报系数，样本太少的系数只会误导。 */
const MIN_FIT_SAMPLES = 30;

/** 保守的文本 token 估算。 */
export function estimateTextTokens(text) {
  const s = String(text ?? '');
  if (!s) return 0;
  const cjk = s.match(CJK_RE)?.length ?? 0;
  return Math.ceil(cjk + (s.length - cjk) / 4);
}

function blocksOf(message) {
  const content = message?.content;
  if (Array.isArray(content)) return content;
  return typeof content === 'string' ? [{ type: 'text', text: content }] : [];
}

function textOf(message) {
  return blocksOf(message)
    .map((b) => (b?.type === 'text' && typeof b.text === 'string' ? b.text : ''))
    .join('\n');
}

/** 模型「族」：只按 id 粗分，报告里不出现全名。 */
export function modelFamily(id) {
  const s = String(id ?? '').toLowerCase();
  if (s.includes('deepseek')) return 'deepseek';
  if (s.includes('claude')) return 'claude';
  if (/(^|[/\-_.])(gpt|o\d)/.test(s)) return 'gpt';
  return 'other';
}

/** 按时间排序用的毫秒时间戳；拿不到返回 0（不过滤）。 */
function entryTime(entry) {
  if (typeof entry?.timestamp === 'string') {
    const t = Date.parse(entry.timestamp);
    if (Number.isFinite(t)) return t;
  }
  const n = Number(entry?.timestamp ?? entry?.message?.timestamp);
  return Number.isFinite(n) ? n : 0;
}

/**
 * 当前分支：从最后一条带 id 的 entry（叶子）沿 parentId 往回走。
 * 老格式没有 id / parentId 时按文件顺序当成一条直线。
 */
export function activeBranch(entries = []) {
  const list = (Array.isArray(entries) ? entries : [])
    .filter((e) => e && typeof e === 'object' && e.type !== 'session');
  if (!list.some((e) => e.id)) return list;
  const byId = new Map();
  let leaf = null;
  for (const e of list) {
    if (!e.id) continue;
    byId.set(e.id, e);
    leaf = e;
  }
  const out = [];
  const seen = new Set();
  for (let cur = leaf; cur && !seen.has(cur.id); cur = cur.parentId ? byId.get(cur.parentId) : null) {
    seen.add(cur.id);
    out.push(cur);
  }
  return out.reverse();
}

/**
 * 模型此刻看得到的上下文（与 pi 的 buildSessionProjection 同一规则）：
 *   · 有压缩点时：最新的压缩摘要 + firstKeptEntryId 起保留的原文（不含旧系统消息）+ 压缩之后的全部；
 *   · context_edit：replacement 为 null 的目标不出现，非 null 的替换正文。
 */
export function projectContext(branch = []) {
  let last = -1;
  branch.forEach((e, i) => { if (e?.type === 'compaction') last = i; });
  let selected = branch;
  if (last >= 0) {
    const comp = branch[last];
    const keptAt = branch.findIndex((e) => e?.id && e.id === comp.firstKeptEntryId);
    const kept = keptAt >= 0 && keptAt < last
      ? branch.slice(keptAt, last).filter((e) => !(e?.type === 'message' && e.message?.role === 'system'))
      : [];
    selected = [comp, ...kept, ...branch.slice(last + 1)];
  }
  const edits = new Map();
  for (const e of selected) if (e?.type === 'context_edit' && e.targetId) edits.set(e.targetId, e.replacement);
  const out = [];
  for (const e of selected) {
    if (e?.type === 'compaction' || e?.type === 'branch_summary') {
      out.push({ role: 'summary', content: [{ type: 'text', text: String(e.summary ?? '') }] });
      continue;
    }
    if (e?.type === 'custom_message') {
      out.push({ role: 'user', content: e.content });
      continue;
    }
    if (e?.type !== 'message' || !e.message) continue;
    if (e.id && edits.has(e.id)) {
      const replacement = edits.get(e.id);
      if (replacement === null) continue;
      out.push({ ...e.message, content: typeof replacement === 'string' ? [{ type: 'text', text: replacement }] : replacement });
      continue;
    }
    out.push(e.message);
  }
  return out;
}

/** 群聊提示的分段：简报（【部门】之前）/ 群规与花名册 / 群聊记录 / 「现在轮到你」之后。 */
function userSections(text) {
  const a = text.indexOf('【部门】');
  const n = text.indexOf('【现在轮到你');
  if (a < 0 || n < a) return [['userOther', text]];
  const f = text.indexOf('【群里刚刚发生的事');
  const out = [['userBrief', text.slice(0, a)]];
  if (f > a && f < n) out.push(['userGroupRules', text.slice(a, f)], ['userTranscript', text.slice(f, n)]);
  else out.push(['userGroupRules', text.slice(a, n)]);
  out.push(['userGroupRules', text.slice(n)]);
  return out;
}

const COMPOSITION_KEYS = Object.freeze([
  'toolResult', 'thinking', 'toolCall', 'assistantText',
  'userTranscript', 'userGroupRules', 'userBrief', 'userOther',
  'summary', 'system', 'tools',
]);

function emptyComposition() {
  return Object.fromEntries(COMPOSITION_KEYS.map((k) => [k, 0]));
}

/** 工具调用参数的稳定键：对象键排序后再序列化，同参不同序也算同一次调用。 */
function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

function usageOf(message) {
  if (message?.role !== 'assistant' || !message.usage) return null;
  if (message.stopReason === 'error' || message.stopReason === 'aborted') return null;
  const u = message.usage;
  const input = Number(u.input ?? u.inputTokens ?? 0) || 0;
  const cacheRead = Number(u.cacheRead ?? 0) || 0;
  const prompt = input + cacheRead;
  return prompt > 0 ? { prompt, cacheRead } : null;
}

/**
 * 单个会话的聚合（只含数字）。
 *
 * @param {Array<object>} entries 解析好的 JSONL 行（坏行由调用方丢掉）
 * @param {{since?: number}} [opts] 只统计这个时间点之后的调用 / 增量 / 工具调用
 */
export function analyzeSession(entries = [], { since = 0 } = {}) {
  const branch = activeBranch(entries);
  const context = projectContext(branch);
  const composition = emptyComposition();
  const seenLines = new Set();
  let userTokens = 0;
  let userRepeatTokens = 0;
  let system = null;

  for (const m of context) {
    if (m.role === 'system') { system = m; continue; }
    if (m.role === 'summary') { composition.summary += estimateTextTokens(textOf(m)); continue; }
    if (m.role === 'user') {
      const text = textOf(m);
      for (const [key, part] of userSections(text)) composition[key] += estimateTextTokens(part);
      composition.userOther += blocksOf(m).filter((b) => b?.type === 'image').length * IMAGE_TOKENS;
      for (const raw of text.split('\n')) {
        const line = raw.trim();
        if (line.length < 8) continue;
        const k = estimateTextTokens(line);
        userTokens += k;
        if (seenLines.has(line)) userRepeatTokens += k;
        else seenLines.add(line);
      }
      continue;
    }
    if (m.role === 'assistant') {
      for (const b of blocksOf(m)) {
        if (b?.type === 'text') composition.assistantText += estimateTextTokens(b.text);
        else if (b?.type === 'thinking') composition.thinking += estimateTextTokens(b.thinking ?? b.text);
        else if (b?.type === 'toolCall') composition.toolCall += estimateTextTokens(JSON.stringify(b.arguments ?? {})) + 10;
      }
      continue;
    }
    if (m.role === 'toolResult') {
      const blocks = blocksOf(m);
      composition.toolResult += estimateTextTokens(textOf(m))
        + blocks.filter((b) => b?.type === 'image').length * IMAGE_TOKENS;
    }
  }
  if (system) {
    const sections = system.sections && typeof system.sections === 'object' ? Object.values(system.sections) : [];
    composition.system += sections.reduce((acc, s) => acc + estimateTextTokens(s), 0)
      + estimateTextTokens(typeof system.content === 'string' ? system.content : textOf(system));
    composition.tools += Math.ceil(JSON.stringify(system.toolsAdded ?? []).length / 4);
  }

  // 调用、增量与工具重复：走整条分支（不只是压缩后的投影），按 since 过滤。
  const calls = [];
  const deltas = [];
  const toolKeys = new Set();
  let toolCalls = 0;
  let toolRepeats = 0;
  let compactions = 0;
  let prevReal = null;
  let prevId = '';
  let dOther = 0;
  let dThink = 0;
  let crossed = false;
  for (const e of branch) {
    const at = entryTime(e);
    if (e?.type === 'compaction') {
      if (at >= since) compactions += 1;
      prevReal = null;
      continue;
    }
    // 语境被改写 / 换了模型：前后两次调用的提示不再可比，增量链断开
    if (e?.type === 'context_edit' || e?.type === 'model_change') { prevReal = null; continue; }
    if (e?.type !== 'message' || !e.message) continue;
    const m = e.message;
    if (m.role === 'system') { prevReal = null; continue; }
    if (m.role === 'user' || m.role === 'toolResult') {
      if (m.role === 'user') crossed = true;
      dOther += estimateTextTokens(textOf(m));
      continue;
    }
    if (m.role !== 'assistant') continue;
    const usage = usageOf(m);
    const family = modelFamily(m.model);
    const id = String(m.model ?? '').split('/').pop() || 'unknown';
    if (usage && at >= since) {
      calls.push({ prompt: usage.prompt, cacheRead: usage.cacheRead });
      if (prevReal !== null && prevId === id && dOther + dThink > 0) {
        deltas.push({ id, family, other: dOther, think: dThink, real: usage.prompt - prevReal, crossed });
      }
    }
    if (usage) {
      prevReal = usage.prompt;
      prevId = id;
      dOther = 0;
      dThink = 0;
      crossed = false;
    } else {
      prevReal = null;
    }
    for (const b of blocksOf(m)) {
      if (b?.type === 'text') dOther += estimateTextTokens(b.text);
      else if (b?.type === 'thinking') dThink += estimateTextTokens(b.thinking ?? b.text);
      else if (b?.type === 'toolCall') {
        dOther += estimateTextTokens(JSON.stringify(b.arguments ?? {})) + 10;
        if (at >= since) {
          const key = `${b.name ?? ''}\u0000${stableJson(b.arguments ?? {})}`;
          toolCalls += 1;
          if (toolKeys.has(key)) toolRepeats += 1;
          else toolKeys.add(key);
        }
      }
    }
  }

  return { composition, userTokens, userRepeatTokens, calls, deltas, toolCalls, toolRepeats, compactions };
}

/** 最小二乘：y ≈ X·β。矩阵奇异或数据不足返回 null。 */
export function leastSquares(rows, ys) {
  if (!rows.length || rows.length !== ys.length) return null;
  const n = rows[0].length;
  const A = Array.from({ length: n }, () => new Array(n).fill(0));
  const b = new Array(n).fill(0);
  for (let i = 0; i < rows.length; i += 1) {
    for (let j = 0; j < n; j += 1) {
      b[j] += rows[i][j] * ys[i];
      for (let k = 0; k < n; k += 1) A[j][k] += rows[i][j] * rows[i][k];
    }
  }
  for (let i = 0; i < n; i += 1) {
    let p = i;
    for (let r = i + 1; r < n; r += 1) if (Math.abs(A[r][i]) > Math.abs(A[p][i])) p = r;
    if (Math.abs(A[p][i]) < 1e-9) return null;
    [A[i], A[p]] = [A[p], A[i]];
    [b[i], b[p]] = [b[p], b[i]];
    for (let r = i + 1; r < n; r += 1) {
      const f = A[r][i] / A[i][i];
      for (let k = i; k < n; k += 1) A[r][k] -= f * A[i][k];
      b[r] -= f * b[i];
    }
  }
  const x = new Array(n).fill(0);
  for (let i = n - 1; i >= 0; i -= 1) {
    let s = b[i];
    for (let k = i + 1; k < n; k += 1) s -= A[i][k] * x[k];
    x[i] = s / A[i][i];
  }
  return x.every(Number.isFinite) ? x : null;
}

function fitDeltas(list) {
  if (list.length < MIN_FIT_SAMPLES) return { n: list.length, think: null, other: null };
  const fit = leastSquares(list.map((d) => [1, d.other, d.think]), list.map((d) => d.real));
  // `|| 0`：把 -0 归一成 0（报告里出现「-0」只会让人以为是负系数）
  const round = (v) => (v === null || v === undefined ? null : (Math.round(v * 100) / 100) || 0);
  return { n: list.length, think: round(fit?.[2]), other: round(fit?.[1]) };
}

/**
 * 回放思考的计费系数，按模型分组（同一回合内 / 跨回合分开回归）。
 * 系数 ≈1 表示按全额计费，≈0 表示没算进提示。
 */
export function reasoningCoefficients(deltas = []) {
  const byId = new Map();
  for (const d of deltas) {
    const g = byId.get(d.id) ?? { family: d.family, within: [], cross: [] };
    (d.crossed ? g.cross : g.within).push(d);
    byId.set(d.id, g);
  }
  return [...byId.values()]
    .sort((x, y) => (y.within.length + y.cross.length) - (x.within.length + x.cross.length))
    .map((g, i) => ({ label: `#${i + 1}`, family: g.family, within: fitDeltas(g.within), cross: fitDeltas(g.cross) }));
}

function quantile(sorted, q) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1)))];
}

/**
 * 多个会话合成一份报告。
 *
 * @param {Array<{stats: ReturnType<typeof analyzeSession>, live: boolean}>} sessions
 *   live = 这个会话文件还被 state.sessions 指着（模型当前真在用它的上下文）
 */
export function summarizeContext(sessions = []) {
  const prompts = [];
  let cacheRead = 0;
  let promptTotal = 0;
  const composition = emptyComposition();
  let userTokens = 0;
  let userRepeatTokens = 0;
  let toolCalls = 0;
  let toolRepeats = 0;
  let compactions = 0;
  const deltas = [];
  let live = 0;
  for (const { stats, live: isLive } of sessions) {
    for (const c of stats.calls) {
      prompts.push(c.prompt);
      cacheRead += c.cacheRead;
      promptTotal += c.prompt;
    }
    deltas.push(...stats.deltas);
    toolCalls += stats.toolCalls;
    toolRepeats += stats.toolRepeats;
    compactions += stats.compactions;
    if (!isLive) continue;
    live += 1;
    for (const k of COMPOSITION_KEYS) composition[k] += stats.composition[k];
    userTokens += stats.userTokens;
    userRepeatTokens += stats.userRepeatTokens;
  }
  prompts.sort((a, b) => a - b);
  const total = COMPOSITION_KEYS.reduce((acc, k) => acc + composition[k], 0);
  const share = (v, of) => (of > 0 ? Math.round((v / of) * 1000) / 1000 : null);
  return {
    sessions: { files: sessions.length, live },
    calls: {
      n: prompts.length,
      promptP50: quantile(prompts, 0.5),
      promptP90: quantile(prompts, 0.9),
      promptP99: quantile(prompts, 0.99),
      promptMax: prompts.length ? prompts[prompts.length - 1] : null,
      cacheShare: share(cacheRead, promptTotal),
    },
    composition: {
      totalTokens: total,
      shares: Object.fromEntries(COMPOSITION_KEYS.map((k) => [k, share(composition[k], total)])),
    },
    userRepeatShare: share(userRepeatTokens, userTokens),
    toolReexecution: { calls: toolCalls, repeats: toolRepeats, rate: share(toolRepeats, toolCalls) },
    compactions,
    reasoning: reasoningCoefficients(deltas),
  };
}
