/** 连不上 MCP 服务时给用户看的原因。「验证连接」和 Bot 的会话共用。 */
const TEXT = {
  auth_required: '服务需要有效凭据或重新授权。',
  timeout: '验证超时，请检查服务是否支持 MCP 及网络是否可达。',
  invalid_config: '连接配置不完整或不受支持。',
  network: '无法连接服务，请检查地址、网络及代理设置。',
  unsafe_target: '目标地址不允许访问。',
  redirect: '服务返回了重定向，请填写最终的 MCP 地址。',
  http_error: '服务返回了 HTTP 错误，未完成 MCP 验证。',
  protocol_error: '响应不符合 MCP 协议，未完成验证。',
  rpc_error: '服务拒绝了 MCP 初始化或工具发现请求。',
  command_missing: '启动命令不存在，请确认已安装且位于 PATH 中。',
  process_exit: '服务进程提前退出，未完成 MCP 验证。',
};

export class McpLinkError extends Error {
  constructor(code) {
    super(TEXT[code]);
    this.code = code;
  }
}

export const linkError = (code) => new McpLinkError(code);
