/**
 * 模型调用边界。每次请求重新读取本机策略，代号只存在于本次请求的闭包内。
 * 投影发给模型的副本，保留 Bot 共享的本地消息、工具参数和会话文件。
 */
import { randomBytes } from 'node:crypto';
import { bindPrivateLogin } from './private-login.js';
import { isPhoneField, maskPrivacyText, privacyFieldKind } from './privacy-text.js';

const contactCode = /\[(?:EMAIL|PHONE)_[0-9a-f]{8}_[1-9]\d*\]/g;
const fieldCode = /^\[(?:EMAIL|PHONE|TOKEN|API_KEY|PASSWORD|PRIVATE_KEY)_[0-9a-f]{8}_[1-9]\d*\]$/;
const unsafeReply = /(?:https?:|www\.|mailto:|tel:|!\[|\]\s*\(|\]\[|[<>\x60]|DSML)/i;

function requestView(context, personal, contacts, activeLogin) {
  const suffix = randomBytes(4).toString('hex');
  const codes = new Map();
  const restore = new Map();
  const sensitive = new Map();
  let repeatPattern;
  let current = false;

  function replace(kind, raw) {
    const key = kind + '\0' + raw;
    let code = codes.get(key);
    if (!code) {
      code = '[' + kind + '_' + suffix + '_' + (codes.size + 1) + ']';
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

  const mask = (text, parseJson = false) => {
    if (typeof text !== 'string') throw new TypeError('invalid text');
    if (parseJson && /^\s*[{[]/.test(text)) {
      let obj;
      try { obj = JSON.parse(text); } catch { /* 普通段落仍按文本识别 */ }
      if (obj && typeof obj === 'object') {
        const cleaned = JSON.stringify(argumentsView(obj));
        if (JSON.stringify(obj) !== cleaned) return cleaned;
      }
    }
    // 凭据已失效或进入摘要、同事、旁路时，随机引用本身也不必再交给模型。
    const clean = text.replace(/login_[a-f0-9]{32}/g, ref => ref === activeLogin ? ref : '[LOGIN_EXPIRED]');
    return repeats(maskPrivacyText(clean, { personal, replace }));
  };

  function mapValues(value, visit) {
    if (Array.isArray(value)) return value.map((v) => visit(v, ''));
    if (!value || typeof value !== 'object') throw new TypeError('invalid record');
    return Object.fromEntries(Object.entries(value).map(([k, v]) => {
      if (mask(k) !== k) throw new Error('sensitive property name');
      return [k, visit(v, k)];
    }));
  }

  function argumentsView(value, key = '', depth = 0) {
    if (depth > 64) throw new TypeError('excessive nesting');
    const kind = privacyFieldKind(key);
    if (kind && (typeof value === 'string' || typeof value === 'number') &&
        value !== '' && !fieldCode.test(String(value))) return replace(kind, String(value));
    const phone = personal && isPhoneField(key);
    if (phone && (typeof value === 'string' || typeof value === 'number')) {
      const label = 'Tel: ';
      const clean = maskPrivacyText(label + value, { personal, replace }).slice(label.length);
      if (clean !== String(value)) return repeats(clean);
    }
    if (typeof value === 'string') return mask(value);
    if (value == null || typeof value !== 'object') return value;
    return mapValues(value, (v, k) => argumentsView(v, kind || (phone && !k) ? key : k, depth + 1));
  }

  // 参数类型、枚举和工具名属于 SDK 协议；仅处理 schema 中的说明文字。
  function schema(value, depth = 0) {
    if (typeof value === 'string' && mask(value) !== value) throw new Error('sensitive schema');
    if (!value || typeof value !== 'object') return value;
    if (depth > 64) throw new TypeError('schema too deep');
    return mapValues(value, (v, k) => k === 'description' && typeof v === 'string' ? mask(v) : schema(v, depth + 1));
  }
  const tools = (list) => list.map((tool) => ({
    ...tool,
    ...(typeof tool.description === 'string' ? { description: mask(tool.description) } : {}),
    ...(tool.parameters ? { parameters: schema(tool.parameters) } : {}),
  }));

  function blockView(block) {
    if (block.type === 'image') return block;
    if (block.type === 'text' || block.type === 'thinking') {
      const key = block.type;
      const masked = mask(block[key], true);
      if (masked === block[key]) return block;
      if (block.thinkingSignature || block.textSignature) throw new Error('signed content');
      return { ...block, [key]: masked };
    }
    if (block.type === 'toolCall') {
      const args = argumentsView(block.arguments);
      if (block.thoughtSignature && JSON.stringify(args) !== JSON.stringify(block.arguments)) {
        throw new Error('signed arguments');
      }
      return {
        ...block, arguments: args,
        ...(block.argumentsError ? { argumentsError: mask(block.argumentsError) } : {}),
      };
    }
    throw new Error('unknown content');
  }

  const latest = context.messages.findLastIndex((m) => m.role === 'user');
  const project = () => {
    const messages = context.messages.map((message, index) => {
      const out = { ...message };
      if (message.sections) out.sections = mapValues(message.sections, (v) => v === null ? null : mask(v));
      if (message.toolsAdded) out.toolsAdded = tools(message.toolsAdded);
      if (message.details) out.details = argumentsView(message.details);
      if (message.nestedCalls) out.nestedCalls = argumentsView(message.nestedCalls);
      if (message.errorMessage) out.errorMessage = mask(message.errorMessage);
      const content = message.content;
      current = index === latest;
      if (typeof content === 'string') out.content = mask(content, true);
      else {
        if (!Array.isArray(content)) throw new TypeError('unsupported message');
        // 合并相邻文本后再识别跨块的值，保留未命中的块及图片顺序。
        const blocks = [];
        for (let i = 0; i < content.length; i++) {
          const part = content[i];
          const key = part.type;
          if (!['text', 'thinking'].includes(key) || content[i + 1]?.type !== key) {
            blocks.push(blockView(part));
            continue;
          }
          const start = i;
          while (content[i + 1]?.type === key) i++;
          const group = content.slice(start, i + 1);
          const joined = group.map((p) => p[key]).join('');
          const masked = mask(joined, true);
          if (masked === joined) blocks.push(...group);
          else {
            if (group.some((p) => p.textSignature || p.thinkingSignature)) throw new Error('signed content');
            blocks.push({ ...part, [key]: masked });
          }
        }
        out.content = blocks;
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
  const known = [...sensitive.keys()].filter((v) => v.length >= 6);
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

function canRestore(message) {
  if (message?.stopReason !== 'stop' || !Array.isArray(message.content)) return false;
  if (message.content.some((p) => p.type === 'toolCall' || p.textSignature)) return false;
  if (message.content.filter((p) => p.type === 'text').length !== 1) return false;
  return !unsafeReply.test(message.content.filter((p) => p.type === 'text').map((p) => p.text).join(''));
}

function localReplyStream(stream, restore) {
  const substitute = (text) => text.replace(contactCode, (code) => restore.get(code) ?? code);
  let final;
  const result = () => final ??= Promise.resolve(stream.result()).then((message) => {
    if (!canRestore(message)) return message;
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
          yield* flush(canRestore(message), message);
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
          view = requestView(context, policy.privacyPersonal !== false, contacts, activeLogin);
        }
      } catch {
        // 错误信息不能回显未成功脱敏的原文。
        throw new Error('隐私脱敏失败，未发送本次请求。请检查输入和模型的签名要求。');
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
