/** 已分配扩展到会话工具的适配。缓存的工具句柄每次按版本、授权和执行通道重新核对。 */
import { randomUUID } from 'node:crypto';
import { estimateTextTokens } from '../text-tokens.js';
import { mcpApprovalSummary } from '../mcp-approval-summary.js';

/** 与会话实际可见的工具名一致。对整个集合只向上取整一次。 */
export function toolTokens(tools, manifest) {
  return estimateTextTokens(tools.map(t => {
    const description = t.description || manifest.name + ' · ' + manifest.tools[t.name].title;
    return 'ext__' + manifest.id + '__' + t.name + description + JSON.stringify(t.inputSchema);
  }).join(''));
}

function failure(text) {
  return { isError: true, content: [{ type: 'text', text }], details: {} };
}

export function createExtensionTools({ registry, host, store }) {
  const calls = new Map();

  function lookupCall(id, ref) {
    const record = calls.get(ref);
    return record?.id === id && record.valid() ? record.caller : null;
  }

  function bind({ roomId, botId, isChief, isolated, managed }) {
    if (isolated) return { tools: [], guide: '', current: () => true, describe: () => null };
    const entries = new Map();
    const approvals = new Map();
    const names = [];
    function assigned() {
      try { return registry.list().filter(item => item.enabled && (isChief || item.botIds.includes(botId))); }
      catch { return []; } // 扩展目录不可用不能阻止普通会话建立。
    }
    const assignment = () => JSON.stringify(assigned().map(item =>
      [item.id, item.revision, item.botIds, host.get(item.id).status, store.policy().dangerous]));
    const stamp = assignment();
    const current = () => stamp === assignment();
    const describe = name => {
      const entry = entries.get(name);
      if (!entry) return null;
      let item;
      try { item = registry.get(entry.id); } catch { return null; }
      if (!item?.enabled || item.revision !== entry.revision || !item.botIds.includes(botId)) return null;
      if (entry.effect !== 'read' && store.policy().dangerous === 'deny') return null;
      return entry;
    };
    const grant = event => {
      // 来自真实策略钩子的单次许可不能跨工具、会话或入参重复消费。
      if (approvals.size >= 32) approvals.delete(approvals.keys().next().value);
      approvals.set(event.toolCallId, JSON.stringify([event.toolName, event.input]));
    };

    async function dispatch(name, callKey, args, signal) {
      const { dangerous } = store.policy();
      const entry = describe(name);
      const bot = store.getBot(botId);
      const room = store.getRoom(roomId);
      const proof = approvals.get(callKey);
      approvals.delete(callKey);
      if (!entry || !bot || !room?.botIds?.includes(botId)) return failure('扩展工具已不可用，请刷新会话');
      if (dangerous === 'ask' && entry.effect === 'write' && proof !== JSON.stringify([name, args])) {
        return failure('本次写入没有有效的单次批准');
      }
      const callId = 'call_' + randomUUID();
      const { taskRunId = null, attemptId = null, revision = null } = managed?.() ?? {};
      const caller = { botId, botName: bot.name, roomId, taskRunId, callId };
      const valid = () => {
        const now = managed?.() ?? {};
        return !signal?.aborted && Boolean(describe(name)) && store.policy().dangerous === dangerous
          && Boolean(store.getBot(botId)) && store.getRoom(roomId)?.botIds?.includes(botId)
          && (now.taskRunId ?? null) === taskRunId && (now.attemptId ?? null) === attemptId
          && (now.revision ?? null) === revision;
      };
      if (!valid()) return failure('本次扩展调用已失效');
      calls.set(callId, { id: entry.id, valid, caller: { ...caller, effect: entry.effect } });
      try {
        const result = await host.call(entry.id, entry.local, args, { caller, signal });
        if (!valid()) return failure('调用期间扩展授权已改变');
        return { ...result, details: {} };
      } catch (err) {
        // 错误原因也可能包含业务信息，撤权或切换任务后不再返回。
        if (!valid()) return failure('调用期间扩展授权已改变');
        // 宿主给出的原因已经打码。Bot 看得到为什么失败，才能换个查法或如实转告用户。
        return failure(err?.message || '扩展调用失败');
      } finally { calls.delete(callId); }
    }

    const tools = [];
    for (const item of assigned()) {
      const active = host.get(item.id);
      if (active.status !== 'running') continue;
      if (isChief) {
        const bots = item.botIds.map(id => store.getBot(id)?.name).filter(Boolean);
        if (bots.length) names.push(item.manifest.name + '（' + bots.join('、') + '）');
      }
      if (!item.botIds.includes(botId)) continue;
      for (const tool of active.tools) {
        if (!Object.hasOwn(item.manifest.tools, tool.name) || tool.name.startsWith('orbis_')) continue;
        const { title, effect } = item.manifest.tools[tool.name];
        if (effect !== 'read' && store.policy().dangerous === 'deny') continue;
        const name = 'ext__' + item.id + '__' + tool.name;
        const label = item.manifest.name + ' · ' + title;
        // 只有策略钩子决定发卡时才读取参数。先掩掉值再截断，避免长密钥只剩前缀时漏出。
        const summary = input => {
          const mask = value => host.redact(item.id, value);
          const fields = Object.fromEntries(Object.entries(input ?? {}).map(([key, value]) => {
            const safeKey = mask(key);
            if (safeKey !== key) return [safeKey, '[已隐藏]'];
            return [key, typeof value === 'string' ? mask(value) : value];
          }));
          return mask(label + '：' + mcpApprovalSummary(fields, { secretKeys: item.secretKeys }));
        };
        entries.set(name, { id: item.id, effect, local: tool.name, revision: item.revision, label, summary });
        tools.push({
          name, label, description: tool.description || label, parameters: tool.inputSchema,
          execute: async (toolCallId, params, signal) => dispatch(name, toolCallId, params, signal),
        });
      }
    }
    return { tools, guide: names.length ? '可用扩展与成员：' + names.join('，') : '', current, describe, grant };
  }
  return { bind, lookupCall };
}
