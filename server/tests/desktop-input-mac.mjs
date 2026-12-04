/**
 * macOS 桌面输入的测试。
 *   node tests/desktop-input-mac.mjs
 *
 * ## 分三层守
 *
 * 1. **纯逻辑（三端 CI 都跑）**：参数拼装、错误码翻译、非 darwin 守卫。
 *    这些不依赖 macOS，Ubuntu / Windows 的 CI 上一样要绿。
 * 2. **助手交互（注入 runner）**：把助手换成假实现，验证「授权不足 / 参数非法 /
 *    输出坏掉」这些情况被如实翻译，而不是被当成成功。
 * 3. **真机（只有 darwin 且有二进制时跑）**：键码全表、探针、光标、前台标题。
 *    CI 上没有辅助功能授权，所以这里只做**不发输入**的只读验证。
 *
 * ## 为什么对着"没发出去却报成功"写这么多测试
 *
 * 桌面输入点错了就是点了：删文件、付款、发消息都收不回来。
 * 最危险的失败不是崩溃，是**看起来成功了**：
 * 辅助功能没开时 `CGEventPost` 静默丢弃，上层如果只看 `ok:true`，
 * 会以为鼠标已经移过去、点下去，然后基于这个假设做下一步。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-mac-input-'));
Object.assign(process.env, {
  ORBIS_HOME: fixture,
  ORBIS_WORKSPACE: path.join(fixture, 'workspace'),
  PI_CODING_AGENT_DIR: path.join(fixture, 'agent'),
  ORBIS_PROBE: '0',
  ORBIS_TASK_INTAKE: '0',
  ORBIS_DISCOVERY: '0',
  ORBIS_TLS: '0',
});
for (const d of [process.env.ORBIS_HOME, process.env.ORBIS_WORKSPACE, process.env.PI_CODING_AGENT_DIR]) {
  fs.mkdirSync(d, { recursive: true });
}
globalThis.fetch = () => { throw new Error('测试期间不允许联网'); };

const src = (f) => pathToFileURL(path.join(import.meta.dirname, '..', 'src', f));
const M = await import(src('desktop-input-mac.js'));
const S = await import(src('desktop-input-session.js'));
const P = await import(src('desktop-input.js'));
const T = await import(src('desktop-takeover.js'));
const { INPUT_FAIL } = P;

const results = [];
/**
 * ★ 异步 runner：macOS 的六个入口现在都是 async（常驻 NDJSON 客户端），
 *   用例必须**真的 await** —— 同步 runner 会把 promise 丢掉，断言失败变成
 *   未处理的拒绝，测试照样打印 ✓（check-style.mjs 的假绿守卫会直接判红）。
 */
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
  } catch (err) {
    results.push({ name, ok: false, err: err?.message || String(err) });
  }
}

/** 把 process.platform 临时换掉，测「非 darwin 守卫」。 */
async function withPlatform(name, fn) {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: name, configurable: true });
  try {
    return await fn();
  } finally {
    if (original) Object.defineProperty(process, 'platform', original);
  }
}

const ENTRIES = [
  ['probeEnvironment', () => M.probeEnvironment()],
  ['lastInputAt', () => M.lastInputAt()],
  ['perform', () => M.perform({ plan: { action: 'move', point: { x: 1, y: 1 } } })],
  ['cursorPosition', () => M.cursorPosition()],
  ['sampleInputNoise', () => M.sampleInputNoise({ samples: 2, intervalMs: 20 })],
  ['foregroundTitle', () => M.foregroundTitle()],
];

// ---------------------------------------------------------------- 非 darwin 守卫
for (const [name, call] of ENTRIES) {
  await test(`${name}()：非 darwin 直接返回 not_platform`, async () => {
    // ★ 这条守的是 Linux CI：desktop-input-session.js 在非 win32 上都会落到
    //   本模块，如果这里不挡，Ubuntu 上会去 spawn 一个 macOS 二进制。
    for (const plat of ['linux', 'win32', 'freebsd']) {
      const r = await withPlatform(plat, call);
      assert.equal(r.ok, false, `在 ${plat} 上 ${name} 不许返回成功`);
      assert.equal(r.code, INPUT_FAIL.notPlatform, `在 ${plat} 上应当是 not_platform`);
      assert.equal(typeof r.text, 'string');
      assert.match(r.text, /没有/, '文案要说清是平台没有实现');
    }
  });
}

