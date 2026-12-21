/** 私聊专用登录工具。只暴露一次性代号与地址，执行器不接受模型脚本或凭据字段。 */
import { defineTool } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { redeemPrivateLogin } from './private-login.js';
import { submitPrivateLogin } from './login-ego.js';

const responses = {
  submitted: '已向授权网站提交一次登录表单。请用户核实登录结果，不能据此认定已登录。',
  handoff: '需要额外验证或手动操作，浏览器已交给用户。等待用户确认后继续。',
  blocked: '未获本次登录授权、凭据已失效或页面不受支持。请用户在本机完成登录。',
  failed: '无法确认登录结果，请用户在本机浏览器查看。不要重复提交。',
};

export function buildPrivateLoginTool({ runner, store, roomId, botId, sessionManager, mode }) {
  return defineTool({
    name: 'browser_login',
    label: '网站登录',
    description: '仅在本次私聊收到 loginRef 时使用。原样传入用户指定的登录页 url 和 loginRef，经用户确认后由本机浏览器登录一次。验证码和额外验证交给用户。',
    parameters: Type.Object({
      url: Type.String({ maxLength:512 }),
      loginRef: Type.String({ pattern:'^login_[0-9a-f]{32}$' }),
    }, { additionalProperties:false }),
    execute: async (_toolCallId, input, signal) => {
      let code = 'blocked';
      try {
        const idle = () => !runner.currentTaskContext?.(roomId,botId) &&
          !runner.isSummaryTurn?.(roomId,botId) && !runner.aborting?.has(roomId);
        if (idle()) {
          code = await redeemPrivateLogin({
            store, roomId, botId, sessionManager, mode, input, signal,
            gate:runner.grantGate,
            submit: options => submitPrivateLogin({
              ...options, authorize: () => idle() && options.authorize(),
            }),
          });
        }
      } catch { code = 'failed'; }
      return {
        content:[{type:'text',text:responses[code]}], details:{status:code},
        isError:code === 'blocked' || code === 'failed',
      };
    },
  });
}
