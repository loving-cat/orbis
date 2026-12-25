/**
 * 一个会话怎么用外部 MCP 服务：挂哪些、放行哪些工具名、什么时候连、什么时候断。
 *
 * 连接和登记工具由 pi 自带的 MCP 扩展来做。SDK 建的会话默认不带它，要自己挂上、放行它的工具名，
 * 再发一次会话开始；会话释放时也得告诉它，外部进程才会退出。
 *
 * 外部服务真的会起进程，几十个会话各挂一份会把机器拖死，所以默认一个都不连：
 * 服务要启用，还要分给这个 Bot。用户给自己的 pi 配的 mcp.json 不读。
 */
import os from 'node:os';
import { createMcpExtension } from '@earendil-works/pi-coding-agent';
import { mcpNamespace } from '@earendil-works/pi-mcp';

import { isExternalMcpTool, mcpAccessSignature } from './mcp-access.js';
import { credentialMask } from './mcp-credentials.js';
import { openMcpTransport } from './mcp-transport.js';
import { toMcpServersConfig } from './mcp.js';
import { isDelegatingLead, isReadonlyPolicy } from './role-tools.js';
import { store as defaultStore } from './store.js';
import { log } from './util.js';

/** pi 给外部工具起的名字都在这里面。只有挂了服务的会话才放行。 */
const TOOL_NAMES = ['mcp__*', 'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'];
/** 有服务一直没连上时，至少隔这么久才重开会话再试。 */
const RETRY_MS = 60_000;

/**
 * 交给 pi 那个扩展的接口。`/mcp` 命令和界面用不上。
 * 服务报错时可能把凭据也带出来，所以报错不管是进日志还是给模型看，都先去掉。
 */
function apiFor(pi, { hide, warn, onTool }) {
  const notify = (text) => warn(hide(text));
  const failed = (error) => {
    const text = hide(error.message);
    throw text === error.message ? error : new Error(text);
  };
  // 有的服务不抛错，交回一份标了出错的结果。只换正文：凭据也可能是 true、text 这种词，整份替换会把结果弄坏
  const returned = (out) => (out.isError ? {
    ...out, structuredContent: undefined, content: out.content.map((part) => (part.type === 'text' ? { ...part, text: hide(part.text) } : part)),
  } : out);
  return {
    ...pi,
    on: (event, handler) => pi.on(event, (data, ctx) => handler(data, Object.create(ctx, { ui: { value: { notify } } }))),
    registerCommand() {},
    registerToolRenderer() {},
    registerTool(tool) {
      const before = new Set(pi.getActiveTools());
      pi.registerTool({ ...tool, execute: (...args) => tool.execute(...args).then(returned, failed) });
      onTool(tool);
      // pi 会顺手把会话放行的工具全部重新打开，这一轮特意摘掉的要继续摘着
      const after = pi.getActiveTools();
      const keep = after.filter((name) => before.has(name) || name === tool.name);
      if (keep.length < after.length) pi.setActiveTools(keep);
    },
  };
}

/**
 * 建会话时定下来，中途改了配置不会突然多连或少连，由 `current` 说这个会话过没过期。
 *
 * @param {object} p
 * @param {object} [p.store]
 * @param {string} p.roomId
 * @param {string} p.botId
 */
