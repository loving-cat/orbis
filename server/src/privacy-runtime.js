/**
 * 模型调用边界。每次请求重新读取本机策略。
 * 投影发给模型的副本，保留 Bot 共享的本地消息、工具参数和会话文件。
 * 代号由本机密钥、会话和原值算出：同一会话里不变，模型才能复用缓存；不同会话对不上，也不能反推原值。
 */
import { createHmac, hkdfSync, randomBytes } from 'node:crypto';
import { bindPrivateLogin } from './private-login.js';
import { findPrivacyText, isPhoneField, maskPrivacyText, privacyFieldKind } from './privacy-text.js';

const contactCode = /\[(?:EMAIL|PHONE)_[0-9a-f]{8}_[1-9]\d*\]/g;
const fieldCode = /^\[(?:EMAIL|PHONE|TOKEN|API_KEY|PASSWORD|PRIVATE_KEY)_[0-9a-f]{8}_[1-9]\d*\]$/;
// SDK 也用 thinkingSignature 记「思考放在哪个字段」。那只是字段名，改正文不会让它失效。
const thoughtField = /^reasoning(?:_content|_text)?$/;
const sealed = (p) => p.textSignature || p.thoughtSignature ||
  (p.thinkingSignature && !thoughtField.test(p.thinkingSignature));
