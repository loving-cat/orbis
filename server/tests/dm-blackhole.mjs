/**
 * 私聊「静默黑洞」与挂死路径的回归（P0-1 / P0-3 / P0-6 / P0-7）。
 *   node tests/dm-blackhole.mjs
 *
 * 这一组守的都是「不报错、但活干不成」的故障：
 *   · 私聊信封把 runner.run 的返回值吞掉 → 失败既不重试也不报错，用户什么都看不到；
 *   · 会话初始化 / 旁路问答 / 截断续答没有超时 → await 永不返回，entry.busy 永远挂着；
 *   · 底层流假死时 abort() 只是请求 → 用户点了终止，bot 却再也不接活。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-dm-blackhole-'));
fs.mkdirSync(path.join(fixture, 'workspace'), { recursive: true });
Object.assign(process.env, {
  ORBIS_HOME: fixture,
  ORBIS_WORKSPACE: path.join(fixture, 'workspace'),
  PI_CODING_AGENT_DIR: path.join(fixture, 'agent'),
  ORBIS_PROBE: '0',
  ORBIS_LESSON_REFLECT: '0',
  ORBIS_TASK_INTAKE: '0',
  ORBIS_AUTO_ATTACH: '0',
  ORBIS_AUTO_ATTACH_FILES: '0',
});
fs.mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });
globalThis.fetch = () => { throw new Error('test forbids network'); };

const src = (f) => pathToFileURL(path.join(import.meta.dirname, '..', 'src', f));
const { store } = await import(src('store.js'));
const { createBus } = await import(src('bus.js'));
const { PiRunner } = await import(src('pi-runner.js'));
const { executeTurn } = await import(src('runner/turn-executor.js'));
const { withRequestEnvelope, enqueueRequest } = await import(src('runner/task-bridge.js'));
const { deliverDirectInput } = await import(src('direct-message-delivery.js'));
const { executeTalkItem } = await import(src('runner/duplex-lane.js'));
const { classifyBusyInputSync } = await import(src('duplex-router.js'));
const { resolveIdleFailure } = await import(src('runner/model-idle.js'));
const { createAbortRace } = await import(src('session-refresh.js'));

const model = { provider: 'fixture', id: 'fixture', contextWindow: 16000, maxTokens: 1000 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0;
let fail = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`✓ ${name}`);
    pass++;
  } catch (err) {
    console.log(`✗ ${name}\n    ${err?.stack || err}`);
    fail++;
  }
}

/** 只建一只 bot 与它的私聊，runner 的会话由调用方注入。 */
function plainRunner() {
  const bot = store.createBot({ name: `黑洞${Math.random().toString(36).slice(2, 6)}`, persona: '测试' });
  const room = store.ensureDm(bot.id);
  const runner = new PiRunner();
  runner.model = model;
  runner.modelRuntime = { completeSimple: async () => ({ role: 'assistant', content: [] }) };
  runner.config = {
    ...runner.config,
    runSlotWaitMs: 0,
    maxConcurrentRuns: 0,
    abortGraceMs: 40,
    sessionBuildTimeoutMs: 40,
    talkTimeoutMs: 40,
  };
  return { runner, bot, room };
}

/** 一个「永远不返回」的假会话（假死流）。 */
function deadSession(bot) {
  return {
    model,
    aborted: false,
    subscribe() { return () => {}; },
    dispose() {},
    async abort() { this.aborted = true; },
    async prompt() { await new Promise(() => {}); },
  };
}

// ---------------------------------------------------------------------------
// (a) 信封不再吞返回值：SESSION_BUSY 进入排队重试，真失败抛错（用户能看到）
// ---------------------------------------------------------------------------
await test('(a1) withRequestEnvelope 透传 runner.run 的返回值（以前返回 verdict=null）', async () => {
  const { runner, bot, room } = plainRunner();
  const busy = { ok: false, code: 'SESSION_BUSY', error: '会话正在忙' };
  const out = await withRequestEnvelope(
    runner,
    { scope: { requesterId: 'u1', requestId: 'r1' } },
    room.id,
    bot.id,
    async () => busy,
  );
  assert.deepEqual(out, busy, '返回值必须原样透传，否则 deliverDirectInput 的重试分支永远走不到');
});