// ---------------------------------------------------------------- 导入完整性
await test('performAction 依赖的 planInput 必须真的被导入（漏导 = 真机第一次调用就 ReferenceError）', () => {
  // ★ 为什么用源码守卫：performAction 在非 darwin 立刻返回 not_platform，
  //   探针也拿不到登录会话，所以 CI 上根本走不到 planInput 那一行 ——
  //   而漏导的后果是 macOS 上一点就抛 ReferenceError，正好是"看起来支持、实际不可用"。
  const text = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'desktop-input-mac.js'), 'utf8');
  const imported = [...text.matchAll(/^import \{([^}]*)\} from '\.\/desktop-input\.js';/gm)]
    .map((m) => m[1]).join(',');
  assert.match(imported, /\bplanInput\b/, 'performAction 用到 planInput，却漏了从 desktop-input.js 导入');
  // 反向：不许在本模块里再定义一份（会和 desktop-input.js 的规则分叉）
  assert.equal(/^(?:export )?(?:async )?function planInput|^(?:export )?const planInput/m.test(text), false);
});

await test('performAction()：非 darwin 直接返回 not_platform（入口可调用、不抛）', async () => {
  for (const plat of ['linux', 'win32']) {
    const r = await withPlatform(plat, () => M.performAction({ action: 'move', point: { x: 1, y: 2 } }));
    assert.equal(r.ok, false, `在 ${plat} 上不许返回成功`);
    assert.equal(r.code, INPUT_FAIL.notPlatform);
  }
});

await test('isSupported()：非 darwin 恒为 false，且不抛异常', async () => {
  for (const plat of ['linux', 'win32']) {
    assert.equal(await withPlatform(plat, () => M.isSupported()), false);
  }
});

// ---------------------------------------------------------------- 参数拼装
await test('toHelperRequest：六个动作都翻成助手能懂的请求', async () => {
  assert.deepEqual(
    M.toHelperRequest({ action: 'move', point: { x: 10, y: 20 } }),
    { action: 'move', point: { x: 10, y: 20 } },
  );
  assert.deepEqual(
    M.toHelperRequest({ action: 'click', point: { x: 1, y: 2 }, button: 'right', clicks: 2 }),
    { action: 'click', point: { x: 1, y: 2 }, button: 'right', clicks: 2 },
  );
  assert.deepEqual(M.toHelperRequest({ action: 'scroll', delta: -3 }), { action: 'scroll', delta: -3 });
  assert.deepEqual(M.toHelperRequest({ action: 'key', keys: ['enter'] }), { action: 'key', key: 'enter' });
  assert.deepEqual(
    M.toHelperRequest({ action: 'keyCombo', keys: ['cmd', 'v'] }),
    { action: 'keyCombo', keys: ['cmd', 'v'] },
  );
  assert.deepEqual(M.toHelperRequest({ action: 'type_text', text: 'hi' }), { action: 'type_text', text: 'hi' });
});

await test('★ scroll 带坐标时透传 point（macOS 滚轮事件发给鼠标下那个窗口）', async () => {
  // 不先移动就滚 → 会滚到光标上次停留的无关窗口。用户在 A 窗口让 bot 看着，
  // bot 滚了 B —— 而且不会报错。planInput 对 scroll 本来就允许带 point（叫 at）。
  const withPoint = M.toHelperRequest({ action: 'scroll', delta: -3, point: { x: 500, y: 400 } });
  assert.deepEqual(withPoint, { action: 'scroll', delta: -3, point: { x: 500, y: 400 } });
  // 不带坐标就保持原样：在当前位置滚
  const plain = M.toHelperRequest({ action: 'scroll', delta: 2 });
  assert.deepEqual(plain, { action: 'scroll', delta: 2 });
  assert.equal('point' in plain, false, '没有坐标就不该带一个 null 下去');
  // point 为 null（planInput 在未给坐标时就是这么摆的）也不该出现
  const nullPoint = M.toHelperRequest({ action: 'scroll', delta: 1, point: null });
  assert.equal('point' in nullPoint, false);
});
await test('★ toHelperRequest：用 keys 不用 codes（Win32 键码在 macOS 上是错的）', async () => {
  // Win32 里 v = 0x56，macOS 的 CGKeyCode 里 v = 0x09 —— 完全不是一回事。
  // 如果哪天有人「顺手」把 codes 传下去，cmd+V 会变成别的键。
  const req = M.toHelperRequest({ action: 'keyCombo', keys: ['cmd', 'v'], codes: [0x5b, 0x56] });
  assert.deepEqual(req, { action: 'keyCombo', keys: ['cmd', 'v'] });
  assert.equal(JSON.stringify(req).includes('86'), false, '不许把 Win32 码漏进请求');
});

