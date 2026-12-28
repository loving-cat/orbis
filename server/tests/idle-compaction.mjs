/**
 * 房间安静后的后台压缩（runner/idle-compaction.js）的回归。
 *   node tests/idle-compaction.mjs
 *
 * 守这些不变量：
 *   1. 到后台压缩线才压；没有读数不压；
 *   2. 拿槽期间新一轮先开跑 → 直接放弃，绝不调用 session.abort / abortCompaction / compact；
 *   3. 有排队请求 / 排队群轮 / 合并窗 → 放弃；
 *   4. 压缩期间来了私聊（deliverDirectInput）→ 触发让路、不 followUp 进压缩中会话、释放后正常开跑；
 *   5. 压缩期间来了私聊（sendUserMessage）→ 触发让路、绕开忙碌分流、不进冷却、不发 bot.compactFailed；
 *   6. 回合前同步压缩（不传 thresholdTokens）仍按原 compactAtPercent 阈值判定；
 *   7. 异步 abortCompaction() 收尾期间 compactingOnly 不可早于 busy 清除，私聊等待让路不 followUp；
 *   8. 前台 compactingOnly（无 yieldCompaction）不被误判为可让路的后台压缩。
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-idle-compact-'));
process.env.ORBIS_HOME = root;
process.env.ORBIS_PROBE = '0';
process.env.ORBIS_LESSON_REFLECT = '0';

const { store } = await import('../src/store.js');
const { deliverDirectInput } = await import('../src/direct-message-delivery.js');
const { sendUserMessage } = await import('../src/runner/duplex-lane.js');
const { compactIfNeeded } = await import('../src/runner/memory-compactor.js');
const {
  compactWhenIdle, clearIdleCompactionTimers, yieldDmCompactionIfActive,
} = await import('../src/runner/idle-compaction.js');

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
  } catch (err) {
    results.push({ name, ok: false, err: err?.stack || err?.message || String(err) });
  }
}

function makeSession({ promptTokens = 180_000, contextWindow = 1_000_000, percent = 18, onCompact } = {}) {
  const s = {
    model: { provider: 'fixture', id: 'm1', contextWindow },
    messages: promptTokens ? [{ role: 'assistant', content: [], usage: { input: promptTokens, cacheRead: 0 }, stopReason: 'stop' }] : [],
    isCompacting: false,
    aborts: 0,
    compactAborts: 0,
    compacts: 0,
    followUps: 0,
    getContextUsage: () => ({ percent, tokens: promptTokens, contextWindow }),
    async abort() { s.aborts += 1; },
    async abortCompaction() { s.compactAborts += 1; s.isCompacting = false; },
    async followUp() { s.followUps += 1; return 'queued'; },
    async steer() { s.followUps += 1; return 'queued'; },
    async compact(p) {
      s.compacts += 1;
      s.isCompacting = true;
      try { return await onCompact(s, p); }
      finally { s.isCompacting = false; }
    },
  };
  return s;
}

function makeRunner({ room, bot, session, acquireBackgroundSlot } = {}) {
  const bus = new EventEmitter();
  const events = [];
  bus.on('event', (ev) => events.push(ev));
  const sessions = new Map([[`${room.id}:${bot.id}`, { bot, busy: false, session }]]);
  return {
    store,
    bus,
    events,
    sessions,
    aborting: new Set(),
    dispatching: new Set(),
    requestQueues: new Map(),
    roundQueue: new Map(),
    mergeQueue: { hasPending: () => false },
    directDeliveryEpochs: new Map(),
    fullDuplexEnabled: true,
    config: { autoCompact: true, compactAtPercent: 0.6, contextBudget: 200_000, backgroundSlotWaitMs: 1000 },
    acquireBackgroundSlot: acquireBackgroundSlot ?? (async () => ({ ok: true, release() {} })),
    isBusy(rid, bid) { return Boolean(sessions.get(`${rid}:${bid}`)?.busy); },
    targetBotFor(r) { return r.botIds?.[0] ?? null; },
    buildInput: async (text) => ({ promptText: text }),
    drainRequestQueue: async () => {},
    clearIdle() { clearIdleCompactionTimers(this); },
    recordRun() {},
  };
}

await test('到后台压缩线才压：大窗口看预算，默认窗口提前于开口前那条线', async () => {
  const bot = store.createBot({ name: '看线', persona: 'x' });
  const room = store.ensureDm(bot.id);
  for (const [contextWindow, promptTokens, due] of [
    [1_000_000, 169_999, false], [1_000_000, 170_000, true],
    [128_000, 65_000, false], [128_000, 66_000, true], [128_000, 0, false],
  ]) {
    const session = makeSession({ contextWindow, promptTokens, onCompact: async () => ({}) });
    const runner = makeRunner({ room, bot, session });
    assert.equal((await compactWhenIdle(runner, room.id, bot.id)).started, due, `${promptTokens} / ${contextWindow}`);
    assert.equal(session.compacts, due ? 1 : 0);
  }
});

await test('拿槽期间新一轮先开跑 → 放弃，且绝不调 abort / abortCompaction / compact', async () => {
  const bot = store.createBot({ name: '竞态甲', persona: 'x' });
  const room = store.ensureDm(bot.id);
  const session = makeSession({ onCompact: async () => ({}) });
  const runner = makeRunner({
    room,
    bot,
    session,
    acquireBackgroundSlot: async () => {
      // 模拟等槽期间用户新一轮已经占住会话
      runner.sessions.get(`${room.id}:${bot.id}`).busy = true;
      return { ok: true, release() {} };
    },
  });
  const res = await compactWhenIdle(runner, room.id, bot.id);
  assert.equal(res.started, false);
  assert.equal(session.aborts, 0, '未持有会话所有权绝不许调 abort');
  assert.equal(session.compactAborts, 0);
  assert.equal(session.compacts, 0);
});

await test('有排队请求 / 排队群轮 / 合并窗 → 放弃', async () => {
  const bot = store.createBot({ name: '队列乙', persona: 'x' });
  const room = store.ensureDm(bot.id);
  const session = makeSession({ onCompact: async () => ({}) });
  const runner = makeRunner({ room, bot, session });

  runner.requestQueues.set(room.id, [{ id: 'q1' }]);
  assert.equal((await compactWhenIdle(runner, room.id, bot.id)).started, false);
  runner.requestQueues.clear();

  runner.roundQueue.set(room.id, { pending: true });
  assert.equal((await compactWhenIdle(runner, room.id, bot.id)).started, false);
  runner.roundQueue.clear();

  runner.mergeQueue = { hasPending: () => true };
  assert.equal((await compactWhenIdle(runner, room.id, bot.id)).started, false);
  assert.equal(session.compacts, 0);
});

await test('deliverDirectInput 遇到 compactingOnly：等它让路后重试，绝不 followUp', async () => {
  const bot = store.createBot({ name: '投递丙', persona: 'x' });
  const room = store.ensureDm(bot.id);
  const session = makeSession({ onCompact: async () => ({}) });
  let yielded = 0;
  let attempts = 0;
  const entry = {
    busy: true,
    compactingOnly: true,
    session,
    yieldCompaction() {
      yielded += 1;
      setTimeout(() => { entry.compactingOnly = false; entry.busy = false; }, 30);
    },
  };
  const out = await deliverDirectInput({
    prepare: async () => ({ promptText: '新消息' }),
    run: async () => {
      attempts += 1;
      return entry.busy ? { ok: false, code: 'SESSION_BUSY' } : { ok: true, messageId: 'm1' };
    },
    getEntry: () => entry,
    queue: async () => { session.followUps += 1; return 'queued'; },
    accepted: () => {},
    isCancelled: () => false,
  });
  assert.equal(out.ok, true);
  assert.equal(out.messageId, 'm1');
  assert.ok(yielded >= 1, '应触发让路');
  assert.equal(attempts, 2, '让路后重新执行正常回合');
  assert.equal(session.followUps, 0, '绝不能 followUp 进压缩中的会话');
});

await test('sendUserMessage 期间让路后台压缩：不进冷却、不发 bot.compactFailed、绕开忙碌路由', async () => {
  const bot = store.createBot({ name: '让路丁', persona: 'x' });
  const room = store.ensureDm(bot.id);
  const entered = Promise.withResolvers();
  const rejectCompact = Promise.withResolvers();
  const session = makeSession({
    onCompact: async () => {
      entered.resolve();
      await rejectCompact.promise;
      throw Object.assign(new Error('compaction aborted'), { name: 'AbortError' });
    },
  });
  const runner = makeRunner({ room, bot, session });
  let runs = 0;
  runner.run = async () => {
    const e = runner.sessions.get(`${room.id}:${bot.id}`);
    if (e.busy) return { ok: false, code: 'SESSION_BUSY' };
    runs += 1;
    return { ok: true, messageId: 'm_user_turn' };
  };
  const idleTask = compactWhenIdle(runner, room.id, bot.id);
  await entered.promise;
  assert.equal(runner.sessions.get(`${room.id}:${bot.id}`).compactingOnly, true);

  // 通过 sendUserMessage 发来用户私聊：绕开忙碌全双工分流并立即触发让路
  const sendRes = await sendUserMessage(runner, room.id, '用户来了', { flushMerge: true });
  assert.equal(sendRes.duplex, undefined, '不应误走全双工旁路');
  // 模拟底层 abortCompaction 使 compact() 拒绝
  rejectCompact.resolve();
  const idleRes = await idleTask;
  assert.equal(idleRes.started, true);
  assert.equal(idleRes.yielded, true);
  assert.equal(idleRes.failed, false);
  assert.equal(session.aborts, 0, '后台压缩让路只调 abortCompaction，不调 session.abort');
  assert.ok(session.compactAborts >= 1);
  assert.equal(Number(runner.sessions.get(`${room.id}:${bot.id}`).compactRetryAfter ?? 0), 0, '让路不进冷却');
  assert.equal(runner.events.some((e) => e.t === 'bot.compactFailed'), false, '让路不发失败事件');

  // 等异步投递完成重试
  for (let i = 0; i < 40 && runs === 0; i += 1) await new Promise((r) => setTimeout(r, 25));
  assert.equal(runs, 1, '让路后用户私聊正常开跑');
  assert.equal(session.followUps, 0);
  assert.equal(yieldDmCompactionIfActive(runner, room.id, bot.id), false);
});

await test('回合前同步压缩仍按原 compactAtPercent 阈值判定（不被绝对预算改早）', async () => {
  const bot = store.createBot({ name: '兜底戊', persona: 'x' });
  const room = store.ensureDm(bot.id);
  // 1M 窗口下 180k（18%）：高于 0.85 × 200k，但低于 60%
  const session = makeSession({ promptTokens: 180_000, contextWindow: 1_000_000, percent: 18, onCompact: async () => ({}) });
  const runner = makeRunner({ room, bot, session });
  const res = await compactIfNeeded(runner, runner.sessions.get(`${room.id}:${bot.id}`), bot, room.id);
  assert.equal(res.compacted, false);
  assert.equal(session.compacts, 0, '回合前同步压缩仍以窗口 60% 为准');
});

await test('异步 abortCompaction 收尾期间 compactingOnly 不早于 busy 清除，私聊等待而不 followUp', async () => {
  const bot = store.createBot({ name: '异步己', persona: 'x' });
  const room = store.ensureDm(bot.id);
  const entered = Promise.withResolvers();
  const rejectCompact = Promise.withResolvers();
  let sawClearedWhileBusy = false;
  const session = makeSession({
    onCompact: async () => {
      entered.resolve();
      await rejectCompact.promise;
      throw Object.assign(new Error('compaction aborted'), { name: 'AbortError' });
    },
  });
  session.abortCompaction = async () => {
    session.compactAborts += 1;
    await new Promise((r) => setTimeout(r, 60));
    session.isCompacting = false;
  };
  const runner = makeRunner({ room, bot, session });
  const entry = runner.sessions.get(`${room.id}:${bot.id}`);
  const idleTask = compactWhenIdle(runner, room.id, bot.id);
  await entered.promise;

  // 在让路和异步 abortCompaction 期间持续采样，确认 compactingOnly 不会先于 busy 被清掉
  const sampler = setInterval(() => {
    if (entry.busy && !entry.compactingOnly) sawClearedWhileBusy = true;
  }, 5);
  let runs = 0;
  const delivery = deliverDirectInput({
    prepare: async () => ({ promptText: '新私聊' }),
    run: async () => {
      if (entry.busy) return { ok: false, code: 'SESSION_BUSY' };
      runs += 1;
      return { ok: true, messageId: 'm_async_ok' };
    },
    getEntry: () => entry,
    queue: async () => { session.followUps += 1; return 'queued'; },
    accepted: () => {},
    isCancelled: () => false,
  });
  // 等 deliverDirectInput 触发让路后再让 compact() 抛中止错误进入 finally -> await abortCompaction
  await new Promise((r) => setTimeout(r, 15));
  rejectCompact.resolve();
  try {
    const [idleRes, deliveryRes] = await Promise.all([idleTask, delivery]);
    assert.equal(idleRes.started, true);
    assert.equal(idleRes.yielded, true);
    assert.equal(deliveryRes.ok, true);
    assert.equal(deliveryRes.messageId, 'm_async_ok');
    assert.equal(sawClearedWhileBusy, false, 'abortCompaction 未完成前绝不能先清 compactingOnly');
    assert.equal(runs, 1);
    assert.equal(session.followUps, 0, '异步收尾期间绝不误入 followUp 队列');
    assert.equal(entry.compactingOnly, false);
    assert.equal(entry.busy, false);
  } finally {
    clearInterval(sampler);
  }
});

await test('前台 compactingOnly（无 yieldCompaction）不被误判为可让路的后台压缩', async () => {
  const bot = store.createBot({ name: '前台庚', persona: 'x' });
  const room = store.ensureDm(bot.id);
  const session = makeSession({ onCompact: async () => ({}) });
  const runner = makeRunner({ room, bot, session });
  const entry = runner.sessions.get(`${room.id}:${bot.id}`);
  entry.busy = true;
  entry.compactingOnly = true;

  assert.equal(yieldDmCompactionIfActive(runner, room.id, bot.id), false);

  let queued = 0;
  let accepted = 0;
  const out = await deliverDirectInput({
    prepare: async () => ({ promptText: '排队消息' }),
    run: async () => ({ ok: false, code: 'SESSION_BUSY' }),
    getEntry: () => entry,
    queue: async () => { queued += 1; return 'queued'; },
    accepted: () => { accepted += 1; },
    isCancelled: () => false,
  });
  assert.equal(out.ok, true);
  assert.equal(out.queued, true);
  assert.equal(queued, 1);
  assert.equal(accepted, 1);
});

let failed = 0;
for (const r of results) {
  console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : `\n    ${r.err}`}`);
  if (!r.ok) failed += 1;
}
console.log(`\n${results.length - failed}/${results.length} 通过`);
clearTimeout(store.saveTimer);
fs.rmSync(root, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
