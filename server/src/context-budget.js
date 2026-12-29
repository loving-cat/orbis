/**
 * 上下文预算：什么时候压缩、压完留多少、占用读数。
 *
 *   · withCapacity           把 bot 上设的 contextWindow / maxTokens 盖到模型上
 *   · compactionLines        按窗口算出压缩线和保留量
 *   · applyCompactionBudget  把算好的数交给会话
 *   · followContextLimit     每次回复后重算；接口报太长时改按它的上限算
 *   · readContext            读回占用（给界面显示用了多少）
 *
 * 四个数（contextWindow / maxTokens / reserveTokens / keepRecentTokens）
 * 都能被用户或主控单独覆盖，设了就用设的，没设才按窗口算。
 */
import { estimateTokens } from '@earendil-works/pi-coding-agent';

import { estimateTextTokens } from './text-tokens.js';
import { config } from './config.js';
import { log } from './util.js';
import { applyContextHygiene, photoWeight, resolveHygiene } from './context-hygiene.js';
import { isTooLong, learnLimit, photoLimit, realWindow } from './context-limit.js';

/** 正数才要，其他一律 null（和 store 里那个同名助手一个意思） */
export function positiveOrNull(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.floor(n);
}

/**
 * 把 bot 上设的 contextWindow / maxTokens 盖到模型对象上。
 *
 * ★ 只影响这一个会话 —— 不去改 pi 的 models.json。那是全局的，改了连用户在终端里
 *   用的 pi 一起变；而且"每个 bot 一套预算"本来就该是会话级的事。
 * 典型场景：模型标称 1M 上下文 / 32k 输出，但用户知道它实际能出 161k。
 */
export function withCapacity(model, bot = {}) {
  const cw = positiveOrNull(bot.contextWindow);
  const mt = positiveOrNull(bot.maxTokens);
  if (cw == null && mt == null) return model;
  return {
    ...model,
    ...(cw != null ? { contextWindow: cw } : {}),
    ...(mt != null ? { maxTokens: mt } : {}),
  };
}

/** 系统提示 + 启用的工具定义：每轮都发、压缩动不了的那部分。拿不到就当 0，不猜。 */
export function fixedOverheadOf(session) {
  try {
    const system = session?.systemPrompt ?? '';
    const active = session?.getActiveToolNames?.();
    return (session?.getAllTools?.() ?? [])
      .filter((tool) => !active || active.includes(tool.name))
      .reduce((sum, { name, description, parameters, inputSchema }) => sum
        + estimateTextTokens(JSON.stringify({ name, description, parameters: parameters ?? inputSchema })),
      estimateTextTokens(typeof system === 'string' ? system : JSON.stringify(system)));
  } catch {
    return 0;
  }
}

/**
 * 这个会话的压缩线（token）。
 *
 * 系统提示和工具压不掉，所以比例只按剩下的地方算，窗口再小压完也能腾出空：
 *   line      开口前到这里就压
 *   idleLine  空闲时提前一点压，下次开口就不用等；最高不超过后台预算
 *   keep      压完留多少最近的原文
 *   reserve   pi 自己兜底的线离窗口上限多远，总在 line 之后
 */
export function compactionLines(session, settings = config) {
  const window = Number(session?.model?.contextWindow) || 0;
  const fixed = Math.min(fixedOverheadOf(session), window * 0.9);
  const room = (window - fixed) * Math.min(0.95, Math.max(0.2, Number(settings?.compactAtPercent) || 0.6));
  const budget = Number(settings?.contextBudget) || 200_000;
  return {
    line: fixed + room,
    idleLine: Math.min(budget * 0.85, fixed + room * 0.85),
    keep: Math.min(budget * 0.4, room / 2),
    reserve: Math.floor(Math.min(16_384, (window - fixed - room) / 2)),
  };
}

/**
 * 从最新一条往回数，攒到 target 为止，换算成 pi 的计数。
 * pi 按「字符数 / 4」数，中文只有实际的四分之一，直接给它 token 数会多留好几倍。
 *
 *   · 最新两条可以放宽到两倍：只剩用户刚说的那句时，pi 会把它也写进摘要，图片就没了；
 *   · 尽量从用户的一句话开始留：从回合中间切，pi 要多发一次总结请求，等的时间翻倍。
 */
function recentUnits(session, target, hygiene) {
  const sent = sentMessages(session, hygiene);
  let [tokens, units, kept, turn] = [0, 0, 0, 0];
  for (let i = sent.length - 1; i >= 0; i -= 1) {
    const size = sent[i]?.role === 'system' ? 0 : messageTokens(sent[i]);
    tokens += size;
    if (tokens > (kept < 2 ? target * 2 : target)) return Math.max(1, turn * 2 >= units ? turn : units);
    units += estimateTokens(session.messages[i]);
    if (size) kept += 1;
    if (kept > 1 && sent[i].role === 'user') turn = units;
  }
  return Math.max(units, Math.floor(target / 4));
}

