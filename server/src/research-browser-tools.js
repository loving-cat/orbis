/**
 * 「后台浏览器」工具：调研专用（规格 `spec-intent-and-habits-v1.md` §1）。
 *
 * 它不是 ego 的替代，是**另一档**：用户只要结果时用后台浏览器（岛 / 无头），
 * 用户要看时用 ego_browser；只要 HTML 用 web_fetch 更省。
 * 登录态用用户浏览器配置的**副本**（不会同步回本机）。
 *
 * ★ 非 Windows 没有独立桌面：默认走无头，说明文案按平台区分，
 *   并把 `shareLogin=false`（干净隔离登录环境）写进工具描述。
 */
import { defineTool } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import fs from 'node:fs';
import path from 'node:path';

import { config } from './config.js';
import { assertPublicTarget } from './net-guard.js';
import { screenshotPath } from './desktop-observe.js';
import { openBrowser, closeHeadless, listHeadless } from './headless-browser.js';
import { isSupported as islandSupported } from './desktop-island-win.js';

const ok = (text, details = {}) => ({ content: [{ type: 'text', text }], details });
const fail = (text, details = {}) => ({ content: [{ type: 'text', text }], details, isError: true });

/** 页面内容摘要：正文太长会给模型灌一屏，这里只留开头一段 + 长度。 */
const MAX_TEXT = 4000;

/** browser_research 的工具说明（按平台区分：Windows 有独立桌面，其它平台只有后台无头）。 */
export function researchBrowserDescription({ island = islandSupported() } = {}) {
  if (island) {
    return '**调研专用**：在独立桌面上开一个真浏览器（你看不见它），用 CDP 驱动它读页面、跑 JS、截图。\n'
      + '\n'
      + '什么时候用它：要查资料、抓数据、核对官方口径，而**用户只要结果**（不需要看见那个浏览器）。\n'
      + '什么时候**不要**用它：用户要看（"打开给我看"/"播放这个"）→ 用 ego_browser。\n'
      + '\n'
      + '它会带上用户浏览器配置的**副本**（Cookies 登录态），所以能读需要登录的页面；\n'
      + '那份副本不同步回本机 —— 你在里面登录/退出，用户那边不受影响。\n'
      + '\n'
      + 'action 用法：\n'
      + '· open  + url：打开页面，返回标题 + 正文开头（够判断内容对不对）\n'
      + '· eval  + js ：在页面里跑一段 JS，返回它的值（异步也行，`await` 会被等）\n'
      + '· shot  ：截一张整页图存到工作目录，返回路径（要看图就自己用 send_image 发）\n'
      + '· close ：收掉浏览器（用完记得收，它占着一个进程）';
  }
  return '**调研专用**：在后台启动无头 Chromium（不弹窗、不需要独立桌面），用 CDP 驱动读页面、跑 JS、截图。\n'
    + '\n'
    + '什么时候用它：要查资料、抓数据、核对官方口径，而**用户只要结果**（不需要看见那个浏览器）。\n'
    + '什么时候**不要**用它：用户要看（"打开给我看"/"播放这个"）→ 用 ego_browser。\n'
    + '\n'
    + '默认带本机浏览器登录态的副本（Cookies），能读需要登录的页面；\n'
    + '做全新账号登录 / 干净环境核验时传 shareLogin=false（隔离 profile，完全不带本机登录态）。\n'
    + '\n'
    + 'action 用法：\n'
    + '· open  + url：打开页面，返回标题 + 正文开头（够判断内容对不对）\n'
    + '· eval  + js ：在页面里跑一段 JS，返回它的值（异步也行，`await` 会被等）\n'
    + '· shot  ：截一张整页图存到工作目录，返回路径（要看图就自己用 send_image 发）\n'
    + '· close ：收掉浏览器（用完记得收，它占着一个进程）';
}

/** 一个 Bot 只有一个后台浏览器、一个页面。同时来的几次操作排着做，不然会读到别人刚打开的网页。 */
const turns = new Map();
function inTurn(key, work) {
  const run = (turns.get(key) ?? Promise.resolve()).then(work);
  const settled = run.catch(() => {}).then(() => { if (turns.get(key) === settled) turns.delete(key); });
  turns.set(key, settled);
  return run;
}

const guardSetup = new WeakMap();
const guardTimeout = { timeout: 3000 };

async function publicPage(raw) {
  if (typeof raw !== 'string' || !/^https?:\/\//i.test(raw)) return null;
  const target = URL.parse(raw);
  if (!target || target.username || target.password) return null;
  try {
    await assertPublicTarget(target);
    return target;
  } catch {
    return null;
  }
}

// 导航后站点仍能重定向或加载子资源。对当前页在请求发出前逐次校验，并在会话复用时保持拦截。
async function installGuard(page) {
  page.onEvent('Fetch.requestPaused', async (params) => {
    const { requestId, request } = params ?? {};
    try {
      if (typeof requestId !== 'string' || !requestId) throw new Error('无效的浏览器请求');
      if (await publicPage(request?.url)) {
        await page.send('Fetch.continueRequest', { requestId }, guardTimeout);
      } else {
        await page.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, guardTimeout);
      }
    } catch {
      // 拦截通道失效不能退为无保护的会话。只关闭这张调研页，不操作其它 Bot 的会话。
      guardSetup.set(page, false);
      await page.send('Page.close', {}, guardTimeout);
    }
  });
  await page.send('Network.setBypassServiceWorker', { bypass: true }, guardTimeout);
  await page.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }, guardTimeout);
  return true;
}

async function currentPageAllowed(page) {
  try {
    const tree = await page.send('Page.getFrameTree', {}, guardTimeout);
    return Boolean(await publicPage(tree?.frameTree?.frame?.url));
  } catch {
    return false;
  }
}

