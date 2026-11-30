/**
 * 单轮回复草稿状态机（纯逻辑，无 IO）：
 *   1. 把「工具调用前随口说的过程自言自语（toolUse / tool_execution_start 之前）」
 *      和「真正准备发给用户的最终回答」拆开 —— 想清楚、做完事再同步最终结论；
 *   2. 群聊模式下开启 `bufferUntilDone`（想好了再说）：干活过程中不往聊天窗流式刷半成品，
 *      等全轮收尾时一次性把最终结论发出，由群里并发波次按完成顺序落位；
 *   3. 私聊保留流式，但同样只流最终回复本身，把「我先查一下…」关在门外。
 */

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

/**
 * 追踪单轮内「过程念白」与「最终正文」的草稿管理器。
 *
 * @param {{bufferUntilDone?:boolean, preserveSegment?:(text:string)=>boolean}} [opts]
 *   bufferUntilDone=true（群聊）：过程中对前端隐藏文本增量，只在收尾或被用户打断时释放。
   preserveSegment：这一段文字要不要在「普通工具调用」后仍保留（群聊里 @ 了同事 = 派活，
   删掉等于把活丢了）。默认 null = 旧行为，100% 兼容。
 */
export function createTurnDraft({ bufferUntilDone = false, preserveSegment = null } = {}) {
  const finalSegments = [];
  const allSegments = [];
  let buffer = '';
  /** 交付类工具先于 message_end 到达时，从 buffer 收进最终正文的那段（防重复入账） */
  let absorbedText = '';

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
      buffer = '';
      absorbedText = '';
    },
    currentBuffer() {
      return buffer;
    },
    onMessageEnd({ text = '', message = null } = {}) {
      const trimmed = String(text || buffer).trim();
      buffer = '';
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
      const keepIntermediate = isIntermediate && typeof preserveSegment === 'function'
        && preserveSegment(trimmed) === true;
      if (!isIntermediate) finalSegments.push(trimmed);
      else if (keepIntermediate && finalSegments[finalSegments.length - 1] !== trimmed) {
        finalSegments.push(trimmed);
      }
      return { isIntermediate, text: trimmed };
    },
    /**
     * 工具开始跑时的正文归属：
     *   · 普通干活工具（read / bash / edit…，或没传名字）：之前的文字一律视作过程念白，
     *     从「最终回复」里清掉（仍留 `allSegments` 供超时/报错时 `fallbackText` 兜底）；
     *   · 交付/交棒类工具（`PRESERVE_TEXT_TOOLS`）：正文就是交付物，一个字都不清；
     *     若此时 buffer 里还有未落定的字（mock 先发 tool start 再发 message_end），
     *     把它收进最终正文并记住，避免随后的 message_end 重复入账。
     */
    onToolStart(toolName = '') {
      const name = String(toolName ?? '');
      const pending = buffer.trim();
      if (PRESERVE_TEXT_TOOLS.has(name)) {
        if (pending) {
          allSegments.push(pending);
          finalSegments.push(pending);
          absorbedText = pending;
          buffer = '';
        }
        return false;
      }
      absorbedText = '';
      const hadVisible = finalSegments.length > 0 || pending.length > 0;
      if (pending) allSegments.push(pending);
      if (typeof preserveSegment === 'function') {
        // 群聊：@ 同事的那段是派活，普通工具（read/write…）不能把它冲掉。
        // ★ 顺序：先按时间收已落定的 finalSegments，再补 pending（它是最新的）。
        const kept = [];
        for (const seg of finalSegments) {
          if (preserveSegment(seg) === true && !kept.includes(seg)) kept.push(seg);
        }
        if (pending && preserveSegment(pending) === true && !kept.includes(pending)) {
          kept.push(pending);
          // 与 PRESERVE_TEXT_TOOLS 同口径：mock 可能先发 tool start 再补 message_end，
          // 记住这段防止随后重复入账。
          absorbedText = pending;
        }
        finalSegments.length = 0;
        finalSegments.push(...kept);
      } else {
        finalSegments.length = 0;
      }
      buffer = '';
      return hadVisible;
    },
    visibleDeltaText() {
      return bufferUntilDone ? '' : liveText();
    },
    finalText() {
      return liveText().trim();
    },
    fallbackText() {
      return [...allSegments, ...(buffer ? [buffer] : [])].join('\n\n').trim();
    },
    partialText() {
      return liveText().trim() || [...allSegments, ...(buffer ? [buffer] : [])].join('\n\n').trim();
    },
    /** 用户打断时只保留正在输出的最终回答；若还在工具阶段只有过程念白，不往窗里倒草稿。 */
    interruptText() {
      return liveText().trim();
    },
    reset() {
      finalSegments.length = 0;
      allSegments.length = 0;
      buffer = '';
      absorbedText = '';
    },
  };
}
