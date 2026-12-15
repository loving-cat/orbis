/** MCP 服务字段上限。服务规范化和凭据校验共用同一份限制，凭据层无需加载服务探测。 */
export const MCP_LIMITS = {
  /** 名字会变成工具前缀 `mcp__<name>`，所以必须是标识符。 */
  name: 40,
  description: 200,
  command: 400,
  args: 20,
  argLength: 300,
  /** 环境变量与请求头共用这些限制。 */
  envPairs: 30,
  envKeyLength: 80,
  envValueLength: 2000,
  url: 500,
  timeoutSeconds: 600,
  total: 50,
};