export function buildResearchBrowserTools({ botId, roomId = '' } = {}) {
  const sessionKey = String(botId || roomId || 'default');
  const withSession = async (useLogin) => {
    const r = await openBrowser({
      key: sessionKey,
      mode: 'island',
      app: 'chrome.exe',
      shareLogin: useLogin,
      dataDir: config.dataDir,
    });
    return r;
  };

  return [
    defineTool({
      name: 'browser_research',
      label: '★ 后台浏览器（调研用，不占屏幕）',
      description: researchBrowserDescription(),
      parameters: Type.Object({
        action: Type.Union([
          Type.Literal('open'), Type.Literal('eval'), Type.Literal('shot'), Type.Literal('close'),
        ], { description: 'open / eval / shot / close' }),
        url: Type.Optional(Type.String({ description: 'open 要打开的地址' })),
        js: Type.Optional(Type.String({ description: 'eval 要执行的表达式（返回可 JSON 化的值）' })),
        shareLogin: Type.Optional(Type.Boolean({
          description: '是否带本机浏览器登录态副本（默认 true；做新账号注册/干净登录核验时传 false）',
        })),
        mode: Type.Optional(Type.Union([
          Type.Literal('island'), Type.Literal('headless'),
        ], { description: 'island=另一张桌面上的真窗口（默认，兼容性最好）；headless=无窗口（更省，部分站点会识别）' })),
      }),
      execute: (_toolCallId, { action, url, js, mode, shareLogin }) => inTurn(sessionKey, async () => {
        // ★ 不传就保持 undefined（沿用已有会话）；只有显式布尔才改模式。
        //   以前这里默认成 true，会导致「先开干净会话，再调不带 shareLogin 的
        //   browser_research」把好会话误杀重建。
        const shareLoginArg =
          typeof shareLogin === 'boolean' ? shareLogin : undefined;
        if (action === 'close') {
          const r = await closeHeadless({ key: sessionKey });
          if (!r.ok) return fail('会话已关闭，但临时目录未清理完成。');
          return ok(r.alreadyClosed ? '本来就没开着。' : '已收掉后台浏览器。');
        }

        if (!['open', 'eval', 'shot'].includes(action)) return fail('未知调研操作。');
        if (action !== 'open' && !listHeadless().some((s) => s.key === sessionKey)) {
          return fail('后台浏览器没开着，久不操作会自动关掉。先用 open 打开要看的地址。');
        }
        const target = action === 'open' ? await publicPage(url) : null;
        if (action === 'open' && !target) return fail('调研只允许访问可验证的公网 HTTP/HTTPS 地址。');

        const opened = mode === 'headless'
          ? await openBrowser({
              key: sessionKey,
              mode: 'headless',
              app: 'chrome.exe',
              shareLogin: shareLoginArg,
              dataDir: config.dataDir,
            })
          : await withSession(shareLoginArg);
        if (!opened.ok) {
          return fail(
            `后台浏览器起不来：${opened.text}\n`
            + '（没有可用浏览器时，纯文本抓取可以退到 web_fetch —— 但它拿不到 JS 渲染和登录态。）',
            { code: opened.code },
          );
        }
        const session = opened.session;
        const page = session.page;
        if (!page?.onEvent || !page?.send) return fail('调研页面尚未就绪。');
        try {
          if (!guardSetup.has(page)) guardSetup.set(page, installGuard(page));
          if (!await guardSetup.get(page)) return fail('调研保护已中断，请关闭后重试。');
          if (action === 'open') {
            await session.navigate(target.href);
            // 等页面稳定：`load` 之后还有 JS 在渲染，给一小会儿
            await new Promise((r) => setTimeout(r, 800));
          }
        } catch {
          return fail('无法安全打开页面，请检查公网地址或关闭后重试。');
        }
        if (!await currentPageAllowed(page)) return fail('当前页面不允许调研，请打开公网 HTTP/HTTPS 地址。');

        if (action === 'open') {
          const info = await session.evaluate(`(() => {
            const t = document.title || '';
            const body = (document.body && document.body.innerText) || '';
            return { title: t, url: location.href, text: body.slice(0, ${MAX_TEXT}), length: body.length };
          })()`);
          if (!await publicPage(info?.url)) return fail('页面地址已变化，未返回内容。');
          const meta = `标题：${info?.title || '(无)'}\n地址：${info.url}\n正文长度：${info?.length ?? 0} 字`;
          return ok(`${meta}\n\n--- 正文开头 ---\n${(info?.text ?? '').trim() || '(空)'}`, {
            title: info?.title ?? '', url: info.url, length: info?.length ?? 0,
            mode: session.mode ?? 'headless',
          });
        }

        if (action === 'eval') {
          const expr = String(js ?? '').trim();
          if (!expr) return fail('要执行什么？给 js。');
          const value = await session.evaluate(expr);
          const text = typeof value === 'string' ? value : JSON.stringify(value, null, 1);
          return ok((text ?? '(空)').slice(0, MAX_TEXT), { mode: session.mode ?? 'headless' });
        }

        // shot
        const spot = screenshotPath({ dataDir: config.dataDir, taskId: null, botId });
        const png = await session.screenshot({ fullPage: true });
        fs.mkdirSync(path.dirname(spot.file), { recursive: true });
        fs.writeFileSync(spot.file, png);
        return ok(`已截图：${spot.file}（${Math.round(png.length / 1024)} KB）`, {
          file: spot.file, bytes: png.length, mode: session.mode ?? 'headless',
        });
      }),
    }),
  ];
}

export { listHeadless };
