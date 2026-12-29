/**
 * 单轮回复草稿状态机（纯逻辑，无 IO）：
 *   1. 把「工具调用前随口说的过程自言自语（toolUse / tool_execution_start 之前）」
 *      和「真正准备发给用户的最终回答」拆开 —— 想清楚、做完事再同步最终结论；
 *   2. 群聊模式下开启 `bufferUntilDone`（想好了再说）：干活过程中不往聊天窗流式刷半成品，
 *      等全轮收尾时一次性把最终结论发出，由群里并发波次按完成顺序落位；
 *   3. 私聊保留流式，但同样只流最终回复本身，把「我先查一下…」关在门外。
 */

import { containsRawToolCallMarkup, maskStreamingRawToolCall, stripRawToolCallMarkup } from '../raw-tool-call.js';

/**
 * 交付 / 交棒类工具：模型**先写完整结论再去调它们交卷**是常态。
 * 这类工具前的文字不能按「过程念白」清掉，否则结论会从气泡里消失，
 * 还会被空回复兜底再叫一次模型。
 *   · task_report / approve_subtask_checkpoint / assign_member_task：受管链路交卷与派活；
 *   · send_image / ask_user：把结论或问题交给用户（正文本身就是交付物）。
 */
export const PRESERVE_TEXT_TOOLS = new Set([
  'task_report',
  'approve_subtask_checkpoint',
  'assign_member_task',
  'send_image',
  'ask_user',
]);

/** 点表情也不是去干活，它前面的话照留；只是这一轮还没完，所以不算交付类。 */
const keepsText = (name) => name === 'react_message' || PRESERVE_TEXT_TOOLS.has(name);

/** 过程话都是一两行；写了三行以上的是正文，后面再调什么工具都留着。漏进来的原始工具标记不算。 */
const isWritten = (text) => text.split('\n').filter((line) => line.trim()).length > 2 && !containsRawToolCallMarkup(text);

/** 从一条 assistant 消息里取出工具调用块的名字（兼容 toolCall / tool_use 两种写法）。 */
function toolCallNames(message) {
  if (!Array.isArray(message?.content)) return [];
  return message.content
    .filter((part) => part?.type === 'toolCall' || part?.type === 'tool_use')
    .map((part) => String(part?.name ?? part?.toolName ?? '').trim());
}

/**
 * 这条 assistant 消息是不是「带了工具调用的中间回合」（而不是最终发言）。
 *
 * 判据分两层：
 *   1. 消息里**有**工具调用块 → 只有「全部」都是交付/交棒类工具才算最终发言；
 *      混入任何普通干活工具（read / bash / edit…，或 [read, task_report] 这种）仍是中间回合；
 *   2. 消息里**没有**工具调用块（简化 mock 只给 stopReason）→ 回退看 stopReason === 'toolUse'。
 */
export function isToolUseAssistantMessage(message) {
  if (!message || typeof message !== 'object') return false;
  const names = toolCallNames(message);
  if (names.length) {
    return !names.every((name) => PRESERVE_TEXT_TOOLS.has(name));
  }
  return message.stopReason === 'toolUse';
}

/** 归一化：去掉空白与中英文标点，只留"实义字符"（比较用） */
function normalizeSegment(text) {
  return String(text ?? '').replace(/[\s\p{P}\p{S}]/gu, '');
}

/**
 * 两段正文是不是**近重复**（同一份报告换个说法又写一遍）。
 *
 * 判据：归一化后都够长（>= 40 字）才比 —— 短句（「已同步」「@甲 做 A」）
 * 长度天然不够，绝不误伤；再按字符 2-gram 的重合率算，
 * `|A ∩ B| / min(|A|, |B|) >= 0.65` 视为同一段。
 */
export function isNearDuplicateSegment(a, b) {
  const A = normalizeSegment(a);
  const B = normalizeSegment(b);
  if (A.length < 40 || B.length < 40) return false;
  const grams = (s) => {
    const out = new Set();
    for (let i = 0; i < s.length - 1; i += 1) out.add(s.slice(i, i + 2));
    return out;
  };
  const ga = grams(A);
  const gb = grams(B);
  if (!ga.size || !gb.size) return false;
  let hit = 0;
  for (const g of ga) if (gb.has(g)) hit += 1;
  return hit / Math.min(ga.size, gb.size) >= 0.65;
}