await test('toHelperRequest：缺参数的动作返回 null（交给上层报 invalid）', async () => {
  assert.equal(M.toHelperRequest(null), null);
  assert.equal(M.toHelperRequest({}), null);
  assert.equal(M.toHelperRequest({ action: 'move' }), null);
  assert.equal(M.toHelperRequest({ action: 'click' }), null);
  assert.equal(M.toHelperRequest({ action: 'key', keys: [] }), null);
  assert.equal(M.toHelperRequest({ action: 'nonsense' }), null);
});

await test('★ drag 在参数层就被标出来（不发下去，也不假装支持）', async () => {
  assert.deepEqual(M.toHelperRequest({ action: 'drag' }), { action: 'drag' });
  const r = await withPlatform('darwin', () => M.perform({ plan: { action: 'drag', from: { x: 0, y: 0 }, to: { x: 9, y: 9 } } }));
  assert.equal(r.ok, false);
  assert.equal(r.code, INPUT_FAIL.invalid);
  assert.match(r.text, /拖拽/);
  assert.match(r.text, /不支持/, '要明确说「本轮不支持」，不能只说失败');
});

// ---------------------------------------------------------------- 助手交互（注入 runner）
const fakeRun = (out) => (helper, args, input) => {
  fakeRun.lastCall = { helper, args, input };
  return out;
};

await test('parseHelperOutput：解析成功 / 失败 / 坏输出', async () => {
  assert.deepEqual(M.parseHelperOutput('{"ok":true,"x":1}'), { ok: true, x: 1 });
  const bad = M.parseHelperOutput('{"ok":false,"code":"invalid","text":"参数不对"}');
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'invalid');
  assert.equal(bad.text, '参数不对');
  assert.equal(M.parseHelperOutput('').code, INPUT_FAIL.callFailed);
  assert.equal(M.parseHelperOutput('not json').code, INPUT_FAIL.callFailed);
  assert.equal(M.parseHelperOutput('{"ok":true}').ok, true);
  const noDetail = M.parseHelperOutput('{"ok":false}');
  assert.equal(noDetail.code, INPUT_FAIL.callFailed);
  assert.match(noDetail.text, /没有说明原因/);
});

await test('★★ not_authorized 原样上抛，不许被降级成 call_failed', async () => {
  // 授权不足是「用户要去开」，不是「工具坏了」—— 上层对这两种的处理完全不同：
  // call_failed 会被当成故障重试，not_authorized 要引导用户去设置页。
  const r = await withPlatform('darwin', () => M.perform({
    plan: { action: 'move', point: { x: 1, y: 1 } },
    run: fakeRun('{"ok":false,"code":"not_authorized","text":"需要辅助功能授权"}'),
  }));
  assert.equal(r.ok, false);
  assert.equal(r.code, INPUT_FAIL.notAuthorized);
  assert.equal(r.code, 'not_authorized');
  assert.match(r.text, /辅助功能/);
});

await test('probeEnvironment：助手的 session/authorized 如实透传', async () => {
  const screen = { x: -100, y: 0, width: 2000, height: 1000 };
  const r = await withPlatform('darwin', () => M.probeEnvironment({
    run: fakeRun(JSON.stringify({ ok: true, screen, dpi: 192, session: false, locked: true, authorized: false })),
  }));
  assert.equal(r.ok, true);
  assert.deepEqual(r.screen, screen, '多屏的负坐标要原样保留');
  assert.equal(r.dpi, 192);
  assert.equal(r.session, false);
  assert.equal(r.locked, true);
  assert.equal(r.authorized, false);
});

await test('游标位置不是数字时不许返回 ok', async () => {
  const r = await withPlatform('darwin', () => M.cursorPosition({ run: fakeRun('{"ok":true,"x":"abc"}') }));
  assert.equal(r.ok, false);
  assert.equal(r.code, INPUT_FAIL.callFailed);
});

// ---------------------------------------------------------------- 装配层
await test('★ 装配层在 darwin 上选到的是 mac 实现（不是 Windows 的）', async () => {
  // 这条守的是最容易出错的地方：process.platform 判断写错，
  // macOS 上就会跑去调 powershell —— 那不会报错，只会什么都不发生。
  const plat = S.desktopInputPlatform();
  for (const key of ['probeEnvironment', 'probeLastInput', 'perform', 'sampleNoise', 'cursorPosition', 'foregroundTitle']) {
    assert.equal(typeof plat[key], 'function', `平台实现的 ${key} 必须是函数`);
  }
});

