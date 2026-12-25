/** 外部工具分类与会话授权快照；配置或分配变化后旧会话停止调用。 */
import { createHash } from 'node:crypto';
import { mcpNamespace } from '@earendil-works/pi-mcp';

import { windowsSandboxMessage } from './sandbox-win.js';

const RESOURCE_TOOLS = new Set(['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource']);
export function isExternalMcpTool(name) {
  return typeof name === 'string' && (name.startsWith('mcp__') || RESOURCE_TOOLS.has(name));
}

/** 停用的也记一笔：Bot 选了它就算有外部能力，命令要进沙箱。停用期间怎么改都不影响。 */
export function mcpAccessSignature(bot, library = []) {
  const names = new Set((bot?.mcpServers ?? []).map((name) => String(name).toLowerCase()));
  const selected = library.filter((s) => names.has(s.name.toLowerCase()))
    .map((s) => [s.id, s.name, s.enabled ? s.configurationRevision ?? s.updatedAt : null]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  return createHash('sha256').update(JSON.stringify([bot?.enabled !== false, [...names].sort(), selected])).digest('hex');
}

/** 这个工具所属的连接存了哪些凭据，只有键名。名字只差 `-` 和 `_` 的连接，工具名开头一样，分不清就都算。 */
export const mcpCredentialKeys = (tool, library = []) => library
  .filter((s) => String(tool).startsWith(mcpNamespace(s.name) + '__')).flatMap((s) => s.credentialKeys ?? []);

/** 沙箱不可用时给用户的话。 */
export function sandboxUnavailableMessage(reason, detail = '') {
  if (reason === 'unsupported_platform') {
    return '当前平台没有可用的沙箱（macOS 用 sandbox-exec，Linux 用 bwrap，'
      + 'Windows 用仓库自带的 orbis-sandbox.exe），这个 bot 挂了 MCP，'
      + '为安全起见拒绝执行 shell 命令。';
  }
  if (reason === 'no_binary') {
    return '沙箱程序不存在：macOS 需要系统自带 sandbox-exec，Linux 需要 bubblewrap（bwrap），'
      + 'Windows 需要 orbis-sandbox.exe（随发行包提供，源码在 native/orbis-sandbox）。'
      + '为安全起见拒绝执行。';
  }
  // Windows 启动器自己的机读错误码，文案在 sandbox-win.js 里维护
  if (typeof reason === 'string' && /^[A-Z0-9_]+$/.test(reason)) {
    return windowsSandboxMessage(reason, detail);
  }
  return '沙箱启动失败（' + reason + '），为安全起见拒绝执行，不降级成无沙箱运行。';
}

export function externalApprovalSummary(tool) {
  return `调用外部工具 ${String(tool ?? '').slice(0, 100)}`;
}