/**
 * 往「最终正文」列表里入账一段，并做三层去重（三处调用点共用）。
 *
 *   · 层 1 完全相同：末尾已经是这段就不重复推；
 *   · 层 2 @ 目标被覆盖：负责人把同一批人又派一遍、成员对负责人二次交卷时，
 *     旧段被新段**完整覆盖**（新段 @ 了旧段 @ 的全部人，或新段是 @all）就换掉它；
 *     ★ 只覆盖一部分（前段 @甲、后段 @乙）时两段都留 —— 否则会丢活；
 *   · 层 3 近重复兜底：换词复读同一段报告时用新段替换旧段（保留最新润色版）；
 *     ★ 例外：旧段带 @ 而新段没带 @ → 保住旧段（那份 @ 是唤醒同事用的）；
 *     ★ 两段都带 @ 但旧段的人新段没覆盖（@前端… / @后端… 的模板活）→ 两段都留。
 *
 * @param {string[]} list 会被原地修改
 * @param {string} next
 * @param {{segmentTargets?:(t:string)=>string[]|null, preserveSegment?:(t:string)=>boolean|null}} [opts]
 * @returns {boolean} 是否真的推入了一段
 */
export function pushDedupedSegment(list, next, { segmentTargets = null, preserveSegment = null } = {}) {
  const text = String(next ?? '').trim();
  if (!text) return false;
  if (list.length && list[list.length - 1] === text) return false;
  const targetsOf = (seg) => {
    if (typeof segmentTargets !== 'function') return [];
    const hit = segmentTargets(seg);
    return Array.isArray(hit) ? hit : [];
  };
  // 「这段有必须发出去的东西」：@ 了同事，或者调用方要求保留
  const sticky = (seg) => targetsOf(seg).length > 0 || preserveSegment?.(seg) === true;
  const nextTargets = targetsOf(text);
  if (nextTargets.length) {
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const prevTargets = targetsOf(list[i]);
      if (!prevTargets.length) continue;
      const covered = nextTargets.includes('__all__')
        || prevTargets.every((id) => nextTargets.includes(id));
      if (covered) list.splice(i, 1);
    }
  }
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const prev = list[i];
    if (!isNearDuplicateSegment(prev, text)) continue;
    // 派给不同人的模板活不是复读（与层 2 同口径）；新段没 @ 时仍走下一行，绝不复读
    if (nextTargets.length > 0 && targetsOf(prev).some((id) => !nextTargets.includes(id) && !nextTargets.includes('__all__'))) continue;
    if (sticky(prev) && !sticky(text)) return false;
    list.splice(i, 1);
    break;
  }
  list.push(text);
  return true;
}

/**
 * 追踪单轮内「过程念白」与「最终正文」的草稿管理器。
 *
 * @param {{bufferUntilDone?:boolean, preserveSegment?:(text:string)=>boolean,
 *   segmentTargets?:(text:string)=>string[]|null}} [opts]
 *   bufferUntilDone=true（群聊）：过程中对前端隐藏文本增量，只在收尾或被用户打断时释放。
   preserveSegment：这一段文字要不要在「普通工具调用」后仍保留（群聊里 @ 了同事 = 派活，
   删掉等于把活丢了）。默认 null = 只看是不是三行以上的正文。
   segmentTargets：这段文字 @ 到了谁（返回 id 数组）。传了它、又没显式传
   preserveSegment 时，默认「@ 了人就算要保留」；它同时是分段去重（同一批人二次派发、
   换词复读）的判据。默认 null = 不做这些。
 */