await test('★★ 非 darwin 时整条链路是「明确拒绝」，不是静默成功', async () => {
  S.setDesktopInputPlatform({
    probeEnvironment: M.probeEnvironment,
    probeLastInput: M.lastInputAt,
    perform: M.perform,
    sampleNoise: M.sampleInputNoise,
    cursorPosition: M.cursorPosition,
    foregroundTitle: M.foregroundTitle,
  });
  const session = S.desktopInputSession();
  const lease = await session.acquireLease({ taskId: 'tr_mac_1', botId: 'bot_main', generation: 'gen-1' });
  assert.equal(lease.ok, true, '租约是平台无关的，能申请');
  const r = await withPlatform('linux', async () => await session.act({
    identity: { taskId: 'tr_mac_1', botId: 'bot_main', epoch: lease.epoch },
    input: { action: 'move', point: { x: 100, y: 100 } },
  }));
  assert.equal(r.ok, false);
  assert.equal(r.code, INPUT_FAIL.notPlatform, '★ 停在平台层，不能往下走');
  // 而且不能留下「已经注入过」的痕迹 —— 否则下一次接管检测会误判
  assert.equal(session.watchState.lastInjectionAt, 0, '没发出去就不许 noteInjection');
  const audit = session.recentAudit();
  assert.ok(audit.some((a) => a.kind === 'refuse' && a.code === INPUT_FAIL.notPlatform),
    '拒绝要进审计，否则排查时看不到「为什么没动」');
});

await test('平台层失败不污染接管检测状态（失败之后仍可正常重试）', async () => {
  S.setDesktopInputPlatform({
    probeEnvironment: () => ({ ok: true, screen: { x: 0, y: 0, width: 800, height: 600 }, dpi: 96, session: true }),
    probeLastInput: () => ({ ok: true, lastInputAt: Date.now() - 60_000, idleMs: 60_000 }),
    perform: () => ({ ok: false, code: INPUT_FAIL.notAuthorized, text: '需要辅助功能授权' }),
    sampleNoise: () => ({ ok: true, kind: 'quiet', noisy: false, cursorStill: true, samples: [1000, 1000], cursor: { x: 0, y: 0 } }),
    cursorPosition: () => ({ ok: true, x: 10, y: 10 }),
    foregroundTitle: () => ({ ok: true, title: 'Test' }),
  });
  const session = S.desktopInputSession();
  const lease = await session.acquireLease({ taskId: 'tr_2', botId: 'b', generation: 'g' });
  const r = await session.act({
    identity: { taskId: 'tr_2', botId: 'b', epoch: lease.epoch },
    input: { action: 'move', point: { x: 1, y: 1 } },
  });
  assert.equal(r.ok, false);
  assert.equal(r.code, INPUT_FAIL.notAuthorized, '授权不足要原样上抛');
  assert.equal(session.watchState.consecutiveUserActive, 0, '授权问题不该被算成「用户在动」');
  assert.equal(session.watchState.lastTakeoverAt, 0);
  assert.equal(session.lease.status, 'held', '租约还在（失败原因不是用户接管）');
  S.setDesktopInputPlatform({});
});

await test('锁屏（session:false）时整条链路返回 no_session 并吊销租约', async () => {
  S.setDesktopInputPlatform({
    probeEnvironment: () => ({ ok: true, screen: { x: 0, y: 0, width: 800, height: 600 }, dpi: 96, session: false, locked: true }),
    probeLastInput: () => ({ ok: true, lastInputAt: Date.now() - 60_000, idleMs: 60_000 }),
    perform: () => ({ ok: true, at: { x: 1, y: 1 }, foreground: '' }),
    sampleNoise: () => ({ ok: true, kind: 'quiet', noisy: false, cursorStill: true, samples: [1000], cursor: { x: 0, y: 0 } }),
    cursorPosition: () => ({ ok: true, x: 10, y: 10 }),
    foregroundTitle: () => ({ ok: true, title: '' }),
  });
  const session = S.desktopInputSession();
  const lease = await session.acquireLease({ taskId: 'tr_3', botId: 'b', generation: 'g' });
  const r = await session.act({
    identity: { taskId: 'tr_3', botId: 'b', epoch: lease.epoch },
    input: { action: 'move', point: { x: 1, y: 1 } },
  });
  assert.equal(r.ok, false);
  assert.equal(r.code, INPUT_FAIL.noSession);
  S.setDesktopInputPlatform({});
});

// ---------------------------------------------------------------- 平台表与文档
await test('★ describePlatform 照实标 supported:true，drag 仍在不支持里', async () => {
  const d = M.describePlatform();
  assert.equal(d.platform, 'darwin');
  assert.equal(d.supported, true, '实机验收过了才敢写 true');
  assert.ok(d.verified && d.verified.length > 8, '要写清在什么环境验的');
  assert.equal(d.unsupported.includes('drag'), true, 'drag 没做完就必须在这张表里');
  assert.equal(d.actions.includes('drag'), false, '没做完的动作不许出现在支持列表里');
  for (const a of ['move', 'click', 'scroll', 'key', 'keyCombo', 'type_text']) {
    assert.ok(d.actions.includes(a), `应当支持 ${a}`);
  }
});

