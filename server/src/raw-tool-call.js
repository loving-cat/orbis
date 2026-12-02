/**
 * 上游「原始 DSML 工具调用」泄露的识别、剥离与解析（纯逻辑，零 IO / 零时钟）。
 *
 * ## 这个文件要解决的真机事故
 *
 * DeepSeek 一类上游在**没有走标准 tool_calls 通道**时，会把本该由框架解析的工具调用
 * 原样吐进正文，形如：
 *
 *   `<｜DSML｜function_calls><｜DSML｜invoke name="bash">
 *      <｜DSML｜parameter name="command" string="true">ls -la</｜DSML｜parameter>
 *    </｜DSML｜invoke></｜DSML｜function_call s>`
 *
 * 后果三连：
 *   1. 用户屏幕上直接看到一串原始标签（"这是什么鬼"）；
 *   2. 这串文本被写进会话 transcript；
 *   3. 下一轮模型看到自己的"上一轮"，于是**照着模仿**再吐一遍 —— 自污染，越滚越糟。
 *
 * 所以这里提供三档能力：
 *   · `containsRawToolCallMarkup` —— 有没有泄露（判定要保守：只认 DSML 标记）；
 *   · `stripRawToolCallMarkup` —— 把泄露块（含未闭合的半截）从文本里清掉；
 *   · `maskStreamingRawToolCall` —— 流式场景下，一旦检测到**未闭合**的起始标记就
 *     截断其后内容，避免原始标签在流式输出里闪一下；
 *   · `parseRawDsmlToolCalls` —— 把完整闭合的 invoke 块解析成标准调用，
 *     让上层有机会把它当正常工具调用去执行（走同一套权限与沙箱）。
 *
 * ## 兼容的形态（真机见过的不止一种）
 *
 * | 变体 | 例子 |
 * |---|---|
 * | 全角竖线 | `<｜DSML｜function_calls>` |
 * | 半角竖线 | `<|DSML|function_calls>` |
 * | 双竖线 | `<||DSML||calls>` |
 * | 竖线两侧空格 | `< | DSML | invoke name="x">` |
 * | 容器名变体 | `function_calls` / `tool_calls` / `calls` |
 *
 * ## 不误伤
 *
 * Markdown 围栏代码块（``` ... ```）里的示例**不动**：用户/模型常常在讲解这种格式，
 * 把代码示例也剥掉就是破坏正常回答。
 */

/** 竖线：全角（U+FF5C）或半角。 */
const BAR = '[|｜]';
/** `<｜DSML｜` / `<||DSML||` / `< | DSML | ` 之类的前缀（不含标签名）。 */
const PREFIX_SOURCE = `<${BAR}{1,2}[ \\t]*DSML[ \\t]*${BAR}{1,2}`;
const PREFIX_RE = new RegExp(`<(/)?[ \t]*${BAR}{1,2}[ \t]*DSML[ \t]*${BAR}{1,2}`, 'g');
/** 容器类标签（里面还能装 invoke / parameter）。 */
const CONTAINERS = new Set(['function_calls', 'tool_calls', 'calls', 'invoke', 'parameter']);

/**
 * Markdown 围栏代码块区间（只认成对出现的 ```）。
 *
 * 返回 `[start, end]` 数组，`end` 是收尾 ``` 之后的位置。
 */