/**
 * 把压缩用的数交给会话：窗口（接口报过更小的就用更小的）、兜底线、保留量。
 * 用户给 bot 设过的 reserveTokens / keepRecentTokens 照用，大到没有意义（≥ 窗口）才忽略。
 *
 * @param {number} [atMost] 保留量再封一次顶
 */
export function applyCompactionBudget(session, bot = {}, settings = config, atMost = Infinity) {
  const sm = session?.settingsManager;
  if (typeof sm?.applyOverrides !== 'function') return null;
  try {
    const window = realWindow(session.model);
    if (session.agent?.state?.model && window < session.model.contextWindow) {
      session.agent.state.model = { ...session.model, contextWindow: window };
    }
    const usable = (value) => (window && value >= window ? null : positiveOrNull(value));
    const { model } = session;
    let reserveTokens = usable(bot.reserveTokens) ?? usable(settings.reserveTokens);
    let keepRecentTokens = usable(bot.keepRecentTokens);
    if (window) {
      const { reserve, keep } = compactionLines(session, settings);
      reserveTokens ??= Math.max(1, Math.min(sm.getCompactionSettings?.(model)?.reserveTokens ?? reserve, reserve));
      keepRecentTokens ??= recentUnits(session, Math.min(keep, atMost), settings.contextHygiene);
    } else {
      keepRecentTokens ??= positiveOrNull(settings.keepRecentTokens);
    }
    const numbers = {
      ...(reserveTokens ? { reserveTokens } : {}),
      ...(keepRecentTokens ? { keepRecentTokens } : {}),
    };
    const compaction = {
      ...numbers,
      // 用户自己的 pi 设置里可能按模型写过，那一层优先级更高
      ...(numbers.keepRecentTokens && model?.provider && model.id
        ? { modelOverrides: { [`${model.provider}/${model.id}`]: numbers } } : {}),
      ...(settings.autoCompact ? {} : { enabled: false }),
    };
    if (!Object.keys(compaction).length) return null;
    sm.applyOverrides({ compaction });
    return compaction;
  } catch (err) {
    log('⚠️  设置上下文预算失败：', err?.message || err);
    return null;
  }
}

/**
 * 每次模型回完都按最新内容重算保留量。
 *
 * 接口说太长或太大时：先记下它的上限，再把保留量压到这次的一半以内。
 * pi 接着就会压缩重试，这样重试一定比刚才少发；用户设的保留量这时也让路。
 */
export function followContextLimit(session, bot = {}, settings = config) {
  applyCompactionBudget(session, bot, settings);
  session?.subscribe?.((event) => {
    if (event.type !== 'turn_end') return;
    if (event.message?.stopReason === 'error' && isTooLong(event.message.errorMessage)) {
      const { contextHygiene } = settings;
      const tokens = estimateSentTokens(session, contextHygiene);
      const photoMb = photoWeight(sentMessages(session, contextHygiene));
      if (learnLimit(event.message, session.model, { tokens, photoMb })) {
        log(`模型 ${session.model.id} 收不下这么多，之后按 ${realWindow(session.model)} token、图片合计 ${Math.round(photoLimit(session.model))} MB 算（不到 1 MB 的一张也算 1 MB）`);
      }
      applyCompactionBudget(session, { ...bot, keepRecentTokens: null }, settings, (tokens - fixedOverheadOf(session)) / 2);
    } else if (bot.keepRecentTokens == null) {
      applyCompactionBudget(session, bot, settings);
    }
  });
}

/**
 * 读一个会话的上下文占用。
 *
 * 返回 null 表示"现在还不知道"（比如刚压缩完、还没等到下一次回复）——
 * 这时候界面该显示"—"而不是 0%，否则用户会以为上下文是空的。
 */
