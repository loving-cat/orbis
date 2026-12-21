/** 私聊登录表单入口。上游已认证并消费一次性 policy nonce；原值不经过发件箱或任务信封。 */
import { issuePrivateLogin, cancelPrivateLogin } from './private-login.js';

export async function handlePrivateLogin({ req, res, store, runner, local, readBody, fail, send }) {
  if (req.headers['x-pi-relay'] || (!local && req.socket?.encrypted !== true)) {
    return fail(res, 403, 'LOGIN_TRANSPORT', '请使用本机连接或直接 HTTPS 连接');
  }
  const data = await readBody(req, 16 * 1024);
  if (!data || Object.keys(data).length !== 4 ||
      !['botId','url','account','password'].every(k=>typeof data[k] === 'string') ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(data.botId)) {
    return fail(res, 400, 'LOGIN_FIELDS', '登录字段无效');
  }
  const {botId,url,account,password} = data;
  const bot = store.getBot(botId);
  if (!store.desktopSettings().privacyMasking || store.policy().dangerous === 'deny' ||
      !bot?.enabled || !['main','member'].includes(bot.role)) {
    return fail(res, 403, 'LOGIN_NOT_ALLOWED', '请确认已开启脱敏、目标 Bot 可用且未启用只读模式');
  }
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
