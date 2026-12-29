/**
 * 浏览器资料目录：纯逻辑测试。
 *   node tests/island-login.mjs
 *
 * ## 守什么
 *
 * 后台浏览器和独立桌面里的浏览器都用一份**空的**资料目录 —— 不读用户正在用的
 * 浏览器资料（那是加密的登录凭据，不该被后台程序复制）。错任何一条都不是小问题：
 *
 *   1. 认不出浏览器（写成完整路径、不带 .exe）→ 没给它单独的资料目录，用的就是用户的；
 *   2. 参数里自己指定资料目录 → 盖掉我们给的，用的还是用户的；
 *   3. 两次打开撞到同一份目录 → 两个进程抢一份资料；
 *   4. 关掉 / 岛收摊以后目录还留着 → 残留越攒越多；
 *   5. 服务端启动时不清残留 → 上次没删的永远躺在数据目录里。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const src = (f) => pathToFileURL(path.join(import.meta.dirname, '..', 'src', f));
const {
  browserKind, browserProfileDir, sanitizeSessionKey, islandBrowserArgs, planBrowserLaunch,
  removeProfileDir, registerIslandProfile, releaseIslandProfiles, purgeBrowserProfiles,
} = await import(src('island-login.js'));

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
  } catch (err) {
    results.push({ name, ok: false, err: err?.message || String(err) });
  }
}

// ---------------------------------------------------------------- 认浏览器
await test('★ 认浏览器：文件名、完整路径、带不带 .exe 都认', () => {
  for (const app of [
    'chrome.exe', 'chrome',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    '/usr/bin/google-chrome',
  ]) {
    assert.equal(browserKind(app), 'chrome', app);
  }
  assert.equal(browserKind('msedge.exe'), 'edge');
  assert.equal(browserKind('C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'), 'edge');
  assert.equal(browserKind('firefox.exe'), 'firefox');
  assert.equal(browserKind('C:\\Program Files\\Mozilla Firefox\\firefox.exe'), 'firefox');
  assert.equal(browserKind('notepad.exe'), null);
  assert.equal(browserKind(''), null);
  assert.equal(browserKind(undefined), null);
});

// ---------------------------------------------------------------- 启动参数
await test('★ 浏览器：参数里带自己的资料目录，落在 island-login 下', () => {
  const r = planBrowserLaunch({ app: 'chrome.exe', args: ['--lang=zh'], dataDir: 'C:\\data', key: 'bot one' });
  assert.equal(r.ok, true);
  assert.ok(r.profileDir.startsWith(path.join('C:\\data', 'island-login')));
  assert.match(path.basename(r.profileDir), /^chrome-bot_one-/);
  assert.ok(r.args.includes(`--user-data-dir=${r.profileDir}`));
  assert.ok(r.args.includes('--profile-directory=Default'));
  assert.ok(r.args.includes('--lang=zh'), '原来的参数要留着');
});

await test('Firefox 用它自己的 -profile 机制', () => {
  const r = planBrowserLaunch({
    app: 'C:/Program Files/Mozilla Firefox/firefox.exe', dataDir: '/data', key: 'k',
  });
  assert.equal(r.ok, true);
  const i = r.args.indexOf('-profile');
  assert.ok(i >= 0, '要带 -profile');
  assert.equal(r.args[i + 1], path.join(r.profileDir, 'Default'));
  assert.ok(!r.args.some((a) => a.startsWith('--user-data-dir')), 'Firefox 不认 --user-data-dir');
});

await test('★ 不是浏览器就原样放行（不硬塞资料目录）', () => {
  const r = planBrowserLaunch({ app: 'notepad.exe', args: ['a.txt'], dataDir: 'C:\\data', key: 'k' });
  assert.equal(r.ok, true);
  assert.equal(r.profileDir, null);
  assert.deepEqual(r.args, ['a.txt']);
});

await test('★ 参数里自己指定资料目录 → 直接拒绝', () => {
  const bad = [
    '--user-data-dir=/tmp/someone/chrome-user-data',
    '--profile-directory=Profile 1',
    '-profile',
    '-P',
  ];
  for (const one of bad) {
    const r = planBrowserLaunch({ app: 'chrome.exe', args: [one], dataDir: 'C:\\data', key: 'k' });
    assert.equal(r.ok, false, one);
    assert.equal(r.code, 'own_profile');
    assert.ok(r.text.includes(one));
  }
  const ff = planBrowserLaunch({ app: 'firefox.exe', args: ['-P', 'default'], dataDir: '/data', key: 'k' });
  assert.equal(ff.ok, false, 'Firefox 的 -P 也要拒');
});

await test('★ 两次打开各拿一份目录（不会撞同一份）', () => {
  const a = browserProfileDir({ dataDir: '/data', app: 'chrome.exe', key: 'k' });
  const b = browserProfileDir({ dataDir: '/data', app: 'chrome.exe', key: 'k' });
  assert.notEqual(a, b);
  assert.equal(path.dirname(a), path.join('/data', 'island-login'));
});

await test('★ 不同 Bot 各一份目录', () => {
  const a = planBrowserLaunch({ app: 'chrome.exe', dataDir: '/data', key: 'bot-a' }).profileDir;
  const b = planBrowserLaunch({ app: 'chrome.exe', dataDir: '/data', key: 'bot-b' }).profileDir;
  assert.notEqual(a, b);
});

await test('没有资料目录时 islandBrowserArgs 原样返回（不硬塞参数）', () => {
  assert.deepEqual(islandBrowserArgs({ app: 'chrome.exe', userDataDir: '' }), []);
});

await test('★ sanitizeSessionKey：只留安全字符、截断 32', () => {
  const cleaned = sanitizeSessionKey(' 前端 Bot/一号 ');
  assert.match(cleaned, /^[A-Za-z0-9_-]+$/, '不能留下空格/斜杠/中文');
  assert.ok(cleaned.includes('Bot'));
  assert.equal(cleaned.length, '前端 Bot/一号'.length, '每个非法字符换一个下划线');
  assert.equal(sanitizeSessionKey('abc-123_XY'), 'abc-123_XY');
  assert.equal(sanitizeSessionKey('中文名字'.repeat(20)).length, 32);
  assert.equal(sanitizeSessionKey(null), '');
  assert.equal(sanitizeSessionKey(undefined), '');
});

// ---------------------------------------------------------------- 删目录 / 岛收摊
await test('★ removeProfileDir：能删就删，不存在的算删掉', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-prof-'));
  try {
    const one = path.join(root, 'chrome-k-1');
    fs.mkdirSync(path.join(one, 'Default'), { recursive: true });
    fs.writeFileSync(path.join(one, 'Default', 'Preferences'), '{}');
    assert.equal(await removeProfileDir(one), true);
    assert.equal(fs.existsSync(one), false);
    assert.equal(await removeProfileDir(one), true, '不存在的目录算删掉（幂等）');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

await test('★ removeProfileDir：一直删不掉时如实报 false（不假装成功）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-prof2-'));
  const realRm = fs.rmSync;
  fs.rmSync = () => { throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); };
  try {
    assert.equal(await removeProfileDir(dir, { attempts: 3, delayMs: 10 }), false);
  } finally {
    fs.rmSync = realRm;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test('★ 岛收摊时它名下的资料目录都删掉', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-prof3-'));
  try {
    const a = path.join(root, 'a');
    const b = path.join(root, 'b');
    fs.mkdirSync(a);
    fs.mkdirSync(b);
    registerIslandProfile('island-x', a);
    registerIslandProfile('island-x', b);
    await releaseIslandProfiles('island-x');
    assert.equal(fs.existsSync(a), false);
    assert.equal(fs.existsSync(b), false);
    // 再调一次是空操作（不报错）
    await releaseIslandProfiles('island-x');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- 启动时清残留
await test('★ 启动时把 island-login 下的残留全清掉（不管新旧）', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-purge-'));
  try {
    const root = path.join(data, 'island-login');
    fs.mkdirSync(path.join(root, 'chrome-old'), { recursive: true });
    fs.mkdirSync(path.join(root, 'edge-new'), { recursive: true });
    fs.writeFileSync(path.join(root, 'chrome-old', 'Cookies'), 'x');
    const r = purgeBrowserProfiles({ dataDir: data });
    assert.equal(r.ok, true);
    assert.equal(r.removed, 2);
    assert.deepEqual(fs.readdirSync(root), []);
    // 没有这个目录时安静返回（housekeeping 不该报错）
    assert.deepEqual(purgeBrowserProfiles({ dataDir: path.join(data, 'nope') }), { ok: true, removed: 0 });
  } finally {
    fs.rmSync(data, { recursive: true, force: true });
  }
});

const failed = results.filter((r) => !r.ok);
for (const r of results) {
  console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : ' —— ' + r.err}`);
}
console.log(`${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
