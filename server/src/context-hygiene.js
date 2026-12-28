/**
 * 上下文卫生：每次请求前，把发给模型的消息里「不必再带」的部分收起来（纯逻辑）。
 *
 * 只改**这一次请求**看到的内容：不落盘、不改 JSONL，开关一关就完全回到原行为。
 * 四件事，按顺序：
 *
 *   a. 收起旧工具输出 —— 前 cutoff 次调用产生的大输出换成「头 … 尾」存根；
 *   b. 去重 Orbis 注入的数据 —— 花名册按历史去重，任务字段只对比上一份同目标简报，
 *      切换目标、范围或父任务时保留完整简报；
 *   c. 去掉已结束回合的思考（默认关）—— 最后一条 user 消息之前的 thinking 块；
 *   d. 收起旧图片 —— 图片总量超过上限时从最旧的收起，一次收到一半，用户刚发的不动。
 *
 * 另外在压缩前把要总结的内容裁到模型读得下（fitForSummary）。
 *
 * ★ 缓存：a 的截止点按 EPOCH 取整，一条消息的呈现最多变一次；b 只依赖更早的消息，
 *   更早消息的呈现永远不变；c 只在新的 user 消息到来时改上一回合；d 收过一次之后要再攒
 *   一半的量才会再收。都不会每次请求打断前缀缓存。
 * ★ 一一对应：消息条数与顺序不变，只换内容 —— 估算按下标对齐 usage 的地方不受影响。
 * ★ 不改动入参：变了的消息浅拷贝一份新对象，没变的原样复用（估算会拿会话里的活对象来算）。
 * ★ 不碰的东西：系统消息、规则行、「现在轮到你」之后的尾部、群聊记录、用户原文。
 */
import { convertToLlm, serializeConversation } from '@earendil-works/pi-coding-agent';

import { asOverflow, photoLimit } from './context-limit.js';
import { estimateTextTokens as estimateTokens, unitCost } from './text-tokens.js';
export { estimateTokens };

/** 默认开关（环境变量覆盖见 config.js 的 contextHygiene）。c 默认关：每轮第一枪会断上一整轮缓存。 */
export const HYGIENE_DEFAULTS = Object.freeze({
  enabled: true,
  keepCalls: 8,
  epochCalls: 16,
  minTokens: 400,
  dedupe: true,
  stripReasoning: 'off',
});

/** 结果里装着用户回答的工具：输出再旧也不收起。 */
export const MASK_EXEMPT_TOOLS = Object.freeze(['ask_user']);

const IMAGE_TOKENS = 1000;
/** 存根总长 ≈ 头 + 尾 + 标题/提示两行，控制在 ~150 token 以内。 */
const STUB_HEAD_TOKENS = 40;
const STUB_TAIL_TOKENS = 70;

/** 群聊提示里的花名册行（单行，按 `rosterLine` 的格式拼出来）。 */
const ROSTER_LINE = /^(【部门】|【部门老大】|【同事】)/;
/** 任务简报的字段起始行（task-prompts.js 拼出来的数据段）。 */
const BRIEF_FIELD = /^(任务目标：|范围：|交付物：|用户补充：|你被分配的子任务：|所属目标：|已经定下的分工|还缺：|【共享黑板】|这些分工没完成|这些分工的前置已经都交付了|这些分工按计划要等|上一轮还差这些|前置子任务已经交付)/;
const BRIEF_IDENTITY = /^(任务目标：|你被分配的子任务：|所属目标：|范围：)/;
/** 简报里的规则行：字段块到这里结束，规则行本身永远不删。 */
const BRIEF_RULE = /^(把这件事拆成|按上面这份分工推进|派活方式|需要给出精确验收|不要向用户确认|这件事是自主推进|上面是全组共用|先把分工写成计划|这件事由你亲手做完|做完用 task_report|做完把结果交回给负责人|核对已有产物|验收已通过|你的会话记录里有上一段)/;

const isHigh = (c) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c) => c >= 0xdc00 && c <= 0xdfff;

/** 从头取不超过 budget token 的前缀（不切断代理对）。 */
function headByTokens(text, budget) {
  let used = 0;
  let i = 0;
  while (i < text.length) {
    used += unitCost(text.charCodeAt(i));
    if (used > budget) break;
    i += 1;
  }
  if (i > 0 && i < text.length && isHigh(text.charCodeAt(i - 1))) i -= 1;
  return text.slice(0, i);
}

/** 从尾取不超过 budget token 的后缀（不切断代理对）。 */
function tailByTokens(text, budget) {
  let used = 0;
  let i = text.length;
  while (i > 0) {
    used += unitCost(text.charCodeAt(i - 1));
    if (used > budget) break;
    i -= 1;
  }
  if (i > 0 && i < text.length && isLow(text.charCodeAt(i))) i += 1;
  return text.slice(i);
}