export function readContext(session) {
  try {
    const u = session?.getContextUsage?.();
    if (!u) return null;
    return {
      tokens: u.tokens ?? null,
      contextWindow: u.contextWindow ?? null,
      percent: u.percent ?? null,
      compacting: Boolean(session.isCompacting),
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// 占用估计 + 截断判定
//
// 刚压缩完时 `getContextUsage().percent` 是 null，小窗口又经不起漏算，
// 所以自己估一遍：系统提示 + 工具定义 + 每条消息，中文按 1 字 1 token。
// ---------------------------------------------------------------------------

/** ≤ 这个值就算「小上下文窗口」：压缩与技能注入都要收紧。 */
export const SMALL_CONTEXT_WINDOW = 128_000;

/** 被长度上限截断后追加在正文末尾的提示（用户必须知道这不是完整结论）。 */
export const LENGTH_NOTICE =
  '\n\n_（本轮输出因达到模型上下文/长度上限被中断，建议重置当前会话或切换更大上下文模型后重试）_';

/** 最近一次请求的提示 token（input + cacheRead）。压缩之后还没有新请求时返回 null。 */
export function latestPromptTokens(session) {
  const messages = Array.isArray(session?.messages) ? session.messages : [];
  const compactedAt = messages.findLast((m) => m?.role === 'compactionSummary')?.timestamp ?? 0;
  for (const m of messages.toReversed()) {
    if (m?.role !== 'assistant' || m.stopReason === 'aborted' || m.stopReason === 'error') continue;
    if (m.timestamp <= compactedAt) return null;
    const { usage: u } = m;
    const total = (Number(u?.input ?? u?.inputTokens ?? u?.input_tokens) || 0)
      + (Number(u?.cacheRead ?? u?.cache_read_input_tokens) || 0);
    if (total > 0) return total;
  }
  return null;
}

/** 这次请求真正会发出去的消息（旧输出、旧图片已经收起）。 */
function sentMessages(session, hygiene) {
  const messages = Array.isArray(session?.messages) ? session.messages : [];
  return applyContextHygiene(messages, resolveHygiene(hygiene, session?.model ?? null)).messages;
}

/** 一条消息多少 token：文字、思考、工具参数按中文口径算，图片沿用 pi 的数；取较大值，宁可早压。 */
function messageTokens(message) {
  const parts = Array.isArray(message?.content) ? message.content : [message?.content ?? message?.summary];
  const images = parts.filter((p) => p?.type === 'image');
  const text = parts.map((p) => (typeof p === 'string' ? p
    : p?.text ?? p?.thinking ?? (p?.arguments ? JSON.stringify(p.arguments) : ''))).join('\n');
  return Math.max(estimateTokens(message),
    estimateTextTokens(text) + (images.length ? estimateTokens({ role: 'user', content: images }) : 0));
}

/** 下一次请求大约多少 token。 */
function estimateSentTokens(session, hygiene) {
  // system 已经算在 fixedOverheadOf 里，不重复计
  return sentMessages(session, hygiene).reduce((sum, m) => sum + (m?.role === 'system' ? 0 : messageTokens(m)),
    fixedOverheadOf(session));
}

/** 保守的上下文占用（0..100）。拿不到窗口、或一条数据都没有时返回 null，不拿 0 冒充「很空」。 */
export function estimateUsagePercent(session, { hygiene = config.contextHygiene } = {}) {
  try {
    const window = Number(session?.model?.contextWindow ?? 0);
    if (!Number.isFinite(window) || window <= 0) return null;
    const tokens = estimateSentTokens(session, hygiene);
    return tokens ? Math.min(100, (tokens / window) * 100) : null;
  } catch {
    return null;
  }
}

/**
 * 这一轮是不是被「长度上限」截断了（纯判定）。
 *
 * 典型现场：工具调用前模型顺口吐了一句过渡话（进 `committed`），工具回来后
 * 剩下 3% 窗口，模型只吐了 1 个 thinking token 就被截断
 * （`stopReason: 'length'`、正文为空）。这时 `render()` 非空，
 * 旧代码直接把那句过渡话标成 `done` —— 不报错、不压缩、不重试。
 *
 * @param {object} p
 * @param {string|null} p.stopReason
 * @param {boolean} p.hadText 最后一条 assistant 是否有正文
 * @param {number|null} [p.promptTokens] 最近一次请求的 input + cacheRead
 * @param {number} [p.contextWindow]
 * @param {number|null} [p.percent] `getContextUsage().percent`（可能为 null）
 * @param {boolean} [p.cancelled]
 * @param {boolean} [p.stepCapHit]
 * @returns {{truncated:boolean, nearLimit:boolean, promptTokens:number|null, percent:number|null}}
 */
export function lengthTruncationOf({
  stopReason = null,
  hadText = false,
  promptTokens = null,
  contextWindow = 0,
  percent = null,
  cancelled = false,
  stepCapHit = false,
  timedOut = false,
} = {}) {
  const cw = Number(contextWindow);
  const tokens = Number.isFinite(Number(promptTokens)) && Number(promptTokens) > 0
    ? Number(promptTokens)
    : null;
  const byTokens = Number.isFinite(cw) && cw > 0 && tokens != null ? (tokens / cw) * 100 : null;
  const usage = typeof percent === 'number' && Number.isFinite(percent) ? percent : byTokens;
  const nearLimit = (tokens != null && Number.isFinite(cw) && cw > 0 && tokens >= cw * 0.85)
    || (usage != null && usage >= 85);
  // 取消 / 步数上限 / 请求超时都属于"本来就要停"，不该被当成需要抢救的截断
  // （超时被 abort 后 stopReason 也会是 'length' 或空，不能拿它去强压续答）
  const truncated = stopReason === 'length' && !hadText && !cancelled && !stepCapHit && !timedOut;
  return { truncated, nearLimit, promptTokens: tokens, percent: usage };
}
