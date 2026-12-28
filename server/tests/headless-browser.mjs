/**
 * 无头浏览器：真起一个 Chromium 跑一遍（离线，不联网）。
 *   node tests/headless-browser.mjs
 *
 * ## 为什么这条测试必须真跑
 *
 * `cdp-client.js` 和 `headless-browser.js` 的每一行都在跟外部进程打交道，
 * 纯函数测不出"参数错了启动就失败"、"回包按顺序取会拿到事件"这类问题。
 * 而它们要保证的恰好是**用户屏幕上不该出现窗口** —— 那种错误上线后
 * 表现是"调研又弹我一脸浏览器"，而日志里一切正常。
 *
 * 用 `data:` URL 和 `about:blank` 做验证，不发任何网络请求。
 * 机器上没有 Chrome/Edge 就跳过（明确打印原因，不假装通过）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const src = (f) => pathToFileURL(path.join(import.meta.dirname, '..', 'src', f));
const {
  locateBrowser, headlessArgs, openHeadless, closeHeadless, listHeadless, BROWSER_APPS,
  prepareProfileDir, killBrowserProc, isProcExited,
  isProcessGroupAlive, removeDirWithRetry, sweepHeadless, __registerHeadlessSessionForTest,
  openBrowser,
} = await import(src('headless-browser.js'));

const { sweepIdleIslands } = await import(src('desktop-island-win.js'));

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
  } catch (err) {
    results.push({ name, ok: false, err: err?.message || String(err) });
  }
}

// ---------------------------------------------------------------- 纯参数
await test('启动参数里必须有 --headless（这就是"不弹窗"的本体）', () => {
  const args = headlessArgs({ port: 1234, userDataDir: 'D:/tmp/prof' });
  assert.ok(args.includes('--headless=new'));
  assert.ok(args.includes('--remote-debugging-port=1234'));
  assert.ok(args.includes('--user-data-dir=D:/tmp/prof'));
  // 首次启动的"设为默认浏览器"横幅会让截图里多一条广告
  assert.ok(args.includes('--no-first-run'));
  assert.ok(args.includes('--no-default-browser-check'));
  // 无头里 GPU 合成经常出黑图
  assert.ok(args.includes('--disable-gpu'));
});

await test('★ 岛模式**不加** --headless（要真窗口，只是开在另一张桌面上）', () => {
  const island = headlessArgs({ port: 1, mode: 'island' });
  assert.ok(!island.some((a) => a.startsWith('--headless')), '岛模式要真窗口：无头会被站点识别成机器人');
  assert.ok(island.includes('--remote-debugging-port=1'), '驱动靠 CDP，端口必须有');
  const headless = headlessArgs({ port: 1, mode: 'headless' });
  assert.ok(headless.includes('--headless=new'));
});

await test('没有 profile 目录时不写 --user-data-dir（用浏览器自己的默认）', () => {
  const args = headlessArgs({ port: 1 });
  assert.ok(!args.some((a) => a.startsWith('--user-data-dir=')));
});

await test('只认能当浏览器的可执行体', () => {
  assert.deepEqual(Object.keys(BROWSER_APPS).sort(), ['chrome.exe', 'chromium', 'google-chrome', 'msedge.exe']);
  assert.equal(locateBrowser({ app: 'notepad.exe' }).ok, false);
});

await test('找不到浏览器时如实报错（不猜路径）', () => {
  const r = locateBrowser({ app: 'chrome.exe', platform: 'win32', exists: () => false });
  assert.equal(r.ok, false);
  assert.match(r.error, /没找到/);
});

// ---------------------------------------------------------------- 平台 / 进程（纯逻辑）
await test('★ darwin：认 ~/Applications，Chromium 回退；Edge 优先 Edge', () => {
  const existsWith = (set) =>
    (p) => set.some((s) => p.replace(/\\/g, '/').endsWith(s));
  const chromiumOnly = locateBrowser({
    app: 'chrome.exe',
    platform: 'darwin',
    home: '/Users/example',
    exists: existsWith(['/Users/example/Applications/Chromium.app/Contents/MacOS/Chromium']),
  });
  assert.equal(chromiumOnly.ok, true);
  assert.match(chromiumOnly.file, /Chromium[.]app/);

  const both = (key) => locateBrowser({
    app: key,
    platform: 'darwin',
    home: '/Users/example',
    exists: existsWith([
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    ]),
  });
  assert.match(both('chrome.exe').file, /Google Chrome[.]app/);
  assert.match(both('msedge.exe').file, /Microsoft Edge[.]app/);
});

await test('★ prepareProfileDir：不共享登录态 → 临时目录 + ephemeral', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-prep-'));
  try {
    const r = prepareProfileDir({
      id: 'bot one',
      shareLogin: false,
      dataDir: dir,
      platform: 'linux',
    });
    assert.equal(r.login, null);
    assert.equal(r.ephemeralProfile, true);
    assert.match(path.basename(r.profileDir), /^pi-headless-bot_one-/);
    assert.equal(fs.existsSync(r.profileDir), true);
    // 没来得及删的由登录快照的保留期清掉，所以要放在它管的目录里
    assert.equal(path.dirname(r.profileDir), path.join(dir, 'island-login'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test('★ killBrowserProc：macOS/Linux 先整组 SIGTERM，再 SIGKILL', () => {
  const calls = [];
  const proc = { pid: 4242, kill: (sig) => calls.push(`proc:${sig}`) };
  const original = process.kill;
  process.kill = (pid, sig) => {
    calls.push(`group:${pid}:${sig}`);
    return true;
  };
  try {
    killBrowserProc(proc, 'linux');
    killBrowserProc(proc, 'linux', { force: true });
  } finally {
    process.kill = original;
  }
  assert.deepEqual(calls, [
    'group:-4242:SIGTERM',
    'proc:SIGTERM',
    'group:-4242:SIGKILL',
    'proc:SIGKILL',
  ]);
});

await test('★ killBrowserProc：Windows 走 taskkill，不走进程组', () => {
  const calls = [];
  const proc = { pid: 77, kill: () => calls.push('proc:kill') };
  const original = process.kill;
  process.kill = (pid, sig) => {
    calls.push(`group:${pid}:${sig}`);
    return true;
  };
  try {
    killBrowserProc(proc, 'win32');
  } finally {
    process.kill = original;
  }
  assert.deepEqual(calls, ['proc:kill'], 'Windows 不用进程组（没有这概念）');
});

await test('★ isProcExited：POSIX 上被信号杀掉（signalCode）也算退出', () => {
  // 真机事故：Linux/macOS CI 上「关不掉、profile 删不掉」，等多久都等不到 exitCode ——
  // 因为被信号终止时 Node 只写 signalCode，exitCode 永远是 null。
  assert.equal(isProcExited({ exitCode: 0, signalCode: null }), true, '正常退出');
  assert.equal(isProcExited({ exitCode: null, signalCode: 'SIGTERM' }), true, 'SIGTERM 也是退出');
  assert.equal(isProcExited({ exitCode: null, signalCode: 'SIGKILL' }), true, 'SIGKILL 也是退出');
  assert.equal(isProcExited({ exitCode: null, signalCode: null }), false, '还活着');
  assert.equal(isProcExited(null), false, '没有进程对象');
});

await test('★ 启动参数关掉崩溃上报（crashpad 会在主进程退出后继续写 profile）', () => {
  const args = headlessArgs({ port: 1234, userDataDir: '/tmp/prof' });
  assert.ok(args.includes('--disable-crash-reporter'), '不关掉的话 crashpad 会拉起常驻 handler');
  assert.ok(args.includes('--disable-breakpad'), 'breakpad 同理（老开关，两个都要）');
  // 两个模式都要带：岛模式也是同一个 one-profile-one-process 设计
  const island = headlessArgs({ port: 1, userDataDir: '/tmp/prof', mode: 'island' });
  assert.ok(island.includes('--disable-crash-reporter'));
  assert.ok(island.includes('--disable-breakpad'));
});

await test('★ isProcessGroupAlive：EPERM 也算活着，ESRCH / 非法 pid 算清空', () => {
  const thrower = (code) => () => {
    const err = new Error(code);
    err.code = code;
    throw err;
  };
  let probed = [];
  const okKill = (...args) => { probed.push(args); return true; };

  assert.equal(isProcessGroupAlive(4242, { kill: okKill }), true, '探测不抛错 → 组里有活口');
  assert.deepEqual(probed[0], [-4242, 0], '必须探测**整组**（-pid）且信号为 0（只探测不发）');
  // ★ EPERM：组存在，只是没权限发信号 —— 当“不存在”就会提前删目录
  assert.equal(isProcessGroupAlive(4242, { kill: thrower('EPERM') }), true);
  assert.equal(isProcessGroupAlive(4242, { kill: thrower('ESRCH') }), false);
  assert.equal(isProcessGroupAlive(4242, { kill: thrower('EINVAL') }), false, '其它错误也当已清空');
  for (const bad of [0, -7, 'abc', null, undefined, NaN]) {
    assert.equal(isProcessGroupAlive(bad, { kill: okKill }), false, `非法 pid ${String(bad)} 不许探测`);
  }
});

await test('★ POSIX 关闭：父进程已退但进程组还有活口 → 必须补发 SIGKILL 并等整组清空再删目录', async () => {
  // 真机：chrome 主进程收到 SIGTERM 就退了，但渲染 / GPU 子进程还在组里写
  // `--user-data-dir`。旧代码只等父进程就删目录 → 偶发残留临时 profile。
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-reap-'));
  fs.writeFileSync(path.join(dir, 'SingletonLock'), 'x');
  const calls = [];
  let groupAlive = true;
  const originalKill = process.kill;
  process.kill = (pid, sig) => {
    calls.push(`${pid}:${sig}`);
    if (pid === -5150 && sig === 0) {
      if (groupAlive) return true;
      const err = new Error('ESRCH');
      err.code = 'ESRCH';
      throw err;
    }
    if (pid === -5150 && sig === 'SIGKILL') groupAlive = false;
    return true;
  };
  const key = __registerHeadlessSessionForTest({
    key: 'reap-test',
    mode: 'headless',
    app: 'chrome.exe',
    platform: 'linux',
    // 父进程**已经退了**（exitCode + signalCode 都有）：只有进程组还活着
    proc: { pid: 5150, exitCode: 0, signalCode: 'SIGTERM', kill: (sig) => calls.push(`proc:${sig}`) },
    profileDir: dir,
    ephemeralProfile: true,
    login: null,
    page: null,
    closed: false,
    lastUsed: Date.now(),
  });
  const startedAt = Date.now();
  try {
    const r = await closeHeadless({ key });
    assert.equal(r.ok, true);
  } finally {
    process.kill = originalKill;
  }
  const elapsed = Date.now() - startedAt;

  assert.equal(groupAlive, false, '残活的进程组必须被清掉（否则 profile 删不掉）');
  assert.ok(calls.includes('-5150:SIGTERM'), '先给整组发 SIGTERM');
  assert.ok(calls.includes('-5150:SIGKILL'), '★ 父进程已退但组还活着 → 必须向 -pid 补发 SIGKILL');
  assert.ok(
    calls.indexOf('-5150:SIGTERM') < calls.indexOf('-5150:SIGKILL'),
    '顺序：先温和后强硬',
  );
  assert.ok(elapsed >= 700, `必须真的等过进程组（实测 ${elapsed}ms），而不是父进程一退就删`);
  assert.equal(fs.existsSync(dir), false, '整组清空之后临时 profile 必须删掉');
  assert.equal(listHeadless().some((s) => s.key === 'reap-test'), false, '会话要出注册表');
});

await test('★ removeDirWithRetry：能删就第一次就退（不多等），删不掉才重试', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-rm-'));
  fs.writeFileSync(path.join(dir, 'a.txt'), 'x');
  const startedAt = Date.now();
  assert.equal(await removeDirWithRetry(dir), true);
  assert.ok(Date.now() - startedAt < 200, '正常目录必须一次删掉、不额外等待');
  assert.equal(fs.existsSync(dir), false);
  // 已经不存在：再调一次也必须是 true（幂等）
  assert.equal(await removeDirWithRetry(dir), true, '不存在的目录算删掉了');
  // 一直删不掉的场景：耗尽 attempts 后返回 false（不假装成功）
  const stubborn = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-rm2-'));
  const realRm = fs.rmSync;
  fs.rmSync = () => { throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); };
  try {
    assert.equal(await removeDirWithRetry(stubborn, { attempts: 3, delayMs: 10 }), false);
  } finally {
    fs.rmSync = realRm;
    fs.rmSync(stubborn, { recursive: true, force: true });
  }
});

await test('Windows 会话关闭时等待较慢的文件锁释放，永久失败不能报告已清理', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-close-'));
  const original = fs.rmSync;
  const delay = globalThis.setTimeout;
  let locks = 22;
  try {
    // 只模拟本用例的临时目录与重试间隔，不启动浏览器。
    fs.rmSync = (file, options) => {
      if (file === dir && locks-- > 0) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      return original(file, options);
    };
    globalThis.setTimeout = (callback) => queueMicrotask(callback);
    const close = () => closeHeadless({key: __registerHeadlessSessionForTest({
      key:'slow-unlock',mode:'headless',platform:'win32',profileDir:dir,ephemeralProfile:true,
    })});
    assert.equal((await close()).ok,true);
    assert.equal(fs.existsSync(dir),false,'文件锁稍后释放仍应清理临时目录');
    fs.mkdirSync(dir);
    locks = Infinity;
    assert.equal((await close()).ok,false,'持续占用不能被报告为已清理');
    assert.equal(fs.existsSync(dir),true);
  } finally {
    globalThis.setTimeout = delay;
    fs.rmSync = original;
    if (fs.existsSync(dir)) fs.rmdirSync(dir);
  }
});

await test('★ 空闲回收只收闲着的，刚用过的留着', async () => {
  const now = Date.now();
  for (const [key, idle] of [['sweep-idle', 6 * 60_000], ['sweep-used', 60_000]]) {
    __registerHeadlessSessionForTest({ key, mode: 'headless', lastUsed: now - idle });
  }
  try {
    assert.deepEqual((await sweepHeadless({ now })).closed, ['sweep-idle']);
    assert.deepEqual(listHeadless().map((s) => s.key), ['sweep-used']);
  } finally {
    await closeHeadless({ key: 'sweep-used' });
  }
});

// ---------------------------------------------------------------- 真机
const probe = locateBrowser({ app: 'chrome.exe' });
if (!probe.ok) {
  console.log(`- 跳过真机部分：${probe.error}`);
  const failedSkipped = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : ' —— ' + r.err}`);
  console.log(`${results.length - failedSkipped.length}/${results.length} 通过（真机部分已跳过）`);
  process.exit(failedSkipped.length ? 1 : 0);
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-headless-'));
const KEY = `test-${Math.random().toString(36).slice(2, 7)}`;

try {
  await test('★ 真的起得来：拿到 CDP 版本号（说明无头进程在听）', async () => {
    const r = await openHeadless({ key: KEY, app: 'chrome.exe', shareLogin: false, dataDir: root });
    assert.equal(r.ok, true, r.text);
    assert.match(r.session.browserVersion, /Chrome|Edg/i);
  });

  await test('★ 能执行 JS（真浏览器，不是 HTTP 抓页面）', async () => {
    const r = await openHeadless({ key: KEY, shareLogin: false, dataDir: root });
    const v = await r.session.evaluate('1 + 1');
    assert.equal(v, 2);
    const asyncValue = await r.session.evaluate('(async () => { await new Promise(r => setTimeout(r, 50)); return "ok"; })()');
    assert.equal(asyncValue, 'ok', '页面里的异步也要能等到');
  });

  await test('打开 data: URL 并读到内容（不联网）', async () => {
    const r = await openHeadless({ key: KEY, shareLogin: false, dataDir: root });
    await r.session.navigate('data:text/html,<title>pi-probe</title><h1 id=x>hello</h1>');
    // ★ 回归锁：navigate 返回时文档必须已解析完，否则调用方紧接着读 DOM 会拿到 null
    assert.equal(await r.session.evaluate('document.readyState'), 'complete');
    const got = await r.session.evaluate('document.getElementById("x").textContent');
    assert.equal(got, 'hello');
    const title = await r.session.evaluate('document.title');
    assert.equal(title, 'pi-probe');
  });

  await test('★ 截图拿得到真内容（不是黑图）', async () => {
    const r = await openHeadless({ key: KEY, shareLogin: false, dataDir: root });
    await r.session.navigate('data:text/html,<body style="background:#fff"><h1 style="color:#000">X</h1></body>');
    const png = await r.session.screenshot({ fullPage: true });
    assert.ok(png.length > 1000, `PNG 太小：${png.length}`);
    assert.equal(png[0], 0x89, 'PNG 魔数');
  });

  await test('★ 页面里报错要如实抛出（不能静默返回 null）', async () => {
    const r = await openHeadless({ key: KEY, shareLogin: false, dataDir: root });
    await assert.rejects(() => r.session.evaluate('throw new Error("boom-in-page")'), /boom-in-page/);
  });

  await test('同一个 key 复用同一个会话（不重复起进程）', async () => {
    const a = await openHeadless({ key: KEY, shareLogin: false, dataDir: root });
    const b = await openHeadless({ key: KEY, shareLogin: false, dataDir: root });
    assert.equal(b.reused, true);
    assert.equal(a.session.port, b.session.port);
  });

  await test('会话表里看得到它（诊断用）', async () => {
    const list = listHeadless();
    assert.ok(list.some((s) => s.key === KEY));
  });

  await test('收得干净：会话没了，进程退掉', async () => {
    const before = (await openHeadless({ key: KEY, shareLogin: false, dataDir: root })).session;
    await closeHeadless({ key: KEY });
    assert.ok(!listHeadless().some((s) => s.key === KEY));
    // 给进程一点时间退出（Windows 上 TerminateProcess 到 exit 事件有延迟）
    for (let i = 0; i < 20 && !isProcExited(before.proc); i += 1) {
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.equal(isProcExited(before.proc), true, '进程应该已经退出');
  });

  await test('没有登录态需求时用的是临时 profile（收摊时删掉）', async () => {
    const r = await openHeadless({ key: `${KEY}-tmp`, shareLogin: false, dataDir: root });
    assert.equal(r.ok, true, r.text);
    const dir = r.session.profileDir;
    await closeHeadless({ key: `${KEY}-tmp` });
    await new Promise((res) => setTimeout(res, 500));
    assert.equal(fs.existsSync(dir), false, '临时 profile 应该删掉');
  });
  await test('★ 岛模式：窗口在另一张桌面上，CDP 照样能驱动', async () => {
    // 岛要"真交互桌面"：非 Windows 会合理退回无头，CI（session 0）也没有桌面。
    // 这两种情况明确跳过 —— 不假装通过，也不假装失败。
    if (process.platform !== 'win32' || process.env.CI) {
      console.log(`  （跳过岛模式：platform=${process.platform}${process.env.CI ? ' / CI 无交互桌面' : ''}）`);
      return;
    }
    const r = await openBrowser({ key: `${KEY}-island`, mode: 'island', shareLogin: false, dataDir: root });
    if (!r.ok) {
      console.log(`  （跳过岛模式：${r.text}）`);
      return;
    }
    assert.equal(r.session.mode, 'island');
    assert.ok(r.session.island, '要记录岛名，收摊时连桌面一起收');
    await r.session.navigate('data:text/html,<title>island-probe</title><h1>hi</h1>');
    assert.equal(await r.session.evaluate('document.title'), 'island-probe');
    const png = await r.session.screenshot({ fullPage: true });
    assert.ok(png.length > 1000);

    // 操作走 CDP，岛自己不知道：再用一次就要重新算空闲，不能把正在用的浏览器收掉
    await new Promise((res) => setTimeout(res, 1200));
    const again = await openBrowser({ key: `${KEY}-island`, mode: 'island', dataDir: root });
    assert.equal(again.reused, true);
    assert.deepEqual((await sweepIdleIslands({ idleMs: 1000 })).closed, []);
    assert.equal(await r.session.evaluate('1 + 1'), 2);

    assert.deepEqual((await sweepHeadless({ idleMs: 0 })).closed.filter((key) => key.endsWith('-island')), [`${KEY}-island`]);
    assert.throws(() => process.kill(r.session.pid, 0), { code: 'ESRCH' }, '浏览器要真的退掉');
    assert.equal(fs.existsSync(r.session.profileDir), false, '临时 profile 要删掉');
  });
  await test('★ ephemeralProfile / shareLogin 写进会话记录', async () => {
    const r = await openHeadless({ key: `${KEY}-meta`, shareLogin: false, dataDir: root });
    assert.equal(r.ok, true, r.text);
    assert.equal(r.session.shareLogin, false);
    assert.equal(r.session.ephemeralProfile, true);
    await closeHeadless({ key: `${KEY}-meta` });
  });

  await test('★ 同一个 key 切换 shareLogin：必须重建会话', async () => {
    const a = await openHeadless({ key: `${KEY}-switch`, shareLogin: false, dataDir: root });
    assert.equal(a.ok, true, a.text);
    const b = await openHeadless({ key: `${KEY}-switch`, shareLogin: true, dataDir: root });
    assert.equal(b.ok, true, b.text);
    assert.ok(!b.reused, 'shareLogin 变了就必须重建');
    assert.notEqual(b.session, a.session);
    assert.equal(b.session.shareLogin, true);
    await closeHeadless({ key: `${KEY}-switch` });
  });

  await test('★ 两个不同 key 并行：profile 不打架，关闭后都干净退出', async () => {
    const one = await openHeadless({ key: `${KEY}-par-a`, shareLogin: false, dataDir: root });
    const two = await openHeadless({ key: `${KEY}-par-b`, shareLogin: false, dataDir: root });
    assert.equal(one.ok, true, one.text);
    assert.equal(two.ok, true, two.text);
    assert.notEqual(one.session.profileDir, two.session.profileDir, 'profile 必须各自一份');
    assert.notEqual(one.session.port, two.session.port, '端口必须不同');
    assert.equal(await two.session.evaluate('1 + 2'), 3);
    const procOne = one.session.proc;
    const procTwo = two.session.proc;
    await closeHeadless({ key: `${KEY}-par-a` });
    await closeHeadless({ key: `${KEY}-par-b` });
    for (let i = 0; i < 25 && (!isProcExited(procOne) || !isProcExited(procTwo)); i += 1) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(isProcExited(procOne), true, '第一个进程要退出');
    assert.equal(isProcExited(procTwo), true, '第二个进程要退出');
    assert.equal(fs.existsSync(one.session.profileDir), false, '临时 profile 要删干净');
    assert.equal(fs.existsSync(two.session.profileDir), false, '临时 profile 要删干净');
  });

  await test('★ 不传 shareLogin 时复用已有会话（不误杀干净会话）', async () => {
    const key = `${KEY}-omit`;
    const a = await openHeadless({ key, shareLogin: false, dataDir: root });
    assert.equal(a.ok, true, a.text);
    const b = await openHeadless({ key, dataDir: root });
    assert.equal(b.ok, true, b.text);
    assert.equal(b.reused, true, '不传 shareLogin = 沿用，不能重建');
    assert.equal(b.session, a.session);
    assert.equal(b.session.shareLogin, false, '保持原来的干净环境');
    await closeHeadless({ key });
  });

} finally {
  await closeHeadless({ key: `${KEY}-island` }).catch(() => {});
  await closeHeadless({ key: KEY }).catch(() => {});
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 占着就留着 */ }
}

const failed = results.filter((r) => !r.ok);
for (const r of results) {
  console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : ' —— ' + r.err}`);
}
console.log(`${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
