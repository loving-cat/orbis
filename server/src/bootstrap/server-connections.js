/** 服务端的凭据初始化和已下线 MCP 预设清理。不能因单个连接的配置问题中止聊天。 */
import { loadOrCreateKey } from '../secrets.js';
import { markRetiredPresets } from '../mcp-presets.js';

export function prepareServerConnections({ store, config, log }) {
  // 站点口令的加密密钥：只在本机数据目录，权限 0600，不进仓库。
  // 没有它就只能存明文 —— 所以这一步失败要显式告警，不能静默降级。
  try {
    store.useSecretsKey(loadOrCreateKey(config.dataDir));
  } catch (err) {
    log(`⚠️ 无法初始化口令加密（${err?.message ?? err}）—— 站点口令将无法安全保存`);
  }

  // ★ 内置 MCP 预设已全部下线（首批不内置任何逆向 MCP）。
  //
  //   这里只做**清理**：把早期版本登记进用户库、带 presetId 的旧条目
  //   标成"已下线"并强制不启用。不自动删（用户可能填过自己的 env/凭据），
  //   也不报错（升级不该因为一个不存在的预设起不来）。
  try {
    const { retired } = markRetiredPresets(store);
    if (retired.length) {
      log(`📦 已下线内置 MCP 预设（保持未启用）：${retired.join('、')}`);
    }
  } catch (err) {
    log('⚠️ 下线预设清理失败（继续启动）：', err?.message || err);
  }
}
