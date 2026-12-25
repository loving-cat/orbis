/**
 * 建会话时交给 pi 资源加载器的默认参数：扩展、扩展黑名单、附加系统提示与资源开关。
 *
 * 从 `session-factory.js` 原样搬出（建会话工厂是零净增长的历史大文件）：
 * 「加载器读什么、挂哪些扩展」是会话装配里最常要改的一块，单独成文件以后，
 * 改它不用再动工厂本体。
 *
 * 边界：这里只拼参数对象，不 new 加载器、不 reload —— 那一步留在工厂里，
 * 因为宿主可以用 `resourceLoaderFactory` 拿同一份参数自己造（T2.3 注入点）。
 */
import { SettingsManager } from '@earendil-works/pi-coding-agent';
import { resourceOptions } from './config.js';
import { readBrandEnv } from './brand.js';
import { isReadonlyPolicy } from './role-tools.js';
import { createPolicyExtension } from './policy-hook.js';
import { sanitizeContextMessages } from './raw-tool-call.js';
import { createMcpExtension } from './mcp-hook.js';
import { isInside } from './data-migration.js';
import { createContextHygieneExtension } from './context-hygiene.js';
import { commandsOff } from './spaces/context.js';
import { createScopeExtension } from './spaces/tool-scope.js';
import { createOpeningExtension } from './opening-turn.js';

// pi 1.10 默认把用户填写的显示名和本地 provider 标识放进 <model>。
// 只覆盖这一段，保留 SDK 的工具声明、提示增量和历史。每轮重新取当前路由。
const modelIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,199}$/;
export const MODEL_IDENTITY_EXTENSION = Object.freeze({
  name: 'orbis-model-identity',
  hidden: true,
  factory(pi) {
    pi.on('before_agent_start', ({ systemPromptOptions: options }) => {
      if (!options?.model || !options.sections) return;
      const { id } = options.model;
      options.sections.model = typeof id === 'string' && modelIdPattern.test(id) ? id : 'custom';
    });
  },
});

/**
 * 会话历史净化扩展（context 钩子）。
 *
 * ★ 解决"自我模仿"：老 .jsonl 里那条带原始 `<｜DSML｜…` 的回复如果不清理，
 *   模型下一轮看见自己的上一轮就会照着再来一遍 —— 只改解析逻辑救不回来。
 *   这里每次请求前洗一遍（纯函数、无泄露时零拷贝）。
 *
 * ★ 必须是**命名扩展对象**（和 `createPolicyExtension(...)` 的返回值同形），
 *   不能写成 `() => ({ name, factory })`：DefaultResourceLoader 里是
 *   `const factory = isNamed ? input.factory : input;` —— 传函数时它把**那个函数
 *   本身**当 factory 调，我们返回的对象被整块丢掉，`pi.on('context')` 永远
 *   不注册（扩展变成死代码，历史清洗静默失效）。
 *
 * 提成常量而不是内联：这样它能被单测直接拿真 `DefaultResourceLoader` 加载验证。
 */
export const DSML_CONTEXT_EXTENSION = Object.freeze({
  name: 'dsml-context-sanitizer',
  hidden: true,
  factory: (pi) => {
    pi.on('context', (event) => {
      const messages = event?.messages;
      if (!Array.isArray(messages)) return undefined;
      const cleaned = sanitizeContextMessages(messages);
      return cleaned === messages ? undefined : { messages: cleaned };
    });
  },
});

/**
 * 只认工作区（含这个会话自己的工作目录，即 git worktree）里的上下文文件。
 *
 * ★ pi 默认会读 agentDir（~/.pi/agent）与工作目录**所有上层目录**里的 AGENTS.md / CLAUDE.md。
 *   那是用户给自己的编码 agent 写的个人规矩：混进每个 bot 的系统提示既白占 token，
 *   又和 Orbis 自己的规矩打架（实测 87 个会话里 54 个带着它，其中「一律用 ego」
 *   与 Orbis 的「别用 ego 做调研」正好相反），还会随每个请求发给模型供应商。
 * ★ `isInside(child, parent)` 的参数顺序是 (文件路径, 目录) —— 写反了会把工作区自己的也滤光；
 *   Windows 下按不分大小写比较（isInside 自己处理）。
 *
 * @param {Array<{path:string, content:string}>} agentsFiles
 * @param {string[]} roots 允许的根目录（空值忽略）
 */