await test('(a2) SESSION_BUSY → 排队吸收（不再当成已答复）', async () => {
  const { runner, bot, room } = plainRunner();
  const queued = [];
  const out = await deliverDirectInput({
    prepare: async () => ({ promptText: '你好' }),
    run: async () => ({ ok: false, code: 'SESSION_BUSY', error: '会话正在忙' }),
    getEntry: () => ({ busy: true, session: { id: 's1' } }),
    queue: async (session, input) => { queued.push({ session, input }); return 'steer'; },
    accepted: (state) => { queued.push({ accepted: state }); },
    isCancelled: () => false,
  });
  assert.equal(out?.queued, true, '忙时必须排队吸收，而不是静默丢弃');
  assert.equal(queued[0].session.id, 's1');
  assert.ok(room && bot);
});

await test('(a3) 真失败（无 messageId）→ 抛错让调用方把用户消息标红', async () => {
  const { runner, bot, room } = plainRunner();
  await assert.rejects(
    () => deliverDirectInput({
      prepare: async () => ({ promptText: '你好' }),
      run: async () => ({ ok: false, error: '模型起不来' }),
      getEntry: () => null,
      queue: async () => 'steer',
      accepted: () => {},
      isCancelled: () => false,
    }),
    /模型起不来/,
  );
  assert.ok(runner && bot && room);
});

// ---------------------------------------------------------------------------
// (b) ensureSession 之后的裸窗：初始化抛错也必须归还 entry.busy
// ---------------------------------------------------------------------------
await test('(b) 初始化阶段抛错（subscribe 炸了）→ entry.busy 归还 false，且有错误气泡', async () => {
  const { runner, bot, room } = plainRunner();
  const entry = {
    bot,
    busy: false,
    session: {
      model,
      subscribe() { throw new Error('subscribe 炸了'); },
      dispose() {},
      async abort() {},
      async prompt() { throw new Error('不该跑到这里'); },
    },
  };
  runner.sessions.set(`${room.id}:${bot.id}`, entry);

  const out = await executeTurn(runner, room.id, bot.id, '随便问一句');
  assert.equal(out.ok, false);
  assert.equal(entry.busy, false, '任何阶段的异常都必须把 busy 归还（否则这个 bot 从此不可用）');
  const msgs = store.listMessages(room.id, { limit: 20 });
  assert.ok(msgs.some((m) => m.status === 'error'), '用户要能看到失败，而不是静默');
});

// ---------------------------------------------------------------------------
// (c) 建会话超时：pending 必须清掉，下一次能重建
// ---------------------------------------------------------------------------
await test('(c) 建会话超时 → 报 TIMEOUT 并清掉 pending，下一次重建成功', async () => {
  const { runner, bot, room } = plainRunner();
  runner.config.sessionBuildTimeoutMs = 40;
  runner.__buildSession = () => new Promise(() => {}); // 永远不返回
  await assert.rejects(
    () => runner.ensureSession(room.id, bot.id, {}),
    /会话初始化超时/,
    '建会话假死必须有上限',
  );
  assert.equal(runner.sessions.has(`${room.id}:${bot.id}`), false, '卡死的 pending 必须删掉，否则之后每一轮都 await 这个死 promise');

  // 下一次能给出来就没问题
  runner.__buildSession = async () => ({
    bot,
    configurationCurrent: () => true,
    session: { model, subscribe: () => () => {}, dispose() {}, async abort() {}, async prompt() {} },
  });
  const entry = await runner.ensureSession(room.id, bot.id, {});
  assert.ok(entry?.session);
  entry.busy = false;
});

// ---------------------------------------------------------------------------
// (d) 旁路问答超时：落可见错误气泡，inflight.session 释放
// ---------------------------------------------------------------------------
await test('(d) 旁路说到一半假死 → talkTimeoutMs 后收口成错误气泡，不再挂着', async () => {
  const { runner, bot, room } = plainRunner();
  const inflight = { aborted: false, turnController: new AbortController(), session: null, next: null };
  const userMessage = store.appendMessage({
    roomId: room.id, authorType: 'user', authorName: '用户', text: '现在在干什么', status: 'done',
  });
  runner.acquireRunSlot = async () => null;
  runner.providerUpdates = { withLease: (fn) => fn() };
  runner.__buildTalkSession = async () => ({
    bot,
    session: {
      model,
      subscribe(fn) { this.emit = fn; return () => {}; },
      dispose() {},
      async abort() {},
      async prompt() {
        for (const delta of ['正在', '看']) this.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta } });
        await new Promise(() => {});
      },
    },
  });

  const pushed = [];
  runner.bus.on('event', (ev) => { if (ev.roomId === room.id && ev.t.startsWith('msg.')) pushed.push(ev.t); });
  const started = Date.now();
  await executeTalkItem(runner, {
    roomId: room.id,
    botId: bot.id,
    userMessage,
    cleanText: '现在在干什么',
    view: { prompt: () => '（快照）', changed: () => false, plain: () => '还在做' },
    duringMsgId: null,
    scope: { requesterId: 'u1', requestId: 'r_talk' },
  }, inflight);
  assert.ok(Date.now() - started < 3000, '必须自己收口，不能永远等');
  assert.equal(inflight.session, null, '旁路会话引用要释放（否则下一次旁路会复用一个死会话）');
  const talkMsg = store.listMessages(room.id, { limit: 20 })
    .find((m) => m.authorType === 'bot' && m.meta?.duplex === 'side_reply');
  assert.ok(talkMsg, '旁路要有气泡');
  assert.equal(talkMsg.status, 'error', '超时要说出来');
  assert.match(String(talkMsg.error), /超时/, '超时要说出来（文案会被 modelFailure 归一成“模型请求超时”）');
  await sleep(100);
  assert.equal(pushed.at(-1), 'msg.error', '收好以后不能再推字，否则界面又变成正在说');
});