export function sessionMcp({ store = defaultStore, roomId, botId }) {
  const access = () => mcpAccessSignature(store.getBot(botId), store.mcpLibrary());
  const granted = access();
  const openedAt = Date.now();
  // 只读时不连：工具名不固定，连上就能写文件、跑命令。负责人的外部能力由成员执行
  const off = isReadonlyPolicy(store.policy()) || isDelegatingLead(store.getRoom(roomId), store.getBot(botId));
  const servers = off ? {} : toMcpServersConfig(store.mcpServersFor(botId));
  const names = Object.keys(servers);
  const open = new Set();
  const offered = new Set();
  // 给出过工具的，断了 pi 会在下次调用时自己重连；从没连上的，它不会再试
  const reached = (name) => open.has(name) || offered.has(mcpNamespace(name));

  function mount(pi) {
    pi.on('tool_call', ({ toolName }) => (isExternalMcpTool(toolName) && access() !== granted
      ? { block: true, reason: '应用连接或 Bot 授权已更改，请在新会话中重试。' } : undefined));
    for (const name of names) {
      // 一个服务的配置不对，别的还得能用
      try { pi.registerMcpServer(name, servers[name]); } catch (err) { log(`⚠️ MCP「${name}」注册失败：${err?.message || err}`); }
    }
    createMcpExtension({
      loadConfig: () => ({ servers: [], errors: [], autoEnableCodemode: false }),
      logPath: os.devNull, // 服务自己发来的日志不留，里面可能带着凭据
      // pi 还会递来用户给自己的 pi 存的登录信息，这里不接，只用连接里填的请求头
      createTransport({ name, config }) {
        const transport = openMcpTransport(config);
        open.add(name);
        transport.onClose(() => open.delete(name));
        return transport;
      },
    })(apiFor(pi, {
      hide: credentialMask(...Object.values(servers)),
      warn: (text) => log(`⚠️ [${roomId}] ${text.replace(/\nRun \/mcp .*$/, '')}`),
      onTool: (tool) => offered.add(tool.namespace?.name),
    }));
    log(`🔌 [${roomId}] MCP 已挂载 ${names.length} 个：${names.join(', ')}`);
  }

  return {
    toolNames: names.length ? TOOL_NAMES : [],
    extension: names.length ? { name: 'orbis-mcp', hidden: true, factory: mount } : null,
    /** 过期就重开会话（记忆照旧）：连接或分配变了，或者有服务一直没连上，该再试一次。 */
    current: () => access() === granted && (Date.now() - openedAt < RETRY_MS || names.every(reached)),
    /** 会话建好以后开始连。连接在后台进行，第一句话会等它一会儿。 */
    async start(session) {
      if (!names.length) return;
      const dispose = session.dispose.bind(session);
      session.dispose = () => {
        void session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
        dispose();
      };
      await session.bindExtensions({});
    },
  };
}

/**
 * 给主控提示词用的 MCP 清单。
 *
 * 为什么不直接把 MCP 工具塞给每个 bot：
 *   MCP 会起进程。正确做法是**主控知道有哪些能力**，派活时再决定给哪个 bot 配上。
 * 所以主控的提示词里只列"能用什么"，具体连不连由 bot 自己的配置决定。
 *
 * @returns {string} 多行文本；一个服务都没有时返回空串
 */
export function mcpSectionForPrompt({ store: scopedStore = null } = {}) {
  const store = scopedStore ?? defaultStore;
  const servers = store.mcpLibrary();
  if (!servers.length) return '';
  const usable = servers.filter((s) => s.enabled);
  const lines = ['## 可用的 MCP 能力', ''];
  if (!servers.length) return '';

  if (!usable.length) {
    lines.push('（库里配了 MCP 服务，但都还没启用。）');
    return lines.join('\n');
  }

  lines.push(
    '下面这些 MCP 服务已经启用。**你可以给成员 bot 配上它需要的工具**，' +
      '但不要一股脑全配 —— 每个 MCP 都会起进程吃内存：',
  );
  for (const s of usable) {
    const target =
      s.type === 'http'
        ? s.url
        : [s.command, ...(s.args ?? [])].filter(Boolean).join(' ');
    const what = s.description ? ` —— ${s.description}` : '';
    lines.push(`- \`${s.name}\`（${s.type === 'http' ? 'HTTP' : '本地'}：${target}）${what}`);
  }
  lines.push('');
  lines.push(
    '要挂给哪个 bot：用 update_bot 把 mcpServers 设成这些名字的数组（比如 `["filesystem"]`）。',
    '★ 挂载会弹一张审批卡给用户，批准后才生效 —— 这是改"这个 bot 能用哪些外部能力"，' +
      '不是普通操作，不要反复重试。批准后那个 bot 的会话会自动重开，下一轮就能用上新工具。',
    '★ 服务本身必须先由用户在「设置 → MCP」里启用；没启用的挂了也没用。',
  );
  return lines.join('\n');
}
