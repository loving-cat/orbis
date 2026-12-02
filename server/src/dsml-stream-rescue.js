/**
 * 上游原始 DSML 工具调用的「流式挽救」适配层（有副作用，不是纯逻辑）。
 *
 * ## 它解决什么
 *
 * 有些上游（DeepSeek 系 / 中转网关）会**漏掉**标准的 tool_calls 通道，把工具调用
 * 当成正文吐出来：
 *
 *   `<｜DSML｜function_calls><｜DSML｜invoke name="bash">…`
 *
 * 纯逻辑部分（识别 / 剥离 / 解析）在 `raw-tool-call.js`。这里只做三件"胶水"事：
 *
 *   1. **流式遮罩**：text_delta 里一旦出现未闭合的 DSML 起始标记，就压住后面的增量，
 *      别让前端闪出原始标签；
 *   2. **结果挽救**：流结束后如果拿到的是一条"普通文本回复"，但正文里其实是一次
 *      完整的工具调用 —— 把它改写成标准的 `toolCall` 块 + `stopReason: 'toolUse'`，
 *      于是 pi-agent-core 会当成正常工具调用继续跑，**完整走一遍**
 *      policy-hook / grant-gate / 沙箱 shell、以及步骤展示。
 *   3. **安全兜底**：没能挽救（半截标签、或工具不在当前会话白名单里）时，
 *      把原始 DSML 从正文里剥掉 —— 绝不落进 transcript、绝不发给用户。
 *
 * ## 为什么不改 `agent.streamFunction`
 *
 * 那是 pi-agent-core 的内部字段，换掉等于接管整个 agent 循环（升级即炸）。
 * 我们只包住**模型运行时对象**（`streamSimple` 一个方法），其余方法、原型链、
 * WeakMap 标记全部原样——用 `Object.create(modelRuntime)` 做薄代理即可。
 */
import {
  maskStreamingRawToolCall,
  parseRawDsmlToolCalls,
  stripRawToolCallMarkup,
} from './raw-tool-call.js';

/** 允许名单：数组 / Set / 返回它们的函数都认。 */
function normalizeAllowed(source) {
  let raw = source;
  if (typeof source === 'function') {
    try {
      raw = source();
    } catch {
      raw = null;
    }
  }
  if (raw instanceof Set) return new Set([...raw].map((n) => String(n)));
  if (Array.isArray(raw)) return new Set(raw.map((n) => String(n)));
  return new Set();
}

/** 拼出消息里所有文本块的正文（thinking 不算：它不参与工具调用解析）。 */
function textOf(content) {
  return (Array.isArray(content) ? content : [])
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('');
}

/** 把消息里的文本块换成清洗后的版本；thought/其它块原样保留。 */
function withCleanedText(message, cleanText, { keepNonEmptyOnly = false } = {}) {
  const content = [];
  let placed = false;
  for (const block of message.content ?? []) {
    if (!block) continue;
    if (block.type !== 'text') {
      content.push(block);
      continue;
    }
    // 多段文本合并成一段（清洗是整段做的，拆回去没有意义）
    if (placed) continue;
    placed = true;
    if (!cleanText.trim()) {
      if (!keepNonEmptyOnly) content.push({ ...block, text: '' });
      continue;
    }
    content.push({ ...block, text: cleanText });
  }
  return content;
}

/**
 * 对一条**已完成**的助手消息做挽救 / 清洗。
 *
 * @param {object} message AssistantMessage
 * @param {{allowed?:Set<string>, onRescued?:Function, onStripped?:Function}} ctx
 * @returns {object} 原对象（无需改动时，零拷贝）或改写后的新对象
 */
export function rescueFinishedMessage(message, { allowed = new Set(), onRescued, onStripped } = {}) {
  if (!message || typeof message !== 'object' || !Array.isArray(message.content)) return message;
  const joined = textOf(message.content);
  if (!joined.includes('DSML')) return message;

  const parsed = parseRawDsmlToolCalls(joined);
  const hasToolCall = message.content.some((block) => block && block.type === 'toolCall');
  const rescueable = parsed.complete
    && parsed.calls.length > 0
    && parsed.calls.every((call) => allowed.has(call.name));

  if (rescueable && message.stopReason === 'stop' && !hasToolCall) {
    const content = withCleanedText(message, parsed.cleanText, { keepNonEmptyOnly: true });
    const stamp = Date.now().toString(36);
    parsed.calls.forEach((call, index) => {
      content.push({
        type: 'toolCall',
        id: `dsml_${stamp}_${index}`,
        name: call.name,
        arguments: call.arguments ?? {},
      });
    });
    try {
      onRescued?.(parsed.calls);
    } catch { /* 观察者出错不能影响这一次调用 */ }
    return { ...message, content, stopReason: 'toolUse' };
  }

  if (!parsed.hadMarkup) return message;
  // 不能挽救：至少保证原文不落盘。剥离后若正文为空，会自然进入现有空回复兜底。
  const stripped = stripRawToolCallMarkup(joined);
  const cleanText = parsed.cleanText ?? stripped.cleanText;
  try {
    // ★ 半截标签（没有完整 invoke）时 parsed.calls 是空的 —— 直接报空数组
    //   等于什么都没观测到。退回 strip 扫出来的 attemptedTools，日志才说得清
    //   "它到底想调什么"。
    onStripped?.(parsed.calls.length
      ? parsed.calls.map((call) => call.name)
      : (stripped.attemptedTools ?? []));
  } catch { /* 同上 */ }
  return { ...message, content: withCleanedText(message, cleanText) };
}

/**
 * 包一层模型运行时：只覆写 `streamSimple`，其余全部继承。
 *
 * @param {object} modelRuntime pi 的 model runtime（有 streamSimple）
 * @param {{getAllowedTools?:Function, onRescued?:Function, onStripped?:Function}} [hooks]
 * @returns {object} 原对象（不支持时）或薄代理
 */
export function wrapModelRuntimeForDsml(modelRuntime, {
  getAllowedTools = null, onRescued = null, onStripped = null,
} = {}) {
  if (!modelRuntime || typeof modelRuntime.streamSimple !== 'function') return modelRuntime;

  const wrapped = Object.create(modelRuntime);
  wrapped.streamSimple = function streamSimpleWithDsmlRescue(model, context, options) {
    const inner = modelRuntime.streamSimple.call(modelRuntime, model, context, options);
    if (!inner || typeof inner[Symbol.asyncIterator] !== 'function') return inner;

    let finalised = null;
    let finalising = null;
    const ensureFinal = () => {
      if (finalised) return Promise.resolve(finalised);
      if (!finalising) {
        finalising = (async () => {
          const message = await inner.result();
          finalised = rescueFinishedMessage(message, {
            allowed: normalizeAllowed(getAllowedTools),
            onRescued,
            onStripped,
          });
          return finalised;
        })();
      }
      return finalising;
    };

    return {
      async *[Symbol.asyncIterator]() {
        let seen = '';
        let emitted = '';
        for await (const event of inner) {
          if (event && event.type === 'text_delta' && typeof event.delta === 'string') {
            seen += event.delta;
            const masked = maskStreamingRawToolCall(seen);
            if (masked.length <= emitted.length) continue; // 这段属于 DSML，压住
            const delta = masked.slice(emitted.length);
            emitted = masked;
            yield { ...event, delta };
            continue;
          }
          if (event && event.type === 'done') {
            const message = await ensureFinal();
            yield { ...event, reason: message.stopReason ?? event.reason, message };
            continue;
          }
          yield event;
        }
      },
      result: ensureFinal,
    };
  };
  return wrapped;
}