function textBlocks(content) {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return Array.isArray(content) ? content : [];
}

function joinedText(content) {
  return textBlocks(content).filter((b) => b?.type === 'text').map((b) => String(b.text ?? '')).join('\n');
}

/**
 * 按设置与当前模型算出这次请求要做什么。`null` = 全关。
 *
 * @param {object} [settings] 见 HYGIENE_DEFAULTS
 * @param {{id?:string, api?:string}|null} [model]
 */
export function resolveHygiene(settings = {}, model = null) {
  const s = { ...HYGIENE_DEFAULTS, ...(settings ?? {}) };
  if (s.enabled === false) return null;
  const num = (v, fallback) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Math.floor(Number(v)) : fallback);
  const keep = num(s.keepCalls, HYGIENE_DEFAULTS.keepCalls);
  const epoch = Math.max(1, num(s.epochCalls, HYGIENE_DEFAULTS.epochCalls));
  const minTokens = num(s.minTokens, HYGIENE_DEFAULTS.minTokens);
  const mode = String(s.stripReasoning ?? 'off').toLowerCase();
  const strip = mode === 'on'
    || (mode === 'auto' && model?.api === 'openai-completions' && /deepseek/i.test(String(model?.id ?? '')));
  return {
    mask: minTokens > 0 ? { keep, epoch, minTokens } : null,
    dedupe: s.dedupe !== false,
    strip,
    photoMb: photoLimit(model),
  };
}

/** 这条工具输出够不够大（先按字符数快判，临界区才逐字估算）。 */
function largeEnough(text, images, minTokens) {
  if (images > 0) return true;
  if (text.length <= minTokens) return false;
  if (text.length > minTokens * 4) return true;
  return estimateTokens(text) > minTokens;
}

function maskStub(toolName, text, images) {
  const lines = text ? text.split('\n').length : 0;
  const parts = [`〔已收起的旧输出〕${toolName || '工具'} · 原 ${text.length} 字 / ${lines} 行`];
  if (text) parts.push(headByTokens(text, STUB_HEAD_TOKENS), '…', tailByTokens(text, STUB_TAIL_TOKENS));
  if (images) parts.push(`〔旧截图已收起 ${images} 张〕`);
  parts.push('（要原文就重新执行或重新读取）');
  return parts.join('\n');
}

/** a：收起旧工具输出。返回被收起的条数。 */
function maskOldToolResults(out, { keep, epoch, minTokens }, stats) {
  const n = out.filter((m) => m?.role === 'assistant').length;
  const cutoff = Math.floor(Math.max(0, n - keep) / epoch) * epoch;
  if (cutoff <= 0) return;
  let seen = 0;
  for (let i = 0; i < out.length; i += 1) {
    const m = out[i];
    if (m?.role === 'assistant') { seen += 1; continue; }
    if (m?.role !== 'toolResult' || seen === 0 || seen > cutoff) continue;
    if (MASK_EXEMPT_TOOLS.includes(m.toolName)) continue;
    const blocks = textBlocks(m.content);
    if (blocks.length === 1 && blocks[0]?.type === 'text' && String(blocks[0].text).startsWith('〔已收起的旧输出〕')) continue;
    const text = joinedText(m.content);
    const images = blocks.filter((b) => b?.type === 'image').length;
    if (!largeEnough(text, images, minTokens)) continue;
    const before = estimateTokens(text) + images * IMAGE_TOKENS;
    const stub = maskStub(m.toolName, text, images);
    out[i] = { ...m, content: [{ type: 'text', text: stub }] };
    stats.masked += 1;
    stats.maskedTokens += Math.max(0, before - estimateTokens(stub));
  }
}

/** 这条 user 消息是 Orbis 拼的受管简报 / 群聊提示吗（结构证据，不猜用户原文）。 */
function orbisPromptKind(text) {
  if (text.includes('【现在轮到你') && text.includes('【部门】')) return 'group';
  if (/(^|\n)(任务目标：|你被分配的子任务：)/.test(text) && text.split('\n').some((l) => BRIEF_RULE.test(l))) return 'brief';
  return null;
}

/**
 * 把一段简报行切成「字段块」：字段起始行 + 续行，遇到下一个字段 / 规则行 / 空行 / 【标题】结束。
 * 返回 [{start, end, key}]（end 不含）。
 */