const word = /^[a-z_]+$/i;
const unsafeReply = /(?:https?:|www\.|mailto:|tel:|!\[|\]\s*\(|\]\[|[<>\x60]|DSML)/i;

/** 历史每次都原样重发，识别结果留给下一次请求。只留本次用到的，占用以当前历史为限。 */
function rememberScans() {
  let last = new Map();
  let mode;
  return (personal) => {
    const before = mode === personal ? last : new Map();
    const now = last = new Map();
    mode = personal;
    return (text) => {
      let spans = now.get(text);
      if (!spans) now.set(text, spans = before.get(text) ?? findPrivacyText(text, personal));
      return spans;
    };
  };
}

function requestView(context, { personal, contacts, activeLogin, codeKey, find }) {
  const codes = new Map();
  const taken = new Set();
  const restore = new Map();
  const sensitive = new Map();
  // 工具定义里本来就有的单词。和它们相同的「凭据」只遮写明的那一处，不做全文替换。
  const common = new Set();
  let repeatPattern;
  let current = false;

  function replace(kind, raw) {
    const key = kind + '\0' + raw;
    let code = codes.get(key);
    if (!code) {
      const suffix = createHmac('sha256', codeKey).update(key).digest('hex').slice(0, 8);
      // 不同的值碰巧算出同一段时，用末尾的序号区分。
      for (let n = 1; !code || taken.has(code); n++) code = '[' + kind + '_' + suffix + '_' + n + ']';
      taken.add(code);
      codes.set(key, code);
    }
    // 只给本轮用户消息中的联系方式做反向索引，历史、工具输出与凭据不回填。
    if (kind === 'EMAIL' || kind === 'PHONE') {
      if (current && contacts?.has(raw)) restore.set(code, raw);
    } else sensitive.set(raw, code);
    return code;
  }

  const repeats = (text) => repeatPattern
    ? text.replace(repeatPattern, (match) => sensitive.get(match) ?? match) : text;

  const mask = (text, { parseJson = false, signed = false, protocol = false } = {}) => {
    if (typeof text !== 'string') throw new TypeError('invalid text');
    if (parseJson && /^\s*[{[]/.test(text)) {
      let obj;
      try { obj = JSON.parse(text); } catch { /* 普通段落仍按文本识别 */ }
      if (obj && typeof obj === 'object') {
        // 消息内的 JSON 允许脱敏键名，不把它当作实际调用工具的参数契约。
        const cleaned = JSON.stringify(argumentsView(obj, '', 0, { json: true, signed }));
        try {
          if (JSON.stringify(obj) !== cleaned) return cleaned;
        } catch (error) {
          // 原文深度可能超出 JSON.stringify 的调用栈，投影已限制深度。
          if (!(error instanceof RangeError)) throw error;
          return cleaned;
        }
      }
    }
    // 凭据已失效或进入摘要、同事、旁路时，随机引用本身也不必再交给模型。
    // 随机引用本身不能兑换凭据。签名块保留原字节，实际取用仍需会话绑定和有效授权。
    const clean = signed ? text : text.replace(/login_[a-f0-9]{32}/g, ref => ref === activeLogin ? ref : '[LOGIN_EXPIRED]');
    const masked = maskPrivacyText(clean, { personal, replace, find });
    // 固定字段名里偶然含一个短口令不是它的另一次引用，完整命中仍须拦截。
    return protocol && !sensitive.has(masked) ? masked : repeats(masked);
  };

  // fixed：名字属于固定约定，不能改。其余的键在历史里只供模型阅读，脱敏后照发。
  function mapValues(value, visit, { json = false, signed = false, fixed = false } = {}) {
    if (Array.isArray(value)) return value.map((v) => visit(v, ''));
    if (!value || typeof value !== 'object') throw new TypeError('invalid record');
    return Object.fromEntries(Object.entries(value).map(([k, v]) => {
      if (fixed && word.test(k)) common.add(k);
      const name = mask(k, { signed, protocol: !json });
      if (fixed && name !== k) throw new Error('sensitive property name');
      return [name, visit(v, k)];
    }));
  }

  function argumentsView(value, key = '', depth = 0, options = {}) {
    if (depth > 64 && !options.json) throw new TypeError('excessive nesting');
    // 对非协议的文本采用有限递归。极端深层的剩余部分整体隐藏，不能回退明文。
    if (depth > 256) return '[DEEP_JSON_OMITTED]';
    const kind = privacyFieldKind(key);
    if (kind && (typeof value === 'string' || typeof value === 'number') &&
        value !== '' && !fieldCode.test(String(value))) return replace(kind, String(value));
    const phone = personal && isPhoneField(key);
    if (phone && (typeof value === 'string' || typeof value === 'number')) {
      const label = 'Tel: ';
      const clean = maskPrivacyText(label + value, { personal, replace, find }).slice(label.length);
      if (clean !== String(value)) return repeats(clean);
    }
    if (typeof value === 'string') return mask(value, options);
    if (value == null || typeof value !== 'object') return value;
    return mapValues(value, (v, k) => argumentsView(v, kind || (phone && !k) ? key : k, depth + 1, options), options);
  }

  // 参数类型、枚举和工具名属于 SDK 协议；仅处理 schema 中的说明文字。
  function schema(value, depth = 0, field = '') {
    const protocol = field === 'required' || field === 'type';
    if (typeof value === 'string') {
      if (word.test(value)) common.add(value);
      if (mask(value, { protocol }) !== value) throw new Error('sensitive schema');
    }
    if (!value || typeof value !== 'object') return value;
    if (depth > 64) throw new TypeError('schema too deep');
    return mapValues(value, (v, k) => k === 'description' && typeof v === 'string' ? mask(v) : schema(v, depth + 1, k || field), { fixed: true });
  }
  const tools = (list) => list.map((tool) => ({
    ...tool,
    ...(typeof tool.description === 'string' ? { description: mask(tool.description) } : {}),
    ...(tool.parameters ? { parameters: schema(tool.parameters) } : {}),
  }));

  // 带签名的内容改一个字就作废，要改时返回 null，由 contentView 的调用方整条去签名。
  function textBlocks(group) {
    const first = group[0];
    const key = first.type;
    if (group.some(p => typeof p[key] !== 'string')) throw new TypeError('invalid text');
    const joined = group.map(p => p[key]).join('');
    const signed = group.some(sealed);
    const masked = mask(joined, { parseJson: true, signed });
    if (masked === joined) return group;
    return signed ? null : [{ ...first, [key]: masked }];
  }

  function blockView(block) {
    if (block.type === 'image') return [block];
    if (block.type === 'toolCall') {
      const args = argumentsView(block.arguments, '', 0, { signed: !!block.thoughtSignature });
      if (block.thoughtSignature && JSON.stringify(args) !== JSON.stringify(block.arguments)) return null;
      return [{
        ...block, arguments: args,
        ...(block.argumentsError ? { argumentsError: mask(block.argumentsError) } : {}),
      }];
    }
    throw new Error('unknown content');
  }

  function contentView(content) {
    // 合并相邻文本后再识别跨块的值，保留未命中的块及图片顺序。
    const blocks = [];
    for (let i = 0; i < content.length; i++) {
      const start = i;
      const key = content[i].type;
      const text = key === 'text' || key === 'thinking';
      while (text && content[i + 1]?.type === key) i++;
      const view = text ? textBlocks(content.slice(start, i + 1)) : blockView(content[i]);
      if (!view) return null;
      blocks.push(...view);
    }
    return blocks;
  }

  const latest = context.messages.findLastIndex((m) => m.role === 'user');
  const project = () => {
    const messages = context.messages.map((message, index) => {
      const out = { ...message };
      if (message.sections) out.sections = mapValues(message.sections, (v) => v === null ? null : mask(v), { fixed: true });
      if (message.toolsAdded) out.toolsAdded = tools(message.toolsAdded);
      if (message.details) out.details = argumentsView(message.details);
      if (message.nestedCalls) out.nestedCalls = argumentsView(message.nestedCalls);
      if (message.errorMessage) out.errorMessage = mask(message.errorMessage);
      const content = message.content;
      current = index === latest;
      if (typeof content === 'string') out.content = mask(content, { parseJson: true });
      else {
        if (!Array.isArray(content)) throw new TypeError('unsupported message');
        out.content = contentView(content);
        if (!out.content) {
          // 去掉这一条的思考和签名，换掉模型名，SDK 就按别的模型的回复重放，不再要求签名配对。
          out.content = contentView(content.filter((p) => p.type !== 'thinking' || !sealed(p))
            .map(({ textSignature, thoughtSignature, ...p }) => p));
          out.model = '';
        }
      }
      current = false;
      return out;
    });
    const clean = { ...context, messages };
    if (context.systemPrompt != null) clean.systemPrompt = mask(context.systemPrompt);
    if (context.tools) clean.tools = tools(context.tools);
    return clean;
  };

  // 先收集凭据，再从原文投影一次，处理早先无标签引用。同一请求用同一个代号。
  // 对过短的普通数字或单词不做全文替换，避免把每一个字都打码。
  let clean = project();
  const known = [...sensitive.keys()].filter((v) => v.length >= 6 && !common.has(v));
  if (known.length) {
    if (known.length > 512 || known.reduce((n, v) => n + v.length, 0) > 64000) {
      throw new Error('too many matches');
    }
    const literals = known.sort((a, b) => b.length - a.length).map((v) => v.replace(/[.*+?^$|{}()[\]\\]/g, '\\$&'));
    repeatPattern = new RegExp('\\[(?:EMAIL|PHONE|TOKEN|API_KEY|PASSWORD|PRIVATE_KEY)_[a-f0-9]{8}_\\d+\\]|' + literals.join('|'), 'g');
    clean = project();
  }
  for (const [code, raw] of restore) if (sensitive.has(raw)) restore.delete(code);
  return { clean, restore };
}

// Responses 接口在这个字段里放的是消息编号，不是对正文的签名。
const messageId = /^\{"v":1,"id":"[^"]*"/;

function canRestore(message) {
  if (message?.stopReason !== 'stop' || !Array.isArray(message.content)) return false;
  if (message.content.some((p) => p.type === 'toolCall' || (p.textSignature && !messageId.test(p.textSignature)))) return false;
  if (message.content.filter((p) => p.type === 'text').length !== 1) return false;
  return !unsafeReply.test(message.content.filter((p) => p.type === 'text').map((p) => p.text).join(''));
}

function localReplyStream(stream, restore) {
  const substitute = (text) => text.replace(contactCode, (code) => restore.get(code) ?? code);
  let final;
  let allow = false;
  const result = () => final ??= Promise.resolve(stream.result()).then((message) => {
    // 回填的邮箱本身可能包含 www. 或 dsml，必须以同一份原始消息判定所有事件。
    allow = canRestore(message);
    if (!allow) return message;
    return { ...message, content: message.content.map((p) =>
      p.type === 'text' ? { ...p, text: substitute(p.text) } : p) };
  });
  return {
    result,
    async *[Symbol.asyncIterator]() {
      // 代号可能横跨多个 SSE 分片。首次遇到疑似代号后等最终消息确认，
      // 防止将真值还原到链接、签名或工具参数。其余增量直接通过。
      let pending;
      let end;
      let matched = false;
      const prefixes = ['[EMAIL_', '[PHONE_'];
      const flush = function* (allow, message) {
        if (!pending) return;
        const delta = allow ? substitute(pending.delta) : pending.delta;
        yield { ...pending, delta, partial: message ?? pending.partial };
        if (end) yield { ...end, content: allow ? substitute(end.content) : end.content, partial: message ?? end.partial };
        pending = end = null;
        matched = false;
      };
      for await (const ev of stream) {
        if (ev.type === 'done') {
          const message = await result();
          yield* flush(allow, message);
          yield { ...ev, message };
          continue;
        }
        if (pending && ev.type === 'text_end') {
          end = ev;
          continue;
        }
        if (pending && (ev.type !== 'text_delta' || pending.contentIndex !== ev.contentIndex)) {
          yield* flush(false);
        }
        if (ev.type !== 'text_delta' || (!pending && !ev.delta.includes('['))) {
          yield ev;
          continue;
        }
        if (!pending) pending = { ...ev, delta: '' };
        pending.delta += ev.delta;
        pending.partial = ev.partial;
        if (matched) continue;
        const tail = pending.delta.slice(pending.delta.lastIndexOf('['));
        if (prefixes.some((p) => pending.delta.includes(p))) matched = true;
        else if (!prefixes.some((p) => p.startsWith(tail))) yield* flush(false);
      }
      yield* flush(false);
    },
  };
}

/** 只包装模型请求，不更换原有 SDK 实例或凭据。缓存会话也按每次调用时的开关处理。 */
export function withRequestPrivacy(runtime, store, { directRoom, sessionManager, botId } = {}) {
  if (!runtime || typeof store?.desktopSettings !== 'function') return runtime;
  const wrapped = Object.create(runtime);
  const scans = rememberScans();
  const spareKey = randomBytes(32);
  // 没有会话的请求只发一次，每次换一把密钥。没有本机密钥时，代号只在本次运行期间不变。
  const codeKey = () => {
    const id = sessionManager?.getSessionId?.();
    return id ? hkdfSync('sha256', store.secretsKey ?? spareKey, id, 'orbis-privacy-code', 32) : randomBytes(32);
  };
  for (const method of ['streamSimple', 'completeSimple', 'stream', 'complete']) {
    if (typeof runtime[method] !== 'function') continue;
    wrapped[method] = (model, context, options) => {
      let view;
      try {
        const policy = store.desktopSettings();
        if (policy?.privacyMasking === true) {
          // Talk、群聊和压缩会把历史拼成 user 消息。只接受真实私聊本轮输入作为还原来源。
          let contacts, activeLogin;
          if (directRoom && botId && method.startsWith('stream')) {
            activeLogin = bindPrivateLogin({ store, roomId:directRoom, botId, sessionManager, sessionId:options?.sessionId,
              content:context.messages.findLast(m => m.role === 'user')?.content });
          }
          if (directRoom && policy.privacyPersonal !== false && options?.sessionId &&
              options.sessionId === sessionManager?.getSessionId?.()) {
            const latest = store.listMessages(directRoom, { limit: 8 }).findLast((m) => m.authorType === 'user');
            contacts = new Set();
            maskPrivacyText(latest?.text, { replace(kind, value) {
              if (kind === 'EMAIL' || kind === 'PHONE') contacts.add(value);
              return '';
            } });
          }
          const personal = policy.privacyPersonal !== false;
          view = requestView(context, { personal, contacts, activeLogin, codeKey: codeKey(), find: scans(personal) });
        }
      } catch {
        // 错误信息不能回显未成功脱敏的原文。
        throw new Error('隐私脱敏失败，未发送本次请求。请压缩会话历史或新开会话后再试。');
      }
      if (!view) return runtime[method](model, context, options);
      const response = runtime[method](model, view.clean, { ...options, disableContinuation: true });
      if (!view.restore.size || method.startsWith('complete')) return response;
      return typeof response?.then === 'function'
        ? response.then((s) => localReplyStream(s, view.restore))
        : localReplyStream(response, view.restore);
    };
  }
  return wrapped;
}
