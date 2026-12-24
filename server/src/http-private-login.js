/** 私聊登录表单入口。上游已认证并消费一次性 policy nonce；原值不经过发件箱或任务信封。 */
import { issuePrivateLogin, cancelPrivateLogin, loginPage } from './private-login.js';
import { sandboxedShellNames } from './sandboxed-shell.js';
import { executionModeOf } from './exec-mode.js';
import { toolsForRole } from './role-tools.js';
import { ACTION } from './grants.js';
import { spaceContext } from './spaces/context.js';

/** 新空间不做网站登录：登录态在全机共用的浏览器里。 */
export function loginTransportAllowed(req, local) {
  if (spaceContext()) return false;
  return !Object.hasOwn(req.headers, 'x-pi-relay') && (local || req.socket?.encrypted === true);
}

// 只按实际可用网络授权预检。正式请求、审批恢复及凭据释放仍分别重新判定。
function eligibility(store, runner, botId, url) {
  const bot = typeof botId === 'string' ? store.getBot(botId) : null;
  const policy = store.policy();
  if (!store.desktopSettings().privacyMasking || policy.dangerous === 'deny' ||
      !bot?.enabled || !['main','member'].includes(bot.role)) {
    return [403, 'LOGIN_NOT_ALLOWED', '请确认已开启脱敏、目标 Bot 可用且未启用只读模式'];
  }
  const page = loginPage(url);
  if (!page) return [400, 'LOGIN_INPUT', '请检查登录地址'];
  const config = runner.config ?? store.config;
  const tools = toolsForRole({isChief:bot.role === 'main',chiefTools:config.chiefTools,
    memberTools:config.tools,policy});
  const names = sandboxedShellNames(bot, config, [...tools, ...(runner.extraToolNames ?? [])],
    store.mcpServersFor(botId).length);
  const mode = executionModeOf({bot, sandboxedToolNames:names});
  const subject = {botId,role:bot.role,instanceId:''};
  const targets = [{kind:'host',ref:new URL(page).hostname}];
  if (![ACTION.netFetch, ACTION.netSend].every(action =>
      runner.grantGate?.permits?.({subject,mode,targets,action}) === true)) {
    return [403, 'LOGIN_NETWORK', '该 Bot 在当前执行模式下缺少目标站点的网络访问或发送授权'];
  }
  return null;
}

export function checkLoginRequest(req,local,store,runner,data) {
  if (!loginTransportAllowed(req,local)) return [403,'LOGIN_TRANSPORT','请使用本机连接或直接 HTTPS 连接'];
  return eligibility(store,runner,data?.botId,data?.url);
}

export async function handlePrivateLogin({ req, res, store, runner, local, readBody, fail, send }) {
  if (!loginTransportAllowed(req,local)) {
    return fail(res, 403, 'LOGIN_TRANSPORT', '请使用本机连接或直接 HTTPS 连接');
  }
  const data = await readBody(req, 16 * 1024);
  if (!data || Object.keys(data).length !== 4 ||
      !['botId','url','account','password'].every(k=>typeof data[k] === 'string') ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(data.botId)) {
    return fail(res, 400, 'LOGIN_FIELDS', '登录字段无效');
  }
  const {botId,url,account,password} = data;
  const error = eligibility(store,runner,botId,url);
  if (error) return fail(res,...error);
  const roomId = store.ensureDm(botId)?.id;
  if (!roomId || runner.isBusy(roomId,botId) || runner.mergeQueue?.hasPending(roomId)) {
    return fail(res, 409, 'LOGIN_BUSY', '请等待目标私聊空闲后再试');
  }
  let issued;
  try {
    issued = issuePrivateLogin({store,roomId,botId,url,account,password});
  } catch {
    return fail(res, 400, 'LOGIN_INPUT', '请检查登录地址、账号和密码');
  }
  try {
    const result = await runner.send(roomId, issued.prompt, {flushMerge:true});
    const message = result?.userMessage;
    if (!message?.id || message.roomId !== roomId || message.text !== issued.prompt) throw new Error('未送达');
    return send(res, 200, {ok:true,roomId,messageId:message.id});
  } catch {
    cancelPrivateLogin(store,roomId,issued.loginRef);
    return fail(res, 409, 'LOGIN_DELIVERY', '本次登录请求未送达');
  }
}