function fencedRanges(text) {
  const marks = [];
  const re = /```/g;
  let m;
  while ((m = re.exec(text))) marks.push(m.index);
  const ranges = [];
  for (let i = 0; i + 1 < marks.length; i += 2) {
    ranges.push([marks[i], marks[i + 1] + 3]);
  }
  return ranges;
}

function inRanges(ranges, pos) {
  for (const [start, end] of ranges) {
    if (pos >= start && pos < end) return true;
  }
  return false;
}

/**
 * 扫出所有 DSML 标签（含未闭合的），跳过代码块里的示例。
 *
 * @param {string} text
 * @returns {Array<{isClose:boolean,name:string,attrs:string,start:number,end:number,unterminated?:boolean}>}
 */
function scanTags(text) {
  const body = String(text ?? '');
  if (!body) return [];
  const fences = fencedRanges(body);
  const tags = [];
  PREFIX_RE.lastIndex = 0;
  let m;
  while ((m = PREFIX_RE.exec(body))) {
    if (inRanges(fences, m.index)) continue;
    const prefixEnd = m.index + m[0].length;
    // 匹配里已经带上了可选的 `/`（闭合标签），不需要靠前一个字符去猜
    const isClose = m[1] === '/';
    const gt = body.indexOf('>', prefixEnd);
    if (gt < 0) {
      tags.push({
        isClose, name: '', attrs: '', start: m.index, end: body.length, unterminated: true,
      });
      break;
    }
    if (inRanges(fences, gt)) continue;
    const raw = body.slice(prefixEnd, gt);
    const nameMatch = /^\s*([A-Za-z_][\w-]*)/.exec(raw);
    const name = nameMatch ? nameMatch[1].toLowerCase() : '';
    tags.push({
      isClose,
      name,
      attrs: nameMatch ? raw.slice(nameMatch[0].length) : raw,
      start: m.index,
      end: gt + 1,
    });
    PREFIX_RE.lastIndex = gt + 1;
  }
  return tags;
}

/**
 * 找容器块（function_calls / tool_calls / calls / invoke / parameter）的成对区间。
 * 未闭合的块记到文本末尾 —— 那正是"流式中途断掉"的形态。
 */
function containerSpans(text, tags) {
  const spans = [];
  const stack = [];
  for (const tag of tags) {
    if (!tag.name || !CONTAINERS.has(tag.name)) continue;
    if (!tag.isClose) {
      stack.push(tag);
      continue;
    }
    // 闭合：从栈顶往下找同名（容忍嵌套顺序错乱）
    let idx = -1;
    for (let i = stack.length - 1; i >= 0; i -= 1) {
      if (stack[i].name === tag.name) {
        idx = i;
        break;
      }
    }
    if (idx < 0) {
      // 没有对应的开标签：单独当噪声标签处理（下面会按 tag 删掉）
      continue;
    }
    const open = stack[idx];
    stack.length = idx;
    spans.push({ start: open.start, end: tag.end, complete: true });
  }
  for (const open of stack) {
    spans.push({ start: open.start, end: text.length, complete: false });
  }
  return spans;
}

/**
 * 这段文本里有没有泄露的原始工具调用标记。
 *
 * @param {string} text
 * @returns {boolean}
 */
export function containsRawToolCallMarkup(text) {
  return scanTags(text).some((tag) => tag.unterminated || Boolean(tag.name) || tag.isClose);
}

/**
 * 文本末尾正在**逐字流出**的半截 DSML 起始前缀。
 *
 * `<` → `<｜` → `<｜D` → `<｜DS` → `<｜DSM` → `<｜DSML` → `<｜DSML｜` …
 * 任何一步都还没有完整的 `>`，`scanTags` 认不出来；不单独切掉的话，
 * 流式输出期间会先闪出 `<｜DS` 这种残缺片段，用户当场看到"这是什么鬼"。
 *
 * 只匹配**行尾**（`$`），所以正文中间的正常文本不受影响。
 */
const TRAILING_PARTIAL_PREFIX = /<[ \t]*[|｜](?:[|｜]?[ \t]*D(?:S(?:M(?:L)?)?)?)?$/;

/**
 * 流式遮罩：把**所有** DSML 区间（已闭合 / 未闭合的容器块 + 游离标签）
 * 与末尾半截前缀都从当前文本里切掉。
 *
 * ## 为什么"闭合的块"也要切
 *
 * 只切未闭合块的话，闭合标签到达的那一瞬间 `containerSpans` 会认为这个块
 * 已经完成、不再切它 —— 于是前面一直被压住的整段 DSML 会**一次性重新出现**
 * 在增量里（真机：用户看到半秒的原始标签闪一下就消失）。所以这里不区分
 * 闭合与否，一律切；真正的正文由最终消息的 `stripRawToolCallMarkup` 负责。
 *
 * ## 不做什么
 *
 *   · 不 `trim()`：流式拼接靠空格/换行的位置，trim 会把正文吃出一个洞；
 *   · 不动 Markdown 围栏代码块里的示例（`scanTags` 已经跳过围栏内区间）；
 *   · 不动普通文本（没有竖线的文本直接原样返回）。
 *
 * @param {string} text
 * @returns {string}
 */
export function maskStreamingRawToolCall(text) {
  const body = String(text ?? '');
  if (!body) return body;
  // 快路径：DSML 标记和半截前缀都必然含竖线（全角或半角）
  if (!/[|｜]/.test(body)) return body;

  let cut = body;
  const tags = scanTags(body);
  if (tags.length) {
    const spans = containerSpans(body, tags);
    const covered = (pos) => spans.some((s) => pos >= s.start && pos < s.end);
    const extras = tags
      .filter((tag) => !covered(tag.start))
      .map((tag) => ({ start: tag.start, end: tag.end }));
    cut = cutRanges(body, [...spans, ...extras]);
  }

  const tail = TRAILING_PARTIAL_PREFIX.exec(cut);
  if (tail) {
    // 围栏代码块里的 `<｜` 是教学内容，不切
    if (!inRanges(fencedRanges(cut), tail.index)) cut = cut.slice(0, tail.index);
  }
  return cut;
}

/** 把多个要删的区间按起点排序后一次性重建（重叠自动合并）。 */
function cutRanges(text, ranges) {
  if (!ranges.length) return text;
  const sorted = [...ranges].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged = [];
  for (const span of sorted) {
    const last = merged[merged.length - 1];
    if (last && span.start <= last.end) {
      last.end = Math.max(last.end, span.end);
    } else {
      merged.push({ ...span });
    }
  }
  let out = '';
  let cursor = 0;
  for (const span of merged) {
    out += text.slice(cursor, Math.max(cursor, span.start));
    cursor = Math.max(cursor, span.end);
  }
  return out + text.slice(cursor);
}

/** 收敛空白：删掉块之后常留下三四行空行。 */
function tidy(text) {
  return String(text ?? '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 从文本里剥掉泄露的 DSML（完整块 + 未闭合的半截 + 游离标签）。
 *
 * @param {string} text
 * @returns {{cleanText:string, hadMarkup:boolean, attemptedTools:string[]}}
 */
export function stripRawToolCallMarkup(text) {
  const body = String(text ?? '');
  const tags = scanTags(body);
  if (!tags.length) return { cleanText: body, hadMarkup: false, attemptedTools: [] };

  const spans = containerSpans(body, tags);
  // 容器块之外还有游离的标签（例如闭合标签比开标签多），逐个删掉
  const covered = (pos) => spans.some((s) => pos >= s.start && pos < s.end);
  const extras = tags.filter((t) => !covered(t.start)).map((t) => ({ start: t.start, end: t.end }));
  const cleaned = tidy(cutRanges(body, [...spans, ...extras]));
  const attemptedTools = tags
    .filter((t) => !t.isClose && (t.name === 'invoke' || t.name === 'function'))
    .map((t) => (/name\s*=\s*["']([^"']*)["']/.exec(t.attrs ?? '') ?? [])[1] ?? '')
    .filter(Boolean);
  return { cleanText: cleaned, hadMarkup: true, attemptedTools };
}

/** 读属性：`name="x"` / `string="false"`。 */
function attrOf(attrs, key) {
  const re = new RegExp(`${key}\\s*=\\s*["']([^"']*)["']`, 'i');
  const m = re.exec(String(attrs ?? ''));
  return m ? m[1] : null;
}

/**
 * 解析 **完整闭合** 的 DSML invoke 块。
 *
 * 参数值类型：
 *   · `string="false"` → 尝试 `JSON.parse`（`true`/`3`/`["a"]` 都还原成真实类型）；
 *     解析失败就退回原字符串 —— 绝不抛错（模型常写半截 JSON）。
 *   · `string="true"` 或省略 → 保留字符串原值（命令里的引号、换行不能被破坏）。
 *
 * @param {string} text
 * @returns {{cleanText:string, calls:Array<{name:string,arguments:object}>, hadMarkup:boolean, complete:boolean}}
 */
export function parseRawDsmlToolCalls(text) {
  const body = String(text ?? '');
  const tags = scanTags(body);
  if (!tags.length) {
    return { cleanText: body, calls: [], hadMarkup: false, complete: false };
  }

  const calls = [];
  const invokeSpans = [];
  let sawCompleteInvoke = false;

  for (let i = 0; i < tags.length; i += 1) {
    const open = tags[i];
    if (open.isClose || open.name !== 'invoke' || open.unterminated) continue;
    const toolName = String(attrOf(open.attrs, 'name') ?? '').trim();
    if (!toolName) continue;

    // 找同名闭合标签（取最近的）
    let close = null;
    for (let j = i + 1; j < tags.length; j += 1) {
      if (tags[j].isClose && tags[j].name === 'invoke') {
        close = tags[j];
        break;
      }
    }
    if (!close) continue; // 半截 invoke：留给 strip 去清

    const bodyEnd = close.start;
    const args = {};
    let ok = true;
    for (let k = i + 1; k < tags.length; k += 1) {
      const param = tags[k];
      if (param.start >= bodyEnd) break;
      if (param.isClose || param.name !== 'parameter' || param.unterminated) continue;
      const key = String(attrOf(param.attrs, 'name') ?? '').trim();
      if (!key) {
        ok = false;
        continue;
      }
      // 参数值 = 开标签 `>` 之后到闭合标签之前
      const valueEnd = (() => {
        for (let q = k + 1; q < tags.length; q += 1) {
          // ★ 不许跨过本 invoke 的边界：上一个 invoke 里未闭合的 parameter
          //   否则会一路吞到下一个 invoke 的 </parameter>，把别人的参数抢走。
          if (tags[q].start >= bodyEnd) break;
          if (tags[q].isClose && tags[q].name === 'parameter') return tags[q].start;
        }
        return -1;
      })();
      if (valueEnd < 0) {
        ok = false;
        continue;
      }
      const rawValue = body.slice(param.end, valueEnd);
      const isString = String(attrOf(param.attrs, 'string') ?? 'true').toLowerCase() !== 'false';
      if (isString) {
        args[key] = rawValue;
      } else {
        try {
          args[key] = JSON.parse(rawValue.trim());
        } catch {
          args[key] = rawValue.trim();
        }
      }
    }
    if (!ok) continue;
    calls.push({ name: toolName, arguments: args });
    invokeSpans.push({ start: open.start, end: close.end });
    sawCompleteInvoke = true;
  }

  // 整段容器也要一起剥掉（含未闭合的残块）
  const spans = containerSpans(body, tags);
  const cleaned = tidy(cutRanges(body, [...spans, ...invokeSpans]));
  return {
    cleanText: cleaned,
    calls,
    hadMarkup: true,
    complete: sawCompleteInvoke && calls.length > 0,
  };
}

/**
 * 会话历史净化：把已经被 DSML 污染的老 assistant 消息就地洗一遍。
 *
 * ★ 这是"停止自我模仿"的关键：老 .jsonl 里那条带原始标签的回复如果不清理，
 *   模型下一轮看见它就会照着再来一遍 —— 升级代码也救不回来。
 *
 * 零拷贝：没有泄露的消息/数组原样返回（同一个引用），只有需要改的才重建。
 *
 * @param {Array<object>} messages
 * @returns {Array<object>}
 */
export function sanitizeContextMessages(messages) {
  if (!Array.isArray(messages) || !messages.length) return messages;
  let changed = false;
  const out = messages.map((msg) => {
    if (!msg || msg.role !== 'assistant' || !Array.isArray(msg.content)) return msg;
    let touched = false;
    const content = msg.content.map((block) => {
      if (!block || block.type !== 'text' || typeof block.text !== 'string') return block;
      if (!containsRawToolCallMarkup(block.text)) return block;
      const { cleanText } = stripRawToolCallMarkup(block.text);
      touched = true;
      return { ...block, text: cleanText };
    });
    if (!touched) return msg;
    changed = true;
    return { ...msg, content };
  });
  return changed ? out : messages;
}