// ---------------------------------------------------------------------------
// (e) 假死流：abort / model-idle 在宽限期后强退，busy 归还，reloadPending
// ---------------------------------------------------------------------------
await test('(e1) 用户终止 + 假死流 → abortGraceMs 后强退，busy 归还且标记 reloadPending', async () => {
  const { runner, bot, room } = plainRunner();
  const entry = { bot, busy: false, session: deadSession(bot) };
  runner.sessions.set(`${room.id}:${bot.id}`, entry);

  const p = executeTurn(runner, room.id, bot.id, '跑个长活');
  await sleep(20);
  await runner.abort(room.id);
  const out = await p;
  assert.equal(out.ok, false);
  assert.equal(entry.busy, false, '强退后必须归还 busy');
  assert.equal(entry.reloadPending, true, '强退的会话要标记重载（下一轮换成新的）');
  const bubble = store.listMessages(room.id, { limit: 20 }).filter((m) => m.authorType === 'bot').pop();
  assert.equal(bubble?.status, 'aborted', '用户终止如实标 aborted（不是假装完成）');
  assert.match(String(bubble?.error ?? ''), /终止/, '用户终止的文案要如实');
});

await test('(e2) model-idle 假死 → 仍归因为上游超时（不是用户取消），且 busy 归还', async () => {
  const { runner, bot, room } = plainRunner();
  const entry = { bot, busy: false, session: deadSession(bot) };
  runner.sessions.set(`${room.id}:${bot.id}`, entry);

  const p = executeTurn(runner, room.id, bot.id, '想个方案', { modelIdleMs: 30 });
  const out = await p;
  assert.equal(out.ok, false);
  assert.equal(entry.busy, false);
  assert.equal(entry.reloadPending, true);
  // 用户看到的是「没有进展」，不是「已终止」（归因不能被自己发的 abort 带偏）
  const bubble = store.listMessages(room.id, { limit: 20 }).filter((m) => m.authorType === 'bot').pop();
  assert.match(String(bubble?.error), /没有进展|model-idle/);
  assert.equal(/已终止/.test(String(bubble?.error)), false, 'model-idle 不是用户取消');

  // 归因函数本身：idle 触发时 timedOut=true；只有「用户真的取消」才判成取消
  const idleLike = { fired: true, limitMs: 30_000 };
  const classified = resolveIdleFailure(idleLike, false, null);
  assert.equal(classified.timedOut, true);
  assert.equal(classified.aborted, false);
  assert.equal(resolveIdleFailure(idleLike, true, null), null, '真取消时不覆盖成超时');
});

// ---------------------------------------------------------------------------
// (f) 意图识别：口语化的「正在做什么」也算问进度
// ---------------------------------------------------------------------------
await test('(f) 「先回答我 你现在正在做什么」命中 side_reply', () => {
  const res = classifyBusyInputSync({ text: '先回答我 你现在正在做什么' });
  assert.equal(res.kind, 'side_reply', JSON.stringify(res));
});

// ---------------------------------------------------------------------------
// (g) 收口：cancel 不 reject 未挂载的 promise、并发建会话与迟到 dispose、
//     turnController 建立前抛错的兜底
// ---------------------------------------------------------------------------
await test('(g1) createAbortRace.cancel() 在 promise 没挂进 race 时也不产生 unhandledRejection', async () => {
  const rejections = [];
  const onRejection = (err) => rejections.push(err);
  process.on('unhandledRejection', onRejection);
  try {
    const ac = new AbortController();
    const race = createAbortRace(ac.signal, { graceMs: 5 });
    ac.abort();          // 立刻进入宽限计时（宽限到点本会 reject）
    race.cancel();       // 但这一轮正常收尾：cancel 只能清理，不能 reject
    await sleep(60);     // 超过 graceMs，等一切可能的 rejection 浮上来
    assert.deepEqual(rejections, [], 'cancel 之后不许再有未处理的 rejection（会直接崩 Node）');
  } finally {
    process.off('unhandledRejection', onRejection);
  }
});