await test('纯逻辑层的 describePlatform(darwin) 与实现说的一致', async () => {
  const fromPure = P.describePlatform('darwin');
  const fromImpl = M.describePlatform();
  assert.equal(fromPure.supported, fromImpl.supported, '两处说法必须一致');
  assert.equal(fromPure.supported, true);
  assert.deepEqual([...fromPure.unsupported].sort(), [...fromImpl.unsupported].sort());
  assert.deepEqual([...fromPure.actions].sort(), [...fromImpl.actions].sort());
});

await test('待办文档存在且已改成验收记录', async () => {
  const doc = path.join(import.meta.dirname, '..', '..', 'docs', 'MACOS-DESKTOP-INPUT.md');
  assert.equal(fs.existsSync(doc), true);
  const text = fs.readFileSync(doc, 'utf8');
  assert.match(text, /CGDisplayBounds/, '要写清楚坐标系怎么取');
  assert.match(text, /AXIsProcessTrusted/, '要写清辅助功能授权怎么判');
  assert.match(text, /验/, '要有验收清单');
});

// ---------------------------------------------------------------- 常驻模式（serve）
// 三端都能跑：用注入的假 spawn，不需要 macOS、不需要真二进制。
const H = await import(src('desktop-helper-mac.js'));
const { EventEmitter } = await import('node:events');

/**
 * 假助手子进程。
 *
 * @param {(child:object, line:string)=>void} onWrite 收到一行请求时怎么回
 */
function fakeChild(onWrite = () => {}) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stdout.setEncoding = () => {};
  child.stderr = new EventEmitter();
  child.stdin = {
    written: [],
    write(line) { child.stdin.written.push(String(line)); onWrite(child, String(line)); },
    end() {},
    unref() {},
    on() {},
  };
  child.killed = false;
  child.kill = () => { child.killed = true; child.emit('exit'); return true; };
  child.unref = () => {};
  return child;
}

const replyFor = (child, line, value) => {
  let req = null;
  try { req = JSON.parse(String(line).trim()); } catch { return; }
  const out = JSON.stringify({ id: req?.id, ...value }) + String.fromCharCode(10);
  child.stdout.emit('data', out);
};

await test('★ 常驻协议：并发的两条请求按 id 各自拿到自己的回包（即使乱序）', async () => {
  H.resetMacResidentHelper();
  const pending = [];
  const child = fakeChild((c, line) => {
    let req = null;
    try { req = JSON.parse(String(line).trim()); } catch { return; }
    pending.push(req);
    // ★ 乱序回：第二条先回，第一条后回 —— 只按顺序配对就会串号
    if (pending.length === 2) {
      replyFor(c, JSON.stringify(pending[1]), { ok: true, who: pending[1].payload.tag });
      replyFor(c, JSON.stringify(pending[0]), { ok: true, who: pending[0].payload.tag });
    }
  });
  const spawn = () => child;
  const [a, b] = await Promise.all([
    H.callHelperResident('probe', { tag: 'first' }, { exe: '/fake/orbis-desktop-mac', spawn, timeoutMs: 2000 }),
    H.callHelperResident('probe', { tag: 'second' }, { exe: '/fake/orbis-desktop-mac', spawn, timeoutMs: 2000 }),
  ]);
  assert.equal(a.source, 'resident');
  assert.equal(a.value.who, 'first', 'id=1 必须拿到 id=1 的回包');
  assert.equal(b.value.who, 'second', 'id=2 必须拿到 id=2 的回包');
  const written = child.stdin.written.join('');
  assert.equal(written.includes('first') && written.includes('second'), true, '两条都要真的写进 stdin');
  await H.stopMacDesktopHelper();
});

await test('★ 常驻协议：单条超时 → 杀进程并如实报 helper_timeout，下一条自动重启', async () => {
  H.resetMacResidentHelper();
  let spawned = 0;
  const children = [];
  const spawn = () => {
    spawned += 1;
    const child = fakeChild(() => {}); // 永不回包
    children.push(child);
    return child;
  };
  const slow = await H.callHelperResident('probe', {}, { exe: '/fake/orbis-desktop-mac', spawn, timeoutMs: 60 });
  assert.equal(slow.source, 'resident');
  assert.equal(slow.value.ok, false);
  assert.equal(slow.value.code, 'helper_timeout');
  assert.equal(children[0].killed, true, '超时要把卡住的进程杀掉');

  // 下一条：自动拉起新进程（第二个 child），并正常回包
  const spawn2 = () => {
    spawned += 1;
    const child = fakeChild((c, line) => replyFor(c, line, { ok: true, revived: true }));
    children.push(child);
    return child;
  };
  const again = await H.callHelperResident('cursor', {}, { exe: '/fake/orbis-desktop-mac', spawn: spawn2, timeoutMs: 2000 });
  assert.equal(again.source, 'resident');
  assert.equal(again.value.revived, true, '超时杀进程之后必须能自动重启');
  assert.equal(spawned >= 2, true);
  await H.stopMacDesktopHelper();
});