export function contextFilesWithin(agentsFiles, roots) {
  const dirs = (Array.isArray(roots) ? roots : []).filter(Boolean);
  return (Array.isArray(agentsFiles) ? agentsFiles : [])
    .filter((f) => typeof f?.path === 'string' && dirs.some((dir) => isInside(f.path, dir)));
}

/**
 * 空间没打开「允许运行命令」时，不认工作目录里的 `.pi`。它的 settings.json 能让 pi 一建会话就运行指定的程序（实测），
 * 扩展更是直接加载代码，而这个目录 Bot 写得进去。其他情况返回空，pi 照旧自己读。
 */
export function sessionSettings(cwd, agentDir) {
  return commandsOff() ? SettingsManager.create(cwd, agentDir, { projectTrusted: false }) : undefined;
}

/**
 * 资源加载器的全套默认参数。
 *
 * @param {object} p
 * @param {string} p.cwd 这个会话的工作目录（worktree 子任务是它自己那棵树）
 * @param {string} p.agentDir pi 的 agent 目录
 * @param {string} p.roomId
 * @param {string} p.botId
 * @param {object} p.bot 合成覆盖之后的 bot 记录
 * @param {object} p.runner
 * @param {string} p.execMode 执行模式（规格 §8）
 * @param {boolean} p.sandboxedShell 这一版会话有没有沙箱命令工具
 * @param {boolean} p.isolatedLane 旁路 Talk / 独立评审这类只读隔离通道
 * @param {boolean} p.isDeptLead
 * @param {object} p.effectivePolicy
 * @param {object} p.config
 * @param {object} p.store
 * @param {object|null} p.bus
 * @param {string} p.laneKey
 * @param {string[]} p.appendSystemPrompt
 */
export function buildLoaderDefaults({
  cwd, agentDir, roomId, botId, bot, runner, execMode, sandboxedShell,
  isolatedLane, isDeptLead, effectivePolicy, config, store, bus, laneKey, extensionTools = null, appendSystemPrompt,
}) {
  const settingsManager = sessionSettings(cwd, agentDir);
  return {
    cwd,
    agentDir,
    ...(settingsManager && { settingsManager }),
    // 旁路 Talk 不挂载 MCP，保留策略钩子兜底只读
    extensionFactories: [
      MODEL_IDENTITY_EXTENSION,
      DSML_CONTEXT_EXTENSION,
      createContextHygieneExtension(() => config?.contextHygiene ?? {}),
      createScopeExtension({ cwd, config }),
      // 排在策略前面：开场里不该用的工具，不必再走到弹审批那一步
      ...(isolatedLane ? [] : [createOpeningExtension(() => runner.sessions?.get?.(laneKey))]),
      createPolicyExtension({
        roomId,
        bot,
        grantGate: runner.grantGate ?? null, extensionTools,
        mode: execMode,
        // 这个会话这一版到底有没有沙箱命令工具：policy-hook 用它判断
        // 「会话是没沙箱建的、但 Bot 现在挂了 MCP」这种后门场景（#1）。
        sandboxedShell,
        talkLane: isolatedLane, isSummaryTurn: () => runner.isSummaryTurn?.(roomId,botId),
        config,
        store,
        bus,
        managedContextOf: () => runner.currentTaskContext?.(roomId, bot.id, laneKey) ?? null,
        onBlocked: (approval, info) => runner.notePolicyBlocked?.(roomId, bot.id, approval, info, laneKey),
      }),
      ...(isolatedLane ? [] : [createMcpExtension({ botId, roomId, store })]),
    ],
    extensionsOverride: (base) => {
      const needles = (readBrandEnv(process.env, 'DISABLED_EXTENSIONS') ?? 'context-mode')
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean);
      if (!needles.length) return base;
      return {
        ...base,
        extensions: base.extensions.filter((ext) => {
          const where = `${ext.path ?? ''} ${ext.resolvedPath ?? ''}`;
          return !needles.some((needle) => where.includes(needle));
        }),
      };
    },
    // 上下文文件只认工作区与本会话的工作目录（worktree），不读宿主个人配置
    agentsFilesOverride: ({ agentsFiles }) => ({ agentsFiles: contextFilesWithin(agentsFiles, [config?.workspace, cwd]) }),
    appendSystemPrompt,
    ...resourceOptions,
    ...(isolatedLane || isDeptLead || isReadonlyPolicy(effectivePolicy)
      ? { noExtensions: true, noMcp: true }
      : {}),
  };
}