await test('(g2) 两个并发 ensureSession 同时遇到挂死的 build：都按超时退出，迟到 resolve 会被 dispose', async () => {
  const { runner, bot, room } = plainRunner();
  runner.config.sessionBuildTimeoutMs = 40;
  let disposed = 0;
  runner.__buildSession = () => new Promise((resolve) => {
    // 迟到 3 倍超时时间才 resolve：两个等待者都该早就超时退出
    setTimeout(() => resolve({
      bot,
      configurationCurrent: () => true,
      session: { model, dispose() { disposed++; } },
    }), 150);
  });

  const started = Date.now();
  const results = await Promise.allSettled([
    runner.ensureSession(room.id, bot.id, {}),
    runner.ensureSession(room.id, bot.id, {}),
  ]);
  const elapsed = Date.now() - started;
  assert.equal(results[0].status, 'rejected', '第一个必须超时');
  assert.equal(results[1].status, 'rejected', '并发的第二个也要超时（它 await 的是同一份 pending）');
  assert.ok(elapsed < 400, `两个都要快速退出，不能挂在死 build 上（用了 ${elapsed}ms）`);

  await sleep(200); // 等迟到的那次 resolve
  assert.equal(disposed, 1, '迟到的会话必须 dispose，不能留一个没人用的孤儿');
});

await test('(g3) turnController 还没建出来就抛错 + aborting 为真：不抛 TypeError，busy 归还', async () => {
  const { runner, bot, room } = plainRunner();
  const entry = { bot, busy: false, session: deadSession(bot) };
  runner.sessions.set(`${room.id}:${bot.id}`, entry);
  // 在 turnController 建立之前炸（这里选 activateReportScope，它在 hoist 之后第一段）。
  // 同时在炸之前把 aborting 置上 —— 模拟「上一轮 terminate 的残留」，
  // catch 里会走 userCancelled 分支去读 turnController.signal.reason（还没建出来）。
  // 注意不能提前加：executeTurn 入口的 ALREADY_CANCELLED 守卫会先返回，走不到 catch。
  runner.activateReportScope = () => {
    runner.aborting.add(room.id);
    throw new Error('报告作用域炸了');
  };

  const out = await executeTurn(runner, room.id, bot.id, '随便问一句');
  assert.equal(out.ok, false);
  assert.equal(entry.busy, false, '异常路径也必须归还 busy');
  const msgs = store.listMessages(room.id, { limit: 20 });
  assert.ok(msgs.some((m) => m.status === 'error' || m.status === 'aborted'), '要落一条可见的失败');
});

await test('(g4) 空回复兜底也要有超时：completeSimple 挂死时按 recoveryTimeoutMs 收口', async () => {
  const { runner, bot, room } = plainRunner();
  runner.config.recoveryTimeoutMs = 40;
  let listener = null;
  const entry = {
    bot,
    busy: false,
    session: {
      model,
      subscribe(fn) { listener = fn; return () => {}; },
      dispose() {},
      async abort() {},
      async prompt() {
        // 主轮与 nudge 都回空：逼进兜底 completeSimple
        listener({ type: 'message_end', message: { role: 'assistant', content: [] } });
      },
    },
  };
  runner.sessions.set(`${room.id}:${bot.id}`, entry);
  // 兜底模型调用假死：没有超时的话这里会永远等下去（entry.busy 永远挂着）
  runner.modelRuntime.completeSimple = () => new Promise(() => {});

  const started = Date.now();
  const out = await executeTurn(runner, room.id, bot.id, '随便问一句');
  const elapsed = Date.now() - started;
  assert.equal(out.ok, false);
  assert.ok(elapsed < 2000, `兜底必须自己收口（用了 ${elapsed}ms）`);
  assert.equal(entry.busy, false, '超时后 busy 必须归还');
  const bubble = store.listMessages(room.id, { limit: 20 }).filter((m) => m.authorType === 'bot').pop();
  assert.equal(bubble?.status, 'error', '要给用户一条可见的失败');
  assert.match(String(bubble?.error), /超时/);
});

try {
  fs.rmSync(fixture, { recursive: true, force: true });
} catch { /* Windows 句柄 */ }
console.log(`\ndm-blackhole: ${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