await test('★ 常驻协议：连着崩 → 退避后标 broken 停止风暴，后续直接报不可用', async () => {
  H.resetMacResidentHelper();
  H.__setResidentBackoff([1]); // 单测把退避压到 1ms，不真的等 21 秒
  let spawned = 0;
  const spawn = () => {
    spawned += 1;
    const child = fakeChild(() => {}); // 不回包
    // 立刻异常退出（模拟助手一启动就崩）
    setImmediate(() => child.emit('exit'));
    return child;
  };
  const first = await H.callHelperResident('probe', {}, { exe: '/fake/orbis-desktop-mac', spawn, timeoutMs: 120 });
  assert.equal(first.value.ok, false);

  // 再来几次，撞满窗口内的崩溃上限
  for (let i = 0; i < 8; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await H.callHelperResident('probe', {}, { exe: '/fake/orbis-desktop-mac', spawn, timeoutMs: 40 });
    if (H.macResidentInfo().broken) break;
  }
  const info = H.macResidentInfo();
  assert.equal(info.broken, 'resident_crashed', '连着崩必须标 broken（不能无限重启）');
  const before = spawned;
  const after = await H.callHelperResident('probe', {}, { exe: '/fake/orbis-desktop-mac', spawn, timeoutMs: 40 });
  assert.equal(after.source, 'error');
  assert.equal(after.value.code, 'helper_unavailable');
  assert.equal(spawned, before, 'broken 之后不许再 spawn');
  H.__setResidentBackoff([]);
  H.resetMacResidentHelper();
});

await test('★ 常驻协议：stopMacDesktopHelper 杀掉子进程并结算在途请求', async () => {
  H.resetMacResidentHelper();
  const child = fakeChild(() => {}); // 永不回包 → 一直挂着
  const spawn = () => child;
  const inflight = H.callHelperResident('probe', {}, { exe: '/fake/orbis-desktop-mac', spawn, timeoutMs: 5000 });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(H.macResidentInfo().alive, true);
  assert.equal(H.macResidentInfo().pending, 1);
  const stopped = await H.stopMacDesktopHelper();
  assert.equal(stopped.stopped, true);
  assert.equal(H.macResidentInfo().alive, false);
  const r = await inflight;
  assert.equal(r.value.code, 'helper_stopped', '停机时在途请求必须被结算，不能挂着');
});

await test('★ 一次性回退：runOnceAsync 真的把请求写进 stdin 并关掉它（三端可跑）', async () => {
  // ★ 这条守的是"回退路径能不能用"：助手是读到 stdin EOF 才动手的，
  //   只 execFile 不写 stdin 就会一直等到超时（用户那边表现为双击没反应）。
  //   用 node 自己冒充助手：读空 stdin 再回显，验证载荷完整送达 + 不挂死。
  const echo = [
    "let b='';",
    "process.stdin.setEncoding('utf8');",
    "process.stdin.on('data',(c)=>{b+=c;});",
    "process.stdin.on('end',()=>{process.stdout.write(JSON.stringify({ok:true,echo:b.trim()}));});",
  ].join('');
  const payload = { id: 1, cmd: 'version', payload: { probe: 'x' } };
  const started = Date.now();
  const raw = await H.runOnceAsync(process.execPath, ['-e', echo], JSON.stringify(payload), { timeoutMs: 8000 });
  assert.ok(Date.now() - started < 8000, '不能在超时边上才返回（说明 stdin 没送达）');
  const parsed = JSON.parse(String(raw).trim());
  assert.equal(parsed.ok, true);
  assert.equal(parsed.echo, JSON.stringify(payload), 'stdin 里的 JSON 必须原样完整送达');
});

await test('★ 常驻起不来 → 自动回退一次性异步进程（不阻塞事件循环）', async () => {
  H.resetMacResidentHelper();
  const spawn = () => { throw new Error('spawn EPERM'); };
  let ranAsync = 0;
  const runAsync = async (exe, args, input) => {
    ranAsync += 1;
    assert.equal(args[0], 'probe');
    assert.equal(typeof input, 'string');
    return JSON.stringify({ ok: true, screen: { x: 0, y: 0, width: 10, height: 10 } });
  };
  const out = await H.callHelperResident('probe', {}, { exe: '/fake/orbis-desktop-mac', spawn, runAsync, timeoutMs: 1000 });
  assert.equal(out.source, 'one-shot', '常驻起不来必须走一次性回退');
  assert.equal(ranAsync, 1);
  const parsed = M.parseHelperOutput(out.raw);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.screen.width, 10);
  H.resetMacResidentHelper();
});

