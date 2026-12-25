/** 审批卡摘要。只读取工具参数，不读取凭据或写入任何状态。 */
import { isExternalMcpTool, externalApprovalSummary } from './mcp-access.js';
import { mcpApprovalSummary } from './mcp-approval-summary.js';

const SHELL_TOOLS = new Set(['bash', 'powershell']);

/** 把一次调用压成一句人话，给审批卡片看 */
export function summarizeToolCall(tool, input = {}, mcpOpts = null) {
  if (isExternalMcpTool(tool)) {
    // ★ 审批卡要能看到"它要干什么"，但不能泄漏凭据。
    //   原来这里只回一句"调用外部工具 mcp__x__y"，用户等于盲批；
    //   直接把 input 贴上去又会让模型传进来的 key/token 落进审批记录。
    //   见 mcp-approval-summary.js：结构保留、值按凭据特征打码。
    //   发帖一类接口的正文常套在五六层里，所以往里多写几层。
    const detail = mcpApprovalSummary(input, { ...mcpOpts, depth: 8 });
    return `${externalApprovalSummary(tool)}｜${detail}`;
  }
  const pick = (k) => (typeof input?.[k] === 'string' ? input[k] : '');
  if (SHELL_TOOLS.has(tool) || tool === 'run_background') {
    return pick('command') || pick('cmd') || '(命令)';
  }
  if (tool === 'write') {
    const body = pick('content');
    return `${pick('path') || '(文件)'}${body ? `（写 ${body.length} 字）` : ''}`;
  }
  if (tool === 'edit') return pick('path') || '(文件)';
  if (tool === 'write_stdin') return `${pick('shell_id')} ← ${pick('chars')}`;
  if (tool === 'kill_shell') return pick('shell_id') || '(进程)';
  return JSON.stringify(input ?? {}).slice(0, 200);
}
