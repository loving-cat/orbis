/**
 * **无头浏览器**：调研用（规格 `spec-intent-and-habits-v1.md` §1 的"后台"那一档）。
 *
 * ## 它补的是哪一档
 *
 * | 需求 | 之前能用什么 | 结果 |
 * |---|---|---|
 * | 只要 HTML | `web_fetch` | 好，无窗口 |
 * | 要 JS 渲染 **且** 要登录态 | 只有 ego | **窗口弹在用户屏幕上**，而且拿走控制权 |
 *
 * 中间那一档一直缺着，所以 bot 只能选 ego —— 这就是"调研把浏览器弹到前台"的根因。
 * 现在补上：**无头 Chromium + 用户配置快照 + CDP**。无窗口，所以零打扰；
 * 有快照，所以带着登录态。
 *
 * ## 为什么不是"岛 + 窗口消息"
 *
 * 岛里的浏览器有窗口（用户看不见，但仍在合成），而驱动 Chromium 只能靠
 * 窗口消息 —— 对现代网页基本不可靠（实测：只有经典 Win32 控件吃得进消息）。
 * 无头模式下没有任何窗口，一切走 CDP 协议，可靠得多。
 *
 * ## 登录态从哪来
 *
 * 复用 `island-login.js` 的那份快照（Cookies / Login Data / Local State…）。
 * 它是**复制品**：无头浏览器里的登录/退出不会同步回用户正在用的浏览器。
 *
 * ## 生命周期
 *
 * 一个进程一份会话（按 bot 名索引）。空闲 5 分钟自动收，`close()` 显式收。
 * 收的时候**先杀进程再删临时目录**，否则 Windows 上 profile 会被占着删不掉。
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { connectCdp, evaluate, navigate, screenshot } from './cdp-client.js';
import {
  planLoginSnapshot,
  copyLoginSnapshot,
  sanitizeSessionKey,
  inspectAndCleanBrowserLocks,
} from './island-login.js';
import { isSupported as islandSupported, launchOnIsland, closeIsland } from './desktop-island-win.js';

/** 认得出"这个可执行体能当浏览器用"。 */
const BROWSER_APPS = Object.freeze({
  'chrome.exe': 'chrome',
  'msedge.exe': 'edge',
  'google-chrome': 'chrome',
  'chromium': 'chromium',
});

/** 空闲多久自动收（毫秒）。 */
const IDLE_CLOSE_MS = 5 * 60_000;

/** 起进程等多久才算就绪。 */
const READY_TIMEOUT_MS = 20_000;

/** 试图给一个空闲端口（Windows 上 `--remote-debugging-port=0` 也能用，但我们想提前知道端口）。 */
async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

/**
 * 定位浏览器可执行文件。
 *
 * 只认**常见安装位置**，不做 `where`（那会命中一堆同名东西）。
 * 找不到就如实报 —— 让调用方退回 web_fetch，而不是我们猜一个。
 */
