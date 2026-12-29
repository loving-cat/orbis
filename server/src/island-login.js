/**
 * 浏览器资料目录：后台浏览器和独立桌面里的浏览器共用同一套规则，
 * 每次打开都用一份全新的空目录，关掉就删，不读用户正在用的浏览器资料。
 *
 * ## 为什么不共享登录态
 *
 * 用户浏览器里的登录文件是加密的、属于用户本人的凭据，后台程序不该悄悄复制一份。
 * 要登录的网页用 `ego_browser`（用户眼前那只浏览器，用户登录过的站点它也有）。
 *
 * ## 目录落在哪
 *
 * `<dataDir>/island-login/<browser>-<会话键>-<后缀>`：会话键按 Bot 分，
 * 后缀保证同一秒开两个也不重名。服务端启动时把上次没来得及删的残留全部清掉。
 */
import fs from 'node:fs';
import path from 'node:path';

/** 认浏览器：只看文件名，完整路径、带不带 `.exe` 都认。 */
export function browserKind(app) {
  const base = String(app ?? '').toLowerCase().replace(/\\/g, '/').split('/').pop().replace(/\.exe$/, '');
  if (base === 'chrome' || base === 'google-chrome') return 'chrome';
  if (base === 'msedge' || base === 'microsoft-edge') return 'edge';
  if (base === 'chromium' || base === 'chromium-browser') return 'chromium';
  if (base === 'firefox') return 'firefox';
  return null;
}

/**
 * 会话键清洗：只留 `[A-Za-z0-9_-]`，最长 32 字符。
 *
 * 键来自 Bot 名字，可能带空格/中文/斜杠 —— 不洗直接拼进路径会造出奇怪的目录，甚至越界。
 *
 * @param {unknown} key
 * @returns {string}
 */
export function sanitizeSessionKey(key) {
  return String(key ?? '')
    .trim()
    .replace(/[^A-Za-z0-9_-]/g, '_')
    .slice(0, 32);
}

/** 一份全新的资料目录（还没建）：会话键不同、时间不同，就不会撞到同一份。 */
export function browserProfileDir({ dataDir, app, key, fallback = 'browser' } = {}) {
  const kind = browserKind(app) ?? fallback;
  const safe = sanitizeSessionKey(key) || 's';
  const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  return path.join(String(dataDir ?? ''), 'island-login', `${kind}-${safe}-${suffix}`);
}

/** 自己指定资料目录的参数：会盖掉我们给的那份，一律拒绝。 */
const PROFILE_ARGS = [/^--user-data-dir(=|$)/i, /^--profile-directory(=|$)/i, /^-profile(=|$)/i, /^-P$/];

/**
 * 浏览器在独立桌面里启动时该带的参数。
 *
 * `--user-data-dir` 指给我们那一份空目录，`--no-first-run` 跳过引导页，
 * `--profile-directory` 指明用 Default，不然本机浏览器有好几个用户时会停在「选择用户」窗口。
 * 注意：**不加** `--headless` —— 我们要的是"有窗口、能截图"，无头模式那是另一条路。
 */
export function islandBrowserArgs({ app, userDataDir, extra = [] } = {}) {
  const rest = Array.isArray(extra) ? extra : [];
  if (!userDataDir) return [...rest];
  // Firefox 用它自己的 profile 机制；这里只对 Chromium 系生效
  if (browserKind(app) === 'firefox') {
    return [...rest, '-profile', path.join(userDataDir, 'Default')];
  }
  return [
    `--user-data-dir=${userDataDir}`,
    '--profile-directory=Default',
    '--no-first-run',
    '--no-default-browser-check',
    ...rest,
  ];
}

/**
 * 算一次浏览器启动：不是浏览器就原样放行；是浏览器就换成自己的空资料目录。
 *
 * 纯函数：只算路径和参数，不建目录。参数里自己带资料目录开关的直接拒绝 ——
 * 不然会盖掉我们给的那份，用的就是用户正在用的资料。
 *
 * @returns {{ok:true, args:string[], profileDir:string|null} | {ok:false, code:string, text:string}}
 */
export function planBrowserLaunch({ app, args = [], dataDir, key } = {}) {
  const extra = Array.isArray(args) ? args : [];
  if (!browserKind(app)) return { ok: true, args: [...extra], profileDir: null };
  const own = extra.find((a) => PROFILE_ARGS.some((re) => re.test(String(a))));
  if (own) {
    return {
      ok: false,
      code: 'own_profile',
      text: `浏览器不许自己指定资料目录（${own}）—— 后台浏览器每次都用一份单独的空目录。`,
    };
  }
  const profileDir = browserProfileDir({ dataDir, app, key });
  return { ok: true, args: islandBrowserArgs({ app, userDataDir: profileDir, extra }), profileDir };
}

/**
 * 删一份资料目录；删不掉就等一会儿再删（浏览器刚退时句柄可能还占着）。
 *
 * ★ 语义：**正常情况第一次就成功，不多等**（目录不在了立刻返回）；
 *   真占着才进入重试，退完 `attempts` 次说实话"没删掉"，不假装成功。
 *
 * @param {string} dir
 * @param {{attempts?:number, delayMs?:number}} [opts]
 * @returns {Promise<boolean>} 目录是否已经不存在
 */
export async function removeProfileDir(dir, { attempts = 20, delayMs = 100 } = {}) {
  const target = String(dir ?? '').trim();
  if (!target) return true;
  const limit = Math.max(1, Math.floor(Number(attempts) || 1));
  const wait = Math.max(0, Number(delayMs) || 0);
  for (let i = 0; i < limit; i += 1) {
    try {
      fs.rmSync(target, { recursive: true, force: true });
    } catch {
      // 还被占着：下面看 existsSync 决定要不要再等一轮
    }
    if (!fs.existsSync(target)) return true;
    // 最后一轮不用再等（等了也不会再试）
    if (i < limit - 1 && wait > 0) await new Promise((r) => setTimeout(r, wait));
  }
  return !fs.existsSync(target);
}

/** 独立桌面里开的浏览器：岛收摊时按岛名把它们名下的资料目录删掉。 */
const islandProfiles = new Map();

/** 记一份要跟着岛一起删的资料目录（岛名 + 目录）。 */
export function registerIslandProfile(name, dir) {
  const key = String(name ?? '').trim();
  if (!key || !dir) return;
  const list = islandProfiles.get(key) ?? [];
  list.push(String(dir));
  islandProfiles.set(key, list);
}

/** 岛收摊时调：把它名下的资料目录都删掉（删不掉就多等几轮）。 */
export async function releaseIslandProfiles(name, opts) {
  const key = String(name ?? '').trim();
  const list = islandProfiles.get(key) ?? [];
  islandProfiles.delete(key);
  for (const dir of list) await removeProfileDir(dir, opts);
}

/**
 * 服务端占到端口后调一次，清掉上次留下的资料目录。
 *
 * 那时自己还没开过浏览器，也没有别的服务在用，全删；运行期间不许调 ——
 * 会把正在用的那份删掉。
 */
export function purgeBrowserProfiles({ dataDir, fsImpl = fs } = {}) {
  const root = path.join(String(dataDir ?? ''), 'island-login');
  let removed = 0;
  try {
    if (!fsImpl.existsSync(root)) return { ok: true, removed: 0 };
    for (const name of fsImpl.readdirSync(root)) {
      try {
        fsImpl.rmSync(path.join(root, name), { recursive: true, force: true });
        removed += 1;
      } catch { /* 单个目录失败就跳过 */ }
    }
  } catch {
    return { ok: false, removed };
  }
  return { ok: true, removed };
}