export function createTurnDraft({
  bufferUntilDone = false, preserveSegment = null, segmentTargets = null,
} = {}) {
  const finalSegments = [];
  const allSegments = [];
  const keepSegment = typeof preserveSegment === 'function'
    ? preserveSegment
    : (typeof segmentTargets === 'function'
      ? (seg) => (segmentTargets(seg)?.length ?? 0) > 0
      : null);
  /** 最终正文的唯一入账口：三层去重都在 pushDedupedSegment 里 */
  const pushFinal = (seg, list = finalSegments) => pushDedupedSegment(list, seg, {
    segmentTargets, preserveSegment: keepSegment,
  });
  /** 后面去跑普通工具了，这一段还留不留 */
  const survives = (seg) => isWritten(seg) || keepSegment?.(seg) === true;
  let buffer = '';
  /** 交付类工具先于 message_end 到达时，从 buffer 收进最终正文的那段（防重复入账） */
  let absorbedText = '';
  /** 断在半路的那一段：接口会从头重说，重说也没成时才用得上。 */
  let brokenText = '';

  const liveText = () => [...finalSegments, ...(buffer ? [buffer] : [])].join('\n\n');

  return {
    onMessageStart() {
      buffer = '';
      absorbedText = '';
    },
    onTextDelta(delta) {
      buffer += String(delta ?? '');
    },
    onFailure() {
      brokenText = buffer || brokenText;
      buffer = '';
      absorbedText = '';
    },
    currentBuffer() {
      return buffer;
    },
    onMessageEnd({ text = '', message = null } = {}) {
      const trimmed = String(text || buffer).trim();
      buffer = brokenText = '';
      if (!trimmed) {
        absorbedText = '';
        return { isIntermediate: false, text: '' };
      }
      // 简化 mock 可能先发 tool_execution_start 再补 message_end：那段正文已由 onToolStart 收下，别重复入账。
      if (absorbedText && trimmed === absorbedText) {
        absorbedText = '';
        return { isIntermediate: false, text: trimmed };
      }
      absorbedText = '';
      allSegments.push(trimmed);
      const isIntermediate = isToolUseAssistantMessage(message);
      const names = toolCallNames(message);
      if (!isIntermediate || survives(trimmed) || (names.length > 0 && names.every(keepsText))) pushFinal(trimmed);
      return { isIntermediate, text: trimmed };
    },
    /**
     * 工具开始跑时的正文归属：
     *   · 普通干活工具（read / bash / edit…，或没传名字）：之前的一两句话视作过程念白，
     *     从「最终回复」里清掉（仍留 `allSegments` 供超时/报错时 `fallbackText` 兜底）；
     *   · 交付/交棒类工具（`PRESERVE_TEXT_TOOLS`）和点表情：正文就是交付物，一个字都不清；
     *     若此时 buffer 里还有未落定的字（mock 先发 tool start 再发 message_end），
     *     把它收进最终正文并记住，避免随后的 message_end 重复入账。
     */
    onToolStart(toolName = '') {
      const name = String(toolName ?? '');
      const pending = buffer.trim();
      if (keepsText(name)) {
        if (pending) {
          allSegments.push(pending);
          pushFinal(pending);
          absorbedText = pending;
          buffer = '';
        }
        return false;
      }
      absorbedText = '';
      const hadVisible = finalSegments.length > 0 || pending.length > 0;
      if (pending) allSegments.push(pending);
      // 正文和 @ 同事的派活不能被普通工具（read/write…）冲掉。
      // ★ 顺序：先按时间收已落定的 finalSegments，再补 pending（它是最新的）。
      //   两端都走 pushDedupedSegment：同一批人二次派发 / 换词复读在这里被合并。
      const kept = [];
      for (const seg of finalSegments) if (survives(seg) && !kept.includes(seg)) pushFinal(seg, kept);
      if (pending && survives(pending) && !kept.includes(pending)) {
        pushFinal(pending, kept);
        // 与 PRESERVE_TEXT_TOOLS 同口径：mock 可能先发 tool start 再补 message_end，
        // 记住这段防止随后重复入账。
        absorbedText = pending;
      }
      finalSegments.splice(0, finalSegments.length, ...kept);
      buffer = '';
      return hadVisible;
    },
    visibleDeltaText() {
      // ★ 双重保险：流式阶段一旦出现未闭合的原始 DSML 起始标记就截断，
      //   绝不让 `<｜DSML｜…` 在聊天窗里闪一下（上游网关漏吐时真机见过）。
      return bufferUntilDone ? '' : maskStreamingRawToolCall(liveText());
    },
    finalText() {
      return stripRawToolCallMarkup(liveText()).cleanText.trim();
    },
    fallbackText() {
      return stripRawToolCallMarkup([...allSegments, ...(buffer ? [buffer] : [])].join('\n\n'))
        .cleanText.trim();
    },
    partialText() {
      return stripRawToolCallMarkup(liveText()).cleanText.trim()
        || stripRawToolCallMarkup([...allSegments, ...(buffer ? [buffer] : [])].join('\n\n'))
          .cleanText.trim();
    },
    brokenText() {
      return stripRawToolCallMarkup(brokenText).cleanText.trim();
    },
    /** 用户打断时只保留正在输出的最终回答；若还在工具阶段只有过程念白，不往窗里倒草稿。 */
    interruptText() {
      return stripRawToolCallMarkup(liveText()).cleanText.trim();
    },
    reset() {
      finalSegments.length = 0;
      allSegments.length = 0;
      buffer = brokenText = '';
      absorbedText = '';
    },
  };
}