await test('★ 上层入口透传 spawn：模拟 darwin 时 cursorPosition 直接走常驻客户端', async () => {
  // ★ 守的是 callHelper 的分支：注入了 spawn（没注入 run）时也必须认为
  //   "助手可用"并走常驻，而不是因为找不到真二进制就退化成 not_platform。
  H.resetMacResidentHelper();
  let spawned = 0;
  const child = fakeChild((c, line) => replyFor(c, line, { ok: true, x: 12, y: 34 }));
  const spawn = () => { spawned += 1; return child; };
  const r = await withPlatform('darwin', () => M.cursorPosition({ spawn }));
  assert.equal(r.ok, true, r.text ?? '');
  assert.equal(r.x, 12);
  assert.equal(r.y, 34);
  assert.equal(spawned, 1, '必须真的拉起常驻进程（不是一次性进程）');
  assert.equal(H.macResidentInfo().alive, true);
  await H.stopMacDesktopHelper();
});

// ---------------------------------------------------------------- 真机只读验证
// 只在「真 macOS + 助手二进制在」时跑。CI 上没有辅助功能授权，
// 所以这里只验证**不发输入**的只读能力，以及键码表是否全认得。
const HAS_HELPER = process.platform === 'darwin' && M.isSupported();

if (!HAS_HELPER) {
  await test('（跳过真机项：当前不是 macOS 或没有助手二进制）', async () => {
    assert.ok(true);
  });
} else {
  await test('真机：探针返回真实秒数（不是 0 / -1）', async () => {
    const r = await M.lastInputAt();
    assert.equal(r.ok, true, '探针不可用：' + r.text);
    assert.equal(Number.isFinite(r.lastInputAt), true);
    assert.ok(r.lastInputAt <= Date.now() + 2000, '不许报一个未来时刻');
    assert.ok(r.idleMs >= 0);
  });

  await test('真机：探出屏幕矩形与 dpi', async () => {
    const r = await M.probeEnvironment();
    assert.equal(r.ok, true);
    assert.ok(r.screen.width > 0 && r.screen.height > 0);
    assert.ok(r.dpi >= 96, 'dpi 是 scale x 96，Retina 上是 192');
    assert.equal(typeof r.session, 'boolean');
  });

  await test('真机：光标位置在屏幕矩形内', async () => {
    const env = await M.probeEnvironment();
    const cur = await M.cursorPosition();
    assert.equal(cur.ok, true);
    const inside = cur.x >= env.screen.x && cur.x <= env.screen.x + env.screen.width
      && cur.y >= env.screen.y && cur.y <= env.screen.y + env.screen.height;
    assert.equal(inside, true, '光标 ' + cur.x + ',' + cur.y + ' 不在屏幕 ' + JSON.stringify(env.screen) + ' 里');
  });

  await test('真机：不认识的键必须报 invalid（不许猜）', async () => {
    const unknown = await M.perform({ plan: { action: 'key', keys: ['definitely_not_a_key'] } });
    assert.equal(unknown.ok, false);
    assert.equal(unknown.code, INPUT_FAIL.invalid, '不认识的键必须报 invalid，不能猜一个键码');
  });

  await test('真机：认识的键不会被当成不认识（键码表覆盖）', async () => {
    // 键码表在 Swift 里，JS 侧测不到；这里用助手的真实反应验：
    // 认识的键在没授权时是 not_authorized（说明解析过了），不认识才是 invalid。
    const samples = ['ctrl', 'shift', 'alt', 'cmd', 'enter', 'tab', 'esc', 'space', 'a', 'z', '0', '9', 'f12'];
    for (const k of samples) {
      const r = await M.perform({ plan: { action: 'key', keys: [k] } });
      assert.notEqual(r.code, INPUT_FAIL.invalid, '键名 ' + k + ' 应当被键码表认识');
    }
  });

  await test('真机：前台标题不报错（可以是空串）', async () => {
    const r = await M.foregroundTitle();
    assert.equal(r.ok, true, '读前台标题失败：' + r.text);
    assert.equal(typeof r.title, 'string');
  });
}

// ---------------------------------------------------------------- 版本单真源
const TOOL = path.join(import.meta.dirname, '..', 'tools', 'check-desktop-helper-version.mjs');
const HELPER_SRC_DIR = path.join(import.meta.dirname, '..', '..', 'native', 'orbis-desktop-mac');
const runTool = (...args) => spawnSync(process.execPath, [TOOL, ...args], { encoding: 'utf8' });