function briefBlocks(lines, from, to) {
  const blocks = [];
  let cur = null;
  const close = (end) => {
    if (cur !== null && end > cur) blocks.push({ start: cur, end, key: lines.slice(cur, end).join('\n') });
    cur = null;
  };
  for (let i = from; i < to; i += 1) {
    const line = lines[i];
    if (BRIEF_FIELD.test(line)) { close(i); cur = i; continue; }
    if (cur === null) continue;
    if (!line.trim() || BRIEF_RULE.test(line) || line.startsWith('【')) close(i);
  }
  close(to);
  return blocks;
}

/**
 * b：名单沿用历史去重，任务字段只对比紧邻的上一份原始简报。
 * 返回新文本（没变就返回原文本）。
 */
function dedupeUserText(text, seen, stats) {
  const kind = orbisPromptKind(text);
  if (!kind) return text;
  const lines = text.split('\n');
  const head = kind === 'group' ? lines.findIndex((l) => l.startsWith('【部门】')) : lines.length;
  const tail = kind === 'group' ? lines.findIndex((l) => l.startsWith('【现在轮到你')) : lines.length;
  const transcript = kind === 'group' ? lines.findIndex((l) => l.startsWith('【群里刚刚发生的事')) : -1;
  const rosterEnd = transcript > head && transcript < tail ? transcript : tail;
  const drop = new Set();
  let firstBrief = -1;
  let briefDropped = 0;
  const blocks = briefBlocks(lines, 0, kind === 'group' ? Math.max(0, head) : lines.length);
  // 同名任务也可能属于不同范围或上级。先取完整字段（含来源续行），再改本条输出。
  if (blocks.length) {
    const identity = blocks.filter(({ key }) => BRIEF_IDENTITY.test(key)).map(({ key }) => key).join('\n');
    const previous = identity && identity === seen.identity ? seen.brief : null;
    seen.identity = identity;
    seen.brief = new Set(blocks.map(({ key }) => key));
    for (const block of blocks) {
      if (!previous?.has(block.key)) continue;
      for (let i = block.start; i < block.end; i += 1) drop.add(i);
      if (firstBrief < 0) firstBrief = block.start;
      briefDropped += 1;
      stats.dedupedTokens += estimateTokens(block.key);
    }
  }
  let firstRoster = -1;
  if (kind === 'group' && head >= 0) {
    for (let i = head; i < rosterEnd; i += 1) {
      if (!ROSTER_LINE.test(lines[i])) continue;
      if (seen.roster.has(lines[i])) {
        drop.add(i);
        if (firstRoster < 0) firstRoster = i;
        stats.dedupedTokens += estimateTokens(lines[i]);
      } else {
        seen.roster.add(lines[i]);
      }
    }
  }
  if (!drop.size) return text;
  stats.dedupedUnits += briefDropped + (firstRoster >= 0 ? 1 : 0);
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (i === firstBrief) out.push(`（任务简报里有 ${briefDropped} 段与之前给过的相同，已省略）`);
    if (i === firstRoster) out.push('（部门与同事名单同前，已省略）');
    if (!drop.has(i)) out.push(lines[i]);
  }
  return out.join('\n');
}

function dedupeInjected(out, stats) {
  const seen = { roster: new Set(), brief: new Set(), identity: '' };
  for (let i = 0; i < out.length; i += 1) {
    const m = out[i];
    if (m?.role !== 'user') continue;
    const blocks = textBlocks(m.content);
    const textCount = blocks.filter((b) => b?.type === 'text').length;
    const text = joinedText(m.content);
    // 多个文本块的消息不改（拼回去会改变分块）；但仍然登记它出现过的单元
    const next = dedupeUserText(text, seen, textCount === 1 ? stats : { dedupedTokens: 0, dedupedUnits: 0 });
    if (next === text || textCount !== 1) continue;
    out[i] = {
      ...m,
      content: typeof m.content === 'string'
        ? next
        : blocks.map((b) => (b?.type === 'text' ? { ...b, text: next } : b)),
    };
  }
}

/** c：去掉最后一条 user 消息之前的 assistant 思考块。 */
function stripCompletedReasoning(out, stats) {
  let lastUser = -1;
  for (let i = out.length - 1; i >= 0; i -= 1) {
    if (out[i]?.role === 'user') { lastUser = i; break; }
  }
  for (let i = 0; i < lastUser; i += 1) {
    const m = out[i];
    if (m?.role !== 'assistant' || !Array.isArray(m.content)) continue;
    const kept = m.content.filter((b) => b?.type !== 'thinking' && b?.type !== 'redacted_thinking');
    if (kept.length === m.content.length) continue;
    stats.strippedBlocks += m.content.length - kept.length;
    out[i] = { ...m, content: kept };
  }
}