export function locateBrowser({
  app = 'chrome.exe',
  env = process.env,
  platform = process.platform,
  home = os.homedir(),
  exists = fs.existsSync,
} = {}) {
  const key = String(app ?? '').toLowerCase();
  if (!BROWSER_APPS[key]) return { ok: false, error: `不认识的浏览器：${app}` };
  if (platform === 'win32') {
    const pf = env['ProgramFiles'] ?? 'C:\\Program Files';
    const pf86 = env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
    const local = env['LOCALAPPDATA'] ?? path.join(os.homedir(), 'AppData', 'Local');
    const candidates = key === 'msedge.exe'
      ? [path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe')]
      : key === 'chrome.exe'
        ? [path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
           path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
           path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe')]
        : [];
    const hit = candidates.find((p) => exists(p));
    return hit ? { ok: true, file: hit } : { ok: false, error: `没找到 ${app}（常见位置都没有）` };
  }
  if (platform === 'darwin') {
    // ★ 同时看 /Applications 和 ~/Applications（免安装解压版 / 用户级安装都在后者）。
    //   顺序按 key 分：Edge 用户优先 Edge，其余优先 Chrome → Chromium → Edge。
    const dirs = ['/Applications', path.join(home, 'Applications')];
    const order = key === 'msedge.exe'
      ? ['Microsoft Edge.app', 'Google Chrome.app', 'Chromium.app']
      : ['Google Chrome.app', 'Chromium.app', 'Microsoft Edge.app'];
    for (const bundle of order) {
      const exe = bundle.replace(/\.app$/, '');
      for (const dir of dirs) {
        const file = path.join(dir, bundle, 'Contents', 'MacOS', exe);
        if (exists(file)) return { ok: true, file };
      }
    }
    return {
      ok: false,
      error: `没找到 ${app}（/Applications 与 ~/Applications 都没有）`,
    };
  }
  const hit = ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge']
    .find((p) => exists(p));
  return hit ? { ok: true, file: hit } : { ok: false, error: '没找到 chrome/chromium/edge' };
}

/**
 * 无头浏览器的启动参数。
 *
 * 逐条都有理由（少一条就多一类"能开但用不了"）：
 *
 * | 参数 | 作用 |
 * |---|---|
 * | `--headless=new` | **不建窗口**（这就是"调研不弹窗"的本体） |
 * | `--remote-debugging-port` | CDP 的大门 |
 * | `--user-data-dir` | 指向登录态**快照**（复制品，不碰用户正在用的那份） |
 * | `--no-first-run` / `--no-default-browser-check` | 否则首次启动会弹"设为默认浏览器"横幅（截图上那条就是） |
 * | `--disable-gpu` | 无头环境里 GPU 合成经常失败（黑图） |
 * | `--window-size` | 无头也有视口尺寸，小视口会让响应式页面渲染成手机版 |
 */
export function headlessArgs({
  port,
  userDataDir,
  width = 1280,
  height = 900,
  /**
   * `headless` = 无窗口；`island` = **在另一张桌面上开真窗口**（用户看不见）。
   *
   * 两种都零打扰，区别在兼容性：无头会被一部分站点识别（Cloudflare 之类），
   * 岛里的是有头真浏览器 —— 只是它的窗口在你看不见的那张桌面上。
   */
  mode = 'headless',
} = {}) {
  const args = [
    ...(mode === 'island' ? [] : ['--headless=new']),
    `--remote-debugging-port=${Number(port) || 0}`,
    `--window-size=${Number(width) || 1280},${Number(height) || 900}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--disable-extensions',
    '--mute-audio',
    '--hide-scrollbars',
    // ★ 关掉崩溃上报（macOS 上最容易踩）：Chrome 会拉起 `chrome_crashpad_handler`
    //   子进程，它**不属于**我们那个 detached 进程组之外世界里的普通子进程 ——
    //   主进程被 SIGTERM/SIGKILL 之后它还会活一会儿，继续往 `--user-data-dir`
    //   里写 `Crashpad/` 下的文件。结果就是：进程都收干净了，临时 profile 还是
    //   删不掉（下一轮关浏览器时偶发报“目录还在”）。这两个开关是官方开关，
    //   直接不启 crashpad，从根上断掉这条“尾写”。
    '--disable-crash-reporter',
    '--disable-breakpad',
  ];
  if (userDataDir) args.push(`--user-data-dir=${userDataDir}`);
  return args;
}

/**
 * 进程是不是**真的退出了**？
 *
 * ★ POSIX 语义陷阱（Linux/macOS CI 上 100% 复现）：
 *   Node 的子进程被**信号**终止（SIGTERM / SIGKILL）时，`exitCode` 永远是 null，
 *   退出信息写在 `signalCode` 里；只有 Windows 的 TerminateProcess 才会给 exitCode = 1。
 *   所以「只看 exitCode !== null」在 Linux/macOS 上永远为假 —— 等多久都等不到，
 *   表现出来就是关不掉、profile 删不掉的假故障。两个字段都要看。
 *
 * @param {{exitCode?:number|null, signalCode?:string|null}|null} proc
 * @returns {boolean}
 */
export function isProcExited(proc) {
  return Boolean(proc && (proc.exitCode !== null || proc.signalCode !== null));
}

/**
 * 杀浏览器的整棵进程树。
 *
 * macOS/Linux 上启动时 `detached: true` 会开一个新进程组，所以可以按
 * `-pid` 整组发信号 —— 只杀父进程会留下一堆渲染进程占着 profile。
 * Windows 没有进程组，用 `taskkill /T /F`。
 */
export function killBrowserProc(proc, platform = process.platform, { force = false } = {}) {
  if (!proc || !proc.pid) return;
  if (platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], {
        windowsHide: true,
      });
    } catch {
      // taskkill 不在 / 进程已退：最后再补一刀
    }
    try {
      proc.kill();
    } catch {
      // 已经退了
    }
    return;
  }
  const signal = force ? 'SIGKILL' : 'SIGTERM';
  try {
    process.kill(-proc.pid, signal);
  } catch {
    // 进程组不存在（没 detached / 已经全退了）
  }
  try {
    proc.kill(signal);
  } catch {
    // 已经退了
  }
}

/**
 * 那个（以 pid 为组长的）**进程组**里还有没有活口。
 *
 * ★ 为什么不能只看父进程：Chrome 主进程退出 ≠ 整棵树的渲染/GPU/crashpad 子进程退出。
 *   macOS/Linux 上它们是同一个进程组的成员，主进程被 SIGTERM 收掉之后，
 *   组里可能还有人在写 `--user-data-dir` —— 那时候删目录就是“文件还被占着”。
 *
 * `kill(-pid, 0)` 是 POSIX 的“只探测不发送”：能发就会抛错。
 * 但 **EPERM 也要当“活着”**：那说明组存在、只是我们没权限给它发信号 ——
 *   把它当“不存在”就会在受限环境里提前删目录，接着第二轮解压就撞锁。
 *
 * @param {number|string} pid 进程组组长 pid（传正数；内部取负）
 * @param {{kill?:Function}} [deps] 单测注入
 * @returns {boolean}
 */
export function isProcessGroupAlive(pid, { kill = process.kill } = {}) {
  const target = Number(pid);
  if (!(target > 0)) return false;
  try {
    kill(-target, 0);
    return true;
  } catch (err) {
    if (err?.code === 'EPERM') return true;
    // ESRCH（组不存在）/ EINVAL 等：当作已清空
    return false;
  }
}

/**
 * 删目录，删不掉就等一会儿再删（进程刚退、内核还占着句柄是常态）。
 *
 * ★ 语义：**正常情况第一次就成功，不多等**（`!fs.existsSync` 立刻返回）；
 *   真占着才进入重试，退完 `attempts` 次说实话“没删掉”（由调用方维持
 *   “占着就下次再删”的原语义，不假装成功）。
 *
 * @param {string} dir
 * @param {{attempts?:number, delayMs?:number}} [opts]
 * @returns {Promise<boolean>} 目录是否已经不存在
 */
export async function removeDirWithRetry(dir, { attempts = 20, delayMs = 100 } = {}) {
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

/** 清掉 profile 目录里的三个 Chromium 单实例锁（不存在就跳过）。 */
function clearProfileLocks(profileDir) {
  if (!profileDir) return;
  for (const name of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
    try {
      fs.rmSync(path.join(profileDir, name), { force: true });
    } catch {
      // 没有 / 被占着都无所谓：下一次启动还会再判一次
    }
  }
}

/** 一个绝不与别人重名的临时 profile 目录（macOS/Linux 上撞锁的根治办法）。 */
function uniqueProfileDir(dataDir, browser, id) {
  const key = sanitizeSessionKey(id) || 's';
  const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  return path.join(dataDir, 'island-login', `${browser}-${key}-${suffix}`);
}

/**
 * 准备一个可用的 profile 目录（无头与岛共用）。
 *
 * 判定顺序：
 *   1. 要共享登录态且能算出快照 → 用快照目录；
 *   2. 快照目录被**活着**的浏览器占着（inspectAndCleanBrowserLocks = in_use），
 *      或者 forceFresh → 换成唯一子目录（ephemeralProfile = true）；
 *   3. 拿不到快照 → os.tmpdir() 下的临时目录（ephemeralProfile = true）。
 *
 * ★ ephemeralProfile 决定关闭时删不删目录：临时目录要删干净，
 *   登录态快照要留着复用（由保留期策略负责）。
 */
export function prepareProfileDir({
  id,
  app = 'chrome.exe',
  shareLogin = true,
  dataDir,
  platform = process.platform,
  forceFresh = false,
  mode = 'headless',
} = {}) {
  const safeId = sanitizeSessionKey(id) || 's';
  let profileDir = null;
  let login = null;
  let ephemeralProfile = true;
  if (shareLogin && dataDir) {
    const plan = planLoginSnapshot({ app, dataDir, sessionKey: id, platform });
    if (plan.ok) {
      let destRoot = forceFresh ? null : plan.destRoot;
      if (destRoot) {
        const locks = inspectAndCleanBrowserLocks(destRoot);
        // 正被活着的浏览器占用 → 绝不能共用，换一份全新的
        if (locks.state === 'in_use') destRoot = null;
      }
      const target = destRoot ?? uniqueProfileDir(dataDir, plan.browser, id);
      const copied = copyLoginSnapshot({
        sourceRoot: plan.sourceRoot,
        destRoot: target,
        entries: plan.entries,
      });
      if (copied.ok) {
        profileDir = target;
        ephemeralProfile = destRoot == null;
        login = {
          browser: plan.browser,
          copied: copied.copied,
          skipped: copied.skipped,
        };
      }
    }
  }
  if (!profileDir) {
    const prefix = mode === 'island' ? 'pi-island-browser' : 'pi-headless';
    profileDir = path.join(
      os.tmpdir(),
      `${prefix}-${safeId}-${Date.now().toString(36)}`,
    );
    fs.mkdirSync(profileDir, { recursive: true });
    ephemeralProfile = true;
  }
  return { profileDir, login, ephemeralProfile };
}

/**
 * 从 `/json/list` 里挑一个可驱动的页面目标。
 *
 * ★ 不能只要 `type === 'page'`：Chrome 用**带登录态的快照 profile** 启动时，
 *   首屏目标的 type 是 `other`（about:blank 的新标签），只认 page 会误报
 *   「浏览器起来了但没有可用的页面目标」。both 都有 webSocketDebuggerUrl，
 *   点进去照样能导航/执行 JS。
 */
function pickPageTarget(list) {
  const all = Array.isArray(list) ? list : [];
  return all.find((t) => t?.type === 'page' && t.webSocketDebuggerUrl)
    ?? all.find((t) => t?.webSocketDebuggerUrl && t?.type === 'other')
    ?? null;
}

/** 进程级会话表：botKey → session */
const sessions = new Map();

/**
 * 单测用：把一条**假会话**直接放进注册表（不真起浏览器）。
 *
 * 只为了能验 `closeHeadless` 的进程组回收顺序 —— 那一段的正确性
 * （父进程已退但组里还有活口时必须补发 SIGKILL）只有在"能构造出这种会话"
 * 时才测得到，而真起一个 Chrome 再让它留下孤儿渲染进程是不可控的。
 */
export function __registerHeadlessSessionForTest(session) {
  if (!session?.key) throw new Error('会话必须带 key');
  sessions.set(String(session.key), session);
  return String(session.key);
}

async function fetchJson(url, { timeout = 1000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 起一个无头浏览器（已存在就复用）。
 *
 * @param {object} p
 * @param {string} p.key 会话键（按 bot 分，避免两个 bot 抢同一个）
 * @param {string} [p.app] `chrome.exe` / `msedge.exe`
 * @param {boolean} [p.shareLogin] 带登录态快照（默认 true）
 * @param {string} p.dataDir 服务器数据目录（快照落这里）
 * @returns {Promise<{ok:true, session:object} | {ok:false, code:string, text:string}>}
 */
export async function openHeadless({
  key,
  app = 'chrome.exe',
  // ★ 三态：true=带登录态、false=干净隔离、undefined=沿用已有会话（不指定）
  shareLogin,
  dataDir,
  platform = process.platform,
  attempt = 0,
  forceFresh = false,
} = {}) {
  const id = String(key ?? '').trim();
  if (!id) return { ok: false, code: 'no_key', text: '需要一个会话键（按 bot 分）' };
  const existing = sessions.get(id);
  if (existing && !existing.closed) {
    // ★ 同一个 key 但 shareLogin 变了（干净登录核验 → 带登录态）：
    //   必须重建 —— 否则拿到的还是上一种模式的 profile。
    // ★ 只有**显式**给了布尔值且与当前会话不一致才重建；undefined = 沿用。
    // 以前默认 true：先开 shareLogin:false 的干净会话，再调 openHeadless({key})
    // 会被误判成「要带登录态」而把好会话杀掉重建。
    if (typeof shareLogin === 'boolean' &&
        Boolean(existing.shareLogin) !== shareLogin) {
      await closeHeadless({ key: id });
    } else {
      existing.lastUsed = Date.now();
      return { ok: true, session: existing, reused: true };
    }
  }

  const found = locateBrowser({ app, platform });
  if (!found.ok) return { ok: false, code: 'no_browser', text: found.error };

  // 真正新建时才定默认：不传 = 带登录态（老行为），显式 false 才走干净环境
  const wantLogin = shareLogin !== false;
  const prepared = prepareProfileDir({
    id,
    app,
    shareLogin: wantLogin,
    dataDir,
    platform,
    forceFresh,
    mode: 'headless',
  });
  const profileDir = prepared.profileDir;
  const login = prepared.login;

  const port = await freePort();
  const args = headlessArgs({ port, userDataDir: profileDir });
  const child = spawn(found.file, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    // ★ macOS/Linux：独立进程组，关闭时按组回收（渲染进程不会变孤儿占着 profile）
    detached: platform !== 'win32',
  });
  let stderr = '';
  child.stderr?.on('data', (d) => {
    stderr = `${stderr}${d}`.slice(-4000);
  });

  const session = {
    key: id,
    app,
    mode: 'headless',
    platform,
    port,
    profileDir,
    login,
    shareLogin: wantLogin,
    ephemeralProfile: Boolean(prepared.ephemeralProfile),
    proc: child,
    cdp: null,
    closed: false,
    lastUsed: Date.now(),
    startedAt: Date.now(),
  };
  sessions.set(id, session);

  // 等 `/json/version` 起来 —— 那是"浏览器真的在听了"的唯一证据。
  const deadline = Date.now() + READY_TIMEOUT_MS;
  let version = null;
  while (Date.now() < deadline) {
    try {
      version = await fetchJson(`http://127.0.0.1:${port}/json/version`);
      break;
    } catch {
      if (isProcExited(child)) break;
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  if (!version) {
    session.closed = true;
    sessions.delete(id);
    killBrowserProc(child, platform, { force: true });
    if (prepared.ephemeralProfile) {
      // 进程刚退、内核可能还占着句柄：重试到删掉为止（正常一次就成）
      await removeDirWithRetry(profileDir);
    } else {
      clearProfileLocks(profileDir);
    }
    // ★ 起不来先重试一次：CI 上见过 Chrome 偶发吐
    //   `Could not parse server address`，换一次端口就好。生产上撞上同样的
    //   偶发，整轮调研会话就废了 —— 重试比报错便宜得多。
    //   ★ 重试换**全新隔离 profile**：上一次的半启动进程可能已经把锁留在原地。
    if (!attempt) {
      return openHeadless({ key, app, shareLogin: wantLogin, dataDir, platform, attempt: 1, forceFresh: true });
    }
    return {
      ok: false,
      code: 'not_ready',
      text: `无头浏览器没起来（${found.file}）
参数：${args.join(' ')}
输出：${stderr.slice(-400) || '端口没响应'}`,
    };
  }

  // 建一个空白页并把 Cdp 会话连到它身上
  // ★ 轮询最多 2s：刚重启/刚起进程时 `/json/list` 还可能是空的（新版 Chrome
  //   又要求 PUT 才能 /json/new），只试一次会偶发 no_target —— 明明浏览器是好的。
  let target = null;
  const targetDeadline = Date.now() + 6000;
  while (!target?.webSocketDebuggerUrl && Date.now() < targetDeadline) {
    try {
      target = await fetchJson(`http://127.0.0.1:${port}/json/new?about:blank`, { timeout: 1500 });
    } catch {
      try {
        const list = await fetchJson(`http://127.0.0.1:${port}/json/list`, { timeout: 1500 });
        target = pickPageTarget(list);
      } catch {
        target = null;
      }
    }
    if (!target?.webSocketDebuggerUrl) {
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  if (!target?.webSocketDebuggerUrl) {
    session.closed = true;
    sessions.delete(id);
    killBrowserProc(child, platform, { force: true });
    if (prepared.ephemeralProfile) {
      // 进程刚退、内核可能还占着句柄：重试到删掉为止（正常一次就成）
      await removeDirWithRetry(profileDir);
    } else {
      clearProfileLocks(profileDir);
    }
    return { ok: false, code: 'no_target', text: '浏览器起来了但没有可用的页面目标' };
  }
  session.page = await connectCdp({ wsUrl: target.webSocketDebuggerUrl });
  session.browserVersion = version['Browser'] ?? '';
  session.navigate = (url, opts) => navigate(session.page, url, opts);
  session.evaluate = (expr, opts) => evaluate(session.page, expr, opts);
  session.screenshot = (opts) => screenshot(session.page, opts);
  return { ok: true, session };
}

/**
 * 统一入口：`mode: 'island'`（默认，另一张桌面里开真窗口）或 `'headless'`（无窗口）。
 *
 * ★ 为什么默认岛而不是无头：**兼容性**。
 *   无头浏览器会被相当一部分站点识别成机器人（Cloudflare、部分登录流程）；
 *   岛里的就是一台普通的 Chromium，只不过窗口在用户看不见的桌面上。
 *   需要更省资源、且站点不检测时，传 `mode: 'headless'`。
 *
 * @param {object} p
 * @param {string} p.key 会话键（按 bot 分）
 * @param {'island'|'headless'} [p.mode]
 * @param {string} [p.app]
 * @param {boolean} [p.shareLogin]
 * @param {string} p.dataDir
 */
export async function openBrowser({ key, mode = 'island', app = 'chrome.exe', shareLogin, dataDir, platform = process.platform } = {}) {
  if (mode === 'headless' || !islandSupported()) {
    return openHeadless({ key, app, shareLogin, dataDir, platform });
  }
  return openIslandBrowser({ key, app, shareLogin, dataDir, platform });
}

/**
 * 在**独立桌面**里开一个有头的 Chromium，然后从服务端用 CDP 驱动它。
 *
 * 链路：岛里 CreateProcess（带 `--remote-debugging-port`）→ 服务端连
 * `127.0.0.1:port` 拿 ws 端点 → 之后所有操作走协议。
 * **CDP 走 TCP，跟桌面无关** —— 这就是"窗口在另一张桌子、控制在服务端"能成立的原因。
 */
async function openIslandBrowser({ key, app, shareLogin, dataDir, platform }) {
  const id = String(key ?? '').trim();
  if (!id) return { ok: false, code: 'no_key', text: '需要一个会话键（按 bot 分）' };
  const existing = sessions.get(id);
  if (existing && !existing.closed) {
    // ★ 只有**显式**给了布尔值且与当前会话不一致才重建；undefined = 沿用。
    // 以前默认 true：先开 shareLogin:false 的干净会话，再调 openHeadless({key})
    // 会被误判成「要带登录态」而把好会话杀掉重建。
    if (typeof shareLogin === 'boolean' &&
        Boolean(existing.shareLogin) !== shareLogin) {
      await closeHeadless({ key: id });
    } else {
      existing.lastUsed = Date.now();
      return { ok: true, session: existing, reused: true };
    }
  }

  const found = locateBrowser({ app, platform });
  if (!found.ok) return { ok: false, code: 'no_browser', text: found.error };

  const wantLogin = shareLogin !== false;
  const prepared = prepareProfileDir({
    id,
    app,
    shareLogin: wantLogin,
    dataDir,
    platform,
    mode: 'island',
  });
  const profileDir = prepared.profileDir;
  const login = prepared.login;

  const port = await freePort();
  const args = headlessArgs({ port, userDataDir: profileDir, mode: 'island' });
  const commandLine = [`"${found.file}"`, ...args.map((a) => (/\s/.test(a) ? `"${a}"` : a))].join(' ');
  const islandName = `browser-${id}`;
  const launched = await launchOnIsland({ name: islandName, commandLine });
  if (!launched.ok) {
    if (prepared.ephemeralProfile) {
      try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch { /* 占着就下次再删 */ }
    }
    return { ok: false, code: 'island_launch_failed', text: `岛上没起来：${launched.text}` };
  }

  const session = {
    key: id,
    mode: 'island',
    app,
    platform,
    port,
    profileDir,
    login,
    shareLogin: wantLogin,
    ephemeralProfile: Boolean(prepared.ephemeralProfile),
    island: islandName,
    pid: launched.pid,
    closed: false,
    lastUsed: Date.now(),
    startedAt: Date.now(),
  };
  sessions.set(id, session);

  const deadline = Date.now() + READY_TIMEOUT_MS;
  let version = null;
  while (Date.now() < deadline) {
    try {
      version = await fetchJson(`http://127.0.0.1:${port}/json/version`);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  if (!version) {
    session.closed = true;
    sessions.delete(id);
    await closeIsland({ name: islandName, pids: launched.pid ? [launched.pid] : [] }).catch(() => {});
    if (prepared.ephemeralProfile) {
      try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch { /* 占着就下次再删 */ }
    }
    return { ok: false, code: 'not_ready', text: '岛上的浏览器起来了但 CDP 端口没响应' };
  }

  let target = null;
  try {
    const list = await fetchJson(`http://127.0.0.1:${port}/json/list`, { timeout: 3000 });
    target = pickPageTarget(list);
  } catch { target = null; }
  if (!target?.webSocketDebuggerUrl) {
    session.closed = true;
    sessions.delete(id);
    await closeIsland({ name: islandName, pids: launched.pid ? [launched.pid] : [] }).catch(() => {});
    if (prepared.ephemeralProfile) {
      try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch { /* 占着就下次再删 */ }
    }
    return { ok: false, code: 'no_target', text: '浏览器起来了但没有可用的页面目标' };
  }
  session.page = await connectCdp({ wsUrl: target.webSocketDebuggerUrl });
  session.browserVersion = version['Browser'] ?? '';
  session.navigate = (url, opts) => navigate(session.page, url, opts);
  session.evaluate = (expr, opts) => evaluate(session.page, expr, opts);
  session.screenshot = (opts) => screenshot(session.page, opts);
  return { ok: true, session };
}

/** 收掉一个无头会话：先杀进程，再删临时 profile（顺序反了 Windows 上删不掉）。 */
export async function closeHeadless({ key } = {}) {
  const id = String(key ?? '').trim();
  const session = sessions.get(id);
  if (!session) return { ok: true, alreadyClosed: true };
  session.closed = true;
  sessions.delete(id);
  try { session.page?.close(); } catch { /* 已经断了 */ }
  const platform = session.platform ?? process.platform;
  if (session.mode === 'island') {
    // 岛上的浏览器：连桌面一起收（进程 + 岛）
    await closeIsland({ name: session.island, pids: session.pid ? [session.pid] : [] }).catch(() => {});
    await new Promise((r) => setTimeout(r, 200));
  } else if (session.proc?.pid) {
    // ★ Windows：taskkill /T /F 杀整棵树（渲染进程是孤儿时 profile 删不掉）。
    // ★ macOS/Linux：detached 起来的是一个**进程组**。只等父进程是不够的 ——
    //   主进程退掉之后，组里的渲染/GPU/crashpad 子进程可能还在写
    //   `--user-data-dir`，那时候删目录就会撞“文件还被占着”，
    //   表现就是关闭后偶发残留临时 profile（CI 上就是那条间歇性红）。
    //   所以判据是「**整组**都没了」：父进程已退 **且** 组里没有活口。
    const groupGone = () => isProcExited(session.proc) && (platform === 'win32' || !isProcessGroupAlive(session.proc.pid));
    const waitGroupGone = async (ms) => {
      const until = Date.now() + ms;
      while (Date.now() < until) {
        if (groupGone()) return true;
        await new Promise((r) => setTimeout(r, 50));
      }
      return groupGone();
    };
    killBrowserProc(session.proc, platform);
    if (platform === 'win32') await waitGroupGone(2500);
    else if (!(await waitGroupGone(800))) {
      // ★ 父进程可能已经退了，只要组里还有活口就得**向整组**补发 SIGKILL：
      //   `proc.kill()` 对已退的父进程是空操作，残留的那个子进程要等 800ms 才被收。
      killBrowserProc(session.proc, platform, { force: true });
      // 补刀之后还要等内核实把它收干净（最多 800ms）再删 profileDir ——
      // 抢在回收前删就是同一个坑换了个壳。
      await waitGroupGone(800);
    }
  }
  // 临时目录（含唯一隔离 profile）删干净；登录态快照留着复用，只清锁文件。
  const profileDir = session.profileDir;
  if (profileDir) {
    if (session.ephemeralProfile || session.login == null) {
      // ★ 删不掉 ≠ 删掉了：进程刚退、内核还占着句柄时 rmSync 会失败（Windows 上
      //   渲染进程是孤儿时更常见）。以前这里把异常一吞就走人，临时 profile 就留在
      //   os.tmpdir() 里越堆越多，CI 上还表现为「关掉了但目录还在」的偶发红。
      const cleared = await removeDirWithRetry(profileDir, platform === 'win32' ? { attempts: 60 } : {});
      if (!cleared) return { ok: false, text: '调研会话已关闭，但临时目录仍被占用' };
    } else {
      clearProfileLocks(profileDir);
    }
  }
  return { ok: true };
}

/** 收掉所有会话（进程退出/测试清理用）。 */
export async function closeAllHeadless() {
  for (const key of [...sessions.keys()]) {
    await closeHeadless({ key });
  }
}

/** 空闲回收（`server-main` 的 housekeeping 调）。 */
export async function sweepHeadless({ now = Date.now(), idleMs = IDLE_CLOSE_MS } = {}) {
  const closed = [];
  for (const [key, session] of [...sessions]) {
    if (now - session.lastUsed < idleMs) continue;
    await closeHeadless({ key });
    closed.push(key);
  }
  return { closed };
}

/** 现有会话（诊断用）。 */
export function listHeadless() {
  return [...sessions.values()].map((s) => ({
    key: s.key, app: s.app, port: s.port, login: s.login,
    idleMs: Date.now() - s.lastUsed, browser: s.browserVersion,
  }));
}

export { BROWSER_APPS };