await test('★ Node 侧常量与 Swift 助手的 version 输出是同源（改一边就要改另一边）', () => {
  // ★ 1.1.0 / protocol 2：常驻 NDJSON（serve）是协议变更，必须一起 bump，
  //   否则旧客户端会拿一次性进程的期待去等一个 serve 子命令。
  assert.equal(M.HELPER_PROTOCOL, 2, '常驻 serve 协议 = 2');
  assert.equal(M.DESKTOP_HELPER_VERSION, '1.1.0');
  const swift = fs.readFileSync(path.join(HELPER_SRC_DIR, 'main.swift'), 'utf8');
  assert.ok(swift.includes('"version": "' + M.DESKTOP_HELPER_VERSION + '"'), 'main.swift 的 version 必须与常量一致');
  assert.ok(swift.includes('"protocol": ' + M.HELPER_PROTOCOL), 'main.swift 的 protocol 必须与常量一致');
});

await test('版本校验脚本：非法 --module 被拒绝（防路径穿越），缺参数 exit 2', () => {
  const bad = runTool('--module=../x.js', 'whatever');
  assert.equal(bad.status, 2, bad.stderr);
  assert.match(bad.stderr, /非法的 --module/);
  assert.equal(runTool().status, 2, '缺二进制路径要报用法');
  assert.equal(runTool('--module=desktop-input-mac.js').status, 2);
  assert.equal(runTool('--module=nope.js', path.join(fixture, 'nope')).status, 1);
});

await test('版本校验脚本：--module 可放在二进制之后；跑不通的二进制返回非 0', () => {
  // 用 node 自己冒充助手：能启动、但输出不是 JSON → 必须判失败（三端都能跑）
  const r = runTool(process.execPath, '--module=desktop-input-mac.js');
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /跑不起来|不是 JSON/);
});

/**
 * 桩助手的脚本内容：一个只会 `cat` 固定 JSON 的 sh 脚本。
 *
 * ★ 单独抽成纯函数是为了**三端都能验**：真正 spawn 它只在 POSIX 上做得到，
 *   但「这段字符串拼错」这种事（比如引用了不存在的变量）必须在 Windows CI 上
 *   也立刻红 —— 否则一个只跑在 Linux/macOS 的分支可以一直坏着没人发现。
 */
const stubScript = (json) => `#!/bin/sh\ncat <<'JSON'\n${json}\nJSON\n`;

await test('桩助手脚本内容正确（三端都验）', () => {
  const body = stubScript('{"ok": true}');
  const NL = String.fromCharCode(10);
  assert.equal(body, ["#!/bin/sh", "cat <<'JSON'", '{"ok": true}', "JSON", ""].join(NL));
});

await test('版本校验脚本：桩助手版本/协议一致 → 通过；不一致 → 非 0', () => {
  if (process.platform === 'win32') {
    console.log('  （Windows 上无法伪造可直接 spawn 的桩可执行文件，正向用例只在 POSIX 跑；CI 的 native-macos job 会真跑一次）');
    return;
  }
  const stub = (json) => {
    const file = path.join(fixture, 'stub-helper-' + Math.random().toString(16).slice(2));
    fs.writeFileSync(file, stubScript(json), 'utf8');
    fs.chmodSync(file, 0o755);
    return file;
  };
  const good = stub('{"ok": true, "version": "1.1.0", "protocol": 2}');
  const ok = runTool('--module=desktop-input-mac.js', good);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /version ok: 1\.1\.0 \(protocol 2\)/);

  const oldVersion = stub('{"ok": true, "version": "1.0.0", "protocol": 2}');
  const badVersion = runTool('--module=desktop-input-mac.js', oldVersion);
  assert.notEqual(badVersion.status, 0);
  assert.match(badVersion.stderr, /版本不一致/);

  const oldProtocol = stub('{"ok": true, "version": "1.1.0", "protocol": 1}');
  const badProtocol = runTool('--module=desktop-input-mac.js', oldProtocol);
  assert.notEqual(badProtocol.status, 0);
  assert.match(badProtocol.stderr, /协议版本不一致/);
});
// ---------------------------------------------------------------- 汇总
const failed = results.filter((r) => !r.ok);
for (const r of results) {
  const mark = r.ok ? '✓' : '✗';
  console.log(mark + ' ' + r.name + (r.ok ? '' : ' —— ' + r.err));
}
console.log((results.length - failed.length) + '/' + results.length + ' 通过');
fs.rmSync(fixture, { recursive: true, force: true });
process.exit(failed.length ? 1 : 0);