const imagesOf = (message) => textBlocks(message?.content).filter((b) => b?.type === 'image');
/** 一张图按 base64 之后的 MB 数算，小图也算 1，这样张数同时有了上限。 */
const weigh = (message) => imagesOf(message).reduce((sum, { data }) => sum + Math.max(1, (data?.length ?? 0) / 1e6), 0);
export const photoWeight = (messages) => messages.reduce((sum, m) => sum + weigh(m), 0);

/** d：图片总量超过上限就从最旧的收起，收到一半为止。最后一条 user 消息里的不收。 */
function foldOldPhotos(out, max, stats) {
  const lastUser = out.findLastIndex((m) => m?.role === 'user');
  const shown = [];
  let total = 0;
  for (let i = 0; i < out.length; i += 1) {
    const weight = weigh(out[i]);
    total += weight;
    if (total > max) {
      while (shown.length && total > max / 2) {
        const old = shown.shift();
        const { content } = out[old.i];
        const count = imagesOf(out[old.i]).length;
        out[old.i] = { ...out[old.i], content: [
          ...content.filter((b) => b?.type !== 'image'),
          { type: 'text', text: `〔旧图片已收起 ${count} 张，要看就用 read 打开原图〕` },
        ] };
        total -= old.weight;
        stats.photos += count;
      }
    }
    if (weight && i !== lastUser) shown.push({ i, weight });
  }
}

/**
 * 压缩要把旧内容整段发给模型总结；放不下就只留最近的部分，直接改传入的数组。
 * 装不下的那一条留开头，剩下更早的不要。
 */
export function fitForSummary(messages, limit) {
  let left = limit;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const text = serializeConversation(convertToLlm([messages[i]]));
    const cost = estimateTokens(text);
    if (cost <= left) { left -= cost; continue; }
    const { role, timestamp } = messages[i];
    messages.splice(0, i + 1, {
      role: role === 'assistant' ? role : 'user', timestamp,
      content: [{ type: 'text', text: `${headByTokens(text, left)}\n〔后面太长，没有放进来〕` }],
    });
    return;
  }
}

/**
 * 对一次请求的消息做卫生处理。
 *
 * @param {Array<object>} messages pi 的 AgentMessage 列表（可含 system，原样保留）
 * @param {ReturnType<typeof resolveHygiene>} resolved
 * @returns {{messages: Array<object>, changed: boolean, stats: object}}
 */
export function applyContextHygiene(messages, resolved) {
  const stats = { masked: 0, maskedTokens: 0, dedupedUnits: 0, dedupedTokens: 0, strippedBlocks: 0, photos: 0 };
  if (!resolved || !Array.isArray(messages) || !messages.length) {
    return { messages, changed: false, stats };
  }
  const out = messages.slice();
  if (resolved.mask) maskOldToolResults(out, resolved.mask, stats);
  if (resolved.dedupe) dedupeInjected(out, stats);
  if (resolved.strip) stripCompletedReasoning(out, stats);
  if (resolved.photoMb) foldOldPhotos(out, resolved.photoMb, stats);
  const changed = out.some((m, i) => m !== messages[i]);
  return { messages: changed ? out : messages, changed, stats };
}

/**
 * pi 扩展：每次请求前收拾消息（`context_with_system`）、压缩前裁到读得下、把国内接口的「太长」换成 pi 认识的说法。
 *
 * ★ 不用 `context`：那个钩子一旦返回新列表，pi 会把会话中途的系统补丁折到开头
 *   （restoreSystemMessages），白白打断缓存；`context_with_system` 拿完整列表、原样发送。
 * ★ 必须是**命名扩展对象**（与 DSML_CONTEXT_EXTENSION 同形）：传函数会被
 *   DefaultResourceLoader 当成 factory 本身调用，钩子永远不注册。
 *
 * @param {() => object} getSettings 每次请求现取设置（热改开关不用重建会话）
 */
export function createContextHygieneExtension(getSettings = () => ({})) {
  return Object.freeze({
    name: 'orbis-context-hygiene',
    hidden: true,
    factory: (pi) => {
      pi.on('context_with_system', (event, ctx) => {
        const resolved = resolveHygiene(getSettings?.() ?? {}, ctx?.model ?? null);
        const { messages, changed } = applyContextHygiene(event?.messages, resolved);
        return changed ? { messages } : undefined;
      });
      pi.on('session_before_compact', ({ preparation }, ctx) => {
        const limit = (ctx?.model?.contextWindow || Infinity) * 0.6;
        fitForSummary(preparation.messagesToSummarize, limit);
        fitForSummary(preparation.turnPrefixMessages, limit);
      });
      pi.on('message_end', ({ message }) => {
        const overflow = asOverflow(message);
        return overflow && { message: overflow };
      });
    },
  });
}
