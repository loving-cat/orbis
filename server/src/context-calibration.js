/**
 * 上下文分词校准：计算真实 token 与字符粗估之间的偏差系数 r。
 *
 * 从 `context-budget.js` 原样搬出（纯搬家，方便后续接上卫生钩子的双口径估算，
 * 同时把预算模块降到体积棘轮移出线以下）。
 */
import { calculateContextTokens, estimateTokens } from '@earendil-works/pi-coding-agent';

import { config } from './config.js';
import { estimateToolTokens } from './context-budget.js';
import { applyContextHygiene, resolveHygiene } from './context-hygiene.js';

/**
 * 校准系数 r：真实 token / estimateTokens 的估计值。
 *
 * ★ 为什么需要
 *
 *   依赖里的 estimateTokens 是 **chars / 4**。英文大致对（4 字符≈1 token），
 *   但中文约 **1 字 1 token** —— 于是 estimateTokens 把中文上下文低估约 4 倍。
 *   而切压缩保留点用的正是这个估计值，所以名义上"保留 6 万 token"
 *   实际留下了 25–29 万字符的原文（实测基准：压缩前 60.5 万、
 *   压缩请求 input 32–36 万，正是这个比例）。
 *
 *   要按"真实 token"来定保留量，就得先测出这块偏差。
 *
 * ★ 公式（分子分母覆盖同一批上下文，都含 system + 工具 + 全部历史）
 *
 *     分子 realTokens = (最近一次有效 assistant usage 的 input + cacheRead)
 *                     + Σ estimateTokens(该 usage 之后的消息)
 *     分母 estTokens  = estimateTokens(system prompt)
 *                     + Σ estimateTokens(工具定义)
 *                     + Σ estimateTokens(session.messages 全部)
 *     r = realTokens / estTokens
 *
 *   ★ 分子为什么是 input + cacheRead，不是 calculateContextTokens：
 *     calculateContextTokens 是 totalTokens || (input + output + cacheRead + cacheWrite)，
 *     **含 output**（模型这次生成的内容）。而对比基准是"上下文有多长" ——
 *     上下文里没有上一轮的 output（它作为 assistant 消息进了 messages，
 *     由分母的 estimateTokens 计入）。把 output 放分子会让 r 虚高。
 *     压缩请求的 cacheRead 几乎为 0（实测基准），所以实际 ≈ input。
 *
 *   ★ 分母为什么必须补 system 和工具：
 *     真实 usage 覆盖的是**整次请求**（system + 工具定义 + 全部消息）。
 *     只估 messages 会让分母偏小，r 虚高，keep 被算得过小 → 压得太狠。
 *
 * ★ 回退：任一为 0/NaN、或 r 落在不合理区间，返回 null，调用方不动 keep 值。
 *   宁可保持原行为，也不要拿一个错系数把会话压垮。
 */
export function estimateTokenRatio(session, { hygiene = config.contextHygiene } = {}) {
  try {
    if (typeof estimateTokens !== 'function' || typeof calculateContextTokens !== 'function') {
      return null;
    }
    const rawMessages = session?.messages;
    if (!Array.isArray(rawMessages) || rawMessages.length === 0) return null;
    const messages = applyContextHygiene(
      rawMessages,
      resolveHygiene(hygiene, session?.model ?? null),
    ).messages;

    // 分母：system + 工具 + 全部消息（与真实 usage 的覆盖范围对齐）
    let estTokens = 0;
    for (const m of messages) estTokens += estimateTokens(m);
    // system prompt 通常已经在 messages 里（role === 'system'），
    // 但有些分支下它单独挂在 session 上 —— 补一次，重复时不加。
    const hasSystemMsg = messages.some((m) => m?.role === 'system');
    if (!hasSystemMsg) {
      const sys = session?.systemPrompt;
      if (sys) {
        const msg = typeof sys === 'string'
          ? { role: 'system', content: sys }
          : { role: 'system', content: sys.content ?? '', sections: sys.sections };
        estTokens += estimateTokens(msg);
      }
    }
    // 工具定义也是每次请求都发出去的，真实 usage 里算进去了
    estTokens += estimateToolTokens(session);
    if (!Number.isFinite(estTokens) || estTokens <= 0) return null;

    // 分子：找最近一条有效 assistant usage，取其 **input + cacheRead**。
    //
    // 不用 calculateContextTokens —— 它是
    // totalTokens || (input + output + cacheRead + cacheWrite)，**含 output**。
    // 我们要比的是"上下文有多长"，而上一轮的 output 已经作为 assistant 消息
    // 进了 messages（由分母计入）。把它放分子会让 r 虚高、keep 算得过小。
    let usageIndex = -1;
    let usageTokens = 0;
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m?.role !== 'assistant' || !m.usage) continue;
      if (m.stopReason === 'aborted' || m.stopReason === 'error') continue;
      const u = m.usage;
      const input = Number(u.input ?? u.inputTokens ?? u.input_tokens ?? 0) || 0;
      const cacheRead = Number(u.cacheRead ?? u.cache_read_input_tokens ?? 0) || 0;
      const t = input + cacheRead;
      if (!Number.isFinite(t) || t <= 0) continue;
      usageIndex = i;
      usageTokens = t;
      break;
    }
    if (usageIndex < 0) return null; // 还没有真实 usage（新会话），没得校准

    // usage 之后新追加的消息只能估，补进分子
    let trailing = 0;
    for (let i = usageIndex + 1; i < messages.length; i++) {
      trailing += estimateTokens(messages[i]);
    }
    const realTokens = usageTokens + trailing;
    if (!Number.isFinite(realTokens) || realTokens <= 0) return null;

    const ratio = realTokens / estTokens;
    // 合理区间：英文约 1 倍，纯中文约 4 倍，中文为主 + 大段代码/JSON 时更高。
    // 实测（60 万汉字、真实 60.5 万 token）能到 8 左右，所以上限放到 16 ——
    // 留足余量，同时仍能挡住明显的脏数据（比如 usage 记的是上一次压缩前的，
    // 那种情况会算出几十上百）。
    if (!Number.isFinite(ratio) || ratio < 0.5 || ratio > 16) return null;
    return ratio;
  } catch {
    return null;
  }
}
